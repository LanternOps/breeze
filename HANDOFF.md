# Second look before version 1.0: alerts, monitoring, scripts, flows, patches, software
## State
Finished

Started from `origin/fix/shared-parts-joined-15` at `edf514efbf`. No product code was changed.

**How sure this is.** Everything was read in the code; the app was not run in a browser. Finding 15 was also shown by a small test that mounted ten pages (deleted afterwards). One reviewer then tried to refute all 25 findings. None fell completely; the parts that fell in 14 of them are taken out below.

**Paths.** `web/` is `apps/web/src/`, `api/` is `apps/api/src/`, `FT/` is `apps/web/src/components/configurationPolicies/featureTabs/`. "Rule" is a rule of `docs/agents/ui-coherence.md`.

**In short**
- Most pages now share the same parts and behave alike. What is left is mostly between pages.
- The worst group is in the configuration policies: settings that save and look active but do nothing, or do something else than the screen says (1, 2, 4).
- The fixes contradict each other in four ways: the same action asks differently (8, 12, 16, 21), a number opens a list with another number (3, 6, 18), filters survive on some pages only (15, 20), and one thing has several names (23).
- `/remote/tools` is the weakest page of this set (5, 12, 25).

## Pages

Rules that are not named passed, or do not apply, in what was read. A number in brackets is a finding. "Small" means a smaller failure that is not among the 25.

| Page | Rules that fail | Good enough to leave |
|---|---|---|
| /alerts | 5 (6), 9 (13), 3 (14); small: 13 no sorting | Filters in the address, selection, load states, action dialogs |
| /alerts/[id] | small: 4 device named by hostname only | Everything else |
| /alerts/monitors, list | 9 (21); small: 12 lifecycle defaults lost without a question | Filter bar, sorting, bulk results |
| /alerts/monitors, new and one | 3 (21), 12 (20); small: 15 own error boxes | Unsaved-changes question, Activity tab |
| /alerts/delivery | 9 (7); small: 4 raw channel types in pickers | Draft questions, searches, routing warnings |
| /monitoring: Assets, SNMP Templates, Results | none found | All three tabs |
| /monitoring/printers | small: 3 no asset menu on the Usage tab, 15 own error box | The Supplies tab and the rest |
| /scripts | 9 (16) | List, filters, states |
| /scripts/new | 12 (20) | The form, as far as read |
| /scripts/[id] | 9 (16), 12 (20) | The form, as far as read |
| /flows | small: 15 status chip always grey; no search or sort | The list itself |
| /flows/new, /flows/[id]/edit | none found | Draft, hand-off from Schedule…, way back |
| /flows/[id] | none found | The record page |
| /flows/runs/[runId] | 2 and 13 (17) | Cancel, run again, links |
| /jobs | 9 (8, 11), 12 (15) | The list; not its run history |
| /jobs/[id] | 12 (20); small: 13 and 15 only a form, one message for every failure | Leave it if Jobs retire soon |
| /patches: Compliance | 5 (3); small: 5 strip numbers do not open | The list without a ring chosen |
| /patches: Patches | 4 and 8 (19); small: 13 the drawer shows no decision | The list |
| /patches: Held versions | small: 9 "Hold for all" does not ask, "Release" does | Everything else |
| /patches: Vendor updates, Missing apps | none found | Both tabs |
| /patches: Update Rings | small: 5 the device count is not a link | Everything else |
| /software-inventory | 5 (18), 9 (22), 4 (23) | Titles list, removal progress |
| /software: Catalog | 12 (15), 4 (23) | Cards and package view |
| /software: Deployments | 12 (15); small: 5 tiles inside a deployment do not open | The list |
| /configuration-policies, list | 12 (15) | Everything else |
| /configuration-policies/new | 9 (4), only when opened from Breeze Defaults | Everything else |
| One policy: header, rail, assignments, compliance status | small: 4 the rail says "Changed here", the tab "Set here" | Everything else |
| Tab Patches | 9 (9) | Everything else |
| Tabs Vendor Updates, Event Logs, Time Sync, Device Lifecycle | none found | All four; Event Logs is the model for list errors |
| Tab Software Policy | small: 2 the policy name is not a link | Everything else |
| Tab Monitors | 9 and 12 (10); small: 4 raw codes and JSON | The rest of the tab |
| Tab Hardware Monitoring | small: 9 Save greys out without a reason | The switch and the texts |
| Tabs Workload Inventory, Warranty, Vulnerability Scanning, Privileged Access | small: 4 a feature that is off still shows green "Set here" | Everything else |
| Tab Security | 9 (9); small: 9 a repeated exclusion is ignored without a word | Everything else |
| Tabs Security Agents, Containment, System Protection, Wake on LAN, Maintenance, Breeze Assist, OneDrive Helper, Automations | none found | All eight, as far as read |
| Tab Data Discovery | 9 (1), 4 (23) | Not the schedule |
| Tab Peripheral Control | small: 4 raw values | Everything else |
| Tab Compliance | 9 (2); small: rules are ordered by mouse only | Checks of the rule fields |
| Tab Backup | small: 15 no Retry when the profile list fails | Everything else; it names the time zone |
| Tab Remote Access | 9 (4) | Session and prompt settings |
| /peripherals | 12 (15), 4 (23) | Everything else |
| /endpoint-messages | 9 and 10 (24); small: 13 no shared header | Not good enough yet |
| /remote | small: 4 the file tool has several names | The launcher cards |
| /remote/sessions | 12 (15); small: 4 the dialog shows only the hostname | The list |
| /remote/tools | 9 (5, 12), 13 (25); small: 14 and 15 own overlays and states | Not good enough yet |
| /logs | small: saved searches cannot be deleted here | Everything else |

## Scenarios of section 4

Read in the code only, so "passes" still needs a browser.

| Scenario | Result |
|---|---|
| S3, remove an unwanted application | The way through exists. The number of the title can be higher than the list it opens (18). |
| S8, schedule a script from the run dialog | Both sides of the hand-off agree. |
| S9, printer web page from a printer row | Offered on the Supplies tab, not on the Usage tab. |
| S10, find Automations by typing "jobs" | The synonyms are now in the palette index. |
| S1, S2, S4, S5, S6, S7, S11, S12, S13 | Not walked: they run mainly through pages outside this review (devices, groups, sites, dashboard, DNS). |

## Findings, the worst first

### 1. Policy tab Data Discovery: a scan schedule that never runs
- **Rule:** 9.
- **Sees and expects:** A technician sets an interval or a cron time, saves, and sees the green "Set here", but no scan ever starts. They expect the schedule to work, or to be told where scans are scheduled.
- **Proof:** `FT/SensitiveDataTab.tsx:430-452` offers the schedule without a note. `web/locales/en/security.json:1850`, on another page, says "The sensitive data settings of a configuration policy start no scan."
- **Fix:** Take the schedule out and show that sentence with a link to `/sensitive-data`.
- **Files:** `FT/SensitiveDataTab.tsx`, `policies.json`.
- **Size:** S, web only. Making the schedule work is L, with the API.

### 2. Policy tab Compliance: "Enforce" with a script usually runs nothing
- **Rule:** 9.
- **Sees and expects:** They choose Enforce, "Automatically remediate non-compliance", and pick a script. It runs only if an enabled job already contains the same script, and the tab never says so; they expect the script to run. The tab also saves "Run Script" with no script chosen.
- **Proof:** `FT/ComplianceTab.tsx:168-180` against `api/services/policyEvaluationService.ts:2480-2541`. Empty script: `FT/ComplianceTab.tsx:257-262`; `FT/complianceRuleProblems.ts` does not check it, while `FT/AutomationTab.tsx:433` refuses an incomplete action.
- **Fix:** State the condition under the picker, and refuse the empty script with the tab's own field problems. Better: run the script directly.
- **Files:** `FT/ComplianceTab.tsx`, `FT/complianceRuleProblems.ts`, `policies.json`; later `api/services/policyEvaluationService.ts`.
- **Size:** S, web only. Running it directly is M, with the API.

### 3. /patches, Compliance: with a ring chosen, devices look up to date when they are not
- **Rule:** 5.
- **Sees and expects:** They choose a ring and see green "OK" and up to 100 %. The Patches tab lists approved patches for the same ring that those devices still lack; they expect both tabs to count the same patches.
- **Proof:** Compliance counts only approvals given for exactly that ring: `api/services/deviceListQuery/projections/patchRows.ts:55-65`, `api/routes/patches/compliance.ts:240-262`, shown by `web/components/patches/patchDeviceList.tsx:196`. The Patches tab adds approvals for all rings and the ring's own rules: `api/routes/updateRings.ts:938-972`.
- **Fix:** Use the Patches tab's rule in both places. Until then, say above the list what is counted.
- **Files:** `patchRows.ts`, `patch.ts`, `compliance.ts`, `web/components/patches/PatchComplianceDeviceList.tsx`, `patches.json`.
- **Size:** L, with the API. The sentence alone is S, web only.

### 4. Breeze Defaults: "Create override policy" starts with other values than the defaults
- **Rule:** 9.
- **Sees and expects:** The card says VNC is on. The form that opens has the VNC relay and the proxy off, so a technician who changes one other thing and saves also turns those off; they expect the form to start from the values on the card.
- **Proof:** `api/services/policyBaselineDefaults.ts:39-50` and `policies.json:63` against `FT/RemoteAccessTab.tsx:41-50`. The link is `web/components/configurationPolicies/BreezeDefaultsPage.tsx:173`.
- **Fix:** Start an unset Remote Access tab from the same baseline as the defaults page.
- **Files:** `FT/RemoteAccessTab.tsx`, and a way for it to read the baseline.
- **Size:** M, web; the API only if the baseline is not already sent in a usable form.

### 5. /remote/tools: changing the tab ends an open terminal
- **Rule:** 9 and 14.
- **Sees and expects:** They look at the process list while a command runs in the terminal, and the session is gone without a question. They expect it to stay open, or to be asked.
- **Proof:** `web/components/remote/RemoteToolsPage.tsx:1154` and `:1274` remove the terminal from the page; `web/components/remote/RemoteTerminal.tsx:867-890` then closes the connection, and `api/routes/terminalWs.ts:1304` ends the session.
- **Fix:** Keep the terminal mounted, as `RecordPage` does with `keepMounted`.
- **Files:** `RemoteToolsPage.tsx`, `RemoteTerminal.tsx`.
- **Size:** M, web only.

### 6. Menu and organization record: "12 active alerts" opens a longer list
- **Rule:** 5.
- **Sees and expects:** They press the number of active alerts and get a list that also holds resolved and suppressed ones. They expect those 12.
- **Proof:** `api/routes/navCounts.ts:27` counts active alerts only, and `web/components/organizations/record/OrgOverviewTab.tsx:404` links its open-alert number without a filter. `api/routes/alerts/alerts.ts:386` hides only dismissed ones.
- **Fix:** Link with `encodeAlertsHash`, as `web/components/partner/PartnerDashboard.tsx:264` does.
- **Files:** `web/components/layout/Sidebar.tsx`, `OrgOverviewTab.tsx`.
- **Size:** S, web only.

### 7. /alerts/delivery: deleting a channel silently breaks escalation steps
- **Rule:** 9.
- **Sees and expects:** The delete question lists the routing rules that use the channel, but not the escalation policies. Their step keeps the deleted channel and no longer sends through it, and the editor does not show that; they expect the same warning as for routing.
- **Proof:** `api/services/delivery/routingRuleWrites.ts:218-262` and `web/components/alerts/delivery/ChannelsSection.tsx:416-433` cover routing only. `api/services/delivery/escalationExecution.ts:184-199` skips the dead channel. `EscalationPolicyDrawer.tsx:88-89` names a deleted channel only when it is read only, and `EscalationPoliciesSection.tsx:97` shows only the number of steps.
- **Fix:** Name the escalation policies in the question and mark the broken step, as `RoutingSection.tsx:159-161` does.
- **Files:** the files above except `escalationExecution.ts` and `RoutingSection.tsx`; `alerts.json`.
- **Size:** M, with the API.

### 8. /jobs: "Run" starts at once
- **Rule:** 9.
- **Sees and expects:** One click on a row runs the job on all its devices, and the row does not say how many those are. They expect what flows do: a dialog that names the reach.
- **Proof:** `web/components/automations/AutomationList.tsx:400-413` and `AutomationsPage.tsx:343-366` against `web/components/flows/FlowRunDialog.tsx:160,184`.
- **Fix:** `ConfirmDialog` with the targets, after `FlowRunDialog`.
- **Files:** `AutomationList.tsx`, `AutomationsPage.tsx`, `scripts.json`.
- **Size:** M, web only.

### 9. One policy: 02:00 is not the same hour in two tabs
- **Rule:** 9 and 4.
- **Sees and expects:** Patches at 02:00 follow the time of the site. Security scans at 02:00 follow the partner's time zone, or UTC in a policy for all organizations, so they can run in office hours; they expect one meaning, or to read which zone applies.
- **Proof:** `api/jobs/securityScanJobs.ts:352-361` against `api/jobs/patchSchedulerWorker.ts:535-556`. Neither `FT/SecurityTab.tsx:310-320` nor `FT/PatchTab.tsx:776-786` names a zone; the Backup tab does (`policies.json:581`).
- **Fix:** Name the zone in both tabs, as Backup does.
- **Files:** `FT/SecurityTab.tsx`, `FT/PatchTab.tsx`, `policies.json`.
- **Size:** S, web only. Scans in the time of the site are M, with the API.

### 10. Policy tab Monitors: a failed save throws the work away
- **Rule:** 9.
- **Sees and expects:** They attach eight monitors, the save fails, and the list jumps back to what was stored. They expect to keep their choices beside the error and try again, as in the other tabs.
- **Proof:** `FT/MonitorsTab.tsx:273-279` resets the list on failure. `FT/AutomationTab.tsx` and `FT/ComplianceTab.tsx` act only on success.
- **Fix:** Take out the reset. It was put in on purpose, so that the list does not show what was never saved; the unsaved-changes mark now says that.
- **Files:** `FT/MonitorsTab.tsx` and its test.
- **Size:** S, web only.

### 11. /jobs, run history: a cancelled run is reported wrongly
- **Rule:** 9.
- **Sees and expects:** After Cancel the message can say "0 executions stopped" while stop requests are on their way. A cancelled device is then drawn as waiting, and the status filter has no "Cancelled"; they expect "stop requested" and "cancelled".
- **Proof:** `web/components/automations/AutomationRunHistory.tsx:535` with `scripts.json:342` leaves out `executionsRequested` (`api/services/automationRunCancellation.ts:174-179`). `automationRunData.ts:78,145-147` turns `cancelled` into `pending`. Filter: `AutomationRunHistory.tsx:867-871`.
- **Fix:** The words that scripts use, "Stop requested for N runs" (`scripts.json:630`), and a cancelled state.
- **Files:** `AutomationRunHistory.tsx`, `automationRunData.ts`, `scripts.json`.
- **Size:** S, web only.

### 12. /remote/tools: dangerous clicks without a proper question
- **Rule:** 9.
- **Sees and expects:** The question before killing a process reads only "Kill Confirm". Running or disabling a scheduled task happens on one click with no success message, while services ask first; they expect a clear question for each risky action, and an answer.
- **Proof:** `web/components/remote/ProcessManager.tsx:567-577` with `remote.json:366`; `ScheduledTasks.tsx:956,984` and `RemoteToolsPage.tsx:893-910,953-968`; `ServicesManager.tsx:539`.
- **Fix:** `ConfirmDialog` with the name of the process or task, and a success message through `runAction`.
- **Files:** `ProcessManager.tsx`, `ScheduledTasks.tsx`, `RemoteToolsPage.tsx`, `remote.json`.
- **Size:** S, web only.

### 13. /alerts: suppressing many alerts cannot be undone together
- **Rule:** 5 and 9.
- **Sees and expects:** One suppressed alert has Undo and "End suppression". After suppressing up to 100 at once there is neither, so each must be opened up again row by row.
- **Proof:** `web/components/alerts/useAlertActions.ts:199` and `AlertList.tsx:252` against `AlertList.tsx:233-239`, `AlertsPage.tsx:785-832` and `api/routes/alerts/schemas.ts:30`.
- **Fix:** Add "End suppression" to the bulk bar and Undo to the message.
- **Files:** `AlertList.tsx`, `AlertsPage.tsx`, `schemas.ts` and the bulk route beside it, `alerts.json`.
- **Size:** M, with the API.

### 14. Alerts with a connected PSA: a ticket only from the alert's own page
- **Rule:** 3.
- **Sees and expects:** With tickets kept in a PSA, the list, the side panel and the device's Alerts tab offer no way to make a ticket. They expect the action wherever the alert appears, as with Breeze's own tickets.
- **Proof:** `web/components/alerts/alertRecordHeader.tsx:155-159` against `AlertsPage.tsx:1031`, `AlertDetails.tsx:92` and `web/components/devices/DeviceAlertHistory.tsx:106`, which require `native`.
- **Fix:** Share the action of the alert page with the three other places.
- **Files:** `AlertsPage.tsx`, `AlertDetails.tsx`, `AlertDetailPage.tsx`, `DeviceAlertHistory.tsx`.
- **Size:** M, web only.

### 15. Switching the organization clears the tab and filters on five pages
- **Rule:** 10 and 12.
- **Sees and expects:** On alerts, monitors, scripts, flows, patches and logs the filter stays when they switch to the next customer. On jobs, peripherals, remote sessions, the software library and the policy list it is gone; they expect one behaviour, above all between Flows and Jobs, which are tabs of one area.
- **Proof:** `web/lib/orgSwitch.ts` drops the address state unless a page registers `keepHashAcrossOrgSwitch`. `web/components/flows/FlowsPage.tsx:89` does; the five pages do not. In the test flows, scripts, monitoring, patches and logs kept it, and these five lost it.
- **Fix:** Register it on the five pages.
- **Files:** `AutomationsPage.tsx`, `PeripheralPage.tsx`, `SessionHistoryPage.tsx`, `SoftwareCatalog.tsx`, `ConfigurationPoliciesPage.tsx`.
- **Size:** S, web only.

### 16. /scripts: deleting does not say what it breaks, and Undo depends on the place
- **Rule:** 9.
- **Sees and expects:** Deleting a script never names the jobs and flows that use it; they fail later. The row says "This action cannot be undone" and then offers Undo, the script's page has no Undo, and the bulk question has other words.
- **Proof:** `web/components/scripts/ScriptsPage.tsx:268-300,560`, `ScriptEditPage.tsx:343-361,486`, `scriptListActions.tsx:164-173`, `scripts.json:1210,1354`. `api/services/scriptWrite.ts:484-535` checks only running executions.
- **Fix:** One question with a "used by" list, after `DeviceGroupUsage.tsx`.
- **Files:** the files above.
- **Size:** M, with the API.

### 17. /flows/runs/[runId]: a script step shows only "sent"
- **Rule:** 2 and 13.
- **Sees and expects:** For the step that runs a script on chosen devices, the run lists "Sent to" and no result. They expect to see how it ended, or a link to those script runs.
- **Proof:** `web/components/flows/FlowRunStepRecords.tsx:44-110`; `api/services/flows/builtins/runScriptOnTargets.ts:242` stores no run ids. The step links only to the script.
- **Fix:** Say that the result is on the script's page and link to its runs.
- **Files:** `FlowRunStepRecords.tsx`, `flows.json`.
- **Size:** S, web only. Results inside the run are L, with the API.

### 18. /software-inventory: the device number is higher than the list it opens
- **Rule:** 5.
- **Sees and expects:** A title says 14 devices and its list shows 12, because the number also counts decommissioned devices. They expect the same devices.
- **Proof:** `api/services/softwareInventoryReads.ts:240-275,398-410` has no condition on the status; `api/services/deviceListQuery/scope.ts:51` leaves them out. `web/components/software/ApplicationDevicesDrawer.tsx:154-156` promises the same number.
- **Fix:** Leave decommissioned devices out of the count.
- **Files:** `softwareInventoryReads.ts`.
- **Size:** S, API only.

### 19. /patches: "Deploy" on one patch installs all approved patches
- **Rule:** 4 and 8.
- **Sees and expects:** The button on one patch's row leads to a choice of devices, where a note says that each device gets every approved patch. They expect "Deploy" on a patch to install that patch, as the device's own page does.
- **Proof:** `web/components/patches/PatchesPage.tsx:920-928`, `PatchInstallChoice.tsx:64` and `api/routes/patches/install.ts:83` against `web/components/devices/DevicePatchStatusTab.tsx:1474`.
- **Fix:** Name the action after what it does, for example "Choose devices to patch". Installing one patch on many devices would be the better end.
- **Files:** `patches.json`, `web/components/patches/PatchList.tsx`.
- **Size:** S, web only. The single install is M, with the API.

### 20. Scripts, jobs and monitors: the way back loses the filtered list
- **Rule:** 12.
- **Sees and expects:** They filter the list, open a script, save, and land on the unfiltered list. They expect to return to where they were, as from an alert.
- **Proof:** `web/components/scripts/ScriptEditPage.tsx:243,251,361,456`, `web/components/automations/AutomationEditPage.tsx:359,396`, `AutomationForm.tsx:1116`; for a monitor only delete and the breadcrumb: `web/components/monitoring/MonitorEditor.tsx:827,936,970`. Alerts use `alertsListAddress`.
- **Fix:** The same pattern as `alertsListAddress`.
- **Files:** the four files above, and the three list pages that must remember their address.
- **Size:** M, web only.

### 21. /alerts/monitors: on or off is missing on the monitor's own page
- **Rule:** 3 and 9.
- **Sees and expects:** A technician edits a switched-off monitor and nothing on the page says that it is off. In the list, switching one off happens at once while "Disable" for several asks.
- **Proof:** `web/components/monitoring/MonitorEditor.tsx:569,743` only carries the value, with no field. `MonitorsListPage.tsx:180-202` against `monitorListActions.tsx:200-210`.
- **Fix:** Show the state and the switch on the page, and ask in the same way in both places.
- **Files:** `MonitorEditor.tsx`, `MonitorsListPage.tsx`, `monitorListActions.tsx`, `monitoring.json`.
- **Size:** S, web only.

### 22. Uninstalling software follows software policies in one place only
- **Rule:** 8 and 9.
- **Sees and expects:** "Remove from devices" in the inventory skips devices where a policy approves or installs the software, and says so. The uninstall on the device's own page does not mention the policy and goes ahead; they expect the same warning.
- **Proof:** `policies.json:3205-3213` against `api/routes/devices/softwareActions.ts:137-175` and `devices.json:2834`.
- **Fix:** Show the policy in the device page's question, with the words of the inventory.
- **Files:** `web/components/devices/DeviceSoftwareInventory.tsx`, `softwareActions.ts`, `devices.json`.
- **Size:** M, with the API.

### 23. Menu, page heading and browser tab use different names
- **Rule:** 4 and 11.
- **Sees and expects:** They expect to land on the page whose name they pressed.

  | Menu | Heading | Browser tab |
  |---|---|---|
  | Software | Software Library | Software Library |
  | Software Inventory | Software | Software |
  | Patches | Patch Management | Patches |
  | Peripherals | Peripheral Control | Peripheral Control |
  | Sensitive Data | "Data Discovery" inside a policy | Sensitive Data |

  The command palette's "Alert rules" opens the configuration policies, though alert rules now live in Monitors.
- **Proof:** `web/components/layout/Sidebar.tsx:344-363,390,391`, `web/components/software/SoftwareCatalog.tsx:767`, `SoftwarePage.tsx:109`, `patches.json:442`, `policies.json:1662`, `pages.json:165-166`. Palette: `web/components/layout/CommandPalette.tsx:198` against `web/lib/palettePages.ts:59`.
- **Fix:** One name each, entered in section 2 of the coherence document. Headings can use the menu's own text key.
- **Files:** `SoftwareCatalog.tsx`, `SoftwarePage.tsx`, `CommandPalette.tsx`, `common.json`, `pages.json`, `peripherals.json`, `patches.json`, `policies.json`.
- **Size:** S, web only.

### 24. Send message: typed text is lost, and the history is hard to use
- **Rule:** 9 and 10.
- **Sees and expects:** One click beside the dialog throws the typed message away. After sending, nothing leads to the history, which does not name the organization and shows most failures as codes; they expect a question, a link and plain words.
- **Proof:** `web/components/endpointMessages/SendMessageDialog.tsx:221` has no guard, while `web/components/peripherals/PeripheralPolicyForm.tsx:147` has one. `EndpointMessageDetailView.tsx:107` turns the organization off and `:118` prints the code; `SendMessageDialog.tsx:152-157` translates codes.
- **Fix:** `useDiscardGuard`, a link to `/endpoint-messages`, the organization's name, and the dialog's translations.
- **Files:** `SendMessageDialog.tsx`, `EndpointMessagesPage.tsx`, `EndpointMessageDetailView.tsx`, `devices.json`.
- **Size:** M, web only.

### 25. /remote/tools: parts that work only with the mouse
- **Rule:** 13, and keyboard use.
- **Sees and expects:** Without a mouse they cannot sort processes or services, or open a process, service or scheduled task. Registry keys can be opened up but not selected, and folders can be reached only by typing the path.
- **Proof:** `web/components/remote/ProcessManager.tsx:344,424`, `ServicesManager.tsx:259-261,484`, `ScheduledTasks.tsx:915`, `RegistryEditor.tsx:251-254`, `FileManager.tsx:1426`.
- **Fix:** `SortableTh` for the headers, and a real button for the name in each row.
- **Files:** the five files above.
- **Size:** M, web only.

**Left out to stay within 25:** the words for patch states and "take back approval" defaults, channel and status codes shown raw, unsearchable job history, colours of stopped services, policy links that open on the Patches tab, and the items marked "small" in the page table.

## Proposed packages

No file is in two packages, and that includes the text files: each name stands for that file in every language. Where a finding is split, the parts can ship on their own.

| Package | Findings | Files |
|---|---|---|
| A. Policy tabs say what they do | 1, 2, 4, 9, 10, and "Data Discovery" of 23 | `FT/` SensitiveDataTab, ComplianceTab, complianceRuleProblems, RemoteAccessTab, SecurityTab, PatchTab, MonitorsTab; `policies.json` |
| B. Patches | 3, 19, and the heading of 23 | `patchRows.ts`, `patch.ts`, `compliance.ts`, PatchComplianceDeviceList, PatchList; `patches.json` |
| C. Alerts and delivery | 7, 13, 14 | AlertsPage, AlertList, AlertDetails, AlertDetailPage, DeviceAlertHistory, ChannelsSection, EscalationPolicyDrawer, EscalationPoliciesSection, `routingRuleWrites.ts`, `api/routes/alerts/`; `alerts.json` |
| D. Scripts, jobs, flow runs | 8, 11, 16, 17, the jobs part of 15, scripts and jobs of 20 | AutomationsPage, AutomationList, AutomationRunHistory, `automationRunData.ts`, AutomationEditPage, AutomationForm, ScriptsPage, ScriptEditPage, `scriptListActions.tsx`, FlowRunStepRecords, `scriptWrite.ts`; `scripts.json`, `flows.json` |
| E. Names and ways between pages | 6, the rest of 15 and 23 | Sidebar, CommandPalette, OrgOverviewTab, PeripheralPage, SessionHistoryPage, SoftwareCatalog, SoftwarePage, ConfigurationPoliciesPage; `common.json`, `pages.json`, `peripherals.json` |
| F. Remote tools | 5, 12, 25 | RemoteToolsPage, RemoteTerminal, ProcessManager, ServicesManager, ScheduledTasks, RegistryEditor, FileManager; `remote.json` |
| G. Monitors | 21, monitors of 20 | MonitorEditor, MonitorsListPage, `monitorListActions.tsx`; `monitoring.json` |
| H. Messages and uninstall on a device | 22, 24 (together because both change `devices.json`) | SendMessageDialog, EndpointMessagesPage, EndpointMessageDetailView, DeviceSoftwareInventory, `softwareActions.ts`; `devices.json` |
| I. Software count | 18 | `softwareInventoryReads.ts` |

I would start with A, E and I: small, and they remove the most confusion.

## Not proven

- **Narrow screens (390 px):** Scheduled Tasks (fixed panes of 200 and 280 px), Event Log, File Activity and the job run history probably need sideways scrolling.
- **Large fleets:** "Test on a device" in a monitor reads the devices once; above 500 some are probably missing without a note (`MonitorEditor.tsx:250-258`).
- **A monitor's own channels** may be lost silently when a channel is deleted, as in finding 7.
- **Scripts for readers:** someone without the right to edit probably gets an editable form.
- **Number on the Jobs tab:** it may differ from the list for jobs that belong to a policy.
- **File upload:** leaving the files tab during an upload probably loses its progress and Cancel.
- **Process details:** when they cannot be read, the page seems to say nothing (`ProcessManager.tsx:224`).
- **Patches:** it may be unclear that approving several patches skips the declined ones.
- **Deployments:** "Retry failed" seems to start without a question, while Cancel asks.
- **Partner-wide packages:** Delete seems to be offered where the server refuses it.
- **Remote Access idle time:** a value stored outside the form's choices may show as another value.
- **Security scan days:** the form allows a day of the month and a day of the week together without saying how they combine.

## Decisions for the owner

| Question | Recommendation |
|---|---|
| Should Data Discovery in a policy start scans (1)? | Not for 1.0. Remove the schedule and link to the page that does it. |
| Should "Enforce" run the script itself (2)? | Yes. Until it does, state the condition. |
| What does a ring mean on Compliance (3)? | The patches approved for that ring by any route, the same as on the Patches tab. |
| What should "Alerts" in the menu open (6)? | Open alerts. |
| Whose clock do security scans follow (9)? | The site's, as for patches. |
| Should a terminal survive a tab change (5)? | Yes, while the page is open. |
| Which remote actions ask first (12)? | Kill a process, stop or restart a service, run or disable a task. Not: start a service, enable a task. |
| Does switching a monitor off ask (21)? | Only when it is attached to a policy, and then in both places. |
| How is a script deleted (16)? | A question with "used by", and no Undo, in all three places. |
| Where does saving a script lead (20)? | Stay on the script, as flows do. |
| How much work still goes into Jobs? | 8, 11 and 15 now; the rest only if Jobs stay for more than a few months. |
| Should "Deploy" install just the one patch (19)? | Rename it for 1.0, and decide on the single install later. |
| Does a policy stop an uninstall from the device's page (22)? | Warn, and let the technician go on. |
| Which names win (23)? | The menu's: Software Inventory, Patches, Peripherals, Sensitive Data. For the catalog, "Software Library" everywhere. |

## Private notes

One private note for the orchestrator: `apps/web/src/components/configurationPolicies/featureTabs/RemoteAccessTab.tsx`

## What was not looked at

- **Not done at all:** a browser run, a real 390 px check, a screen reader, any language but English (texts). Keyboard use was judged from the code.
- **Left out as asked:** /alerts/correlations, /scripts/[id]/executions, the patch jobs tab, the software policies pages, approve and deny in the software inventory.
- **Alerts:** not opened NotificationChannelForm, DeployMonitorDialog, MonitorConditionFields, MonitorClearsWhenFields; partly read RecordFormParts, DeliveryRuleSetPreview, DeliveryPreview, MonitorLifecycleFields and the API routes for monitors, channels, routing and policies.
- **Flows:** not opened FlowEnableDialog, FlowWebhookPanel, FlowDeliveriesList, FlowUsageMeter, FlowIssuesPanel, FlowStepList, most sections of the editor, and the flow API routes.
- **Jobs and scripts:** not opened JobsMigrationBanner, ConversionPanel, SwitchDialog, ScriptProvenancePanel, ScriptProposalDetail, ScriptBundleImport, DeviceScriptHistory; AutomationForm, ActionsEditor, ScriptForm and ScriptTestRunner were mostly not read.
- **Remote and monitoring:** not opened the quick support, desktop, VNC and proxy pages and the small file dialogs; partly read FileManager, TrashView, FileActivityPanel, RegistryEditor, EventViewer, SNMPTemplateEditor. Not read: the API behind Remote Tools, SNMP and printers.
- **Patches and software:** not opened UpdateRingForm, RingAppRulesSection, HoldVersionDialog, the patch history parts, SoftwareRemovalDialog, TitleRemovalStatus, AddPackageModal, EditPackageDialog, SoftwareVersionManager, BuiltinPackagesPanel, FleetRequestView; of DeploymentWizard only the texts.
- **Configuration policies:** not opened ConfigPolicyCreatePage (searched only), AssignmentPreview, most sub-parts of the Backup tab, AutomationTriggerList, OneDriveLibraryPicker, RuleSetPicker, WakeStatusPanel, RebootPromptPreview, HelperBrandingFields, HelperCustomLinks; the API routes were only searched.
