const fs = require("fs");
const path = require("path");
const tls = require("tls");

const REQUIRED_ENV_VARS = [
    "PHASE4_TEST_DB_HOST",
    "PHASE4_TEST_DB_PORT",
    "PHASE4_TEST_DB_USER",
    "PHASE4_TEST_DB_PASSWORD",
    "PHASE4_TEST_DB_NAME"
];
const TARGET_DB_NAME = "trusttrace_phase4_migration_test";
const TARGET_HOST = "127.0.0.1";
const TARGET_PORT = 3306;
const CONFIRM_FLAG = "--confirm-phase4-test-ddl";
const REQUIRED_BASE_TABLES = [
    "users",
    "products",
    "product_events",
    "blockchain_records"
];

class RunnerSafetyError extends Error {
    constructor(message) {
        super(message);
        this.name = "RunnerSafetyError";
    }
}

function validatePhase4Environment(env = process.env) {
    const missing = REQUIRED_ENV_VARS.filter(
        (name) => typeof env[name] !== "string" || env[name].length === 0
    );
    if (missing.length > 0) {
        throw new RunnerSafetyError(
            `Required environment variable(s) are missing: ${missing.join(", ")}.`
        );
    }

    if (env.PHASE4_TEST_DB_HOST !== TARGET_HOST) {
        throw new RunnerSafetyError(`PHASE4_TEST_DB_HOST must be exactly ${TARGET_HOST}.`);
    }
    if (env.PHASE4_TEST_DB_PORT !== String(TARGET_PORT)) {
        throw new RunnerSafetyError(`PHASE4_TEST_DB_PORT must be exactly ${TARGET_PORT}.`);
    }
    if (env.PHASE4_TEST_DB_NAME !== TARGET_DB_NAME) {
        throw new RunnerSafetyError(`PHASE4_TEST_DB_NAME must be exactly ${TARGET_DB_NAME}.`);
    }

    return {
        host: TARGET_HOST,
        port: TARGET_PORT,
        user: env.PHASE4_TEST_DB_USER,
        password: env.PHASE4_TEST_DB_PASSWORD,
        database: TARGET_DB_NAME
    };
}

function extractBaseSchemaStatements(schemaSql) {
    if (typeof schemaSql !== "string" || schemaSql.length === 0) {
        throw new RunnerSafetyError("The base schema source is missing or empty.");
    }

    const statements = schemaSql
        .replace(/^\s*--.*$/gm, "")
        .split(";")
        .map((statement) => statement.trim())
        .filter(Boolean);
    const baseStatements = [];
    const foundTables = [];

    for (const statement of statements) {
        if (/^(CREATE\s+DATABASE\b|USE\b)/i.test(statement)) {
            continue;
        }

        const tableMatch = statement.match(
            /^CREATE\s+TABLE\s+IF\s+NOT\s+EXISTS\s+`?([a-zA-Z0-9_]+)`?\s*\(/i
        );
        if (!tableMatch || !REQUIRED_BASE_TABLES.includes(tableMatch[1])) {
            throw new RunnerSafetyError(
                "The base schema contains an unapproved statement; refusing to execute it."
            );
        }
        if (foundTables.includes(tableMatch[1])) {
            throw new RunnerSafetyError(
                `The base schema defines "${tableMatch[1]}" more than once.`
            );
        }

        foundTables.push(tableMatch[1]);
        baseStatements.push(statement);
    }

    if (
        foundTables.length !== REQUIRED_BASE_TABLES.length ||
        REQUIRED_BASE_TABLES.some((tableName) => !foundTables.includes(tableName))
    ) {
        throw new RunnerSafetyError(
            "The base schema must define exactly the four required core tables."
        );
    }

    return baseStatements;
}

async function readServerIdentity(connection) {
    const [rows] = await connection.query(
        `SELECT VERSION() AS version,
                @@version_comment AS versionComment,
                @@hostname AS serverHost,
                @@port AS serverPort,
                DATABASE() AS selectedDb`
    );
    const identity = rows[0] || {};
    const version = String(identity.version || "");
    const versionComment = String(identity.versionComment || "");

    if (
        !version ||
        !/mysql/i.test(versionComment) ||
        /tidb|mariadb/i.test(`${version} ${versionComment}`)
    ) {
        throw new RunnerSafetyError("Connected server identity is not verified as local MySQL.");
    }
    if (Number(identity.serverPort) !== TARGET_PORT) {
        throw new RunnerSafetyError("Connected server port does not match the required local port.");
    }

    return {
        version,
        serverHost: String(identity.serverHost || ""),
        serverPort: Number(identity.serverPort),
        selectedDb: identity.selectedDb === null ? null : String(identity.selectedDb || "")
    };
}

async function assertSelectedDatabase(connection, expectedDatabase) {
    const identity = await readServerIdentity(connection);
    if (identity.selectedDb !== expectedDatabase) {
        throw new RunnerSafetyError(
            "The active database does not match the fixed Phase 4 test target."
        );
    }
    return identity;
}

function createConnectionOptions(config, database) {
    return {
        host: config.host,
        port: config.port,
        user: config.user,
        password: config.password,
        ...(database ? { database } : {}),
        multipleStatements: false,
        connectTimeout: 10000,
        ssl: {
            rejectUnauthorized: true,
            verifyIdentity: true,
            minVersion: "TLSv1.2"
        }
    };
}

function assertTlsPeerIdentity(connection) {
    const stream = connection?.connection?.stream || connection?.stream;
    if (
        !stream ||
        stream.authorized !== true ||
        typeof stream.getPeerCertificate !== "function"
    ) {
        throw new RunnerSafetyError(
            "The local MySQL TLS connection is not authenticated; refusing database access."
        );
    }

    const certificate = stream.getPeerCertificate(true);
    if (!certificate || Object.keys(certificate).length === 0) {
        throw new RunnerSafetyError(
            "The local MySQL server did not provide a verifiable TLS certificate."
        );
    }

    if (tls.checkServerIdentity(TARGET_HOST, certificate)) {
        throw new RunnerSafetyError(
            "The MySQL TLS certificate does not identify the required local endpoint."
        );
    }
}

async function runPhase4TestRunner({
    env = process.env,
    args = [],
    connect,
    migration,
    schemaSql,
    logger = console
} = {}) {
    const config = validatePhase4Environment(env);

    if (args.length > 0 && (args.length !== 1 || args[0] !== CONFIRM_FLAG)) {
        throw new RunnerSafetyError(`Only ${CONFIRM_FLAG} is accepted.`);
    }
    if (!args.includes(CONFIRM_FLAG)) {
        logger.log(
            `Dry run only. Validated target ${config.host}:${config.port}/${config.database}; no database connection or DDL performed.`
        );
        return { mode: "dry-run", target: `${config.host}:${config.port}/${config.database}` };
    }
    if (typeof connect !== "function" || typeof migration !== "function") {
        throw new RunnerSafetyError("Database connector and Phase 3 migration function are required.");
    }

    const statements = extractBaseSchemaStatements(
        schemaSql === undefined
            ? fs.readFileSync(
                path.resolve(__dirname, "../../docs/database_schema.sql"),
                "utf8"
            )
            : schemaSql
    );

    const adminConnection = await connect(createConnectionOptions(config));
    try {
        assertTlsPeerIdentity(adminConnection);
        const serverIdentity = await readServerIdentity(adminConnection);
        if (serverIdentity.selectedDb !== null) {
            throw new RunnerSafetyError(
                "The initial connection unexpectedly selected a database; refusing DDL."
            );
        }

        const [existingSchemas] = await adminConnection.query(
            "SELECT SCHEMA_NAME FROM INFORMATION_SCHEMA.SCHEMATA WHERE SCHEMA_NAME = ?",
            [config.database]
        );
        if (existingSchemas.length > 0) {
            throw new RunnerSafetyError(
                "The fixed Phase 4 test database already exists; refusing to reuse or modify it."
            );
        }

        await adminConnection.query(
            `CREATE DATABASE \`${TARGET_DB_NAME}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`
        );
    } finally {
        await adminConnection.end();
    }

    const targetConnection = await connect(
        createConnectionOptions(config, config.database)
    );
    try {
        assertTlsPeerIdentity(targetConnection);
        const selectedIdentity = await assertSelectedDatabase(
            targetConnection,
            config.database
        );
        const [existingTables] = await targetConnection.query("SHOW TABLES");
        if (existingTables.length > 0) {
            throw new RunnerSafetyError(
                "The newly created target is not empty; refusing to apply schema changes."
            );
        }

        for (const statement of statements) {
            await targetConnection.query(statement);
        }
        await migration(targetConnection, {
            expectedDb: config.database,
            isolatedLocal: true
        });

        logger.log(
            `Phase 4 test schema created on verified local MySQL ${selectedIdentity.version} (${config.database}).`
        );
        return { mode: "executed", serverVersion: selectedIdentity.version };
    } finally {
        await targetConnection.end();
    }
}

async function main() {
    const mysql = require("mysql2/promise");
    const { runPhase3Migration } = require("../src/config/migratePhase3");

    await runPhase4TestRunner({
        env: process.env,
        args: process.argv.slice(2),
        connect: (options) => mysql.createConnection(options),
        migration: runPhase3Migration
    });
}

if (require.main === module) {
    main().catch((error) => {
        if (error instanceof RunnerSafetyError) {
            console.error(`Safety stop: ${error.message}`);
        } else if (error && error.code) {
            console.error(`Runner stopped due to database or migration error (${error.code}).`);
        } else {
            console.error("Runner stopped due to an internal or database error.");
        }
        process.exitCode = 1;
    });
}

module.exports = {
    CONFIRM_FLAG,
    REQUIRED_ENV_VARS,
    REQUIRED_BASE_TABLES,
    TARGET_DB_NAME,
    TARGET_HOST,
    TARGET_PORT,
    RunnerSafetyError,
    validatePhase4Environment,
    extractBaseSchemaStatements,
    readServerIdentity,
    assertSelectedDatabase,
    createConnectionOptions,
    assertTlsPeerIdentity,
    runPhase4TestRunner
};
