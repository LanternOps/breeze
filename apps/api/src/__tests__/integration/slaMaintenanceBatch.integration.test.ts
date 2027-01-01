/**
 * `GET /analytics/sla/:id/compliance` with `excludeMaintenanceWindows`: one
 * batch check answers for every device what the one-device check answers, and
 * a failed settings read is reported, not returned as an error.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import {
  configPolicyAssignments, configPolicyFeatureLinks, configPolicyMaintenanceSettings, configurationPolicies, devices, maintenanceWindows, slaDefinitions,
} from '../../db/schema';
import { analyticsRoutes } from '../../routes/analytics';
import { checkDeviceMaintenanceWindow } from '../../services/featureConfigResolver';
import { isDeviceInMaintenance } from '../../services/maintenanceService';
import { checkDeviceMaintenanceWindows } from '../../services/maintenanceWindowBatch';
import { createSite, setupTestEnvironment } from './db-utils';
import { getTestDb } from './setup';

const app = new Hono();
app.route('/analytics', analyticsRoutes);

const HOUR = 3600_000;
/** Wall-clock time in `timezone`, as `window_start` stores it. */
const localTime = (at: Date, timezone: string) => at.toLocaleString('sv-SE', { timeZone: timezone }).replace(' ', 'T');

async function seed() {
  const env = await setupTestEnvironment({ scope: 'organization', rolePermissions: [{ resource: 'devices', action: 'read' }] });
  const pg = getTestDb();
  const orgId = env.organization.id;
  const device = async (siteId: string, over: Partial<typeof devices.$inferInsert> = {}) => (await pg.insert(devices).values({
    orgId, siteId, agentId: randomUUID(), hostname: `sla-${randomUUID().slice(0, 8)}`, osType: 'windows', osVersion: '11',
    architecture: 'amd64', agentVersion: '1.0.0', status: 'online', lastSeenAt: new Date(), ...over,
  }).returning({ id: devices.id }))[0]!.id;
  const policy = async (over: Partial<typeof configurationPolicies.$inferInsert> = {}) => (await pg.insert(configurationPolicies).values({
    orgId, name: `Policy ${randomUUID().slice(0, 8)}`, status: 'active', ...over,
  }).returning({ id: configurationPolicies.id }))[0]!.id;
  const window = async (configPolicyId: string, over: Partial<typeof configPolicyMaintenanceSettings.$inferInsert> = {}) => {
    const [link] = await pg.insert(configPolicyFeatureLinks).values({ configPolicyId, featureType: 'maintenance' }).returning({ id: configPolicyFeatureLinks.id });
    await pg.insert(configPolicyMaintenanceSettings).values({
      featureLinkId: link!.id, recurrence: 'once', durationHours: 2, timezone: 'UTC', windowStart: localTime(new Date(Date.now() - HOUR), 'UTC'), ...over,
    });
  };
  const assign = (configPolicyId: string, level: 'partner' | 'site' | 'device', targetId: string, over: Partial<typeof configPolicyAssignments.$inferInsert> = {}) =>
    pg.insert(configPolicyAssignments).values({ configPolicyId, level, targetId, priority: 0, ...over });
  const [sla] = await pg.insert(slaDefinitions).values({ orgId, name: 'Uptime', uptimeTarget: 50, excludeMaintenanceWindows: true }).returning({ id: slaDefinitions.id });
  const compliance = async () => {
    const response = await app.request(`/analytics/sla/${sla!.id}/compliance`, { headers: { Authorization: `Bearer ${env.token}` } });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  return { env, pg, orgId, device, policy, window, assign, compliance };
}

describe('SLA compliance excludes devices in a policy maintenance window', () => {
  it('gives every device its one-device answer: role and OS filters, an inherited and a partner-wide policy, time zones', async () => {
    const f = await seed();
    const site = async () => (await createSite({ orgId: f.orgId, name: `Site ${randomUUID().slice(0, 8)}` })).id;
    const [filtered, inherited, zoned] = [await site(), await site(), await site()];
    const ids = {
      roleAndOsMatch: await f.device(filtered, { deviceRole: 'server' }),
      otherRole: await f.device(filtered, { deviceRole: 'workstation' }),
      otherOs: await f.device(filtered, { deviceRole: 'server', osType: 'linux' }),
      inherited: await f.device(inherited),
      tokyoOpen: await f.device(zoned),
      tokyoClosed: await f.device(zoned),
      partnerWide: await f.device(f.env.site.id, { osType: 'macos' }),
      none: await f.device(f.env.site.id),
    };

    const filteredPolicy = await f.policy();
    await f.window(filteredPolicy);
    await f.assign(filteredPolicy, 'site', filtered, { roleFilter: ['server'], osFilter: ['windows'] });

    const parent = await f.policy();
    await f.window(parent);
    await f.assign(await f.policy({ parentPolicyId: parent }), 'site', inherited);

    // The same wall-clock start is open in the zone it was written for and closed in UTC.
    const windowStart = localTime(new Date(Date.now() - HOUR), 'Asia/Tokyo');
    for (const [id, timezone] of [[ids.tokyoOpen, 'Asia/Tokyo'], [ids.tokyoClosed, 'UTC']] as const) {
      const zonedPolicy = await f.policy();
      await f.window(zonedPolicy, { windowStart, timezone });
      await f.assign(zonedPolicy, 'device', id);
    }

    const partnerPolicy = await f.policy({ orgId: null, partnerId: f.env.partner.id });
    await f.window(partnerPolicy);
    await f.assign(partnerPolicy, 'partner', f.env.partner.id, { osFilter: ['macos'] });

    const now = new Date();
    const { batch, single } = await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
      const one = new Map<string, Awaited<ReturnType<typeof checkDeviceMaintenanceWindow>>>();
      for (const id of Object.values(ids)) one.set(id, await checkDeviceMaintenanceWindow(id, now));
      return { batch: await checkDeviceMaintenanceWindows(Object.values(ids), now), single: one };
    }));
    expect(batch).toEqual(single);
    expect(Object.entries(ids).filter(([, id]) => batch.get(id)?.active).map(([name]) => name))
      .toEqual(['roleAndOsMatch', 'inherited', 'tokyoOpen', 'partnerWide']);

    expect(await f.compliance()).toMatchObject({
      status: 200, body: { liveUptime: 100, exclusions: { maintenanceWindows: 'applied', excludedDevices: 4 } },
    });
  });

  it('counts a device that only a standalone window covers (#15483)', async () => {
    const f = await seed();
    const covered = await f.device(f.env.site.id, { status: 'offline' });
    await f.device(f.env.site.id);
    await f.pg.insert(maintenanceWindows).values({
      orgId: f.orgId, name: 'Standalone', targetType: 'device', deviceIds: [covered], status: 'scheduled',
      startTime: new Date(Date.now() - HOUR), endTime: new Date(Date.now() + HOUR),
    });
    expect(await isDeviceInMaintenance(covered)).toMatchObject({ active: true, source: 'standalone' });

    expect(await f.compliance()).toMatchObject({
      status: 200, body: { liveUptime: 50, exclusions: { maintenanceWindows: 'applied', excludedDevices: 0 } },
    });
  });

  it('answers 200 with the exclusion unavailable and every device counted when the settings read fails', async () => {
    const f = await seed();
    const inWindow = await f.device(f.env.site.id, { status: 'offline' });
    await f.device(f.env.site.id);
    const policy = await f.policy();
    await f.window(policy);
    await f.assign(policy, 'device', inWindow);
    expect(await f.compliance()).toMatchObject({ body: { liveUptime: 100, exclusions: { excludedDevices: 1 } } });

    await f.pg.execute(sql`REVOKE SELECT ON config_policy_maintenance_settings FROM breeze_app`);
    try {
      expect(await f.compliance()).toMatchObject({
        status: 200, body: { liveUptime: 50, exclusions: { maintenanceWindows: 'unavailable', excludedDevices: 0 } },
      });
    } finally {
      await f.pg.execute(sql`GRANT SELECT ON config_policy_maintenance_settings TO breeze_app`);
    }
  });
});
