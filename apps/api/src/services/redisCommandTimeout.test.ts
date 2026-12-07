import { once } from 'node:events';
import { createServer, type AddressInfo, type Socket } from 'node:net';
import { setImmediate } from 'node:timers/promises';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { getRedis as getSharedRedis } from './redis';
import { readAgentPresence } from './agentPresence';
import { spendFromBucket } from '../middleware/rateLimitBudget';

vi.unmock('./redis');

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('shared Redis command timeout', () => {
  it.each([
    [undefined, 5000, 0],
    ['250', 250, 0],
    ['1200', 1200, 0],
    ['60000', 60000, 0],
    ['249', 5000, 1],
    ['60001', 5000, 1],
    ['abc', 5000, 1],
    ['500.5', 5000, 1],
    ['', 5000, 1],
  ] as const)('configures %s as %i ms with %i warnings', async (value, timeout, warnings) => {
    vi.stubEnv('REDIS_COMMAND_TIMEOUT_MS', value);
    vi.resetModules();
    const { getRedis } = await import('./redis');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const client = getRedis()!;
    onTestFinished(() => { client.disconnect(); });
    expect(getRedis()).toBe(client);
    expect(client.options.commandTimeout).toBe(timeout);
    expect(warn).toHaveBeenCalledTimes(warnings);
    if (warnings) expect(warn).toHaveBeenCalledWith(expect.stringContaining('REDIS_COMMAND_TIMEOUT_MS'));
  });

  it('applies the validated timeout when the Redis URL also carries client options', async () => {
    vi.resetModules();
    vi.stubEnv('REDIS_URL', 'redis://localhost:6379/2?commandTimeout=70000');
    vi.stubEnv('REDIS_COMMAND_TIMEOUT_MS', '400');
    const { getRedis } = await import('./redis');
    const client = getRedis()!;
    onTestFinished(() => { client.disconnect(); });
    expect(client.options).toMatchObject({ db: 2, commandTimeout: 400 });
  });

  it('bounds an unanswered command and applies the helper bucket and presence fallbacks', async () => {
    const sockets = new Set<Socket>();
    const server = createServer(socket => {
      sockets.add(socket);
      socket.resume();
    });
    const listening = once(server, 'listening');
    server.listen(0, '127.0.0.1');
    await listening;
    vi.stubEnv('REDIS_URL', `redis://127.0.0.1:${(server.address() as AddressInfo).port}`);
    vi.stubEnv('REDIS_COMMAND_TIMEOUT_MS', '250');
    const client = getSharedRedis()!;
    const presenceRead = vi.spyOn(client, 'get');
    const bucketTransaction = vi.spyOn(client, 'multi');
    const unhandled: unknown[] = [];
    const recordRejection = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', recordRejection);
    onTestFinished(async () => {
      process.off('unhandledRejection', recordRejection);
      client.disconnect();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => server.close(() => resolve()));
    });

    const app = new Hono();
    app.get('/', async c => {
      const admitted = await spendFromBucket(c, 'assist_req_read:test', 5, 60, { refundOnReject: true });
      return c.body(null, admitted ? 200 : 429);
    });
    const start = performance.now();
    const [, response, lease] = await Promise.all([
      expect(client.ping()).rejects.toThrow('Command timed out'),
      app.request('/'),
      readAgentPresence('test'),
    ]);
    const elapsed = performance.now() - start;
    // Node schedules the deadline on the event loop. Allow for timer granularity and CI load.
    expect(elapsed).toBeGreaterThanOrEqual(240);
    expect(elapsed).toBeLessThan(750);
    expect(sockets.size).toBeGreaterThan(0);
    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBe('60');
    expect(bucketTransaction).toHaveBeenCalledOnce();
    expect(presenceRead).toHaveBeenCalledWith('agent-presence:test');
    expect(lease).toBeNull();
    await setImmediate();
    expect(unhandled).toEqual([]);
  }, 4000);

  it('releases the shared client when overlapping shutdowns time out', async () => {
    vi.resetModules();
    vi.stubEnv('REDIS_COMMAND_TIMEOUT_MS', 'invalid');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { closeRedis, getRedis } = await import('./redis');
    const client = getRedis()!;
    vi.spyOn(client, 'quit').mockRejectedValue(new Error('Command timed out'));
    const disconnect = vi.spyOn(client, 'disconnect');
    await Promise.all([closeRedis(), closeRedis()]);
    expect(disconnect).toHaveBeenCalled();
    const replacement = getRedis()!;
    onTestFinished(() => { replacement.disconnect(); });
    expect(replacement).not.toBe(client);
    expect(replacement.options.commandTimeout).toBe(5000);
    const configWarnings = warn.mock.calls.filter(([message]) => String(message).includes('REDIS_COMMAND_TIMEOUT_MS'));
    expect(configWarnings).toHaveLength(1);
  });
});
