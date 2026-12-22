---
title: Shared filter bar, record layout and state components, plus a page review plan
status: Approved 2026-12-22 with the amendments in section 9
date: 2026-12-19
issues: "none yet (this spec)"
epics: "#13118 (usability priority 1), #13119 (act on devices where you find them)"
related: "#13124 (shared list, built), #13117 (device groups absorb saved filters), #13116, #14316, #14514, #14529"
---

# Shared filter bar, record layout and state components, plus a page review plan

Evidence labels:

- **verified**: the author re-read the code at `origin/main` `19f332ead0` (2026-12-19), cited as `path:line`.
- **reported**: an exploration pass cited `path:line` and the author did not re-read it.
- **inferred**: a conclusion drawn from verified or reported facts, not observed running.

Web paths are relative to `apps/web/src/` and API paths to `apps/api/src/`, unless they start with
`apps/`, `packages/`, `docs/` or `.claude/`.

**Binding rules.** `docs/agents/ui-coherence.md`: rules 2 (names are links), 3 (an object carries its
actions), 4 (one name per thing), 6 (one filter language), 9 (every action answers), 10 (the customer is
the spine), 11 (a search box states its scope), 12 (state lives in the URL), 13 (one skeleton per page
type; a record is the complete home for its object), 14 (one overlay grammar), 15 (every state is
designed), and decisions D1, D4, D6, D8 and D9. This spec is "missing parts" 2, 3 and 4 in section 7 of
that document, and item 3 of its section 9. How things look is set by `apps/web/DESIGN.md` (Chips,
Inputs, Navigation, Tables, Empty state). Settings rules (`docs/agents/settings.md`) apply only where a
record has a settings tab: rule 7 (one save pattern per screen type) holds inside it.

**Model.** The shared list spec (`docs/superpowers/specs/web-ui/2026-12-11-shared-list-component-spec.md`)
and its code in `components/shared/list/` are the precedent for shape: a generic core in
`components/shared/`, a device preset beside the device code, guard tests with shrink-only baselines.

**Advisor quorum.** See the preamble of section 7.

---

## 1. Problem

The list is shared now. A technician who opens Devices, then a device, then Alerts, then a ticket still
meets four ways to filter, three ways to lay out one object, and a different "it failed" on each page.
Three of the four parts named in `ui-coherence.md` section 7 do not exist:

1. a filter bar that any object can configure (rule 6);
2. a record layout: header, tabs, actions (rule 13);
3. state components: loading, error with retry, no permission (rule 15).

Section 5 of that document says to build the shared parts before fixing pages one by one, and decision
D8 says the review of existing pages is one tracked feature. There is no plan for that review yet. Part 4
is that plan.

## 2. Part 1: the filter bar

### 2.1 What exists

**The device bar is the only full filter bar.** `components/devices/DeviceFilterToolbar.tsx` (801 lines,
reported) is what every device list renders, through `DeviceListView`:

- **Props** (verified, `:50-69`): `value` and `onChange` (a `FilterConditionGroup`), `listFilters` and
  `onListFiltersChange` (search only), option lists for organizations, sites, groups and software,
  `deviceClass`, `hiddenFields`, and `quickFilters`.
- **Quick filters** (verified, `:72-100`): `{ id, label, count?, condition, requires?, activeLabel?,
  excludes? }`. A page that passes them replaces the standard device chips. A count is drawn as
  `label (n)` (verified, `:495-503`). Without page chips the bar shows `QUICK_ADD_CHIPS` and drops any
  whose field is hidden (verified, `:504-507`).
- **Search** (verified, `:551-565`): a borderless `type="text"` input, placeholder and label "Search
  devices", `sm:w-44 xl:w-56` since #14617.
- **Add filter, Groups, Advanced** (reported, `:640-701`): `FilterAddDropdown`, `DeviceGroupMenu`, and a
  toggle that opens `FilterSentenceBuilder` in a drawer. They sit outside the scrolling chip strip so their
  popovers are not clipped (reported, `:640-643`).
- **Narrow widths** (reported): the bar is `flex-col` below `sm` and a row from `sm` (verified, `:551`).
  The chip strip scrolls sideways with fade edges and scroll buttons (reported, `:577`, `:604-637`).
  `DeviceListView` gives the bar `min-w-0 grow basis-3xl` so it wraps to its own line rather than
  clipping (verified, `devices/list/DeviceListView.tsx:921-926`).
- **Keyboard** (reported): the bar has no key handler of its own. `FilterAddDropdown` closes on Escape
  and returns focus to its trigger (`FilterAddDropdown.tsx:50-57`); so does `DeviceGroupMenu`
  (`DeviceGroupMenu.tsx:278-282`). Escape inside the Add filter search box was fixed in #14590.
  `FilterChipBar.tsx` has `/`, `?` and Ctrl+S shortcuts (`:82-118`), but only its `Chip` is mounted
  outside tests, so those shortcuts are not live (inferred from the import graph).
- **Pinned and hidden fields.** `DeviceListView` hides `orgId` on an org-pinned list and every field the
  page's preset pins with a top-level `equals` (verified, `DeviceListView.tsx:265-281`), so a list pinned
  to Online offers no Offline chip (#14316, fixed in #14617).
- **Groups.** `DeviceGroupMenu.tsx` (489 lines, reported) applies a group by reference (a `groupId
  equals` condition), copies a group's rule into the filter ("Edit rule"), and offers "Save as group" only
  with `devices.write` (reported, `DeviceFilterToolbar.tsx:314, 681`). This is rule 6 and D9 in code.

**How the list hands it state.** `ObjectList` passes a `ListToolbarApi` to a `toolbar` render function
(verified, `shared/list/ObjectList.tsx:35-47, 80`): `filter` and `setFilter`, `search` and `setSearch`,
`cls`, `groupIds`, `clearFilters`, and the current selection. Every setter writes the hash
(verified, `:448-463`). `DeviceListView` adapts it to `DeviceFilterToolbar` (verified,
`DeviceListView.tsx:907-935`).

**URL state.** `shared/list/useListHashState.ts` owns `filters` (base64url JSON, validated with
`filterConditionGroupSchema`), `group`, `q`, `sort`, `page`, `size` and `class`, each with an optional
`<prefix>.` (verified, `:72-130`). A change to filter, search, class or group resets the page
(verified, `:151-156`). The URL is the source of truth for rapid updates (verified, `:148-149`).

**The field model is device-only.** `FilterFieldDefinition` is `{ key, label, category, type, operators,
enumValues?, enumLabels?, description?, computed? }` (verified,
`packages/shared/src/types/filters.ts:72-83`). Every `category` value is a device category: core, os,
hardware, network, metrics, software, hierarchy, custom, computed, patches (verified, `:45-55`). The web catalog in
`components/filters/filterFields.ts` mirrors the API's device catalog (reported, `:1-7`). Pages extend it
with fields of their own projection through `PageFilterFieldsContext` (reported,
`devices/pageFilterFields.ts:16`), for example `securityStatus.*` (verified,
`security/securityDeviceList.tsx:183-197`). There is no catalog for any other object (reported). The
condition schema itself is generic: a field is any dotted alphanumeric key, or `custom.<snake_case>`
(verified, `packages/shared/src/validators/filters.ts:100-110`).

**The builder parts** in `components/filters/` (reported) are `FilterBuilder` (233 lines; its preview
posts to the device `/filters/preview`), `ConditionRow`, `OperatorSelector` (labels from
`common:filters.operators.*`), `ValueInput`, `FieldSelector` (hard-coded category labels such as
`core: 'Device'`), and the legacy `DeviceFilterBar` (116 lines).

**Quick filter counts** come from the page. Patch compliance builds its chips from its own summary
endpoint's counts (verified, `patches/PatchComplianceDeviceList.tsx:252`). The security pages pass none
(verified, `security/EncryptionPage.tsx:191-215`).

**Non-device lists filter on their own.**

| List | Search | Other filters | State | Source |
|---|---|---|---|---|
| Alerts (`alerts/AlertList.tsx`, `AlertsPage.tsx`) | `type="search"` (`AlertList.tsx:360`) | four `FilterSelect`s (status, severity, device, dates); the legacy `DeviceFilterBar` for device conditions (verified, `AlertsPage.tsx:19, 820`) | status, severity, AI noise and site in the hash; search in memory (`AlertsPage.tsx:198`) | reported, except as marked |
| Tickets (`tickets/TicketQueueFilters.tsx`) | own input (`:73-76`) | five `FilterSelect`s and toggles; 26 props (verified, `:14-44`) | search, priority, category, assignee in memory; sort, type and toggles in the hash (`ticketsPageHash.ts:96-135`) | reported |
| Patches (`patches/PatchList.tsx`) | own input (`:556`) | four `FilterSelect`s | all in `useState` (`:195-198`) | reported |
| Scripts (`scripts/ScriptList.tsx`) | own input (`:207`) | four raw `<select>`s | all in `useState` (`:128-132`) | reported |
| Software inventory (`software/SoftwareInventory.tsx`) | debounced input (`:370`) | none | drawer and site in the hash only | reported |
| Threats (`security/VulnerabilitiesPage.tsx`, `ThreatList.tsx`) | own input | `FilterSelect` and raw `<select>`s, some without labels (`ThreatList.tsx:288-315`) | severity and status in the hash | reported |
| Fleet findings (`fleet/FindingsFeed.tsx`) | none | three raw `<select>`s (`:308-345`) | `useState`; only the selected id in the hash | reported |

The server side differs too. `GET /alerts` already takes a device condition group as URL-encoded JSON
(`deviceFilter`), resolved under the caller's org and site scope before the page limit (verified,
`routes/alerts/schemas.ts:70-87`). The other endpoints take flat query params (reported).

**Counts.** 109 non-test `.tsx` files render a search input or a "Search" placeholder; 29 import
`shared/FilterSelect.tsx` (reported, line-based grep, so a lower bound). No guard test covers search
boxes or filter controls (reported).

### 2.2 What it must do

From the rules and the table above:

- One bar for every list, built on `components/filters/` (rule 6). A page configures it; it does not
  draw its own search box, selects or chips.
- Anything a column shows can be filtered on (rule 6). The page's field catalog is the source of both.
- A device condition is a device condition everywhere: on Alerts, Tickets or Patches the user filters
  "on Windows devices in group X" with the same chips as on Devices, and picks the group by reference
  (rule 6, D9).
- The search box says what it searches (rule 11).
- Filters, search and group live in the hash, with the list codec's keys (rule 12, D4).
- The bar works on a page that is not on `ObjectList` yet, so pages can adopt it before their list moves.

### 2.3 Shape: a generic `FilterBar` and presets

Two layers, as for the list (list spec OD-1):

1. **`FilterBar`** in `components/shared/filter/`. It owns the search box, quick chips, active chips,
   Add filter, Groups entry, Advanced entry, Clear, overflow, keyboard, focus and announcements. It knows
   nothing about devices.
2. **Presets** beside their object: `DeviceFilterToolbar` becomes the device preset (it supplies the
   device catalog, `QUICK_ADD_CHIPS`, the Groups menu and "Save as group"); `AlertFilterBar`,
   `TicketFilterBar` and others supply their catalogs.

```ts
interface FilterBarProps {
  /** The list's filter state: `ListToolbarApi` from ObjectList, or `useListFilterHash` (below). */
  state: FilterBarState;
  /** What the object can be filtered on. Field keys are the condition keys sent to the source. */
  fields: FilterFieldDefinition[];
  /** Device conditions this list accepts, under the `device.` prefix (OD-2). Absent = none. */
  deviceFields?: FilterFieldDefinition[];
  /** One-click filters; replaces the preset's defaults. */
  quickFilters?: readonly QuickFilter[];
  /** Field keys the bar never offers: pinned by the preset, or meaningless in this scope. */
  hiddenFields?: readonly string[];
  /**
   * Whether the list's source can send this filter exactly (OD-1). Judges the whole group, not one
   * field: an endpoint may take one status but several ticket types, or only some values
   * (verified, `routes/tickets/tickets.ts:373-389`). Absent = the source sends the group as it is.
   */
  supports?: (group: FilterConditionGroup) => { ok: true } | { ok: false; unsupported: Array<{ path: number[]; reason: string }> };
  /** The search box. `scope` is the sentence for its placeholder: "Search by title or device". */
  search?: { scope: string } | false;
  /** The Groups entry. Present only where a device part exists and the viewer can read groups. */
  groups?: { onSaveAsGroup?: () => void; ruleBlockedReason?: string };
  /** Opens the full builder in a Drawer (rule 14). */
  advanced?: boolean;
  /** Controls the page adds after the bar's own (a class segment, Export). */
  end?: ReactNode;
  testId: string;
}

interface FilterBarState {
  filter: FilterConditionGroup | null;
  setFilter(next: FilterConditionGroup | null): void;
  search: string;
  setSearch(next: string): void;
  groupIds: string[];
  setGroupIds(next: string[]): void;
  clearFilters(): void;
}
```

`FilterFieldDefinition` gains an object-neutral `category: string` with a translated `categoryLabel`,
so a ticket catalog can say "Ticket" and "Requester" without the device category list growing. The
device categories stay as they are; `FieldSelector` reads the label from the definition instead of its
hard-coded map (reported, `FieldSelector.tsx:15-24`).

**A page not on `ObjectList` yet** mounts the bar with `useListFilterHash({ hashPrefix? })`, a hook over
`useListHashState` that returns a `FilterBarState`. Its keys are the list codec's keys, so a page that
later moves onto `ObjectList` keeps its links.

### 2.4 What the page supplies, what the bar owns

| The page supplies | The bar owns |
|---|---|
| the field catalog (labels translated, operators per field, enum values and labels) | search box, debounced 300 ms (list spec §3.14), with the page's scope sentence as placeholder and accessible name |
| quick filters, with counts when it has them (2.6) | the quick chip strip: single-select per field, `requires` and `excludes` as today |
| the preset and its pinned fields (as `hiddenFields`) | active chips with remove buttons, the draft chip opened with its editor, Clear |
| `supports` while its endpoint takes params (OD-1) | Add filter with field search, grouped by category |
| whether Groups and Advanced are offered | Groups entry and Advanced drawer (rule 14: a `Drawer`) |
| page controls after the bar (`end`) | overflow at narrow widths, keyboard, focus return, announcements |
| | normalization (`equals` on one field merged into `in`, as `DeviceFilterToolbar.tsx:254-282` does, reported) |

Stays page-specific: the catalog, the quick filters and their counts, the list's source and its
translation of the group to the endpoint, a class segment, Export, and any page control that is not a
filter (a sort select on a page with no sortable headers is debt under rule 13, not part of the bar).

### 2.5 Behaviour

**Layout.** One bordered `bg-background` well, as today (verified, `DeviceFilterToolbar.tsx:551`).
Order: search, quick chip strip, Add filter, Groups, Advanced. Active chips and Clear on a second row
inside the well when any condition is applied. A locked preset chip (`ObjectList`'s `presetChip`,
verified `ObjectList.tsx:544-553`) is drawn first in that row.

**Narrow widths.**

- From `sm`: one row; the chip strip shrinks first and scrolls with fade edges and scroll buttons; the
  bar wraps to its own line before it clips (the #14617 behaviour, made the bar's own instead of each
  host's `basis-3xl`).
- Below `sm`: search takes the full width. Quick chips scroll on a line of their own. Add filter,
  Groups and Advanced collapse into one "Filters" button with the active count, which opens the same
  controls in a `Drawer`. Active chips stay visible above the list.
- Tap targets are at least 40 px below `sm` (DESIGN.md, Empty state and `CardActions` precedent).

**Keyboard.**

- Tab order follows the visual order. The chip strip is one `role="group"` with a label; each chip is a
  toggle button with `aria-pressed` (as today, reported `:573-601`).
- Escape closes any open popover or drawer and returns focus to the control that opened it. Escape in a
  non-empty search box clears it; in an empty one it does nothing.
- Removing an active chip moves focus to the next chip, or to Add filter when none is left.
- No global shortcuts. `/` and Ctrl+S from `FilterChipBar` are not carried over: the header palette
  owns Cmd/Ctrl+K (rule 11), and a page-level `/` competes with it (inferred; no conflict was tested).

**Announcements.** A polite live region says "Filter added: OS is Windows", "Filter removed", "Filters
cleared", and "No results match" when the list becomes empty because of the filter. The list's own
live region (verified, `ObjectList.tsx:537-539`) keeps selection messages.

**Empty and "filters exclude everything".**

- With no user filter and no rows, the list shows its empty state (Part 3).
- With a user filter and no rows, the list shows "No results match" with Clear filters (verified,
  `shared/list/ListStates.tsx:111-134`). The bar keeps the chips visible so the user can remove one.
- A field the preset pins is never offered (2.1). A chip whose count is 0 is drawn but marked "0"; it
  is not hidden, so the layout does not jump and the user learns the set is empty.
- A condition the source cannot send (OD-1 B) is not offered: Add filter, the operator list and the
  value picker consult `supports` before they offer a choice. A server-paged list never filters in the
  browser to make up the difference (list spec §3.2).
- **An unreadable or unsupported filter is not an absent filter.** Today a `filters` value that fails the
  schema decodes to `null` (verified, `shared/list/useListHashState.ts:62-69`), so a mangled or
  too-new link silently shows the whole list. With the bar, a filter that cannot be read, or that this
  page cannot send, shows a state above the list: "This link's filter cannot be applied here", with the
  offending chips marked and Clear. The list does not load and bulk actions are unavailable until the
  user clears or edits it. A shared link never widens silently.

**Links that exist today keep working** (section 9, A2).

**URL state.** `filters`, `q` and `group`, prefixed by the list's `hashPrefix` when a page hosts two
lists or a list inside a tab (list spec §3.12). The bar writes nothing of its own to the hash; open
popovers are not state.

**Groups.** Rule 6 and D9 decide this: a device filter worth keeping is saved as a device group, and a
group is chosen by reference. The Groups entry therefore appears only where the list has a device part:
every device list, and a non-device list that accepts device conditions (OD-2). On Alerts, choosing a
group filters alerts to that group's devices. There the action reads **Save device conditions as
group**: it says which of the user's conditions and search it leaves out, saves only the device subtree
(prefix stripped), and replaces that subtree in the filter with the new group's reference, reusing the
device path that switches the list to the saved group (reported, `DeviceFilterToolbar.tsx:521-538`). A
non-device list's own conditions are not saved; the link is the shareable view (OD-3).

**Device conditions on a non-device list** (OD-2). They sit in the same group as the object's own
conditions, under a `device.` prefix, as one intact subtree under the top-level AND (an OR inside the
subtree is fine). An OR that mixes object and device conditions is refused by `supports` until the
object's endpoint compiles a whole group. The source strips the prefix and sends the subtree as the
endpoint's device filter. Three things must hold first:

- The list's hash decoder accepts `device.custom.<key>`. Today the shared field validator allows an
  underscore only when the key starts with `custom.` (verified,
  `packages/shared/src/validators/filters.ts:104-110`), so a prefixed custom field fails, and the
  decoder then drops the whole filter (above). The fix is a list-side schema that validates the device
  subtree with its prefix stripped. The API never receives a prefixed key, because the source strips
  it before sending.
- The endpoint applies the device read gate. Alerts refuses `deviceFilter` without `devices.read`
  (verified, `routes/alerts/alerts.ts:403-409`), so the bar offers device fields only with that
  permission. Alerts also caps the serialized filter at 8,000 characters (verified,
  `routes/alerts/schemas.ts:75-77`); the bar says so before it sends a longer one.
- An endpoint with no device filter today (tickets) gets one before its bar offers device fields or
  Groups. That is an API change per object, outside this spec (section 6).

### 2.6 Quick filter counts

A count is optional and comes from the page, as today. What a count counts must be stated in the chip's
`title` ("Devices in this organization with no escrowed key"). The bar does not compute counts. A list
endpoint that returns counts per quick filter in the same response is the later target (inferred: it
would save the summary round trip patch compliance makes today); it is out of scope here.

### 2.7 Accessibility and i18n

- The search box has a label equal to its placeholder sentence (rule 11). Every control has an accessible
  name; raw `<select>`s without labels (reported, `ThreatList.tsx:288-315`) go away with adoption.
- Chips carry text, never colour alone (DESIGN.md, Chips).
- Bar strings live in `common` under `filterBar.*`, in all eight locales (`apps/web/src/locales/`).
  Operator labels stay `common:filters.operators.*` (verified, `locales/en/common.json:546`). Field
  labels come translated from the page's catalog. The device preset keeps its `devices` keys.

### 2.8 Who adopts it first

1. **Devices**, by extracting the bar from `DeviceFilterToolbar` with no visible change. Its tests are
   ported, not deleted (list spec §9 precedent).
2. **Alerts.** It has the closest server (the device condition group already exists), it is second in
   the review order (`ui-coherence.md` §5.1), and it is the last user of the legacy
   `filters/DeviceFilterBar.tsx` (verified, `AlertsPage.tsx:19, 820`), which then goes.
3. **Tickets**, whose hand-built filter component takes 26 props (verified,
   `TicketQueueFilters.tsx:14-44`) and splits its state between hash and memory.
4. Then one page per PR: Scripts, Patches list, Software inventory, Threats, Fleet findings, Backup jobs,
   Monitors, Flows (section 9, A1).

## 3. Part 2: the record layout

### 3.1 What exists

No record page uses `PageHeader` (reported: its 13 importers are all list or overview pages). Each record
draws its own header, states and actions.

| Record | Header | Actions | Tabs and their state | Not found / forbidden / error | Source |
|---|---|---|---|---|---|
| Device (`devices/DeviceDetailPage.tsx`, `DeviceDetails.tsx` 1,345 lines, `DeviceActions.tsx` 1,459) | bordered card: name, status pill and badges, identity line (hostname when it differs, OS, agent), "Located in" org and site links, fact chips (`FactPopover`) | one filled primary (Run script online, Wake offline); "More actions" in its own `DropdownRoot`, not `ActionMenu`; remove, restore and delete last after a rule (verified, `DeviceActions.tsx:775-781`) | `OverflowTabs`, about 30 tabs in groups, `useHashState` | 404 says "Device not found"; every other status, 403 included, says "Failed to fetch device" (verified, `DeviceDetailPage.tsx:150-158`); loading is a centred spinner | reported, except as marked |
| Organization (`organizations/record/OrganizationRecordPage.tsx`, `OrgRecordHeader.tsx`) | name, status and type pills, "Workspace" scope line, contact and address lines | "Work here" primary; a hand-rolled More menu with Archive and Merge (verified, `OrgRecordHeader.tsx:324-328`), not styled destructive | `OverflowTabs` with `role="tabpanel"`, `useHashState` | loading, loaded, not found, error; no forbidden (verified, `:48-52`); a local `Centered` card (verified, `:517`) | reported, except as marked |
| Site (`sites/record/SiteRecordPage.tsx`, `SiteRecordHeader.tsx`) | name, `ScopeBadge` linking the org; no status by design (verified, `SiteRecordHeader.tsx:24-27`) | Send message, Edit; no More menu | `OverflowTabs` with `role="tabpanel"`, `useHashState` | loading, forbidden, not found, error (verified, `:22-27`); a second copy of `Centered` | reported, except as marked |
| Ticket (`tickets/TicketWorkbench.tsx`, `TicketFocusHeader.tsx`) | number, subject as `h2`, org `EntityLink`, requester, chips | `ActionMenu` More: Move, Merge, Delete (destructive, after a separator) | hand-written `role="tablist"`, tab in `useState` (verified, `TicketWorkbench.tsx:129, 831`); two panes at 1024 px and up | 403 and 404 both "not found"; other errors retry | reported, except as marked |
| Configuration policy (`configurationPolicies/ConfigPolicyDetailPage.tsx`, `page/PolicyHeader.tsx`) | name, status pill, inheritance lines, "Managed by organization" as plain text | Activate, Deactivate, Archive, Restore inline; no More menu | a feature rail instead of tabs, `useHashTab` | spinner; any error is one box; no 403/404 distinction | reported |
| Flow (`flows/FlowDetailPage.tsx`) | name, meta row with `ScopeBadge` | Enable, Run now, Disable, Edit, Delete inline | hand-written `role="tablist"` (verified, `:280`), `useHashTab` | loading renders nothing; not found and error are bare paragraphs | reported, except as marked |
| Device group | no record page: cards on `devices/DeviceGroupsPage.tsx`, "View devices" opens `/devices` filtered by the group | Edit, Delete, `ActionMenu` with one item | none | none | reported |

**Shared pieces that already exist** (reported unless marked):

- `shared/OverflowTabs.tsx`, with `mobileMode="scroll"` (verified, `:81-100`) and
  `overflowTabId` / `overflowPanelId` helpers.
- `layout/Breadcrumbs.tsx`, items `{ label, href?, title?, description?, onClick? }` (verified,
  `:9-21`), used by 16 components including the device, site and policy pages.
- `shared/RecordJumpOffs.tsx`: count tiles that open a set (verified, `:54-60`); org and site overviews.
- `shared/FactPopover.tsx`: a header fact chip with a read-only panel; device header only.
- `shared/ActionMenu.tsx` with `tone: 'destructive'` and `separatorBefore`.
- `shared/EntityLink.tsx` and `shared/ScopeBadge.tsx`.
- `hooks/useRecordPageContext.ts` (anchors the AI assistant to the record) and
  `layout/usePageItemName.ts` (browser tab title).
- `PinnedDeviceList` (verified, `devices/DevicesPage.tsx:309-323`), mounted by the org and site Devices
  tabs with `hashPrefix: 'devices'` (verified, `organizations/record/OrgDevicesTab.tsx:44-50`), and
  `HostedDeviceList` (`DevicesPage.tsx:338-371`), mounted by list pages, not records.
- The org and site records repeat the same tab pattern (`visibleTabs`, `tabFromHash`, a fallback tab,
  `role="tabpanel"`) and the same `LoadState` union.

### 3.2 Shape: `RecordPage` and its parts

In `components/shared/record/`. The page supplies data and descriptions; the shell owns the load, the
states, the header layout, tab state and the panels (OD-4). The parts are exported for the two records
that keep their own body (OD-5). The shell also has a controlled mode: a page that must own its data
(the ticket's optimistic updates) passes `record` and `status` instead of `load`, and a page that owns
its navigation (the policy's feature rail) passes `activeTab` and `onTabChange`. Either way the
header, states and actions are the shell's.

```ts
interface RecordPageProps<T> {
  kind: EntityKind;                           // 'device' | 'org' | 'site' | 'ticket' | 'policy' | 'flow' | 'group' | …
  id: string;
  /** Rejects with RecordLoadError so the shell can pick the state. */
  load(id: string, signal: AbortSignal): Promise<T>;
  header(record: T): RecordHeaderSpec;
  tabs(record: T, ctx: RecordContext): RecordTab<T>[];   // Overview first (rule 13)
  breadcrumbs(record: T): BreadcrumbItem[];
  /** What a not-found record may still say (an archived or merged organization). */
  notFoundDetail?(id: string): Promise<ReactNode | null>;
  /** Called with the loaded record: AI context and the browser tab title. */
  context?(record: T): { orgId: string | null; label: string };
  testId: string;
}

interface RecordLoadError {
  kind: 'forbidden' | 'notFound' | 'error' | 'timeout';
  message?: string;                           // the server's, for error and timeout
}

interface RecordHeaderSpec {
  title: string;
  /** Machine identifiers in mono (DESIGN.md Mono-for-Machines): hostname, ticket number, slug. */
  identity?: Array<{ label: string; value: string; mono?: boolean }>;
  /** Omitted for an object with no lifecycle (a site). Default-is-silent applies (DESIGN.md). */
  status?: { label: string; role: 'neutral' | 'info' | 'success' | 'warning' | 'danger' };
  /** Whose record this is (rule 10): organization and site as EntityLinks, or a ScopeBadge. */
  scope: { orgId: string | null; orgName?: string; siteId?: string; siteName?: string; partnerWide?: boolean };
  facts?: ReactNode[];                        // FactPopover chips
  banners?: ReactNode[];                      // archived, isolated, paused: a state of the object, not a page state
  /** The record surface of the object's action registry (list spec §3.4). */
  actions: ObjectAction<T, never>[];
}

interface RecordTab<T> {
  id: string;                                 // the hash tab segment
  label: string;
  count?: number;
  permission?: string;                        // absent from the strip without it
  secondary?: boolean;                        // goes to OverflowTabs' More
  render(record: T): ReactNode;
}
```

### 3.3 Header

- **Title** is the object's name as an `h1` (the ticket's `h2` is debt). The browser tab title follows
  it through `usePageItemName`.
- **Identity line** under the title: the machine identifiers a technician copies, in mono, wrapped.
- **Status** is one pill with a text label, drawn only when it says something (DESIGN.md
  Default-Is-Silent and Status-Is-Status). Lifecycle badges (pending reboot, isolated) are `facts` or
  `banners`, not more status pills.
- **Scope line** (rule 10): "Organization · Site" as `EntityLink`s, or `ScopeBadge` for a partner-wide
  or system object. When the organization switcher points elsewhere, the line says so and offers to
  switch, as the device and org records do today (reported).
- **Actions** come from the object's action registry, `record` surface, so the record, the row menu and
  the bulk bar gate an action the same way (list spec §3.4, #13116). The registry type already has that
  surface (verified, `shared/list/types.ts:163`) and the device record already reads it (verified,
  `devices/DeviceActions.tsx:464-468`); what differs today is how each record draws the menu:
  - at most one filled primary action, on the right (D1 spirit; the device's Run script or Wake);
  - every other action in **More actions**, an `ActionMenu` (rule 3; replaces the device's
    `DropdownRoot` and the org's hand-rolled menu);
  - destructive actions last in More, after a separator, with `tone: 'destructive'`, and confirmed with
    `ConfirmDialog` (rules 9 and 14). They are never inline buttons (the flow's inline Delete is debt);
  - a disabled action says why (rule 9). The reason is visible text in the menu item's description,
    not only a hover `title` (#14316 found the hover-only case on the device record).
- **Breadcrumbs** (`layout/Breadcrumbs`): partner scope, organization, the object's home list, the
  record. They replace the back icon buttons on the site and policy records. The site record's trail
  moves from "Settings → Sites" when the site record moves out of settings (#14529).

### 3.4 Tabs

- `OverflowTabs` (rule 13), with `mobileMode="scroll"` on every record, and a `role="tabpanel"` wrapper
  using `overflowPanelId` (as the org and site records do).
- **State:** the hash tab segment, `#<tab>`, through `lib/hashParams.ts`'s grammar (rule 12). A list
  inside a tab prefixes its keys with the tab id: `#devices&devices.filters=…` (verified, org and site
  Devices tabs). The shell passes `knownTabs` so the list codec keeps the tab segment.
- An unknown tab, or one the viewer lacks permission for, falls back to Overview and rewrites the hash
  with `replaceState`, instead of a blank panel.
- **Hash ownership.** The shell owns only the tab segment. It keeps every key it does not own: a hosted
  list's prefixed keys, a selection segment (`#<tab>/<selection>`, `lib/hashParams.ts` grammar), and
  deep links a record already reads, such as the device record's execution and section hashes
  (reported, `devices/DeviceDetails.tsx:298-328`) and its legacy `#chat` rewrite. A tab change is a
  history entry; a fallback rewrite is not.
- **Drafts survive tab switches.** A draft that a tab edits lives above the tab, as the site record does
  (verified, `sites/record/SiteRecordPage.tsx:64-65`). The shell may unmount inactive panels; a page
  that needs state to survive keeps it in the page.
- **Overview first** (rule 13). Everything attached to the object is a tab or a link from the record
  (rule 13).
- Tab counts use `OverflowTab.count` and are links to the set where the set has a list (rule 5).

### 3.5 Overview layout

- **Container records** (organization, site, device group): `RecordJumpOffs` first, one tile per
  attached set (devices, policies, alerts, tickets, software, networks), each opening its list already
  filtered (rule 10; scenario S2). Then summary cards.
- **Leaf records** (device, ticket, flow, policy): a main column and a **side facts** column,
  `lg:grid-cols-[minmax(0,1fr)_20rem]`, stacking below `lg`. Side facts are one `RecordFacts` `<dl>`
  (generalized from the site's local `Fact` helper, reported `SiteOverviewTab.tsx:30-39`), label and
  value, values through the shared formatters (rule 4) and `MissingValue` (Part 3).
- The device's collapsible activity rail (reported, `DeviceDetails.tsx:1106-1109`) is that side column.

### 3.6 Hosting a list

A record hosts a list of devices with `PinnedDeviceList` when the record pins one organization (org,
site) and with `DeviceListView` scoped by group or preset otherwise (a device group's members). The tab
passes `hashPrefix` equal to its tab id. A record never draws device rows itself (rule 1;
`no-new-device-tables.test.ts`). Other objects' lists in a tab (an org's tickets) use `ObjectList` with
the same prefix rule once their preset exists.

### 3.7 Record states

| State | When | What it shows |
|---|---|---|
| Loading | first load | header skeleton (title bar, identity line, one action), tab strip skeleton, panel skeleton; no spinner (Part 3) |
| Not found | 404 | `NotFoundState`: "This <object> was not found", a link to its home list, and `notFoundDetail` when the page has one (an archived or merged organization, reported `OrganizationRecordPage.tsx:336-400`) |
| Forbidden | 403 | `AccessDenied` (no retry, by design: verified `shared/AccessDenied.tsx:15-22`) with a link to the home list |
| Error | network, 5xx | `ErrorState` with the server's message and Retry |
| Timeout | typed timeout | `ErrorState` with "took too long" copy and Retry |

The shell shows what the server returned for the record's own read: 404 as not found and 403 as
forbidden. The device record (403 as "Failed to fetch device") and the ticket (403 as not found) change
to match. Whether a record the user cannot see is a 403 or a 404 is the server's choice, made in the
route, and the page does not reinterpret it. The ticket route already answers 404 for a ticket whose
device is outside the caller's sites (verified, `routes/tickets/tickets.ts:176-181`); that stays as it
is. The organization record's lifecycle and history fallback after a 404 (reported,
`OrganizationRecordPage.tsx:336-389`) is its `notFoundDetail`, authorized on its own.

**State precedence.** The record's own read decides the page state. A section or tab that fails after
the record loaded is a section failure (Part 3, partial failure). A background refresh that fails
keeps the loaded record on screen and does not replace it with an error (the ticket's background
reconcile already works this way, verified `tickets/TicketWorkbench.tsx:185-190`).

**Organization required** does not apply to a record: a record names its organization. A record opened
while the switcher points at another organization loads under the record's organization and says so in
the scope line (3.3).

**A tab that fails** shows its own state inside the panel (Part 3, `size="sm"`). The header and other
tabs stay. A tab whose permission is missing is absent from the strip, not a forbidden panel.

### 3.8 Narrow widths

- Below `md`: the header stacks (title, identity, scope, then actions on their own line), as
  `PageHeader` does (verified, `shared/PageHeader.tsx:3-19`; layout reported `:39`).
- Below `sm`: the primary action stays a button; everything else is in More. The device record's
  bottom sheet (reported, `DeviceActions.tsx:993-996`) becomes the `ActionMenu`.
- Fact chips wrap; tabs scroll (`mobileMode="scroll"`); side facts drop below the main column.

### 3.9 The contract a new record page implements

1. Mount `RecordPage` from `pages/<object>/[id].astro` (or the object's own route), at one URL (rule 11),
   and register the root in `recordRoots.ts`.
2. Supply `load` that rejects with a typed `RecordLoadError`.
3. Supply the header spec, with actions from the object's registry (`record` surface).
4. Supply tabs, Overview first, each with its permission.
5. Use `EntityLink` for every named object in the page (rule 2).
6. Host device lists through `PinnedDeviceList` or `DeviceListView` with the tab's hash prefix.
7. State the page type "Record" in the PR statement (`ui-coherence.md` §6).

## 4. Part 3: the state components

### 4.1 What exists

| Part | Props | Users | Source |
|---|---|---|---|
| `shared/EmptyState.tsx` | `icon?, title, description?, intro?, action?, secondary?, size?: 'sm' \| 'md', variant?: 'framed' \| 'plain', testId?, className?, headingLevel?` (verified, `:4-30`) | 25 files | reported count |
| `shared/AccessDenied.tsx` | `message?, testId?`; `role="alert"`; no retry by design (verified, `:4-39`) | 45 files | reported count |
| `shared/OrgRequiredState.tsx`, `OrgRequiredGate.tsx` | `description?`; quick pick of up to six organizations (verified, `OrgRequiredState.tsx:11-20`) | 5 and 4 files | reported count |
| `shared/OrgLoadFailedState.tsx` | `error?`, with retry | 7 files | reported |
| `shared/FeatureGate.tsx` | `feature, mode?: 'page' \| 'section', fallback?`; page mode renders "Not found" (verified, `:28-53`) | 10 files | reported count |
| `shared/FeatureLock.tsx` | `locked, why, upgradeHref?` (entitlement) | 2 files | reported |
| `shared/IslandErrorBoundary.tsx` | `island`; fallback with `role="alert"` and retry | 1 file | reported |
| `shared/list/ListStates.tsx` | the list's loading, empty, no match, error, timeout, forbidden, org required (verified, `:7-154`) | `ObjectList` | verified |

Missing (reported): a shared error state, loading state, spinner, page skeleton, not-found state,
partial-failure notice, and a cell for a missing value.

**How pages do it today** (counts are non-test files, reported):

- **Loading.** 393 files use `animate-spin`; 283 reference `Loader2`; 62 use `animate-pulse`. The list
  draws a skeleton in its own column layout (verified, `ListStates.tsx:43-68`) and dims rows on a refetch
  over 300 ms (verified, `useDelayedFlag`, `:29-41`).
- **Error.** 78 files carry a literal "Failed to load" in code; 303 use `role="alert"`. Local
  one-offs: `CatalogLoadError` (`settings/RoleManager.tsx:461`), `LoadFailed` in two files.
- **Forbidden.** 136 files check `status === 403`; 16 keep their own `setForbidden` or
  `setAccessDenied`. At least one renders AccessDenied with a hard-coded English string
  (`settings/RolesPage.tsx:393`).
- **Organization required.** "Select an organization" appears on 40 lines in 13 locale files, a sign of
  per-page prompts (inferred). The list's own org-required state is a plain `EmptyState` titled "Choose
  an organization" (verified, `ListStates.tsx:141-152`; `locales/en/common.json:3154`), not
  `OrgRequiredState` titled "Select an organization": two copies of one state already disagree.
- **Feature off.** Server-side rewrites to 404 for a feature the server hides (reported,
  `pages/c2c/index.astro:8`); `FeatureGate` page mode shows "Not found"; `FeatureLock` shows the reason
  and an upgrade link for an entitlement; ad hoc copy elsewhere (`settings/WispMemoryPage.tsx:174-184`).
- **Partial failure.** No shared part. `security/SecurityDashboard.tsx:731-740`,
  `reports/ReportsList.tsx:838-842` and `organizations/board/RollupBand.tsx:89-93` each draw their own;
  `backup/SLADashboard.tsx:116` builds an English string; `security/EdrSummaryPanel.tsx:76-100` drops a
  failed section silently.
- **Missing values.** A literal em dash (U+2014) appears in 203 files. Eight files define their own
  dash constant, in three different characters (em dash, en dash, hyphen). An accessible version
  exists in the device list:
  `dash(t)` in `devices/list/deviceColumnCells.tsx:61` draws an `aria-hidden` dash with words for screen
  readers (verified, `:58-66`). "Not reported" is used as words on the security pages.
- **Outcomes of actions.** `runAction` (`lib/runAction.ts:114`) toasts every mutation outcome and throws
  `ActionError` (rule 9; guarded by `no-silent-mutations`). `showToast` (`shared/Toast.tsx:77`) is the
  host. `ConfirmDialog` confirms (rule 14).

### 4.2 The shared set

In `components/shared/states/`, re-exported from `components/shared/`. `ListStates` and the record
shell draw from it, so a list and a record say the same thing for the same state.

| Part | Props | Use |
|---|---|---|
| `LoadingState` | `layout: 'rows' \| 'record' \| 'cards' \| 'block'`, `columns?`, `rows?`, `label?`, `testId` | first load of a region; `role="status"` with a label |
| `InlineSpinner` | `label` (sr-only), `size?` | inside a control that is busy (a button, a refresh icon), never for a region |
| `EmptyState` | as today | nothing exists yet |
| `NoMatchState` | `onClearFilters?`, `object?` | the filter or search excludes everything |
| `ErrorState` | `message?`, `onRetry?`, `kind?: 'error' \| 'timeout'`, `size?: 'sm' \| 'md'`, `testId` | a load failed; `role="alert"` |
| `AccessDenied` | as today | 403 |
| `NotFoundState` | `object`, `homeHref`, `detail?` | 404 on a record |
| `OrgRequiredState` | as today | a page or list that needs one organization in fleet view |
| `FeatureOffState` | `reason: 'org' \| 'plan'`, `where?: { label, href }`, `upgradeHref?` | the feature exists and is off for this organization or plan |
| `PartialFailureNotice` | `failed: string[]` (translated section names), `onRetry?` | some sections loaded and some did not; `role="status"` |
| `MissingValue` | `reason: 'notReported' \| 'notApplicable' \| 'unknown' \| 'none'`, `hint?` | a cell or fact with no value |

`ListStates` keeps its API (`ListStateOverrides` stays) and renders these parts. Its org-required state
becomes `OrgRequiredState`, so the two copies above become one.

### 4.3 Copy and behaviour rules

**Empty.** Says what is missing and what to do next, in that order (rule 15). The title names the object
("No scripts yet"), the description says how one comes to exist ("Scripts you add or import appear
here"), and the action is the page's primary action when the viewer can take it. With no permission to
create, the action is absent and the description says who can. "Nothing here yet" alone (the list's
default, verified `common.json:3146`) is a fallback, not copy a page ships.

**No match.** "No <objects> match" plus one line naming what narrowed it ("Try removing a filter or
changing the search"), and Clear filters. Never the empty state's call to create. A preset that excludes
everything (a device group with no members) is empty, not no match: the action is to edit the rule.

**Loading: skeleton or spinner.**

- A region that will show content (a list, a record, a card) shows `LoadingState` in that content's
  shape. No centred spinner for a page or a section.
- A control that is busy shows `InlineSpinner` inside itself and keeps its label.
- Nothing appears for the first 300 ms (`useDelayedFlag`, verified `ListStates.tsx:29-41`). A refetch
  keeps the previous content, dimmed, as the list does.

**Error with retry.**

- Shows the server's message when it has one (`extractApiError`), otherwise a fallback that names what
  failed ("The alerts could not be loaded").
- Offers Retry when the failure can pass: network, 5xx, timeout, 429. A 400 shows the message without
  Retry, because the same request will fail again. A 401 shows nothing (the auth redirect handles it, as
  `runAction` does).
- A load failure is drawn in place, never as a toast. Toasts are for outcomes of actions (`runAction`,
  rule 9).

**Forbidden vs not found.** 403 is `AccessDenied`; 404 is `NotFoundState`. The page shows what the server
returned (3.7). A list or tab the viewer has no permission for is absent from navigation; a forbidden
state is for a URL the viewer opened anyway.

**Organization required.** Only for features that are set up per organization and have no fleet view.
The page's description sentence says why ("Network monitoring is set up per organization"). While the
organization context is still loading or failed to load, the page uses `OrgRequiredGate`, which
already tells the three apart (reported, `shared/OrgRequiredGate.tsx:36-43`), not a bare prompt.

**Precedence.** One order everywhere, as the list has it (verified, `ObjectList.tsx:465-473`):
organization required, then forbidden, then timeout, then error, then loading, then no match or empty.
A primary failure (the list's or the record's own read) replaces the content. An optional section's
failure is a partial failure (below). A failed background refresh keeps what is on screen and says so
in a small notice, never a full error state.

**Feature off.**

| Case | Shows |
|---|---|
| A preview feature not switched on for this partner | the route is not found, as today: previews are hidden (`ui-coherence.md` §2, Preview feature) |
| Off for this organization (a setting) | `FeatureOffState reason="org"`: what is off, and a link to where it is switched on (rule 10: "says where to change that") |
| Not in the plan | `FeatureLock` / `FeatureOffState reason="plan"` with the upgrade link |

**Partial failure.** When some sections of a page load and others do not, the page shows what loaded and
one `PartialFailureNotice` at the top naming what did not, with Retry for those sections. The failed
section shows `ErrorState size="sm"` in place. A section is never dropped silently
(`EdrSummaryPanel.tsx:76-100` is the case to fix).

**Missing values.** One component, four meanings, each with words for screen readers and a visible
dash or word:

| Reason | Visible | Screen reader | Example |
|---|---|---|---|
| `notReported` | "Not reported" in a filterable column, a dash elsewhere | "Not reported" | a device has sent no security report |
| `notApplicable` | dash | "Not applicable" | a network asset has no agent version |
| `unknown` | "Unknown" | "Unknown" | the device reported a value Breeze cannot read |
| `none` | "None" or `0` | same | a device with no alerts |

The visible dash is one character everywhere (the em dash, U+2014, which 203 files already use, reported).
"Not reported" in a filterable column matches the quick filter of the same name (verified, the
`excludes` comment at `DeviceFilterToolbar.tsx:92-98`), so what the user reads is what they can filter
on (rule 6). The glossary (rule 4) gains rows for "Not reported" and "Not applicable".

**Confirms and toasts.** Unchanged and decided: `ConfirmDialog` for what is destructive or hard to undo,
the same way on every page (rules 9 and 14), and `runAction` for every mutation's outcome. The state
parts never confirm and never toast.

### 4.4 Lists and records use the same parts

| State | List (`ObjectList`) | Record (`RecordPage`) | Tab or section |
|---|---|---|---|
| Loading | `LoadingState layout="rows"` in the column layout | `layout="record"` | `layout="block"` |
| Empty | `EmptyState` from the preset | n/a | `EmptyState size="sm" variant="plain"` |
| No match | `NoMatchState` | n/a | `NoMatchState` |
| Error / timeout | `ErrorState` | `ErrorState` | `ErrorState size="sm"` |
| Forbidden | `AccessDenied`, drawn alone (verified, `ObjectList.tsx:475-485`) | `AccessDenied` | tab absent |
| Not found | n/a | `NotFoundState` | n/a |
| Org required | `OrgRequiredState` | n/a | n/a |

### 4.5 Guard tests

Guards on `main` today, each with a shrink-only baseline in `lib/__tests__/baselines/` and the helper
`lib/__tests__/uiCoherenceGuard.ts` (verified: `checkGuard` `:134`, `compareToBaseline` `:113`,
`readBaseline` `:86`):

| Guard | Baseline (lines) | Part that shrinks it |
|---|---|---|
| `no-handwritten-tablist` | 27 | record layout (flow, ticket, and others as they move) |
| `no-fixed-inset-overlay` | 79 | filter bar (its drawer is the shared `Drawer`) and records (their dialogs) |
| `no-window-confirm` | 24 | records (destructive actions through `ConfirmDialog`) |
| `no-locale-date-time` | 61 | record facts (shared formatters) |
| `no-new-device-tables` | 6 | unchanged here |
| `no-orphan-pages` | 59 | unchanged here (`[param]` records are exempt) |

Counts verified with `wc -l`. `no-silent-mutations` and `no-clipped-tables` keep in-file allowlists,
not baseline files (reported).

New guards, one per part, each in the same style (OD-7):

- **Filter bar:** `no-legacy-device-filter-bar`: no importer of `filters/DeviceFilterBar.tsx` (baseline
  one file, `AlertsPage.tsx`, then zero and the file goes). And `no-handwritten-list-search`: a
  non-test `.tsx` outside `components/shared/` that renders an `<input` with a search placeholder or
  `type="search"` in the same file as a list source (`ObjectList`, `ResponsiveTable`, `<table`). Its
  baseline is generated by its own scan (about 109 candidates by the line grep, reported).
- **Record layout:** `record-pages-use-record-layout`, against a registry of record roots
  (`components/shared/record/recordRoots.ts`: object kind, route, root component, and a declared variant
  for ticket and policy, OD-5). Every registered root imports `RecordPage` or its parts, or is in the
  baseline. A dynamic route is not a record by its path alone: the 42 `[param]` route files (verified,
  `find apps/web/src/pages -name '*.astro' | grep -c '\['`) include remote tools and editors, and
  `/tickets/[id]` mounts the queue (verified, `pages/tickets/[id].astro:9`). A second check fails when a
  `[param]` route is neither registered nor listed as "not a record", so a new record cannot skip the
  registry.
- **States:** `no-local-missing-value`: no new `const *DASH =` and no new local `dash(` helper outside
  `components/shared/` (baseline eight files, reported).
- **States, behaviour:** a lexical 403 guard was considered and dropped (OD-7): a hook may classify a
  403 without rendering anything (verified, `hooks/useSiteFromHash.ts:154-158`), so "checks 403 but
  imports no state part" is not a defect. Instead, the shared loaders (`ObjectList`'s source,
  `RecordPage`'s `load`) carry tests that a 403 renders `AccessDenied` and a 404 `NotFoundState`, and
  rule 15 stays a lens and browser check (`ui-coherence.md` §7: rules 3, 5 to 10 and 15 need a person).

These are lexical guards and can be fooled, as the list spec says of its own (§3.15). They make the
shared part the obvious path; the lens (Part 4) is the check.

## 5. Part 4: plan for reviewing existing pages

This is the D8 feature. It follows `ui-coherence.md` §5 and the two sweep skills
(`.claude/skills/ui-qa-sweep/SKILL.md` for a whole-app pass, `.claude/skills/pre-release-sweep/SKILL.md`
for the doc, the fix-small rule and the paper-cut checklist issue).

**Enumerate.** Start from `apps/web/src/pages/**/*.astro`: 227 route files, 42 with a `[param]` segment,
47 under `settings/` (verified by `find`). Drop redirects and auth pages (the `no-orphan-pages` scan
already detects redirects). Map each remaining page to one component and one page type (rule 13: list,
record, editor, overview) and to one area, taken from the sidebar sections in `layout/Sidebar.tsx`. The
inventory is a table in `docs/testing/ui-coherence/README.md`: route, component, type, area, status.

**Lens.** Per page, the fifteen marks of `ui-coherence.md` §3 (Pass, Partial, Fail, n/a), each Partial or
Fail with evidence (`file:line` or a click path, and "verified in code" or "verified in the app"), cost
(A, B, C) and fix size (S, M, L). Run in code first, then in a running stack, for every page in waves
R1 to R7 below; later waves may be code-only where no stack is needed to see the mark.

**Record.** One file per page, `docs/testing/ui-coherence/<page>.md`, with the marks and findings
(`ui-coherence.md` §5.2). Findings go to GitHub in two shapes (§5.3, file by fix):

- a finding the shared part fixes goes on that part's issue, with the page added to its list;
- page-specific findings go on **one checklist issue per area**, labelled `qa-sweep`, in the form the
  pre-release sweep uses (#14316: a heading per page, one line per finding with where to see it, ticked
  with the fixing PR).

**Severity.** Cost first, then fix size: A-S, A-M, B-S, then the rest (§3). An A on an acceptance
scenario (§4) is filed even when it is L.

**Fix or file.** Fixed in the review pass: S items that swap in a shared part that exists, in one file,
with no tenancy, auth, migration, billing or agent surface, red test first (pre-release sweep Phase 4's
"small"). Filed: M and L, anything waiting on a part not built yet, and anything on those surfaces.

**Ratchet.** A page that passes a rule with a guard leaves that guard's baseline in the same PR
(§5.5).

**Order of areas** (§5.1, by use):

| Wave | Area | Main pages |
|---|---|---|
| R1 | Devices | Devices list, device record, device groups, unassigned devices |
| R2 | Alerts | Alerts, alert rules |
| R3 | Tickets | queue, ticket workbench |
| R4 | Scripts and Automations | scripts, flows, jobs |
| R5 | Patches and software | patches, vendor updates, software inventory, catalog, software policies |
| R6 | Configuration policies | configuration policies, audit baselines, CIS hardening |
| R7 | Organizations and sites | organization board, org record, site record |
| R8 | Dashboard and reports | dashboard, reports, analytics, logs, audit |
| R9 | Security | threats, vulnerabilities, encryption, firewall, EDR, DNS security, PAM, Security Response |
| R10 | Monitoring and discovery | monitoring, discovery, network assets, topology, printers |
| R11 | Backup | backup, DR, cloud-to-cloud |
| R12 | Billing | billing, contracts, quotes, invoices |
| R13 | Settings and administration | settings pages, admin |
| R14 | The rest | AI, Wisp, remote, endpoint messages, anything left in the inventory |

**Tracking.** One feature (D8) with one wave sub-issue per area, registered through the
feature-lifecycle tooling when the owner approves this plan.

**Estimate.** 14 review waves, one area each (inferred from the inventory size, about 13 pages a wave,
not measured). Each wave ends by rerunning the §4 scenarios that touch its area and updating the "today"
column (§5.6). Waves R1 to R7 depend on the filter bar and state parts for most of their fixes, so their
findings will be mostly filed, not fixed, until those parts land (OD-8).

## 6. Out of scope

- **Saved or named views** for non-device lists (OD-3), and per-user column views beyond the list spec.
  Domain objects that are saved queries today (log search's saved queries, reported
  `logs/LogSearch.tsx:132-148`) keep working; they are not filter-bar state.
- **A device filter on endpoints that have none** (tickets, scripts). Each is an API change for its
  object, with its own permission gate, before that list's bar offers device fields.
- **A filter-condition endpoint for every object** (OD-1 A). Each object takes one when it needs it.
- **Counts per quick filter in the list response** (2.6).
- **The device group record** (OD-6), beyond reserving its shape here.
- **Editor and overview page skeletons** (rule 13's other two types). Settings rule 7 already governs
  the editor's save pattern; the dashboard is #6721 and #13139.
- **Moving other objects' lists onto `ObjectList`** (alerts, tickets, scripts presets): a later feature
  (list spec §7); the filter bar does not wait for it.
- **The portal and mobile apps.** D7: rules 2, 4, 9 and 15 apply there, so the copy rules in 4.3 apply;
  the components do not.
- **Visual redesign.** Every part uses the existing recipes in `apps/web/DESIGN.md`.
- **API endpoint changes.** None is required: the filter bar adopts through each page's existing params
  (OD-1), and Alerts' device condition group already exists (2.1). The prefixed keys never reach the API
  (2.5). No table, column, RLS policy, cascade or export registration changes.

## 7. Open decisions

**Rulings (owner, 2026-12-19).** The decisions below are settled as follows. The text of each
decision is kept as the record of the options.

- OD-1: B. The condition group lives in the hash, the page translates it to its endpoint's existing
  parameters, and only filters the endpoint can take are offered. Author and independent read agreed.
- OD-2: A. One group, device fields under `device.`, as one subtree under the top-level AND, with the
  two preconditions the independent read named. Author and independent read agreed.
- OD-3: A, ruled by the owner. A non-device list's filter is not saved: the link is the view, and
  device conditions can be saved as a device group.
- OD-4: A. One record shell with exported parts and a controlled mode. Author and independent read
  agreed.
- OD-5: A, ruled by the owner. The ticket workbench and the configuration policy page adopt the shared
  header, actions and states, and keep their own bodies.
- OD-6: A, ruled by the owner. A device group gets a record page (Members, Rule, Used by) as a later
  feature. The Device Groups page is unchanged until then.
- OD-7: C. Keep the dash guard, test 403 behaviour in the shared loaders, guard a registry of record
  pages. The author adopted the independent read's position.
- OD-8: A, ruled by the owner. The page review starts now with the parts that exist. Small swaps are
  fixed in each pass; anything that needs a part from this spec is filed against that part.

**Independent read.** The author formed a position on each decision first, then put them to `codex exec`
(`gpt-6.3-astra`, read-only, `xhigh`, stdin closed) with the facts in sections 2 to 4. Codex read the
code itself. It agreed with seven of eight positions and disagreed with OD-7. Codex citations that the
body relies on are marked verified where the author re-read them, and reported where not. What it changed:

- `supports` judges the whole group, not one field and operator (2.3; tickets take one status but
  several types, verified).
- An unreadable filter is a state, not an empty filter; a shared link never widens silently (2.5).
- Device conditions: an intact subtree with OR allowed inside it, the prefix stripped before sending
  or saving, the `device.custom.<key>` validator gap, the `devices.read` gate and the 8,000-character
  cap on Alerts (2.5).
- "Save device conditions as group" says what it leaves out (2.5).
- The record shell has a controlled mode for the ticket's optimistic data and the policy's rail (3.2);
  hash ownership and drafts that survive a tab switch (3.4); state precedence (3.7, 4.3); a 404 the
  server chose stays a 404 (3.7).
- The record guard checks registered record roots, not every `[param]` route (4.5).

Each decision below stands alone. Where Codex's position differs from the author's, both are given.

**OD-1. How a non-device list's filter reaches its server.**
Context: every list must use one filter language (rule 6), and the bar stores its state as a
`FilterConditionGroup` in the URL hash, as device lists do. Only device lists have an endpoint that
compiles a whole group (`POST /devices/query`). Alerts, tickets, patches and scripts take flat query
params such as `status=` and `priority=`; Alerts also takes a device condition group.
- A: every object first gets a server-side field catalog, and its list endpoint accepts a whole
  condition group. Pages adopt the bar after their API wave.
- B: the bar writes the condition group to the hash; each list's source translates it to the
  endpoint's existing params and declares, through `supports`, exactly which filters it can send. The
  bar offers nothing else. An endpoint takes the whole group later, one object at a time.
- C: chips map straight to params, with no condition group.

**Recommend B.** Pages adopt without waiting on an API wave, and links keep working when an endpoint
later takes the group. Codex agrees, and added that `supports` must judge combinations and values, not
just fields, and that a server-paged list never filters in the browser to fill the gap.

**OD-2. Device conditions on a non-device list.**
Context: technicians want "alerts on Windows devices" or "alerts for this device group" with the same
chips as Devices (rule 6). `GET /alerts` already takes a device condition group as a separate parameter.
- A: one condition group; device fields carry a `device.` prefix and sit as one subtree under the
  top-level AND. The source strips the prefix and sends the subtree as the endpoint's device filter.
  OR inside the subtree is allowed; OR across alert and device fields is refused until the endpoint
  compiles a whole group.
- B: a second hash key and a second group for device conditions, mirroring the Alerts API.

**Recommend A**: one chip row and one language for the user. Codex agrees, provided the list's hash
decoder accepts `device.custom.<key>` first (the shared validator rejects it today) and device fields are
offered only to users with `devices.read`.

**OD-3. Saving a non-device list's filter.**
Context: rule 6 and D9 make the device group the one saved set of devices. The shared list spec left
named views out. A technician on Alerts may want to keep "critical alerts on servers in group X".
- A: no save for the list's own conditions; the link is the shareable view. The device conditions can be
  saved as a device group ("Save device conditions as group"), which then filters by reference.
- B: per-user named views for every list, stored in `users.preferences`.
- C: a saved-filter object per object type.

**Recommend A.** B and C bring back a second saved object, which D9 retired for devices. Codex agrees.

**OD-4. The record shell's shape.**
Context: the device, organization, site, ticket, policy and flow records each draw their own header,
load states, tab state and menu. They differ most in states (the device shows a 403 as "Failed to
fetch", the flow shows nothing while loading) and in tab state (two hand-written tab strips, one in
memory).
- A: one `RecordPage` shell owns the load, the record states, the header, tab state in the hash and the
  panels. The page supplies a loader, a header description and a tab list. The parts are exported, and
  a controlled mode lets a page own its data or its navigation.
- B: separate parts (header, tabs, states) that each page composes as it likes.

**Recommend A**, because a shell is what stops the states and tab state from drifting again. Codex
agrees, and asked for the controlled mode, which the spec now has.

**OD-5. The ticket workbench and the configuration policy.**
Context: the ticket is a two-pane workspace (conversation and details) that becomes two tabs below
1024 px. The policy has a feature rail instead of tabs, with legacy aliases, a guard against leaving
with unsaved changes, and a create-to-edit transition. Rule 13 says a record has a header, tabs and
Overview first.
- A: both adopt the shared header, actions and states, and keep their own body: the ticket's two
  panes (shared tabs below 1024 px, state in the hash), the policy's rail (in the hash). Both are
  declared variants of the record type.
- B: exempt both from the record layout.
- C: put both on standard tabs with Overview first.

**Recommend A.** Codex agrees, and noted that C would undo a deliberate design in the policy page.

**OD-6. A record page for device groups.**
Context: a device group is referenced by many features (script runs, policies, reports), but has no page
of its own. Today the groups page draws cards, and "View devices" opens the Devices list filtered by the
group. Nothing shows where a group is used, so editing its rule is a blind change.
- A: a record per device group: Overview, Members (the shared device list scoped to the group), Rule
  (for dynamic groups), and Used by (every feature that references it, limited to what the viewer can
  see). Built as a later feature on this layout.
- B: keep the cards page and the filtered Devices list.
- C: a drawer on the groups page.

**Recommend A, as a later feature.** Codex agrees, and added that "Used by" needs a server-side
inventory of references and that the existing review flow for admitted devices keeps its own page.

**OD-7. Guard tests for the state parts.**
Context: guard tests with shrink-only baselines already hold the line on hand-written tab strips,
overlays, confirms and date formatting. State handling is harder to detect by text: 393 files use a
spinner class, and a hook can classify a 403 without drawing anything.
- A: a broad guard on any spinner outside shared parts, with a baseline of about 390 files.
- B (author's first position): narrow lexical guards: no new local dash constant; no new file that
  checks for status 403 without importing a shared state part; every `[param]` route mounts the record
  shell.
- C (Codex's position): keep the dash guard; replace the 403 scan with behaviour tests of the shared
  loaders; guard registered record roots (a registry with declared variants), not every `[param]`
  route; leave rule 15 to the lens and browser runs, as `ui-coherence.md` §7 says.

**Recommend C.** The author moved to Codex's position after checking its evidence: a site hook returns
"forbidden" without rendering (`hooks/useSiteFromHash.ts:154-158`), and `/tickets/[id]` mounts the queue,
not a record. The original B is kept here so the owner can choose it.

**OD-8. When the page review starts.**
Context: `ui-coherence.md` §5 says to build the shared parts before fixing pages, and D8 says the review
starts after the list lands. The list has landed; the filter bar, record layout and states have not.
- A: start the review now. Record the fifteen marks per page, fix S-size swaps to parts that already
  exist, and file everything else against the part that will fix it.
- B: wait until the filter bar and the state parts land, then review.

**Recommend A.** The marks size the remaining parts, and D8's trigger has been met. Codex agrees.

## 8. Test and rollout notes

**Order.** The state parts come first, because both other parts draw them. Then the filter bar and the
record shell in parallel. No page is rewritten wholesale; each adopts in its own PR.

| Wave | Content | Size | Ships alone because |
|---|---|---|---|
| S1 | `shared/states/` (all parts in 4.2), `ListStates` drawn from them (org required becomes `OrgRequiredState`), `MissingValue` replacing the device list's `dash(t)`, `no-local-missing-value` with its baseline, glossary rows | M | additive; the list is its first consumer |
| F1 | `shared/filter/FilterBar`, `useListFilterHash`, object-neutral field categories, the unreadable-filter state (2.5); `DeviceFilterToolbar` becomes its device preset with no visible change; ported tests | L | the device lists are its consumers on day one |
| F2 | The list hash decoder accepts `device.custom.<key>` (2.5); Alerts adopts the bar: own catalog, device conditions to `deviceFilter` behind `devices.read`, search and filters in the hash; legacy `filters/DeviceFilterBar.tsx` removed; `no-legacy-device-filter-bar` lands at zero | M | needs F1 |
| F3 | Tickets queue adopts the bar; `TicketQueueFilters` removed; `no-handwritten-list-search` lands with its baseline | M | needs F1 |
| F4 | Scripts, Patches list, Software inventory, Threats, Fleet findings, Backup jobs, Monitors, Flows: one PR each (A1) | S each | needs F1 |
| C1 | `shared/record/` (`RecordPage`, `RecordHeader`, `RecordTabs`, `RecordFacts`); the site record moves first (it already has all four states); `record-pages-use-record-layout` lands with its baseline | M | needs S1 |
| C2 | Organization record (its `Centered` and tab pattern go), then the flow (its tablist leaves the baseline) | M | needs C1 |
| C3 | Device record: header, More actions from the registry, 403 as forbidden, bottom sheet replaced | L | needs C1; largest record |
| C4 | Ticket and configuration policy: header, actions and states only (OD-5); ticket tab state into the hash | M | needs C1 |
| R1 to R14 | the page review (Part 4), marks and fixes in separate PRs (A3) | per area | R1 can start with S1 (OD-8) |

**Baselines shrink per PR.** Every adopting PR removes its files from each guard baseline it now passes,
in the same PR (`ui-coherence.md` §5.5). A stale entry fails the guard (verified, `compareToBaseline`
fails on entries no longer offending).

**Tests per part.**

- **States:** a component test per part and per state; `ListStates` tests stay green unchanged except
  the org-required copy, which changes on purpose.
- **Filter bar:** the `DeviceFilterToolbar` tests are ported to the bar and the preset; new tests for
  `supports` (an unsendable condition from a pasted link is shown and not sent), narrow-width collapse,
  Escape and focus return, announcements, and the hash round trip through `useListFilterHash`.
  Playwright (`data-testid` only): Alerts filter by a device group, reload keeps it.
- **Record:** a shell test per state (404, 403, 5xx with retry, timeout), unknown and forbidden tab
  fallback, hash round trip with a hosted list's prefix, header actions from the registry with a
  disabled reason that is visible text.
- **Scenarios.** After F2 and C3, rerun `ui-coherence.md` §4 S2, S4 and S7 in a browser and update the
  "today" column.

**PR statement.** Each adopting PR fills `ui-coherence.md` §6 and states which shared parts it now uses
and which hand-written controls it removed. A new locale key is added in all eight locales.

**Release notes.** F2 changes how Alerts filters. C3 changes the device record's menu and its 403
message. Other waves have no user-visible change beyond consistency.

## 9. Amendments at approval (2026-12-22)

The spec was reviewed against `main` at `da4c4ecc95`. The rulings in section 7 stand. Where this section
and an earlier one differ, this section holds.

**A1. More lists are on the shared list now.** Since the spec was written, Scripts, Software inventory,
Monitors, Flows and Backup jobs moved onto `ObjectList` (verified: each mounts it). The rows for Scripts
and Software inventory in 2.1 describe the earlier pages. Three consequences:

- Those five mount the bar through `ObjectList`'s `toolbar`, not through `useListFilterHash`. The hook is
  for Alerts, Tickets, the Patches list, Threats and Fleet findings.
- Backup jobs, Monitors and Flows join F4. Each still draws its own controls or has none.
- The plan re-reads every line number in 2.1 before it relies on it.

**A2. An adopting page keeps the links it has.** Section 2.5 defines the new keys and says nothing about
the old ones. Links with the old keys are in use: the site record and the dashboard build
`/alerts#status=active,acknowledged&severity=critical&site=<id>` (verified, `lib/siteLinks.ts`,
`alerts/alertsHash.ts`), and ticket mail links to `/tickets#<ticket number>` (verified,
`jobs/ticketNotifyWorker.ts`). So:

- The page that adopts the bar reads its old filter keys, turns them into conditions, and rewrites the
  hash with `replaceState`. An old key with a value the page does not know is the unreadable-filter
  state (2.5), not an ignored key.
- When a hash has both `filters` and old keys, `filters` wins and the old keys are dropped.
- `site` is not a filter condition. It stays its own key, read by `useSiteFromHash` and drawn as
  `SiteScopeChip` beside the bar; Clear does not remove it, and the bar's reads wait for `canRead`.
- A selection token (`#<ticket number>`, `#cves/<key>`) is not the bar's. The bar keeps every key and
  segment it does not own, as the record shell does (3.4).
- Builders of links (`siteLinks.ts`, the dashboard, the palette) move to the new keys in the adopting PR.
- Each adopting PR has a test per old link form.

**A3. In the page review, marking and fixing are separate PRs.** Section 5 lets a review pass also fix
small items. Review waves are meant to run side by side, and fixes meet in the same files: the guard
baselines and eight locale files. So each area is one PR that only adds page files under
`docs/testing/ui-coherence/` and its rows of the inventory, and then one fix PR for that area's small
items. Marking PRs run in parallel; fix PRs land one after another. The inventory is one file per area
(`docs/testing/ui-coherence/<area>/README.md`) with an index, so that two areas never edit the same table.
The marks from reading code come first and say "verified in code"; the browser run of R1 to R7 follows
and updates them.

**A4. A review file never describes a possible security gap.** The page files are public. A reviewer who
sees an action, a field or a page that looks as if it lacks a permission, organization or site check
writes nothing about it in the file, the PR or an issue, and hands it to the maintainers privately. The
same holds for the PRs of the shared parts.
