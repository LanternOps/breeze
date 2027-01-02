import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// #13656 W2c: when the periodic re-check runs. What one pass does is in
// routes/agentWs.socketRecheck.test.ts.

/** Redis is down for this whole file: nothing here may ask for it. */
const getRedis = vi.hoisted(() => vi.fn(() => { throw new Error('Redis is down'); }));
vi.mock('./redis', () => ({ getRedis, getRedisConnection: getRedis, getBullMQConnection: getRedis }));
vi.mock('../config/env', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config/env')>()),
  breezeRole: vi.fn(() => 'all'),
}));
vi.mock('./sentry', () => ({ captureException: vi.fn() }));

import { breezeRole } from '../config/env';
import { registerLocalAgentSockets } from './localAgentSockets';
import { metricsRegistry } from './metricsRegistry';
import { AGENT_SOCKET_RECHECK_BATCHES_METRIC, AGENT_SOCKET_RECHECK_CLOSES_METRIC } from './agentRoutingMetrics';
import {
  AGENT_SOCKET_RECHECK_INTERVAL_MS,
  recheckAgentSockets,
  startAgentSocketRecheck,
  stopAgentSocketRecheck,
} from './agentSocketRecheck';

type Outcome = { closed: number; batches: { checked: number; timeout: number; failed: number } };
const nothing: Outcome = { closed: 0, batches: { checked: 0, timeout: 0, failed: 0 } };
const pass = vi.fn<(stopped: () => boolean) => Promise<Outcome>>();

async function count(name: string, labels: Record<string, string> = {}): Promise<number> {
  const { values } = await metricsRegistry.getSingleMetric(name)!.get();
  return values.find((v) => Object.entries(labels).every(([k, val]) => v.labels[k] === val))?.value ?? 0;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.mocked(breezeRole).mockReturnValue('all');
  pass.mockReset().mockResolvedValue(nothing);
  registerLocalAgentSockets({
    isAgentConnected: () => false,
    hasLiveSocket: () => false,
    liveSocketToken: () => null,
    sendCommandToAgent: () => false,
    writeCommandToLocalSocket: () => 'not_connected',
    disconnectAgent: () => 'not-connected',
    disconnectAgentCredentialGeneration: () => 'not-connected',
    getAgentPresenceEpoch: () => null,
    revalidateLocalAgentSockets: (stopped = () => false) => pass(stopped),
  });
});
afterEach(async () => {
  await stopAgentSocketRecheck();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the periodic agent socket re-check', () => {
  it('runs every 30 s from its start, in a process that is alone and has no Redis, and never asks for Redis', async () => {
    startAgentSocketRecheck();
    startAgentSocketRecheck();
    await vi.advanceTimersByTimeAsync(AGENT_SOCKET_RECHECK_INTERVAL_MS - 1);
    expect(pass).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(pass).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(4 * AGENT_SOCKET_RECHECK_INTERVAL_MS);
    expect(pass).toHaveBeenCalledTimes(5);
    expect(getRedis).not.toHaveBeenCalled();
  });

  it('a pass that throws does not reject, and the next tick runs', async () => {
    pass.mockRejectedValueOnce(new Error('map fault'));
    startAgentSocketRecheck();
    await vi.advanceTimersByTimeAsync(2 * AGENT_SOCKET_RECHECK_INTERVAL_MS);
    expect(pass).toHaveBeenCalledTimes(2);
  });

  it('one pass at a time: ticks during a pass start one more as soon as it ends (#14299)', async () => {
    let finish!: () => void;
    pass.mockImplementationOnce(() => new Promise((done) => { finish = () => done(nothing); }));
    startAgentSocketRecheck();
    await vi.advanceTimersByTimeAsync(3 * AGENT_SOCKET_RECHECK_INTERVAL_MS + 1_000);
    expect(pass).toHaveBeenCalledTimes(1);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(pass).toHaveBeenCalledTimes(2);
    // Back to the clock.
    await vi.advanceTimersByTimeAsync(AGENT_SOCKET_RECHECK_INTERVAL_MS - 1_001);
    expect(pass).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(pass).toHaveBeenCalledTimes(3);
  });

  it('a stop tells the running pass to end, waits for it, and no pass follows (#14299)', async () => {
    let finish!: () => void;
    let stopped!: () => boolean;
    pass.mockImplementationOnce((isStopped) => new Promise((done) => { stopped = isStopped; finish = () => done(nothing); }));
    startAgentSocketRecheck();
    // A second tick is due when the stop comes.
    await vi.advanceTimersByTimeAsync(2 * AGENT_SOCKET_RECHECK_INTERVAL_MS);
    expect(stopped()).toBe(false);

    let ended = false;
    const stop = stopAgentSocketRecheck().then(() => { ended = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(stopped()).toBe(true);
    expect(ended).toBe(false);
    finish();
    await stop;
    await vi.advanceTimersByTimeAsync(2 * AGENT_SOCKET_RECHECK_INTERVAL_MS);
    expect(pass).toHaveBeenCalledTimes(1);
  });

  it('counts each batch by result, and the sockets it closed', async () => {
    const before = {
      checked: await count(AGENT_SOCKET_RECHECK_BATCHES_METRIC, { result: 'checked' }),
      timeout: await count(AGENT_SOCKET_RECHECK_BATCHES_METRIC, { result: 'timeout' }),
      failed: await count(AGENT_SOCKET_RECHECK_BATCHES_METRIC, { result: 'failed' }),
      closed: await count(AGENT_SOCKET_RECHECK_CLOSES_METRIC),
    };
    pass.mockResolvedValue({ closed: 3, batches: { checked: 2, timeout: 1, failed: 4 } });
    await recheckAgentSockets();
    expect(await count(AGENT_SOCKET_RECHECK_BATCHES_METRIC, { result: 'checked' })).toBe(before.checked + 2);
    expect(await count(AGENT_SOCKET_RECHECK_BATCHES_METRIC, { result: 'timeout' })).toBe(before.timeout + 1);
    expect(await count(AGENT_SOCKET_RECHECK_BATCHES_METRIC, { result: 'failed' })).toBe(before.failed + 4);
    expect(await count(AGENT_SOCKET_RECHECK_CLOSES_METRIC)).toBe(before.closed + 3);
  });

  it('does not start on the worker role, which holds no sockets; a stop ends it', async () => {
    vi.mocked(breezeRole).mockReturnValue('worker');
    startAgentSocketRecheck();
    await vi.advanceTimersByTimeAsync(AGENT_SOCKET_RECHECK_INTERVAL_MS);
    vi.mocked(breezeRole).mockReturnValue('api');
    startAgentSocketRecheck();
    await stopAgentSocketRecheck();
    await vi.advanceTimersByTimeAsync(AGENT_SOCKET_RECHECK_INTERVAL_MS);
    expect(pass).not.toHaveBeenCalled();
  });
});

/**
 * index.ts cannot be imported in a unit test (it boots the API), so its wiring
 * is read from the source: both starts are unconditional statements of
 * bootstrap(), right after the WebSocket server is attached and before the
 * workers, whose start Redis gates.
 */
describe('index.ts starts both with the socket server', () => {
  const source = readFileSync(resolve(__dirname, '../index.ts'), 'utf8');
  const ast = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true);
  const bootstrap = ast.statements.find((s): s is ts.FunctionDeclaration => ts.isFunctionDeclaration(s) && s.name?.text === 'bootstrap')!;
  /** Top-level statements of bootstrap() only: one inside an `if` or a `try` is not found. */
  const at = (statement: string) => bootstrap.body!.statements.findIndex((s) => s.getText(ast) === statement);

  it('unconditionally, right after injectWebSocket and before initializeWorkers', () => {
    const attached = at('injectWebSocket(server);');
    expect(attached).toBeGreaterThan(-1);
    expect(at('startAgentSocketRecheck();')).toBe(attached + 1);
    expect(at('startAgentDisconnectSubscriber();')).toBe(attached + 2);
    expect(at('await initializeWorkers();')).toBeGreaterThan(attached + 2);
  });
});
