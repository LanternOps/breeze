/**
 * The password card of the security overview against the Password Policy page,
 * on real Postgres: the card's share and counts are those of the page's tiles
 * (`POST /devices/query/counts`) and of `GET /security/password-policy`, for a
 * partner, one organization and a caller limited to sites. The overall score
 * and its weights come from the posture snapshots and do not follow the share.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { eq, sql } from 'drizzle-orm';

import { devices, organizationUsers, securityPostureSnapshots, securityStatus, users } from '../../db/schema';
import { authMiddleware } from '../../middleware/auth';
import { deviceRoutes } from '../../routes/devices';
import { securityRoutes } from '../../routes/security';
import { clearPermissionCache } from '../../services/permissions';
import { createOrganization, createSite, setupTestEnvironment } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const app = new Hono();
app.use(authMiddleware);
app.route('/security', securityRoutes);
app.route('/devices', deviceRoutes);

const checks = (pass: boolean) => ({ checks: [{ rule: 'Minimum length', key: 'min_length', pass }] });
type Reading = 'compliant' | 'failing' | 'unreadable' | 'silent';
const SUMMARY: Record<Exclude<Reading, 'silent'>, unknown> = { compliant: checks(true), failing: checks(false), unreadable: null };
const FACTOR = { score: 60, confidence: 1 };

type Db = Pick<ReturnType<typeof getTestDb>, 'insert'>;

async function seed(orgId: string, siteId: string, readings: Reading[], extra: Partial<typeof devices.$inferInsert> = {}, db: Db = getTestDb()) {
  const rows = await db.insert(devices).values(readings.map((reading) => ({
    orgId, siteId, agentId: randomUUID(), hostname: reading, osType: 'windows' as const, osVersion: '11',
    architecture: 'x86_64', agentVersion: 'test', status: 'online' as const, ...extra,
  }))).returning({ id: devices.id });
  const reported = rows.flatMap((row, i) => (readings[i] === 'silent' ? [] : [{
    orgId, deviceId: row.id, provider: 'windows_defender' as const, realTimeProtection: true, firewallEnabled: true,
    encryptionStatus: 'encrypted', passwordPolicySummary: SUMMARY[readings[i] as Exclude<Reading, 'silent'>],
  }]));
  if (reported.length > 0) await db.insert(securityStatus).values(reported);
  return rows.map((row) => row.id);
}

const repeat = (reading: Reading, count: number): Reading[] => Array.from({ length: count }, () => reading);

async function readBoth(token: string, orgId?: string) {
  const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
  const suffix = orgId ? `?orgId=${orgId}` : '';
  const get = async (path: string) => {
    const res = await app.request(`/security/${path}${suffix}`, { headers });
    expect(res.status, path).toBe(200);
    return res.json() as Promise<any>;
  };
  // The request of the page's tiles (`PASSWORD_POLICY_TILES`).
  const field = 'securityStatus.passwordPolicyCompliant';
  const tile = (key: string, condition: unknown) => ({ key, filter: { operator: 'AND', conditions: [condition] } });
  const tiles = await app.request('/devices/query/counts', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      query: { scope: orgId ? { orgIds: [orgId] } : {}, class: 'agent', page: 1, pageSize: 25, include: [{ name: 'securityStatus' }] },
      counts: [
        { key: 'total' },
        tile('compliant', { field, operator: 'equals', value: true }),
        tile('nonCompliant', { field, operator: 'equals', value: false }),
        tile('unknown', { field, operator: 'isNull', value: '' }),
        tile('notReported', { field: 'securityStatus.reported', operator: 'equals', value: false }),
      ],
    }),
  });
  if (tiles.status !== 200) throw new Error(await tiles.text());
  return {
    dashboard: (await get('dashboard')).data,
    summary: (await get('password-policy')).summary,
    score: (await get('score-breakdown')).data,
    tiles: ((await tiles.json()) as any).counts,
  };
}

describe('the password card shows the share the Password Policy page shows', () => {
  runDb('for all organizations and for one', async () => {
    const env = await setupTestEnvironment({ scope: 'partner' });
    const other = await createOrganization({ partnerId: env.partner.id, name: 'other' });
    const otherSite = await createSite({ orgId: other.id });
    await seed(env.organization.id, env.site.id, [...repeat('compliant', 2), 'failing', 'unreadable', ...repeat('silent', 3)]);
    await seed(other.id, otherSite.id, [...repeat('compliant', 1), ...repeat('failing', 2)]);

    const one = await readBoth(env.token, env.organization.id);
    expect(one.dashboard.passwordPolicy).toEqual({ total: 7, compliant: 2, nonCompliant: 1, unknown: 1, notReported: 3, compliancePercent: 67 });
    expect(one.dashboard.passwordPolicyCompliance).toBe(67);
    expect(one.summary).toMatchObject(one.dashboard.passwordPolicy);
    expect(one.dashboard.passwordPolicy).toMatchObject(one.tiles);

    const all = await readBoth(env.token);
    expect(all.dashboard.passwordPolicy).toEqual({ total: 10, compliant: 3, nonCompliant: 3, unknown: 1, notReported: 3, compliancePercent: 50 });
    expect(all.summary).toMatchObject(all.dashboard.passwordPolicy);
    expect(all.dashboard.passwordPolicy).toMatchObject(all.tiles);
  });

  runDb('without the devices the page does not list', async () => {
    const env = await setupTestEnvironment({ scope: 'partner' });
    await seed(env.organization.id, env.site.id, ['compliant', 'silent']);
    await seed(env.organization.id, env.site.id, ['failing', 'silent'], { isEphemeral: true });
    await seed(env.organization.id, env.site.id, ['failing'], { status: 'decommissioned' });
    const { dashboard, tiles } = await readBoth(env.token);
    expect(tiles).toEqual({ total: 2, compliant: 1, nonCompliant: 0, unknown: 0, notReported: 1 });
    expect(dashboard.passwordPolicy).toEqual({ ...tiles, compliancePercent: 100 });
  });

  runDb('for a platform user, without the devices that wait in a holding organization', async () => {
    const env = await setupTestEnvironment({ scope: 'system', sessionWithSecondFactor: true });
    await getTestDb().update(users).set({ isPlatformAdmin: true }).where(eq(users.id, env.user.id));
    await seed(env.organization.id, env.site.id, ['compliant', 'silent']);
    const holding = await createOrganization({ partnerId: env.partner.id, type: 'unassigned_pool' });
    const holdingSite = await createSite({ orgId: holding.id });
    // Only enrollment admission may create a device in a holding org.
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('breeze.parked_device_admission', 'enrollment', true)`);
      await seed(holding.id, holdingSite.id, ['failing', 'silent'], {}, tx);
    });
    const { dashboard, tiles } = await readBoth(env.token);
    expect(tiles).toEqual({ total: 2, compliant: 1, nonCompliant: 0, unknown: 0, notReported: 1 });
    expect(dashboard.passwordPolicy).toEqual({ ...tiles, compliancePercent: 100 });
  });

  runDb('for a caller limited to sites', async () => {
    const env = await setupTestEnvironment({ scope: 'organization' });
    const hidden = await createSite({ orgId: env.organization.id, name: 'hidden' });
    await seed(env.organization.id, env.site.id, ['compliant', 'silent']);
    await seed(env.organization.id, hidden.id, [...repeat('failing', 4), 'silent']);
    await getTestDb().update(organizationUsers).set({ siteIds: [env.site.id] }).where(eq(organizationUsers.userId, env.user.id));
    await clearPermissionCache(env.user.id);
    const { dashboard, tiles } = await readBoth(env.token);
    expect(dashboard.passwordPolicy).toEqual({ total: 2, compliant: 1, nonCompliant: 0, unknown: 0, notReported: 1, compliancePercent: 100 });
    expect(dashboard.passwordPolicy).toMatchObject(tiles);
  });

  runDb('no percentage when no device sent data', async () => {
    const env = await setupTestEnvironment({ scope: 'partner' });
    await seed(env.organization.id, env.site.id, ['silent', 'silent', 'unreadable']);
    const { dashboard } = await readBoth(env.token);
    expect(dashboard.passwordPolicyCompliance).toBeNull();
    expect(dashboard.passwordPolicy).toMatchObject({ compliancePercent: null, notReported: 2, unknown: 1 });
  });
});

describe('the overall security score', () => {
  runDb('is the average of the posture snapshots, with the same weights, whatever the share is', async () => {
    const env = await setupTestEnvironment({ scope: 'partner' });
    const ids = await seed(env.organization.id, env.site.id, ['compliant', 'failing', 'failing', 'silent']);
    const capturedAt = new Date();
    const posture = (deviceId: string, overallScore: number, passwordPolicyScore: number) => ({
      orgId: env.organization.id, deviceId, capturedAt, overallScore, riskLevel: 'medium' as const,
      patchComplianceScore: 60, encryptionScore: 60, avHealthScore: 60, firewallScore: 60, openPortsScore: 60,
      passwordPolicyScore, osCurrencyScore: 60, adminExposureScore: 60, recommendations: [],
      factorDetails: { password_policy: { ...FACTOR, score: passwordPolicyScore }, firewall: FACTOR },
    });
    await getTestDb().insert(securityPostureSnapshots).values([posture(ids[0]!, 90, 100), posture(ids[1]!, 71, 55), posture(ids[2]!, 40, 55)]);

    const { dashboard, score } = await readBoth(env.token);
    expect(dashboard.securityScore).toBe(67);
    expect(dashboard.overallScore).toBe(67);
    expect(score.overallScore).toBe(67);
    expect(Object.fromEntries(score.components.map((part: any) => [part.category, part.weight]))).toEqual({
      patch_compliance: 25, encryption: 15, av_health: 15, firewall: 10, open_ports: 10, password_policy: 10, os_currency: 10, admin_exposure: 5,
    });
  });
});
