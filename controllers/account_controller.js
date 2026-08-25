const { getDriver } = require("../db/driver");
const {
  getAccountProfile,
  findTransferLoops,
  findSharedIdentityPeers,
  detectStructuring,
  detectHubActivity,
  findIdentityBridges,
  findDetectionSummary,
} = require("../cypher/queries");
const AppError = require("../utils/app_error");
const catchAsync = require("../utils/catch_async");

/* ---------------------------------------------------------------------------
 * Account investigation endpoints. Every handler:
 *   - validates/clamps user input before it reaches the query layer
 *   - runs parameterised Cypher only (see cypher/queries.js)
 *   - returns JSON the dashboard renders with loading/empty/error states
 * ------------------------------------------------------------------------- */

const ACCOUNT_ID_PATTERN = /^ACC-\d+$/;

const assertValidAccountId = (id) => {
  if (!ACCOUNT_ID_PATTERN.test(id ?? "")) {
    throw new AppError(
      `Invalid account id '${id}'. Expected format: ACC-<number>, e.g. ACC-1000.`,
      400,
    );
  }
};

const positiveInt = (raw, fallback, max = 10000) => {
  const n = Number.parseInt(raw, 10);
  if (Number.isNaN(n)) return fallback;
  return Math.max(1, Math.min(n, max));
};

/** GET /api/v1/accounts/:id — profile header card. */
exports.getAccount = catchAsync(async (req, res) => {
  const { id } = req.params;
  assertValidAccountId(id);

  const profile = await getAccountProfile(getDriver(), id);
  if (!profile) throw new AppError(`No account found with id '${id}'.`, 404);

  res.status(200).json({ status: "success", data: profile });
});

/**
 * GET /api/v1/accounts/:id/loops — detection #1: circular transfer loops.
 * Query params: minHops (2–8), maxHops (min..8), limit (<=50).
 */
exports.getLoops = catchAsync(async (req, res) => {
  const { id } = req.params;
  assertValidAccountId(id);

  const minHops = positiveInt(req.query.minHops, 3, 8);
  const maxHops = Math.min(Math.max(positiveInt(req.query.maxHops, 6, 8), minHops), 8);
  const limit = positiveInt(req.query.limit, 20, 50);

  const result = await findTransferLoops(getDriver(), id, { minHops, maxHops, limit });
  res.status(200).json({ status: "success", data: result });
});

/** GET /api/v1/accounts/:id/shared-identity — detection #2. */
exports.getSharedIdentity = catchAsync(async (req, res) => {
  const { id } = req.params;
  assertValidAccountId(id);

  const result = await findSharedIdentityPeers(getDriver(), id);
  res.status(200).json({ status: "success", data: result });
});

/**
 * GET /api/v1/accounts/:id/structuring — detection #3.
 * Query params: reportingThreshold, windowDays (<=90), minTransfers (<=100).
 */
exports.getStructuring = catchAsync(async (req, res) => {
  const { id } = req.params;
  assertValidAccountId(id);

  const reportingThreshold = positiveInt(req.query.reportingThreshold, 10000, 1000000);
  const windowDays = positiveInt(req.query.windowDays, 7, 90);
  const minTransfers = positiveInt(req.query.minTransfers, 5, 100);

  const result = await detectStructuring(getDriver(), id, {
    reportingThreshold,
    windowDays,
    minTransfers,
  });
  res.status(200).json({ status: "success", data: result });
});

/** GET /api/v1/accounts/:id/hub — detection #4: fan-out/fan-in mule hub. */
exports.getHub = catchAsync(async (req, res) => {
  const { id } = req.params;
  assertValidAccountId(id);

  const fanOutThreshold = positiveInt(req.query.fanOutThreshold, 10, 500);
  const fanInThreshold = positiveInt(req.query.fanInThreshold, 10, 500);

  const result = await detectHubActivity(getDriver(), id, {
    fanOutThreshold,
    fanInThreshold,
  });
  res.status(200).json({ status: "success", data: result });
});

/** GET /api/v1/accounts/:id/bridge — detection #5: multi-hop identity bridge. */
exports.getBridges = catchAsync(async (req, res) => {
  const { id } = req.params;
  assertValidAccountId(id);

  const limit = positiveInt(req.query.limit, 5, 25);
  const result = await findIdentityBridges(getDriver(), id, { limit });
  res.status(200).json({ status: "success", data: result });
});

/** GET /api/v1/accounts/detections/summary — global pattern → suspect lists. */
exports.getDetectionsSummary = catchAsync(async (req, res) => {
  const reportingThreshold = positiveInt(req.query.reportingThreshold, 10000, 1000000);
  const windowDays = positiveInt(req.query.windowDays, 7, 365);
  const minTransfers = positiveInt(req.query.minTransfers, 5, 50);
  const fanThreshold = positiveInt(req.query.fanThreshold, 10, 500);

  const result = await findDetectionSummary(getDriver(), {
    reportingThreshold,
    windowDays,
    minTransfers,
    fanThreshold,
  });
  res.status(200).json({ status: "success", data: result });
});

/**
 * GET /api/v1/accounts/:id/risk-summary — one call powering the dashboard
 * risk panel: all five detectors plus a transparent weighted score.
 *
 * Scoring weights (deliberately simple and explainable):
 *   +40  circular laundering loop        +35  identity bridge to a flagged acct
 *   +30  flagged shared-identity peer    +20  structuring pattern
 *   +15  mule-hub fan-out/fan-in         capped at 100
 */
exports.getRiskSummary = catchAsync(async (req, res) => {
  const { id } = req.params;
  assertValidAccountId(id);

  const driver = getDriver();
  const [profile, loops, sharedIdentity, structuring, hub, bridges] = await Promise.all([
    getAccountProfile(driver, id),
    findTransferLoops(driver, id),
    findSharedIdentityPeers(driver, id),
    detectStructuring(driver, id),
    detectHubActivity(driver, id),
    findIdentityBridges(driver, id),
  ]);
  if (!profile) throw new AppError(`No account found with id '${id}'.`, 404);

  const flags = [];
  if (profile.account.status === "flagged") {
    flags.push({
      key: "flaggedStatus",
      label: "Already flagged by compliance",
      weight: 45,
      detail: "Account status in the graph is 'flagged'",
    });
  }
  if (loops.loopCount > 0) {
    flags.push({
      key: "loops",
      label: "Circular transfer loop",
      weight: 40,
      detail: `${loops.loopCount} loop(s), largest volume ${Math.round(
        Math.max(...loops.loops.map((l) => l.totalVolume)),
      ).toLocaleString("en-US")} USD`,
    });
  }
  if (bridges.bridgeCount > 0) {
    flags.push({
      key: "bridge",
      label: "Identity bridge to flagged account",
      weight: 35,
      detail: bridges.bridges.map((b) => b.flaggedPeer).join(", "),
    });
  }
  if (sharedIdentity.flaggedPeerCount > 0) {
    flags.push({
      key: "sharedFlaggedPeer",
      label: "Shares identity attributes with flagged account",
      weight: 30,
      detail: `${sharedIdentity.flaggedPeerCount} flagged peer(s) of ${sharedIdentity.peerCount} total peers`,
    });
  }
  if (structuring.structured) {
    flags.push({
      key: "structuring",
      label: "Structuring below reporting threshold",
      weight: 20,
      detail: `${structuring.smallTransfers} transfers / ${structuring.parameters.windowDays}d, ${Math.round(
        structuring.totalMoved,
      ).toLocaleString("en-US")} USD total`,
    });
  }
  if (hub.isHub) {
    flags.push({
      key: "hub",
      label: "Fan-out/fan-in hub activity",
      weight: 15,
      detail: `${hub.fanOut} recipients / ${hub.fanIn} senders`,
    });
  }

  const riskScore = Math.min(100, flags.reduce((total, flag) => total + flag.weight, 0));

  res.status(200).json({
    status: "success",
    data: {
      accountId: id,
      account: profile.account,
      transferStats: {
        sentCount: profile.sentCount,
        sentTotal: profile.sentTotal,
        receivedCount: profile.receivedCount,
        receivedTotal: profile.receivedTotal,
        deviceCount: profile.deviceCount,
      },
      riskScore,
      flags,
      detectors: {
        loops: loops.loopCount,
        bridgeToFlagged: bridges.bridgeCount,
        sharedIdentityPeers: sharedIdentity.peerCount,
        flaggedSharedIdentityPeers: sharedIdentity.flaggedPeerCount,
        structured: structuring.structured,
        isHub: hub.isHub,
      },
    },
  });
});
