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
import { describe, expect, it, vi } from 'vitest';
import { sql } from 'drizzle-orm';

import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { deviceGroups, savedFilters } from '../../db/schema';
import { runSavedFilterConversion } from '../../jobs/savedFilterConversion';
import { decodeUnconvertedCursor, encodeUnconvertedCursor, listUnconvertedSavedFilters } from '../../routes/groupsUnconverted';
import { groupRoutes } from '../../routes/groups';
import { filterRoutes } from '../../routes/filters';
import { createOrganization, setupTestEnvironment } from './db-utils';
import { HAS_DB, WEB_RULE, call, memberOf, setup, unique } from './deviceGroupSaveFixtures';

const runDb = it.runIf(HAS_DB);

// Ids whose classification throws after its savepoint ran a real query (the save service's checks, wrapped).
const throwing = vi.hoisted(() => ({ ids: new Set<string>() }));
vi.mock('../../services/deviceGroupSave', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/deviceGroupSave')>();
  return {
    ...actual,
    checkConvertedOrgGroup: async (...args: Parameters<typeof actual.checkConvertedOrgGroup>) => {
      const checked = await actual.checkConvertedOrgGroup(...args);
      if (throwing.ids.has(args[0].id)) throw new Error('classification failed on purpose');
      return checked;
    },
  };
});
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

  runDb('pages with a cursor: page 1 is truncated with a nextCursor, page 2 holds the remaining problem rows; a cursor never widens the scope', async () => {
    const f = await setup();
    const other = await setup();
    const orgId = f.env.organization.id;
    const ids = Array.from({ length: 4 }, () => randomUUID()).sort();
    for (const id of ids.slice(0, 3)) await savedFilter(orgId, { id, conditions: '{not json' });
    await savedFilter(orgId, { id: ids[3] });
    await savedFilter(other.env.organization.id, { conditions: '{not json' });

    const page1 = await sys(() => listUnconvertedSavedFilters([orgId], { maxRows: 2 }));
    expect(page1.truncated).toBe(true);
    expect(page1.nextCursor).not.toBeNull();
    expect(page1.data.map((row) => row.id)).toEqual(ids.slice(0, 2));

    const page2 = await sys(() => listUnconvertedSavedFilters([orgId], { maxRows: 2, cursor: decodeUnconvertedCursor(page1.nextCursor!)! }));
    expect(page2).toMatchObject({ truncated: false, nextCursor: null });
    expect(page2.data.map((row) => row.id)).toEqual([ids[2]]);

    // A cursor naming another organization is only a position inside the caller's own scope.
    const foreign = encodeUnconvertedCursor({ orgId: '00000000-0000-0000-0000-000000000000', id: '00000000-0000-0000-0000-000000000000' });
    const scoped = await sys(() => listUnconvertedSavedFilters([orgId], { cursor: decodeUnconvertedCursor(foreign)! }));
    expect(scoped.data.map((row) => row.id)).toEqual(ids.slice(0, 3));

    // Through the route: a cursor is honoured, a malformed one is a 400.
    const viaRoute = await call(f, 'GET', `/groups/unconverted-saved-filters?cursor=${page1.nextCursor}`);
    expect(viaRoute.status).toBe(200);
    expect(viaRoute.body).toMatchObject({ truncated: false, nextCursor: null });
    expect(viaRoute.body.data.map((row: { id: string }) => row.id)).toEqual([ids[2]]);
    expect((await call(f, 'GET', '/groups/unconverted-saved-filters?cursor=not-a-cursor')).status).toBe(400);
  });

  runDb('a row whose classification throws a deterministic error is listed classification_failed through a real savepoint; the other rows are intact', async () => {
    const f = await setup();
    const orgId = f.env.organization.id;
    const ids = [randomUUID(), randomUUID(), randomUUID()].sort();
    await savedFilter(orgId, { id: ids[0], conditions: '{not json' });
    await savedFilter(orgId, { id: ids[1] });
    await savedFilter(orgId, { id: ids[2], conditions: { operator: 'AND', conditions: [{ field: 'noSuchField', operator: 'equals', value: 1 }] } });
    // The middle row's classification fails inside its savepoint, after a real query ran there.
    throwing.ids.add(ids[1]!);

    const res = await call(f, 'GET', '/groups/unconverted-saved-filters');

    expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBe(200);
    const reasons = (res.body.data as Array<{ id: string; reason: string; details: string[] }>).map((row) => [row.id, row.reason]);
    expect(reasons).toEqual([[ids[0], 'invalid_json'], [ids[1], 'classification_failed'], [ids[2], 'invalid_filter']]);
    expect(res.body.data[1].details).toEqual(['classification failed on purpose']);
  });

  runDb('a stored rule nested deeper than a rule may be is listed invalid_filter with its rule as null, and GET /filters still answers (#13435)', async () => {
    const f = await setup();
    const orgId = f.env.organization.id;
    const levels = 4000;
    const deepText = '{"operator":"AND","conditions":['.repeat(levels) + '{"field":"hostname","operator":"equals","value":"x"}' + ']}'.repeat(levels);
    // Deeper than the response serializer can walk on any platform measured (Linux ~1,830, macOS ~3,300 levels).
    expect(() => JSON.stringify(JSON.parse(deepText)), 'fixture must be too deep to serialize').toThrow(RangeError);
    const ids = [randomUUID(), randomUUID(), randomUUID()].sort();
    // Stored as a jsonb object (cast in Postgres: the client could not serialize it) and as JSON text.
    await sys(() => db.execute(sql`INSERT INTO saved_filters (id, org_id, name, conditions) VALUES (${ids[0]}, ${orgId}, ${unique('deep')}, ${deepText}::jsonb)`));
    await savedFilter(orgId, { id: ids[1], conditions: deepText });
    await savedFilter(orgId, { id: ids[2], conditions: { operator: 'AND', conditions: [{ field: 'noSuchField', operator: 'equals', value: 1 }] } });

    const res = await call(f, 'GET', '/groups/unconverted-saved-filters');

    expect(res.status, JSON.stringify(res.body).slice(0, 300)).toBe(200);
    const rows = res.body.data as Array<{ id: string; reason: string; details: string[]; conditions: unknown }>;
    expect(rows.map((row) => [row.id, row.reason])).toEqual([[ids[0], 'invalid_filter'], [ids[1], 'invalid_filter'], [ids[2], 'invalid_filter']]);
    expect(rows[0]!.details).toEqual(['The rule is nested more than 200 levels deep']);
    expect(rows[0]!.conditions).toBeNull();
    // The JSON text reaches the route parsed (the jsonb column mapping parses a stored string), so it is null too.
    expect(rows[1]!.conditions).toBeNull();

    const filtersApp = new Hono().route('/filters', filterRoutes);
    const get = async (path: string) => {
      const response = await filtersApp.request(path, { headers: { Authorization: `Bearer ${f.token}` } });
      return { status: response.status, body: await response.json().catch(() => null) };
    };
    const filters = await get('/filters');
    expect(filters.status, JSON.stringify(filters.body).slice(0, 300)).toBe(200);
    const listed = new Map((filters.body.data as Array<{ id: string; conditions: unknown }>).map((row) => [row.id, row.conditions]));
    expect(listed.get(ids[0]!)).toBeNull();
    const one = await get(`/filters/${ids[0]}`);
    expect(one.status).toBe(200);
    expect(one.body.data.conditions).toBeNull();

    const report = await runSavedFilterConversion('report', { orgIds: [orgId], store: null });
    expect(report.skipped.invalid_filter).toBe(3);
  });

  runDb('is not taken for a group id', async () => {
    const f = await setup();
    const res = await call(f, 'GET', '/groups/unconverted-saved-filters');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ data: [], truncated: false, nextCursor: null });
  });
});

function eqId(id: string) {
  return sql`${savedFilters.id} = ${id}`;
}
