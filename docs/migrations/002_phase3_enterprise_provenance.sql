-- ============================================================================
-- TrustTrace Phase 3 Non-Destructive Enterprise Provenance Migration
-- *** REFERENCE SQL ONLY — DO NOT EXECUTE DIRECTLY ***
--
-- EXECUTABLE SOURCE OF TRUTH:
--   backend/src/config/migratePhase3.js
--   (Run via `--isolated-local --target-db <name> --confirm-isolated-migration`
--    for local testing, or authorized Node execution for live TiDB.)
--
-- Target Database: trusttrace (TiDB v8.5.3-serverless / MySQL 8-compatible)
--
-- SAFETY GUARANTEES:
-- 1. Zero DROP TABLE, TRUNCATE, or DELETE statements.
-- 2. Preserves all existing products (CT-001, TE-004), product_events (v1-legacy & v2),
--    blockchain_records (all CONFIRMED Cardano Preprod transactions), and users.
-- 3. Every ALTER TABLE statement is single-operation for TiDB v8.5.3 compatibility
--    and guarded by INFORMATION_SCHEMA checks inside migratePhase3.js.
-- 4. Database selection and base-schema preconditions are validated by migratePhase3.js.
-- ============================================================================

-- ----------------------------------------------------------------------------
-- 1. NEW TABLES (CREATE TABLE IF NOT EXISTS)
-- ----------------------------------------------------------------------------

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
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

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
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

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
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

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
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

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
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

CREATE TABLE IF NOT EXISTS audit_chain_state (
    chain_id TINYINT UNSIGNED NOT NULL PRIMARY KEY,
    last_entry_hash VARCHAR(64) NOT NULL,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    CONSTRAINT chk_audit_chain_singleton CHECK (chain_id = 1)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;

-- Seed the singleton chain head at the latest existing entry (or GENESIS).
INSERT IGNORE INTO audit_chain_state (chain_id, last_entry_hash)
SELECT 1, COALESCE(
    (SELECT entry_hash FROM audit_logs ORDER BY id DESC LIMIT 1),
    'GENESIS'
);

-- ----------------------------------------------------------------------------
-- 2. ADDITIVE COLUMNS, INDEXES & FKS (Single-Operation Statements for TiDB)
--    (Guarded by INFORMATION_SCHEMA checks in migratePhase3.js)
-- ----------------------------------------------------------------------------

-- 2a. users.organization_id
ALTER TABLE users ADD COLUMN organization_id INT NULL;
ALTER TABLE users ADD INDEX idx_users_org (organization_id);
ALTER TABLE users ADD CONSTRAINT fk_users_organization
    FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE SET NULL;

-- 2b. products additive columns (CT-001 and TE-004 retain organization_id = NULL)
ALTER TABLE products ADD COLUMN organization_id INT NULL;
ALTER TABLE products ADD COLUMN current_custody_org_id INT NULL;
ALTER TABLE products ADD COLUMN product_commitment_hash VARCHAR(64) NULL;
ALTER TABLE products ADD INDEX idx_products_org (organization_id);
ALTER TABLE products ADD INDEX idx_products_custody_org (current_custody_org_id);
ALTER TABLE products ADD INDEX idx_products_commitment (product_commitment_hash);
ALTER TABLE products ADD CONSTRAINT fk_products_organization
    FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE SET NULL;
ALTER TABLE products ADD CONSTRAINT fk_products_custody_org
    FOREIGN KEY (current_custody_org_id) REFERENCES organizations(id) ON DELETE SET NULL;

-- 2c. blockchain_records.tx_state (uses UNMAPPED sentinel temporarily during backfill,
--     then sets default to NOT_ANCHORED so unknown statuses never look NOT_ANCHORED or CONFIRMED)
ALTER TABLE blockchain_records ADD COLUMN tx_state VARCHAR(40) NOT NULL DEFAULT 'UNMAPPED';
ALTER TABLE blockchain_records ADD INDEX idx_blockchain_tx_state (tx_state);

-- ----------------------------------------------------------------------------
-- 3. NON-DESTRUCTIVE BACKFILL LOGIC
-- ----------------------------------------------------------------------------

-- 3a. Backfill organizations from existing users (idempotent via UNIQUE slug)
--   User 1 (admin@trusttrace.io)     -> 'Rovexa Supply Chain Ops' ('rovexa-supply-chain-ops', PLATFORM_ADMIN)
--   User 60009 (cinnamon@gmail.com)  -> 'Ceylon Cinnamon pvt ltd' ('ceylon-cinnamon-pvt-ltd', PRODUCER)
INSERT IGNORE INTO organizations (name, slug, org_type, status, verified, created_by)
VALUES
    ('Rovexa Supply Chain Ops', 'rovexa-supply-chain-ops', 'PLATFORM_ADMIN', 'ACTIVE', 1, 1),
    ('Ceylon Cinnamon pvt ltd', 'ceylon-cinnamon-pvt-ltd', 'PRODUCER', 'ACTIVE', 1, 60009);

-- 3b. Link existing users to their organization_id ONLY where NULL
UPDATE users u
INNER JOIN organizations o ON LOWER(TRIM(u.organization)) = LOWER(TRIM(o.name))
SET u.organization_id = o.id
WHERE u.organization_id IS NULL;

-- 3c. Backfill organization_members for existing users (idempotent via uq_org_member)
INSERT IGNORE INTO organization_members (organization_id, user_id, member_role, status)
SELECT u.organization_id, u.id, u.role, 'ACTIVE'
FROM users u
WHERE u.organization_id IS NOT NULL;

-- 3d. Exhaustive mapping of blockchain_records.status -> tx_state (never maps unknown to NOT_ANCHORED or CONFIRMED)
UPDATE blockchain_records
SET tx_state = CASE
    WHEN UPPER(TRIM(COALESCE(status, ''))) = 'CONFIRMED' THEN 'CONFIRMED'
    WHEN UPPER(TRIM(COALESCE(status, ''))) = 'PENDING' THEN 'PENDING_CONFIRMATION'
    WHEN UPPER(TRIM(COALESCE(status, ''))) = 'PENDING_CONFIRMATION' THEN 'PENDING_CONFIRMATION'
    WHEN UPPER(TRIM(COALESCE(status, ''))) = 'SUBMITTED' THEN 'SUBMITTED'
    WHEN UPPER(TRIM(COALESCE(status, ''))) = 'PREPARING' THEN 'PREPARING'
    WHEN UPPER(TRIM(COALESCE(status, ''))) = 'AWAITING_SIGNATURE' THEN 'AWAITING_SIGNATURE'
    WHEN UPPER(TRIM(COALESCE(status, ''))) = 'FAILED' THEN 'FAILED'
    WHEN UPPER(TRIM(COALESCE(status, ''))) = 'VERIFICATION_FAILED' THEN 'VERIFICATION_FAILED'
    WHEN UPPER(TRIM(COALESCE(status, ''))) = 'NOT_ANCHORED' THEN 'NOT_ANCHORED'
    ELSE 'UNKNOWN_STATUS'
END
WHERE tx_state = 'UNMAPPED';

ALTER TABLE blockchain_records ALTER COLUMN tx_state SET DEFAULT 'NOT_ANCHORED';

-- 3e. Note: products.product_commitment_hash is computed deterministically in Node
--     (SHA-256 of canonical product JSON with NFC Unicode, 2-decimal quantity, UTC ISO timestamp)
--     and written strictly WHERE product_commitment_hash IS NULL.
--     Legacy products (CT-001, TE-004) retain organization_id = NULL until explicit ADMIN assignment.
