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

const { queueAdds, queueFaults } = vi.hoisted(() => ({
  queueAdds: [] as Array<{ name: string; data: Record<string, unknown>; jobId: string | undefined }>,
  /** Job names whose next add throws (the queue is unreachable). */
  queueFaults: new Set<string>(),
}));
vi.mock('bullmq', async (importOriginal) => ({
  ...(await importOriginal<typeof import('bullmq')>()),
  Queue: class {
    getJob = async () => undefined;
    add = async (name: string, data: Record<string, unknown>, opts?: { jobId?: string }) => {
      if (queueFaults.delete(name)) throw new Error(`queue unavailable (${name})`);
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
  devices,
} from '../../db/schema';
import { __testOnly, handleAutomationEvent } from '../../jobs/automationWorker';
import { recordConfigPolicyAutomationRun } from '../../services/automationRuntime';
import { configPolicyRunIdFor, readTriggerCounters } from '../../services/automationQuietPeriod';
import { listConfigPolicyAutomationRuns, type ConfigPolicyRunReader } from '../../services/configPolicyAutomationRuns';
import type { BreezeEvent } from '../../services/eventBus';
import { __setReviewedGroupsExecuteForTest } from '../../services/executionGroupMembers';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb, getTestRedis } from './setup';

const { processScanSchedules, processTriggerConfigPolicySchedule, processExecuteConfigPolicyRun } = __testOnly;

// The current minute: the schedule stage accepts a scan time only near now.
const SCAN_DATE = new Date(Math.floor(Date.now() / 60_000) * 60_000);
const SLOT_KEY = SCAN_DATE.toISOString().slice(0, 16).replace(/[-T:]/g, '');

type TriggerSeed =
  | { kind: 'schedule'; cron: string; timezone?: string }
  | { kind: 'event'; eventType: string };

interface Seeded {
  orgId: string;
  /** Each device's organization. */
  orgOf: Record<string, string>;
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
  /** A partner-wide policy over the partner; half of the devices are in a second organization. */
  partnerWide?: boolean;
}): Promise<Seeded> {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const places = [{ orgId: org.id, siteId: site!.id }];
  if (opts.partnerWide) {
    const second = await createOrganization({ partnerId: partner.id });
    places.push({ orgId: second.id, siteId: (await createSite({ orgId: second.id }))!.id });
  }
  const deviceIds: string[] = [];
  const orgOf: Record<string, string> = {};
  for (let i = 0; i < (opts.devices ?? 1); i++) {
    const place = places[i % places.length]!;
    const device = await createDevice({ ...place, hostname: `multi-${i}-${randomUUID().slice(0, 6)}` });
    deviceIds.push(device.id);
    orgOf[device.id] = place.orgId;
  }
  return sys(async () => {
    const db = getTestDb();
    const [policy] = await db.insert(configurationPolicies)
      .values({ ...(opts.partnerWide ? { partnerId: partner.id } : { orgId: org.id }), name: `Multi ${randomUUID()}` })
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
      .values({
        configPolicyId: policy!.id,
        ...(opts.partnerWide ? { level: 'partner' as const, targetId: partner.id } : { level: 'organization' as const, targetId: org.id }),
        priority: 0,
      });
    return {
      orgId: org.id,
      orgOf,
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

/**
 * A run row of the seeded item written the way the trigger stage writes one
 * (no quiet-period key), optionally claimed by an execute job that long ago.
 */
async function recordRun(s: Seeded, occurrenceKey: string, opts: { claimedSecondsAgo?: number } = {}): Promise<string> {
  const [row] = await sys(() => getTestDb().select().from(configPolicyAutomations)
    .where(eq(configPolicyAutomations.id, s.automationId)));
  const { runId } = await sys(() => recordConfigPolicyAutomationRun({
    automation: row!,
    configPolicyId: s.policyId,
    targetDeviceIds: s.deviceIds,
    triggeredBy: occurrenceKey.includes(':event:') ? 'config-policy-event:device.online' : `schedule:${SLOT_KEY}`,
    occurrenceKey,
  }));
  if (opts.claimedSecondsAgo !== undefined) {
    await sys(() => getTestDb().update(automationRuns).set({
      executionClaimedBy: 'execute-job-elsewhere',
      executionClaimedAt: sql`now() - make_interval(secs => ${opts.claimedSecondsAgo})`,
    }).where(eq(automationRuns.id, runId)));
  }
  return runId;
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
  queueFaults.clear();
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
    // For this release the legacy trigger (the one the legacy columns describe)
    // is queued in the v0.133.0 shape: no trigger key, the v0.133.0 job id.
    const [legacyJob] = slotJobs.filter((job) => !('triggerKey' in job.data));
    const [addedJob] = slotJobs.filter((job) => 'triggerKey' in job.data);
    expect(legacyJob!.jobId).toBe(`cp-automation-schedule-${s.automationId}-${s.policyId}-${SLOT_KEY}`);
    expect(addedJob!.data.triggerKey).toBe(s.triggerKeys[1]);
    expect(addedJob!.jobId).toContain(s.triggerKeys[1]!);

    queueAdds.length = 0;
    for (const job of slotJobs) await runSlot(job.data);
    const runs = await runsOf(s.policyId);
    expect(runs.map((run) => run.occurrenceKey).sort()).toEqual([
      `${s.automationId}:schedule:${SLOT_KEY}`,
      `${s.itemKey}:${s.triggerKeys[1]}:schedule:${SLOT_KEY}`,
    ].sort());
    expect(runs.map((run) => run.triggerKey).sort()).toEqual([...s.triggerKeys].sort());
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
      `${s.automationId}:schedule:${SLOT_KEY}`,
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

    // Only the legacy trigger is left, queued in the v0.133.0 shape (no trigger key).
    const after = await scan(s.automationId);
    expect(after).toHaveLength(1);
    expect(after[0]!.data).not.toHaveProperty('triggerKey');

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
    // It is the legacy trigger, so its job has the v0.133.0 shape; the run
    // records the trigger as read, whose key is the item's own (readItemTriggers).
    expect(slotJobs[0]!.data).not.toHaveProperty('triggerKey');
    await runSlot(slotJobs[0]!.data);
    const runs = await runsOf(s.policyId);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.occurrenceKey).toBe(`${s.automationId}:schedule:${SLOT_KEY}`);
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
    // An older replica recorded the slot's run under the legacy key; the new
    // scan's job for the slot is the same v0.133.0-shaped job, which finds that
    // run and queues it under the v0.133.0 execute job id (one run).
    const first = await seed({ triggers: [{ kind: 'schedule', cron: '* * * * *' }] });
    const oldRun = await recordRun(first, `${first.automationId}:schedule:${SLOT_KEY}`);
    const [newJob] = await scan(first.automationId);
    expect(newJob!.jobId).toBe(`cp-automation-schedule-${first.automationId}-${first.policyId}-${SLOT_KEY}`);
    queueAdds.length = 0;
    expect(await runSlot(newJob!.data)).toEqual({ runId: oldRun });
    expect(await runsOf(first.policyId)).toHaveLength(1);
    expect(executeJobs().map((job) => job.jobId)).toEqual([`cp-automation-run-${first.automationId}-${first.policyId}-${SLOT_KEY}`]);

    // A job naming the legacy trigger (queued before a save made it the legacy
    // one) runs nothing when the legacy key has the slot's run.
    const second = await seed({ triggers: [{ kind: 'schedule', cron: '* * * * *' }] });
    await runSlot(legacySlotJob(second));
    expect(await runSlot({ ...legacySlotJob(second), triggerKey: second.triggerKeys[0] }))
      .toEqual({ skipped: 'occurrence_ran_under_legacy_key' });
    expect(await runsOf(second.policyId)).toHaveLength(1);

    // And the reverse: the slot ran under the trigger key; a legacy-shaped job for it runs nothing.
    const third = await seed({ triggers: [{ kind: 'schedule', cron: '* * * * *' }] });
    await runSlot({ ...legacySlotJob(third), triggerKey: third.triggerKeys[0] });
    expect(await runSlot(legacySlotJob(third))).toEqual({ skipped: 'occurrence_ran_under_trigger_key' });
    expect(await runsOf(third.policyId)).toHaveLength(1);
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
    const s = await seed({ triggers: [{ kind: 'event', eventType: 'device.online' }], quietPeriodMinutes: 15, devices: 61 });
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(SCAN_DATE.getTime() + 5_000) });
    for (const deviceId of s.deviceIds) await deliver(s.orgId, deviceId);
    vi.useRealTimers();
    expect(await runsOf(s.policyId)).toHaveLength(60);
    expect(await readTriggerCounters([s.triggerKeys[0]!], SCAN_DATE)).toEqual([
      expect.objectContaining({ triggerKey: s.triggerKeys[0], covered: 0, dropped: 1 }),
    ]);
  });

  it('a partner-wide policy counts the limit in each organization: one drops its 61st event, the other still runs (#14905)', async () => {
    const s = await seed({ triggers: [{ kind: 'event', eventType: 'device.online' }], quietPeriodMinutes: 15, devices: 122, partnerWide: true });
    const first = s.deviceIds.filter((id) => s.orgOf[id] === s.orgId);
    const second = s.deviceIds.filter((id) => s.orgOf[id] !== s.orgId).slice(0, 2);
    expect(first).toHaveLength(61);
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(SCAN_DATE.getTime() + 5_000) });
    for (const deviceId of [...first, ...second]) await deliver(s.orgOf[deviceId]!, deviceId);
    vi.useRealTimers();
    const ran = (await runsOf(s.policyId)).flatMap((run) => run.targetDeviceIds ?? []);
    expect(ran.sort()).toEqual([...first.slice(0, 60), ...second].sort());
    // The trigger's counter stays one per trigger.
    expect(await readTriggerCounters([s.triggerKeys[0]!], SCAN_DATE)).toEqual([
      expect.objectContaining({ triggerKey: s.triggerKeys[0], covered: 0, dropped: 1 }),
    ]);
  });

  it('an event published before its device moved counts in the organization the device is in now (#14905)', async () => {
    const s = await seed({ triggers: [{ kind: 'event', eventType: 'device.online' }], quietPeriodMinutes: 15, devices: 2, partnerWide: true });
    const [moved, other] = s.deviceIds as [string, string];
    const target = s.orgOf[other]!;
    await sys(async () => {
      const [place] = await getTestDb().select({ siteId: devices.siteId }).from(devices).where(eq(devices.id, other));
      await getTestDb().update(devices).set({ orgId: target, siteId: place!.siteId }).where(eq(devices.id, moved));
    });
    const now = new Date(SCAN_DATE.getTime() + 5_000);
    const rateKey = (orgId: string) => `automation-event-rate:${s.policyId}:${s.itemKey}:${orgId}:${Math.floor(now.getTime() / 60_000)}`;
    vi.useFakeTimers({ toFake: ['Date'], now });
    await deliver(s.orgOf[moved]!, moved);
    vi.useRealTimers();
    expect(await runsOf(s.policyId)).toHaveLength(1);
    expect(await getTestRedis().get(rateKey(target))).toBe('1');
    expect(await getTestRedis().get(rateKey(s.orgOf[moved]!))).toBeNull();
  });

  it.each([
    ['an organization\'s policy', false],
    ['a partner-wide policy with devices of two organizations', true],
  ])('without a quiet period every event-started run of a minute is recorded and queued: %s', async (_name, partnerWide) => {
    const s = await seed({ triggers: [{ kind: 'event', eventType: 'device.online' }], quietPeriodMinutes: 0, devices: 62, partnerWide });
    expect(new Set(Object.values(s.orgOf)).size).toBe(partnerWide ? 2 : 1);
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(SCAN_DATE.getTime() + 5_000) });
    for (const deviceId of s.deviceIds) await deliver(s.orgOf[deviceId]!, deviceId);
    vi.useRealTimers();
    const runs = await runsOf(s.policyId);
    expect(runs.map((run) => run.targetDeviceIds)).toHaveLength(62);
    expect(runs.flatMap((run) => run.targetDeviceIds ?? []).sort()).toEqual([...s.deviceIds].sort());
    expect(executeJobs().map((job) => job.data.runId).sort()).toEqual(runs.map((run) => run.id).sort());
    expect(await readTriggerCounters([s.triggerKeys[0]!], SCAN_DATE)).toEqual([]);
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
    const s = await seed({ triggers: [{ kind: 'event', eventType: 'device.online' }], quietPeriodMinutes: 15, devices: 61 });
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(SCAN_DATE.getTime() + 5_000) });
    const firstEvent = await deliver(s.orgId, s.deviceIds[0]!);
    for (const deviceId of s.deviceIds.slice(1)) await deliver(s.orgId, deviceId);
    queueAdds.length = 0;
    await deliver(s.orgId, s.deviceIds[0]!, 'device.online', firstEvent);
    vi.useRealTimers();
    const first = (await runsOf(s.policyId)).find((run) => run.occurrenceKey?.endsWith(`:${firstEvent}`));
    expect(executeJobs().map((job) => job.data.runId)).toEqual([first!.id]);
    expect(await readTriggerCounters([s.triggerKeys[0]!], SCAN_DATE)).toEqual([
      expect.objectContaining({ dropped: 1 }),
    ]);
  });

  it('an event an older replica already recorded under the legacy key is that run, queued under the v0.133.0 job id', async () => {
    const s = await seed({ triggers: [{ kind: 'event', eventType: 'device.online' }], quietPeriodMinutes: 60 });
    const eventId = randomUUID();
    const oldRun = await recordRun(s, `${s.automationId}:event:${s.deviceIds[0]}:${eventId}`);
    queueAdds.length = 0;
    await deliver(s.orgId, s.deviceIds[0]!, 'device.online', eventId);
    expect(await runsOf(s.policyId)).toHaveLength(1);
    expect(executeJobs().map((job) => [job.data.runId, job.jobId])).toEqual([
      [oldRun, `cp-automation-event-${s.automationId}-${s.policyId}-${s.deviceIds[0]}-${eventId}`],
    ]);
  });

  it('the legacy event trigger records its run under the legacy key, which a v0.133.0 replica accepts', async () => {
    const s = await seed({ triggers: [{ kind: 'event', eventType: 'device.online' }] });
    const eventId = await deliver(s.orgId, s.deviceIds[0]!);
    const [run] = await runsOf(s.policyId);
    expect(run!.occurrenceKey).toBe(`${s.automationId}:event:${s.deviceIds[0]}:${eventId}`);
    expect(run!.triggerKey).toBe(s.triggerKeys[0]);
    expect(executeJobs().map((job) => job.jobId)).toEqual([
      `cp-automation-event-${s.automationId}-${s.policyId}-${s.deviceIds[0]}-${eventId}`,
    ]);
  });
});

describe('the quiet period counts from the trigger (#13824)', () => {
  const HOUR = 60 * 60_000;
  const MINUTE = 60_000;
  // Full hours, one apart; the clock is set per call.
  const second = Math.floor(Date.now() / HOUR) * HOUR;
  const first = second - HOUR;

  async function at<T>(clock: number, fn: () => Promise<T>): Promise<T> {
    vi.useFakeTimers({ toFake: ['Date'], now: clock });
    try {
      return await fn();
    } finally {
      vi.useRealTimers();
    }
  }
  const slot = (s: Seeded, slotAt: number, processedAt: number) => at(processedAt, () => sys(() => processTriggerConfigPolicySchedule({
    ...legacySlotJob(s),
    scanAt: new Date(slotAt).toISOString(),
    slotKey: new Date(slotAt).toISOString().slice(0, 16).replace(/[-T:]/g, ''),
  } as never)));
  const statuses = async (s: Seeded) => (await runsOf(s.policyId)).map((run) => run.status).sort();

  it.each([
    ['the first slot is processed later than the second', 7 * MINUTE, 0],
    ['the second slot is processed later than the first', 0, 7 * MINUTE],
    ['both at once', 0, 0],
  ])('an hourly schedule with 60 minutes runs every hour: %s', async (_name, firstDelay, secondDelay) => {
    const s = await seed({ triggers: [{ kind: 'schedule', cron: '0 * * * *' }], quietPeriodMinutes: 60 });
    await slot(s, first, first + firstDelay);
    await slot(s, second, second + secondDelay);
    expect(await statuses(s)).toEqual(['running', 'running']);
  });

  it('an hourly slot processed after the next one still runs, and its replay is the same run', async () => {
    const s = await seed({ triggers: [{ kind: 'schedule', cron: '0 * * * *' }], quietPeriodMinutes: 60 });
    await slot(s, second, second);
    await slot(s, first, second + MINUTE);
    const late = (await runsOf(s.policyId)).find((run) => run.occurrenceKey?.endsWith(`:${new Date(first).toISOString().slice(0, 16).replace(/[-T:]/g, '')}`));
    expect(await slot(s, first, second + 2 * MINUTE)).toEqual({ runId: late!.id });
    expect(await statuses(s)).toEqual(['running', 'running']);
  });

  it('an event at ten past covers the slot of the next hour, and with 15 minutes it does not', async () => {
    for (const [quietPeriodMinutes, expected] of [[60, ['running', 'skipped']], [15, ['running', 'running']]] as const) {
      const s = await seed({
        triggers: [{ kind: 'schedule', cron: '0 * * * *' }, { kind: 'event', eventType: 'device.online' }],
        quietPeriodMinutes,
      });
      await at(first + 10 * MINUTE, () => deliver(s.orgId, s.deviceIds[0]!));
      await slot(s, second, second + 30_000);
      expect(await statuses(s)).toEqual(expected);
    }
  });

  it('every 15 minutes: with 0 each slot runs, with 60 one in the hour', async () => {
    for (const [quietPeriodMinutes, running] of [[0, 5], [60, 2]] as const) {
      const s = await seed({ triggers: [{ kind: 'schedule', cron: '*/15 * * * *' }], quietPeriodMinutes });
      for (let n = 0; n <= 4; n++) await slot(s, first + n * 15 * MINUTE, first + n * 15 * MINUTE + (4 - n) * 10_000);
      expect((await statuses(s)).filter((status) => status === 'running')).toHaveLength(running);
    }
  });
});

describe('runs nobody executes (#13838 review round 2)', () => {
  it('a running run that no execute job claimed holds no device once its quiet key is gone', async () => {
    const s = await seed({ triggers: [{ kind: 'schedule', cron: '* * * * *' }], quietPeriodMinutes: 60 });
    await recordRun(s, `${s.itemKey}:${randomUUID()}:event:${s.deviceIds[0]}:${randomUUID()}`);

    const [slotJob] = await scan(s.automationId);
    const result = await runSlot(slotJob!.data);
    expect(result).not.toHaveProperty('skipped');
    const slotRun = (await runsOf(s.policyId)).find((run) => run.occurrenceKey === `${s.automationId}:schedule:${SLOT_KEY}`);
    expect(slotRun!.targetDeviceIds).toEqual([s.deviceIds[0]]);
  });

  it('a claimed, really running run still covers its devices after its quiet key is gone', async () => {
    const s = await seed({ triggers: [{ kind: 'schedule', cron: '* * * * *' }], quietPeriodMinutes: 60 });
    const running = await recordRun(s, `${s.itemKey}:${randomUUID()}:event:${s.deviceIds[0]}:${randomUUID()}`, { claimedSecondsAgo: 60 });

    const [slotJob] = await scan(s.automationId);
    expect(await runSlot(slotJob!.data)).toEqual({ skipped: 'all_devices_covered' });
    const skipped = (await runsOf(s.policyId)).find((run) => run.skipReason === 'all_devices_covered');
    expect(logText(skipped!)).toContain(running);
  });

  it('a run claimed longer ago than the execution claim window no longer holds its devices', async () => {
    const s = await seed({ triggers: [{ kind: 'schedule', cron: '* * * * *' }], quietPeriodMinutes: 60 });
    await recordRun(s, `${s.itemKey}:${randomUUID()}:event:${s.deviceIds[0]}:${randomUUID()}`, { claimedSecondsAgo: 7 * 60 * 60 });

    const [slotJob] = await scan(s.automationId);
    expect(await runSlot(slotJob!.data)).not.toHaveProperty('skipped');
  });

  it('(a) when the execute enqueue fails after the slot recorded its run, the run is closed failed and its claims are given back', async () => {
    const s = await seed({ triggers: [{ kind: 'schedule', cron: '* * * * *' }], quietPeriodMinutes: 60 });
    const [slotJob] = await scan(s.automationId);
    queueFaults.add('execute-config-policy-run');

    await expect(runSlot(slotJob!.data)).rejects.toThrow(/queue unavailable/);

    const [run] = await runsOf(s.policyId);
    expect(run!.status).toBe('failed');
    expect(run!.completedAt).not.toBeNull();
    expect(logText(run!)).toContain('could not be queued');
    expect(await getTestRedis().get(`automation-quiet:${s.policyId}:${s.itemKey}:${s.deviceIds[0]}`)).toBeNull();
  });

  it('(b) an execute job refused as run_record_mismatch closes the run it names; a run of another item is left alone', async () => {
    const s = await seed({ triggers: [{ kind: 'schedule', cron: '* * * * *' }] });
    const broken = await recordRun(s, `${s.itemKey}:${s.triggerKeys[0]}:schedule:${SLOT_KEY}`);
    await sys(() => getTestDb().update(automationRuns).set({ targetDeviceIds: null }).where(eq(automationRuns.id, broken)));
    const otherItems = await recordRun(s, `${randomUUID()}:${randomUUID()}:schedule:${SLOT_KEY}`);

    const job = (runId: string) => ({
      type: 'execute-config-policy-run' as const,
      configPolicyAutomationId: s.automationId,
      configPolicyId: s.policyId,
      runId,
    });
    expect(await sys(() => processExecuteConfigPolicyRun(job(broken), 'job-broken'))).toEqual({ skipped: 'run_record_mismatch' });
    expect(await sys(() => processExecuteConfigPolicyRun(job(otherItems), 'job-other'))).toEqual({ skipped: 'run_record_mismatch' });

    const runs = await runsOf(s.policyId);
    const closed = runs.find((run) => run.id === broken)!;
    expect(closed.status).toBe('failed');
    expect(logText(closed)).toContain('not a recorded run');
    expect(runs.find((run) => run.id === otherItems)!.status).toBe('running');
  });

  it('(c) a redelivered legacy slot job reuses the run an older replica recorded and queues it, instead of being covered by it', async () => {
    const s = await seed({ triggers: [{ kind: 'schedule', cron: '* * * * *' }], quietPeriodMinutes: 60, devices: 2 });
    // An older replica inserted the slot's run (random id, legacy key) and died before queueing it.
    const oldRun = await recordRun(s, `${s.automationId}:schedule:${SLOT_KEY}`);

    queueAdds.length = 0;
    expect(await runSlot(legacySlotJob(s))).toEqual({ runId: oldRun });
    const runs = await runsOf(s.policyId);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.status).toBe('running');
    expect(executeJobs().map((job) => [job.data.runId, job.jobId])).toEqual([
      [oldRun, `cp-automation-run-${s.automationId}-${s.policyId}-${SLOT_KEY}`],
    ]);
  });

  it('(b) a refused run under the legacy occurrence key is closed too', async () => {
    const s = await seed({ triggers: [{ kind: 'schedule', cron: '* * * * *' }] });
    const broken = await recordRun(s, `${s.automationId}:schedule:${SLOT_KEY}`);
    await sys(() => getTestDb().update(automationRuns).set({ targetDeviceIds: null }).where(eq(automationRuns.id, broken)));

    expect(await sys(() => processExecuteConfigPolicyRun({
      type: 'execute-config-policy-run', configPolicyAutomationId: s.automationId, configPolicyId: s.policyId, runId: broken,
    }, 'job-legacy'))).toEqual({ skipped: 'run_record_mismatch' });
    expect((await runsOf(s.policyId))[0]!.status).toBe('failed');
  });

  it('an event whose execute enqueue fails gives its claim back and leaves the run for the redelivery, which queues it', async () => {
    const s = await seed({ triggers: [{ kind: 'event', eventType: 'device.online' }], quietPeriodMinutes: 60 });
    const eventId = randomUUID();
    queueFaults.add('execute-config-policy-run');
    await expect(deliver(s.orgId, s.deviceIds[0]!, 'device.online', eventId)).rejects.toThrow(/queue unavailable/);
    const [run] = await runsOf(s.policyId);
    expect(run!.status).toBe('running');
    expect(await getTestRedis().get(`automation-quiet:${s.policyId}:${s.itemKey}:${s.deviceIds[0]}`)).toBeNull();

    await deliver(s.orgId, s.deviceIds[0]!, 'device.online', eventId);
    expect(await runsOf(s.policyId)).toHaveLength(1);
    expect(executeJobs().map((job) => job.data.runId)).toEqual([run!.id]);
  });

  it('a redelivered event whose run an execute job already claimed queues nothing', async () => {
    const s = await seed({ triggers: [{ kind: 'event', eventType: 'device.online' }], quietPeriodMinutes: 60 });
    const eventId = randomUUID();
    await recordRun(s, `${s.automationId}:event:${s.deviceIds[0]}:${eventId}`, { claimedSecondsAgo: 30 });
    queueAdds.length = 0;
    await deliver(s.orgId, s.deviceIds[0]!, 'device.online', eventId);
    expect(executeJobs()).toHaveLength(0);
    expect(await runsOf(s.policyId)).toHaveLength(1);
  });

  it('an event redelivered after it took its claim but before its run row is not dropped by a full rate bucket', async () => {
    const s = await seed({ triggers: [{ kind: 'event', eventType: 'device.online' }], quietPeriodMinutes: 60 });
    const eventId = randomUUID();
    const occurrence = `${s.automationId}:event:${s.deviceIds[0]}:${eventId}`;
    const now = new Date(SCAN_DATE.getTime() + 5_000);
    // The first delivery claimed the device (and was counted), then stopped.
    const redis = getTestRedis();
    await redis.set(`automation-quiet:${s.policyId}:${s.itemKey}:${s.deviceIds[0]}`, configPolicyRunIdFor(s.policyId, occurrence), 'EX', 3600);
    await redis.set(`automation-event-rate:${s.policyId}:${s.itemKey}:${s.orgId}:${Math.floor(now.getTime() / 60_000)}`, '60', 'EX', 120);

    vi.useFakeTimers({ toFake: ['Date'], now });
    await deliver(s.orgId, s.deviceIds[0]!, 'device.online', eventId);
    vi.useRealTimers();
    const runs = await runsOf(s.policyId);
    expect(runs.map((run) => run.occurrenceKey)).toEqual([occurrence]);
    expect(executeJobs().map((job) => job.data.runId)).toEqual([runs[0]!.id]);
  });

  it('a redelivered slot whose run already finished queues nothing', async () => {
    const s = await seed({ triggers: [{ kind: 'schedule', cron: '* * * * *' }], quietPeriodMinutes: 60 });
    const done = await recordRun(s, `${s.automationId}:schedule:${SLOT_KEY}`);
    await sys(() => getTestDb().update(automationRuns)
      .set({ status: 'completed', completedAt: new Date() }).where(eq(automationRuns.id, done)));

    queueAdds.length = 0;
    expect(await runSlot(legacySlotJob(s))).toEqual({ skipped: 'occurrence_recorded', runId: done });
    expect(executeJobs()).toHaveLength(0);
  });
});
