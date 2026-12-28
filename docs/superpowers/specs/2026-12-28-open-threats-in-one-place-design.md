---
title: Open threats in one place
status: Draft, waiting for the owner questions in §10
date: 2026-12-28
issues: "#14971 (this spec)"
---

# Open threats in one place

**Evidence.** Facts come from reading `origin/main` at `56ea2f8bf7`. They are **verified** (the author read the code)
unless marked **assumed**. Nothing was checked in a browser, against a vendor, or timed. Web paths are relative to
`apps/web/src/`, API paths to `apps/api/src/`, unless they start with `apps/`, `packages/` or `docs/`.

**Rules that bind this work:** `docs/agents/ui-coherence.md` 1 to 5, 7, 9 to 13 and 15, and `apps/web/DESIGN.md`. No setting is
added, so `docs/agents/settings.md` asks for nothing.

**Answer in short.** The one place is the **Threats** page, at `/security/threats`. It lists the findings of all
sources, reads them with one new combined read, and needs no new table. The EDR page and the Threats tab of IOC Scans
go away, Security Response keeps tracked incidents only, and every old address still works.

## 1. What a technician wants to do

- **S1. Morning check.** "What is open, at any customer, worst first?" One list, no tab to choose.
- **S2. One bad file.** "This file turned up at one customer. Is it anywhere else, whoever found it?" One search.
- **S3. Deal with it.** "Quarantine these five." Some were found by Breeze, some by SentinelOne, one by Huntress. The list
  acts where it can and says where the rest has to be done.
- **S4. Make it a case.** "This one is serious." Create an incident from the row, and see later that it has one.
- **S5. One device.** "What is wrong with this laptop?" The same rows, on the device.

## 2. What exists today

### 2.1 Pages

| Place | Component | Shows | Row actions | List state in the address |
|---|---|---|---|---|
| `/security/vulnerabilities`, called Threats | `components/security/VulnerabilitiesPage.tsx` | Breeze scan findings | quarantine, remove (also in bulk) | filter and search |
| `/security/scans#threats` | `ThreatList.tsx`, `ThreatDetail.tsx`, on `SecurityScansPage.tsx` | the same Breeze findings again | quarantine, remove, restore | filter, search, page, open threat |
| `/security/edr#sentinelone` | `S1ThreatList.tsx`, on `EdrPage.tsx` | SentinelOne threats | kill, quarantine, roll back, create incident | none |
| `/security/edr#huntress` | `HuntressIncidentList.tsx` | Huntress incidents | create incident | none |
| `/security/edr#other-edr` | `OtherEdrDetectionList.tsx` | Bitdefender GravityZone and Emsisoft detections, plus a status strip per provider | create incident | none |
| `/incidents`, called Security Response | `components/incidents/IncidentsPage.tsx` | tracked incidents mixed with open SentinelOne, Huntress and framework findings; **no Breeze findings** | none on a finding, only a link to the vendor or to the EDR page | kind, page |
| Device record, Security tab | `components/devices/DeviceSecurityTab.tsx`, `DeviceEdrPanel.tsx`, `DeviceEdrGenericSection.tsx` | all of these for one device, in separate lists | mixed | none |

More facts that matter here:

- The Threats page is not in the navigation. Only the palette and links reach it (`lib/palettePages.ts:74`,
  `lib/__tests__/baselines/no-orphan-pages.txt:56`).
- The EDR entry, the device EDR panel and the EDR cards on `/security` show only with `PUBLIC_ENABLE_EDR_INTEGRATIONS`, which is
  off by default (`lib/featureFlags.ts`). The EDR page has no such check of its own, and the findings on Security Response
  do not depend on it.
- None of the lists on the Threats, IOC Scans and EDR pages has an Organization column.
- The dashboard's threat count covers Breeze findings only (`routes/security/dashboard.ts`), and links to the Threats page.

### 2.2 Data and routes

| Source | Table | List read | Actions in Breeze |
|---|---|---|---|
| Breeze scans | `security_threats` | `GET /security/threats` | `POST /security/threats/:id/{quarantine,remove,restore}` |
| SentinelOne | `s1_threats` | `GET /s1/threats` | `POST /s1/threat-action`: kill, quarantine, rollback; one organization per call |
| Huntress | `huntress_incidents` | `GET /huntress/incidents` | none |
| Bitdefender GravityZone, Emsisoft ("the framework") | `edr_detections` | `GET /edr/detections` | `POST /edr/actions` knows detection actions, but no adapter declares one today |

- **Microsoft Defender detections are not stored.** The only code that inserts into `security_threats` is the handler of scan results
  (`routes/agents/helpers.ts`), with provider `breeze`. The agent reports a Defender status, not its detections. So
  there is nothing from Defender to list today. This spec leaves a place for it and does not build it.
- Two scans that find the same file write two rows. Nothing matches a new row to an earlier one.
- A Breeze action is queued. The row changes when the agent reports back; a failed action leaves the status and notes the
  failure on the row.
- **A combined read already exists.** `GET /incidents/feed` joins incidents, Huntress, SentinelOne and framework
  rows with one `UNION ALL`, sorts, counts and pages in SQL, with a stable tie-break (`routes/incidents.helpers.ts`). The
  design below copies this pattern.
- **A SentinelOne status word is read wrongly.** `normalizeThreatStatus` (`jobs/s1Sync.ts:118`) returns `resolved` for any word that
  contains "mitigated", so `not_mitigated` becomes resolved. That SentinelOne sends this word for an open threat is
  **assumed** from its public API. If so, open threats are missing from every "open" view. In the same way every word with
  "quarantine" in it becomes quarantined, also `quarantine_pending`. Part 1 fixes both.

### 2.3 How a finding becomes an incident

`usePromotion.tsx` and `lib/incidents.ts` send `POST /incidents` with a source type (`huntress_incident`, `s1_threat`,
`edr_detection`) and a source reference. `incidents` has a unique key on organization, source type and reference, so a finding has at
most one incident. The source type is plain text without a check constraint, so another type needs no migration. A
Breeze finding cannot become an incident today. A finding with an incident disappears from the feed, but not from its own list.

## 3. Ways to do it

**A. Merge in the browser.** The Threats page calls the four reads and mixes the answers.
Cost: small, web only. Breaks: pages, order and totals. Each source pages by itself, so "page 2, worst first" and "37 open"
cannot be right without loading everything. One failed source leaves a list that looks complete.

**B. One combined read over the four tables (recommended).** A new route joins them in SQL, as the incident feed does.
Cost: one route and service, one web list. Breaks: nothing; the four reads stay. Weak spot: a sort across four tables cannot
use one index, so very deep pages are slower. Open findings are a small part of the rows, and that is the default view.

**C. One findings table.** Every sync and the scan handler also write to a new table.
Cost: a table with its policies and registrations, four writers, a backfill, a repair job. It gives the fastest sort and a home for merging
duplicates. Breaks: there are two copies of each status, and they can differ.

**Recommendation: B.** It answers the question with true totals and no second copy. The row shape in §4.1 is what a table would
hold, so C stays possible behind the same route.

## 4. Design

### 4.1 The combined read

`GET /security/findings`. The name `/security/threats` is taken and keeps its answer.

| Part | Decision |
|---|---|
| Filters | `state`, `severity`, `source` (several values each), `orgId`, `siteId`, `deviceId`, `category`, `from`, `to`, `search`, `hasIncident` |
| Search | title, file path, process, device name |
| Sort | `severity` (default: worst first, then newest) or `detectedAt`; both directions. Last keys are always `kind`, `id`, so the order is complete |
| Page | `page` and `limit` (25, 50, 100). Each source selects its first `page × limit` rows, then the union is sorted and cut |
| Total | counted over the same conditions, plus counts per state and per severity for the list's quick filters |
| Coverage | `sources[]`: each source, whether it is connected, its last sync, and whether the answer is partial. Null where the caller may not read it |

- **Kind and source.** `kind` is where the row lives (`breeze`, `s1`, `huntress`, `edr`). `source` is the name a person knows (Breeze, SentinelOne,
  Huntress, Bitdefender GravityZone, Emsisoft). A row's key is `<kind>:<id>` with Breeze's own row id.
- **Row:** key, source, title, category, severity, state, the vendor's own status word, organization, device or null, file path,
  process, found at, closed at, incident or null, vendor link or null, `disconnected`, and `actions[]`.
- **Actions come from the server.** Each entry has a name, and a reason when it cannot run now. The web never works out by
  itself what a provider can do. The action routes still decide when the action is sent.
- **Which rows.** Each source keeps the row conditions of its own list read: devices no longer in service, detections detached from
  their device, sites and organizations. The conditions are shared with that read, not written a second time.
- **Disconnected sources.** Nothing updates their rows any more, so they would stay open for ever. They are left out of the list and all counts unless
  `disconnected=true` is asked for; `sources[]` says how many there are.
- **Dates.** A finding without a found date uses the date Breeze first stored it, as the feed does.
- **No device.** Vendor rows can lack a linked device. They read "No linked device" where today's list shows them.
- **Paging and new data.** If a sync lands between two pages, a row can move from one to the other. Other lists behave the same.
- **One finding:** `GET /security/findings/:kind/:id` returns the row plus description, recommendation, MITRE techniques and last failed action.

**Table or migration.** No new table and no new column. One small data migration corrects stored SentinelOne rows (part 1). Part 2 checks
the query plans on a seeded database. Only if a source cannot find its open rows by an index does it add that index, in its own migration.

### 4.2 States

Four states, one mapping in `packages/shared`, used by the SQL and the web. The vendor's own word is shown under the state when it differs.

| State | Breeze | SentinelOne | Huntress | Framework |
|---|---|---|---|---|
| **Open** | detected, failed | active | open, and any word Breeze does not know | open, unknown |
| **In progress** | (none) | in_progress | in_progress | in_progress |
| **Contained** | quarantined | quarantined | (none) | mitigated |
| **Closed** | removed; allowed, shown as "Restored" | resolved | resolved, closed, dismissed | resolved, false_positive, dismissed |

- The page opens on **Open and In progress**: what each provider's own count calls open today, for a connected source.
- Contained is one click away. It is not "open": the threat was dealt with, and restore or removal is a choice, not an alarm. So a
  SentinelOne quarantine that is still pending counts as In progress, and one that failed as Open (part 1).
- An unknown word is Open: a new vendor word must not hide a finding.
- Severity is critical, high, medium, low, info or unknown. Unknown sorts with medium, as in the feed, and reads "Unknown".
- A finding with an incident stays in the list while it is open. The Incident column links to it.

### 4.3 Actions

| Action | Breeze | SentinelOne | Huntress | Framework | Needs |
|---|---|---|---|---|---|
| Quarantine | Open | Open, connected | no | no | `devices:execute` |
| Remove | Open | no | no | no | `devices:execute` |
| Restore | Contained | no | no | no | `devices:execute` |
| Kill, Roll back | no | Open, connected | no | no | `devices:execute` |
| Create incident | yes, new | yes | yes | yes | `alerts:write` |
| Open in vendor | no | no, no link is stored | when it has a link | when it has a link | none beyond the list |

- **The provider cannot do it at all:** the action is left out of the row's menu. The drawer says once: "Breeze cannot act on Huntress
  findings. Work on it in Huntress." with the link when there is one. A menu full of grey entries would teach nothing.
- **The provider can, but not for this row now:** the action is there, disabled, with the server's reason ("SentinelOne is disconnected",
  "Already quarantined", "This device needs a newer agent to restore").
- **The framework:** its actions appear by themselves when an adapter declares one, because the server fills `actions[]`.
- **Several rows:** the bar shows an action when at least one ticked row can take it, with the count ("Quarantine 3 of 5"). It acts on ticked rows
  only, never on "all matching". Breeze rows go one by one, SentinelOne rows in one request per organization with all its ids (today's
  helper sends one). One message sums up what was sent, what was refused and why: a refused organization counts all its rows as refused, and an
  id the route returns as not matched counts as not sent, also when the answer is a success. Two threats of one device go in the same request.
- After sending, the row says "Quarantine sent" until the state changes, as today.
- **Confirm:** the existing `ThreatActionDialog.tsx` and `runAction`. Routes, permissions and the second-factor step stay as they are.

### 4.4 Page by page

**Threats, `/security/threats` (new address, page type List).** In the navigation it is the first entry under Security, Respond.

- Built on `ObjectList` with `FilterBar`, `RowActions`, `BulkBar`, `DeviceCell`, `ListPager` and the shared states. No hand-written table.
- Columns: Threat (name, path below), Severity, State, Source, Device, Organization (only when all organizations are shown), Incident, Found.
  Optional: Category, Process, Site, Closed.
- Quick filters: Open (on at first), Contained, Critical, No incident. State lives in the hash: `#filters=&q=&sort=&page=&size=&open=<key>`.
- The four number cards of the old page go; the quick filters carry the counts.
- **Empty list.** It says what was looked at: "No open threats. Sources: Breeze scans, SentinelOne." If a source is partial or disconnected, it says so
  and does not claim that all is well. With no source connected it links to Integrations.
  If the viewer may not see whether a source is connected, or that read failed, the text says so; it never reads as "no threats".
- One line above the list names a stale source, and a disconnected one with its rows: "SentinelOne is disconnected. 12 older findings are not shown. Show them."
- **A click on the name opens a drawer** (`shared/Drawer.tsx`), so the list stays. For a Breeze finding it holds today's detail:
  rule, timeline, other threats of the device. For the others: description, recommendation, path, process, MITRE, status word, vendor link.

**IOC Scans, `/security/scans`.** Keeps Scans and Sweeps. The Threats tab goes. A finished scan with hits links to Threats, filtered to its device.

**EDR, `/security/edr`.** Goes. Its lists are in Threats. Its provider strip (endpoints, unhealthy, last sync, unmapped tenants) and
coverage note move to `EdrSummaryPanel.tsx` on `/security`, beside the SentinelOne and Huntress cards that are there already. Like those cards they
show only with the EDR flag on; without it, the lines above the Threats list still say which source is stale or disconnected.

**Security Response, `/incidents`.** Tracked incidents only: work somebody took on. The page asks the feed for `kind=tracked`, drops the kind filter,
and gets one link, "Open threats", to the list. The feed route itself does not change.

**Device record, Security tab.** One threat list replaces the three: the same `ObjectList`, fixed to the device (`presetChip`), with a hash prefix.
Isolate, release, scan, endpoint cards and action history stay. The list shows whatever the two flags say, as on the Threats page; the EDR panel
stays behind `PUBLIC_ENABLE_EDR_INTEGRATIONS` and the scan buttons and scan history behind `PUBLIC_ENABLE_ENDPOINT_AV_FEATURES`.

**Dashboard.** The threat number counts Open and In progress over all sources, with the function the list uses, and links to the default view.
The security score is not changed.

**Stay their own pages:** Security Response (a case with owner, notes and timeline), IOC Scans (starting scans), Detection Rules, and
Vulnerabilities (missing updates and CVEs: a weakness, not something found running).

### 4.5 Old addresses

| Old | New |
|---|---|
| `/security/vulnerabilities` with any filter hash | `/security/threats`, same hash. The page also reads the older `status`, `severity`, `category` and `search` keys |
| `/security/edr` | `/security/threats` |
| `/security/edr#sentinelone`, `#huntress`, `#other-edr` | `/security/threats` with that source as the filter |
| `/security/scans#threats…` | `/security/threats`, with `threats.filters`, `threats.q` and the threat id carried over |
| `/incidents#kind=finding` | `/security/threats` |

- The first three rows are plain redirects like `pages/security/incidents.astro`. Browsers keep the hash across a redirect, and so does Astro's
  router. The page reads the old hash forms in one file, `oldThreatLinks.ts`, and rewrites them.
- A server never sees a hash, so the last two are done by the page that loads, with `location.replace`, so that Back works.
- An old link that filters but names no status opens with **all** states, because that is what it showed. An address without a filter opens the default view.
- The page number and the `from` part of an old threat link are dropped: the drawer closes onto the list itself.
- In an old filter, status `active` becomes Open, `quarantined` Contained, `removed` and `restored` Closed.

### 4.6 Permissions, older agents, other readers

- **Permissions:** existing ones only. The list and one finding need `devices:read`, like the four reads. The incident link needs `alerts:read`; without it
  the column says "Has an incident". An action the viewer may not take is not shown.
- **Older agents:** nothing changes in the agent. An old agent's scan results are listed like new ones. Restore already has a
  minimum agent version; an older agent gets the disabled action and that reason.
- **Older API behind a newer web:** the two ship together, so there is no fallback.
- **Other readers** of the four tables (reports, portal, AI tools, score) are untouched, apart from the corrected SentinelOne status (part 1).
  An AI tool over the combined read is a later wish.

## 5. What goes away

| Gone | Instead |
|---|---|
| Page `/security/edr`: `EdrPage.tsx`, `S1ThreatList.tsx`, `HuntressIncidentList.tsx`, `OtherEdrDetectionList.tsx`, `EdrListEmpty.tsx` | redirect to `/security/threats` |
| Page `/security/vulnerabilities`: `VulnerabilitiesPage.tsx` | redirect to `/security/threats` |
| Tab `/security/scans#threats`: `ThreatList.tsx`, `ThreatsPager.tsx`, `ThreatFilterBar.tsx`, `useThreatFilter.ts`, `useThreatsTabLinks.ts`, `threatsHash.ts`, `threatFilterCatalog.ts`, `threatFilterQuery.ts` | replaced on page load |
| Finding rows and kind filter on `/incidents` | link to Threats |
| Navigation entry EDR | navigation entry Threats |

**No table goes away**, and no API route: each table is the copy its own sync writes, and outside callers may use the routes.

## 6. Parts

The limit of 800 lines counts added and edited lines with tests and the eight languages. Files deleted whole are named and not
counted. Each part gets its own translation file where it needs new text, because `locales/*/*.json` is picked up by name; so no two
parts edit `security.json` at once. Paths starting `threats/` mean `components/security/threats/`.

| Part | Needs | Files it owns | Lines |
|---|---|---|---|
| **1. States** | – | `packages/shared/src/types/securityFindings.ts` and its export; `jobs/s1Sync.ts`; one data migration | 300 |
| **2. Combined read** | 1 | `routes/security/findings.ts`, `routes/security/index.ts`, `services/securityFindings/*`, `services/mcpCoverage.ts` | 800 |
| **3. Incident from a Breeze finding** | – | `routes/incidents.ts`, `routes/incidents.validation.ts`, web `lib/incidents.ts`, `usePromotion.tsx`, `ThreatDetail.tsx`, `locales/*/threatIncident.json` | 350 |
| **4. List groundwork** | 1 | `threats/findingsSource.ts`, `findingFilters.ts`, `findingLabels.ts`, `oldThreatLinks.ts` | 450 |
| **5. The list** | 2, 4 | `threats/ThreatsPage.tsx`, `findingColumns.tsx`, `breezeActions.tsx`, first small versions of `providerActions.tsx` and `FindingDrawer.tsx`, `pages/security/vulnerabilities.astro`, `routes/security/dashboard.ts`, `dashboard/dashboardLinks.ts` and its parity test, `locales/*/threats.json` | 800 |
| **6. Provider actions** | 3, 5 | `threats/providerActions.tsx`, `s1ThreatRequest.ts`, `ThreatActionDialog.tsx`, `locales/*/threatActions.json` | 500 |
| **7. Drawer** | 3, 5 | `threats/FindingDrawer.tsx`, `ThreatDetail.tsx`, `ThreatRulePanel.tsx`, `locales/*/threatDrawer.json` | 450 |
| **8. Provider strip on the overview** | – | `EdrSummaryPanel.tsx`, new `EdrProviderStrip.tsx`, `locales/*/edrOverview.json` | 400 |
| **9a. Address and navigation** | 5, 6, 7 | `pages/security/{threats,vulnerabilities}.astro`, `Sidebar.tsx`, `lib/palettePages.ts`, `no-orphan-pages.txt`, `dashboardLinks.ts`, `docsMapping.ts`, `locales/*/{common,pages}.json`, `components/security/index.ts`; deletes the old Threats page | 350 |
| **9b. EDR page** | 8, 9a, Q3 | `pages/security/edr.astro`, `EdrSummaryPanel.tsx` (links), `Sidebar.tsx`, `lib/paletteIndex.ts`, `docsMapping.ts`, `featureMaturity.contract.test.ts`, `components/security/index.ts`; deletes the EDR page's files | 250 |
| **10. IOC Scans** | 9b | `SecurityScansPage.tsx`, `FleetScans.tsx`, `scansHash.ts`, `ThreatDetail.tsx`, `components/security/index.ts`; deletes the tab's files | 350 |
| **11. Security Response** | 9a | `components/incidents/IncidentsPage.tsx`, `locales/*/incidentsPage.json` | 300 |
| **12. Device record** | 6, 7 | `DeviceSecurityTab.tsx`, `DeviceEdrPanel.tsx`, `DeviceEdrGenericSection.tsx`, `threats/DeviceThreats.tsx`, `locales/*/devices.json` | 600 |
| **13. Documentation** | all | `apps/docs` pages for security, EDR, incidents, environment; glossary and paths in `docs/agents/ui-coherence.md`; unused keys in `security.json` | 350 |

**At the same time:** 1, 3 and 8; then 2 and 4; then 5; then 6 and 7; then 9a and 12; then 9b and 11; then 10; then 13. If Q3 is still open,
part 10 follows 9a and part 9b waits. A file named in two parts
(`ThreatDetail.tsx`, `index.ts`, `Sidebar.tsx`, `dashboardLinks.ts`, `EdrSummaryPanel.tsx`, `providerActions.tsx`, `FindingDrawer.tsx`, `vulnerabilities.astro`) is never in two parts that run together.

**Between the parts nothing is lost.** Part 5 puts the new list at the old address, where the page is already known. The EDR page stays until part 9b, when all
its actions, details and provider numbers have a new home. Until part 7, "open" on a Breeze row still leads to today's detail.

**A part that deletes or adds a file also edits the guards that name it.** For 9b: `no-silent-mutations.test.ts`, `no-handwritten-list-search.txt`,
`no-bare-hash-anchor.test.ts`, `usePageHistory.test.tsx`. For 10: `no-silent-mutations.test.ts`, `no-new-handwritten-selection.txt`. Shared suites such as
`security403Sweep.test.tsx` and `pagedLists.test.tsx` lose the old lists and gain the new one in 5, 9a, 9b and 10. New files that send actions (parts 5 and 6)
join the list in `no-silent-mutations.test.ts`; when 6 and 7 or 9b and 11 run together, only 6 and 9b touch these guards.

**Part 1, stored rows.** The sync asks SentinelOne only for changed threats, so old rows would keep the wrong state. The word it sent is
kept in `details.mitigationStatus` of `s1_threats`, so the migration works out the state again for the words part 1 changes, and clears the closed date where the
row is open again. It must elect system scope first, as the migrations README says. Before that, somebody confirms the word with a real or recorded
SentinelOne answer (§9). The correction can make open counts rise. The sync also
publishes `s1.threat_detected` for each new active threat, and an automation can start from that, so new not mitigated threats will now start one. That is
right, and the release note says both. The migration itself publishes nothing.

## 7. Tests and browser walks

Every web part: its unit tests, the five states (loading, empty, no match, no access, failed), and the guards for tables, overlays, orphans and languages.

| Part | Tests | Browser walk |
|---|---|---|
| 1 | every status word of each source maps to one state; `not_mitigated` is active, `mitigated` stays resolved, quarantine pending and failed as in §4.2; a new `not_mitigated` threat publishes its event once; migration run twice changes nothing more and publishes nothing | EDR page, SentinelOne: a not mitigated threat shows as active |
| 2 | integration, seeded with all four sources: order over three pages has no gap or repeat with equal dates; total equals the rows; each filter; who sees which rows; a finding without device or date; the same rows as each source's own list; a disconnected source; sources the caller may not read; actions per source and state; plans of the open view | none: no page yet. Call the route and compare with the four old lists |
| 3 | source type accepted; reference checked; second try answers "already has an incident" | open a Breeze threat, create an incident, follow the link both ways |
| 4 | filter to request and back; each old link in §4.5, with and without a status | none: nothing mounted. Old Threats page unchanged |
| 5 | columns with one and with all organizations; empty text with a source that is disconnected, not readable for the viewer, or failed; a viewer without each of the three permissions of §4.6 and §4.3; dashboard number equals the list total | Threats from the dashboard: same number; sort, page 2, reload, Back; quarantine one Breeze row |
| 6 | "3 of 5" counting; SentinelOne grouped per organization; a refused group, an id not matched, two threats of one device; one failed call does not hide the others | tick five rows of three sources, quarantine, read the message |
| 7 | drawer for each kind; a link with `open=`; a finding that is gone | open a Breeze and a Huntress row, reload with the drawer open, close, list unchanged |
| 8 | strip with healthy, stale, failed and unmapped; partial note | `/security`: compare with the EDR page's strip |
| 9a | redirect; navigation entry; palette finds "threats" | old Threats address by hand and from a bookmark, with and without a filter |
| 9b | redirect with each tab hash; palette finds "edr", "sentinelone", "huntress" | each old EDR address; links on `/security` |
| 10 | tab strip without Threats; old tab links | old link to one threat opens its drawer; Back does not loop |
| 11 | page asks for tracked only; `#kind=finding` leaves | Security Response shows incidents only; "Open threats" leads to the list |
| 12 | only this device's rows; all four flag combinations; isolate still there | a device with two sources: one list, act on one row |
| 13 | docs build, link check; no link in the web to an old address | follow the changed links |

## 8. Not in this spec

- Reading Microsoft Defender detections from the agent. It needs an agent change and a rule for repeats. It would then be one more source here.
- Merging the same file found by several scans or by two products.
- Assigning a finding to a person, or notes on it. That is what an incident is for.
- New actions for Huntress, Bitdefender or Emsisoft, and changes to alerts sent for findings.

## 9. Assumed, to be checked while building

- The words SentinelOne sends for not mitigated, pending and failed (part 1).
- The open view is fast enough without a new index (part 2).
- Huntress answers hold a link; the feed already looks for one (part 2). **Verified:** framework rows keep one under `incidentLink` or `detailsPageLink`, except
  GravityZone quarantine items; SentinelOne rows hold none, so they say "Work on it in SentinelOne" without a link. Links must be `https`, as in the feed.
- Line counts in §6 are estimates from the size of today's files.

## 10. Owner questions

| # | Question | Recommendation | If nobody answers |
|---|---|---|---|
| **Q1** | Does "open" include contained (quarantined) findings? | No. One click shows them | No |
| **Q2** | May the page move to `/security/threats`, with the old address as a redirect? | Yes. `/security/vulnerabilities` is easily mixed up with the Vulnerabilities page | Yes |
| **Q3** | May the EDR page go entirely, with its provider numbers on the Security overview? | Yes. Keeping it keeps the question "which page?" | The EDR page stays as it is; every other part goes ahead |
| **Q4** | With the EDR flag off, does the list still show provider findings that are stored? | Yes. They exist only where somebody connected a provider, and Security Response shows them today | Yes |
| **Q5** | May the dashboard's threat number count all sources? It can rise on the day of the update | Yes, with a release note. The score stays as it is | Yes |
| **Q6** | Should Defender's own detections be the next source, with a spec of their own? | Yes, after part 10 | Not started |
