# TrustTrace — 2–4 Minute UniHack 2026 Video Demo Script

**Project:** TrustTrace · **Team:** Rovexa · **Track:** Business & Digital Services · **Target Length:** ~3 minutes 15 seconds

---

## Pre-Recording Setup Checklist

1. Start the backend (`cd backend && npm start`) and frontend (`cd frontend && npm run dev`).
2. Unlock the **Eternl** browser extension, switch it to **Cardano Preprod**, and confirm Preprod tADA balance is funded.
3. Have a producer/admin login ready and a second browser tab ready for `/verify/CT-001` (or mobile QR scan).

---

## Spoken Walkthrough Script

### 0:00 – 0:35 | Problem & Who TrustTrace Is For
**Screen:** TrustTrace Dashboard Overview (`http://localhost:5173`) showing live TiDB statistics (`CT-001` Ceylon Cinnamon, `TE-004` Organic Tea, recent activity feed).

> "Hi, we're Team Rovexa, and this is **TrustTrace** — a blockchain-powered product provenance and verification platform built on **Cardano Preprod**.
>
> Global agricultural exports like Sri Lankan Ceylon Cinnamon and tea still rely heavily on fragmented paper records and centralized databases that buyers cannot independently verify.
>
> **Who is TrustTrace for?** It's built for **agricultural producers and exporters**, **producer cooperatives**, **processors and manufacturers**, **logistics and distribution companies**, and **importers, retailers, and end consumers** who want verifiable transparency from origin to shelf."

---

### 0:35 – 1:10 | Connecting Eternl Wallet & Product Registration
**Screen:** Click **Connect Eternl**, approve CIP-30 popup, show `addr_test1...` Preprod badge; open **Products** and show **Register Product** (creating a batch or inspecting `CT-001`).

> "Before anchoring records on-chain, an authorized supply-chain user connects their **Eternl** browser wallet over CIP-30. Notice that TrustTrace doesn't just trust the generic testnet flag — it verifies the wallet's UTxOs against Demeter's **Cardano Preprod** node so Mainnet and Preview wallets are rejected safely, and private keys never leave Eternl.
>
> In **Products**, a producer registers a batch with its unique batch ID, origin, quantity, and unit — for example, **CT-001, Ceylon Cinnamon from Matale, Sri Lanka** — and TrustTrace immediately generates a downloadable **QR code** pointing to a public verification page."

---

### 1:10 – 2:00 | Recording Supply-Chain Events & Anchoring on Cardano Preprod
**Screen:** Open **Supply Chain** for `CT-001`, submit a new `PRODUCT_INSPECTED` event, highlight the new SHA-256 `event_hash` and `previous_hash`, then click **Anchor on Cardano Preprod** and sign in Eternl.

> "As the batch moves through processing, shipping, inspection, and retail receipt, authorized participants record milestones. Each `v2` event builds a canonical JSON payload, computes a deterministic **SHA-256 hash**, and links its `previous_hash` directly to the prior milestone — forming a tamper-evident chain.
>
> When we click **Anchor on Cardano Preprod**, the backend uses **Lucid Evolution** to build an unsigned transaction carrying the event's SHA-256 commitment under metadata label **4820**. Eternl signs it locally, submits it to Cardano Preprod, records the real transaction hash in TiDB, and tracks confirmation up to **Confirmed on Cardano** with a clickable **Cardanoscan Preprod** explorer link."

---

### 2:00 – 2:45 | Public QR Verification & Where Blockchain Adds Value
**Screen:** Open `/verify/CT-001` (unauthenticated public view), point to the **Blockchain Proof Verified** status, SHA-256 hashes, hash-chain continuity, and Cardanoscan Preprod link.

> "Any customer or importer can scan the QR code — with **no login or crypto wallet required** — to open the public verification page. TrustTrace fetches the batch timeline, recomputes every `v2` SHA-256 hash, checks hash-chain continuity, and inspects the actual Cardano metadata on-chain.
>
> **Where does Cardano add value?** In a centralized database alone, anyone with database access could silently alter a location or inspection note. With Cardano anchoring, modifying any recorded event breaks the recomputed hash and mismatches the immutable on-chain commitment, flagging **Verification Failed**. At the same time, we are transparent about scope: blockchain proves **digital record integrity after anchoring**, not whether an initial physical-world claim was truthful."

---

### 2:45 – 3:15 | Sustainability & Business Model
**Screen:** Dashboard integrity summary / product passport view.

> "**How can TrustTrace be sustained?** In production, TrustTrace is designed around a practical B2B SaaS model:
> 1. **Subscription tiers** for exporters, cooperatives, and manufacturers based on active users and batch volume.
> 2. **Batch-based traceability and compliance packages** for export documentation and buyer audits.
> 3. **Enterprise API and ERP integrations**, plus **premium analytics and audit reports**.
>
> Because full payloads live efficiently in TiDB while only compact SHA-256 commitments anchor into Cardano metadata, per-batch on-chain costs remain low and predictable.
>
> Thank you — that's TrustTrace by Team Rovexa."

---

## Demo Video

**Recorded Demo:** [Watch the TrustTrace Demo](./trusttrace-demo.mp4)

**Project:** TrustTrace  
**Team:** Rovexa  
**Competition:** UniHack 2026