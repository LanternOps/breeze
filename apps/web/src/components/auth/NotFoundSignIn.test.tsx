// #13663: a preview page the web server does not serve yet (no preview hint in this browser)
// answers with the "page not found" page at the requested URL. An SSO or Cloudflare Access
// sign-in aimed at that page lands there carrying its handoff (`#ssoCode=` or
// `?cf-access-login=success`), and the page had nothing to complete it, so the sign-in was lost.
import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/navigation', () => ({
  navigateTo: vi.fn(async () => 'hard' as const),
}));

// AuthOverlay's handoff is covered by its own tests; this stub stands in for it.
vi.mock('./AuthOverlay', () => ({
  default: () => <div data-testid="auth-overlay" />,
}));

vi.mock('../../stores/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../stores/auth')>();
  return { ...actual, fetchWithAuth: vi.fn() };
});

vi.mock('@breeze/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@breeze/shared')>();
  return { ...actual, PARTNER_PREVIEWABLE_FEATURE_KEYS: Object.freeze(['device_compare'] as const) };
});

import NotFoundSignIn from './NotFoundSignIn';
import { navigateTo } from '../../lib/navigation';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { resetPartnerPreviewsCache } from '../../lib/partnerPreviewsCache';
import { PREVIEW_HINT_COOKIE, clearPreviewHintCookie } from '../../lib/previewHintCookie';

const user = { id: 'user-a', email: 'a@partner-a.test', name: 'A', mfaEnabled: false, permissions: [] } as never;
const tokens = { accessToken: 'access-token', expiresInSeconds: 900 } as never;

const res = (payload: unknown): Response =>
  ({ ok: true, status: 200, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

const hintCookie = () => document.cookie.split('; ').find((part) => part.startsWith(`${PREVIEW_HINT_COOKIE}=`));

describe('NotFoundSignIn', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAuthStore.getState().logout();
    useAuthStore.setState({ isLoading: false });
    resetPartnerPreviewsCache();
    vi.mocked(fetchWithAuth).mockResolvedValue(
      res({ partnerPreviews: [{ key: 'device_compare', enabledAt: '2026-12-02T10:00:00.000Z' }] }),
    );
  });

  afterEach(() => {
    act(() => useAuthStore.getState().logout());
    clearPreviewHintCookie();
    window.history.replaceState({}, '', '/');
  });

  it.each([
    ['an SSO handoff', '/devices/compare?ids=a,b#ssoCode=grant'],
    ['a Cloudflare Access handoff', '/devices/compare?ids=a,b&cf-access-login=success'],
  ])('completes %s, reads the previews, then reopens the requested page', async (_name, url) => {
    window.history.replaceState({}, '', url);
    render(<NotFoundSignIn />);
    expect(screen.getByTestId('auth-overlay')).toBeTruthy();

    // What AuthOverlay does once the handoff succeeds: sign in and strip the handoff from the URL.
    window.history.replaceState({}, '', '/devices/compare?ids=a,b');
    await act(async () => useAuthStore.getState().login(user, tokens));

    expect(hintCookie()).toBe(`${PREVIEW_HINT_COOKIE}=device_compare`);
    expect(navigateTo).toHaveBeenCalledWith('/devices/compare?ids=a,b', { replace: true });
  });

  it('a live session with a Cloudflare Access handoff reopens the page without the handoff', async () => {
    act(() => useAuthStore.getState().login(user, tokens));
    window.history.replaceState({}, '', '/devices/compare?cf-access-login=success&ids=a');
    render(<NotFoundSignIn />);
    await act(async () => {});

    expect(navigateTo).toHaveBeenCalledWith('/devices/compare?ids=a', { replace: true });
  });

  it('renders nothing and signs nobody in on a plain "page not found"', async () => {
    window.history.replaceState({}, '', '/devices/compare');
    const { container } = render(<NotFoundSignIn />);
    await act(async () => {});

    expect(container.innerHTML).toBe('');
    expect(fetchWithAuth).not.toHaveBeenCalled();
    expect(navigateTo).not.toHaveBeenCalled();
  });

  it('does not reopen the page while the handoff is still in flight', async () => {
    window.history.replaceState({}, '', '/devices/compare#ssoCode=grant');
    render(<NotFoundSignIn />);
    await act(async () => {});

    expect(navigateTo).not.toHaveBeenCalled();
  });
});
