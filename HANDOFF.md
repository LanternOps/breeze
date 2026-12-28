# Handoff: backup pages, names, numbers, tables and forms

| # | page | finding | result | note |
|---|---|---|---|---|
| 1 | Restore | F27 "Start restore" grey without a reason, steps in any order | fixed | File restore. In the restore as VM the steps can still be opened in any order (the finding is about the file restore); its start is off, with the reason, while a choice or a size is missing. |
| 2 | Hyper-V | F29 host of a VM | fixed | Column with a link to the device, searchable and filterable. |
| 3 | Profiles | F32 which policies use a profile | needs the API | Only a refused deletion names them; those are links now. The list answers a count only, and for a profile known to be in use the page sends no deletion, so the normal case still shows the count. |
| 4 | Jobs | F41 snapshot, policy and feature link as ids | needs the API | Fixed: the snapshot leads to the restore tab, only where that works. Policy and feature link have no name or target in the answer. |
| 5 | Overview, Verification, Vault, SLA | F44 tiles open nothing | fixed in part, rest left | Opens: all backups; low readiness and recent failures, when the list below holds exactly the counted rows. Left as text, because no list shows exactly the rows: snapshots, success rate (24 h), devices with a restore point, storage, average and high readiness, SLA breaches and averages. Vault: left, other work. |
| 6 | SLA, Restore as VM | F46 a cleared number field gets another number | fixed | The 30 days field was fixed already: seen in `SLAConfigDialog.tsx`. |
| 7 | SLA | F47 a target shows only the number of devices | fixed | Round 1 showed counts only. Now the first three devices and the first three groups by name, then "and N more"; the number alone when no name could be read. |
| 8 | Hyper-V | F49 no filter entry for Starting, Stopping, Unknown | fixed | |
| 9 | all | SF1 page header by hand | was fixed already | Seen in `BackupDashboard.tsx` (`PageHeader`) and `BackupDashboard.header.test.tsx`. `/c2c`: left, other work. |
| 10 | several | SF3 English in every language | fixed in part, rest left | Fixed: Hyper-V power actions and messages, SQL Server, SLA form, instant boot, overview, job list. Left, other work: vault form, recovery tokens, `/dr`. |
| 11 | all | SF4 tab strip by hand | fixed | `/dr`: left, other work. |
| 12 | several | SF5 tables by hand | fixed in part, rest left | Hyper-V fixed; jobs were on the shared list already (`BackupJobList.tsx`). Left for the size of this PR: SQL Server (nested), profiles, verification, SLA. The device table of the backup health is paged by the server; sorting it needs the API. |
| 13 | Recovery tokens | SF6 actions skip `runAction` | left | Other work (`RecoveryBootstrapTab.tsx`, `/dr`). |
| 14 | several | SF7 address | fixed in part, rest left | Hyper-V filter, search, sorting and open machine; SQL Server search and open instance. Left: the step of a restore (see decisions). `/dr`, `/c2c`: other work. |
| 15 | Overview, SLA, provider card | SF8 dialogs by hand or the browser's | fixed in part, rest left | Fixed: SLA form, "Run all", the browser question of the provider card. Left, other work: vault form, the questions in `SnapshotBrowser.tsx` and `RecoveryBootstrapTab.tsx`, `/c2c`. |
| 16 | several | SF9 devices, plans, policies in plain text | fixed in part, rest left | Fixed: Hyper-V, restore, recent jobs, overdue devices, instant boot, policies of a refused deletion. `/dr`: other work. |

## Round 2

| # | point | result | note |
|---|---|---|---|
| 1 | Host of the opened Hyper-V machine | fixed | Link to the device in the window; the host is in every question, in "waiting", "no answer came back", "run again" and in the messages. The requests are unchanged. |
| 2 | Host name without a backup policy | fixed | `GET /backup/hyperv/vms` returns `deviceName` and `deviceHostname`; the page uses them first. The read per host is not used by the page and is unchanged. |
| 3 | A link to a machine or an SQL Server instance that is not in the list | fixed | Said once the list was read, also when it is empty, and the key leaves the address. Nothing while it loads or when it could not be read. |
| 4 | "Restore from this snapshot" on SQL Server and Hyper-V jobs | fixed | |
| 5 | SLA names | fixed: the names are shown | With the reads that the SLA form uses already. The docs line now says "the first three of each, then how many more". |
| 6 | Plural of `openAllJobs` | fixed | `_one` and `_other` in all 8 languages, like the other keys of that file. |
| 7 | `hypervDashboard.actions` | removed | In all 8 languages. |
| 8 | Host offline | fixed | Shown for every state but "online", because the server sends to an online host only. "Refresh" beside it reads the state again. A host without a Hyper-V policy has no known state here: nothing is said. |
| 9 | Controls follow the permission of the route | fixed | `devices:execute` for power, checkpoints, both discoveries, the SQL Server backup and "Run all"; with `backup:read` for the start of a restore. "Run overdue backups" follows too (same permission). In a restore a line says that the role cannot start it. |
| 10 | Gap of the label "Device" | fixed | An inline label takes no margin. The same fault is fixed at five more labels of the two restore wizards. |

| test asked for | result | seen red by |
|---|---|---|
| Same-named machines on two hosts, sort, refresh, Start | added for each of the two machines, whole address checked | finding the open machine by its name instead of its id |
| Body of a restore that was opened from a job | added | sending the id of the link |
| Least disk of the instant boot | added, with the one of the full restore | a least size of 1 GB for both |
| SLA form: question before closing | added for devices, groups, RPO, RTO, days of grace and both switches | leaving out each of the seven, one at a time |

## Pull request

#15611, https://github.com/LanternOps/breeze/pull/15611 (branch `fix/backup-pages-say-more`, 2,855 changed lines without locale files)

## Needs the API

- F32: `GET /backup/profiles` with the policies (id, name) behind `inUseByPolicies`.
- F41: name and target of `policyId` and `featureLinkId` in the job details.
- SF5: sorting for the backup health device table.

## Look at these in a browser

| page | state |
|---|---|
| `/backup` at 390, 1024, 1280 px | tab strip: scrolls at 390, "More" menu when the tabs do not fit |
| `/backup#hyperv` | two hosts, one VM Starting, one without a known state; press Manage, start a VM, then with its host offline |
| `/backup#restore` | nothing chosen: later steps off, reason beside the button |
| `/backup#hyperv`, restore as VM | empty Memory on VM Specs, then press Review: start is off with the reason |
| `/backup#overview` | "Run all backups" (Cancel has the focus); press the number of all backups |
| `/backup#overview&page=1` | details of a completed job: "Restore from this snapshot"; none on a part of a backup |
| `/backup#hyperv&vm=<unknown id>`, `/backup#mssql&instance=<unknown id>` | the note, and the address after it |
| `/backup#hyperv`, `#mssql`, `#overview`, `#restore` with a role that only reads | lists without actions |
| `/backup#sla` | target with more than three devices, for a device and for a group; the form with an emptied number |
| `/backup#verification` | one device with low readiness: press the number |
| `/backup#mssql` | search, open an instance, reload |
| `/backup#profiles` | delete a profile that a policy started to use after the page was opened |
| device page, provider card | Unlink |

## Checks

- `vitest run src/components/backup`: 1725 passed
- `vitest run src/lib/__tests__ src/lib/i18n src/locales` with the filter field labels, page history, palette entries and scroll tests: 2072 passed
- API: `routes/backup/hyperv`, `ownOrgReadGate` and `offsetPaginationOrdering`: 145 passed
- API contract tests (`vitest run contract`): 9684 passed, 3 skipped (before the last merge of `main`)
- `eslint` on the backup pages: clean
- `pnpm pre-pr` on the merged state, before a last commit that changes one web test only (web typecheck, eslint and the backup tests run after it): 62 of 63 checks passed. The API typecheck did not finish: the machine ran out of memory in its half for the test files. On their own, the API sources (`tsconfig.src.json`) and the changed test file typecheck without errors; the rest of the test files is left to CI
- `vitest run src/components/shared`: 1671 passed in round 1; no shared part changed since

- Search in `apps/docs/src/content/docs/backup`: Hyper-V list, SLA list and profile deletion changed in `hyperv.mdx`, `sla.mdx`, `profiles.mdx`
- `api-reference.mdx` (the two names) and `sla.mdx` (names) changed in round 2

## Seen red first

- SLA: 8 tests. Hyper-V: 5 (host link, three states in the filter, address). Restore: 15.
- Overview, jobs, profiles, instant boot, provider card: 8, by running them against the former files.
- SQL Server and verification: 17 (new ones and those that use the renamed button).
- Review findings: the start of a restore with an emptied size (both kinds), "Run all" after leaving the tab, a restore link on a part of a backup, the state in the opened machine.
- Round 2: written before its tests, which were then run against the former code: 31 web tests and 1 API test failed there. The tests for behaviour that was right already were checked by breaking the code (table above).
- Not test first: the code of the overview batch was written before its tests; they were then run against the former code. The tab strip was changed together with its tests and not run against the former strip.

## Review summary

Round 2 follows an independent review; no further review was run.

Review run: in-session reviewer subagent. One round, five findings and seven smaller ones.

- Fixed: a restore as VM could be started from Review with an emptied size; the opened Hyper-V machine hid its state and that it may be old; "Run all" could ask after the person had left the tab; the restore link on a part of a backup; an older answer could replace the discovery targets; no sign of a refresh; an unused locale key; the focus on Cancel is tested.
- Corrected in text: the claim and the docs about the policies of a profile (F32).
- Left: pressing the tile of all backups when that list is already open changes the address but does not scroll; the shared tab strip may scroll the page up or down by the least amount to show a tab (shared part, no fault shown).

## Not verified

- Nothing was looked at in a browser; the widths 390, 1024 and 1280 were not measured.
- No Playwright spec uses a changed control; none was changed or run.
- The whole API and web unit suites and the integration suites were left to CI. The typecheck of the API test files, but for the changed one, is left to CI (out of memory here).
- No real Hyper-V or SQL Server host was used.

## Decisions for the owner

1. The step of a restore is not in the address: a reload would open a later step without the choices made before it. Put the whole form in the address, or leave it?
2. The tables of SQL Server, profiles, verification and SLA: a PR of their own?

## Private

None. The note of round 1 is settled by point 9.

## Refused calls

None.

## Release note

Backup pages: Hyper-V machines show their host and can be filtered by state and host, SLA targets name their first devices and groups, actions show only for people who may use them, restores say what is still missing, and the backup tabs, the SQL Server tab and the Hyper-V messages are translated and keyboard friendly.
