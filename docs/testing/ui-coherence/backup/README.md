# Backup

Marked in code at: `613231353701d6a004dae27bce65611850a3dca5`, 2026-12-22. Checklist issue: not opened yet.

How to mark: [index](../README.md). Page file: [template](../TEMPLATE.md).

| Page | Component | Type | Marks in code | In the app | Open findings |
|---|---|---|---|---|---|
| [`/backup`](backup.md)<br>`pages/backup/index.astro` | `BackupDashboard` | Overview | done | not run | 49 |
| [`/c2c`](c2c.md)<br>`pages/c2c/index.astro` | `C2CDashboard` | List | done | not run | 13 |
| [`/dr`](dr.md)<br>`pages/dr/index.astro` | `DRDashboard` | List | done | not run | 19 |

The number counts the findings in the page file. The shared faults below come on top.

## Notes for the reviewer

- Three hubs with several tabs each. Each page file has one line per tab.
- `/c2c` is behind a feature switch; `/dr` is open to everyone with a Beta label. On `/c2c`, sync and restore do not work yet, and the page says so at the top.
- Changing the organization in the header loads the page anew, so no finding is about a list that stays old after that.

## Types

Read from each component at `345ef930c0`. These differ from the types the plan inferred:

- `/c2c`: List, not Overview. Reason: opens on the connections table and has no tiles.
- `/dr`: List, not Overview. Reason: opens on the recovery plans table and has no tiles.

## Shared faults

A fault that repeats on several pages, described once. Each page file names the ones it has. All verified in code.

### SF1. The page header is made by hand and not with `PageHeader`.
- Rule: 13. Pages: 2.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `PageHeader`, as `/dr` has. Filed: . Fixed: .

| Page | Evidence |
|---|---|
| [`/backup`](backup.md) | no first-level heading at all: `components/backup/BackupOverviewContent.tsx:177-193` |
| [`/c2c`](c2c.md) | `components/c2c/C2CDashboard.tsx:270-284` |

### SF2. A failed read shows an error with no Retry of its own, often with the text for an empty list below it.
- Rule: 15. Pages: 3.
- Cost: B. Size: S.
- Belongs to: S1.
- Fix: `ErrorState` with Retry, in place of the list and not above it. Where the empty text says something untrue, the page file has its own finding. Filed: . Fixed: .

| Page | Evidence |
|---|---|
| [`/backup`](backup.md) | `components/backup/BackupOverviewContent.tsx:207-211`, `components/backup/BackupHealthOverview.tsx:132-136`, `components/backup/SLADashboard.tsx:190-194`, `components/backup/VaultDashboard.tsx:216-220` (only after a later read; the first load has one), `components/backup/EncryptionKeyList.tsx:88-104`, `components/backup/BareMetalRecoveryPanel.tsx:330-334`, `components/backup/RecoveryBootstrapTab.tsx:1183-1194`, `components/backup/InstantBootStatus.tsx:81-87` |
| [`/c2c`](c2c.md) | `components/c2c/C2CDashboard.tsx:286-290` |
| [`/dr`](dr.md) | `components/dr/DRDashboard.tsx:258-262`; Refresh is in the header |

### SF3. Labels, status words and messages are English in every language.
- Rule: 4. Pages: 2.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: Translation keys. Filed: . Fixed: .

| Page | Evidence |
|---|---|
| [`/backup`](backup.md) | tab names `components/backup/BackupDashboard.tsx:47-59`, tiles `:191-210`, `components/backup/RestoreWizard.tsx:625`, `components/backup/SnapshotBrowser.tsx:1089`, `components/backup/MssqlDashboard.tsx:70-74`, `components/backup/HypervVMActions.tsx:45-52`, `components/backup/VaultDashboard.tsx:47-60`, `components/backup/SLAConfigDialog.tsx:170`, `components/backup/RecoveryBootstrapTab.tsx:1596-1608` |
| [`/dr`](dr.md) | `components/dr/DRDashboard.tsx:208-209` and `:468-471`, `components/dr/DRPlanEditor.tsx:436`, `components/dr/DRExecutionView.tsx:397` |

### SF4. The tab strip is made by hand, so it has no tab roles for a screen reader and no overflow menu.
- Rule: 13. Pages: 2.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `OverflowTabs`, as `/c2c` has. Filed: . Fixed: .

| Page | Evidence |
|---|---|
| [`/backup`](backup.md) | `components/backup/BackupDashboard.tsx:448-468`, up to eleven tabs in one row |
| [`/dr`](dr.md) | `components/dr/DRDashboard.tsx:264-284` |

### SF5. Tables are written by hand: no sorting, no column choice, no paging.
- Rule: 13. Pages: 3.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: `ObjectList`. The shared-parts plan has no wave for these lists. Filed: . Fixed: .

| Page | Evidence |
|---|---|
| [`/backup`](backup.md) | `components/backup/BackupVerificationOverview.tsx:234` and `:280`, `components/backup/HypervDashboard.tsx:421`, `components/backup/MssqlDashboard.tsx:359`, `components/backup/VaultDashboard.tsx:263`, `components/backup/SLADashboard.tsx:275` and `:341`, `components/backup/EncryptionKeyList.tsx:107` |
| [`/c2c`](c2c.md) | `components/c2c/C2CDashboard.tsx:305`, `:353`, `:394` and `:478` |
| [`/dr`](dr.md) | `components/dr/DRDashboard.tsx:288` and `:351` |

### SF6. Actions skip `runAction`, so a success, and sometimes a failure, is not announced in the usual place.
- Rule: 9. Pages: 3.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: `runAction` with a message that names the object. Filed: . Fixed: .

| Page | Evidence |
|---|---|
| [`/backup`](backup.md) | `components/backup/BackupDashboard.tsx:293` and `:340`, `components/backup/SnapshotBrowser.tsx:404`, `components/backup/MssqlDashboard.tsx:157` and `:179`, `components/backup/HypervVMActions.tsx:87` and `:121`, `components/backup/HypervDashboard.tsx:154`, `components/backup/SLADashboard.tsx:130-141` |
| [`/c2c`](c2c.md) | `components/c2c/C2CConnectionWizard.tsx:114` |
| [`/dr`](dr.md) | abort: `components/dr/DRExecutionView.tsx:394` |

### SF7. Where the user is, is not in the address: a reload loses filters, the chosen object and the step.
- Rule: 12. Pages: 3.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: The hash, as the jobs list does. Filed: . Fixed: .

| Page | Evidence |
|---|---|
| [`/backup`](backup.md) | the tab is kept; not the health filters (`components/backup/BackupHealthOverview.tsx:66`), the snapshot (`components/backup/SnapshotBrowser.tsx:226-230`), the step of a wizard (`components/backup/RestoreWizard.tsx:630`) or the profile being edited (`components/backup/BackupProfilesTab.tsx:440`) |
| [`/c2c`](c2c.md) | not even the tab: `components/c2c/C2CDashboard.tsx:126` |
| [`/dr`](dr.md) | the tab is kept; not the open plan or execution, so a run cannot be shared: `components/dr/DRDashboard.tsx:126-129` |

### SF8. Dialogs are made by hand or are the browser's own.
- Rule: 14. Pages: 2.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `Dialog` and `ConfirmDialog`. Filed: . Fixed: .

| Page | Evidence |
|---|---|
| [`/backup`](backup.md) | `components/backup/SLAConfigDialog.tsx:166`, `components/backup/VaultConfigDialog.tsx:133`, raw dialogs at `components/backup/BackupOverviewContent.tsx:515-577` and `components/backup/HypervVMActions.tsx:261-287`, `window.confirm` at `components/backup/SnapshotBrowser.tsx:485` and `components/backup/RecoveryBootstrapTab.tsx:1007` |
| [`/c2c`](c2c.md) | `components/c2c/C2CConnectionWizard.tsx:168` |

### SF9. Devices, plans and policies are named in plain text.
- Rule: 2. Pages: 2.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: `DeviceCell` and links, as the Vault and SLA tabs do. Filed: . Fixed: .

| Page | Evidence |
|---|---|
| [`/backup`](backup.md) | `components/backup/BackupOverviewContent.tsx:306` and `:418`, `components/backup/SnapshotBrowser.tsx:665-668`, `components/backup/RestoreWizard.tsx:1094` and `:1150`, `components/backup/InstantBootStatus.tsx:114` |
| [`/dr`](dr.md) | `components/dr/DRDashboard.tsx:309` and `:373`, `components/dr/DRExecutionView.tsx:446` and `:562` |

## Findings by order of work

Cost A and size S first, then A and M, then B and S, then the rest. The finding number is the one in the page file.

| Order | Page | Rule | Finding | Cost | Size | Filed |
|---|---|---|---|---|---|---|
| 1 | [`/backup`](backup.md) F1 | 15 | When the overdue or the attention list cannot be worked out, the Overview says that all is well. | A | S | |
| 2 | [`/backup`](backup.md) F2 | 15 | When the SLA summary, events or targets cannot be read, the SLA tab shows a green check with "no breach events", 0 active breaches and "no SLA configurations". | A | S | |
| 3 | [`/backup`](backup.md) F3 | 15 | A cancelled restore is drawn green with a check mark in Recent restore history. | A | S | |
| 4 | [`/backup`](backup.md) F4 | 4 | The snapshot choice for a recovery token does not say which device a backup came from, and the first one in the organization is already chosen. | A | S | |
| 5 | [`/backup`](backup.md) F5 | 15 | The Verification tab says "No failed verifications. All checks passing." while failures exist, or when no check ever ran. | A | S | |
| 6 | [`/backup`](backup.md) F7 | 9 | Applying a checkpoint, which takes the VM back to an earlier state, starts on one click, while deleting one asks first. | A | S | |
| 7 | [`/backup`](backup.md) F8 | 9 | "SQL Server discovery completed." is shown also when the result could not be read or stored; a first discovery that finds or stores nothing shows no message at all. | A | S | |
| 8 | [`/backup`](backup.md) F10 | 9 | Deactivating a vault happens on one click, without a question or a message, and the page has no way to activate it again. | A | S | |
| 9 | [`/backup`](backup.md) F11 | 15 | The VM restore wizard says "No snapshots available" when the snapshots could not be read. | A | S | |
| 10 | [`/backup`](backup.md) F12 | 15 | When the size of the new VM cannot be estimated, 4096 MB, 2 CPUs and 80 GB stand in the form as if they had been measured. | A | S | |
| 11 | [`/backup`](backup.md) F14 | 15 | Snapshots says "The backup may still be processing" for a snapshot whose files could not be read, and Restore says that it has no files. | A | S | |
| 12 | [`/backup`](backup.md) F15 | 15 | The bare-metal panel shows "preparing" with a spinner for ever when the file index failed or was never made. | A | S | |
| 13 | [`/backup`](backup.md) F16 | 2 | The bare-metal panel shows the last recovery without the device or the snapshot it was for. | A | S | |
| 14 | [`/backup`](backup.md) F26 | 9 | In Snapshots, releasing a hold and making a snapshot immutable at the provider start without a confirmation, and the note that the second cannot be undone from Breeze comes only afterwards. | A | S | |
| 15 | [`/backup`](backup.md) F31 | 3 | Once one SQL Server instance is known, a second server can no longer be discovered from the page. | A | S | |
| 16 | [`/backup`](backup.md) F33 | 15 | After a failed read the Profiles tab offers to create the first profile. | A | S | |
| 17 | [`/c2c`](c2c.md) F1 | 15 | Typing in the item search takes the box away: each key press replaces the whole page with a spinner. | A | S | |
| 18 | [`/c2c`](c2c.md) F2 | 15 | When a read fails, a banner is followed by "no connections", "no jobs" or "no items", and the banner stays after a later read worked. | A | S | |
| 19 | [`/dr`](dr.md) F1 | 15 | When saving a new plan fails half-way, the form is gone and saving again makes a second plan. | A | S | |
| 20 | [`/dr`](dr.md) F4 | 15 | After an abort, the group that was under way goes on with a spinner and "running". | A | S | |
| 21 | [`/dr`](dr.md) F5 | 15 | Opening a second execution shows the first one until the new one is read, and keeps it when that read fails. | A | S | |
| 22 | [`/dr`](dr.md) F6 | 15 | When a plan cannot be read, the editor shows the plan that was opened before it, under an error, and Save can be on. | A | S | |
| 23 | [`/dr`](dr.md) F7 | 15 | After a failed read the page says "No recovery plans yet" and "No DR executions have been launched yet". | A | S | |
| 24 | [`/dr`](dr.md) F8 | 15 | A plan whose details could not be read shows 0 groups. | A | S | |
| 25 | [`/dr`](dr.md) F9 | 9 | A failover starts with the same button as a rehearsal, without a further question. | A | S | |
| 26 | [`/backup`](backup.md) F6 | 9 | After Start, Stop or a checkpoint action the Hyper-V tab goes on showing the old state and the old checkpoints until someone runs a discovery. | A | M | |
| 27 | [`/backup`](backup.md) F17 | 15 | Overdue devices and attention items stop at 20 and the page does not say so; "Run overdue" starts only the ones shown. | A | M | |
| 28 | [`/backup`](backup.md) F18 | 10 | With all organizations selected only the health table is left: the tabs are gone without a word, and a link to a tab does nothing. | A | M | |
| 29 | [`/c2c`](c2c.md) F5 | 3 | A connection cannot be tested or removed, and a backup configuration cannot be made, changed or removed. | A | M | |
| 30 | [`/dr`](dr.md) F2 | 9 | Emptying a description, an RPO or RTO target, a dependency or a duration is not saved, though the message says "Recovery plan saved." | A | M | |
| 31 | [`/dr`](dr.md) F3 | 15 | An execution shows groups and devices that were not part of it, with the status of the run: a group added later reads "completed" in an old one. | A | M | |
| 32 | [`/backup`](backup.md) F9 | 15 | The vault table always says 0 snapshots. | B | S | |
| 33 | [`/backup`](backup.md) F13 | 15 | When the restore history cannot be read, it is simply not there: only a general error stands at the top of the tab, without Retry. | B | S | |
| 34 | [`/backup`](backup.md) F19 | 15 | The health table says that no device matches the filters while the first read is still running, and also when there is no backup data at all. | B | S | |
| 35 | [`/backup`](backup.md) F20 | 9 | "Run overdue" starts backups on every listed device at once without asking, while "Run all" asks first. | B | S | |
| 36 | [`/backup`](backup.md) F21 | 9 | The result of a run stands in a green box also when some or all backups failed to start. | B | S | |
| 37 | [`/backup`](backup.md) F22 | 4 | "Success Rate (24h)" reads 0% when no backup finished in the last 24 hours. | B | S | |
| 38 | [`/backup`](backup.md) F23 | 15 | The spinner for the Overview replaces the whole page, all tabs included, on opening and after every run. | B | S | |
| 39 | [`/backup`](backup.md) F24 | 4 | An overdue device shows its last backup as a raw server timestamp and always "Unassigned" as its owner. | B | S | |
| 40 | [`/backup`](backup.md) F25 | 4 | Two backups of one device on the same day cannot be told apart in the snapshot picker. | B | S | |
| 41 | [`/backup`](backup.md) F27 | 9 | In the file restore, "Start restore" is grey without a reason beside it, and the steps can be clicked in any order. | B | S | |
| 42 | [`/backup`](backup.md) F28 | 9 | Cancelling a running restore asks nothing. | B | S | |
| 43 | [`/backup`](backup.md) F29 | 2 | The Hyper-V table does not say which host a VM is on. | B | S | |
| 44 | [`/backup`](backup.md) F30 | 2 | The SQL Server tables do not say which device an instance or a backup chain is on. | B | S | |
| 45 | [`/backup`](backup.md) F32 | 2 | "This profile is used by N configuration policies" does not say which ones. | B | S | |
| 46 | [`/backup`](backup.md) F35 | 6 | The token search says that it finds a device, but of the device it compares only the id. | B | S | |
| 47 | [`/backup`](backup.md) F37 | 9 | After a recovery code is made the form is gone, and for a second machine the user has to leave the tab and come back. | B | S | |
| 48 | [`/backup`](backup.md) F38 | 6 | The backup jobs list has its own search, status and configuration controls. | B | S | |
| 49 | [`/backup`](backup.md) F39 | 15 | The jobs list says that no job matches the filters also when there is no job at all. | B | S | |
| 50 | [`/backup`](backup.md) F40 | 12 | A link to a job or to a filtered jobs list opens the Overview without the list. | B | S | |
| 51 | [`/backup`](backup.md) F41 | 2 | Job details show the snapshot, the policy and the feature link as long ids without a link. | B | S | |
| 52 | [`/backup`](backup.md) F43 | 6 | A quick typist can get the health table for an earlier search text. | B | S | |
| 53 | [`/backup`](backup.md) F45 | 11 | The palette does not find the page by sql server, hyper-v, vault, sla or verification, and "bare metal" leads to Disaster Recovery instead of the tab with the recovery tools. | B | S | |
| 54 | [`/backup`](backup.md) F48 | 15 | In the SLA dialog, device groups that could not be read are shown as "No device groups available." | B | S | |
| 55 | [`/c2c`](c2c.md) F3 | 9 | "Restore Selected" is offered though no item can be selected, and in the dialog the restore can never be started while a green badge says "Restore set ready". | B | S | |
| 56 | [`/c2c`](c2c.md) F4 | 6 | The type filter for calendar and chat cannot be right in both places: the page asks for `calendar` and `chat`, the restore dialog for `calendar_event` and `chat_message`. | B | S | |
| 57 | [`/c2c`](c2c.md) F7 | 6 | The user filter finds only a whole, exact address and does not say so. | B | S | |
| 58 | [`/c2c`](c2c.md) F8 | 9 | Sync is always grey, and the reason is only in a tooltip on an icon without a visible label. | B | S | |
| 59 | [`/c2c`](c2c.md) F9 | 2 | A job is named by 8 characters of its id: not which connection or configuration it was for, and a failed one does not say why. | B | S | |
| 60 | [`/c2c`](c2c.md) F10 | 9 | A failed check for the platform app is shown as if manual setup were the only way. | B | S | |
| 61 | [`/c2c`](c2c.md) F13 | 15 | When Reset in the restore dialog fails, it says that no item matched, or keeps the old items, and never shows an error. | B | S | |
| 62 | [`/dr`](dr.md) F10 | 9 | Execute is offered on an archived plan and then refused. | B | S | |
| 63 | [`/dr`](dr.md) F11 | 9 | Cancelling the recovery of one device asks nothing, while aborting the run does. | B | S | |
| 64 | [`/dr`](dr.md) F12 | 15 | Only the newest 100 executions are listed, and the page does not say so. | B | S | |
| 65 | [`/dr`](dr.md) F13 | 15 | When the automatic refresh of an execution list fails, nothing says that the page has stopped updating. | B | S | |
| 66 | [`/dr`](dr.md) F14 | 2 | "Initiated by" shows 8 characters of an id. | B | S | |
| 67 | [`/dr`](dr.md) F15 | 3 | A plan can be archived only through the status field of the edit form. | B | S | |
| 68 | [`/backup`](backup.md) F34 | 15 | Recovery tokens stop at 100 and the page counts them as "N of N"; SLA breach events stop at 100 as well. | B | M | |
| 69 | [`/backup`](backup.md) F44 | 5 | The tiles on Overview, Verification, Vault and SLA open nothing. | B | M | |
| 70 | [`/c2c`](c2c.md) F6 | 15 | The lists stop at 100 jobs and 50 items without saying so, and the restore dialog counts the 50 or 100 it has loaded as if they were all. | B | M | |
| 71 | [`/dr`](dr.md) F16 | 6 | Neither list can be searched or filtered, not even executions by plan or by status. | B | M | |
| 72 | [`/backup`](backup.md) F36 | 8 | One tab offers two ways to rebuild a machine from bare metal, and a lookup beside them, and does not say which to use. | B | L | |
| 73 | [`/backup`](backup.md) F42 | 1 | The health table is a device list of its own: it cannot be sorted, rows cannot be selected, and it offers no action. | B | L | |
| 74 | [`/dr`](dr.md) F17 | 14 | The plan editor, with a list of groups that each have several fields, is in a dialog. | B | L | |
| 75 | [`/backup`](backup.md) F46 | 9 | Clearing a number field puts another number in it: 30 days, 60 or 120 minutes. | C | S | |
| 76 | [`/backup`](backup.md) F47 | 4 | An SLA target for devices and groups shows only the number of devices. | C | S | |
| 77 | [`/backup`](backup.md) F49 | 6 | The Hyper-V state filter has no entry for Starting, Stopping or Unknown. | C | S | |
| 78 | [`/c2c`](c2c.md) F11 | 4 | Types, scopes and permissions are shown as the codes of the server. | C | S | |
| 79 | [`/c2c`](c2c.md) F12 | 4 | A size that is not known is drawn as 0 B. | C | S | |
| 80 | [`/dr`](dr.md) F18 | 9 | When an execution cannot be started, the reason that stays is drawn on the page behind the open dialog. | C | S | |
| 81 | [`/dr`](dr.md) F19 | 4 | A status is shown as the server's word, and an archived plan is drawn in red. | C | S | |

## Scenarios

From `docs/agents/ui-coherence.md` §4. Read in code only; none was run in the app.

- S12, build an all-in-one status view (patch compliance, pending reboots, backup status) from groups and counts, without asking for a new page: fails in code. The device filter knows "Needs Patches" and "Reboot Required" (`components/filters/filterFields.ts:54`, `:56`) but nothing about backup, so no group can stand for it, and the backup numbers are only on this page, in tiles that open nothing ([Backup](backup.md) F44)
