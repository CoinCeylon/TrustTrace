const { pool } = require("../config/db");
const { computeCanonicalEventHash } = require("../utils/hashing");

// Get all products with real event counts and prioritized per-event blockchain summary
exports.getAllProducts = async (req, res) => {
    try {
        const [products] = await pool.query(`
            SELECT p.*, u.name AS created_by_name
            FROM products p
            LEFT JOIN users u ON p.created_by = u.id
            ORDER BY p.created_at DESC, p.id DESC
        `);

        const [eventRows] = await pool.query(`
            SELECT id, product_id, event_type
            FROM product_events
            ORDER BY created_at ASC, id ASC
        `);

        const [bcRows] = await pool.query(`
            SELECT event_id, status, transaction_hash
            FROM blockchain_records
            ORDER BY CASE WHEN status = 'CONFIRMED' THEN 0 WHEN status = 'PENDING' THEN 1 ELSE 2 END, id DESC
        `);

        const latestBcByEvent = new Map();
        for (const row of bcRows) {
            if (!latestBcByEvent.has(row.event_id)) {
                latestBcByEvent.set(
                    row.event_id,
                    row.status === "CONFIRMED" && !row.transaction_hash
                        ? "FAILED"
                        : row.status
                );
            }
        }

        const summaryByProduct = new Map();
        for (const ev of eventRows) {
            let entry = summaryByProduct.get(ev.product_id);
            if (!entry) {
                entry = {
                    event_count: 0,
                    latest_stage: null,
                    confirmed_anchors: 0,
                    pending_anchors: 0,
                    failed_anchors: 0
                };
                summaryByProduct.set(ev.product_id, entry);
            }
            entry.event_count += 1;
            entry.latest_stage = ev.event_type;

            const bcStatus = latestBcByEvent.get(ev.id);
            if (bcStatus === "CONFIRMED") {
                entry.confirmed_anchors += 1;
            } else if (bcStatus === "PENDING") {
                entry.pending_anchors += 1;
            } else if (bcStatus === "FAILED") {
                entry.failed_anchors += 1;
            }
        }

        const enriched = products.map((p) => {
            const agg = summaryByProduct.get(p.id) || {
                event_count: 0,
                latest_stage: null,
                confirmed_anchors: 0,
                pending_anchors: 0,
                failed_anchors: 0
            };

            let blockchainStatus = "Not Yet Anchored";

            if (agg.failed_anchors > 0) {
                blockchainStatus = "Verification Failed";
            } else if (agg.pending_anchors > 0) {
                blockchainStatus = "Pending";
            } else if (
                agg.event_count > 0 &&
                agg.confirmed_anchors === agg.event_count
            ) {
                blockchainStatus = "Verified";
            } else if (agg.confirmed_anchors > 0) {
                blockchainStatus = "Partially Verified";
            }

            return {
                ...p,
                event_count: agg.event_count,
                confirmed_anchors: agg.confirmed_anchors,
                pending_anchors: agg.pending_anchors,
                failed_anchors: agg.failed_anchors,
                latest_stage: agg.latest_stage || "REGISTERED",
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
        const organizationContext = req.organizationContext;
        if (
            !organizationContext ||
            !organizationContext.hasOrganization ||
            !organizationContext.hasActiveOrganization ||
            !organizationContext.hasActiveMembership ||
            !Number.isInteger(organizationContext.organizationId) ||
            organizationContext.organizationId <= 0
        ) {
            return res.status(403).json({
                success: false,
                message: "Active organization membership is required."
            });
        }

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
        const organizationId = organizationContext.organizationId;

        const [result] = await connection.query(
            `INSERT INTO products
             (batch_id, product_name, origin, description, quantity, unit, created_by,
              organization_id, current_custody_org_id)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                cleanBatchId,
                cleanName.slice(0, 150),
                cleanOrigin.slice(0, 150),
                description ? String(description).trim() : null,
                parsedQty,
                unit ? String(unit).trim().slice(0, 30) : null,
                req.user?.id || null,
                organizationId,
                organizationId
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
