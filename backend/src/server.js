require("dotenv").config();
const express = require("express");
const cors = require("cors");

const { pool, testConnection } = require("./config/db");
const { runMigrations } = require("./config/migrate");
const productRoutes = require("./routes/productRoutes");
const eventRoutes = require("./routes/eventRoutes");
const authRoutes = require("./routes/authRoutes");
const blockchainRoutes = require("./routes/blockchainRoutes");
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
        const [trackedBatchRows] = await pool.query(
            "SELECT COUNT(DISTINCT product_id) AS trackedBatches FROM product_events"
        );
        const [eventRows] = await pool.query(
            "SELECT COUNT(*) AS totalEvents FROM product_events"
        );
        const [verifiedBatchRows] = await pool.query(`
            SELECT COUNT(DISTINCT pe.product_id) AS verifiedBatches
            FROM product_events pe
            INNER JOIN blockchain_records br ON br.event_id = pe.id
            WHERE br.status = 'CONFIRMED'
              AND pe.product_id NOT IN (
                  SELECT DISTINCT pe2.product_id
                  FROM product_events pe2
                  INNER JOIN blockchain_records br2 ON br2.event_id = pe2.id
                  WHERE br2.status = 'FAILED'
              )
        `);
        const [pendingTxRows] = await pool.query(
            "SELECT COUNT(*) AS pendingTransactions FROM blockchain_records WHERE status = 'PENDING'"
        );
        const [confirmedTxRows] = await pool.query(
            "SELECT COUNT(*) AS confirmedTransactions FROM blockchain_records WHERE status = 'CONFIRMED'"
        );

        // Per-event blockchain status counts for the integrity donut chart
        const [allEventIds] = await pool.query("SELECT id FROM product_events");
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

        for (const ev of allEventIds) {
            const bc = latestBcByEvent.get(ev.id);
            if (!bc || !bc.transaction_hash) {
                unanchoredEvents++;
            } else if (bc.status === "CONFIRMED") {
                confirmedEvents++;
            } else if (bc.status === "PENDING") {
                pendingEvents++;
            } else {
                failedEvents++;
            }
        }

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

        const totalEvents = Number(eventRows[0].totalEvents);
        const anchoredPercentage = totalEvents > 0
            ? Math.round((confirmedEvents / totalEvents) * 100)
            : 0;

        return res.json({
            success: true,
            stats: {
                totalProducts: Number(productRows[0].totalProducts),
                trackedBatches: Number(trackedBatchRows[0].trackedBatches),
                totalEvents,
                verifiedBatches: Number(verifiedBatchRows[0].verifiedBatches),
                pendingTransactions: Number(pendingTxRows[0].pendingTransactions),
                confirmedTransactions: Number(confirmedTxRows[0].confirmedTransactions),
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
