## State

Finished

# Pages with thousands of rows and two hundred customers

Read on `origin/fix/shared-parts-joined-63` (`a99969190`). No product file is changed in this branch.
`W/` = `apps/web/src/components/`, `L/` = `apps/web/src/`, `A/` = `apps/api/src/`.

## How it was checked

- A second set of made-up answers on the stage of `e2e-tests/narrow-windows`, paged as the routes page: 200 organizations, up to 15 sites each, 5,000 devices (200 of them, one per organization, have the same name, `FRONTDESK-01`), 3,000 open alerts, 1,200 tickets, 400 scripts, 150 policies, 90 groups, 60 people, 800 invoices, 300 catalog items.
- The built web app in Chromium. About 110 addresses at 1280 and 360 px with "All organizations"; 40 of them (daily work, billing, reports, first settings) again with one organization selected.
- "Seen" = met in the browser. "Read" = found in the code only.
- "Tried" = the repair was built, seen to work, and taken out again. The type check and the tests were **not** run on any repair.
- Times are from press to picture with the CPU slowed down four times. They are single runs; repeats of the same press differed by a few hundred milliseconds.

**In general it holds.** No page was wider than its window. The lists people select from have numbered pages and a total. The weak places are the choices inside forms, and names.

## The large answers: how to run a page with them

1. They are in `e2e-tests/narrow-windows/large/`: `answers.ts` (the data, paged as the routes page), `stage.ts` (puts them under a page), `walk.ts` (rows, long choices, width, errors, picture), `speed.ts` (press to picture on a CPU four times slower). Take the folder into your tree without a merge: `git checkout origin/handoff/cloud-look-a-large-company -- e2e-tests/narrow-windows/large`, and do not commit it with your repair.
2. Build and serve: `pnpm --filter @breeze/web build`, then in `e2e-tests/` (after `npm ci`) `HOST=127.0.0.1 PORT=14399 node ../apps/web/dist/server/entry.mjs`. Build again after every change. Where Playwright's own browser is missing, set `E2E_CHROMIUM_PATH`.
3. One page: `npx tsx narrow-windows/large/walk.ts /devices all 1280,360` (`all` = all organizations, `one` = one). Pictures: `e2e-tests/test-results/large/`. Times: `npx tsx narrow-windows/large/speed.ts '^groups$'`, with nothing else running.
4. For a press of your own: `const s = await stage(page, { allOrgs: true }); await page.goto(path); await settled(page, s);`, then Playwright as usual. `s.unanswered` names the requests that have no answer; those got an empty list. Search for `FRONTDESK-01` to get 200 devices of the same name.
5. `GET /devices/options` here already sends `orgId`, which the real route does not do yet. So a green picker on this stage does not show that the route was repaired; that needs a test of the route.

## The worst first

### 1. A script can be run on the wrong customer's computer, because the devices to choose from look the same (seen)

With "All organizations", run a script that belongs to all customers and search for `FRONTDESK-01`. The window shows 100 rows that all read "FRONTDESK-01, Windows, Online". No customer and no site is named. The question before the run gives only the number of devices.

- `W/filters/DeviceOptionPicker.tsx:148-168`: the row shows name and system. The site appears only with `showSite`, which one of the 18 files that use the picker sets (`DeviceCompare`).
- The picker cannot name the customer: `packages/shared/src/types/deviceOptions.ts:1` and `publicOption` in `A/routes/devices/options.ts:75` carry no organization.
- `W/scripts/ScriptExecutionModal.tsx:1085`: the site choice lists the sites of all customers by name only: "Archive, Archive, Archive …".
- `W/scripts/ScriptExecutionModal.tsx:1256`: the question names no customer.
- The same picker without customer was seen in the security scan (`W/security/SecurityScanManager.tsx:269`).

**Smallest repair:** add `orgId` to the option in the type and the route; with "All organizations" the picker shows "customer · site · system" under the name. **Tried in the web part** (the made-up answer already carried `orgId`; the route was not changed): 100 rows, 100 different texts, at 1280 px. Then name the customer in the site choice, and in the question when one device is chosen ("… on FRONTDESK-01 of …"); these two were not tried.

### 2. "Test device" of a script: 2,251 entries, no search, no customer, and a silent end (seen)

`W/scripts/ScriptTestRunner.tsx:98,182,557`. One plain choice holds every device. 200 entries read "FRONTDESK-01". It reads at most 1,000 devices for each system. It knows when it stopped there (`truncated`, line 197) and never says so. The first key in the script form takes about 1 second.

**Smallest repair:** the customer behind the name (**tried**: "FRONTDESK-01 · customer"), and a sentence when `truncated` is set (not tried). **Better:** `DeviceOptionPicker` in place of the choice; it has search and "Load more".

### 3. "Test on a device" of a monitor offers 500 of 5,000 devices and does not say so (seen)

`W/monitoring/MonitorEditor.tsx:257-265` reads `/devices` without a limit and returns `truncated: false` as a fixed value. There is no search and no customer. None of the 200 `FRONTDESK-01` could be chosen.

**Smallest repair, tried:** `truncated: Boolean(body?.pagination?.nextCursor)`. The page then says "Only the first 500 entries are listed." That is honest, but the other 4,500 still cannot be chosen. **Better:** `DeviceOptionPicker`, as in 2.

### 4. The device groups page hardly answers when a group is large (seen)

`W/devices/StaticGroupMembers.tsx:96` draws every member of every group made by hand, each with a link and menus. With one group of 640 devices the page drew 1,011 members. "Create group" took 3.8 to 3.9 seconds. "Select all" did not answer within 6 seconds in two runs.

| Members drawn for each group | Create group | Select all |
|---|---|---|
| all | 3.8–3.9 s | over 6 s |
| first 50 (**tried**) | 2.6 s | 1.6 s |
| first 5 (**tried**) | 0.9 s | 0.9 s |

**Smallest repair:** draw the members only after a press on "Show members", as the groups with rules do. A limit of 50 is not enough when there are many groups.

### 5. Two customers with the same beginning look the same where the customer is chosen (seen)

`W/layout/OrgSwitcher.tsx:312`, `W/layout/OrgSwitcherPane.tsx:105`. "Association of Independent Municipal Waterworks, Northern Region" and "…, Southern Region" both read "Association of Independent …", in the list and in the head beside it. There is no title to hover. At 360 px it is the same. A person then works in the wrong customer.

**Smallest repair, tried at 1280 and 360 px:** let the whole name wrap: `min-w-0 text-left font-medium wrap-anywhere` in place of `truncate font-medium`, and `wrap-anywhere` in place of `truncate` in the pane. **Two lines (`line-clamp-2`) are not enough at 1280 px:** both names then end in "Municipal Waterworks,…".

### 6. The search window shows 5 of 200 and says nothing (seen)

`W/layout/CommandPalette.tsx:744,773`, `A/routes/search.ts:195`. "frontdesk" gives five devices. Nothing says that there are more, and nothing leads to the list. A person whose customer is not among the five thinks that the device does not exist. At 360 px the device name is cut as well ("FRONTDESK…").

The name of a customer has its own problem. The first customer's own pages (Contacts, Sites, …) fill the window, and the second customer is below the edge.

**Smallest repair:** the route says for each kind whether there is more; the window then adds a last row "All devices matching 'frontdesk'", which opens the list with that search. Show the pages of a customer only when one customer matches. Not tried, because the route has to change.

### 7. "Needs attention" on the dashboard shows the newest alerts, not the worst (seen)

`W/dashboard/DashboardPage.tsx:61` asks for the six newest open alerts. `A/routes/alerts/alerts.ts:532` sorts by time only. With 425 critical alerts open, the card held low and informational ones, and some that somebody had already acknowledged.

**Smallest repair, tried:** `&severity=critical,high` in that address; the route already takes a list. The card then held only critical and high alerts, and its number became "6 of 852". Two things to do with it: "View all" and the number must open the same selection, and with no critical or high alert open the card needs the old request, or it is empty while medium alerts are open.

### 8. 200 customers in a choice without a search (some seen open, the others read)

47 places use the browser's own choice for the customer. `W/billing/shared/OrgCombobox.tsx` already has a search, says when it stops at 50, and is used in six places.

A person meets these most often:

- `W/tickets/CreateTicketPage.tsx:379`
- `W/billing/InvoicesPage.tsx:810`, `W/billing/quotes/QuotesPage.tsx:546`, `W/contracts/ContractEditor.tsx:1267`
- `W/scripts/ScriptForm.tsx:857`, `W/scripts/ScriptTarget.tsx:42`
- `W/configurationPolicies/ConfigPolicyList.tsx:390`, `W/configurationPolicies/page/CopyPolicyDialog.tsx:198`
- `W/software/deploymentWizard/OrganizationStep.tsx:76`
- `W/shared/NewRecordOrgField.tsx:45`, which several "new" forms share

The others are in package E. `/devices/time` has a plain choice of 1,602 sites (seen).

**Smallest repair:** `OrgCombobox` in the places above first. Not tried.

### 9. Long customer names in lists (seen)

- **Cut so that the rest is missing:** devices (`W/devices/list/deviceColumnCells.tsx:191`; a title exists, but a phone has no hover) and the cards at 360 px; alerts, where the column is at most 140 px wide (`W/alerts/AlertList.tsx:430`: "Highland Archit…"); "Fleet Status" on the dashboard; tickets.
- **Pushing other columns away at 1280 px:** in devices the Status column is scrolled out of sight behind "Connect", so nobody sees online or offline. In scripts, Language is hidden under "Run" (`W/scripts/ScriptList.tsx:221`, the label of the customer does not shrink). In sites the address wraps to four lines (`W/settings/SitesPage.tsx`).

**Smallest repair:** let the name wrap to two lines in the cards; give the customer in scripts and sites a largest width as in devices; put Status before the customer in devices. Not tried. Two lines do not separate every pair of names, see 5.

### 10. 200 rows on a page (seen)

With 50 rows every press that was measured answered in less than 1.1 seconds. With 200 rows:

| Press | Time |
|---|---|
| Organizations, sort | 2.6 s |
| Devices, select all on the page | 2.1 s |
| Scripts, select all on the page | 1.8 s |
| Organizations, type in the search | 1.2 s |

Two are over two seconds. **Smallest repair:** keep a row that did not change from being drawn again. Not tried. An organization row is also about 320 px high in my data, so 50 rows are 16,000 px; part of that comes from the made-up badges.

### 11. Lists that end silently (read, not seen)

- `W/wisp/wispEntitySources.ts:61-77`, `W/wisp/WispEntityPicker.tsx:131`: quotes, invoices, contracts, sites and alerts are searched only in the first 50. For an invoice after that the window says "No matches.", which is not true. The rows name no customer. **Repair:** pass the search on where the route takes one; otherwise say "Searched in the newest 50".
- `W/deliverables/useContractOptions.ts:16`, `W/deliverables/ApplyTemplateModal.tsx:92`: the first 100 contracts of a customer.
- `W/devices/networkDevice/LinkManuallyControl.tsx:44`: the first 500 devices of a site, without a search.
- `W/devices/ManualAssetModal.tsx:199`: asks for 200 contacts, the route gives 100, and 20 are shown. The search looks only in those 100. The ticket form says it well: "Up to 100 organization contacts are listed."
- `W/devices/FilterValueEditor.tsx:314`: 50 programs in the filter, without a word that there are more.

### 12. Numbers in two forms (seen)

The same page writes "3000" and "3,000". Examples: alerts ("25 of 3000" beside "1–25 of 3,000", `W/alerts/AlertsSummary.tsx:97`), "3622/5000 online" (`W/dashboard/FleetStatusCard.tsx:97`), the numbers on the patches page ("9630 of 12630"), the tabs of tickets ("1200"), drafts of quotes ("12345"), "1284 devices" in policies. **Repair:** `formatNumber` from `L/lib/i18n/format`. Not tried.

At 360 px the dashboard tile reads "Patch complian…" and its note is cut too.

## What is good and should stay

- The switcher offers all 200 and its search also finds a name in Cyrillic letters.
- Devices: "Select all on this page" and "Select all 5,000 matching" are two things. Alerts: "Select the newest 100 of 3,000 matching". Tickets: "Select all 100 shown".
- "Deploy software" from the device list hands over the whole selection (read).
- The targets of a policy: "Only the first 50 are listed. Search to find the others." Security scans say it in the same way.
- The run window says how many devices its status filter leaves out.
- Amounts with nine digits fit at both widths.

## Packages (no file is in two of them)

| | What | Files | Findings |
|---|---|---|---|
| **A** | The device that is chosen says whose it is | `packages/shared/src/types/deviceOptions.ts`, `A/routes/devices/options.ts`, `W/filters/DeviceOptionPicker.tsx`, `W/scripts/ScriptExecutionModal.tsx`, `W/scripts/ScriptTestRunner.tsx`, `W/monitoring/MonitorEditor.tsx` | 1, 2, 3 |
| **B** | Find and tell apart customers | `W/layout/OrgSwitcher.tsx`, `W/layout/OrgSwitcherPane.tsx`, `W/layout/CommandPalette.tsx`, `A/routes/search.ts` | 5, 6 |
| **C** | Large groups | `W/devices/StaticGroupMembers.tsx`, `W/devices/DeviceGroupsPage.tsx` | 4 |
| **D** | Dashboard | `W/dashboard/*` | 7, 12 and the names in "Fleet Status" |
| **E** | Customer choice with a search | the files below | 8, and the contacts in `ManualAssetModal` from 11 |
| **F** | Columns, names and numbers in lists | `W/devices/list/*`, `W/alerts/AlertList.tsx`, `W/alerts/AlertsSummary.tsx`, `W/scripts/ScriptList.tsx`, `W/settings/SitesPage.tsx`, the lists of tickets, patches and organizations | 9, 10, 12 |
| **G** | Silent ends | `W/wisp/wispEntitySources.ts`, `W/wisp/WispEntityPicker.tsx`, `W/deliverables/useContractOptions.ts`, `W/deliverables/ApplyTemplateModal.tsx`, `W/devices/networkDevice/LinkManuallyControl.tsx`, `W/devices/FilterValueEditor.tsx` | 11 |

A, B and C first. The numbers of 12 in quotes (`W/billing/quotes/QuotesPage.tsx`) and policies (`W/configurationPolicies/ConfigPolicyList.tsx`) belong to E, because E changes those files.

**Files of E**, under `W/`, besides the ones in 8 (found by a search in the code; each needs a look, because some show only a part of the customers):

- `settings/`: `TicketRoutingTestPanel:118`, `SiteModals:143`, `RoleOwnerScopeField:88`, `EnrollmentKeyManager:776`, `GmailMailboxCard:599`, `TicketFormsCard:598`, `TenantVariablesPage:658`, `BusinessHoursForm:144`, `orgDomains/OrgDomainsTab:450`, `InboundEmailCard:265`, `TicketRoutingRuleDrawer:236`, `WispMemoryPage:302`, `CatalogItemEditorDrawer:1249`, `CustomFieldsPage:747`
- `agreements/`: `SendAgreementDialog:594`, `RecordSignedAgreementDialog:375`, `TemplatesPage:443`
- `clientAi/`: `TemplatesTab:593`, `UsageTab:243`, `SessionsTab:392`
- `devices/`: `ManualAssetModal:463`, `DeviceGroupFormDialog:785`
- `security/`: `TrendsPage:296`, `detectionRules/CreateRuleSetForm:147`, `sweeps/SweepDialog:392`, `threats/FindingList:147`
- `pam/`: `PamRequestFilters:102`, `PamRuleModal:623`
- Others: `billing/BillablesExportCard:96`, `tickets/InboundReviewQueue:274`, `flows/FlowRunDialog:174`, `fleetDesign/FleetDesignPage:516`, `integrations/EdrTenantMapping:312`, `dnsSecurity/AddDnsIntegrationModal:228`, `peripherals/PeripheralPolicyForm:312`, `remote/QuickSupportPage:715`, `analytics/SLAEmptyState:157`

## What was not reached

- **Opened, but with few or no rows,** because I wrote no large answers for them: the list of reports, software policies, a contract, correlations, incidents, network discovery and monitoring, printers, user risk, CIS, DNS, peripherals, sensitive data, EDR, access reviews, logs, ticket import, AI runs, device posture, security trends, AI usage. Nothing here says that they are good.
- `/devices/compare` and `/c2c` drew almost nothing on the stage and were not examined.
- With one organization selected: the remaining settings, security, backup and integration pages.
- Windows at 360 px: only the switcher, the search, the run window, the selection in alerts, and the new ticket.
- The forms for a new invoice, quote and contract, the steps of the software wizard after the customer, and the schedule window of a script were not filled in.
- Charts were opened, but not examined with large series. Maps were not examined.
- "All 5,000 matching" was pressed in devices, but no action was started with it.
- Languages other than English, the dark theme, and a screen reader.

## Second look

Read on `origin/fix/shared-parts-joined-65` (`feb4df610b`), same stage, same words: "seen", "read", "tried". No product file is changed. Three repairs were built, seen to work, and taken out again: 1, 2 and 10. With them the 269 tests of `InvoiceEditor*`, `DeploymentWizard*` and `AccessReviewList*` were run: two failed only because the test browser has no `scrollIntoView`; with `scrollIntoView?.(…)` the file of these two passes. No type check was run on them.

The times here are on a CPU that is **not** slowed down, from the address to a quiet page, single runs.

**In general this half holds too.** No page opened here was wider than its window at 1280 or 360 px. One organization with 1,500 devices, 40 sites and 300 people (`FIRST_ORG_DEVICES=1500`) is the best part: devices, sites, contacts and people have pages and true totals.

### S1. A draft invoice with many time entries hardly opens (seen, tried)

A customer with 2,000 time entries gets a draft with 2,000 lines, one per entry. That draft opens in the editor.

| Lines | 100 | 400 | 1,000 | 2,000 |
|---|---|---|---|---|
| Time | 1.3 s | 2.2 s | 13 s | **64 s** |

- `W/billing/InvoiceEditor.tsx:1204-1209`: every row sets the height of its description box and reads it back, one after the other. So the browser lays out the whole page once per row. In the profile of 600 lines this one function takes most of the time.

**Smallest repair:** collect the boxes of all rows and measure them together: first all to `auto`, then read all heights, then write all. **Tried: 2,000 lines open in 3.3 s.** It is about ten lines. The page is then still 266,000 px long; pages of 50 or 100 lines are the next step, not tried.

A quote has the same pattern (`W/billing/quotes/QuoteLineRows.tsx:908-915`, and `:276`). 300 lines opened in 3.4 s; an earlier run with them was not quiet after 20 s. Give it the same repair.

### S2. In the software wizard "Next" seems to do nothing (seen, tried)

One organization with 640 devices: open "Deploy", go to "Select Targets", tick the whole list and "Select all 640 matching", press "Next". Nothing changes on the screen, however often one presses.

- The reason is written, but below the list: 3,256 px down in a window of 800 px (`W/software/DeploymentWizard.tsx:1843-1854`). The comment there says it stands beside "Next", but "Next" stays at the bottom of the window and the text does not.
- The text says: choose "Add to deployment". That button is off, because it takes up to 500 devices.

**Smallest repair:** bring the text into view when it appears. **Tried:** it stands in the middle of the window after the press. Better: put it into the bar with "Next". And when "Add to deployment" is off, give its reason instead of the advice (not tried).

### S3. After a part was refused, nobody can see which devices, and cannot go on with only those (seen)

Search `frontdesk`, select all 200, "Reboot". The made-up answer refuses 20. The answer is one message in the corner: "Reboot sent to 131 devices; 20 failed: 7 removed; 7 not found or access denied; 6 need a newer agent version. Reboot queued for 49 devices. …"

- **Which ones: no.** Only counts per reason (`L/services/deviceActions.ts:81`, `W/devices/DevicesPage.tsx:1487-1552`). The message is also the only place; when it goes, it is gone.
- **Go on with those only: no.** All 200 stay selected. A second press on "Reboot" asks for all 200 again, also for those that are restarting now.
- At 360 px the message covers the bar with the actions.
- "Move to site" is better: "Moved 27 of 30 devices to Archive. Not moved: NOR-KIOSK-0040 (its site changed …); …". It gives each name with its reason, three per reason and then "more" (`W/devices/DevicesPage.tsx:1178-1201`). But the selection is empty afterwards, so the rest must be found by hand.

**Smallest repair:** after an answer with refused devices, select exactly those. The list then shows them, and the next press is for them only. Use the sentence of "Move to site" for the commands too. Not tried.

### S4. The answer of a script run hides the refused devices between the others (seen)

Run a script on 111 devices, 11 refused. The window lists all 111 in the order of sending: "FRONTDESK-01 Queued, FRONTDESK-01 Queued, … FRONTDESK-01 Refused …". There is no "only refused", no customer, and "Review result" cannot be pressed. To repeat for the 11, one closes the window and ticks them again by hand.

- `W/scripts/ScriptExecutionModal.tsx:1300-1340`.

**Smallest repair:** the refused ones first, the queued ones as one line with their number, and a button "Select the refused devices". Name the customer as in finding 1. Not tried.

### S5. "Select all 5,000 matching" leads to a bar where nearly everything is off (seen)

Every action says "… takes up to 500; 5,000 are eligible. Narrow the filter." (100 for "Move to site"). That is honest. But nothing helps to go on: a person must think of filters that cut 5,000 devices into ten parts, and keep in mind which parts are done. The same with one organization of 640 devices, where no filter is obvious.

- The limits: `packages/shared/src/constants/deviceBulkActions.ts`. The text: `common.json:3545`.
- At 360 px the open menu takes most of the window, and each of its 16 lines repeats the sentence.

**Smallest repair:** in the menu, say the limit once at the top when all actions have the same reason. **Better, and larger:** "Take the first 500", and after the answer "Next 500". Not tried.

So the schedule of a script for 5,000 devices cannot be reached: the run window gets at most 500, and "Schedule…" is off when the devices belong to several customers; the reason is written above the list. With devices of one customer the way is good: it opens a new flow with the script, the devices and the customer filled in (seen with two devices).

### S6. Rows and questions that do not name the customer (seen where noted)

With "All organizations" these look the same for several customers:

| Where | What is missing | File | |
|---|---|---|---|
| Security Response | the customer of every row; a row without a device says nothing at all | `W/incidents/IncidentsPage.tsx:214`, `A/routes/incidents.helpers.ts:530` | seen |
| New sensitive data scan, devices | 200 rows "FRONTDESK-01, Windows, Online" | `W/sensitiveData/CreateScanModal.tsx:190` | seen |
| New scan, policy | "Personal data" many times | `W/sensitiveData/CreateScanModal.tsx:159` | seen |
| Scan policies, list and delete question | "Personal data" many times | `W/sensitiveData/policyColumns.tsx:59`, `PoliciesTab.tsx:519` | list seen |
| Violations of software policies | device name only | `W/software/RecentViolations.tsx:395` (`showOrg={false}`), `A/routes/softwarePolicies.ts:632` | read |
| Delete question of a report | name only; the route sends the customer | `W/reports/reportActions.tsx:147` | read |
| Saved report cards | the customer | `W/reports/ReportTemplates.tsx:1459`, `A/routes/reports/core.ts:500` | read |
| Delete question of a DNS integration, a DNS domain; switch question of a peripheral policy | the customer | `W/dnsSecurity/DnsSecurityIntegrationsTab.tsx:515`, `DnsSecurityPoliciesTab.tsx:327`, `W/peripherals/PeripheralPoliciesList.tsx:303` | read |
| DNS events, choice of the integration | the customer | `W/dnsSecurity/DnsEventFilterBar.tsx:61` | read |
| AI runs, choice of the agent | the customer | `W/aiAgents/RunFilterBar.tsx:83` | read |
| Scan profiles and scan jobs of one customer | the site; the route sends it | `W/discovery/DiscoveryProfileList.tsx:58`, `DiscoveryJobList.tsx:181` | read |
| Device comparison (hidden page) | four times "FRONTDESK-01" in the choice and the chart | `W/devices/DeviceCompare.tsx:1108` | seen |

**Smallest repair:** where the answer has the customer, show it. The first place for a question that deletes: it cannot be taken back. Not tried.

### S7. A contract with 300 lines: the form for a new line is 21,000 px down (seen)

The editor of a draft shows all lines and then "Add line" (`W/contracts/ContractEditor.tsx:1552`, `:1981`). No number of lines, no search. Every added line makes the way longer. The page itself opens in 1.5 s.

**Smallest repair:** a link "Add line" with the number of lines above the table. Better: the form above the lines. Not tried.

### S8. The fleet posture report begins with 857 lines that cannot be closed (seen)

With 200 customers the box "Remote-access agents found" has one line per product, customer and state. The tables follow after it: one per customer, all drawn, not in the order of the names, without a search. The page is 104,000 px long, at 360 px 202,000.

- `W/devices/FleetPostureReport.tsx:475` (box), `:491` (tables), `:262` (CSV, same order); `A/services/managementPostureReport.ts:179`.

**Smallest repair:** one line per product with its number of devices and customers, to be opened; the tables in the order of the names, with a search. Not tried.

### S9. Alert groups: a chosen customer does not count (read; the 50 were seen)

The page shows the 50 most recent groups and says so. The list sends no customer and the route reads none (`W/alerts/CorrelatedAlertGroups.tsx:56`, `:212`; `A/routes/alerts/correlations.ts:373`, `:1091`). So with one customer chosen, older groups of that customer cannot be reached, and the numbers above are those of all. An open group also draws all its members (`:749`).

**Smallest repair:** the route filters by the chosen customer before it takes 50. Not tried.

### S10. Access reviews (seen)

- **The oldest come first.** With 80 reviews the first page is "Completed" from top to bottom; the open and overdue ones are on page 2 (`W/settings/AccessReviewList.tsx:212`). **Repair: sort by "Created", newest first. Tried:** the open and overdue ones are at the top.
- **"Select all" takes 50 of 300 people.** The text says "50 selected" and beside it "Showing 300 of 300 users", so one may think that all are decided (`W/settings/AccessReviewPage.tsx:712`, `:953`, `:1011`). There is no search for a person. **Repair:** "50 of 300 selected (this page)" and a search. Not tried.

### S11. Choices that end silently or belong to one page (read)

- New manual asset, contact: asks for 200, gets at most 100, and the search looks only in those. With 300 contacts 200 cannot be chosen, and nothing says so (`W/devices/ManualAssetModal.tsx:199`, `:222`). It is also in package E of the first look.
- New scan: the route takes at most 200 devices, the window does not say so before (`W/sensitiveData/CreateScanModal.tsx:196`, `A/routes/sensitiveData.ts:217`).
- Software for all customers: the step says "at most 500 devices" and shows the size of each group, but a group of 5,000 can be ticked; the refusal comes two steps later, in "Review" (the way seen, the refusal read: `A/services/fleetDeploymentTargets.ts:223`). Repair: say it at the group.
- Network map: the search shows 200 hits and does not say that there are more (`W/topology/TopologyExplorer.tsx:129`).
- Scan agent of a discovery profile: the first 500 devices of a site (`W/discovery/DiscoveryPage.tsx:485`).

### S12. Numbers that do not fit together

- Network map with 800 devices: the title says "4 networks · 492 devices", the four cards say 200 each (seen). "More devices (308)" does not add them, it replaces the map: then "308 devices", no connections, "No Breeze agents" on every card (seen; `W/topology/useTopologyGraph.ts:93`, `TopologyExplorer.tsx:299`, `:344`). Repair: "492 of 800 devices", and "Show the other 308".
- SentinelOne: under "active threats" the number of high and critical ones also counts solved threats, so it can be larger than the number above it (read; `A/routes/sentinelOne.ts:761`, `W/security/EdrSummaryPanel.tsx:183`).
- AI usage by organization with exactly 200 customers: "only the 200 most expensive rows", although none is missing, and the search goes away (read; `W/settings/aiModels/AiUsageBreakdown.tsx:22`, `A/services/aiModels/usageQueries.ts:80`).
- Removing imported contacts: the question counts the loaded ones only, the press removes up to 500; a second sentence says that there are more (read; `W/ticketImport/CreatedContactsPanel.tsx:95`).
- CIS baseline: "N devices" per failed check counts the 100 lowest results only; the drawer says that it is a part (read; `W/cisHardening/CisBaselineDrawer.tsx:24`).
- AI sessions shorten the model to two words, so two versions look the same (read; `W/settings/AiUsageSessions.tsx:148`).

### S13. Long work without a way to narrow it

- **Ticket import, customers:** 180 choices with 200 customers each are drawn at once, 38,000 elements. Long names are cut on both sides of the row. "120 of 180 mapped", but no way to see the 60 others (seen; `W/ticketImport/MappingsStep.tsx:308-335`). Repair: "only not mapped", and the choice from package E.
- **Chart with 30 lines** (interfaces of one network device, 30 days): six colours for 30 lines, also in the legend, so no line can be followed (seen; `W/analytics/ChartWidget.tsx:59`, `W/devices/networkDevice/MetricHistoryCharts.tsx:77`). Repair: the six busiest, the others by choice.
- **DNS policies and integrations:** 240 cards (26,000 px) and 150 rows, no search, no "failed only" (seen; `W/dnsSecurity/DnsSecurityPoliciesTab.tsx:214`, `DnsSecurityIntegrationsTab.tsx:376`). In the integrations the column "Last sync" is cut at 1280 px.
- **Security Response:** 800 rows on 32 pages, only the kind can be chosen; no search, no severity, no status (seen; `W/incidents/IncidentsPage.tsx:122`). At 360 px it stays a table that is moved sideways; most other lists become cards.
- **Peripheral policies:** 500 of 620 shown; the page says that the search looks only at these (seen; `W/peripherals/PeripheralPoliciesList.tsx:31`).
- **Sensitive data scans:** the newest 200 of 450; the page says so, but there is no way to the others (seen; `W/sensitiveData/ScansTab.tsx:29`).
- **Software policies:** violations and agent coverage end at a fixed number without a next page; the page says so for the violations (partly seen; `W/software/RecentViolations.tsx:177`, `ComplianceDashboard.tsx:300`, `:1046`).
- **Printers, page counts:** all rows at once, 27,000 px (seen; `W/monitoring/printers/PrinterUsageTable.tsx:122`).
- **Saved reports:** the search looks only at the loaded rows, and the page says so; recent runs come 20 at a time (read; `W/reports/ReportsList.tsx:644`, `:404`). At 1280 px the column "Schedule" is cut (seen).
- **Time entries without a rate after a new invoice:** 140 rows in a box of 192 px. A row names text, person, day and hours, but no ticket (seen; `W/billing/shared/MissingRateList.tsx:121`).

More choices without a search, for package E: `software/RecentViolations:337`, `cisHardening/CisComplianceTab:67` (260 baselines), `security/edr/EdrFilterBar:55`, `dnsSecurity/DnsEventFilterBar:61` (150), `filters/ValueInput:120`, `logs/` (120 saved queries), and the customer in the new invoice, quote and contract, where two long names with the same beginning are cut to the same text.

### What is good and should stay (second look)

- "All 200 matching selected", "149 of 200 selected will be skipped", and the reason under every action that is off.
- The new quote and contract work with 200 customers; a new invoice says at once which hours are not on it, and why.
- User risk, CIS results, findings, EDR lists, logs and printers: pages, true totals or an honest "about", and the customer in the row.
- Security trends with 90 days: readable, four lines on at first.
- Nearly every list that is cut says so.

### Packages of the second look (no file is in two of them)

| | What | Files | Findings |
|---|---|---|---|
| **H** | Long documents | `W/billing/InvoiceEditor.tsx`, `W/billing/quotes/QuoteLineRows.tsx`, `W/billing/shared/MissingRateList.tsx`, `W/contracts/ContractEditor.tsx`, `W/contracts/ContractDetail.tsx` | S1, S7 |
| **I** | Software wizard | `W/software/DeploymentWizard.tsx`, `W/software/fleetDeployment/*`, `W/software/deploymentWizard/*` | S2, the groups in S11 |
| **J** | After an answer with refused devices | `W/devices/DevicesPage.tsx`, `W/devices/bulkSiteMove.ts`, `L/services/deviceActions.ts`, `packages/shared/src/constants/deviceBulkActions.ts` | S3, S5 |
| **K** | Script run answer | `W/scripts/ScriptExecutionModal.tsx` | S4 |
| **L** | Security Response and alert groups | `W/incidents/*`, `A/routes/incidents.*`, `W/alerts/CorrelatedAlertGroups.tsx`, `A/routes/alerts/correlations.ts` | S6, S9, S13 |
| **M** | Sensitive data, DNS, peripherals, EDR, CIS | `W/sensitiveData/*`, `W/dnsSecurity/*`, `W/peripherals/*`, `W/cisHardening/*`, `W/security/EdrSummaryPanel.tsx`, `W/security/edr/*` and their routes | S6, S11, S12, S13 |
| **N** | Software policies | `W/software/RecentViolations.tsx`, `W/software/ComplianceDashboard.tsx`, `A/routes/softwarePolicies.ts` | S6, S13 |
| **O** | Reports and AI | `W/reports/*`, `A/routes/reports/*`, `W/aiAgents/*`, `W/settings/aiModels/*`, `W/settings/AiUsageSessions.tsx`, `A/services/aiModels/usageQueries.ts` | S6, S12, S13 |
| **P** | Posture, network, printers | `W/devices/FleetPostureReport.tsx`, `A/services/managementPostureReport.ts`, `W/topology/*`, `W/discovery/*`, `W/monitoring/printers/*`, `W/analytics/ChartWidget.tsx`, `W/devices/networkDevice/MetricHistoryCharts.tsx` | S8, S11, S12, S13 |
| **Q** | Access reviews and ticket import | `W/settings/AccessReviewList.tsx`, `W/settings/AccessReviewPage.tsx`, `W/ticketImport/*` | S10, S12, S13 |

H, I and J first; S1, S2 and the order in S10 are a few lines each.

**Files shared with the first look:** K is the file of package A, so K comes after A. `ManualAssetModal` stays in E. `AddDnsIntegrationModal` and `PeripheralPolicyForm` are in E; M leaves them alone. `DeviceCompare` belongs to A (same picker). S5's list of actions may touch `W/devices/list/*` of package F.

### What was not reached (second look)

- **The refusal in the last step of the software wizard for all customers** was read, not seen: the made-up answers do not have it. For one organization the steps after the devices were not opened, because 640 devices cannot be added (S2).
- **`/c2c`**: a hidden page, seen only empty. It says itself that syncs do not run yet. `/devices/compare` is hidden too; both were opened with the switch for hidden pages on.
- **30 lines over 90 days**: no page draws that. Network history has up to 64 lines but 30 days at most; the trends have 90 days but 9 lines at most.
- **Editing in the draft with 2,000 lines** (a change saves and reads the document again) was not timed.
- **The run window for scripts at 360 px** could not be opened by the script; it was seen only at 1280.
- Windows at 360 px: reboot, run script, choose a script, new invoice and its answer, new quote and the software wizard were opened and are usable. Other windows of these pages were not.
- Real servers: everything here is made up; how the routes behave with this much data was not looked at.

## Private

Nothing to note from the second look.
