import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const redis = vi.hoisted(() => ({ set: vi.fn(), eval: vi.fn() }));
vi.mock('./redis', () => ({ getRedis: () => redis }));

import { withUploadSessionRedisLock } from './uploadSessionLock';

const after = <T>(ms: number, value: T) => new Promise<T>((resolve) => setTimeout(() => resolve(value), ms));

describe('the upload lock wait budget (#14253)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance'] });
    redis.eval.mockResolvedValue(1);
  });
  afterEach(() => { vi.useRealTimers(); vi.clearAllMocks(); });

  async function outcome(waitMs?: number) {
    const started = performance.now();
    const run = withUploadSessionRedisLock('id', async () => 'ran', waitMs === undefined ? {} : { waitMs })
      .then((value) => ({ value }), (err: unknown) => ({ err }))
      .then((result) => ({ ...result, took: performance.now() - started }));
    await vi.advanceTimersByTimeAsync(60_000);
    return run;
  }

  it.each([0, 1_500, 1_999])('a busy lock is given up within 15 s when Redis takes %i ms to answer', async (latency) => {
    redis.set.mockImplementation(() => after(latency, null));
    const result = await outcome();
    expect(result).toMatchObject({ err: { reason: 'busy' } });
    expect(result.took).toBeLessThanOrEqual(15_000);
    expect(result.took).toBeGreaterThan(10_000);
  });

  it('a Redis that stops answering late in the wait does not overrun the budget', async () => {
    const started = performance.now();
    redis.set.mockImplementation(() => (performance.now() - started < 12_500 ? after(1, null) : new Promise(() => {})));
    const result = await outcome();
    expect(result.took).toBeLessThanOrEqual(15_000);
    expect(result).toHaveProperty('err.reason');
  });

  it('a zero wait still makes one attempt', async () => {
    redis.set.mockResolvedValue('OK');
    expect(await outcome(0)).toMatchObject({ value: 'ran' });
  });
});
