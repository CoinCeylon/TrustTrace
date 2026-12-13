const { pool } = require("../config/db");
const {
    normalizePositiveId
} = require("../middleware/organization");
const {
    normalizeOrgName,
    normalizeOrgNameKey,
    slugifyOrgName,
    buildDisambiguatedSlug
} = require("../config/migratePhase3");
const { appendAuditLog } = require("../services/auditService");

const ORGANIZATION_TYPES = ["PRODUCER", "PROCESSOR", "DISTRIBUTOR", "RETAILER"];
const MEMBER_ROLES = [...ORGANIZATION_TYPES, "ORG_ADMIN"];

class HttpError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

function textValue(value, label, maxLength, required = false) {
    if (value === undefined || value === null) {
        if (required) throw new HttpError(400, `${label} is required.`);
        return null;
    }
    if (typeof value !== "string") {
        throw new HttpError(400, `${label} must be a string.`);
    }
    const text = value.trim();
    if (required && !text) throw new HttpError(400, `${label} is required.`);
    if (Array.from(text).length > maxLength) {
        throw new HttpError(400, `${label} must be no more than ${maxLength} characters.`);
    }
    return text || null;
}

function positiveId(value, label) {
    const id = normalizePositiveId(value);
    if (!id) throw new HttpError(400, `${label} must be a positive integer.`);
    return id;
}

function memberRole(value) {
    if (typeof value !== "string") {
        throw new HttpError(400, "member_role is required.");
    }
    const role = value.trim().toUpperCase();
    if (!MEMBER_ROLES.includes(role)) {
        throw new HttpError(400, "member_role is not a supported organization role.");
    }
    return role;
}

function isObject(value) {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function inTransaction(req, res, work) {
    let connection;
    let started = false;
    try {
        connection = await pool.getConnection();
        await connection.beginTransaction();
        started = true;
        const result = await work(connection);
        await connection.commit();
        started = false;
        return res.status(result.status || 200).json(result.body);
    } catch (error) {
        if (started && connection) {
            try {
                await connection.rollback();
            } catch (rollbackError) {
                console.error("Organization transaction rollback error:", rollbackError);
            }
        }
        if (error instanceof HttpError) {
            return res.status(error.status).json({ success: false, message: error.message });
        }
        if (error.code === "ER_DUP_ENTRY") {
            return res.status(409).json({
                success: false,
                message: "The organization or membership already exists."
            });
        }
        console.error("Organization API transaction error:", error);
        return res.status(500).json({
            success: false,
            message: "Unable to complete the organization request."
        });
    } finally {
        if (connection) connection.release();
    }
}

async function lockOrganization(connection, organizationId) {
    const [rows] = await connection.query(
        `SELECT id, name, status
         FROM organizations
         WHERE id = ?
         LIMIT 1
         FOR UPDATE`,
        [organizationId]
    );
    if (rows.length === 0) throw new HttpError(404, "Organization not found.");
    return rows[0];
}

async function ensureActiveOrganization(organization) {
    if (String(organization.status || "").trim().toUpperCase() !== "ACTIVE") {
        throw new HttpError(409, "The organization is not active.");
    }
}

async function createOrganization(req, res) {
    let name;
    let orgType;
    let country;
    let registrationNumber;
    try {
        const body = isObject(req.body) ? req.body : {};
        name = normalizeOrgName(textValue(body.name, "name", 150, true));
        if (!name) throw new HttpError(400, "name is required.");
        orgType = (textValue(body.org_type, "org_type", 40) || "PRODUCER").toUpperCase();
        if (!ORGANIZATION_TYPES.includes(orgType)) {
            throw new HttpError(400, "org_type is not a supported organization type.");
        }
        country = textValue(body.country, "country", 100);
        registrationNumber = textValue(body.registration_number, "registration_number", 100);
    } catch (error) {
        return res.status(error.status || 400).json({ success: false, message: error.message });
    }

    return inTransaction(req, res, async (connection) => {
        const normalizedKey = normalizeOrgNameKey(name);
        const [existingNames] = await connection.query(
            "SELECT id FROM organizations WHERE LOWER(TRIM(name)) = ? LIMIT 1",
            [normalizedKey]
        );
        if (existingNames.length > 0) {
            throw new HttpError(409, "An organization with this name already exists.");
        }

        const baseSlug = slugifyOrgName(name);
        let slug = baseSlug;
        let attempt = 0;
        while (true) {
            const [existingSlugs] = await connection.query(
                "SELECT id FROM organizations WHERE slug = ? LIMIT 1",
                [slug]
            );
            if (existingSlugs.length === 0) break;
            slug = buildDisambiguatedSlug(name, attempt++);
            if (attempt > 100) throw new HttpError(409, "Unable to generate a unique organization slug.");
        }

        const [insertResult] = await connection.query(
            `INSERT INTO organizations
                (name, slug, org_type, country, registration_number, status, verified, created_by)
             VALUES (?, ?, ?, ?, ?, 'ACTIVE', 1, ?)`,
            [name, slug, orgType, country, registrationNumber, req.user.id]
        );
        const organization = {
            id: insertResult.insertId,
            name,
            slug,
            org_type: orgType,
            country,
            registration_number: registrationNumber,
            status: "ACTIVE",
            verified: 1
        };
        await appendAuditLog(
            connection,
            req.user,
            organization,
            "CREATE_ORGANIZATION",
            "organization",
            organization.id,
            { org_type: orgType }
        );
        return {
            status: 201,
            body: { success: true, organization }
        };
    });
}

async function listOrganizations(req, res) {
    try {
        const context = req.organizationContext;
        let rows;
        if (context?.isPlatformAdmin) {
            [rows] = await pool.query(
                `SELECT id, name, slug, org_type, country, registration_number,
                        status, verified, created_at, updated_at
                 FROM organizations
                 ORDER BY name, id`
            );
        } else if (context?.canUseOrganizationContext && context.organizationId) {
            [rows] = await pool.query(
                `SELECT id, name, slug, org_type, country, registration_number,
                        status, verified, created_at, updated_at
                 FROM organizations
                 WHERE id = ?`,
                [context.organizationId]
            );
        } else {
            throw new HttpError(403, "An active organization membership is required.");
        }
        return res.json({ success: true, organizations: rows });
    } catch (error) {
        if (error instanceof HttpError) {
            return res.status(error.status).json({ success: false, message: error.message });
        }
        console.error("Organization list error:", error);
        return res.status(500).json({ success: false, message: "Unable to retrieve organizations." });
    }
}

async function getOrganization(req, res) {
    const organizationId = positiveId(req.params.organizationId, "organizationId");
    try {
        const [rows] = await pool.query(
            `SELECT id, name, slug, org_type, country, registration_number,
                    status, verified, created_at, updated_at
             FROM organizations
             WHERE id = ?
             LIMIT 1`,
            [organizationId]
        );
        if (rows.length === 0) {
            return res.status(404).json({ success: false, message: "Organization not found." });
        }
        return res.json({ success: true, organization: rows[0] });
    } catch (error) {
        console.error("Organization retrieval error:", error);
        return res.status(500).json({ success: false, message: "Unable to retrieve the organization." });
    }
}

async function listMembers(req, res) {
    const organizationId = positiveId(req.params.organizationId, "organizationId");
    try {
        const [rows] = await pool.query(
            `SELECT om.user_id, u.name, u.email, u.role AS user_role,
                    om.member_role, om.status, om.joined_at
             FROM organization_members om
             INNER JOIN users u ON u.id = om.user_id
             WHERE om.organization_id = ?
             ORDER BY om.joined_at, om.user_id`,
            [organizationId]
        );
        return res.json({ success: true, members: rows });
    } catch (error) {
        console.error("Organization member list error:", error);
        return res.status(500).json({ success: false, message: "Unable to retrieve organization members." });
    }
}

async function addMember(req, res) {
    let organizationId;
    let userId;
    let requestedRole;
    try {
        organizationId = positiveId(req.params.organizationId, "organizationId");
        const body = isObject(req.body) ? req.body : {};
        userId = positiveId(body.user_id, "user_id");
        requestedRole = body.member_role === undefined ? null : memberRole(body.member_role);
    } catch (error) {
        return res.status(error.status || 400).json({ success: false, message: error.message });
    }

    return inTransaction(req, res, async (connection) => {
        const organization = await lockOrganization(connection, organizationId);
        await ensureActiveOrganization(organization);
        const [users] = await connection.query(
            `SELECT id, name, email, role, organization_id
             FROM users
             WHERE id = ?
             LIMIT 1
             FOR UPDATE`,
            [userId]
        );
        if (users.length === 0) throw new HttpError(404, "User not found.");
        const targetUser = users[0];
        const assignedOrganizationId = normalizePositiveId(targetUser.organization_id);
        if (assignedOrganizationId && assignedOrganizationId !== organizationId) {
            throw new HttpError(409, "The user is already assigned to another organization.");
        }

        const [otherMemberships] = await connection.query(
            `SELECT organization_id
             FROM organization_members
             WHERE user_id = ? AND organization_id <> ? AND status = 'ACTIVE'
             LIMIT 1
             FOR UPDATE`,
            [userId, organizationId]
        );
        if (otherMemberships.length > 0) {
            throw new HttpError(409, "The user has an active membership in another organization.");
        }

        const [existingRows] = await connection.query(
            `SELECT id, status
             FROM organization_members
             WHERE organization_id = ? AND user_id = ?
             LIMIT 1
             FOR UPDATE`,
            [organizationId, userId]
        );
        if (existingRows.length > 0 && String(existingRows[0].status).toUpperCase() === "ACTIVE") {
            throw new HttpError(409, "The user is already an active member of this organization.");
        }

        const defaultRole = MEMBER_ROLES.includes(String(targetUser.role || "").toUpperCase())
            ? String(targetUser.role).toUpperCase()
            : "PRODUCER";
        const role = requestedRole || defaultRole;
        const reactivated = existingRows.length > 0;
        if (reactivated) {
            await connection.query(
                `UPDATE organization_members
                 SET member_role = ?, status = 'ACTIVE'
                 WHERE id = ?`,
                [role, existingRows[0].id]
            );
        } else {
            await connection.query(
                `INSERT INTO organization_members (organization_id, user_id, member_role, status)
                 VALUES (?, ?, ?, 'ACTIVE')`,
                [organizationId, userId, role]
            );
        }
        if (!assignedOrganizationId) {
            await connection.query(
                "UPDATE users SET organization_id = ? WHERE id = ?",
                [organizationId, userId]
            );
        }

        await appendAuditLog(
            connection,
            req.user,
            organization,
            "ADD_ORGANIZATION_MEMBER",
            "organization_member",
            userId,
            { member_role: role, reactivated }
        );
        return {
            status: reactivated ? 200 : 201,
            body: {
                success: true,
                member: { user_id: userId, member_role: role, status: "ACTIVE" }
            }
        };
    });
}

async function countActiveOrganizationAdmins(connection, organizationId) {
    const [rows] = await connection.query(
        `SELECT COUNT(*) AS administrator_count
         FROM organization_members
         WHERE organization_id = ? AND member_role = 'ORG_ADMIN' AND status = 'ACTIVE'`,
        [organizationId]
    );
    return Number(rows[0]?.administrator_count || 0);
}

async function updateMemberRole(req, res) {
    let organizationId;
    let userId;
    let role;
    try {
        organizationId = positiveId(req.params.organizationId, "organizationId");
        userId = positiveId(req.params.userId, "userId");
        const body = isObject(req.body) ? req.body : {};
        role = memberRole(body.member_role);
    } catch (error) {
        return res.status(error.status || 400).json({ success: false, message: error.message });
    }

    return inTransaction(req, res, async (connection) => {
        const organization = await lockOrganization(connection, organizationId);
        const [members] = await connection.query(
            `SELECT id, member_role, status
             FROM organization_members
             WHERE organization_id = ? AND user_id = ?
             LIMIT 1
             FOR UPDATE`,
            [organizationId, userId]
        );
        if (members.length === 0 || String(members[0].status).toUpperCase() !== "ACTIVE") {
            throw new HttpError(404, "Active organization member not found.");
        }
        const previousRole = String(members[0].member_role || "").toUpperCase();
        if (previousRole === "ORG_ADMIN" && role !== "ORG_ADMIN") {
            if (await countActiveOrganizationAdmins(connection, organizationId) <= 1) {
                throw new HttpError(409, "The last active organization administrator cannot be demoted.");
            }
        }
        await connection.query(
            "UPDATE organization_members SET member_role = ? WHERE id = ?",
            [role, members[0].id]
        );
        await appendAuditLog(
            connection,
            req.user,
            organization,
            "UPDATE_ORGANIZATION_MEMBER_ROLE",
            "organization_member",
            userId,
            { previous_member_role: previousRole, member_role: role }
        );
        return {
            body: { success: true, member: { user_id: userId, member_role: role, status: "ACTIVE" } }
        };
    });
}

async function removeMember(req, res) {
    let organizationId;
    let userId;
    try {
        organizationId = positiveId(req.params.organizationId, "organizationId");
        userId = positiveId(req.params.userId, "userId");
    } catch (error) {
        return res.status(error.status || 400).json({ success: false, message: error.message });
    }

    return inTransaction(req, res, async (connection) => {
        const organization = await lockOrganization(connection, organizationId);
        const [members] = await connection.query(
            `SELECT id, member_role, status
             FROM organization_members
             WHERE organization_id = ? AND user_id = ?
             LIMIT 1
             FOR UPDATE`,
            [organizationId, userId]
        );
        if (members.length === 0 || String(members[0].status).toUpperCase() !== "ACTIVE") {
            throw new HttpError(404, "Active organization member not found.");
        }
        const role = String(members[0].member_role || "").toUpperCase();
        if (role === "ORG_ADMIN" && await countActiveOrganizationAdmins(connection, organizationId) <= 1) {
            throw new HttpError(409, "The last active organization administrator cannot be removed.");
        }

        await connection.query(
            "UPDATE organization_members SET status = 'INACTIVE' WHERE id = ?",
            [members[0].id]
        );
        await connection.query(
            "UPDATE users SET organization_id = NULL WHERE id = ? AND organization_id = ?",
            [userId, organizationId]
        );
        await appendAuditLog(
            connection,
            req.user,
            organization,
            "REMOVE_ORGANIZATION_MEMBER",
            "organization_member",
            userId,
            { member_role: role }
        );
        return {
            body: { success: true, member: { user_id: userId, status: "INACTIVE" } }
        };
    });
}

module.exports = {
    createOrganization,
    listOrganizations,
    getOrganization,
    listMembers,
    addMember,
    updateMemberRole,
    removeMember
};
