const test = require("node:test");
const assert = require("node:assert/strict");
const {
    ALLOWED_EVENT_TYPES,
    computeCanonicalEventHash,
    computeProductCommitmentHash,
    verifyEventIntegrity
} = require("../src/utils/hashing");

test("ALLOWED_EVENT_TYPES includes all 5 required supply-chain stages", () => {
    assert.deepEqual(ALLOWED_EVENT_TYPES, [
        "PRODUCT_CREATED",
        "PRODUCT_PROCESSED",
        "PRODUCT_SHIPPED",
        "PRODUCT_RECEIVED",
        "PRODUCT_INSPECTED"
    ]);
});

test("computeCanonicalEventHash is deterministic and trims whitespace", () => {
    const ts = "2026-12-11T10:00:00.000Z";
    const a = computeCanonicalEventHash({
        batchId: "CT-001",
        eventType: "PRODUCT_INSPECTED",
        location: "Matale, Sri Lanka",
        organization: "Rovexa QA",
        notes: "Moisture 11%",
        eventTimestamp: ts,
        previousHash: "GENESIS"
    });
    const b = computeCanonicalEventHash({
        batchId: " CT-001 ",
        eventType: "PRODUCT_INSPECTED",
        location: " Matale, Sri Lanka ",
        organization: "Rovexa QA",
        notes: "Moisture 11% ",
        eventTimestamp: ts,
        previousHash: "GENESIS"
    });

    assert.equal(a.hash, b.hash);
    assert.equal(a.hash.length, 64);
});

test("verifyEventIntegrity detects tampering in event fields and broken hash chains", () => {
    const ts1 = "2026-12-11T10:00:00.000Z";
    const ts2 = "2026-12-11T11:00:00.000Z";

    const e1Hash = computeCanonicalEventHash({
        batchId: "TEST-01",
        eventType: "PRODUCT_CREATED",
        location: "Matale",
        organization: "Farm A",
        notes: "Harvested",
        eventTimestamp: ts1,
        previousHash: "GENESIS"
    }).hash;

    const e2Hash = computeCanonicalEventHash({
        batchId: "TEST-01",
        eventType: "PRODUCT_SHIPPED",
        location: "Colombo",
        organization: "Shipper B",
        notes: "Loaded",
        eventTimestamp: ts2,
        previousHash: e1Hash
    }).hash;

    const e1Row = {
        event_type: "PRODUCT_CREATED",
        location: "Matale",
        organization: "Farm A",
        notes: "Harvested",
        event_timestamp: ts1,
        previous_hash: "GENESIS",
        event_hash: e1Hash,
        hash_version: "v2"
    };

    const e2Row = {
        event_type: "PRODUCT_SHIPPED",
        location: "Colombo",
        organization: "Shipper B",
        notes: "Loaded",
        event_timestamp: ts2,
        previous_hash: e1Hash,
        event_hash: e2Hash,
        hash_version: "v2"
    };

    // Valid chain
    assert.equal(verifyEventIntegrity(e1Row, "TEST-01", "GENESIS").integrityValid, true);
    assert.equal(verifyEventIntegrity(e2Row, "TEST-01", e1Hash).integrityValid, true);

    // Tamper with e1 location in database
    const tamperedE1 = { ...e1Row, location: "Tampered City" };
    const tamperedCheck = verifyEventIntegrity(tamperedE1, "TEST-01", "GENESIS");
    assert.equal(tamperedCheck.integrityValid, false);
    assert.equal(tamperedCheck.hashMatches, false);

    // Tamper with predecessor hash
    const brokenChainCheck = verifyEventIntegrity(e2Row, "TEST-01", "deadbeef".repeat(8));
    assert.equal(brokenChainCheck.integrityValid, false);
    assert.equal(brokenChainCheck.chainMatches, false);
});

test("verifyEventIntegrity handles v1-legacy events honestly without false errors", () => {
    const legacyRow = {
        event_type: "PRODUCT_CREATED",
        location: "Matale, Sri Lanka",
        organization: "Producer",
        notes: "Legacy",
        event_timestamp: null,
        previous_hash: null,
        event_hash: "4def75e2065472e072a350ff8b19239076abe77433cb605998281fcf3acc9cd2",
        hash_version: "v1-legacy"
    };

    const res = verifyEventIntegrity(legacyRow, "CT-001", "GENESIS");
    assert.equal(res.recomputable, false);
    assert.equal(res.integrityValid, null);
});

test("computeProductCommitmentHash is consistent across NULL, decimal, timestamp, and Unicode normalizations", () => {
    // 1. Decimal quantities & Date vs ISO/timezone-offset timestamps
    const fromJsInput = computeProductCommitmentHash({
        batch_id: "CT-001",
        product_name: "Ceylon Cinnamon",
        origin: "Matale, Sri Lanka",
        description: "Premium quality Ceylon cinnamon",
        quantity: 100,
        unit: "kg",
        created_at: "2026-12-11T06:11:14.000+05:30"
    });
    const fromTiDbRow = computeProductCommitmentHash({
        batch_id: "CT-001",
        product_name: "Ceylon Cinnamon",
        origin: "Matale, Sri Lanka",
        description: "Premium quality Ceylon cinnamon",
        quantity: "100.00",
        unit: "kg",
        created_at: new Date("2026-12-11T00:41:14.000Z")
    });
    assert.equal(fromJsInput.hash, fromTiDbRow.hash);
    assert.equal(fromTiDbRow.hash.length, 64);

    // 2. NULL vs undefined vs empty string normalization
    const withNulls = computeProductCommitmentHash({
        batch_id: "TE-004",
        product_name: "Organic Tea",
        origin: "Nuwara Eliya, Sri Lanka",
        description: null,
        quantity: null,
        unit: null,
        created_at: new Date("2026-12-11T01:38:02.000Z")
    });
    const withUndefinedAndEmpty = computeProductCommitmentHash({
        batch_id: "TE-004",
        product_name: "Organic Tea",
        origin: "Nuwara Eliya, Sri Lanka",
        description: "",
        quantity: undefined,
        unit: "   ",
        created_at: "2026-12-11T01:38:02.000Z"
    });
    assert.equal(withNulls.hash, withUndefinedAndEmpty.hash);

    // 3. Unicode NFC vs NFD normalization + Sinhala/Tamil/accented characters
    const nfc = computeProductCommitmentHash({
        batch_id: "UNI-01",
        product_name: "Ceylon Café — කුරුඳු",
        origin: "Mātalē, Sri Lanka",
        description: "Grade Á1",
        quantity: "12.5",
        unit: "kg",
        created_at: "2026-12-11T00:00:00.000Z"
    });
    const nfd = computeProductCommitmentHash({
        batch_id: "UNI-01",
        product_name: "Ceylon Cafe\u0301 — කුරුඳු",
        origin: "Ma\u0304tale\u0304, Sri Lanka",
        description: "Grade A\u03011",
        quantity: 12.5,
        unit: "kg",
        created_at: "2026-12-11T00:00:00.000Z"
    });
    assert.equal(nfc.hash, nfd.hash);

    // 4. Changing any field changes the commitment hash
    const altered = computeProductCommitmentHash({
        batch_id: "CT-001",
        product_name: "Ceylon Cinnamon",
        origin: "Matale, Sri Lanka",
        description: "Premium quality Ceylon cinnamon",
        quantity: "100.01",
        unit: "kg",
        created_at: "2026-12-11T00:41:14.000Z"
    });
    assert.notEqual(fromTiDbRow.hash, altered.hash);
});
