# Handoff: small follow-ups (reads, backups, incidents)

PR 15230: https://github.com/LanternOps/breeze/pull/15230 (open, tip `0231b921c7`, not merged)
Work branch: `fix/small-followups-reads-and-backups` (named by the brief; the session's own default branch `claude/read-backup-followups-kf9ykx` was not used).

**Release note:** Pages that cannot read their data now say so, keep what they already showed when only a refresh failed, and say when access is missing. SQL Server backup chains, script runs of unknown outcome and links to backup jobs now tell their true state.

## Points

| Point | Result |
|---|---|
| 1 OneDrive and vulnerability errors keep their status | done |
| 2 answer without its list | done, both files |
| 3 card of the earlier policy | done; a failed read of the chosen policy is said too |
| 4 deployments read without an organization | done, also for "All organizations" while the list of organizations is unknown or failed |
| 5 baselines keep their rows | done |
| 6 failed ring preview | done |
| 7 shared state parts | done for patch jobs, job detail, install history, update rings, deployment progress. `VendorUpdatesTab` already used them: not true any more |
| 7 old table in `PatchComplianceView.tsx` | still unreachable: removed with tests, helpers, baselines and keys in 8 languages |
| 7b baseline detail | done |
| 7c notification channels | done; Retry also works in a flow that is only read |
| 8 refresh keeps good rows | done with one option of `useRead` (`keepOnFailure`), default unchanged. `pam/` already kept its rows: not true any more. `sensitiveData/DashboardTab` has no refresh and `EdrSummaryPanel` reads again only after a failure: nothing to keep |
| 9 organizations in the import wizard | done; needed one field in `orgStore` (`organizationsFailure`) |
| 10 EDR words | done, 8 languages, plural forms |
| 11 external backup card | done |
| 11b scan of unlisted devices | done |
| 12 "kept until the next full" | done |
| 13 unknown port | done; `MissingValue` writes "Unknown" |
| 14 `get_mssql_backup_status` | done; page and tool share `mssqlChainState` |
| 15 docs and comments | done; `docsIndex.json` updated only for the three changed pages |
| 16 missing tests | done: pointer moved to a held full (database suite), text of a SQL error (route and page) |
| 17 script start of unknown outcome | done |
| 18 one check for "never sent" | done: `wasNeverSent`, now with tests; `isAuthFailure` is gone |
| 19 link to a missing backup job | done; the list is read once more before the job is called missing |
| 20 flaky invoice test | done, test only |
| 21 `generate_incident_report` | done, also in the shortening for the chat |
| 22 `resolvedAt` | done; docs page updated |

## Seen red

New tests were run against the code before the change, then against the new code.

| Part | Failed on the old code | For what |
|---|---|---|
| A | 34 of 77 | refusals read as faults, lists taken as empty |
| B | 32 of 184 and 28 of 104 | wrong card, reads without organization, silent failures, rows lost |
| C | 38 of 144 | rows dropped, no notice, no Retry, unlisted devices sent, English words |
| D | 4 page tests, 4 tool tests | promise without a full, port 1433, tool says "active" |
| E | 5 page tests, 3 API tests | list not read again, missing job not said, whole timeline, 400 for "now" |
| Review fixes | 9 | see below |

The lists of `peripherals/` were run against the old code separately: 6 of 46 failed.

Not seen red: the tests of point 16 and of the vulnerability drawers (they cover code that was right already), point 20 (the race was not reproduced).

## Review

Review run: in-session reviewer subagent. Eight findings, all handled:
1. "All organizations" with a failed list of organizations asked to choose one: fixed.
2. A backup job answer without its list emptied the list: fixed.
3. Retry after a refused read of the organizations: fixed in `OrgLoadFailedState`, which other pages share.
4. The notice in the import wizard vanished while Retry ran: fixed.
5. Retry of the channels was disabled in a read-only flow: fixed.
6. The deployment list lost its rows after a failed refresh: fixed.
7. No tests for a failed reload in the vulnerability drawers: added.
8. A docs sentence on chains without a full said too much: corrected.

## Checks

| Check | Result |
|---|---|
| Web: patches, software, audit baselines, flows, feature tabs, security, sensitive data, DNS security, peripherals, PAM, monitoring, ticket import, playbook history, patch status, organization store | 5780 passed, 2 failed and 1 file not loaded; those three corrected (two test setups, one test of the old behaviour) and passed in later runs |
| Web: OneDrive and vulnerability suites (part A) | 624 passed |
| Web: backup jobs and dashboard, SQL Server, invoices, script runs, scan and lookup helpers | 743 passed, 2 failed (assertions on the hash too strict), corrected and passed |
| Web: `src/locales`, `src/lib/i18n` | 1202 passed, 2 failed (one missing test import, one German count), corrected and passed |
| Web: `src/lib/__tests__` | 849 passed |
| Web, after the review fixes: software, flow editor, drawers, ticket import, backup jobs, stores, hooks | 533 and 631 passed |
| Web, pages that share the organization notice: discovery, monitoring, devices page, device list | 344, 636 and 1070 passed |
| API: incident routes, SQL Server routes, AI tools for both | 383 passed, 1 skipped |
| API: all contract tests | 9491 passed, 3 skipped |
| Database suites `incident*`, `mssqlBackupChains`, `backupMssqlChain`, `aiToolsOpsReadsSiteScope` | 173 passed |
| `pnpm pre-pr` (lint, node contract tests, typechecks) | 58 passed, 2 failed: the API and web typechecks, one type error each, both corrected. Afterwards: web typecheck 0 errors in 5729 files; API runtime code 0 errors, the 5 changed API test files 0 errors |

CI on the last commit, first page of checks, read once shortly after the push (not final): 60 in_progress, 1 neutral, 20 skipped, 13 success.

`pnpm pre-pr` was not run a second time as a whole after the two type corrections; the lint of the two files, the web typecheck and the API parts named above were.

The API typecheck of ALL test files did not finish here (out of memory). It has not passed here; CI decides.

Refused calls: none.

## Not verified

- The whole API unit suite and the whole web suite: left to CI.
- No browser run, no real SQL Server, no device.
- Translations were not read by native speakers.

## Decisions for the owner

- A 404 on a refresh takes the kept rows away, as a refusal does.
- Empty lists and dashboards of zeros are not kept after a failed refresh: the full error is shown.
- `OneDriveLibraryPicker` keeps the manual entry of a link beside the error.
- The threat list clears its ticks after a batch, because its rows can now stay.
- `get_mssql_backup_status` answers `chainHealth: null` when nothing is stored, as the page does; it used to say "active" or "inactive".
- `sql-server.mdx` has steps that do not match the page (choice of the backup type and storage in **Running a Manual Backup**, a **Restore** action and dialog on the tab, the compatibility level of a database). The brief asked only for the chain states, so these are left. Should they be corrected?
- The description of `get_mssql_backup_status` still says "a new full starts a new chain"; exact would be "repairs the chain". Left, to keep the tool text stable.
- Private notes for the orchestrator: none.
