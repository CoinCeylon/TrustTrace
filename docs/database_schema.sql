-- TrustTrace Database Schema (TiDB Cloud / MySQL-compatible)
-- Preserves existing tables and adds user authentication, hash-chaining,
-- deterministic event timestamps, and full Cardano blockchain tracking.

CREATE DATABASE IF NOT EXISTS trusttrace;
USE trusttrace;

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
);

CREATE TABLE IF NOT EXISTS products (
    id INT AUTO_INCREMENT PRIMARY KEY,
    batch_id VARCHAR(50) UNIQUE NOT NULL,
    product_name VARCHAR(150) NOT NULL,
    origin VARCHAR(150) NOT NULL,
    description TEXT,
    quantity DECIMAL(12,2),
    unit VARCHAR(30),
    created_by INT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_products_created_at (created_at),
    CONSTRAINT fk_products_created_by FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS product_events (
    id INT AUTO_INCREMENT PRIMARY KEY,
    product_id INT NOT NULL,
    event_type VARCHAR(100) NOT NULL,
    location VARCHAR(200),
    organization VARCHAR(150),
    notes TEXT,
    event_timestamp VARCHAR(40) NULL,
    previous_hash VARCHAR(64) NULL,
    event_hash VARCHAR(64),
    hash_version VARCHAR(20) NOT NULL DEFAULT 'v2',
    created_by INT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_events_product_order (product_id, created_at, id),
    INDEX idx_events_hash (event_hash),
    CONSTRAINT fk_events_product FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE,
    CONSTRAINT fk_events_created_by FOREIGN KEY (created_by) REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS blockchain_records (
    id INT AUTO_INCREMENT PRIMARY KEY,
    product_id INT NULL,
    event_id INT NOT NULL,
    data_hash VARCHAR(64) NOT NULL,
    previous_hash VARCHAR(64) NULL,
    transaction_hash VARCHAR(150),
    network VARCHAR(50) DEFAULT 'Cardano Preprod',
    metadata_label INT DEFAULT 4820,
    signer_address VARCHAR(150) NULL,
    status VARCHAR(30) DEFAULT 'PENDING',
    block_hash VARCHAR(100) NULL,
    block_height BIGINT NULL,
    slot BIGINT NULL,
    confirmed_at TIMESTAMP NULL,
    error_message TEXT NULL,
    submitted_by INT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE KEY uq_blockchain_event_tx (event_id, transaction_hash),
    INDEX idx_blockchain_event (event_id),
    INDEX idx_blockchain_product (product_id),
    INDEX idx_blockchain_tx_hash (transaction_hash),
    INDEX idx_blockchain_status (status),
    CONSTRAINT fk_blockchain_event FOREIGN KEY (event_id) REFERENCES product_events(id) ON DELETE CASCADE,
    CONSTRAINT fk_blockchain_product FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE,
    CONSTRAINT fk_blockchain_submitted_by FOREIGN KEY (submitted_by) REFERENCES users(id) ON DELETE SET NULL
);
