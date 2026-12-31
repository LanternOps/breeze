---
tracking_issue: LanternOps/breeze#13883
---
# Agent hot path: cut per-request query cost

Driver: #13031 (a 2,200-device self-hosted install where the single API process is near one core).

## Findings (2026-12-12, CPU profile of the API at 200 simulated agents, commit 407f47a2f6)
- drizzle-orm is 21.6% of busy API main-thread CPU; about 70% of that is rebuilding SQL text at execute time.
  Socket writes are 17%, about three quarters of them from postgres.js.
- No drizzle query is server-prepared: the postgres-js session passes `prepare: name !== undefined`, and nothing calls
  `.prepare(name)`. A parameterised statement is therefore Parse + Describe, wait, Bind + Execute: two exchanges.
- A steady heartbeat is 3 transactions and 22 statements (11 transaction plumbing, 11 business). 17 send identical SQL
  text every call; 5 vary in shape. Building them costs about 1.3 ms of CPU per heartbeat on a fast core; a prepared
  query's per-execution work is about 0.03 ms.
- A drizzle prepared query is bound to the session that created it. One created from the root `db` would run on a pooled
  connection OUTSIDE the request transaction: no RLS settings, no row lock. A prepared query must be created from, or
  re-bound to, the transaction that executes it.

## Waves
- W01 Prepare the agent-auth device lookup inside its transaction; measure Parse/Bind counts on the wire.
- W02 A hot-statement helper that takes an EXPLICIT transaction (the security-context prologue runs before the request's
  transaction is registered in AsyncLocalStorage; command claim uses its own `tx`). Prologue as two fixed templates (with
  and without `statement_timeout`), keeping both deadline checks and the literal `select set_config('breeze.` prefix that
  wedged-backend reclamation matches. Stop parsing env on every transaction in the two db getters.
- W03 Heartbeat shape-stable statements onto the helper, one at a time, each with an EXPLAIN under
  `plan_cache_mode = force_generic_plan`. Constants that select a partial index stay inline (the command claim's status).
- W04 Design for the shape-varying heartbeat statements: one typed array bind per list (not per-element expansion); the
  device UPDATE's omitted-column versus explicit-NULL semantics need their own design.
- W05 Other agent routes by weight.
- W06 Rate limiter Redis round trips and request-path logging.
  Measured 2026-12-13 (#13889) on main with the real-Postgres + real-Redis hot-path test, steady state, counted by
  wrapping ioredis `sendCommand` (a pipeline or MULTI is one round trip). Now pinned in
  `agentHotPathQueryBudget.integration.test.ts`:

  | Path | Commands / round trips |
  |---|---|
  | Agent auth, every HTTP agent route | 31 / 7 |
  | `POST /heartbeat` (agent auth + route, policy-cache miss) | 46 / 22 |
  | `PUT /eventlogs` | 52 / 12 |
  | Other simulator routes and the HTTP command result | 31 / 7 |
  | WS pong / WS command result | 1 / 1 and 0 / 0 |

  Agent auth's seven round trips: credential-lookup source charge, per-(agent, source) bucket, per-agent bucket, org
  device-count read, per-org bucket, tenant-state read, source refund. Each bucket's MULTI/EXEC already goes out as one
  write. The seven round trips come from buckets that depend on each other (a refused request must not charge the next
  bucket) and sit in different Cluster slots, so they cannot share a script or a round trip without renaming keys.
  A single-EVAL version of the bucket was built and dropped (#14007): it saved commands, not round trips, and its CPU
  saving was unmeasured. A cached-script version (EVALSHA through ioredis `defineCommand`) is worth reconsidering only
  with a matched-load comparison that shows at least 2% lower API CPU per request, no material Redis CPU increase and no
  p99 regression, plus a capability probe so older or restricted Redis servers keep the MULTI path.
  `requestPathLogger.ts` builds and prints two lines per request and discards nothing; left alone.
- W07 Bounded automatic preparation (merged in #13931).
- W08 Perf lab runs with the flag on (merged in #13939).

W02–W05 were cancelled as superseded by W07.

## Not planned
- Preparing every query globally: the driver never deallocates, so the per-connection statement cache is unbounded, and
  PgBouncer transaction pooling needs `max_prepared_statements > 0`.
- Folding the heartbeat's third transaction into the second: it would hold the device row lock and a pooled connection
  through Redis calls.
- Skipping the command claim when the revalidation read is empty: an empty result does not prove the claim is a no-op.
- Upgrading to drizzle 1.0 while it is a release candidate.

## Gates
- Every wave: the nightly 200-agent gate improves or holds.
- Waves that touch tenancy or agent auth get full rigor and one review round.
- A moved statement must keep the budget test's SQL-text matchers matching; a matcher that silently matches nothing is a
  test bug, not a pass.
