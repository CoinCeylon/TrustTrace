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

## Products & Supply-Chain Events (`/api/products`)

### `GET /api/products`
Public. Lists all product batches with `event_count`, `latest_stage`, and computed `blockchain_status` (`Verified`, `Pending`, `Verification Failed`, `Not Yet Anchored`).

### `POST /api/products` *(Protected: `ADMIN`, `PRODUCER`)*
Registers a new product batch.
- **Body:** `{ "batch_id", "product_name", "origin", "description", "quantity", "unit", "create_initial_event" }`

### `GET /api/products/:batchId`
Public. Retrieves product details for a batch ID.

### `GET /api/products/:batchId/events`
Public. Retrieves chronological supply-chain events for a batch along with latest `blockchain_records` status and explorer URL.

### `POST /api/products/:batchId/events` *(Protected: `ADMIN`, `PRODUCER`, `PROCESSOR`, `DISTRIBUTOR`, `RETAILER`)*
Appends a canonical SHA-256 hash-chained event to the batch.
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
