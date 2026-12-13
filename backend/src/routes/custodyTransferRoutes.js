const express = require("express");
const router = express.Router();

const {
    initiateTransfer,
    getOutgoingTransfers,
    getIncomingTransfers,
    getTransferDetails,
    acceptTransfer,
    rejectTransfer,
    cancelTransfer
} = require("../controllers/custodyTransferController");
const { authenticateToken, authorizeRoles, VALID_ROLES } = require("../middleware/auth");
const { requireActiveOrganization } = require("../middleware/organization");

const authenticatedOrganizationMember = [
    authenticateToken,
    authorizeRoles(...VALID_ROLES),
    requireActiveOrganization
];

router.get("/outgoing", ...authenticatedOrganizationMember, getOutgoingTransfers);
router.get("/incoming", ...authenticatedOrganizationMember, getIncomingTransfers);
router.get("/:transferId", ...authenticatedOrganizationMember, getTransferDetails);
router.post("/:transferId/accept", ...authenticatedOrganizationMember, acceptTransfer);
router.post("/:transferId/reject", ...authenticatedOrganizationMember, rejectTransfer);
router.post("/:transferId/cancel", ...authenticatedOrganizationMember, cancelTransfer);

module.exports = router;
