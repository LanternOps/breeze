---
tracking_issue: LanternOps/breeze#13656
status: approved by the owner (Gate B, 2026-12-16)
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
   process connects, nothing is refused, and with drain no process exceeds 2× its steady accept rate.
   (W5p, W5c, L2, L2d)

---

## Waves

Plan keys follow the spec's names. "New" means not in the spec's §6 table. Gate B is approved
(2026-12-16); the waves are registered from this table as sub-issues of #13656, which is promoted in
place to the feature parent.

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
| W4c | Per-host shared storage for screenshots, chunked uploads and AI transcripts | new | to register | — (Gate B D1) | Sonnet; Opus review | none |
| W4d | AI session control, attach and client AI tool callbacks across processes | amended (spec W4 AI row) | to register | W2d | Opus | none |
| W4e | Remaining per-process stores: OAuth provider models, event WS tickets, integration settings, per-process caps, cluster cache start retry | amended | to register; #8638 | W4a | Opus (OAuth, tickets); Sonnet (caps, docs) | none |
| W4f | Boot seeds and per-API duties safe with N concurrent boots | new (A§5.3 "Background duties") | to register | W4a | Sonnet; Opus review | none |
| W3a1 | Slot identity and generation-bound viewer tickets | amended (spec W3a, API half) | to register | W2a | Opus | none |
| W3a2 | Proxy slot routes and clients that follow the minted URL | amended (spec W3a, routing half) | to register | W3a1, W5a0 | Opus | L2 |
| W3b | Move-aware teardown of remote sessions | kept | to register | W3a2 | Opus | L2 |
| L2 | Two and three real API processes in the perf lab at 1,000 and 2,000 agents: steady state, kill one, rolling replacement without drain | new | — | W2a–W2d, W3a2, W3b, W4a–W4f, W5a0, W5p, #8840 PR-E (corrected, A§5.3 item 4) | operator | **gate** for any live second API process |
| L2d | L2's rolling replacement repeated with server-paced drain | new | — | W5c | operator | **gate** for routine rolling deploys (R-d): no process above 2× steady accept rate |
| W5a | Shipped multi-API topology: compose override `api-1..N`, proxy upstreams, active health checks | amended (spec W5a, shipped half) | to register | L2 | Sonnet; Opus review | L2 passed |
| W5b | Trusted-proxy list generated from compose and checked at boot | kept | to register | W5a | Sonnet; Opus review | none |
| W5c | Server-paced drain and rolling deploy | kept | to register; #8641, #9520 | W5a | Opus | L2d |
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
   selects the contingency, run L1b and bring the numbers to the owner, who decides whether C1 is built
   (Gate B D8: decided on the L1 numbers, default no).
4. **After W2a:** W2b, W2c and W3a1 start in parallel (file-disjoint except `routes/agentWs.ts`, see
   "File ownership"). W2d follows W2c. W4d follows W2d.
5. **After W5a0:** W3a2 can merge (its two-process test needs the harness). W3b follows W3a2.
6. **L2 runs when** W2a–W2d, W3a2, W3b, W4a–W4f, W5a0 and W5p are merged and deployed to the perf
   lab, and #8840 PR-E has landed with the A§5.3 item 4 correction (a deferred task that dispatches
   commits first and delivers after; its test asserts no DB context is held at dispatch). Today the
   audit-policy follow-up dispatches inside a system context and the filesystem continuation asks for
   immediate delivery during result processing (`routes/agents/commands.ts:838-853`,
   `routes/agents/helpers.ts:2009-2017`, reported by review); with a second process the relay refuses
   both. **As built (#14401, W2e):** every follow-up the result paths send (those two, and the
   restart a patch install owes) is queued with `deferDelivery` and delivered after the commit;
   `services/commandResultDispatch.contract.test.ts` lists each dispatch those paths can reach. No hosted or self-hosted environment runs a second API process before L2 passes (spec §9
   item 2, tightened: W2d, W3b, W4b–W4f and PR-E are added to the spec's W2a–c, W3a, W4-contract list
   because each is a correctness hole that L2 would otherwise hit). L2 records the rolling replacement
   without drain; the 2× accept-rate criterion belongs to L2d, after W5c.
7. **After L2:** W5a (shipped topology), then W5b and W5c in parallel, then W6. L2d after W5c.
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
| R-c | W5a, W5b, W6, V3 ticket minting switched on (W3a1 reader shipped in R-b), after L2 | self-hosters may run `api-1..N` (Beta, `ha_scale_out` stays `beta`); hosted may add a second API |
| R-d | W5c, after L2d | routine rolling deploys with N > 1 |
| R-e | W5e, then W5d | 5,000 and 10,000 agents |

Until R-d, a deploy of an N-container topology recreates each API container in turn with no drain:
the same reconnect load as a single-container deploy today, spread over N processes. That is
acceptable for R-c and is stated in W6's docs.

### Rollback, whole plan

- **Going back to one API process** is always the first step: stop `api-2..N`, set the upstream list
  to one entry, keep the image. Agents on removed processes reconnect to the survivor through
  admission (A§4 reconnect table). Dispatchers treat leases of stopped processes as offline once their
  registry key expires (W2a) and the leases expire themselves within 90 s (`services/agentPresence.ts:10`, verified). Their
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
  **s is an allowance, not a proven peak.** Review found more transient openers: the pool-health scan
  and the abandoned-slot reclaim can overlap (`db/dbPoolHealthMonitor.ts:822-834`,
  `db/abandonedSlotReclaim.ts:159`), the predicate pass's cancellation opens another connection
  (`db/policyPredicatePass.ts:337-345`), and the upgrade preflight opens its own client
  (`upgrade/upgradePreflightRunner.ts:28-33`) (all reported). How many are open at once is **not
  measured** (A§13); L2 measures it from `pg_stat_activity` by `application_name`, and W5p raises s if
  the measured peak exceeds 4.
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
   With round-robin balancing (#14533), console traffic spreads, so the cluster holds Σ R reserved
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

| Topology | Σ (P + s) | Needed, API overlap (+19 or +16) | Needed, worker overlap (+34) | Ship |
|---|---:|---:|---:|---|
| One `all` container (default) | 34 | 43 (no overlap) | — | 100 (unchanged) |
| Today's split: `api` 30 + `worker` 30 | 68 | 85 (no overlap) | — | 100 (unchanged) |
| 2 × `api` + 1 `worker` | 72 | 114 | 133 | 200 |
| 3 × `api` + 1 `worker` | 91 | 138 | 157 | 200 |
| 4 × `api` + 2 `worker` | 144 | 204 | 223 | 250 |
| 16 × `api` (P 12) + 3 `worker` | 358 | 468 | 490 | pooler (W5e) |

The budget script takes the larger overlap of the process types the deploy replaces first. The
amendment's §4 table uses the worker overlap; the review confirmed both columns. Either way the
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
| AI streaming sessions | `services/streamingSessionManager.ts:929` `sessions` (verified); interrupt, pause, plan approve and abort, attach in `routes/ai.ts` and `routes/aiAttach.ts` (reported) | Control calls on a non-owner answer 404 or 409; attach answers `unavailable` | W4d: pinned to the AI slot (#14256); per-session routing #14428 |
| Client AI tool waiters | `services/clientAiToolBridge.ts:43`, `services/clientSessionTools.ts:191, :193`; resolved by a helper POST (`routes/helper/index.ts:629-634`) (reported) | POST on a non-owner gets 404; the tool call times out | W4d: pinned to the AI slot (#14256); per-session routing #14428 |
| Chunked software uploads | temp file under `tmpdir()/breeze-uploads`; the route documents a single-instance constraint (`routes/softwareUploads.ts:17-25`, verified); fails closed with 409 `upload_instance_mismatch` (reported) | Uploads fail when chunks reach different processes | W4c |
| Screenshots | `SCREENSHOT_DIR` on the container's own disk (`services/screenshotStorage.ts:166`, verified; default under `/tmp`, reported) | Reads on another process miss the file; purge jobs unlink only local files | W4c |
| AI SDK transcripts | under the SDK child's home or `CLAUDE_CONFIG_DIR` on the container (reported, location inferred) | Resume on another process finds no transcript | W4c |
| OAuth provider models kept in memory | `oauth/adapter.ts:53` `inMemory`, used for models without a Postgres branch (`:645-655`, verified) | Diverge per process | W4e |
| Event WS tickets | `routes/eventWs.ts:90` memory store, Redis only when `NODE_ENV=production` (`:92-94`, verified) | A multi-process non-production stack loses tickets | W4e |
| Integration settings maps | `routes/integrations.ts:33-36` (verified), the only store; read by `apps/web/src/lib/orgReadiness.ts` (verified by grep) | Settings diverge per process; already lost on every restart | W4e (delete, Gate B D3) |
| Upload session locks | `routes/softwareUploads.ts:206` `sessionLocks` (reported) serializes append, complete and abort in one process | With shared storage, two processes can append at once and a losing update can truncate the winner's bytes | W4c |
| Per-process caps | `services/toolSources/inFlightCap.ts:27`, `services/tunnelHttpBudget.ts:98-100`, `services/publicDownloadResponses.ts:55`, `routes/mcpServer.ts:3094` (reported) | Limits multiply by N | W4e (classify; Redis only where the limit protects a shared resource) |
| Rate-limit fallbacks | `services/rate-limit.ts` fails closed without Redis (reported); `middleware/rateLimitBudget.ts:39` falls back to per-process counters (reported) | Only with Redis down: limits multiply by N | W4a classifies; W6 states it |
| Boot seeds without a lock | `ensureSystemLibraryScripts` (select then insert), `bootstrapPlatformAdmins`, `seedDefaultAuditBaselines`, the C2C secret backfill, legacy alerting retirement (`index.ts:1945-2385`, reported) | N concurrent boots can race | W4f |
| `socket-owner` sweepers | `aiTranscriptSweeper`, the upload reaper, `deviceBulkPurge`, `removedDevicePurge` (`services/workerRegistry.ts:349, :928, :1004, :1018`, verified) run on every `api` process | Each sees only its own disk today | W4c (shared storage makes them correct; W4f makes concurrent sweeps idempotent) |
| Cluster cache subscriber start | no retry after a failed boot (#8638) | One process serves stale cache until restart | W4e |
| Superseded socket's close side effects | the close and error handlers clear presence and write the device offline when the socket is still in this process's map (`routes/agentWs.ts:4917-4945, :5005-5020`, verified) | A superseded socket on A closing writes "offline" for a device that is online on B | W2a |
| Ambiguous relay `offline` | the relay consumer acks `offline` and releases the claim when the socket write threw (`jobs/agentCommandRelayWorker.ts:159-163`, verified), and a throwing write "may have been partly written" (`routes/agentWs.ts:5864-5880`, verified) | A retry of that outcome could send twice | W2b |
| Legacy MCP SSE response queues | `routes/mcpServer.ts:469` `sseSessionQueues` (verified) | A POST on B answers inline while A's SSE client waits | W4e |
| Script-library categories | `routes/scriptLibrary.ts:103` (verified), mounted at `index.ts:881` (verified); deprecated (reported) | A category created on A is 404 on B | W4e (delete, Gate B D3) |
| Backup readiness hysteresis | `routes/backup/readinessCalculator.ts:179` `lowReadinessState` (verified) | A remembers "low" while B handles the recovery; A then suppresses the next real low alert | W4e |
| Dev push downloads | `routes/devPush.ts:50-56` `pendingDownloads` (verified); a development feature | The agent's download on B misses A's token and file | W4a classifies `per-process-ok` with a stated single-API requirement; W6 states it |
| Portal sessions outside production | Redis is used when `PORTAL_STATE_BACKEND=redis` or `NODE_ENV=production` (`services/portal/rateLimit.ts:16-18`, verified) | A multi-process non-production stack loses portal sessions | W4e (same rule as event WS tickets) |
| Script-builder and client AI sessions | interrupt via `streamingSessionManager` in `routes/scriptAi.ts:460` (verified); add-in sessions in `routes/clientAi/sessions.ts` (reported) | As AI streaming sessions | W4d: pinned to the AI slot (#14256) |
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
| L2 | after the waves in "Sequencing" step 6 | N = 2 and N = 3 `api` + one `worker`, W5a0 topology, W5p budget enforced | 1,000 and 2,000 | as L1 per process, plus relay outcomes (`sent`, `owner_mismatch`, `offline`, `send_failed`, `expired`, `indeterminate`), lease flaps, false offline transitions, reconnect curve, side connections open at once, Redis connections per process with real console and workspace traffic (the event WS holds one pattern subscriber per process, `services/eventDispatcher.ts:85-96`; workspace watches hold one per watched organization per process, `services/workspace/chatRunBridge.ts:190-217`, reported by review) | A§10 acceptance (heartbeat p95 ≤ 300 ms, ≤ 1 s in failover; console p95 < 1 s; no lost command; no double send; no new refusals); kill one process: survivors re-admit within the A§4 time; rolling replacement without drain: recorded, not gated |
| L2d | after W5c | as L2 | 2,000 | rolling replacement with drain | no process above 2× its steady accept rate (spec G6); heartbeat p95 ≤ 1 s throughout |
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

**State removed:** unconditional re-writes, the unfenced delete, and unfenced close side effects
(table above).

**Design rule: ownership is ordered by a per-agent epoch, not by the registry.** A registry miss does
not prove an instance is dead: the relay consumer keeps consuming while its owner key has lapsed during
a Redis outage (`jobs/agentCommandRelayWorker.ts:453-466`, verified). And the initial lease write
swallows its failure (`services/agentPresence.ts:41-50`, verified), so "the key holds another token"
does not prove this socket is older. So: onOpen takes `epoch = INCR agent-presence-epoch:<agentId>`
(TTL a day, refreshed on use) and the lease value gains `epoch` (additive; old readers ignore it). Every
lease write is a Lua compare: write when the key is absent or holds a lower epoch; otherwise answer
`superseded`. The registry is used for dispatch decisions and metrics only, never to take a lease over.

### Task 1: Epoch-fenced lease writes

- [ ] Red, against real Redis in `__tests__/integration/agentPresenceFencing.integration.test.ts`:
  `a refresh from a lower epoch returns superseded and writes nothing`; `re-acquire succeeds when the
  key is absent or holds a lower epoch`; `a socket whose initial write failed still wins over an older
  socket at its first pong`; `a registry miss never lets a lower epoch take the lease`; `a lease without
  epoch (written by an old process) is treated as epoch 0`; `clearAgentPresenceUnfenced no longer
  exists` (an import test).
- [ ] Implement `writeAgentPresenceFenced(agentId, lease)` returning `written | superseded | error`, one
  Lua script; the onOpen set (`routes/agentWs.ts:3537`) and both self-heal calls
  (`:3800-3802`, `:3814-3816`) use it. `superseded` closes the socket with a new close code and reason
  `superseded` (added to the WS close accounting). A Redis error keeps today's behaviour (no close,
  retry on the next pong).
- [ ] Replace the evict path's unfenced clear (`routes/agentWs.ts:686-690`) with the fenced clear using
  the evicted connection's own token.
- [ ] Green; commit `fix(api): epoch-fenced agent presence; remove the unfenced clear (#13656 W2a)`.

### Task 1b: Fenced close side effects

- [ ] Red: `a superseded socket's close on A does not write offline while the lease names B`; `the last
  socket's close still writes offline` (both through two module graphs); `a close during a Redis outage
  leaves the offline flip to the offline detector` (it already ages devices out, `jobs/offlineDetector.ts`).
- [ ] The close and error handlers (`routes/agentWs.ts:4917-4945, :5005-5020`) write offline only when
  the fenced clear removed this socket's own lease (the clear's result says so); otherwise they skip
  the write.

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

Task 1, then Task 1b, then Task 3; Task 2 in parallel with Task 1 (different files except
`index.ts`, which only Task 2 edits). **Opus** for all (concurrency, agent auth adjacency).

## W5a0 — Two real API processes in CI and the perf lab (test only)

**Goal:** a reproducible two-process topology that waves W2a, W2b, W2d, W3a2, W3b and L2 test against.
Not shipped to operators.

**Files:** create `docker/docker-compose.multi-api.test.yml` (override: the existing `api` service as
slot 1 plus `api-2` from a YAML anchor, as W5a will ship; the W4c shared volume; `BREEZE_ROLE=api`, `BREEZE_INSTANCE_SLOT` once W3a1 exists, one `worker`, Postgres
`max_connections` per W5p), `docker/Caddyfile.multi-api.test` (two upstreams, `least_conn`, active
health checks on `/ready`; both replaced by #14533, see W5a; the file itself was removed by W5a, whose
test layer runs the shipped override and the shipped proxy file instead), `apps/api/src/__tests__/multiApi/` (a small Vitest suite that drives the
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
merge queue once stable for two weeks (Gate B D6).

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

On an install where a pooler already sits in front of Postgres (hosted may; not checked), the budget
rule counts the pooler's server connections against `max_connections`, and the API's prepared
statements need the pooler's prepared-statement support (W5e).

### Task 1: Budget check

- [ ] Red, `scripts/check-db-connection-budget.test.mjs`: the topologies of the worked-example table
  produce both "needed" columns; `an override with 2 api at 30 and max_connections 100 fails`; `the
  default compose passes`.
- [ ] Implement; `warn` by default, `--enforce` for deploy tooling.

### Task 2: Runtime ratio and alert

- [ ] Red: `ratio = backends / max_connections`; `a failed SHOW leaves the metric unset and logs once`.
  The read runs on the health probe's side client, not the request pool.

### Task 3: Minimum reserve for console-serving processes

- [ ] Red, `db/poolAdmission.test.ts`: `a non-worker process with DB_POOL_MAX below 10 warns that the
  pre-auth cap is 1 and R is below 2` (extends the existing warning at `db/index.ts:101-112`).
- [ ] Do **not** change `interactiveReserveFor`. The minimum is enforced by the budget script on the
  **effective** reserve: it fails an `api` service whose P < 10, or whose explicit
  `DB_POOL_INTERACTIVE_RESERVE` gives R < 2 (an explicit value overrides the default,
  `db/poolAdmission.ts:137-169`, and R = 0 also removes the pre-auth cap, `:126-128`, verified).
  Documented in W6.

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

### Task 0: Split the outcomes first

- [ ] Red: `a socket write that throws acks send_failed, not offline, and keeps the claim as
  indeterminate`. Today the consumer acks `offline` and releases the claim after a throwing write
  (`jobs/agentCommandRelayWorker.ts:159-163`, verified), although the frame may have been partly
  written (`routes/agentWs.ts:5864-5880`, verified). Only `offline` before the claim
  (`jobs/agentCommandRelayWorker.ts:107`) and `owner_mismatch` (`:109-117`) are pre-send.
- [ ] The local fast path (`services/agentCommandRelay.ts:671-678`) sends to a local socket without
  reading the lease. After W2a a superseded socket closes itself within one ping; the fast path also
  skips a local socket already marked superseded.
- [ ] Not checked: whether the agent de-duplicates a command id it receives twice. The plan does not rely
  on it.

### Task 1: Pre-send retry

- [ ] Red: `a pre-send owner_mismatch re-reads the lease, re-seals for the new owner and keeps the
  commandId and the original 5 s deadline`; `retries are bounded with jitter`; `send_failed and
  indeterminate are never replayed`; `a stalled job that runs twice sends once (the claim)`; `pre-claim
  offline with no lease releases the claim for the heartbeat as today`.
- [ ] Implement per spec §6 W2 "Retry semantics".

### Task 2: Metrics and alerts (#4136)

- [ ] Red: series `breeze_agent_relay_outcomes_total{outcome}` and `breeze_agent_relay_queue_age_seconds`;
  alert rule tests for sustained `owner_mismatch` and queue age.

**Two-process test:** W5a0 Task 3. **Lab:** L2 relay outcomes.

### Execution split and parallelism (W2b)

Task 0 then Task 1 (**Opus**); Task 2 (**Sonnet**) in parallel.

## W2c — One routing module

**Goal:** every agent send, online check and disconnect outside the socket owner's own code goes
through one module, enforced by a contract test over all of `apps/api/src`.

**Files:** create `services/agentRouting.ts` (+ test) exposing `dispatch`, `isOnline`, `disconnect`,
`disconnectWhere(orgIds)` and `disconnectGeneration(agentId, hashes, reason)`. No `broadcast` and no
`getConnectedAgentIds` (no callers outside `routes/agentWs.ts`, reported). Replace
`jobs/agentDispatchBoundary.contract.test.ts` with `services/agentRouting.contract.test.ts` scanning
all non-test files, allowlist {`routes/agentWs.ts`, `jobs/agentCommandRelayWorker.ts`,
`services/agentCommandRelay.ts`, `services/agentCommandRelayEvict.ts`, `services/agentRouting.ts`} plus
an `owner-local` list that W3 empties, and a temporary entry for `services/agentCommandAwait.ts`
(`:68`) that W2d removes when it migrates the await.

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
- [ ] `disconnect`, `disconnectWhere` and eviction reach **every live API process**, not only the
  process the lease names, and a successful local close does not end the fan-out (spec W2c: "the
  cluster-wide operations fan out over pub/sub; eviction today is built for one socket owner,
  `services/agentCommandRelayEvict.ts:260-310`). Red: `a disconnectWhere for an org closes that org's
  sockets on all three module graphs`.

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
per-device Redis set with a TTL (`SADD`, atomic) before the job is added under the fixed job id. The
processor reads a snapshot of the set at start and removes **only the members it evaluated, after the
evaluation succeeds** (`SREM` of the snapshot), so a failed evaluation leaves its fields for the retry.
If members remain afterwards, it adds a follow-up under a unique job id, because a re-add under the fixed
id can be swallowed by a retained completed or failed record (the code already removes such records
before re-adding, `jobs/deviceGroupJobs.ts:206-214`, verified). The event precedence the merge applies
today (`mergeReevaluationRequests`, including `device.created`, reported `:136-151`) is kept in the set's
companion fields. The in-process chain stays as a cheap de-duplicator.

### Task 1

- [ ] Red: `two producers in separate module graphs racing on one device keep both field sets`;
  `a request while the job is active is evaluated by a follow-up`; `a completed record does not swallow
  a later request`; `a failed evaluation keeps its fields for the retry`; `a device.created request
keeps its precedence over a later field change`; `a Redis error on SADD falls back to a full
evaluation request, never drops`.
- [ ] Implement; green; the group evaluation integration suites stay green.

### Execution split and parallelism (W4b)

One agent, **Opus** (cross-process concurrency).

## W4c — Per-host shared storage

**Goal:** files any API process may need to read live where every API process on the host sees them.
Gate B D1: a named volume shared by the API containers on one host; object storage only at W5d.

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
- [ ] **Opt-in.** The volume and the configured directories exist only in the multi-API override
  (W5a0, W5a). The single-container default keeps today's paths and tmpfs, unchanged.
- [ ] **Cross-process upload lock.** `sessionLocks` (`routes/softwareUploads.ts:206`, reported) only
  serializes one process. With the directory shared, append, complete, abort and cleanup take a Redis
  lock per upload session (token-fenced, TTL longer than the longest chunk write). Red: `two processes
  appending the same chunk offset at once write it once and the file verifies`; `abort during an append
  on another process leaves no partial file`.
- [ ] **Schedules.** With shared storage the sweepers no longer need to run per container. Move
  `aiTranscriptSweeper`, the upload reaper and `removedDevicePurge` to stable schedules registered
  atomically (no remove-then-recreate gap, which the upload cleanup and removed-device purge use today,
  reported `jobs/softwareUploadSessionCleanup.ts:337-355`, `jobs/removedDevicePurge.ts:546-566`), and
  keep their `socket-owner` placement only while the single-container default has no shared volume.
- [ ] Multi-host (W5d) needs object storage; out of scope here.

### Execution split and parallelism (W4c)

One agent, **Sonnet**, **Opus** review (upload checks are integrity checks).

## W4d — AI sessions and client AI tools across processes

**Superseded design (Gate B D2).** A Redis owner claim per session, forwarding of turns to the owner,
and session control through W2d's `clusterWaiters`. Withdrawn by the owner decision of 2026-12-17: for
the first multi-process release all AI-session traffic goes to one API process, chosen at the proxy.
Routing each session to its own process is #14428.

**As built (#14256).** The contract is item 8 of `services/apiSlots.ts`.

- `BREEZE_AI_SLOT` names the slot whose process serves every AI session; unset, it is the first slot of
  `BREEZE_API_SLOTS`. A value that is not a listed slot refuses boot, on every role, and only when slots
  are configured. With no slots it is not read.
- **Proxy.** `docker/render-caddy-api-slots.sh` adds two handles when slots are configured. One sits just
  before `handle @api` and serves the pinned families from a copy of that handle; the other sits just
  before `handle @streaming` and serves the pinned streaming paths from a copy of that one. Only the
  upstream is replaced (`<AI slot>:3001`): the compression, the flush settings and both client-certificate
  header stages are the shipped ones, and no slot is asserted. The pinned families are
  `/api/v1/ai/sessions[/*]`, `/api/v1/ai/script-builder[/*]`,
  `/api/v1/ai/script-proposals/*/request-changes`, `/api/v1/client-ai/sessions[/*]` and
  `/api/v1/helper/chat/*`; the streaming ones are `/api/v1/ai/sessions/*/stream` and
  `/api/v1/helper/chat/sessions/*/messages`. A slot route (`/i/<slot>/…`) carries none of them, and clients
  never build one for AI. With no slots the proxy file renders byte for byte as before.
- **API.** `middleware/aiProcessPin.ts`, mounted by each of the five routers after its authentication,
  on the same paths. On a process that is not the AI slot's it answers 503 `AI_PROCESS_ELSEWHERE`,
  `retryable: true`, `Retry-After: 5`, before any session work, and counts
  `breeze_ai_pin_refusals_total`. An unauthenticated caller gets the answer it gets today; the refusal is
  the same for every request of the family. Permissions are checked on the AI process. With no slots the
  middleware passes every request through.
- **No client change.** The web app, the mobile app and the helper send `/api/v1/…` paths on the server's
  origin; an Office add-in reaches the API only under `/api/v1/client-ai/…`, the only mount.
- **Background work.** No timer or job of an API process reads the session maps of another one. The
  eviction timer sweeps only its own map, which is empty on a process that is not the AI slot's. The
  chat-run bridge lives in the process that launched the run, which is the AI process. The script-verify
  worker runs where the global workers run: the worker in the multi-API topology (every API process has
  `BREEZE_ROLE=api`), and any `all` process otherwise. Its live notice to the author reaches the session
  only when that process is the AI process; elsewhere it is skipped, as it is today with a separate
  worker, and the `ai_messages` row stays the record.
- **Availability.** A proposal's change request is pinned because its live notice reaches the author's
  session; while the AI process is down an approver gets a 502 from the proxy for it (corrected by
  #14260: the typed, retryable 503 `AI_PROCESS_ELSEWHERE` comes only from a running process that is not
  the AI process, which the proxy never picks for these paths), although the decision
  itself is durable. The other proposal routes, approvals of tool executions from `/approvals`, the model
  list, usage and budget are not pinned.
- **Observability.** A refusal counts `breeze_ai_pin_refusals_total` and logs one warning per minute per
  process with its own slot and the AI slot. Through the proxy it stays at zero; a rise means the proxy
  was rendered from other `BREEZE_API_SLOTS` or `BREEZE_AI_SLOT` values than the API processes.
- Red: `__tests__/multiApi/aiPin.test.ts` against two real processes, per client family (console chat
  and attach, script builder, helper chat and tool result, add-in events and message, mobile chat);
  controls from any entry; the direct refusal; the stream through the pin. The stack's model stub
  (`__tests__/multiApi/llmStub.mjs`) keeps a turn live.

**For W5a:** set `BREEZE_AI_SLOT` (or accept the first slot), give the proxy the same value as the API
processes, and say in the release notes and W6 docs that AI capacity and availability are those of one
process: while the AI process is down, AI requests fail with the clients' existing unavailable handling
and everything else keeps working. The answer they get then is the proxy's 502, not the typed 503
(measured by `__tests__/multiApi/shippedTopology.test.ts`): the Office add-in reconnects its event stream
with backoff on it; the web console restores the draft, without a retry button for that code. Draining or restarting the AI process ends its live AI sessions, as a
restart of the single process does today.

**For W5c:** a rolling deploy either drains the AI slot last, or accepts that its live AI sessions end
when it is replaced. The deploy runbook states which. No code in this wave.

### Execution split and parallelism (W4d)

One agent, **Opus**.

## W4e — Remaining per-process stores

**Goal:** the rest of the "Breaks with N" table, each moved, routed or accepted with a bound.

**Files:** `oauth/adapter.ts` (every provider model that is read back moves to Postgres or Redis with
its TTL), `routes/eventWs.ts` and the portal state switch (`services/portal/rateLimit.ts:16-18`): use
Redis whenever Redis is configured, not only in production, as `services/remoteSessionAuth.ts` already
does in staging (reported `:95-98`); `routes/mcpServer.ts:469` (legacy SSE response queues: deliver
through Redis to the process holding the SSE client, or answer that the legacy transport needs a single
API); `routes/backup/readinessCalculator.ts:179` (hysteresis state to Redis with a TTL);
`routes/integrations.ts` and `routes/scriptLibrary.ts` (Gate B D3: delete the write routes and have
readiness read real integration state; first confirm no shipped UI writes them, and if one does, stop
and amend the plan, because persisting needs a table and tenancy registration), the per-process caps (classify; move to Redis only where the cap protects a shared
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
`ownerConnectionToken`, `ownerEpoch` and `slot`), ticket intake (`services/remoteWsAuthorization.ts:135-180`,
`services/remoteWsUpgrade.ts:114-150`, reported: they recognize V2 and legacy versions today; V3 is
verified there before the shared lease is acquired), the ticket mint routes (`routes/remote/sessions.ts`
and the tunnel ticket path, not checked), `routes/terminalWs.ts`, `routes/desktopWs.ts`, `routes/tunnelWs.ts`,
`routes/tunnelHttpCore.ts` (verify the generation before the local socket check).

- [ ] Red: `a V3 ticket for another generation is refused`; `with BREEZE_REMOTE_TICKET_V3 on, a V2
  ticket is accepted only while this process is the only live API instance in the registry` (with it
  off, as shipped, V2 tickets are redeemed as before); `the mint returns the owner's slot URL`;
  `a slot never authorizes on its own` (A§8 invariant 5).
- [ ] **Reader first.** The release that carries W3a1 accepts V3 but still mints V2; minting V3 is a
  switch (`BREEZE_REMOTE_TICKET_V3`, default off, on in the perf lab) turned on in the next release
  (R-c). Old consumers delete a ticket before parsing it (reported, `services/remoteSessionAuth.ts:195-208,
  235-259`), so a V3 ticket presented to an old process is consumed and refused: the viewer re-mints.
  Test: `a mixed old/new pair re-mints and connects within one retry`. Persistent remote generation and
  finalization keys (`services/remoteWsSharedLease.ts:58-63, :123-146`, reported) keep their format.
- [ ] **Mixed-version rule:** during a rolling deploy an old process mints V2; a new process with the
  V3 switch on and N > 1 refuses it and the viewer re-mints (60 s WS TTL, 300 s HTTP tunnel TTL, reported
  `services/remoteSessionAuth.ts:7-8`).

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
- [ ] **Owner discovery before setup.** Ticket minting is too late for three paths that act before a
  ticket exists or after it: tunnel creation checks and sends to the agent locally
  (`routes/tunnels.ts:423-424, :510-525`, reported); the native viewer tries WebRTC signalling before the
  WS fallback (`apps/viewer/src/components/DesktopViewer.tsx:1359-1372`, `routes/desktopWs.ts:2181-2202`,
  reported); host-mode tunnel navigation drops a path prefix (`routes/tunnelHost.ts:116-117, :207`,
  reported). The session-create APIs answer with the owner's slot URL and the client repeats the setup
  there (or the API runs setup on the owner through the routing module); host-mode tunnels carry the slot
  in their host or cookie, decided in the wave. Red: one two-process case per path.

**As built (#14257).** The contract is in `services/apiSlots.ts`.

- `docker/Caddyfile.prod` is unchanged. `docker/render-caddy-api-slots.sh` prints it with one route per
  slot of `BREEZE_API_SLOTS`, derived from its own `handle @api`, and prints it unchanged with none. W5a
  ships the script, runs it when the proxy starts (as `docker-compose.multi-api.test.yml` does), gives
  the proxy and every API process the same `BREEZE_API_SLOTS`, and adds a network alias so that each slot
  name resolves to its process on port 3001.
- `BREEZE_API_SLOTS` needs `BREEZE_INSTANCE_SLOT` (a listed name, 25 characters at most) and
  `BREEZE_REMOTE_TICKET_V3=true` on every API process; boot refuses anything else. A worker needs neither.
- A setup request on the wrong process is refused with the owner's slot URL, and the client repeats it
  there. Host-mode tunnels carry the slot in their host: `<tunnel id>--<slot>.<suffix>`.
- An accepted WebRTC offer names the process that took it, and the viewer posts its late ICE candidates
  there. A tunnel close is relayed to the owner, whatever the receiving process knows of its peers.

**Installed clients of an older release** ignore slot URLs and never repeat a refused request. Against a
server with slots, when the proxy picks a process that does not hold the agent (about half of the
attempts with two processes):

| Client | What happens |
| --- | --- |
| Desktop viewer, first connection | The offer fails (409). The viewer falls back to WebSocket with one ticket, which is refused (401). It shows its handshake error and stops; it does not try again by itself |
| Desktop viewer, Retry button or a dropped session | One attempt at once, then one every 3 s for 30 s, one at a time. It connects if the proxy picks the owner in one of them |
| Desktop viewer, VNC from a deep link | Works: the server builds the whole WebSocket URL, slot included |
| Desktop viewer, switch to VNC | Fails with an error (409) |
| Cached web bundle: terminal, browser VNC | The WebSocket is refused (401) |
| Cached web bundle: tunnel create, proxy connect, live session list | Fails with an error (409) |
| Cached web bundle: Network Proxy page | Refuses every slot URL of the server as invalid, in both modes, also when the tunnel itself was created on the owner |

**For W5a and W5c:** enable slots only once the release that carries these clients is the minimum
supported viewer and web bundle. `BREEZE_API_SLOTS` is the switch; the W5a release notes and W6 docs must
say so. An operator who enables it earlier sees remote sessions that fail at random for some technicians
and work after a retry or a page reload, `breeze_api_slot_routing_total{outcome="owner_named"}` rising
without the same number of repeated requests through `/i/<slot>/`, and
`breeze_remote_ticket_owner_refusals_total` rising. Reloading the web app fixes the bundle; the viewer
must be updated.

### Execution split and parallelism (W3a2)

Proxy (**Opus**), web and viewer clients (**Sonnet**) after the proxy contract is fixed.

## W3b — Move-aware teardown

As spec W3b, with a concrete protocol: **a move ends the session and the viewer starts a new one**
(fresh session id and ticket on the new owner). No lease handoff: the shared remote-session lease lives
30 s and refuses a second owner (`services/remoteWsSharedLease.ts:7-10, :87-105`, reported), and normal
teardown can make the old session ineligible for another ticket (`routes/terminalWs.ts:410-429`,
`routes/remote/sessions.ts:829-834`, reported). **Files:** `routes/terminalWs.ts`, `desktopWs.ts`,
`tunnelWs.ts`, the web and viewer reconnect paths. Red: `forced agent reconnect mid-terminal: the viewer
is back on a new session within 5 s` (W5a0). **Opus.**

**As built (#14258), API and web console.** The contract is in `services/remoteSessionMove.ts`.

- Only with `BREEZE_API_SLOTS` set. With no slots a session outlives a reconnect of its agent, as before.
- `routes/agentWs.ts` reports every end of an agent socket in the same tick. Sessions end at once when the
  socket was superseded by one on another process. Otherwise the process waits up to 10 s for the agent and
  reads its presence lease every 0.5 s: they end when the lease names another process, or when the 10 s are
  over. An agent that returns to the same process finds its sessions as they were.
- Terminal, desktop fallback and tunnel viewers get the error
  frame `AGENT_MOVED` and close code 4043 `agent_moved`. A proxied page has no socket: its row ends with
  `agent_moved`, which the page reads with its 5 s poll. Live WebRTC sessions are left alone.
- The web console then starts a new session by itself: up to 7 attempts in 60 s, the first after 1 s.
- The agent keeps its shells when its socket drops, so `terminal_stop` and `tunnel_close` go to the
  process that holds the agent now, and are repeated for 5 minutes until the agent answers that they are
  done. At most 20 are attempted at once and 5,000 wait, per process.
- **A move is noticed when the old socket ends.** An agent that closes its old socket is noticed within
  0.5 s of its new lease; one whose old socket stays open at that socket's next lease check (30 s); a silent
  one at the pong timeout (60 s after its last pong at most). A session outlives its agent by 70 s at most.

**For W5c:** the desktop viewer app does not start over by itself. Its token is good for one session, so
it shows "The connection to the device was interrupted and this session ended" and the technician starts
the session again from Breeze. That is the desktop WebSocket fallback and VNC in the viewer; WebRTC
desktop sessions go on. A drain also cannot stop the shells of a process that exits at once: their
retries end with the process, so the drain must close agent sockets early enough. An automatic restart in the viewer is a separate wave.

## W5a — Shipped multi-API topology

**Goal:** self-hosters and hosted can run `api-1..N` on one host from shipped files. After L2.

**Files:** create `deploy/docker-compose.multi-api.yml` (override: the existing `api` service stays and
becomes slot `api-1`; the override adds `api-2..N` from an anchor; every API service gets
`BREEZE_ROLE=api`, `BREEZE_INSTANCE_SLOT` and `DB_POOL_MAX=15`; the `worker` profile is switched on;
Postgres `max_connections=200`; the shared volume of W4c). Keeping `api` matters: the proxy, web and
portal services depend on its health and web SSR addresses it (`docker-compose.yml:1107-1113, 1194-1199,
1244-1247, 1262-1264, 1290-1296`, reported). The wave decides whether internal callers keep `api:3001`
(slot 1 only) or go through the proxy; `docker/Caddyfile.prod` (upstream list from
`BREEZE_API_UPSTREAMS`, default `api:3001`; `lb_policy round_robin`, active health checks on
`/health/serving` and no retries, only when more than one upstream is set (#14533, below);
`stream_close_delay` for reloads), the budget script in `--enforce` for the override. *(Superseded in
part by the as-built note below: the upstream list comes from `BREEZE_API_SLOTS` through the renderer,
and failed connections are retried.)*

Settled by #14533 (lab gate L2), first in the W5a0 test proxy file (since removed) and now in the
shipped pool; each is held by
`apps/api/src/__tests__/multiApi/proxyUpstreams.test.ts`:

- **Health check on `/health/serving`, not `/ready`.** With the database frozen, `/ready` emptied the
  pool and the proxy answered 503 to 10 of 10 requests while both processes were alive; with
  `/health/serving` (process-local, 503 once shutdown begins) all 10 were answered.
- **`round_robin` for plain requests and WebSocket upgrades.** With one process holding 6 more proxied
  agent sockets, `least_conn` sent it 0 of 40 plain requests and 1 of 8 new sockets; `round_robin`
  sent 20 of 40 and 4 of 8.
- **No retries** (as #14533 left it; changed by #14260, below). With a dial-failures-only retry
  (`lb_retries` with a never-matching `lb_retry_match`), a GET held by a process that then died was
  replayed on the other process and answered 200; without it that GET is a 502, and requests to a dead
  process fail only until its check fails (2 s interval, plus the 2 s timeout when the process hangs).

- [ ] Red: rendered-config tests: `the default compose and proxy render as today`; `the override
  renders N services with distinct slots and passes the budget`.
- [ ] Self-hosters: opt-in by adding the override file and three variables; W6 documents it as Beta.

**As built (#14260).**

- `deploy/docker-compose.multi-api.yml`, an override for the root `docker-compose.yml` only (it uses
  `extends` on that file and its bundled Postgres; `deploy/docker-compose.prod.yml` is not covered). The
  shipped `api` service stays and is slot `api-1` (network alias); `api-2` is on, `api-3` and `api-4` sit
  behind profiles of the same name; each is `BREEZE_ROLE=api` with `BREEZE_INSTANCE_SLOT`,
  `DB_POOL_MAX=${BREEZE_API_DB_POOL_MAX:-15}`, `BREEZE_REMOTE_TICKET_V3=true` and the same
  `BREEZE_API_SLOTS` (default `api-1,api-2`) and `BREEZE_AI_SLOT` (default first slot) as the proxy. The
  worker profile is on; Postgres gets `max_connections=${POSTGRES_MAX_CONNECTIONS:-200}`; the W4c volume
  `api_shared` is handed to the API image's user by a one-shot `api-shared-init`. Two to four API
  processes pass the budget script in `--enforce`; a fifth fails it until `max_connections` is raised.
- **Internal callers keep `api:3001`.** Web and portal server-side rendering reach slot 1 directly, as
  before: through the proxy the API would see the proxy as their peer, which changes the portal relay
  and HTTPS-exemption rules (a W5b question). Cost: while `api-1` is down, those calls fail as they do on
  one process today, and web and portal (and the proxy) still wait for `api-1` to be healthy at start.
  The proxy waits for slot 1 only, so a later slot that fails to start never keeps ingress down.
- **Proxy.** `docker/render-caddy-api-slots.sh` renders the shipped `docker/Caddyfile.prod` at start,
  from the same variables: with no slots it prints the file byte for byte, and a default install does
  not run it at all. With slots, every `reverse_proxy api:3001 {` (streaming, OAuth, OAuth well-known,
  the API route, the tunnel site) imports one pool of all slots, and WebSocket upgrades on the API route
  get the route's copy with a rotation of their own (`@apiUpgrade`). The pool: `round_robin`,
  `/health/serving` every 2 s with a 2 s timeout, two failures to eject and two passes to return,
  `stream_close_delay 5m` (a `caddy reload` keeps proxied sockets open for up to 5 minutes; recreating
  the proxy container still closes them), and retries for failed connections only.
- **Decision (a): retry a request whose connection failed, with upstream keep-alive off.**
  `lb_retries 2` with `lb_retry_match { expression false }`, so a request that reached a process is
  never sent again whatever its method; keep-alive off removes the replay #14533 found (with keep-alive
  on, Go's transport re-sent a held GET on a new connection, which failed to dial and was retried).
  Measured in the two-process suite, three runs each, requests in the first 6 s after `docker kill`:
  no retry 76 / 103 / 110 of about 430 failed; with the retry 0 / 0 / 0, and the held-GET case stays
  `[200, 502]` with one request on the survivor. Price: about 0.2 ms more at p50 per proxied plain
  request (0.76 → 0.93–1.05 ms, sequential, one host) and one TIME_WAIT socket per request on the proxy
  and the API process. On default Linux settings that caps one proxy at roughly 470 sustained plain
  requests per second per upstream (about 28,000 ephemeral ports over 60 s of TIME_WAIT); L2 saw about
  80 per second at 2,000 agents. L3/L4 must measure it; `net.ipv4.tcp_tw_reuse` on the proxy is the first
  remedy to evaluate. A hung process (accepting, not answering) is not helped: its requests wait until
  its check fails.
- **Decision (b): two failures to eject, as decided above.** Measured with no retry: `health_fails 1`
  45 / 36 / 34 failed requests in the first 6 s, against 76–110 with 2. With (a) a killed or restarting
  process costs 0 at either value, so 1 would buy nothing there and would drop the damping for one slow
  probe; it would help only a hung process, by about one check.
- **AI process down:** AI requests through the proxy get 502 (the pinned routes have one upstream and no
  check); everything else is served by the other process (`__tests__/multiApi/shippedTopology.test.ts`).
- **Slot lists.** The API splits `BREEZE_API_SLOTS` and trims `BREEZE_AI_SLOT` on exactly the
  renderer's characters (comma, space, tab, CR, LF), so it refuses every value the renderer refuses
  (a vertical tab, a no-break space…); cross-parser cases in `config/caddyApiSlots.test.ts` and, under
  BusyBox in the stock proxy image, `scripts/check-api-slot-routing.sh`.
- **Test stack.** `docker/docker-compose.multi-api.test.yml` is now a third layer on the shipped override
  and adds only ports, names, a model stub and restart policies; `docker/Caddyfile.multi-api.test` is
  gone. The two-process suite therefore runs the shipped override and the shipped proxy file.
- **Lab gate L2 is partial for this topology.** It ran on the W5a0 test proxy before #14533 and this
  wave; it is re-run on the shipped override (N = 2 and 3), which now also measures the retry's cost.
- **Release ordering.** Slots may be enabled only after the release carrying slot-aware viewer and web
  clients is the minimum supported (W3a2). The override sets V3 tickets on, which every process of that
  release reads.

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
list includes every `api-*` and the version-parity assertion covers them). The drain window (default 5
minutes) is longer than the containers' stop grace (`stop_grace_period: 90s`, `docker-compose.yml:1186`,
verified; the production file sets its own, reported `deploy/docker-compose.prod.yml:1104`): deploy
tooling starts the drain through the API before stopping the container, and the stop grace is raised in
the multi-API override only. **Opus.** Lab: L2d.

**As built (#14262).**

- **Trigger.** `POST /ops/api-process/drain {windowMs?, force?}` (default 300 s), `POST
  /ops/api-process/cancel`, `POST /ops/api-process/shed {count}`, `GET /ops/api-process/drain`, mounted
  only with `BREEZE_API_SLOTS` set
  (`routes/apiProcessDrain.ts`). Deploy tooling runs `node dist/scripts/api-drain.cjs drain --wait` inside
  the container it drains (`docker compose exec`). Authentication: the deployment secret
  `BREEZE_API_DRAIN_TOKEN` (32+ characters, refused at boot otherwise) as a bearer, compared in constant
  time, only on a request whose TCP peer is the container's loopback and that carries no forwarding
  header. No user, API-key or tenant credential is read; anything else gets a 404, and with no token set
  the routes answer 404. Every POST that reaches the token check writes an audit row (system actor, org
  NULL, `api_process.drain` / `api_process.drain_cancel` / `api_process.shed`). FORCE_HTTPS lets exactly
  these loopback calls through. A body that is not JSON is a 400.
- **Guard and undo** (fix round after review). Each process publishes its `/health/serving` status in the
  live-instance registry (hash `api-instance-serving`, generation-ordered) on the existing refresh. A
  drain is refused (409 `last_serving_process`) unless another live process in another slot serves, read
  and claimed in one Redis script; a Redis error refuses it (`serving_state_unknown`); `force` overrides
  and is audited. `cancel` stops a drain, finished or not, or a shed; the process serves again.
- **Sequence** (`services/apiProcessDrain.ts`): `/health/serving` answers 503 `draining` at once
  (`/ready` is unchanged); nothing closes for 6 s (two failed checks at 2 s plus one in flight); then each
  second a batch gets `{"type":"drain","reconnectWithinMs":10000,"reason":"api-drain"}` (counted only
  when the socket was OPEN and the write did not throw) and a 1001 close. Batches spread the sockets over
  the window and never exceed half of the other slots' agent upgrade rate at level 0
  (`0.5 × (slots − 1) × BREEZE_ADMISSION_WS_RATE_PER_SEC`); when that binds, the drain overruns the
  window. Agents with a remote session here go last; their sessions follow the W3b move rules unchanged.
  Late arrivals are admitted, never refused, and drained on the next tick. Old agents get the same close.
- **#9520.** A drained socket's close leaves the offline flip to the offline detector (the admission
  deferral path; the lease is still released at once), so a drain writes no device offline and has no
  DB burst of its own that could raise admission. Without this every device of a rolling deploy flapped
  offline and fired its `device.offline` effects; a restart on main does not.
- **SIGTERM with slots** (`index.ts`): a running drain finishes first (up to 300 s, while the process
  still holds its relay shard and registry entry), then every socket left is closed at once with a
  window the others can absorb (`remaining / safe rate`, 10–600 s), before the HTTP drain and the
  database close: no WS handler starts against a closed pool. The multi-API override's stop grace is
  7 minutes. With no slots, shutdown is main's.
- **Rebalance onto a returned process: `shed`.** One bounded pass: the process stays in rotation and
  closes `count` of the sockets it held when asked, once each, paced the same way (all slots take them).
  The runbook reads each slot's count and sheds `count − min` from each, one at a time; round robin
  spreads them. Rejected: least-connections for upgrades (concentrates a kill storm on one survivor,
  L2's finding), continuous shedding toward a target (re-closes returners), automatic balancing (a
  timer and cross-process counts).
- **#14378 items 1–2 not fixed here:** both need a migration (out of this wave). The runbook boots one
  process at a time and waits for it to serve, so two versions never boot together through it; a plain
  `up -d` of every slot still can, and the runbook says so.
- **N = 1 differences:** none. No slots: nothing installed or mounted, `/health/serving`, FORCE_HTTPS,
  the close path and shutdown are main's (`routes/apiProcessDrain.test.ts`, `middleware/security.test.ts`).
- **Simulator:** honours a real `drain` frame (`ws.go`); `storms/rolling-deploy-drain.json` is L2d's
  storm (#8641).

## W5e — Connection pooler

At the approved timing (A D6). Transaction mode; `max_prepared_statements` above 0 because agent auth
prepares its lookup even with `DB_AUTO_PREPARE` off (`middleware/agentAuth.ts:784-802`, verified;
A§7.2 cited `:767`); migrations, the predicate pass and W4f's boot lock keep direct connections; the backend
pool rule from "Pool lanes with N processes" item 7; the abandoned-slot reclaim behaviour behind a
pooler is measured at L3 (A§13). On an install where a pooler already sits in front of Postgres (hosted
may; not checked), this wave validates that pooler instead of adding one: its server connections count
in the budget rule, and the agent auth lookup needs its prepared-statement support. **Opus.**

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

## Advisor review

One independent read-only review (Codex `gpt-6.3-astra`, `xhigh`) of the draft, asked for ordering
errors, missed per-process state, WebSocket and affinity assumptions, BullMQ and Redis assumptions,
connection arithmetic and rollback hazards. Its code claims were checked before adoption; the ones the
author re-read are marked verified above, the rest reported.

**Adopted:** W3b and corrected PR-E as L2 prerequisites, and the drain criterion moved to L2d; the first
live second API moved from R-b to R-c (now Gate B D7); the temporary W2c allowlist entry for the await; keeping `api` as slot 1 in W5a;
five missed state items (legacy MCP SSE queues, script-library categories, backup readiness hysteresis,
dev push downloads, portal state outside production) and the script-builder and add-in AI paths;
epoch-ordered lease fencing instead of a registry-miss takeover, and fenced close side effects (W2a);
the `send_failed` outcome and the fast-path check (W2b); owner discovery before setup, V3 ticket
intake, reader-first ticket rollout and a new-session protocol for moves (W3); a W4b design that keeps
fields until evaluation succeeds; the cross-process upload lock, stable schedules and an opt-in shared
volume (W4c); a Redis owner claim for AI sessions with affinity as an optimization only (W4d); the
effective-reserve check, the extra transient connection openers and the worker-overlap column (W5p);
drain longer than the stop grace (W5c); Redis subscriber counts in L2.

**Disagreements (both positions):**

1. **Side-connection allowance.** Review: four side connections is not a proven peak; the transient
   openers can overlap. Plan: keep s = 4 as the planning allowance and raise it only on L2's measured
   peak, because every 2 added per process moves the 16-process topology by about 48 connections on an
   unmeasured guess. Both agree the budget script must take s as a parameter.
2. **Dev push downloads.** Review lists them as state to fix. Plan classifies them `per-process-ok`
   with a stated single-API requirement: a development feature, off in production builds (not checked:
   how it is gated in production).
3. **Script-library categories.** Review lists them as state to make shared. Plan recommends deleting the
   deprecated routes (Gate B D3) rather than persisting them.

## Gate B decisions (approved 2026-12-16)

The owner approved the plan with every recommendation as written.

| # | Question | Decision | Waves |
|---|---|---|---|
| D1 | Shared storage for screenshots, uploads and AI transcripts on one host | A named volume shared by the API containers, opt-in in the multi-API override; object storage only at W5d | W4c, W5a0, W5a, W5d |
| D2 | AI session control, attach and helper callbacks | A Redis owner claim per session and cross-process waiters to the owner; console cookie affinity only as an optimization for attach and the stream | W4d |
| D3 | In-memory integration settings and script-library categories | Delete the write routes and have readiness read real integration state, after confirming no shipped UI writes them (otherwise stop and amend) | W4e |
| D4 | Shipped `max_connections` | Default stays 100 for the single container; the multi-API override sets 200 | W5p, W5a |
| D5 | `DB_POOL_MAX` for each API container in the override | 15, confirmed at L2 | W5p, W5a, L2 |
| D6 | `multi-api` CI job | Non-blocking and path-filtered on PRs, nightly on `main`, blocking in the merge queue after two stable weeks | W5a0 |
| D7 | First live second API | A hosted region, after L2, on a release carrying R-c | L2, R-c |
| D8 | If L1 fires the contingency rule | Decide on the L1 numbers; default is no ingest role | L1, L1b, C1 |

## Recorded alternative, not evaluated

A message broker (for example NATS or MQTT) owning agent connections was not weighed by either spec or
either independent review. It would replace the fencing, relay and waiter waves (W2a–W2d, much of W3),
at the cost of a new required service for every self-hosted install, a new agent transport on every
device and a rewrite of the agent socket auth path. The per-process state waves (W4a–W4f) are needed
under either design. The owner accepted this plan with the alternative noted.

## Unverified items (each wave confirms before relying on it)

- Whether `services/agentCommandRelayEvict.ts` calls the unfenced clear (W2a).
- Caddy parse-time env substitution into several upstreams (W5a0, W5a).
- The ticket mint routes for tunnels and the web and viewer client paths that open sessions (W3a1,
  W3a2).
- The re-evaluation processor's location (W4b).
- The AI SDK transcript directory (W4c).
- Side connections open at once, peak permits per lane, Redis connections per process (L2).
- Lines marked "reported" above.
