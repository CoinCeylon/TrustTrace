const { pool } = require("../config/db");
const {
    ALLOWED_EVENT_TYPES,
    computeCanonicalEventHash
} = require("../utils/hashing");
const { getTxExplorerUrl } = require("../services/cardanoService");
const { syncPendingBlockchainRecord } = require("../services/verificationService");
const { canAccessOrganization } = require("../middleware/organization");

const ROLE_ALLOWED_EVENT_TYPES = {
    ADMIN: ALLOWED_EVENT_TYPES,
    PRODUCER: ["PRODUCT_CREATED", "PRODUCT_INSPECTED"],
    PROCESSOR: ["PRODUCT_PROCESSED", "PRODUCT_INSPECTED"],
    DISTRIBUTOR: ["PRODUCT_SHIPPED", "PRODUCT_INSPECTED"],
    RETAILER: ["PRODUCT_RECEIVED", "PRODUCT_INSPECTED"]
};

// Add a supply-chain event with transactional FOR UPDATE locking and canonical SHA-256 hash chaining
exports.addProductEvent = async (req, res) => {
    const connection = await pool.getConnection();
    try {
        const { batchId } = req.params;
        const {
            event_type,
            location,
            organization,
            notes
        } = req.body;

        const cleanType = String(event_type || "").trim().toUpperCase();
        const cleanLocation = String(location || "").trim();
        const requestedOrg = organization !== undefined && organization !== null? String(organization).trim(): "";
        const organizationContext = req.organizationContext;
        const isPlatformAdmin = Boolean(organizationContext?.isPlatformAdmin);
        const authOrg = String(organizationContext?.organizationName || "").trim();
        const userRole = req.user?.role || "";

        if (!organizationContext || (!isPlatformAdmin && !organizationContext.canUseOrganizationContext)) {
            return res.status(403).json({
                success: false,
                message: "Active organization membership is required."
            });
        }

        if (
            !isPlatformAdmin &&
            requestedOrg &&
            requestedOrg.toLowerCase() !== authOrg.toLowerCase()
        ) {
            return res.status(403).json({
                success: false,
                message: `Organization mismatch: authenticated account belongs to "${authOrg}".`
            });
        }

        const cleanOrg = isPlatformAdmin
            ? (requestedOrg || authOrg)
            : authOrg;

        const cleanNotes = notes ? String(notes).trim() : null;

        if (!cleanType || !cleanLocation || !cleanOrg) {
            return res.status(400).json({
                success: false,
                message: "Event type, location and organization are required"
            });
        }

        if (!ALLOWED_EVENT_TYPES.includes(cleanType)) {
            return res.status(400).json({
                success: false,
                message: `Invalid event type. Allowed types: ${ALLOWED_EVENT_TYPES.join(", ")}`
            });
        }
        const allowedForRole = ROLE_ALLOWED_EVENT_TYPES[userRole] || [];
        if (!allowedForRole.includes(cleanType)) {
            return res.status(403).json({
                success: false,
                message: `Role ${userRole || "UNKNOWN"} is not authorized to record ${cleanType}. Allowed stages: ${allowedForRole.join(", ") || "none"}.`
            });
        }

        await connection.beginTransaction();

        // Lock product row to serialize concurrent event insertions on the same batch hash chain
        const [products] = await connection.query(
            `SELECT id, batch_id,
                    COALESCE(current_custody_org_id, organization_id) AS effective_custody_org_id
             FROM products
             WHERE batch_id = ?
             LIMIT 1
             FOR UPDATE`,
            [batchId]
        );

        if (products.length === 0) {
            await connection.rollback();
            return res.status(404).json({
                success: false,
                message: "Product not found"
            });
        }

        if (!canAccessOrganization(organizationContext, products[0].effective_custody_org_id)) {
            await connection.rollback();
            return res.status(403).json({
                success: false,
                message: "You cannot record events for a product held by another organization."
            });
        }

        const productId = products[0].id;

        // Fetch previous event hash in the chain for this batch inside the locked transaction
        const [prevRows] = await connection.query(
            `SELECT event_hash FROM product_events
             WHERE product_id = ?
             ORDER BY created_at DESC, id DESC
             LIMIT 1`,
            [productId]
        );

        const previousHash = prevRows.length > 0 && prevRows[0].event_hash
            ? prevRows[0].event_hash
            : "GENESIS";

        const eventTimestamp = new Date().toISOString();

        const { hash: eventHash } = computeCanonicalEventHash({
            batchId: products[0].batch_id,
            eventType: cleanType,
            location: cleanLocation,
            organization: cleanOrg,
            notes: cleanNotes,
            eventTimestamp,
            previousHash
        });

        const [result] = await connection.query(
            `INSERT INTO product_events
             (product_id, event_type, location, organization, notes, event_timestamp, previous_hash, event_hash, hash_version, created_by)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'v2', ?)`,
            [
                productId,
                cleanType,
                cleanLocation.slice(0, 200),
                cleanOrg.slice(0, 150),
                cleanNotes,
                eventTimestamp,
                previousHash,
                eventHash,
                req.user?.id || null
            ]
        );

        const [inserted] = await connection.query(
            "SELECT * FROM product_events WHERE id = ?",
            [result.insertId]
        );

        await connection.commit();

        return res.status(201).json({
            success: true,
            message: "Supply-chain event recorded successfully",
            eventId: result.insertId,
            batchId: products[0].batch_id,
            eventHash,
            previousHash,
            eventTimestamp,
            event: inserted[0]
        });
    } catch (error) {
        await connection.rollback().catch(() => {});
        console.error("Add event error:", error);
        return res.status(500).json({
            success: false,
            message: "Failed to record supply-chain event"
        });
    } finally {
        connection.release();
    }
};

// Get all events for a product with latest blockchain status
exports.getProductEvents = async (req, res) => {
    try {
        const { batchId } = req.params;

        const [products] = await pool.query(
            "SELECT id, batch_id FROM products WHERE batch_id = ? LIMIT 1",
            [batchId]
        );

        if (products.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Product not found"
            });
        }

        const [events] = await pool.query(
            `SELECT
                pe.id,
                pe.product_id,
                pe.event_type,
                pe.location,
                pe.organization,
                pe.notes,
                pe.event_timestamp,
                pe.previous_hash,
                pe.event_hash,
                pe.hash_version,
                pe.created_at,
                u.name AS recorded_by_name,
                u.role AS recorded_by_role
             FROM product_events pe
             LEFT JOIN users u ON pe.created_by = u.id
             WHERE pe.product_id = ?
             ORDER BY pe.created_at ASC, pe.id ASC`,
            [products[0].id]
        );

        const [bcRows] = await pool.query(
            `SELECT *
             FROM blockchain_records
             WHERE event_id IN (SELECT id FROM product_events WHERE product_id = ?)
             ORDER BY CASE WHEN status = 'CONFIRMED' THEN 0 WHEN status = 'PENDING' THEN 1 ELSE 2 END, id DESC`,
            [products[0].id]
        );

        const latestBcByEvent = new Map();
        for (const row of bcRows) {
            if (!latestBcByEvent.has(row.event_id)) {
                latestBcByEvent.set(row.event_id, row);
            }
        }

        const enrichedEvents = [];
        for (const evt of events) {
            let bc = latestBcByEvent.get(evt.id) || null;
            if (bc && bc.status === "PENDING") {
                const synced = await syncPendingBlockchainRecord(bc);
                bc = synced.bcRecord;
            }
            enrichedEvents.push({
                ...evt,
                blockchain: bc
                    ? {
                        id: bc.id,
                        transaction_hash: bc.transaction_hash,
                        network: bc.network,
                        metadata_label: bc.metadata_label || 4820,
                        status: bc.status,
                        block_height: bc.block_height,
                        slot: bc.slot,
                        confirmed_at: bc.confirmed_at,
                        explorer_url: getTxExplorerUrl(bc.transaction_hash)
                    }
                    : null
            });
        }

        return res.json({
            success: true,
            batchId: products[0].batch_id,
            count: enrichedEvents.length,
            events: enrichedEvents
        });
    } catch (error) {
        console.error("Get events error:", error);
        return res.status(500).json({
            success: false,
            message: "Failed to retrieve product events"
        });
    }
};
