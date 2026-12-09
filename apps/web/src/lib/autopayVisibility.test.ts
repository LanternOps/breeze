import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../stores/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../stores/auth')>()),
  fetchWithAuth,
}));

import { useAuthStore } from '../stores/auth';
import { useAutopayEnabled } from './autopayVisibility';

function makeToken(payload: Record<string, unknown>): string {
  const header = btoa(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = btoa(JSON.stringify(payload)).replace(/=/g, '');
  return `${header}.${body}.sig`;
}

function signIn(payload: Record<string, unknown>) {
  useAuthStore.setState({ tokens: { accessToken: makeToken(payload), expiresInSeconds: 900 } as never });
}

const PAYMENT_SETTINGS = '/partner/billing/payment-settings';

beforeEach(() => {
  fetchWithAuth.mockReset();
  fetchWithAuth.mockResolvedValue(new Response(JSON.stringify({ autopayEnabled: true }), { status: 200 }));
  useAuthStore.setState({ tokens: null });
});

afterEach(() => {
  useAuthStore.setState({ tokens: null });
});

// #13578: GET /partner/billing/payment-settings is requireScope('partner'), so
// any other scope is refused with a 403 on every page that renders the sidebar.
describe('useAutopayEnabled', () => {
  it('reads payment settings for a partner-scoped user', async () => {
    signIn({ scope: 'partner', partnerId: 'p-1' });
    const { result } = renderHook(() => useAutopayEnabled());
    await waitFor(() => expect(result.current).toBe(true));
    expect(fetchWithAuth).toHaveBeenCalledWith(PAYMENT_SETTINGS);
  });

  it('does not request partner payment settings for an organization-scoped user', async () => {
    signIn({ scope: 'organization', orgId: 'o-1', partnerId: 'p-1' });
    const { result } = renderHook(() => useAutopayEnabled());
    await act(async () => { await Promise.resolve(); });
    expect(fetchWithAuth).not.toHaveBeenCalled();
    expect(result.current).toBe(false);
  });

  it('does not request partner payment settings for a system-scoped user', async () => {
    signIn({ scope: 'system' });
    renderHook(() => useAutopayEnabled());
    await act(async () => { await Promise.resolve(); });
    expect(fetchWithAuth).not.toHaveBeenCalled();
  });

  it('waits for the token on a cold load, then reads once it lands as partner', async () => {
    const { result } = renderHook(() => useAutopayEnabled());
    await act(async () => { await Promise.resolve(); });
    expect(fetchWithAuth).not.toHaveBeenCalled();

    act(() => signIn({ scope: 'partner', partnerId: 'p-1' }));
    await waitFor(() => expect(result.current).toBe(true));
    expect(fetchWithAuth).toHaveBeenCalledTimes(1);
  });
});
