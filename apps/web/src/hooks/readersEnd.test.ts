/**
 * Readers that give `fetchWithAuth` a signal of their own, which replaces its limit of
 * 30 seconds: without an answer each one has to end as a failed read all the same.
 */
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FilterConditionGroup } from '@breeze/shared';
import { fetchWithAuth } from '../stores/auth';
import { useAdvancedFilterIds } from './useAdvancedFilterIds';
import { useDeviceOptions } from './useDeviceOptions';
import { useFilteredDeviceOptions } from './useFilteredDeviceOptions';
import { useFilterPreview } from './useFilterPreview';
import { useScriptProposal } from './useScriptProposal';
import { useSiteFromHash } from './useSiteFromHash';

vi.mock('../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../stores/auth')>()),
  fetchWithAuth: vi.fn(),
}));
const fetchMock = vi.mocked(fetchWithAuth);

const SITES = ['aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', 'aaaaaaaa-bbbb-4ccc-8ddd-ffffffffffff'] as const;
const filter = (value: string): FilterConditionGroup => ({ operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value }] });
const FILTERS = [filter('a'), filter('b')] as const;
const OS = ['windows'];
const siteOptions = { parse: (hash: string) => hash.match(/^site\/(.+)/)?.[1] ?? null, withoutSite: () => '' };

type State = 'waiting' | 'failed' | 'other';
const word = (waiting: boolean, failed: boolean): State => (waiting ? 'waiting' : failed ? 'failed' : 'other');

/** What each reader reads for question 0 and 1, and its "Try again". */
const readers: Array<[string, (question: 0 | 1) => { state: State; again: () => void }]> = [
  ['useAdvancedFilterIds', (q) => {
    const r = useAdvancedFilterIds(FILTERS[q]);
    return { state: word(r.loading, r.error), again: r.refetch };
  }],
  ['useFilterPreview', (q) => {
    const r = useFilterPreview(FILTERS[q], { debounceMs: 0 });
    return { state: word(r.pending || r.loading, r.error !== null), again: r.refresh };
  }],
  ['useScriptProposal', (q) => {
    const r = useScriptProposal(`p${q}`);
    return { state: word(r.loading, r.error !== null), again: r.reload };
  }],
  ['useSiteFromHash', () => {
    const r = useSiteFromHash(siteOptions);
    return { state: word(r.scope.status === 'pending' || r.scope.status === 'reading', r.scope.status === 'error'), again: r.retry };
  }],
  ['useDeviceOptions', (q) => {
    const r = useDeviceOptions({ siteId: SITES[q] });
    return { state: word(r.state === 'loading' || r.state === 'stale', r.state === 'error'), again: r.retry };
  }],
  ['useFilteredDeviceOptions', (q) => {
    const r = useFilteredDeviceOptions({ filter: FILTERS[q], osTypes: OS })!;
    return { state: word(r.state === 'loading' || r.state === 'stale', r.state === 'error'), again: r.retry };
  }],
];

const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
/** As the network does: no answer, and an error once the signal says so. */
const silent = (_url: string, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
  init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
});
const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as unknown as Response;
/** More than any reader waits before it asks. */
const DEBOUNCE = 1_000;

beforeEach(() => {
  vi.useFakeTimers();
  fetchMock.mockReset().mockImplementation(silent as never);
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  window.history.replaceState(null, '', `/#site/${SITES[0]}`);
});
afterEach(() => { vi.useRealTimers(); });

const ask = (question: 0 | 1) => {
  window.history.replaceState(null, '', `/#site/${SITES[question]}`);
  window.dispatchEvent(new HashChangeEvent('hashchange'));
};

describe.each(readers)('%s without an answer', (_name, useReader) => {
  it('fails after 30 seconds, and another try asks again', async () => {
    const { result } = renderHook(() => useReader(0));
    await pass(29_900);
    expect(result.current.state).toBe('waiting');
    await pass(DEBOUNCE);
    expect(result.current.state).toBe('failed');
    const asked = fetchMock.mock.calls.length;
    act(() => result.current.again());
    await pass(DEBOUNCE);
    expect(fetchMock.mock.calls.length).toBe(asked + 1);
    expect(result.current.state).toBe('waiting');
  });

  it('says nothing of a question that was replaced, and gives the next one its own time', async () => {
    const { result, rerender } = renderHook(({ q }) => useReader(q), { initialProps: { q: 0 as 0 | 1 } });
    await pass(20_000);
    act(() => ask(1));
    rerender({ q: 1 });
    await pass(29_900);
    expect(result.current.state).toBe('waiting');
    await pass(DEBOUNCE);
    expect(result.current.state).toBe('failed');
  });

  it('leaves no clock behind when the page is left', async () => {
    const { unmount } = renderHook(() => useReader(0));
    await pass(DEBOUNCE);
    unmount();
    await pass(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('a further page without an answer', () => {
  const option = (id: string) => ({ id, hostname: id, displayName: null, osType: 'windows', status: 'online', siteId: 's' });
  it('of useDeviceOptions has 30 seconds of its own, and then the list says that it failed', async () => {
    fetchMock.mockResolvedValueOnce(json({ data: [option('d1')], page: { hasMore: true, nextCursor: 'c', total: 2, limit: 1 } }));
    const { result } = renderHook(() => useDeviceOptions());
    await pass(60_000);
    expect(result.current.state).toBe('ready');
    act(() => { void result.current.loadMore(); });
    await pass(29_999);
    expect(result.current.state).toBe('ready');
    await pass(1);
    expect(result.current.state).toBe('error');
  });

  it('of useFilteredDeviceOptions has 30 seconds of its own, and then the list says that it failed', async () => {
    const rows = Array.from({ length: 200 }, (_, i) => ({ id: `d${i}`, hostname: `d${i}`, displayName: null, os: 'windows', status: 'online' }));
    fetchMock.mockResolvedValueOnce(json({ data: rows, pagination: { total: 300 } }));
    const { result } = renderHook(() => useFilteredDeviceOptions({ filter: FILTERS[0], osTypes: OS })!);
    await pass(60_000);
    expect(result.current.state).toBe('ready');
    act(() => { void result.current.loadMore(); });
    await pass(29_999);
    expect(result.current.state).toBe('ready');
    await pass(1);
    expect(result.current.state).toBe('error');
  });
});
