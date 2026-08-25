const { buildSubgraph, temporalToIso } = require("../utils/serialize");
const { canonicalCycleKey } = require("../utils/loop_dedupe");

/* ---------------------------------------------------------------------------
 * Cypher query layer for the AML detector.
 *
 * Every query is parameterised — user-supplied values NEVER enter query
 * strings. The only interpolated fragments are clamped integers (hop counts)
 * and generated variable names required by CogODB engine limitations
 * documented inline below.
 *
 * Each function takes the driver and manages its own sessions via
 * driver.executeQuery, so callers never touch driver internals.
 * ------------------------------------------------------------------------- */

/**
 * Hop-range bounds cannot be passed as driver parameters on CognoDB
 * (`* $min..$max` is rejected by its parser), and explicit multi-hop patterns
 * need one bound variable per hop. Bounds are therefore validated/clamped to
 * small integers here before interpolation — internal constants only, never
 * user-controlled strings.
 */
const clampInt = (value, fallback, max = 8) => {
  const n = Number.parseInt(value, 10);
  if (Number.isNaN(n)) return fallback;
  return Math.max(1, Math.min(n, max));
};

/**
 * 1. Circular transfer loops (money laundering).
 *
 * ENGINE NOTE: two CogODB quirks shape this implementation:
 *   a) Variable-length paths enforce NODE-uniqueness, so `-[:REL*3..6]->` can
 *      never traverse back to its start node — cycle closure always returns
 *      zero rows. Workaround: one explicit fixed-hop pattern per length,
 *      where node repeats are permitted.
 *   b) Returned `path` values are truncated to their final hop, so each hop's
 *      relationship/node is bound explicitly (r1..rk) and the route, nodes
 *      and edges are assembled app-side.
 */
const LOOP_QUERY_CACHE = new Map();

const loopQueryFor = (hops) => {
  if (LOOP_QUERY_CACHE.has(hops)) return LOOP_QUERY_CACHE.get(hops);

  const nodeVars = Array.from({ length: hops - 1 }, (_, i) => `n${i + 1}`);
  const relVars = Array.from({ length: hops }, (_, i) => `r${i + 1}`);

  let pattern = `(a:Account {id: $accountId})`;
  nodeVars.forEach((nodeVar, i) => {
    pattern += `-[${relVars[i]}:TRANSFERRED_TO]->(${nodeVar}:Account)`;
  });
  pattern += `-[${relVars[hops - 1]}:TRANSFERRED_TO]->(a)`;

  const routeList = ["a.id", ...nodeVars.map((v) => `${v}.id`), "a.id"];
  const nodeList = ["a", ...nodeVars];
  const edgeList = relVars.map(
    (rel) =>
      `{type: 'TRANSFERRED_TO', props: {txId: ${rel}.txId, amount: ${rel}.amount, currency: ${rel}.currency, timestamp: toString(${rel}.timestamp), status: ${rel}.status}}`,
  );

  const query = `
    MATCH path = ${pattern}
    RETURN [${routeList.join(", ")}] AS route,
           [${nodeList.map((v) => `{labels: labels(${v}), props: properties(${v})}`).join(", ")}] AS nodes,
           [${edgeList.join(", ")}] AS edges,
           reduce(total = 0.0, r IN [${relVars.join(", ")}] | total + r.amount) AS totalVolume
    LIMIT $limit`;

  LOOP_QUERY_CACHE.set(hops, query);
  return query;
};

const findTransferLoops = async (
  driver,
  accountId,
  { minHops = 3, maxHops = 6, limit = 20 } = {},
) => {
  const minHopCount = Math.max(2, clampInt(minHops, 3));
  const maxHopCount = Math.max(minHopCount, clampInt(maxHops, 6));

  // One fixed-hop query per length (engine quirk above); run them
  // concurrently so worst-case latency stays at one query, not six.
  const hopCounts = [];
  for (let hops = minHopCount; hops <= maxHopCount; hops++) hopCounts.push(hops);

  const perHopResults = await Promise.all(
    hopCounts.map(async (hops) => {
      const { records } = await driver.executeQuery(loopQueryFor(hops), { accountId, limit });
      return records.map((record) => ({ hops, record }));
    }),
  );

  const seen = new Set();
  const loops = [];

  for (const { record } of perHopResults.flat()) {
    if (loops.length >= limit) break;

    const route = record.get("route");
    const canonicalKey = canonicalCycleKey(route);
    if (seen.has(canonicalKey)) continue;
    seen.add(canonicalKey);

    loops.push({
      accounts: route.slice(0, -1),
      hops: route.length - 1,
      totalVolume: record.get("totalVolume"),
      // The query's node list does not repeat the origin at the end, while
      // its edge list DOES include the closing hop. Re-append the origin
      // node so buildSubgraph's "edge i links node i -> node i+1" contract
      // holds for the final relationship too (otherwise its target is lost).
      graph: buildSubgraph(
        [...record.get("nodes"), record.get("nodes")[0]],
        record.get("edges"),
      ),
    });
  }

  return { accountId, loopCount: loops.length, loops };
};

/**
 * 2. Shared identity clustering.
 *
 * UNION across every secondary identifier two accounts can share:
 * phone, address, SSNID hash, device, and device→IP co-location.
 */
const findSharedIdentityPeers = async (driver, accountId) => {
  const { records } = await driver.executeQuery(
    `
    MATCH (a1:Account {id: $accountId})-[:REGISTERED_WITH]->(shared)<-[:REGISTERED_WITH]-(a2:Account)
    WHERE a2.id <> $accountId
    RETURN a2.id AS peerId, a2.status AS peerStatus, 'PhoneNumber' AS sharedVia,
           shared.number AS sharedValue
    UNION
    MATCH (:Account {id: $accountId})-[:LOCATED_AT]->(shared)<-[:LOCATED_AT]-(a2:Account)
    WHERE a2.id <> $accountId
    RETURN a2.id AS peerId, a2.status AS peerStatus, 'Address' AS sharedVia,
           shared.id AS sharedValue
    UNION
    MATCH (:Account {id: $accountId})-[:IDENTIFIED_BY]->(shared)<-[:IDENTIFIED_BY]-(a2:Account)
    WHERE a2.id <> $accountId
    RETURN a2.id AS peerId, a2.status AS peerStatus, 'SSNID' AS sharedVia,
           shared.hash AS sharedValue
    UNION
    MATCH (:Account {id: $accountId})-[:LOGGED_IN_FROM]->(shared)<-[:LOGGED_IN_FROM]-(a2:Account)
    WHERE a2.id <> $accountId
    RETURN a2.id AS peerId, a2.status AS peerStatus, 'Device' AS sharedVia,
           shared.deviceId AS sharedValue
    UNION
    MATCH (:Account {id: $accountId})-[:LOGGED_IN_FROM]->(:Device)-[:CONNECTED_VIA]->
          (shared:IPAddress)<-[:CONNECTED_VIA]-(:Device)<-[:LOGGED_IN_FROM]-(a2:Account)
    WHERE a2.id <> $accountId
    RETURN a2.id AS peerId, a2.status AS peerStatus, 'IPAddress' AS sharedVia,
           shared.ip AS sharedValue`,
    { accountId },
  );

  const peers = new Map();
  for (const record of records) {
    const peerId = record.get("peerId");
    if (!peers.has(peerId)) {
      peers.set(peerId, {
        peerId,
        peerStatus: record.get("peerStatus"),
        sharedVia: [],
      });
    }
    peers
      .get(peerId)
      .sharedVia.push({ type: record.get("sharedVia"), value: record.get("sharedValue") });
  }

  /* Star-shaped visualisation subgraph: origin account in the middle,
   * each shared attribute node branching out to the peers that also have it.
   * Edge types are derived ("SHARED_*") because a peer may be reachable via a
   * different relationship than the origin (e.g. IPs are reached THROUGH
   * devices); the card copy already frames them as shared attributes. */
  const ID_PROP_BY_TYPE = {
    PhoneNumber: "number",
    Address: "id",
    SSNID: "hash",
    Device: "deviceId",
    IPAddress: "ip",
  };
  const EDGE_TYPE_BY_VIA = {
    PhoneNumber: "SHARED_PHONE",
    Address: "SHARED_ADDRESS",
    SSNID: "SHARED_SSNID",
    Device: "SHARED_DEVICE",
    IPAddress: "SHARED_IP",
  };

  const originKey = `Account#${accountId}`;
  const nodesById = new Map([
    [originKey, { key: originKey, labels: ["Account"], properties: { id: accountId } }],
  ]);
  const edges = [];

  for (const [peerId, peer] of peers) {
    const peerKey = `Account#${peerId}`;
    if (!nodesById.has(peerKey)) {
      nodesById.set(peerKey, {
        key: peerKey,
        labels: ["Account"],
        properties: { id: peerId, status: peer.peerStatus },
      });
    }
    for (const via of peer.sharedVia) {
      const attrKey = `${via.type}#${via.value}`;
      if (!nodesById.has(attrKey)) {
        nodesById.set(attrKey, {
          key: attrKey,
          labels: [via.type],
          properties: { [ID_PROP_BY_TYPE[via.type] ?? "id"]: via.value },
        });
      }
      edges.push({
        source: originKey,
        target: attrKey,
        type: EDGE_TYPE_BY_VIA[via.type] ?? "SHARED",
        properties: {},
      });
      edges.push({
        source: attrKey,
        target: peerKey,
        type: EDGE_TYPE_BY_VIA[via.type] ?? "SHARED",
        properties: {},
      });
    }
  }

  return {
    accountId,
    peerCount: peers.size,
    flaggedPeerCount: [...peers.values()].filter((p) => p.peerStatus === "flagged").length,
    peers: [...peers.values()],
    graph: { nodes: [...nodesById.values()], edges },
  };
};

/**
 * 3. Structuring detection — many small transfers just under a reporting
 * threshold inside a short window.
 */
const detectStructuring = async (
  driver,
  accountId,
  { reportingThreshold = 10000, windowDays = 7, minTransfers = 5 } = {},
) => {
  const { records } = await driver.executeQuery(
    `
    MATCH (a:Account {id: $accountId})-[t:TRANSFERRED_TO]->(:Account)
    WHERE t.amount < $reportingThreshold
      AND t.timestamp > datetime() - duration({days: $windowDays})
    WITH t ORDER BY t.timestamp DESC
    WITH collect({txId: t.txId, amount: t.amount, timestamp: t.timestamp}) AS transfers
    RETURN size(transfers) AS smallTransfers,
           reduce(total = 0.0, x IN transfers | total + x.amount) AS totalMoved,
           transfers`,
    { accountId, reportingThreshold, windowDays, minTransfers },
  );

  const row = records[0];
  if (!row) return { accountId, structured: false, smallTransfers: 0, totalMoved: 0, transfers: [] };

  const smallTransfers = row.get("smallTransfers");
  return {
    accountId,
    parameters: { reportingThreshold, windowDays, minTransfers },
    structured: smallTransfers >= minTransfers,
    smallTransfers,
    totalMoved: row.get("totalMoved"),
    transfers: temporalToIso(row.get("transfers")),
  };
};

/**
 * 4. Fan-out / fan-in hub detection ("mule" pattern) — one account
 * distributing to many, or many collecting into one.
 */
const detectHubActivity = async (
  driver,
  accountId,
  { fanOutThreshold = 10, fanInThreshold = 10 } = {},
) => {
  const { records } = await driver.executeQuery(
    `
    MATCH (:Account {id: $accountId})-[:TRANSFERRED_TO]->(recipient:Account)
    WITH count(DISTINCT recipient) AS fanOut
    OPTIONAL MATCH (:Account {id: $accountId})<-[:TRANSFERRED_TO]-(sender:Account)
    WITH fanOut, count(DISTINCT sender) AS fanIn
    RETURN fanOut, fanIn`,
    { accountId },
  );

  const row = records[0];
  const fanOut = row ? row.get("fanOut") : 0;
  const fanIn = row ? row.get("fanIn") : 0;
  return {
    accountId,
    fanOut,
    fanIn,
    isHub: fanOut > fanOutThreshold || fanIn > fanInThreshold,
    parameters: { fanOutThreshold, fanInThreshold },
  };
};

/**
 * 5. Multi-hop identity bridge — does this account reach any flagged account
 * within N hops over ANY shared attribute? One undirected pattern match over
 * five mixed relationship types; the strongest showcase of the graph model.
 *
 * Returns routes/nodes/edges as lists because CogODB truncates materialized
 * Path values (see utils/serialize.js).
 */
const BRIDGE_QUERY = `
  MATCH path = (a:Account {id: $accountId})
               -[:LOGGED_IN_FROM|CONNECTED_VIA|REGISTERED_WITH|LOCATED_AT|IDENTIFIED_BY*2..4]-
               (flagged:Account {status: 'flagged'})
  WHERE all(x IN nodes(path)[1..-1] WHERE coalesce(x.status, '') <> 'flagged')
  RETURN [n IN nodes(path) | coalesce(n.id, n.deviceId, n.number, n.ip, n.hash)] AS route,
         [n IN nodes(path) | {labels: labels(n), props: properties(n)}] AS nodes,
         [r IN relationships(path) | {type: type(r), props: properties(r)}] AS edges,
         length(path) AS hops,
         flagged.id AS flaggedPeer
  ORDER BY hops ASC
  LIMIT $limit`;

const findIdentityBridges = async (driver, accountId, { maxHops = 4, limit = 5 } = {}) => {
  void maxHops; // traversal is fixed at 2..4 by the engine quirk workarounds above

  const { records } = await driver.executeQuery(BRIDGE_QUERY, { accountId, limit });

  const bridges = new Map();
  for (const record of records) {
    const flaggedPeer = record.get("flaggedPeer");
    if (bridges.has(flaggedPeer)) continue;
    bridges.set(flaggedPeer, {
      flaggedPeer,
      hops: record.get("hops"),
      graph: buildSubgraph(record.get("nodes"), record.get("edges")),
    });
  }

  return {
    accountId,
    bridgeCount: bridges.size,
    bridges: [...bridges.values()],
  };
};

/** Account profile with transfer aggregates for the dashboard header. */
const getAccountProfile = async (driver, accountId) => {
  const { records } = await driver.executeQuery(
    `
    MATCH (a:Account {id: $accountId})
    CALL {
      WITH a
      OPTIONAL MATCH (a)-[out:TRANSFERRED_TO]->()
      RETURN count(out) AS sentCount, coalesce(sum(out.amount), 0.0) AS sentTotal
    }
    CALL {
      WITH a
      OPTIONAL MATCH (a)<-[inc:TRANSFERRED_TO]-()
      RETURN count(inc) AS receivedCount, coalesce(sum(inc.amount), 0.0) AS receivedTotal
    }
    OPTIONAL MATCH (a)-[:LOGGED_IN_FROM]->(d:Device)
    RETURN a { .* } AS account,
           sentCount, sentTotal, receivedCount, receivedTotal,
           count(DISTINCT d) AS deviceCount`,
    { accountId },
  );

  const row = records[0];
  if (!row) return null;

  const account = row.get("account") ?? {};
  const serializedAccount = {};
  for (const [key, value] of Object.entries(account)) serializedAccount[key] = temporalToIso(value);

  return {
    account: serializedAccount,
    sentCount: row.get("sentCount"),
    sentTotal: row.get("sentTotal"),
    receivedCount: row.get("receivedCount"),
    receivedTotal: row.get("receivedTotal"),
    deviceCount: row.get("deviceCount"),
  };
};

/**
 * Global detection summary — powers the dashboard's "browse by pattern"
 * suspect lists. Runs each detector across the WHOLE graph (LIMITed) and
 * returns per-category suspect rows: { accountId, riskScore, evidence }.
 *
 * Scores use the exact weights of the per-account risk summary
 * (see controllers/account_controller.js): flagged 45, loop 40,
 * bridge-to-flagged 35, shares-identity-with-flagged 30, structuring 20,
 * hub 15 — capped at 100. List score therefore equals the detail view.
 */
const RISK_WEIGHTS = {
  flagged: 45,
  loop: 40,
  bridgeToFlagged: 35,
  clusterWithFlagged: 30,
  structuring: 20,
  hub: 15,
};

const GLOBAL_LOOP_QUERIES = [3, 4, 5, 6].map((hops) => {
  const nodeVars = Array.from({ length: hops - 1 }, (_, i) => `n${i + 1}`);
  const relVars = Array.from({ length: hops }, (_, i) => `r${i + 1}`);

  let pattern = `(a:Account)`;
  nodeVars.forEach((nodeVar, i) => {
    pattern += `-[${relVars[i]}:TRANSFERRED_TO]->(${nodeVar}:Account)`;
  });
  pattern += `-[${relVars[hops - 1]}:TRANSFERRED_TO]->(a)`;

  return `
    MATCH ${pattern}
    RETURN a.id AS accountId,
           count(*) AS cycles,
           reduce(total = 0.0, r IN [${relVars.join(", ")}] | total + r.amount) AS volume
    LIMIT $loopPathsPerHop`;
});

/**
 * Cluster detection split into parallel-friendly branches (one per shared
 * identifier type) instead of one UNION mega-query — CogODB round-trips are
 * expensive, so wall-clock time follows the slowest branch, not their sum.
 */
const GLOBAL_CLUSTER_PAIR_QUERIES = [
  `MATCH (a1:Account)-[:REGISTERED_WITH]->(s)<-[:REGISTERED_WITH]-(a2:Account)
   WHERE a1.id <> a2.id
   RETURN a1.id AS one, a2.id AS two
   LIMIT $pairLimit`,
  `MATCH (a1:Account)-[:LOCATED_AT]->(s)<-[:LOCATED_AT]-(a2:Account)
   WHERE a1.id <> a2.id
   RETURN a1.id AS one, a2.id AS two
   LIMIT $pairLimit`,
  `MATCH (a1:Account)-[:IDENTIFIED_BY]->(s)<-[:IDENTIFIED_BY]-(a2:Account)
   WHERE a1.id <> a2.id
   RETURN a1.id AS one, a2.id AS two
   LIMIT $pairLimit`,
  `MATCH (a1:Account)-[:LOGGED_IN_FROM]->(s)<-[:LOGGED_IN_FROM]-(a2:Account)
   WHERE a1.id <> a2.id
   RETURN a1.id AS one, a2.id AS two
   LIMIT $pairLimit`,
  `MATCH (a1:Account)-[:LOGGED_IN_FROM]->(:Device)-[:CONNECTED_VIA]->
        (s:IPAddress)<-[:CONNECTED_VIA]-(:Device)<-[:LOGGED_IN_FROM]-(a2:Account)
   WHERE a1.id <> a2.id
   RETURN a1.id AS one, a2.id AS two
   LIMIT $pairLimit`,
];

const findDetectionSummary = async (
  driver,
  {
    reportingThreshold = 10000,
    windowDays = 7,
    minTransfers = 5,
    fanThreshold = 10,
    loopPathsPerHop = 200,
    pairLimit = 5000,
    bridgeAccounts = 500,
  } = {},
) => {
  /* Every detector query is independent — run them ALL concurrently.
   * With ~1-3s round-trips to a hosted CogODB, wall time is the slowest
   * branch instead of the sum of twelve sequential queries. */
  const [
    loopResults,
    clusterResults,
    flaggedRecords,
    bridgeRecords,
    structuringRecords,
    hubRecords,
  ] = await Promise.all([
    Promise.all(
      GLOBAL_LOOP_QUERIES.map((query) =>
        driver.executeQuery(query, { loopPathsPerHop }),
      ),
    ),
    Promise.all(
      GLOBAL_CLUSTER_PAIR_QUERIES.map((query) =>
        driver.executeQuery(query, { pairLimit }),
      ),
    ),
    driver.executeQuery(`MATCH (a:Account {status: 'flagged'}) RETURN a.id AS accountId`),
    driver.executeQuery(
      `
      MATCH path = (a:Account)
                   -[:LOGGED_IN_FROM|CONNECTED_VIA|REGISTERED_WITH|LOCATED_AT|IDENTIFIED_BY*2..4]-
                   (flagged:Account {status: 'flagged'})
      WHERE all(x IN nodes(path)[1..-1] WHERE coalesce(x.status, '') <> 'flagged')
      RETURN DISTINCT a.id AS accountId
      LIMIT $bridgeAccounts`,
      { bridgeAccounts },
    ),
    driver.executeQuery(
      `
      MATCH (a:Account)-[t:TRANSFERRED_TO]->(:Account)
      WHERE t.amount < $reportingThreshold
        AND t.timestamp > datetime() - duration({days: $windowDays})
      WITH a, count(t) AS transfers, sum(t.amount) AS totalMoved
      WHERE transfers >= $minTransfers
      RETURN a.id AS accountId, transfers, totalMoved`,
      { reportingThreshold, windowDays, minTransfers },
    ),
    driver.executeQuery(
      `
      MATCH (a:Account)
      OPTIONAL MATCH (a)-[:TRANSFERRED_TO]->(recipient:Account)
      WITH a, count(DISTINCT recipient) AS fanOut
      OPTIONAL MATCH (a)<-[:TRANSFERRED_TO]-(sender:Account)
      WITH a, fanOut, count(DISTINCT sender) AS fanIn
      WHERE fanOut > $fanThreshold OR fanIn > $fanThreshold
      RETURN a.id AS accountId, fanOut, fanIn`,
      { fanThreshold },
    ),
  ]);

  /* ---- 1. Laundering rings: every account sitting on a closed cycle ---- */
  const loopsByAccount = new Map();
  for (const { records } of loopResults) {
    for (const row of records) {
      const id = row.get("accountId");
      const prev = loopsByAccount.get(id) ?? { cycles: 0, volume: 0 };
      loopsByAccount.set(id, {
        cycles: Math.max(prev.cycles, Number(row.get("cycles"))),
        volume: Math.max(prev.volume, Number(row.get("volume"))),
      });
    }
  }

  /* ---- 2. Identity clusters: adjacency over every shared attribute ----- */
  const neighbours = new Map();
  for (const { records } of clusterResults) {
    for (const row of records) {
      const one = row.get("one");
      const two = row.get("two");
      if (!neighbours.has(one)) neighbours.set(one, new Set());
      if (!neighbours.has(two)) neighbours.set(two, new Set());
      neighbours.get(one).add(two);
      neighbours.get(two).add(one);
    }
  }

  /* ---- 3. Flagged + bridge sets ---------------------------------------- */
  const flaggedSet = new Set(flaggedRecords.records.map((r) => r.get("accountId")));
  const bridgeSet = new Set(bridgeRecords.records.map((r) => r.get("accountId")));

  /* ---- 4/5. Structuring & hub lookups ----------------------------------- */
  const structuringByAccount = new Map(
    structuringRecords.records.map((r) => [
      r.get("accountId"),
      { transfers: Number(r.get("transfers")), totalMoved: Number(r.get("totalMoved")) },
    ]),
  );
  const hubByAccount = new Map(
    hubRecords.records.map((r) => [
      r.get("accountId"),
      { fanOut: Number(r.get("fanOut")), fanIn: Number(r.get("fanIn")) },
    ]),
  );

  /* ---- Score every suspect once, then bucket into categories ---------- */
  const scores = new Map();
  const bump = (id, weight) => scores.set(id, Math.min(100, (scores.get(id) ?? 0) + weight));

  for (const id of bridgeSet) bump(id, RISK_WEIGHTS.bridgeToFlagged);

  const fmtUsd = (v) =>
    new Intl.NumberFormat("en-US", {
      style: "currency",
      currency: "USD",
      maximumFractionDigits: 0,
    }).format(v);

  const launderingSuspects = [];
  for (const [id, info] of loopsByAccount) {
    bump(id, RISK_WEIGHTS.loop);
    launderingSuspects.push({
      accountId: id,
      evidence: `${info.cycles} closed cycle(s) · ${fmtUsd(info.volume)} laundered`,
    });
  }

  const clusterSuspects = [];
  for (const [id, peers] of neighbours) {
    const flaggedPeers = [...peers].filter((p) => flaggedSet.has(p)).length;
    if (flaggedPeers > 0) bump(id, RISK_WEIGHTS.clusterWithFlagged);
    else continue; // only list accounts whose cluster touches crime
    clusterSuspects.push({
      accountId: id,
      evidence: `${peers.size} shared-attribute peer(s) · ${flaggedPeers} flagged`,
    });
  }
  // Cluster members without any flagged partner still belong to the category.
  for (const [id, peers] of neighbours) {
    if ([...peers].some((p) => flaggedSet.has(p))) continue;
    clusterSuspects.push({
      accountId: id,
      evidence: `${peers.size} shared-attribute peer(s) · none flagged`,
    });
  }

  const structuringSuspects = [];
  for (const [id, info] of structuringByAccount) {
    bump(id, RISK_WEIGHTS.structuring);
    structuringSuspects.push({
      accountId: id,
      evidence: `${info.transfers} sub-threshold transfers · ${fmtUsd(info.totalMoved)} total`,
    });
  }

  const hubSuspects = [];
  for (const [id, info] of hubByAccount) {
    bump(id, RISK_WEIGHTS.hub);
    hubSuspects.push({
      accountId: id,
      evidence: `fans out to ${info.fanOut} · fans in from ${info.fanIn}`,
    });
  }

  const flaggedSuspects = [...flaggedSet].map((id) => {
    bump(id, RISK_WEIGHTS.flagged);
    return { accountId: id, evidence: "Manually flagged by compliance" };
  });

  const byRiskDesc = (a, b) => (scores.get(b.accountId) ?? 0) - (scores.get(a.accountId) ?? 0);
  const withScore = (suspects) =>
    suspects
      .map((s) => ({ ...s, riskScore: scores.get(s.accountId) ?? 0 }))
      .sort(byRiskDesc);

  return {
    parameters: { reportingThreshold, windowDays, minTransfers, fanThreshold },
    categories: [
      {
        key: "launderingRing",
        label: "Laundering ring",
        description: "Accounts sitting on closed transfer cycles",
        suspects: withScore(launderingSuspects),
      },
      {
        key: "identityCluster",
        label: "Identity cluster",
        description: "Accounts sharing phones, addresses, SSNIDs, devices or IPs",
        suspects: withScore(clusterSuspects),
      },
      {
        key: "structuring",
        label: "Structuring",
        description: "Bursts of sub-reporting-threshold transfers",
        suspects: withScore(structuringSuspects),
      },
      {
        key: "hub",
        label: "Mule hub",
        description: "Fan-out / fan-in above threshold",
        suspects: withScore(hubSuspects),
      },
      {
        key: "flagged",
        label: "Flagged",
        description: "Accounts already flagged by compliance",
        suspects: withScore(flaggedSuspects),
      },
    ],
  };
};

module.exports = {
  findTransferLoops,
  findSharedIdentityPeers,
  detectStructuring,
  detectHubActivity,
  findIdentityBridges,
  getAccountProfile,
  findDetectionSummary,
};
