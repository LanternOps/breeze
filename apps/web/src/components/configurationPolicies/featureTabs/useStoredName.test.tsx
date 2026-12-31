import { act, render, renderHook, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../../stores/auth', () => ({ fetchWithAuth: m.fetchWithAuth }));

import { EntityReads } from './entityReads';
import { useStoredName } from './useStoredName';

const json = (payload: unknown, status = 200) => ({ ok: status < 400, status, json: async () => payload }) as unknown as Response;

describe('useStoredName', () => {
  /** One open request per url, answered by hand. */
  const pending = new Map<string, (r: Response) => void>();
  beforeEach(() => {
    pending.clear();
    m.fetchWithAuth.mockReset();
    m.fetchWithAuth.mockImplementation((url: string) => new Promise<Response>((resolve) => pending.set(url, resolve)));
  });
  const answer = (url: string, r: Response) => act(async () => pending.get(url)!(r));

  it('ignores a late answer for an earlier id', async () => {
    const { result, rerender } = renderHook(({ id }) => useStoredName('/scripts', id), { initialProps: { id: 'a' } });
    rerender({ id: 'b' });
    expect(result.current).toEqual({ status: 'loading' });
    await answer('/scripts/a', json({ name: 'Name of a' }));
    expect(result.current).toEqual({ status: 'loading' });
    await answer('/scripts/b', json({ name: 'Name of b' }));
    expect(result.current).toEqual({ status: 'known', name: 'Name of b' });
  });

  it('does not let a late answer replace the one that is shown', async () => {
    const { result, rerender } = renderHook(({ id }) => useStoredName('/scripts', id), { initialProps: { id: 'a' } });
    rerender({ id: 'b' });
    await answer('/scripts/b', json({ name: 'Name of b' }));
    await answer('/scripts/a', json({ name: 'Name of a' }));
    expect(result.current).toEqual({ status: 'known', name: 'Name of b' });
  });

  it('never shows the name of the earlier id while the new one is read', async () => {
    const { result, rerender } = renderHook(({ id }) => useStoredName('/scripts', id), { initialProps: { id: 'a' } });
    await answer('/scripts/a', json({ name: 'Name of a' }));
    rerender({ id: 'b' });
    expect(result.current).toEqual({ status: 'loading' });
  });

  it('tells a row that is gone from a read that failed', async () => {
    const gone = renderHook(() => useStoredName('/scripts', 'a'));
    await answer('/scripts/a', json({}, 404));
    expect(gone.result.current).toEqual({ status: 'unknown', missing: true });
    const failed = renderHook(() => useStoredName('/scripts', 'b'));
    await answer('/scripts/b', json({}, 500));
    expect(failed.result.current).toEqual({ status: 'unknown', missing: false });
  });

  it('inside one tab, a failed read is made again by the next reader and a good one is not', async () => {
    const Name = ({ id }: { id: string }) => <span>{JSON.stringify(useStoredName('/scripts', id))}</span>;
    const tab = (n: number) => <EntityReads>{Array.from({ length: n }, (_, i) => <Name key={i} id="a" />)}</EntityReads>;
    const { rerender } = render(tab(1));
    await answer('/scripts/a', json({}, 500));
    rerender(tab(2));
    await waitFor(() => expect(m.fetchWithAuth).toHaveBeenCalledTimes(2));
    await answer('/scripts/a', json({ name: 'Fix' }));
    rerender(tab(3));
    await waitFor(() => expect(screen.getAllByText(/Fix/)).toHaveLength(2));
    expect(m.fetchWithAuth).toHaveBeenCalledTimes(2);
  });
});
