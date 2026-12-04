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
  configPolicyMonitors,
  configurationPolicies,
  devices,
  deviceVolumes,
  monitorDefinitions,
  monitorDeviceState,
} from '../../db/schema';
import { compileMonitorInTx } from '../../services/monitors/monitorCompiler';
import { evaluateDeviceAlerts, evaluateDiskRunwayAlertsForDevice } from '../../services/alertService';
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

  return { partnerId: partner.id, orgIds: [orgA.id, orgB.id], siteIds: [siteA.id, siteB.id], monitorId: def!.id, policyId };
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
