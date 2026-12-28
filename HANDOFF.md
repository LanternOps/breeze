# Handoff: PR #15486, the `failedWork` query plan test

- PR: #15486, https://github.com/LanternOps/breeze/pull/15486, branch `fix/15466-compliance-list-one-pass`, tip `2a7d4d3da6`.
- `origin/main` merged (merge commit), nothing rebased or force-pushed. Not enqueued, not merged. Product code unchanged.

## Answers

**1. Was the cause proven?** Yes. Each file was its own Vitest run against one test database:

| Order | Chase file |
|---|---|
| chase alone, fresh database | 11 of 11 passed |
| budget file, then chase file | 1 failed, 10 passed: the queue's test and plan (`devices` nested loop, Bitmap Index Scan on `idx_patch_job_results_device_patch_created`) |

After the budget file and the cleanup, `pg_class.reltuples` of `patch_job_results` was back to -1, but its 14 `pg_statistic` rows were still there.

**2. Why not `SET LOCAL enable_nestloop = off`?** It was tried and is not enough. The query was explained as `breeze_app` with six kinds of leftover statistics, with the table filled and with it cleared to one row (12 states). The test's three assertions held in:

| Settings beside `enable_seqscan = off` | States that pass |
|---|---|
| none | 0 of 12 |
| `enable_nestloop = off` | 1 of 12 |
| `enable_nestloop = off`, `enable_mergejoin = off` | 2 of 12 |

With nested loops off, the plan mostly moves to `patch_job_results_created_idx` (a third index, on `created_at`), which costs the same as the wanted one on a one-row table. With the statistics most like the budget file's and one row left, both settings still fail.

**3. The fix.** The test adds 3,000 completed results in the 30-day window, for the same device, patch and job as its one failed result, and runs `ANALYZE` on `patch_job_results` (existing helper `analyzeTable`). Every other index must read them all; the partial index reads the failed one. The three assertions are unchanged. No planner setting was added.

It still fails without the index: with `idx_patch_job_results_status_created` dropped in a throwaway copy of the database, 1 failed and 10 passed. The plan was then an index scan on `patch_job_results_created_idx`, and only the index name assertion caught it.

**4. Can the budget test put the statistics back?** Not simply and certainly, so nothing was added. `ANALYZE` and `VACUUM ANALYZE` on the emptied table both leave all 14 rows. What is left is deleting from `pg_statistic` as superuser. That does not restore what was there before the file ran, and an autovacuum `ANALYZE` can write new rows at any time. Many other integration files also run `ANALYZE` without undoing it, so a plan test has to stand on its own.

The chase test now also leaves statistics behind, for `patch_job_results` only. The two other files that explain patch tables pass after it.

## Checks

Integration, Postgres 16:

| Run | Result |
|---|---|
| budget, then chase | 8 of 8, 11 of 11 |
| then `deviceListPatchQueryWork`, `patchLateInstallResult` | 6 of 6, 24 of 24 |
| chase, then budget, then chase | 11 of 11, 8 of 8, 11 of 11 |
| chase alone, statistics deleted first | 11 of 11 |
| chase after hostile statistics on `devices`, `patches`, `patch_jobs`, `patch_job_results` (5,000 rows in one organization; 20,000 rows in 5,000) | 11 of 11, 11 of 11 |
| chase on the final text | 11 of 11 |

These four files are the only integration files that run `EXPLAIN` on patch tables.

- `run.test.ts` (device list query): 51 of 51.
- ESLint on the two changed files: clean.
- `npx vitest run contract`: 290 files, 9,589 passed, 3 skipped.
- `pnpm pre-pr`: 57 passed, 1 failed. The failure is the `@breeze/api` typecheck: its test half ran out of memory and was killed, so it is left to CI. The two changed files were type-checked on their own: 0 errors.
- CI on `2a7d4d3da6` was still running at handoff. `Cargo Audit` was red (2 vulnerabilities found in `Cargo.lock`). It is also red on `main` at `007ee66c10`, and this PR changes no Rust file.

## Seen red

- The chase test after the budget file, before the fix.
- The chase test with the index dropped, after the fix.
- `run.test.ts` with the timeout's cause removed from `run.ts` as a trial: 5 of 51 failed. Reverted.

## Review summary

In-session reviewer subagent on `git diff origin/main...HEAD`: no blocking findings, two minor ones, both fixed.

1. The comment in the chase test said the plan is a sequential scan without the index. That is no longer so; corrected.
2. `run.test.ts` did not assert the timeout's `cause`, from which the log line takes `cancelled`. Two assertions added. This is outside the one test this follow-up was about, but in a test file of this PR.

## Refused calls

None.

## Not verified

- A complete merge queue shard: only the named files were run together.
- Postgres 17 and 18 for the changed test.
- The full API unit suite, the web suite and the other integration shards: left to CI.
- The full `@breeze/api` typecheck (see above) and the end result of CI.

## Decisions for the owner

- None needed. For information: the brief suggested a planner setting; the test brings its own data instead, for the reason under 2.

## Release note

None: a test-only follow-up. The PR's own release note is unaffected.
