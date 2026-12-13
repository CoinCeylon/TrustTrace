const express = require("express");
const router = express.Router();

const {
    getAllProducts,
    createProduct,
    getProductByBatchId
} = require("../controllers/productController");
const { authenticateToken, authorizeRoles, VALID_ROLES } = require("../middleware/auth");
const { requireActiveOrganization } = require("../middleware/organization");
const { initiateTransfer } = require("../controllers/custodyTransferController");

router.get("/", getAllProducts);
router.post(
    "/",
    authenticateToken,
    authorizeRoles("ADMIN", "PRODUCER"),
    requireActiveOrganization,
    createProduct
);
router.post(
    "/:batchId/custody-transfers",
    authenticateToken,
    authorizeRoles(...VALID_ROLES),
    requireActiveOrganization,
    initiateTransfer
);
router.get("/:batchId", getProductByBatchId);

module.exports = router;
