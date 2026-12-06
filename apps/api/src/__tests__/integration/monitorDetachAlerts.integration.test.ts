/**
 * #13081 — a monitor that stops applying to a device closes its episode AND
 * resolves its open alerts there (`source_retired`), against a real database:
 * the episode close, the CAS resolve and the retirement-outbox staging share
 * one transaction, and the per-device sweep reaches the detach scan even when
 * no rule is left for the device.
 */
import './setup';
import { getTestDb } from './setup';
import { afterEach, describe, expect, it } from 'vitest';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db, withDbAccessContext, type DbAccessContext } from '../../db';
import {
  alerts,
  devices,
  hardwareAlertRetirementOutbox,
  monitorDefinitions,
  monitorDeviceState,
  monitorEpisodes,
} from '../../db/schema';
import { createOrganization, createPartner, createSite } from './db-utils';
import { recordMonitorEvaluation } from '../../services/monitors/episodeService';
import {
  detachMonitorAndRetireAlerts,
  evaluateDeviceAlerts,
  MONITOR_DETACHED_RESOLUTION_NOTE,
} from '../../services/alertService';

const SYSTEM_CTX: DbAccessContext = {
  scope: 'system',
  orgId: null,
  accessibleOrgIds: null,
  accessiblePartnerIds: null,
  userId: null,
};

const system = <T>(fn: () => Promise<T>) => withDbAccessContext(SYSTEM_CTX, fn);

const createdOrgIds: string[] = [];

afterEach(async () => {
  const orgIds = [...new Set(createdOrgIds)];
  createdOrgIds.length = 0;
  if (orgIds.length === 0) return;
  await system(async () => {
    await db.delete(hardwareAlertRetirementOutbox).where(inArray(hardwareAlertRetirementOutbox.orgId, orgIds));
    await db.delete(alerts).where(inArray(alerts.orgId, orgIds));
    await db.delete(devices).where(inArray(devices.orgId, orgIds));
    await db.delete(monitorDefinitions).where(inArray(monitorDefinitions.orgId, orgIds));
  });
});

let seq = 0;

async function fixture() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  createdOrgIds.push(org.id);
  const site = await createSite({ orgId: org.id });
  const device = async () => {
    seq += 1;
    const [row] = await getTestDb().insert(devices).values({
      orgId: org.id,
      siteId: site.id,
      agentId: `agent-detach-${Date.now()}-${seq}`,
      hostname: `detach-host-${seq}`,
      osType: 'windows',
      osVersion: '11',
      architecture: 'x64',
      agentVersion: '1.0.0',
    }).returning({ id: devices.id });
    return row!.id;
  };
  const monitor = async () => {
    const [row] = await getTestDb().insert(monitorDefinitions).values({
      orgId: org.id,
      name: `monitor-${Math.random().toString(36).slice(2, 10)}`,
      kind: 'cpu',
      condition: { operator: 'gt', value: 90 },
      severity: 'high',
      pauseResponsesOnEscalation: true,
    }).returning({ id: monitorDefinitions.id });
    return row!.id;
  };
  return { orgId: org.id, deviceA: await device(), deviceB: await device(), monitor };
}

async function openEpisode(monitorId: string, deviceId: string, orgId: string) {
  return system(() => recordMonitorEvaluation({
    monitor: { id: monitorId, recurrenceThreshold: null, recurrenceWindowHours: null, pauseResponsesOnEscalation: true } as never,
    deviceId,
    orgId,
    observation: 'breach',
  }));
}

async function seedAlert(values: {
  orgId: string;
  deviceId: string;
  monitorId: string;
  episodeId?: string | null;
  subjectKey?: string;
  requiresHuman?: boolean;
  status?: 'active' | 'acknowledged' | 'suppressed';
}) {
  const [row] = await getTestDb().insert(alerts).values({
    orgId: values.orgId,
    deviceId: values.deviceId,
    monitorId: values.monitorId,
    episodeId: values.episodeId ?? null,
    subjectKey: values.subjectKey ?? null,
    requiresHuman: values.requiresHuman ?? false,
    status: values.status ?? 'active',
    severity: 'high',
    title: 'CPU high',
    message: 'CPU high',
    context: {},
  }).returning({ id: alerts.id });
  return row!.id;
}

async function alertRow(id: string) {
  const [row] = await system(() => db.select().from(alerts).where(eq(alerts.id, id)));
  return row!;
}

describe('detachMonitorAndRetireAlerts (#13081)', () => {
  it('closes the episode and resolves every open alert of the monitor on that device, and nothing else', async () => {
    const f = await fixture();
    const gone = await f.monitor();
    const kept = await f.monitor();
    const { episodeId } = await openEpisode(gone, f.deviceA, f.orgId);

    const deviceLevel = await seedAlert({ orgId: f.orgId, deviceId: f.deviceA, monitorId: gone, episodeId });
    const acknowledged = await seedAlert({ orgId: f.orgId, deviceId: f.deviceA, monitorId: gone, status: 'acknowledged', subjectKey: 'ack' });
    const escalation = await seedAlert({ orgId: f.orgId, deviceId: f.deviceA, monitorId: gone, requiresHuman: true, subjectKey: 'esc' });
    const subject = await seedAlert({ orgId: f.orgId, deviceId: f.deviceA, monitorId: gone, subjectKey: 'disk:C' });
    const otherMonitor = await seedAlert({ orgId: f.orgId, deviceId: f.deviceA, monitorId: kept });
    const otherDevice = await seedAlert({ orgId: f.orgId, deviceId: f.deviceB, monitorId: gone });

    const result = await system(() => detachMonitorAndRetireAlerts(gone, f.deviceA));

    expect(result).toEqual({ resolved: 4 });
    for (const id of [deviceLevel, acknowledged, escalation, subject]) {
      expect(await alertRow(id)).toMatchObject({
        status: 'resolved',
        resolutionReason: 'source_retired',
        resolutionNote: MONITOR_DETACHED_RESOLUTION_NOTE,
        resolvedBy: null,
      });
    }
    expect((await alertRow(otherMonitor)).status).toBe('active');
    expect((await alertRow(otherDevice)).status).toBe('active');

    const [episode] = await system(() => db.select().from(monitorEpisodes).where(eq(monitorEpisodes.id, episodeId!)));
    expect(episode).toMatchObject({ endReason: 'monitor_detached' });
    const [state] = await system(() => db.select().from(monitorDeviceState).where(and(
      eq(monitorDeviceState.monitorId, gone), eq(monitorDeviceState.deviceId, f.deviceA),
    )));
    expect(state!.currentEpisodeId).toBeNull();

    // Subject alerts publish after commit: their envelopes wait in the
    // retirement outbox, and the alert row keeps no local copy.
    const staged = await system(() => db.select({ envelope: hardwareAlertRetirementOutbox.envelope })
      .from(hardwareAlertRetirementOutbox)
      .where(eq(hardwareAlertRetirementOutbox.orgId, f.orgId)));
    const stagedAlertIds = staged.map((r) => (r.envelope as { payload: { alertId: string } }).payload.alertId).sort();
    expect(stagedAlertIds).toEqual([acknowledged, escalation, subject].sort());
    expect((await alertRow(subject)).context).not.toHaveProperty('_subjectResolutionDispatch');
  });

  it('rolls the episode close back with the resolve, so the next sweep retries the pair', async () => {
    const f = await fixture();
    const gone = await f.monitor();
    const { episodeId } = await openEpisode(gone, f.deviceA, f.orgId);
    const alertId = await seedAlert({ orgId: f.orgId, deviceId: f.deviceA, monitorId: gone, subjectKey: 'disk:C' });

    // Break the last step only: a check constraint that rejects every new
    // outbox row makes the staging INSERT fail after the episode closed and
    // the alert resolved inside the same transaction.
    await getTestDb().execute(sql`ALTER TABLE hardware_alert_retirement_outbox
      ADD CONSTRAINT test_13081_block CHECK (false) NOT VALID`);
    try {
      await expect(system(() => detachMonitorAndRetireAlerts(gone, f.deviceA))).rejects.toThrow();
    } finally {
      await getTestDb().execute(sql`ALTER TABLE hardware_alert_retirement_outbox DROP CONSTRAINT test_13081_block`);
    }

    expect((await alertRow(alertId)).status).toBe('active');
    const [episode] = await system(() => db.select().from(monitorEpisodes).where(eq(monitorEpisodes.id, episodeId!)));
    expect(episode!.endedAt).toBeNull();
  });
});

describe('the per-device sweep (#13081)', () => {
  it('resolves the alerts of a monitor that no longer applies, even when no rule is left for the device', async () => {
    const f = await fixture();
    const gone = await f.monitor();
    const { episodeId } = await openEpisode(gone, f.deviceA, f.orgId);
    const alertId = await seedAlert({ orgId: f.orgId, deviceId: f.deviceA, monitorId: gone, episodeId });

    // No policy attaches `gone` to the device any more, and no other rule
    // applies: the sweep has nothing to evaluate.
    await expect(evaluateDeviceAlerts(f.deviceA)).resolves.toEqual([]);

    expect(await alertRow(alertId)).toMatchObject({ status: 'resolved', resolutionReason: 'source_retired' });
    const [episode] = await system(() => db.select().from(monitorEpisodes).where(eq(monitorEpisodes.id, episodeId!)));
    expect(episode).toMatchObject({ endReason: 'monitor_detached' });
  });
});
