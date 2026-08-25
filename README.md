# FinTech AML & Synthetic Identity Detector

A graph-native fraud investigation tool built on **CognoDB** (a managed graph database speaking openCypher over Bolt) for the Wexa AI take-home assignment.

Fraudsters create synthetic identities that share physical attributes — phone number, ID, device, IP address — and move funds in multi-hop loops to disguise where the money actually came from. Catching this means following chains of _relationships_, not scanning rows in a table. This app models accounts, their identifiers, and their transfers as a graph, and runs five detection patterns against it: circular money flows, shared-identity clustering, structuring, mule hubs, and multi-hop links to already-flagged accounts.

---

## Why a graph database earns its place

The query that makes the strongest case is the **multi-hop identity bridge**: "is this account connected, through _any combination_ of shared phone/device/IP/address, to an account we've already flagged, within 2–4 hops?"

In Cypher this is one pattern match over mixed relationship types:

```cypher
MATCH path = (a:Account {id: $accountId})
             -[:LOGGED_IN_FROM|CONNECTED_VIA|REGISTERED_WITH|LOCATED_AT|IDENTIFIED_BY*2..4]-
             (flagged:Account {status: 'flagged'})
RETURN path, length(path) AS hops
ORDER BY hops ASC
LIMIT 5
```

In a relational schema, the same question needs a different self-join for every relationship type at every hop depth — the number of joins grows combinatorially with hop count, and adding a sixth identifier type (say, an email address) means rewriting the query rather than extending a label list.

Two more patterns reinforce this:

- **Circular transfer loops** (money laundering) — a 3–6 hop cycle back to the origin account is one variable-length pattern match in Cypher versus N self-joins in SQL.
- **Structuring** (many transfers just under a reporting threshold, in a short window) is awkward in SQL without a window-function-plus-join combination; in Cypher it's a straightforward aggregation over one relationship type.

---

## Data model

### Nodes

| Label          | Key properties                                                               | Notes                                                                                                                  |
| -------------- | ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `:Account`     | `id` (unique), `createdAt`, `status`, `accountType`, `riskScore`             | Core entity. `riskScore` is computed by the detection queries — never hand-entered.                                    |
| `:Device`      | `deviceId` (unique), `fingerprint`, `os`, `firstSeen`                        |                                                                                                                        |
| `:PhoneNumber` | `number` (unique), `carrier`, `verifiedAt`                                   |                                                                                                                        |
| `:Address`     | `id` (unique), `street`, `city`, `state`, `postalCode`, `geohash`            |                                                                                                                        |
| `:IPAddress`   | `ip` (unique), `isp`, `country`                                              | Its own node rather than a `Device` property — IPs are shared across devices and are a laundering signal on their own. |
| `:SSNID`       | `hash` (unique, **SHA-256 of a fake value — never a raw or real-format ID**) | Synthetic identities often reuse one real-looking ID across several fake names.                                        |

### Relationships

| Type              | Direction               | Properties                                          |
| ----------------- | ----------------------- | --------------------------------------------------- |
| `TRANSFERRED_TO`  | `Account → Account`     | `amount`, `currency`, `timestamp`, `txId`, `status` |
| `LOGGED_IN_FROM`  | `Account → Device`      | `timestamp`                                         |
| `CONNECTED_VIA`   | `Device → IPAddress`    | `firstSeen`, `lastSeen`                             |
| `REGISTERED_WITH` | `Account → PhoneNumber` | `verifiedAt`                                        |
| `LOCATED_AT`      | `Account → Address`     | `since`                                             |
| `IDENTIFIED_BY`   | `Account → SSNID`       | `since`                                             |

### Schema diagram

```mermaid
graph LR
    A1((Account)) -- TRANSFERRED_TO --> A2((Account))
    A1 -- LOGGED_IN_FROM --> D(Device)
    D -- CONNECTED_VIA --> IP(IPAddress)
    A1 -- REGISTERED_WITH --> P(PhoneNumber)
    A1 -- LOCATED_AT --> AD(Address)
    A1 -- IDENTIFIED_BY --> S(SSNID)
```

### Design decision: relationship vs. transaction node

Transfers are modeled as a **relationship** (`TRANSFERRED_TO` with properties), not as a separate `(:Transaction)` node. This is simpler and faster for loop detection, and the right call for a 48-hour build. The alternative — `(:Account)-[:SENT]->(:Transaction)-[:RECEIVED_BY]->(:Account)` — would support multi-currency conversion, intermediate holding status, and independently-queryable transactions, at the cost of heavier traversals. Documented here as a trade-off consciously deferred, not overlooked.

---

## Detection queries

| #   | Query                           | Pattern detected                                                                                                                              |
| --- | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **Circular transfer loop**      | Money cycled through 3–6 accounts back to its origin — classic layering.                                                                      |
| 2   | **Shared identity clustering**  | Two or more "different" accounts sharing a phone, address, SSNID, device, or IP — synthetic identity fraud.                                   |
| 3   | **Structuring**                 | ≥5 transfers under the reporting threshold ($10k) within a 7-day window — avoiding automatic reporting.                                       |
| 4   | **Fan-out / fan-in hub (mule)** | One account with an abnormal number of counterparties (>10) — a distribution or collection point.                                             |
| 5   | **Multi-hop identity bridge**   | A path to a known-flagged account within 2–4 hops over _any combination_ of shared identifiers — the strongest graph-native query in the app. |

All queries are **parameterised** (`$accountId`, `$reportingThreshold`, `$fanOutThreshold`) — no string-concatenated Cypher anywhere in the codebase. All traversals are bounded (`LIMIT`, capped hop ranges) to stay within the free-tier instance's resources.

A sixth endpoint, `/api/v1/accounts/detections/summary`, runs every detector **globally** (not scoped to one account) and returns ranked suspect lists per category, using the same scoring weights as the per-account risk summary, so a list score always matches the corresponding detail-page score.

---

## API

Base path: `/api/v1/accounts`

| Method & path              | Description                                                                                                             |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `GET /detections/summary`  | Global suspect lists across all five categories, ranked by risk score. Declared before `/:id` to avoid route collision. |
| `GET /:id`                 | Account profile.                                                                                                        |
| `GET /:id/risk-summary`    | Weighted risk score (0–100) plus the flags that make it up.                                                             |
| `GET /:id/loops`           | Circular transfer loops involving this account.                                                                         |
| `GET /:id/shared-identity` | Accounts sharing an identifier with this one.                                                                           |
| `GET /:id/structuring`     | Sub-threshold transfer bursts.                                                                                          |
| `GET /:id/hub`             | Fan-out/fan-in mule scoring.                                                                                            |
| `GET /:id/bridge`          | Shortest path to a flagged account.                                                                                     |

All responses use the envelope `{ status, data }`. Detector endpoints return both a scalar summary (counts, totals, hop distance) and a Cytoscape-ready `elements` subgraph (nodes + edges), pre-serialized server-side — see [Engine quirks](#cognodb-engine-quirks) for why.

Account IDs are validated against an `ACC-<n>` pattern (malformed → `400`, well-formed but unknown → `404`).

### Risk scoring

Weighted, capped at 100: flagged status `+45`, loop membership `+40`, bridge to a flagged account `+35`, shared-identity link to a flagged peer `+30`, structuring `+20`, hub `+15`.

---

## Setup

### 1. Create a CognoDB Cloud instance

1. Sign up at [console.cognodb.com/signup](https://console.cognodb.com/signup) (free tier, no card required).
2. Create a free (`c0`) instance and pick a region.
3. Copy the connection URI (`bolt+s://<instance-id>.databases.cognodb.cloud`) and the generated password for user `cognodb` — the password is shown once.

### 2. Configure environment

Create `config.env` in the project root (gitignored — never commit this file):

```
PORT=3000
NODE_ENV=development
COGNODB_URI=bolt+s://<instance-id>.databases.cognodb.cloud
COGNODB_USER=cognodb
COGNODB_PASSWORD=<your-generated-password>
```

### 3. Install and initialize

```bash
npm install

npm run db:smoke        # verifies driver connectivity
npm run db:constraints  # applies uniqueness constraints + the transfer-timestamp index
npm run db:seed --fresh # loads deterministic synthetic data (fixed RNG seed) with planted rings/clusters/hubs
```

The seed script self-verifies at least one planted loop closes correctly after loading, and produces a graph of roughly 330 accounts, 340 devices, 340 phone numbers, 327 SSNIDs, 170 addresses, 133 IP addresses, and ~700 transfers.

### 4. Run

```bash
npm run dev    # backend only, API at http://localhost:3000/api/v1
```

For a full production-style run (backend serving the built frontend):

```bash
cd frontend && npm ci && npm run build && cd ..
npm start
```

The frontend is a separate Vite/React project (kept out of this repo by design — see `frontend/OPENCODE.md` for its own setup) built to `frontend/dist` and served statically by Express with an SPA fallback.

### 5. Test

```bash
npm test   # node:test — covers loop dedupe, param validation, controller happy/sad paths
```

---

## Architecture

```
├── server.js              # env → CognoDB verifyConnectivity (retry ×3) → listen; graceful shutdown closes driver + HTTP server
├── app.js                 # helmet / cors / morgan+request-id / rate limit → /api/v1 routes → static frontend + SPA fallback → error handler
├── config.env             # PORT, NODE_ENV, COGNODB_URI, COGNODB_USER, COGNODB_PASSWORD — gitignored
├── db/
│   └── driver.js          # neo4j-driver singleton (pool 50, 10s timeouts, disableLosslessIntegers)
├── cypher/
│   └── queries.js         # the 5 detectors + profile + global summary, as parameterised runners
├── controllers/
│   ├── account_controller.js
│   └── error_controller.js
├── routes/
│   └── account_routes.js
├── scripts/
│   ├── setup_constraints.js
│   └── seed_aml.js
├── utils/
│   ├── app_error.js, catch_async.js
│   ├── loop_dedupe.js      # canonical dedupe for cycle rotations
│   └── serialize.js        # temporal → ISO, and Cytoscape subgraph builder
└── tests/                  # node:test
```

Connection handling, graceful shutdown, and the security middleware stack (helmet, CORS, morgan with request IDs, rate limiting) were carried over from a prior Express/Mongoose project of mine and adapted to CognoDB — the Mongo-specific pieces (models, RBAC/auth, mongo-sanitize, Redis caching) were stripped since this app is meant to be explored by a non-technical reviewer without a login gate.

---

## CognoDB engine quirks

Discovered while building against the live free-tier instance (server agent `Neo4j/5.26.0`) — noted here since they shaped several implementation choices:

1. **Variable-length paths are node-unique.** `-[:TRANSFERRED_TO*3..6]->` can never return to its own start node, so cycle closure always comes back empty. Worked around by generating fixed-hop patterns per length instead, which permit node repeats.
2. **Hop-range bounds can't be passed as driver parameters** (`*$min..$max` is rejected by the parser) — bounds are validated and clamped to integers before being interpolated, never taken from user input as strings.
3. **Materialized `path` values truncate to the final hop.** Queries bind each hop's relationship/node explicitly rather than relying on the `path` object, and `utils/serialize.js` assembles the Cytoscape-ready subgraph on the application side.
4. The driver exports a single `Neo4jError` class rather than distinct availability-error subclasses — failures are classified by `err.code` string in the error controller.
5. The free-tier instance occasionally drops connections for ~30 seconds, and occasionally has longer unavailability windows where TCP/TLS succeeds but the Bolt handshake fails. Retry loops and a `503` mapping cover both; nothing on the application side can fix the underlying pause.
6. A nested `CALL { ... RETURN count(...) }` used twice followed by a top-level `WHERE` is rejected by CognoDB's parser even though standard Neo4j 5 accepts it. Rewritten as sequential `OPTIONAL MATCH ... WITH ... count(DISTINCT x) AS c1` steps instead.
7. Round-trip latency to the hosted instance (1–3s per query) dominates response time. The global summary endpoint fires its ~12 sub-queries concurrently via `Promise.all` rather than sequentially, which brought it from ~21s down to ~4–9s.

---

## Security notes

- `SSNID` stores only SHA-256 hashes of clearly synthetic, randomly generated values — never a real or real-format identifier, even in seed data.
- Database credentials live only in `config.env`, which is gitignored and never echoed into logs, error messages, or commit history.
- Stack traces are only included in error responses in development mode.
- No authentication layer — deliberate, since the assignment calls for an app "a non-technical person could use to explore the use case," and the data is entirely synthetic.

---

## Demo accounts

For manual exploration or the walkthrough recording:

| Account                 | Pattern                                   |
| ----------------------- | ----------------------------------------- |
| `ACC-1300`              | Laundering ring member                    |
| `ACC-1301`              | Ring member, ~$74k cycle                  |
| `ACC-1317`              | Identity cluster + bridge, risk score 100 |
| `ACC-1312`              | Device/IP bridge to `ACC-1327`            |
| `ACC-1327` / `ACC-1328` | Flagged accounts                          |
| `ACC-1329`              | Mule hub, also on a cycle                 |
| `ACC-1330`              | Structurer                                |
| `ACC-1001`              | Clean account — empty-state reference     |

---
