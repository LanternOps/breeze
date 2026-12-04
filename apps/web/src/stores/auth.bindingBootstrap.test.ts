import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { apiAcceptInvite, apiLogin, apiVerifyEmail, useAuthStore } from './auth';
import type { Tokens, User } from './auth';
import {
  AUTH_BINDING_BOOTSTRAP_TIMEOUT_MS,
  resetBrowserAuthBindingBootstrap,
} from '../lib/authBinding';

// #13084: a browser with no auth binding used to send its first password
// sign-in twice (428 `auth_binding_rotation_required`, then the retry), and the
// API's per-(client, email) login limiter counted both. The issuer forms now set
// the binding up first, through the same bootstrap endpoint the SSO buttons use.

const BOOTSTRAP_PATH = '/api/v1/auth/browser-binding/bootstrap';
const LOGIN_PATH = '/api/v1/auth/login';

const baseUser: User = { id: 'user-1', email: 'user@example.com', name: 'User One', mfaEnabled: false };
const baseTokens: Tokens = { accessToken: 'access-1', expiresInSeconds: 3600 };

const response = (payload: unknown, status = 200): Response =>
  ({
    ok: status >= 200 && status < 300,
    status,
    json: vi.fn().mockResolvedValue(payload),
  }) as unknown as Response;

const bindingRequired = () => response({ reason: 'auth_binding_rotation_required' }, 428);
const loginOk = () => response({ user: baseUser, tokens: baseTokens });

type Route = (init: RequestInit | undefined) => Promise<Response>;

// Routes fetch by path so each test states what the bootstrap and the issuer
// answer, and the call log records the order.
function stubFetch(routes: Record<string, Route | Route[]>) {
  const queues = new Map(
    Object.entries(routes).map(([path, r]) => [path, Array.isArray(r) ? [...r] : r]),
  );
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), 'http://localhost').pathname;
    const route = queues.get(path);
    if (!route) throw new Error(`unexpected fetch ${path}`);
    const handler = Array.isArray(route) ? route.shift() : route;
    if (!handler) throw new Error(`no more answers for ${path}`);
    return handler(init);
  });
  vi.stubGlobal('fetch', fetchMock);
  const paths = () => fetchMock.mock.calls.map(([input]) => new URL(String(input), 'http://localhost').pathname);
  return { fetchMock, paths };
}

describe('issuer forms set up the browser binding before their first POST (#13084)', () => {
  beforeEach(() => {
    resetBrowserAuthBindingBootstrap();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    useAuthStore.setState({ user: null, tokens: null, isAuthenticated: false });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('bootstraps before the login POST and sends exactly one login POST when the bootstrap succeeds', async () => {
    const { paths, fetchMock } = stubFetch({
      [BOOTSTRAP_PATH]: async () => response(null, 204),
      // Without the bootstrap the server would answer 428 first; with it, the
      // login is answered on the first try.
      [LOGIN_PATH]: [async () => loginOk()],
    });

    const result = await apiLogin('user@example.com', 'correct-password');

    expect(result.success).toBe(true);
    expect(paths()).toEqual([BOOTSTRAP_PATH, LOGIN_PATH]);
    const [, bootstrapInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(bootstrapInit.method).toBe('POST');
    expect(bootstrapInit.credentials).toBe('include');
    expect(bootstrapInit.referrerPolicy).toBe('no-referrer');
  });

  it('resolves the bootstrap against the same API host as the login POST (the binding cookie is host-only)', async () => {
    const { fetchMock } = stubFetch({
      [BOOTSTRAP_PATH]: async () => response(null, 204),
      [LOGIN_PATH]: [async () => loginOk()],
    });

    await apiLogin('user@example.com', 'correct-password');

    const [bootstrapUrl, loginUrl] = fetchMock.mock.calls.map(([input]) => String(input));
    expect(bootstrapUrl.slice(0, -BOOTSTRAP_PATH.length)).toBe(loginUrl.slice(0, -LOGIN_PATH.length));
  });

  it('still posts the login when the bootstrap fails, and retries a 428 exactly once', async () => {
    const { paths } = stubFetch({
      [BOOTSTRAP_PATH]: async () => response({ error: 'nope' }, 500),
      [LOGIN_PATH]: [async () => bindingRequired(), async () => loginOk()],
    });

    const result = await apiLogin('user@example.com', 'correct-password');

    expect(result.success).toBe(true);
    expect(paths()).toEqual([BOOTSTRAP_PATH, LOGIN_PATH, LOGIN_PATH]);
  });

  it('still posts the login when the bootstrap request throws', async () => {
    const { paths } = stubFetch({
      [BOOTSTRAP_PATH]: async () => { throw new TypeError('Failed to fetch'); },
      [LOGIN_PATH]: [async () => loginOk()],
    });

    const result = await apiLogin('user@example.com', 'correct-password');

    expect(result.success).toBe(true);
    expect(paths()).toEqual([BOOTSTRAP_PATH, LOGIN_PATH]);
  });

  it('stops waiting for a bootstrap that never answers and posts the login, retrying a 428 once', async () => {
    vi.useFakeTimers();
    let bootstrapSignal: AbortSignal | undefined;
    const { paths } = stubFetch({
      // Never settles and ignores the abort: the bound must not depend on fetch
      // honouring the signal.
      [BOOTSTRAP_PATH]: (init) => {
        bootstrapSignal = init?.signal ?? undefined;
        return new Promise<Response>(() => {});
      },
      [LOGIN_PATH]: [async () => bindingRequired(), async () => loginOk()],
    });

    const pending = apiLogin('user@example.com', 'correct-password');
    await vi.advanceTimersByTimeAsync(AUTH_BINDING_BOOTSTRAP_TIMEOUT_MS - 1);
    expect(paths()).toEqual([BOOTSTRAP_PATH]);

    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;

    expect(result.success).toBe(true);
    expect(paths()).toEqual([BOOTSTRAP_PATH, LOGIN_PATH, LOGIN_PATH]);
    expect(bootstrapSignal?.aborted).toBe(true);
  });

  it('a 428 after a successful bootstrap is still retried exactly once, never more', async () => {
    const { paths } = stubFetch({
      [BOOTSTRAP_PATH]: async () => response(null, 204),
      [LOGIN_PATH]: [async () => bindingRequired(), async () => bindingRequired()],
    });

    const result = await apiLogin('user@example.com', 'correct-password');

    expect(result.success).toBe(false);
    expect(paths()).toEqual([BOOTSTRAP_PATH, LOGIN_PATH, LOGIN_PATH]);
  });

  it('does not bootstrap again on this page once it has a binding (second submit, e.g. after a typo)', async () => {
    const { paths } = stubFetch({
      [BOOTSTRAP_PATH]: async () => response(null, 204),
      [LOGIN_PATH]: [async () => response({ error: 'Invalid email or password' }, 401), async () => loginOk()],
    });

    await apiLogin('user@example.com', 'typo');
    await apiLogin('user@example.com', 'correct-password');

    expect(paths()).toEqual([BOOTSTRAP_PATH, LOGIN_PATH, LOGIN_PATH]);
  });

  it('does not repeat a failed bootstrap on every submit; the 428 retry covers it', async () => {
    const { paths } = stubFetch({
      [BOOTSTRAP_PATH]: async () => response({ error: 'nope' }, 500),
      [LOGIN_PATH]: [
        async () => response({ error: 'Invalid email or password' }, 401),
        async () => bindingRequired(),
        async () => loginOk(),
      ],
    });

    await apiLogin('user@example.com', 'typo');
    await apiLogin('user@example.com', 'correct-password');

    expect(paths()).toEqual([BOOTSTRAP_PATH, LOGIN_PATH, LOGIN_PATH, LOGIN_PATH]);
  });

  it('two submits at once (double click) share one bootstrap', async () => {
    let releaseBootstrap: (r: Response) => void = () => {};
    const { paths } = stubFetch({
      [BOOTSTRAP_PATH]: () => new Promise<Response>((resolve) => { releaseBootstrap = resolve; }),
      [LOGIN_PATH]: [async () => loginOk(), async () => loginOk()],
    });

    const first = apiLogin('user@example.com', 'correct-password');
    const second = apiLogin('user@example.com', 'correct-password');
    releaseBootstrap(response(null, 204));
    await Promise.all([first, second]);

    expect(paths()).toEqual([BOOTSTRAP_PATH, LOGIN_PATH, LOGIN_PATH]);
  });

  it('remembers a timed-out bootstrap: the next submit on the page does not wait again', async () => {
    vi.useFakeTimers();
    const { paths } = stubFetch({
      [BOOTSTRAP_PATH]: () => new Promise<Response>(() => {}),
      [LOGIN_PATH]: [
        async () => response({ error: 'Invalid email or password' }, 401),
        async () => loginOk(),
      ],
    });

    const first = apiLogin('user@example.com', 'typo');
    await vi.advanceTimersByTimeAsync(AUTH_BINDING_BOOTSTRAP_TIMEOUT_MS);
    await first;
    // No timer advance: the second submit must not wait on a new bootstrap.
    const result = await apiLogin('user@example.com', 'correct-password');

    expect(result.success).toBe(true);
    expect(paths()).toEqual([BOOTSTRAP_PATH, LOGIN_PATH, LOGIN_PATH]);
  });

  it('logs a refused bootstrap with its HTTP status, so a misconfigured server can be told from a network failure', async () => {
    stubFetch({
      [BOOTSTRAP_PATH]: async () => response({ error: 'Invalid request origin' }, 403),
      [LOGIN_PATH]: [async () => loginOk()],
    });

    await apiLogin('user@example.com', 'correct-password');

    const logged = vi.mocked(console.warn).mock.calls.flat().find((arg) => arg instanceof Error) as Error & { status?: number };
    expect(logged?.status).toBe(403);
    expect(logged?.message).toBe('Authentication bootstrap failed');
  });

  it('bootstraps again after a same-document sign-out', async () => {
    const { paths } = stubFetch({
      [BOOTSTRAP_PATH]: [async () => response(null, 204), async () => response(null, 204)],
      [LOGIN_PATH]: [async () => loginOk(), async () => loginOk()],
    });

    await apiLogin('user@example.com', 'correct-password');
    useAuthStore.getState().logout();
    await apiLogin('user@example.com', 'correct-password');

    expect(paths()).toEqual([BOOTSTRAP_PATH, LOGIN_PATH, BOOTSTRAP_PATH, LOGIN_PATH]);
  });

  it.each([
    {
      name: 'invite acceptance',
      issuerPath: '/api/v1/auth/accept-invite',
      invoke: () => apiAcceptInvite('invite-token', 'strong-password-1!'),
      ok: () => response({ user: baseUser, tokens: baseTokens }),
    },
    {
      name: 'email verification',
      issuerPath: '/api/v1/auth/verify-email',
      invoke: () => apiVerifyEmail('verify-token'),
      ok: () => response({ verified: true }),
    },
  ])('$name bootstraps before its first POST and sends it once', async ({ issuerPath, invoke, ok }) => {
    const { paths, fetchMock } = stubFetch({
      [BOOTSTRAP_PATH]: async () => response(null, 204),
      [issuerPath]: [async () => ok()],
    });

    const result = await invoke();

    expect(result.success).toBe(true);
    expect(paths()).toEqual([BOOTSTRAP_PATH, issuerPath]);
    // These pages carry their token in the URL.
    expect((fetchMock.mock.calls[0]?.[1] as RequestInit).referrerPolicy).toBe('no-referrer');
  });
});
