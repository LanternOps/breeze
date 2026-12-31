/**
 * #13824 B2a — flow documents with several triggers, on REAL Postgres and Redis:
 * enableFlow → the event subscriber and the schedule tick → processFlowRunJob →
 * run_script_on_targets → script_executions rows. What the unit mocks cannot
 * prove: the SQL that finds v1 and v2 flows by trigger, the per-trigger cursor
 * in `flows.schedule_last_occurrence_key`, and that an event-started and a
 * schedule-started run share one quiet period per device.
 *
 * Mocked: only the flow-runs BullMQ producer (each slice is driven by calling
 * processFlowRunJob). No agent is connected, so a dispatch is queued.
 */
import './setup';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHmac, randomUUID } from 'node:crypto';
import { asc, eq, sql } from 'drizzle-orm';
import type { Job } from 'bullmq';

vi.mock('../../jobs/flowRunQueue', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../jobs/flowRunQueue')>()),
  enqueueFlowRunSlice: vi.fn(async () => 'job'),
}));

import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { flowRuns, flowRunSteps, flowVersions, flows, scriptExecutions, scripts } from '../../db/schema';
import { processFlowRunJob } from '../../jobs/flowRunner';
import { processFlowScheduleTick } from '../../jobs/flowScheduleTick';
import type { FlowRunJobData } from '../../jobs/queueSchemas';
import type { BreezeEvent } from '../../services/eventBus';
import { __setReviewedGroupsExecuteForTest } from '../../services/executionGroupMembers';
import { handleFlowEventTrigger } from '../../services/flows/eventTrigger';
import { flowRunsHoldingDevices } from '../../services/flows/runStore';
import { listFlows, saveDraftFlow } from '../../services/flows/service';
import { disableFlow, enableFlow } from '../../services/flows/versions';
import { ingestFlowWebhook } from '../../services/flows/webhook/ingest';
import { encryptFlowWebhookSecret } from '../../services/flows/webhook/secret';
import { knownFlowSlugs } from './helpers/flowSlugs';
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
import { getTestDb, getTestRedis } from './setup';
import { interactiveOrgAuth, orgContext } from './helpers/flowRls';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const ENV = {
  APP_ENCRYPTION_KEY_ID: 'flowmulti-key', APP_ENCRYPTION_KEYRING: JSON.stringify({ 'flowmulti-key': 'flowmulti-key-material-0123456789' }),
  FLOWS_ENABLED: 'true', DB_CONTEXTLESS_WRITE_STRICT: 'true', EVENT_DISPATCH_MODE: 'enforce', EVENT_DISPATCH_QUEUE_SUBSCRIBERS: 'flow-event-trigger',
} as const;
const savedEnv: Record<string, string | undefined> = {};
beforeAll(() => {
  for (const [k, v] of Object.entries(ENV)) { savedEnv[k] = process.env[k]; process.env[k] = v; }
});
afterAll(() => {
  __setReviewedGroupsExecuteForTest(null);
  for (const k of Object.keys(ENV)) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

const T_MINUTE = '11111111-1111-4111-8111-000000000001';
const T_HOURLY = '11111111-1111-4111-8111-000000000002';
const T_ONLINE = '11111111-1111-4111-8111-000000000003';
const everyMinute = { id: T_MINUTE, kind: 'schedule', cron: '* * * * *', timezone: 'UTC' };
const hourly = { id: T_HOURLY, kind: 'schedule', cron: '0 * * * *', timezone: 'UTC' };
const online = { id: T_ONLINE, kind: 'event', eventType: 'device.online', filter: {} };
const minutesFromNow = (n: number) => new Date(Date.now() + n * 60_000);

interface Fixture { partnerId: string; orgId: string; siteId: string; admin: { id: string; email: string }; roleId: string; scriptId: string }

async function fixture(): Promise<Fixture> {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const role = await createRole({ scope: 'organization', orgId: org.id });
  await grantRolePermissions(role.id, [
    { resource: 'scripts', action: 'execute' }, { resource: 'scripts', action: 'read' }, { resource: 'devices', action: 'read' },
    { resource: 'automations', action: 'read' }, { resource: 'automations', action: 'write' },
  ]);
  const admin = await createUser({ partnerId: partner.id, orgId: org.id, email: `multi-${randomUUID()}@flowtriggers.test` });
  await assignUserToOrganization(admin.id, org.id, role.id);
  const [script] = await withSystemDbAccessContext(() => db.insert(scripts).values({
    orgId: org.id, partnerId: partner.id, name: `Fix ${randomUUID().slice(0, 8)}`, language: 'powershell', content: 'Write-Output fixed',
    osTypes: ['windows'], runAs: 'system', timeoutSeconds: 60, createdBy: admin.id,
  }).returning({ id: scripts.id }));
  return { partnerId: partner.id, orgId: org.id, siteId: site!.id, admin: { id: admin.id, email: admin.email }, roleId: role.id, scriptId: script!.id };
}

const device = async (f: Fixture, hostname: string) => (await createDevice({ orgId: f.orgId, siteId: f.siteId, hostname })).id;

async function staticGroup(f: Fixture, deviceIds: string[]): Promise<string> {
  const [group] = await getTestDb().execute<{ id: string }>(sql`
    INSERT INTO device_groups (org_id, site_id, name, type) VALUES (${f.orgId}, ${f.siteId}, ${`g-${randomUUID().slice(0, 8)}`}, 'static') RETURNING id`);
  for (const d of deviceIds) {
    await getTestDb().execute(sql`INSERT INTO device_group_memberships (device_id, group_id, org_id) VALUES (${d}, ${group!.id}, ${f.orgId})`);
  }
  return group!.id;
}

/** A group whose rule keys on a device-reported field: only the devices a person admitted run. */
async function reviewedGroup(f: Fixture, admitted: string[], proposed: string[]): Promise<string> {
  const rule = { operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: 'pos' }] };
  const [group] = await getTestDb().execute<{ id: string }>(sql`
    INSERT INTO device_groups (org_id, site_id, name, type, filter_conditions, filter_fields_used)
    VALUES (${f.orgId}, ${f.siteId}, ${`r-${randomUUID().slice(0, 8)}`}, 'dynamic', ${JSON.stringify(rule)}::jsonb, '{hostname}'::text[]) RETURNING id`);
  for (const d of [...admitted, ...proposed]) {
    await getTestDb().execute(sql`
      INSERT INTO device_group_memberships (device_id, group_id, org_id, added_by) VALUES (${d}, ${group!.id}, ${f.orgId}, 'dynamic_rule')`);
  }
  for (const d of admitted) {
    await getTestDb().execute(sql`
      INSERT INTO device_group_admissions (group_id, device_id, org_id, state, group_revision) VALUES (${group!.id}, ${d}, ${f.orgId}, 'admitted', 1)`);
  }
  return group!.id;
}

const authFor = (f: Fixture) => interactiveOrgAuth(f.orgId, f.partnerId, f.admin, f.roleId);
const inCaller = <T>(f: Fixture, fn: () => Promise<T>) => withDbAccessContext(orgContext(f.orgId, f.partnerId, f.admin.id), fn);

const STEP = { approval: 'default', onFailure: 'stop', timeoutSec: 300 } as const;
const fix = (f: Fixture, selector: Record<string, unknown>, over: Record<string, unknown> = {}) => ({
  id: 'fix', tool: 'run_script_on_targets', input: { scriptId: f.scriptId, whenOffline: 'queue', ...selector }, ...STEP, ...over,
});
const inGroup = (groupId: string) => ({ target: { type: 'groups', groupIds: [groupId] } });
const v2 = (triggers: unknown[], steps: unknown[], quietPeriodMinutes = 60) => ({ version: 2, name: 'Several triggers', triggers, quietPeriodMinutes, inputs: [], steps });

async function enabledFlow(f: Fixture, doc: Record<string, unknown>, preApprove: string[], webhookSecret?: string): Promise<string> {
  const [draft] = await withSystemDbAccessContext(() => db.insert(flows).values({
    orgId: f.orgId, slug: `mt_${randomUUID().replace(/-/g, '').slice(0, 10)}`, name: String(doc.name), definition: doc, effectiveTier: 3,
  }).returning({ id: flows.id }));
  if (webhookSecret) {
    // As a mint writes it: updated_at equals rotated_at, so the enable keeps the secret.
    const at = new Date();
    await withSystemDbAccessContext(() => db.update(flows).set({
      webhookSecretEncrypted: encryptFlowWebhookSecret(draft!.id, webhookSecret), webhookSecretFingerprint: 'fp', webhookSecretRotatedAt: at, updatedAt: at,
    }).where(eq(flows.id, draft!.id)));
  }
  const enabled = await inCaller(f, () => enableFlow(authFor(f), draft!.id, {
    expectedVersion: 1, preApprovedStepIds: preApprove, fleetMaxTargets: Object.fromEntries(preApprove.map((s) => [s, 50])),
  }));
  if (!enabled.ok) throw new Error(`enableFlow refused: ${JSON.stringify(enabled)}`);
  return draft!.id;
}

function cameOnline(f: Fixture, deviceId: string): BreezeEvent {
  return {
    id: randomUUID(), type: 'device.online', orgId: f.orgId, source: 'test', priority: 'normal',
    payload: { deviceId }, metadata: { timestamp: new Date().toISOString() },
  } as BreezeEvent;
}

const runsOf = (flowId: string) => withSystemDbAccessContext(() => db.select().from(flowRuns).where(eq(flowRuns.flowId, flowId)).orderBy(asc(flowRuns.createdAt)));
const flowRowOf = async (flowId: string) => (await withSystemDbAccessContext(() => db.select().from(flows).where(eq(flows.id, flowId))))[0]!;

/** Runs every queued run of the flow to its end; gives them back with the devices each one ran on. */
async function drain(flowId: string) {
  for (const run of await runsOf(flowId)) {
    if (run.status !== 'queued') continue;
    await processFlowRunJob({ id: `it-${randomUUID()}`, name: 'flow-run-slice', data: { runId: run.id } } as unknown as Job<FlowRunJobData>);
  }
  const out = [];
  for (const run of await runsOf(flowId)) {
    const steps = await withSystemDbAccessContext(() => db.select().from(flowRunSteps).where(eq(flowRunSteps.runId, run.id)));
    const outputs = steps.map((s) => s.output as { dispatchedDeviceIds?: string[]; warnings?: string[] } | null);
    out.push({
      status: run.status, kind: run.triggerKind, error: run.error, dedupeKey: run.dedupeKey, payload: run.triggerPayload,
      devices: outputs.flatMap((o) => o?.dispatchedDeviceIds ?? []).sort(),
      warnings: outputs.flatMap((o) => o?.warnings ?? []),
    });
  }
  return out;
}

async function executionsPerDevice(f: Fixture): Promise<Record<string, number>> {
  const rows = await withSystemDbAccessContext(() => db.select({ d: scriptExecutions.deviceId }).from(scriptExecutions).where(eq(scriptExecutions.scriptId, f.scriptId)));
  const out: Record<string, number> = {};
  for (const { d } of rows) out[d] = (out[d] ?? 0) + 1;
  return out;
}

/** Moves every quiet-period claim of the flow, and the trigger time of its runs, into the past, as if `minutes` had gone by. */
async function ageClaims(flowId: string, minutes: number): Promise<void> {
  // A tick here can run ahead of the clock; a claim never starts later than it was made.
  await withSystemDbAccessContext(() => db.execute(sql`
    UPDATE flow_runs SET trigger_payload = jsonb_set(trigger_payload, '{firedAt}',
      to_jsonb(to_char((LEAST((trigger_payload->>'firedAt')::timestamptz, created_at) - ${minutes} * interval '1 minute') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
    WHERE flow_id = ${flowId}`));
  const redis = getTestRedis();
  for (const key of await redis.keys(`flow-quiet:${flowId}:*`)) {
    const value = (await redis.get(key))!;
    const sep = value.indexOf('|');
    await redis.set(key, `${Number(value.slice(0, sep)) - minutes * 60_000}${value.slice(sep)}`, 'KEEPTTL');
  }
}

describe('a flow with several triggers (#13824 B2a, real Postgres and Redis)', () => {
  beforeEach(() => __setReviewedGroupsExecuteForTest(true));

  runDb('a v2 flow with a schedule and an event trigger runs from both with one run per device per quiet period', async () => {
    const f = await fixture();
    const [arrived, other] = [await device(f, 'pc-1'), await device(f, 'pc-2')];
    const groupId = await staticGroup(f, [arrived, other]);
    const flowId = await enabledFlow(f, v2([everyMinute, online], [
      fix(f, { deviceIds: ['{{trigger.device.id}}'] }, { id: 'arrival', when: "trigger.kind == 'event'" }),
      fix(f, inGroup(groupId), { id: 'sweep', when: "trigger.kind == 'schedule'" }),
    ]), ['arrival', 'sweep']);

    // The PC comes online, reconnects twice, and then the schedule slot arrives.
    for (let i = 0; i < 3; i += 1) await handleFlowEventTrigger(cameOnline(f, arrived));
    await processFlowScheduleTick(minutesFromNow(2));
    const runs = await drain(flowId);
    expect(runs.map((r) => [r.kind, r.status, r.devices]), JSON.stringify(runs)).toEqual([
      ['event', 'completed', [arrived]],
      ['schedule', 'completed', [other]],
    ]);
    expect(runs[0]!.payload).toMatchObject({ id: T_ONLINE });
    expect(runs[1]!.payload).toMatchObject({ id: T_MINUTE });
    expect(runs[1]!.warnings.join()).toContain('1 device left out');
    expect(await executionsPerDevice(f)).toEqual({ [arrived]: 1, [other]: 1 });

    // Either trigger covers the other: pc-2 comes online after the sweep ran it.
    await handleFlowEventTrigger(cameOnline(f, other));
    expect(await runsOf(flowId)).toHaveLength(2);

    // Past the period, both run again.
    await ageClaims(flowId, 61);
    await processFlowScheduleTick(minutesFromNow(4));
    expect((await drain(flowId))[2]!.devices).toEqual([arrived, other].sort());
    expect(await executionsPerDevice(f)).toEqual({ [arrived]: 2, [other]: 2 });
  });

  runDb('one run per device and period also when the claims in Redis are gone', async () => {
    const f = await fixture();
    const [arrived, swept, fresh] = [await device(f, 'pc-1'), await device(f, 'pc-2'), await device(f, 'pc-3')];
    const groupId = await staticGroup(f, [arrived, swept]);
    const flowId = await enabledFlow(f, v2([everyMinute, online], [
      fix(f, { deviceIds: ['{{trigger.device.id}}'] }, { id: 'arrival', when: "trigger.kind == 'event'" }),
      fix(f, inGroup(groupId), { id: 'sweep', when: "trigger.kind == 'schedule'" }),
    ]), ['arrival', 'sweep']);
    const forget = async () => {
      const keys = await getTestRedis().keys(`flow-quiet:${flowId}:*`);
      if (keys.length > 0) await getTestRedis().del(...keys);
    };
    await handleFlowEventTrigger(cameOnline(f, arrived));
    await forget();
    // Its run is still queued, then finished: the device is covered either way.
    await handleFlowEventTrigger(cameOnline(f, arrived));
    await drain(flowId);
    await forget();
    await handleFlowEventTrigger(cameOnline(f, arrived));
    expect(await runsOf(flowId)).toHaveLength(1);

    // The schedule leaves it out, and the device the schedule ran is covered for the event.
    await processFlowScheduleTick(minutesFromNow(2));
    expect((await drain(flowId))[1]!.devices).toEqual([swept]);
    await forget();
    await handleFlowEventTrigger(cameOnline(f, swept));
    expect(await runsOf(flowId)).toHaveLength(2);
    expect(await executionsPerDevice(f)).toEqual({ [arrived]: 1, [swept]: 1 });

    // A device no run had, and one whose period is over, run.
    await handleFlowEventTrigger(cameOnline(f, fresh));
    await ageClaims(flowId, 61);
    await forget();
    await drain(flowId);
    await handleFlowEventTrigger(cameOnline(f, arrived));
    expect(await runsOf(flowId)).toHaveLength(4);
  });

  runDb('a run has only the devices its steps acted on', async () => {
    const f = await fixture();
    const [read, sent, leftOut, sending, unknown] = [
      await device(f, 'pc-1'), await device(f, 'pc-2'), await device(f, 'pc-3'), await device(f, 'pc-4'), await device(f, 'pc-5'),
    ];
    const flowId = await enabledFlow(f, v2([everyMinute], [fix(f, inGroup(await staticGroup(f, [sent])))]), ['fix']);
    await processFlowScheduleTick(minutesFromNow(2));
    await drain(flowId);
    const [run] = await runsOf(flowId);
    const step = (over: Partial<typeof flowRunSteps.$inferInsert>): typeof flowRunSteps.$inferInsert => ({
      runId: run!.id, orgId: f.orgId, stepId: `s-${randomUUID().slice(0, 8)}`, tool: 'get_device_details', toolSource: 'core',
      tier: 1, status: 'completed', startedAt: new Date(), finishedAt: over.status === 'running' ? null : new Date(), ...over,
    });
    await withSystemDbAccessContext(() => db.insert(flowRunSteps).values([
      step({ renderedInput: { deviceId: read } }),
      step({ tool: 'resolve_targets', toolSource: 'builtin', output: { dispatchedDeviceIds: [read] } }),
      // Every device of this one was covered: its input still names them.
      step({ tool: 'run_script_on_targets', toolSource: 'builtin', tier: 3, renderedInput: { deviceIds: [leftOut] }, output: { dispatchedDeviceIds: [] } }),
      // An approved one that is being sent: the list was frozen for its approval.
      step({ tool: 'run_script_on_targets', toolSource: 'builtin', tier: 3, status: 'running', renderedInput: { deviceIds: [sending] } }),
      step({ tool: 'run_script', tier: 3, status: 'unknown_outcome', errorCode: 'unknown_outcome', renderedInput: { deviceIds: [unknown] } }),
    ]));
    const holds = await withSystemDbAccessContext(() => flowRunsHoldingDevices({
      flowId, orgId: f.orgId, excludeToken: 'another-run', deviceIds: [read, sent, leftOut, sending, unknown],
      since: minutesFromNow(-60), activeSince: minutesFromNow(-60),
    }));
    expect(new Set(holds.map((hold) => hold.deviceId))).toEqual(new Set([sent, sending, unknown]));
  });

  runDb('a device whose run has not ended stays covered after the period', async () => {
    const f = await fixture();
    const pc = await device(f, 'pc-1');
    const flowId = await enabledFlow(f, v2([online], [fix(f, { deviceIds: ['{{trigger.device.id}}'] })], 1), ['fix']);
    await handleFlowEventTrigger(cameOnline(f, pc));
    await ageClaims(flowId, 5);
    await handleFlowEventTrigger(cameOnline(f, pc)); // the first run is still queued
    expect(await runsOf(flowId)).toHaveLength(1);
    await drain(flowId);
    await handleFlowEventTrigger(cameOnline(f, pc));
    expect(await runsOf(flowId)).toHaveLength(2);
  });

  runDb('for a step that targets a group, an event-started run and a schedule-started run reach the same devices', async () => {
    const f = await fixture();
    const admitted = [await device(f, 'pos-1'), await device(f, 'pos-2')];
    const proposed = await device(f, 'pos-3');
    const groupId = await reviewedGroup(f, admitted, [proposed]);
    // Quiet period 0, so neither run hides a device from the other.
    const flowId = await enabledFlow(f, v2([everyMinute, online], [fix(f, inGroup(groupId))], 0), []);
    // Parked for approval: the frozen device list is what each run would reach.
    await handleFlowEventTrigger(cameOnline(f, proposed));
    await processFlowScheduleTick(minutesFromNow(2));
    const reached: string[][] = [];
    for (const run of await runsOf(flowId)) {
      await processFlowRunJob({ id: `it-${randomUUID()}`, name: 'flow-run-slice', data: { runId: run.id } } as unknown as Job<FlowRunJobData>);
      const [step] = await withSystemDbAccessContext(() => db.select().from(flowRunSteps).where(eq(flowRunSteps.runId, run.id)));
      reached.push((step!.renderedInput as { deviceIds: string[] }).deviceIds);
    }
    expect(reached).toEqual([[...admitted].sort(), [...admitted].sort()]);
  });

  runDb('each schedule trigger keeps its own cursor, and a v1 flow keeps the plain key', async () => {
    const f = await fixture();
    const groupId = await staticGroup(f, [await device(f, 'pc-1')]);
    const flowId = await enabledFlow(f, v2([everyMinute, hourly], [fix(f, inGroup(groupId))]), ['fix']);
    const v1Id = await enabledFlow(f, {
      version: 1, name: 'One trigger', trigger: { type: 'schedule', cron: '* * * * *', timezone: 'UTC' }, inputs: [], steps: [fix(f, inGroup(groupId))],
    }, ['fix']);
    const cursor = async () => JSON.parse((await flowRowOf(flowId)).scheduleLastOccurrenceKey!) as Record<string, string>;
    const atEnable = await cursor();
    expect(Object.keys(atEnable).sort()).toEqual([T_MINUTE, T_HOURLY].sort());

    const inAnHour = new Date(Math.floor(Date.now() / 3_600_000) * 3_600_000 + 3_600_000 + 90_000); // :01:30 of the next hour
    await processFlowScheduleTick(inAnHour);
    const after = await cursor();
    const minute = new Date(inAnHour.getTime() - 30_000).toISOString().slice(0, 16);
    expect(after).toEqual({ [T_MINUTE]: `${minute}@UTC`, [T_HOURLY]: `${minute.slice(0, 14)}00@UTC` });
    expect((await runsOf(flowId)).map((r) => r.dedupeKey).sort()).toEqual([
      `schedule:${T_MINUTE}:${after[T_MINUTE]}`, `schedule:${T_HOURLY}:${after[T_HOURLY]}`,
    ].sort());

    await processFlowScheduleTick(new Date(inAnHour.getTime() + 60_000));
    expect((await cursor())[T_HOURLY]).toBe(after[T_HOURLY]);
    expect(await runsOf(flowId)).toHaveLength(3);

    expect((await flowRowOf(v1Id)).scheduleLastOccurrenceKey).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d@UTC$/);
    expect((await runsOf(v1Id)).every((r) => /^schedule:\d{4}-/.test(r.dedupeKey))).toBe(true);
  });

  runDb('a webhook payload can narrow the run to devices already in a step\'s target and never widen it', async () => {
    const f = await fixture();
    const [a, b, outside] = [await device(f, 'pc-1'), await device(f, 'pc-2'), await device(f, 'pc-3')];
    const groupId = await staticGroup(f, [a, b]);
    const secret = `bwh_${'s'.repeat(43)}`;
    const webhook = { id: T_ONLINE, kind: 'webhook', auth: 'hmac', devicePath: 'body.devices' };
    const flowId = await enabledFlow(f, v2([hourly, webhook], [fix(f, inGroup(groupId))], 0), [], secret);
    /** Sends a signed delivery; gives the devices its run would reach (a webhook run always parks). */
    const deliver = async (body: unknown): Promise<string[]> => {
      const rawBody = JSON.stringify(body);
      const ts = String(Math.floor(Date.now() / 1000));
      const sig = createHmac('sha256', secret).update(`${ts}.${rawBody}`).digest('hex');
      const answer = await ingestFlowWebhook({
        flowId, rawBody, receivedAt: new Date(), clientIp: '198.51.100.7',
        headers: new Headers({ 'content-type': 'application/json', 'x-breeze-timestamp': ts, 'x-breeze-signature': `sha256=${sig}` }),
      });
      expect(answer).toMatchObject({ http: 202 });
      const { runId } = answer.body as { runId: string };
      // One run at a time per flow and org: end it so the next delivery's run gets the slot.
      await processFlowRunJob({ id: `it-${randomUUID()}`, name: 'flow-run-slice', data: { runId } } as unknown as Job<FlowRunJobData>);
      const [step] = await withSystemDbAccessContext(() => db.select().from(flowRunSteps).where(eq(flowRunSteps.runId, runId)));
      if (step!.status === 'completed') return (step!.output as { dispatchedDeviceIds: string[] }).dispatchedDeviceIds;
      return (step!.renderedInput as { deviceIds: string[] }).deviceIds;
    };
    expect(await deliver({ n: 1, devices: [b, outside] })).toEqual([b]);
    expect(await deliver({ n: 2, devices: outside })).toEqual([]);
    expect(await deliver({ n: 3 })).toEqual([a, b].sort());
  });

  runDb('event discovery finds v1 and v2 flows, by event type; a v1 flow runs for every event', async () => {
    const f = await fixture();
    const pc = await device(f, 'pc-1');
    const steps = [fix(f, { deviceIds: ['{{trigger.device.id}}'] })];
    const v2Id = await enabledFlow(f, v2([hourly, online], steps), []);
    const v2Other = await enabledFlow(f, v2([{ ...online, eventType: 'device.offline' }], steps), []);
    const v1Id = await enabledFlow(f, { version: 1, name: 'V1', trigger: { type: 'event', event: 'device.online', filter: {} }, inputs: [], steps }, []);
    await handleFlowEventTrigger(cameOnline(f, pc));
    await handleFlowEventTrigger(cameOnline(f, pc));
    expect(await runsOf(v2Id)).toHaveLength(1);
    expect(await runsOf(v2Other)).toHaveLength(0);
    expect(await runsOf(v1Id)).toHaveLength(2);
    expect(await getTestRedis().keys(`flow-*:${v1Id}:*`)).toEqual([]);
  });

  runDb('published v1 versions are untouched when the flow moves to several triggers', async () => {
    const f = await fixture();
    const steps = [fix(f, { deviceIds: ['{{trigger.device.id}}'] })];
    const v1 = { version: 1, name: 'V1', trigger: { type: 'event', event: 'device.online', filter: {} }, inputs: [], steps };
    const flowId = await enabledFlow(f, v1, []);
    const published = () => withSystemDbAccessContext(() => db.select().from(flowVersions).where(eq(flowVersions.flowId, flowId)).orderBy(asc(flowVersions.publicationSeq)));
    const [before] = await published();

    expect(await inCaller(f, () => disableFlow(authFor(f), flowId))).toMatchObject({ ok: true });
    const { id: _minted, ...unnamed } = everyMinute;
    const saved = await inCaller(f, () => saveDraftFlow(authFor(f), { flowId, expectedVersion: 1, document: v2([unnamed, online], steps) }));
    if (!saved.saved) throw new Error(JSON.stringify(saved));
    const definition = saved.flow.definition as { triggers: Array<{ id: string }> };
    // Neither id is this flow's own yet, so the server chose both.
    for (const t of definition.triggers) expect([T_MINUTE, T_ONLINE]).not.toContain(t.id);
    expect(await inCaller(f, () => enableFlow(authFor(f), flowId, { expectedVersion: 2, preApprovedStepIds: [] }))).toMatchObject({ ok: true });

    const rows = await published();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toEqual(before);
    expect(rows[1]!.definition).toEqual(definition);
  });

  runDb('the flow list and the on-demand lane read either version', async () => {
    const f = await fixture();
    const step = { id: 'look', tool: 'set', input: { values: { a: 1 } }, ...STEP };
    const v1Manual = { version: 1, name: 'V1 manual', trigger: { type: 'manual' }, inputs: [], steps: [step] };
    const ids = {
      [await enabledFlow(f, v1Manual, [])]: ['manual'],
      [await enabledFlow(f, v2([], [step]), [])]: ['manual'],
      [await enabledFlow(f, v2([hourly, online], [step]), [])]: ['schedule', 'event'],
    };
    const { flows: listed } = await inCaller(f, () => listFlows(authFor(f), {}));
    expect(Object.fromEntries(listed.map((l) => [l.id, l.triggerTypes]))).toEqual(ids);
    const onDemand = Object.entries(ids).filter(([, kinds]) => kinds[0] === 'manual').map(([id]) => id);
    expect((await knownFlowSlugs(f.orgId, listed.map((l) => l.slug))).sort())
      .toEqual(listed.filter((l) => onDemand.includes(l.id)).map((l) => l.slug).sort());
  });
});
