# TrustTrace System Architecture

**Project:** TrustTrace
**Team:** Rovexa (UniHack 2026 — Track: Business & Digital Services)
**Blockchain:** Cardano Preprod Testnet (Lucid Evolution + Demeter Blockfrost + Eternl CIP-30)
**Database:** TiDB Cloud Starter (MySQL-compatible with TLS 1.2)

---

## 1. High-Level Architecture

```mermaid
flowchart TD
    User["Authorized Supply-Chain User"] --> ReactApp["React + Vite Frontend"]
    Customer["Public Customer (QR Scan)"] --> VerifyPage["Public Verification Page (/verify/:batchId)"]

    ReactApp -->|"CIP-30 Wallet API"| Eternl["Eternl Browser Extension (Cardano Preprod)"]
    ReactApp -->|"REST API + JWT"| ExpressAPI["Node.js + Express Backend"]
    VerifyPage -->|"Public REST API"| ExpressAPI

    ExpressAPI -->|"mysql2 + TLS"| TiDB["TiDB Cloud Database (trusttrace)"]
    ExpressAPI -->|"Lucid Evolution 0.8.9"| Demeter["Demeter Blockfrost (Cardano Preprod)"]
    Demeter -->|"On-Chain Anchor & Proofs"| Cardano["Cardano Preprod Blockchain"]
    VerifyPage -->|"Explorer Deep-Link"| Explorer["Cardanoscan Preprod Explorer"]
```

---

## 2. Cardano Preprod Anchoring Workflow

TrustTrace keeps private keys strictly inside the user's **Eternl** browser wallet while keeping the **Demeter API key** strictly on the backend:

```mermaid
sequenceDiagram
    participant U as Authorized User
    participant FE as React Frontend
    participant EW as Eternl Wallet (CIP-30)
    participant BE as Express Backend + Lucid
    participant DB as TiDB Cloud
    participant CH as Cardano Preprod (Demeter)

    U->>FE: Connect Eternl Wallet
    FE->>EW: enable() + getNetworkId() + getUtxos()
    EW-->>FE: networkId=0, hex address, UTxO CBORs
    FE->>BE: POST /api/blockchain/verify-network
    BE->>CH: Verify addr_test1 & UTxO txHashes on Preprod
    CH-->>BE: UTxOs confirmed on Preprod (rejects Mainnet/Preview)
    BE-->>FE: Verified Cardano Preprod wallet

    U->>FE: Click "Anchor on Cardano Preprod"
    FE->>BE: POST /api/blockchain/prepare (eventId, walletAddress)
    BE->>DB: Load product & event hash
    BE->>CH: Fetch Preprod UTxOs & protocol parameters
    BE-->>FE: Unsigned Tx CBOR (1 ADA self-tx + metadata label 4820)

    FE->>EW: signTx(unsignedTxCbor, true)
    EW-->>FE: Witness Set CBOR hex
    FE->>BE: POST /api/blockchain/submit (unsignedTxCbor, witnessSetHex)
    BE->>BE: Assemble signed tx via Lucid.fromTx().assemble()
    BE->>CH: Submit signed tx to Cardano Preprod
    CH-->>BE: Real txHash
    BE->>DB: Insert blockchain_records (status = PENDING)
    BE-->>FE: txHash + Cardanoscan explorer URL

    FE->>BE: Poll GET /api/blockchain/tx/:txHash/status
    BE->>CH: Inspect /txs/:txHash & metadata
    CH-->>BE: Confirmed (block_height, slot)
    BE->>DB: Update blockchain_records (status = CONFIRMED)
```

---

## 3. Cryptographic Integrity & Hash-Chaining

Each supply-chain event (`v2`) builds a deterministic canonical JSON object with sorted keys:

```json
{
  "batch_id": "CT-001",
  "event_timestamp": "2026-12-11T13:15:00.000Z",
  "event_type": "PRODUCT_INSPECTED",
  "hash_version": "v2",
  "location": "Colombo Export Terminal",
  "notes": "Moisture and quality seal verified",
  "organization": "Rovexa QA",
  "previous_hash": "<previous_event_sha256_or_GENESIS>"
}
```

1. **SHA-256 Digest (`event_hash`):** Computed over the serialized canonical JSON and stored in `product_events.event_hash` alongside `event_timestamp` and `previous_hash`.
2. **Hash-Chain Linkage:** Every new event embeds the immediately preceding event's `event_hash` in `previous_hash`. Modifying, deleting, or reordering any earlier event breaks all downstream chain links.
3. **On-Chain Metadata Commitment (Label `4820`):**
   Every string is kept within Cardano's 64-byte metadata text limit:
   ```json
   {
     "app": "TrustTrace",
     "v": 2,
     "batch": "CT-001",
     "type": "PRODUCT_INSPECTED",
     "hash": "<64-char SHA-256 hex>",
     "prev": "<64-char previous SHA-256 hex or GENESIS>",
     "ts": "2026-12-11T13:15:00.000Z"
   }
   ```
4. **Independent Verification (`GET /api/verify/:batchId`):**
   - Recomputes the canonical SHA-256 hash from the current TiDB columns.
   - Verifies the sequential `previous_hash` chain across the batch.
   - Queries Demeter Blockfrost `/txs/{txHash}` and `/txs/{txHash}/metadata` to confirm the transaction is on Cardano Preprod and that on-chain label `4820` matches the database `event_hash`, `batch_id`, and `event_type`.

---

## 4. Scope & Integrity Disclaimer

Blockchain anchoring proves **digital record integrity and timestamped immutability** after an event is committed to Cardano Preprod. It does **not** independently guarantee the physical authenticity of physical goods or whether an authorized user originally entered truthful off-chain data.
