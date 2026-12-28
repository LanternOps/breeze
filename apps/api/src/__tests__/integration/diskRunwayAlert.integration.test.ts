/**
 * #13090 — the opt-in `disk_runway` monitor on real Postgres: one alert per
 * volume after each nightly forecast, raised and closed only by the nightly
 * pass, reaching devices through configuration-policy resolution (partner-wide
 * included).
 *
 * Fixtures write the stored forecast columns (C4) directly; the forecast job
 * itself is covered by its own suites.
 */
import './setup';
import { getTestDb } from './setup';
import { randomUUID } from 'crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { normalizeScanPath, type VolumeForecastState } from '@breeze/shared';
import { db, withDbAccessContext, type DbAccessContext } from '../../db';
import {
  alerts,
  configPolicyAssignments,
  configPolicyFeatureLinks,
  configPolicyMaintenanceSettings,
  configPolicyMonitors,
  configurationPolicies,
  devices,
  deviceVolumes,
  hardwareAlertRetirementOutbox,
  monitorDefinitions,
  monitorDeviceState,
} from '../../db/schema';
import { compileMonitorInTx } from '../../services/monitors/monitorCompiler';
import { evaluateDeviceAlerts, evaluateDiskRunwayAlertsForDevice } from '../../services/alertService';
import { evaluateDiskRunwayAlertsForOrg } from '../../services/monitors/diskRunway/orgSweep';
import { __resetDiskRunwayForecastHookForTests } from '../../services/monitors/diskRunway/forecastHook';
import { __resetVolumeForecastHooksForTests, computeOrgVolumeForecasts } from '../../services/volumeForecastRun';
import { WORKER_REGISTRY } from '../../services/workerRegistry';
import { createAlertWorker, getAlertQueue, shutdownAlertWorkers } from '../../jobs/alertWorker';
import { drainSubjectAlertOutbox } from '../../services/subjectAlertOutbox';
import { addDays } from '../../services/volumeForecast';
import { createOrganization, createPartner, createSite, createUser } from './db-utils';

const SYSTEM_CTX: DbAccessContext = {
  scope: 'system',
  orgId: null,
  accessibleOrgIds: null,
  accessiblePartnerIds: null,
  userId: null,
};

const system = <T>(fn: () => Promise<T>) => withDbAccessContext(SYSTEM_CTX, fn);

/** The day every fixture forecast is computed for, and the day each pass is handed. */
const TODAY = '2027-03-01';

const createdOrgIds: string[] = [];
const createdPartnerIds: string[] = [];

afterEach(async () => {
  const orgIds = [...new Set(createdOrgIds)];
  const partnerIds = [...new Set(createdPartnerIds)];
  createdOrgIds.length = 0;
  createdPartnerIds.length = 0;
  await system(async () => {
    if (orgIds.length > 0) {
      await db.delete(alerts).where(inArray(alerts.orgId, orgIds));
      await db.delete(configurationPolicies).where(inArray(configurationPolicies.orgId, orgIds));
      await db.delete(monitorDefinitions).where(inArray(monitorDefinitions.orgId, orgIds));
      await db.delete(devices).where(inArray(devices.orgId, orgIds));
    }
    if (partnerIds.length > 0) {
      await db.delete(configurationPolicies).where(inArray(configurationPolicies.partnerId, partnerIds));
      // Cascades into the managed alert_templates / alert_rules.
      await db.delete(monitorDefinitions).where(inArray(monitorDefinitions.partnerId, partnerIds));
    }
  });
});

export interface RunwayTenant {
  partnerId: string;
  orgIds: [string, string];
  siteIds: [string, string];
  monitorId: string;
  monitorName: string;
  policyId: string;
}

/**
 * A partner with two orgs and one partner-wide `disk_runway` monitor
 * (`org_id` NULL), compiled the way the route does it, attached through a
 * partner-owned policy assigned at partner level (default) or to the first
 * org only.
 */
async function seedRunwayTenant(o: {
  withinDays?: number;
  autoResolve?: boolean | null;
  assign?: 'partner' | 'firstOrg';
} = {}): Promise<RunwayTenant> {
  const partner = await createPartner();
  const orgA = await createOrganization({ partnerId: partner.id });
  const orgB = await createOrganization({ partnerId: partner.id });
  const siteA = await createSite({ orgId: orgA.id });
  const siteB = await createSite({ orgId: orgB.id });
  const user = await createUser({ partnerId: partner.id, orgId: orgA.id });
  createdPartnerIds.push(partner.id);
  createdOrgIds.push(orgA.id, orgB.id);

  const [def] = await system(() =>
    db
      .insert(monitorDefinitions)
      .values({
        orgId: null,
        partnerId: partner.id,
        name: `Disk runway ${randomUUID().slice(0, 8)}`,
        kind: 'disk_runway',
        condition: { withinDays: o.withinDays ?? 30 },
        severity: 'medium',
        autoResolve: o.autoResolve === undefined ? true : o.autoResolve,
        deliveryMode: 'none',
        createdBy: user.id,
      })
      .returning(),
  );
  await system(() => db.transaction((tx) => compileMonitorInTx(tx, def!)));

  const policyId = await system(async () => {
    const [policy] = await db
      .insert(configurationPolicies)
      .values({ orgId: null, partnerId: partner.id, name: `runway-policy-${randomUUID().slice(0, 8)}`, status: 'active' })
      .returning({ id: configurationPolicies.id });
    const [link] = await db
      .insert(configPolicyFeatureLinks)
      .values({ configPolicyId: policy!.id, featureType: 'monitors' })
      .returning({ id: configPolicyFeatureLinks.id });
    await db.insert(configPolicyMonitors).values({ featureLinkId: link!.id, monitorId: def!.id });
    await db.insert(configPolicyAssignments).values(
      (o.assign ?? 'partner') === 'partner'
        ? { configPolicyId: policy!.id, level: 'partner', targetId: partner.id, priority: 0 }
        : { configPolicyId: policy!.id, level: 'organization', targetId: orgA.id, priority: 0 },
    );
    return policy!.id;
  });

  return {
    partnerId: partner.id, orgIds: [orgA.id, orgB.id], siteIds: [siteA.id, siteB.id],
    monitorId: def!.id, monitorName: def!.name, policyId,
  };
}

let deviceSeq = 0;

async function seedDevice(
  orgId: string,
  siteId: string,
  o: { status?: 'online' | 'offline'; hostname?: string; isEphemeral?: boolean } = {},
): Promise<string> {
  deviceSeq += 1;
  const [device] = await getTestDb()
    .insert(devices)
    .values({
      orgId,
      siteId,
      agentId: `agent-runway-${Date.now()}-${deviceSeq}`,
      hostname: o.hostname ?? `runway-host-${deviceSeq}`,
      osType: 'windows',
      osVersion: '11',
      architecture: 'x64',
      agentVersion: '1.0.0',
      status: o.status ?? 'online',
      lastSeenAt: new Date(),
      ...(o.isEphemeral ? { isEphemeral: true } : {}),
    })
    .returning({ id: devices.id });
  return device!.id;
}

interface ForecastPatch {
  state?: VolumeForecastState | null;
  inDays?: number;
  estimated?: boolean;
  computedFor?: string;
}

function forecastColumns(p: ForecastPatch) {
  const state = p.state === undefined ? 'growing' : p.state;
  if (state === null) {
    return {
      forecastState: null, paceBytesPerDay: null, projectedFullOn: null, earliestFullOn: null, forecastBasisDays: null,
      forecastUsesEstimated: null, forecastComputedFor: null, forecastTotalBytes: null, forecastFreeBytes: null,
    };
  }
  const computedFor = p.computedFor ?? TODAY;
  const projected = state === 'growing' ? addDays(computedFor, p.inDays ?? 21) : null;
  return {
    forecastState: state,
    paceBytesPerDay: state === 'growing' ? 2_000_000_000 : 0,
    projectedFullOn: projected,
    earliestFullOn: projected,
    forecastBasisDays: 28,
    forecastUsesEstimated: p.estimated ?? false,
    forecastComputedFor: computedFor,
    forecastTotalBytes: 500_000_000_000,
    forecastFreeBytes: 40_000_000_000,
  };
}

async function seedVolume(
  deviceId: string,
  orgId: string,
  o: { mountPoint: string } & ForecastPatch,
): Promise<{ volumeId: string; volumeKey: string }> {
  const volumeKey = normalizeScanPath('windows', o.mountPoint);
  const [row] = await system(() =>
    db
      .insert(deviceVolumes)
      .values({
        orgId,
        deviceId,
        volumeKey,
        mountPoint: o.mountPoint,
        fsType: 'NTFS',
        firstRecordedOn: addDays(TODAY, -60),
        lastRecordedOn: TODAY,
        ...forecastColumns(o),
      })
      .returning({ id: deviceVolumes.id }),
  );
  return { volumeId: row!.id, volumeKey };
}

async function setForecast(volumeId: string, patch: ForecastPatch): Promise<void> {
  await system(() => db.update(deviceVolumes).set(forecastColumns(patch)).where(eq(deviceVolumes.id, volumeId)));
}

async function runwayAlerts(orgId: string) {
  return system(() =>
    db
      .select()
      .from(alerts)
      .where(and(eq(alerts.orgId, orgId), sql`${alerts.context}->>'source' = 'disk_runway'`))
      .orderBy(alerts.subjectKey),
  );
}

async function currentEpisodeId(monitorId: string, deviceId: string): Promise<string | null> {
  const [row] = await system(() =>
    db
      .select({ id: monitorDeviceState.currentEpisodeId })
      .from(monitorDeviceState)
      .where(and(eq(monitorDeviceState.monitorId, monitorId), eq(monitorDeviceState.deviceId, deviceId))),
  );
  return row?.id ?? null;
}

describe('disk_runway on the minute device sweep (#13090)', () => {
  it('the minute device sweep leaves a disk_runway alert and its episode alone', async () => {
    const t = await seedRunwayTenant();
    const d = await seedDevice(t.orgIds[0], t.siteIds[0], { hostname: 'SERVER01' });
    const vol = await seedVolume(d, t.orgIds[0], { mountPoint: 'D:', state: 'growing', inDays: 21 });

    expect(await evaluateDiskRunwayAlertsForDevice(d, TODAY)).toHaveLength(1);
    await drainSubjectAlertOutbox(d);
    const episodeBefore = await currentEpisodeId(t.monitorId, d);
    expect(episodeBefore).not.toBeNull();

    // The volume has since recovered: a minute sweep that evaluated the rule
    // would close the alert (auto-resolve is on), and one that did not count
    // the monitor as evaluated would detach its episode. Neither may happen.
    await setForecast(vol.volumeId, { state: 'stable' });
    expect(await evaluateDeviceAlerts(d)).toEqual([]);
    await drainSubjectAlertOutbox(d);
    expect((await runwayAlerts(t.orgIds[0])).map((a) => a.status)).toEqual(['active']);
    expect(await currentEpisodeId(t.monitorId, d)).toBe(episodeBefore);
  });
});

/** What the alert worker's evaluate-disk-runway job runs: no ambient context. */
const nightly = (orgId: string, today = TODAY) => evaluateDiskRunwayAlertsForOrg(orgId, today);

async function setAlertStatus(alertId: string, status: 'acknowledged' | 'suppressed'): Promise<void> {
  await system(() => db.update(alerts).set({ status }).where(eq(alerts.id, alertId)));
}

async function startMaintenance(orgId: string): Promise<void> {
  await system(async () => {
    const [policy] = await db.insert(configurationPolicies).values({
      orgId, name: `Maintenance ${randomUUID().slice(0, 8)}`, status: 'active',
    }).returning();
    const [link] = await db.insert(configPolicyFeatureLinks).values({
      configPolicyId: policy!.id, featureType: 'maintenance',
    }).returning();
    await db.insert(configPolicyMaintenanceSettings).values({
      featureLinkId: link!.id, recurrence: 'once', durationHours: 2,
      windowStart: new Date(Date.now() - 60_000).toISOString(),
      timezone: 'UTC', suppressAlerts: true,
    });
    await db.insert(configPolicyAssignments).values({
      configPolicyId: policy!.id, level: 'organization', targetId: orgId, priority: 0,
    });
  });
}

describe('nightly disk runway (#13090)', () => {
  it('fires at the threshold and titles the alert by volume, device and window', async () => {
    const t = await seedRunwayTenant();
    const d = await seedDevice(t.orgIds[0], t.siteIds[0], { hostname: 'SERVER01' });
    const vol = await seedVolume(d, t.orgIds[0], { mountPoint: 'D:', inDays: 30 });

    const r = await nightly(t.orgIds[0]);
    expect(r).toMatchObject({ gated: true, candidates: 1, devicesEvaluated: 1, devicesFailed: 0, retired: 0 });
    expect(r.alertIds).toHaveLength(1);

    const [alert, ...rest] = await runwayAlerts(t.orgIds[0]);
    expect(rest).toEqual([]);
    expect(alert).toMatchObject({
      id: r.alertIds[0],
      status: 'active',
      orgId: t.orgIds[0],
      deviceId: d,
      monitorId: t.monitorId,
      subjectKey: vol.volumeKey,
      severity: 'medium',
      title: 'D: on SERVER01 is projected to fill within 30 days',
      message: `${t.monitorName}: as of 2027-03-01, D: on SERVER01 is projected to fill around 2027-03-31 (alert window 30 days)`,
    });
    expect(alert!.context).toMatchObject({
      source: 'disk_runway', subjectKey: vol.volumeKey, volumeId: vol.volumeId, mountPoint: 'D:',
      daysUntilFull: 30, withinDays: 30, computedFor: TODAY, projectedFullOn: '2027-03-31',
    });
  });

  it('passes the stored mount point through to the title unchanged', async () => {
    const t = await seedRunwayTenant();
    const d = await seedDevice(t.orgIds[0], t.siteIds[0], { hostname: 'FILES01' });
    await seedVolume(d, t.orgIds[0], { mountPoint: 'E:\\', inDays: 10 });

    await nightly(t.orgIds[0]);
    expect((await runwayAlerts(t.orgIds[0])).map((a) => a.title)).toEqual(['E:\\ on FILES01 is projected to fill within 30 days']);
  });

  it('does not fire on a forecast built from estimated history', async () => {
    const t = await seedRunwayTenant();
    const d = await seedDevice(t.orgIds[0], t.siteIds[0]);
    await seedVolume(d, t.orgIds[0], { mountPoint: 'C:', inDays: 5, estimated: true });

    expect(await nightly(t.orgIds[0])).toMatchObject({ gated: true, candidates: 0, alertIds: [] });
    expect(await runwayAlerts(t.orgIds[0])).toEqual([]);
  });

  it.each(['variable', 'stable', 'stale', 'insufficient_history'] as const)('does not fire in state %s', async (state) => {
    const t = await seedRunwayTenant();
    const d = await seedDevice(t.orgIds[0], t.siteIds[0]);
    await seedVolume(d, t.orgIds[0], { mountPoint: 'D:', state });

    expect((await nightly(t.orgIds[0])).alertIds).toEqual([]);
    expect(await runwayAlerts(t.orgIds[0])).toEqual([]);
  });

  it('opens one alert per volume when two volumes on one device qualify', async () => {
    const t = await seedRunwayTenant();
    const d = await seedDevice(t.orgIds[0], t.siteIds[0], { hostname: 'SERVER02' });
    const c = await seedVolume(d, t.orgIds[0], { mountPoint: 'C:', inDays: 10 });
    const dd = await seedVolume(d, t.orgIds[0], { mountPoint: 'D:', inDays: 20 });

    expect((await nightly(t.orgIds[0])).alertIds).toHaveLength(2);
    const open = await runwayAlerts(t.orgIds[0]);
    expect(open.map((a) => a.subjectKey).sort()).toEqual([c.volumeKey, dd.volumeKey].sort());
    expect(open.map((a) => a.title).sort()).toEqual([
      'C: on SERVER02 is projected to fill within 30 days',
      'D: on SERVER02 is projected to fill within 30 days',
    ]);
  });

  it('a second run raises no duplicate, also while the alert is acknowledged or suppressed', async () => {
    const t = await seedRunwayTenant();
    const d = await seedDevice(t.orgIds[0], t.siteIds[0]);
    await seedVolume(d, t.orgIds[0], { mountPoint: 'D:', inDays: 12 });

    await nightly(t.orgIds[0]);
    expect((await nightly(t.orgIds[0])).alertIds).toEqual([]);
    const [first] = await runwayAlerts(t.orgIds[0]);

    for (const status of ['acknowledged', 'suppressed'] as const) {
      await setAlertStatus(first!.id, status);
      expect((await nightly(t.orgIds[0])).alertIds).toEqual([]);
      expect((await runwayAlerts(t.orgIds[0])).map((a) => [a.id, a.status])).toEqual([[first!.id, status]]);
    }
  });

  it('holds at N + 3 and N + 7 and resolves past N + 7 with condition_cleared', async () => {
    const t = await seedRunwayTenant();
    const d = await seedDevice(t.orgIds[0], t.siteIds[0]);
    const vol = await seedVolume(d, t.orgIds[0], { mountPoint: 'D:', inDays: 21 });

    await nightly(t.orgIds[0]);
    for (const inDays of [33, 37]) {
      await setForecast(vol.volumeId, { inDays });
      await nightly(t.orgIds[0]);
      expect((await runwayAlerts(t.orgIds[0])).map((a) => a.status)).toEqual(['active']);
    }

    await setForecast(vol.volumeId, { inDays: 38 });
    await nightly(t.orgIds[0]);
    const [alert] = await runwayAlerts(t.orgIds[0]);
    expect(alert).toMatchObject({ status: 'resolved', resolutionReason: 'condition_cleared' });
    expect(alert!.resolutionNote).toContain('D: is no longer projected to fill within 30 days');
  });

  it('an open alert holds when its forecast falls back to estimated history', async () => {
    const t = await seedRunwayTenant();
    const d = await seedDevice(t.orgIds[0], t.siteIds[0]);
    const vol = await seedVolume(d, t.orgIds[0], { mountPoint: 'D:', inDays: 21 });

    await nightly(t.orgIds[0]);
    // No longer a candidate by its volume; the open alert keeps the device in the pass.
    await setForecast(vol.volumeId, { inDays: 21, estimated: true });
    expect(await nightly(t.orgIds[0])).toMatchObject({ candidates: 1, devicesEvaluated: 1, alertIds: [] });
    expect((await runwayAlerts(t.orgIds[0])).map((a) => a.status)).toEqual(['active']);

    // Past N + 7 it recovers even on estimated history.
    await setForecast(vol.volumeId, { inDays: 60, estimated: true });
    await nightly(t.orgIds[0]);
    expect((await runwayAlerts(t.orgIds[0]))[0]).toMatchObject({ status: 'resolved', resolutionReason: 'condition_cleared' });
  });

  it('a recovery to any other state resolves with condition_cleared', async () => {
    const t = await seedRunwayTenant();
    const d = await seedDevice(t.orgIds[0], t.siteIds[0]);
    const vol = await seedVolume(d, t.orgIds[0], { mountPoint: 'D:', inDays: 21 });

    await nightly(t.orgIds[0]);
    await setForecast(vol.volumeId, { state: 'variable' });
    await nightly(t.orgIds[0]);
    expect((await runwayAlerts(t.orgIds[0]))[0]).toMatchObject({ status: 'resolved', resolutionReason: 'condition_cleared' });
  });

  it('retires with source_retired when the forecast is cleared, even with auto-resolve off', async () => {
    const t = await seedRunwayTenant({ autoResolve: false });
    const d = await seedDevice(t.orgIds[0], t.siteIds[0]);
    const vol = await seedVolume(d, t.orgIds[0], { mountPoint: 'D:', inDays: 21 });

    await nightly(t.orgIds[0]);
    await setForecast(vol.volumeId, { state: null });
    expect(await nightly(t.orgIds[0])).toMatchObject({ retired: 1, retirementFailed: false });
    expect((await runwayAlerts(t.orgIds[0]))[0]).toMatchObject({
      status: 'resolved', resolutionReason: 'source_retired', resolutionNote: 'Volume no longer has a storage forecast',
    });
  });

  it('with auto-resolve inherited off, a volume past N + 7 keeps its alert open; a cleared forecast still retires it', async () => {
    const t = await seedRunwayTenant({ autoResolve: null });
    const d = await seedDevice(t.orgIds[0], t.siteIds[0]);
    const vol = await seedVolume(d, t.orgIds[0], { mountPoint: 'D:', inDays: 21 });

    await nightly(t.orgIds[0]);
    await setForecast(vol.volumeId, { inDays: 90 });
    await nightly(t.orgIds[0]);
    expect((await runwayAlerts(t.orgIds[0])).map((a) => a.status)).toEqual(['active']);

    await setForecast(vol.volumeId, { state: null });
    await nightly(t.orgIds[0]);
    expect((await runwayAlerts(t.orgIds[0]))[0]).toMatchObject({ status: 'resolved', resolutionReason: 'source_retired' });
  });

  it('a partner-wide policy reaches a device in a child org; the alert takes the device org', async () => {
    const t = await seedRunwayTenant();
    const d = await seedDevice(t.orgIds[1], t.siteIds[1], { hostname: 'BRANCH01' });
    await seedVolume(d, t.orgIds[1], { mountPoint: 'D:', inDays: 14 });

    expect((await nightly(t.orgIds[0])).candidates).toBe(0);
    expect((await nightly(t.orgIds[1])).alertIds).toHaveLength(1);
    const [alert] = await runwayAlerts(t.orgIds[1]);
    expect(alert).toMatchObject({
      orgId: t.orgIds[1], deviceId: d, monitorId: t.monitorId, title: 'D: on BRANCH01 is projected to fill within 30 days',
    });
  });

  it('a device with no disk_runway monitor gets nothing', async () => {
    const t = await seedRunwayTenant({ assign: 'firstOrg' });
    const d = await seedDevice(t.orgIds[1], t.siteIds[1]);
    await seedVolume(d, t.orgIds[1], { mountPoint: 'D:', inDays: 5 });

    // The partner-wide definition passes the gate for every org of the partner;
    // the policy reaches only the first org, so the pipeline finds no rule.
    expect(await nightly(t.orgIds[1])).toMatchObject({ gated: true, candidates: 1, devicesEvaluated: 1, alertIds: [] });
    expect(await runwayAlerts(t.orgIds[1])).toEqual([]);
  });

  it('an ephemeral device gets nothing', async () => {
    const t = await seedRunwayTenant();
    const d = await seedDevice(t.orgIds[0], t.siteIds[0], { isEphemeral: true });
    await seedVolume(d, t.orgIds[0], { mountPoint: 'D:', inDays: 5 });

    expect(await nightly(t.orgIds[0])).toMatchObject({ gated: true, candidates: 0 });
    expect(await runwayAlerts(t.orgIds[0])).toEqual([]);
  });

  it('an org of another partner, with no definition and no open alert, stops at the gate', async () => {
    await seedRunwayTenant();
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const site = await createSite({ orgId: org.id });
    createdPartnerIds.push(partner.id);
    createdOrgIds.push(org.id);
    const d = await seedDevice(org.id, site.id);
    await seedVolume(d, org.id, { mountPoint: 'D:', inDays: 5 });

    expect(await nightly(org.id)).toMatchObject({ gated: false, candidates: 0, alertIds: [] });
  });

  it('an open alert survives a night on which its volume was not recomputed', async () => {
    const t = await seedRunwayTenant();
    const d = await seedDevice(t.orgIds[0], t.siteIds[0]);
    await seedVolume(d, t.orgIds[0], { mountPoint: 'D:', inDays: 21 });
    await nightly(t.orgIds[0]);

    // The next night failed for this volume alone: its row still says TODAY.
    expect(await nightly(t.orgIds[0], addDays(TODAY, 1))).toMatchObject({ retired: 0, devicesEvaluated: 1 });
    expect((await runwayAlerts(t.orgIds[0])).map((a) => a.status)).toEqual(['active']);

    // Seven days on it is still evaluated as stored.
    await nightly(t.orgIds[0], addDays(TODAY, 7));
    expect((await runwayAlerts(t.orgIds[0])).map((a) => a.status)).toEqual(['active']);
  });

  it('a volume not recomputed for 8 days retires its alert', async () => {
    const t = await seedRunwayTenant({ autoResolve: false });
    const d = await seedDevice(t.orgIds[0], t.siteIds[0]);
    await seedVolume(d, t.orgIds[0], { mountPoint: 'D:', inDays: 21 });
    await nightly(t.orgIds[0]);

    expect((await nightly(t.orgIds[0], addDays(TODAY, 8))).retired).toBe(1);
    expect((await runwayAlerts(t.orgIds[0]))[0]).toMatchObject({ status: 'resolved', resolutionReason: 'source_retired' });
  });

  // Review Focus 2
  it('resolves an OFFLINE device whose forecast went stale', async () => {
    const t = await seedRunwayTenant();
    const d = await seedDevice(t.orgIds[0], t.siteIds[0], { status: 'offline' });
    const vol = await seedVolume(d, t.orgIds[0], { mountPoint: 'D:', inDays: 21 });

    await nightly(t.orgIds[0]);
    expect((await runwayAlerts(t.orgIds[0])).map((a) => a.status)).toEqual(['active']);
    await setForecast(vol.volumeId, { state: 'stale' });
    await nightly(t.orgIds[0]);
    expect((await runwayAlerts(t.orgIds[0]))[0]).toMatchObject({ status: 'resolved', resolutionReason: 'condition_cleared' });
  });

  // Review Focus 3
  it('during a maintenance window opens nothing but still retires and resolves', async () => {
    const t = await seedRunwayTenant();
    const d = await seedDevice(t.orgIds[0], t.siteIds[0]);
    const recovering = await seedVolume(d, t.orgIds[0], { mountPoint: 'D:', inDays: 21 });
    const clearing = await seedVolume(d, t.orgIds[0], { mountPoint: 'E:', inDays: 21 });
    await nightly(t.orgIds[0]);
    expect(await runwayAlerts(t.orgIds[0])).toHaveLength(2);

    await startMaintenance(t.orgIds[0]);
    await setForecast(recovering.volumeId, { state: 'stable' });
    await setForecast(clearing.volumeId, { state: null });
    const newcomer = await seedVolume(d, t.orgIds[0], { mountPoint: 'F:', inDays: 5 });

    expect((await nightly(t.orgIds[0])).alertIds).toEqual([]);
    const byKey = new Map((await runwayAlerts(t.orgIds[0])).map((a) => [a.subjectKey, a]));
    expect(byKey.get(recovering.volumeKey)).toMatchObject({ status: 'resolved', resolutionReason: 'condition_cleared' });
    expect(byKey.get(clearing.volumeKey)).toMatchObject({ status: 'resolved', resolutionReason: 'source_retired' });
    expect(byKey.has(newcomer.volumeKey)).toBe(false);
  });

  // Review Focus 4
  it('a volume projected before the computed day fires; the message carries the date', async () => {
    const t = await seedRunwayTenant();
    const d = await seedDevice(t.orgIds[0], t.siteIds[0], { hostname: 'SERVER01' });
    await seedVolume(d, t.orgIds[0], { mountPoint: 'D:', inDays: -2 });

    await nightly(t.orgIds[0]);
    const [alert] = await runwayAlerts(t.orgIds[0]);
    expect(alert!.title).toBe('D: on SERVER01 is projected to fill within 30 days');
    expect(alert!.message).toContain('projected to fill around 2027-02-27');
    expect(alert!.context).toMatchObject({ daysUntilFull: -2 });
  });

  // Review Focus 5
  it('retires the alert when the volume catalog row is gone, and drains its recovery', async () => {
    const t = await seedRunwayTenant({ autoResolve: false });
    const d = await seedDevice(t.orgIds[0], t.siteIds[0]);
    const vol = await seedVolume(d, t.orgIds[0], { mountPoint: 'D:', inDays: 21 });
    await nightly(t.orgIds[0]);

    await system(() => db.delete(deviceVolumes).where(eq(deviceVolumes.id, vol.volumeId)));
    expect(await nightly(t.orgIds[0])).toMatchObject({ retired: 1, drainsFailed: 0 });
    expect((await runwayAlerts(t.orgIds[0]))[0]).toMatchObject({ status: 'resolved', resolutionReason: 'source_retired' });
    // The staged recovery was published after commit, so nothing is left waiting.
    const waiting = await system(() =>
      db.select({ id: hardwareAlertRetirementOutbox.id }).from(hardwareAlertRetirementOutbox)
        .where(eq(hardwareAlertRetirementOutbox.orgId, t.orgIds[0])),
    );
    expect(waiting).toEqual([]);
  });
});

describe('the nightly forecast drives the pass (#13090, C4 hook)', () => {
  it('the volumeForecast registry entry registers the hook; a forecast run that clears a volume retires its alert through the alert queue', async () => {
    const t = await seedRunwayTenant({ autoResolve: false });
    const d = await seedDevice(t.orgIds[0], t.siteIds[0]);
    await seedVolume(d, t.orgIds[0], { mountPoint: 'D:', inDays: 21 });
    await nightly(t.orgIds[0]);
    expect((await runwayAlerts(t.orgIds[0])).map((a) => a.status)).toEqual(['active']);

    __resetVolumeForecastHooksForTests();
    __resetDiskRunwayForecastHookForTests();
    const entry = WORKER_REGISTRY.find((w) => w.name === 'volumeForecast');
    expect(entry?.placement).toBe('global');
    await entry!.load(); // registers the hook; the forecast worker itself is not started

    const worker = createAlertWorker();
    const failures: Error[] = [];
    worker.on('failed', (_job, error) => failures.push(error));
    try {
      await worker.waitUntilReady();
      // The volume has no recorded history, so tonight's forecast clears it
      // (computed 0): the hook still runs for the org and the pass retires.
      expect(await computeOrgVolumeForecasts(t.orgIds[0], TODAY)).toEqual({ computed: 0, cleared: 1 });
      await expect.poll(async () => (await runwayAlerts(t.orgIds[0]))[0]?.resolutionReason, { timeout: 20000 })
        .toBe('source_retired');
      await expect.poll(async () => {
        const counts = await getAlertQueue().getJobCounts('wait', 'active', 'delayed');
        return Object.values(counts).reduce((sum, count) => sum + count, 0);
      }, { timeout: 15000 }).toBe(0);
      expect(failures).toEqual([]);
    } finally {
      __resetVolumeForecastHooksForTests();
      __resetDiskRunwayForecastHookForTests();
      try { await worker.close(); } finally { await shutdownAlertWorkers(); }
    }
  }, 60000);
});
