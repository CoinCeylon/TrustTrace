const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const {
    CONFIRM_FLAG,
    REQUIRED_ENV_VARS,
    TARGET_DB_NAME,
    TARGET_HOST,
    TARGET_PORT,
    validatePhase4Environment,
    extractBaseSchemaStatements,
    createConnectionOptions,
    assertTlsPeerIdentity,
    runPhase4TestRunner
} = require("../scripts/phase4-migration-test");

const validEnv = {
    PHASE4_TEST_DB_HOST: TARGET_HOST,
    PHASE4_TEST_DB_PORT: String(TARGET_PORT),
    PHASE4_TEST_DB_USER: "local_test_user",
    PHASE4_TEST_DB_PASSWORD: "offline-test-password",
    PHASE4_TEST_DB_NAME: TARGET_DB_NAME
};

function makeSchemaSql() {
    return [
        "-- Base schema directives are intentionally filtered.",
        "CREATE DATABASE IF NOT EXISTS legacy_schema;",
        "USE legacy_schema;",
        "CREATE TABLE IF NOT EXISTS users (id INT PRIMARY KEY);",
        "CREATE TABLE IF NOT EXISTS products (id INT PRIMARY KEY);",
        "CREATE TABLE IF NOT EXISTS product_events (id INT PRIMARY KEY);",
        "CREATE TABLE IF NOT EXISTS blockchain_records (id INT PRIMARY KEY);"
    ].join("\n");
}

function makeFakeConnections({ existingDatabase = false, badServer = false, wrongSelectedDb = false } = {}) {
    const calls = [];
    const connections = [];
    const connect = async (options) => {
        calls.push({ type: "connect", options });
        const selectedDb = options.database || null;
        const connection = {
            connection: {
                stream: {
                    authorized: true,
                    getPeerCertificate: () => ({
                        subjectaltname: `IP Address:${TARGET_HOST}`
                    })
                }
            },
            async query(sql, params) {
                calls.push({ type: "query", sql, params, selectedDb });
                if (sql.includes("VERSION()")) {
                    return [[{
                        version: badServer ? "8.0.45-TiDB" : "8.0.45",
                        versionComment: badServer ? "TiDB Server" : "MySQL Community Server",
                        serverHost: "local-mysql",
                        serverPort: TARGET_PORT,
                        selectedDb: selectedDb && wrongSelectedDb ? "unexpected_schema" : selectedDb
                    }]];
                }
                if (sql.includes("INFORMATION_SCHEMA.SCHEMATA")) {
                    return [existingDatabase ? [{ SCHEMA_NAME: TARGET_DB_NAME }] : []];
                }
                if (sql === "SHOW TABLES") return [[]];
                return [[]];
            },
            async end() {
                calls.push({ type: "end", selectedDb });
            }
        };
        connections.push(connection);
        return connection;
    };
    return { calls, connections, connect };
}

test("environment validation requires all explicit variables without exposing the password", () => {
    const incompleteEnv = { ...validEnv };
    delete incompleteEnv.PHASE4_TEST_DB_PASSWORD;
    assert.throws(
        () => validatePhase4Environment(incompleteEnv),
        (error) => {
            assert.match(error.message, /PHASE4_TEST_DB_PASSWORD/);
            assert.equal(error.message.includes(validEnv.PHASE4_TEST_DB_PASSWORD), false);
            return true;
        }
    );
    assert.equal(REQUIRED_ENV_VARS.length, 5);
});

test("environment validation accepts only the fixed loopback endpoint and database", () => {
    for (const [name, value] of [
        ["PHASE4_TEST_DB_HOST", "localhost"],
        ["PHASE4_TEST_DB_PORT", "3307"],
        ["PHASE4_TEST_DB_NAME", "another_database"]
    ]) {
        assert.throws(
            () => validatePhase4Environment({ ...validEnv, [name]: value }),
            /must be exactly/
        );
    }

    const validated = validatePhase4Environment(validEnv);
    assert.equal(validated.host, TARGET_HOST);
    assert.equal(validated.port, TARGET_PORT);
    assert.equal(validated.database, TARGET_DB_NAME);
    assert.equal(validated.password, validEnv.PHASE4_TEST_DB_PASSWORD);
});

test("connection configuration requires trusted TLS and peer certificate verification", () => {
    const config = validatePhase4Environment(validEnv);
    const options = createConnectionOptions(config);
    assert.equal(options.ssl.rejectUnauthorized, true);
    assert.equal(options.ssl.verifyIdentity, true);
});

test("TLS peer identity guard rejects unauthenticated or mismatched certificates", () => {
    assert.throws(
        () => assertTlsPeerIdentity({
            connection: { stream: { authorized: false, getPeerCertificate: () => ({}) } }
        }),
        /not authenticated/
    );
    assert.throws(
        () => assertTlsPeerIdentity({
            connection: {
                stream: {
                    authorized: true,
                    getPeerCertificate: () => ({ subjectaltname: "DNS:localhost" })
                }
            }
        }),
        /does not identify/
    );
});

test("base schema extraction permits only the four core CREATE TABLE statements", () => {
    const statements = extractBaseSchemaStatements(makeSchemaSql());
    assert.equal(statements.length, 4);
    assert.ok(statements.every((statement) => /^CREATE TABLE IF NOT EXISTS/i.test(statement)));

    assert.throws(
        () => extractBaseSchemaStatements(`${makeSchemaSql()}\nDROP TABLE products;`),
        /unapproved statement/
    );
    assert.throws(
        () => extractBaseSchemaStatements(
            "CREATE TABLE IF NOT EXISTS users (id INT);"
        ),
        /exactly the four required core tables/
    );
});

test("runner defaults to dry-run and makes no connection", async () => {
    let connectCalls = 0;
    let migrationCalls = 0;
    const messages = [];
    const result = await runPhase4TestRunner({
        env: validEnv,
        connect: async () => { connectCalls++; },
        migration: async () => { migrationCalls++; },
        logger: { log: (message) => messages.push(message) }
    });

    assert.equal(result.mode, "dry-run");
    assert.equal(connectCalls, 0);
    assert.equal(migrationCalls, 0);
    assert.ok(messages[0].includes(`${TARGET_HOST}:${TARGET_PORT}/${TARGET_DB_NAME}`));
    assert.equal(messages.join("\n").includes(validEnv.PHASE4_TEST_DB_PASSWORD), false);
});

test("confirmed runner verifies server and selected schema before base and Phase 3 DDL", async () => {
    const fake = makeFakeConnections();
    const order = [];
    const result = await runPhase4TestRunner({
        env: validEnv,
        args: [CONFIRM_FLAG],
        connect: fake.connect,
        schemaSql: makeSchemaSql(),
        migration: async (connection, options) => {
            order.push("phase3-migration");
            assert.equal(options.expectedDb, TARGET_DB_NAME);
            assert.equal(options.isolatedLocal, true);
            assert.ok(connection);
        },
        logger: { log: (message) => order.push(message) }
    });

    assert.equal(result.mode, "executed");
    assert.equal(result.serverVersion, "8.0.45");
    const createDatabaseIndex = fake.calls.findIndex(
        (call) => call.type === "query" && call.sql.startsWith("CREATE DATABASE")
    );
    const firstTableIndex = fake.calls.findIndex(
        (call) => call.type === "query" && call.sql.startsWith("CREATE TABLE")
    );
    assert.ok(createDatabaseIndex >= 0);
    assert.ok(firstTableIndex > createDatabaseIndex);
    assert.equal(fake.calls[0].options.database, undefined);
    assert.equal(fake.calls.find((call) => call.type === "connect").options.password, validEnv.PHASE4_TEST_DB_PASSWORD);
    assert.equal(order[0], "phase3-migration");
});

test("confirmed runner refuses an existing database without issuing DDL", async () => {
    const fake = makeFakeConnections({ existingDatabase: true });
    await assert.rejects(
        () => runPhase4TestRunner({
            env: validEnv,
            args: [CONFIRM_FLAG],
            connect: fake.connect,
            schemaSql: makeSchemaSql(),
            migration: async () => assert.fail("Migration must not run"),
            logger: { log() {} }
        }),
        /already exists/
    );
    assert.equal(
        fake.calls.some((call) => call.type === "query" && call.sql.startsWith("CREATE DATABASE")),
        false
    );
});

test("confirmed runner refuses an unverified server before database DDL", async () => {
    const fake = makeFakeConnections({ badServer: true });
    await assert.rejects(
        () => runPhase4TestRunner({
            env: validEnv,
            args: [CONFIRM_FLAG],
            connect: fake.connect,
            schemaSql: makeSchemaSql(),
            migration: async () => assert.fail("Migration must not run"),
            logger: { log() {} }
        }),
        /identity is not verified/
    );
    assert.equal(
        fake.calls.some((call) => call.type === "query" && call.sql.startsWith("CREATE DATABASE")),
        false
    );
});

test("confirmed runner refuses a mismatched selected database before schema DDL", async () => {
    const fake = makeFakeConnections({ wrongSelectedDb: true });
    await assert.rejects(
        () => runPhase4TestRunner({
            env: validEnv,
            args: [CONFIRM_FLAG],
            connect: fake.connect,
            schemaSql: makeSchemaSql(),
            migration: async () => assert.fail("Migration must not run"),
            logger: { log() {} }
        }),
        /active database does not match/
    );
    assert.equal(
        fake.calls.some((call) => call.type === "query" && call.sql.startsWith("CREATE TABLE")),
        false
    );
    assert.equal(fake.connections.length, 2);
});

test("confirmed runner executes the checked-in base schema source without executing directives", async () => {
    const schemaSql = fs.readFileSync(
        path.resolve(__dirname, "../../docs/database_schema.sql"),
        "utf8"
    );
    const statements = extractBaseSchemaStatements(schemaSql);
    assert.equal(statements.length, 4);
    assert.ok(statements.every((statement) => /^CREATE TABLE IF NOT EXISTS/i.test(statement)));
});

test("runner rejects extra arguments rather than interpreting them as authorization", async () => {
    await assert.rejects(
        () => runPhase4TestRunner({
            env: validEnv,
            args: ["--confirm-phase4-test-ddl", "--unexpected"],
            connect: async () => assert.fail("Must not connect"),
            migration: async () => assert.fail("Must not migrate")
        }),
        /Only --confirm-phase4-test-ddl is accepted/
    );
});
