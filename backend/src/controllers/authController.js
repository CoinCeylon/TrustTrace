const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const { pool } = require("../config/db");
const { getJwtSecret } = require("../middleware/auth");
const { loadOrganizationContext } = require("../middleware/organization");

const PUBLIC_REGISTER_ROLES = ["PRODUCER", "PROCESSOR", "DISTRIBUTOR", "RETAILER"];

function signUserToken(user) {
    const claims = {
        id: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        organization: user.organization
    };

    if (Number.isInteger(user.organization_id) && user.organization_id > 0) {
        claims.organization_id = user.organization_id;
    }
    if (typeof user.organization_member_role === "string" && user.organization_member_role) {
        claims.organization_member_role = user.organization_member_role;
    }

    return jwt.sign(
        claims,
        getJwtSecret(),
        { expiresIn: process.env.JWT_EXPIRES_IN || "7d" }
    );
}

async function getSafeOrganizationClaims(userId) {
    try {
        const context = await loadOrganizationContext(pool, userId);
        if (!context) return {};

        if (context.isPlatformAdmin) {
            return {
                ...(context.organizationId ? { organization_id: context.organizationId } : {}),
                ...(context.membershipRole ? { organization_member_role: context.membershipRole } : {})
            };
        }

        if (
            context.hasOrganization &&
            context.hasActiveOrganization &&
            context.hasActiveMembership
        ) {
            return {
                organization_id: context.organizationId,
                organization_member_role: context.membershipRole || context.role
            };
        }

        return {};
    } catch (error) {
        if (
            error.code === "ER_BAD_FIELD_ERROR" ||
            error.code === "ER_NO_SUCH_TABLE" ||
            /unhandled sql query/i.test(error.message || "")
        ) {
            return {};
        }
        throw error;
    }
}

async function addSafeOrganizationFields(user) {
    const organizationClaims = await getSafeOrganizationClaims(user.id);
    return {
        ...user,
        ...organizationClaims
    };
}

exports.signUserToken = signUserToken;

exports.register = async (req, res) => {
    try {
        const { name, email, password, organization, role } = req.body;

        if (!name || !email || !password || !organization) {
            return res.status(400).json({
                success: false,
                message: "Name, email, password, and organization are required."
            });
        }

        const normalizedEmail = String(email).trim().toLowerCase();
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(normalizedEmail)) {
            return res.status(400).json({
                success: false,
                message: "Please enter a valid email address."
            });
        }

        if (String(password).length < 8) {
            return res.status(400).json({
                success: false,
                message: "Password must be at least 8 characters long."
            });
        }

        const requestedRole = String(role || "PRODUCER").trim().toUpperCase();
        if (!PUBLIC_REGISTER_ROLES.includes(requestedRole)) {
            return res.status(400).json({
                success: false,
                message: `Role must be one of: ${PUBLIC_REGISTER_ROLES.join(", ")}.`
            });
        }

        const passwordHash = await bcrypt.hash(String(password), 10);

        const [result] = await pool.query(
            `INSERT INTO users (name, email, password_hash, role, organization)
             VALUES (?, ?, ?, ?, ?)`,
            [
                String(name).trim().slice(0, 120),
                normalizedEmail.slice(0, 190),
                passwordHash,
                requestedRole,
                String(organization).trim().slice(0, 150)
            ]
        );

        const user = {
            id: result.insertId,
            name: String(name).trim(),
            email: normalizedEmail,
            role: requestedRole,
            organization: String(organization).trim()
        };

        const safeUser = await addSafeOrganizationFields(user);
        const token = signUserToken(safeUser);

        return res.status(201).json({
            success: true,
            message: "Account registered successfully.",
            token,
            user: safeUser
        });
    } catch (error) {
        if (error.code === "ER_DUP_ENTRY") {
            return res.status(409).json({
                success: false,
                message: "An account with this email already exists."
            });
        }
        console.error("Registration error:", error);
        return res.status(500).json({
            success: false,
            message: "Unable to register user."
        });
    }
};

exports.login = async (req, res) => {
    try {
        const { email, password } = req.body;

        if (!email || !password) {
            return res.status(400).json({
                success: false,
                message: "Email and password are required."
            });
        }

        const normalizedEmail = String(email).trim().toLowerCase();
        const [rows] = await pool.query(
            `SELECT id, name, email, password_hash, role, organization, wallet_address, created_at
             FROM users WHERE email = ? LIMIT 1`,
            [normalizedEmail]
        );

        if (rows.length === 0) {
            return res.status(401).json({
                success: false,
                message: "Invalid email or password."
            });
        }

        const userRow = rows[0];
        const validPassword = await bcrypt.compare(String(password), userRow.password_hash);
        if (!validPassword) {
            return res.status(401).json({
                success: false,
                message: "Invalid email or password."
            });
        }

        const user = {
            id: userRow.id,
            name: userRow.name,
            email: userRow.email,
            role: userRow.role,
            organization: userRow.organization,
            wallet_address: userRow.wallet_address
        };

        const safeUser = await addSafeOrganizationFields(user);
        const token = signUserToken(safeUser);

        return res.json({
            success: true,
            message: "Signed in successfully.",
            token,
            user: safeUser
        });
    } catch (error) {
        console.error("Login error:", error);
        return res.status(500).json({
            success: false,
            message: "Unable to sign in."
        });
    }
};

exports.me = async (req, res) => {
    try {
        const [rows] = await pool.query(
            `SELECT id, name, email, role, organization, wallet_address, created_at
             FROM users WHERE id = ? LIMIT 1`,
            [req.user.id]
        );

        if (rows.length === 0) {
            return res.status(404).json({
                success: false,
                message: "User account not found."
            });
        }

        const baseUser = rows[0];
        const organizationClaims = await getSafeOrganizationClaims(baseUser.id);
        const safeUser = {
            ...baseUser,
            ...organizationClaims
        };

        return res.json({
            success: true,
            user: safeUser
        });
    } catch (error) {
        console.error("Get profile error:", error);
        return res.status(500).json({
            success: false,
            message: "Unable to retrieve user profile."
        });
    }
};
