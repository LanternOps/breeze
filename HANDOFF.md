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
