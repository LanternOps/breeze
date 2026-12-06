/**
 * `GET /groups/unconverted-saved-filters` (#13184 W2a, contract C10) against
 * real Postgres and Redis: the caller's unconverted saved filters that the
 * conversion refuses (recomputed on read, nothing evaluated), plus the rows
 * whose conversion failed evaluation, scoped to the caller's organizations as
 * `GET /filters` is.
 */
import './setup';

import { randomUUID } from 'crypto';
import { describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';

import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { deviceGroups, savedFilters } from '../../db/schema';
import { runSavedFilterConversion } from '../../jobs/savedFilterConversion';
import { HAS_DB, WEB_RULE, call, memberOf, setup, unique } from './deviceGroupSaveFixtures';

const runDb = it.runIf(HAS_DB);
const sys = <T>(fn: () => Promise<T>) => runOutsideDbContext(() => withSystemDbAccessContext(fn));

async function savedFilter(orgId: string, values: Partial<typeof savedFilters.$inferInsert> = {}) {
  return sys(async () => {
    const [row] = await db.insert(savedFilters).values({ orgId, name: unique('filter'), conditions: WEB_RULE, ...values }).returning();
    return row!;
  });
}

describe('GET /groups/unconverted-saved-filters', () => {
  runDb('lists the caller\'s refused rows with their reason, and not valid, converted or other organizations\' rows', async () => {
    const f = await setup();
    const other = await setup();
    const unknownField = { operator: 'AND', conditions: [{ field: 'noSuchField', operator: 'equals', value: 1 }] };
    const invalid = await savedFilter(f.env.organization.id, { conditions: unknownField, description: 'Broken' });
    const badJson = await savedFilter(f.env.organization.id, { conditions: '{not json' });
    await savedFilter(f.env.organization.id);
    const converted = await savedFilter(f.env.organization.id, { conditions: unknownField });
    await sys(() => db.update(savedFilters).set({ convertedAt: new Date() }).where(eqId(converted.id)));
    await savedFilter(other.env.organization.id, { conditions: unknownField });

    const res = await call(f, 'GET', '/groups/unconverted-saved-filters');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const byId = new Map((res.body.data as any[]).map((row) => [row.id, row]));
    expect([...byId.keys()].sort()).toEqual([invalid.id, badJson.id].sort());
    expect(byId.get(invalid.id)).toMatchObject({
      orgId: f.env.organization.id, name: invalid.name, description: 'Broken', conditions: unknownField, reason: 'invalid_filter',
    });
    expect(byId.get(invalid.id).details.length).toBeGreaterThan(0);
    expect(byId.get(badJson.id)).toMatchObject({ reason: 'invalid_json' });
  });

  runDb('lists a row whose conversion failed evaluation, with reason evaluation_failed', async () => {
    const f = await setup();
    const filterId = randomUUID();
    await sys(() => db.insert(deviceGroups).values({
      orgId: f.env.organization.id, name: unique('broken ref'), type: 'dynamic', filterFieldsUsed: ['groupId', 'status'],
      filterConditions: { operator: 'AND', conditions: [...memberOf(filterId).conditions, { field: 'status', operator: 'equals', value: 'not-a-status' }] },
    }));
    await savedFilter(f.env.organization.id, { id: filterId });
    const report = await runSavedFilterConversion('enforce', { orgIds: [f.env.organization.id] });
    expect(report.skipped.evaluation_failed).toBe(1);

    const res = await call(f, 'GET', '/groups/unconverted-saved-filters');
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([expect.objectContaining({ id: filterId, reason: 'evaluation_failed' })]);
  });

  runDb('is not taken for a group id', async () => {
    const f = await setup();
    const res = await call(f, 'GET', '/groups/unconverted-saved-filters');
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([]);
  });
});

function eqId(id: string) {
  return sql`${savedFilters.id} = ${id}`;
}
