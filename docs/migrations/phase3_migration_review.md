# Phase 3 Database Migration Review Package (Final Safety-Hardened)

**Target Database:** `trusttrace`
**Verified Server Version:** `8.0.11-TiDB-v8.5.3-serverless` (`InnoDB`, `utf8mb4_bin`, `CLUSTERED` primary keys)
**Status:** **LIVE PHASE 3 MIGRATION HAS NOT BEEN EXECUTED — HARDENED & ISOLATED RESTORE VERIFIED**

---

## 1. Legacy Product Ownership (`CT-001` and `TE-004`)

Both pre-existing batches (`CT-001` – *Ceylon Cinnamon* and `TE-004` – *Organic Tea*) have `products.created_by = NULL` and retain `organization_id = NULL` and `current_custody_org_id = NULL`. Neither product is automatically assigned to an organization.

- **Accessibility under organization authorization:** Public product reads and QR verification remain available. Custody-sensitive operations, including event recording, blockchain anchoring, and custody transfer, fail closed when both organization fields are `NULL`; platform `ADMIN` access does not bypass this missing-custodian check.
- **Assignment limitation:** The current API does not provide an organization-assignment endpoint for these legacy products. Any future assignment workflow must be separately authorized and audited; do not infer custody from a client-supplied organization ID.

---

## 2. Transaction Status Mapping (`blockchain_records.status` → `tx_state`)

Live read-only inspection confirmed: `SELECT status, COUNT(*) AS cnt FROM blockchain_records GROUP BY status` → **`CONFIRMED` (`3` rows)**.

- Column is added with temporary default `'UNMAPPED'`, backfilled row-by-row using `mapBlockchainStatusToTxState`, verified to have `0` remaining `'UNMAPPED'` rows, and only then altered to `DEFAULT 'NOT_ANCHORED'` for future inserts.
- Known mappings: `CONFIRMED` → `CONFIRMED`, `PENDING` / `PENDING_CONFIRMATION` → `PENDING_CONFIRMATION`, `SUBMITTED` → `SUBMITTED`, `PREPARING` → `PREPARING`, `AWAITING_SIGNATURE` → `AWAITING_SIGNATURE`, `FAILED` → `FAILED`, `VERIFICATION_FAILED` → `VERIFICATION_FAILED`, `NOT_ANCHORED` → `NOT_ANCHORED`.
- **Unknown/unexpected/empty/`NULL` statuses** map strictly to **`UNKNOWN_STATUS`** (never `NOT_ANCHORED` or `CONFIRMED`).

---

## 3. Environment Initialization Fix (`db.js`, `migratePhase3.js`, `backup-db.js`)

- `backend/src/config/db.js` did not previously load `dotenv`, creating the MySQL pool at `require()` time using whatever environment variables were already loaded.
- **Fixed:** `db.js`, `migratePhase3.js`, `backup-db.js`, and `restore-isolated.js` now all invoke `require("dotenv").config({ path: path.resolve(__dirname, "../../.env") })` **before** importing or initializing the database pool.

---

## 4. Consistent Backup, Verification & Isolated Restoration Separation

### Backup Creation ([backend/scripts/backup-db.js](../../backend/scripts/backup-db.js))
- **Strictly Read-Only & Non-Destructive:** Generated `.sql` files use `CREATE TABLE IF NOT EXISTS` and `INSERT IGNORE` with **zero `DROP TABLE`, `TRUNCATE`, `DELETE`, or hardcoded `USE trusttrace` statements**.
- **Deterministic Primary-Key Ordering:** Queries `INFORMATION_SCHEMA.KEY_COLUMN_USAGE` (`CONSTRAINT_NAME = 'PRIMARY'`) for each table's actual primary-key column(s) rather than assuming `id`, falling back to all `INFORMATION_SCHEMA.COLUMNS` in `ORDINAL_POSITION` order if a table lacks a primary key.
- **Point-in-Time Snapshot Consistency:** Runs all `SHOW TABLES`, `SHOW CREATE TABLE`, primary-key discovery, and `SELECT *` queries inside a **single dedicated connection transaction** with:
  ```sql
  SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ;
  START TRANSACTION WITH CONSISTENT SNAPSHOT;
  ```
  In TiDB's MVCC engine, this pins a single consistent TSO snapshot across all tables so concurrent writes during export cannot cause cross-table skew.
- **Self-Contained Verification vs. Live Drift Check:**
  - `verifyBackupIntegrity(jsonFile)` checks the backup strictly against its own stored `rowCount`, per-table `sha256`, and `manifestSha256` offline—so concurrent live writes *after* the backup snapshot never falsely fail verification.
  - `compareBackupWithLive(jsonFile)` (`--compare-live`) separately reports whether live tables are `MATCHES_LIVE` or `LIVE_CHANGED_SINCE_BACKUP` using its own consistent snapshot.

### Isolated Restoration Testing ([backend/scripts/restore-isolated.js](../../backend/scripts/restore-isolated.js))
- Separated completely from `backup-db.js`.
- **Topological Foreign-Key Ordering:** Parses `FOREIGN KEY (...) REFERENCES <parent>` from each table's DDL via `sortTablesByForeignKeys` and creates/populates referenced parent tables strictly before dependent child tables while keeping `SET FOREIGN_KEY_CHECKS = 1` enabled.
- **Hard Safety Guards (`validateIsolatedTarget`):**
  1. Requires `--confirm-isolated-restore` and `--target-db <name>`.
  2. **Blocks** `trusttrace`, `process.env.DB_NAME`, any database not prefixed with `trusttrace_restore_` or `trusttrace_test_`, any host matching `process.env.DB_HOST` or `tidbcloud.com`, and any non-local host (`127.0.0.1` / `localhost` only).
  3. Replays DDL + parameterized `INSERT`s into the isolated local database and verifies every restored table's row count and SHA-256 checksum.
- **Execution Commands (after approval):**
  ```bash
  cd backend
  node scripts/backup-db.js
  node scripts/restore-isolated.js --confirm-isolated-restore --target-db trusttrace_restore_test --file backups/pre-phase3-<timestamp>.json
  ```

---

## 5. Partial Migration Recovery & Progress Logging

[migratePhase3.js](../../backend/src/config/migratePhase3.js) verifies `SELECT DATABASE()` matches `DB_NAME` before making any change and logs progress across `[Step 1/9]` through `[Step 9/9]`:
1. `[Step 1/9]` Create 6 new tables (`CREATE TABLE IF NOT EXISTS`)
2. `[Step 2/9]` Additive column/index/FK on `users`
3. `[Step 3/9]` Additive columns/indexes/FKs on `products`
4. `[Step 4/9]` Additive `tx_state` (`DEFAULT 'UNMAPPED'`) + index on `blockchain_records`
5. `[Step 5/9]` Backfill `organizations` & `organization_members` (`INSERT IGNORE`, `WHERE organization_id IS NULL`)
6. `[Step 6/9]` Backfill `products.product_commitment_hash` (`WHERE product_commitment_hash IS NULL`)
7. `[Step 7/9]` Backfill `blockchain_records.tx_state` (`WHERE tx_state = 'UNMAPPED'`)
8. `[Step 8/9]` Verify `0` `UNMAPPED` rows remain, then set `DEFAULT 'NOT_ANCHORED'`
9. `[Step 9/9]` Finalize

**If execution stops halfway through:**
- Every `CREATE TABLE IF NOT EXISTS` is safe to re-run.
- Every `ALTER TABLE` checks `INFORMATION_SCHEMA.COLUMNS`, `STATISTICS`, and `TABLE_CONSTRAINTS` first, skipping already-completed items (`[=] ... already exists (skipped)`).
- Every backfill uses `INSERT IGNORE` or an idempotent `WHERE ... IS NULL` / `WHERE tx_state = 'UNMAPPED'` predicate.
- Simply inspect the last printed `[Step X/9]` log line, resolve the underlying cause (e.g., transient network interruption), and re-run `node src/config/migratePhase3.js` safely from where it stopped.

---

## 6. Rollback Strategy, Objects Inventory & Traffic-Pause Procedure

- **Executable Source of Truth:** [backend/src/config/migratePhase3.js](../../backend/src/config/migratePhase3.js). [002_phase3_enterprise_provenance.sql](./002_phase3_enterprise_provenance.sql) is **reference SQL only** and must not be executed directly.
- **Rollback Reference Script:** [002_phase3_rollback.sql](./002_phase3_rollback.sql) (single-operation statements in strict reverse dependency order).
- **Audit-chain rollout gate:** [Phase 4 audit-chain migration checklist](./phase4_audit_chain_checklist.md) explains seeding, the application deployment order, verification, and rollback limitations. The updated audit service must not run before `audit_chain_state` is migrated and seeded.
- **Exact Objects Created by Phase 3:**
  - **Tables (`utf8mb4_bin`):** `organizations`, `organization_members`, `custody_transfers` (`ON DELETE RESTRICT` for `from_organization_id` / `to_organization_id` to preserve custody history), `notifications`, `audit_logs`, `audit_chain_state` (singleton transactional hash-chain head).
  - **Columns Added:** `users.organization_id`, `products.organization_id`, `products.current_custody_org_id`, `products.product_commitment_hash`, `blockchain_records.tx_state`.
  - **Indexes Added:** `users.idx_users_org`, `products.idx_products_org`, `products.idx_products_custody_org`, `products.idx_products_commitment`, `blockchain_records.idx_blockchain_tx_state`.
  - **Foreign Keys Added:** `users.fk_users_organization`, `products.fk_products_organization`, `products.fk_products_custody_org` (plus table-inline FKs on new tables that reference other tables).
- **Rollback Dependency Order:** Drop added FKs (`fk_products_custody_org`, `fk_products_organization`, `fk_users_organization`) -> drop added indexes -> drop added columns -> drop new tables (`audit_chain_state`, `audit_logs`, `notifications`, `custody_transfers`, `organization_members`, `organizations`).
- **Safe Rollback Conditions & Data Impact:**
  - **Preserved 100% on rollback:** All pre-existing `products`, `product_events`, `blockchain_records`, and `users` rows.
  - **Lost unless exported beforehand:** New rows in `organizations`, `organization_members`, `custody_transfers`, `notifications`, `audit_logs`, the `audit_chain_state` head, plus `product_commitment_hash` and `tx_state`.
  - **Mandatory Pre-Rollback Gate:** Export and verify a fresh consistent backup (`node backend/scripts/backup-db.js`) before any rollback, and never run rollback against `trusttrace_restore_test` (test rollback only on a disposable separate database).
- **Pausing Live Traffic (Required for Future Authorized Live TiDB Migration):**
  1. Temporarily stop/drain the Express API (`PORT 5000`) or enable maintenance mode so no `POST /api/blockchain/submit` writes insert rows into `blockchain_records` during migration Steps 4→8 (eliminating the `tx_state='UNMAPPED'` race).
  2. Run a fresh MVCC backup (`node backend/scripts/backup-db.js`).
  3. Execute `node backend/src/config/migratePhase3.js`.
  4. Verify row counts (`users`, `products`, `product_events`, `blockchain_records`), confirm 0 `UNMAPPED` rows, verify all `CONFIRMED` tx hashes, and resume API traffic.

---

## 7. Final Safety Audit Results

- **Destructive statements:** Zero `DROP`, `TRUNCATE`, `DELETE`, or unguarded `UPDATE` statements in `002_phase3_enterprise_provenance.sql`, `migratePhase3.js`, or `backup-db.js`. Only `restore-isolated.js` runs `DROP DATABASE IF EXISTS` and **only** after `validateIsolatedTarget` confirms `127.0.0.1`/`localhost` and `trusttrace_restore_*` / `trusttrace_test_*`.
- **Database selection:** `migratePhase3.js` verifies `SELECT DATABASE() === DB_NAME`; `002_phase3_enterprise_provenance.sql` has no hardcoded `USE` override.
- **Credential exposure:** `.env` and `backend/backups/` are gitignored; no credentials are logged or stored in backup files.

---

## 8. Fresh Pre-Phase 3 Backup & Verification Results (2026-12-12)

> **IMPORTANT:** **Phase 3 migration has NOT been executed.** The live `trusttrace` TiDB schema and records remain completely unmodified (4 tables, 14 total rows).

- **Backup Timestamp (UTC):** `2026-12-12T17:43:57.903Z` (filename tag `2026-12-12T17-43-56-136Z`)
- **Snapshot Mode:** `REPEATABLE READ + CONSISTENT SNAPSHOT` on `trusttrace` (`8.0.11-TiDB-v8.5.3-serverless`)
- **Backup Files (`backend/backups/`):**
  - `pre-phase3-2026-12-12T17-43-56-136Z.json` — `12,895` bytes (File SHA-256: `C7521051B87AA18995DABBC21D925D8B1F8C736FFE20027FF25C149D60A73C38`)
  - `pre-phase3-2026-12-12T17-43-56-136Z.sql` — `11,230` bytes (File SHA-256: `7B9D8C2F9109425640441C08CDE179E5EB4D5247E3FDB3021774633B73C4246E`)
- **Manifest SHA-256:** `97d3fdb57c7ded644090f3954a7e5058f40d086a0316d281749d580171ded32f`
- **Checksum Verification Result:** `PASS` — `verifyBackupIntegrity` and `--compare-live` both passed (`IN_SYNC (no concurrent writes)`).
- **Tables & Record-Count Summary (4 tables, 14 rows total):**
  - `products`: `2` row(s), PK=`[id]`, SHA-256=`ed02de09cc634a3e439675fa180dc84dd7d1d75366b7ba443600921ab569c667`
  - `product_events`: `7` row(s), PK=`[id]`, SHA-256=`00f86fbc11639b5fc93f2646e9db4627b66fb64d77df523195634036559a33f1`
  - `blockchain_records`: `3` row(s) (all `CONFIRMED`), PK=`[id]`, SHA-256=`f76d599b7ddbb812f42e7b496a3b1d2d5b25a5343426638ea249d19fe4a6f028`
  - `users`: `2` row(s), PK=`[id]`, SHA-256=`020691293c054f2d142d519d0b8e199a0ed05ec2187b2dee8621ad5119b174ab`
- **Isolated Local MySQL Restoration Status:** **PASS**
  - **Target:** `127.0.0.1:3306` / `trusttrace_restore_test` (`MySQL 8.0.45`)
  - **Script:** `backend/scripts/restore-isolated.js --confirm-isolated-restore --target-db trusttrace_restore_test --file backups/pre-phase3-2026-12-12T17-43-56-136Z.json`
  - **Restored Tables & Row Counts:** `products` (`2`), `users` (`2`), `product_events` (`7`), `blockchain_records` (`3`) — **14 total rows**.
  - **Checksum & FK Verification:** All 4 restored table SHA-256 checksums, backup manifest SHA-256 (`97d3fdb57c7ded644090f3954a7e5058f40d086a0316d281749d580171ded32f`), and foreign-key constraints passed.
- **Migration Hardening Completed (Current Audit-Chain DDL Still Requires Controlled Validation):**
  1. `migratePhase3.js` refactored for injected `queryable`, lazy `db.js` loading (only in live mode), and `--isolated-local --target-db <name> --confirm-isolated-migration` guards.
  2. Added `verifyBaseSchemaPreconditions(queryable)` and strict `/^[a-zA-Z0-9_]{1,64}$/` identifier validation.
  3. Fixed Step 5 organization slug collision handling with NFC/whitespace normalization, deterministic SHA-256 slug disambiguation, deterministic org-type priority, and removal of `INSERT IGNORE`.
  4. Added explicit `ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin` on all 6 new tables and `ON DELETE RESTRICT` on `custody_transfers` organization foreign keys.
  5. Updated `blockchainController.js` and `verificationService.js` to populate `tx_state` when the column exists while preserving full compatibility with pre-Phase-3 schemas.
  6. Documented single-operation rollback DDL in `docs/migrations/002_phase3_rollback.sql` and marked `002_phase3_enterprise_provenance.sql` as reference SQL only.
- **Migration status and scope:** The earlier isolated Phase 3 migration was reported successful after the local `UPDATE` grant was resolved. That historical run predates the current audit-chain state hardening; this review did not reconnect to or rerun anything against the preserved restore database. The live TiDB migration remains **NOT EXECUTED** and **NOT AUTHORIZED**.

---

## 9. Updated Pre-Migration Checklist & Remaining Risks

- [x] Offline tests pass (`hashing.test.js`, `migration-utils.test.js`, `api-offline.test.js`).
- [x] Run read-only MVCC snapshot backup + verify (`node backend/scripts/backup-db.js`).
- [x] Run isolated restoration test into local `trusttrace_restore_test` via `restore-isolated.js` (4 tables, 14 rows, SHA-256 verified).
- [x] Confirm pre-migration counts (`products=2`, `product_events=7`, `blockchain_records=3`, `users=2`).
- [x] Harden `migratePhase3.js` (isolated mode, base schema preconditions, slug collision fix, `utf8mb4_bin`, `ON DELETE RESTRICT`) and document `002_phase3_rollback.sql`.
- [x] Earlier isolated Phase 3 migration was reported successful; the later audit-chain state change has not been validated against MySQL/TiDB.
- [ ] Execute `node backend/src/config/migratePhase3.js` on live TiDB (ONLY after explicit user approval and maintenance pause).
- [ ] Run post-migration validation queries confirming 9 tables, all 3 confirmed Cardano tx hashes preserved with `tx_state='CONFIRMED'`, `product_commitment_hash` populated, and `organization_id=NULL` preserved on `CT-001` & `TE-004`.

**Remaining Risks:** Live TiDB migration has **NOT** been executed; running Steps 4–8 on live TiDB requires pausing live traffic briefly to avoid concurrent `blockchain_records` inserts with `UNMAPPED`.
