/**
 * A device that was removed leaves the security score on the same day, on real
 * Postgres: its last reading stays stored, and the overall score, its parts, the
 * counts and the history that is worked out from device readings leave it out.
 * The stored points of an organization's history stay as they were written.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { eq, sql } from 'drizzle-orm';

import { withSystemDbAccessContext } from '../../db';
import { devices, organizationUsers, securityPostureOrgSnapshots, securityPostureSnapshots } from '../../db/schema';
import { authMiddleware } from '../../middleware/auth';
import { securityRoutes } from '../../routes/security';
import { clearPermissionCache } from '../../services/permissions';
import { getSecurityPostureCounts, listLatestSecurityPosture } from '../../services/securityPosture';
import { createOrganization, createSite, setupTestEnvironment } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const app = new Hono();
app.use(authMiddleware);
app.route('/security', securityRoutes);

type DeviceExtra = Partial<typeof devices.$inferInsert>;

const scores = (score: number) => ({
  overallScore: score, patchComplianceScore: score, encryptionScore: score, avHealthScore: score, firewallScore: score,
  openPortsScore: score, passwordPolicyScore: score, osCurrencyScore: score, adminExposureScore: score,
});

/** A device whose every part was measured with this score, in each of the runs. */
async function measured(orgId: string, siteId: string, score: number, runs: Date[], extra: DeviceExtra = {}) {
  const [device] = await getTestDb().transaction(async (tx) => {
    // Lets a device be seeded in the organization that holds the parked ones.
    await tx.execute(sql`select set_config('breeze.parked_device_admission', 'enrollment', true)`);
    return tx.insert(devices).values({
      orgId, siteId, agentId: randomUUID(), hostname: `scored-${score}`, osType: 'windows', osVersion: '11',
      architecture: 'x86_64', agentVersion: 'test', status: 'online', ...extra,
    }).returning({ id: devices.id });
  });
  await getTestDb().insert(securityPostureSnapshots).values(runs.map((capturedAt) => ({
    orgId, deviceId: device!.id, capturedAt, riskLevel: score < 50 ? 'critical' as const : 'low' as const, ...scores(score),
    recommendations: [], factorDetails: { firewall: { score, confidence: 1 } },
  })));
  return device!.id;
}

const remove = (id: string) => getTestDb().update(devices).set({ status: 'decommissioned' }).where(eq(devices.id, id));

async function read(token: string, path: string, orgId?: string) {
  const res = await app.request(`/security/${path}${orgId ? `?orgId=${orgId}` : ''}`, { headers: { Authorization: `Bearer ${token}` } });
  expect(res.status, path).toBe(200);
  return ((await res.json()) as any).data;
}

const now = () => new Date(Math.floor(Date.now() / 1000) * 1000);

describe('a removed device leaves the security score', () => {
  runDb('on the day it is removed, in the organization it belonged to and in all together', async () => {
    const env = await setupTestEnvironment({ scope: 'partner' });
    const one = env.organization.id;
    const two = (await createOrganization({ partnerId: env.partner.id, name: 'two' })).id;
    const siteTwo = (await createSite({ orgId: two })).id;
    const at = [now()];
    await measured(one, env.site.id, 90, at);
    const goneOne = await measured(one, env.site.id, 10, at);
    await measured(two, siteTwo, 70, at);
    const goneTwo = await measured(two, siteTwo, 30, at);

    expect((await read(env.token, 'dashboard')).securityScore).toBe(50);
    await remove(goneOne);
    // Organization two still has both of its devices.
    expect((await read(env.token, 'dashboard', one)).securityScore).toBe(90);
    expect((await read(env.token, 'dashboard', two)).securityScore).toBe(50);
    await remove(goneTwo);

    const overview = await read(env.token, 'dashboard');
    expect(overview).toMatchObject({ securityScore: 80, totalDevices: 2, unprotectedDevices: 0 });
    const score = await read(env.token, 'score-breakdown');
    expect(score).toMatchObject({ overallScore: 80, grade: 'B', devicesAudited: 2 });
    for (const part of score.components) {
      expect(part, part.category).toMatchObject({ score: 80, status: 'good', affectedDevices: 1, totalDevices: 2 });
    }
    const counts = await withSystemDbAccessContext(() => getSecurityPostureCounts({ orgIds: [one, two] }));
    expect(counts).toMatchObject({ total: 2, averageScore: 80, criticalRiskDevices: 0 });
    // The readings themselves are kept.
    expect(await getTestDb().select().from(securityPostureSnapshots)).toHaveLength(4);
  });

  runDb('like a Quick Support device, which no device list shows', async () => {
    const env = await setupTestEnvironment({ scope: 'partner' });
    await measured(env.organization.id, env.site.id, 90, [now()]);
    await measured(env.organization.id, env.site.id, 10, [now()], { isEphemeral: true });
    expect(await read(env.token, 'score-breakdown')).toMatchObject({ overallScore: 90, devicesAudited: 1 });
  });

  runDb('like a parked device, which belongs to no customer yet', async () => {
    const env = await setupTestEnvironment({ scope: 'partner' });
    const pool = (await createOrganization({ partnerId: env.partner.id, type: 'unassigned_pool' })).id;
    const customer = await measured(env.organization.id, env.site.id, 90, [now()]);
    await measured(pool, (await createSite({ orgId: pool })).id, 10, [now()]);
    const orgIds = [env.organization.id, pool];
    const [counts, rows] = await withSystemDbAccessContext(async () => [
      await getSecurityPostureCounts({ orgIds }), await listLatestSecurityPosture({ orgIds }),
    ] as const);
    expect(counts).toMatchObject({ total: 1, averageScore: 90 });
    expect(rows.map((row) => row.deviceId)).toEqual([customer]);
  });

  runDb('and there is no score when every device was removed', async () => {
    const env = await setupTestEnvironment({ scope: 'partner' });
    await remove(await measured(env.organization.id, env.site.id, 90, [now()]));
    expect((await read(env.token, 'dashboard')).securityScore).toBeNull();
    expect(await read(env.token, 'score-breakdown')).toMatchObject({ overallScore: null, devicesAudited: 0 });
  });

  runDb('also in the history of a person limited to sites, which is worked out from the readings', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const at = [now()];
    await measured(env.organization.id, env.site.id, 90, at);
    const gone = await measured(env.organization.id, env.site.id, 10, at);
    await getTestDb().update(organizationUsers).set({ siteIds: [env.site.id] }).where(eq(organizationUsers.userId, env.user.id));
    await clearPermissionCache(env.user.id);
    expect((await read(env.token, 'dashboard')).trend.map((point: any) => point.score)).toEqual([50]);
    await remove(gone);
    expect((await read(env.token, 'dashboard')).trend.map((point: any) => point.score)).toEqual([90]);
  });

  runDb('while the stored points of an organization stay as they are', async () => {
    const env = await setupTestEnvironment({ scope: 'partner' });
    const capturedAt = new Date(Date.now() - 3 * 86_400_000);
    await measured(env.organization.id, env.site.id, 90, [now()]);
    const gone = await measured(env.organization.id, env.site.id, 10, [capturedAt]);
    await getTestDb().insert(securityPostureOrgSnapshots).values({
      orgId: env.organization.id, capturedAt, devicesAudited: 2, lowRiskDevices: 1, mediumRiskDevices: 0, highRiskDevices: 0,
      criticalRiskDevices: 1, ...scores(50), topIssues: [], summary: { devicesMeasured: 2 },
    });
    await remove(gone);
    expect((await read(env.token, 'dashboard')).trend.map((point: any) => point.score)).toEqual([50]);
  });
});
