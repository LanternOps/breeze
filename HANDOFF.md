# Handoff: Backup page, true states

## Pull requests

The work passed 1,500 changed lines without locales, so parts 5 to 7 are a second pull request.

| | Pull request | Branch | Parts |
|---|---|---|---|
| A | #15006, https://github.com/LanternOps/breeze/pull/15006 | `fix/backup-true-states` | 1 to 4 |
| B | #15018, https://github.com/LanternOps/breeze/pull/15018 | `fix/backup-true-states-actions` | 5 to 7 |

Both target main. **Merge A first.** B then conflicts with main (tried locally with `git merge-tree`, not resolved) in:

- `apps/api/src/routes/backup/dashboard.ts`
- `apps/web/src/components/backup/BackupDashboard.test.tsx`
- `apps/web/src/components/backup/RestoreWizard.tsx`
- `apps/web/src/locales/*/backup.json` (all 8)

I did not resolve them. I expect that both sides are to be kept, in the locales too. After the merge, run the backup suites and the locale tests again.

## Answers the brief asks for

- **F9, vault snapshots:** the API has no such number, so the column is left out.
- **F10, activating a vault again:** the API can, so the page offers it.
- **F7, Hyper-V state (part 7, F6):** a discovery needs the same permission as the actions, so the page asks for one after each action and says when it fails.
- **F18:** the page uses the shared `OrgRequiredState` to offer an organization.
- **`components/shared/states/`:** not on main. A has a small local `BackupLoadError` that can be replaced when it is.

## Review

Review run: in-session reviewer subagent, once per pull request. The fixes made after each review were not reviewed again.

- A: 10 findings, all fixed. One more fix came from the review of B: a SQL Server discovery without an answer is told as such.
- B: 10 findings, 8 fixed, 2 in part (see "Left open").

## Checks

| Check | A | B |
|---|---|---|
| Web `src/components/backup` | 46 files, 953 passed | 46 files, 917 passed |
| Web guards and locales (`src/lib/__tests__ src/lib/i18n src/locales`) | 97 files, 1763 passed, 1 todo | 97 files, 1763 passed, 1 todo |
| API `src/routes/backup` | 47 files, 1728 passed | 47 files, 1723 passed |
| API `npx vitest run contract` | 284 files, 9464 passed, 3 skipped | 284 files, 9464 passed, 3 skipped |
| `pnpm pre-pr` | 59 passed, 1 failed | 59 passed, 1 failed |

- **The one `pre-pr` failure, both times, is the API typecheck: it was killed for lack of memory. It did not pass here and is left to CI.** The runtime half passed, and so did the changed API test files on their own.
- ESLint (API, web) and the web typecheck passed in `pre-pr` on both.
- Order: on A, the contract tests and the complete guards ran before the last commit (the SQL Server timeout) and the last merge from main. After them I ran the backup suites and `pre-pr`; the locale tests ran after the commit. On B, everything but the API backup suite ran before the last merge from main, which brought a change to backup cleanup in the API.
- main has moved on since the last pushes.
- CI was running on both when this was written. I did not wait for it.

## Seen red first

- A: API `dashboard` and `jobs` 8, `mssql` 7, `bmr` 1; web Overview 8, SLA and Verification 10, SQL Server and Vault 6, Restore, Snapshots, VM restore, bare metal and Profiles 17, recovery tokens 10. Review fixes: API 8, web 10, SQL Server timeout 1 and 1.
- B: API 9, web 22. Review fixes: API 4, web 7. Two API tests were first red for the wrong reason (a mock was missing); corrected and seen red again on the old `dashboard.ts`. One test, that a discovery keeps the open row, first passed on the old code; corrected and then seen red.

## Not verified

- The complete API typecheck, the whole API unit suite, the whole web suite, the integration suites: CI.
- The page in a real browser; any action against a real agent or Hyper-V host.
- That Windows PowerShell 5.1 sends checkpoint times as `/Date(ms)/`: known behaviour, not seen here. The code reads both forms.
- The translations were not read by native speakers.

## Refused calls

None.

## Left open

- A machine removed from its Hyper-V host stays listed with its last state. The page says so; marking the row needs a change in the API.
- When the agent cannot read a host's checkpoints it reports none, so the page shows "none".
- The provider part of the attention list has a scan limit that it does not report, so the total can be too low in that case.
- Hyper-V and SQL Server backup routes were not checked for the "no answer in time" case; only discovery, checkpoint and power actions were changed.

## Decisions for the owner

1. "Run overdue" tries only the devices listed, at most 20, and says so. Should it run all of them?
2. A Hyper-V or SQL Server command without an answer in time now gives `504` with the code `command_timeout`, where it gave `200`. This is the one API change that is not purely additive.
3. "Run all" names a device whose policy has no backup destination and does not start it. The number in the question before the run does not count it.
4. A run is green only when nothing was left out. A backup that is already running is not a failure.
5. "All checks passing" needs at least one passed check. Failed checks are listed without a time limit, up to 50 per status, and a partial check counts as failing.
6. "Devices Protected" shows `--` when its reads failed.
7. A VM size counts as measured only with a complete hardware profile and a disk not raised above it. Everything else is a suggestion.
8. The recovery token search covers the pages already loaded, and the list says when it is cut.
9. Adding a legal hold does not ask first, because it can be released on the same page.
10. An unknown restore status is drawn as a warning.
