/**
 * The `/filters` compatibility shim against real Postgres and real auth
 * (#13184, contract C8), with rows converted by the real conversion job.
 *
 * A converted saved filter is served from its device group (same id), under
 * the group routes' visibility; a write to it answers 410 and changes
 * nothing; and a PATCH racing the conversion either lands (the conversion
 * then rolls back and retries) or answers 410 (when the conversion won).
 */
import './setup';

import { and, eq } from 'drizzle-orm';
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

function convert(orgId: string, beforeMark?: (row: { id: string; orgId: string }) => Promise<void>) {
  return runSavedFilterConversion('enforce', { orgIds: [orgId], store: null, beforeMark });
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
    // The unconverted row stays readable, as before the shim.
    expect((await call(f, 'GET', `/filters/${unconverted.id}`)).status).toBe(200);
  });

  runDb('race, PATCH wins: an edit committed before the mark rolls the conversion back', async () => {
    const f = await shimFixture();
    const orgId = f.env.organization.id;
    const row = await savedFilter(orgId);
    let patchStatus = 0;

    const report = await convert(orgId, async () => {
      // The conversion holds no lock on the saved filter: the edit commits on
      // its own connection, in its own request context.
      const patched = await runOutsideDbContext(() => call(f, 'PATCH', `/filters/${row.id}`, { conditions: WINDOWS_RULE }));
      patchStatus = patched.status;
    });

    expect(patchStatus).toBe(200);
    expect(report).toMatchObject({ converted: 0, retryNextRun: 1 });
    expect(await groupRow(row.id)).toBeUndefined();
    const after = await filterRow(row.id);
    expect(after!.conditions).toEqual(WINDOWS_RULE);
    expect(after!.convertedAt).toBeNull();
    const groups = await sys(() => db.select({ id: deviceGroups.id }).from(deviceGroups).where(eq(deviceGroups.orgId, orgId)));
    expect(groups).toEqual([]);
  });

  runDb('race, conversion wins: a PATCH after the conversion answers 410 and leaves the row as converted', async () => {
    const f = await shimFixture();
    const orgId = f.env.organization.id;
    const row = await savedFilter(orgId);
    expect((await convert(orgId)).converted).toBe(1);
    const before = await filterRow(row.id);

    const patched = await call(f, 'PATCH', `/filters/${row.id}`, { conditions: WINDOWS_RULE });

    expect(patched.status).toBe(410);
    expect(patched.body).toMatchObject({ code: ERROR_CODES.SAVED_FILTER_CONVERTED, groupId: row.id });
    const after = await filterRow(row.id);
    expect(after).toEqual(before);
    expect(after!.conditions).toEqual(WEB_RULE);
    expect((await groupRow(row.id))!.filterConditions).toEqual(WEB_RULE);
  });
});
