---
title: Open threats in one place
status: Draft, waiting for the owner questions in §10
date: 2026-12-28
issues: "#14971 (this spec)"
---

# Open threats in one place

**Evidence.** Facts come from reading `origin/main` at `95106b2c70`. They are **verified** (the author read the code)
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
| `/incidents`, called Security Response | `components/incidents/IncidentsPage.tsx` | tracked incidents mixed with the SentinelOne, Huntress and framework findings, open or closed, that have no incident; **no Breeze findings** | none on a finding, only a link to the vendor or to the EDR page | kind, page |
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
  there is nothing from Defender to list today.
- Two scans that find the same file write two rows. Nothing matches a new row to an earlier one.
- A Breeze action is queued. The row changes when the agent reports back; a failed action leaves the status and notes the
  failure on the row.
- **A combined read already exists.** `GET /incidents/feed` joins incidents, Huntress, SentinelOne and framework
  rows with one `UNION ALL`, sorts, counts and pages in SQL, with a stable tie-break (`routes/incidents.helpers.ts`). The
  design below copies this pattern.
- **SentinelOne states** are being corrected in a pull request of their own (nested fields, the state of a threat, a start time for the threat
  sync). This design builds on its result and changes nothing in that sync; §6 says what must be true afterwards.

### 2.3 How a finding becomes an incident

`usePromotion.tsx` and `lib/incidents.ts` send `POST /incidents` with a source type (`huntress_incident`, `s1_threat`,
`edr_detection`) and a source reference (§4.5 has the mapping). `incidents` has a unique key on organization, source type and reference, so a finding has at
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
| Filters | `state`, `status`, `severity`, `source` (several values each), `orgId`, `siteId`, `deviceId`, `category`, `from`, `to`, `search`, `hasIncident`, `disconnected` |
| Search | title, file path, process, device name |
| Sort | `severity` (default: worst first, then newest) or `detectedAt`; both directions. Last keys are always `kind`, `id`, so the order is complete |
| Page | `page` and `limit`: the sizes of the shared list, 10, 25, 50, 100, 200 |
| Total | a plain count per source under the same conditions, added up; the same per state and per severity for the quick filters |
| Coverage | `sources[]`: each source, connected or not, how many findings a disconnected one holds, last sync, partial or not. A part the caller may not read is null |

- **Kind and source.** `kind` is where the row lives (`breeze`, `s1`, `huntress`, `edr`). `source` is the name a person knows (Breeze, SentinelOne,
  Huntress, Bitdefender GravityZone, Emsisoft). A row's key is `<kind>:<id>` with Breeze's own row id.
- **Row:** key, source, title, category, severity, state, the vendor's own status word, organization, device or null, file path,
  process, found at, closed at, incident or null, vendor link or null, `disconnected`, and `actions[]`.
- **Actions come from the server.** Each entry has a name, and a reason when it cannot run now. The web never works out by
  itself what a provider can do. The action routes still decide when the action is sent.
- **Exact status.** `status` takes the source's own word for the few cases where a state is too wide: `removed` and `restored` are both Closed.
- **Dates.** A finding without a found date uses the date Breeze first stored it, as the feed does.
- **Paging and new data.** If a sync lands between two pages, a row can move from one to the other. Other lists behave the same.
- **One finding:** `GET /security/findings/:kind/:id` returns the row plus description, recommendation, MITRE techniques and last failed action.

**The query, simplest first.**

1. Find the active connections (§4.3).
2. One narrow `UNION ALL`: only the key, severity rank and found date of each source, all conditions inside each branch; sort, then `LIMIT` and `OFFSET`.
3. Plain counts per source with the same conditions.
4. Read titles, devices, incidents and the rest for the rows of this page only, by id, and put them back in the order of step 2.

The worker of part 2a measures it on 100,000 findings: the open view, `severity` and `detectedAt` in both directions, a deep page, and a search. The plans go into the
pull request. Only if one is too slow does the query get cleverer, for example by cutting each branch to its first `page × limit` rows.

**Table or migration.** No new table, no new column, no data migration. Only if a measured plan shows that a source cannot find its open rows by an
index does part 2a add that index, in its own migration.

### 4.2 What a caller sees

One rule for all sources. It is written once, in `services/securityFindings/`, and used by rows, one finding, totals and counts, `sources[]`, the dashboard
number and "create incident". What it does not let through answers "not found".

| | Breeze | SentinelOne | Huntress | Framework |
|---|---|---|---|---|
| **Organization** | the finding's own `org_id` must be one the caller can reach, and the chosen one if one is chosen | same | same | same |
| **Site limit** | the linked device is in an allowed site | same | same | same; for a detached finding its last known site is allowed |
| **No device** | cannot occur | shown without a site limit, not shown with one | same | same |
| **Device moved to another organization** | the finding goes with the device | same | same | the finding stays, without its device, and keeps its last site |
| **Linked device not in the finding's organization** | counts as no device | same | same | same |
| **Device out of service** | left out | same | same | same |
| **Device deleted** | the finding is deleted with it | same | same | the finding stays, without its device, and keeps its last site |
| **Vendor customer mapped to another organization** | cannot occur | the `org_id` the sync wrote counts | same | the old copy (`detached_at`) is left out |
| **System caller** | must name one organization or one partner; otherwise 400 | same | same | same |

A caller limited to named devices sees only findings linked to one of them. With a site limit, the list says that findings without a device are not shown.

### 4.3 Disconnected sources

Nothing updates the rows of a disconnected source, so they would stay open for ever. They are left out **before** sorting, paging and counting, unless
`disconnected=true` is asked for.

- The connection tables belong to the partner, so a caller with an organization token cannot read them. The read therefore asks in two steps. First it
  collects the distinct connection ids of the findings this caller sees under §4.2 (`integration_id`; `connection_id` for the framework). Then
  the server looks up which of **those ids** are active.
- The second step is the existing `activeIntegrationIdsByVendor` (`services/securityIntegrationDisconnect.ts`), which answers only for ids taken from rows the caller could
  read, and only with yes or no. Part 2a adds the framework's connections to it. No id from the request goes in.
- The active ids are a condition inside each branch of the union and of the counts. If the lookup fails, the read fails; it never counts as "active" or "none".
- An organization caller learns connected or not, and the number of older findings. Names, errors and sync times of a connection stay with those who may read it.

### 4.4 States

Four states, one mapping in `packages/shared`, used by the SQL and the web. The vendor's own word is shown under the state when it differs.

| State | Breeze | SentinelOne | Huntress | Framework |
|---|---|---|---|---|
| **Open** | detected, failed | active | open, and any word Breeze does not know | open, unknown |
| **In progress** | (none) | in_progress | in_progress | in_progress |
| **Contained** | quarantined | quarantined | (none) | mitigated |
| **Closed** | removed; allowed, shown as "Restored" | resolved | resolved, closed, dismissed | resolved, false_positive, dismissed |

- The page opens on **Open and In progress**: what each provider's own count calls open today, for a connected source.
- Contained is one click away. It is not "open": the threat was dealt with, and restore or removal is a choice, not an alarm.
- An unknown word is Open: a new vendor word must not hide a finding.
- Severity is critical, high, medium, low, info or unknown. Unknown sorts with medium, as in the feed, and reads "Unknown".
- A finding with an incident stays in the list while it is open. The Incident column links to it.

### 4.5 Actions and incidents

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
- **With the EDR flag off** the rows of all sources but Breeze are read-only: no provider action and no "Create incident". The vendor link and the link to an
  incident that exists stay (Q5). The switch is a setting of the web, so the web applies it.
- **Several rows:** the bar shows an action when at least one ticked row can take it, with the count ("Quarantine 3 of 5"). It acts on ticked rows
  only; they stay ticked over pages. There is no "select all matching" at first. The shared list offers it whenever rows can be ticked, so part 4 gives it a switch.
- **Sending:** Breeze rows go one by one. SentinelOne rows go per organization in groups of at most 200 ids, the most its route takes, one group after the other.
  All groups end in **one** result for the person: sent, refused and why, not sent. A refused group counts all its rows as refused, and an
  id the route returns as not matched counts as not sent, also when the answer is a success. Two threats of one device go in the same group.
- After sending, the row says "Quarantine sent" until the state changes, as today.
- **Confirm:** the existing `ThreatActionDialog.tsx` and `runAction`. Routes, permissions and the second-factor step stay as they are.

**Which id makes an incident.** `incidents.source_ref` holds the id below. Finding the incident of a row, and the finding of an incident, use this table and nothing else;
with another id, incidents that exist would not be found.

| Kind | `source_type` | `source_ref` |
|---|---|---|
| `breeze` | `security_threat` (new) | our own id, `security_threats.id` |
| `s1` | `s1_threat` | the vendor's id, `s1_threats.s1_threat_id` |
| `huntress` | `huntress_incident` | the vendor's id, `huntress_incidents.huntress_incident_id` |
| `edr` | `edr_detection` | our own id, `edr_detections.id` |

- The match is always on organization, type and reference together. Our own ids are compared in lower case.
- "Create incident" looks the finding up by this table under the rule of §4.2 before it writes. A finding that has an incident answers 409, as now.
- The incident record gets a link back. `GET /incidents/:id` answers `finding` (key and title), or null when the caller may not see it or it is gone. Then the page
  names the source without a link.

### 4.6 Page by page

**Threats, `/security/threats` (new address, page type List).** In the navigation it is the first entry under Security, Respond.

- Built on `ObjectList` with `FilterBar`, `RowActions`, `BulkBar`, `DeviceCell`, `ListPager` and the shared states. No hand-written table.
- Columns: Threat (name, path below), Severity, State, Source, Device, Organization (only when all organizations are shown), Incident, Found.
  Optional: Category, Process, Site, Closed.
- Quick filters: Open (on at first), Contained, Critical, No incident. State lives in the hash, with the list's prefix:
  `#findings.filters=&findings.q=&findings.sort=&findings.page=&findings.size=&open=<key>`. The prefix tells a new address from an old one, which has `filters` and `q` without it.
- An address without a list filter opens the default view. "All states" is a filter of its own in the address, so a link to it stays what it is.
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

**Dashboard.** The answer gets a new field `openFindings`: Open and In progress over all sources, counted in SQL with the function the list uses. It links to the default view.
The dashboard no longer loads threat rows. The score's threat part stays what it is: Breeze's active threats under the score's own conditions, now as a count, with the same penalty and cap.

**Stay their own pages:** Security Response (a case with owner, notes and timeline), IOC Scans (starting scans), Detection Rules, and
Vulnerabilities (missing updates and CVEs: a weakness, not something found running).

### 4.7 Old addresses

An old link shows what it showed. The page reads all old forms in one file, `oldThreatLinks.ts`, and rewrites them to its own.

| Old | Opens `/security/threats` with |
|---|---|
| `/security/vulnerabilities`, no filter | the default view |
| `/security/vulnerabilities#filters=…`, `#q=…`, or the older `status`, `severity`, `category`, `search` | source Breeze, that filter, all states if it names none, newest first |
| `/security/scans#threats…` | the same, from `threats.filters` and `threats.q`; `page` with size 100, the size of that tab |
| `…&threat=<id>` | the drawer of `breeze:<id>` open |
| `…&threat=<id>&from=<filter>` | the drawer open, over the list that `from` describes |
| `/security/edr` | all sources except Breeze, default view |
| `/security/edr#sentinelone`, `#huntress` | that source, all states, newest first |
| `/security/edr#other-edr` | Bitdefender GravityZone and Emsisoft, open, newest first |
| `/incidents#kind=finding[&page=n]` | all sources except Breeze, all states, no incident, disconnected ones too; worst first, `page` with size 25 |

- **Exact states.** In an old filter `active` becomes Open and `quarantined` Contained: with source Breeze that is the same set. `removed` and `restored` become the exact `status`,
  not Closed, which would mix them.
- **Filters only Breeze has.** The categories (trojan, ransomware, malware, spyware, pup) are Breeze's own words, so an old category always comes with source Breeze. In the new filter
  they are offered only for that source.
- `/incidents#kind=finding` shows closed findings too, so it does not become the open view. `/incidents#kind=tracked` and no kind stay on the page.
- An old value nobody can read keeps the list on hold and names itself, as the shared filter bar does today. It never shows everything.
- `/security/vulnerabilities` becomes a plain redirect like `pages/security/incidents.astro`. Browsers keep the hash across a redirect, and so does Astro's router.
- The other three need the browser, because a server never sees a hash. `/security/edr` becomes a page that only moves on, like `components/automations/AutomationsRedirect.tsx`;
  `/security/scans#threats` and `/incidents#kind=finding` are moved by the page that loads. All use `location.replace`, so that Back works.

### 4.8 Permissions, older agents, other readers

- **Permissions:** existing ones only. The list and one finding need `devices:read`, like the four reads. The incident link needs `alerts:read`; without it
  the column says "Has an incident". An action the viewer may not take is not shown.
- **Older agents:** nothing changes in the agent. An old agent's scan results are listed like new ones. Restore already has a
  minimum agent version; an older agent gets the disabled action and that reason.
- **During an upgrade** old and new servers run side by side. So the API parts are in a release **before** the web parts, and:
  - Old web, new API: every route and field of today stays, also the dashboard's `activeThreats`.
  - New web, old API: the list read answers 404. The page says "This server does not have the combined threat list yet. Try again after the update." with Retry. It never shows an
    empty list or "no threats". The dashboard without `openFindings` shows the old number and links to source Breeze, so number and link agree.
  - "Create incident" on a Breeze row is offered only when the row's `actions[]` has it, so an old API is never asked for it. If one server refuses a request that the
    next one takes, the person sees an error with Retry.
- **Other readers** of the four tables (reports, portal, AI tools) are untouched, and the score keeps its value.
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
| **1. States and row shape** | – | `packages/shared/src/types/securityFindings.ts` and its export | 200 |
| **2a. Rule, query, counts** (API) | 1 | `routes/security/{findings,index}.ts`, `services/securityFindings/{rule,query,actions}.ts`, `services/mcpCoverage.ts`; the source rules it builds on: `services/edrProviders/readScope.ts`, `routes/security/helpers.ts`, `services/securityIntegrationDisconnect.ts`, `routes/incidents.helpers.ts` | 800 |
| **2b. One finding, coverage, dashboard** (API) | 2a | `services/securityFindings/{detail,coverage}.ts`, `routes/security/{findings,dashboard,scoreAnswers,helpers}.ts` | 500 |
| **3a. Incident from a finding** (API) | 2b | `routes/incidents.ts`, `routes/incidents.validation.ts`, `services/securityFindings/incidentLink.ts` | 350 |
| **3b. Incident from a finding** (web) | 3a, 4 | `lib/incidents.ts`, `usePromotion.tsx`, `ThreatDetail.tsx`, `components/incidents/incidentRecord.ts`, `IncidentDetailPage.tsx`, `locales/*/threatIncident.json` | 450 |
| **4. List groundwork** | 1 | `threats/{findingsSource,findingFilters,findingLabels,findingLinks,oldThreatLinks}.ts`; `shared/list/ObjectList.tsx` and its types (switch for "select all matching") | 600 |
| **5. The list** | 2b, 3b, 4 | `threats/ThreatsPage.tsx`, `findingColumns.tsx`, `breezeActions.tsx`, first small versions of `providerActions.tsx` and `FindingDrawer.tsx`, `pages/security/vulnerabilities.astro`, `dashboard/{dashboardLinks,types}.ts`, `SecurityPostureCard.tsx` and the parity test, `locales/*/threats.json` | 800 |
| **6. Provider actions** | 5 | `threats/providerActions.tsx`, `lib/edr.ts`, `s1ThreatRequest.ts`, `ThreatActionDialog.tsx`, `locales/*/threatActions.json` | 500 |
| **7. Drawer** | 5 | `threats/FindingDrawer.tsx`, `ThreatDetail.tsx`, `ThreatRulePanel.tsx`, `locales/*/threatDrawer.json` | 450 |
| **8. Provider strip on the overview** | – | `EdrSummaryPanel.tsx`, new `EdrProviderStrip.tsx`, `locales/*/edrOverview.json` | 400 |
| **9a. Address and navigation** | 5, 6, 7 | `pages/security/{threats,vulnerabilities}.astro`, `threats/findingLinks.ts`, `Sidebar.tsx`, `lib/palettePages.ts`, `no-orphan-pages.txt`, `dashboardLinks.ts`, `docsMapping.ts`, `locales/*/{common,pages}.json`, `components/security/index.ts`; deletes the old Threats page | 350 |
| **9b. EDR page** | 8, 9a, Q3 | `pages/security/edr.astro`, new `EdrRedirect.tsx`, `EdrSummaryPanel.tsx` (links), `Sidebar.tsx`, `lib/paletteIndex.ts`, `docsMapping.ts`, `featureMaturity.contract.test.ts`, `components/security/index.ts`; deletes the EDR page's files | 250 |
| **10. IOC Scans** | 9b | `SecurityScansPage.tsx`, `FleetScans.tsx`, `scansHash.ts`, `ThreatDetail.tsx`, `components/security/index.ts`; deletes the tab's files | 350 |
| **11. Security Response** | 9a | `components/incidents/IncidentsPage.tsx`, `locales/*/incidentsPage.json` | 300 |
| **12. Device record** | 6, 7 | `DeviceSecurityTab.tsx`, `DeviceEdrPanel.tsx`, `DeviceEdrGenericSection.tsx`, `threats/DeviceThreats.tsx`, `locales/*/devices.json` | 600 |
| **13. Documentation** | all | `apps/docs` pages for security, EDR, incidents, environment; glossary and paths in `docs/agents/ui-coherence.md`; unused keys in `security.json` | 350 |

**At the same time:** 1 and 8; then 2a and 4; then 2b; then 3a. **These API parts ship in a release first.** Then 3b; then 5; then 6 and 7; then 9a and 12; then 9b and 11;
then 10; then 13. If Q3 is still open, part 10 follows 9a and part 9b waits. A file named in two parts is never in two parts that run together.
3b and 5 are in the same release, because the link back needs the list.

**Between the parts nothing is lost.** Part 5 puts the new list at the old address, where the page is already known. The EDR page stays until part 9b, when all
its actions, details and provider numbers have a new home. Until part 7, "open" on a Breeze row still leads to today's detail.

**A part that deletes or adds a file also edits the guards that name it.** For 9b: `no-silent-mutations.test.ts`, `no-handwritten-list-search.txt`,
`no-bare-hash-anchor.test.ts`, `usePageHistory.test.tsx`. For 10: `no-silent-mutations.test.ts`, `no-new-handwritten-selection.txt`. Shared suites such as
`security403Sweep.test.tsx` and `pagedLists.test.tsx` lose the old lists and gain the new one in 5, 9a, 9b and 10. New files that send actions (parts 5 and 6)
join the list in `no-silent-mutations.test.ts`; when 6 and 7 or 9b and 11 run together, only 6 and 9b touch these guards.

**SentinelOne, before part 2a.** The separate pull request (§2.2) is merged. This design then needs four things from `s1_threats.status`: a threat that is not mitigated is
`active`, a pending mitigation or quarantine is `in_progress`, a failed one is `active`, and only a finished quarantine is `quarantined`. Stored rows: **no migration here.** `details` holds the
fields the client picked, not the nested ones, so SQL cannot work out the right state from them. Only reading the threats again can, and the upsert then corrects each row. The worker of 2a checks
that the new start time of the threat sync reads old threats once. If it does not, that reading is added to the sync's own pull request, not to this feature. Rows of a disconnected source
cannot be read again; they are not in the default view (§4.3).

## 7. Tests and browser walks

Every web part: its unit tests, the five states (loading, empty, no match, no access, failed), and the guards for tables, overlays, orphans and languages.

| Part | Tests | Browser walk |
|---|---|---|
| 1 | every status word of each source maps to one state, an unknown one to Open | none: nothing visible |
| 2a | integration, seeded with all four sources: each cell of the table in §4.2, for rows, totals and counts; each caller kind (organization, partner, system, site limit, named devices); disconnected rows are gone before paging: full pages, right total; an organization caller gets the same active sources as a partner caller; order over three pages without gap or repeat with equal dates; every filter; page sizes 10 and 200; actions per source and state; the measured plans | none: no page yet. Call the route |
| 2b | one finding follows the same table; `sources[]` for each caller kind; `openFindings` equals the list total; the score before and after is the same for the same data | the dashboard is unchanged |
| 3a | each row of the id table; an incident made before is found for all three old types; what §4.2 hides answers "not found"; second try answers 409; `finding` null when it is gone | none |
| 3b | link to the finding, no link, source without a link | open a Breeze threat, create an incident, follow the link both ways (after part 5) |
| 4 | filter to request and back; each row of §4.7; a new address is never read as an old one; `removed` and `restored` stay apart; other lists still offer "select all matching" | none: nothing mounted. Old Threats page unchanged |
| 5 | columns with one and with all organizations; empty text with a source that is disconnected, not readable for the viewer, or failed; a viewer without each of the three permissions; an old API: list and dashboard; ticks stay over pages; dashboard number equals the list total | Threats from the dashboard: same number; sort, page 2, reload, Back; quarantine one Breeze row |
| 6 | "3 of 5" counting; SentinelOne grouped per organization; 450 rows of one organization go in three groups with one result; a refused group, an id not matched, two threats of one device; EDR flag off: read-only | tick five rows of three sources, quarantine, read the message |
| 7 | drawer for each kind; a link with `open=`; a finding that is gone | open a Breeze and a Huntress row, reload with the drawer open, close, list unchanged |
| 8 | strip with healthy, stale, failed and unmapped; partial note | `/security`: compare with the EDR page's strip |
| 9a | redirect; navigation entry; palette finds "threats" | old Threats address by hand and from a bookmark, with and without a filter |
| 9b | redirect with each tab hash; palette finds "edr", "sentinelone", "huntress" | each old EDR address; links on `/security` |
| 10 | tab strip without Threats; old tab links | old link to one threat opens its drawer; Back does not loop |
| 11 | page asks for tracked only; `#kind=finding` opens closed findings too, on its page | Security Response shows incidents only; "Open threats" leads to the list |
| 12 | only this device's rows; all four flag combinations; isolate still there | a device with two sources: one list, act on one row |
| 13 | docs build, link check; no link in the web to an old address | follow the changed links |

## 8. Not in this spec

- **Later:** Microsoft Defender's own detections as one more source, with a spec of their own.
- Merging the same file found by several scans or by two products.
- Assigning a finding to a person, or notes on it. That is what an incident is for.
- New actions for Huntress, Bitdefender or Emsisoft, and changes to alerts sent for findings.
- "Select all matching" for actions.

## 9. Assumed, to be checked while building

- The SentinelOne pull request gives the four results named in §6 (part 2a).
- The simple query is fast enough without a new index (part 2a).
- Huntress answers hold a link; the feed already looks for one (part 2b). **Verified:** framework rows keep one under `incidentLink` or `detailsPageLink`, except
  GravityZone quarantine items; SentinelOne rows hold none, so they say "Work on it in SentinelOne" without a link. Links must be `https`, as in the feed.
- Line counts in §6 are estimates from the size of today's files.

## 10. Owner questions

| # | Question | Recommendation | If nobody answers |
|---|---|---|---|
| **Q1** | Does "open" include contained (quarantined) findings? | No. One click shows them | No |
| **Q2** | May the page move to `/security/threats`, with the old address as a redirect? | Yes. `/security/vulnerabilities` is easily mixed up with the Vulnerabilities page | Yes |
| **Q3** | May the EDR page go entirely, with its provider numbers on the Security overview? | Yes. Keeping it keeps the question "which page?" | The EDR page stays as it is; every other part goes ahead |
| **Q4** | With the EDR switch off, does the list show stored provider findings? | Yes. They exist only where somebody connected a provider, and Security Response shows them today | Yes |
| **Q5** | With the EDR switch off, are the actions on them offered? | No. The rows are for reading; who wants to act turns the switch on | No |
| **Q6** | May the dashboard's threat number count all sources? It can rise on the day of the update | Yes, with a release note. The score stays as it is | Yes |
