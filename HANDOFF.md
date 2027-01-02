## State
Finished

# A walk through the product in a real browser: dashboard, reports, shared lists and small windows

Walked on `fix/shared-parts-joined-36` (the stack already ran when `...-38` was named, so the walk stayed on 36). No product file is changed.

| List | Steps walked | Hold | Do not hold | Not possible here, or only in part |
|---|---|---|---|---|
| first-weeks-setup-wizard | 6 of 7 | 5 | 1 (6) | 1 (7) |
| first-weeks-dashboard | 6 of 6 | 6 | 0 | signing in from an iPhone, in step 5 |
| record-pages-layout | 7 of 7 | 5 | 2 (4 and 7, each in part) | 0 |
| report-lists-full-actions | 12 of 12 | 11 | 1 (9) | 0 |
| shared-list-further-options | 9 of 9 | 9 | 0 | 0 |
| shared-list-small-gaps | 9 of 9 | 8 | 0 | 1 in part (6) |
| small-list-leftovers | 5 of 5 | 5 | 0 | 0 |
| small-lists-shared | 11 of 11 (7 and 4 of round 2) | 11 | 0 | 0 |
| english-left-in-the-code | 11 of 12 | 7 | 2 (8 and 9, each in part) | 2 in part (2, 4), 1 not at all (10) |

## Findings, the worst for a person's day first

`W/` is `apps/web/src/components/`. "Tried" means: the lines were put into the running copy, looked at, and taken back. No unit test was run on any repair.

1. **The window with the occurrences of a deliverable cannot be scrolled.** Organization > Service > press a deliverable. With more occurrences than fit (about 4 at 1280 x 800), the lower ones with Mark delivered, Waive, Reschedule and Upload cannot be reached; the text also touches the left edge. Proof: 14 occurrences (made-up answer), last row at y = 2804 in an 800 px window after the wheel; shots `sq-before`, `sq-1`. `W/deliverables/OccurrenceDrawer.tsx:349-768`: the shared `Drawer` gives its content no scrolling and no margin, each caller must. Tried: wrap everything between `<Drawer ...>` and `</Drawer>` in `<div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">`; the last row then comes into view. Size S.
2. **Creating an update ring from a configuration policy fails without a word.** Policy > Patches > New ring > Create ring, the server refuses. The message is drawn at the top of a form that is scrolled to its end (y = -555), and is no alert for a screen reader, so the button seems to do nothing. The same form on /patches shows a toast. Shot `er-8`. `W/configurationPolicies/featureTabs/PatchTab.tsx:1331-1336`. Tried: move the error block out of the scrolling `<div>`, directly above it, as `<div role="alert" className="mx-6 mt-4 shrink-0 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">`. Shot `et-policy`. Size S.
3. **Tool source window has no title and no inner margin.** Settings > Tool sources > a source > Edit. The fields touch the edges, the first label is cut, nothing says what the window is. The create window uses the same part (not opened). `W/toolSources/ToolSourceForm.tsx:54`. Tried: `<Dialog open onClose={requestClose} title={title} labelledBy="tool-source-dialog-title" className="max-h-full overflow-y-auto p-6">` and as its first child `<h2 id="tool-source-dialog-title" className="mb-4 text-lg font-semibold">{title}</h2>`. Shots `rec-tool-edit`, `fx-tool`. Size S.
4. **Tool source page on a phone: the switch "Enabled" and "Test" lie outside the screen.** The page is 87 px too wide at 360. `W/toolSources/DiscoveredToolsTable.tsx`, the select in `tierSelect`. Tried: add `min-w-0` to its classes. Shot `rec-360-tool-low`. Size S.
5. **Partner overview: the amounts of the Billing summary are out of sight at 1280** once one organization has a long name (frame 257 px, table 476 px). `W/partner/PartnerDashboard.tsx`, cell with `EntityLink` in the billing table. Tried: `className="[&>span]:whitespace-normal [&>span]:break-words"` on that `EntityLink`. Shot `rp-de-partner`. Size S.
6. **/fleet: a person who may only read is offered Remediate, Acknowledge and Dismiss**; Acknowledge ends in "Permission denied". `W/fleet/FindingDrawer.tsx` does not look at the person's permissions. Repair (not tried): show the three only with the permission that their routes ask for, through `usePermissions().can`. Shot `rp-r-ack`. Size S.
7. **Software policy: the fields of a rule are 84 px wide**, in English and German, at 1280. "Software name *" is cut, so is the choice beside it ("None - n..."), and a typed name or version cannot be read. Shots `et-rule`, `ep-9c`. `W/software/PolicyForm.tsx:443, 485, 524`. Tried: `md:grid-cols-6` becomes `md:grid-cols-3`, and both `md:col-span-6` become `md:col-span-3`; the fields are then 194 px. Shot `fx-rule`. Size S.
8. **Configuration policy on a phone: "4 devices" lies over the names in "Applies to".** At 360. Shot `ev-pol`. `W/configurationPolicies/AppliesToStrip.tsx:122`. Tried: `min-w-0 flex-1 basis-full sm:basis-0`. Shot `fx-pol`. Size S.
9. **Network map: the legend and "Add node" lie over the note that explains why there are no lines.** At 1280 half a sentence is readable, while editing and at 360 almost nothing. Shots `eq-10`, `er-10a`, `ev-topo`. `W/discovery/NetworkTopologyMap.tsx:1736-1747`. Tried: move this block (`topology-adjacency-note`) above `<div className="relative mt-4" data-testid="topology-canvas-wrap">` (line 1463). Shot `fx-topo`. Size S.
10. **German: the tab strip of an organization is wider than the page** (10 to 15 px at 1280), "Mehr" is cut. The strip measures the English labels and not again when they turn German. `W/shared/OverflowTabs.tsx`, `primaryKey`. Tried: `` `${t.id}:${t.count ?? 0}:${t.label}` ``. Shot `tabs-de-sites`. Size S.
11. **Monitor, tab Activity: the device's status is cut at 1280 and hidden in German**, because "Show episodes" stands over it; two heads are both called "Status" in German (the monitor's state and the device's status). `W/monitoring/MonitorDevicesList.tsx`, `locales/de-DE/monitoring.json:621`. Shots `rp-4-m2`, `rp-de-mon`. Repair not tried. Size S.
12. **Contract page: a person who may read contracts but not agreements gets a large "Access denied" block** in the middle of the page, with filters above it that do nothing. Shot `so-2`. `W/contracts/ContractDetail.tsx:524`. Tried: `{can('agreements', 'read') && <ContractAgreementsSection ... />}`; the block is gone, one refused request for the documents still shows in the console (its caller was not looked for). Size S.
13. **Organization record: a person who may only read is offered "Add contact" and "Add in Billing settings".** The first leads to an empty list that says "Add one, or import a CSV" and has no button for it; the second to fields that are off. Shots `so-3`, `so-4`. `W/organizations/record/OrgRecordHeader.tsx:231-262`; the sentence is `empty` at `locales/en/settings.json:8983`. Repair (not tried): draw both links only with `can('organizations', 'write')`, which `W/settings/ContactsCard.tsx:211` uses for its buttons. Size S.
14. **Peripheral policy, for a person who may only read: the text touches the left edge of the window**, and it has no scrolling (finding 1 again; a long policy was not made). Shot `sr-pe`. `W/peripherals/PeripheralPolicyView.tsx:27`. Tried: `min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4`. Shot `fx-pe`. By reading only, not opened: the episodes window in `W/monitoring/MonitorActivityTab.tsx:212-219` is built the same way. Size S.
15. **Software library in dark mode: the mark "Security" is dark red on dark red.** Shot `ev-soft`. `W/software/SoftwareCatalog.tsx:173`. Tried: `bg-destructive/15 text-destructive-ink border-destructive/40`. Shot `fx-soft`. The seven other kinds in the same table have the same pattern and were not seen in dark. Size S.
16. **/fleet speaks English in German: "2d ago", "Just now", "25m ago".** `apps/web/src/lib/utils.ts:106-109` (`formatRelativeTime`) has fixed English text. The report `english-left-in-the-code` names it as left. Size S to M.
17. **Ticket statuses: the groups and the choice "core state" are English in German** ("NEW", "PENDING", "ON HOLD"). Shot `eo-7`. `W/settings/TicketStatusesTab.tsx:342, 399, 497` use `statusConfig[...].label`. Tried: ``t(`tickets:ticketsPage.status.${coreStatus}`)`` (and `cs`), with `useTranslation(['settings', 'tickets'])`. The headings were looked at, the choice was not. Shot `fx-stat`. Size S.
18. **German words that say something else.** Size S.
    - Discovery, network changes, choice of a site: "Alle Seiten" (all pages); should be "Alle Standorte". `locales/de-DE/discovery.json:600`. Shot `ga-de-changes`. The same value stands at `billing.json:284` and `2604` (read only).
    - Google Workspace: "E-Mail des Superadministrators (gefälscht)" (faked) for "impersonated"; better "(in dessen Namen gehandelt wird)". `integrations.json:390`. Shot `er-110`.
    - Network changes, a rogue device is a "Schurke" (villain); better "Unbekanntes Gerät". `discovery.json:403, 618`. Shot `ga-de-changes`.
    - Network map, button for "Fit": "Passt" (it fits); better "Einpassen". `discovery.json:637`. Shot `eq-10`.
    - Seen in the files only: `tickets.json:65` "während das Ticket {{status}} kostet" (costs, for "is"); `settings.json:7102, 7153` "Nachbestellung fehlgeschlagen" (ordering goods again, for "reorder"); `devices.json:3269` "Unbekannte Standort".
19. **New script in German: a red line in the console on each load** ("Hydration failed"). The server draws "300s", the browser "300 Sek.", and the whole form is drawn again. Not in English. `W/scripts/ScriptForm.tsx:1167`: `formatNumber` takes the browser's language already in the first drawing. Repair (not tried): draw this summary only once `useHydrated()` is true. Size S.
20. **/fleet: the figure reads "Active deployme..."** at 1280 (German "Aktive Bereitstell..."). `W/fleet/FleetOrchestrationPage.tsx`, `min-w-[9rem]`. Tried: `min-w-[11rem]`. Shots `rp-7a`, `fx-fleet`. Size S.
21. **Organization settings, Customer Portal: 41 px too wide at 360** when a portal user has a long address. `W/settings/OrgPortalPreviewPanel.tsx`, label and select "View as". Tried: `min-w-0 max-w-full` on the label, `max-w-full` on the select. Size S.
22. **Setup wizard, step 3: the save button breaks out of the card on a phone in German** (17 px at 360, 2 px at 375). `W/setup/RegionalSetupStep.tsx:412`. Tried: `flex flex-wrap items-center justify-between gap-2 pt-2`. Shots `su-de-360d-2`, `fx-setup`. Size S.
23. **Setup wizard stays light in dark mode.** `apps/web/src/layouts/SetupLayout.astro` lacks `<script is:inline src="/theme-bootstrap.js"></script>` before `same-page-history.js`. Tried. Shot `fx-setup`. Size S.
24. **AI task: a step that waits for approval of an action says "Waiting for approval of the plan."** `W/aiOperator/OperatorTaskSteps.tsx:75`, text at `locales/en/aiOperator.json:426`. Size S.
25. **German: two words for one thing on /fleet**: "Erkenntnisse" and "Flotten-Befunde", "Metrik-Anomalie" and "Metrikanomalie", "Log-Korrelation" and "Protokollkorrelation". `locales/de-DE/common.json:2479-2480` and `2569-2570`. Size S.
26. **Contracts: "1 contracts bill in a currency ..."**, in German "1 Verträge werden ...". Shots `ga-dark-mism`, `ga-de-mism`. `locales/en/billing.json:355` and the same key in the other languages: split `count` into `count_one` and `count_other`. Not tried. Size S.

**Seen beside the steps, smaller**
- Audit trail at 1280: the time column is so narrow that one date takes four to five lines, and the details are cut at the frame; raw codes such as `action_intent` stand as the resource.
- Device, Overview: the tile "Last Seen" is cut ("28 minutes ...") at 1280. DNS events show the action in lower case ("blocked", German "blockiert").
- /fleet has two headings "Findings" and "Fleet Findings", and two Refresh buttons.
- Alert page, external ticket: a console warning for a missing text when the ticket's own status (here "open") is none of the known words; the word itself is shown.
- Lists: with a search in the box and little room, "Clear filters" opens a second, empty line in the box. The box that cannot be ticked explains itself on network changes with the single word "Acknowledged".
- PSA connections: the choice for the error state in the status filter is called "Something went wrong".
- The Billing person's dashboard sends about 15 requests that are refused with 403 (red console lines). Without devices the "Needs attention" card leaves a hole in the right column. The Add Device window says the token expires "after a short period" while the default is 30 days. The MFA banner wraps at half width at 1280. "Recent" in the sidebar keeps page names in the language in which they were visited.

## Packages

No two packages touch the same file.

| Package | Findings | Files |
|---|---|---|
| A Windows at the side, monitor activity | 1, 11, 14 | `OccurrenceDrawer`, `PeripheralPolicyView`, `MonitorActivityTab`, `MonitorDevicesList`, `de-DE/monitoring.json` |
| B Configuration policies and software | 2, 7, 8, 15 | `PatchTab`, `AppliesToStrip`, `PolicyForm`, `SoftwareCatalog` |
| C Tool sources | 3, 4 | `ToolSourceForm`, `DiscoveredToolsTable` |
| D Partner, organization, contract | 5, 10, 12, 13, 21 | `PartnerDashboard`, `OverflowTabs`, `ContractDetail`, `OrgRecordHeader`, `OrgPortalPreviewPanel` |
| E Fleet | 6, 16, 20 | `FindingDrawer`, `FleetOrchestrationPage`, `lib/utils.ts` and, if 16 needs new keys, `common:` keys after package F |
| F Language files | 18, 25, 26 | `de-DE/{discovery,integrations,billing,tickets,settings,devices,common}.json`, `billing.json` in all languages |
| G Setup | 22, 23 | `RegionalSetupStep`, `SetupLayout.astro` |
| H Map, scripts, ticket statuses | 9, 17, 19 | `NetworkTopologyMap`, `TicketStatusesTab`, `ScriptForm` |
| I AI task | 24 | `OperatorTaskSteps`, `aiOperator.json` in all languages |

If the sentence of finding 13 is changed too, that line of `settings.json` belongs to package F.

## Single steps

**first-weeks-setup-wizard**
1. Empty company name, message under the field, focus in it: holds.
2. Save and Back keep both names: holds.
3. EUR saved for company and organization, a new invoice is in EUR: holds. The seller's name on the invoice was not looked at.
4. Refused currency change says what was saved, next Save goes on: holds (refusal made up in the browser).
5. CLI tab and link show an end date 30 days ahead: holds (the answer for the link was made up, the server wants https).
6. 375/360, German, dark: does not hold (findings 22 and 23).
7. Registration with mail: not possible here (no mail server).

**first-weeks-dashboard**
1. Billing person's links, all seven open: holds.
2. 375 German and 360 dark without sideways scrolling: holds.
3. Keyboard order and visible focus: holds.
4. Without devices, technician and administrator: holds.
5. Phone page, self-hosted: holds (the setting was made up with `page.route`); signing in from an iPhone: not possible here.
6. Phone page, hosted, no address: holds.

**record-pages-layout**
1. Stop a running agent run: holds.
2. Failed run, reason and Run again in the header: holds (Run again not pressed).
3. AI task, approval link, tab survives reload and Back: holds.
4. Tool source: Re-discover and Delete question hold; Edit window does not (finding 3).
5. Script proposal to Action approvals: holds.
6. Flow run, Cancel run and its question: holds.
7. Missing ids and 360: the "not found" pages hold; 360 does not hold on the tool source page (finding 4).

**report-lists-full-actions**
1. Posture, a product's devices: Connect beside the menu, Reboot and maintenance in it; version and scan stay: holds. The maintenance answer was made up (the server wants a second factor). The list has no status column by default.
2. Never scanned: holds (menu read; Stale scans not opened).
3. CIS, a failed check: request beside the menu, Connect first in it, and under More for ticked rows: holds.
4. Monitor: Show episodes beside the menu, Connect first; maintenance changes the status, the state stays: holds. "Removed or not available" was not made.
5. Monitor of A with B in the header: no Deploy software: holds.
6. /partner: Connect, security score; with B in the header no Deploy software: holds.
7. /fleet: the bar stays in view; Escape closes only the question: holds.
8. /fleet: organization opens its record, Tab goes from row to organization: holds.
9. /fleet "Active deployments": the number is right, the text is cut (finding 20).
10. Read only: none of the actions in the five lists: holds; see finding 6.
11. 390, 1024, 1280, and 360 dark: no page moves sideways, the menu is in view: holds.
12. Run script from /partner with B in the header: scripts of A for A's devices, of all for a mixed choice: holds up to the question "Run ... in ...?"; Run itself was not pressed.

**shared-list-further-options**
1. Portal access requests, ticks over two pages, question counts all, address unchanged, head ticks all pages: holds.
2. Customer import: holds (the accounting answers were made up); not repeated at 390.
3. Menus with links: middle click and Enter hold for flows, scripts, organizations, sites, backup; jobs, sessions, vendor updates and patch compliance are links (looked at, not pressed).
4. Managed job: Edit is off, says why, is no link: holds.
5. Deploy keys: line under Rotate, reason when off, revoked key offers Expire: holds (answers made up).
6. Slow sort on devices: arrow stays, pressed head is dimmed: holds. The alerts list has no heads to sort by. Not repeated at 390.
7. Audit, logs, DNS, device changes, IP history open as tables; a saved search by level says so in the head: holds.
8. Devices of all organizations without the right to organizations: the name is text: holds.
9. Trust center requests: no tooltip: holds.

**shared-list-small-gaps**
1. Network changes, site chosen, page 2, reload stays, site off goes to page 1: holds. Assets have no choice of a site in the page; there only page 2 was used (step 3).
2. Recovery runs, copied link with status and page 2, Back, Forward, another status goes to page 1: holds.
3. Another organization in the header, on assets and network changes: page 1, no former rows: holds.
4. SNMP templates, the open row is marked, light at 1280 and dark as a card at 360: holds. Dark at 1280 and light as a card were not looked at.
5. Network checks, connection cut, one notice, Retry: holds.
6. The same: holds on peripheral policies, network changes, baselines, and on agreement templates and discovery profiles (there after a change, they have no Refresh). AI for Office and Discovery jobs: in part, they load, but nothing on the page reads them again, so the notice was not seen (AI for Office with made-up answers). Signed agreements: empty, not tried.
7. Agreements without "Add filter", 390, 1024, 1280: holds.
8. Update rings, help mark with the mouse, with the focus set on it, and in the column chooser: holds. The way there with Tab was not walked.
9. No row can be ticked: the head box is off and has a reason ("Acknowledged"): holds.

**small-list-leftovers**
1. Organization in EUR, contract in USD, draft invoices: made.
2. Currency mismatches: number, "Draft invoice", date, amount, link opens the invoice: holds (with 13 drafts; the text for exactly one draft was not seen).
3. Thirteen drafts: ten lines and "and 3 more": holds.
4. Person without the right to invoices: only the number: holds.
5. 390, 1024, 1280: no page moves sideways: holds (cards on a phone).

**small-lists-shared**
1. PSA connections: search, filter Status, address, reload, menu, Pause and Resume: holds. Delete asks; it was not confirmed.
2. 59 connections: the note, no sort arrows: holds.
3. Alert tickets: "Search this page", page 2, other tab, Back: holds.
4. Ticket link (address and new tab read, not followed), "View alert" opens the alert: holds.
5. /partner#q=: holds.
6. Service: tick, Shift-click, names in the window, Cancel and Escape do nothing while sending: holds. "Move to contract..." was opened, not sent.
7. Role that only reads contracts: holds.
8. Round 2, 1: one of four without an open occurrence stays ticked, "3 rescheduled, 1 could not be moved": holds.
9. Round 2, 2: no Add, Apply template, Move here, no action or upload; "No evidence attached" is shown, a real piece of evidence was not made: holds. See finding 12.
10. Round 2, 3: Edit, Pause, Delete on the connection of one organization, no Import companies: holds.
11. Round 2, 4: the sentence comes back with the new page's count: holds (that it goes in between was too quick to see).

**english-left-in-the-code** (in German)
1. Script form, both patterns explained, tick, save, tick stays after a reload: holds. See finding 19.
2. Script proposal, detail page: holds. Approval card in the assistant: not possible here (needs a model key).
3. Trust banner at 390, 1024, 1280, and its texts for a screen reader: holds (the refusal was made up; names read from the accessibility tree).
4. Extension page that does not exist: holds. Extension that fails to load: not possible here, no extension is switched on.
5. Accounting import of one, several, one skipped: holds (answers made up).
6. Question before a script runs: one device, three, two organizations: holds. Run was not pressed.
7. Ticket statuses: both toasts are German: holds. See finding 17.
8. Patch tab, refused ring: the text is German, but out of sight: does not hold (finding 2).
9. Policy without name and rule: holds. Built-in package with a missing step: does not hold, the steps are English ("Integration connected"); the report names them as left (`W/software/useEdrReadiness.ts:54-113`).
10. Topology: not possible here. The new map is switched off on this server (`materialization_disabled`); with made-up settings it opens empty and in German, a layout was not saved. The words of the assistant need a model key. In the old map a dragged node moved the whole map; whether the pointer met the node is not certain, so this is no finding.
11. Google Workspace connected and not (made up), Pax8, UniFi, Huntress eye buttons: holds. See finding 18.
12. Setup account step in probation; Restart tour, and the tour's first step: holds.

## How the stack was brought up, where the documents did not fit
- The Docker daemon had to be started by hand.
- The image build did not trust the outgoing proxy: local base images with its certificate were needed.
- A direct `docker compose build` needs four more variables in `.env`: `REMOTE_ACCESS_ADMISSION_MODE`, `EVENT_PERMISSION_EPOCH_MODE`, `REMOTE_WS_AUTH_MODE`, `REMOTE_WS_REDIS_TOPOLOGY`.
- Added for the steps: `TOOL_SOURCES_ENABLED`, `PRE_ASSIGNMENT_ENROLLMENT_ENABLED`, `BREEZE_OEM_UPDATES_ENABLED`, all `true`.
- Everything was taken down at the end, and the `.env` that was made is deleted.

## What was not reached
- Dark at 360 and German at 1280 were done for the main pages of each list, not for each window in them. The list `english-left-in-the-code` was walked in German; in English only its pages in dark at 360 were opened.
- Real answers of accounting, Google Workspace, AI for Office and mail; wherever an answer was made up, the step says so.
- `...-38` was not opened: a finding may be repaired there already.
