/**
 * #13824 B1b (#13838, contract C10) — a configuration-policy automation item
 * runs from every trigger in its list, against real Postgres and Redis.
 *
 * Driven through the worker's own entry points: the schedule scan, the
 * config-policy schedule stage and the event fan-out (`handleAutomationEvent`).
 * Mocked: BullMQ (the queue records each add with its job id), Redis
 * availability for the event entry point, and the event bus publish. Redis
 * itself is real (the quiet period and the event rate limit live there). All
 * tenants are synthetic.
 */
import './setup';
import { processAtScanTime } from './scheduleClock';

import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { queueAdds } = vi.hoisted(() => ({
  queueAdds: [] as Array<{ name: string; data: Record<string, unknown>; jobId: string | undefined }>,
}));
vi.mock('bullmq', async (importOriginal) => ({
  ...(await importOriginal<typeof import('bullmq')>()),
  Queue: class {
    getJob = async () => undefined;
    add = async (name: string, data: Record<string, unknown>, opts?: { jobId?: string }) => {
      queueAdds.push({ name, data, jobId: opts?.jobId });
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

import { runOutsideDbContext, withDbAccessContext, withSystemDbAccessContext, type DbAccessContext } from '../../db';
import {
  automationRuns,
  configPolicyAssignments,
  configPolicyAutomations,
  configPolicyAutomationTriggers,
  configPolicyFeatureLinks,
  configurationPolicies,
} from '../../db/schema';
import { __testOnly, handleAutomationEvent } from '../../jobs/automationWorker';
import { recordConfigPolicyAutomationRun } from '../../services/automationRuntime';
import { readTriggerCounters } from '../../services/automationQuietPeriod';
import { listConfigPolicyAutomationRuns, type ConfigPolicyRunReader } from '../../services/configPolicyAutomationRuns';
import type { BreezeEvent } from '../../services/eventBus';
import { __setReviewedGroupsExecuteForTest } from '../../services/executionGroupMembers';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb, getTestRedis } from './setup';

const { processScanSchedules, processTriggerConfigPolicySchedule } = __testOnly;

// The current minute: the schedule stage accepts a scan time only near now.
const SCAN_DATE = new Date(Math.floor(Date.now() / 60_000) * 60_000);
const SLOT_KEY = SCAN_DATE.toISOString().slice(0, 16).replace(/[-T:]/g, '');

type TriggerSeed =
  | { kind: 'schedule'; cron: string; timezone?: string }
  | { kind: 'event'; eventType: string };

interface Seeded {
  orgId: string;
  siteId: string;
  policyId: string;
  automationId: string;
  itemKey: string;
  triggerKeys: string[];
  deviceIds: string[];
}

const sys = <T>(fn: () => Promise<T>) => withSystemDbAccessContext(fn);

/**
 * One organization-assigned policy with one automation item. The item's legacy
 * columns describe its first trigger, as the save path writes them.
 */
async function seed(opts: {
  triggers: TriggerSeed[];
  quietPeriodMinutes?: number;
  devices?: number;
}): Promise<Seeded> {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const deviceIds: string[] = [];
  for (let i = 0; i < (opts.devices ?? 1); i++) {
    deviceIds.push((await createDevice({ orgId: org.id, siteId: site!.id, hostname: `multi-${i}-${randomUUID().slice(0, 6)}` })).id);
  }
  return sys(async () => {
    const db = getTestDb();
    const [policy] = await db.insert(configurationPolicies)
      .values({ orgId: org.id, name: `Multi ${randomUUID()}` })
      .returning({ id: configurationPolicies.id });
    const [link] = await db.insert(configPolicyFeatureLinks)
      .values({ configPolicyId: policy!.id, featureType: 'automation' })
      .returning({ id: configPolicyFeatureLinks.id });
    const first = opts.triggers[0];
    const [automation] = await db.insert(configPolicyAutomations).values({
      featureLinkId: link!.id,
      name: 'Multi-trigger item',
      enabled: true,
      triggerType: first ? first.kind : 'manual',
      cronExpression: first?.kind === 'schedule' ? first.cron : null,
      timezone: first?.kind === 'schedule' ? first.timezone ?? 'UTC' : 'UTC',
      eventType: first?.kind === 'event' ? first.eventType : null,
      quietPeriodMinutes: opts.quietPeriodMinutes ?? 0,
      actions: [{ type: 'execute_command', command: 'synthetic-13838' }],
      sortOrder: 0,
    }).returning({ id: configPolicyAutomations.id, itemKey: configPolicyAutomations.itemKey });
    const triggerKeys: string[] = [];
    for (const [index, trigger] of opts.triggers.entries()) {
      const triggerKey = randomUUID();
      triggerKeys.push(triggerKey);
      await db.insert(configPolicyAutomationTriggers).values({
        automationId: automation!.id,
        featureLinkId: link!.id,
        triggerKey,
        kind: trigger.kind,
        cronExpression: trigger.kind === 'schedule' ? trigger.cron : null,
        timezone: trigger.kind === 'schedule' ? trigger.timezone ?? 'UTC' : null,
        eventType: trigger.kind === 'event' ? trigger.eventType : null,
        sortOrder: index,
      });
    }
    await db.insert(configPolicyAssignments)
      .values({ configPolicyId: policy!.id, level: 'organization', targetId: org.id, priority: 0 });
    return {
      orgId: org.id,
      siteId: site!.id,
      policyId: policy!.id,
      automationId: automation!.id,
      itemKey: automation!.itemKey,
      triggerKeys,
      deviceIds,
    };
  });
}

/** The scan of one tick at SCAN_DATE: the config-policy slot jobs it queued for this automation. */
async function scan(automationId: string) {
  queueAdds.length = 0;
  await processAtScanTime((d: { scanAt: string }) => sys(() => processScanSchedules(d.scanAt)), { scanAt: SCAN_DATE.toISOString() });
  return queueAdds.filter((add) => add.name === 'trigger-config-policy-schedule' && add.data.configPolicyAutomationId === automationId);
}

/** The schedule stage for one queued slot job (or a hand-built one), with the clock at the slot. */
async function runSlot(data: Record<string, unknown>) {
  return processAtScanTime(
    (d: Record<string, unknown> & { scanAt: string }) => sys(() => processTriggerConfigPolicySchedule(d as never)),
    { ...data, scanAt: SCAN_DATE.toISOString(), slotKey: SLOT_KEY } as Record<string, unknown> & { scanAt: string },
  );
}

/** A slot job as the scan before #13838 queued it: no trigger key. */
function legacySlotJob(s: Seeded): Record<string, unknown> {
  return {
    type: 'trigger-config-policy-schedule',
    configPolicyAutomationId: s.automationId,
    configPolicyAutomationName: 'Multi-trigger item',
    assignmentTargets: [{ level: 'organization', targetId: s.orgId }],
    policyId: s.policyId,
    policyName: 'p',
    configPolicyId: s.policyId,
  };
}

/** Logs of a run as stored, flattened to text. */
const logText = (run: { logs: unknown }) => JSON.stringify(run.logs ?? []);

async function deliver(orgId: string, deviceId: string, type = 'device.online', eventId: string = randomUUID()): Promise<string> {
  const event = {
    id: eventId, type, orgId, source: 'test', priority: 'normal',
    payload: { deviceId }, metadata: { timestamp: new Date().toISOString() },
  } as unknown as BreezeEvent;
  await runOutsideDbContext(() => handleAutomationEvent(event));
  return event.id;
}

async function runsOf(policyId: string) {
  return sys(() => getTestDb().select().from(automationRuns)
    .where(and(eq(automationRuns.configPolicyId, policyId)))
    .orderBy(automationRuns.startedAt));
}

const executeJobs = () => queueAdds.filter((add) => add.name === 'execute-config-policy-run');

beforeEach(() => {
  queueAdds.length = 0;
  __setReviewedGroupsExecuteForTest(null);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('config-policy automation with several triggers (#13838 Task 1)', () => {
  it('two schedule triggers enqueue two slot jobs with distinct BullMQ job ids and occurrence keys', async () => {
    const s = await seed({ triggers: [
      { kind: 'schedule', cron: '* * * * *' },
      { kind: 'schedule', cron: '*/1 * * * *' },
    ] });

    const slotJobs = await scan(s.automationId);
    expect(slotJobs).toHaveLength(2);
    expect(slotJobs.map((job) => job.data.triggerKey).sort()).toEqual([...s.triggerKeys].sort());
    expect(new Set(slotJobs.map((job) => job.jobId)).size).toBe(2);
    for (const job of slotJobs) expect(job.jobId).toContain(String(job.data.triggerKey));

    queueAdds.length = 0;
    for (const job of slotJobs) await runSlot(job.data);
    const runs = await runsOf(s.policyId);
    expect(runs.map((run) => run.occurrenceKey).sort()).toEqual(
      s.triggerKeys.map((key) => `${s.itemKey}:${key}:schedule:${SLOT_KEY}`).sort(),
    );
    const execute = executeJobs();
    expect(execute).toHaveLength(2);
    expect(new Set(execute.map((job) => job.jobId)).size).toBe(2);
  });

  it('a slot job queued with the legacy occurrence prefix still runs once', async () => {
    const s = await seed({ triggers: [{ kind: 'schedule', cron: '* * * * *' }] });

    await runSlot(legacySlotJob(s));
    await runSlot(legacySlotJob(s));

    const runs = await runsOf(s.policyId);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.occurrenceKey).toBe(`${s.automationId}:schedule:${SLOT_KEY}`);
    expect(runs[0]!.triggerKind).toBe('schedule');
    expect(runs[0]!.triggerKey).toBe(s.triggerKeys[0]);
  });

  it('an event trigger and a schedule trigger on one item both run', async () => {
    const s = await seed({ triggers: [
      { kind: 'schedule', cron: '* * * * *' },
      { kind: 'event', eventType: 'device.online' },
    ] });

    const eventId = await deliver(s.orgId, s.deviceIds[0]!);
    const [slotJob] = await scan(s.automationId);
    await runSlot(slotJob!.data);

    const runs = await runsOf(s.policyId);
    expect(runs.map((run) => run.occurrenceKey).sort()).toEqual([
      `${s.itemKey}:${s.triggerKeys[0]}:schedule:${SLOT_KEY}`,
      `${s.itemKey}:${s.triggerKeys[1]}:event:${s.deviceIds[0]}:${eventId}`,
    ].sort());
  });

  it('every run records trigger_kind and trigger_key, skipped runs included', async () => {
    const s = await seed({ triggers: [
      { kind: 'schedule', cron: '* * * * *' },
      { kind: 'event', eventType: 'device.online' },
    ] });
    await deliver(s.orgId, s.deviceIds[0]!);
    const [slotJob] = await scan(s.automationId);
    await runSlot(slotJob!.data);

    // A policy whose assignment resolves to no device: the slot writes a skipped run.
    const empty = await seed({ triggers: [{ kind: 'schedule', cron: '* * * * *' }], devices: 0 });
    const [emptyJob] = await scan(empty.automationId);
    await runSlot(emptyJob!.data);

    const runs = [...await runsOf(s.policyId), ...await runsOf(empty.policyId)];
    expect(runs).toHaveLength(3);
    const byKey = new Map(runs.map((run) => [run.triggerKey, run]));
    expect(byKey.get(s.triggerKeys[0]!)?.triggerKind).toBe('schedule');
    expect(byKey.get(s.triggerKeys[1]!)?.triggerKind).toBe('event');
    expect(byKey.get(empty.triggerKeys[0]!)?.triggerKind).toBe('schedule');
    expect(byKey.get(empty.triggerKeys[0]!)?.status).toBe('skipped');
  });

  it('a removed trigger stops firing after the save', async () => {
    const s = await seed({ triggers: [
      { kind: 'schedule', cron: '* * * * *' },
      { kind: 'schedule', cron: '*/1 * * * *' },
    ] });
    const before = await scan(s.automationId);
    const removedJob = before.find((job) => job.data.triggerKey === s.triggerKeys[1])!;

    await sys(() => getTestDb().delete(configPolicyAutomationTriggers)
      .where(eq(configPolicyAutomationTriggers.triggerKey, s.triggerKeys[1]!)));

    const after = await scan(s.automationId);
    expect(after.map((job) => job.data.triggerKey)).toEqual([s.triggerKeys[0]]);

    // A job queued before the save for the removed trigger runs nothing.
    const result = await runSlot(removedJob.data);
    expect(result).toEqual({ skipped: 'trigger_not_found' });
    expect(await runsOf(s.policyId)).toHaveLength(0);
  });

  it('an item saved by older code (no trigger rows) still runs its legacy single trigger', async () => {
    const s = await seed({ triggers: [{ kind: 'schedule', cron: '* * * * *' }] });
    await sys(() => getTestDb().execute(sql`DELETE FROM config_policy_automation_triggers WHERE automation_id = ${s.automationId}`));

    const slotJobs = await scan(s.automationId);
    expect(slotJobs).toHaveLength(1);
    // The legacy trigger's key is the item's own key (readItemTriggers).
    expect(slotJobs[0]!.data.triggerKey).toBe(s.itemKey);
    await runSlot(slotJobs[0]!.data);
    const runs = await runsOf(s.policyId);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.triggerKey).toBe(s.itemKey);
  });
});

/** A reviewed group of the seeded organization: a rule on a device-reported field; only `admitted` devices run. */
async function reviewedGroup(s: Seeded, admitted: string[], proposed: string[]): Promise<string> {
  const rule = { operator: 'AND', conditions: [{ field: 'hostname', operator: 'contains', value: 'multi' }] };
  return sys(async () => {
    const db = getTestDb();
    const [group] = await db.execute<{ id: string }>(sql`
      INSERT INTO device_groups (org_id, site_id, name, type, filter_conditions, filter_fields_used)
      VALUES (${s.orgId}, ${s.siteId}, ${`r-${randomUUID().slice(0, 8)}`}, 'dynamic', ${JSON.stringify(rule)}::jsonb, '{hostname}'::text[]) RETURNING id`);
    for (const d of [...admitted, ...proposed]) {
      await db.execute(sql`
        INSERT INTO device_group_memberships (device_id, group_id, org_id, added_by) VALUES (${d}, ${group!.id}, ${s.orgId}, 'dynamic_rule')`);
    }
    for (const d of admitted) {
      await db.execute(sql`
        INSERT INTO device_group_admissions (group_id, device_id, org_id, state, group_revision) VALUES (${group!.id}, ${d}, ${s.orgId}, 'admitted', 1)`);
    }
    return group!.id;
  });
}

function orgReader(orgId: string): ConfigPolicyRunReader {
  return {
    scope: 'organization',
    partnerId: null,
    partnerOrgAccess: null,
    accessibleOrgIds: [orgId],
    orgCondition: (col) => eq(col, orgId),
  };
}

function orgContext(orgId: string): DbAccessContext {
  return { scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: null, userId: null };
}

describe('de-duplication and limits (#13838 Task 2)', () => {
  it('a device that came online at 06:10 runs from the event; the 06:15 slot counts it as covered', async () => {
    const s = await seed({
      triggers: [{ kind: 'schedule', cron: '* * * * *' }, { kind: 'event', eventType: 'device.online' }],
      quietPeriodMinutes: 60,
      devices: 2,
    });
    const [d1, d2] = s.deviceIds as [string, string];

    await deliver(s.orgId, d1);
    const [eventRun] = await runsOf(s.policyId);
    expect(eventRun!.targetDeviceIds).toEqual([d1]);

    const [slotJob] = await scan(s.automationId);
    await runSlot(slotJob!.data);
    const slotRun = (await runsOf(s.policyId)).find((run) => run.triggerKey === s.triggerKeys[0]);
    expect(slotRun!.status).toBe('running');
    expect(slotRun!.targetDeviceIds).toEqual([d2]);
    expect(logText(slotRun!)).toContain(eventRun!.id);
    expect(await readTriggerCounters([s.triggerKeys[0]!])).toEqual([
      expect.objectContaining({ triggerKey: s.triggerKeys[0], covered: 1, dropped: 0 }),
    ]);
  });

  it('fifty reconnects in an hour give one run with a 60-minute period', async () => {
    const s = await seed({ triggers: [{ kind: 'event', eventType: 'device.online' }], quietPeriodMinutes: 60 });
    for (let i = 0; i < 50; i++) await deliver(s.orgId, s.deviceIds[0]!);
    expect(await runsOf(s.policyId)).toHaveLength(1);
    expect(await readTriggerCounters([s.triggerKeys[0]!])).toEqual([
      expect.objectContaining({ triggerKey: s.triggerKeys[0], covered: 49, dropped: 0 }),
    ]);
  });

  it('a slot whose every device is covered writes skipped/all_devices_covered naming the covering runs', async () => {
    const s = await seed({
      triggers: [{ kind: 'schedule', cron: '* * * * *' }, { kind: 'event', eventType: 'device.online' }],
      quietPeriodMinutes: 60,
    });
    await deliver(s.orgId, s.deviceIds[0]!);
    const [eventRun] = await runsOf(s.policyId);

    const [slotJob] = await scan(s.automationId);
    queueAdds.length = 0;
    expect(await runSlot(slotJob!.data)).toEqual({ skipped: 'all_devices_covered' });
    const slotRows = (await runsOf(s.policyId)).filter((run) => run.triggerKey === s.triggerKeys[0]);
    expect(slotRows).toHaveLength(1);
    expect(slotRows[0]!.status).toBe('skipped');
    expect(slotRows[0]!.skipReason).toBe('all_devices_covered');
    expect(slotRows[0]!.triggerKind).toBe('schedule');
    expect(logText(slotRows[0]!)).toContain(eventRun!.id);
    expect(executeJobs()).toHaveLength(0);
  });

  it('an old replica and a new replica during the deploy never both run one slot', async () => {
    // An older replica ran the slot under the legacy key; the new code's job for the same slot runs nothing.
    const first = await seed({ triggers: [{ kind: 'schedule', cron: '* * * * *' }] });
    const [row] = await sys(() => getTestDb().select().from(configPolicyAutomations)
      .where(eq(configPolicyAutomations.id, first.automationId)));
    await sys(() => recordConfigPolicyAutomationRun({
      automation: row!,
      configPolicyId: first.policyId,
      targetDeviceIds: first.deviceIds,
      triggeredBy: `schedule:${SLOT_KEY}`,
      occurrenceKey: `${first.automationId}:schedule:${SLOT_KEY}`,
    }));
    const [newJob] = await scan(first.automationId);
    expect(await runSlot(newJob!.data)).toEqual({ skipped: 'occurrence_ran_under_legacy_key' });
    expect(await runsOf(first.policyId)).toHaveLength(1);

    // The new code ran the slot; a job queued by the older scan for the same slot runs nothing either.
    const second = await seed({ triggers: [{ kind: 'schedule', cron: '* * * * *' }] });
    const [secondJob] = await scan(second.automationId);
    await runSlot(secondJob!.data);
    expect(await runSlot(legacySlotJob(second))).toEqual({ skipped: 'occurrence_ran_under_trigger_key' });
    expect(await runsOf(second.policyId)).toHaveLength(1);
  });

  it('quiet period 0 runs every occurrence', async () => {
    const s = await seed({
      triggers: [{ kind: 'schedule', cron: '* * * * *' }, { kind: 'event', eventType: 'device.online' }],
      quietPeriodMinutes: 0,
    });
    await deliver(s.orgId, s.deviceIds[0]!);
    await deliver(s.orgId, s.deviceIds[0]!);
    const [slotJob] = await scan(s.automationId);
    await runSlot(slotJob!.data);
    const runs = await runsOf(s.policyId);
    expect(runs).toHaveLength(3);
    expect(runs.every((run) => run.status === 'running')).toBe(true);
  });

  it('the 61st event-started device run in a minute is dropped and counted', async () => {
    const s = await seed({ triggers: [{ kind: 'event', eventType: 'device.online' }], quietPeriodMinutes: 0 });
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(SCAN_DATE.getTime() + 5_000) });
    for (let i = 0; i < 61; i++) await deliver(s.orgId, s.deviceIds[0]!);
    vi.useRealTimers();
    expect(await runsOf(s.policyId)).toHaveLength(60);
    expect(await readTriggerCounters([s.triggerKeys[0]!], SCAN_DATE)).toEqual([
      expect.objectContaining({ triggerKey: s.triggerKeys[0], covered: 0, dropped: 1 }),
    ]);
  });

  it('covered and dropped counters appear in the item run list for 7 days', async () => {
    const s = await seed({ triggers: [{ kind: 'event', eventType: 'device.online' }], quietPeriodMinutes: 60 });
    await deliver(s.orgId, s.deviceIds[0]!);
    await deliver(s.orgId, s.deviceIds[0]!);
    const day = (offset: number) => new Date(Date.now() - offset * 86_400_000).toISOString().slice(0, 10);
    await getTestRedis().hincrby(`automation-trigger-counters:${s.triggerKeys[0]}:${day(6)}`, 'dropped', 4);
    await getTestRedis().hincrby(`automation-trigger-counters:${s.triggerKeys[0]}:${day(7)}`, 'dropped', 9);

    const result = await withDbAccessContext(orgContext(s.orgId), () =>
      listConfigPolicyAutomationRuns(orgReader(s.orgId), { policyId: s.policyId, itemKey: s.itemKey, limit: 25 }));
    if (result === 'invalid_cursor') throw new Error('unexpected cursor refusal');
    expect(result.triggerCounters).toEqual([
      { triggerKey: s.triggerKeys[0], day: day(0), covered: 1, dropped: 0 },
      { triggerKey: s.triggerKeys[0], day: day(6), covered: 0, dropped: 4 },
    ]);
  });

  it('an event for a device and the schedule slot resolve the same device set (reviewed group with admissions)', async () => {
    const s = await seed({
      triggers: [{ kind: 'schedule', cron: '* * * * *' }, { kind: 'event', eventType: 'device.online' }],
      quietPeriodMinutes: 0,
      devices: 3,
    });
    const [admitted, proposed, outside] = s.deviceIds as [string, string, string];
    const groupId = await reviewedGroup(s, [admitted], [proposed]);
    await sys(async () => {
      await getTestDb().delete(configPolicyAssignments).where(eq(configPolicyAssignments.configPolicyId, s.policyId));
      await getTestDb().insert(configPolicyAssignments)
        .values({ configPolicyId: s.policyId, level: 'device_group', targetId: groupId, priority: 0 });
    });

    for (const deviceId of s.deviceIds) await deliver(s.orgId, deviceId);
    const eventSet = (await runsOf(s.policyId)).filter((run) => run.status === 'running').flatMap((run) => run.targetDeviceIds ?? []);

    const [slotJob] = await scan(s.automationId);
    await sys(() => getTestDb().delete(automationRuns).where(eq(automationRuns.configPolicyId, s.policyId)));
    await runSlot({ ...slotJob!.data, assignmentTargets: [{ level: 'device_group', targetId: groupId }] });
    const slotSet = (await runsOf(s.policyId)).flatMap((run) => run.targetDeviceIds ?? []);

    expect(eventSet.sort()).toEqual([admitted]);
    expect(slotSet.sort()).toEqual(eventSet.sort());
    expect(slotSet).not.toContain(proposed);
    expect(slotSet).not.toContain(outside);
  });

  it('a replayed slot with a quiet period runs once, re-queues the same execute job and counts its covered devices once', async () => {
    const s = await seed({
      triggers: [{ kind: 'schedule', cron: '* * * * *' }, { kind: 'event', eventType: 'device.online' }],
      quietPeriodMinutes: 60,
      devices: 2,
    });
    await deliver(s.orgId, s.deviceIds[0]!);
    const [slotJob] = await scan(s.automationId);
    queueAdds.length = 0;
    await runSlot(slotJob!.data);
    await runSlot(slotJob!.data);

    const slotRuns = (await runsOf(s.policyId)).filter((run) => run.triggerKey === s.triggerKeys[0]);
    expect(slotRuns).toHaveLength(1);
    expect(slotRuns[0]!.targetDeviceIds).toEqual([s.deviceIds[1]]);
    const jobs = executeJobs();
    expect(jobs).toHaveLength(2);
    expect(jobs[1]!.jobId).toBe(jobs[0]!.jobId);
    expect(jobs[1]!.data.runId).toBe(slotRuns[0]!.id);
    expect(await readTriggerCounters([s.triggerKeys[0]!])).toEqual([
      expect.objectContaining({ covered: 1 }),
    ]);
  });

  it('a replayed all-covered slot keeps one skipped record and counts once', async () => {
    const s = await seed({
      triggers: [{ kind: 'schedule', cron: '* * * * *' }, { kind: 'event', eventType: 'device.online' }],
      quietPeriodMinutes: 60,
    });
    await deliver(s.orgId, s.deviceIds[0]!);
    const [slotJob] = await scan(s.automationId);
    await runSlot(slotJob!.data);
    await runSlot(slotJob!.data);
    expect((await runsOf(s.policyId)).filter((run) => run.triggerKey === s.triggerKeys[0])).toHaveLength(1);
    expect(await readTriggerCounters([s.triggerKeys[0]!])).toEqual([
      expect.objectContaining({ covered: 1 }),
    ]);
  });

  it('a redelivered event with a quiet period is its own run again, not covered by it', async () => {
    const s = await seed({ triggers: [{ kind: 'event', eventType: 'device.online' }], quietPeriodMinutes: 60 });
    const eventId = await deliver(s.orgId, s.deviceIds[0]!);
    queueAdds.length = 0;
    await deliver(s.orgId, s.deviceIds[0]!, 'device.online', eventId);
    const runs = await runsOf(s.policyId);
    expect(runs).toHaveLength(1);
    expect(executeJobs().map((job) => job.data.runId)).toEqual([runs[0]!.id]);
    expect(await readTriggerCounters([s.triggerKeys[0]!])).toEqual([]);
  });

  it('a dropped event gives its quiet-period claim back, so the next slot runs the device', async () => {
    const s = await seed({
      triggers: [{ kind: 'schedule', cron: '* * * * *' }, { kind: 'event', eventType: 'device.online' }],
      quietPeriodMinutes: 60,
      devices: 61,
    });
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(SCAN_DATE.getTime() + 5_000) });
    for (const deviceId of s.deviceIds) await deliver(s.orgId, deviceId);
    vi.useRealTimers();
    const eventRuns = await runsOf(s.policyId);
    expect(eventRuns).toHaveLength(60);
    const dropped = s.deviceIds.find((id) => !eventRuns.some((run) => run.targetDeviceIds?.includes(id)))!;
    expect(await getTestRedis().get(`automation-quiet:${s.policyId}:${s.itemKey}:${dropped}`)).toBeNull();

    const [slotJob] = await scan(s.automationId);
    await runSlot(slotJob!.data);
    const slotRun = (await runsOf(s.policyId)).find((run) => run.triggerKey === s.triggerKeys[0]);
    expect(slotRun!.targetDeviceIds).toEqual([dropped]);
  });

  it('an event already recorded is not dropped by a full rate bucket when it is redelivered', async () => {
    // A retry after the run row was written (for example, the execute enqueue failed) must queue that run.
    const s = await seed({ triggers: [{ kind: 'event', eventType: 'device.online' }], quietPeriodMinutes: 0 });
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(SCAN_DATE.getTime() + 5_000) });
    const firstEvent = await deliver(s.orgId, s.deviceIds[0]!);
    for (let i = 0; i < 60; i++) await deliver(s.orgId, s.deviceIds[0]!);
    queueAdds.length = 0;
    await deliver(s.orgId, s.deviceIds[0]!, 'device.online', firstEvent);
    vi.useRealTimers();
    const first = (await runsOf(s.policyId)).find((run) => run.occurrenceKey?.endsWith(`:${firstEvent}`));
    expect(executeJobs().map((job) => job.data.runId)).toEqual([first!.id]);
    expect(await readTriggerCounters([s.triggerKeys[0]!], SCAN_DATE)).toEqual([
      expect.objectContaining({ dropped: 1 }),
    ]);
  });

  it('an event an older replica already ran under the legacy key does not run again', async () => {
    const s = await seed({ triggers: [{ kind: 'event', eventType: 'device.online' }] });
    const eventId = randomUUID();
    const [row] = await sys(() => getTestDb().select().from(configPolicyAutomations)
      .where(eq(configPolicyAutomations.id, s.automationId)));
    await sys(() => recordConfigPolicyAutomationRun({
      automation: row!,
      configPolicyId: s.policyId,
      targetDeviceIds: [s.deviceIds[0]!],
      triggeredBy: 'config-policy-event:device.online',
      occurrenceKey: `${s.automationId}:event:${s.deviceIds[0]}:${eventId}`,
    }));
    queueAdds.length = 0;
    await deliver(s.orgId, s.deviceIds[0]!, 'device.online', eventId);
    expect(await runsOf(s.policyId)).toHaveLength(1);
    expect(executeJobs()).toHaveLength(0);
  });
});
