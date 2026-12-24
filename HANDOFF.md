# Handoff: backup and remote pages, defects found in a browser check

- Pull request: #15243, https://github.com/LanternOps/breeze/pull/15243
- Branch: `fix/backup-and-remote-page-details` (from `origin/main`, merged with it twice)

## Points

Every point was still true on `origin/main`. None was skipped.

| # | Point | State |
|---|---|---|
| 1 | Job details drawer: padding and scroll | done |
| 2 | Restore as VM offers only suitable backups; the routes answer 400 | done. Suitable: file backups and whole machine images. Refused: SQL Server, Hyper-V exports, the system state alone, and for the Hyper-V engine a system that is not Windows |
| 3 | Back after choosing a tab | done, one helper `lib/usePageHistory.ts`, used by 31 pages or tab strips |
| 4 | Backup health after runs that failed before they started | done in the shared ordering |
| 5 | Device Backup tab after a cancelled run | done |
| 6 | "Sent to the device" for a job never sent | done, same words in the job list |
| 7 | "Devices Protected" | done, now "Devices with a restore point" |
| 8 | Organization without any backup | done |
| 9 | Job list: kind, width at 1440 px, own refresh | done |
| 10 | Stop asks; toast; ticks | done for the job list. The Stop button of the Device Backup tab is unchanged (brief: keep to points 5 and 6 there) |
| 11 | Snapshot without a label in the review; 151 cards | done, 12 cards at a time |
| 12 | Raw tags, "Unassigned", encryption tab, destination state | done |
| 13 | Access texts and buttons | done, but `BackupVerificationTab.tsx` is on the do-not-touch list |
| 14 | Profile list by organization | done |
| 15 | 45 seconds for `/system-tools` | done. The process list (75 s) and bulk file operations (per item) wait longer, because the server does |
| 16 | Terminal, zeros while loading, dialog roles | done, but the dialogs of `RegistryEditor.tsx` are on the do-not-touch list |
| 17 | Session filters in the address, duration, trash text | done |
| 18 | `/backup` in German and the other languages | done for tabs, tiles, wizard steps and buttons, early access notes, job states and changed block tracking ("Ein", "Activado", "Attivo"). Left: status words of the Hyper-V, SQL Server and instant boot tables, and messages inside Recovery Bootstrap and Snapshots, are still English |
| 19 | 390 px, tab strip | done, page width 390 on both tabs |

## The two other branches

- `fix/small-followups-reads-and-backups` landed on `main` during this work. It is merged; the conflicts kept both sides.
- `fix/device-record-organization-and-maintenance` was not on the remote, so it could not be read. `DeviceBackupTab.tsx` changes only the lines of points 5 and 6.

## Seen red before the change

| Point | Failing tests |
|---|---|
| 1, 2 | API 11, web 6 |
| 3 | 33 of 33 |
| 4 | 3 of 9 |
| 5, 6, 9, 10 | web 22, API 2 |
| 7, 8, 12 | API 4, web 8. Written after the change; shown red by checking out the old source |
| 11 | 4 |
| 13, 14 | API 4, web 11 and 2 |
| 15, 16, 17 | web 17 |
| 18, 19 | web 11 of 16. The two tests of the 390 px columns were added with the change and not seen red; the overflow of Snapshots (49 px) was measured in the browser before |
| Review fixes | shared 1, API 4, web 3 |

## Checks

| Check | Result |
|---|---|
| Web: `backup`, `remote`, `dr`, `discovery`, `analytics` | 3173 passed |
| Web: `src/lib` | 4725 passed, 1 todo |
| Web: `src/lib/i18n`, `src/locales`, session history | 1042 passed |
| API: `routes/backup`, `services/backup*`, VM restore, AI backup tools | 5169 passed, 1 skipped |
| API contract tests (`npx vitest run contract`) | 9491 passed, 3 skipped |
| Database suites `backup*` | 1364 passed, 13 skipped, 2 failed. Both are in `backupGcReclamation`: they lock a folder with `chmod`, which does not stop the root user this ran as. This PR changes nothing there; CI decides |
| `test:rls-coverage` | 117 passed |
| `node --test .github/scripts/*.test.mjs` | 1652 passed |
| Typecheck, web | passed |
| Typecheck, API | **not completed**: the test half was stopped for lack of memory, also when run alone. The runtime half and the changed test files passed. Left to CI |
| `pnpm pre-pr` | 58 passed, 3 failed: eslint and typecheck of web (one lint directive, types in one new test; both fixed, both commands pass now) and the API typecheck above |

## Review

One in-session reviewer subagent, nine findings. Fixed: a run cancelled in the queue hid a failing device; system state backups were offered as machines; the 45 s limit was shorter than the server's wait for processes and bulk file operations; a user filter from a link had no control; a temporary name lookup failure read as a typing error; "Set up backup" for a role that cannot; the restore point query had no database test. Not changed: a run that failed before it started still ranks above an older run that is still going (the brief asks for creation time); the page list test of `usePageHistory` matches source text (behaviour is covered by `samePageHistory.test.ts` and the tab strip tests).

## Refused calls

None.

## Not verified

- No real device or agent: terminal, restore, instant boot and file operations ran against mocks.
- Recovery Bootstrap was reproduced at 390 px only after the fix with tokens in the list; the 157 px were not measured before it.
- Translations were not read by native speakers.
- `/backup` in German was checked by tests, not in the browser.

## Decisions for the owner

1. The words for what a cancelled or skipped run means for health: it says nothing, so the run before it counts.
2. "Devices with a restore point" also counts a device covered by a connected third-party provider, so it can be higher than the number in the health view, which looks at a window of time.
3. Destinations tested before this change show no last-test state until they are tested again.
4. With all organizations in the header, the Profiles tab now works, and a new profile there can only be for all organizations.
5. A shell that prints nothing keeps the terminal on "Waiting for the device...", although typing works.
6. A file backup whose completeness is not known stays on offer in Restore as VM.

## Release note

The backup pages now say what really happened: failed, cancelled and waiting backups are named as such, Restore as VM offers only backups that can become a machine, and `/backup` is translated in all languages. Remote Tools shows the device's own answer instead of timing out early, and session history filters can be bookmarked.
