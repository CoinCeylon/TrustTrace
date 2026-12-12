# TrustTrace — Cardano Supply-Chain Provenance & Verification Platform

**Team:** Rovexa · **Hackathon:** UniHack 2026 (*Blockchain for Real-World Adoption — Business & Digital Services*) · **Network:** Cardano Preprod Testnet

TrustTrace enables producers, processors, distributors, and retailers to register product batches, record hash-chained supply-chain milestones in TiDB Cloud, and cryptographically anchor provenance commitments to the **Cardano Preprod** blockchain using **Eternl (CIP-30)** and **Lucid Evolution**. Customers can scan a batch QR code—without logging in—to inspect the journey and independently verify whether the recorded data matches its on-chain Cardano commitment.

---

## Real-World Business Value

Export-driven industries such as **Ceylon Cinnamon** (`CT-001`) and **Ceylon Organic Tea** (`TE-004`) face counterfeiting, fragmented paper trails, and buyer skepticism across multi-party logistics. TrustTrace gives SMEs an affordable, practical audit layer:
- **Tamper-Evident Records:** Each milestone hashes canonical data with SHA-256 and chains to the previous event (`previous_hash`), making silent database edits or reordering immediately detectable.
- **Publicly Auditable Proofs:** Commitments are anchored into Cardano transaction metadata (label `4820`) via Demeter Blockfrost and verifiable by any customer on Cardanoscan Preprod.
- **Non-Custodial Security:** Businesses sign transactions directly in their **Eternl** browser wallet via CIP-30; TrustTrace never sees or stores private keys or recovery phrases.

> **Verification Scope Note:** Blockchain anchoring verifies the **integrity and timestamped immutability of recorded supply-chain information**. It does not independently guarantee the physical authenticity of physical goods or whether an original off-chain entry was truthful.

---

## Technology Stack

- **Frontend:** React 19, Vite 8, React Router, Axios, Lucide React, `qrcode.react`
- **Backend:** Node.js, Express 5, `mysql2`, JWT (`jsonwebtoken`), `bcryptjs`, `@lucid-evolution/lucid` (`0.8.9`)
- **Database:** TiDB Cloud Starter (MySQL-compatible with TLS 1.2)
- **Blockchain:** Cardano Preprod Testnet, Eternl CIP-30 Wallet, Demeter Cardano Blockfrost Provider

---

## Project Structure

```text
TrustTrace/
├── backend/
│   ├── certs/                  # TiDB TLS CA cert (gitignored)
│   ├── src/
│   │   ├── config/             # db.js (TiDB pool) & migrate.js (idempotent schema upgrade)
│   │   ├── controllers/        # auth, product, event, blockchain controllers
│   │   ├── middleware/         # JWT auth & RBAC middleware
│   │   ├── routes/             # REST route definitions
│   │   ├── services/           # cardanoService.js (Lucid/Demeter), verificationService.js
│   │   ├── utils/              # hashing.js (canonical SHA-256 + hash-chain verifier)
│   │   └── server.js           # Express app & /api/verify/:batchId + /api/dashboard/stats
│   ├── tests/                  # node:test unit, Cardano, and API integration tests
│   └── .env.example
├── frontend/
│   ├── src/
│   │   ├── components/         # AuthModal, SupplyChainManager, ProductQrCard
│   │   ├── context/            # AuthContext, WalletContext (CIP-30 + Preprod verification)
│   │   ├── pages/              # VerifyProduct.jsx (public QR verification page)
│   │   ├── utils/              # api.js, cardano.js (pure-JS Bech32 address converter)
│   │   ├── ConnectWallet.jsx
│   │   ├── App.jsx
│   │   └── App.css
│   ├── public/_redirects       # SPA fallback for QR routes
│   ├── vercel.json             # Vercel SPA rewrite rules
│   └── .env.example
├── docs/
│   ├── database_schema.sql     # Complete TiDB schema
│   ├── architecture.md         # Architecture & Mermaid diagrams
│   ├── api.md                  # REST API reference
│   └── demo_script.md          # 2–4 minute hackathon demo guide
└── render.yaml                 # Backend deployment blueprint
```

---

## Installation & Local Setup

### 1. Prerequisites
- Node.js 20+ (tested on Node 24)
- A TiDB Cloud Starter database (`trusttrace`) and CA certificate (`backend/certs/tidb-ca.pem`)
- A Demeter Cardano Preprod Blockfrost API key
- **Eternl** browser extension switched to **Cardano Preprod** and funded with Preprod tADA from the [Cardano Testnet Faucet](https://docs.cardano.org/cardano-testnets/tools/faucet/)

### 2. Configure Backend
```bash
cd backend
npm install
cp .env.example .env
```
Fill in `backend/.env` with your TiDB credentials, `JWT_SECRET`, `CARDANO_BLOCKFROST_URL`, and `DEMETER_API_KEY`. Place your TiDB CA cert at `backend/certs/tidb-ca.pem` (or provide `DB_SSL_CA_BASE64`).

Start the backend (this automatically runs idempotent, non-destructive schema migrations):
```bash
npm start
```
> On first boot with an empty `users` table, migration seeds an initial admin account (`admin@trusttrace.io`). Set `DEMO_ADMIN_PASSWORD` in `backend/.env` before starting, or register a `PRODUCER` / `PROCESSOR` / `DISTRIBUTOR` / `RETAILER` account directly via the UI.

### 3. Configure Frontend
```bash
cd frontend
npm install
cp .env.example .env
npm run dev
```
Open `http://localhost:5173`.

---

## Running Tests

### Backend Unit, Cardano & API Integration Tests
```bash
cd backend
npm test
```

### Frontend Lint & Production Build
```bash
cd frontend
npm run lint
npm run build
```

---

## Deployment Notes

1. **Backend (Render / Railway / Node):**
   - Use `render.yaml` or deploy `backend/` with `npm start`.
   - Set `CORS_ORIGIN` to your deployed frontend URL (e.g., `https://trusttrace.vercel.app`).
   - Supply TiDB TLS CA via `DB_SSL_CA_BASE64` (base64-encoded `tidb-ca.pem`) or mount `certs/tidb-ca.pem`.
   - Never expose `DEMETER_API_KEY`, `DB_PASSWORD`, or `JWT_SECRET` in frontend variables.

2. **Frontend (Vercel / Netlify / Cloudflare Pages):**
   - Set `VITE_API_URL` to your deployed backend API URL (e.g., `https://trusttrace-api.onrender.com/api`).
   - `frontend/vercel.json` and `frontend/public/_redirects` ensure scanned QR URLs (`/verify/CT-001`) route cleanly in production without 404 errors.

---

## Documentation
- [System Architecture & Diagrams](docs/architecture.md)
- [Database Schema](docs/database_schema.sql)
- [REST API Documentation](docs/api.md)
- [2–4 Minute Demo Script](docs/demo_script.md)

---

## Known Limitations & Future Improvements
- **Legacy Records:** Pre-existing `CT-001` rows created before the `v2` schema upgrade are preserved as `v1-legacy` (without stored original millisecond timestamps); all new events use deterministic `v2` canonical hashing with `previous_hash` chaining.
- **Live Browser Signing:** Submitting real Cardano Preprod transactions requires an interactive Eternl browser extension funded with Preprod tADA.
- **Future Enhancements:** CIP-68 / NFT batch twin minting, automated webhook/worker confirmation polling, multi-signature enterprise custody approvals, and role-specific stage enforcement.
