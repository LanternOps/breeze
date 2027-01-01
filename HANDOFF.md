# Second look at the pages before version 1.0: devices, network, customers
## State
Finished

Started from `edf514efbf` (`fix/shared-parts-joined-15`). No product file was changed.

**How it was checked.** By reading the code, page to request to route, with a few scratch tests that are deleted again. **Nothing was run in a browser.** One reviewer then tried to refute all 40 candidates: none fell completely, 14 were narrowed, and the text below is the narrowed one. They are merged into 25 findings; the smallest are left out or named in "Not proven".

**In short.** The pages hold together well: the addresses of the site record, Discovery, the dashboard and the device groups are built with the target's own writer, and the scenarios below mostly pass. What is left has three patterns:
1. Numbers that open a longer list than they count (findings 2, 3, 4, 5, 19).
2. The same action asks or reads differently in list, card and record (6, 7, 9, 20, 21).
3. A state or a text that is not true (1, 8, 10, 24).

`W` = `apps/web/src`, `C` = `apps/web/src/components`, `A` = `apps/api/src`, `EN` = `apps/web/src/locales/en`.

## 1. Pages

"Rules" lists the rules that fail or are only partly met. A rule that is not listed means: no failure found in the files that were read, not proven good. Section 6 says what was not read.

| Page | Rules that fail (finding) | Not applicable | Good enough to leave |
|---|---|---|---|
| /devices | 3 (11), 4 (6, 7), 5 (2), 8 and 9 (6) | none | Filter bar, save as group, export, "all matching", dialogs in the address |
| /devices/[id] | 1 and 6 (2), 4 (25), 5 (2, 17), 12 (18), 15 (24) | none | Every tab link found in the web code lands on a tab that exists; scripts, tickets, peripherals, effective configuration, backup, linked profiles |
| /devices/groups | 2 (14), 4 (14), 5 (5), 11 and 13 (13), 15 (14) | none | Create and edit, delete with its usages, script run on a group |
| /devices/compare (hidden preview) | none found | none | `#ids=` from the list is the form the page reads |
| /devices/posture | 3 (16), 4 (25), keyboard (23) | none | Cards open the devices they count; category and window are in the address |
| /devices/time | 11 (22) | 1 (the page says why it has its own list) | Order and filters are in the address; domain numbers open their rows |
| /devices/unassigned | none found | 1 (a parked device has no record), 6 for the class filter | Shared list, states, holding area |
| /devices/network/[id] | 8 (9), 9 (8, 12), 15 (10) | none | Tabs and settings sections in the address; web page button |
| /discovery | 2 (25), 4 (25), 8 (9) | 6 on the map | Addresses from site, organization and palette all fit; cut lists say so |
| /onedrive | none found | 5 in part | Tile numbers use the list's own query |
| /organizations | 5 (19), 9 (20), keyboard (23), 10 (19) | none | Filters, order, archived and failed states |
| /organizations/[id] | 5 (3, 19), 9 (20, 21) | none | Tickets, documents, contacts, users apart from the findings |
| /sites | none found | none | Device and removed-device numbers open their own sets |
| /sites/[id] | none found | status slot (a site has no status) | The best example in this group: numbers and lists agree. Copy its `subCounts` |
| /fleet | 2 and 4 (25) | none | Numbers without a list have no link, on purpose, and the code says so |
| /partner | 3 (16, its device list) | none | Alert number without a link is on purpose |
| / (dashboard) | none found | 12 (no filters) | Alert, device, group and ticket numbers fit their lists |
| Command palette | 8 (22) | none | Reaches every customer; knows "UDF" and "jobs" |
| Sidebar | 4 (25), 5 (4) | none | Failed counts say so; rail; keyboard |
| Top bar | 4 (25), 5 (4), 15 (1) | none | Switcher keeps the person on a device or organization record |

**Scenarios of section 4, in code, not in a browser**

| | Result |
|---|---|
| S1, S10 | Pass. The document still says "Fails" for S10. |
| S2 | Passes: policies, networks, software, alerts, printers and monitoring open on the site. Custom fields open for the site's organization, because sites have no values of their own. |
| S4 | Passes: "Save as group" opens in place with the filter. |
| S5 | Partly: the policy is applied, but the group's card can go on naming another one (finding 14). |
| S6 | Passes: a group can be a dashboard number that opens the list. The document says "Fails". |
| S7, S8 | Pass: "Run script when online", and Schedule in the same dialog. The document still says "Fails" for S7. |
| S9 | Passes: the printer row has the web page button. |
| S11 | Passes: the page names the organizations with and without an integration and says that a site cannot be chosen. |
| S12 | Partly: group numbers exist, the layout is fixed. |
| S13 | Passes: a group of all customers can be a script target; the deployment half was not checked. |
| S3 | Not checked (software, outside this review). |

## 2. Findings, the worst for a technician's day first

**1. Top bar, bell: an outage looks like an empty inbox.** Rule 15. Size S, web only.
- Sees: when the server answers 403 or 5xx, loaded notifications and the unread number vanish and the panel says "No notifications yet." Expected: the old rows stay, with "could not be refreshed". In an open panel, each refresh (every 30 seconds) also replaces the rows by the loading text.
- Proof: `C/layout/NotificationCenter.tsx:385-388` `if (response.status === 401 || … >= 500) { setNotifications([]); setBeyond(null); return; }`; `:380` `setIsLoading(true)` on every read. Scratch test: one unread row, then a 503: "No notifications yet.", 0 unread.
- Fix with: the sidebar badges, which say "Could not check for alerts"; `LoadErrorState`.
- Files: `NotificationCenter.tsx`, `common.json`.

**2. Devices list and device Overview: "3 open tickets" and "2 critical" open the whole history.** Rules 5, 6. Size M, web; the "open" choice also API.
- Sees: the click opens every ticket or alert of the device, closed ones included, and the person filters again. Expected: the three that were counted. The Overview can also show two alert numbers, because one card counts active and acknowledged and the other only active.
- Proof: `C/devices/DeviceOverviewState.tsx:140-150` `href="#tickets"` (the alert link at `:107-118` is the same); `C/devices/deviceAttentionCounts.tsx:320` `hash="alerts"`, `:335` `hash="tickets"`. The tabs can already read a filter: `C/devices/useTabFilters.ts:9-10` `ticketStatus`, `alertSeverity`. `C/devices/DeviceAlertHistory.tsx:48` offers neither "open" nor "suppressed", though `C/alerts/alertConfig.ts:78` has the latter and suppressed rows are listed. `C/devices/DeviceActivityFeed.tsx:200` reads `status=active` and `:219` counts the rows it got (at most 50).
- Fix with: `#tickets&ticketStatus=group-open` and `#alerts&alertSeverity=…`; one status choice "open"; give the feed the number of the tab.
- Files: the five named files, `DeviceDetails.tsx`, `A/routes/devices/alerts.ts:18` (takes one status only today).

**3. Organization record, Overview: "Open alerts" also opens resolved ones, and the parts of the strip are not links.** Rule 5. Size M, web only.
- Sees: "3 open alerts" opens all alerts except dismissed ones. "12 Offline", "High" and "Awaiting customer" look clickable but open the whole set of the tile; on the site record each part opens its own.
- Proof: `C/organizations/record/OrgOverviewTab.tsx:404` `` `/alerts?orgId=${…}` `` without a status; number: `A/services/orgSummary.ts:170` `status IN ('active','acknowledged')`; list: `A/routes/alerts/alerts.ts:386` `ne(alerts.status, 'dismissed')`. Parts are `<span>` in one link at `:545-566`. (Critical alerts do have a filtered "View all" on the same tab, `:625-635`.) The record's Sites tab also shows the device number as plain text, which `/sites` links: `C/organizations/record/OrgSitesTab.tsx:65-76` passes no `deviceCountHref`, `C/settings/SitesPage.tsx:122` does.
- Fix with: `encodeAlertsHash` as in `W/lib/siteLinks.ts`, and `subCounts` of the site record (`C/sites/record/SiteOverviewTab.tsx:157`).
- Files: `OrgOverviewTab.tsx`, `OrgSitesTab.tsx`, `W/lib/orgLinks.ts`.

**4. Organization switcher and sidebar: the number beside Alerts and Tickets does not open those rows.** Rule 5. Size S, web only (see decision 1).
- Sees: the switcher says "3 critical" in red and opens every alert. The badge "Tickets 4" means my open tickets and opens everybody's; "Alerts 7" means active ones and opens resolved ones too. The badge's tooltip does say what it counts.
- Proof: `C/layout/OrgSwitcherPane.tsx:81-87` `criticalCount`, `C/layout/orgSwitcherDestinations.ts:28-29` `return '/alerts'`; `A/routes/navCounts.ts:27` `eq(alerts.status, 'active')`, `:49` `eq(tickets.assignedTo, auth.user.id)`, against `C/layout/Sidebar.tsx:275, 277` with plain `/alerts` and `/tickets`.
- Fix with: `encodeAlertsHash`; the Mine tab of Tickets.
- Files: `orgSwitcherDestinations.ts`, `OrgSwitcherPane.tsx`, `Sidebar.tsx`.

**5. Device groups: the number on the card is not the list behind it.** Rule 5. Size S, API and web.
- Sees: a static group says "10 devices" and the click opens 9, because removed devices are counted and then hidden. On a group for all customers, with one customer selected, "View devices" opens only that customer's few beside a number for all.
- Proof: `A/routes/groups.ts:473-491` `count(*)` on memberships without a status; `A/services/deviceListQuery/scope.ts:51` `ne(table.status, 'decommissioned')`. Second part: `C/devices/DeviceGroupsPage.tsx:1014` always draws the link, while the name (`:947-950`) and the number (`:972-976`) are text for exactly this reason.
- Fix with: `A/services/orgSummary.ts`, which leaves removed devices out; the page's own condition.
- Files: `groups.ts`, `DeviceGroupsPage.tsx`. Keep the stored membership, so that Restore brings the device back.

**6. Devices list, grid and record ask differently about the same device.** Rules 4, 8, 9. Size M, web only.
- Sees: "End maintenance 1 device?" from a row names nothing; the grid card ends it at once; the record asks with the name. Wake asks in the list only. Where a display name is set, "Reception PC" is clicked and "DESKTOP-7F3K" is asked about or reported.
- Proof: `C/devices/DevicesPage.tsx:161` `ASKED_BY_NAME = new Set(['shutdown', 'decommission', 'permanent-delete'])`: maintenance off, wake, lock and an immediate reboot go the nameless way (`:2006`). Card: `:760`. Record: `C/devices/DeviceActions.tsx:279-283` and `:470-486`. Names: `DevicesPage.tsx:2522-2523` uses `device.hostname` for shut down, remove and an immediate reboot, and toasts at `:814, 823, 839, 877, 938` do too; the record uses `deviceLabelWithHostname` (`C/devices/useDeviceRecordActions.tsx:92`).
- Fix with: the record's questions and `deviceLabelWithHostname` in all three places (decision 2).
- Files: `DevicesPage.tsx`, `bulkActionGating.ts`.

**7. Row menu: a switched-off device in maintenance has no Wake, and "Run script" hides that it waits.** Rules 3, 8. Size S, web only.
- Sees: the record offers Wake for that device, the row does not. For an offline device the row says "Run script" beside "Reboot when online", so the script looks immediate; the record says "Run script when online".
- Proof: `C/devices/list/deviceActions.ts:467` `row.status === 'offline'` reads the stored status, the record the connection. `:412` `recordLabelInRow: true` stands on reboot and is missing on `run-script` (`:432-438`). Scratch test: both labels in one menu; no Wake on a device in maintenance last seen long ago.
- Fix with: the connection fact that Reboot's label already uses.
- Files: `deviceActions.ts`, the test of `DeviceCard`.

**8. Network asset, Delete: the dialog promises what the server refuses.** Rule 9. Size S, web only.
- Sees: the dialog lists "Every network check bound to this asset" as removed too; the person types the name and gets the message `asset_has_retained_network_checks`. Expected: to be told before, with the checks named.
- Proof: `EN/devices.json:3757`; `A/routes/discovery.ts:2288-2298` answers 409 with that code, retired checks included; `deleteAsset` in `C/devices/networkDevice/settings/useNetworkAssetMutations.ts:143-148` has no text for it. Scratch test: the toast is the raw code.
- Fix with: take the line out of the dialog; a `friendly` text in `runAction` that links the monitors from the answer (`monitorIds`).
- Files: `DangerSection.tsx`, `useNetworkAssetMutations.ts`, `devices.json`.

**9. Network asset: "Pause polling" and "Disable SNMP monitoring" are the same thing.** Rules 8, 9. Size S, web only.
- Sees: two entries side by side, one acts at once, one asks. Both only pause and both can be resumed, so the person looks for a difference that does not exist.
- Proof: `useNetworkAssetMutations.ts:182` (`patchSnmp`, called with `{ isActive: false }`) and `:198-206` `disableMonitoring` send the same PATCH; `C/devices/networkDevice/NetworkAssetRowActions.tsx:93-103`; `MonitoringSection.tsx:268-283`.
- Fix with: keep Pause and Resume, drop the other entry and its dialog. It then is gone on Discovery, Network and Printers too.
- Files: the three above, `devices.json`.

**10. Network asset record: "Pending approval: nothing is monitored yet." is not true.** Rule 15. Size S, web only.
- Sees: this banner also on an asset that is polled and listed as such under Network. Somebody approves only to start monitoring, or believes that nothing is watched.
- Proof: `EN/devices.json:3537` and `:3743`; `A/jobs/snmpWorker.ts:1163-1170` chooses by `isActive`, active customer and due time only. An approved asset also returns to pending when its MAC address changes (`A/services/assetApproval.ts:96-104`).
- Fix with: "Pending approval: not in Devices & Assets yet." Only approved assets are listed there.
- Files: `devices.json`, two tests that repeat the sentence.

**11. Devices & Assets: the row of a network asset offers only "View".** Rule 3. Size M, web; perhaps API for pause and approve.
- Sees: under Discovery, Network and Printers the same switch has its web page, monitoring settings and pause in the row. In Devices & Assets and on the site record it has one entry and a detour over the record.
- Proof: `C/devices/list/deviceActions.ts:533-539` `view: { … visibleFor: (row) => row.class === 'network' }` is the only action of that class; the other lists mount `NetworkAssetRowActions`.
- Fix with: `NetworkAssetRowActions` in `DeviceListView`. Check first whether the row carries the SNMP and approval facts.
- Files: `deviceActions.ts`, `DeviceListView.tsx`, `DeviceCard.tsx`.

**12. Network asset record: Approve, Dismiss and Delete are live for a read-only user.** Rule 9. Size S, web only.
- Sees: the button can be pressed and ends in an error, while the row menu in Discovery does not offer it. Expected: the same in both places.
- Proof: `C/devices/networkDevice/NetworkAssetRowActions.tsx:46` and `:105-112` use `mayChange`; `ApprovalBanner.tsx:50-71` and `settings/DangerSection.tsx:123-175` ask nothing.
- Files: `ApprovalBanner.tsx`, `DangerSection.tsx`, `NetworkDeviceDetailPage.tsx`.

**13. Device groups: a group cannot be found by name.** Rules 11, 13. Size M, web only (paging on the server would be API).
- Sees: every group is a tall card on one page with no search and no order; with dozens of groups only the browser's own search helps. Links named after a group open the same unfiltered page.
- Proof: `C/devices/DeviceGroupsPage.tsx:240-260` holds only the owner and the review filter, while the Groups menu on Devices has a search (`C/devices/DeviceGroupMenu.tsx:349-360`) and the API takes `search` (`A/routes/groups.ts:456-459`). `C/devices/DeviceGroupUsage.tsx:69` `href={() => "/devices/groups"}`, although the page reads `#edit=<id>` (`DeviceGroupsPage.tsx:466-478`), once, on load.
- Fix with: `SearchBox` and the shared pager; later `ObjectList`. Changing the link alone is not enough, because it stands in a dialog on that very page.
- Files: `DeviceGroupsPage.tsx`, `DeviceGroupUsage.tsx`.

**14. Device groups: the configuration policy on the card misleads.** Rules 2, 4, 15. Size M, web and API.
- Sees: a group with two policies names one; after applying a second the message says applied and the card can still name the first. The picker offers at most 100, also inactive ones, and is simply empty when the read fails.
- Proof: `A/routes/groups.ts:565-569` keeps the first active one; `DeviceGroupsPage.tsx:410` `/configuration-policies?limit=100`, where neither a bad answer nor the catch at `:415` says anything. Labels say "Policy" alone, which the Names table retires.
- Fix with: `C/sites/record/SitePoliciesTab.tsx:106`, which reads active policies page by page.
- Files: `groups.ts`, `DeviceGroupsPage.tsx`, `devices.json`.

**15. Devices list against Discovery: one asset, two sets of status words.** Rule 4. Size S, web only. The mildest finding here.
- Sees: "Online / Offline / Unknown" in Devices & Assets, "Responding / Not responding / Unverified" in Discovery, Network and the record, for the same value. The states agree, only the words do not.
- Proof: `C/devices/list/deviceColumnCells.tsx:256-261` against `EN/devices.json:3546-3547`. The mapping itself is deliberate (`A/services/assetReachability.ts:263-267`), the wording is a choice (decision 5).
- Files: `deviceColumnCells.tsx`, `DeviceCard.tsx`.

**16. Lists of devices in Posture, CIS checks, monitors and Partner offer two actions, the others all.** Rules 1, 3. Size M, web only.
- Sees: in OneDrive and the security lists the row has Connect, reboot, maintenance and the rest; in these lists only Run script and Deploy software. To connect, the person opens the record first.
- Proof: `C/devices/useListDeviceActions.tsx:64-69`, used by `FleetPostureDrillDown.tsx`, `FleetPostureScanList.tsx`, `CisCheckDevices.tsx`, `MonitorDevicesList.tsx`, `PartnerDevices.tsx`. The rule's own text: "A device row in a compliance table offers Connect and Run script." `C/fleet/FindingMembersList.tsx:50` passes no handlers at all.
- Fix with: `HostedDeviceList`; example `C/onedrive/OneDriveFleetPage.tsx`.
- Files: the named lists.

**17. Device record, Monitoring: the badge counts something the tab does not show.** Rule 5. Size M, API and web.
- Sees: a "1" while no row in the tab has a problem, or a monitor in breach without any badge. Expected: the number of problem rows.
- Proof: `A/routes/devices/tabCounts.ts:146-154` counts service and process checks with `r.status !== 'running'`; `C/devices/DeviceMonitoringTab.tsx:69` lists `/devices/:id/monitors`. The tab's tooltip (`DeviceDetails.tsx:561-567`) still describes the old content.
- Fix with: the resolver of `/devices/:id/monitors` (decision 4).
- Files: `tabCounts.ts`, `DeviceDetails.tsx`, `devices.json`.

**18. Device record: filters in Activities, Change history and Event log are lost on reload.** Rule 12. Size M, web only.
- Sees: errors of one evening are filtered, the page is reloaded or the address is sent to a colleague, and everything is back. Alerts and Tickets on the same record keep their filters.
- Proof: `C/devices/DeviceEventLogViewer.tsx:255-260`, `DeviceChangeHistoryTab.tsx:214-215` and `DeviceLogsTab.tsx:157-166` hold them in `useState`; `useTabFilters.ts` has no entry for them. A linked source and time of the event log do survive until somebody changes the filter.
- Fix with: `useTabFilters`; example `DeviceAlertHistory.tsx`.
- Files: the three tabs, `useTabFilters.ts`.

**19. Organizations: three chips open a place where the problem is not visible.** Rules 5, 10. Size S; a contacts filter M with API.
- Sees: "4 overdue invoices" opens the whole billing tab, contracts first. "Invitations not accepted" opens all contacts, which can be filtered by site and role but not by this. "Billing address" opens the General settings instead of Billing.
- Proof: `W/lib/orgReadiness.ts:151-154` and `:158-181`; the invoices part already reads a filter from the address (`C/billing/InvoicesPage.tsx:141-146`); the header of the record uses `#billing` for the same gap (`C/organizations/record/OrgRecordHeader.tsx:259`); contacts filters: `C/settings/ContactsCard.tsx:210-214`.
- Files: `orgReadiness.ts`, `OrgOverviewTab.tsx:477`, `OrgBillingTab.tsx`.

**20. Organizations: the same action tells two different stories.** Rule 9. Size M, web only.
- Sees: restoring from the list says that agents must be enrolled again and that a suspended customer stays suspended; from the record it only says "was restored", and the customer's devices stay silent. Importing organizations that all exist gives a green "0 imported, 3 skipped", importing contacts warns "Nothing imported".
- Proof: `C/organizations/board/OrganizationsBoardPage.tsx:470-473` against `C/organizations/record/OrganizationRecordPage.tsx:321-330`, same request. `C/organizations/BulkOrgImport.tsx:218-223` `type: 'success'` against `BulkContactImport.tsx:281-291`, whose comment calls green "exactly backwards".
- Fix with: one restore helper for both; the contact import as the example.
- Files: the four named files.

**21. Organization record, Tickets: "New ticket" although tickets are run in an external system.** Rule 9. Size S, web only.
- Sees: with service management set to external the organizations list and the alerts hide it, this tab offers it. Somebody writes a ticket where nobody looks.
- Proof: `C/organizations/record/OrgTicketsTab.tsx:214` checks only `can('tickets', 'write')`; `OrganizationsBoardPage.tsx:510` `mode === 'native' && …`; `C/alerts/AlertDetails.tsx:92`. `C/tickets/TicketsPage.tsx:162, 1116` has the same gap.
- Files: `OrgTicketsTab.tsx`, `OrganizationRecordPage.tsx`; `TicketsPage.tsx` belongs to another review.

**22. Palette and Recent: two entries do less than they say.** Rules 8, 11. Size S, web only.
- Sees: "New device, Add a device to your fleet" only opens the list, while everywhere else the dialog opens. Time Sync never appears under Recent, its neighbours do.
- Proof: `C/layout/CommandPalette.tsx:196` `href: '/devices'` against `C/dashboard/KpiStrip.tsx:103` `/devices#add-device`. `W/stores/recentsStore.ts:69` `DEVICE_STATIC_SUBPAGES` lacks `/devices/time`, which then counts as a device record. Scratch test over all files in `pages/devices`: time is the only one not recorded. The same set is written by hand in `orgSwitch.ts`, `orgSwitcherDestinations.ts` and here.
- Fix with: the dialog's address (also try it while standing on Devices); one shared set.
- Files: `CommandPalette.tsx`, `recentsStore.ts`.

**23. Import and Posture: controls for the mouse only.** Rule 13, keyboard. Size S, web only.
- Sees: with the keyboard no file can be chosen for the import of organizations, contacts or custom fields, so it cannot start. In Posture a product row opens its devices only on a click.
- Proof: `C/organizations/BulkOrgImport.tsx:275-297`, `BulkContactImport.tsx:361-383`, `C/devices/CustomFieldDefinitionImportStep.tsx:315-332`, `CustomFieldValueImportStep.tsx:522-539`: a `<div onClick>` and an input with `className="hidden"`. `C/devices/FleetPostureReport.tsx:636-640` `<tr … onClick={onToggle}>`. Scratch test: no focusable element in the row.
- Fix with: `C/settings/PartnerBrandingTab.tsx:213-219` (label and `sr-only` input) as one shared file field; a button with `aria-expanded`, as the cards on the same page.
- Files: the five named files.

**24. Device record, Anomalies and Playbooks: answers to another question.** Rule 15. Size S, web only.
- Sees: under "Recently closed" and "All" an empty list says "No open anomalies" and that all is within baseline. Lists of playbook runs (50), operator tasks (50) and anomalies (25) stop without saying so.
- Proof: `C/devices/DeviceAnomaliesPanel.tsx:274-277` prints `noOpenAnomalies` whatever the filter is; limits at `:61`, `DevicePlaybookHistory.tsx:214`, `C/aiOperator/OperatorTaskActivityFeed.tsx:31`.
- Fix with: one text per filter; the "newest shown" line of `C/devices/DevicePeripheralsTab.tsx:201`.
- Files: the three named files, `devices.json`.

**25. Several pages: one thing with two names, and names that are not links.** Rules 2, 4. Size S, web only.
- Sees: words change on the way from page to page, so the person wonders whether it is the same thing. Some names cannot be clicked where others can.
- Proof, names:
  - "Removed" is the status (`EN/devices.json:2095`), but billing, isolation and vendor updates of the same device say "decommissioned" (`:724`, `:5477`, `:5511`; `EN/patches.json:642, 651`).
  - "Network map" on the site and the organization opens a tab "Topology" (`EN/discovery.json`, `siteJumpOffs.networkMap` and `tabs.topology`).
  - "Ack" in the row, "Acknowledge" in the bulk bar and dialog of the same list (`C/discovery/NetworkChangeList.tsx:166`).
  - "Activity Log" in the account menu opens "Audit Trail" (`C/layout/Header.tsx:741-746`).
  - Software Inventory and Software Policies both have the browser title "Software" (`EN/pages.json:166-167`), so Recent shows it twice.
  - "Deployments" on /fleet counts the active ones only (`C/fleet/FleetOrchestrationPage.tsx:389-396`).
- Proof, links: the linked device of a network change is text and its type reads `access_point` (`C/discovery/NetworkChangeDetailModal.tsx:171, 175`); the organization of a finding is text (`C/fleet/FindingDrawer.tsx:204`, `FindingsFeed.tsx:424-428`).
- Fix with: `EntityLink`, `typeConfig`, and the word that the sidebar or the status uses.

## 3. Proposed packages

No component, store, library or route file stands in two packages. **The one exception is the locale files**: `devices.json` and `common.json` (in every language) are needed by several. Each package adds or changes only its own keys; merge one after the other.

| Package | Findings | Files | Size |
|---|---|---|---|
| P1 Shell | 1, 4, 22, and "Activity Log" and the browser titles of 25 | `NotificationCenter`, `OrgSwitcherPane`, `orgSwitcherDestinations`, `Sidebar`, `CommandPalette`, `recentsStore`, `Header`, `pages.json` | M |
| P2 Device record | 2, 17, 18, 24 | `DeviceOverviewState`, `deviceAttentionCounts`, `DeviceDetails`, `DeviceAlertHistory`, `DeviceActivityFeed`, `DeviceEventLogViewer`, `DeviceChangeHistoryTab`, `DeviceLogsTab`, `useTabFilters`, `DeviceAnomaliesPanel`, `DevicePlaybookHistory`, `OperatorTaskActivityFeed`, `tabCounts.ts`, `devices/alerts.ts` | L, can be split: 2 and 17 first, then 18 and 24 |
| P3 Network assets | 8, 9, 10, 12, and the network parts of 25 | `DangerSection`, `useNetworkAssetMutations`, `MonitoringSection`, `NetworkAssetRowActions`, `ApprovalBanner`, `NetworkDeviceDetailPage`, `NetworkChangeList`, `NetworkChangeDetailModal`, `discovery.json` | M |
| P4 Devices list actions | 6, 7, 11, 15 | `DevicesPage`, `bulkActionGating`, `list/deviceActions`, `DeviceListView`, `DeviceCard`, `deviceColumnCells` | M to L. After P3, because 11 uses `NetworkAssetRowActions` |
| P5 Device groups | 5, 13, 14 | `DeviceGroupsPage`, `DeviceGroupUsage`, `groups.ts` | M |
| P6 Organization records | 3, 19, 21, and the restore part of 20 | `OrgOverviewTab`, `OrgSitesTab`, `OrgBillingTab`, `OrgTicketsTab`, `OrganizationRecordPage`, `OrganizationsBoardPage`, `orgReadiness`, `orgLinks` | M |
| P7 Imports and keyboard | 23, and the import part of 20 | `BulkOrgImport`, `BulkContactImport`, the two custom field steps, `FleetPostureReport`, one new shared file field | S |
| P8 Lists in reports | 16, and the /fleet parts of 25 | `useListDeviceActions`, `FleetPostureDrillDown`, `FleetPostureScanList`, `CisCheckDevices`, `MonitorDevicesList`, `PartnerDevices`, `FindingMembersList`, `FindingDrawer`, `FindingsFeed`, `FleetOrchestrationPage` | M |
| P9 "Removed" | the first point of 25 | `devices.json`, `patches.json` only. Last, when the others are merged | S |

Before 1.0 I would take P1, P3, P5, P6 and P7 first: small or middle size, and each ends a wrong number, a false text or a blocked task. P9 touches `patches.json`, which the running work on the patch tab may also change.

## 4. Not proven

These did not go through the refuting review.

- The device total in the organization switcher may be higher than the list, where Quick Support or unassigned devices exist (`orgSummary.ts` leaves out only removed ones). Needs such a device.
- Notifications without a target are drawn as buttons that do nothing. Needs a stored one.
- /fleet "Automations" counts `/automations` and opens `/jobs`. Needs both totals with Flows switched on.
- "Open in Devices" from a list that stands on Network or All may open agents only (`DeviceListView.tsx:444-457` writes no class). Needs a list that offers both.
- "Deploy software" from a grid card leaves the organization out (`DevicesPage.tsx:902`). Needs a run with all organizations selected.
- The Operator tasks badge counts live tasks, the tab lists all. Needs a device with finished tasks.
- Site record, baselines number against its list: the API query was not read.
- Invited portal users without a contact may be missing from Contacts altogether.
- "Alert rules" in the palette: the quick action opens Configuration policies, the page entry Monitors. The action does say where it goes, so the harm is unclear.
- More names that differ between menu and page title: Messages and "Endpoint Messages", PAM and "Privileged Access", Time Sync and "Time synchronization", Event Logs and "Logs", Peripherals and "Peripheral Control". The palette finds both.
- /devices/time has no breadcrumb, /devices/posture has one (`pages/devices/posture.astro:8`). Whether anybody misses it is open.
- Width of 390 px: only a browser shows it, and none was used.

## 5. Decisions for the owner

1. **What should the sidebar numbers open?** The menu entry opens the page, the badge counts a part. Recommendation: Alerts opens on open alerts (active and acknowledged), and the badge counts the same; the Tickets entry opens the Mine tab when its badge has a number.
2. **Should Wake and End maintenance ask for one device?** Recommendation: Wake never, End maintenance with the device's name, the same in row, card and record. Several devices keep their question.
3. **Should a removed device keep its place in a static group?** Recommendation: yes, so that Restore brings it back, but it is counted and listed nowhere.
4. **What does the Monitoring badge count?** Recommendation: enabled monitors with a problem, as the tab lists them. Services watched through software policies get a row in the tab or leave the badge.
5. **Which status words for a network asset in Devices & Assets?** Recommendation: the words of Discovery in the cell, the filter stays common. "Leave it" is defensible too.
6. **"Network map" or "Topology"?** Recommendation: "Network map", in the tab too.
7. **Short or full set of actions in report lists?** Recommendation: the full set through `HostedDeviceList`; at least add Connect.
8. **Should an asset with only retired checks be deletable?** Today it is refused. Recommendation: fix the texts now (finding 8), and decide later about the API.
9. **Same links on the organization and the site record?** The organization lacks Network monitoring, baselines and network changes, the site lacks Device Backup. No reason is written down. Recommendation: add the three to the organization after 1.0.
10. **The "Today" column of section 4 in `ui-coherence.md`** is out of date for S4, S6, S7, S10, S12 and S13. Recommendation: run them once in a browser, then update it.

## 6. What was not looked at

- **Nothing in a browser**: no width, no contrast, no real data, no speed.
- By order: the vulnerability, patch and software tabs of a device, and everything listed as known.
- **Device record, not opened or only searched for links and limits**: threat protection panels (EDR), storage and cleanup, boot performance, IP history, hardware, connections, performance graphs, restore points, details, asset record, warranty, tags, reliability, physical placement, earlier chats, active sessions, force reboot, topology tab. Partly read: backup, activities, event log, change history, OneDrive, workloads, effective configuration, linked profiles.
- **Devices and groups**: saved filters that were not converted, the deploy keys panel, the export code, the confirm part of the group menu.
- **Network**: the old topology map; partly the topology inspector, baselines, circuits and placement, manual linking, thresholds. About a third of /devices/compare was read.
- **Customers**: trust center, merge dialog, member role dialog, the forms for a site and an organization, both import preview tables, the bodies of contracts, quotes and agreements, the audit log viewer, all Pax8 parts. Partly read: contacts, key dates, archive dialog, invoices.
- **Dashboard, /fleet and shell**: small chart parts, the finding drawer, evidence, fix picker and run progress (links only), dismiss dialog, finding members; parts of the sidebar and the top bar. Security and patch numbers on the dashboard were compared only by status and population.
- Only the English texts were read, no other language.
