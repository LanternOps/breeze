import { beforeEach, describe, expect, it, vi } from 'vitest';

// Same harness as api.refresh.test.ts: the real request core and refresher run
// against scripted responses.
const secureValues = new Map<string, string>();
const fetchWithTimeout = vi.fn();
vi.mock('expo-secure-store', () => ({
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'device-only',
  getItemAsync: vi.fn(async (key: string) => secureValues.get(key) ?? null),
  setItemAsync: vi.fn(async (key: string, value: string) => { secureValues.set(key, value); }),
  deleteItemAsync: vi.fn(async (key: string) => { secureValues.delete(key); }),
}));
vi.mock('@sentry/react-native', () => ({ captureMessage: vi.fn(), captureException: vi.fn() }));
vi.mock('./serverConfig', () => ({ getServerUrl: async () => 'https://api.example.test' }));
vi.mock('./installationId', () => ({ getOrCreateInstallationId: vi.fn(async () => 'install-1') }));
vi.mock('./fetchWithTimeout', () => ({
  fetchWithTimeout: (...args: unknown[]) => fetchWithTimeout(...args),
}));
vi.mock('./csrfToken', () => ({
  CSRF_TOKEN_KEY: 'breeze_csrf_token',
  applyCsrfSignal: vi.fn(async () => undefined),
  forgetCsrfToken: vi.fn(async () => undefined),
  clearCsrfToken: vi.fn(async () => undefined),
  getCsrfHeaderValue: vi.fn(async () => 'csrf'),
  readCsrfCookie: vi.fn(() => ({ kind: 'absent' })),
}));

import { changePassword, coreRequest, onDeviceBlocked, onSessionEnded } from './api';
import { fetchWithAuthRefresh } from './authedFetch';
import { AUTH_TOKEN_KEY } from './authSessionKeys';
import { advanceSessionGeneration } from './sessionGeneration';

function response(status: number, body: unknown = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** Every request but the refresh answers 401; the refresh answers as given. */
function expiredSession(refresh: () => Promise<Response>) {
  fetchWithTimeout.mockImplementation((url: string) =>
    new URL(url).pathname.endsWith('/auth/refresh')
      ? refresh()
      : Promise.resolve(response(401, { error: 'Invalid or expired token' })));
}

let seen: string[];
beforeEach(() => {
  secureValues.clear();
  secureValues.set(AUTH_TOKEN_KEY, 'stale-token');
  fetchWithTimeout.mockReset();
  seen = [];
  const off = onSessionEnded((reason) => { seen.push(reason); });
  return off;
});

describe('a refused session is announced', () => {
  it.each([401, 403])('when the refresh answers %i', async (status) => {
    expiredSession(async () => response(status, { error: 'Invalid refresh token' }));
    await expect(coreRequest('/devices')).rejects.toMatchObject({ statusCode: 401 });
    expect(seen).toEqual(['session_ended']);
  });

  it('once for several requests that share one refresh', async () => {
    let answer!: (r: Response) => void;
    expiredSession(() => new Promise((resolve) => { answer = resolve; }));
    const all = Promise.allSettled([coreRequest('/devices'), coreRequest('/alerts')]);
    await vi.waitFor(() => expect(fetchWithTimeout).toHaveBeenCalledTimes(3));
    answer(response(401, { error: 'Invalid refresh token' }));
    await all;
    expect(seen).toEqual(['session_ended']);
  });

  it('for the services that build their own request', async () => {
    expiredSession(async () => response(401, { error: 'Invalid refresh token' }));
    const res = await fetchWithAuthRefresh('https://api.example.test/api/v1/search', {
      headers: { Authorization: 'Bearer stale-token' },
    });
    expect(res.status).toBe(401);
    expect(seen).toEqual(['session_ended']);
  });
});

describe('a session that was not refused is kept', () => {
  it.each([
    ['503', async () => response(503)],
    ['429', async () => response(429)],
    ['409', async () => response(409)],
    ['400', async () => response(400)],
    ['no answer', async () => { throw new TypeError('Network request failed'); }],
    // The address is refused, not the session: the server keeps it.
    ['an address outside the allowlist', async () => response(403, { code: 'ip_not_allowed', error: 'Access denied from this IP address' })],
  ])('%s', async (_label, refresh) => {
    expiredSession(refresh);
    await expect(coreRequest('/devices')).rejects.toBeDefined();
    expect(seen).toEqual([]);
    expect(secureValues.get(AUTH_TOKEN_KEY)).toBe('stale-token');
  });

  // The code and the sentence of the refresh, with the 401 of the request: the
  // offline outboxes drop an entry on a 403 and keep it on a 401.
  it('an address outside the allowlist is named, also to requests that share the refresh', async () => {
    expiredSession(async () => response(403, { code: 'ip_not_allowed', error: 'Access denied from this IP address' }));
    const both = await Promise.allSettled([coreRequest('/devices'), coreRequest('/alerts')]);
    for (const one of both) {
      expect(one).toMatchObject({
        reason: { code: 'ip_not_allowed', message: 'Access denied from this IP address', statusCode: 401 },
      });
    }
    // The next refresh speaks for itself.
    expiredSession(async () => response(409));
    await expect(coreRequest('/devices')).rejects.toMatchObject({ message: 'Invalid or expired token', statusCode: 401 });
  });

  it('a lost refresh race is temporary, not a refusal', async () => {
    expiredSession(async () => response(401, { error: 'Refresh already in progress', reason: 'refresh_raced' }));
    await expect(coreRequest('/devices')).rejects.toMatchObject({ statusCode: 503, code: 'session_refresh_unavailable' });
    expect(seen).toEqual([]);
  });

  it('a 401 that follows a successful refresh is the answer of that request only', async () => {
    expiredSession(async () => response(200, { tokens: { accessToken: 'fresh-token' } }));
    await expect(coreRequest('/devices')).rejects.toMatchObject({ statusCode: 401 });
    expect(seen).toEqual([]);
  });

  it('a wrong password at sign-in', async () => {
    fetchWithTimeout.mockResolvedValue(response(401, { error: 'Invalid email or password' }));
    await expect(coreRequest('/auth/login', { method: 'POST', body: '{}' })).rejects.toBeDefined();
    expect(seen).toEqual([]);
  });

  it('an old refusal never ends a session that started later', async () => {
    let answer!: (r: Response) => void;
    expiredSession(() => new Promise((resolve) => { answer = resolve; }));
    const old = coreRequest('/devices');
    await vi.waitFor(() => expect(fetchWithTimeout).toHaveBeenCalledTimes(2));
    advanceSessionGeneration();
    answer(response(401, { error: 'Invalid refresh token' }));
    await expect(old).rejects.toMatchObject({
      code: 'session_superseded',
      // A screen that is still open shows this message as it is.
      message: 'Your session has ended. Sign in again.',
    });
    expect(seen).toEqual([]);
  });

  it('a blocked device is announced as blocked, not as an ended session', async () => {
    const blocked: Array<string | null> = [];
    const off = onDeviceBlocked((reason) => { blocked.push(reason); });
    expiredSession(async () => response(403, { code: 'device_blocked', reason: null }));
    await expect(coreRequest('/devices')).rejects.toBeDefined();
    off();
    expect(blocked).toEqual([null]);
    expect(seen).toEqual([]);
  });
});

describe('a password change ends the session with its own reason', () => {
  /** change-password answers when told to; everything else is refused. */
  function changing() {
    let answer!: (r: Response) => void;
    fetchWithTimeout.mockImplementation((url: string) =>
      new URL(url).pathname.endsWith('/auth/change-password')
        ? new Promise((resolve) => { answer = resolve; })
        : Promise.resolve(response(401, { error: 'Invalid or expired token' })));
    return { answer: (r: Response) => answer(r) };
  }
  const called = () => vi.waitFor(() => expect(fetchWithTimeout).toHaveBeenCalled());

  it('at once, without waiting for the next request', async () => {
    fetchWithTimeout.mockResolvedValueOnce(response(200, { success: true }));
    await changePassword('old', 'new');
    expect(seen).toEqual(['password_changed']);
    expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
  });

  it('not when the server refused the change', async () => {
    fetchWithTimeout.mockResolvedValueOnce(response(400, { error: 'Current password is incorrect' }));
    await expect(changePassword('bad', 'new')).rejects.toMatchObject({ statusCode: 400 });
    expect(seen).toEqual([]);
  });

  it('a background request refused before the answer arrives does not take the reason', async () => {
    const { answer } = changing();
    const change = changePassword('old', 'new');
    await called();
    await expect(coreRequest('/alerts')).rejects.toBeDefined();
    expect(seen).toEqual([]);
    answer(response(200, { success: true }));
    await change;
    expect(seen).toEqual(['password_changed']);
  });

  it('but a refusal held meanwhile counts when the change fails', async () => {
    const { answer } = changing();
    const change = changePassword('old', 'new');
    await called();
    await expect(coreRequest('/alerts')).rejects.toBeDefined();
    answer(response(500, { error: 'Something went wrong' }));
    await expect(change).rejects.toMatchObject({ statusCode: 500 });
    expect(seen).toEqual(['session_ended']);
  });
});
