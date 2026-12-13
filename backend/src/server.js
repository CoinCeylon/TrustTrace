const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, "../.env") });
const express = require("express");
const cors = require("cors");

const { pool, testConnection } = require("./config/db");
const { runMigrations } = require("./config/migrate");
const productRoutes = require("./routes/productRoutes");
const eventRoutes = require("./routes/eventRoutes");
const authRoutes = require("./routes/authRoutes");
const blockchainRoutes = require("./routes/blockchainRoutes");
const organizationRoutes = require("./routes/organizationRoutes");
const custodyTransferRoutes = require("./routes/custodyTransferRoutes");
const { verifyProductProvenance, syncPendingBlockchainRecord } = require("./services/verificationService");
const { getTxExplorerUrl } = require("./services/cardanoService");
const {
    securityHeaders,
    createRateLimiter,
    malformedJsonHandler,
    safeErrorHandler
} = require("./middleware/security");

const app = express();
app.disable("x-powered-by");
if (process.env.NODE_ENV === "production" || process.env.TRUST_PROXY === "true") {
    app.set("trust proxy", 1);
}
app.use(securityHeaders);

// Configure CORS from CORS_ORIGIN env var (supports comma-separated URLs)
const allowedOrigins = (process.env.CORS_ORIGIN || "http://localhost:5173")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);

app.use(
    cors({
        origin(origin, callback) {
            if (!origin) return callback(null, true);
            if (allowedOrigins.includes("*") || allowedOrigins.includes(origin)) {
                return callback(null, true);
            }
            return callback(new Error(`Origin ${origin} not allowed by CORS`));
        },
        credentials: true
    })
);

app.use(express.json({ limit: "1mb" }));
app.use(malformedJsonHandler);

const authLimiter = createRateLimiter({
    windowMs: 15 * 60 * 1000,
    max: 40,
    message: "Too many authentication attempts. Please try again later."
});
const apiLimiter = createRateLimiter({
    windowMs: 60 * 1000,
    max: 150,
    message: "Too many API requests. Please slow down."
});

app.use("/api", apiLimiter);
app.use("/api/auth", authLimiter, authRoutes);
app.use("/api/products", productRoutes);
app.use("/api/products", eventRoutes);
app.use("/api/blockchain", blockchainRoutes);
app.use("/api/organizations", organizationRoutes);
app.use("/api/custody-transfers", custodyTransferRoutes);

app.get("/", (req, res) => {
    res.json({
        message: "Welcome to TrustTrace API!",
        status: "Backend is running successfully",
        network: process.env.CARDANO_NETWORK || "Preprod"
    });
});

app.get("/api/health", async (req, res) => {
    try {
        await pool.query("SELECT 1");
        res.json({
            success: true,
            message: "TrustTrace backend is healthy",
            database: "connected",
            network: process.env.CARDANO_NETWORK || "Preprod"
        });
    } catch (error) {
        res.status(503).json({
            success: false,
            message: "Database health check failed"
        });
    }
});

// Public verification endpoint (full cryptographic + Cardano Preprod verification)
app.get("/api/verify/:batchId", async (req, res) => {
    try {
        const { batchId } = req.params;
        const result = await verifyProductProvenance(batchId, { checkOnChain: true });

        if (!result) {
            return res.status(404).json({
                success: false,
                message: "Product batch not found"
            });
        }

        return res.json({
            success: true,
            ...result
        });
    } catch (error) {
        console.error("Verification error:", error);
        return res.status(500).json({
            success: false,
            message: "Unable to verify product provenance."
        });
    }
});

// Real-time dashboard statistics & recent supply-chain activity from TiDB
app.get("/api/dashboard/stats", async (req, res) => {
    try {
        // Refresh any pending blockchain transactions opportunistically
        const [pendingRows] = await pool.query(
            "SELECT * FROM blockchain_records WHERE status = 'PENDING' ORDER BY id DESC LIMIT 10"
        );
        for (const pending of pendingRows) {
            await syncPendingBlockchainRecord(pending);
        }

        const [productRows] = await pool.query(
            "SELECT COUNT(*) AS totalProducts FROM products"
        );

        // Per-event prioritized blockchain status counts for KPIs & integrity donut chart
        const [allEventRows] = await pool.query("SELECT id, product_id FROM product_events");
        const [allBcRows] = await pool.query(
            `SELECT event_id, status, transaction_hash, block_height
             FROM blockchain_records
             ORDER BY CASE WHEN status = 'CONFIRMED' THEN 0 WHEN status = 'PENDING' THEN 1 ELSE 2 END, id DESC`
        );

        const latestBcByEvent = new Map();
        for (const row of allBcRows) {
            if (!latestBcByEvent.has(row.event_id)) {
                latestBcByEvent.set(row.event_id, row);
            }
        }

        let confirmedEvents = 0;
        let pendingEvents = 0;
        let failedEvents = 0;
        let unanchoredEvents = 0;
        const batchAgg = new Map();

        for (const ev of allEventRows) {
            let b = batchAgg.get(ev.product_id);
            if (!b) {
                b = {
                    totalEvents: 0,
                    confirmed: 0,
                    pending: 0,
                    failed: 0,
                    unanchored: 0
                };
                batchAgg.set(ev.product_id, b);
            }
            b.totalEvents++;

            const bc = latestBcByEvent.get(ev.id);

            if (!bc) {
                unanchoredEvents++;
                b.unanchored++;
            } else if (bc.status === "CONFIRMED" && bc.transaction_hash) {
                confirmedEvents++;
                b.confirmed++;
            } else if (bc.status === "PENDING") {
                pendingEvents++;
                b.pending++;
            } else {
                failedEvents++;
                b.failed++;
            }
        }

        const trackedBatches = batchAgg.size;
        let verifiedBatches = 0;
        for (const b of batchAgg.values()) {
            if (
                b.totalEvents > 0 &&
                b.confirmed === b.totalEvents &&
                b.pending === 0 &&
                b.failed === 0 &&
                b.unanchored === 0
            ) {
                verifiedBatches++;
            }
        }

               // Count unique Cardano transactions with transaction hashes.
        const confirmedTxHashes = new Set();
        const pendingTxHashes = new Set();

        for (const row of allBcRows) {
            if (!row.transaction_hash) continue;

            if (row.status === "CONFIRMED") {
                confirmedTxHashes.add(row.transaction_hash);
            } else if (row.status === "PENDING") {
                if (!confirmedTxHashes.has(row.transaction_hash)) {
                    pendingTxHashes.add(row.transaction_hash);
                }
            }
        }

        const confirmedTransactions = confirmedTxHashes.size;
        const pendingTransactions = pendingTxHashes.size;

        const [recentEventRows] = await pool.query(`
            SELECT
                pe.id,
                pe.event_type,
                pe.location,
                pe.organization,
                pe.notes,
                pe.event_hash,
                pe.hash_version,
                pe.created_at,
                p.batch_id,
                p.product_name
            FROM product_events pe
            INNER JOIN products p ON pe.product_id = p.id
            ORDER BY pe.created_at DESC, pe.id DESC
            LIMIT 8
        `);

        const recentActivity = recentEventRows.map((row) => {
            const bc = latestBcByEvent.get(row.id) || null;
            return {
                ...row,
                transaction_hash: bc?.transaction_hash || null,
                blockchain_status: bc?.status || null,
                block_height: bc?.block_height || null,
                explorer_url: getTxExplorerUrl(bc?.transaction_hash)
            };
        });

        const totalEvents = allEventRows.length;
        const anchoredPercentage = totalEvents > 0
            ? Math.round((confirmedEvents / totalEvents) * 100)
            : 0;

        return res.json({
            success: true,
            stats: {
                totalProducts: Number(productRows[0].totalProducts),
                trackedBatches,
                totalEvents,
                verifiedBatches,
                pendingTransactions,
                confirmedTransactions,
                confirmedEvents,
                pendingEvents,
                failedEvents,
                unanchoredEvents,
                anchoredPercentage
            },
            recentActivity
        });
    } catch (error) {
        console.error("Dashboard statistics error:", error);
        return res.status(500).json({
            success: false,
            message: "Unable to retrieve dashboard statistics."
        });
    }
});

app.use(safeErrorHandler);

const PORT = process.env.PORT || 5000;

async function startServer() {
    try {
        await testConnection();
        await runMigrations();

        app.listen(PORT, () => {
            console.log(`TrustTrace API running on port ${PORT}`);
        });
    } catch (error) {
        console.error("Unable to start TrustTrace API:", error.message);
        process.exit(1);
    }
}

if (require.main === module) {
    startServer();
}

module.exports = { app, startServer };
