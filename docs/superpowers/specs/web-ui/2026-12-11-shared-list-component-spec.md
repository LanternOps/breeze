---
title: One list component, Devices first
status: Draft, awaiting owner review (Open Decisions in §8)
date: 2026-12-11
issues: "#13124 (this spec)"
epics: "#13119 (act on devices where you find them), #13118 (usability priority 1)"
related: "#13115, #7947, #8959, #13138, #13139, #13117 (device groups absorb saved filters, approved), #13116, #3612, #6721"
---

# One list component, Devices first

Evidence labels:

- **verified**: the author re-read the code at `origin/main` `49f8db3f43` (2026-12-11), cited as `path:line`.
- **reported**: an exploration pass cited `path:line` and the author did not re-read it.
- **inferred**: a conclusion drawn from verified or reported facts, not observed running.

Web paths are relative to `apps/web/src/` and API paths to `apps/api/src/`, unless they start with
`apps/`, `packages/` or `docs/`.

**Binding rules.** `docs/agents/ui-coherence.md`: rules 1 (one object, one view), 3 (an object carries
its actions), 5 (act on the set you see), 6 (one filter language), 10 (the customer is the spine), 12
(state lives in the URL), 13 (list skeleton; server paging), 15 (five states), and decisions D1 (row
menu plus at most one inline action), D2 (numbered pages, page size, total), D3 and D4 (hash, not query
string). This spec is "missing part 1" in section 7 of that document. How it looks is set by
`apps/web/DESIGN.md` (Tables; Dialogs, Drawers & Menus; density).

**Advisor quorum.** The author's positions went to an independent `codex exec` review (read-only,
`xhigh`). §10 lists where it agreed, what it changed, and where it disagreed. Every disagreement is an
Open Decision in §8. None is resolved silently.

---

## 1. Problem

The issue (#13124) quotes an MSP running Breeze in production: "It's standardizing how we present data,
how we filter data, what search options are available, and not having lots of different ways to do
things." The example is Software Inventory. The device list for one application "is completely
different to the other view that I get in Devices", so nothing on it can be selected or run (#13115).

### 1.1 What the Devices list is built from today

The Devices list is the only list with the full set of parts: filter bar, groups menu, selection, bulk
bar, row menu, column choice, CSV export. All of them are inside two files that no other page can
reuse.

- **Size and coupling.** `components/devices/DeviceList.tsx` has 4,243 lines and `DevicesPage.tsx` has
  3,171 (verified, `wc -l`). Bulk gating sits in `DeviceList` and the real validation and dialogs sit
  in `DevicesPage` (`DevicesPage.tsx:1690-1830`, reported). Action names are bare strings shared by
  both. The list reads global stores directly: `useOrgStore` (`DeviceList.tsx:1592`), custom field
  definitions (`:1083`), `usePermissions` (`:1012`), feature flags (`:999`) (reported).
- **It downloads the whole fleet.** `fetchAllDevices` walks `GET /devices` 200 rows at a time, up to 200
  pages, which is 40,000 devices (`lib/devicesFetch.ts:29,35`, verified). The page then sorts, slices and
  counts in the browser (`DeviceList.tsx:1352-1408`, reported). `pageSizePreference.ts:7-9` says so
  outright (verified). Rule 13 requires server paging for any list that can exceed one page.
- **Filters are a hybrid.** The condition group goes to `POST /filters/preview {idsOnly:true}`, which
  returns every matching id with no cap (`routes/filters.ts:309-345`, verified). The browser intersects
  that set with the downloaded rows (`DeviceList.tsx:1263`, reported). On this page, search and the VPN
  facet run in the browser (reported), over hostname, display name, serial, asset tag, last user and LAN
  and WAN IP (`components/devices/mergedListFilter.ts:324-335`, reported by the review). The server
  can already search, but only hostname and display name, by substring `ILIKE`
  (`routes/devices/searchFilter.ts:12-15`, reported).
- **Its own table.** `DeviceList.tsx:3589-3590` is a hand-written `<div className="overflow-x-auto"><table>`
  (verified). It imports none of `ResponsiveTable`, `SortableTh`, `EmptyState` or `ActionMenu`
  (reported). Its sortable header is a local helper (`:1724-1749`, reported), and the row menu is a
  hand-written portalled kebab (`:3820-3873`, reported). Below `sm` there is no card layout in table mode
  (reported).
- **Columns.** 44 column ids in `columnVisibility.ts:9-66`, 11 on by default (reported). The choice is
  stored in `localStorage` under `breeze.devices.columns` (`columnVisibility.ts:206`, verified), with page
  size under `breeze.devices.pageSize` (`pageSizePreference.ts:14`, verified). Custom-field columns sit on
  a separate path and cannot be sorted (reported).
- **Selection.** A `Set` of ids local to `DeviceList` (`:1124`, reported). "Select all" covers the page.
  There is no "select all matching" across pages (inferred: no control exists in the bulk bar markup).
- **State.** `#filtersV2`, `#sort`, `#deviceClass` and `#orgId` are in the hash. The page number, the
  search text, the VPN facet and the grid/table mode are in memory and lost on reload (reported). That
  breaks rule 12.
- **States.** Loading, error with retry, 403 and empty are drawn inline in `DevicesPage`
  (`:2467-2547`, `:2665`, `:2705`, reported). None uses `shared/EmptyState.tsx`.
- **Accessibility.** No `aria-live` region, so the selection count is never announced. Every row is its
  own tab stop (`DeviceList.tsx:3655-3668`, reported).
- **One other caller.** `components/organizations/record/OrgDevicesTab.tsx` mounts `DeviceList` with
  `forceSingleOrg` and `ORG_TAB_COLUMN_PRESET` (verified via `OrgDevicesTab.test.tsx:4`).

### 1.2 Other lists that should move onto it

These four were read in full because they differ from Devices in ways the component must absorb.

| List | Data | Selection / actions | State | Gap against the rules |
|---|---|---|---|---|
| **Devices with one application** (Software Inventory drawer, `software/DeviceDrawer.tsx`) | `GET /software-inventory/:name/devices?limit=25&offset=` (`:29-40`); narrow rows `{deviceId, hostname, osType, osVersion, version, lastSeen}` (`services/softwareInventoryReads.ts:331-338`) | none; read-only | drawer open state in memory (`SoftwareInventory.tsx:96`) | 1, 3, 5, 6, 12, 15. A failed request shows "No devices found" because the catch sets `[]` (`DeviceDrawer.tsx:48-50`). All reported. |
| **Alerts** (`alerts/AlertsPage.tsx`, `AlertList.tsx`) | `GET /alerts?page&limit=25&…`, server-side filter and page (`AlertsPage.tsx:82-114`) | page-only selection, bulk dropdown (Ack/Resolve/Suppress/Dismiss); inline row buttons, no menu (`AlertList.tsx:528-599, 787-846`) | status, severity and open alert in hash; page, search and dates in memory | 3, 12, 13 (no column sort). Closest to the target shape. All reported. |
| **Scripts** (`scripts/ScriptList.tsx`) | `fetchAllScripts` loops every page of `GET /scripts` (`ScriptsPage.tsx:93-96`) | none; inline Run/Edit/Duplicate/Delete | none in hash | 5, 12, 13 (browser sort and slice). All reported. |
| **A device group's members** | org groups: no list; "View devices" opens `/devices` filtered by `groupId` (`devices/DeviceGroupsPage.tsx:991-999`). Partner groups: `PartnerGroupMembers` reads unpaged `GET /device-groups/:id/devices` (`PartnerGroupDetails.tsx:19-61`) | none; device names are plain text | none | 1, 2, 3, 5. Reported. |

The org-group case already works the way this spec wants: the members of a group are the Devices list
with a filter. That is the model for every device list (rule 7).

### 1.3 How many pages hand-write a table

Counted by text search in `apps/web/src`, excluding `*.test.*` and `__tests__` (reported; commands in
appendix A). These are upper bounds, not an audit.

- **273** `.tsx` files contain `<table`. 26 import `ResponsiveTable`, 4 import `SortableTh`, 3 import
  `ActionMenu`, 26 use `useHashState`. 28 have a checkbox-selection pattern next to the table.
- **About 80** of them show devices. 43 contain `hostname`. Matching case-insensitively adds 10
  (`deviceHostname`). Another 27 use only `deviceName`. A literal `hostname` search, as in the issue
  body, misses one-row-per-device tables such as `security/EncryptionPage.tsx`,
  `security/FirewallPage.tsx`, `security/PasswordPolicyPage.tsx` and `monitoring/MonitorDevicesTable.tsx`.

Grouped by what they need:

| Group | What it is | Files (examples; full list in appendix B) | Treatment |
|---|---|---|---|
| **A. Device lists** | one row per device, the device is the subject | `DeviceList`, `UnassignedDevicesPage`, `admin/QuarantinedDevices`, `PartnerGroupDetails`, `software/DeviceDrawer`, `remote/RemoteDeviceLauncherPage`, `DeviceLinkedProfilesTab` (7) | move onto `DeviceListView` |
| **B. One row per device, about one thing** | a device plus that page's status for it | `patches/PatchComplianceView`, `patches/VendorUpdatesView`, `onedrive/OneDriveFleetPage`, `security/{Encryption,Firewall,PasswordPolicy,Antivirus}Page`, `monitoring/MonitorDevicesTable`, `featureTabs/WakeStatusPanel`, `devices/FleetPostureReport` drill-down, `devices/time/DomainGroupView` (about 15) | move onto `DeviceListView` with a preset filter and a page projection (§3.6) |
| **C. Rows that mention a device** | the row is an event, run, check or finding | `scripts/ExecutionHistory`, `configurationPolicies/ComplianceStatusTab` (one row per device per check), `cisHardening/CisComplianceTab`, `software/ComplianceDashboard`, `discovery/NetworkChangesPanel`, `logs/LogSearch`, `remote/SessionHistory`, `alerts/AlertList`, `software/DeploymentProgress` (about 35) | not moved; the device cell becomes the standard `DeviceCell` (§3.11) |
| **D. Pickers, previews, single-device tools** | choosing devices, previewing an import, tools for one device | `filters/DeviceTargetSelector`, `endpointMessages/SendMessageDialog`, `devices/CustomFieldImportPreviewTable`, `devices/DeviceCompare`, `remote/ProcessManager`, `reports/ReportBuilder`, `billing/InvoiceLineDevices`, `discovery/DiscoveredAssetList` (about 25) | not moved (§6) |

Group membership is inferred from row keys, endpoints and context, not from running each page.

### 1.4 What the API offers a list today

- `GET /devices` (`routes/devices/core.ts:867`) supports cursor and offset paging. `limit` is silently
  clamped to 1,000 (`core.ts:883-886`, verified). Sort is whitelisted to `hostname`, `lastSeen` and
  `enrolled`, each backed by a keyset index (`routes/devices/cursor.ts:41-46`, verified;
  `migrations/2026-05-19-devices-cursor-keyset-indexes.sql`, reported). It takes `orgIds`, `siteIds`,
  `groupIds`, `status`, `osType`, `role` and `search`, but **no filter-condition group** (reported).
- `services/filterEngine.ts` already compiles a condition group to SQL (`buildGroupSQL`, `:744`,
  verified), including custom fields and software `EXISTS` subqueries (reported). Evaluation runs per org
  with a 500 ms statement timeout (`FILTER_QUERY_TIMEOUT_MS`, `:836`, verified). A multi-org form,
  `evaluateFilterInOrgs`, exists (`:1008`, verified) but the preview route loops orgs instead (reported).
- Every bulk endpoint takes an explicit id array. `POST /devices/bulk/commands` caps at 500
  (`routes/devices/schemas.ts:418-421`, verified), script execution at 500 (`services/scriptRunRequest.ts:33`,
  verified), site move at 100 (reported). Script execution also accepts a device-group target.
- Execution targets refuse filter conditions on values a device reports about itself: `hostname`,
  `tags`, every `software.*` field and others in the list at `filterEngine.ts:130-151` (verified), and
  `custom.*` through `isExecutionRefusedFilterField` (`:173-176`, reported). This
  matters for "select all matching" (§3.4).
- `users.preferences` is a jsonb column written through `PATCH /users/me` with a 64 KB cap and a shallow
  merge (reported). Its export policy is `excludedOpen` (`services/tenantExportPolicyRegistry.ts:1226`,
  verified).

## 2. Users and scope

- **Technician, one organization selected.** Finds a set of devices on any page (Devices, Software
  Inventory, a group, a compliance view), selects some or all of them, and runs the same bulk actions as
  on the Devices list, without leaving the page.
- **Technician, all organizations.** The same, across every organization they can access, with an
  Organization column (rule 10).
- **Read-only role.** Sees the same list. Actions they cannot run are absent from the bulk bar and row
  menu, not disabled (they never had them); actions the server would refuse for a specific row are
  disabled with a reason (rule 9).
- **Contributors and AI agents writing new pages.** Mount the component instead of writing a table. A
  guard test (§3.12) makes that the path of least resistance.

In scope: the component, the device preset, the list endpoint contract, a per-user home for list
preferences, the guard test, and the migration order for device lists. Out of scope: §6.

## 3. Proposed design

### 3.1 Shape: a generic core and a device preset

Two layers in `components/shared/list/`:

1. **`ObjectList<Row>`**, generic. It owns the table, sortable headers (`SortableTh`), the column
   registry and chooser, selection, the bulk bar slot, the row menu (`ActionMenu`) with one inline
   primary action, the numbered pager, the five states, the phone card layout and the hash codec. It
   knows nothing about devices.
2. **`DeviceListView`**, the device preset. It supplies the device column registry, the device action
   registry (shared with the row menu, the bulk bar and the device record page), the filter toolbar
   with the groups menu and "Save as group" from #13117, and the `POST /devices/query` data source
   (§3.2). The filter control is `DeviceFilterToolbar`, which the Devices page renders by default
   (`DevicesPage.tsx:2613`, verified). `filters/DeviceFilterBar.tsx` is the legacy fallback and does
   not spread to new lists.

A page mounts:

```tsx
<DeviceListView
  listId="software.app-devices"            // keys preferences and the hash namespace
  preset={{ filter: hasApp(name, version), label: t('…'), locked: true }}
  projections={['software']}               // page fields, §3.6
  extraColumns={[softwareVersionColumn]}
  defaultColumns={['hostname', 'organization', 'status', 'software.version', 'lastSeen']}
/>
```

The preset filter is ANDed with whatever the user adds in the filter bar and is shown as a chip they
cannot remove. Everything else (selection, bulk bar, row menu, column choice, paging, states, export,
"Open in Devices") comes with the component. That is #13124's ask: a device list anywhere has the same
filters, selection and actions as the Devices page because it *is* the Devices list with a preset.

Other objects (alerts, scripts, tickets) later get their own preset over the same core (§7, later
feature).

**Column definition.**

```ts
interface ListColumn<Row> {
  id: string;                    // stable; stored in preferences
  label: string;                 // i18n'd
  cell: (row: Row) => ReactNode;
  sortKey?: string;              // present only if the source can sort on it (§3.2)
  defaultVisible?: boolean;
  locked?: boolean;              // cannot be hidden (hostname)
  available?: (ctx: ListContext) => boolean | { reason: string };  // e.g. Organization only in fleet view
  card?: 'title' | 'subtitle' | 'field' | 'hidden';                // phone layout, §3.9
  align?: 'left' | 'right';
  exportValue?: (row: Row) => string | number | null;               // CSV
}
```

This reverses the comment in `shared/ResponsiveTable.tsx:21-25`, which rejected a column-config API
because 13 call sites were heterogeneous (verified). That reasoning holds for a layout primitive.
`ResponsiveTable` stays as one, and `ObjectList` renders through it. A list that must have the same
columns, the same chooser and the same export everywhere needs the columns as data.

**Row id.** `getRowId(row) => string`, required. For devices it is `${class}:${id}`, because network
and manual assets share the list with agents (OD-2) and their ids come from other tables. A device that appears
twice in a source (two versions of one application, §3.6) is one row with both values in its cell,
never two rows with the same id.

### 3.2 Data: the server sorts, filters and pages

`ObjectList` takes a **source**:

- `serverSource(query => Promise<Page<Row>>)`: the default, and required for any list that can exceed
  one page (rule 13).
- `staticSource(rows)`: allowed only for lists that are bounded by construction and below one page
  (a device's linked profiles, the four devices in a comparison). A `staticSource` with more rows than
  the page size logs a dev-mode warning.

**The device list endpoint.** One new endpoint replaces the fetch-all walk on every device list:

```
POST /devices/query
{
  scope:   { orgIds?: uuid[], siteIds?: uuid[], groupIds?: uuid[] },
  class:   'agent' | 'network' | 'manual' | 'all',          // OD-2
  filter?: FilterConditionGroup,                             // same schema as groups (#13117)
  search?: string,                                           // the §3.2 rule 4 fields
  sort:    { key: DeviceSortKey, dir: 'asc' | 'desc' },
  page:    number,  pageSize: 10 | 25 | 50 | 100 | 200,
  include?: Projection[],                                    // §3.6
  includeDecommissioned?: boolean
}
→ { data: DeviceSummary[], pagination: { page, pageSize, total }, appliedSort, evaluatedAt }
```

A companion endpoint resolves "select all matching" for one action (`/devices/query/targets` or
`/devices/query/prepare`, depending on OD-3).

Why `POST`: a condition group with software and custom-field conditions does not fit a query string,
and `/filters/preview` already set that precedent. Why a new endpoint and not more params on
`GET /devices`: `GET /devices` is a public API with cursor semantics that integrations use
(inferred from the cursor docs in `cursor.ts`); this endpoint is the list contract.

The contract every list endpoint meets, for devices and for later objects:

1. **Filter, search, sort and page in one statement across all organizations in scope**, under the
   caller's RLS context. The filter is compiled with `buildGroupSQL` into the `WHERE` clause, not
   resolved to an id set and intersected. The number of statements does not grow with the number of
   organizations (today's preview loops per org, `routes/filters.ts:315`, verified).
2. **The same exclusions as today.** Ephemeral (Quick Support) and parked devices are never listed;
   decommissioned devices only on request (`core.ts:909, 1003-1005`, reported). If W1 reuses
   `evaluateFilterInOrgs`, it adds the parked-device condition, which that function does not apply
   today (`filterEngine.ts:1023`, reported by the review), and a test that a parked device is never
   listed. The site allowlist is
   applied explicitly, and an empty allowlist means no rows, not all rows.
3. **Exact `total`** for the filtered set. Page and count are measured separately. If the count is
   too slow, the **client** reuses it across page turns of the same query for 30 seconds and asks for
   `includeTotal: false` meanwhile. The server keeps no count cache, so no cross-request state has to be
   keyed by actor, organizations and site allowlist.
4. **Search covers what the browser search covers today**: hostname, display name, serial, asset tag,
   last user, and LAN and WAN IP (`mergedListFilter.ts:324-335`, reported). W1 extends the server's
   existing `deviceSearchCondition` (`routes/devices/searchFilter.ts`) to that list rather than writing
   a second one. OD-9 sets how it is indexed.
5. **Sort keys are a whitelist**, each with a tie-breaker on `id` so pages are stable, and blanks last.
   Organization and Site sort by their displayed names. The default order stays today's natural order
   (display name, then hostname). Today every column the browser can sort is sortable
   (`DeviceList.tsx:1352-1392`, reported). W1 lists each of them and either gives it a server sort key
   with an index or a measured plan at 10,000 devices, or names it in the PR as losing sort. Nothing
   loses sort silently.
6. **Stable row shape.** `DeviceSummary` is one shape for every device list, in
   `packages/shared/src/types/`. It is the shape `GET /devices` returns today, trimmed to what list
   columns use. Page fields arrive under `projections.<name>`, never mixed into the summary. One row
   per device, always.
7. **Bounded.** `pageSize` at most 200. Filter depth, condition count and projection count are capped
   before compilation. Unknown filter fields, sort keys or projections are a 400, not ignored. A
   statement over its time budget returns a typed timeout error. The list shows it as a "narrow the
   filter or retry" state with bulk actions unavailable, never a partial page.
8. **Org scope is the server's.** `scope.orgIds` may only name organizations the caller can access;
   naming another is a 403, as `GET /devices` does for an out-of-allowlist site (`core.ts:947-948`,
   reported). It is checked with the same `canAccessOrg` and site allowlist as `GET /devices`. RLS
   remains the floor.
9. **Groups in scope or filter.** A group id in `scope.groupIds` or in a `groupId` condition resolves
   through `device_group_memberships` under the caller's RLS context. A partner-wide group
   (`device_groups` is org XOR partner) is readable by an org-scoped caller only through the SELECT
   branch in `docs/agents/tenancy-rls.md`, and its members are limited to the caller's organizations,
   as #10521 already does for selected-access users. A group id the caller cannot read is a 404, never
   an empty list.

**Live updates.** Today the list refreshes the whole fleet (inferred from the full refetch path). With
server paging, a status event for a row on the current page patches that row in place. An event that
could move rows into or out of the current page (a new device, a group membership change) shows
"The list has changed. Refresh" instead of reflowing rows under the user's pointer. The full
`/device-groups?includeMemberships=true` fetch the page does today (`DevicesPage.tsx:764`, reported)
goes away: group membership is a filter on the server.

**Network and manual assets.** The Devices list also shows network and manual assets from two other
endpoints, merged in the browser (reported). The class segment defaults to agents
(`deviceClassFilter.ts:46`, verified). How the "All" segment pages on the server is OD-2.

### 3.3 Selection

```ts
type Selection =
  | { mode: 'ids'; rows: Map<string, RowFacts> }                        // rows the user ticked
  | { mode: 'matching'; query: ListQuery; excluded: Set<string>; total: number };  // OD-3
```

- **Page.** The header checkbox adds every selectable row on the current page to the selection (and
  removes them when unticked), and goes indeterminate when only some are selected. Today it replaces
  the selection with the page (codex cites `DeviceList.tsx:1538`; the author did not re-read it). The
  change is deliberate, because ticks now survive paging, and the bulk bar always shows the total.
- **All matching.** After the user selects a full page, a line above the table offers "Select all
  3,214 matching devices". Choosing it switches to `matching` mode. Unticking a row in that mode adds it
  to `excluded`. The bulk bar shows "All 3,214 matching selected" (minus exclusions).
- **Row facts.** In `ids` mode each ticked row keeps the few facts actions gate on (`class`, `status`,
  `orgId`, `siteId`, decommissioned), captured when it was ticked. Once the user pages away the browser
  no longer holds the row, and `appliesTo` and the "3 of 40 are network assets" count still need them.
  The confirm dialog re-checks the set on the server (§3.4) so facts that went stale do not matter.
- **Across pages.** In `ids` mode, ticks survive paging and sorting. A change to the filter, search,
  scope or class clears the selection and announces it. Today the list prunes ids that left the filtered
  set (reported). With server paging the browser no longer holds the whole filtered set, so it cannot
  prune. Clearing is the honest replacement.
- **Range.** Shift-click on a checkbox selects the range on the current page.
- **Not selectable.** A row can be visible and not selectable (`isSelectable(row)`), for example a
  collapsed VM guest. Its checkbox is disabled with a reason.
- **Selection does not go in the hash.** It is transient and can hold thousands of ids. A reload clears
  it (rule 12 covers filters, sort, page and the open record, not selection).

### 3.4 Bulk bar and the action registry

The bulk bar is one component that the preset fills from an **action registry**. The row menu, the bulk
bar and the device record page (`DeviceActions.tsx`) read the same registry, so an action is gated the
same way everywhere (#13116 shows what happens when they drift).

```ts
interface ObjectAction<Row> {
  id: string;
  label: string;
  permission?: string;                         // absent from menus without it
  appliesTo: (row: Row) => true | { reason: string };   // e.g. agent devices only, not decommissioned
  maxTargets?: number;                         // 500 commands and scripts, 100 site move
  confirm?: 'destructive' | 'none';            // rule 9: same friction everywhere
  run: (targets: ActionTargets) => Promise<void>;        // opens the shared dialog (rule 8)
  surfaces: Array<'row' | 'bulk' | 'record'>;
  primary?: boolean;                           // the one inline row action (D1); Connect for agents
}
```

- **Rows the action does not apply to** are counted and skipped, and the dialog says so ("3 of 40
  selected are network assets and will be skipped"). This is today's behaviour in `DevicesPage.tsx:1724-1742`
  (reported), moved into the registry.
- **Targets the server receives.** In `ids` mode, the ids the user ticked. In `matching` mode, the set
  is resolved on the server for that action: under the caller's scope, with exclusions and the action's
  eligibility applied, deduplicated, reading at most `maxTargets + 1` rows so an over-cap set is
  detected without materializing the whole fleet. The dialog shows the eligible count and what was
  skipped. **Whether the bulk endpoint then receives the ids, or a server-held snapshot that also
  classifies which predicates decided membership, is OD-3**, the one point where the advisor quorum
  disagreed (§10). The execution gate in `filterEngine.ts:130-151` (verified) refuses filter targets on
  values a device reports about itself; how "select all matching" relates to it is the substance of
  OD-3.
- **Gate on the eligible count, not the selected count.** 600 selected of which 150 are network assets
  is 450 eligible for a script run, which the server would accept. In `ids` mode the count comes from
  row facts. In `matching` mode it comes from an eligibility `count(*)` on the server, run before the
  capped read, so the dialog can show exact skipped counts even above the cap.
- **Above an action's cap.** The item is disabled with its reason ("Run script takes up to 500 devices;
  3,214 are eligible. Narrow the filter."). A device-group target does not escape the cap: a script run
  on a group is held to 500 after resolution (`services/scriptRunRequest.ts:28-34`, verified). Chunking
  and server-side batching are OD-4.

Caps that apply to bulk actions from the list today:

| Action | Cap | Source |
|---|---|---|
| Reboot, shutdown, wake, update, refresh inventory | 500 | `routes/devices/schemas.ts:418-421` (verified) |
| Run script | 500, also after a group resolves | `services/scriptRunRequest.ts:28-34` (verified) |
| Maintenance on or off | 500 | `services/maintenanceStepUpLimits.ts:24` (reported) |
| Restore, permanent delete | 500 | `routes/devices/schemas.ts:520-524` (reported) |
| Move site | 100 | `routes/devices/schemas.ts:534-548` (reported) |
| Add to or remove from group | 500 in the web, none on add in the API | `bulkActionGating.ts:202-208`, `routes/groups.ts:190-203` (reported) |
| Export CSV | OD-7 | |

So "select all matching" above 500 is useful for export and for "Save as device group" (which saves
the rule, not the ids). For commands it is useful when the matching set is under the cap but spans
pages.
- **Page actions keep their slot.** A preset can add actions (Software Inventory adds "Uninstall
  <application>", #8959). Pages cannot remove standard actions.

### 3.5 Row menu

Every row gets `shared/ActionMenu.tsx` with the registry's `row` actions, plus at most one inline
primary action (D1, rule 3). For agent devices the primary is Connect, as today. Network assets keep
View, and manual assets keep Edit. The hand-written kebab in `DeviceList.tsx:3820-3873` is removed.
`ActionMenu` already has `role="menu"`, arrow keys, Home and End, and returns focus on Escape
(`shared/ActionMenu.tsx:112-151`, reported).

### 3.6 Page fields: projections

A page adds columns that come from its own domain: the installed version on Software Inventory, the
patch state on Patches, the policy result on a compliance view. Rule 1 says the API returns the same
summary plus that page's fields. Rule 6 says anything a page shows can be filtered on.

The endpoint takes named projections: `include: [{ name: 'software', args: { name, vendor? } }]`. Each
projection is a server module that adds a lateral join and returns `projections.software =
{ versions: string[], lastSeen }`. A projection can declare sort keys (`software.version`) and filter
fields, which then join the whitelist for that request. The first three: `software` (W4), `patch` and
`policyCompliance` (W6).

The `software` projection has to settle semantics the drawer leaves loose today (codex, citing
`services/softwareInventoryReads.ts:169, 316`; the author did not re-read them):

- Arguments are `{ name, vendor }`, with a stated meaning for an empty vendor.
- Name, vendor and version are matched **on the same installation row**, not on any row of the device.
- One row per device. A device with two versions installed shows both in its Version cell and sorts by
  its highest version.
- The Software Inventory badge counts distinct devices and the drawer counts installation rows today,
  so the two numbers can differ. After W4 both count devices.

Display-only enrichment that is never filtered or sorted (attention counts, for example) may be fetched
in a batch for the visible page after paging, as today. Rule 6 says anything a page shows can be
filtered on. Every column that cannot be filtered, and every column that loses sort under §3.2 rule 5,
is listed as an exception in the PR statement (`ui-coherence.md` §6), with an issue to remove it.

The alternative is a browser loader per page that fetches extra fields for the visible ids. That cannot
sort or filter on the extra column across pages. Which one to build is OD-5.

### 3.7 Paging (D2)

Numbered pages, a page-size choice, and a total, at the foot of the list: "1–50 of 3,214", first,
previous, page numbers with ellipses, next, last. Sizes are 10, 25, 50, 100 and 200. A stored 500 from
today's options is read as 200. That 500 existed so a large fleet fitted on one page
(`pageSizePreference.ts:7-9`, verified); "select all matching" replaces that use. If the current page
passes the end after a filter change, the list moves to the last page (as Alerts does today, reported).

### 3.8 Column choice and preferences

`ColumnChooser` (`components/devices/ColumnChooser.tsx`, fully controlled today, reported) moves to
`shared/list/` unchanged in behaviour: show, hide, reorder, reset, with unavailable columns shown and
their reason given. Custom fields become ordinary columns of the device registry with a
`custom.<key>` id, and are sortable when the field type allows (`custom.*` is already compiled by
`filterEngine`, reported).

**Where preferences live:** per user, per list, in `users.preferences.lists[listId] =
{ v: 1, columns: [{ id, visible }], pageSize, sort? }` via `PATCH /users/me`. `localStorage` keeps a
copy so the first paint does not wait for the network, and on first load the existing
`breeze.devices.columns`, `breeze.devices.customColumns` and `breeze.devices.pageSize` values are
migrated into it once. Named, shared views ("my patch view") are not in this spec. This is OD-6, and it
is also the per-user home #13139 needs for pinned groups.

**Writes must be atomic per list.** Today `saveUserPreferences` sends the whole cached preferences
object merged with the patch (`lib/userPreferences.ts:8-27`, verified), and the server shallow-merges
it over the stored row (`routes/users.ts:902-910`, verified). Two tabs that change two different lists
would overwrite each other's `lists` key. The list helper therefore writes through a per-list update
(`PATCH /users/me/preferences/lists/:listId`, or the same with a server-side `jsonb_set`) that is
validated by schema and still enforces the 64 KB total. The `localStorage` copy is keyed by user id, so
a second account on the same browser does not inherit it. Pins (#13139) store group ids and are
resolved under the user's current access on every read.

`listId` defaults: `devices`, `org.devices` (keeps today's org tab preset), `software.app-devices`,
`group.members`, and one per moved page.

### 3.9 Phone layout

Below `sm`, `ObjectList` renders cards through `ResponsiveTable`'s `DataCard`, `CardField` and
`CardActions` (`shared/ResponsiveTable.tsx:64-141`, verified). The column's `card` role places it: one
`title` (hostname, as an `EntityLink`), one `subtitle` (organization, then site), `field` columns as
label/value lines in the user's column order, `hidden` columns left out. Each card has its checkbox at
the top left and its row menu in `CardActions`, which raises tap targets to 44 px (verified, `:96-122`).
The bulk bar docks to the bottom of the viewport while anything is selected. The sort control becomes a
select above the cards. The grid view (`DeviceCard`, `DevicesPage.tsx:2831`, reported) stays as the
Devices page's second view mode and reads the same source.

### 3.10 States

`ObjectList` draws all five (rule 15), each overridable by the page:

| State | When | What it shows |
|---|---|---|
| Loading | first fetch, and any refetch longer than 300 ms | skeleton rows in the current column layout; previous rows stay visible, dimmed, on refetch |
| Empty | `total = 0` with no user filter | `EmptyState` with the preset's "what to do next" (for Devices: add a device; for a group: edit its rule) |
| No match | `total = 0` with a user filter | `EmptyState` "No devices match" with Clear filters |
| Error | network, 5xx or timeout | inline error with the server's message and Retry; the filter bar stays usable |
| No permission | 403 | `AccessDenied`, the same component `DevicesPage` uses today |
| Organization required | the source requires an org and scope is "all" | a prompt to choose an organization, with the switcher |

The Devices query does not require an organization. Lists that do (some compliance views) set
`requiresOrg`.

### 3.11 Organization column, links and the device cell

- **Organization column** (rule 10). Available when `useOrgScope()` reports all organizations, and
  hidden otherwise. It is an `EntityLink` to the organization. Today the column reads `useOrgStore`
  directly (`DeviceList.tsx:1592`, reported); the component uses `useOrgScope`, which is the rule's
  named hook.
- **Every name is a link** (rule 2): hostname, organization, site, group, through `shared/EntityLink.tsx`.
- **`DeviceCell`**, a standard cell for group C tables (rows that mention a device): device name as a
  link, status dot, organization when in fleet view, and the same `ActionMenu` with the registry's row
  actions. It is exported from `shared/list/` so a history table gets rule 3 without becoming a device
  list.

### 3.12 State in the URL (rule 12, D4)

One codec per list, built on `lib/hashParams.ts` (verified: it already parses and writes
`#<tab>&key=value` and keeps keys it does not own):

```
#filters=<base64url condition group>&q=<search>&sort=lastSeen.desc&page=3&size=50&class=agent
```

- When a page hosts two lists, or a list inside a tab, keys carry the `listId` prefix
  (`#software&apps.q=chrome&devices.page=2`).
- The old keys `#filtersV2`, `#sort`, `#deviceClass` and `#orgId` keep working: they are read, rewritten
  to the new keys with `replaceState`, and links the dashboard writes (#6721) are updated in the same
  wave. Organization scope stays with the org switcher and `#orgId`, not with the list codec.
- Page number, search and class are in the hash (today they are lost on reload). Selection is not
  (§3.3).
- **A link means the same thing to a colleague.** A link the user copies carries the effective class,
  group, sort and page size, even where they equal this user's defaults, so another technician's stored
  preferences cannot change what the link shows.
- The codec preserves keys it does not own: a parent tab, an open record and a sibling list's keys. A
  legacy `#orgId` is adopted before the first fetch, so the first request already has the right scope.
- A change of scope, class or filter resets the page to 1 and clears the selection.
- "Open in Devices" on any preset list opens `/devices` with the preset filter and the user's filter
  in the hash, so the set can be saved as a device group there (#13117).

### 3.13 Accessibility

- A real `<table>`. `aria-rowcount` is the whole result plus the header row, and each row's
  `aria-rowindex` is its absolute position (page offset + index + 1 for the header), so a screen reader
  says "row 52 of 3,215" on page 2.
- **One active row, not one tab stop per row.** Today every row is a tab stop (reported), so reaching
  the pager past 200 rows takes 200 presses. The list follows the pattern the organizations account
  board already tests (`organizations/board/AccountBoardTable.test.tsx:81-91`, verified): only the
  active row's controls are tab stops, and other rows' controls have `tabIndex=-1`. The DOM order in a
  row is checkbox, name link, other cells, inline action, menu, so Tab and Shift+Tab walk the active
  row's controls in that order. Arrow keys move the active row and focus its name link. Up and Down move the active row; Home
  and End go to the first and last row on the page. Links keep their native behaviour (Enter follows,
  modifier-click opens a new tab). Space on the checkbox toggles it.
- **Shift ranges** apply to rows visible on the current page only.
- **Announced selection.** A polite `aria-live` region says "12 devices selected", "All 3,214 matching
  devices selected" and "Selection cleared because the filter changed".
- **Checkboxes are labelled** ("Select all on this page", "Select <hostname>"), which is already true
  (reported). The "select all matching" control is a button with the count in its name.
- **Sort.** `SortableTh` sets `aria-sort` and labels its button (verified, `shared/SortableTh.tsx:57-75`).
- **Focus after actions.** After a bulk action, focus returns to the bulk bar trigger. After a row
  action, focus returns to that row's menu trigger. When a row disappears, focus moves to the next row.
- The bulk bar is a `role="toolbar"` with a label; its overflow uses `ActionMenu`.

### 3.14 Performance bounds (10,000 devices)

These are proposed acceptance criteria, not measured timings. The fixture: 10,000 devices in one
partner across 300 organizations of skewed size (one with 3,000, most with under 20), queried as
`breeze_app` through the request RLS context, by a full-access user and by a user restricted to some
sites, with concurrent requests, on the first and the last page, with software and custom-field
predicates. W1 records the numbers. A target that cannot be met becomes a decision in the W1 PR, not a
silent relaxation.

| Measure | Today (inferred) | Target |
|---|---|---|
| First load, all organizations | 50 sequential requests of 200 rows, then sort in the browser | one request; page p95 ≤ 300 ms at page size 50, no filter |
| With a three-condition filter incl. one software condition | `/filters/preview` loops per org, then the browser intersects | page p95 ≤ 600 ms; statement count independent of org count |
| Exact total | only on page 0 of the cursor walk | measured separately from the page; p95 ≤ 150 ms, else the client reuses it across page turns of the same query for 30 s (§3.2 rule 3) |
| Response size | up to 40,000 rows in memory | ≤ 250 KB per page of 50 (disks and warranty only when their column is on) |
| Rows rendered | one page, from a full in-memory array | one page, ≤ 200 rows; no virtualization needed at that size |
| Select all matching | not possible | resolution for one action reads at most `maxTargets + 1` rows; p95 ≤ 500 ms |
| Time budget | 500 ms filter statement timeout (`filterEngine.ts:836`, verified) | keep 500 ms per statement unless W1 measures a reason to raise it; a whole-request deadline; typed timeout error, no partial page |

Bounds the spec sets so the endpoint cannot be abused or melt: `pageSize` ≤ 200; search terms ≥ 2
characters; at most 20 conditions and depth 3 in a filter, enforced by the endpoint's own schema
(the shared `filterConditionGroupSchema` has a minimum of one condition and no maximum,
`packages/shared/src/validators/filters.ts:119-132`, verified); one request in flight per list (a new query aborts the old one with `AbortController`); filter
and search changes debounced 300 ms.

### 3.15 The guard test

`apps/web/src/lib/__tests__/no-new-device-tables.test.ts`, in the style of `no-clipped-tables.test.ts`
(verified: shrink-only allowlist plus a stale-entry check, `:37-88`):

- **What it detects.** A text match on `hostname` is both too wide and too narrow. It flags
  `devices/DeviceCompare.tsx`, which puts devices in columns, not rows. It misses device lists drawn as
  cards and tables that only use `deviceName`. The guard instead flags a non-test `.tsx` outside
  `components/shared/list/` that both:
  1. draws rows (`<table`, `<tbody`, or `DataCard` inside a `.map(`), and
  2. reads a device row source: it imports `fetchAllDevices` or the device row types
     (`Device`, `DeviceSummary`), or it calls a device-list endpoint (`/devices?`, `/devices/query`,
     `/device-groups/:id/devices`, `/software-inventory/:name/devices`, `/patches/compliance`).

  The `hostname|deviceName` text match runs as a second, report-only listing so reviewers can see
  candidates the first rule misses.
- **Baseline** is today's matching files, each tagged with its row entity and its §1.3 group. Group C
  and D entries are permanent exceptions with a written reason (`DeviceCompare`: devices are columns).
  Group A and B entries must shrink. A second test fails on stale entries, and a third fails if a group
  A or B entry is added.
- **A second guard**: no new caller of `fetchAllDevices` (`lib/devicesFetch.ts`). Today it has two:
  `DevicesPage.tsx:706` and `components/integrations/unifi/unifiHelpers.ts:119` (reported). The UniFi
  caller is in the baseline until it moves to a picker. This also stops the silent truncation #3612
  describes from spreading.
- `docs/agents/ui-coherence.md` §7 and the contributor and agent instructions name the component
  (#13124 point 4).

It is a lexical guard, so it can be fooled. It exists to make the shared component the obvious path for
a contributor or an AI agent copying what the repo already does, not to prove compliance.

## 4. How each related issue lands

| Issue | Lands as |
|---|---|
| **#13115** Software Inventory: select devices with an application and act on them | W4. The drawer becomes `DeviceListView` with `preset = software.installed(name[, version])`, the `software` projection and a Version column. Selection, bulk bar, row menu and "Open in Devices" come with it. |
| **#8959** Mass-uninstall discovered software | The Software Inventory preset has a slot for "Uninstall <application>" (row and bulk). The action ships with #8959's bulk endpoint, its confirmation for large counts, progress and keep-removing behaviour, in #8959's own plan, after W4. |
| **#7947** Multi-select in every view where it makes sense | Device lists: by W3a–W6. Software inventory rows (approve or block an application) and other objects: a later feature on the same core, with bulk endpoints. #7947 stays open until then. |
| **#13138** Reports scoped to a device group | Not a list. It uses the group picker from #13117. The only overlap is that a report's "devices" drill-down opens the Devices list with the group filter. |
| **#13139** Pinned groups on the dashboard | Its counter calls `POST /devices/query { scope: { groupIds: [id] }, pageSize: 10 }` and reads `total`, so the counter equals the rows the list shows for the same user by construction (its acceptance criterion). Pins live in `users.preferences` through the same helper as list preferences (OD-6). |
| **#13117** Device groups absorb saved filters | Already approved and partly shipped (`DeviceGroupMenu.tsx`, commit `0bb9abace3`, verified). `DeviceListView` carries the Groups menu and "Save as group" to every device list. Its spec leaves per-user presentation (columns, sort, default) to this one (`2026-12-04-device-groups-absorb-saved-filters-spec.md:175,384`, verified). |
| **#13116** Run Script disabled for an offline device | The action registry (§3.4) is the single gate, so the record page and the list cannot drift again. |
| **#3612** Device pickers silently truncate | The `fetchAllDevices` guard stops new callers. Pickers themselves are out of scope (§6). |

## 5. Tenancy and data impact

**None.** No new table, no new tenant-scoped column, no change to RLS policies, cascade or export
registration:

- `POST /devices/query` reads `devices` and the tables the filter engine already reads, under the
  existing request RLS context and the same app-layer org and site checks as `GET /devices`. It returns
  nothing `GET /devices` does not already return to the same caller.
- Projections read tables that already have RLS (`software_inventory`, patch and policy compliance)
  through the same context.
- List preferences are keys inside `users.preferences`, an existing jsonb column already classified
  `excludedOpen` (`services/tenantExportPolicyRegistry.ts:1226`, verified). No export or cascade change.
- Group scope follows the existing partner-wide group read path (§3.2 rule 9). No policy changes; the W1
  RLS test covers an org-scoped caller reading a partner-wide group and a group from another partner.
- No server-side count cache (§3.2 rule 3), so no cross-request state keyed by tenant.
- New sort indexes on `devices` are migrations, not tenancy changes. They follow
  `apps/api/migrations/README.md`: idempotent `CREATE INDEX CONCURRENTLY IF NOT EXISTS` under the
  `-- @no-transaction` first-line directive (README "Content rules", verified).
- Bulk endpoints are unchanged under OD-3 A: the server receives ids, as today. Under OD-3 B the
  selection token lives in Redis with a short expiry, bound to the actor and session, with no table. A
  table would need this section rewritten under `docs/agents/tenancy-rls.md`.

## 6. Out of scope (deliberately not moved)

- **Group C, rows that mention a device** (history, audit, logs, script executions, alert rows,
  per-check compliance rows, deployment results). They get `DeviceCell` (§3.11), not the list.
- **Group D**: pickers (`DeviceTargetSelector`, the script Test Run picker in #3612, send-message
  previews), import previews, `DeviceCompare`, single-device remote tools, the report builder, invoice
  device lines, discovered unmanaged assets (a different object until adopted).
- **Single-device record tabs** (hardware, software, patches of one device): the rows are not devices.
- **The Devices grid view**: kept, reading the same source; no selection in grid mode in this spec.
- **Named or shared views** (a saved column set with a name). A device group is the saved set; a view is
  presentation and stays per user and unnamed here.
- **Other objects** (alerts, scripts, tickets, software inventory rows): the core supports them; moving
  them is a later feature (D8).
- **Bulk endpoint changes**, including raising caps or accepting filters.
- **CSV export of more than the visible page** beyond the current behaviour; see OD-7.

## 7. Migration order

Each wave merges and ships on its own. Sizes: S ≤ 1 day, M 2–4 days, L 1–2 weeks of one engineer,
including tests.

| Wave | Content | Size | Ships alone because |
|---|---|---|---|
| **W1** API | `POST /devices/query` (filter as `WHERE` across orgs in one statement, search, sort whitelist with the per-column inventory, page, total, typed timeout, groups and partner-wide groups per §3.2 rule 9, live-update contract), sort indexes, `DeviceSummary` in `packages/shared`, the per-list preferences write (§3.8), the 10,000-device fixture and recorded numbers (§3.14), the RLS integration test | L | additive endpoints; nothing calls them yet |
| **W2** core + flagged Devices | `components/shared/list/` (`ObjectList`, columns and chooser, selection, bulk bar slot, `ActionMenu` rows, pager, five states, cards, hash codec, a11y, per-list preference writes) **and** `DeviceListView` mounted on the Devices page behind a preview feature (off by default, switched on per partner; OD-8), with page selection and the standard bulk actions on ids. The old list stays the default. The new codec reads both old and new hash keys and still writes the old ones, so links work for colleagues on either list | L | the core ships with a real consumer, and the flag keeps the old list in front of everyone else |
| **W3a** Devices default | "Select all matching" with its action-scoped resolution endpoint (OD-3), shipped with its first consuming action; network and manual classes and class counts (OD-2); grid view on the same source; whole-result CSV (OD-7); live updates; removal of the full group-membership fetch; the deploy-software hand-off (below); the action registry drives `DeviceActions.tsx` too; the org Devices tab moves; the new list becomes the default for everyone, the old list is still reachable for one release; the guard test lands with its baseline | L (largest) | needs W1 and W2 |
| **W3b** removal, one release later | `DeviceList.tsx`, the Devices page's `fetchAllDevices` call, the legacy `DeviceFilterBar` and its `filtersV2Flag` switch (`components/devices/filterUrl.ts:76-107`, reported) are removed; the codec stops writing old hash keys and keeps reading them | S | needs W3a in a release |
| **W4** Software Inventory | #13115: the API `software` projection module (§3.6), then the application drawer becomes `DeviceListView` with it and the standard actions. The "Uninstall" action ships with #8959's bulk endpoint, separately | M | needs W3a; uninstall does not block it |
| **W5** device lists | group A (appendix B): partner group members, linked profiles (`DeviceLinkedProfilesTab`, as a `staticSource`), quarantined devices, remote launcher; unassigned devices keep their own authorization and assignment flow and take only the list (codex cites `routes/preAssignment.ts:13`; not re-read) | M | needs W3a; each page can be its own PR |
| **W6** one row per device about one thing | group B, one surface per PR, each verified to be one row per device first: patch compliance, vendor updates, OneDrive fleet, encryption, firewall, password policy, antivirus, monitor devices, wake status, fleet posture drill-down; the API `patch` and `policyCompliance` projection modules land with their first page | L (split per page) | needs W3a; each page its own PR |
| **W7** device cell | `DeviceCell` in group C tables, ordered by use (script executions, alert rows, deployment results first) | M | needs only `EntityLink` and the action registry from W2 |

**The deploy-software hand-off (W3a).** Today it carries up to 200 ids in the URL hash and drops the
rest with only a console warning (`DevicesPage.tsx:1880-1893`, verified). W3a passes the selection by
reference: the hash carries `#deploy=@<nonce>`, and the selection (ids, or the query and exclusions in
`matching` mode) waits in `sessionStorage` under that nonce for the deploy wizard, which resolves a
`matching` selection through the same server endpoint. Ids up to 200 may still travel in the hash for
old links.

Later, as its own feature (D8): alerts, scripts and tickets on the core.

## 8. Open Decisions

**OD-1. Where the component lives and how generic it is.**
- A. A generic `ObjectList` core plus a `DeviceListView` preset (§3.1). Pro: alerts, scripts and tickets
  reuse it (rule 1 names them). Con: more API surface up front.
- B. A device-only component now, generalised when the second object moves. Pro: faster W2. Con: the
  second object pays for the extraction, and contributors copy the device component in the meantime.
- **Recommend A.** The generic parts (table, selection, pager, states, hash, a11y) are most of the work,
  and none of them is device-specific.

**OD-2. How the "All" class (agents plus network and manual assets) pages on the server.**
- A. A `UNION ALL` across the three tables in `/devices/query` with a common projection (id, class,
  name, status, organization, site, last seen, IP), sorted and paged after the union. Row identity is
  `(class, id)`. Scope and eligibility apply inside each branch, and each branch keeps today's rules
  (approved and unlinked network assets, non-retired and unlinked manual assets; codex cites
  `routes/devices/network.ts:246` and `routes/devices/manual.ts:44`, not re-read). A condition that
  does not apply to a class fails that leaf, so the other side of an `OR` can still match. Class
  counts for the segment are computed before the class is applied. A single class queries only its
  branch.
- B. The server pages one class at a time. "All" shows three sections, each paged.
- C. Keep "All" as a client merge of the first N of each class, marked as partial.
- **Recommend A.** It is the only option that keeps one total and one sort, which the bulk bar and
  "select all matching" depend on.

**OD-3. What "select all matching" sends to a bulk action.** *The advisor quorum disagreed here.*

Both options resolve the set on the server for the chosen action (scope, exclusions, eligibility,
deduplication, at most `maxTargets + 1` rows, §3.4). They differ in what the action then trusts.

- A. **Resolve to ids, send ids.** `POST /devices/query/targets { query, excluded, action }` returns the
  eligible ids and the skipped counts. The confirm dialog shows them. The bulk endpoint receives
  `deviceIds`, unchanged. Where the query's membership was decided by values a device reports about
  itself (any field in `filterEngine.ts:130-151`), the dialog says so ("Selected by installed software,
  which devices report about themselves") but does not refuse.
  - Pro: no bulk endpoint changes.
  - Pro: no new exposure against today. The action caps are unchanged, at 500 for scripts and commands
    (verified), and a technician can already tick a page of up to 500 rows filtered by installed
    software and run a script on them (inferred from today's page-size options and page select).
  - Con: the server forgets why a device was chosen.
- B. **Server-held, action-specific snapshot.** `POST /devices/query/prepare { query, excluded, action,
  params }` classifies every predicate that decides membership: the locked preset, the user's filter,
  search, and any referenced group. It applies the same refusal as the execution-target resolver
  (`services/deploymentTargetResolver.ts:136-148`, reported) when the action grants execution and a
  deciding predicate is device-reported. It freezes the eligible set and returns an expiring token bound
  to the actor, session, action and parameters. At dispatch the bulk endpoint accepts
  `{ selectionToken }`, rechecks permissions, location, eligibility and any required MFA, runs
  idempotently, and reports partial outcomes. Bulk maintenance already binds a grant to an exact set
  (codex cites `routes/devices/commands.ts:382`, not re-read).
  - Pro: the gate applies to a set chosen by a rule, whatever the surface.
  - Pro: it is the base for OD-4 C.
  - Con: it changes every bulk endpoint that takes a matching selection.
  - Con: under the gate, "select all devices with application X, run a script" is refused for a set
    the user did not tick row by row. Ticking rows on a page still works.
- **Recommend A for W3a, with B's classification shown as a warning, and B as the target once the caps
  are lifted (OD-4 C).** Codex recommends B from the first release: turning a rule's result into an id
  array discards exactly what the execution gate needs to know. The owner should rule on whether a
  confirmed, one-time, capped snapshot chosen by device-reported values counts as a "target" under the
  gate (#9900).

**OD-4. Actions above their cap (500 devices for commands and scripts, 100 for site move).**
- A. Disable the action with its reason and ask the user to narrow the filter. A device-group target
  does not help, because script runs on a group are capped at 500 after resolution (verified).
- B. Chunk in the browser into requests of 500, with progress, and stop on the first failure.
- C. Server-side batching behind a selection token (OD-3 B).
- **Recommend A now, C later.** B leaves half-run bulk actions when a tab closes.

**OD-5. Page fields: server projections or browser loaders.**
- A. Named server projections in `/devices/query` (§3.6). Sortable and filterable, one request.
- B. A browser loader per page fetching extra fields for the visible ids. No API work per page, but the
  extra column cannot be sorted or filtered across pages.
- **Recommend A**, with B allowed for a column that is display-only and never filtered.

**OD-6. Where per-user list preferences live.**
- A. `users.preferences.lists[listId]` (existing jsonb, 64 KB cap), written per list atomically
  (§3.8), not through today's whole-object shallow merge, with `localStorage` as a first-paint cache.
- B. A new `user_list_preferences` table (one row per user and list).
- C. Stay in `localStorage` only.
- **Recommend A.** No migration, follows the user across browsers, and #13139 can store pins the same
  way. Move to B only if named or shared views are wanted.

**OD-7. CSV export with server paging.**
- A. Export the current page, or the selection in `ids` mode; "export all matching" streams from a
  server endpoint capped at 10,000 rows.
- B. Export only the current page and the selection.
- **Recommend A**, so today's "export everything that matches" keeps working
  (`DeviceList.tsx:1657-1719`, reported).

**OD-8. How the new Devices list rolls out.**
- A. W2 puts it behind a preview feature, off by default and switched on per partner. W3a makes it the
  default with the old list still reachable. W3b removes the old list one release later.
- B. Straight swap in one wave with no flag.
- **Recommend A.** The Devices page is the most used page, and this changes its data path.

**OD-9. Search semantics on the server.**
- A. Substring `ILIKE` over every §3.2 rule 4 field, as the server already does for hostname and
  display name, with a trigram index (`pg_trgm`) only if W1 measures substring search as slow at 10,000
  devices.
- B. Prefix-only search. The existing `(org_id, lower(hostname))` index serves equality, not
  `LIKE 'x%'`, so this too needs a new `text_pattern_ops` index (inferred).
- **Recommend A.** Today's browser search matches substrings. Prefix-only would be a visible
  regression.

## 9. Test and rollout notes

- **API (W1).** Route tests for every contract rule in §3.2: unknown sort key or field → 400, page size
  bound, exact total, stable paging with ties, timeout → typed error. An RLS integration test: two
  partners, a user of one cannot see the other's devices through any filter, sort, search or projection,
  `scope.orgIds` outside the caller's access is a 403, an unreadable group id is a 404, a partner-wide
group shows an org-scoped caller only members in its organizations, and a parked device never appears. A perf test on a 10,000-device fixture that
  records p95 for the §3.14 cases (not a CI gate; a recorded number per wave).
- **Core (W2).** Component tests per behaviour: selection modes and their announcements, clear on filter
  change, shift-range, header tri-state, roving focus keys, pager edges (last page after filter
  change), five states, card layout below `sm`, hash round trip including old keys, preferences
  migration from the three `localStorage` keys.
- **Devices (W2–W3b).** The existing DeviceList and DevicesPage tests are ported, not deleted; any that
  cannot port are listed in the PR. Playwright (`data-testid` only): filter, sort, page, select all
  matching, run script on 600 → disabled with reason, reload keeps filter, sort, page and search.
- **Scenarios.** After W3a and W4, rerun ui-coherence §4 S3 and S4 in a browser and update the "today"
  column.
- **Guard.** Lands in W3a with its baseline. Each later wave removes its files from the baseline.
- **Release notes.** W3a changes how the Devices page loads and adds "select all matching". W4 closes the
  read-only Software Inventory drawer.

## 10. Advisor quorum (codex)

The author's ten positions went to `codex exec` (`gpt-6.2-astra`, read-only, `xhigh`) with the facts
in §1. Codex read the code itself. Its citations were checked where this spec relies on them; the
ones not re-read are marked "codex cites … not re-read" where they appear.

**Agreed, unchanged:** the generic core plus a device preset (OD-1), server-side query with the filter
compiled into the `WHERE` clause, `UNION ALL` for the "All" class (OD-2), typed server projections
(OD-5), `users.preferences` as the per-user home (OD-6), one hash codec per list.

**Changed because of the review** (each checked against the code before it was folded in):

- The filter control is `DeviceFilterToolbar`, not the legacy `DeviceFilterBar` (verified,
  `DevicesPage.tsx:2613`).
- The contract keeps today's exclusions, explicit site allowlists (empty means none), search fields,
  natural ordering and every sortable column, or names what loses sort (§3.2).
- The statement count must not grow with the number of organizations, and the count is measured
  separately from the page. The 500 ms statement limit stays unless W1 measures a reason (§3.14).
- Software projection semantics: same-installation match, one row per device, device counts (§3.6).
- Preference writes are atomic per list. Verified: the client sends its whole cached object
  (`lib/userPreferences.ts:8-27`) and the server shallow-merges it (`routes/users.ts:902-910`).
- Copied links carry the effective class, group, sort and size; legacy `#orgId` is adopted before the
  first fetch (§3.12).
- Focus model: the account board's tested roving pattern instead of a row-level roving `tabIndex`;
  `aria-rowcount` includes the header row (§3.13; verified `AccountBoardTable.test.tsx:81-91`).
- The guard detects device-row sources, not the word `hostname`, and names `DeviceCompare` as an
  exception (§3.15).
- A device-group target does not escape the 500 cap (verified, `scriptRunRequest.ts:28-34`), so OD-4
  A no longer offers that hand-off.
- "Select all matching" resolution is action-scoped and reads at most `maxTargets + 1`, not a 10,000-id
  list.
- Waves: the core ships with a flagged Devices consumer (W2). The cutover (W3a) carries the grid, the
  whole-result CSV, the class counts, live updates, removal of the group-membership fetch, and a fix
  for the deploy hand-off that drops ids past 200 (verified, `DevicesPage.tsx:1880-1893`). W4 ships
  before uninstall. W5 keeps the unassigned devices flow.

**Disagreed, left open:** OD-3. Codex holds that "select all matching" must be a server-held,
action-specific snapshot that applies the execution gate to every predicate that decided membership.
The author recommends ids for W3a, with the classification shown as a warning, because the caps bound
the exposure to what page selection already allows. The owner rules.

**Review round.** One independent review of the spec checked 23 citations (all held) and raised 15
findings. All were folded in: per-row facts in page-spanning selection and `(class, id)` row ids;
the W3a/W3b split and OD-8 to match; the preferences write and projection modules placed in API waves;
one search field list; rule-6 exceptions recorded in the PR statement; gating on the eligible count with
a caps table; a named deploy hand-off mechanism; partner-wide groups and no server count cache in §5;
403 for out-of-scope organizations; the parked-device exclusion; both `fetchAllDevices` callers; the
legacy filter-bar switch retired in W3b; the `custom.*` gate citation; group A and W5 reconciled; the
row's DOM and focus order.

## Appendix A. Count commands

Run from `apps/web/src` on `49f8db3f43` (reported by the exploration pass, spot-checked by the author):

```sh
T=$(grep -rl --include='*.tsx' '<table' . | grep -v '\.test\.' | grep -v '__tests__')
echo "$T" | wc -l                                   # 273
echo "$T" | xargs grep -l  'hostname' | wc -l       # 43
echo "$T" | xargs grep -li 'hostname' | wc -l       # 53
echo "$T" | xargs grep -lE 'selectedIds|selected\.has\(|toggleSelect' | wc -l   # 28
```

## Appendix B. Device tables by group

Group membership is inferred from row keys, endpoints and context.

- **A. Device lists (7):** `devices/DeviceList`, `devices/UnassignedDevicesPage`,
  `admin/QuarantinedDevices`, `devices/PartnerGroupDetails`, `software/DeviceDrawer`,
  `remote/RemoteDeviceLauncherPage`, `devices/DeviceLinkedProfilesTab`.
- **B. One row per device about one thing:** `patches/PatchComplianceView`, `patches/VendorUpdatesView`,
  `onedrive/OneDriveFleetPage`, `configurationPolicies/featureTabs/WakeStatusPanel`,
  `devices/FleetPostureReport`, `devices/time/DomainGroupView`, `security/EncryptionPage`,
  `security/FirewallPage`, `security/PasswordPolicyPage`, `security/AntivirusPage`,
  `monitoring/MonitorDevicesTable`, `fleet/FindingDrawer`, `endpointMessages/EndpointMessageDetailView`
  (delivery rows; may stay C).
- **C. Rows that mention a device:** `scripts/ExecutionHistory`, `configurationPolicies/ComplianceStatusTab`,
  `cisHardening/CisComplianceTab`, `cisHardening/CisRemediationsTab`, `software/ComplianceDashboard`,
  `software/DeploymentProgress`, `alerts/AlertList`, `auditBaselines/BaselineApplyTab`,
  `discovery/NetworkChangesPanel`, `logs/LogSearch`, `backup/RecoveryBootstrapTab`,
  `aiAgents/RunsListPage`, `aiAgents/RunDetailPage`, `devices/DeviceChangeHistoryTab`,
  `remote/SessionHistory`, `security/HuntressIncidentList`, `dnsSecurity/DnsSecurityEventsTab`, the
  three PAM tabs, `devices/DeviceComplianceTab`, the threat lists and backup dashboards.
- **D. Pickers, previews, single-device tools:** `discovery/DiscoveredAssetList`, `admin/TrustQueue`,
  `admin/TrustActionPage`, `endpointMessages/SendMessageDialog`, `integrations/EdrUnlinkedEndpoints`,
  `monitoring/MonitoringAssetsDashboard`, `backup/HypervDashboard`, `backup/MssqlDashboard`,
  `backup/SnapshotBrowser`, `reports/ReportBuilder`, `reports/ReportPreview`,
  `devices/CustomFieldImportPreviewTable`, `devices/ReattachDeviceForm`, `devices/DeviceCompare`,
  `integrations/unifi/TelemetryViewerCard`, `billing/InvoiceLineDevices`, `remote/FileManager`,
  `remote/ProcessManager`, `remote/ServicesManager`, `software/SoftwareInventoryView` (unused export).

The W3a baseline is generated by the guard test's own scan, not copied from this list.
