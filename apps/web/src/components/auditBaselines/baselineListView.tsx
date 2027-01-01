import type { ReactNode } from 'react';
import { orgAgnosticListHash, useListUrlState } from '@/lib/useListUrlState';
import { useOrgStore } from '../../stores/orgStore';
import { SearchBox } from '../shared/filter/SearchBox';
import type { ListColumn } from '../shared/list';
import { ListCards } from '../shared/list/ListCards';
import { ListTable } from '../shared/list/ListTable';
import { parseListHash, useListHashState, writeListHash } from '../shared/list/useListHashState';

export const BASELINE_TABS = ['dashboard', 'baselines', 'approvals'] as const;
export type BaselineTab = (typeof BASELINE_TABS)[number];

type FilterValues = Record<string, readonly string[]>;

export const BASELINE_FILTERS = { os: ['windows', 'macos', 'linux'], state: ['active', 'inactive'] } as const;
export const APPROVAL_FILTERS = { status: ['pending', 'approved', 'rejected', 'expired', 'consumed'] } as const;

/** The tab with its search, filters and order: none of them names something of one organization. */
export function baselineHashAcrossOrgSwitch(hash: string): string {
  const kept = orgAgnosticListHash(hash, { tabs: BASELINE_TABS, filters: { ...BASELINE_FILTERS, ...APPROVAL_FILTERS } });
  const list = { knownTabs: BASELINE_TABS };
  return writeListHash(kept, { ...parseListHash(kept, list), sort: parseListHash(hash, list).sort }, list);
}

export interface ListColumns<Row, F extends FilterValues> {
  /** Hash key of each filter, with the values it can have. */
  filters: F;
  /** Whether a row has the value chosen for a filter. */
  has(row: Row, filter: keyof F, value: string): boolean;
  /** The words of a row that the search looks in. */
  words(row: Row): (string | null | undefined)[];
  /** What a column is sorted by: the text shown, or a number for a date or an amount. */
  sortBy: Record<string, (row: Row) => string | number>;
}

/**
 * Search, filters and order of a list whose rows are all in the browser, kept in
 * the address after the tab. Without a chosen order the rows stay as the server sent them.
 */
export function useBaselineListView<Row, F extends FilterValues>(rows: Row[], { filters, has, words, sortBy }: ListColumns<Row, F>) {
  const scope = useOrgStore((s) => s.currentOrgId) ?? 'all';
  const view = useListUrlState({ tabs: BASELINE_TABS, filters, scope });
  const { state, update } = useListHashState({ knownTabs: BASELINE_TABS });

  const wanted = view.search.trim().toLowerCase();
  const chosen = Object.entries(view.filters) as [keyof F, string | undefined][];
  const shown = rows.filter((row) =>
    chosen.every(([name, value]) => value === undefined || has(row, name, value))
    && (wanted === '' || words(row).some((word) => word?.toLowerCase().includes(wanted))));

  const sort = state.sort && Object.hasOwn(sortBy, state.sort.key) ? state.sort : null;
  if (sort) {
    const by = sortBy[sort.key]!;
    const direction = sort.dir === 'asc' ? 1 : -1;
    shown.sort((one, other) => {
      const [a, b] = [by(one), by(other)];
      return direction * (typeof a === 'number' && typeof b === 'number' ? a - b : String(a).localeCompare(String(b), undefined, { numeric: true }));
    });
  }

  return {
    ...view,
    shown,
    sort,
    setSort: (next: { key: string; dir: 'asc' | 'desc' } | null) => update({ sort: next }),
    toggleSort: (key: string) => update({ sort: { key, dir: sort?.key === key && sort.dir === 'asc' ? 'desc' : 'asc' } }),
  };
}

type View = Pick<ReturnType<typeof useBaselineListView>, 'search' | 'setSearch' | 'sort' | 'setSort' | 'toggleSort'>;

/** The search box, and beside it the filters given as children. */
export function BaselineListTools({ view, scope, testId, children }: { view: View; scope: string; testId: string; children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <div className="flex h-10 items-center rounded-md border bg-background px-3 focus-within:ring-2 focus-within:ring-ring">
        <SearchBox value={view.search} onChange={view.setSearch} scope={scope} testId={testId} />
      </div>
      {children}
    </div>
  );
}

/**
 * The rows as a table, and on a phone as cards. A column with a `sortKey` sorts the
 * list; without a `view` the list has no order of its own, and no column offers one.
 */
export function BaselineTable<Row>({ view, label, columns, rows, getRowId, renderRowActions, variant, testId }: {
  view: View | null;
  label: string;
  columns: readonly ListColumn<Row>[];
  rows: readonly Row[];
  getRowId(row: Row): string;
  renderRowActions?(row: Row): ReactNode;
  variant?: 'card' | 'flat';
  /** Rows are `<testId>-table-row-<id>`, cards `<testId>-cards-card-<id>`. */
  testId: string;
}) {
  const shared = {
    columns: view ? columns : columns.map((column) => ({ ...column, sortKey: undefined })),
    rows,
    getRowId,
    sort: view?.sort ?? null,
    renderRowActions,
  };
  return (
    <ListTable
      {...shared}
      label={label}
      onSort={(key) => view?.toggleSort(key)}
      total={rows.length}
      offset={0}
      cards={<ListCards {...shared} onSortChange={(sort) => view?.setSort(sort)} testId={`${testId}-cards`} />}
      variant={variant}
      testId={`${testId}-table`}
    />
  );
}
