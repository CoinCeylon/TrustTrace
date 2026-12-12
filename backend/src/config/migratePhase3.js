const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, "../../.env") });

const { pool } = require("./db");
const { computeProductCommitmentHash } = require("../utils/hashing");

async function columnExists(tableName, columnName) {
    const [rows] = await pool.query(
        `SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?
         LIMIT 1`,
        [tableName, columnName]
    );
    return rows.length > 0;
}

async function indexExists(tableName, indexName) {
    const [rows] = await pool.query(
        `SELECT 1 FROM INFORMATION_SCHEMA.STATISTICS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?
         LIMIT 1`,
        [tableName, indexName]
    );
    return rows.length > 0;
}

async function constraintExists(tableName, constraintName) {
    const [rows] = await pool.query(
        `SELECT 1 FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND CONSTRAINT_NAME = ?
         LIMIT 1`,
        [tableName, constraintName]
    );
    return rows.length > 0;
}

async function ensureColumn(tableName, columnName, definition) {
    if (!(await columnExists(tableName, columnName))) {
        await pool.query(`ALTER TABLE \`${tableName}\` ADD COLUMN ${columnName} ${definition}`);
        console.log(`  [+] Added column ${tableName}.${columnName}`);
        return true;
    }
    console.log(`  [=] Column ${tableName}.${columnName} already exists (skipped)`);
    return false;
}

async function ensureIndex(tableName, indexName, statement) {
    if (!(await indexExists(tableName, indexName))) {
        await pool.query(statement);
        console.log(`  [+] Added index ${tableName}.${indexName}`);
        return true;
    }
    console.log(`  [=] Index ${tableName}.${indexName} already exists (skipped)`);
    return false;
}

async function ensureForeignKey(tableName, constraintName, statement) {
    if (!(await constraintExists(tableName, constraintName))) {
        await pool.query(statement);
        console.log(`  [+] Added foreign key ${tableName}.${constraintName}`);
        return true;
    }
    console.log(`  [=] Foreign key ${tableName}.${constraintName} already exists (skipped)`);
    return false;
}

function slugifyOrgName(name) {
    return String(name || "organization")
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 150) || "organization";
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

/**
 * Idempotent, strictly non-destructive Phase 3 TiDB schema migration.
 * Verified for TiDB v8.5.3-serverless (single-operation ALTER TABLEs + INFORMATION_SCHEMA guards).
 */
async function runPhase3Migration() {
    const [dbRows] = await pool.query("SELECT DATABASE() AS db, VERSION() AS ver");
    const activeDb = dbRows[0]?.db;
    const expectedDb = process.env.DB_NAME || "trusttrace";
    if (!activeDb || activeDb !== expectedDb) {
        throw new Error(`Safety abort: connected database "${activeDb}" does not match DB_NAME "${expectedDb}".`);
    }
    console.log(`[Phase 3] Target DB verified: ${activeDb} (${dbRows[0]?.ver})`);

    console.log("[Step 1/9] Creating new enterprise provenance tables (CREATE TABLE IF NOT EXISTS)...");
    await pool.query(`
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
        )
    `);
    await pool.query(`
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
        )
    `);
    await pool.query(`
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
            CONSTRAINT fk_custody_from_org FOREIGN KEY (from_organization_id) REFERENCES organizations(id) ON DELETE SET NULL,
            CONSTRAINT fk_custody_to_org FOREIGN KEY (to_organization_id) REFERENCES organizations(id) ON DELETE CASCADE,
            CONSTRAINT fk_custody_from_user FOREIGN KEY (from_user_id) REFERENCES users(id) ON DELETE SET NULL,
            CONSTRAINT fk_custody_to_user FOREIGN KEY (to_user_id) REFERENCES users(id) ON DELETE SET NULL,
            CONSTRAINT fk_custody_init_event FOREIGN KEY (initiated_event_id) REFERENCES product_events(id) ON DELETE SET NULL,
            CONSTRAINT fk_custody_accept_event FOREIGN KEY (accepted_event_id) REFERENCES product_events(id) ON DELETE SET NULL
        )
    `);
    await pool.query(`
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
        )
    `);
    await pool.query(`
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
        )
    `);

    console.log("[Step 2/9] Applying additive alterations to users...");
    await ensureColumn("users", "organization_id", "INT NULL");
    await ensureIndex("users", "idx_users_org", "ALTER TABLE users ADD INDEX idx_users_org (organization_id)");
    await ensureForeignKey(
        "users",
        "fk_users_organization",
        "ALTER TABLE users ADD CONSTRAINT fk_users_organization FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE SET NULL"
    );

    console.log("[Step 3/9] Applying additive alterations to products...");
    await ensureColumn("products", "organization_id", "INT NULL");
    await ensureColumn("products", "current_custody_org_id", "INT NULL");
    await ensureColumn("products", "product_commitment_hash", "VARCHAR(64) NULL");
    await ensureIndex("products", "idx_products_org", "ALTER TABLE products ADD INDEX idx_products_org (organization_id)");
    await ensureIndex("products", "idx_products_custody_org", "ALTER TABLE products ADD INDEX idx_products_custody_org (current_custody_org_id)");
    await ensureIndex("products", "idx_products_commitment", "ALTER TABLE products ADD INDEX idx_products_commitment (product_commitment_hash)");
    await ensureForeignKey(
        "products",
        "fk_products_organization",
        "ALTER TABLE products ADD CONSTRAINT fk_products_organization FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE SET NULL"
    );
    await ensureForeignKey(
        "products",
        "fk_products_custody_org",
        "ALTER TABLE products ADD CONSTRAINT fk_products_custody_org FOREIGN KEY (current_custody_org_id) REFERENCES organizations(id) ON DELETE SET NULL"
    );

    console.log("[Step 4/9] Applying additive alterations to blockchain_records...");
    await ensureColumn("blockchain_records", "tx_state", "VARCHAR(40) NOT NULL DEFAULT 'UNMAPPED'");
    await ensureIndex(
        "blockchain_records",
        "idx_blockchain_tx_state",
        "ALTER TABLE blockchain_records ADD INDEX idx_blockchain_tx_state (tx_state)"
    );

    console.log("[Step 5/9] Backfilling organizations and organization_members for existing users...");
    const [existingUsers] = await pool.query(
        "SELECT id, organization, role, organization_id FROM users ORDER BY id ASC"
    );

    let orgLinkedCount = 0;
    for (const u of existingUsers) {
        if (!u.organization || !u.organization.trim()) continue;
        const orgName = u.organization.trim();
        const slug = slugifyOrgName(orgName);
        const orgType = inferOrgTypeFromRole(u.role);

        await pool.query(
            `INSERT IGNORE INTO organizations (name, slug, org_type, status, verified, created_by)
             VALUES (?, ?, ?, 'ACTIVE', 1, ?)`,
            [orgName, slug, orgType, u.id]
        );

        const [orgRows] = await pool.query(
            "SELECT id FROM organizations WHERE slug = ? LIMIT 1",
            [slug]
        );
        if (orgRows.length > 0) {
            const orgId = orgRows[0].id;
            if (!u.organization_id) {
                await pool.query(
                    "UPDATE users SET organization_id = ? WHERE id = ? AND organization_id IS NULL",
                    [orgId, u.id]
                );
            }
            await pool.query(
                `INSERT IGNORE INTO organization_members (organization_id, user_id, member_role, status)
                 VALUES (?, ?, ?, 'ACTIVE')`,
                [orgId, u.id, u.role]
            );
            orgLinkedCount++;
        }
    }
    console.log(`  [=] Verified organization memberships for ${orgLinkedCount} user(s).`);

    console.log("[Step 6/9] Backfilling product_commitment_hash ONLY where NULL (legacy ownership remains NULL)...");
    const [uncommittedProducts] = await pool.query(
        `SELECT id, batch_id, product_name, origin, description, quantity, unit, created_at
         FROM products
         WHERE product_commitment_hash IS NULL`
    );

    for (const p of uncommittedProducts) {
        const { hash } = computeProductCommitmentHash(p);
        await pool.query(
            "UPDATE products SET product_commitment_hash = ? WHERE id = ? AND product_commitment_hash IS NULL",
            [hash, p.id]
        );
        console.log(`  [+] Computed product_commitment_hash for ${p.batch_id}`);
    }
    if (uncommittedProducts.length === 0) {
        console.log("  [=] All products already have product_commitment_hash (skipped).");
    }

    console.log("[Step 7/9] Mapping blockchain_records.status -> tx_state ONLY where UNMAPPED...");
    const [unmappedBcRows] = await pool.query(
        "SELECT id, status FROM blockchain_records WHERE tx_state = 'UNMAPPED'"
    );
    for (const bc of unmappedBcRows) {
        const mappedState = mapBlockchainStatusToTxState(bc.status);
        await pool.query(
            "UPDATE blockchain_records SET tx_state = ? WHERE id = ? AND tx_state = 'UNMAPPED'",
            [mappedState, bc.id]
        );
        console.log(`  [+] Mapped blockchain_records.id=${bc.id} (${bc.status} -> ${mappedState})`);
    }
    if (unmappedBcRows.length === 0) {
        console.log("  [=] No UNMAPPED blockchain_records remaining (skipped).");
    }

    console.log("[Step 8/9] Finalizing tx_state column default to NOT_ANCHORED for future records...");
    const [remainingUnmapped] = await pool.query(
        "SELECT COUNT(*) AS cnt FROM blockchain_records WHERE tx_state = 'UNMAPPED'"
    );
    if (Number(remainingUnmapped[0].cnt) > 0) {
        throw new Error("Aborting default update: UNMAPPED rows still exist in blockchain_records.");
    }
    await pool.query(
        "ALTER TABLE blockchain_records ALTER COLUMN tx_state SET DEFAULT 'NOT_ANCHORED'"
    );

    console.log("[Step 9/9] Phase 3 migration completed cleanly with all existing records preserved.");
}

if (require.main === module) {
    runPhase3Migration()
        .catch((err) => {
            console.error("Phase 3 migration failed:", err.message);
            process.exitCode = 1;
        })
        .finally(() => pool.end());
}

module.exports = {
    runPhase3Migration,
    slugifyOrgName,
    inferOrgTypeFromRole,
    mapBlockchainStatusToTxState
};
