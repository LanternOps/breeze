import { afterEach, describe, expect, it, vi } from 'vitest';
import { LaunchStepError, createLaunchController, type LaunchDeps } from './launchTransaction';

const CODE = 'SECRET-connect-code';
const TOKEN = 'SECRET-viewer-token';
const API = 'https://api.example.test';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const flush = async () => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); };

/** `deps` are the default steps; one that `overrides` replaces is never called. */
function setup(overrides: Partial<LaunchDeps> = {}) {
  let created = 0;
  const deps = {
    createSession: vi.fn(async (_deviceId: string) => ({ id: `s${(created += 1)}` })),
    mintCode: vi.fn(async (_sessionId: string) => ({ code: CODE })),
    exchange: vi.fn(async (_sessionId: string, _code: string) => ({
      accessToken: TOKEN, hostname: 'HOST-1', osType: 'windows',
    } as { accessToken: string; hostname?: string | null; osType?: string | null })),
    endSession: vi.fn(async (_sessionId: string) => {}),
    endWithViewerToken: vi.fn(async (_sessionId: string, _accessToken: string) => {}),
  };
  return { deps, launch: createLaunchController({ ...deps, apiUrl: API, ...overrides }) };
}

const DEVICE = { deviceId: 'd1' };
const connected = (sessionId: string) => ({
  kind: 'connected',
  auth: { sessionId, apiUrl: API, accessToken: TOKEN, deviceId: 'd1' },
  hostname: 'HOST-1',
  osType: 'windows',
});

describe('launch transaction', () => {
  it('happy path: create → mint → exchange in order, returns connected with hostname and OS type', async () => {
    const { deps, launch } = setup();
    expect(await launch.connect(DEVICE)).toEqual(connected('s1'));
    expect(deps.createSession.mock.calls).toEqual([['d1']]);
    expect(deps.mintCode.mock.calls).toEqual([['s1']]);
    expect(deps.exchange.mock.calls).toEqual([['s1', CODE]]);
    const order = [deps.createSession, deps.mintCode, deps.exchange].map((f) => f.mock.invocationCallOrder[0]!);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(deps.endSession).not.toHaveBeenCalled();
  });

  it('leaves out a hostname and OS type the exchange does not know', async () => {
    const { launch } = setup({ exchange: async () => ({ accessToken: TOKEN, hostname: null, osType: null }) });
    const outcome = await launch.connect(DEVICE);
    expect(outcome.kind).toBe('connected');
    expect(outcome).not.toHaveProperty('hostname');
    expect(outcome).not.toHaveProperty('osType');
  });

  it('connect always creates a new session (no session id is read from storage)', async () => {
    const getItem = vi.spyOn(Storage.prototype, 'getItem');
    const { deps, launch } = setup();
    expect(await launch.connect(DEVICE)).toEqual(connected('s1'));
    expect(await launch.connect(DEVICE)).toEqual(connected('s2'));
    expect(deps.createSession).toHaveBeenCalledTimes(2);
    expect(getItem).not.toHaveBeenCalled();
  });
});

describe('a failed step', () => {
  it('create failure has no session to end', async () => {
    const { deps, launch } = setup({
      createSession: async () => { throw new LaunchStepError('refused', 503, 'agent_upgrade_required'); },
    });
    expect(await launch.connect(DEVICE)).toEqual({
      kind: 'failed', step: 'create', reason: 'refused', status: 503, code: 'agent_upgrade_required',
    });
    expect(deps.mintCode).not.toHaveBeenCalled();
    expect(deps.endSession).not.toHaveBeenCalled();
  });

  it('mint failure ends the session', async () => {
    const { deps, launch } = setup({ mintCode: async () => { throw new LaunchStepError('refused', 403); } });
    expect(await launch.connect(DEVICE)).toEqual({ kind: 'failed', step: 'mint', reason: 'refused', status: 403 });
    expect(deps.exchange).not.toHaveBeenCalled();
    expect(deps.endSession.mock.calls).toEqual([['s1']]);
  });

  it('exchange failure ends the session and is never re-sent', async () => {
    const exchange = vi.fn(async () => { throw new LaunchStepError('refused'); });
    const { deps, launch } = setup({ exchange });
    expect(await launch.connect(DEVICE)).toEqual({ kind: 'failed', step: 'exchange', reason: 'refused' });
    expect(exchange).toHaveBeenCalledOnce();
    expect(deps.mintCode).toHaveBeenCalledOnce();
    expect(deps.endSession.mock.calls).toEqual([['s1']]);
  });

  it.each([
    ['create', { createSession: async () => ({}) as { id: string } }, 0],
    ['mint', { mintCode: async () => ({}) as { code: string } }, 1],
    ['exchange', { exchange: async () => ({}) as { accessToken: string } }, 1],
  ] as const)('%s answering without what is needed is a bad answer', async (step, override, ends) => {
    const { deps, launch } = setup(override);
    expect(await launch.connect(DEVICE)).toEqual({ kind: 'failed', step, reason: 'bad-answer' });
    expect(deps.endSession).toHaveBeenCalledTimes(ends);
  });

  it('a failed End does not change the outcome', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { launch } = setup({
      mintCode: async () => { throw new LaunchStepError('unreachable'); },
      endSession: () => { throw new Error('offline'); },
    });
    expect(await launch.connect(DEVICE)).toEqual({ kind: 'failed', step: 'mint', reason: 'unreachable' });
  });
});

describe('abort', () => {
  it('while create is pending: the session a late answer brings is ended, and nothing follows', async () => {
    const create = deferred<{ id: string }>();
    const { deps, launch } = setup({ createSession: () => create.promise });
    const outcome = launch.connect(DEVICE);
    await flush();
    launch.abort();
    expect(await outcome).toEqual({ kind: 'aborted' });
    expect(deps.endSession).not.toHaveBeenCalled();
    create.resolve({ id: 'late' });
    await flush();
    expect(deps.endSession.mock.calls).toEqual([['late']]);
    expect(deps.mintCode).not.toHaveBeenCalled();
  });

  it('aborting after create ends the created session and ignores the late mint', async () => {
    const mint = deferred<{ code: string }>();
    const { deps, launch } = setup({ mintCode: () => mint.promise });
    const outcome = launch.connect(DEVICE);
    await flush();
    launch.abort();
    // Sent from inside abort(): a page that is going away gets no later turn.
    expect(deps.endSession.mock.calls).toEqual([['s1']]);
    expect(await outcome).toEqual({ kind: 'aborted' });
    mint.resolve({ code: CODE });
    await flush();
    expect(deps.exchange).not.toHaveBeenCalled();
    expect(deps.endSession).toHaveBeenCalledOnce();
  });

  it.each(['answers', 'fails'])('while the exchange is pending and later %s: ended once, never connected', async (how) => {
    const exchange = deferred<{ accessToken: string }>();
    const { deps, launch } = setup({ exchange: () => exchange.promise });
    const outcome = launch.connect(DEVICE);
    await flush();
    launch.abort();
    expect(deps.endSession.mock.calls).toEqual([['s1']]);
    if (how === 'answers') exchange.resolve({ accessToken: TOKEN });
    else exchange.reject(new Error('late'));
    await flush();
    expect(await outcome).toEqual({ kind: 'aborted' });
    expect(deps.endSession).toHaveBeenCalledOnce();
  });

  it('before create was sent: nothing is created', async () => {
    const { deps, launch } = setup();
    const outcome = launch.connect(DEVICE);
    launch.abort();
    expect(await outcome).toEqual({ kind: 'aborted' });
    await flush();
    expect(deps.createSession).not.toHaveBeenCalled();
  });

  it('after connected: leaves the session to its new owner', async () => {
    const { deps, launch } = setup();
    await launch.connect(DEVICE);
    launch.abort();
    await flush();
    expect(deps.endSession).not.toHaveBeenCalled();
  });

  it('with nothing in flight does nothing', () => {
    const { deps, launch } = setup();
    launch.abort();
    expect(deps.endSession).not.toHaveBeenCalled();
  });
});

describe('single flight', () => {
  it("second connect aborts the first; the first's late mint is ignored and its session ended", async () => {
    const mint = deferred<{ code: string }>();
    const mintCode = vi.fn().mockReturnValueOnce(mint.promise).mockResolvedValue({ code: CODE });
    const { deps, launch } = setup({ mintCode });
    const first = launch.connect(DEVICE);
    await flush();
    const second = launch.connect(DEVICE);
    expect(await first).toEqual({ kind: 'aborted' });
    expect(await second).toEqual(connected('s2'));
    mint.resolve({ code: 'late-code' });
    await flush();
    expect(deps.exchange.mock.calls).toEqual([['s2', CODE]]);
    expect(deps.endSession.mock.calls).toEqual([['s1']]);
  });

  it("a second create waits for the first's answer, so the server never sees them swapped", async () => {
    const create = deferred<{ id: string }>();
    const createSession = vi.fn().mockReturnValueOnce(create.promise).mockResolvedValue({ id: 's2' });
    const { deps, launch } = setup({ createSession });
    const first = launch.connect(DEVICE);
    await flush();
    const second = launch.connect(DEVICE);
    await flush();
    expect(createSession).toHaveBeenCalledOnce();
    create.resolve({ id: 's1' });
    expect(await first).toEqual({ kind: 'aborted' });
    expect(await second).toEqual(connected('s2'));
    expect(deps.endSession.mock.calls).toEqual([['s1']]);
  });

  it('three clicks in a row leave one session', async () => {
    const { deps, launch } = setup();
    const outcomes = await Promise.all([launch.connect(DEVICE), launch.connect(DEVICE), launch.connect(DEVICE)]);
    await flush();
    expect(outcomes.map((o) => o.kind)).toEqual(['aborted', 'aborted', 'connected']);
    expect(deps.createSession.mock.calls.length - deps.endSession.mock.calls.length).toBe(1);
  });
});

describe('an error that carries the request', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  it.each(['createSession', 'mintCode', 'exchange', 'endSession'] as const)('from %s reaches neither the outcome nor the console', async (step) => {
    const logs = (['log', 'info', 'warn', 'error', 'debug'] as const)
      .map((method) => vi.spyOn(console, method).mockImplementation(() => {}));
    const leaky = Object.assign(new Error(`POST {"code":"${CODE}"} Bearer ${TOKEN}`), { request: { body: CODE }, cause: TOKEN });
    const fail = async () => { throw leaky; };
    const { launch } = setup({ [step]: fail, ...(step === 'endSession' ? { exchange: fail } : {}) });
    const outcome = await launch.connect(DEVICE);
    await flush();
    expect(outcome).toMatchObject({ kind: 'failed', reason: 'unreachable' });
    expect(JSON.stringify(outcome)).not.toContain('SECRET');
    for (const log of logs) {
      for (const argument of log.mock.calls.flat()) {
        expect(argument).not.toBeInstanceOf(Error);
        expect(String(argument)).not.toContain('SECRET');
      }
    }
  });
});
