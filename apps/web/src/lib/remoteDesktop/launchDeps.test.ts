import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/stores/auth';
import { STEP_TIMEOUT_MS, createLaunchDeps } from './launchDeps';
import { createLaunchController } from './launchTransaction';

const CODE = 'SECRET-connect-code';
const TOKEN = 'SECRET-viewer-token';
const DEVICE = { deviceId: 'd1' };

type Handler = (init: RequestInit) => Response | Promise<Response>;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();
const routes: Record<string, Handler> = {};
const pathOf = (url: string) => new URL(url, 'https://dash.example.test').pathname;
const callsTo = (suffix: string) => fetchMock.mock.calls.filter(([url]) => pathOf(url).endsWith(suffix));

beforeEach(() => {
  vi.useFakeTimers();
  for (const key of Object.keys(routes)) delete routes[key];
  Object.assign(routes, {
    '/remote/sessions': () => json({ id: 's1' }, 201),
    '/desktop-connect-code': () => json({ code: CODE }),
    '/connect/exchange': () => json({ accessToken: TOKEN, expiresInSeconds: 60, hostname: 'HOST-1', osType: 'windows' }),
    '/end': () => json({ success: true }),
    '/auth/refresh': () => json({ tokens: { accessToken: 'refreshed' } }),
  } satisfies Record<string, Handler>);
  fetchMock.mockImplementation(async (url, init) => {
    const handler = Object.entries(routes).find(([suffix]) => pathOf(url).endsWith(suffix))?.[1];
    if (!handler) throw new Error(`unexpected request: ${pathOf(url)}`);
    return handler(init ?? {});
  });
  vi.stubGlobal('fetch', fetchMock);
  useAuthStore.setState({ isAuthenticated: true, tokens: { accessToken: 'dash', expiresInSeconds: 900 } });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  useAuthStore.setState({ isAuthenticated: false, tokens: null, user: null });
});

const launch = () => createLaunchController(createLaunchDeps());

describe('the real requests', () => {
  it('create, mint and exchange go out once each; the exchange carries no dashboard token', async () => {
    const outcome = await launch().connect(DEVICE);
    expect(outcome).toMatchObject({ kind: 'connected', hostname: 'HOST-1', osType: 'windows' });
    expect(callsTo('/remote/sessions').map(([, init]) => init?.body)).toEqual([JSON.stringify({ deviceId: 'd1', type: 'desktop' })]);
    expect(callsTo('/remote/sessions/s1/desktop-connect-code')).toHaveLength(1);
    const [[, exchange]] = callsTo('/connect/exchange') as [[string, RequestInit]];
    expect(JSON.parse(exchange.body as string)).toEqual({ sessionId: 's1', code: CODE });
    expect(new Headers(exchange.headers).has('Authorization')).toBe(false);
  });

  it.each([401, 403, 429, 500])('exchange %i is terminal and never re-sent, and refreshes no login', async (status) => {
    routes['/connect/exchange'] = () => json({ error: 'no' }, status);
    expect(await launch().connect(DEVICE)).toEqual({ kind: 'failed', step: 'exchange', reason: 'refused' });
    expect(callsTo('/connect/exchange')).toHaveLength(1);
    expect(callsTo('/auth/refresh')).toHaveLength(0);
    expect(callsTo('/remote/sessions/s1/end')).toHaveLength(1);
  });

  it('an exchange without an answer is given up, and its session ended', async () => {
    routes['/connect/exchange'] = () => new Promise<Response>(() => {});
    const outcome = launch().connect(DEVICE);
    await vi.advanceTimersByTimeAsync(STEP_TIMEOUT_MS);
    expect(await outcome).toEqual({ kind: 'failed', step: 'exchange', reason: 'unreachable' });
    expect(callsTo('/connect/exchange')).toHaveLength(1);
    expect(callsTo('/remote/sessions/s1/end')).toHaveLength(1);
  });

  it('a refused create names the status and the error code', async () => {
    routes['/remote/sessions'] = () => json({ error: 'updating', code: 'agent_upgrade_required' }, 503);
    expect(await launch().connect(DEVICE)).toEqual({
      kind: 'failed', step: 'create', reason: 'refused', status: 503, code: 'agent_upgrade_required',
    });
  });

  it('a refusal that is not JSON still names the status', async () => {
    routes['/remote/sessions'] = () => new Response('<html>', { status: 502 });
    expect(await launch().connect(DEVICE)).toEqual({ kind: 'failed', step: 'create', reason: 'refused', status: 502 });
  });

  it('an unreadable success is a bad answer', async () => {
    routes['/desktop-connect-code'] = () => new Response('<html>', { status: 200 });
    expect(await launch().connect(DEVICE)).toEqual({ kind: 'failed', step: 'mint', reason: 'bad-answer' });
  });

  it('an unreadable exchange answer is a bad answer, and its session is ended', async () => {
    routes['/connect/exchange'] = () => new Response('<html>', { status: 200 });
    expect(await launch().connect(DEVICE)).toEqual({ kind: 'failed', step: 'exchange', reason: 'bad-answer' });
    expect(callsTo('/remote/sessions/s1/end')).toHaveLength(1);
  });

  it('a create that is aborted is not cancelled, so its session can still be ended', async () => {
    let answer!: (r: Response) => void;
    let signal: AbortSignal | null | undefined;
    routes['/remote/sessions'] = (init) => { signal = init.signal; return new Promise((resolve) => { answer = resolve; }); };
    const controller = launch();
    const outcome = controller.connect(DEVICE);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    expect(await outcome).toEqual({ kind: 'aborted' });
    expect(signal?.aborted).toBe(false);
    answer(json({ id: 's9' }, 201));
    await vi.advanceTimersByTimeAsync(0);
    expect(callsTo('/remote/sessions/s9/end')).toHaveLength(1);
  });

  it('a create that answers after its limit still has its session ended, and is never cancelled', async () => {
    let answer!: (r: Response) => void;
    let signal: AbortSignal | null | undefined;
    routes['/remote/sessions'] = (init) => { signal = init.signal; return new Promise((resolve) => { answer = resolve; }); };
    const outcome = launch().connect(DEVICE);
    await vi.advanceTimersByTimeAsync(STEP_TIMEOUT_MS);
    expect(await outcome).toEqual({ kind: 'failed', step: 'create', reason: 'unreachable' });
    await vi.advanceTimersByTimeAsync(STEP_TIMEOUT_MS * 4);
    expect(signal?.aborted).toBe(false);
    answer(json({ id: 's9' }, 201));
    await vi.advanceTimersByTimeAsync(0);
    expect(callsTo('/remote/sessions/s9/end')).toHaveLength(1);
  });

  it('a create whose body never ends does not block the next Connect', async () => {
    const stuck = new Response(new ReadableStream({ start() {} }), { status: 201 });
    routes['/remote/sessions'] = vi.fn().mockReturnValueOnce(stuck).mockImplementation(() => json({ id: 's2' }, 201));
    const controller = launch();
    const first = controller.connect(DEVICE);
    await vi.advanceTimersByTimeAsync(0);
    const second = controller.connect(DEVICE);
    expect(await first).toEqual({ kind: 'aborted' });
    await vi.advanceTimersByTimeAsync(STEP_TIMEOUT_MS);
    expect(await second).toMatchObject({ kind: 'connected', auth: { sessionId: 's2' } });
  });

  it('End outlives the page, and one that was already ended is not a failure', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    routes['/desktop-connect-code'] = () => json({ error: 'no' }, 403);
    routes['/end'] = () => json({ error: 'Session is already ended' }, 400);
    await launch().connect(DEVICE);
    await vi.advanceTimersByTimeAsync(0);
    expect(callsTo('/end')[0]?.[1]?.keepalive).toBe(true);
    expect(warn).not.toHaveBeenCalled();
    routes['/end'] = () => json({ error: 'broken' }, 500);
    await launch().connect(DEVICE);
    await vi.advanceTimersByTimeAsync(0);
    expect(warn).toHaveBeenCalledOnce();
  });
});

describe('End around a sign-out', () => {
  const signOut = () => useAuthStore.setState({ isAuthenticated: false, tokens: null, user: null });

  it('an End refused because the operator signed out refreshes nothing', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    routes['/desktop-connect-code'] = () => new Promise<Response>(() => {});
    routes['/end'] = () => json({ error: 'revoked' }, 401);
    const controller = launch();
    const outcome = controller.connect(DEVICE);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort(); // From the logout hook, which runs just before the store is cleared.
    signOut();
    expect(await outcome).toEqual({ kind: 'aborted' });
    await vi.advanceTimersByTimeAsync(0);
    expect(callsTo('/remote/sessions/s1/end')).toHaveLength(1);
    expect(callsTo('/auth/refresh')).toHaveLength(0);
  });

  it('an End refused because the login ran out is sent again with a fresh one', async () => {
    routes['/desktop-connect-code'] = () => json({ error: 'no' }, 403);
    const end = vi.fn().mockReturnValueOnce(json({}, 401)).mockReturnValueOnce(json({}, 401)).mockImplementation(() => json({}));
    routes['/end'] = end;
    await launch().connect(DEVICE);
    await vi.advanceTimersByTimeAsync(0);
    expect(callsTo('/auth/refresh')).toHaveLength(1);
    expect(new Headers(end.mock.lastCall![0].headers).get('Authorization')).toBe('Bearer refreshed');
  });

  it('a late viewer token ends the session when the dashboard login no longer can', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let answer!: (r: Response) => void;
    routes['/connect/exchange'] = () => new Promise((resolve) => { answer = resolve; });
    routes['/remote/sessions/s1/end'] = () => json({}, 401);
    routes['/desktop-ws/s1/viewer/end'] = () => json({});
    delete routes['/end'];
    const controller = launch();
    const outcome = controller.connect(DEVICE);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    signOut();
    expect(await outcome).toEqual({ kind: 'aborted' });
    answer(json({ accessToken: TOKEN }));
    await vi.advanceTimersByTimeAsync(0);
    const [[url, init]] = callsTo('/desktop-ws/s1/viewer/end') as [[string, RequestInit]];
    expect(url).not.toContain('SECRET');
    expect(new Headers(init.headers).get('Authorization')).toBe(`Bearer ${TOKEN}`);
    expect(init.keepalive).toBe(true);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('SECRET');
  });

  it('a late viewer token is not used when the session was ended already', async () => {
    let answer!: (r: Response) => void;
    routes['/connect/exchange'] = () => new Promise((resolve) => { answer = resolve; });
    const controller = launch();
    void controller.connect(DEVICE);
    await vi.advanceTimersByTimeAsync(0);
    controller.abort();
    answer(json({ accessToken: TOKEN }));
    await vi.advanceTimersByTimeAsync(0);
    expect(callsTo('/end').map(([url]) => pathOf(url))).toEqual(['/api/v1/remote/sessions/s1/end']);
  });
});

describe('the code and the token never leave the two request bodies', () => {
  const requestError = () => Object.assign(new TypeError(`failed: {"code":"${CODE}","t":"${TOKEN}"}`), {
    config: { data: CODE, headers: { Authorization: TOKEN } },
  });
  const cases: Array<[string, () => void]> = [
    ['success', () => {}],
    ['exchange refused, echoing the request', () => {
      routes['/connect/exchange'] = () => json({ error: `bad ${CODE}`, code: CODE, accessToken: TOKEN }, 401);
    }],
    ['exchange unreachable with an error that carries the request', () => {
      routes['/connect/exchange'] = () => { throw requestError(); };
    }],
    ['exchange with an unreadable body', () => {
      routes['/connect/exchange'] = () => new Response(`{"accessToken":"${TOKEN}`, { status: 200 });
    }],
    ['mint unreachable with an error that carries the request', () => {
      routes['/desktop-connect-code'] = () => { throw requestError(); };
    }],
    ['mint with an unreadable body', () => {
      routes['/desktop-connect-code'] = () => new Response(`{"code":"${CODE}`, { status: 200 });
    }],
    ['mint refused with the code as its error code', () => {
      routes['/desktop-connect-code'] = () => json({ error: CODE, code: CODE }, 503);
    }],
    ['End failing after a refused exchange', () => {
      routes['/connect/exchange'] = () => json({}, 401);
      routes['/end'] = () => { throw requestError(); };
    }],
  ];

  it.each(cases)('%s', async (name, arrange) => {
    arrange();
    const spies = [
      vi.spyOn(Storage.prototype, 'setItem'),
      vi.spyOn(history, 'pushState'),
      vi.spyOn(history, 'replaceState'),
      vi.spyOn(window, 'postMessage'),
      vi.spyOn(document, 'cookie', 'set'),
      ...(['log', 'info', 'warn', 'error', 'debug', 'trace'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => {})),
    ];
    const outcome = await launch().connect(DEVICE);
    await vi.advanceTimersByTimeAsync(STEP_TIMEOUT_MS);

    expect(outcome.kind).toBe(name === 'success' ? 'connected' : 'failed');
    // The token is handed over in memory, and only on success.
    if (outcome.kind === 'connected') expect(outcome.auth.accessToken).toBe(TOKEN);
    else expect(JSON.stringify(outcome)).not.toContain('SECRET');

    const text = (value: unknown) => (value instanceof Error
      ? `${value.message} ${value.stack} ${JSON.stringify({ ...value })}`
      : typeof value === 'string' ? value : JSON.stringify(value) ?? '');
    for (const spy of spies) {
      for (const argument of (spy.mock.calls as unknown[][]).flat()) expect(text(argument)).not.toContain('SECRET');
    }
    expect(location.href).not.toContain('SECRET');
    for (const [url, init] of fetchMock.mock.calls) {
      expect(url).not.toContain('SECRET');
      expect(JSON.stringify([...new Headers(init?.headers)])).not.toContain('SECRET');
      if (!pathOf(url).endsWith('/connect/exchange')) expect(String(init?.body ?? '')).not.toContain('SECRET');
    }
  });
});
