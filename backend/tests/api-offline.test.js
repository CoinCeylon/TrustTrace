const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const jwt = require("jsonwebtoken");

require("dotenv").config = () => ({ parsed: {} });
process.env.JWT_SECRET = process.env.JWT_SECRET || "offline-test-jwt-secret-key-32-chars";
process.env.DISABLE_RATE_LIMIT = "true";
process.env.CARDANO_BLOCKFROST_URL = process.env.CARDANO_BLOCKFROST_URL || "https://cardano-preprod.example.invalid/api/v0";
process.env.DEMETER_API_KEY = process.env.DEMETER_API_KEY || "offline-mock-demeter-key";

const { pool } = require("../src/config/db");
const { computeCanonicalEventHash } = require("../src/utils/hashing");
const { hasBlockchainTxStateColumn } = require("../src/services/verificationService");

// Build an isolated in-memory state + SQL query router before loading server.js routes
const state = {
    nextUserId: 1,
    nextProductId: 1,
    nextEventId: 1,
    nextBcId: 1,
    hasTxStateColumn: false,
    users: [],
    organizations: [],
    organizationMembers: [],
    products: [],
    productEvents: [],
    blockchainRecords: []
};

function resetState() {
    state.nextUserId = 1;
    state.nextProductId = 1;
    state.nextEventId = 1;
    state.nextBcId = 1;
    state.hasTxStateColumn = false;
    state.users = [];
    state.organizations = [];
    state.organizationMembers = [];
    state.products = [];
    state.productEvents = [];
    state.blockchainRecords = [];
}

function assignUserToOrganization(userId, organizationId, name, memberRole) {
    const user = state.users.find((row) => row.id === userId);
    user.organization_id = organizationId;
    user.organization = name;
    state.organizations.push({
        id: organizationId,
        name,
        status: "ACTIVE",
        org_type: memberRole
    });
    state.organizationMembers.push({
        user_id: userId,
        organization_id: organizationId,
        member_role: memberRole,
        status: "ACTIVE"
    });
}

function bcRank(status) {
    if (status === "CONFIRMED") return 0;
    if (status === "PENDING") return 1;
    return 2;
}

async function mockQuery(sql, params = []) {
    const clean = sql.replace(/\s+/g, " ").trim();

    if (/^SELECT 1$/i.test(clean)) {
        return [[{ 1: 1 }]];
    }

    // Auth queries
    if (/^INSERT INTO users\b/i.test(clean)) {
        const [name, email, password_hash, role, organization] = params;
        if (state.users.some((u) => u.email === email)) {
            const err = new Error("Duplicate entry");
            err.code = "ER_DUP_ENTRY";
            throw err;
        }
        const row = {
            id: state.nextUserId++,
            name,
            email,
            password_hash,
            role,
            organization,
            organization_id: null,
            wallet_address: null,
            created_at: new Date()
        };
        state.users.push(row);
        return [{ insertId: row.id }];
    }

    if (/FROM users WHERE email = \?/i.test(clean)) {
        const found = state.users.filter((u) => u.email === params[0]);
        return [found.slice(0, 1)];
    }

    if (/FROM users WHERE id = \?/i.test(clean)) {
        const found = state.users.filter((u) => u.id === Number(params[0]));
        return [found.slice(0, 1)];
    }

    if (/FROM users u LEFT JOIN organizations o/i.test(clean)) {
        const found = state.users.find((u) => u.id === Number(params[0]));
        if (!found) return [[]];
        const organization = state.organizations.find((o) => o.id === found.organization_id);
        const membership = state.organizationMembers.find(
            (m) => m.user_id === found.id && m.organization_id === found.organization_id
        );
        return [[{
            id: found.id,
            name: found.name,
            email: found.email,
            role: found.role,
            organization: found.organization,
            organization_id: found.organization_id,
            organization_record_id: organization?.id || null,
            organization_name: organization?.name || null,
            organization_status: organization?.status || null,
            org_type: organization?.org_type || null,
            member_role: membership?.member_role || null,
            membership_status: membership?.status || null
        }]];
    }

    // Products queries
    if (/^INSERT INTO products\b/i.test(clean)) {
        const [
            batch_id,
            product_name,
            origin,
            description,
            quantity,
            unit,
            created_by,
            organization_id,
            current_custody_org_id
        ] = params;
        if (state.products.some((p) => p.batch_id === batch_id)) {
            const err = new Error("Duplicate entry");
            err.code = "ER_DUP_ENTRY";
            throw err;
        }
        const row = {
            id: state.nextProductId++,
            batch_id,
            product_name,
            origin,
            description,
            quantity,
            unit,
            created_by,
            organization_id,
            current_custody_org_id,
            created_at: new Date()
        };
        state.products.push(row);
        return [{ insertId: row.id }];
    }

    if (/FROM products p LEFT JOIN users u ON p\.created_by = u\.id ORDER BY/i.test(clean)) {
        const rows = [...state.products]
            .sort((a, b) => b.id - a.id)
            .map((p) => {
                const u = state.users.find((x) => x.id === p.created_by);
                return { ...p, created_by_name: u?.name || null };
            });
        return [rows];
    }

    if (/FROM products p LEFT JOIN users u ON p\.created_by = u\.id WHERE p\.batch_id = \?/i.test(clean)) {
        const p = state.products.find((x) => x.batch_id === params[0]);
        if (!p) return [[]];
        const u = state.users.find((x) => x.id === p.created_by);
        return [[{ ...p, created_by_name: u?.name || null, created_by_org: u?.organization || null }]];
    }

    if (/FROM products WHERE batch_id = \?/i.test(clean)) {
        const found = state.products.filter((p) => p.batch_id === params[0]);
        return [found.slice(0, 1).map((product) => ({
            ...product,
            effective_custody_org_id:
                product.current_custody_org_id ?? product.organization_id
        }))];
    }

    if (/^SELECT COUNT\(\*\) AS totalProducts FROM products$/i.test(clean)) {
        return [[{ totalProducts: state.products.length }]];
    }

    // Events queries
    if (/^SELECT id, product_id, event_type FROM product_events/i.test(clean)) {
        return [[...state.productEvents].sort((a, b) => a.id - b.id)];
    }

    if (/^SELECT id, product_id FROM product_events$/i.test(clean)) {
        return [[...state.productEvents].map((e) => ({ id: e.id, product_id: e.product_id }))];
    }

    if (/SELECT event_hash FROM product_events WHERE product_id = \? AND \(created_at < \?/i.test(clean)) {
        const [productId, , , currentId] = params;
        const prev = state.productEvents
            .filter((e) => e.product_id === productId && e.id < currentId)
            .sort((a, b) => b.id - a.id);
        return [prev.slice(0, 1).map((e) => ({ event_hash: e.event_hash }))];
    }

    if (/SELECT event_hash FROM product_events WHERE product_id = \? ORDER BY/i.test(clean)) {
        const prev = state.productEvents
            .filter((e) => e.product_id === params[0])
            .sort((a, b) => b.id - a.id);
        return [prev.slice(0, 1).map((e) => ({ event_hash: e.event_hash }))];
    }

    if (/^INSERT INTO product_events\b/i.test(clean)) {
        let row;
        if (clean.includes("'PRODUCT_CREATED'")) {
            const [product_id, location, organization, notes, event_timestamp, event_hash, created_by] = params;
            row = {
                id: state.nextEventId++,
                product_id,
                event_type: "PRODUCT_CREATED",
                location,
                organization,
                notes,
                event_timestamp,
                previous_hash: "GENESIS",
                event_hash,
                hash_version: "v2",
                created_by,
                created_at: new Date()
            };
        } else {
            const [product_id, event_type, location, organization, notes, event_timestamp, previous_hash, event_hash, created_by] = params;
            row = {
                id: state.nextEventId++,
                product_id,
                event_type,
                location,
                organization,
                notes,
                event_timestamp,
                previous_hash,
                event_hash,
                hash_version: "v2",
                created_by,
                created_at: new Date()
            };
        }
        state.productEvents.push(row);
        return [{ insertId: row.id }];
    }

    if (/^SELECT \* FROM product_events WHERE id = \?$/i.test(clean)) {
        return [state.productEvents.filter((e) => e.id === Number(params[0]))];
    }

    if (/FROM product_events pe LEFT JOIN users u ON pe\.created_by = u\.id WHERE pe\.product_id = \?/i.test(clean)) {
        const rows = state.productEvents
            .filter((e) => e.product_id === params[0])
            .sort((a, b) => a.id - b.id)
            .map((e) => {
                const u = state.users.find((x) => x.id === e.created_by);
                return { ...e, recorded_by_name: u?.name || null, recorded_by_role: u?.role || null };
            });
        return [rows];
    }

    if (/FROM product_events pe INNER JOIN products p ON pe\.product_id = p\.id WHERE pe\.id = \?/i.test(clean)) {
        const ev = state.productEvents.find((e) => e.id === Number(params[0]));
        if (!ev) return [[]];
        const p = state.products.find((x) => x.id === ev.product_id);
        return [[{
            ...ev,
            batch_id: p.batch_id,
            product_name: p.product_name,
            origin: p.origin,
            effective_custody_org_id:
                p.current_custody_org_id ?? p.organization_id
        }]];
    }

    if (/FROM product_events pe INNER JOIN products p ON pe\.product_id = p\.id ORDER BY/i.test(clean)) {
        const rows = [...state.productEvents]
            .sort((a, b) => b.id - a.id)
            .slice(0, 8)
            .map((e) => {
                const p = state.products.find((x) => x.id === e.product_id);
                return { ...e, batch_id: p?.batch_id, product_name: p?.product_name };
            });
        return [rows];
    }

    // Blockchain records queries
    if (/FROM blockchain_records WHERE status = 'PENDING'/i.test(clean)) {
        return [state.blockchainRecords.filter((b) => b.status === "PENDING").sort((a, b) => b.id - a.id).slice(0, 10)];
    }

    if (/FROM blockchain_records WHERE event_id = \? AND status IN \('CONFIRMED', 'PENDING'\)/i.test(clean)) {
        const rows = state.blockchainRecords
            .filter((b) => b.event_id === Number(params[0]) && (b.status === "CONFIRMED" || b.status === "PENDING"))
            .sort((a, b) => b.id - a.id);
        return [rows.slice(0, 1)];
    }

    if (/FROM blockchain_records WHERE event_id IN/i.test(clean)) {
        const eventIds = new Set(state.productEvents.filter((e) => e.product_id === params[0]).map((e) => e.id));
        const rows = state.blockchainRecords
            .filter((b) => eventIds.has(b.event_id))
            .sort((a, b) => bcRank(a.status) - bcRank(b.status) || b.id - a.id);
        return [rows];
    }

    if (/FROM blockchain_records ORDER BY CASE WHEN status/i.test(clean)) {
        const rows = [...state.blockchainRecords]
            .sort((a, b) => bcRank(a.status) - bcRank(b.status) || b.id - a.id);
        return [rows];
    }

    if (/FROM INFORMATION_SCHEMA\.COLUMNS\b/i.test(clean) && /blockchain_records/i.test(clean) && /tx_state/i.test(clean)) {
        return [state.hasTxStateColumn ? [{ 1: 1 }] : []];
    }

    if (/^UPDATE blockchain_records SET status = 'CONFIRMED'/i.test(clean)) {
        const hasTxStateUpdate = /tx_state = 'CONFIRMED'/i.test(clean);
        const [blockHash, blockHeight, slot, idOrTx] = params;
        for (const r of state.blockchainRecords) {
            if (/WHERE id = \?/i.test(clean) ? r.id === Number(idOrTx) : r.transaction_hash === idOrTx) {
                r.status = "CONFIRMED";
                if (hasTxStateUpdate) r.tx_state = "CONFIRMED";
                r.block_hash = blockHash;
                r.block_height = blockHeight;
                r.slot = slot;
            }
        }
        return [{ affectedRows: 1 }];
    }

    if (/^INSERT INTO blockchain_records\b/i.test(clean)) {
        const hasTxStateInsert = /\btx_state\b/i.test(clean);
        const [product_id, event_id, data_hash, previous_hash, transaction_hash, signer_address] = params;
        const submitted_by = hasTxStateInsert ? params[7] : params[6];
        const row = {
            id: state.nextBcId++,
            product_id,
            event_id,
            data_hash,
            previous_hash,
            transaction_hash,
            network: "Cardano Preprod",
            metadata_label: 4820,
            signer_address,
            status: "PENDING",
            ...(hasTxStateInsert ? { tx_state: params[6] } : {}),
            block_hash: null,
            block_height: null,
            slot: null,
            confirmed_at: null,
            error_message: null,
            submitted_by,
            created_at: new Date()
        };
        state.blockchainRecords.push(row);
        return [{ insertId: row.id }];
    }

    throw new Error(`Unhandled mock SQL query in api-offline.test.js: ${clean}`);
}

pool.query = mockQuery;
pool.getConnection = async () => ({
    query: mockQuery,
    async beginTransaction() {},
    async commit() {},
    async rollback() {},
    release() {}
});

const { app } = require("../src/server");

let server;
let baseUrl;

test("tx_state schema lookup propagates database errors", async () => {
    const databaseError = new Error("offline database failure");
    await assert.rejects(
        () => hasBlockchainTxStateColumn({
            async query() {
                throw databaseError;
            }
        }),
        (error) => error === databaseError
    );
});

test.before(async () => {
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
    if (server) {
        await new Promise((resolve) => server.close(resolve));
    }
    await pool.end().catch(() => {});
});

test("Offline API: auth registration, duplicate rejection, login, JWT expiry/invalid, and RBAC", async () => {
    resetState();

    // Register PRODUCER
    const reg = await fetch(`${baseUrl}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            name: "Producer One",
            email: "producer@org1.test",
            password: "Password123!",
            organization: "Org One",
            role: "PRODUCER",
            organization_id: 999,
            organization_member_role: "ADMIN"
        })
    });
    assert.equal(reg.status, 201);
    const regBody = await reg.json();
    assert.ok(regBody.token);
    assert.equal(regBody.user.organization_id, undefined);
    assert.equal(regBody.user.organization_member_role, undefined);
    assert.equal(regBody.user.password_hash, undefined);
    const registrationClaims = jwt.verify(regBody.token, process.env.JWT_SECRET);
    assert.equal(registrationClaims.role, "PRODUCER");
    assert.equal(registrationClaims.organization, "Org One");
    assert.equal(registrationClaims.organization_id, undefined);
    assert.equal(registrationClaims.organization_member_role, undefined);
    assert.equal(reg.headers.get("x-powered-by"), null);
    assert.equal(reg.headers.get("x-content-type-options"), "nosniff");
    assert.equal(reg.headers.get("x-frame-options"), "DENY");

    // Duplicate email -> 409
    const dup = await fetch(`${baseUrl}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            name: "Producer Dup",
            email: "producer@org1.test",
            password: "Password123!",
            organization: "Org One",
            role: "PRODUCER"
        })
    });
    assert.equal(dup.status, 409);

    // Self-registering as ADMIN blocked -> 400
    const adminReg = await fetch(`${baseUrl}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            name: "Bad Admin",
            email: "admin2@org1.test",
            password: "Password123!",
            organization: "Org One",
            role: "ADMIN"
        })
    });
    assert.equal(adminReg.status, 400);

    // Wrong password -> 401
    const badLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "producer@org1.test", password: "WrongPassword!" })
    });
    assert.equal(badLogin.status, 401);

    // Valid login -> 200
    const goodLogin = await fetch(`${baseUrl}/api/auth/login`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "producer@org1.test", password: "Password123!" })
    });
    assert.equal(goodLogin.status, 200);
    const loginBody = await goodLogin.json();
    assert.equal(loginBody.user.email, "producer@org1.test");
    assert.equal(loginBody.user.role, "PRODUCER");
    assert.equal(loginBody.user.password_hash, undefined);
    const loginClaims = jwt.verify(loginBody.token, process.env.JWT_SECRET);
    assert.equal(loginClaims.organization, "Org One");
    assert.equal(loginClaims.organization_id, undefined);

    // Invalid and expired JWT -> 401
    const invalidJwtRes = await fetch(`${baseUrl}/api/auth/me`, {
        headers: { Authorization: "Bearer invalid.jwt.token" }
    });

    test("Offline API: login issues organization claims only for current active membership", async () => {
        resetState();

        async function register(email, organizationName) {
            const response = await fetch(`${baseUrl}/api/auth/register`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    name: email.split("@")[0],
                    email,
                    password: "Password123!",
                    organization: organizationName,
                    role: "PRODUCER"
                })
            });
            assert.equal(response.status, 201);
            return response.json();
        }

        const activeRegistration = await register("active@org.test", "Active Organization");
        const activeUser = state.users.find((u) => u.email === "active@org.test");
        activeUser.organization_id = 101;
        state.organizations.push({
            id: 101,
            name: "Active Organization",
            status: "ACTIVE",
            org_type: "PRODUCER"
        });
        state.organizationMembers.push({
            user_id: activeUser.id,
            organization_id: 101,
            member_role: "ORG_ADMIN",
            status: "ACTIVE"
        });

        const activeLogin = await fetch(`${baseUrl}/api/auth/login`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ email: "active@org.test", password: "Password123!" })
        });
        assert.equal(activeLogin.status, 200);
        const activeBody = await activeLogin.json();
        const activeClaims = jwt.verify(activeBody.token, process.env.JWT_SECRET);
        assert.equal(activeBody.user.organization_id, 101);
        assert.equal(activeBody.user.organization_member_role, "ORG_ADMIN");
        assert.equal(activeClaims.organization_id, 101);
        assert.equal(activeClaims.organization_member_role, "ORG_ADMIN");
        assert.equal(activeBody.user.password_hash, undefined);
        assert.equal(activeRegistration.user.organization_id, undefined);

        const noOrgRegistration = await register("no-org@org.test", "Legacy Organization");
        const noOrgLogin = await fetch(`${baseUrl}/api/auth/login`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ email: "no-org@org.test", password: "Password123!" })
        });
        const noOrgBody = await noOrgLogin.json();
        const noOrgClaims = jwt.verify(noOrgBody.token, process.env.JWT_SECRET);
        assert.equal(noOrgRegistration.user.organization_id, undefined);
        assert.equal(noOrgBody.user.organization_id, undefined);
        assert.equal(noOrgClaims.organization_id, undefined);

        const inactiveRegistration = await register("inactive@org.test", "Inactive Organization");
        const inactiveUser = state.users.find((u) => u.email === "inactive@org.test");
        inactiveUser.organization_id = 102;
        state.organizations.push({
            id: 102,
            name: "Inactive Organization",
            status: "ACTIVE",
            org_type: "PRODUCER"
        });
        state.organizationMembers.push({
            user_id: inactiveUser.id,
            organization_id: 102,
            member_role: "PRODUCER",
            status: "INACTIVE"
        });

        const inactiveLogin = await fetch(`${baseUrl}/api/auth/login`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ email: "inactive@org.test", password: "Password123!" })
        });
        const inactiveBody = await inactiveLogin.json();
        const inactiveClaims = jwt.verify(inactiveBody.token, process.env.JWT_SECRET);
        assert.equal(inactiveBody.user.organization_id, undefined);
        assert.equal(inactiveClaims.organization_id, undefined);

        const suspendedRegistration = await register("suspended@org.test", "Suspended Organization");
        const suspendedUser = state.users.find((u) => u.email === "suspended@org.test");
        suspendedUser.organization_id = 103;
        state.organizations.push({
            id: 103,
            name: "Suspended Organization",
            status: "SUSPENDED",
            org_type: "PRODUCER"
        });
        state.organizationMembers.push({
            user_id: suspendedUser.id,
            organization_id: 103,
            member_role: "PRODUCER",
            status: "ACTIVE"
        });

        const suspendedLogin = await fetch(`${baseUrl}/api/auth/login`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ email: "suspended@org.test", password: "Password123!" })
        });
        const suspendedBody = await suspendedLogin.json();
        const suspendedClaims = jwt.verify(suspendedBody.token, process.env.JWT_SECRET);
        assert.equal(suspendedRegistration.user.organization_id, undefined);
        assert.equal(suspendedBody.user.organization_id, undefined);
        assert.equal(suspendedClaims.organization_id, undefined);
    });

    test("Offline API: role authorization uses current database role, not the issued JWT role", async () => {
        resetState();

        async function register(email, role) {
            const response = await fetch(`${baseUrl}/api/auth/register`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    name: "Role Test",
                    email,
                    password: "Password123!",
                    organization: "Role Test Org",
                    role
                })
            });
            assert.equal(response.status, 201);
            return response.json();
        }

        const demoted = await register("demoted@role.test", "PRODUCER");
        state.users.find((u) => u.email === "demoted@role.test").role = "RETAILER";
        const denied = await fetch(`${baseUrl}/api/products`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${demoted.token}`
            },
            body: JSON.stringify({
                batch_id: "ROLE-DENIED",
                product_name: "Test Product",
                origin: "Test"
            })
        });
        assert.equal(denied.status, 403);

        const promoted = await register("promoted@role.test", "RETAILER");
        const promotedUser = state.users.find((u) => u.email === "promoted@role.test");
        assignUserToOrganization(promotedUser.id, 201, "Promoted Organization", "PRODUCER");
        promotedUser.role = "PRODUCER";
        const allowed = await fetch(`${baseUrl}/api/products`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${promoted.token}`
            },
            body: JSON.stringify({
                batch_id: "ROLE-ALLOWED",
                product_name: "Test Product",
                origin: "Test"
            })
        });
        assert.equal(allowed.status, 201);
    });
    assert.equal(invalidJwtRes.status, 401);

    const expiredToken = jwt.sign({ id: 1, role: "PRODUCER" }, process.env.JWT_SECRET, { expiresIn: -10 });
    const expiredJwtRes = await fetch(`${baseUrl}/api/auth/me`, {
        headers: { Authorization: `Bearer ${expiredToken}` }
    });
    assert.equal(expiredJwtRes.status, 401);

    // Malformed JSON -> 400 without leaking stack
    const badJson = await fetch(`${baseUrl}/api/products`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${regBody.token}`
        },
        body: "{bad-json"
    });
    assert.equal(badJson.status, 400);
    const badJsonBody = await badJson.json();
    assert.match(badJsonBody.message, /Malformed JSON/);
});

test("Offline API: product registration, event hash chaining, org-spoof block, and tamper verification", async () => {
    resetState();

    // Register PRODUCER (Org A) & PROCESSOR (Org B)
    const prodReg = await fetch(`${baseUrl}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            name: "Alice Producer",
            email: "alice@orga.test",
            password: "Password123!",
            organization: "Org A Producers",
            role: "PRODUCER"
        })
    }).then((r) => r.json());

    const procReg = await fetch(`${baseUrl}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            name: "Bob Processor",
            email: "bob@orgb.test",
            password: "Password123!",
            organization: "Org B Processing",
            role: "PROCESSOR"
        })
    }).then((r) => r.json());

    const producer = state.users.find((user) => user.email === "alice@orga.test");
    const processor = state.users.find((user) => user.email === "bob@orgb.test");
    assignUserToOrganization(producer.id, 101, "Org A Producers", "PRODUCER");
    assignUserToOrganization(processor.id, 102, "Org B Processing", "PROCESSOR");

    // PROCESSOR cannot create a product batch (403)
    const procCreateProd = await fetch(`${baseUrl}/api/products`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${procReg.token}`
        },
        body: JSON.stringify({
            batch_id: "CT-900",
            product_name: "Ceylon Cinnamon",
            origin: "Matale"
        })
    });
    assert.equal(procCreateProd.status, 403);

    // PRODUCER creates CT-900 with initial event -> 201
    const createProd = await fetch(`${baseUrl}/api/products`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${prodReg.token}`
        },
        body: JSON.stringify({
            batch_id: "CT-900",
            product_name: "Ceylon Cinnamon",
            origin: "Matale, Sri Lanka",
            quantity: 120,
            unit: "kg",
            create_initial_event: true
        })
    });
    assert.equal(createProd.status, 201);
    assert.equal(state.products[0].organization_id, 101);

    // Duplicate batch ID -> 409
    const dupProd = await fetch(`${baseUrl}/api/products`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${prodReg.token}`
        },
        body: JSON.stringify({
            batch_id: "CT-900",
            product_name: "Ceylon Cinnamon",
            origin: "Matale, Sri Lanka"
        })
    });
    assert.equal(dupProd.status, 409);

    // Non-ADMIN organization spoofing blocked -> 403
    const spoofRes = await fetch(`${baseUrl}/api/products/CT-900/events`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${procReg.token}`
        },
        body: JSON.stringify({
            event_type: "PRODUCT_PROCESSED",
            location: "Kandy",
            organization: "Org A Producers",
            notes: "Trying to impersonate Org A"
        })
    });
    assert.equal(spoofRes.status, 403);

    // PRODUCER trying PRODUCT_SHIPPED blocked -> 403
    const wrongRoleStage = await fetch(`${baseUrl}/api/products/CT-900/events`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${prodReg.token}`
        },
        body: JSON.stringify({
            event_type: "PRODUCT_SHIPPED",
            location: "Colombo",
            organization: "Org A Producers"
        })
    });
    assert.equal(wrongRoleStage.status, 403);

    // A valid PROCESSOR cannot append an event to a product owned by Org A.
    const crossOrgEvent = await fetch(`${baseUrl}/api/products/CT-900/events`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${procReg.token}`
        },
        body: JSON.stringify({
            event_type: "PRODUCT_PROCESSED",
            location: "Kandy",
            organization: "Org B Processing",
            notes: "Graded and packed"
        })
    });
    assert.equal(crossOrgEvent.status, 403);
    assert.equal(state.productEvents.length, 1);

    // The owning producer can still append an allowed event to its product.
    const addEvt = await fetch(`${baseUrl}/api/products/CT-900/events`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${prodReg.token}`
        },
        body: JSON.stringify({
            event_type: "PRODUCT_INSPECTED",
            location: "Matale",
            organization: "Org A Producers",
            notes: "Batch inspection completed"
        })
    });
    assert.equal(addEvt.status, 201);
    const addEvtBody = await addEvt.json();
    assert.equal(addEvtBody.previousHash, state.productEvents[0].event_hash);

    const crossOrgPrepare = await fetch(`${baseUrl}/api/blockchain/prepare`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${procReg.token}`
        },
        body: JSON.stringify({
            eventId: state.productEvents[0].id,
            walletAddress: "addr_test1qz3hpe2sprufu39va9u0j7ncmlp79rrslhweevv6n9kqe0h2y3zyefsdzr8m5uth3pmg7dyqln9u7s8npvzz89jwkf0se0l2wh"
        })
    });
    assert.equal(crossOrgPrepare.status, 403);

    const crossOrgSubmit = await fetch(`${baseUrl}/api/blockchain/submit`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${procReg.token}`
        },
        body: JSON.stringify({
            eventId: state.productEvents[0].id,
            unsignedTxCbor: "offline-cbor",
            witnessSetHex: "offline-witness"
        })
    });
    assert.equal(crossOrgSubmit.status, 403);
    assert.equal(state.blockchainRecords.length, 0);

    // Verify public endpoint before tampering -> Not Yet Anchored, chain intact
    const verifyClean = await fetch(`${baseUrl}/api/verify/CT-900`).then((r) => r.json());
    assert.equal(verifyClean.success, true);
    assert.equal(verifyClean.summary.overallStatus, "Not Yet Anchored");
    assert.equal(verifyClean.summary.chainIntegrityValid, true);
    assert.equal(verifyClean.events.length, 2);

    // Nonexistent batch -> 404
    const notFound = await fetch(`${baseUrl}/api/verify/DOES-NOT-EXIST`);
    assert.equal(notFound.status, 404);

    // Tamper event #2 in DB -> prepareAnchor refuses (400) AND verify flags Verification Failed
    state.productEvents[1].notes = "TAMPERED WEIGHT";
    const prepTampered = await fetch(`${baseUrl}/api/blockchain/prepare`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${prodReg.token}`
        },
        body: JSON.stringify({
            eventId: state.productEvents[1].id,
            walletAddress: "addr_test1qz3hpe2sprufu39va9u0j7ncmlp79rrslhweevv6n9kqe0h2y3zyefsdzr8m5uth3pmg7dyqln9u7s8npvzz89jwkf0se0l2wh"
        })
    });
    assert.equal(prepTampered.status, 400);
    const prepTamperedBody = await prepTampered.json();
    assert.match(prepTamperedBody.message, /tampered or hash-broken/i);

    const verifyTampered = await fetch(`${baseUrl}/api/verify/CT-900`).then((r) => r.json());
    assert.equal(verifyTampered.summary.overallStatus, "Verification Failed");
    assert.equal(verifyTampered.summary.chainIntegrityValid, false);
});

test("Offline API: organization members cannot mutate or anchor legacy products without an organization", async () => {
    resetState();

    const registration = await fetch(`${baseUrl}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            name: "Legacy Product Member",
            email: "legacy-member@org.test",
            password: "Password123!",
            organization: "Active Member Organization",
            role: "PRODUCER"
        })
    });
    assert.equal(registration.status, 201);
    const registered = await registration.json();
    const user = state.users.find((row) => row.email === "legacy-member@org.test");
    assignUserToOrganization(user.id, 301, "Active Member Organization", "PRODUCER");

    const legacyProduct = {
        id: state.nextProductId++,
        batch_id: "LEGACY-NULL-ORG",
        product_name: "Legacy Product",
        origin: "Test Origin",
        created_by: user.id,
        organization_id: null,
        created_at: new Date()
    };
    state.products.push(legacyProduct);
    const legacyEvent = {
        id: state.nextEventId++,
        product_id: legacyProduct.id,
        event_type: "PRODUCT_CREATED",
        organization: "Legacy Organization",
        event_hash: "a".repeat(64),
        previous_hash: "GENESIS",
        created_at: new Date()
    };
    state.productEvents.push(legacyEvent);

    const eventResponse = await fetch(`${baseUrl}/api/products/${legacyProduct.batch_id}/events`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${registered.token}`
        },
        body: JSON.stringify({
            event_type: "PRODUCT_INSPECTED",
            location: "Test Location",
            organization: "Active Member Organization"
        })
    });
    assert.equal(eventResponse.status, 403);
    assert.equal(state.productEvents.length, 1);

    const prepareResponse = await fetch(`${baseUrl}/api/blockchain/prepare`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${registered.token}`
        },
        body: JSON.stringify({
            eventId: legacyEvent.id,
            walletAddress: "unused-by-denied-request"
        })
    });
    assert.equal(prepareResponse.status, 403);

    const submitResponse = await fetch(`${baseUrl}/api/blockchain/submit`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${registered.token}`
        },
        body: JSON.stringify({
            eventId: legacyEvent.id,
            unsignedTxCbor: "unused-by-denied-request",
            witnessSetHex: "unused-by-denied-request"
        })
    });
    assert.equal(submitResponse.status, 403);
    assert.equal(state.blockchainRecords.length, 0);
});

test("Offline API: product registration ignores client organization_id", async () => {
    resetState();

    const registration = await fetch(`${baseUrl}/api/auth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
            name: "Organization Producer",
            email: "context-producer@org.test",
            password: "Password123!",
            organization: "Validated Producer Organization",
            role: "PRODUCER"
        })
    });
    assert.equal(registration.status, 201);
    const registered = await registration.json();
    const user = state.users.find((row) => row.email === "context-producer@org.test");
    assignUserToOrganization(user.id, 302, "Validated Producer Organization", "PRODUCER");

    const response = await fetch(`${baseUrl}/api/products`, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${registered.token}`
        },
        body: JSON.stringify({
            batch_id: "CTX-ORG-001",
            product_name: "Context-bound Product",
            origin: "Test Origin",
            organization_id: 999
        })
    });
    assert.equal(response.status, 201);
    assert.equal(state.products.length, 1);
    assert.equal(state.products[0].organization_id, 302);
    assert.notEqual(state.products[0].organization_id, 999);
});

test("Offline API: dashboard stats and getAllProducts accurately prioritize CONFIRMED over prior FAILED retry", async () => {
    resetState();

    state.products.push({
        id: 1,
        batch_id: "CT-RETRY",
        product_name: "Ceylon Cinnamon",
        origin: "Matale",
        description: null,
        quantity: "100.00",
        unit: "kg",
        created_by: null,
        created_at: new Date()
    });

    const ts = "2026-12-12T10:00:00.000Z";
    const { hash } = computeCanonicalEventHash({
        batchId: "CT-RETRY",
        eventType: "PRODUCT_CREATED",
        location: "Matale",
        organization: "Producer Org",
        notes: "Created",
        eventTimestamp: ts,
        previousHash: "GENESIS"
    });

    state.productEvents.push({
        id: 1,
        product_id: 1,
        event_type: "PRODUCT_CREATED",
        location: "Matale",
        organization: "Producer Org",
        notes: "Created",
        event_timestamp: ts,
        previous_hash: "GENESIS",
        event_hash: hash,
        hash_version: "v2",
        created_by: null,
        created_at: new Date()
    });

    // Event had an earlier FAILED record and a later CONFIRMED retry
    state.blockchainRecords.push(
        {
            id: 1,
            product_id: 1,
            event_id: 1,
            data_hash: hash,
            previous_hash: "GENESIS",
            transaction_hash: "a".repeat(64),
            network: "Cardano Preprod",
            metadata_label: 4820,
            status: "FAILED",
            error_message: "Timeout",
            created_at: new Date()
        },
        {
            id: 2,
            product_id: 1,
            event_id: 1,
            data_hash: hash,
            previous_hash: "GENESIS",
            transaction_hash: "b".repeat(64),
            network: "Cardano Preprod",
            metadata_label: 4820,
            status: "CONFIRMED",
            block_height: 5517000,
            slot: 141320000,
            created_at: new Date()
        }
    );

    const prodsRes = await fetch(`${baseUrl}/api/products`).then((r) => r.json());
    assert.equal(prodsRes.products.length, 1);
    assert.equal(prodsRes.products[0].blockchain_status, "Verified");
    assert.equal(prodsRes.products[0].confirmed_anchors, 1);
    assert.equal(prodsRes.products[0].failed_anchors, 0);

    const statsRes = await fetch(`${baseUrl}/api/dashboard/stats`).then((r) => r.json());
    assert.equal(statsRes.stats.verifiedBatches, 1);
    assert.equal(statsRes.stats.confirmedEvents, 1);
    assert.equal(statsRes.stats.failedEvents, 0);
    assert.equal(statsRes.stats.confirmedTransactions, 1);
    assert.equal(statsRes.stats.pendingTransactions, 0);
    assert.equal(statsRes.stats.anchoredPercentage, 100);
});

test("Offline API: dashboard verifiedBatches and transaction counts across partial, pending, failed, unanchored, and multi-retry cases", async () => {
    const origFetch = global.fetch;
    global.fetch = async (url, opts) => {
        if (String(url).includes("cardano-preprod.example.invalid")) {
            return new Response(JSON.stringify({ error: "Not yet indexed" }), {
                status: 404,
                headers: { "Content-Type": "application/json" }
            });
        }
        return origFetch(url, opts);
    };

    try {
        const makeEvent = (id, productId, batchId, type) => {
            const ts = `2026-12-12T10:0${id}:00.000Z`;
            const { hash } = computeCanonicalEventHash({
                batchId,
                eventType: type,
                location: "Matale",
                organization: "Producer Org",
                notes: `Event ${id}`,
                eventTimestamp: ts,
                previousHash: "GENESIS"
            });
            return {
                id,
                product_id: productId,
                event_type: type,
                location: "Matale",
                organization: "Producer Org",
                notes: `Event ${id}`,
                event_timestamp: ts,
                previous_hash: "GENESIS",
                event_hash: hash,
                hash_version: "v2",
                created_by: null,
                created_at: new Date()
            };
        };

        // Case 1: All events confirmed -> verifiedBatches = 1
        resetState();
        state.products.push({ id: 1, batch_id: "B-ALL-CONF", product_name: "Cinnamon", origin: "Matale", created_at: new Date() });
        state.productEvents.push(
            makeEvent(1, 1, "B-ALL-CONF", "PRODUCT_CREATED"),
            makeEvent(2, 1, "B-ALL-CONF", "PRODUCT_PROCESSED")
        );
        state.blockchainRecords.push(
            { id: 1, product_id: 1, event_id: 1, transaction_hash: "1".repeat(64), status: "CONFIRMED", created_at: new Date() },
            { id: 2, product_id: 1, event_id: 2, transaction_hash: "2".repeat(64), status: "CONFIRMED", created_at: new Date() }
        );
        let stats = (await origFetch(`${baseUrl}/api/dashboard/stats`).then((r) => r.json())).stats;
        assert.equal(stats.verifiedBatches, 1);
        assert.equal(stats.confirmedEvents, 2);
        assert.equal(stats.confirmedTransactions, 2);
        assert.equal(stats.pendingTransactions, 0);

        // Case 2: One confirmed and one pending -> NOT verified
        resetState();
        state.products.push({ id: 1, batch_id: "B-CONF-PEND", product_name: "Cinnamon", origin: "Matale", created_at: new Date() });
        state.productEvents.push(
            makeEvent(1, 1, "B-CONF-PEND", "PRODUCT_CREATED"),
            makeEvent(2, 1, "B-CONF-PEND", "PRODUCT_PROCESSED")
        );
        state.blockchainRecords.push(
            { id: 1, product_id: 1, event_id: 1, transaction_hash: "1".repeat(64), status: "CONFIRMED", created_at: new Date() },
            { id: 2, product_id: 1, event_id: 2, transaction_hash: "2".repeat(64), status: "PENDING", created_at: new Date() }
        );
        stats = (await origFetch(`${baseUrl}/api/dashboard/stats`).then((r) => r.json())).stats;
        assert.equal(stats.verifiedBatches, 0);
        assert.equal(stats.confirmedEvents, 1);
        assert.equal(stats.pendingEvents, 1);
        assert.equal(stats.confirmedTransactions, 1);
        assert.equal(stats.pendingTransactions, 1);

        // Case 3: One confirmed and one unanchored -> NOT verified
        resetState();
        state.products.push({ id: 1, batch_id: "B-CONF-UNANCH", product_name: "Cinnamon", origin: "Matale", created_at: new Date() });
        state.productEvents.push(
            makeEvent(1, 1, "B-CONF-UNANCH", "PRODUCT_CREATED"),
            makeEvent(2, 1, "B-CONF-UNANCH", "PRODUCT_PROCESSED")
        );
        state.blockchainRecords.push(
            { id: 1, product_id: 1, event_id: 1, transaction_hash: "1".repeat(64), status: "CONFIRMED", created_at: new Date() }
        );
        stats = (await origFetch(`${baseUrl}/api/dashboard/stats`).then((r) => r.json())).stats;
        assert.equal(stats.verifiedBatches, 0);
        assert.equal(stats.confirmedEvents, 1);
        assert.equal(stats.unanchoredEvents, 1);
        assert.equal(stats.confirmedTransactions, 1);
        assert.equal(stats.pendingTransactions, 0);

        // Case 4: One confirmed and one failed -> NOT verified
        resetState();
        state.products.push({ id: 1, batch_id: "B-CONF-FAIL", product_name: "Cinnamon", origin: "Matale", created_at: new Date() });
        state.productEvents.push(
            makeEvent(1, 1, "B-CONF-FAIL", "PRODUCT_CREATED"),
            makeEvent(2, 1, "B-CONF-FAIL", "PRODUCT_PROCESSED")
        );
        state.blockchainRecords.push(
            { id: 1, product_id: 1, event_id: 1, transaction_hash: "1".repeat(64), status: "CONFIRMED", created_at: new Date() },
            { id: 2, product_id: 1, event_id: 2, transaction_hash: "2".repeat(64), status: "FAILED", created_at: new Date() }
        );
        stats = (await origFetch(`${baseUrl}/api/dashboard/stats`).then((r) => r.json())).stats;
        assert.equal(stats.verifiedBatches, 0);
        assert.equal(stats.confirmedEvents, 1);
        assert.equal(stats.failedEvents, 1);
        assert.equal(stats.confirmedTransactions, 1);
        assert.equal(stats.pendingTransactions, 0);

        // Case 5: Multiple retry records for the same event (CONFIRMED > PENDING > FAILED)
        // Event 1 has FAILED -> PENDING -> CONFIRMED; Event 2 has FAILED -> PENDING
        // Batch is NOT verified yet because Event 2 is still PENDING; tx counts reflect actual txs separately from event counts
        resetState();
        state.products.push({ id: 1, batch_id: "B-MULTI-RETRY", product_name: "Cinnamon", origin: "Matale", created_at: new Date() });
        state.productEvents.push(
            makeEvent(1, 1, "B-MULTI-RETRY", "PRODUCT_CREATED"),
            makeEvent(2, 1, "B-MULTI-RETRY", "PRODUCT_PROCESSED")
        );
        state.blockchainRecords.push(
            { id: 1, product_id: 1, event_id: 1, transaction_hash: "a".repeat(64), status: "FAILED", created_at: new Date() },
            { id: 2, product_id: 1, event_id: 1, transaction_hash: "b".repeat(64), status: "PENDING", created_at: new Date() },
            { id: 3, product_id: 1, event_id: 1, transaction_hash: "c".repeat(64), status: "CONFIRMED", created_at: new Date() },
            { id: 4, product_id: 1, event_id: 2, transaction_hash: "d".repeat(64), status: "FAILED", created_at: new Date() },
            { id: 5, product_id: 1, event_id: 2, transaction_hash: "e".repeat(64), status: "PENDING", created_at: new Date() }
        );
        stats = (await origFetch(`${baseUrl}/api/dashboard/stats`).then((r) => r.json())).stats;
        assert.equal(stats.verifiedBatches, 0);
        assert.equal(stats.confirmedEvents, 1);
        assert.equal(stats.pendingEvents, 1);
        assert.equal(stats.failedEvents, 0);
        assert.equal(stats.confirmedTransactions, 1);
        assert.equal(stats.pendingTransactions, 2);

        // Once Event 2's retry also confirms (with a new CONFIRMED tx), all events are confirmed -> verifiedBatches = 1
        state.blockchainRecords.push(
            { id: 6, product_id: 1, event_id: 2, transaction_hash: "f".repeat(64), status: "CONFIRMED", created_at: new Date() }
        );
        stats = (await origFetch(`${baseUrl}/api/dashboard/stats`).then((r) => r.json())).stats;
        assert.equal(stats.verifiedBatches, 1);
        assert.equal(stats.confirmedEvents, 2);
        assert.equal(stats.pendingEvents, 0);
        assert.equal(stats.failedEvents, 0);
        assert.equal(stats.confirmedTransactions, 2);
        assert.equal(stats.pendingTransactions, 2);
    } finally {
        global.fetch = origFetch;
    }
});

test("Offline API: blockchain tx confirmation updates tx_state when Phase 3 column exists and stays compatible without it", async () => {
    const origFetch = global.fetch;
    const txHash = "9".repeat(64);
    global.fetch = async (url, opts) => {
        const u = String(url);
        if (u.includes("cardano-preprod.example.invalid/api/v0/txs/") && u.endsWith("/metadata")) {
            return new Response(JSON.stringify([{ label: "4820", json_metadata: { app: "TrustTrace" } }]), {
                status: 200,
                headers: { "Content-Type": "application/json" }
            });
        }
        if (u.includes("cardano-preprod.example.invalid/api/v0/txs/")) {
            return new Response(
                JSON.stringify({ block: "blk_abc", block_height: 5518000, slot: 141330000, block_time: 1765500000 }),
                { status: 200, headers: { "Content-Type": "application/json" } }
            );
        }
        return origFetch(url, opts);
    };

    try {
        // 1. Pre-Phase-3 schema (tx_state absent)
        resetState();
        state.hasTxStateColumn = false;
        state.blockchainRecords.push({
            id: 1,
            product_id: 1,
            event_id: 1,
            transaction_hash: txHash,
            status: "PENDING"
        });

        const preRes = await origFetch(`${baseUrl}/api/blockchain/tx/${txHash}/status`).then((r) => r.json());
        assert.equal(preRes.status, "CONFIRMED");
        assert.equal(state.blockchainRecords[0].status, "CONFIRMED");
        assert.equal(state.blockchainRecords[0].tx_state, undefined);

        // 2. Post-Phase-3 schema (tx_state present)
        resetState();
        state.hasTxStateColumn = true;
        state.blockchainRecords.push({
            id: 2,
            product_id: 1,
            event_id: 1,
            transaction_hash: txHash,
            status: "PENDING",
            tx_state: "PENDING_CONFIRMATION"
        });

        const postRes = await origFetch(`${baseUrl}/api/blockchain/tx/${txHash}/status`).then((r) => r.json());
        assert.equal(postRes.status, "CONFIRMED");
        assert.equal(state.blockchainRecords[0].status, "CONFIRMED");
        assert.equal(state.blockchainRecords[0].tx_state, "CONFIRMED");
    } finally {
        global.fetch = origFetch;
    }
});
