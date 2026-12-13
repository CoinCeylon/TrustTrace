const { pool } = require("../config/db");
const {
    verifyPreprodWallet,
    validatePreprodAddress,
    prepareAnchorTransaction,
    assembleAndSubmitTransaction,
    inspectOnChainTransaction,
    getTxExplorerUrl
} = require("../services/cardanoService");
const { verifyEventIntegrity } = require("../utils/hashing");
const {
    hasBlockchainTxStateColumn,
    syncPendingBlockchainRecord
} = require("../services/verificationService");
const { canAccessOrganization } = require("../middleware/organization");

exports.verifyWalletNetwork = async (req, res) => {
    try {
        const {
            address,
            changeAddress,
            walletAddresses,
            networkId,
            utxoTxHashes,
            utxoCbors
        } = req.body;

        if (networkId === 1) {
            return res.status(400).json({
                success: false,
                verified: false,
                network: "Cardano Mainnet",
                message: "Mainnet wallet detected and rejected. Please switch Eternl to Cardano Preprod Testnet."
            });
        }

        if (networkId !== 0) {
            return res.status(400).json({
                success: false,
                verified: false,
                network: "Unknown",
                message: "Unsupported Cardano CIP-30 network ID. Expected Testnet (0)."
            });
        }

        const result = await verifyPreprodWallet({
            address,
            changeAddress,
            walletAddresses,
            utxoTxHashes,
            utxoCbors
        });

        return res.status(result.verified ? 200 : 400).json({
            success: result.verified,
            ...result,
            message: result.reason
        });
    } catch (error) {
        console.error("Wallet verification error:", error);
        return res.status(400).json({
            success: false,
            verified: false,
            message: error.message || "Unable to verify Cardano Preprod wallet."
        });
    }
};

exports.prepareAnchor = async (req, res) => {
    try {
        const {
            eventId,
            walletAddress,
            changeAddress,
            walletAddresses,
            utxoCbors
        } = req.body;

        if (!eventId || !walletAddress) {
            return res.status(400).json({
                success: false,
                message: "eventId and walletAddress are required."
            });
        }

        const [rows] = await pool.query(
            `SELECT pe.*, p.batch_id, p.product_name, p.origin,
                    COALESCE(p.current_custody_org_id, p.organization_id) AS effective_custody_org_id
             FROM product_events pe
             INNER JOIN products p ON pe.product_id = p.id
             WHERE pe.id = ?
             LIMIT 1`,
            [Number(eventId)]
        );

        if (rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: "Supply-chain event not found."
            });
        }

        const row = rows[0];
        if (!canAccessOrganization(req.organizationContext, row.effective_custody_org_id)) {
            return res.status(403).json({
                success: false,
                message: "You cannot anchor events for a product held by another organization."
            });
        }

        if (!row.event_hash) {
            return res.status(400).json({
                success: false,
                message: "Cannot anchor an event that is missing a SHA-256 event_hash."
            });
        }

        // Refuse to anchor v2 records whose stored fields no longer match their canonical SHA-256 hash
        const [prevRows] = await pool.query(
            `SELECT event_hash FROM product_events
             WHERE product_id = ? AND (created_at < ? OR (created_at = ? AND id < ?))
             ORDER BY created_at DESC, id DESC
             LIMIT 1`,
            [row.product_id, row.created_at, row.created_at, row.id]
        );
        const expectedPrev = prevRows.length > 0 && prevRows[0].event_hash ? prevRows[0].event_hash : "GENESIS";
        const integrity = verifyEventIntegrity(row, row.batch_id, expectedPrev);
        if (integrity.integrityValid === false) {
            return res.status(400).json({
                success: false,
                message: `Refused to anchor tampered or hash-broken event: ${integrity.reason}`
            });
        }

        // Check existing blockchain record for this event
        const [existingBc] = await pool.query(
            `SELECT * FROM blockchain_records
             WHERE event_id = ? AND status IN ('CONFIRMED', 'PENDING')
             ORDER BY id DESC LIMIT 1`,
            [row.id]
        );

        if (existingBc.length > 0) {
            let currentBc = existingBc[0];
            if (currentBc.status === "PENDING") {
                const synced = await syncPendingBlockchainRecord(currentBc);
                currentBc = synced.bcRecord;
            }
            if (currentBc.status === "CONFIRMED") {
                return res.status(409).json({
                    success: false,
                    message: "This event is already confirmed on Cardano Preprod.",
                    transactionHash: currentBc.transaction_hash,
                    explorerUrl: getTxExplorerUrl(currentBc.transaction_hash)
                });
            }
            if (currentBc.status === "PENDING") {
                return res.status(409).json({
                    success: false,
                    message: "A Cardano Preprod transaction for this event is already pending confirmation.",
                    transactionHash: currentBc.transaction_hash,
                    explorerUrl: getTxExplorerUrl(currentBc.transaction_hash)
                });
            }
        }

        const prepared = await prepareAnchorTransaction({
            eventRecord: row,
            productRecord: {
                id: row.product_id,
                batch_id: row.batch_id,
                product_name: row.product_name,
                origin: row.origin
            },
            walletAddress,
            changeAddress,
            walletAddresses,
            utxoCbors
        });

        return res.json({
            success: true,
            eventId: row.id,
            batchId: row.batch_id,
            ...prepared
        });
    } catch (error) {
        console.error("Prepare anchor transaction error:", error);
        return res.status(400).json({
            success: false,
            message: error.message || "Failed to prepare Cardano anchor transaction."
        });
    }
};

exports.submitAnchor = async (req, res) => {
    const connection = await pool.getConnection();
    try {
        const { eventId, unsignedTxCbor, witnessSetHex, walletAddress } = req.body;

        if (!eventId || !unsignedTxCbor || !witnessSetHex) {
            return res.status(400).json({
                success: false,
                message: "eventId, unsignedTxCbor, and witnessSetHex are required."
            });
        }

        await connection.beginTransaction();

        const [rows] = await connection.query(
            `SELECT pe.*, p.batch_id,
                    COALESCE(p.current_custody_org_id, p.organization_id) AS effective_custody_org_id
             FROM product_events pe
             INNER JOIN products p ON pe.product_id = p.id
             WHERE pe.id = ?
             LIMIT 1 FOR UPDATE`,
            [Number(eventId)]
        );

        if (rows.length === 0) {
            await connection.rollback();
            return res.status(404).json({
                success: false,
                message: "Supply-chain event not found."
            });
        }

        const eventRow = rows[0];
        if (!canAccessOrganization(req.organizationContext, eventRow.effective_custody_org_id)) {
            await connection.rollback();
            return res.status(403).json({
                success: false,
                message: "You cannot anchor events for a product held by another organization."
            });
        }

        const [existingBc] = await connection.query(
            `SELECT * FROM blockchain_records
             WHERE event_id = ? AND status IN ('CONFIRMED', 'PENDING')
             ORDER BY id DESC LIMIT 1`,
            [eventRow.id]
        );

        if (existingBc.length > 0) {
            await connection.rollback();
            return res.status(409).json({
                success: false,
                message: `This event already has a ${existingBc[0].status} Cardano Preprod transaction.`,
                transactionHash: existingBc[0].transaction_hash,
                explorerUrl: getTxExplorerUrl(existingBc[0].transaction_hash)
            });
        }

        let validatedSignerAddress = null;
        if (walletAddress) {
            validatedSignerAddress = await validatePreprodAddress(walletAddress);
        }

        const submitted = await assembleAndSubmitTransaction({
            unsignedTxCbor,
            witnessSetHex,
            expectedEvent: eventRow
        });

        const includeTxState = await hasBlockchainTxStateColumn(connection);
        if (includeTxState) {
            await connection.query(
                `INSERT INTO blockchain_records
                 (product_id, event_id, data_hash, previous_hash, transaction_hash, network, metadata_label, signer_address, status, tx_state, submitted_by)
                 VALUES (?, ?, ?, ?, ?, 'Cardano Preprod', 4820, ?, 'PENDING', 'PENDING_CONFIRMATION', ?)`,
                [
                    eventRow.product_id,
                    eventRow.id,
                    eventRow.event_hash,
                    eventRow.previous_hash || "GENESIS",
                    submitted.txHash,
                    validatedSignerAddress,
                    req.user?.id || null
                ]
            );
        } else {
            await connection.query(
                `INSERT INTO blockchain_records
                 (product_id, event_id, data_hash, previous_hash, transaction_hash, network, metadata_label, signer_address, status, submitted_by)
                 VALUES (?, ?, ?, ?, ?, 'Cardano Preprod', 4820, ?, 'PENDING', ?)`,
                [
                    eventRow.product_id,
                    eventRow.id,
                    eventRow.event_hash,
                    eventRow.previous_hash || "GENESIS",
                    submitted.txHash,
                    validatedSignerAddress,
                    req.user?.id || null
                ]
            );
        }

        await connection.commit();

        return res.status(201).json({
            success: true,
            message: "Transaction submitted to Cardano Preprod and awaiting block confirmation.",
            eventId: eventRow.id,
            batchId: eventRow.batch_id,
            transactionHash: submitted.txHash,
            status: "PENDING",
            txState: "PENDING_CONFIRMATION",
            network: "Cardano Preprod",
            explorerUrl: submitted.explorerUrl
        });
    } catch (error) {
        await connection.rollback().catch(() => {});
        console.error("Submit anchor transaction error:", error.message || error);
        return res.status(400).json({
            success: false,
            txState: "FAILED",
            message: error.message || "Failed to submit signed transaction to Cardano Preprod."
        });
    } finally {
        connection.release();
    }
};

exports.getTransactionStatus = async (req, res) => {
    try {
        const { txHash } = req.params;
        if (!/^[0-9a-fA-F]{64}$/.test(txHash)) {
            return res.status(400).json({
                success: false,
                message: "Invalid Cardano transaction hash format."
            });
        }

        const onChain = await inspectOnChainTransaction(txHash);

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
                     WHERE transaction_hash = ?`,
                    [onChain.blockHash, onChain.blockHeight, onChain.slot, txHash]
                );
            } else {
                await pool.query(
                    `UPDATE blockchain_records
                     SET status = 'CONFIRMED',
                         block_hash = ?,
                         block_height = ?,
                         slot = ?,
                         confirmed_at = COALESCE(confirmed_at, CURRENT_TIMESTAMP)
                     WHERE transaction_hash = ?`,
                    [onChain.blockHash, onChain.blockHeight, onChain.slot, txHash]
                );
            }
        }

        return res.json({
            success: true,
            ...onChain
        });
    } catch (error) {
        console.error("Transaction status check error:", error);
        return res.status(502).json({
            success: false,
            message: error.message || "Unable to query Cardano Preprod transaction status."
        });
    }
};
