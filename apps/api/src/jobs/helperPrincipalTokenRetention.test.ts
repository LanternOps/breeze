import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { expect, it, vi } from 'vitest';
import { db, withSystemDbAccessContext } from '../db';
import { initializeHelperPrincipalTokenRetention, runHelperPrincipalTokenRetention } from './helperPrincipalTokenRetention';
import { jobSchedule } from './scheduleRegistry';

const { schedule, attach } = vi.hoisted(() => ({ schedule: vi.fn(), attach: vi.fn() }));
vi.mock('bullmq', () => ({
  Queue: class { upsertJobScheduler = schedule; close = vi.fn(); },
  Worker: class { on = vi.fn(); close = vi.fn(); },
}));
vi.mock('../services/redis', () => ({ getBullMQConnection: vi.fn(() => ({})) }));
vi.mock('./workerObservability', () => ({ attachWorkerObservability: attach }));
vi.mock('../db', () => ({
  db: { execute: vi.fn() },
  runOutsideDbContext: (fn: () => unknown) => fn(),
  withSystemDbAccessContext: vi.fn((fn: () => unknown) => fn()),
}));

it('deletes in fresh system transactions until a short batch, using the seven-day cutoff', async () => {
  const execute = vi.mocked(db.execute);
  execute.mockResolvedValueOnce({ count: 1000 } as never).mockResolvedValueOnce({ count: 1 } as never);
  expect(await runHelperPrincipalTokenRetention()).toMatchObject({ deleted: 1001, batches: 2, hasMore: false });
  expect(withSystemDbAccessContext).toHaveBeenCalledTimes(2);
  expect(execute).toHaveBeenCalledTimes(2);
  for (const [query] of execute.mock.calls) {
    const statement = new PgDialect().sqlToQuery(typeof query === 'string' ? sql.raw(query) : query.getSQL());
    expect(statement.sql).toMatch(/DELETE FROM helper_principal_tokens/i);
    expect(statement.sql).toMatch(/coalesce\(revoked_at, expires_at\) < now\(\) - interval '7 days'/i);
    expect(statement.params).toEqual([1000]);
  }
});

it('registers a daily sweep and its readiness consumer', async () => {
  await initializeHelperPrincipalTokenRetention();
  expect(schedule).toHaveBeenCalledWith('helper-principal-token-retention',
    { pattern: jobSchedule('helper-principal-token-retention') }, expect.objectContaining({ name: 'sweep' }));
  expect(attach).toHaveBeenCalledWith(expect.anything(), 'helperPrincipalTokenRetention');
});
