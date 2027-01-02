import { useEffect, useMemo, useRef } from 'react';
import type { DeviceListQuery } from '@breeze/shared';
import type { DeviceRow } from '@/lib/deviceList/types';
import { loadDevicePage } from '@/lib/deviceList/deviceListClient';
import { withRequestLimit } from '../../hooks/requestLimit';
import { useOrgStore } from '../../stores/orgStore';
import type { SelectionSnapshot } from '../shared/list/useListSelection';
import { deviceRowFacts } from './list/deviceActions';
import type { DeviceListViewProps } from './list/DeviceListView';

type SelectionStore = NonNullable<DeviceListViewProps['selectionStore']>;
type Snapshot = SelectionSnapshot<DeviceRow, DeviceListQuery>;

const PAGE_SIZE = 200;
const PARALLEL_READS = 4;
/** The message about the action waits for the rows, so it cannot wait for long. */
const ROWS_LIMIT_MS = 4_000;

export interface KeptTicks {
  /** How many of the refused devices are ticked now. */
  count: number;
  /** Rows that were read for it: of "all matching", the list knows only the pages it showed. */
  rows: readonly DeviceRow[];
}

const NOTHING: KeptTicks = { count: 0, rows: [] };
/** The ids of commands and moves are those of agents; another class can have a row with the same id. */
const isAgentOf = (ids: ReadonlySet<string>) => (row: DeviceRow) => row.class === 'agent' && ids.has(row.id);

/** The rows of these devices among those that match the query, as many as can be found. */
async function readRows(query: DeviceListQuery, total: number, ids: ReadonlySet<string>, signal: AbortSignal): Promise<DeviceRow[]> {
  const { fields: _fields, include: _include, ...rest } = query;
  const found = new Map<string, DeviceRow>();
  const wanted = isAgentOf(ids);
  const pages = Math.ceil(total / PAGE_SIZE);
  let next = 1;
  const reader = async () => {
    while (next <= pages && found.size < ids.size) {
      const page = await loadDevicePage({ ...rest, page: next++, pageSize: PAGE_SIZE, includeTotal: false }, signal);
      for (const row of page.rows) if (wanted(row)) found.set(row.id, row);
    }
  };
  await Promise.all(Array.from({ length: PARALLEL_READS }, reader));
  return [...found.values()];
}

/**
 * After an action on ticked devices, exactly the refused ones stay ticked, so
 * that the person sees them and can go on with them. The list takes them from
 * `store` at the refresh that follows, which stands in front of `base` (the
 * ticks that come back from the flow editor).
 *
 * `begin` when the action starts; `keep` with its answer. `done` hears what is
 * ticked now, at once for ticked rows, and after the rows were read for "all
 * matching". The ticks stay as they are, and `count` is 0, when nothing was
 * refused, the person changed the selection or the address meanwhile, or the
 * rows could not be read.
 */
export function useRefusedTicks({ base, hosted, reload }: {
  base: SelectionStore | undefined;
  /** In a list on another page there is no `base`; elsewhere it comes once the person is known, and the list waits for it. */
  hosted: boolean;
  reload(): void;
}) {
  const ownRef: SelectionStore['ref'] = useRef(null);
  const ref = base?.ref ?? ownRef;
  const pending = useRef<Snapshot | null>(null);
  /** The ticks that the list asked for last are those of `keep`, not of `base`. */
  const mine = useRef(false);
  const gone = useRef(new AbortController());
  useEffect(() => {
    const controller = new AbortController();
    gone.current = controller;
    return () => controller.abort();
  }, []);

  const store = useMemo<SelectionStore | undefined>(() => {
    if (!hosted && !base) return undefined;
    const takeKept = () => {
      const kept = pending.current;
      pending.current = null;
      mine.current = kept !== null;
      if (kept) base?.onChanged?.();
      return kept;
    };
    return {
      ref,
      read: () => takeKept() ?? base?.read() ?? null,
      takeNext: takeKept,
      // Under another filter than they were made in, they do not come back later.
      stillStored: () => !mine.current && base?.stillStored?.() !== false,
      onRestored: (snapshot) => {
        if (!mine.current) return base?.onRestored?.(snapshot);
        // The button that was pressed can be gone, with a menu or a list that was built again.
        requestAnimationFrame(() => {
          if (document.activeElement && document.activeElement !== document.body) return;
          document.querySelector<HTMLElement>('[data-selection-bar] button')?.focus({ preventScroll: true });
        });
      },
      onChanged: () => base?.onChanged?.(),
    };
  }, [base, hosted, ref]);

  const selectionNow = () => (ref.current?.() ?? null) as Snapshot | null;
  /** `refreshes`: the page reads the list again with the answer, which unticks. */
  const begin = (refreshes = false) => ({ selection: selectionNow(), address: window.location.href, orgId: useOrgStore.getState().currentOrgId, refreshes });

  const keep = (start: ReturnType<typeof begin>, refusedIds: readonly string[], done: (kept: KeptTicks) => void): void | Promise<void> => {
    const { selection } = start;
    if (refusedIds.length === 0 || !selection) return done(NOTHING);
    const refused = isAgentOf(new Set(refusedIds));
    const tick = (rows: Extract<Snapshot, { mode: 'ids' }>['rows']) => {
      pending.current = { v: 1, resetKey: selection.resetKey, mode: 'ids', rows };
      reload();
    };

    if (selection.mode === 'ids') {
      const now = selectionNow();
      if (now?.mode !== 'ids' || now.resetKey !== selection.resetKey) return done(NOTHING);
      const before = new Set(selection.rows.map(({ row }) => row.rowId));
      // One that was ticked while the action ran stays too.
      const rows = now.rows.filter(({ row }) => refused(row) || !before.has(row.rowId));
      const count = rows.filter(({ row }) => refused(row)).length;
      if (count > 0) tick(rows);
      return done({ count, rows: [] });
    }

    return withRequestLimit(gone.current.signal, (signal) => readRows(selection.query, selection.total, new Set(refusedIds), signal), ROWS_LIMIT_MS)
      .catch((err: unknown) => {
        console.warn('[useRefusedTicks] the refused devices could not be read', err);
        return [] as DeviceRow[];
      })
      .then((rows) => {
        if (gone.current.signal.aborted) return done(NOTHING);
        const now = selectionNow();
        const same = window.location.href === start.address && useOrgStore.getState().currentOrgId === start.orgId && (now === null ? start.refreshes
          : (now.mode === 'matching' && now.query === selection.query && now.excluded.join() === selection.excluded.join()));
        if (!same || rows.length === 0) return done({ count: 0, rows });
        tick(rows.map((row) => ({ row, facts: deviceRowFacts(row) })));
        done({ count: rows.length, rows });
      });
  };

  return { store, begin, keep };
}
