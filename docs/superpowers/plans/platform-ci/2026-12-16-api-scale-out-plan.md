---
tracking_issue: LanternOps/breeze#13656
status: draft, awaiting owner review (Gate B)
date: 2026-12-16
---

# API scale-out (W2–W5): several full API containers — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended)
> or superpowers:executing-plans to implement one wave of this plan task by task. Read both specs, the
> global sections of this plan, and then your wave. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Two or more full API containers (`api-1..N`) behind the proxy are a tested, documented
configuration, and the path to 10,000 agents (9–16 API processes, spec amendment §4) has every
correctness wave built and every capacity claim measured. The single `all` container keeps working
unchanged.

**Architecture:** Option B of the amendment: every API instance serves agent HTTP and console traffic
and owns a share of agent sockets. The presence lease is the routing table and becomes strictly fenced
(W2a). Every agent send goes through one routing module and a per-instance relay queue (W2b, W2c).
Results and other waiters resolve across processes (W2d). Remote sessions run on the agent's owner,
addressed by a stable slot (W3). Remaining per-process state is classified by a contract test and
either moved to shared storage, routed to its owner, or accepted with a stated bound (W4). Compose,
the proxy, the connection budget and rolling deploys come last (W5).

**Tech stack:** Hono/TypeScript API, postgres.js + Drizzle under forced RLS, BullMQ + Redis, Caddy,
Docker Compose, Go agent (no agent change in this plan), Vitest (unit, contract, integration), the Go
agent simulator for lab runs.

**Specs:**

- `docs/superpowers/specs/platform-ci/2026-10-07-horizontal-api-scaling-design.md` ("the spec",
  approved 2026-10-07). Wave names W2a–W5d come from its §6.
- `docs/superpowers/specs/platform-ci/2026-12-15-api-scale-out-ingest-role-amendment-spec.md` ("the
  amendment", approved 2026-12-16: direction B, W2a first, ingest role contingency only, pooler at
  5,000 agents). § numbers prefixed "A" refer to it.

**Written against:** `origin/main` at `3b1f6302d0` (2026-12-16), which includes #14170 (pool lanes)
and #14208 (short DB contexts on four agent routes). Re-check every `path:line` before editing; lines
drift. Paths are relative to `apps/api/src/` unless they start with another top-level directory.

**Evidence labels.** **verified**: the plan author re-read the lines at that revision. **reported**: a
read-only exploration pass cited `path:line` and the author did not re-read it. **inferred**: a
conclusion from verified facts, reasoning shown. **not checked**: an assumption the wave must confirm
first.

**Read before any wave:** `CLAUDE.md`, `docs/agents/testing.md`, `docs/agents/tenancy-rls.md` (DB
context rules), `docs/agents/local-stacks.md`, both specs. Waves that touch compose or the proxy:
`docs/operations/health-probes.md`, `apps/docs/src/content/docs/deploy/worker-split.mdx`.

## Relation to existing plans and issues

No plan defines W2–W5 waves today. The W0+W1 plan
(`2026-10-07-scaling-program-w0-w1.md`, feature #8139, closed) says W2–W5 are registered "once W0 has
a committed baseline"; that baseline exists (`load-tests/perf/baselines/nightly-200.json`). #13656 is a
roadmap item, not a registered feature, so **no wave sub-issue exists yet**. This plan is new; it does
not amend an earlier plan's waves. Relative to the spec's §6 wave table it:

- **keeps** W2a, W2d, W3b, W5b, W5c, W5d as written, with corrected evidence;
- **amends** W2b (only the remainder is left), W2c (scope and the contract test), W3a (split in two),
  W4 (split into W4a–W4f with the three dependencies found by review), W5a (split: a test-only
  topology first, the shipped topology last);
- **adds** W5a0 (two real API processes in CI and the perf lab), W5p (pool sizing and the connection
  budget), W5e (the connection pooler, split out of W5d), the lab gates L1–L4 and the docs wave W6;
- **drops** from the spec: the `broadcast` and `getConnectedAgentIds` operations of W2c (no caller
  outside `routes/agentWs.ts`, reported: defined `routes/agentWs.ts:6037, :6054`), and three W4 rows
  that are already done (tenant disconnect, orphaned result expectations, see W4 below).

Existing issues attached to waves (numbers kept): #4136 → W2b, #8641 and #9520 → W5c, #8638 → W4e,
#13655 → W6. #4144 (worker split hardening) stays outside this plan; see "Worker replicas" under
Global Constraints.

## Global Constraints

- **Inert on one process.** Every wave ships with the single `all` container unchanged: same
  defaults, same compose file, same proxy file, no new required variable. With one API process each
  new path is the old path or unreachable (spec §6, A§7.4 rule 7).
- **No tenancy change.** No table, no tenant-scoped column, no RLS policy change, no cascade or export
  registration (A§8). Shared state introduced here lives in Redis, keyed by instance, agent, command or
  session id, never by tenant. If a wave finds it needs a table (W4e may, for integration settings) it
  stops and the plan is amended under `docs/agents/tenancy-rls.md` first.
- **Agent auth and DB context rules are unchanged** (A§8 invariants 1–8). The credential lookup stays a
  Postgres read per request; no positive credential cache without cluster invalidation.
- **Every agent send after commit, through the routing module** (A§7.4 rule 2). `dispatchCommandToAgent`
  refuses to relay while a DB context is held (`services/agentCommandRelay.ts:686-692`, verified by the
  exploration pass and the author); a wave that adds a send uses `runAfterDbContextCommit`,
  `deferDelivery` or `dispatchDeviceCommandWithSystemPrecheck` (`services/dispatchDeviceCommand.ts:146-181`,
  reported).
- **Multi-API topologies run `BREEZE_ROLE=api` on every API container plus at least one `worker`.**
  Under `api` the `global` worker families (topology loops, retention, event dispatch) run only in the
  worker (`services/workerRegistry.ts:2385-2396`, `index.ts:1432`, verified). So N API containers do not
  multiply the timer loops; N `all` containers would. W2a makes a second live `all` process visible
  (metric and log); docs forbid it.
- **Worker replicas** (more than one `worker`) remain Beta and out of scope. The un-locked `global`
  loops (W4 table, "Timers") are their problem, tracked in #4144, not this plan's.
- **No agent change.** Agents already handle the `drain` message (`agent/internal/websocket/drain.go`,
  `client.go:818`, reported) and `Retry-After`. W5c only starts sending it.
- **Redis stays a standalone primary** (spec D4; `services/remoteWsRedisTopology.ts` refuses others).
- **Each wave states its cost** per agent-minute in API CPU, transactions and Redis commands
  (A§7.4 rule 5) in its PR, from the per-route budget suite or a lab run.

## Review Focus

Inputs a happy-path test does not reach. Each has a test in the wave named.

1. **Two sockets for one agent on two processes**, the old one half-open, with pongs and heartbeats
   arriving on both, and a Redis blip in the middle. The lease converges to the newer socket within one
   ping interval and never flaps; the superseded socket closes itself. (W2a)
2. **A dispatch that races an owner move**: the lease names A, A's socket closes, the agent reconnects
   to B before the relay job is consumed. Pre-send `owner_mismatch` is retried to B once; an
   `indeterminate` send is never replayed; no command is sent twice. (W2b)
3. **A waiter on A for a result that arrives on B**, including cancellation by prefix from C and a
   result that arrives after the waiter timed out. (W2d)
4. **A viewer ticket minted while the agent is on A, used after the agent moved to B**; a ticket used on
   the wrong slot; a ticket minted by an old-version process during a rolling deploy. Each is refused
   and the viewer re-mints. (W3a)
5. **Two processes reporting changed fields for one device in the same tick**, with the job delayed,
   active, and completed. Both field sets reach a group evaluation. (W4b)
6. **A rolling replacement at 2,000 agents** with the connection budget at its limit: the overlap
   process connects, nothing is refused, and no process exceeds 2× its steady accept rate. (W5p, W5c, L2)

---

## Waves

Plan keys follow the spec's names. "New" means not in the spec's §6 table. No wave has a sub-issue
yet; they are registered from this table after Gate B.

| Key | Title | vs spec | Issue | Depends on (merged) | Model | Lab gate |
|---|---|---|---|---|---|---|
| L1 | Profile P1: one host, worker active, 500 / 1,000 / 2,000 agents, plus a socket-only run | new (A§10 P1) | — | — | operator | **is** the gate: names the limit, decides the contingency |
| W2a | Lease fencing and the live-instance registry | kept | to register | — | Opus | none to merge; L2 |
| W5a0 | Two real API processes: CI job and perf-lab topology (test only, not shipped) | new | to register | — | Sonnet; Opus review of the proxy file | none |
| W4a | Per-process state contract test (every module-level mutable binding classified) | amended (spec W4 last row) | to register | — | Sonnet (inventory), Opus (classification review) | none |
| W5p | Per-service pool size, configurable `max_connections`, connection budget check, minimum reserve | new (A§7.2 "Pools") | to register | — | Sonnet; Opus for the reserve rule | L2 measures peak permits per lane |
| W2b | Relay remainder: pre-send retry, relay metrics and alerts | amended (most of W2b is built) | to register; #4136 | W2a | Opus | L2 |
| W2c | One routing module; contract test over all of `apps/api/src`; migrate direct callers | amended | to register | W2a | Opus (module, disconnect and auth callers); Codex medium (mechanical callers) | none |
| W2d | Waiters across processes (command results, cancel by prefix, other waiter maps) | kept, widened | to register | W2c | Opus | L2 |
| W4b | Group re-evaluation: atomic merge across processes | new (review finding 1) | to register | — | Opus | none |
| W4c | Per-host shared storage for screenshots, chunked uploads and AI transcripts | new | to register | Gate B Q1 | Sonnet; Opus review | none |
| W4d | AI session control, attach and client AI tool callbacks across processes | amended (spec W4 AI row) | to register | W2d, Gate B Q2 | Opus | none |
| W4e | Remaining per-process stores: OAuth provider models, event WS tickets, integration settings, per-process caps, cluster cache start retry | amended | to register; #8638 | W4a, Gate B Q3 | Opus (OAuth, tickets); Sonnet (caps, docs) | none |
| W4f | Boot seeds and per-API duties safe with N concurrent boots | new (A§5.3 "Background duties") | to register | W4a | Sonnet; Opus review | none |
| W3a1 | Slot identity and generation-bound viewer tickets | amended (spec W3a, API half) | to register | W2a | Opus | none |
| W3a2 | Proxy slot routes and clients that follow the minted URL | amended (spec W3a, routing half) | to register | W3a1, W5a0 | Opus | L2 |
| W3b | Move-aware teardown of remote sessions | kept | to register | W3a2 | Opus | L2 |
| L2 | Two and three real API processes in the perf lab at 1,000 and 2,000 agents: steady state, kill one, rolling replacement | new | — | W2a–W2d, W3a2, W4a–W4f, W5a0, W5p | operator | **gate** for any live second API process |
| W5a | Shipped multi-API topology: compose override `api-1..N`, proxy upstreams, active health checks | amended (spec W5a, shipped half) | to register | L2 | Sonnet; Opus review | L2 passed |
| W5b | Trusted-proxy list generated from compose and checked at boot | kept | to register | W5a | Sonnet; Opus review | none |
| W5c | Server-paced drain and rolling deploy | kept | to register; #8641, #9520 | W5a | Opus | L2 rerun with drain |
| W6 | Docs: topology page, budget rule, sizing table | new | #13655 (sizing) + to register | W5a, L2 | Sonnet | uses L1/L2 numbers |
| L3 | Pooler validation at 5,000 agents | new (A D6) | — | W5e code | operator | **gate** for M2 claims |
| W5e | Connection pooler in transaction mode | split from spec W5d | to register | W5p; before 5,000 agents | Opus | L3 |
| W5d | Multi-host: Postgres on its own host, API on two hosts | kept | to register | W5e | Opus | L4 |
| L4 | Profile P2: 10,000 simulated agents | new (A§10 P2) | — | W5d | operator | **gate** for M3 claims; decides D7 |
| C1 | Contingency: `BREEZE_ROLE=ingest` for standard and bulk agent routes | contingency (A§7.3) | **not registered unless the L1 rule fires** | W4b, L1 + L1b | Opus | L1b |

Branches: one per wave, `feature/13656-api-scale-out/wave-<sub-issue#>` once registered. PR body:
`Closes #<sub-issue#>`.

### Sequencing and gates

1. **Now, in parallel:** L1 (operator), W2a, W5a0, W4a, W5p, W4b. They are file-disjoint (see each
   wave's file list) and all inert on one process.
2. **The in-flight database work finishes alongside** (A§7.1 step 1, owned by other plans):
   #8840 PR-B (tenant fair share) and PR-E (command-result side effects after commit), #14168
   (partitioning). #13958 is done (#14208); #14166 is done. PR-B carries a requirement from this plan
   (see "Pool lanes with N processes").
3. **After L1:** apply the A§10 decision table. Default outcome: no ingest role, B in order. If the rule
   selects the contingency, run L1b and, if it passes, register C1 (Gate B Q8).
4. **After W2a:** W2b, W2c and W3a1 start in parallel (file-disjoint except `routes/agentWs.ts`, see
   "File ownership"). W2d follows W2c. W4d follows W2d.
5. **After W5a0:** W3a2 can merge (its two-process test needs the harness). W3b follows W3a2.
6. **L2 runs when** W2a–W2d, W3a2, W4a–W4f, W5a0 and W5p are merged and deployed to the perf lab. No
   hosted or self-hosted environment runs a second API process before L2 passes (spec §9 item 2,
   tightened: W2d, W4b–W4f are added to the spec's W2a–c, W3a, W4-contract list because each is a
   correctness hole that L2 would otherwise hit).
7. **After L2:** W5a (shipped topology), then W5b and W5c in parallel, then W6.
8. **W5e (pooler)** is built and L3 passes before any environment exceeds 5,000 agents or fails the
   budget rule, whichever is first (A D6, approved timing). W5d and L4 come before 10,000.

### File ownership (shared hot files)

`routes/agentWs.ts` is touched by W2a (lease paths), W2c (export surface), W2d (result resolve), W3a1
(ticket generation read). Merge order W2a → W2c → W2d; W3a1 edits only the lease-generation getter W2a
adds and rebases after W2a. `services/agentCommandRelay.ts`: W2b only (W2c imports from it).
`docker-compose.yml` and `docker/Caddyfile.prod`: W5p (postgres command and `DB_POOL_MAX` per service),
W5a0 (no edit: it adds its own override file), W3a2 (slot handles), W5a (upstream list), W5b (proxy
list). Merge order W5p → W3a2 → W5a → W5b.

### Release ordering

Every wave is inert on one process, so waves ship in whichever release carries them. The order that
matters is enabling, not shipping:

| Step | Requires in a release | Enables |
|---|---|---|
| R-a | W2a, W4a, W4b, W5p (budget check in `warn`) | nothing user-visible; W5p's `max_connections` variable is available |
| R-b | W2b, W2c, W2d, W3a1, W3a2, W3b, W4c–W4f | L2 on a release build |
| R-c | W5a, W5b, W6, after L2 | self-hosters may run `api-1..N` (Beta, `ha_scale_out` stays `beta`); hosted may add a second API |
| R-d | W5c | routine rolling deploys with N > 1 |
| R-e | W5e, then W5d | 5,000 and 10,000 agents |

Until R-d, a deploy of an N-container topology recreates each API container in turn with no drain:
the same reconnect load as a single-container deploy today, spread over N processes. That is
acceptable for R-c and is stated in W6's docs.

### Rollback, whole plan

- **Going back to one API process** is always the first step: stop `api-2..N`, set the upstream list
  to one entry, keep the image. Agents on removed processes reconnect to the survivor through
  admission (A§4 reconnect table). Leases of stopped processes are ignored once their registry key
  expires (W2a) and expire themselves within 90 s (`services/agentPresence.ts:10`, verified). Their
  relay queues are reaped after two sweeps (`services/agentCommandRelayShard.ts:19-23`, reported).
- **Never revert a wave's code while N > 1.** Drop to N = 1, then revert. W2a, W2d, W3a1 change what
  processes accept from each other; a mixed revert can reintroduce lease flapping or refuse tickets.
- **Formats are additive.** The lease value keeps `instanceId` and `connectionToken` and may gain
  fields; old readers ignore them. Ticket versions are new versions, never edits (W3a1). Redis keys
  added here carry TTLs, so a revert leaves nothing that needs cleanup.
- **Lost on scale-in, by design:** in-flight chunked uploads, AI sessions and remote sessions on the
  removed process. Each fails with a clear error and can be restarted.

---

## Pool lanes with N processes, and the connection budget

This section is the sizing rule the task asks for. It becomes executable in W5p.

### What a process holds (verified at `3b1f6302d0`)

- **Request pool:** `postgres(…, { max: DB_POOL_MAX })` (`db/index.ts:62-65`), default 30
  (`db/poolSize.ts:11-19`). Permits equal `DB_POOL_MAX` (`db/index.ts:94-97`). A permit is one
  outermost DB context; bare-pool queries share the same `max` connections without a permit
  (`db/poolAdmission.ts:14-16`). So a process opens at most `DB_POOL_MAX` request connections.
- **Side clients**, each its own small pool: pool-health probe `max: 1` (`db/dbPoolHealthMonitor.ts:246-247`),
  wedged-backend reclaimer `max: 1` (`db/wedgedBackends.ts:448-449`), read-only session recovery
  `max: 1` (`db/readOnlySessionRecovery.ts:245-246`), audit-admin pool `max: 2` only when
  `AUDIT_ADMIN_DATABASE_URL` is set (`db/auditAdminPool.ts:66-67`), the policy predicate pass `max: 1`
  (`db/policyPredicatePass.ts:186-187, :221-222`; skipped on `worker`, reported `:371, :376`).
  **Boot only:** migrations `max: 1` (`db/autoMigrate.ts:782`), app-role check `max: 1`
  (`db/ensureAppRole.ts:37`), built-in extensions `max: 1–2` (`extensions/builtinExtensions.ts:393, :431, :478`).
  Steady side allowance **s = 4** per process (6 with the audit-admin pool); up to 4 more during a boot.
  How many side connections are open at once is **not measured** (A§13); L2 measures it from
  `pg_stat_activity` by `application_name`.
- **Lanes inside the permits** (`db/poolAdmission.ts:29-60, :108-128`): nested reserve N = 1 from 3
  permits; interactive reserve R = `max(2, round(0.2 P))` from 10 permits (1 for 5–9, 0 below 5);
  shared S = P − N − R; pre-auth sign-in slots capped at `max(1, floor(R / 2))`. A `worker` process
  always runs R = 0 (`db/poolAdmission.ts:93-97, :143-150`). `DB_POOL_INTERACTIVE_RESERVE=0` is the kill
  switch: one arrival-ordered queue.

| P (`DB_POOL_MAX`) | N | R | S | Pre-auth cap |
|---:|---:|---:|---:|---:|
| 30 (default) | 1 | 6 | 23 | 3 |
| 20 | 1 | 4 | 15 | 2 |
| 15 | 1 | 3 | 11 | 1 |
| 12 | 1 | 2 | 9 | 1 |
| 9 | 1 | 1 | 7 | 1 |

### How lanes behave with N processes [inferred from the above]

1. **Lanes are per process, by design.** Each process holds its own reserve. A console request that
   lands on a saturated process still finds that process's R; it does not borrow another process's.
   With least-connections balancing, console traffic spreads, so the cluster holds Σ R reserved
   permits, and agent plus background work can hold at most Σ (P − R).
2. **Lanes partition permits, not Postgres.** They guarantee a console request a connection, not
   Postgres CPU or disk. When Postgres itself is the limit, reserved permits do not make console
   statements fast. A§10's limit table decides which case a lab run is in.
3. **Lanes do not protect against backend exhaustion.** If Σ connections reach `max_connections`, the
   next connect is refused for whichever process asks, interactive or not. The budget rule below
   prevents that; nothing in the gate can.
4. **Splitting one pool into several smaller ones shrinks each reserve** (A§7.2). P = 30 → two × 15
   cuts the pre-auth cap from 3 to 1 per process and R from 6 to 3. Every console-serving process
   needs **P ≥ 10** (R ≥ 2), so a login and a page load can both be admitted under agent saturation.
5. **Tenant fair share (#8840 PR-B, not merged) is per process too.** Its ceiling C = `floor(share × S)`
   applies inside one process, so one tenant can hold up to N × C permits cluster-wide. That is the
   intended isolation unit (a process's event loop and pool), and it is stated in W6. **Requirement on
   PR-B from this plan:** fairness must keep working when R = 0 and when S is small (P = 12 → S = 9,
   C = 4 at share 0.5). Today R = 0 collapses the gate to one arrival-ordered queue
   (`db/poolAdmission.ts:93-97`), which would also switch round-robin off if PR-B builds on that queue.
   PR-B needs its own switch (`DB_POOL_AGENT_TENANT_MAX_SHARE`, bulkheads plan D1.4) independent of R.
6. **The worker** has R = 0 and usually P = 30; it counts fully in the budget.
7. **With a transaction-mode pooler (W5e)**, per-process lanes sit upstream of one shared backend
   queue. If the pooler's backend pool is smaller than the demand, its FIFO queue undoes the reserve
   (A§7.2 "Pooler"). W5e's rule: backend pool ≥ Σ R over API processes + the agent and background
   in-use measured at L3 at p99, with `max_connections` above that plus direct connections
   (migrations, the predicate pass and other session-lock holders bypass the pooler).

### The budget rule (W5p makes it a check)

```
Σ_processes (P_i + s_i)  +  overlap  ≤  0.8 × max_connections
overlap = (P + s) of the largest process type replaced first during a rolling deploy (0 when a
          deploy stops a container before starting its replacement, which is compose's default)
s_i     = 4, or 6 with the audit-admin pool
```

Worked examples [inferred; P_api = 15 and P_worker = 30 unless stated; overlap counted from W5c on]:

| Topology | Σ (P + s) | + overlap | `max_connections` needed | Ship |
|---|---:|---:|---:|---|
| One `all` container (default) | 34 | 0 | 43 | 100 (unchanged) |
| Today's split: `api` 30 + `worker` 30 | 68 | 0 | 85 | 100 (unchanged) |
| 2 × `api` + 1 `worker` | 72 | 19 | 114 | 200 |
| 3 × `api` + 1 `worker` | 91 | 19 | 138 | 200 |
| 4 × `api` + 2 `worker` | 144 | 19 | 204 | 250 |
| 16 × `api` (P 12) + 3 `worker` | 358 | 16 | 468 | pooler (W5e) |

The amendment's §4 table differs slightly (it counts a 34-connection overlap); either way the
10,000-agent topology needs the pooler, as approved.

### Sizing rule for `DB_POOL_MAX` per API process (W5p item; L2 confirms)

1. Start at **P_api = 15** for N ≥ 2 (R = 3). Never below 10 on a console-serving process.
2. Raise P only when L2 shows sustained `breeze_db_pool_lane_waiting{lane="agent"}` with Postgres CPU
   and waits low (A§10 "permit contention"), and the budget still holds.
3. Lower P when the budget fails before adding the pooler; never by setting R = 0.
4. Re-derive after every lab profile; the table lives in W6's topology page, not in code.

---

## Per-process state: current inventory and owning wave

Re-checked at `3b1f6302d0`. This is the list the spec, the amendment and both reviews named, plus what
a sweep of module-level mutable bindings found. "Breaks with N" says what goes wrong with more than one
API process.

| State | Where | Breaks with N | Owner |
|---|---|---|---|
| Agent sockets (`activeConnections`) | `routes/agentWs.ts`; `isAgentConnected` reads it (`:6029-6031`, reported) | Local checks say "offline" for agents on another process | W2c (routing), W3 (sessions) |
| Unfenced lease writes | `services/agentPresence.ts:41-51` unconditional `SET`, `:85-93` unfenced delete (verified); self-heal re-writes in `routes/agentWs.ts:3793-3819` on pong and heartbeat (verified) | Two sockets on two processes overwrite each other's lease | W2a |
| Live-instance registry | none; nearest is the relay shard owner key `agent-relay-shard:<instanceId>`, 30 s TTL (`services/agentCommandRelay.ts:117-118`, `services/agentCommandRelayShard.ts:46-48`, reported) | Dispatchers cannot tell a dead owner from a live one beyond the shard key | W2a |
| Relay retry and metrics | no pre-send retry: `owner_mismatch` and `offline` map to `not_delivered` (`services/agentCommandRelay.ts:259-276`, reported); no outcome metrics | A command misses a just-moved agent until the next heartbeat | W2b |
| Direct socket calls | 37 calls in 15 files for the five functions, 41 in 18 with `disconnectAgentCredentialGeneration` (reported; matches A§5.2). Contract test scans `jobs/**` only (`jobs/agentDispatchBoundary.contract.test.ts:34`, reported) | New direct calls can land anywhere | W2c |
| Command-result waiters | `services/agentCommandAwait.ts:43` `pending`, send `:52-82`, cancel by prefix `:118` (reported); callers `routes/devices/sessions.ts:178`, `routes/tunnelHttpCore.ts:331` with synthetic ids (reported) | A request on a non-owner gets "offline"; cancel misses other processes | W2d |
| Asset probe waiters | `services/assetProbe.ts:55` (reported) | Requester waits out its timeout; the DB row is still written | W2d |
| Remote session maps and admission | `routes/terminalWs.ts:662`, `desktopWs.ts:804`, `tunnelWs.ts:687`, `tunnelHttpCore.ts:251` check the local socket (reported, lines unchanged since A§5.2) | Viewer refused when the agent is on another process | W3a |
| Viewer tickets | `RemoteWsTicketRecordV2` not bound to an instance (`services/remoteSessionAuth.ts:49-59`, reported) | A ticket is usable on any process | W3a1 |
| Group re-evaluation coalescing | read-then-write on one BullMQ job (`jobs/deviceGroupJobs.ts:184-214`), serialized only in-process by `afterCommitEnqueueChains` (`:277, :312-340`) (verified); the code notes the heartbeat path already races across processes | Concurrent reports drop one request's changed fields | W4b |
| Patch-hold registry | `registerTypeHold('install_patches', …)` at `services/patchJobFinalizer.ts:158` into `services/commandClaimEligibility.ts:248` (reported). Loaded at boot on every API process: `index.ts:198` → `routes/agentWs.ts:137` → `services/commandResultHandlers.ts:75` (reported) | **Safe for full API instances.** Only an entry point that skips that import chain (C1, or a future one) would claim without the hold | W4a (guard test); C1 if built |
| OneDrive membership cache | `services/onedriveGraph.ts:203`, 30 min positive (`:166`), 5 min negative (`:174`); classified `process-local` in the cache contract (reported, `__tests__/processLocalCaches.contract.test.ts:91`) | Up to N × Graph calls; processes can disagree within the TTL. **Accepted bound** (A§5.3 item 3) | W6 states it |
| AI streaming sessions | `services/streamingSessionManager.ts:929` `sessions` (verified); interrupt, pause, plan approve and abort, attach in `routes/ai.ts` and `routes/aiAttach.ts` (reported) | Control calls on a non-owner answer 404 or 409; attach answers `unavailable` | W4d |
| Client AI tool waiters | `services/clientAiToolBridge.ts:43`, `services/clientSessionTools.ts:191, :193`; resolved by a helper POST (`routes/helper/index.ts:629-634`) (reported) | POST on a non-owner gets 404; the tool call times out | W4d |
| Chunked software uploads | temp file under `tmpdir()/breeze-uploads`; the route documents a single-instance constraint (`routes/softwareUploads.ts:17-25`, verified); fails closed with 409 `upload_instance_mismatch` (reported) | Uploads fail when chunks reach different processes | W4c |
| Screenshots | `SCREENSHOT_DIR` on the container's own disk (`services/screenshotStorage.ts:166`, verified; default under `/tmp`, reported) | Reads on another process miss the file; purge jobs unlink only local files | W4c |
| AI SDK transcripts | under the SDK child's home or `CLAUDE_CONFIG_DIR` on the container (reported, location inferred) | Resume on another process finds no transcript | W4c |
| OAuth provider models kept in memory | `oauth/adapter.ts:53` `inMemory`, used for models without a Postgres branch (`:645-655`, verified) | Diverge per process | W4e |
| Event WS tickets | `routes/eventWs.ts:90` memory store, Redis only when `NODE_ENV=production` (`:92-94`, verified) | A multi-process non-production stack loses tickets | W4e |
| Integration settings maps | `routes/integrations.ts:33-36` (verified), the only store; read by `apps/web/src/lib/orgReadiness.ts` (verified by grep) | Settings diverge per process; already lost on every restart | W4e (Gate B Q3) |
| Per-process caps | `services/toolSources/inFlightCap.ts:27`, `services/tunnelHttpBudget.ts:98-100`, `services/publicDownloadResponses.ts:55`, `routes/mcpServer.ts:3094` (reported) | Limits multiply by N | W4e (classify; Redis only where the limit protects a shared resource) |
| Rate-limit fallbacks | `services/rate-limit.ts` fails closed without Redis (reported); `middleware/rateLimitBudget.ts:39` falls back to per-process counters (reported) | Only with Redis down: limits multiply by N | W4a classifies; W6 states it |
| Boot seeds without a lock | `ensureSystemLibraryScripts` (select then insert), `bootstrapPlatformAdmins`, `seedDefaultAuditBaselines`, the C2C secret backfill, legacy alerting retirement (`index.ts:1945-2385`, reported) | N concurrent boots can race | W4f |
| `socket-owner` sweepers | `aiTranscriptSweeper`, the upload reaper, `deviceBulkPurge`, `removedDevicePurge` (`services/workerRegistry.ts:349, :928, :1004, :1018`, verified) run on every `api` process | Each sees only its own disk today | W4c (shared storage makes them correct; W4f makes concurrent sweeps idempotent) |
| Cluster cache subscriber start | no retry after a failed boot (#8638) | One process serves stale cache until restart | W4e |
| **Already done, dropped from W4** | tenant disconnect fans out through the relay facade (`services/tenantLifecycle.ts:142-190`, reported); orphaned result expectations are in Redis with a memory fallback only when Redis is down (`services/orphanedResultExpectations.ts:11-27`, reported); credential-generation disconnects already publish over Redis besides the local close (verified at all four callers) | — | — |
| **Timers** | topology loops and other `global` workers run only in the worker under `BREEZE_ROLE=api` (verified, Global Constraints) | Multiply only with N `all` processes or worker replicas | out of scope (#4144) |

Counts behind the sweep (reported, grep): 274 empty `new Map/Set/WeakMap/WeakSet` at module level in
186 non-test files; 918 module-level `let` in 475 files; 64 `setInterval` in 54 files. Most are
log-dedupe sets, metric maps and registries built from code. W4a classifies all of them.

---

## Lab gates

Nothing above 400 agents has been measured (A§10). Every gate runs in the perf lab on production
images with admission in `enforce`, `DB_AUTO_PREPARE` on and off, the load generator on a separate
machine, and three repeats at matched load (A§10). Numbers go on #13656 (numbers only; no
environment names).

| Gate | When | Topology | Agents | Measure | Pass / decision |
|---|---|---|---|---|---|
| L1 (P1) | now | one host, `api` + one `worker` | 500, 1,000, 2,000; socket-only run at 2,000 | API CPU-ms per agent-minute (fixed vs marginal), event-loop utilization and lag p99, permits in use per lane, Postgres CPU and waits, `idle in transaction` count, Redis main-thread CPU, **marginal socket-owner CPU-ms per agent-minute** | A§10 limit table and decision table; decides C1 |
| L1b (P1b) | only if L1 says "API CPU is the limit and B cannot land in time" | as L1 + a lab-only second container for standard and bulk routes; total permits constant (15 + 15), then with the reserve pinned | 2,000 | as L1 | restores A§10 acceptance in every repeat → register C1 |
| L2 | after the waves in "Sequencing" step 6 | N = 2 and N = 3 `api` + one `worker`, W5a0 topology, W5p budget enforced | 1,000 and 2,000 | as L1 per process, plus relay outcomes (`sent`, `owner_mismatch`, `offline`, `expired`, `indeterminate`), lease flaps, reconnect curve, side connections open at once, Redis connections per process | A§10 acceptance (heartbeat p95 ≤ 300 ms, ≤ 1 s in failover; console p95 < 1 s; no lost command; no double send; no new refusals); kill one process: survivors re-admit within the A§4 time; rolling replacement: no process above 2× steady accept rate |
| L3 | before 5,000 agents in any environment | N `api` sized by W5p, pooler (W5e) | 5,000 | as L2 plus pooler queue wait, backend count, prepared-statement hit rate, reclaim behaviour behind the pooler (A§13) | A§10 acceptance; console p95 holds with agents saturating; no connection refusal |
| L4 (P2) | before 10,000 | multi-host (W5d), pooler, N per L3 | 10,000, realistic tenant spread and one dominant tenant | as L3 | M3 targets (spec §2 G1–G6); **D7**: fewest socket owners whose survivors carry the fleet after one loss |

L1 also produces the first numbers for #13655 (one-API sizing table).

---

## W2a — Lease fencing and the live-instance registry

**Goal:** a superseded socket never re-takes the lease; dispatchers can tell a dead owner from a live
one. Inert with one process.

**Files:** modify `services/agentPresence.ts` (+ test), `routes/agentWs.ts` (pong and heartbeat
self-heal `:3793-3819`, evict path `:686-690`, initial set `:3537`), `services/agentCommandRelayEvict.ts`
if it calls the unfenced clear (not checked); create `services/instanceRegistry.ts` (+ test); modify
`index.ts` (start and stop the registry beside the shard claim, `:2160`, reported) and
`services/metricsRegistry.ts` (lease and registry metrics); create
`__tests__/integration/agentPresenceFencing.integration.test.ts`.

**State removed:** unconditional re-writes and the unfenced delete (table above).

### Task 1: Fenced re-acquire

- [ ] Red, `services/agentPresence.test.ts` against real Redis in the integration suite
  (`agentPresenceFencing.integration.test.ts`): `a refresh with a stale token returns superseded and
  writes nothing`; `re-acquire succeeds only when the key is absent (SET NX)`; `re-acquire over a lease
  whose instance is not in the registry replaces it with a compare-and-set on the observed value`;
  `clearAgentPresenceUnfenced no longer exists` (an import test).
- [ ] Implement `reacquireAgentPresence(agentId, lease)` returning `acquired | superseded | error`,
  one Lua script: absent → set; present with a dead instance (registry miss) and value unchanged since
  read → set; otherwise → `superseded`. Keep the lease JSON shape; add no required field.
- [ ] Replace the two self-heal calls (`routes/agentWs.ts:3800-3802`, `:3814-3816`): `superseded` closes
  the socket with a new close code and reason `superseded` (add it to the WS close accounting), never
  writes. A Redis error keeps today's behaviour (no close, retry on the next pong).
- [ ] Replace the evict path's unfenced clear (`routes/agentWs.ts:686-690`) with the fenced clear using
  the evicted connection's own token (the evicting process holds that socket locally).
- [ ] Green; commit `fix(api): fence agent presence re-acquire; remove the unfenced clear (#13656 W2a)`.

### Task 2: Live-instance registry

- [ ] Red: `a registered instance is listed with slot, role, version and startedAt`; `an instance
  whose key expired is not live`; `a second live all-role process raises breeze_api_unsupported_topology
  and logs once` (two registry clients in one test).
- [ ] Implement `services/instanceRegistry.ts`. **Decide in the PR** whether it extends the relay
  shard owner key's value or adds a sibling key; either way it uses the same 30 s TTL and 10 s refresh
  (`services/agentCommandRelayShard.ts:46-48`) and never adds a second liveness clock. Slot is
  `null` until W3a1.
- [ ] The relay producer's existing owner-key check (`services/agentCommandRelay.ts:715-721`, reported)
  reads through the registry API.
- [ ] Green; commit `feat(api): live API instance registry (#13656 W2a)`.

### Task 3: Two-instance convergence

- [ ] Red, integration with two module graphs (pattern of
  `__tests__/integration/agentCommandRelayShards.integration.test.ts`): `two overlapping sockets on two
  instances: the lease converges to the newer within one ping interval and never flaps` (100 pong
  rounds, random order, one injected Redis error).
- [ ] When W5a0 lands, the same scenario runs against two real processes (W5a0 Task 3).

**Tests:** above. **Migrations:** none. **Tenancy:** none.

**Rollout / rollback:** inert with one process (the self-heal path only fires after an evict race).
Revert only at N = 1.

### Execution split and parallelism (W2a)

Task 1 then Task 3; Task 2 in parallel with Task 1 (different files except `index.ts`, which only
Task 2 edits). **Opus** for all three (concurrency, agent auth adjacency).

## W5a0 — Two real API processes in CI and the perf lab (test only)

**Goal:** a reproducible two-process topology that waves W2a, W2b, W2d, W3a2, W3b and L2 test against.
Not shipped to operators.

**Files:** create `docker/docker-compose.multi-api.test.yml` (override: `api-1`, `api-2` from a YAML
anchor, `BREEZE_ROLE=api`, `BREEZE_INSTANCE_SLOT` once W3a1 exists, one `worker`, Postgres
`max_connections` per W5p), `docker/Caddyfile.multi-api.test` (two upstreams, `least_conn`, active
health checks on `/ready`), `apps/api/src/__tests__/multiApi/` (a small Vitest suite that drives the
stack over HTTP and WS with the simulator's enrollment helpers), a CI workflow job `multi-api` and
`docs/agents/testing.md` (one row). Reuse `pnpm test-stack` conventions where they fit (not checked).

### Task 1: Topology

- [ ] Red: `scripts/` check that the override parses with `docker compose config` and names two API
  services with distinct `container_name`s (a unit test over the rendered config, pattern of
  `scripts/check-guided-setup-compose-rewrites.sh`).
- [ ] Implement the override and proxy file. **Verify in the lab** that Caddy's parse-time
  `{$VAR}` substitution splits a space-separated upstream list into several upstreams (not checked);
  if not, the file lists `api-1:3001 api-2:3001` literally.

### Task 2: Smoke suite

- [ ] Red: `an agent enrolled through api-1 reaches api-2 for HTTP`; `a command dispatched from the
  process that does not own the socket is sent once` (fails before W2c for remote sessions only);
  `killing api-2 moves its agents to api-1 within the admission window`.

### Task 3: Wave hooks

- [ ] Each later wave adds its two-process case here: W2a convergence, W2b retry, W2d cross-process
  waiter, W3a2 viewer on the non-owner entry, W3b forced move.

**CI:** non-blocking on PRs, path-filtered to `services/agentPresence.ts`, `services/agentCommand*`,
`routes/*Ws.ts`, `services/instanceRegistry.ts`, `docker/*multi-api*`; nightly on `main`; blocking in the
merge queue once stable for two weeks (Gate B Q6).

### Execution split and parallelism (W5a0)

Tasks 1 → 2 → 3. **Sonnet**; **Opus** reviews the proxy file (trusted-proxy and client-certificate
header handling must match `docker/Caddyfile.prod`).

## W4a — Per-process state contract test

**Goal:** every module-level mutable binding in `apps/api/src` and `ee/*/src` is classified, and a new
one cannot land unclassified (A§7.4 rule 3).

**Files:** create `__tests__/processLocalState.contract.test.ts` and its classified map
`__tests__/processLocalState.registry.ts`; keep `__tests__/processLocalCaches.contract.test.ts` (it
already covers named caches: classes `cluster`, `redis-coherent`, `process-local`, `not-a-cache`, about
101 entries, reported) and make the new test skip what it covers.

### Task 1: Scanner and classes

- [ ] Red: `an unclassified module-level new Map() fails`; `a module-level let holding mutable state
  fails`; `a module-level setInterval fails`; `a stale registry key fails`; `a class field on an
  exported singleton (streamingSessionManager) is covered by an explicit entry`.
- [ ] Classes: `constant` (built once from code), `per-process-ok` (metrics, log dedupe, bounded
  memos; reason required), `cluster-shared` (Redis or Postgres is the store; the binding is a cache or
  fallback), `owner-routed` (correct only on the owner; names the routing wave), `cluster-unsafe`
  (names an issue or wave). Acceptance from spec W4: `cluster-unsafe` empty or every entry links an
  issue.
- [ ] A guard test: `the API entry closure registers the install_patches type hold at boot` (cold
  import of `index.ts`'s closure, no result handled first), so the patch-hold dependency stays true.

### Task 2: Inventory

- [ ] Classify the 274 + 918 + 64 bindings (reported counts). Mechanical; group by directory.

**Runs in:** Test API (contract test). **Migrations:** none.

### Execution split and parallelism (W4a)

Task 1 (**Opus**: scanner rules decide what counts), then Task 2 split by directory across
**Codex medium** or **Sonnet** agents, with one **Opus** pass over every `per-process-ok` and
`cluster-shared` entry.

## W5p — Pool size per service, `max_connections`, connection budget, minimum reserve

**Goal:** the sizing rule above becomes configuration and a check.

**Files:** modify `docker-compose.yml` and `deploy/docker-compose.prod.yml` (Postgres command gains
`-c max_connections=${POSTGRES_MAX_CONNECTIONS:-100}`; `DB_POOL_MAX` stays in the shared anchor at
`docker-compose.yml:940` and each service may override it), `deploy/.env.example` and
`apps/docs/src/content/docs/deploy/environment.mdx` (new variable), create
`scripts/check-db-connection-budget.mjs` (+ test) that renders a compose project and applies the rule,
create `db/connectionBudget.ts` (+ test): at boot, read `SHOW max_connections` and the count of
`breeze-api` backends, export `breeze_db_connection_budget_ratio`, and warn when the ratio passes 0.8;
add the alert rule and its test under `monitoring/rules/`.

### Task 1: Budget check

- [ ] Red, `scripts/check-db-connection-budget.test.mjs`: the five topologies of the worked-example table
  produce the "needed" column; `an override with 2 api at 30 and max_connections 100 fails`; `the
  default compose passes`.
- [ ] Implement; `warn` by default, `--enforce` for deploy tooling.

### Task 2: Runtime ratio and alert

- [ ] Red: `ratio = backends / max_connections`; `a failed SHOW leaves the metric unset and logs once`.
  The read runs on the health probe's side client, not the request pool.

### Task 3: Minimum reserve for console-serving processes

- [ ] Red, `db/poolAdmission.test.ts`: `a non-worker process with DB_POOL_MAX below 10 warns that the
  pre-auth cap is 1 and R is below 2` (extends the existing warning at `db/index.ts:101-112`).
- [ ] Do **not** change `interactiveReserveFor`. The minimum is enforced by the budget script (it
  fails an `api` service with P < 10) and documented in W6.

**Self-hosters:** defaults unchanged (100 connections, P = 30). **Rollback:** revert; the variable is
optional.

### Execution split and parallelism (W5p)

Tasks 1 and 2 in parallel (**Sonnet**), Task 3 (**Opus**, touches the pool gate's warnings).

## W2b — Relay remainder

**Goal:** close what A§5.2 found missing: pre-send retry and relay metrics. Most of W2b is built:
per-instance queue `agent-command-relay-<INSTANCE_ID>` (`services/agentCommandRelay.ts:9-15, :190-195`;
consumer `jobs/agentCommandRelayWorker.ts:395`), shard owner key and dead-queue reaping
(`services/agentCommandRelayShard.ts:294-328`) (all reported).

**Files:** modify `services/agentCommandRelay.ts` (+ tests), `jobs/agentCommandRelayWorker.ts`,
`services/metricsRegistry.ts`, `monitoring/rules/` (relay alerts, #4136) + tests.

### Task 1: Pre-send retry

- [ ] Red: `a pre-send owner_mismatch re-reads the lease, re-seals for the new owner and keeps the
  commandId and the original 5 s deadline`; `retries are bounded with jitter`; `an indeterminate send is
  never replayed`; `a stalled job that runs twice sends once (the claim)`; `offline with no lease
  releases the claim for the heartbeat as today`.
- [ ] Implement per spec §6 W2 "Retry semantics".

### Task 2: Metrics and alerts (#4136)

- [ ] Red: series `breeze_agent_relay_outcomes_total{outcome}` and `breeze_agent_relay_queue_age_seconds`;
  alert rule tests for sustained `owner_mismatch` and queue age.

**Two-process test:** W5a0 Task 3. **Lab:** L2 relay outcomes.

### Execution split and parallelism (W2b)

Task 1 (**Opus**), Task 2 (**Sonnet**) in parallel.

## W2c — One routing module

**Goal:** every agent send, online check and disconnect outside the socket owner's own code goes
through one module, enforced by a contract test over all of `apps/api/src`.

**Files:** create `services/agentRouting.ts` (+ test) exposing `dispatch`, `isOnline`, `disconnect`,
`disconnectWhere(orgIds)` and `disconnectGeneration(agentId, hashes, reason)`. No `broadcast` and no
`getConnectedAgentIds` (no callers outside `routes/agentWs.ts`, reported). Replace
`jobs/agentDispatchBoundary.contract.test.ts` with `services/agentRouting.contract.test.ts` scanning
all non-test files, allowlist {`routes/agentWs.ts`, `jobs/agentCommandRelayWorker.ts`,
`services/agentCommandRelay.ts`, `services/agentCommandRelayEvict.ts`, `services/agentRouting.ts`} plus
an `owner-local` list that W3 empties.

**Callers (reported per-file counts; A§5.2 counting rule):**

| Group | Files | Note |
|---|---|---|
| Remote sessions (owner-local until W3) | `routes/tunnels.ts` (7), `routes/terminalWs.ts` (5), `routes/desktopWs.ts` (5), `routes/tunnelWs.ts` (4), `routes/tunnelRelayState.ts` (2), `routes/tunnelHttpCore.ts` (1), `routes/remote/sessions.ts` (1) | Listed `owner-local` in the contract; W3a2 makes them run only on the owner |
| Credential disconnects | `routes/agents/enrollment.ts:1223`, `routes/agents/enrollmentDeployKey.ts:579`, `routes/devices/core.ts:2263`, `services/deviceReattach/confirm.ts:519` | Already local close + Redis publish (verified); move both into `disconnectGeneration` with no semantic change |
| Other | `routes/monitors.ts` (3), `services/wakeOnLan.ts` (3), `routes/devPush.ts:368`, `routes/agents/mtls.ts:902`, `routes/devices/core.ts:2405`, `routes/devices/moveOrg.ts:424`, `services/unassignedPool/assignParkedDevice.ts:512` | Mechanical except `mtls.ts` (certificate path: Opus) |
| Await | `services/agentCommandAwait.ts:68` | W2d |

Also not counted by the regex: `sendDesktopIceCandidateToAgent` passed by reference at
`routes/desktopWs.ts:2241` and `routes/remote/sessions.ts:1322` (reported). The contract test must
catch references, not only calls.

### Task 1: Module and contract (red first)

- [ ] Red: `a synthetic offender importing sendCommandToAgent outside the allowlist fails`; `a
  reference (not a call) to a socket-local function fails`; `disconnectGeneration closes locally and
  publishes once`.
- [ ] Implement the module over the relay facade.

### Task 2: Migrate callers

- [ ] One commit per group above; each keeps its existing tests green and adds `uses agentRouting`.

**Two-process test:** W5a0 Task 2 case 2.

### Execution split and parallelism (W2c)

Task 1 (**Opus**). Task 2: "Credential disconnects" and `mtls.ts` (**Opus**); "Other" (**Codex
medium**, one agent, file-disjoint from the Opus group).

## W2d — Waiters across processes

**Goal:** a waiter on any process resolves when its result arrives on the owner; cancellation by
prefix reaches every process.

**Files:** modify `services/agentCommandAwait.ts` (+ test), `routes/agentWs.ts` (resolve at `:2615`,
reported), `routes/tunnels.ts` (cancel at `:1199`, reported), `services/assetProbe.ts`; create
`services/clusterWaiters.ts` (+ test), a generic Redis pub/sub waiter keyed by id, also used by W4d.

### Task 1

- [ ] Red: `an await started on A for an agent on B resolves` (two module graphs); `a result that
  arrives after the timeout is dropped and counted`; `cancel by prefix from C reaches A's waiters`;
  `the synthetic-id callers (session list, tunnel HTTP) resolve with no device_commands row`; `a
  pub/sub gap falls back to the durable device_commands row where one exists` (spec W2d).
- [ ] Implement: the requesting process registers locally and subscribes by id; the owner resolves
  locally or publishes `{id, result}`; ids only on the wire, results stay sealed where they are sealed
  today (A§8 invariant 7).

### Execution split and parallelism (W2d)

One agent, **Opus**.

## W4b — Group re-evaluation: atomic merge across processes

**Goal:** concurrent requests for one device from any number of processes all reach an evaluation
(review finding 1, verified above).

**Files:** modify `jobs/deviceGroupJobs.ts` (+ test), the re-evaluation processor (same file or its
worker, not checked); create `__tests__/integration/deviceGroupReevaluationMerge.integration.test.ts`.

**Design (reversible; the wave may choose another with the same tests):** changed fields go into a
per-device Redis set with a TTL (`SADD`, atomic) before the job is added under the fixed job id (a
duplicate add is a no-op). The processor takes the set atomically at start (`MULTI` read + delete).
After it finishes, a non-empty set re-adds the job. The in-process chain stays as a cheap
de-duplicator.

### Task 1

- [ ] Red: `two producers in separate module graphs racing on one device keep both field sets`;
  `a request while the job is active is evaluated by a follow-up`; `a completed record does not swallow
  a later request`; `a Redis error on SADD falls back to a full evaluation request, never drops`.
- [ ] Implement; green; the group evaluation integration suites stay green.

### Execution split and parallelism (W4b)

One agent, **Opus** (cross-process concurrency).

## W4c — Per-host shared storage

**Goal:** files any API process may need to read live where every API process on the host sees them.
Pending Gate B Q1; the recommended design is below.

**Files:** modify `docker-compose.yml` and `deploy/docker-compose.prod.yml` (one named volume, e.g.
`breeze-api-shared`, mounted into the API service at fixed paths), `services/screenshotFiles.ts` and
`services/screenshotStorage.ts` (directory from config, default unchanged), `routes/softwareUploads.ts`,
`routes/software.ts:702` and `jobs/softwareUploadSessionCleanup.ts:124` (upload directory from config,
default `tmpdir()/breeze-uploads`), the AI SDK child environment (`services/aiModels/sdkChildEnv.ts`,
reported) for the transcript directory; `services/workerRegistry.ts` comments for the four
`socket-owner` sweepers.

- [ ] Red: `with the upload directory configured, chunks accepted by two module graphs append to one
  file and /complete verifies`; `the upload-instance check is skipped only when the directory is
  declared shared`; `two sweepers running at once never fail on ENOENT`; `a screenshot written by one
  process is read by another`.
- [ ] Single-container default: the volume is mounted for the one `api` service too, so behaviour is
  identical; the files survive restarts (today they live in tmpfs).
- [ ] Multi-host (W5d) needs object storage; out of scope here.

### Execution split and parallelism (W4c)

One agent, **Sonnet**, **Opus** review (upload checks are integrity checks).

## W4d — AI sessions and client AI tools across processes

**Goal:** session control, attach and helper tool callbacks work from any process, or answer an
honest `unavailable` (spec W4 AI row). Pending Gate B Q2.

**Files:** `services/streamingSessionManager.ts`, `routes/ai.ts`, `routes/aiAttach.ts`,
`services/clientAiToolBridge.ts`, `services/clientSessionTools.ts`, `routes/helper/index.ts`, the
proxy files (if cookie affinity is chosen).

**Recommended design:** helper tool callbacks and session control use W2d's `clusterWaiters`
(publish to the owner by session id; the owner acts and answers). Attach and the SSE stream route to
the owner by browser affinity on the console handle (proxy cookie), with `unavailable` and re-attach
when the owner is gone.

- [ ] Red: `interrupt, pause, approve-plan and abort-plan sent to a non-owner act on the owner's
  session`; `a helper POST on a non-owner resolves the owner's waiter`; `attach on a non-owner answers
  unavailable, never 500`.

### Execution split and parallelism (W4d)

One agent, **Opus**.

## W4e — Remaining per-process stores

**Goal:** the rest of the "Breaks with N" table, each moved, routed or accepted with a bound.

**Files:** `oauth/adapter.ts` (every provider model that is read back moves to Postgres or Redis with
its TTL), `routes/eventWs.ts` (use Redis whenever Redis is configured, not only in production, as
`services/remoteSessionAuth.ts` already does in staging, reported `:95-98`), `routes/integrations.ts`
(Gate B Q3), the per-process caps (classify; move to Redis only where the cap protects a shared
resource), `services/clusterCacheBus.ts` (#8638 start retry).

- [ ] Red, one per item: `a provider model written on A is read on B` (two module graphs, real Redis or
  Postgres); `an event WS ticket minted on A is accepted once on B with NODE_ENV=staging`; `the
  cluster cache subscriber starts after Redis recovers` (#8638).

### Execution split and parallelism (W4e)

OAuth and event WS tickets (**Opus**, one agent, sequential: both touch auth). Caps, integration
settings and #8638 (**Sonnet**) in parallel.

## W4f — Boot seeds and duties with N concurrent boots

**Goal:** N API containers starting at once produce the same database state as one.

**Files:** `index.ts` bootstrap (`:1945-2385`, reported) and the seed modules it calls
(`services/systemScriptLibrary.ts:652, :673` and the others in the table, reported); create
`db/bootAdvisoryLock.ts` (+ test) wrapping a named `pg_try_advisory_lock` on a side connection (a
session lock, so it cannot use the request pool or a future transaction-mode pooler).

- [ ] Red: `two concurrent ensureSystemLibraryScripts runs insert each script once`; same for each
  unlocked seed in the table; `a process that does not get the lock skips and logs, never fails boot`.
- [ ] Use `ON CONFLICT` where a unique key exists; the advisory lock elsewhere.

### Execution split and parallelism (W4f)

**Sonnet**, one agent per two or three seeds, file-disjoint; **Opus** review of the lock helper.

## W3a1 — Slot identity and generation-bound tickets

**Goal:** each API process has a stable slot (`api-1..N`) beside its boot id, and every viewer ticket
names the owner generation it was minted for.

**Files:** `config/env.ts` (`BREEZE_INSTANCE_SLOT`, optional; validated name), `services/instanceRegistry.ts`
(slot field), `services/remoteSessionAuth.ts` (ticket V3: adds `ownerInstanceId`,
`ownerConnectionToken` and `slot`), the ticket mint routes (`routes/remote/sessions.ts` and the tunnel
ticket path, not checked), `routes/terminalWs.ts`, `routes/desktopWs.ts`, `routes/tunnelWs.ts`,
`routes/tunnelHttpCore.ts` (verify the generation before the local socket check).

- [ ] Red: `a V3 ticket for another generation is refused`; `a V2 ticket is accepted only while this
  process is the only live API instance in the registry`; `the mint returns the owner's slot URL`;
  `a slot never authorizes on its own` (A§8 invariant 5).
- [ ] **Mixed-version rule:** during a rolling deploy an old process mints V2; a new process with N > 1
  refuses it and the viewer re-mints (60 s WS TTL, 300 s HTTP tunnel TTL, reported
  `services/remoteSessionAuth.ts:7-8`). Rolling back: old processes refuse V3; viewers re-mint.

### Execution split and parallelism (W3a1)

One agent, **Opus**.

## W3a2 — Slot routes in the proxy and clients that follow them

**Goal:** a viewer reaching any public entry ends on the agent's owner, for the whole session
lifecycle (setup, signalling, upgrade, teardown).

**Files:** `docker/Caddyfile.prod` (slot handles `/i/<slot>/…` generated from `BREEZE_API_SLOTS`, empty
by default so the single-container file is unchanged), W5a0's test proxy file, web clients that open
terminal, desktop and tunnel sessions (`apps/web`, paths not checked), `apps/viewer` (not checked).

- [ ] Red: W5a0 Task 3 case `viewer on the non-owner entry reaches the owner`; `with no slots
  configured the proxy file renders exactly as today` (a rendered-config snapshot).
- [ ] Both existing client-certificate header stages apply to slot handles (A§7.3 "Routing").

### Execution split and parallelism (W3a2)

Proxy (**Opus**), web and viewer clients (**Sonnet**) after the proxy contract is fixed.

## W3b — Move-aware teardown

As spec W3b. **Files:** `routes/terminalWs.ts`, `desktopWs.ts`, `tunnelWs.ts`, `services/remoteWsSharedLease.ts`.
Red: `forced agent reconnect mid-terminal: the viewer is back within 5 s` (W5a0). **Opus.**

## W5a — Shipped multi-API topology

**Goal:** self-hosters and hosted can run `api-1..N` on one host from shipped files. After L2.

**Files:** create `deploy/docker-compose.multi-api.yml` (override: `api-1..N` from an anchor, each with
`BREEZE_ROLE=api`, `BREEZE_INSTANCE_SLOT`, `DB_POOL_MAX=15`; the default `api` service scaled to 0 or
replaced, decided in the PR; Postgres `max_connections=200`), `docker/Caddyfile.prod` (upstream list from
`BREEZE_API_UPSTREAMS`, default `api:3001`; `lb_policy least_conn` and active health checks on `/ready`
only when more than one upstream is set; `stream_close_delay` for reloads), the budget script in
`--enforce` for the override.

- [ ] Red: rendered-config tests: `the default compose and proxy render as today`; `the override
  renders N services with distinct slots and passes the budget`.
- [ ] Self-hosters: opt-in by adding the override file and three variables; W6 documents it as Beta.

### Execution split and parallelism (W5a)

One agent, **Sonnet**; **Opus** review (proxy trust, health checks).

## W5b — Trusted-proxy list

As spec W5b, plus A§5.2: a stale pin fails boot in the multi-API override instead of warning
(`config/validate.ts:441-486`, reported). Default single-container behaviour unchanged. **Sonnet**,
**Opus** review.

## W5c — Server-paced drain and rolling deploy

As spec W5c. **Files:** `index.ts` shutdown (`:1614-1698`, reported: no agent drain today),
`routes/agentWs.ts` (send `drain {reconnectWithinMs}`, close in rate-limited batches), readiness,
`services/admission/*` (#9520: a self-initiated drain must not escalate admission and refuse its own
redials), the simulator storm (#8641), deploy runbook (`docs/agents/merge-and-deploy.md`: the service
list includes every `api-*` and the version-parity assertion covers them). **Opus.** Lab: L2 rerun with
drain; G6 (no process above 2× steady accept rate).

## W5e — Connection pooler

At the approved timing (A D6). Transaction mode; `max_prepared_statements` above 0 because agent auth
prepares its lookup even with `DB_AUTO_PREPARE` off (`middleware/agentAuth.ts:784-802`, verified;
A§7.2 cited `:767`); migrations, the predicate pass and W4f's boot lock keep direct connections; the backend
pool rule from "Pool lanes with N processes" item 7; the abandoned-slot reclaim behaviour behind a
pooler is measured at L3 (A§13). **Opus.**

## W5d — Multi-host

As spec W5d: Postgres on its own host, API on two hosts, object storage replacing W4c's volume.
**Opus.** Gate L4.

## W6 — Docs

Topology page (supported shapes: one `all`; `api` + `worker`; `api-1..N` + `worker`, Beta), the
budget rule and P_api table, the accepted per-process bounds (OneDrive cache, rate-limit fallbacks with
Redis down, per-process tenant ceilings), and the sizing table from L1 and L2 (#13655). Update
`apps/docs/src/content/docs/deploy/worker-split.mdx` (its "Run one API container" caution).
`ha_scale_out` stays `beta` (A D8). **Sonnet.**

## C1 — Contingency: ingest role

Built only if L1 and L1b select it (A§7.3, D1(a), D2(d)). Prerequisite W4b. Must register the patch
hold at boot (W4a guard test, run against its entry). Not registered as a wave unless the rule fires.

---

## CI map

| Job | Catches |
|---|---|
| Test API | W4a contract, W2c contract, unit tests of every wave, `processLocalCaches.contract.test.ts` |
| Integration Tests | two-module-graph suites: W2a fencing, W2d waiters, W4b merge, W4e provider models; existing relay suites |
| `multi-api` (new, W5a0) | two real processes: convergence, retry, waiters, viewer routing, kill and move |
| Lint / scripts | W5p budget script, rendered compose and proxy snapshots (W5a0, W3a2, W5a) |

`pnpm test` runs neither the integration nor the `multi-api` suites (`docs/agents/testing.md`).

## Gate B questions for the owner

1. **Shared storage for screenshots, uploads and AI transcripts on one host (W4c):** a named volume
   shared by the API containers (recommended: smallest change; object storage only at W5d), or object
   storage now, or Postgres large objects.
2. **AI session control, attach and helper callbacks (W4d):** Redis waiters to the owner plus console
   cookie affinity for attach and the stream (recommended), or slot routing for all of them (more
   proxy surface), or accept `unavailable` on non-owners until later.
3. **In-memory integration settings (`routes/integrations.ts`):** delete the write routes and have
   readiness read real integration state (recommended if no shipped UI writes them), or persist them
   (needs a table and tenancy registration).
4. **Shipped `max_connections`:** default stays 100 for the single container; the multi-API override sets
   200 (recommended, A D5).
5. **Default `DB_POOL_MAX` for `api-N` in the override:** 15 (recommended), confirmed at L2.
6. **`multi-api` CI job:** non-blocking and path-filtered on PRs, nightly on `main`, blocking in the merge
   queue after two stable weeks (recommended), or blocking from the start.
7. **First live second API:** a hosted region after L2 and a release carrying R-b (recommended), or a
   self-hosted volunteer first.
8. **If L1 fires the contingency rule:** pull C1 forward before 1.0 (A D4), or accept the headroom gap
   until W5a. Recommended: decide on the L1 numbers; default no.

## Unverified items (each wave confirms before relying on it)

- Whether `services/agentCommandRelayEvict.ts` calls the unfenced clear (W2a).
- Caddy parse-time env substitution into several upstreams (W5a0, W5a).
- The ticket mint routes for tunnels and the web and viewer client paths that open sessions (W3a1,
  W3a2).
- The re-evaluation processor's location (W4b).
- The AI SDK transcript directory (W4c).
- Side connections open at once, peak permits per lane, Redis connections per process (L2).
- Lines marked "reported" above.
