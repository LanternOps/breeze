---
title: One list of network assets, for all organizations
status: Draft, waiting for the owner's answers (section 11)
date: 2026-12-28
issues: "#15038"
builds_on: "The shared list (web-ui/2026-12-11-shared-list-component-spec.md), which left these tables for later"
related: "#13018 (Printers), #14512 (site filter on Monitoring), #15595 (a list read page by page)"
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
- One new read serves Discovery and Monitoring. Printers keeps the read it has.
- No new table, no migration, no agent change. Old addresses keep working.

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

| Page | List | All organizations | Columns today | Order and pages |
|---|---|---|---|---|
| `/discovery`, Assets tab | `components/discovery/DiscoveredAssetList.tsx` (hand-written) | No. The whole page asks for an organization (`DiscoveryPage.tsx`) | Host, type, approval, last seen, actions | Sorted in the browser, no pages |
| `/monitoring`, Assets tab | `components/monitoring/MonitoringAssetsDashboard.tsx` (hand-written) | No. The tab asks for an organization | Asset, IP, type, overall, reachability, collection, SNMP, network checks, actions | Sorted in the browser, no pages |
| `/monitoring/printers`, Supplies tab | `components/monitoring/printers/PrinterSuppliesTable.tsx` (hand-written) | Yes, with an Organization column | Printer, organization, site, supplies, run-out, pages, last reading, actions | Sorted in the browser, no pages, at most 2,000 printers |
| `/devices`, network class | `components/devices/list/DeviceListView.tsx` on `ObjectList` | Yes | The columns of the Devices list | Sorted and paged by the server |

- Discovery and Monitoring show neither the site nor the organization of a row.
- Only Discovery has a bulk action: approve and dismiss, at most 200 ticked assets.
- The three tables share the row menu (`components/devices/networkDevice/NetworkAssetRowActions.tsx`)
  and the record page `/devices/network/<id>`.
- `DiscoveredAssetList.tsx` also exports the asset types, labels and mappers (`typeConfig`,
  `approvalStatusConfig`, `mapAsset`, `toDetail`). About twenty files import them from there.
- `components/snmp/` holds the SNMP template list and its editor, which `/monitoring` mounts as its
  Templates tab. It lists templates, not assets, so it stays as it is. `/snmp` redirects to
  `/monitoring`.
- `lib/routeScope.ts` marks `/discovery` and `/monitoring` as `org-required`, and
  `/monitoring/printers` as `org-or-all`. The line under the header follows it.

### 3.2 Reads and changes

| Route | File | Organizations in one answer | Notes |
|---|---|---|---|
| `GET /discovery/assets` | `routes/discovery.ts` | One | Every row in one answer. No search, order or pages. No site or organization name |
| `POST /discovery/assets/bulk-approve`, `…/bulk-dismiss` | `routes/discovery.ts` | One | At most 200 ids, all or nothing |
| `GET`, `PATCH /discovery/assets/:id`, approve, dismiss | `routes/discovery.ts` | Taken from the asset | Work with All organizations |
| `GET /monitoring/assets` | `routes/monitoring.ts` | One | Every row, with SNMP state and check counts |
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
- **Collection** (collecting, failing, no agent …) follows from three `snmp_devices` columns. The
  Monitoring page works it out in the browser; `services/snmpCollectionState.ts` has a similar rule.

### 3.4 What `ObjectList` already gives

Choosable columns saved per person, sorting, numbered pages, the filter bar, all states (loading,
empty, no match, no permission, failed), a phone layout, a bulk bar, and list state in the address
(`components/shared/list/`). A column can be offered for All organizations only.
`legacyFilterKeys` turns old filter keys in an address into the new filter. It does **not** read the
old order, `sort=-name`; the shared list writes `sort=name.desc`.

## 4. Ways to do it

| | A. Put the rows into the Devices list | B. One asset list on `ObjectList` | C. Keep three tables, improve each |
|---|---|---|---|
| Idea | Discovery and Monitoring become filters of the network class | A shared list; each page is a preset of it | Add organization, site, pages to each table |
| Cost | Large: new fields, filters, bulk actions and row states in the device query | Medium: one read, one list, three pages | Small at first, then three times for every later change |
| What breaks | The network class would have to show pending, dismissed and linked assets, so device counts change everywhere and a linked asset appears beside its own device | Chip counts on Discovery get fewer (section 5.3) | Nothing |
| What stays wrong | Asset actions (approve, dismiss, SNMP) sit among device actions that do not fit | None of the questions in section 2 | Three definitions of one object, against rule 1 of `docs/agents/ui-coherence.md` |

**Recommendation: B.** The reasons against A, all verified in `services/deviceListQuery/`:

- The network class holds only approved assets without a linked device. Pending, dismissed and linked
  assets are most of Discovery's work.
- The status of a network row there cannot be filtered or sorted, and the extra column groups
  (projections) are for agent devices only.
- Device groups, scripts, patches and maintenance do not apply to an asset, and approval does not
  apply to a device.

The two lists answer different questions. The Devices list says "what do we manage", the asset list
says "what is on the networks". Both open the same record. The Devices list does not change.

## 5. The shared list

### 5.1 Parts

New folder `components/networkAssets/`:

| File | Holds |
|---|---|
| `NetworkAssetListView.tsx` | The list: `ObjectList` with the columns, filter bar and actions below. A page gives it a list id, starting columns, starting order, a source and a hash prefix |
| `assetTypes.ts` | Types, labels and mappers, moved out of `DiscoveredAssetList.tsx` |
| `networkAssetColumns.tsx` | Every column, once |
| `networkAssetFilters.ts` | The fields and one-click filters, as `monitoring/monitorFilterCatalog.ts` does |
| `networkAssetActions.ts` | The row and bulk actions, from today's row menu |
| `networkAssetSource.ts` | The server source for Discovery and Monitoring |
| `legacyAssetKeys.ts` | What each old address key means now |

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
| Network checks (active of total) | Yes | Off | On | Not offered |
| Last seen | Yes | On | Off | Not offered |
| Linked device, profile, tags | Device and profile | Off | Off | Not offered |
| Supplies, lowest supply, runs out, pages in 30 days, last reading | All but Supplies | Not offered | Not offered | On |

**How a row names its customer.** Organization stands right after the name. Organization and Site are
`EntityLink`s to their records. On a phone they form the line under the name: "Organization · Site".
Private addresses repeat between customers, so with All organizations the names of the checkbox and
the row menu, and every question before a change, include the organization: "Dismiss Switch 1 at
Northwind?".

Empty values use `MissingValue`. As `DESIGN.md` asks, a coloured chip appears only for a state that
needs attention; "Approved", "Active" and "Collecting" become plain text.

### 5.3 Filters, search and counts

- **Fields:** organization (only with All organizations), site, type, approval, monitoring,
  collection, network, last seen, linked to a device (yes, no), manufacturer, tags. Profile is offered
  with one organization chosen, since profile names repeat between customers.
- **Network** takes a range such as `10.0.0.0/24`, "outside the scanned networks", or "no address".
- **Search** covers name, host name, IP, MAC, manufacturer and model.
- **One-click filters:** Discovery has Pending, Approved, Dismissed. Monitoring has the four tiles it
  has now. Printers has its cards. Each shows its number, counted for the chosen organization or all
  of them, and drops the search when pressed, as the tiles do today.
- **What is lost:** the numbers beside each type, profile and subnet on Discovery. The choices stay in
  the filter bar.
- **Reachability cannot be filtered or sorted**, as today. The server would have to work it out for
  every asset before it could cut a page. Its column header says so.

### 5.4 Actions and permissions

All existing, none new:

| Action | Where | Permission |
|---|---|---|
| Open the record; quick view (Discovery) | Row | `devices:read` |
| Open the asset's web page | Row | `devices:execute` and `remote:access` |
| Monitoring settings | Row | `devices:read` to open, as now |
| Pause, resume, disable SNMP | Row | `devices:write` |
| Approve, dismiss | Row and bulk (Discovery) | `devices:write`; the bulk routes ask for MFA as now |

- Bulk works on ticked rows, at most 200, across pages. "All matching" is not offered for approve and
  dismiss: nobody should approve rows they have not seen.
- Monitoring and Printers have no bulk action today and get none here, so their rows have no
  checkboxes.
- A person limited to some sites sees the assets of those sites only, as now.

## 6. Page by page

### 6.1 Discovery

- **Assets** is the shared list. Start: every asset, last seen first, hash prefix `assets`.
- With All organizations, the page no longer hides everything. The tabs are always shown. Assets
  works. Profiles, Jobs, Network map, Network changes and Baselines each show "Choose an organization"
  **inside their tab**, with the existing `OrgRequiredState`.
- The quick view and `?asset=<id>` read the asset by id, so they open also when its row is on another
  page.

### 6.2 Monitoring

- **Assets** is the shared list. Start: monitored assets, last seen first. The switch "Monitored /
  All discovered" stays and is still written as `all=1`.
- The four tiles stay and act as one-click filters.
- **Add network asset** needs one organization. With All organizations the button is shown but
  disabled, and its tooltip says to choose an organization.
- **Results** shows "Choose an organization" inside its tab. **Templates** works without one
  (verified for the read; **assumed** for the whole editor).

### 6.3 Printers

- **Supplies** is the shared list with the printer columns. Start: what needs attention first.
- It keeps `GET /monitoring/printers`. The cards, the CSV file, the Usage tab and the list all come
  from that one answer, so they always agree, and run-out dates exist only once it is complete. The
  list uses the shared list's `static` source, which sorts and pages those rows in the browser. The
  answer stays limited to 2,000 printers, with today's notice.
- `ObjectList` warns developers when a static source is longer than a page. It gets a small setting
  for a source that is whole on purpose.
- **Usage** stays its own table: it is a report grouped by customer, not a list of assets. It uses the
  same filter as Supplies.

### 6.4 Devices, site and organization records

No change. Their links to the three pages keep working. In the last part the links are written in the
new form.

## 7. Addresses

Every old address opens the same rows as before. The list rewrites it once, in place, without a new
history entry.

| Old | New meaning |
|---|---|
| `/discovery#assets/site/<id>` | Unchanged; the site chip stays |
| `/discovery#assets&assets.status=`, `.type=`, `.profile=`, `.subnet=` | Conditions in `assets.filters=` |
| `/discovery#assets&assets.q=` | Unchanged |
| `/discovery#assets&assets.sort=-lastSeen` (`host`, `type`, `approval`) | `assets.sort=lastSeen.desc` (`host` becomes `name`) |
| `/discovery?asset=<id>` | Opens the quick view |
| `/monitoring#assets&site=<id>&all=1&q=` | Unchanged |
| `/monitoring#assets&state=`, `type=` | Conditions in `filters=`; `configured` means active or paused, `attention` means the four collection problems |
| `/monitoring#assets&sort=-collection` (`asset`, `ip`, `type`, `overall`) | `sort=collection.desc` (`asset` becomes `name`, `overall` becomes `monitoring`) |
| `/monitoring?assetId=<id>`, `#checks`, `#add-network-asset` | Unchanged |
| `/monitoring/printers#supplies&state=&site=&q=&sort=` | `state` becomes a condition, `sort` as above, the rest unchanged |
| `/monitoring/printers#usage&period=&from=&to=` | Unchanged |

A link with a site still switches the header to that site's organization first
(`hooks/useSiteFromHash.ts`). The shared list gets one addition: a map of old sort names, read
together with `legacyFilterKeys`.

## 8. The API

**One new read: `GET /network/assets`**, beside `/network/changes` and `/network/baselines`.

- **Takes:** `orgId`, `siteId`, `monitored` (only assets with SNMP or a check), `search`, `filter` (the
  shared filter as JSON), `sortBy`, `sortDir`, `page`, `limit`, `includeTotal`.
- **Answers:** the rows of one page and the total. A row has id, organization id and name, site id and
  name, names, addresses, type, approval, last seen, reachability, monitoring, SNMP, check counts,
  collection, linked device, profile, tags and web pages.
- **Order:** always ends with the asset id, so a row never appears on two pages. Empty values go last.
- **Refusals:** a field or a sort it does not know is a 400 that names it. It never ignores one.
- **Reachability** is read for the rows of the page, with the existing `loadReachability`.
- **Collection** gets one rule in `packages/shared`, used by the read's filter and order, by the cell
  and by the printers. A table test holds the SQL and the function to the same answers.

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

**Tables and migrations:** none. If a part finds it needs an index, that is its own small migration.

**Older agents:** nothing changes for them. No command, message or result is new. An asset scanned by
an older agent may lack a model, web pages or table values; the cell shows a missing value, as now.

## 9. What goes away

| Goes away | Replaced by |
|---|---|
| The table in `components/discovery/DiscoveredAssetList.tsx`, then the file | `NetworkAssetListView`, `assetTypes.ts` |
| `components/monitoring/MonitoringAssetsDashboard.tsx` | `NetworkAssetListView` and the tiles |
| `components/monitoring/printers/PrinterSuppliesTable.tsx`, and the sorting in `printerFilters.ts` | `NetworkAssetListView` |
| `components/devices/networkDevice/NetworkAssetRowActions.tsx` (only these three tables use it) | `networkAssetActions.ts` |
| The page-wide "Choose an organization" on Discovery | The same message inside the tabs that need it |
| The lines of these files in `lib/__tests__/baselines/` | Nothing |

No page, database table or route goes away, so no redirect is needed. If the owner merges the pages
(question 1), that is a later change with its own redirect.

## 10. Parts

Each part is one pull request of at most about 800 changed lines, tests included. Language files count
extra: each new text is needed in every language. Parts 4, 5 and 6 can be done at the same time.

```
1 read ──┬─ 2 summary and bulk ─────────────┐
         └─ 3 shared list ─┬─ 4 Discovery ──┼─ 7 all organizations ─ 8 clean-up
                           ├─ 5 Monitoring ─┤
                           └─ 6 Printers ───┘
```

Parts 4 and 5 also need part 2, for their numbers. Until part 7 both pages still ask for an
organization, so each step can be released.

| Part | Owns these files |
|---|---|
| **1. The read** | `packages/shared`: `types/networkAssetList.ts`, `validators/networkAssetList.ts`, `utils/snmpCollection.ts`. API: `services/networkAssetList/**`, `routes/networkAssets.ts`, its line in `index.ts` |
| **2. Summary and bulk** | `services/networkAssetSummary.ts`, `routes/networkAssetsSummary.ts`, its line in `index.ts` (after part 1), the two bulk routes in `routes/discovery.ts` |
| **3. The shared list** | `components/networkAssets/**`, `components/shared/list/**` and `components/shared/filter/legacyFilterKeys.ts` (old sort names, whole static source), the new language file `networkAssets.json`. `DiscoveredAssetList.tsx`: its types move out and are exported again from there, so no importer changes |
| **4. Discovery** | `components/discovery/DiscoveredAssetList*`, the Assets tab in `DiscoveryPage.tsx`, `useDiscoveryFilters`, `discovery.json`, checklist `discovery.md` |
| **5. Monitoring** | `MonitoringAssetsDashboard*`, the Assets tab in `MonitoringPage.tsx`, `monitoringHash.ts`, `common.json`, checklist `monitoring.md` |
| **6. Printers** | `components/monitoring/printers/**`, `monitoring.json`, `e2e-tests/tests/printer-supplies.spec.ts`, checklist `monitoring-printers.md` |
| **7. All organizations** | `DiscoveryPage.tsx`, `MonitoringPage.tsx` (tabs, header buttons), `lib/routeScope.ts`, the texts it needs in `networkAssets.json` |
| **8. Clean-up** | Links (`lib/siteLinks.ts`, `lib/orgLinks.ts`), imports that still use the old type exports, `NetworkAssetRowActions*`, the baselines, a new guard test, `docs/agents/ui-coherence.md` |

The checklists are in `docs/testing/ui-coherence/monitoring-discovery/`.

### Tests and browser walk

| Part | Tests | Short walk |
|---|---|---|
| 1 | Integration, with two partners, two organizations and two sites: only own rows; `orgId` and `siteId` narrow; a person limited to one site sees that site. Every sort in both directions, with ties across a page break. Every filter field. Unknown field and sort give 400. The collection rule: SQL and function agree | None; call the route once per sort |
| 2 | Summary equals the total of the list with the same filter. Bulk with assets of two organizations; one asset out of reach changes nothing; 201 ids refused | None |
| 3 | Each column's cell with full and with missing values. Organization only with All organizations. Each old key and old sort, alone and together. The tab name in the hash survives a change of page. Actions hidden without the permission | None; not mounted yet |
| 4 | Pending filter, two pages of ticks, one approve. `?asset=` for an asset on another page. Old Discovery links | Open a site's assets from its record, filter Pending, approve two, reload, go Back |
| 5 | Each tile equals its list. `all=1`. An added asset is visible afterwards. Old Monitoring links | Press each tile, sort by Collection, pause SNMP on a row, open its settings |
| 6 | Order with no sort is attention first. A card equals its list. The CSV has the filtered rows. Usage follows the filter | Sort by Runs out, turn to page 2, open Usage, go Back, export |
| 7 | Each tab with All organizations: list or message, and no request that needs an organization. Bulk over two organizations. The header line | Choose All organizations, search a MAC, open the organization from the row, go Back, open each tab, choose one organization |
| 8 | Guard: no table of network assets outside the shared list. Link producers give addresses the page reads | The network links of a site and an organization record |

Parts 4 to 7 are also checked at phone width, and with a person who may only read.

## 11. Owner questions

| # | Question | Recommendation | If nobody answers |
|---|---|---|---|
| 1 | Discovery and Monitoring now show the same list with different starting points. Should they stay two pages? | Yes, for now. Decide after people have used it; the shared list makes a merge small | Two pages stay |
| 2 | Should bulk approve be allowed for assets of several customers at once? | Yes. It is the first situation in section 2, and the question before the change counts the organizations | Built as recommended |
| 3 | Should Profiles, Jobs, Network changes, Baselines and Results also work with All organizations? | Later, as separate work. Network changes first, because its read already takes several | They ask for an organization in their tab |
| 4 | Should Monitoring open on monitored assets only, as now, or on all discovered assets? | Monitored only. The switch is one click away | Monitored only |
| 5 | Is it acceptable to lose the numbers beside each type, profile and subnet on Discovery? | Yes. Approval keeps its numbers | They go away |
| 6 | Is a "Not responding" filter needed soon? | Not in this work. It needs a stored reachability state, which is a design of its own | The column is shown but cannot be filtered |

**Decided here, not asked:** rows stay out of the Devices list; Printers keeps its read; Usage stays a
report; approve and dismiss never act on "all matching"; no new permission.
