/**
 * The playbook execution retention window cannot be shortened by its queue
 * job. The scheduler enqueues the job with no window; the worker keeps at
 * least the 90-day default whatever the job carries (a longer window only
 * keeps more).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { capturedProcessor, ltCalls } = vi.hoisted(() => ({
  capturedProcessor: { current: null as null | ((job: unknown) => Promise<unknown>) },
  ltCalls: [] as Array<{ column: unknown; value: unknown }>,
}));

vi.mock('bullmq', () => ({
  Queue: class { add = vi.fn(); close = vi.fn(); getRepeatableJobs = vi.fn(async () => []); removeRepeatableByKey = vi.fn(); },
  Worker: class {
    constructor(_name: string, processor: (job: unknown) => Promise<unknown>) { capturedProcessor.current = processor; }
    on = vi.fn();
    close = vi.fn();
  },
  Job: class {},
}));

vi.mock('drizzle-orm', async (importActual) => ({
  ...(await importActual<typeof import('drizzle-orm')>()),
  lt: (column: unknown, value: unknown) => {
    ltCalls.push({ column, value });
    return { column, value };
  },
}));

vi.mock('../db', () => {
  const where = vi.fn(async () => undefined);
  return {
    db: {
      delete: vi.fn(() => ({ where })),
      update: vi.fn(() => ({ set: vi.fn(() => ({ where })) })),
    },
    withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
    withDbTransaction: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  };
});
vi.mock('../db/schema', () => ({
  playbookExecutions: { status: 'status', createdAt: 'createdAt', updatedAt: 'updatedAt' },
}));
vi.mock('../services/redis', () => ({ getBullMQConnection: vi.fn(() => ({})) }));
vi.mock('../services/retentionMetrics', () => ({ recordRetentionRun: vi.fn() }));
vi.mock('../services/sentry', () => ({ captureException: vi.fn() }));
vi.mock('./scheduleRegistry', () => ({ jobSchedule: vi.fn(() => '0 3 * * *') }));
vi.mock('./workerObservability', () => ({ attachWorkerObservability: vi.fn() }));

import { createPlaybookRetentionWorker } from './playbookRetention';

const DAY = 24 * 60 * 60 * 1000;

async function pruneCutoffFor(data: Record<string, unknown>): Promise<number> {
  ltCalls.length = 0;
  createPlaybookRetentionWorker();
  await capturedProcessor.current!({ name: 'cleanup', id: 'j', data });
  const prune = ltCalls.find((c) => c.column === 'createdAt');
  return (prune!.value as Date).getTime();
}

describe('playbook execution retention window', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([[0], [-5], [1], [30]])('keeps at least 90 days when the job asks for %s days', async (days) => {
    const cutoff = await pruneCutoffFor({ retentionDays: days });
    expect(Date.now() - cutoff).toBeGreaterThanOrEqual(90 * DAY - 1000);
  });

  it('uses the 90-day default for the scheduler job, which carries no window', async () => {
    const cutoff = await pruneCutoffFor({});
    expect(Math.round((Date.now() - cutoff) / DAY)).toBe(90);
  });

  it('honours a longer window', async () => {
    const cutoff = await pruneCutoffFor({ retentionDays: 365 });
    expect(Math.round((Date.now() - cutoff) / DAY)).toBe(365);
  });
});
