---
title: API scale-out — an agent-ingest role as the first step to N API processes (amendment)
status: draft, awaiting owner review
date: 2026-12-15
tracking_issue: LanternOps/breeze#13656
amends: docs/superpowers/specs/platform-ci/2026-10-07-horizontal-api-scaling-design.md
---

# API scale-out: the ingest role, and the order of W2–W5

This document amends the approved horizontal scaling spec ("the spec"). It does not replace it. It
adds one option the spec did not consider (a stateless agent-ingest role), corrects the state of
waves W2–W5 against `origin/main` at `09c55789de`, sizes the work for a 10,000-agent fleet, and
proposes an order with a measurement gate in front of it.

Evidence labels: **[F]** field data from a self-hosted deployment, posted on #13031. **[L]** perf
lab measurement, committed or cited. **[C]** code read at `09c55789de`, path cited. **[I]** inferred;
the arithmetic is shown and the measurement that would confirm it is named.

## 1. Problem

The API is one Node process: one event loop serves agent HTTP ingest, every agent WebSocket, the
console API and some timers (`apps/api/src/index.ts`). The supported topology is one API container
(`apps/docs/src/content/docs/deploy/worker-split.mdx`, "Run one API container"). The product target
is 10,000 agents. No single Node process reaches that (§4), and the spec's path to N processes
(W2–W5) has no plan and is mostly unbuilt (§5).

The question this amendment answers: is there a cheaper first step than all of W2–W5 that adds
API CPU for agent traffic, does that step still fit a 10,000-agent design, and what has to be
measured before any of it is built.

## 2. Users and scope

- **Self-hosters on one host** who have moved jobs to the worker and are near one core of API CPU.
  They need more agent capacity without a new operations model: one Compose profile.
- **Hosted regions**, which need the 10,000-agent topology, N+1 availability and deploys that do not
  reconnect the whole fleet at once (spec goals G1, G5, G6).
- In scope: process roles, proxy routing, connection budgets, the order of waves, the measurement
  plan. Out of scope: §9.

## 3. Evidence

| # | Evidence | Label |
|---|---|---|
| E1 | About 2,200 devices on one 8-vCPU host. Busy window: API 80 % of one core, Postgres 133 %, worker 37 %. Console login was refused because the API's database pool was full. About 20 Postgres sessions were `idle in transaction`, waiting for the API to send its next statement. Other sessions waited on WAL write and sync while retention deletes and rollups ran. 190 of 194 "held a pooled connection" warnings in the API came from agent requests | [F] |
| E2 | Nightly baseline, 200 simulated agents, 4-vCPU runner, development-mode stack, role `all`, automatic statement preparation on (`load-tests/perf/baselines/nightly-200.json`): 44.5 API CPU-ms per agent-minute (about 9.5 of it is idle process overhead at this fleet size), 2.48 requests and 12.6 database transactions per agent-minute, Redis 4.2 CPU-ms and 218 commands per agent-minute, heartbeat p95 49 ms | [L] |
| E3 | CPU profile of the API, 200-agent nightly load and a 400-agent reconnect storm (2026-12-12): database and Redis client work is about 45 % of API CPU, the Redis client alone about 8 %. `DB_AUTO_PREPARE=on` (opt-in) halved Postgres CPU and cut API CPU per agent-minute about 8 % | [L] |
| E4 | Agent auth costs 31 Redis commands in 7 round trips on every agent HTTP request; a heartbeat 46 in 22 (`docs/superpowers/plans/2026-12-12-agent-hot-path-query-cost.md`, W06) | [L] |
| E5 | Earlier hosted rule of thumb: 170–200 agents per API core. It predates the W1 efficiency work and the worker split. E1 implies at least 2,200 devices at 0.8 core. Treat E5 as stale; the 2,000-agent profile (§11) re-measures it | [F], stale |
| E6 | A second API process adds CPU, not database capacity. Each process has its own pool of `DB_POOL_MAX` (default 30, `apps/api/src/db/poolSize.ts`); the shipped Compose file sets no `max_connections`, so Postgres allows 100 | [C] |

**What the field data supports.** E1 shows three limits that are present now: one shared pool
with no reserved share for the console (#8840, pool lanes, in progress), agent routes that hold a
connection for the whole request (#13958), and disk writes during retention (#14166, #14168). API
CPU at 80 % of a core is a contributing factor: a busy event loop is why sessions sit `idle in
transaction`. It is **not shown to be the binding limit today**. It is the next one: nothing in
flight raises the one-core ceiling, and the fleet in E1 cannot grow by more than about a quarter
before the API process is at a full core [I].

## 4. Scale target: 10,000 agents

All figures are linear extrapolations [I] unless labelled. The 10,000-agent profile in §11 replaces them.

**Request and message rates by route family.** Cadences are the agent's defaults, mirrored by the
simulator (`agent/tools/agentsim/sim/config.go`, `agent/internal/config/config.go`) [C]. The
modelled total of about 2.6 agrees with the measured 2.48 per agent-minute (E2).

| Family | Cadence | Per agent-minute | At 10,000 agents |
|---|---|---|---|
| Heartbeat (`POST heartbeat`) | 60 s | 1.0 | 167 /s |
| Inventory (8 PUTs per cycle: hardware, software, disks, network, …) | 15 min | 0.53 | 89 /s |
| Process sample | 180 s | 0.33 | 56 /s |
| Security status, sessions | 5 min each | 0.40 | 67 /s |
| Crawl config (workspace extension, server-paced 300 s) | 5 min | 0.20 | 33 /s |
| Posture, event logs, idle collector poll | 15 min each | 0.20 | 33 /s |
| **Agent HTTP total** | | **about 2.5–2.7** | **about 415–450 /s** |
| WebSocket: agent ping 54 s, server ping 30 s with a lease-refreshing pong (`routes/agentWs.ts:701`) | — | 3.1 frames | about 520 /s |
| Not in the simulator's model (`load-tests/agentsim/README.md`): daily hardware, patch and reliability uploads, logs, changes, monitoring results, collector telemetry, real command work | — | unknown | treat the total above as a floor |
| WebSocket connections held | persistent | — | 10,000 |

**API CPU.** Cost per agent-minute is between about 20 CPU-ms (E1: 0.8 core × 60,000 ÷ 2,200 = 22,
an upper bound on the per-device cost if every device was online, a lower bound on the per-online-
agent cost if not; role `api`, jobs on the worker) and 45 (E2: role `all`, development-mode stack,
idle overhead not amortized).

| Cost per agent-minute | Busy cores at 10,000 | Processes at 50 % event-loop utilization |
|---|---|---|
| 45 CPU-ms (E2 as measured) | 7.5 | 15 |
| 35 (E2 less idle overhead) | 5.8 | 12 |
| 22 (E1 bound) | 3.7 | 8 |
| 15 (spec goal G2 at M3; needs savings that are not in flight) | 2.5 | 5 |

The in-flight per-request work changes this little: automatic preparation is already in E2 and is
worth about 8 % where it is off; the rest of the hot-path plan is done or cancelled. **Planning
range: 8–15 agent-facing Node processes at 10,000 agents.** The uncertainty is a factor of two, and
most of it is that no measurement exists on production images above 400 agents.

**Postgres.** E2 gives 12.6 transactions per agent-minute, so about 2,100 transactions per second
at 10,000 (spec goal G4 at M3 is 4, or about 670 /s). E1 gives 1.33 cores at 2,200 with the worker
active, so about 6 cores at 10,000 before WAL and disk are counted, and E1 already shows WAL
waits. Postgres needs its own host, or a managed instance, somewhere between 5,000 and 10,000
agents; the profile in §11 finds the point.

**Postgres connections.** A Node process at one core cannot keep 30 connections busy with short
transactions: 60 requests per second at 20–100 ms in a transaction is 1–6 connections. A pool
fills only when statements are slow or the event loop lags. So an ingest process needs a small
pool. Budget rule (the spec's, unchanged): `Σ pool_max + side clients ≤ 0.8 × max_connections`.

| Topology | Pools | Sum | Needs |
|---|---|---|---|
| Today, split | API 30 + worker 30 | 60 (+ about 8 side clients) | default 100 is enough |
| 2,200 step: 1 API + 2 ingest + 1 worker | 30 + 2×12 + 30 | 84 | 100 is at the rule's edge; ship `max_connections=200` |
| 10,000: 2 socket owners + 10 ingest + 3 workers | 2×30 + 10×12 + 3×30 | 270 | `max_connections` 400, or a transaction pooler |

A transaction pooler is not required at these counts. It becomes the better choice when API
processes span hosts or the sum passes about 400 backends (D6).

**Redis.** 218 commands and 4.2 CPU-ms per agent-minute (E2) is about 36,000 commands per second
and **about 0.7 of one core at 10,000**. Redis executes commands on one thread, and the remote
session lease requires a standalone primary (`services/remoteWsRedisTopology.ts`), so Redis is the
one component in this design that cannot be scaled out. This is also the least reliable figure
here: the sampler counts fork-child CPU (persistence rewrites) and fixed queue activity that does
not grow with agents. P2 must measure the marginal main-thread cost per agent. If it projects
above 0.5 core at 10,000, cutting Redis commands on agent auth (E4) is a prerequisite for the
target under every option.

**WebSockets per process.** Option A leaves all 10,000 on one process. Option B spreads them:
5,000 each on two owners, and a restart of one reconnects half the fleet at most.

**What 10,000 implies.** 8–15 agent-facing processes, 2+ socket owners for availability, Postgres
on its own host, Redis measured under half a core, and about 16–32 vCPU for the application tier, most likely on two
hosts (application, database) [I]. One 8-vCPU host with everything on it tops out near
5,000–6,000 agents on CPU alone (E1 scaled: API 0.36 + Postgres 0.60 + worker 0.17 + Redis 0.07
cores per 1,000), and earlier if disk is the limit.

## 5. What exists today

### 5.1 Process roles [C]

`BREEZE_ROLE` is `all` (default), `api` or `worker` (`apps/api/src/config/env.ts:882`). One image.
`all` and `api` boot `dist/index.cjs`; `worker` boots `dist/worker.cjs`, serves only health and
metrics, never migrates (it waits for schema parity) and is held to "no routes, no socket-local
dispatch" by `services/workerEntrypointClosure.contract.test.ts`. The worker is a Compose profile
(`worker-split`) and can be scaled with `--scale worker=N` (Beta). Caddy has one API upstream,
`api:3001`, on every handle (`docker/Caddyfile.prod`). Agent WebSocket is
`/api/v1/agent-ws/<id>/ws`; agent HTTP is `/api/v1/agents/<id>/…`. The two never share a prefix,
so the proxy can separate them by path with no upgrade matcher.

### 5.2 Corrected wave table

The table in #13656 was a read of `main` on 2026-12-08. Re-verified at `09c55789de`:

| Wave | State | Evidence [C] | Change since the 12-08 read | Size |
|---|---|---|---|---|
| W2a lease fencing, live-instance registry | Not started | `clearAgentPresenceUnfenced` still exists (`services/agentPresence.ts:85`); a failed refresh re-writes the lease with an unconditional `SET` (`agentPresence.ts:41-49`, `routes/agentWs.ts:3788-3806`); no slot or instance registry | None | M: small diff, concurrency-critical, needs a real two-process test |
| W2b per-instance command queues | **Partly** | Built: queue per boot instance (`services/agentCommandRelay.ts:96,190`), dead-shard reaping (`agentCommandRelayShard.ts`). Missing: the pre-send retry (`attempts: 1`, `offline` and `owner_mismatch` return to the caller) and every relay metric | Was "Built" | S–M |
| W2c one routing module + contract test | Partly | Facade is `services/agentCommandRelay.ts` (`dispatchCommandToAgent`, `isAgentConnectedAnywhere`). The only import contract test scans `jobs/**` (`jobs/agentDispatchBoundary.contract.test.ts`). **15** non-test files still import socket-local functions: tunnels (4 files), terminal, desktop, remote sessions, monitors, wake-on-LAN, dev push, command await, and four disconnect callers (certificate renewal, device decommission, org move, parked-device assignment). No cluster-wide broadcast exists | 15, not 13 | M |
| W2d results reach a waiter on another instance | Not started | `services/agentCommandAwait.ts:43` is an in-process map; its header records the scope cut. The spec's durable fallback (`device_commands`) does not cover the two callers that use synthetic ids with no command row (`routes/devices/sessions.ts:144-180`, `routes/tunnelHttpCore.ts:331`); those awaits must be routed to the owner or correlated across instances | None | M |
| W3a/W3b remote sessions routed to the socket owner | Not started | Viewers are admitted on a local-socket check (`routes/terminalWs.ts:662`, `desktopWs.ts:804`, `tunnelWs.ts:687`, `tunnelHttpCore.ts:251`); tickets carry no instance binding; no slot routes | None | L: three protocols, tickets, proxy routes, a viewer change |
| W4 process-local state sweep | Partly | Caches are classified (`__tests__/processLocalCaches.contract.test.ts`). Not done: a contract for every module-level `Map`/`Set`; the four settings maps in `routes/integrations.ts:33-36`; nine topology interval loops with no per-tick lock audit; AI streaming sessions (`services/streamingSessionManager.ts`) have no owner record. Tenant disconnect now fans out (`services/tenantLifecycle.ts:142`) | Tenant disconnect is done | M |
| W5a N API services, proxy upstreams, health checks | Not started | One `api` service per Compose file; no `lb_policy`, no health checks, no `max_connections` | None | M (the ingest role delivers about half) |
| W5b trusted-proxy list that survives IP changes | **Partly** | `/32` rule enforced (`config/validate.ts:441`); the proxy has a static address in both Compose files; a stale pin only warns at boot; no generated list | Was "not checked" | S |
| W5c server-paced drain, rolling deploy | Not started | No API code sends `drain`; the agent handles it (`agent/internal/websocket/drain.go`). #8641 and #9520 are open | None | M–L |
| W5d multi-host | Not started | — | None | L |

Also still process-local [C]: AI chat interrupt, approve and attach (`routes/ai.ts`,
`routes/aiAttach.ts`); chunked software uploads (chunks append to a local temp file,
`routes/softwareUploads.ts`); screenshots and AI transcripts on the API container's disk. The
"two-instance" integration tests still run two module graphs in one Node process. `ha_scale_out`
is still `beta` in `packages/shared/src/featureMaturity.ts`.

### 5.3 Route families and background duties [C]

Classes: **I** = stateless agent ingest, movable to an ingest role today. **S** = needs the agent's
socket or other in-process state; stays with the socket owner. **U** = console and everything
user-facing.

| Family (mount) | Class | In-process state it touches, and whether it diverges between processes |
|---|---|---|
| `POST /agents/:id/heartbeat`, `PUT monitoring-results`, `GET config` | I, with two conditions | Returns claimed commands in the HTTP response; no socket push. After-commit hooks are per request. Log-dedupe maps and a 5-minute scan-refusal memo are per process (bounded, safe to diverge: more log lines, a repeated read). Org settings caches are on the cluster cache bus. **Condition 1:** upgrade eligibility reads the `VERSION` file on the binaries volume (`services/localBinaryBuild.ts`), and the optional edition migration hashes the staged installer and keeps a per-process failed-device memo (`services/agentEditionAutoMigrate.ts`): the ingest role needs the same volume read-only. **Condition 2:** see the next row |
| `GET /agents/:id/commands`, `POST commands/:id/result` | I | Database claim. The HTTP result route resolves no in-process waiter: waiters are resolved only from the WebSocket path (`routes/agentWs.ts`) and created only by the tunnel proxy and device session routes. Follow-up dispatch goes through `dispatchCommandToAgent`, which **refuses to relay inside a held database context** (`services/agentCommandRelay.ts:679-692`); the command then waits for the next heartbeat. On the API today the local socket answers first, so on an ingest process the audit-policy verification and filesystem continuation follow-ups (`routes/agents/commands.ts:838-853`, `routes/agents/helpers.ts:2009`) would slow to heartbeat pace unless they run after commit. Bulkheads PR-E (#8840) moves them there; it is a prerequisite |
| Inventory, patches, event logs, logs, changes, connections, registry and config state, sessions, peripherals, security and posture, recovery keys, reliability, boot performance, hardware health, time and wake status, workloads, process sample, message events, collector telemetry, topology adjacency | I | Postgres, Redis quotas and BullMQ enqueues only |
| Token rotation, rebind, attestation, assist credentials, PAM and elevation routes | I, **not in the first allowlist** | Redis and Postgres only by search; handler bodies not read in full (§14) |
| `rebind-confirm` | S | Disconnects sockets after commit (`services/deviceReattach/confirm.ts`) |
| `POST /agents/enroll`, `renew-cert*`, quarantine approve and deny, org mTLS settings | S | Call socket-local disconnects in `routes/agentWs.ts` |
| Installer and binary downloads, winget bootstrap | S (by volume) | Read the binaries volume on the API container |
| Extension-gateway agent mounts, `/helper`, `/agent-versions` | not classified | Not read (§14); stay on the main API |
| Agent WebSocket; desktop, terminal and tunnel WebSockets; tunnel HTTP proxy; console event stream | S | Socket maps, session maps, in-process command waiters |
| Console API (228 mounts), portal, MCP, OAuth, webhooks, public documents | U | AI streaming sessions, upload temp files and screenshots are per process (§5.2) |

State every ingest route shares through agent auth (`middleware/agentAuth.ts`) [C]:

| State | Where it lives | Across processes |
|---|---|---|
| Device credential lookup | Postgres, every request | Identical in every process; a change is seen by all at once |
| Rate-limit buckets (per source, per agent, per organization, reserved lane) | Redis; refuse when Redis is unavailable | Global |
| Tenant state | Redis, 60 s | Global |
| Negative auth cache | Per-process map, 60 s, bounded | Diverges; conservative (it only refuses) |
| Credential-use recorder | Per-process 30 s throttle in front of a Redis key | Diverges; at most one extra Redis write per process |
| Admission controller (event-loop lag, pool wait) | Per process, no Redis | Per process by design |
| Pool permits and (after #8840) lanes | Per process | Per process; §7.4 |
| Event bus | Redis stream and pub/sub, then subscriber handlers run **in the publishing process** (`services/eventBus.ts:449-481`) | An ingest process must register the same subscribers as the API |
| Prometheus registry | Per process | One scrape target per process |

Background duties of the API entry (`index.ts:1788-2449`): per-process monitors (event loop, pool
health, Redis memory, audit retry drain, cluster cache subscriber); boot work guarded by an
advisory lock (migrations, patch schedule backfill, rule pack sync, policy predicate pass); boot
seeds and backfills whose two-process safety was not verified (§14); the relay shard claim and the
four `socket-owner` jobs. An ingest process runs only the first group (the audit retry drain is
a timer it must keep) and registers the topology authorities the heartbeat path resolves.

## 6. Options

### Option A — an ingest role

One to N stateless processes serve the class-I routes. The WebSocket, sessions, console and timers
stay on the one main API. Detail in §7.

- Needs none of W2a, W2d, W3: one process still owns every socket, and the relay it depends on
  is the path the worker already uses.
- Reaches 10,000 agents **for ingest CPU only**. It leaves one socket owner: 10,000 sockets on one
  event loop, a single point of failure, and a fleet-wide reconnect on every API deploy. It does
  not meet spec goals G5 or G6.

### Option B — W2–W5 as specified

N full API processes. Still needed, in the spec's order: W2a → W2b remainder → W2c → W2d → W3 →
W4 → W5a → W5c, with W5b small and W5d at the point §11 finds. State and sizes in §5.2; the sum
is XL. Reaches 10,000 on every goal. Its first capacity gain arrives only after W2 and W3 land,
because a second socket owner must not take traffic before them (spec §9, decision 2).

### Option C — A as the first step of B

The ingest role is B's stateless HTTP tier, built first. The spec already says "agent HTTP goes to
any instance" (§5); C delivers that half before the socket half. Nothing in A is thrown away by B:
the role, the proxy allowlist, per-role pools, the connection budget and per-process metrics are
all W5a work. B then adds socket owners beside the ingest tier instead of N copies of everything,
which keeps socket owners few (2–3) and makes W3's slot routing a small fixed set.

### Judged against 10,000 agents

| | A | B | C |
|---|---|---|---|
| Ingest CPU for 10,000 | Yes, N processes | Yes | Yes |
| Socket-owner CPU for 10,000 | Only if one process holds 10,000 sockets under one core; unmeasured | Yes | Yes, after the B waves |
| No single point of failure (G5), paced deploys (G6) | No | Yes | Yes, after the B waves |
| First capacity gain arrives after | 1 wave (M) | W2a–W2d + W3 (XL) | 1 wave (M) |
| Verdict | Stopgap | Reaches the target, late | **Reaches the target; recommended** |

## 7. Proposed design and order

### 7.1 Process model

A fourth role value, `BREEZE_ROLE=ingest`, with its own entry point `apps/api/src/ingest.ts`
(`dist/ingest.cjs`, a new entry in `apps/api/tsup.config.ts`), modelled on the worker (D1):

- Mounts only the class-I allowlist under `/api/v1/agents`, plus `/health`, `/health/ready` and
  `/metrics`. `routes/agents/index.ts` is split into an ingest router and a control router; the
  `api` and `all` roles mount both, so **the unsplit default is unchanged and the `api` role stays
  a superset**.
- Never migrates; waits for schema parity as the worker does. Runs no boot seeds, backfills,
  relay shard claim, registry workers or timers beyond the per-process monitors.
- Registers the event subscribers and device event handlers, and starts the cluster cache
  subscriber, before it reports ready.
- Runs the full global middleware chain for the routes it serves (request id, admission, security
  headers, global rate limit, body limit) from one shared builder, so the chain cannot drift from
  `index.ts`.
- A closure contract test, `ingestEntrypointClosure.contract.test.ts`, on the pattern of the
  worker's: the entry reaches no socket-local function of `routes/agentWs.ts`, no WebSocket
  route, no console route. The same test pins the allowlist against the proxy configuration (§7.2).
- Role checks become positive. Today the relay and the boot sequence ask `breezeRole() !==
  'worker'` (`services/agentCommandRelay.ts:580,671`, `index.ts:2152`), which would treat an
  ingest process as a socket owner. One predicate, `canOwnAgentSockets()`, replaces them;
  socket-local calls throw where it is false.
- Mounts the binaries volume read-only (§5.3, condition 1).
- Stateless and never addressed, so it needs no slot: `--scale ingest=N` works from the first
  release. This is the property that keeps the design valid from 2,000 to 10,000.

### 7.2 Proxy routing

One new matcher in `docker/Caddyfile.prod`, placed before the general API handle:

```
@agentIngest path_regexp ^/api/v1/agents/[0-9a-fA-F]{64}/(heartbeat|commands|commands/[^/]+/result|hardware|software|…)$
handle @agentIngest {
  import agent_assertion_headers          # the same normalization the API handle applies
  reverse_proxy {$INGEST_UPSTREAMS:api:3001} {
    lb_policy least_conn
    health_uri /health/ready
  }
}
```

- An explicit allowlist, not a prefix: a path the ingest role does not serve never reaches it.
  The allowlist has one source (a manifest exported by the ingest router); a test fails when the
  Caddyfile and the manifest differ.
- With the profile off, `INGEST_UPSTREAMS` defaults to `api:3001` and behaviour is today's.
- The client-certificate assertion headers are normalized by one shared snippet used by both
  handles, so the two paths cannot diverge.
- WebSocket upgrades are unaffected: they are on `/api/v1/agent-ws/…` and stay on `api:3001`.

### 7.3 What a self-hoster changes

One profile, mirroring `worker-split`: `docker compose --profile ingest-split up -d`, and
`INGEST_UPSTREAMS=ingest:3001` in `.env`. The `ingest` service reuses the API image and the shared
environment anchor, publishes no port, mounts only the binaries volume (read-only), and overrides
only the command, the role and `DB_POOL_MAX`. The shipped Postgres service gains an explicit `max_connections` (D5). Deploy
tooling must add `ingest` to the version-parity list.

### 7.4 Pools, admission, lanes

- **Pool size per role.** `DB_POOL_MAX` stays the API and worker default (30). The ingest service
  sets 12 by default (§4). Each process logs its role and pool at boot; a live-instance registry
  in Redis (`instance:{id}` → role, pool size, started-at; the registry W2a already needs,
  extended to every role) lets each process check the budget rule at boot and warn when the sum
  across live processes exceeds 80 % of `max_connections`.
- **Admission control** stays per process. An ingest process sheds on its own event-loop lag and
  pool wait; heartbeats and command traffic are never shed, as today. The main API's controller
  then reflects console and socket load only, which is the isolation a self-hoster in E1 lacks.
  The WebSocket upgrade bucket exists only on socket owners.
- **Pool lanes (#8840).** In an ingest process every request is agent lane, so the interactive
  reserve defaults to 0 for the role. Tenant fair share applies within each process; across N
  processes a tenant's ceiling is N × the per-process ceiling. That is acceptable because lanes
  protect a process's permits; Postgres is protected by the connection budget.

### 7.5 Metrics and health

Each ingest process has its own registry and `/metrics`, with the same access rule as the worker's.
Every series gains `role` and `instance` labels (the spec's `slot` label arrives with W3a for
socket owners). `/health/ready` is true only after schema parity, Redis, the cluster cache
subscriber and subscriber registration. New series required with the role: relay outcomes and
queue age (the missing part of W2b), since the ingest role makes the relay a hot dependency.

### 7.6 Failure modes

| Failure | Effect | Handling |
|---|---|---|
| Ingest down, API up | Agent HTTP fails; sockets, console and remote sessions keep working. Agents retry with backoff and honour `Retry-After` | D2: `503` + jittered `Retry-After` at the proxy for standard and bulk routes; the protected class (`services/admission/agentRouteClasses.ts`: heartbeat, commands, results, event logs) falls back to the main API, bounded by its own admission and pool lanes. The agent's watchdog restarts it after 3 minutes without a heartbeat `200`, so heartbeats must not be refused for long |
| API up, one of N ingest down | The proxy's health check removes it; the others absorb the load | Size N for N+1 |
| API down, ingest up | Heartbeats, inventory and command results keep landing; commands are claimed over HTTP on the next heartbeat. Sockets reconnect when the API returns; console is down | Presence follows the socket, so devices may show offline while still reporting. State this in the docs |
| Ingest on an older schema or image than the API | Ingest waits for parity at boot | Version-parity assertion covers `ingest` |
| Redis down | Rate limits refuse, as today, in every process | No change |

### 7.7 Order

1. **Finish the in-flight database work** (§3): pool lanes PR-A and PR-B, the request-long
   transaction PRs (#13958), retention pacing (#14166). They fix what E1 shows is broken now, and
   the ingest role touches the same files (`middleware/agentAuth.ts`, `routes/agents/*`).
2. **Measure** (§11): the 2,000-agent single-host profile, the two-process prototype, then the
   10,000 profile. The decision rule picks what follows. **W2a starts alongside** (advisor's
   amendment, accepted): every path to 10,000 needs it, it is inert with one socket owner, and it
   is the wave with the longest soak.
3. **Ingest role** (this amendment; one wave, M), if the rule selects it. Prerequisites: bulkheads
   PR-E, the positive role predicate, relay metrics.
4. **Redis commands on agent auth** (E4), if P2 shows the marginal cost requires it.
5. **Socket-owner scale-out**: W2b remainder → W2c → W2d → W3 → W4 → W5a remainder → W5c.
6. **Postgres on its own host** (W5d) and the pooler decision (D6), at the point the 10,000
   profile finds.

Time-series partitioning (#14168) is independent of all of it and lowers the Postgres floor for
every option; it should not wait for this.

**Against 1.0.** Steps 1 and 2 are before 1.0: step 1 is already scheduled, and step 2 also
produces the sizing table #13655 needs. Steps 3–6 stay after 1.0, as #13656 says, unless the
decision rule fires on the 2,000 profile (D4).

### 7.8 Rules for every wave, so the design is not redone between 2,000 and 10,000

1. No wave may assume a count of one for any role except where a single owner is the wave's
   stated subject. A role is scalable by replica or by slot from its first release.
2. Every agent send goes through the relay facade. The ingest closure test and (W2c) the
   repo-wide import test enforce it.
3. New per-process state on a class-I route is classified in the contract test in the same PR.
4. Limits that must be global are in Redis and refuse when Redis is unavailable. No wave adds a
   per-process fallback to a limit.
5. Each wave states its cost in the three per-agent KPIs (API CPU-ms, database transactions,
   Redis commands per agent-minute) and holds the nightly gate.
6. Each wave states its connection cost and keeps the budget rule true for the 10,000 topology
   in §4, not only for the topology it ships.
7. Routing rules at the proxy are generated from, or tested against, one manifest in the API.
8. Each wave is inert with the profile off: the `all` container keeps working unchanged.

## 8. Tenancy, security and data model impact

No table, column or migration. Invariants that must hold in any split:

1. **Agent authentication is the same code path in every role.** The ingest role mounts
   `agentAuthMiddleware` unchanged. The device credential lookup stays a Postgres read on every
   request, so a credential change is effective in all processes at once. No role may add a
   positive credential cache without cluster invalidation.
2. **Database context rules are unchanged** (`docs/agents/tenancy-rls.md`). Every role connects as
   the unprivileged application role and verifies that at boot. Request code uses
   `withDbAccessContext`; background code uses `withSystemDbAccessContext`; no bare pool on a
   request path. The self-managed and request-long action sets in `agentAuth.ts` are shared, not
   copied.
3. **Rate limits stay global.** Per-source, per-agent and per-organization buckets, enrollment
   limits and ingest quotas are Redis-backed and refuse when Redis is unavailable, in every role.
4. **Trusted-proxy handling is identical in every role.** An ingest process accepts forwarded
   client addresses only from the pinned proxy address, is reachable only on the internal Compose
   network, and publishes no port. Client-certificate assertion headers reach it only through the
   shared normalization (§7.2).
5. **The proxy allowlist adds reachability, never authority.** Every route runs its full
   middleware chain in whichever role serves it.
6. **Shared secrets and keys.** Every role has the same encryption keyring and key id (the relay
   envelope is bound to the target instance and command), and a key rotation keeps the previous
   key readable across a rolling deploy.
7. **Tenant context is never inherited across a process boundary.** Relay payloads stay sealed;
   cache invalidations carry ids only; the receiver reloads under its own context.
8. **Shedding and lane decisions never read tenant data outside the request's own context.**
9. **Metrics endpoints keep one access rule across roles.**

## 9. Out of scope

Node `cluster` (rejected in the spec, D1); frame forwarding between instances (spec D2); Redis
Sentinel or Cluster (spec D4); multi-region; Kubernetes; moving the extension-gateway agent
mounts, `/helper` or enrollment to the ingest role; changing the `ha_scale_out` maturity key;
writing the W2–W5 implementation plan (the next document, after the decisions below).

## 10. Open decisions

| # | Decision | Options and trade-offs | Recommendation |
|---|---|---|---|
| D1 | How the ingest role is packaged | (a) New entry point `dist/ingest.cjs` with a closure contract test: smaller process, enforced boundary, one more entry to keep in step. (b) A role value inside `index.ts` that skips mounts: less code, but the boundary is a set of `if`s and the whole module graph loads | (a) |
| D2 | When no ingest upstream is healthy | (a) `503` + jittered `Retry-After` for everything: protects sockets and console, but the agent watchdog restarts agents after 3 minutes without a heartbeat. (b) Spill everything to the main API: the main API takes the load the split removed. (c) `503` for standard and bulk; protected class falls back to the main API, bounded. (d) Advisor's alternative: keep the protected class on the main API at first and move only standard and bulk routes; safest, but heartbeats are likely the largest share of ingest CPU, so the gain is smaller | (c). Never unrestricted spill-over (advisor agrees) |
| D3 | A, B or C | §6. **Advisor disagrees:** choose B and skip A as a planned milestone; keep A only as a contingency if the 2,000 profile shows an urgent CPU gap B cannot close in time. Reason: A adds a permanent operational boundary and leaves the hardest parts of B untouched, and the field data does not establish the need. Author's position: the ingest tier is part of B's end state (the spec's "agent HTTP goes to any instance"), it keeps socket owners few, and it is the only capacity step that is one wave away. Both agree that W2a starts now and that the ingest role is built only if the rule in §11 fires | C, built only on the §11 rule. The practical difference from the advisor's B is whether the ingest role stays in the end-state topology |
| D4 | Build the ingest role before or after 1.0 | Before: capacity for large self-hosters sooner; competes with 1.0 scope. After: as #13656 states | After 1.0, unless the 2,000 profile meets the "A" rule in §11; measurement itself before 1.0 |
| D5 | Shipped `max_connections` | Leave at 100 and document; or set 200 in the shipped Compose Postgres service | Set 200 with the `ingest-split` profile; document the budget rule |
| D6 | Transaction pooler in front of Postgres | Smaller pools only; raise `max_connections`; or a pooler (needs prepared-statement support for `DB_AUTO_PREPARE`, and direct connections for advisory-lock users) | **Advisor disagrees:** keep the approved timing (a pooler at 5,000 agents, spec D5), validate prepared statements, keep session-scoped migration locks on direct connections, and enforce the aggregate budget at deploy time including rolling overlap. Author: smaller per-role pools now; decide the pooler from P2, defaulting to the approved timing if P2 has not run by then |
| D7 | Target count of socket owners at 10,000 | 2 (N+1 at 5,000 each) or 3 | 2, revisited when the 10,000 profile gives the socket-owner cost |
| D8 | `ha_scale_out` maturity while only the ingest role exists | Keep `beta` for workers and ingest; or split the key | Keep one key; the docs name what is supported |

Advisor quorum: see §12.

## 11. Measurement plan and decision rule

Neither profile exists. The nightly gate is 200 agents on a 4-vCPU runner with a development-mode
stack in role `all`; the storm suite is 400. Nothing has been measured on production images, with
the worker active, above 400 agents.

**Profile P1: 2,000 agents, single host, worker active.**

- Stack: production images, `BREEZE_API_ROLE=api` plus one worker, Postgres and Redis on the same
  8-vCPU host, `DB_AUTO_PREPARE` on and off, admission in `enforce`.
- Data: a database seeded to the size of a fleet that has run for the retention period, so
  retention, rollups and compliance jobs do real work during the window.
- Load: the simulator at current cadences from a second machine, plus patch scans, a command
  rate, and a scripted console session (login, device list, a device page) once a minute.
- Record: API CPU and event-loop utilization and lag; API CPU by route family (ingest HTTP,
  WebSocket, console, timers), from a CPU profile; pool in-use, wait and `idle in transaction`
  count and age; Postgres CPU, wait events and transactions per second; Redis CPU and commands
  per agent-minute; console p95; the three gated KPIs.

**Prototype P1b: the gain from a second process, with no new code.** In the lab only, start a
second `api`-role container and point the proxy's ingest allowlist at it. It never receives a
socket, so the relay carries its sends. Repeat P1 with the **sum of database permits held
constant** (for example 15 + 15 against 30), so the result shows the effect of a second event loop
and not of a larger pool. The prototype also runs boot work, a relay consumer and socket-owner
jobs that a real ingest process would not; read its CPU as an upper bound.

Run P1 at 500, 1,000 and 2,000 agents, so fixed overhead can be separated from marginal cost per
agent. Every projection to 10,000 uses the marginal figure.

**Profile P2: simulated 10,000 agents.** The lab needs: a load generator separate from the
stack (20,000 sockets; raised descriptor limits), a stack host of at least 16 vCPU and 32 GB or a
stack host plus a database host, the enrollment rate override the simulator already documents, a
seeded 10,000-device database, and N lab-only ingest prototypes as in P1b. Record the same
series, per process, plus the socket owner's CPU at 10,000 sockets and Redis CPU.

**Decision rule.**

| Observation at P1 | Choice |
|---|---|
| Postgres CPU ≥ 70 % of its cores, or sustained WAL or I/O waits, or pool wait while API event-loop utilization < 0.5 | **Neither.** Postgres is the limit; a second process would add load to it. Continue query cost, #14168, and consider the database host split |
| API event-loop utilization ≥ 0.7 or lag p99 ≥ 100 ms, Postgres below the line above, ingest HTTP ≥ 50 % of API CPU, and P1b lowers heartbeat p95 and console p95 without raising Postgres waits | **A now** (as step 3 of C) |
| Socket owner's marginal cost (WebSocket + per-agent timers), projected to 10,000, ≥ 0.5 core. That is only 0.1 core of fleet-proportional work at 2,000 | **B is on the critical path for capacity, not only availability.** W2b–W3 follow W2a without waiting for the ingest role |
| None of the above | **Neither yet.** One API process has headroom at 2,000; re-run at the next fleet size |

P2 then fixes the numbers in §4: ingest process count, socket-owner count (D7), whether Redis is
under 0.5 core, and where Postgres leaves the host (D6, W5d).

**Expected gain at the 2,200-device profile [I].** If ingest HTTP is 70–85 % of API CPU (to be
measured in P1), the main API falls from 0.8 to about 0.12–0.24 core and one ingest process runs
at 0.56–0.68. Headroom before any process is at a core rises from about 1.25× to about 1.5× with
one ingest process and about 3× with two. Postgres then decides: at 3× the fleet, E1 scales to
about 4 Postgres cores on an 8-vCPU host that also runs everything else, and WAL waits are
already present, so the realistic gain on that host is between 1.5× and 2.5×. Option B gives the
same ingest gain, later, plus availability. If the "Neither" row is what P1 shows, both give
nothing.

## 12. Advisor quorum

Author's position formed first; then an independent read-only review (Codex `gpt-6.3-astra`,
reasoning effort `xhigh`) of a brief carrying the route classification, options, evidence, the
10,000-agent arithmetic and the recommendation.

- **Agreed:** the reading of the field data (§3); a separate entry point with a mechanical closure
  test (D1); `503` + jittered `Retry-After` as the default and no unrestricted spill-over (D2);
  the in-flight database work first; A needs none of W2d.
- **Advisor's corrections, verified in code and folded in:** the relay refuses inside a held
  database context (§5.3); heartbeat reads the binaries volume (§5.3, §7.1); negative role checks
  (§7.1); the audit retry timer and topology authorities (§5.3); `rebind-confirm` stays on the
  main API; server-side WebSocket pings (§4); the Redis figure is the weakest extrapolation (§4);
  the socket-owner threshold was five times too loose (§11); hold permits constant in the
  prototype (§11); W2a starts now (§7.7); W2d's durable fallback is incomplete (§5.2).
- **Disagreements, left open:** D3 (C versus B with A as contingency only) and D6 (pooler timing).

## 13. Test and rollout notes

- The ingest role ships off (profile not enabled). Rollback is removing the profile and the
  `INGEST_UPSTREAMS` line.
- Tests the wave needs: the closure contract test; the proxy-allowlist manifest test; an
  integration test with **two real processes** (API and ingest) behind the proxy, covering a
  heartbeat on ingest whose follow-up command reaches a socket on the API through the relay; the
  hot-path budget suite run against the ingest entry; the two-process storm scenarios (ingest
  kill, API kill) in the simulator.
- Full rigor: the wave touches agent authentication mounting, the DB context sets and proxy
  routing.
- Docs: a topology page that names the supported shapes (one container; API + worker; API +
  worker + ingest), the budget rule, and the sizing table from P1 (#13655).

## 14. What was not checked

- Handler bodies of token rotation, rebind, attestation, assist credentials, PAM and elevation
  routes were searched for socket and in-process state but not read in full. They are left out of
  the first allowlist for that reason.
- The extension-gateway agent mounts, the workspace extension's agent routes, `/helper` and
  `/agent-versions` were not read.
- Where each event subscriber's side effects run (all are registered in-process; which of them
  assume the API role was not traced).
- Two-process safety of the API's boot seeds and backfills, and of the wedged-backend reclaimer
  across processes that share a database role. The ingest role runs none of the former; the
  latter already runs in the worker.
- The per-tick locking of the nine topology interval loops.
- The fraction of API CPU spent on ingest HTTP versus WebSocket versus console. Every gain figure
  in §11 depends on it and it has not been measured.
- How many of the 2,200 devices in E1 were online in the busy window.
- Proxy behaviour for `least_conn` with Docker DNS across scaled replicas, and whether active
  health checks need explicit upstream names.
- No Docker stack, test or lab run was started for this document.
