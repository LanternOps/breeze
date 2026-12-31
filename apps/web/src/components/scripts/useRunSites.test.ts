import { act, renderHook, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { ListFetchError } from '@/lib/fetchAllPages';
import { useRunSites } from './useRunSites';

const SCRIPT = { id: 'a', orgId: 'o1' };

const { fetchAllSites } = vi.hoisted(() => ({ fetchAllSites: vi.fn() }));
vi.mock('@/lib/fetchAllSites', () => ({ fetchAllSites }));

it('an older read that fails late does not replace the sites of a newer one', async () => {
  let failFirst!: (err: Error) => void;
  fetchAllSites.mockImplementationOnce(() => new Promise((_resolve, reject) => { failFirst = reject; }));
  fetchAllSites.mockResolvedValueOnce([{ id: 'site-1', name: 'Main' }]);
  const { result, rerender } = renderHook(({ script }) => useRunSites(script), {
    initialProps: { script: { id: 'a', orgId: 'o1' } as { id: string; orgId: string } | null },
  });
  rerender({ script: null });
  rerender({ script: { id: 'b', orgId: 'o1' } });
  await waitFor(() => expect(result.current.sites).toHaveLength(1));
  await act(async () => { failFirst(new Error('timeout')); });
  expect(result.current.sites).toHaveLength(1);
  expect(result.current.onRetrySites).toBeUndefined();
});

it('a refusal is told as one, without a retry that cannot work', async () => {
  fetchAllSites.mockReset();
  fetchAllSites.mockRejectedValueOnce(new ListFetchError(403, 'no'));
  const { result } = renderHook(() => useRunSites(SCRIPT));
  await waitFor(() => expect(result.current.sitesForbidden).toBe(true));
  expect(result.current.onRetrySites).toBeUndefined();
});

it('another failure can be tried again', async () => {
  fetchAllSites.mockReset();
  fetchAllSites.mockRejectedValueOnce(new ListFetchError(500, 'down')).mockResolvedValueOnce([{ id: 'site-1', name: 'Main' }]);
  const { result } = renderHook(() => useRunSites(SCRIPT));
  await waitFor(() => expect(result.current.onRetrySites).toBeTypeOf('function'));
  expect(result.current.sitesForbidden).toBeFalsy();
  await act(async () => { await result.current.onRetrySites!(); });
  expect(result.current.sites).toHaveLength(1);
});
