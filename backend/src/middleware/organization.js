const { pool } = require("../config/db");

function normalizeStatus(value) {
    return String(value || "").trim().toUpperCase();
}

function normalizePositiveId(value) {
    if (value === null || value === undefined || value === "") return null;
    const parsed = Number(value);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
}

async function loadOrganizationContext(queryable, userId) {
    const normalizedUserId = normalizePositiveId(userId);
    if (!normalizedUserId) {
        return null;
    }

    try {
        const [rows] = await queryable.query(
            `SELECT u.id, u.name, u.email, u.role, u.organization, u.organization_id,
                    o.id AS organization_record_id, o.name AS organization_name,
                    o.status AS organization_status, o.org_type,
                    om.member_role, om.status AS membership_status
             FROM users u
             LEFT JOIN organizations o ON o.id = u.organization_id
             LEFT JOIN organization_members om
               ON om.organization_id = u.organization_id AND om.user_id = u.id
             WHERE u.id = ?
             LIMIT 1`,
            [normalizedUserId]
        );

        if (rows.length === 0) return null;
        return buildOrganizationContext(rows[0]);
    } catch (error) {
        const recoverableMissingPhase3Schema =
            error.code === "ER_BAD_FIELD_ERROR" ||
            error.code === "ER_NO_SUCH_TABLE";

        if (!recoverableMissingPhase3Schema) throw error;

        try {
            const [legacyRows] = await queryable.query(
                `SELECT id, name, email, role, organization
                 FROM users
                 WHERE id = ?
                 LIMIT 1`,
                [normalizedUserId]
            );
            if (legacyRows.length === 0) return null;
            return buildOrganizationContext({
                ...legacyRows[0],
                organization_id: null,
                organization_record_id: null,
                organization_name: null,
                organization_status: null,
                member_role: null,
                membership_status: null
            }, { legacySchema: true });
        } catch (legacyError) {
            throw legacyError;
        }
    }
}

function buildOrganizationContext(row, options = {}) {
    const isPlatformAdmin = normalizeStatus(row.role) === "ADMIN";
    const organizationId = normalizePositiveId(row.organization_id);
    const organizationStatus = normalizeStatus(row.organization_status);
    const membershipStatus = normalizeStatus(row.membership_status);
    const hasOrganizationRecord = normalizePositiveId(row.organization_record_id) !== null;
    const hasActiveMembership = membershipStatus === "ACTIVE";
    const hasActiveOrganization = organizationStatus === "ACTIVE";
    const legacySchema = Boolean(options.legacySchema);

    return {
        userId: normalizePositiveId(row.id),
        role: row.role,
        legacyOrganizationName: row.organization || null,
        isPlatformAdmin,
        organizationId: organizationId,
        organizationName: row.organization_name || null,
        organizationType: row.org_type || null,
        organizationStatus: organizationStatus || null,
        membershipRole: row.member_role || null,
        membershipStatus: membershipStatus || null,
        hasOrganization: organizationId !== null && hasOrganizationRecord,
        hasActiveMembership,
        hasActiveOrganization,
        canUseOrganizationContext:
            isPlatformAdmin ||
            (organizationId !== null &&
                hasOrganizationRecord &&
                hasActiveOrganization &&
                hasActiveMembership),
        legacySchema
    };
}

function attachOrganizationContext(queryable = pool) {
    return async (req, res, next) => {
        if (!req.user?.id) {
            return res.status(401).json({
                success: false,
                message: "Authentication required."
            });
        }

        try {
            req.organizationContext = await loadOrganizationContext(queryable, req.user.id);
            if (!req.organizationContext) {
                return res.status(401).json({
                    success: false,
                    message: "Authenticated user account not found."
                });
            }
            return next();
        } catch (error) {
            console.error("Organization context lookup error:", error);
            return res.status(500).json({
                success: false,
                message: "Unable to verify organization context."
            });
        }
    };
}

function requireActiveOrganization(req, res, next) {
    const context = req.organizationContext;
    if (!context) {
        return res.status(401).json({
            success: false,
            message: "Authentication required."
        });
    }

    if (context.isPlatformAdmin) return next();

    if (!context.hasOrganization || context.organizationId === null) {
        return res.status(403).json({
            success: false,
            message: "This account is not assigned to an organization."
        });
    }

    if (!context.hasActiveOrganization) {
        return res.status(403).json({
            success: false,
            message: "The organization is inactive or suspended."
        });
    }

    if (!context.hasActiveMembership) {
        return res.status(403).json({
            success: false,
            message: "Active organization membership is required."
        });
    }

    return next();
}

function canAccessOrganization(context, targetOrganizationId) {
    if (!context) return false;
    const targetId = normalizePositiveId(targetOrganizationId);
    if (!targetId) return false;
    if (context.isPlatformAdmin) return true;

    return Boolean(
        context.canUseOrganizationContext &&
        context.organizationId === targetId
    );
}

function requireOrganizationAccess(paramName = "organizationId") {
    return (req, res, next) => {
        const targetId = normalizePositiveId(req.params?.[paramName]);
        if (!targetId) {
            return res.status(400).json({
                success: false,
                message: "Invalid organization ID."
            });
        }

        if (!canAccessOrganization(req.organizationContext, targetId)) {
            return res.status(403).json({
                success: false,
                message: "Access denied for this organization."
            });
        }
        return next();
    };
}

function requireOrganizationAdministrator(paramName = "organizationId") {
    return (req, res, next) => {
        const targetId = normalizePositiveId(req.params?.[paramName]);
        if (!targetId) {
            return res.status(400).json({
                success: false,
                message: "Invalid organization ID."
            });
        }

        const context = req.organizationContext;
        if (
            context?.isPlatformAdmin ||
            (
                context?.canUseOrganizationContext &&
                context.organizationId === targetId &&
                normalizeStatus(context.membershipRole) === "ORG_ADMIN"
            )
        ) {
            return next();
        }

        return res.status(403).json({
            success: false,
            message: "Organization administrator access is required."
        });
    };
}

module.exports = {
    normalizePositiveId,
    loadOrganizationContext,
    buildOrganizationContext,
    attachOrganizationContext,
    requireActiveOrganization,
    requireOrganizationAccess,
    requireOrganizationAdministrator,
    canAccessOrganization
};
