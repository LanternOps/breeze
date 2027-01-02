# Perf gate

A regression gate for what an agent costs the API (scaling W07, #8146). It runs the Go agent simulator ([`../agentsim/`](../agentsim/README.md)) against a lab stack, samples the API, Postgres and Redis while the simulator runs, reduces the result to one KPI record, and compares it with a committed baseline.

## What it measures

Three KPIs are gated, all over the simulator's steady window:

- **`agentCostCpuMsPerAgentMin`**: API process CPU-ms (change in `breeze_process_cpu_seconds_total`) divided by the window's agent-minutes.
- **`heartbeatP95Ms`**: p95 latency of `POST /agents/:id/heartbeat` from the simulator's report. This is the client-side figure; it includes queueing before the handler, so it is higher than the dashboard's server histogram.
- **`dbTxPerAgentMin`**: change in the stack database's `xact_commit` divided by agent-minutes.

Rules:

- A KPI regresses when it is worse than the baseline by more than 15% **and** by more than an absolute floor: 2 CPU-ms (agent cost), 10 ms (heartbeat p95), 0.25 tx (DB intensity). The floors stop a small wobble on a small number from reading as a regression.
- Improvements never fail. A KPI more than 15% better prints `consider re-baselining`.
- If the first run regresses, the workflow runs once more and fails only if the confirm run regresses on at least one of the same KPIs.
- The comparator does not look at the simulator's request mix: it checks the three gated KPIs plus hardware, stack and profile name. Since #13617 the simulator polls like a current agent by default (`--cadence-profile current`), which lowers the mix from 5.2 to 2.5 requests per agent-minute. Expect the gated KPIs to read lower than the committed baseline (reported as `improved`, never a regression) until the baseline is re-recorded from a real run. `--cadence-profile legacy` reproduces the older mix.
- An invalid run exits 2 instead of passing or failing on percentages. Causes: the simulator's acceptance check failed; a gated KPI is missing or not finite; `agentMinutes` is 0; a window edge has no good sample within 30 s, or the window has a gap of more than 30 s without one (the API was not observed); a counter went down inside the window (a restart); the report schema is not `breeze.agentsim.report/v1`; the hardware fingerprint is incomplete; or the hardware fingerprint (`cpuModel`, `cpus`, `memGiB`), `baselineGrade`, stack profile or role, or profile differs from the baseline.

Idle CPU, p50/p99, request mix, event-loop and pool figures, and the Redis figures below, are recorded in the record for reading but are not gated. Idle CPU leaves out the first 30 s of the idle sample, which still holds boot work.

### Transactions by context label (informational)

The API counts each top-level database transaction it opens in `breeze_db_contexts_total{label,scope}` (`apps/api/src/db/dbContextCounts.ts`). A context nested inside an open one and a savepoint are not counted, so the sum tracks the API's share of `xact_commit`; transactions opened by anything else (workers in other containers, migrations, psql, the sampler's own query) show up in the remainder. Labels are the static names passed at the call sites, `unlabelled` when a call site passes none; there are at most 500 distinct labels per process and later ones count as `other`.

`sample.sh` writes the counters beside the samples as `samples.contexts.csv` (`ts,label,scope,count`). `cli.mjs build --contexts` turns them into two extra `kpis` fields:

- **`dbTxByLabel`**: the top 15 labels by rate, transactions per agent-minute, summed across scopes.
- **`dbTxUnattributedPerAgentMin`**: `dbTxPerAgentMin` minus the sum over **all** labels. It is reported as is, also when negative (more contexts counted than commits seen) or large.

`compare` adds a table to the step summary: when the baseline record has `dbTxByLabel`, the labels that moved most against it; otherwise the candidate's own top labels. Neither field is gated, a baseline without them is not an error, and when the breakdown cannot be produced (a counter that went backwards, a missing or unreadable sidecar, no rows sampled) the record omits it and says why in `notes` (`dbTxByLabel omitted: ...`) instead of failing the run. "Unattributed" means not counted by the scraped API process: it also holds commits from other containers, migrations and ad-hoc sessions. Each record lists only its top 15, so a label outside one list reads as 0 there.

### Redis (informational)

`sample.sh` also reads Redis with one `INFO server cpu memory commandstats` call per sample to the stack's `redis` container, so a run records the Redis load next to the API and Postgres (#13655). The call runs after the API sample and is cut off after 5 s (6 s with the forced kill), so a slow Redis delays the next API sample by at most that, inside the 30 s gap limit at the default 10 s interval; `run-perf.sh` waits 6 s longer after the window so the last sample still lands after it. Redis rows carry the time the call started. A failed call is logged to stderr. Sampling Redis needs `timeout` (or `gtimeout` from Homebrew coreutils on macOS); without it Redis is not sampled. It uses `valkey-cli` or `redis-cli`, whichever the image has, and the same fields exist on Redis and Valkey, so the sampling works on either. Two sidecars are written beside the samples:

- `samples.redis.csv` (`ts,engine,cpu_seconds,used_memory,used_memory_rss,maxmemory,ok`): `engine` is `server_name` (`redis` when absent) and its version (`redis-8.12.0`, `valkey-9.2.1`). `cpu_seconds` is user plus system time of the server and its fork children (AOF rewrite, RDB save). A failed call writes `ok=0` with `NaN`.
- `samples.redis-commands.csv` (`ts,command,calls,usec`): one row per `INFO commandstats` entry. Calls that are not agent load are counted there too: the sampler's `INFO` (plus `AUTH` when the stack sets a Redis password) once per sample, and the compose healthcheck's `AUTH` and `PING` every 10 s.

`cli.mjs build --redis <csv> --redis-commands <csv>` adds `kpis.redis` over the steady window:

| Field | Meaning |
|---|---|
| `engine` | Engine and version at the last sample in the window |
| `cpuMsPerAgentMin` | Redis CPU-ms per agent-minute, the same unit as `agentCostCpuMsPerAgentMin` |
| `usedMemoryMaxBytes`, `usedMemoryRssMaxBytes` | Highest `used_memory` and `used_memory_rss` sampled in the window |
| `maxmemoryBytes` | The largest `maxmemory` seen in the window (0 means no limit) |
| `callsPerAgentMin` | Commands per agent-minute, all commands |
| `commands` | The top 15 commands by server time: `callsPerAgentMin` and `usecPerCall` for each |

Nothing here is gated or compared with the baseline. As with the context breakdown, a Redis restart, a window edge without a good sample, a gap of more than 30 s or an unreadable sidecar drops the field and says why in `notes` (`redis omitted: ...`), and the run stays valid. A problem with the commandstats rows alone, such as a `CONFIG RESETSTAT` mid-run, drops only `callsPerAgentMin` and `commands` (`redis.commands omitted: ...`).

## Files

| File | Purpose |
|---|---|
| `run-perf.sh` | One measured run: stack up (dev images rebuilt from the checkout, `wt-stack up --rebuild`, so a persistent runner never measures an image from another commit), lab setup, idle sample, simulator under the sampler, acceptance check, hardware fingerprint, KPI record, stack down |
| `storm-measured.sh` | Decides whether a failed storm report measured anything (every fault fired, every event ran its window, every failing gate has data); the workflow keeps only such a miss warn-only |
| `sample.sh` | Every 10 s, scrapes `/metrics/scrape` inside the API container and reads `xact_commit` from Postgres into a CSV, plus the per-label `breeze_db_contexts_total` counters into `<name>.contexts.csv`, and Redis CPU, memory and commandstats into `<name>.redis.csv` and `<name>.redis-commands.csv` |
| `kpi.mjs` | Pure record builder and comparator (no I/O) |
| `cli.mjs` | `build` and `compare` subcommands over the files |
| `inject/slow-heartbeat.patch` | A deliberate 30 ms busy-wait in the heartbeat handler, for the self-test |
| `baselines/` | Committed baselines ([policy](baselines/README.md)) |
| `fixtures/`, `*.test.mjs` | Test inputs and tests |

## Run one locally

```bash
load-tests/perf/run-perf.sh --profile smoke --out-dir /tmp/perf-smoke
```

`smoke` is 20 agents for about 5 minutes. `nightly-200` is 200 agents for about 23 minutes plus stack up and down. Output: `kpi.json`, `agentsim.json`, `samples.csv` and its `.contexts.csv`, `.redis.csv` and `.redis-commands.csv` sidecars (the same for `idle.csv`), `hardware.json`, `stack.json`.

The script needs no root `.env`. It generates a throwaway one with random secrets, uses it for the stack and deletes it on exit. If a root `.env` exists that it did not generate, it refuses and exits 2, because that file may hold real provider keys. On exit, including a cancel or job timeout (TERM/INT/HUP), it stops the simulator and the sampler, runs `pnpm wt-stack down` and removes `agentsim/.state`. If `down` fails, the run exits non-zero even if everything else passed.

On macOS the record has `hardware.baselineGrade: false`: the figures describe the Docker VM, not fixed hardware. The comparator will not compare it with a baseline-grade record, so a local macOS run is for looking at numbers only.

## Runner prerequisites

A self-hosted runner for `perf.yml` needs:

- Docker Engine with Compose v2
- Go, at the version in `agent/go.mod`
- Node, installed by the workflow's setup steps
- `jq` and `openssl`
- `build-essential`
- `libpcap-dev` (the agent build imports `gopacket/pcap`; without it the build fails on `pcap.h`)

After the simulator exits, `run-perf.sh` keeps the sampler running for `TAIL_SECONDS` (default `INTERVAL + 16`, which covers a slow Redis call) so a sample lands after the window end; the comparator rejects a run without one.

## CLI

```bash
node load-tests/perf/cli.mjs build   --report agentsim.json --samples samples.csv --idle idle.csv \
  [--contexts samples.contexts.csv] [--redis samples.redis.csv] [--redis-commands samples.redis-commands.csv] \
  --hardware hardware.json --stack stack.json --git-sha <sha> --profile <name> --out kpi.json
node load-tests/perf/cli.mjs compare --baseline <kpi.json> --candidate <kpi.json> \
  [--confirm <kpi.json>] [--expect regression]
```

Exit codes: `0` pass, `1` regression (with `--confirm`, only if the confirm run repeats it), `2` invalid run, `64` usage error. With `--expect regression` the 0 and 1 swap, and the regression must name both `agentCostCpuMsPerAgentMin` and `heartbeatP95Ms`. When `GITHUB_STEP_SUMMARY` is set, `compare` also appends a Markdown table to it.

## Workflow

`.github/workflows/perf.yml` runs on a dedicated self-hosted runner labelled `breeze-perf`. It never runs on pull requests, because this is a public repository.

- **Nightly** (cron): runs only when the repository variable `PERF_NIGHTLY_ENABLED` is `true`. Measures `nightly-200`, compares with `baselines/nightly-200.json`, and runs a confirm run on a regression. On failure a second job opens or comments on the single open issue labelled `perf-regression`.
- **Storm suite** (#8642, `storm` job, after the KPI job): `run-perf.sh --storm storm-suite` runs `load-tests/agentsim/storm.sh storm-suite` (400 agents, admission `enforce`, caddy port pinned) with `--gate-heartbeat-p95 1s --gate-pool-min-ratio 0.8 --gate-pool-recovery 30s` (values in the workflow `env`). **Warn-only** until the repository variable `PERF_GATES_ENFORCE` is `true` (flip it on or after 2026-10-31), and only for a measured gate miss: exit 3 is a `::warning::` and a green job only when `storm-measured.sh` confirms every fault step ran, every planned event ran its whole window, and every failing gate has data. Any other failure (the stack did not start, the simulator never ran its window, agents never reached the API) fails the job and files the nightly issue (#11623). Report: artifact `perf-storm-*`, `storm/storm.json`.
- **Workspace ownership**: each self-hosted job ends with an `if: always()` step that chowns the workspace back to the runner user, because the lab stack's containers write as root into bind mounts of the checkout and would otherwise make the next run's `actions/checkout` fail to clean it. If a checkout is already wedged (`not a git repository`), delete `_work/<repo>/<repo>` on the runner.
- **Manual dispatch**: same measurement, no issue filed. With input `inject=slow-heartbeat` it runs a clean run, applies `inject/slow-heartbeat.patch` to the throwaway checkout, runs again, and compares the two with `--expect regression`. That job **passes only if the gate goes red**, naming both agent cost and heartbeat p95. It needs no committed baseline and is the self-test that the gate can fail.

**Inject acceptance allowance.** The injected run blocks the API event loop on purpose, and the proxy answers a few requests with 502 while it is blocked. Acceptance normally demands zero non-2xx outside crawl-config, which would invalidate the run before the comparator could prove the gate goes red. So `run-perf.sh --label inject` (and only that label) calls `check-acceptance.sh report --allow-non2xx 20`; the acceptance line prints `(relaxed allowance: 20)`. Clean, nightly and storm runs keep the zero default. The self-test is about the gate, not the simulator's acceptance. The non-2xx counts are recorded in the KPI record's `notes` (for example `3 × 502 on POST /agents/:id/heartbeat`) and echoed in the compare summary, so they are never hidden. The comparator step is unchanged: `--expect regression` still needs both `agentCostCpuMsPerAgentMin` and `heartbeatP95Ms`.

## Reading a red

1. Open the failed run's summary. It shows the compare table: baseline, candidate, delta %, and a verdict per KPI.
2. Download the run artifact (`perf-<run id>-<attempt>`). `run1/kpi.json` is the first run; `run2/kpi.json` exists if a confirm run happened.
3. Check which KPI regressed and whether the confirm run agreed. A first-run regression the confirm run did not repeat passes with a warning.
4. Exit 2 is not a regression: read the `invalid run:` line in the log (restart, hardware mismatch, failed acceptance).
5. For a real regression, bisect the commits since the last green run. The `perf-regression` issue collects the nightly failures.

### Runner disk low (not a regression)

If the first step, `Runner disk precheck`, fails with `runner disk low: N GB free, need at least 10 GB`, the runner's disk is nearly full and nothing was measured. The cause is on the runner, not in the code; do not bisect. A full disk used to surface as "run was invalid" with no comparator summary (#11623).

- Each job clears leftovers of a previous cancelled or timed-out run (wt-stack compose projects named `breeze-wt-*`, their volumes and networks) and, on low disk, reclaims once more before failing. Docker images are kept because runs reuse them.
- Each job ends with an `if: always()` teardown (so also on cancel and timeout): compose down with volumes, `docker volume prune -a`, `docker builder prune -a --keep-storage 2GB`, and `go clean -cache` once the Go build cache passes 4 GB. This runs after the measurement, never inside it. The `breeze-perf` runner is dedicated to this gate, which is why unused volumes and networks are pruned host-wide. The precheck measures the smaller of the workspace disk and Docker's data root, and fails closed if free space cannot be read. A green teardown step does not prove the cleanup worked; it emits a `::warning::` if a `breeze-wt-*` project is still present.
- If the precheck still fails, free the disk by hand: `docker system df`, then remove old volumes and build cache, and check the Go build cache and `_work` under the runner home. The threshold is `PERF_MIN_FREE_GB` in `perf.yml`.

## Regenerate the slowdown patch

If the inject step reports that the patch no longer applies:

1. Add a scratch busy-wait at the top of the `POST /:id/heartbeat` handler in `apps/api/src/routes/agents/heartbeat.ts` (the current patch shows the line).
2. `git diff -- apps/api/src/routes/agents/heartbeat.ts > load-tests/perf/inject/slow-heartbeat.patch`
3. Discard the edit in the source file.
4. `git apply --check load-tests/perf/inject/slow-heartbeat.patch`

## Re-baseline

See [`baselines/README.md`](baselines/README.md).

## Lab caveats

- The lab is `wt-stack` with dev images built from the checkout, one API container with `BREEZE_ROLE=all` (the API process also runs the BullMQ workers), admission mode `observe`, and `E2E_MODE` on. Absolute figures therefore overstate the production `api`-role cost. The baseline is a regression reference for this profile, not a production number.
- The lab runs with automatic statement preparation on (`DB_AUTO_PREPARE=on`, KPI and storm runs). The product default is off. For a flag-off comparison, set `PERF_DB_AUTO_PREPARE=off` when you run `run-perf.sh`. A KPI run records the setting in `stack.json` as `autoPrepare`. A storm run does not record it.
- The comparator refuses a stack profile or role mismatch. It does not compare `autoPrepare`, so check that field yourself when you compare two records.
- For production figures use the Grafana dashboard (see the [observability stack docs](../../apps/docs/src/content/docs/monitoring/stack.mdx)).

## Tests

```bash
cd load-tests && node --test perf/*.test.mjs
# or from load-tests/: pnpm test:perf
```
