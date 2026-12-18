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

import { runOutsideDbContext, withSystemDbAccessContext } from '../../db';
import {
  automationRuns,
  configPolicyAssignments,
  configPolicyAutomations,
  configPolicyAutomationTriggers,
  configPolicyFeatureLinks,
  configurationPolicies,
} from '../../db/schema';
import { __testOnly, handleAutomationEvent } from '../../jobs/automationWorker';
import type { BreezeEvent } from '../../services/eventBus';
import { __setReviewedGroupsExecuteForTest } from '../../services/executionGroupMembers';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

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

async function deliver(orgId: string, deviceId: string, type = 'device.online'): Promise<string> {
  const event = {
    id: randomUUID(), type, orgId, source: 'test', priority: 'normal',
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
