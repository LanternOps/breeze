import { act, renderHook, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { useRunSites } from './useRunSites';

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
