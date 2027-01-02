import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatNumber } from '../../../lib/i18n/format';
import type { ActionTargets, RowFacts, Selection } from './types';

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

/** A ticked row as it was when ticked: the row itself and the facts actions gate on. */
export interface TickedRow<Row> {
  row: Row;
  facts: RowFacts | null;
}

export interface UseListSelectionArgs<Row> {
  getRowId(row: Row): string;
  getRowFacts?(row: Row): RowFacts;
  isSelectable?(row: Row): true | { reason: string };
  /** The filter, search, scope and class, serialized. A change clears the selection. */
  resetKey: string;
  /**
   * Every row id the source holds, when the list knows them all (a static
   * source). A ticked row that is no longer among them is unticked.
   */
  presentIds?: ReadonlySet<string>;
}

/** Rows an action was carried out on, to be unticked. */
export interface SettledRows<Q> {
  rowIds: readonly string[];
  /**
   * The "all matching" selection the action ran on, by the query object its
   * targets carried. `whole`: nothing of it was refused, so it is cleared;
   * otherwise only `rowIds` leave it. Any other selection made since stays.
   */
  matching?: { query: Q; whole: boolean };
}

export type PageSelectionState = 'none' | 'some' | 'all';

export interface ListSelectionApi<Row, Q> {
  selection: Selection<Q>;
  selectedCount: number;
  isSelected(id: string): boolean;
  /** Why a row cannot be ticked, or null when it can. */
  selectableReason(row: Row): string | null;
  toggleRow(row: Row, opts?: { shiftKey?: boolean; pageRows?: readonly Row[] }): void;
  pageState(pageRows: readonly Row[]): PageSelectionState;
  togglePage(pageRows: readonly Row[]): void;
  /**
   * Unticks these rows if any is ticked (rows the page stopped drawing). An
   * "all matching" selection is left as it is.
   */
  untickRows(rows: readonly Row[]): void;
  /** Unticks what an action was carried out on, on whatever page it is; every other tick stays. */
  settle(done: SettledRows<Q>): void;
  /** `query` is the effective server query at the moment the user chose it. */
  selectAllMatching(query: Q, total: number): void;
  clear(): void;
  /** Ticked rows in tick order (`ids` mode); empty in `matching` mode. */
  tickedRows(): ReadonlyMap<string, TickedRow<Row>>;
  targets(): ActionTargets<Q>;
  /** The selection now, to be stored and given to `restore` when the list is opened again. */
  snapshot(): SelectionSnapshot<Row, Q>;
  /**
   * Takes the place of the selection with a stored snapshot. False, and nothing
   * changes, for a value of another shape or version, or one made under another
   * `resetKey`. A row of `now` (the page just read) comes back as it is there,
   * and "all matching" counts what matches now. One without some rows is refused
   * when another number matches than then: whether those rows are among the ones
   * that came or went cannot be told, so neither can its count.
   */
  restore(stored: unknown, now?: { rows: readonly Row[]; total: number | null }): boolean;
  /**
   * The page was read again: a ticked row is as it is there now, and "all
   * matching" counts what matches now. True when something was ticked anew.
   */
  renew(rows: readonly Row[], total: number | null): boolean;
  /** Text for the list's polite live region. */
  announcement: string;
}

/** A selection as text can hold it, with the filter, search, scope and class it was made under. */
export type SelectionSnapshot<Row, Q> = { v: 1; resetKey: string } & (
  | { mode: 'ids'; rows: Array<TickedRow<Row>> }
  | { mode: 'matching'; query: Q; excluded: string[]; total: number });

type State<Row, Q> =
  | { mode: 'ids'; rows: Map<string, TickedRow<Row>> }
  | { mode: 'matching'; query: Q; excluded: Set<string>; total: number };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isFacts = (value: unknown): value is RowFacts | null =>
  value === null
  || (isRecord(value) && typeof value.class === 'string' && typeof value.status === 'string' && typeof value.orgId === 'string');

const emptyIds = <Row, Q>(): State<Row, Q> => ({ mode: 'ids', rows: new Map() });

/**
 * Selection for one list: ticked rows that survive paging and sorting, or every
 * row matching a captured server query minus the rows the user unticked.
 */
export function useListSelection<Row, Q = unknown>(args: UseListSelectionArgs<Row>): ListSelectionApi<Row, Q> {
  const { t } = useTranslation('common');
  const { getRowId, getRowFacts, isSelectable, resetKey, presentIds } = args;
  const [state, setState] = useState<State<Row, Q>>(emptyIds);
  const [announcement, setAnnouncement] = useState('');
  const anchorRef = useRef<string | null>(null);
  const stateRef = useRef(state);
  stateRef.current = state;

  const countOf = (s: State<Row, Q>) => (s.mode === 'ids' ? s.rows.size : Math.max(0, s.total - s.excluded.size));

  const announceFor = useCallback(
    (s: State<Row, Q>) => {
      if (s.mode === 'matching' && s.excluded.size === 0) {
        return t('list.selection.announceAllMatching', { formatted: formatNumber(s.total) });
      }
      const count = countOf(s);
      return t('list.selection.announceSelected', { count, formatted: formatNumber(count) });
    },
    [t],
  );

  const commit = useCallback(
    (next: State<Row, Q>) => {
      // Unticking every matching row leaves nothing selected: back to plain ids.
      const settled = next.mode === 'matching' && countOf(next) === 0 ? emptyIds<Row, Q>() : next;
      stateRef.current = settled;
      setState(settled);
      setAnnouncement(announceFor(settled));
    },
    [announceFor],
  );

  const firstResetKey = useRef(resetKey);
  // In the commit that shows the new rows: later, it would also drop a tick made on them meanwhile.
  useIsomorphicLayoutEffect(() => {
    if (firstResetKey.current === resetKey) return;
    firstResetKey.current = resetKey;
    anchorRef.current = null;
    if (countOf(stateRef.current) === 0 && stateRef.current.mode === 'ids') return;
    const cleared = emptyIds<Row, Q>();
    stateRef.current = cleared;
    setState(cleared);
    setAnnouncement(t('list.selection.announceCleared'));
  }, [resetKey, t]);

  // A ticked row that left a source holding every row (assigned, removed) is unticked.
  useEffect(() => {
    const current = stateRef.current;
    if (!presentIds || current.mode !== 'ids') return;
    const gone = [...current.rows.keys()].filter((id) => !presentIds.has(id));
    if (gone.length === 0) return;
    const rows = new Map(current.rows);
    for (const id of gone) rows.delete(id);
    if (anchorRef.current !== null && !presentIds.has(anchorRef.current)) anchorRef.current = null;
    commit({ mode: 'ids', rows });
  }, [presentIds, commit]);

  const selectableReason = useCallback(
    (row: Row): string | null => {
      const verdict = isSelectable ? isSelectable(row) : true;
      return verdict === true ? null : verdict.reason;
    },
    [isSelectable],
  );

  const isSelectedIn = (s: State<Row, Q>, id: string) => (s.mode === 'ids' ? s.rows.has(id) : !s.excluded.has(id));

  /** Returns a copy of `s` with each of `rows` set to `on`; rows that cannot be ticked are skipped. */
  const setRows = useCallback(
    (s: State<Row, Q>, rows: readonly Row[], on: boolean): State<Row, Q> => {
      if (s.mode === 'ids') {
        const next = new Map(s.rows);
        for (const row of rows) {
          if (selectableReason(row) !== null) continue;
          const id = getRowId(row);
          if (on) {
            if (!next.has(id)) next.set(id, { row, facts: getRowFacts ? getRowFacts(row) : null });
          } else {
            next.delete(id);
          }
        }
        return { mode: 'ids', rows: next };
      }
      const excluded = new Set(s.excluded);
      for (const row of rows) {
        if (selectableReason(row) !== null) continue;
        const id = getRowId(row);
        if (on) excluded.delete(id);
        else excluded.add(id);
      }
      return { ...s, excluded };
    },
    [getRowFacts, getRowId, selectableReason],
  );

  const toggleRow = useCallback(
    (row: Row, opts: { shiftKey?: boolean; pageRows?: readonly Row[] } = {}) => {
      if (selectableReason(row) !== null) return;
      const id = getRowId(row);
      const current = stateRef.current;
      const on = !isSelectedIn(current, id);
      let rows: readonly Row[] = [row];
      const anchor = anchorRef.current;
      if (opts.shiftKey && opts.pageRows && anchor !== null && anchor !== id) {
        const ids = opts.pageRows.map(getRowId);
        const from = ids.indexOf(anchor);
        const to = ids.indexOf(id);
        // The anchor must be on the page the user is looking at.
        if (from !== -1 && to !== -1) {
          rows = opts.pageRows.slice(Math.min(from, to), Math.max(from, to) + 1);
        }
      }
      anchorRef.current = id;
      commit(setRows(current, rows, on));
    },
    [commit, getRowId, selectableReason, setRows],
  );

  const pageState = useCallback(
    (pageRows: readonly Row[]): PageSelectionState => {
      const selectable = pageRows.filter((row) => selectableReason(row) === null);
      if (selectable.length === 0) return 'none';
      const ticked = selectable.filter((row) => isSelectedIn(state, getRowId(row))).length;
      if (ticked === 0) return 'none';
      return ticked === selectable.length ? 'all' : 'some';
    },
    [getRowId, selectableReason, state],
  );

  const togglePage = useCallback(
    (pageRows: readonly Row[]) => {
      const current = stateRef.current;
      const selectable = pageRows.filter((row) => selectableReason(row) === null);
      const allTicked = selectable.length > 0 && selectable.every((row) => isSelectedIn(current, getRowId(row)));
      commit(setRows(current, selectable, !allTicked));
    },
    [commit, getRowId, selectableReason, setRows],
  );

  const untickRows = useCallback(
    (rows: readonly Row[]) => {
      const current = stateRef.current;
      if (current.mode !== 'ids' || !rows.some((row) => current.rows.has(getRowId(row)))) return;
      const next = new Map(current.rows);
      for (const row of rows) next.delete(getRowId(row));
      if (anchorRef.current !== null && !next.has(anchorRef.current)) anchorRef.current = null;
      commit({ mode: 'ids', rows: next });
    },
    [commit, getRowId],
  );

  const settle = useCallback(
    ({ rowIds, matching }: SettledRows<Q>) => {
      const current = stateRef.current;
      if (current.mode === 'matching') {
        if (current.query !== matching?.query) return;
        commit(matching.whole ? emptyIds() : { ...current, excluded: new Set([...current.excluded, ...rowIds]) });
        return;
      }
      if (!rowIds.some((id) => current.rows.has(id))) return;
      const next = new Map(current.rows);
      for (const id of rowIds) next.delete(id);
      if (anchorRef.current !== null && !next.has(anchorRef.current)) anchorRef.current = null;
      commit({ mode: 'ids', rows: next });
    },
    [commit],
  );

  const selectAllMatching = useCallback(
    (query: Q, total: number) => {
      anchorRef.current = null;
      commit({ mode: 'matching', query, excluded: new Set(), total });
    },
    [commit],
  );

  const clear = useCallback(() => {
    anchorRef.current = null;
    commit(emptyIds<Row, Q>());
  }, [commit]);

  const resetKeyRef = useRef(resetKey);
  resetKeyRef.current = resetKey;
  const snapshot = useCallback((): SelectionSnapshot<Row, Q> => {
    const now = stateRef.current;
    const head = { v: 1 as const, resetKey: resetKeyRef.current };
    return now.mode === 'ids'
      ? { ...head, mode: 'ids', rows: [...now.rows.values()] }
      : { ...head, mode: 'matching', query: now.query, excluded: [...now.excluded], total: now.total };
  }, []);

  /** The stored ticks by row id, or null when one of them is not a row of this list. */
  const storedRows = (value: unknown): Map<string, TickedRow<Row>> | null => {
    if (!Array.isArray(value)) return null;
    const rows = new Map<string, TickedRow<Row>>();
    for (const ticked of value) {
      if (!isRecord(ticked) || !isRecord(ticked.row) || !isFacts(ticked.facts)) return null;
      const row = ticked.row as Row;
      const id: unknown = getRowId(row);
      if (typeof id !== 'string' || id === '') return null;
      rows.set(id, { row, facts: ticked.facts });
    }
    return rows;
  };

  const restore = (stored: unknown, now?: { rows: readonly Row[]; total: number | null }): boolean => {
    if (!isRecord(stored) || stored.v !== 1 || stored.resetKey !== resetKey) return false;
    let next: State<Row, Q>;
    if (stored.mode === 'ids') {
      const rows = storedRows(stored.rows);
      if (!rows) return false;
      for (const row of now?.rows ?? []) {
        const id = getRowId(row);
        if (!rows.has(id)) continue;
        if (selectableReason(row) === null) rows.set(id, { row, facts: getRowFacts ? getRowFacts(row) : null });
        else rows.delete(id);
      }
      next = { mode: 'ids', rows };
    } else if (stored.mode === 'matching') {
      const { query, excluded, total } = stored;
      if (!isRecord(query) || typeof total !== 'number') return false;
      if (!Array.isArray(excluded) || !excluded.every((id): id is string => typeof id === 'string')) return false;
      const matches = now?.total ?? total;
      if (excluded.length > 0 && matches !== total) return false;
      next = { mode: 'matching', query: query as Q, excluded: new Set(excluded), total: matches };
    } else {
      return false;
    }
    anchorRef.current = null;
    commit(next);
    return true;
  };

  const renew = (rows: readonly Row[], total: number | null): boolean => {
    const current = stateRef.current;
    if (current.mode === 'matching') {
      if (total === null || total === current.total) return false;
      commit({ ...current, total });
      return true;
    }
    const read = rows.filter((row) => current.rows.has(getRowId(row)));
    if (read.length === 0) return false;
    const next = new Map(current.rows);
    for (const row of read) {
      if (selectableReason(row) === null) next.set(getRowId(row), { row, facts: getRowFacts ? getRowFacts(row) : null });
      else next.delete(getRowId(row));
    }
    commit({ mode: 'ids', rows: next });
    return true;
  };

  const selection = useMemo<Selection<Q>>(() => {
    if (state.mode === 'matching') return state;
    const rows = new Map<string, RowFacts>();
    for (const [id, ticked] of state.rows) if (ticked.facts) rows.set(id, ticked.facts);
    return { mode: 'ids', rows };
  }, [state]);

  const tickedRows = useCallback(
    (): ReadonlyMap<string, TickedRow<Row>> => (state.mode === 'ids' ? state.rows : new Map()),
    [state],
  );

  const targets = useCallback((): ActionTargets<Q> => {
    if (state.mode === 'matching') return { mode: 'matching', query: state.query, excluded: [...state.excluded] };
    const ids = [...state.rows.keys()];
    const facts = [...state.rows.values()].flatMap((ticked) => (ticked.facts ? [ticked.facts] : []));
    return { mode: 'ids', ids, facts };
  }, [state]);

  return {
    selection,
    selectedCount: countOf(state),
    isSelected: (id: string) => isSelectedIn(state, id),
    selectableReason,
    toggleRow,
    pageState,
    togglePage,
    untickRows,
    settle,
    selectAllMatching,
    clear,
    tickedRows,
    targets,
    snapshot,
    restore,
    renew,
    announcement,
  };
}
