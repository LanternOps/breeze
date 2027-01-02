/** #13899: a backup monitor also holds for a server that is offline, and for a device that never ran a backup. */
import './setup';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { db, withSystemDbAccessContext } from '../../db';
import {
  alerts, backupConfigs, backupJobs, configPolicyAssignments, configPolicyBackupSettings, configPolicyFeatureLinks,
  configurationPolicies, devices, monitorDefinitions,
} from '../../db/schema';
import { evaluateDeviceAlerts, evaluateOfflineBackupAlertsForDevice } from '../../services/alertService';
import { selectOfflineDevicesWithBackupMonitor } from '../../services/alertSweepScope';
import { clearEndedBackupCoverage } from '../../services/backupCoverage';
import { compileMonitorInTx } from '../../services/monitors/monitorCompiler';
import { alertDevice, alertMonitor, alertPolicy, alertTenant, partnerOwned, type AlertTenant } from './alertEvaluationFixtures';
import { getTestDb } from './setup';

const HOUR = 3_600_000;
const ago = (hours: number) => new Date(Date.now() - hours * HOUR);
const RECENT = () => new Date(Date.now() - 5 * 60_000);

let t: AlertTenant;
let configId: string;
let monitorId: string;

const backupMonitor = (condition: Record<string, unknown>) => withSystemDbAccessContext(async () => {
  const [monitor] = await db.insert(monitorDefinitions).values({
    ...partnerOwned(t), name: `backup-${randomUUID().slice(0, 8)}`, kind: 'backup_continuity', severity: 'high', condition,
  }).returning();
  await db.transaction((tx) => compileMonitorInTx(tx, monitor!));
  return monitor!.id;
});

beforeEach(async () => {
  t = await alertTenant();
  const [config] = await getTestDb().insert(backupConfigs).values({
    orgId: t.orgId, name: 'Store', provider: 's3', type: 'file', providerConfig: { bucket: 'test' },
  }).returning({ id: backupConfigs.id });
  configId = config!.id;
  monitorId = await backupMonitor({ check: 'no_successful_backup', maxAgeHours: 48 });
});

const offlineDevice = async (values: Partial<typeof devices.$inferInsert> = {}) => {
  const id = await alertDevice(t);
  await getTestDb().update(devices).set({ status: 'offline', deviceRole: 'server', lastSeenAt: ago(90), enrolledAt: ago(900), ...values }).where(eq(devices.id, id));
  return id;
};

/** The monitor, a CPU monitor that must be left alone, and, with `coveredFor`, a backup schedule. */
async function assignPolicy(coveredFor: number | null, extraMonitors: string[] = []) {
  const assignment = { level: 'organization' as const, targetId: t.orgId };
  const policyId = await alertPolicy(partnerOwned(t), {
    assignments: coveredFor === null ? [assignment] : [],
    monitors: { attach: [monitorId, await alertMonitor(partnerOwned(t)), ...extraMonitors].map((id) => ({ monitorId: id })) },
  });
  if (coveredFor === null) return policyId;
  const createdAt = ago(coveredFor);
  await getTestDb().transaction(async (tx) => {
    const [link] = await tx.insert(configPolicyFeatureLinks)
      .values({ configPolicyId: policyId, featureType: 'backup', createdAt }).returning({ id: configPolicyFeatureLinks.id });
    await tx.insert(configPolicyBackupSettings).values({
      featureLinkId: link!.id, orgId: null, partnerId: t.partnerId, schedule: { frequency: 'daily', time: '03:00' }, retention: {},
      paths: ['/srv'], backupMode: 'file', targets: { paths: ['/srv'] },
    });
    await tx.insert(configPolicyAssignments).values({ configPolicyId: policyId, ...assignment, createdAt });
  });
  // Partner-wide policies use the organization's default destination.
  await getTestDb().update(backupConfigs).set({ isDefault: true }).where(eq(backupConfigs.id, configId));
  return policyId;
}

const setPolicy = (policyId: string, status: 'active' | 'inactive') =>
  getTestDb().update(configurationPolicies).set({ status }).where(eq(configurationPolicies.id, policyId));
const setDestination = (isDefault: boolean) =>
  getTestDb().update(backupConfigs).set({ isDefault }).where(eq(backupConfigs.id, configId));
const coveredSince = async (deviceId: string) =>
  (await getTestDb().select({ at: devices.backupCoveredSince }).from(devices).where(eq(devices.id, deviceId)))[0]!.at;
const openAlerts = (deviceId: string) => getTestDb().select({ id: alerts.id }).from(alerts)
  .where(and(eq(alerts.deviceId, deviceId), eq(alerts.status, 'active')));

const ranBackup = (deviceId: string, hours: number) => getTestDb().insert(backupJobs).values({
  orgId: t.orgId, deviceId, configId, status: 'completed', type: 'scheduled', startedAt: ago(hours), completedAt: ago(hours),
});
const messages = async (deviceId: string) =>
  (await getTestDb().select({ message: alerts.message }).from(alerts).where(eq(alerts.deviceId, deviceId))).map((a) => a.message);
const selected = async () => (await withSystemDbAccessContext(
  () => selectOfflineDevicesWithBackupMonitor(RECENT(), { after: null, limit: 100 }),
)).filter((d) => d.orgId === t.orgId).map((d) => d.id).sort();

describe('which devices the offline sweep takes', () => {
  it('takes those the per-minute sweep leaves out, and none that is out of service', async () => {
    await assignPolicy(null);
    const offline = await offlineDevice();
    const silent = await offlineDevice({ status: 'online', lastSeenAt: ago(1) });
    const neverSeen = await offlineDevice({ status: 'online', lastSeenAt: null });
    await offlineDevice({ status: 'online', lastSeenAt: new Date() });
    await offlineDevice({ status: 'decommissioned' });
    await offlineDevice({ status: 'quarantined' });
    await offlineDevice({ status: 'pending' });
    await offlineDevice({ deviceRole: 'laptop' });
    expect(await selected()).toEqual([offline, silent, neverSeen].sort());
  });

  it('takes none while no policy attaches the monitor', async () => {
    await offlineDevice();
    expect(await selected()).toEqual([]);
  });

  it('pages by id', async () => {
    await assignPolicy(null);
    const ids = [await offlineDevice(), await offlineDevice()].sort();
    const page = (after: string | null) => withSystemDbAccessContext(
      () => selectOfflineDevicesWithBackupMonitor(RECENT(), { after, limit: 100 }));
    expect((await page(ids[0]!)).map((d) => d.id)).toContain(ids[1]);
    expect((await page(ids[0]!)).map((d) => d.id)).not.toContain(ids[0]);
  });
});

describe('the alert of an offline device', () => {
  it('opens once when the last backup is too old, and only for the backup monitor', async () => {
    await assignPolicy(500);
    const deviceId = await offlineDevice();
    await ranBackup(deviceId, 72);
    expect(await evaluateOfflineBackupAlertsForDevice(deviceId)).toHaveLength(1);
    expect(await evaluateOfflineBackupAlertsForDevice(deviceId)).toEqual([]);
    expect(await messages(deviceId)).toEqual([expect.stringContaining('Last successful backup was 72h ago')]);
  });

  it('stays away while the last backup is recent', async () => {
    await assignPolicy(500);
    const deviceId = await offlineDevice();
    await ranBackup(deviceId, 20);
    expect(await evaluateOfflineBackupAlertsForDevice(deviceId)).toEqual([]);
  });

  it('opens for a device that never ran a backup, once it was seen covered long enough', async () => {
    await assignPolicy(2000); // the age of the policy says nothing about this device
    const deviceId = await offlineDevice();
    expect(await evaluateOfflineBackupAlertsForDevice(deviceId)).toEqual([]);
    expect(await coveredSince(deviceId)).not.toBeNull();
    await getTestDb().update(devices).set({ backupCoveredSince: ago(100) }).where(eq(devices.id, deviceId));
    await clearEndedBackupCoverage(); // still covered
    expect(await evaluateOfflineBackupAlertsForDevice(deviceId)).toHaveLength(1);
    expect(await messages(deviceId)).toEqual([expect.stringContaining('a backup schedule has covered this device for 100h')]);
  });

  it.each([
    ['the policy is switched off and on again', (policyId: string, on: boolean) => setPolicy(policyId, on ? 'active' : 'inactive')],
    ['the destination is taken away and given back', (_policyId: string, on: boolean) => setDestination(on)],
  ])('counts from the beginning when %s', async (_what, change) => {
    const policyId = await assignPolicy(2000);
    const deviceId = await offlineDevice({ backupCoveredSince: ago(100) });
    await change(policyId, false);
    await clearEndedBackupCoverage();
    expect(await coveredSince(deviceId)).toBeNull();
    await change(policyId, true);
    expect(await evaluateOfflineBackupAlertsForDevice(deviceId)).toEqual([]);
    expect((await coveredSince(deviceId))!.getTime()).toBeGreaterThan(ago(1).getTime());
  });

  it('forgets the coverage of a device that ran a backup, and of a decommissioned one', async () => {
    await assignPolicy(2000);
    const ran = await offlineDevice({ backupCoveredSince: ago(100) });
    await ranBackup(ran, 20);
    const retired = await offlineDevice({ backupCoveredSince: ago(100), status: 'decommissioned' });
    await clearEndedBackupCoverage();
    expect([await coveredSince(ran), await coveredSince(retired)]).toEqual([null, null]);
  });

  it('closes when the policy is switched off while the device is offline, and leaves other monitors alone', async () => {
    const failures = await backupMonitor({ check: 'consecutive_failures', failureCount: 1 });
    const policyId = await assignPolicy(500, [failures]);
    const deviceId = await offlineDevice({ status: 'online', lastSeenAt: new Date() });
    await ranBackup(deviceId, 72);
    await getTestDb().insert(backupJobs).values({
      orgId: t.orgId, deviceId, configId, status: 'failed', type: 'scheduled', startedAt: ago(3), completedAt: ago(3),
    });
    expect(await evaluateDeviceAlerts(deviceId)).toHaveLength(2);
    await getTestDb().update(devices).set({ status: 'offline', lastSeenAt: ago(1) }).where(eq(devices.id, deviceId));
    // Still attached: the failures alert is not evaluated here, and not closed either.
    expect(await evaluateOfflineBackupAlertsForDevice(deviceId)).toEqual([]);
    expect(await openAlerts(deviceId)).toHaveLength(2);

    await setPolicy(policyId, 'inactive');
    expect(await selected()).toEqual([deviceId]);
    await evaluateOfflineBackupAlertsForDevice(deviceId);
    expect(await openAlerts(deviceId)).toEqual([]);
  });

  it('opens no second alert for the runs an offline device missed', async () => {
    await assignPolicy(500, [await backupMonitor({ check: 'consecutive_failures', failureCount: 1 })]);
    const deviceId = await offlineDevice();
    await ranBackup(deviceId, 72);
    await getTestDb().insert(backupJobs).values({
      orgId: t.orgId, deviceId, configId, status: 'failed', type: 'scheduled', startedAt: ago(3), completedAt: ago(3),
    });
    expect(await evaluateOfflineBackupAlertsForDevice(deviceId)).toHaveLength(1);
  });

  it('does not open for a device that no backup schedule covers', async () => {
    await assignPolicy(null);
    expect(await evaluateOfflineBackupAlertsForDevice(await offlineDevice())).toEqual([]);
  });
});
