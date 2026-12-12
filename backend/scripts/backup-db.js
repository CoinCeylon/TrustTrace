const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, "../../.env") });

const fs = require("fs");
const crypto = require("crypto");
const mysql = require("mysql2");
const { pool } = require("../src/config/db");

function computeTableChecksum(rows) {
    return crypto
        .createHash("sha256")
        .update(JSON.stringify(rows), "utf8")
        .digest("hex");
}

function computeManifestChecksum(tablesMap) {
    const summary = Object.keys(tablesMap)
        .sort()
        .map((name) => ({
            table: name,
            rowCount: tablesMap[name].rowCount,
            sha256: tablesMap[name].sha256
        }));
    return crypto
        .createHash("sha256")
        .update(JSON.stringify(summary), "utf8")
        .digest("hex");
}

function buildSqlInsert(table, row) {
    const cols = Object.keys(row);
    const colList = cols.map((c) => `\`${c}\``).join(", ");
    const values = cols.map((c) => mysql.escape(row[c])).join(", ");
    return `INSERT IGNORE INTO \`${table}\` (${colList}) VALUES (${values});`;
}

/**
 * Resolves deterministic ORDER BY columns for any table using primary-key metadata
 * (or all columns in ordinal order if the table has no primary key).
 */
async function getDeterministicOrderColumns(connection, tableName) {
    const [pkRows] = await connection.query(
        `SELECT COLUMN_NAME
         FROM INFORMATION_SCHEMA.KEY_COLUMN_USAGE
         WHERE TABLE_SCHEMA = DATABASE()
           AND TABLE_NAME = ?
           AND CONSTRAINT_NAME = 'PRIMARY'
         ORDER BY ORDINAL_POSITION ASC`,
        [tableName]
    );

    if (pkRows.length > 0) {
        return {
            primaryKey: pkRows.map((r) => r.COLUMN_NAME),
            orderByColumns: pkRows.map((r) => r.COLUMN_NAME)
        };
    }

    const [colRows] = await connection.query(
        `SELECT COLUMN_NAME
         FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE()
           AND TABLE_NAME = ?
         ORDER BY ORDINAL_POSITION ASC`,
        [tableName]
    );

    return {
        primaryKey: [],
        orderByColumns: colRows.map((r) => r.COLUMN_NAME)
    };
}

function formatOrderByClause(columns) {
    if (!Array.isArray(columns) || columns.length === 0) return "";
    return " ORDER BY " + columns.map((c) => `\`${c}\` ASC`).join(", ");
}

/**
 * Read-only MVCC consistent-snapshot logical backup script for TiDB trusttrace database.
 * - Uses a single connection with REPEATABLE READ + START TRANSACTION WITH CONSISTENT SNAPSHOT.
 * - Orders rows deterministically via INFORMATION_SCHEMA primary-key metadata (never assumes `id`).
 * - Generates CREATE TABLE IF NOT EXISTS + INSERT IGNORE SQL (zero DROP/TRUNCATE/DELETE).
 * - Verifies internal snapshot checksums offline via verifyBackupIntegrity (immune to later live writes).
 */
async function runBackup() {
    const backupDir = path.resolve(__dirname, "../backups");
    fs.mkdirSync(backupDir, { recursive: true });

    const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
    const jsonFile = path.join(backupDir, `pre-phase3-${timestamp}.json`);
    const sqlFile = path.join(backupDir, `pre-phase3-${timestamp}.sql`);

    const connection = await pool.getConnection();
    let snapshot;
    let sqlLines;

    try {
        await connection.query("SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ");
        await connection.query("START TRANSACTION WITH CONSISTENT SNAPSHOT");

        const [verRows] = await connection.query("SELECT VERSION() AS version, DATABASE() AS db");
        const [tableRows] = await connection.query("SHOW TABLES");
        const tables = tableRows.map((row) => Object.values(row)[0]);

        snapshot = {
            createdAt: new Date().toISOString(),
            tidbVersion: verRows[0]?.version || null,
            sourceDatabase: verRows[0]?.db || process.env.DB_NAME || "trusttrace",
            isolationMode: "REPEATABLE READ + CONSISTENT SNAPSHOT",
            tables: {},
            manifestSha256: null
        };

        sqlLines = [
            `-- =========================================================================`,
            `-- TrustTrace Non-Destructive Logical Backup Export`,
            `-- Created At: ${snapshot.createdAt}`,
            `-- Source Server Version: ${snapshot.tidbVersion}`,
            `-- Isolation: ${snapshot.isolationMode}`,
            `--`,
            `-- SAFETY NOTICE:`,
            `-- - Contains CREATE TABLE IF NOT EXISTS + INSERT IGNORE (NO DROP TABLE).`,
            `-- - NEVER run this file directly against the live trusttrace database.`,
            `-- - For isolated restoration tests, use backend/scripts/restore-isolated.js.`,
            `-- =========================================================================`,
            ""
        ];

        for (const table of tables) {
            const [ddlRows] = await connection.query(`SHOW CREATE TABLE \`${table}\``);
            const { primaryKey, orderByColumns } = await getDeterministicOrderColumns(connection, table);
            const orderSql = formatOrderByClause(orderByColumns);
            const [rows] = await connection.query(`SELECT * FROM \`${table}\`${orderSql}`);
            const checksum = computeTableChecksum(rows);
            const rawDdl = ddlRows[0]?.["Create Table"] || null;
            const safeDdl = rawDdl
                ? rawDdl.replace(/^CREATE TABLE\s+/i, "CREATE TABLE IF NOT EXISTS ")
                : null;

            snapshot.tables[table] = {
                ddl: rawDdl,
                primaryKey,
                orderByColumns,
                rowCount: rows.length,
                sha256: checksum,
                rows
            };

            sqlLines.push(`-- Table: ${table} (${rows.length} rows, PK=[${primaryKey.join(",")}], sha256=${checksum})`);
            if (safeDdl) {
                sqlLines.push(`${safeDdl};`);
            }
            for (const row of rows) {
                sqlLines.push(buildSqlInsert(table, row));
            }
            sqlLines.push("");
        }

        snapshot.manifestSha256 = computeManifestChecksum(snapshot.tables);
        await connection.commit();
    } catch (err) {
        await connection.rollback().catch(() => {});
        throw err;
    } finally {
        connection.release();
    }

    fs.writeFileSync(jsonFile, JSON.stringify(snapshot, null, 2), "utf8");
    fs.writeFileSync(sqlFile, sqlLines.join("\n"), "utf8");

    console.log(`JSON backup written to: ${jsonFile}`);
    console.log(`SQL  backup written to: ${sqlFile}`);
    console.log(`Manifest SHA-256: ${snapshot.manifestSha256}`);
    for (const [name, info] of Object.entries(snapshot.tables)) {
        console.log(
            `  - ${name}: ${info.rowCount} row(s), PK=[${info.primaryKey.join(",")}], sha256=${info.sha256.slice(0, 16)}...`
        );
    }

    return { jsonFile, sqlFile, snapshot };
}

/**
 * Self-contained offline verification of the backup file against its own stored
 * row counts, per-table SHA-256 checksums, and manifest SHA-256.
 * Does not fail if concurrent writes happen on live DB after the backup snapshot.
 */
function verifyBackupIntegrity(jsonFilePath) {
    const raw = fs.readFileSync(path.resolve(jsonFilePath), "utf8");
    const snapshot = JSON.parse(raw);

    if (!snapshot || !snapshot.tables || typeof snapshot.tables !== "object") {
        throw new Error("Invalid backup snapshot structure: missing tables.");
    }

    for (const [table, info] of Object.entries(snapshot.tables)) {
        if (!Array.isArray(info.rows)) {
            throw new Error(`Invalid backup table '${table}': rows must be an array.`);
        }
        if (info.rows.length !== info.rowCount) {
            throw new Error(
                `Self-check failed on '${table}': stored rowCount=${info.rowCount} vs actual rows=${info.rows.length}`
            );
        }
        const computed = computeTableChecksum(info.rows);
        if (computed !== info.sha256) {
            throw new Error(
                `Self-check failed on '${table}': stored sha256=${info.sha256} vs computed=${computed}`
            );
        }
        console.log(`[Self-Verify OK] ${table}: ${info.rows.length} row(s), sha256=${computed.slice(0, 16)}...`);
    }

    if (snapshot.manifestSha256) {
        const expectedManifest = computeManifestChecksum(snapshot.tables);
        if (expectedManifest !== snapshot.manifestSha256) {
            throw new Error(
                `Manifest SHA-256 mismatch: stored=${snapshot.manifestSha256} vs computed=${expectedManifest}`
            );
        }
        console.log(`[Self-Verify OK] Manifest SHA-256 matches (${expectedManifest.slice(0, 16)}...).`);
    }

    return { valid: true, snapshot };
}

/**
 * Compares an already-verified backup snapshot against a fresh read-only snapshot of live DB
 * to report whether live data has changed since the backup was taken (drift report, not corruption).
 */
async function compareBackupWithLive(jsonFilePath) {
    const { snapshot } = verifyBackupIntegrity(jsonFilePath);

    const connection = await pool.getConnection();
    const report = [];
    try {
        await connection.query("SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ");
        await connection.query("START TRANSACTION WITH CONSISTENT SNAPSHOT");

        const [tableRows] = await connection.query("SHOW TABLES");
        const liveTables = tableRows.map((r) => Object.values(r)[0]).sort();
        const backupTables = Object.keys(snapshot.tables).sort();

        const extraLiveTables = liveTables.filter((t) => !backupTables.includes(t));
        const missingLiveTables = backupTables.filter((t) => !liveTables.includes(t));

        for (const table of backupTables) {
            if (!liveTables.includes(table)) {
                report.push({ table, status: "MISSING_IN_LIVE" });
                continue;
            }
            const info = snapshot.tables[table];
            const orderCols =
                Array.isArray(info.orderByColumns) && info.orderByColumns.length > 0
                    ? info.orderByColumns
                    : (await getDeterministicOrderColumns(connection, table)).orderByColumns;
            const [rows] = await connection.query(
                `SELECT * FROM \`${table}\`${formatOrderByClause(orderCols)}`
            );
            const liveChecksum = computeTableChecksum(rows);
            const changed = rows.length !== info.rowCount || liveChecksum !== info.sha256;
            report.push({
                table,
                status: changed ? "LIVE_CHANGED_SINCE_BACKUP" : "MATCHES_LIVE",
                backupRows: info.rowCount,
                liveRows: rows.length
            });
        }

        await connection.commit();
        return {
            inSync: extraLiveTables.length === 0 && missingLiveTables.length === 0 && report.every((r) => r.status === "MATCHES_LIVE"),
            extraLiveTables,
            missingLiveTables,
            tables: report
        };
    } catch (err) {
        await connection.rollback().catch(() => {});
        throw err;
    } finally {
        connection.release();
    }
}

async function main() {
    const verifyIdx = process.argv.indexOf("--verify");
    const compareIdx = process.argv.indexOf("--compare-live");

    if (verifyIdx !== -1 && process.argv[verifyIdx + 1]) {
        verifyBackupIntegrity(process.argv[verifyIdx + 1]);
    } else if (compareIdx !== -1 && process.argv[compareIdx + 1]) {
        const drift = await compareBackupWithLive(process.argv[compareIdx + 1]);
        console.log("Live drift comparison:", JSON.stringify(drift, null, 2));
    } else {
        const { jsonFile } = await runBackup();
        verifyBackupIntegrity(jsonFile);
        const drift = await compareBackupWithLive(jsonFile);
        console.log("Post-backup live drift check:", drift.inSync ? "IN_SYNC (no concurrent writes)" : "LIVE_CHANGED_SINCE_BACKUP");
    }
}

if (require.main === module) {
    main()
        .catch((err) => {
            console.error("Backup/verify failed:", err.message);
            process.exitCode = 1;
        })
        .finally(async () => {
            await pool.end();
        });
}

module.exports = {
    runBackup,
    verifyBackupIntegrity,
    compareBackupWithLive,
    computeTableChecksum,
    computeManifestChecksum,
    getDeterministicOrderColumns,
    formatOrderByClause
};
