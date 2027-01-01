# A look before version 1.0: people who may not do everything
## State
Finished

Base: `origin/fix/shared-parts-joined-22` at `99a0e6ac1e`. No product code was changed.

**How it was proved.** Every finding was read in the code on both sides, page and server, and then given to one separate reviewer whose task was to refute it. Of 68 raw points 55 held, 12 were corrected and 1 was taken out; the rest was grouped into 25. Findings marked **(rendered)** were also seen in a scratch test that drew the component with the person's permissions and refused requests; those files are deleted. Nothing was opened in a browser and no real role signed in.

**Short paths.** `C/` = `apps/web/src/components/`, `L/` = `apps/web/src/lib/`, `A/` = `apps/api/src/routes/`, `seed` = `apps/api/src/db/seed.ts`.

**The four people**

| Short | Who | Permissions |
|---|---|---|
| Viewer | reads everything, changes nothing | shipped Partner Viewer (`seed:392`) |
| Desk | tickets and time only | no shipped role fits; a custom role with read and write on tickets and time entries. "Desk+" also reads organizations, sites and devices |
| Org person | IT person of one organization | shipped Org Admin, Org Technician, Org Viewer (`seed:436` on) |
| Technician | changes devices and scripts, not settings | shipped Partner Technician (`seed:359`). "Technician+" is a custom role that may also change and delete devices and scripts and change alerts |

Two facts explain most findings. The shipped Partner Technician may not change devices, scripts or alerts; it may only run scripts and commands, and acknowledge alerts. And `canManagePartnerWide` means "sees all organizations", not "may manage": a Viewer has it.

## 1. What was looked at

"Gates" means that buttons and requests were compared with the permissions of their routes, not that every text was read. Numbers are findings, S numbers the short list.

### The frame

| Screen | Good | Not good |
|---|---|---|
| Menu | Most entries carry the right permission | 23 |
| Header, account menu | Breeze AI and Audit trail are gated | 23 |
| Search box | Pages, tabs and records follow the menu; organizations, tickets and devices follow the permission | 23 (quick actions) |
| Shortcuts and their card | none | 23 |
| Settings index | Cards follow the same conditions as the menu | 23 |
| Dashboard | Parts without permission are left out; links are checked | 3 |
| Organization switcher | Says nothing false to a person of one organization | none found |

### Devices, remote, messages

| Page | Good | Not good |
|---|---|---|
| /devices, row menu, bulk bar, add dialogs | Actions follow the permissions | S1 |
| /devices/[id] header, Details | Placement card is the example for the rest | 7, 11, 22 |
| · Anomalies | | 8 |
| · Linked profiles, Backup, Security | Recovery keys and verification are gated | 11 |
| · AI tasks, Topology, Scripts | | 21 |
| · Alerts, Monitoring, Patches, Software, File system, Tickets, Compliance | Gated | none found |
| /devices/groups, posture, time, unassigned | Gated; a refusal is called a refusal | none found |
| /remote, quick support | | 23 |
| /remote/sessions | Says whose sessions it lists | none found |
| /remote/tools | Registry gives a read-only reason | 21 |
| /endpoint-messages, start chat | Composer gated | 22 |

### Organizations, network, policies

| Page | Good | Not good |
|---|---|---|
| /organizations | Archive and merge gated here | none found |
| /organizations/[id] | Tabs follow the permissions | 12, 13 |
| /partner, /sites, /sites/[id] | Gated | none found |
| /monitoring | Results, templates gated | 6 |
| /monitoring/printers, /onedrive, /snmp | Gated | none found |
| /discovery | Assets, profiles, jobs, changes, baselines gated | 21 |
| /devices/network/[id] | The danger section is the example | 6, 21 |
| /configuration-policies, list, new, defaults, header | Gated | none found |
| · policy tabs | PAM tab is the example | 5, 19 |

### Tickets, time, alerts, reports

| Page | Good | Not good |
|---|---|---|
| /tickets | New ticket, bulk delete, email review gated | 2, 24 |
| /tickets/new | Refusals are said correctly | none found |
| /tickets/[id] | Status becomes text; time, approvals, merge gated | 2, 22, 18 |
| /tickets/import | | 24 |
| /timesheet, timer, reply dock | Own text for a missing permission | 22 |
| /alerts, /alerts/[id], correlations | Acknowledge, resolve, create ticket gated | 8 |
| /alerts/monitors, [id], new | List and delete gated | 5 |
| /alerts/delivery | One refusal for the page; site limits handled | 4 |
| /approvals | Names are links only where they open | 22 (one notice) |
| /incidents | Gated | none found |
| /reports, new, adhoc, edit | Generate, edit, delete give the reason | 9, 10 |
| /reports/templates, series | Gated with the reason; the example for finding 9 | none found |
| /analytics | One refusal for the page | none found |
| /audit | Links gated | 10 |
| /logs | Explains the missing part | 23 |

### Security, patches, software, scripts, backup

| Page | Good | Not good |
|---|---|---|
| /security and its score, trend and status pages, scans, rules | Gated | none found |
| /security/edr | | 14 |
| /security/user-risk | The page itself is right | 23 |
| /dns-security | Its connect button is the example for finding 14 | none found |
| /pam | Decisions gated | S2 |
| /peripherals, /sensitive-data, /cis-hardening | Gated | none found |
| /patches | Rings, scan, install gated | 10, 17 |
| /software | Add, deploy, cancel gated | 14 |
| /software-inventory, /software-policies | The policy form is the example for finding 1 | none found |
| /scripts, [id], new | Run, delete, duplicate in the header gated | 1, 16 |
| /scripts/[id]/executions | Gated | none found |
| /jobs, /flows | In no menu of the four; the address says no access | none found |
| /backup, /c2c | Each tab says no access | 20 |
| /dr | Gated | decision 8 |

### Settings, integrations, AI

| Page | Good | Not good |
|---|---|---|
| /settings/partner | Notes name the right permission | 23 |
| /settings/ticketing | Statuses, priorities, categories, canned responses, checklists locked | 2, 18 |
| /settings/organizations/[id] | Notes for Viewer and Technician | 22 |
| users, roles, access reviews, API keys, service principals, enrollment keys, custom fields, variables, tool sources, AI agents (gates only) | Match the routes | none found |
| /settings/wisp-memory | | 21 |
| /settings/profile, /account pages, /settings/plan, ai-usage, ai-script-authoring (gates only) | Own data, or right | none found |
| /integrations | Webhooks and accounting refuse correctly | 14 |
| /ai/chat, chat panel, /wisp | | 25 |
| /ai-risk | Most tabs say no access | 21 |
| /ai-for-office | Templates gated | 15, 23 |
| /ai-agents pages (gates only) | Match | none found |
| /operator, /fleet | | S3, S4 |

## 2. Findings, worst for a person's day first

"Web" = only the client. All sizes are estimates.

### 1. A script opens as a full editable form for people who may only read or run it (rendered)
- **Where, who:** /scripts/[id]. Viewer, Technician, Org Technician, Org Viewer.
- **The person** clicks a script name to read what it does. Every field and the code can be changed and "Save changes" is active; the refusal comes at the end. The AI panel and, for those who may not run scripts, the test run are offered as well. They expect to read the code, copy it and, if allowed, run it.
- **Proof:** `C/scripts/ScriptEditPage.tsx:471-496` gives the form no permission; `ScriptForm.tsx:1282-1284` `disabled={busy}`, AI panel `:855, :920`; `ScriptTestRunner.tsx:583-587`. Server: `A/scripts.ts:844-849` scripts:write, `:1216-1219` scripts:execute; `A/scriptAi.ts:65-68`.
- **Fix:** a read-only state of the form with `PermissionFieldset` and `ReadOnlyNote`, and the code editor's own `readOnly` (a fieldset does not lock it). Example: the software policy form.
- **Files:** `ScriptEditPage`, `ScriptForm`, `ScriptTestRunner`. **M, web.**

### 2. Nobody but a user administrator can give a ticket to a colleague, and nothing says why
- **Where, who:** /tickets (filter, bulk bar), /tickets/[id], routing rules in /settings/ticketing. Desk, Technician.
- **The person** opens a ticket and finds no assignee field; in the bulk bar the only choice is "Unassigned". "Assign to me" exists only in the row menu of the queue. In a routing rule the page says that technicians could not be loaded and to reload, which never helps. They expect to choose a colleague.
- **Proof:** `C/tickets/TicketsPage.tsx:257, 264-268` reads `/users`; `TicketFocusHeader.tsx:279` `canWrite && assignees !== null`; `ticketBulkChange.ts:61-63`; `C/settings/useTicketRoutingLookups.ts:71`, `TicketRoutingTab.tsx:190-194`. Server: `A/users.ts:1038-1041` users:read, but `A/tickets/tickets.ts:925-928` accepts an assignment with tickets:write.
- **Fix:** a list of names of people who can take a ticket, for tickets:write, used by queue, ticket and routing (decision 1). Until then "Assign to me" in the ticket header and bulk bar, and a true sentence in routing.
- **Files:** `TicketsPage`, `TicketFocusHeader`, `TicketWorkbench`, `ticketBulkChange`, `TicketFilterBar`, `useTicketRoutingLookups`, `TicketRoutingTab`, `TicketRoutingRuleDrawer`, one new route. **M, also API.**

### 3. The dashboard is blank for the service desk (rendered)
- **Where, who:** /, the first page after sign-in. Desk.
- **The person** sees "Good evening" and no ticket number, no card and no sentence ("Recently viewed" appears once something was opened). They expect their tickets, or to be told that the other parts need a permission.
- **Proof:** `C/dashboard/KpiStrip.tsx:87` `if (!devices.data) return null;` throws the whole strip away, including the ticket tile at `:170`, although `/tickets/stats` answered. The other cards hide themselves one by one (`AlertsFeed.tsx`, `FleetStatusCard.tsx`, `RecentActivity.tsx:53`, `DashboardGroupsCard.tsx`), and `DashboardPage.tsx` does not notice that none is left.
- **Fix:** build the strip from the tiles that answered; when nothing is left, one `EmptyState` with links to the pages the person has (tickets, timesheet).
- **Files:** `KpiStrip`, `DashboardPage`. **S, web.**

### 4. Alert delivery offers every add, edit, test and delete to readers (rendered)
- **Where, who:** /alerts/delivery. Viewer, Technician, Org Technician, Org Viewer.
- **The person** presses "New channel", fills in address and sign-in, saves, and is refused. The same with routing rules, the "everything else" rule and escalation policies. They expect to read how alerts are delivered.
- **Proof:** `C/alerts/DeliveryPage.tsx:46` knows `mayWrite` but uses it only for a notice; `:47` does not pass it on; `delivery/ChannelsSection.tsx:368` depends on `siteLimited` only. Server: `A/alerts/channels.ts:211, 307, 457, 496`, `routing.ts:131, 216, 261, 360`, `policies.ts:116, 197, 263` alerts:write.
- **Fix:** pass `mayWrite` to the three sections, with `ReadOnlyNote`. Example: `LifecycleDefaultsCard.tsx:76-77`. Do not reuse `siteLimited`: its text gives another reason.
- **Files:** `DeliveryPage`, `ChannelsSection`, `RoutingSection`, `EscalationPoliciesSection`. **M, web.**

### 5. Monitors: a long editor that ends in a grey Save, and conversions that are refused (rendered: the editor)
- **Where, who:** /alerts/monitors/[id] and /new, the Monitors tab of a policy, the conversion notices. Viewer, Technician, Org Technician, Org Viewer.
- **The person** changes thresholds; everything reacts, the page even warns about unsaved changes, and only the tooltip of the grey Save says that a permission is missing. In a policy "Create monitor" leads into the same editor. Where old alert rules remain, "Convert", "Convert everything" and "Undo" are refused after the confirmation.
- **Proof:** `C/monitoring/MonitorEditor.tsx:1106` `<fieldset disabled={saving}>` ignores `canWrite` (`:411`), Save at `:1567-1568`; `C/configurationPolicies/featureTabs/MonitorsTab.tsx:345-350, 626`; `C/monitoring/conversion/ConversionPendingBanner.tsx:141`, `ConversionLedger.tsx:76`, `NeedsConversionPanel.tsx:73-98`. Server: `A/monitorDefinitions.ts:197-198, 299-303`, `A/monitorDefinitions.conversion.ts:129, 137, 146, 153` alerts:write.
- **Fix:** `PermissionFieldset` with `ReadOnlyNote`; `AccessDenied` on /new; `can('alerts','write')` on the link and the three conversion parts. Keep "Test on a device", which readers may use.
- **Files:** `MonitorEditor`, `MonitorsTab`, the three conversion files. **M, web.**

### 6. Network devices: settings, a new asset and the web page are offered and refused
- **Where, who:** /devices/network/[id] and "Add network asset" on /monitoring. Viewer, Desk+, Technician, Org Viewer; "Open web UI" also Technician+.
- **The person** fills in name, type, site or the whole SNMP form with its credentials and is refused on Save. "Check now", "Link" and "Pause polling" end the same way; "Open web UI" asks for agent and port first. They expect the values to read, with one line that says why they cannot be changed.
- **Proof:** `C/devices/networkDevice/settings/IdentitySection.tsx:157-160`, `MonitoringSection.tsx:234`, `LinkSection.tsx:93, 111`, `ReachabilityCard.tsx:204`, `networkAssetHeader.tsx:83, 91, 96`, `OpenPortsSection.tsx:115`: no permission check; `C/monitoring/MonitoringPage.tsx:159-162`. Server: `A/discovery.ts:85-88`, `A/monitoring.ts:31`, `A/discoveryAssetProbe.ts:34-43`, `A/devices/network.ts:373-376` devices:write; `A/tunnels.ts:569-572` devices:execute and remote:access.
- **Fix:** one read-only state for the window; in the same folder `DangerSection.tsx:45` and `NetworkAssetRowActions.tsx:42` already ask correctly. On /monitoring as `C/devices/DevicesPage.tsx:213`.
- **Files:** `NetworkAssetSettingsModal` and its sections, `networkAssetHeader`, `ReachabilityCard`, `ProxyConnectPopover`, `NetworkAssetRowActions`, the three health files, `NetworkDeviceDetailPage`, `MonitoringPage`. **M, web.**

### 7. A device's Details show pencils to people who may not edit
- **Where, who:** /devices/[id], Details. Viewer, Desk+, Technician, Org Viewer.
- **The person** edits the display name, role, function, tags, purchase date or a custom field, saves and is refused. "Refresh" and "Look up" for the warranty as well. They expect plain values.
- **Proof:** `C/devices/DeviceInfoTab.tsx:1052, 1155, 1718`, `DeviceTagsCard.tsx:81-90`, `PurchaseDateRow.tsx:122-132`, `DeviceFunctionField.tsx:221`, `DeviceWarrantyCard.tsx:286, 328`. Server: `A/devices/core.ts:2040-2043`, `function.ts:48-51`, `warranty.ts:46-49` devices:write.
- **Fix:** as the card beside it, `C/devices/PhysicalPlacementCard.tsx:86, 241`. **Files:** the five named. **M, web.**

### 8. Anomalies, fix suggestions and votes on AI verdicts: most buttons are refused
- **Where, who:** device tab Anomalies, /alerts/[id], the alert panel, correlations. Anomaly buttons and votes: everyone but Org Admin. Suggestions: Viewer, Desk+, Org Viewer for all; Technician and Org Technician for drafting a script.
- **The person** presses "Dismiss for 7 days", "Resolve" or "Promote to alert" on an anomaly, or accepts or edits a suggested fix, or gives a thumbs up. Each is refused.
- **Proof:** `C/devices/AnomalyEpisodeCard.tsx:171-199`; `C/remediation/SuggestionRow.tsx:245-369`, `ResearchControls.tsx:43-46` (no permission anywhere in the folder); `C/alerts/AlertList.tsx:505`, `AlertDetails.tsx:148`, `alertRecordHeader.tsx:76`. Server: `A/devices/anomalies.ts:333-336` alerts:write; `A/remediationSuggestions.ts:1016, 1419, 1711, 1743, 1819` scripts:execute, `:988` scripts:write, `:905` ai_sessions:use; `A/aiAgents.ts:1996-1998` ai_agents:read.
- **Fix:** `can(...)` as `C/devices/DeviceMonitoringTab.tsx:59` does, and for the votes as `C/devices/DeviceAlertHistory.tsx:102, 486`. See decision 2.
- **Files:** `AnomalyEpisodeCard`, `RemediationSuggestionsPanel`, `SuggestionRow`, `ResearchControls`, the three alert files. **M, web.**

### 9. "New report" opens the whole form for people who may only read reports (rendered)
- **Where, who:** /reports, /reports/new. Viewer, Org Viewer.
- **The person** chooses type, columns and schedule, presses "Save report" and is refused. They expect the button to be off and to say why.
- **Proof:** `C/reports/ReportsList.tsx:841, 935` plain links; `ReportBuilder.tsx:1161-1164` Save asks no permission. Server: `A/reports/core.ts:639-642` reports:write.
- **Fix:** as `C/reports/ReportTemplates.tsx:823-824`; `AccessDenied` on the page. **Files:** `ReportsList`, `ReportBuilder`. **S, web.**

### 10. Downloads and exports are offered without the export permission
- **Where, who:** finished report runs, /reports/adhoc, the previews in the report form, /patches Compliance: Viewer, Technician, Org Technician, Org Viewer. /audit "Export logs": the shipped Org Admin.
- **The person** lets a report run, which works, presses Download and reads "Permission denied". They expect to open what they just made, or to know before.
- **Proof:** `C/reports/ReportsList.tsx:834, 1131-1145`, `ReportBuilderPage.tsx`; `C/patches/PatchComplianceDeviceList.tsx:78` and `PatchComplianceSummaryBar.tsx:152-158`; `C/audit/AuditLogViewer.tsx:662-671`. Server: `A/reports/runs.ts:495-498` and `generate.ts:65-68` reports:export, while `runs.ts:99-102` runs a report with reports:write; `A/patches/compliance.ts:55, 546, 701`; `A/auditLogs.ts:24-27, 1148-1150` audit:export.
- **Fix:** off with the reason, text and pattern of `C/reports/reportActions.tsx:39-40`. See decision 3.
- **Files:** `ReportsList`, `ReportBuilderPage`, the preview panels, the two patch files, `AuditLogViewer`. **M, web.**

### 11. More device buttons without the right behind them
- **Where:** /devices/[id].

| Button | Who is refused | Page | Server |
|---|---|---|---|
| Time: Resync, Set timezone, Apply policy | Viewer, Desk+, Org Viewer | `C/devices/time/DeviceTimeSection.tsx:221` | `A/devices/commands.ts:619-622` devices:execute |
| "Decommission old device" in the replacement banner | all but Org Admin and Technician+ | `C/devices/PossibleReplacementBanner.tsx:141, 221` | `A/devices/core.ts:2288-2291` devices:delete |
| Linked profiles: Add, Unlink, Remove link | Viewer, Desk+, Technician, Org Viewer; Org Technician for Remove link | `C/devices/DeviceLinkedProfilesTab.tsx:272-306` | `A/devices/links.ts:112-115, 135-138` |
| Run backup now | Viewer, Desk+ | `C/backup/DeviceBackupTab.tsx:826-829` | `A/backup/jobs.ts:246-249` devices:execute |
| Security scans, quarantine, isolate (only where the two build switches are on) | Viewer, Desk+, Org Viewer | `C/devices/DeviceSecurityTab.tsx:289-420`, `C/security/DeviceSecurityStatus.tsx:404-406`, `C/devices/DeviceEdrPanel.tsx:219-413` | `A/security/scans.ts:46-53`, `threats.ts:282-300` |

- **Fix:** hide, as `C/devices/time/FleetTimeSyncReport.tsx:91, 554` and `C/security/RecoveryKeysPanel.tsx:74-75` do. **Files:** those named. **M, web.**

### 12. Archive, Merge and Restore of an organization are offered to everybody who can open it
- **Where, who:** /organizations/[id], More menu, banner and header. Viewer, Desk+, Technician, Technician+.
- **The person** presses Archive, reads what will happen, confirms, and is refused. An archived organization says "Restore it to make changes". "Add contact" and "Billing settings" lead to pages where they can change nothing.
- **Proof:** `C/organizations/record/OrgRecordHeader.tsx:60-62, 74-76` without `permission`, `:228-259`; `OrganizationRecordPage.tsx:410-413, 463-473`. Server: `A/orgArchive.ts:37-40, 172, 243`, `A/orgMerge.ts:48, 148, 176`, `A/orgs.ts:2805` organizations:write.
- **Fix:** `permission: 'organizations:write'`, as `C/organizations/board/OrganizationsBoardPage.tsx:90-91`. **Files:** the two named, `organizations.json`. **S, web.**

### 13. An organization's first page is full of errors that are missing permissions
- **Where, who:** /organizations/[id], Overview and Trust. Viewer, Desk+, Technician, Technician+.
- **The person** reads "Couldn't load recent activity. Try again" and a red "Permission denied" under "Key dates", for every customer, every time. In Trust (Viewer, Desk+) the document library fails in red. They expect these parts not to be there.
- **Proof:** `C/organizations/record/OrgOverviewTab.tsx:305, 185-195, 791` (also critical alerts, `:700`, for Desk+) and `:679`; `OrgKeyDatesCard.tsx:123, 325`; `C/trustCenter/TrustDocumentsSection.tsx:78-83, 189, 199`. Server: `A/auditLogs.ts:20-23` audit:read; `A/orgKeyDates.ts:25` contracts:read; `A/orgDocuments.ts:47` documents:read.
- **Fix:** ask before reading, as `orgRecordTabs.ts:75, 82` does for the tabs. **Files:** `OrgOverviewTab`, `TrustDocumentsSection`. **S, web.**

### 14. Integrations shows the same list to everybody, mostly refused (rendered)
- **Where, who:** /integrations: all four. "Connect" buttons on /security/edr (where switched on) and /software: Viewer, Desk+, Technician.
- **The person** of one organization lands on PSA with "Failed to fetch PSA connections, Try again". The service desk lands on an empty area with fourteen entries beside it, nearly all refused. Pax8 says "Inactive" and offers a form for the secret, which is refused on Save.
- **Proof:** `C/integrations/IntegrationsPage.tsx:382-386, 486-500`; `useConnectionHealth.ts:60-62`; `C/psa/PsaConnectionsPage.tsx:263-273`; `Pax8Integration.tsx:140-156, 832-833`; `StripePaymentsIntegration.tsx:70-79, 298-309`; `C/security/EdrListEmpty.tsx:35-37`; `C/software/BuiltinPackagesPanel.tsx:230, 275`. Server: `A/psa.ts:507-510`, `google.ts:83`, `m365.ts:82`, `connectionHealth.ts:27` organizations:read; `pax8.ts:212`, `unifi/index.ts:114`, `stripeConnect/index.ts:84` billing:manage; `catalog/distributors.ts:335` catalog:read; `backup/providers.ts:177` backup:read.
- **Fix:** the search box already has the right condition for every entry (`L/palettePages.ts`). Use one table for both, hide the rest, and answer a direct link with `AccessDenied` as `C/webhooks/WebhooksPage.tsx:57-60`. Connect buttons as `C/dnsSecurity/DnsSecurityOverviewTab.tsx:77`.
- **Files:** `IntegrationsPage`, `palettePages`, `Pax8Integration`, `EdrListEmpty`, `BuiltinPackagesPanel`. **M, web.**

### 15. AI for Office: the whole policy can be filled in, Save is refused (rendered)
- **Where, who:** /ai-for-office, a customer's Policy. Viewer, Technician, Technician+.
- **The person** sets budgets, data protection rules and retention, presses "Save policy" and loses it all.
- **Proof:** `C/clientAi/PolicyEditor.tsx:150` is locked only by a site limit, Save at `:950`; `OrgsTab.tsx:195` offers it while its neighbours ask `canWrite`. Server: `A/clientAi/admin.ts:283-285` organizations:write.
- **Fix:** `useMayChange('organizations','write')` in the existing `readOnly`, and `ReadOnlyNote`. **Files:** `PolicyEditor`. **S, web.**

### 16. An Org Admin is offered to edit and delete scripts that belong to the provider
- **Where, who:** /scripts, row menu and bulk bar. Org Admin; also Technician+ with selected organizations only.
- **The person** confirms a deletion and then reads that the script is read-only here; Edit is refused at Save. Built-in scripts are offered the same way.
- **Proof:** `C/scripts/scriptListActions.tsx:133-137` checks the permission, not the owner; the page's own Delete does it right (`ScriptEditPage.tsx:402-403`). Server: `apps/api/src/services/scriptWrite.ts:380-400`.
- **Fix:** one test "may change this script" for list, bulk and the read-only state of finding 1. **Files:** `scriptListActions`, `ScriptEditPage`, `ScriptForm`. **S, web.**

### 17. Patch approval is offered to one organization's people and refused after the question
- **Where, who:** /patches, Patches. Org Admin, Org Technician. Org Viewer has the buttons off, but with a reason (devices:execute) that would not help.
- **The person** ticks patches, confirms Approve or Decline, and only then reads that approvals are managed at the partner level.
- **Proof:** `C/patches/PatchesPage.tsx:154, 162, 1126`, `PatchList.tsx:550, 657, 671`; the stop is in the handler, `PatchesPage.tsx:537-538, 649-650`. Server: `A/patches/approvals.ts:90-95, 164-169, 221-226, 308-313`.
- **Fix:** the same sentence as the reason of the button and as the notice above the list; `PatchApprovalModal.tsx:138-142` decides this way. **Files:** `PatchesPage`. **S, web.**

### 18. Three places where the service desk meets an error instead of a missing permission
- **Where, who:** Desk; the parts catalog also Technician.
- **The person** (a) presses "Link device" on a ticket: the list cannot be loaded, Retry, for ever; (b) adds a part: "The catalog could not be read", Retry; (c) opens Time capture in the ticket settings: a failed read above filled fields that name "default" as their source, as if these values applied.
- **Proof:** (a) `C/tickets/TicketEndpointPanel.tsx:63, 72`, `C/filters/DeviceOptionPicker.tsx:115-119`; `A/devices/options.ts:100-102` devices:read. (b) `C/tickets/TicketPartsCard.tsx:130-138, 457`; `A/catalog/catalog.ts:22-23` catalog:read. (c) `C/settings/TicketingSettingsTabs.tsx:44-48, 120`, `TimeTrackingSettingsCard.tsx:141-180`; `A/orgs.ts:1096`.
- **Fix:** ask first: (a) as `C/tickets/CreateTicketPage.tsx:119, 477`; (b) type the part by hand, no error; (c) no tab without organizations:read, the condition is in `L/palettePages.ts:179`. **Files:** those named. **S, web.**

### 19. Two policy tabs can be filled in but not saved by an organization's technician
- **Where, who:** /configuration-policies/[id], Backup: Org Technician. Software policy: Org Technician, Technician+.
- **The person** sets folders, schedule and retention, and Save asks for a backup configuration that they can neither choose nor create. A software policy with rules for running programs, chosen in place of another one, is refused on Save without a word before.
- **Proof:** `C/configurationPolicies/featureTabs/BackupTab.tsx:776-777, 829, 1252-1258, 2204`; `SoftwarePolicyTab.tsx` has no check. Server: `A/backup/configs.ts:209`, `profiles.ts:93` backup:read; `A/configurationPolicies/featureLinks.ts:478-484` pam:manage_policy.
- **Fix:** read-only with one line, as `PamTab.tsx:34-37, 90`. **Files:** the two named, `policies.json`. **M, web.**

### 20. An Org Admin is offered backup pages that always say "no access"
- **Where, who:** /backup, tabs SQL Server and Hyper-V; /c2c (preview). Org Admin.
- **The person** may read and change backups, and every other tab works. SQL Server shows only the refusal, Hyper-V the refusal above a restore form.
- **Proof:** `C/backup/BackupTabStrip.tsx:99`, `backupTabAccess.ts:9`, `BackupDashboard.tsx:568`, `C/layout/Sidebar.tsx:405`. Server: `A/backup/mssql.ts:104`, `hyperv.ts:104`, `A/c2c/connections.ts:17`, `configs.ts:20` organizations:read.
- **Fix:** decision 5. Until then show only tabs that `mayReadTab` allows. **Files:** `BackupTabStrip`, `backupTabAccess`, `BackupDashboard`, `Sidebar`. **S, web; M with API.**

### 21. Tabs that always refuse are still listed
- **Who and where:**

| Tab | Refused for | Page | Server |
|---|---|---|---|
| Device: AI tasks ("failed to load", Retry) | all but Org Admin | `C/devices/DeviceDetails.tsx:529-537`, `C/aiOperator/OperatorTaskActivityFeed.tsx:46-47` | `A/aiOperatorTasks.ts:248-251` |
| Device: Topology; Discovery and network device: Topology | Viewer, Desk+ | `DeviceDetails.tsx:645-651`, `C/discovery/DiscoveryPage.tsx:670-673`, `C/devices/NetworkDeviceDetailPage.tsx` | `A/topology/settings.ts:9-10` |
| Device: Scripts | Desk+ | `DeviceDetails.tsx:547-559` | `A/devices/scripts.ts:85-87` |
| Remote tools: Terminal | Technician | `C/remote/RemoteToolsPage.tsx:57-65, 445` | `A/remote/index.ts:18-23` |
| AI governance: most of seven tabs; Rate limits says "Try again later" (rendered) | all, different ones | `C/ai-risk/AiRiskDashboard.tsx:117-157, 457`, `RateLimitStatus.tsx:53-70` | `A/ai.ts:1863, 1889, 1919, 2004, 2152` |
| Wisp memory: Technicians | Technician | `C/settings/WispMemoryPage.tsx:78-83` | `A/users.ts:1038-1040` |

- **Fix:** the `permission` field of a record tab, which `C/shared/record/recordTabHash.ts:11-19` already filters on; the conditions for AI governance are in `L/palettePages.ts`. **Files:** those named. **M, web.**

### 22. Names and sentences that link to pages the person cannot open
- **Who and where:** a person of one organization: the organization name on a device (breadcrumb and header; start chat for the Org Admin; remote pages for Org Admin and Org Technician) and two sentences (for the Org Admin) that send them to organization settings, which then fail with "Try again" (rendered). Desk: device, alert and organization on a ticket, organization on the timesheet.
- **Proof:** `C/devices/DeviceDetailPage.tsx:343-344`, `DeviceRecordHeader.tsx:109-114`, `startChat/StartChatDialog.tsx:208`, `C/remote/RemoteDeviceLine.tsx:46`, `C/devices/DeviceAnomaliesPanel.tsx:221-231`, `C/approvals/ApproverAssuranceNotice.tsx:122`, `C/settings/OrgSettingsPage.tsx:444-451, 729-740`; `C/tickets/TicketEndpointPanel.tsx:109`, `TicketAlertRow.tsx:74`, `C/shared/record/RecordHeader.tsx:364`, `C/time/TimesheetPage.tsx:969`, `UnapprovedEntries.tsx:183`. Server: `A/orgs.ts:2536` partner scope and organizations:read.
- **Fix:** `hooks/useOpensRecords.ts`, as `C/devices/list/deviceColumnCells.tsx:187-190`; for devices and alerts `C/approvals/ApprovalNames.tsx:23-39`. `AccessDenied` in `OrgSettingsPage`. **Files:** those named. **M, web.**

### 23. The frame ignores the conditions that the menu already has (rendered: account menu, shortcuts, search)
- **Who and where:**

| Offered | Refused for | Page | Server |
|---|---|---|---|
| Account menu: API Keys | Desk, all three organization roles | `C/layout/Header.tsx:665` | `A/apiKeys.ts:338-339` |
| Account menu: Service Principals | Desk (organization people: known) | `Header.tsx:673` | `A/partnerServicePrincipals.ts:284-285` |
| Account menu: Billing (hosted) | Viewer, Desk, Technician | `Header.tsx:92-94` | `A/externalServices.ts:146-147` billing:manage |
| `g` and `c` shortcuts and their card: 14 pages and 5 "new" actions for everybody; the desk may use 2 and 1, plus the dashboard | all | `L/keyboard/goToShortcuts.ts:21-54`, `C/layout/KeyboardShortcutsHelp.tsx`, `ChordIndicator.tsx` | the routes of each page |
| Search box, "Run script" and "Alert rules" | Desk; Viewer for "Run script" | `C/layout/CommandPalette.tsx`, `QUICK_ACTIONS` | `A/scripts.ts` |
| Menu: User Risk | all but Org Admin | `C/layout/Sidebar.tsx:392` | `A/userRisk.ts:134-136` users:read |
| Menu: AI for Office; settings card Partner | Desk | `Sidebar.tsx:468`, `L/settingsCatalog.ts:75` | `A/clientAi/adminOrgs.ts:77`, `A/orgs.ts:1096` |
| Remote: Quick Support, also the search box | Org Admin, Org Technician | `C/remote/RemoteAccessPage.tsx:60`, `L/palettePages.ts:54`, `C/remote/QuickSupportPage.tsx:751` | `A/remote/supportSessions.ts:53-55` partner only |

- **The other way round:** Event Logs asks audit:read in the menu (`Sidebar.tsx:489`), but the server asks only devices:read (`A/logs.ts:217-226`) and the page is built for such people. Viewer, Technician, Org Technician and Org Viewer never find it.
- **Fix:** `isNavGateVisible` and the gates of the menu for account menu, shortcuts and quick actions; the right `requiredPermission` on the entries. **Files:** `Header`, `Sidebar`, `settingsCatalog`, `palettePages`, `goToShortcuts`, `useGlobalShortcuts`, `KeyboardShortcutsHelp`, `ChordIndicator`, `CommandPalette`, `RemoteAccessPage`, `QuickSupportPage`, `PartnerSettingsPage`. **M, web.**

### 24. Ticket import is offered to everyone who sees all organizations (rendered)
- **Where, who:** /tickets, the search box, /tickets/import. Viewer, Technician; the Desk sees the button too.
- **The person** presses "Import tickets", "Connect a source", enters address and token of the old system, and is refused. For the Desk the list of old systems is refused already, so the form cannot be sent.
- **Proof:** `C/ticketImport/importAccess.ts:17-23` takes `canManagePartnerWide` as the right; `C/tickets/TicketsPage.tsx:1097-1106`; `L/palettePages.ts:64`. Server: `A/ticketImports/sources.ts:61, 149`, `A/partnerServicePrincipals.ts:354` organizations:write.
- **Fix:** `useTicketImportAccess` asks for organizations:write too; the page already has its refused state, whose text should name the permission. **Files:** `importAccess`, `palettePages`. **S, web.**

### 25. AI chat: "Create ticket" and the review flag are refused
- **Where, who:** /ai/chat: Org Technician (ticket). Chat panel and /wisp: Org Admin, Org Technician, Technician (flag).
- **The person** turns a conversation into a ticket, is told to fill it in by hand, does so, and is refused. Flagging a bad answer shows "Permission denied" in the chat.
- **Proof:** `C/workspace/WorkspaceChatPanel.tsx:73, 151`; `C/ai/AiChatSidebar.tsx:434-441, 505-525`; `C/wisp/WispHomeThread.tsx:576-590`. Server: `A/ai.ts:537-540, 767` tickets:write; `:460-464` organizations:write.
- **Fix:** `can('tickets','write')`; for the flag decision 6. **Files:** the three named. **S, web.**

### Left out by the limit of 25

| | What | Where | Size |
|---|---|---|---|
| S1 | An empty device list tells people who may not add devices to add one, without a button. Viewer, Desk+, Technician, Org Viewer | `C/devices/DevicesPage.tsx:2289` | S |
| S2 | PAM rules: the switches are grey without a reason (rule 9). Viewer, Technician, Org Technician, Org Viewer | `C/pam/PamRulesTab.tsx:315, 476` | S |
| S3 | Findings always warns an Org Admin that data may be incomplete, because it reads automations | `C/fleet/FleetOrchestrationPage.tsx:115, 352`; `A/automations.ts:904-907` | S |
| S4 | AI Tasks: an Org Admin fills in on- or offboarding and the preview is refused (partly known) | `C/aiOperator/StartRecipeForm.tsx:342-349`; `A/aiOperatorTasks.ts:574-581` | S |

## 3. Packages

No two packages change the same file. The text files of one area belong to the package of that area; `settings.json` and `common.json` are needed by several, so new texts there should go in one after the other.

| | Package | Findings | Size | API |
|---|---|---|---|---|
| A | Scripts to read | 1, 16 | M | no |
| B | The service desk's day: dashboard, tickets, ticket settings, timesheet | 3, 2, 18, 22 (tickets, timesheet, `RecordHeader`) | M | one route |
| C | Alerts, monitors, suggestions, policy tabs | 4, 5, 8, 19 | L | no |
| D | The device record and remote tools | 7, 11, 21 (device and remote tools), 22 (device, remote), S1 | M | no |
| E | Network devices and discovery | 6, 21 (Topology on discovery and network device) | M | no |
| F | Reports, audit, patches | 9, 10, 17 | M | no |
| G | The organization record | 12, 13 | S | no |
| H | Menu, header, search, shortcuts, integrations, import, backup tabs | 23, 14, 24, 20 | L | only with decision 5 |
| I | AI, organization settings, small ones | 15, 25, 21 (AI governance, Wisp memory), 22 (approval notice, organization settings), S2, S3, S4 | M | only with decision 6 |

Suggested order: A, B, C, H, then the rest. Only H changes `Sidebar.tsx` and `palettePages.ts`; B and I only read the conditions there.

## 4. Not proven

- Whether the 403 texts look right on screen: only the rendered screens were seen, and only as text.
- Finding 16: what the bulk bar says when some of the ticked scripts are refused.
- Finding 14: which Microsoft 365 cards are on screen depends on server switches. Google shows a calm "not enabled" where it is switched off.
- Activating or assigning a policy with elevation settings is refused to Org Technician and Technician+ (`A/configurationPolicies/assignmentGates.ts:166-184`); whether the page could know before was not worked out.
- "Test wake" in a policy: the server seems to ask devices:execute, the page devices:write (`C/configurationPolicies/featureTabs/WakeStatusPanel.tsx:264`), so the Technician may do it and is not offered it. The command route was not read.
- The number of remote sessions on /analytics links to /remote (`C/analytics/AnalyticsPage.tsx:1037`); what that page shows without remote access was not followed.
- Links from the use of a device group (`C/devices/DeviceGroupUsage.tsx:77`) and from notifications (`C/layout/NotificationCenter.tsx:211`) go to /jobs, which none of the four may open. Whether these people ever receive them was not checked.
- "Ticketing settings" in the empty queue for a person of one organization (`C/tickets/TicketsPage.tsx:1214`): the menu does not offer that page; whether the page refuses was not checked.
- "Change plan" on /settings/plan is shown to everybody where hosted billing runs; whether the billing page lets a Viewer in was not checked.

One raw point was refuted and taken out: organization pickers in the ticket settings do fill for the service desk, because the server gives the names without organizations:read.

## 5. Decisions for the owner

1. **May a person with tickets:write see the names of colleagues?** Recommend yes: names only, for choosing who takes a ticket. Without it the shipped Partner Technician cannot hand one over (2).
2. **Should technicians handle anomalies and edit device details?** The shipped roles may not (7, 8). Recommend: hide the buttons now and decide the roles separately, because devices:write and alerts:write cover much more.
3. **Should a person download the report they ran, and should an Org Admin export the audit trail?** Recommend: allow the download of one's own runs; leave the audit export as it is and say the reason on the button (10).
4. **Org Admins do not have organizations:read.** That closes organization settings, contacts and on- and offboarding for them (22, S4). Recommend: hide now, and decide route by route for the own organization, not by giving the permission to the role.
5. **May an Org Admin read the SQL, Hyper-V and cloud backups of the own organization?** Recommend yes, with the same rule as the other backup pages. First check why these were left out (20).
6. **Who may flag an AI conversation?** Recommend: everybody their own; removing a flag stays with administrators. Until then hide it (25).
7. **Hide or explain?** Recommend one rule: no button, tab, panel or menu entry without the right; a page opened by a link says "no access"; a form whose values are worth reading stays, locked, with one line. Only main buttons of a list stay visible, off, with the reason.
8. **Disaster recovery:** the menu asks backup:read, the server devices:read (`A/dr.ts:61-64`), so readers never find the page. Recommend: keep the menu and decide which permission is meant.
9. **Shortcuts:** a comment in `goToShortcuts.ts` says on purpose that pages without permission stay listed, as the menu would. The menu hides them. Recommend: follow the menu (23).
10. **`canManagePartnerWide`** reads like a right and is not one; it led to finding 24 and parts of 5 and 21. Recommend: always pair it with a permission, through one shared hook.

Defaults taken without asking: "tickets and time only" was read as a custom role with four permissions, as no shipped role fits; for "devices and scripts" both the shipped Technician and a custom role were followed. To keep this branch at one commit, its commit was replaced with each new version.

## 6. What was not looked at

- No browser, no server, no role signed in. No language but English.
- People limited to some sites, and partner people limited to some organizations, only where a component names them. The second sign-in step that many changes ask for was not reviewed.
- Typing an address by hand was checked only here and there, mostly for the service desk.
- Not opened: remote desktop, VNC and proxy viewers; /devices/compare; the inside of the flow editor; the script picker step by step; the import steps after "connect"; package and script import dialogs; the merge, attachment and move dialogs of a ticket; the topology editor; a single AI task; tabs added by extensions; /account/test-approval and /account/inactive.
- Only searched for requests and links: about twenty policy tabs (security, compliance, maintenance, event log, peripherals, warranty, vulnerability, remote access and others), organization settings tab by tab, and the pages marked "gates only" in part 1.
- Administration pages and the pages for quotes, contracts, agreements, invoices and the catalog: none of the four is offered them.

## 7. Private notes

- One private note for the orchestrator: `apps/api/src/routes/partner.ts`
- One private note for the orchestrator: `apps/api/src/routes/officeAddin/bindingsAdmin.ts`
- One private note for the orchestrator: `apps/api/src/routes/huntress.ts`
- One private note for the orchestrator: `apps/api/src/routes/sentinelOne.ts`
