const jwt = require("jsonwebtoken");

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
    return (req, res, next) => {
        if (!req.user) {
            return res.status(401).json({
                success: false,
                message: "Authentication required."
            });
        }

        if (!allowedRoles.includes(req.user.role)) {
            return res.status(403).json({
                success: false,
                message: `Access denied. Required role: ${allowedRoles.join(" or ")}.`
            });
        }

        return next();
    };
}

module.exports = {
    VALID_ROLES,
    getJwtSecret,
    authenticateToken,
    authorizeRoles
};
