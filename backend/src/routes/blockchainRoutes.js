const express = require("express");
const router = express.Router();
const {
    verifyWalletNetwork,
    prepareAnchor,
    submitAnchor,
    getTransactionStatus
} = require("../controllers/blockchainController");
const { authenticateToken, authorizeRoles, VALID_ROLES } = require("../middleware/auth");
const { requireActiveOrganization } = require("../middleware/organization");

router.post("/verify-network", verifyWalletNetwork);
router.post(
    "/prepare",
    authenticateToken,
    authorizeRoles(...VALID_ROLES),
    requireActiveOrganization,
    prepareAnchor
);
router.post(
    "/submit",
    authenticateToken,
    authorizeRoles(...VALID_ROLES),
    requireActiveOrganization,
    submitAnchor
);
router.get("/tx/:txHash/status", getTransactionStatus);

module.exports = router;
