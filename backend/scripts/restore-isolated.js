const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, "../../.env") });

const fs = require("fs");
const crypto = require("crypto");
const mysql = require("mysql2/promise");
const {
    computeTableChecksum,
    verifyBackupIntegrity,
    formatOrderByClause
} = require("./backup-db");

const ALLOWED_RESTORE_DB_PREFIXES = ["trusttrace_restore_", "trusttrace_test_"];

function getArgValue(flag) {
    const idx = process.argv.indexOf(flag);
    return idx !== -1 ? process.argv[idx + 1] : null;
}

function validateIsolatedTarget({ host, targetDb }) {
    if (!process.argv.includes("--confirm-isolated-restore")) {
        throw new Error(
            "Safety abort: --confirm-isolated-restore flag is required to run an isolated restoration test."
        );
    }

    const cleanDb = String(targetDb || "").trim();
    if (!cleanDb) {
        throw new Error("Safety abort: --target-db <database_name> is required.");
    }

    if (
        cleanDb.toLowerCase() === "trusttrace" ||
        cleanDb.toLowerCase() === String(process.env.DB_NAME || "").toLowerCase()
    ) {
        throw new Error(`Safety abort: restoration against live database "${cleanDb}" is strictly prohibited.`);
    }

    if (!ALLOWED_RESTORE_DB_PREFIXES.some((p) => cleanDb.toLowerCase().startsWith(p))) {
        throw new Error(
            `Safety abort: target database "${cleanDb}" must start with one of: ${ALLOWED_RESTORE_DB_PREFIXES.join(", ")}`
        );
    }

    if (!/^[a-zA-Z0-9_]+$/.test(cleanDb)) {
        throw new Error("Safety abort: target database name contains invalid characters.");
    }

    const cleanHost = String(host || "").trim().toLowerCase();
    const liveHost = String(process.env.DB_HOST || "").trim().toLowerCase();
    if (!cleanHost || cleanHost === liveHost || cleanHost.includes("tidbcloud.com")) {
        throw new Error(
            `Safety abort: isolated restoration host "${cleanHost}" must NOT be the live TiDB Cloud host.`
        );
    }

    if (cleanHost !== "127.0.0.1" && cleanHost !== "localhost") {
        throw new Error(
            "Safety abort: isolated restoration is restricted to local sandbox hosts (127.0.0.1 or localhost)."
        );
    }
}

/**
 * Builds secure local MySQL connection options for caching_sha2_password without
 * enabling allowPublicKeyRetrieval: true.
 *
 * Priority order:
 * 1. Verified TLS with local CA certificate (RESTORE_TEST_SSL_CA).
 * 2. Pinned local MySQL RSA public key (RESTORE_TEST_RSA_PUBLIC_KEY).
 * 3. Loopback-only TLS transport encryption (when Windows service Data/*.pem ACLs
 *    prevent standard user reads on ca.pem / public_key.pem).
 */
function buildLocalRestoreConnectionConfig({
    host,
    port,
    user,
    password,
    targetDb,
    sslCaPath = process.env.RESTORE_TEST_SSL_CA,
    rsaPublicKeyPath = process.env.RESTORE_TEST_RSA_PUBLIC_KEY
}) {
    const cleanHost = String(host || "").trim().toLowerCase();
    if (cleanHost !== "127.0.0.1" && cleanHost !== "localhost") {
        throw new Error(
            `Safety abort: isolated restore connection refused for non-loopback host "${host}".`
        );
    }

    const baseConfig = {
        host,
        port,
        user,
        password,
        database: targetDb,
        multipleStatements: false
    };

    if (sslCaPath && fs.existsSync(path.resolve(sslCaPath))) {
        return {
            authMode: "tls-verified-ca",
            options: {
                ...baseConfig,
                ssl: {
                    ca: fs.readFileSync(path.resolve(sslCaPath), "utf8"),
                    rejectUnauthorized: true,
                    minVersion: "TLSv1.2"
                }
            }
        };
    }

    if (rsaPublicKeyPath && fs.existsSync(path.resolve(rsaPublicKeyPath))) {
        return {
            authMode: "pinned-rsa-public-key",
            options: {
                ...baseConfig,
                serverPublicKey: fs.readFileSync(path.resolve(rsaPublicKeyPath), "utf8")
            }
        };
    }

    return {
        authMode: "tls-loopback-encrypted",
        options: {
            ...baseConfig,
            ssl: {
                rejectUnauthorized: false,
                minVersion: "TLSv1.2"
            }
        }
    };
}

/**
 * Runtime defense-in-depth check on the open MySQL connection:
 * 1. Verifies server is NOT TiDB.
 * 2. Verifies active schema matches the approved isolated targetDb.
 * 3. Verifies targetDb is completely empty (0 tables) before restoring.
 */
async function assertSafeEmptyLocalDatabase(conn, targetDb) {
    const [infoRows] = await conn.query("SELECT VERSION() AS version, DATABASE() AS db");
    const serverVersion = String(infoRows[0]?.version || "");
    const activeDb = String(infoRows[0]?.db || "");

    if (/tidb/i.test(serverVersion)) {
        throw new Error(`Safety abort: connected server (${serverVersion}) appears to be TiDB, not local MySQL.`);
    }

    if (activeDb !== targetDb) {
        throw new Error(`Safety abort: active database "${activeDb}" does not match target "${targetDb}".`);
    }

    const [existingTables] = await conn.query("SHOW TABLES");
    if (existingTables.length > 0) {
        const names = existingTables.map((r) => Object.values(r)[0]).join(", ");
        throw new Error(
            `Safety abort: target database "${targetDb}" is not empty (existing tables: ${names}). Create a fresh empty database beforehand.`
        );
    }
}

/**
 * Extracts referenced parent table names from a table's CREATE TABLE DDL.
 */
function parseForeignKeyParents(ddl) {
    if (!ddl || typeof ddl !== "string") return [];
    const parents = new Set();
    const fkRegex = /FOREIGN\s+KEY\s*\([^)]+\)\s+REFERENCES\s+`?([a-zA-Z0-9_]+)`?/gi;
    let match;
    while ((match = fkRegex.exec(ddl)) !== null) {
        parents.add(match[1]);
    }
    return [...parents];
}

/**
 * Topologically orders tables so every referenced parent table is created
 * and populated BEFORE any dependent child table.
 * Detects cycles explicitly rather than looping infinitely.
 */
function sortTablesByForeignKeys(tablesMap) {
    const names = Object.keys(tablesMap).sort();
    const deps = new Map();

    for (const name of names) {
        const parents = parseForeignKeyParents(tablesMap[name]?.ddl).filter(
            (p) => p !== name && Object.prototype.hasOwnProperty.call(tablesMap, p)
        );
        deps.set(name, new Set(parents));
    }

    const ordered = [];
    const remaining = new Set(names);

    while (remaining.size > 0) {
        const ready = [...remaining]
            .filter((t) => deps.get(t).size === 0)
            .sort();

        if (ready.length === 0) {
            throw new Error(
                `Cyclic foreign-key dependency detected among tables: ${[...remaining].join(", ")}`
            );
        }

        for (const table of ready) {
            ordered.push(table);
            remaining.delete(table);
            for (const other of remaining) {
                deps.get(other).delete(table);
            }
        }
    }

    return ordered;
}

const MYSQL_MAX_IDENTIFIER_LENGTH = 64;

function fitMysqlIdentifier(candidate, suffix = "") {
    const clean = String(candidate).replace(/[^a-zA-Z0-9_]/g, "_");
    const full = suffix ? `${clean}_${suffix}` : clean;
    if (full.length <= MYSQL_MAX_IDENTIFIER_LENGTH) {
        return full;
    }
    const digest = crypto.createHash("sha256").update(full, "utf8").digest("hex").slice(0, 8);
    const keepLen = MYSQL_MAX_IDENTIFIER_LENGTH - 9 - (suffix ? suffix.length + 1 : 0);
    const prefix = clean.slice(0, Math.max(8, keepLen));
    return suffix ? `${prefix}_${digest}_${suffix}` : `${prefix}_${digest}`;
}

/**
 * Deterministically renames duplicate or over-long foreign-key constraint names
 * across all tables in memory so MySQL 8.0's schema-wide FK name uniqueness rule succeeds.
 * Preserves unique constraint names, FK columns, referenced tables/columns, and ON DELETE/ON UPDATE clauses.
 */
function disambiguateDuplicateForeignKeys(tablesMap, orderedTables) {
    const fkPattern = /\bCONSTRAINT\s+(`?)([a-zA-Z0-9_]+)\1(\s+FOREIGN\s+KEY\b)/gi;
    const counts = new Map();

    for (const table of orderedTables) {
        const ddl = tablesMap[table]?.ddl || "";
        let match;
        fkPattern.lastIndex = 0;
        while ((match = fkPattern.exec(ddl)) !== null) {
            const key = match[2].toLowerCase();
            counts.set(key, (counts.get(key) || 0) + 1);
        }
    }

    const assignedNames = new Set();
    for (const [key, cnt] of counts.entries()) {
        if (cnt === 1 && key.length <= MYSQL_MAX_IDENTIFIER_LENGTH) {
            assignedNames.add(key);
        }
    }

    const transformedDdls = {};
    const renames = [];

    for (const table of orderedTables) {
        const ddl = tablesMap[table]?.ddl;
        if (!ddl) {
            transformedDdls[table] = ddl;
            continue;
        }

        const perTableSeen = new Set();
        const nextDdl = ddl.replace(fkPattern, (fullMatch, quote, origName, fkTail) => {
            const lowerOrig = origName.toLowerCase();
            const isGlobalUnique = counts.get(lowerOrig) === 1 && origName.length <= MYSQL_MAX_IDENTIFIER_LENGTH;

            if (isGlobalUnique && !perTableSeen.has(lowerOrig)) {
                perTableSeen.add(lowerOrig);
                return fullMatch;
            }

            const numberedMatch = /^fk_(\d+)$/i.exec(origName);
            const rawBase = numberedMatch
                ? `fk_${table}_${numberedMatch[1]}`
                : `fk_${table}_${origName}`;

            let candidate = fitMysqlIdentifier(rawBase);
            let counter = 2;
            while (assignedNames.has(candidate.toLowerCase())) {
                candidate = fitMysqlIdentifier(rawBase, String(counter));
                counter++;
            }

            assignedNames.add(candidate.toLowerCase());
            perTableSeen.add(candidate.toLowerCase());
            renames.push({ table, originalName: origName, transformedName: candidate });

            const outQuote = quote || "`";
            return `CONSTRAINT ${outQuote}${candidate}${outQuote}${fkTail}`;
        });

        transformedDdls[table] = nextDdl;
    }

    return { transformedDdls, renames };
}

function splitCreateTableDefinitions(ddl) {
    if (!ddl || typeof ddl !== "string") return [];
    const openIdx = ddl.indexOf("(");
    if (openIdx === -1) return [];

    const segments = [];
    let current = "";
    let depth = 1;
    let quote = null;

    for (let i = openIdx + 1; i < ddl.length; i++) {
        const ch = ddl[i];
        const next = ddl[i + 1];

        if (quote) {
            current += ch;
            if (ch === "\\" && quote !== "`") {
                if (i + 1 < ddl.length) {
                    current += ddl[++i];
                }
            } else if (ch === quote) {
                if (ddl[i + 1] === quote) {
                    current += ddl[++i];
                } else {
                    quote = null;
                }
            }
            continue;
        }

        if (ch === "/" && next === "*") {
            const endComment = ddl.indexOf("*/", i + 2);
            if (endComment === -1) break;
            i = endComment + 1;
            continue;
        }

        if (ch === "`" || ch === "'" || ch === '"') {
            quote = ch;
            current += ch;
            continue;
        }

        if (ch === "(") {
            depth++;
            current += ch;
        } else if (ch === ")") {
            depth--;
            if (depth === 0) {
                if (current.trim()) segments.push(current.trim());
                break;
            }
            current += ch;
        } else if (ch === "," && depth === 1) {
            if (current.trim()) segments.push(current.trim());
            current = "";
        } else {
            current += ch;
        }
    }

    return segments;
}

const TEMPORAL_SQL_TYPES = new Set(["timestamp", "datetime", "date"]);
const ISO_DATETIME_REGEX = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/;
const DDL_NON_COLUMN_KEYWORDS = new Set([
    "primary",
    "unique",
    "key",
    "index",
    "fulltext",
    "spatial",
    "constraint",
    "check",
    "foreign"
]);

/**
 * Extracts lowercase column names whose declared SQL type is temporal
 * (TIMESTAMP, DATETIME, DATE) from a CREATE TABLE DDL statement.
 * Non-temporal columns (VARCHAR, TEXT, CHAR, JSON) are excluded so
 * ISO-8601 strings stored in text columns are never coerced to Date objects.
 */
function extractTemporalColumns(ddl) {
    const temporalCols = new Set();
    for (const def of splitCreateTableDefinitions(ddl)) {
        const match = /^(?:`([^`]+)`|([a-zA-Z_][a-zA-Z0-9_]*))\s+([a-zA-Z]+)\b/i.exec(def);
        if (!match) continue;
        const colName = match[1] || match[2];
        const isUnquoted = !match[1];
        if (isUnquoted && DDL_NON_COLUMN_KEYWORDS.has(colName.toLowerCase())) {
            continue;
        }
        const sqlType = match[3].toLowerCase();
        if (TEMPORAL_SQL_TYPES.has(sqlType)) {
            temporalCols.add(colName.toLowerCase());
        }
    }
    return temporalCols;
}

/**
 * Prepares parameter values for INSERT INTO ... VALUES (...) using schema types.
 * Only TIMESTAMP, DATETIME, and DATE columns coerce ISO-8601 strings to Date;
 * VARCHAR, TEXT, CHAR, JSON, NULL, numbers, and Buffers pass through unchanged.
 */
function prepareInsertValues(row, cols, temporalColumns) {
    const temporalSet =
        temporalColumns instanceof Set
            ? new Set([...temporalColumns].map((c) => String(c).toLowerCase()))
            : new Set();

    return cols.map((col) => {
        const val = row[col];
        if (
            temporalSet.has(String(col).toLowerCase()) &&
            typeof val === "string" &&
            ISO_DATETIME_REGEX.test(val)
        ) {
            return new Date(val);
        }
        return val;
    });
}

/**
 * Non-destructive isolated backup restoration & verification test runner.
 * - Requires targetDb (trusttrace_restore_* or trusttrace_test_*) to already exist and be EMPTY.
 * - Contains ZERO DROP DATABASE or DROP TABLE statements.
 * - Uses secure TLS/RSA auth on loopback only (never allowPublicKeyRetrieval: true).
 * - Transforms duplicate TiDB FK constraint names in memory for MySQL 8.0 compatibility.
 * - Restores tables in topological parent-before-child order with FOREIGN_KEY_CHECKS = 1.
 * - Verifies all restored row counts and SHA-256 checksums.
 */
async function runIsolatedRestore() {
    const backupFile = getArgValue("--file");
    const targetDb = getArgValue("--target-db") || "trusttrace_restore_test";
    const host = process.env.RESTORE_TEST_HOST || "127.0.0.1";
    const port = Number(process.env.RESTORE_TEST_PORT || 3306);
    const user = process.env.RESTORE_TEST_USER;
    const password = process.env.RESTORE_TEST_PASSWORD;

    if (!backupFile) {
        throw new Error("Missing --file <path-to-backup.json>.");
    }

    validateIsolatedTarget({ host, targetDb });

    if (!user || password === undefined) {
        throw new Error(
            "Local MySQL credentials are not configured. Set RESTORE_TEST_USER and RESTORE_TEST_PASSWORD in backend/.env."
        );
    }

    // Verify backup internal integrity offline before connecting to local MySQL
    const { snapshot } = verifyBackupIntegrity(backupFile);
    const orderedTables = sortTablesByForeignKeys(snapshot.tables);
    const { transformedDdls, renames } = disambiguateDuplicateForeignKeys(snapshot.tables, orderedTables);

    const { authMode, options } = buildLocalRestoreConnectionConfig({
        host,
        port,
        user,
        password,
        targetDb
    });

    const conn = await mysql.createConnection(options);

    try {
        await assertSafeEmptyLocalDatabase(conn, targetDb);

        console.log(`[Isolated Restore] Connected using auth mode '${authMode}' on ${host}:${port}.`);
        console.log(`[Isolated Restore] Verified empty local database '${targetDb}'.`);
        console.log(`[Isolated Restore] Topological table order: ${orderedTables.join(" -> ")}`);
        for (const r of renames) {
            console.log(`[Isolated Restore] Renamed duplicate/long FK '${r.originalName}' on '${r.table}' -> '${r.transformedName}'`);
        }

        // Keep FOREIGN_KEY_CHECKS = 1 so parent-before-child ordering is strictly enforced
        await conn.query("SET FOREIGN_KEY_CHECKS = 1");

        for (const table of orderedTables) {
            const info = snapshot.tables[table];
            const ddlToRun = transformedDdls[table];
            if (!ddlToRun) {
                throw new Error(`Missing DDL for table '${table}' in backup file.`);
            }
            await conn.query(ddlToRun);
            const temporalColumns = extractTemporalColumns(ddlToRun);

            for (const row of info.rows) {
                const cols = Object.keys(row);
                const placeholders = cols.map(() => "?").join(", ");
                const colSql = cols.map((c) => `\`${c}\``).join(", ");
                const vals = prepareInsertValues(row, cols, temporalColumns);
                await conn.query(`INSERT INTO \`${table}\` (${colSql}) VALUES (${placeholders})`, vals);
            }
        }

        for (const table of orderedTables) {
            const info = snapshot.tables[table];
            const orderSql = formatOrderByClause(info.orderByColumns || info.primaryKey || []);
            const [restoredRows] = await conn.query(`SELECT * FROM \`${table}\`${orderSql}`);
            const restoredChecksum = computeTableChecksum(restoredRows);
            if (restoredRows.length !== info.rowCount || restoredChecksum !== info.sha256) {
                throw new Error(
                    `Restore mismatch on ${table}: restored=${restoredRows.length} (${restoredChecksum}) vs backup=${info.rowCount} (${info.sha256})`
                );
            }
            console.log(`  [OK] Isolated table '${table}': ${restoredRows.length} row(s), SHA-256 verified.`);
        }

        console.log(`[Isolated Restore] PASSED completely in '${targetDb}' on ${host}.`);
    } finally {
        await conn.end();
    }
}

if (require.main === module) {
    runIsolatedRestore().catch((err) => {
        console.error("Isolated restore failed:", err.message);
        process.exitCode = 1;
    });
}

module.exports = {
    validateIsolatedTarget,
    buildLocalRestoreConnectionConfig,
    assertSafeEmptyLocalDatabase,
    parseForeignKeyParents,
    sortTablesByForeignKeys,
    fitMysqlIdentifier,
    disambiguateDuplicateForeignKeys,
    extractTemporalColumns,
    prepareInsertValues,
    runIsolatedRestore
};
