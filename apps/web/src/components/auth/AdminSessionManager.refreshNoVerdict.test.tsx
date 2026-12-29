import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// #13507: the heartbeat keeps the session while POST /auth/refresh gives no
// verdict (503, 429), retries on its own cadence with the same cookie, and
// recovers. A 401 from refresh still ends the session. Real auth store; only
// the network is scripted.

vi.mock('@/lib/authBinding', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/authBinding')>()),
  ensureBrowserAuthBinding: vi.fn(async () => {}),
}));
vi.mock('../../lib/authScope', () => ({ getJwtClaims: () => ({ scope: 'partner', orgId: null }) }));
vi.mock('../../stores/orgStore', () => ({
  useOrgStore: (selector: (s: { currentOrgId: string }) => unknown) => selector({ currentOrgId: 'org-1' }),
}));

import AdminSessionManager from './AdminSessionManager';
import { useAuthStore, type Tokens, type User } from '../../stores/auth';

const user = { id: 'user-1', email: 'user@example.com', name: 'User One', mfaEnabled: false } as User;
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
let refreshAnswer: () => Response;
let fetchMock: ReturnType<typeof vi.fn>;
const refreshCalls = () => fetchMock.mock.calls.filter(([url]) => isRefresh(url));

const originalLocation = window.location;
let replace: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  localStorage.clear();
  document.cookie = 'breeze_csrf_token=csrf-test-token; path=/';
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
  replace = vi.fn();
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { pathname: '/devices', search: '', hash: '', href: '/devices', replace, assign: vi.fn(), reload: vi.fn() },
  });
  fetchMock = vi.fn(async (url: unknown) =>
    isRefresh(url) ? refreshAnswer() : res(200, { effective: { security: { sessionTimeout: 720 } }, locked: [] }),
  );
  vi.stubGlobal('fetch', fetchMock);
  useAuthStore.getState().login(user, oldTokens);
  useAuthStore.setState({ sessionExpiredReason: null });
});

afterEach(async () => {
  await act(async () => { await vi.advanceTimersByTimeAsync(120_000); });
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
  Object.defineProperty(window, 'location', { configurable: true, value: originalLocation });
  useAuthStore.setState({ isAuthenticated: false, tokens: null, user: null });
});

async function advance(ms: number) {
  const step = 1_000;
  for (let done = 0; done < ms; done += step) {
    await act(async () => { await vi.advanceTimersByTimeAsync(Math.min(step, ms - done)); });
  }
}

/** Heartbeat ticks (one refresh attempt each) seen so far: groups of requests. */
function attemptsOf(perAttempt: number) {
  return refreshCalls().length / perAttempt;
}

function expectSignedInWith(accessToken: string) {
  const s = useAuthStore.getState();
  expect(s.isAuthenticated).toBe(true);
  expect(s.tokens?.accessToken).toBe(accessToken);
  expect(s.sessionExpiredReason).toBeNull();
  expect(replace).not.toHaveBeenCalled();
}

function expectSameCredential() {
  for (const [, init] of refreshCalls()) {
    expect((init as RequestInit).credentials).toBe('include');
    expect(new Headers((init as RequestInit).headers).get('x-breeze-csrf')).toBe('csrf-test-token');
  }
}

describe('AdminSessionManager heartbeat when refresh gives no verdict (#13507)', () => {
  it('a sustained 503 keeps the session, retries once per 30s tick (bounded), and recovers', async () => {
    let down = true;
    refreshAnswer = () => (down ? res(503, { error: 'Service temporarily unavailable' }) : res(200, { tokens: newTokens }));
    render(<AdminSessionManager />);
    await advance(2_000);
    const afterMount = refreshCalls().length;
    // Each attempt is one bounded refresh: three requests.
    expect(afterMount % 3).toBe(0);
    expect(afterMount).toBeGreaterThanOrEqual(3);

    // Five minutes of outage: one attempt per 30s heartbeat tick, no more.
    await advance(300_000);
    expect(attemptsOf(3) - afterMount / 3).toBe(10);
    expectSignedInWith(oldTokens.accessToken);

    down = false;
    await advance(30_000);
    expectSignedInWith(newTokens.accessToken);
    // Recovered: the next refresh waits out the five-minute interval.
    const settled = refreshCalls().length;
    await advance(240_000);
    expect(refreshCalls()).toHaveLength(settled);
    expectSameCredential();
  });

  it('a sustained 429 keeps the session and recovers', async () => {
    let down = true;
    refreshAnswer = () => (down ? res(429, { retryAfter: 1 }, { 'Retry-After': '1' }) : res(200, { tokens: newTokens }));
    render(<AdminSessionManager />);
    await advance(300_000);
    expectSignedInWith(oldTokens.accessToken);
    // Bounded: two requests per tick at most (one wait), ten ticks.
    expect(refreshCalls().length).toBeLessThanOrEqual(2 * 12);

    down = false;
    await advance(60_000);
    expectSignedInWith(newTokens.accessToken);
    expectSameCredential();
  });

  it('a 401 from refresh still ends the session', async () => {
    refreshAnswer = () => res(401, { error: 'Invalid refresh token' });
    render(<AdminSessionManager />);
    await advance(2_000);
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(replace).toHaveBeenCalledWith(expect.stringContaining('reason=session-expired'));
    const n = refreshCalls().length;
    await advance(300_000);
    expect(refreshCalls()).toHaveLength(n);
  });
});
