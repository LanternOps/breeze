# Handoff: backup pages, what earlier packages left

- **Work branch:** `fix/backup-pages-rest`, made from `origin/fix/shared-parts-joined-7`, tip `468092dd96`.
- **Pull request:** none, as the brief asks. Title and text are under "Pull request text".
- `origin/main` was not merged.

## Findings

| # | page | finding (its code, then a few words) | result: fixed, was fixed already, left, needs the API | note |
|---|---|---|---|---|
| 1 | Profiles | P1, which policies use a profile | fixed | `GET /backup/profiles` rows have `policies` (id, name) beside the unchanged number. The page names them, links them for `devices:read`, and says how many more there are. Without the field it shows the number. |
| 2 | Jobs, details | P2, policy as an id | fixed | `GET /backup/jobs/:id` has `configurationPolicy`. Name and link; an id not visible to the reader stays an id; the feature link id is behind "Show details". |
| 2 | Jobs, details | P2, snapshot as an id | fixed | "Open this snapshot" leads to `#snapshots&snapshot=<id>`. |
| 3 | Overview | P3, "Total backups" tile | was fixed already | `BackupOverviewContent.tsx:331` opens the job list. |
| 3 | Overview | P3, Snapshots tile | needs the API | The count leaves out every partial restore point, the list only the private ones, so the numbers can differ. |
| 3 | Overview | P3, success rate, devices covered, storage | left | An average, a share and a size: no list shows the same number. |
| 3 | Overview, device health | P3, status and recency bars | needs the API | The device list has no such filter. |
| 3 | Verification | P3, Low readiness, Recent failures | was fixed already | `BackupVerificationOverview.tsx`. |
| 3 | Verification | P3, the average tiles | left | Averages have no rows. |
| 3 | Vault | P3, number of vaults, vaults with errors | was fixed already | `VaultDashboard.tsx:228` and `:235`. The size is a sum and no link. |
| 3 | SLA | P3, Active breaches | needs the API | `/backup/sla/events` has no filter for unresolved events. |
| 3 | SLA | P3, Compliance, average RPO and RTO | left | Averages have no rows. |
| 4 | Hyper-V | P4, power actions and messages | was fixed already | `HypervVMActions.tsx`. |
| 4 | SQL Server | P4, states and messages | was fixed already | `MssqlInstanceList.tsx`, `MssqlInstanceDrawer.tsx`, `MssqlBackupChains.tsx`. |
| 4 | Vault, SLA | P4, the forms | was fixed already | `VaultConfigDialog.tsx`, `SLAConfigDialog.tsx`. |
| 4 | Instant boot | P4, the error | was fixed already | `InstantBootStatus.tsx`. |
| 4 | Recovery tokens | P4, messages | fixed | `RecoveryBootstrapTab.tsx`, `recoveryTokens.ts`. |
| 4 | Snapshots | P4, message of the file list | fixed | `snapshotIndexState.ts`. |
| 4 | Jobs, Verification, device Backup tab | P4, units of a duration | fixed | New `durationUnits.ts`; English reads as before. |
| 4 | all | P4, sentences that the server writes | needs the API | Risk factors on Verification, "Device is ... cannot execute backup", failure reasons. |
| 5 | Profiles | P5, table | fixed | `BackupProfilesTab.tsx`. |
| 5 | SLA | P5, configurations and events | fixed | `SlaConfigList.tsx`, `SlaEventList.tsx`. |
| 5 | Device, Backup tab | P5, restore points | fixed | `RestorePointList.tsx`. |
| 5 | Device, Backup tab | P5, newest 20 jobs, VSS writers | left | Short fixed tables. |
| 5 | Snapshots | P5, files of a folder | left | A file browser with a folder tree, not a list of records. |
| 5 | Jobs, Overview health, Verification, Encryption keys, Hyper-V, SQL Server, Recovery tokens, Vault, cloud backup | P5, tables | was fixed already | Each mounts `ObjectList`; cloud items through `C2CItemsTable`. |
| 6 | Recovery tokens | P6, actions | was fixed already | Each request in `RecoveryBootstrapTab.tsx` is inside `runAction`. |
| 6 | Device, Backup tab | P6, protection of a restore point | fixed | `DeviceBackupTab.tsx`. |
| 6 | other backup and cloud backup pages | P6 | was fixed already | The health runs have their own result box; `overdueRunStore.ts` holds a documented `runaction-exempt`. |
| 7 | Profiles | P7, open profile, template | fixed | `#profiles&profile=<id or new>&template=`. |
| 7 | Snapshots | P7, snapshot, folder, search | fixed | `#snapshots&snapshot=&folder=&q=`. |
| 7 | SLA | P7, open form, pages of both lists | fixed | `sla=<id>`, prefixes `slas.` and `events.`. |
| 7 | Vault | P7, open form | fixed | `vault=<id>`. The filter was fixed already. |
| 7 | Hyper-V, VM restore | P7, snapshot, step, mode | fixed | `vmsnapshot`, `vmstep`, `vmmode`. The host and typed text are not in the address. |
| 7 | Restore | P7, step | left: changed elsewhere | `RestoreWizard.tsx` has an open change by somebody else. |
| 7 | Overview, Jobs, Verification, SQL Server, Recovery tokens, cloud backup | P7 | was fixed already | `useHashParam` or the prefix of the shared list. |
| 8 | SLA form, vault form, "Run all", cloud backup form | P8 | was fixed already | `SLAConfigDialog.tsx`, `VaultConfigDialog.tsx`, `BackupOverviewContent.tsx`, `C2CConfigForm.tsx`. |
| 8 | all | P8, questions of the browser | was fixed already | None left in the two folders (searched). |
| 8 | Snapshots; device, Backup tab | P8, hold and immutability | fixed | These changed data without a question. `SnapshotProtectionQuestion.tsx` asks; the requests are the same. |
| 9 | Profiles, job details | P9, policies | fixed | See 1 and 2. |
| 9 | Snapshots, Recovery tokens, SLA targets, Hyper-V, SQL Server, result of a run | P9, devices | fixed | In the result of a run, two devices of one name are no links. |
| 9 | Bare metal recovery | P9, snapshot | fixed | Leads to the snapshot, for a person who may read backups. |
| 9 | Cloud backup, jobs | P9, configuration | fixed | Opens the form, so only for a person who may change it. |
| 9 | Overview, "needs attention" | P9, devices | needs the API | The entry has no device id. |
| 9 | Restore | P9 | left: changed elsewhere | `RestoreWizard.tsx`. |
| - | `/dr` | every point | left: changed elsewhere | |

## For each point

1. **closed**
2. **closed**
3. **open**: the Snapshots tile, the health bars and the SLA tile "Active breaches" need a count or a filter from the API.
4. **open**: sentences that the server writes are English.
5. **closed**
6. **closed**
7. **open**: the step of the Restore tab (`RestoreWizard.tsx`), left because of the open change there.
8. **closed**
9. **open**: devices in "needs attention" on Overview need an id from the API, and `RestoreWizard.tsx` was left.

## What to look at in a browser

1. **Profiles**, one profile used by two or more configuration policies. Names beside the number, each opens its policy. Edit, type, Cancel: it asks. Reload with the form open: it opens again.
2. **Jobs**, a finished job of a device with a policy. Open the details: policy link, "Open this snapshot", "Show details".
3. **Snapshots**, two devices with an indexed snapshot each. Open a folder of the newest snapshot, reload: same snapshot, same folder. Then a search and a reload.
4. **Snapshots**, legal hold and immutability: the question names the restore point; confirm and release.
5. **SLA**, more than 25 events and an SLA with two target devices. Sort, next page, switch one off: the page of events stays. Edit, reload: the form opens again.
6. **Vault**, one vault: Edit, reload.
7. **Hyper-V**, "Restore as VM" with the preview features on: choose a snapshot, choose Instant boot, go to Review, reload. Still Instant boot; host and name are empty.
8. **Recovery tokens** in German, one token: no English message except one that the server wrote.
9. **Jobs** in German, a job of a few minutes: "12 Min. 3 Sek.".
10. **Overview**, "Run all" with one device offline: names in the result open the device.
11. **Cloud backup, jobs**, as a person who may and one who may not change configurations.
12. Items 1, 3, 5 and 7 at 390, 1024 and 1280 px.

## Deviations

- One file outside the two answers: `apps/api/src/services/featureLinkReaders.contract.test.ts` has an entry, with its reason, for the new reader of feature links. The contract test asks for it.
- The session instructions named another branch; the brief names `fix/backup-pages-rest`, so that one was used.
- The tests for the SLA lists, the links in the result of a run, the cloud backup links and the recovery token links were written together with the code and not seen red alone.
- No shared part was changed. I have no wish for one.

## Decisions for the owner

1. **Filter for unresolved SLA events**, a device id in "needs attention", one rule for counting snapshots, and a status and recency filter for device health. Recommendation: one small API package; points 3 and 9 then close.
2. **Words of the server.** Recommendation: send codes beside the text and translate on the page.
3. **The VM restore keeps snapshot, step and mode, not the host or typed text.** Recommendation: keep; a link must not choose a host.
4. **A folder path and a file search are in the address of Snapshots**, so a copied link holds them. Recommendation: keep.
5. **The configuration in a cloud backup job is a link only for a person who may change it**, as it opens the form. Recommendation: keep.
6. **A link to a form that the person may not change opens nothing and says nothing** (SLA, Vault, Profiles). Recommendation: accept.

## Review

Review run: in-session reviewer subagent. No must-fix finding, four should-fix, six small ones.

- Fixed: the restore mode could change with a reload; one Retry left other folders unread; a folder could stand in the address without its snapshot; new device links did not look at the permission; a job with a policy that the reader may not see read "--"; a test name that said more than the test.
- Not fixed, small: Back after closing a profile form can need a second press; a linked folder beyond the first page of its parent is open at the right but not marked in the tree; a link to a missing snapshot is not reported while a search error stands.

## For the next waves

- `useFormInAddress.ts` opens the form of one record from the address and reports a missing one.
- `durationUnits.ts` writes a length of time in the person's language; `DeviceNameLink.tsx` links a device only for a person who may open it.
- `snapshotAddress.ts` (`buildSnapshotHash`) is the link to a snapshot; a job id works too.

## Checks

| check | result |
|---|---|
| Web tests: backup, c2c, `components/shared`, `src/lib/__tests__`, `src/lib/i18n`, `src/locales` and every test that reads the source from disk | 429 of 429 files, 8861 passed, 1 todo |
| All API contract tests (`npx vitest run contract`) | 296 of 296 files, 9716 passed, 3 skipped. An earlier run had 1 failure, the missing entry named under Deviations. |
| API tests beside the change (`src/routes/backup/`) | 46 files, 1955 passed |
| Integration, real database: `backupPolicyNames` (new) | 4 of 4 |
| Integration: `backupJobsListLimit`, `ownOrgReadWithoutOrgsRead`, `backupProfilesPartnerRls` | 61 passed |
| API typecheck, `tsconfig.src.json`, then `tsconfig.tests.json` | both passed |
| `pnpm pre-pr`, complete, after the last code change (lint, `astro check`, typechecks, repository contracts) | 65 passed, 0 failed |
| Docs search | `backup/profiles.mdx` and `backup/sla.mdx` changed to fit |

An earlier `astro check` found a missing import in `MssqlDashboard.tsx`, which the tests had not caught. It is fixed, and `pre-pr` passes after it.

**Seen red first:** the new API fields; 3 of 4 cases of the new integration test, with the visibility rule taken out; the questions before a protection change, the refusal message and the list of restore points on the device's Backup tab.

**Refused calls:** none.

**Not verified:** nothing was looked at in a browser, also not the widths 390, 1024 and 1280 px. Playwright specs were not run. The complete API and web unit suites, and all other integration suites, are left to CI.

## Release note

Backup profiles now name the configuration policies that use them, and job details lead to the policy and the snapshot. SLA targets, breach events, profiles and restore points can be sorted and paged, and a reload of a backup page keeps the open snapshot, folder, form or restore step. Legal hold and immutability now ask before they change.

## Pull request text

Title: `fix(backup): name policies, link records and keep the place on the backup pages`

```markdown
Refs #14986, #14905

## What changes

- **Profiles** name the configuration policies that use them, each a link for a person who may open it. `GET /backup/profiles` rows gain `policies`, limited to what the reader may see; the number stays as it was.
- **Job details** name and link the configuration policy and open the snapshot. `GET /backup/jobs/:id` gains `configurationPolicy`. The ids for support are behind "Show details".
- **SLA configurations, breach events, profiles and restore points** use the shared list, with sorting, columns and pages.
- **A reload keeps the place:** open profile, snapshot with folder and search, SLA and vault form, and the VM restore's snapshot, step and mode. No host and no typed text goes into the address.
- **Legal hold and immutability** ask first. The requests are the same.
- **Recovery token messages and the units of durations** are in the person's language.
- **Devices, snapshots and cloud backup configurations** are links where the reader may open them.

Only fields were added on the server. No migration.

## Evidence

- Web tests of backup, cloud backup, shared parts, locales and every test that reads the source: 429 files, 8861 passed
- API contract tests: 296 files, 9716 passed
- API tests of `src/routes/backup/`: 46 files, 1955 passed
- Integration: `backupPolicyNames` 4 passed; the existing suites for the same routes 61 passed
- API typecheck, both halves: passed
- `pnpm pre-pr`: 65 passed, 0 failed
- Review run: in-session reviewer subagent

## Not verified

- Nothing was looked at in a browser, also not at 390, 1024 and 1280 px
- Playwright specs were not run
- The complete unit suites and the other integration suites are left to CI

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_01Pmtbur5UaTGeDha4SA2ozh
```
