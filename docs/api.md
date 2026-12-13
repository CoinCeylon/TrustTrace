# TrustTrace REST API Reference

Base URL (local): `http://localhost:5000/api`

Protected endpoints require `Authorization: Bearer <jwt_token>`.

---

## Health & Dashboard

### `GET /api/health`
Public health check verifying API and TiDB connectivity.

### `GET /api/dashboard/stats`
Public endpoint returning live TiDB statistics (`totalProducts`, `totalEvents`, `verifiedBatches`, `pendingTransactions`, `confirmedTransactions`) and `recentActivity` (latest 8 supply-chain events). Also opportunistically refreshes `PENDING` Cardano transactions.

---

## Authentication (`/api/auth`)

### `POST /api/auth/register`
Registers a new supply-chain participant (`PRODUCER`, `PROCESSOR`, `DISTRIBUTOR`, or `RETAILER`).
- **Body:** `{ "name", "email", "password" (min 8 chars), "organization", "role" }`
- **Response (`201`):** `{ "success": true, "token", "user" }`

### `POST /api/auth/login`
Authenticates an existing user using `bcryptjs` + JWT.
- **Body:** `{ "email", "password" }`
- **Response (`200`):** `{ "success": true, "token", "user" }`

### `GET /api/auth/me` *(Protected)*
Returns the authenticated user's profile.

---

## Organizations & Memberships (`/api/organizations`)

Organization scope and platform roles are resolved from the database for each protected request; JWT organization and role claims are not authoritative. Organization-scoped administrators use `member_role: "ORG_ADMIN"`. Platform `ADMIN` is reserved for platform administrators and cannot be assigned as a membership role.

### `POST /api/organizations` *(Protected: platform `ADMIN`)*
Creates an active organization. The server controls its slug, status, verification value, and creator.
- **Body:** `{ "name", "org_type"?, "country"?, "registration_number"? }`
- **Allowed `org_type` values:** `PRODUCER`, `PROCESSOR`, `DISTRIBUTOR`, `RETAILER`
- **Response (`201`):** `{ "success": true, "organization" }`

### `GET /api/organizations` *(Protected)*
Platform `ADMIN` receives all organizations; an active organization member receives only their own organization.
- **Response (`200`):** `{ "success": true, "organizations": [...] }`

### `GET /api/organizations/:organizationId` *(Protected)*
Accessible to platform `ADMIN` or an active member of the requested organization.
- **Response (`200`):** `{ "success": true, "organization" }`

### `GET /api/organizations/:organizationId/members` *(Protected: platform `ADMIN` or that organization's `ORG_ADMIN`)*
Returns member identity and organization role/status; password data is never returned.
- **Response (`200`):** `{ "success": true, "members": [...] }`

### `POST /api/organizations/:organizationId/members` *(Protected: platform `ADMIN` or that organization's `ORG_ADMIN`)*
Adds or reactivates a user. A user can be assigned to only one organization at a time; the organization ID is taken from the URL, not the body.
- **Body:** `{ "user_id", "member_role"? }`
- **Allowed `member_role` values:** `ORG_ADMIN`, `PRODUCER`, `PROCESSOR`, `DISTRIBUTOR`, `RETAILER`. If omitted, the user's current application role is used, or `PRODUCER` when it is not an organization role.
- **Response (`201` new member, `200` reactivated):** `{ "success": true, "member" }`

### `PATCH /api/organizations/:organizationId/members/:userId` *(Protected: platform `ADMIN` or that organization's `ORG_ADMIN`)*
Changes an active member's organization role.
- **Body:** `{ "member_role" }`
- **Response (`200`):** `{ "success": true, "member" }`

### `DELETE /api/organizations/:organizationId/members/:userId` *(Protected: platform `ADMIN` or that organization's `ORG_ADMIN`)*
Soft-removes an active member, preserving the membership row as `INACTIVE`.
- **Response (`200`):** `{ "success": true, "member": { "user_id", "status": "INACTIVE" } }`

Successful organization and membership mutations are written to `audit_logs` in the same transaction. Invalid input returns `400`; missing/invalid authentication returns `401`; insufficient or cross-organization access returns `403`; missing resources return `404`; duplicate membership, assignment conflicts, inactive-target organization, and last-administrator changes return `409`.

The audit service requires the migrated and seeded `audit_chain_state` row before audited mutations can succeed. It fails closed if that row is missing; apply and verify the migration before deploying the updated service. See the [Phase 4 audit-chain migration checklist](./migrations/phase4_audit_chain_checklist.md).

---

## Custody Transfers (`/api/custody-transfers`)

Product ownership and physical custody are distinct: `products.organization_id` remains the original organization, while `products.current_custody_org_id` identifies the current custodian. Effective custody for existing products is `COALESCE(current_custody_org_id, organization_id)`. Products with neither value cannot be transferred. New products initialize both values from the authenticated user's active organization; client-supplied organization IDs are ignored.

All endpoints require authentication and a current valid database-backed application role. Transfer mutations require an active `ORG_ADMIN` membership in the acting organization. A platform `ADMIN` has read access to transfer details, but no automatic transfer-mutation override.

### `POST /api/products/:batchId/custody-transfers` *(Protected: current custodian `ORG_ADMIN`)*
Initiates a transfer to a different active organization. The source organization and initiating user are derived server-side.
- **Body:** `{ "to_organization_id", "transfer_location", "notes"? }`
- **Validation:** destination must exist and be active; location is required (maximum 200 characters); notes are optional (maximum 2,000 characters); only one `PENDING_ACCEPTANCE` transfer may exist per product.
- **Response (`201`):** `{ "success": true, "transfer" }`

### `GET /api/custody-transfers/outgoing` *(Protected: active organization member)*
Lists transfers from the authenticated user's active organization.
- **Response (`200`):** `{ "success": true, "transfers": [...] }`

### `GET /api/custody-transfers/incoming` *(Protected: active organization member)*
Lists transfers addressed to the authenticated user's active organization.
- **Response (`200`):** `{ "success": true, "transfers": [...] }`

### `GET /api/custody-transfers/:transferId` *(Protected: either participating organization's active member, or platform `ADMIN`)*
Returns transfer details without exposing user credentials or secrets.
- **Response (`200`):** `{ "success": true, "transfer" }`

### `POST /api/custody-transfers/:transferId/accept` *(Protected: destination `ORG_ADMIN`)*
Changes a pending transfer to `ACCEPTED` and updates only `current_custody_org_id`; the original `organization_id` is preserved.
- **Body:** `{}` (optional `reason` is accepted for audit context)
- **Response (`200`):** `{ "success": true, "transfer" }`

### `POST /api/custody-transfers/:transferId/reject` *(Protected: destination `ORG_ADMIN`)*
Changes a pending transfer to `REJECTED`; product custody is unchanged.
- **Body:** `{ "reason"? }`
- **Response (`200`):** `{ "success": true, "transfer" }`

### `POST /api/custody-transfers/:transferId/cancel` *(Protected: source `ORG_ADMIN`)*
Changes a pending transfer to `CANCELLED`; product custody is unchanged.
- **Body:** `{ "reason"? }`
- **Response (`200`):** `{ "success": true, "transfer" }`

The only state transitions are `PENDING_ACCEPTANCE` to `ACCEPTED`, `REJECTED`, or `CANCELLED`; terminal transfers are immutable and later requests create new records. Mutations lock the product before the transfer, revalidate active organizations and database membership, and update the transfer, product custody, audit log, and organization notification in one transaction. Duplicate pending requests, terminal transitions, and concurrent state changes return `409`; cross-organization access returns `403`.

---

## Products & Supply-Chain Events (`/api/products`)

### `GET /api/products`
Public. Lists all product batches with `event_count`, `latest_stage`, and computed `blockchain_status` (`Verified`, `Pending`, `Verification Failed`, `Not Yet Anchored`).

### `POST /api/products` *(Protected: `ADMIN`, `PRODUCER`)*
Registers a new product batch.
- **Body:** `{ "batch_id", "product_name", "origin", "description", "quantity", "unit", "create_initial_event" }`
- The database-backed active organization is assigned as both the original organization and initial custodian; client-supplied organization IDs are ignored.

### `GET /api/products/:batchId`
Public. Retrieves product details for a batch ID.

### `GET /api/products/:batchId/events`
Public. Retrieves chronological supply-chain events for a batch along with latest `blockchain_records` status and explorer URL.

### `POST /api/products/:batchId/events` *(Protected: `ADMIN`, `PRODUCER`, `PROCESSOR`, `DISTRIBUTOR`, `RETAILER`)*
Appends a canonical SHA-256 hash-chained event to the batch. Organization members must belong to the product's effective current custodian. Platform `ADMIN` access is based on the current database role, but products with no determinable custodian are denied to all users.
- **Allowed `event_type` values:** `PRODUCT_CREATED`, `PRODUCT_PROCESSED`, `PRODUCT_SHIPPED`, `PRODUCT_RECEIVED`, `PRODUCT_INSPECTED`
- **Body:** `{ "event_type", "location", "organization", "notes" }`

---

## Public Provenance Verification (`/api/verify/:batchId`)

### `GET /api/verify/:batchId`
Public (no login required). Performs full verification for a batch:
1. Recomputes SHA-256 hashes for `v2` events.
2. Checks `previous_hash` chain continuity across all events.
3. Queries Cardano Preprod via Demeter Blockfrost to verify confirmation and match on-chain metadata label `4820`.
- **Returns:** `product`, `events` (each with `integrity`, `blockchain`, `verification_status`, `proof_valid`, `proof_notes`), `summary` (`overallStatus`, counts, `chainIntegrityValid`), and `disclaimer`.

---

## Cardano Preprod Blockchain (`/api/blockchain`)

### `POST /api/blockchain/verify-network`
Public. Rejects Mainnet (`networkId === 1`), validates `addr_test1...` Bech32 format, and verifies CIP-30 UTxO transaction hashes against Demeter Cardano Preprod (rejecting Preview testnets).
- **Body:** `{ "address", "networkId", "utxoCbors" }`

### `POST /api/blockchain/prepare` *(Protected)*
Uses Lucid Evolution (`0.8.9`) + Demeter Preprod to build an unsigned 1 ADA self-transaction carrying metadata label `4820` for a specific `eventId`.
- **Body:** `{ "eventId", "walletAddress" }`
- **Response (`200`):** `{ "unsignedTxCbor", "txHash", "feeLovelace", "metadataLabel": 4820, "metadata", "dataHash" }`

### `POST /api/blockchain/submit` *(Protected)*
Assembles the unsigned transaction with the CIP-30 witness set returned by Eternl (`Lucid.fromTx().assemble([witnessSetHex]).complete()`), submits it to Cardano Preprod via Demeter, and records a `PENDING` entry in `blockchain_records`.
- **Body:** `{ "eventId", "unsignedTxCbor", "witnessSetHex", "walletAddress" }`

### `GET /api/blockchain/tx/:txHash/status`
Public. Queries Cardano Preprod for transaction confirmation, updates TiDB `blockchain_records` to `CONFIRMED` once indexed, and returns block height, slot, on-chain metadata, and Cardanoscan Preprod URL.
