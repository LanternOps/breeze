import { beforeEach, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ transaction: vi.fn() }));
vi.mock('drizzle-orm/postgres-js', () => ({ drizzle: () => ({ transaction: m.transaction }) }));
vi.mock('postgres', () => ({ default: vi.fn(() => Object.assign(vi.fn(), { options: { parsers: {}, serializers: {} } })) }));
vi.mock('../services/sentry', () => ({ captureMessage: vi.fn(), captureException: vi.fn() }));
import { __resetDbContextCountsForTests, getDbContextCounts } from './dbContextCounts';
import { withArchivedOrgReadContext, withDbAccessContext, withSystemDbAccessContext, withDbTransaction, runOutsideDbContext } from './index';

const ORG = '11111111-1111-4111-8111-111111111111';
const org = { scope: 'organization' as const, orgId: 'org', accessibleOrgIds: ['org'], userId: 'user', label: 'x.org' };

function tx(): Record<string, unknown> {
  const t: Record<string, unknown> = { execute: vi.fn(async () => []) };
  t.transaction = vi.fn(async (fn: (inner: unknown) => unknown) => fn(t));
  return t;
}

beforeEach(() => {
  m.transaction.mockReset();
  m.transaction.mockImplementation(async (fn) => fn(tx()));
  __resetDbContextCountsForTests();
});

it('counts one per top-level context, by label and scope', async () => {
  await withSystemDbAccessContext(async () => 1, 'job.a');
  await withDbAccessContext(org, async () => 1);
  await withSystemDbAccessContext(async () => 1);
  const rows = getDbContextCounts();
  expect(rows).toEqual(expect.arrayContaining([
    { label: 'job.a', scope: 'system', count: 1 },
    { label: 'x.org', scope: 'organization', count: 1 },
    { label: 'unlabelled', scope: 'system', count: 1 },
  ]));
  expect(m.transaction).toHaveBeenCalledTimes(3);
});

it('does not count a nested context or a savepoint', async () => {
  await withSystemDbAccessContext(async () => {
    await withSystemDbAccessContext(async () => 1, 'inner');
    await withDbAccessContext(org, async () => 1);
    await withDbTransaction(async () => 1);
  }, 'outer');
  expect(getDbContextCounts()).toEqual([{ label: 'outer', scope: 'system', count: 1 }]);
});

it('counts an isolation-level context once when top-level, and not when it is refused nested', async () => {
  await withDbAccessContext(org, async () => 1, { isolationLevel: 'serializable' });
  expect(getDbContextCounts()).toEqual([{ label: 'x.org', scope: 'organization', count: 1 }]);
  __resetDbContextCountsForTests();
  await withSystemDbAccessContext(async () => {
    await expect(withDbAccessContext(org, async () => 1, { isolationLevel: 'serializable' })).rejects.toThrow();
  }, 'outer');
  expect(getDbContextCounts()).toEqual([{ label: 'outer', scope: 'system', count: 1 }]);
});

it('counts a context opened outside the held one (its own transaction) and one whose fn throws', async () => {
  await withSystemDbAccessContext(async () => {
    await runOutsideDbContext(() => withSystemDbAccessContext(async () => 1, 'escaped'));
  }, 'outer');
  expect(getDbContextCounts()).toEqual(expect.arrayContaining([
    { label: 'outer', scope: 'system', count: 1 },
    { label: 'escaped', scope: 'system', count: 1 },
  ]));
  __resetDbContextCountsForTests();
  await expect(withSystemDbAccessContext(async () => { throw new Error('boom'); }, 'throws')).rejects.toThrow('boom');
  expect(getDbContextCounts()).toEqual([{ label: 'throws', scope: 'system', count: 1 }]);
});

it('counts the archived-org read context', async () => {
  await withArchivedOrgReadContext([ORG], async () => 1);
  expect(getDbContextCounts()).toEqual([{ label: 'archivedOrgRead', scope: 'partner', count: 1 }]);
});
