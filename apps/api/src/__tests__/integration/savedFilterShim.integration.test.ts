/**
 * The `/filters` compatibility shim against real Postgres and real auth
 * (#13184, contract C8), with rows converted by the real conversion job.
 *
 * A converted saved filter is served from its device group (same id), under
 * the group routes' visibility; a write to it answers 410 (404 when its
 * group is gone) and changes nothing; PATCH validates the rule; and a PATCH
 * or DELETE that waits on the row lock of a conversion that commits answers
 * 410 and changes nothing. (A PATCH that commits before the conversion's mark
 * rolls the conversion back: savedFilterConversion.integration.test.ts.)
 */
import './setup';

import { and, eq, sql } from 'drizzle-orm';
import { describe, expect, it } from 'vitest';
import { ERROR_CODES } from '@breeze/shared';

import { db, runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import { deviceGroups, organizationUsers, savedFilters } from '../../db/schema';
import { filterRoutes } from '../../routes/filters';
import { runSavedFilterConversion } from '../../jobs/savedFilterConversion';
import { clearPermissionCache } from '../../services/permissions';
import { HAS_DB, WEB_RULE, WINDOWS_RULE, call, groupRow, setup, unique, type Fixture } from './deviceGroupSaveFixtures';

const runDb = it.runIf(HAS_DB);

const sys = <T>(fn: () => Promise<T>) => runOutsideDbContext(() => withSystemDbAccessContext(fn));

async function shimFixture(): Promise<Fixture> {
  const f = await setup();
  f.app.route('/filters', filterRoutes);
  return f;
}

async function savedFilter(orgId: string, values: Partial<typeof savedFilters.$inferInsert> = {}) {
  return sys(async () => {
    const [row] = await db.insert(savedFilters).values({ orgId, name: unique('filter'), conditions: WEB_RULE, ...values }).returning();
    return row!;
  });
}

async function filterRow(id: string) {
  const [row] = await sys(() => db.select().from(savedFilters).where(eq(savedFilters.id, id)));
  return row;
}

function convert(orgId: string) {
  return runSavedFilterConversion('enforce', { orgIds: [orgId], store: null });
}

/** Waits until a backend blocked by `holder` runs a statement matching `query` and reports a lock wait. */
async function waitForWaiterOn(holder: number, query: RegExp): Promise<void> {
  const deadline = Date.now() + 10_000;
  let last: unknown;
  while (Date.now() < deadline) {
    const rows = await sys(() => db.execute<{ query: string; wait_event_type: string | null }>(sql`
      SELECT query, wait_event_type FROM pg_stat_activity WHERE ${holder}::int = ANY(pg_blocking_pids(pid))`));
    last = rows;
    if (rows.some((row) => row.wait_event_type === 'Lock' && query.test(row.query))) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`No statement matching ${query} waited on backend ${holder} (last: ${JSON.stringify(last)})`);
}

describe('/filters shim over converted saved filters', () => {
  runDb('GET /filters lists a converted row from its group (current name), flagged converted', async () => {
    const f = await shimFixture();
    const orgId = f.env.organization.id;
    const row = await savedFilter(orgId, { description: 'Web hosts', createdBy: f.env.user.id });
    expect((await convert(orgId)).converted).toBe(1);

    const renamed = unique('renamed');
    const patch = await call(f, 'PATCH', `/groups/${row.id}`, { name: renamed });
    expect(patch.status).toBe(200);
    const later = await savedFilter(orgId, { conditions: WINDOWS_RULE });

    const res = await f.app.request('/filters', { headers: { Authorization: `Bearer ${f.token}` } });
    expect(res.status).toBe(200);
    expect(res.headers.get('Deprecation')).toBe('true');
    expect(res.headers.get('Sunset')).toBe('Sun, 31 Jan 2027 23:59:59 GMT');
    const body = await res.json() as { data: Array<Record<string, unknown>>; total: number };
    const byId = new Map(body.data.map((item) => [item.id, item]));
    expect(byId.get(row.id)).toMatchObject({
      id: row.id, orgId, name: renamed, description: 'Web hosts', conditions: WEB_RULE, createdBy: f.env.user.id, converted: true,
    });
    expect(byId.get(later.id)).toMatchObject({ converted: false, conditions: WINDOWS_RULE });
    expect(body.total).toBe(2);

    const one = await call(f, 'GET', `/filters/${row.id}`);
    expect(one.status).toBe(200);
    expect(one.body.data).toMatchObject({ id: row.id, name: renamed, converted: true });
  });

  runDb('PATCH and DELETE of a converted id answer 410 and change neither the row nor the group', async () => {
    const f = await shimFixture();
    const orgId = f.env.organization.id;
    const row = await savedFilter(orgId);
    expect((await convert(orgId)).converted).toBe(1);
    const rowBefore = await filterRow(row.id);
    const groupBefore = await groupRow(row.id);

    const patch = await call(f, 'PATCH', `/filters/${row.id}`, { name: 'changed', conditions: WINDOWS_RULE });
    expect(patch.status).toBe(410);
    expect(patch.body).toEqual({
      error: 'This saved filter is now a device group. Edit or delete it under /groups.',
      code: ERROR_CODES.SAVED_FILTER_CONVERTED,
      groupId: row.id,
    });
    const del = await call(f, 'DELETE', `/filters/${row.id}`);
    expect(del.status).toBe(410);
    expect(del.body.code).toBe(ERROR_CODES.SAVED_FILTER_CONVERTED);

    expect(await filterRow(row.id)).toEqual(rowBefore);
    expect(await groupRow(row.id)).toEqual(groupBefore);
  });

  runDb('a site-restricted org user sees no converted (org-wide) group through /filters', async () => {
    const f = await shimFixture();
    const orgId = f.env.organization.id;
    const row = await savedFilter(orgId);
    expect((await convert(orgId)).converted).toBe(1);
    const unconverted = await savedFilter(orgId, { conditions: WINDOWS_RULE });

    await sys(() => db.update(organizationUsers).set({ siteIds: [f.env.site.id] })
      .where(and(eq(organizationUsers.userId, f.env.user.id), eq(organizationUsers.orgId, orgId))));
    await clearPermissionCache(f.env.user.id);

    const list = await call(f, 'GET', '/filters');
    expect(list.status).toBe(200);
    expect(list.body.data.map((item: { id: string }) => item.id)).toEqual([unconverted.id]);
    expect((await call(f, 'GET', `/filters/${row.id}`)).status).toBe(404);
    expect((await call(f, 'POST', `/filters/${row.id}/preview`)).status).toBe(404);
    // Writes to it answer 404 too (not 410, which would name a group the caller cannot see), and change nothing.
    const before = await filterRow(row.id);
    expect((await call(f, 'PATCH', `/filters/${row.id}`, { name: 'changed' })).status).toBe(404);
    expect((await call(f, 'DELETE', `/filters/${row.id}`)).status).toBe(404);
    expect(await filterRow(row.id)).toEqual(before);
    // The unconverted row stays readable, as before the shim.
    expect((await call(f, 'GET', `/filters/${unconverted.id}`)).status).toBe(200);
  });

  runDb('PATCH with an invalid rule answers 400, as POST does, and leaves the row unchanged', async () => {
    const f = await shimFixture();
    const row = await savedFilter(f.env.organization.id);
    const before = await filterRow(row.id);

    const res = await call(f, 'PATCH', `/filters/${row.id}`, {
      conditions: { operator: 'AND', conditions: [{ field: 'noSuchField', operator: 'equals', value: 1 }] },
    });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: 'Invalid filter conditions' });
    expect(res.body.details.length).toBeGreaterThan(0);
    expect(await filterRow(row.id)).toEqual(before);
  });

  runDb('PATCH and DELETE of a converted row whose group was deleted answer 404, as GET does', async () => {
    const f = await shimFixture();
    const orgId = f.env.organization.id;
    const row = await savedFilter(orgId);
    expect((await convert(orgId)).converted).toBe(1);
    expect((await call(f, 'DELETE', `/groups/${row.id}`)).status).toBe(200);
    const before = await filterRow(row.id);

    expect((await call(f, 'GET', `/filters/${row.id}`)).status).toBe(404);
    expect((await call(f, 'PATCH', `/filters/${row.id}`, { name: 'changed' })).status).toBe(404);
    expect((await call(f, 'DELETE', `/filters/${row.id}`)).status).toBe(404);
    expect(await filterRow(row.id)).toEqual(before);
  });

  for (const method of ['PATCH', 'DELETE'] as const) {
    runDb(`race: a ${method} waiting on the row lock of a conversion that then commits answers 410 and leaves the row as converted`, async () => {
      const f = await shimFixture();
      const orgId = f.env.organization.id;
      const row = await savedFilter(orgId);

      // A side transaction does what a conversion does (the group with the
      // row's id, then the mark) and holds its locks until released.
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      let markedAt!: (pid: number) => void;
      const marked = new Promise<number>((resolve) => { markedAt = resolve; });
      const side = sys(async () => {
        await db.insert(deviceGroups).values({
          id: row.id, orgId, name: unique('converted'), type: 'dynamic', filterConditions: WEB_RULE, filterFieldsUsed: ['hostname'],
        });
        await db.update(savedFilters).set({ convertedAt: new Date() }).where(eq(savedFilters.id, row.id));
        const [me] = await db.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
        markedAt(Number(me!.pid));
        await held;
      });

      let pending: Promise<{ status: number; body: any }> | undefined;
      try {
        const holder = await marked;
        // The request reads the row as unconverted (the mark is not committed),
        // then its conditional write waits on the row lock.
        pending = call(f, method, `/filters/${row.id}`, method === 'PATCH' ? { name: 'changed', conditions: WINDOWS_RULE } : undefined);
        await waitForWaiterOn(holder, method === 'PATCH' ? /^update "saved_filters"/i : /^delete from "saved_filters"/i);
      } finally {
        release();
        await side;
      }
      const res = await pending!;

      expect(res.status, JSON.stringify(res.body)).toBe(410);
      expect(res.body).toMatchObject({ code: ERROR_CODES.SAVED_FILTER_CONVERTED, groupId: row.id });
      const after = await filterRow(row.id);
      expect(after!.convertedAt).not.toBeNull();
      expect(after!.name).toBe(row.name);
      expect(after!.conditions).toEqual(WEB_RULE);
    });
  }
});
