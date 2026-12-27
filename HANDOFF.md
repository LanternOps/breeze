# Handoff: device run ledger guard

- PR: #15490, https://github.com/LanternOps/breeze/pull/15490 (`test/device-run-ledger-guard` to `main`). Not merged.
- Status: ready for the full review. **The full API typecheck did not complete locally (out of memory, twice); CI has to prove it.**

## Differences from the starting list (32 rough, 34 found)

| Table | Difference | Why |
|---|---|---|
| `device_oem_update_status` | not found | It has no state column. The rough script most likely matched `_status` in the table's own name. Its state-like columns are `last_outcome` and `takeover_state`. |
| `action_intents` | found in addition | Its device column is `scope_device_id`, not `device_id`. |
| `approval_requests` | found in addition | Its device column is `authenticator_device_id`, the approver's authenticator and not a managed device. |
| `discovered_assets` | found in addition | Its device column is `linked_device_id`; it links to a job through `last_job_id`. |

The migrated database gives the same 34 tables. No table exists only in SQL, so no entry uses `sqlOnly`.

Classes: 3 `may share later`, 8 `separate`, 23 `one device`.

## Other answers

- `docs/agents/testing.md` does not list such guards, so it is unchanged.
- No test pins the text of the PR template. `AGENTS.md` is generated from `CLAUDE.md` and pinned by `scripts/agents/build-agents-md.test.mjs`; it was regenerated with `pnpm agents-md`.
- `integration-suites.txt` needs no change: the new integration file falls into the existing `device` suite.

## Review summary

One in-session reviewer subagent. Fixed: three wrong reasons, five incomplete ones, contradictory messages for SQL-only tables, test gaps, and known blind spots now named in the header. Not taken: wider link words (see the decisions).

## Checks

| Check | Result |
|---|---|
| Unit file | 35 passed |
| Integration file (Postgres 16) | 2 passed |
| `npx vitest run contract` | 291 files, 9620 passed, 3 skipped. Run on the first commit; the second changes only the three new files and the rule text, and the two test files were run again after it. |
| `shard-partition`, `integration-suites`, `test-timings`, `suite-map-shadow`, `ci-pr-selection`, `run-reader-tests` | 30, 26, 23, 7, 57, 13 passed |
| `pnpm test:agents-md` | 7 passed |
| `pnpm pre-pr` | 57 steps passed, 1 failed: `typecheck @breeze/api`, killed for lack of memory |
| Full API typecheck alone, second try | killed for lack of memory |
| `tsc` on the three new files only | clean |

## Seen red

- Detector that finds nothing: 15 of 23 tests failed, among them the check for the two known tables.
- Empty list: failed and named all 34 tables.
- `patch_rollbacks` entry deleted: failed on that name; restored.
- Stale entry `table_that_is_gone` added: failed on that name in the unit test and in the database test; removed.
- The tests added after the review (parent words by foreign key, self-reference, text column, `sqlOnly`) were not watched failing one by one.

## Refused calls

None.

## Not verified

- The full API typecheck, as above.
- The whole API unit, web and integration suites: left to CI.
- Postgres 17 and 18 for the database test.
- CI results on the PR: not awaited.

## Decisions for the owner

1. **Widen the link words?** I kept the list in the brief. `ai_operator_task_targets` (parent word `task`) is one request with many devices and is not found. Adding `task` would find it, and possibly others that then need a review.
2. **`sensitive_data_scans` and `backup_jobs`** track operations on devices but link to no command or parent, so the rule cannot find them. They are named in the header only. A list of known but undetectable tables would be the next step.
3. **Backup tables are `one device`, not `separate`.** The brief calls backup `separate`, but the tables that the rule finds are records about one device's snapshot, check or restore. The long job with live progress is `backup_jobs`, which the rule does not find.
4. **`patch_rollbacks` is `may share later`.** One request writes one row for each device and nothing in the table or its writer looks special.
5. **Integration timings:** the committed table covers 91.1% of the integration files and Lint fails below 90%. This PR adds one file without a timing, so a refresh is due soon.

## Private note

None.

## Release note

None needed: tests and contributor text only.
