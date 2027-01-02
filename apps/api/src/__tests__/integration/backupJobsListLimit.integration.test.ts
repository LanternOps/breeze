/**
 * GET /backup/jobs?limit= on real Postgres: the newest jobs in the list's own
 * order, inside the same organization and site limits as the full list.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { getTestDb } from './setup';
import { createDevice, createSite, setupTestEnvironment } from './db-utils';
import { backupConfigs, backupJobs, organizationUsers } from '../../db/schema';
import { backupRoutes } from '../../routes/backup';
import { clearPermissionCache } from '../../services/permissions';

const READ = [{ resource: 'organizations', action: 'read' }, { resource: 'devices', action: 'read' }];

const app = new Hono().route('/api/v1/backup', backupRoutes);

const list = (token: string, query: string) =>
  app.request(`/api/v1/backup/jobs?${query}`, { headers: { Authorization: `Bearer ${token}` } });

async function listedIds(token: string, query: string): Promise<string[]> {
  const res = await list(token, query);
  expect(res.status, await res.clone().text()).toBe(200);
  return ((await res.json()) as { data: Array<{ id: string }> }).data.map((job) => job.id);
}

/** Jobs created at the given minutes, inserted in the given order; returns their ids. */
async function createJobs(orgId: string, deviceId: string, minutes: number[]): Promise<string[]> {
  const testDb = getTestDb();
  const [config] = await testDb.insert(backupConfigs)
    .values({ orgId, name: `List limit ${randomUUID().slice(0, 8)}`, type: 'file', provider: 'local', providerConfig: {} })
    .returning({ id: backupConfigs.id });
  const rows = minutes.map((minute, i) => ({
    id: randomUUID(),
    orgId,
    configId: config!.id,
    deviceId,
    status: 'completed' as const,
    type: 'scheduled' as const,
    createdAt: new Date(Date.UTC(2026, 0, 1, 0, minute)),
    // Jobs of one occurrence share created_at; the later start comes first.
    startedAt: new Date(Date.UTC(2026, 0, 1, 1, i)),
  }));
  await testDb.insert(backupJobs).values(rows);
  return rows.map((row) => row.id);
}

describe('GET /backup/jobs limit', () => {
  it('returns the newest jobs in list order, and every job without a limit', async () => {
    const env = await setupTestEnvironment({ scope: 'organization', rolePermissions: READ });
    const device = await createDevice({ orgId: env.organization.id, siteId: env.site.id });
    const [oldest, newest, tieEarly, tieLate] = await createJobs(env.organization.id, device.id, [1, 9, 5, 5]);
    const all = [newest, tieLate, tieEarly, oldest];

    expect(await listedIds(env.token, `deviceId=${device.id}`)).toEqual(all);
    expect(await listedIds(env.token, `deviceId=${device.id}&limit=2`)).toEqual(all.slice(0, 2));
    expect(await listedIds(env.token, `deviceId=${device.id}&limit=500`)).toEqual(all);
  });

  it('never fills the limit with jobs of another organization', async () => {
    const env = await setupTestEnvironment({ scope: 'organization', rolePermissions: READ });
    const other = await setupTestEnvironment({ scope: 'organization', rolePermissions: READ });
    const own = await createDevice({ orgId: env.organization.id, siteId: env.site.id });
    const foreign = await createDevice({ orgId: other.organization.id, siteId: other.site.id });
    const ownIds = await createJobs(env.organization.id, own.id, [1]);
    await createJobs(other.organization.id, foreign.id, [8, 9]);

    expect(await listedIds(env.token, 'limit=2')).toEqual(ownIds);
    expect(await listedIds(env.token, `deviceId=${foreign.id}&limit=2`)).toEqual([]);
  });

  it('applies the site limits before the limit', async () => {
    const env = await setupTestEnvironment({ scope: 'organization', rolePermissions: READ });
    const hiddenSite = await createSite({ orgId: env.organization.id });
    const visible = await createDevice({ orgId: env.organization.id, siteId: env.site.id });
    const hidden = await createDevice({ orgId: env.organization.id, siteId: hiddenSite.id });
    const visibleIds = await createJobs(env.organization.id, visible.id, [1]);
    await createJobs(env.organization.id, hidden.id, [8, 9]);
    await getTestDb().update(organizationUsers).set({ siteIds: [env.site.id] })
      .where(and(eq(organizationUsers.userId, env.user.id), eq(organizationUsers.orgId, env.organization.id)));
    await clearPermissionCache(env.user.id);

    expect(await listedIds(env.token, 'limit=2')).toEqual(visibleIds);
    expect((await list(env.token, `deviceId=${hidden.id}&limit=2`)).status).toBe(403);
  });
});
