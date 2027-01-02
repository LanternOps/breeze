import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// #13507: AuthOverlay (the boot and reload guard) keeps the session while POST /auth/refresh
// gives no verdict (503, 429, a network failure): a "reconnecting" state with
// capped backoff, no redirect to sign-in, and the page continues once refresh
// succeeds. A 401 from refresh still ends the session.

vi.mock('../../lib/navigation', () => ({ navigateTo: vi.fn(async () => {}) }));
vi.mock('@/lib/authBinding', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/authBinding')>()),
  ensureBrowserAuthBinding: vi.fn(async () => {}),
}));

import AuthOverlay from './AuthOverlay';
import { navigateTo } from '../../lib/navigation';
import { restoreAccessTokenFromCookieDetailed, stopSessionReconnect, useAuthStore, type Tokens, type User } from '../../stores/auth';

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
  // No jitter, so the schedule is exact.
  vi.spyOn(Math, 'random').mockReturnValue(0);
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
    // Bounded: boot + attempts at +1.9s, +4.8s, +9.7s, +18.6s, +35.5s, +60.4s: 7 x 3 requests.
    expect(refreshCount()).toBe(21);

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

// Sign out on a waiting mask signs out on the server too when it can: one
// refresh for a bearer, then the header's own sign-out path (apiLogout).
// When that cannot be confirmed, the copy says so, as the header does.
describe('Sign out from a waiting mask', () => {
  const isLogout = (url: unknown) => String(url).endsWith('/api/v1/auth/logout');
  const logoutCalls = () => fetchMock.mock.calls.filter(([url]) => isLogout(url));

  function routeLogout() {
    fetchMock.mockImplementation(async (url: unknown) => {
      if (isRefresh(url)) return refreshAnswer();
      if (isLogout(url)) return res(200, { success: true });
      return res(200, { data: {} });
    });
  }

  it('reconnecting mask: signs out on the server with a fresh bearer, then goes to sign in', async () => {
    let down = true;
    refreshAnswer = () => (down ? res(503) : res(200, { tokens: newTokens }));
    routeLogout();
    render(<AuthOverlay />);
    await advance(1_500);
    screen.getByTestId('auth-reconnecting-overlay');

    down = false;
    fireEvent.click(screen.getByTestId('auth-reconnecting-signout'));
    await advance(500);

    expect(logoutCalls()).toHaveLength(1);
    const headers = new Headers((logoutCalls()[0]![1] as RequestInit).headers);
    expect(headers.get('Authorization')).toBe(`Bearer ${newTokens.accessToken}`);
    expect((logoutCalls()[0]![1] as RequestInit).body).toBe('{"trigger":"user_request"}');
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(navigateTo).toHaveBeenCalledWith('/login', { replace: true });
    expect(screen.queryByTestId('mask-signout-partial')).not.toBeInTheDocument();
  });

  it('reconnecting mask: when the server cannot be reached, says the sign-out was only local', async () => {
    refreshAnswer = () => res(503);
    routeLogout();
    render(<AuthOverlay />);
    await advance(1_500);
    const attemptsBefore = fetchMock.mock.calls.filter(([url]) => isRefresh(url)).length;

    fireEvent.click(screen.getByTestId('auth-reconnecting-signout'));
    await advance(500);

    // One refresh for a bearer (no ladder), and no bearer-less logout request.
    expect(fetchMock.mock.calls.filter(([url]) => isRefresh(url)).length).toBe(attemptsBefore + 1);
    expect(logoutCalls()).toHaveLength(0);
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    const partial = screen.getByTestId('mask-signout-partial');
    expect(partial).toHaveTextContent('Signed out on this device');
    expect(partial).toHaveTextContent(/the server did not confirm the sign-out/i);
    // No automatic redirect hides that message.
    await advance(15_000);
    expect(navigateTo).not.toHaveBeenCalled();
    // And the reconnect loop stopped.
    expect(fetchMock.mock.calls.filter(([url]) => isRefresh(url)).length).toBe(attemptsBefore + 1);

    fireEvent.click(screen.getByTestId('mask-signout-continue'));
    expect(navigateTo).toHaveBeenCalledWith('/login', { replace: true });
  });

  it('throttle mask: the same server sign-out path', async () => {
    let throttled = true;
    refreshAnswer = () => (throttled ? res(429, { retryAfter: 30 }, { 'Retry-After': '30' }) : res(200, { tokens: newTokens }));
    routeLogout();
    render(<AuthOverlay />);
    await advance(2_000);
    screen.getByTestId('auth-throttled-overlay');

    throttled = false;
    fireEvent.click(screen.getByTestId('auth-throttled-signout'));
    await advance(500);
    expect(logoutCalls()).toHaveLength(1);
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(navigateTo).toHaveBeenCalledWith('/login', { replace: true });
  });

  it('throttle mask: says the sign-out was only local when it cannot reach the server', async () => {
    refreshAnswer = () => res(429, { retryAfter: 30 }, { 'Retry-After': '30' });
    routeLogout();
    render(<AuthOverlay />);
    await advance(2_000);
    fireEvent.click(screen.getByTestId('auth-throttled-signout'));
    await advance(500);
    expect(logoutCalls()).toHaveLength(0);
    expect(screen.getByTestId('mask-signout-partial')).toHaveTextContent('Signed out on this device');
    expect(navigateTo).not.toHaveBeenCalled();
  });
});

// #13522: what the sign-out screens of a waiting mask do.
describe('the sign-out screens of a waiting mask', () => {
  let page: HTMLElement;
  beforeEach(() => {
    page = document.createElement('main');
    page.innerHTML = '<button>Page</button>';
    document.body.appendChild(page);
  });
  afterEach(() => page.remove());

  const prevLocks = (navigator as unknown as { locks?: unknown }).locks;
  /** Web Locks with one holder at a time, in order, as a browser has them. */
  function stubLocks() {
    let tail: Promise<unknown> = Promise.resolve();
    Object.defineProperty(navigator, 'locks', {
      configurable: true,
      value: { request: (_name: string, fn: () => Promise<unknown>) => {
        const run = tail.then(fn);
        tail = run.catch(() => undefined);
        return run;
      } },
    });
  }
  afterEach(() => {
    if (prevLocks === undefined) delete (navigator as unknown as { locks?: unknown }).locks;
    else Object.defineProperty(navigator, 'locks', { value: prevLocks, configurable: true });
  });

  it('keep the page inert and have the focus: the running sign-out itself, then "Retry server sign-out"', async () => {
    refreshAnswer = () => res(503);
    render(<AuthOverlay />);
    await advance(1_500);
    let answer!: (r: Response) => void;
    refreshAnswer = () => new Promise((resolve) => { answer = resolve; });
    fireEvent.click(screen.getByTestId('auth-reconnecting-signout'));
    await advance(100);
    expect(screen.getByTestId('mask-signout-pending')).toHaveTextContent('Signing out');
    expect(document.activeElement).toBe(screen.getByTestId('mask-signout-pending'));
    expect(page.hasAttribute('inert')).toBe(true);

    answer(res(503));
    await advance(100);
    expect(screen.getByTestId('mask-signout-partial')).toHaveAccessibleName('Signed out on this device');
    expect(document.activeElement).toBe(screen.getByTestId('mask-signout-retry'));
    expect(page.hasAttribute('inert')).toBe(true);
  });

  it('sign-out does not wait behind a reconnect attempt that hangs, and that attempt does not sign in again', async () => {
    stubLocks();
    refreshAnswer = () => res(503);
    render(<AuthOverlay />);
    await advance(1_500);
    let answer!: (r: Response) => void;
    refreshAnswer = () => new Promise((resolve) => { answer = resolve; });
    fireEvent.click(screen.getByTestId('auth-reconnecting-retry'));
    await advance(100);
    const calls = refreshCount();

    fireEvent.click(screen.getByTestId('auth-reconnecting-signout'));
    await advance(1_500);
    expect(screen.getByTestId('mask-signout-pending')).toBeInTheDocument();
    await advance(700);
    expect(screen.getByTestId('mask-signout-partial')).toBeInTheDocument();
    expect(useAuthStore.getState().isAuthenticated).toBe(false);

    answer(res(200, { tokens: newTokens }));
    await advance(1_000);
    expect(useAuthStore.getState().tokens).toBeNull();
    // The sign-out's own refresh, whose turn has come now, is not sent.
    expect(refreshCount()).toBe(calls);
    expect(screen.getByTestId('mask-signout-partial')).toBeInTheDocument();
  });

  it('a sign-out whose own refresh is under way waits for its answer, past the short wait', async () => {
    stubLocks();
    refreshAnswer = () => res(503);
    render(<AuthOverlay />);
    await advance(1_500);
    let answer!: (r: Response) => void;
    refreshAnswer = () => new Promise((resolve) => { answer = resolve; });
    fireEvent.click(screen.getByTestId('auth-reconnecting-signout'));
    await advance(4_000);
    expect(screen.getByTestId('mask-signout-pending')).toBeInTheDocument();
    answer(res(503));
    await advance(100);
    expect(screen.getByTestId('mask-signout-partial')).toBeInTheDocument();
  });

  it('a refresh of the heartbeat that succeeds ends the reconnect loop at once', async () => {
    refreshAnswer = () => res(503);
    render(<AuthOverlay />);
    await advance(1_500);
    screen.getByTestId('auth-reconnecting-overlay');
    refreshAnswer = () => res(200, { tokens: newTokens });
    await act(async () => { await restoreAccessTokenFromCookieDetailed(); });
    expect(useAuthStore.getState().authReconnectAt).toBeNull();
    const calls = refreshCount();
    await advance(60_000);
    expect(refreshCount()).toBe(calls);
    expect(page.hasAttribute('inert')).toBe(false);
  });
});

describe('reconnecting mask accessibility', () => {
  it('announces only the title, hides the ticking countdown, and gives a static sentence', async () => {
    refreshAnswer = () => res(503);
    render(<AuthOverlay />);
    await advance(1_500);
    const mask = screen.getByTestId('auth-reconnecting-overlay');
    // The box itself is not a live region (it would re-announce every tick).
    expect(mask).not.toHaveAttribute('aria-live');
    const title = screen.getByTestId('auth-reconnecting-title');
    expect(title).toHaveAttribute('aria-live', 'polite');
    expect(title).toHaveTextContent('Reconnecting to the server');
    expect(screen.getByTestId('auth-reconnecting-countdown')).toHaveAttribute('aria-hidden', 'true');
    const sentence = screen.getByTestId('auth-reconnecting-status');
    expect(sentence).toHaveClass('sr-only');
    expect(sentence.textContent).toBe("You're still signed in. We'll keep trying to reconnect.");
    const before = sentence.textContent;
    await advance(3_000);
    expect(screen.getByTestId('auth-reconnecting-status').textContent).toBe(before);
  });

  it('moves focus to Retry now when it appears, and the page underneath is inert', async () => {
    const page = document.createElement('main');
    page.innerHTML = '<button data-testid="page-button">Page</button>';
    document.body.appendChild(page);
    try {
      refreshAnswer = () => res(503);
      const { container } = render(<AuthOverlay />);
      await advance(1_500);
      expect(document.activeElement).toBe(screen.getByTestId('auth-reconnecting-retry'));
      expect(page.hasAttribute('inert')).toBe(true);
      expect(container.closest('[inert]')).toBeNull();

      // Recovery removes the mask and gives the page back.
      refreshAnswer = () => res(200, { tokens: newTokens });
      fireEvent.click(screen.getByTestId('auth-reconnecting-retry'));
      await advance(500);
      expect(screen.queryByTestId('auth-reconnecting-overlay')).not.toBeInTheDocument();
      expect(page.hasAttribute('inert')).toBe(false);
    } finally {
      page.remove();
    }
  });

  it('throttle mask: the page underneath is inert too', async () => {
    const page = document.createElement('main');
    document.body.appendChild(page);
    try {
      refreshAnswer = () => res(429, { retryAfter: 30 }, { 'Retry-After': '30' });
      render(<AuthOverlay />);
      await advance(2_000);
      screen.getByTestId('auth-throttled-overlay');
      expect(page.hasAttribute('inert')).toBe(true);
      expect(document.activeElement).toBe(screen.getByTestId('auth-throttled-retry'));
    } finally {
      page.remove();
    }
  });
});
