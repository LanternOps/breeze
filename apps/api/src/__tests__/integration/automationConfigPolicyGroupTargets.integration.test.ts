/**
 * A configuration policy's automations reach a device through a device group
 * assignment only when that group is accepted as an execution target, on the
 * event path and the schedule path alike. Against real Postgres (breeze_app,
 * forced RLS).
 *
 * The device's winning automation assignment is chosen from the groups the
 * shared execution-target judge accepts for it. A group it refuses (a dynamic
 * group whose rules key on a field the device reports about itself) does not
 * win: the next assignment up the hierarchy does, as it does for a scheduled
 * run of the group assignment. The refusal is audited under the schedule
 * path's action, once per window.
 *
 * Driven through the worker's own entry points: the event fan-out
 * (`handleAutomationEvent`) and the config-policy schedule trigger. Boundaries
 * mocked: BullMQ (the queue records adds), Redis availability, the event bus
 * publish. All tenants are synthetic.
 */
import './setup';
import { processAtScanTime } from './scheduleClock';

import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { queueAdds } = vi.hoisted(() => ({
  queueAdds: [] as Array<{ name: string; data: Record<string, unknown> }>,
}));
vi.mock('bullmq', async (importOriginal) => ({
  ...(await importOriginal<typeof import('bullmq')>()),
  Queue: class {
    getJob = async () => undefined;
    add = async (name: string, data: Record<string, unknown>, opts?: { jobId?: string }) => {
      queueAdds.push({ name, data });
      return { id: opts?.jobId ?? randomUUID() };
    };
    close = async () => undefined;
  },
}));
vi.mock('../../services/redis', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/redis')>()),
  isRedisAvailable: () => true,
  getBullMQConnection: () => ({}),
}));
vi.mock('../../services/eventBus', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/eventBus')>()),
  publishEvent: vi.fn(async () => randomUUID()),
}));

import { runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import {
  automationRuns,
  configPolicyAssignments,
  configPolicyAutomations,
  configPolicyFeatureLinks,
  configurationPolicies,
} from '../../db/schema';
import { __testOnly, handleAutomationEvent } from '../../jobs/automationWorker';
import type { BreezeEvent } from '../../services/eventBus';
import { __setReviewedGroupsExecuteForTest } from '../../services/executionGroupMembers';
import { resetRefusedExecutionGroupAuditThrottle } from '../../services/executionTargetGating';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const REFUSED_AUDIT_ACTION = 'automation_schedule.execution_target_refused_agent_reported_fields';
// The current minute: the schedule step runs with the clock pinned to its scan
// time, and the refusal audit window is measured on the same clock as the
// event step that follows it.
const SCAN_DATE = new Date(Math.floor(Date.now() / 60_000) * 60_000);
const SLOT_KEY = SCAN_DATE.toISOString().slice(0, 16).replace(/[-T:]/g, '');

interface Fixture {
  partnerId: string;
  orgId: string;
  siteId: string;
  /** Member of `gHost` only. */
  dHost: string;
  /** Member of `gStatic` only. */
  dClean: string;
  /** Dynamic group keyed on hostname: refused as an execution target. */
  gHost: string;
  /** Static group, member added by hand: accepted. */
  gStatic: string;
  /** Policy assigned to `gHost`. */
  pHost: string;
  /** Policy assigned to `gStatic`. */
  pStatic: string;
  /** Policy assigned to the organization. */
  pOrg: string;
  hostEvent: string;
  staticEvent: string;
  orgEvent: string;
  orgSchedule: string;
}

async function seedGroup(orgId: string, siteId: string | null, opts: {
  type: 'static' | 'dynamic';
  filter?: unknown;
  fieldsUsed?: string[];
  members: Array<{ deviceId: string; addedBy: 'manual' | 'dynamic_rule'; pinned?: boolean }>;
}): Promise<string> {
  const filter = opts.filter === undefined ? null : JSON.stringify(opts.filter);
  const [row] = await getTestDb().execute<{ id: string }>(sql`
    INSERT INTO device_groups (org_id, site_id, name, type, filter_conditions, filter_fields_used)
    VALUES (${orgId}, ${siteId}, ${`cp-target-${randomUUID().slice(0, 8)}`}, ${opts.type}, ${filter}::jsonb,
      ${`{${(opts.fieldsUsed ?? []).join(',')}}`}::text[])
    RETURNING id
  `);
  for (const member of opts.members) {
    await getTestDb().execute(sql`
      INSERT INTO device_group_memberships (device_id, group_id, org_id, added_by, is_pinned)
      VALUES (${member.deviceId}, ${row!.id}, ${orgId}, ${member.addedBy}, ${member.pinned ?? false})
    `);
  }
  return row!.id;
}

type Owner = string | { partnerId: string };
const online = { triggerType: 'event' as const, eventType: 'device.online' };

/** An active policy (org-owned, or partner-wide) with one automation link holding `rows`, assigned at `level`. */
async function seedPolicy(
  owner: Owner,
  level: 'partner' | 'organization' | 'site' | 'device_group',
  targetId: string,
  rows: Array<{ name: string; trigger: { triggerType: 'event'; eventType: string } | { triggerType: 'schedule' } }>,
): Promise<{ policyId: string; automationIds: string[] }> {
  const testDb = getTestDb();
  const [policy] = await testDb.insert(configurationPolicies).values({
    ...(typeof owner === 'string' ? { orgId: owner } : { orgId: null, partnerId: owner.partnerId }),
    name: `cp-target-${randomUUID().slice(0, 8)}`,
    status: 'active',
  }).returning({ id: configurationPolicies.id });
  const [link] = await testDb.insert(configPolicyFeatureLinks).values({
    configPolicyId: policy!.id,
    featureType: 'automation',
  }).returning({ id: configPolicyFeatureLinks.id });
  const automationIds: string[] = [];
  for (const [sortOrder, row] of rows.entries()) {
    const [automation] = await testDb.insert(configPolicyAutomations).values({
      featureLinkId: link!.id,
      name: row.name,
      enabled: true,
      ...(row.trigger.triggerType === 'event'
        ? { triggerType: 'event' as const, eventType: row.trigger.eventType }
        : { triggerType: 'schedule' as const, cronExpression: '* * * * *', timezone: 'UTC' }),
      actions: [],
      sortOrder,
    }).returning({ id: configPolicyAutomations.id });
    automationIds.push(automation!.id);
  }
  await testDb.insert(configPolicyAssignments).values({ configPolicyId: policy!.id, level, targetId, priority: 0 });
  return { policyId: policy!.id, automationIds };
}

async function seed(): Promise<Fixture> {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const dHost = (await createDevice({ orgId: org.id, siteId: site!.id, hostname: 'pos-01' })).id;
  const dClean = (await createDevice({ orgId: org.id, siteId: site!.id, hostname: 'office-02' })).id;
  const gHost = await seedGroup(org.id, site!.id, {
    type: 'dynamic',
    filter: { operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: 'pos' }] },
    fieldsUsed: ['hostname'],
    members: [{ deviceId: dHost, addedBy: 'dynamic_rule' }],
  });
  const gStatic = await seedGroup(org.id, site!.id, { type: 'static', members: [{ deviceId: dClean, addedBy: 'manual' }] });
  const host = await seedPolicy(org.id, 'device_group', gHost, [{ name: 'group event', trigger: online }]);
  const stat = await seedPolicy(org.id, 'device_group', gStatic, [{ name: 'static event', trigger: online }]);
  const orgPolicy = await seedPolicy(org.id, 'organization', org.id, [
    { name: 'org event', trigger: online },
    { name: 'org schedule', trigger: { triggerType: 'schedule' } },
  ]);
  return {
    partnerId: partner.id, orgId: org.id, siteId: site!.id, dHost, dClean, gHost, gStatic,
    pHost: host.policyId, pStatic: stat.policyId, pOrg: orgPolicy.policyId,
    hostEvent: host.automationIds[0]!, staticEvent: stat.automationIds[0]!,
    orgEvent: orgPolicy.automationIds[0]!, orgSchedule: orgPolicy.automationIds[1]!,
  };
}

/** The config-policy runs the event fan-out queues for one `device.online` event. */
async function deliverOnline(orgId: string, deviceId: string) {
  queueAdds.length = 0;
  const event = {
    id: randomUUID(), type: 'device.online', orgId, source: 'test', priority: 'normal',
    payload: { deviceId }, metadata: { timestamp: new Date().toISOString() },
  } as unknown as BreezeEvent;
  await runOutsideDbContext(() => handleAutomationEvent(event));
  return queueAdds
    .filter((add) => add.name === 'execute-config-policy-run')
    .map((add) => ({ automationId: add.data.configPolicyAutomationId, policyId: add.data.configPolicyId }));
}

async function runScheduledSlot(
  automationId: string,
  policyId: string,
  assignmentTarget: { level: 'partner' | 'organization' | 'site' | 'device_group'; targetId: string },
) {
  queueAdds.length = 0;
  const data = {
    type: 'trigger-config-policy-schedule' as const,
    configPolicyAutomationId: automationId,
    configPolicyAutomationName: 'scheduled',
    assignmentTargets: [assignmentTarget],
    policyId,
    policyName: 'scheduled',
    configPolicyId: policyId,
    slotKey: SLOT_KEY,
    scanAt: SCAN_DATE.toISOString(),
  } as never;
  const result = await runOutsideDbContext(() => withSystemDbAccessContext(() =>
    processAtScanTime(__testOnly.processTriggerConfigPolicySchedule, data)));
  return result as { devicesQueued?: number; skipped?: string };
}

async function refusalAuditCount(groupId: string): Promise<number> {
  const rows = await getTestDb().execute<{ n: number }>(sql`
    SELECT count(*)::int AS n FROM audit_logs WHERE action = ${REFUSED_AUDIT_ACTION} AND resource_id = ${groupId}::uuid
  `);
  return rows[0]!.n;
}

async function refusalAuditOwners(groupId: string): Promise<Array<{ orgId: string | null; partnerId: string | null }>> {
  const rows = await getTestDb().execute<{ org_id: string | null; partner_id: string | null }>(sql`
    SELECT org_id, partner_id FROM audit_logs WHERE action = ${REFUSED_AUDIT_ACTION} AND resource_id = ${groupId}::uuid
  `);
  return rows.map((row) => ({ orgId: row.org_id, partnerId: row.partner_id }));
}

/** Audit writes are fire-and-forget: wait for `n` rows, then make sure no more arrive. */
async function expectAuditCountSettles(groupId: string, n: number) {
  await vi.waitFor(async () => expect(await refusalAuditCount(groupId)).toBeGreaterThanOrEqual(n), { timeout: 5_000, interval: 50 });
  await new Promise((resolve) => setTimeout(resolve, 400));
  expect(await refusalAuditCount(groupId)).toBe(n);
}

let f: Fixture;
beforeEach(async () => {
  queueAdds.length = 0;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  resetRefusedExecutionGroupAuditThrottle();
  f = await seed();
});

describe('config-policy automations choose a device group only when it is accepted as an execution target', () => {
  // A hostname group is refused only while reviewed groups do not run; these
  // tests turn them off (the test switch) to cover the refusal path, which a
  // group refused for another reason (a cycle, an unexplained static member)
  // takes with the default. reviewedGroupExecution.integration.test.ts covers
  // a hostname group with reviewed groups running.
  beforeEach(() => __setReviewedGroupsExecuteForTest(false));
  afterEach(() => __setReviewedGroupsExecuteForTest(null));

  it('an event from a device in a refused group runs the broader assignment instead', async () => {
    const queued = await deliverOnline(f.orgId, f.dHost);

    expect(queued).toEqual([{ automationId: f.orgEvent, policyId: f.pOrg }]);
  });

  it('an event from a device in an accepted group runs that group\'s automation', async () => {
    const queued = await deliverOnline(f.orgId, f.dClean);

    expect(queued).toEqual([{ automationId: f.staticEvent, policyId: f.pStatic }]);
  });

  it('the broader scheduled automation includes a device whose closer group is refused, and not one whose closer group is accepted', async () => {
    const result = await runScheduledSlot(f.orgSchedule, f.pOrg, { level: 'organization', targetId: f.orgId });

    expect(result).toEqual({ devicesQueued: 1 });
    const runIds = queueAdds.filter((add) => add.name === 'execute-config-policy-run').map((add) => String(add.data.runId));
    expect(runIds).toHaveLength(1);
    const [run] = await getTestDb()
      .select({ targetDeviceIds: automationRuns.targetDeviceIds })
      .from(automationRuns)
      .where(eq(automationRuns.id, runIds[0]!));
    expect(run?.targetDeviceIds).toEqual([f.dHost]);
  });

  it('the refused group is audited under the schedule path\'s action, once per window', async () => {
    await deliverOnline(f.orgId, f.dHost);
    await expectAuditCountSettles(f.gHost, 1);

    await deliverOnline(f.orgId, f.dHost);
    await expectAuditCountSettles(f.gHost, 1);
    expect(await refusalAuditCount(f.gStatic)).toBe(0);
  });

  it('a group whose rules reference a refused group is refused too, and the broader assignment runs', async () => {
    const gRef = await seedGroup(f.orgId, f.siteId, {
      type: 'dynamic',
      filter: { operator: 'AND', conditions: [{ field: 'groupId', operator: 'in', value: [f.gHost] }] },
      fieldsUsed: ['groupId'],
      members: [{ deviceId: f.dHost, addedBy: 'dynamic_rule' }],
    });
    await seedPolicy(f.orgId, 'device_group', gRef, [{ name: 'referencing event', trigger: online }]);

    expect(await deliverOnline(f.orgId, f.dHost)).toEqual([{ automationId: f.orgEvent, policyId: f.pOrg }]);
    await expectAuditCountSettles(gRef, 1);
  });

  it('a static group holding a member its definition does not explain is refused for every member, as its scheduled run refuses it', async () => {
    const dHand = (await createDevice({ orgId: f.orgId, siteId: f.siteId, hostname: 'office-03' })).id;
    const gMixed = await seedGroup(f.orgId, f.siteId, {
      type: 'static',
      members: [{ deviceId: dHand, addedBy: 'manual' }, { deviceId: f.dClean, addedBy: 'dynamic_rule' }],
    });
    const mixed = await seedPolicy(f.orgId, 'device_group', gMixed, [
      { name: 'mixed event', trigger: online },
      { name: 'mixed schedule', trigger: { triggerType: 'schedule' } },
    ]);

    expect(await runScheduledSlot(mixed.automationIds[1]!, mixed.policyId, { level: 'device_group', targetId: gMixed }))
      .toEqual({ skipped: 'no_target_devices' });
    expect(await deliverOnline(f.orgId, dHand)).toEqual([{ automationId: f.orgEvent, policyId: f.pOrg }]);
  });

  it('a device whose only candidate is a refused group runs nothing', async () => {
    await getTestDb().delete(configPolicyAssignments).where(eq(configPolicyAssignments.configPolicyId, f.pOrg));

    expect(await deliverOnline(f.orgId, f.dHost)).toEqual([]);
  });

  it('a partner-wide policy on a refused group is audited against its partner, once across the schedule and event paths', async () => {
    const partnerWide = await seedPolicy({ partnerId: f.partnerId }, 'device_group', f.gHost, [
      { name: 'partner event', trigger: online },
      { name: 'partner schedule', trigger: { triggerType: 'schedule' } },
    ]);

    expect(await runScheduledSlot(partnerWide.automationIds[1]!, partnerWide.policyId, { level: 'device_group', targetId: f.gHost }))
      .toEqual({ skipped: 'no_target_devices' });
    expect(await deliverOnline(f.orgId, f.dHost)).toEqual([{ automationId: f.orgEvent, policyId: f.pOrg }]);

    // One row for the org policy's assignment, one for the partner-wide policy's.
    await expectAuditCountSettles(f.gHost, 2);
    const owners = await refusalAuditOwners(f.gHost);
    expect(owners.filter((owner) => owner.orgId === null)).toEqual([{ orgId: null, partnerId: f.partnerId }]);
    expect(owners.filter((owner) => owner.orgId === f.orgId)).toHaveLength(1);
  });
});

/**
 * Event and schedule choose the same automation for every device (#13824 A2b).
 * Both paths decide a device's winning assignment through the shared member
 * reader (`executionGroupsForDevice`): the event fan-out per device, the
 * schedule slot through its per-device winner check. Reviewed groups run (the
 * default since #13824 A3a) and no device here is admitted, so a hostname
 * group's members, pinned ones included, fall to the broader assignment on both.
 */
describe('config-policy event and schedule parity over every assignment level', () => {
  async function seedParity() {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const s1 = (await createSite({ orgId: org.id }))!.id;
    const s2 = (await createSite({ orgId: org.id }))!.id;
    const device = async (siteId: string, hostname: string) => (await createDevice({ orgId: org.id, siteId, hostname })).id;
    const d = {
      posS1: await device(s1, 'pos-11'),
      officeS1: await device(s1, 'office-12'),
      posS2: await device(s2, 'pos-21'),
      officeS2: await device(s2, 'office-22'),
      pinnedS1: await device(s1, 'kiosk-13'),
    };
    // A server-controlled field (site): accepted.
    const gServer = await seedGroup(org.id, null, {
      type: 'dynamic', filter: { operator: 'AND', conditions: [{ field: 'siteId', operator: 'equals', value: s2 }] }, fieldsUsed: ['siteId'],
      members: [{ deviceId: d.posS2, addedBy: 'dynamic_rule' }, { deviceId: d.officeS2, addedBy: 'dynamic_rule' }],
    });
    // A device-reported field, with a pinned member: refused for every member.
    const gHostPinned = await seedGroup(org.id, null, {
      type: 'dynamic', filter: { operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: 'pos' }] }, fieldsUsed: ['hostname'],
      members: [
        { deviceId: d.posS1, addedBy: 'dynamic_rule' },
        { deviceId: d.posS2, addedBy: 'dynamic_rule' },
        { deviceId: d.pinnedS1, addedBy: 'manual', pinned: true },
      ],
    });
    // A device-reported field, no pins.
    const gHost = await seedGroup(org.id, null, {
      type: 'dynamic', filter: { operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: 'office' }] }, fieldsUsed: ['hostname'],
      members: [{ deviceId: d.officeS1, addedBy: 'dynamic_rule' }, { deviceId: d.officeS2, addedBy: 'dynamic_rule' }],
    });
    const both = [
      { name: 'event', trigger: online },
      { name: 'schedule', trigger: { triggerType: 'schedule' as const } },
    ];
    const assignments: Array<{ level: 'partner' | 'organization' | 'site' | 'device_group'; targetId: string; owner: Owner }> = [
      { level: 'partner', targetId: partner.id, owner: { partnerId: partner.id } },
      { level: 'organization', targetId: org.id, owner: org.id },
      { level: 'site', targetId: s1, owner: org.id },
      { level: 'device_group', targetId: gServer, owner: org.id },
      { level: 'device_group', targetId: gHostPinned, owner: org.id },
      { level: 'device_group', targetId: gHost, owner: { partnerId: partner.id } },
    ];
    const policies = [];
    for (const a of assignments) {
      const seeded = await seedPolicy(a.owner, a.level, a.targetId, both);
      policies.push({ ...a, policyId: seeded.policyId, eventId: seeded.automationIds[0]!, scheduleId: seeded.automationIds[1]! });
    }
    return { orgId: org.id, s1, devices: d, gServer, policies };
  }

  it('for every device, the automation an event would run equals the one the schedule slot would run', async () => {
    const p = await seedParity();
    const eventWinner = new Map<string, string | null>();
    for (const deviceId of Object.values(p.devices)) {
      const queued = await deliverOnline(p.orgId, deviceId);
      expect(queued.length).toBeLessThanOrEqual(1);
      eventWinner.set(deviceId, (queued[0]?.policyId as string | undefined) ?? null);
    }
    const scheduleWinner = new Map<string, string | null>(Object.values(p.devices).map((id) => [id, null]));
    for (const policy of p.policies) {
      const result = await runScheduledSlot(policy.scheduleId, policy.policyId, { level: policy.level, targetId: policy.targetId });
      if (!result.devicesQueued) continue;
      const runIds = queueAdds.filter((add) => add.name === 'execute-config-policy-run').map((add) => String(add.data.runId));
      const runs = await getTestDb().select({ targetDeviceIds: automationRuns.targetDeviceIds }).from(automationRuns)
        .where(sql`${automationRuns.id} = ANY(${`{${runIds.join(',')}}`}::uuid[])`);
      for (const deviceId of runs.flatMap((run) => (run.targetDeviceIds ?? []) as string[])) {
        expect(scheduleWinner.get(deviceId), `device ${deviceId} queued by two slots`).toBeNull();
        scheduleWinner.set(deviceId, policy.policyId);
      }
    }

    expect(Object.fromEntries(scheduleWinner)).toEqual(Object.fromEntries(eventWinner));
    // Not vacuous: an accepted group, a site and the organization each win somewhere.
    const policyOf = (level: string, targetId: string) => p.policies.find((x) => x.level === level && x.targetId === targetId)!.policyId;
    expect(eventWinner.get(p.devices.posS2)).toBe(policyOf('device_group', p.gServer));
    expect(eventWinner.get(p.devices.pinnedS1)).toBe(policyOf('site', p.s1));
    expect(eventWinner.get(p.devices.officeS1)).toBe(policyOf('site', p.s1));
    expect(eventWinner.get(p.devices.posS1)).toBe(policyOf('site', p.s1));
  }, 60_000);
});
