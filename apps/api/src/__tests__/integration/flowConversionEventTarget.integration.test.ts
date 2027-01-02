/**
 * Moving an event-triggered Job that has a device target, on real Postgres
 * (breeze_app, forced RLS).
 *
 * The Job checks its own target for each event
 * (`automationTargetIncludesDevice`): an event of a device outside the target
 * starts no run. The converted flow runs on the device of the event and holds
 * no target, so the move is refused (`event_target_not_carried`) unless the
 * Job's target is every device of its owner.
 *
 *  - the finding agrees with the Job's own resolver for every stored target
 *    shape: it is there exactly when a run of the Job leaves a device out;
 *  - an event that names no device: the Job runs on its whole target;
 *  - a comparison started before the finding existed cannot be switched.
 *
 * Mocked: BullMQ (the queue records adds) and the event bus publish.
 * All tenants are synthetic.
 */
import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConversionSwitchRequest } from '@breeze/shared';

const { queueAdds } = vi.hoisted(() => ({ queueAdds: [] as Array<{ name: string; data: Record<string, unknown> }> }));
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
vi.mock('../../services/eventBus', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/eventBus')>()),
  publishEvent: vi.fn(async () => 'event'),
}));

import { db, runOutsideDbContext, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import {
  automationRuns,
  automations,
  deviceGroupMemberships,
  deviceGroups,
  devices,
  flowAutomationConversions,
  flows,
  flowVersions,
} from '../../db/schema';
import { __testOnly as automationWorker } from '../../jobs/automationWorker';
import { automationTargetIncludesDevice, resolveAutomationTargetsDetailed } from '../../services/automationRuntime';
import { automationSourceDigest, convertAutomation } from '../../services/flows/conversion/convertAutomation';
import { loadConversionContext } from '../../services/flows/conversion/context';
import { flowDocumentDigest } from '../../services/flows/conversion/ledger';
import { createConversion, previewConversion } from '../../services/flows/conversion/service';
import { switchConversion } from '../../services/flows/conversion/switch';
import { saveDraftFlow } from '../../services/flows/service';
import {
  assignUserToOrganization,
  createDevice,
  createOrganization,
  createPartner,
  createRole,
  createSite,
  createUser,
  grantRolePermissions,
} from './db-utils';
import { interactiveOrgAuth, orgContext } from './helpers/flowRls';
import './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

// An event Job converts only where the flow event subscriber is durable (W05).
const ENV = {
  FLOWS_ENABLED: 'true',
  EVENT_DISPATCH_MODE: 'enforce',
  EVENT_DISPATCH_QUEUE_SUBSCRIBERS: 'flow-event-trigger',
} as const;
const savedEnv: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const [k, v] of Object.entries(ENV)) {
    savedEnv[k] = process.env[k];
    process.env[k] = v;
  }
});
afterAll(() => {
  for (const k of Object.keys(ENV)) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});
beforeEach(() => {
  queueAdds.length = 0;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

const FINDING = 'event_target_not_carried';
const system = <T>(fn: () => Promise<T>) => runOutsideDbContext(() => withSystemDbAccessContext(fn));

/** One organization with two devices that differ in site, operating system, tag and group. */
async function tenant() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const otherSite = await createSite({ orgId: org.id });
  const role = await createRole({ scope: 'organization', orgId: org.id, partnerId: partner.id });
  await grantRolePermissions(role.id, [
    { resource: 'automations', action: 'read' },
    { resource: 'automations', action: 'write' },
    { resource: 'devices', action: 'read' },
    { resource: 'alerts', action: 'read' },
    { resource: 'alerts', action: 'write' },
  ]);
  const u = await createUser({ partnerId: partner.id, orgId: org.id, email: `evt-${randomUUID()}@event-target.test` });
  await assignUserToOrganization(u.id, org.id, role.id);
  const user = { id: u.id, email: u.email };
  const inside = await createDevice({ orgId: org.id, siteId: site!.id });
  const outside = await createDevice({ orgId: org.id, siteId: otherSite!.id });
  await system(() => db.update(devices).set({ osType: 'windows', tags: ['prod'] }).where(eq(devices.id, inside.id)));
  await system(() => db.update(devices).set({ osType: 'linux' }).where(eq(devices.id, outside.id)));
  const [group] = await system(() => db.insert(deviceGroups).values({ orgId: org.id, name: `evt-${randomUUID().slice(0, 6)}`, type: 'static' })
    .returning({ id: deviceGroups.id }));
  await system(() => db.insert(deviceGroupMemberships).values({ deviceId: inside.id, groupId: group!.id, orgId: org.id }));
  return {
    orgId: org.id,
    partnerId: partner.id,
    siteId: site!.id,
    groupId: group!.id,
    inside: inside.id,
    outside: outside.id,
    user,
    auth: () => interactiveOrgAuth(org.id, partner.id, user, role.id),
    asOrg: <T>(fn: () => Promise<T>) => withDbAccessContext(orgContext(org.id, partner.id, user.id), fn),
  };
}
type Tenant = Awaited<ReturnType<typeof tenant>>;

const EVENT = { type: 'event', eventType: 'device.offline' } as const;
const ALERT = { type: 'create_alert', alertSeverity: 'high', alertTitle: 'Seen', alertMessage: 'Seen on {{device}}' };

async function job(t: Tenant, values: Partial<typeof automations.$inferInsert> = {}) {
  const [row] = await system(() => db.insert(automations).values({
    orgId: t.orgId,
    name: `Event job ${randomUUID().slice(0, 6)}`,
    trigger: EVENT,
    conditions: null,
    actions: [ALERT],
    onFailure: 'stop',
    createdBy: t.user.id,
    ...values,
  } as typeof automations.$inferInsert).returning());
  return row!;
}
type AutomationRow = Awaited<ReturnType<typeof job>>;

const triggerEvent = (row: AutomationRow, payload: Record<string, unknown>, eventType = 'device.offline') =>
  runOutsideDbContext(() => automationWorker.processTriggerEvent({
    type: 'trigger-event',
    automationId: row.id,
    eventId: randomUUID(),
    eventType,
    eventPayload: payload,
    eventTimestamp: new Date().toISOString(),
  } as unknown as Parameters<typeof automationWorker.processTriggerEvent>[0]));

const runsOf = (automationId: string) => system(() => db.select().from(automationRuns).where(eq(automationRuns.automationId, automationId)));

/** Every way a target is stored, and whether a run of the Job leaves the other device out. */
const SHAPES: Array<{ label: string; limits: boolean; of: (t: Tenant) => { conditions: unknown; trigger?: Record<string, unknown> } }> = [
  { label: 'a device list', limits: true, of: (t) => ({ conditions: { type: 'devices', deviceIds: [t.inside] } }) },
  { label: 'a device group', limits: true, of: (t) => ({ conditions: { type: 'groups', groupIds: [t.groupId] } }) },
  { label: 'a filter', limits: true, of: () => ({ conditions: { type: 'filter', filter: { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] } } }) },
  { label: 'a site condition', limits: true, of: (t) => ({ conditions: [{ type: 'site', operator: 'is', value: t.siteId }] }) },
  { label: 'an operating system condition', limits: true, of: () => ({ conditions: [{ type: 'os', operator: 'is_not', value: 'linux' }] }) },
  { label: 'a group condition', limits: true, of: (t) => ({ conditions: [{ type: 'group', operator: 'is', value: t.groupId }] }) },
  { label: 'a tag condition', limits: true, of: () => ({ conditions: [{ type: 'tag', operator: 'is', value: 'prod' }] }) },
  { label: 'one effective condition beside an empty one', limits: true, of: () => ({ conditions: [{ type: 'site', operator: 'is', value: '' }, { type: 'os', operator: 'is', value: 'windows' }] }) },
  { label: 'the trigger\'s device list, with no conditions', limits: true, of: (t) => ({ conditions: null, trigger: { ...EVENT, deviceIds: [t.inside] } }) },
  { label: 'the trigger\'s device list, with an empty target object', limits: true, of: (t) => ({ conditions: {}, trigger: { ...EVENT, deviceIds: [t.inside] } }) },
  { label: 'no target', limits: false, of: () => ({ conditions: null }) },
  { label: 'an empty target object', limits: false, of: () => ({ conditions: {} }) },
  { label: 'all devices', limits: false, of: () => ({ conditions: { type: 'all' } }) },
  { label: 'all devices beside a trigger device list (the list is not read)', limits: false, of: (t) => ({ conditions: { type: 'all' }, trigger: { ...EVENT, deviceIds: [t.inside] } }) },
  { label: 'an empty condition list', limits: false, of: () => ({ conditions: [] }) },
  { label: 'an empty condition list beside a trigger device list (the list is not read)', limits: false, of: (t) => ({ conditions: [], trigger: { ...EVENT, deviceIds: [t.inside] } }) },
  { label: 'conditions the run ignores (no value, no type, an unknown type)', limits: false, of: () => ({ conditions: [{ type: 'os', operator: 'is', value: '' }, { value: 'windows' }, { type: 'hostname', operator: 'is', value: 'x' }, 'text'] }) },
  { label: 'an empty trigger device list', limits: false, of: () => ({ conditions: null, trigger: { ...EVENT, deviceIds: [] } }) },
];

describe('the move of an event Job with a device target (real Postgres)', () => {
  for (const { label, limits, of } of SHAPES) {
    runDb(`${label}: ${limits ? 'the Job leaves a device out, so the move is refused' : 'the Job runs for every device, so it moves'}`, async () => {
      const t = await tenant();
      const { conditions, trigger } = of(t);
      const row = await job(t, { conditions, ...(trigger ? { trigger } : {}) } as Partial<typeof automations.$inferInsert>);

      // What the Job itself does, for a run on the whole target and for an event of each device.
      const resolved = await system(() => resolveAutomationTargetsDetailed(row));
      expect(resolved.problems).toEqual([]);
      expect([...resolved.deviceIds].sort()).toEqual((limits ? [t.inside] : [t.inside, t.outside]).sort());
      const includes = (deviceId: string) => system(() => automationTargetIncludesDevice(row, { deviceId, orgId: t.orgId }));
      expect((await includes(t.inside)).included).toBe(true);
      expect((await includes(t.outside)).included).toBe(!limits);

      const preview = (await t.asOrg(() => previewConversion(t.auth(), row.id)))!;
      expect(preview.findings.map((f) => f.code).includes(FINDING), JSON.stringify(preview.findings)).toBe(limits);
      const created = await t.asOrg(() => createConversion(t.auth(), row.id, { expectedSourceDigest: automationSourceDigest(row) }));
      if (limits) {
        expect(preview).toMatchObject({ fidelity: 'unconvertible', document: null });
        expect(preview.findings.find((f) => f.code === FINDING)).toMatchObject({ severity: 'blocker', actionIndex: null });
        expect(created).toMatchObject({ ok: false, error: 'unconvertible', findings: expect.arrayContaining([expect.objectContaining({ code: FINDING })]) });
      } else {
        expect(created.ok, JSON.stringify(created)).toBe(true);
      }
    });
  }

  runDb('the same target on a schedule still moves with the target', async () => {
    const t = await tenant();
    const conditions = { type: 'devices', deviceIds: [t.inside] };
    const row = await job(t, { conditions, trigger: { type: 'schedule', cronExpression: '0 3 * * *', timezone: 'UTC' } } as Partial<typeof automations.$inferInsert>);
    const preview = (await t.asOrg(() => previewConversion(t.auth(), row.id)))!;
    expect(preview.findings.map((f) => f.code)).not.toContain(FINDING);
    expect(preview.document!.steps[0]!.input).toMatchObject({ target: conditions });
  });

  runDb('an event that names no device: the Job runs on its whole target; an alert event starts no run', async () => {
    const t = await tenant();
    const limited = await job(t, { conditions: { type: 'devices', deviceIds: [t.inside] } } as Partial<typeof automations.$inferInsert>);
    expect(await triggerEvent(limited, {})).toMatchObject({ runId: expect.any(String) });
    expect((await runsOf(limited.id)).map((r) => r.targetDeviceIds)).toEqual([[t.inside]]);

    const all = await job(t);
    expect(await triggerEvent(all, {})).toMatchObject({ runId: expect.any(String) });
    expect([...(await runsOf(all.id))[0]!.targetDeviceIds!].sort()).toEqual([t.inside, t.outside].sort());

    const alert = await job(t, { trigger: { type: 'event', eventType: 'alert.triggered' } });
    expect(await triggerEvent(alert, {}, 'alert.triggered')).toEqual({ skipped: 'alert_has_no_device' });
    expect(await runsOf(alert.id)).toHaveLength(0);
  });
});

const SWITCH: ConversionSwitchRequest = {
  expectedFlowVersion: 1,
  preApprovals: [],
  acceptScopeWidening: false,
  acceptDelegatorLifecycle: true,
  acknowledgeDivergence: false,
};

/**
 * A comparison as it was stored before the finding existed: the draft on the
 * event's device, the Job's own source digest and findings that name nothing.
 */
async function comparisonFromBefore(t: Tenant, row: AutomationRow) {
  const ctx = await loadConversionContext(row);
  const { document } = convertAutomation({ ...row, conditions: null }, ctx);
  const saved = await t.asOrg(() => saveDraftFlow(t.auth(), {
    document: document!, ownerScope: 'organization', orgId: t.orgId, convertedFrom: { automationId: row.id, actions: row.actions },
  }));
  if (!saved.saved) throw new Error(`the draft was not saved: ${JSON.stringify(saved)}`);
  const [conversion] = await t.asOrg(() => db.insert(flowAutomationConversions).values({
    orgId: t.orgId,
    partnerId: null,
    automationId: row.id,
    flowId: saved.flow.id,
    fidelity: 'exact',
    findings: [],
    sourceDigest: automationSourceDigest(row),
    sourceSnapshot: {},
    documentDigest: flowDocumentDigest(saved.flow.definition),
    convertedBy: t.user.id,
    shadowRuns: 5,
    shadowStartedAt: new Date(Date.now() - 8 * 86_400_000),
  }).returning());
  return { conversionId: conversion!.id, flowId: saved.flow.id };
}

describe('a comparison started before the finding existed', () => {
  runDb('the switch refuses it with the same finding, and changes nothing', async () => {
    const t = await tenant();
    const row = await job(t, { conditions: { type: 'groups', groupIds: [t.groupId] } } as Partial<typeof automations.$inferInsert>);
    const { conversionId, flowId } = await comparisonFromBefore(t, row);

    const r = await t.asOrg(() => switchConversion(t.auth(), conversionId, SWITCH));
    expect(r).toMatchObject({ ok: false, error: 'unconvertible', findings: expect.arrayContaining([expect.objectContaining({ code: FINDING, severity: 'blocker' })]) });

    // Acknowledging differences does not get past it.
    expect(await t.asOrg(() => switchConversion(t.auth(), conversionId, { ...SWITCH, acknowledgeDivergence: true, acceptScopeWidening: true })))
      .toMatchObject({ ok: false, error: 'unconvertible' });

    const [ledger] = await system(() => db.select().from(flowAutomationConversions).where(eq(flowAutomationConversions.id, conversionId)));
    expect(ledger).toMatchObject({ state: 'shadow', switchedAt: null });
    const [flow] = await system(() => db.select().from(flows).where(eq(flows.id, flowId)));
    expect(flow).toMatchObject({ status: 'draft', enabledPublicationSeq: null });
    expect(await system(() => db.select().from(flowVersions).where(eq(flowVersions.flowId, flowId)))).toHaveLength(0);
    const [after] = await system(() => db.select().from(automations).where(eq(automations.id, row.id)));
    expect(after).toMatchObject({ enabled: true, retiredAt: null });
  });

  runDb('the same comparison of a Job for all devices switches', async () => {
    const t = await tenant();
    const row = await job(t, { conditions: { type: 'all' } } as Partial<typeof automations.$inferInsert>);
    const { conversionId, flowId } = await comparisonFromBefore(t, row);
    const r = await t.asOrg(() => switchConversion(t.auth(), conversionId, SWITCH));
    expect(r.ok, JSON.stringify(r)).toBe(true);
    const [flow] = await system(() => db.select().from(flows).where(eq(flows.id, flowId)));
    expect(flow!.status).toBe('enabled');
  });
});
