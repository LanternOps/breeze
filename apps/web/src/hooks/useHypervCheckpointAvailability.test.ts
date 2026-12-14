import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';

import {
  resetHypervCheckpointAvailabilityCache,
  useHypervCheckpointAvailability,
} from './useHypervCheckpointAvailability';
import { fetchWithAuth } from '../stores/auth';
import { runLogoutHooks } from '../stores/logoutHooks';

vi.mock('../stores/auth', () => ({ fetchWithAuth: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, ok = true, status = 200) =>
  ({ ok, status, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;
const answer = (available: boolean) => json({ data: { available } });

describe('useHypervCheckpointAvailability', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetHypervCheckpointAvailabilityCache();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('is loading until the route answers, then follows the answer', async () => {
    fetchMock.mockResolvedValue(answer(true));
    const { result } = renderHook(() => useHypervCheckpointAvailability('org-1'));
    expect(result.current).toBe('loading');
    await waitFor(() => expect(result.current).toBe('available'));
    expect(fetchMock).toHaveBeenCalledWith('/backup/hyperv/checkpoint-availability?orgId=org-1');
  });

  it('reports unavailable for a definitive false', async () => {
    fetchMock.mockResolvedValue(answer(false));
    const { result } = renderHook(() => useHypervCheckpointAvailability('org-1'));
    await waitFor(() => expect(result.current).toBe('unavailable'));
  });

  it('omits orgId for a partner-level owner', async () => {
    fetchMock.mockResolvedValue(answer(false));
    const { result } = renderHook(() => useHypervCheckpointAvailability(null));
    await waitFor(() => expect(result.current).toBe('unavailable'));
    expect(fetchMock).toHaveBeenCalledWith('/backup/hyperv/checkpoint-availability');
  });

  it('reports error (and logs) when the request fails', async () => {
    fetchMock.mockRejectedValue(new Error('network'));
    const { result } = renderHook(() => useHypervCheckpointAvailability('org-1'));
    await waitFor(() => expect(result.current).toBe('error'));
    expect(console.error).toHaveBeenCalled();
  });

  it('reports error on a non-2xx answer', async () => {
    fetchMock.mockResolvedValue(json({}, false, 403));
    const { result } = renderHook(() => useHypervCheckpointAvailability('org-a'));
    await waitFor(() => expect(result.current).toBe('error'));
  });

  it('reports error on a malformed answer', async () => {
    fetchMock.mockResolvedValue(json({ data: { available: 'yes' } }));
    const { result } = renderHook(() => useHypervCheckpointAvailability('org-b'));
    await waitFor(() => expect(result.current).toBe('error'));
  });

  it('asks once per org and caches the answer, even for concurrent hooks', async () => {
    fetchMock.mockResolvedValue(answer(true));
    const a = renderHook(() => useHypervCheckpointAvailability('org-1'));
    const b = renderHook(() => useHypervCheckpointAvailability('org-1'));
    await waitFor(() => expect(a.result.current).toBe('available'));
    await waitFor(() => expect(b.result.current).toBe('available'));
    const c = renderHook(() => useHypervCheckpointAvailability('org-1'));
    await waitFor(() => expect(c.result.current).toBe('available'));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not cache a failure', async () => {
    fetchMock.mockRejectedValueOnce(new Error('network'));
    const first = renderHook(() => useHypervCheckpointAvailability('org-1'));
    await waitFor(() => expect(first.result.current).toBe('error'));
    first.unmount();
    fetchMock.mockResolvedValueOnce(answer(true));
    const second = renderHook(() => useHypervCheckpointAvailability('org-1'));
    await waitFor(() => expect(second.result.current).toBe('available'));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('answers per org: a canary-excluded org is unavailable while another is available', async () => {
    fetchMock.mockImplementation(async (url) => answer(String(url).endsWith('org-in')));
    const inOrg = renderHook(() => useHypervCheckpointAvailability('org-in'));
    const outOrg = renderHook(() => useHypervCheckpointAvailability('org-out'));
    await waitFor(() => expect(inOrg.result.current).toBe('available'));
    await waitFor(() => expect(outOrg.result.current).toBe('unavailable'));
  });

  it('never shows the previous org\'s answer after the org changes', async () => {
    fetchMock.mockImplementation(async (url) => answer(String(url).endsWith('org-in')));
    const { result, rerender } = renderHook(({ org }) => useHypervCheckpointAvailability(org), {
      initialProps: { org: 'org-in' as string | null },
    });
    await waitFor(() => expect(result.current).toBe('available'));
    rerender({ org: 'org-out' });
    expect(result.current).toBe('loading');
    await waitFor(() => expect(result.current).toBe('unavailable'));
  });

  it('forgets cached answers at sign-out', async () => {
    fetchMock.mockResolvedValue(answer(true));
    const first = renderHook(() => useHypervCheckpointAvailability('org-1'));
    await waitFor(() => expect(first.result.current).toBe('available'));
    runLogoutHooks();
    fetchMock.mockResolvedValue(answer(false));
    const second = renderHook(() => useHypervCheckpointAvailability('org-1'));
    await waitFor(() => expect(second.result.current).toBe('unavailable'));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
