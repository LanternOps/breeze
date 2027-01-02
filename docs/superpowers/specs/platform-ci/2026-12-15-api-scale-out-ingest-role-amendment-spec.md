---
title: API scale-out to 10,000 agents — W2–W5 as the baseline, an agent-ingest role as a contingency (amendment)
status: approved by the owner 2026-12-16 (decisions below)
date: 2026-12-15
tracking_issue: LanternOps/breeze#13656
amends: docs/superpowers/specs/platform-ci/2026-10-07-horizontal-api-scaling-design.md
---

# API scale-out: the order of W2–W5, and when an ingest role is worth building

This document amends the approved horizontal scaling spec ("the spec"). It does not replace it. It
evaluates one option the spec did not consider (a stateless agent-ingest role), corrects the state
of waves W2–W5, sizes the work for 10,000 agents, and sets a measurement plan and decision rule.

**Recommendation:** build the spec's N full API instances (option B), starting with W2a now. Build
the ingest role only if the 2,000-agent measurement shows an API CPU gap that B cannot close in
time. The choice is the owner's (D3).

Labels: **[F]** field data posted on #13031. **[L]** perf lab measurement. **[C]** code read at
`09c55789de`, with the claims of the second review re-read at `c72852681f`. **[I]** inferred, with
the arithmetic shown. Code paths are relative to `apps/api/src/` unless they start with another
top-level directory.

**Owner decisions, 2026-12-16.**

- **Direction B (D3):** several full API containers are the baseline for scale-out to 10,000 agents.
- **W2a first**, in parallel with profile P1.
- **The ingest role is a contingency only**, built only if the §10 decision rule selects it.
- **Connection pooler timing unchanged (D6):** at 5,000 agents (M2), as approved, or earlier if the
  budget rule fails.
- The "needs measurement" items (D7 and §10) stay as lab gates in the plan:
  `docs/superpowers/plans/platform-ci/2026-12-16-api-scale-out-plan.md`.

## 1. Problem

The API is one Node process: one event loop serves agent HTTP, every agent WebSocket, the console
API and some timers (`index.ts`). The supported topology is one API container
(`apps/docs/src/content/docs/deploy/worker-split.mdx`). The product target is 10,000 agents. No
single Node process reaches that (§4). The spec's path to N processes has no plan for W2–W5 and is
mostly unbuilt (§5).

## 2. Users and scope

- **Self-hosters on one host** who already run the worker and are near one core of API CPU.
- **Hosted regions**, which need the 10,000-agent topology, N+1 availability and deploys that do
  not reconnect the whole fleet at once (spec goals G1, G5, G6).
- In scope: process roles, proxy routing, connection budgets, wave order, measurement.

## 3. Evidence

| # | Evidence | Label |
|---|---|---|
| E1 | About 2,200 devices on one 8-vCPU host. Busy window: API 80 % of one core, Postgres 133 %, worker 37 %. Console login refused because the API's database pool was full. About 20 sessions `idle in transaction`, waiting for the API's next statement. Retention and rollup sessions waited on disk reads; an earlier snapshot also showed WAL waits. 190 of 194 "held a pooled connection" warnings in the API came from agent requests | [F] |
| E2 | Nightly baseline (`load-tests/perf/baselines/nightly-200.json`): 200 simulated agents, 4 vCPU, development-mode stack, role `all`, automatic preparation on. 44.5 API CPU-ms per agent-minute (about 9.5 is idle overhead at this size), 2.48 requests, 12.6 database transactions, 218 Redis commands and 4.2 Redis CPU-ms per agent-minute; heartbeat p95 49 ms | [L] |
| E3 | API CPU profile (200-agent load, 400-agent reconnect storm, 2026-12-12): database and Redis client work about 45 % of CPU, the Redis client alone about 8 %. `DB_AUTO_PREPARE=on` (opt-in) halved Postgres CPU and cut API CPU per agent-minute about 8 % | [L] |
| E4 | Agent auth costs 31 Redis commands in 7 round trips on every agent HTTP request (`docs/superpowers/plans/2026-12-12-agent-hot-path-query-cost.md`) | [L] |
| E5 | Earlier hosted rule of thumb: 170–200 agents per API core. It predates the W1 efficiency work; E1 and E2 are both far below that cost. Treat as stale; §10 re-measures it | [F], stale |
| E6 | A second API process adds CPU, not database capacity. Each has its own pool of `DB_POOL_MAX` (default 30, `db/poolSize.ts`). The shipped Compose file sets no `max_connections`, so Postgres allows 100 | [C] |

**What the field data supports.** E1 establishes pool exhaustion. Three causes are being fixed:
one shared pool with no console reserve (#8840), agent routes that hold a connection for the whole
request (#13958), and retention writes (#14166, #14168). How much WAL latency, transaction length
and a busy event loop each contributed is not resolved. API CPU at 80 % of a core is **the next
limit, not the proven current one**.

## 4. Scale target: 10,000 agents

Linear extrapolations [I] unless labelled. The 10,000-agent profile (§10) replaces them.

**Agent HTTP requests.** From the simulator's model (`agent/tools/agentsim/sim/model.go`,
`routes.go`), which mirrors the agent's cadences. Streams gated on the heartbeat tick fire at
period + half a tick, so a 15-minute stream averages 15.5 minutes.

| Family | Per agent-minute | Requests/s at 10,000 |
|---|---:|---:|
| Heartbeat (60 s) | 1.000 | 166.7 |
| Inventory: 6 PUTs per 15-minute cycle (software, disks, network, connections, registry and config state) | 0.387 | 64.5 |
| Security status, sessions (5 min each) | 0.364 | 60.6 |
| Process sample (180 s) | 0.333 | 55.6 |
| Crawl config (workspace extension mount, 300 s) | 0.200 | 33.3 |
| Posture, event logs (15 min each) | 0.129 | 21.5 |
| Collector poll, idle (15 min) | 0.067 | 11.1 |
| **Total** | **2.48** | **413** |

This reproduces the measured 2.48 (E2) and is a floor. Not modelled: daily hardware, patch and
reliability uploads, logs, changes, monitoring results, real command work, and sites with an
active collector, which poll every 30 s instead of 15 min.

**WebSocket.** The agent pings every 54 s and the server every 30 s: about 519 ping/pong pairs per
second, **about 1,037 frames per second** in both directions. Each application pong also costs one
credential re-check, 1 transaction and 4 statements (`routes/agentWs.ts:3742`; budget
`WS_PONG_KEY` in `agentHotPathQueryBudget.integration.test.ts`) [C], so socket ownership alone adds
about 333 transactions per second at 10,000.

**API CPU.** E1 gives 22 CPU-ms per agent-minute if every device was online. It is a reference
point, not a bound: the online count, fixed overhead and console share are unknown.

| CPU-ms per agent-minute | Busy cores at 10,000 | Processes at 50 % utilization | With one spare |
|---|---:|---:|---:|
| 45 (E2 as measured) | 7.5 | 15 | 16 |
| 35 (E2 less idle overhead) | 5.8 | 12 | 13 |
| 22 (E1 reference) | 3.7 | 8 | 9 |
| 15 (spec goal G2 at M3) | 2.5 | 5 | 6 |

**Planning range: 9–16 API processes including one spare.** The model leaves out per-process fixed
overhead and treats process CPU as event-loop time. In-flight per-request savings do not change the
range: automatic preparation is already in E2.

**Postgres.** 12.6 transactions per agent-minute gives about 2,100 per second. The per-route
budgets explain 5.7 of the 12.6 for HTTP (3 of them the heartbeat) and 2 for pongs; the rest is
commands, jobs and timers. Goal G4 (4 at M3) therefore needs more engineering under every option.
E1 scales to about 6 Postgres cores, before disk. Neither figure is a measured marginal cost.

**Connections.** Budget rule (the spec's): `Σ pool_max + side clients ≤ 0.8 × max_connections`.
Each process can also open up to about four side connections (health probe, backend scan,
terminate, read-only recovery); how many are ever open at once is not measured. A rolling
replacement adds one more process.

| Topology | Pools | + side (4 each) | + rollout overlap | `max_connections` needed |
|---|---:|---:|---:|---:|
| Today, split: API 30 + worker 30 | 60 | 68 | — | 85; the default 100 fits |
| 2,200 contingency: API 30 + 2 ingest × 12 + worker 30 | 84, already over the 80 allowed by 100 | 100 | 134 | 168; ship 200 |
| 10,000, B: 16 API × 12 + 3 workers × 30 | 282 | 358 | 392 | 490 |
| 10,000, B at the default pool: 16 × 30 + 3 × 30 | 570 | 646 | 680 | 850: a pooler |

**Redis.** About 36,000 commands per second and 0.7 of a core at 10,000. This is the weakest figure
here: the sampler counts fork-child CPU and fixed queue activity (`load-tests/perf/sample.sh`).
Commands execute on one thread and the remote-session lease needs a standalone primary
(`services/remoteWsRedisTopology.ts`), so Redis cannot be scaled out. If the measured main-thread
marginal cost projects above 0.5 core, cutting auth commands (E4) becomes a prerequisite.

**Reconnect time.** In `enforce` mode one process admits 10 agent sockets per second with a burst
of 20 (`services/admission/admissionConfig.ts`) [C]. At level 0, the time to take displaced agents:

| Topology at 10,000 | Displaced when one owner dies | Survivors | Time to re-admit |
|---|---:|---:|---:|
| One owner (option A) | 10,000 | itself, restarted | 998 s |
| Two owners | 5,000 | 1 | 498 s |
| Three owners | 3,333 | 2 | 165 s |
| Nine full API instances (option B) | 1,111 | 8 | about 12 s |

**Implied topology.** 9–16 API processes, two or three workers, one Redis primary, Postgres on its
own host, a connection pooler from 5,000 agents. Most likely two hosts or more. Host sizes are not
given: nothing measured supports them.

**First number to measure: marginal socket-owner CPU-ms per online agent-minute**, with HTTP
removed and credential checks, timers and command traffic included. At 10,000 agents, 3 ms is half
a core. It decides whether concentrating sockets on few processes (options A and C) is viable at
all, and it sizes B.

## 5. What exists today

### 5.1 Process roles [C]

`BREEZE_ROLE` is `all` (default), `api` or `worker` (`config/env.ts:882`), one image. `worker` boots
`dist/worker.cjs`, serves only health and metrics, never migrates, and is held to "no routes, no
socket-local dispatch" by `services/workerEntrypointClosure.contract.test.ts`. Caddy has one API
upstream (`docker/Caddyfile.prod`). Agent WebSocket is `/api/v1/agent-ws/<id>/ws` and agent HTTP is
`/api/v1/agents/<id>/…`, so a proxy can separate them by path.

### 5.2 Corrected wave table

| Wave | State | Evidence [C] | Change since the 12-08 read | Size |
|---|---|---|---|---|
| W2a lease fencing, instance registry | Not started | Unfenced delete and unconditional re-write remain (`services/agentPresence.ts:41-49,85`, `routes/agentWs.ts:3788-3806`). The relay shard's owner key (30 s TTL) is a liveness signal W2a can build on | None | M: small diff, concurrency-critical |
| W2b per-instance queues | **Partly** | Built: queue per boot instance, dead-shard reaping. Missing: pre-send retry, relay metrics | Was "Built" | S–M |
| W2c one routing module | Partly | Facade: `services/agentCommandRelay.ts`. The import contract test scans `jobs/**` only. **37 calls in 15 files** bypass it; counting rule below | 15 files, not 13 sites | M |
| W2d results across instances | Not started | Waiters **and cancellation** are in-process (`services/agentCommandAwait.ts:43,109`). The spec's durable fallback misses two callers that use synthetic ids with no command row (`routes/devices/sessions.ts:178`, `routes/tunnelHttpCore.ts:331`) | None | M |
| W3 remote sessions routed to the owner | Not started | Viewers are admitted on a local-socket check (`terminalWs.ts:662`, `desktopWs.ts:804`, `tunnelWs.ts:687`, `tunnelHttpCore.ts:251`); no slots | None | L |
| W4 process-local state | Partly | Caches classified (`__tests__/processLocalCaches.contract.test.ts`); tenant disconnect fans out. Not done: a contract for every module-level `Map`/`Set`, the maps in `routes/integrations.ts:33-36`, nine topology interval loops, AI stream ownership | Tenant disconnect done | M |
| W5a N API services | Not started | One `api` service; no `lb_policy` or health checks | None | M |
| W5b trusted-proxy list | **Partly** | `/32` rule enforced, static proxy address; a stale pin only warns; no generated list | Was "not checked" | S |
| W5c drain, rolling deploy | Not started | No API code sends `drain`; the agent handles it. #8641, #9520 open | None | M–L |
| W5d multi-host | Not started | — | None | L |

**W2c counting rule.** Calls, in non-test files, of the five functions the spec names
(`sendCommandToAgent`, `isAgentConnected`, `getConnectedAgentIds`, `disconnectAgent`,
`broadcastToAgents`), outside `routes/agentWs.ts`, the relay worker and the relay facade (including
its evict module). Adding `disconnectAgentCredentialGeneration` gives **41 calls in 18 files**; W2c
should migrate that set. The 2026-12-08 figure of 13 gave no rule, so it is not comparable.

Also process-local [C]: AI chat interrupt, approve and attach; chunked software uploads; screenshots
and AI transcripts on the container's disk. The "two-instance" tests run two module graphs in one
Node process.

### 5.3 Route families and duties [C]

**I** = stateless agent HTTP. **S** = needs the socket owner or this container's files. **U** = user-facing.
"Class" is the admission class (`services/admission/agentRouteClasses.ts`).

| Family | | Class | In-process state, and what happens with more than one process |
|---|---|---|---|
| `POST heartbeat` | I | protected | Reads the binaries volume for upgrade eligibility (`services/localBinaryBuild.ts`); optional edition migration keeps a per-process memo; OneDrive, patch-hold and group dependencies below; log-dedupe maps and a 5-minute scan memo are safe to diverge |
| `GET commands`, `POST commands/:id/result` | I | protected | Database claim. Resolves no in-process waiter. Patch hold and relay dependencies below |
| Event logs, storage sessions, winget bootstrap | I | protected | Redis, queues; winget reads the binaries volume |
| Inventory, process sample, logs, collector telemetry | I | bulk | Redis quotas, queues; group dependency below (hardware, software) |
| Security, posture, sessions, patches, changes, monitoring results, config, hardware health, time and wake status, reliability, boot performance, topology adjacency, peripherals, recovery keys | I | standard | Redis, queues; local event subscribers |
| Token rotation, rebind, attestation, assist credentials, PAM, elevation | I | mostly protected | Searched only, not read in full (§13) |
| `enroll`, `renew-cert*`, `rebind-confirm`, quarantine approve and deny | S | — | Socket-local disconnects |
| Downloads | S | — | Binaries volume |
| Extension agent mounts, `/helper`, `/agent-versions` | — | — | Not read (§13) |
| Agent, desktop, terminal and tunnel WebSockets; tunnel HTTP proxy | S | — | Socket and session maps, in-process waiters |
| Console API (228 mounts), portal, MCP, OAuth, webhooks | U | — | AI sessions, uploads, screenshots (§5.2) |

**Dependencies that bite when agent HTTP runs in more than one process.** Except the patch hold,
they apply to option B as much as to an ingest role, because B also sends agent HTTP to any instance:

1. **Dynamic-group re-evaluation.** Requests for one device are serialized by an in-process promise
   chain because the enqueue is a read-then-write on one queue job (`jobs/deviceGroupJobs.ts:183-213,
   276-306`). Two processes can race it and drop one request's changed fields, and an identical
   later report does not repair that; the device's groups catch up on the next value change or a
   full evaluation. The merge must become atomic across processes. The code already notes this race for the heartbeat path.
2. **Patch hold registry.** The hold that keeps installs out of suppression windows registers when
   `services/patchJobFinalizer.ts` loads. Today `routes/agentWs.ts` loads it; `routes/agents/commands.ts`
   loads it only when a result arrives. A full API instance is fine. An ingest entry that serves
   heartbeat or command polling must register it at boot and test a cold process.
3. **OneDrive membership cache.** Per process, 30 minutes positive, 5 negative (`services/onedriveGraph.ts`).
   The repo's cache contract already classifies it `process-local` with that bound. N processes make
   up to N times the Graph calls and can answer differently within the TTL. Acceptable; state it.
4. **Relay refusal inside a database context.** `dispatchCommandToAgent` tries the local socket,
   then refuses to relay while a context is held (`services/agentCommandRelay.ts:671-692`); the
   command waits for the next heartbeat. The audit-policy follow-up dispatches inside
   `withSystemDbAccessContext` (`routes/agents/commands.ts:838-853`) and the filesystem continuation
   inside result processing (`routes/agents/helpers.ts:2009`). Bulkheads PR-E defers these blocks,
   but a deferred task that opens **its own system transaction and dispatches inside it** is still
   refused. PR-E must commit first and deliver after, with `deferDelivery` or
   `dispatchDeviceCommandWithSystemPrecheck` (`services/dispatchDeviceCommand.ts:146-180`).

**State shared through agent auth** (`middleware/agentAuth.ts`): the credential lookup is a Postgres
read on every request; rate-limit buckets and tenant state are in Redis (global); the negative auth
cache (60 s) and credential-use throttle (30 s) are per process and safe to diverge; admission
control, pool permits and metrics are per process by design. The event bus writes to Redis, then runs
subscribers in the publishing process (`services/eventBus.ts`), so every role that publishes must
register them.

**Background duties** (`index.ts:1788-2449`): per-process monitors, the audit retry drain and the
cluster cache subscriber run everywhere. Migrations and several backfills hold an advisory lock. The
two-process safety of the remaining boot seeds was not verified (§13), and B needs it verified in W4.

## 6. Options

- **A — ingest role only.** Stateless processes serve class-I routes; one API keeps all sockets and
  the console. Needs none of full W2a, W2d or W3. Leaves one socket owner: a single point of failure,
  and 10,000 reconnects on every API replacement. A stopgap.
- **B — N full API instances (the spec).** Every instance serves agent HTTP and owns a share of the
  sockets. Meets G5 and G6 once W2–W5c land. N+1 capacity and G2/G4 efficiency are still unproven.
- **C — A as a permanent first step of B.** All of B's correctness work, plus a second tier with its
  own deployment, routing and fallback, and more relay traffic. Its gain arrives first.

| At 10,000 agents | A | B | C |
|---|---|---|---|
| Agent HTTP CPU | Yes | Yes | Yes |
| Socket CPU | One process; unmeasured | Spread over N | Few owners; unmeasured |
| Failure and deploy impact (§4) | Whole fleet | Smallest | Larger than B: fewer owners |
| First capacity gain after | One wave (M) | W2a–W2d, W3, W4, W5a (XL) | One wave (M) |
| Verdict | Stopgap | **Baseline** | Recorded alternative |

## 7. Proposed design and order

### 7.1 Order

1. **Finish the in-flight database work**: pool lanes (#8840), request-long transactions (#13958),
   retention pacing (#14166), partitioning (#14168). Tighten PR-E as in §5.3, item 4.
2. **W2a now, in parallel with profile P1** (§10). W2a is inert with one socket owner.
3. **Decide on the contingency** from P1 (§10). Default: do not build it.
4. **W2b remainder → W2c → W2d → W3 → W4 → W5a and W5b → W5c.** W4 gains the atomic group merge and
   the boot-seed audit. A second API takes live traffic only after W2a–c, W3a and the W4 contract
   test, as spec §9 says.
5. **Connection pooler at 5,000 agents (M2)**, as approved, or earlier if the budget rule fails.
6. **Profile P2 and Postgres on its own host** (W5d), before 10,000.

**Against 1.0:** steps 1–3 before; steps 4–6 after, as #13656 says. If the contingency rule fires, the
owner may pull the ingest role forward (D4).

### 7.2 Changes to the baseline waves

- **Pools.** `DB_POOL_MAX` becomes a per-service setting in Compose. Deploy tooling computes the
  budget rule from the Compose file, including side clients and rollout overlap, and refuses a
  deploy that breaks it. `max_connections` becomes configurable.
- **Reserve and fairness are separate settings.** Splitting one pool of 30 into two of 15 cuts the
  pre-login share from three slots to one, because the bulkheads rule is `floor(R / 2)` with R = 6
  against 3. `DB_POOL_INTERACTIVE_RESERVE=0` also collapses the gate to one arrival-ordered queue,
  which turns tenant fair share off. The lanes work must allow "no reserve, fairness on", and W5a
  must set a minimum reserve per console-serving instance.
- **Pooler.** Transaction mode works with the transaction-local settings in `db/index.ts`. Agent auth
  prepares its lookup even with `DB_AUTO_PREPARE` off (`middleware/agentAuth.ts:767`), so protocol-level
  prepared statement support is required (`max_prepared_statements` above 0). Core and extension
  migrations and the policy predicate pass hold session locks and keep direct connections. A shared
  backend queue must not undo the per-process lanes: reserve backend capacity for console traffic.
- **Proxy.** Explicit services `api-1..N` as static upstreams, so active health checks work.

### 7.3 Contingency: the ingest role

Built only if §10 selects it. Scope follows D2(d): **standard and bulk routes only.**

- **Why that scope.** Heartbeat, commands, results and event logs stay on the main API. Three of the
  four dependencies in §5.3 and the binaries volume then do not apply, no fallback path is needed,
  and an ingest outage cannot stop heartbeats. The cost: by the per-route budgets, 43 % of HTTP
  transactions move (2.4 of 5.7 per agent-minute) and 57 % stay. This scope cannot reach 10,000; as
  a stopgap it does not have to.
- **Process.** `BREEZE_ROLE=ingest`, entry `dist/ingest.cjs`, with a closure contract test on the
  worker's pattern. Same middleware chain from one shared builder. No migrations, seeds, relay shard
  or registry jobs; it keeps the per-process monitors, the audit retry drain, the event subscribers
  and the cluster cache. Checks such as `breezeRole() !== 'worker'` (`services/agentCommandRelay.ts`,
  `index.ts:2152`) become a positive `canOwnAgentSockets()`. The atomic group merge (§5.3, item 1) is
  a prerequisite.
- **Routing.** A path allowlist generated from, or tested against, a manifest in the API, placed
  before the general API handle. Both existing client-certificate header stages (the site-wide strip
  and the per-handle mapping) apply to it. The upstream variable must also be mapped into the proxy
  service's environment in Compose.
- **Replicas.** One `ingest:3001` name does not give per-replica balancing. Use named services
  (`ingest-1`, `ingest-2`) with active health checks. Caddy's DNS-based dynamic upstreams do not run
  active health checks.
- **Operator change.** One Compose profile and one upstream variable; `max_connections=200`.
- **Exit.** When W5a ships, the role is removed unless measurement shows specialization beats N full
  instances at equal cores (D3).

| Failure | Effect |
|---|---|
| Ingest down, API up | Standard and bulk uploads get `503` + jittered `Retry-After` at the proxy. Heartbeats, commands, sockets and console are unaffected |
| API down, ingest up | Uploads land; heartbeats, sockets and console are down. Same as today for those |
| Redis down | Rate limits refuse in every process, as today |

### 7.4 Rules for every wave

1. No wave assumes one instance of a role unless that is its stated subject.
2. Every agent send goes through the relay facade, after commit.
3. New per-process state on an agent route is classified in the contract test in the same PR.
4. Global limits live in Redis. No wave adds a per-process fallback to one.
5. Each wave states its cost per agent-minute in API CPU, transactions and Redis commands.
6. Each wave keeps the connection budget true for the 10,000 topology, not only for its own.
7. Each wave is inert on the single `all` container.

## 8. Tenancy, security and data model impact

No table, column or migration. Invariants for any split:

1. Agent authentication is the same code path in every role. The credential lookup stays a Postgres
   read per request; no positive credential cache without cluster invalidation.
2. Database context rules are unchanged (`docs/agents/tenancy-rls.md`). Every role connects as the
   unprivileged application role and verifies that at boot.
3. Per-source, per-agent and per-organization limits stay global in Redis.
4. Forwarded client addresses are accepted only from the pinned proxy. Internal services publish no
   port. Client-certificate headers pass through the same normalization on every handle.
5. A proxy rule adds reachability, never authority: the full middleware chain runs in every role.
6. All roles share the encryption keyring; a rotation keeps the previous key readable during a rollout.
7. Tenant context never crosses a process boundary. Relay payloads stay sealed; cache invalidations
   carry ids only, and the receiver reloads under its own context.
8. Shedding and lane decisions never read tenant data outside the request's context.

**Out of scope:** Node `cluster`; frame forwarding between instances; Redis Sentinel or Cluster;
multi-region; Kubernetes; moving the extension mounts, `/helper` or enrollment off the API; the W2–W5
implementation plan, which is the next document.

## 9. Open decisions

| # | Decision | Options and trade-offs | Recommendation |
|---|---|---|---|
| D1 | Packaging, if the ingest role is built | (a) New entry point with a closure test; (b) a role value inside `index.ts`: less code, unenforced boundary | (a). Both reviews agree |
| D2 | What happens when ingest is down | (a) `503` for everything. (b) Spill everything to the main API. (c) `503` for standard and bulk, protected routes fall back. (d) Protected routes never leave the main API; `503` for the rest | **(d)**, changed from (c). (c) relied on the main API's admission control to bound the fallback, but protected routes are always admitted (`admissionRuntime.ts`). The earlier case against (a) was also overstated: since agent v0.124.0 a fresh `503` answer to a heartbeat holds off the watchdog restart (`agent/internal/watchdog/checks.go`). Older agents, and failures with no HTTP answer, still lead to a restart |
| D3 | A, B or C | **B:** one kind of API instance, the smallest failure impact, already approved. **C, recorded alternative:** it is the only capacity step one wave away, it isolates the console from agent uploads, and few socket owners keep W3's routing small. Against C: a permanent second tier with unproven advantage; it leaves the hardest work untouched; fewer owners make each failure larger (§4) | **B**, W2a first; the ingest role only as a contingency under §10. Owner's call |
| D4 | Timing | Measure before 1.0; build after. Or pull the contingency forward | Measure before 1.0; build after, unless the §10 contingency rule fires |
| D5 | Shipped `max_connections` | Leave 100; or make it configurable, 200 for split deployments | Configurable, 200 for split deployments, with the budget enforced at deploy |
| D6 | Connection pooler | At 5,000 as approved (spec D5); or decide from P2 | **The approved timing**, validated before 5,000, earlier if the budget fails. At the default pool size B passes any reasonable `max_connections` (§4) |
| D7 | Fewest socket owners at 10,000 | Two, three, or all API instances (B) | **Needs measurement.** Criterion: the survivors of one loss carry the fleet within the latency goals and re-admit it in an agreed time. Two owners need 498 s at current defaults |
| D8 | `ha_scale_out` maturity | Keep `beta`; or split the key | Keep `beta`; docs name the supported shapes |

## 10. Measurement plan and decision rule

Nothing above 400 agents has been measured on production images with the worker active.

**P1: one host, worker active, at 500, 1,000 and 2,000 agents**, so fixed cost separates from marginal.

- Production images, `BREEZE_API_ROLE=api` plus one worker, 8 vCPU, admission in `enforce`, automatic
  preparation on and off. The database is seeded to a full retention period so jobs do real work.
- Load from a second machine: current cadences, the streams the simulator does not model, real command
  traffic, and scripted console logins and device pages.
- **Socket-only run:** HTTP removed, for the first number to measure (§4).
- **Repeat each configuration at least three times at matched load.** Compare only runs with equal
  successful throughput and equal refusal rates.

**P1b: lab-only second API container, no new code.** The proxy sends it the standard and bulk routes; it
never receives a socket. Hold total permits constant (15 + 15 against 30) and report the reserve effect
(§7.2) separately. Run it again with the reserve pinned, or the result mixes a second event loop with a
smaller console reserve.

**P2: 10,000 simulated agents.** Needs a load generator apart from the stack (20,000 sockets), a database
host apart from the application host, a seeded 10,000-device database, N API instances (after W3, or an
HTTP-only run before it), and the pooler. **Tenant distribution matters:** one organization with all 10,000
agents exceeds the default per-organization limit of 20,000 requests per minute
(`services/agentOrgRateLimit.ts`). Run a realistic spread, and one dominant tenant separately.

**Both profiles also run N−1 and a rolling replacement** (start the new instance first, then drain).

**Acceptance:** heartbeat p95 ≤ 300 ms, ≤ 1 s during failover; console p95 < 1 s; no lost command; no new
refusals.

**First, name the limit.** Pool wait alone does not mean Postgres is saturated:

| Signal | Limit | Action |
|---|---|---|
| Permits full; Postgres CPU and waits low; short statements | Permit contention: transactions held too long | Shorten transactions, lanes. Not more processes |
| Sessions `idle in transaction`; event-loop utilization high | API CPU | Candidate for more processes |
| Sessions `idle in transaction`; event-loop utilization low | The API waits on something else, such as Redis | Fix that round trip |
| Lock waits | Row or advisory lock contention | Fix the query or its ordering |
| WAL or data-file waits | Disk | Retention pacing, #14168, storage |
| Postgres CPU ≥ 70 % of its cores | Postgres CPU | Query cost, then its own host |
| Connection refusals | Backend exhaustion | Budget rule, pooler |

**Then decide.**

| Result at 2,000 agents | Decision |
|---|---|
| Any limit except API CPU | No scale-out gain now. Fix the limit. W2a continues |
| API CPU has headroom (event-loop utilization < 0.7, lag p99 < 100 ms) | B in its normal order; no ingest role |
| API CPU is the limit, and B's W5a lands before the largest supported fleet runs out of headroom | B; no ingest role |
| API CPU is the limit, B cannot land in time, and P1b restores the acceptance targets in every repeat | **Build the ingest role** as the contingency |
| Marginal socket-owner cost ≥ 3 CPU-ms per agent-minute (half a core at 10,000) | Few-owner topologies (A and C) are ruled out as an end state |

**Expected gain at the 2,200-device profile [I].** If agent HTTP is 70–85 % of API CPU (not measured) and
CPU follows transactions, the contingency moves 0.24–0.29 core. The main API falls from 0.80 to about
0.51–0.56, so headroom to one core grows from 1.25× to about 1.8–2.0×. With B, two instances halve the
agent-driven load, about 2.5× at best. Either gain is real only if Postgres and disk keep up; at twice the
fleet, E1 scales to about 2.7 Postgres cores on a host that already shows disk waits.

## 11. Advisor quorum

Two independent read-only reviews (Codex `gpt-6.3-astra`, `xhigh`). The first saw a brief; the second saw
the finished draft and both documents. Their code claims were checked before adoption.

- **Both passes:** B, with the ingest role only as a contingency; W2a now; the approved pooler timing; a
  separate entry point if the role is built. The orchestrator concurs. The author's first draft
  recommended C; that case is kept in D3.
- **First pass, adopted:** relay refusal inside a database context, the binaries volume, positive role
  checks, constant permits in P1b, and marginal rather than total cost in the rule.
- **Second pass, adopted:** the group, patch-hold and OneDrive dependencies; the PR-E sequencing gap; corrected
  request, frame, process and connection arithmetic; the W2c counting rule; D2(d); the reserve and fairness
  conflict; replica discovery; the limit table and N−1 runs in §10.
- **Adopted with a qualification:** the OneDrive cache is already classified with an accepted bound, so it is
  not a blocker. The watchdog point holds for agents from v0.124.0 and only when an HTTP answer arrives.
- **Open:** D3, for the owner.

## 12. Test and rollout notes

- W2a, W2c, W2d, W3 and W5a each need a test with **two real API processes** behind the proxy.
- The group merge needs a two-process test: concurrent reports for one device keep both field sets.
- PR-E needs a test that its deferred dispatch runs with no database context held.
- Waves that touch agent auth, the lease or the database context get full rigor.
- If the contingency ships: closure test, allowlist manifest test, an ingest-kill storm scenario. Rollback
  is removing the profile and the upstream variable.
- Docs: a topology page with the supported shapes, the budget rule and P1's sizing table (#13655).

## 13. What was not checked

- Handler bodies of token rotation, rebind, attestation, assist credentials, PAM and elevation routes.
- The extension-gateway and workspace agent mounts, `/helper` and `/agent-versions`.
- What each event subscriber assumes about the role it runs in.
- Two-process safety of the API's boot seeds and of the nine topology loops.
- How API CPU splits between agent HTTP, WebSocket and console. Every gain figure depends on it.
- How many of the 2,200 devices in E1 were online.
- How many side connections are open at once.
- How a transaction pooler interacts with the abandoned-slot reclaim.
- No stack, test or lab run was started for this document.
