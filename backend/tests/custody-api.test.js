const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const express = require("express");
const jwt = require("jsonwebtoken");

process.env.JWT_SECRET = "offline-custody-api-test-secret";

const state = {
    users: [],
    organizations: [],
    members: [],
    products: [],
    transfers: [],
    events: [],
    blockchainRecords: [],
    auditLogs: [],
    auditChainHead: "GENESIS",
    notifications: [],
    nextTransferId: 1,
    nextEventId: 1,
    nextBlockchainId: 1,
    hasTxStateColumn: true
};

let nextConnectionId = 1;
const lockOwners = new Map();
const lockWaiters = new Map();
let cardanoPrepareCalls = 0;
let cardanoSubmitCalls = 0;

function resetState() {
    state.users = [
        { id: 1, name: "Source Admin", email: "source-admin@test.invalid", role: "PRODUCER", organization_id: 10 },
        { id: 2, name: "Source Member", email: "source-member@test.invalid", role: "PRODUCER", organization_id: 10 },
        { id: 3, name: "Destination Admin", email: "destination-admin@test.invalid", role: "PROCESSOR", organization_id: 20 },
        { id: 4, name: "Other Admin", email: "other-admin@test.invalid", role: "DISTRIBUTOR", organization_id: 30 },
        { id: 5, name: "Platform Admin", email: "platform-admin@test.invalid", role: "ADMIN", organization_id: null },
        { id: 6, name: "Destination Admin Two", email: "destination-admin-two@test.invalid", role: "PROCESSOR", organization_id: 20 },
        { id: 7, name: "Suspended Org Admin", email: "suspended-admin@test.invalid", role: "PRODUCER", organization_id: 40 },
        { id: 8, name: "Destination Member", email: "destination-member@test.invalid", role: "PROCESSOR", organization_id: 20 }
    ];
    state.organizations = [
        { id: 10, name: "Source Org", status: "ACTIVE" },
        { id: 20, name: "Destination Org", status: "ACTIVE" },
        { id: 30, name: "Other Org", status: "ACTIVE" },
        { id: 40, name: "Suspended Org", status: "SUSPENDED" }
    ];
    state.members = [
        { user_id: 1, organization_id: 10, member_role: "ORG_ADMIN", status: "ACTIVE" },
        { user_id: 2, organization_id: 10, member_role: "PRODUCER", status: "ACTIVE" },
        { user_id: 3, organization_id: 20, member_role: "ORG_ADMIN", status: "ACTIVE" },
        { user_id: 4, organization_id: 30, member_role: "ORG_ADMIN", status: "ACTIVE" },
        { user_id: 6, organization_id: 20, member_role: "ORG_ADMIN", status: "ACTIVE" },
        { user_id: 7, organization_id: 40, member_role: "ORG_ADMIN", status: "ACTIVE" },
        { user_id: 8, organization_id: 20, member_role: "PROCESSOR", status: "ACTIVE" }
    ];
    state.products = [
        {
            id: 100,
            batch_id: "BATCH_1",
            product_name: "Ceylon Tea",
            origin: "Nuwara Eliya",
            description: null,
            quantity: 5,
            unit: "kg",
            created_by: 1,
            organization_id: 10,
            current_custody_org_id: 10,
            created_at: new Date("2025-01-01T00:00:00.000Z")
        },
        {
            id: 101,
            batch_id: "LEGACY_1",
            product_name: "Legacy Product",
            origin: "Unknown",
            organization_id: null,
            current_custody_org_id: null,
            created_at: new Date("2025-01-02T00:00:00.000Z")
        },
        {
            id: 102,
            batch_id: "BATCH_2",
            product_name: "Cinnamon",
            origin: "Matale",
            organization_id: 10,
            current_custody_org_id: 10,
            created_at: new Date("2025-01-03T00:00:00.000Z")
        },
        {
            id: 103,
            batch_id: "BATCH_3",
            product_name: "Pepper",
            origin: "Galle",
            organization_id: 10,
            current_custody_org_id: 10,
            created_at: new Date("2025-01-04T00:00:00.000Z")
        }
    ];
    state.transfers = [];
    state.events = [{
        id: 500,
        product_id: 101,
        event_type: "PRODUCT_PROCESSED",
        location: "Test Facility",
        organization: "Source Org",
        notes: null,
        event_timestamp: "2025-01-01T00:00:00.000Z",
        previous_hash: "GENESIS",
        event_hash: "a".repeat(64),
        hash_version: "v2",
        created_by: 2,
        created_at: new Date("2025-01-01T00:00:00.000Z")
    }];
    state.blockchainRecords = [];
    state.auditLogs = [];
    state.auditChainHead = "GENESIS";
    state.notifications = [];
    state.nextTransferId = 1;
    state.nextEventId = 501;
    state.nextBlockchainId = 1;
    cardanoPrepareCalls = 0;
    cardanoSubmitCalls = 0;
    lockOwners.clear();
    lockWaiters.clear();
}

function acquireLock(connection, key) {
    const owner = lockOwners.get(key);
    if (!owner || owner === connection.id) {
        lockOwners.set(key, connection.id);
        connection.locks.add(key);
        return Promise.resolve();
    }

    return new Promise((resolve) => {
        const waiters = lockWaiters.get(key) || [];
        waiters.push(() => {
            lockOwners.set(key, connection.id);
            connection.locks.add(key);
            resolve();
        });
        lockWaiters.set(key, waiters);
    });
}

function releaseLocks(connection) {
    for (const key of connection.locks) {
        if (lockOwners.get(key) !== connection.id) continue;
        const waiters = lockWaiters.get(key) || [];
        const next = waiters.shift();
        if (next) {
            lockWaiters.set(key, waiters);
            next();
        } else {
            lockOwners.delete(key);
            lockWaiters.delete(key);
        }
    }
    connection.locks.clear();
}

function result(rows) {
    return [rows];
}

async function mockQuery(sql, params = [], connection = null) {
    const clean = sql.replace(/\s+/g, " ").trim();

    if (/FROM users u LEFT JOIN organizations o/i.test(clean)) {
        const user = state.users.find((row) => row.id === Number(params[0]));
        if (!user) return result([]);
        const organization = state.organizations.find((row) => row.id === user.organization_id);
        const member = state.members.find(
            (row) => row.user_id === user.id && row.organization_id === user.organization_id
        );
        return result([{
            id: user.id,
            name: user.name,
            email: user.email,
            role: user.role,
            organization: organization?.name || "",
            organization_id: user.organization_id,
            organization_record_id: organization?.id || null,
            organization_name: organization?.name || null,
            organization_status: organization?.status || null,
            org_type: "PRODUCER",
            member_role: member?.member_role || null,
            membership_status: member?.status || null
        }]);
    }

    if (/^SELECT id, name, status FROM organizations WHERE id = \? LIMIT 1 FOR UPDATE$/i.test(clean)) {
        if (connection) await acquireLock(connection, `organization:${params[0]}`);
        const organization = state.organizations.find((row) => row.id === Number(params[0]));
        return result(organization ? [{ ...organization }] : []);
    }

    if (/FROM users u INNER JOIN organization_members om/i.test(clean)) {
        if (connection) await acquireLock(connection, `member:${params[1]}:${params[0]}`);
        const user = state.users.find((row) => row.id === Number(params[1]));
        const member = state.members.find(
            (row) => row.user_id === Number(params[1]) && row.organization_id === Number(params[0])
        );
        const organization = state.organizations.find((row) => row.id === Number(params[0]));
        if (!user || !member || user.organization_id !== Number(params[2])) return result([]);
        return result([{
            id: user.id,
            email: user.email,
            role: user.role,
            member_role: member.member_role,
            membership_status: member.status,
            organization_status: organization?.status || null
        }]);
    }

    if (/^SELECT id, batch_id, organization_id, current_custody_org_id FROM products WHERE batch_id = \? LIMIT 1 FOR UPDATE$/i.test(clean)) {
        const product = state.products.find((row) => row.batch_id === params[0]);
        if (connection && product) await acquireLock(connection, `product:${product.id}`);
        return result(product ? [{ ...product }] : []);
    }

    if (/FROM products WHERE batch_id = \? LIMIT 1 FOR UPDATE/i.test(clean)) {
        const product = state.products.find((row) => row.batch_id === params[0]);
        if (connection && product) await acquireLock(connection, `product:${product.id}`);
        return result(product ? [{
            ...product,
            effective_custody_org_id:
                product.current_custody_org_id ?? product.organization_id
        }] : []);
    }

    if (/^SELECT id, batch_id, organization_id, current_custody_org_id FROM products WHERE id = \? LIMIT 1 FOR UPDATE$/i.test(clean)) {
        const product = state.products.find((row) => row.id === Number(params[0]));
        if (connection && product) await acquireLock(connection, `product:${product.id}`);
        return result(product ? [{ ...product }] : []);
    }

    if (/^SELECT product_id FROM custody_transfers WHERE id = \? LIMIT 1$/i.test(clean)) {
        const transfer = state.transfers.find((row) => row.id === Number(params[0]));
        return result(transfer ? [{ product_id: transfer.product_id }] : []);
    }

    if (/FROM custody_transfers WHERE id = \? AND product_id = \? LIMIT 1 FOR UPDATE/i.test(clean)) {
        if (connection) await acquireLock(connection, `transfer:${params[0]}`);
        const transfer = state.transfers.find(
            (row) => row.id === Number(params[0]) && row.product_id === Number(params[1])
        );
        return result(transfer ? [{ ...transfer }] : []);
    }

    if (/FROM custody_transfers WHERE product_id = \? AND status = \? LIMIT 1 FOR UPDATE/i.test(clean)) {
        const transfer = state.transfers.find(
            (row) => row.product_id === Number(params[0]) && row.status === params[1]
        );
        return result(transfer ? [{ id: transfer.id }] : []);
    }

    if (/^INSERT INTO custody_transfers\b/i.test(clean)) {
        const [product_id, batch_id, from_organization_id, from_user_id,
            to_organization_id, transfer_location, notes, status] = params;
        const row = {
            id: state.nextTransferId++,
            product_id,
            batch_id,
            from_organization_id,
            from_user_id,
            to_organization_id,
            to_user_id: null,
            transfer_location,
            notes,
            status,
            initiated_event_id: null,
            accepted_event_id: null,
            initiated_at: new Date(),
            responded_at: null
        };
        state.transfers.push(row);
        if (connection) connection.wrote = true;
        return [{ insertId: row.id }];
    }

    if (/^UPDATE products SET current_custody_org_id = \?/i.test(clean)) {
        const [destinationId, productId, sourceId] = params;
        const product = state.products.find((row) => row.id === Number(productId));
        if (!product || (product.current_custody_org_id ?? product.organization_id) !== Number(sourceId)) {
            return [{ affectedRows: 0 }];
        }
        product.current_custody_org_id = Number(destinationId);
        if (connection) connection.wrote = true;
        return [{ affectedRows: 1 }];
    }

    if (/^UPDATE custody_transfers SET status = \?/i.test(clean)) {
        const [status, to_user_id, transferId, previousStatus] = params;
        const transfer = state.transfers.find(
            (row) => row.id === Number(transferId) && row.status === previousStatus
        );
        if (!transfer) return [{ affectedRows: 0 }];
        transfer.status = status;
        transfer.to_user_id = to_user_id;
        transfer.responded_at = new Date();
        if (connection) connection.wrote = true;
        return [{ affectedRows: 1 }];
    }

    if (/^INSERT INTO notifications\b/i.test(clean)) {
        const [organization_id, category, title, message, resource_id] = params;
        state.notifications.push({
            id: state.notifications.length + 1,
            organization_id,
            category,
            title,
            message,
            resource_type: "custody_transfer",
            resource_id
        });
        if (connection) connection.wrote = true;
        return [{ insertId: state.notifications.length }];
    }

    if (/^SELECT last_entry_hash FROM audit_chain_state WHERE chain_id = 1 FOR UPDATE$/i.test(clean)) {
        if (connection) await acquireLock(connection, "audit-chain-head");
        return result([{ last_entry_hash: state.auditChainHead }]);
    }

    if (/^INSERT INTO audit_logs\b/i.test(clean)) {
        const [
            user_id, organization_id, user_email, organization_name, action,
            resource_type, resource_id, auditResult, details_json, previous_log_hash, entry_hash
        ] = params;
        state.auditLogs.push({
            id: state.auditLogs.length + 1,
            user_id,
            organization_id,
            user_email,
            organization_name,
            action,
            resource_type,
            resource_id,
            result: auditResult,
            details_json,
            previous_log_hash,
            entry_hash
        });
        if (connection) connection.wrote = true;
        return [{ insertId: state.auditLogs.length }];
    }

    if (/^UPDATE audit_chain_state SET last_entry_hash = \? WHERE chain_id = 1$/i.test(clean)) {
        state.auditChainHead = params[0];
        if (connection) connection.wrote = true;
        return [{ affectedRows: 1 }];
    }

    if (/FROM custody_transfers ct/i.test(clean)) {
        let rows = [...state.transfers];
        if (/WHERE ct\.id = \?/i.test(clean)) {
            rows = rows.filter((row) => row.id === Number(params[0]));
        } else if (/WHERE ct\.from_organization_id = \?/i.test(clean)) {
            rows = rows.filter((row) => row.from_organization_id === Number(params[0]));
        } else if (/WHERE ct\.to_organization_id = \?/i.test(clean)) {
            rows = rows.filter((row) => row.to_organization_id === Number(params[0]));
        }
        return result(rows.map((row) => ({
            ...row,
            from_organization_name: state.organizations.find((org) => org.id === row.from_organization_id)?.name || null,
            to_organization_name: state.organizations.find((org) => org.id === row.to_organization_id)?.name || null
        })));
    }

    if (/^INSERT INTO products\b/i.test(clean)) {
        const [batch_id, product_name, origin, description, quantity, unit, created_by,
            organization_id, current_custody_org_id] = params;
        const row = {
            id: Math.max(...state.products.map((product) => product.id)) + 1,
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
        if (connection) connection.wrote = true;
        return [{ insertId: row.id }];
    }

    if (/FROM products p LEFT JOIN users u ON p\.created_by = u\.id WHERE p\.batch_id = \?/i.test(clean)) {
        const product = state.products.find((row) => row.batch_id === params[0]);
        if (!product) return result([]);
        const user = state.users.find((row) => row.id === product.created_by);
        return result([{
            ...product,
            created_by_name: user?.name || null,
            created_by_org: state.organizations.find((org) => org.id === product.organization_id)?.name || null
        }]);
    }

    if (/^SELECT event_hash FROM product_events WHERE product_id = \? ORDER BY/i.test(clean)) {
        const event = state.events
            .filter((row) => row.product_id === Number(params[0]))
            .sort((left, right) => right.id - left.id)[0];
        return result(event ? [{ event_hash: event.event_hash }] : []);
    }

    if (/^INSERT INTO product_events\b/i.test(clean)) {
        const [product_id, event_type, location, organization, notes,
            event_timestamp, previous_hash, event_hash, created_by] = params;
        const event = {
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
        state.events.push(event);
        if (connection) connection.wrote = true;
        return [{ insertId: event.id }];
    }

    if (/^SELECT \* FROM product_events WHERE id = \?$/i.test(clean)) {
        const event = state.events.find((row) => row.id === Number(params[0]));
        return result(event ? [{ ...event }] : []);
    }

    if (/FROM product_events pe INNER JOIN products p ON pe\.product_id = p\.id WHERE pe\.id = \?/i.test(clean)) {
        const event = state.events.find((row) => row.id === Number(params[0]));
        const product = state.products.find((row) => row.id === event?.product_id);
        if (!event || !product) return result([]);
        return result([{
            ...event,
            batch_id: product.batch_id,
            product_name: product.product_name,
            origin: product.origin,
            effective_custody_org_id:
                product.current_custody_org_id ?? product.organization_id
        }]);
    }

    if (/^SELECT event_hash FROM product_events WHERE product_id = \? AND \(created_at < \?/i.test(clean)) {
        return result([]);
    }

    if (/^SELECT \* FROM blockchain_records WHERE event_id = \? AND status IN/i.test(clean)) {
        return result(state.blockchainRecords.filter(
            (row) => row.event_id === Number(params[0]) && ["CONFIRMED", "PENDING"].includes(row.status)
        ));
    }

    if (/^SELECT 1 FROM INFORMATION_SCHEMA\.COLUMNS/i.test(clean)) {
        return result(state.hasTxStateColumn ? [{ 1: 1 }] : []);
    }

    if (/^INSERT INTO blockchain_records\b/i.test(clean)) {
        const [product_id, event_id, data_hash, previous_hash, transaction_hash,
            signer_address, tx_state, submitted_by] = params;
        state.blockchainRecords.push({
            id: state.nextBlockchainId++,
            product_id,
            event_id,
            data_hash,
            previous_hash,
            transaction_hash,
            signer_address,
            tx_state,
            status: "PENDING"
        });
        if (connection) connection.wrote = true;
        return [{ insertId: state.nextBlockchainId - 1 }];
    }

    throw new Error(`Unhandled mock SQL query in custody-api.test.js: ${clean}`);
}

const dbModulePath = require.resolve("../src/config/db");
const pool = {
    query: (sql, params) => mockQuery(sql, params),
    getConnection: async () => {
    const connection = {
        id: nextConnectionId++,
        locks: new Set(),
        wrote: false,
        async query(sql, params) {
            return mockQuery(sql, params, connection);
        },
        async beginTransaction() {},
        async commit() {
            releaseLocks(connection);
        },
        async rollback() {
            releaseLocks(connection);
        },
        release() {
            releaseLocks(connection);
        }
    };
    return connection;
    }
};
require.cache[dbModulePath] = {
    id: dbModulePath,
    filename: dbModulePath,
    loaded: true,
    exports: { pool }
};

const cardanoService = require("../src/services/cardanoService");
cardanoService.prepareAnchorTransaction = async () => {
    cardanoPrepareCalls += 1;
    return { unsignedTxCbor: "offline-unsigned-transaction" };
};
cardanoService.assembleAndSubmitTransaction = async () => {
    cardanoSubmitCalls += 1;
    return { txHash: "b".repeat(64), explorerUrl: "https://offline.invalid/tx" };
};
const hashing = require("../src/utils/hashing");
hashing.verifyEventIntegrity = () => ({ integrityValid: true });

const app = express();
app.use(express.json());
app.use("/api/products", require("../src/routes/productRoutes"));
app.use("/api/products", require("../src/routes/eventRoutes"));
app.use("/api/blockchain", require("../src/routes/blockchainRoutes"));
app.use("/api/custody-transfers", require("../src/routes/custodyTransferRoutes"));

let server;
let baseUrl;

test.before(async () => {
    resetState();
    await new Promise((resolve) => {
        server = http.createServer(app);
        server.listen(0, "127.0.0.1", () => {
            baseUrl = `http://127.0.0.1:${server.address().port}`;
            resolve();
        });
    });
});

test.after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
});

function authHeader(userId) {
    const token = jwt.sign(
        { id: userId, role: "STALE_CLIENT_ROLE", organization_id: 999 },
        process.env.JWT_SECRET
    );
    return { Authorization: `Bearer ${token}` };
}

async function request(path, { userId, method = "GET", body } = {}) {
    const headers = { ...authHeader(userId) };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch(`${baseUrl}${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    });
    return { response, body: await response.json() };
}

async function createTransfer(userId = 1, batchId = "BATCH_1", toOrganizationId = 20) {
    return request(`/api/products/${batchId}/custody-transfers`, {
        userId,
        method: "POST",
        body: {
            to_organization_id: toOrganizationId,
            transfer_location: "Receiving dock",
            notes: "Seal intact"
        }
    });
}

test("custody transfer initiation validates custodian, destination, duplicate requests, audit, and notifications", async () => {
    resetState();

    const memberDenied = await createTransfer(2);
    assert.equal(memberDenied.response.status, 403);

    const crossOrgDenied = await createTransfer(4);
    assert.equal(crossOrgDenied.response.status, 403);

    const suspendedDestination = await createTransfer(1, "BATCH_1", 40);
    assert.equal(suspendedDestination.response.status, 409);

    const created = await createTransfer();
    assert.equal(created.response.status, 201);
    assert.equal(created.body.transfer.status, "PENDING_ACCEPTANCE");
    assert.equal(created.body.transfer.from_organization_id, 10);
    assert.equal(created.body.transfer.to_organization_id, 20);
    assert.equal(state.products[0].current_custody_org_id, 10);
    assert.equal(state.transfers.length, 1);

    const duplicate = await createTransfer();
    assert.equal(duplicate.response.status, 409);
    assert.equal(state.transfers.length, 1);

    assert.equal(state.auditLogs.length, 1);
    assert.equal(state.auditLogs[0].action, "CUSTODY_TRANSFER_INITIATED");
    assert.equal(state.auditLogs[0].organization_id, 10);
    assert.equal(JSON.parse(state.auditLogs[0].details_json).new_status, "PENDING_ACCEPTANCE");
    assert.equal(state.notifications.length, 1);
    assert.equal(state.notifications[0].organization_id, 20);
    assert.equal(state.notifications[0].resource_type, "custody_transfer");
});

test("incoming, outgoing, and detail endpoints remain organization-scoped with platform-admin read access", async () => {
    resetState();
    const { body: created } = await createTransfer();

    const outgoing = await request("/api/custody-transfers/outgoing", { userId: 2 });
    assert.equal(outgoing.response.status, 200);
    assert.equal(outgoing.body.transfers.length, 1);

    const incoming = await request("/api/custody-transfers/incoming", { userId: 3 });
    assert.equal(incoming.response.status, 200);
    assert.equal(incoming.body.transfers[0].id, created.transfer.id);

    const crossOrgDetails = await request(`/api/custody-transfers/${created.transfer.id}`, { userId: 4 });
    assert.equal(crossOrgDetails.response.status, 403);

    const platformAdminDetails = await request(`/api/custody-transfers/${created.transfer.id}`, { userId: 5 });
    assert.equal(platformAdminDetails.response.status, 200);

    const platformAdminList = await request("/api/custody-transfers/outgoing", { userId: 5 });
    assert.equal(platformAdminList.response.status, 403);
});

test("acceptance transfers current custody only; rejection and cancellation preserve history", async () => {
    resetState();
    const { body: acceptedTransfer } = await createTransfer();
    const nonAdminAcceptance = await request(
        `/api/custody-transfers/${acceptedTransfer.transfer.id}/accept`,
        { userId: 8, method: "POST", body: {} }
    );
    assert.equal(nonAdminAcceptance.response.status, 403);
    const platformAdminAcceptance = await request(
        `/api/custody-transfers/${acceptedTransfer.transfer.id}/accept`,
        { userId: 5, method: "POST", body: {} }
    );
    assert.equal(platformAdminAcceptance.response.status, 403);
    const nonAdminCancellation = await request(
        `/api/custody-transfers/${acceptedTransfer.transfer.id}/cancel`,
        { userId: 2, method: "POST", body: {} }
    );
    assert.equal(nonAdminCancellation.response.status, 403);

    const accepted = await request(`/api/custody-transfers/${acceptedTransfer.transfer.id}/accept`, {
        userId: 3,
        method: "POST",
        body: {}
    });
    assert.equal(accepted.response.status, 200);
    assert.equal(accepted.body.transfer.status, "ACCEPTED");
    assert.equal(state.products[0].organization_id, 10);
    assert.equal(state.products[0].current_custody_org_id, 20);
    assert.equal(state.transfers[0].to_user_id, 3);

    const secondAccept = await request(`/api/custody-transfers/${acceptedTransfer.transfer.id}/accept`, {
        userId: 6,
        method: "POST",
        body: {}
    });
    assert.equal(secondAccept.response.status, 409);

    const { body: rejectedTransfer } = await createTransfer(1, "BATCH_2", 30);
    const rejected = await request(`/api/custody-transfers/${rejectedTransfer.transfer.id}/reject`, {
        userId: 4,
        method: "POST",
        body: { reason: "Packaging is damaged" }
    });
    assert.equal(rejected.response.status, 200);
    assert.equal(rejected.body.transfer.status, "REJECTED");
    assert.equal(state.products.find((product) => product.id === 102).current_custody_org_id, 10);
    assert.equal(state.transfers[1].notes, "Seal intact");
    const rejectionAudit = state.auditLogs.find((entry) => entry.action === "CUSTODY_TRANSFER_REJECTED");
    assert.equal(JSON.parse(rejectionAudit.details_json).reason, "Packaging is damaged");

    const { body: cancelledTransfer } = await createTransfer(1, "BATCH_3", 20);
    const cancelled = await request(`/api/custody-transfers/${cancelledTransfer.transfer.id}/cancel`, {
        userId: 1,
        method: "POST",
        body: { reason: "Dispatch postponed" }
    });
    assert.equal(cancelled.response.status, 200);
    assert.equal(cancelled.body.transfer.status, "CANCELLED");
    assert.equal(state.products.find((product) => product.id === 103).current_custody_org_id, 10);
    assert.equal(state.transfers.length, 3);
    assert.equal(state.auditLogs.length, 6);
    assert.equal(state.notifications.length, 6);
    assert.equal(state.auditLogs[1].previous_log_hash, state.auditLogs[0].entry_hash);
});

test("concurrent initiation and acceptance serialize on the product row", async () => {
    resetState();
    const initiations = await Promise.all([createTransfer(), createTransfer()]);
    assert.deepEqual(initiations.map((item) => item.response.status).sort(), [201, 409]);
    assert.equal(state.transfers.length, 1);

    const transferId = state.transfers[0].id;
    const acceptances = await Promise.all([
        request(`/api/custody-transfers/${transferId}/accept`, { userId: 3, method: "POST", body: {} }),
        request(`/api/custody-transfers/${transferId}/accept`, { userId: 6, method: "POST", body: {} })
    ]);
    assert.deepEqual(acceptances.map((item) => item.response.status).sort(), [200, 409]);
    assert.equal(state.products[0].current_custody_org_id, 20);
    const publicProduct = await request("/api/products/BATCH_1", { userId: 5 });
    assert.equal(publicProduct.response.status, 200);
    assert.equal(publicProduct.body.product.organization_id, 10);
    assert.equal(publicProduct.body.product.current_custody_org_id, 20);
    assert.equal(state.transfers[0].status, "ACCEPTED");
    assert.equal(state.auditLogs.filter((entry) => entry.action === "CUSTODY_TRANSFER_ACCEPTED").length, 1);
});

test("new product registration ignores client organization IDs and sets origin and custody from database context", async () => {
    resetState();
    const created = await request("/api/products", {
        userId: 1,
        method: "POST",
        body: {
            batch_id: "CLIENT_ORG_TEST",
            product_name: "Test Product",
            origin: "Test Origin",
            organization_id: 30,
            current_custody_org_id: 30
        }
    });
    assert.equal(created.response.status, 201);
    const product = state.products.find((row) => row.batch_id === "CLIENT_ORG_TEST");
    assert.equal(product.organization_id, 10);
    assert.equal(product.current_custody_org_id, 10);
});

test("event and blockchain authorization follow effective custody and reject legacy products with no custodian", async () => {
    resetState();
    const legacyEventBody = {
        event_type: "PRODUCT_INSPECTED",
        location: "Test Facility",
        organization: "Source Org"
    };

    const legacyEvent = await request("/api/products/LEGACY_1/events", {
        userId: 2,
        method: "POST",
        body: legacyEventBody
    });
    assert.equal(legacyEvent.response.status, 403);

    const legacyPrepare = await request("/api/blockchain/prepare", {
        userId: 2,
        method: "POST",
        body: { eventId: 500, walletAddress: "offline-address" }
    });
    assert.equal(legacyPrepare.response.status, 403);

    const legacySubmit = await request("/api/blockchain/submit", {
        userId: 2,
        method: "POST",
        body: { eventId: 500, unsignedTxCbor: "offline", witnessSetHex: "offline" }
    });
    assert.equal(legacySubmit.response.status, 403);

    const adminLegacyEvent = await request("/api/products/LEGACY_1/events", {
        userId: 5,
        method: "POST",
        body: { ...legacyEventBody, organization: "Platform Admin" }
    });
    assert.equal(adminLegacyEvent.response.status, 403);
    const adminLegacyPrepare = await request("/api/blockchain/prepare", {
        userId: 5,
        method: "POST",
        body: { eventId: 500, walletAddress: "offline-address" }
    });
    assert.equal(adminLegacyPrepare.response.status, 403);
    const adminLegacySubmit = await request("/api/blockchain/submit", {
        userId: 5,
        method: "POST",
        body: { eventId: 500, unsignedTxCbor: "offline", witnessSetHex: "offline" }
    });
    assert.equal(adminLegacySubmit.response.status, 403);
    assert.equal(cardanoPrepareCalls, 0);
    assert.equal(cardanoSubmitCalls, 0);

    const pending = await createTransfer();
    const accepted = await request(`/api/custody-transfers/${pending.body.transfer.id}/accept`, {
        userId: 3,
        method: "POST",
        body: {}
    });
    assert.equal(accepted.response.status, 200);

    const oldCustodianEvent = await request("/api/products/BATCH_1/events", {
        userId: 1,
        method: "POST",
        body: legacyEventBody
    });
    assert.equal(oldCustodianEvent.response.status, 403);

    const newCustodianEvent = await request("/api/products/BATCH_1/events", {
        userId: 3,
        method: "POST",
        body: { ...legacyEventBody, organization: "Destination Org" }
    });
    assert.equal(newCustodianEvent.response.status, 201);
    const newEvent = state.events.find((event) => event.id === newCustodianEvent.body.event.id);

    const prepared = await request("/api/blockchain/prepare", {
        userId: 3,
        method: "POST",
        body: { eventId: newEvent.id, walletAddress: "offline-address" }
    });
    assert.equal(prepared.response.status, 200);
    assert.equal(cardanoPrepareCalls, 1);

    const submitted = await request("/api/blockchain/submit", {
        userId: 3,
        method: "POST",
        body: { eventId: newEvent.id, unsignedTxCbor: "offline", witnessSetHex: "offline" }
    });
    assert.equal(submitted.response.status, 201);
    assert.equal(cardanoSubmitCalls, 1);
    assert.equal(state.blockchainRecords.length, 1);
});
