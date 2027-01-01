import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';

const mocks = vi.hoisted(() => ({
  select: vi.fn(), add: vi.fn(), close: vi.fn(), worker: vi.fn(), repeatables: vi.fn(), removeRepeatable: vi.fn(),
  ambient: vi.fn(() => false),
  context: vi.fn(async (fn: () => Promise<unknown>, _name?: string) => fn()),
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

import {
  FAN_OUT_BACKSTOP_GRACE_MS, WHOLE_EVALUATION_MAX_AGE_MS,
  initializeTimeRelativeGroupSweep, runTimeRelativeGroupSweep, shutdownTimeRelativeGroupSweep,
} from './timeRelativeGroupSweep';
import { jobSchedule } from './scheduleRegistry';

function discovered(rows: Array<{ id: string; orgId: string | null }>) {
  const where = vi.fn().mockResolvedValue(rows);
  mocks.select.mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where }) });
  return where;
}

/** The pending backstop's discovery: select → from → where → orderBy → limit. */
function pendingDiscovered(rows: Array<{ id: string }> | Error) {
  const limit = rows instanceof Error ? vi.fn().mockRejectedValue(rows) : vi.fn().mockResolvedValue(rows);
  const orderBy = vi.fn().mockReturnValue({ limit });
  const where = vi.fn().mockReturnValue({ orderBy });
  mocks.select.mockReturnValueOnce({ from: vi.fn().mockReturnValue({ where }) });
  return { where, orderBy, limit };
}

/** The fan-out, status and age backstops' discoveries, after the pending one: none found. */
function noBackstops() {
  pendingDiscovered([]);
  pendingDiscovered([]);
  pendingDiscovered([]);
}

beforeEach(async () => {
  await shutdownTimeRelativeGroupSweep();
  vi.clearAllMocks();
  mocks.select.mockReset();
  mocks.ambient.mockReturnValue(false);
  mocks.repeatables.mockResolvedValue([]);
});

describe('runTimeRelativeGroupSweep (C5)', () => {
  it('queues every dynamic group with a time-relative rule: org groups to the org queue, partner groups to the partner queue', async () => {
    const where = discovered([{ id: 'o1', orgId: 'org' }, { id: 'p1', orgId: null }, { id: 'o2', orgId: 'org' }]);
    pendingDiscovered([]);
    noBackstops();
    const enqueueOrg = vi.fn().mockResolvedValue(undefined);
    const enqueuePartner = vi.fn().mockResolvedValue('job');
    expect(await runTimeRelativeGroupSweep({ enqueueOrg, enqueuePartner })).toEqual({ orgGroups: 2, partnerGroups: 1, pendingGroups: 0, fanOutGroups: 0, statusGroups: 0, agedGroups: 0 });
    expect(enqueueOrg.mock.calls).toEqual([['o1', 'time_relative_sweep'], ['o2', 'time_relative_sweep']]);
    expect(enqueuePartner.mock.calls).toEqual([['p1', 'time_relative_sweep']]);
    const query = new PgDialect().sqlToQuery(where.mock.calls[0]![0]).sql;
    expect(query).toMatch(/jsonb_path_exists/);
    expect(query).toMatch(/"type" = \$\d/);
    expect(query).toMatch(/filter_conditions" is not null/i);
  });

  it('one failed enqueue does not strand the rest, and the sweep rejects for a retry', async () => {
    discovered([{ id: 'o1', orgId: 'org' }, { id: 'o2', orgId: 'org' }]);
    pendingDiscovered([]);
    noBackstops();
    const failure = new Error('redis unavailable');
    const enqueueOrg = vi.fn().mockRejectedValueOnce(failure).mockResolvedValueOnce(undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(runTimeRelativeGroupSweep({ enqueueOrg, enqueuePartner: vi.fn() }))
      .rejects.toMatchObject({ name: 'AggregateError', errors: [failure] });
    expect(enqueueOrg).toHaveBeenCalledTimes(2);
  });

  it('also queues every org group that reads pending, with its own reason, in id order and bounded', async () => {
    discovered([]);
    const pending = pendingDiscovered([{ id: 'g1' }, { id: 'g2' }]);
    noBackstops();
    const enqueueOrg = vi.fn().mockResolvedValue(undefined);
    expect(await runTimeRelativeGroupSweep({ enqueueOrg, enqueuePartner: vi.fn() }))
      .toEqual({ orgGroups: 0, partnerGroups: 0, pendingGroups: 2, fanOutGroups: 0, statusGroups: 0, agedGroups: 0 });
    expect(enqueueOrg.mock.calls).toEqual([['g1', 'pending_backstop'], ['g2', 'pending_backstop']]);
    const query = new PgDialect().sqlToQuery(pending.where.mock.calls[0]![0]).sql;
    expect(query).toMatch(/"org_id" is not null/i);
    expect(query).toMatch(/"type" = \$\d/);
    expect(query).toMatch(/filter_conditions" is not null/i);
    expect(query).toMatch(/"evaluated_revision" < "device_groups"."filter_revision"/);
    expect(pending.limit).toHaveBeenCalledWith(500);
    expect(mocks.context.mock.calls.map((call) => call[1])).toEqual([
      'timeRelativeGroupSweep.discovery', 'timeRelativeGroupSweep.pendingDiscovery',
      'timeRelativeGroupSweep.fanOutDiscovery', 'timeRelativeGroupSweep.statusDiscovery',
      'timeRelativeGroupSweep.ageDiscovery',
    ]);
  });

  it('a pending group the time-relative pass already queued is not queued twice', async () => {
    discovered([{ id: 'o1', orgId: 'org' }]);
    pendingDiscovered([{ id: 'o1' }, { id: 'g2' }]);
    noBackstops();
    const enqueueOrg = vi.fn().mockResolvedValue(undefined);
    expect(await runTimeRelativeGroupSweep({ enqueueOrg, enqueuePartner: vi.fn() }))
      .toEqual({ orgGroups: 1, partnerGroups: 0, pendingGroups: 1, fanOutGroups: 0, statusGroups: 0, agedGroups: 0 });
    expect(enqueueOrg.mock.calls).toEqual([['o1', 'time_relative_sweep'], ['g2', 'pending_backstop']]);
  });

  it('a failed backstop discovery rejects the sweep, after the time-relative groups and the other backstops are queued', async () => {
    discovered([{ id: 'o1', orgId: 'org' }]);
    const failure = new Error('statement timeout');
    pendingDiscovered(failure);
    pendingDiscovered([{ id: 'f1' }]);
    pendingDiscovered([]);
    pendingDiscovered([]);
    const enqueueOrg = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(runTimeRelativeGroupSweep({ enqueueOrg, enqueuePartner: vi.fn() }))
      .rejects.toMatchObject({ name: 'AggregateError', errors: [failure] });
    expect(enqueueOrg.mock.calls).toEqual([['o1', 'time_relative_sweep'], ['f1', 'fan_out_backstop']]);
  });

  it('a failed pending enqueue rejects the sweep after the rest are queued', async () => {
    discovered([]);
    pendingDiscovered([{ id: 'g1' }, { id: 'g2' }]);
    noBackstops();
    const failure = new Error('redis unavailable');
    const enqueueOrg = vi.fn().mockRejectedValueOnce(failure).mockResolvedValueOnce(undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(runTimeRelativeGroupSweep({ enqueueOrg, enqueuePartner: vi.fn() }))
      .rejects.toMatchObject({ name: 'AggregateError', errors: [failure] });
    expect(enqueueOrg).toHaveBeenCalledTimes(2);
  });

  it('says so when the pending batch is full', async () => {
    discovered([]);
    pendingDiscovered([{ id: 'g1' }, { id: 'g2' }]);
    noBackstops();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await runTimeRelativeGroupSweep({ enqueueOrg: vi.fn().mockResolvedValue(undefined), enqueuePartner: vi.fn(), pendingBatchLimit: 2 });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('pending'));
  });

  it('queues the org groups still owing their referencing groups a fan-out, oldest mark first and bounded (#13430 item 4)', async () => {
    discovered([]);
    pendingDiscovered([]);
    const fanOut = pendingDiscovered([{ id: 'f1' }, { id: 'f2' }]);
    pendingDiscovered([]);
    pendingDiscovered([]);
    const enqueueOrg = vi.fn().mockResolvedValue(undefined);
    expect(await runTimeRelativeGroupSweep({ enqueueOrg, enqueuePartner: vi.fn() }))
      .toEqual({ orgGroups: 0, partnerGroups: 0, pendingGroups: 0, fanOutGroups: 2, statusGroups: 0, agedGroups: 0 });
    expect(enqueueOrg.mock.calls).toEqual([['f1', 'fan_out_backstop'], ['f2', 'fan_out_backstop']]);
    const query = new PgDialect().sqlToQuery(fanOut.where.mock.calls[0]![0]);
    expect(query.sql).toMatch(/"org_id" is not null/i);
    expect(query.sql).toMatch(/"fan_out_owed_at" < \$\d/);
    const cutoff = query.params.find((param) => param instanceof Date || typeof param === 'string') as Date | string;
    const ageMs = Date.now() - new Date(cutoff).getTime();
    expect(ageMs).toBeGreaterThanOrEqual(FAN_OUT_BACKSTOP_GRACE_MS - 1000);
    expect(ageMs).toBeLessThan(FAN_OUT_BACKSTOP_GRACE_MS + 60_000);
    expect(new PgDialect().sqlToQuery(fanOut.orderBy.mock.calls[0]![0]).sql).toMatch(/"fan_out_owed_at" asc/i);
    expect(fanOut.limit).toHaveBeenCalledWith(500);
  });

  it('queues the org groups whose rule uses Status and were not evaluated within the hour, oldest first and bounded (#13430 item 2)', async () => {
    discovered([]);
    pendingDiscovered([]);
    pendingDiscovered([]);
    const status = pendingDiscovered([{ id: 's1' }]);
    pendingDiscovered([]);
    const enqueueOrg = vi.fn().mockResolvedValue(undefined);
    expect(await runTimeRelativeGroupSweep({ enqueueOrg, enqueuePartner: vi.fn() }))
      .toEqual({ orgGroups: 0, partnerGroups: 0, pendingGroups: 0, fanOutGroups: 0, statusGroups: 1, agedGroups: 0 });
    expect(enqueueOrg.mock.calls).toEqual([['s1', 'status_backstop']]);
    const query = new PgDialect().sqlToQuery(status.where.mock.calls[0]![0]);
    expect(query.sql).toMatch(/"org_id" is not null/i);
    expect(query.sql).toMatch(/"type" = \$\d/);
    expect(query.sql).toMatch(/filter_conditions" is not null/i);
    expect(query.sql).toMatch(/= any\("device_groups"."filter_fields_used"\)/i);
    expect(query.params).toContain('status');
    expect(query.sql).toMatch(/"evaluated_at" < \$\d/);
    // Only a stored value that is a rule: a group whose rule cannot be read is never stamped, and would be queued every run.
    expect(query.sql).toMatch(/jsonb_typeof\("device_groups"."filter_conditions" -> 'conditions'\) = 'array'/);
    expect(query.sql).toMatch(/jsonb_typeof\("device_groups"."filter_conditions" -> 'operator'\) = 'string'/);
    // A group whose evaluation failed within the hour waits: it cannot hold the batch from the others.
    expect(query.sql).toMatch(/"evaluation_failed_at" is null or "device_groups"."evaluation_failed_at" < \$\d/i);
    const cutoff = query.params.find((param) => param instanceof Date || (typeof param === 'string' && /^\d{4}-/.test(param))) as Date | string;
    const ageMs = Date.now() - new Date(cutoff).getTime();
    expect(ageMs).toBeGreaterThanOrEqual(WHOLE_EVALUATION_MAX_AGE_MS - 1000);
    expect(ageMs).toBeLessThan(WHOLE_EVALUATION_MAX_AGE_MS + 60_000);
    expect(new PgDialect().sqlToQuery(status.orderBy.mock.calls[0]![0]).sql).toMatch(/"evaluated_at" asc/i);
    expect(status.limit).toHaveBeenCalledWith(500);
  });

  it('queues the other org groups that were not evaluated within the hour, on a budget of their own', async () => {
    discovered([]);
    pendingDiscovered([]);
    pendingDiscovered([]);
    const status = pendingDiscovered([]);
    const aged = pendingDiscovered([{ id: 'a1' }, { id: 'a2' }]);
    const enqueueOrg = vi.fn().mockResolvedValue(undefined);
    expect(await runTimeRelativeGroupSweep({ enqueueOrg, enqueuePartner: vi.fn() })).toMatchObject({ statusGroups: 0, agedGroups: 2 });
    expect(enqueueOrg.mock.calls).toEqual([['a1', 'age_backstop'], ['a2', 'age_backstop']]);
    const [statusSql, agedSql] = [status, aged].map((query) => new PgDialect().sqlToQuery(query.where.mock.calls[0]![0]).sql);
    // The same rule for both, but for Status itself. A field list that was never stored reads as "no Status".
    expect(agedSql).toBe(statusSql!.replace(/coalesce\([^)]*\([^)]*\), false\)/, (uses) => `not ${uses}`));
    expect(new PgDialect().sqlToQuery(aged.orderBy.mock.calls[0]![0]).sql).toMatch(/"evaluated_at" asc/i);
    expect(aged.limit).toHaveBeenCalledWith(500);
  });

  it('a group several passes find is queued once, under the first reason', async () => {
    discovered([{ id: 'o1', orgId: 'org' }]);
    pendingDiscovered([{ id: 'o1' }, { id: 'g2' }]);
    pendingDiscovered([{ id: 'g2' }, { id: 'f1' }]);
    pendingDiscovered([{ id: 'f1' }, { id: 'o1' }, { id: 's1' }]);
    pendingDiscovered([{ id: 's1' }, { id: 'a1' }]);
    const enqueueOrg = vi.fn().mockResolvedValue(undefined);
    expect(await runTimeRelativeGroupSweep({ enqueueOrg, enqueuePartner: vi.fn() }))
      .toEqual({ orgGroups: 1, partnerGroups: 0, pendingGroups: 1, fanOutGroups: 1, statusGroups: 1, agedGroups: 1 });
    expect(enqueueOrg.mock.calls).toEqual([
      ['o1', 'time_relative_sweep'], ['g2', 'pending_backstop'], ['f1', 'fan_out_backstop'], ['s1', 'status_backstop'],
      ['a1', 'age_backstop'],
    ]);
  });

  it('a failed backstop enqueue rejects the sweep after the rest are queued', async () => {
    discovered([]);
    pendingDiscovered([]);
    pendingDiscovered([{ id: 'f1' }]);
    pendingDiscovered([{ id: 's1' }]);
    pendingDiscovered([]);
    const failure = new Error('redis unavailable');
    const enqueueOrg = vi.fn().mockRejectedValueOnce(failure).mockResolvedValueOnce(undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(runTimeRelativeGroupSweep({ enqueueOrg, enqueuePartner: vi.fn() }))
      .rejects.toMatchObject({ name: 'AggregateError', errors: [failure] });
    expect(enqueueOrg.mock.calls).toEqual([['f1', 'fan_out_backstop'], ['s1', 'status_backstop']]);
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
