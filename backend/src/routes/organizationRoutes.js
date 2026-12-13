const express = require("express");
const router = express.Router();

const {
    createOrganization,
    listOrganizations,
    getOrganization,
    listMembers,
    addMember,
    updateMemberRole,
    removeMember
} = require("../controllers/organizationController");
const { authenticateToken, authorizeRoles, VALID_ROLES } = require("../middleware/auth");
const {
    requireOrganizationAccess,
    requireOrganizationAdministrator
} = require("../middleware/organization");

router.post("/", authenticateToken, authorizeRoles("ADMIN"), createOrganization);
router.get("/", authenticateToken, authorizeRoles(...VALID_ROLES), listOrganizations);

router.get(
    "/:organizationId/members",
    authenticateToken,
    authorizeRoles(...VALID_ROLES),
    requireOrganizationAdministrator("organizationId"),
    listMembers
);
router.post(
    "/:organizationId/members",
    authenticateToken,
    authorizeRoles(...VALID_ROLES),
    requireOrganizationAdministrator("organizationId"),
    addMember
);
router.patch(
    "/:organizationId/members/:userId",
    authenticateToken,
    authorizeRoles(...VALID_ROLES),
    requireOrganizationAdministrator("organizationId"),
    updateMemberRole
);
router.delete(
    "/:organizationId/members/:userId",
    authenticateToken,
    authorizeRoles(...VALID_ROLES),
    requireOrganizationAdministrator("organizationId"),
    removeMember
);
router.get(
    "/:organizationId",
    authenticateToken,
    authorizeRoles(...VALID_ROLES),
    requireOrganizationAccess("organizationId"),
    getOrganization
);

module.exports = router;
