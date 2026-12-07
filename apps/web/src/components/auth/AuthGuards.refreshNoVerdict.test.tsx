import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// #13507: the boot and reload guards keep the session while POST /auth/refresh
// gives no verdict (503, 429, a network failure): a "reconnecting" state with
// capped backoff, no redirect to sign-in, and the page continues once refresh
// succeeds. A 401 from refresh still ends the session.

vi.mock('../../lib/navigation', () => ({ navigateTo: vi.fn(async () => {}) }));
vi.mock('@/lib/authBinding', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/authBinding')>()),
  ensureBrowserAuthBinding: vi.fn(async () => {}),
}));
vi.mock('../layout/Sidebar', () => ({ default: () => <nav data-testid="sidebar" /> }));
vi.mock('../layout/Header', () => ({ default: () => <header data-testid="header" /> }));

import AuthOverlay from './AuthOverlay';
import AuthGuard from './AuthGuard';
import DashboardWrapper from '../layout/DashboardWrapper';
import { navigateTo } from '../../lib/navigation';
import { stopSessionReconnect, useAuthStore, type Tokens, type User } from '../../stores/auth';

const user: User = { id: 'user-1', email: 'user@example.com', name: 'User One', mfaEnabled: false, permissions: [] } as User;
const newTokens: Tokens = { accessToken: 'access-new', expiresInSeconds: 3600 };

function res(status: number, body: unknown = {}, headers: Record<string, string> = {}): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(headers),
    json: vi.fn().mockResolvedValue(body),
    clone() { return this; },
  } as unknown as Response;
}

const isRefresh = (url: unknown) => String(url).endsWith('/api/v1/auth/refresh');
let refreshAnswer: () => Response | Promise<Response>;
let fetchMock: ReturnType<typeof vi.fn>;
const refreshCount = () => fetchMock.mock.calls.filter(([url]) => isRefresh(url)).length;

const originalLocation = window.location;
let replace: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.mocked(navigateTo).mockClear();
  document.cookie = 'breeze_csrf_token=csrf-test-token; path=/';
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
  replace = vi.fn();
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { pathname: '/devices', search: '', hash: '', href: '/devices', replace, assign: vi.fn(), reload: vi.fn() },
  });
  fetchMock = vi.fn(async (url: unknown) => (isRefresh(url) ? refreshAnswer() : res(200, { data: {} })));
  vi.stubGlobal('fetch', fetchMock);
  // A reload: the persisted session is back, the in-memory access token is not.
  useAuthStore.getState().login(user, newTokens);
  useAuthStore.setState({ tokens: null, sessionExpiredReason: null, isLoading: false });
});

afterEach(async () => {
  stopSessionReconnect();
  await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
  Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
  useAuthStore.setState({ isAuthenticated: false, tokens: null, user: null, authThrottledUntil: null, authReconnectAt: null });
});

// React flushes effects at the end of each act(), so time advances in steps:
// an effect started by one step's state change runs before the next step.
async function advance(ms: number) {
  const step = 100;
  for (let done = 0; done < ms; done += step) {
    await act(async () => { await vi.advanceTimersByTimeAsync(Math.min(step, ms - done)); });
  }
  if (ms === 0) await act(async () => { await vi.advanceTimersByTimeAsync(0); });
}

function expectNoSignInRedirect() {
  expect(navigateTo).not.toHaveBeenCalled();
  expect(replace).not.toHaveBeenCalled();
  expect(useAuthStore.getState().isAuthenticated).toBe(true);
  expect(useAuthStore.getState().user?.id).toBe(user.id);
}

describe('AuthOverlay on reload', () => {
  it('a sustained 503 shows "reconnecting", never redirects (past the 10s safety net), and continues on recovery', async () => {
    let down = true;
    refreshAnswer = () => (down ? res(503, { error: 'Service temporarily unavailable' }) : res(200, { tokens: newTokens }));
    render(<AuthOverlay />);
    await advance(2_000);

    const mask = screen.getByTestId('auth-reconnecting-overlay');
    expect(mask).toHaveTextContent(/still signed in/i);
    expect(mask).not.toHaveTextContent(/expired/i);

    await advance(60_000);
    expectNoSignInRedirect();
    expect(screen.getByTestId('auth-reconnecting-overlay')).toBeInTheDocument();
    // Bounded: boot + attempts at +1.9s, +4.8s, +9.7s, +18.6s, +35.5s: 6 x 3 requests.
    expect(refreshCount()).toBe(18);

    down = false;
    await advance(31_000);
    expect(useAuthStore.getState().tokens?.accessToken).toBe(newTokens.accessToken);
    expect(screen.queryByTestId('auth-reconnecting-overlay')).not.toBeInTheDocument();
    expectNoSignInRedirect();
  });

  it('a network failure is no verdict too', async () => {
    refreshAnswer = () => Promise.reject(new TypeError('Failed to fetch'));
    render(<AuthOverlay />);
    await advance(15_000);
    expect(screen.getByTestId('auth-reconnecting-overlay')).toBeInTheDocument();
    expectNoSignInRedirect();
  });

  it('"Retry now" attempts at once', async () => {
    let down = true;
    refreshAnswer = () => (down ? res(503) : res(200, { tokens: newTokens }));
    render(<AuthOverlay />);
    // The boot refresh has settled (3 requests); the first scheduled attempt is ~1s away.
    await advance(1_500);
    screen.getByTestId('auth-reconnecting-overlay');
    const before = refreshCount();
    expect(before).toBe(3);

    down = false;
    fireEvent.click(screen.getByTestId('auth-reconnecting-retry'));
    await advance(0);
    expect(refreshCount()).toBe(before + 1);
    expect(useAuthStore.getState().tokens?.accessToken).toBe(newTokens.accessToken);
    expectNoSignInRedirect();
  });

  it('a sustained 429 keeps the session behind the throttle mask, with no redirect', async () => {
    refreshAnswer = () => res(429, { retryAfter: 30 }, { 'Retry-After': '30' });
    render(<AuthOverlay />);
    await advance(15_000);
    expect(screen.getByTestId('auth-throttled-overlay')).toBeInTheDocument();
    expectNoSignInRedirect();
    // One attempt, then one more after the server's window: bounded.
    await advance(60_000);
    expect(refreshCount()).toBe(2);
  });

  it('a 401 from refresh still sends the person to sign in', async () => {
    refreshAnswer = () => res(401, { error: 'Invalid refresh token' });
    render(<AuthOverlay />);
    await advance(2_000);
    expect(navigateTo).toHaveBeenCalledWith('/login', { replace: true });
    expect(screen.queryByTestId('auth-reconnecting-overlay')).not.toBeInTheDocument();
  });
});

describe('AuthGuard and DashboardWrapper on boot', () => {
  it.each([
    ['AuthGuard', () => <AuthGuard><main data-testid="page" /></AuthGuard>],
    ['DashboardWrapper', () => <DashboardWrapper currentPath="/devices"><main data-testid="page" /></DashboardWrapper>],
  ])('%s: a sustained 503 does not redirect, and the page renders on recovery', async (_name, ui) => {
    let down = true;
    refreshAnswer = () => (down ? res(503) : res(200, { tokens: newTokens }));
    render(ui());
    await advance(60_000);
    expectNoSignInRedirect();
    expect(screen.queryByTestId('page')).not.toBeInTheDocument();
    expect(useAuthStore.getState().authReconnectAt).not.toBeNull();

    down = false;
    await advance(31_000);
    expect(screen.getByTestId('page')).toBeInTheDocument();
    expectNoSignInRedirect();
  });

  it.each([
    ['AuthGuard', () => <AuthGuard><main data-testid="page" /></AuthGuard>],
    ['DashboardWrapper', () => <DashboardWrapper currentPath="/devices"><main data-testid="page" /></DashboardWrapper>],
  ])('%s: a sustained 429 does not redirect', async (_name, ui) => {
    refreshAnswer = () => res(429, { retryAfter: 30 }, { 'Retry-After': '30' });
    render(ui());
    await advance(15_000);
    expectNoSignInRedirect();
  });
});
