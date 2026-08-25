require("dotenv").config({ path: require("path").join(__dirname, "..", "config.env") });
const crypto = require("crypto");
const { getDriver, closeDriver } = require("../db/driver");

/* ---------------------------------------------------------------------------
 * Synthetic AML dataset seeder.
 *
 * Deterministic (seeded PRNG) so the planted crime patterns — laundering
 * rings, identity clusters, a mule hub, a structuring account — are always
 * reproducible for demos and tests. All writes are parameterised
 * UNWIND + MERGE batches (idempotent re-runs).
 *
 * SSNID nodes are seeded with SHA-256 hashes of clearly-fake random strings.
 * No real-world ID format is ever generated, raw or hashed.
 * ------------------------------------------------------------------------- */

const FRESH = process.argv.includes("--fresh");
const BATCH_SIZE = 500;

/* ----------------------------- deterministic RNG ------------------------- */

const makeRng = (seed) => {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

const randInt = (rng, min, max) => Math.floor(rng() * (max - min + 1)) + min;
const pick = (rng, arr) => arr[Math.floor(rng() * arr.length)];
const money = (rng, min, max) => Math.round((rng() * (max - min) + min) * 100) / 100;
const hex = (rng, len) =>
  Array.from({ length: len }, () => "0123456789abcdef"[Math.floor(rng() * 16)]).join("");
const iso = (date) => date.toISOString();
const daysAgo = (days) => new Date(Date.now() - days * 24 * 3600 * 1000);
const fakeSsnHash = (rng) =>
  crypto.createHash("sha256").update(`synthetic-identity-${hex(rng, 24)}`).digest("hex");

/* ------------------------------ name pools ------------------------------- */

const STREETS = ["Maple St", "Oak Ave", "Cedar Ln", "Palm Dr", "Elm Rd", "Birch Way", "Union Blvd", "King St", "Park Ave", "Hill Ct"];
const CITIES = ["Lagos", "Abuja", "Kano", "Ibadan", "Port Harcourt", "Enugu", "Kaduna", "Benin City"];
const STATES = ["LA", "FC", "KN", "OY", "PH", "EN", "KD", "ED"];
const ACCOUNT_TYPES = ["checking", "savings", "business"];
const OSES = ["iOS 17.5", "Android 14", "Windows 11", "macOS 14.5", "Ubuntu 24.04"];

/* --------------------------- dataset blueprint ---------------------------- */

const SEED = 20260824;
const CLEAN_ACCOUNTS = 300;
const RING_SIZES = [4, 5, 3];
const CLUSTER_SIZE = 5;
const FLAGGED_COUNT = 2;
const CLEAN_TRANSFERS = 650;

/* Exported so tests/demo scripts can point detection queries at planted crime. */
const SPECIAL_IDS = {
  rings: [], // rings[r][i] -> account id
  clusters: [[], [], []], // [deviceCluster, phoneCluster, addressSsnCluster]
  flagged: [],
  mule: null,
  structuring: null,
};

/* ------------------------------ generators -------------------------------- */

const buildAccounts = (rng) => {
  const accounts = [];
  let next = 1000;
  const newAccount = (status = "active") => {
    const account = {
      id: `ACC-${next++}`,
      status,
      accountType: pick(rng, ACCOUNT_TYPES),
      riskScore: 0,
      createdAt: iso(daysAgo(randInt(rng, 120, 900))),
    };
    accounts.push(account);
    return account.id;
  };

  for (let i = 0; i < CLEAN_ACCOUNTS; i++) newAccount();
  for (const size of RING_SIZES) {
    const ring = [];
    for (let i = 0; i < size; i++) ring.push(newAccount());
    SPECIAL_IDS.rings.push(ring);
  }
  for (let c = 0; c < 3; c++) {
    for (let i = 0; i < CLUSTER_SIZE; i++) SPECIAL_IDS.clusters[c].push(newAccount());
  }
  for (let f = 0; f < FLAGGED_COUNT; f++) SPECIAL_IDS.flagged.push(newAccount("flagged"));
  SPECIAL_IDS.mule = newAccount();
  SPECIAL_IDS.structuring = newAccount();
  return accounts;
};

const buildDevices = (rng, count) =>
  Array.from({ length: count }, (_, i) => ({
    deviceId: `DEV-${1000 + i}`,
    os: pick(rng, OSES),
    fingerprint: hex(rng, 16),
    firstSeen: iso(daysAgo(randInt(rng, 100, 800))),
  }));

const buildIps = (rng, count) =>
  Array.from({ length: count }, (_, i) => ({
    ip: `${pick(rng, ["192.0.2.", "198.51.100.", "203.0.113."])}${randInt(rng, 1, 254)}`,
    isp: pick(rng, ["Airtel", "MTN", "Glo", "9mobile", "Spectranet"]),
    country: "NG",
  }));

const buildPhones = (rng, count) =>
  Array.from({ length: count }, (_, i) => ({
    number: `+1555${String(2000000 + i).padStart(7, "0")}`,
    carrier: pick(rng, ["Airtel", "MTN", "Glo", "9mobile"]),
    verifiedAt: iso(daysAgo(randInt(rng, 90, 700))),
  }));

const buildAddresses = (rng, count) =>
  Array.from({ length: count }, (_, i) => ({
    id: `ADR-${1000 + i}`,
    street: `${randInt(rng, 1, 999)} ${pick(rng, STREETS)}`,
    city: pick(rng, CITIES),
    state: pick(rng, STATES),
    postalCode: String(randInt(rng, 100000, 999999)),
    geohash: hex(rng, 6),
  }));

const buildSsns = (rng, count) =>
  Array.from({ length: count }, () => ({ hash: fakeSsnHash(rng) }));

/* ------------------------------- Cypher ----------------------------------- */

const CYPHER = {
  wipe: "MATCH (n) DETACH DELETE n",

  accounts: `
    UNWIND $rows AS row
    MERGE (a:Account {id: row.id})
    SET a.status = row.status,
        a.accountType = row.accountType,
        a.riskScore = row.riskScore,
        a.createdAt = datetime(row.createdAt)`,

  devices: `
    UNWIND $rows AS row
    MERGE (d:Device {deviceId: row.deviceId})
    SET d.os = row.os, d.fingerprint = row.fingerprint, d.firstSeen = datetime(row.firstSeen)`,

  ips: `
    UNWIND $rows AS row
    MERGE (i:IPAddress {ip: row.ip})
    SET i.isp = row.isp, i.country = row.country`,

  phones: `
    UNWIND $rows AS row
    MERGE (p:PhoneNumber {number: row.number})
    SET p.carrier = row.carrier, p.verifiedAt = datetime(row.verifiedAt)`,

  addresses: `
    UNWIND $rows AS row
    MERGE (ad:Address {id: row.id})
    SET ad.street = row.street, ad.city = row.city, ad.state = row.state,
        ad.postalCode = row.postalCode, ad.geohash = row.geohash`,

  ssns: `
    UNWIND $rows AS row
    MERGE (s:SSNID {hash: row.hash})`,

  loggedInFrom: `
    UNWIND $rows AS row
    MATCH (a:Account {id: row.accountId})
    MATCH (d:Device {deviceId: row.deviceId})
    MERGE (a)-[r:LOGGED_IN_FROM]->(d)
    SET r.timestamp = datetime(row.timestamp)`,

  connectedVia: `
    UNWIND $rows AS row
    MATCH (d:Device {deviceId: row.deviceId})
    MATCH (i:IPAddress {ip: row.ip})
    MERGE (d)-[r:CONNECTED_VIA]->(i)
    SET r.firstSeen = datetime(row.firstSeen), r.lastSeen = datetime(row.lastSeen)`,

  registeredWith: `
    UNWIND $rows AS row
    MATCH (a:Account {id: row.accountId})
    MATCH (p:PhoneNumber {number: row.number})
    MERGE (a)-[r:REGISTERED_WITH]->(p)
    SET r.verifiedAt = datetime(row.verifiedAt)`,

  locatedAt: `
    UNWIND $rows AS row
    MATCH (a:Account {id: row.accountId})
    MATCH (ad:Address {id: row.addressId})
    MERGE (a)-[r:LOCATED_AT]->(ad)
    SET r.since = datetime(row.since)`,

  identifiedBy: `
    UNWIND $rows AS row
    MATCH (a:Account {id: row.accountId})
    MATCH (s:SSNID {hash: row.hash})
    MERGE (a)-[r:IDENTIFIED_BY]->(s)
    SET r.since = datetime(row.since)`,

  transferredTo: `
    UNWIND $rows AS row
    MATCH (a:Account {id: row.from})
    MATCH (b:Account {id: row.to})
    MERGE (a)-[r:TRANSFERRED_TO {txId: row.txId}]->(b)
    SET r.amount = row.amount, r.currency = row.currency,
        r.timestamp = datetime(row.timestamp), r.status = row.status`,
};

/* ------------------------------- helpers ---------------------------------- */

const chunk = (arr, size) => {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
};

const writeBatched = async (tx, cypher, rows) => {
  for (const part of chunk(rows, BATCH_SIZE)) {
    if (part.length === 0) continue;
    await tx.run(cypher, { rows: part });
  }
};

/* ------------------------------ main flow ---------------------------------- */

const seed = async () => {
  const rng = makeRng(SEED);

  /* ---- pools ---- */
  const accounts = buildAccounts(rng);
  const cleanIds = accounts.slice(0, CLEAN_ACCOUNTS).map((a) => a.id);

  const devices = buildDevices(rng, 340);
  const ips = buildIps(rng, 140);
  const phones = buildPhones(rng, CLEAN_ACCOUNTS + 40);
  const addresses = buildAddresses(rng, 170);
  const ssns = [];

  const loginRows = []; // Account -LOGGED_IN_FROM-> Device
  const connectedRows = []; // Device -CONNECTED_VIA-> IPAddress
  const registeredRows = []; // Account -REGISTERED_WITH-> PhoneNumber
  const locatedRows = []; // Account -LOCATED_AT-> Address
  const identifiedRows = []; // Account -IDENTIFIED_BY-> SSNID

  let deviceCursor = 0;
  let phoneCursor = 0;
  let addressCursor = 0;

  const newDeviceFor = (accountId) => {
    const device = devices.find((d) => d.deviceId === `DEV-${1000 + deviceCursor}`);
    loginRows.push({ accountId, deviceId: device.deviceId, timestamp: device.firstSeen });
    deviceCursor++;
    return device;
  };

  const assignIp = (rng_, device, forcedIp = null) => {
    const ip = forcedIp || ips[randInt(rng_, 0, ips.length - 1)].ip;
    connectedRows.push({
      deviceId: device.deviceId,
      ip,
      firstSeen: device.firstSeen,
      lastSeen: iso(daysAgo(randInt(rng_, 0, 30))),
    });
  };

  /* ---- clean accounts: mostly unique identity footprint ---- */
  for (let i = 0; i < CLEAN_ACCOUNTS; i++) {
    const accountId = cleanIds[i];
    const device = newDeviceFor(accountId);
    assignIp(rng, device);
    if (rng() < 0.25) assignIp(rng, device); // some devices hop networks

    const phone = phones[phoneCursor++];
    registeredRows.push({
      accountId,
      number: phone.number,
      verifiedAt: phone.verifiedAt,
    });

    const address = addresses[(addressCursor += 1) % addresses.length];
    locatedRows.push({ accountId, addressId: address.id, since: address ? iso(daysAgo(randInt(rng, 80, 600))) : null });

    const ssn = { hash: fakeSsnHash(rng) };
    ssns.push(ssn);
    identifiedRows.push({ accountId, hash: ssn.hash, since: iso(daysAgo(randInt(rng, 80, 600))) });

    // benign noise: ~8% of households share a device with an earlier account
    if (rng() < 0.08 && i > 10) {
      const shared = devices[randInt(rng, 0, Math.min(i, devices.length - 1))];
      if (shared && shared.deviceId !== device.deviceId) {
        loginRows.push({ accountId, deviceId: shared.deviceId, timestamp: iso(daysAgo(randInt(rng, 40, 300))) });
      }
    }
  }

  /* ---- cluster 1: five accounts sharing ONE device (and thus its IP) ---- */
  const cluster1SharedDevice = (() => {
    const device = devices.find((d) => d.deviceId === `DEV-${1000 + deviceCursor}`);
    deviceCursor++;
    return device;
  })();
  const cluster1Ip = ips[randInt(rng, 0, ips.length - 1)];
  for (const accountId of SPECIAL_IDS.clusters[0]) {
    loginRows.push({
      accountId,
      deviceId: cluster1SharedDevice.deviceId,
      timestamp: iso(daysAgo(randInt(rng, 20, 90))),
    });
    assignIp(rng, cluster1SharedDevice, cluster1Ip.ip);
    const phone = phones[phoneCursor++];
    registeredRows.push({ accountId, number: phone.number, verifiedAt: phone.verifiedAt });
    const address = addresses[randInt(rng, 0, addresses.length - 1)];
    locatedRows.push({ accountId, addressId: address.id, since: iso(daysAgo(randInt(rng, 30, 200))) });
    const ssn = { hash: fakeSsnHash(rng) };
    ssns.push(ssn);
    identifiedRows.push({ accountId, hash: ssn.hash, since: iso(daysAgo(randInt(rng, 30, 200))) });
  }

  /* ---- cluster 2: five accounts + a FLAGGED account sharing one phone ---- */
  const cluster2Phone = phones[phoneCursor++];
  const cluster2Members = [...SPECIAL_IDS.clusters[1], SPECIAL_IDS.flagged[1]];
  for (const accountId of cluster2Members) {
    registeredRows.push({ accountId, number: cluster2Phone.number, verifiedAt: iso(daysAgo(randInt(rng, 30, 150))) });
    const device = newDeviceFor(accountId);
    assignIp(rng, device);
    const address = addresses[randInt(rng, 0, addresses.length - 1)];
    locatedRows.push({ accountId, addressId: address.id, since: iso(daysAgo(randInt(rng, 30, 200))) });
    const ssn = { hash: fakeSsnHash(rng) };
    ssns.push(ssn);
    identifiedRows.push({ accountId, hash: ssn.hash, since: iso(daysAgo(randInt(rng, 30, 200))) });
  }

  /* ---- cluster 3: five accounts sharing one address AND one SSNID hash ---- */
  const cluster3Address = addresses[addressCursor % addresses.length];
  const cluster3Ssn = { hash: fakeSsnHash(rng) };
  ssns.push(cluster3Ssn);
  for (const accountId of SPECIAL_IDS.clusters[2]) {
    const device = newDeviceFor(accountId);
    assignIp(rng, device);
    const phone = phones[phoneCursor++];
    registeredRows.push({ accountId, number: phone.number, verifiedAt: phone.verifiedAt });
    locatedRows.push({ accountId, addressId: cluster3Address.id, since: iso(daysAgo(randInt(rng, 60, 240))) });
    identifiedRows.push({ accountId, hash: cluster3Ssn.hash, since: iso(daysAgo(randInt(rng, 60, 240))) });
  }

  /* ---- ring members + flagged #1 get their own devices ---- */
  const ringDevices = new Map();
  for (const ring of SPECIAL_IDS.rings) {
    for (const accountId of ring) {
      const device = newDeviceFor(accountId);
      ringDevices.set(accountId, device);
      assignIp(rng, device);
      const phone = phones[phoneCursor++];
      registeredRows.push({ accountId, number: phone.number, verifiedAt: phone.verifiedAt });
      const address = addresses[randInt(rng, 0, addresses.length - 1)];
      locatedRows.push({ accountId, addressId: address.id, since: iso(daysAgo(randInt(rng, 90, 400))) });
      const ssn = { hash: fakeSsnHash(rng) };
      ssns.push(ssn);
      identifiedRows.push({ accountId, hash: ssn.hash, since: iso(daysAgo(randInt(rng, 90, 400))) });
    }
  }

  for (const [index, flaggedId] of SPECIAL_IDS.flagged.entries()) {
    if (index === 1) continue; // flagged[1] already got a device in cluster 2
    const device = newDeviceFor(flaggedId);
    assignIp(rng, device, cluster1Ip.ip); // shares network with cluster 1
    const phone = phones[phoneCursor++];
    registeredRows.push({ accountId: flaggedId, number: phone.number, verifiedAt: phone.verifiedAt });
    const address = addresses[randInt(rng, 0, addresses.length - 1)];
    locatedRows.push({ accountId: flaggedId, addressId: address.id, since: iso(daysAgo(randInt(rng, 90, 300))) });
    const ssn = { hash: fakeSsnHash(rng) };
    ssns.push(ssn);
    identifiedRows.push({ accountId: flaggedId, hash: ssn.hash, since: iso(daysAgo(randInt(rng, 90, 300))) });
  }

  for (const extra of [SPECIAL_IDS.mule, SPECIAL_IDS.structuring]) {
    const device = newDeviceFor(extra);
    assignIp(rng, device);
    const phone = phones[phoneCursor++];
    registeredRows.push({ accountId: extra, number: phone.number, verifiedAt: phone.verifiedAt });
    const address = addresses[randInt(rng, 0, addresses.length - 1)];
    locatedRows.push({ accountId: extra, addressId: address.id, since: iso(daysAgo(randInt(rng, 90, 300))) });
    const ssn = { hash: fakeSsnHash(rng) };
    ssns.push(ssn);
    identifiedRows.push({ accountId: extra, hash: ssn.hash, since: iso(daysAgo(randInt(rng, 90, 300))) });
  }

  /* ---- transfers ---- */
  const transfers = [];
  let txCounter = 0;
  const addTransfer = (from, to, amount, timestamp, status = "completed") => {
    transfers.push({
      from,
      to,
      amount,
      currency: "USD",
      txId: `TX-${String(++txCounter).padStart(6, "0")}`,
      timestamp,
      status,
    });
  };

  // laundering rings: closed circular loops, large amounts, recent
  for (const ring of SPECIAL_IDS.rings) {
    for (let i = 0; i < ring.length; i++) {
      addTransfer(
        ring[i],
        ring[(i + 1) % ring.length],
        money(rng, 8000, 45000),
        iso(daysAgo(randInt(rng, 3, 21))),
      );
    }
  }
  // ring 3 launders onward into flagged account #2
  const ring3 = SPECIAL_IDS.rings[2];
  addTransfer(ring3[ring3.length - 1], SPECIAL_IDS.flagged[1], money(rng, 20000, 32000), iso(daysAgo(randInt(rng, 4, 8))));

  // structuring: many sub-threshold transfers inside one week
  const structRecipients = [...cleanIds].sort(() => rng() - 0.5).slice(0, 7);
  for (const recipient of structRecipients) {
    addTransfer(
      SPECIAL_IDS.structuring,
      recipient,
      money(rng, 8600, 9700),
      iso(daysAgo(randInt(rng, 0, 5))),
    );
  }

  // mule hub: fan-in from many, fan-out to many more
  const inboundSenders = [...cleanIds].sort(() => rng() - 0.5).slice(0, 10);
  for (const sender of inboundSenders) {
    addTransfer(sender, SPECIAL_IDS.mule, money(rng, 3000, 9000), iso(daysAgo(randInt(rng, 10, 40))));
  }
  const outboundRecipients = [...cleanIds].sort(() => rng() - 0.5).slice(0, 14);
  for (const recipient of outboundRecipients) {
    addTransfer(SPECIAL_IDS.mule, recipient, money(rng, 400, 1500), iso(daysAgo(randInt(rng, 5, 30))));
  }

  // everyday background traffic
  for (let i = 0; i < CLEAN_TRANSFERS; i++) {
    const from = cleanIds[randInt(rng, 0, cleanIds.length - 1)];
    let to = cleanIds[randInt(rng, 0, cleanIds.length - 1)];
    while (to === from) to = cleanIds[randInt(rng, 0, cleanIds.length - 1)];
    addTransfer(from, to, money(rng, 15, 6000), iso(daysAgo(randInt(rng, 1, 90))));
  }

  /* ---- write everything ---- */
  const driver = getDriver();
  const session = driver.session();

  try {
    await driver.verifyConnectivity();

    if (FRESH) {
      await session.executeWrite(async (tx) => tx.run(CYPHER.wipe));
      console.log("🧹 Existing graph wiped (--fresh).");
    }

    const steps = [
      ["accounts", CYPHER.accounts, accounts],
      ["devices", CYPHER.devices, devices],
      ["ipAddresses", CYPHER.ips, ips],
      ["phoneNumbers", CYPHER.phones, phones],
      ["addresses", CYPHER.addresses, addresses],
      ["ssnIds", CYPHER.ssns, ssns],
      ["LOGGED_IN_FROM", CYPHER.loggedInFrom, loginRows],
      ["CONNECTED_VIA", CYPHER.connectedVia, connectedRows],
      ["REGISTERED_WITH", CYPHER.registeredWith, registeredRows],
      ["LOCATED_AT", CYPHER.locatedAt, locatedRows.filter((r) => r.addressId)],
      ["IDENTIFIED_BY", CYPHER.identifiedBy, identifiedRows],
      ["TRANSFERRED_TO", CYPHER.transferredTo, transfers],
    ];

    for (const [label, cypher, rows] of steps) {
      await session.executeWrite(async (tx) => writeBatched(tx, cypher, rows));
      console.log(`✅ wrote ${rows.length} ${label}`);
    }

    await verify(session);
  } finally {
    await session.close();
  }
};

const verify = async (session) => {
  const counts = await session.executeRead(async (tx) =>
    tx.run(`
      MATCH (n)
      RETURN labels(n)[0] AS label, count(*) AS count
      ORDER BY count DESC`),
  );
  console.log("\n— Node counts —");
  for (const record of counts.records) {
    console.log(`   ${record.get("label")}: ${record.get("count")}`);
  }

  const relCounts = await session.executeRead(async (tx) =>
    tx.run(`
      MATCH ()-[r]->()
      RETURN type(r) AS type, count(*) AS count
      ORDER BY count DESC`),
  );
  console.log("— Relationship counts —");
  for (const record of relCounts.records) {
    console.log(`   ${record.get("type")}: ${record.get("count")}`);
  }

  const { findTransferLoops } = require("../cypher/queries");
  const loops = await findTransferLoops(getDriver(), SPECIAL_IDS.rings[0][0]);
  console.log(
    `\n🔍 Loop check on planted ring member ${SPECIAL_IDS.rings[0][0]}: ${loops.loops.length} cycle(s) found`,
  );
  if (loops.loops.length === 0) throw new Error("Planted laundering ring was NOT detected — seed is broken.");
  console.log("🌱 Seed complete and self-verified.");
};

seed()
  .then(async () => {
    await closeDriver();
    process.exit(0);
  })
  .catch(async (err) => {
    console.error("❌ Seed failed:", err.message);
    await closeDriver();
    process.exit(1);
  });

module.exports = { SPECIAL_IDS };
