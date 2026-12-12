const express = require("express");
const router = express.Router();

const {
    addProductEvent,
    getProductEvents
} = require("../controllers/eventController");
const { authenticateToken, authorizeRoles, VALID_ROLES } = require("../middleware/auth");

router.post("/:batchId/events", authenticateToken, authorizeRoles(...VALID_ROLES), addProductEvent);
router.get("/:batchId/events", getProductEvents);

module.exports = router;