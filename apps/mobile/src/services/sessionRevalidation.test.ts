import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// #13507, mobile cold start: the stored session mounts at once and /auth/me
// revalidates it in the background. A refresh with no verdict (503, 429, a
// network failure) keeps the stored credentials and retries with bounded
// backoff plus a manual Retry; it never dispatches logout. A refusal still
// does. Same harness as api.refresh.test.ts: the real request core against
// scripted responses.
const secureValues = new Map<string, string>();
const fetchWithTimeout = vi.fn();
const secureStore = vi.hoisted(() => ({
  getItemAsync: vi.fn(async (key: string) => secureValues.get(key) ?? null),
  setItemAsync: vi.fn(async (key: string, value: string) => { secureValues.set(key, value); }),
  deleteItemAsync: vi.fn(async (key: string) => { secureValues.delete(key); }),
}));
vi.mock('expo-secure-store', () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'device-only',
  getItemAsync: (...args: Parameters<typeof secureStore.getItemAsync>) => secureStore.getItemAsync(...args),
  setItemAsync: (...args: Parameters<typeof secureStore.setItemAsync>) => secureStore.setItemAsync(...args),
  deleteItemAsync: (...args: Parameters<typeof secureStore.deleteItemAsync>) => secureStore.deleteItemAsync(...args),
}));
vi.mock('@sentry/react-native', () => ({ captureMessage: vi.fn(), captureException: vi.fn() }));
vi.mock('./serverConfig', () => ({ getServerUrl: async () => 'https://api.example.test' }));
vi.mock('./installationId', () => ({ getOrCreateInstallationId: vi.fn(async () => 'install-1') }));
vi.mock('./fetchWithTimeout', () => ({ fetchWithTimeout: (...args: unknown[]) => fetchWithTimeout(...args) }));
vi.mock('./csrfToken', () => ({
  CSRF_TOKEN_KEY: 'breeze_csrf_token',
  applyCsrfSignal: vi.fn(async () => undefined),
  forgetCsrfToken: vi.fn(async () => undefined),
  clearCsrfToken: vi.fn(async () => undefined),
  getCsrfHeaderValue: vi.fn(async () => 'csrf'),
  readCsrfCookie: vi.fn(() => ({ kind: 'absent' })),
}));

import { getCurrentUser } from './api';
import { AUTH_TOKEN_KEY, NATIVE_AUTH_BINDING_KEY } from './authSessionKeys';
import { createSessionRevalidator, MAX_AUTOMATIC_REVALIDATION_ATTEMPTS, type RevalidationState } from './sessionRevalidation';

function response(status: number, body: unknown = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

type Script = () => Promise<Response>;
let refreshAnswer: Script;

/** The stored access token has expired: /auth/me answers 401 unless it carries the fresh one. */
function scriptServer() {
  fetchWithTimeout.mockImplementation((url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    const bearer = (init?.headers as Record<string, string>)?.Authorization;
    if (path.endsWith('/auth/refresh')) return refreshAnswer();
    if (path.endsWith('/auth/me')) {
      return Promise.resolve(
        bearer === 'Bearer fresh-token' ? response(200, { user: { id: 'u1', email: 'a@b.c', name: 'A' } }) : response(401, { error: 'Invalid token' }),
      );
    }
    return Promise.resolve(response(404));
  });
}

const refreshBearers = () =>
  fetchWithTimeout.mock.calls
    .filter(([url]) => new URL(url as string).pathname.endsWith('/auth/refresh'))
    .map(([, init]) => ((init as RequestInit).headers as Record<string, string>).Authorization);

let onUser: ReturnType<typeof vi.fn<(user: unknown) => void>>;
let onRefused: ReturnType<typeof vi.fn<() => void>>;
let states: RevalidationState[];

function start() {
  const revalidator = createSessionRevalidator({
    fetchUser: getCurrentUser,
    onUser,
    onRefused,
    onState: (s) => states.push(s),
  });
  revalidator.start();
  return revalidator;
}

beforeEach(() => {
  vi.useFakeTimers();
  secureValues.clear();
  secureValues.set(AUTH_TOKEN_KEY, 'stale-token');
  secureValues.set(NATIVE_AUTH_BINDING_KEY, 'binding-1');
  fetchWithTimeout.mockReset();
  secureStore.deleteItemAsync.mockClear();
  onUser = vi.fn();
  onRefused = vi.fn();
  states = [];
  scriptServer();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('cold start revalidation when refresh gives no verdict (#13507)', () => {
  it.each([
    ['503', () => Promise.resolve(response(503, { error: 'Service temporarily unavailable' }))],
    ['429', () => Promise.resolve(response(429, { error: 'Too many refresh attempts.' }))],
    ['network failure', () => Promise.reject(new TypeError('Network request failed'))],
  ])('a sustained %s retries with capped backoff, keeps credentials, never logs out, and recovers', async (_label, failing) => {
    let down = true;
    refreshAnswer = () => (down ? failing() : Promise.resolve(response(200, { tokens: { accessToken: 'fresh-token' } })));
    const revalidator = start();

    await vi.advanceTimersByTimeAsync(0);
    expect(refreshBearers()).toHaveLength(1);
    expect(states.at(-1)).toMatchObject({ status: 'retrying', attempt: 1 });

    // Automatic attempts wait 1s, 2s, 4s, 8s, 16s, 30s (cap), then stop and
    // wait for the person: bounded.
    const waits = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000];
    expect(waits).toHaveLength(MAX_AUTOMATIC_REVALIDATION_ATTEMPTS - 1);
    for (const [i, ms] of waits.entries()) {
      await vi.advanceTimersByTimeAsync(ms - 1);
      expect(refreshBearers()).toHaveLength(i + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(refreshBearers()).toHaveLength(i + 2);
    }
    expect(states.at(-1)).toEqual({ status: 'paused' });
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(refreshBearers()).toHaveLength(MAX_AUTOMATIC_REVALIDATION_ATTEMPTS);

    expect(onRefused).not.toHaveBeenCalled();
    expect(onUser).not.toHaveBeenCalled();
    expect(secureValues.get(AUTH_TOKEN_KEY)).toBe('stale-token');
    // The device binding that pairs with the refresh credential stays too.
    expect(secureValues.get(NATIVE_AUTH_BINDING_KEY)).toBe('binding-1');
    expect(secureStore.deleteItemAsync).not.toHaveBeenCalled();

    // Manual Retry after recovery: the same stored token refreshes and the user loads.
    down = false;
    revalidator.retryNow();
    await vi.advanceTimersByTimeAsync(0);
    expect(onUser).toHaveBeenCalledWith(expect.objectContaining({ id: 'u1' }));
    expect(onRefused).not.toHaveBeenCalled();
    expect(states.at(-1)).toEqual({ status: 'ok' });
    expect(refreshBearers()).toEqual(Array(MAX_AUTOMATIC_REVALIDATION_ATTEMPTS + 1).fill('Bearer stale-token'));
    expect(secureValues.get(AUTH_TOKEN_KEY)).toBe('fresh-token');
  });

  it('recovers on a scheduled attempt without the person doing anything', async () => {
    let down = true;
    refreshAnswer = () => (down ? Promise.resolve(response(503)) : Promise.resolve(response(200, { tokens: { accessToken: 'fresh-token' } })));
    start();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(refreshBearers()).toHaveLength(2);
    down = false;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(onUser).toHaveBeenCalledTimes(1);
    expect(states.at(-1)).toEqual({ status: 'ok' });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(refreshBearers()).toHaveLength(3);
  });

  it('a 401 from refresh still logs out, once, with no retries', async () => {
    refreshAnswer = () => Promise.resolve(response(401, { error: 'Invalid refresh token' }));
    start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onRefused).toHaveBeenCalledTimes(1);
    expect(refreshBearers()).toHaveLength(1);
  });

  it('a 409 from refresh logs out (a sign-out won)', async () => {
    refreshAnswer = () => Promise.resolve(response(409, { error: 'Authentication issuance unavailable' }));
    start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onRefused).toHaveBeenCalledTimes(1);
    expect(refreshBearers()).toHaveLength(1);
  });

  it('a 401 after a no-verdict retry still logs out', async () => {
    let status = 503;
    refreshAnswer = () => Promise.resolve(response(status, { error: 'x' }));
    start();
    await vi.advanceTimersByTimeAsync(0);
    expect(onRefused).not.toHaveBeenCalled();
    status = 401;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onRefused).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(refreshBearers()).toHaveLength(2);
  });

  it('stop() cancels a pending attempt (sign-out while retrying)', async () => {
    refreshAnswer = () => Promise.resolve(response(503));
    const revalidator = start();
    await vi.advanceTimersByTimeAsync(0);
    revalidator.stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(refreshBearers()).toHaveLength(1);
    expect(onRefused).not.toHaveBeenCalled();
  });
});

describe('the banner follows reality (#13507)', () => {
  it('returning to the foreground while paused tries again at once', async () => {
    let down = true;
    refreshAnswer = () => (down ? Promise.resolve(response(503)) : Promise.resolve(response(200, { tokens: { accessToken: 'fresh-token' } })));
    const revalidator = start();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(states.at(-1)).toEqual({ status: 'paused' });
    const before = refreshBearers().length;

    down = false;
    revalidator.onAppActive();
    await vi.advanceTimersByTimeAsync(0);
    expect(refreshBearers()).toHaveLength(before + 1);
    expect(states.at(-1)).toEqual({ status: 'ok' });
    expect(onUser).toHaveBeenCalledTimes(1);
  });

  it('returning to the foreground while retrying tries at once instead of waiting', async () => {
    refreshAnswer = () => Promise.resolve(response(503));
    const revalidator = start();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(refreshBearers()).toHaveLength(3);
    expect(states.at(-1)).toMatchObject({ status: 'retrying', attempt: 3 });
    revalidator.onAppActive();
    await vi.advanceTimersByTimeAsync(0);
    expect(refreshBearers()).toHaveLength(4);
  });

  it('returning to the foreground does nothing when the session was confirmed', async () => {
    refreshAnswer = () => Promise.resolve(response(200, { tokens: { accessToken: 'fresh-token' } }));
    const revalidator = start();
    await vi.advanceTimersByTimeAsync(0);
    expect(states.at(-1)).toEqual({ status: 'ok' });
    const calls = fetchWithTimeout.mock.calls.length;
    revalidator.onAppActive();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(fetchWithTimeout.mock.calls.length).toBe(calls);
  });

  it('a refresh elsewhere that succeeds clears the banner and cancels the schedule', async () => {
    refreshAnswer = () => Promise.resolve(response(503));
    const revalidator = start();
    await vi.advanceTimersByTimeAsync(0);
    expect(states.at(-1)).toMatchObject({ status: 'retrying' });
    revalidator.noteRefreshed();
    expect(states.at(-1)).toEqual({ status: 'ok' });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(refreshBearers()).toHaveLength(1);
    // Nothing to do once confirmed or stopped.
    const n = states.length;
    revalidator.noteRefreshed();
    expect(states.length).toBe(n);
  });
});
