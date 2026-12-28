import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';

const { jwt, perms, fetchWithAuthMock } = vi.hoisted(() => ({
  jwt: { current: { scope: null } as { scope: string | null }, token: null as string | null },
  perms: { current: undefined as Array<{ resource: string; action: string }> | undefined },
  fetchWithAuthMock: vi.fn(),
}));

vi.mock('./authScope', () => ({ getJwtClaims: () => jwt.current }));
vi.mock('../stores/auth', () => ({
  fetchWithAuth: fetchWithAuthMock,
  useAuthStore: (select: (s: {
    user: { permissions: typeof perms.current } | null; tokens: { accessToken: string } | null;
  }) => unknown) => select({ user: { permissions: perms.current }, tokens: jwt.token ? { accessToken: jwt.token } : null }),
}));

import { useAutopayEnabled, useKnownAutopayEnabled } from './autopayVisibility';

const settingsResponse = (autopayEnabled: boolean) =>
  new Response(JSON.stringify({ autopayEnabled }), { status: 200, headers: { 'Content-Type': 'application/json' } });

beforeEach(() => {
  fetchWithAuthMock.mockReset().mockResolvedValue(settingsResponse(true));
  jwt.current = { scope: 'partner' };
  jwt.token = 'token-1';
  perms.current = [{ resource: 'billing', action: 'manage' }];
});

describe('useAutopayEnabled', () => {
  it('asks for the payment settings when a partner session can manage billing, and reports the answer', async () => {
    const { result } = renderHook(() => useAutopayEnabled());
    await waitFor(() => expect(result.current).toBe(true));
    expect(fetchWithAuthMock).toHaveBeenCalledWith('/partner/billing/payment-settings');
  });

  it('asks for an admin holding every permission', async () => {
    perms.current = [{ resource: '*', action: '*' }];
    const { result } = renderHook(() => useAutopayEnabled());
    await waitFor(() => expect(result.current).toBe(true));
  });

  it.each([
    ['a partner technician (no billing grant)', [{ resource: 'devices', action: 'read' }]],
    ['billing staff who only read invoices', [{ resource: 'invoices', action: 'read' }]],
    ['permissions not loaded yet', undefined],
  ])('does not ask for %s, since nothing it unlocks is open to them', async (_who, granted) => {
    perms.current = granted;
    const { result } = renderHook(() => useAutopayEnabled());
    await Promise.resolve();
    expect(fetchWithAuthMock).not.toHaveBeenCalled();
    expect(result.current).toBe(false);
  });

  it.each([
    ['an organization session', 'organization'],
    ['a session whose token has not arrived', null],
  ])('does not ask for %s', async (_who, scope) => {
    jwt.current = { scope };
    jwt.token = scope ? 'token-1' : null;
    renderHook(() => useAutopayEnabled());
    await Promise.resolve();
    expect(fetchWithAuthMock).not.toHaveBeenCalled();
  });

  it('asks once the partner token arrives after the first render', async () => {
    jwt.current = { scope: null };
    jwt.token = null;
    const { result, rerender } = renderHook(() => useAutopayEnabled());
    expect(fetchWithAuthMock).not.toHaveBeenCalled();
    jwt.current = { scope: 'partner' };
    jwt.token = 'token-2';
    rerender();
    await waitFor(() => expect(result.current).toBe(true));
    expect(fetchWithAuthMock).toHaveBeenCalledOnce();
  });

  it('asks once the grant arrives after the first render', async () => {
    perms.current = undefined;
    const { result, rerender } = renderHook(() => useAutopayEnabled());
    expect(fetchWithAuthMock).not.toHaveBeenCalled();
    perms.current = [{ resource: 'billing', action: 'manage' }];
    rerender();
    await waitFor(() => expect(result.current).toBe(true));
    expect(fetchWithAuthMock).toHaveBeenCalledOnce();
  });

  it('shares the answer with a reader that must not ask itself (the header search)', async () => {
    // A session that may not ask puts the shared answer back to "off".
    perms.current = [];
    renderHook(() => useAutopayEnabled()).unmount();
    perms.current = [{ resource: 'billing', action: 'manage' }];
    const known = renderHook(() => useKnownAutopayEnabled());
    expect(known.result.current).toBe(false);
    expect(fetchWithAuthMock).not.toHaveBeenCalled();
    renderHook(() => useAutopayEnabled());
    await waitFor(() => expect(known.result.current).toBe(true));
    expect(fetchWithAuthMock).toHaveBeenCalledOnce();
  });
});
