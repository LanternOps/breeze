import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HandlerUnfinishedError, runEventHandler, whenHandlerEnds } from './eventHandlerRun';
import { RedisUnavailableError } from './redisWait';
import type { BreezeEvent } from './eventBus';

const event = { id: 'e1', type: 'device.online', orgId: 'o1', source: 't', priority: 'normal', payload: {}, metadata: { timestamp: '' } } as BreezeEvent;
const connection = (status = 'ready') => Object.assign(new EventEmitter(), { status }) as never;
const run = (handler: () => Promise<void>, redis = connection()) => runEventHandler(redis, handler, event, 30_000);
const after = (ms: number, error?: Error) => new Promise<void>((resolve, reject) => { setTimeout(() => (error ? reject(error) : resolve()), ms); });

describe('running an event handler', () => {
  let log: ReturnType<typeof vi.spyOn>;
  beforeEach(() => { vi.useFakeTimers(); log = vi.spyOn(console, 'error').mockImplementation(() => undefined); });
  afterEach(() => { vi.useRealTimers(); log.mockRestore(); });

  it('waits for it, and passes its own error on', async () => {
    await expect(run(async () => undefined)).resolves.toBeUndefined();
    await expect(run(async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    // Also when that error says that Redis is away: the handler has ended.
    await expect(run(async () => { throw new RedisUnavailableError('queueing'); })).rejects.toBeInstanceOf(RedisUnavailableError);
  });

  it('stops waiting after the time, and tells later that it finished', async () => {
    const failed = run(() => after(40_000)).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(30_200);
    const error = await failed;
    expect(error).toBeInstanceOf(HandlerUnfinishedError);
    const finished = vi.fn(async () => undefined);
    whenHandlerEnds(error, event, 's1', finished);
    expect(finished).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(finished).toHaveBeenCalledTimes(1);
    expect(log).not.toHaveBeenCalled();
  });

  it('starts a handler also while Redis is away, and does not wait for it', async () => {
    const redis = connection('reconnecting');
    const started = vi.fn(() => after(20_000));
    const failed = run(started, redis).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(await failed).toBeInstanceOf(HandlerUnfinishedError);
    expect(started).toHaveBeenCalledTimes(1);
  });

  it('logs a handler that fails when nobody waits for it any more', async () => {
    const failed = run(() => after(40_000, new Error('late boom'))).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(30_200);
    const finished = vi.fn(async () => undefined);
    whenHandlerEnds(await failed, event, 's1', finished);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(finished).not.toHaveBeenCalled();
    expect(String(log.mock.calls[0]?.[1])).toContain('late boom');
  });

  it('a handler that failed is not followed', () => {
    const finished = vi.fn(async () => undefined);
    whenHandlerEnds(new Error('boom'), event, 's1', finished);
    expect(finished).not.toHaveBeenCalled();
  });
});
