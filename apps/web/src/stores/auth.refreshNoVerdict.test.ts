import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Tokens, User } from './auth';
import {
  AuthRefreshUnavailableError,
  AuthSessionExpiredError,
  AuthThrottledError,
  fetchWithAuth,
  retrySessionReconnectNow,
  stopSessionReconnect,
  useAuthStore,
} from './auth';

// #13507: a refresh that answers 503 or 429, or fails at the network level,
// gave no verdict. The session and its cookie stay, the failed operation is
// surfaced as temporary, and a later attempt presents the same cookie. Only a
// definitive answer (401/403) ends the session.

vi.mock('@/lib/authBinding', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/authBinding')>()),
  ensureBrowserAuthBinding: vi.fn(async () => {}),
}));

const baseUser: User = { id: 'user-1', email: 'user@example.com', name: 'User One', mfaEnabled: false };
const oldTokens: Tokens = { accessToken: 'access-old', expiresInSeconds: 3600 };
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

/**
 * `/auth/refresh` answers from `refresh()`; every other request answers 401
 * unless it carries the new access token.
 */
function stubFetch(refresh: () => Response | Promise<Response>) {
  const fetchMock = vi.fn(async (url: unknown, init?: RequestInit) => {
    if (isRefresh(url)) return refresh();
    const auth = new Headers(init?.headers).get('Authorization');
    return auth === `Bearer ${newTokens.accessToken}` ? res(200, { data: 'ok' }) : res(401, { error: 'expired' });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const refreshCalls = (fetchMock: ReturnType<typeof vi.fn>) =>
  fetchMock.mock.calls.filter(([url]) => isRefresh(url));

function mockLocation(pathname: string) {
  const original = window.location;
  const replace = vi.fn();
  const reload = vi.fn();
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { pathname, search: '', hash: '', replace, reload },
  });
  return { replace, reload, restore: () => Object.defineProperty(window, 'location', { configurable: true, value: original }) };
}

function setVisibility(state: 'visible' | 'hidden') {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
  document.dispatchEvent(new Event('visibilitychange'));
}

let loc: ReturnType<typeof mockLocation>;

beforeEach(() => {
  vi.useFakeTimers();
  // No jitter, so schedules are exact; jitter bounds are tested in lib/refreshVerdict.
  vi.spyOn(Math, 'random').mockReturnValue(0);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  document.cookie = 'breeze_csrf_token=csrf-test-token; path=/';
  setVisibility('visible');
  useAuthStore.getState().login(baseUser, oldTokens);
  useAuthStore.setState({ sessionExpiredReason: null });
  loc = mockLocation('/devices');
});

afterEach(async () => {
  stopSessionReconnect();
  // Let any refresh still inside its bounded retries settle, so no in-flight
  // refresh leaks into the next test.
  await vi.advanceTimersByTimeAsync(120_000);
  loc.restore();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function expectStillSignedIn(accessToken: string | null) {
  const s = useAuthStore.getState();
  expect(s.isAuthenticated).toBe(true);
  expect(s.user?.id).toBe(baseUser.id);
  expect(s.tokens?.accessToken ?? null).toBe(accessToken);
  expect(s.sessionExpiredReason).toBeNull();
  expect(loc.replace).not.toHaveBeenCalled();
}

/** Every refresh presents the same credential: the cookie jar and the same CSRF echo. */
function expectSameCredential(fetchMock: ReturnType<typeof vi.fn>) {
  const calls = refreshCalls(fetchMock);
  expect(calls.length).toBeGreaterThan(1);
  for (const [, init] of calls) {
    expect((init as RequestInit).credentials).toBe('include');
    expect(new Headers((init as RequestInit).headers).get('x-breeze-csrf')).toBe('csrf-test-token');
  }
  // Nothing on the client cleared the CSRF cookie that pairs with the refresh cookie.
  expect(document.cookie).toContain('breeze_csrf_token=csrf-test-token');
}

describe('foreground request: refresh gives no verdict (#13507)', () => {
  it.each([
    ['503', () => res(503, { error: 'Service temporarily unavailable' }, { 'Retry-After': '1' })],
    ['network failure', () => Promise.reject(new TypeError('Failed to fetch'))],
  ])('a sustained %s fails the request as temporary, keeps the session, and the next request recovers', async (_label, failing) => {
    let down = true;
    const fetchMock = stubFetch(() => (down ? failing() : res(200, { tokens: newTokens })));

    const first = fetchWithAuth('/devices').catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(5_000);
    const err = await first;

    expect(err).toBeInstanceOf(AuthRefreshUnavailableError);
    expect(err).not.toBeInstanceOf(AuthSessionExpiredError);
    expect((err as AuthRefreshUnavailableError).status).toBe(503);
    // Bounded: the first attempt plus two retries.
    expect(refreshCalls(fetchMock)).toHaveLength(3);
    expectStillSignedIn(oldTokens.accessToken);

    // The next request tries the refresh again, still failing: still bounded.
    const second = fetchWithAuth('/devices').catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await second).toBeInstanceOf(AuthRefreshUnavailableError);
    expect(refreshCalls(fetchMock)).toHaveLength(6);
    expectStillSignedIn(oldTokens.accessToken);

    // Recovery: the same credential refreshes and the request succeeds.
    down = false;
    const third = fetchWithAuth('/devices');
    await vi.advanceTimersByTimeAsync(1_000);
    const ok = await third;
    expect(ok.status).toBe(200);
    expect(refreshCalls(fetchMock)).toHaveLength(7);
    expectStillSignedIn(newTokens.accessToken);
    expectSameCredential(fetchMock);
  });

  it('a sustained 429 fails the request as throttled, keeps the session, and the next request recovers', async () => {
    let down = true;
    const fetchMock = stubFetch(() =>
      down ? res(429, { retryAfter: 1 }, { 'Retry-After': '1' }) : res(200, { tokens: newTokens }),
    );

    const first = fetchWithAuth('/devices').catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await first).toBeInstanceOf(AuthThrottledError);
    // One wait: the first attempt and one after the server's window.
    expect(refreshCalls(fetchMock)).toHaveLength(2);
    expectStillSignedIn(oldTokens.accessToken);

    down = false;
    const next = fetchWithAuth('/devices');
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await next).status).toBe(200);
    expect(refreshCalls(fetchMock)).toHaveLength(3);
    expectStillSignedIn(newTokens.accessToken);
    expectSameCredential(fetchMock);
  });

  it('a 409 sustained past the retry ladder ends the session (a sign-out won)', async () => {
    const fetchMock = stubFetch(() => res(409, { error: 'Authentication issuance unavailable' }));
    const pending = fetchWithAuth('/devices');
    await vi.advanceTimersByTimeAsync(5_000);
    await pending;
    // Attempt + raced retry, three passes: the same six requests as before.
    expect(refreshCalls(fetchMock)).toHaveLength(6);
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(useAuthStore.getState().authReconnectAt).toBeNull();
    expect(loc.replace).toHaveBeenCalledWith(expect.stringContaining('reason=session-expired'));
  });

  it('a 401 from refresh still ends the session', async () => {
    const fetchMock = stubFetch(() => res(401, { error: 'Invalid refresh token' }));
    const pending = fetchWithAuth('/devices');
    await vi.advanceTimersByTimeAsync(1_000);
    await pending;
    expect(refreshCalls(fetchMock)).toHaveLength(1);
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(loc.replace).toHaveBeenCalledWith(expect.stringContaining('reason=session-expired'));
  });
});

describe('boot / reload: refresh gives no verdict (#13507)', () => {
  beforeEach(() => {
    // A reload: the persisted session survives, the in-memory access token does not.
    useAuthStore.getState().setTokens(null);
  });

  it('a sustained 503 reconnects with capped backoff, never redirects, and continues on recovery', async () => {
    let down = true;
    const refreshTimes: number[] = [];
    const fetchMock = stubFetch(() => {
      refreshTimes.push(Date.now());
      return down ? res(503, { error: 'Service temporarily unavailable' }) : res(200, { tokens: newTokens });
    });

    const boot = fetchWithAuth('/devices').catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await boot).toBeInstanceOf(AuthRefreshUnavailableError);
    expect(refreshCalls(fetchMock)).toHaveLength(3);
    expectStillSignedIn(null);
    expect(useAuthStore.getState().authReconnectAt).not.toBeNull();

    // Each reconnect attempt is one bounded refresh: three requests, the last
    // 900ms after the first. The next attempt waits 1s, 2s, 4s, 8s, 16s, then
    // 24s (the base cap; with jitter at most 30s) after that.
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    const starts = refreshTimes.filter((_, i) => i % 3 === 0);
    const gaps = starts.slice(1).map((t, i) => t - starts[i]!);
    expect(gaps.slice(0, 8)).toEqual([1_900, 2_900, 4_900, 8_900, 16_900, 24_900, 24_900, 24_900]);
    expect(gaps.every((g) => g <= 24_900)).toBe(true);
    // Bounded: eleven minutes of outage is 31 attempts counting the boot
    // (93 requests), not hundreds.
    expect(starts).toHaveLength(31);
    expect(refreshCalls(fetchMock)).toHaveLength(93);
    expectStillSignedIn(null);
    expect(useAuthStore.getState().authReconnectAt).not.toBeNull();

    down = false;
    await vi.advanceTimersByTimeAsync(30_000);
    expectStillSignedIn(newTokens.accessToken);
    expect(useAuthStore.getState().authReconnectAt).toBeNull();
    const total = refreshCalls(fetchMock).length;
    await vi.advanceTimersByTimeAsync(300_000);
    expect(refreshCalls(fetchMock)).toHaveLength(total);
    expectSameCredential(fetchMock);
  });

  it('pauses while the tab is hidden and resumes on visibility', async () => {
    let down = true;
    const fetchMock = stubFetch(() => (down ? res(503) : res(200, { tokens: newTokens })));

    void fetchWithAuth('/devices').catch(() => {});
    await vi.advanceTimersByTimeAsync(1_000);
    expect(refreshCalls(fetchMock)).toHaveLength(3);

    setVisibility('hidden');
    await vi.advanceTimersByTimeAsync(600_000);
    expect(refreshCalls(fetchMock)).toHaveLength(3);
    expectStillSignedIn(null);

    down = false;
    setVisibility('visible');
    await vi.advanceTimersByTimeAsync(0);
    expect(refreshCalls(fetchMock)).toHaveLength(4);
    expectStillSignedIn(newTokens.accessToken);
    expect(useAuthStore.getState().authReconnectAt).toBeNull();
  });

  it('Retry now attempts at once', async () => {
    let down = true;
    const fetchMock = stubFetch(() => (down ? res(503) : res(200, { tokens: newTokens })));
    void fetchWithAuth('/devices').catch(() => {});
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(3_000); // two scheduled attempts
    const before = refreshCalls(fetchMock).length;

    down = false;
    retrySessionReconnectNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(refreshCalls(fetchMock)).toHaveLength(before + 1);
    expectStillSignedIn(newTokens.accessToken);
  });

  it('a 401 during reconnect ends the session', async () => {
    let status = 503;
    const fetchMock = stubFetch(() => res(status, { error: 'x' }));
    void fetchWithAuth('/devices').catch(() => {});
    await vi.advanceTimersByTimeAsync(1_000);
    expect(useAuthStore.getState().authReconnectAt).not.toBeNull();

    status = 401;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(refreshCalls(fetchMock)).toHaveLength(4);
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(useAuthStore.getState().authReconnectAt).toBeNull();
    expect(loc.replace).toHaveBeenCalledWith(expect.stringContaining('reason=session-expired'));
    // Stops: no further attempts after the verdict.
    await vi.advanceTimersByTimeAsync(120_000);
    expect(refreshCalls(fetchMock)).toHaveLength(4);
  });

  it('a 429 during boot keeps the session and recovers (throttle wait, then reload)', async () => {
    let down = true;
    const fetchMock = stubFetch(() =>
      down ? res(429, { retryAfter: 1 }, { 'Retry-After': '1' }) : res(200, { tokens: newTokens }),
    );
    const boot = fetchWithAuth('/devices').catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await boot).toBeInstanceOf(AuthThrottledError);
    expect(refreshCalls(fetchMock)).toHaveLength(2);
    expectStillSignedIn(null);
    expect(useAuthStore.getState().authThrottledUntil).not.toBeNull();

    // Recovery on the next attempt with the same credential.
    down = false;
    const next = fetchWithAuth('/devices');
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await next).status).toBe(200);
    expectStillSignedIn(newTokens.accessToken);
    expect(useAuthStore.getState().authThrottledUntil).toBeNull();
    expectSameCredential(fetchMock);
  });

  it('a 401 during boot still ends the session', async () => {
    const fetchMock = stubFetch(() => res(401, { error: 'Invalid refresh token' }));
    const boot = fetchWithAuth('/devices').catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await boot).toBeInstanceOf(AuthSessionExpiredError);
    expect(refreshCalls(fetchMock)).toHaveLength(1);
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(useAuthStore.getState().authReconnectAt).toBeNull();
    expect(loc.replace).toHaveBeenCalledWith(expect.stringContaining('reason=session-expired'));
  });

  it('signing out stops reconnecting', async () => {
    const fetchMock = stubFetch(() => res(503));
    void fetchWithAuth('/devices').catch(() => {});
    await vi.advanceTimersByTimeAsync(1_000);
    useAuthStore.getState().logout();
    expect(useAuthStore.getState().authReconnectAt).toBeNull();
    const n = refreshCalls(fetchMock).length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(refreshCalls(fetchMock)).toHaveLength(n);
  });
});

describe('one schedule while refresh gives no verdict (#13507)', () => {
  it('pollers with an expired token in memory refresh on the backoff schedule, not per poll', async () => {
    const refreshTimes: number[] = [];
    const fetchMock = stubFetch(() => {
      refreshTimes.push(Date.now());
      return res(503, { error: 'Service temporarily unavailable' });
    });
    const t0 = Date.now();
    const errors: unknown[] = [];
    // A page polling every 5s for two minutes: 25 polls.
    for (let poll = 0; poll <= 24; poll += 1) {
      errors.push(await Promise.all([
        fetchWithAuth('/devices').catch((e: unknown) => e),
        vi.advanceTimersByTimeAsync(5_000),
      ]).then(([e]) => e));
    }
    expect(errors).toHaveLength(25);
    for (const e of errors) expect(e).toBeInstanceOf(AuthRefreshUnavailableError);
    // Attempts (3 requests each) start only once each window has closed:
    // windows of 1s, 2s, 4s, 8s, 16s, 24s, 24s after each attempt ends.
    const starts = refreshTimes.filter((_, i) => i % 3 === 0).map((t) => (t - t0) / 1_000);
    expect(starts).toEqual([0, 5, 10, 15, 25, 45, 70, 95, 120]);
    expect(refreshCalls(fetchMock)).toHaveLength(27);
    expectStillSignedIn(oldTokens.accessToken);
    expect(useAuthStore.getState().authReconnectAt).toBeNull();
  });

  it('a successful refresh closes the window: the next 401 refreshes at once', async () => {
    let down = true;
    const fetchMock = stubFetch(() => (down ? res(503) : res(200, { tokens: newTokens })));
    const first = fetchWithAuth('/devices').catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await first).toBeInstanceOf(AuthRefreshUnavailableError);
    expect(refreshCalls(fetchMock)).toHaveLength(3);
    // Inside the window: no refresh at all.
    const inWindow = fetchWithAuth('/devices').catch((e: unknown) => e);
    await vi.advanceTimersByTimeAsync(0);
    expect(await inWindow).toBeInstanceOf(AuthRefreshUnavailableError);
    expect(refreshCalls(fetchMock)).toHaveLength(3);

    down = false;
    await vi.advanceTimersByTimeAsync(1_000);
    const ok = fetchWithAuth('/devices');
    await vi.advanceTimersByTimeAsync(0);
    expect((await ok).status).toBe(200);
    expect(refreshCalls(fetchMock)).toHaveLength(4);
    expectStillSignedIn(newTokens.accessToken);
  });

  it('while reconnecting, concurrent requests make no refresh calls of their own', async () => {
    useAuthStore.getState().setTokens(null);
    const fetchMock = stubFetch(() => res(503));
    void fetchWithAuth('/devices').catch(() => {});
    await vi.advanceTimersByTimeAsync(950);
    expect(refreshCalls(fetchMock)).toHaveLength(3);
    expect(useAuthStore.getState().authReconnectAt).not.toBeNull();

    const results = await Promise.all(
      Array.from({ length: 10 }, (_, i) => fetchWithAuth(`/poll/${i}`).catch((e: unknown) => e)),
    );
    for (const r of results) expect(r).toBeInstanceOf(AuthRefreshUnavailableError);
    expect(refreshCalls(fetchMock)).toHaveLength(3);
    // Nor a request without a bearer.
    expect(fetchMock.mock.calls.filter(([url]) => !isRefresh(url))).toHaveLength(0);
    // The loop alone owns the next attempt, 1s after the first ended.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(refreshCalls(fetchMock)).toHaveLength(4);
  });
});
