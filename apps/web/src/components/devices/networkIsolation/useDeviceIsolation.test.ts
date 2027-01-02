import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchWithAuth } from '../../../stores/auth';
import { useDeviceIsolation } from './useDeviceIsolation';
vi.mock('../../../stores/auth', () => ({ fetchWithAuth: vi.fn() }));
const data = { episodes: [{ id: 'episode-1', state: 'verified' }], startEligibility: { allowed: false, reason: 'feature_disabled' } };
beforeEach(() => vi.clearAllMocks());
it('retains recovery state on refresh failure', async () => {
  vi.mocked(fetchWithAuth).mockResolvedValueOnce(new Response(JSON.stringify(data)));
  const { result } = renderHook(() => useDeviceIsolation('device-1'));
  await waitFor(() => expect(result.current.data).toEqual(data));
  vi.mocked(fetchWithAuth).mockRejectedValueOnce(new Error('offline'));
  act(() => result.current.refresh());
  await waitFor(() => expect(result.current.error).toBe(true));
  expect(result.current.data).toEqual(data);
});
it('ignores a late response for the previous device', async () => {
  let complete!: (response: Response) => void;
  vi.mocked(fetchWithAuth).mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
  const { result, rerender } = renderHook(({ id }) => useDeviceIsolation(id), { initialProps: { id: 'device-1' } });
  vi.mocked(fetchWithAuth).mockResolvedValueOnce(new Response(JSON.stringify({ ...data, episodes: [] })));
  rerender({ id: 'device-2' });
  await waitFor(() => expect(result.current.data?.episodes).toEqual([]));
  await act(async () => complete(new Response(JSON.stringify(data))));
  expect(result.current.data?.episodes).toEqual([]);
});
it('does not fetch without execute permission', () => {
  renderHook(() => useDeviceIsolation('device-1', false));
  expect(fetchWithAuth).not.toHaveBeenCalled();
});

describe('while the window is hidden', () => {
  let visibility: DocumentVisibilityState;
  const turn = (to: DocumentVisibilityState) => act(async () => {
    visibility = to;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  beforeEach(() => {
    visibility = 'visible';
    vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
    vi.useFakeTimers();
    vi.mocked(fetchWithAuth).mockImplementation(async () => new Response(JSON.stringify(data)));
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('asks every 15 seconds only while it is seen, and at once when the person comes back', async () => {
    const { result, unmount } = renderHook(() => useDeviceIsolation('device-1'));
    await wait(0);
    await wait(15_000);
    expect(fetchWithAuth).toHaveBeenCalledTimes(2);
    await turn('hidden');
    await wait(120_000);
    expect(fetchWithAuth).toHaveBeenCalledTimes(2);
    expect(result.current.data).toEqual(data);
    await turn('visible');
    expect(fetchWithAuth).toHaveBeenCalledTimes(3);
    // One clock again, not two.
    await wait(15_000);
    expect(fetchWithAuth).toHaveBeenCalledTimes(4);
    unmount();
    await turn('visible');
    await wait(60_000);
    expect(fetchWithAuth).toHaveBeenCalledTimes(4);
  });

  it('a person who comes back before the next turn has one clock, not two', async () => {
    renderHook(() => useDeviceIsolation('device-1'));
    await wait(5_000);
    await turn('hidden');
    await turn('visible');
    expect(fetchWithAuth).toHaveBeenCalledTimes(2);
    await wait(15_000);
    expect(fetchWithAuth).toHaveBeenCalledTimes(3);
  });

  it('asks for nothing in a tab that opens hidden, and is still loading', async () => {
    visibility = 'hidden';
    const { result } = renderHook(() => useDeviceIsolation('device-1'));
    await wait(30_000);
    expect(fetchWithAuth).not.toHaveBeenCalled();
    expect(result.current.loading).toBe(true);
    await turn('visible');
    expect(result.current.data).toEqual(data);
    expect(result.current.loading).toBe(false);
  });

  it('an answer from before the absence does not replace the one from after it', async () => {
    let old!: (response: Response) => void;
    vi.mocked(fetchWithAuth).mockImplementationOnce(() => new Promise((resolve) => { old = resolve; }));
    const { result } = renderHook(() => useDeviceIsolation('device-1'));
    await turn('hidden');
    await turn('visible');
    expect(result.current.data).toEqual(data);
    await act(async () => old(new Response(JSON.stringify({ ...data, episodes: [] }))));
    expect(result.current.data).toEqual(data);
    await wait(15_000);
    expect(fetchWithAuth).toHaveBeenCalledTimes(3);
  });
});
