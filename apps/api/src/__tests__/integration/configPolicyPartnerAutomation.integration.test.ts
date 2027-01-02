/**
 * #13622 — a scheduled automation in a PARTNER-owned configuration policy
 * (org_id NULL) runs, against real Postgres.
 *
 * Before the fix the execute stage threw "Could not resolve orgId for config
 * policy automation" for every slot, before any `automation_runs` row existed,
 * so nothing ran and nothing was recorded. This drives the real path end to
 * end — scan → per-policy dispatch → schedule stage (assignment resolution,
 * #2286 partner clamp, winner resolution) → execute stage (admission, owner
 * clamp, per-device results, device commands) — and proves:
 *
 *  - one run for the policy's slot, reaching exactly the devices of the two
 *    organizations it is assigned to, each recorded under its OWN organization;
 *  - a target moved, after the slot was queued, to another partner's org or
 *    into the partner's quick-support org is refused at run time; no device of
 *    another partner and no device of an unassigned org of the same partner is
 *    reached;
 *  - a second tick for the same slot does not run again;
 *  - an org-owned control policy is unchanged;
 *  - a slot whose assignments resolve to no devices leaves a visible run row
 *    with the reason instead of only a log line.
 *
 * `bullmq` is stubbed to a recording queue; the recorded execute jobs are then
 * run through the worker's own `processExecuteConfigPolicyRun`. Everything
 * below the queue is real. No agent is connected: dispatch writes the device
 * command and stops there.
 */
import './setup';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { and, eq, inArray } from 'drizzle-orm';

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
  automationRunDeviceResults,
  automationRuns,
  configurationPolicies,
  configPolicyFeatureLinks,
  configPolicyAssignments,
  configPolicyAutomations,
  deviceCommands,
  devices,
} from '../../db/schema';
import { __testOnly, collectDueConfigPolicyScheduleDispatches } from '../../jobs/automationWorker';
import { scanScheduledAutomations } from '../../services/featureConfigResolver';
import { createPartner, createOrganization, createSite } from './db-utils';
import { atSlotTime, processAtScanTime } from './scheduleClock';

const { processTriggerConfigPolicySchedule, processExecuteConfigPolicyRun } = __testOnly;

const runDb = it.runIf(!!process.env.DATABASE_URL);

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

async function seedPolicy(values: { orgId?: string | null; partnerId?: string | null; name: string }): Promise<string> {
  return asSystem(async () => {
    const [row] = await db
      .insert(configurationPolicies)
      .values({ orgId: values.orgId ?? null, partnerId: values.partnerId ?? null, name: values.name })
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
        actions: [{ type: 'execute_command', command: 'synthetic-13622' }],
        sortOrder: 0,
      })
      .returning({ id: configPolicyAutomations.id });
    return automation!.id;
  });
}

async function seedAssignment(
  configPolicyId: string,
  level: 'organization' | 'device',
  targetId: string,
): Promise<void> {
  await asSystem(() =>
    db.insert(configPolicyAssignments).values({ configPolicyId, level, targetId, priority: 0 }));
}

async function seedDevice(orgId: string, siteId: string): Promise<string> {
  return asSystem(async () => {
    const suffix = randomUUID().slice(0, 8);
    const [row] = await db
      .insert(devices)
      .values({
        orgId,
        siteId,
        agentId: `agent-13622-${suffix}`,
        hostname: `host-13622-${suffix}`,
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

/** The schedule stage of one tick: scan → dispatch. Returns the queued execute jobs. */
async function schedule(automationId: string): Promise<RecordedJob[]> {
  const candidates = await asSystem(() => scanScheduledAutomations());
  const dispatches = collectDueConfigPolicyScheduleDispatches(
    candidates.filter((c) => c.automation.id === automationId),
    SCAN_DATE,
  );
  const before = recordedJobs.length;
  for (const dispatch of dispatches) {
    // The trigger accepts a scan time only near the current time; replay the
    // fixed slot with the clock at its scan time, as the scanner would.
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
  return recordedJobs.slice(before).filter((job) => job.name === 'execute-config-policy-run');
}

/** The execute stage — run with NO ambient context, as the worker does. */
async function execute(jobs: RecordedJob[]): Promise<void> {
  for (const job of jobs) {
    // The worker passes the queue job id; it claims the recorded run for that job.
    await atSlotTime(SCAN_DATE, () => processExecuteConfigPolicyRun(job.data as never, job.opts.jobId ?? `cp-run-${String(job.data.runId)}`));
  }
}

async function tick(automationId: string): Promise<void> {
  await execute(await schedule(automationId));
}

async function runsFor(configPolicyId: string) {
  return asSystem(() => db
    .select()
    .from(automationRuns)
    .where(eq(automationRuns.configPolicyId, configPolicyId)));
}

async function deviceResultsFor(runId: string) {
  return asSystem(() => db
    .select({ deviceId: automationRunDeviceResults.deviceId, orgId: automationRunDeviceResults.orgId })
    .from(automationRunDeviceResults)
    .where(eq(automationRunDeviceResults.runId, runId)));
}

async function commandDeviceIds(deviceIds: string[]): Promise<string[]> {
  const rows = await asSystem(() => db
    .select({ deviceId: deviceCommands.deviceId })
    .from(deviceCommands)
    .where(inArray(deviceCommands.deviceId, deviceIds)));
  return rows.map((row) => row.deviceId).sort();
}

describe('partner-owned configuration policy — scheduled automation (#13622, live DB)', () => {
  runDb('runs across its two assigned organizations, per device organization, once per slot; the org-owned control is unchanged', async () => {
    const partner = await createPartner();
    const otherPartner = await createPartner();
    const orgA = await createOrganization({ partnerId: partner.id });
    const orgB = await createOrganization({ partnerId: partner.id });
    // Same partner, never assigned to the partner policy.
    const orgUnassigned = await createOrganization({ partnerId: partner.id });
    const orgOther = await createOrganization({ partnerId: otherPartner.id });
    const siteA = await createSite({ orgId: orgA.id });
    const siteB = await createSite({ orgId: orgB.id });
    const siteUnassigned = await createSite({ orgId: orgUnassigned.id });
    const siteOther = await createSite({ orgId: orgOther.id });

    const deviceA = await seedDevice(orgA.id, siteA.id);
    const deviceB = await seedDevice(orgB.id, siteB.id);
    const deviceUnassigned = await seedDevice(orgUnassigned.id, siteUnassigned.id);
    const deviceOther = await seedDevice(orgOther.id, siteOther.id);

    // The partner's own quick-support org: never an owner org of a partner
    // policy (same rule as partner-wide standalone automations).
    const orgQuickSupport = await createOrganization({ partnerId: partner.id, type: 'quick_support' });
    const siteQuickSupport = await createSite({ orgId: orgQuickSupport.id });
    // Devices of orgA moved after the slot was queued and before it executes:
    // one to ANOTHER partner's organization, one into the partner's own
    // quick-support org.
    const deviceMoved = await seedDevice(orgA.id, siteA.id);
    const deviceToQuickSupport = await seedDevice(orgA.id, siteA.id);

    const partnerPolicy = await seedPolicy({ partnerId: partner.id, name: `Partner baseline ${randomUUID()}` });
    const partnerAutomation = await seedScheduledAutomation(partnerPolicy, 'Partner nightly');
    await seedAssignment(partnerPolicy, 'organization', orgA.id);
    await seedAssignment(partnerPolicy, 'organization', orgB.id);

    // Org-owned control in the unassigned org.
    const controlPolicy = await seedPolicy({ orgId: orgUnassigned.id, name: `Org control ${randomUUID()}` });
    const controlAutomation = await seedScheduledAutomation(controlPolicy, 'Org nightly');
    await seedAssignment(controlPolicy, 'organization', orgUnassigned.id);

    const partnerJobs = await schedule(partnerAutomation);
    // The schedule stage resolved exactly the assigned orgs' devices.
    expect(partnerJobs).toHaveLength(1);
    expect(partnerJobs[0]!.data.configPolicyId).toBe(partnerPolicy);
    // The devices are recorded on the run row the schedule stage writes; the
    // execute job names only that row.
    expect(partnerJobs[0]!.data.runId).toEqual(expect.any(String));
    const [recordedRun] = await runsFor(partnerPolicy);
    expect([...(recordedRun!.targetDeviceIds ?? [])].sort()).toEqual([deviceA, deviceB, deviceMoved, deviceToQuickSupport].sort());

    // Between enqueue and execute, one target leaves the partner entirely and
    // one moves into the partner's quick-support org.
    await asSystem(() => db.update(devices)
      .set({ orgId: orgOther.id, siteId: siteOther.id })
      .where(eq(devices.id, deviceMoved)));
    await asSystem(() => db.update(devices)
      .set({ orgId: orgQuickSupport.id, siteId: siteQuickSupport.id })
      .where(eq(devices.id, deviceToQuickSupport)));

    await execute(partnerJobs);
    await tick(controlAutomation);

    // ---- partner policy: one run, two organizations, each device under its own org.
    const partnerRuns = await runsFor(partnerPolicy);
    expect(partnerRuns).toHaveLength(1);
    const partnerRun = partnerRuns[0]!;
    expect(partnerRun.automationId).toBeNull();
    expect(partnerRun.occurrenceKey).toBe(`${partnerAutomation}:schedule:${SLOT_KEY}`);
    // The execute stage runs only the recorded devices that still resolve to
    // this policy's automation, so the two moved devices are not run.
    expect(partnerRun.devicesTargeted).toBe(2);

    const partnerResults = await asSystem(() => db
      .select({
        deviceId: automationRunDeviceResults.deviceId,
        orgId: automationRunDeviceResults.orgId,
        status: automationRunDeviceResults.status,
        error: automationRunDeviceResults.error,
      })
      .from(automationRunDeviceResults)
      .where(eq(automationRunDeviceResults.runId, partnerRun.id)));
    const byDevice = new Map(partnerResults.map((row) => [row.deviceId, row]));
    expect(partnerResults).toHaveLength(2);
    expect(byDevice.get(deviceA)).toEqual(expect.objectContaining({ orgId: orgA.id }));
    expect(byDevice.get(deviceA)!.status).not.toBe('failed');
    expect(byDevice.get(deviceB)).toEqual(expect.objectContaining({ orgId: orgB.id }));
    expect(byDevice.get(deviceB)!.status).not.toBe('failed');
    // The moved devices no longer resolve to this policy, so the execute
    // stage leaves them out before the run: no result row, never acted on.
    expect(byDevice.has(deviceMoved)).toBe(false);
    expect(byDevice.has(deviceToQuickSupport)).toBe(false);
    expect(byDevice.has(deviceUnassigned)).toBe(false);
    expect(byDevice.has(deviceOther)).toBe(false);

    // ---- control: only its own org's device.
    const controlRuns = await runsFor(controlPolicy);
    expect(controlRuns).toHaveLength(1);
    expect(controlRuns[0]!.devicesTargeted).toBe(1);
    expect(await deviceResultsFor(controlRuns[0]!.id)).toEqual([
      { deviceId: deviceUnassigned, orgId: orgUnassigned.id },
    ]);

    // Device commands: the partner policy reached A and B, the control reached
    // its own device; the moved device and the other partner's device got nothing.
    const allDevices = [deviceA, deviceB, deviceMoved, deviceToQuickSupport, deviceUnassigned, deviceOther];
    const expectedCommands = [deviceA, deviceB, deviceUnassigned].sort();
    expect(await commandDeviceIds(allDevices)).toEqual(expectedCommands);

    // ---- a second tick for the SAME slot runs nothing again.
    await tick(partnerAutomation);
    await tick(controlAutomation);
    expect(await runsFor(partnerPolicy)).toHaveLength(1);
    expect(await runsFor(controlPolicy)).toHaveLength(1);
    expect(await commandDeviceIds(allDevices)).toEqual(expectedCommands);
  }, 60_000);

  runDb('a slot whose assignments resolve to no devices leaves a run row with the reason', async () => {
    const partner = await createPartner();
    const orgEmpty = await createOrganization({ partnerId: partner.id });
    // A device of the same partner in an org the policy is NOT assigned to.
    const orgElsewhere = await createOrganization({ partnerId: partner.id });
    const siteElsewhere = await createSite({ orgId: orgElsewhere.id });
    const deviceElsewhere = await seedDevice(orgElsewhere.id, siteElsewhere.id);

    // The only assignment is an organization with no devices.
    const policy = await seedPolicy({ partnerId: partner.id, name: `Empty baseline ${randomUUID()}` });
    const automation = await seedScheduledAutomation(policy, 'Nothing to run');
    await seedAssignment(policy, 'organization', orgEmpty.id);

    await tick(automation);
    await tick(automation);

    const runs = await runsFor(policy);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toEqual(expect.objectContaining({
      automationId: null,
      status: 'skipped',
      skipReason: 'no_target_devices',
      devicesTargeted: 0,
      // Keyed apart from a real run of the slot (`:not-run`).
      occurrenceKey: `${automation}:schedule:${SLOT_KEY}:not-run`,
      completedAt: expect.any(Date),
    }));
    expect(JSON.stringify(runs[0]!.logs)).toContain('resolve to no devices');
    expect(recordedJobs.filter((j) => j.name === 'execute-config-policy-run')).toHaveLength(0);
    expect(await commandDeviceIds([deviceElsewhere])).toEqual([]);
    expect(await asSystem(() => db
      .select({ id: automationRuns.id })
      .from(automationRuns)
      .where(and(eq(automationRuns.configPolicyId, policy), eq(automationRuns.status, 'running'))))).toEqual([]);
  }, 60_000);
});
