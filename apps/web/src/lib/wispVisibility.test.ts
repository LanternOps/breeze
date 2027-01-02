import { renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The access token the auth store holds (null = not landed yet).
const h = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), accessToken: null as string | null }));
vi.mock('../stores/auth', () => {
  const state = () => ({ tokens: h.accessToken ? { accessToken: h.accessToken } : null });
  const useAuthStore = Object.assign(
    (selector: (s: ReturnType<typeof state>) => unknown) => selector(state()),
    { getState: state },
  );
  return { fetchWithAuth: h.fetchWithAuth, useAuthStore };
});

import { getPartnersMe } from './api/partnersMe';
import { useWispEnabled, useWispServerState } from './wispVisibility';

const res = (ok: boolean, body: unknown) => ({ ok, status: ok ? 200 : 500, json: async () => body }) as Response;
const token = (scope: string | null) =>
  `h.${btoa(JSON.stringify(scope === null ? {} : { scope, orgId: 'org-1', partnerId: 'partner-1' }))}.s`;

describe('useWispServerState (W08 #9921)', () => {
  beforeEach(() => {
    h.fetchWithAuth.mockReset();
    h.accessToken = token('partner');
  });

  it('loading → on/off from wispEnabled; a failed read is off', async () => {
    h.fetchWithAuth.mockResolvedValueOnce(res(true, { wispEnabled: true }));
    const on = renderHook(() => useWispServerState());
    expect(on.result.current).toBe('loading');
    await waitFor(() => expect(on.result.current).toBe('on'));
    h.fetchWithAuth.mockResolvedValueOnce(res(true, { wispEnabled: false }));
    const off = renderHook(() => useWispServerState());
    await waitFor(() => expect(off.result.current).toBe('off'));
  });

  it('a failed read is `error`, not a real off (the home must not act on it); useWispEnabled still reads false', async () => {
    h.fetchWithAuth.mockResolvedValueOnce(res(false, {}));
    const failed = renderHook(() => useWispServerState());
    await waitFor(() => expect(failed.result.current).toBe('error'));
    h.fetchWithAuth.mockRejectedValueOnce(new Error('network'));
    const thrown = renderHook(() => useWispServerState());
    await waitFor(() => expect(thrown.result.current).toBe('error'));
    h.fetchWithAuth.mockResolvedValueOnce(res(false, {}));
    const bool = renderHook(() => useWispEnabled());
    await waitFor(() => expect(h.fetchWithAuth).toHaveBeenCalledTimes(3));
    expect(bool.result.current).toBe(false);
  });

  it('enabled: false asks nothing and reads off; enabling starts at loading, never a stale off', async () => {
    h.fetchWithAuth.mockResolvedValue(res(true, { wispEnabled: true }));
    const hook = renderHook(({ enabled }) => useWispServerState({ enabled }), { initialProps: { enabled: false } });
    expect(hook.result.current).toBe('off');
    expect(h.fetchWithAuth).not.toHaveBeenCalled();
    hook.rerender({ enabled: true });
    expect(hook.result.current).toBe('loading');
    await waitFor(() => expect(hook.result.current).toBe('on'));
    expect(h.fetchWithAuth).toHaveBeenCalledTimes(1);
  });
});

describe('GET /orgs/partners/me is asked once', () => {
  beforeEach(() => {
    h.fetchWithAuth.mockReset();
    h.accessToken = token('partner');
  });

  it('by everyone who asks while it is read, and again by who comes after', async () => {
    h.fetchWithAuth.mockResolvedValue(res(true, { wispEnabled: true }));
    const other = getPartnersMe();
    const one = renderHook(() => useWispServerState());
    const two = renderHook(() => useWispEnabled());
    await waitFor(() => expect(one.result.current).toBe('on'));
    await waitFor(() => expect(two.result.current).toBe(true));
    await other;
    expect(h.fetchWithAuth).toHaveBeenCalledTimes(1);
    renderHook(() => useWispServerState());
    await waitFor(() => expect(h.fetchWithAuth).toHaveBeenCalledTimes(2));
  });

  it('a body that cannot be read is an error, not a real off', async () => {
    h.fetchWithAuth.mockResolvedValue({ ok: true, status: 200, json: async () => { throw new Error('html'); } });
    const hook = renderHook(() => useWispServerState());
    await waitFor(() => expect(hook.result.current).toBe('error'));
  });
});

// #13578 — Wisp is partner-scope only (the /wisp routes and /orgs/partners/me
// both refuse anything else), so an organization or system token learns `off`
// from its own scope and never makes the request that would answer 403.
describe('useWispServerState by token scope (#13578)', () => {
  beforeEach(() => {
    h.fetchWithAuth.mockReset();
    h.fetchWithAuth.mockResolvedValue(res(true, { wispEnabled: true }));
  });

  it.each(['organization', 'system'])('a %s token reads off and asks nothing', async (scope) => {
    h.accessToken = token(scope);
    const hook = renderHook(() => useWispServerState());
    expect(hook.result.current).toBe('off');
    await Promise.resolve();
    expect(h.fetchWithAuth).not.toHaveBeenCalled();
    expect(renderHook(() => useWispEnabled()).result.current).toBe(false);
  });

  it('before the token lands it stays loading and asks nothing; a partner token then asks', async () => {
    h.accessToken = null;
    const hook = renderHook(() => useWispServerState());
    expect(hook.result.current).toBe('loading');
    await Promise.resolve();
    expect(h.fetchWithAuth).not.toHaveBeenCalled();
    h.accessToken = token('partner');
    hook.rerender();
    await waitFor(() => expect(hook.result.current).toBe('on'));
    expect(h.fetchWithAuth).toHaveBeenCalledWith('/orgs/partners/me');
  });

  it('an undecodable token still asks (the server decides)', async () => {
    h.accessToken = token(null);
    const hook = renderHook(() => useWispServerState());
    await waitFor(() => expect(hook.result.current).toBe('on'));
    expect(h.fetchWithAuth).toHaveBeenCalledTimes(1);
  });
});
