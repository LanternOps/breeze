import './setup';
import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { Hono, type Context, type Next } from 'hono';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { closeDb, db, withDbAccessContext } from '../../db';
import { backupConfigs, backupJobs, backupSeedSeries } from '../../db/schema';
import { checkSeedAlerts } from '../../jobs/backupSeedMonitor';
import { finishOutstandingRead, seedSeriesRoutes } from '../../routes/backup/seedSeries';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const { stop } = vi.hoisted(() => ({ stop: vi.fn() }));
vi.mock('../../services/commandQueue', async original => ({
  ...await original<typeof import('../../services/commandQueue')>(), queueBackupStopCommand: stop,
}));
vi.mock('../../services/auditEvents', async original => ({
  ...await original<typeof import('../../services/auditEvents')>(), writeRouteAudit: vi.fn(),
}));
vi.mock('../../middleware/auth', async original => {
  const pass = () => (_c: Context, next: Next) => next();
  return {
    ...await original<typeof import('../../middleware/auth')>(),
    requireScope: pass, requirePermission: pass, requireMfa: pass,
  };
});

afterAll(() => closeDb());

function router(orgId: string, siteId: string, userId: string) {
  const app = new Hono();
  app.use('*', finishOutstandingRead);
  app.use('*', async (c, next) => {
    c.set('auth', { scope: 'organization', orgId, accessibleOrgIds: [orgId], user: { id: userId } } as never);
    c.set('permissions', { allowedSiteIds: [siteId] } as never);
    await withDbAccessContext({
      scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId,
    }, next);
  });
  return app.route('/', seedSeriesRoutes);
}

describe('seed operator control under request RLS', () => {
  it('scopes pending folder reads before returning an empty first backup', async () => {
    const { id: partnerId } = await createPartner();
    const { id: orgId } = await createOrganization({ partnerId });
    const other = await createOrganization({ partnerId });
    const { id: siteId } = await createSite({ orgId });
    const { id: deviceId } = await createDevice({ orgId, siteId });
    const [config] = await getTestDb().insert(backupConfigs).values({
      orgId, name: 'Seed', type: 'file', provider: 's3', providerConfig: { bucket: 'test' },
    }).returning();
    const [series] = await getTestDb().insert(backupSeedSeries).values({
      orgId, deviceId, configId: config!.id, storageIdentity: 's3::::test', phase: 'inventorying',
      layoutFingerprint: 'a'.repeat(64), filterFingerprint: 'b'.repeat(64),
    }).returning();
    const url = '/seed-series/' + series!.id + '/outstanding';
    const userId = randomUUID();
    expect((await router(other.id, siteId, userId).request(url)).status).toBe(404);
    expect((await router(orgId, randomUUID(), userId).request(url)).status).toBe(404);
    expect(await (await router(orgId, siteId, userId).request(url)).json()).toEqual({
      data: [], truncated: false, pendingRoots: [], pendingRootsTruncated: false,
    });
  });

  it.each([true, false])('pauses a running slice without cancelling its publication (stop delivered %s)', async delivered => {
    const admin = getTestDb();
    const { id: partnerId } = await createPartner();
    const { id: orgId } = await createOrganization({ partnerId });
    const other = await createOrganization({ partnerId });
    const { id: siteId } = await createSite({ orgId });
    const { id: deviceId } = await createDevice({ orgId, siteId });
    const userId = randomUUID();
    const [config] = await admin.insert(backupConfigs).values({
      orgId, name: 'Seed', type: 'file', provider: 's3', providerConfig: { bucket: 'test' },
    }).returning();
    const key = { orgId, deviceId, configId: config!.id };
    const [series] = await admin.insert(backupSeedSeries).values({
      ...key, storageIdentity: 's3::::test', phase: 'inventorying',
      layoutFingerprint: 'a'.repeat(64), filterFingerprint: 'b'.repeat(64),
    }).returning();
    const [job] = await admin.insert(backupJobs).values({
      ...key, status: 'running', seedSeriesId: series!.id, seedOrdinal: 1, seedSliceKind: 'seed', seedBaseEpoch: 0,
    }).returning();
    const url = '/seed-series/' + series!.id;
    const post = { method: 'POST' };
    stop.mockReset().mockImplementation(async () => {
      if (!delivered) await db.execute(sql`SELECT 1 / 0`);
      return {};
    });

    expect((await router(other.id, siteId, userId).request(url + '/pause', post)).status).toBe(404);
    expect((await router(orgId, randomUUID(), userId).request(url + '/pause', post)).status).toBe(404);
    expect(stop).not.toHaveBeenCalled();
    const app = router(orgId, siteId, userId);
    const res = await app.request(url + '/pause', post);
    expect(res.status).toBe(200);
    if (!delivered) expect(await res.json()).toHaveProperty('warning');
    expect(stop).toHaveBeenCalledExactlyOnceWith(deviceId, { userId, jobId: job!.id });
    const read = () => admin.select().from(backupSeedSeries).where(eq(backupSeedSeries.id, series!.id));
    expect(await read()).toMatchObject([{ hold: 'paused', holdReason: 'operator' }]);
    expect(await admin.select().from(backupJobs).where(eq(backupJobs.id, job!.id))).toMatchObject([{ status: 'running' }]);
    expect((await app.request(url + '/resume', post)).status).toBe(200);
    expect(await read()).toMatchObject([{ hold: null, holdReason: null }]);
    await admin.update(backupSeedSeries).set({
      hold: 'stalled', stalledSince: new Date(), windowSecondsSinceAdvance: 72 * 3600, reconcileAttempts: 3,
    }).where(eq(backupSeedSeries.id, series!.id));
    expect((await app.request(url + '/pause', post)).status).toBe(200);
    expect((await app.request(url + '/resume', post)).status).toBe(200);
    const [resumed] = await read();
    expect(resumed).toMatchObject({stalledSince: null, windowSecondsSinceAdvance: 0, reconcileAttempts: 0});
    const tick = new Date(+resumed!.updatedAt + 300_000);
    await withDbAccessContext({scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId},
      () => checkSeedAlerts(resumed!, tick, true));
    const [counted] = await read();
    expect(counted).toMatchObject({hold: null, windowSecondsSinceAdvance: 300});
    await withDbAccessContext({scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId},
      () => checkSeedAlerts(counted!, new Date(+tick + 10_000), true));
    expect(await read()).toMatchObject([{hold: null, windowSecondsSinceAdvance: 310}]);
  });
});
