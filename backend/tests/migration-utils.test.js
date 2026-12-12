const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const bcrypt = require("bcryptjs");
const {
    runMigrations,
    seedInitialAdminIfEmpty
} = require("../src/config/migrate");
const {
    mapBlockchainStatusToTxState,
    slugifyOrgName,
    inferOrgTypeFromRole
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

test("schema-aware round-trip on pre-phase3 backup product_events preserves exact SHA-256 checksum", () => {
    const backupPath = path.resolve(__dirname, "../backups/pre-phase3-2026-12-12T08-16-29-914Z.json");
    const snapshot = JSON.parse(fs.readFileSync(backupPath, "utf8"));
    const pe = snapshot.tables.product_events;
    const temporalCols = extractTemporalColumns(pe.ddl);

    assert.deepEqual([...temporalCols], ["created_at"]);

    const simulatedRestoredRows = pe.rows.map((row) => {
        const cols = Object.keys(row);
        const prepared = prepareInsertValues(row, cols, temporalCols);
        const restored = {};
        cols.forEach((c, idx) => {
            // Simulate mysql2 SELECT *: TIMESTAMP column returns Date, VARCHAR returns exact stored string
            restored[c] = prepared[idx] instanceof Date ? new Date(prepared[idx].toISOString()) : prepared[idx];
        });
        return restored;
    });

    assert.equal(
        computeTableChecksum(simulatedRestoredRows),
        "00f86fbc11639b5fc93f2646e9db4627b66fb64d77df523195634036559a33f1"
    );
    assert.equal(computeTableChecksum(simulatedRestoredRows), pe.sha256);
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
