# TrustTrace Frontend

React + Vite web client for **TrustTrace**, providing the supply-chain operations dashboard, Eternl (CIP-30) Cardano Preprod wallet connector, QR code exporter, and public product provenance verification pages (`/verify/:batchId`).

## Prerequisites

- **Node.js 20+**
- Running TrustTrace backend API (local `http://localhost:5000/api` or deployed Render URL)
- **Eternl** browser extension configured for **Cardano Preprod** (required only for signing blockchain anchor transactions; public QR verification requires no wallet or login)

## Installation

```bash
cd frontend
npm install
```

## Backend API & Environment Configuration

Copy the environment template:

```bash
cp .env.example .env
```

Variables in `frontend/.env.example`:

- `VITE_API_URL` — Base URL of the TrustTrace backend REST API (default local: `http://localhost:5000/api`). For deployed environments, point this to your live HTTPS backend URL (e.g., `https://trusttrace-api.onrender.com/api`).
- `VITE_CARDANO_NETWORK` — Expected network label (`Preprod`).
- `VITE_CARDANO_EXPLORER_URL` — Base explorer URL (`https://preprod.cardanoscan.io`).

> **Security Note:** Never place backend secrets (`DEMETER_API_KEY`, `DB_PASSWORD`, `JWT_SECRET`) in `VITE_*` environment variables, as Vite embeds `VITE_*` values into public client bundles.

## Development

```bash
npm run dev
```

Starts the Vite development server (default `http://localhost:5173`).

## Linting & Production Build

Run Oxlint:

```bash
npm run lint
```

Build optimized static assets (`dist/`):

```bash
npm run build
```

Preview the production bundle locally:

```bash
npm run preview
```

## Public QR Routing Deployment Notes

Customer-facing QR verification links resolve to `/verify/:batchId` (for example `/verify/CT-001`). Both [vercel.json](vercel.json) and [public/_redirects](public/_redirects) are preconfigured so static hosting platforms rewrite client routes cleanly to `index.html`.
