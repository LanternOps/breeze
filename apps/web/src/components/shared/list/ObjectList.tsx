import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Lock } from 'lucide-react';
import type { FilterCondition, FilterConditionGroup, ListPageSize } from '@breeze/shared';
import { useOrgScope } from '../../../hooks/useOrgScope';
import { formatNumber } from '../../../lib/i18n/format';
import { useAuthStore } from '../../../stores/auth';
import { showToast } from '../Toast';
import { BulkBar, gateBulkAction, type BulkGateInput } from './BulkBar';
import { ColumnChooser } from './ColumnChooser';
import { ListCards } from './ListCards';
import { ListPager } from './ListPager';
import { ListStates, useDelayedFlag, type ListStateOverrides, type ListViewState } from './ListStates';
import { ListTable, resolveColumns } from './ListTable';
import { SelectPageBox, SelectRowBox } from './SelectBoxes';
import ReadFailed from '../ReadFailed';
import { StateRegion } from '../states/StateRegion';
import type { LegacyFilterKeys } from '../filter/legacyFilterKeys';
import { ownConditions } from '../filter/filterGroup';
import type { SetListFilter } from '../filter/types';
import type { ListFilterHashState } from '../filter/useListFilterHash';
import type { LegacySortKeys } from './legacySortKeys';
import { RowActions, rowSurfaceActions, visibleRowActions } from './RowActions';
import type { BodyRowSelection, ListSort } from './parts';
import type { SelectionSnapshot } from './useListSelection';
import type {
  ArrangedRow,
  ListColumn,
  ListContext,
  ListQueryState,
  ListSource,
  MatchingCount,
  ObjectAction,
  RowFacts,
  RowLayout,
  RowTicks,
} from './types';
import { parseListHash, type ListHashOptions } from './useListHashState';
import { useListData, type ListData } from './useListData';
import { useListFocus } from './useListFocus';
import { useListPreferences } from './useListPreferences';
import { useListSelection, type SettledRows } from './useListSelection';
import { useListState } from './useListState';
import { usePageOfSet } from './usePageOfSet';
import { useRovingRows } from './useRovingRows';
import { useRowRefresh } from './useRowRefresh';
import { chooserItemsForVisit, useVisitColumns } from './visitColumns';

/** What a filter toolbar reads and changes. Every change goes through the list's URL state. */
export interface ListToolbarApi {
  filter: FilterConditionGroup | null;
  setFilter: SetListFilter;
  search: string;
  setSearch(search: string): void;
  cls: string | null;
  setClass(cls: string | null): void;
  groupIds: string[];
  setGroupIds(groupIds: string[]): void;
  clearFilters(): void;
  /** The link names a filter that cannot be read; `filter` is null then, which is not "no filter". */
  unreadable: boolean;
  /** The link value that cannot be read, for a bar that names what in it could not be. */
  unreadableFilter?: string;
  /**
   * The list loads nothing because its filter cannot be read or sent. A page
   * offers nothing that acts on "the list as filtered" meanwhile (export, counts).
   */
  held: boolean;
  /**
   * The rows shown are of the filter, search, class, groups and organization
   * asked for now. False from the change until its rows arrive: an export or
   * anything else of the page's that acts on the list waits for it. (The list's
   * own selection and bulk bar already do.)
   */
  rowsCurrent: boolean;
  /**
   * The rows shown are the answer to what is asked for now, the page included:
   * false while it is being read, and after an error. For a text about exactly
   * the rows on screen. (A quiet re-read does not change it.)
   */
  rowsSettled: boolean;
  /** What is selected: ticked row ids, or "all matching" with the rows unticked since. */
  selection: ListToolbarSelection;
  /** The order in use; null is the source's own. */
  sort?: ListSort | null;
  /** The rows drawn on this page, by id: for a text about ticked or marked rows that are on another one. */
  pageRowIds?: string[];
}

export type ListToolbarSelection =
  | { mode: 'ids'; rowIds: string[] }
  | { mode: 'matching'; excluded: string[]; total: number };

/** Where a page keeps the list's selection while the person is on another page (#15675). */
export interface ListSelectionStore<Row, Q = unknown> {
  /** The stored selection, or null. Asked once, when the first rows are shown. */
  read(): unknown;
  /** A selection that the next refresh ticks in place of the present one, or null. Each is given out once. */
  takeNext?(): unknown;
  /** The list puts in it what gives the selection now: a `SelectionSnapshot`, or null when nothing is selected. Empty while there is no list. */
  ref: MutableRefObject<(() => unknown) | null>;
  /**
   * A selection that was read can wait for its filter. Asked before it is ticked after all:
   * false when the page is no longer the one it was read for, and then it never is.
   */
  stillStored?(): boolean;
  /** The stored selection is ticked again: this is it, its rows as the page just read has them. */
  onRestored?(snapshot: SelectionSnapshot<Row, Q>): void;
  /** The selection is no longer the stored one, or the one last taken from `ref`: that one does not come back any more. */
  onChanged?(): void;
}

export interface ObjectListProps<Row, Q = unknown> {
  /** Preference key. */
  listId: string;
  /** Prefix for the list's hash keys; set when two lists share a page. */
  hashPrefix?: string;
  /**
   * False for a list inside a dialog, or one of several parts of a page: its page, size, order, search and
   * filter stay in the list and never reach the address, nor are they read from it. Fixed for the life of
   * the list; not with `filterState`, which is in the address. Absent: true.
   */
  inAddress?: boolean;
  /** Accessible name of the table. */
  label: string;
  /** What the list holds, in the plural and translated ('scripts'), for "No scripts match". */
  object: string;
  columns: ListColumn<Row>[];
  defaultColumns: string[];
  /**
   * Columns to show for this visit as well (a link that asks for them, #15690):
   * after the person's own, in this order, and never saved. Unticking one
   * hides it until the page is opened again; any other column's tick is saved
   * as always. An id the list does not know is ignored.
   */
  visitColumns?: readonly string[];
  source: ListSource<Row, Q>;
  getRowId(row: Row): string;
  /** The row's name in "Select <name>" and "Actions for <name>". Defaults to the row id. */
  getRowLabel?(row: Row): string;
  /** The row's name must not appear in a tooltip: the row menu then has it as its accessible name only. */
  noMenuTitle?: boolean;
  getRowFacts?(row: Row): RowFacts;
  isSelectable?(row: Row): true | { reason: string };
  /**
   * False for a list whose rows take no bulk action: no row checkboxes, no
   * "select all matching" and no bulk bar. Row actions stay.
   */
  rowSelection?: boolean;
  /**
   * False for a list whose actions work on ticked rows only: a fully ticked page
   * does not offer "select all matching". Ticks still stay over pages. Absent: true.
   */
  allMatching?: boolean;
  /**
   * Ticks stay when the search or the filter changes, and the bulk bar says how many ticked rows are not on
   * screen. For a static source: "all matching" is a choice of one search, so on a server source this does nothing.
   */
  keepSelectionOverSearch?: boolean;
  /**
   * The box in the head, and the one over the phone cards, ticks every row that matches, over all pages, and is
   * called `label`. For a static source, which has every row; not with `arrangeRows`. Absent: the rows of the page.
   */
  selectAllRows?: { label: string };
  /** Shown in the bulk bar when it has no action to offer the viewer (say why, instead of a bare count). */
  bulkEmptyHint?: string;
  /** How many bulk actions the bar shows as buttons, the rest under More. Defaults to the bar's own (three). */
  bulkInlineCount?: number;
  /** Keeps the bulk bar inside the list at every width: for a page that holds several lists, whose docked bars would cover each other on a phone. */
  bulkBarInList?: boolean;
  /** Row and bulk surfaces. */
  actions?: ObjectAction<Row, Q>[];
  /** The filter toolbar; a function receives the list's filter state. */
  toolbar?: ReactNode | ((api: ListToolbarApi) => ReactNode);
  /** A locked preset filter, shown as a chip the user cannot remove. */
  presetChip?: { label: string };
  states?: ListStateOverrides;
  /** The `impliedConditions` of the list's filter bar: with nothing else set, an empty list is not one that a filter emptied. */
  impliedConditions?: readonly FilterCondition[];
  requiresOrg?: boolean;
  /** Keys the list's links used before `filters`, each turned into conditions before the first request. */
  legacyFilterKeys?: LegacyFilterKeys;
  /** Sort names the list's links used before (`sort=-host`), each with the sort key it means now. */
  legacySortKeys?: LegacySortKeys;
  /**
   * The page holds the filter and the search (`useListFilterHash`, with this
   * list's `hashPrefix`), for tiles, tabs or an export that share them. The list
   * reads them from here, sends every change of its own here, and writes neither
   * to the address; old filter keys are then the page's too. It loads and draws
   * nothing until the state is `ready` or while it is `held`. Give it from the
   * first render on, or never.
   */
  filterState?: ListFilterHashState;
  /** The order until the user picks one (a saved sort or one in the URL wins). */
  defaultSort?: ListSort;
  /**
   * The source has one order only, and the order the person picks is of the page that was read: `arrangeRows`
   * gets it and applies it. It then keeps the page, is in the address only once picked, and is never saved.
   * The list must say that it orders one page.
   */
  sortsPageOnly?: boolean;
  /**
   * The page sizes to choose from, where the source gives no more at once. Another size in a link or saved is not
   * taken. With one size there is no choice, and it is not written to the address. 50 is always one of them. Absent: all.
   */
  pageSizes?: readonly ListPageSize[];
  /**
   * Whether the list can be ordered by this sort key now (the host's state
   * decides, such as the device class shown). A sort it cannot use is never
   * sent: one in the URL leaves it, through the list's own URL state and with
   * no request of its own; a saved one stays saved and applies again once the
   * key is usable. Absent: every key is usable.
   */
  sortAllowed?(key: string): boolean;
  /**
   * What the source reads beyond the list's own state (a preset, a
   * projection's arguments), serialized. A change is another set of rows: it
   * clears the selection, so an "all matching" query captured for the old set
   * never runs, and goes back to page 1, unless it came with an address, which
   * names the page itself.
   */
  sourceKey?: string;
  /**
   * A change reads the rows on screen again in place, without a loading state:
   * page, ticks and scroll stay, and a failed read leaves the rows as they are.
   * A refused one takes rows and ticks away, as a first load that is refused;
   * a later change reads again.
   */
  refreshToken?: number;
  /**
   * The rows an action of the page was carried out on: each new object unticks
   * them, on whatever page they are, and leaves every other tick. For an action
   * whose answer can come after other rows were ticked, or refuse some rows.
   */
  settledRows?: SettledRows<Q> | null;
  /** A selection that takes the place of the present one, each time a new object comes: the rows an action left undone. */
  nextSelection?: { snapshot: unknown } | null;
  /**
   * The page's own narrowing of the list, kept outside its filter (a review
   * state). A change acts on the page and the selection as one of `sourceKey` does.
   */
  narrowKey?: string;
  /** Anything else that changes what a captured selection would act on; a change clears the selection. */
  selectionKey?: string;
  /**
   * Draws the page's rows instead of the table (a grid of cards): the same
   * source, page, states, pager and selection. `selection` gives a row's
   * checkbox, to be drawn beside its card, and whether it is ticked; absent
   * when the list takes no selection.
   */
  renderBody?(rows: Row[], selection?: BodyRowSelection<Row>): ReactNode;
  /**
   * Enter from a row (its checkbox, or anything focusable with no Enter of its
   * own) opens the row, as clicking its name does (`useRovingRows`). For lists
   * whose name column links to the row's page.
   */
  openRowOnEnter?: boolean;
  /**
   * Applied to each row of the page before it is drawn: live changes patched
   * in place (a status event), so a row changes without the page moving.
   */
  liveRow?(row: Row): Row;
  /** The row whose record is open on the page (beside the list, or in a dialog over it): it is marked in the table and on its card. */
  isCurrentRow?(row: Row): boolean;
  /**
   * Lays out the page's rows for drawing (#14460): their order, the rows left
   * out (a collapsed group), and each drawn row's lead, group edge and line
   * after it. Return rows of the page only, each at most once. The table, the
   * phone cards, `renderBody`, "select page", shift-click ranges and keyboard
   * navigation all use the drawn rows; a ticked row left out is unticked. An
   * "all matching" selection is left as it is. Absent: the page as loaded.
   * `sort` is the order in use, for a list that orders its page itself (`sortsPageOnly`).
   */
  arrangeRows?(rows: Row[], sort: ListSort | null): ArrangedRow<Row>[];
  /** Drawn in place of the table when `arrangeRows` leaves out every row of the page; the pager stays. */
  nothingDrawn?: ReactNode;
  /**
   * The text for `count` rows of the page that `arrangeRows` left out and an
   * "all matching" selection still includes (#14316): the server's set does not
   * know what the browser folds away. Shown beside the "all matching" offer,
   * and in the bulk bar once it is chosen. Absent: neither says anything.
   */
  hiddenMatchingNote?(count: number): string;
  /**
   * Draws the end of the row and of the phone card in place of the inline
   * action and the menu built from `actions`, whose bulk actions stay. Null for
   * a row with nothing to show.
   */
  renderRowActions?(row: Row): ReactNode;
  /**
   * A static source: every row that matches, over all pages, in the order shown,
   * whenever that changes; none while the list shows no rows for its state (a
   * held filter, an error). Before `liveRow` and `arrangeRows`. Rows are
   * compared by identity, so a page that keeps them in state builds its rows
   * once per read, not on every render.
   */
  onSortedRows?(rows: Row[]): void;
  /** Counts each bulk action's eligible rows for an all-matching selection. */
  onMatchingPreflight?(actions: ObjectAction<Row, Q>[], query: Q, excluded: string[]): Promise<Record<string, MatchingCount>>;
  /**
   * The list's state became, or stopped being, a permission denial. The list
   * then draws only the denial; the page may drop its own actions too.
   */
  onForbiddenChange?(forbidden: boolean): void;
  /**
   * Ticks rows again when the person comes back to the list. They return only
   * under the filter, search, class and organization they were ticked in.
   */
  selectionStore?: ListSelectionStore<Row, Q>;
  testId: string;
}

const DEFAULT_PAGE_SIZE: ListPageSize = 50;
const NO_ACTIONS: readonly never[] = [];
const NOTHING_LOADED = {
  rows: [],
  total: null,
  loaded: false,
  loading: false,
  error: null,
  query: null,
  shownState: null,
  answered: true,
  current: false,
  matching: null,
  sorted: null,
  errorState: null,
} satisfies Partial<ListData<never, never>>;
const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

function grantsFrom(permissions: ReadonlyArray<{ resource: string; action: string }> | undefined): ReadonlySet<string> {
  return new Set((permissions ?? []).map((p) => `${p.resource}:${p.action}`));
}

/** What was drawn for a row, as long as it is the same row. React leaves an element alone that it gets again. */
function keepByRow<Row>(draw: (row: Row) => ReactNode): (row: Row) => ReactNode {
  const drawn = new WeakMap<object, ReactNode>();
  return (row) => {
    const key = row as object;
    if (!drawn.has(key)) drawn.set(key, draw(row));
    return drawn.get(key);
  };
}

function sameSort(a: ListSort | null, b: ListSort | null): boolean {
  return a === b || (a !== null && b !== null && a.key === b.key && a.dir === b.dir);
}

/** A source takes only a filter it says it does; rows held in the browser also need the rule that applies it. */
function takesFilter<Row, Q>(source: ListSource<Row, Q>, filter: FilterConditionGroup): boolean {
  if (source.kind === 'static' && !source.matches) return false;
  return source.supports?.(filter).ok ?? false;
}

/** Wildcard-aware, as `lib/permissions.ts`: `*:*`, `devices:*` and `*:execute` each grant `devices:execute`. */
function permits(grants: ReadonlySet<string>, permission: string): boolean {
  const [resource, action] = permission.split(':');
  return grants.has(permission) || grants.has('*:*') || grants.has(`${resource}:*`) || grants.has(`*:${action}`);
}

/**
 * The shared list (spec §3): table with sortable headers, column choice,
 * selection with a bulk bar, a row menu with one inline action, numbered
 * pages, the five states and the phone card layout, with its state in the URL
 * hash and its display choices in per-user preferences.
 */
export function ObjectList<Row, Q = unknown>(props: ObjectListProps<Row, Q>) {
  const {
    listId,
    hashPrefix,
    inAddress = true,
    label,
    object,
    columns,
    defaultColumns,
    visitColumns,
    source,
    getRowId,
    getRowFacts,
    isSelectable,
    rowSelection = true,
    allMatching = true,
    keepSelectionOverSearch = false,
    selectAllRows,
    bulkEmptyHint,
    bulkInlineCount,
    bulkBarInList,
    actions = NO_ACTIONS,
    toolbar,
    presetChip,
    states,
    impliedConditions,
    requiresOrg = false,
    legacyFilterKeys,
    legacySortKeys,
    filterState,
    narrowKey = '',
    refreshToken = 0,
    settledRows,
    nextSelection,
    selectionKey = '',
    onMatchingPreflight,
    renderBody,
    openRowOnEnter,
    liveRow,
    isCurrentRow,
    arrangeRows,
    hiddenMatchingNote,
    onSortedRows,
    onForbiddenChange,
    selectionStore,
    defaultSort,
    sortsPageOnly = false,
    pageSizes,
    nothingDrawn,
    sortAllowed,
    sourceKey = '',
    testId,
  } = props;
  const { t } = useTranslation('common');
  const rowLabel = props.getRowLabel ?? getRowId;

  const hashOptions = useMemo<ListHashOptions>(
    () => ({ hashPrefix, legacyKeys: legacyFilterKeys, legacySortKeys, inAddress }),
    [hashPrefix, legacyFilterKeys, legacySortKeys, inAddress],
  );
  const { state: hash, update, setFilter, setSearch, clearFilters, ready: filterReady, held: heldByPage } = useListState(hashOptions, filterState);
  // The hash is adopted in a layout effect after the first render (SSR-safe);
  // the first request waits for it so it already carries the URL's state.
  const [hashReady, setHashReady] = useState(false);
  useIsomorphicLayoutEffect(() => setHashReady(true), []);

  const orgScope = useOrgScope();
  const permissionList = useAuthStore((s) => s.user?.permissions);
  const grants = useMemo(() => grantsFrom(permissionList), [permissionList]);
  const ctx = useMemo<ListContext>(
    () => ({ scope: orgScope.scope === 'org' ? 'org' : 'all', orgId: orgScope.orgId, permissions: grants }),
    [orgScope.scope, orgScope.orgId, grants],
  );
  const can = useCallback((permission: string) => permits(grants, permission), [grants]);

  const prefs = useListPreferences({
    listId,
    columnIds: columns.map((c) => c.id),
    defaultColumns,
    lockedColumns: columns.filter((c) => c.locked).map((c) => c.id),
    defaultPageSize: DEFAULT_PAGE_SIZE,
  });
  // While React hydrates there is no user yet either; the render after it has both.
  const settingsReady = hashReady && prefs.ready;
  const offered = (size: ListPageSize | null) => size !== null && (!pageSizes || pageSizes.includes(size));
  const pageSize = [hash.pageSize, prefs.preferences.pageSize].find(offered) ?? DEFAULT_PAGE_SIZE;
  const sortUsable = (s: ListSort | null): s is ListSort => s !== null && (!sortAllowed || sortAllowed(s.key));
  const keptSort: ListSort | null = sortsPageOnly ? null : (prefs.preferences.sort ?? null);
  const keptSortUsable = sortUsable(keptSort);
  // A saved sort the host cannot use now stays saved, and the default one stands in for it (`sortAllowed`).
  const ownSort: ListSort | null = [keptSort, defaultSort ?? null].find(sortUsable) ?? null;
  const hashSortUsable = hash.sort === null || sortUsable(hash.sort);
  const sort: ListSort | null = (hashSortUsable ? hash.sort : null) ?? ownSort;

  const visit = useVisitColumns({ visitColumns, columns, prefs });
  const { order: columnOrder, visibleIds: visibleSet, addedIds } = visit;
  const { shown, chooserItems } = useMemo(() => {
    const resolved = resolveColumns(columns, columnOrder, visibleSet, ctx);
    return { shown: resolved.shown, chooserItems: chooserItemsForVisit(resolved.chooserItems, columns, addedIds) };
  }, [columns, columnOrder, visibleSet, addedIds, ctx]);
  const shownIds = useMemo(() => new Set(shown.map((c) => c.id)), [shown]);
  // A tick, or another place in the order, draws a row again but not what is in it: that is kept for each column and row.
  const refresh = useRowRefresh();
  const keptColumns = useMemo(() => new WeakMap<ListColumn<Row>, ListColumn<Row>>(), [refresh]);
  const drawnColumns = useMemo(
    () => shown.map((col) => {
      const kept = keptColumns.get(col) ?? { ...col, cell: keepByRow(col.cell) };
      keptColumns.set(col, kept);
      return kept;
    }),
    [shown, keptColumns],
  );

  // The default sort this list wrote into the address in place of the saved one.
  const standIn = useRef<ListSort | null>(null);
  // A copied link carries the effective page size and sort even where they equal this user's defaults (spec §3.12),
  // also after something took them out of the address (a reset, a link opened on the page).
  // All that this list can name: one without a sort, or with one page size, has less.
  const namesSize = pageSizes?.length !== 1;
  const hashNamesAll = (hash.pageSize !== null || !namesSize) && (hash.sort !== null || ownSort === null);
  // Not before the person's own are known: the address wins over them from then on.
  useEffect(() => {
    if (typeof window === 'undefined' || !inAddress || prefs.owner === null) return;
    const inUrl = parseListHash(window.location.hash, hashOptions);
    const patch: { pageSize?: ListPageSize; sort?: ListSort } = {};
    if (inUrl.pageSize === null && namesSize) patch.pageSize = pageSize;
    if (inUrl.sort === null && ownSort) patch.sort = ownSort;
    if (patch.sort && keptSort && !keptSortUsable) standIn.current = patch.sort;
    if (patch.pageSize !== undefined || patch.sort !== undefined) update(patch);
  }, [hashOptions, inAddress, prefs.owner, pageSize, namesSize, ownSort?.key, ownSort?.dir, hashNamesAll, update]);

  // A sort in the URL the host cannot use leaves it (or gives way to the own
  // sort, so a copied link still carries the order shown). The query already
  // leaves it out, so this sends no request of its own; preferences are kept.
  useIsomorphicLayoutEffect(() => {
    if (hashSortUsable || prefs.owner === null) return;
    if (ownSort && keptSort && !keptSortUsable) standIn.current = ownSort;
    update({ sort: ownSort });
  }, [hashSortUsable, prefs.owner, ownSort?.key, ownSort?.dir, update]);
  useIsomorphicLayoutEffect(() => {
    if (!keptSortUsable || standIn.current === null) return;
    const stoodIn = sameSort(hash.sort, standIn.current);
    standIn.current = null;
    if (stoodIn) update({ sort: keptSort });
  }, [keptSortUsable, update]);

  // The settings in use may give way while the list is open. Another person's: what the
  // address says because it was the first one's setting goes with them, and so does an
  // order they chose that was not saved yet. The person's own, after defaults that stood
  // in for them or a change in another tab: a page of another size or order is another page. The render that brings
  // the change loads nothing, so it sends one request.
  const userId = useAuthStore((s) => s.user?.id);
  const inUse = { userId, owner: prefs.owner, pageSize: prefs.preferences.pageSize, sort: ownSort };
  const before = useRef<typeof inUse | null>(null);
  const was = before.current;
  const otherPerson =
    was !== null &&
    ((was.userId !== undefined && was.userId !== userId) || (was.owner !== null && inUse.owner !== null && was.owner !== inUse.owner));
  const otherPages =
    was !== null &&
    inUse.owner !== null &&
    hash.page > 1 &&
    ((hash.pageSize === null && was.pageSize !== inUse.pageSize) || (hash.sort === null && !sameSort(was.sort, inUse.sort)));
  const givesWay = otherPerson || otherPages;
  useIsomorphicLayoutEffect(() => {
    if (givesWay || settingsReady) before.current = inUse;
    if (!givesWay) return;
    if (!otherPerson) {
      update({ page: 1 });
      return;
    }
    const chosen = sortToSave.current;
    sortToSave.current = undefined;
    standIn.current = null;
    const known = inUse.owner !== null;
    update({
      page: 1,
      ...(hash.pageSize === was.pageSize ? { pageSize: known ? inUse.pageSize : null } : {}),
      ...(sameSort(hash.sort, was.sort) || (chosen !== undefined && sameSort(hash.sort, chosen)) ? { sort: known ? inUse.sort : null } : {}),
    });
  }, [userId, prefs.owner, settingsReady, inUse.pageSize, ownSort?.key, ownSort?.dir, update]);

  const scopeKey = `${ctx.scope}:${ctx.orgId ?? ''}`;
  // Another source or another narrowing is another set of rows.
  const restarts = usePageOfSet(JSON.stringify([sourceKey, narrowKey]), orgScope.ready ? scopeKey : null, update, inAddress);

  const orgRequired = requiresOrg && ctx.scope === 'all';
  // A filter that cannot be read or sent is not an absent filter: nothing loads
  // and no row is drawn until it is cleared or edited.
  const unreadable = hash.unreadableFilter !== undefined;
  const held = unreadable || heldByPage || (hash.filter !== null && !takesFilter(source, hash.filter));
  // The rows loaded are of this organization scope and this source: a change
  // of either is another set of rows, never shown as the next one's. Kept
  // apart from `scopeKey`, which the selection's reset key reads on its own.
  const dataKey = JSON.stringify([scopeKey, sourceKey]);
  const queryState: ListQueryState = {
    filter: hash.filter,
    search: hash.search,
    sort,
    page: restarts ? 1 : hash.page,
    pageSize,
    cls: hash.cls ?? undefined,
    groupIds: hash.groupIds.length > 0 ? hash.groupIds : undefined,
    columns: shown.map((c) => c.id),
  };
  const loadedData = useListData({ source, state: queryState, columns, dataKey, enabled: settingsReady && filterReady && !givesWay && !orgRequired && !held, refreshToken });
  // Rows loaded before the hold (and a static source's) are of another filter.
  // Nor is a row drawn before it is known in which columns.
  const data: ListData<Row, Q> = held || !filterReady || !settingsReady ? { ...loadedData, ...NOTHING_LOADED } : loadedData;
  const pageRows = useMemo(() => (liveRow ? data.rows.map(liveRow) : data.rows), [data.rows, liveRow]);
  const getRowIdRef = useRef(getRowId);
  getRowIdRef.current = getRowId;
  // What is drawn, in drawing order; `layoutById` is null when the page lays out nothing.
  const { drawnRows, layoutById } = useMemo(() => {
    if (!arrangeRows) return { drawnRows: pageRows, layoutById: null };
    const arranged = arrangeRows(pageRows, sort);
    const layouts = new Map<string, RowLayout>();
    for (const { row, ...layout } of arranged) layouts.set(getRowIdRef.current(row), layout);
    return { drawnRows: arranged.map((a) => a.row), layoutById: layouts };
  }, [pageRows, arrangeRows, sort?.key, sort?.dir]);

  const userFiltered =
    ownConditions(hash.filter, impliedConditions).length > 0 || hash.search !== '' || hash.groupIds.length > 0 || hash.cls !== null;
  const keepsTicks = keepSelectionOverSearch && source.kind === 'static';
  const narrowedBy = keepsTicks ? null : [hash.filter, hash.search, hash.unreadableFilter ?? null, held];
  const resetKey = JSON.stringify([narrowedBy, hash.cls, hash.groupIds, scopeKey, sourceKey, narrowKey, selectionKey]);
  // Rows of an earlier filter stay on screen until the new ones arrive; nothing may be chosen among them.
  const rowsCurrent = data.current;
  const staleReason = t('list.bulk.unavailable');
  const selectable = useCallback(
    (row: Row) => (rowsCurrent ? (isSelectable?.(row) ?? true) : { reason: staleReason }),
    [rowsCurrent, isSelectable, staleReason],
  );
  const staticRows = keepsTicks ? source.rows : data.matching;
  // A static source holds every row, so a tick on a row that left it (or stopped matching, unless ticks stay over a search) is dropped.
  const presentIds = useMemo(
    () => (staticRows ? new Set(staticRows.map((row) => getRowIdRef.current(row))) : undefined),
    [staticRows],
  );
  const selection = useListSelection<Row, Q>({ getRowId, getRowFacts, isSelectable: selectable, resetKey, presentIds });

  // A ticked row of the page that is no longer drawn is unticked, before paint.
  const leftOut = useMemo(() => {
    if (!layoutById) return [];
    return pageRows.filter((row) => !layoutById.has(getRowIdRef.current(row)));
  }, [pageRows, layoutById]);
  const leftOutKey = leftOut.map((row) => getRowIdRef.current(row)).join('\u0000');
  const { untickRows, settle } = selection;
  const here = useRef(false);
  useEffect(() => {
    here.current = true;
    return () => { here.current = false; };
  }, []);
  /** Reads the selection as it is when the answer comes, not as it was when the action ran. */
  const ticks: RowTicks<Q> = {
    finish: (done, refusedIds = []) => {
      if (!here.current) return 0;
      settle(done);
      const now = selection.snapshot();
      if (now.mode === 'matching') {
        return now.query === done.matching?.query ? refusedIds.filter((id) => !now.excluded.includes(id)).length : 0;
      }
      const ticked = new Set(now.rows.map(({ row }) => getRowIdRef.current(row)));
      return refusedIds.filter((id) => ticked.has(id)).length;
    },
  };
  useEffect(() => {
    if (settledRows) settle(settledRows);
  }, [settledRows, settle]);
  useIsomorphicLayoutEffect(() => {
    if (leftOut.length > 0) untickRows(leftOut);
    // `leftOutKey` stands in for the rows: a new array of the same rows changes nothing.
  }, [leftOutKey, untickRows]);

  // The way back (#15675).
  // `waiting`: read, and not yet under the filter it was made in (a review list
  // knows its group only after its first rows). `stored`: `as` is the selection
  // that came back or was handed out; null until the render that has it.
  const comeback = useRef<{ step: 'unread' } | { step: 'waiting'; stored: unknown } | { step: 'stored'; as: unknown } | { step: 'over' }>({ step: 'unread' });
  const chosen = selection.selection;
  const chosenRef = useRef(chosen);
  chosenRef.current = chosen;
  const { snapshot } = selection;
  const snapshotRef = selectionStore?.ref;
  useIsomorphicLayoutEffect(() => {
    if (!snapshotRef) return undefined;
    const give = () => {
      const now = snapshot();
      if (now.mode === 'ids' && now.rows.length === 0) return null;
      comeback.current = { step: 'stored', as: chosenRef.current };
      return now;
    };
    snapshotRef.current = give;
    return () => {
      if (snapshotRef.current === give) snapshotRef.current = null;
    };
  }, [snapshotRef, snapshot]);
  useIsomorphicLayoutEffect(() => {
    const now = comeback.current;
    const changed = now.step === 'waiting' ? selection.selectedCount > 0 : now.step === 'stored' && now.as !== null && now.as !== chosen;
    if (now.step === 'stored' && now.as === null) now.as = chosen;
    if (!changed) return;
    comeback.current = { step: 'over' };
    selectionStore?.onChanged?.();
  }, [chosen]);
  useIsomorphicLayoutEffect(() => {
    if (!selectionStore || !rowSelection || !hashReady || !data.loaded || !rowsCurrent) return;
    if (comeback.current.step === 'unread') {
      const taken = selection.selectedCount > 0;
      if (taken) selectionStore.onChanged?.();
      const stored = taken ? null : selectionStore.read();
      comeback.current = stored === null || stored === undefined ? { step: 'over' } : { step: 'waiting', stored };
    } else if (comeback.current.step === 'waiting' && selectionStore.stillStored?.() === false) {
      comeback.current = { step: 'over' };
    }
    if (comeback.current.step !== 'waiting' || !selection.restore(comeback.current.stored, { rows: pageRows, total: data.total })) return;
    comeback.current = { step: 'stored', as: null };
    // As for every tick: a row of this page that is not drawn is not ticked.
    untickRows(leftOut);
    selectionStore.onRestored?.(snapshot());
  }, [selectionStore, rowSelection, hashReady, data.loaded, rowsCurrent, resetKey]);

  // Before paint: no frame shows every row ticked that the action was run on.
  useIsomorphicLayoutEffect(() => {
    if (!nextSelection) return;
    // Under another filter than they were made in: then nothing of the old selection stays either.
    if (!selection.restore(nextSelection.snapshot, { rows: pageRows, total: data.total })) return selection.clear();
    comeback.current = { step: 'stored', as: null };
    untickRows(leftOut);
    selectionStore?.onRestored?.(snapshot());
  }, [nextSelection]);

  // Read again: the ticked rows are as they are now. That is no change by the person, so stored ticks stay stored.
  const renewedFor = useRef(data.rows);
  useIsomorphicLayoutEffect(() => {
    if (renewedFor.current === data.rows) return;
    renewedFor.current = data.rows;
    if (source.kind !== 'server' || !data.loaded || !rowsCurrent) return;
    const wasStored = comeback.current.step === 'stored';
    if (selection.renew(pageRows, data.total) && wasStored) comeback.current = { step: 'stored', as: null };
  }, [data.rows]);

  const bulkActions = useMemo(
    () => actions.filter((a) => a.surfaces.includes('bulk') && (!a.permission || can(a.permission))),
    [actions, can],
  );
  // `matching: false` actions run on ticked rows only: an all-matching selection neither offers
  // them nor asks the server to count them (the targets endpoint refuses them).
  const matchingActions = useMemo(() => bulkActions.filter((a) => a.matching !== false), [bulkActions]);
  const matchingActionIds = matchingActions.map((a) => a.id).join('\u0000');

  const everyRow = data.error || orgRequired ? null : data.sorted;
  const reportsRows = onSortedRows !== undefined && source.kind === 'static' && settingsReady && filterReady;
  const onSortedRowsRef = useRef(onSortedRows);
  onSortedRowsRef.current = onSortedRows;
  const reportedRows = useRef<readonly Row[] | null>(null);
  useEffect(() => {
    if (!reportsRows) return;
    const next = everyRow ?? [];
    const before = reportedRows.current;
    // The same rows in a new array (columns or a source built on every render) are no news.
    if (before !== null && before.length === next.length && next.every((row, i) => row === before[i])) return;
    reportedRows.current = next;
    onSortedRowsRef.current?.(next);
  }, [everyRow, reportsRows]);

  // Without rows yet, the column stands as soon as the person may do something, so that it does not jump in.
  const hasRowActions = useMemo(
    () =>
      rowSurfaceActions(actions, can).length > 0 &&
      (pageRows.length === 0 || pageRows.some((row) => visibleRowActions(actions, row, can).length > 0)),
    [actions, can, pageRows],
  );

  // An all-matching selection asks the server how many rows each bulk action would take.
  const [preflight, setPreflight] = useState<Record<string, MatchingCount> | 'pending' | 'failed' | null>(null);
  const matchingKey =
    selection.selection.mode === 'matching'
      ? JSON.stringify([selection.selection.query, [...selection.selection.excluded], selection.selection.total])
      : null;
  const preflightSeq = useRef(0);
  const preflightInputs = useRef({ onMatchingPreflight, matchingActions });
  preflightInputs.current = { onMatchingPreflight, matchingActions };
  useEffect(() => {
    const seq = ++preflightSeq.current;
    const inputs = preflightInputs.current;
    if (
      matchingKey === null ||
      !inputs.onMatchingPreflight ||
      selection.selection.mode !== 'matching' ||
      inputs.matchingActions.length === 0
    ) {
      setPreflight(null);
      return;
    }
    setPreflight('pending');
    const { query, excluded } = selection.selection;
    inputs.onMatchingPreflight(inputs.matchingActions, query, [...excluded]).then(
      (counts) => {
        if (seq === preflightSeq.current) setPreflight(counts);
      },
      (err: unknown) => {
        if (seq !== preflightSeq.current) return;
        console.error('[list] counting the matching selection failed', err);
        // Without counts no bulk action can be checked, so each stays disabled with the reason.
        setPreflight('failed');
      },
    );
    // The dependencies are deliberately stand-ins: `matchingKey` for the selection's query and
    // exclusions, `matchingActionIds` for the actions, and only whether a preflight handler exists
    // (a parent may pass a new array or handler on every render).
  }, [matchingKey, matchingActionIds, onMatchingPreflight !== undefined]);

  const gateInputFor = (action: ObjectAction<Row, Q>): BulkGateInput<Row> => {
    if (selection.selection.mode === 'ids') return { mode: 'ids', rows: selection.tickedRows() };
    let count: MatchingCount | 'pending' | 'unavailable' | null = null;
    if (preflight === 'pending') count = 'pending';
    else if (preflight === 'failed') count = 'unavailable';
    else if (preflight !== null) count = preflight[action.id] ?? 'unavailable';
    return { mode: 'matching', selected: selection.selectedCount, count };
  };

  const roving = useRovingRows({ rowKeys: drawnRows.map(getRowId), openOnEnter: openRowOnEnter });
  // While another page is read the rows drawn are those before it: "this page" would name the wrong ones.
  const pageOnItsWay = data.loaded && data.loading;
  const dimmed = useDelayedFlag(pageOnItsWay, 300);

  // A chosen sort is saved to the preferences only once a page has loaded with
  // it, so a sort the server refuses never becomes this user's default.
  // `undefined`: nothing waiting; `null`: the natural order is waiting.
  const sortToSave = useRef<ListSort | null | undefined>(undefined);
  const setSort = (key: string) => {
    standIn.current = null;
    const next: ListSort = sort?.key === key && sort.dir === 'asc' ? { key, dir: 'desc' } : { key, dir: 'asc' };
    applySort(next);
  };
  const setCardSort = (next: ListSort | null) => {
    standIn.current = null;
    applySort(next);
  };
  const applySort = (next: ListSort | null) => {
    if (sortsPageOnly) {
      update({ sort: next });
      return;
    }
    // Another order starts at page 1. Only here, not in the hash state: the saved
    // sort written into a deep link on load must keep the page it names.
    update({ sort: next, page: 1 });
    sortToSave.current = next;
  };
  const shownSort = data.shownState?.sort;
  useEffect(() => {
    const waiting = sortToSave.current;
    if (waiting === undefined || data.loading || data.error || data.shownState === null) return;
    if (!sameSort(shownSort ?? null, waiting)) return;
    sortToSave.current = undefined;
    prefs.setSort(waiting);
    // `prefs.setSort` is stable; the shown state's sort and the load flags decide.
  }, [shownSort, data.loading, data.error, data.shownState]);

  // The head names the order of the rows on screen. One that the source does not know leaves the query, and the rows, as they are.
  const sortOnItsWay = !sortsPageOnly && data.shownState !== null && !data.answered && !sameSort(shownSort ?? null, sort);
  const headSort = sortOnItsWay ? (shownSort ?? null) : sort;
  // The pressed column; where the order was taken away, the one that gives it up.
  const sortPendingKey = sortOnItsWay ? (sort ?? headSort)?.key : undefined;

  // A sort the server refuses (from the URL, the saved preferences or a click)
  // falls back to the default order, once per refused sort: the URL loses it,
  // a saved copy is cleared, and the list loads again. A refusal of the query
  // without a sort is shown as the error.
  const refusedSorts = useRef(new Set<string>());
  const savedSort = prefs.preferences.sort ?? null;
  // The refusal must be of the sort shown now: an error still on screen from
  // an earlier sort says nothing about one the user has just chosen.
  const refusedSort = data.error?.refused === 'sort' ? (data.errorState?.sort ?? null) : null;
  useIsomorphicLayoutEffect(() => {
    if (sort === null || refusedSort === null || !sameSort(refusedSort, sort)) return;
    const id = `${sort.key}.${sort.dir}`;
    if (refusedSorts.current.has(id)) return;
    refusedSorts.current.add(id);
    console.warn(`[list] the server refused the sort "${id}" for "${listId}"; showing the default order`);
    showToast({ type: 'warning', message: t('list.sort.refused') });
    sortToSave.current = undefined;
    if (savedSort && sameSort(savedSort, sort)) prefs.setSort(null);
    update({ sort: null });
  }, [refusedSort, sort, savedSort, listId, update, t]);

  const resetColumns = () => {
    visit.resetColumns();
    sortToSave.current = undefined;
    if (hash.sort !== null) update({ sort: null });
  };
  const setPageSize = (size: ListPageSize) => {
    update({ pageSize: size, page: 1 });
    prefs.setPageSize(size);
  };

  const toolbarApi: ListToolbarApi = {
    filter: hash.filter,
    setFilter,
    search: hash.search,
    setSearch,
    cls: hash.cls,
    setClass: (cls) => update({ cls }),
    groupIds: hash.groupIds,
    setGroupIds: (groupIds) => update({ groupIds }),
    clearFilters,
    unreadable,
    unreadableFilter: hash.unreadableFilter,
    held,
    rowsCurrent,
    rowsSettled: data.loaded && rowsCurrent && !data.loading && !data.error,
    selection:
      selection.selection.mode === 'matching'
        ? { mode: 'matching', excluded: [...selection.selection.excluded], total: selection.selection.total }
        : // Every ticked row, also those ticked without row facts (a list that gives none).
          { mode: 'ids', rowIds: [...selection.tickedRows().keys()] },
    sort,
    pageRowIds: drawnRows.map(getRowId),
  };

  let view: ListViewState | null = null;
  if (orgRequired) view = { kind: 'orgRequired' };
  else if (held) view = { kind: 'unreadable' };
  else if (data.error?.kind === 'forbidden') view = { kind: 'forbidden', message: data.error.message || undefined };
  else if (data.error?.kind === 'timeout') view = { kind: 'timeout', message: data.error.message };
  else if (data.error) view = { kind: 'error', message: data.error.message, retryable: data.error.kind !== 'invalid' };
  else if (!data.loaded) view = { kind: 'loading' };
  else if (pageRows.length === 0 && (data.total === 0 || (data.total === null && hash.page === 1))) {
    // Without a single row to filter it is not the filter that leaves none. Only a static source
    // knows that: a server's page counts what matched.
    const nothingAtAll = source.kind === 'static' && source.rows.length === 0;
    view = userFiltered && !nothingAtAll ? { kind: 'noMatch' } : { kind: 'empty' };
  }

  // The way back from a page that could not be read. Only among the rows asked for now: of another set the
  // total is not known. A static source fails as a whole, on every page.
  const pagerAfterError =
    source.kind === 'server' &&
    (view?.kind === 'error' || view?.kind === 'timeout') &&
    rowsCurrent &&
    (data.total ?? pageRows.length) > 0;

  // A permission denial is drawn alone (as the pages draw AccessDenied): no
  // filters, Columns or bulk actions for a list the user cannot read.
  const forbidden = view?.kind === 'forbidden';
  const onForbiddenChangeRef = useRef(onForbiddenChange);
  onForbiddenChangeRef.current = onForbiddenChange;
  const reportedForbidden = useRef(false);
  useEffect(() => {
    if (reportedForbidden.current === forbidden) return;
    reportedForbidden.current = forbidden;
    onForbiddenChangeRef.current?.(forbidden);
  }, [forbidden]);
  // Ticks do not outlive a refusal of their rows, also when the rows come back: no access, or a read that left no rows.
  const ticksRefused = (forbidden || (data.error?.kind === 'invalid' && !data.loaded)) && selection.selectedCount > 0;
  const { clear: clearTicks } = selection;
  useEffect(() => {
    if (ticksRefused) clearTicks();
  }, [ticksRefused, clearTicks]);

  const boxRows = (selectAllRows ? data.sorted : null) ?? drawnRows;
  const tickable = boxRows.filter((row) => selection.selectableReason(row) === null).length;
  // Why no row of the box can be ticked: what the rows say when they all say the same.
  const reasons = new Set(tickable === 0 ? boxRows.map((row) => selection.selectableReason(row)) : []);
  const pageReason = reasons.size > 1 ? t('list.selection.noneSelectable') : ([...reasons][0] ?? null);

  // Memoized rows take these as props: each stays the same function and reads the latest render.
  const latest = useRef({ toggleRow: selection.toggleRow, drawnRows, getRowFacts });
  useIsomorphicLayoutEffect(() => {
    latest.current = { toggleRow: selection.toggleRow, drawnRows, getRowFacts };
  });
  const onToggleRow = useCallback(
    (row: Row, shiftKey: boolean) => latest.current.toggleRow(row, { shiftKey, pageRows: latest.current.drawnRows }),
    [],
  );
  const readRowFacts = useCallback((row: Row) => latest.current.getRowFacts!(row), []);
  const givesFacts = getRowFacts !== undefined;

  const listSelection = {
    isSelected: selection.isSelected,
    selectableReason: selection.selectableReason,
    onToggleRow,
    pageState: selection.pageState(boxRows),
    onTogglePage: () => selection.togglePage(boxRows),
    pageLabel: selectAllRows?.label,
    pageReason,
    rowLabel,
  };
  // What the table, the cards and `renderBody` draw checkboxes from; none when the list takes no selection.
  const drawnSelection = rowSelection ? listSelection : undefined;

  const rowLayout = layoutById ? (row: Row) => layoutById.get(getRowId(row)) : undefined;

  // A row with no visible action gets null, so a phone card draws no empty action bar.
  const { renderRowActions: ownRowActions, noMenuTitle } = props;
  const renderRowActions = useMemo(
    () =>
      ownRowActions
        ? keepByRow((row: Row) => ownRowActions(row) || null)
        : hasRowActions
          ? keepByRow((row: Row) =>
              visibleRowActions(actions, row, can).length === 0 ? null : (
                <RowActions
                  row={row}
                  rowId={getRowId(row)}
                  rowLabel={rowLabel(row)}
                  actions={actions}
                  permits={can}
                  getRowFacts={givesFacts ? readRowFacts : undefined}
                  noMenuTitle={noMenuTitle}
                  testId={testId}
                />
              ))
          : undefined,
    [ownRowActions, hasRowActions, actions, can, getRowId, rowLabel, givesFacts, readRowFacts, noMenuTitle, testId, refresh],
  );

  // Rows of the page not drawn that "all matching" includes: all of them when offered, less those unticked once chosen.
  const hiddenMatching =
    selection.selection.mode === 'matching' ? leftOut.filter((row) => selection.isSelected(getRowId(row))).length : leftOut.length;
  const matchingNote = hiddenMatching > 0 ? hiddenMatchingNote?.(hiddenMatching) : undefined;
  // Only where an action accepts it; a list that has all-matching selections counted (`onMatchingPreflight`) always offers it.
  const matchingUsable = matchingActions.length > 0 || onMatchingPreflight !== undefined;
  const offerMatching =
    rowSelection &&
    allMatching &&
    matchingUsable &&
    rowsCurrent &&
    source.kind === 'server' &&
    data.query !== null &&
    selection.selection.mode === 'ids' &&
    listSelection.pageState === 'all' &&
    data.total !== null &&
    data.total > tickable;

  const selectedLabel =
    selection.selection.mode === 'matching'
      ? t('list.selection.announceAllMatching', { formatted: formatNumber(selection.selectedCount) })
      : t('list.selection.announceSelected', { count: selection.selectedCount, formatted: formatNumber(selection.selectedCount) });

  const drawnIds = new Set(view ? [] : drawnRows.map(getRowId));
  const notShown = keepsTicks ? [...selection.tickedRows().keys()].filter((id) => !drawnIds.has(id)).length : 0;
  const keptNote = notShown > 0 ? t('list.selection.notShown', { formatted: formatNumber(notShown) }) : undefined;

  const runBulk = async (action: ObjectAction<Row, Q>) => {
    const targets = selection.targets();
    if (targets.mode === 'matching') return action.run(targets, undefined, ticks);
    // A row read again since it was ticked is given as it is now.
    const read = new Map((staticRows ?? pageRows).map((row) => [getRowId(row), row]));
    await action.run(targets, [...selection.tickedRows()].map(([id, ticked]) => read.get(id) ?? ticked.row), ticks);
  };

  // What the last change of page, filter or search brought, for the live region. Not the first
  // read, and not a read in the background: nobody asked for those.
  let outcome: string | null = null;
  if (data.loaded && rowsCurrent && !data.loading && data.shownState?.page === hash.page && data.shownState.pageSize === pageSize) {
    if (view?.kind === 'noMatch') outcome = `${t('stateParts.noMatch.titleFor', { object })}. ${t('stateParts.noMatch.description')}`;
    else if (view?.kind === 'empty') outcome = t('list.states.emptyTitle');
    else if (!view && data.total === null) outcome = t('list.pager.pageOnly', { page: formatNumber(hash.page) });
    else if (!view && data.total !== null && data.total > 0) {
      outcome = t('list.pager.range', {
        from: formatNumber(Math.min((hash.page - 1) * pageSize + 1, data.total)),
        to: formatNumber(Math.min(hash.page * pageSize, data.total)),
        total: formatNumber(data.total),
      });
    }
  }
  const asked = JSON.stringify([hash.page, pageSize, hash.filter, hash.search, hash.cls, hash.groupIds]);
  const askedBefore = useRef<string | null>(null);
  const [spoken, setSpoken] = useState('');
  useEffect(() => setSpoken(selection.announcement), [selection.announcement]);
  useEffect(() => {
    if (outcome === null || askedBefore.current === asked) return;
    const first = askedBefore.current === null;
    askedBefore.current = asked;
    if (!first) setSpoken(outcome);
  }, [outcome, asked]);

  const focusRoot = useRef<HTMLElement>(null);
  useListFocus(focusRoot, label);

  // By an attribute, as the rows mark a tick: another `class` here makes the browser style the whole list anew.
  return (
    <section ref={focusRoot} data-ticks={selection.selectedCount > 0 ? '' : undefined} className="space-y-3 max-sm:data-ticks:pb-20" data-testid={testId}>
      <div role="status" aria-live="polite" className="sr-only" data-testid={`${testId}-live`}>
        {spoken}
      </div>

      {!forbidden && (
        <div className="flex flex-wrap items-center gap-2">
          {typeof toolbar === 'function' ? toolbar(toolbarApi) : toolbar}
          {presetChip && (
            <span
              className="inline-flex max-w-full items-center gap-1 rounded-full border bg-muted px-2.5 py-1 text-xs font-medium"
              title={t('list.preset.locked')}
              data-testid={`${testId}-preset`}
            >
              <Lock className="h-3 w-3 shrink-0" aria-hidden="true" />
              <span className="min-w-0 truncate" title={presetChip.label}>{presetChip.label}</span>
              <span className="sr-only">{t('list.preset.locked')}</span>
            </span>
          )}
          <div className="ml-auto">
            <ColumnChooser
              items={chooserItems}
              visibleIds={visibleSet}
              onToggle={visit.toggleColumn}
              onMove={(id, direction) => prefs.moveColumn(id, direction, shownIds)}
              onReset={resetColumns}
              testId={`${testId}-columns`}
            />
          </div>
        </div>
      )}

      {/* Always there: what comes and goes beside the list itself makes the browser style the whole list anew. */}
      <div className="contents [:where(&>*)]:mb-3">
        {offerMatching && (
          <p className="flex flex-wrap items-center gap-2 text-sm text-muted-foreground" data-testid={`${testId}-page-selected`}>
            {t('list.selection.pageSelected', { count: tickable, formatted: formatNumber(tickable) })}
            <button
              type="button"
              className="font-medium text-primary underline-offset-2 hover:underline"
              onClick={() => data.query !== null && data.total !== null && selection.selectAllMatching(data.query, data.total)}
              data-testid={`${testId}-select-all-matching`}
            >
              {t('list.selection.selectAllMatching', { count: data.total ?? 0, formatted: formatNumber(data.total ?? 0) })}
            </button>
            {matchingNote && <span data-testid={`${testId}-matching-note`}>{matchingNote}</span>}
          </p>
        )}

        {rowSelection && selection.selectedCount > 0 && !forbidden && rowsCurrent && (
          <BulkBar
            selectedLabel={selectedLabel}
            actions={selection.selection.mode === 'matching' ? matchingActions : bulkActions}
            gateFor={(action) => gateBulkAction(action, gateInputFor(action))}
            onRun={runBulk}
            onClear={selection.clear}
            unavailable={data.error ? t('list.bulk.unavailable') : null}
            emptyHint={bulkEmptyHint}
            note={selection.selection.mode === 'matching' ? matchingNote : keptNote}
            inlineCount={bulkInlineCount}
            inList={bulkBarInList}
            testId={`${testId}-bulk`}
          />
        )}
      </div>

      <StateRegion label={label}>
        {data.stale && (!view || view.kind === 'empty' || view.kind === 'noMatch') && (
          <div className="mb-3">
            <ReadFailed
              variant="warning"
              message={t('stateParts.error.refreshFailed')}
              onRetry={data.stale.retry}
              retrying={data.stale.retrying}
              testId={`${testId}-stale`}
              retryTestId={`${testId}-stale-retry`}
            />
          </div>
        )}
        {view ? (
          <ListStates
            state={view}
            columnCount={shown.length + 1}
            object={object}
            overrides={states}
            onRetry={() => {
              prefs.readAgain();
              data.retry();
            }}
            onClearFilters={userFiltered || held ? clearFilters : undefined}
            testId={`${testId}-state`}
          />
        ) : drawnRows.length === 0 && pageRows.length > 0 && nothingDrawn ? (
          // The rows left out are still those of the filter before: that none is drawn says nothing yet.
          rowsCurrent ? nothingDrawn : (
            <ListStates state={{ kind: 'loading' }} columnCount={shown.length + 1} object={object} overrides={states} testId={`${testId}-state`} />
          )
        ) : renderBody ? (
          <div className="space-y-3">
            {drawnSelection && <SelectPageBox selection={drawnSelection} disabled={pageOnItsWay} testId={`${testId}-body-select-page`} />}
            {renderBody(
              drawnRows,
              drawnSelection && {
                isTicked: (row) => drawnSelection.isSelected(getRowId(row)),
                box: (row) => {
                  const id = getRowId(row);
                  return <SelectRowBox row={row} id={id} selection={drawnSelection} testId={`${testId}-body-select-${id}`} />;
                },
              },
            )}
          </div>
        ) : (
          <ListTable
            label={label}
            columns={drawnColumns}
            rows={drawnRows}
            getRowId={getRowId}
            sort={headSort}
            sortPendingKey={sortPendingKey}
            onSort={setSort}
            total={data.total}
            offset={(hash.page - 1) * pageSize}
            selection={drawnSelection}
            renderRowActions={renderRowActions}
            busy={dimmed}
            selectPageDisabled={pageOnItsWay}
            rowLayout={rowLayout}
            isCurrentRow={isCurrentRow}
            tbodyRef={roving.tbodyRef}
            onBodyKeyDown={roving.onBodyKeyDown}
            onBodyFocus={roving.onBodyFocus}
            cards={
              <ListCards
                columns={drawnColumns}
                rows={drawnRows}
                getRowId={getRowId}
                sort={headSort}
                sortPending={sortOnItsWay}
                onSortChange={setCardSort}
                selection={drawnSelection}
                renderRowActions={renderRowActions}
                rowLayout={rowLayout}
                isCurrentRow={isCurrentRow}
                busy={pageOnItsWay}
                testId={`${testId}-cards`}
              />
            }
            testId={`${testId}-table`}
          />
        )}
      </StateRegion>

      {((data.loaded && !view) || pagerAfterError) && (
        <ListPager
          page={hash.page}
          pageSize={pageSize}
          total={data.total}
          // The rows read before are of another page.
          pageRowCount={pagerAfterError ? 0 : pageRows.length}
          rowsShown={!pagerAfterError}
          pageSizes={pageSizes}
          onPageChange={(page) => update({ page })}
          onPageSizeChange={setPageSize}
          announces={false}
          testId={`${testId}-pager`}
        />
      )}
    </section>
  );
}
