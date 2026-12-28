/**
 * #13177 (disk space over time W13, #13090) — an open `disk_runway` alert's
 * dated message follows the nightly forecast, on real Postgres.
 *
 * Text only: the same alert row keeps its id, title, status, `triggered_at`,
 * acknowledgement and episode, and nothing outbound happens (the event bus is
 * the one door to notifications, escalation, webhooks, PSA and automations,
 * so it is spied on). "Zero writes" is read from `partner_feed_xid`, which a
 * row trigger stamps on every UPDATE of `alerts`.
 */
import './setup';
import { getTestDb } from './setup';
import { randomUUID } from 'crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { normalizeScanPath, type VolumeForecastState } from '@breeze/shared';

const { publishEventMock, correlationMock } = vi.hoisted(() => ({
  publishEventMock: vi.fn(async () => 'event-id'),
  correlationMock: vi.fn(async () => 'correlation-job'),
}));
vi.mock('../../services/eventBus', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../services/eventBus')>(),
  publishEvent: publishEventMock,
}));
vi.mock('../../jobs/alertCorrelation', () => ({ enqueueAlertCorrelation: correlationMock }));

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
  monitorDefinitions,
} from '../../db/schema';
import { compileMonitorInTx } from '../../services/monitors/monitorCompiler';
import { getRedis } from '../../services/redis';
import { evaluateDiskRunwayAlertsForOrg } from '../../services/monitors/diskRunway/orgSweep';
import { refreshOpenDiskRunwayAlertMessages } from '../../services/monitors/diskRunway/messageRefresh';
import { diskRunwayKind } from '../../services/monitors/kinds/diskRunway';
import { addDays } from '../../services/volumeForecast';
import { createOrganization, createPartner, createSite, createUser } from './db-utils';

const SYSTEM_CTX: DbAccessContext = {
  scope: 'system', orgId: null, accessibleOrgIds: null, accessiblePartnerIds: null, userId: null,
};
const system = <T>(fn: () => Promise<T>) => withDbAccessContext(SYSTEM_CTX, fn);

const TODAY = '2027-03-01';
const NEXT = addDays(TODAY, 1);

const createdOrgIds: string[] = [];
const createdPartnerIds: string[] = [];

beforeEach(() => {
  publishEventMock.mockClear();
  correlationMock.mockClear();
});

afterEach(async () => {
  const orgIds = [...new Set(createdOrgIds)];
  const partnerIds = [...new Set(createdPartnerIds)];
  createdOrgIds.length = 0;
  createdPartnerIds.length = 0;
  await system(async () => {
    if (orgIds.length > 0) {
      await db.delete(alerts).where(inArray(alerts.orgId, orgIds));
      await db.delete(configurationPolicies).where(inArray(configurationPolicies.orgId, orgIds));
      await db.delete(devices).where(inArray(devices.orgId, orgIds));
    }
    if (partnerIds.length > 0) {
      await db.delete(configurationPolicies).where(inArray(configurationPolicies.partnerId, partnerIds));
      await db.delete(monitorDefinitions).where(inArray(monitorDefinitions.partnerId, partnerIds));
    }
  });
});

interface Tenant { orgIds: [string, string]; siteIds: [string, string]; monitorName: string }

/** A partner with two orgs and one partner-wide `disk_runway` monitor, assigned at partner level. */
async function seedTenant(): Promise<Tenant> {
  const partner = await createPartner();
  const orgA = await createOrganization({ partnerId: partner.id });
  const orgB = await createOrganization({ partnerId: partner.id });
  const siteA = await createSite({ orgId: orgA.id });
  const siteB = await createSite({ orgId: orgB.id });
  const user = await createUser({ partnerId: partner.id, orgId: orgA.id });
  createdPartnerIds.push(partner.id);
  createdOrgIds.push(orgA.id, orgB.id);

  const [def] = await system(() => db.insert(monitorDefinitions).values({
    orgId: null, partnerId: partner.id, name: `Disk runway ${randomUUID().slice(0, 8)}`, kind: 'disk_runway',
    condition: { withinDays: 30 }, severity: 'medium', autoResolve: true, deliveryMode: 'none', createdBy: user.id,
  }).returning());
  await system(() => db.transaction((tx) => compileMonitorInTx(tx, def!)));
  await system(async () => {
    const [policy] = await db.insert(configurationPolicies)
      .values({ orgId: null, partnerId: partner.id, name: `runway-policy-${randomUUID().slice(0, 8)}`, status: 'active' })
      .returning({ id: configurationPolicies.id });
    const [link] = await db.insert(configPolicyFeatureLinks)
      .values({ configPolicyId: policy!.id, featureType: 'monitors' })
      .returning({ id: configPolicyFeatureLinks.id });
    await db.insert(configPolicyMonitors).values({ featureLinkId: link!.id, monitorId: def!.id });
    await db.insert(configPolicyAssignments)
      .values({ configPolicyId: policy!.id, level: 'partner', targetId: partner.id, priority: 0 });
  });
  return { orgIds: [orgA.id, orgB.id], siteIds: [siteA.id, siteB.id], monitorName: def!.name };
}

let deviceSeq = 0;
async function seedDevice(orgId: string, siteId: string, hostname: string): Promise<string> {
  deviceSeq += 1;
  const [device] = await getTestDb().insert(devices).values({
    orgId, siteId, agentId: `agent-runway-refresh-${Date.now()}-${deviceSeq}`, hostname,
    osType: 'windows', osVersion: '11', architecture: 'x64', agentVersion: '1.0.0', status: 'online', lastSeenAt: new Date(),
  }).returning({ id: devices.id });
  return device!.id;
}

interface ForecastPatch { state?: VolumeForecastState; inDays?: number | null; computedFor?: string }

function forecastColumns(p: ForecastPatch) {
  const state = p.state ?? 'growing';
  const computedFor = p.computedFor ?? TODAY;
  const projected = state === 'growing' && p.inDays !== null ? addDays(computedFor, p.inDays ?? 21) : null;
  return {
    forecastState: state, paceBytesPerDay: state === 'growing' ? 2_000_000_000 : 0, projectedFullOn: projected,
    earliestFullOn: projected, forecastBasisDays: 28, forecastUsesEstimated: false, forecastComputedFor: computedFor,
    forecastTotalBytes: 500_000_000_000, forecastFreeBytes: 40_000_000_000,
  };
}

async function seedVolume(deviceId: string, orgId: string, mountPoint: string, p: ForecastPatch): Promise<string> {
  const [row] = await system(() => db.insert(deviceVolumes).values({
    orgId, deviceId, volumeKey: normalizeScanPath('windows', mountPoint), mountPoint, fsType: 'NTFS',
    firstRecordedOn: addDays(TODAY, -60), lastRecordedOn: TODAY, ...forecastColumns(p),
  }).returning({ id: deviceVolumes.id }));
  return row!.id;
}

async function setForecast(volumeId: string, p: ForecastPatch): Promise<void> {
  await system(() => db.update(deviceVolumes).set(forecastColumns(p)).where(eq(deviceVolumes.id, volumeId)));
}

async function runwayAlerts(orgId: string) {
  return system(() => db
    .select({ row: alerts, feedXid: sql<string>`${alerts.partnerFeedXid}::text` })
    .from(alerts)
    .where(and(eq(alerts.orgId, orgId), sql`${alerts.context}->>'source' = 'disk_runway'`))
    .orderBy(alerts.triggeredAt));
}

const nightly = (orgId: string, today = TODAY) => evaluateDiskRunwayAlertsForOrg(orgId, today);

/** Night 1: one open alert, its trigger already announced, and the spies cleared. */
async function openOne(orgIndex: 0 | 1 = 0) {
  const t = await seedTenant();
  const orgId = t.orgIds[orgIndex];
  const deviceId = await seedDevice(orgId, t.siteIds[orgIndex], 'SRV-FILE01');
  const volumeId = await seedVolume(deviceId, orgId, 'D:', { inDays: 21 });
  const r = await nightly(orgId);
  expect(r.alertIds).toHaveLength(1);
  // The pass drains the subject outbox after commit: the trigger is announced once.
  expect(publishEventMock.mock.calls.filter((call) => (call as unknown[])[0] === 'alert.triggered')).toHaveLength(1);
  const [opened] = await runwayAlerts(orgId);
  expect(opened!.row.context).not.toHaveProperty('_subjectDispatch');
  publishEventMock.mockClear();
  correlationMock.mockClear();
  return { t, orgId, deviceId, volumeId, opened: opened! };
}

const message = (t: Tenant, computedFor: string, projectedFullOn: string) =>
  `${t.monitorName}: as of ${computedFor}, D: on SRV-FILE01 is projected to fill around ${projectedFullOn} (alert window 30 days)`;

function expectNothingOutbound() {
  expect(publishEventMock).not.toHaveBeenCalled();
  expect(correlationMock).not.toHaveBeenCalled();
}

describe('an open disk_runway alert follows the nightly forecast (#13177)', () => {
  it('night 2 with a moved forecast rewrites the same alert\'s message and context, and nothing else', async () => {
    const { t, orgId, volumeId, opened } = await openOne();
    expect(opened.row.message).toBe(message(t, TODAY, '2027-03-22'));

    await setForecast(volumeId, { computedFor: NEXT, inDays: 24 });
    const r = await nightly(orgId, NEXT);
    expect(r).toMatchObject({ devicesEvaluated: 1, devicesFailed: 0, alertIds: [] });

    const rows = await runwayAlerts(orgId);
    expect(rows).toHaveLength(1);
    const after = rows[0]!.row;
    expect(after.id).toBe(opened.row.id);
    expect(after.message).toBe(message(t, NEXT, '2027-03-26'));
    // Exactly the two forecast fields moved; every other context key is as it opened.
    expect(after.context).toEqual({ ...(opened.row.context as object), computedFor: NEXT, projectedFullOn: '2027-03-26' });
    expect(after.context).not.toHaveProperty('_subjectDispatch');
    expect(after.title).toBe(opened.row.title);
    expect(after.triggeredAt).toEqual(opened.row.triggeredAt);
    expect(after.status).toBe('active');
    expect(after.severity).toBe(opened.row.severity);
    expect(after.episodeId).toBe(opened.row.episodeId);
    expect(rows[0]!.feedXid).not.toBe(opened.feedXid);
    expectNothingOutbound();
  });

  it('an acknowledged alert is refreshed and stays acknowledged', async () => {
    const { t, orgId, volumeId, opened } = await openOne();
    const ackAt = new Date('2027-03-01T12:00:00Z');
    await system(() => db.update(alerts).set({ status: 'acknowledged', acknowledgedAt: ackAt }).where(eq(alerts.id, opened.row.id)));

    await setForecast(volumeId, { computedFor: NEXT, inDays: 18 });
    await nightly(orgId, NEXT);
    const [after] = await runwayAlerts(orgId);
    expect(after!.row).toMatchObject({
      id: opened.row.id, status: 'acknowledged', acknowledgedAt: ackAt, message: message(t, NEXT, '2027-03-20'),
    });
    expectNothingOutbound();
  });

  it('a suppressed alert is refreshed and stays suppressed', async () => {
    const { t, orgId, volumeId, opened } = await openOne();
    await system(() => db.update(alerts).set({ status: 'suppressed' }).where(eq(alerts.id, opened.row.id)));

    await setForecast(volumeId, { computedFor: NEXT, inDays: 17 });
    await nightly(orgId, NEXT);
    const [after] = await runwayAlerts(orgId);
    expect(after!.row).toMatchObject({ id: opened.row.id, status: 'suppressed', message: message(t, NEXT, '2027-03-19') });
    expectNothingOutbound();
  });

  it('of two open volumes only the one whose forecast moved is rewritten', async () => {
    const t = await seedTenant();
    const orgId = t.orgIds[0];
    const deviceId = await seedDevice(orgId, t.siteIds[0], 'SRV-FILE01');
    const d = await seedVolume(deviceId, orgId, 'D:', { inDays: 21 });
    await seedVolume(deviceId, orgId, 'E:', { inDays: 14 });
    expect((await nightly(orgId)).alertIds).toHaveLength(2);
    const before = new Map((await runwayAlerts(orgId)).map((a) => [a.row.subjectKey, a]));
    publishEventMock.mockClear();
    correlationMock.mockClear();

    // E: is not recomputed tonight (its row still says TODAY); D: moved.
    await setForecast(d, { computedFor: NEXT, inDays: 22 });
    await nightly(orgId, NEXT);
    const after = new Map((await runwayAlerts(orgId)).map((a) => [a.row.subjectKey, a]));
    const dKey = normalizeScanPath('windows', 'D:');
    const eKey = normalizeScanPath('windows', 'E:');
    expect(after.get(dKey)!.row.message).toBe(message(t, NEXT, '2027-03-24'));
    expect(after.get(dKey)!.feedXid).not.toBe(before.get(dKey)!.feedXid);
    expect(after.get(eKey)!.row.message).toBe(before.get(eKey)!.row.message);
    expect(after.get(eKey)!.feedXid).toBe(before.get(eKey)!.feedXid);
    expectNothingOutbound();
  });

  it('a staged outbox envelope on the row survives a refresh untouched', async () => {
    const { t, deviceId, opened } = await openOne();
    // An envelope still waiting for the drain (the refresh must never rewrite or drop it).
    const envelope = { eventId: randomUUID(), eventType: 'alert.triggered', payload: { marker: 'staged' } };
    await system(() => db.update(alerts)
      .set({ context: sql`${alerts.context} || jsonb_build_object('_subjectDispatch', ${JSON.stringify(envelope)}::jsonb)` })
      .where(eq(alerts.id, opened.row.id)));
    const [staged] = await runwayAlerts(opened.row.orgId);

    const subjectKey = opened.row.subjectKey!;
    const refreshed = await system(() => refreshOpenDiskRunwayAlertMessages({
      ruleId: opened.row.ruleId!, deviceId, messageTemplate: diskRunwayKind.messageTemplate,
      subjects: [{
        subjectKey, status: 'breaching', description: 'x',
        context: { source: 'disk_runway', subjectKey, computedFor: NEXT, projectedFullOn: '2027-03-23' },
      }],
    }));
    expect(refreshed).toEqual([opened.row.id]);
    const [after] = await runwayAlerts(opened.row.orgId);
    expect(after!.row.context).toEqual({
      ...(staged!.row.context as object), computedFor: NEXT, projectedFullOn: '2027-03-23',
    });
    expect((after!.row.context as Record<string, unknown>)._subjectDispatch).toEqual(envelope);
    expect(after!.row.message).toBe(message(t, NEXT, '2027-03-23'));
    // Called directly: the pass's drain never ran, so nothing was published.
    expectNothingOutbound();
  });

  it('a holding volume with a projected date refreshes; one without a date leaves the text alone', async () => {
    const { t, orgId, volumeId, opened } = await openOne();

    // N + 3: outside the window, inside the margin, so it holds.
    await setForecast(volumeId, { computedFor: NEXT, inDays: 33 });
    await nightly(orgId, NEXT);
    let [after] = await runwayAlerts(orgId);
    expect(after!.row).toMatchObject({ id: opened.row.id, status: 'active', message: message(t, NEXT, '2027-04-04') });

    const xid = after!.feedXid;
    const third = addDays(TODAY, 2);
    await setForecast(volumeId, { computedFor: third, inDays: null });
    await nightly(orgId, third);
    [after] = await runwayAlerts(orgId);
    expect(after!.row).toMatchObject({ status: 'active', message: message(t, NEXT, '2027-04-04') });
    expect(after!.feedXid).toBe(xid);
    expectNothingOutbound();
  });

  it('an unchanged forecast, and a second run of the same night, write nothing', async () => {
    const { orgId, volumeId, opened } = await openOne();

    await nightly(orgId);
    let [after] = await runwayAlerts(orgId);
    expect(after!.feedXid).toBe(opened.feedXid);

    await setForecast(volumeId, { computedFor: NEXT, inDays: 20 });
    await nightly(orgId, NEXT);
    [after] = await runwayAlerts(orgId);
    const refreshedXid = after!.feedXid;
    expect(refreshedXid).not.toBe(opened.feedXid);

    // The job has three attempts: a re-run of the same night changes nothing.
    expect(await nightly(orgId, NEXT)).toMatchObject({ devicesFailed: 0, alertIds: [] });
    [after] = await runwayAlerts(orgId);
    expect(after!.feedXid).toBe(refreshedXid);
    expectNothingOutbound();
  });

  it('a resolved alert is untouched, and a new firing opens a new alert as before', async () => {
    const { t, orgId, deviceId, volumeId, opened } = await openOne();

    await setForecast(volumeId, { state: 'stable' });
    await nightly(orgId);
    const [resolved] = await runwayAlerts(orgId);
    expect(resolved!.row).toMatchObject({ id: opened.row.id, status: 'resolved', message: opened.row.message });

    // The first trigger's per-volume cooldown would hold a re-open on the same
    // day; model it having run out by the next firing.
    const redis = getRedis()!;
    const keys = await redis.keys(`breeze:alerts:cooldown:*:${deviceId}:*`);
    expect(keys.length).toBeGreaterThan(0);
    await redis.del(...keys);
    await setForecast(volumeId, { computedFor: NEXT, inDays: 10 });
    const r = await nightly(orgId, NEXT);
    expect(r.alertIds).toHaveLength(1);
    const rows = await runwayAlerts(orgId);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.row).toMatchObject({ id: opened.row.id, status: 'resolved', message: opened.row.message });
    expect(rows[0]!.feedXid).toBe(resolved!.feedXid);
    expect(rows[1]!.row).toMatchObject({ id: r.alertIds[0], status: 'active', message: message(t, NEXT, '2027-03-12') });
  });

  it('a partner-wide policy\'s alert on a child org\'s device refreshes under the device org', async () => {
    const { t, orgId, volumeId, opened } = await openOne(1);
    expect(opened.row.orgId).toBe(t.orgIds[1]);

    await setForecast(volumeId, { computedFor: NEXT, inDays: 15 });
    await nightly(orgId, NEXT);
    const [after] = await runwayAlerts(t.orgIds[1]);
    expect(after!.row).toMatchObject({ id: opened.row.id, orgId: t.orgIds[1], message: message(t, NEXT, '2027-03-17') });
    expect(await runwayAlerts(t.orgIds[0])).toEqual([]);
    expectNothingOutbound();
  });

  it('a maintenance window does not block the refresh', async () => {
    const { t, orgId, deviceId, volumeId, opened } = await openOne();
    await system(async () => {
      const [policy] = await db.insert(configurationPolicies)
        .values({ orgId, name: `Maintenance ${randomUUID().slice(0, 8)}`, status: 'active' }).returning();
      const [link] = await db.insert(configPolicyFeatureLinks)
        .values({ configPolicyId: policy!.id, featureType: 'maintenance' }).returning();
      await db.insert(configPolicyMaintenanceSettings).values({
        featureLinkId: link!.id, recurrence: 'once', durationHours: 2,
        windowStart: new Date(Date.now() - 60_000).toISOString(), timezone: 'UTC', suppressAlerts: true,
      });
      await db.insert(configPolicyAssignments)
        .values({ configPolicyId: policy!.id, level: 'organization', targetId: orgId, priority: 0 });
    });

    await setForecast(volumeId, { computedFor: NEXT, inDays: 19 });
    // Control: the window is in force, so a volume that newly breaches opens nothing.
    await seedVolume(deviceId, orgId, 'F:', { computedFor: NEXT, inDays: 5 });
    expect((await nightly(orgId, NEXT)).alertIds).toEqual([]);
    const rows = await runwayAlerts(orgId);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.row).toMatchObject({ id: opened.row.id, status: 'active', message: message(t, NEXT, '2027-03-21') });
    expectNothingOutbound();
  });
});
