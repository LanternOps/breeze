import { describe, expect, it, vi } from 'vitest';
import { encodeListFilter } from '../../shared/list/useListHashState';
import { hashForClassicList, hashForNewList, isClassicListHash } from './classicList';

const ONLINE = encodeListFilter({ operator: 'AND', conditions: [{ field: 'status', operator: 'equals', value: 'online' }] });

// `#list=classic` keeps the old Devices list reachable for one release (#13852 W3a4; W3b removes it).
describe('classic list hash', () => {
  it('reads list=classic anywhere in the hash, after a dialog token too', () => {
    expect(isClassicListHash('#list=classic')).toBe(true);
    expect(isClassicListHash('#filtersV2=abc&list=classic')).toBe(true);
    expect(isClassicListHash('add-device&list=classic')).toBe(true);
    expect(isClassicListHash('')).toBe(false);
    expect(isClassicListHash('#list=new')).toBe(false);
    expect(isClassicListHash('#list')).toBe(false);
    expect(isClassicListHash('#classic')).toBe(false);
  });

  it('the classic hash carries the old keys of the new list\'s filter and class, and list=classic', () => {
    const next = new URLSearchParams(hashForClassicList(`#filters=${ONLINE}&class=network&sort=hostname.asc`).slice(1));
    expect(next.get('list')).toBe('classic');
    expect(next.get('filtersV2')).toBe(ONLINE);
    expect(next.get('deviceClass')).toBe('network');
    expect(next.get('sort')).toBe('hostname.asc');
  });

  it('the new-list hash drops list=classic and the new keys, so the new list adopts the old list\'s state', () => {
    const next = hashForNewList('#list=classic&filters=old&class=agent&group=g1&q=ab&page=3&size=50&filtersV2=abc&deviceClass=network&sort=hostname.desc&orgId=o1');
    const params = new URLSearchParams(next.slice(1));
    for (const key of ['list', 'filters', 'class', 'group', 'q', 'page', 'size']) expect(params.has(key)).toBe(false);
    expect(params.get('filtersV2')).toBe('abc');
    expect(params.get('deviceClass')).toBe('network');
    expect(params.get('sort')).toBe('hostname.desc');
    expect(params.get('orgId')).toBe('o1');
  });

  it('an empty result is an empty hash', () => {
    expect(hashForNewList('#list=classic')).toBe('');
  });
});

describe('useClassicDeviceList', () => {
  it('is null on the first server render, then reads the hash', async () => {
    const { renderToString } = await import('react-dom/server');
    const { createElement } = await import('react');
    const { useClassicDeviceList } = await import('./classicList');
    function Probe() {
      const { classic } = useClassicDeviceList();
      return createElement('span', null, String(classic));
    }
    expect(renderToString(createElement(Probe))).toContain('null');
  });

  it('switches to classic on an in-place URL rewrite that adds list=classic, and stops listening on unmount', async () => {
    const { renderHook, act } = await import('@testing-library/react');
    const { replaceUrl } = await import('../../../lib/replaceUrl');
    const { useClassicDeviceList } = await import('./classicList');
    window.history.replaceState(null, '', '/devices');
    const { result, unmount } = renderHook(() => useClassicDeviceList());
    expect(result.current.classic).toBe(false);
    act(() => replaceUrl('/devices#list=classic'));
    expect(result.current.classic).toBe(true);
    act(() => result.current.showNew());
    expect(result.current.classic).toBe(false);
    expect(window.location.hash).toBe('');
    unmount();
    const add = vi.spyOn(window, 'removeEventListener');
    renderHook(() => useClassicDeviceList()).unmount();
    expect(add.mock.calls.map(([type]) => type)).toEqual(expect.arrayContaining(['hashchange', 'breeze:urlchange']));
    add.mockRestore();
  });
});
