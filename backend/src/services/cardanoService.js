const CRYPTO_METADATA_LABEL = 4820;

let cachedLucid = null;
let cachedLucidAt = 0;
const LUCID_CACHE_TTL_MS = 5 * 60 * 1000;

function getExplorerBaseUrl() {
    return (process.env.CARDANO_EXPLORER_BASE_URL || "https://preprod.cardanoscan.io").replace(/\/+$/, "");
}

function getTxExplorerUrl(txHash) {
    if (!txHash) return null;
    return `${getExplorerBaseUrl()}/transaction/${txHash}`;
}

function getBlockfrostConfig() {
    const endpoint = process.env.CARDANO_BLOCKFROST_URL;
    const apiKey = process.env.DEMETER_API_KEY;
    if (!endpoint || !apiKey) {
        throw new Error("CARDANO_BLOCKFROST_URL or DEMETER_API_KEY is missing in backend environment.");
    }
    return {
        endpoint: endpoint.replace(/\/+$/, ""),
        apiKey
    };
}

async function fetchBlockfrost(path, options = {}) {
    const { endpoint, apiKey } = getBlockfrostConfig();
    const maxAttempts = options.retries ?? 2;
    let lastError;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        try {
            const response = await fetch(`${endpoint}${path}`, {
                method: options.method || "GET",
                headers: {
                    project_id: apiKey,
                    ...(options.headers || {})
                },
                body: options.body,
                signal: AbortSignal.timeout(options.timeoutMs || 20000)
            });
            return response;
        } catch (err) {
            lastError = err;
            if (attempt < maxAttempts) {
                await new Promise((r) => setTimeout(r, 400 * attempt));
            }
        }
    }

    throw lastError;
}

async function loadLucidModule() {
    return import("@lucid-evolution/lucid");
}

async function getLucidInstance(forceRefresh = false) {
    const now = Date.now();
    if (!forceRefresh && cachedLucid && now - cachedLucidAt < LUCID_CACHE_TTL_MS) {
        return cachedLucid;
    }

    const { endpoint, apiKey } = getBlockfrostConfig();
    const { Blockfrost, Lucid } = await loadLucidModule();
    const provider = new Blockfrost(endpoint, apiKey, { requestTimeoutMs: 30000 });

    let lastError;
    for (let attempt = 1; attempt <= 2; attempt++) {
        try {
            const lucid = await Lucid(provider, "Preprod");
            cachedLucid = lucid;
            cachedLucidAt = Date.now();
            return lucid;
        } catch (err) {
            lastError = err;
            if (attempt < 2) {
                await new Promise((r) => setTimeout(r, 500));
            }
        }
    }

    throw lastError;
}

function truncateUtf8Bytes(value, maxBytes = 64) {
    const str = String(value || "");
    const buf = Buffer.from(str, "utf8");
    if (buf.length <= maxBytes) return str;
    let sliced = buf.subarray(0, maxBytes).toString("utf8");
    while (sliced.endsWith("\uFFFD")) {
        sliced = sliced.slice(0, -1);
    }
    return sliced;
}

async function validatePreprodAddress(address) {
    if (!address || typeof address !== "string") {
        throw new Error("A Cardano wallet address is required.");
    }
    const trimmed = address.trim();
    if (trimmed.startsWith("addr1") && !trimmed.startsWith("addr_test1")) {
        throw new Error("Mainnet address detected. TrustTrace requires a Cardano Preprod testnet address (addr_test1...).");
    }
    if (!trimmed.startsWith("addr_test1")) {
        throw new Error("Invalid Cardano testnet address format. Expected an addr_test1... address.");
    }

    const { CML } = await loadLucidModule();
    let parsed;
    try {
        parsed = CML.Address.from_bech32(trimmed);
    } catch {
        throw new Error("Malformed Cardano Bech32 address.");
    }
    if (parsed.network_id() !== 0) {
        throw new Error("Address network ID is not Testnet (0). Please switch Eternl to Cardano Preprod.");
    }
    return trimmed;
}

/**
 * Validates and deduplicates all addresses belonging to the connected wallet
 * (primary display address, HD used/unused addresses, and change address).
 */
async function collectAllowedWalletAddresses({
    address,
    changeAddress,
    walletAddresses = []
}) {
    const candidates = [
        address,
        changeAddress,
        ...(Array.isArray(walletAddresses) ? walletAddresses.slice(0, 50) : [])
    ].filter((a) => typeof a === "string" && a.trim().length > 0);

    if (candidates.length === 0) {
        throw new Error("At least one Cardano Preprod wallet address is required.");
    }

    const validatedList = [];
    const seen = new Set();
    for (const rawAddr of candidates) {
        const valid = await validatePreprodAddress(rawAddr);
        if (!seen.has(valid)) {
            seen.add(valid);
            validatedList.push(valid);
        }
    }

    const primaryAddress = address ? await validatePreprodAddress(address) : validatedList[0];
    const targetChangeAddress = changeAddress
        ? await validatePreprodAddress(changeAddress)
        : primaryAddress;

    return {
        primaryAddress,
        changeAddress: targetChangeAddress,
        allowedAddresses: seen,
        addressList: validatedList
    };
}

/**
 * Decodes CIP-30 TransactionUnspentOutput CBOR hex strings into outRefs & Bech32 addresses.
 */
async function extractUtxoDetailsFromCbors(utxoCbors = []) {
    if (!Array.isArray(utxoCbors) || utxoCbors.length === 0) return [];
    const { CML } = await loadLucidModule();
    const details = [];
    for (const cbor of utxoCbors.slice(0, 50)) {
        try {
            const utxo = CML.TransactionUnspentOutput.from_cbor_hex(String(cbor));
            const input = utxo.input();
            const output = utxo.output();
            const txHash = input.transaction_id().to_hex();
            const outputIndex = Number(input.index());
            const addressBech32 = output.address().to_bech32();
            if (/^[0-9a-fA-F]{64}$/.test(txHash) && Number.isInteger(outputIndex)) {
                details.push({ txHash, outputIndex, addressBech32 });
            }
        } catch {
            // Skip malformed CBOR entry
        }
    }
    return details;
}

function dedupeUtxos(utxos) {
    const map = new Map();
    for (const u of utxos || []) {
        if (BigInt(u.assets?.lovelace || 0n) <= 0n) continue;
        const key = `${u.txHash}#${u.outputIndex}`;
        if (!map.has(key)) {
            map.set(key, u);
        }
    }
    return [...map.values()];
}

/**
 * Fetches authoritative Preprod UTxOs belonging strictly to the connected wallet's addresses.
 * Uses CIP-30 outRefs verified against Demeter/Lucid when provided, or scans allowed wallet addresses.
 */
async function resolveWalletPreprodUtxos({
    lucid,
    allowedAddresses,
    addressList,
    utxoCbors = []
}) {
    const cborDetails = await extractUtxoDetailsFromCbors(utxoCbors);

    if (cborDetails.length > 0) {
        // Only query outRefs whose UTxO address belongs to the connected wallet
        const ownedOutRefs = cborDetails
            .filter((d) => allowedAddresses.has(d.addressBech32))
            .map((d) => ({ txHash: d.txHash, outputIndex: d.outputIndex }));

        if (ownedOutRefs.length > 0) {
            const resolved = await lucid.utxosByOutRef(ownedOutRefs);
            const verifiedOwned = dedupeUtxos(
                resolved.filter((u) => allowedAddresses.has(u.address))
            );
            if (verifiedOwned.length > 0) {
                return verifiedOwned;
            }
        }
    }

    // Fallback: query Preprod UTxOs across all known addresses of the connected wallet
    const collected = [];
    for (const addr of addressList.slice(0, 20)) {
        const addrUtxos = await lucid.utxosAt(addr);
        for (const u of addrUtxos) {
            if (allowedAddresses.has(u.address)) {
                collected.push(u);
            }
        }
    }
    return dedupeUtxos(collected);
}

/**
 * Verifies whether a connected CIP-30 testnet wallet actually belongs to Cardano Preprod
 * (distinguishing Preprod from Preview, since CIP-30 networkId=0 for both)
 * and aggregates spendable UTxOs across all HD addresses of the connected wallet.
 */
async function verifyPreprodWallet({
    address,
    changeAddress,
    walletAddresses = [],
    utxoTxHashes = [],
    utxoCbors = [],
    lucidInstance = null
}) {
    const {
        primaryAddress,
        changeAddress: targetChangeAddress,
        allowedAddresses,
        addressList
    } = await collectAllowedWalletAddresses({ address, changeAddress, walletAddresses });

    const lucid = lucidInstance || (await getLucidInstance());
    const cborDetails = await extractUtxoDetailsFromCbors(utxoCbors);

    const uniqueHashes = [
        ...new Set(
            [
                ...(utxoTxHashes || []),
                ...cborDetails.map((d) => d.txHash)
            ].filter((h) => /^[0-9a-fA-F]{64}$/.test(h))
        )
    ].slice(0, 5);

    if (uniqueHashes.length > 0 && !lucidInstance) {
        let foundOnPreprod = false;
        for (const txHash of uniqueHashes) {
            const resp = await fetchBlockfrost(`/txs/${txHash}`);
            if (resp.ok) {
                foundOnPreprod = true;
                break;
            }
        }

        if (!foundOnPreprod) {
            return {
                verified: false,
                network: "Unsupported Testnet (likely Preview)",
                address: primaryAddress,
                changeAddress: targetChangeAddress,
                utxoCount: 0,
                balanceAda: "0.000000",
                reason: "Your wallet holds UTxOs that do not exist on Cardano Preprod. You appear to be connected to Preview or another testnet. Please switch Eternl to Cardano Preprod."
            };
        }
    }

    const preprodUtxos = await resolveWalletPreprodUtxos({
        lucid,
        allowedAddresses,
        addressList,
        utxoCbors
    });

    const totalLovelace = preprodUtxos.reduce(
        (sum, u) => sum + BigInt(u.assets?.lovelace || 0n),
        0n
    );

    if (preprodUtxos.length > 0) {
        return {
            verified: true,
            network: "Cardano Preprod",
            address: primaryAddress,
            changeAddress: targetChangeAddress,
            fundedAddresses: [...new Set(preprodUtxos.map((u) => u.address))],
            utxoCount: preprodUtxos.length,
            balanceAda: (Number(totalLovelace) / 1_000_000).toFixed(6),
            reason: `Verified ${preprodUtxos.length} Preprod UTxO(s) across ${addressList.length} wallet address(es) via Demeter.`
        };
    }

    if (!lucidInstance) {
        for (const addr of addressList.slice(0, 5)) {
            const addrResp = await fetchBlockfrost(`/addresses/${addr}`);
            if (addrResp.ok) {
                return {
                    verified: false,
                    needsFunding: true,
                    network: "Cardano Preprod (0 tADA balance)",
                    address: primaryAddress,
                    changeAddress: targetChangeAddress,
                    utxoCount: 0,
                    balanceAda: "0.000000",
                    reason: "Address found on Cardano Preprod, but balance is 0 tADA. Fund your wallet with Preprod test ADA from the Cardano Faucet to anchor transactions."
                };
            }
        }
    }

    return {
        verified: false,
        needsFunding: true,
        network: "Unverified Testnet (0 UTxOs on Preprod)",
        address: primaryAddress,
        changeAddress: targetChangeAddress,
        utxoCount: 0,
        balanceAda: "0.000000",
        reason: "No UTxOs or transaction history found on Cardano Preprod. Ensure Eternl is switched to Cardano Preprod and funded with Preprod tADA."
    };
}

function buildProvenanceMetadata(eventRecord, productRecord) {
    const ts = eventRecord.event_timestamp || new Date(eventRecord.created_at).toISOString();
    return {
        app: "TrustTrace",
        v: eventRecord.hash_version === "v1-legacy" ? 1 : 2,
        batch: truncateUtf8Bytes(productRecord.batch_id, 64),
        type: truncateUtf8Bytes(eventRecord.event_type, 64),
        hash: truncateUtf8Bytes(eventRecord.event_hash, 64),
        prev: truncateUtf8Bytes(eventRecord.previous_hash || "GENESIS", 64),
        ts: truncateUtf8Bytes(ts, 64)
    };
}

async function prepareAnchorTransaction({
    eventRecord,
    productRecord,
    walletAddress,
    changeAddress,
    walletAddresses = [],
    utxoCbors = [],
    lucidInstance = null
}) {
    const {
        primaryAddress,
        changeAddress: targetChangeAddress,
        allowedAddresses,
        addressList
    } = await collectAllowedWalletAddresses({
        address: walletAddress,
        changeAddress,
        walletAddresses
    });

    const lucid = lucidInstance || (await getLucidInstance());

    const utxos = await resolveWalletPreprodUtxos({
        lucid,
        allowedAddresses,
        addressList,
        utxoCbors
    });

    if (!utxos || utxos.length === 0) {
        throw new Error(
            "No spendable UTxOs found on Cardano Preprod for this connected wallet. Fund it with Preprod tADA and ensure Eternl is on the Preprod network."
        );
    }

    // Double-check every selected UTxO belongs to the connected wallet
    for (const u of utxos) {
        if (!allowedAddresses.has(u.address)) {
            throw new Error("Refused to spend UTxO that does not belong to the connected wallet.");
        }
    }

    const totalLovelace = utxos.reduce((sum, u) => sum + BigInt(u.assets?.lovelace || 0n), 0n);
    if (totalLovelace < 2_000_000n) {
        throw new Error(
            `Insufficient Preprod tADA (${(Number(totalLovelace) / 1_000_000).toFixed(2)} tADA). At least ~2 tADA is needed to build a min-UTxO self-transfer plus transaction fee.`
        );
    }

    lucid.selectWallet.fromAddress(targetChangeAddress, utxos);

    const metadata = buildProvenanceMetadata(eventRecord, productRecord);
    const txSignBuilder = await lucid
        .newTx()
        .pay.ToAddress(targetChangeAddress, { lovelace: 1_000_000n })
        .attachMetadata(CRYPTO_METADATA_LABEL, metadata)
        .complete({ changeAddress: targetChangeAddress });

    const txJson = txSignBuilder.toJSON();
    const feeLovelace = txJson?.body?.fee ? String(txJson.body.fee) : null;

    return {
        unsignedTxCbor: txSignBuilder.toCBOR(),
        txHash: txSignBuilder.toHash(),
        feeLovelace,
        metadataLabel: CRYPTO_METADATA_LABEL,
        metadata,
        dataHash: eventRecord.event_hash,
        signerAddress: primaryAddress,
        changeAddress: targetChangeAddress,
        selectedUtxoCount: utxos.length
    };
}

function metadatumJsonToPlainValue(node) {
    if (node === null || node === undefined || typeof node !== "object") {
        return node;
    }
    if (Object.prototype.hasOwnProperty.call(node, "string")) return node.string;
    if (Object.prototype.hasOwnProperty.call(node, "int")) {
        const n = Number(node.int);
        return Number.isSafeInteger(n) ? n : String(node.int);
    }
    if (Object.prototype.hasOwnProperty.call(node, "bytes")) return node.bytes;
    if (Array.isArray(node.list)) {
        return node.list.map(metadatumJsonToPlainValue);
    }
    if (Array.isArray(node.map)) {
        const out = {};
        for (const entry of node.map) {
            const key = String(metadatumJsonToPlainValue(entry.k));
            out[key] = metadatumJsonToPlainValue(entry.v);
        }
        return out;
    }
    return node;
}

async function verifyUnsignedTxMetadata(unsignedTxCbor, expectedEvent) {
    const { CML } = await loadLucidModule();
    let tx;
    try {
        tx = CML.Transaction.from_cbor_hex(String(unsignedTxCbor));
    } catch {
        throw new Error("Malformed unsigned transaction CBOR.");
    }

    const auxData = tx.auxiliary_data();
    if (!auxData) {
        throw new Error("Transaction is missing Cardano auxiliary metadata (label 4820).");
    }

    const metadata = auxData.metadata();
    const datum = metadata ? metadata.get(BigInt(CRYPTO_METADATA_LABEL)) : null;
    if (!datum) {
        throw new Error(`Transaction is missing TrustTrace metadata under label ${CRYPTO_METADATA_LABEL}.`);
    }

    const rawDecoded = JSON.parse(datum.to_json());
    const decoded = metadatumJsonToPlainValue(rawDecoded);
    if (decoded?.app !== "TrustTrace") {
        throw new Error("Transaction metadata app identifier must be TrustTrace.");
    }
    if (expectedEvent) {
        if (decoded?.hash !== expectedEvent.event_hash) {
            throw new Error("Transaction metadata hash does not match the target supply-chain event.");
        }
        if (expectedEvent.batch_id && decoded?.batch !== truncateUtf8Bytes(expectedEvent.batch_id, 64)) {
            throw new Error("Transaction metadata batch ID does not match the target product batch.");
        }
        if (expectedEvent.event_type && decoded?.type !== truncateUtf8Bytes(expectedEvent.event_type, 64)) {
            throw new Error("Transaction metadata event type does not match the target supply-chain event.");
        }
        const expectedPrev = truncateUtf8Bytes(expectedEvent.previous_hash || "GENESIS", 64);
        if (decoded?.prev !== expectedPrev) {
            throw new Error("Transaction metadata previous_hash does not match the target supply-chain event.");
        }
    }
    return decoded;
}

async function assembleAndSubmitTransaction({
    unsignedTxCbor,
    witnessSetHex,
    expectedEvent = null,
    lucidInstance = null
}) {
    if (!unsignedTxCbor || !witnessSetHex) {
        throw new Error("Both unsignedTxCbor and witnessSetHex are required.");
    }

    await verifyUnsignedTxMetadata(unsignedTxCbor, expectedEvent);

    const lucid = lucidInstance || (await getLucidInstance());
    let txSigned;
    try {
        txSigned = await lucid
            .fromTx(unsignedTxCbor)
            .assemble([witnessSetHex])
            .complete();
    } catch (err) {
        throw new Error(err?.message || "Invalid transaction CBOR or wallet signature witness set.");
    }

    const signedCbor = txSigned.toCBOR();
    const expectedHash = txSigned.toHash();
    const submittedHash = await lucid.config().provider.submitTx(signedCbor);

    return {
        txHash: submittedHash || expectedHash,
        explorerUrl: getTxExplorerUrl(submittedHash || expectedHash)
    };
}

async function inspectOnChainTransaction(txHash) {
    if (!txHash) {
        return { found: false, status: "NOT_ANCHORED" };
    }

    const txResp = await fetchBlockfrost(`/txs/${txHash}`);
    if (txResp.status === 404) {
        return {
            found: false,
            status: "PENDING",
            txHash,
            explorerUrl: getTxExplorerUrl(txHash)
        };
    }

    if (!txResp.ok) {
        throw new Error(`Demeter Blockfrost returned HTTP ${txResp.status} checking transaction ${txHash}`);
    }

    const txData = await txResp.json();
    let metadataItems = [];
    const metaResp = await fetchBlockfrost(`/txs/${txHash}/metadata`);
    if (metaResp.ok) {
        metadataItems = await metaResp.json();
    }

    const labelEntry = Array.isArray(metadataItems)
        ? metadataItems.find((m) => String(m.label) === String(CRYPTO_METADATA_LABEL))
        : null;

    return {
        found: true,
        status: "CONFIRMED",
        txHash,
        blockHash: txData.block || null,
        blockHeight: txData.block_height ?? null,
        slot: txData.slot ?? null,
        blockTime: txData.block_time ? new Date(txData.block_time * 1000).toISOString() : null,
        metadataLabel: CRYPTO_METADATA_LABEL,
        onChainMetadata: labelEntry ? labelEntry.json_metadata : null,
        explorerUrl: getTxExplorerUrl(txHash)
    };
}

module.exports = {
    CRYPTO_METADATA_LABEL,
    getTxExplorerUrl,
    getLucidInstance,
    validatePreprodAddress,
    collectAllowedWalletAddresses,
    extractUtxoDetailsFromCbors,
    resolveWalletPreprodUtxos,
    verifyPreprodWallet,
    buildProvenanceMetadata,
    prepareAnchorTransaction,
    assembleAndSubmitTransaction,
    inspectOnChainTransaction
};
