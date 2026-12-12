const crypto = require("crypto");

const ALLOWED_EVENT_TYPES = [
    "PRODUCT_CREATED",
    "PRODUCT_PROCESSED",
    "PRODUCT_SHIPPED",
    "PRODUCT_RECEIVED",
    "PRODUCT_INSPECTED"
];

/**
 * Builds a deterministic canonical object for SHA-256 hashing.
 * Keys are in fixed alphabetical order so JSON.stringify output is reproducible.
 */
function buildCanonicalEventPayload({
    batchId,
    eventType,
    location,
    organization,
    notes,
    eventTimestamp,
    previousHash
}) {
    return {
        batch_id: String(batchId).trim(),
        event_timestamp: String(eventTimestamp).trim(),
        event_type: String(eventType).trim(),
        hash_version: "v2",
        location: String(location || "").trim(),
        notes: notes ? String(notes).trim() : "",
        organization: String(organization || "").trim(),
        previous_hash: previousHash ? String(previousHash).trim() : "GENESIS"
    };
}

function computeCanonicalEventHash(fields) {
    const payload = buildCanonicalEventPayload(fields);
    const serialized = JSON.stringify(payload);
    const hash = crypto.createHash("sha256").update(serialized, "utf8").digest("hex");
    return { hash, payload, serialized };
}

function normalizeProductString(val) {
    if (val === null || val === undefined) return "";
    return String(val).trim().normalize("NFC");
}

/**
 * Builds a deterministic canonical object for product identity commitment hashing.
 * Keys are sorted alphabetically and quantity/created_at/Unicode are normalized to match TiDB storage.
 */
function buildCanonicalProductPayload({
    batch_id,
    product_name,
    origin,
    description,
    quantity,
    unit,
    created_at
}) {
    const normalizedQty =
        quantity !== null && quantity !== undefined && quantity !== ""
            ? Number(quantity).toFixed(2)
            : "";
    const normalizedCreatedAt = created_at
        ? new Date(created_at).toISOString()
        : "";

    return {
        batch_id: normalizeProductString(batch_id),
        created_at: normalizedCreatedAt,
        description: normalizeProductString(description),
        origin: normalizeProductString(origin),
        product_name: normalizeProductString(product_name),
        quantity: normalizedQty,
        unit: normalizeProductString(unit),
        version: "v1"
    };
}

function computeProductCommitmentHash(productFields) {
    const payload = buildCanonicalProductPayload(productFields);
    const serialized = JSON.stringify(payload);
    const hash = crypto.createHash("sha256").update(serialized, "utf8").digest("hex");
    return { hash, payload, serialized };
}

/**
 * Verifies a stored event row against its canonical SHA-256 hash and chain predecessor.
 */
function verifyEventIntegrity(eventRow, batchId, expectedPreviousHash) {
    const expectedPrev = expectedPreviousHash || "GENESIS";

    if (eventRow.hash_version === "v1-legacy" || !eventRow.event_timestamp) {
        return {
            hashVersion: eventRow.hash_version || "v1-legacy",
            recomputable: false,
            hashMatches: null,
            chainMatches: null,
            recomputedHash: null,
            integrityValid: null,
            reason: "Legacy event created before deterministic timestamp storage (v1-legacy)."
        };
    }

    const { hash: recomputedHash } = computeCanonicalEventHash({
        batchId,
        eventType: eventRow.event_type,
        location: eventRow.location,
        organization: eventRow.organization,
        notes: eventRow.notes,
        eventTimestamp: eventRow.event_timestamp,
        previousHash: eventRow.previous_hash || "GENESIS"
    });

    const hashMatches = recomputedHash === eventRow.event_hash;
    const chainMatches = (eventRow.previous_hash || "GENESIS") === expectedPrev;

    let reason = "Canonical SHA-256 hash and hash-chain link verified.";
    if (!hashMatches && !chainMatches) {
        reason = "Event data hash mismatch AND hash-chain link broken.";
    } else if (!hashMatches) {
        reason = "Stored event fields no longer match the SHA-256 event hash (possible tampering).";
    } else if (!chainMatches) {
        reason = "Previous event hash link does not match the preceding event in this batch.";
    }

    return {
        hashVersion: "v2",
        recomputable: true,
        hashMatches,
        chainMatches,
        recomputedHash,
        integrityValid: hashMatches && chainMatches,
        reason
    };
}

module.exports = {
    ALLOWED_EVENT_TYPES,
    buildCanonicalEventPayload,
    computeCanonicalEventHash,
    buildCanonicalProductPayload,
    computeProductCommitmentHash,
    verifyEventIntegrity
};
