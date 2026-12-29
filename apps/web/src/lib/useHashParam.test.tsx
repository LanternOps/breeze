import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { URL_CHANGE_EVENT } from './replaceUrl';
import { useHashParam } from './useHashParam';

describe('useHashParam', () => {
  beforeEach(() => window.history.replaceState(null, '', '/organizations/o1#tickets'));

  it('reads its key on the first render and keeps the tab and other keys when it writes', () => {
    window.history.replaceState(null, '', '/organizations/o1#tickets&tickets.q=a%2Cb&sites.q=x');
    const { result } = renderHook(() => useHashParam('tickets.q'));
    expect(result.current[0]).toBe('a,b');
    act(() => result.current[1]('c&d'));
    expect(result.current[0]).toBe('c&d');
    expect(window.location.hash).toBe('#tickets&sites.q=x&tickets.q=c%26d');
    act(() => result.current[1](''));
    expect(window.location.hash).toBe('#tickets&sites.q=x');
  });

  it('two keys written together are both kept', () => {
    const { result } = renderHook(() => ({ a: useHashParam('t.a'), b: useHashParam('t.b') }));
    act(() => {
      result.current.a[1]('1');
      result.current.b[1]('2');
    });
    expect([result.current.a[0], result.current.b[0]]).toEqual(['1', '2']);
  });

  it('writes to the address of its own page only', () => {
    const { result } = renderHook(() => useHashParam('contacts.page'));
    window.history.replaceState(null, '', '/devices#status=offline');
    act(() => result.current[1]('2'));
    expect(window.location.hash).toBe('#status=offline');
  });

  it('follows an address that changes from elsewhere', () => {
    const { result } = renderHook(() => useHashParam('tickets.q'));
    act(() => {
      window.history.replaceState(null, '', '#tickets&tickets.q=late');
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(result.current[0]).toBe('late');
    act(() => {
      window.history.replaceState(null, '', '#tickets&tickets.q=later');
      window.dispatchEvent(new CustomEvent(URL_CHANGE_EVENT));
    });
    expect(result.current[0]).toBe('later');
  });
});
