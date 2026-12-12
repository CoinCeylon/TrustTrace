const express = require("express");
const router = express.Router();
const {
    verifyWalletNetwork,
    prepareAnchor,
    submitAnchor,
    getTransactionStatus
} = require("../controllers/blockchainController");
const { authenticateToken, authorizeRoles, VALID_ROLES } = require("../middleware/auth");

router.post("/verify-network", verifyWalletNetwork);
router.post("/prepare", authenticateToken, authorizeRoles(...VALID_ROLES), prepareAnchor);
router.post("/submit", authenticateToken, authorizeRoles(...VALID_ROLES), submitAnchor);
router.get("/tx/:txHash/status", getTransactionStatus);

module.exports = router;
