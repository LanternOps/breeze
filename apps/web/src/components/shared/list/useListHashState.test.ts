import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import type { FilterConditionGroup } from '@breeze/shared';
import {
  EMPTY_LIST_HASH_STATE,
  decodeListFilter,
  encodeListFilter,
  parseListHash,
  useListHashState,
  writeListHash,
  type ListHashState,
} from './useListHashState';

const GROUP = {
  operator: 'AND',
  conditions: [{ field: 'hostname', operator: 'contains', value: 'srv é' }],
} as unknown as FilterConditionGroup;

const FULL: ListHashState = {
  filter: GROUP,
  groupIds: ['g1', 'g2'],
  search: 'a, b&c=d e',
  sort: { key: 'custom.site.code', dir: 'desc' },
  page: 3,
  pageSize: 50,
  cls: 'servers',
};

beforeEach(() => {
  window.history.replaceState(null, '', '/');
});
afterEach(() => vi.restoreAllMocks());

describe('filter codec', () => {
  it('round trips and is empty for null / no conditions', () => {
    expect(decodeListFilter(encodeListFilter(GROUP))).toEqual(GROUP);
    expect(encodeListFilter(null)).toBe('');
    expect(encodeListFilter({ operator: 'AND', conditions: [] } as unknown as FilterConditionGroup)).toBe('');
    expect(encodeListFilter(GROUP)).toMatch(/^[A-Za-z0-9_-]+$/);
  });
  it('returns null on garbage and never throws', () => {
    for (const raw of ['', '!!!', 'AAAA', btoa('{"a":1}'), btoa('[1]'), btoa('not json')]) {
      expect(decodeListFilter(raw)).toBeNull();
    }
  });
  it('rejects a group whose conditions do not match the shared filter schema', () => {
    const bad = encodeListFilter({ operator: 'AND', conditions: [{ nope: true }] } as unknown as FilterConditionGroup);
    expect(decodeListFilter(bad)).toBeNull();
  });
});

describe('device conditions on another object\'s list', () => {
  const custom = (field: string) => ({ field, operator: 'equals', value: '4' });
  const link = (filter: unknown) => `#filters=${encodeListFilter(filter as FilterConditionGroup)}`;

  it('reads device.custom.<key>', () => {
    const filter = {
      operator: 'AND',
      conditions: [
        custom('status'),
        { operator: 'OR', conditions: [custom('device.custom.rack_no'), custom('custom.rack_no'), custom('device.osType')] },
      ],
    };
    expect(parseListHash(link(filter))).toMatchObject({ filter });
    expect(parseListHash(link(filter)).unreadableFilter).toBeUndefined();
  });

  it('writes it: an edit with such a condition is not taken for a row still being built', () => {
    const { result } = renderHook(() => useListHashState());
    const filter = { operator: 'AND', conditions: [custom('device.custom.rack_no')] } as unknown as FilterConditionGroup;
    act(() => result.current.update({ filter }));
    expect(parseListHash(window.location.hash).filter).toEqual(filter);
  });

  it.each(['device.custom.', 'device.custom.Rack', 'device.custom.9a', 'device.custom.a b', 'device.rack_no', 'device.device.custom.rack_no'])(
    'still refuses a malformed key: %s',
    (field) => {
      const hash = link({ operator: 'AND', conditions: [custom('status'), custom(field)] });
      expect(parseListHash(hash).filter).toBeNull();
      expect(parseListHash(hash).unreadableFilter).toBe(hash.slice('#filters='.length));
    },
  );
});

describe('parse / write', () => {
  it('round trips every key', () => {
    expect(parseListHash(writeListHash('', FULL))).toEqual(FULL);
  });
  it('writes nothing for the empty state', () => {
    expect(writeListHash('', EMPTY_LIST_HASH_STATE)).toBe('');
    expect(parseListHash('')).toEqual(EMPTY_LIST_HASH_STATE);
  });
  it('honours hashPrefix and ignores unprefixed keys', () => {
    const h = writeListHash('', FULL, { hashPrefix: 'devices' });
    expect(h).toContain('devices.q=');
    expect(h).toContain('devices.filters=');
    expect(h).not.toMatch(/[#&]q=/);
    expect(parseListHash(h, { hashPrefix: 'devices' })).toEqual(FULL);
    expect(parseListHash('#q=x&page=4', { hashPrefix: 'devices' })).toEqual(EMPTY_LIST_HASH_STATE);
  });
  it('preserves keys it does not own and the tab segment', () => {
    const opts = { knownTabs: ['software'] };
    const h = writeListHash('#software&orgId=o1&apps.q=zz', { ...EMPTY_LIST_HASH_STATE, search: 'x' }, { ...opts, hashPrefix: 'devices' });
    expect(h.startsWith('#software&')).toBe(true);
    expect(h).toContain('orgId=o1');
    expect(h).toContain('apps.q=zz');
    expect(h).toContain('devices.q=x');
    expect(writeListHash(h, EMPTY_LIST_HASH_STATE, { ...opts, hashPrefix: 'devices' })).toBe('#software&orgId=o1&apps.q=zz');
  });
  it('reads size=500 as 200', () => {
    expect(parseListHash('#size=500').pageSize).toBe(200);
    expect(parseListHash('#size=25').pageSize).toBe(25);
  });
  it('falls back on garbage', () => {
    expect(parseListHash('#page=abc').page).toBe(1);
    expect(parseListHash('#page=0').page).toBe(1);
    expect(parseListHash('#size=7').pageSize).toBeNull();
    expect(parseListHash('#sort=name.sideways').sort).toBeNull();
    expect(parseListHash('#sort=nodir').sort).toBeNull();
    expect(parseListHash('#filters=!!!').filter).toBeNull();
    expect(parseListHash('#sort=custom.site.code.asc').sort).toEqual({ key: 'custom.site.code', dir: 'asc' });
  });
  it('round trips a hostile search string', () => {
    const search = ',&= a,b ,,%20#';
    expect(parseListHash(writeListHash('', { ...EMPTY_LIST_HASH_STATE, search })).search).toBe(search);
  });
});

describe('useListHashState', () => {
  it('adopts the hash on mount and on hashchange', () => {
    window.history.replaceState(null, '', '/#q=hello&page=2');
    const { result } = renderHook(() => useListHashState());
    expect(result.current.state.search).toBe('hello');
    expect(result.current.state.page).toBe(2);
    act(() => {
      window.history.replaceState(null, '', '/#q=other');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(result.current.state.search).toBe('other');
    expect(result.current.state.page).toBe(1);
  });

  it('writes with replaceState, never pushState, and keeps history.state', () => {
    window.history.replaceState({ index: 4 }, '', '/path?x=1');
    const push = vi.spyOn(window.history, 'pushState');
    const replace = vi.spyOn(window.history, 'replaceState');
    const { result } = renderHook(() => useListHashState());
    act(() => result.current.update({ search: 'abc' }));
    expect(push).not.toHaveBeenCalled();
    expect(replace).toHaveBeenCalledTimes(1);
    expect(window.location.pathname + window.location.search).toBe('/path?x=1');
    expect(window.location.hash).toBe('#q=abc');
    expect(window.history.state).toEqual({ index: 4 });
    expect(result.current.state.search).toBe('abc');
  });

  it('resets page on filter/search/cls/groupIds changes but not sort/pageSize', () => {
    window.history.replaceState(null, '', '/#page=4');
    const { result } = renderHook(() => useListHashState());
    act(() => result.current.update({ sort: { key: 'name', dir: 'asc' } }));
    expect(result.current.state.page).toBe(4);
    act(() => result.current.update({ pageSize: 25 }));
    expect(result.current.state.page).toBe(4);
    const patches: Partial<ListHashState>[] = [
      { search: 'a' },
      { cls: 'c' },
      { groupIds: ['g'] },
      { filter: GROUP },
    ];
    for (const p of patches) {
      act(() => result.current.update({ page: 5 }));
      expect(result.current.state.page).toBe(5);
      act(() => result.current.update({ ...p, page: 7 }));
      expect(result.current.state.page).toBe(1);
    }
  });

  it('does not rewrite the URL when nothing changes', () => {
    window.history.replaceState(null, '', '/#q=a');
    const { result } = renderHook(() => useListHashState());
    const replace = vi.spyOn(window.history, 'replaceState');
    act(() => result.current.update({ search: 'a' }));
    expect(replace).not.toHaveBeenCalled();
  });
});

describe('a filter that cannot be read', () => {
  const BAD = encodeListFilter({ operator: 'AND', conditions: [{ nope: true }] } as unknown as FilterConditionGroup);

  it('reports unreadable for a filter that fails the schema', () => {
    for (const raw of [BAD, '%%%', 'not-base64!', btoa('[1]').replace(/=/g, '')]) {
      const state = parseListHash(`#filters=${raw}&q=web`);
      expect(state.filter).toBeNull();
      expect(state.unreadableFilter).toBeTruthy();
      expect(state.search).toBe('web');
    }
  });

  it('keeps the raw filter when search, sort or page changes', () => {
    window.history.replaceState(null, '', `/devices#filters=${BAD}&tab=x`);
    const { result } = renderHook(() => useListHashState());
    expect(result.current.state.unreadableFilter).toBe(BAD);
    const patches: Partial<ListHashState>[] = [
      { search: 'web' },
      { sort: { key: 'name', dir: 'asc' } },
      { page: 2 },
      { pageSize: 25 },
      { groupIds: ['g1'] },
      { cls: 'servers' },
    ];
    for (const patch of patches) {
      act(() => result.current.update(patch));
      expect(parseListHash(window.location.hash).unreadableFilter).toBe(BAD);
      expect(result.current.state.unreadableFilter).toBe(BAD);
    }
    expect(window.location.hash).toContain('tab=x');
  });

  it('a row still being built is left out of the link, so the next change does not hold the list', () => {
    window.history.replaceState(null, '', '/devices');
    const { result } = renderHook(() => useListHashState());
    const half = { field: 'software.version', operator: 'equals', value: { name: '', version: '' } };
    const nested = { operator: 'OR', conditions: [half] };
    act(() => result.current.update({ filter: { operator: 'AND', conditions: [...GROUP.conditions, half, nested] } as unknown as FilterConditionGroup }));
    act(() => result.current.update({ search: 'web' }));
    expect(result.current.state).toMatchObject({ filter: GROUP, search: 'web' });
    expect(result.current.state).not.toHaveProperty('unreadableFilter');
  });

  it('a stored filter with a malformed part is written whole, so its link holds', () => {
    for (const part of [{ field: 'os', operator: 'nope', value: 1 }, null, 'text', { operator: 'AND', conditions: [null] }]) {
      const stored = { operator: 'AND', conditions: [...GROUP.conditions, part] } as unknown as FilterConditionGroup;
      const hash = writeListHash('', { ...EMPTY_LIST_HASH_STATE, filter: stored });
      expect(parseListHash(hash)).toMatchObject({ filter: null, unreadableFilter: expect.any(String) });
      // Nor does the list's own change take only the readable part of it.
      window.history.replaceState(null, '', '/devices');
      const { result, unmount } = renderHook(() => useListHashState());
      act(() => result.current.update({ filter: stored }));
      act(() => result.current.update({ search: 'web' }));
      expect(result.current.state.filter).toBeNull();
      expect(result.current.state.unreadableFilter).toBeTruthy();
      unmount();
    }
  });

  it('a stored filter the list is set to holds when any value of it cannot be read', () => {
    const half = { field: 'lastSeenAt', operator: 'between', value: { from: null, to: '2026-01-01' } };
    const rule = { operator: 'AND', conditions: [...GROUP.conditions, half] } as unknown as FilterConditionGroup;
    window.history.replaceState(null, '', '/devices');
    const { result } = renderHook(() => useListHashState());
    act(() => result.current.setFilter(rule, { stored: true }));
    expect(result.current.state).toMatchObject({ filter: null, unreadableFilter: expect.any(String) });
    // The same row while the user builds it stays out of the link, and nothing holds.
    act(() => result.current.setFilter(rule));
    expect(result.current.state.unreadableFilter).toBeUndefined();
    expect(parseListHash(window.location.hash).filter).toEqual(GROUP);
    act(() => result.current.setFilter(GROUP, { stored: true }));
    expect(result.current.state.filter).toEqual(GROUP);
  });

  it('drops it on clear', () => {
    window.history.replaceState(null, '', `/devices#filters=${BAD}&q=web&page=3`);
    const { result } = renderHook(() => useListHashState());
    act(() => result.current.update({ filter: null }));
    expect(window.location.hash).toBe('#q=web');
    expect(result.current.state).toEqual({ ...EMPTY_LIST_HASH_STATE, search: 'web' });
  });

  it('an edit replaces it', () => {
    window.history.replaceState(null, '', `/devices#filters=${BAD}`);
    const { result } = renderHook(() => useListHashState());
    act(() => result.current.update({ filter: GROUP }));
    expect(result.current.state.unreadableFilter).toBeUndefined();
    expect(parseListHash(window.location.hash)).toEqual({ ...EMPTY_LIST_HASH_STATE, filter: GROUP });
  });

  it('an absent filter is not unreadable', () => {
    for (const hash of ['', '#q=web', '#filters=', '#filters=&q=web', `#other.filters=${BAD}`]) {
      expect(parseListHash(hash)).not.toHaveProperty('unreadableFilter');
    }
  });
});

// Back draws the other page's address first: this list is still on screen for a moment.
describe('on another page\'s address', () => {
  const legacyKeys = { status: ([value]: string[]) => ({ field: 'status', operator: 'equals' as const, value: value! }) };
  const goTo = (url: string) =>
    act(() => {
      window.history.replaceState(null, '', url);
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });

  it('rewrites an old key on its own page only', () => {
    window.history.replaceState(null, '', '/scripts#status=active');
    renderHook(() => useListHashState({ legacyKeys }));
    expect(window.location.hash).toMatch(/^#filters=/);

    goTo('/tickets#status=open');
    expect(window.location.pathname + window.location.hash).toBe('/tickets#status=open');

    goTo('/scripts#status=paused');
    expect(window.location.hash).toMatch(/^#filters=/);
  });

  it('writes nothing there', () => {
    window.history.replaceState(null, '', '/scripts');
    const { result } = renderHook(() => useListHashState({ legacyKeys }));
    goTo('/tickets#status=open');
    act(() => result.current.update({ search: 'late' }));
    expect(window.location.pathname + window.location.hash).toBe('/tickets#status=open');
  });
});
