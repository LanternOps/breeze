import { act, render, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ fetchWithAuth: vi.fn(), token: 't-1' }));
vi.mock('../../stores/auth', () => ({
  fetchWithAuth: h.fetchWithAuth,
  useAuthStore: (sel: (s: unknown) => unknown) => sel({ isAuthenticated: true, tokens: { accessToken: h.token } }),
}));

import { resetEmailConfiguredCache, useEmailConfigured } from '../../lib/useEmailConfigured';
import AccountInactiveGuard from './AccountInactiveGuard';

const res = (body: unknown, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => body }) as unknown as Response;

beforeEach(() => { h.fetchWithAuth.mockReset(); h.token = 't-1'; resetEmailConfiguredCache(); });

describe('AccountInactiveGuard', () => {
  it('shares GET /partner/me with the question for the email transport', async () => {
    h.fetchWithAuth.mockResolvedValue(res({ status: 'active', emailConfigured: true }));
    render(<AccountInactiveGuard />);
    const email = renderHook(() => useEmailConfigured());
    await waitFor(() => expect(email.result.current).toBe(true));
    expect(h.fetchWithAuth).toHaveBeenCalledTimes(1);
  });

  it('asks again for a new token', async () => {
    h.fetchWithAuth.mockResolvedValue(res({ status: 'active' }));
    const { rerender } = render(<AccountInactiveGuard />);
    await act(async () => {});
    h.token = 't-2';
    rerender(<AccountInactiveGuard />);
    await act(async () => {});
    expect(h.fetchWithAuth).toHaveBeenCalledTimes(2);
  });

  it.each([['a failed answer', () => Promise.resolve(res({}, false))], ['no answer', () => Promise.reject(new TypeError('offline'))]])('%s moves nobody', async (_n, answer) => {
    h.fetchWithAuth.mockImplementation(answer);
    render(<AccountInactiveGuard />);
    await act(async () => {});
    expect(window.location.pathname).not.toBe('/account/inactive');
  });
});
