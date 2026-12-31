/**
 * Work asked for again under a fixed job id is queued again, whatever became of
 * the job that had the id before: the queues keep ended jobs for inspection.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import {
  enqueueToolSourceDiscovery,
  shutdownToolSourceDiscoveryWorkers,
  TOOL_SOURCE_DISCOVERY_QUEUE,
} from '../../jobs/toolSourceDiscoveryWorker';
import { closeRedis } from '../../services/redis';
import { queueWarrantySyncForDevice, shutdownWarrantyWorker } from '../../services/warrantyWorker';
import { jobState, leaveCompletedJob, leaveFailedJob } from './helpers/failedJob';

const ENDS = [['failed', leaveFailedJob], ['completed', leaveCompletedJob]] as const;

afterAll(async () => {
  await shutdownToolSourceDiscoveryWorkers();
  await shutdownWarrantyWorker();
  await closeRedis();
});

describe.each(ENDS)('after a job that %s', (_end, leaveJob) => {
  it('a tool source is discovered again', async () => {
    const sourceId = randomUUID();
    await leaveJob(TOOL_SOURCE_DISCOVERY_QUEUE, 'discover', `discover-${sourceId}`, { sourceId });
    await enqueueToolSourceDiscovery(sourceId);
    expect(await jobState(TOOL_SOURCE_DISCOVERY_QUEUE, `discover-${sourceId}`)).toBe('waiting');
  });

  it.each([[false, ''], [true, '-force']])('a warranty is read again (forced: %s)', async (force, suffix) => {
    const deviceId = randomUUID();
    const jobId = `warranty-single-${deviceId}${suffix}`;
    await leaveJob('warranty-sync', 'sync-single', jobId, { type: 'sync-single', deviceId });
    await queueWarrantySyncForDevice(deviceId, { force });
    expect(await jobState('warranty-sync', jobId)).toBe('waiting');
  });
});
