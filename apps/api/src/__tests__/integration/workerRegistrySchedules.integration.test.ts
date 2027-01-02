/**
 * The start of the workers connects the record and the check of recurring jobs
 * (#13592). The `api` role is used because it starts only four real workers.
 */
import './setup';

import { afterEach, expect, it, vi } from 'vitest';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import * as loss from '../../services/jobSchedulerLoss';
import { buildWorkerShutdownTasks, startRegisteredWorkers } from '../../services/workerRegistry';

vi.mock('../../services/jobSchedulerLoss', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/jobSchedulerLoss')>();
  return { ...actual, armJobSchedulerLossDetector: vi.fn(actual.armJobSchedulerLossDetector) };
});

const redis = new Redis(process.env.REDIS_URL || 'redis://:breeze_test@localhost:6380', { maxRetriesPerRequest: null });

async function schedules(): Promise<string[]> {
  const found: string[] = [];
  for (const key of await redis.keys('bull:*:repeat')) {
    const queue = new Queue(key.slice('bull:'.length, -':repeat'.length), { connection: redis, skipMetasUpdate: true });
    found.push(...(await queue.getJobSchedulers()).map(({ name }) => `${queue.name}:${name}`));
    await queue.close();
  }
  return found.sort();
}

afterEach(async () => {
  vi.useRealTimers();
  for (const shutdown of await buildWorkerShutdownTasks('api')) await shutdown();
  await redis.quit();
});

it('the schedules of the started workers come back 30 s after a flush, and the process end is passed on', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  const endProcess = vi.fn();
  const failed: string[] = [];
  await startRegisteredWorkers('api', { onResult: (name, ok) => { if (!ok) failed.push(name); }, endProcess });
  expect(failed).toEqual([]);
  expect(vi.mocked(loss.armJobSchedulerLossDetector)).toHaveBeenCalledWith(expect.anything(), endProcess);
  const before = await schedules();
  expect(before.length).toBeGreaterThan(1);

  await redis.flushdb();
  vi.advanceTimersByTime(30_000);
  await vi.waitFor(async () => expect(await schedules()).toEqual(before), { timeout: 20_000, interval: 200 });
  await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining(`registered ${before.length} of ${before.length} again`)), 5_000);
  warn.mockRestore();
}, 40_000);
