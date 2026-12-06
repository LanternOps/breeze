import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

const mocks = vi.hoisted(() => ({
  select: vi.fn(), add: vi.fn(), close: vi.fn(), worker: vi.fn(), repeatables: vi.fn(), removeRepeatable: vi.fn(),
  ambient: vi.fn(() => false),
  context: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../db', () => ({
  db: { select: mocks.select },
  hasDbAccessContext: mocks.ambient,
  withSystemDbAccessContext: mocks.context,
}));
vi.mock('./orgGroupEvaluationJobs', () => ({ requestOrgGroupEvaluation: vi.fn() }));
vi.mock('./partnerGroupEvaluationJobs', () => ({ schedulePartnerGroupEvaluation: vi.fn() }));
vi.mock('../services/redis', () => ({ getBullMQConnection: () => ({}) }));
vi.mock('./workerObservability', () => ({ attachWorkerObservability: vi.fn() }));
vi.mock('bullmq', () => ({
  Queue: class { add = mocks.add; close = mocks.close; getRepeatableJobs = mocks.repeatables; removeRepeatableByKey = mocks.removeRepeatable; },
  Worker: class { constructor(...args: unknown[]) { mocks.worker(...args); } on = vi.fn(); close = mocks.close; },
}));

import { initializeTimeRelativeGroupSweep, runTimeRelativeGroupSweep, shutdownTimeRelativeGroupSweep } from './timeRelativeGroupSweep';
import { jobSchedule } from './scheduleRegistry';

function discovered(rows: Array<{ id: string; orgId: string | null }>) {
  const where = vi.fn().mockResolvedValue(rows);
  mocks.select.mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where }) });
  return where;
}

beforeEach(async () => {
  await shutdownTimeRelativeGroupSweep();
  vi.clearAllMocks();
  mocks.ambient.mockReturnValue(false);
  mocks.repeatables.mockResolvedValue([]);
});

describe('runTimeRelativeGroupSweep (C5)', () => {
  it('queues every dynamic group with a time-relative rule: org groups to the org queue, partner groups to the partner queue', async () => {
    const where = discovered([{ id: 'o1', orgId: 'org' }, { id: 'p1', orgId: null }, { id: 'o2', orgId: 'org' }]);
    const enqueueOrg = vi.fn().mockResolvedValue(undefined);
    const enqueuePartner = vi.fn().mockResolvedValue('job');
    expect(await runTimeRelativeGroupSweep({ enqueueOrg, enqueuePartner })).toEqual({ orgGroups: 2, partnerGroups: 1 });
    expect(enqueueOrg.mock.calls).toEqual([['o1', 'time_relative_sweep'], ['o2', 'time_relative_sweep']]);
    expect(enqueuePartner.mock.calls).toEqual([['p1', 'time_relative_sweep']]);
    const query = new PgDialect().sqlToQuery(where.mock.calls[0]![0]).sql;
    expect(query).toMatch(/jsonb_path_exists/);
    expect(query).toMatch(/"type" = \$\d/);
    expect(query).toMatch(/filter_conditions" is not null/i);
  });

  it('one failed enqueue does not strand the rest, and the sweep rejects for a retry', async () => {
    discovered([{ id: 'o1', orgId: 'org' }, { id: 'o2', orgId: 'org' }]);
    const failure = new Error('redis unavailable');
    const enqueueOrg = vi.fn().mockRejectedValueOnce(failure).mockResolvedValueOnce(undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(runTimeRelativeGroupSweep({ enqueueOrg, enqueuePartner: vi.fn() }))
      .rejects.toMatchObject({ name: 'AggregateError', errors: [failure] });
    expect(enqueueOrg).toHaveBeenCalledTimes(2);
  });

  it('refuses to run inside a held DB context', async () => {
    mocks.ambient.mockReturnValue(true);
    await expect(runTimeRelativeGroupSweep()).rejects.toThrow(/no ambient DB context/);
  });

  it('runs four times an hour, from its registry slot', async () => {
    const pattern = jobSchedule('device-group-time-relative-sweep');
    const minutes = pattern.split(' ')[0]!.split(',').map(Number);
    expect(minutes).toHaveLength(4);
    expect(minutes.every((minute) => minute % 5 === 2)).toBe(true);
    await initializeTimeRelativeGroupSweep();
    expect(mocks.add).toHaveBeenCalledWith('time-relative-group-sweep', expect.anything(),
      expect.objectContaining({ jobId: 'time-relative-group-sweep', repeat: { pattern } }));
  });
});
