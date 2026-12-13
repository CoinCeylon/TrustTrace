const { pool } = require("../config/db");
const { verifyEventIntegrity } = require("../utils/hashing");
const { inspectOnChainTransaction, getTxExplorerUrl } = require("./cardanoService");

async function hasBlockchainTxStateColumn(queryable = pool) {
    const [rows] = await queryable.query(
        `SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE()
           AND TABLE_NAME = 'blockchain_records'
           AND COLUMN_NAME = 'tx_state'
         LIMIT 1`
    );
    return rows.length > 0;
}

async function syncPendingBlockchainRecord(bcRecord) {
    if (!bcRecord || !bcRecord.transaction_hash || bcRecord.status !== "PENDING") {
        return { bcRecord, onChain: null };
    }

    try {
        const onChain = await inspectOnChainTransaction(bcRecord.transaction_hash);
        if (onChain.found && onChain.status === "CONFIRMED") {
            const includeTxState = await hasBlockchainTxStateColumn(pool);
            if (includeTxState) {
                await pool.query(
                    `UPDATE blockchain_records
                     SET status = 'CONFIRMED',
                         tx_state = 'CONFIRMED',
                         block_hash = ?,
                         block_height = ?,
                         slot = ?,
                         confirmed_at = COALESCE(confirmed_at, CURRENT_TIMESTAMP)
                     WHERE id = ?`,
                    [onChain.blockHash, onChain.blockHeight, onChain.slot, bcRecord.id]
                );
            } else {
                await pool.query(
                    `UPDATE blockchain_records
                     SET status = 'CONFIRMED',
                         block_hash = ?,
                         block_height = ?,
                         slot = ?,
                         confirmed_at = COALESCE(confirmed_at, CURRENT_TIMESTAMP)
                     WHERE id = ?`,
                    [onChain.blockHash, onChain.blockHeight, onChain.slot, bcRecord.id]
                );
            }

            return {
                bcRecord: {
                    ...bcRecord,
                    status: "CONFIRMED",
                    ...(includeTxState ? { tx_state: "CONFIRMED" } : {}),
                    block_hash: onChain.blockHash,
                    block_height: onChain.blockHeight,
                    slot: onChain.slot
                },
                onChain
            };
        }
        return { bcRecord, onChain };
    } catch (error) {
        return {
            bcRecord,
            onChain: {
                found: false,
                status: "CHECK_ERROR",
                error: error.message,
                explorerUrl: getTxExplorerUrl(bcRecord.transaction_hash)
            }
        };
    }
}

async function verifyProductProvenance(batchId, { checkOnChain = true } = {}) {
    const [products] = await pool.query(
        `SELECT p.*, u.name AS created_by_name, u.organization AS created_by_org
         FROM products p
         LEFT JOIN users u ON p.created_by = u.id
         WHERE p.batch_id = ?
         LIMIT 1`,
        [batchId]
    );

    if (products.length === 0) {
        return null;
    }

    const product = products[0];

    const [events] = await pool.query(
        `SELECT pe.*, u.name AS recorded_by_name, u.role AS recorded_by_role
         FROM product_events pe
         LEFT JOIN users u ON pe.created_by = u.id
         WHERE pe.product_id = ?
         ORDER BY pe.created_at ASC, pe.id ASC`,
        [product.id]
    );

    const [bcRows] = await pool.query(
        `SELECT *
         FROM blockchain_records
         WHERE event_id IN (SELECT id FROM product_events WHERE product_id = ?)
         ORDER BY CASE WHEN status = 'CONFIRMED' THEN 0 WHEN status = 'PENDING' THEN 1 ELSE 2 END, id DESC`,
        [product.id]
    );

    const latestBcByEvent = new Map();
    for (const row of bcRows) {
        if (!latestBcByEvent.has(row.event_id)) {
            latestBcByEvent.set(row.event_id, row);
        }
    }

    const verifiedEventsList = [];
    let verifiedCount = 0;
    let pendingCount = 0;
    let failedCount = 0;
    let unanchoredCount = 0;

    for (let i = 0; i < events.length; i++) {
        const evt = events[i];
        const expectedPrevHash = i === 0 ? "GENESIS" : events[i - 1].event_hash;
        const integrity = verifyEventIntegrity(evt, product.batch_id, expectedPrevHash);

        let bcRecord = latestBcByEvent.get(evt.id) || null;
        let onChain = null;

        if (bcRecord && checkOnChain) {
            if (bcRecord.status === "PENDING") {
                const synced = await syncPendingBlockchainRecord(bcRecord);
                bcRecord = synced.bcRecord;
                onChain = synced.onChain;
            } else if (bcRecord.status === "CONFIRMED" && bcRecord.transaction_hash) {
                try {
                    onChain = await inspectOnChainTransaction(bcRecord.transaction_hash);
                } catch (err) {
                    onChain = {
                        found: false,
                        status: "CHECK_ERROR",
                        error: err.message,
                        explorerUrl: getTxExplorerUrl(bcRecord.transaction_hash)
                    };
                }
            }
        }

        let verificationStatus = "Not Yet Anchored";
        let proofValid = null;
        let proofNotes = "Record exists in database; not yet anchored on Cardano Preprod.";

        if (integrity.integrityValid === false) {
            verificationStatus = "Verification Failed";
            proofValid = false;
            proofNotes = integrity.reason;
            failedCount++;
        } else if (!bcRecord || !bcRecord.transaction_hash) {
            verificationStatus = "Not Yet Anchored";
            proofValid = null;
            unanchoredCount++;
        } else if (bcRecord.status === "FAILED") {
            verificationStatus = "Verification Failed";
            proofValid = false;
            proofNotes = bcRecord.error_message || "Blockchain transaction failed.";
            failedCount++;
        } else if (bcRecord.status === "PENDING") {
            verificationStatus = "Pending";
            proofValid = null;
            proofNotes = "Transaction submitted to Cardano Preprod and awaiting block confirmation.";
            pendingCount++;
        } else if (bcRecord.status === "CONFIRMED") {
            if (!checkOnChain) {
                verificationStatus = "Confirmed (Not Live-Checked)";
                proofValid = null;
                proofNotes = "Recorded as confirmed in database; live Cardano metadata check was skipped.";
                verifiedCount++;
            } else if (onChain && onChain.status === "CHECK_ERROR") {
                verificationStatus = "Pending";
                proofValid = null;
                proofNotes = `Unable to reach Cardano Preprod node to verify proof: ${onChain.error}`;
                pendingCount++;
            } else if (!onChain || !onChain.found) {
                verificationStatus = "Verification Failed";
                proofValid = false;
                proofNotes = "Transaction hash was not found on Cardano Preprod.";
                failedCount++;
            } else {
                const meta = onChain.onChainMetadata;
                const hashMatchesChain = meta && meta.hash === evt.event_hash;
                const batchMatchesChain = meta && meta.batch === product.batch_id;
                const typeMatchesChain = meta && meta.type === evt.event_type;
                const prevMatchesChain = !integrity.recomputable
                    ? true
                    : Boolean(meta && meta.prev === (evt.previous_hash || "GENESIS"));
                const v2IntegrityOk = integrity.recomputable ? integrity.integrityValid === true : true;

                if (hashMatchesChain && batchMatchesChain && typeMatchesChain && prevMatchesChain && v2IntegrityOk) {
                    verificationStatus = "Verified";
                    proofValid = true;
                    proofNotes = integrity.recomputable
                        ? "Database record, SHA-256 hash chain, and Cardano Preprod metadata commitment all match."
                        : "Stored legacy event hash matches the Cardano Preprod on-chain commitment.";
                    verifiedCount++;
                } else {
                    verificationStatus = "Verification Failed";
                    proofValid = false;
                    const reasons = [];
                    if (!meta) reasons.push("Missing TrustTrace metadata (label 4820) on-chain");
                    if (meta && !hashMatchesChain) reasons.push("On-chain hash does not match database event hash");
                    if (meta && !batchMatchesChain) reasons.push("On-chain batch ID mismatch");
                    if (meta && !typeMatchesChain) reasons.push("On-chain event type mismatch");
                    if (meta && !prevMatchesChain) reasons.push("On-chain previous_hash mismatch");
                    if (!v2IntegrityOk) reasons.push(integrity.reason);
                    proofNotes = reasons.join("; ");
                    failedCount++;
                }
            }
        }

        verifiedEventsList.push({
            id: evt.id,
            product_id: evt.product_id,
            event_type: evt.event_type,
            location: evt.location,
            organization: evt.organization,
            notes: evt.notes,
            event_timestamp: evt.event_timestamp,
            previous_hash: evt.previous_hash,
            event_hash: evt.event_hash,
            hash_version: evt.hash_version,
            created_at: evt.created_at,
            recorded_by_name: evt.recorded_by_name || null,
            recorded_by_role: evt.recorded_by_role || null,
            integrity,
            blockchain: bcRecord
                ? {
                    id: bcRecord.id,
                    transaction_hash: bcRecord.transaction_hash,
                    network: bcRecord.network,
                    metadata_label: bcRecord.metadata_label || 4820,
                    signer_address: bcRecord.signer_address,
                    status: bcRecord.status,
                    block_hash: bcRecord.block_hash,
                    block_height: bcRecord.block_height,
                    slot: bcRecord.slot,
                    confirmed_at: bcRecord.confirmed_at,
                    explorer_url: getTxExplorerUrl(bcRecord.transaction_hash),
                    on_chain_metadata: onChain?.onChainMetadata || null
                }
                : null,
            verification_status: verificationStatus,
            proof_valid: proofValid,
            proof_notes: proofNotes,
            verification_flags: {
                databaseRecordExists: true,
                hashChainIntact: integrity.recomputable ? integrity.integrityValid === true : null,
                transactionSubmitted: Boolean(bcRecord?.transaction_hash),
                transactionConfirmed: bcRecord?.status === "CONFIRMED",
                blockchainProofVerified: proofValid === true,
                verificationFailed: verificationStatus === "Verification Failed"
            }
        });
    }

    let overallStatus = "Not Yet Anchored";
    if (failedCount > 0) {
        overallStatus = "Verification Failed";
    } else if (pendingCount > 0 && verifiedCount === 0) {
        overallStatus = "Pending";
    } else if (verifiedCount > 0 && pendingCount > 0) {
        overallStatus = "Pending";
    } else if (verifiedCount > 0 && failedCount === 0) {
        overallStatus = "Verified";
    }

    return {
        product,
        events: verifiedEventsList,
        summary: {
            overallStatus,
            fullyAnchored: events.length > 0 && verifiedCount === events.length,
            totalEvents: events.length,
            verifiedEvents: verifiedCount,
            pendingEvents: pendingCount,
            failedEvents: failedCount,
            unanchoredEvents: unanchoredCount,
            chainIntegrityValid: verifiedEventsList.every(
                (e) => e.integrity.integrityValid !== false
            ),
            checkedAt: new Date().toISOString()
        },
        disclaimer:
            "TrustTrace cryptographic anchoring verifies that recorded supply-chain events have not been altered since their SHA-256 commitments were written to Cardano Preprod. Blockchain verification proves record integrity, not the physical authenticity of the goods or truthfulness of the original claim."
    };
}

module.exports = {
    hasBlockchainTxStateColumn,
    syncPendingBlockchainRecord,
    verifyProductProvenance
};
