---
title: The site record as the starting point for a site
status: Draft 2026-12-19, revised after the advisor quorum (Codex, xhigh, read-only); awaiting owner decisions (§7)
date: 2026-12-19
issues: "#13114 (this spec)"
epics: "#13118 (usability priority 1: working across customers with fewer clicks)"
related: "#6720 and #9791 (Sites visibility, shipped), #3843 (custom fields on organizations and sites), #13124 (shared list), #13117 (device groups absorb saved filters), #5075 (organization record), #2595 (global site selection removed)"
---

# The site record as the starting point for a site

**Evidence.** Every claim about the product is from reading code at `origin/main` `6a2d8491e9`. **Verified**
names the `file:line` the author read. **Reported** marks lines an exploration pass read and the author did not
re-read. **Inferred** marks a conclusion drawn from verified code. **Not checked** marks what was not read.
Nothing here was checked in a browser. Tables say "verified unless marked".

Web paths are relative to `apps/web/src/` and API paths to `apps/api/src/`, unless they start with `apps/`,
`packages/` or `docs/`.

**Binding rules** (`docs/agents/ui-coherence.md`): 10 (the customer is the spine), 13 (record skeleton; a record
is the complete home for its object) and scenario S2 are the contract. Rules 1, 2, 3, 5, 7, 9, 11, 12 and 15 and
the PR statement (section 6) also bind. Looks: `apps/web/DESIGN.md`. The site page lives under `pages/settings/`,
so `docs/agents/settings.md` rule 9 applies to its PRs.

**Quorum.** The first draft went to an independent `codex exec` review. Its factual corrections were checked
against the code and all eight were applied (§3). Its position on each decision is recorded under that decision.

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
2. **Few pages can open on one site.** Of sixteen destinations, Devices, Printers and the embedded Patch
   Compliance device list accept a site from a link today, and the Discovery network map does only when one
   organization is already selected (§3.3). A link from the record is only as good as the page it lands on.

## 2. Users and scope

- **Partner users** reach every site of every organization they can access. No partner-axis site restriction
  exists: `partner_users` has `org_ids` and no site column (`db/schema/users.ts:138-146`).
- **Organization users** reach their organization's sites and **can be restricted to some of them**:
  `organization_users.site_ids` (`users.ts:153`) becomes `allowedSiteIds` (`services/permissions.ts:302-304`) and
  `auth.canAccessSite` (`middleware/auth.ts:871-884`). The restriction is app-layer only; RLS does not enforce it
  (`routes/search.ts:151`). An empty allowlist means no site: `GET /orgs/sites` returns none
  (`routes/orgs.ts:3502-3506`) and `GET /orgs/sites/:id` returns 403 (`:3709-3712`). `organization_users.device_group_ids`
  also exists (`users.ts:154`); its enforcement was not checked.
- **The site record is the only record an organization user has.** The organization record shows an
  "unavailable" card to organization scope (`organizations/record/OrganizationRecordPage.tsx:131`, `:295`), and
  `GET /orgs/organizations/:id` and its summary are partner or system scope (`routes/orgs.ts:2604`,
  `routes/orgSummary.ts:28`). `GET /orgs/sites/:id` admits organization scope (`routes/orgs.ts:3681`), and so does the
  organization list for the user's own organization (`routes/orgs.ts:2027`), which the org store reads
  (`stores/orgStore.ts:287`).
- **Roles.** The record needs `sites:read` (`routes/orgs.ts:220`, `:3681`). Every tab, control and jump-off is gated
  by the permission its own route enforces (§4.7).
- **Console only.** Per ui-coherence D7. Portal and mobile are out of scope.

## 3. What exists today

### 3.1 The site record

`pages/settings/sites/[id].astro` mounts `components/settings/SiteDetailPage.tsx` (809 lines). All verified.

| Part | Today | Against the rules |
|---|---|---|
| Tabs | Details, Policies, Devices (`:91-97`), in the hash through `useHashTab` (`:117`, `:119-122`) | Rule 12 passes. Rule 13: no Overview; Details first |
| Tab strip | A hand-written vertical `<nav>` of buttons (`:485-511`). No `role="tablist"`, so `no-handwritten-tablist` cannot see it | Rule 13: not `OverflowTabs` |
| Status chip | Always "Active": `site.status` has no column behind it (`db/schema/orgs.ts:352-381`) and the badge falls back to active (`:396`) | A state that cannot change |
| Organization name | Fetched from `GET /orgs/organizations/:id` (`:184-195`), which is partner or system scope (`routes/orgs.ts:2604`). Shown, and linked to `/organizations/<id>`, only when that read succeeds (`:438-450`) | An organization user sees no organization name. No `ScopeBadge` (rule 10) |
| Contacts link | "All contacts" goes to `/settings/organizations/<id>#contacts` (`:610-616`) | Leads to the organization settings page (`pages/settings/organizations/[id].astro`); whether organization users can use it was not checked |
| Details | 11 fields, one Save through `runAction` (`:515-662`, `:263-283`) | Settings rule 7 passes. A full-page form is right under rule 14 |
| Policies | Hand-written `<table>` of site-level assignments (`:683-734`), names linked (`:697-701`), a remove button (`:721-727`), a quick-assign form (`:739-780`). Reads `GET /configuration-policies/assignments/target?level=site` (`:207`) | Only assignments made **at the site**, not partner, organization or group assignments that reach its devices. Rows have no row menu (rule 3) |
| Policy picker | `GET /configuration-policies?status=active` with no `orgIdOverride` (`:224`), so it follows the header switcher | What the API returns when the switcher points elsewhere: not checked |
| Devices | A count (`:788-790`) and "View all" (`:399`, `:794-802`) | Rule 5: the org record mounts the list instead |
| Networks, software, alerts, monitors, tickets, custom fields | Nothing | Rule 13 fails for each |

**Other editors of the same site.** `SitesPage.tsx:101` and `OrgSitesTab.tsx:62` open the shared edit modal
(`useSiteCrud`, `SiteModals`). So the site's fields are edited in three places today.

**Five states (rule 15).** Loading is a hand-drawn spinner (`:357-366`). A failed load and a missing site show the
same red box with "Back to sites" and no retry (`:368-394`). A 403 is not told apart: `fetchSite` throws one message
for any non-OK response (`:179`). Organization required does not apply to a record pinned by its id.

### 3.2 The organization record, for comparison

Verified.

- Tabs from a registry (`organizations/record/orgRecordTabs.ts:13-24`), each with a permission entry (`:51`),
  filtered by `visibleTabs` without reordering (`:122`); the tab and nested list state are in the hash
  (`tabFromHash`, `:106`; `OrganizationRecordPage.tsx:227`); `OverflowTabs` (`:459`).
- Reads are pinned to the record's organization, by three means: `makeOrgFetch` for the record's own reads
  (`orgRecordFetch.ts:93-98`), an explicit `orgIdOverride` in the Sites tab (`settings/useSiteCrud.ts:157-160`),
  and an explicit `scope.orgIds` in the device list body with injection skipped (`lib/deviceList/deviceListClient.ts:64`,
  `:163`).
- Overview: a fleet strip from `GET /orgs/organizations/:id/summary` (`services/orgSummary.ts:124-176`) linking to
  the Devices tab, `/alerts?orgId=` and the Tickets tab (`OrgOverviewTab.tsx:239-288`). An unreadable section is
  absent, not zero (`orgRecordFetch.ts:54-55`).
- Devices tab: `PinnedDeviceList` with `hashPrefix: 'devices'` (`OrgDevicesTab.tsx:44-71`), so its list state is
  `#devices&devices.filters=…` (`shared/list/useListHashState.ts:72-83`).
- **It lacks:** configuration policies, networks, software, monitors, scripts or automations, custom fields.

One layout shape fits both records (header, `OverflowTabs`, permission-gated tab registry, Overview strip). The
contents and audiences differ: the org record is partner-only; the site record must work for organization users.

### 3.3 The destinations

"Moves the switcher" means the link changes the global working organization, which persists for every page
opened after. Verified unless marked.

| # | Destination (route) | Organization from a link | Site from a link | API takes a site filter |
|---|---|---|---|---|
| 1 | Devices (`/devices`) | Yes: `#orgId=`, read once, moves the switcher silently (`devices/orgHash.ts:43-55`) | Yes: `#filters=` with `siteId equals` (`contracts/deviceCoverageLinks.ts:14-21`); that link sets `cls: 'agent'` (`:18`) | Yes: filter `siteId` and `scope.siteIds` (`routes/devices/query.ts:11`); network and manual classes filter by site too (`services/deviceListQuery/classes.ts:102`, `:119`, `:182-190`) |
| 2 | Configuration policies | Yes: `#org=`, page-local (`configurationPolicies/policyListQuery.ts:83-95`) | No (`policyListQuery.ts:63-70`) | List: no (`packages/shared/src/validators/index.ts:1171-1182`). Site assignments: `GET /configuration-policies/assignments/target` (`routes/configurationPolicies/assignments.ts:264-268`) |
| 3 | Discovered assets (`/discovery#assets`) | No: switcher only (reported). With All organizations, Discovery shows its organization prompt (`discovery/DiscoveryPage.tsx:770-774`) | No | Yes: `siteId` (`routes/discovery.ts:517-519`, `:1489-1493`) |
| 4 | Network map (`/discovery#topology/site/<id>`) | **Only from one selected organization.** `TopologyEntry` switches to the site's owner (`topology/TopologyEntry.tsx:71-83`), but it mounts inside the gate (`DiscoveryPage.tsx:823-825`); with All organizations the prompt renders first (`:772-773`) | Yes (`topology/topologyHash.ts:16`) | n/a |
| 5 | Network changes (`/discovery#changes`) | No | Dropdown only, not in the hash (`discovery/NetworkChangesPanel.tsx:45-49`) | Yes (`routes/networkChanges.ts:27`) |
| 6 | Network baselines (`/discovery#baselines`) | No | No: `currentSiteId={null}` (`DiscoveryPage.tsx:853`) | Yes (`routes/networkBaselines.ts:54`) |
| 7 | Network monitoring (`/monitoring`) | No | No | No (`routes/monitoring.ts:87-90`; `routes/monitors.ts:215-222`) |
| 8 | Printers (`/monitoring/printers`) | No | Yes: `#supplies&site=<id>` (`monitoring/printers/printersHash.ts:1-4`, parsed `:47-54`), filtered in the browser | Yes (`routes/monitoringPrinters.ts:40-41`); the page does not send it (reported) |
| 9 | Software inventory | No | No: `#inventory&app=&vendor=` only (`software/SoftwareInventory.tsx:103-120`) | No (`routes/softwareInventory.ts:36-43`) |
| 10 | Alerts (`/alerts`) | Yes: `?orgId=`, a toasted switch (`hooks/useOrgIdParamSwitch.ts:35-58`), Alerts only (`alerts/AlertsPage.tsx:261`) | No: `status`, `severity`, `hideAiNoise` (`alerts/alertsHash.ts:14-18`). The page applies only the first hash status (`AlertsPage.tsx:223`). The filter bar can say `siteId` (`filters/filterFields.ts:105`) but lives in memory (`AlertsPage.tsx:174`) | Not directly: `deviceFilter` can carry `siteId` (`routes/alerts/schemas.ts:71-82`), inferred to miss alerts owned by a topology site. An owning-site expression exists (`routes/alerts/helpers.ts:81-83`) |
| 11 | Monitor definitions (`/alerts/monitors`) | No explicit filter: the list returns every definition the caller can access plus partner-wide ones (`services/monitors/monitorService.ts:80-88`, `:346-366`) | No | No (`routes/monitorDefinitions.ts:112-115`) |
| 12 | Tickets (`/tickets`) | No: switcher only (reported) | No | No. Tickets carry `device_id`, no `site_id` (`db/schema/portal.ts:309`) |
| 13 | Scripts (`/scripts`) | n/a: catalog page (reported) | No | No: a run takes `deviceIds` or a group `target` (`services/scriptRunRequest.ts:23-41`) |
| 14 | Automations, Flows (`/jobs`, `/flows`) | No: switcher only (reported) | No | No list filter. A Job can target a site with a simple `site` condition (`automations/AutomationForm.tsx:105`, `:746`; evaluated at `services/automationRuntime.ts:1061-1062`); a flow only through a `siteId` condition in its filter JSON (reported) |
| 15 | Patches (`/patches`) | No (reported) | The Compliance tab's embedded `DeviceListView` (`patches/PatchComplianceDeviceList.tsx:288-299`, prefix `devices`, `patches/patchesHash.ts:18`) takes `devices.filters` with a site condition; its summary strip does not (`:91-104`) | List: no (reported) |
| 16 | Custom fields | n/a | n/a | No site or org values exist; definitions have owner columns only (`db/schema/customFields.ts:33-49`, reported). #3843 not built |

Four organization transports exist (`#orgId=`, `?orgId=`, `#org=`, derive-from-site), and of the destination
pages only Configuration policies pins its reads to an organization other than the switcher's (text search for
`orgIdOverride`/`skipOrgIdInjection` across the destination components). There is no global site selection: it
was removed in #2595 (`stores/orgStore.ts:422-426`) and the #6720 spec kept it out (its §4.5).

### 3.4 Other facts the design uses

- **What #6720 shipped (#9791).** Sites under Fleet Management (`layout/Sidebar.tsx:402`), the `/settings/sites`
  list, `routeScope` org-or-all for both site paths (`lib/routeScope.ts:175-178`), the site device count helper
  (`routes/orgs.ts:3714-3722`, exposed under `sites:read` alone), `EntityLink` mapping `site` (`shared/EntityLink.tsx:9`).
- **Device populations.** The site count helper excludes ephemeral, parked and decommissioned devices
  (`routes/orgs.ts:3434-3438`), as the device list's agent scope does (`services/deviceListQuery/scope.ts:44-48`).
  The org summary excludes only decommissioned (`services/orgSummary.ts:128-139`).
- **Alerts populations.** "Open" in the org summary is `active` or `acknowledged` (`orgSummary.ts:150`). With no
  status, the list returns everything but `dismissed` (`routes/alerts/alerts.ts:340-347`). The rows join devices on
  id and organization (`:478`); the total joins on id only, and only for a restricted caller (`:436-438`).
- **The palette** searches devices, scripts, alerts, pages and settings (`layout/CommandPalette.tsx:37`; `GET /search`,
  `routes/search.ts:7`). It finds the Sites page by name and synonyms (`lib/paletteIndex.ts:45`). It offers
  recently visited records, sites and organizations included, matched by title (`CommandPalette.tsx:542-571`,
  `:702-707`; site paths recognised in `stores/recentsStore.ts:175-179`). It has no server search for a site or an
  organization by name. Tabs are indexed only for Partner Settings (`lib/paletteIndex.ts:180-194`); no record's
  tabs, the organization record's included, are in the index.
- **Site restriction on reads.** Discovery assets (`routes/discovery.ts:1489-1494`), alerts
  (`routes/alerts/helpers.ts:65-72`) and software inventory (`services/softwareInventoryReads.ts:132`, reported)
  narrow to allowed sites. Tickets narrow device-bound tickets and keep device-less ones visible
  (`routes/tickets/siteScope.ts:110-129`).
- **Shared list in a record.** `PinnedDeviceList` takes no `preset` (`devices/DevicesPage.tsx:337-342`);
  `DeviceListView` takes a locked `preset` shown as a chip (`devices/list/DeviceListView.tsx:154-164`).
- **Add device** opens with the organization's first site selected (`devices/AddDeviceModal.tsx:380`); it takes no
  site (`:175-178`).

## 4. Proposed design

### 4.1 Page type and skeleton

A **Record** (rule 13). It copies the organization record's pattern (tab registry with permissions, tab and nested
list state in the hash, every read pinned to the site's organization by `orgIdOverride` or an explicit scope). No
shared record shell is extracted: that is missing part 3 in ui-coherence section 7.

**Header.** Site name; a `ScopeBadge` with `orgId = site.orgId` and the organization name, which states the
record's audience (rule 10). The name comes from the org store's list, which an organization user can read
(§2), not from the partner-only organization read. For partner users the badge sits in an `EntityLink` to the
organization record; for organization users it is plain text, a documented exception because that record refuses
them. When `useOrgScope` resolves to another organization or to All, one muted line says "The header shows <X>;
this page shows <site>'s organization", as the org record does. While the scope is loading or failed, the line is
not drawn. **No status chip:** a site has no lifecycle status (§3.1). The rule 13 "status" slot is empty by design.
Actions: Send message (as today) and Edit (opens Details). Breadcrumb Sites → site. The "All contacts" link
renders only for partner users.

**Tabs.**

| Tab | Content | Gate (from the route) |
|---|---|---|
| Overview | Jump-off strip (§4.3); the site's facts read-only | `sites:read` |
| Devices | `PinnedDeviceList` with `hashPrefix: 'devices'` and a locked preset `siteId equals <site>`, chip "Site: <name>". All classes (the site filter applies to each, §3.3 row 1). Empty state Add device, shown with `organizations:write` (`OrgDevicesTab.tsx:40`), opening with this site selected (W1 adds a site to `AddDeviceModal`) | `devices:read` |
| Policies | Heading "Assigned at this site". Rows on the shared list: the name is an `EntityLink` (W1 adds a `policy` kind), with `ActionMenu` carrying Remove. Quick-assign form. A link "All policies for <organization>" to `/configuration-policies#org=<orgId>` | Read `devices:read` (`assignments.ts:41`, `:268`). Assign and Remove shown only with `devices:write`; both also require MFA and the policy ownership and target checks (`assignments.ts:42`, `:69-87`, `:193-211`), whose refusals surface through `runAction` |
| Details | Today's form, one Save | Save shown with `sites:write`; the route also requires MFA (`routes/orgs.ts:3725`) |

**One editor.** The Sites list and the org record's Sites tab route Edit to `/…/sites/<id>#details` instead of
the modal. Add and Delete stay in their lists. The edit modal remains for Add only.

### 4.2 Each destination

Rule 7: no new data page. "Networks" in the issue means the Discovery tabs; network monitoring is deferred (§6).

| Destination | Treatment | Wave |
|---|---|---|
| Devices | **Mounted** (Devices tab) | W1 |
| Configuration policies | **Tab** (assigned at the site) + **link** (whole organization) | W1 |
| Network map | **Link**, after `useSiteFromHash` resolves the organization before Discovery's gate | W2 |
| Discovered assets, network changes | **Link** | W2 |
| Alerts | **Link**; site filter on the API, page and summary strip | W3a |
| Software inventory | **Link**; site filter on the API, page and application drawer | W3b |
| Printers | **Link**; the page sends `siteId` to the API instead of filtering in the browser | W4 |
| Network baselines | **Link**; the page passes the hash site to `NetworkBaselinesPanel` | W4 |
| Tickets | D9 | W1 (D) / W8 (B) |
| Scripts, automations | D8: run a script from the Devices tab's bulk bar | W1 |
| Network monitoring, monitor definitions, patches | **Deferred** (§6) | — |
| Custom fields | D7 | W10, blocked by #3843 |

A link whose destination cannot honour the site is not drawn.

### 4.3 The jump-off strip

One component, `RecordJumpOffs` in `components/shared/`, used by the site Overview and in W6 by the org Overview.
Each entry has a label, an optional count, an href and a permission. It renders the `StatContainer` tile style
(`OrgOverviewTab.tsx:141-171`). An entry without its permission is absent. Every href comes from
`lib/siteLinks.ts`, one function per destination returning `null` for a non-uuid id.

### 4.4 How the site and organization travel (D4 option A, D11 option A)

- **Grammar per destination, in the parser each page already uses:**

| Destination | Hash | Parser change |
|---|---|---|
| Devices tab (in the record) | `#devices&devices.filters=<site preset>` | none (`useListHashState.ts:72-83`) |
| Network map | `#topology/site/<id>` | none (`topologyHash.ts:16`) |
| Discovered assets | `#assets/site/<id>` | Discovery's tab parser already ignores segments after `/` (`DiscoveryPage.tsx:295`); W2 reads `site/<id>` for `assets`, `changes`, `baselines` in the topology style |
| Network changes | `#changes/site/<id>` | as above; the dropdown seeds from and writes to the hash |
| Network baselines | `#baselines/site/<id>` | as above (W4) |
| Printers | `#supplies&site=<id>` | none (`printersHash.ts:53`) |
| Alerts | `#status=active,acknowledged&site=<id>` | add `site` to `parseAlertsHash`; the page applies every hash status, not the first (`AlertsPage.tsx:223`) |
| Software inventory | `#inventory&site=<id>` | add `site` beside `app` and `vendor` |

- **`useSiteFromHash`** (W2) reads the page's site key **before the page's first data read and before any
  organization gate**, including Discovery's. It resolves the site with `GET /orgs/sites/:id` (which applies
  organization access and `canAccessSite`). On success, if the switcher points at another organization or at All,
  it switches to the site's organization with the toast `useOrgIdParamSwitch` shows (D11 A). Then the page reads.
- **Unreadable or unknown site.** The key is never dropped and the page never shows unfiltered rows. A 403 shows
  "You do not have access to this site"; a 404 or a non-uuid shows "This site was not found"; a network failure shows
  an error with Retry. No rows are read until the user removes the site chip.
- **Manual switch wins.** If the user changes the header organization while resolution is pending, the resolution
  is cancelled and its switch is not applied. If the user changes it after arrival to an organization that does
  not own the site, the site chip shows "Not in <organization>" and the page reads no rows until the chip is
  removed.
- **Conflicting keys.** A link never carries both `site=` and `orgId=`. If both appear, the site wins: it names
  exactly one organization.
- **Removing the chip** pushes the hash without the site key. The page then shows the current organization's whole
  list. **Back** restores the hash with the site, and the filter with it. Back from the destination returns to the
  record, which renders from its own pinned reads whatever the switcher says.
- **No selected site beside the selected organization** (D4 B rejected). The organization stays switched; the site
  lives in the hash of the page that honours it.

Producer tests (`lib/siteLinks.test.ts`) feed each href to the destination's real parser and assert the site and
tab, then reload (same view) and Back (previous view).

### 4.5 Record URL and hash

- Record tabs: `#overview`, `#devices`, `#policies`, `#details`, with nested list keys as above. The old `#details`,
  `#policies`, `#devices` keep working.
- The URL is D5. If it moves, these name the path today and move with it: `EntityLink`, `SitesPage`,
  `OrgSitesTab`, `SiteDetailPage`, `Sidebar`, `settingsCatalog`, `paletteIndex`, `stores/recentsStore.ts:179`, the
  astro page, `apps/docs/src/content/docs/reference/organizations-and-sites.mdx` and
  `apps/api/src/data/docsIndex.json` (text search, verified).

### 4.6 The states

| State | Shown |
|---|---|
| Loading | Skeleton header and tabs, `aria-busy` |
| Error | Centred card with Retry |
| No permission | 403 on the site read, outside the organization or the allowlist (an empty allowlist included): "You do not have access to this site", link to Sites |
| Not found | 404 or a non-uuid id: its own card, link to Sites |
| Partial failure | One summary section or one tab read fails: that tile or panel says "Could not load" with its own Retry; the rest of the record stays. Distinct from empty (a real zero, in words) and from forbidden (absent) |
| Empty | Per tab with `EmptyState`: no devices (Add device), nothing assigned at this site (Assign) |
| Organization required | Not applicable: a resolved site names its organization |

### 4.7 Counts on the jump-offs (D6 C, W5)

A count is drawn only when it equals the row total of the list its link opens, with that link's filters. Each
subcount has its own link. The aggregate is `GET /orgs/sites/:id/summary` (§5).

| Section | Population | Link | Gate |
|---|---|---|---|
| devices | All classes at the site: agents not ephemeral, not parked, not decommissioned (`scope.ts:44-48`); approved, unlinked network assets and non-retired, unlinked manual assets (`classes.ts:180-191`). Subcounts per class | Devices tab, per class `devices.class=<cls>` | `devices:read` |
| alerts | `status IN (active, acknowledged)`, owning site = this site (`coalesce(topology_site_id, devices.site_id)`), devices joined on id **and** organization as the rows are (`alerts.ts:478`). Subcounts critical and high | `#status=active,acknowledged&site=<id>`, plus `&severity=` per subcount | `alerts:read` |
| discoveredAssets | The conditions `GET /discovery/assets` applies with only `siteId` set; W5 extracts them into one helper both use | `#assets/site/<id>` | `devices:read` (`routes/discovery.ts:78-81`) |
| policies | Site-level assignments after the same legibility filter the tab uses (`assignments.ts:36`, `:273-313`) | Policies tab | `devices:read` |

Software, printers, network changes and baselines are links without counts. W3a's site filter covers the alert
summary strip (`GET /alerts/summary`, `AlertsPage.tsx:356`), and W3b's covers the application drawer
(`software/DeviceDrawer.tsx:62`), so the numbers on those pages agree with the link. The site GET keeps its
`deviceCount` under `sites:read` (§3.4); the summary's device section needs `devices:read`.

### 4.8 The palette

The Sites page is found by name and synonyms; a visited site is found again from Recent (§3.4). Rule 11 asks for
each tab to be found by name. No record's tabs are indexed today, the organization record's included; the only tab
precedent is Partner Settings, which has fixed URLs. That is a gap, not an exemption. W7 closes it: a site (and
then an organization) becomes a search result (D10), and each result offers its record's tabs as sub-results
("<site> · Devices", "<site> · Policies").

### 4.9 What the organization record gets (W6)

Its Overview gains `RecordJumpOffs` entries: configuration policies (`#org=<id>`, works today), software inventory,
discovered assets and network map, each through the same organization switch. Alerts keeps `?orgId=`. No new tabs.

## 5. Tenancy and data model impact

- **No new table, column or migration.** Cascade and export registries are untouched.
- **New read `GET /orgs/sites/:id/summary`** (W5) on `orgRoutes`. Request DB context under RLS. Scope
  `organization`, `partner`, `system`; `sites:read`. Non-uuid or missing → 404. `ensureOrgAccess(site.orgId)` and
  `canAccessSite` as `routes/orgs.ts:3704-3712` → 403. Every aggregate is constrained to `org_id = site.orgId` and
  `site_id = site.id`, and keeps the visibility predicates of the list it mirrors (assignment legibility, alert
  owning site, the discovery list's own conditions). Sections are computed only with their permission and omitted otherwise.
- **New optional site params:** `siteId` on `GET /alerts`, `GET /alerts/summary` (W3a), `GET /software-inventory`
  and `GET /software-inventory/:name/devices` (W3b). Each 403s when `siteId` is outside `allowedSiteIds`, as
  `routes/discovery.ts:1489-1492` does, and keeps the existing allowlist narrowing when absent. Alerts use the
  owning-site expression with the organization-qualified device join in rows and total alike.
- Each new filter path falls under `site-scope-coverage.integration.test.ts` and the route scanner
  (`__tests__/helpers/routeScan.ts`).
- Nothing configurable is added, so partner-wide-first does not apply.

## 6. Out of scope

| Excluded | Owner |
|---|---|
| Custom field values on sites and organizations | #3843 (W10 waits on it) |
| Network monitoring and monitor definitions by site | new issue, filed at approval |
| Patches by site (summary strip) | new issue if requested |
| "What runs on this site" (inherited policies, Jobs with a `site` condition, group targets) | follow-up issue (D8) |
| Effective policy coverage per site | follow-up issue (D12) |
| A site column on tickets | D9 option C, its own issue if chosen |
| A shared record shell | ui-coherence section 7, missing part 3 |
| Saved sets other than device groups | #13117 |
| Unifying the organization transports app-wide | follow-up |
| Portal and mobile | ui-coherence D7 |

## 7. Open Decisions

**D1. Tabs, a summary strip, or both?**
- A. Tabs only. Cost: a tab per destination needs a new list (rule 7) or holds only a link.
- B. Strip only. Cost: the device list stays one click away, against rule 5.
- C. Both: tabs for what the record owns or mounts, jump-offs on Overview. Cost: two places to look.
- **Recommend C.** It matches the organization record.
- Quorum: Codex agrees.

**D2. Site record only, or both records?**
- A. Site only. Cost: the org record keeps its gaps.
- B. Both at once. Cost: a larger first wave.
- C. Site first, org record later with the same `RecordJumpOffs`. Cost: one release where the site links more.
- **Recommend C.** Ships the ask first and shares the component.
- Quorum: Codex agrees.

**D3. Links or mounted lists?**
- A. Links everywhere. Cost: Devices regresses from the org record.
- B. Mount every destination. Cost: only devices have a shared list preset; rule 7 forbids the rest.
- C. Mount Devices, keep Policies, link the rest.
- **Recommend C.**
- Quorum: Codex agrees.

**D4. How do the site and organization travel?**
- A. A site key per link in each page's own grammar; `useSiteFromHash` resolves the site before the first read and
  before any organization gate, switches to its organization, and shows a no-access, not-found or error state for
  an unresolvable site with no rows until the chip is removed; a manual switch cancels a pending resolution
  (§4.4). These safeguards are part of A, not optional. Cost: one hook and a parser change per page.
- B. A selected site in the org store. Cost: reverses #2595; pages that cannot filter by site would show
  organization-wide data under a site label.
- C. Switch on click only, site in the hash. Cost: a new tab or pasted link opens in the last organization.
- **Recommend A.**
- Quorum: Codex agrees, with the safeguards now folded in.

**D5. Keep `/settings/sites/[id]` or move?**
- A. Keep. Cost: a record stays under Settings and inherits settings-page PR rules.
- B. Move to `/sites/[id]` and `/sites`, redirects keeping the hash, as the last wave. Cost: eleven references
  (§4.5) including `stores/recentsStore.ts`, whose pattern must move or new visits become generic recent pages;
  route scope, nav and palette registries; redirect tests. Reverses the #6720 spec.
- C. `/organizations/[orgId]/sites/[id]`. Cost: links holding only a site id must look up its organization.
- **Recommend B, as the last wave.** The organization record made the same move out of Settings.
- Quorum: Codex disagrees — A: Fleet Management already gives sites the object-based nav home rule 11 asks for,
  so the move costs work and redirects for no gain a user can see.

**D6. Counts on the jump-offs?**
- A. None. Cost: Overview does not say what needs attention.
- B. One request per destination. Cost: up to six requests, and most cannot filter by site today.
- C. One `GET /orgs/sites/:id/summary`, sections per permission, each count equal to its link's row total (§4.7).
- **Recommend C, shipped after the links (W5).**
- Quorum: Codex agrees, later.

**D7. Custom fields before #3843?**
- A. Hidden until site values exist. Cost: S2's last check waits.
- B. A placeholder. Cost: a control that leads nowhere.
- C. The site's devices' custom fields. Cost: a different thing under the same name.
- **Recommend A.** W10 owns the check once #3843 lands.
- Quorum: Codex agrees.

**D8. "Scripts or automations that target it"?**
- A. Present the Policies tab as what runs here. Cost: incomplete. It omits inherited policies, Jobs that target the
  site with a `site` condition (`AutomationForm.tsx:105`), and group targets.
- B. Search automation and flow targets for the site. Cost: misses `all`, organization-wide filters and groups; a
  jsonb query per list.
- C. Run a script on this site's devices from the Devices tab's bulk bar now; file "what runs on this site"
  (inherited policies, Jobs with a site condition, group targets) as a follow-up.
- **Recommend C.** It ships the action without claiming an answer the data cannot give yet.
- Quorum: Codex agrees (its pick).

**D9. Tickets for a site?**
- A. Nothing from the site. Cost: organization users have no ticket path; rule 10 debt.
- B. "Tickets on this site's devices": `siteId` on `GET /tickets`, membership by the device's current site, labelled
  so. Cost: device-less tickets never appear.
- C. A `site_id` on tickets. Cost: a column, backfill, export classification, UI.
- D. A link to the organization's tickets, labelled with the organization: works today for organization users (the
  queue follows the switcher); partner users get the org record's Tickets tab.
- **Recommend D now, then B as its own wave (W8).**
- Quorum: Codex disagrees — B: A leaves organization users without a ticket path; label it "Tickets on this site's
  devices" with membership by current device location.

**D10. Sites and organizations as palette results?**
- A. No. Cost: the starting point is two steps away.
- B. Sites in `GET /search`, with organization access, `allowedSiteIds`, organization labels.
- C. B, then organizations for callers who can open them.
- **Recommend C**, each its own wave.
- Quorum: Codex agrees.

**D11. Arriving with a site key while the header shows another organization or All?**
- A. Switch the header to the site's organization with the existing toast.
- B. Leave the header; pin this page's reads, pickers and bulk actions to the site's organization and show the
  mismatch. Cost: of the destinations, only Configuration policies pins its reads today (§3.3); Discovery, Alerts,
  Software inventory and Printers read through the switcher (no org override found in their components), and
  Discovery gates on it (`DiscoveryPage.tsx:772`). Each would need every read, picker and bulk action threaded.
- C. A for a specific organization, B for All. Cost: B's cost for the All case.
- **Recommend A.** The code is built around the switcher; A needs one hook and leaves no mismatch to explain.
- Quorum: Codex disagrees — B: keep the record and destination pinned without silently changing the header.

**D12. What does the Policies tab mean?**
- A. Direct site-level assignments, labelled "Assigned at this site", plus the organization link.
- B. Effective coverage: partner, organization, site and group assignments that reach the site's devices, read-only
  with the level. Cost: the only effective read is per device (`routes/configurationPolicies/resolution.ts:104`).
- C. A now, B as a follow-up.
- **Recommend C.** No per-site effective read exists to make B cheap.
- Quorum: Codex raised the question without a pick; its D8 reasoning (direct assignments omit inherited policies)
  is met by A's label.

## 8. Test and rollout notes

### 8.1 Guard baselines

- `no-new-device-tables`: no change; the Devices tab mounts `PinnedDeviceList`, the policy rows move onto the
  shared list. Keep `/devices?` request strings out of any file that still draws a `<table`.
- `no-handwritten-tablist`, `no-fixed-inset-overlay`, `no-window-confirm`, `no-locale-date-time`: no site file is in
  them; none may join.
- `no-orphan-pages` and `settingsPageRegistry.test.ts`: change only with D5 B.
- `no-new-fetch-all-devices`: untouched.

### 8.2 Suites

- Web: tab and state tests (§4.6), producer-parser tests with reload and Back (§4.4), `useSiteFromHash` (same
  organization; other organization; All; 403; 404; network failure; manual switch during resolution).
- API (W3a, W3b, W5): route tests, `siteId` 403 outside the allowlist, section omission per permission. An RLS
  integration test with two partners, two sites in one organization, and a site-restricted user. These run under
  **Integration Tests**, not Test API (`docs/agents/testing.md`). No cascade or export suite applies.

### 8.3 PR statement each implementing PR carries

Page type Record (rule 13) and why each destination is a link (rule 7, §4.2). Shared parts: list and paging
(`PinnedDeviceList`/`DeviceListView`, `ListPager`), filter (the shared catalog via the preset), selection and bulk
bar (`BulkBar` through `DeviceListView`; none on the policy rows, which have no bulk action), row actions
(`RowActions`/`ActionMenu`), overlay (`ConfirmDialog` for Remove only if the policy's own assignment list confirms removal; which it does was not checked), states
(`EmptyState`, `ListStates`), tabs (`OverflowTabs`), links (`EntityLink`), mutations (`runAction`). Count of
hand-written tables, overlays, tab strips, search boxes and local formatters added: zero. New nouns: none. Settings
rule 9: no setting added; site fields go from three editors to one.

### 8.4 Overlap with work in flight

- **PR #14447** edits `devices/DevicesPage.tsx` (exports `PinnedDeviceList`), `DeviceListView.tsx`,
  `list/legacyHash.ts`, `filterUrl.ts`. **W1 starts after it merges.**
- **PR #14439** and **wave #13841** touch policy feature tabs, run history, the flow form and the `policies` and
  `scripts` locales. No overlap; strings here go in `settings`.

### 8.5 Waves (each ships alone)

| Wave | Content | After |
|---|---|---|
| W1 | Record skeleton, header (`ScopeBadge`), Devices tab, Policies (assigned at this site, row menu, org link), Details, states, one editor, Add device with the site, tickets link (D9 D), `lib/siteLinks.ts` with producer-parser tests. No network map link | #14447 |
| W2 | `useSiteFromHash` resolving before Discovery's gate; network map, discovered assets, network changes | W1 |
| W3a | Alerts by site: API, page hash, summary strip, jump-off | W2 |
| W3b | Software inventory by site: API, page hash, drawer, jump-off | W2 |
| W4 | Printers sends `siteId`; network baselines by site | W2 |
| W5 | Summary endpoint and counts | W2, W3a |
| W6 | Organization record jump-offs | W2 |
| W7 | Palette: sites with their tabs, then organizations | — |
| W8 | Tickets on this site's devices (D9 B) | W1 |
| W9 | URL move, only if D5 is B, last | all above |
| W10 | Site custom field values on the record | #3843 |

## 9. Acceptance: scenario S2 as browser checks

**Matrix.** Run each check: (a) partner user, All organizations selected; (b) partner user, another organization
selected; (c) organization user restricted to one site; (d) the jump-off pasted into a new tab; then reload, and
Back. Count parity uses two sites in one organization and a second partner.

1. Devices tab lists only this site's devices, all classes, with the bulk bar; reload keeps tab and filter.
2. Policies shows "Assigned at this site", each name a link with a row menu; "All policies for <organization>"
   opens Configuration policies on that organization.
3. Network map opens on this site, the header on the site's organization, in (a) as well as (b).
4. Discovered assets and network changes open filtered to this site, with a removable chip; removing it shows the
   organization's list; Back restores the chip.
5. Alerts opens on open alerts at this site, the summary strip agreeing (W3a).
6. Software inventory opens filtered to this site, its drawer too (W3b).
7. Printers and network baselines open filtered to this site (W4).
8. Each Overview count equals the row total its link opens, for both sites, and the second partner's data never
   appears (W5).
9. Without `alerts:read` there is no Alerts entry; without `devices:read` no Devices tab, no Policies tab and no
   device count; without `devices:write` no Assign or Remove. Nothing is disabled without a reason.
10. User (c) opening a site outside their list sees the no-permission card; a link naming that site shows the
    no-access state on the destination, with no rows.
11. In (d) the destination lands on the site's organization with a toast, never on the other organization's rows.
12. Custom fields: blocked by #3843 (W10). Recorded as not passing.
