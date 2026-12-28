/**
 * #9900 A1a — a configuration-policy schedule slot that deliberately does not
 * run is recorded as a `skipped` run carrying a `skip_reason`, not as a
 * `completed` run with zero devices; and history retention ages skipped runs
 * out like every other terminal run. Against real Postgres.
 *
 * Same driving pattern as configPolicyPartnerAutomation.integration.test.ts:
 * `bullmq` is stubbed to a recording queue; the scan, the per-policy dispatch
 * and the schedule stage are real.
 */
import './setup';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { eq, inArray, sql } from 'drizzle-orm';

interface RecordedJob {
  name: string;
  data: Record<string, unknown>;
  opts: { jobId?: string };
}
const recordedJobs: RecordedJob[] = [];

vi.mock('bullmq', () => ({
  Queue: class {
    async add(name: string, data: Record<string, unknown>, opts: { jobId?: string } = {}) {
      recordedJobs.push({ name, data, opts });
      return { id: opts.jobId ?? randomUUID() };
    }
    async getJob() {
      return null;
    }
  },
  Worker: class {},
  Job: class {},
}));

vi.mock('../../services/redis', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/redis')>()),
  getBullMQConnection: () => ({}),
}));

import { db, withDbAccessContext, type DbAccessContext } from '../../db';
import {
  automationRuns,
  automations,
  configurationPolicies,
  configPolicyFeatureLinks,
  configPolicyAssignments,
  configPolicyAutomations,
  configPolicyMaintenanceSettings,
  devices,
} from '../../db/schema';
import { __testOnly, collectDueConfigPolicyScheduleDispatches } from '../../jobs/automationWorker';
import { AUTOMATION_RUN_RETENTION_TARGET } from '../../jobs/historyRetention/runHistory';
import { runRetentionTarget } from '../../jobs/retentionTarget';
import { scanScheduledAutomations } from '../../services/featureConfigResolver';
import { createOrganization, createPartner, createSite } from './db-utils';
import { processAtScanTime } from './scheduleClock';

const { processTriggerConfigPolicySchedule } = __testOnly;

const SYSTEM_CTX: DbAccessContext = {
  scope: 'system',
  orgId: null,
  accessibleOrgIds: null,
  accessiblePartnerIds: null,
  userId: null,
};

const CRON_EVERY_MINUTE = '* * * * *';
const SCAN_DATE = new Date('2026-01-01T10:00:00Z');
const SLOT_KEY = '202601011000';

beforeEach(() => {
  recordedJobs.length = 0;
});

function asSystem<T>(fn: () => Promise<T>): Promise<T> {
  return withDbAccessContext(SYSTEM_CTX, fn);
}

async function seedPolicy(orgId: string, name: string): Promise<string> {
  return asSystem(async () => {
    const [row] = await db
      .insert(configurationPolicies)
      .values({ orgId, name: `${name} ${randomUUID()}` })
      .returning({ id: configurationPolicies.id });
    return row!.id;
  });
}

async function seedScheduledAutomation(configPolicyId: string, name: string): Promise<string> {
  return asSystem(async () => {
    const [link] = await db
      .insert(configPolicyFeatureLinks)
      .values({ configPolicyId, featureType: 'automation' })
      .returning({ id: configPolicyFeatureLinks.id });
    const [automation] = await db
      .insert(configPolicyAutomations)
      .values({
        featureLinkId: link!.id,
        name,
        enabled: true,
        triggerType: 'schedule',
        cronExpression: CRON_EVERY_MINUTE,
        timezone: 'UTC',
        actions: [{ type: 'execute_command', command: 'synthetic-9900' }],
        sortOrder: 0,
      })
      .returning({ id: configPolicyAutomations.id });
    return automation!.id;
  });
}

/** A daily 09:00–13:00 UTC window on the policy that suppresses automations; the slot is 10:00 UTC. */
async function seedSuppressingMaintenance(configPolicyId: string): Promise<void> {
  await asSystem(async () => {
    const [link] = await db
      .insert(configPolicyFeatureLinks)
      .values({ configPolicyId, featureType: 'maintenance' })
      .returning({ id: configPolicyFeatureLinks.id });
    await db.insert(configPolicyMaintenanceSettings).values({
      featureLinkId: link!.id,
      recurrence: 'daily',
      windowStart: '09:00',
      durationHours: 4,
      timezone: 'UTC',
      suppressAutomations: true,
    });
  });
}

async function seedAssignment(configPolicyId: string, orgId: string): Promise<void> {
  await asSystem(() =>
    db.insert(configPolicyAssignments).values({ configPolicyId, level: 'organization', targetId: orgId, priority: 0 }));
}

async function seedDevice(orgId: string, siteId: string): Promise<string> {
  return asSystem(async () => {
    const suffix = randomUUID().slice(0, 8);
    const [row] = await db
      .insert(devices)
      .values({
        orgId,
        siteId,
        agentId: `agent-9900-${suffix}`,
        hostname: `host-9900-${suffix}`,
        osType: 'linux',
        osVersion: '1.0',
        architecture: 'amd64',
        agentVersion: '1.0.0',
        status: 'online',
        deviceRole: 'workstation',
      })
      .returning({ id: devices.id });
    return row!.id;
  });
}

type Dispatch = ReturnType<typeof collectDueConfigPolicyScheduleDispatches>[number];

/** The scan and per-policy dispatch of one tick, for one automation. */
async function dispatchesFor(automationId: string): Promise<Dispatch[]> {
  const candidates = await asSystem(() => scanScheduledAutomations());
  return collectDueConfigPolicyScheduleDispatches(
    candidates.filter((c) => c.automation.id === automationId),
    SCAN_DATE,
  );
}

/** The schedule stage for each dispatch, with the clock at the slot's scan time. */
async function trigger(dispatches: Dispatch[]): Promise<void> {
  for (const dispatch of dispatches) {
    await asSystem(() => processAtScanTime(processTriggerConfigPolicySchedule, {
      type: 'trigger-config-policy-schedule',
      configPolicyAutomationId: dispatch.configPolicyAutomationId,
      configPolicyAutomationName: dispatch.configPolicyAutomationName,
      assignmentTargets: dispatch.assignmentTargets,
      policyId: dispatch.policyId,
      policyName: dispatch.policyName,
      configPolicyId: dispatch.policyId,
      slotKey: SLOT_KEY,
      scanAt: SCAN_DATE.toISOString(),
    } as never));
  }
}

async function runsFor(configPolicyId: string) {
  return asSystem(() => db
    .select()
    .from(automationRuns)
    .where(eq(automationRuns.configPolicyId, configPolicyId)));
}

const executeJobs = () => recordedJobs.filter((j) => j.name === 'execute-config-policy-run');

describe('skipped automation runs (#9900 A1a, live DB)', () => {
  it('a schedule slot whose assignments resolve to no devices writes one skipped run with skip_reason no_target_devices', async () => {
    const partner = await createPartner();
    const orgEmpty = await createOrganization({ partnerId: partner.id });
    const policy = await seedPolicy(orgEmpty.id, 'Empty baseline');
    const automation = await seedScheduledAutomation(policy, 'Nothing to run');
    await seedAssignment(policy, orgEmpty.id);

    await trigger(await dispatchesFor(automation));

    const runs = await runsFor(policy);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toEqual(expect.objectContaining({
      automationId: null,
      status: 'skipped',
      skipReason: 'no_target_devices',
      devicesTargeted: 0,
      devicesSucceeded: 0,
      devicesFailed: 0,
      occurrenceKey: `${automation}:schedule:${SLOT_KEY}:not-run`,
      completedAt: expect.any(Date),
    }));
    expect(JSON.stringify(runs[0]!.logs)).toContain('resolve to no devices');
    expect(JSON.stringify(runs[0]!.logs)).toContain('"level":"warning"');
    expect(executeJobs()).toHaveLength(0);
  }, 60_000);

  it('an inactive policy writes skipped/policy_inactive; every device in maintenance writes skipped/all_devices_in_maintenance', async () => {
    const partner = await createPartner();

    // Inactive: the dispatch was queued while the policy was active; by the
    // time the schedule stage runs it has been set inactive.
    const orgInactive = await createOrganization({ partnerId: partner.id });
    const siteInactive = await createSite({ orgId: orgInactive.id });
    await seedDevice(orgInactive.id, siteInactive.id);
    const inactivePolicy = await seedPolicy(orgInactive.id, 'Paused baseline');
    const inactiveAutomation = await seedScheduledAutomation(inactivePolicy, 'Paused nightly');
    await seedAssignment(inactivePolicy, orgInactive.id);
    const inactiveDispatches = await dispatchesFor(inactiveAutomation);
    expect(inactiveDispatches).toHaveLength(1);
    await asSystem(() => db.update(configurationPolicies)
      .set({ status: 'inactive' })
      .where(eq(configurationPolicies.id, inactivePolicy)));
    await trigger(inactiveDispatches);

    // Maintenance: every target device sits in a window that suppresses automations.
    const orgMaint = await createOrganization({ partnerId: partner.id });
    const siteMaint = await createSite({ orgId: orgMaint.id });
    await seedDevice(orgMaint.id, siteMaint.id);
    await seedDevice(orgMaint.id, siteMaint.id);
    const maintPolicy = await seedPolicy(orgMaint.id, 'Quiet hours baseline');
    const maintAutomation = await seedScheduledAutomation(maintPolicy, 'Quiet nightly');
    await seedSuppressingMaintenance(maintPolicy);
    await seedAssignment(maintPolicy, orgMaint.id);
    await trigger(await dispatchesFor(maintAutomation));

    const [inactiveRun, ...inactiveRest] = await runsFor(inactivePolicy);
    expect(inactiveRest).toHaveLength(0);
    expect(inactiveRun).toEqual(expect.objectContaining({
      status: 'skipped',
      skipReason: 'policy_inactive',
      devicesFailed: 0,
      occurrenceKey: `${inactiveAutomation}:schedule:${SLOT_KEY}:not-run`,
    }));
    expect(JSON.stringify(inactiveRun!.logs)).toContain('inactive, not active');

    const [maintRun, ...maintRest] = await runsFor(maintPolicy);
    expect(maintRest).toHaveLength(0);
    expect(maintRun).toEqual(expect.objectContaining({
      status: 'skipped',
      skipReason: 'all_devices_in_maintenance',
      devicesFailed: 0,
      occurrenceKey: `${maintAutomation}:schedule:${SLOT_KEY}:not-run`,
    }));
    expect(JSON.stringify(maintRun!.logs)).toContain('maintenance window');
    expect(executeJobs()).toHaveLength(0);
  }, 60_000);

  it('a replay of the same slot writes nothing new', async () => {
    const partner = await createPartner();
    const orgEmpty = await createOrganization({ partnerId: partner.id });
    const policy = await seedPolicy(orgEmpty.id, 'Replayed baseline');
    const automation = await seedScheduledAutomation(policy, 'Replayed nightly');
    await seedAssignment(policy, orgEmpty.id);

    const dispatches = await dispatchesFor(automation);
    await trigger(dispatches);
    const [first] = await runsFor(policy);
    expect(first).toEqual(expect.objectContaining({ status: 'skipped', skipReason: 'no_target_devices' }));

    await trigger(dispatches);
    await trigger(await dispatchesFor(automation));

    const runs = await runsFor(policy);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.id).toBe(first!.id);
    expect(runs[0]!.completedAt).toEqual(first!.completedAt);
    expect(executeJobs()).toHaveLength(0);
  }, 60_000);

  it('history retention deletes skipped runs past the cutoff and keeps newer ones', async () => {
    const partner = await createPartner();
    const org = await createOrganization({ partnerId: partner.id });
    const [automation] = await asSystem(() => db.insert(automations).values({
      orgId: org.id, name: 'Retention automation', trigger: { type: 'manual' } as never, actions: [] as never,
    }).returning({ id: automations.id }));

    const daysAgo = (d: number) => new Date(Date.now() - d * 24 * 60 * 60 * 1000);
    async function skippedRun(completedAt: Date): Promise<string> {
      const [row] = await asSystem(() => db.insert(automationRuns).values({
        automationId: automation!.id,
        triggeredBy: 'test',
        status: 'skipped',
        skipReason: 'no_target_devices',
        startedAt: completedAt,
        completedAt,
      }).returning({ id: automationRuns.id }));
      return row!.id;
    }
    const oldSkipped = await skippedRun(daysAgo(200));
    const recentSkipped = await skippedRun(daysAgo(10));

    const knobs = { retentionDays: 180, batchSize: 10, maxBatches: 10 };
    const opts = { logPrefix: '[test]', label: 'automation-run-skipped-retention' };
    const report = await runRetentionTarget(AUTOMATION_RUN_RETENTION_TARGET, { ...knobs, enforce: false }, opts);
    expect(report).toMatchObject({ mode: 'report', eligible: 1 });
    const enforce = await runRetentionTarget(AUTOMATION_RUN_RETENTION_TARGET, { ...knobs, enforce: true }, opts);
    expect(enforce).toMatchObject({ mode: 'enforce', affected: 1 });

    const left = await asSystem(() => db.select({ id: automationRuns.id }).from(automationRuns)
      .where(inArray(automationRuns.id, [oldSkipped, recentSkipped])));
    expect(left.map((r) => r.id)).toEqual([recentSkipped]);

    // The scan is served by the rebuilt terminal index, whose predicate names
    // `skipped`; the index it replaces is gone.
    const indexes = await asSystem(() => db.execute(sql`
      SELECT c.relname AS name, i.indisvalid AS valid, pg_get_expr(i.indpred, i.indrelid) AS predicate
        FROM pg_index i
        JOIN pg_class c ON c.oid = i.indexrelid
       WHERE c.relnamespace = 'public'::regnamespace
         AND c.relname IN ('automation_runs_terminal_completed_at_idx', 'automation_runs_terminal_completed_idx')`));
    const rows = indexes as unknown as Array<{ name: string; valid: boolean; predicate: string }>;
    expect(rows.map((r) => r.name)).toEqual(['automation_runs_terminal_completed_at_idx']);
    expect(rows[0]!.valid).toBe(true);
    expect(rows[0]!.predicate).toContain("'skipped'");
  }, 60_000);
});
