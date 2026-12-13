const test = require("node:test");
const assert = require("node:assert/strict");
const { appendAuditLog } = require("../src/services/auditService");

function createAuditStore() {
    const state = {
        head: "GENESIS",
        logs: [],
        nextId: 1
    };
    let lockOwner = null;
    const waiters = [];
    let nextConnectionId = 1;

    function release(connection) {
        if (lockOwner !== connection.id) return;
        const next = waiters.shift();
        if (next) {
            lockOwner = next.id;
            next.resolve();
        } else {
            lockOwner = null;
        }
    }

    function createConnection() {
        const connection = {
            id: nextConnectionId++,
            async beginTransaction() {},
            async query(sql, params = []) {
                const clean = sql.replace(/\s+/g, " ").trim();
                if (/^SELECT last_entry_hash FROM audit_chain_state WHERE chain_id = 1 FOR UPDATE$/i.test(clean)) {
                    if (lockOwner && lockOwner !== connection.id) {
                        await new Promise((resolve) => waiters.push({ id: connection.id, resolve }));
                    } else {
                        lockOwner = connection.id;
                    }
                    return state.head === null ? [[]] : [[{ last_entry_hash: state.head }]];
                }
                if (/^INSERT INTO audit_logs\b/i.test(clean)) {
                    const [
                        user_id, organization_id, user_email, organization_name, action,
                        resource_type, resource_id, result, details_json, previous_log_hash, entry_hash
                    ] = params;
                    state.logs.push({
                        id: state.nextId++,
                        user_id,
                        organization_id,
                        user_email,
                        organization_name,
                        action,
                        resource_type,
                        resource_id,
                        result,
                        details_json,
                        previous_log_hash,
                        entry_hash
                    });
                    return [{ insertId: state.nextId - 1 }];
                }
                if (/^UPDATE audit_chain_state SET last_entry_hash = \? WHERE chain_id = 1$/i.test(clean)) {
                    state.head = params[0];
                    return [{ affectedRows: 1 }];
                }
                throw new Error(`Unexpected audit SQL: ${clean}`);
            },
            async commit() {
                release(connection);
            },
            async rollback() {
                release(connection);
            },
            release() {
                release(connection);
            }
        };
        return connection;
    }

    return { state, createConnection };
}

test("audit appends serialize from an empty chain head", async () => {
    const store = createAuditStore();
    const append = async (id) => {
        const connection = store.createConnection();
        await connection.beginTransaction();
        try {
            await appendAuditLog(
                connection,
                { id, email: `user-${id}@test.invalid` },
                { id: 10, name: "Test Organization" },
                "TEST_ACTION",
                "test",
                id,
                { id }
            );
            await connection.commit();
        } catch (error) {
            await connection.rollback();
            throw error;
        } finally {
            connection.release();
        }
    };

    await Promise.all([append(1), append(2)]);

    assert.equal(store.state.logs.length, 2);
    assert.equal(store.state.logs.filter((log) => log.previous_log_hash === "GENESIS").length, 1);
    assert.equal(store.state.logs[1].previous_log_hash, store.state.logs[0].entry_hash);
    assert.equal(store.state.head, store.state.logs[1].entry_hash);
});

test("audit appends fail closed when the chain-head row is missing", async () => {
    const store = createAuditStore();
    store.state.head = null;
    const connection = store.createConnection();

    await assert.rejects(
        () => appendAuditLog(
            connection,
            { id: 1, email: "user@test.invalid" },
            { id: 10, name: "Test Organization" },
            "TEST_ACTION",
            "test",
            1,
            {}
        ),
        /Audit chain head is not initialized/
    );
    assert.equal(store.state.logs.length, 0);
    connection.release();
});
