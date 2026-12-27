/**
 * An event-triggered automation applies its own device target, against real
 * Postgres (breeze_app, forced RLS).
 *
 * When the event names a device, a run is created for that device only when
 * the device is in the target a scheduled run of the same automation would
 * resolve now. A device outside the target, or a target that cannot be
 * resolved (a refused or missing group), creates no run row, takes no
 * occurrence claim and queues nothing. An automation with no target, or an
 * "all devices" target, runs on the event's device as before.
 *
 * Driven through the product's own entry points: the event fan-out
 * (`handleAutomationEvent`) and the worker's trigger-event admission.
 * Boundaries mocked: BullMQ (the queue records adds), the event bus publish.
 * All tenants are synthetic.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { __setReviewedGroupsExecuteForTest } from '../../services/executionGroupMembers';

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
// The target check can be made to fail with a real statement error in the
// admission transaction, `transient` times (SQLSTATE 40P01) or with an error
// that is not transient.
const { targetCheckFailures } = vi.hoisted(() => ({
  targetCheckFailures: { transient: 0, permanent: false, calls: 0 },
}));
vi.mock('../../services/automationRuntime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/automationRuntime')>();
  const { db: database } = await import('../../db');
  const { sql: raw } = await import('drizzle-orm');
  return {
    ...actual,
    automationTargetIncludesDevice: async (...args: Parameters<typeof actual.automationTargetIncludesDevice>) => {
      targetCheckFailures.calls += 1;
      if (targetCheckFailures.permanent) {
        await database.execute(raw.raw(`DO $$ BEGIN RAISE EXCEPTION 'synthetic fault' USING ERRCODE = '42703'; END $$`));
      }
      if (targetCheckFailures.transient > 0) {
        targetCheckFailures.transient -= 1;
        await database.execute(raw.raw(`DO $$ BEGIN RAISE EXCEPTION 'synthetic lock conflict' USING ERRCODE = '40P01'; END $$`));
      }
      return actual.automationTargetIncludesDevice(...args);
    },
  };
});
vi.mock('../../services/eventBus', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/eventBus')>()),
  publishEvent: vi.fn(async () => randomUUID()),
}));

import { db, runOutsideDbContext, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import { auditLogs, automationOccurrenceClaims, automationRuns, automations } from '../../db/schema';
import { __testOnly, handleAutomationEvent } from '../../jobs/automationWorker';
import * as runtime from '../../services/automationRuntime';
import type { BreezeEvent } from '../../services/eventBus';
import { createDevice, createOrganization, createPartner, createSite, createUser } from './db-utils';
import { seedEnabledFlow } from './helpers/flowSeed';
import { resetRefusedExecutionGroupAuditThrottle } from '../../services/executionTargetGating';
import { getTestDb } from './setup';

const system = <T>(fn: () => Promise<T>) => runOutsideDbContext(() => withSystemDbAccessContext(fn));

const REFUSED_GROUP_AUDIT_ACTION = 'device_group.execution_target_refused_agent_reported_fields';
const REFUSED_FILTER_AUDIT_ACTION = 'deployment_target.filter_refused_agent_reported_fields';
const OUTSIDE = 'event_device_outside_automation_target';
const UNRESOLVABLE = 'event_automation_target_unresolvable';

type Member = { deviceId: string; addedBy?: 'manual' | 'dynamic_rule' };

interface Fixture {
  partnerId: string;
  orgA: string;
  orgB: string;
  orgOther: string;
  siteA: string;
  /** windows, static group member */
  a1: string;
  /** windows, in no clean group */
  a2: string;
  /** macos, in no group */
  a3: string;
  /** windows, sibling org under the same partner */
  b1: string;
  /** windows, another partner's org */
  o1: string;
  /** static group {a1}, members added by hand */
  gStatic: string;
  /** dynamic group keyed on hostname (refused as an execution target), members {a2} */
  gRefused: string;
  /** static group {a1 by hand, a2 not by hand}: refused for a member other than a1 */
  gMixed: string;
}

async function seedGroup(orgId: string, siteId: string, opts: {
  type: 'static' | 'dynamic';
  filter?: unknown;
  fieldsUsed?: string[];
  members: Member[];
}): Promise<string> {
  const fields = `{${(opts.fieldsUsed ?? []).join(',')}}`;
  const filter = opts.filter === undefined ? null : JSON.stringify(opts.filter);
  const [row] = await getTestDb().execute<{ id: string }>(sql`
    INSERT INTO device_groups (org_id, site_id, name, type, filter_conditions, filter_fields_used)
    VALUES (${orgId}, ${siteId}, ${`target-${randomUUID().slice(0, 8)}`}, ${opts.type}, ${filter}::jsonb, ${fields}::text[])
    RETURNING id
  `);
  for (const member of opts.members) {
    await getTestDb().execute(sql`
      INSERT INTO device_group_memberships (device_id, group_id, org_id, added_by)
      VALUES (${member.deviceId}, ${row!.id}, ${orgId}, ${member.addedBy ?? 'manual'})
    `);
  }
  return row!.id;
}

/** A partner group as its write path leaves it: dynamic rules, members stored per organization. */
async function seedPartnerGroup(partnerId: string, filter: unknown, fieldsUsed: string[], members: Array<{ deviceId: string; orgId: string }>): Promise<string> {
  const [row] = await getTestDb().execute<{ id: string }>(sql`
    INSERT INTO device_groups (org_id, partner_id, name, type, filter_conditions, filter_fields_used, filter_revision, evaluated_revision)
    VALUES (NULL, ${partnerId}, ${`partner-target-${randomUUID().slice(0, 8)}`}, 'dynamic', ${JSON.stringify(filter)}::jsonb,
      ${`{${fieldsUsed.join(',')}}`}::text[], 1, 1)
    RETURNING id
  `);
  for (const member of members) {
    await getTestDb().execute(sql`
      INSERT INTO device_group_memberships (device_id, group_id, org_id, added_by)
      VALUES (${member.deviceId}, ${row!.id}, ${member.orgId}, 'dynamic_rule')
    `);
  }
  return row!.id;
}

/** The partner's groups: one accepted as a target (members a1, b1), one the gate refuses (same members), and another partner's. */
async function seedPartnerGroups(fx: Fixture) {
  const members = [{ deviceId: fx.a1, orgId: fx.orgA }, { deviceId: fx.b1, orgId: fx.orgB }];
  const [other] = await getTestDb().execute<{ partner_id: string }>(sql`SELECT partner_id FROM organizations WHERE id = ${fx.orgOther}`);
  return {
    gPartner: await seedPartnerGroup(fx.partnerId, { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] }, ['osType'], members),
    gPartnerRefused: await seedPartnerGroup(fx.partnerId, { operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: 'host' }] }, ['hostname'], members),
    gOtherPartner: await seedPartnerGroup(other!.partner_id, { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] }, ['osType'], [
      { deviceId: fx.o1, orgId: fx.orgOther },
    ]),
  };
}

async function setOs(deviceId: string, osType: 'windows' | 'macos' | 'linux') {
  await getTestDb().execute(sql`UPDATE devices SET os_type = ${osType} WHERE id = ${deviceId}`);
}

async function seed(): Promise<Fixture> {
  const partner = await createPartner();
  const otherPartner = await createPartner();
  const orgA = await createOrganization({ partnerId: partner.id });
  const orgB = await createOrganization({ partnerId: partner.id });
  const orgOther = await createOrganization({ partnerId: otherPartner.id });
  const siteA = await createSite({ orgId: orgA.id });
  const siteB = await createSite({ orgId: orgB.id });
  const siteO = await createSite({ orgId: orgOther.id });
  const a1 = await createDevice({ orgId: orgA.id, siteId: siteA!.id });
  const a2 = await createDevice({ orgId: orgA.id, siteId: siteA!.id });
  const a3 = await createDevice({ orgId: orgA.id, siteId: siteA!.id });
  await setOs(a3.id, 'macos');
  const b1 = await createDevice({ orgId: orgB.id, siteId: siteB!.id });
  const o1 = await createDevice({ orgId: orgOther.id, siteId: siteO!.id });
  const gStatic = await seedGroup(orgA.id, siteA!.id, { type: 'static', members: [{ deviceId: a1.id }] });
  const gRefused = await seedGroup(orgA.id, siteA!.id, {
    type: 'dynamic',
    filter: { operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: 'host' }] },
    fieldsUsed: ['hostname'],
    members: [{ deviceId: a2.id, addedBy: 'dynamic_rule' }],
  });
  const gMixed = await seedGroup(orgA.id, siteA!.id, {
    type: 'static',
    members: [{ deviceId: a1.id }, { deviceId: a2.id, addedBy: 'dynamic_rule' }],
  });
  return {
    partnerId: partner.id, orgA: orgA.id, orgB: orgB.id, orgOther: orgOther.id, siteA: siteA!.id,
    a1: a1.id, a2: a2.id, a3: a3.id, b1: b1.id, o1: o1.id, gStatic, gRefused, gMixed,
  };
}

async function insertAutomation(values: {
  orgId: string | null;
  partnerId?: string | null;
  conditions: unknown;
  trigger?: Record<string, unknown>;
}) {
  const [row] = await getTestDb().insert(automations).values({
    orgId: values.orgId,
    partnerId: values.partnerId ?? null,
    name: `event-target-${randomUUID().slice(0, 8)}`,
    enabled: true,
    trigger: values.trigger ?? { type: 'event', eventType: 'device.online' },
    conditions: values.conditions,
    actions: [{ type: 'execute_command', command: 'synthetic-event-target' }],
    onFailure: 'stop',
  }).returning();
  return row!;
}

function triggerJob(automationId: string, deviceId: string, opts: { eventType?: string; eventId?: string; orgId?: string; extra?: Record<string, unknown> } = {}) {
  return {
    type: 'trigger-event' as const,
    automationId,
    eventType: opts.eventType ?? 'device.online',
    eventId: opts.eventId ?? randomUUID(),
    eventOrgId: opts.orgId,
    eventTimestamp: new Date().toISOString(),
    eventPayload: { deviceId, ...(opts.extra ?? {}) },
  };
}

function admit(job: ReturnType<typeof triggerJob>) {
  return runOutsideDbContext(() => __testOnly.processTriggerEvent(job));
}

/** Publish-side delivery: the fan-out, then the worker admission of this automation's job. */
async function deliver(automationId: string, event: { type: string; orgId: string; payload: Record<string, unknown> }) {
  queueAdds.length = 0;
  const breezeEvent = {
    id: randomUUID(), type: event.type, orgId: event.orgId, source: 'test', priority: 'normal',
    payload: event.payload, metadata: { timestamp: new Date().toISOString() },
  } as unknown as BreezeEvent;
  await runOutsideDbContext(() => handleAutomationEvent(breezeEvent));
  const job = queueAdds.find((add) => add.name === 'trigger-event' && add.data.automationId === automationId);
  if (!job) return { fannedOut: false as const };
  queueAdds.length = 0;
  const result = await runOutsideDbContext(() => __testOnly.processTriggerEvent(job.data as never));
  return { fannedOut: true as const, result };
}

async function runsOf(automationId: string) {
  return getTestDb().select().from(automationRuns).where(eq(automationRuns.automationId, automationId));
}

function executeJobs() {
  return queueAdds.filter((add) => add.name === 'execute-run');
}

async function refusalAuditCount(groupId: string): Promise<number> {
  const rows = await getTestDb().execute<{ n: number }>(sql`
    SELECT count(*)::int AS n FROM audit_logs WHERE action = ${REFUSED_GROUP_AUDIT_ACTION} AND resource_id = ${groupId}::uuid
  `);
  return rows[0]!.n;
}

async function filterRefusalAuditCount(orgId: string): Promise<number> {
  const rows = await getTestDb().execute<{ n: number }>(sql`
    SELECT count(*)::int AS n FROM audit_logs WHERE action = ${REFUSED_FILTER_AUDIT_ACTION} AND org_id = ${orgId}::uuid
  `);
  return rows[0]!.n;
}

/** Audit writes are fire-and-forget: wait for `n`, then make sure no more arrive. */
async function expectAuditCountSettles(groupId: string, n: number) {
  await vi.waitFor(async () => expect(await refusalAuditCount(groupId)).toBeGreaterThanOrEqual(n), { timeout: 5_000, interval: 50 });
  await new Promise((resolve) => setTimeout(resolve, 400));
  expect(await refusalAuditCount(groupId)).toBe(n);
}

let f: Fixture;
let prevFlag: string | undefined;
beforeAll(() => {
  prevFlag = process.env.FLOWS_ENABLED;
  process.env.FLOWS_ENABLED = 'true';
});
afterAll(() => {
  if (prevFlag === undefined) delete process.env.FLOWS_ENABLED;
  else process.env.FLOWS_ENABLED = prevFlag;
});
beforeEach(async () => {
  queueAdds.length = 0;
  Object.assign(targetCheckFailures, { transient: 0, permanent: false, calls: 0 });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.mocked(console.warn).mockClear();
  // Refusal audit rows are recorded once per window in process memory; each test starts with none recorded.
  resetRefusedExecutionGroupAuditThrottle();
  f = await seed();
});

describe('event-triggered automation — the event device must be in the target', () => {
  const targets: Array<[string, (fx: Fixture) => unknown, (fx: Fixture) => { inside: string; outside: string }]> = [
    ['a device-group target', (fx) => ({ type: 'groups', groupIds: [fx.gStatic] }), (fx) => ({ inside: fx.a1, outside: fx.a2 })],
    ['a device-list target', (fx) => ({ type: 'devices', deviceIds: [fx.a1] }), (fx) => ({ inside: fx.a1, outside: fx.a2 })],
    ['a simple-conditions target', () => [{ type: 'os', operator: 'is', value: 'macos' }], (fx) => ({ inside: fx.a3, outside: fx.a1 })],
    ['an advanced-filter target', () => ({
      type: 'filter',
      filter: { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] },
    }), (fx) => ({ inside: fx.a1, outside: fx.a3 })],
  ];

  for (const [label, conditions, pick] of targets) {
    it(`${label}: runs when the event's device is in the target`, async () => {
      const automation = await insertAutomation({ orgId: f.orgA, conditions: conditions(f) });
      const { inside } = pick(f);

      const delivered = await deliver(automation.id, { type: 'device.online', orgId: f.orgA, payload: { deviceId: inside } });

      expect(delivered).toMatchObject({ fannedOut: true, result: { runId: expect.any(String) } });
      const runs = await runsOf(automation.id);
      expect(runs).toHaveLength(1);
      expect(runs[0]!.devicesTargeted).toBe(1);
      expect(executeJobs()).toEqual([expect.objectContaining({ data: expect.objectContaining({ targetDeviceIds: [inside] }) })]);
    });

    it(`${label}: skipped when the event's device is not in the target, with no run row and nothing queued`, async () => {
      const automation = await insertAutomation({ orgId: f.orgA, conditions: conditions(f) });
      const { outside } = pick(f);

      const delivered = await deliver(automation.id, { type: 'device.online', orgId: f.orgA, payload: { deviceId: outside } });

      expect(delivered).toEqual({ fannedOut: true, result: { skipped: OUTSIDE } });
      expect(await runsOf(automation.id)).toHaveLength(0);
      expect(executeJobs()).toEqual([]);
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(OUTSIDE));
    });
  }

  it('an alert event applies the target the same way', async () => {
    const automation = await insertAutomation({
      orgId: f.orgA,
      conditions: { type: 'groups', groupIds: [f.gStatic] },
      trigger: { type: 'event', eventType: 'alert.triggered' },
    });

    const outside = await deliver(automation.id, {
      type: 'alert.triggered', orgId: f.orgA, payload: { alertId: randomUUID(), deviceId: f.a2, severity: 'high' },
    });
    expect(outside).toEqual({ fannedOut: true, result: { skipped: OUTSIDE } });
    expect(await runsOf(automation.id)).toHaveLength(0);

    const inside = await deliver(automation.id, {
      type: 'alert.triggered', orgId: f.orgA, payload: { alertId: randomUUID(), deviceId: f.a1, severity: 'high' },
    });
    expect(inside).toMatchObject({ fannedOut: true, result: { runId: expect.any(String) } });
    expect(await runsOf(automation.id)).toHaveLength(1);
  });

  it.each([
    ['no target', null],
    ['an "all devices" target', { type: 'all' }],
    ['an empty condition list', []],
  ])('%s: runs on the event\'s device as before', async (_label, conditions) => {
    const automation = await insertAutomation({ orgId: f.orgA, conditions });

    for (const deviceId of [f.a1, f.a2, f.a3]) {
      queueAdds.length = 0;
      const result = await admit(triggerJob(automation.id, deviceId));
      expect(result).toMatchObject({ runId: expect.any(String) });
      expect(executeJobs()).toEqual([expect.objectContaining({ data: expect.objectContaining({ targetDeviceIds: [deviceId] }) })]);
    }
  });

  it('an empty condition list wins over a stored trigger device list, as for a scheduled run', async () => {
    const automation = await insertAutomation({
      orgId: f.orgA,
      conditions: [],
      trigger: { type: 'event', eventType: 'device.online', deviceIds: [f.a1] },
    });
    expect(await admit(triggerJob(automation.id, f.a2))).toMatchObject({ runId: expect.any(String) });
  });

  it('a stored trigger device list is the target when there are no conditions', async () => {
    const automation = await insertAutomation({
      orgId: f.orgA,
      conditions: null,
      trigger: { type: 'event', eventType: 'device.online', deviceIds: [f.a1] },
    });
    expect(await admit(triggerJob(automation.id, f.a1))).toMatchObject({ runId: expect.any(String) });
    expect(await admit(triggerJob(automation.id, f.a2))).toEqual({ skipped: OUTSIDE });
  });

  it('"group is not" includes a device that is in no group', async () => {
    const automation = await insertAutomation({
      orgId: f.orgA,
      conditions: [{ type: 'group', operator: 'is_not', value: f.gStatic }],
    });
    expect(await admit(triggerJob(automation.id, f.a3))).toMatchObject({ runId: expect.any(String) });
    expect(await admit(triggerJob(automation.id, f.a1))).toEqual({ skipped: OUTSIDE });
  });

  it('binds the device id as stored, whatever case the event used', async () => {
    const automation = await insertAutomation({ orgId: f.orgA, conditions: { type: 'groups', groupIds: [f.gStatic] } });

    const result = await admit(triggerJob(automation.id, f.a1.toUpperCase()));

    expect(result).toMatchObject({ runId: expect.any(String) });
    expect(executeJobs()).toEqual([expect.objectContaining({ data: expect.objectContaining({ targetDeviceIds: [f.a1] }) })]);
  });
});

describe('event-triggered automation — a target that cannot be resolved runs nothing', () => {
  // A hostname group is refused only while reviewed groups do not run; these
  // tests turn them off (the test switch) to cover the refusal path.
  beforeEach(() => __setReviewedGroupsExecuteForTest(false));
  afterEach(() => __setReviewedGroupsExecuteForTest(null));

  it('a refused group target creates no run', async () => {
    const automation = await insertAutomation({ orgId: f.orgA, conditions: { type: 'groups', groupIds: [f.gRefused] } });

    expect(await admit(triggerJob(automation.id, f.a2))).toEqual({ skipped: UNRESOLVABLE });
    expect(await runsOf(automation.id)).toHaveLength(0);
    expect(executeJobs()).toEqual([]);
  });

  it('a group refused because of a member other than the event\'s device creates no run', async () => {
    const automation = await insertAutomation({ orgId: f.orgA, conditions: { type: 'groups', groupIds: [f.gMixed] } });

    expect(await admit(triggerJob(automation.id, f.a1))).toEqual({ skipped: UNRESOLVABLE });
    expect(await runsOf(automation.id)).toHaveLength(0);
  });

  it('a missing group creates no run, even beside a group the device is in', async () => {
    const automation = await insertAutomation({
      orgId: f.orgA,
      conditions: { type: 'groups', groupIds: [f.gStatic, randomUUID()] },
    });

    expect(await admit(triggerJob(automation.id, f.a1))).toEqual({ skipped: UNRESOLVABLE });
    expect(await runsOf(automation.id)).toHaveLength(0);
  });

  it('a condition naming a refused group creates no run', async () => {
    const automation = await insertAutomation({
      orgId: f.orgA,
      conditions: [{ type: 'group', operator: 'is_not', value: f.gRefused }],
    });

    expect(await admit(triggerJob(automation.id, f.a3))).toEqual({ skipped: UNRESOLVABLE });
  });

  it('one refused group beside a usable one: runs for a member of the usable one, with the warning in the run log', async () => {
    const automation = await insertAutomation({
      orgId: f.orgA,
      conditions: { type: 'groups', groupIds: [f.gStatic, f.gRefused] },
    });

    const result = await admit(triggerJob(automation.id, f.a1));

    expect(result).toMatchObject({ runId: expect.any(String) });
    const [run] = await runsOf(automation.id);
    expect(JSON.stringify(run!.logs)).toContain(`Device group ${f.gRefused} was excluded`);
    expect(await admit(triggerJob(automation.id, f.a2))).toEqual({ skipped: OUTSIDE });
  });

  it('a filter that references a refused group cannot be resolved: no run, and the log line names the group', async () => {
    const automation = await insertAutomation({
      orgId: f.orgA,
      conditions: {
        type: 'filter',
        filter: { operator: 'AND', conditions: [{ field: 'groupId', operator: 'notEquals', value: f.gRefused }] },
      },
    });

    expect(await admit(triggerJob(automation.id, f.a1))).toEqual({ skipped: UNRESOLVABLE });
    expect(await runsOf(automation.id)).toHaveLength(0);
    // The log line says why, so this reads differently from an ordinary non-match.
    expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`${UNRESOLVABLE}.*refused.*${f.gRefused}`)));
  });

  it('an inline filter on a field the device reports about itself cannot be resolved: no run, and the log line names the field', async () => {
    const automation = await insertAutomation({
      orgId: f.orgA,
      conditions: {
        type: 'filter',
        filter: { operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: 'host' }] },
      },
    });

    expect(await admit(triggerJob(automation.id, f.a1))).toEqual({ skipped: UNRESOLVABLE });
    expect(await runsOf(automation.id)).toHaveLength(0);
    expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`${UNRESOLVABLE}.*refused.*\\(hostname\\)`)));
    expect(console.warn).not.toHaveBeenCalledWith(expect.stringContaining("'host'"));
  });
});

describe('event-triggered automation — partner-wide owner', () => {
  it('an "all devices" target runs on a device of any organization under the partner', async () => {
    const automation = await insertAutomation({ orgId: null, partnerId: f.partnerId, conditions: { type: 'all' } });

    const delivered = await deliver(automation.id, { type: 'device.online', orgId: f.orgB, payload: { deviceId: f.b1 } });

    expect(delivered).toMatchObject({ fannedOut: true, result: { runId: expect.any(String) } });
  });

  it('a filter target applies to a device of a sibling organization', async () => {
    const automation = await insertAutomation({
      orgId: null,
      partnerId: f.partnerId,
      conditions: { type: 'filter', filter: { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'macos' }] } },
    });

    expect(await admit(triggerJob(automation.id, f.b1))).toEqual({ skipped: OUTSIDE });
    expect(await admit(triggerJob(automation.id, f.a3))).toMatchObject({ runId: expect.any(String) });
  });

  it('a group target on a partner-wide automation runs nothing', async () => {
    const automation = await insertAutomation({ orgId: null, partnerId: f.partnerId, conditions: { type: 'groups', groupIds: [f.gStatic] } });

    expect(await admit(triggerJob(automation.id, f.a1))).toEqual({ skipped: UNRESOLVABLE });
    expect(await runsOf(automation.id)).toHaveLength(0);
  });
});

describe('event-triggered automation — partner-wide owner on a partner group', () => {
  // A hostname group is refused only while reviewed groups do not run; these
  // tests turn them off (the test switch) to cover the refusal path.
  beforeEach(() => __setReviewedGroupsExecuteForTest(false));
  afterEach(() => __setReviewedGroupsExecuteForTest(null));

  const partnerGroupAutomation = (groupId: string) =>
    insertAutomation({ orgId: null, partnerId: f.partnerId, conditions: { type: 'groups', groupIds: [groupId] } });

  it('a stored member runs, in either organization of the partner, for that device only', async () => {
    const { gPartner } = await seedPartnerGroups(f);
    const automation = await partnerGroupAutomation(gPartner);

    const delivered = await deliver(automation.id, { type: 'device.online', orgId: f.orgB, payload: { deviceId: f.b1 } });

    expect(delivered).toMatchObject({ fannedOut: true, result: { runId: expect.any(String) } });
    const runs = await runsOf(automation.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.devicesTargeted).toBe(1);
    expect(executeJobs()).toEqual([expect.objectContaining({ data: expect.objectContaining({ targetDeviceIds: [f.b1] }) })]);
    expect(await admit(triggerJob(automation.id, f.a1))).toMatchObject({ runId: expect.any(String) });
  });

  it('a device of the partner that is not a stored member is skipped with the existing reason', async () => {
    const { gPartner } = await seedPartnerGroups(f);
    const automation = await partnerGroupAutomation(gPartner);

    // a2 is windows, as the group's rule asks, but holds no membership row.
    expect(await admit(triggerJob(automation.id, f.a2))).toEqual({ skipped: OUTSIDE });
    expect(await runsOf(automation.id)).toHaveLength(0);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(OUTSIDE));
  });

  it('a group the gate refuses is skipped as unresolvable, even for a member, and the refusal is audited to the partner once', async () => {
    const { gPartnerRefused } = await seedPartnerGroups(f);
    const automation = await partnerGroupAutomation(gPartnerRefused);

    expect(await admit(triggerJob(automation.id, f.a1))).toEqual({ skipped: UNRESOLVABLE });
    expect(await runsOf(automation.id)).toHaveLength(0);
    expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`${UNRESOLVABLE}.*refused as an execution target`)));
    // A scheduled run's resolution, in the worker's system context, inside the same window.
    const scheduled = await system(() => runtime.resolveAutomationTargetsDetailed(automation));
    expect(scheduled.problems).toEqual([expect.stringMatching(/refused as an execution target/)]);

    await expectAuditCountSettles(gPartnerRefused, 1);
    const rows = await getTestDb().execute<{ org_id: string | null; partner_id: string | null }>(sql`
      SELECT org_id, partner_id FROM audit_logs WHERE action = ${REFUSED_GROUP_AUDIT_ACTION} AND resource_id = ${gPartnerRefused}::uuid
    `);
    expect(rows.map((row) => ({ orgId: row.org_id, partnerId: row.partner_id }))).toEqual([{ orgId: null, partnerId: f.partnerId }]);

    const readAs = (ctx: DbAccessContext) => runOutsideDbContext(() => withDbAccessContext(ctx, () => db
      .select({ id: auditLogs.id })
      .from(auditLogs)
      .where(and(eq(auditLogs.action, REFUSED_GROUP_AUDIT_ACTION), eq(auditLogs.resourceId, gPartnerRefused)))));
    const partnerReader: DbAccessContext = {
      scope: 'partner', orgId: null, accessibleOrgIds: [f.orgA, f.orgB], accessiblePartnerIds: [f.partnerId],
      currentPartnerId: f.partnerId, userId: null,
    };
    const orgReader: DbAccessContext = {
      scope: 'organization', orgId: f.orgA, accessibleOrgIds: [f.orgA], accessiblePartnerIds: [],
      currentPartnerId: f.partnerId, userId: null,
    };
    expect(await readAs(partnerReader)).toHaveLength(1);
    expect(await readAs(orgReader)).toHaveLength(0);
  });

  it('another partner\'s group is skipped as unresolvable, naming it', async () => {
    const { gOtherPartner } = await seedPartnerGroups(f);
    const automation = await partnerGroupAutomation(gOtherPartner);

    expect(await admit(triggerJob(automation.id, f.a1))).toEqual({ skipped: UNRESOLVABLE });
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(gOtherPartner));
    expect(await runsOf(automation.id)).toHaveLength(0);
  });

  it('a device of another partner keeps the owner skip, before the target is checked', async () => {
    const { gPartner } = await seedPartnerGroups(f);
    const automation = await partnerGroupAutomation(gPartner);
    const calls = targetCheckFailures.calls;

    expect(await admit(triggerJob(automation.id, f.o1))).toEqual({ skipped: 'event_device_outside_automation_scope' });
    expect(targetCheckFailures.calls).toBe(calls);
  });
});

describe('event-triggered automation — the existing checks still come first', () => {
  it('a device of another organization keeps its own skip reason', async () => {
    const automation = await insertAutomation({ orgId: f.orgA, conditions: { type: 'groups', groupIds: [f.gStatic] } });

    expect(await admit(triggerJob(automation.id, f.b1))).toEqual({ skipped: 'event_device_outside_automation_scope' });
  });

  it('a partner-wide automation keeps its owner skip for another partner\'s device', async () => {
    const automation = await insertAutomation({ orgId: null, partnerId: f.partnerId, conditions: { type: 'all' } });

    expect(await admit(triggerJob(automation.id, f.o1))).toEqual({ skipped: 'event_device_outside_automation_scope' });
  });
});

describe('event-triggered automation — retries and occurrence claims', () => {
  it('a replayed event whose run was already created queues that run again for its device, even after the device left the target', async () => {
    const automation = await insertAutomation({ orgId: f.orgA, conditions: { type: 'groups', groupIds: [f.gStatic] } });
    const job = triggerJob(automation.id, f.a1);

    const first = await admit(job);
    expect(first).toMatchObject({ runId: expect.any(String) });
    await getTestDb().execute(sql`DELETE FROM device_group_memberships WHERE group_id = ${f.gStatic} AND device_id = ${f.a1}`);
    queueAdds.length = 0;

    const replay = await admit(job);

    expect(replay).toEqual({ runId: (first as { runId: string }).runId });
    expect(executeJobs()).toEqual([expect.objectContaining({
      data: expect.objectContaining({ runId: (first as { runId: string }).runId, targetDeviceIds: [f.a1] }),
    })]);
    expect(await runsOf(automation.id)).toHaveLength(1);

    // A new event for the same device is outside the target now.
    queueAdds.length = 0;
    expect(await admit(triggerJob(automation.id, f.a1))).toEqual({ skipped: OUTSIDE });
    expect(executeJobs()).toEqual([]);
  });

  it('a skipped event takes no occurrence claim; an admitted one does', async () => {
    const automation = await insertAutomation({ orgId: f.orgA, conditions: { type: 'groups', groupIds: [f.gStatic] } });
    const delegator = await createUser({ partnerId: f.partnerId, orgId: f.orgA, email: `target-${randomUUID()}@target.test` });
    const step = { id: 'look', tool: 'list_devices', input: {}, approval: 'default', onFailure: 'stop', timeoutSec: 300 };
    const definition = { version: 1, name: 'Converted', trigger: { type: 'event', event: 'device.online', filter: {} }, inputs: [], steps: [step] };
    const { flowId } = await seedEnabledFlow({
      orgId: f.orgA, partnerId: f.partnerId, delegatorUserId: delegator.id, definition,
      pins: [{ stepId: 'look', tool: 'list_devices', source: 'core', tier: 1, approvalScope: null }],
    });
    await system(() => db.execute(sql`
      INSERT INTO flow_automation_conversions (org_id, automation_id, flow_id, fidelity, source_digest, source_snapshot, document_digest)
      VALUES (${f.orgA}, ${automation.id}, ${flowId}, 'exact', ${'a'.repeat(64)}, '{}', ${'b'.repeat(64)})
    `));
    const claims = () => getTestDb().select().from(automationOccurrenceClaims)
      .where(eq(automationOccurrenceClaims.automationId, automation.id));

    expect(await admit(triggerJob(automation.id, f.a2))).toEqual({ skipped: OUTSIDE });
    expect(await claims()).toHaveLength(0);

    expect(await admit(triggerJob(automation.id, f.a1))).toMatchObject({ runId: expect.any(String) });
    expect(await claims()).toHaveLength(1);
  });
});

describe('event-triggered automation — a refusal is recorded once per group, cause and action in the window', () => {
  // A hostname group is refused only while reviewed groups do not run; these
  // tests turn them off (the test switch) to cover the refusal path.
  beforeEach(() => __setReviewedGroupsExecuteForTest(false));
  afterEach(() => __setReviewedGroupsExecuteForTest(null));

  it('many events against a refused group write one audit row; a scheduled or manual resolution inside the window writes no further row', async () => {
    const automation = await insertAutomation({ orgId: f.orgA, conditions: { type: 'groups', groupIds: [f.gRefused] } });

    for (let i = 0; i < 5; i += 1) {
      expect(await admit(triggerJob(automation.id, i % 2 === 0 ? f.a1 : f.a2))).toEqual({ skipped: UNRESOLVABLE });
    }
    await expectAuditCountSettles(f.gRefused, 1);

    // A scheduled or manual run resolves the whole target: the same refusal, already recorded.
    await system(() => runtime.resolveAutomationTargetsDetailed(automation));
    await system(() => runtime.resolveAutomationTargetsDetailed(automation));
    await expectAuditCountSettles(f.gRefused, 1);
  });

  it('a different cause for the same group is recorded as a new row', async () => {
    const automation = await insertAutomation({ orgId: f.orgA, conditions: { type: 'groups', groupIds: [f.gRefused] } });

    expect(await admit(triggerJob(automation.id, f.a1))).toEqual({ skipped: UNRESOLVABLE });
    await expectAuditCountSettles(f.gRefused, 1);

    // An edit that changes why the group is refused: its rules now also key on tags.
    await getTestDb().execute(sql`
      UPDATE device_groups
      SET filter_conditions = ${JSON.stringify({ operator: 'AND', conditions: [
        { field: 'hostname', operator: 'contains', value: 'host' },
        { field: 'tags', operator: 'contains', value: 'kiosk' },
      ] })}::jsonb,
          filter_fields_used = ARRAY['hostname', 'tags']::text[]
      WHERE id = ${f.gRefused}
    `);
    expect(await admit(triggerJob(automation.id, f.a1))).toEqual({ skipped: UNRESOLVABLE });
    expect(await admit(triggerJob(automation.id, f.a2))).toEqual({ skipped: UNRESOLVABLE });
    await expectAuditCountSettles(f.gRefused, 2);
    const rows = await getTestDb().execute<{ details: { refusedFields: string[] } }>(sql`
      SELECT details FROM audit_logs WHERE action = ${REFUSED_GROUP_AUDIT_ACTION} AND resource_id = ${f.gRefused}::uuid
    `);
    expect(rows.map((row) => [...row.details.refusedFields].sort().join(',')).sort()).toEqual(['hostname', 'hostname,tags']);
  });

  it('the record is per group, not per automation: a second automation on the same group writes no further row', async () => {
    const first = await insertAutomation({ orgId: f.orgA, conditions: { type: 'groups', groupIds: [f.gRefused] } });
    const second = await insertAutomation({ orgId: f.orgA, conditions: { type: 'groups', groupIds: [f.gRefused] } });

    expect(await admit(triggerJob(first.id, f.a1))).toEqual({ skipped: UNRESOLVABLE });
    expect(await admit(triggerJob(first.id, f.a2))).toEqual({ skipped: UNRESOLVABLE });
    expect(await admit(triggerJob(second.id, f.a1))).toEqual({ skipped: UNRESOLVABLE });

    await expectAuditCountSettles(f.gRefused, 1);
  });

  it('once the window is forgotten (as in a new API process) the refusal is recorded again', async () => {
    const automation = await insertAutomation({ orgId: f.orgA, conditions: { type: 'groups', groupIds: [f.gRefused] } });

    await admit(triggerJob(automation.id, f.a1));
    await expectAuditCountSettles(f.gRefused, 1);

    resetRefusedExecutionGroupAuditThrottle();
    await admit(triggerJob(automation.id, f.a2));
    await expectAuditCountSettles(f.gRefused, 2);
  });
});

describe('event-triggered automation — a failing target check', () => {
  it('a transient failure once: the check is tried again and the event runs exactly once', async () => {
    const automation = await insertAutomation({ orgId: f.orgA, conditions: { type: 'groups', groupIds: [f.gStatic] } });
    targetCheckFailures.transient = 1;

    const result = await admit(triggerJob(automation.id, f.a1));

    expect(result).toMatchObject({ runId: expect.any(String) });
    expect(targetCheckFailures.calls).toBe(2);
    expect(await runsOf(automation.id)).toHaveLength(1);
    expect(executeJobs()).toEqual([expect.objectContaining({ data: expect.objectContaining({ targetDeviceIds: [f.a1] }) })]);
  });

  it('a transient failure every time fails the event: no run, no skip', async () => {
    const automation = await insertAutomation({ orgId: f.orgA, conditions: { type: 'groups', groupIds: [f.gStatic] } });
    targetCheckFailures.transient = 99;

    await expect(admit(triggerJob(automation.id, f.a1))).rejects.toThrow();
    expect(targetCheckFailures.calls).toBe(3);
    expect(await runsOf(automation.id)).toHaveLength(0);
    expect(executeJobs()).toEqual([]);
    expect(console.warn).not.toHaveBeenCalledWith(expect.stringContaining('Skipping automation'));
  });

  it('any other failure fails the event at once: no retry, no run, no skip', async () => {
    const automation = await insertAutomation({ orgId: f.orgA, conditions: { type: 'groups', groupIds: [f.gStatic] } });
    targetCheckFailures.permanent = true;

    await expect(admit(triggerJob(automation.id, f.a1))).rejects.toThrow();
    expect(targetCheckFailures.calls).toBe(1);
    expect(await runsOf(automation.id)).toHaveLength(0);
    expect(console.warn).not.toHaveBeenCalledWith(expect.stringContaining('Skipping automation'));
  });
});

describe('event-triggered automation — refused inline filters and other callers share the record', () => {
  it('a partner-wide automation writes one row in each organization whose devices raise events', async () => {
    const automation = await insertAutomation({
      orgId: null,
      partnerId: f.partnerId,
      conditions: { type: 'filter', filter: { operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: 'host' }] } },
    });

    for (const deviceId of [f.a1, f.a2, f.b1, f.a3]) {
      expect(await admit(triggerJob(automation.id, deviceId))).toEqual({ skipped: UNRESOLVABLE });
    }

    await vi.waitFor(async () => {
      expect(await filterRefusalAuditCount(f.orgA)).toBeGreaterThanOrEqual(1);
      expect(await filterRefusalAuditCount(f.orgB)).toBeGreaterThanOrEqual(1);
    }, { timeout: 5_000, interval: 50 });
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(await filterRefusalAuditCount(f.orgA)).toBe(1);
    expect(await filterRefusalAuditCount(f.orgB)).toBe(1);
  });

  it('saving, scheduled resolution and further events inside the window write no further row for the same refusal', async () => {
    const automation = await insertAutomation({ orgId: f.orgA, conditions: { type: 'groups', groupIds: [f.gMixed] } });

    expect(await admit(triggerJob(automation.id, f.a1))).toEqual({ skipped: UNRESOLVABLE });
    await expectAuditCountSettles(f.gMixed, 1);

    // The save path's target check (a site-restricted editor), twice.
    for (let i = 0; i < 2; i += 1) {
      await system(() => runtime.checkAutomationTargetsWithinSiteScope(automation, { allowedSiteIds: [f.siteA] }));
    }
    // A scheduled run's resolution, twice.
    await system(() => runtime.resolveAutomationTargetDeviceIds(automation));
    await system(() => runtime.resolveAutomationTargetsDetailed(automation));
    // Another event.
    expect(await admit(triggerJob(automation.id, f.a2))).toEqual({ skipped: UNRESOLVABLE });

    await expectAuditCountSettles(f.gMixed, 1);
  });

  it('a scheduled resolution of a refused inline filter inside the window writes no further row', async () => {
    const automation = await insertAutomation({
      orgId: f.orgA,
      conditions: { type: 'filter', filter: { operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: 'host' }] } },
    });

    expect(await admit(triggerJob(automation.id, f.a1))).toEqual({ skipped: UNRESOLVABLE });
    await system(() => runtime.resolveAutomationTargetDeviceIds(automation));
    await system(() => runtime.resolveAutomationTargetDeviceIds(automation));

    await vi.waitFor(async () => expect(await filterRefusalAuditCount(f.orgA)).toBeGreaterThanOrEqual(1), { timeout: 5_000, interval: 50 });
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(await filterRefusalAuditCount(f.orgA)).toBe(1);
  });
});

describe('the single-device answer equals membership in the full resolution', () => {
  it('for every fixture target and device', async () => {
    const all = (...conditions: unknown[]) => ({ operator: 'AND', conditions });
    await getTestDb().execute(sql`UPDATE devices SET tags = ARRAY['kiosk'] WHERE id IN (${f.a1}, ${f.b1})`);
    const pg = await seedPartnerGroups(f);
    const fixtures = await Promise.all([
      insertAutomation({ orgId: f.orgA, conditions: null }),
      insertAutomation({ orgId: f.orgA, conditions: { type: 'all' } }),
      insertAutomation({ orgId: f.orgA, conditions: { type: 'devices', deviceIds: [f.a1, f.b1] } }),
      insertAutomation({ orgId: f.orgA, conditions: { type: 'groups', groupIds: [f.gStatic] } }),
      insertAutomation({ orgId: f.orgA, conditions: { type: 'groups', groupIds: [f.gStatic, f.gRefused] } }),
      insertAutomation({ orgId: f.orgA, conditions: { type: 'groups', groupIds: [f.gMixed] } }),
      insertAutomation({ orgId: f.orgA, conditions: { type: 'groups', groupIds: [f.gStatic, randomUUID()] } }),
      insertAutomation({ orgId: f.orgA, conditions: [{ type: 'os', operator: 'is', value: 'windows' }] }),
      insertAutomation({ orgId: f.orgA, conditions: [{ type: 'group', operator: 'is_not', value: f.gStatic }] }),
      insertAutomation({ orgId: f.orgA, conditions: [{ type: 'group', operator: 'is', value: f.gStatic }, { type: 'os', operator: 'is', value: 'windows' }] }),
      insertAutomation({ orgId: f.orgA, conditions: [], trigger: { type: 'event', eventType: 'device.online', deviceIds: [f.a2] } }),
      insertAutomation({ orgId: f.orgA, conditions: null, trigger: { type: 'event', eventType: 'device.online', deviceIds: [f.a2] } }),
      insertAutomation({ orgId: f.orgA, conditions: { type: 'filter', filter: all({ field: 'osType', operator: 'equals', value: 'windows' }) } }),
      insertAutomation({ orgId: f.orgA, conditions: { type: 'filter', filter: all({ field: 'groupId', operator: 'equals', value: f.gStatic }) } }),
      insertAutomation({ orgId: f.orgA, conditions: { type: 'filter', filter: all({ field: 'groupId', operator: 'notIn', value: [f.gStatic] }) } }),
      insertAutomation({ orgId: null, partnerId: f.partnerId, conditions: { type: 'all' } }),
      insertAutomation({ orgId: null, partnerId: f.partnerId, conditions: null }),
      insertAutomation({ orgId: null, partnerId: f.partnerId, conditions: { type: 'devices', deviceIds: [f.a1, f.b1, f.o1] } }),
      insertAutomation({ orgId: null, partnerId: f.partnerId, conditions: { type: 'filter', filter: all({ field: 'osType', operator: 'equals', value: 'windows' }) } }),
      insertAutomation({ orgId: null, partnerId: f.partnerId, conditions: { type: 'groups', groupIds: [f.gStatic] } }),
      insertAutomation({ orgId: null, partnerId: f.partnerId, conditions: { type: 'groups', groupIds: [pg.gPartner] } }),
      insertAutomation({ orgId: null, partnerId: f.partnerId, conditions: { type: 'groups', groupIds: [pg.gPartnerRefused] } }),
      insertAutomation({ orgId: null, partnerId: f.partnerId, conditions: { type: 'groups', groupIds: [pg.gPartner, pg.gPartnerRefused] } }),
      insertAutomation({ orgId: null, partnerId: f.partnerId, conditions: { type: 'groups', groupIds: [pg.gPartner, pg.gOtherPartner] } }),
      insertAutomation({ orgId: f.orgA, conditions: [{ type: 'tag', operator: 'is', value: 'kiosk' }] }),
      insertAutomation({ orgId: f.orgA, conditions: [{ type: 'tag', operator: 'is_not', value: 'kiosk' }] }),
      insertAutomation({ orgId: null, partnerId: f.partnerId, conditions: [{ type: 'tag', operator: 'contains', value: 'kio' }] }),
      insertAutomation({ orgId: f.orgA, conditions: [[{ type: 'os', operator: 'is', value: 'macos' }], { type: 'os', operator: 'is', value: 'windows' }] }),
      insertAutomation({ orgId: f.orgA, conditions: [[{ type: 'group', operator: 'is', value: f.gRefused }], { type: 'tag', operator: 'is', value: 'kiosk' }] }),
      insertAutomation({ orgId: f.orgA, conditions: { type: 'filter', filter: all({ operator: 'OR', conditions: [
        { field: 'osType', operator: 'equals', value: 'macos' },
        { field: 'groupId', operator: 'equals', value: f.gStatic },
      ] }) } }),
      insertAutomation({ orgId: f.orgA, conditions: { type: 'filter', filter: all({ field: 'hostname', operator: 'contains', value: 'host' }) } }),
      insertAutomation({ orgId: null, partnerId: f.partnerId, conditions: { type: 'filter', filter: all({ field: 'hostname', operator: 'contains', value: 'host' }) } }),
      insertAutomation({ orgId: null, partnerId: f.partnerId, conditions: { type: 'filter', filter: all({ operator: 'OR', conditions: [
        { field: 'osType', operator: 'equals', value: 'macos' },
        { field: 'hostname', operator: 'contains', value: 'host' },
      ] }) } }),
    ]);
    const deviceOrg: Record<string, string> = { [f.a1]: f.orgA, [f.a2]: f.orgA, [f.a3]: f.orgA, [f.b1]: f.orgB, [f.o1]: f.orgOther };
    const emptyGroupWarning = /currently have no members/;

    let compared = 0;
    for (const automation of fixtures) {
      const full = await system(() => runtime.resolveAutomationTargetsDetailed(automation));
      for (const [deviceId, orgId] of Object.entries(deviceOrg)) {
        const restricted = await system(() => runtime.resolveAutomationTargetsDetailed(automation, { onlyDevice: { deviceId, orgId } }));
        const label = `${JSON.stringify(automation.conditions)} ${automation.orgId ? 'org' : 'partner'} ${deviceId === f.a1 ? 'a1' : deviceId}`;
        expect(restricted.deviceIds, label).toEqual(full.deviceIds.filter((id) => id === deviceId));
        expect(restricted.problems, label).toEqual(full.problems);
        expect(restricted.warnings, label).toEqual(full.warnings.filter((w) => !emptyGroupWarning.test(w)));

        const answer = await system(() => runtime.automationTargetIncludesDevice(automation, { deviceId, orgId }));
        expect(answer.included, label).toBe(full.problems.length === 0 && full.deviceIds.includes(deviceId));
        expect(answer.problems, label).toEqual(full.problems);
        compared += 1;
      }
    }
    expect(compared).toBe(fixtures.length * 5);
    // The fixtures cover both answers.
    const answers = await Promise.all(fixtures.map((automation) =>
      system(() => runtime.automationTargetIncludesDevice(automation, { deviceId: f.a1, orgId: f.orgA }))));
    expect(answers.some((a) => a.included)).toBe(true);
    expect(answers.some((a) => !a.included && a.problems.length === 0)).toBe(true);
    expect(answers.some((a) => a.problems.length > 0)).toBe(true);
  });

  it('no run row is ever left behind by a skipped event', async () => {
    const automation = await insertAutomation({ orgId: f.orgA, conditions: { type: 'groups', groupIds: [f.gStatic] } });
    for (const deviceId of [f.a2, f.a3]) await admit(triggerJob(automation.id, deviceId));
    const rows = await getTestDb().select({ n: sql<number>`count(*)::int` }).from(automationRuns)
      .where(and(eq(automationRuns.automationId, automation.id)));
    expect(rows[0]!.n).toBe(0);
  });
});
