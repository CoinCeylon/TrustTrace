const { pool } = require("./db");
const bcrypt = require("bcryptjs");

async function columnExists(tableName, columnName, queryable = pool) {
    const [rows] = await queryable.query(
        `SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?
         LIMIT 1`,
        [tableName, columnName]
    );
    return rows.length > 0;
}

async function indexExists(tableName, indexName, queryable = pool) {
    const [rows] = await queryable.query(
        `SELECT 1 FROM INFORMATION_SCHEMA.STATISTICS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?
         LIMIT 1`,
        [tableName, indexName]
    );
    return rows.length > 0;
}

async function ensureColumn(tableName, columnName, definition, queryable = pool) {
    if (!(await columnExists(tableName, columnName, queryable))) {
        await queryable.query(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${definition}`);
        console.log(`[migrate] Added ${tableName}.${columnName}`);
    }
}

async function ensureIndex(tableName, indexName, statement, queryable = pool) {
    if (!(await indexExists(tableName, indexName, queryable))) {
        await queryable.query(statement);
        console.log(`[migrate] Added index ${indexName} on ${tableName}`);
    }
}

/**
 * Seeds an initial ADMIN account only when the users table is empty.
 * Requires DEMO_ADMIN_PASSWORD to be explicitly configured; never uses a hardcoded fallback.
 */
async function seedInitialAdminIfEmpty(queryable = pool, env = process.env) {
    const [existingUsers] = await queryable.query("SELECT COUNT(*) AS cnt FROM users");
    if (Number(existingUsers[0].cnt) > 0) {
        return { seeded: false, reason: "users_already_exist" };
    }

    const demoAdminPassword = env.DEMO_ADMIN_PASSWORD;
    if (typeof demoAdminPassword !== "string" || demoAdminPassword.trim().length === 0) {
        throw new Error(
            "DEMO_ADMIN_PASSWORD must be explicitly configured before starting with an empty users table. Refusing to create an initial ADMIN user with a default password."
        );
    }

    if (demoAdminPassword.length < 8) {
        throw new Error(
            "DEMO_ADMIN_PASSWORD must be at least 8 characters long to create the initial ADMIN user."
        );
    }

    const passwordHash = await bcrypt.hash(demoAdminPassword, 10);
    await queryable.query(
        `INSERT INTO users (name, email, password_hash, role, organization)
         VALUES (?, ?, ?, ?, ?)`,
        ["Rovexa Admin", "admin@trusttrace.io", passwordHash, "ADMIN", "Rovexa Supply Chain Ops"]
    );
    console.log("[migrate] Seeded initial ADMIN user: admin@trusttrace.io");
    return { seeded: true, email: "admin@trusttrace.io" };
}

/**
 * Non-destructive idempotent schema upgrade for TiDB Cloud.
 * Preserves all existing records (including CT-001 and TE-004).
 */
async function runMigrations(queryable = pool, env = process.env) {
    await queryable.query(`
        CREATE TABLE IF NOT EXISTS users (
            id INT AUTO_INCREMENT PRIMARY KEY,
            name VARCHAR(120) NOT NULL,
            email VARCHAR(190) UNIQUE NOT NULL,
            password_hash VARCHAR(255) NOT NULL,
            role VARCHAR(30) NOT NULL DEFAULT 'PRODUCER',
            organization VARCHAR(150) NOT NULL,
            wallet_address VARCHAR(150) NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            INDEX idx_users_role (role)
        )
    `);

    await ensureColumn("products", "created_by", "INT NULL", queryable);
    await ensureIndex("products", "idx_products_created_at", "ALTER TABLE products ADD INDEX idx_products_created_at (created_at)", queryable);

    await ensureColumn("product_events", "event_timestamp", "VARCHAR(40) NULL", queryable);
    await ensureColumn("product_events", "previous_hash", "VARCHAR(64) NULL", queryable);
    await ensureColumn("product_events", "hash_version", "VARCHAR(20) NOT NULL DEFAULT 'v2'", queryable);
    await ensureColumn("product_events", "created_by", "INT NULL", queryable);
    await ensureIndex("product_events", "idx_events_product_order", "ALTER TABLE product_events ADD INDEX idx_events_product_order (product_id, created_at, id)", queryable);
    await ensureIndex("product_events", "idx_events_hash", "ALTER TABLE product_events ADD INDEX idx_events_hash (event_hash)", queryable);

    // Mark pre-existing legacy rows that lack event_timestamp accurately as v1-legacy
    await queryable.query(
        `UPDATE product_events
         SET hash_version = 'v1-legacy'
         WHERE event_timestamp IS NULL AND hash_version = 'v2'`
    );

    await ensureColumn("blockchain_records", "product_id", "INT NULL", queryable);
    await ensureColumn("blockchain_records", "previous_hash", "VARCHAR(64) NULL", queryable);
    await ensureColumn("blockchain_records", "metadata_label", "INT DEFAULT 4820", queryable);
    await ensureColumn("blockchain_records", "signer_address", "VARCHAR(150) NULL", queryable);
    await ensureColumn("blockchain_records", "block_hash", "VARCHAR(100) NULL", queryable);
    await ensureColumn("blockchain_records", "block_height", "BIGINT NULL", queryable);
    await ensureColumn("blockchain_records", "slot", "BIGINT NULL", queryable);
    await ensureColumn("blockchain_records", "confirmed_at", "TIMESTAMP NULL", queryable);
    await ensureColumn("blockchain_records", "error_message", "TEXT NULL", queryable);
    await ensureColumn("blockchain_records", "submitted_by", "INT NULL", queryable);
    await ensureIndex("blockchain_records", "idx_blockchain_event", "ALTER TABLE blockchain_records ADD INDEX idx_blockchain_event (event_id)", queryable);
    await ensureIndex("blockchain_records", "idx_blockchain_product", "ALTER TABLE blockchain_records ADD INDEX idx_blockchain_product (product_id)", queryable);
    await ensureIndex("blockchain_records", "idx_blockchain_tx_hash", "ALTER TABLE blockchain_records ADD INDEX idx_blockchain_tx_hash (transaction_hash)", queryable);
    await ensureIndex("blockchain_records", "idx_blockchain_status", "ALTER TABLE blockchain_records ADD INDEX idx_blockchain_status (status)", queryable);

    await seedInitialAdminIfEmpty(queryable, env);
}

module.exports = { runMigrations, seedInitialAdminIfEmpty };
