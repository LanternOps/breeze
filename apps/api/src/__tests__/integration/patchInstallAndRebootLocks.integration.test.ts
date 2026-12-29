import './setup';

import { randomUUID } from 'node:crypto';

import { and, eq, inArray } from 'drizzle-orm';
import { beforeEach, describe, expect, it } from 'vitest';

import { db, withSystemDbAccessContext } from '../../db';
import {
  configPolicyAssignments,
  configPolicyFeatureLinks,
  configPolicyPatchSettings,
  configurationPolicies,
  deviceCommands,
  devicePatches,
  devices,
  patchJobs,
  patchPolicies,
  patches,
} from '../../db/schema';
import { __testOnly as patchExecutorTestOnly } from '../../jobs/patchJobExecutor';
import {
  hasRecentRebootCommand,
  lockRebootDecision,
  processRebootCandidate,
} from '../../jobs/maintenanceRebootWorker';
import { queueCommandForExecution } from '../../services/commandQueue';
import { setupTestEnvironment } from './db-utils';
import { getTestDb } from './setup';

/**
 * Two runs of the same work on two connections, against a real Postgres:
 *
 * - a redelivered per-device patch task (same job, same device) sends one
 *   `install_patches`, and the second run skips;
 * - two reboot sweeps reaching the same device send one reboot, and the second
 *   finds the first one's command.
 *
 * Each runs both interleavings: one after the other, and the first held in an
 * open transaction (lock taken, command row written, not committed) while the
 * second starts. The second must wait for the first to commit.
 */

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Runs `work` in a transaction and keeps it open until `release` is called. */
function holdOpen<T>(work: () => Promise<T>) {
  let release!: () => void;
  const mayCommit = new Promise<void>((resolve) => { release = resolve; });
  let signalDone!: () => void;
  const workDone = new Promise<void>((resolve) => { signalDone = resolve; });
  const committed = withSystemDbAccessContext(async () => {
    const out = await work();
    signalDone();
    await mayCommit;
    return out;
  });
  return { workDone, release, committed };
}

/** Tracks whether a promise has settled, to show that the second run is waiting. */
function track<T>(promise: Promise<T>) {
  const state = { settled: false };
  promise.then(() => { state.settled = true; }, () => { state.settled = true; });
  return state;
}

describe('a redelivered patch device task sends one install — real PostgreSQL', () => {
  let env: Awaited<ReturnType<typeof setupTestEnvironment>>;

  beforeEach(async () => {
    env = await setupTestEnvironment({ scope: 'organization' });
  });

  async function fixture() {
    await withSystemDbAccessContext(async () => {
      const [ring] = await db
        .insert(patchPolicies)
        .values({
          partnerId: env.partner.id,
          kind: 'ring',
          name: `lock ring ${randomUUID().slice(0, 8)}`,
          deferralDays: 0,
          autoApprove: { enabled: true, severities: ['critical'] },
          categoryRules: [],
          excludeCategories: [],
          appRules: [],
        })
        .returning();
      const [policy] = await db
        .insert(configurationPolicies)
        .values({ orgId: env.organization.id, partnerId: null, name: 'lock patch policy', status: 'active' })
        .returning({ id: configurationPolicies.id });
      const [link] = await db
        .insert(configPolicyFeatureLinks)
        .values({ configPolicyId: policy!.id, featureType: 'patch', featurePolicyId: ring!.id, inlineSettings: {} })
        .returning({ id: configPolicyFeatureLinks.id });
      await db.insert(configPolicyPatchSettings).values({ featureLinkId: link!.id, sources: ['os'] });
      await db.insert(configPolicyAssignments).values({
        configPolicyId: policy!.id, level: 'organization', targetId: env.organization.id, priority: 0,
      });
    });
    const [device] = await getTestDb()
      .insert(devices)
      .values({
        orgId: env.organization.id,
        siteId: env.site.id,
        agentId: `lock-${randomUUID()}`,
        hostname: `host-${randomUUID().slice(0, 8)}`,
        osType: 'linux',
        osVersion: 'test',
        architecture: 'x64',
        agentVersion: '0.0.0-test',
        // Offline: the install is queued for delivery and recorded in the same
        // transaction, so nothing waits on an agent.
        status: 'offline',
      })
      .returning();
    const [patch] = await getTestDb()
      .insert(patches)
      .values({
        source: 'microsoft',
        externalId: `KB${randomUUID().slice(0, 8)}`,
        title: 'lock patch',
        severity: 'critical',
        category: 'security',
        releaseDate: '2020-01-01',
        requiresReboot: false,
      })
      .returning();
    await getTestDb().insert(devicePatches).values({
      deviceId: device!.id, patchId: patch!.id, orgId: env.organization.id, status: 'pending',
      reportedSeverity: patch!.severity, reportedCategory: patch!.category,
    });
    const [job] = await getTestDb()
      .insert(patchJobs)
      .values({
        orgId: env.organization.id,
        name: 'lock test job',
        patches: { patchIds: [patch!.id] },
        targets: { deviceIds: [device!.id] },
        status: 'running',
        startedAt: new Date(),
        devicesTotal: 1,
        devicesPending: 1,
      })
      .returning();
    return { deviceId: device!.id, jobId: job!.id };
  }

  function runDeviceTask(jobId: string, deviceId: string) {
    return patchExecutorTestOnly.processExecuteDevice({
      type: 'execute-patch-job-device',
      patchJobId: jobId,
      deviceId,
      orgId: env.organization.id,
    }) as Promise<{ kind?: string; reason?: string }>;
  }

  async function installCommands(deviceId: string) {
    return getTestDb()
      .select({ id: deviceCommands.id })
      .from(deviceCommands)
      .where(and(eq(deviceCommands.deviceId, deviceId), eq(deviceCommands.type, 'install_patches')));
  }

  it('a second run after the first committed skips the device', async () => {
    const { jobId, deviceId } = await fixture();

    const first = await runDeviceTask(jobId, deviceId);
    const second = await runDeviceTask(jobId, deviceId);

    expect(first.kind).toBe('queued');
    expect(second).toMatchObject({ kind: 'skipped', reason: 'Install already sent for this job and device' });
    expect(await installCommands(deviceId)).toHaveLength(1);
  });

  it('a second run while the first is still open waits for it, then skips the device', async () => {
    const { jobId, deviceId } = await fixture();

    // The first run joins the held transaction: it takes the lock and writes
    // its command row, and nothing is committed yet.
    const first = holdOpen(() => runDeviceTask(jobId, deviceId));
    await first.workDone;
    const second = runDeviceTask(jobId, deviceId);
    const secondState = track(second);
    await sleep(400);
    expect(secondState.settled).toBe(false);

    first.release();
    const [a, b] = await Promise.all([first.committed, second]);

    expect(a.kind).toBe('queued');
    expect(b).toMatchObject({ kind: 'skipped', reason: 'Install already sent for this job and device' });
    expect(await installCommands(deviceId)).toHaveLength(1);
  });
});

describe('two reboot sweeps reaching the same device send one reboot — real PostgreSQL', () => {
  let env: Awaited<ReturnType<typeof setupTestEnvironment>>;

  beforeEach(async () => {
    env = await setupTestEnvironment({ scope: 'organization' });
  });

  async function onlineDevice() {
    const [device] = await getTestDb()
      .insert(devices)
      .values({
        orgId: env.organization.id,
        siteId: env.site.id,
        agentId: `reboot-lock-${randomUUID()}`,
        hostname: `host-${randomUUID().slice(0, 8)}`,
        osType: 'windows',
        osVersion: 'test',
        architecture: 'x64',
        agentVersion: '0.0.0-test',
        status: 'online',
        pendingReboot: true,
      })
      .returning();
    return device!;
  }

  /**
   * The sweep's own per-device decision with the real lock, the real
   * recent-reboot read and the real command queue; only the policy lookups
   * are fixed (a maintenance window is open and the device should reboot now).
   */
  function sweepDeps(delivered: string[]) {
    return {
      resolveMaintenanceConfigForDevice: async () => ({ rebootIfPending: true }),
      isInMaintenanceWindow: () => ({ active: true, windowEndsAt: new Date(Date.now() + 60 * 60 * 1000) }),
      lockRebootDecision,
      hasRecentRebootCommand,
      queueCommandForExecution,
      resolveRebootPlan: async () => ({ delayMinutes: 0, deferral: null, promptText: null }),
      rebootWarranted: () => true,
      decideRebootCommand: () => ({ type: 'reboot', payload: {} }),
      runAfterCommit: (label: string) => { delivered.push(label); },
    } as never as Parameters<typeof processRebootCandidate>[1];
  }

  function candidate(device: Awaited<ReturnType<typeof onlineDevice>>) {
    return {
      id: device.id,
      orgId: device.orgId,
      osType: device.osType,
      hostname: device.hostname,
      uptimeSeconds: 3600,
    } as Parameters<typeof processRebootCandidate>[0];
  }

  async function rebootCommands(deviceId: string) {
    return getTestDb()
      .select({ id: deviceCommands.id })
      .from(deviceCommands)
      .where(and(eq(deviceCommands.deviceId, deviceId), inArray(deviceCommands.type, ['reboot', 'schedule_reboot'])));
  }

  it('a second sweep after the first committed finds the reboot and sends none', async () => {
    const device = await onlineDevice();
    const delivered: string[] = [];

    const first = await withSystemDbAccessContext(() => processRebootCandidate(candidate(device), sweepDeps(delivered)));
    const second = await withSystemDbAccessContext(() => processRebootCandidate(candidate(device), sweepDeps(delivered)));

    expect(first).toEqual({ issued: true, reason: 'issued' });
    expect(second).toEqual({ issued: false, reason: 'recent-reboot-command' });
    expect(await rebootCommands(device.id)).toHaveLength(1);
    expect(delivered).toHaveLength(1);
  });

  it('a second sweep while the first is still open waits for it, then sends none', async () => {
    const device = await onlineDevice();
    const delivered: string[] = [];

    const first = holdOpen(() => processRebootCandidate(candidate(device), sweepDeps(delivered)));
    await first.workDone;
    const second = withSystemDbAccessContext(() => processRebootCandidate(candidate(device), sweepDeps(delivered)));
    const secondState = track(second);
    await sleep(400);
    expect(secondState.settled).toBe(false);

    first.release();
    const [a, b] = await Promise.all([first.committed, second]);

    expect(a).toEqual({ issued: true, reason: 'issued' });
    expect(b).toEqual({ issued: false, reason: 'recent-reboot-command' });
    expect(await rebootCommands(device.id)).toHaveLength(1);
    expect(delivered).toHaveLength(1);
  });
});
