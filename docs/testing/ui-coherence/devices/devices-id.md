# `/devices/[id]`: the device record

- Component: `components/devices/DeviceDetailPage.tsx`. Type: Record.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: the tabs contributed by extensions; the antivirus and EDR variants of the Security tab, which are behind flags that are off by default; the topology explorer behind its entry; Hardware, Workloads, System Restore, Management, Operator tasks, Performance, Connections and Change History, which were read in part (states, limits, filters and links); the cards inside Details for contacts, placement, billing, tags and time; how the page behaves for each role; the live behaviour of any action.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Partial | code |
| 2 | Everything named is a link | Partial | code |
| 3 | An object carries its actions | Partial | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | n/a: one record, not a set | code |
| 8 | One action, one dialog | Fail | code |
| 9 | Every action answers | Partial | code |
| 10 | The customer is the spine | Pass | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | Partial | code |
| 13 | One skeleton per page type | Partial | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Partial | code |

## Tabs

One line per tab. The marks above are for the shell and the tabs together.

| Tab | Where it differs |
|---|---|
| Overview | header, state line, queued actions, activity: follows the rules; failed reads say so with Retry |
| Details | no difference beyond the date spellings under F18 |
| Linked profiles | rule 9: F23. The list is the shared device list |
| Hardware | no difference |
| Software | rules 12 and 14: F14, F27 |
| Patches | rule 9: F21 |
| Vulnerabilities | rules 2, 4, 5, 9, 14 and 15: F10, F16, F17, F20, F22, F27 |
| Disk Cleanup | rule 15: an error banner and "No snapshot for this volume yet" can show together (`components/devices/DeviceFilesystemTab.tsx:265-313`); same kind as F28 |
| Security | rules 14 and 15: F9, F10, F27. No access is a state of its own |
| Workloads | follows the rules: filter in the hash, cap stated, Retry |
| System restore | follows the rules: load more, Retry, links to the script run |
| Peripherals | rules 2, 13 and 15: F10, F16, F24, F28 |
| Management | no difference |
| OneDrive | rule 15: F10 |
| Configuration | rule 2: F16. Policy names otherwise link |
| Alerts | rules 1, 6, 12 and 13: F11 to F14 |
| Anomalies | no difference that costs a step; it shows the newest 25 |
| Tickets | rules 1 and 13: F11, F12 |
| Operator tasks | no difference; it shows the newest 50 |
| Scripts | rules 2 and 13: F11, F15. The queued run shows its state and expiry, which is what S7 asks for |
| Performance | no difference beyond a range that is not in the hash |
| Boot performance | no difference; it shows the newest 30 |
| Event Log | rule 12: F14 |
| Topology | a full-screen mode with its own overlay (`components/topology/TopologyEntry.tsx:138`) |
| Monitoring | rule 14: F27. Names link |
| Compliance | rule 2: F16 |
| Activities | rules 4 and 12: F14, F18 |
| Connections | no difference |
| IP history | rule 12: F14 |
| Change history | no difference beyond filters that are not in the hash |
| Playbooks | rule 15: F28 |
| Backup | rule 15: F28. Run now gives its reason as text |

## Findings

### F1. The record has no Lock, Send message or Add to group action; the list has them in its bulk bar.
- Rule: 3. Mark: Partial.
- Evidence: `components/devices/list/deviceActions.ts:102-117` is the list of record actions; the three are `bulk` only at `:373-374` and `:397-398`, verified in code.
- Cost: B. Size: M.
- Fix: add the ids to the record surface and open the list's dialogs from the record; goes with the move of More actions to `ActionMenu` (C3b). Filed: . Fixed: .

### F2. A script cannot be scheduled from the dialog that runs it; the technician starts over in Automations.
- Rule: 8. Mark: Fail.
- Evidence: a search for `chedul` in `components/devices/ScriptPickerModal.tsx` finds nothing; the page opens that dialog at `components/devices/DeviceDetailPage.tsx:1059`, verified in code.
- Cost: A. Size: L.
- Fix: add a "when" choice to the one script dialog; scenario S8. Needs a spec: schedule choices are outside the shared-parts plan. Filed: . Fixed: .

### F3. Reboot and Shut down are refused here while the device is offline, but the list queues the same reboot.
- Rule: 9. Mark: Partial.
- Evidence: `components/devices/DeviceActions.tsx:93-102` says so in a comment; the gates are at `:755` and `:1321`, verified in code.
- Cost: B. Size: S.
- Fix: drop the page's own online gate and use the registry's reason, once the owner has decided that a late reboot is wanted. Filed: . Fixed: .

### F4. A disabled item under More actions explains itself only in a hover title, and Refresh gives no reason at all.
- Rule: 9. Mark: Partial.
- Evidence: `components/devices/DeviceActions.tsx:767`; Refresh at `:1365-1377`. The phone sheet shows the reason as text at `:1033`, verified in code.
- Cost: C. Size: M.
- Fix: `ActionMenu`, which shows the reason as text. Filed: . Fixed: #14902.

### F5. The More menu and the phone sheet are built by hand beside `ActionMenu`.
- Rule: 14. Mark: Partial.
- Evidence: `components/devices/DeviceActions.tsx:1343-1362` and `:1102-1112`, with its own `fixed inset-0` backdrop at `:1104`, verified in code.
- Cost: C. Size: M.
- Fix: `ActionMenu` for both widths. Filed: . Fixed: #14902.

### F6. When the record does not load, the only way on is Go back: there is no Retry, and no access reads the same as a server fault.
- Rule: 15. Mark: Partial.
- Evidence: `components/devices/DeviceDetailPage.tsx:152-158` and `:906-930`, verified in code.
- Cost: B. Size: M.
- Fix: the shared error, not found and no-access states. Filed: . Fixed: .

### F7. After a maintenance change, a move to another site or customer, or a wake, the whole record is replaced by a spinner and the open tab starts again.
- Rule: 9. Mark: Partial.
- Evidence: `components/devices/DeviceDetailPage.tsx:600`, `:652`, `:1030`, `:1042` and `:1056` read without `silent`; the spinner is at `:894-904`, verified in code.
- Cost: B. Size: S.
- Fix: read with `silent: true` after an action, as the Details tab already does. Filed: . Fixed: .

### F8. The record does not show which device groups the device is in.
- Rule: 13. Mark: Partial.
- Evidence: the answer carries `groups` (`apps/api/src/routes/devices/core.ts:1696`); a search for `.groups` in `DeviceDetailPage.tsx`, `DeviceDetails.tsx`, `DeviceInfoTab.tsx`, `DeviceAssetRecord.tsx` and `DeviceManagementTab.tsx` finds no reader, verified in code.
- Cost: B. Size: S.
- Fix: list the groups on the Details tab, each linking to its devices. Filed: . Fixed: .

### F9. When the security status cannot be read, the Security tab says there is no security data and shows no error.
- Rule: 15. Mark: Partial.
- Evidence: `components/security/DeviceSecurityStatus.tsx:142-150` returns before the error is drawn at `:198-202`; the read fails at `:82-86`, verified in code.
- Cost: A. Size: S.
- Fix: the shared error state with Retry. Filed: . Fixed: by the failed-reads change for devices, tickets and alerts: the panel says that the security status could not be loaded, with Retry; "no data" is said only after a read that worked.

### F10. Vulnerabilities, OneDrive, Peripherals and the recovery keys show a load error without Retry.
- Rule: 15. Mark: Partial.
- Evidence: `components/devices/DeviceVulnerabilitiesTab.tsx:371-377`; `components/devices/DeviceOneDriveTab.tsx:96-105`; `components/devices/DevicePeripheralsTab.tsx:139-143`; `components/security/RecoveryKeysPanel.tsx:244-246`, verified in code.
- Cost: B. Size: S.
- Fix: the shared error state with Retry. Filed: . Fixed: by the failed-reads change for devices, tickets and alerts: each of the four says what could not be loaded, with Retry, and the fixed English load, wait and empty texts of OneDrive are translated. Left: a refused OneDrive read still reads as a fault, because its API client drops the status.

### F11. The Alerts, Tickets and Scripts tabs stop at the newest 50 rows and do not say so.
- Rule: 13. Mark: Partial.
- Evidence: `apps/api/src/routes/devices/alerts.ts:21` with no limit sent at `components/devices/DeviceAlertHistory.tsx:98-100`; `components/tickets/DeviceTicketsTab.tsx:32`; `apps/api/src/routes/devices/scripts.ts:80`, counted as "N runs" at `components/devices/DeviceScriptHistory.tsx:786-788`, verified in code.
- Cost: B. Size: M.
- Fix: state the cap and link to the home list filtered to the device, or page the read. Filed: . Fixed: .

### F12. The Alerts and Tickets tabs draw their own rows, with fewer columns and actions than the Alerts and Tickets lists.
- Rule: 1. Mark: Partial.
- Evidence: `components/devices/DeviceAlertHistory.tsx:258-372`; `components/tickets/DeviceTicketsTab.tsx:73-91`, whose row is one link and no action, verified in code.
- Cost: B. Size: L.
- Fix: one alert row and one ticket row for every place; moving those lists to `ObjectList` is outside the shared-parts plan. Filed: . Fixed: .

### F13. The Alerts tab can be filtered by date only, not by status or severity.
- Rule: 6. Mark: Partial.
- Evidence: `components/devices/DeviceAlertHistory.tsx:210-247`, verified in code.
- Cost: B. Size: M.
- Fix: the shared filter bar with the Alerts list's fields. Filed: . Fixed: .

### F14. Filters and pages inside several tabs are lost on reload and are not in a shared link.
- Rule: 12. Mark: Partial.
- Evidence: `components/devices/DeviceAlertHistory.tsx:72-77`; `components/devices/DeviceSoftwareInventory.tsx:134-139`; `components/devices/DeviceEventLogViewer.tsx:286-290`; `components/devices/DeviceIpHistoryTab.tsx:102-110`; `components/devices/DeviceLogsTab.tsx:179-191`, where editing a linked filter also clears the link (`:226-231`), verified in code.
- Cost: B. Size: M.
- Fix: the shared filter bar, which keeps its state in the hash. Filed: . Fixed: .

### F15. A script's name in the Scripts tab is plain text; to open the script the technician searches for it again.
- Rule: 2. Mark: Partial.
- Evidence: `components/devices/DeviceScriptHistory.tsx:617` and `:783`; the script id is on the row (`:1028`), verified in code.
- Cost: B. Size: M.
- Fix: `EntityLink`, which first needs a script kind. Filed: . Fixed: .

### F16. Vulnerability ids, a configuration policy's parent and a peripheral policy are plain text, and a compliance check does not name its policy.
- Rule: 2. Mark: Partial.
- Evidence: `components/devices/DeviceVulnerabilitiesTab.tsx:319`; `components/devices/DeviceComplianceTab.tsx:227-229`, although the row has the policy id (`:11-12`); `components/devices/DeviceEffectiveConfigTab.tsx:589-597`; `components/devices/DevicePeripheralsTab.tsx:257`, verified in code.
- Cost: C. Size: M.
- Fix: `EntityLink` or the policy link the same tabs already use. Filed: . Fixed: .

### F17. The Vulnerabilities tab shows unfinished labels: "Status Label", "Accept Title" and "Mitigate Title".
- Rule: 4. Mark: Partial.
- Evidence: `apps/web/src/locales/en/devices.json:2676`, `:2678` and `:2710`, used at `components/devices/DeviceVulnerabilitiesTab.tsx:403` and `:525-526`, verified in code.
- Cost: B. Size: S.
- Fix: write the three English strings, and check the languages that were translated from them. Filed: . Fixed: .

### F18. The same last contact is written in two ways on one page: "25m ago" in the figures and, for an offline device, the shared wording in the header.
- Rule: 4. Mark: Partial.
- Evidence: `components/devices/DeviceDetails.tsx:230-248`, used at `:1080`, beside the shared `formatTimeAgo` at `:394`; the Activities tab and the activity feed on Overview each have one more (`components/devices/DeviceEventLogViewer.tsx:240-254`, `components/devices/DeviceActivityFeed.tsx:134-146`), verified in code.
- Cost: C. Size: S.
- Fix: the shared relative-time formatter. Filed: . Fixed: .

### F19. Some text on the page is English in every language.
- Rule: 4. Mark: Partial.
- Evidence: `components/devices/DeviceDetailPage.tsx:598`, `:604`, `:758`, `:775`, `:866` and `:1028`; status labels at `components/devices/DeviceDetails.tsx:216-228`, verified in code.
- Cost: C. Size: S.
- Fix: translation keys. Filed: . Fixed: .

### F20. The Vulnerabilities tab shows how many findings are critical or high, but cannot show only those.
- Rule: 5. Mark: Partial.
- Evidence: `components/devices/DeviceVulnerabilitiesTab.tsx:392-399` draws the figures as plain text; the one filter is the status at `:401-408`, verified in code.
- Cost: B. Size: M.
- Fix: a severity filter that the figures set. Filed: . Fixed: .

### F21. Installing one patch starts at once, while installing all pending ones warns that the device may restart.
- Rule: 9. Mark: Partial.
- Evidence: `components/devices/DevicePatchStatusTab.tsx:1828` against the confirmation at `:2159-2180`, verified in code.
- Cost: B. Size: S.
- Fix: the same `ConfirmDialog` for one patch. Filed: . Fixed: .

### F22. Remediate and Remediate all on the Vulnerabilities tab start without a confirmation.
- Rule: 9. Mark: Partial.
- Evidence: `components/devices/DeviceVulnerabilitiesTab.tsx:259` and `:470`, verified in code.
- Cost: B. Size: S.
- Fix: the same `ConfirmDialog` as the patch install. Filed: . Fixed: .

### F23. Unlinking a VM host removes the whole group without asking; only a hover title says so.
- Rule: 9. Mark: Partial.
- Evidence: `components/devices/DeviceLinkedProfilesTab.tsx:275-289`, verified in code.
- Cost: B. Size: S.
- Fix: `ConfirmDialog` that names the guests. Filed: . Fixed: .

### F24. The 24-hour counters on the Peripherals tab count only the last 50 events, so a busy device shows too few.
- Rule: 13. Mark: Partial.
- Evidence: `components/devices/DevicePeripheralsTab.tsx:81` and `:87-92`, verified in code.
- Cost: B. Size: M.
- Fix: counts from the server, or a "50 or more" wording. Filed: . Fixed: .

### F25. Searching for a record tab by its name, such as Event Log or Boot performance, does not lead to the tab.
- Rule: 11. Mark: Partial.
- Evidence: a search for `eventlog`, `linked-profiles` and `boot` in `components/layout/CommandPalette.tsx` and `lib/paletteIndex.ts` finds nothing, verified in code.
- Cost: B. Size: M.
- Fix: index the record tabs, opening on the device in view. Filed: . Fixed: .

### F26. A device cannot be found by serial number or address in the global search.
- Rule: 11. Mark: Partial.
- Evidence: `apps/api/src/routes/search.ts:186-190` matches host name, display name and last user, verified in code.
- Cost: B. Size: M.
- Fix: add the serial number and the last address to the device search. Filed: . Fixed: .

### F27. Software uninstall, the vulnerability dialog and key rotation are overlays written by hand, and the monitor reset uses the browser's own dialog.
- Rule: 14. Mark: Partial.
- Evidence: `components/devices/DeviceSoftwareInventory.tsx:740-744`; `components/devices/DeviceVulnerabilitiesTab.tsx:521`; `components/security/RecoveryKeysPanel.tsx:406-407`; `components/devices/DeviceMonitoringTab.tsx:82`, verified in code.
- Cost: C. Size: S.
- Fix: `Dialog` and `ConfirmDialog`. Filed: . Fixed: .

### F28. On a failed read, Backup, Peripherals and Playbooks show an error and, below it, content that says there is nothing: "assign a backup policy", zero events, no runs.
- Rule: 15. Mark: Partial.
- Evidence: `components/backup/DeviceBackupTab.tsx:648-652` with `:606-607` and `:766-771`; `components/devices/DevicePeripheralsTab.tsx:139-143` with `:152` and `:186-189`; `components/devices/DevicePlaybookHistory.tsx:253-274`, verified in code.
- Cost: B. Size: S.
- Fix: the shared error state in place of the content while the read has failed. Filed: . Fixed: by the failed-reads change for devices, tickets and alerts: each read says its own failure with Retry, its numbers read "Unknown", its empty text is not drawn, and Run backup says that the status is unknown.
