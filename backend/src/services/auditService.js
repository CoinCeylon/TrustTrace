const crypto = require("crypto");

async function appendAuditLog(connection, actor, organization, action, resourceType, resourceId, details) {
    const [headRows] = await connection.query(
        `SELECT last_entry_hash
         FROM audit_chain_state
         WHERE chain_id = 1
         FOR UPDATE`
    );
    if (headRows.length !== 1 || !headRows[0].last_entry_hash) {
        throw new Error("Audit chain head is not initialized; apply the audit-chain migration.");
    }

    const previousLogHash = headRows[0].last_entry_hash;
    const result = "SUCCESS";
    const detailsJson = details ? JSON.stringify(details) : null;
    const hashInput = JSON.stringify({
        previousLogHash,
        userId: actor?.id || null,
        organizationId: organization?.id || null,
        userEmail: actor?.email || null,
        organizationName: organization?.name || null,
        action,
        resourceType,
        resourceId: resourceId === null || resourceId === undefined ? null : String(resourceId),
        result,
        detailsJson
    });
    const entryHash = crypto.createHash("sha256").update(hashInput, "utf8").digest("hex");

    await connection.query(
        `INSERT INTO audit_logs
            (user_id, organization_id, user_email, organization_name, action,
             resource_type, resource_id, result, details_json, previous_log_hash, entry_hash)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
            actor?.id || null,
            organization?.id || null,
            actor?.email || null,
            organization?.name || null,
            action,
            resourceType,
            resourceId === null || resourceId === undefined ? null : String(resourceId),
            result,
            detailsJson,
            previousLogHash,
            entryHash
        ]
    );

    const [headUpdate] = await connection.query(
        `UPDATE audit_chain_state
         SET last_entry_hash = ?
         WHERE chain_id = 1`,
        [entryHash]
    );
    if (headUpdate.affectedRows !== 1) {
        throw new Error("Audit chain head update failed.");
    }
}

module.exports = { appendAuditLog };
