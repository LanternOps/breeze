import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ fetchWithAuth: vi.fn() }));
vi.mock('../../stores/auth', async (original) => ({ ...(await original<object>()), fetchWithAuth: h.fetchWithAuth }));

import { useOrgStore } from '../../stores/orgStore';
import { useNavCounts } from './useNavCounts';

const answer = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const visible = (state: DocumentVisibilityState) => vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state);
const start = (enabled = true) => renderHook(({ on, path }) => useNavCounts(on, path), { initialProps: { on: enabled, path: '/' } });

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  visible('visible');
  useOrgStore.setState({ currentOrgId: 'org-a', allOrgs: false });
  h.fetchWithAuth.mockReset().mockResolvedValue(answer({ alerts: 3, tickets: 4 }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  useOrgStore.setState({ currentOrgId: null, allOrgs: false });
});

describe('useNavCounts', () => {
  it('reads both numbers, and leaves out one the server left out', async () => {
    const view = start();
    await settle();
    expect(view.result.current).toEqual({ counts: { alerts: 3, tickets: 4 }, failed: false });
    h.fetchWithAuth.mockResolvedValue(answer({ tickets: 1 }));
    await wait(60_000);
    expect(view.result.current.counts).toEqual({ alerts: undefined, tickets: 1 });
  });

  it('names the chosen organization itself: on Scripts and the like requests carry none', async () => {
    start();
    await settle();
    expect(h.fetchWithAuth).toHaveBeenLastCalledWith('/nav/counts', { orgIdOverride: 'org-a' });
    act(() => { useOrgStore.setState({ currentOrgId: null, allOrgs: true }); });
    await settle();
    expect(h.fetchWithAuth).toHaveBeenLastCalledWith('/nav/counts', { orgIdOverride: null });
  });

  it('asks nothing for a user who can open neither page', async () => {
    start(false);
    await wait(120_000);
    expect(h.fetchWithAuth).not.toHaveBeenCalled();
  });

  it('asks once a minute while the tab is visible, not while it is hidden, and again on return', async () => {
    start();
    await wait(60_000);
    expect(h.fetchWithAuth).toHaveBeenCalledTimes(2);
    visible('hidden');
    await wait(180_000);
    expect(h.fetchWithAuth).toHaveBeenCalledTimes(2);
    visible('visible');
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    expect(h.fetchWithAuth).toHaveBeenCalledTimes(3);
  });

  it('asks again when a page opens, but not for every click', async () => {
    const view = start();
    await settle();
    view.rerender({ on: true, path: '/alerts' });
    await settle();
    expect(h.fetchWithAuth).toHaveBeenCalledTimes(1);
    await wait(10_000);
    view.rerender({ on: true, path: '/tickets' });
    await settle();
    expect(h.fetchWithAuth).toHaveBeenCalledTimes(2);
  });

  it('drops the numbers when another organization is chosen, and a late answer of the first one', async () => {
    const view = start();
    await settle();
    let late = (_: Response) => {};
    h.fetchWithAuth.mockImplementationOnce(() => new Promise((resolve) => { late = resolve; }));
    await wait(60_000);
    let next = (_: Response) => {};
    h.fetchWithAuth.mockImplementationOnce(() => new Promise((resolve) => { next = resolve; }));
    act(() => { useOrgStore.setState({ currentOrgId: 'org-b' }); });
    expect(view.result.current.counts).toEqual({});
    await act(async () => { next(answer({ alerts: 1, tickets: 0 })); });
    await act(async () => { late(answer({ alerts: 99, tickets: 99 })); });
    expect(view.result.current.counts).toEqual({ alerts: 1, tickets: 0 });
  });

  it('keeps the last numbers when a read fails, and says that it failed', async () => {
    const view = start();
    await settle();
    h.fetchWithAuth.mockResolvedValue(answer({}, 500));
    await wait(60_000);
    expect(view.result.current).toEqual({ counts: { alerts: 3, tickets: 4 }, failed: true });
    act(() => { useOrgStore.setState({ currentOrgId: 'org-b' }); });
    await settle();
    expect(view.result.current).toEqual({ counts: {}, failed: true });
    h.fetchWithAuth.mockResolvedValue(answer({ alerts: 2 }));
    await wait(60_000);
    expect(view.result.current).toMatchObject({ counts: { alerts: 2 }, failed: false });
  });

  it.each([401, 403, 404])('has nothing to say on %i, and drops the numbers from before', async (status) => {
    const view = start();
    await settle();
    h.fetchWithAuth.mockResolvedValue(answer({}, 500));
    await wait(60_000);
    h.fetchWithAuth.mockResolvedValue(answer({}, status));
    await wait(60_000);
    expect(view.result.current).toEqual({ counts: {}, failed: false });
  });
});
