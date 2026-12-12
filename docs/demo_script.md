# TrustTrace 2–4 Minute UniHack Demo Script

**Team:** Rovexa
**Theme:** Blockchain for Real-World Adoption — Business & Digital Services

---

## Pre-Demo Checklist (Before Presenting)
1. Start backend (`cd backend && npm start`) and frontend (`cd frontend && npm run dev`).
2. Ensure the **Eternl** browser extension is unlocked, switched to **Cardano Preprod**, and funded with Preprod test ADA from the Cardano Faucet (`https://docs.cardano.org/cardano-testnets/tools/faucet/`).
3. Have a phone or second browser tab ready to scan/open `/verify/CT-001`.

---

## Step-by-Step Walkthrough (3 Minutes)

### Minute 0:00 – 0:45 | Problem & Dashboard Overview
- Open the TrustTrace dashboard (`http://localhost:5173`).
- Point out the live TiDB metrics (`Total Products`, `Verified Batches`, `Supply Chain Events`, `Pending Cardano Txs`), existing demo batches (`CT-001` Ceylon Cinnamon from Matale, Sri Lanka, and `TE-004` Organic Tea), and the **Recent Supply-Chain Activity** feed.
- Connect **Eternl Wallet**:
  - Click **Connect Eternl**.
  - Explain how TrustTrace checks CIP-30 `networkId` (rejecting Mainnet) **and** verifies wallet UTxOs against Demeter's **Cardano Preprod** node so Preview testnet wallets are also caught and rejected.
  - Show the readable `addr_test1...` Bech32 address and live Preprod tADA balance.

### Minute 0:45 – 1:45 | Recording & Anchoring a Supply-Chain Event on Cardano Preprod
- Sign in (click **Sign In** and log in with a Producer/Admin account, or register a supply-chain role live).
- Open **Supply Chain** and select **CT-001 — Ceylon Cinnamon**.
- Show the 4 existing historical events (`PRODUCT_CREATED`, `PRODUCT_PROCESSED`, `PRODUCT_SHIPPED`, `PRODUCT_RECEIVED`).
- Add a new `PRODUCT_INSPECTED` event (e.g., Location: `Colombo Export Port`, Organization: `Rovexa Quality Assurance`, Notes: `Export seal #884 verified`).
- Show the newly generated **SHA-256 event hash** and how `previous_hash` chains directly to Step 4's hash.
- Click **Anchor on Cardano Preprod**:
  1. Backend prepares the unsigned transaction with metadata label `4820` via Lucid Evolution.
  2. Eternl pops up for CIP-30 signing (private keys never leave Eternl).
  3. Signed transaction submits to Cardano Preprod and returns a real transaction hash (`PENDING`).
  4. Within ~20 seconds, status automatically transitions to **Confirmed on Cardano** with block height and a clickable **Cardanoscan Preprod** link.

### Minute 1:45 – 2:30 | Customer QR Scan & Public Verification
- Click **Download QR PNG** or **Open Public Page** (no login required!).
- On `/verify/CT-001`, show:
  - Green **Blockchain Proof Verified** banner.
  - Full supply-chain timeline with SHA-256 hashes, hash-chain links, and Cardanoscan Preprod proof link.
  - Click the Cardanoscan Preprod link to show the live on-chain transaction and metadata label `4820`.

### Minute 2:30 – 3:15 | Tamper-Detection & Real-World Value
- Explain the cryptographic integrity guarantee: if anyone alters `location` or `notes` in the database after anchoring, recomputing the SHA-256 hash immediately mismatches both the stored hash and the immutable Cardano metadata, switching the badge to **Verification Failed**.
- Highlight the honest disclaimer: blockchain verifies **digital record integrity**, protecting exporters, cooperatives, and consumers from post-hoc record tampering.
