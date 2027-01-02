# `/backup`: Backup

- Component: `components/backup/BackupDashboard.tsx`. Type: Overview.
- Marked in code at `613231353701d6a004dae27bce65611850a3dca5`, 2026-12-22. In the app: not run.
- Not looked at: `backupJobListActions` and `SnapshotIndexNotice`; `BackupVerificationTab`, which is not part of this page; what each role sees; the live behaviour of a backup, a restore or a discovery. Encryption, Instant boot and the full VM restore are hidden by default and were read in code only.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Partial | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Partial | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | Pass | code |
| 8 | One action, one dialog | Partial | code |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Fail | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Fail | code |

Shared faults on this page, described once in the [area README](README.md#shared-faults): SF1 (rule 13), SF2 (rule 15), SF3 (rule 4), SF4 (rule 13), SF5 (rule 13), SF6 (rule 9), SF7 (rule 12), SF8 (rule 14), SF9 (rule 2).

## Tabs

| Tab | Where it differs |
|---|---|
| Overview (opens first) | Health table, tiles, recent jobs, overdue devices and attention items. The jobs list is the shared list with a drawer, the best part of the page for rules 13 and 14. F1, F17 to F24, F38 to F44. |
| Verification | Has a Try again, but one failed read hides the whole tab (`components/backup/BackupVerificationOverview.tsx:100-102`). F5, F44. |
| Profiles | Uses `runAction` for its changes. F32, F33. |
| Snapshots | A picker and a file tree, no list. F14, F25, F26, F46. |
| Restore | A wizard of five steps with the history below it. F3, F13, F14, F27, F28. |
| SQL Server | F8, F30, F31. |
| Hyper-V | Also holds the VM restore wizard. F6 to F8, F11, F12, F27, F29, F49. |
| Vault | Links each device. F9, F10, F44. |
| SLA | Links each device. F2, F34, F44, F46 to F48. |
| Encryption | Hidden unless the feature is on. A hand-written table. Only SF2 and SF5. |
| Recovery Bootstrap | The bare-metal panel and the recovery tokens. F4, F15, F16, F34 to F37. |

## Findings

### F1. When the overdue or the attention list cannot be worked out, the Overview says that all is well.
- Rule: 15. Mark: Fail.
- Evidence: The API answers with an empty list and `attentionError` (`apps/api/src/routes/backup/dashboard.ts:747-751`, the reads that can fail are caught at `:394-398`, `:633-637` and `:674-677`). Nothing in `apps/web/src` reads that name (a search for `attentionError` finds nothing), and the page writes "No active alerts. Backup health looks good." (`components/backup/BackupOverviewContent.tsx:452-454`) and "All devices are on schedule. Nothing overdue." (`:408-410`), verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: Read the flag and show in that card that the list could not be read, with Retry. Filed: . Fixed: .

### F2. When the SLA summary, events or targets cannot be read, the SLA tab shows a green check with "no breach events", 0 active breaches and "no SLA configurations".
- Rule: 15. Mark: Fail.
- Evidence: `components/backup/SLADashboard.tsx:116-117` sets one general message; below it the empty texts at `:271-272` and `:335-338` and the zeros at `:161` and `:222` are drawn as if they were the answer, verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: The error state with Retry in the part that failed, and a dash in its tile. Filed: . Fixed: .

### F3. A cancelled restore is drawn green with a check mark in Recent restore history.
- Rule: 15. Mark: Fail.
- Evidence: `components/backup/RestoreWizard.tsx:1143-1164`: every end whose name does not contain "fail" gets the success look, verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: Success only for a completed restore; a neutral look for cancelled and a warning for partial. Filed: . Fixed: .

### F4. The snapshot choice for a recovery token does not say which device a backup came from, and the first one in the organization is already chosen.
- Rule: 4. Mark: Partial.
- Evidence: The option shows only the label (`components/backup/RecoveryBootstrapTab.tsx:1231`), the list leaves the device name out when it is read (`:612-618`) and the first is preselected (`:625-626`). The label of a device backup is "Backup" and a date (`apps/api/src/services/backupResultPersistence.ts:350-368`), so backups of several devices on one day read the same, verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: Device name, date and time in each option, as the VM restore wizard does on its cards; nothing chosen beforehand. Filed: . Fixed: .

### F5. The Verification tab says "No failed verifications. All checks passing." while failures exist, or when no check ever ran.
- Rule: 15. Mark: Fail.
- Evidence: It reads the newest 50 checks of any result (`components/backup/BackupVerificationOverview.tsx:97`), keeps the failed ones (`:125-127`) and writes the sentence when none is left (`:229-231`); the tile above takes its number from another read (`:170`, `:220`), verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: Ask the API for failed checks, and use a separate text for "never checked". Filed: . Fixed: .

### F6. After Start, Stop or a checkpoint action the Hyper-V tab goes on showing the old state and the old checkpoints until someone runs a discovery.
- Rule: 9. Mark: Fail.
- Evidence: The page reads its list again (`components/backup/HypervVMActions.tsx:98`, `:136`, `components/backup/HypervDashboard.tsx:106`), but the list comes from the stored table, and only discovery writes that table (`apps/api/src/routes/backup/hyperv.ts:301`, the one place that a search for `hypervVms` writes finds; the state route starts at `:860`), verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: Store the new state from the command's result, or run a discovery for that host after the action and say so. Filed: . Fixed: .

### F7. Applying a checkpoint, which takes the VM back to an earlier state, starts on one click, while deleting one asks first.
- Rule: 9. Mark: Fail.
- Evidence: `components/backup/HypervVMActions.tsx:233-244` against `:111-115`; the name has to be typed (`:211-219`) though the tree beside it lists the checkpoints (`components/backup/HypervDashboard.tsx:593-609`), verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: Choose the checkpoint in the tree, and `ConfirmDialog` with the VM and the checkpoint named. Filed: . Fixed: .

### F8. "SQL Server discovery completed." is shown also when the result could not be read or stored; a first discovery that finds or stores nothing shows no message at all.
- Rule: 9. Mark: Fail.
- Evidence: `apps/api/src/routes/backup/mssql.ts:291-296` answers with the raw output and status 200, and the comment there says that this reads as a success; the page writes the message all the same (`components/backup/MssqlDashboard.tsx:164-165`), but draws it only when an instance is known (`:338-342`, after the empty state at `:266-313`). Hyper-V discovery answers the same way when the result cannot be read (`apps/api/src/routes/backup/hyperv.ts:294-296`, message at `components/backup/HypervDashboard.tsx:162`), verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: An error from the API in this case, or a message with the number of instances found. Filed: . Fixed: .

### F9. The vault table always says 0 snapshots.
- Rule: 15. Mark: Fail.
- Evidence: `components/backup/VaultDashboard.tsx:323` draws `snapshotCount ?? 0`; the API's answer has no such field (`apps/api/src/routes/backup/vault.ts:459-475`), so the value is never there. An unknown size is drawn as 0 B in the same way (`components/backup/VaultDashboard.tsx:326`) and counts as 0 in the total (`:185`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: Drop the column or send the number; `MissingValue` for a size that is not known. Filed: . Fixed: .

### F10. Deactivating a vault happens on one click, without a question or a message, and the page has no way to activate it again.
- Rule: 9. Mark: Fail.
- Evidence: `components/backup/VaultDashboard.tsx:145-165` (no `successMessage`), button `:348-354`; `isActive` is not in what the edit dialog sends (`components/backup/VaultConfigDialog.tsx:88-100`), verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: `ConfirmDialog`, a message, and Activate on an inactive vault. Filed: . Fixed: .

### F11. The VM restore wizard says "No snapshots available" when the snapshots could not be read.
- Rule: 15. Mark: Fail.
- Evidence: `components/backup/VMRestoreWizard.tsx:326-341` does nothing when the answer is refused; the text is at `:586-588`, verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: The error state with Retry. Filed: . Fixed: .

### F12. When the size of the new VM cannot be estimated, 4096 MB, 2 CPUs and 80 GB stand in the form as if they had been measured.
- Rule: 15. Mark: Fail.
- Evidence: Fixed starting values at `components/backup/VMRestoreWizard.tsx:262-264`; a failed estimate leaves them, or those of the snapshot chosen before, in place (`:356-369`), under a text that says "Pre-filled from the backup hardware profile" (`components/backup/VMRestoreSpecsStep.tsx:33`), verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: Say that no estimate was found, and leave the fields for the user to fill in. Filed: . Fixed: .

### F13. When the restore history cannot be read, it is simply not there: only a general error stands at the top of the tab, without Retry.
- Rule: 15. Mark: Fail.
- Evidence: `components/backup/RestoreWizard.tsx:237-238` sets the general error, drawn at `:600-604`; the history is drawn only while one is known or loading (`:1006`), verified in code.
- Cost: B. Size: S.
- Belongs to: S1.
- Fix: The error state with Retry in place of the history. Filed: . Fixed: .

### F14. Snapshots says "The backup may still be processing" for a snapshot whose files could not be read, and Restore says that it has no files.
- Rule: 15. Mark: Fail.
- Evidence: `components/backup/SnapshotBrowser.tsx:270-284` drops the folder after a failed read, so `:1084-1093` draws the empty text; `components/backup/RestoreWizard.tsx:727-734` under the error at `:594-598`, verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: The error state with Retry in place of the file list. Filed: . Fixed: .

### F15. The bare-metal panel shows "preparing" with a spinner for ever when the file index failed or was never made.
- Rule: 15. Mark: Fail.
- Evidence: `components/backup/BareMetalRecoveryPanel.tsx:420-428` treats every index state other than complete as under way, verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: A text of its own for failed and for none, with what to do next. Filed: . Fixed: .

### F16. The bare-metal panel shows the last recovery without the device or the snapshot it was for.
- Rule: 2. Mark: Partial.
- Evidence: `components/backup/BareMetalRecoveryPanel.tsx:165-166` takes the first of the organization's recoveries and draws it at `:408-466`; the snapshot choice in the form names no device either (`:314-328`), verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: Device, linked, and snapshot time in the status block; the device in each option. Filed: . Fixed: .

### F17. Overdue devices and attention items stop at 20 and the page does not say so; "Run overdue" starts only the ones shown.
- Rule: 15. Mark: Fail.
- Evidence: `apps/api/src/routes/backup/dashboard.ts:413` and `:433` for overdue, `:74` and `:746` for attention; `components/backup/BackupDashboard.tsx:322` starts what is in the list, verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: Send the total, show "20 of N" with a link to the whole set, and run the whole set. Filed: . Fixed: .

### F18. With all organizations selected only the health table is left: the tabs are gone without a word, and a link to a tab does nothing.
- Rule: 10. Mark: Partial.
- Evidence: `components/backup/BackupDashboard.tsx:584-590`, verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: Keep the tab strip and let each tab say that it needs one organization, with the picker. Filed: . Fixed: .

### F19. The health table says that no device matches the filters while the first read is still running, and also when there is no backup data at all.
- Rule: 15. Mark: Fail.
- Evidence: `components/backup/BackupHealthOverview.tsx:218` draws the table whenever there is no error, also while loading (`:215`); `components/backup/BackupHealthDeviceTable.tsx:76-81` has one text for all three, verified in code.
- Cost: B. Size: S.
- Belongs to: S1.
- Fix: `LoadingState`, `NoMatchState` and an empty state that leads to the backup policy. Filed: . Fixed: .

### F20. "Run overdue" starts backups on every listed device at once without asking, while "Run all" asks first.
- Rule: 9. Mark: Fail.
- Evidence: `components/backup/BackupDashboard.tsx:321-369`, button `components/backup/BackupOverviewContent.tsx:433-441`, against the dialog at `components/backup/BackupOverviewContent.tsx:515-577`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: The same confirmation, with the number of devices. Filed: . Fixed: .

### F21. The result of a run stands in a green box also when some or all backups failed to start.
- Rule: 9. Mark: Fail.
- Evidence: `components/backup/BackupOverviewContent.tsx:195-205`; the texts with "failed" come from `components/backup/BackupDashboard.tsx:300-305` and `:357-361`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: A warning when something failed or was skipped, an error when nothing started. Filed: . Fixed: .

### F22. "Success Rate (24h)" reads 0% when no backup finished in the last 24 hours.
- Rule: 4. Mark: Partial.
- Evidence: `components/backup/BackupDashboard.tsx:202-204`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: A dash when there is nothing to count. Filed: . Fixed: .

### F23. The spinner for the Overview replaces the whole page, all tabs included, on opening and after every run.
- Rule: 15. Mark: Fail.
- Evidence: `components/backup/BackupDashboard.tsx:435-444`, called again at `:306` and `:362`; the SQL Server tab does the same for itself (`components/backup/MssqlDashboard.tsx:102`, `:240`), verified in code.
- Cost: B. Size: S.
- Belongs to: S1.
- Fix: Keep the tab strip and the data, and show loading only in the part that is read. Filed: . Fixed: .

### F24. An overdue device shows its last backup as a raw server timestamp and always "Unassigned" as its owner.
- Rule: 4. Mark: Partial.
- Evidence: `components/backup/BackupOverviewContent.tsx:426` and `:420`; the API sends no owner (`apps/api/src/routes/backup/dashboard.ts:427-432`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: The shared date format, and the organization or site in place of the owner. Filed: . Fixed: .

### F25. Two backups of one device on the same day cannot be told apart in the snapshot picker.
- Rule: 4. Mark: Partial.
- Evidence: `components/backup/SnapshotBrowser.tsx:131-137` shows device and label, and the label holds a date without a time (`apps/api/src/services/backupResultPersistence.ts:350-368`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: The time in the option. Filed: . Fixed: .

### F26. In Snapshots, releasing a hold and making a snapshot immutable at the provider start without a confirmation, and the note that the second cannot be undone from Breeze comes only afterwards.
- Rule: 9. Mark: Fail.
- Evidence: `components/backup/SnapshotBrowser.tsx:811-846`; only a reason has to be typed (`:361-365`); the note is drawn when the snapshot already is immutable (`:847-850`), verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: `ConfirmDialog` that says what cannot be undone. Filed: . Fixed: .

### F27. In the file restore, "Start restore" is grey without a reason beside it, and the steps can be clicked in any order.
- Rule: 9. Mark: Fail.
- Evidence: `components/backup/RestoreWizard.tsx:987-996` and `:625-641`; the VM restore wizard explains only a missing name (`components/backup/VMRestoreWizard.tsx:843`, `:827`, steps `:560-574`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: Say beside the button what is missing, and open a step only when the ones before it are filled in. Filed: . Fixed: .

### F28. Cancelling a running restore asks nothing.
- Rule: 9. Mark: Fail.
- Evidence: `components/backup/RestoreWizard.tsx:1018-1029`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: `ConfirmDialog` that names the device and says what stays behind. Filed: . Fixed: .

### F29. The Hyper-V table does not say which host a VM is on.
- Rule: 2. Mark: Partial.
- Evidence: Columns at `components/backup/HypervDashboard.tsx:423-434`, cells at `:502-552`; the host appears only in a filter, where an unknown host is 8 characters of an id (`:412`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: A host column with a link to the device. Filed: . Fixed: .

### F30. The SQL Server tables do not say which device an instance or a backup chain is on.
- Rule: 2. Mark: Partial.
- Evidence: `components/backup/MssqlDashboard.tsx:491-496` and `:408-413`; an unknown port is drawn as 1433 (`:499`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: A device column with a link; a dash for a port that is not known. Filed: . Fixed: .

### F31. Once one SQL Server instance is known, a second server can no longer be discovered from the page.
- Rule: 3. Mark: Partial.
- Evidence: Discovery is on a row (`components/backup/MssqlDashboard.tsx:512-525`) and in the empty state (`:297-303`), verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: A Discover button with a device choice in the tab's header, as on Hyper-V. Filed: . Fixed: .

### F32. "This profile is used by N configuration policies" does not say which ones.
- Rule: 2. Mark: Partial.
- Evidence: `components/backup/BackupProfilesTab.tsx:743-748` shows only the number, also after a refused delete, whose answer names them (`:605-608`); the count on each row is plain text (`:713-717`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: Send the policy names with the list, and show them as links in the message. Filed: . Fixed: .

### F33. After a failed read the Profiles tab offers to create the first profile.
- Rule: 15. Mark: Fail.
- Evidence: The error at `components/backup/BackupProfilesTab.tsx:641-645`, then "No backup profiles yet" with templates at `:653-682`, verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: The error state with Retry in place of the empty state. Filed: . Fixed: .

### F34. Recovery tokens stop at 100 and the page counts them as "N of N"; SLA breach events stop at 100 as well.
- Rule: 15. Mark: Fail.
- Evidence: `components/backup/RecoveryBootstrapTab.tsx:594`, count at `:1702`; `apps/api/src/routes/backup/sla.ts:347`, nothing on the page, verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: Send the total and say "100 of N", with paging. Filed: . Fixed: .

### F35. The token search says that it finds a device, but of the device it compares only the id.
- Rule: 6. Mark: Partial.
- Evidence: `components/backup/RecoveryBootstrapTab.tsx:727-734`, placeholder at `:1715`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: Search the device name and hostname. Filed: . Fixed: .

### F36. One tab offers two ways to rebuild a machine from bare metal, and a lookup beside them, and does not say which to use.
- Rule: 8. Mark: Partial.
- Evidence: The panel, the token form and the loading of a token by its id: `components/backup/RecoveryBootstrapTab.tsx:1201`, `:1267-1281` (the target is typed as JSON) and `:1658-1692`, verified in code.
- Cost: B. Size: L.
- Belongs to: needs a spec.
- Fix: One way in that asks what the user has at hand, with the rest behind it. Filed: . Fixed: .

### F37. After a recovery code is made the form is gone, and for a second machine the user has to leave the tab and come back.
- Rule: 9. Mark: Fail.
- Evidence: `components/backup/BareMetalRecoveryPanel.tsx:301` and `:391-406`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: "Create another" below the code. Filed: . Fixed: .

### F38. The backup jobs list has its own search, status and configuration controls.
- Rule: 6. Mark: Partial.
- Evidence: `components/backup/BackupJobList.tsx:699-752`, verified in code.
- Cost: B. Size: S.
- Belongs to: F4c.
- Fix: The shared filter bar. Filed: . Fixed: .

### F39. The jobs list says that no job matches the filters also when there is no job at all.
- Rule: 15. Mark: Fail.
- Evidence: `components/backup/BackupJobList.tsx:753-757`, verified in code.
- Cost: B. Size: S.
- Belongs to: S1.
- Fix: `NoMatchState` with Clear filters, and an empty state of its own. Filed: . Fixed: .

### F40. A link to a job or to a filtered jobs list opens the Overview without the list.
- Rule: 12. Mark: Partial.
- Evidence: The list keeps both in the address (`components/backup/BackupJobList.tsx:403-404`, `:932-935`), but whether it is shown is kept only in the page (`components/backup/BackupDashboard.tsx:163`), verified in code.
- Cost: B. Size: S.
- Belongs to: F4c.
- Fix: Open the jobs list whenever the address holds one of its keys. Filed: . Fixed: .

### F41. Job details show the snapshot, the policy and the feature link as long ids without a link.
- Rule: 2. Mark: Partial.
- Evidence: `components/backup/BackupJobList.tsx:798-809`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: The names, linked to the snapshot and to the policy. Filed: . Fixed: .

### F42. The health table is a device list of its own: it cannot be sorted, rows cannot be selected, and it offers no action.
- Rule: 1. Mark: Partial.
- Evidence: `components/backup/BackupHealthDeviceTable.tsx:84-190`; the organization is plain text (`:139`), verified in code.
- Cost: B. Size: L.
- Belongs to: needs a spec.
- Fix: The shared device list with backup columns. It also holds Microsoft 365 and Google rows, which are not devices, so it needs a decision first. Filed: . Fixed: .

### F43. A quick typist can get the health table for an earlier search text.
- Rule: 6. Mark: Partial.
- Evidence: Each key press sends a read (`components/backup/BackupHealthOverview.tsx:199-205`), and the last answer to arrive wins (`:70-105`), verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: Wait for a pause in typing and drop older answers. Filed: . Fixed: .

### F44. The tiles on Overview, Verification, Vault and SLA open nothing.
- Rule: 5. Mark: Partial.
- Evidence: `components/backup/BackupOverviewContent.tsx:220-249`, `components/backup/BackupVerificationOverview.tsx:181-223`, `components/backup/VaultDashboard.tsx:223-238`, `components/backup/SLADashboard.tsx:222`, verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: Each tile opens the list that it counts. Filed: . Fixed: .

### F45. The palette does not find the page by sql server, hyper-v, vault, sla or verification, and "bare metal" leads to Disaster Recovery instead of the tab with the recovery tools.
- Rule: 11. Mark: Partial.
- Evidence: `lib/paletteIndex.ts:68-70`, verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: Add the words, and send "bare metal" and "bmr" to `/backup#recovery-bootstrap` as well. Filed: . Fixed: .

### F46. Clearing a number field puts another number in it: 30 days, 60 or 120 minutes.
- Rule: 9. Mark: Fail.
- Evidence: `components/backup/SnapshotBrowser.tsx:795`, `components/backup/SLAConfigDialog.tsx:205` and `:216`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: Let the field be empty and say at the field what is needed, as the seeding field in the same dialog does. Filed: . Fixed: .

### F47. An SLA target for devices and groups shows only the number of devices.
- Rule: 4. Mark: Partial.
- Evidence: `components/backup/SLADashboard.tsx:293-297`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: Both numbers. Filed: . Fixed: .

### F48. In the SLA dialog, device groups that could not be read are shown as "No device groups available."
- Rule: 15. Mark: Fail.
- Evidence: `components/backup/SLAConfigDialog.tsx:72-84` and `:289-290`, verified in code.
- Cost: B. Size: S.
- Belongs to: S1.
- Fix: The error state with Retry. Filed: . Fixed: .

### F49. The Hyper-V state filter has no entry for Starting, Stopping or Unknown.
- Rule: 6. Mark: Partial.
- Evidence: `components/backup/HypervDashboard.tsx:393-397`; the states at `:29`, verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: Build the entries from the states. Filed: . Fixed: .
