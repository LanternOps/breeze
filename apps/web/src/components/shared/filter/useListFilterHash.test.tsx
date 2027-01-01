import { act, renderHook } from '@testing-library/react';
import { useEffect } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FilterConditionGroup } from '@breeze/shared';
import { encodeListFilter, parseListHash } from '../list/useListHashState';
import type { FilterSupport } from './types';
import { useListFilterHash } from './useListFilterHash';

const OPEN = { operator: 'AND', conditions: [{ field: 'status', operator: 'equals', value: 'open' }] } as FilterConditionGroup;
const supports = (): FilterSupport => ({ ok: true });
const go = (hash: string) => window.history.replaceState(null, '', `/things${hash}`);

beforeEach(() => go(''));

describe('useListFilterHash', () => {
  it('round-trips filter and search with a prefix', () => {
    const opts = { hashPrefix: 'left', supports };
    const first = renderHook(() => useListFilterHash(opts));
    act(() => first.result.current.setFilter(OPEN));
    act(() => first.result.current.setSearch('a, b&c'));
    expect(parseListHash(window.location.hash, opts)).toMatchObject({ filter: OPEN, search: 'a, b&c' });
    expect(parseListHash(window.location.hash).filter).toBeNull();
    const again = renderHook(() => useListFilterHash(opts));
    expect(again.result.current).toMatchObject({ filter: OPEN, search: 'a, b&c', unreadable: false, ready: true });
  });

  it('an edit the link cannot hold never makes the page unreadable', () => {
    const { result } = renderHook(() => useListFilterHash({ supports }));
    const half = { field: 'software.version', operator: 'equals', value: { name: 'x', version: '' } };
    act(() => result.current.setFilter({ operator: 'AND', conditions: [...OPEN.conditions, half] } as unknown as FilterConditionGroup));
    expect(result.current).toMatchObject({ filter: OPEN, unreadable: false });
  });

  it('a malformed part of a stored rule is not dropped: the filter is held', () => {
    const { result } = renderHook(() => useListFilterHash({ supports }));
    act(() => result.current.setFilter({ operator: 'AND', conditions: [...OPEN.conditions, null] } as unknown as FilterConditionGroup));
    expect(result.current).toMatchObject({ filter: null, unreadable: true, held: true });
    const half = { field: 'software.version', operator: 'equals', value: { name: 'x', version: '' } };
    act(() => result.current.setFilter({ operator: 'AND', conditions: [...OPEN.conditions, half] } as unknown as FilterConditionGroup, { stored: true }));
    expect(result.current).toMatchObject({ filter: null, held: true });
  });

  it('leaves the address of another page alone while Back loads it and this list is still on screen', () => {
    const legacyKeys = { status: (v: string[]) => ({ field: 'status', operator: 'equals' as const, value: v[0]! }) };
    const { result } = renderHook(() => useListFilterHash({ legacyKeys, supports }));
    act(() => {
      window.history.replaceState(null, '', '/others#software&status=open');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(window.location.pathname + window.location.hash).toBe('/others#software&status=open');
    act(() => {
      go('#status=open');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(result.current.filter).toEqual(OPEN);
    expect(window.location.hash).toMatch(/^#filters=/);
  });

  it('keeps every key and segment it does not own', () => {
    // `sort=newest` and `size=7` are not the shared list's grammar: they are the page's own.
    go('#1234&sort=newest&size=7&group=g1&class=x&flag&page=3');
    const { result } = renderHook(() => useListFilterHash({ supports }));
    act(() => result.current.setSearch('web'));
    expect(window.location.hash).toBe('#1234&sort=newest&size=7&group=g1&class=x&flag&q=web');
    act(() => result.current.setFilter(OPEN));
    act(() => result.current.clearFilters());
    expect(window.location.hash).toBe('#1234&sort=newest&size=7&group=g1&class=x&flag');
  });

  it('turns old keys into conditions before the first read and rewrites in place', () => {
    go('#status=open&site=s1');
    const entries = window.history.length;
    const reads: Array<FilterConditionGroup | null> = [];
    const legacyKeys = { status: (v: string[]) => ({ field: 'status', operator: 'equals' as const, value: v[0]! }) };
    renderHook(() => {
      const state = useListFilterHash({ legacyKeys, supports });
      useEffect(() => {
        if (state.ready) reads.push(state.filter);
      }, [state.ready, state.filter]);
    });
    expect(reads).toEqual([OPEN]);
    expect(window.location.hash).toBe(`#site=s1&filters=${encodeListFilter(OPEN)}`);
    expect(window.history.length).toBe(entries);
    // Back to an old link.
    act(() => {
      go('#status=closed');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(reads[1]).toMatchObject({ conditions: [{ value: 'closed' }] });
    expect(window.location.hash).not.toContain('status=');
  });

  it('hands on the value that cannot be read, so Advanced can name what is damaged', () => {
    const raw = encodeListFilter({ operator: 'AND', conditions: [...OPEN.conditions, { field: 'a b', operator: 'equals', value: 'x' }] } as FilterConditionGroup);
    go(`#filters=${raw}`);
    const { result } = renderHook(() => useListFilterHash({ supports }));
    expect(result.current.unreadableFilter).toBe(raw);
    act(() => result.current.clearFilters());
    expect(result.current.unreadableFilter).toBeUndefined();
  });

  it('an unreadable link stays until the filter is set or cleared', () => {
    go('#filters=broken');
    const { result } = renderHook(() => useListFilterHash({ supports }));
    expect(result.current).toMatchObject({ filter: null, unreadable: true });
    act(() => result.current.setSearch('web'));
    expect(result.current.unreadable).toBe(true);
    expect(window.location.hash).toBe('#filters=broken&q=web');
    act(() => result.current.setFilter(OPEN));
    expect(result.current).toMatchObject({ filter: OPEN, unreadable: false });
    act(() => {
      go('#filters=broken');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    act(() => result.current.clearFilters());
    expect(result.current.unreadable).toBe(false);
    expect(window.location.hash).toBe('');
  });

  it('is held while the filter cannot be read or sent, and not otherwise', () => {
    go('#filters=broken');
    const refuse = (g: FilterConditionGroup): FilterSupport =>
      g.conditions.length > 1 ? { ok: false, unsupported: [{ path: [1], reason: 'One only' }] } : { ok: true };
    const { result } = renderHook(() => useListFilterHash({ supports: refuse }));
    expect(result.current).toMatchObject({ unreadable: true, held: true });
    act(() => result.current.setFilter({ operator: 'AND', conditions: [...OPEN.conditions, ...OPEN.conditions] }));
    expect(result.current).toMatchObject({ unreadable: false, held: true });
    act(() => result.current.setFilter(OPEN));
    expect(result.current.held).toBe(false);
    act(() => result.current.clearFilters());
    expect(result.current.held).toBe(false);
  });

  it('keeps the filter object while its content is the same', () => {
    go(`#filters=${encodeListFilter(OPEN)}`);
    const { result } = renderHook(() => useListFilterHash({ supports }));
    const first = result.current.filter;
    expect(first).toEqual(OPEN);
    act(() => result.current.setSearch('web'));
    act(() => void window.dispatchEvent(new HashChangeEvent('hashchange')));
    act(() => result.current.setFilter(structuredClone(OPEN)));
    expect(result.current.filter).toBe(first);
  });

  it('puts an old search key into the search', () => {
    go('#find=ab%20c');
    const legacyKeys = { find: (v: string[]) => ({ search: v.join(',') }) };
    const { result } = renderHook(() => useListFilterHash({ legacyKeys, supports }));
    expect(result.current).toMatchObject({ search: 'ab c', filter: null, held: false });
    expect(window.location.hash).toBe('#q=ab%20c');
  });

  it('replaces filter and search in one write, drops the page and keeps the rest', () => {
    go('#assets/site/s1&left.sort=name.asc&left.page=3&left.q=old&page=2');
    const { result } = renderHook(() => useListFilterHash({ hashPrefix: 'left', supports }));
    const { replace } = result.current;
    const writes = vi.spyOn(window.history, 'replaceState');
    act(() => replace({ filter: OPEN, search: 'web' }));
    expect(writes).toHaveBeenCalledTimes(1);
    expect(result.current).toMatchObject({ filter: OPEN, search: 'web' });
    expect(result.current.replace).toBe(replace);
    expect(window.location.hash).toBe(`#assets/site/s1&left.sort=name.asc&page=2&left.filters=${encodeListFilter(OPEN)}&left.q=web`);
    act(() => replace({ filter: null, search: '' }));
    expect(writes).toHaveBeenCalledTimes(2);
    expect(result.current).toMatchObject({ filter: null, search: '' });
    expect(window.location.hash).toBe('#assets/site/s1&left.sort=name.asc&page=2');
    writes.mockRestore();
  });

  it('replacing lets an unreadable link go', () => {
    go('#filters=broken&q=x');
    const { result } = renderHook(() => useListFilterHash({ supports }));
    act(() => result.current.replace({ filter: null, search: '' }));
    expect(result.current).toMatchObject({ unreadable: false, held: false, filter: null, search: '' });
    expect(window.location.hash).toBe('');
  });
});
