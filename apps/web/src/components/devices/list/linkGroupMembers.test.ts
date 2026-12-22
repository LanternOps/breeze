import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fetchWithAuth } from '../../../stores/auth';
import { json, summary, uuid } from './deviceListTestKit';
import { linkGroupsToRead, noMemberOnline, useLinkGroupMembers } from './linkGroupMembers';

vi.mock('../../../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));

const fetchMock = vi.mocked(fetchWithAuth);
/** Stable across renders, as the list's memoized values are. */
const IDS = ['g0'];
const PAGE: never[] = [];

afterEach(() => vi.useRealTimers());

beforeEach(() => {
  fetchMock.mockReset();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('linkGroupsToRead (#14316)', () => {
  const mb = (n: number, status: string, group = 'mb') => summary(n, { linkGroupId: group, status });
  const vm = (n: number, role: 'host' | 'guest', group = 'vm') => summary(n, { linkGroupId: group, linkGroupRole: role });

  it('reads a multi-boot group whose page profiles are all offline, only while profiles are grouped', () => {
    const rows = [mb(1, 'offline'), mb(2, 'offline'), summary(3)];
    expect(linkGroupsToRead(rows, true)).toEqual(['mb']);
    expect(linkGroupsToRead(rows, false)).toEqual([]);
  });

  it('leaves a multi-boot group the page settles: one profile online, or a lone profile', () => {
    expect(linkGroupsToRead([mb(1, 'online'), mb(2, 'offline')], true)).toEqual([]);
    expect(linkGroupsToRead([mb(1, 'offline')], true)).toEqual([]);
  });

  it('reads a VM group with a guest and no host on the page, whatever the multi-boot setting', () => {
    expect(linkGroupsToRead([vm(2, 'guest')], false)).toEqual(['vm']);
    expect(linkGroupsToRead([vm(1, 'host'), vm(2, 'guest')], true)).toEqual([]);
  });
});

describe('noMemberOnline (#14316)', () => {
  const member = (n: number, status: string) => ({ deviceId: uuid(n), hostname: `h-${n}`, displayName: null, status, role: null });

  it('is false when a member off the page is online', () => {
    expect(noMemberOnline([member(1, 'offline'), member(2, 'online')], [summary(1, { status: 'offline' })])).toBe(false);
  });

  it('takes the page\'s status for a member on the page, which is fresher than the read', () => {
    expect(noMemberOnline([member(1, 'online'), member(2, 'offline')], [summary(1, { status: 'offline' })])).toBe(true);
  });
});

describe('useLinkGroupMembers (#14316)', () => {
  it('reads at most four groups at a time and keeps the groups that answered', async () => {
    let inFlight = 0;
    let most = 0;
    fetchMock.mockImplementation(async (url: string) => {
      inFlight += 1;
      most = Math.max(most, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      const id = decodeURIComponent(url.split('/').at(-1)!);
      if (id === 'g3') return json({ error: 'not found' }, 404);
      return json({ members: [{ deviceId: `${id}-a`, hostname: 'a', displayName: null, status: 'offline', role: null }] });
    });
    const ids = ['g0', 'g1', 'g2', 'g3', 'g4', 'g5', 'g6'];
    // The page is state in the list: one array until the page is read again.
    const page: never[] = [];
    const { result } = renderHook(() => useLinkGroupMembers(ids, page).members);
    await waitFor(() => expect(result.current.size).toBe(6));
    expect(fetchMock).toHaveBeenCalledTimes(7);
    expect(most).toBeLessThanOrEqual(4);
    expect(result.current.has('g3')).toBe(false);
    expect(result.current.get('g0')?.[0]?.deviceId).toBe('g0-a');
  });

  it('reads nothing when no group needs it', () => {
    const none: string[] = [];
    renderHook(() => useLinkGroupMembers(none, none as never[]));
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a read that gets no answer is given up after 30 seconds, logged once, and its place goes to the next group', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.endsWith('/g4')) {
        return Promise.resolve(json({ members: [{ deviceId: 'a', hostname: 'a', displayName: null, status: 'offline', role: null }] }));
      }
      return new Promise((_resolve, reject) => {
        init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason));
      });
    });
    const ids = ['g0', 'g1', 'g2', 'g3', 'g4'];
    const page: never[] = [];
    const { result } = renderHook(() => useLinkGroupMembers(ids, page).members);
    await act(() => vi.advanceTimersByTimeAsync(29_000));
    expect(fetchMock).toHaveBeenCalledTimes(4);
    await act(() => vi.advanceTimersByTimeAsync(1_500));
    expect([...result.current.keys()]).toEqual(['g4']);
    expect(console.warn).toHaveBeenCalledTimes(4);
  });

  it('reads every group again when the page is read again, and a group that then fails is unknown', async () => {
    let fail = false;
    fetchMock.mockImplementation(async () =>
      fail ? json({ error: 'no' }, 500) : json({ members: [{ deviceId: 'a', hostname: 'a', displayName: null, status: 'offline', role: null }] }));
    const ids = ['g0', 'g1'];
    const { result, rerender } = renderHook(({ page }) => useLinkGroupMembers(ids, page).members, { initialProps: { page: [] as never[] } });
    await waitFor(() => expect(result.current.size).toBe(2));
    fail = true;
    rerender({ page: [] });
    await waitFor(() => expect(result.current.size).toBe(0));
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('gives up after 30 seconds also when the request itself does not stop', async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementation(() => new Promise(() => {}));
    renderHook(() => useLinkGroupMembers(IDS, PAGE));
    await act(() => vi.advanceTimersByTimeAsync(30_500));
    expect(console.warn).toHaveBeenCalledTimes(1);
  });

  it('a group dropped and asked for again while its read is in flight takes only the new answer', async () => {
    const land: Array<(status: string) => Promise<void>> = [];
    fetchMock.mockImplementation(() => new Promise((resolve) => {
      land.push((status) => act(async () => {
        resolve(json({ members: [{ deviceId: 'a', hostname: 'a', displayName: null, status, role: null }] }));
      }));
    }));
    const none: string[] = [];
    const { result, rerender } = renderHook(({ ids }) => useLinkGroupMembers(ids, PAGE).members, { initialProps: { ids: IDS } });
    rerender({ ids: none });
    rerender({ ids: IDS });
    expect(land).toHaveLength(2);
    await land[0]!('online');
    expect(result.current.size).toBe(0);
    await land[1]!('offline');
    expect(result.current.get('g0')?.[0]?.status).toBe('offline');
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('leaving the list stops the reads without a warning', async () => {
    fetchMock.mockImplementation((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
      init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason));
    }));
    const { unmount } = renderHook(() => useLinkGroupMembers(IDS, PAGE));
    unmount();
    await Promise.resolve();
    expect(fetchMock.mock.calls[0]![1]!.signal!.aborted).toBe(true);
    expect(console.warn).not.toHaveBeenCalled();
  });
});
