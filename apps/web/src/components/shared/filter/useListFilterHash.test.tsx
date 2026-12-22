import { act, renderHook } from '@testing-library/react';
import { useEffect } from 'react';
import { beforeEach, describe, expect, it } from 'vitest';
import type { FilterConditionGroup } from '@breeze/shared';
import { encodeListFilter, parseListHash } from '../list/useListHashState';
import { useListFilterHash } from './useListFilterHash';

const OPEN = { operator: 'AND', conditions: [{ field: 'status', operator: 'equals', value: 'open' }] } as FilterConditionGroup;
const go = (hash: string) => window.history.replaceState(null, '', `/things${hash}`);

beforeEach(() => go(''));

describe('useListFilterHash', () => {
  it('round-trips filter and search with a prefix', () => {
    const opts = { hashPrefix: 'left' };
    const first = renderHook(() => useListFilterHash(opts));
    act(() => first.result.current.setFilter(OPEN));
    act(() => first.result.current.setSearch('a, b&c'));
    expect(parseListHash(window.location.hash, opts)).toMatchObject({ filter: OPEN, search: 'a, b&c' });
    expect(parseListHash(window.location.hash).filter).toBeNull();
    const again = renderHook(() => useListFilterHash(opts));
    expect(again.result.current).toMatchObject({ filter: OPEN, search: 'a, b&c', unreadable: false, ready: true });
  });

  it('an edit the link cannot hold never makes the page unreadable', () => {
    const { result } = renderHook(() => useListFilterHash());
    const half = { field: 'software.version', operator: 'equals', value: { name: 'x', version: '' } };
    act(() => result.current.setFilter({ operator: 'AND', conditions: [...OPEN.conditions, half] } as unknown as FilterConditionGroup));
    expect(result.current).toMatchObject({ filter: OPEN, unreadable: false });
  });

  it('keeps every key and segment it does not own', () => {
    // `sort=newest` and `size=7` are not the shared list's grammar: they are the page's own.
    go('#1234&sort=newest&size=7&group=g1&class=x&flag&page=3');
    const { result } = renderHook(() => useListFilterHash());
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
      const state = useListFilterHash({ legacyKeys });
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

  it('an unreadable link stays until the filter is set or cleared', () => {
    go('#filters=broken');
    const { result } = renderHook(() => useListFilterHash());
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
});
