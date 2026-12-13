# Phase 4 Audit-Chain Migration Checklist

## Purpose and scope

`audit_chain_state` stores one durable hash-chain head. Its primary key and
`CHECK (chain_id = 1)` enforce a singleton row. The migration also adds this
constraint to a pre-existing chain-state table if it is missing; invalid
existing keys cause migration failure rather than being silently accepted.
Each audit append locks that row with `SELECT ... FOR UPDATE`, inserts the
audit record, and updates the head on the same connection and transaction. The
row lock remains held until the caller commits or rolls back.

The migration creates the table idempotently and seeds its row with the
`entry_hash` of the highest-ID existing `audit_logs` record. When `audit_logs`
is empty, the head is initialized as `GENESIS`. Existing audit records and
their hashes are not updated by this seed operation.

## Required prerequisites

1. Review and approve the target database and migration window through the
   normal release process. Never use the preserved `trusttrace_restore_test`
   database as a production target.
2. Take a consistent backup and verify that it can be restored. Preserve the
   existing backup.
3. Pause and drain all API writers that can append audit entries. The old
   application version does not update `audit_chain_state`; allowing it to
   write while the head is seeded can make the new head stale.
4. Apply the additive change only through the authorized migration process
   using `backend/src/config/migratePhase3.js`. The SQL file
   `002_phase3_enterprise_provenance.sql` is reference material and must not be
   executed directly.
5. Before starting the updated application, perform read-only checks in the
   controlled migration environment:
   - Exactly one `audit_chain_state` row exists and its `chain_id` is `1`.
   - If `audit_logs` has entries, `last_entry_hash` equals the `entry_hash` of
     its highest-ID row.
   - If `audit_logs` is empty, `last_entry_hash` equals `GENESIS`.
6. Deploy the application version that uses `audit_chain_state`, then validate
   audit appends and transaction rollback behavior in the approved environment
   before resuming normal traffic.

## Application compatibility gate

Do not run the updated audit service before the migration has created and
seeded the chain-head row. The service deliberately fails closed if the row is
missing or invalid; audited mutations then fail and their surrounding
transactions must roll back. This prevents a fallback to an unlocked
`GENESIS` append, but it means the migration must precede application rollout.

The offline tests exercise the query contract and a simulated lock. They do
not validate MySQL/TiDB lock scheduling, isolation, migration DDL acceptance,
or real transaction rollback. These behaviors must be verified in the
controlled database environment; they have not been tested against MySQL or
TiDB as part of this source-code task.

## Rollback limitations

1. Pause and drain the updated application before any rollback.
2. Export and verify `audit_logs` and `audit_chain_state` in addition to the
   normal database backup.
3. The Phase 3 rollback reference drops both tables. Running it without a
   verified export destroys audit history; do not treat dropping only
   `audit_chain_state` as a safe rollback.
4. The chain head can be reconstructed from the latest audit record, but that
   does not recover audit records removed by rollback.
5. Restore or roll back only under a separately approved procedure. No
   rollback or migration was executed as part of this checklist's creation.
