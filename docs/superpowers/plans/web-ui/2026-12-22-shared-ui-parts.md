---
tracking_issue: LanternOps/breeze#14884
---

# Shared State Parts, Filter Bar and Record Layout — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement one wave of this plan task by task. Read the spec, the global
> sections here, then your wave. In every task the failing test is written and seen red first.

**Problem.** Lists filter in a different way on each page, records each draw their own header, tabs and errors,
and the same state ("no permission", "not found", "no value") reads differently from page to page.

**Goal.** One set of state parts, one filter bar and one record layout. Each page adopts them in its own PR, and
no link that works today stops working.

**Spec.** `docs/superpowers/specs/web-ui/2026-12-19-shared-filter-bar-record-layout-states-spec.md`. Section 9
(A1 to A4) overrides the rest. The rulings OD-1 to OD-8 are final. "§" below means that spec.

**Written against.** `main` at `da4c4ecc95`. Nothing under `apps/web/src` or `docs` changed between that commit
and `6c074828ef`, the tip when this was written. Web paths are relative to `apps/web/src/`. Lines drift:
re-check each one before you edit.

**Evidence.** **verified**: the author read the code at that commit. **inferred**: a conclusion, or a fact taken
from the spec, that the wave confirms first. A `path:line` with no label is verified.

**The review of existing pages** is the second plan: `2026-12-22-ui-coherence-page-review.md`.

## What exists

| Part | Today |
|---|---|
| List | `ObjectList` (`components/shared/list/ObjectList.tsx`) has a `toolbar` slot (`:80`), one order of states (`:465-473`) and its state in the hash (`useListHashState.ts`). Scripts, Software inventory, Monitors, Flows, Backup jobs and every device list use it |
| Filter bar | `components/devices/DeviceFilterToolbar.tsx` (801 lines), device lists only. Alerts still mounts the older `components/filters/DeviceFilterBar.tsx` (`AlertsPage.tsx:820`). Every other list draws its own controls |
| Records | site, organization, device, flow, ticket and policy each draw their own header, tabs and errors |
| States | `EmptyState`, `AccessDenied`, `OrgRequiredState`, `FeatureLock` are in `components/shared/`. Loading, error, no match, not found, partial failure and missing value have no shared part outside `ListStates.tsx` |
| Guards | `lib/__tests__/uiCoherenceGuard.ts` with one shrink-only baseline per rule |

## Global constraints

- **Web only.** No table, column, migration, RLS policy or API endpoint changes (§6). F1a changes one type in
  `packages/shared`. A wave that finds it needs an API change stops and amends this plan.
- **Tenant and permission rules every wave keeps**
  - The page sends the same organization and site parameters it sends today. The bar never adds or removes one.
  - `site` stays its own hash key. `useSiteFromHash` resolves it, reads wait for `canRead`, the site is drawn as
    `SiteScopeChip` beside the bar, and Clear does not remove it (A2).
  - Device fields and Groups are offered only with `devices.read` (§2.5).
  - A filter that cannot be read or sent **stops the load**. It never falls back to the unfiltered list, and bulk
    actions are off until it is cleared or edited.
  - A record shows what its own read returned: 403 is `AccessDenied`, 404 is `NotFoundState`. The page does not
    reinterpret it. A tab without its permission is absent, and its panel is never mounted.
  - Hiding a control is not a permission check. The server decides.
- **Links keep working** (A2). Old keys become conditions and the hash is rewritten in place with `replaceUrl`
  (`lib/replaceUrl.ts`), which also tells the sidebar. The *first* request already uses the translated filter. An
  old key with an unknown value is the unreadable state. `filters` wins over old keys, which are then dropped.
- **A possible security gap is never described** in a PR, an issue or a file here (A4). Hand it to the
  maintainers privately.
- Mutations go through `runAction`; destructive ones through `ConfirmDialog`. Every new control has a
  `data-testid`. Existing test ids stay unless a task names the change.
- A new or removed English key changes in all eight locales (`de-DE en es-419 fr-CA fr-FR it-IT pt-BR tr-TR`).
- Public repository: no customer or person names, hosts or environment details.
- **Every PR** targets `main`, carries the `docs/agents/ui-coherence.md` §6 statement with the hand-written
  controls it removed, and closes only its own wave issue.

## Interfaces, with corrections

Copied from §2.3, §3.2 and §4.2. A line marked `// Kn` differs from the spec; the table says why.

```ts
// components/shared/filter/types.ts
interface FilterBarState {
  filter: FilterConditionGroup | null;
  setFilter(next: FilterConditionGroup | null): void;
  search: string;
  setSearch(next: string): void;
  clearFilters(): void;
  unreadable: boolean;                             // K1: the hash holds a filter that cannot be decoded
}
type FilterSupport =
  | { ok: true }
  | { ok: false; unsupported: Array<{ path: number[]; reason: string }> };
interface FilterBarProps {
  state: FilterBarState;
  fields: FilterFieldDefinition[];
  deviceFields?: FilterFieldDefinition[];
  quickFilters?: readonly QuickFilter[];
  hiddenFields?: readonly string[];
  supports?: (group: FilterConditionGroup) => FilterSupport;
  search?: { scope: string } | false;
  groups?: { onSaveAsGroup?: () => void; ruleBlockedReason?: string };
  advanced?: boolean;
  presetChip?: { label: string };                  // K2
  valueFooter?: (field: FilterFieldDefinition) => ReactNode;  // K3
  end?: ReactNode;
  testId: string;
}
function useListFilterHash(opts?: ListHashOptions): FilterBarState;   // pages not on ObjectList

// components/shared/record/types.ts
type RecordLoadError = {
  kind: 'forbidden' | 'notFound' | 'error' | 'timeout';
  message?: string;
  retryable?: boolean;                             // K4: false for a 400
};
interface RecordPageBase<T> {
  kind: EntityKind; id: string;
  header(record: T, ctx: RecordContext<T>): RecordHeaderSpec<T>;
  tabs(record: T, ctx: RecordContext<T>): RecordTab<T>[];
  breadcrumbs(record: T): BreadcrumbItem[];
  notFoundDetail?(id: string): Promise<ReactNode | null>;
  context?(record: T): { orgId: string | null; label: string };
  resolveTab?(hash: string): string | undefined;   // K5
  testId: string;
}
type RecordPageProps<T> = RecordPageBase<T> & (
  | { load(id: string, signal: AbortSignal): Promise<T> }             // rejects with RecordLoadError
  | { record: T | null; status: 'loading' | 'ready' | RecordLoadError;  // controlled mode (§3.2)
      activeTab?: string; onTabChange?(id: string): void });
interface RecordContext<T> {
  can(resource: string, action: string): boolean;
  setRecord(next: T): void;                        // K6
  reload(opts?: { silent?: boolean }): Promise<void>;                 // K6
}
interface RecordHeaderSpec<T> {
  title: string;
  identity?: Array<{ label: string; value: string; mono?: boolean }>;
  status?: { label: string; role: 'neutral' | 'info' | 'success' | 'warning' | 'danger' };
  scope: { orgId: string | null; orgName?: string; siteId?: string; siteName?: string; partnerWide?: boolean };
  facts?: ReactNode[]; banners?: ReactNode[];
  actions: RecordAction<T>[];                      // K7
  aside?: ReactNode;                               // K7
}
type RecordAction<T> = ObjectAction<T, never> & { href?: string; tone?: 'destructive' };   // K7
interface RecordTab<T> {
  id: string; label: string; icon: ReactNode;      // K8: OverflowTab.icon is required
  count?: number; secondary?: boolean;
  permission?: ReadonlyArray<{ resource: string; action: string }>;   // K8: any one is enough
  render(record: T, ctx: RecordContext<T>): ReactNode;
}
```

The state parts keep the props of §4.2: `LoadingState`, `InlineSpinner`, `NoMatchState`, `ErrorState`,
`NotFoundState`, `FeatureOffState`, `PartialFailureNotice`, `MissingValue`; `EmptyState`, `AccessDenied` and
`OrgRequiredState` stay as they are.

| | The spec says | The code today | Correction |
|---|---|---|---|
| K1 | An unreadable filter is a state | `decodeListFilter` returns `null` for both "no filter" and "bad filter" (`useListHashState.ts:62-70`), and `writeListHash` rewrites `filters` from that state (`:114-130`). The next search, sort or page change would therefore erase the bad filter and show every row | The parser reports `unreadable`. Writers keep the raw value until Clear or an edit |
| K2 | The preset chip is first in the bar's chip row | `ObjectList` draws it *after* the toolbar (`:544-554`) | The toolbar API passes it to the bar; a list with no bar keeps it where it is |
| K3 | The bar is object-neutral | Chips and the sentence builder draw a device preview (`devices/FilterChipBar.tsx:361`, `FilterSentenceBuilder.tsx:79`), and the field lookup always adds the device catalog (`devices/pageFilterFields.ts`) | The preview is `valueFooter`, set by the device preset. The bar's lookup reads only the fields it is given |
| K4 | Four error kinds | A list error is `forbidden`, `timeout`, `invalid` or `network` (`shared/list/types.ts`) | One mapper from a response to a kind and `retryable`, in S1, used by lists and records |
| K5 | An unknown tab falls back to Overview | Bare segments that are not tabs are in use: `#step-<id>` on a flow (`FlowDetailPage.test.tsx:128,137`), `#chat` and `ext:…` on a device (`DeviceDetails.tsx:298-306`), `#assignments` and `#overview` on a policy | `resolveTab` lets a page claim them. Only what the page does not claim falls back |
| K6 | The shell loads the record | A site save replaces the record (`SiteRecordPage.tsx:194-197`); the device refreshes silently (`DeviceDetailPage.tsx:141-321`) | `setRecord` and `reload({ silent })` |
| K7 | Header actions are registry actions | Edit on a flow and Settings on an organization are links. The site's save status and the organization's Wisp button are not actions. Archiving an organization is reversible, so it is not `destructive` by `ActionMenu`'s own rule | `href`, `tone` and `aside` |
| K8 | `permission?: string` | Organization and site tabs open with **any one** of several grants (`orgRecordTabs.ts:51-80`, `siteRecordTabs.ts`) | A list of grants |
| K9 | 109 search-box candidates; 8 local dash files; baselines of 79, 61 and 27 | 42 files by a file-level scan with the spec's own rule; 13 files; 78, 59 and 27. A new baseline exists: `no-new-handwritten-selection` (31) | Use these numbers |
| K10 | Search keeps today's behaviour | The device bar does not debounce search (`DeviceFilterToolbar.tsx:551-565`) | The bar debounces 300 ms, as Alerts and Tickets do |
| K11 | A chip edit keeps the filter | Editing or removing a chip always writes `AND` (`DeviceFilterToolbar.tsx:388-397`), so an `OR` filter changes meaning | The bar keeps the operator |
| K12 | New categories appear in the picker | `FieldSelector` drops a category outside its fixed order (`filters/FieldSelector.tsx:27-38`) | The label comes from the definition; unknown categories go last |
| K13 | Kinds include `flow` and `group` | `EntityKind` has neither (`shared/EntityLink.tsx:5`) | C2b adds `flow`. `group` waits for the device group record (OD-6) |
| K14 | The record title is an `h1` | The ticket sits inside the queue page and uses `h2` (`TicketFocusHeader.tsx:121`) | C4a makes it the `h1` while a ticket is in focus; there is never a second one |
| K15 | Ticket mail links to `#<number>` (A2) | Mail links to `/tickets/<id>` (`ticketNotifyWorker.ts:178,505`); in-app notices use `#<number>` (`:401,681,874`) | Both forms are tested |

## Waves

F1, C2, C3 and C4 of the spec are split here, because each would pass about eight tasks.

| Wave | Content | Needs | Size | Model |
|---|---|---|---|---|
| S1 | State parts, `ListStates` on them, `MissingValue`, guard | — | M | sonnet |
| F1a | Generic `FilterBar`, hash state, unreadable filter | S1 | L | opus |
| F1b | Device lists on the bar | F1a | M | opus |
| F2 | Alerts | F1b | M | opus |
| F3 | Tickets queue | F1b | M | opus |
| F4a | Scripts | F1b, F3 | S | sonnet |
| F4b | Software inventory | F1b, F3 | S | sonnet |
| F4c | Backup jobs | F1b, F3 | S | sonnet |
| F4d | Monitors | F1b | S | sonnet |
| F4e | Flows | F1b | S | sonnet |
| F4f | Patches list | F1b, F3 | M | opus |
| F4g | Threats | F1b, F2, F3 | M | opus |
| F4h | Fleet findings | F1b | S | sonnet |
| C1 | Record shell, site record, registry, guard | S1 | L | opus |
| C2a | Organization record | C1 | M | opus |
| C2b | Flow record | C1 | S | sonnet |
| C3a | Device record: shell, header, states | C1 | L | opus |
| C3b | Device record: More actions, phone sheet removed | C3a | M | opus |
| C4a | Ticket: header, states, tab in the hash | C1, F3 | M | opus |
| C4b | Configuration policy: header, actions, states | C1 | S | sonnet |

```
S1 ─┬─ F1a ── F1b ─┬─ F2 ──────────┐
    │              ├─ F3 ─┬─ F4a F4b F4c F4f ── F4g (also after F2)
    │              │      └───────────────┐
    │              └─ F4d F4e F4h         │
    └─ C1 ─┬─ C2a  C2b  C4b               │
           ├─ C3a ── C3b                  │
           └─ C4a (also after F3) ────────┘
```

### What may run together, and why it does not meet in a file

Waves on one line may be *built* side by side. They *merge* one after another, each rebased on `main`.

| Together | Why they do not meet |
|---|---|
| F1a or F1b, with C1 | F1 owns `shared/filter/`, `shared/list/`, `components/filters/` and the device filter files. C1 owns `shared/record/`, `sites/record/` and `recordRoots.ts` |
| F2, F3 | `components/alerts/`, `siteLinks.ts`, `dashboardLinks.ts` against `components/tickets/`, `Sidebar.tsx`. **Merge F2 first:** otherwise F3's generated search baseline holds `alerts/AlertList.tsx`, and F2 must delete that line |
| F4a to F4h, after F3 | One feature folder each. F4g also edits `dashboardLinks.ts`, so it waits for F2 |
| C2a, C2b, C3a, C4b | One record folder each. Only C2b edits `EntityLink.tsx` |
| F2 to F4, with C2 and C3 | List pages against record pages |

**Must not run together:** F1a with F1b; F3 with C4a (both edit `ticketsPageHash.ts` and `TicketsPage.tsx`);
C3a with C3b.

**Locale files.** Each wave adds its keys as one block under its own prefix and edits no other block, so a rebase
is a plain text merge.

| Wave | Prefix | Wave | Prefix |
|---|---|---|---|
| S1 | `common:stateParts.*` | F4g | `security:threatFilters.*` |
| F1a, F1b | `common:filterBar.*` (device strings stay in `devices`) | F4h | `common:fleetFindingFilters.*` |
| F2 | `alerts:alertFilters.*` | C1 | `common:recordPage.*` |
| F3 | `tickets:ticketFilters.*` | C2a | `organizations:orgRecordPage.*` |
| F4a | `scripts:scriptFilters.*` | C2b | `flows:flowRecord.*` |
| F4b | `policies:inventoryFilters.*` | C3a, C3b | `devices:deviceRecord.*` |
| F4c | `backup:backupJobFilters.*` | C4a | `tickets:ticketRecord.*` |
| F4d | `monitoring:monitorFilters.*` | C4b | `policies:policyRecord.*` |
| F4e | `flows:flowFilters.*` | F4f | `patches:patchFilters.*` |

Each namespace is the one the page loads today (verified by its `useTranslation` call).
F4b and C4b both write `policies.json`, in different blocks.

**Guard baselines** (`lib/__tests__/baselines/`). Lines one wave removes can sit next to lines another removes.
Keep `main`'s file on conflict, then delete your own line again.

| Wave | Adds | Removes |
|---|---|---|
| S1 | `no-local-missing-value.txt`, the 13 files listed in S1 | — |
| F2 | `no-legacy-device-filter-bar`, with no baseline (zero from the first day) | — |
| F3 | `no-handwritten-list-search.txt`, generated by its own scan | — |
| F4a, F4b, F4c, F4f | — | `no-handwritten-list-search`: `scripts/ScriptList.tsx`; `software/SoftwareInventory.tsx`; `backup/BackupJobList.tsx`; `patches/PatchList.tsx` |
| F4g | — | the same file: `security/ThreatList.tsx`, `security/VulnerabilitiesPage.tsx` |
| C1 | `record-pages-use-record-layout.txt` | — |
| C2a | — | its `record-pages-use-record-layout` line |
| C2b | — | its record line; `no-handwritten-tablist`: `flows/FlowDetailPage.tsx` |
| C3a | — | its record line; `no-locale-date-time`: `devices/DeviceDetails.tsx`, only if no local call is left |
| C3b | — | `no-fixed-inset-overlay`: `devices/DeviceActions.tsx` |
| C4a | — | its record line; `no-handwritten-tablist`: `tickets/TicketWorkbench.tsx` |
| C4b | — | its record line |

`alerts/AlertList.tsx` and `security/ThreatList.tsx` stay in `no-new-handwritten-selection`: moving those lists
onto `ObjectList` is out of scope (§6).

## Test commands

```bash
cd apps/web && npx vitest run src/components/shared/filter src/lib/__tests__/no-   # paths are substrings, not globs
cd packages/shared && npx vitest run src/validators/filters                        # F1a only
cd e2e-tests && pnpm test tests/<file>.spec.ts                                     # needs a running stack
pnpm pre-pr                                                                        # directly, last, before every PR
```

- Never `pnpm --filter <pkg> test -- --run <path>`: it runs the whole suite. Check the file count Vitest prints; a
  wrong substring runs fewer files and still ends green (`docs/agents/testing.md`).
- Each wave below names its own paths. **Every wave also runs `src/lib/__tests__`** (guards) and the locale
  tests: `npx vitest run src/lib/__tests__ src/locales src/lib/i18n`.
- CI: the **Test Web** job runs every test named here except F1a's shared type (**Test Shared**) and the
  Playwright specs. No wave needs Integration Tests.
- Playwright finds elements by `data-testid` only.

---

## S1 — State parts

**Files.** Create `components/shared/states/` with one file per part in §4.2, `loadError.ts`, `index.ts` and
tests. Change `components/shared/list/ListStates.tsx`, `devices/list/deviceColumnCells.tsx`,
`docs/agents/ui-coherence.md` (§2 rows for "Not reported" and "Not applicable"). Create
`lib/__tests__/no-local-missing-value.test.ts` and its baseline.

1. **Error mapper.** Red, `states/loadError.test.ts`: `maps 403 to forbidden and 404 to not found`; `marks
   network, 5xx, timeout and 429 as retryable`; `marks a 400 as not retryable`; `gives nothing for a 401`.
2. **Loading.** Red, `LoadingState.test.tsx`: `draws nothing for the first 300 ms`; `draws rows in the given
   columns`; `draws the record, cards and block shapes`; `has role status and a label`. Move `useDelayedFlag`
   (`ListStates.tsx:30-41`) and `ListSkeleton` (`:43-68`) here. Lists draw the skeleton at once today, so these tests
   change on purpose to wait for it: `ListStates.test.tsx:25-29` and the first-load cases in `ObjectList.test.tsx`.
3. **Error, not found, no match.** Red, one test file each: `offers Retry only when onRetry is given`; `uses the
   timeout copy for kind timeout`; `has role alert`; `names the object and links to its home list`; `offers Clear
   filters and never the create action`.
4. **Not in this wave (OD-P2):** `FeatureOffState`, `PartialFailureNotice` and `InlineSpinner`. The first page that
   needs one builds it in `shared/states/`, with its tests.
5. **Missing value.** Red, `MissingValue.test.tsx`: `draws one em dash with "Not reported" for screen readers`;
   `writes the words in a filterable column`; `writes Unknown and None as words`. Replace `dash(t)`
   (`deviceColumnCells.tsx:63-72`) at all of its call sites; they are all in that file. The device list tests stay
   green unchanged.
6. **`ListStates` on the parts.** Red, `ListStates.test.tsx`: `uses the shared organization-required state`; `shows
   no Retry for a 400`. `OrgRequiredState` has a fixed test id (`:42`); it gains `testId`, so `<list>-org-required`
   stays. `ListStateOverrides` (`:16-18`) and the order in `ObjectList.tsx:465-473` do not change.
7. **Guard.** Red, `no-local-missing-value.test.ts`, with a fixture for `const DASH =`, one for a local `dash(`
   helper and one that must pass. Baseline: `aiAgents/ImpactHelpdeskBand.tsx`, `devices/AssetCircuitCard.tsx`,
   `devices/PhysicalPlacementCard.tsx`, `devices/ReattachDeviceForm.tsx`, `devices/deviceAttentionCounts.tsx`,
   `devices/fleetPostureList.tsx`, `fleet/findingMembers.tsx`, `integrations/unifi/TelemetryViewerCard.tsx`,
   `monitoring/printers/PrinterSuppliesTable.tsx`, `monitoring/printers/PrinterUsageTable.tsx`,
   `patches/patchDeviceList.tsx`, `patches/vendorUpdatesList.tsx`, `settings/aiModels/AiQualityTable.tsx` (13,
   all under `components/`). Inline `?? '—'` fallbacks (about 159 files) are not guarded.

**Run.** `npx vitest run src/components/shared src/components/devices/list`

**Done when** each part has a test per state, no list test changed except the organization-required copy, the
400 case and the 300 ms wait, and the guard passes. **Person:** the eight translations. **Browser:** none.
**Links:** none change. **Release note:** none (one dash and one wording in lists).

---

## F1a — The generic filter bar

**Files.** Create `components/shared/filter/`: `FilterBar.tsx`, `ActiveChips.tsx`, `FilterDrawer.tsx`,
`fieldLookup.ts`, `useListFilterHash.ts`, `legacyFilterKeys.ts`, `types.ts` and tests. Change
`shared/list/useListHashState.ts`, `shared/list/ObjectList.tsx`, `components/filters/FieldSelector.tsx`,
`packages/shared/src/types/filters.ts`.

1. **Unreadable filter in the hash.** Red, `useListHashState.test.ts`: `reports unreadable for a filter that fails
   the schema`; `keeps the raw filter when search, sort or page changes`; `drops it on clear`; `an absent filter is
   not unreadable`.
2. **`ObjectList` holds the load.** Red, `ObjectList.test.tsx`: `an unreadable filter sends no request and draws no
   rows`; `the bulk bar and "all matching" are unavailable`; `Clear loads the list`; `a filter supports refuses is
   held the same way`. The fetch is `enabled` at `:294`; the toolbar API is `:448-463`. The state reads "This
   link's filter cannot be applied here", with Clear.
3. **Object-neutral fields.** Red, `FieldSelector.test.tsx`: `labels a category from the definition`; `offers a
   category it does not know`. `category` becomes `string` plus an optional `categoryLabel` in the web field type;
   the API keeps its `FilterFieldCategory` union for its own catalog (`services/filterFieldCatalog.ts:10`).
4. **Bar layout.** Red, `FilterBar.test.tsx`: `draws search, quick chips, Add filter, Groups, Advanced in that
   order`; `the preset chip is first in the active row`; `a quick chip is a toggle with aria-pressed`; `draws a chip
   whose count is 0`; `search waits 300 ms and names its scope`.
5. **Active chips.** Red, `ActiveChips.test.tsx`: `removing a chip in an OR group keeps OR`; `a nested group is one
   chip that opens Advanced`; `removing a chip moves focus to the next chip, or to Add filter`; `marks the chips
   supports refuses and gives the reason`.
6. **`supports` limits the offer.** Red: `does not offer a field, operator or second value supports refuses`;
   `judges the whole group, not one condition`.
7. **Keyboard, announcements, narrow width.** Red: `Escape closes the popover and returns focus`; `Escape clears a
   non-empty search`; `announces added, removed and cleared in a polite region`; `below sm one Filters button opens
   the same controls in a Drawer`; `adds no global shortcut`.
8. **`useListFilterHash` and old keys.** Red: `round-trips filter and search with a prefix`; `keeps every key and
   segment it does not own`; `turns old keys into conditions before the first read and rewrites in place`; `an
   unknown old value is unreadable`; `filters wins and the old keys are dropped`. `legacyFilterKeys.ts` is one
   helper: a page passes a map from old key to condition. `ObjectList` reads the hash itself, so it takes the same map
   as an option and translates in its layout effect, before `hashReady` (`:206, 294`). Red, `ObjectList.test.tsx`:
   `the first request uses the translated filter`; `an organization switch or Back translates again`.

**Run.** `npx vitest run src/components/shared/filter src/components/shared/list src/components/filters src/lib/__tests__/hashParams`
and the `packages/shared` command.

**Done when** no page mounts the bar yet and every list behaves as before, except that a broken `filters` link now
says so. **Person:** translations. **Browser:** a scratch page at 375, 640 and 1280 px, keyboard only.
**Links:** each `filters=` link on a list keeps working (`useListHashState.test.ts`, existing round trips).
**Release note:** "A list link with a filter that cannot be read now says so instead of showing every row."

## F1b — Device lists on the bar

**Files.** `devices/DeviceFilterToolbar.tsx` becomes the device preset (fields, custom fields, Groups, save as
group, preview footer). Change `devices/list/DeviceListView.tsx`, `devices/FilterChipBar.tsx`,
`FilterSentenceBuilder.tsx`, `FilterAddDropdown.tsx`, `pageFilterFields.ts`.

1. **Port the tests first.** `DeviceFilterToolbar.test.tsx`, `.customFields.test.tsx` and `.saveAsGroup.test.tsx`
   run against the preset with their assertions unchanged. That suite is the red test.
2. **Preset.** Red: `offers the device catalog, the page's own fields and custom fields`; `draws the device preview
   footer`; `a chosen group is a groupId condition, as today`; `saves the filter as a group and switches to it`
   (`:524-538`).
3. **Hidden and pinned fields.** Red, `DeviceListView.test.tsx`: `an organization list offers no organization
   filter`; `a field the preset pins is not offered` (`:281-296`).
4. **Wrapping.** Red: `the bar wraps to its own line before it clips`. Move the `basis-3xl` wrapper (`:976`) into
   the bar.
5. **Remove `FilterChipBar`'s component.** Only its `Chip` and `defaultConditionForField` are imported today
   by product code (`DeviceFilterToolbar.tsx:25`). Move both; delete the component and its `/` and Ctrl+S shortcuts.
   Repoint the tests that import them: `filters/softwareVersion`, `devices/filterDefaultValue`,
   `devices/pageFilterFieldLabels`, `devices/FilterChipBar` and `devices/FilterChipBar.notApplied`.
6. **Advanced** stays the inline panel on device lists from `sm` up and opens in the drawer below it (OD-P3).

**Run.** `npx vitest run src/components/devices/DeviceFilter src/components/devices/Filter src/components/devices/filterDefault src/components/devices/pageFilter src/components/filters src/components/devices/list src/components/devices/DevicesPage src/components/patches src/components/security src/components/onedrive src/components/remote/RemoteDeviceLauncher`

**Done when** the ported suites are green, and before and after screenshots of the Devices list, an organization's
Devices tab and Patch compliance match at 1280 and 375 px, except the phone Filters button.
**Browser:** those screenshots and `e2e-tests/tests/devices-list.spec.ts`.
**Links:** `/devices#filters=…`, `#class=…`, `#group=…` and the older forms in `devices/list/legacyHash.ts`; its
tests and `devices-list.spec.ts` ("reload keeps filter, sort, page and search") hold them.
**Release note:** "On a phone, device list filters open from one Filters button."

---

## F2 — Alerts

**Files.** Create `alerts/alertFilterCatalog.ts`, `alerts/alertFilterQuery.ts` and tests. Change
`alerts/AlertsPage.tsx`, `alerts/AlertList.tsx`, `alerts/alertsHash.ts`, `shared/list/useListHashState.ts` (schema
only), `lib/siteLinks.ts`, `dashboard/dashboardLinks.ts` and their tests. Delete `filters/DeviceFilterBar.tsx` and
its test. Create `lib/__tests__/no-legacy-device-filter-bar.test.ts` and `e2e-tests/tests/alerts-filter.spec.ts`.

| Condition | Operators | Sent as (`apps/api/src/routes/alerts/schemas.ts`) |
|---|---|---|
| `status`, `severity` | equals, in | `status`, `severity` (`:50-64`). No status = every status but dismissed, as today |
| `deviceId` | equals | `deviceId` (`:65`) |
| `triggeredAt` | within last | `startDate` (`:92-93`) |
| `aiNoise` | equals `false` | `hideAiNoise` (`:99`) |
| `device.*`, one subtree | whatever the device filter takes | `deviceFilter`, prefix stripped, at most 8,000 characters (`:75-87`) |

`supports` accepts one top-level AND with at most one condition per alert field and one device subtree.

1. **Query translation and the hash schema.** Red, `alertFilterQuery.test.ts`: `sends each field as its parameter`; `strips the device
   prefix and keeps an OR inside the subtree`; `refuses an OR that mixes alert and device conditions`; `refuses two
   conditions on one field`; `refuses a device filter over 8,000 characters before sending`.
   `useListHashState.test.ts`: `reads device.custom.<key>`; `still refuses a malformed key`. The list decoder validates the subtree with its prefix stripped. The shared validator
   (`packages/shared/src/validators/filters.ts:100-110`) does not change.
2. **Save device conditions as group.** Red, `AlertsPage.saveAsGroup.test.tsx`: `saves only the device subtree, prefix
   stripped`; `names the conditions and the search it leaves out`; `replaces the subtree with the new group`; `is
   absent when there is no device condition` (§2.5, OD-3).
3. **Old links.** Red, `alertsHash.test.ts` and `AlertsPage.hash.test.tsx`: one test per row of the link table. Two
   tests change on purpose, because A2 changes the rule: `ignores unknown keys and invalid values` (`:91`; an unknown
   *key* is still ignored) and `an invalid legacy value is dropped without writing a hash` (`:212`;
   `?severity=bogus` is now the unreadable state).
4. **Mount the bar.** Red, `AlertsPage.serverFilters.test.tsx`: `search, status and time range survive a reload`;
   `offers no device field or Groups without devices.read`; `a device link opened without devices.read holds the
   list`; `an alert owned by no device leaves the list only when a device condition is set`. Remove the controls at
   `AlertList.tsx:361, 402-426, 431-518` on the page's path; `AlertList`'s own client-side mode goes when no other
   caller mounts it (only `AlertsPage.tsx:939` does today).
5. **The drawer keeps the filter.** Red, `AlertsPage.drawerDetails.test.tsx`: `opening an alert keeps the filter
   in the hash`; `closing it returns to the same filter`. Today the whole hash must be the id
   (`AlertsPage.tsx:70-73`) and closing clears it (`:572-577`).
6. **Site and organization switch.** Red, `AlertsPage.siteFilter.test.tsx`: `Clear keeps the site chip`; `nothing
   is read until the site resolves`; `an organization switch keeps the site key and shows the mismatch with no rows`
   (exists; the site is kept on purpose, `hooks/useSiteFromHash.ts:92-100`); `it keeps the alert conditions and drops
   deviceId, device and group conditions`. `keepAcrossOrgSwitch` (`:55`) is read only when the hash names a site, so
   the page also registers `keepHashAcrossOrgSwitch` for a hash without one.
7. **Builders move.** Red, `siteLinks.test.ts`, `dashboardLinks.test.ts`, `countParity.alertsVulns.test.tsx`:
   `builds the new keys`; the page's request is unchanged, so the counts still match. `SiteOverviewTab.counts` and
   `.alerts` read those links too. The severity summary
   (`AlertsPage.tsx:742-746`) sets a condition.
8. **Guard, removal, spec run.** Red, `no-legacy-device-filter-bar.test.ts`. Remove its export
   (`filters/index.ts:10`) and its mock in twelve test files: eight here, one in `dashboard/__tests__`, three
   `devices/DevicesPage.listV2*`. Playwright: filter by a device group, reload, same rows.

| Link form today | Built by | Test |
|---|---|---|
| `#status=active&severity=critical,high`, `#status=active&severity=medium` | `dashboardLinks.ts:92-95` | `alertsHash`: `translates status and severity` |
| `#status=active,acknowledged&site=<id>`, the same with `severity` | `siteLinks.ts:83-86, 140-143` | `AlertsPage.siteFilter`: `keeps site beside the translated filter` |
| `#hideAiNoise=1`, bare `#hideAiNoise` | older bookmarks | `alertsHash`: `translates both AI noise forms` |
| `?severity=<value>` | `AlertsPage.tsx:230-248`, palette recents | `AlertsPage.hash`: `translates the query form` |
| `?orgId=<id>` | `OrgOverviewTab.tsx:307` | `AlertsPage.orgIdParam` (exists) |
| `#<alert uuid>` | `TicketEndpointPanel.tsx:209`, `TicketSituationColumn.tsx:127` | `AlertsPage.drawerDetails`: `opens the alert, with and without a filter` |
| a known key with an unknown value | anyone | `alertsHash`: `is unreadable, not ignored` |
| `/alerts/<id>` | in-app and mail: `notificationDispatcher.ts:265, 971, 1048, 1091, 1122, 1179`, `escalationExecution.ts:82`, `inAppSender.ts:128, 204`, `alertEnrichment.ts:28`, `psaAlertTicketing/workerStorage.ts:146` | its own page; not touched. `AlertDetailPage.*.test.tsx` |

The mobile app builds no web link to Alerts (verified by search; it calls the API).

**Run.** `npx vitest run src/components/alerts src/components/dashboard src/components/sites src/lib/siteLinks src/components/shared/list src/components/filters src/components/devices/DevicesPage`

**Done when** every row above passes and the old bar is gone. **Browser:** the Playwright spec, then
`ui-coherence.md` §4 S2 and S4; a person updates the "today" column. **Person:** translations.
**Release note:** "Alerts uses the same filter bar as Devices. Search, status, severity, time range and device
filters stay in the link. You can filter alerts by a device group and save device conditions as a group. Old links
still open."

---

## F3 — Tickets queue

**Files.** Create `tickets/ticketFilterCatalog.ts`, `tickets/ticketFilterQuery.ts` and tests. Change
`tickets/TicketsPage.tsx`, `ticketsPageHash.ts`, `ticketType.ts`, `layout/Sidebar.tsx`, `layout/replyToast.ts`
(tests only if its output holds). Delete `TicketQueueFilters.tsx` and its test. Create
`lib/__tests__/no-handwritten-list-search.test.ts` and its baseline.

Conditions: `type`, `priority`, `category`, `assignee`, `imported`, `wantsPerson`, `unreadReplies`,
`waitingForTechnician`, each sent as today's parameter (`routes/tickets/tickets.ts:381-394`,
`packages/shared/src/validators/tickets.ts:297-329`). `sort`, `site`, `comment` and `merged` stay keys of their
own: `merged` *adds* rows, so it is a toggle in the bar's `end` slot. No device fields and no Groups, because the
endpoint has no device filter (§6). The queue tab goes into the hash as `queue=<tab>`
(OD-P4): a hash without it behaves as today, and a reload or a shared link shows the same tab.

1. **Query translation.** Red, `ticketFilterQuery.test.ts`: `sends each field as its parameter`; `refuses a second
   value where the endpoint takes one`; `on Mine and Unassigned an assignee condition is not offered, and a link
   that carries one is held` (`TicketsPage.tsx:229, 300`).
2. **Hash grammar.** Red, `ticketsPageHash.test.ts`: `filters= and q= are never read as a ticket number`;
   `a rewrite keeps filters and q`; `keeps a key it does not know`. Today every unknown segment becomes the
   selection (`parseHash`) and `hashFor` drops what it does not list.
3. **Old links.** One test per row below.
4. **Sidebar highlight.** Red, `Sidebar.tickettypes.test.tsx`: `lights Incidents for #type=incident and for the
   filter it becomes`; `lights Tickets when the filter names no single type`. `ticketTypeFromHash`
   (`ticketType.ts:38`) reads both. The four nav hrefs stay as they are (OD-P9); the page translates
   the short form.
5. **Mount the bar.** Red, `TicketsPage.test.tsx`: `priority, category, assignee and search survive a reload`;
   `assignee is absent when the user list is refused`; `a filter change clears the bulk selection` (`:537-541`);
   `Clear keeps the site, the sort and the open ticket`. Not drawn on the review tab.
6. **Focus and Back.** Red, `TicketsPage.focus.test.tsx`: `opening a ticket and going back restores the filter`;
   `a reply toast link opens the ticket at the comment`. `writeHash` (`:239-250`) stays the one writer.
7. **Guard.** Red, `no-handwritten-list-search.test.ts`: `<input` with `type="search"` or a search placeholder, in
   the same non-test `.tsx` outside `components/shared/` as `ObjectList`, `ResponsiveTable` or `<table`. Generate
   the baseline from the scan. A trial of that rule gave 42 files at `da4c4ecc95`.

| Link form today | Built by | Test |
|---|---|---|
| `#type=<type>` | `Sidebar.tsx:477-480` | `ticketsPageHash`: `translates type`, and task 4 |
| `#<number or id>` | in-app notices: `ticketNotifyWorker.ts:401, 681, 874`, `ticketAiReplyMail.ts:99`, `ticketApprovalNotify.ts:198`, `ticketRequesterReplyNotify.ts:114`; web: `CveDrawer.tsx:272`, `SoftwareGroupDrawer.tsx:266, 334, 381`, `InvoiceEditor.tsx:1271`, `AlertDetails.tsx:421`, `AlertDetailPage.tsx:571`, `CreateTicketPage.tsx:298` | `TicketsPage.focus`: `opens by number and by id` |
| `#<selection>&comment=<id>` | `layout/replyToast.ts:13-24` | `TicketsPage.focus`: `scrolls to the comment` |
| `/tickets/<id>` | mail: `ticketNotifyWorker.ts:178, 505`; in-app: `humanWorkService.ts:688`, `runFinishedNotify.ts:701`; web `EntityLink` | `TicketsPage.focus` (exists) |
| `#site=<id>`, also malformed or empty | `siteLinks.ts:67-70` | `TicketsPage.site.test.tsx` (exists) |
| `#sort=…`, `#merged=1`, `#imported=1`, `#wantsPerson=1`, `#unreadReplies=1`, `#waitingForTechnician=1` | the page, bookmarks | `ticketsPageHash`: one case per key |

The mobile app has its own ticket screens and builds no console link (verified by search).

**Run.** `npx vitest run src/components/tickets src/components/layout/Sidebar src/components/layout/replyToast src/lib/siteLinks`

**Done when** every row passes and `TicketQueueFilters` is gone. **Browser:** `e2e-tests/tests/tickets.spec.ts` and
`ticket-merge.spec.ts`; keyboard triage (`j`, `k`, Enter) with a filter set. **Person:** translations.
**Release note:** "Ticket filters stay when you reload or share the link."

---

## F4 — One page per PR

Every F4 PR has the same five tasks:

1. **Catalog and `supports`.** Red: each field maps to its parameter or its row value; anything else is refused.
2. **Old links.** Red: one test per form in the table, plus an unknown value.
3. **Mount the bar and delete the old controls.** Red: the filter survives a reload; Clear keeps the selection and
   every key the bar does not own; empty and no-match states are the shared ones.
4. **Failures.** Red: 403 shows `AccessDenied`; 400 shows no Retry.
5. **Baseline line, locale block, run.**

A list whose rows are all in the browser may evaluate conditions there. A server-paged list may not (§2.5).

| Wave | Page and rows | Conditions | Old forms to keep, beyond the plain path | Specific to this page |
|---|---|---|---|---|
| F4a | `scripts/ScriptList.tsx`; all rows in the browser | category, language, OS, origin; search | `sq`, `category`, `lang`, `os`, `origin` (`:115-130`), bookmarks only | Origin `system` opens the library today (`:458-464`). Keep it as a link beside the bar, not as a condition. Tests: `ScriptList.test.tsx` (`:71` holds `#sq=`), `ScriptList.origin.test.tsx` |
| F4b | `software/SoftwareInventory.tsx`; server-paged | policy status; search | `#inventory&site=` (`siteLinks.ts:119-122`), `#inventory&app=&vendor=`, `filters` with `policyStatus` (already the new key, `titles/StatusFilter.tsx`) | `titles/source.ts:36-53` ignores a condition it does not know. With `supports` it is held instead. Tests: `SoftwareInventory.*`, `SoftwarePage.hash` |
| F4c | `backup/BackupJobList.tsx`; all rows in the browser | status, configuration; search | `class=<status>`, `config=<name>`, `job=<id>` (`:880-930`). `/backup#profiles` (`backupDestination.ts:39`, `BackupOverviewContent.tsx:495`, `BackupTab.tsx:1672, 1743`) must still open its tab | `job` is a selection and stays its own key. `class` is a shared list key that the page reads as the status (`:889-898`): translating must remove it, or the filter applies twice. Red: Clear empties both |
| F4d | `monitoring/MonitorsListPage.tsx`; all rows in the browser | severity, kind, owner, enabled; search | bare `#needs-conversion`, with the list's `&key=value` after it (`:45-49`) | No filter today. "All" clears the whole hash (`showView`); it must keep the filter |
| F4e | `flows/FlowsPage.tsx`; server-paged | status, one value | none | The endpoint takes `status`, `limit`, `offset` and no search (`routes/flows.ts:130-140`), so `search={false}`. Map 403 and timeouts, which all read as "network" today (`:44-49`). OD-P5 |
| F4f | `patches/PatchList.tsx`; full catalog loaded by the page (`PatchesPage.tsx:370-389`) | severity, status, OS, source; search | `#patches/<patchId>` opens the drawer. `#compliance&status=`, `#vendor-updates&state=&lane=` belong to other tabs (`dashboardLinks.ts:105-106`, `DevicePatchStatusTab.tsx:1578`). No filter was in the hash | Prefix `patches` in `patches/patchesHash.ts`, beside `devices` and `vendor`. `orgAgnosticPatchesHash` keeps the new key across an organization switch: all four fields mean the same everywhere. **The drawer and the filter break each other today:** everything after `patches/` is read as the id, and opening, closing or changing tab replaces the whole hash (`PatchesPage.tsx:65-83, 245-262`). Read the id up to `&` and write only owned keys. Red: open, close and tab change each keep the filter; a filtered link opens the right patch |
| F4g | `security/VulnerabilitiesPage.tsx` (the Threats page) and `security/ThreatList.tsx` (IOC Scans, Threats tab); both server-paged on `GET /security/threats` | severity, status, category, one value each (`routes/security/schemas.ts:157`); detected date; search | `#status=active` (`dashboardLinks.ts:229-234`), `#severity=`, `/security/scans#threats` and `#sweeps&group=<id>` (`SweepDialog.tsx:55`) | One catalog, two mounts. On the tab the prefix is `threats`, so `group` stays the sweep's, and `writeState` (`SecurityScansPage.tsx:32-38`) must keep keys it does not know: it replaces the whole hash today. Choosing a severity drops `status` from the hash today; it no longer does. Device filter: OD-P6 |
| F4h | `fleet/FindingsFeed.tsx`; server, load more | kind, severity, status; organization only with all organizations selected | `#<findingId>&members.…` (`:44-53`) | `clearHash` (`:56-59`) drops everything when a finding closes; it must keep the filter. No search parameter (`routes/fleetFindings.ts`), so `search={false}`. Active stays the default |

No API job, mail or mobile screen links to these pages with a filter (verified by search). `/patches` is linked
plain from `services/patchHolds/ownFleet.ts:246`.

**Files.** The page's own files and tests, one new `<page>FilterCatalog.ts`, its locale block, its baseline line.

**Run.** `npx vitest run src/components/<folder>`; F4b also `src/lib/siteLinks src/lib/orgLinks`; F4f and F4g also
`src/components/dashboard`; F4h uses `src/components/fleet`.

**Done when** the five tasks pass and the page draws no filter control of its own. **Browser:** each page once at
1280 and 375 px; F4f and F4g also from the dashboard count. **Person:** translations.
**Release notes:** F4d "Monitor definitions can be searched and filtered"; F4e "Flows can be filtered by status";
F4f, F4g, F4h "Filters stay in the link". Others: consistency only.

---

## C1 — Record shell, with the site record

**Files.** Create `components/shared/record/`: `RecordPage.tsx`, `RecordHeader.tsx`, `RecordTabs.tsx`,
`RecordFacts.tsx`, `recordRoots.ts`, `types.ts` and tests. Change `sites/record/SiteRecordPage.tsx`,
`SiteRecordHeader.tsx`, `SiteOverviewTab.tsx` and tests. Create
`lib/__tests__/record-pages-use-record-layout.test.ts` and its baseline.

1. **States.** Red, `RecordPage.test.tsx`: `404 shows not found with the page's detail`; `403 shows access denied
   and no Retry`; `5xx and timeout show Retry`; `a 400 shows no Retry`; `an answer for the previous id is ignored`;
   `a failed silent reload keeps the record and says so`.
2. **Tabs and hash.** Red, `RecordTabs.test.tsx`: `a tab without any of its grants is absent and its panel is not
   mounted`; `an unknown or forbidden tab becomes Overview without a history entry`; `a tab change is a history
   entry`; `keeps a hosted list's prefixed keys and a selection segment`; `a segment resolveTab claims is not
   rewritten`; `nothing is rewritten before permissions are known`.
3. **Header.** Red, `RecordHeader.test.tsx`: `one filled primary action, the rest under More`; `destructive last,
   after a separator, confirmed`; `a disabled action shows its reason as text`; `an action without its permission
   is absent`; `the scope line links the organization only for a viewer who can open it`; `partner-wide shows its
   badge`; `below md the actions take their own line`.
4. **Facts.** Red, `RecordFacts.test.tsx`: `one dl; a missing value uses MissingValue`.
5. **Controlled mode.** Red: `renders record and status from the page and starts no load`; `activeTab and
   onTabChange leave the hash alone`.
6. **Site record moves.** Its three test files pass with their assertions unchanged. New red: `a tab switch keeps
   the Devices tab's filter` (today the whole hash is replaced, `:89-99`); `a Details draft survives a tab switch`
   (`:65`); `a save updates the header without a skeleton`. Its breadcrumbs replace the back icon.
7. **Registry and guard.** Red, `record-pages-use-record-layout.test.ts`: `every root imports the shell or its
   parts, or is in the baseline`; `every [param] route is a registered root or is listed as not a record`. There
   are 42 such routes. Register site, organization, device, flow, ticket and policy, with ticket and policy marked
   as variants. Also register network asset (`/devices/network/[id]`) and put it in the baseline: no wave moves it.
   Classify the rest from the second plan's tables; the other records there also start in the baseline.

| Link form today | Built by | Test |
|---|---|---|
| `/settings/sites/<id>` | `EntityLink`, palette, `routes/search.ts:349`, Sites page, organization Sites tab | `SiteRecordPage.test.tsx` (exists) |
| `#details`, `#devices`, `#policies`, and `#devices&devices.filters=…` | `siteLinks.ts:22, 35`, `SitesPage.tsx:102`, `OrgSitesTab.tsx:65` | task 2, `siteRecordTabs.test.ts` |

**Run.** `npx vitest run src/components/shared/record src/components/sites src/components/settings/SiteDetail src/lib/siteLinks`

**Done when** the site record uses the shell and both guard checks pass. **Browser:**
`e2e-tests/tests/sites-reachability.spec.ts`; the header at 375 px. **Person:** translations.
**Release note:** none.

Wisp also links to organization, site, device, ticket and alert pages by id, without a hash (`wispEntityHref`,
`packages/shared/src/types/wisp.ts:105-120`). No wave moves those routes.

## C2a — Organization record

**Files.** `organizations/record/OrganizationRecordPage.tsx`, `OrgRecordHeader.tsx`, `orgRecordTabs.ts`, their
tests, the record baseline.

1. **Load and states.** Red, `OrganizationRecordPage.test.tsx`: `a 403 shows access denied` (no such state today);
   the archived, merged, suspended and history answers after a 404 come from `notFoundDetail`, each with its
   existing test; `an organization sign-in still gets its own card and sends no request`.
2. **Header and actions.** Red, `OrgRecordHeader.test.tsx`: `Work in this org is the primary action`; `Archive and
   Merge are under More, and Archive is not styled as destructive`; `Settings is a link`; the Wisp button sits in
   `aside`.
3. **Tabs.** Red: `each tab opens with any one of its grants`; `the Service tab follows the organization's service
   mode`.
4. **Pinned reads.** The existing test `pins EVERY request to the record org while the store points at another org`
   passes unchanged, and so do `switches the context and STAYS on this record` and the summary refresh tests.

| Link form today | Built by | Test |
|---|---|---|
| `/organizations/<id>` | `EntityLink`, palette, `routes/search.ts:389`, board, breadcrumbs | exists |
| `#contacts`, `#sites`, `#devices`, `#tickets`, `#billing`, `#service`, `#documents`, `#activity` | `DeviceHeaderFacts.tsx:532`, `DeviceAssetRecord.tsx:35`, `OrgBillingSettings.tsx:571`, `StartRecipeForm.tsx:987`, `orgReadiness.ts:159-165`, `orgSwitcherDestinations.ts`, `deviceListCrumbHref.ts:12`, `siteLinks.ts:79`, `OrgSettingsPage.tsx:366-368`, `AutopayListPage.tsx:42`, and others | most exist; add `#documents` |
| `#trust` | mail and in-app: `trustPage/access/requests.ts:230, 241`, `trustPage/declarationReminders.ts:68` | exists |
| `#contacts/<id>/verification`, `#devices&devices.…` | contacts card; the hosted list | `keeps the tab for a deeper segment` |

**Run.** `npx vitest run src/components/organizations src/lib/orgLinks src/lib/orgReadiness`
**Done when** `Centered` and the hand-made menu are gone and all test ids `org-record-*` hold.
**Browser:** `organization-record.spec.ts`. **Release note:** none.

## C2b — Flow record

**Files.** `flows/FlowDetailPage.tsx` and its test, `shared/EntityLink.tsx` (`flow`), both baselines.

1. **States.** Red: `a 403 shows access denied`; the existing not-found and load-error tests pass; `with the
   feature flag off nothing is requested` (exists).
2. **Tabs.** Red: `#step-<id> stays in the hash and shows the overview` (the existing step tests are the check);
   `#webhook on a flow without a webhook becomes the overview`; test ids `flow-tab-*` stay.
3. **Actions.** Red: `an enabled flow has Run now as its one primary, a draft has Enable`; `Delete is under More and
   confirmed`; `a viewer who may not change a partner-wide flow sees no change action` (exists).
4. **Banners and entity link.** Moved-from, shadow, paused, refusal, secret and delete-history become `banners` in
   today's order. `EntityLink` gains `flow` → `/flows`.

| Link form today | Built by | Test |
|---|---|---|
| `/flows/<id>` | in-app: `services/flows/notices.ts:143, 180`; `aiToolsFlows.ts:128`; `FlowsPage.tsx:64`, `FlowDraftCard.tsx:66`, `AutomationList.tsx:407`, `ConversionPanel.tsx:276`, `AutomationEditPage.tsx:530` | exists |
| `#runs`, `#webhook` | `FlowRunPage.tsx:65`, `FlowEditorPage.tsx:507, 614` | exists |
| `#step-<id>` | the page | exists (`:128, 137`) |

**Run.** `npx vitest run src/components/flows src/components/shared/EntityLink`
**Done when** the page has no `role="tablist"` of its own. **Browser:** `flows-editor.spec.ts`; one draft and one
enabled flow. **Release note:** "On a flow, Delete moved into More actions."

---

## C3a — Device record: shell, header and states

**Files.** `devices/DeviceDetailPage.tsx` (1,070 lines), `devices/DeviceDetails.tsx` (1,345), tests, record baseline.
Uses the **controlled** mode: the page owns live events and silent refreshes.

1. **Load errors.** Red, `DeviceDetailPage.states.test.tsx` (new): `403 shows access denied and forgets nothing`;
   `404 shows not found and drops the device from recents` (`:141-321`); `a 200 without a device is not found`
   (`:175-187`); `5xx shows Retry`; `a failed silent refresh keeps the device`.
2. **Hash.** Red: no test in `DeviceDetails.hashNavigation`, `.eventLogHash`, `.storageDeepLink`, `.chatRedirect` or
   `.scriptHighlight` changes. New: `a tab change keeps the hash parts the device page owns`.
3. **Header.** Red, `DeviceDetails.headerState.test.tsx`: the test ids `device-header-subline`, `-hostname`,
   `-location` and `-actions` hold; `pending reboot and isolation are facts, not status pills`; `the scope cue names
   the organization when the switcher points elsewhere`.
4. **Tabs.** Red: `extension tabs still open by #ext:…`; `the linked-profiles fallback holds` (`:479-482`); counts
   stay.
5. **Side facts.** The activity rail becomes the side column (§3.5). `DeviceDetails.overviewOrder` passes.
6. **Breadcrumb and Back.** `DeviceDetailPage.orgBreadcrumb` and `.back` pass unchanged.
7. **Phone width.** `DeviceDetails.phoneWidth` and `.statStripOverflow` pass.

| Link form today | Built by | Test |
|---|---|---|
| `/devices/<id>` | `EntityLink`, palette, lists | exists |
| `#patches`, `#details`, `#filesystem`, `#anomalies` | `PatchDevicesPopover.tsx:187`, `VendorUpdatesView.tsx:231`, `PatchComplianceDeviceList.tsx:238`, `DevicesPage.tsx:1063`, `FileManager.tsx:1072`, `RunDetailPage.tsx:1903` | `hashNavigation` |
| `#anomalies/<id>` | `AlertDetails.tsx:259`, `AlertDetailPage.tsx:516` | `hashNavigation` |
| `#scripts/<executionId>` | `lib/deviceScriptsLink.ts:17-24` | `scriptHighlight` |
| `#performance/storage` | `HardwareLifecycleStoragePreview.tsx:22` | `storageDeepLink` |
| `#eventlog[/<source>]&from=&to=` | `lib/deviceEventLogLink.ts:51` | `eventLogHash` |
| `#chat`, `#ext:<name>:<tab>` | old bookmarks; extensions | `chatRedirect`, `extensions` |

**Run.** `npx vitest run src/components/devices/DeviceDetail src/lib/deviceScriptsLink src/lib/deviceEventLogLink`
**Done when** the two files import the shell's parts and no listed test changed. **Browser:** the record at 1280 and
375 px, online, offline and isolated. **Person:** none beyond translations.
**Release note:** "Opening a device you have no access to now says so, instead of 'Failed to fetch device'."

## C3b — Device record: More actions

**Files.** `devices/DeviceActions.tsx` (1,459 lines), `devices/list/deviceActions.ts`, tests, overlay baseline.

1. **Page-only actions become registry entries** on the `record` surface only: remote tools, refresh inventory,
   connect desktop, install Homebrew, clear sessions, restart agent, vendor updates, force reboot, isolation, move
   organization (OD-P7). Red, `DeviceActions.registry.test.tsx`: `each has the permission and the block reason it
   has today`; `none appears in a row menu or the bulk bar`; `restart agent stays available on a silent device`.
2. **More actions is `ActionMenu`.** Red, `DeviceActions.menuA11y.test.tsx`: `a disabled action shows its reason as
   text`; `destructive actions are last, after a separator, and confirmed`.
3. **The phone sheet goes** (`:1104-1111`). Red: `at phone width the primary stays a button and the rest is in
   More`. `device-actions-menu` stays; `device-actions-sheet-trigger` goes, with its uses in tests.
4. **Offline and permission tests** keep their assertions: `.isolation`, `.permissions`, `.queuedRunScript`,
   `.restartAgent`.
5. **Delete the `compact` form.** No product code passes it (the one mount is `DeviceDetails.tsx:1002`); only tests do.
   Move `.isolation` and any other test that uses it onto the full form, keeping its assertions.

**Run.** `npx vitest run src/components/devices/DeviceAction src/components/devices/list/deviceActions src/components/devices/deviceMenus src/components/devices/startChat src/components/devices/DeviceDetailPage`
**Done when** `DeviceActions.tsx` leaves the overlay baseline. **Browser:** menu by keyboard and by touch at 375 px;
then `ui-coherence.md` §4 S7. **Person:** a real online device for connect, isolation and restart (a lab run; local
stacks have none). **Links:** none. **Release note:** "The device's More actions menu is the same on desktop and
phone, and a disabled action says why."

## C4a — Ticket

Body and two-pane layout stay (OD-5). Controlled mode, because of the optimistic updates.

**Files.** `tickets/TicketWorkbench.tsx`, `TicketFocusHeader.tsx`, `ticketsPageHash.ts`, `TicketsPage.tsx`, tests,
two baselines.

1. **States.** Red, `TicketWorkbench.test.tsx`: `403 shows access denied`; `404 shows not found` (both are "not
   found" today, `:216-219`); `a failed background reload keeps the ticket` (exists).
2. **Header parts.** Red: the subject is the page's `h1` and there is one; `Move, Merge and Delete keep their
   gates` (`TicketFocusHeader.tsx:82-86`); `ticket-workbench-more` stays; the focus target `TICKET_FOCUS_SUBJECT_ID`
   still works.
3. **Tab strip.** Red, `TicketWorkbench.layout.test.tsx`: `below 1024 px two tabs from OverflowTabs`; `both panels
   stay mounted, so a reply draft survives` (both are mounted today, the inactive one `hidden`).
4. **Tab in the hash.** Red, `ticketsPageHash.test.ts`: `reads and writes tab=details`; `tab= is never a ticket
   number`; `a wide screen ignores it`; `Back from Details returns to the conversation, not to the queue`.

**Links.** All forms of F3, with and without `tab=`; F3's tests run again.
**Run.** `npx vitest run src/components/tickets src/components/layout/replyToast`
**Browser:** `tickets.spec.ts`; one ticket at 375 px with a draft. **Release note:** "A ticket you may not open now
says so."

## C4b — Configuration policy

Header, actions and states only; the feature rail stays (OD-5). Controlled mode with `activeTab`.

**Files.** `configurationPolicies/ConfigPolicyDetailPage.tsx`, `page/PolicyHeader.tsx`, tests, record baseline.

1. **States.** Red, `ConfigPolicyDetailPage.test.tsx`: `403, 404 and 5xx each show their own state` (one box today,
   `:644-647`); `the first load is a record skeleton, not a spinner` (`:630`).
2. **Header.** Red, `PolicyHeader.test.tsx`: `partner-wide shows its badge`; `the read-only note stays`; the
   breadcrumb replaces the back icon; `config-policy-status-pill` stays. Create mode keeps `PolicyCreateHeader`.
3. **Actions.** Red, `PolicyStateActions.test.tsx`: `Activate is the one primary action`; `Copy, Deactivate, Archive
   and Restore are under More`; `Deactivate still names the child policies` (`:104`).
4. **Rail and unsaved guard** pass unchanged: `.appliesTo`, `.create`, `.precedence`, `.backupMonitors`.

| Link form today | Built by | Test |
|---|---|---|
| `/configuration-policies/<id>` | in-app: `policyNotAssessedNotice.ts:158`; `DevicePatchStatusTab.tsx:1547`, `DeviceEffectiveConfigTab.tsx:458`, `CopyPolicyDialog.tsx:145` | exists |
| `#monitors`, and `#alert_rule`, `#monitoring` which become it | `MonitorEditor.tsx:264`, `DeviceMonitoringTab.tsx:155`, `PendingPoliciesList.tsx:31`, `LegacyFreezeNotice.tsx:20` | exists (`LEGACY_TAB_ALIASES`) |
| `#assignments`, `#overview` | old bookmarks | exists |

**Run.** `npx vitest run src/components/configurationPolicies`
**Browser:** the three `config-policy-*.spec.ts` files. **Release note:** "On a configuration policy, Copy,
Deactivate and Archive are under More actions."

---

## Rollout

Each wave ships alone behind no flag and can be reverted alone. A saved link written by a new version and opened
after a revert loses its filter; that is the only trace. After F2 and after C3b, rerun `ui-coherence.md` §4 S2, S4
and S7 in a browser and update the "today" column. The release notes are the lines in each wave.

## Out of scope

- API changes, including a device filter for tickets, a search for flows or findings, and counts per quick filter.
- Moving Alerts, Tickets, Patches, Threats or Findings onto `ObjectList`.
- The device group record (OD-6) and the network asset record.
- Saved views (OD-3); editor and overview skeletons; portal and mobile.
- The inline dashes S1 does not guard. The page review files them.

## Open decisions

**Ruled on 2026-12-22, as recommended:** P1 A, P2 A, P3 A, P4 B, P5 A, P6 A, P7 A, P8 A, P9 B. Where a "Now" line below
differs, the ruling holds. The text is kept as the record of the options.

**OD-P1. `groupIds` in the bar's state.** The interface has `groupIds` and `setGroupIds`. On device lists a group is
already a `groupId` condition in the filter, and Alerts will do the same, so no wave would read them.
- A: drop both. Smaller interface. A list that wants a separate group key adds it later.
- B: keep both as the spec has them. Two ways to express one thing.
- Now: B. **Recommend A**: nothing in this plan uses them.

**OD-P2. State parts with no user yet.** `FeatureOffState`, `PartialFailureNotice` and `InlineSpinner` have no
consumer in S1 to C4. The page review will find them.
- A: build each with its first consumer.
- B: build all in S1. The set is complete, but three parts ship unproven.
- Now: B. **Recommend A**: the first real page tests the props.

**OD-P3. Advanced on device lists.** The spec puts Advanced in the bar, asks for "no visible change" on Devices, and
uses a drawer below `sm`. Today it is an inline panel (`DeviceFilterToolbar.tsx:771-785`).
- A: inline from `sm` up, in the drawer below it.
- B: a drawer at every width. One pattern, but it covers the list while the user edits.
- Now: A. **Recommend A**: it keeps "no visible change" and the live result in view.

**OD-P4. The queue tab in the ticket link.** The tab (Mine, Unassigned, Open…) is not in the hash. `/tickets` always opens
Open; `/tickets/<id>` opens the last tab from local storage (`TicketsPage.tsx:134-143`). So a reload loses the tab, and
a shared filter opens on Open.
- A: leave it. F3 stays about filters.
- B: add `queue=<tab>` to the hash. A reload and a shared link show the same view; a hash without it behaves as today.
- Now: A. **Recommend B**, as an extra task in F3: rule 12 asks for it, and F3 already rewrites this grammar.

**OD-P5. A filter bar on Flows.** The endpoint can filter by one status and nothing else.
- A: a bar with one status filter and no search.
- B: leave Flows out until its endpoint has a search.
- Now: A. **Recommend A**: it is small, and finding paused flows is a real task.

**OD-P6. The device select on the Threats tab.** `ThreatList.tsx:110-112` filters by device in the browser, over one
page of a server-paged list. The endpoint has no device parameter, and the bar's rule forbids this.
- A: remove it. Search stays.
- B: keep it until the endpoint has a parameter. It keeps giving partial results.
- C: add the parameter first. This is an API change, with its own site rules, outside this plan.
- Now: A. **Recommend A**: a filter that misses rows on other pages misleads.

**OD-P7. Device actions that only the record has.** Ten actions are drawn by the page and are not in the registry.
- A: add them to the registry for the `record` surface only.
- B: let the record pass extra menu items. Less work, and two places decide what is allowed.
- Now: A. **Recommend A**: §3.3 asks for one place that gates an action.

**OD-P8. A filter on two threat lists.** The spec names one "Threats" page. Two components show the same data:
`/security/vulnerabilities` and the Threats tab of `/security/scans`.
- A: both adopt the bar in F4g, from one catalog.
- B: only the Threats page adopts it; the tab becomes a link to that page.
- Now: A. **Recommend A** here, and let the Security review (R9) judge whether the tab is needed.

**OD-P9. The sidebar's ticket type links.** A2 moves every link builder to the new keys. The sidebar's four links are
short literals (`/tickets#type=incident`), and the page has to translate that form anyway, because bookmarks use it.
- A: move them, as A2 says. The address becomes a long encoded filter.
- B: leave these four as they are. Readable links and no change to the nav data, but one builder stays on an old key.
- Now: A. **Recommend B**: the old form must work for ever, so moving these gains nothing.
