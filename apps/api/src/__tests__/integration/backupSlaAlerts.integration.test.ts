/**
 * #13895: a backup SLA breach raises an alert, against real PostgreSQL. Drives
 * the real worker passes (checkCompliance, resolveEvents) and the alert passes
 * that follow them.
 */
import './setup';

import { describe, expect, it, vi } from 'vitest';
import { and, eq, isNull } from 'drizzle-orm';

const maintenance = vi.hoisted(() => ({ suppress: false, only: null as string | null }));
vi.mock('../../services/featureConfigResolver', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/featureConfigResolver')>()),
  // A device with a scheduled backup, so a late backup breaks the RPO and the schedule at once.
  resolveAllBackupAssignedDevices: vi.fn(async (orgId: string) => (await getTestDb()
    .select({ deviceId: devices.id }).from(devices).where(eq(devices.orgId, orgId)))
    .map(({ deviceId }) => ({ deviceId, configId: 'c', settings: { schedule: { frequency: 'daily', time: '02:00' } } }))),
  checkDeviceMaintenanceWindow: vi.fn(async (deviceId: string) => {
    const suppress = maintenance.suppress || maintenance.only === deviceId;
    return {
      active: suppress, suppressAlerts: suppress, suppressPatching: false,
      suppressAutomations: false, suppressScripts: false, rebootIfPending: false, windowEndsAt: null,
    };
  }),
}));

import { getTestDb } from './setup';
import { withSystemDbAccessContext } from '../../db';
import { alertRules, alerts, backupConfigs, backupJobs, backupSlaConfigs, backupSlaEvents, devices } from '../../db/schema';
import { checkCompliance, resolveEvents, resolveUntargetedEvents } from '../../jobs/backupSlaWorker';
import { BACKUP_SLA_RULE_NAME, raisePendingSlaAlerts, resolveClearedSlaAlerts } from '../../services/backupSlaAlerts';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';

const runDb = it.runIf(!!process.env.DATABASE_URL);

async function seed(options: { alertOnBreach?: boolean; name?: string } = {}) {
  maintenance.suppress = false;
  maintenance.only = null;
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const { id: deviceId } = await createDevice({ orgId: org.id, siteId: site.id });
  const slaId = await addSla(org.id, deviceId, options);
  return { orgId: org.id, siteId: site.id, deviceId, slaId };
}

async function addSla(orgId: string, deviceId: string, options: { alertOnBreach?: boolean; name?: string } = {}) {
  const [row] = await getTestDb().insert(backupSlaConfigs).values({
    orgId, name: options.name ?? 'Gold', rpoTargetMinutes: 60, rtoTargetMinutes: 60,
    targetDevices: [deviceId], targetGroups: [], alertOnBreach: options.alertOnBreach ?? true,
  }).returning({ id: backupSlaConfigs.id });
  return row!.id;
}

async function backUp(orgId: string, deviceId: string) {
  const [config] = await getTestDb().insert(backupConfigs)
    .values({ orgId, name: 'c', type: 'file', provider: 'local', providerConfig: {} }).returning({ id: backupConfigs.id });
  await getTestDb().insert(backupJobs).values({
    orgId, configId: config!.id, deviceId, status: 'completed', type: 'manual', completedAt: new Date(),
  });
}

const check = async () => { await withSystemDbAccessContext(checkCompliance); return raisePendingSlaAlerts(); };
const resolve = async () => { await withSystemDbAccessContext(resolveUntargetedEvents); await withSystemDbAccessContext(resolveEvents); return resolveClearedSlaAlerts(); };
const alertsOf = (orgId: string) => getTestDb().select().from(alerts).where(eq(alerts.orgId, orgId));
const waiting = async (orgId: string) => (await getTestDb().select().from(backupSlaEvents)
  .where(and(eq(backupSlaEvents.orgId, orgId), isNull(backupSlaEvents.resolvedAt))))
  .filter((event) => (event.details as Record<string, unknown>).alertPending === true).length;

describe('backup SLA breach alerts (#13895)', () => {
  runDb('one alert per device names every policy and breach; the next pass adds none', async () => {
    const { orgId, deviceId } = await seed();
    await addSla(orgId, deviceId, { name: 'Silver' });

    await check();
    const [alert, ...more] = await alertsOf(orgId);
    expect(more).toEqual([]);
    expect(alert).toMatchObject({ deviceId, status: 'active', severity: 'high' });
    for (const name of ['Gold', 'Silver']) {
      expect(alert!.message).toContain(`${name}: no backup within the RPO target; the scheduled backup did not run.`);
    }
    expect(await waiting(orgId)).toBe(0);

    await check();
    expect(await alertsOf(orgId)).toHaveLength(1);
  });

  runDb('the alert resolves when the device is backed up again, not before', async () => {
    const { orgId, deviceId } = await seed();
    await check();
    await resolve();
    expect((await alertsOf(orgId))[0]!.status).toBe('active');

    await backUp(orgId, deviceId);
    await resolve();
    expect((await alertsOf(orgId))[0]!.status).toBe('resolved');
  });

  runDb('a maintenance window holds the alert back until it ends', async () => {
    const { orgId } = await seed();
    maintenance.suppress = true;
    await check();
    expect(await alertsOf(orgId)).toHaveLength(0);
    expect(await waiting(orgId)).toBe(2);

    maintenance.suppress = false;
    await check();
    expect(await alertsOf(orgId)).toHaveLength(1);
  });

  runDb('no alert with "Alert on breach" off, nor for a breach recorded before the upgrade', async () => {
    const off = await seed({ alertOnBreach: false });
    const old = await seed();
    await getTestDb().insert(backupSlaEvents).values(['rpo_breach', 'missed_backup'].map((eventType) => ({
      orgId: old.orgId, slaConfigId: old.slaId, deviceId: old.deviceId, eventType, details: { actualMinutes: null },
    })));
    await check();
    expect(await alertsOf(off.orgId)).toHaveLength(0);
    expect(await alertsOf(old.orgId)).toHaveLength(0);
  });

  runDb('a breach that waits for the first seed raises nothing until it is released', async () => {
    const { orgId, slaId, deviceId } = await seed();
    const [held] = await getTestDb().insert(backupSlaEvents).values({
      orgId, slaConfigId: slaId, deviceId, eventType: 'rpo_breach', details: { alertPending: true }, notificationHeld: true,
    }).returning({ id: backupSlaEvents.id });
    await raisePendingSlaAlerts();
    expect(await alertsOf(orgId)).toHaveLength(0);

    await getTestDb().update(backupSlaEvents).set({ notificationHeld: false }).where(eq(backupSlaEvents.id, held!.id));
    await raisePendingSlaAlerts();
    expect(await alertsOf(orgId)).toHaveLength(1);
  });

  runDb('a breach that moved with its device does not name the policy of the organization before', async () => {
    const before = await seed();
    const after = await seed({ name: 'Other' });
    await withSystemDbAccessContext(checkCompliance);
    // What a move does (DEVICE_ORG_DENORMALIZED_TABLES): the events follow, the policy stays.
    await getTestDb().update(devices).set({ orgId: after.orgId, siteId: after.siteId }).where(eq(devices.id, before.deviceId));
    await getTestDb().update(backupSlaEvents).set({ orgId: after.orgId }).where(eq(backupSlaEvents.deviceId, before.deviceId));

    await raisePendingSlaAlerts();
    const raised = await alertsOf(after.orgId);
    expect(raised.map((alert) => alert.deviceId)).toEqual([after.deviceId]);
    expect(await alertsOf(before.orgId)).toHaveLength(0);
  });

  runDb('the switched-off built-in rule raises nothing', async () => {
    const { orgId, siteId } = await seed();
    await check();
    await getTestDb().update(alertRules).set({ isActive: false })
      .where(and(eq(alertRules.orgId, orgId), eq(alertRules.name, BACKUP_SLA_RULE_NAME)));
    const { id: second } = await createDevice({ orgId, siteId });
    await addSla(orgId, second);
    await check();
    expect(await alertsOf(orgId)).toHaveLength(1);
  });

  runDb('held breaches do not keep the ones behind them from being looked at', async () => {
    const { orgId, siteId, deviceId } = await seed();
    const { id: second } = await createDevice({ orgId, siteId });
    await addSla(orgId, second);
    const [first, last] = [deviceId, second].sort();
    maintenance.only = first!;
    await withSystemDbAccessContext(checkCompliance);

    expect(await raisePendingSlaAlerts(1)).toBe(1);
    expect((await alertsOf(orgId)).map((alert) => alert.deviceId)).toEqual([last]);
    expect(await waiting(orgId)).toBe(2);
  });

  runDb('a pass raises no more alerts than its batch; the next one goes on', async () => {
    const { orgId, siteId } = await seed();
    const { id: second } = await createDevice({ orgId, siteId });
    await addSla(orgId, second);
    await withSystemDbAccessContext(checkCompliance);
    expect(await raisePendingSlaAlerts(1)).toBe(1);
    expect(await raisePendingSlaAlerts(1)).toBe(1);
    expect(await alertsOf(orgId)).toHaveLength(2);
  });

  runDb('a decommissioned device raises nothing, also for a breach that was already marked', async () => {
    const { orgId, deviceId } = await seed();
    await withSystemDbAccessContext(checkCompliance);
    await getTestDb().update(devices).set({ status: 'decommissioned' }).where(eq(devices.id, deviceId));
    await raisePendingSlaAlerts();
    expect(await alertsOf(orgId)).toHaveLength(0);

    await getTestDb().delete(backupSlaEvents).where(eq(backupSlaEvents.orgId, orgId));
    await check();
    expect(await waiting(orgId)).toBe(0);
  });

  runDb.each([
    ['the device is decommissioned', (deviceId: string) =>
      getTestDb().update(devices).set({ status: 'decommissioned' }).where(eq(devices.id, deviceId))],
    ['the device is taken out of the policy', (_: string, slaId: string) =>
      getTestDb().update(backupSlaConfigs).set({ targetDevices: [] }).where(eq(backupSlaConfigs.id, slaId))],
    ['the policy is switched off', (_: string, slaId: string) =>
      getTestDb().update(backupSlaConfigs).set({ isActive: false }).where(eq(backupSlaConfigs.id, slaId))],
  ] as const)('the breach and its alert end when %s; another device keeps its own', async (_name, change) => {
    const { orgId, siteId, deviceId, slaId } = await seed();
    const { id: other } = await createDevice({ orgId, siteId });
    await addSla(orgId, other);
    await check();
    await change(deviceId, slaId);
    await resolve();
    const status = new Map((await alertsOf(orgId)).map((alert) => [alert.deviceId, alert.status]));
    expect(status).toEqual(new Map([[deviceId, 'resolved'], [other, 'active']]));
    const open = await getTestDb().select().from(backupSlaEvents)
      .where(and(eq(backupSlaEvents.orgId, orgId), isNull(backupSlaEvents.resolvedAt)));
    expect(new Set(open.map((event) => event.deviceId))).toEqual(new Set([other]));
  });
});
