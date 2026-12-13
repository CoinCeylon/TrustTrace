const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const bcrypt = require("bcryptjs");
require("dotenv").config = () => ({ parsed: {} });
const {
    runMigrations,
    seedInitialAdminIfEmpty
} = require("../src/config/migrate");
const {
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
} = require("../src/config/migratePhase3");
const {
    computeTableChecksum,
    computeManifestChecksum,
    verifyBackupIntegrity,
    getDeterministicOrderColumns,
    formatOrderByClause
} = require("../scripts/backup-db");
const {
    validateIsolatedTarget,
    buildLocalRestoreConnectionConfig,
    assertSafeEmptyLocalDatabase,
    parseForeignKeyParents,
    sortTablesByForeignKeys,
    disambiguateDuplicateForeignKeys,
    extractTemporalColumns,
    prepareInsertValues
} = require("../scripts/restore-isolated");

test("mapBlockchainStatusToTxState maps known statuses accurately and isolates unknown statuses", () => {
    assert.equal(mapBlockchainStatusToTxState("CONFIRMED"), "CONFIRMED");
    assert.equal(mapBlockchainStatusToTxState("confirmed"), "CONFIRMED");
    assert.equal(mapBlockchainStatusToTxState("PENDING"), "PENDING_CONFIRMATION");
    assert.equal(mapBlockchainStatusToTxState("PENDING_CONFIRMATION"), "PENDING_CONFIRMATION");
    assert.equal(mapBlockchainStatusToTxState("SUBMITTED"), "SUBMITTED");
    assert.equal(mapBlockchainStatusToTxState("PREPARING"), "PREPARING");
    assert.equal(mapBlockchainStatusToTxState("AWAITING_SIGNATURE"), "AWAITING_SIGNATURE");
    assert.equal(mapBlockchainStatusToTxState("FAILED"), "FAILED");
    assert.equal(mapBlockchainStatusToTxState("VERIFICATION_FAILED"), "VERIFICATION_FAILED");
    assert.equal(mapBlockchainStatusToTxState("NOT_ANCHORED"), "NOT_ANCHORED");

    for (const unexpected of [null, undefined, "", "   ", "CANCELLED", "VERIFYING", "ORPHANED"]) {
        const mapped = mapBlockchainStatusToTxState(unexpected);
        assert.equal(mapped, "UNKNOWN_STATUS");
        assert.notEqual(mapped, "NOT_ANCHORED");
        assert.notEqual(mapped, "CONFIRMED");
    }
});

test("slugifyOrgName and inferOrgTypeFromRole handle existing user organizations cleanly", () => {
    assert.equal(slugifyOrgName("Rovexa Supply Chain Ops"), "rovexa-supply-chain-ops");
    assert.equal(slugifyOrgName("Ceylon Cinnamon pvt ltd"), "ceylon-cinnamon-pvt-ltd");
    assert.equal(inferOrgTypeFromRole("ADMIN"), "PLATFORM_ADMIN");
    assert.equal(inferOrgTypeFromRole("PRODUCER"), "PRODUCER");
    assert.equal(inferOrgTypeFromRole("PROCESSOR"), "PROCESSOR");
    assert.equal(inferOrgTypeFromRole("DISTRIBUTOR"), "DISTRIBUTOR");
    assert.equal(inferOrgTypeFromRole("RETAILER"), "RETAILER");
});

test("validateIsolatedTarget blocks live trusttrace DB, TiDB Cloud hosts, and missing confirmation flag", () => {
    assert.throws(
        () => validateIsolatedTarget({ host: "127.0.0.1", targetDb: "trusttrace_restore_test" }),
        /--confirm-isolated-restore/
    );

    process.argv.push("--confirm-isolated-restore");
    try {
        assert.throws(
            () => validateIsolatedTarget({ host: "127.0.0.1", targetDb: "trusttrace" }),
            /strictly prohibited/
        );
        assert.throws(
            () => validateIsolatedTarget({ host: "127.0.0.1", targetDb: "production_db" }),
            /must start with/
        );
        assert.throws(
            () => validateIsolatedTarget({ host: "gateway01.prod.aws.tidbcloud.com", targetDb: "trusttrace_restore_test" }),
            /must NOT be the live TiDB Cloud host/
        );
        assert.throws(
            () => validateIsolatedTarget({ host: "10.0.0.5", targetDb: "trusttrace_restore_test" }),
            /restricted to local sandbox hosts/
        );

        assert.doesNotThrow(() =>
            validateIsolatedTarget({ host: "127.0.0.1", targetDb: "trusttrace_restore_test" })
        );
    } finally {
        const idx = process.argv.indexOf("--confirm-isolated-restore");
        if (idx !== -1) process.argv.splice(idx, 1);
    }
});

test("sortTablesByForeignKeys orders referenced parent tables strictly before dependent child tables", () => {
    const tables = {
        blockchain_records: {
            ddl: "CREATE TABLE `blockchain_records` (`id` int, `event_id` int, `product_id` int, CONSTRAINT `fk_1` FOREIGN KEY (`event_id`) REFERENCES `product_events` (`id`), CONSTRAINT `fk_2` FOREIGN KEY (`product_id`) REFERENCES `products` (`id`))"
        },
        custody_transfers: {
            ddl: "CREATE TABLE `custody_transfers` (`id` int, CONSTRAINT `fk_p` FOREIGN KEY (`product_id`) REFERENCES `products` (`id`), CONSTRAINT `fk_o` FOREIGN KEY (`to_organization_id`) REFERENCES `organizations` (`id`), CONSTRAINT `fk_e` FOREIGN KEY (`initiated_event_id`) REFERENCES `product_events` (`id`))"
        },
        product_events: {
            ddl: "CREATE TABLE `product_events` (`id` int, `product_id` int, CONSTRAINT `fk_1` FOREIGN KEY (`product_id`) REFERENCES `products` (`id`))"
        },
        products: {
            ddl: "CREATE TABLE `products` (`id` int, `organization_id` int, CONSTRAINT `fk_org` FOREIGN KEY (`organization_id`) REFERENCES `organizations` (`id`))"
        },
        organizations: {
            ddl: "CREATE TABLE `organizations` (`id` int, `created_by` int, CONSTRAINT `fk_u` FOREIGN KEY (`created_by`) REFERENCES `users` (`id`))"
        },
        users: {
            ddl: "CREATE TABLE `users` (`id` int)"
        }
    };

    const ordered = sortTablesByForeignKeys(tables);
    const pos = Object.fromEntries(ordered.map((t, i) => [t, i]));

    assert.ok(pos.users < pos.organizations);
    assert.ok(pos.organizations < pos.products);
    assert.ok(pos.products < pos.product_events);
    assert.ok(pos.product_events < pos.blockchain_records);
    assert.ok(pos.product_events < pos.custody_transfers);
    assert.deepEqual(parseForeignKeyParents(tables.blockchain_records.ddl).sort(), [
        "product_events",
        "products"
    ]);

    // Cycle detection
    assert.throws(
        () =>
            sortTablesByForeignKeys({
                a: { ddl: "CREATE TABLE a (b_id int, FOREIGN KEY (b_id) REFERENCES b(id))" },
                b: { ddl: "CREATE TABLE b (a_id int, FOREIGN KEY (a_id) REFERENCES a(id))" }
            }),
        /Cyclic foreign-key dependency/
    );
});

test("getDeterministicOrderColumns uses primary-key metadata and falls back to all columns when no PK exists", async () => {
    const compositePkConn = {
        async query(sql) {
            if (sql.includes("KEY_COLUMN_USAGE")) {
                return [[{ COLUMN_NAME: "organization_id" }, { COLUMN_NAME: "user_id" }]];
            }
            return [[]];
        }
    };
    const pkResult = await getDeterministicOrderColumns(compositePkConn, "org_junction");
    assert.deepEqual(pkResult.primaryKey, ["organization_id", "user_id"]);
    assert.equal(formatOrderByClause(pkResult.orderByColumns), " ORDER BY `organization_id` ASC, `user_id` ASC");

    const noPkConn = {
        async query(sql) {
            if (sql.includes("KEY_COLUMN_USAGE")) return [[]];
            return [[{ COLUMN_NAME: "event_ts" }, { COLUMN_NAME: "payload" }]];
        }
    };
    const noPkResult = await getDeterministicOrderColumns(noPkConn, "legacy_log");
    assert.deepEqual(noPkResult.primaryKey, []);
    assert.deepEqual(noPkResult.orderByColumns, ["event_ts", "payload"]);
    assert.equal(formatOrderByClause(noPkResult.orderByColumns), " ORDER BY `event_ts` ASC, `payload` ASC");
});

test("verifyBackupIntegrity verifies self-contained snapshot checksums and detects tampering offline", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trusttrace-backup-test-"));
    const filePath = path.join(tmpDir, "snapshot.json");

    try {
        const rows = [{ id: 1, batch_id: "CT-001" }];
        const tables = {
            products: {
                ddl: "CREATE TABLE `products` (`id` int PRIMARY KEY, `batch_id` varchar(50))",
                primaryKey: ["id"],
                orderByColumns: ["id"],
                rowCount: 1,
                sha256: computeTableChecksum(rows),
                rows
            }
        };
        const snapshot = {
            createdAt: "2026-12-12T00:00:00.000Z",
            tables,
            manifestSha256: computeManifestChecksum(tables)
        };
        fs.writeFileSync(filePath, JSON.stringify(snapshot), "utf8");

        assert.equal(verifyBackupIntegrity(filePath).valid, true);

        // Tamper with a row inside the backup file
        snapshot.tables.products.rows[0].batch_id = "TAMPERED";
        fs.writeFileSync(filePath, JSON.stringify(snapshot), "utf8");
        assert.throws(() => verifyBackupIntegrity(filePath), /Self-check failed/);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("disambiguateDuplicateForeignKeys renames duplicate and long FK constraints deterministically while preserving clauses", () => {
    const tables = {
        products: {
            ddl: "CREATE TABLE `products` (`id` int NOT NULL, PRIMARY KEY (`id`))"
        },
        product_events: {
            ddl: "CREATE TABLE `product_events` (`id` int, `product_id` int, CONSTRAINT `fk_1` FOREIGN KEY (`product_id`) REFERENCES `products` (`id`) ON DELETE CASCADE ON UPDATE RESTRICT)"
        },
        blockchain_records: {
            ddl: "CREATE TABLE `blockchain_records` (`id` int, `event_id` int, `product_id` int, CONSTRAINT `fk_1` FOREIGN KEY (`event_id`) REFERENCES `product_events` (`id`) ON DELETE RESTRICT, CONSTRAINT `fk_blockchain_unique_prod` FOREIGN KEY (`product_id`) REFERENCES `products` (`id`) ON DELETE SET NULL)"
        },
        very_long_supply_chain_table_name_for_identifier_limit_testing: {
            ddl: "CREATE TABLE `very_long_supply_chain_table_name_for_identifier_limit_testing` (`id` int, `p_id` int, CONSTRAINT `fk_extremely_long_constraint_name_that_exceeds_mysql_sixty_four_character_limit` FOREIGN KEY (`p_id`) REFERENCES `products` (`id`) ON UPDATE CASCADE)"
        }
    };

    const order = [
        "products",
        "product_events",
        "blockchain_records",
        "very_long_supply_chain_table_name_for_identifier_limit_testing"
    ];

    const run1 = disambiguateDuplicateForeignKeys(tables, order);
    const run2 = disambiguateDuplicateForeignKeys(tables, order);

    // Deterministic across repeated runs
    assert.deepEqual(run1, run2);

    // Original DDL objects were not mutated
    assert.ok(tables.product_events.ddl.includes("CONSTRAINT `fk_1`"));
    assert.ok(tables.blockchain_records.ddl.includes("CONSTRAINT `fk_1`"));

    // Duplicate fk_1 renamed descriptively per table
    assert.ok(run1.transformedDdls.product_events.includes("CONSTRAINT `fk_product_events_1` FOREIGN KEY (`product_id`) REFERENCES `products` (`id`) ON DELETE CASCADE ON UPDATE RESTRICT"));
    assert.ok(run1.transformedDdls.blockchain_records.includes("CONSTRAINT `fk_blockchain_records_1` FOREIGN KEY (`event_id`) REFERENCES `product_events` (`id`) ON DELETE RESTRICT"));

    // Unique constraint name preserved unchanged
    assert.ok(run1.transformedDdls.blockchain_records.includes("CONSTRAINT `fk_blockchain_unique_prod` FOREIGN KEY (`product_id`) REFERENCES `products` (`id`) ON DELETE SET NULL"));

    // Every FK constraint name across the entire schema is unique and <= 64 chars
    const allConstraintNames = [];
    for (const t of order) {
        const regex = /\bCONSTRAINT\s+`([^`]+)`\s+FOREIGN\s+KEY/gi;
        let m;
        while ((m = regex.exec(run1.transformedDdls[t])) !== null) {
            allConstraintNames.push(m[1]);
            assert.ok(m[1].length <= 64, `Identifier too long: ${m[1]}`);
        }
    }
    assert.equal(new Set(allConstraintNames.map((n) => n.toLowerCase())).size, allConstraintNames.length);
});

test("assertSafeEmptyLocalDatabase rejects TiDB servers and non-empty target databases", async () => {
    const tidbConn = {
        async query() {
            return [[{ version: "8.0.11-TiDB-v8.5.3-serverless", db: "trusttrace_restore_test" }]];
        }
    };
    await assert.rejects(
        () => assertSafeEmptyLocalDatabase(tidbConn, "trusttrace_restore_test"),
        /appears to be TiDB/
    );

    const nonEmptyConn = {
        async query(sql) {
            if (sql.includes("VERSION()")) {
                return [[{ version: "8.0.36", db: "trusttrace_restore_test" }]];
            }
            return [[{ Tables_in_trusttrace_restore_test: "products" }]];
        }
    };
    await assert.rejects(
        () => assertSafeEmptyLocalDatabase(nonEmptyConn, "trusttrace_restore_test"),
        /is not empty/
    );

    const cleanEmptyConn = {
        async query(sql) {
            if (sql.includes("VERSION()")) {
                return [[{ version: "8.0.36", db: "trusttrace_restore_test" }]];
            }
            return [[]];
        }
    };
    await assert.doesNotReject(() => assertSafeEmptyLocalDatabase(cleanEmptyConn, "trusttrace_restore_test"));
});

test("buildLocalRestoreConnectionConfig enforces loopback-only TLS/CA/RSA without allowPublicKeyRetrieval", () => {
    assert.throws(
        () =>
            buildLocalRestoreConnectionConfig({
                host: "gateway01.prod.aws.tidbcloud.com",
                port: 4000,
                user: "u",
                password: "p",
                targetDb: "trusttrace_restore_test"
            }),
        /non-loopback host/
    );

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trusttrace-ssl-test-"));
    try {
        const fakeCa = path.join(tmpDir, "ca.pem");
        const fakeKey = path.join(tmpDir, "public_key.pem");
        fs.writeFileSync(fakeCa, "FAKE-CA-CERT", "utf8");
        fs.writeFileSync(fakeKey, "FAKE-RSA-KEY", "utf8");

        const caCfg = buildLocalRestoreConnectionConfig({
            host: "127.0.0.1",
            port: 3306,
            user: "tt",
            password: "pw",
            targetDb: "trusttrace_restore_test",
            sslCaPath: fakeCa
        });
        assert.equal(caCfg.authMode, "tls-verified-ca");
        assert.equal(caCfg.options.ssl.rejectUnauthorized, true);
        assert.equal(caCfg.options.allowPublicKeyRetrieval, undefined);

        const rsaCfg = buildLocalRestoreConnectionConfig({
            host: "127.0.0.1",
            port: 3306,
            user: "tt",
            password: "pw",
            targetDb: "trusttrace_restore_test",
            sslCaPath: null,
            rsaPublicKeyPath: fakeKey
        });
        assert.equal(rsaCfg.authMode, "pinned-rsa-public-key");
        assert.equal(rsaCfg.options.serverPublicKey, "FAKE-RSA-KEY");
        assert.equal(rsaCfg.options.allowPublicKeyRetrieval, undefined);

        const loopbackCfg = buildLocalRestoreConnectionConfig({
            host: "127.0.0.1",
            port: 3306,
            user: "tt",
            password: "pw",
            targetDb: "trusttrace_restore_test",
            sslCaPath: null,
            rsaPublicKeyPath: null
        });
        assert.equal(loopbackCfg.authMode, "tls-loopback-encrypted");
        assert.equal(loopbackCfg.options.ssl.rejectUnauthorized, false);
        assert.equal(loopbackCfg.options.allowPublicKeyRetrieval, undefined);
    } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test("extractTemporalColumns identifies only TIMESTAMP/DATETIME/DATE columns and excludes VARCHAR/TEXT/CHAR/JSON", () => {
    const productEventsDdl = [
        "CREATE TABLE `product_events` (",
        "  `id` int NOT NULL AUTO_INCREMENT,",
        "  `product_id` int NOT NULL,",
        "  `event_type` varchar(100) NOT NULL,",
        "  `notes` text DEFAULT NULL,",
        "  `created_at` timestamp DEFAULT CURRENT_TIMESTAMP,",
        "  `event_timestamp` varchar(40) DEFAULT NULL,",
        "  `scheduled_dt` datetime(3) DEFAULT NULL,",
        "  `harvest_date` date DEFAULT NULL,",
        "  `raw_meta` json DEFAULT NULL,",
        "  `code` char(10) DEFAULT NULL,",
        "  PRIMARY KEY (`id`) /*T![clustered_index] CLUSTERED */",
        ") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4"
    ].join("\n");

    const temporal = extractTemporalColumns(productEventsDdl);
    assert.deepEqual([...temporal].sort(), ["created_at", "harvest_date", "scheduled_dt"]);
    assert.equal(temporal.has("event_timestamp"), false);
    assert.equal(temporal.has("notes"), false);
    assert.equal(temporal.has("raw_meta"), false);
    assert.equal(temporal.has("code"), false);

    // Also verify single-line DDL with inline DECIMAL(12,2) and ENUM('a','b')
    const singleLine = "CREATE TABLE `t` (`id` int, `price` decimal(12,2), `kind` enum('a','b'), `confirmed_at` timestamp NULL, `ts_str` varchar(40))";
    assert.deepEqual([...extractTemporalColumns(singleLine)], ["confirmed_at"]);
});

test("prepareInsertValues converts only temporal columns to Date and preserves ISO strings in VARCHAR/TEXT/CHAR/JSON verbatim", () => {
    const ddl = `CREATE TABLE \`sample\` (
        \`id\` int NOT NULL,
        \`created_at\` timestamp DEFAULT CURRENT_TIMESTAMP,
        \`confirmed_at\` datetime NULL,
        \`event_timestamp\` varchar(40) DEFAULT NULL,
        \`notes_iso\` text DEFAULT NULL,
        \`tag_char\` char(30) DEFAULT NULL,
        \`payload\` json DEFAULT NULL,
        \`amount\` decimal(12,2) DEFAULT NULL,
        \`unicode_loc\` varchar(100) DEFAULT NULL
    )`;
    const temporalCols = extractTemporalColumns(ddl);
    const row = {
        id: 90009,
        created_at: "2026-12-11T09:29:18.000Z",
        confirmed_at: null,
        event_timestamp: "2026-12-11T14:59:18.548Z",
        notes_iso: "2026-12-11T14:59:18.548Z",
        tag_char: "2026-12-11T14:59:18.548Z",
        payload: "2026-12-11T14:59:18.548Z",
        amount: "100.00",
        unicode_loc: "Matale — ශ්‍රී ලංකා"
    };

    const cols = Object.keys(row);
    const vals = prepareInsertValues(row, cols, temporalCols);

    assert.equal(vals[0], 90009);
    assert.ok(vals[1] instanceof Date);
    assert.equal(vals[1].toISOString(), "2026-12-11T09:29:18.000Z");
    assert.equal(vals[2], null);
    assert.equal(typeof vals[3], "string");
    assert.equal(vals[3], "2026-12-11T14:59:18.548Z");
    assert.equal(typeof vals[4], "string");
    assert.equal(vals[4], "2026-12-11T14:59:18.548Z");
    assert.equal(typeof vals[5], "string");
    assert.equal(vals[5], "2026-12-11T14:59:18.548Z");
    assert.equal(typeof vals[6], "string");
    assert.equal(vals[6], "2026-12-11T14:59:18.548Z");
    assert.equal(vals[7], "100.00");
    assert.equal(vals[8], "Matale — ශ්‍රී ලංකා");
});

test("schema-aware round-trip on synthetic product_events fixture preserves exact SHA-256 checksum", () => {
    const ddl = [
        "CREATE TABLE `product_events` (",
        "  `id` int NOT NULL AUTO_INCREMENT,",
        "  `product_id` int NOT NULL,",
        "  `event_type` varchar(100) NOT NULL,",
        "  `location` varchar(200) DEFAULT NULL,",
        "  `organization` varchar(150) DEFAULT NULL,",
        "  `notes` text,",
        "  `event_hash` varchar(64) DEFAULT NULL,",
        "  `created_at` timestamp NULL DEFAULT CURRENT_TIMESTAMP,",
        "  `event_timestamp` varchar(40) DEFAULT NULL,",
        "  `previous_hash` varchar(64) DEFAULT NULL,",
        "  `hash_version` varchar(20) NOT NULL DEFAULT 'v2',",
        "  `created_by` int DEFAULT NULL,",
        "  PRIMARY KEY (`id`)",
        ") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin"
    ].join("\n");

    const rows = [
        {
            id: 1,
            product_id: 1,
            event_type: "PRODUCT_CREATED",
            location: "Matale, Sri Lanka — මාතලේ",
            organization: "Ceylon Cinnamon pvt ltd",
            notes: "Legacy event",
            event_hash: "4def75e2065472e072a350ff8b19239076abe77433cb605998281fcf3acc9cd2",
            created_at: "2026-12-11T00:41:14.000Z",
            event_timestamp: null,
            previous_hash: null,
            hash_version: "v1-legacy",
            created_by: null
        },
        {
            id: 2,
            product_id: 1,
            event_type: "PRODUCT_INSPECTED",
            location: "Colombo Export Terminal",
            organization: "Rovexa Supply Chain Ops",
            notes: "Timestamp string inside VARCHAR must remain exact ISO string",
            event_hash: "a".repeat(64),
            created_at: "2026-12-12T08:15:00.000Z",
            event_timestamp: "2026-12-12T08:15:00.548Z",
            previous_hash: "4def75e2065472e072a350ff8b19239076abe77433cb605998281fcf3acc9cd2",
            hash_version: "v2",
            created_by: 1
        }
    ];

    const expectedSha256 = computeTableChecksum(
        rows.map((r) => ({ ...r, created_at: new Date(r.created_at) }))
    );

    const temporalCols = extractTemporalColumns(ddl);
    assert.deepEqual([...temporalCols], ["created_at"]);

    const simulatedRestoredRows = rows.map((row) => {
        const cols = Object.keys(row);
        const prepared = prepareInsertValues(row, cols, temporalCols);
        const restored = {};
        cols.forEach((c, idx) => {
            restored[c] = prepared[idx] instanceof Date ? new Date(prepared[idx].toISOString()) : prepared[idx];
        });
        return restored;
    });

    assert.equal(computeTableChecksum(simulatedRestoredRows), expectedSha256);
});

test("seedInitialAdminIfEmpty requires explicit DEMO_ADMIN_PASSWORD when users table is empty and preserves existing users", async () => {
    const insertCalls = [];
    const emptyUsersDb = {
        async query(sql, params) {
            if (/SELECT COUNT\(\*\)/i.test(sql)) {
                return [[{ cnt: 0 }]];
            }
            insertCalls.push({ sql, params });
            return [{ insertId: 1 }];
        }
    };

    // 1. Missing or blank DEMO_ADMIN_PASSWORD fails safely without inserting any admin user
    await assert.rejects(
        () => seedInitialAdminIfEmpty(emptyUsersDb, {}),
        /DEMO_ADMIN_PASSWORD must be explicitly configured/
    );
    await assert.rejects(
        () => seedInitialAdminIfEmpty(emptyUsersDb, { DEMO_ADMIN_PASSWORD: "   " }),
        /DEMO_ADMIN_PASSWORD must be explicitly configured/
    );
    await assert.rejects(
        () => seedInitialAdminIfEmpty(emptyUsersDb, { DEMO_ADMIN_PASSWORD: "short" }),
        /at least 8 characters/
    );
    assert.equal(insertCalls.length, 0);

    // 2. Explicit DEMO_ADMIN_PASSWORD seeds initial admin using bcrypt hash (never plaintext)
    const testSecret = `TestAdminPass_${Date.now()}`;
    const seeded = await seedInitialAdminIfEmpty(emptyUsersDb, { DEMO_ADMIN_PASSWORD: testSecret });
    assert.deepEqual(seeded, { seeded: true, email: "admin@trusttrace.io" });
    assert.equal(insertCalls.length, 1);
    assert.equal(insertCalls[0].params[1], "admin@trusttrace.io");
    assert.equal(insertCalls[0].params[3], "ADMIN");
    assert.notEqual(insertCalls[0].params[2], testSecret);
    assert.equal(await bcrypt.compare(testSecret, insertCalls[0].params[2]), true);

    // 3. Existing users preserve normal startup even when DEMO_ADMIN_PASSWORD is unset
    const existingCalls = [];
    const populatedUsersDb = {
        async query(sql, params) {
            if (/SELECT COUNT\(\*\)/i.test(sql)) {
                return [[{ cnt: 2 }]];
            }
            existingCalls.push({ sql, params });
            return [[]];
        }
    };
    const skipped = await seedInitialAdminIfEmpty(populatedUsersDb, {});
    assert.deepEqual(skipped, { seeded: false, reason: "users_already_exist" });
    assert.equal(existingCalls.length, 0);

    // 4. Full runMigrations preserves normal startup when users already exist and DEMO_ADMIN_PASSWORD is unset
    const allSchemaQueries = [];
    const populatedSchemaDb = {
        async query(sql) {
            allSchemaQueries.push(sql);
            if (/FROM INFORMATION_SCHEMA\./i.test(sql)) {
                return [[{ "1": 1 }]];
            }
            if (/SELECT COUNT\(\*\)/i.test(sql)) {
                return [[{ cnt: 2 }]];
            }
            return [[]];
        }
    };
    await assert.doesNotReject(() => runMigrations(populatedSchemaDb, {}));
    assert.equal(allSchemaQueries.some((q) => /INSERT INTO users/i.test(q)), false);
});

test("verifyIsolatedPrivileges parses quoted MySQL grants and requires UPDATE", async () => {
    const existing = {
        async query() {
            return [[
                { Grants: "GRANT USAGE ON *.* TO `trusttrace_restore`@`127.0.0.1`" },
                { Grants: "GRANT SELECT, INSERT, CREATE, REFERENCES, INDEX, ALTER ON `trusttrace_restore_test`.* TO `trusttrace_restore`@`127.0.0.1`" }
            ]];
        }
    };
    await assert.rejects(
        () => verifyIsolatedPrivileges(existing, "trusttrace_restore_test"),
        /missing required privilege\(s\).*UPDATE/
    );

    const sufficient = {
        async query() {
            return [[
                { Grants: "GRANT USAGE ON *.* TO `trusttrace_restore`@`127.0.0.1`" },
                { Grants: "GRANT SELECT, INSERT, UPDATE, CREATE, REFERENCES, INDEX, ALTER ON `trusttrace_restore_test`.* TO `trusttrace_restore`@`127.0.0.1`" }
            ]];
        }
    };
    await assert.doesNotReject(() => verifyIsolatedPrivileges(sufficient, "trusttrace_restore_test"));
});

test("validateSqlIdentifier enforces strict alphanumeric/underscore allowlist", () => {
    assert.equal(validateSqlIdentifier("blockchain_records", "table"), "blockchain_records");
    assert.equal(validateSqlIdentifier("tx_state", "column"), "tx_state");

    for (const bad of ["", "users; DROP TABLE users", "bad-name", "col name", "a".repeat(65), "`users`"]) {
        assert.throws(() => validateSqlIdentifier(bad, "identifier"), /Invalid SQL identifier/);
    }
});

test("validateIsolatedMigrationTarget and assertSafeIsolatedMySqlConnection enforce strict local MySQL boundaries", async () => {
    const baseEnv = { DB_HOST: "gateway01.ap-southeast-1.prod.aws.tidbcloud.com", DB_NAME: "trusttrace" };

    // Missing confirmation flag
    assert.throws(
        () =>
            validateIsolatedMigrationTarget({
                host: "127.0.0.1",
                port: 3306,
                targetDb: "trusttrace_restore_test",
                argv: ["node", "migratePhase3.js", "--isolated-local"],
                env: baseEnv
            }),
        /--confirm-isolated-migration/
    );

    const validArgv = ["node", "migratePhase3.js", "--isolated-local", "--confirm-isolated-migration"];

    // Remote hosts, TiDB host, non-3306 port, live DB name, and unprefixed DBs must fail
    assert.throws(
        () => validateIsolatedMigrationTarget({ host: "10.0.0.8", port: 3306, targetDb: "trusttrace_restore_test", argv: validArgv, env: baseEnv }),
        /restricted to 127\.0\.0\.1 or localhost/
    );
    assert.throws(
        () => validateIsolatedMigrationTarget({ host: "gateway01.ap-southeast-1.prod.aws.tidbcloud.com", port: 3306, targetDb: "trusttrace_restore_test", argv: validArgv, env: baseEnv }),
        /must NOT be TiDB Cloud/
    );
    assert.throws(
        () => validateIsolatedMigrationTarget({ host: "127.0.0.1", port: 4000, targetDb: "trusttrace_restore_test", argv: validArgv, env: baseEnv }),
        /port must be 3306/
    );
    assert.throws(
        () => validateIsolatedMigrationTarget({ host: "127.0.0.1", port: 3306, targetDb: "trusttrace", argv: validArgv, env: baseEnv }),
        /strictly prohibited/
    );
    assert.throws(
        () => validateIsolatedMigrationTarget({ host: "127.0.0.1", port: 3306, targetDb: "other_db", argv: validArgv, env: baseEnv }),
        /must start with one of/
    );

    const ok = validateIsolatedMigrationTarget({
        host: "127.0.0.1",
        port: 3306,
        targetDb: "trusttrace_restore_test",
        argv: validArgv,
        env: baseEnv
    });
    assert.deepEqual(ok, { host: "127.0.0.1", port: 3306, targetDb: "trusttrace_restore_test" });

    // Runtime server identity check rejects TiDB and mismatched DB
    await assert.rejects(
        () =>
            assertSafeIsolatedMySqlConnection(
                { async query() { return [[{ version: "8.0.11-TiDB-v8.5.3-serverless", db: "trusttrace_restore_test" }]]; } },
                "trusttrace_restore_test"
            ),
        /appears to be TiDB/
    );
    await assert.rejects(
        () =>
            assertSafeIsolatedMySqlConnection(
                { async query() { return [[{ version: "8.0.45", db: "trusttrace" }]]; } },
                "trusttrace_restore_test"
            ),
        /does not match expected isolated target/
    );
    const verified = await assertSafeIsolatedMySqlConnection(
        { async query() { return [[{ version: "8.0.45", db: "trusttrace_restore_test" }]]; } },
        "trusttrace_restore_test"
    );
    assert.equal(verified.serverVersion, "8.0.45");
});

test("verifyBaseSchemaPreconditions detects missing tables, missing columns, and incompatible primary key types", async () => {
    const validTables = ["users", "products", "product_events", "blockchain_records"];
    const validColumns = {
        users: [
            { COLUMN_NAME: "id", DATA_TYPE: "int", COLUMN_TYPE: "int" },
            { COLUMN_NAME: "name", DATA_TYPE: "varchar", COLUMN_TYPE: "varchar(120)" },
            { COLUMN_NAME: "email", DATA_TYPE: "varchar", COLUMN_TYPE: "varchar(190)" },
            { COLUMN_NAME: "role", DATA_TYPE: "varchar", COLUMN_TYPE: "varchar(30)" },
            { COLUMN_NAME: "organization", DATA_TYPE: "varchar", COLUMN_TYPE: "varchar(150)" }
        ],
        products: [
            { COLUMN_NAME: "id", DATA_TYPE: "int", COLUMN_TYPE: "int" },
            { COLUMN_NAME: "batch_id", DATA_TYPE: "varchar", COLUMN_TYPE: "varchar(50)" },
            { COLUMN_NAME: "product_name", DATA_TYPE: "varchar", COLUMN_TYPE: "varchar(150)" },
            { COLUMN_NAME: "origin", DATA_TYPE: "varchar", COLUMN_TYPE: "varchar(150)" },
            { COLUMN_NAME: "description", DATA_TYPE: "text", COLUMN_TYPE: "text" },
            { COLUMN_NAME: "quantity", DATA_TYPE: "decimal", COLUMN_TYPE: "decimal(12,2)" },
            { COLUMN_NAME: "unit", DATA_TYPE: "varchar", COLUMN_TYPE: "varchar(30)" },
            { COLUMN_NAME: "created_at", DATA_TYPE: "timestamp", COLUMN_TYPE: "timestamp" }
        ],
        product_events: [
            { COLUMN_NAME: "id", DATA_TYPE: "int", COLUMN_TYPE: "int" },
            { COLUMN_NAME: "product_id", DATA_TYPE: "int", COLUMN_TYPE: "int" },
            { COLUMN_NAME: "event_type", DATA_TYPE: "varchar", COLUMN_TYPE: "varchar(100)" },
            { COLUMN_NAME: "event_hash", DATA_TYPE: "varchar", COLUMN_TYPE: "varchar(64)" },
            { COLUMN_NAME: "created_at", DATA_TYPE: "timestamp", COLUMN_TYPE: "timestamp" }
        ],
        blockchain_records: [
            { COLUMN_NAME: "id", DATA_TYPE: "int", COLUMN_TYPE: "int" },
            { COLUMN_NAME: "event_id", DATA_TYPE: "int", COLUMN_TYPE: "int" },
            { COLUMN_NAME: "status", DATA_TYPE: "varchar", COLUMN_TYPE: "varchar(30)" }
        ]
    };

    const makeMockSchemaDb = ({ tables = validTables, columns = validColumns, pkOverride = {} } = {}) => ({
        async query(sql, params) {
            if (/FROM INFORMATION_SCHEMA\.TABLES/i.test(sql)) {
                return [tables.map((t) => ({ TABLE_NAME: t }))];
            }
            if (/FROM INFORMATION_SCHEMA\.COLUMNS/i.test(sql)) {
                return [columns[params[0]] || []];
            }
            if (/FROM INFORMATION_SCHEMA\.KEY_COLUMN_USAGE/i.test(sql)) {
                const pk = pkOverride[params[0]] || ["id"];
                return [pk.map((c) => ({ COLUMN_NAME: c }))];
            }
            return [[]];
        }
    });

    await assert.doesNotReject(() => verifyBaseSchemaPreconditions(makeMockSchemaDb()));

    // Missing table
    await assert.rejects(
        () => verifyBaseSchemaPreconditions(makeMockSchemaDb({ tables: ["users", "products", "product_events"] })),
        /required table "blockchain_records" does not exist/
    );

    // Missing column
    const missingCol = {
        ...validColumns,
        users: validColumns.users.filter((c) => c.COLUMN_NAME !== "organization")
    };
    await assert.rejects(
        () => verifyBaseSchemaPreconditions(makeMockSchemaDb({ columns: missingCol })),
        /required column "users\.organization" is missing/
    );

    // Incompatible unsigned PK type
    const unsignedPk = {
        ...validColumns,
        products: validColumns.products.map((c) =>
            c.COLUMN_NAME === "id" ? { COLUMN_NAME: "id", DATA_TYPE: "int", COLUMN_TYPE: "int unsigned" } : c
        )
    };
    await assert.rejects(
        () => verifyBaseSchemaPreconditions(makeMockSchemaDb({ columns: unsignedPk })),
        /expected signed INT/
    );
});

test("organization slug collision disambiguation handles punctuation collisions, normalized names, non-Latin names, and role conflicts", async () => {
    const orgs = [];
    let nextOrgId = 1;
    const mockDb = {
        async query(sql, params) {
            if (/SELECT id, name, slug FROM organizations WHERE LOWER\(TRIM\(name\)\) = \?/i.test(sql)) {
                const found = orgs.filter((o) => normalizeOrgNameKey(o.name) === params[0]);
                return [found.slice(0, 1)];
            }
            if (/SELECT id(, name)? FROM organizations WHERE slug = \?/i.test(sql)) {
                const found = orgs.filter((o) => o.slug === params[0]);
                return [found.slice(0, 1)];
            }
            if (/^INSERT INTO organizations\b/i.test(sql)) {
                const [name, slug, org_type, created_by] = params;
                const row = { id: nextOrgId++, name, slug, org_type, created_by };
                orgs.push(row);
                return [{ insertId: row.id }];
            }
            throw new Error(`Unexpected SQL: ${sql}`);
        }
    };

    // 1. Punctuation collision: "Tea & Co" vs "Tea Co" must NOT merge
    const teaAmp = await resolveOrCreateOrganization(mockDb, { name: "Tea & Co", orgType: "PRODUCER", createdBy: 1 });
    const teaPlain = await resolveOrCreateOrganization(mockDb, { name: "Tea Co", orgType: "PROCESSOR", createdBy: 2 });
    assert.notEqual(teaAmp.id, teaPlain.id);
    assert.equal(teaAmp.slug, "tea-co");
    assert.notEqual(teaPlain.slug, teaAmp.slug);
    assert.ok(teaPlain.slug.startsWith("tea-co-"));

    // 2. Identical normalized name (whitespace + case + NFD/NFC) reuses existing org
    const teaAmpAgain = await resolveOrCreateOrganization(mockDb, { name: "  tea  &  co ", orgType: "PRODUCER", createdBy: 3 });
    assert.equal(teaAmpAgain.id, teaAmp.id);
    assert.equal(teaAmpAgain.created, false);
    assert.equal(normalizeOrgName("Cafe\u0301   Co"), "Café Co");

    // 3. Non-Latin org names both collapse to "organization" base slug, so second gets deterministic hash suffix
    const sinhalaOrg = await resolveOrCreateOrganization(mockDb, { name: "කුරුඳු සමූහය", orgType: "PRODUCER", createdBy: 4 });
    const tamilOrg = await resolveOrCreateOrganization(mockDb, { name: "தேயிலை நிறுவனம்", orgType: "PROCESSOR", createdBy: 5 });
    assert.notEqual(sinhalaOrg.id, tamilOrg.id);
    assert.equal(sinhalaOrg.slug, "organization");
    assert.equal(tamilOrg.slug, buildDisambiguatedSlug("தேயிலை நிறுவனம்"));
    assert.notEqual(sinhalaOrg.slug, tamilOrg.slug);

    // 4. Deterministic org-type selection priority
    const conflict = selectDeterministicOrgType(["RETAILER", "PRODUCER", "ADMIN"]);
    assert.equal(conflict.orgType, "PLATFORM_ADMIN");
    assert.equal(conflict.hasRoleConflict, true);
    assert.equal(selectDeterministicOrgType(["DISTRIBUTOR"]).hasRoleConflict, false);
});

test("runPhase3Migration preserves existing records, seeds audit head, runs idempotently, and aborts on concurrent UNMAPPED rows", async () => {
    function buildMigrationMockDb(existingAuditLogs = [], { existingAuditChainState = false } = {}) {
        const tables = new Set(["users", "products", "product_events", "blockchain_records"]);
        if (existingAuditChainState) tables.add("audit_chain_state");
        const state = {
            tables,
            columns: {
                users: [
                    { COLUMN_NAME: "id", DATA_TYPE: "int", COLUMN_TYPE: "int" },
                    { COLUMN_NAME: "name", DATA_TYPE: "varchar", COLUMN_TYPE: "varchar(120)" },
                    { COLUMN_NAME: "email", DATA_TYPE: "varchar", COLUMN_TYPE: "varchar(190)" },
                    { COLUMN_NAME: "role", DATA_TYPE: "varchar", COLUMN_TYPE: "varchar(30)" },
                    { COLUMN_NAME: "organization", DATA_TYPE: "varchar", COLUMN_TYPE: "varchar(150)" }
                ],
                products: [
                    { COLUMN_NAME: "id", DATA_TYPE: "int", COLUMN_TYPE: "int" },
                    { COLUMN_NAME: "batch_id", DATA_TYPE: "varchar", COLUMN_TYPE: "varchar(50)" },
                    { COLUMN_NAME: "product_name", DATA_TYPE: "varchar", COLUMN_TYPE: "varchar(150)" },
                    { COLUMN_NAME: "origin", DATA_TYPE: "varchar", COLUMN_TYPE: "varchar(150)" },
                    { COLUMN_NAME: "description", DATA_TYPE: "text", COLUMN_TYPE: "text" },
                    { COLUMN_NAME: "quantity", DATA_TYPE: "decimal", COLUMN_TYPE: "decimal(12,2)" },
                    { COLUMN_NAME: "unit", DATA_TYPE: "varchar", COLUMN_TYPE: "varchar(30)" },
                    { COLUMN_NAME: "created_at", DATA_TYPE: "timestamp", COLUMN_TYPE: "timestamp" }
                ],
                product_events: [
                    { COLUMN_NAME: "id", DATA_TYPE: "int", COLUMN_TYPE: "int" },
                    { COLUMN_NAME: "product_id", DATA_TYPE: "int", COLUMN_TYPE: "int" },
                    { COLUMN_NAME: "event_type", DATA_TYPE: "varchar", COLUMN_TYPE: "varchar(100)" },
                    { COLUMN_NAME: "event_hash", DATA_TYPE: "varchar", COLUMN_TYPE: "varchar(64)" },
                    { COLUMN_NAME: "created_at", DATA_TYPE: "timestamp", COLUMN_TYPE: "timestamp" }
                ],
                blockchain_records: [
                    { COLUMN_NAME: "id", DATA_TYPE: "int", COLUMN_TYPE: "int" },
                    { COLUMN_NAME: "event_id", DATA_TYPE: "int", COLUMN_TYPE: "int" },
                    { COLUMN_NAME: "status", DATA_TYPE: "varchar", COLUMN_TYPE: "varchar(30)" }
                ]
            },
            indexes: new Map([
                ["users", new Set(["PRIMARY"])],
                ["products", new Set(["PRIMARY"])],
                ["product_events", new Set(["PRIMARY"])],
                ["blockchain_records", new Set(["PRIMARY"])]
            ]),
            constraints: new Map([
                ["users", new Set(["PRIMARY"])],
                ["products", new Set(["PRIMARY"])],
                ["product_events", new Set(["PRIMARY"])],
                ["blockchain_records", new Set(["PRIMARY"])],
                ...(existingAuditChainState ? [["audit_chain_state", new Set()]] : [])
            ]),
            users: [
                { id: 1, role: "ADMIN", organization: "Rovexa Supply Chain Ops", organization_id: null },
                { id: 60009, role: "PRODUCER", organization: "Ceylon Cinnamon pvt ltd", organization_id: null }
            ],
            products: [
                { id: 1, batch_id: "CT-001", product_name: "Ceylon Cinnamon", origin: "Matale", description: null, quantity: "100.00", unit: "kg", created_at: new Date("2026-12-11T00:00:00.000Z"), organization_id: null, current_custody_org_id: null, product_commitment_hash: null },
                { id: 30001, batch_id: "TE-004", product_name: "Organic Tea", origin: "Nuwara Eliya", description: null, quantity: null, unit: null, created_at: new Date("2026-12-11T01:00:00.000Z"), organization_id: null, current_custody_org_id: null, product_commitment_hash: null }
            ],
            blockchain_records: [
                { id: 1, event_id: 1, status: "CONFIRMED", transaction_hash: "a".repeat(64) },
                { id: 30001, event_id: 2, status: "CONFIRMED", transaction_hash: "b".repeat(64) },
                { id: 60001, event_id: 3, status: "CONFIRMED", transaction_hash: "c".repeat(64) }
            ],
            organizations: [],
            organization_members: [],
            ddls: [],
            defaultTxState: "UNMAPPED",
            simulateConcurrentUnmapped: false,
            auditChainHead: null,
            auditLogs: existingAuditLogs.map((row) => ({ ...row })),
            checkConstraintAdds: []
        };

        const db = {
            state,
            async query(sql, params = []) {
                const clean = sql.replace(/\s+/g, " ").trim();
                if (/SELECT DATABASE\(\) AS db, VERSION\(\) AS ver/i.test(clean)) {
                    return [[{ db: "trusttrace_restore_test", ver: "8.0.45" }]];
                }
                if (/FROM INFORMATION_SCHEMA\.TABLES/i.test(clean)) {
                    return [[...state.tables].map((t) => ({ TABLE_NAME: t }))];
                }
                if (/FROM INFORMATION_SCHEMA\.COLUMNS.*AND COLUMN_NAME = \?/i.test(clean)) {
                    const exists = (state.columns[params[0]] || []).some((c) => c.COLUMN_NAME === params[1]);
                    return [exists ? [{ 1: 1 }] : []];
                }
                if (/FROM INFORMATION_SCHEMA\.COLUMNS/i.test(clean)) {
                    return [state.columns[params[0]] || []];
                }
                if (/FROM INFORMATION_SCHEMA\.KEY_COLUMN_USAGE/i.test(clean)) {
                    return [[{ COLUMN_NAME: "id" }]];
                }
                if (/FROM INFORMATION_SCHEMA\.STATISTICS/i.test(clean)) {
                    return [state.indexes.get(params[0])?.has(params[1]) ? [{ 1: 1 }] : []];
                }
                if (/FROM INFORMATION_SCHEMA\.TABLE_CONSTRAINTS/i.test(clean)) {
                    return [state.constraints.get(params[0])?.has(params[1]) ? [{ 1: 1 }] : []];
                }
                if (/^CREATE TABLE IF NOT EXISTS ([a-zA-Z0-9_]+)/i.test(clean)) {
                    const t = clean.match(/^CREATE TABLE IF NOT EXISTS ([a-zA-Z0-9_]+)/i)[1];
                    const existed = state.tables.has(t);
                    state.tables.add(t);
                    state.ddls.push(clean);
                    if (!existed) {
                        const checkName = clean.match(/CONSTRAINT ([a-zA-Z0-9_]+) CHECK/i)?.[1];
                        if (checkName) state.constraints.set(t, new Set([checkName]));
                    }
                    return [[]];
                }
                if (/^INSERT IGNORE INTO audit_chain_state \(chain_id, last_entry_hash\)/i.test(clean)) {
                    if (state.auditChainHead === null) {
                        const latestAuditLog = [...state.auditLogs].sort((a, b) => b.id - a.id)[0];
                        state.auditChainHead = latestAuditLog?.entry_hash || "GENESIS";
                    }
                    return [{ affectedRows: 1 }];
                }
                if (/^ALTER TABLE `?([a-zA-Z0-9_]+)`? ADD COLUMN `?([a-zA-Z0-9_]+)`?/i.test(clean)) {
                    const [, t, c] = clean.match(/^ALTER TABLE `?([a-zA-Z0-9_]+)`? ADD COLUMN `?([a-zA-Z0-9_]+)`?/i);
                    state.columns[t].push({ COLUMN_NAME: c, DATA_TYPE: "varchar", COLUMN_TYPE: "varchar(40)" });
                    if (t === "blockchain_records" && c === "tx_state") {
                        for (const r of state.blockchain_records) r.tx_state = "UNMAPPED";
                    }
                    return [[]];
                }
                if (/^ALTER TABLE ([a-zA-Z0-9_]+) ADD INDEX ([a-zA-Z0-9_]+)/i.test(clean)) {
                    const [, t, idx] = clean.match(/^ALTER TABLE ([a-zA-Z0-9_]+) ADD INDEX ([a-zA-Z0-9_]+)/i);
                    state.indexes.get(t).add(idx);
                    return [[]];
                }
                if (/^ALTER TABLE ([a-zA-Z0-9_]+) ADD CONSTRAINT ([a-zA-Z0-9_]+)/i.test(clean)) {
                    const [, t, fk] = clean.match(/^ALTER TABLE ([a-zA-Z0-9_]+) ADD CONSTRAINT ([a-zA-Z0-9_]+)/i);
                    state.constraints.get(t).add(fk);
                    if (/ CHECK\s*\(/i.test(clean)) state.checkConstraintAdds.push(fk);
                    return [[]];
                }
                if (/^SELECT id, organization, role, organization_id FROM users/i.test(clean)) {
                    return [state.users.map((u) => ({ ...u }))];
                }
                if (/^SELECT id, name, slug FROM organizations WHERE LOWER\(TRIM\(name\)\)/i.test(sql)) {
                    return [state.organizations.filter((o) => normalizeOrgNameKey(o.name) === params[0]).slice(0, 1)];
                }
                if (/^SELECT id, name FROM organizations WHERE slug = \?/i.test(clean)) {
                    return [state.organizations.filter((o) => o.slug === params[0]).slice(0, 1)];
                }
                if (/^SELECT id FROM organizations WHERE slug = \?/i.test(clean)) {
                    return [state.organizations.filter((o) => o.slug === params[0]).slice(0, 1)];
                }
                if (/^INSERT INTO organizations\b/i.test(clean)) {
                    const [name, slug, org_type, created_by] = params;
                    const row = { id: state.organizations.length + 1, name, slug, org_type, created_by };
                    state.organizations.push(row);
                    return [{ insertId: row.id }];
                }
                if (/^UPDATE users SET organization_id = \?/i.test(clean)) {
                    const u = state.users.find((x) => x.id === params[1] && x.organization_id === null);
                    if (u) u.organization_id = params[0];
                    return [{ affectedRows: u ? 1 : 0 }];
                }
                if (/^SELECT id FROM organization_members/i.test(clean)) {
                    return [state.organization_members.filter((m) => m.organization_id === params[0] && m.user_id === params[1]).slice(0, 1)];
                }
                if (/^INSERT INTO organization_members/i.test(clean)) {
                    state.organization_members.push({ id: state.organization_members.length + 1, organization_id: params[0], user_id: params[1], member_role: params[2] });
                    return [{ insertId: state.organization_members.length }];
                }
                if (/FROM products WHERE product_commitment_hash IS NULL/i.test(clean)) {
                    return [state.products.filter((p) => p.product_commitment_hash === null)];
                }
                if (/^UPDATE products SET product_commitment_hash = \?/i.test(clean)) {
                    const p = state.products.find((x) => x.id === params[1] && x.product_commitment_hash === null);
                    if (p) p.product_commitment_hash = params[0];
                    return [{ affectedRows: 1 }];
                }
                if (/SELECT id, status FROM blockchain_records WHERE tx_state = 'UNMAPPED'/i.test(clean)) {
                    return [state.blockchain_records.filter((b) => b.tx_state === "UNMAPPED").map((b) => ({ id: b.id, status: b.status }))];
                }
                if (/^UPDATE blockchain_records SET tx_state = \?/i.test(clean)) {
                    const b = state.blockchain_records.find((x) => x.id === params[1] && x.tx_state === "UNMAPPED");
                    if (b) b.tx_state = params[0];
                    if (state.simulateConcurrentUnmapped && state.blockchain_records.every((x) => x.tx_state !== "UNMAPPED")) {
                        state.blockchain_records.push({ id: 99999, event_id: 4, status: "PENDING", tx_state: "UNMAPPED", transaction_hash: "d".repeat(64) });
                    }
                    return [{ affectedRows: 1 }];
                }
                if (/SELECT COUNT\(\*\) AS cnt FROM blockchain_records/i.test(clean)) {
                    const cnt = state.blockchain_records.filter((b) => !b.tx_state || b.tx_state === "UNMAPPED").length;
                    return [[{ cnt }]];
                }
                if (/ALTER TABLE blockchain_records ALTER COLUMN tx_state SET DEFAULT 'NOT_ANCHORED'/i.test(clean)) {
                    state.defaultTxState = "NOT_ANCHORED";
                    return [[]];
                }
                throw new Error(`Unhandled SQL in migration mock: ${clean}`);
            }
        };
        return db;
    }

    const existingAuditLogs = [
        { id: 2, entry_hash: "a".repeat(64) },
        { id: 9, entry_hash: "b".repeat(64) }
    ];
    const db = buildMigrationMockDb(existingAuditLogs);
    await runPhase3Migration(db, { expectedDb: "trusttrace_restore_test", isolatedLocal: true });

    // Verify collation and custody FK safety
    assert.equal(db.state.ddls.length, 6);
    assert.ok(db.state.ddls.every((d) => d.includes("COLLATE=utf8mb4_bin")));
    assert.ok(db.state.ddls.some((d) => d.includes("CREATE TABLE IF NOT EXISTS audit_chain_state")));
    const auditChainDdl = db.state.ddls.find((d) => d.includes("CREATE TABLE IF NOT EXISTS audit_chain_state"));
    assert.ok(auditChainDdl.includes("CHECK (chain_id = 1)"));
    assert.equal(db.state.auditChainHead, "b".repeat(64));
    assert.deepEqual(db.state.auditLogs, existingAuditLogs);
    const custodyDdl = db.state.ddls.find((d) => d.includes("CREATE TABLE IF NOT EXISTS custody_transfers"));
    assert.ok(custodyDdl.includes("fk_custody_to_org FOREIGN KEY (to_organization_id) REFERENCES organizations(id) ON DELETE RESTRICT"));
    assert.ok(custodyDdl.includes("fk_custody_from_org FOREIGN KEY (from_organization_id) REFERENCES organizations(id) ON DELETE RESTRICT"));

    // Verify all 3 CONFIRMED blockchain records preserved & mapped
    assert.equal(db.state.blockchain_records.length, 3);
    assert.ok(db.state.blockchain_records.every((b) => b.status === "CONFIRMED" && b.tx_state === "CONFIRMED" && b.transaction_hash.length === 64));
    assert.equal(db.state.defaultTxState, "NOT_ANCHORED");

    // Verify legacy products retain NULL ownership while receiving commitment hashes
    assert.ok(db.state.products.every((p) => p.organization_id === null && p.current_custody_org_id === null && /^[0-9a-f]{64}$/.test(p.product_commitment_hash)));

    // Second run is strictly idempotent
    await runPhase3Migration(db, { expectedDb: "trusttrace_restore_test", isolatedLocal: true });
    assert.equal(db.state.organizations.length, 2);
    assert.equal(db.state.organization_members.length, 2);
    assert.equal(db.state.auditChainHead, "b".repeat(64));

    const upgradeDb = buildMigrationMockDb(existingAuditLogs, { existingAuditChainState: true });
    await runPhase3Migration(upgradeDb, { expectedDb: "trusttrace_restore_test", isolatedLocal: true });
    assert.deepEqual(upgradeDb.state.checkConstraintAdds, ["chk_audit_chain_singleton"]);
    assert.equal(upgradeDb.state.auditChainHead, "b".repeat(64));

    const emptyAuditDb = buildMigrationMockDb();
    await runPhase3Migration(emptyAuditDb, {
        expectedDb: "trusttrace_restore_test",
        isolatedLocal: true
    });
    assert.equal(emptyAuditDb.state.auditChainHead, "GENESIS");

    // Concurrent UNMAPPED record during Step 7 -> Step 8 aborts safely without changing default
    const raceDb = buildMigrationMockDb();
    raceDb.state.simulateConcurrentUnmapped = true;
    await assert.rejects(
        () => runPhase3Migration(raceDb, { expectedDb: "trusttrace_restore_test", isolatedLocal: true }),
        /UNMAPPED or empty tx_state rows still exist/
    );
    assert.equal(raceDb.state.defaultTxState, "UNMAPPED");
});
