const express = require("express");
const router = express.Router();
const controller = require("../controllers/account_controller");

// NOTE: declared before '/:id' so Express doesn't treat "detections" as an id.
router.route("/detections/summary").get(controller.getDetectionsSummary);
router.route("/:id").get(controller.getAccount);
router.route("/:id/loops").get(controller.getLoops);
router.route("/:id/shared-identity").get(controller.getSharedIdentity);
router.route("/:id/structuring").get(controller.getStructuring);
router.route("/:id/hub").get(controller.getHub);
router.route("/:id/bridge").get(controller.getBridges);
router.route("/:id/risk-summary").get(controller.getRiskSummary);

module.exports = router;
