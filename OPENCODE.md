# OPENCODE.md — Working State & Session Notes

> Living document for opencode sessions on this repo. Read this first every session.
> Last updated: 2026-08-24 (category → suspect-list flow shipped; perf pass; TailAdmin UI current)

---

## 1. What This Project Is

**Wexa AI Take-Home Assignment** (48h deadline): build a small, complete application backed by **CognoDB**, their managed graph database (openCypher over Bolt, compatible with official Neo4j drivers).

- **Submission**: GitHub repo URL → `hr@wexa.ai`, subject `"CognoDB Assignment 2 – Abdulrahman Mustapha"`
- **Mandatory**: hosted demo link + short screen recording
- **Evaluated on**: graph data modeling judgment, engineering architecture, UX polish (loading/empty/error states), AI-assisted workflow defensibility ("must be able to explain every line in the follow-up interview")

### Chosen Use Case: FinTech AML & Synthetic Identity Detector

Fraudsters create synthetic identities sharing physical attributes (phone, ID, device, IP) and move funds in multi-hop loops. Detection = following relationship chains, not scanning rows. Full plan lives in `aml_project_plan.pdf`.

**Why a graph earns its place (README talking points):**
- Circular money-flow detection across 3–6 hops = one pattern match in Cypher vs. N self-joins in SQL
- Mixed-relationship-type traversals (transfers + shared devices + shared IPs in one path) need a different join per type per depth in SQL
- Structuring detection (many sub-threshold transfers in a window) is awkward without window-function+join combos

---

## 2. Graph Data Model (locked)

### Nodes
| Label | Key props |
|---|---|
| `:Account` | `id` (unique), createdAt, status, accountType, riskScore (computed by queries, never hand-entered) |
| `:Device` | `deviceId` (unique), fingerprint, os, firstSeen |
| `:PhoneNumber` | `number` (unique), carrier, verifiedAt |
| `:Address` | `id` (unique), street, city, state, postalCode, geohash |
| `:IPAddress` | `ip` (unique), isp, country |
| `:SSNID` | `hash` (unique — SHA-256, **never raw**) |

### Relationships
| Type | Direction | Props |
|---|---|---|
| `TRANSFERRED_TO` | Account→Account | amount, currency, timestamp, txId, status |
| `LOGGED_IN_FROM` | Account→Device | timestamp |
| `CONNECTED_VIA` | Device→IPAddress | firstSeen, lastSeen |
| `REGISTERED_WITH` | Account→PhoneNumber | verifiedAt |
| `LOCATED_AT` | Account→Address | since |
| `IDENTIFIED_BY` | Account→SSNID | since |

### Design decision (state explicitly in README)
Transfers are **relationships** (`TRANSFERRED_TO` with props), NOT transaction nodes. Relationship-only is simpler/faster for loop detection — right call for a 48h build. Transaction-as-node (`SENT`→`:Transaction`←`RECEIVED_BY`) supports multi-currency/holding-status/flags and independently-queryable transactions — documented as the trade-off we consciously deferred.

### The 5 Detection Queries
1. **Circular transfer loop** — `TRANSFERRED_TO*3..6` back to self, sum volume via `reduce()`. ⚠️ Dedupe cycle rotations in app layer (`utils/loop_dedupe.js` planned).
2. **Shared identity clustering** — UNION of shared phone/address/device + device→IP co-location peers.
3. **Structuring** — ≥5 transfers < reportingThreshold within 7 days.
4. **Fan-out/fan-in hub (mule)** — recipient count > threshold.
5. **Multi-hop identity bridge** — path to any `flagged` account within 2–4 hops over mixed relationship types. **Lead with this one in the README.**

All queries MUST be parameterised (`$accountId`, `$reportingThreshold`, `$fanOutThreshold`). No string-concatenated Cypher, ever.

---

## 3. Skeleton On The Ground (what exists today)

This repo currently contains a completed **Inventory Backend** (Express 5 + Mongoose 9 + MongoDB, CommonJS) — my prior work, documented exhaustively in `.project-knowledge-touse/` (read those files before touching anything). It is the **scaffold donor** for the AML app: we reuse its architecture patterns and battle-tested utils, strip the Mongo/inventory domain.

### Reuse as-is or near-as-is
| Asset | Disposition |
|---|---|
| `utils/app_error.js` | ✅ copy verbatim |
| `utils/catch_async.js` | ✅ copy verbatim |
| `controllers/error_controller.js` | ✅ adapt (drop Mongoose cast/duplicate branches, add Neo4j error classes) |
| `server.js` fail-fast pattern | ♻️ swap `mongoose.connect` retry loop → neo4j driver `verifyConnectivity()` with retries, then exit(1) with hints |
| Graceful shutdown (SIGTERM/SIGINT + force-exit timer) | ♻️ keep, add `driver.close()` |
| uncaughtException/unhandledRejection handlers | ✅ keep |
| helmet, cors, morgan (+request-id), express-rate-limit, cookie-parser | ✅ keep |
| `config.env` loading convention (dotenv before app require) | ✅ keep |

### Strip out (inventory domain / Mongo-specific)
- All `models/*` (Mongoose), `controllers/*` domain handlers, `routes/*`, `seeds/seed_permissions.js`
- `express-mongo-sanitize`, `hpp` (Mongo-specific), mongoose-dependent parts of `query_options.js`
- JWT/bcrypt/RBAC/auth stack (`custom_funcs.js`, `middleware/authorize.js`, Google OAuth, Brevo/Mailtrap email) — the assignment wants a non-technical person to explore freely; no login gate. Rate limiting stays.
- Redis cache/rate-limit-store (optional; skip unless trivially portable — free-tier scope)

### Target structure for the AML app
```text
├── server.js                  # env → CognoDB verifyConnectivity (retry ×3) → listen
├── app.js                     # security mw + routes + static frontend
├── config.env                 # PORT, NODE_ENV, COGNODB_URI, COGNODB_USER, COGNODB_PASSWORD (never commit!)
├── db/
│   └── driver.js              # neo4j-driver singleton, sessionWithRetry helper, close()
├── cypher/
│   └── queries.js             # the 5 detection queries as exported parameterised runners
├── controllers/
│   ├── account_controller.js  # profile, loops, shared-identity, structuring, bridge, risk-summary
│   └── error_controller.js
├── routes/
│   └── account_routes.js      # GET /api/v1/account/:id[/loops|/shared-identity|/structuring|/bridge]
├── scripts/
│   ├── setup_constraints.js   # 5 uniqueness constraints + transfer timestamp index (run pre-seed)
│   └── seed_aml.js            # synthetic accounts/devices/IPs/phones/addresses + PLANTED rings
├── utils/
│   ├── app_error.js, catch_async.js
│   └── loop_dedupe.js         # canonical-cycle dedupe for query #1
├── public/                    # investigator dashboard (Cytoscape.js), vanilla JS SPA
└── tests/                     # node:test — loop dedupe, param validation, controller happy/sad paths
```

---

## 4. Status Board

### ✅ Done
- [x] Objective PDF read & requirements extracted (§5: seeded data script, ≥1 multi-hop traversal, ≥1 SQL-awkward query, parameterised Cypher, env-var secrets, graceful DB-down handling, UI loading/empty/error states)
- [x] Build plan read (schema, constraints, 5 queries, 2-day schedule)
- [x] Skeleton knowledge base reviewed (all 9 docs in `.project-knowledge-touse/`)
- [x] Reuse/strip audit of skeleton complete (tables above)
- [x] Graph schema locked; relationship-vs-node trade-off decided
- [x] This working doc created
- [x] CogDBObject setup done
- [x] Create CognoDB Cloud free instance (console.cognodb.com); credentials in `config.env` (gitignored) as `COGNODB_URI` / `COGNODB_USER=cognodb` / `COGNODB_PASSWORD`
- [x] `npm i neo4j-driver`; prune dead deps later (don't block on cleanup)
- [x] Write `db/driver.js` (driver singleton: pool 50, 10s timeouts, `disableLosslessIntegers`) + smoke test (`npm run db:smoke`) — **verified live: server agent Neo4j/5.26.0**
- [x] Write `scripts/setup_constraints.js` (6 unique constraints incl. Address + transfer timestamp index) and run it — **all 7 statements applied to live instance**
- [x] Write `scripts/seed_aml.js` — deterministic (fixed RNG seed), parameterised `UNWIND + MERGE`, planted rings/clusters/mule/structurer, fake-only SSNID hashes. **Run with `--fresh`: live graph = 331 accounts / 340 devices / 340 phones / 327 SSNIDs / 170 addresses / 133 IPs / 694 transfers. Self-verifies planted loop post-seed.**
- [x] Implement `cypher/queries.js` — all 5 detectors + profile, live-tested; every planted crime surfaces (see §6 engine quirks). Thresholds default: reporting 10k USD / 7d / ≥5 tx; fan-out/fan-in >10.
- [x] `utils/serialize.js` — temporal→ISO + Cytoscape subgraph builder (needed because of Path truncation quirk).
- [x] `utils/loop_dedupe.js` extracted + `tests/unit/loop_dedupe.test.js` (5 tests) — full suite green (18 pass incl. donor tests).
- [x] `controllers/error_controller.js` rewritten for CognoDB: driver availability failures → clean 503 JSON, AppError passthrough, stack traces dev-only. Verified prod mode hides stacks.
- [x] `controllers/account_controller.js` + `routes/account_routes.js` mounted at `/api/v1/accounts`: `/detections/summary`, `/:id`, `/loops`, `/shared-identity`, `/structuring`, `/hub`, `/bridge`, `/risk-summary`. All smoke-tested against live DB (planted IDs below). Input validated (`ACC-<n>` pattern → 400; unknown valid id → 404). Risk summary = weighted flags (flagged-status 45, loops 40, bridge 35, shared-flagged-peer 30, structuring 20, hub 15, cap 100) — demo scores: ring member 100, structurer 20, flagged 45, hub 55.
- [x] `server.js` swapped to CognoDB: `verifyConnectivity()` retry ×3 → exit(1) with hints; graceful shutdown now closes HTTP server **and** driver.
- [x] **Skeleton stripped**: deleted `models/`, `seeds/`, `middleware/`, `views/`, all inventory controllers/routes, Mongo-specific utils (`query_options`, `cache_middleware`, `redis`, `rate_limit_store`, `rate_limiters`, `custom_funcs`, `email_brevo`, `swagger`), donor tests. Kept: `app_error`, `catch_async`, `loop_dedupe`, `serialize`.
- [x] `app.js` rewritten clean: helmet/CORS/morgan+request-id/in-memory rate limit → `/api/v1/*` routes → static `frontend/dist` + SPA fallback → 404 → error handler. No mongo-sanitize/hpp/pug/cookie-parser.
- [x] `package.json` pruned to 7 deps (cors, dotenv, express, express-rate-limit, helmet, morgan, neo4j-driver); scripts renamed (`db:smoke`, `db:constraints`, `db:seed --fresh`). Prod boot verified end-to-end.
- [x] React dashboard (see Day 2 checklist) — build green (`vite build`), served + API verified same-origin in production mode.

### Session additions (2026-08-24, post-TailAdmin)
- [x] **Frontend is now TailAdmin** (Vite 6/React 19/TS 5.7 strict/Tailwind v4/react-router v7). Full stack map, gotchas and run commands live in `frontend/OPENCODE.md` — read it before touching `frontend/`. `frontend/` remains gitignored by owner decision.
- [x] **Loop graph closure fixed** in `findTransferLoops`: origin node appended before `buildSubgraph` so the closing edge gets its target (was silently dropped by Cytoscape).
- [x] **Shared-identity cluster graph**: `/shared-identity` now returns a star subgraph (origin center; attr nodes keyed `${Type}#${value}`; derived SHARED_PHONE/ADDRESS/SSNID/DEVICE/IP edges); card has a Graph button.
- [x] **`GET /api/v1/accounts/detections/summary`** (`findDetectionSummary` in `cypher/queries.js`): runs every detector GLOBALLY (fixed-hop cycles ×4, cluster pair branches ×5, flagged set, unanchored `*2..4` bridge traversal, structuring burst, fan hub) and returns per-category ranked suspects `{accountId, riskScore, evidence}`. Scoring uses the SAME weights as the per-account risk summary incl. bridge +35 → **list score === detail score** (verified across samples). Noise is real: seeded random traffic puts ~129 accounts on cycles and ~329 into clusters — UI paginates rather than hiding it. Route declared BEFORE `/:id`.
- [x] **Category → suspect list → detail UX**: chips ("Browse by pattern") open a SuspectList card (id filter, risk-range selects, page-size 10/25/50, sliding 5-page-number pagination); picking a row closes the list and investigates the account. Summary cached client-side (60s TTL + inflight dedupe) and prefetched on page load.
- [x] **Summary endpoint perf**: was ~21s sequential (12 queries × 1–3s hosted-DB RTT). Now all queries fire in one `Promise.all` (cluster UNION split into 5 parallel branches) → ~9s stone-cold / ~4s warm; perceived load ≈0 via prefetch+cache.
- [x] **Sidebar mobile fix**: full-height drawer geometry at all sizes (`top-0 left-0 h-screen` unprefixed), mobile-open forces 290px width, pinning moved to `lg:` to match AppLayout content margins (was `xl:`, left a dead gutter 1024–1280px).
- [x] `ComponentCard` gained optional `headerAction` prop (used for the list's Close button).

### 🔨 In Progress
- [ ] Deploy + README + recording

### 📋 TODO (in build order)
**Day 2**
- [x] Frontend dashboard built — now **TailAdmin template** (Vite 6 + React 19 + TS 5.7 strict + Tailwind v4 + react-router v7; plain Cytoscape.js via `useRef`): pattern chips → suspect lists → search/risk panel → 5 detector cards (all with loading/empty/error) → pattern graph view. URL-synced via `?account=ACC-xxxx`. Built to `frontend/dist`, served by Express static + SPA fallback — e2e verified in production mode (SPA 200, deep-link fallback, assets, same-origin API). **NOTE: `frontend/` is gitignored by owner decision (kept as a separate project) — remember this when preparing the GitHub submission repo.**
- [x] Demo entry points for the recording: category chips open ranked suspect lists (launderingRing / identityCluster / structuring / hub / flagged) and "Clean account" investigates ACC-1001 directly. Planted IDs still reachable by search: ACC-1300 (ring), ACC-1301 ($74k cycle), ACC-1317 (cluster+bridge, 100), ACC-1312 (device/IP bridge to ACC-1327), ACC-1328/1327 (flagged), ACC-1329 (hub 55 + on a cycle), ACC-1330 (structurer 20).
- [ ] Deploy free tier (Render/Railway): build step `cd frontend && npm ci && npm run build`, start `npm start`; set env vars incl. COGNODB_*
- [ ] README.md: use case + "Why a graph database?" (lead with identity-bridge query), schema diagram (mermaid), CognoDB setup steps, run instructions (backend + frontend), all 5 queries explained w/ detected pattern + screenshots, SSN-hashing security note, relationship-vs-node trade-off, CogODB engine-quirk notes from cypher/queries.js
- [ ] Screen recording walkthrough
- [ ] Final pass: backend test (5 green), secrets scan, git init + first commit, submit repo URL + demo link to hr@wexa.ai

---

## 5. Hard Rules For Every Session

1. **Secrets**: connection URI/password live ONLY in `config.env` (gitignored). Never echo them into code, logs, README, or commits.
2. **Cypher hygiene**: parameterised only. Any string-built query is a bug.
3. **SSNID**: store SHA-256 hashes of clearly-fake random values. Never real-format IDs.
4. **Explainability**: no clever magic — every file must be walkable line-by-line in an interview.
5. **UX contract**: every async UI surface has loading, empty, AND error states. Design effort is graded.
6. **Free-tier reality**: c0 instance is tiny — bound seed size, LIMIT every traversal query, avoid cartesian products (`*3..6` paths get expensive; always cap).
7. **Don't break the donor**: inventory skeleton files stay untouched until their replacement lands; delete domain files only when the AML equivalent works.

## 6. Handy Facts

- CognoDB speaks Bolt 5.0–5.4 → plain `neo4j-driver` npm package, username `cognodb`
- Uniqueness constraints double as indexes → `{id: $accountId}` lookups stay fast
- Cycle rotations duplicate results in Cypher — dedupe canonically (`utils/loop_dedupe.js`, sorted members key)
- Existing test runner: `node --test` under `tests/` (keep using it)
- Repo is **not yet git-initialized** — do that before first commit; verify `.gitignore` covers `config.env` and `node_modules/`

### CogODB engine quirks (discovered live — cite in README/interview)
1. **Variable-length paths are NODE-unique**: `-[:TRANSFERRED_TO*3..6]->` can never return to its start node → cycle closure always empty. Workaround in `cypher/queries.js`: generated fixed-hop patterns per length (cached), which permit node repeats.
2. **Hop-range bounds can't be driver parameters**: `* $min..$max` rejected by parser → bounds validated/clamped to ints before interpolation (never user strings).
3. **Materialized `path` values truncate to the final hop** → queries bind each hop's rel/node explicitly (`r1..rk`) or return plain lists; `utils/serialize.js` assembles Cytoscape-ready subgraphs app-side.
4. Driver v6 exports a single `Neo4jError` class (no `ServiceUnavailable` etc.) — availability failures classified via `err.code` strings in `controllers/error_controller.js`.
5. Instance occasionally drops connections for ~30s (free tier) — retry loops + 503 mapping cover it. Also seen: full unavailability windows of several minutes (TCP/TLS to the edge still succeed while Bolt handshake fails) — looks like the hosted instance pausing/resuming; nothing code-side fixes it, just wait and retry.
6. **`CALL { WITH a … RETURN count(...) } ×2 followed by a top-level WHERE` is rejected** ("syntax error at position …: unexpected token WHERE") even though plain Neo4j 5 accepts it. Rewrite as sequential aggregation: `OPTIONAL MATCH … WITH a, count(DISTINCT x) AS c1 OPTIONAL MATCH … WITH a, c1, count(DISTINCT y) AS c2 WHERE …` (see global hub query).
7. Round-trip latency dominates everything against the hosted instance (~1–3 s per query). Design for parallelism (`Promise.all`) and split UNION mega-queries into concurrent branches — wall time = slowest branch, not the sum.

### Session-environment notes (opencode on this machine)
- Background processes started with `&` inside one tool call do NOT survive to the next call — always launch server + curl tests + kill within a single call, allow ≥7s startup.
- NEVER use `pkill -f`/`ps|grep` with patterns that appear in your own command text — it matches the wrapping shell's argv and kills the session (bit us twice).
- `npm test` runs donor inventory tests too — all still green alongside AML tests.

## 7. Open Questions / Risks

- [x] Cypher feature parity — live instance (agent Neo4j/5.26.0) accepted full Neo4j 5 syntax: `IF NOT EXISTS` constraints + relationship-property index. `reduce()`/`duration()` still unverified until queries run, but parity looks complete.
- [ ] Seed determinism: use fixed RNG seed so planted rings are reproducible for the demo recording
- [ ] Deployment region latency to the CognoDB instance (pick same-region host if possible)
