# Phase 3 Database Migration Review Package (Final Safety-Hardened)

**Target Database:** `trusttrace`
**Verified Server Version:** `8.0.11-TiDB-v8.5.3-serverless` (`InnoDB`, `utf8mb4_bin`, `CLUSTERED` primary keys)
**Status:** **PENDING EXPLICIT APPROVAL — NOT YET EXECUTED**

---

## 1. Legacy Product Ownership (`CT-001` and `TE-004`)

Both pre-existing batches (`CT-001` – *Ceylon Cinnamon* and `TE-004` – *Organic Tea*) have `products.created_by = NULL` and retain `organization_id = NULL` and `current_custody_org_id = NULL`. Neither product is automatically assigned to an organization.

- **Accessibility under org-level RBAC:** Public reads (`GET /api/products`, `GET /api/verify/:batchId`) remain unauthenticated. For authenticated writes on batches where `organization_id IS NULL` and `current_custody_org_id IS NULL`, stage-authorized participants (`PRODUCER`, `PROCESSOR`, `DISTRIBUTOR`, `RETAILER`, `ADMIN`) can continue recording their permitted stages until an `ADMIN` explicitly assigns ownership.
- **Explicit `ADMIN`-Only Assignment Workflow:** An `ADMIN` submits `PATCH /api/admin/products/:batchId/assign-organization` (`{ organizationId, reason }`). Non-admins receive `403`. Inside a DB transaction, the backend verifies the `ACTIVE` target organization, updates `products.organization_id` (and `current_custody_org_id` if null), records `ASSIGN_PRODUCT_ORGANIZATION` in `audit_logs`, and notifies the assigned organization.

---

## 2. Transaction Status Mapping (`blockchain_records.status` → `tx_state`)

Live read-only inspection confirmed: `SELECT status, COUNT(*) AS cnt FROM blockchain_records GROUP BY status` → **`CONFIRMED` (`2` rows)**.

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
1. `[Step 1/9]` Create 5 new tables (`CREATE TABLE IF NOT EXISTS`)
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

## 6. Rollback Safety & Data Preservation

- **Preserved 100% on rollback:** All historical `products`, `product_events`, `blockchain_records`, and `users` rows.
- **Lost unless exported before rollback:** Newly added rows in `organizations`, `organization_members`, `custody_transfers`, `notifications`, `audit_logs`, plus `product_commitment_hash` and `tx_state`.
- **Procedure:** Export a consistent backup first (`node scripts/backup-db.js`), run the single-operation rollback DDL documented in `phase3_migration_review.md`, and restore/replay new tables once fixed.

---

## 7. Final Safety Audit Results

- **Destructive statements:** Zero `DROP`, `TRUNCATE`, `DELETE`, or unguarded `UPDATE` statements in `002_phase3_enterprise_provenance.sql`, `migratePhase3.js`, or `backup-db.js`. Only `restore-isolated.js` runs `DROP DATABASE IF EXISTS` and **only** after `validateIsolatedTarget` confirms `127.0.0.1`/`localhost` and `trusttrace_restore_*` / `trusttrace_test_*`.
- **Database selection:** `migratePhase3.js` verifies `SELECT DATABASE() === DB_NAME`; `002_phase3_enterprise_provenance.sql` has no hardcoded `USE` override.
- **Credential exposure:** `.env` and `backend/backups/` are gitignored; no credentials are logged or stored in backup files.

---

## 8. Updated Pre-Migration Checklist & Remaining Risks

- [x] Offline tests pass (`hashing.test.js`, `migration-utils.test.js` including `validateIsolatedTarget` safety checks).
- [ ] Run read-only MVCC snapshot backup + verify (`node backend/scripts/backup-db.js`).
- [ ] Run isolated restoration test into local `trusttrace_restore_test` via `restore-isolated.js`.
- [ ] Confirm pre-migration counts (`products=2`, `product_events=7`, `blockchain_records=2`, `users=2`).
- [ ] Execute `node backend/src/config/migratePhase3.js`.
- [ ] Run post-migration validation queries confirming 9 tables, both confirmed Cardano tx hashes preserved with `tx_state='CONFIRMED'`, `product_commitment_hash` populated, and `organization_id=NULL` preserved on `CT-001` & `TE-004`.

**Remaining Risks:** Brief TiDB metadata locks during FK creation; local MySQL 8.0 restore assumes local `MySQL80` credentials are provided via `RESTORE_TEST_*` env vars.

Waiting for your explicit approval before executing the backup, isolated restoration test, or Phase 3 migration.
