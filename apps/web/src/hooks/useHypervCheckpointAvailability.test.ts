import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';

import {
  resetHypervCheckpointAvailabilityCache,
  useHypervCheckpointAvailability,
} from './useHypervCheckpointAvailability';
import { fetchWithAuth } from '../stores/auth';

vi.mock('../stores/auth', () => ({ fetchWithAuth: vi.fn() }));

const fetchMock = vi.mocked(fetchWithAuth);
const json = (payload: unknown, ok = true, status = 200) =>
  ({ ok, status, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

describe('useHypervCheckpointAvailability', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetHypervCheckpointAvailabilityCache();
  });

  it('is false until the route answers, then follows the answer', async () => {
    fetchMock.mockResolvedValue(json({ data: { available: true } }));
    const { result } = renderHook(() => useHypervCheckpointAvailability('org-1'));
    expect(result.current).toBe(false);
    await waitFor(() => expect(result.current).toBe(true));
    expect(fetchMock).toHaveBeenCalledWith('/backup/hyperv/checkpoint-availability?orgId=org-1');
  });

  it('omits orgId for a partner-level owner', async () => {
    fetchMock.mockResolvedValue(json({ data: { available: false } }));
    renderHook(() => useHypervCheckpointAvailability(null));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledWith('/backup/hyperv/checkpoint-availability');
  });

  it('returns false when the request fails', async () => {
    fetchMock.mockRejectedValue(new Error('network'));
    const { result } = renderHook(() => useHypervCheckpointAvailability('org-1'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(result.current).toBe(false);
  });

  it('returns false on a non-2xx or malformed answer', async () => {
    fetchMock.mockResolvedValueOnce(json({}, false, 403));
    const a = renderHook(() => useHypervCheckpointAvailability('org-a'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    fetchMock.mockResolvedValueOnce(json({ data: { available: 'yes' } }));
    const b = renderHook(() => useHypervCheckpointAvailability('org-b'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(a.result.current).toBe(false);
    expect(b.result.current).toBe(false);
  });

  it('asks once per org and caches the answer', async () => {
    fetchMock.mockResolvedValue(json({ data: { available: true } }));
    const first = renderHook(() => useHypervCheckpointAvailability('org-1'));
    await waitFor(() => expect(first.result.current).toBe(true));
    const second = renderHook(() => useHypervCheckpointAvailability('org-1'));
    await waitFor(() => expect(second.result.current).toBe(true));
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('does not cache a failure', async () => {
    fetchMock.mockRejectedValueOnce(new Error('network'));
    const first = renderHook(() => useHypervCheckpointAvailability('org-1'));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    first.unmount();
    fetchMock.mockResolvedValueOnce(json({ data: { available: true } }));
    const second = renderHook(() => useHypervCheckpointAvailability('org-1'));
    await waitFor(() => expect(second.result.current).toBe(true));
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('answers per org (a canary-excluded org stays false)', async () => {
    fetchMock.mockImplementation(async (url) =>
      json({ data: { available: String(url).endsWith('org-in') } }),
    );
    const inOrg = renderHook(() => useHypervCheckpointAvailability('org-in'));
    const outOrg = renderHook(() => useHypervCheckpointAvailability('org-out'));
    await waitFor(() => expect(inOrg.result.current).toBe(true));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(outOrg.result.current).toBe(false);
  });
});
