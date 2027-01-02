/**
 * Which AI Operator tasks a caller with a site limit may read: only those whose
 * device is in one of the caller's sites. The list, the detail and
 * `findVisibleTask` share one rule, so each case here runs against all three.
 * The predicate is rendered to SQL; `aiOperatorTaskRead.integration.test.ts`
 * runs the same cases against Postgres.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

const { predicates, joins } = vi.hoisted(() => ({ predicates: [] as unknown[], joins: [] as unknown[] }));

vi.mock('../../db', () => {
  const chain: Record<string, unknown> = {};
  Object.assign(chain, {
    from: () => chain,
    leftJoin: (table: unknown) => { joins.push(table); return chain; },
    $dynamic: () => chain,
    where: (predicate: unknown) => { predicates.push(predicate); return chain; },
    orderBy: () => chain,
    limit: () => Promise.resolve([]),
  });
  return { db: { select: () => chain }, hasDbAccessContext: () => true };
});

import { devices } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { findVisibleTask, listOperatorTasks, loadOperatorTaskDetail } from './taskReadQueries';

const TASK_ID = '55555555-5555-4555-8555-555555555555';
const SITE_A = '99999999-9999-4999-8999-999999999999';
const SITE_B = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const authWith = (allowedSiteIds: unknown) =>
  ({ orgCondition: () => undefined, allowedSiteIds }) as unknown as AuthContext;

const READS: Array<[string, (auth: AuthContext) => Promise<unknown>]> = [
  ['listOperatorTasks', (auth) => listOperatorTasks(auth, { limit: 25 })],
  ['loadOperatorTaskDetail', (auth) => loadOperatorTaskDetail(auth, TASK_ID)],
  ['findVisibleTask', (auth) => findVisibleTask(auth, TASK_ID)],
];

const dialect = new PgDialect();
async function rendered(read: (auth: AuthContext) => Promise<unknown>, allowedSiteIds: unknown) {
  await read(authWith(allowedSiteIds));
  const predicate = predicates[0] as SQL | undefined;
  return predicate ? dialect.sqlToQuery(predicate) : { sql: '', params: [] };
}

beforeEach(() => {
  predicates.length = 0;
  joins.length = 0;
});

describe.each(READS)('%s: site limit', (_name, read) => {
  it('asks for a device in one of the allowed sites, with no way in for a task without a device', async () => {
    const { sql, params } = await rendered(read, [SITE_A, SITE_B]);
    expect(sql).toMatch(/"devices"\."site_id" in \(\$\d+, \$\d+\)/);
    expect(params).toEqual(expect.arrayContaining([SITE_A, SITE_B]));
    expect(sql).not.toContain('"device_id" is null');
    expect(sql).not.toContain(' or ');
    expect(joins).toContain(devices);
  });

  it('matches nothing for a caller without any site', async () => {
    const { sql } = await rendered(read, []);
    expect(sql).toMatch(/\bfalse\b/);
    expect(sql).not.toContain('"device_id" is null');
  });

  it.each([['null', null], ['a string', SITE_A]])('matches nothing when the allowlist is %s', async (_label, malformed) => {
    const { sql } = await rendered(read, malformed);
    expect(sql).toMatch(/\bfalse\b/);
  });

  it('adds no site condition for a caller without a site limit', async () => {
    const { sql } = await rendered(read, undefined);
    expect(sql).not.toContain('site_id');
    expect(sql).not.toMatch(/\bfalse\b/);
  });
});
