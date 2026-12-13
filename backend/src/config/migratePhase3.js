const path = require("path");
const crypto = require("crypto");

const ALLOWED_ISOLATED_DB_PREFIXES = ["trusttrace_restore_", "trusttrace_test_"];
const SAFE_SQL_IDENTIFIER_REGEX = /^[a-zA-Z0-9_]{1,64}$/;

const BASE_SCHEMA_SPEC = {
    users: {
        requiredColumns: ["id", "name", "email", "role", "organization"],
        primaryKey: ["id"]
    },
    products: {
        requiredColumns: [
            "id",
            "batch_id",
            "product_name",
            "origin",
            "description",
            "quantity",
            "unit",
            "created_at"
        ],
        primaryKey: ["id"]
    },
    product_events: {
        requiredColumns: ["id", "product_id", "event_type", "event_hash", "created_at"],
        primaryKey: ["id"],
        foreignKeys: [
            { column: "product_id", referencedTable: "products", referencedColumn: "id" }
        ]
    },
    blockchain_records: {
        requiredColumns: ["id", "event_id", "status"],
        primaryKey: ["id"],
        foreignKeys: [
            { column: "event_id", referencedTable: "product_events", referencedColumn: "id" }
        ]
    }
};

const ORG_TYPE_PRIORITY = [
    "PLATFORM_ADMIN",
    "PRODUCER",
    "PROCESSOR",
    "DISTRIBUTOR",
    "RETAILER"
];

function validateSqlIdentifier(identifier, label = "identifier") {
    const clean = String(identifier || "");
    if (!SAFE_SQL_IDENTIFIER_REGEX.test(clean)) {
        throw new Error(`Invalid SQL ${label}: "${identifier}". Only [a-zA-Z0-9_] up to 64 chars allowed.`);
    }
    return clean;
}

function getArgValue(flag, argv = process.argv) {
    const idx = argv.indexOf(flag);
    return idx !== -1 ? argv[idx + 1] : null;
}

function validateIsolatedMigrationTarget({
    host,
    port,
    targetDb,
    argv = process.argv,
    env = process.env
}) {
    if (!argv.includes("--confirm-isolated-migration")) {
        throw new Error(
            "Safety abort: --confirm-isolated-migration flag is required for isolated local migration."
        );
    }

    const cleanDb = String(targetDb || "").trim();
    if (!cleanDb) {
        throw new Error("Safety abort: --target-db <database_name> is required.");
    }

    if (!SAFE_SQL_IDENTIFIER_REGEX.test(cleanDb)) {
        throw new Error("Safety abort: target database name contains invalid characters.");
    }

    const liveDb = String(env.DB_NAME || "trusttrace").trim().toLowerCase();
    if (cleanDb.toLowerCase() === "trusttrace" || cleanDb.toLowerCase() === liveDb) {
        throw new Error(
            `Safety abort: migration against live database "${cleanDb}" is strictly prohibited in isolated mode.`
        );
    }

    if (!ALLOWED_ISOLATED_DB_PREFIXES.some((p) => cleanDb.toLowerCase().startsWith(p))) {
        throw new Error(
            `Safety abort: isolated target database "${cleanDb}" must start with one of: ${ALLOWED_ISOLATED_DB_PREFIXES.join(", ")}`
        );
    }

    const cleanHost = String(host || "").trim().toLowerCase();
    const liveHost = String(env.DB_HOST || "").trim().toLowerCase();
    if (!cleanHost || (liveHost && cleanHost === liveHost) || cleanHost.includes("tidbcloud.com")) {
        throw new Error(
            `Safety abort: isolated migration host "${cleanHost}" must NOT be TiDB Cloud or live DB_HOST.`
        );
    }

    if (cleanHost !== "127.0.0.1" && cleanHost !== "localhost") {
        throw new Error(
            `Safety abort: isolated migration host "${cleanHost}" is restricted to 127.0.0.1 or localhost.`
        );
    }

    const parsedPort = Number(port);
    if (!Number.isInteger(parsedPort) || parsedPort !== 3306) {
        throw new Error(
            `Safety abort: isolated migration port must be 3306 (received "${port}").`
        );
    }

    return { host: cleanHost, port: parsedPort, targetDb: cleanDb };
}

async function assertSafeIsolatedMySqlConnection(conn, targetDb) {
    const [rows] = await conn.query("SELECT VERSION() AS version, DATABASE() AS db");
    const serverVersion = String(rows[0]?.version || "");
    const activeDb = String(rows[0]?.db || "");

    if (!serverVersion || /tidb/i.test(serverVersion)) {
        throw new Error(
            `Safety abort: connected server (${serverVersion || "unknown"}) appears to be TiDB, not local MySQL.`
        );
    }

    if (activeDb !== targetDb || activeDb.toLowerCase() === "trusttrace") {
        throw new Error(
            `Safety abort: active database "${activeDb}" does not match expected isolated target "${targetDb}".`
        );
    }

    return { serverVersion, activeDb };
}

async function verifyIsolatedPrivileges(conn, targetDb) {
    const [grantRows] = await conn.query("SHOW GRANTS FOR CURRENT_USER()");
    const grantsText = grantRows.map((r) => Object.values(r)[0]).join("\n");
    const quotedDb = `\`${targetDb}\``;
    const dbGrantLine = grantRows
        .map((r) => String(Object.values(r)[0] || ""))
        .find((line) => {
            const match = line.match(/^GRANT\s+(.+?)\s+ON\s+(.+)\s+TO\s+/i);
            if (!match) return false;
            const grantScope = match[2].trim().replace(/\s+/g, "");
            return grantScope === `${quotedDb}.*` || grantScope === `${targetDb}.*`;
        });

    if (!dbGrantLine) {
        throw new Error(
            `Local MySQL user lacks explicit schema grants on ${targetDb}.*`
        );
    }

    const privilegeMatch = dbGrantLine.match(/^GRANT\s+(.+?)\s+ON\s+/i);
    const privList = String(privilegeMatch?.[1] || "").toUpperCase();
    if (privList.includes("ALL PRIVILEGES")) {
        return true;
    }

    const required = ["SELECT", "INSERT", "UPDATE", "CREATE", "ALTER", "INDEX", "REFERENCES"];
    const missing = required.filter((p) => !privList.includes(p));
    if (missing.length > 0) {
        throw new Error(
            `Local MySQL user is missing required privilege(s) on ${targetDb}.*: ${missing.join(", ")}. ` +
            `Grant only on ${targetDb}.* (never globally), e.g.:\n` +
            `GRANT ${missing.join(", ")} ON \`${targetDb}\`.* TO 'trusttrace_restore'@'127.0.0.1';`
        );
    }
    return true;
}

async function verifyBaseSchemaPreconditions(queryable) {
    const [tableRows] = await queryable.query(
        `SELECT TABLE_NAME
         FROM INFORMATION_SCHEMA.TABLES
         WHERE TABLE_SCHEMA = DATABASE()`
    );
    const existingTables = new Set(tableRows.map((r) => String(r.TABLE_NAME)));

    for (const [tableName, spec] of Object.entries(BASE_SCHEMA_SPEC)) {
        validateSqlIdentifier(tableName, "table");
        if (!existingTables.has(tableName)) {
            throw new Error(`Base schema precondition failed: required table "${tableName}" does not exist.`);
        }

        const [colRows] = await queryable.query(
            `SELECT COLUMN_NAME, DATA_TYPE, COLUMN_TYPE
             FROM INFORMATION_SCHEMA.COLUMNS
             WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
            [tableName]
        );
        const colMap = new Map(colRows.map((c) => [String(c.COLUMN_NAME), c]));

        for (const reqCol of spec.requiredColumns) {
            if (!colMap.has(reqCol)) {
                throw new Error(
                    `Base schema precondition failed: required column "${tableName}.${reqCol}" is missing.`
                );
            }
        }

        const [pkRows] = await queryable.query(
            `SELECT COLUMN_NAME
             FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
             WHERE TABLE_SCHEMA = DATABASE()
               AND TABLE_NAME = ?
               AND CONSTRAINT_NAME = 'PRIMARY'
             ORDER BY ORDINAL_POSITION ASC`,
            [tableName]
        );
        const actualPk = pkRows.map((r) => String(r.COLUMN_NAME));
        if (
            actualPk.length !== spec.primaryKey.length ||
            spec.primaryKey.some((col, idx) => actualPk[idx] !== col)
        ) {
            throw new Error(
                `Base schema precondition failed: "${tableName}" primary key [${actualPk.join(",")}] does not match expected [${spec.primaryKey.join(",")}].`
            );
        }

        const idCol = colMap.get("id");
        const dataType = String(idCol?.DATA_TYPE || "").toLowerCase();
        const colType = String(idCol?.COLUMN_TYPE || "").toLowerCase();
        if (dataType !== "int" || colType.includes("unsigned")) {
            throw new Error(
                `Base schema precondition failed: "${tableName}.id" has type "${idCol?.COLUMN_TYPE}", expected signed INT for Phase 3 foreign-key compatibility.`
            );
        }

        for (const fk of spec.foreignKeys || []) {
            const fkCol = colMap.get(fk.column);
            if (!fkCol) {
                throw new Error(
                    `Base schema precondition failed: required foreign-key column "${tableName}.${fk.column}" is missing.`
                );
            }

            const [refColRows] = await queryable.query(
                `SELECT COLUMN_NAME, DATA_TYPE, COLUMN_TYPE
                 FROM INFORMATION_SCHEMA.COLUMNS
                 WHERE TABLE_SCHEMA = DATABASE()
                   AND TABLE_NAME = ?`,
                [fk.referencedTable]
            );
            const refCol = refColRows.find(
                (c) => String(c.COLUMN_NAME) === fk.referencedColumn
            );
            if (
                !refCol ||
                String(fkCol.DATA_TYPE || "").toLowerCase() !== String(refCol.DATA_TYPE || "").toLowerCase() ||
                String(fkCol.COLUMN_TYPE || "").toLowerCase() !== String(refCol.COLUMN_TYPE || "").toLowerCase()
            ) {
                throw new Error(
                    `Base schema precondition failed: foreign key "${tableName}.${fk.column}" is incompatible with "${fk.referencedTable}.${fk.referencedColumn}".`
                );
            }
        }
    }

    return { verifiedTables: Object.keys(BASE_SCHEMA_SPEC) };
}

async function columnExists(queryable, tableName, columnName) {
    validateSqlIdentifier(tableName, "table");
    validateSqlIdentifier(columnName, "column");
    const [rows] = await queryable.query(
        `SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?
         LIMIT 1`,
        [tableName, columnName]
    );
    return rows.length > 0;
}

async function indexExists(queryable, tableName, indexName) {
    validateSqlIdentifier(tableName, "table");
    validateSqlIdentifier(indexName, "index");
    const [rows] = await queryable.query(
        `SELECT 1 FROM INFORMATION_SCHEMA.STATISTICS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?
         LIMIT 1`,
        [tableName, indexName]
    );
    return rows.length > 0;
}

async function constraintExists(queryable, tableName, constraintName) {
    validateSqlIdentifier(tableName, "table");
    validateSqlIdentifier(constraintName, "constraint");
    const [rows] = await queryable.query(
        `SELECT 1 FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND CONSTRAINT_NAME = ?
         LIMIT 1`,
        [tableName, constraintName]
    );
    return rows.length > 0;
}

async function ensureColumn(queryable, tableName, columnName, definition) {
    validateSqlIdentifier(tableName, "table");
    validateSqlIdentifier(columnName, "column");
    if (!(await columnExists(queryable, tableName, columnName))) {
        await queryable.query(`ALTER TABLE \`${tableName}\` ADD COLUMN \`${columnName}\` ${definition}`);
        console.log(`  [+] Added column ${tableName}.${columnName}`);
        return true;
    }
    console.log(`  [=] Column ${tableName}.${columnName} already exists (skipped)`);
    return false;
}

async function ensureIndex(queryable, tableName, indexName, statement) {
    validateSqlIdentifier(tableName, "table");
    validateSqlIdentifier(indexName, "index");
    if (!(await indexExists(queryable, tableName, indexName))) {
        await queryable.query(statement);
        console.log(`  [+] Added index ${tableName}.${indexName}`);
        return true;
    }
    console.log(`  [=] Index ${tableName}.${indexName} already exists (skipped)`);
    return false;
}

async function ensureForeignKey(queryable, tableName, constraintName, statement) {
    validateSqlIdentifier(tableName, "table");
    validateSqlIdentifier(constraintName, "constraint");
    if (!(await constraintExists(queryable, tableName, constraintName))) {
        await queryable.query(statement);
        console.log(`  [+] Added foreign key ${tableName}.${constraintName}`);
        return true;
    }
    console.log(`  [=] Foreign key ${tableName}.${constraintName} already exists (skipped)`);
    return false;
}

function normalizeOrgName(name) {
    return String(name || "")
        .trim()
        .normalize("NFC")
        .replace(/\s+/g, " ");
}

function normalizeOrgNameKey(name) {
    return normalizeOrgName(name).toLowerCase();
}

function slugifyOrgName(name) {
    return (
        normalizeOrgName(name)
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, "-")
            .replace(/^-+|-+$/g, "")
            .slice(0, 150) || "organization"
    );
}

function buildDisambiguatedSlug(orgName, attempt = 0) {
    const base = slugifyOrgName(orgName).slice(0, 140);
    const key = normalizeOrgNameKey(orgName);
    const digest = crypto.createHash("sha256").update(key, "utf8").digest("hex").slice(0, 8);
    return attempt > 0 ? `${base}-${digest}-${attempt}` : `${base}-${digest}`;
}

function inferOrgTypeFromRole(role) {
    switch (String(role || "").toUpperCase()) {
        case "ADMIN":
            return "PLATFORM_ADMIN";
        case "PROCESSOR":
            return "PROCESSOR";
        case "DISTRIBUTOR":
            return "DISTRIBUTOR";
        case "RETAILER":
            return "RETAILER";
        default:
            return "PRODUCER";
    }
}

function selectDeterministicOrgType(roles = []) {
    const mapped = [...new Set(roles.map((r) => inferOrgTypeFromRole(r)))];
    if (mapped.length === 0) {
        return { orgType: "PRODUCER", hasRoleConflict: false };
    }
    mapped.sort((a, b) => {
        const ia = ORG_TYPE_PRIORITY.indexOf(a);
        const ib = ORG_TYPE_PRIORITY.indexOf(b);
        return (ia === -1 ? 999 : ia) - (ib === -1 ? 999 : ib);
    });
    return {
        orgType: mapped[0],
        hasRoleConflict: mapped.length > 1
    };
}

/**
 * Exhaustive, conservative status -> tx_state mapper.
 * Unknown or unexpected statuses map strictly to 'UNKNOWN_STATUS'
 * and are NEVER silently classified as NOT_ANCHORED or CONFIRMED.
 */
function mapBlockchainStatusToTxState(status) {
    const normalized = String(status || "").trim().toUpperCase();
    switch (normalized) {
        case "CONFIRMED":
            return "CONFIRMED";
        case "PENDING":
        case "PENDING_CONFIRMATION":
            return "PENDING_CONFIRMATION";
        case "SUBMITTED":
            return "SUBMITTED";
        case "PREPARING":
            return "PREPARING";
        case "AWAITING_SIGNATURE":
            return "AWAITING_SIGNATURE";
        case "FAILED":
            return "FAILED";
        case "VERIFICATION_FAILED":
            return "VERIFICATION_FAILED";
        case "NOT_ANCHORED":
            return "NOT_ANCHORED";
        default:
            return "UNKNOWN_STATUS";
    }
}

async function resolveOrCreateOrganization(queryable, { name, orgType, createdBy }) {
    const normalizedName = normalizeOrgName(name).slice(0, 150);
    const normalizedKey = normalizeOrgNameKey(normalizedName);

    const [byName] = await queryable.query(
        "SELECT id, name, slug FROM organizations WHERE LOWER(TRIM(name)) = ? LIMIT 1",
        [normalizedKey]
    );
    if (byName.length > 0) {
        return { id: byName[0].id, slug: byName[0].slug, created: false };
    }

    let candidateSlug = slugifyOrgName(normalizedName);
    const [byBaseSlug] = await queryable.query(
        "SELECT id, name FROM organizations WHERE slug = ? LIMIT 1",
        [candidateSlug]
    );

    if (byBaseSlug.length > 0) {
        let attempt = 0;
        while (true) {
            const disambiguated = buildDisambiguatedSlug(normalizedName, attempt);
            const [collisionCheck] = await queryable.query(
                "SELECT id FROM organizations WHERE slug = ? LIMIT 1",
                [disambiguated]
            );
            if (collisionCheck.length === 0) {
                candidateSlug = disambiguated;
                break;
            }
            attempt++;
        }
        console.log(
            `  [!] Slug collision resolved deterministically for org "${normalizedName}" -> "${candidateSlug}"`
        );
    }

    const [insertRes] = await queryable.query(
        `INSERT INTO organizations (name, slug, org_type, status, verified, created_by)
         VALUES (?, ?, ?, 'ACTIVE', 1, ?)`,
        [normalizedName, candidateSlug, orgType, createdBy]
    );

    return { id: insertRes.insertId, slug: candidateSlug, created: true };
}

/**
 * Idempotent, strictly non-destructive Phase 3 schema migration.
 * Verified for TiDB v8.5.3-serverless & MySQL 8.0 (single-op ALTER TABLEs + INFORMATION_SCHEMA guards).
 */
async function runPhase3Migration(queryable, options = {}) {
    if (!queryable || typeof queryable.query !== "function") {
        throw new Error("A valid database queryable connection or pool must be provided to runPhase3Migration.");
    }

    const [dbRows] = await queryable.query("SELECT DATABASE() AS db, VERSION() AS ver");
    const activeDb = String(dbRows[0]?.db || "");
    const serverVer = String(dbRows[0]?.ver || "");
    const expectedDb = options.expectedDb || process.env.DB_NAME || "trusttrace";

    if (!activeDb || activeDb !== expectedDb) {
        throw new Error(`Safety abort: connected database "${activeDb}" does not match expected "${expectedDb}".`);
    }
    if (options.isolatedLocal) {
        if (/tidb/i.test(serverVer) || activeDb.toLowerCase() === "trusttrace") {
            throw new Error(`Safety abort: isolated migration refused for server "${serverVer}" / db "${activeDb}".`);
        }
    }
    console.log(`[Phase 3] Target DB verified: ${activeDb} (${serverVer})`);

    console.log("[Precheck] Verifying base table and primary-key preconditions...");
    await verifyBaseSchemaPreconditions(queryable);
    console.log("  [OK] Base schema preconditions verified (users, products, product_events, blockchain_records).");

    console.log("[Step 1/9] Creating new enterprise provenance tables (utf8mb4_bin collation)...");
    await queryable.query(`
        CREATE TABLE IF NOT EXISTS organizations (
            id INT AUTO_INCREMENT PRIMARY KEY,
            name VARCHAR(150) NOT NULL,
            slug VARCHAR(160) UNIQUE NOT NULL,
            org_type VARCHAR(40) NOT NULL DEFAULT 'PRODUCER',
            country VARCHAR(100) NULL,
            registration_number VARCHAR(100) NULL,
            status VARCHAR(30) NOT NULL DEFAULT 'ACTIVE',
            verified TINYINT(1) NOT NULL DEFAULT 1,
            created_by INT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            INDEX idx_organizations_type (org_type),
            INDEX idx_organizations_status (status),
            CONSTRAINT fk_organizations_created_by FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin
    `);
    await queryable.query(`
        CREATE TABLE IF NOT EXISTS organization_members (
            id INT AUTO_INCREMENT PRIMARY KEY,
            organization_id INT NOT NULL,
            user_id INT NOT NULL,
            member_role VARCHAR(30) NOT NULL DEFAULT 'PRODUCER',
            status VARCHAR(30) NOT NULL DEFAULT 'ACTIVE',
            joined_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            UNIQUE KEY uq_org_member (organization_id, user_id),
            INDEX idx_org_members_user (user_id),
            CONSTRAINT fk_org_members_org FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE,
            CONSTRAINT fk_org_members_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin
    `);
    await queryable.query(`
        CREATE TABLE IF NOT EXISTS custody_transfers (
            id INT AUTO_INCREMENT PRIMARY KEY,
            product_id INT NOT NULL,
            batch_id VARCHAR(50) NOT NULL,
            from_organization_id INT NULL,
            from_user_id INT NULL,
            to_organization_id INT NOT NULL,
            to_user_id INT NULL,
            transfer_location VARCHAR(200) NOT NULL,
            notes TEXT NULL,
            status VARCHAR(30) NOT NULL DEFAULT 'PENDING_ACCEPTANCE',
            initiated_event_id INT NULL,
            accepted_event_id INT NULL,
            initiated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            responded_at TIMESTAMP NULL,
            INDEX idx_custody_product (product_id, initiated_at),
            INDEX idx_custody_to_org (to_organization_id, status),
            INDEX idx_custody_from_org (from_organization_id, status),
            CONSTRAINT fk_custody_product FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE,
            CONSTRAINT fk_custody_from_org FOREIGN KEY (from_organization_id) REFERENCES organizations(id) ON DELETE RESTRICT,
            CONSTRAINT fk_custody_to_org FOREIGN KEY (to_organization_id) REFERENCES organizations(id) ON DELETE RESTRICT,
            CONSTRAINT fk_custody_from_user FOREIGN KEY (from_user_id) REFERENCES users(id) ON DELETE SET NULL,
            CONSTRAINT fk_custody_to_user FOREIGN KEY (to_user_id) REFERENCES users(id) ON DELETE SET NULL,
            CONSTRAINT fk_custody_init_event FOREIGN KEY (initiated_event_id) REFERENCES product_events(id) ON DELETE SET NULL,
            CONSTRAINT fk_custody_accept_event FOREIGN KEY (accepted_event_id) REFERENCES product_events(id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin
    `);
    await queryable.query(`
        CREATE TABLE IF NOT EXISTS notifications (
            id INT AUTO_INCREMENT PRIMARY KEY,
            user_id INT NULL,
            organization_id INT NULL,
            category VARCHAR(50) NOT NULL,
            severity VARCHAR(20) NOT NULL DEFAULT 'INFO',
            title VARCHAR(180) NOT NULL,
            message TEXT NOT NULL,
            resource_type VARCHAR(50) NULL,
            resource_id VARCHAR(100) NULL,
            is_read TINYINT(1) NOT NULL DEFAULT 0,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_notifications_user_read (user_id, is_read, created_at),
            INDEX idx_notifications_org_read (organization_id, is_read, created_at),
            CONSTRAINT fk_notifications_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
            CONSTRAINT fk_notifications_org FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin
    `);
    await queryable.query(`
        CREATE TABLE IF NOT EXISTS audit_logs (
            id INT AUTO_INCREMENT PRIMARY KEY,
            user_id INT NULL,
            organization_id INT NULL,
            user_email VARCHAR(190) NULL,
            organization_name VARCHAR(150) NULL,
            action VARCHAR(80) NOT NULL,
            resource_type VARCHAR(50) NOT NULL,
            resource_id VARCHAR(100) NULL,
            result VARCHAR(30) NOT NULL DEFAULT 'SUCCESS',
            details_json TEXT NULL,
            previous_log_hash VARCHAR(64) NOT NULL DEFAULT 'GENESIS',
            entry_hash VARCHAR(64) NOT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_audit_created (created_at, id),
            INDEX idx_audit_action (action, result),
            INDEX idx_audit_user (user_id),
            CONSTRAINT fk_audit_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL,
            CONSTRAINT fk_audit_org FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE SET NULL
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin
    `);
    await queryable.query(`
        CREATE TABLE IF NOT EXISTS audit_chain_state (
            chain_id TINYINT UNSIGNED NOT NULL PRIMARY KEY,
            last_entry_hash VARCHAR(64) NOT NULL,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            CONSTRAINT chk_audit_chain_singleton CHECK (chain_id = 1)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin
    `);
    if (!(await constraintExists(queryable, "audit_chain_state", "chk_audit_chain_singleton"))) {
        await queryable.query(
            `ALTER TABLE audit_chain_state
             ADD CONSTRAINT chk_audit_chain_singleton CHECK (chain_id = 1)`
        );
    }
    await queryable.query(
        `INSERT IGNORE INTO audit_chain_state (chain_id, last_entry_hash)
         SELECT 1, COALESCE(
             (SELECT entry_hash FROM audit_logs ORDER BY id DESC LIMIT 1),
             'GENESIS'
         )`
    );

    console.log("[Step 2/9] Applying additive alterations to users...");
    await ensureColumn(queryable, "users", "organization_id", "INT NULL");
    await ensureIndex(queryable, "users", "idx_users_org", "ALTER TABLE users ADD INDEX idx_users_org (organization_id)");
    await ensureForeignKey(
        queryable,
        "users",
        "fk_users_organization",
        "ALTER TABLE users ADD CONSTRAINT fk_users_organization FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE SET NULL"
    );

    console.log("[Step 3/9] Applying additive alterations to products...");
    await ensureColumn(queryable, "products", "organization_id", "INT NULL");
    await ensureColumn(queryable, "products", "current_custody_org_id", "INT NULL");
    await ensureColumn(queryable, "products", "product_commitment_hash", "VARCHAR(64) NULL");
    await ensureIndex(queryable, "products", "idx_products_org", "ALTER TABLE products ADD INDEX idx_products_org (organization_id)");
    await ensureIndex(
        queryable,
        "products",
        "idx_products_custody_org",
        "ALTER TABLE products ADD INDEX idx_products_custody_org (current_custody_org_id)"
    );
    await ensureIndex(
        queryable,
        "products",
        "idx_products_commitment",
        "ALTER TABLE products ADD INDEX idx_products_commitment (product_commitment_hash)"
    );
    await ensureForeignKey(
        queryable,
        "products",
        "fk_products_organization",
        "ALTER TABLE products ADD CONSTRAINT fk_products_organization FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE SET NULL"
    );
    await ensureForeignKey(
        queryable,
        "products",
        "fk_products_custody_org",
        "ALTER TABLE products ADD CONSTRAINT fk_products_custody_org FOREIGN KEY (current_custody_org_id) REFERENCES organizations(id) ON DELETE SET NULL"
    );

    console.log("[Step 4/9] Applying additive alterations to blockchain_records...");
    await ensureColumn(queryable, "blockchain_records", "tx_state", "VARCHAR(40) NOT NULL DEFAULT 'UNMAPPED'");
    await ensureIndex(
        queryable,
        "blockchain_records",
        "idx_blockchain_tx_state",
        "ALTER TABLE blockchain_records ADD INDEX idx_blockchain_tx_state (tx_state)"
    );

    console.log("[Step 5/9] Backfilling organizations and organization_members for existing users...");
    const [existingUsers] = await queryable.query(
        "SELECT id, organization, role, organization_id FROM users ORDER BY id ASC"
    );

    const orgGroups = new Map();
    for (const u of existingUsers) {
        const cleanName = normalizeOrgName(u.organization);
        if (!cleanName) continue;
        const key = normalizeOrgNameKey(cleanName);
        if (!orgGroups.has(key)) {
            orgGroups.set(key, { canonicalName: cleanName, users: [] });
        }
        orgGroups.get(key).users.push(u);
    }

    let orgLinkedCount = 0;
    for (const group of orgGroups.values()) {
        const { orgType, hasRoleConflict } = selectDeterministicOrgType(group.users.map((u) => u.role));
        if (hasRoleConflict) {
            console.log(
                `  [!] Multiple user roles found for organization "${group.canonicalName}"; selected deterministic org_type="${orgType}".`
            );
        }

        const { id: orgId } = await resolveOrCreateOrganization(queryable, {
            name: group.canonicalName,
            orgType,
            createdBy: group.users[0].id
        });

        for (const u of group.users) {
            if (!u.organization_id) {
                await queryable.query(
                    "UPDATE users SET organization_id = ? WHERE id = ? AND organization_id IS NULL",
                    [orgId, u.id]
                );
            }
            const [existingMember] = await queryable.query(
                "SELECT id FROM organization_members WHERE organization_id = ? AND user_id = ? LIMIT 1",
                [orgId, u.id]
            );
            if (existingMember.length === 0) {
                await queryable.query(
                    `INSERT INTO organization_members (organization_id, user_id, member_role, status)
                     VALUES (?, ?, ?, 'ACTIVE')`,
                    [orgId, u.id, u.role]
                );
            }
            orgLinkedCount++;
        }
    }
    console.log(`  [=] Verified organization memberships for ${orgLinkedCount} user(s).`);

    console.log("[Step 6/9] Backfilling product_commitment_hash ONLY where NULL (legacy ownership remains NULL)...");
    const { computeProductCommitmentHash } = require("../utils/hashing");
    const [uncommittedProducts] = await queryable.query(
        `SELECT id, batch_id, product_name, origin, description, quantity, unit, created_at
         FROM products
         WHERE product_commitment_hash IS NULL
         ORDER BY id ASC`
    );

    for (const p of uncommittedProducts) {
        const { hash } = computeProductCommitmentHash(p);
        await queryable.query(
            "UPDATE products SET product_commitment_hash = ? WHERE id = ? AND product_commitment_hash IS NULL",
            [hash, p.id]
        );
        console.log(`  [+] Computed product_commitment_hash for ${p.batch_id}`);
    }
    if (uncommittedProducts.length === 0) {
        console.log("  [=] All products already have product_commitment_hash (skipped).");
    }

    console.log("[Step 7/9] Mapping blockchain_records.status -> tx_state ONLY where UNMAPPED...");
    const [unmappedBcRows] = await queryable.query(
        "SELECT id, status FROM blockchain_records WHERE tx_state = 'UNMAPPED' ORDER BY id ASC"
    );
    for (const bc of unmappedBcRows) {
        const mappedState = mapBlockchainStatusToTxState(bc.status);
        await queryable.query(
            "UPDATE blockchain_records SET tx_state = ? WHERE id = ? AND tx_state = 'UNMAPPED'",
            [mappedState, bc.id]
        );
        console.log(`  [+] Mapped blockchain_records.id=${bc.id} (${bc.status} -> ${mappedState})`);
    }
    if (unmappedBcRows.length === 0) {
        console.log("  [=] No UNMAPPED blockchain_records remaining (skipped).");
    }

    console.log("[Step 8/9] Rechecking for UNMAPPED rows and finalizing tx_state default to NOT_ANCHORED...");
    const [remainingUnmapped] = await queryable.query(
        `SELECT COUNT(*) AS cnt
         FROM blockchain_records
         WHERE tx_state = 'UNMAPPED' OR tx_state IS NULL OR tx_state = ''`
    );
    if (Number(remainingUnmapped[0].cnt) > 0) {
        throw new Error(
            "Aborting default update: UNMAPPED or empty tx_state rows still exist in blockchain_records (possible concurrent write)."
        );
    }
    await queryable.query(
        "ALTER TABLE blockchain_records ALTER COLUMN tx_state SET DEFAULT 'NOT_ANCHORED'"
    );

    console.log("[Step 9/9] Phase 3 migration completed cleanly with all existing records preserved.");
}

async function runCli() {
    require("dotenv").config({ path: path.resolve(__dirname, "../../.env") });

    if (process.argv.includes("--isolated-local")) {
        const host = process.env.RESTORE_TEST_HOST || "127.0.0.1";
        const port = Number(process.env.RESTORE_TEST_PORT || 3306);
        const targetDb = getArgValue("--target-db");
        const user = process.env.RESTORE_TEST_USER;
        const password = process.env.RESTORE_TEST_PASSWORD;

        const validated = validateIsolatedMigrationTarget({ host, port, targetDb });
        if (!user || password === undefined) {
            throw new Error(
                "Local MySQL credentials missing. Set RESTORE_TEST_USER and RESTORE_TEST_PASSWORD in backend/.env."
            );
        }

        const mysql = require("mysql2/promise");
        const { buildLocalRestoreConnectionConfig } = require("../../scripts/restore-isolated");
        const { authMode, options } = buildLocalRestoreConnectionConfig({
            host: validated.host,
            port: validated.port,
            user,
            password,
            targetDb: validated.targetDb
        });

        const conn = await mysql.createConnection(options);
        try {
            const { serverVersion, activeDb } = await assertSafeIsolatedMySqlConnection(conn, validated.targetDb);
            console.log(`[Isolated Migration] Connected via '${authMode}' to MySQL ${serverVersion} (${activeDb}).`);
            await verifyIsolatedPrivileges(conn, validated.targetDb);
            await runPhase3Migration(conn, {
                expectedDb: validated.targetDb,
                isolatedLocal: true
            });
        } finally {
            await conn.end();
        }
        return;
    }

    const { pool } = require("./db");
    try {
        await runPhase3Migration(pool, {
            expectedDb: process.env.DB_NAME || "trusttrace",
            isolatedLocal: false
        });
    } finally {
        await pool.end();
    }
}

if (require.main === module) {
    runCli().catch((err) => {
        console.error("Phase 3 migration failed:", err.message);
        process.exitCode = 1;
    });
}

module.exports = {
    BASE_SCHEMA_SPEC,
    ORG_TYPE_PRIORITY,
    validateSqlIdentifier,
    validateIsolatedMigrationTarget,
    assertSafeIsolatedMySqlConnection,
    verifyIsolatedPrivileges,
    verifyBaseSchemaPreconditions,
    normalizeOrgName,
    normalizeOrgNameKey,
    slugifyOrgName,
    buildDisambiguatedSlug,
    inferOrgTypeFromRole,
    selectDeterministicOrgType,
    mapBlockchainStatusToTxState,
    resolveOrCreateOrganization,
    runPhase3Migration
};
