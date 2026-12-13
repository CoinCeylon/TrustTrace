const { pool } = require("../config/db");
const { VALID_ROLES } = require("../middleware/auth");
const { normalizePositiveId } = require("../middleware/organization");
const { appendAuditLog } = require("../services/auditService");

const PENDING = "PENDING_ACCEPTANCE";
const TRANSITIONS = {
    accept: "ACCEPTED",
    reject: "REJECTED",
    cancel: "CANCELLED"
};
const AUDIT_ACTIONS = {
    accept: "CUSTODY_TRANSFER_ACCEPTED",
    reject: "CUSTODY_TRANSFER_REJECTED",
    cancel: "CUSTODY_TRANSFER_CANCELLED"
};
const MAX_LOCATION_LENGTH = 200;
const MAX_NOTES_LENGTH = 2000;
const MAX_REASON_LENGTH = 1000;

class RequestError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

function normalizeStatus(value) {
    return String(value || "").trim().toUpperCase();
}

function parseText(value, maxLength, required = false) {
    if (value === undefined || value === null) {
        return required ? null : "";
    }
    if (typeof value !== "string") return null;
    const text = value.trim();
    if ((required && !text) || text.length > maxLength) return null;
    return text;
}

function getUserId(req) {
    return normalizePositiveId(req.user?.id);
}

function getActiveOrganizationId(req) {
    const context = req.organizationContext;
    if (
        !context?.hasOrganization ||
        !context.hasActiveOrganization ||
        !context.hasActiveMembership
    ) {
        return null;
    }
    return normalizePositiveId(context.organizationId);
}

function serializeTransfer(row) {
    return {
        id: row.id,
        product_id: row.product_id,
        batch_id: row.batch_id,
        from_organization_id: row.from_organization_id,
        from_organization_name: row.from_organization_name || null,
        from_user_id: row.from_user_id,
        to_organization_id: row.to_organization_id,
        to_organization_name: row.to_organization_name || null,
        to_user_id: row.to_user_id,
        transfer_location: row.transfer_location,
        notes: row.notes,
        status: row.status,
        initiated_event_id: row.initiated_event_id,
        accepted_event_id: row.accepted_event_id,
        initiated_at: row.initiated_at,
        responded_at: row.responded_at
    };
}

async function lockActiveOrganizations(connection, organizationIds) {
    const ids = [...new Set(organizationIds)].sort((left, right) => left - right);
    const organizations = new Map();

    for (const id of ids) {
        const [rows] = await connection.query(
            `SELECT id, name, status
             FROM organizations
             WHERE id = ?
             LIMIT 1
             FOR UPDATE`,
            [id]
        );
        if (rows.length === 0) {
            throw new RequestError(404, "Organization not found.");
        }
        if (normalizeStatus(rows[0].status) !== "ACTIVE") {
            throw new RequestError(409, "Both organizations must be active.");
        }
        organizations.set(id, rows[0]);
    }

    return organizations;
}

async function lockActiveOrganizationAdministrator(connection, userId, organizationId) {
    const [rows] = await connection.query(
        `SELECT u.id, u.email, u.role,
                om.member_role, om.status AS membership_status,
                o.status AS organization_status
         FROM users u
         INNER JOIN organization_members om
           ON om.user_id = u.id AND om.organization_id = ?
         INNER JOIN organizations o ON o.id = om.organization_id
         WHERE u.id = ? AND u.organization_id = ?
         LIMIT 1
         FOR UPDATE`,
        [organizationId, userId, organizationId]
    );
    const actor = rows[0];
    if (!actor || !VALID_ROLES.includes(normalizeStatus(actor.role))) {
        throw new RequestError(403, "Active organization administrator access is required.");
    }
    if (
        normalizeStatus(actor.membership_status) !== "ACTIVE" ||
        normalizeStatus(actor.organization_status) !== "ACTIVE" ||
        normalizeStatus(actor.member_role) !== "ORG_ADMIN"
    ) {
        throw new RequestError(403, "Active organization administrator access is required.");
    }
    return actor;
}

async function writeNotification(connection, organizationId, category, title, message, transferId) {
    await connection.query(
        `INSERT INTO notifications
            (user_id, organization_id, category, severity, title, message, resource_type, resource_id)
         VALUES (NULL, ?, ?, 'INFO', ?, ?, 'custody_transfer', ?)`,
        [organizationId, category, title, message, String(transferId)]
    );
}

async function writeTransferAudit(
    connection,
    actor,
    organization,
    action,
    transfer,
    previousStatus,
    nextStatus,
    reason
) {
    const details = {
        transfer_id: transfer.id,
        product_id: transfer.product_id,
        batch_id: transfer.batch_id,
        from_organization_id: transfer.from_organization_id,
        to_organization_id: transfer.to_organization_id,
        previous_status: previousStatus,
        new_status: nextStatus
    };
    if (reason) details.reason = reason;

    await appendAuditLog(
        connection,
        { id: actor.id, email: actor.email },
        { id: organization.id, name: organization.name },
        action,
        "custody_transfer",
        transfer.id,
        details
    );
}

async function runTransaction(res, operation) {
    let connection;
    let transactionStarted = false;
    try {
        connection = await pool.getConnection();
        await connection.beginTransaction();
        transactionStarted = true;
        const response = await operation(connection);
        await connection.commit();
        transactionStarted = false;
        return res.status(response.status || 200).json(response.body);
    } catch (error) {
        if (transactionStarted) {
            try {
                await connection.rollback();
            } catch (rollbackError) {
                console.error("Custody transfer rollback failed:", rollbackError);
            }
        }
        if (error instanceof RequestError) {
            return res.status(error.status).json({ success: false, message: error.message });
        }
        if (error.code === "ER_DUP_ENTRY") {
            return res.status(409).json({
                success: false,
                message: "A pending transfer already exists for this product."
            });
        }
        if (error.code === "ER_LOCK_DEADLOCK" || error.code === "ER_LOCK_WAIT_TIMEOUT") {
            return res.status(409).json({
                success: false,
                message: "The transfer changed concurrently. Refresh and retry."
            });
        }
        console.error("Custody transfer transaction failed:", error);
        return res.status(500).json({
            success: false,
            message: "Unable to complete the custody transfer operation."
        });
    } finally {
        if (connection) connection.release();
    }
}

async function initiateTransfer(req, res) {
    const batchId = typeof req.params.batchId === "string" ? req.params.batchId.trim() : "";
    const destinationId = normalizePositiveId(req.body?.to_organization_id);
    const location = parseText(req.body?.transfer_location, MAX_LOCATION_LENGTH, true);
    const notes = req.body?.notes === undefined
        ? null
        : parseText(req.body.notes, MAX_NOTES_LENGTH);
    const sourceContextId = getActiveOrganizationId(req);
    const userId = getUserId(req);

    if (!batchId || batchId.length > 50 || !destinationId || !location || notes === null) {
        return res.status(400).json({
            success: false,
            message: "Valid destination organization, transfer location, and notes are required."
        });
    }
    if (!sourceContextId || !userId) {
        return res.status(403).json({
            success: false,
            message: "Active organization membership is required."
        });
    }

    return runTransaction(res, async (connection) => {
        const [products] = await connection.query(
            `SELECT id, batch_id, organization_id, current_custody_org_id
             FROM products
             WHERE batch_id = ?
             LIMIT 1
             FOR UPDATE`,
            [batchId]
        );
        const product = products[0];
        if (!product) throw new RequestError(404, "Product not found.");

        const sourceId = normalizePositiveId(product.current_custody_org_id) ||
            normalizePositiveId(product.organization_id);
        if (!sourceId) {
            throw new RequestError(409, "The product has no determinable current custodian.");
        }
        if (sourceId !== sourceContextId) {
            throw new RequestError(403, "Only the product's current custodian may initiate a transfer.");
        }
        if (destinationId === sourceId) {
            throw new RequestError(400, "The receiving organization must differ from the current custodian.");
        }

        const organizations = await lockActiveOrganizations(connection, [sourceId, destinationId]);
        const actor = await lockActiveOrganizationAdministrator(connection, userId, sourceId);
        const [pendingTransfers] = await connection.query(
            `SELECT id
             FROM custody_transfers
             WHERE product_id = ? AND status = ?
             LIMIT 1
             FOR UPDATE`,
            [product.id, PENDING]
        );
        if (pendingTransfers.length > 0) {
            throw new RequestError(409, "A pending transfer already exists for this product.");
        }

        const [insertResult] = await connection.query(
            `INSERT INTO custody_transfers
                (product_id, batch_id, from_organization_id, from_user_id,
                 to_organization_id, transfer_location, notes, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [
                product.id,
                product.batch_id,
                sourceId,
                userId,
                destinationId,
                location,
                notes,
                PENDING
            ]
        );
        const transfer = {
            id: insertResult.insertId,
            product_id: product.id,
            batch_id: product.batch_id,
            from_organization_id: sourceId,
            to_organization_id: destinationId
        };
        const sourceOrganization = organizations.get(sourceId);
        const destinationOrganization = organizations.get(destinationId);

        await writeTransferAudit(
            connection,
            actor,
            sourceOrganization,
            "CUSTODY_TRANSFER_INITIATED",
            transfer,
            null,
            PENDING
        );
        await writeNotification(
            connection,
            destinationId,
            "CUSTODY_TRANSFER",
            "Custody transfer requested",
            `A custody transfer request for batch ${product.batch_id} is awaiting review.`,
            transfer.id
        );

        return {
            status: 201,
            body: {
                success: true,
                transfer: {
                    ...transfer,
                    from_organization_name: sourceOrganization.name,
                    to_organization_name: destinationOrganization.name,
                    from_user_id: userId,
                    to_user_id: null,
                    transfer_location: location,
                    notes,
                    status: PENDING,
                    initiated_event_id: null,
                    accepted_event_id: null
                }
            }
        };
    });
}

async function getTransferProductId(transferId) {
    const [rows] = await pool.query(
        "SELECT product_id FROM custody_transfers WHERE id = ? LIMIT 1",
        [transferId]
    );
    return rows[0]?.product_id || null;
}

async function transitionTransfer(req, res, action) {
    const transferId = normalizePositiveId(req.params.transferId);
    const hasReason = req.body && Object.prototype.hasOwnProperty.call(req.body, "reason");
    const reason = hasReason ? parseText(req.body.reason, MAX_REASON_LENGTH) : undefined;
    const userId = getUserId(req);
    const contextOrganizationId = getActiveOrganizationId(req);

    if (!transferId || (hasReason && reason === null)) {
        return res.status(400).json({
            success: false,
            message: "Invalid transfer ID or reason."
        });
    }
    if (!userId || !contextOrganizationId) {
        return res.status(403).json({
            success: false,
            message: "Active organization membership is required."
        });
    }

    try {
        const productId = await getTransferProductId(transferId);
        if (!productId) {
            return res.status(404).json({ success: false, message: "Transfer not found." });
        }
        return runTransaction(res, async (connection) => {
            const [products] = await connection.query(
                `SELECT id, batch_id, organization_id, current_custody_org_id
                 FROM products
                 WHERE id = ?
                 LIMIT 1
                 FOR UPDATE`,
                [productId]
            );
            const product = products[0];
            if (!product) throw new RequestError(404, "Product not found.");

            const [transferRows] = await connection.query(
                `SELECT id, product_id, batch_id, from_organization_id, from_user_id,
                        to_organization_id, to_user_id, transfer_location, notes, status,
                        initiated_event_id, accepted_event_id, initiated_at, responded_at
                 FROM custody_transfers
                 WHERE id = ? AND product_id = ?
                 LIMIT 1
                 FOR UPDATE`,
                [transferId, productId]
            );
            const transfer = transferRows[0];
            if (!transfer) throw new RequestError(404, "Transfer not found.");
            if (normalizeStatus(transfer.status) !== PENDING) {
                throw new RequestError(409, "Only pending transfers can be changed.");
            }

            const sourceId = normalizePositiveId(transfer.from_organization_id);
            const destinationId = normalizePositiveId(transfer.to_organization_id);
            const actorOrganizationId = action === "cancel" ? sourceId : destinationId;
            if (
                !sourceId ||
                !destinationId ||
                contextOrganizationId !== actorOrganizationId
            ) {
                throw new RequestError(403, "You are not authorized to change this transfer.");
            }
            const currentCustodyId = normalizePositiveId(product.current_custody_org_id) ||
                normalizePositiveId(product.organization_id);
            if (!currentCustodyId || currentCustodyId !== sourceId) {
                throw new RequestError(409, "Product custody changed while this transfer was pending.");
            }

            const organizations = await lockActiveOrganizations(connection, [sourceId, destinationId]);
            const actor = await lockActiveOrganizationAdministrator(
                connection,
                userId,
                actorOrganizationId
            );
            const nextStatus = TRANSITIONS[action];
            if (action === "accept") {
                const [productUpdate] = await connection.query(
                    `UPDATE products
                     SET current_custody_org_id = ?
                     WHERE id = ?
                       AND COALESCE(current_custody_org_id, organization_id) = ?`,
                    [destinationId, product.id, sourceId]
                );
                if (productUpdate.affectedRows !== 1) {
                    throw new RequestError(409, "Product custody changed while this transfer was pending.");
                }
            }

            const [transferUpdate] = await connection.query(
                `UPDATE custody_transfers
                 SET status = ?, to_user_id = ?, responded_at = CURRENT_TIMESTAMP
                 WHERE id = ? AND status = ?`,
                [
                    nextStatus,
                    action === "cancel" ? transfer.to_user_id : userId,
                    transfer.id,
                    PENDING
                ]
            );
            if (transferUpdate.affectedRows !== 1) {
                throw new RequestError(409, "The transfer changed concurrently. Refresh and retry.");
            }

            const actorOrganization = organizations.get(actorOrganizationId);
            await writeTransferAudit(
                connection,
                actor,
                actorOrganization,
                AUDIT_ACTIONS[action],
                transfer,
                PENDING,
                nextStatus,
                reason
            );

            const notificationOrganizationId = action === "cancel" ? destinationId : sourceId;
            const notificationTitle = {
                accept: "Custody transfer accepted",
                reject: "Custody transfer rejected",
                cancel: "Custody transfer cancelled"
            }[action];
            const notificationMessage = {
                accept: `The custody transfer for batch ${transfer.batch_id} was accepted.`,
                reject: `The custody transfer for batch ${transfer.batch_id} was rejected.`,
                cancel: `The custody transfer for batch ${transfer.batch_id} was cancelled.`
            }[action];
            await writeNotification(
                connection,
                notificationOrganizationId,
                "CUSTODY_TRANSFER",
                notificationTitle,
                notificationMessage,
                transfer.id
            );

            return {
                body: {
                    success: true,
                    transfer: {
                        ...serializeTransfer(transfer),
                        status: nextStatus,
                        to_user_id: action === "cancel" ? transfer.to_user_id : userId
                    }
                }
            };
        });
    } catch (error) {
        console.error("Custody transfer lookup failed:", error);
        return res.status(500).json({
            success: false,
            message: "Unable to load the custody transfer."
        });
    }
}

function getOrganizationContext(req, res) {
    const organizationId = getActiveOrganizationId(req);
    if (!organizationId) {
        res.status(403).json({
            success: false,
            message: "Active organization membership is required."
        });
        return null;
    }
    return organizationId;
}

async function listTransfers(req, res, direction) {
    const organizationId = getOrganizationContext(req, res);
    if (!organizationId) return;
    const organizationColumn = direction === "outgoing"
        ? "ct.from_organization_id"
        : "ct.to_organization_id";
    try {
        const [rows] = await pool.query(
            `SELECT ct.id, ct.product_id, ct.batch_id,
                    ct.from_organization_id, source.name AS from_organization_name,
                    ct.from_user_id, ct.to_organization_id, destination.name AS to_organization_name,
                    ct.to_user_id, ct.transfer_location, ct.notes, ct.status,
                    ct.initiated_event_id, ct.accepted_event_id, ct.initiated_at, ct.responded_at
             FROM custody_transfers ct
             LEFT JOIN organizations source ON source.id = ct.from_organization_id
             INNER JOIN organizations destination ON destination.id = ct.to_organization_id
             WHERE ${organizationColumn} = ?
             ORDER BY ct.initiated_at DESC, ct.id DESC`,
            [organizationId]
        );
        return res.json({ success: true, transfers: rows.map(serializeTransfer) });
    } catch (error) {
        console.error(`Custody ${direction} list failed:`, error);
        return res.status(500).json({
            success: false,
            message: "Unable to retrieve custody transfers."
        });
    }
}

async function getOutgoingTransfers(req, res) {
    return listTransfers(req, res, "outgoing");
}

async function getIncomingTransfers(req, res) {
    return listTransfers(req, res, "incoming");
}

async function getTransferDetails(req, res) {
    const transferId = normalizePositiveId(req.params.transferId);
    if (!transferId) {
        return res.status(400).json({ success: false, message: "Invalid transfer ID." });
    }
    try {
        const [rows] = await pool.query(
            `SELECT ct.id, ct.product_id, ct.batch_id,
                    ct.from_organization_id, source.name AS from_organization_name,
                    ct.from_user_id, ct.to_organization_id, destination.name AS to_organization_name,
                    ct.to_user_id, ct.transfer_location, ct.notes, ct.status,
                    ct.initiated_event_id, ct.accepted_event_id, ct.initiated_at, ct.responded_at
             FROM custody_transfers ct
             LEFT JOIN organizations source ON source.id = ct.from_organization_id
             INNER JOIN organizations destination ON destination.id = ct.to_organization_id
             WHERE ct.id = ?
             LIMIT 1`,
            [transferId]
        );
        const transfer = rows[0];
        if (!transfer) {
            return res.status(404).json({ success: false, message: "Transfer not found." });
        }
        const context = req.organizationContext;
        const organizationId = getActiveOrganizationId(req);
        if (
            !context?.isPlatformAdmin &&
            (!organizationId ||
                (organizationId !== normalizePositiveId(transfer.from_organization_id) &&
                    organizationId !== normalizePositiveId(transfer.to_organization_id)))
        ) {
            return res.status(403).json({ success: false, message: "Access denied." });
        }
        return res.json({ success: true, transfer: serializeTransfer(transfer) });
    } catch (error) {
        console.error("Custody transfer details lookup failed:", error);
        return res.status(500).json({
            success: false,
            message: "Unable to retrieve custody transfer details."
        });
    }
}

async function acceptTransfer(req, res) {
    return transitionTransfer(req, res, "accept");
}

async function rejectTransfer(req, res) {
    return transitionTransfer(req, res, "reject");
}

async function cancelTransfer(req, res) {
    return transitionTransfer(req, res, "cancel");
}

module.exports = {
    initiateTransfer,
    getOutgoingTransfers,
    getIncomingTransfers,
    getTransferDetails,
    acceptTransfer,
    rejectTransfer,
    cancelTransfer
};
