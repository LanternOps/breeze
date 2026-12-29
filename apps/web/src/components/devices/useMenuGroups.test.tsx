import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithAuth } from '@/stores/auth';
import { useMenuGroups } from './useMenuGroups';

vi.mock('@/stores/auth', async (importOriginal) => ({ ...(await importOriginal<typeof import('@/stores/auth')>()), fetchWithAuth: vi.fn() }));
const fetchMock = vi.mocked(fetchWithAuth);
const answer = (status: number) => ({ ok: status < 400, status, json: async () => ({ data: [] }) }) as unknown as Response;

beforeEach(() => fetchMock.mockReset());

describe('useMenuGroups while the groups may not be read', () => {
  it('reads nothing until it may', async () => {
    fetchMock.mockResolvedValue(answer(200));
    const { result, rerender } = renderHook(({ on }) => useMenuGroups(0, 'org:1', null, on), { initialProps: { on: false } });
    await act(async () => {});
    expect(fetchMock).not.toHaveBeenCalled();
    expect(result.current.status).toBe('loading');
    rerender({ on: true });
    await waitFor(() => expect(result.current.status).toBe('ready'));
  });

  it('says so when the read after a pause fails, also when a group was saved before', async () => {
    fetchMock.mockResolvedValue(answer(200));
    const { result, rerender } = renderHook(({ on }) => useMenuGroups(1, 'org:1', null, on), { initialProps: { on: true } });
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    rerender({ on: false });
    fetchMock.mockResolvedValue(answer(500));
    rerender({ on: true });
    await waitFor(() => expect(result.current.status).toBe('error'));
  });
});
