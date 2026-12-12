const path = require("path");
require("dotenv").config({ path: path.resolve(__dirname, "../../.env") });

const mysql = require("mysql2/promise");
const fs = require("fs");

function getSslConfig() {
    if (process.env.DB_SSL_CA_BASE64) {
        return {
            ca: Buffer.from(process.env.DB_SSL_CA_BASE64, "base64").toString("utf8"),
            minVersion: "TLSv1.2"
        };
    }

    const caPath = process.env.DB_SSL_CA
        ? path.resolve(process.cwd(), process.env.DB_SSL_CA)
        : path.join(__dirname, "../../certs/tidb-ca.pem");

    if (fs.existsSync(caPath)) {
        return {
            ca: fs.readFileSync(caPath),
            minVersion: "TLSv1.2"
        };
    }

    return {
        minVersion: "TLSv1.2",
        rejectUnauthorized: true
    };
}

const pool = mysql.createPool({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT || 4000),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    ssl: getSslConfig(),
    waitForConnections: true,
    connectionLimit: 5,
    maxIdle: 5,
    idleTimeout: 60000,
    enableKeepAlive: true,
    keepAliveInitialDelay: 0,
    connectTimeout: 20000
});

async function testConnection() {
    try {
        const connection = await pool.getConnection();
        const [rows] = await connection.query("SELECT DATABASE() AS databaseName");
        console.log("Connected to TiDB successfully!");
        console.log("Current database:", rows[0].databaseName);
        connection.release();
        return true;
    } catch (error) {
        console.error("Database connection failed:", error.message);
        throw error;
    }
}

module.exports = { pool, testConnection };
