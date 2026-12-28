---
title: One list of network assets, for all organizations
status: Draft, waiting for the owner's answers (section 11)
date: 2026-12-28
issues: "#15038"
related: "The shared list (web-ui/2026-12-11-shared-list-component-spec.md), which left these tables for later; #13018 (Printers), #14512 (site filter on Monitoring), #15595 (a list read page by page)"
---

# One list of network assets, for all organizations

**Verified** means the author read the code at `origin/main` `56ea2f8bf7`. Everything in section 3 is
verified unless it says **assumed**. Nothing was run: no browser, no measurements. Paths under
`components/`, `lib/` and `hooks/` are in `apps/web/src/`. Paths under `routes/`, `services/` and
`db/` are in `apps/api/src/`.

## 1. The answer in short

- Discovery, Monitoring and Printers all list the same thing: a row of `discovered_assets`. Build
  **one network asset list on `ObjectList`** and mount it on all three pages. Each page starts with
  its own columns, filter and order.
- The rows do **not** go into the Devices list. Its network class holds only approved assets that are
  not linked to a device, and Discovery exists to handle the others (section 4).
- With All organizations in view, the list shows the assets of every organization the person can
  open. Each row names its organization and its site, and both are links.
- One new read serves Discovery and Monitoring; Printers keeps its own. No new table, no migration, no
  agent change. Old addresses keep working.

## 2. What a technician wants to do

1. **Triage after a scan.** "Which new assets wait for a decision, at any customer?" Filter on
   Pending, tick twenty rows from three customers, approve them once.
2. **Find one thing.** "A customer reads me a MAC address. What is it, and whose is it?" Search
   without choosing the organization first.
3. **Check monitoring.** "Where has SNMP collection stopped?" See every such asset with its customer
   and site, and open the settings from the row.
4. **Order toner.** "Which printers run out soon?" Sort by run-out date, then filter by site.
5. **Work on one site.** From the site record, open its assets, sort by address, choose the columns
   that matter, and find the same view tomorrow.

## 3. What exists today

### 3.1 Pages

| Page | List | All organizations | Columns today | Order |
|---|---|---|---|---|
| `/discovery`, Assets tab | `components/discovery/DiscoveredAssetList.tsx` (hand-written) | No. The whole page asks for an organization (`DiscoveryPage.tsx`) | Host, type, approval, last seen, actions | Sorted in the browser, shown as one page |
| `/monitoring`, Assets tab | `components/monitoring/MonitoringAssetsDashboard.tsx` (hand-written) | No. The tab asks for an organization | Asset, IP, type, overall, reachability, collection, SNMP, network checks, actions | Sorted in the browser, shown as one page |
| `/monitoring/printers`, Supplies tab | `components/monitoring/printers/PrinterSuppliesTable.tsx` (hand-written) | Yes, with an Organization column | Printer, organization, site, supplies, run-out, pages, last reading, actions | Sorted in the browser, shown as one page; up to 2,000 printers |
| `/devices`, network class | `components/devices/list/DeviceListView.tsx` on `ObjectList` | Yes | The columns of the Devices list | Sorted by the server, in numbered pages |

- Discovery and Monitoring show neither the site nor the organization of a row.
- Only Discovery has a bulk action: approve and dismiss, at most 200 ticked assets.
- The three tables share the row menu (`components/devices/networkDevice/NetworkAssetRowActions.tsx`)
  and the record page `/devices/network/<id>`.
- `DiscoveredAssetList.tsx` also exports the asset types, labels and mappers (`typeConfig`,
  `approvalStatusConfig`, `mapAsset`, `toDetail`). About twenty files import them from there.
- `components/snmp/` holds the Templates tab of `/monitoring`. It lists templates, not assets, and stays.
- `lib/routeScope.ts` marks `/discovery` and `/monitoring` as `org-required`, and
  `/monitoring/printers` as `org-or-all`. The line under the header follows it.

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
| `GET /snmp/templates` | `routes/snmp.ts` | Works without one | The Templates tab |

Two of the old reads have other users, so they stay: `/discovery/assets` (the asset picker of a
network check, the link on a device's header) and `/monitoring/assets` (the Results tab, the numbers
on the site record).

### 3.3 Tables

`discovered_assets` is the row of every list: organization and site (both always set), type,
approval, addresses, last seen, linked device, tags. Around it are `snmp_devices` (polling),
`network_monitors` (checks), `discovery_jobs` and `discovery_profiles` (which scan found it), and
`network_printers`, `network_printer_supplies` and their daily readings.

Two states are **worked out when a row is read** and are not stored:

- **Reachability** (`services/assetReachability.ts`) weighs scans, checks, probes and polls by age.
- **Collection** (collecting, partial, failing, no agent …) follows from three `snmp_devices` columns.
  The Monitoring page works it out in the browser. The record page and Printers use a slightly
  different rule in `services/snmpCollectionState.ts`: it has no "partial".

### 3.4 What `ObjectList` already gives

Columns to choose, saved per person; sorting; numbered pages; the filter bar; every state (loading,
empty, no permission, failed); a phone layout; a bulk bar; list state in the address. It needs **four
small additions** (`components/shared/list/`):

1. Read old sort names (`sort=-name`), as `legacyFilterKeys` already reads old filter keys.
2. Offer "select all matching" only when a bulk action accepts it. Today the link always shows.
3. Mark a `static` source as whole on purpose, without the developer warning for long sources.
4. Tell the toolbar the filtered and sorted rows of a `static` source, for the printers CSV.

## 4. Ways to do it

| | A. Put the rows into the Devices list | B. One asset list on `ObjectList` | C. Keep three tables, improve each |
|---|---|---|---|
| Idea | Discovery and Monitoring become filters of the network class | A shared list; each page is a preset of it | Add organization, site, pages to each table |
| Cost | Large: new fields, filters, bulk actions and row states in the device query | Medium: one read, one list, three pages | Small at first, then three times for every later change |
| What breaks | The network class would have to show pending, dismissed and linked assets, so device counts change everywhere and a linked asset appears beside its own device | Chip counts on Discovery get fewer (section 5.3) | Nothing |
| What stays wrong | Asset actions (approve, dismiss, SNMP) sit among device actions that do not fit | Two pages still show one object (question 1) | Three definitions of one object, against rule 1 of `docs/agents/ui-coherence.md` |

**Recommendation: B.** Against A, verified in `services/deviceListQuery/`: the network class holds only
approved assets without a linked device, while Discovery also needs the pending, dismissed and linked
ones. The status of a network row there cannot be filtered or sorted. Device groups, scripts and
patches do not apply to an asset, and approval does not apply to a device.

The Devices list does not change. Both lists open the same record.

## 5. The shared list

### 5.1 Parts

New folder `components/networkAssets/`:

| File | Holds |
|---|---|
| `NetworkAssetListView.tsx` | The list: `ObjectList` with the columns, filter bar and actions below. A page gives it a list id, starting columns, starting order, a source and a hash prefix |
| `assetTypes.ts`, `networkAssetColumns.tsx` | Types, labels and mappers, moved out of `DiscoveredAssetList.tsx`; every column, once |
| `networkAssetFilters.ts`, `legacyAssetKeys.ts` | The filter fields and one-click filters; what each old address key means now |
| `networkAssetActions.ts`, `networkAssetSource.ts` | The row and bulk actions, from today's row menu; the server source for Discovery and Monitoring |

One row type, `NetworkAssetListRow`, lives in `packages/shared`. Printer facts are an optional part
of it, so a printer cell and an asset cell are the same code on every page.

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

**How a row names its customer.** Organization stands right after the name. Organization and Site are
`EntityLink`s to their records. On a phone they form the line under the name: "Organization · Site".
Private addresses repeat between customers, so with All organizations the names of the checkbox and
the row menu, and every question before a change, include the organization: "Dismiss Switch 1 at
Northwind?".

Empty values use `MissingValue`. As `DESIGN.md` asks, a coloured chip appears only for a state that
needs attention; "Approved", "Active" and "Collecting" become plain text.

### 5.3 Filters, search and numbers

- **Fields:** organization (only with All organizations), site, type, approval, monitoring,
  collection, network, last seen, linked to a device, manufacturer, tags. Profile is offered with one
  organization chosen, since profile names repeat between customers. Printers has site, organization,
  model, **printer state** (critical, low, not reporting, no supply data, OK, not monitored) and
  **runs out within** (days).
- **Network** takes a range such as `10.0.0.0/24`, "no address", or "outside the scanned networks": in
  none of the networks that the profiles of the asset's **own organization** scan.
- **Search** covers name, host name, IP, MAC, manufacturer and model; on Printers also serial number,
  organization and site, as now.
- **Tiles above the list**, on all three pages: Discovery has Pending, Approved, Dismissed; Monitoring
  its four of today; Printers its cards. A tile counts the chosen organization (or all) and site.
  Pressing it **replaces** the filter and the search, so its number equals the list it opens.
- **What is lost:** on Discovery, the numbers beside each type, profile and subnet, the response time
  (it stays on the record) and the tint of pending rows. On all three, a click beside the name no
  longer opens the record; the name does, and Enter on the row.
- **Reachability cannot be filtered or sorted**, as today: it is not stored. Its header says so.

### 5.4 Actions and permissions, all existing

| Action | Where | Permission |
|---|---|---|
| Open the record; quick view (Discovery) | Row | `devices:read` |
| Open the asset's web page (today's `NetworkAssetWebUiButton`, in a narrow column of its own) | Row | `devices:execute` and `remote:access` |
| Monitoring settings | Row | `devices:read` to open, as now |
| Pause, resume, disable SNMP | Row | `devices:write` |
| Approve, dismiss | Row and bulk (Discovery) | `devices:write` |

- Changes ask for MFA as now. Bulk works on ticked rows, at most 200, across pages. "All matching" is not offered for approve and
  dismiss: nobody should approve rows they have not seen.
- Monitoring and Printers have no bulk action today and get none, so their rows have no checkboxes.

## 6. Page by page

### 6.1 Discovery

- **Assets** is the shared list. Start: every asset, newest "last seen" first, hash prefix `assets`.
- With All organizations, the page no longer hides everything. The tabs are always shown. Assets
  works. Profiles, Jobs, Network map, Network changes and Baselines each show "Choose an organization"
  **inside their tab**, with the existing `OrgRequiredState`.
- The quick view and `?asset=<id>` read the asset by id, so its row may be on another page.

### 6.2 Monitoring

- **Assets** is the shared list. Start: monitored assets, newest "last seen" first. The switch
  "Monitored / All discovered" stays and is still written as `all=1`.
- **Add network asset** needs one organization. With All organizations the button is disabled and its
  tooltip says to choose one. After adding, the page switches to All discovered, as now. The new asset
  was never seen, so it sorts by when it was added and comes first.
- **Results** shows "Choose an organization" inside its tab. **Templates** works without one
  (verified for the read; **assumed** for the whole editor).

### 6.3 Printers

- **Supplies** is the shared list with the printer columns. Start: what needs attention first. Pressing
  the Supplies header brings that order back.
- It keeps `GET /monitoring/printers`. Cards, CSV, Usage and list all come from that one answer, so
  they always agree. The list uses the `static` source: the browser sorts and pages those rows. The
  answer stays limited to 2,000 printers, with today's notice.
- When the supply history could not be read, "Runs out soon" has no number and is disabled, as now.
- The page, not the list, holds the filter (`useListFilterHash`), because **Usage** uses the same one.
  Usage stays its own table, a report grouped by customer.

## 7. Addresses

Every old address opens the same rows as before. The list rewrites it once, in place, without a new
history entry.

| Old | New meaning |
|---|---|
| `/discovery#assets/site/<id>`, `assets.q=`, `?asset=<id>` | Unchanged |
| `/discovery#assets&assets.status=`, `.type=`, `.profile=` | Conditions in `assets.filters=` |
| `…assets.subnet=<range>`, `other`, `none` | The network field: the range, "outside the scanned networks", "no address" |
| `…assets.sort=[-]host`, `type`, `approval`, `lastSeen` | `assets.sort=name.asc` and so on; `host` becomes `name` |
| `/monitoring#assets&site=<id>&all=1&q=`, `?assetId=<id>`, `#checks`, `#add-network-asset` | Unchanged |
| `/monitoring#assets&type=`, `state=active`, `paused`, `unconfigured` | Conditions in `filters=` on type and monitoring |
| `…state=configured`, `state=attention` | Active or paused; collection partial, failing, no template or no agent |
| `…sort=[-]asset`, `ip`, `type`, `overall`, `collection` | `asset` becomes `name`, `overall` becomes `monitoring` |
| `/monitoring/printers#supplies` or `#usage`, with `site=`, `q=`, `period=`, `from=`, `to=` | Unchanged, on both tabs |
| `…state=not_reporting`, `not_monitored`, `monitored`, `attention`, `runs_out_soon` | Printer state; `monitored` is all but not monitored, `attention` is critical or low, `runs_out_soon` is within the same days as the card |
| `…sort=[-]printer`, `org`, `site`, `lowest`, `runsOut`, `pages`, `lastReading` | The column of that name; `printer` becomes `name` |

An old value that the page does not know is ignored, as today; it never empties the list.
A link with a site still switches the header to that site's organization first
(`hooks/useSiteFromHash.ts`). Links on site and organization records take the new form in part 10.

## 8. The API

**One new read: `GET /network/assets`**, beside `/network/changes` and `/network/baselines`.

- **Takes:** `orgId`, `siteId`, `monitored` (only assets with SNMP or a check), `search`, `filter` (the
  shared filter as JSON), `sortBy`, `sortDir`, `page`, `limit`, `includeTotal`.
- **Answers:** the rows of one page and the total. A row has id, organization id and name, site id and
  name, names, addresses, type, approval, last seen, reachability, monitoring, SNMP, check counts,
  collection, linked device, profile, tags and web pages. Reachability comes from `loadReachability`.
- **Order:** always ends with the asset id, so a row never appears on two pages. Empty values go last;
  "last seen" uses the first sighting for an asset never seen, as the Devices read does.
- **Refusals:** a field or a sort it does not know is a 400 that names it. It never ignores one.
- **Collection:** the Monitoring page's rule moves to `packages/shared`, for the read's filter and
  order and for the cell. The record page and Printers keep their own rule.

**One more read: `GET /network/assets/summary`** with `orgId` and `siteId`: the numbers for the
one-click filters of Discovery and Monitoring.

**Which reads and changes take several organizations**

| | Now | After |
|---|---|---|
| `GET /network/assets`, `…/summary` | New | The chosen organization, or all the person can open. System scope must name one, as Printers does |
| `GET /monitoring/printers` | Several | Unchanged |
| `bulk-approve`, `bulk-dismiss` | One | Without `orgId`, the organizations are those of the assets, as the single approve does. Every asset must be one the person may change, or nothing changes. Still at most 200 |
| Profiles, jobs, map, monitors | One | Unchanged (question 3) |

The new reads use `resolveAnalyticsOrgScope`, as Printers does, the site rules of
`services/discoveredAssetListConditions.ts`, and the permission `devices:read`. The old reads keep
their answers for the users named in section 3.2.

**Tables and migrations:** none.
**Older agents:** nothing changes for them; no command, message or result is new. Where an older agent
reported no model or web page, the cell shows a missing value, as now.

## 9. What goes away

| Goes away | Replaced by |
|---|---|
| The table in `components/discovery/DiscoveredAssetList.tsx`, then the file | `NetworkAssetListView`, `assetTypes.ts` |
| `components/monitoring/MonitoringAssetsDashboard.tsx` | `NetworkAssetListView` and the tiles |
| `components/monitoring/printers/PrinterSuppliesTable.tsx` | `NetworkAssetListView` |
| `components/devices/networkDevice/NetworkAssetRowActions.tsx` (only these three tables use it) | `networkAssetActions.ts` |
| The page-wide "Choose an organization" on Discovery | The same message inside the tabs that need it |

No page, database table or route goes away, so no redirect is needed. Merging the pages (question 1)
would be a later change with its own redirect.

## 10. Parts

Each part is one pull request of at most about 800 **new or changed** lines, tests included. Deleted
tables and their old tests, and the language files, count extra.

**Order:** 1 first. Then 2 and 4 at the same time; 3 at any time. 5 after 4. Then 6, 7 and 8 at the
same time (6 and 7 need 2 and 5; 8 needs 5). Then 9, then 10. Parts that run at the same time share no
file. Until part 9 Discovery and Monitoring still ask for an organization, so each step can be released.

| Part | Owns these files |
|---|---|
| **1. The read**: scope, search, order, pages | `packages/shared/src`: `networkAssetList.ts` in `types/` and `validators/`, `utils/snmpCollection.ts`, and their `index.ts` files. API: `services/networkAssetList/**`, `routes/networkAssets.ts`, its lines in `index.ts` and `services/mcpCoverage.ts`. `filter.ts` refuses every field for now |
| **2. Filter and summary** | After part 1: `filter.ts` and `summary.ts` in `services/networkAssetList/`, `routes/networkAssets.ts` |
| **3. Bulk over several customers** | The two bulk routes in `routes/discovery.ts` and their tests |
| **4. Columns** | `components/networkAssets/`: `assetTypes.ts`, `networkAssetColumns.tsx`. The four additions in `components/shared/list/**` and `components/shared/filter/legacyFilterKeys.ts`. The new language file `networkAssets.json`. The types in `DiscoveredAssetList.tsx`, which exports them again, so no importer changes |
| **5. Filters, actions, the list** | The other files of `components/networkAssets/`, `networkAssets.json`, `no-silent-mutations.test.ts` (adds the file with the bulk requests) |
| **6. Discovery** | `DiscoveredAssetList*`, the Assets tab in `DiscoveryPage.tsx`, `useDiscoveryFilters`, `baselines/no-new-handwritten-selection.txt`, `e2e-tests/tests/sites-reachability.spec.ts` (it waits for the old read, twice), checklist `discovery.md` |
| **7. Monitoring** | `MonitoringAssetsDashboard*`, the Assets tab in `MonitoringPage.tsx`, `monitoringHash.ts`, checklist `monitoring.md` |
| **8. Printers** | `components/monitoring/printers/**` (keeps the exports `lib/siteLinks.ts` uses), `baselines/no-local-missing-value.txt`, `e2e-tests/pages/PrintersPage.ts`, `e2e-tests/tests/printer-supplies.spec.ts`, checklist `monitoring-printers.md` |
| **9. All organizations** | `DiscoveryPage.tsx`, `MonitoringPage.tsx` (tabs, header buttons), `lib/routeScope.ts`, `networkAssets.json` |
| **10. Clean-up** | `lib/siteLinks.ts`, `lib/orgLinks.ts`, imports that still use the old type exports, then `DiscoveredAssetList.tsx` and its line in `no-silent-mutations.test.ts`, `NetworkAssetRowActions*`, unused texts in the old language files with `locales/humanizedKeyBaseline.json`, a new guard test, `docs/agents/ui-coherence.md` |

New texts go into `networkAssets.json` only; parts 6 to 8 leave unused old texts for part 10.
The checklists are in `docs/testing/ui-coherence/monitoring-discovery/`. Parts 6 to 9 are also
checked at phone width, and with a person who may only read.

| Part | Tests | Browser walk |
|---|---|---|
| 1 | Integration, with two partners, two organizations and two sites: only own rows; `orgId` and `siteId` narrow; a person limited to one site sees that site. Every sort both ways, with ties across a page break; an asset never seen. An unknown sort gives 400. The collection rule: SQL and function agree | None; call the route once per sort |
| 2 | Every filter field; an unknown one gives 400. "Outside the scanned networks" with two organizations that use the same range. Each summary number equals the total of its list | None; call the route once per field |
| 3 | Assets of two organizations in one call; one asset out of reach changes nothing; 201 ids refused | None; part 9 walks it |
| 4 | Each cell with full and with missing values. Organization only with All organizations. Old sort names. No "select all matching" when no action takes it | None; not mounted yet |
| 5 | Every old key **and value** of section 7 gives the same assets as the old filter; an unknown value gives the whole list. The tab name in the hash survives a change of page. Actions hidden without the permission | None; not mounted yet |
| 6 | Two pages of ticks, one approve. `?asset=` for an asset on another page. An unknown site reads no list, old or new route | Open a site's assets from its record, filter Pending, approve two, reload, go Back |
| 7 | A tile pressed with a type and a search set equals its list. `all=1`. With more than one page, an added asset comes first | Press each tile, sort by Collection, pause SNMP on a row, open its settings |
| 8 | With no sort, attention first. A card equals its list. The CSV has the filtered rows in the order shown. Old filtered links on both tabs | Sort by Runs out, turn to page 2, open Usage, go Back, export |
| 9 | Each tab with All organizations: list or message, and no request that needs an organization. The header line | Choose All organizations, search a MAC, open the organization from the row, go Back, approve assets of two customers, open each tab |
| 10 | Guard: no table of network assets outside the shared list. Link producers give addresses the page reads | The network links of a site and an organization record |

## 11. Owner questions

| # | Question | Recommendation | If nobody answers |
|---|---|---|---|
| 1 | Discovery and Monitoring now show the same list with different starting points. Should they stay two pages? | Yes, for now. Decide after people have used it; the shared list makes a merge small | Two pages stay |
| 2 | Should bulk approve be allowed for assets of several customers at once? | Yes. It is the first situation in section 2, and the question before the change counts the organizations | Built as recommended |
| 3 | Should Profiles, Jobs, Network changes, Baselines and Results also work with All organizations? | Later, as separate work. Network changes first, because its read already takes several | They ask for an organization in their tab |
| 4 | Should Monitoring open on monitored assets only, as now, or on all discovered assets? | Monitored only. The switch is one click away | Monitored only |
| 5 | Is it acceptable to lose the numbers beside each type, profile and subnet on Discovery? | Yes. Approval keeps its numbers | They go away |
| 6 | Is a "Not responding" filter needed soon? | Not in this work. It needs a stored reachability state, which is a design of its own | The column is shown but cannot be filtered |
