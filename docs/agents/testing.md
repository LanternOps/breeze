# Testing — agent reference

Moved verbatim from `CLAUDE.md` (2026-10-07). Read before running a scoped test, a contract suite, or reasoning about which CI job catches what.

## Frameworks & Configuration
- **API**: Vitest — `apps/api/vitest.config.ts` (unit), `vitest.config.rls.ts` (RLS session-context contract, `test:rls`), `vitest.config.rls-coverage.ts` (RLS coverage contract, `test:rls-coverage`), `vitest.integration.config.ts` (integration)
- **Web**: Vitest + jsdom — `apps/web/vitest.config.ts`
- **Agent**: Go standard `testing` package — `go test -race ./...`
- **Shared**: Vitest — `packages/shared/vitest.config.ts`
- **Two API processes**: Vitest against a running test-only stack, `apps/api/vitest.config.multi-api.ts` (`test:multi-api`), suite in `apps/api/src/__tests__/multiApi/`; see "Two API processes" below
- **E2E**: Playwright Test (TypeScript), `data-testid` based — `e2e-tests/playwright.config.ts`, specs under `e2e-tests/tests/*.spec.ts`, Page Objects under `e2e-tests/pages/`. Tests query DOM via `data-testid` attributes only (not text/role/CSS) — see `e2e-tests/README.md` for the convention. A named set of the specs runs on every pull request (`portal-dev-e2e` in `ci.yml`); all of them run at night on `main` (`e2e-nightly.yml`, also by `gh workflow run e2e-nightly.yml -f ref=<branch>`).
- **A page says what is true after a refused read**: `e2e-tests/narrow-windows/refused-reads.spec.ts` opens a page of the built web application once with every made-up answer, notes its reads, and opens it again for each read with that one refused.
  - Run it: `pnpm --filter @breeze/web build:prod && pnpm --dir e2e-tests exec playwright test -c narrow-windows/refused-reads.config.ts narrow-windows/refused-reads.spec.ts`. Add `-g "/tickets"` for one page. No database or API is needed.
  - `build-web` in `ci.yml` opens 14 pages (`ON_EACH_PULL_REQUEST`) with a 500 and with a 200 that is an HTML page, in 2 to 3 minutes. `REFUSED_READS=night` in front of the command opens every page of `pages.ts`, also with a 403 and with a read that never answers; `e2e-nightly.yml` does that in English and German. What the frame around every page reads is refused on `/` only.
  - Red: a loading sign is left, the page is blank, technical text can be read (`Unexpected token`, `timed out after`, `Request failed (`, `undefined`, `[object`), or nothing on the page changed. The message names the page, the read and the text; the report has a picture. Where a page asks one address in several ways, the name says the difference: `GET /devices/:id/commands?status=sent`.
  - Red for your page: correct the page. A part whose read failed says so and offers Retry (`components/shared/states/`), in the words of the app and not of the error.
  - Nothing changed, and that is right, because the part is an extra that nobody misses: add a line with the reason to `knownRefusedReads.ts`. Never add a line for another fault.
  - "These lines are no longer true": the page is repaired. Take out what the message names: the page, the way, or the whole line.
  - `pages.ts` and `answers/` are those of the guard below. A page added there is opened at night; the reads are never written by hand.
  - It cannot tell whether a sentence is true: "No devices yet" after an error passes, because something changed. Look at that yourself.
  - The answers come from a small server of each worker (`refusingServer.ts`), because Playwright's `route` switches the browser's cache off: 73 s against 120 s for the 14 pages with a 500.
- **No page wider than a phone**: `e2e-tests/playwright.narrow-windows.config.ts` opens 67 addresses of the built web application at 360 and 1280 px, with made-up API answers full of long names (`e2e-tests/narrow-windows/`), and fails when a page, or a dialog that is open, is wider than the window. An address of the API without a made-up answer fails it too. Run it with `pnpm --filter @breeze/web build:prod && pnpm --dir e2e-tests exec playwright test --config=playwright.narrow-windows.config.ts`; no database or API is needed. `knownTooWide.ts` lists the pages that fail today and may only get shorter. A new page goes into `pages.ts` with words that only its own answer brings, and its answers into `answers/`. `NARROW_WINDOWS_LANGUAGE=de-DE` in front of the command opens the pages in German, also at 768 and 1024 px, and measures words as well (`measureWords.ts`): text that is cut without a tooltip, a button whose lines are higher than its room, a control under something else. CI runs German at 360 and 1280 px. A word in `shows` that comes from a language file needs its German one in `GERMAN` in `pages.ts`.

## Test File Placement
- Place test files **alongside source files**, not in separate directories
- API: `routes/devices.ts` → `routes/devices.test.ts`
- Go: `internal/discovery/scanner.go` → `internal/discovery/scanner_test.go`
- Shared: `validators/filters.ts` → `validators/filters.test.ts`

## Writing Tests
For test-writing conventions (Drizzle mock patterns, table-driven Go tests, validator coverage, and the required coverage checklist), use the **`breeze-testing`** skill.

## CI Integration
- Test suites run in CI (`.github/workflows/ci.yml`), each in its own job: `test-api`, `test-web`, `test-portal`, `test-viewer`, `test-helper` (Breeze Assist JavaScript tests and typecheck), `test-shared` (`packages/shared` vitest, #8373), `test-agent`, the add-in/M365 suites and `integration-test`. Anything without a job there is not run in CI — check before assuming a suite is covered
- `test-api`, `test-web`, `test-agent` are **required** jobs on PRs
- New test files are auto-discovered — no CI config changes needed
- **API type check:** `pnpm --filter @breeze/api typecheck` is the one command, here and in CI. It checks the runtime code and then the test files in parts, one at a time, because one program with all of them does not fit in the CI runner's memory. New test files and folders are picked up without a change. `apiTypecheckProjects.test.ts` fails when a file is in no part, or when a part has grown too large and must be split (it says how)
- Go coverage is uploaded as artifact; no threshold enforced yet
- Integration tests run in the **`integration-test`** matrix (16 jobs, 32 Vitest shards), which **blocks PRs**: it carries no `continue-on-error`, and `ci-success` hard-fails on `needs.integration-test.result`. Do not hand-dispatch CI to get an integration run on a PR that targets `main` — it already ran. The `continue-on-error: ${{ github.event_name == 'pull_request' }}` in `ci.yml` belongs to the separate **`smoke-test`** job (Docker image build + stack boot + endpoint smoke), which is non-blocking on PRs and required on main. A green PR can still redden main, but through a stale base or a stacked branch (see `docs/agents/tenancy-rls.md`, last paragraph of the cascade section), not through a skipped integration run
- **`CI Gate` (#10746)** is a separate workflow (`ci-gate.yml`), run only by an org ruleset and never by a dispatch. It judges queue entries from the base revision's policy and proves selection, not that tests ran honestly. Its tests are `.github/scripts/ci-gate.test.mjs`, registered in `lint`, plus the `pinned-ci-gate-invariants` rule in `check-workflow-security.mjs`. What can be checked before a real queue run: `gh workflow run CI --ref <branch>`, whose `ci-gate-replay` job runs the verdict code against recent real queue runs. The map, reasons and rollback order are in `docs/agents/merge-and-deploy.md`
- **Thin merge-queue run (W05, #10749).** A queue entry may skip some of the build, unit, integration and reader jobs that its PR run already proved. The pinned `CI Gate` decides which ones at the start of its run, logs `ci-gate-selection:` and publishes the list as an artifact. The `changes` job reads it into the `thin_skip` output, which each of those jobs checks for its own id, and `CI Success` counts a listed job that was skipped as satisfied. The gate judges the entry against its own copy of the list, so a skip it did not publish fails the gate as `thin_skip_unjustified`. Smoke, migration, lint, typecheck and security jobs are never thinned. Each queue run's `changes` job logs one `queue-thin: mode=… reason=… gate_run=… waited_s=… thin_skip=…` line. `mode=thin` means jobs were skipped. Every other line ran everything, and its reason says why: `thin_disabled` (the kill switch is off), `no_gate_run` (no pinned gate run within 60 s), `no_gate_selection` (no published list within 180 s), `gate_selection_invalid` (a file for another entry, run or attempt), `gate_shadow` (shadow mode: the log line carries `would_skip=`), `gate:<reason>` (the gate itself chose full) and `error`. The kill switch is the repository variable `CI_THIN_QUEUE`: unset or `off` runs everything, `shadow` publishes the real list but still runs everything, and only `enforce` skips. `gh variable set CI_THIN_QUEUE --body off` takes effect from the next entry. Rollback order and the gate's own reasons are in `docs/agents/merge-and-deploy.md`. Two checks keep measuring misses: the audit sample (under `enforce`, one thin-eligible entry in five runs full), and the **nightly full run on `main`**, a `schedule:` trigger in `ci.yml` (`17 6 * * *`, 06:17 UTC). The nightly has no diff, so `changes` takes the full-suite path; it reads no queue selection, so it never thins, whatever `CI_THIN_QUEUE` says; and it compiles iOS (the `mobile-native-changes` steps force it, because the job's output line is pinned byte-for-byte by the gate). It runs in its own concurrency group (`…-nightly`), so it and a manual dispatch on `main` never cancel each other. A red nightly opens or comments on the `ci-red` issue through `main-red-alert`, as a red dispatch on `main` does. Red in a thinnable job means: thin queue off first, then look for an escape (the first-week table in the W05 plan). GitHub can delay or drop a scheduled run, and `main-red-alert` says nothing about a cancelled one, so also check that a scheduled `CI` run on `main` finished with `success` or `failure` in the last 30 h: `gh run list --workflow CI --branch main --event schedule --limit 3 --json conclusion,createdAt,url`. A cancelled run does not count. None in 30 h means dispatch one by hand (`gh workflow run CI --ref main`) and note it.
- **Actions cache budget (#10744, #10762, #11119).** The repo has a 10 GB cache limit, and past it GitHub evicts least-recently-used entries of any kind (that is how the Tauri apt closure was lost, sending Rust Check down the slow network path). Two rules keep it under. First, only `ci-cache-seed.yml` on main saves: every other workflow is restore-only (the `restore-*` composites, setup-go `cache: false`, no setup-node `cache:`, trivy-action `cache: 'false'`, no buildkit `cache-to: type=gha`). `release.yml` is the one exception, since it runs on tags only. `.github/scripts/ci-cache-policy.test.mjs` checks every workflow. Second, main may hold one entry per seed family per OS (`go-*`, `pnpm-*`, `golangci-lint-*`, `osv-scanner-*`, `cache-trivy-*`, plus the newest two `tauri-apt-*` closures), CodeQL's TRAP caches, and the seed's buildkit layers. The seed's last job keeps the total under **8.5 GB**, which leaves at least 1.5 GB of headroom for one seed run's exports. It deletes superseded keys (keeping each family's newest entry) and, on main, retired families (`node-cache-`, `setup-go-`, `trivy-binary-`), then evicts other refs' entries and main's least-recently-used buildkit blobs. It never evicts a seed key. A red `Enforce the cache budget` run means the seed keys alone no longer fit, and someone must decide what may live on main. Check usage with `gh api repos/LanternOps/breeze/actions/cache/usage`
- **Postgres compatibility (#11416).** Every PR runs on Postgres 16 (the shipped default). Two more majors are tested. **18, blocking on every PR:** `check-migrations` and `check-migrations-nonsuperuser` each carry a second service (`postgres-newest`, `pgvector/pgvector:pg18`, `:5434`) and steps suffixed `(Postgres 18)`: a server-major assertion, the migration replay, drift, and the RLS coverage contract. These are steps inside existing jobs, so the CI Gate's job set and `CI Success` do not change. **17 and 18, scheduled:** `postgres-compat.yml` runs the full 32-shard integration suite plus both migration checks, 18 daily and 17 weekly. That run does not feed `CI Success`. A red scheduled run opens or comments on one issue per major, labelled `postgres-compat`, and the next green run of that major closes it. The tested majors and crons live in `.github/scripts/postgres-versions.json`. `.github/scripts/postgres-compat.test.mjs` (in `lint`) checks every workflow against that file, and fails if `postgres-compat.yml`'s integration job drifts from `ci.yml` `integration-test` step by step. Change `ci.yml` first, then mirror the change. **Triage a red by class:**
  - **A test that assumes one version** (for example a catalog query that does not filter `pg_constraint.contype` and so sees 18's stored `NOT NULL` rows, or an exact error-text or `EXPLAIN` match): fix it to be version-agnostic.
  - **A product or migration incompatibility:** stop, file an issue, and add a wave to #11416.
  - **Known 18 difference:** an `ON DELETE/UPDATE RESTRICT` refusal raises SQLSTATE `23001` (restrict_violation), not `23503`; NO ACTION keys still raise `23503` (#11624). Match foreign-key refusals with `isPgForeignKeyViolation` / `isPgForeignKeyViolationCode` and assert them with `FOREIGN_KEY_VIOLATION_SQLSTATES` (`@breeze/shared/pgErrors`). The `breeze/no-direct-sqlstate` lint rule rejects a bare `'23503'`/`'23001'` comparison.
  - **A flake** (passes on the whole-shard retry): note it.
  - **To reproduce locally:** `BREEZE_TEST_PG_IMAGE=pgvector/pgvector:pg18 pnpm test-stack up`, then run the suite as usual. `PGDATA` is pinned to the tmpfs, so 18's moved default data directory cannot escape it.

### API unit shards

The eight Test API shards split the unit suite. The extra checks run once each. Shard 2 owns site-scope coverage and the RustFS storage smoke test. Shard 3 owns the non-UTC auth suite. Shard 1 runs the other contracts.

For eight-way runs of at least 150 files, `ApiUnitSequencer` in `apps/api/vitest.config.ts` keeps Vitest’s hash order and adjusts the boundaries. Shards 1 and 6 each take 18 of 150 shares, about 4% fewer files than an equal split. The other six each take 19 shares. All jobs derive the same boundaries from the discovered files. Smaller runs and other shard counts use Vitest’s default split. To reproduce the CI assignment locally, leave file shuffling and custom sequencers off. Either override bypasses the new boundaries. The Lint job runs `.github/scripts/shard-partition.test.mjs` against the installed Vitest and the actual suite to check the order and coverage.

To recalibrate, compare the 90th percentile of each job’s `Run API tests` seconds plus the extra checks it owns across several dozen successful first-attempt merge groups. Exclude runner waits and common setup. Account for any moved checks when comparing older runs. In the December 2026 sample of 43 groups, shards 1 and 6 took 1,003s and 1,000s at that percentile. The others took 931–952s. To evaluate a new split, also compare the finish time of the last API job and CI Success.

### Integration setup

CI and Postgres Compatibility both use `.github/scripts/prepare-integration.sh` on each integration runner. It overlaps the frozen install with the image pull and starts the two isolated stacks together. Both stacks must be ready and the install must succeed before testing. When comparing this setup with older runs, sum the old install and both stack startup steps.

Matrix job K runs shards 2K−1 and 2K concurrently, each with its own Postgres and Redis containers. Open log group `integration-K-a` for the odd shard or `integration-K-b` for the even shard. Each retries independently and uploads its own flake report if the first attempt failed. A nonzero exit from either retry wrapper fails the step. Job 1 runs its follow-up checks against the odd shard’s database after both finish.

### Integration database resets

Each test still starts with cleared tenant data, Redis and application caches. The first reset in a file and explicit `cleanupDatabase()` calls use `TRUNCATE ... CASCADE`. PostgreSQL's table locks give the test harness the exact set to clear. Before each later test the harness locks those tables and checks that the current foreign keys and partitions still yield that set.

For small fixtures the test owner deletes rows from heaps with storage. Only that reset transaction suppresses ordinary row triggers and foreign key actions, matching the behavior of truncation. Application connections keep their original roles, triggers and transaction boundaries. Changed table sets, unsupported relations, extra truncate or replication triggers, and more than 16 MiB of heap storage use the full reset. Unexpected errors fail the test.

To compare the same files with a full reset before every test, set `BREEZE_TEST_RESET=truncate` on the integration command. For local measurements set `BREEZE_INTEGRATION_PROFILE` to a fresh file in a temporary directory. Each line reports one file's automatic resets (`resets`), the subset using the faster path (`quickResets`), and total reset and catalog times in milliseconds. Explicit cleanup calls are excluded. Vitest's test duration already includes reset time.

### Integration shard timings (weekly report)
`.github/ci-timings/integration.json` weights the 32 integration shards; the Lint job (`shard-partition.test.mjs`) fails a PR once it covers under 90% of the integration test files. Nothing refreshes it automatically (a bot PR never receives the required `CI Success` check, and direct pushes to `main` are rejected), so `.github/workflows/integration-timings-report.yml` runs weekly (Mondays) and only reports. It rebuilds the table into a scratch path, writes before/after coverage and the run ids to the job summary, and uploads the refreshed file as the `integration-timings` artifact (14 days). **Red means** either the committed table covers under 93% of the suite (early warning, three points above the 90% lint line) or the refresh could not find 10 usable merge-queue runs. Apply it on a fresh branch from `main`: `node .github/scripts/test-timings.mjs refresh`, then commit `.github/ci-timings/integration.json`. `node .github/scripts/test-timings.mjs coverage` prints the committed table's coverage as JSON.

The same artifact contains `profile.json`. For each clean sample it records the commit, file count and digest, passed and total test counts, queue selection, time from CI creation to CI Success, runner wait per job and total integration runner seconds. Each process reports database resets, schema snapshots, imports and test time. Test time includes hooks. Missing measurements appear as null. A shared schema drift failure (#12773) blocks retry, quarantine and automatic requeue. Fix the leak and verify against a fresh database.

Compare repeated runs of the same commit with the same file digest, test counts and 16 paired jobs. Separate runner wait from execution time and compare runner minutes at the applicable rates before changing runner size. To inspect explicit runs without changing the committed weights, use a scratch directory.

```bash
scratch=$(mktemp -d)
node .github/scripts/test-timings.mjs refresh --run-ids "$run_a,$run_b" \
  --out "$scratch/integration.json" --profile "$scratch/profile.json"
```

### Area jobs triggered by integration suite registrations

When API shard 1 runs on a PR or merge group, its **Suite map area comparison (shadow)** step logs `suite-map-shadow: reason=… registrations=… areas=… would_skip=…`. This reports job IDs before matrix expansion. It never changes job selection, the named integration suites, or the pinned gate. Keep the existing Lint suite-map check and all integration shards.

A candidate adds only literal TypeScript source rules to existing suites with a changed integration test. The source must be a regular file in the tested tree. Only additions and edits under API, web or portal `src/` and documentation can accompany the map change. The comparison classifies those paths again, including cross-area readers. Other policy edits, deletions, unexpected paths or missing evidence yield no proposed skips. On PRs, `paths_mismatch` means the digest of the existing PR file list was missing or did not match the checkout diff. `baseline_mismatch` means the reconstructed flags differ from the live classifier outputs or a queue skip was already in use. `unavailable` includes a missing base and malformed input.

Replay a landed change locally using the current checkout's classifier and workflow with the two historical trees. Set `rev` to a merge commit before running the command below.

```bash
node .github/scripts/suite-map-shadow.mjs pull_request "$(git rev-parse "$rev^1")" "$(git rev-parse "$rev")"
```

Use `merge_group` to model queue conditions. Local replay lacks the live file-list and baseline checks. Compare candidate IDs with each attempt's actual jobs, including failed and retried attempts. Separate infrastructure errors from missed regressions and elapsed time from summed runner time. Any enforcement needs a separate review, including the pinned gate's independent classification.

### Two API processes (`multi-api`, #13656)

`.github/workflows/multi-api.yml` builds the API image, starts the shipped multi-API override (`deploy/docker-compose.multi-api.yml`: two `api`-role processes and one `worker` behind the shipped proxy file rendered for the slots, round robin, `/health/serving`, dial-only retries) under the test layer `docker/docker-compose.multi-api.test.yml` (#14533, #14260), and runs `apps/api/src/__tests__/multiApi/`. It catches what one process cannot show: lease ownership, commands relayed between processes, agents moving off a killed process. Put a two-process regression case there, beside the smoke test; `stack.ts` has the admin session and a simulated agent that can be pointed at either process. It asserts only behaviour that is correct on `main`.

- **When it runs:** on PRs that touch the presence, relay or agent-socket files, the stack files or the suite (the `paths:` list in the workflow), nightly on `main`, and by dispatch. It is **not** part of `CI Success` and not in the merge queue: red blocks nothing, so read it. Nightly results: `gh run list --workflow multi-api.yml --event schedule`.
- **Locally or in the perf lab:** the commands are in the header of the compose overlay. The stack is test-only and is not a supported deployment. `apps/api/src/config/multiApiTestTopology.test.ts` (required Test API job) checks that the test layer changes nothing the suite tests, and `multiApiShippedTopology.test.ts` checks the shipped override and that a default install renders as before. There is no test-only proxy file: the stack runs `docker/Caddyfile.prod` as `docker/render-caddy-api-slots.sh` renders it for the slots (slot routes, AI pin, API pool), and `scripts/check-api-slot-routing.sh` (Lint job) runs that rendering in real Caddy. A viewer in this suite sends every request through the proxy, because tickets are bound to the client address.

### Related unit tests

Queue diagnostics discover file-reading tests when building the import graph. Keep `.github/scripts/unit-always-tests.txt` for reviewed exceptions. A test mapped in `path-reader-map.txt` follows that map unless explicitly pinned. Both related unit tests and named integration suites remain in shadow mode. Their estimates never remove tests.

## Before opening a PR

Run affected tests, then run `pnpm pre-pr` directly. It runs ESLint on changed source files, including tests, in packages whose lint script is `eslint src`. CI still lints the full source trees. The local command also runs Lint’s Node contracts, changed-package typechecks and Go agent lint when installed. The command queues its own heavy steps on the shared slots. Never wrap it in `scripts/dev/heavy`, which would hold a slot while its children wait. Run individual tests and builds through `scripts/dev/heavy -- <command>`; exit 75 means retry later. After a green check, run `/pr-review-toolkit:review-pr` on the local branch diff, fix findings and recheck, then push, open the PR, post the review summary and stop. Finalize the title and body at creation. Editing either cancels in-flight CI and leaves a cancelled `CI Success` in the rollup.

## Running Tests Locally
```bash
# All tests
pnpm test

# API only
pnpm --filter @breeze/api test

# Run ONE test file while developing (do NOT insert `--` before the flag — see trap below)
pnpm --filter @breeze/api test --run src/routes/auth.test.ts
# equivalent, and avoids the pnpm passthrough entirely:
cd apps/api && npx vitest run src/routes/auth.test.ts

# NOTE: `pnpm test` does NOT run the RLS/integration contract suites
# (separate vitest configs: vitest.config.rls.ts, vitest.config.rls-coverage.ts,
# vitest.integration.config.ts).
# Local green ≠ CI green — run those explicitly when touching tenancy/cascade code.
# They need real Postgres+Redis. Per-worktree copy (safe alongside other sessions):
pnpm test-stack up       # private pg+redis for this worktree (docker-compose.test.yml under -p)
pnpm test-stack down     # tear it down when finished — nothing does this for you
# The test Redis requires the fixed test password `breeze_test` (docker-compose.test.yml):
# REDIS_URL=redis://:breeze_test@localhost:<port>. `pnpm test-stack up` writes it into
# .env.test and CI passes it; a hand-written .env.test or an exported REDIS_URL without it
# fails with NOAUTH, and any suite that sets IS_HOSTED fails on the API's password refusal.
# An old shared :6380 container started before the password was added must be recreated
# (`docker compose -f docker-compose.test.yml up -d --force-recreate redis-test`).

# The RLS COVERAGE contract (rls-coverage.integration.test.ts) has its OWN config and is
# EXCLUDED from both of the others — pointing either at it prints "No test files found"
# and exits 1, which reads like a failure but means it never ran. Run it the way CI does:
DB_CONTEXTLESS_WRITE_STRICT=true pnpm --filter=@breeze/api test:rls-coverage
# `test:rls` (vitest.config.rls.ts) is a different suite: the session-context contract.

# Go agent (with race detection)
cd agent && go test -race ./...

# Specific Go package
cd agent && go test -race ./internal/discovery/...

# internal/heartbeat: 7 minutes that way, about 2 with its tests spread over processes
scripts/dev/heavy --slots 4 -- scripts/dev/go-race ./internal/heartbeat

# E2E
cd e2e-tests && pnpm test
```

API unit runs (`vitest.config.ts`) never read the root `.env`: under vitest, `db/index.ts` skips its dotenv load (#9344), so values kept in your local `.env` (such as `DATABASE_URL`, `REDIS_URL` or `IS_HOSTED`) no longer reach unit tests. Variables you export in the shell still apply. The integration and RLS-coverage configs load `.env.test` themselves.

**Two traps when scoping a run to one file.** The `--` trap below reproduces on every workspace package regardless of its script shape — confirmed against both `apps/api` (`"test": "vitest"`, bare/watch-mode) and `apps/portal` (`"test": "vitest run"`, already run-once): both ran their FULL suite (1,470 and 26 files respectively) instead of the one targeted file. The only difference is that the bare-`"vitest"` packages (`apps/api`, `apps/web`, `packages/shared`, most others) then sit in watch mode afterward and never exit, while the `"vitest run"` packages (`apps/portal`, `apps/helper`, `apps/mobile`, `packages/extension-sdk`, `packages/extension-web-sdk`, `packages/extension-testkit`) at least exit once the full run finishes — either way, the file you asked for is not what got scoped.

- **Never write `pnpm --filter <pkg> test -- --run <path>`.** Confirmed by direct repro against `apps/api` (bare `"vitest"` script): this ran the *entire* suite (1,470 files / 25,380 tests) instead of the one file, and hung well past 2 minutes. Root cause: pnpm forwards the literal `--` token into the script's argv (verified via `NODE_OPTIONS=--require` argv logging: vitest actually receives `["--", "--run", "<path>"]`), and vitest's CLI parser stops parsing recognized flags at that `--`, so `--run` is swallowed as a raw positional filter string instead of the flag that disables watch mode — vitest stays in watch mode and falls back to scanning the whole project. **Drop the `--`**: `pnpm --filter <pkg> test --run <path>` works correctly (verified: 1 file, exits in seconds) and is exactly what `ci.yml`'s `compatibility.test.ts` step already does. `cd apps/api && npx vitest run <path>` (the `run` subcommand, no `--filter` involved) is the simplest way to sidestep this entirely, regardless of which shape the package's own `test` script is.
- **Vitest's path filter is a plain substring match, not a glob and not a directory prefix.** `vitest run src/routes/auth/` (trailing slash) matches only files physically inside the `auth/` directory and will **silently skip** sibling files `src/routes/auth.test.ts` and `src/routes/auth.passkeys.test.ts` — a targeted run can read green while both siblings are red and never executed. An asterisk does **not** help either — `vitest run src/routes/auth*` matches zero files (confirmed: "No test files found"); vitest does not glob-expand CLI filters. To cover a file and its dotted siblings, either list them explicitly (`vitest run src/routes/auth.test.ts src/routes/auth.passkeys.test.ts`) or drop the trailing slash and rely on substring matching (`vitest run src/routes/auth`) — but check the reported file count, since a bare substring can pull in unrelated matches too (e.g. `src/routes/auth` also matches `authenticator.test.ts`).

---

