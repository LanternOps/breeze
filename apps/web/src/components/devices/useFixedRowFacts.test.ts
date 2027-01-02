import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock('@/stores/auth', () => ({ fetchWithAuth: fetchMock, registerOrgIdProvider: vi.fn() }));

import { useFixedRowFacts } from './useFixedRowFacts';

const answerFor = (...ids: string[]) => new Response(JSON.stringify({
  data: ids.map((id) => ({ id, hostname: id, displayName: null, osType: 'windows', status: 'online', siteId: 's', siteName: 'S' })),
  page: { nextCursor: null, returned: ids.length, total: ids.length, hasMore: false, observedAt: '' },
}), { status: 200 });

beforeEach(() => fetchMock.mockReset());

describe('useFixedRowFacts', () => {
  it('says nothing about a device it has not asked about yet', async () => {
    fetchMock.mockResolvedValueOnce(answerFor('a'));
    const settled: Array<[string, boolean]> = [];
    const { result, rerender } = renderHook(({ ids }) => {
      const facts = useFixedRowFacts(ids, true);
      settled.push([ids.join(), facts.settled]);
      return facts;
    }, { initialProps: { ids: ['a'] } });
    await waitFor(() => expect(result.current.settled).toBe(true));

    let answer!: (response: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    rerender({ ids: ['a', 'b'] });
    expect(settled.filter(([ids]) => ids === 'a,b').some(([, was]) => was)).toBe(false);
    // The server does not know the second one: that is an answer too.
    await act(async () => answer(answerFor('a')));
    await waitFor(() => expect(result.current.settled).toBe(true));
  });

  it('keeps what it knows while the same devices are read again, and when that fails', async () => {
    fetchMock.mockResolvedValueOnce(answerFor('a'));
    const { result } = renderHook(() => useFixedRowFacts(['a'], true));
    await waitFor(() => expect(result.current.settled).toBe(true));
    fetchMock.mockResolvedValueOnce(new Response('{}', { status: 500 }));
    act(() => result.current.retry());
    expect(result.current).toMatchObject({ settled: true, loading: false });
    await waitFor(() => expect(result.current.failed).toBe(true));
    expect(result.current).toMatchObject({ settled: true, options: [{ id: 'a' }] });
  });

  it('asks nothing and settles nothing for a person who may not read devices', () => {
    const { result } = renderHook(() => useFixedRowFacts(['a'], false));
    expect(result.current).toMatchObject({ settled: false, loading: false, failed: false });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
