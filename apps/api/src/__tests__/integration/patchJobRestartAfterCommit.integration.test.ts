/**
 * #14423 item 1: the restart a patch install owes, when the per-device patch
 * task records the install's result (`recordDeviceExecution`), is written in
 * that task's own system transaction and pushed only after it has committed,
 * with no DB context held. Pushed inside it, the restart reached the agent
 * before its row was visible (and would have been sent for a recording that
 * then rolled back), and with a second API process the relay refused it, so it
 * waited for a heartbeat.
 *
 * The task, the queue, the claim, the relay facade, the socket map and Postgres
 * are real; the agent's socket is a fake one on that map. What the facade is
 * asked to send is recorded on the way in, with whether a DB context was held
 * and what another connection could see of the restart at that moment.
 *
 * Only an install that a version before this one sent is recorded this way: its
 * task waited for the result and left the device without result rows. Here that
 * task is gone and the agent has answered.
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/patchJobRestartAfterCommit.integration.test.ts
 */
import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface Sent {
  agentId: string;
  type: string;
  contextHeld: boolean;
  /** The restart's row as another connection saw it when its push started. */
  restartVisible: boolean;
}

const transport = vi.hoisted(() => ({
  sent: [] as unknown[],
  peers: [] as string[],
  probe: undefined as ((frame: { id: string; type: string }) => Promise<boolean>) | undefined,
  /** Throws in the task's transaction right after the recording returned, so that transaction rolls back. */
  failAfterRecording: false,
  /** Holds the FIRST restart push (before the facade) until it resolves; `onHeld` is told when it is held. */
  holdFirstRestart: undefined as Promise<void> | undefined,
  heldRestartId: undefined as string | undefined,
  onHeld: undefined as (() => void) | undefined,
  /** The restart push throws before anything is written, as a process that died between the claim and the write. */
  restartPushThrows: false,
}));

vi.mock('../../services/agentCommandRelay', async (importActual) => {
  const actual = await importActual<typeof import('../../services/agentCommandRelay')>();
  const { hasDbAccessContext } = await import('../../db');
  return {
    ...actual,
    dispatchCommandToAgent: async (agentId: string, frame: Parameters<typeof actual.dispatchCommandToAgent>[1]) => {
      const contextHeld = hasDbAccessContext();
      if (frame.type === 'schedule_reboot' && transport.restartPushThrows) throw new Error('the process died before the write');
      if (frame.type === 'schedule_reboot' && transport.holdFirstRestart && transport.heldRestartId === undefined) {
        transport.heldRestartId = frame.id;
        transport.onHeld?.();
        await transport.holdFirstRestart;
      }
      const restartVisible = (await transport.probe?.(frame)) ?? false;
      transport.sent.push({ agentId, type: frame.type, contextHeld, restartVisible });
      return actual.dispatchCommandToAgent(agentId, frame);
    },
  };
});
vi.mock('../../services/patchJobFinalizer', async (importActual) => {
  const actual = await importActual<typeof import('../../services/patchJobFinalizer')>();
  const failingAfter = <A extends unknown[], R>(finalize: (...args: A) => Promise<R>) => async (...args: A): Promise<R> => {
    const recorded = await finalize(...args);
    if (transport.failAfterRecording) throw new Error('the task\'s transaction fails after the recording');
    return recorded;
  };
  // Both finalizers, so the case also holds against a recording that pushes as it records (main's).
  return {
    ...actual,
    finalizePatchJobDevice: failingAfter(actual.finalizePatchJobDevice),
    finalizePatchJobDeviceDeliveringAfterCommit: failingAfter(actual.finalizePatchJobDeviceDeliveringAfterCommit),
  };
});
vi.mock('../../services/instanceRegistry', async (importActual) => ({
  ...await importActual<typeof import('../../services/instanceRegistry')>(),
  provenPeerInstances: () => transport.peers,
}));

import './setup';
import { getTestDb } from './setup';
import { setupTestEnvironment } from './db-utils';
import { db, withSystemDbAccessContext } from '../../db';
import {
  configPolicyAssignments, configPolicyFeatureLinks, configPolicyPatchSettings, configurationPolicies,
  deviceCommands, devicePatches, devices, patchJobs, patchPolicies, patches,
} from '../../db/schema';
import { __testOnly as patchExecutorTestOnly } from '../../jobs/patchJobExecutor';
import { disconnectAgent, registerConnection } from '../../routes/agentWs';
import { claimPendingCommandsForDevice } from '../../services/commandDispatch';
import { executeReboot } from '../../services/patchRebootHandler';

const sent = () => transport.sent as Sent[];
const INSTALL_STDOUT = JSON.stringify({ success: true, installedCount: 1, failedCount: 0, rebootRequired: true, results: [] });

describe('the restart a patch install owes, from the per-device patch task (#14423)', () => {
  let env: Awaited<ReturnType<typeof setupTestEnvironment>>;

  beforeEach(async () => {
    env = await setupTestEnvironment({ scope: 'organization' });
    transport.sent.length = 0;
    transport.peers = [];
    transport.probe = undefined;
    transport.failAfterRecording = false;
    transport.holdFirstRestart = undefined;
    transport.heldRestartId = undefined;
    transport.onHeld = undefined;
    transport.restartPushThrows = false;
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  const connected: string[] = [];
  afterEach(() => {
    for (const agentId of connected.splice(0)) disconnectAgent(agentId);
    vi.restoreAllMocks();
  });

  /** An online device whose agent's socket is on this process, an auto-approved patch, a running job that restarts always. */
  async function fixture() {
    await withSystemDbAccessContext(async () => {
      const [ring] = await db.insert(patchPolicies).values({
        partnerId: env.partner.id, kind: 'ring', name: `restart ring ${randomUUID().slice(0, 8)}`, deferralDays: 0,
        autoApprove: { enabled: true, severities: ['critical'] }, categoryRules: [], excludeCategories: [], appRules: [],
      }).returning();
      const [policy] = await db.insert(configurationPolicies)
        .values({ orgId: env.organization.id, partnerId: null, name: 'restart patch policy', status: 'active' })
        .returning({ id: configurationPolicies.id });
      const [link] = await db.insert(configPolicyFeatureLinks)
        .values({ configPolicyId: policy!.id, featureType: 'patch', featurePolicyId: ring!.id, inlineSettings: {} })
        .returning({ id: configPolicyFeatureLinks.id });
      await db.insert(configPolicyPatchSettings).values({ featureLinkId: link!.id, sources: ['os'] });
      await db.insert(configPolicyAssignments).values({
        configPolicyId: policy!.id, level: 'organization', targetId: env.organization.id, priority: 0,
      });
    });
    const agentId = `restart-${randomUUID()}`;
    const [device] = await getTestDb().insert(devices).values({
      orgId: env.organization.id, siteId: env.site.id, agentId, hostname: `host-${randomUUID().slice(0, 8)}`,
      osType: 'windows', osVersion: 'test', architecture: 'x64', agentVersion: '0.0.0-test', status: 'online',
    }).returning();
    const [patch] = await getTestDb().insert(patches).values({
      source: 'microsoft', externalId: `KB${randomUUID().slice(0, 8)}`, title: 'restart patch', severity: 'critical',
      category: 'security', releaseDate: '2020-01-01', requiresReboot: true,
    }).returning();
    await getTestDb().insert(devicePatches).values({
      deviceId: device!.id, patchId: patch!.id, orgId: env.organization.id, status: 'pending',
      reportedSeverity: patch!.severity, reportedCategory: patch!.category,
    });
    const [job] = await getTestDb().insert(patchJobs).values({
      orgId: env.organization.id, name: 'restart test job', patches: { patchIds: [patch!.id] },
      targets: { deviceIds: [device!.id], deployment: { rebootPolicy: 'always' } },
      status: 'running', startedAt: new Date(), devicesTotal: 1, devicesPending: 1,
    }).returning();

    // Sent by a task that waited for the result and is gone; the agent has answered since. The task that
    // comes after it records the install, and owes the restart.
    await getTestDb().insert(deviceCommands).values({
      deviceId: device!.id, type: 'install_patches', status: 'completed', executedAt: new Date(), completedAt: new Date(),
      payload: { patchJobId: job!.id, patchIds: [patch!.id], patches: [{ id: patch!.id, externalId: patch!.externalId }] },
      result: { status: 'completed', exitCode: 0, stdout: INSTALL_STDOUT },
    });

    // The agent: takes every frame.
    const written: string[] = [];
    const frames: { id: string; type: string; payload?: Record<string, unknown> }[] = [];
    connected.push(agentId);
    registerConnection(agentId, {
      readyState: 1,
      send: (data: string) => {
        const frame = JSON.parse(data) as { id?: string; type: string };
        if (!frame.id) return;
        written.push(frame.type);
        frames.push(frame as { id: string; type: string; payload?: Record<string, unknown> });
      },
      close: () => {},
    } as never, { partnerId: env.partner.id, trustState: 'trusted', connectionToken: agentId });

    transport.probe = async (frame) => {
      if (frame.type !== 'schedule_reboot') return false;
      const [row] = await getTestDb().select({ id: deviceCommands.id }).from(deviceCommands).where(eq(deviceCommands.id, frame.id));
      return row !== undefined;
    };
    return { deviceId: device!.id, agentId, jobId: job!.id, written, frames };
  }

  const runDeviceTask = (jobId: string, deviceId: string) => patchExecutorTestOnly.processExecuteDevice({
    type: 'execute-patch-job-device', patchJobId: jobId, deviceId, orgId: env.organization.id,
  }) as Promise<{ success?: boolean; applied?: boolean }>;

  const restarts = (deviceId: string) => getTestDb()
    .select({ type: deviceCommands.type, status: deviceCommands.status, payload: deviceCommands.payload })
    .from(deviceCommands)
    .where(and(eq(deviceCommands.deviceId, deviceId), eq(deviceCommands.type, 'schedule_reboot')));

  it.each([
    ['one API process', []],
    ['another API process known', ['inst-b']],
  ] as const)('%s: pushed once, after the task\'s transaction committed, with no DB context held', async (_label, peers) => {
    transport.peers = [...peers];
    const fx = await fixture();

    expect(await runDeviceTask(fx.jobId, fx.deviceId)).toMatchObject({ success: true, applied: true });

    const restartSends = sent().filter(({ type }) => type === 'schedule_reboot');
    expect(restartSends).toEqual([{ agentId: fx.agentId, type: 'schedule_reboot', contextHeld: false, restartVisible: true }]);
    // The push has ended when the task returns: the frame is on the socket and its row is `sent`.
    expect(fx.written).toEqual(['schedule_reboot']);
    expect(await restarts(fx.deviceId)).toEqual([{
      type: 'schedule_reboot', status: 'sent',
      payload: expect.objectContaining({ reason: 'Reboot policy is always', source: 'patch_job', patchJobId: fx.jobId }),
    }]);
  }, 30_000);

  // Never pushed for a recording that rolled back: the restart's row went with it.
  it('a recording whose transaction rolls back pushes no restart and leaves no restart row', async () => {
    const fx = await fixture();
    transport.failAfterRecording = true;
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(runDeviceTask(fx.jobId, fx.deviceId)).rejects.toThrow('fails after the recording');

    expect(sent().filter(({ type }) => type === 'schedule_reboot')).toEqual([]);
    expect(fx.written).toEqual([]);
    expect(await restarts(fx.deviceId)).toEqual([]);
  }, 30_000);

  // The push takes a follow-up turn for the agent, as a result handler's does (`followUpAfterCommit`): a newer restart
  // schedule queued meanwhile on this process waits for it, and then for its answer (#15086), so the agent (which keeps
  // the last schedule it receives) ends with the newer one, not the older.
  it('a newer restart schedule sent while the task\'s restart is being pushed reaches the agent after it', async () => {
    const fx = await fixture();
    let release!: () => void;
    transport.holdFirstRestart = new Promise<void>((resolve) => { release = resolve; });
    const held = new Promise<void>((resolve) => { transport.onHeld = resolve; });

    const task = runDeviceTask(fx.jobId, fx.deviceId);
    await held;
    const newer = executeReboot(fx.deviceId, 'a newer schedule', {
      delayMinutes: 30, deferral: { allowDeferral: false, maxDeferrals: 0, deferralMinutes: 0 }, promptText: {},
      expectedOrgId: env.organization.id, commitBeforeDelivery: true,
    } as Parameters<typeof executeReboot>[2]);
    try {
      await new Promise((resolve) => { setTimeout(resolve, 400); });
      expect(fx.written).toEqual([]);
    } finally {
      release();
    }
    await expect(task).resolves.toMatchObject({ success: true, applied: true });
    await expect(newer).resolves.toMatchObject({ success: true });
    const restartsSent = fx.frames.filter(({ type }) => type === 'schedule_reboot');
    expect(restartsSent.map(({ id }) => id)).toEqual([transport.heldRestartId]);

    const heartbeat = async () => (await withSystemDbAccessContext(() => claimPendingCommandsForDevice(
      { deviceId: fx.deviceId, agentId: fx.agentId, installIncarnation: 1 },
    ))).map(({ payload }) => (payload as { reason: string }).reason);
    expect(await heartbeat()).toEqual([]);
    await getTestDb().update(deviceCommands).set({ status: 'completed', completedAt: new Date() })
      .where(eq(deviceCommands.id, transport.heldRestartId!));
    expect(await heartbeat()).toEqual(['a newer schedule']);
  }, 30_000);

  // The claim commits `sent` before the socket write. A process that dies in between leaves the restart `sent`,
  // which no heartbeat claims, and the retried task skips the device it already recorded. The retry gives a restart
  // of this job and device back to `pending` once its push has certainly ended (claimed longer ago than
  // STRANDED_RESTART_AFTER_MS) and the agent never answered it; a younger claim may still be under way and is left.
  it.each([
    ['the recording finalised the job', false],
    ['the job still runs (other devices pending)', true],
  ] as const)('%s: a retried task gives a restart stranded `sent` by a push that never wrote back to the heartbeat', async (_label, stillRunning) => {
    const fx = await fixture();
    transport.restartPushThrows = true;
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await expect(runDeviceTask(fx.jobId, fx.deviceId)).resolves.toMatchObject({ success: true, applied: true });
    expect(fx.written).toEqual([]);
    const stranded = await getTestDb()
      .select({ id: deviceCommands.id, status: deviceCommands.status, executedAt: deviceCommands.executedAt })
      .from(deviceCommands)
      .where(and(eq(deviceCommands.deviceId, fx.deviceId), eq(deviceCommands.type, 'schedule_reboot')));
    expect(stranded).toEqual([{ id: expect.any(String), status: 'sent', executedAt: expect.any(Date) }]);
    transport.restartPushThrows = false;
    if (stillRunning) {
      await getTestDb().update(patchJobs).set({ status: 'running', completedAt: null }).where(eq(patchJobs.id, fx.jobId));
    }

    // Retried at once: the claim is too young to call the push ended.
    await runDeviceTask(fx.jobId, fx.deviceId);
    expect((await restarts(fx.deviceId)).map(({ status }) => status)).toEqual(['sent']);

    // Retried after the push has certainly ended: back to `pending`, unclaimed, for the heartbeat.
    await getTestDb().update(deviceCommands)
      .set({ executedAt: new Date(Date.now() - 5 * 60_000) })
      .where(eq(deviceCommands.id, stranded[0]!.id));
    await runDeviceTask(fx.jobId, fx.deviceId);
    const [released] = await getTestDb()
      .select({ status: deviceCommands.status, executedAt: deviceCommands.executedAt })
      .from(deviceCommands)
      .where(eq(deviceCommands.id, stranded[0]!.id));
    expect(released).toEqual({ status: 'pending', executedAt: null });
    // Never a second restart row.
    expect(await restarts(fx.deviceId)).toHaveLength(1);
  }, 30_000);

  // Given back, it would reach the agent after the newer one and replace it (#15086).
  it.each([
    ['a newer one was answered: left as it is', { status: 'completed', completedAt: new Date() }, 'sent'],
    ['a newer one is with the agent: left as it is', { status: 'sent' }, 'sent'],
    ['the agent refused a newer one: given back', { status: 'failed', completedAt: new Date() }, 'pending'],
    ['an older one was answered: given back', { status: 'completed', completedAt: new Date(), createdAt: new Date(0) }, 'pending'],
    ['a newer command of another type is with the agent: given back', { type: 'refresh_inventory', status: 'sent' }, 'pending'],
    // The heartbeat takes both in the order they were created.
    ['a newer one still waits: given back, to go before it', { status: 'pending', executedAt: null }, 'pending'],
  ] as const)('a retried task and a stranded restart, when %s', async (_label, other, expected) => {
    const fx = await fixture();
    transport.restartPushThrows = true;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await runDeviceTask(fx.jobId, fx.deviceId);
    const old = new Date(Date.now() - 5 * 60_000);
    const [stranded] = await getTestDb().update(deviceCommands).set({ executedAt: old })
      .where(and(eq(deviceCommands.deviceId, fx.deviceId), eq(deviceCommands.type, 'schedule_reboot')))
      .returning({ id: deviceCommands.id });
    await getTestDb().insert(deviceCommands).values({
      deviceId: fx.deviceId, type: 'schedule_reboot', payload: { reason: 'other' }, executedAt: new Date(), ...other,
    });

    await runDeviceTask(fx.jobId, fx.deviceId);
    const [row] = await getTestDb().select({ status: deviceCommands.status }).from(deviceCommands).where(eq(deviceCommands.id, stranded!.id));
    expect(row!.status).toBe(expected);
  }, 30_000);

  // #16022: of two queued in one transaction the newer is the one written later, as the claim has it, and not the one with the higher id.
  it('a retried task leaves a stranded restart when one written after it at the same time is with the agent', async () => {
    const fx = await fixture();
    transport.restartPushThrows = true;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await runDeviceTask(fx.jobId, fx.deviceId);
    const [stranded] = await getTestDb().update(deviceCommands).set({ executedAt: new Date(Date.now() - 5 * 60_000) })
      .where(and(eq(deviceCommands.deviceId, fx.deviceId), eq(deviceCommands.type, 'schedule_reboot')))
      .returning({ id: deviceCommands.id });
    await getTestDb().insert(deviceCommands).values({
      id: '00000000-0000-4000-8000-000000000001', deviceId: fx.deviceId, type: 'schedule_reboot', payload: { reason: 'other' },
      status: 'sent', executedAt: new Date(),
      createdAt: sql`(SELECT created_at FROM device_commands WHERE id = ${stranded!.id}::uuid)`,
    });

    await runDeviceTask(fx.jobId, fx.deviceId);
    const [row] = await getTestDb().select({ status: deviceCommands.status }).from(deviceCommands).where(eq(deviceCommands.id, stranded!.id));
    expect(row!.status).toBe('sent');
  }, 30_000);

  // Only a restart the agent never answered, and only this job's.
  it('a retried task leaves an answered restart, and another job\'s, as they are', async () => {
    const fx = await fixture();
    await expect(runDeviceTask(fx.jobId, fx.deviceId)).resolves.toMatchObject({ success: true, applied: true });
    const [own] = await getTestDb().select({ id: deviceCommands.id }).from(deviceCommands)
      .where(and(eq(deviceCommands.deviceId, fx.deviceId), eq(deviceCommands.type, 'schedule_reboot')));
    const old = new Date(Date.now() - 5 * 60_000);
    await getTestDb().update(deviceCommands)
      .set({ status: 'completed', completedAt: old, executedAt: old })
      .where(eq(deviceCommands.id, own!.id));
    const [other] = await getTestDb().insert(deviceCommands).values({
      deviceId: fx.deviceId, type: 'schedule_reboot', status: 'sent', executedAt: old,
      payload: { reason: 'another job', patchJobId: randomUUID() },
    }).returning({ id: deviceCommands.id });
    // This job's, but its delivery deadline has passed: the reaper's to report, never the heartbeat's.
    const [lapsed] = await getTestDb().insert(deviceCommands).values({
      deviceId: fx.deviceId, type: 'schedule_reboot', status: 'sent', executedAt: old, deliverBy: new Date(Date.now() - 60_000),
      payload: { reason: 'lapsed', patchJobId: fx.jobId },
    }).returning({ id: deviceCommands.id });

    await runDeviceTask(fx.jobId, fx.deviceId);
    const after = await getTestDb().select({ id: deviceCommands.id, status: deviceCommands.status }).from(deviceCommands)
      .where(and(eq(deviceCommands.deviceId, fx.deviceId), eq(deviceCommands.type, 'schedule_reboot')));
    expect(after).toEqual(expect.arrayContaining([
      { id: own!.id, status: 'completed' },
      { id: other!.id, status: 'sent' },
      { id: lapsed!.id, status: 'sent' },
    ]));
  }, 30_000);
});
