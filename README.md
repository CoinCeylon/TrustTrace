# TrustTrace — Blockchain-Powered Product Provenance & Verification

**Team:** Rovexa · **Competition:** UniHack 2026 (*Blockchain for Real-World Adoption — Business & Digital Services*) · **Blockchain:** Cardano Preprod Testnet · **License:** Apache-2.0

---

## 1. Project Overview

TrustTrace is a full-stack supply-chain provenance and cryptographic integrity verification platform built on **Cardano Preprod**. It enables authorized supply-chain participants to register product batches, record hash-chained supply-chain milestones in **TiDB Cloud**, anchor event commitments onto Cardano transaction metadata (label `4820`) via **Eternl (CIP-30)** and **Lucid Evolution (`0.8.9`)**, and give customers instant QR-based verification of recorded batch histories without requiring a login.

Demonstration batches included in the prototype include **Ceylon Cinnamon** (`CT-001`, Matale, Sri Lanka) and **Organic Tea** (`TE-004`, Nuwara Eliya, Sri Lanka).

---

## 2. Problem Statement

Export-oriented agricultural and manufactured goods frequently rely on fragmented paper trails, PDF certificates, and siloed internal databases:
- Buyers, importers, and end consumers cannot independently verify whether a product's journey history was edited, reordered, or backdated after the fact.
- Centralized logs can be modified silently without leaving cryptographic evidence.
- Small and medium exporters lack lightweight, verifiable provenance tooling that works with standard QR codes on product packaging.

---

## 3. Solution

TrustTrace combines a conventional relational store (**TiDB Cloud**) with a sequential **SHA-256 hash chain** and **Cardano Preprod** on-chain commitments:
1. **Product Registration:** Authorized producers register product batches (`CT-001`, origin, quantity, unit, description) and generate downloadable batch QR codes pointing to public `/verify/:batchId` URLs.
2. **Hash-Chained Milestones (`v2`):** Every milestone (`PRODUCT_CREATED`, `PRODUCT_PROCESSED`, `PRODUCT_SHIPPED`, `PRODUCT_RECEIVED`, `PRODUCT_INSPECTED`) computes a canonical SHA-256 `event_hash` linked to the preceding event's `previous_hash`.
3. **Non-Custodial Cardano Anchoring:** The backend prepares an unsigned Cardano Preprod transaction with metadata label `4820`; the user signs directly in their **Eternl** browser wallet via CIP-30; the backend assembles, submits, monitors confirmations, and provides clickable Cardanoscan Preprod explorer links.
4. **Public QR Verification:** Customers scan the batch QR code to inspect the timeline, recomputed SHA-256 integrity checks, hash-chain continuity, and live on-chain metadata verification status (`Verified`, `Pending`, `Verification Failed`, `Not Yet Anchored`).

---

## 4. Who TrustTrace Is For

- **Agricultural producers and exporters:** Spice, tea, and specialty crop exporters (such as Ceylon Cinnamon and tea growers) who need verifiable batch histories for international buyers.
- **Cooperatives:** Producer collectives aggregating harvests from multiple farms while preserving shared origin and handling accountability.
- **Processors and manufacturers:** Cleaning, grading, milling, and packaging facilities recording intermediate processing and quality-assurance milestones.
- **Logistics and distribution companies:** Freight forwarders, export hubs, and cold-chain carriers recording dispatch and transit custody events.
- **Importers, retailers, and consumers:** Downstream buyers verifying shipment integrity before accepting inventory, and retail customers scanning packaging QR codes for transparent batch provenance.

---

## 5. Key Features

**Currently Implemented Features:**
- **Dashboard & Live Metrics:** Real-time product counts, supply-chain event counts, verified batch counts, pending Cardano transactions, and recent activity from TiDB.
- **Role-Based Authentication:** JWT + `bcryptjs` authentication supporting `ADMIN`, `PRODUCER`, `PROCESSOR`, `DISTRIBUTOR`, and `RETAILER` roles with protected write endpoints.
- **Eternl CIP-30 Wallet Integration:** Automatic installation detection, Bech32 `addr_test1...` formatting, live Preprod tADA balance display, Mainnet rejection, and Demeter UTxO verification to distinguish Cardano Preprod from Preview.
- **Canonical SHA-256 & Hash-Chaining:** Deterministic `v2` canonical hashing with `previous_hash` chaining and honest read-only classification for `v1-legacy` rows.
- **Real Cardano Preprod Anchoring & Verification:** Server-side unsigned Tx preparation via Lucid Evolution, non-custodial CIP-30 signing, submission, confirmation tracking, and independent metadata label `4820` verification.
- **QR Code Generation & Public Verification Passport:** Per-batch downloadable PNG QR codes resolving to public `/verify/:batchId` pages (`vercel.json` / `_redirects` SPA routing ready).

---

## 6. Technology Stack

- **Frontend:** React 19, Vite 8, React Router DOM 7, Axios, Lucide React, `qrcode.react`, `@lucid-evolution/lucid` (`0.8.9`)
- **Backend:** Node.js (tested on Node 24), Express 5, `mysql2`, `jsonwebtoken`, `bcryptjs`, `dotenv`, `@lucid-evolution/lucid` (`0.8.9`), `@emurgo/cardano-serialization-lib-nodejs`
- **Database:** TiDB Cloud Starter (MySQL-compatible with TLS 1.2)
- **Blockchain & Explorer:** Cardano Preprod Testnet, Eternl Browser Wallet (CIP-30), Demeter Cardano Blockfrost Provider, Cardanoscan Preprod Explorer

---

## 7. System Architecture

See [docs/architecture.md](docs/architecture.md) for sequence and component Mermaid diagrams, [docs/api.md](docs/api.md) for REST endpoint details, and [docs/database_schema.sql](docs/database_schema.sql) for table definitions.

### Project Directory Structure

```text
TrustTrace/
├── .gitignore
├── LICENSE                                  # Apache License 2.0 (Copyright 2026 Team Rovexa)
├── README.md
├── render.yaml                              # Backend deployment configuration
├── backend/
│   ├── .env.example
│   ├── .gitignore
│   ├── package.json
│   ├── test-cardano.js                      # Demeter Preprod connectivity check
│   ├── test-lucid.js                        # Lucid Evolution protocol parameter check
│   ├── scripts/
│   │   ├── backup-db.js                     # Read-only consistent-snapshot backup & checksum verifier
│   │   └── restore-isolated.js              # Isolated local MySQL restore verification runner
│   ├── src/
│   │   ├── server.js                        # Express app, /api/verify/:batchId, /api/dashboard/stats
│   │   ├── config/
│   │   │   ├── db.js                        # TiDB Cloud TLS connection pool
│   │   │   ├── migrate.js                   # Non-destructive startup schema & admin seeding
│   │   │   └── migratePhase3.js             # Prepared Phase 3 enterprise schema migration module
│   │   ├── controllers/
│   │   │   ├── authController.js
│   │   │   ├── blockchainController.js
│   │   │   ├── eventController.js
│   │   │   └── productController.js
│   │   ├── middleware/
│   │   │   ├── auth.js                      # JWT verification & role guards
│   │   │   └── security.js                  # CORS, rate limits, safe error handler
│   │   ├── routes/
│   │   │   ├── authRoutes.js
│   │   │   ├── blockchainRoutes.js
│   │   │   ├── eventRoutes.js
│   │   │   └── productRoutes.js
│   │   ├── services/
│   │   │   ├── cardanoService.js            # Lucid Evolution + Demeter Blockfrost integration
│   │   │   └── verificationService.js       # Hash-chain & on-chain metadata verifier
│   │   └── utils/
│   │       └── hashing.js                   # Canonical JSON & SHA-256 integrity helpers
│   └── tests/
│       ├── api.test.js
│       ├── cardano.test.js
│       ├── hashing.test.js
│       └── migration-utils.test.js
├── docs/
│   ├── api.md
│   ├── architecture.md
│   ├── database_schema.sql
│   ├── demo_script.md
│   └── migrations/
│       ├── 002_phase3_enterprise_provenance.sql
│       └── phase3_migration_review.md
└── frontend/
    ├── .env.example
    ├── .gitignore
    ├── .oxlintrc.json
    ├── README.md
    ├── index.html
    ├── package.json
    ├── vercel.json
    ├── vite.config.js
    ├── public/
    │   ├── _redirects
    │   ├── favicon.svg
    │   └── icons.svg
    └── src/
        ├── App.css
        ├── App.jsx
        ├── ConnectWallet.jsx
        ├── index.css
        ├── main.jsx
        ├── assets/
        ├── components/
        │   ├── AuthModal.jsx
        │   ├── IntegrityDonut.jsx
        │   ├── ProductQrCard.jsx
        │   └── SupplyChainManager.jsx
        ├── context/
        │   ├── AuthContext.jsx
        │   └── WalletContext.jsx
        ├── pages/
        │   └── VerifyProduct.jsx
        └── utils/
            ├── api.js
            └── cardano.js
```

---

## 8. Cardano Blockchain Integration

TrustTrace uses **Cardano Preprod** as an independent integrity verification layer without ever taking custody of user keys or exposing provider secrets:

1. **Strict Network Verification:** CIP-30 `networkId === 1` (Mainnet) is rejected immediately in both frontend and backend. Because CIP-30 `networkId === 0` covers both Preview and Preprod, `POST /api/blockchain/verify-network` queries Demeter's Preprod API to confirm the connected wallet's UTxO transaction hashes exist on **Cardano Preprod**.
2. **Backend Transaction Preparation (`POST /api/blockchain/prepare`):** Uses Lucid Evolution `0.8.9` and the connected wallet's Preprod UTxOs and change address to construct an unsigned transaction carrying metadata label **`4820`**:
   - Application identifier (`app: "TrustTrace"`), schema version (`v: 2`), `batch`, `type`, `hash` (SHA-256 event hash), `prev` (`previous_hash`), and `ts` (timestamp), each kept within Cardano's 64-byte metadata string limit.
3. **CIP-30 Browser Signing:** Only the unsigned transaction CBOR is returned to the frontend. **Eternl** signs locally via `walletApi.signTx(unsignedTxCbor, true)`. Recovery phrases and private keys never leave Eternl.
4. **Submission & Confirmation (`POST /api/blockchain/submit`, `GET /api/blockchain/tx/:txHash/status`):** Backend assembles the witness set with Lucid Evolution, submits to Cardano Preprod via Demeter, stores the real `txHash` in `blockchain_records` (`PENDING`), and checks block height, slot, and metadata until `CONFIRMED`.
5. **Independent Proof Verification (`GET /api/verify/:batchId`):** Recomputes canonical SHA-256 hashes, verifies `previous_hash` continuity across all `v2` events, fetches the actual on-chain metadata for confirmed transactions, and verifies that on-chain commitments match the database records.

> **Important Verification Scope:** Cardano anchoring provides **tamper-evident cryptographic evidence** that recorded supply-chain events existed at a given time and have not been altered since anchoring. Blockchain **does not** independently prove that physical goods are genuine or that the original off-chain human-entered claim was truthful.

---

## 9. Sustainability and Business Model

> **Prototype vs. Business Roadmap Note:** The monetization and commercial packaging models below are **proposed sustainability models** for post-hackathon commercialization and are **not** yet implemented as billing/subscription features in the current prototype.

- **B2B SaaS Subscription Plans:** Tiered monthly/annual plans for producers, cooperatives, processors, and exporters based on active supply-chain participants, batch volume, and verification throughput.
- **Enterprise API and ERP Integrations:** Paid REST API access and connectors for integrating TrustTrace event hashing and Cardano anchoring into existing warehouse, inventory, and export-management ERP workflows.
- **Batch-Based Traceability and Compliance Packages:** Per-batch provenance certification and QR passport packages tailored for agricultural exports, fair-trade audits, and customs/importer documentation.
- **Premium Analytics and Audit Reports:** Advanced supply-chain latency metrics, tamper-audit exports, and downloadable compliance reports for enterprise quality assurance and regulatory reviews.
- **Operational Cost Efficiency:** Storing full product payloads in TiDB Cloud while anchoring compact SHA-256 commitments in Cardano metadata (label `4820`) keeps per-anchor transaction fees low and predictable, with optional fee-sponsorship or pay-per-anchor billing for enterprise accounts.

---

## 10. Installation and Setup

Prerequisites
    Install the following software before running the application:
    Node.js and npm
    Git
    Visual Studio Code (recommended)
    Google Chrome or another supported browser
    A TiDB Cloud account
    Eternl Wallet browser extension

3. Clone the Repository

Open Command Prompt or a terminal and run:

git clone https://github.com/CoinCeylon/TrustTrace.git

Navigate into the project:

cd TrustTrace

4. Configure TiDB Cloud

TrustTrace uses TiDB Cloud as its database.

Step 1 – Open TiDB Cloud

Visit:

https://tidbcloud.com/

Sign in to your TiDB Cloud account.

Open the TiDB instance used by TrustTrace.

Select Connect.

Choose the appropriate public connection method.

Obtain the database hostname, port, username, and password.

Step 2 – Configure the backend environment

Navigate to the backend directory:

cd backend

Create a .env file if one does not already exist.

Configure the database settings using the values provided by TiDB Cloud:

DB_HOST=your_tidb_host
DB_PORT=4000
DB_USER=your_tidb_username
DB_PASSWORD=your_tidb_password
DB_NAME=trusttrace
DB_SSL_ENABLED=true

Important:

Replace the example values with your actual TiDB Cloud connection details.

Use the exact username provided by TiDB Cloud. Some instance types require a username containing an instance prefix.

Follow the TLS/SSL configuration required by your TiDB instance and the backend implementation.

Never upload your actual .env file or database credentials to GitHub.

5. Install and Run the Backend

Open backend folder and create .env fille with in backend folder. copy past the content in .envexample to your new .env . Then provide your TiDB username, password. 

Open a terminal in the backend directory:

cd backend

Install the dependencies:

npm install

Start the backend development server:

npm run dev

If the configuration is correct, the terminal should display messages similar to:

Connected to TiDB successfully!
Current database: trusttrace
TrustTrace API running on port 5000

The backend API runs on:

http://localhost:5000

Keep this terminal running while using the application.

6. Install and Run the Frontend

Open a second terminal window.

Navigate to the frontend directory:

cd TrustTrace/frontend

If you are already inside the project root, use:

cd frontend

Install the frontend dependencies:

npm install

Start the frontend development server:

npm run dev

Vite will display a local URL, usually:

http://localhost:5173

Open the displayed URL in your browser to access TrustTrace.

Keep both backend and frontend terminals running.

7. Install Eternl Wallet

TrustTrace uses the Eternl browser wallet through the CIP-30 interface to interact with Cardano Preprod.

Step 1 – Install the extension

Visit the official Eternl website:

https://eternl.io/

Follow the instructions to install the browser extension.

Pin the Eternl extension to your browser toolbar.

Create a new test wallet or restore an existing wallet.

Security reminder: Never share your recovery phrase, private keys, or wallet credentials. Use a test wallet for demonstrations.

Step 2 – Select Cardano Preprod

Open the Eternl browser extension.

Locate the network selection option.

Select Cardano Preprod.

Wait for the wallet to connect to the selected network.

Make sure you are using Preprod rather than Cardano Mainnet.

Step 3 – Connect Eternl to TrustTrace

Open the TrustTrace application in your browser.

Refresh the application after installing the wallet extension.

Navigate to the Eternl Wallet section.

Click Connect Eternl.

Approve the connection request displayed by Eternl.

Step 4 – Verify the connection

After connecting, check that the application displays the available wallet information.

Verify:

Wallet connection status.

Connected wallet address.

Selected network: Cardano Preprod.

The wallet is ready for the application's supported blockchain operations once the connection is successful.

8. Running the Complete Application

You need two separate terminal windows.

Terminal 1 – Backend

cd TrustTrace/backend
npm install
npm run dev

Terminal 2 – Frontend

cd TrustTrace/frontend
npm install
npm run dev

Then:

Open the frontend URL in your browser.

Log in using the appropriate application credentials.

Connect Eternl Wallet.

Confirm that the wallet is on Cardano Preprod.

Test the available product and supply-chain features.
## 11. Environment Configuration

Copy the example files and never commit `.env` files, `.pem` certificates, or secrets:

- **Backend ([backend/.env.example](backend/.env.example)):**
  - `PORT`, `CORS_ORIGIN`
  - `DB_HOST`, `DB_PORT`, `DB_USER`, `DB_PASSWORD`, `DB_NAME`, `DB_SSL_CA` (or `DB_SSL_CA_BASE64`)
  - `JWT_SECRET`, `JWT_EXPIRES_IN`
  - `CARDANO_NETWORK=Preprod`, `CARDANO_BLOCKFROST_URL`, `DEMETER_API_KEY`, `CARDANO_EXPLORER_BASE_URL`
  - `DEMO_ADMIN_PASSWORD` (required only when bootstrapping an empty `users` table)
- **Frontend ([frontend/.env.example](frontend/.env.example)):**
  - `VITE_API_URL` (public backend API URL, e.g. `http://localhost:5000/api`)
  - `VITE_CARDANO_NETWORK=Preprod`
  - `VITE_CARDANO_EXPLORER_URL=https://preprod.cardanoscan.io`

**Security Rule:** Never place `DEMETER_API_KEY`, `DB_PASSWORD`, `JWT_SECRET`, or wallet keys in `VITE_*` variables or frontend source code.

---

## 12. Testing

### Backend Automated Tests

```bash
cd backend
npm test
```

Individual offline suites (hashing, canonical product commitment normalization, and backup/restore/migration safety tests) can be run without connecting to live TiDB or Cardano:

```bash
node --test backend/tests/hashing.test.js backend/tests/migration-utils.test.js
```

> Note: `backend/tests/api.test.js` runs live API integration assertions against the configured database, and `backend/tests/cardano.test.js` uses Lucid Evolution's `Emulator` alongside Preprod checks.

### Frontend Lint & Production Build

```bash
cd frontend
npm run lint
npm run build
```

---

## 13. Limitations and Future Improvements

- **Legacy `v1-legacy` Records:** Pre-existing `CT-001` rows created prior to the `v2` upgrade lack original millisecond `event_timestamp` values and are labeled `v1-legacy` honestly rather than having hashes overwritten; all new events use `v2` canonical hashing and `previous_hash` chaining.
- **Interactive Browser Signing:** Live Preprod anchoring requires an interactive user signature via the Eternl browser extension funded with Preprod tADA.
- **Enterprise Roadmap (Prepared / Planned):** Multi-organization tenancy, explicit custody-transfer acceptance workflows, automated audit logs, and Midnight privacy extensions are documented in `docs/migrations/` (`002_phase3_enterprise_provenance.sql`) as future phases and are not yet enabled in the live schema.

---

## 14. Demo Video

the demo video is in 
    TrustTrace/
    └── docs/
        ├── demo_script.md
        └── trusttrace-demo.mp4
        
- **Demo Video Link:** *https://github.com/CoinCeylon/TrustTrace/blob/main/docs/trusttrace-demo.mp4*


---

## 15. License

Licensed under the **Apache License, Version 2.0**. See [LICENSE](LICENSE) for full terms.
