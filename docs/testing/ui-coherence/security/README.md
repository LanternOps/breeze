# Security

Marked in code at: `059e574d530953e5bf9fa5b23495d54d43cb270a`, 2026-12-22. Checklist issue: not opened yet.

How to mark: [index](../README.md). Page file: [template](../TEMPLATE.md).

| Page | Component | Type | Marks in code | In the app | Open findings |
|---|---|---|---|---|---|
| [`/dns-security`](dns-security.md)<br>`pages/dns-security.astro` | `DnsSecurityPage` | Overview | done | not run | 15 |
| [`/incidents/[id]`](incidents-id.md)<br>`pages/incidents/[id].astro` | `IncidentDetailPage` | Record | done | not run | 9 |
| [`/incidents`](incidents.md)<br>`pages/incidents/index.astro` | `IncidentsPage` | List | done | not run | 9 |
| [`/pam`](pam.md)<br>`pages/pam.astro` | `PamPage` | Overview | done | not run | 13 |
| [`/peripherals`](peripherals.md)<br>`pages/peripherals/index.astro` | `PeripheralPage` | List | done | not run | 11 |
| [`/security/admin-audit`](security-admin-audit.md)<br>`pages/security/admin-audit.astro` | `AdminAuditPage` | List | done | not run | 10 |
| [`/security/antivirus`](security-antivirus.md)<br>`pages/security/antivirus.astro` | `AntivirusPage` | List | done | not run | 4 |
| [`/security/detection-rules`](security-detection-rules.md)<br>`pages/security/detection-rules.astro` | `DetectionRulesPage` | List | done | not run | 7 |
| [`/security/edr`](security-edr.md)<br>`pages/security/edr.astro` | `EdrPage` | List | done | not run | 12 |
| [`/security/encryption`](security-encryption.md)<br>`pages/security/encryption.astro` | `EncryptionPage` | List | done | not run | 9 |
| [`/security/firewall`](security-firewall.md)<br>`pages/security/firewall.astro` | `FirewallPage` | List | done | not run | 2 |
| [`/security`](security.md)<br>`pages/security/index.astro` | `SecurityDashboard` | Overview | done | not run | 11 |
| [`/security/password-policy`](security-password-policy.md)<br>`pages/security/password-policy.astro` | `PasswordPolicyPage` | List | done | not run | 7 |
| [`/security/recommendations`](security-recommendations.md)<br>`pages/security/recommendations.astro` | `RecommendationsPage` | List | done | not run | 11 |
| [`/security/scans`](security-scans.md)<br>`pages/security/scans.astro` | `SecurityScansPage` | List | done | not run | 17 |
| [`/security/score`](security-score.md)<br>`pages/security/score.astro` | `ScoreDetailPage` | Overview | done | not run | 6 |
| [`/security/trends`](security-trends.md)<br>`pages/security/trends.astro` | `TrendsPage` | Overview | done | not run | 4 |
| [`/security/user-risk`](security-user-risk.md)<br>`pages/security/user-risk.astro` | `UserRiskPage` | List | done | not run | 8 |
| [`/security/vulnerabilities`](security-vulnerabilities.md)<br>`pages/security/vulnerabilities.astro` | `VulnerabilitiesPage` | List | done | not run | 13 |
| [`/sensitive-data`](sensitive-data.md)<br>`pages/sensitive-data/index.astro` | `SensitiveDataPage` | Overview | done | not run | 15 |
| [`/vulnerabilities`](vulnerabilities.md)<br>`pages/vulnerabilities.astro` | `VulnerabilityLandingPage` | List | done | not run | 12 |

The number counts the findings in the page file. The shared faults below come on top.

## Notes for the reviewer

- Three pages list threats: the Threats page, the Threats tab of IOC Scans and the EDR lists. The first two read the same request, so one of them can go; the EDR lists have other sources and other actions. Marked under rules 1 and 7 on each page.
- The notice that links to `/security/incidents` (`apps/api/src/jobs/callerVerificationPublisher.ts:126`, `:176`) lands on a page that does not exist: [`/incidents`](incidents.md).
- `/security/antivirus`, `/security/encryption`, `/security/firewall` and `/security/password-policy` use the shared device list. The list is marked on `/devices`; here only what each page adds.
- Changing the organization in the header loads the page anew, so no finding is about a list that stays old after that.

## Types

Read from each component at `345ef930c0`. These differ from the types the plan inferred:

- `/dns-security`: Overview, not List. Reason: opens on its overview tab; the other tabs are lists.
- `/pam`: Overview, not List. Reason: opens on its overview tab; the other tabs are lists.
- `/sensitive-data`: Overview, not List. Reason: opens on its dashboard tab; the other tabs are lists.

## Shared faults

A fault that repeats on many pages, described once. Each page file names the ones it has. All verified in code.

### SF1. The page header is made by hand, not with `PageHeader`; eleven pages also have a breadcrumb that is English in every language, and most of those a second link back to Security.
- Rule: 13. Pages: 20.
- Cost: C. Size: S.
- Fix: `PageHeader` and translated breadcrumbs; one way back. Filed: . Fixed: .
- Belongs to: this area.
- The posture pages share `components/security/SecurityPageHeader.tsx:20-27`, whose title is a second-level heading below its own link back.

| Page | Evidence |
|---|---|
| [`/dns-security`](dns-security.md) | `components/dnsSecurity/DnsSecurityPage.tsx:30-37` |
| [`/incidents`](incidents.md) | `components/incidents/IncidentsPage.tsx:172-181` |
| [`/pam`](pam.md) | `components/pam/PamPage.tsx:86-117` |
| [`/peripherals`](peripherals.md) | `components/peripherals/PeripheralPage.tsx:39-44` |
| [`/security/admin-audit`](security-admin-audit.md) | `pages/security/admin-audit.astro:8` (breadcrumb); shared header |
| [`/security/antivirus`](security-antivirus.md) | `pages/security/antivirus.astro:8` (breadcrumb); shared header |
| [`/security/detection-rules`](security-detection-rules.md) | `pages/security/detection-rules.astro:8` (breadcrumb); shared header |
| [`/security/edr`](security-edr.md) | `pages/security/edr.astro:8` (breadcrumb); `components/security/EdrPage.tsx:86-100` |
| [`/security/encryption`](security-encryption.md) | `pages/security/encryption.astro:8` (breadcrumb); shared header |
| [`/security/firewall`](security-firewall.md) | `pages/security/firewall.astro:8` (breadcrumb); shared header |
| [`/security`](security.md) | `components/security/SecurityDashboard.tsx:654-694` |
| [`/security/password-policy`](security-password-policy.md) | `pages/security/password-policy.astro:8` (breadcrumb); shared header |
| [`/security/recommendations`](security-recommendations.md) | `pages/security/recommendations.astro:8` (breadcrumb); shared header |
| [`/security/scans`](security-scans.md) | `pages/security/scans.astro:8` (breadcrumb); shared header |
| [`/security/score`](security-score.md) | `pages/security/score.astro:8` (breadcrumb); shared header |
| [`/security/trends`](security-trends.md) | `pages/security/trends.astro:8` (breadcrumb); shared header |
| [`/security/user-risk`](security-user-risk.md) | `components/security/UserRiskPage.tsx:397-423`; no breadcrumb |
| [`/security/vulnerabilities`](security-vulnerabilities.md) | shared header; its breadcrumb is translated |
| [`/sensitive-data`](sensitive-data.md) | `components/sensitiveData/SensitiveDataPage.tsx:60-65` |
| [`/vulnerabilities`](vulnerabilities.md) | `components/vulnerabilities/VulnerabilityLandingPage.tsx:11-16` |

### SF2. A failed read shows an error with no Retry of its own (some pages have a Refresh elsewhere), and on most of these pages the text for an empty list stands below it, as if there were nothing.
- Rule: 15. Pages: 13.
- Cost: B. Size: S.
- Fix: `ErrorState` with Retry, in place of the list and not above it. Filed: . Fixed: #15224.
- Belongs to: S1.

| Page | Evidence |
|---|---|
| [`/dns-security`](dns-security.md) | `components/dnsSecurity/DnsSecurityEventsTab.tsx:203-227`, `components/dnsSecurity/DnsSecurityPoliciesTab.tsx:144-163`, `components/dnsSecurity/DnsSecurityIntegrationsTab.tsx:278-296` |
| [`/incidents`](incidents.md) | only when a later page or filter fails: `components/incidents/IncidentsPage.tsx:183-187` |
| [`/pam`](pam.md) | `components/pam/PamRequestsTab.tsx:248-265`, `components/pam/PamRulesTab.tsx:327`, `components/pam/PamAuditTab.tsx:337`, `components/pam/PamSignerGroupsTab.tsx:151` |
| [`/peripherals`](peripherals.md) | `components/peripherals/PeripheralPoliciesList.tsx:176-191`; `components/peripherals/PeripheralActivityLog.tsx:196-210` |
| [`/security/admin-audit`](security-admin-audit.md) | `components/security/AdminAuditPage.tsx:232-236`, then "No devices found" at `:300-307` |
| [`/security/edr`](security-edr.md) | `components/security/S1ThreatList.tsx:239-246`; `components/security/HuntressIncidentList.tsx:189-196`, then "no incidents found" at `:330`; `components/security/OtherEdrDetectionList.tsx:353-357` |
| [`/security/encryption`](security-encryption.md) | tiles: `components/security/EncryptionPage.tsx:343-351` |
| [`/security/firewall`](security-firewall.md) | tiles: `components/security/FirewallPage.tsx:209-217` |
| [`/security/password-policy`](security-password-policy.md) | tiles: `components/security/PasswordPolicyPage.tsx:279-287` |
| [`/security/recommendations`](security-recommendations.md) | `components/security/RecommendationsPage.tsx:260-264`, then "no recommendations match" at `:336-339` |
| [`/security/scans`](security-scans.md) | Scans: `components/security/SecurityScanManager.tsx:389-393`; Threats: `components/security/ThreatList.tsx:269-273`, then "No threats found" at `:446-454` |
| [`/security/vulnerabilities`](security-vulnerabilities.md) | `components/security/VulnerabilitiesPage.tsx:283-287`, then "No threats found" at `:451-460` |
| [`/sensitive-data`](sensitive-data.md) | `components/sensitiveData/DashboardTab.tsx:181-187`; `components/sensitiveData/FindingsTab.tsx:220-222` with `:256-262`; `components/sensitiveData/ScansTab.tsx:110-142`; `components/sensitiveData/PoliciesTab.tsx:305-307` with `:494` |

### SF3. States, severities and similar values are shown as the code the server sends or as a fixed English label, in English in every language.
- Rule: 4. Pages: 14.
- Cost: C. Size: S.
- Fix: the translated labels that the third EDR tab and the CVE drawers already use. Filed: . Fixed: .
- Belongs to: this area.

| Page | Evidence |
|---|---|
| [`/incidents/[id]`](incidents-id.md) | `components/incidents/IncidentDetailPage.tsx:214`, `:344`, `:354`, `:396`, `:402` |
| [`/incidents`](incidents.md) | `components/incidents/IncidentsPage.tsx:270` |
| [`/pam`](pam.md) | `components/pam/types.ts:298-327` |
| [`/security/admin-audit`](security-admin-audit.md) | system: `components/security/AdminAuditPage.tsx:329-331` |
| [`/security/edr`](security-edr.md) | `components/security/S1ThreatList.tsx:146`, `:156`, `:199`; `components/security/HuntressIncidentList.tsx:128`, `:138` |
| [`/security`](security.md) | issue: `components/security/SecurityDashboard.tsx:1342-1346`; priority: `:1435`; provider lines: `components/security/EdrSummaryPanel.tsx:181`, `:189`, `:211` |
| [`/security/password-policy`](security-password-policy.md) | rule names: `apps/api/src/services/deviceListQuery/projections/securityStatusValues.ts:281-287` |
| [`/security/recommendations`](security-recommendations.md) | `components/security/RecommendationsPage.tsx:358`, `:366`, `:381-390` |
| [`/security/scans`](security-scans.md) | `components/security/SecurityScanManager.tsx:461`, `:611`, `:671`; `components/security/ThreatDetail.tsx:167`, `:450` |
| [`/security/score`](security-score.md) | `components/security/ScoreDetailPage.tsx:241` and `:270` |
| [`/security/trends`](security-trends.md) | `components/security/TrendsPage.tsx:239` |
| [`/security/user-risk`](security-user-risk.md) | `components/security/UserRiskPage.tsx:513`, `:628`, `:632` |
| [`/security/vulnerabilities`](security-vulnerabilities.md) | `components/security/VulnerabilitiesPage.tsx:201`, `:211`, `:479` |
| [`/sensitive-data`](sensitive-data.md) | `components/sensitiveData/RemediationModal.tsx:146`, `:193`; `components/sensitiveData/CreateScanModal.tsx:198` |

### SF4. The page is in no menu, and the search does not offer it by name; the only way in is a card on `/security` or on the dashboard.
- Rule: 11. Pages: 9.
- Cost: B. Size: S.
- Fix: one entry per page in the navigation and in `lib/paletteIndex.ts`. Filed: . Fixed: .
- Belongs to: this area.
- All are on the list of pages without a menu entry (`lib/__tests__/baselines/no-orphan-pages.txt`). The menu is `components/layout/Sidebar.tsx:435-446`; the search words are `lib/paletteIndex.ts:56-64`.

| Page | Evidence |
|---|---|
| [`/security/admin-audit`](security-admin-audit.md) | card: `components/security/SecurityDashboard.tsx:1354`, `:1384` |
| [`/security/antivirus`](security-antivirus.md) | card: `components/security/SecurityDashboard.tsx:1061` |
| [`/security/encryption`](security-encryption.md) | card: `components/security/SecurityDashboard.tsx:1230` |
| [`/security/firewall`](security-firewall.md) | card: `components/security/SecurityDashboard.tsx:1143` |
| [`/security/password-policy`](security-password-policy.md) | card: `components/security/SecurityDashboard.tsx:1284` |
| [`/security/recommendations`](security-recommendations.md) | card: `components/security/SecurityDashboard.tsx:1453` |
| [`/security/score`](security-score.md) | card: `components/security/SecurityDashboard.tsx:852`; dashboard: `components/dashboard/dashboardLinks.ts:212` |
| [`/security/trends`](security-trends.md) | card: `components/security/SecurityDashboard.tsx:917`; dashboard: `components/dashboard/dashboardLinks.ts:219` |
| [`/security/vulnerabilities`](security-vulnerabilities.md) | dashboard only: `components/dashboard/dashboardLinks.ts:231`; `/security` has no link to it |

### SF5. Filters, search, page or tab are not in the address, so a reload, Back or a shared link loses them.
- Rule: 12. Pages: 12.
- Cost: B. Size: M.
- Fix: `useHashState`, with the filter bar's keys where the page gets one. Filed: . Fixed: .
- Belongs to: F4g for `/security/vulnerabilities` and the Threats tab of `/security/scans`; this area for the rest.

| Page | Evidence |
|---|---|
| [`/dns-security`](dns-security.md) | `components/dnsSecurity/DnsSecurityEventsTab.tsx:68`, `:81` |
| [`/incidents`](incidents.md) | `components/incidents/IncidentsPage.tsx:96`, `:98` |
| [`/pam`](pam.md) | `components/pam/PamRequestsTab.tsx:136-138` |
| [`/peripherals`](peripherals.md) | also the tab: `components/peripherals/PeripheralPage.tsx:22`, `:52` |
| [`/security/admin-audit`](security-admin-audit.md) | `components/security/AdminAuditPage.tsx:80-84`, `:104-107` |
| [`/security/edr`](security-edr.md) | `components/security/S1ThreatList.tsx:67-72`, `components/security/HuntressIncidentList.tsx:52-57`, `components/security/OtherEdrDetectionList.tsx:149-152` |
| [`/security/recommendations`](security-recommendations.md) | `components/security/RecommendationsPage.tsx:89-92` |
| [`/security/scans`](security-scans.md) | filters of the Threats tab: `components/security/ThreatList.tsx:298-336` |
| [`/security/trends`](security-trends.md) | period and lines: `components/security/TrendsPage.tsx:59-62` |
| [`/security/user-risk`](security-user-risk.md) | chosen person: `components/security/UserRiskPage.tsx:136` |
| [`/security/vulnerabilities`](security-vulnerabilities.md) | status, category, search and page: `components/security/VulnerabilitiesPage.tsx:314-318`, `:338`, `:357` |
| [`/sensitive-data`](sensitive-data.md) | `components/sensitiveData/FindingsTab.tsx:51-54` |

### SF6. The number on a tile or a card is plain text and does not open the set it counts.
- Rule: 5. Pages: 12.
- Cost: B. Size: S.
- Fix: `SecurityStatCard` can already be pressed (`components/security/SecurityStatCard.tsx`); `/vulnerabilities` shows how (`components/vulnerabilities/VulnerabilityFleetPage.tsx:158-163`). Filed: . Fixed: .
- Belongs to: this area.

| Page | Evidence |
|---|---|
| [`/dns-security`](dns-security.md) | `components/dnsSecurity/DnsSecurityOverviewTab.tsx:102-131` |
| [`/pam`](pam.md) | `components/pam/PamOverviewTab.tsx:163-199` |
| [`/security/admin-audit`](security-admin-audit.md) | `components/security/AdminAuditPage.tsx:192-230` |
| [`/security/antivirus`](security-antivirus.md) | `components/security/AntivirusPage.tsx:117-157`; providers `:178-188` |
| [`/security/encryption`](security-encryption.md) | `components/security/EncryptionPage.tsx:298-341` |
| [`/security/firewall`](security-firewall.md) | `components/security/FirewallPage.tsx:160-200` |
| [`/security`](security.md) | encryption `components/security/SecurityDashboard.tsx:1158-1217`, password `:1245-1262`, admins `:1301-1303` |
| [`/security/password-policy`](security-password-policy.md) | `components/security/PasswordPolicyPage.tsx:229-263` |
| [`/security/recommendations`](security-recommendations.md) | `components/security/RecommendationsPage.tsx:234-258` |
| [`/security/score`](security-score.md) | `components/security/ScoreDetailPage.tsx:273-283` |
| [`/security/vulnerabilities`](security-vulnerabilities.md) | `components/security/VulnerabilitiesPage.tsx:257-281` |
| [`/sensitive-data`](sensitive-data.md) | `components/sensitiveData/DashboardTab.tsx:193-203` |

### SF7. With all organizations in view, a row does not say whose it is.
- Rule: 10. Pages: 10.
- Cost: B. Size: S.
- Fix: an Organization column when all are in view, with `useOrgScope`. Filed: . Fixed: .
- Belongs to: this area.
- The evidence is the head of each table.

| Page | Evidence |
|---|---|
| [`/dns-security`](dns-security.md) | `components/dnsSecurity/DnsSecurityEventsTab.tsx:231-239` |
| [`/incidents`](incidents.md) | `components/incidents/IncidentsPage.tsx:219-227` |
| [`/pam`](pam.md) | `components/pam/PamRequestsTab.tsx:284-294`, `components/pam/PamRulesTab.tsx:342-352`, `components/pam/PamAuditTab.tsx:352-361`, `components/pam/PamSignerGroupsTab.tsx:169-175` |
| [`/peripherals`](peripherals.md) | `components/peripherals/PeripheralPoliciesList.tsx:195-212`, `components/peripherals/PeripheralActivityLog.tsx:214-243` |
| [`/security/admin-audit`](security-admin-audit.md) | `components/security/AdminAuditPage.tsx:284-298` |
| [`/security/edr`](security-edr.md) | `components/security/S1ThreatList.tsx:344-365`, `components/security/HuntressIncidentList.tsx:284-308`, `components/security/OtherEdrDetectionList.tsx:365-375` |
| [`/security/scans`](security-scans.md) | `components/security/ThreatList.tsx:407-432`; the organization of a sweep is plain text (`components/security/sweeps/SweepsPanel.tsx:215-223`) |
| [`/security/user-risk`](security-user-risk.md) | `components/security/UserRiskPage.tsx:461-471` |
| [`/security/vulnerabilities`](security-vulnerabilities.md) | `components/security/VulnerabilitiesPage.tsx:416-449` |
| [`/sensitive-data`](sensitive-data.md) | `components/sensitiveData/FindingsTab.tsx:227-247`, `components/sensitiveData/ScansTab.tsx:116-125` |

### SF8. The strip of tabs is made by hand.
- Rule: 13. Pages: 8.
- Cost: C. Size: S.
- Fix: `OverflowTabs`, as `/dns-security` does. Filed: . Fixed: .
- Belongs to: this area; C1 for `/incidents/[id]`.

| Page | Evidence |
|---|---|
| [`/incidents/[id]`](incidents-id.md) | `components/incidents/IncidentDetailPage.tsx:246-266` |
| [`/pam`](pam.md) | `components/pam/PamPage.tsx:119-160` |
| [`/peripherals`](peripherals.md) | `components/peripherals/PeripheralPage.tsx:46-64` |
| [`/security/detection-rules`](security-detection-rules.md) | `components/security/detectionRules/RuleSetEditor.tsx:405-421` |
| [`/security/edr`](security-edr.md) | `components/security/EdrPage.tsx:101-137` |
| [`/security/scans`](security-scans.md) | `components/security/SecurityScansPage.tsx:60-85` |
| [`/sensitive-data`](sensitive-data.md) | `components/sensitiveData/SensitiveDataPage.tsx:67-84` |
| [`/vulnerabilities`](vulnerabilities.md) | `components/vulnerabilities/VulnerabilityFleetPage.tsx:238-260` |

## Findings by order of work

Cost A and size S first, then A and M, then B and S, then the rest. The finding number is the one in the page file. The shared faults stand first within their group.

| Order | Page | Rule | Finding | Cost | Size | Filed |
|---|---|---|---|---|---|---|
| 1 | [`/dns-security`](dns-security.md) F1 | 15 | When only one of the two reads fails, the Overview shows no error: the tiles read 0, or it says that no domain was blocked. | A | S | |
| 2 | [`/dns-security`](dns-security.md) F2 | 15 | A policy that did not reach the provider looks like one that did. | A | S | |
| 3 | [`/incidents/[id]`](incidents-id.md) F1 | 2 | The record does not list the affected devices; at most it shows those that were isolated. | A | S | |
| 4 | [`/incidents`](incidents.md) F1 | 11 | A notice about caller verification links to a page that does not exist. | A | S | |
| 5 | [`/incidents`](incidents.md) F2 | 2 | The list does not show which device a finding is about, though the data has it. | A | S | |
| 6 | [`/pam`](pam.md) F1 | 15 | The Rules tab shows "Require approval" as the default when the setting was not read, which is always so with all organizations in view when there is more than one. | A | S | |
| 7 | [`/pam`](pam.md) F2 | 15 | The "To" date of the audit leaves out that whole day. | A | S | |
| 8 | [`/pam`](pam.md) F3 | 15 | The exported audit file stops at 1,000 rows and does not say so. | A | S | |
| 9 | [`/pam`](pam.md) F4 | 15 | "Recent decisions" counts only among the last ten requests, and "No decided requests yet." appears when those ten are all pending. | A | S | |
| 10 | [`/pam`](pam.md) F5 | 15 | When the Overview cannot be read, it shows an error and, below it, zeros and "No active elevations". | A | S | |
| 11 | [`/security/admin-audit`](security-admin-audit.md) F1 | 2 | The device name is plain text; to act on what the audit found, the technician searches for the device again. | A | S | |
| 12 | [`/security/edr`](security-edr.md) F1 | 15 | In every language but English, a list can open on a filter that nothing matches and look empty: its first value is the translated word for "all". | A | S | |
| 13 | [`/security/edr`](security-edr.md) F2 | 9 | Kill, Quarantine and Rollback start at once, without a confirmation. | A | S | |
| 14 | [`/security`](security.md) F1 | 15 | The admin card says "N devices flagged" and shows the number of all devices. | A | S | |
| 15 | [`/security`](security.md) F2 | 15 | "No weak admin accounts detected." also appears when no device has sent its admins. | A | S | |
| 16 | [`/security`](security.md) F3 | 15 | When one endpoint protection provider cannot be read while the other one is shown, its card is missing and nothing says so. | A | S | |
| 17 | [`/security/recommendations`](security-recommendations.md) F1 | 15 | When no device has been measured, the page looks as if nothing needs fixing. | A | S | |
| 18 | [`/security/scans`](security-scans.md) F1 | 15 | The Threats tab says "N threats match your filters" and counts the rows it loaded, at most 100. | A | S | |
| 19 | [`/security/scans`](security-scans.md) F2 | 15 | A threat can say "No related threats." when there are some: it looks only among 100 threats of all devices. | A | S | |
| 20 | [`/security/score`](security-score.md) F1 | 15 | With no data at all, the page shows a score of 0, grade F and every category as critical. | A | S | |
| 21 | [`/security/trends`](security-trends.md) F1 | 15 | With no data, the page shows a score of 0, a change of +0 and the word "stable". | A | S | |
| 22 | [`/security/user-risk`](security-user-risk.md) F1 | 9 | While another person's detail loads, the page still shows the previous person, and the two feedback buttons already count for the new one. | A | S | |
| 23 | [`/security/vulnerabilities`](security-vulnerabilities.md) F1 | 9 | Quarantine and Remove give no message when they succeed; the rows stay Active, because the action only waits for the device. | A | S | |
| 24 | [`/security/vulnerabilities`](security-vulnerabilities.md) F2 | 5 | Rows stay selected after a filter or a page change, so an action also hits threats that are no longer in view. | A | S | |
| 25 | [`/sensitive-data`](sensitive-data.md) F1 | 9 | After a removal the dialog says "Remediation initiated successfully." in green, also when some or all findings failed; the number that failed stands below it, without a reason. | A | S | |
| 26 | [`/sensitive-data`](sensitive-data.md) F2 | 2 | The device of a finding is plain text, and so is the device of a scan. | A | S | |
| 27 | [`/sensitive-data`](sensitive-data.md) F3 | 15 | An organization that was never scanned reads "No findings match the current filters.", the same as a clean one. | A | S | |
| 28 | [`/vulnerabilities`](vulnerabilities.md) F1 | 2 | The device in both drawers is plain text; to work on it, the technician searches for it again. | A | S | |
| 29 | [`/incidents/[id]`](incidents-id.md) F2 | 3 | An incident cannot be worked on: its record has no way to change the status, close it, assign it, add a note or get the report. | A | M | |
| 30 | [`/incidents`](incidents.md) F3 | 3 | A finding cannot be acted on here: it links either to the provider's own portal or to the general EDR page, never to the finding in Breeze. | A | M | |
| 31 | [`/peripherals`](peripherals.md) F1 | 5 | A policy cannot be aimed: a new one covers a whole organization or all organizations, and the form offers no site, group or device. | A | M | |
| 32 | [`/security/admin-audit`](security-admin-audit.md) F2 | 15 | A device that never sent its local admins is shown with 0 admins and no issues, and counts as "No issues". | A | M | |
| 33 | [`/security/edr`](security-edr.md) F3 | 15 | The SentinelOne and Huntress lists show at most 100 rows, under a heading that gives the full number. | A | M | |
| 34 | [`/security/encryption`](security-encryption.md) F1 | 15 | A device whose encryption state could not be read is listed and counted as Unencrypted. | A | M | |
| 35 | [`/security`](security.md) F4 | 15 | The password card shows an average score as "% compliant" and "Compliance rate". | A | M | |
| 36 | [`/security/password-policy`](security-password-policy.md) F1 | 15 | A setting that could not be read counts as failed, so a device can be non-compliant for something nobody measured. | A | M | |
| 37 | [`/security/recommendations`](security-recommendations.md) F2 | 15 | Devices that sent no reading are counted as affected, so the page asks to fix what nobody measured. | A | M | |
| 38 | [`/security/recommendations`](security-recommendations.md) F3 | 2 | The number of affected devices is plain text; the technician cannot open those devices. | A | M | |
| 39 | [`/security/scans`](security-scans.md) F3 | 15 | The scan history and the running scans come from the first 25 devices only; a scan on any other device never shows. | A | M | |
| 40 | [`/security/scans`](security-scans.md) F4 | 6 | The filter on device in the Threats tab looks only through the loaded rows. | A | M | |
| 41 | [`/security/scans`](security-scans.md) F5 | 8 | On this page a scan can be started only on the first 100 devices; the picker has no search and does not say so. | A | M | |
| 42 | [`/security/score`](security-score.md) F2 | 15 | A category without data still gets a score, and the page shows it as measured. | A | M | |
| 43 | [`/security/vulnerabilities`](security-vulnerabilities.md) F3 | 2 | A threat cannot be opened: its name is plain text, though a threat view exists under IOC Scans. | A | M | |
| 44 | [`/sensitive-data`](sensitive-data.md) F4 | 9 | Secure delete asks for an approval token and does not say where to get one. | A | M | |
| 45 | 13 pages, [SF2](#shared-faults) | 15 | A failed read shows an error with no Retry of its own (some pages have a Refresh elsewhere), and on most of these pages the text for an empty list stands below it, as if there were nothing. | B | S | |
| 46 | 9 pages, [SF4](#shared-faults) | 11 | The page is in no menu, and the search does not offer it by name; the only way in is a card on `/security` or on the dashboard. | B | S | |
| 47 | 12 pages, [SF6](#shared-faults) | 5 | The number on a tile or a card is plain text and does not open the set it counts. | B | S | |
| 48 | 10 pages, [SF7](#shared-faults) | 10 | With all organizations in view, a row does not say whose it is. | B | S | |
| 49 | [`/dns-security`](dns-security.md) F4 | 4 | The Overview does not name its period: it counts all events, while Events opens on the last seven days, so the two can disagree. | B | S | |
| 50 | [`/dns-security`](dns-security.md) F5 | 5 | The tiles and the most blocked domains do not open the events behind them. | B | S | |
| 51 | [`/dns-security`](dns-security.md) F6 | 9 | The dialog says up to 500 domains, but drops the rest and any over-long name without a message. | B | S | |
| 52 | [`/dns-security`](dns-security.md) F7 | 9 | When adding domains fails, the text that was typed is gone. | B | S | |
| 53 | [`/incidents/[id]`](incidents-id.md) F3 | 10 | The record does not say whose incident it is. | B | S | |
| 54 | [`/incidents/[id]`](incidents-id.md) F4 | 15 | An action that was reversed looks as if it is still in force. | B | S | |
| 55 | [`/incidents/[id]`](incidents-id.md) F5 | 12 | The open tab is not in the address. | B | S | |
| 56 | [`/incidents/[id]`](incidents-id.md) F6 | 4 | The hash of a piece of evidence is cut to twelve characters and cannot be copied. | B | S | |
| 57 | [`/incidents/[id]`](incidents-id.md) F7 | 15 | An incident that does not exist says "Incident not found" and offers "Try again", which cannot help. | B | S | |
| 58 | [`/incidents`](incidents.md) F4 | 2 | The title of an incident is not a link, so it cannot be opened in a new tab; a click on the row works only for some rows. | B | S | |
| 59 | [`/incidents`](incidents.md) F5 | 15 | Every filter or page change replaces the whole page with a spinner. | B | S | |
| 60 | [`/pam`](pam.md) F6 | 3 | An active elevation on the Overview cannot be revoked there. | B | S | |
| 61 | [`/pam`](pam.md) F7 | 2 | The device of a recent request is plain text, while the table above it links the device. | B | S | |
| 62 | [`/pam`](pam.md) F8 | 15 | When organizations or sites cannot be read, their choices in the rule form are empty and nothing says so. | B | S | |
| 63 | [`/peripherals`](peripherals.md) F2 | 15 | The list shows at most 100 policies and does not say so. | B | S | |
| 64 | [`/peripherals`](peripherals.md) F3 | 9 | An exception without a vendor, product or serial number is dropped on saving, without a message. | B | S | |
| 65 | [`/peripherals`](peripherals.md) F4 | 3 | A policy cannot be switched off or deleted from the list. | B | S | |
| 66 | [`/peripherals`](peripherals.md) F5 | 2 | The policy of an event is plain text, and a policy in the list is a click on the row, not a link. | B | S | |
| 67 | [`/peripherals`](peripherals.md) F6 | 6 | The two date filters of the activity have no label, type and vendor have only a placeholder, and the type of device is typed freely. | B | S | |
| 68 | [`/security/admin-audit`](security-admin-audit.md) F3 | 15 | Every account shows a password age of 0 days, because the agent does not send the age. | B | S | |
| 69 | [`/security/admin-audit`](security-admin-audit.md) F4 | 4 | The page counts "weak passwords", which means a password older than 180 days; the agent sends no age, so the number stays 0. | B | S | |
| 70 | [`/security/antivirus`](security-antivirus.md) F1 | 15 | When the tiles cannot be read they show dashes, and when the counts per provider cannot be read that block is missing; neither case shows an error. | B | S | |
| 71 | [`/security/detection-rules`](security-detection-rules.md) F1 | 15 | A rule set that no longer exists shows a general error with Retry. | B | S | |
| 72 | [`/security/detection-rules`](security-detection-rules.md) F2 | 4 | What automatic quarantine does is explained only on hover. | B | S | |
| 73 | [`/security/detection-rules`](security-detection-rules.md) F3 | 3 | The description of a rule set cannot be changed after it was created. | B | S | |
| 74 | [`/security/edr`](security-edr.md) F4 | 15 | With no provider connected, the page says "No SentinelOne threats found." and does not say how to connect one. | B | S | |
| 75 | [`/security/edr`](security-edr.md) F5 | 3 | "Promote to incident" does not show that a SentinelOne or Huntress finding was already promoted; the third tab does. | B | S | |
| 76 | [`/security/encryption`](security-encryption.md) F2 | 15 | The details show a volume nobody reported: "C:", "Macintosh HD" or "/dev/sda1" when the device sent no volumes. | B | S | |
| 77 | [`/security/encryption`](security-encryption.md) F3 | 15 | When recovery keys do not load, there is no Retry. | B | S | |
| 78 | [`/security`](security.md) F5 | 15 | The "+N more" under the flagged devices never counts past ten. | B | S | |
| 79 | [`/security`](security.md) F6 | 15 | The time after "Updated" moves on when the refresh failed. | B | S | |
| 80 | [`/security`](security.md) F7 | 15 | The encryption card counts only BitLocker and FileVault, against all devices, so an encrypted Linux device looks unprotected. | B | S | |
| 81 | [`/security`](security.md) F8 | 2 | The provider cards are plain text and do not lead to the EDR page. | B | S | |
| 82 | [`/security`](security.md) F9 | 15 | When the providers cannot be read at all, there is no Retry. | B | S | |
| 83 | [`/security/password-policy`](security-password-policy.md) F2 | 15 | The details of a device show "Fail" beside a current value of "Unknown". | B | S | |
| 84 | [`/security/password-policy`](security-password-policy.md) F3 | 15 | When the most common failures cannot be read, that block disappears without a word. | B | S | |
| 85 | [`/security/recommendations`](security-recommendations.md) F4 | 9 | "Mark complete" gives no message when it worked. | B | S | |
| 86 | [`/security/recommendations`](security-recommendations.md) F5 | 9 | A completed recommendation opens again at the next reading that still shows the problem, and the page does not say so. | B | S | |
| 87 | [`/security/recommendations`](security-recommendations.md) F6 | 5 | "Critical & high" also counts what was completed or dismissed. | B | S | |
| 88 | [`/security/recommendations`](security-recommendations.md) F7 | 10 | When only one organization is affected, the card does not name it. | B | S | |
| 89 | [`/security/scans`](security-scans.md) F6 | 15 | The Sweeps tab shows the newest 50 and does not say that there are more. | B | S | |
| 90 | [`/security/scans`](security-scans.md) F7 | 3 | A scan that still waits cannot be cancelled here, though the server and the device's Security tab can do it. | B | S | |
| 91 | [`/security/scans`](security-scans.md) F8 | 9 | The Scans tab does not refresh itself, and has no Refresh button. | B | S | |
| 92 | [`/security/scans`](security-scans.md) F9 | 12 | An open threat is not in the address, so it cannot be shared or reloaded. | B | S | |
| 93 | [`/security/scans`](security-scans.md) F10 | 2 | The device of an active scan and of a threat's detail is plain text. | B | S | |
| 94 | [`/security/scans`](security-scans.md) F11 | 2 | A related threat cannot be opened. | B | S | |
| 95 | [`/security/scans`](security-scans.md) F12 | 9 | Every threat offers Quarantine, Restore and Remove, whatever its state. | B | S | |
| 96 | [`/security/scans`](security-scans.md) F13 | 9 | Sweeps are cancelled, one or all, without a confirmation. | B | S | |
| 97 | [`/security/scans`](security-scans.md) F14 | 4 | Why a device was skipped in a sweep shows only on hover, as a code. | B | S | |
| 98 | [`/security/score`](security-score.md) F3 | 2 | A category does not lead to its own page, though most have one. | B | S | |
| 99 | [`/security/user-risk`](security-user-risk.md) F2 | 15 | The list holds the 25 highest scores from 50 up and does not say that there are more. | B | S | |
| 100 | [`/security/user-risk`](security-user-risk.md) F3 | 2 | The user's name is plain text. | B | S | |
| 101 | [`/security/vulnerabilities`](security-vulnerabilities.md) F4 | 9 | When one of several actions fails, the rest are not tried, and the message does not say which went through. | B | S | |
| 102 | [`/security/vulnerabilities`](security-vulnerabilities.md) F5 | 5 | Critical, Active and Quarantined count only what the filters leave, so with "Active" chosen Quarantined reads 0. | B | S | |
| 103 | [`/security/vulnerabilities`](security-vulnerabilities.md) F6 | 12 | Choosing a severity drops the status that a link had put in the address. | B | S | |
| 104 | [`/security/vulnerabilities`](security-vulnerabilities.md) F7 | 8 | Remove runs without a confirmation, while other destructive actions ask. | B | S | |
| 105 | [`/sensitive-data`](sensitive-data.md) F5 | 15 | The charts count every finding there ever was, closed ones too, beside a tile that counts open ones. | B | S | |
| 106 | [`/sensitive-data`](sensitive-data.md) F6 | 15 | The Scans tab shows the newest 50 and does not say so. | B | S | |
| 107 | [`/sensitive-data`](sensitive-data.md) F7 | 4 | The "Found" column shows when a file was last seen. | B | S | |
| 108 | [`/sensitive-data`](sensitive-data.md) F8 | 9 | Closing the dialog with its cross after a removal leaves the old list. | B | S | |
| 109 | [`/sensitive-data`](sensitive-data.md) F9 | 9 | Starting a scan gives no message. | B | S | |
| 110 | [`/sensitive-data`](sensitive-data.md) F10 | 15 | When policies cannot be read, the scan dialog shows an empty choice. | B | S | |
| 111 | [`/sensitive-data`](sensitive-data.md) F11 | 3 | A finding's device has no menu, so Connect or Run script means finding the device again. | B | S | |
| 112 | [`/vulnerabilities`](vulnerabilities.md) F2 | 5 | "Select all" in the drawer of a CVE also takes findings that are accepted or already patched, and the actions are then sent for those too. | B | S | |
| 113 | [`/vulnerabilities`](vulnerabilities.md) F3 | 15 | When the numbers in the tiles cannot be read, they show a dash, with no error and no Retry. | B | S | |
| 114 | [`/dns-security`](dns-security.md) F3 | 10 | Neither the integrations nor the policies say which organization they are for, and no page shows which organizations and sites are covered (S11). | A | L | |
| 115 | 12 pages, [SF5](#shared-faults) | 12 | Filters, search, page or tab are not in the address, so a reload, Back or a shared link loses them. | B | M | |
| 116 | [`/dns-security`](dns-security.md) F8 | 3 | A policy cannot be deleted, renamed or switched off. | B | M | |
| 117 | [`/dns-security`](dns-security.md) F9 | 6 | Events cannot be searched, nor filtered by device, domain or integration. | B | M | |
| 118 | [`/dns-security`](dns-security.md) F10 | 3 | A blocked domain cannot be allowed, or a seen one blocked, from its event. | B | M | |
| 119 | [`/incidents/[id]`](incidents-id.md) F8 | 2 | The finding that started the incident is not linked. | B | M | |
| 120 | [`/incidents`](incidents.md) F6 | 3 | An incident can be neither created nor closed from this page. | B | M | |
| 121 | [`/incidents`](incidents.md) F7 | 6 | The list can be filtered only by kind, not by severity, status, source or text. | B | M | |
| 122 | [`/incidents`](incidents.md) F8 | 5 | Several incidents cannot be selected or closed together. | B | M | |
| 123 | [`/pam`](pam.md) F9 | 9 | Deleting a signer group says that rules must be changed first, and does not name them. | B | M | |
| 124 | [`/pam`](pam.md) F10 | 6 | Requests cannot be searched, nor filtered by device, user or organization. | B | M | |
| 125 | [`/pam`](pam.md) F11 | 4 | What a rule looks at is shown as codes, "key=value". | B | M | |
| 126 | [`/peripherals`](peripherals.md) F7 | 3 | A blocked device cannot be allowed from its event; the technician opens the policy and types the numbers. | B | M | |
| 127 | [`/security/admin-audit`](security-admin-audit.md) F5 | 1 | The devices are drawn in a table of its own, not in the shared device list. | B | M | |
| 128 | [`/security/admin-audit`](security-admin-audit.md) F6 | 3 | A row has no action: no Connect, no Run script, no menu. | B | M | |
| 129 | [`/security/admin-audit`](security-admin-audit.md) F7 | 6 | The page has two filters of its own and a search; the shared filters do not reach it. | B | M | |
| 130 | [`/security/admin-audit`](security-admin-audit.md) F8 | 13 | The columns cannot be sorted, so the device with most admins has to be looked for. | B | M | |
| 131 | [`/security/detection-rules`](security-detection-rules.md) F4 | 6 | The rule sets cannot be searched, filtered or sorted. | B | M | |
| 132 | [`/security/detection-rules`](security-detection-rules.md) F5 | 3 | A rule set does not lead to what it found: there is no link to its sweeps or threats. | B | M | |
| 133 | [`/security/edr`](security-edr.md) F6 | 2 | A detection cannot be opened: a click on the row opens the device. | B | M | |
| 134 | [`/security/edr`](security-edr.md) F7 | 6 | The filters are drawn separately on each tab; only the SentinelOne tab can filter by date, and none by organization. | B | M | |
| 135 | [`/security`](security.md) F10 | 15 | The posture numbers stop at 2,000 devices and do not say so. | B | M | |
| 136 | [`/security/recommendations`](security-recommendations.md) F8 | 3 | A recommendation cannot be acted on: it lists steps, and no step leads to the policy or the devices. | B | M | |
| 137 | [`/security/recommendations`](security-recommendations.md) F9 | 4 | One category mixes threats, open ports and old operating systems under one number. | B | M | |
| 138 | [`/security/scans`](security-scans.md) F15 | 7 | The Threats tab is the Threats page a second time. | B | M | |
| 139 | [`/security/scans`](security-scans.md) F16 | 5 | The number of threats a sweep found, and its rule sets, are plain text. | B | M | |
| 140 | [`/security/score`](security-score.md) F4 | 15 | "Devices audited" stops at 2,000 and does not say so. | B | M | |
| 141 | [`/security/score`](security-score.md) F5 | 10 | The page does not say whose score it is. | B | M | |
| 142 | [`/security/trends`](security-trends.md) F2 | 10 | The page does not say whose trend it is, and cannot compare organizations. | B | M | |
| 143 | [`/security/user-risk`](security-user-risk.md) F4 | 3 | Nothing can be done about a risky user from here but to rate the finding. | B | M | |
| 144 | [`/security/user-risk`](security-user-risk.md) F5 | 6 | The list cannot be searched or filtered. | B | M | |
| 145 | [`/security/vulnerabilities`](security-vulnerabilities.md) F8 | 7 | The Threats tab of IOC Scans shows the same threats from the same request. | B | M | |
| 146 | [`/security/vulnerabilities`](security-vulnerabilities.md) F9 | 13 | The list cannot be sorted. | B | M | |
| 147 | [`/security/vulnerabilities`](security-vulnerabilities.md) F10 | 3 | The device column links to the device, and the row has no menu for the threat or the device. | B | M | |
| 148 | [`/security/vulnerabilities`](security-vulnerabilities.md) F11 | 6 | The filters are drawn on the page and cannot find threats by date; that the search also takes a device name is not said. | B | M | |
| 149 | [`/sensitive-data`](sensitive-data.md) F12 | 2 | A scan cannot be opened: not its findings, not the reason it failed. | B | M | |
| 150 | [`/sensitive-data`](sensitive-data.md) F13 | 6 | The search on Findings looks only through the loaded page. | B | M | |
| 151 | [`/sensitive-data`](sensitive-data.md) F14 | 11 | Scan policies are made here, while the page itself points to configuration policies for the same subject. | B | M | |
| 152 | [`/vulnerabilities`](vulnerabilities.md) F4 | 12 | Filters are read from the address and never written to it, so a reload or a link loses them. | B | M | |
| 153 | [`/vulnerabilities`](vulnerabilities.md) F5 | 1 | The affected devices are drawn as a list of their own, without the shared list's columns or menu. | B | M | |
| 154 | [`/vulnerabilities`](vulnerabilities.md) F6 | 3 | From a device in the drawer neither Connect nor Run script can be started. | B | M | |
| 155 | [`/vulnerabilities`](vulnerabilities.md) F7 | 13 | The lists cannot be sorted; they are always by risk. | B | M | |
| 156 | [`/vulnerabilities`](vulnerabilities.md) F8 | 6 | The search field has no label, and the list cannot be filtered by organization, site or device group. | B | M | |
| 157 | [`/vulnerabilities`](vulnerabilities.md) F9 | 10 | With all organizations in view, a row does not say how many of them are affected. | B | M | |
| 158 | [`/incidents`](incidents.md) F9 | 1 | EDR findings are listed here and on the EDR page, with other columns. | B | L | |
| 159 | [`/security/edr`](security-edr.md) F8 | 1 | Threats are listed by three pages, each with its own columns and actions. | B | L | |
| 160 | [`/security/edr`](security-edr.md) F9 | 7 | One question, which threats are open, needs three tabs here and two more pages. | B | L | |
| 161 | [`/security/scans`](security-scans.md) F17 | 1 | Threats are listed by three pages, each with its own columns and actions. | B | L | |
| 162 | [`/security/vulnerabilities`](security-vulnerabilities.md) F12 | 1 | Threats are listed by three pages, each with its own columns and actions. | B | L | |
| 163 | 20 pages, [SF1](#shared-faults) | 13 | The page header is made by hand, not with `PageHeader`; eleven pages also have a breadcrumb that is English in every language, and most of those a second link back to Security. | C | S | |
| 164 | 14 pages, [SF3](#shared-faults) | 4 | States, severities and similar values are shown as the code the server sends or as a fixed English label, in English in every language. | C | S | |
| 165 | 8 pages, [SF8](#shared-faults) | 13 | The strip of tabs is made by hand. | C | S | |
| 166 | [`/dns-security`](dns-security.md) F11 | 9 | A domain is removed from a policy without a confirmation or an undo. | C | S | |
| 167 | [`/dns-security`](dns-security.md) F12 | 14 | Deleting an integration asks with the browser's own box. | C | S | |
| 168 | [`/dns-security`](dns-security.md) F13 | 2 | The integration a policy belongs to is plain text. | C | S | |
| 169 | [`/dns-security`](dns-security.md) F14 | 15 | The reason for a partial sync shows only on hover. | C | S | |
| 170 | [`/dns-security`](dns-security.md) F15 | 15 | When integrations cannot be read, the policy dialog shows the error and also "No integrations configured". | C | S | |
| 171 | [`/pam`](pam.md) F12 | 4 | The page says "Offline" when only the live connection is down, though it still refreshes every ten seconds. | C | S | |
| 172 | [`/pam`](pam.md) F13 | 4 | A rule shows a site or a signer group as an id when its name could not be read. | C | S | |
| 173 | [`/peripherals`](peripherals.md) F8 | 15 | With no policy matching the filter, the list says "Create one to get started." | C | S | |
| 174 | [`/peripherals`](peripherals.md) F9 | 14 | The policy form is a hand-made panel, and its close button has no name. | C | S | |
| 175 | [`/peripherals`](peripherals.md) F10 | 4 | Dates are written with the browser's own format. | C | S | |
| 176 | [`/peripherals`](peripherals.md) F11 | 1 | The device of an event is a link made by the page, without its state or actions. | C | S | |
| 177 | [`/security/admin-audit`](security-admin-audit.md) F9 | 5 | "Total devices" changes with the search and the filters. | C | S | |
| 178 | [`/security/antivirus`](security-antivirus.md) F2 | 15 | With no device in the list, the page says so and offers no next step. | C | S | |
| 179 | [`/security/antivirus`](security-antivirus.md) F3 | 4 | Two providers can have the same colour in the bar, because the colours repeat after four. | C | S | |
| 180 | [`/security/detection-rules`](security-detection-rules.md) F6 | 2 | A rule set in the list is not a link, so it cannot be opened in a new tab. | C | S | |
| 181 | [`/security/detection-rules`](security-detection-rules.md) F7 | 4 | The severity of a match in a test is shown as a code. | C | S | |
| 182 | [`/security/edr`](security-edr.md) F10 | 5 | The numbers on a provider's strip are plain text. | C | S | |
| 183 | [`/security/edr`](security-edr.md) F11 | 4 | The page says it covers two providers, also when a third is connected. | C | S | |
| 184 | [`/security/encryption`](security-encryption.md) F4 | 12 | The open details are not in the address, so a link or a reload loses them. | C | S | |
| 185 | [`/security/encryption`](security-encryption.md) F5 | 4 | The state of a BitLocker volume is shown as its code, such as "FullyEncrypted": the list of labels does not know those names. | C | S | |
| 186 | [`/security/encryption`](security-encryption.md) F6 | 2 | The device named in the title of the details is plain text. | C | S | |
| 187 | [`/security/encryption`](security-encryption.md) F7 | 14 | The dialog that rotates a recovery key is a hand-made panel. | C | S | |
| 188 | [`/security/encryption`](security-encryption.md) F8 | 9 | Rotate can be switched off without a reason. | C | S | |
| 189 | [`/security/firewall`](security-firewall.md) F1 | 15 | With no device in the list, the page says so and offers no next step. | C | S | |
| 190 | [`/security`](security.md) F11 | 10 | With all organizations in view, the flagged devices do not say whose they are. | C | S | |
| 191 | [`/security/password-policy`](security-password-policy.md) F4 | 4 | The number of devices behind each common failure is English in every language. | C | S | |
| 192 | [`/security/password-policy`](security-password-policy.md) F5 | 12 | The open details are not in the address, so a link or a reload loses them. | C | S | |
| 193 | [`/security/password-policy`](security-password-policy.md) F6 | 2 | The device named in the title of the details is plain text. | C | S | |
| 194 | [`/security/recommendations`](security-recommendations.md) F10 | 15 | With no filter set, an empty page still says that nothing matches the filters. | C | S | |
| 195 | [`/security/score`](security-score.md) F6 | 4 | The bar and the badge of one category can disagree: the bar turns green at 80, the badge at 90. | C | S | |
| 196 | [`/security/trends`](security-trends.md) F3 | 4 | "Stable" is drawn with a falling arrow. | C | S | |
| 197 | [`/security/trends`](security-trends.md) F4 | 4 | The dates under the chart are not in the user's own date format (they read 2026-12-22). | C | S | |
| 198 | [`/security/user-risk`](security-user-risk.md) F6 | 15 | The detail shows the last six events and does not say that it is cut. | C | S | |
| 199 | [`/security/user-risk`](security-user-risk.md) F7 | 5 | The tiles do not open a list. | C | S | |
| 200 | [`/sensitive-data`](sensitive-data.md) F15 | 9 | Switching a policy on or off gives no message. | C | S | |
| 201 | [`/vulnerabilities`](vulnerabilities.md) F10 | 4 | The status on "By CVE" is shown as a code, in English. | C | S | |
| 202 | [`/vulnerabilities`](vulnerabilities.md) F11 | 4 | The message after remediation is English in every language. | C | S | |
| 203 | [`/vulnerabilities`](vulnerabilities.md) F12 | 9 | The message after remediation does not lead to where the installs wait. | C | S | |
| 204 | [`/incidents/[id]`](incidents-id.md) F9 | 13 | The record is built by hand: tabs, header and facts are not the record shell. | C | M | |
| 205 | [`/security/admin-audit`](security-admin-audit.md) F10 | 7 | The page could be the Devices list with an admin column. | C | M | |
| 206 | [`/security/antivirus`](security-antivirus.md) F4 | 7 | The page is the Devices list with three columns and a filter, at an address of its own. | C | M | |
| 207 | [`/security/edr`](security-edr.md) F12 | 8 | Quarantine is a button on a row here and a selection with a bar on the Threats page. | C | M | |
| 208 | [`/security/encryption`](security-encryption.md) F9 | 7 | The page is the Devices list with extra columns and a filter, at an address of its own. | C | M | |
| 209 | [`/security/firewall`](security-firewall.md) F2 | 7 | The page is the Devices list with a firewall column and a filter, at an address of its own. | C | M | |
| 210 | [`/security/password-policy`](security-password-policy.md) F7 | 7 | The page is the Devices list with a compliance column and a filter, at an address of its own. | C | M | |
| 211 | [`/security/recommendations`](security-recommendations.md) F11 | 6 | The three filters are drawn on the page and are not the shared filter bar. | C | M | |
| 212 | [`/security/user-risk`](security-user-risk.md) F8 | 4 | The tiles are statistics about the model, not about users to look at. | C | M | |
| 213 | [`/security/vulnerabilities`](security-vulnerabilities.md) F13 | 4 | The address says vulnerabilities and the page says Threats; Vulnerabilities is another page. | C | M | |

## Scenarios

From `docs/agents/ui-coherence.md` §4. Read in code only; not run in the app.

- S11, set up DNS security for some organizations and see on its page which organizations and sites it covers: fails in code. An integration is made for one organization (`components/dnsSecurity/AddDnsIntegrationModal.tsx:203-222`), but the page does not show which one, and nothing lists the organizations or sites that are covered or not ([DNS Security](dns-security.md) F3)
