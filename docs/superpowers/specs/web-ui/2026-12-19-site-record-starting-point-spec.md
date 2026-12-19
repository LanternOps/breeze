---
title: The site record as the starting point for a site
status: Draft 2026-12-19, awaiting owner decisions (§7)
date: 2026-12-19
issues: "#13114 (this spec)"
epics: "#13118 (usability priority 1: working across customers with fewer clicks)"
related: "#6720 and #9791 (Sites visibility, shipped), #3843 (custom fields on organizations and sites), #13124 (shared list), #13117 (device groups absorb saved filters), #5075 (organization record), #2595 (global site selection removed)"
---

# The site record as the starting point for a site

**Evidence.** Every claim about the product is from reading code at `origin/main` `6a2d8491e9`. A claim
marked **verified** names the `file:line` that was read. **Inferred** marks a conclusion drawn from verified
code. **Not checked** marks what was not read. Nothing here was checked in a browser.

Web paths are relative to `apps/web/src/` and API paths to `apps/api/src/`, unless they start with `apps/`,
`packages/` or `docs/`.

**Binding rules** (`docs/agents/ui-coherence.md`): 10 (the customer is the spine), 13 (record skeleton; a record
is the complete home for its object) and scenario S2 are the contract. Rules 1, 2, 5, 7, 11, 12 and 15 and the PR
statement (section 6) also bind. Looks: `apps/web/DESIGN.md`. The site page lives under `pages/settings/`, so
`docs/agents/settings.md` rule 9 applies to its PRs.

---

## 1. Problem

A technician who opens a site wants that site's devices, policies, networks, software, alerts and custom fields
in one place. Today the site page holds part of it. The rest is reached from the sidebar, where every page opens
on the selected organization or the whole fleet, never on the site. The source is the community live build
session on 2026-12-03: an MSP moving from another RMM said they "move around the screen an awful lot more" and use
the browser's find-in-page to locate sidebar entries.

Two problems sit under the request:

1. **The record is incomplete.** The site page has three tabs and no way to reach networks, software, alerts,
   monitors or tickets (§3.1). Rule 13 says nothing about a site is reachable only from the sidebar.
2. **Almost no page can open on one site.** Of sixteen destinations, only Devices and the Discovery topology map
   accept a site from a link today (§3.3). A link from the record is only as good as the page it lands on.

## 2. Users and scope

- **Partner users** (scope `partner`) reach every site of every organization they can access. No partner-axis
  site restriction exists: `partner_users` has `org_ids` and no site column (`db/schema/users.ts:138-146`,
  verified).
- **Organization users** (scope `organization`) reach their organization's sites. They can be **restricted to
  some sites**: `organization_users.site_ids` (`db/schema/users.ts:153`, verified) becomes `allowedSiteIds`
  (`services/permissions.ts:302-304`, verified) and `auth.canAccessSite` (`middleware/auth.ts:871-884`,
  verified). The restriction is app-layer only; RLS does not enforce site isolation (`routes/search.ts:151`
  says so, verified). `organization_users.device_group_ids` also exists (`users.ts:154`, verified); how it is
  enforced was not checked.
- **The site record is the only record an organization user has.** The organization record refuses
  organization scope and shows an "unavailable" card (`components/organizations/record/OrganizationRecordPage.tsx:131`,
  `:295`, verified), and its summary route is partner or system scope only (`routes/orgSummary.ts:28`, verified).
  `GET /orgs/sites/:id` admits organization scope (`routes/orgs.ts:3681`, verified).
- **Roles.** The record needs `sites:read`, as the route does (`routes/orgs.ts:220`, `:3681`, verified). Each
  tab and jump-off is gated by the read permission its destination already requires (§4.7).
- **Console only.** Per ui-coherence D7, rules 10 and 13 are for the console. Portal and mobile are out of scope.

## 3. What exists today

### 3.1 The site record

`pages/settings/sites/[id].astro` mounts `components/settings/SiteDetailPage.tsx` (809 lines). All verified.

| Part | Today | Against the rules |
|---|---|---|
| Tabs | Details, Policies, Devices (`:91-97`). Held in the hash with `useHashTab` (`:117`); `switchTab` writes `window.location.hash` (`:119-122`). | Rule 12 passes. Rule 13: no Overview; Details is first. |
| Tab strip | A hand-written vertical `<nav>` of buttons in a 240px aside (`:485-511`). No `role="tablist"`, so the `no-handwritten-tablist` guard does not see it. | Rule 13: not `OverflowTabs`. |
| Header | Hand-written `h1`, status chip, link to the organization record (`:428-450`), Send message (`:454-463`), save status (`:464-473`). Breadcrumb Settings → Sites → site (`:408-414`). | The org link goes to `/organizations/<id>` (`:444`), which an organization user cannot open (§2). |
| Details | The site form: name, timezone, six address fields, three contact fields, one Save (`:515-662`), with `ContactResponsibilitiesCard` (`:517`). Saves through `runAction` (`:263`). | Settings rule 7 passes (one Save). 11 fields: a full-page form is right under rule 14. |
| Policies | A hand-written `<table>` of site-level assignments (`:683-734`), each name linked to the policy (`:697-701`); remove button (`:721-727`); quick-assign form (`:739-780`). Reads `GET /configuration-policies/assignments/target?level=site` (`:207`). | Shows only assignments made **at the site**, not partner- or organization-level policies that also reach its devices. |
| Policy picker | `GET /configuration-policies?status=active` with no `orgIdOverride` (`:224`), so it follows the header switcher, not the site's organization. | What the API returns when the switcher points at another organization was not checked. |
| Devices | A count (`:788-790`) and "View all" to `siteDevicesHref` (`:399`, `:794-802`). | Rule 5: a count that opens a list elsewhere, where the org record mounts the list itself (§3.2). |
| Custom fields, networks, software, alerts, monitors, tickets | Nothing. | Rule 13 fails for each. |

**Five states (rule 15).** Loading is a hand-drawn spinner (`:357-366`). A failed load and a missing site both
show a red box with "Back to sites" and no retry (`:368-394`). A 403 is not told apart: `fetchSite` throws one
generic message for any non-OK response (`:179`). Empty is per tab (policies empty text, `:678-681`). Organization
required does not apply: the record is pinned by its id.

### 3.2 The organization record, for comparison

`pages/organizations/[id].astro` mounts `OrganizationRecordPage.tsx`. Verified.

- Tabs from a registry: overview, contacts, sites, devices, tickets, billing, service, documents, trust, activity
  (`orgRecordTabs.ts:13-24`). Each tab has a permission entry (`:51`), and `visibleTabs` filters without
  reordering (`:122`). The tab is in the hash, nested keys allowed (`tabFromHash`, `:106`;
  `OrganizationRecordPage.tsx:227`). It renders `OverflowTabs` (`:459`).
- Every read is pinned to the record's organization through `makeOrgFetch` (`orgRecordFetch.ts:93-98`,
  `OrganizationRecordPage.tsx:88`), whatever the switcher says.
- Overview: a fleet strip from `GET /orgs/organizations/:id/summary` (`services/orgSummary.ts:124-176`):
  devices total/online/offline links to the Devices tab, open alerts by severity links to `/alerts?orgId=`, open
  tickets links to the Tickets tab (`OrgOverviewTab.tsx:239-288`). A section the caller cannot read is absent, not
  zero (`orgRecordFetch.ts:54-55`).
- Devices tab: the shared device list pinned to the organization, through `PinnedDeviceList`
  (`OrgDevicesTab.tsx:44-71`; `devices/DevicesPage.tsx:337-355`).
- **What it also lacks:** configuration policies, networks and discovered assets, software inventory, monitors,
  scripts or automations, custom fields. Alerts are a link, not a tab.

**Can one layout serve both?** The shape can: header, `OverflowTabs`, a tab registry with permission gates, an
Overview strip whose sections are absent without permission. The contents cannot: the org record is partner-only
and has billing, contracts and documents; the site record must work for organization users. §4.1 shares the
pattern and one jump-off component, not the page.

### 3.3 The destinations

For each page a site record should reach: can a link open it already on one organization, and on one site?
"Moves the switcher" means the link changes the global working organization, which then persists for every page
opened after. All verified unless marked.

| # | Destination (route) | Organization from a link | Site from a link | API takes a site filter |
|---|---|---|---|---|
| 1 | Devices (`/devices`) | Yes: `#orgId=`, read once by `useOrgIdFromHash`, moves the switcher silently (`devices/orgHash.ts:43-55`) | Yes: `#filters=` with `siteId equals` (`contracts/deviceCoverageLinks.ts:14-21`); the link also sets `cls: 'agent'` (`:18`) | Yes: filter field `siteId` and `scope.siteIds` (`routes/devices/query.ts:11`) |
| 2 | Configuration policies (`/configuration-policies`) | Yes: `#org=`, page-local, does not move the switcher (`configurationPolicies/policyListQuery.ts:83-95`) | No (`policyListQuery.ts:62-69`) | List: no (`packages/shared/src/validators/index.ts:1171-1182`). Site-level assignments: `GET /configuration-policies/assignments/target` (`routes/configurationPolicies/assignments.ts:264-268`) |
| 3 | Discovered assets (`/discovery#assets`) | No: switcher only (`discovery/DiscoveredAssetList.tsx:279`, reported) | No | Yes: `siteId` (`routes/discovery.ts:517-519`, applied `:1489-1493`) |
| 4 | Network map (`/discovery#topology/site/<id>`) | Yes: derived from the site's owner, moves the switcher (`topology/TopologyEntry.tsx:71-83`) | Yes (`topology/topologyHash.ts:16`) | n/a |
| 5 | Network changes (`/discovery#changes`) | No | Dropdown only, not in the hash (`discovery/NetworkChangesPanel.tsx:45-49`) | Yes: `siteId` (`routes/networkChanges.ts:27`) |
| 6 | Network baselines (`/discovery#baselines`) | No | No: the page passes `currentSiteId={null}` (`discovery/DiscoveryPage.tsx:853`) | Yes: `siteId` (`routes/networkBaselines.ts:54`) |
| 7 | Network monitoring (`/monitoring`: monitored assets, network monitors) | No | No | No (`routes/monitoring.ts:87-90`; `routes/monitors.ts:215-222`) |
| 8 | Printers (`/monitoring/printers`) | No | Yes: `#supplies&site=<id>`, filtered in the browser (`monitoring/printers/printersHash.ts:1-4`) | Yes: `siteId` (`routes/monitoringPrinters.ts:40-41`); the page does not send it (reported) |
| 9 | Software inventory (`/software-inventory`) | No | No: hash holds tab and drawer only (`software/SoftwareInventory.tsx:103-120`, reported) | No (`routes/softwareInventory.ts:36-43`) |
| 10 | Alerts (`/alerts`) | Yes: `?orgId=`, a toasted switch (`hooks/useOrgIdParamSwitch.ts:35-58`), used by Alerts only (`alerts/AlertsPage.tsx:261`) | No: hash holds status, severity, AI noise (`alerts/alertsHash.ts:14-18`). The filter bar can say `siteId` (`filters/filterFields.ts:105`) but its state is in memory (`AlertsPage.tsx:174`) | Not directly. `deviceFilter` can carry `siteId` (`routes/alerts/schemas.ts:71-82`); inferred to miss alerts owned by a topology site. An owning-site helper exists (`routes/alerts/helpers.ts:81-83`) |
| 11 | Monitor definitions (`/alerts/monitors`) | No; the list ignores organization (`routes/monitorDefinitions.ts:112-115`) | No | No |
| 12 | Tickets (`/tickets`) | No: switcher only (reported) | No | No. Tickets carry `device_id` and no `site_id` (`db/schema/portal.ts:309`) |
| 13 | Scripts (`/scripts`) | n/a: a catalog page (reported) | No | No: a script has no target of its own; a run targets devices or groups (`packages/shared/src/validators/filters.ts:301-306`) |
| 14 | Automations, Flows (`/jobs`, `/flows`) | No: switcher only (reported) | No | No. A target is `devices`, `groups`, `filter` or `all` (`filters.ts:301-306`); a site is only a `siteId` condition inside the filter JSON |
| 15 | Patches (`/patches`) | No (reported) | No | No (reported) |
| 16 | Custom fields | n/a | n/a | n/a: definitions have owner columns only and values exist for devices only (`db/schema/customFields.ts:33-49`, reported). #3843 not built |

"Reported" rows were read by an exploration pass and not re-read by the author.

Four organization transports exist today: `#orgId=` (Devices, silent), `?orgId=` (Alerts, toasted), `#org=`
(Configuration policies, page-local) and "derive it from the site" (topology). Every other page follows the
switcher. There is no global site selection: it was removed in #2595 because it only filtered Discovery
(`stores/orgStore.ts:422-426`, verified), and the #6720 spec kept it out
(`docs/superpowers/specs/web-ui/2026-10-18-dashboard-clickthrough-and-sites-visibility-spec.md` §4.5).

### 3.4 Other facts the design uses

- **What #6720 shipped (#9791, v0.125.0).** The Sites nav item under Fleet Management (`layout/Sidebar.tsx:402`),
  the `/settings/sites` list (`settings/SitesPage.tsx`), `routeScope` treating `/settings/sites` and
  `/settings/sites/[id]` as org-or-all (`lib/routeScope.ts:175-178`), the site device count from one helper
  (`routes/orgs.ts:3714-3722`), and `EntityLink` mapping `site` to `/settings/sites` (`shared/EntityLink.tsx:9`).
  All verified.
- **The palette** searches devices, scripts, alerts, pages and settings (`layout/CommandPalette.tsx:37`,
  verified). It finds the Sites page, also by "locations", "offices", "branches" (`lib/paletteIndex.ts:45`,
  verified). It does not return a site, or an organization, as a result: `GET /search` reads devices, scripts and
  alerts (`routes/search.ts:7`, `:69`, `:275`, `:283`, verified).
- **Site restriction on the reads.** `GET /orgs/sites` intersects with `allowedSiteIds` (`routes/orgs.ts:3502-3506`)
  and `GET /orgs/sites/:id` returns 403 outside it (`:3709-3712`). Discovery assets (`discovery.ts:1489-1494`),
  software inventory (`services/softwareInventoryReads.ts:132`, reported), tickets (`routes/tickets/siteScope.ts:119-125`)
  and alerts (`routes/alerts/helpers.ts:65-72`) narrow to allowed sites too. Verified unless marked.
- **Shared list in a record.** `PinnedDeviceList` takes `orgId`, `orgName` and list settings, but no `preset`
  (`DevicesPage.tsx:337-342`, verified). `DeviceListView` already takes a locked `preset` shown as a chip
  (`devices/list/DeviceListView.tsx:154-164`, verified), and `HostedDeviceList` passes one (`DevicesPage.tsx:368-388`).

## 4. Proposed design

### 4.1 Page type and skeleton

The site record is a **Record** (rule 13): header with name, status and actions; `OverflowTabs`; Overview first.
It copies the organization record's pattern (tab registry with `TAB_PERMISSION` and `visibleTabs`, tab in the
hash through `tabFromHash` so nested `&key=value` list state survives, every read pinned to the site's
organization with `orgIdOverride`). It does not extract a shared record shell: that is missing part 3 in
ui-coherence section 7 and needs its own spec. **Chosen:** copy the pattern, share one component (§4.3).

Header: site name, status chip, organization name (an `EntityLink` for partner users; plain text for organization
users, who cannot open that record). No `ScopeBadge`: a site always belongs to one organization, and the name
says which. Actions on the right: Send message (as today), and Edit, which opens the Details tab. Breadcrumb
Sites → site.

Tabs, in order:

| Tab | Content | Gate |
|---|---|---|
| Overview | The jump-off strip (§4.3) and the site's facts read-only: address, timezone, primary contact, contact responsibilities | `sites:read` |
| Devices | `PinnedDeviceList` with a locked preset `siteId equals <site>`, chip "Site: <name>". All classes if the site filter applies to network and manual assets (not checked; W1 confirms, else agent only as `siteDevicesHref` does) | `devices:read` |
| Policies | Site-level assignments (today's table moved onto the shared list's `ListTable`), the quick-assign form, and "Policies for <organization>" linking to `/configuration-policies#org=<orgId>` | `devices:read` (the assignments route's own gate, `assignments.ts:41`, verified) |
| Details | Today's form, one Save | `sites:read` to view; Save and quick-assign shown only with `sites:write` (the API refuses otherwise; rule 9) |

The Devices tab replaces the count and "View all". A record that mounts the list beats a link to it (rule 5: the
user acts on the set without leaving). This is the one shared-list mount; nothing else gets a new list.

### 4.2 Each destination: link, mounted list, or deferred

Rule 7 applies: no new data page. A link to the existing page, already filtered, is the default.

| Destination | Treatment | Why |
|---|---|---|
| Devices | **Mounted** (Devices tab) | The shared list already mounts in a record (org record precedent) |
| Configuration policies | **Tab** (site-level) + **link** (whole organization, `#org=`) | The tab exists; the org link works today |
| Network map | **Link** `/discovery#topology/site/<id>` | Works today, org included |
| Discovered assets | **Link** `/discovery#assets&site=<id>` | API ready; the page needs the hash key (wave W2) |
| Network changes | **Link** `/discovery#changes&site=<id>` | API ready; move the dropdown value into the hash (W2) |
| Printers | **Link** `/monitoring/printers#supplies&site=<id>` | Hash key exists; send `siteId` to the API (W2) |
| Software inventory | **Link** `/software-inventory#inventory&site=<id>` | Needs a `siteId` on the API (`devices.site_id` join) (W3) |
| Alerts | **Link** `/alerts#site=<id>` | Needs a `siteId` on the API, using the owning-site helper so topology-site alerts count (W3) |
| Network monitoring, monitor definitions | **Deferred** | No site filter on either API; definitions ignore organization altogether. Separate issue (§6) |
| Tickets | **Deferred**, see D9 | Tickets have no site |
| Scripts, automations | See D8 | No site target exists |
| Patches | **Deferred** | No site filter; not in the issue or rule 10's list |
| Custom fields | See D7 | #3843 not built |

A link whose destination cannot honour the site is not drawn. A link that opens the whole organization when it
says "this site" is worse than no link (the #6720 rule: plain text, not a misleading link).

### 4.3 The jump-off strip

One component, `RecordJumpOffs`, in `components/shared/`, used by the site record's Overview and, in W5, by the
organization record's Overview. Each entry: label, optional count, href, permission. It renders the
`OrgOverviewTab` stat-tile style (`StatContainer`, `OrgOverviewTab.tsx:141-171`) so both records read the same. An entry whose
permission is missing is absent, not disabled (rule 9: nothing to refuse; the user cannot use it). An entry whose
count failed to load shows the label without a count and stays a link.

Every href comes from one producer, `lib/siteLinks.ts`, in the style of `deviceCoverageLinks.ts`: one function
per destination, each returning `null` for a non-uuid id. Tests assert each href against the destination's own
hash parser, so a renamed key fails the producer's test.

### 4.4 How the organization and the site travel

**Chosen as recommended in D4; the owner may overrule.**

- **The site travels in the link.** One hash key, `site=<uuid>`, on every list page that accepts a site (Printers
  already uses it). Devices keeps its filter-condition form (`siteId equals`) because that is the shared filter
  language (rule 6), and its link already carries the organization.
- **The site implies its organization.** A shared hook, `useSiteFromHash`, generalizes what `TopologyEntry`
  does: read `site=`, look up its organization (`GET /orgs/sites/:id`, which applies `canAccessSite`), and if the
  switcher points elsewhere, switch to that organization with the toast `useOrgIdParamSwitch` already shows. A
  site the caller cannot read drops the key and shows the existing "linked organization unavailable" warning.
  This works in a new tab and from a pasted link, where an on-click switch would not.
- **The site filter stays in the hash** as page state, shown as a removable chip "Site: <name>" (rule 12: reload
  and paste show the same view). The organization switch is the only global effect.
- **No selected site beside the selected organization.** Rule 10's "keeps the selected organization and site"
  is met for the paths that matter: record → destination carries both, and the destination's own links keep the
  hash. Opening an unrelated page from the sidebar keeps the organization (global) and drops the site. A global
  site would reappear on pages that cannot filter by site and claim a scope they do not apply, which is why #2595
  removed it.

### 4.5 URL and hash state

- Tab: `#overview`, `#devices`, `#policies`, `#details`; list state nested as `#devices&filters=…` (the org
  record's `tabFromHash` grammar). The old keys `#details`, `#policies`, `#devices` keep working.
- The record's URL is D5. If it moves, `/settings/sites/[id]` redirects with the hash kept, and `EntityLink`,
  `SitesPage`, `OrgSitesTab`, `Sidebar`, `settingsCatalog`, `paletteIndex` and the docs page that name it move
  with it (8 web files, a docs page and `apps/api/src/data/docsIndex.json` name the path today, verified by text
  search).

### 4.6 The five states

| State | Shown |
|---|---|
| Loading | Skeleton of header and tabs, `aria-busy` (as the org record, `OrganizationRecordPage.tsx` loading branch) |
| Error | A centred card with Retry (re-runs the read), not "Back to sites" only |
| No permission | 403 from `GET /orgs/sites/:id` (outside the organization, or outside `allowedSiteIds`) is its own card: "You do not have access to this site", with a link to Sites. Told apart from 404 by status |
| Not found | Its own card with a link to Sites |
| Empty | Per tab, with `EmptyState`: no devices (with Add device when `devices:write`), no site-level policies (with Assign), no jump-off counts |
| Organization required | Not applicable: the record names its site, and the site names its organization |

### 4.7 Counts on the jump-offs

**Chosen as recommended in D6.** A new read, `GET /orgs/sites/:id/summary`, in the shape of the organization
summary. Each section is present only when the caller holds its permission:

| Section | Count | Permission |
|---|---|---|
| devices | total, online, offline; decommissioned excluded, as `orgSummary.ts:139` | `devices:read` |
| alerts | open, critical, high, by owning site (`alertOwningSiteIdSql`) | `alerts:read` |
| discoveredAssets | total for the site | `devices:read` (the discovery read gate, `routes/discovery.ts:78-81`) |
| policies | site-level assignments | `devices:read` |

Software, printers and network changes get links without counts in the first release: a distinct-title count per
site is a new aggregate with no existing query to share, and nobody asked for the number.

### 4.8 The palette

The Sites page is already found by name and synonyms (§3.4). A site record's tabs are not pages, so they have no
palette entries of their own. The record becomes a starting point from the palette only if a site's name is a
search result: D10.

### 4.9 What the organization record gets

W5, after the site record ships: its Overview gains `RecordJumpOffs` entries for configuration policies
(`/configuration-policies#org=<id>`, works today), software inventory, discovered assets and network map (each
opened through the same organization switch the record's Devices tab uses for "Add device",
`OrgDevicesTab.tsx:19-28`). Alerts keeps its `?orgId=` link. No new tabs. The site record does not get billing,
contracts or documents.

## 5. Tenancy and data model impact

- **No new table, no migration, no new column.** The cascade and export registries are not touched.
- **One new read**, `GET /orgs/sites/:id/summary`, on `orgRoutes` beside `GET /orgs/sites/:id`. It runs on the
  request's DB access context under RLS, as every request-path read does (`CLAUDE.md`). It takes scope
  `organization`, `partner` or `system` and `sites:read`; checks `ensureOrgAccess(site.orgId)` and
  `canAccessSite` exactly as `routes/orgs.ts:3704-3712`; 404 for a non-uuid or missing site, 403 outside access.
  Each section is computed only when its permission is held, and omitted otherwise. A site-restricted caller
  only reaches this route for an allowed site, so no count needs a second site filter. Each count is one
  aggregate keyed on `site_id` (or the alert owning-site expression).
- **New optional `siteId` query params** on `GET /alerts` and `GET /software-inventory` (W3). Each must 403 when
  `siteId` is outside `allowedSiteIds`, as `routes/discovery.ts:1489-1492` does, and keep the existing allowlist
  narrowing when absent. Each is a new filter path, so `site-scope-coverage.integration.test.ts` and the route
  scanner (`__tests__/helpers/routeScan.ts`) apply.
- **No partner-wide shape question.** Nothing configurable is added. A site is always one organization's.

## 6. Out of scope

| Excluded | Owner |
|---|---|
| Custom field values on sites and organizations | #3843 |
| A site filter on network monitoring and monitor definitions; organization scoping of monitor definitions | new issue, to file when this spec is approved |
| A site on tickets | D9; any data change is its own issue |
| A shared record shell (header, tabs, actions) for every record page | ui-coherence section 7, missing part 3 |
| Saved sets of devices other than device groups | #13117 |
| Patches by site | not requested; file if asked |
| Unifying the four organization transports app-wide | follow-up; this spec adds `site=` and reuses the existing switch |
| Portal and mobile | ui-coherence D7 |

## 7. Open Decisions

**D1. Tabs, a summary strip, or both?**
- A. Tabs only (Devices, Policies, plus a tab per destination). Cost: a tab per destination means either a new
  list per tab (rule 7 forbids) or a tab that only holds a link.
- B. Summary strip only, everything a link. Cost: the Devices list stays one click away, against rule 5.
- C. Both: tabs for what the record owns or mounts (Overview, Devices, Policies, Details), a strip of jump-offs on
  Overview for the rest. Cost: two places to look, though the org record already works this way.
- **Recommend C.** It matches the organization record, so the two records read alike.

**D2. Site record only, or site and organization records together?**
- A. Site record only. Cost: the organization record keeps its gaps (policies, software, networks).
- B. Both in one release. Cost: larger first wave, and the org record's own tests and states to carry.
- C. Site first, organization record in a later wave using the same `RecordJumpOffs`. Cost: one release where the
  site record links to more than its organization's does.
- **Recommend C.** Ships the issue's ask first and shares the component instead of copying it.

**D3. Destinations as links to filtered pages, or lists mounted in the record?**
- A. Links everywhere, Devices included. Cost: Devices regresses from what the org record already offers.
- B. Mount a list for every destination. Cost: only devices have a shared list preset; alerts, software, assets
  would need new lists inside the record, which rule 7 forbids.
- C. Mount Devices (and keep Policies), link the rest. Cost: mixed, but each choice follows what exists.
- **Recommend C.** Mount where the shared list exists; link where it does not.

**D4. How do the site and the organization travel?**
- A. A `site=` hash key per link; the destination derives the organization from the site and switches with a
  toast (§4.4). Cost: a shared hook and one line per destination page.
- B. A selected site kept in the org store beside the selected organization. Cost: reverses #2595; every page must
  honour it or say it does not, and pages that cannot filter by site would show organization-wide data under a
  site label.
- C. Carry the organization by switching on click (as `OrgDevicesTab` does), site in the hash. Cost: a new tab or
  a pasted link opens in whatever organization that browser last had.
- **Recommend A.** It works from any link, keeps reload and paste exact, and adds no global state.

**D5. Does the site record keep `/settings/sites/[id]` or move?**
- A. Keep. Cost: a record lives under Settings, against rule 11 ("placed by the object"), and every settings-page
  PR rule applies to a record.
- B. Move to `/sites/[id]` and the list to `/sites`; old URLs redirect with the hash. Cost: 8 web files, the docs
  page, the route scope entry, the nav and palette registries, redirect tests. Reverses the #6720 spec's choice.
- C. Move to `/organizations/[orgId]/sites/[id]`. Cost: a site URL then needs its organization id; links that
  hold only a site id must look it up first.
- **Recommend B.** The organization record made the same move (`/settings/organizations` redirects to
  `/organizations`, `pages/settings/organizations/index.astro`, verified); the site should match it.

**D6. Counts on the jump-offs: where from?**
- A. No counts, links only. Cost: the Overview does not say whether anything needs attention.
- B. Counts from each destination's own list endpoint, one request per entry. Cost: up to six requests per open,
  and most endpoints cannot filter by site today.
- C. One `GET /orgs/sites/:id/summary` with sections omitted per permission (§4.7). Cost: one new read route with
  its tests.
- **Recommend C.** One request, one permission rule per section, and the same contract as the org summary.

**D7. Custom fields before #3843 lands?**
- A. Hidden: no tab, no entry, until #3843 ships site values. Cost: S2's custom-field check cannot pass yet.
- B. A placeholder entry that says custom fields for sites are not available yet. Cost: a control that leads
  nowhere, which rule 15's "say what to do next" cannot satisfy.
- C. Show the custom fields of the site's devices. Cost: a different thing under the same name (rule 4).
- **Recommend A.** Nothing honest can be shown; S2 records the custom-field check as blocked by #3843.

**D8. What does "scripts or automations that target it" mean?**
- A. Configuration policies assigned to the site, which carry automations through their Automation feature: the
  Policies tab already lists them. Plus device groups whose rule names this site, listed as links. Cost: the group
  part needs a "groups whose rule references site X" read.
- B. Search automation and flow target JSON for a `siteId` condition. Cost: brittle, misses targets that reach the
  site through `all`, an organization-wide filter or a group, and adds a query inside jsonb.
- C. Drop it; offer "Run a script on this site's devices" from the Devices tab's bulk bar instead. Cost: answers
  "act on this site" but not "what runs here".
- **Recommend A without the groups part now, plus C.** Device groups are the one saved set (rule 6); a site-named
  group list belongs with #13117. C is free: the Devices tab carries the bulk bar.

**D9. Tickets for a site?**
- A. Organization level only: the site record links nothing; partner users reach tickets from the org record.
  Cost: an organization user has no ticket path from the site.
- B. "Tickets on this site's devices": add `siteId` to `GET /tickets`, matched through `tickets.device_id`. Cost:
  tickets with no device never appear, so the count understates.
- C. Add a `site_id` to tickets. Cost: a column, a backfill rule, an export-policy classification, and a UI to set
  it. Its own issue.
- **Recommend A now.** B misleads and C is a data change outside this issue.

**D10. Should a site's name be a palette result?**
- A. No; the palette finds the Sites page only. Cost: the starting point is two steps away.
- B. Add sites as a search category in `GET /search`, applying organization access and `allowedSiteIds`, each
  result labelled with its organization (as #11803 does for devices). Cost: one more query in search and its RLS
  and site-scope tests.
- C. B, and organizations too (partner scope). Cost: as B, plus a second category.
- **Recommend C.** Rule 11 makes the palette the way in; a technician types the customer or the site, not the
  page name. Each category is its own wave.

## 8. Test and rollout notes

### 8.1 Guard baselines

- `no-new-device-tables`: no change. The Devices tab mounts `PinnedDeviceList`. The Policies table moves onto
  `ListTable`. Keep `/devices?` request strings out of `SiteDetailPage.tsx` while it still draws a table, or the
  lexical guard flags it.
- `no-handwritten-tablist`: no change; the vertical nav was never in it. It becomes `OverflowTabs` anyway.
- `no-fixed-inset-overlay`, `no-window-confirm`, `no-locale-date-time`: no site file is in them; none may join.
- `no-orphan-pages`: `[param]` record pages are exempt; if D5 is B, `/sites` must be in the nav and the old path a
  redirect.
- `settingsPageRegistry.test.ts`: changes if D5 is B (the Sites entry leaves Settings).
- `no-new-fetch-all-devices`: untouched.

### 8.2 Suites

- Web: component tests per tab and per state (§4.6), `siteLinks.ts` hrefs against each destination's parser,
  `useSiteFromHash` (same organization, other organization with toast, unreadable site, non-uuid).
- API, W3 and W4: route tests for the summary sections and their omission; `siteId` 403 outside the allowlist.
  An RLS integration test with two partners and a site-restricted organization user. These run under the
  **Integration Tests** CI job, not Test API (`docs/agents/testing.md`). No cascade or export suite changes: no
  table or column is added.
- Playwright (`data-testid` only): S2 below.

### 8.3 PR statement each implementing PR carries

Page type Record (rule 13), and why each destination is a link and not a new page (rule 7, §4.2); shared parts
used (`OverflowTabs`, `PinnedDeviceList`, `ListTable`, `EmptyState`, `RecordJumpOffs`, `runAction`); zero
hand-written tables, overlays, tab strips, search boxes or local formatters added; new nouns none. Settings rule 9:
adds no setting; the site's name, address, timezone and contact stay edited in one place.

### 8.4 Overlap with work in flight

- **PR #14447** (remove the old Devices list) edits `devices/DevicesPage.tsx`, which exports `PinnedDeviceList`,
  and `devices/list/DeviceListView.tsx`, `list/legacyHash.ts`, `filterUrl.ts`. W1 adds a `preset` to
  `PinnedDeviceList`. **W1 starts after #14447 merges.**
- **PR #14439** (automation triggers list) and **wave #13841** (flow editor triggers) touch configuration-policy
  feature tabs, automation run history, the flow form and the `policies` and `scripts` locale files. No file
  overlap with this spec; strings here go in the `settings` namespace. D8 does not depend on them.

### 8.5 Waves (each ships alone)

| Wave | Content | Needs |
|---|---|---|
| W1 | Site record skeleton: header, `OverflowTabs`, Overview with facts, Devices tab (`PinnedDeviceList` + preset), Policies on `ListTable` with the organization link, Details, five states, reads pinned to the site's organization; jump-offs that work today (network map) | #14447 merged |
| W2 | `useSiteFromHash`, `lib/siteLinks.ts`; `site=` on Discovery assets, changes and baselines, Printers sends `siteId`; their jump-offs | W1 |
| W3 | API `siteId` on alerts (owning site) and software inventory; their pages read `site=`; their jump-offs | W2 |
| W4 | `GET /orgs/sites/:id/summary` and the counts | W1 |
| W5 | Organization record Overview gets `RecordJumpOffs` | W2 |
| W6 | D5 if B: move to `/sites`, redirects, registries | W1 |
| W7 | D10: sites, then organizations, in the palette | none |

## 9. Acceptance: scenario S2 as browser checks

Run as a partner technician with all organizations selected, and again as an organization user restricted to one
site. "Pass" means the check holds with no sidebar click.

1. From a site's record, the Devices tab lists only that site's devices, with the bulk bar, and reload keeps the
   tab and any filter.
2. The Policies tab lists the site's own assignments, each a link, and "Policies for <organization>" opens
   Configuration policies showing that organization.
3. "Network map" opens the topology on this site, with the switcher on the site's organization.
4. "Discovered assets" and "Network changes" open Discovery on those tabs, filtered to this site, with a
   removable site chip; reload keeps it.
5. "Software" opens Software inventory filtered to this site (after W3).
6. "Alerts" opens Alerts filtered to this site, including alerts on its devices and on its network map (after W3).
7. Each count on the Overview equals the row total on the page its link opens (after W4).
8. A role without `alerts:read` sees no Alerts entry; a role without `devices:read` sees no Devices tab and no
   device count. Nothing is disabled without a reason.
9. The site-restricted user opening a site outside their list sees the no-permission card, not an error.
10. Pasting a jump-off link into a new tab, with the switcher on another organization, lands on the site's
    organization with a toast, not on the other organization's data.
11. Custom fields: blocked by #3843 (D7). Recorded as not passing, not as passed.
