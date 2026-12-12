const express = require("express");
const router = express.Router();

const {
    getAllProducts,
    createProduct,
    getProductByBatchId
} = require("../controllers/productController");
const { authenticateToken, authorizeRoles } = require("../middleware/auth");

router.get("/", getAllProducts);
router.post("/", authenticateToken, authorizeRoles("ADMIN", "PRODUCER"), createProduct);
router.get("/:batchId", getProductByBatchId);

module.exports = router;
