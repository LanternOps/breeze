import type { Device, DeviceListPage, DeviceListQuery } from '../../services/api';

import { orderDevices, type DeviceStatusFilter } from './deviceListFilters';

/**
 * The device list as the server filters and pages it. Pure: no React, so the
 * order of answers is testable (as `searchCoordinator` does for the search).
 *
 * Every change of a filter and every re-read starts a new generation, and only
 * the newest generation may write. A filter change drops the rows, because they
 * do not answer the new question; a re-read of the same question keeps them
 * until all its pages are there, and keeps them for good if it fails.
 */
export interface DeviceListSnapshot {
  query: string;
  status: DeviceStatusFilter;
  items: Device[];
  /** How many devices match the filters. Null while the server has not said. */
  total: number | null;
  hasMore: boolean;
  /** About the first page of these filters; `ready` has rows or a true "none". */
  phase: 'loading' | 'ready' | 'failed';
  refreshing: boolean;
  /** The rows are from before a re-read that failed. */
  outdated: boolean;
  loadingMore: boolean;
  moreFailed: boolean;
  /** Null for a count the server has not given. */
  counts: Record<DeviceStatusFilter, number | null>;
}

export interface DeviceListOptions {
  orgId: string | null;
  orgName: string | null;
  read: (query: DeviceListQuery) => Promise<DeviceListPage>;
  /** Asked once, and only for rows that came without the organization's name. */
  organizations: () => Promise<Array<{ id: string; name: string }>>;
  report: (reason: unknown) => void;
  debounceMs?: number;
}

export interface DeviceList {
  setQuery: (query: string) => void;
  setStatus: (status: DeviceStatusFilter) => void;
  /** The first read, or a re-read of all pages that are shown. */
  refresh: () => Promise<void>;
  loadMore: () => Promise<void>;
  /** Stops a search that waits to be sent. */
  pause: () => void;
  getSnapshot: () => DeviceListSnapshot;
  subscribe: (listener: () => void) => () => void;
}

const FILTERS: DeviceStatusFilter[] = ['all', 'online', 'offline'];
const NO_COUNTS = { all: null, online: null, offline: null };

export function createDeviceList(options: DeviceListOptions): DeviceList {
  const { orgId, read, report } = options;
  const debounceMs = options.debounceMs ?? 300;
  const orgNames = new Map<string, string>();
  if (orgId && options.orgName) orgNames.set(orgId, options.orgName);

  let snapshot: DeviceListSnapshot = {
    query: '', status: 'all', items: [], total: null, hasMore: false, phase: 'loading',
    refreshing: false, outdated: false, loadingMore: false, moreFailed: false, counts: NO_COUNTS,
  };
  let rows: Device[] = [];
  let pages = 0;
  let cursor: string | null = null;
  let generation = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let organizationsAsked = false;
  const listeners = new Set<() => void>();

  const set = (next: Partial<DeviceListSnapshot>) => {
    snapshot = { ...snapshot, ...next };
    for (const listener of listeners) listener();
  };

  const pause = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };

  const filters = (status: DeviceStatusFilter): DeviceListQuery => ({
    orgId,
    search: snapshot.query.trim() || undefined,
    status: status === 'all' ? undefined : status,
  });

  const named = () =>
    rows.map((row) =>
      row.organizationName || !row.organizationId
        ? row
        : { ...row, organizationName: orgNames.get(row.organizationId) }
    );

  const show = (next: Partial<DeviceListSnapshot>) => {
    for (const row of rows) {
      if (row.organizationId && row.organizationName) orgNames.set(row.organizationId, row.organizationName);
    }
    const whole = pages === 1 && !cursor;
    set({ ...next, items: whole ? orderDevices(named()) : named(), hasMore: Boolean(cursor) });
    const nameless = rows.some((r) => r.organizationId && !r.organizationName && !orgNames.has(r.organizationId));
    if (!nameless || organizationsAsked) return;
    organizationsAsked = true;
    options.organizations().then(
      (list) => {
        for (const org of list) orgNames.set(org.id, org.name);
        show({});
      },
      (reason: unknown) => {
        // The next read asks again.
        organizationsAsked = false;
        report(reason);
      }
    );
  };

  const append = (known: Device[], page: Device[]) => {
    const ids = new Set(known.map((d) => d.id));
    return [...known, ...page.filter((d) => !ids.has(d.id))];
  };

  /** The numbers of the chips that are not chosen; the chosen one has the total. */
  const readCounts = (turn: number, chosen: DeviceStatusFilter) => {
    for (const filter of FILTERS) {
      if (filter === chosen) continue;
      read({ ...filters(filter), limit: 1 }).then(
        ({ total }) => {
          if (turn === generation) set({ counts: { ...snapshot.counts, [filter]: total } });
        },
        (reason: unknown) => {
          report(reason);
          if (turn === generation) set({ counts: { ...snapshot.counts, [filter]: null } });
        }
      );
    }
  };

  const load = async () => {
    pause();
    const turn = ++generation;
    const { status, phase } = snapshot;
    const again = phase === 'ready';
    set(
      again
        ? { refreshing: true, loadingMore: false }
        : { phase: 'loading', refreshing: false, loadingMore: false, moreFailed: false }
    );
    readCounts(turn, status);
    try {
      const wanted = Math.max(1, pages);
      const first = await read(filters(status));
      let found = append([], first.items);
      let next = first.nextCursor;
      let got = 1;
      while (next && got < wanted && turn === generation) {
        const page = await read({ ...filters(status), cursor: next });
        found = append(found, page.items);
        next = page.nextCursor === next ? null : page.nextCursor;
        got += 1;
      }
      if (turn !== generation) return;
      rows = found;
      cursor = next;
      pages = got;
      show({
        phase: 'ready', refreshing: false, outdated: false, moreFailed: false,
        total: first.total, counts: { ...snapshot.counts, [status]: first.total },
      });
    } catch (reason) {
      report(reason);
      if (turn !== generation) return;
      set(again ? { refreshing: false, outdated: true } : { phase: 'failed' });
    }
  };

  /** Another question: nothing of the old answer stays. */
  const restart = (next: Partial<DeviceListSnapshot>) => {
    pause();
    generation += 1;
    rows = [];
    pages = 0;
    cursor = null;
    set({
      ...next, items: [], total: null, hasMore: false, phase: 'loading',
      refreshing: false, outdated: false, loadingMore: false, moreFailed: false,
    });
  };

  return {
    setQuery(query) {
      if (query.trim() === snapshot.query.trim()) {
        if (query !== snapshot.query) set({ query });
        return;
      }
      restart({ query, counts: NO_COUNTS });
      timer = setTimeout(() => void load(), debounceMs);
    },
    setStatus(status) {
      if (status === snapshot.status) return;
      restart({ status });
      void load();
    },
    refresh: load,
    async loadMore() {
      if (!cursor || snapshot.loadingMore || snapshot.refreshing || snapshot.phase !== 'ready') return;
      const turn = generation;
      const from = cursor;
      set({ loadingMore: true, moreFailed: false });
      try {
        const page = await read({ ...filters(snapshot.status), cursor: from });
        if (turn !== generation) return;
        rows = append(rows, page.items);
        cursor = page.nextCursor === from ? null : page.nextCursor;
        pages += 1;
        show({ loadingMore: false });
      } catch (reason) {
        report(reason);
        if (turn === generation) set({ loadingMore: false, moreFailed: true });
      }
    },
    pause,
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
