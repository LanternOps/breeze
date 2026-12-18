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
 * The agent's result is written to the install's row directly, as the
 * transport does once its handler has run: the per-device task's poll is the
 * door that records it (the deferred door leaves a device with no result rows
 * to this task).
 *
 * Run:
 *   pnpm test-stack up
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/patchJobRestartAfterCommit.integration.test.ts
 */
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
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
}));

vi.mock('../../services/agentCommandRelay', async (importActual) => {
  const actual = await importActual<typeof import('../../services/agentCommandRelay')>();
  const { hasDbAccessContext } = await import('../../db');
  return {
    ...actual,
    dispatchCommandToAgent: async (agentId: string, frame: Parameters<typeof actual.dispatchCommandToAgent>[1]) => {
      const contextHeld = hasDbAccessContext();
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

    // The agent: takes every frame; answers the install as the transport records a result.
    const written: string[] = [];
    connected.push(agentId);
    registerConnection(agentId, {
      readyState: 1,
      send: (data: string) => {
        const frame = JSON.parse(data) as { id?: string; type: string };
        if (!frame.id) return;
        written.push(frame.type);
        if (frame.type !== 'install_patches') return;
        setImmediate(() => {
          getTestDb().update(deviceCommands).set({
            status: 'completed', completedAt: new Date(), result: { status: 'completed', exitCode: 0, stdout: INSTALL_STDOUT },
          }).where(eq(deviceCommands.id, frame.id!)).then(
            () => {},
            (err: unknown) => { console.error('[test] recording the install result failed', err); });
        });
      },
      close: () => {},
    } as never, { partnerId: env.partner.id, trustState: 'trusted', connectionToken: agentId });

    transport.probe = async (frame) => {
      if (frame.type !== 'schedule_reboot') return false;
      const [row] = await getTestDb().select({ id: deviceCommands.id }).from(deviceCommands).where(eq(deviceCommands.id, frame.id));
      return row !== undefined;
    };
    return { deviceId: device!.id, agentId, jobId: job!.id, written };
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
    expect(fx.written).toEqual(['install_patches', 'schedule_reboot']);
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
    expect(fx.written).toEqual(['install_patches']);
    expect(await restarts(fx.deviceId)).toEqual([]);
  }, 30_000);
});
