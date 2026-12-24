# `/configuration-policies/[id]` and `/configuration-policies/new`: one configuration policy

- Component: `components/configurationPolicies/ConfigPolicyDetailPage.tsx`. Type: Record; `/new` is an Editor on the same component.
- Marked in code at `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. In the app: not run.
- Not looked at: the page in a browser and the read-only role. `AutomationRunHistory`, `ConversionLedger`, `UpdateRingForm` and `TimezoneSelect` were not opened, `NeedsConversionPanel` only in part. The tabs marked "searched" below were searched, not read line by line.
- Paths are relative to `apps/web/src/`, unless they start with `apps/` or `agent/`.

| # | Rule | Mark | Checked |
|---|---|---|---|
| 1 | One object, one view | Partial | code |
| 2 | Everything named is a link | Fail | code |
| 3 | An object carries its actions | Partial | code |
| 4 | One name per thing | Partial | code |
| 5 | Act on the set you see | Partial | code |
| 6 | One filter language | Partial | code |
| 7 | A view before a page | n/a (not a question about one object) | code |
| 8 | One action, one dialog | Pass | code |
| 9 | Every action answers | Fail | code |
| 10 | The customer is the spine | Partial | code |
| 11 | One home, reachable by search | Partial | code |
| 12 | State lives in the URL | Pass | code |
| 13 | One skeleton per page type | Fail | code |
| 14 | One overlay grammar | Partial | code |
| 15 | Every state is designed | Fail | code |

## Tabs

| Tab | Where it differs |
|---|---|
| Patches (`patch`) | The approval ring: F9. |
| Monitors (`monitors`) | F16, F17. Monitor names are links. |
| Backup (`backup`) | F8, F13, F14, F15. |
| Security (`security`) | F18, F23, F24. |
| Maintenance (`maintenance`) | F4. |
| Compliance (`compliance`) | The rule editor: F3, F7, F25. |
| Automations (`automation`) | F5, F11. |
| Event logs (`event_log`) | F18, F23. |
| Software policy (`software_policy`) | Links an existing policy: F6, F10, F19. |
| Data discovery (`sensitive_data`) | F18, F19. |
| Peripheral control (`peripheral_control`) | Links an existing policy: F6, F10, F19. |
| Warranty (`warranty`) | Searched; as the page. |
| Breeze Assist (`helper`) | F18. |
| Remote access (`remote_access`) | As the page. |
| Privileged access (`pam`) | F18. |
| Vulnerability scanning (`vulnerability`) | F18. |
| Device lifecycle (`device_lifecycle`) | Searched; as the page. |
| OneDrive (`onedrive_helper`) | F12, F18, F31. |
| Hardware monitoring (`hardware_monitoring`) | F20, F31. |
| Time sync (`time_sync`) | F20. |
| Workload inventory (`workload_inventory`) | Searched; as the page. |
| Security agents (`security_agents`) | Searched; as the page. |
| System protection (`system_protection`) | Searched; as the page. |
| Containment (`containment`) | Searched; as the page. |
| Vendor updates (`oem_updates`) | F21. |
| Wake on LAN (`wake_on_lan`) | The form was searched; the status table below it: F22, F27. |
| Compliance status (`compliance_status`) | Results, read only: F1, F2. |

## Findings

### F1. Compliance status of a policy that is managed by the MSP can never be read: the tab always shows an error.

- Rule: 15. Mark: Fail.
- Evidence: `components/configurationPolicies/ComplianceStatusTab.tsx:70-76`; `apps/api/src/routes/policyManagement/compliance.ts:775-779` answers "Policy not found" for a policy without an organization. The tab is offered for every policy (`components/configurationPolicies/page/FeatureRail.tsx:136-148`). Verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: answer for partner-wide policies too, over the organizations the caller can see. Filed: . Fixed: .

### F2. The compliance numbers cover only the first 50 rows, and there is no next page.

- Rule: 15. Mark: Fail.
- Evidence: `components/configurationPolicies/ComplianceStatusTab.tsx:70,156-209`; `apps/api/src/routes/policyManagement/compliance.ts:905-927` counts the page; `apps/api/src/utils/pagination.ts:3`. A small line says that rows are missing, but the cards still read as totals. Verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: count on the server over all rows; add paging. Filed: . Fixed: .

### F3. The compliance remedy "Deploy software" installs nothing. It is the default for a rule that requires software.

- Rule: 9. Mark: Fail.
- Evidence: `components/configurationPolicies/featureTabs/ComplianceTab.tsx:194-205,1091-1118`; `apps/api/src/services/policyEvaluationService.ts:2383-2384` writes "not yet implemented" to the log. Verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: start the deployment, or take the choice away until it works. Filed: . Fixed: .

### F4. The maintenance notifications can be switched on and saved, but nothing sends them.

- Rule: 9. Mark: Fail.
- Evidence: `components/configurationPolicies/featureTabs/MaintenanceTab.tsx:478-495,567-594`; the only reader of the fields gives them back to this form (`apps/api/src/services/configurationPolicy.ts:2110-2112`), and the same fields were retired on standalone windows because nothing read them (`apps/api/src/routes/maintenance.ts:153-159`). Verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: send them, or remove the switches. Filed: . Fixed: .

### F5. On failure, "Notify" in an automation says "Continue and send a notification", but the remaining steps do not run.

- Rule: 9. Mark: Fail.
- Evidence: `components/configurationPolicies/featureTabs/AutomationTab.tsx:124-128`; `apps/api/src/services/automationRuntime.ts:3724-3727`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: make the text say that it stops, or continue. Filed: . Fixed: .

### F6. When the policies to choose from cannot be read, the page says "No existing policies found."

- Rule: 15. Mark: Fail.
- Evidence: `components/configurationPolicies/featureTabs/PolicyLinkSelector.tsx:60-61,87-94`: no error, no Retry. Used for Software policy (`components/configurationPolicies/featureTabs/SoftwarePolicyTab.tsx:130-136`), Peripheral control (`components/configurationPolicies/featureTabs/PeripheralControlTab.tsx:147-153`), the parent of a new policy and the Copy dialog (`components/configurationPolicies/page/CopyPolicyDialog.tsx:214-221`). Verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: `ErrorState` with Retry. Filed: . Fixed: .

### F7. A compliance rule that can only fail is saved without a word: Minimum GB shows 10 but stores nothing until it is changed, and required software without a version keeps "at least".

- Rule: 9. Mark: Fail.
- Evidence: `components/configurationPolicies/featureTabs/ComplianceTab.tsx:83-88,838,482-494`; `apps/api/src/services/policyEvaluationService.ts:716-723,805-811`. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: store what the field shows; refuse a rule that is not complete, beside its field. Filed: . Fixed: .

### F8. While the backup destinations are not read, or cannot be read, the tab says the provider does not support the chosen lock and offers to switch the policy to another kind.

- Rule: 15. Mark: Fail.
- Evidence: `components/configurationPolicies/featureTabs/BackupTab.tsx:1478-1481,2652-2687`: the condition does not look at the error or at loading; the save is at :1341-1344,1405-1411. Verified in code.
- Cost: A. Size: S.
- Belongs to: this area.
- Fix: say nothing about the provider until the destinations are read. Filed: . Fixed: .

### F9. When the update rings cannot be read, a policy with a ring shows "No ring (manual approvals only)".

- Rule: 15. Mark: Fail.
- Evidence: `components/configurationPolicies/featureTabs/PatchTab.tsx:320-323,436-437,542-570,615-617`; no Retry. Verified in code.
- Cost: A. Size: S.
- Belongs to: S1.
- Fix: keep the stored choice, marked as not read, with Retry. Filed: . Fixed: .

### F10. The list of policies to link stops at 50 software policies or 100 peripheral policies without saying so, and for a linked policy outside the list the picker says "Select a policy" while the card below names it.

- Rule: 13. Mark: Fail.
- Evidence: `components/configurationPolicies/featureTabs/PolicyLinkSelector.tsx:38,99-121`; `apps/api/src/routes/softwarePolicies.ts:302,305`; `apps/api/src/routes/peripheralControl.ts:603`. Verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: search on the server, and always include the stored choice. Filed: . Fixed: .

### F11. The choice of scripts, channels and packages stops at 100 without saying so, and its search looks only at those; a stored choice outside them looks unset.

- Rule: 13. Mark: Fail.
- Evidence: `components/configurationPolicies/featureTabs/AutomationTab.tsx:756,876` ask for 200 and :905 for 100, and the API gives at most 100 (`apps/api/src/routes/scripts.ts:94-98`; `apps/api/src/routes/software.ts:169-173`; `apps/api/src/utils/pagination.ts:1-3`); `components/configurationPolicies/featureTabs/InlineEntityPicker.tsx:54-62,83-98`. The same in `components/configurationPolicies/featureTabs/SoftwareCatalogPicker.tsx:102,169-181`. Verified in code.
- Cost: A. Size: M.
- Belongs to: this area.
- Fix: send the search to the server, and always include the stored choice. Filed: . Fixed: .

### F12. Any error answer to the Microsoft 365 check is shown as "No Microsoft 365 connection", and the library picker shows only the first 100 sites.

- Rule: 15. Mark: Fail.
- Evidence: `lib/api/onedrive.ts:42-49`; `components/configurationPolicies/featureTabs/OneDriveLibraryPicker.tsx:90-96,219-228`; `apps/api/src/services/onedriveGraph.ts:44`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: tell "not connected" from "could not check"; say that the list is cut. Filed: . Fixed: .

### F13. A comma cannot be typed in Exclude VMs and Exclude databases, so a second name is possible only by pasting.

- Rule: 9. Mark: Fail.
- Evidence: `components/configurationPolicies/featureTabs/BackupTab.tsx:1834-1848,1912-1926`: the text is split and joined again on every key. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: keep the typed text, split it on save. Filed: . Fixed: .

### F14. For a policy on the organization's default destination, Save does nothing and does not say why when the destinations could not be read.

- Rule: 9. Mark: Fail.
- Evidence: `components/configurationPolicies/featureTabs/BackupTab.tsx:1209-1218`; the message is drawn only when the destinations were read (:2195-2226). Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: show the message beside Save. Filed: . Fixed: .

### F15. A tested backup destination stays green after its details are changed, and a destination that was not tested is explained in a green box.

- Rule: 15. Mark: Fail.
- Evidence: `components/configurationPolicies/featureTabs/BackupTab.tsx:856-860,1141-1147`; `components/configurationPolicies/featureTabs/BackupDestinationSection.tsx:544-553`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: clear the result on a change; a neutral box for "not tested". Filed: . Fixed: .

### F16. When the monitors cannot be read, the choice says "No more monitors to attach".

- Rule: 15. Mark: Fail.
- Evidence: `components/configurationPolicies/featureTabs/MonitorsTab.tsx:357-375`; the error has no Retry (:328). Verified in code.
- Cost: B. Size: S.
- Belongs to: S1.
- Fix: `ErrorState` with Retry. Filed: . Fixed: #15225.

### F17. "Override value" is offered for every kind of monitor, but several kinds ignore it.

- Rule: 9. Mark: Fail.
- Evidence: `components/configurationPolicies/featureTabs/MonitorsTab.tsx:557-581`; `apps/api/src/services/monitors/kinds/index.ts:87-98`; for example `apps/api/src/services/monitors/kinds/offline.ts:11` and `apps/api/src/services/monitors/kinds/service.ts:12`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: offer it only where the kind uses it. Filed: . Fixed: .

### F18. After Remove, the form still shows the old values under "Not set".

- Rule: 9. Mark: Fail.
- Evidence: `components/configurationPolicies/featureTabs/PamTab.tsx:45-53`; `components/configurationPolicies/featureTabs/VulnerabilityTab.tsx:37-45`; `components/configurationPolicies/featureTabs/SecurityTab.tsx:116-121`; `components/configurationPolicies/featureTabs/SensitiveDataTab.tsx:127-137`; `components/configurationPolicies/featureTabs/OneDriveHelperTab.tsx:131-136`; `components/configurationPolicies/featureTabs/HelperTab.tsx:104-115`; `components/configurationPolicies/featureTabs/MaintenanceTab.tsx:237-247`; `components/configurationPolicies/featureTabs/PatchTab.tsx:331-340`; the editor is not reset (`components/configurationPolicies/page/PolicyFeatureEditor.tsx:112-125`). Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: reset the editor when its link goes away. Filed: . Fixed: .

### F19. Some clicks do nothing and say nothing: Save when no policy is chosen, and clearing the last ticked choice of a list.

- Rule: 9. Mark: Fail.
- Evidence: Save: `components/configurationPolicies/featureTabs/SoftwarePolicyTab.tsx:80`; `components/configurationPolicies/featureTabs/PeripheralControlTab.tsx:96`. The last choice: `components/configurationPolicies/featureTabs/SensitiveDataTab.tsx:146`; `components/configurationPolicies/featureTabs/EventLogTab.tsx:137-147`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: a message beside the field. Filed: . Fixed: .

### F20. Stored settings that cannot be read are replaced on the screen by the defaults, as if the defaults were stored.

- Rule: 15. Mark: Fail.
- Evidence: `components/configurationPolicies/featureTabs/HardwareMonitoringTab.tsx:10-14`; `components/configurationPolicies/featureTabs/TimeSyncTab.tsx:15-20`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: say that the stored settings could not be read. Filed: . Fixed: .

### F21. When the availability of vendor updates cannot be read, each vendor still reads "being validated".

- Rule: 15. Mark: Fail.
- Evidence: `components/configurationPolicies/featureTabs/VendorUpdatesTab.tsx:175-176,309-314,451-455`; no Retry. Verified in code.
- Cost: B. Size: S.
- Belongs to: S1.
- Fix: one error with Retry, and no text per vendor. Filed: . Fixed: #15225.

### F22. When the wake status cannot be read, the old rows stay under the error and there is no Retry.

- Rule: 15. Mark: Fail.
- Evidence: `components/configurationPolicies/featureTabs/WakeStatusPanel.tsx:68-70,174-180`. Verified in code.
- Cost: B. Size: S.
- Belongs to: S1.
- Fix: `ErrorState` with Retry. Filed: . Fixed: #15225.

### F23. Number fields change while the user types: to enter 14 in a field with a minimum of 7, the 1 becomes 7 and the result is 74.

- Rule: 9. Mark: Fail.
- Evidence: `components/configurationPolicies/featureTabs/EventLogTab.tsx:225-237,252-264,309-321`; `components/configurationPolicies/featureTabs/SecurityTab.tsx:252-268`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: check the value on leaving the field. Filed: . Fixed: .

### F24. The exclusions of the security scan invite "path or process", but only a path works.

- Rule: 4. Mark: Partial.
- Evidence: `components/configurationPolicies/featureTabs/SecurityTab.tsx:437-439`; `agent/internal/security/threats.go:470-491`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: "Add path". Filed: . Fixed: .

### F25. In a compliance rule "above" a version is treated as "at least" that version.

- Rule: 4. Mark: Partial.
- Evidence: `components/configurationPolicies/featureTabs/ComplianceTab.tsx:180-185`; `apps/api/src/services/policyEvaluationService.ts:707-711`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: compare as the label says. Filed: . Fixed: .

### F26. No access, not found and a server fault show one error box without Retry (shared fault 3); the first load is a spinner.

- Rule: 15. Mark: Fail.
- Evidence: `components/configurationPolicies/ConfigPolicyDetailPage.tsx:630-658`. Verified in code.
- Cost: B. Size: S.
- Belongs to: C1 to C4.
- Fix: the record states of the shared shell. Filed: . Fixed: .

### F27. What the policy applies to is plain text: the group, site and organization names, the owning organization, linked software and peripheral policies, scripts, rule sets, and the devices of the wake status (shared fault 5).

- Rule: 2. Mark: Fail.
- Evidence: `components/configurationPolicies/AppliesToStrip.tsx:49-61`; `components/configurationPolicies/appliesTo/TargetRow.tsx:69-71`; `components/configurationPolicies/page/PolicyHeader.tsx:156-158`; `components/configurationPolicies/featureTabs/SoftwarePolicyTab.tsx:143`; `components/configurationPolicies/featureTabs/PeripheralControlTab.tsx:159-161`; `components/configurationPolicies/featureTabs/ComplianceTab.tsx:1128,1184`; `components/configurationPolicies/featureTabs/RuleSetPicker.tsx:252`; `components/configurationPolicies/featureTabs/WakeStatusPanel.tsx:198`. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: `EntityLink`. Filed: . Fixed: .

### F28. The reach in the header strip and "Outranked on N devices" do not open the devices.

- Rule: 5. Mark: Partial.
- Evidence: `components/configurationPolicies/AppliesToStrip.tsx:120-127`; `components/configurationPolicies/appliesTo/ReachCount.tsx:27-31`; `components/configurationPolicies/page/OutrankedLine.tsx:14-20,86-97` says that the Devices list has no such filter. The counts in the Applies-to panel do link (`components/configurationPolicies/appliesTo/AssignmentPreview.tsx:33-42`). Verified in code.
- Cost: B. Size: M.
- Belongs to: needs a spec.
- Fix: a device filter "configuration policy", then links. Filed: . Fixed: .

### F29. The choice of a target stops at 50 organizations, sites or devices without saying so, and a failed read has no Retry.

- Rule: 6. Mark: Partial.
- Evidence: `components/configurationPolicies/appliesTo/TargetPicker.tsx:66,141,149,298-299`; the search does go to the server. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: "Showing the first 50, search for more", and Retry. Filed: . Fixed: .

### F30. A policy cannot be deleted from its own page.

- Rule: 3. Mark: Partial.
- Evidence: searched `delete` in `ConfigPolicyDetailPage.tsx`, `PolicyHeader.tsx` and `PolicyStateActions.tsx`: nothing found; only the list has it. Verified in code.
- Cost: B. Size: S.
- Belongs to: C1 to C4.
- Fix: Delete under More. Filed: . Fixed: .

### F31. Whole tabs and many labels are English in every language (shared fault 2).

- Rule: 4. Mark: Partial.
- Evidence: `components/configurationPolicies/featureTabs/HardwareMonitoringTab.tsx:51-62`; `components/configurationPolicies/featureTabs/OneDriveHelperTab.tsx:250-272`; `components/configurationPolicies/featureTabs/types.ts:84-102`; `components/configurationPolicies/ComplianceStatusTab.tsx:46-51`; `components/configurationPolicies/featureTabs/AutomationTab.tsx:248,261-264`; `components/configurationPolicies/featureTabs/InlineEntityPicker.tsx:36,65,96`; `components/configurationPolicies/featureTabs/MonitorsTab.tsx:519-525`. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: texts in the catalogue. Filed: . Fixed: .

### F32. The header is written by hand, all its actions are separate buttons, and a back arrow stands beside the breadcrumb (shared fault 1).

- Rule: 13. Mark: Fail.
- Evidence: `components/configurationPolicies/page/PolicyHeader.tsx:78-110`; `components/configurationPolicies/page/PolicyStateActions.tsx:127-179`; `components/configurationPolicies/ConfigPolicyDetailPage.tsx:700-709`; for `/new`, `components/configurationPolicies/page/PolicyCreateHeader.tsx:34-52`. Verified in code.
- Cost: C. Size: S.
- Belongs to: C1 to C4.
- Fix: the record shell; Copy, Deactivate and Archive under More. Filed: . Fixed: .

### F33. The devices in Compliance status and in the wake status are in tables of their own, without row actions.

- Rule: 1. Mark: Partial.
- Evidence: `components/configurationPolicies/ComplianceStatusTab.tsx:212-300`; `components/configurationPolicies/featureTabs/WakeStatusPanel.tsx:180-200`. Verified in code.
- Cost: B. Size: M.
- Belongs to: this area.
- Fix: `DeviceListView` with the extra columns. Filed: . Fixed: .

### F34. The devices in Compliance status do not say whose they are.

- Rule: 10. Mark: Partial.
- Evidence: `components/configurationPolicies/ComplianceStatusTab.tsx:254-257` (`showOrg={false}`). Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: the organization, once F1 is done for policies over several organizations. Filed: . Fixed: .

### F35. A feature of a policy, such as Wake on LAN, does not lead here from search.

- Rule: 11. Mark: Partial.
- Evidence: `lib/paletteIndex.ts:47` has only general words. Verified in code.
- Cost: B. Size: S.
- Belongs to: this area.
- Fix: the feature names as search words for Configuration policies. Filed: . Fixed: .

### F36. The script, package and library pickers are overlays written by hand (shared fault 4).

- Rule: 14. Mark: Partial.
- Evidence: `components/configurationPolicies/featureTabs/RemediationScriptPicker.tsx:134-138`; `components/configurationPolicies/featureTabs/SoftwareCatalogPicker.tsx:207-211`; `components/configurationPolicies/featureTabs/OneDriveLibraryPicker.tsx:146-151`. Verified in code.
- Cost: C. Size: S.
- Belongs to: this area.
- Fix: `Dialog`. Filed: . Fixed: .
