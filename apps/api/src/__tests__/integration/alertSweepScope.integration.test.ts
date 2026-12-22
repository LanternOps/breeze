/**
 * #13616 — the alert sweep's chunk read, against a real database.
 *
 * `selectDevicesWithAlertWork` decides which online devices get an
 * `evaluate-device` job. It must never leave out a device the per-device path
 * would act on: one with an applicable rule (`getApplicableRules`, every
 * targeting path and the config-policy monitor resolution) or an open monitor
 * episode. Every case below checks that property against the real resolver,
 * then the cases the read is meant to skip.
 */
import './setup';
import { getTestDb } from './setup';
import { describe, expect, it } from 'vitest';
import { db, withDbAccessContext, type DbAccessContext } from '../../db';
import {
  alerts,
  alertRules,
  alertTemplates,
  configPolicyAssignments,
  configPolicyFeatureLinks,
  configPolicyMonitors,
  configurationPolicies,
  deviceGroupMemberships,
  deviceGroups,
  hardwareAlertRetirementOutbox,
  monitorDefinitions,
  monitorDeviceState,
} from '../../db/schema';
import { and, eq, isNotNull } from 'drizzle-orm';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { evaluateDeviceAlerts, getApplicableRules } from '../../services/alertService';
import { trackAlertOutboxStaging } from '../../services/alertOutboxStaging';
import { selectDevicesWithAlertWork } from '../../services/alertSweepScope';
import { recordMonitorEvaluation } from '../../services/monitors/episodeService';

const SYSTEM_CTX: DbAccessContext = {
  scope: 'system',
  orgId: null,
  accessibleOrgIds: null,
  accessiblePartnerIds: null,
  userId: null,
};
const system = <T>(fn: () => Promise<T>) => withDbAccessContext(SYSTEM_CTX, fn);

type Tenant = { partnerId: string; orgId: string; siteId: string; otherSiteId: string };

async function tenant(): Promise<Tenant> {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const otherSite = await createSite({ orgId: org.id });
  return { partnerId: partner.id, orgId: org.id, siteId: site.id, otherSiteId: otherSite.id };
}

async function device(t: Tenant, siteId = t.siteId): Promise<string> {
  return (await createDevice({ orgId: t.orgId, siteId })).id;
}

async function template(owner: { orgId: string } | { partnerId: string }): Promise<string> {
  const [row] = await getTestDb().insert(alertTemplates).values({
    orgId: 'orgId' in owner ? owner.orgId : null,
    partnerId: 'partnerId' in owner ? owner.partnerId : null,
    name: `sweep-scope-template-${Math.random().toString(36).slice(2, 10)}`,
    conditions: { type: 'metric', metric: 'cpu', operator: '>', threshold: 95 },
    severity: 'high',
    titleTemplate: 'High CPU on {{hostname}}',
    messageTemplate: 'CPU exceeded threshold on {{hostname}}',
  }).returning({ id: alertTemplates.id });
  return row!.id;
}

async function rule(values: {
  owner: { orgId: string } | { partnerId: string };
  targetType: 'all' | 'org' | 'site' | 'group' | 'device' | 'monitor';
  targetId: string;
  isActive?: boolean;
  retiredAt?: Date | null;
  managedByMonitorId?: string;
}): Promise<string> {
  const templateId = await template(values.owner);
  const [row] = await getTestDb().insert(alertRules).values({
    orgId: 'orgId' in values.owner ? values.owner.orgId : null,
    partnerId: 'partnerId' in values.owner ? values.owner.partnerId : null,
    templateId,
    name: `sweep-scope-rule-${values.targetType}`,
    targetType: values.targetType,
    targetId: values.targetId,
    isActive: values.isActive ?? true,
    retiredAt: values.retiredAt ?? null,
    managedByMonitorId: values.managedByMonitorId ?? null,
  }).returning({ id: alertRules.id });
  return row!.id;
}

async function monitor(t: Tenant): Promise<string> {
  const [row] = await getTestDb().insert(monitorDefinitions).values({
    orgId: t.orgId,
    name: `sweep-scope-monitor-${Math.random().toString(36).slice(2, 10)}`,
    kind: 'cpu',
    condition: { operator: 'gt', value: 90 },
    severity: 'high',
  }).returning({ id: monitorDefinitions.id });
  return row!.id;
}

/** A monitor's compiled rule, as `buildCompiledRule` writes it. */
async function monitorRule(t: Tenant, monitorId: string): Promise<string> {
  return rule({ owner: { orgId: t.orgId }, targetType: 'monitor', targetId: monitorId, managedByMonitorId: monitorId });
}

/** A policy with a monitors link attaching `monitorId`, assigned at `level`. */
async function attachViaPolicy(
  t: Tenant,
  monitorId: string,
  assignment: { level: 'partner' | 'organization' | 'site' | 'device_group' | 'device'; targetId: string } | null,
): Promise<void> {
  const tdb = getTestDb();
  const [policy] = await tdb.insert(configurationPolicies).values({
    orgId: t.orgId, name: `sweep-scope-policy-${Math.random().toString(36).slice(2, 10)}`, status: 'active',
  }).returning({ id: configurationPolicies.id });
  const [link] = await tdb.insert(configPolicyFeatureLinks).values({
    configPolicyId: policy!.id, featureType: 'monitors',
  }).returning({ id: configPolicyFeatureLinks.id });
  await tdb.insert(configPolicyMonitors).values({ featureLinkId: link!.id, monitorId, enabled: true });
  if (assignment) {
    await tdb.insert(configPolicyAssignments).values({ configPolicyId: policy!.id, ...assignment, priority: 0 });
  }
}

async function group(t: Tenant, deviceId: string): Promise<string> {
  const tdb = getTestDb();
  const [row] = await tdb.insert(deviceGroups).values({ orgId: t.orgId, name: `sweep-scope-group-${Math.random().toString(36).slice(2, 8)}` })
    .returning({ id: deviceGroups.id });
  await tdb.insert(deviceGroupMemberships).values({ deviceId, groupId: row!.id, orgId: t.orgId });
  return row!.id;
}

async function openEpisode(t: Tenant, monitorId: string, deviceId: string): Promise<void> {
  await system(() => recordMonitorEvaluation({
    monitor: { id: monitorId, recurrenceThreshold: null, recurrenceWindowHours: null, pauseResponsesOnEscalation: false } as never,
    deviceId,
    orgId: t.orgId,
    observation: 'breach',
  }));
}

/** What the per-device path would act on: an applicable rule or an open episode. */
async function perDevicePathActsOn(deviceId: string): Promise<boolean> {
  return system(async () => {
    if ((await getApplicableRules(deviceId)).length > 0) return true;
    const open = await db.select({ monitorId: monitorDeviceState.monitorId }).from(monitorDeviceState)
      .where(and(eq(monitorDeviceState.deviceId, deviceId), isNotNull(monitorDeviceState.currentEpisodeId)));
    return open.length > 0;
  });
}

const selectWithWork = (ids: string[]) => system(() => selectDevicesWithAlertWork(ids));

/** The read returns `deviceId`, and the per-device path agrees it has work. */
async function expectEnqueued(deviceId: string): Promise<void> {
  expect(await perDevicePathActsOn(deviceId), 'fixture: the per-device path acts on this device').toBe(true);
  expect(await selectWithWork([deviceId])).toEqual(new Set([deviceId]));
}

/** The read leaves `deviceId` out, and the per-device path agrees it has nothing to do. */
async function expectSkipped(deviceId: string): Promise<void> {
  expect(await perDevicePathActsOn(deviceId), 'fixture: the per-device path does nothing here').toBe(false);
  expect(await selectWithWork([deviceId])).toEqual(new Set());
}

describe('selectDevicesWithAlertWork (#13616)', () => {
  describe('never leaves out a device the per-device path acts on', () => {
    it('a rule targeting the device', async () => {
      const t = await tenant();
      const d = await device(t);
      await rule({ owner: { orgId: t.orgId }, targetType: 'device', targetId: d });
      await expectEnqueued(d);
    });

    it('a rule targeting a group the device is in', async () => {
      const t = await tenant();
      const d = await device(t);
      const g = await group(t, d);
      await rule({ owner: { orgId: t.orgId }, targetType: 'group', targetId: g });
      await expectEnqueued(d);
    });

    it('a rule targeting the device\'s site', async () => {
      const t = await tenant();
      const d = await device(t);
      await rule({ owner: { orgId: t.orgId }, targetType: 'site', targetId: t.siteId });
      await expectEnqueued(d);
    });

    it('a rule targeting the device\'s org', async () => {
      const t = await tenant();
      const d = await device(t);
      await rule({ owner: { orgId: t.orgId }, targetType: 'org', targetId: t.orgId });
      await expectEnqueued(d);
    });

    it('a partner-wide rule of the org\'s partner', async () => {
      const t = await tenant();
      const d = await device(t);
      await rule({ owner: { partnerId: t.partnerId }, targetType: 'all', targetId: t.partnerId });
      await expectEnqueued(d);
    });

    it.each(['device', 'site', 'organization', 'device_group'] as const)(
      'a monitor attached by a policy assigned at the %s level',
      async (level) => {
        const t = await tenant();
        const d = await device(t);
        const m = await monitor(t);
        await monitorRule(t, m);
        const targetId = level === 'device' ? d
          : level === 'site' ? t.siteId
            : level === 'organization' ? t.orgId
              : await group(t, d);
        await attachViaPolicy(t, m, { level, targetId });
        await expectEnqueued(d);
      },
    );

    it('an open monitor episode with no rule left (#13081 detach)', async () => {
      const t = await tenant();
      const d = await device(t);
      const m = await monitor(t);
      await openEpisode(t, m, d);
      await expectEnqueued(d);
    });
  });

  describe('skips a device with nothing to evaluate', () => {
    it('no rule and no open episode', async () => {
      const t = await tenant();
      const d = await device(t);
      await expectSkipped(d);
    });

    it('only a monitor no policy attaches (a partner\'s built-in defaults until attached)', async () => {
      const t = await tenant();
      const d = await device(t);
      const m = await monitor(t);
      await monitorRule(t, m);
      await expectSkipped(d);
    });

    it('only inactive or retired rules', async () => {
      const t = await tenant();
      const d = await device(t);
      await rule({ owner: { orgId: t.orgId }, targetType: 'org', targetId: t.orgId, isActive: false });
      await rule({ owner: { orgId: t.orgId }, targetType: 'org', targetId: t.orgId, retiredAt: new Date() });
      await expectSkipped(d);
    });

    it('only rules owned by another org or another partner', async () => {
      const t = await tenant();
      const other = await tenant();
      const d = await device(t);
      await rule({ owner: { orgId: other.orgId }, targetType: 'all', targetId: other.orgId });
      await rule({ owner: { partnerId: other.partnerId }, targetType: 'all', targetId: other.partnerId });
      await expectSkipped(d);
    });

    it('a closed episode only', async () => {
      const t = await tenant();
      const d = await device(t);
      const m = await monitor(t);
      await openEpisode(t, m, d);
      await system(() => recordMonitorEvaluation({
        monitor: { id: m, recurrenceThreshold: null, recurrenceWindowHours: null, pauseResponsesOnEscalation: false } as never,
        deviceId: d,
        orgId: t.orgId,
        observation: 'ok',
      }));
      await expectSkipped(d);
    });
  });

  it('answers a mixed chunk in one call: a superset of the per-device verdicts, and no more coarse than the org', async () => {
    const busy = await tenant();
    const idle = await tenant();
    // Coarse by design: one site-targeted rule enqueues every device of the org,
    // including one on another site that the rule does not reach.
    const onSite = await device(busy);
    const offSite = await device(busy, busy.otherSiteId);
    await rule({ owner: { orgId: busy.orgId }, targetType: 'site', targetId: busy.siteId });
    const idleA = await device(idle);
    const idleB = await device(idle);
    const withEpisode = await device(idle);
    await openEpisode(idle, await monitor(idle), withEpisode);

    const ids = [onSite, offSite, idleA, idleB, withEpisode];
    const selected = await selectWithWork(ids);

    for (const id of ids) {
      if (await perDevicePathActsOn(id)) expect(selected.has(id), `device ${id} has work`).toBe(true);
    }
    expect(selected).toEqual(new Set([onSite, offSite, withEpisode]));
    expect(await perDevicePathActsOn(offSite)).toBe(false);
  });

  it('returns nothing for an empty chunk without querying', async () => {
    expect(await selectWithWork([])).toEqual(new Set());
  });
});

// The evaluate-device job drains the outbox only when its evaluation noted
// staging. The note travels in an AsyncLocalStorage store, so it must survive
// the evaluator's real contexts: the prelude, the isolated detach transaction
// and its savepoints. Unit tests only call the writers directly.
describe('evaluate-device staging, through the real evaluator (#13616)', () => {
  it('a detach that retires a subject alert reports staging; an evaluation with nothing to do does not', async () => {
    const t = await tenant();
    const busy = await device(t);
    const idle = await device(t);
    const m = await monitor(t);
    await openEpisode(t, m, busy);
    const [alert] = await getTestDb().insert(alerts).values({
      orgId: t.orgId, deviceId: busy, monitorId: m, subjectKey: 'disk:C', status: 'active',
      severity: 'high', title: 'Disk failed', message: 'Disk failed', context: {},
    }).returning({ id: alerts.id });

    const detached = await trackAlertOutboxStaging(() => evaluateDeviceAlerts(busy));

    expect(detached.staged).toBe(true);
    const staged = await system(() => db.select({ envelope: hardwareAlertRetirementOutbox.envelope })
      .from(hardwareAlertRetirementOutbox).where(eq(hardwareAlertRetirementOutbox.orgId, t.orgId)));
    expect(staged.map((r) => (r.envelope as { payload: { alertId: string } }).payload.alertId)).toEqual([alert!.id]);

    expect(await trackAlertOutboxStaging(() => evaluateDeviceAlerts(idle))).toEqual({ result: [], staged: false });
  });
});
