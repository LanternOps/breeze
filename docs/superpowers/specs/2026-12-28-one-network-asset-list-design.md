---
title: One list of network assets, for all organizations
status: Draft, waiting for the owner's answers (section 11)
date: 2026-12-28
issues: "#15038"
related: "The shared list (web-ui/2026-12-11-shared-list-component-spec.md), which left these tables for later; #13018 (Printers), #14512 (site filter on Monitoring), #15595 (a list read page by page)"
---

# One list of network assets, for all organizations

**Verified** means the author read the code at `origin/main` `56ea2f8bf7`. Everything in section 3 is verified unless it
says **assumed**. Nothing was run: no browser, no measurements. Paths under `components/`, `lib/` and `hooks/` are in
`apps/web/src/`. Paths under `routes/`, `services/` and `db/` are in `apps/api/src/`.

## 1. The answer in short

- Discovery, Monitoring and Printers all list the same thing: a row of `discovered_assets`. Build **one network asset
  list on `ObjectList`** and mount it on all three pages. Each page starts with its own columns, filter and order.
- The rows do **not** go into the Devices list. Its network class holds only approved assets that are not linked to a
  device, and Discovery exists to handle the others (section 4).
- With All organizations in view, the list shows the assets of every organization the person can open. Each row names
  its organization and its site, and both are links.
- One new read serves Discovery and Monitoring; Printers keeps its reads and its exports. No new table and no agent
  change. A migration is not expected; part 1 measures that (section 8.4). Old addresses keep working.

## 2. What a technician wants to do

1. **Triage after a scan.** "Which new assets wait for a decision, at any customer?" Filter on Pending, tick twenty rows
   from three customers, see the count for each, approve them once.
2. **Find one thing.** "A customer reads me a MAC address. What is it, and whose is it?" Search without choosing the
   organization first.
3. **Check monitoring.** "Where has SNMP collection stopped?" See every such asset with its customer and site, and open
   the settings from the row.
4. **Order toner.** "Which printers run out soon?" Sort by run-out date, then filter by site.


## 3. What exists today

### 3.1 Pages

| Page | List | All organizations | Columns today | Order |
|---|---|---|---|---|
| `/discovery`, Assets tab | `components/discovery/DiscoveredAssetList.tsx` (hand-written) | No. The whole page asks for an organization (`DiscoveryPage.tsx`) | Host, type, approval, last seen, actions | Sorted in the browser, shown as one page |
| `/monitoring`, Assets tab | `components/monitoring/MonitoringAssetsDashboard.tsx` (hand-written) | No. The tab asks for an organization | Asset, IP, type, overall, reachability, collection, SNMP, network checks, actions | Sorted in the browser, shown as one page |
| `/monitoring/printers`, Supplies tab | `components/monitoring/printers/PrinterSuppliesTable.tsx` (hand-written) | Yes, with an Organization column | Printer, organization, site, supplies, run-out, pages, last reading, actions | Sorted in the browser, shown as one page; up to 2,000 printers |
| `/devices`, network class | `components/devices/list/DeviceListView.tsx` on `ObjectList` | Yes | The columns of the Devices list | Sorted by the server, in numbered pages |

- Discovery and Monitoring show neither the site nor the organization of a row. Only Discovery has a bulk action:
  approve and dismiss, at most 200 ticked assets.
- The three tables share the row menu (`components/devices/networkDevice/NetworkAssetRowActions.tsx`) and the record
  page `/devices/network/<id>`.
- `DiscoveredAssetList.tsx` also exports the asset types, labels and mappers (`typeConfig`, `approvalStatusConfig`,
  `mapAsset`, `toDetail`). About twenty files import them from there.
- `lib/routeScope.ts` marks the first two `org-required` and Printers `org-or-all`, for the line under the header.

### 3.2 Reads and changes

| Route | File | Organizations in one answer | Notes |
|---|---|---|---|
| `GET /discovery/assets` | `routes/discovery.ts` | One | The page searches and sorts in the browser. The answer has no site or organization name |
| `POST /discovery/assets/bulk-approve`, `…/bulk-dismiss` | `routes/discovery.ts` | One | At most 200 ids, all or nothing |
| `GET`, `PATCH /discovery/assets/:id`, approve, dismiss | `routes/discovery.ts` | Taken from the asset | Work with All organizations |
| `GET /monitoring/assets` | `routes/monitoring.ts` | One | With SNMP state and check counts |
| `GET /monitoring/printers`, `…/usage` | `routes/monitoringPrinters.ts` | Several | Rows carry organization and site names |
| `GET /discovery/profiles`, `/jobs`, `/topology`; `GET /monitors` | `routes/discovery.ts`, `routes/monitors.ts` | One | The other tabs |
| `GET /network/changes`, `/network/baselines` | `routes/networkChanges.ts`, `routes/networkBaselines.ts` | Several | Their tabs still work with one organization |
| `GET /snmp/templates`; `GET /snmp/dashboard` | `routes/snmp.ts` | Works without one; one | The Templates tab: the templates; how many devices use each |

Two of the old reads have other users, so they stay: `/discovery/assets` (the asset picker of a network check, the link
on a device's header) and `/monitoring/assets` (the Results tab, the numbers on the site record).

### 3.3 Tables

`discovered_assets` is the row of every list: organization and site (both always set), type, approval, addresses, last
seen, linked device, tags. Around it are `snmp_devices` (polling), `network_monitors` (checks), `discovery_jobs` and
`discovery_profiles` (which scan found it), and `network_printers`, `network_printer_supplies` and their daily readings.

Two states are **worked out when a row is read** and are not stored:

- **Reachability** (`services/assetReachability.ts`) weighs scans, checks, probes and polls by age.
- **Collection** (collecting, partial, failing, no agent …) follows from three `snmp_devices` columns. The Monitoring
  page works it out in the browser. The record page and Printers use a slightly different rule in
  `services/snmpCollectionState.ts`: it has no "partial".

### 3.4 What `ObjectList` already gives

Columns to choose, saved per person; sorting; numbered pages; the filter bar; every state (loading, empty, no
permission, failed); a phone layout; a bulk bar; list state in the address. It needs **six small additions**
(`components/shared/list/`):

1. Read old sort names (`sort=-name`), as `legacyFilterKeys` already reads old filter keys.
2. Offer "select all matching" only when a bulk action accepts it. Today the link always shows.
3. Mark a `static` source as whole on purpose, without the developer warning for long sources.
4. Tell the page the filtered and sorted rows of a `static` source, for the printers export.
5. `renderRowActions(row)`: a page's own component at the end of the row and of the phone card, in place of the menu
   built from `actions`. The table and the cards already have that place inside.
6. Take the filter and the search from the page when the page holds them. Today the list always keeps its own. On
   Printers the cards, both tabs and the exports share one filter.

## 4. Ways to do it

| | A. Put the rows into the Devices list | B. One asset list on `ObjectList` | C. Keep three tables, improve each |
|---|---|---|---|
| Idea | Discovery and Monitoring become filters of the network class | A shared list; each page is a preset of it | Add organization, site, pages to each table |
| Cost | Large: new fields, filters, bulk actions and row states in the device query | Medium: one read, one list, three pages | Small at first, then three times for every later change |
| What breaks | The network class would have to show pending, dismissed and linked assets, so device counts change everywhere and a linked asset appears beside its own device | Chip counts on Discovery get fewer (section 5.3) | Nothing |
| What stays wrong | Asset actions (approve, dismiss, SNMP) sit among device actions that do not fit | Two pages still show one object (question 1) | Three definitions of one object, against rule 1 of `docs/agents/ui-coherence.md` |

**Recommendation: B.** Against A, verified in `services/deviceListQuery/`: the network class holds only approved assets
without a linked device, while Discovery also needs the pending, dismissed and linked ones. The status of a network row
there cannot be filtered or sorted. Device groups, scripts and patches do not apply to an asset, and approval does not
apply to a device. The Devices list does not change, and both lists open the same record.

## 5. The shared list

### 5.1 Parts, in the new folder `components/networkAssets/`

| File | Holds |
|---|---|
| `NetworkAssetListView.tsx` | The list: `ObjectList` with the columns, filter bar and actions below. A page gives it a list id, starting columns, starting order, a source and a hash prefix |
| `assetTypes.ts`, `networkAssetColumns.tsx`, `networkAssetFilters.ts`, `legacyAssetKeys.ts` | Types, labels and mappers, moved out of `DiscoveredAssetList.tsx`; every column, once; the filter fields and one-click filters; what each old address key means now |
| `networkAssetBulkActions.ts`, `networkAssetSource.ts` | Bulk approve and dismiss; the server source for Discovery and Monitoring |

One row type, `NetworkAssetListRow`, lives in `packages/shared`. Printer facts are an optional part of it, so a printer
cell and an asset cell are the same code on every page.

### 5.2 Columns

| Column | Sortable | Discovery | Monitoring | Printers |
|---|---|---|---|---|
| Name (always shown; address below it) | Yes | On | On | On |
| Organization (only with All organizations) | Yes | On | On | On |
| Site | Yes | On | On | On |
| Type | Yes | On | On | Not offered |
| IP address | Yes, as an address | Off | On | Off |
| MAC address, manufacturer, model | Yes | Off | Off | Model and manufacturer, off |
| Approval | Yes, pending first | On | Off | Not offered |
| Monitoring (active, paused, none) | Yes | Off | On | Not offered |
| Collection | Yes, problems first | Off | On | Not offered |
| Reachability | No, the header says why | On | On | Not offered |
| SNMP (version, interval, last poll) | By last poll | Off | On | Not offered |
| Network checks (active of total) | Yes | Off | On | Not offered |
| Last seen (first seen, for an asset never seen) | Yes | On | Off | Not offered |
| Linked device, profile, tags | Device and profile | Off | Off | Not offered |
| Supplies (sorts by what needs attention), lowest supply, runs out, pages in 30 days, last reading | Yes | Not offered | Not offered | On |

**How a row names its customer.** Organization stands right after the name. Organization and Site are `EntityLink`s to
their records. On a phone they form the line under the name: "Organization · Site". Private addresses repeat between
customers, so with All organizations the names of the checkbox and the row menu, and the question before SNMP is
disabled, include the organization. Empty values use `MissingValue`. As `DESIGN.md` asks, a coloured chip appears only
for a state that needs attention; "Approved", "Active" and "Collecting" become plain text.

### 5.3 Filters, search and numbers

- **Fields:** organization (only with All organizations), site, type, approval, monitoring, collection, network, last
  seen, linked to a device, manufacturer, tags. Profile is offered with one organization chosen, since profile names
  repeat between customers. Printers has site, organization, model, **printer state** (critical, low, not reporting, no
  supply data, OK, not monitored) and **runs out within** (days).
- **Network** takes a range such as `10.0.0.0/24`, "no address", or "outside the scanned networks".
- **Outside the scanned networks** keeps today's meaning. The scanned ranges are the valid IPv4 ranges of the profiles
  that found the assets in view (site and profile filter applied). An asset is outside when it has an address, at least
  one such range exists, and none holds the address. With no valid range, nothing is outside. With All organizations
  each asset is held against the ranges of its **own** organization.
- **Search** covers name, host name, IP, MAC, manufacturer and model. On Printers it stays what it is: name,
  organization, site, model, serial number, IP. The printers answer has no MAC address, and a host name only where it is
  the shown name, so neither is promised there.
- **Tiles above the list**, on all three pages: Discovery has Pending, Approved, Dismissed, and under Pending one per
  type with its number of waiting assets; Monitoring its four of today; Printers its cards. A tile counts the chosen
  organization (or all) and site. Pressing it **replaces** the filter and the search, so its number equals the list it
  opens. The choices of the profile field keep their numbers.
- **What is lost:** on Discovery, the numbers beside each subnet (question 4), those beside a type for assets already
  decided, the response time (it stays on the record) and the tint of pending rows. On all three, a click beside the
  name no longer opens the record; the name does, and Enter on the row. Reachability cannot be filtered or sorted, as
  today, and its header says so.

### 5.4 Actions and permissions, all existing

**On a row**, `NetworkAssetRowActions.tsx` stays as it is, placed by addition 5. It already holds the menu, the
permissions (`devices:write` to change, `devices:execute` and `remote:access` for the asset's web page), the proxy
panel, the question before SNMP is disabled, and the toasts. The list gives it the row, the quick view on Discovery, and
a re-read after a change.

**On ticked rows** (Discovery only): approve and dismiss, `devices:write` and MFA as now, at most 200 across pages. "All
matching" is not offered: nobody should decide on rows they have not seen.

- **Approve** may cover several customers. A question first lists the count for each customer ("Contoso 12, Fabrikam
  3"). It is all or nothing: one that cannot be changed means none is.
- **Dismiss** takes one customer at a time (question 3). With rows of several, the button is disabled and says why
  (`sameOrg`). A dismissed asset raises no Discovery alert later and leaves the Devices and Printers lists.

## 6. Page by page

### 6.1 Discovery

- **Assets** is the shared list. Start: every asset, newest "last seen" first, hash prefix `assets`.
- With All organizations, the page no longer hides everything. The tabs are always shown. Assets works. Profiles, Jobs,
  Network map, Network changes and Baselines each show "Choose an organization" **inside their tab**, with the existing
  `OrgRequiredState`.
- The quick view and `?asset=<id>` read the asset by id, so its row may be on another page.

### 6.2 Monitoring

- **Assets** is the shared list. Start: monitored assets, newest "last seen" first. The switch "Monitored / All
  discovered" stays and is still written as `all=1`.
- **Add network asset** needs one organization. With All organizations the button is disabled and its tooltip says to
  choose one; `#add-network-asset` then opens the Assets tab with the same words. After adding, the page switches to All
  discovered and clears filter and search, as now, and also goes to page 1, newest "last seen" first. A new asset sorts
  by when it was added, so it comes first.
- **Results** shows "Choose an organization" inside its tab, except for one asset: `?assetId=X#checks` opens that
  asset's checks, since `GET /monitors` takes the organization from the asset. **New check** stays prefilled with it.
  Clearing the asset there shows "Choose an organization".
- **Templates** lists and opens templates without an organization (the editor is **assumed**). "Used by" needs one, so
  with All organizations the tab does not ask `/snmp/dashboard`: the column shows a missing value with "Choose an
  organization to see it", in place of today's error box. **Delete** stays disabled while the use is unknown, and the
  server still refuses to delete a template in use (`TEMPLATE_IN_USE`), also when only another organization uses it.

### 6.3 Printers

- **Supplies** is the shared list with the printer columns. Start: what needs attention first. Pressing the Supplies
  header brings that order back.
- **Reads stay:** `GET /monitoring/printers` for cards, list and supplies export; the dated `GET
  /monitoring/printers/usage` for the Usage tab, read when that tab is open and a period is set. The list is a `static`
  source: the browser sorts and pages the rows the page already has.
- **Both tabs share one filter**, held by the page (`useListFilterHash`) and given to the list (addition 6). Usage is
  still crossed with the printers answer, for every condition and the search, and still says how many printers had no
  readings.
- **Both exports stay:** same columns, same file names, every filtered row and not only the page, supplies in the order
  shown. Each keeps its own mark: `-truncated` and a notice depend on that tab's answer alone, and the supplies export
  still warns when run-out dates are missing.
- **Notices stay:** at most 2,000 printers; usage cut or period too long; and, when the supply history could not be
  read, "Runs out soon" without a number and disabled.
- **What changes:** the table becomes the shared list (pages, chosen columns), the state select becomes a condition in
  the filter bar. Usage stays its own table, a report grouped by customer.

## 7. Addresses

Every old address keeps its meaning. The list rewrites it once, in place, without a new history entry. Two differences
are intended: a search covers more fields (section 5.3), and an asset with only retired checks is not monitored (8.2).

| Old | New meaning |
|---|---|
| `/discovery#assets/site/<id>`, `assets.q=`, `?asset=<id>` | Unchanged |
| `/discovery#assets&assets.status=`, `.type=`, `.profile=` | Conditions in `assets.filters=` |
| `…assets.subnet=<range>`, `other`, `none` | The network field: the range, "outside the scanned networks" (with `assets.profile=`, the ranges of that profile only), "no address" |
| `…assets.sort=[-]host`, `type`, `approval`, `lastSeen` | `assets.sort=name.asc` and so on; `host` becomes `name` |
| `/monitoring#assets&site=<id>&all=1&q=`, `#checks`, `#add-network-asset` | Unchanged (the last needs an organization, section 6.2) |
| `/monitoring?assetId=<id>`; the same with `#checks` | Unchanged: the asset's monitoring settings; its checks, with New check prefilled |
| `/monitoring#assets&type=`, `state=active`, `paused`, `unconfigured` | Conditions in `filters=` on type and monitoring |
| `…state=configured`, `state=attention` | Active or paused; collection partial, failing, no template or no agent |
| `…sort=[-]asset`, `ip`, `type`, `overall`, `collection` | `asset` becomes `name`, `overall` becomes `monitoring` |
| `/monitoring/printers#supplies` or `#usage`, with `site=`, `q=`, `period=`, `from=`, `to=` | Unchanged, on both tabs |
| `…state=not_reporting`, `not_monitored`, `monitored`, `attention`, `runs_out_soon` | Printer state; `monitored` is all but not monitored, `attention` is critical or low, `runs_out_soon` is within the same days as the card |
| `…sort=[-]printer`, `org`, `site`, `lowest`, `runsOut`, `pages`, `lastReading` | The column of that name; `printer` becomes `name` |

**An unknown value is never dropped.** A selection with bulk actions would then cover more than the person sees. A type,
state or range that the page cannot read holds the list: no rows, no selection, "This filter cannot be read" and Clear
(`UnreadableFilterState`; the old key answers `null`). This is new: all three pages show the whole list today. A profile
that is gone is a readable value: it stays as a condition, finds nothing, reads "Unknown profile" and can be removed.
Only an unknown **sort** falls back to the starting order, since it does not change which rows are listed.

A link with a site still switches the header to that site's organization first (`hooks/useSiteFromHash.ts`). Links on
site and organization records take the new form in part 10.

## 8. The API

**`GET /network/assets`**, beside `/network/changes`: `orgId`, `siteId`, `monitored`, `search`, `filter` (the shared
filter as JSON), `sortBy`, `sortDir`, `page`, `limit`, `includeTotal`. It answers one page of rows with everything
section 5.2 shows, and the total. A field, value or sort it does not know is a 400 that names it.

**`GET /network/assets/summary`**: `orgId`, `siteId`, `profileId`. It answers the numbers of the tiles (with the waiting
assets per type), the profiles with their numbers, and the scanned ranges that the network field offers. The old reads
keep their answers for the users named in section 3.2.

### 8.1 One rule for what a caller sees

`routes/monitoringPrinters.ts` already has the whole rule in `resolvePrinterScope`: `resolveAnalyticsOrgScope`
(`routes/analyticsQueryScope.ts`) for the organizations, then the caller's sites (`normalizeSiteAllowlist`), then "no
sites" as an empty answer. Part 1 moves it to `services/networkAssetScope.ts` as **`resolveNetworkAssetScope`**, and
Printers uses it from there.

**Rows, total, tile numbers, profile choices and scanned ranges all go through it**, in both reads. One condition is
built from it once, and every statement uses that condition. A filter is always added to it with AND, so it can only
narrow. A named site outside the caller's sites is a 403, no sites gives an empty list with zeros and no choices, and
system scope must name an organization.

### 8.2 One row for each asset, before filter, order and page

- **SNMP:** one enrollment for each asset: the active one first, then the newest, then the highest id. The first two are
  today's rule on Monitoring; the id is new and settles ties.
- **Checks** are added up for each asset before they are joined, so they never multiply a row.
- **Retired checks do not count**: not in the total, not as active, not for "monitored". This is the rule of `GET
  /monitors`; the Monitoring page counts them today. An asset with only those and no SNMP becomes "not monitored". The
  number on the site record moves to the summary, so it still equals the list it opens.
- **Collection:** Monitoring's rule moves to `packages/shared`, for filter, order and cell. The record page and Printers
  keep theirs.

### 8.3 Page first, the rest after

As `services/deviceListQuery/run.ts` does: (1) find the ids of the page from narrow rows, joining only what the filter
and the order need; (2) read the other fields for those ids; (3) call `loadReachability` for those ids; (4) count,
unless `includeTotal` is false. The reads run one after another under that list's time limits. Too long is an error with
Retry, never part of a page.

**Order:** empty values last, "last seen" uses the first sighting for an asset never seen, and the asset id settles
ties. That makes the order definite for **one moment**. A scan writes "last seen" while people turn pages, so an asset
can still show twice or be missed between two pages. The selection goes by id, so a repeated asset counts once.

### 8.4 No migration is expected, and that is measured

The worker of **part 1** measures on 100,000 assets, with a script like
`apps/api/scripts/device-list-query-benchmark.ts` and limits set before the run, for all organizations, one organization
and a user with some sites. Plans kept: first and last page by last seen; first page by name, address, monitoring and
collection; `monitored` with each state; search that finds much, little and nothing; the total alone. The worker of
**part 2** adds "outside the scanned networks" and the summary to the same script. The pull request says for each case
whether it met its limit. If one does not, the index is a small migration of its own, merged before part 6 or 7.

### 8.5 Several organizations in one request

- The two new reads answer for the chosen organization, or for all the person can open.
- `bulk-approve`, one organization today, takes the organizations of its assets when no `orgId` is sent. The rows are
  locked and checked, and all change or none. `bulk-dismiss` stays as it is (question 3); the list sends the
  organization of the ticked rows.
- Profiles, jobs, map and monitors stay with one organization (question 5).
- **Older agents:** nothing changes; where one reported no model or web page, the cell shows a missing value, as now.

## 9. What goes away

- The tables in `components/discovery/DiscoveredAssetList.tsx` (later the file),
  `components/monitoring/MonitoringAssetsDashboard.tsx` and `components/monitoring/printers/PrinterSuppliesTable.tsx`:
  replaced by `NetworkAssetListView`.
- The page-wide "Choose an organization" on Discovery: the same message inside the tabs that need it.

No page, database table or route goes away, so no redirect is needed.

## 10. Parts

Each part is one pull request of at most about 800 **new or changed** lines, tests included. Deleted tables and their
old tests, and the language files, count extra. Parts that run at the same time share no file. Until part 9 Discovery
and Monitoring ask for an organization, so no change for several customers is sent before then.

| Part | Needs | New web, old API | Taking it back |
|---|---|---|---|
| 1, then 2 (reads) | None; 1 | API only; the old web does not call them | 2 after 6 and 7 are back; 1 after 2, 4 and 5 (they use its shared types) |
| 3 (bulk approve) | None | API only; one organization works as before | After 9 is back |
| 4, then 5 (shared list) | 1; 4 | Nothing is mounted yet | After 6, 7 and 8 are back |
| 6 and 7, together | 2, 5 | The list shows "could not be loaded" with Retry, and the rest of the page works. Release the API first | After 9 and 10 are back, each alone |
| 8, with 6 and 7 | 5 | Works: same reads | After 10 is back |
| 9 (all organizations) | **3**, 6, 7 | Approving for several customers is refused (400) and nothing changes | At any time before 10, else after it |
| 10 (clean-up) | 6 to 9 | Works | First |

| Part | Owns these files |
|---|---|
| **1. The read**: scope, search, order, pages | `packages/shared/src`: `networkAssetList.ts` in `types/` and `validators/`, `utils/snmpCollection.ts`, and their `index.ts` files. API: `services/networkAssetList/**`, `routes/networkAssets.ts`, its lines in `index.ts` and `services/mcpCoverage.ts`, `services/networkAssetScope.ts` with `routes/monitoringPrinters.ts`, the measuring script. `filter.ts` refuses every field for now |
| **2. Filter and summary** | `filter.ts` and `summary.ts` in `services/networkAssetList/`, `routes/networkAssets.ts`, its cases in the script |
| **3. Bulk approve over several customers** | `bulk-approve` in `routes/discovery.ts` and its tests |
| **4. Columns** | `components/networkAssets/`: `assetTypes.ts`, `networkAssetColumns.tsx`. The six additions in `components/shared/list/**` and `components/shared/filter/legacyFilterKeys.ts`. The new language file `networkAssets.json`. The types in `DiscoveredAssetList.tsx`, which exports them again, so no importer changes |
| **5. Filters, bulk actions, the list** | The other files of `components/networkAssets/`, `networkAssets.json`, `no-silent-mutations.test.ts` (adds the file with the bulk requests) |
| **6. Discovery** | `DiscoveredAssetList*`, the Assets tab in `DiscoveryPage.tsx`, `useDiscoveryFilters`, `baselines/no-new-handwritten-selection.txt`, `e2e-tests/tests/sites-reachability.spec.ts` (it waits for the old read, twice), checklist `discovery.md` |
| **7. Monitoring** | `MonitoringAssetsDashboard*`, the Assets tab in `MonitoringPage.tsx`, `monitoringHash.ts`, the monitoring number in `sites/record/useSiteNumbers.ts`, checklist `monitoring.md` |
| **8. Printers** | `components/monitoring/printers/**` (keeps the exports `lib/siteLinks.ts` uses), `baselines/no-local-missing-value.txt`, `e2e-tests/pages/PrintersPage.ts`, `e2e-tests/tests/printer-supplies.spec.ts`, checklist `monitoring-printers.md` |
| **9. All organizations** | `DiscoveryPage.tsx`, `MonitoringPage.tsx` (tabs, header buttons), `SNMPTemplateList.tsx`, `components/monitors/NetworkMonitorList.tsx`, `lib/routeScope.ts`, `networkAssets.json` |
| **10. Clean-up** | `lib/siteLinks.ts`, `lib/orgLinks.ts`, imports that still use the old type exports, then `DiscoveredAssetList.tsx` and its line in `no-silent-mutations.test.ts`, unused texts in the old language files with `locales/humanizedKeyBaseline.json`, a new guard test, `docs/agents/ui-coherence.md` |

New texts go into `networkAssets.json` only; parts 6 to 8 leave unused old texts for part 10. The checklists are in
`docs/testing/ui-coherence/monitoring-discovery/`. Parts 6 to 9 are also checked at phone width, and with a person who
may only read.

| Part | Tests | Browser walk |
|---|---|---|
| 1 | Integration, with two partners, two organizations and two sites each, rows **and** total: all organizations, one organization, a user with some sites, a user with none, a named site outside them (403). Printers gives the same answers after the move. Two enrollments, also with equal age, and three checks give one row; retired checks do not count. Every sort both ways with ties across a page break, on rows that do not change. Fields and reachability are read for the ids of the page only. The collection rule: SQL and function agree | None; call the route once per sort |
| 2 | The same four callers for each summary number, profile and range. Every filter field; an unknown field or value gives 400. "Outside the scanned networks": two organizations with the same range, an invalid range, no valid range, a profile filter. Each number equals the total of its list | None; call the route once per field |
| 3 | Assets of two organizations in one call; one that cannot be changed changes none; 201 ids refused; dismiss as before | None; part 9 walks it |
| 4 | Each cell with full and with missing values. Organization only with All organizations. Old sort names. No "select all matching" when no action takes it. `renderRowActions` in table and cards. A filter held by the page, changed from either side | None; not mounted yet |
| 5 | Every old key **and value** of section 7 gives the same assets as the old filter, but for the two intended differences. An unknown value shows no rows and no checkboxes until Clear; a profile that is gone finds nothing and can be removed. The tab name in the hash survives a change of page. Approve asks with the count for each customer; dismiss is disabled for two | None; not mounted yet |
| 6 | Two pages of ticks, one approve. `?asset=` for an asset on another page. An unknown site reads no list, old or new route | Open a site's assets from its record, filter Pending, approve two, reload, go Back |
| 7 | `?assetId=` with and without `#checks`, and the prefilled new check. The site record's number equals the list. A tile pressed with a type and a search set equals its list. `all=1`. With more than one page and another order chosen, an added asset comes first | Press each tile, sort by Collection, pause SNMP on a row, open its settings |
| 8 | With no sort, attention first. A card equals its list. The two exports: columns, order, and one cut while the other is not. Usage crossed with state and search. Old filtered links on both tabs | Sort by Runs out, turn to page 2, open Usage, go Back, export |
| 9 | Each tab with All organizations: list or message, and no request that needs an organization. Templates: use unknown, Delete disabled, a refused delete says why. The header line | Choose All organizations, search a MAC, open the organization from the row, go Back, approve assets of two customers, open each tab |
| 10 | Guard: no table of network assets outside the shared list. Link producers give addresses the page reads | The network links of a site and an organization record |

## 11. Owner questions

| # | Question | Recommendation | If nobody answers |
|---|---|---|---|
| 1 | Discovery and Monitoring now show the same list with different starting points. Should they stay two pages? | Yes, for now. Decide after people have used it; the shared list makes a merge small | Two pages stay |
| 2 | May one bulk approval cover several customers? It is all or nothing, and shows the count for each customer before it runs | Yes. It is the first situation in section 2 | Built as recommended |
| 3 | May one bulk **dismissal** cover several customers? A dismissed asset raises no Discovery alert later | No. A mistake is silent, so one customer at a time | One customer at a time |
| 4 | Is it acceptable to lose the numbers beside each subnet on Discovery? | Yes. The subnets stay as filter choices | They go away |
| 5 | Should Profiles, Jobs, Network changes, Baselines and Results also work with All organizations? | Later, as separate work. Network changes first, because its read already takes several | They ask for an organization in their tab |
| 6 | Is a "Not responding" filter needed soon? | Not in this work. It needs a stored reachability state, which is a design of its own | The column is shown but cannot be filtered |
