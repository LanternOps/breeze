import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ListPreferences } from '@breeze/shared';

const { saveListPreferences } = vi.hoisted(() => ({ saveListPreferences: vi.fn() }));
vi.mock('../../../lib/listPreferences', () => ({ saveListPreferences }));

import { useAuthStore, type User } from '../../../stores/auth';
import { listPreferencesStorageKey, useListPreferences } from './useListPreferences';

const ARGS = {
  listId: 'devices',
  columnIds: ['name', 'status', 'os', 'site'],
  defaultColumns: ['name', 'status', 'os'],
  lockedColumns: ['name'],
};

function setUser(id: string | undefined, preferences?: unknown) {
  useAuthStore.setState({
    user: id ? ({ id, preferences } as unknown as User) : null,
  });
}

function stored(userId: string, prefs: unknown) {
  localStorage.setItem(listPreferencesStorageKey(userId, 'devices'), JSON.stringify(prefs));
}

function entry(ids: Array<[string, boolean]>, pageSize: number = 50): ListPreferences {
  return { v: 1, columns: ids.map(([id, visible]) => ({ id, visible })), pageSize } as ListPreferences;
}

describe('useListPreferences', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    saveListPreferences.mockReset();
    saveListPreferences.mockImplementation(async (_id: string, p: ListPreferences) => p);
    setUser('u1');
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('defaults: default columns first, rest hidden, page size 50', () => {
    const { result } = renderHook(() => useListPreferences(ARGS));
    expect(result.current.visibleColumnIds).toEqual(['name', 'status', 'os']);
    expect(result.current.preferences.columns.map((c) => c.id)).toEqual(['name', 'status', 'os', 'site']);
    expect(result.current.preferences.pageSize).toBe(50);
  });

  it('reads localStorage on the very first render', () => {
    stored('u1', entry([['name', true], ['site', true], ['status', false], ['os', true]], 100));
    const seen: string[][] = [];
    renderHook(() => {
      const api = useListPreferences(ARGS);
      seen.push(api.visibleColumnIds);
      return api;
    });
    expect(seen[0]).toEqual(['name', 'site', 'os']);
  });

  it('a second user never reads the first user key', () => {
    stored('u1', entry([['name', true], ['site', true], ['status', false], ['os', false]], 100));
    setUser('u2');
    const { result } = renderHook(() => useListPreferences(ARGS));
    expect(result.current.visibleColumnIds).toEqual(['name', 'status', 'os']);
    expect(result.current.preferences.pageSize).toBe(50);
  });

  it('falls back to the server copy in the auth store', () => {
    setUser('u1', { lists: { devices: entry([['name', true], ['site', true], ['status', false], ['os', false]], 25) } });
    const { result } = renderHook(() => useListPreferences(ARGS));
    expect(result.current.visibleColumnIds).toEqual(['name', 'site']);
    expect(result.current.preferences.pageSize).toBe(25);
  });

  it('corrupt JSON gives defaults', () => {
    localStorage.setItem(listPreferencesStorageKey('u1', 'devices'), '{nope');
    const { result } = renderHook(() => useListPreferences(ARGS));
    expect(result.current.visibleColumnIds).toEqual(['name', 'status', 'os']);
  });

  it.each(['{nope', 'null', '{}', '[]', '{"columns":1}'])('a browser copy that holds no settings (%s) does not hide the account copy', (copy) => {
    localStorage.setItem(listPreferencesStorageKey('u1', 'devices'), copy);
    setUser('u1', { lists: { devices: entry([['name', true], ['site', true], ['status', false], ['os', false]], 25) } });
    const { result } = renderHook(() => useListPreferences(ARGS));
    expect(result.current.visibleColumnIds).toEqual(['name', 'site']);
    act(() => result.current.toggleColumn('os'));
    expect(JSON.parse(localStorage.getItem(listPreferencesStorageKey('u1', 'devices'))!).pageSize).toBe(25);
  });

  describe('another tab changed the same list', () => {
    const local = () => JSON.parse(localStorage.getItem(listPreferencesStorageKey('u1', 'devices'))!) as ListPreferences;
    const shown = (prefs: ListPreferences) => prefs.columns.filter((c) => c.visible).map((c) => c.id);
    const SORT = { key: 'os', dir: 'desc' } as const;
    /** This tab is open; the other one stores its own. */
    const open = (theirs: ListPreferences | string) => {
      stored('u1', entry([['name', true], ['status', true], ['os', true], ['site', false]]));
      const hook = renderHook(() => useListPreferences(ARGS));
      if (typeof theirs === 'string') localStorage.setItem(listPreferencesStorageKey('u1', 'devices'), theirs);
      else stored('u1', theirs);
      return hook.result;
    };

    it('each kind of change keeps what the other tab stored', async () => {
      const theirs = { ...entry([['name', true], ['status', false], ['os', true], ['site', false]], 25), sort: SORT } as ListPreferences;
      const result = open(theirs);
      act(() => result.current.setPageSize(100));
      expect(shown(local())).toEqual(['name', 'os']);
      expect(local()).toMatchObject({ pageSize: 100, sort: SORT });
      expect(result.current.visibleColumnIds).toEqual(['name', 'os']);
      stored('u1', theirs);
      act(() => result.current.toggleColumn('site'));
      expect(shown(local())).toEqual(['name', 'os', 'site']);
      expect(local()).toMatchObject({ pageSize: 25, sort: SORT });
      stored('u1', theirs);
      act(() => result.current.setSort(null));
      expect(local().sort).toBeUndefined();
      expect(shown(local())).toEqual(['name', 'os']);
      stored('u1', theirs);
      act(() => result.current.resetColumns());
      expect(local().pageSize).toBe(25);
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      expect(saveListPreferences.mock.calls.map(([, prefs]) => prefs)).toEqual([local()]);
    });

    it('a column hidden here is hidden, also when the other tab hid it already', () => {
      const result = open(entry([['name', true], ['status', false], ['os', true], ['site', false]], 25));
      act(() => result.current.toggleColumn('status'));
      expect(shown(local())).toEqual(['name', 'os']);
    });

    it('a column moves past the one it was moved past here', () => {
      // Seen here: name, status, os. In the other tab status is last.
      const result = open(entry([['name', true], ['os', true], ['site', true], ['status', true]], 25));
      act(() => result.current.moveColumn('os', -1)); // past status: it is there already
      expect(shown(local())).toEqual(['name', 'os', 'site', 'status']);
    });

    it.each(['{nope', ''])('a damaged or missing copy (%s) leaves what this tab shows', (copy) => {
      const result = open(copy);
      if (!copy) localStorage.removeItem(listPreferencesStorageKey('u1', 'devices'));
      act(() => result.current.toggleColumn('site'));
      act(() => result.current.setPageSize(25));
      expect(shown(local())).toEqual(['name', 'status', 'os', 'site']);
      expect(local().pageSize).toBe(25);
    });

    it('a browser that refuses to store does not take back the change before', () => {
      stored('u1', entry([['name', true], ['status', true], ['os', true], ['site', false]]));
      const { result } = renderHook(() => useListPreferences(ARGS));
      const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full'); });
      act(() => result.current.toggleColumn('site'));
      act(() => result.current.setPageSize(25));
      refuse.mockRestore();
      expect(result.current.visibleColumnIds).toEqual(['name', 'status', 'os', 'site']);
      expect(result.current.preferences.pageSize).toBe(25);
    });

    it('a refused write of one list says nothing about the copy of another', () => {
      stored('u1', entry([['name', true]]));
      const other = (pageSize: number) => localStorage.setItem(listPreferencesStorageKey('u1', 'other'), JSON.stringify(entry([['name', true], ['site', true]], pageSize)));
      other(25);
      const { result, rerender } = renderHook((args) => useListPreferences(args), { initialProps: ARGS });
      const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full'); });
      act(() => result.current.toggleColumn('site'));
      refuse.mockRestore();
      rerender({ ...ARGS, listId: 'other' });
      other(100);
      act(() => result.current.toggleColumn('os'));
      expect(result.current.preferences.pageSize).toBe(100);
    });
  });

  describe('a change that waits after its list was left', () => {
    const account = { id: 'u1', preferences: { lists: { devices: entry([['name', true], ['site', true], ['status', false], ['os', false]], 200) } } };
    const local = () => JSON.parse(localStorage.getItem(listPreferencesStorageKey('u1', 'devices')) ?? 'null') as ListPreferences | null;
    const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    /** The first read hangs past the limit; 25 rows are chosen, which asks again; the list is left. */
    const chooseAndLeave = async () => {
      const reads: Array<() => Promise<void>> = [];
      vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => {
        reads.push(() => act(async () => { resolve(new Response(JSON.stringify(account))); }));
      })));
      useAuthStore.getState().login({ id: 'u1' } as never, { accessToken: 'x', expiresInSeconds: 3600 });
      const first = renderHook(() => useListPreferences(ARGS));
      await pass(5100);
      act(() => first.result.current.setPageSize(25));
      first.unmount();
      expect(reads).toHaveLength(2);
      return reads;
    };
    beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}); });
    afterEach(() => {
      vi.unstubAllGlobals();
      useAuthStore.setState({ tokens: null, isAuthenticated: false, preferencesUnread: false });
    });

    it.each([[false], [true]])('is taken over by the list that opens again, and a newer one stays on top (StrictMode %s)', async (reactStrictMode) => {
      const reads = await chooseAndLeave();
      const { result } = renderHook(() => useListPreferences(ARGS), { reactStrictMode });
      expect(result.current.preferences.pageSize).toBe(25);
      expect(local()).toBeNull();
      await reads[0]!();
      expect(result.current.visibleColumnIds).toEqual(['name', 'site']);
      expect(local()?.pageSize).toBe(25);
      act(() => result.current.setPageSize(100));
      await pass(500);
      await reads[1]!();
      await pass(500);
      expect(result.current.preferences.pageSize).toBe(100);
      expect(local()?.pageSize).toBe(100);
      expect(saveListPreferences.mock.calls.map(([, prefs]) => prefs.pageSize)).toEqual([100]);
    });

    it('is stored once with a later one when the list is left twice', async () => {
      const reads = await chooseAndLeave();
      const second = renderHook(() => useListPreferences(ARGS));
      act(() => second.result.current.toggleColumn('os'));
      second.unmount();
      await reads[0]!();
      await reads[1]!();
      await pass(500);
      expect(saveListPreferences).toHaveBeenCalledTimes(1);
      expect(local()).toMatchObject({ pageSize: 25 });
      expect(local()?.columns.filter((c) => c.visible).map((c) => c.id)).toEqual(['name', 'site']);
    });

    it('is not taken over by another person or list', async () => {
      const reads = await chooseAndLeave();
      const other = renderHook(() => useListPreferences({ ...ARGS, listId: 'other' }));
      expect(other.result.current.preferences.pageSize).toBe(50);
      other.unmount();
      setUser('u2');
      const { result } = renderHook(() => useListPreferences(ARGS));
      expect(result.current.preferences.pageSize).toBe(50);
      await reads[1]!();
      await pass(500);
      expect(saveListPreferences).not.toHaveBeenCalled();
      expect(localStorage.getItem(listPreferencesStorageKey('u2', 'devices'))).toBeNull();
    });
  });

  it('a hook given another list reads and stores that list, and sends what waited for the first', async () => {
    setUser('u1', { lists: { devices: entry([['name', true]], 25), other: entry([['name', true]], 200) } });
    const { result, rerender } = renderHook((args) => useListPreferences(args), { initialProps: ARGS });
    act(() => result.current.setPageSize(10));
    rerender({ ...ARGS, listId: 'other' });
    expect(result.current.preferences.pageSize).toBe(200);
    act(() => result.current.toggleColumn('site'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(saveListPreferences.mock.calls.map(([id, prefs]) => [id, prefs.pageSize])).toEqual([['devices', 10], ['other', 200]]);
  });

  it('normalizes stored data', () => {
    stored('u1', entry([['ghost', true], ['status', true], ['status', false], ['name', false]], 500));
    const { result } = renderHook(() => useListPreferences(ARGS));
    const ids = result.current.preferences.columns.map((c) => c.id);
    // An unknown column keeps its stored choice (it may be registered later) but is never shown.
    expect(ids).toContain('ghost');
    expect(result.current.visibleColumnIds).not.toContain('ghost');
    expect(ids.filter((i) => i === 'status')).toHaveLength(1);
    // new registry columns are appended: os visible (default), site hidden
    expect(result.current.preferences.columns.find((c) => c.id === 'os')?.visible).toBe(true);
    expect(result.current.preferences.columns.find((c) => c.id === 'site')?.visible).toBe(false);
    // locked forced visible
    expect(result.current.visibleColumnIds).toContain('name');
    expect(result.current.preferences.pageSize).toBe(200);
  });

  describe('columns registered after the first render (custom fields, #14049)', () => {
    const LATE = { ...ARGS, columnIds: [...ARGS.columnIds, 'custom.tier'] };
    const local = () => JSON.parse(localStorage.getItem(listPreferencesStorageKey('u1', 'devices'))!) as ListPreferences;

    it('one toggle shows a column that arrived after the first render, and saves it visible', () => {
      const { result, rerender } = renderHook((args) => useListPreferences(args), { initialProps: ARGS });
      rerender(LATE);
      act(() => result.current.toggleColumn('custom.tier'));
      expect(result.current.visibleColumnIds).toContain('custom.tier');
      expect(local().columns).toContainEqual({ id: 'custom.tier', visible: true });
    });

    it('a stored choice for a column that arrives later is applied when it arrives', () => {
      stored('u1', entry([['name', true], ['custom.tier', true], ['status', true]]));
      const { result, rerender } = renderHook((args) => useListPreferences(args), { initialProps: ARGS });
      expect(result.current.visibleColumnIds).not.toContain('custom.tier');
      rerender(LATE);
      expect(result.current.visibleColumnIds).toEqual(['name', 'custom.tier', 'status', 'os']);
    });

    it('drops unknown entries from the end, never a known column, to stay within the 120 the server stores', () => {
      const unknown: Array<[string, boolean]> = Array.from({ length: 125 }, (_, i) => [`custom.gone_${i}`, true]);
      stored('u1', entry([['name', true], ['status', true], ...unknown]));
      const { result } = renderHook(() => useListPreferences(ARGS));
      act(() => result.current.toggleColumn('site'));
      const saved = local().columns;
      expect(saved).toHaveLength(120);
      for (const id of ARGS.columnIds) expect(saved.map((c) => c.id)).toContain(id);
      // The earliest unknown entries are the ones kept.
      expect(saved.map((c) => c.id)).toContain('custom.gone_0');
      expect(saved.map((c) => c.id)).not.toContain('custom.gone_124');
    });

    it('a stored choice for a column not known at a write survives that write', () => {
      stored('u1', entry([['name', true], ['custom.tier', true], ['status', true]]));
      const { result } = renderHook(() => useListPreferences(ARGS));
      act(() => result.current.toggleColumn('site'));
      expect(local().columns).toContainEqual({ id: 'custom.tier', visible: true });
      expect(result.current.visibleColumnIds).not.toContain('custom.tier');
    });
  });

  it('an unusable page size reads as the default', () => {
    stored('u1', entry([['name', true]], 7));
    const { result } = renderHook(() => useListPreferences(ARGS));
    expect(result.current.preferences.pageSize).toBe(50);
  });

  it('locked columns cannot be hidden', () => {
    const { result } = renderHook(() => useListPreferences(ARGS));
    act(() => result.current.toggleColumn('name'));
    expect(result.current.visibleColumnIds).toContain('name');
    expect(saveListPreferences).not.toHaveBeenCalled();
  });

  it('writes localStorage at once and sends one PATCH for a burst', async () => {
    const { result } = renderHook(() => useListPreferences(ARGS));
    act(() => result.current.toggleColumn('site'));
    const raw = localStorage.getItem(listPreferencesStorageKey('u1', 'devices'));
    expect(JSON.parse(raw!).columns.find((c: { id: string }) => c.id === 'site').visible).toBe(true);
    act(() => result.current.setPageSize(100));
    act(() => result.current.setSort({ key: 'name', dir: 'desc' }));
    expect(saveListPreferences).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(saveListPreferences).toHaveBeenCalledTimes(1);
    const [id, body] = saveListPreferences.mock.calls[0]!;
    expect(id).toBe('devices');
    expect(body.pageSize).toBe(100);
    expect(body.sort).toEqual({ key: 'name', dir: 'desc' });
    expect(body.columns.find((c: { id: string }) => c.id === 'site').visible).toBe(true);
  });

  it('merges the saved entry into the auth store', async () => {
    const { result } = renderHook(() => useListPreferences(ARGS));
    act(() => result.current.setPageSize(25));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    const lists = (useAuthStore.getState().user?.preferences as { lists?: Record<string, ListPreferences> }).lists;
    expect(lists?.devices?.pageSize).toBe(25);
  });

  it('setSort(null) removes sort', () => {
    const { result } = renderHook(() => useListPreferences(ARGS));
    act(() => result.current.setSort({ key: 'name', dir: 'asc' }));
    expect(result.current.preferences.sort).toEqual({ key: 'name', dir: 'asc' });
    act(() => result.current.setSort(null));
    expect(result.current.preferences.sort).toBeUndefined();
  });

  it('a failed write keeps the local copy and toasts once across two failures', async () => {
    saveListPreferences.mockRejectedValue(new Error('down'));
    const { result } = renderHook(() => useListPreferences(ARGS));
    act(() => result.current.setPageSize(100));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    act(() => result.current.setPageSize(25));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500);
    });
    expect(saveListPreferences).toHaveBeenCalledTimes(2);
    expect(saveListPreferences.mock.calls[0]![2]).toBeUndefined();
    expect(saveListPreferences.mock.calls[1]![2]).toEqual({ quiet: true });
    expect(JSON.parse(localStorage.getItem(listPreferencesStorageKey('u1', 'devices'))!).pageSize).toBe(25);
  });

  it('a successful write ends the quiet run, so the next failure toasts again', async () => {
    saveListPreferences.mockRejectedValueOnce(new Error('down')).mockImplementationOnce((_id: string, prefs: unknown) => Promise.resolve(prefs)).mockRejectedValueOnce(new Error('down'));
    const { result } = renderHook(() => useListPreferences(ARGS));
    for (const size of [100, 25, 10] as const) {
      act(() => result.current.setPageSize(size));
      await act(async () => {
        await vi.advanceTimersByTimeAsync(500);
      });
    }
    expect(saveListPreferences.mock.calls.map((call) => call[2])).toEqual([undefined, { quiet: true }, undefined]);
  });

  it('moveColumn swaps among visible columns and no-ops at the ends', () => {
    const { result } = renderHook(() => useListPreferences(ARGS));
    act(() => result.current.toggleColumn('site')); // visible: name status os site
    act(() => result.current.moveColumn('site', -1));
    expect(result.current.visibleColumnIds).toEqual(['name', 'status', 'site', 'os']);
    act(() => result.current.moveColumn('name', -1));
    act(() => result.current.moveColumn('os', 1));
    expect(result.current.visibleColumnIds).toEqual(['name', 'status', 'site', 'os']);
  });

  it('moveColumn skips hidden columns', () => {
    const { result } = renderHook(() => useListPreferences(ARGS));
    // order: name status os site(hidden); hide status then move os up past it
    act(() => result.current.toggleColumn('status'));
    act(() => result.current.moveColumn('os', -1));
    expect(result.current.visibleColumnIds).toEqual(['os', 'name']);
  });

  it('moveColumn skips visible columns the table does not draw', () => {
    const { result } = renderHook(() => useListPreferences(ARGS));
    // order: name status os; status is visible but not drawn in this scope
    act(() => result.current.moveColumn('os', -1, new Set(['name', 'os'])));
    expect(result.current.visibleColumnIds).toEqual(['os', 'status', 'name']);
  });

  it('resetColumns restores default columns and drops the saved sort, keeping the page size', () => {
    const { result } = renderHook(() => useListPreferences(ARGS));
    act(() => result.current.toggleColumn('site'));
    act(() => result.current.setPageSize(100));
    act(() => result.current.setSort({ key: 'os', dir: 'asc' }));
    act(() => result.current.resetColumns());
    expect(result.current.visibleColumnIds).toEqual(['name', 'status', 'os']);
    expect(result.current.preferences.pageSize).toBe(100);
    expect(result.current.preferences.sort).toBeUndefined();
  });

  it('without a user it stays in memory only', async () => {
    setUser(undefined);
    const { result } = renderHook(() => useListPreferences(ARGS));
    act(() => result.current.setPageSize(100));
    expect(result.current.preferences.pageSize).toBe(100);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    expect(saveListPreferences).not.toHaveBeenCalled();
    expect(Object.keys(localStorage).filter((k) => k.startsWith('breeze.list.'))).toEqual([]);
  });

  it('flushes a pending write on unmount', () => {
    const { result, unmount } = renderHook(() => useListPreferences(ARGS));
    act(() => result.current.setPageSize(100));
    unmount();
    expect(saveListPreferences).toHaveBeenCalledTimes(1);
  });
});
