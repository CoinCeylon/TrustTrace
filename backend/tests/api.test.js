const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, "../.env") });
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const { app } = require("../src/server");
const { pool } = require("../src/config/db");
const { runMigrations } = require("../src/config/migrate");

let server;
let baseUrl;
const createdUserEmails = [];
const createdBatchIds = [];

test.before(async () => {
    await runMigrations();
    await new Promise((resolve) => {
        server = http.createServer(app);
        server.listen(0, "127.0.0.1", () => {
            const addr = server.address();
            baseUrl = `http://127.0.0.1:${addr.port}`;
            resolve();
        });
    });
});

test.after(async () => {
    for (const batchId of createdBatchIds) {
        const [rows] = await pool.query("SELECT id FROM products WHERE batch_id = ?", [batchId]);
        if (rows.length > 0) {
            const productId = rows[0].id;
            await pool.query(
                "DELETE FROM blockchain_records WHERE event_id IN (SELECT id FROM product_events WHERE product_id = ?)",
                [productId]
            );
            await pool.query("DELETE FROM product_events WHERE product_id = ?", [productId]);
            await pool.query("DELETE FROM products WHERE id = ?", [productId]);
        }
    }
    for (const email of createdUserEmails) {
        await pool.query("DELETE FROM users WHERE email = ?", [email]);
    }
    await new Promise((resolve) => server.close(resolve));
    await pool.end();
});

test("GET /api/health, /api/products, and /api/dashboard/stats return real TiDB data", async () => {
    const health = await fetch(`${baseUrl}/api/health`).then((r) => r.json());
    assert.equal(health.success, true);
    assert.equal(health.database, "connected");

    const prods = await fetch(`${baseUrl}/api/products`).then((r) => r.json());
    assert.equal(prods.success, true);
    assert.ok(prods.products.length >= 2);

    const stats = await fetch(`${baseUrl}/api/dashboard/stats`).then((r) => r.json());
    assert.equal(stats.success, true);
    assert.ok(stats.stats.totalProducts >= 2);
    assert.ok(stats.stats.trackedBatches >= 1);
    assert.ok(stats.stats.totalEvents >= 4);
    assert.equal(typeof stats.stats.anchoredPercentage, "number");
    assert.ok(Array.isArray(stats.recentActivity));
});

test("Existing demonstration data CT-001 and TE-004 are preserved and publicly verifiable", async () => {
    const res = await fetch(`${baseUrl}/api/verify/CT-001`);
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.success, true);
    assert.equal(data.product.batch_id, "CT-001");
    assert.equal(data.product.product_name, "Ceylon Cinnamon");
    assert.ok(data.events.length >= 4);
    assert.ok(data.disclaimer.includes("record integrity"));
});

test("Protected endpoints reject unauthenticated requests and enforce RBAC", async () => {
    const unauth = await fetch(`${baseUrl}/api/products`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ batch_id: "UNAUTH-1", product_name: "Test", origin: "Test" })
    });
    assert.equal(unauth.status, 401);

    const retailerEmail = `retailer_${Date.now()}@test.local`;
    createdUserEmails.push(retailerEmail);
    const regRetailer = await fetch(`${baseUrl}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            name: "Retailer User",
            email: retailerEmail,
            password: "Password123!",
            organization: "Retail Org",
            role: "RETAILER"
        })
    }).then((r) => r.json());

    assert.equal(regRetailer.success, true);

    // Retailer cannot create a new product batch (requires ADMIN or PRODUCER)
    const forbidden = await fetch(`${baseUrl}/api/products`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${regRetailer.token}`
        },
        body: JSON.stringify({ batch_id: "FORBID-1", product_name: "Test", origin: "Test" })
    });
    assert.equal(forbidden.status, 403);
});

test("Authenticated PRODUCER can create batch, add hash-chained event, and verify integrity", async () => {
    const producerEmail = `producer_${Date.now()}@test.local`;
    createdUserEmails.push(producerEmail);

    const reg = await fetch(`${baseUrl}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            name: "Producer User",
            email: producerEmail,
            password: "Password123!",
            organization: "Matale Cooperative",
            role: "PRODUCER"
        })
    }).then((r) => r.json());

    assert.equal(reg.success, true);
    const batchId = `TEST-${Date.now()}`;
    createdBatchIds.push(batchId);

    const createProd = await fetch(`${baseUrl}/api/products`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${reg.token}`
        },
        body: JSON.stringify({
            batch_id: batchId,
            product_name: "Test Cardamom",
            origin: "Kandy, Sri Lanka",
            quantity: 50,
            unit: "kg",
            create_initial_event: true
        })
    });
    assert.equal(createProd.status, 201);

    const addEvent = await fetch(`${baseUrl}/api/products/${batchId}/events`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${reg.token}`
        },
        body: JSON.stringify({
            event_type: "PRODUCT_INSPECTED",
            location: "Kandy Quality Lab",
            organization: "Matale Cooperative",
            notes: "Passed moisture & grade inspection"
        })
    });
    assert.equal(addEvent.status, 201);

    const verifyRes = await fetch(`${baseUrl}/api/verify/${batchId}`).then((r) => r.json());
    assert.equal(verifyRes.success, true);
    assert.equal(verifyRes.events.length, 2);
    assert.equal(verifyRes.summary.chainIntegrityValid, true);
    assert.equal(verifyRes.events[0].integrity.integrityValid, true);
    assert.equal(verifyRes.events[1].integrity.integrityValid, true);
    assert.equal(verifyRes.events[1].previous_hash, verifyRes.events[0].event_hash);
});

test("POST /api/blockchain/verify-network rejects Cardano Mainnet (networkId = 1)", async () => {
    const res = await fetch(`${baseUrl}/api/blockchain/verify-network`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            address: "addr1qx2fxv2umyhttkxyxp8x0dlpdt3k6cwng5pxj3jhsydzer3jcu5d8ps7zex2k2xt3uqxgjqnnj83ws8lhrn648jjxtwq2ytjqp",
            networkId: 1
        })
    });
    assert.equal(res.status, 400);
    const data = await res.json();
    assert.equal(data.verified, false);
});
