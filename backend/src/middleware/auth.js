const jwt = require("jsonwebtoken");
const { pool } = require("../config/db");
const {
    loadOrganizationContext,
    normalizePositiveId
} = require("./organization");

const VALID_ROLES = ["ADMIN", "PRODUCER", "PROCESSOR", "DISTRIBUTOR", "RETAILER"];

function getJwtSecret() {
    if (!process.env.JWT_SECRET) {
        throw new Error("JWT_SECRET environment variable is not configured.");
    }
    return process.env.JWT_SECRET;
}

function authenticateToken(req, res, next) {
    const authHeader = req.headers.authorization || "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : null;

    if (!token) {
        return res.status(401).json({
            success: false,
            message: "Authentication required. Please sign in."
        });
    }

    try {
        const decoded = jwt.verify(token, getJwtSecret());
        if (!Number.isInteger(decoded?.id) || decoded.id <= 0) {
            return res.status(401).json({
                success: false,
                message: "Invalid authentication token. Please sign in again."
            });
        }
        req.user = decoded;
        return next();
    } catch (error) {
        return res.status(401).json({
            success: false,
            message: "Invalid or expired authentication token. Please sign in again."
        });
    }
}

function authorizeRoles(...allowedRoles) {
    return createRoleAuthorizer(pool)(...allowedRoles);
}

function createRoleAuthorizer(queryable) {
    return (...allowedRoles) => async (req, res, next) => {
        const userId = normalizePositiveId(req.user?.id);
        if (!userId) {
            return res.status(401).json({
                success: false,
                message: "Authentication required."
            });
        }

        try {
            let context = req.organizationContext;
            if (!context || context.userId !== userId) {
                context = await loadOrganizationContext(queryable, userId);
            }

            if (!context) {
                return res.status(401).json({
                    success: false,
                    message: "Authenticated user account not found."
                });
            }

            const currentRole = String(context.role || "").trim().toUpperCase();
            if (!VALID_ROLES.includes(currentRole)) {
                return res.status(403).json({
                    success: false,
                    message: "Access denied. The account does not have a valid application role."
                });
            }

            if (
                currentRole !== "ADMIN" &&
                context.organizationId !== null &&
                (!context.hasOrganization ||
                    !context.hasActiveOrganization ||
                    !context.hasActiveMembership)
            ) {
                return res.status(403).json({
                    success: false,
                    message: "Active organization membership is required."
                });
            }

            req.organizationContext = context;
            req.user = {
                ...req.user,
                role: currentRole,
                organization: context.organizationName || context.legacyOrganizationName || ""
            };
            if (context.organizationId !== null) {
                req.user.organization_id = context.organizationId;
            } else {
                delete req.user.organization_id;
            }
            if (context.hasActiveMembership && context.membershipRole) {
                req.user.organization_member_role = context.membershipRole;
            } else {
                delete req.user.organization_member_role;
            }

            const normalizedAllowedRoles = allowedRoles.map((role) => String(role).toUpperCase());
            if (!normalizedAllowedRoles.includes(currentRole)) {
                return res.status(403).json({
                    success: false,
                    message: `Access denied. Required role: ${allowedRoles.join(" or ")}.`
                });
            }

            return next();
        } catch (error) {
            console.error("Authorization context lookup error:", error.message || error);
            return res.status(503).json({
                success: false,
                message: "Unable to verify current authorization."
            });
        }
    };
}

module.exports = {
    VALID_ROLES,
    getJwtSecret,
    authenticateToken,
    authorizeRoles,
    createRoleAuthorizer
};
