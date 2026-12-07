/**
 * `GET /groups/unconverted-saved-filters` (#13184 W2a, contract C10) against
 * real Postgres and Redis: the caller's unconverted saved filters that the
 * conversion refuses (recomputed on read, nothing evaluated), plus the rows
 * whose conversion failed evaluation, scoped to the caller's organizations as
 * `GET /filters` is.
 */
import './setup';

import { randomUUID } from 'crypto';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';

import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { deviceGroups, savedFilters } from '../../db/schema';
import { runSavedFilterConversion } from '../../jobs/savedFilterConversion';
import { groupRoutes } from '../../routes/groups';
import { filterRoutes } from '../../routes/filters';
import { createOrganization, setupTestEnvironment } from './db-utils';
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

  runDb('a rule with a group condition that is not a UUID does not fail the list; the row is convertible, so not listed', async () => {
    const f = await setup();
    const byName = await savedFilter(f.env.organization.id, { conditions: { operator: 'OR', conditions: [{ field: 'groupId', operator: 'equals', value: 'Servers' }] } });
    const refused = await savedFilter(f.env.organization.id, { conditions: '{not json' });

    const res = await call(f, 'GET', '/groups/unconverted-saved-filters');
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    const ids = (res.body.data as Array<{ id: string }>).map((row) => row.id);
    expect(ids).toEqual([refused.id]);
    expect(ids).not.toContain(byName.id);
  });

  runDb('a row whose id another organization holds as a group is listed id_conflict, as the job counts it', async () => {
    const f = await setup();
    const other = await setup();
    const [foreign] = await sys(() => db.insert(deviceGroups).values({
      orgId: other.env.organization.id, name: unique('foreign'), type: 'static',
    }).returning());
    await savedFilter(f.env.organization.id, { id: foreign!.id });

    const res = await call(f, 'GET', '/groups/unconverted-saved-filters');
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([expect.objectContaining({ id: foreign!.id, reason: 'id_conflict', details: ['A device group with this id already exists'] })]);
    expect(JSON.stringify(res.body)).not.toContain(other.env.organization.id);

    const report = await runSavedFilterConversion('report', { orgIds: [f.env.organization.id], store: null });
    expect(report.skipped.id_conflict).toBe(1);
    expect(report.wouldConvert).toBe(0);
  });

  runDb('an organization caller keeps its own organization whatever orgId says; answers truncated and retryStateAvailable; a non-UUID orgId is a 400', async () => {
    const f = await setup();
    const other = await setup();
    const mine = await savedFilter(f.env.organization.id, { conditions: '{not json' });
    await savedFilter(other.env.organization.id, { conditions: '{not json' });

    const all = await call(f, 'GET', '/groups/unconverted-saved-filters');
    expect(all.status).toBe(200);
    expect(all.body).toMatchObject({ truncated: false, retryStateAvailable: expect.any(Boolean) });
    expect(all.body.data.map((row: { id: string }) => row.id)).toEqual([mine.id]);

    const otherOrg = await call(f, 'GET', `/groups/unconverted-saved-filters?orgId=${other.env.organization.id}`);
    expect(otherOrg.status).toBe(200);
    expect(otherOrg.body.data.map((row: { id: string }) => row.id)).toEqual([mine.id]);

    expect((await call(f, 'GET', '/groups/unconverted-saved-filters?orgId=nope')).status).toBe(400);
  });

  runDb('a partner caller: ?orgId= narrows to that organization; an organization outside its access is refused as the /filters pinned-org check refuses it', async () => {
    const env = await setupTestEnvironment({ scope: 'partner' });
    const orgB = await createOrganization({ partnerId: env.partner.id });
    const outsider = await setupTestEnvironment();
    const app = new Hono();
    app.route('/groups', groupRoutes);
    app.route('/filters', filterRoutes);
    const request = (path: string, init: RequestInit = {}) => app.request(path, {
      ...init, headers: { Authorization: `Bearer ${env.token}`, 'Content-Type': 'application/json' },
    });
    const a = await savedFilter(env.organization.id, { conditions: '{not json' });
    const b = await savedFilter(orgB.id, { conditions: '{not json' });
    const ids = async (res: Response) => ((await res.json()) as { data: Array<{ id: string }> }).data.map((row) => row.id).sort();

    const all = await request('/groups/unconverted-saved-filters');
    expect(all.status).toBe(200);
    expect(await ids(all)).toEqual([a.id, b.id].sort());

    const pinned = await request(`/groups/unconverted-saved-filters?orgId=${env.organization.id}`);
    expect(pinned.status).toBe(200);
    expect(await ids(pinned)).toEqual([a.id]);

    const outside = await request(`/groups/unconverted-saved-filters?orgId=${outsider.organization.id}`);
    const filtersOutside = await request(`/filters/preview?orgId=${outsider.organization.id}`, {
      method: 'POST', body: JSON.stringify({ conditions: WEB_RULE }),
    });
    expect(filtersOutside.status).toBe(403);
    expect(outside.status).toBe(filtersOutside.status);
    expect(await outside.json()).toEqual(await filtersOutside.json());
  });

  runDb('is not taken for a group id', async () => {
    const f = await setup();
    const res = await call(f, 'GET', '/groups/unconverted-saved-filters');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ data: [], truncated: false });
  });
});

function eqId(id: string) {
  return sql`${savedFilters.id} = ${id}`;
}
