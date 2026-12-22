# Handoff: wave F1a (#14886), round 2

PR: #15010, https://github.com/LanternOps/breeze/pull/15010
Branch: `feature/14884-shared-ui-parts/wave-14886`, base `main`. Not merged, issue not closed. No page mounts the bar.

This file replaces the interface part of the round 1 handoff.

## The points of the review

All eleven hold. Three are built slightly differently from the wording:

| # | Verdict | What it does now |
|---|---|---|
| 1 | Right | Select-all, "all matching", ticking, the bulk bar and the device export wait until the rows on screen are those of the current state. A selection, an "all matching" answer on its way and an open confirmation are dropped by a change. **Different:** the check compares the query (without sort, page, page size and columns), not `data.shownState` with the state. See below. |
| 2 | Right | `writeListHash` writes the filter whole. Only `useListHashState.update` and `useListFilterHash` use `linkableFilter`. **More than asked:** a stored rule applied from the Groups menu goes through that same `update`, so `setFilter` takes `{ stored: true }` and the menu passes it. |
| 3 | Right | A damaged `filtersV2` becomes an unreadable `filters`; old links are adopted on every `hashchange`. A valid `filters` still wins, and one readable `filtersV2` is enough. `filtersV2=` with no value is still dropped. |
| 4 | Right | An unknown `state` or `lane`, or several values in one, holds. A damaged `vendor.filters` beside a `state` stays and holds. |
| 5 | Right | The raw value is kept on both tabs, and so is an unknown vendor `state` that was not adopted yet. |
| 6 | Right, one correction | `supports` is now on the source. Software does send part of a filter: `policyStatus` with "is any of". That is what its status chips write, and it is all it accepts. |
| 7 | Right | `supports` is required there, so no page can forget it. |
| 8 | Right | Two different old search texts in one link cannot both be the search, so that link holds. |
| 9 | Right | `matches` also decides which ticks stay: a ticked row that stops matching is unticked. |
| 10 | Right | The field definition has `baseKey`. It also decides starting value, completeness and value labels. |
| 11 | Right | Both hooks keep the object. |

**Why point 1 compares the query.** The device query leaves out a row that is still being built and trims the search. Comparing the states would switch the actions off for good after such a change, because no new request is sent. The same query means the same rows. It also covers what a source reads outside the state, such as the review state of a group. Organization and source arguments were already part of the key the rows are kept under.

## Final interface

```ts
// shared/filter
type FilterSupport = { ok: true } | { ok: false; unsupported: Array<{ path: number[]; reason: string }> };
type FilterSupports = (group: FilterConditionGroup) => FilterSupport;
const supportsAnyFilter: FilterSupports;

// stored: a group's rule or a saved filter. Taken whole; holds if any part cannot be read.
type SetListFilter = (next: FilterConditionGroup | null, opts?: { stored?: boolean }) => void;

interface FilterBarState {
  filter: FilterConditionGroup | null;   // same object while its content is the same
  setFilter: SetListFilter;
  search: string;
  setSearch(next: string): void;
  clearFilters(): void;
  unreadable: boolean;
}

interface FilterBarProps {
  state: FilterBarState;
  fields: FilterFieldDefinition[];
  deviceFields?: FilterFieldDefinition[];
  quickFilters?: readonly QuickFilter[];
  hiddenFields?: readonly string[];
  supports?: FilterSupports;             // pass the source's own
  search?: { scope: string } | false;
  groups?: { menu(props: FilterGroupMenuProps): ReactNode; onSaveAsGroup?(): void; ruleBlockedReason?: string };
  advanced?: boolean;
  presetChip?: { label: string };
  valueFooter?: (field: FilterFieldDefinition) => ReactNode;
  end?: ReactNode;
  testId: string;
}

interface FilterGroupMenuProps {
  value: FilterConditionGroup | null;
  onApply: SetListFilter;
  onSaveAsGroup?(): void;
  ruleBlockedReason?: string;
  unreadable?: boolean;
}

// A page without ObjectList. Load on `ready && !held`.
function useListFilterHash(opts: {
  supports: FilterSupports;              // required
  hashPrefix?: string;
  knownTabs?: readonly string[];
  legacyKeys?: LegacyFilterKeys;
}): FilterBarState & { ready: boolean; held: boolean };

// undefined: narrows nothing. null: unknown value, the list holds.
type LegacyFilterKey = (values: string[]) =>
  FilterCondition | FilterConditionGroup | { search: string } | null | undefined;
type LegacyFilterKeys = Readonly<Record<string, LegacyFilterKey>>;

// @breeze/shared
interface FilterFieldDefinition { key: string; baseKey?: string; /* …as before */ }

// shared/list
type ListSource<Row, Q> =
  | { kind: 'server'; supports?: FilterSupports; toServerQuery(state: ListQueryState): Q; load(q: Q, signal: AbortSignal): Promise<Page<Row>> }
  | { kind: 'static'; supports?: FilterSupports; matches?(row: Row, state: ListQueryState): boolean;
      rows: Row[]; loading?: boolean; error?: ListLoadError | LoadError | null; onRetry?(): void };

interface ListToolbarApi {               // what ObjectList gives a toolbar
  filter: FilterConditionGroup | null;
  setFilter: SetListFilter;
  search: string;           setSearch(search: string): void;
  cls: string | null;       setClass(cls: string | null): void;
  groupIds: string[];       setGroupIds(groupIds: string[]): void;
  clearFilters(): void;
  unreadable: boolean;
  held: boolean;                         // unreadable or refused: nothing loads
  rowsCurrent: boolean;                  // the rows on screen are the current state's
  selection: ListToolbarSelection;
}

// Calls back when the list's filter, search, class or groups change.
function useListSetChange(onChange: () => void, opts?: ListHashOptions): void;
```

`ObjectList` has no `supports` prop any more.

## Every user of `ObjectList`

| List | Source | Takes a filter? |
|---|---|---|
| `devices/list/DeviceListView` (Devices, quarantined, finding members, posture, group members, software device drawers, both Patches device lists, device tabs of records) | server | Any (`supportsAnyFilter`): the query carries the whole filter, and the server refuses a field it does not know |
| `DeviceListView` with `staticRows` (linked profiles) | static | None |
| `software/SoftwareInventory` | server | Only `policyStatus` "is any of" known statuses; several of them only with "any" |
| `flows/FlowsPage` | server | None |
| `monitoring/MonitorsListPage` | static | None |
| `scripts/ScriptList` | static | None; it narrows its rows by keys of its own |
| `backup/BackupJobList` | static | None; search and status are applied by the page |
| `devices/UnassignedDevicesList` | static | None |
| `sites/record/SitePoliciesTab` | static | None |
| `sites/record/SiteAppliedPoliciesList` | static | None |

"None" means that `filters=` in a link holds the list. No file under `sites/record` was changed.

## What wave F1b must know

1. **Give the bar the source's own `supports`**, so what it offers and what the list accepts are one rule.
2. **A static list needs both `supports` and `matches`.** `supports` alone still holds. Once a list has `matches`, its search and class go there too, and `narrowKey` for them can go.
3. **Pass `onApply` to the group menu with both arguments.** A wrapper that drops the second one opens a damaged rule as the rest of it.
4. **Anything a page does with "the list as filtered" waits for `rowsCurrent`** and not only for `!held`. A page that keeps a confirmation open uses `useListSetChange` to drop it. Devices, Compliance and Software do.
5. **`baseKey` picks the editor; the condition keeps `key`.** Prefixed device fields give `{ key: 'device.software.version', baseKey: 'software.version' }`.
6. A page with the bar passes `presetChip` to the bar and not to `ObjectList`, or the chip is drawn twice.
7. The search waits twice on a server `ObjectList`: 300 ms in the bar and 300 ms in the list. Drop one when mounting.
8. The bar does not announce "no results"; the list has to.
9. A page without `ObjectList` draws `UnreadableFilterState` while `held`.
10. The bar needs a wrapper that can shrink and grow (`min-w-0 grow basis-3xl`).
11. The old device keys are adopted by `DeviceListView` in the capture phase of `hashchange`, before the list reads the hash. Keep that if the adoption moves.
12. `pageFilterFieldLabels.test.tsx` reads only `filterFields={…}` and `const filterFields = useMemo`. The bar's prop is `fields`, so the guard does not see a page's fields there. When F1b mounts the bar, extend the guard to `<FilterBar fields={…}>` and pass a listed factory's result by name.

## Checks

Web `tsc`, the guards, `software`, `patches` and `lib/deviceList` ran on the exact pushed code. The other rows ran before one or more of the last three merges of `main`. After each merge the web areas it changed were run again.

| Command | Result |
|---|---|
| `npx tsc --noEmit` in `apps/web` | no errors |
| `npx vitest run src/components/devices` (whole folder, in 3 shards) | 369 files, 5,618 passed |
| `npx vitest run` on every web test that reads source or locale files (the guards) and `src/lib/deviceList` | 139 files, 2,589 passed, 1 todo |
| `npx vitest run src/components/software src/components/patches` | 108 files, 1,314 passed |
| `npx vitest run src/components/shared src/components/filters` | 84 files, 1,177 passed |
| `npx vitest run src/components/scripts src/components/filters src/components/automations` | 80 files, 1,226 passed |
| `npx vitest run` on `components/monitoring`, `flows`, `sites`, `UnconvertedSavedFilters`, `src/lib/filter*`, `src/lib/deviceList` | 94 files, 1,364 passed |
| `npx vitest run` on `components/backup` with scripts and the device filter tests | passed, but for one expectation without the new `stored` argument, since corrected and passing |
| `npx vitest run src/lib/__tests__` | 47 files, 788 passed, 1 todo |
| `npx vitest run src/validators/filters` in `packages/shared` | 4 files, 175 passed |
| `pnpm pre-pr` | 58 steps passed, 1 failed: the `@breeze/api` typecheck was killed for lack of memory, so it is **not** checked here and is left to CI. It ran before the last two merges and the guard change below. |

`pageFilterFieldLabels.test.tsx` failed in CI on the first round's code. The two places it named are shared parts that hand on the fields their caller gave them (`shared/filter/AdvancedFilter.tsx`, `filters/ConditionGroup.tsx`), so the guard now lists those two exact expressions with the reason. It still fails for a page that hands fields inline, tried on the Firewall page.

**Seen red first:** 37 tests for points 1 to 11, then 3 for an action chosen before a filter change, 1 for the software confirmation, and 6 after the review. With only the "rows are current" check switched off, the select-all fault of point 1 comes back in the shared list (5 tests) and in the device list.

**Not seen red first:** the page-level tests of the Flows and Software holds, and "Open in Devices" with a row still being built. Each failed when its line of code was broken afterwards.

**Tests changed because the behaviour changed:** `legacyHash.test.ts` (3), `vendorUpdatesList.test.ts` (1), `VendorUpdatesView.test.tsx` (1), and the second argument of `onApply` in `DeviceGroupMenu.test.tsx` and `DeviceFilterToolbar.saveAsGroup.test.tsx`. In `ObjectList.test.tsx` the test source now says that it takes any filter.

## Review

One in-session reviewer, reading only, on the round 2 code before the last fixes. Four findings:

- Fixed: a stored rule from the Groups menu lost a condition whose value cannot be read (point 2 above).
- Fixed: an "all matching" question in a group review stayed open when another review state was chosen.
- Fixed: the Compliance question about ticked devices stayed open when the filter changed.
- Left for the owner: the first decision below.

## Decisions for the owner

1. **`#compliance&status=<unknown>`** still opens the whole Compliance list, and `status=` replaces a damaged `devices.filters`. A test pins the first. Your ruling reads as if it should hold too, but the list of faults names only the Vendor updates tab. Recommended: hold, in F1b.
2. **A device link with an empty value** (`hostname contains ""`) can be read, and the device query leaves that condition out, as it does while the user types. Recommended: hold when it comes from a link, once the bar keeps half-built rows to itself.
3. **"Edit rule" on a group whose stored rule cannot be read** now holds the list, so the rule cannot be repaired from there. Saving refuses such rules, so it should be rare.
4. **Dialogs a page opens for ticked rows** (run a script, move site and others) stay open when Back changes the list behind them. They name or count the devices they act on. Left as is.

## Refused calls

None in this round. REST worked for the body and the comment; GraphQL was not tried.

## Not verified

- The whole web, API and agent suites (CI).
- Round 2 in a browser: the changes are covered by component tests only. Round 1's browser check was not repeated.
- The bar on a real page with live data; no page mounts it.
- Screen reader, touch device, browsers other than Chromium.
