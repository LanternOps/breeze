# Health probes

Breeze exposes process liveness separately from admission readiness:

- `GET /health` and `GET /health/live` report that the API process is alive.
- `GET /ready` and `GET /health/ready` are identical admission aliases backed
  by one evaluator. They require the database, Redis, and every required queue
  consumer to be runnable.
- `GET /health/serving` reports that the API process takes new requests: 200
  (`{"status":"ok"}`) once boot has finished starting its workers
  (`initializeWorkers()`), whether or not the agent command relay consumer
  started there. Otherwise 503: `starting` before that (the server listens
  first), `draining` from an operator drain until the process restarts or the drain is
  cancelled (only with `BREEZE_API_SLOTS` set, #14262: the proxy ejects it
  before its agent sockets close), `shutting-down` from the moment shutdown begins. Nothing else: it
  checks nothing outside the process, and not the relay consumer. An earlier
  version also answered `unavailable` while the consumer was down with
  `BREEZE_API_SLOTS` set; after a Redis outage every process shared at boot
  that took every process out of the rotation for good (#14533 round 3).

  Instead, with `BREEZE_API_SLOTS` set the relay consumer restarts itself: when
  it is not running (its start failed, boot skipped it because Redis was down,
  or another consumer took its shard) the process starts it again, waiting
  1 s and then doubling up to 30 s between failed attempts, and only while
  Redis answers. A lost shard is claimed again with `SET NX`, so a live owner
  keeps it. Each process logs once per transition (`relay consumer is not
  running`, `relay consumer is running again`) and reports
  `breeze_agent_command_relay_consumer_running` (1 or 0; always 0 on a
  worker-role process). With no slots set nothing restarts, as before.

A stopped, Redis-disconnected, missing, or initialization-failed required
consumer removes the API from admission while the liveness endpoints remain
available.

## Which probe goes where

The deploy admission gate (`scripts/prod/deploy.sh`) and any external load
balancer use `/ready`. Both can withhold traffic from an API whose workers are
not attached without stopping anything else from running.

**A proxy with more than one API upstream health-checks `/health/serving`,
not `/ready`** (#14533; the shipped multi-API override
`deploy/docker-compose.multi-api.yml`, whose proxy file, `docker/Caddyfile.prod`,
`docker/render-caddy-api-slots.sh` renders for the slots, #14260). The
proxy should take a process out of the rotation only for a fault of that
process: it is not alive, or it is shutting down. `/ready` measures what every
process shares (the database, Redis, the queue consumers), so one
shared fault fails it on every process at once and the
proxy, with no upstream left, answers 503 itself. Lab gate L2 measured that at
2,000 agents on two processes: the readiness database probe queued behind agent
work and missed its timeout everywhere, and about 47 % of console requests got
the proxy's 503, where one process with no health-checking proxy kept the
console answering. Freezing the database in the two-process suite reproduced
it: with `/ready` 10 of 10 requests through the proxy were the proxy's 503, with
`/health/serving` all 10 were answered (the suite asserts the second;
`apps/api/src/__tests__/multiApi/proxyUpstreams.test.ts`). A shared fault is the API's to answer,
request by request (pool lanes, admission), not the proxy's to turn into a
total outage.

`/health` and `/health/live` cannot stand in: after `server.close()` a
connection the proxy already holds is still served through the shutdown drain
(`SHUTDOWN_DRAIN_MS`, 5 s), and they answer 200 on it. `/health/serving`
answers 503 on it, so the proxy stops sending new requests there. It is
unauthenticated and says nothing beyond its one-word status. Like the
other probes it is exempt from the HTTPS redirect and, on app hosts, from the
per-address rate limit (the proxy probes every upstream every few seconds from
one address).

Two failed checks take a process out and two passed checks bring it back (the
decision on #14260). Caddy keeps those counts per upstream address, shared by
every `reverse_proxy` handler that checks it (six in the test proxy, each
checking every 2 s with a 2 s timeout), and resets them only when a handler
changes state. So they are not two consecutive checks of one handler: a dead
process collects its two failures from any two checks, about one interval
after it dies (plus the timeout when it hangs), and a returning one its two
passes the same way. Until a handler takes a dead process out it still picks
it, and those requests fail with 502: the proxy retries nothing. Retrying only dial failures would still replay a GET that
reached a process: on a kept-alive connection Go's transport re-sends a GET
whose upstream closed before answering, that re-send fails to dial, and the
proxy retries the dial failure on another process. Agents retry on their own.

**The `api` container healthchecks `/health`, not `/ready`.** Compose offers a single
dependency condition, `service_healthy`, and it gates STARTUP: `caddy`, `web`
and `portal` all declare `depends_on: api: condition: service_healthy`. A
readiness probe in `healthcheck:` therefore turns an admission signal into a
hard startup dependency — on a first boot or a full recreation, a required
consumer that cannot attach leaves the API unhealthy, Compose abandons the
operation once the grace period expires, and `caddy` never starts. That
converts an internal worker fault into loss of ingress for the entire fleet,
which is strictly worse than the degraded background work the readiness signal
was meant to describe. An ordinary reboot is unaffected (the engine restarts
existing containers under their restart policy without re-applying the
dependency gate), and `deploy.sh` force-recreates `caddy` with `--no-deps`
before the full-stack command, so the exposure is first boot and full
recreation — narrow, but the failure mode is total.

The external admission check asserts an **unredirected HTTP 200 with
`"ready":true` in the body**, not merely a non-4xx response. `curl --fail` only
fails at status >= 400, so an authenticating proxy that covers `/health` but
not `/ready` answers with a 302 to its identity provider and the probe passes
without ever reaching Breeze.

**The optional `worker` container (Compose profile `worker-split`) healthchecks
`/health/ready` — its own, served by `dist/worker.cjs` on the container's
`API_PORT`.** That is safe only because nothing declares `depends_on: worker`:
an unhealthy worker container only shows `unhealthy` in `docker compose ps`
(Compose does not restart a container for failing its healthcheck), gates no
other service's startup, and `scripts/prod/deploy.sh` runs `compose up -d`
without `--wait`, so the deploy gate is unaffected.
`productionReadinessWiring.test.ts` asserts all three halves — the probe path,
the zero-dependents condition, and the absence of `--wait`. The worker's
verdict is the same continuous consumer-readiness rule as the API's, scoped to
the consumers the `worker` role starts (`BREEZE_ROLE`) with flag-gated
consumers (`EVENT_DISPATCH_MODE`, `BREEZE_AI_AGENTS_ENABLED`,
`AUDIT_CHAIN_VERIFY_ENABLED`) declared optional when off. The abuse-signals
consumer is required when either abuse signals or partner trust is enabled.
See `docs/deploy/worker-split.md`
for the rollout runbook that reads it. The deploy admission gate probes the
public API hostname only — it proves the `api` container's readiness for its
configured role, not the worker's.

## The readiness database probe and the request pool

`/ready`'s two database checks (`select 1`, then the read-only probe) run in
one system context that takes ONE pool permit on the interactive lane, so they
never queue behind agent or background work (#14533). A process holds at most
one such permit. The probe is bounded end to end:

- On the server, its transaction sets `statement_timeout` and
  `idle_in_transaction_session_timeout` to `READINESS_PROBE_TIMEOUT_MS`,
  locally.
- On the client, the permit's acquisition is bounded by
  `READINESS_PROBE_TIMEOUT_MS`, and the whole transaction (acquisition, BEGIN,
  both checks, COMMIT) by twice that. When the transaction has not settled by
  then (a hung BEGIN, query or COMMIT), the evaluator reports `db` not ready,
  the probe's backend is terminated and the permit is released at once. The
  terminate goes through a separate connection and is conditional: the probe
  reads its pid, its backend's start time and its transaction's start time
  first thing, and only a backend that still matches all three is signalled,
  so a reused pid or a connection already running other work is never ended.
  It is skipped when `DB_WEDGED_BACKEND_RECLAIM_DISABLED` is set, and when the
  transaction start is unknown (`track_activities` off); the server's own
  timeouts then end the session.
- Until that abandoned transaction has ended, no further database probe
  starts: each evaluation reports `db` not ready at once, without a
  connection. A database that hangs therefore holds at most one abandoned probe
  connection per process. The next evaluation after it ends runs a fresh probe.
  If the database cannot be reached at all, or the probe hung before it could
  read its identity (a hung BEGIN or prologue, so nothing is terminated), the
  abandoned connection ends with the server's timeouts or TCP keepalive, and
  `/ready` stays not ready until then.
- `/ready` reports the database ready only after the probe's COMMIT
  succeeded.

The answers are otherwise unchanged: a database that is down or read-only
reports as before. On one process the changes are that the probe no longer
waits behind background work for a permit, and that a database whose
transactions do not complete within twice the probe timeout is not ready.

## Read-only database

A database can answer reads while rejecting every write (SQLSTATE 25006): a
managed provider sets `default_transaction_read_only = on` when its storage
fills, or `DATABASE_URL` points at a standby. Readiness probes
`transaction_read_only` after `select 1` succeeds and reports it as its own
cause: 503, `"dbReadOnly": true`, `"reason": "db-read-only"`. `/health` stays
200 and the API keeps serving reads (#11731).

Startup follows the same rule. With every migration in this image already
applied, `autoMigrate` only reads (the `breeze_app` grant refresh is skipped
until the next writable boot) and the API starts. With a pending migration, a
fresh database, or an unseeded one, it exits with a `ReadOnlyDatabaseError`
that names the read-only condition and what startup needed to write, instead
of the raw `cannot execute CREATE TABLE in a read-only transaction`.

With `BINARY_SOURCE=local` (where a binary-sync failure is fatal at boot),
binary sync on a read-only database only reads. It compares the binaries
volume with `agent_versions`. When everything is registered it writes nothing.
When a row would change, it logs one warning, sets `"binarySyncPending": true`
on `/health/ready` (informational; `ready` is unaffected) and re-checks every
60 s. The first check that finds the database writable runs the normal sync and
clears the flag.

With `BINARY_SOURCE=github` (where a binary-sync failure is not fatal), a boot
sync whose writes the read-only database refuses waits the same way: one
warning, `"binarySyncPending": true`, a check every 60 s, and the sync runs
again once the database accepts writes (#11741). Before this it re-synced only
on the next restart. If that later sync fails on the network, it moves to the
bounded network retry; a network retry that reaches a read-only database waits
for writes instead.

Shutdown stops all of these retries, including the deferred worker-startup
writes below, so none runs against a closing pool.

Sessions opened while the database was read-only keep that default after it
becomes writable (`ALTER DATABASE ... SET` applies at session start). Each API
and worker process watches for this (#11741): once a pooled session reports
read-only, it checks a fresh session every 30 s (every 5 min once the
database has been read-only for 30 min, so a standby stays cheap), and when that one accepts
writes it terminates the idle request-pool sessions opened before that moment
(same role, same database, the pool's `application_name`). The pool reconnects
them with the current default. Busy sessions are left alone and handled on a
later pass once idle. After 35 minutes the pool's own `max_lifetime` has
retired any that are left.

Worker initializers that write at startup (the CIS check catalog seed, the
patch-settings repair) log one warning on a read-only database, start their
worker anyway, and retry the write every 60 s until the database accepts it.
An enabled built-in extension (`BREEZE_WORKSPACE_ENABLED`) loads from the state
the last writable boot recorded: its migrations are only verified, and
`installed_extensions` is not updated until the next writable boot. A pending
extension migration or a first boot still exits with a `ReadOnlyDatabaseError`.

While the database is read-only, each log source writes one line per minute
for SQLSTATE 25006, with a count of what it suppressed, instead of a stack per
failed write.

## Recurring jobs

BullMQ keeps the schedule of every recurring job in Redis only, and a worker
registers it once, at its start. Each API and worker process therefore looks up
the schedules it registered itself every 30 s (`services/jobSchedulerLoss.ts`,
#13592) and registers a missing one again by repeating the worker's own call.
After a `FLUSHALL`, or a Redis that came back empty, all of them are back within
40 s of Redis answering. A cron run whose time passed meanwhile is not made up.

It does not touch a schedule that a process removed on purpose, and leaves one
that a starting process is replacing to that process for 10 minutes. A schedule
that a person deletes in Redis comes back: use the job's switch instead.

Where to look:

- **Log**, `[jobSchedulerLoss]`: one line per loss with the names of the jobs.
  With `[CRITICAL]` when a schedule is still missing after three attempts, once,
  and another line when all are back. The same mark, once, on a job that Redis
  never took from this process, for example because an environment variable holds
  a pattern without a date. That fails the start of its worker, as it always
  did, and does not end the process.
- **`/ready`** (`/health/ready` on the worker): 503 with `workers-pending` and one
  more `unavailable` in `consumerSummary` from that third attempt until all are
  back.
- **`/metrics`**: `breeze_job_schedules_registered`, `breeze_job_schedules_missing`
  and `breeze_job_schedules_restored_total`, per process. The alert
  `BreezeRecurringJobsMissing` fires after 15 minutes.

After ten failed attempts, about 5 minutes, a `worker`-role process may shut down
the normal way with exit code 1, and `restart: unless-stopped` starts it again
with new connections. It does so only if a new connection to Redis can run a
script that writes; otherwise a new process would fail the same way, and this one
keeps trying. It ends once, again after 30 minutes, again after 2 hours, then not
before a day has passed, and never two processes within 10 minutes. A line with
`does not end itself` says why not. The `api` and `all` roles never do this,
because they also serve the console and the agents. Docker does not restart a
container for a failed health check.

The maximum supported readiness failure and recovery visibility threshold is
10 seconds. `READINESS_CACHE_TTL_MS` defaults to 4,000 ms and
`READINESS_PROBE_TIMEOUT_MS` defaults to 3,000 ms. The API constrains the probe
timeout to 100–5,000 ms and the cache TTL to what the database probe deadline
(twice the probe timeout) leaves of the 10,000 ms bound: cache TTL + 2 × probe
timeout ≤ 10,000 ms. A larger TTL is clamped, with a warning at start-up; at a
5,000 ms probe timeout nothing is cached. Before #14533 the TTL default was
5,000 ms, and a configured `READINESS_CACHE_TTL_MS=5000` now runs as 4,000 ms.
Consumer lifecycle transitions also invalidate the cache, so they normally
appear sooner; the published threshold covers a cached verdict and one bounded
evaluation, whose longest part is the database probe.

Public readiness responses contain compatibility booleans and aggregate
consumer counts only. Consumer names, queue names, endpoints, transition
timestamps, and internal errors are intentionally not exposed. The worker
container's `/health/ready` follows the same rule. When its evaluator runs,
the body carries the same fields plus `role: "worker"`, and a 503 adds a
single `reason` of `db`, `db-read-only`, `redis`, or `workers-pending`. Three 503s bypass the
evaluator and carry only `{ "ready": false, "reason": ... }` with none of the
other fields: `shutting-down` (SIGTERM received), `migrations-pending` (schema
parity not yet confirmed), and `db` when the evaluator itself throws.
