/** #13899: a backup monitor also holds for a device that is offline, and for one that never ran a backup. */
import './setup';
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';
import { db, withSystemDbAccessContext } from '../../db';
import {
  alerts, backupConfigs, backupJobs, configPolicyAssignments, configPolicyBackupSettings, configPolicyFeatureLinks,
  devices, monitorDefinitions,
} from '../../db/schema';
import { evaluateOfflineBackupAlertsForDevice } from '../../services/alertService';
import { selectOfflineDevicesWithBackupMonitor } from '../../services/alertSweepScope';
import { compileMonitorInTx } from '../../services/monitors/monitorCompiler';
import { alertDevice, alertMonitor, alertPolicy, alertTenant, partnerOwned, type AlertTenant } from './alertEvaluationFixtures';
import { getTestDb } from './setup';

const HOUR = 3_600_000;
const ago = (hours: number) => new Date(Date.now() - hours * HOUR);
const RECENT = () => new Date(Date.now() - 5 * 60_000);

let t: AlertTenant;
let configId: string;
let monitorId: string;

beforeEach(async () => {
  t = await alertTenant();
  const [config] = await getTestDb().insert(backupConfigs).values({
    orgId: t.orgId, name: 'Store', provider: 's3', type: 'file', providerConfig: { bucket: 'test' },
  }).returning({ id: backupConfigs.id });
  configId = config!.id;
  monitorId = await withSystemDbAccessContext(async () => {
    const [monitor] = await db.insert(monitorDefinitions).values({
      ...partnerOwned(t), name: `backup-${randomUUID().slice(0, 8)}`, kind: 'backup_continuity', severity: 'high',
      condition: { check: 'no_successful_backup', maxAgeHours: 48 },
    }).returning();
    await db.transaction((tx) => compileMonitorInTx(tx, monitor!));
    return monitor!.id;
  });
});

const offlineDevice = async (values: Partial<typeof devices.$inferInsert> = {}) => {
  const id = await alertDevice(t);
  await getTestDb().update(devices).set({ status: 'offline', lastSeenAt: ago(90), enrolledAt: ago(900), ...values }).where(eq(devices.id, id));
  return id;
};

/** The monitor, a CPU monitor that must be left alone, and, with `coveredFor`, a backup schedule. */
async function assignPolicy(coveredFor: number | null) {
  const assignment = { level: 'organization' as const, targetId: t.orgId };
  const policyId = await alertPolicy(partnerOwned(t), {
    assignments: coveredFor === null ? [assignment] : [],
    monitors: { attach: [{ monitorId }, { monitorId: await alertMonitor(partnerOwned(t)) }] },
  });
  if (coveredFor === null) return;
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
}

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

  it('opens for a device that never ran a backup, once it was covered long enough', async () => {
    await assignPolicy(100);
    const old = await offlineDevice();
    const added = await offlineDevice({ enrolledAt: ago(5) });
    expect(await evaluateOfflineBackupAlertsForDevice(old)).toHaveLength(1);
    expect(await messages(old)).toEqual([expect.stringContaining('a backup schedule has covered this device for 100h')]);
    expect(await evaluateOfflineBackupAlertsForDevice(added)).toEqual([]);
  });

  it('does not open for a device that no backup schedule covers', async () => {
    await assignPolicy(null);
    expect(await evaluateOfflineBackupAlertsForDevice(await offlineDevice())).toEqual([]);
  });
});
