/**
 * Automation runs and schedule slots that no job will finish any more, against
 * real PostgreSQL and Redis:
 *
 *  - jobs/automationRunSweep.ts starts a fresh run whose job is gone, closes
 *    one that is too old to start, and never starts one that may have reached
 *    a device again;
 *  - jobs/automationScheduleLookback.ts queues the latest slot of the last
 *    minutes that no scan or job took, once.
 *
 * All tenants, devices and commands are synthetic; every command stays queued
 * for a heartbeat that never comes.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { Queue, Worker } from 'bullmq';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { publishEventMock } = vi.hoisted(() => ({ publishEventMock: vi.fn().mockResolvedValue('event-id') }));
vi.mock('../../services/eventBus', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/eventBus')>()),
  publishEvent: publishEventMock,
}));

import { withSystemDbAccessContext } from '../../db';
import {
  automationActionResults,
  automationRunDeviceResults,
  automationRuns,
  automations,
  configPolicyAssignments,
  configPolicyAutomations,
  configPolicyFeatureLinks,
  configPolicyMaintenanceSettings,
  configurationPolicies,
  deviceCommands,
  devices,
  monitorEpisodes,
  organizations,
  partnerExportConfigurationOrgState,
} from '../../db/schema';
import { RUN_ITEM_REPLACED_REASON, sweepUnfinishedAutomationRuns } from '../../jobs/automationRunSweep';
import { noteSlotDecided } from '../../jobs/automationScheduleLookback';
import { __testOnly, enqueueConfigPolicyRun, getAutomationQueue, shutdownAutomationWorker } from '../../jobs/automationWorker';
import { configPolicySlotRunJobId } from '../../jobs/configPolicyAutomationJobShapes';
import { applyAutomationActionTerminal } from '../../services/automationActionResults';
import { claimAutomationDevices } from '../../services/automationQuietPeriod';
import { leaveOutRunDevicesInMaintenance } from '../../services/automationRunExecutionClaim';
import { executeAutomationRun, recordConfigPolicyAutomationRun } from '../../services/automationRuntime';
import { removeFeatureLink } from '../../services/configurationPolicy';
import { getBullMQConnection } from '../../services/redis';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const sys = <T>(fn: () => Promise<T>) => withSystemDbAccessContext(fn);
const queue = new Queue('automations', { connection: getBullMQConnection() });
const sweep = () => sweepUnfinishedAutomationRuns(getAutomationQueue());
const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000);

afterAll(async () => {
  await queue.close();
  await shutdownAutomationWorker();
});
beforeEach(async () => {
  await queue.obliterate({ force: true });
  publishEventMock.mockClear();
});

async function tenant(devices = 1) {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const deviceIds: string[] = [];
  for (let i = 0; i < devices; i += 1) {
    deviceIds.push((await createDevice({ orgId: org.id, siteId: site!.id, hostname: `recovery-${i}-${randomUUID().slice(0, 6)}` })).id);
  }
  await getTestDb().transaction(async (tx) => {
    // The time that a trigger keeps for the last change of a device's place, set back here: before every slot of these tests.
    await tx.execute(sql`SET LOCAL session_replication_role = replica`);
    for (const id of deviceIds) await tx.execute(sql`UPDATE devices SET partner_export_updated_at = now() - interval '6 hours' WHERE id = ${id}`);
  });
  return { orgId: org.id, deviceIds };
}

async function automation(orgId: string, deviceIds: string[], over: Partial<typeof automations.$inferInsert> = {}): Promise<string> {
  const [row] = await getTestDb().insert(automations).values({
    orgId,
    partnerId: null,
    name: `Recovery ${randomUUID()}`,
    trigger: { type: 'manual' },
    conditions: { type: 'devices', deviceIds },
    actions: [
      { type: 'execute_command', command: 'synthetic-recovery-first' },
      { type: 'execute_command', command: 'synthetic-recovery-second' },
    ],
    onFailure: 'continue',
    ...over,
  }).returning({ id: automations.id });
  return row!.id;
}

async function standaloneRun(ageMinutes: number, options: { devices?: number; recordDevices?: boolean; manual?: boolean } = {}) {
  const t = await tenant(options.devices);
  const automationId = await automation(t.orgId, t.deviceIds);
  const [run] = await getTestDb().insert(automationRuns).values({
    automationId,
    triggeredBy: 'recovery-integration',
    occurrenceKey: options.manual ? null : `event:${randomUUID()}`,
    status: 'running',
    devicesTargeted: t.deviceIds.length,
    targetDeviceIds: options.recordDevices === false ? null : t.deviceIds,
    startedAt: minutesAgo(ageMinutes),
    createdAt: minutesAgo(ageMinutes),
  }).returning({ id: automationRuns.id });
  return { ...t, automationId, runId: run!.id };
}

/** The slot of a schedule, as an occurrence key names it. */
const slotKey = (minutes: number) => minutesAgo(minutes).toISOString().replace(/[-:T]/g, '').slice(0, 12);
const runRow = async (id: string) => (await getTestDb().select().from(automationRuns).where(eq(automationRuns.id, id)))[0]!;
const commandsOf = (deviceIds: string[]) => getTestDb().select().from(deviceCommands).where(inArray(deviceCommands.deviceId, deviceIds));
const actionsOf = (runId: string) => getTestDb().select().from(automationActionResults)
  .where(eq(automationActionResults.runId, runId)).orderBy(automationActionResults.deviceId, automationActionResults.actionIndex);
async function silence(runId: string, minutes: number) {
  for (const table of [automationActionResults, automationRunDeviceResults]) {
    await getTestDb().update(table).set({ updatedAt: minutesAgo(minutes) }).where(eq(table.runId, runId));
  }
}
const jobOf = (runId: string) => queue.getJob(`automation-run-${runId}`);

describe('a run whose job is gone', () => {
  it('is queued again while it is fresh, and a repeated job sends each action once', async () => {
    const f = await standaloneRun(3);
    await expect(sweep()).resolves.toEqual({ requeued: 1, closed: 0 });
    expect((await jobOf(f.runId))!.data).toEqual({ type: 'execute-run', runId: f.runId });
    // Its job is waiting now.
    await expect(sweep()).resolves.toEqual({ requeued: 0, closed: 0 });

    await Promise.all([executeAutomationRun(f.runId), executeAutomationRun(f.runId)]);
    expect(await commandsOf(f.deviceIds)).toHaveLength(2);
    await queue.obliterate({ force: true });
    await expect(sweep()).resolves.toEqual({ requeued: 0, closed: 0 });
  });

  it('is found by the minute tick', async () => {
    const f = await standaloneRun(3);
    await __testOnly.processScheduleTick(new Date().toISOString());
    expect(await jobOf(f.runId)).toBeDefined();
  });

  it('is closed instead when nothing would recognize a repeat, unless its job still waits', async () => {
    const [lost, waiting] = [await standaloneRun(31, { manual: true }), await standaloneRun(31, { manual: true })];
    await queue.add('execute-run', { type: 'execute-run', runId: waiting.runId }, { jobId: `automation-run-${waiting.runId}` });
    await expect(sweep()).resolves.toEqual({ requeued: 0, closed: 1 });
    expect((await runRow(waiting.runId)).status).toBe('running');
    const row = await runRow(lost.runId);
    expect(row.status).toBe('failed');
    expect(JSON.stringify(row.logs)).toContain('Run it again if it is still needed');
    await executeAutomationRun(lost.runId);
    expect(await commandsOf(lost.deviceIds)).toHaveLength(0);
  });

  it('is not closed while it may still be queued: its transaction can have taken minutes', async () => {
    const f = await standaloneRun(29, { manual: true });
    await expect(sweep()).resolves.toEqual({ requeued: 0, closed: 0 });
    expect((await runRow(f.runId)).status).toBe('running');
    // Its job is written after the commit, and does its work.
    await queue.add('execute-run', { type: 'execute-run', runId: f.runId }, { jobId: `automation-run-${f.runId}` });
    await sweep();
    await executeAutomationRun(f.runId);
    expect(await commandsOf(f.deviceIds)).toHaveLength(2);
  });

  it.each([3, 45, 7 * 60])("is left to the policy scan when a compliance policy started it, %d minutes ago", async (age) => {
    const f = await standaloneRun(age, { manual: true });
    await getTestDb().update(automationRuns).set({ triggeredBy: `policy:${randomUUID()}` }).where(eq(automationRuns.id, f.runId));
    await expect(sweep()).resolves.toEqual({ requeued: 0, closed: 0 });
    expect(await runRow(f.runId)).toMatchObject({ status: 'running', completedAt: null });
    expect(await jobOf(f.runId)).toBeUndefined();
  });

  it('is closed when a compliance rule of a configuration policy started it: nothing else looks at it', async () => {
    const f = await standaloneRun(45, { manual: true });
    await getTestDb().update(automationRuns).set({ triggeredBy: `config-policy-compliance:${randomUUID()}` }).where(eq(automationRuns.id, f.runId));
    await expect(sweep()).resolves.toEqual({ requeued: 0, closed: 1 });
    expect(await runRow(f.runId)).toMatchObject({ status: 'failed' });
  });

  describe('behind a long queue', () => {
    const put = async (runId: string, state: 'waiting' | 'delayed' | 'prioritized' | 'active') => {
      await queue.add('execute-run', { type: 'execute-run', runId }, {
        jobId: `automation-run-${runId}`, ...(state === 'delayed' ? { delay: 3_600_000 } : state === 'prioritized' ? { priority: 5 } : {}),
      });
      if (state === 'active') {
        const puller = new Worker('automations', null, { connection: getBullMQConnection() });
        await puller.getNextJob(randomUUID());
        await puller.close();
      }
      expect(await (await jobOf(runId))!.getState()).toBe(state);
    };

    it.each(['waiting', 'delayed', 'prioritized', 'active'] as const)('is left to its job for an hour (%s)', async (state) => {
      const f = await standaloneRun(58);
      await put(f.runId, state);
      await expect(sweep()).resolves.toEqual({ requeued: 0, closed: 0 });
      expect((await runRow(f.runId)).status).toBe('running');
      await executeAutomationRun(f.runId);
      expect(await commandsOf(f.deviceIds)).toHaveLength(2);
    });

    it('is closed after one hour, and its job then sends nothing', async () => {
      const f = await standaloneRun(61);
      await put(f.runId, 'waiting');
      await expect(sweep()).resolves.toEqual({ requeued: 0, closed: 1 });
      const row = await runRow(f.runId);
      expect(row.status).toBe('failed');
      expect(JSON.stringify(row.logs)).toContain('did not start within 1 hour of its time');
      await executeAutomationRun(f.runId);
      expect(await commandsOf(f.deviceIds)).toHaveLength(0);
    });

    it('is closed by its own job when that comes first, and sends nothing', async () => {
      const [late, inTime] = [await standaloneRun(61), await standaloneRun(58)];
      for (const f of [late, inTime]) await __testOnly.processExecuteRun({ type: 'execute-run', runId: f.runId });
      expect(await runRow(late.runId)).toMatchObject({ status: 'failed' });
      expect(JSON.stringify((await runRow(late.runId)).logs)).toContain('did not start within 1 hour of its time');
      expect(await commandsOf(late.deviceIds)).toHaveLength(0);
      expect(await commandsOf(inTime.deviceIds)).toHaveLength(2);
    });

    it('is counted from its slot when a schedule started it, also when the run was recorded late', async () => {
      const [swept, started, inTime] = [await standaloneRun(20), await standaloneRun(20), await standaloneRun(20)];
      for (const [f, minutes] of [[swept, 62], [started, 62], [inTime, 50]] as const) {
        await getTestDb().update(automationRuns).set({ occurrenceKey: `schedule:${slotKey(minutes)}` }).where(eq(automationRuns.id, f.runId));
      }
      await __testOnly.processExecuteRun({ type: 'execute-run', runId: started.runId });
      await put(swept.runId, 'waiting');
      await put(inTime.runId, 'waiting');
      await expect(sweep()).resolves.toEqual({ requeued: 0, closed: 1 });
      expect([await runRow(swept.runId), await runRow(started.runId), await runRow(inTime.runId)].map((row) => row.status)).toEqual(['failed', 'failed', 'running']);
      expect(await commandsOf([...swept.deviceIds, ...started.deviceIds])).toHaveLength(0);
    });

    it('is not queued again either once its hour is over', async () => {
      const f = await standaloneRun(20);
      await getTestDb().update(automationRuns).set({ occurrenceKey: `schedule:${slotKey(62)}` }).where(eq(automationRuns.id, f.runId));
      await expect(sweep()).resolves.toEqual({ requeued: 0, closed: 1 });
      expect((await runRow(f.runId)).status).toBe('failed');
    });

    it('goes on, however late, when it had started and its job runs again', async () => {
      const f = await standaloneRun(200);
      await getTestDb().insert(automationRunDeviceResults).values({ runId: f.runId, deviceId: f.deviceIds[0]!, orgId: f.orgId });
      await getTestDb().insert(automationActionResults).values({
        runId: f.runId, deviceId: f.deviceIds[0]!, orgId: f.orgId, actionIndex: 0, actionType: 'execute_command',
      });
      await __testOnly.processExecuteRun({ type: 'execute-run', runId: f.runId });
      expect((await runRow(f.runId)).status).toBe('running');
      expect(await commandsOf(f.deviceIds)).toHaveLength(2);
    });

    it('is left to a job that is running, however late', async () => {
      const f = await standaloneRun(7 * 60);
      await put(f.runId, 'active');
      await expect(sweep()).resolves.toEqual({ requeued: 0, closed: 0 });
      expect((await runRow(f.runId)).status).toBe('running');
    });
  });

  it("is queued again when it answers a monitor's alert: its episode admits it once", async () => {
    const f = await standaloneRun(3, { manual: true });
    const monitorId = randomUUID();
    await getTestDb().transaction(async (tx) => {
      // The monitor itself does not matter here.
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      await tx.update(automations).set({ managedByMonitorId: monitorId }).where(eq(automations.id, f.automationId));
      await tx.insert(monitorEpisodes).values({ monitorId, deviceId: f.deviceIds[0]!, orgId: f.orgId, responseRunId: f.runId });
    });
    await expect(sweep()).resolves.toEqual({ requeued: 1, closed: 0 });
    expect(await jobOf(f.runId)).toBeDefined();
  });

  it('sends nothing when it is closed while its job starts', async () => {
    const f = await standaloneRun(31);
    let free!: () => void;
    const held = new Promise<void>((resolve) => { free = resolve; });
    let locked!: () => void;
    const isLocked = new Promise<void>((resolve) => { locked = resolve; });
    // What the pass does, stopped between its lock and its commit.
    const closing = getTestDb().transaction(async (tx) => {
      await tx.select().from(automationRuns).where(eq(automationRuns.id, f.runId)).for('update');
      locked();
      await held;
      await tx.update(automationRuns).set({ status: 'failed', completedAt: new Date() }).where(eq(automationRuns.id, f.runId));
    });
    await isLocked;
    const executing = executeAutomationRun(f.runId);
    await expect.poll(async () => (await getTestDb().execute(sql`
      SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%automation_runs%'`)).length, { timeout: 5_000 }).toBeGreaterThan(0);
    free();
    await closing;
    await expect(executing).resolves.toMatchObject({ status: 'failed' });
    expect(await commandsOf(f.deviceIds)).toHaveLength(0);
    expect(await actionsOf(f.runId)).toHaveLength(0);
    expect(await getTestDb().select().from(automationRunDeviceResults).where(eq(automationRunDeviceResults.runId, f.runId))).toEqual([]);
  });

  it('is left alone in its first two minutes', async () => {
    const f = await standaloneRun(1);
    await sweep();
    expect(await jobOf(f.runId)).toBeUndefined();
  });

  it('is not started again without its recorded devices', async () => {
    const f = await standaloneRun(3, { recordDevices: false });
    await expect(sweep()).resolves.toEqual({ requeued: 0, closed: 0 });
    expect((await runRow(f.runId)).status).toBe('running');
  });

  it('is closed after half an hour, says that nothing was sent, and a late job sends nothing', async () => {
    const f = await standaloneRun(31);
    await getTestDb().insert(automationRunDeviceResults).values(f.deviceIds.map((deviceId) => ({ runId: f.runId, deviceId, orgId: f.orgId })));
    await expect(sweep()).resolves.toEqual({ requeued: 0, closed: 1 });
    const row = await runRow(f.runId);
    expect(row.status).toBe('failed');
    expect(row.completedAt).not.toBeNull();
    expect(JSON.stringify(row.logs)).toContain('Nothing was sent to a device');
    const [device] = await getTestDb().select().from(automationRunDeviceResults).where(eq(automationRunDeviceResults.runId, f.runId));
    expect(device!.status).toBe('failed');

    await executeAutomationRun(f.runId);
    expect(await commandsOf(f.deviceIds)).toHaveLength(0);
    expect(publishEventMock).not.toHaveBeenCalled();
  });

  it('is found behind more than a page of runs whose jobs still wait', async () => {
    const f = await standaloneRun(3);
    const waiting = await getTestDb().insert(automationRuns).values(Array.from({ length: 210 }, () => ({
      // Read before the other two: the pass goes by age.
      occurrenceKey: `event:${randomUUID()}`, automationId: f.automationId, triggeredBy: 'recovery-integration', status: 'running' as const,
      devicesTargeted: 1, targetDeviceIds: f.deviceIds, startedAt: minutesAgo(4), createdAt: minutesAgo(4),
    }))).returning({ id: automationRuns.id });
    await queue.addBulk(waiting.map(({ id }) => ({
      name: 'execute-run', data: { type: 'execute-run', runId: id }, opts: { jobId: `automation-run-${id}` },
    })));
    const lost = await standaloneRun(3);
    await expect(sweep()).resolves.toEqual({ requeued: 2, closed: 0 });
    expect(await jobOf(f.runId)).toBeDefined();
    expect(await jobOf(lost.runId)).toBeDefined();
  });

  it('is closed when its devices were refused and the run never got its outcome', async () => {
    const f = await standaloneRun(40);
    await getTestDb().insert(automationRunDeviceResults).values(f.deviceIds.map((deviceId) => ({
      runId: f.runId, deviceId, orgId: f.orgId, status: 'failed' as const, updatedAt: minutesAgo(40),
    })));
    await expect(sweep()).resolves.toEqual({ requeued: 0, closed: 1 });
    expect((await runRow(f.runId)).status).toBe('failed');
    expect(await commandsOf(f.deviceIds)).toHaveLength(0);
  });

  it('does not claim that nothing was sent when the row has no record of it', async () => {
    const f = await standaloneRun(31, { recordDevices: false });
    await expect(sweep()).resolves.toEqual({ requeued: 0, closed: 1 });
    const logs = JSON.stringify((await runRow(f.runId)).logs);
    expect(logs).toContain('there is no record of what it sent');
    expect(logs).not.toContain('Nothing was sent');
  });

  it('does not stop the pass when one run cannot be handled', async () => {
    const [first, second] = [await standaloneRun(3), await standaloneRun(3)];
    const real = getAutomationQueue();
    const broken = new Proxy(real, {
      get: (target, key) => (key === 'getJob'
        ? async (id: string) => {
          if (id === `automation-run-${first.runId}`) throw new Error('synthetic queue error');
          return target.getJob(id);
        }
        : Reflect.get(target, key, target)),
    });
    await expect(sweepUnfinishedAutomationRuns(broken)).resolves.toEqual({ requeued: 1, closed: 0 });
    expect(await jobOf(second.runId)).toBeDefined();
  });
});

describe('a run that stopped half way', () => {
  /** Two devices; only the first action of the first device was sent. */
  async function halfway() {
    const f = await standaloneRun(120, { devices: 2 });
    await executeAutomationRun(f.runId);
    const actions = await actionsOf(f.runId);
    const sent = actions[0]!;
    const unsent = actions.slice(1);
    await getTestDb().update(automationActionResults).set({ status: 'pending', commandId: null })
      .where(inArray(automationActionResults.id, unsent.map((a) => a.id)));
    await getTestDb().delete(deviceCommands).where(inArray(deviceCommands.id, unsent.map((a) => a.commandId!)));
    publishEventMock.mockClear();
    return { ...f, sent };
  }

  it('is not started again: what was sent keeps its result, the rest is closed', async () => {
    const f = await halfway();
    await silence(f.runId, 20);
    await expect(sweep()).resolves.toEqual({ requeued: 0, closed: 0 });

    await silence(f.runId, 31);
    await expect(sweep()).resolves.toEqual({ requeued: 0, closed: 1 });
    expect(await jobOf(f.runId)).toBeUndefined();
    expect((await commandsOf(f.deviceIds)).map((c) => c.id)).toEqual([f.sent.commandId]);
    const actions = await actionsOf(f.runId);
    expect(actions.filter((a) => a.status === 'failed')).toHaveLength(3);
    expect(actions.find((a) => a.id === f.sent.id)!.status).toBe('queued');
    // One action is still on its way, so the run is too.
    expect((await runRow(f.runId)).status).toBe('running');

    await silence(f.runId, 31);
    await expect(sweep()).resolves.toEqual({ requeued: 0, closed: 0 });
    await applyAutomationActionTerminal({
      commandId: f.sent.commandId!, terminalStatus: 'succeeded', source: 'command', completedAt: new Date(),
    });
    expect((await runRow(f.runId)).status).toBe('failed');
  });

  it('is closed although many runs that wait for their job take the time of the pass', async () => {
    const f = await halfway();
    await silence(f.runId, 31);
    for (let i = 0; i < 3; i += 1) {
      const waiting = await standaloneRun(58);
      await queue.add('execute-run', { type: 'execute-run', runId: waiting.runId }, { jobId: `automation-run-${waiting.runId}` });
    }
    let now = Date.now();
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const jobs = getAutomationQueue();
    const getJob = jobs.getJob.bind(jobs);
    // Redis is slow.
    vi.spyOn(jobs, 'getJob').mockImplementation(async (id) => { now += 15_000; return getJob(id); });
    try {
      await expect(sweep()).resolves.toEqual({ requeued: 0, closed: 1 });
    } finally {
      vi.restoreAllMocks();
    }
    expect((await actionsOf(f.runId)).filter((a) => a.status === 'failed')).toHaveLength(3);
  });

  it('is closed when a compliance policy started it, too: the policy scan looks at runs that sent nothing', async () => {
    const f = await standaloneRun(45);
    await executeAutomationRun(f.runId);
    await queue.obliterate({ force: true });
    await getTestDb().update(automationRuns).set({ triggeredBy: `policy:${randomUUID()}` }).where(eq(automationRuns.id, f.runId));
    await getTestDb().update(automationActionResults).set({ status: 'pending' })
      .where(and(eq(automationActionResults.runId, f.runId), eq(automationActionResults.actionIndex, 1)));
    await silence(f.runId, 31);
    await expect(sweep()).resolves.toEqual({ requeued: 0, closed: 1 });
    expect((await actionsOf(f.runId))[1]).toMatchObject({ status: 'failed' });
  });

  it('that left its offline device out, as its action says, gets its outcome and nothing is started later', async () => {
    const t = await tenant();
    const automationId = await automation(t.orgId, t.deviceIds, {
      onFailure: 'stop',
      actions: [
        { type: 'execute_command', command: 'synthetic-first', whenOffline: 'skip' },
        { type: 'execute_command', command: 'synthetic-second' },
      ],
    });
    await getTestDb().update(devices).set({ status: 'offline' }).where(inArray(devices.id, t.deviceIds));
    const [run] = await getTestDb().insert(automationRuns).values({
      automationId, triggeredBy: 'recovery-integration', occurrenceKey: `event:${randomUUID()}`, status: 'running', devicesTargeted: 1,
      targetDeviceIds: t.deviceIds, startedAt: minutesAgo(45), createdAt: minutesAgo(45),
    }).returning({ id: automationRuns.id });
    await executeAutomationRun(run!.id);
    const { status } = await runRow(run!.id);
    expect((await actionsOf(run!.id)).map((a) => a.status)).toEqual(['skipped', 'skipped']);
    // The process ended before it wrote the outcome, and the device is back.
    await getTestDb().update(automationRuns).set({ status: 'running', completedAt: null }).where(eq(automationRuns.id, run!.id));
    await getTestDb().update(devices).set({ status: 'online' }).where(inArray(devices.id, t.deviceIds));
    await silence(run!.id, 31);
    await expect(sweep()).resolves.toEqual({ requeued: 0, closed: 1 });
    expect((await runRow(run!.id)).status).toBe(status);
    expect(await commandsOf(t.deviceIds)).toEqual([]);
  });

  it('is left to a job that is still there', async () => {
    const f = await halfway();
    await silence(f.runId, 31);
    await queue.add('execute-run', { type: 'execute-run', runId: f.runId }, { jobId: `automation-run-${f.runId}` });
    await expect(sweep()).resolves.toEqual({ requeued: 0, closed: 0 });
  });

  it.each([
    { hours: 2, announced: true },
    { hours: 30, announced: false },
  ])('$hours hours old: outcome announced = $announced', async ({ hours, announced }) => {
    const f = await halfway();
    await getTestDb().update(automationActionResults).set({ status: 'succeeded', completedAt: new Date() })
      .where(eq(automationActionResults.id, f.sent.id));
    await getTestDb().update(automationRuns).set({ createdAt: minutesAgo(hours * 60) }).where(eq(automationRuns.id, f.runId));
    await silence(f.runId, 60);
    await expect(sweep()).resolves.toEqual({ requeued: 0, closed: 1 });
    expect((await runRow(f.runId)).status).toBe('failed');
    expect(publishEventMock.mock.calls.map((call) => call[0])).toEqual(announced ? ['automation.failed'] : []);
  });
});

/** An organization-assigned policy with one schedule item (read from its legacy columns). */
/** Every configuration policy write so far is this old: the look-back skips a slot from before the organization's last one. */
const ageConfiguration = (orgId: string, minutes = 600) => getTestDb().update(partnerExportConfigurationOrgState)
  .set({ updatedAt: minutesAgo(minutes) }).where(eq(partnerExportConfigurationOrgState.orgId, orgId));

async function policyItem(cron: string, changedMinutesAgo: number, assignedMinutesAgo = changedMinutesAgo, devices = 1) {
  const t = await tenant(devices);
  const at = minutesAgo(changedMinutesAgo);
  const [policy] = await getTestDb().insert(configurationPolicies)
    .values({ orgId: t.orgId, name: `Recovery ${randomUUID()}`, createdAt: at, updatedAt: at }).returning();
  const [link] = await getTestDb().insert(configPolicyFeatureLinks)
    .values({ configPolicyId: policy!.id, featureType: 'automation' }).returning();
  const [item] = await getTestDb().insert(configPolicyAutomations).values({
    featureLinkId: link!.id, name: 'Recovery item', enabled: true, triggerType: 'schedule', cronExpression: cron, timezone: 'UTC',
    actions: [{ type: 'execute_command', command: 'synthetic-recovery-policy' }], sortOrder: 0, createdAt: at, updatedAt: at,
  }).returning();
  await getTestDb().insert(configPolicyAssignments)
    .values({ configPolicyId: policy!.id, level: 'organization', targetId: t.orgId, priority: 0, createdAt: minutesAgo(assignedMinutesAgo) });
  // The inserts above may touch the policy row; its age is what this suite sets.
  await getTestDb().update(configurationPolicies).set({ updatedAt: at }).where(eq(configurationPolicies.id, policy!.id));
  await ageConfiguration(t.orgId, changedMinutesAgo);
  return { ...t, policyId: policy!.id, item: item! };
}

describe('a recorded configuration policy run', () => {
  async function recorded(ageMinutes: number, claimedBy?: string, shape: 'legacy' | 'item' = 'legacy') {
    const p = await policyItem('0 0 1 1 *', 600);
    const slot = slotKey(ageMinutes);
    const { runId } = await sys(() => recordConfigPolicyAutomationRun({
      automation: p.item, configPolicyId: p.policyId, targetDeviceIds: p.deviceIds,
      triggeredBy: `schedule:${slot}`, occurrenceKey: shape === 'legacy' ? `${p.item.id}:schedule:${slot}` : `${p.item.itemKey}:${randomUUID()}:schedule:${slot}`,
    }));
    await getTestDb().update(automationRuns).set({
      createdAt: minutesAgo(ageMinutes),
      ...(claimedBy ? { executionClaimedBy: claimedBy, executionClaimedAt: minutesAgo(ageMinutes) } : {}),
    }).where(eq(automationRuns.id, runId));
    return { ...p, runId, slot };
  }

  it('is queued again with what its row records, and runs once', async () => {
    const p = await recorded(3);
    await expect(sweep()).resolves.toEqual({ requeued: 1, closed: 0 });
    const job = (await jobOf(p.runId))!;
    expect(job.data).toEqual({
      type: 'execute-config-policy-run', configPolicyAutomationId: p.item.id, configPolicyId: p.policyId, runId: p.runId,
    });
    // Two jobs name it (the first one was only slow): one of them may run it.
    await __testOnly.processExecuteConfigPolicyRun(job.data as never, job.id!);
    await __testOnly.processExecuteConfigPolicyRun(job.data as never, 'the-first-job');
    expect(await commandsOf(p.deviceIds)).toHaveLength(1);
  });

  it.each(['legacy', 'item'] as const)('runs nothing when the policy was saved again meanwhile, and says so (%s occurrence)', async (shape) => {
    const p = await recorded(3, undefined, shape);
    // A save writes the item as a new row under its key, here with other actions.
    const { id: _id, ...rest } = p.item;
    await getTestDb().delete(configPolicyAutomations).where(eq(configPolicyAutomations.id, p.item.id));
    await getTestDb().insert(configPolicyAutomations).values({ ...rest, actions: [{ type: 'execute_command', command: 'synthetic-recovery-new' }] });
    await sweep();
    const job = await jobOf(p.runId);
    if (job) await __testOnly.processExecuteConfigPolicyRun(job.data as never, job.id!);
    expect(await commandsOf(p.deviceIds)).toHaveLength(0);
    const row = await runRow(p.runId);
    expect(row).toMatchObject({ status: 'failed', completedAt: expect.any(Date) });
    expect(JSON.stringify(row.logs)).toContain(RUN_ITEM_REPLACED_REASON);
  });

  it('is found under the job of its occurrence also after the policy was saved again', async () => {
    const p = await recorded(3, undefined, 'item');
    const [row] = await getTestDb().select({ key: automationRuns.occurrenceKey }).from(automationRuns).where(eq(automationRuns.id, p.runId));
    const jobId = configPolicySlotRunJobId(p.item.id, row!.key!.split(':')[1], p.policyId, p.slot);
    await enqueueConfigPolicyRun({
      type: 'execute-config-policy-run', configPolicyAutomationId: p.item.id, configPolicyId: p.policyId, runId: p.runId,
    }, jobId);
    const { id: _id, ...rest } = p.item;
    await getTestDb().delete(configPolicyAutomations).where(eq(configPolicyAutomations.id, p.item.id));
    await getTestDb().insert(configPolicyAutomations).values(rest);
    await expect(sweep()).resolves.toEqual({ requeued: 0, closed: 0 });
    expect(await jobOf(p.runId)).toBeUndefined();
  });

  it('goes back to the job that claimed it, which alone may run it', async () => {
    const p = await recorded(3, 'cp-automation-run-first');
    await expect(sweep()).resolves.toEqual({ requeued: 1, closed: 0 });
    expect((await queue.getJob('cp-automation-run-first'))!.data).toMatchObject({ runId: p.runId });
  });

  const quiet = (p: { policyId: string; item: { itemKey: string }; deviceIds: string[] }, runId: string) => sys(() => claimAutomationDevices({
    configPolicyId: p.policyId, itemKey: p.item.itemKey, runId, occurrenceKey: `${p.item.itemKey}:manual:${runId}`,
    deviceIds: p.deviceIds, quietPeriodMinutes: 1440,
  }));

  it('gives its devices back when the item was switched off before it started', async () => {
    const p = await recorded(1);
    await quiet(p, p.runId);
    await getTestDb().update(configPolicyAutomations).set({ enabled: false }).where(eq(configPolicyAutomations.id, p.item.id));
    await __testOnly.processExecuteConfigPolicyRun({
      type: 'execute-config-policy-run', configPolicyAutomationId: p.item.id, configPolicyId: p.policyId, runId: p.runId,
    } as never, 'the-job');
    expect((await runRow(p.runId)).status).toBe('cancelled');
    expect((await quiet(p, randomUUID())).allowed).toEqual(p.deviceIds);
  });

  it('gives its devices back when it stopped before it sent anything', async () => {
    const p = await recorded(120, 'a-lost-job');
    await quiet(p, p.runId);
    await getTestDb().insert(automationRunDeviceResults).values({ runId: p.runId, deviceId: p.deviceIds[0]!, orgId: p.orgId });
    await getTestDb().insert(automationActionResults).values({
      runId: p.runId, deviceId: p.deviceIds[0]!, orgId: p.orgId, actionIndex: 0, actionType: 'execute_command',
    });
    await silence(p.runId, 60);
    await expect(sweep()).resolves.toEqual({ requeued: 0, closed: 1 });
    expect((await quiet(p, randomUUID())).allowed).toEqual(p.deviceIds);
  });

  it('is left to the job of its occurrence, which has an id of its own', async () => {
    const p = await recorded(45);
    const jobId = configPolicySlotRunJobId(p.item.id, undefined, p.policyId, p.slot);
    await enqueueConfigPolicyRun({
      type: 'execute-config-policy-run', configPolicyAutomationId: p.item.id, configPolicyId: p.policyId, runId: p.runId,
    }, jobId);
    await expect(sweep()).resolves.toEqual({ requeued: 0, closed: 0 });
    // Nor is a second one queued beside it.
    await getTestDb().update(automationRuns).set({ createdAt: minutesAgo(3) }).where(eq(automationRuns.id, p.runId));
    await expect(sweep()).resolves.toEqual({ requeued: 0, closed: 0 });
    await __testOnly.processExecuteConfigPolicyRun((await queue.getJob(jobId))!.data as never, jobId);
    expect(await commandsOf(p.deviceIds)).toHaveLength(1);
  });

  it('that starts more than an hour late is closed by its job and gives its devices back, not by one that another job has claimed', async () => {
    // Recorded 20 minutes ago for a slot 62 minutes ago; claimed by its own job that ended before it sent anything; and claimed by another.
    const [late, own, others] = [await recorded(20), await recorded(62, 'the-job'), await recorded(62, 'another-job')];
    await getTestDb().update(automationRuns).set({ occurrenceKey: `${late.item.id}:schedule:${slotKey(62)}` }).where(eq(automationRuns.id, late.runId));
    await quiet(late, late.runId);
    for (const p of [late, own, others]) {
      await __testOnly.processExecuteConfigPolicyRun({
        type: 'execute-config-policy-run', configPolicyAutomationId: p.item.id, configPolicyId: p.policyId, runId: p.runId,
      } as never, 'the-job');
    }
    expect([await runRow(late.runId), await runRow(own.runId), await runRow(others.runId)].map((row) => row.status)).toEqual(['failed', 'failed', 'running']);
    expect(await commandsOf([...late.deviceIds, ...own.deviceIds, ...others.deviceIds])).toHaveLength(0);
    expect((await quiet(late, randomUUID())).allowed).toEqual(late.deviceIds);
  });

  it('is closed when it is too old to start', async () => {
    const p = await recorded(31);
    // In a system context, as the worker calls it: without one, row security hides every run.
    const claim = (runId: string) => sys(() => claimAutomationDevices({
      configPolicyId: p.policyId, itemKey: p.item.itemKey, runId, occurrenceKey: `${p.item.itemKey}:manual:${runId}`,
      deviceIds: p.deviceIds, quietPeriodMinutes: 1440,
    }));
    await claim(p.runId);
    await expect(sweep()).resolves.toEqual({ requeued: 0, closed: 1 });
    expect((await runRow(p.runId)).status).toBe('failed');

    // Its job comes after all: it runs nothing, and does not make the closed run look started.
    await expect(__testOnly.processExecuteConfigPolicyRun({
      type: 'execute-config-policy-run', configPolicyAutomationId: p.item.id, configPolicyId: p.policyId, runId: p.runId,
    } as never, `automation-run-${p.runId}`)).resolves.toEqual({ skipped: 'run_execution_claimed' });
    expect(await commandsOf(p.deviceIds)).toHaveLength(0);
    // So its devices are free for the next occurrence.
    expect((await claim(randomUUID())).allowed).toEqual(p.deviceIds);
  });
});

/** A one-hour window that suppresses automations for the whole organization, opened `openedMinutesAgo`. */
async function maintenanceWindow(orgId: string, openedMinutesAgo: number): Promise<void> {
  const [policy] = await getTestDb().insert(configurationPolicies).values({ orgId, name: `Window ${randomUUID()}` }).returning();
  const [link] = await getTestDb().insert(configPolicyFeatureLinks)
    .values({ configPolicyId: policy!.id, featureType: 'maintenance' }).returning();
  await getTestDb().insert(configPolicyMaintenanceSettings).values({
    featureLinkId: link!.id, recurrence: 'once', durationHours: 1, timezone: 'UTC', suppressAutomations: true,
    windowStart: minutesAgo(openedMinutesAgo).toISOString().slice(0, 19),
  });
  await getTestDb().insert(configPolicyAssignments)
    .values({ configPolicyId: policy!.id, level: 'organization', targetId: orgId, priority: 0 });
}

describe('a run and a maintenance window', () => {
  const execute = (p: { item: { id: string }; policyId: string; runId: string }) => __testOnly.processExecuteConfigPolicyRun({
    type: 'execute-config-policy-run', configPolicyAutomationId: p.item.id, configPolicyId: p.policyId, runId: p.runId,
  } as never, `automation-run-${p.runId}`);
  async function recordedRun(devices = 1) {
    const p = await policyItem('0 0 1 1 *', 600, 600, devices);
    const { runId } = await sys(() => recordConfigPolicyAutomationRun({
      automation: p.item, configPolicyId: p.policyId, targetDeviceIds: p.deviceIds,
      triggeredBy: `schedule:${slotKey(0)}`, occurrenceKey: `${p.item.id}:schedule:${slotKey(0)}`,
    }));
    return { ...p, runId };
  }

  it('does not start in a window that opened after it was recorded, and says so', async () => {
    const p = await recordedRun();
    await maintenanceWindow(p.orgId, 10);
    await expect(execute(p)).resolves.toEqual({ skipped: 'all_devices_in_maintenance' });
    expect(await runRow(p.runId)).toMatchObject({ status: 'skipped', skipReason: 'all_devices_in_maintenance' });
    expect(await commandsOf(p.deviceIds)).toHaveLength(0);
  });

  it('leaves out the devices that are in one, for good, and runs the others', async () => {
    const p = await recordedRun(2);
    const [inside, outside] = [p.deviceIds[0]!, p.deviceIds[1]!];
    await maintenanceWindow(p.orgId, 10);
    await inWindowOnly(p.orgId, inside);
    await expect(execute(p)).resolves.toEqual({ runId: p.runId });
    expect((await commandsOf(p.deviceIds)).map((c) => c.deviceId)).toEqual([outside]);
    const [row] = await getTestDb().select().from(automationRunDeviceResults)
      .where(and(eq(automationRunDeviceResults.runId, p.runId), eq(automationRunDeviceResults.deviceId, inside)));
    expect(row).toMatchObject({ status: 'skipped', error: expect.stringContaining('maintenance window') });

    // The window is over when the job comes a second time.
    await getTestDb().update(configPolicyMaintenanceSettings).set({ windowStart: minutesAgo(600).toISOString().slice(0, 19) });
    await execute(p);
    expect((await commandsOf(p.deviceIds)).map((c) => c.deviceId)).toEqual([outside]);
  });

  const inWindowOnly = (orgId: string, deviceId: string) => getTestDb().update(configPolicyAssignments).set({ level: 'device', targetId: deviceId })
    .where(sql`config_policy_id IN (SELECT id FROM configuration_policies WHERE org_id = ${orgId} AND name LIKE 'Window %')`);

  it('a job that comes again leaves out what the first attempt only prepared', async () => {
    const p = await recordedRun(3);
    const [sent, prepared, alsoPrepared] = [...p.deviceIds].sort() as [string, string, string];
    await execute(p);
    // As if the first attempt had stopped after one device.
    const unsent = (await actionsOf(p.runId)).filter((action) => action.deviceId !== sent);
    await getTestDb().update(automationActionResults).set({ status: 'pending', commandId: null })
      .where(inArray(automationActionResults.id, unsent.map((action) => action.id)));
    await getTestDb().delete(deviceCommands).where(inArray(deviceCommands.id, unsent.map((action) => action.commandId!)));
    await getTestDb().update(automationRunDeviceResults).set({ status: 'pending' })
      .where(and(eq(automationRunDeviceResults.runId, p.runId), inArray(automationRunDeviceResults.deviceId, [prepared, alsoPrepared])));
    await maintenanceWindow(p.orgId, 10);

    await expect(execute(p)).resolves.toEqual({ runId: p.runId });
    expect((await commandsOf(p.deviceIds)).map((c) => c.deviceId)).toEqual([sent]);
    expect((await actionsOf(p.runId)).map((action) => [action.deviceId, action.status])).toEqual([
      [sent, 'queued'], [prepared, 'skipped'], [alsoPrepared, 'skipped'],
    ]);
  });

  it('leaving a device out does not make the run look started', async () => {
    const p = await recordedRun(2);
    await maintenanceWindow(p.orgId, 10);
    await inWindowOnly(p.orgId, p.deviceIds[0]!);
    // The attempt stopped right after it left the device out.
    await getTestDb().update(automationRuns).set({
      createdAt: minutesAgo(3), executionClaimedBy: `automation-run-${p.runId}`, executionClaimedAt: minutesAgo(3),
    }).where(eq(automationRuns.id, p.runId));
    await leaveOutRunDevicesInMaintenance(p.runId, [p.deviceIds[0]!]);
    await expect(sweep()).resolves.toEqual({ requeued: 1, closed: 0 });
  });

  it('is not run on a device it left out when every other one is refused for its tenant', async () => {
    const partner = await createPartner();
    const [active, suspended] = [await createOrganization({ partnerId: partner.id }), await createOrganization({ partnerId: partner.id })];
    const deviceIn = async (orgId: string) => (await createDevice({
      orgId, siteId: (await createSite({ orgId }))!.id, hostname: `left-out-${randomUUID().slice(0, 6)}`,
    })).id;
    const [leftOut, refused] = [await deviceIn(active.id), await deviceIn(suspended.id)];
    const [policy] = await getTestDb().insert(configurationPolicies).values({ partnerId: partner.id, name: 'Partner item' }).returning();
    const [link] = await getTestDb().insert(configPolicyFeatureLinks).values({ configPolicyId: policy!.id, featureType: 'automation' }).returning();
    const [item] = await getTestDb().insert(configPolicyAutomations).values({
      featureLinkId: link!.id, name: 'Partner item', enabled: true, triggerType: 'schedule', cronExpression: '0 0 1 1 *', timezone: 'UTC',
      actions: [{ type: 'execute_command', command: 'synthetic-left-out' }], sortOrder: 0,
    }).returning();
    await getTestDb().insert(configPolicyAssignments).values({ configPolicyId: policy!.id, level: 'partner', targetId: partner.id, priority: 0 });
    const { runId } = await sys(() => recordConfigPolicyAutomationRun({
      automation: item!, configPolicyId: policy!.id, targetDeviceIds: [leftOut, refused],
      triggeredBy: `schedule:${slotKey(0)}`, occurrenceKey: `${item!.id}:schedule:${slotKey(0)}`,
    }));
    await maintenanceWindow(active.id, 10);
    await getTestDb().update(organizations).set({ status: 'suspended' }).where(eq(organizations.id, suspended.id));
    await execute({ item: item!, policyId: policy!.id, runId });
    expect(await commandsOf([leftOut, refused])).toEqual([]);
  });

  it.each([
    { name: 'was open at the time of the slot', openedMinutesAgo: 63, runs: false },
    { name: 'is open now', openedMinutesAgo: 2, runs: false },
    { name: 'was over before the slot', openedMinutesAgo: 70, runs: true },
  ])('a late slot and a window that $name', async ({ openedMinutesAgo, runs }) => {
    const at = minutesAgo(5);
    const p = await policyItem(`${at.getUTCMinutes()} ${at.getUTCHours()} * * *`, 600);
    await maintenanceWindow(p.orgId, openedMinutesAgo);
    await ageConfiguration(p.orgId);
    await __testOnly.processScheduleTick(new Date().toISOString());
    const slotKey = at.toISOString().slice(0, 16).replace(/[-T:]/g, '');
    const job = (await queue.getJob(`cp-automation-schedule-${p.item.id}-${p.policyId}-${slotKey}`))!;
    const result = await sys(() => __testOnly.processTriggerConfigPolicySchedule(job.data as never));
    expect(result).toEqual(runs ? { devicesQueued: 1 } : { skipped: 'all_devices_in_maintenance' });
  });
});

describe('a schedule slot that no scan took', () => {
  const scan = () => __testOnly.processScheduleTick(new Date().toISOString());
  /** A cron that is due once a day, `ago` minutes before now. */
  const dailyAt = (ago: number) => {
    const at = minutesAgo(ago);
    return { cron: `${at.getUTCMinutes()} ${at.getUTCHours()} * * *`, slotKey: at.toISOString().slice(0, 16).replace(/[-T:]/g, '') };
  };
  const scheduled = async (cron: string, changedMinutesAgo = 600) => {
    const t = await tenant();
    const id = await automation(t.orgId, t.deviceIds, {
      trigger: { type: 'schedule', cronExpression: cron, timezone: 'UTC' }, updatedAt: minutesAgo(changedMinutesAgo),
    });
    return { ...t, id };
  };
  const slotJob = (id: string, slotKey: string) => queue.getJob(`automation-schedule-${id}-${slotKey}`);

  it('is queued late, once, and makes one run', async () => {
    const { cron, slotKey } = dailyAt(5);
    const a = await scheduled(cron);
    await scan();
    const job = (await slotJob(a.id, slotKey))!;
    expect(job.data).toMatchObject({ type: 'trigger-schedule', automationId: a.id, slotKey });

    await __testOnly.processTriggerSchedule(job.data as never);
    await __testOnly.processTriggerSchedule(job.data as never);
    const runs = await getTestDb().select().from(automationRuns).where(eq(automationRuns.automationId, a.id));
    expect(runs.map((r) => r.occurrenceKey)).toEqual([`schedule:${slotKey}`]);

    // Its run row is what a later scan goes by, not the queue.
    await queue.obliterate({ force: true });
    await getTestDb().update(automations).set({ updatedAt: minutesAgo(600) }).where(eq(automations.id, a.id));
    await scan();
    expect(await slotJob(a.id, slotKey)).toBeUndefined();
  });

  it('is not queued when it is too old, or older than the last change of the automation', async () => {
    const old = dailyAt(17);
    const tooOld = await scheduled(old.cron);
    const recent = dailyAt(5);
    const justEdited = await scheduled(recent.cron, 2);
    await scan();
    expect(await slotJob(tooOld.id, old.slotKey)).toBeUndefined();
    expect(await slotJob(justEdited.id, recent.slotKey)).toBeUndefined();
  });

  it('is not asked again once its job decided not to run', async () => {
    const { cron, slotKey } = dailyAt(5);
    const a = await scheduled(cron);
    await scan();
    const job = (await slotJob(a.id, slotKey))!;
    await noteSlotDecided(job.id);
    // The queue keeps a completed job for a moment only.
    await queue.obliterate({ force: true });
    await scan();
    expect(await slotJob(a.id, slotKey)).toBeUndefined();
  });

  it('is not taken from a parent policy from before the own automations were removed', async () => {
    const { cron, slotKey } = dailyAt(5);
    const p = await policyItem(cron, 600);
    const [own] = await getTestDb().insert(configurationPolicies).values({
      orgId: p.orgId, parentPolicyId: p.policyId, name: `Recovery child ${randomUUID()}`, createdAt: minutesAgo(600), updatedAt: minutesAgo(600),
    }).returning();
    const [link] = await getTestDb().insert(configPolicyFeatureLinks)
      .values({ configPolicyId: own!.id, featureType: 'automation' }).returning();
    await getTestDb().update(configurationPolicies).set({ updatedAt: minutesAgo(600) }).where(eq(configurationPolicies.id, own!.id));
    await sys(() => removeFeatureLink(link!.id, own!.id, {
      codeAuthority: { scriptsExecute: true, devicesExecute: true, mfaSatisfied: true, canAccessOrg: () => true },
    }));
    const [row] = await getTestDb().select().from(configurationPolicies).where(eq(configurationPolicies.id, own!.id));
    expect(row!.updatedAt.getTime()).toBeGreaterThan(minutesAgo(1).getTime());
    await getTestDb().insert(configPolicyAssignments).values({
      configPolicyId: own!.id, level: 'organization', targetId: p.orgId, priority: 0, createdAt: minutesAgo(600),
    });
    await scan();
    expect(await queue.getJob(`cp-automation-schedule-${p.item.id}-${own!.id}-${slotKey}`)).toBeUndefined();
  });

  it.each([
    ['the assignment of another policy was removed', 'assignment'],
    ['another policy was deleted', 'policy'],
  ])('is not taken from before %s', async (_what, removed) => {
    const { cron, slotKey } = dailyAt(5);
    const p = await policyItem(cron, 600);
    const [closer] = await getTestDb().insert(configurationPolicies).values({ orgId: p.orgId, name: `Recovery closer ${randomUUID()}` }).returning();
    const [assignment] = await getTestDb().insert(configPolicyAssignments)
      .values({ configPolicyId: closer!.id, level: 'device', targetId: p.deviceIds[0]!, priority: 0 }).returning();
    // Everything so far is old; only what comes now is a change.
    await getTestDb().update(configurationPolicies).set({ updatedAt: minutesAgo(600) }).where(eq(configurationPolicies.orgId, p.orgId));
    await ageConfiguration(p.orgId);
    if (removed === 'assignment') await getTestDb().delete(configPolicyAssignments).where(eq(configPolicyAssignments.id, assignment!.id));
    else await getTestDb().delete(configurationPolicies).where(eq(configurationPolicies.id, closer!.id));
    await scan();
    expect(await queue.getJob(`cp-automation-schedule-${p.item.id}-${p.policyId}-${slotKey}`)).toBeUndefined();
  });

  it('gives an automation that is due every minute its current slot only', async () => {
    const a = await scheduled('* * * * *');
    await scan();
    const jobs = (await queue.getJobs(['waiting'])).filter((job) => job.data.automationId === a.id);
    expect(jobs).toHaveLength(1);
  });

  it('covers a configuration policy item, but not from before its assignment', async () => {
    const { cron, slotKey } = dailyAt(5);
    const settled = await policyItem(cron, 600);
    const assignedSince = await policyItem(cron, 600, 2);
    await scan();
    const jobId = (p: { item: { id: string }; policyId: string }) => `cp-automation-schedule-${p.item.id}-${p.policyId}-${slotKey}`;
    expect((await queue.getJob(jobId(settled)))!.data).toMatchObject({ slotKey, configPolicyId: settled.policyId });
    expect(await queue.getJob(jobId(assignedSince))).toBeUndefined();
  });
});
