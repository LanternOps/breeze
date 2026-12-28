/**
 * Automations started by an alert whose rule reached the device through a
 * group (#13824 A3d, #14050). Detection is unchanged: a group-targeted alert
 * rule evaluates the group's stored members. Before an automation started by
 * that alert acts, the device is checked against the group's execution
 * members (an ordinary group's stored members, a reviewed group's admitted
 * devices, nobody for a refused group); a device that is not one of them is
 * skipped. Same for a monitor's alert when the monitor reached the device
 * only through such a group.
 *
 * Tenant as in `executionRemainingReaders`: a reviewed group (site 1, a
 * hostname rule) with
 *
 *   P  stored member, waiting for admission     A  stored member, admitted
 *   N  admitted, no longer matching the rule     X  stored member, dismissed
 *   S  admitted, in site 2, not a member
 *
 * an ordinary static group (P, X, S, and an admission row for A) and a
 * refused group (a reference cycle: P, A and C).
 *
 * Entry points: a standalone automation's event admission, a configuration
 * policy's event automation (the event fan-out) and an event flow. Real
 * Postgres as `breeze_app`; BullMQ and the event bus are the mocked
 * boundaries. Expectations are written from the definition above.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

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
  getEventBus: () => ({ subscribe: () => () => undefined }) as never,
}));
vi.mock('../../jobs/flowRunQueue', () => ({ enqueueFlowRunSlice: vi.fn(async () => 'job') }));

import { runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import {
  alertRules,
  alertTemplates,
  alerts,
  automationRuns,
  automations,
  configPolicyAssignments,
  configPolicyAutomations,
  configPolicyFeatureLinks,
  configPolicyMonitors,
  configurationPolicies,
  flowRuns,
  monitorDefinitions,
} from '../../db/schema';
import { __testOnly, handleAutomationEvent } from '../../jobs/automationWorker';
import type { BreezeEvent } from '../../services/eventBus';
import { __setReviewedGroupsExecuteForTest } from '../../services/executionGroupMembers';
import { resetRefusedExecutionGroupAuditThrottle } from '../../services/executionTargetGating';
import { handleFlowEventTrigger } from '../../services/flows/eventTrigger';
import { createDevice, createOrganization, createPartner, createSite, createUser } from './db-utils';
import { seedEnabledFlow } from './helpers/flowSeed';
import { getTestDb } from './setup';

const SKIPPED = 'event_device_outside_alert_rule_group';

const cond = (field: string, operator: string, value: unknown) => ({ field, operator, value });
const all = (...conditions: unknown[]) => ({ operator: 'AND', conditions });

type Sym = 'P' | 'A' | 'N' | 'X' | 'S' | 'C';
type RuleKey = 'reviewed' | 'ordinary' | 'refused' | 'organization' | 'monitorThroughGroup' | 'monitorThroughOrg';

async function seed() {
  const db = getTestDb();
  const partnerId = (await createPartner()).id;
  const orgId = (await createOrganization({ partnerId }))!.id;
  const site1 = (await createSite({ orgId, name: 'Site 1' }))!.id;
  const site2 = (await createSite({ orgId, name: 'Site 2' }))!.id;
  const device = async (hostname: string, siteId: string) => (await createDevice({ orgId, siteId, hostname })).id;
  const d: Record<Sym, string> = {
    P: await device('pos-p', site1),
    A: await device('pos-a', site1),
    N: await device('office-n', site1),
    X: await device('pos-x', site1),
    S: await device('pos-s', site2),
    C: await device('pos-c', site1),
  };
  const member = (groupId: string, deviceId: string, addedBy: 'manual' | 'dynamic_rule') => db.execute(sql`
    INSERT INTO device_group_memberships (device_id, group_id, org_id, added_by)
    VALUES (${deviceId}::uuid, ${groupId}::uuid, ${orgId}::uuid, ${addedBy})
  `);
  const decide = (groupId: string, deviceId: string, state: 'admitted' | 'dismissed', kept = false) => db.execute(sql`
    INSERT INTO device_group_admissions (group_id, device_id, org_id, state, group_revision, kept_at)
    VALUES (${groupId}::uuid, ${deviceId}::uuid, ${orgId}::uuid, ${state}, 1, ${kept ? sql`now()` : sql`NULL`})
  `);
  const group = async (label: string, opts: { siteId?: string; type: 'static' | 'dynamic'; filter?: unknown; fields: string[] }) => {
    const [row] = await db.execute<{ id: string }>(sql`
      INSERT INTO device_groups (org_id, site_id, name, type, filter_conditions, filter_fields_used)
      VALUES (${orgId}::uuid, ${opts.siteId ?? null}, ${`alert-${label}-${randomUUID().slice(0, 8)}`}, ${opts.type},
              ${opts.filter === undefined ? null : JSON.stringify(opts.filter)}::jsonb, ${`{${opts.fields.join(',')}}`}::text[])
      RETURNING id
    `);
    return row!.id;
  };

  const reviewed = await group('reviewed', { siteId: site1, type: 'dynamic', filter: all(cond('hostname', 'contains', 'pos')), fields: ['hostname'] });
  for (const deviceId of [d.P, d.A, d.X]) await member(reviewed, deviceId, 'dynamic_rule');
  await decide(reviewed, d.A, 'admitted');
  await decide(reviewed, d.N, 'admitted', true);
  await decide(reviewed, d.X, 'dismissed');
  await decide(reviewed, d.S, 'admitted');
  const ordinary = await group('static', { type: 'static', fields: [] });
  for (const deviceId of [d.P, d.X, d.S]) await member(ordinary, deviceId, 'manual');
  await decide(ordinary, d.A, 'admitted');
  const refused = await group('cycle', { type: 'dynamic', filter: all(cond('hostname', 'contains', 'pos')), fields: ['hostname'] });
  const refusedRef = await group('cycle-ref', { type: 'dynamic', filter: all(cond('groupId', 'equals', refused)), fields: ['groupId'] });
  await db.execute(sql`
    UPDATE device_groups SET filter_conditions = ${JSON.stringify(all(cond('hostname', 'contains', 'pos'), cond('groupId', 'equals', refusedRef)))}::jsonb,
      filter_fields_used = '{hostname,groupId}' WHERE id = ${refused}::uuid
  `);
  for (const deviceId of [d.P, d.A, d.C]) await member(refused, deviceId, 'dynamic_rule');

  // Detection-only monitors, attached through the reviewed group and through the organization.
  const monitor = async (label: string) => {
    const [row] = await db.insert(monitorDefinitions).values({
      orgId, name: `alert-${label}`, kind: 'cpu', severity: 'high', condition: { threshold: 90, durationMinutes: 5 },
    }).returning({ id: monitorDefinitions.id });
    return row!.id;
  };
  const monitors = { group: await monitor('through-group'), org: await monitor('through-org') };
  const attach = async (level: 'organization' | 'device_group', targetId: string, monitorId: string) => {
    const [policy] = await db.insert(configurationPolicies)
      .values({ orgId, name: `alert-mon-${randomUUID().slice(0, 8)}`, status: 'active' })
      .returning({ id: configurationPolicies.id });
    const [link] = await db.insert(configPolicyFeatureLinks)
      .values({ configPolicyId: policy!.id, featureType: 'monitors' })
      .returning({ id: configPolicyFeatureLinks.id });
    await db.insert(configPolicyMonitors).values({ featureLinkId: link!.id, monitorId });
    await db.insert(configPolicyAssignments).values({ configPolicyId: policy!.id, level, targetId, priority: 0 });
  };
  await attach('device_group', reviewed, monitors.group);
  await attach('organization', orgId, monitors.org);

  const [template] = await db.insert(alertTemplates).values({
    orgId, name: `alert-template-${randomUUID().slice(0, 8)}`, conditions: {}, severity: 'high',
    titleTemplate: 'High', messageTemplate: 'High',
  }).returning({ id: alertTemplates.id });
  const rule = async (targetType: string, targetId: string) => {
    const [row] = await db.insert(alertRules).values({
      orgId, templateId: template!.id, name: `alert-rule-${targetType}-${randomUUID().slice(0, 8)}`, targetType, targetId,
    }).returning({ id: alertRules.id });
    return row!.id;
  };
  const rules: Record<RuleKey, string> = {
    reviewed: await rule('group', reviewed),
    ordinary: await rule('group', ordinary),
    refused: await rule('group', refused),
    organization: await rule('org', orgId),
    monitorThroughGroup: await rule('monitor', monitors.group),
    monitorThroughOrg: await rule('monitor', monitors.org),
  };
  return { partnerId, orgId, site1, d, groups: { reviewed, ordinary, refused }, rules };
}

type Fixture = Awaited<ReturnType<typeof seed>>;

async function openAlert(f: Fixture, ruleId: string, deviceId: string): Promise<string> {
  const [row] = await getTestDb().insert(alerts).values({
    ruleId, deviceId, orgId: f.orgId, severity: 'high', title: 'High', message: 'High', status: 'active',
  }).returning({ id: alerts.id });
  return row!.id;
}

function alertEvent(f: Fixture, deviceId: string, alertId: string | null): BreezeEvent {
  return {
    id: randomUUID(), type: 'alert.triggered', orgId: f.orgId, source: 'test', priority: 'normal',
    payload: { deviceId, ...(alertId ? { alertId } : {}), severity: 'high' }, metadata: { timestamp: new Date().toISOString() },
  } as BreezeEvent;
}

/** The devices among `syms` an automation started by an alert of `ruleKey` acts on, via `act`. */
async function actingOn(f: Fixture, ruleKey: RuleKey, syms: Sym[], act: (deviceId: string, alertId: string) => Promise<boolean>): Promise<Sym[]> {
  const out: Sym[] = [];
  for (const sym of syms) {
    const alertId = await openAlert(f, f.rules[ruleKey], f.d[sym]);
    if (await act(f.d[sym], alertId)) out.push(sym);
  }
  return out;
}

// ── standalone automations ───────────────────────────────────────────────────

async function standaloneAutomation(f: Fixture): Promise<string> {
  const [row] = await getTestDb().insert(automations).values({
    orgId: f.orgId, name: `alert-auto-${randomUUID().slice(0, 8)}`, enabled: true,
    trigger: { type: 'event', eventType: 'alert.triggered' }, conditions: {},
    actions: [{ type: 'execute_command', command: 'synthetic-alert-response' }], onFailure: 'stop',
  }).returning({ id: automations.id });
  return row!.id;
}

async function standaloneAdmission(f: Fixture, automationId: string, deviceId: string, alertId: string | null) {
  const event = alertEvent(f, deviceId, alertId);
  return runOutsideDbContext(() => __testOnly.processTriggerEvent({
    type: 'trigger-event', automationId, eventType: event.type, eventId: event.id, eventOrgId: f.orgId,
    eventTimestamp: event.metadata.timestamp, eventPayload: event.payload as Record<string, unknown>,
  }));
}

const standaloneRuns = (f: Fixture, automationId: string) => async (deviceId: string, alertId: string) => {
  const result = await standaloneAdmission(f, automationId, deviceId, alertId);
  if ('runId' in result && result.runId) return true;
  expect(result).toEqual({ skipped: SKIPPED });
  return false;
};

// ── configuration policy event automations ───────────────────────────────────

async function configPolicyAutomation(f: Fixture) {
  const db = getTestDb();
  const [policy] = await db.insert(configurationPolicies)
    .values({ orgId: f.orgId, name: `alert-cp-${randomUUID().slice(0, 8)}`, status: 'active' })
    .returning({ id: configurationPolicies.id });
  const [link] = await db.insert(configPolicyFeatureLinks)
    .values({ configPolicyId: policy!.id, featureType: 'automation' })
    .returning({ id: configPolicyFeatureLinks.id });
  const [automation] = await db.insert(configPolicyAutomations).values({
    featureLinkId: link!.id, name: 'on alert', enabled: true, triggerType: 'event', eventType: 'alert.triggered',
    actions: [{ type: 'execute_command', command: 'synthetic-alert-response' }], sortOrder: 0,
  }).returning({ id: configPolicyAutomations.id });
  await db.insert(configPolicyAssignments).values({ configPolicyId: policy!.id, level: 'organization', targetId: f.orgId, priority: 0 });
  return { policyId: policy!.id, automationId: automation!.id };
}

/** Runs of the policy for one event: `run` (admitted), `skip` (with its reason) or `none`. */
async function configPolicyOutcome(f: Fixture, policyId: string, deviceId: string, alertId: string) {
  const event = alertEvent(f, deviceId, alertId);
  await runOutsideDbContext(() => handleAutomationEvent(event));
  const rows = await getTestDb().select().from(automationRuns)
    .where(and(eq(automationRuns.configPolicyId, policyId), sql`${automationRuns.occurrenceKey} LIKE ${`%:${event.id}%`}`));
  if (rows.length === 0) return { kind: 'none' as const };
  expect(rows).toHaveLength(1);
  const row = rows[0]!;
  return row.status === 'skipped'
    ? { kind: 'skip' as const, skipReason: row.skipReason, devicesNotAdmitted: row.devicesNotAdmitted, devicesTargeted: row.devicesTargeted }
    : { kind: 'run' as const };
}

// ── flows ────────────────────────────────────────────────────────────────────

async function eventFlow(f: Fixture): Promise<string> {
  const delegator = await createUser({ partnerId: f.partnerId, orgId: f.orgId, email: `alert-flow-${randomUUID()}@example.test` });
  const { flowId } = await seedEnabledFlow({
    orgId: f.orgId, partnerId: f.partnerId, delegatorUserId: delegator.id,
    definition: {
      version: 1, name: 'On alert', trigger: { type: 'event', event: 'alert.triggered', filter: {} }, inputs: [],
      steps: [{ id: 'look', tool: 'list_devices', input: {}, approval: 'default', onFailure: 'stop', timeoutSec: 300 }],
    },
    pins: [{ stepId: 'look', tool: 'list_devices', source: 'core', tier: 1, approvalScope: null }],
  });
  return flowId;
}

const flowStarts = (f: Fixture, flowId: string) => async (deviceId: string, alertId: string) => {
  const event = alertEvent(f, deviceId, alertId);
  await runOutsideDbContext(() => handleFlowEventTrigger(event));
  const rows = await runOutsideDbContext(() => withSystemDbAccessContext(() => getTestDb().select({ id: flowRuns.id }).from(flowRuns)
    .where(and(eq(flowRuns.flowId, flowId), eq(flowRuns.dedupeKey, `event:${event.id}`)))));
  return rows.length > 0;
};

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
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  resetRefusedExecutionGroupAuditThrottle();
  __setReviewedGroupsExecuteForTest(true);
  f = await seed();
});
afterEach(() => __setReviewedGroupsExecuteForTest(null));

const EVERY: Sym[] = ['P', 'A', 'N', 'X', 'S', 'C'];
/** The execution members of each group-reached rule, from the tenant's definition; the others reach every device. */
const EXPECTED: Record<RuleKey, Sym[]> = {
  reviewed: ['A', 'N'],
  ordinary: ['P', 'S', 'X'],
  refused: [],
  organization: EVERY,
  // The detection-only monitor reaches P, A, X through the group and N through its admission; only A and N
  // execute in it. It does not reach C or S at all, so an alert of theirs is left as before.
  monitorThroughGroup: ['A', 'C', 'N', 'S'],
  monitorThroughOrg: EVERY,
};
const sorted = (syms: Sym[]) => [...syms].sort();

describe('a standalone automation started by an alert acts only on the alert rule\'s group\'s execution members (#14050)', () => {
  for (const ruleKey of Object.keys(EXPECTED) as RuleKey[]) {
    it(`alert from the ${ruleKey} rule`, async () => {
      const automationId = await standaloneAutomation(f);
      expect(sorted(await actingOn(f, ruleKey, EVERY, standaloneRuns(f, automationId)))).toEqual(sorted(EXPECTED[ruleKey]));
    });
  }

  it('a skipped device leaves no run row and queues nothing', async () => {
    const automationId = await standaloneAutomation(f);
    queueAdds.length = 0;
    const alertId = await openAlert(f, f.rules.reviewed, f.d.P);
    expect(await standaloneAdmission(f, automationId, f.d.P, alertId)).toEqual({ skipped: SKIPPED });
    expect(await getTestDb().select().from(automationRuns).where(eq(automationRuns.automationId, automationId))).toEqual([]);
    expect(queueAdds.filter((a) => a.name === 'execute-run')).toEqual([]);
  });

  it('an alert of a monitor that no longer applies to the device is admitted as before', async () => {
    const automationId = await standaloneAutomation(f);
    const alertId = await openAlert(f, f.rules.monitorThroughOrg, f.d.P);
    await getTestDb().execute(sql`
      UPDATE config_policy_monitors SET enabled = false WHERE monitor_id = (SELECT target_id FROM alert_rules WHERE id = ${f.rules.monitorThroughOrg}::uuid)
    `);
    expect(await standaloneAdmission(f, automationId, f.d.P, alertId)).toHaveProperty('runId');
  });

  it('an alert whose rule was deleted since is admitted as before', async () => {
    const automationId = await standaloneAutomation(f);
    const alertId = await openAlert(f, f.rules.reviewed, f.d.P);
    await getTestDb().execute(sql`UPDATE alerts SET rule_id = NULL WHERE id = ${alertId}::uuid`);
    expect(await standaloneAdmission(f, automationId, f.d.P, alertId)).toHaveProperty('runId');
  });

  it('an alert event that names no alert is admitted as before', async () => {
    const automationId = await standaloneAutomation(f);
    const result = await standaloneAdmission(f, automationId, f.d.P, null);
    expect(result).toHaveProperty('runId');
  });

  it('with reviewed groups not running, the reviewed group is refused: its rule\'s alerts start nothing', async () => {
    __setReviewedGroupsExecuteForTest(false);
    const automationId = await standaloneAutomation(f);
    expect(await actingOn(f, 'reviewed', ['P', 'A'], standaloneRuns(f, automationId))).toEqual([]);
    expect(sorted(await actingOn(f, 'ordinary', ['P', 'X', 'S'], standaloneRuns(f, automationId)))).toEqual(['P', 'S', 'X']);
  });
});

describe('a configuration policy\'s event automation started by an alert (#14050)', () => {
  for (const ruleKey of ['reviewed', 'ordinary', 'refused', 'organization', 'monitorThroughGroup'] as RuleKey[]) {
    it(`alert from the ${ruleKey} rule: runs on the execution members, records a skip for the others`, async () => {
      const { policyId } = await configPolicyAutomation(f);
      const ran = await actingOn(f, ruleKey, EVERY, async (deviceId, alertId) => {
        const outcome = await configPolicyOutcome(f, policyId, deviceId, alertId);
        expect(outcome.kind).not.toBe('none');
        return outcome.kind === 'run';
      });
      expect(sorted(ran)).toEqual(sorted(EXPECTED[ruleKey]));
    });
  }

  it('the skip record names a waiting device as not admitted, and a refused group as reaching no device', async () => {
    const { policyId } = await configPolicyAutomation(f);
    expect(await configPolicyOutcome(f, policyId, f.d.P, await openAlert(f, f.rules.reviewed, f.d.P)))
      .toEqual({ kind: 'skip', skipReason: 'no_admitted_members', devicesNotAdmitted: 1, devicesTargeted: 0 });
    expect(await configPolicyOutcome(f, policyId, f.d.X, await openAlert(f, f.rules.reviewed, f.d.X)))
      .toEqual({ kind: 'skip', skipReason: 'no_admitted_members', devicesNotAdmitted: 1, devicesTargeted: 0 });
    expect(await configPolicyOutcome(f, policyId, f.d.P, await openAlert(f, f.rules.refused, f.d.P)))
      .toEqual({ kind: 'skip', skipReason: 'no_target_devices', devicesNotAdmitted: null, devicesTargeted: 0 });
    expect(await configPolicyOutcome(f, policyId, f.d.A, await openAlert(f, f.rules.ordinary, f.d.A)))
      .toEqual({ kind: 'skip', skipReason: 'no_target_devices', devicesNotAdmitted: null, devicesTargeted: 0 });
  });
});

describe('an event flow started by an alert (#14050)', () => {
  for (const ruleKey of ['reviewed', 'ordinary', 'refused', 'organization', 'monitorThroughGroup'] as RuleKey[]) {
    it(`alert from the ${ruleKey} rule`, async () => {
      const flowId = await eventFlow(f);
      expect(sorted(await actingOn(f, ruleKey, EVERY, flowStarts(f, flowId)))).toEqual(sorted(EXPECTED[ruleKey]));
    });
  }
});
