// The signed-in shell reads the partner's preview features (#13604 W06). AuthOverlay is mounted on
// every DashboardLayout page, so the preview hint is written on the first page after sign-in even
// when that page (the dashboard) asks for no partner-previewable key. Without it, a direct link to
// a partner's preview page answered "page not found" until some page that read previews loaded.
import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../lib/navigation', () => ({
  navigateTo: vi.fn(async () => {}),
}));

// The real auth and features stores; only the API request the features store makes is faked.
vi.mock('../../stores/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../stores/auth')>();
  return { ...actual, fetchWithAuth: vi.fn() };
});

vi.mock('@breeze/shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@breeze/shared')>();
  return {
    ...actual,
    PARTNER_PREVIEWABLE_FEATURE_KEYS: Object.freeze(['device_compare', 'asset_circuits'] as const),
  };
});

import AuthOverlay from './AuthOverlay';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useFeaturesStore } from '../../stores/featuresStore';
import { resetPartnerPreviewsCache } from '../../lib/partnerPreviewsCache';
import { PREVIEW_HINT_COOKIE, clearPreviewHintCookie } from '../../lib/previewHintCookie';

const fetchMock = vi.mocked(fetchWithAuth);

const res = (payload: unknown, status = 200): Response =>
  ({ ok: status >= 200 && status < 300, status, json: vi.fn().mockResolvedValue(payload) }) as unknown as Response;

// Permissions present, so the overlay's own /users/me read stays idle.
const user = { id: 'user-a', email: 'a@partner-a.test', name: 'A', mfaEnabled: false, permissions: [] } as never;
const tokens = { accessToken: 'access-token', expiresInSeconds: 900 } as never;

const previewCalls = () => fetchMock.mock.calls.filter(([url]) => url === '/config/preview-features');

function hintCookie(): string | undefined {
  return document.cookie
    .split('; ')
    .find((part) => part.startsWith(`${PREVIEW_HINT_COOKIE}=`))
    ?.slice(PREVIEW_HINT_COOKIE.length + 1);
}

describe('AuthOverlay reads the partner preview features for the signed-in session', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    useAuthStore.getState().logout();
    resetPartnerPreviewsCache();
    fetchMock.mockImplementation(async (url) =>
      url === '/config/preview-features'
        ? res({ partnerPreviews: [{ key: 'device_compare', enabledAt: '2026-12-02T10:00:00.000Z' }] })
        : res({}),
    );
  });

  afterEach(() => {
    act(() => useAuthStore.getState().logout());
    clearPreviewHintCookie();
    vi.restoreAllMocks();
  });

  it('a signed-in first page with no partner-previewable key writes the hint', async () => {
    act(() => useAuthStore.getState().login(user, tokens));
    render(<AuthOverlay />);
    await act(async () => {});

    expect(previewCalls()).toHaveLength(1);
    expect(useFeaturesStore.getState().partnerPreviewsSettled).toBe(true);
    expect(hintCookie()).toBe('device_compare');
  });

  it('reads nothing while signed out', async () => {
    useAuthStore.setState({ isLoading: false });
    render(<AuthOverlay />);
    await act(async () => {});
    expect(previewCalls()).toHaveLength(0);
  });

  it('holds the read until the access token is restored, then reads once', async () => {
    // A reloaded tab: the persisted session says signed in, the access token is not back yet.
    act(() => {
      useAuthStore.getState().login(user, tokens);
      useAuthStore.setState({ tokens: null });
    });
    const view = render(<AuthOverlay />);
    await act(async () => {});
    expect(previewCalls()).toHaveLength(0);

    act(() => useAuthStore.setState({ tokens }));
    await act(async () => {});
    expect(previewCalls()).toHaveLength(1);

    view.rerender(<AuthOverlay />);
    await act(async () => {});
    expect(previewCalls()).toHaveLength(1);
  });
});
