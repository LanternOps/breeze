# Handoff: Compliance device list exceeds its time budget (#15466)

- PR: #15486, https://github.com/LanternOps/breeze/pull/15486
- Branch: `fix/15466-compliance-list-one-pass`, targets `main`. Not merged, issue not closed.

## What changed

- `projections/patch.ts`: the failed-attempts pass is a `MATERIALIZED` CTE, limited to patches outstanding on the device. Comments there and on `failedInstallAttemptPatchesSql` say why.
- `run.ts`, `errors.ts`, `routes/devices/query.ts`: one warning, event `device_list_query_timeout`, with `read`, `cancelled`, `projections`, `sortKey`, `elapsedMs`.
- No projection value, time limit or rule for "failed" changed. The organization pin is on every read of `device_patches`.

## Answers the brief asks for

**Making the bad plan deterministic.** Turning off hash join, merge join and materialize alone does NOT show the repeat: a full sort replays its stored output on a rescan, so the scans stay at one per device. With `enable_sort` off too (and memoize), the sort is incremental and the pass is run again for each patch row. A control case in the suite proves this independently of the fix.

**"Attempts for patches that are not outstanding are not read."**
- On the planner's own plan this holds strictly for `patch_job_results`: 60 rows read for 6 devices with 900 results.
- On the forced plan, Postgres 16 scans the index in patch order and tests the array on each entry. The rows are dropped inside the scan: no job lookup and no result parse. The forced case therefore bounds rows returned, job lookups and parses, not entries tested.
- `device_commands` rows are still read once per device, because the patch ids are inside the payload. Results are parsed only for outstanding patches.

**Other users of `failedInstallAttemptPatchesSql` / `failedPatches`.** Checked under the same settings, all rings and one ring: filter fields and sort keys `patch.failed`, `patch.approved`, `patch.awaitingApproval`. Each reads the attempts at most once per device; nothing changed there, and a test holds it. They read the result as a scalar subquery or by `NOT IN`, never as a join side. Limits of that proof:
- The filters were run with `greaterThan 1` (the counted form). The "any" form of approved and awaiting uses the per-pair rule by design and is bounded by `deviceListPatchQueryWork`.
- `NOT IN` runs once because Postgres hashes it. A hash estimated above the memory limit would not be hashed; that was not forced.
- `aiToolsFleet.ts` also matches the search, but its `failedPatches` is an unrelated count field, not this helper.

## Checks

| Check | Result |
|---|---|
| Integration `deviceListPatch*`, `deviceListQuery*`, `patchInstallAttemptSql`, Postgres 16, final tree | 9 files, 104 passed |
| Budget suite, Postgres 18, final tree | 8 passed |
| Unit `src/services/deviceListQuery`, `src/routes/devices` | 125 files, 2725 passed |
| `npx vitest run contract` | 290 files, 9585 passed, 3 skipped |
| `pnpm pre-pr` | 57 passed, 1 failed: typecheck `@breeze/api` was killed for lack of memory. Left to CI |
| Type check of the 8 changed files alone | 0 errors |

## Seen red

- With `main`'s projection, 5 of the 8 budget cases: scans of `patch_job_results` 1500 (all rings) and 750 (one ring) against a bound of 6; job results read 900 against 60; command results parsed 462 against 360 and 3465 against 2700; filters and sorts 1506 and 756 page scans against 12, all from the projection's lateral.
- Without the source change, 7 unit cases of the read's name and the log line.
- Never red: the two values cases and the control. They pass on `main` by design.

## Review summary

Review run: in-session reviewer subagent. No critical finding. Fixed: the log now tells a cancelled read from one that never started, two comments, vacuous bounds, stale wording. Kept with a reason: the linear array test and `class: 'all'` (both below). The table is in the PR comment.

## Not verified

- Full `@breeze/api` typecheck, full API unit suite, full web suite, other integration shards: left to CI.
- Postgres 17, the page in a browser, and real data after the tidy-up (the SQL is that of the brief with its condition named).

## Refused calls

None.

## Decisions for the owner

1. **`class: 'all'` with a projection.** On the planner's own plan it makes one pass per device. Under the forced settings the union page statement (`classes.ts`, `classUnionPageStatement`) reads the whole agent row, with any projection, once per device per page row (36 for 6 devices). It is a different join, so it was left alone. Decide whether it needs its own issue.
2. **The array test is linear.** With several hundred outstanding patches and commands that each name several hundred, it adds a modest share to a statement that is over the limit on `main` as well. A hashed form for the command side is possible if such devices exist. The form of the brief was kept.
3. **The existing 45-device case depends on the real time limit.** It timed out once here on Postgres 16. In repeated requests of that shape the fix timed out less often than `main` (1 of 60 against 10 of 60). Its seed is unchanged; the job history is seeded only in the 6-device cases.
4. **Custom sort keys** are logged as `custom`, because the field name is chosen by the customer.
5. **Only `POST /devices/query` logs.** The counts, targets and export routes also answer this 503 without a log line.

## Release note

Fixed: the Patches Compliance device list could fail with a time budget error for devices with many patch rows. It now reads each device's install attempts once.
