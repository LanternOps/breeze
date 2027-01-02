import { renderHook, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import type { Fetcher } from '../../lib/api/serviceDeliverables';
import { useContractOptions } from './useContractOptions';

const answering = (data: unknown[]) =>
  vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ data }) })) as unknown as Fetcher;
const contracts = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `c-${i}`, name: `Contract ${i}`, status: i % 2 ? 'active' : 'cancelled' }));

describe('useContractOptions', () => {
  // Counted before the cancelled ones are left out: the page was full, so there may be more.
  it.each([[100, true], [99, false]])('with %i contracts read, limited is %s', async (count, limited) => {
    const fetcher = answering(contracts(count));
    const { result } = renderHook(() => useContractOptions(fetcher, 'org-1'));
    await waitFor(() => expect(result.current.state).toBe('ready'));
    expect(result.current.limited).toBe(limited);
    expect(result.current.options.every((option) => Number(option.id.slice(2)) % 2 === 1)).toBe(true);
  });

  it('forgets it with the answer it belongs to: while the next organization is read, and when that fails', async () => {
    let answerNext = (_response: unknown) => {};
    const fetcher = vi.fn()
      .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: contracts(100) }) })
      .mockReturnValueOnce(new Promise((resolve) => { answerNext = resolve; })) as unknown as Fetcher;
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { result, rerender } = renderHook(({ org }) => useContractOptions(fetcher, org), { initialProps: { org: 'org-1' } });
    await waitFor(() => expect(result.current).toMatchObject({ state: 'ready', limited: true }));
    rerender({ org: 'org-2' });
    expect(result.current).toMatchObject({ state: 'loading', limited: false });
    answerNext({ ok: false, status: 500, json: async () => ({ error: 'x' }) });
    await waitFor(() => expect(result.current).toMatchObject({ state: 'failed', limited: false }));
    logged.mockRestore();
  });
});
