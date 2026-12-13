-- ============================================================================
-- TrustTrace Phase 3 Single-Operation Rollback Reference SQL
-- *** REFERENCE SQL ONLY — DO NOT EXECUTE DIRECTLY ***
-- Executable source of truth: backend/src/config/migratePhase3.js
-- Target Engine: TiDB v8.5.3-serverless / MySQL 8.0-compatible
--
-- WARNING:
-- - ALWAYS take and verify a consistent backup (node backend/scripts/backup-db.js)
--   BEFORE executing any rollback statements.
-- - Pause live application write traffic before rolling back.
-- - NEVER execute this script against trusttrace_restore_test (our preserved
--   recovery copy). Test rollback only on a separate disposable database.
-- - Rolling back drops Phase 3 tables and columns ONLY. All original rows in
--   users, products, product_events, and blockchain_records remain intact.
-- - Any NEW Phase 3 data (organizations, memberships, custody_transfers,
--   notifications, audit_logs, audit_chain_state, product_commitment_hash,
--   tx_state) WILL BE LOST unless exported beforehand.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. DROP ADDED FOREIGN KEYS (Single-operation ALTER TABLEs)
-- ----------------------------------------------------------------------------
ALTER TABLE products DROP FOREIGN KEY fk_products_custody_org;
ALTER TABLE products DROP FOREIGN KEY fk_products_organization;
ALTER TABLE users DROP FOREIGN KEY fk_users_organization;

-- ----------------------------------------------------------------------------
-- 2. DROP ADDED INDEXES
-- ----------------------------------------------------------------------------
ALTER TABLE blockchain_records DROP INDEX idx_blockchain_tx_state;
ALTER TABLE products DROP INDEX idx_products_commitment;
ALTER TABLE products DROP INDEX idx_products_custody_org;
ALTER TABLE products DROP INDEX idx_products_org;
ALTER TABLE users DROP INDEX idx_users_org;

-- ----------------------------------------------------------------------------
-- 3. DROP ADDED COLUMNS
-- ----------------------------------------------------------------------------
ALTER TABLE blockchain_records DROP COLUMN tx_state;
ALTER TABLE products DROP COLUMN product_commitment_hash;
ALTER TABLE products DROP COLUMN current_custody_org_id;
ALTER TABLE products DROP COLUMN organization_id;
ALTER TABLE users DROP COLUMN organization_id;

-- ----------------------------------------------------------------------------
-- 4. DROP PHASE 3 TABLES IN REVERSE FOREIGN-KEY DEPENDENCY ORDER
-- ----------------------------------------------------------------------------
DROP TABLE IF EXISTS audit_chain_state;
DROP TABLE IF EXISTS audit_logs;
DROP TABLE IF EXISTS notifications;
DROP TABLE IF EXISTS custody_transfers;
DROP TABLE IF EXISTS organization_members;
DROP TABLE IF EXISTS organizations;

-- ----------------------------------------------------------------------------
-- 5. POST-ROLLBACK VERIFICATION (Read-only)
-- ----------------------------------------------------------------------------
-- SHOW TABLES;
-- SELECT COUNT(*) AS users_cnt FROM users;
-- SELECT COUNT(*) AS products_cnt FROM products;
-- SELECT COUNT(*) AS events_cnt FROM product_events;
-- SELECT status, COUNT(*) AS cnt FROM blockchain_records GROUP BY status;
