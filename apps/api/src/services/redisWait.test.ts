import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isRedisAway, REDIS_WAIT_MS, RedisUnavailableError, waitForRedis, withinRedisWait } from './redisWait';

class FakeConnection extends EventEmitter {
  status = 'ready';
  lose() { this.status = 'reconnecting'; }
  restore() { this.status = 'ready'; this.emit('ready'); }
}
const connection = () => new FakeConnection() as FakeConnection & Parameters<typeof waitForRedis>[0];
const never = () => new Promise<never>(() => undefined);

describe('waiting for Redis', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('does not wait when it is ready', async () => {
    await waitForRedis(connection(), 'x');
    await expect(withinRedisWait(connection(), 'x', Promise.resolve(7))).resolves.toBe(7);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('goes on when Redis returns within the time', async () => {
    const redis = connection();
    redis.lose();
    const waiting = waitForRedis(redis, 'x');
    await vi.advanceTimersByTimeAsync(3_000);
    redis.restore();
    await vi.advanceTimersByTimeAsync(200);
    await expect(waiting).resolves.toBeUndefined();
  });

  it('gives up after the time; whoever comes later does not wait at all', async () => {
    const redis = connection();
    redis.lose();
    const first = expect(waitForRedis(redis, 'publishing')).rejects.toThrow(RedisUnavailableError);
    await vi.advanceTimersByTimeAsync(REDIS_WAIT_MS + 200);
    await first;
    await expect(waitForRedis(redis, 'publishing')).rejects.toThrow('Redis is not available: publishing');
  });

  it('ends the wait for work when Redis goes away, and swallows the late outcome', async () => {
    const redis = connection();
    let failLate!: (error: Error) => void;
    const work = new Promise<never>((_resolve, reject) => { failLate = reject; });
    const waiting = expect(withinRedisWait(redis, 'adding a job', work, 60_000)).rejects.toThrow(RedisUnavailableError);
    redis.lose();
    await vi.advanceTimersByTimeAsync(REDIS_WAIT_MS + 300);
    await waiting;
    failLate(new Error('late')); // must not become an unhandled rejection
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ends the wait for a connection that is open but does not answer', async () => {
    const waiting = expect(withinRedisWait(connection(), 'publishing', never(), 1_000)).rejects.toThrow('did not finish within 1000 ms');
    await vi.advanceTimersByTimeAsync(1_200);
    await waiting;
  });

  it('counts every absence from its own start', async () => {
    const redis = connection();
    redis.lose();
    expect(isRedisAway(redis)).toBe(false);
    redis.restore(); // nobody looked while it was back
    await vi.advanceTimersByTimeAsync(60_000);
    redis.lose();
    expect(isRedisAway(redis)).toBe(false);
    await vi.advanceTimersByTimeAsync(REDIS_WAIT_MS);
    expect(isRedisAway(redis)).toBe(true);
  });
});
