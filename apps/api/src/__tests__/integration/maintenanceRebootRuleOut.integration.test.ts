/**
 * The maintenance reboot sweep rules out, in bulk, the devices that have
 * nothing to do. Against real Postgres in the worker's system context: the bulk
 * answers equal the per-device ones, and only idle devices are ruled out.
 */
import './setup';
import { inArray, sql } from 'drizzle-orm';
import { describe, expect, it, vi } from 'vitest';
import { alerts, deviceCommands } from '../../db/schema';
import {
  getRebootCandidates, loadQuietCandidateSettings, processRebootCandidate, runMaintenanceRebootSweep,
} from '../../jobs/maintenanceRebootWorker';
import { resolveMaintenanceConfigForDevice } from '../../services/featureConfigResolver';
import {
  emitRebootPendingAlert, ensureRebootPendingRule, loadDevicesWithNoRebootAlertDue, loadOldestRebootRequiredSince,
  resolveClearedRebootPendingAlerts,
} from '../../services/patchAlerts';
import {
  ALWAYS_OPEN, NEVER_OPEN, alertDevice, alertPolicy, alertTenant, orgOwned, partnerOwned, reviewedGroup, staticGroup, type AlertTenant,
} from './alertEvaluationFixtures';
import { createSite } from './db-utils';
import { sys } from './policySetFixtures';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const DAY = 86_400;

/** An online device that waits for a restart. */
async function pendingDevice(t: AlertTenant, uptimeDays: number | null = 1, hostname?: string): Promise<string> {
  const id = await alertDevice(t, hostname);
  await getTestDb().execute(sql`
    UPDATE devices SET status = 'online', last_seen_at = now(), pending_reboot = true,
      uptime_seconds = ${uptimeDays === null ? null : uptimeDays * DAY} WHERE id = ${id}::uuid
  `);
  return id;
}

async function patchedAgo(t: AlertTenant, deviceId: string, days: number): Promise<void> {
  await getTestDb().execute(sql`
    WITH job AS (INSERT INTO patch_jobs (org_id, name) VALUES (${t.orgId}::uuid, 'rule-out') RETURNING id)
    INSERT INTO patch_job_results (job_id, device_id, status, reboot_required, completed_at)
    SELECT id, ${deviceId}::uuid, 'completed', true, now() - ${days} * interval '1 day' FROM job
  `);
}

const candidates = (ids: string[]) => sys(async () => (await getRebootCandidates()).filter((device) => ids.includes(device.id)));

describe('maintenance reboot sweep: bulk rule-out', () => {
  runDb('the settings read in bulk are the ones resolved per device, at every assignment level', async () => {
    const t = await alertTenant();
    const other = await alertTenant();
    const site = { ...t, siteId: (await createSite({ orgId: t.orgId })).id };
    const devices = {
      partner: await pendingDevice(other),
      organization: await pendingDevice(t),
      site: await pendingDevice(site),
      group: await pendingDevice(t),
      admitted: await pendingDevice(t, 1, 'pos-a'),
      proposed: await pendingDevice(t, 1, 'pos-p'),
      device: await pendingDevice(t),
      noSettings: await pendingDevice(t),
      inherited: await pendingDevice(t),
      tie: await pendingDevice(t),
      filtered: await pendingDevice(t),
      none: await pendingDevice(await alertTenant()),
    };
    const assign = (level: 'partner' | 'organization' | 'site' | 'device_group' | 'device', targetId: string, durationHours: number, extra = {}) =>
      alertPolicy(orgOwned(t), { maintenance: { ...ALWAYS_OPEN, durationHours }, assignments: [{ level, targetId }], ...extra });
    for (const [tenant, durationHours] of [[t, 1], [other, 2]] as const) {
      await alertPolicy(partnerOwned(tenant), {
        maintenance: { ...ALWAYS_OPEN, durationHours }, assignments: [{ level: 'partner', targetId: tenant.partnerId }],
      });
    }
    await assign('organization', t.orgId, 3);
    await assign('site', site.siteId, 4);
    await assign('device_group', await staticGroup(t, [devices.group]), 5);
    await assign('device_group', await reviewedGroup(t, {
      members: [devices.admitted, devices.proposed], admitted: [devices.admitted],
    }), 6);
    await assign('device', devices.device, 7);
    await alertPolicy(orgOwned(t), { maintenance: 'no settings', assignments: [{ level: 'device', targetId: devices.noSettings }] });
    const parentPolicyId = await assign('device', devices.device, 8, { assignments: [] });
    await alertPolicy(orgOwned(t), { parentPolicyId, assignments: [{ level: 'device', targetId: devices.inherited }] });
    const createdAt = new Date('2026-01-01T00:00:00Z');
    for (const durationHours of [9, 10]) {
      await assign('device', devices.tie, durationHours, { assignments: [{ level: 'device', targetId: devices.tie, createdAt }] });
    }
    // Both name the device; only the second one's filters fit it (Windows, role not known).
    await assign('device', devices.filtered, 11, { assignments: [{ level: 'device', targetId: devices.filtered, priority: -1, osFilter: ['linux'] }] });
    await assign('device', devices.filtered, 12, {
      assignments: [{ level: 'device', targetId: devices.filtered, osFilter: ['windows'], roleFilter: ['unknown'] }],
    });
    // Another partner's policy, written past the integrity trigger, never counts.
    await alertPolicy(orgOwned(other), {
      maintenance: { ...ALWAYS_OPEN, durationHours: 24 }, forgeAssignments: true,
      assignments: [{ level: 'device', targetId: devices.organization, priority: -10 }],
    });

    const bulk = await sys(async () => loadQuietCandidateSettings(await candidates(Object.values(devices))));
    const hours: Record<string, number | null | undefined> = {};
    for (const [name, id] of Object.entries(devices)) {
      expect(bulk.get(id), name).toEqual(await sys(() => resolveMaintenanceConfigForDevice(id)));
      hours[name] = bulk.get(id) && bulk.get(id)!.durationHours;
    }
    expect(hours).toMatchObject({
      partner: 2, organization: 3, site: 4, group: 5, admitted: 6, proposed: 3, device: 7, inherited: 8, filtered: 12, none: null,
    });
  });

  runDb('a device is ruled out only when the emitter would write no alert for it', async () => {
    const t = await alertTenant();
    const ruleId = await sys(() => ensureRebootPendingRule(t.orgId));
    const devices: Record<string, string> = {
      'booted recently': await pendingDevice(t, 6),
      'unknown uptime': await pendingDevice(t, null),
      'patched recently': await pendingDevice(t, 30),
      'patched long ago': await pendingDevice(t, 30),
      'no alert': await pendingDevice(t, 8),
      'no rule yet': await pendingDevice(await alertTenant(), 8),
    };
    await patchedAgo(t, devices['patched recently']!, 2);
    await patchedAgo(t, devices['patched long ago']!, 9);
    for (const status of ['active', 'acknowledged', 'suppressed', 'resolved', 'dismissed'] as const) {
      devices[status] = await pendingDevice(t, 8);
      await getTestDb().insert(alerts).values({
        orgId: t.orgId, ruleId, deviceId: devices[status]!, status, severity: 'medium', title: 'Reboot pending', message: 'm',
      });
    }
    const off = await alertTenant();
    const offRule = await sys(() => ensureRebootPendingRule(off.orgId));
    await getTestDb().execute(sql`UPDATE alert_rules SET is_active = false WHERE id = ${offRule}::uuid`);
    devices['rule switched off'] = await pendingDevice(off, 8);

    // An open alert of a retired rule holds nothing back; one of two live rules is not enough.
    const change = {
      'rule retired': (id: string) => sql`UPDATE alert_rules SET retired_at = now() WHERE id = ${id}::uuid`,
      'second live rule': (id: string) => sql`
        INSERT INTO alert_rules (org_id, template_id, name, target_type, target_id)
        SELECT org_id, template_id, name, target_type, target_id FROM alert_rules WHERE id = ${id}::uuid`,
    };
    for (const [name, changeRule] of Object.entries(change)) {
      const tenant = await alertTenant();
      const id = await sys(() => ensureRebootPendingRule(tenant.orgId));
      devices[name] = await pendingDevice(tenant, 8);
      await getTestDb().insert(alerts).values({
        orgId: tenant.orgId, ruleId: id, deviceId: devices[name]!, status: 'active', severity: 'medium', title: 'Reboot pending', message: 'm',
      });
      await getTestDb().execute(changeRule(id));
    }

    const all = await candidates(Object.values(devices));
    const ruledOut = await sys(() => loadDevicesWithNoRebootAlertDue(all));
    expect(Object.keys(devices).filter((name) => ruledOut.has(devices[name]!)).sort()).toEqual([
      'acknowledged', 'active', 'booted recently', 'patched recently', 'rule switched off', 'suppressed', 'unknown uptime',
    ]);
    for (const device of all) {
      const raised = await sys(async () => emitRebootPendingAlert({
        ...device, deviceId: device.id, oldestRebootRequiredSince: await loadOldestRebootRequiredSince(device.id, device.orgId),
      }));
      if (ruledOut.has(device.id)) expect(raised).toBeNull();
    }
  });

  runDb('the sweep reboots the devices in an open window, raises the due alerts, and passes over the rest', async () => {
    const t = await alertTenant();
    const devices = {
      open: await pendingDevice(t), openLongPending: await pendingDevice(t, 8),
      closed: await pendingDevice(t), rebootsOff: await pendingDevice(t), noPolicy: await pendingDevice(t),
      longPending: await pendingDevice(t, 8),
    };
    const policy = (deviceId: string, maintenance: Parameters<typeof alertPolicy>[1]['maintenance']) =>
      alertPolicy(orgOwned(t), { maintenance, assignments: [{ level: 'device', targetId: deviceId }] });
    await policy(devices.open, { ...ALWAYS_OPEN, rebootIfPending: true });
    await policy(devices.openLongPending, { ...ALWAYS_OPEN, rebootIfPending: true });
    await policy(devices.closed, { ...NEVER_OPEN, rebootIfPending: true });
    await policy(devices.rebootsOff, { ...ALWAYS_OPEN, rebootIfPending: false });

    const nameOf = (id: string) => Object.entries(devices).find(([, deviceId]) => deviceId === id)![0];
    const sweep = async () => {
      const process = vi.fn((device: Parameters<typeof processRebootCandidate>[0]) => processRebootCandidate(device));
      const result = await runMaintenanceRebootSweep({
        getRebootCandidates, processRebootCandidate: process, emitRebootPendingAlert, loadOldestRebootRequiredSince,
        resolveClearedRebootPendingAlerts, loadQuietCandidateSettings,
      });
      return { ...result, processed: process.mock.calls.map(([device]) => nameOf(device.id)).sort() };
    };
    expect(await sweep()).toEqual({ issued: 2, checked: 6, processed: ['longPending', 'open', 'openLongPending'] });
    // Now `longPending` holds its alert; the two rebooted ones are decided per device again.
    expect(await sweep()).toEqual({ issued: 0, checked: 6, processed: ['open', 'openLongPending'] });

    const ids = Object.values(devices);
    const commands = await getTestDb().select().from(deviceCommands).where(inArray(deviceCommands.deviceId, ids));
    expect(commands.map((c) => `${nameOf(c.deviceId)} ${c.type}`).sort()).toEqual(['open schedule_reboot', 'openLongPending schedule_reboot']);
    const raised = await getTestDb().select().from(alerts).where(inArray(alerts.deviceId, ids));
    expect(raised.map((a) => nameOf(a.deviceId!))).toEqual(['longPending']);
  });
});
