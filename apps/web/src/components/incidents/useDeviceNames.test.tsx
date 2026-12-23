import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', () => ({ fetchWithAuth }));
import { useDeviceNames } from './useDeviceNames';

const D1 = 'aaaaaaaa-0000-4000-8000-000000000001';
const D2 = 'bbbbbbbb-0000-4000-8000-000000000002';
const answer = (rows: unknown[]) => ({ ok: true, status: 200, json: async () => ({ data: rows }) }) as Response;
const asked = () =>
  fetchWithAuth.mock.calls.map(([url]) => new URL(String(url), 'http://x').searchParams.get('includeIds'));

describe('useDeviceNames', () => {
  beforeEach(() => {
    fetchWithAuth.mockReset();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  it('asks again, with the next list, for a device whose lookup failed', async () => {
    fetchWithAuth.mockRejectedValueOnce(new Error('network'));
    const { result, rerender } = renderHook(({ ids }) => useDeviceNames(ids), { initialProps: { ids: [D1] } });
    await waitFor(() => expect(result.current(D1)).toBeNull());

    fetchWithAuth.mockResolvedValueOnce(answer([{ id: D1, hostname: 'WS-1' }, { id: D2, hostname: 'WS-2' }]));
    rerender({ ids: [D1, D2] });
    await waitFor(() => expect(result.current(D1)).toBe('WS-1'));
    expect(asked()).toEqual([D1, `${D1},${D2}`]);
  });

  it('does not ask again for a device that the answer left out', async () => {
    fetchWithAuth.mockResolvedValueOnce(answer([]));
    const { result, rerender } = renderHook(({ ids }) => useDeviceNames(ids), { initialProps: { ids: [D1] } });
    await waitFor(() => expect(result.current(D1)).toBeNull());

    fetchWithAuth.mockResolvedValueOnce(answer([{ id: D2, hostname: 'WS-2' }]));
    rerender({ ids: [D1, D2] });
    await waitFor(() => expect(result.current(D2)).toBe('WS-2'));
    expect(asked()).toEqual([D1, D2]);
  });
});
