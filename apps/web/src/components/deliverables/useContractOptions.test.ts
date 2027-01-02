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
});
