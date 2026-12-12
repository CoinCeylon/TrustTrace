const { pool } = require("../config/db");
const { computeCanonicalEventHash } = require("../utils/hashing");

// Get all products with real event counts and blockchain summary
exports.getAllProducts = async (req, res) => {
    try {
        const [products] = await pool.query(`
            SELECT
                p.*,
                u.name AS created_by_name,
                COALESCE(ev.event_count, 0) AS event_count,
                ev.latest_stage,
                COALESCE(bc.confirmed_count, 0) AS confirmed_anchors,
                COALESCE(bc.pending_count, 0) AS pending_anchors,
                COALESCE(bc.failed_count, 0) AS failed_anchors
            FROM products p
            LEFT JOIN users u ON p.created_by = u.id
            LEFT JOIN (
                SELECT
                    pe1.product_id,
                    COUNT(*) AS event_count,
                    (
                        SELECT pe2.event_type
                        FROM product_events pe2
                        WHERE pe2.product_id = pe1.product_id
                        ORDER BY pe2.created_at DESC, pe2.id DESC
                        LIMIT 1
                    ) AS latest_stage
                FROM product_events pe1
                GROUP BY pe1.product_id
            ) ev ON ev.product_id = p.id
            LEFT JOIN (
                SELECT
                    pe.product_id,
                    SUM(CASE WHEN br.status = 'CONFIRMED' THEN 1 ELSE 0 END) AS confirmed_count,
                    SUM(CASE WHEN br.status = 'PENDING' THEN 1 ELSE 0 END) AS pending_count,
                    SUM(CASE WHEN br.status = 'FAILED' THEN 1 ELSE 0 END) AS failed_count
                FROM product_events pe
                INNER JOIN blockchain_records br ON br.event_id = pe.id
                GROUP BY pe.product_id
            ) bc ON bc.product_id = p.id
            ORDER BY p.created_at DESC, p.id DESC
        `);

        const enriched = products.map((p) => {
            const confirmed = Number(p.confirmed_anchors || 0);
            const pending = Number(p.pending_anchors || 0);
            const failed = Number(p.failed_anchors || 0);

            let blockchainStatus = "Not Yet Anchored";
            if (failed > 0) {
                blockchainStatus = "Verification Failed";
            } else if (pending > 0) {
                blockchainStatus = "Pending";
            } else if (confirmed > 0) {
                blockchainStatus = "Verified";
            }

            return {
                ...p,
                event_count: Number(p.event_count || 0),
                confirmed_anchors: confirmed,
                pending_anchors: pending,
                failed_anchors: failed,
                latest_stage: p.latest_stage || "REGISTERED",
                blockchain_status: blockchainStatus
            };
        });

        return res.json({
            success: true,
            count: enriched.length,
            products: enriched
        });
    } catch (error) {
        console.error("Get all products error:", error);
        return res.status(500).json({
            success: false,
            message: "Failed to retrieve products"
        });
    }
};

// Register a new product (protected: ADMIN, PRODUCER)
exports.createProduct = async (req, res) => {
    const connection = await pool.getConnection();
    try {
        const {
            batch_id,
            product_name,
            origin,
            description,
            quantity,
            unit,
            create_initial_event
        } = req.body;

        const cleanBatchId = String(batch_id || "").trim();
        const cleanName = String(product_name || "").trim();
        const cleanOrigin = String(origin || "").trim();

        if (!cleanBatchId || !cleanName || !cleanOrigin) {
            return res.status(400).json({
                success: false,
                message: "Batch ID, product name and origin are required"
            });
        }

        if (!/^[A-Za-z0-9_-]{2,50}$/.test(cleanBatchId)) {
            return res.status(400).json({
                success: false,
                message: "Batch ID must be 2-50 characters and contain only letters, numbers, hyphens, or underscores."
            });
        }

        const parsedQty = quantity !== undefined && quantity !== null && quantity !== ""
            ? Number(quantity)
            : null;
        if (parsedQty !== null && (!Number.isFinite(parsedQty) || parsedQty < 0)) {
            return res.status(400).json({
                success: false,
                message: "Quantity must be a non-negative number."
            });
        }

        await connection.beginTransaction();

        const [result] = await connection.query(
            `INSERT INTO products
             (batch_id, product_name, origin, description, quantity, unit, created_by)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [
                cleanBatchId,
                cleanName.slice(0, 150),
                cleanOrigin.slice(0, 150),
                description ? String(description).trim() : null,
                parsedQty,
                unit ? String(unit).trim().slice(0, 30) : null,
                req.user?.id || null
            ]
        );

        let initialEvent = null;
        if (create_initial_event) {
            const eventTimestamp = new Date().toISOString();
            const org = req.user?.organization || "Registered Producer";
            const notes = `Batch ${cleanBatchId} (${cleanName}) registered at ${cleanOrigin}`;
            const { hash } = computeCanonicalEventHash({
                batchId: cleanBatchId,
                eventType: "PRODUCT_CREATED",
                location: cleanOrigin,
                organization: org,
                notes,
                eventTimestamp,
                previousHash: "GENESIS"
            });

            const [evtResult] = await connection.query(
                `INSERT INTO product_events
                 (product_id, event_type, location, organization, notes, event_timestamp, previous_hash, event_hash, hash_version, created_by)
                 VALUES (?, 'PRODUCT_CREATED', ?, ?, ?, ?, 'GENESIS', ?, 'v2', ?)`,
                [
                    result.insertId,
                    cleanOrigin.slice(0, 200),
                    org.slice(0, 150),
                    notes,
                    eventTimestamp,
                    hash,
                    req.user?.id || null
                ]
            );
            initialEvent = {
                id: evtResult.insertId,
                event_type: "PRODUCT_CREATED",
                event_hash: hash
            };
        }

        await connection.commit();

        return res.status(201).json({
            success: true,
            message: "Product registered successfully",
            productId: result.insertId,
            batch_id: cleanBatchId,
            initialEvent
        });
    } catch (error) {
        await connection.rollback().catch(() => {});
        console.error("Create product error:", error);

        if (error.code === "ER_DUP_ENTRY") {
            return res.status(409).json({
                success: false,
                message: "A product with this batch ID already exists"
            });
        }

        return res.status(500).json({
            success: false,
            message: "Failed to register product"
        });
    } finally {
        connection.release();
    }
};

// Get a product by batch ID
exports.getProductByBatchId = async (req, res) => {
    try {
        const { batchId } = req.params;

        const [products] = await pool.query(
            `SELECT p.*, u.name AS created_by_name, u.organization AS created_by_org
             FROM products p
             LEFT JOIN users u ON p.created_by = u.id
             WHERE p.batch_id = ?
             LIMIT 1`,
            [batchId]
        );

        if (products.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Product not found"
            });
        }

        return res.json({
            success: true,
            product: products[0]
        });
    } catch (error) {
        console.error("Get product by batchId error:", error);
        return res.status(500).json({
            success: false,
            message: "Failed to retrieve product"
        });
    }
};
