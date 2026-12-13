const express = require("express");
const router = express.Router();

const {
    addProductEvent,
    getProductEvents
} = require("../controllers/eventController");
const { authenticateToken, authorizeRoles, VALID_ROLES } = require("../middleware/auth");
const { requireActiveOrganization } = require("../middleware/organization");

router.post(
    "/:batchId/events",
    authenticateToken,
    authorizeRoles(...VALID_ROLES),
    requireActiveOrganization,
    addProductEvent
);
router.get("/:batchId/events", getProductEvents);

module.exports = router;