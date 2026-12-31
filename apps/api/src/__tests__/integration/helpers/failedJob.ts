import { Queue, Worker } from 'bullmq';
import { getBullMQConnection } from '../../../services/redis';

/**
 * Leaves a real failed job behind under a fixed id, as one database error in a
 * worker does. The queue keeps such records, and a plain `add` under the same
 * id then does nothing.
 */
export function leaveFailedJob(queueName: string, jobName: string, jobId: string, data: object): Promise<void> {
  return leaveEndedJob('failed', queueName, jobName, jobId, data);
}

/** The same for a job that did its work. */
export function leaveCompletedJob(queueName: string, jobName: string, jobId: string, data: object): Promise<void> {
  return leaveEndedJob('completed', queueName, jobName, jobId, data);
}

async function leaveEndedJob(
  end: 'failed' | 'completed', queueName: string, jobName: string, jobId: string, data: object,
): Promise<void> {
  const connection = getBullMQConnection();
  const queue = new Queue(queueName, { connection });
  const worker = new Worker(queueName, async () => {
    if (end === 'failed') throw new Error('the database was away');
  }, { connection });
  try {
    worker.on('error', () => undefined);
    await worker.waitUntilReady();
    await queue.add(jobName, data, { jobId, attempts: 1 });
    const deadline = Date.now() + 15_000;
    while (await jobState(queueName, jobId) !== end) {
      if (Date.now() > deadline) throw new Error(`job ${jobId} never ${end}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  } finally {
    await worker.close();
    await queue.close();
  }
}

/** Moves the end of a job that has ended into the past. */
export async function endedMinutesAgo(queueName: string, jobId: string, minutes: number): Promise<void> {
  const queue = new Queue(queueName, { connection: getBullMQConnection() });
  try {
    await (await queue.client).hset(queue.toKey(jobId), { finishedOn: Date.now() - minutes * 60_000 });
  } finally {
    await queue.close();
  }
}

/** The state of a job, or null when the queue has no job with this id. */
export async function jobState(queueName: string, jobId: string): Promise<string | null> {
  const queue = new Queue(queueName, { connection: getBullMQConnection() });
  try {
    return await (await queue.getJob(jobId))?.getState() ?? null;
  } finally {
    await queue.close();
  }
}
