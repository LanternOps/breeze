# Second look before 1.0: security, compliance, and the words of the application
## State
Finished

- Started at `edf514efbf757d84e2fdb749a8ff2e1422f95b56` (`origin/fix/shared-parts-joined-15`).
- **How it was proven:** by reading the code, plus two scratch tests (the overview cards with ten devices; the plural sentences). Both are deleted. Nothing was looked at in a browser.
- **Review:** one reviewer tried to refute all 25 findings. None fell completely; the claims inside them that did fall are taken out or corrected here.
- **Paths:** `comp/` = `apps/web/src/components/`, `web/` = `apps/web/src/`, `api/` = `apps/api/src/`, `en/` = `apps/web/src/locales/en/`. Rule and scenario numbers are those of `docs/agents/ui-coherence.md`.

## 1. The pages

"Partly" means the rule holds on most of the page. F = finding number.

| Page | Rules that fail | Good enough to leave |
|---|---|---|
| /security | 4, 5; partly 2, 10 (F6, F7, F8, F11) | Loading, error and no-access states; an organization's answer never stands under another one |
| /security/antivirus | none; partly 4, 10 (subtitle) | Shared device list; every tile opens its own rows; filters in the address |
| /security/encryption | none; partly 4, 10 (subtitle) | The same, and "Not reported" is kept apart from "Off" |
| /security/firewall | none; partly 4, 10 (subtitle) | The same; "On / Off / Not reported" is clear |
| /security/password-policy | none; partly 4, 10 (subtitle) | The same; the share counts measured devices only |
| /security/admin-audit | 5, 10 (F5, F11) | The accounts drawer is in the address; old links still work |
| /security/user-risk | 9; partly 2, 4, 13, 15 (F19) | Tiles and list read the same query; all filters are in the address |
| /security/recommendations | partly 2, 4, 5, 13 (F6, F9) | The filter bar; "how to fix" links land on filters that the target reads |
| /security/score | 5; partly 4 (F6, F8, F9) | "No data" stands apart from a bad score; the limit of 2,000 is stated |
| /security/trends | partly 4, 12 (F9) | Period and comparison are in the address |
| /security/scans | 5, 9; partly 2, 8, 13, 15 (F12) | Filters and pages are in the address; the question before a cancel is clear |
| /security/detection-rules | partly 9, 10, 13 (F23) | Shared list; unsaved text is guarded; a disabled button says why |
| /cis-hardening | 5; partly 1, 2, 3, 4, 6, 7, 9, 10, 13 (F5, F6, F11, F14) | Search and pages on the server; two cards open exactly what they count; good states |
| /policies/compliance, /policies, /policies/new, /policies/[id] | 5 | Only forwarding to /configuration-policies; no link in the application leads here any more. /policies/new lands on the list, not on the new form |
| /sensitive-data | 9; partly 2, 3, 4, 5, 6, 8, 10, 11, 13, 14 (F1, F3, F6, F17) | Most numbers open matching lists; the scan drawer explains failures |
| /dns-security | 3; partly 4, 5, 10, 13, 15 (F10, F15, F16) | Numbers and events share one period |
| /pam | 5, 10; partly 4, 6, 12, 13, 15 (F2, F5, F10, F18) | Notices when live updates stop; one shared question before a revoke |
| /incidents | 2, 6, 10; partly 4, 13, 15 (F4) | Kind and page are in the address; device names are links |
| /incidents/[id] | none found | The full record page: header, breadcrumbs, links, timeline |

## 2. Findings, worst for a technician's day first

### F1. An accepted finding comes back with the next scan
- **Page, rule:** /sensitive-data, rule 9. **Size:** M, web and API.
- **Seen and expected:** A technician marks a finding "Accept Risk" or "False Positive", and the next scan of that device lists the same finding again as a new open one. They expect the decision to hold.
- **Proof:** the decision is stored at `api/routes/sensitiveData.ts:1006-1024`. The result handler looks only for a row that is still open (`api/routes/agents/helpers.ts:1046-1060`) and otherwise inserts a new one (`:1078`). The unique index covers open rows only, so it does not stop this. Neither action asks first (`comp/sensitiveData/FindingsTab.tsx:112-121`), and there is no way to reopen. The API knows "mark remediated" (`sensitiveData.ts:84-91`); the page does not offer it (`comp/sensitiveData/constants.ts:20-26`).
- **Fixed by:** `ConfirmDialog`; the handler keeps an earlier decision.
- **Files:** `api/routes/agents/helpers.ts`, `api/routes/sensitiveData.ts`, `comp/sensitiveData/FindingsTab.tsx`, `constants.ts`, `RemediationModal.tsx`.

### F2. PAM ignores the organization switcher
- **Page, rule:** /pam, rule 10. **Size:** M, API only.
- **Seen and expected:** With one customer chosen at the top, requests, active elevations, rules and audit still show every customer, and the customer's name is hidden because only one seems to be in view. They expect only the chosen customer.
- **Proof:** the client sends `orgId` (`web/stores/auth.ts:1792-1793`), but the list schema has no such field (`api/routes/pam.ts:292-303`), and the reads use only the organizations the person may see (`pam.ts:312, 433, 1119, 1585`; `api/middleware/auth.ts:386-397`). The name is hidden at `comp/pam/PamRequestsTab.tsx:167, 292`. `web/lib/routeScope.ts:141` says that the page follows the switcher.
- **Fixed by:** `resolveReadOrgScope`, example `api/routes/dnsSecurity.ts:208-219`.
- **Files:** `api/routes/pam.ts` (also the rule preview at `:1221`).

### F3. A requested or failed removal leaves no trace on its finding
- **Page, rule:** /sensitive-data, rule 9. **Size:** M, web only; refusing a second request on the server would also need the API.
- **Seen and expected:** After a technician asks to delete, encrypt or quarantine a file, the finding still says "Open". They expect "queued" or "failed, because …", so that a colleague does not ask again.
- **Proof:** the API stores and returns the state (`api/routes/sensitiveData.ts:1107-1120, 813-815`; `api/routes/agents/helpers.ts:1162-1177`). The columns ignore it (`comp/sensitiveData/findingColumns.tsx:13-26, 64-67`). The code itself notes that a second request queues twice (`comp/sensitiveData/FindingsTab.tsx:230-231`).
- **Fixed by:** a state line in the status column; `comp/cisHardening/CisRemediationsTab.tsx` is the example.
- **Files:** `comp/sensitiveData/findingColumns.tsx`, `FindingsTab.tsx`, `RemediationModal.tsx`.

### F4. The incident list cannot be worked as a queue
- **Page, rule:** /incidents, rules 2, 6, 10, 13. **Size:** M, web and API.
- **Seen and expected:** Closed incidents stand between open ones, and the only filter is the kind; no row names its customer, and a title is not a link. They expect to filter by status, severity and source, see the customer, and open an incident in a new tab.
- **Proof:** one filter at `comp/incidents/IncidentsPage.tsx:177-186`; no status condition at `api/routes/incidents.helpers.ts:363`, fixed order at `:498`; no organization in the row at `:175-196`; row click at `IncidentsPage.tsx:228`, plain title at `:233`, raw vendor status at `:278`. "Promote from EDR" opens the unfiltered EDR page (`:291`), although that page reads filters from its address (`comp/security/edr/edrFilter.ts:161-169`).
- **Fixed by:** `FilterBar`, `EntityLink`, `RowOrganization`; example `comp/security/edr/EdrFindingList.tsx`.
- **Files:** `comp/incidents/IncidentsPage.tsx`, `api/routes/incidents.ts`, `incidents.helpers.ts`, `incidents.validation.ts`.

### F5. With all organizations in view, rows do not name the customer
- **Page, rule:** /pam, /cis-hardening, /security/admin-audit, rule 10. **Size:** S, web only.
- **Seen and expected:** An elevation, a PAM rule, a CIS result or an administrator account shows a device name or "Org-wide", without saying whose it is. They expect the customer's name, as on the PAM requests and the DNS integrations.
- **Proof:** `comp/pam/PamOverviewTab.tsx:380`, `PamAuditTab.tsx:364`, `PamRulesTab.tsx:436-438`, `PamSignerGroupsTab.tsx:128-142`; `comp/cisHardening/CisComplianceRow.tsx:50` (baseline is plain text at `:53`, the row opens by mouse only at `:38`); `comp/security/AdminAccountsDrawer.tsx:29`. Right: `PamRequestsTab.tsx:292`, `comp/dnsSecurity/DnsSecurityIntegrationsTab.tsx:372`.
- **Fixed by:** `RowOrganization`; for the drawer `useDeviceOrganizations`, as in `comp/security/SecurityDashboard.tsx:647`.
- **Files:** the six files that fail, and `comp/security/adminAccounts.tsx`.

### F6. Retired devices keep counting
- **Page, rule:** /security, /security/score, /security/recommendations, /cis-hardening, /sensitive-data, rule 5. **Size:** M, API only.
- **Seen and expected:** A removed device keeps pulling the score down and stays in recommendations, CIS results and sensitive findings. They expect it to leave the numbers on the day it is removed.
- **Proof:** the newest readings are taken without a look at the device's status (`api/services/securityPosture.ts:1013-1028`, also `:1144`), while new readings leave removed devices out (`:609-613`). The cleanup keeps the last reading (`api/jobs/historyRetention/patchAndPosture.ts:24, 90-92`). The security device lists leave them out (`api/routes/security/helpers.ts:274`), so score and list differ. On CIS (`api/routes/cisHardening.ts:682-830`) and sensitive data (`api/routes/sensitiveData.ts:766-823`) both number and list include them.
- **Fixed by:** the same status condition everywhere; example `api/services/postureEvidence.ts:375-380`.
- **Files:** `api/services/securityPosture.ts`, `api/routes/cisHardening.ts`, `api/routes/sensitiveData.ts`.

### F7. Neighbouring cards count the same devices differently
- **Page, rule:** /security, rules 4, 5. **Size:** M, web only.
- **Seen and expected:** With ten devices of which two never reported, the Antivirus card says 60 % protected and its page says 75 %; the Encryption card beside it says "8 devices reviewed, not reported 2". They expect one way of counting, and numbers that open their devices.
- **Proof:** `comp/security/SecurityDashboard.tsx:649-673` against `AntivirusPage.tsx:105` and `EncryptionOverviewCard.tsx:52-54`. The Antivirus, Firewall and Password Policy numbers are plain text; those on the Encryption card are links. The Firewall card says "Enabled / Disabled", its page "On / Off" (`FirewallPage.tsx:112-136`). The Recommendations card counts open ones, but "View details" opens all of them (`SecurityDashboard.tsx:1561`; the target reads `#status=open`, `comp/security/recommendationFilter.ts:31-33`).
- **Fixed by:** the example `EncryptionOverviewCard.tsx`, `securityListHref`.
- **Files:** `comp/security/SecurityDashboard.tsx`.

### F8. One score, three scales of words
- **Page, rule:** Dashboard, /security, /security/score, rule 4. **Size:** S; web for the words, one API file for the limits of the parts.
- **Seen and expected:** A score of 65 is "Needs work" on the Dashboard, "Elevated" on /security and "D" on the score page. They expect one word for one score.
- **Proof:** `comp/dashboard/SecurityPostureCard.tsx:11-15`; `comp/security/SecurityDashboard.tsx:166-190`; `api/routes/security/scoreAnswers.ts:35-39` judges the parts at 75 and 90, while the total changes colour at 60 and 80 (`comp/security/ScoreDetailPage.tsx:123-125`).
- **Fixed by:** one shared function for score words (new, small).
- **Files:** the four above.

### F9. Score, trends and recommendations disagree about the same parts
- **Page, rule:** /security/score, /trends, /recommendations, rules 4, 5. **Size:** M, API and a little web.
- **Seen and expected:** The same part has one value on Score and another on Trends, and a different number of affected devices on Recommendations. They expect the three pages to agree.
- **Proof:** Score averages measured devices only (`api/services/securityFactorReading.ts:100-124`); Trends also average stand-in values for devices without a reading (`api/services/securityPosture.ts:550-561`). "Affected" is below 80 on Score (`api/routes/security/scoreAnswers.ts:17`) and below 80, 85 or 90 on Recommendations (`api/routes/security/helpers.ts:1180-1187`). "Vuln. Mgmt" is open ports and system age on Trends (`securityPosture.ts:1515-1516`), and threats too on Recommendations (`helpers.ts:1242-1279`).
- **Fixed by:** `securityFactorReading.ts` as the one reader.
- **Files:** `api/services/securityPosture.ts`, `api/routes/security/helpers.ts`, `scoreAnswers.ts`, `comp/security/TrendsPage.tsx`, `RecommendationsPage.tsx`.

### F10. Waiting work is not a link, and "no access" looks like a fault
- **Page, rule:** /pam and /dns-security, rules 5, 15. **Size:** S, web only.
- **Seen and expected:** The overview says that requests are waiting, but the number opens nothing; a person without access reads that loading failed. They expect a link to the waiting requests, and a sentence about access.
- **Proof:** `comp/pam/PamOverviewTab.tsx:322-343`, although `comp/pam/requestsHash.ts:24` can read the filter. Access: `PamOverviewTab.tsx:160-166, 276`; `comp/dnsSecurity/DnsSecurityOverviewTab.tsx:67, 125-138` (with a Retry that cannot help). The event count of a DNS integration is plain too (`comp/dnsSecurity/DnsSecurityIntegrationsTab.tsx:420`), but it counts all time and the event list at most 90 days: say "in total" there instead of linking.
- **Fixed by:** `ReadRegion` (`comp/shared/states/ReadRegion.tsx:48`).
- **Files:** `comp/pam/PamOverviewTab.tsx`, `comp/pam/ui.tsx`, `comp/dnsSecurity/DnsSecurityOverviewTab.tsx`, `DnsSecurityIntegrationsTab.tsx`.

### F11. "Failing devices" and "With issues" open nothing
- **Page, rule:** /cis-hardening, /security/admin-audit, /security, rule 5. **Size:** M, web and API.
- **Seen and expected:** The two numbers that matter most cannot be opened, while the tiles beside them can; "+3 more" flagged devices on the overview opens the list of all devices. They expect exactly the counted devices.
- **Proof:** `comp/cisHardening/CisSummaryCards.tsx:69-71` against `:89, :106`, and no such filter in `useCisList.ts:41-42`. `comp/security/AdminAuditPage.tsx:225`; the API takes one kind of issue, not "any" (`api/routes/security/schemas.ts:337`, `compliance.ts:356-363`). `comp/security/SecurityDashboard.tsx:1430-1440`.
- **Fixed by:** the neighbouring tiles; a filter value "any issue" and one for "has failed checks".
- **Files:** CIS: `CisSummaryCards.tsx`, `useCisList.ts`, `api/routes/cisHardening.ts`. Admin: `AdminAuditPage.tsx`, `AdminAccountsDrawer.tsx`, `adminAccounts.tsx`, `api/routes/security/schemas.ts`, `compliance.ts`. Overview: `SecurityDashboard.tsx`.

### F12. Scan failures are counted, not named
- **Page, rule:** /security/scans, rules 5, 9. **Size:** M, web and API; the path check alone is S and web only.
- **Seen and expected:** A sweep says "3 failed" without saying which devices; a custom scan without a folder is accepted and later only says "Failed". They expect the devices, and a message before the scan starts.
- **Proof:** plain counts at `comp/security/sweeps/SweepsPanel.tsx:268, 292`; the scan list has no filter for a sweep (`api/routes/security/schemas.ts:201-210`). An empty path passes the page (`comp/security/SecurityScanManager.tsx:88-90, 313`), the schema (`schemas.ts:182-186`) and the service (`api/services/securityScanStart.ts:150`); the agent refuses it (`agent/internal/heartbeat/handlers_security.go:62-64`), and the list shows no reason (`comp/security/ScanOutcome.tsx:39-41`). The empty Sweeps tab says where to start one, without a link.
- **Fixed by:** a field error in the form; `comp/sensitiveData`'s scan drawer as the example for failures.
- **Files:** `SweepsPanel.tsx`, `SecurityScanManager.tsx`, `ScanOutcome.tsx`, `FleetScans.tsx`, `useFleetScans.ts`, `api/routes/security/schemas.ts`, `fleetScans.ts`, `scanListItem.ts`.

### F13. Compliance numbers and links miss their target
- **Page, rule:** /fleet and the device's Compliance tab (scenario "from a device to its policy"), rules 2, 5. **Size:** M, web and API; the link alone is S.
- **Seen and expected:** "Non-Compliant" on the fleet page reads like devices but counts check results, leaves out policies that apply to all organizations, and opens nothing. On a device, the link to the policy opens its first section (usually patching), not compliance.
- **Proof:** `comp/fleet/FleetOrchestrationPage.tsx:597-602`; `api/routes/policyManagement/helpers.ts:571, 618` against `configPolicyCompliance.ts:43-55, 118-131`. `comp/devices/DeviceComplianceTab.tsx:216` has no section in the link; `DeviceMonitoringTab.tsx:163` has. A policy for all organizations cannot be named on the device (`api/routes/policyManagement/compliance.ts:578-581`).
- **Fixed by:** `DeviceMonitoringTab.tsx` for the link; `configPolicyCompliance.ts` for the count.
- **Files:** `FleetOrchestrationPage.tsx`, `DeviceComplianceTab.tsx`, `comp/analytics/AnalyticsPage.tsx` (reads the same number), `api/routes/policyManagement/helpers.ts`, `compliance.ts`.

### F14. CIS fixes are requested together but approved one by one
- **Page, rule:** /cis-hardening, rule 9. **Size:** M; web for the approval, API for the name.
- **Seen and expected:** A fix for 40 devices makes 40 requests, and the approver opens each one without seeing who asked. They expect to select several and approve once, with the requester's name.
- **Proof:** request for many at `comp/cisHardening/CisCheckDevices.tsx:103-116`; approval of one at `CisRemediationsTab.tsx:151`, although the server takes 500 (`api/routes/cisHardening.ts:119-120`). The requester arrives only as an id and is not drawn (`CisRemediationsTab.tsx:30, 363-415, 428-471`; names are read for approvers only, `cisHardening.ts:1436-1442`).
- **Fixed by:** the row selection of `ObjectList`; `ConfirmDialog`.
- **Files:** `CisRemediationsTab.tsx`, `api/routes/cisHardening.ts`.

### F15. A customer without DNS filtering looks like a customer without threats
- **Page, rule:** /dns-security, rules 10, 15 (scenario S11). **Size:** S–M, web only.
- **Seen and expected:** For a customer with no DNS integration the overview shows zeros and "No blocked domains". They expect "No DNS filtering is connected for this customer" and a link to connect it.
- **Proof:** `comp/dnsSecurity/DnsSecurityOverviewTab.tsx:182-191, 204-207`. The coverage box exists only on the Integrations tab, and only with all organizations in view (`DnsCoverage.tsx:25-42`; `DnsSecurityIntegrationsTab.tsx:331`).
- **Fixed by:** `EmptyState`; example `comp/pam/PamOverviewTab.tsx:278-319`.
- **Files:** `DnsSecurityOverviewTab.tsx`, `DnsCoverage.tsx`, `DnsSecurityIntegrationsTab.tsx`.

### F16. A DNS policy cannot be renamed, switched off or deleted
- **Page, rule:** /dns-security, rule 3. **Size:** L, web and API.
- **Seen and expected:** Once created, only the domains of a DNS policy can be changed. They expect Edit, Disable and Delete in the row menu, as for PAM rules.
- **Proof:** the only routes are read, create and change domains (`api/routes/dnsSecurity.ts:1276, 1318, 1423`); the row has no such actions (`comp/dnsSecurity/DnsSecurityPoliciesTab.tsx:259-312`), unlike `comp/pam/PamRulesTab.tsx:462-498`.
- **Fixed by:** the row menu and question of `PamRulesTab.tsx`.
- **Files:** `DnsSecurityPoliciesTab.tsx`, `api/routes/dnsSecurity.ts`, and the DNS sync job and its pending removals, because a deleted policy must also be withdrawn at the provider.

### F17. A Sensitive Data section that starts nothing
- **Page, rule:** configuration policy → Sensitive Data, rules 4, 9. **Size:** S, web only.
- **Seen and expected:** A technician sets a schedule in a configuration policy, saves, and waits for scans that never start. They expect it to work, or to be told there.
- **Proof:** `comp/configurationPolicies/featureTabs/SensitiveDataTab.tsx:417-505` has no warning. Only the other page says it: "The sensitive data settings of a configuration policy start no scan." (`en/security.json:1850`, shown at `comp/sensitiveData/PoliciesTab.tsx:306-308`). The section is called "Data Discovery" (`en/policies.json:1662`), the page "Sensitive Data" (`en/common.json:51`).
- **Fixed by:** the same sentence and a link to /sensitive-data in the section.
- **Files:** `SensitiveDataTab.tsx`.

### F18. The PAM audit forgets its filters
- **Page, rule:** /pam Audit, rules 6, 12. **Size:** S, web only.
- **Seen and expected:** After a reload, or Back from a device, filters and page are gone. They expect the same list, and an address they can send to a colleague.
- **Proof:** plain state at `comp/pam/PamAuditTab.tsx:133-138`; the Requests tab keeps its filters in the address (`requestsHash.ts:45-54`).
- **Fixed by:** the same helper.
- **Files:** `PamAuditTab.tsx`, `requestsHash.ts`.

### F19. User risk loses its title and forgets a judgement
- **Page, rule:** /security/user-risk, rules 9, 13. **Size:** M; title S and web only, judgement also the API.
- **Seen and expected:** While the page loads or fails there is no title. After a technician marks a person's risk as right or wrong, nothing shows it the next time, so colleagues judge again.
- **Proof:** `comp/security/UserRiskPage.tsx:545-554, 587-607` against `ScoreDetailPage.tsx:72-82`. The answer has no field for the judgement (`api/routes/userRisk.ts:412`; `api/services/userRiskScoring.ts:1142-1168`; buttons at `UserRiskPage.tsx:478-482`). When the feature is off the page says "user-risk v0 producer" (`en/security.json:1118`).
- **Fixed by:** `PageHeader` outside the states, as in `ScoreDetailPage.tsx`.
- **Files:** `UserRiskPage.tsx`, `api/routes/userRisk.ts`, `api/services/userRiskScoring.ts`.

### F20. Dismissing one finding needs a reason, dismissing fifty does not
- **Page, rule:** fleet findings, rule 9. **Size:** S, web only if the reason stays a matter of the page.
- **Seen and expected:** One finding: "Why are you dismissing this? (required)". Many at once: "Note (optional)". They expect one rule, and the stricter one for the larger action.
- **Proof:** `en/common.json:2521` with `comp/fleet/FindingDrawer.tsx:376, 400`; `en/common.json:3682` with `comp/fleet/DismissFindingsDialog.tsx:36`.
- **Fixed by:** one shared field.
- **Files:** `DismissFindingsDialog.tsx`.

### F21. AI budgets: cents here, dollars there
- **Page, rule:** settings, AI agents and organization AI budget, rule 4. **Size:** S, web only.
- **Seen and expected:** One form asks for "Daily budget (cents)", another for "Daily Budget ($)"; whoever types 50 in the first has set 50 cents. They expect dollars everywhere.
- **Proof:** `en/settings.json:3302` with `comp/settings/aiAgents/steps/SafetyStep.tsx:228`; `en/settings.json:2945` with `comp/settings/OrgAiBudgetSettings.tsx:504`.
- **Fixed by:** the field of `OrgAiBudgetSettings.tsx`; keep sending cents to the server.
- **Files:** `SafetyStep.tsx`, settings texts.

### F22. Sentences that send people to buttons and places that do not exist
- **Page, rule:** whole application, rules 4, 9. **Size:** S, web only.
- **Seen and expected:** A help sentence names a button or menu that the person cannot find. They expect the exact words that are on the screen.
- **Proof:**
  - "Auto-fill from web" and "Polish with AI" (`en/billing.json:2731`): the button is "Look up product" (`en/common.json:1105`), the other is a "tidy" action.
  - "Open backup profiles to test the connection" (`en/backup.json:2227`; `comp/backup/BackupOverviewContent.tsx:665-671`): the test is in the Backup section of a configuration policy.
  - "income account" (`en/integrations.json:1468`): the field is "Default revenue account" (`:1430`).
  - "Contracts → Agreement templates" (`en/billing.json:1377`): not the path in the menu (`comp/layout/Sidebar.tsx:423`).
  - "Approvals page" (`en/scripts.json:673`, `ai.json:86`, `alerts.json:473`, `settings.json:3651, 3710, 4188, 3126`): the page is "Action approvals".
  - Internal notes on the screen: "(Plan-4 decision 1)", "(spec §11)", "(spec §6)" (`en/ai.json:321, 390, 394`).
  - Weaker, only the wording differs: "Switch it on" for "Activate" (`en/policies.json:2830, 2309`); "the Run Script dialog", titled "Execute Script" (`en/scripts.json:1434, 786`).
- **Fixed by:** texts only.
- **Files:** the named text files in all eight languages.

### F23. Broken or nameless sentences at risky moments
- **Page, rule:** whole application, rule 9. **Size:** S, web only.
- **Seen and expected:** A question before a delete does not say what will be deleted, or is not a sentence. They expect "Delete rule set 'Ransomware notes'?".
- **Proof:**
  - Without the name: detection rule and rule set (`en/security.json:3323, 3325`; `comp/security/detectionRules/RuleSetEditor.tsx:521-523`), quote and draft invoice (`en/billing.json:1471, 2206`), open ticket (`en/tickets.json:904`; the ticket list does it right at `:607`), stopping an AI agent run (`en/settings.json:142`), disabling a mailbox from a list (`comp/settings/ImapMailboxCard.tsx:197-200`).
  - Broken: "Kill Confirm" as the sentence under the title "Kill process" (`en/remote.json:366`; the process itself is shown below it); "Last24 Hours", "Last7 Days", "Last30 Days" (`en/remote.json:206-208`); "Bulk deleted failed. Retry." (`en/billing.json:386, 1858, 2520`).
  - Singular and plural, run through the translator: "1 devices audited", "1 devices tracked", "1 threats" (`en/security.json:706, 709, 312`). By reading: "3 consecutive failure" (`en/common.json:1161-1162`, the old `_plural` form is ignored). About 60 more sentences use "(s)", and roughly 140 with a count have no singular form; some of those can never be 1.
- **Fixed by:** `ConfirmDialog` with the name in the title; `_one` and `_other` keys; the tests `web/lib/i18n/*Plurals.test.ts` as examples.
- **Files:** the named text files; `RuleSetEditor.tsx`, `QuoteActions.tsx`, `InvoiceActions.tsx`, `QuotesPage.tsx`, `InvoicesPage.tsx`, `ContractsList.tsx`, `TicketWorkbench.tsx`, `StopRunControl.tsx`, `ImapMailboxCard.tsx`, `ProcessManager.tsx`, `EventViewer.tsx`, `MonitorDetailModal.tsx`. The two device counts also need a number instead of a formatted text in `SecurityDashboard.tsx:1111, 1193` (package A).

### F24. One thing with two names
- **Page, rule:** whole application, rule 4 and section 2 "Names". **Size:** M, web only.
- **Seen and expected:** The same thing has another name on the next screen. They expect one name, and a row for it in the table of names.
- **Proof** (numbers are lines in `en/`):

| Thing | Names found | Proposed |
|---|---|---|
| Restart a device | reboot (`devices` 991, `patches` 149), restart (`devices` 444, `patches` 266) | restart |
| A device that is gone | Removed (`devices` 2095), decommissioned (`devices` 5477, `policies` 3213) | Removed |
| Elevation page | menu "PAM" (`common` 49), page "Privileged Access" (`security` 1314) | Privileged Access |
| /audit | Audit Trail, Activity Log, audit log (`common` 70, 917, 382) | Audit log |
| For all customers of the MSP | All orgs, Partner-wide, All my organizations, All organizations (`security` 2511, 1897; `scripts` 288, 1004, 1358; `flows` 927) | All organizations |
| The customer | Organization, Client, Customer, Company (`settings` 9525, 9526, 9570; `ai` 57-58, 284, 1226; `billing` 1155, 1452) | Organization; "customer" only on documents |
| Automation | job (`scripts` 168, 208, 218) | automation |
| Saying no to a request | Reject (CIS, `security` 2657), Deny (PAM, `security` 1408) | Deny |
| Starting a sensitive data scan | New Scan, Create Scan (`security` 1953, 1756) | New scan |
| A backup copy | Restore Points, Snapshots, recovery point (`backup` 482, 1253, 1052) | Restore point |

- "The system" as the speaker was found once: `flows.flowEditor.validation.eventUnknown`.
- **Files:** the named text files in all eight languages, the names table in `docs/agents/ui-coherence.md`, and `navigationNames.test.ts`, which fixes some names.

### F25. Translations: the menu says one word, the page another
- **Page, rule:** whole application, rule 4. **Size:** S–M, web only.
- **Seen and expected:** A technician who works in Turkish, French or German finds another word on the page than in the menu. They expect the same word.
- **Proof** (30 groups of keys per language; consistent / not: de 24/6, es 25/5, fr-CA 23/7, fr-FR 23/7, it 27/3, pt-BR 22/8, tr 21/9):

| Language | Example |
|---|---|
| tr-TR | Organizasyonlar (`common` 74) / Kuruluşlar (`organizations` 718); a dismissed finding is "Görevden alındı", removed from office (`security` 568, `discovery` 731) |
| pt-BR | Sites (`common` 62) / Local (`devices` 2075); the word list of the project says "local" |
| fr-FR, fr-CA | Groupes d'appareils (`common` 61) / de dispositifs (`devices` 1596) |
| de-DE | Warnungen (`common` 19) / Alarm (`alerts` 480, 505); Erkenntnisse / Befunde (`common` 128, 2450, 2490); Sicherheitswert (`pages` 132) / Sicherheitsbewertung (`security` 687) |
| es-419 | firewall (`pages` 128) / cortafuegos (`security` 495) |
| it-IT | Siti (`common` 62) / sede (`common` 3705); the word list says "sito" |

- **Fixed by:** rows for Alert, Device, Organization, Finding, Scan, Dismiss and Firewall in `TERMINOLOGY.md`, which has none.
- **Files:** texts of the seven languages, `TERMINOLOGY.md`.

## 3. Proposed packages

No two packages change the same code file.

**One exception you have to plan for: the text files.** Almost every page package needs a few new sentences, and the security pages share `security.json`. So J alone changes existing texts and runs first. After it, A to I only add new keys inside their own block.

| Package | Findings | Code files it owns | Size |
|---|---|---|---|
| A. Overview and score | F6 (score), F7, F8, F9, F11 (the "+3 more" link) | `SecurityDashboard`, `SecurityPostureCard`, `ScoreDetailPage`, `TrendsPage`, `RecommendationsPage`; API `securityPosture`, `security/helpers`, `scoreAnswers` | L |
| B. Admin audit and scans | F5 and F11 (admin part), F12 | `AdminAuditPage`, `AdminAccountsDrawer`, `adminAccounts`, `SweepsPanel`, `SecurityScanManager`, `ScanOutcome`, `FleetScans`, `useFleetScans`; API `security/schemas`, `security/compliance`, `fleetScans`, `scanListItem` | M |
| C. Sensitive data | F1, F3, F6 (its part), F17 | `comp/sensitiveData/*`, `SensitiveDataTab`; API `sensitiveData`, `agents/helpers` | L |
| D. PAM | F2, F5 and F10 (PAM parts), F18 | `comp/pam/*`; API `pam` | M |
| E. DNS | F10 (DNS part), F15, F16 | `comp/dnsSecurity/*`; API `dnsSecurity`, DNS sync job | L |
| F. CIS | F5, F6 and F11 (CIS parts), F14 | `comp/cisHardening/*`; API `cisHardening` | M |
| G. Incidents | F4 | `IncidentsPage`; API `incidents*` | M |
| H. Compliance numbers | F13 | `FleetOrchestrationPage`, `DeviceComplianceTab`, `AnalyticsPage`; API `policyManagement/*` | M |
| I. User risk | F19 | `UserRiskPage`; API `userRisk`, `userRiskScoring` | M |
| J. Words, first | F20–F25 | all existing texts in eight languages, `ui-coherence.md`, `TERMINOLOGY.md`, and the components named in F20–F23 except `SecurityDashboard` | L |

- **Order:** J, then B before A (the "+3 more" link needs B's new filter), the rest side by side.
- **If time is short before 1.0:** F2, F1, F3, F4, F5, and F21 to F23.

## 4. Not proven

- The rule table on /security/detection-rules may be cut off at 390 px (`RuleSetRules.tsx:49, 69`); this needs a browser.
- A sensitive finding may stay open after its file is gone.
- Old-style policies may still count in the compliance totals (`api/jobs/policyEvaluationWorker.ts:124-125`).
- From a user-risk record, the audit link for a person in another organization may open an empty list (`UserRiskPage.tsx:855`).
- The notice about a new elevation opens the plain request list, not the request (`pamElevationNotify.ts:117, 304`); whether the request is then easy to find was not tried.
- An incident shows an assignee, but no way to assign one was found; the dialogs were not all opened.
- A queued or failed removal (F3) may be visible in the device's command history.
- The message "workstation helper is out of date" may name the wrong cause (`callerVerificationTech.json:55`).

## 5. Decisions for the owner

| Question | Recommendation |
|---|---|
| Which words and limits for a score? | Good from 80, Needs work from 60, At risk below; the same for the parts |
| How long does an accepted sensitive finding hold? | Until the file changes, and it can be reopened |
| What does /incidents show first? | Open ones only, with a visible status filter |
| Does deleting a DNS policy remove its domains at the provider? | Yes, and the question says so with the number of domains |
| Sensitive Data section in configuration policies: make it work or remove it? | For 1.0 say there that it starts no scan; decide afterwards |
| If averaging changes (F9), old trend points stay as they were | Keep them, and mark the day of the change in the chart |
| Is a reason needed to dismiss findings? | Yes, for one and for many |
| The names in F24 | The "Proposed" column |

## 6. What was not looked at

- **By instruction:** the threat list and its detail window, /security/edr, /security/incidents, and the topics listed as known.
- **No browser:** width, contrast, focus and keyboard were judged from the code only.
- **Not opened:** the rule editor and rule set details of detection rules and their API; the PAM write routes, audit export and answer window; the DNS retention window; the incident report, text and isolation windows; the recovery keys panel; the background jobs of CIS and sensitive data.
- **Opened only in part:** the sweep dialog, indicator import, rule test, new rule set form, PAM rule window, DNS integration window, `ComplianceDashboard.tsx`, and the list on /configuration-policies.
- **Words:** the English texts were read completely. The seven translations were read by sample only.

## Private notes

- One private note for the orchestrator: `Sidebar.tsx`
- One private note for the orchestrator: `policies.json`
