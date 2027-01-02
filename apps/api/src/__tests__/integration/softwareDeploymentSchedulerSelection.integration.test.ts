/**
 * The scheduled dispatch of software deployments, on real PostgreSQL: which
 * deployments one tick reads, and what a claim does next to a cancel or a
 * device deletion that runs at the same time.
 *
 * The read applies the full due rule and returns the oldest due deployment
 * first. The read, the claim, the cancel and the deletion run as the
 * `breeze_app` role through the product code; the install fan-out is stubbed
 * unless a test asks for the real one.
 */
import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm';

const { fanoutMock, realFanout } = vi.hoisted(() => ({
  fanoutMock: vi.fn(),
  realFanout: { run: null as null | ((input: unknown) => Promise<unknown>) },
}));
vi.mock('../../services/softwareDeployment', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/softwareDeployment')>();
  realFanout.run = (input) => actual.buildAndDispatchSoftwareInstalls(input as never);
  return { ...actual, buildAndDispatchSoftwareInstalls: (...args: unknown[]) => fanoutMock(...args) };
});

import { db, runOutsideDbContext, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import {
  configPolicyAssignments,
  configPolicyFeatureLinks,
  configurationPolicies,
  deploymentResults,
  deviceCommands,
  devices,
  maintenanceWindows,
  softwareCatalog,
  softwareDeployments,
  softwareVersions,
} from '../../db/schema';
import {
  MAX_DEPLOYMENTS_PER_TICK,
  resetDueCursorForTests,
  runSoftwareDeploymentSchedulerTick,
} from '../../jobs/softwareDeploymentScheduler';
import type { AuthContext } from '../../middleware/auth';
import { purgeRemovedDevice } from '../../services/deviceLifecycle';
import { fingerprintSoftwareVersionDependency } from '../../services/softwareDependencyIdentity';
import { cancelSoftwareDeployment } from '../../services/softwareDeploymentLifecycle';
import { createDevice, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const WAIT = { timeout: 5_000, interval: 25 };

type WindowSpec = { from: number; to: number; status?: 'scheduled' | 'active' | 'completed' | 'cancelled' };
type DeploymentSpec = {
  name: string;
  scheduleType: 'immediate' | 'scheduled' | 'maintenance' | 'maintenance_window';
  scheduledAt?: Date;
  dispatchedAt?: Date;
  maintenanceWindowId?: string;
  resultStatus?: 'pending' | 'cancelled';
};
type FanoutInput = { deploymentId: string; deviceIds: string[] };

async function seedOrg({ deviceCount = 1, restorePoints = false } = {}) {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const deviceIds: string[] = [];
  for (let i = 0; i < deviceCount; i += 1) deviceIds.push((await createDevice({ orgId: org.id, siteId: site.id })).id);
  const [catalog] = await getTestDb().insert(softwareCatalog)
    .values({ orgId: org.id, name: 'Package' }).returning();
  const [version] = await getTestDb().insert(softwareVersions).values({
    catalogId: catalog!.id,
    version: '1.0.0',
    downloadUrl: 'https://downloads.example.test/package.exe',
    fileType: 'exe',
    originalFileName: 'package.exe',
  }).returning();
  const dependencyFingerprint = fingerprintSoftwareVersionDependency(version!, catalog!);
  if (restorePoints) {
    // With this policy the fan-out asks for a restore point per device, which it
    // records on a connection of its own.
    const [policy] = await getTestDb().insert(configurationPolicies)
      .values({ orgId: org.id, name: 'System Protection', status: 'active' }).returning();
    await getTestDb().insert(configPolicyFeatureLinks).values({
      configPolicyId: policy!.id,
      featureType: 'system_protection',
      inlineSettings: { beforePatching: true, beforeScripts: true, beforeSoftwareInstall: true, labelPrefix: 'Breeze' },
    });
    await getTestDb().insert(configPolicyAssignments)
      .values({ configPolicyId: policy!.id, level: 'organization', targetId: org.id, priority: 0 });
  }

  return {
    orgId: org.id,
    deviceIds,
    /** Start and end as offsets from now, in ms. */
    async window({ from, to, status = 'scheduled' }: WindowSpec): Promise<string> {
      const now = Date.now();
      const [row] = await getTestDb().insert(maintenanceWindows).values({
        orgId: org.id,
        name: 'Window',
        startTime: new Date(now + from),
        endTime: new Date(now + to),
        targetType: 'all',
        status,
      }).returning({ id: maintenanceWindows.id });
      return row!.id;
    },
    /** Rows are inserted in the given order, each with one result row per device. */
    async deployments(specs: DeploymentSpec[]): Promise<string[]> {
      const rows = await getTestDb().insert(softwareDeployments).values(specs.map((spec) => ({
        orgId: org.id,
        name: spec.name,
        softwareVersionId: version!.id,
        deploymentType: 'install',
        targetType: 'devices',
        targetIds: deviceIds,
        scheduleType: spec.scheduleType,
        scheduledAt: spec.scheduledAt ?? null,
        dispatchedAt: spec.dispatchedAt ?? null,
        maintenanceWindowId: spec.maintenanceWindowId ?? null,
        dependencyFingerprint,
      }))).returning({ id: softwareDeployments.id });
      await getTestDb().insert(deploymentResults).values(rows.flatMap((row, i) => deviceIds.map((deviceId) => ({
        deploymentId: row.id,
        deviceId,
        status: specs[i]!.resultStatus ?? ('pending' as const),
      }))));
      return rows.map((row) => row.id);
    },
  };
}

async function dispatchedNames(orgId: string): Promise<string[]> {
  const rows = await getTestDb().select({ name: softwareDeployments.name }).from(softwareDeployments)
    .where(and(eq(softwareDeployments.orgId, orgId), isNotNull(softwareDeployments.dispatchedAt)));
  return rows.map((row) => row.name).sort();
}

/** Sessions that wait for a lock right now. */
async function lockWaiters(): Promise<number> {
  const rows = await getTestDb().execute(sql`
    SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`);
  return rows.length;
}

/**
 * Limits, on the current transaction, how long it waits for a lock and how long
 * it may sit idle: a failed expectation then ends its test and not the suite.
 */
async function limitWaits(): Promise<void> {
  await db.execute(sql`
    SELECT set_config('lock_timeout', '5s', true), set_config('idle_in_transaction_session_timeout', '20s', true)`);
}

/** The real cancel, as a request of the organization runs it. `beforeCommit` runs while its transaction is still open. */
async function cancel(orgId: string, deploymentId: string, beforeCommit?: () => Promise<void>): Promise<void> {
  const context = { scope: 'organization' as const, orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [] };
  const result = await withDbAccessContext(context, async () => {
    await limitWaits();
    const cancelled = await cancelSoftwareDeployment({
      auth: { user: null } as unknown as AuthContext,
      permissions: undefined,
      orgId,
      deploymentId,
      payload: {},
      audit: () => undefined,
    });
    await beforeCommit?.();
    return cancelled;
  });
  expect(result.status).toBe(200);
}

function signal(): { promise: Promise<void>; fire: () => void } {
  let fire!: () => void;
  const promise = new Promise<void>((resolve) => { fire = resolve; });
  return { promise, fire };
}

const fannedOut = (): string[] =>
  fanoutMock.mock.calls.map(([input]) => (input as FanoutInput).deploymentId);

beforeEach(() => {
  resetDueCursorForTests();
  fanoutMock.mockReset();
  fanoutMock.mockImplementation(async (input: FanoutInput) => ({
    status: 'pending', dispatchedDeviceIds: input.deviceIds, deviceResults: [],
  }));
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('software deployment scheduler: which deployments one tick reads', () => {
  runDb.each(['maintenance', 'maintenance_window'] as const)(
    'returns the due deployments and none whose window is not open, schedule type %s',
    async (scheduleType) => {
      const org = await seedOrg();
      const other = await seedOrg();
      const notOpen = [
        await org.window({ from: -3 * HOUR, to: -2 * HOUR }),
        await org.window({ from: -HOUR, to: HOUR, status: 'cancelled' }),
        await org.window({ from: 2 * HOUR, to: 3 * HOUR }),
        // Open, but a window of another organization.
        await other.window({ from: -HOUR, to: HOUR }),
      ];
      await org.deployments(Array.from({ length: 5 * MAX_DEPLOYMENTS_PER_TICK }, (_, i) => ({
        name: `not-open-${i}`, scheduleType, maintenanceWindowId: notOpen[i % notOpen.length]!,
      })));
      const open = await org.window({ from: -10 * MINUTE, to: HOUR });
      const dueIds = await org.deployments([
        { name: 'due-scheduled', scheduleType: 'scheduled', scheduledAt: new Date(Date.now() - MINUTE) },
        { name: 'due-maintenance', scheduleType, maintenanceWindowId: open },
      ]);

      expect(await runSoftwareDeploymentSchedulerTick()).toEqual({ claimed: 2, skipped: 0, errors: 0 });

      expect(await dispatchedNames(org.orgId)).toEqual(['due-maintenance', 'due-scheduled']);
      expect(fannedOut().sort()).toEqual([...dueIds].sort());
    },
  );

  runDb('returns the oldest due deployments first, the rest on the next tick', async () => {
    const org = await seedOrg();
    const total = MAX_DEPLOYMENTS_PER_TICK + 3;
    const now = Date.now();
    // Inserted newest first, so the order of insertion is not the due order.
    await org.deployments(Array.from({ length: total - 1 }, (_, i) => ({
      name: `s-${i + 1}`, scheduleType: 'scheduled' as const, scheduledAt: new Date(now - (i + 1) * MINUTE),
    })));
    // A maintenance deployment is due from the start of its window: the oldest of all.
    const open = await org.window({ from: -30 * HOUR, to: HOUR });
    await org.deployments([{ name: 'oldest-maintenance', scheduleType: 'maintenance', maintenanceWindowId: open }]);

    expect(await runSoftwareDeploymentSchedulerTick()).toMatchObject({ claimed: MAX_DEPLOYMENTS_PER_TICK });
    const first = await dispatchedNames(org.orgId);
    expect(first).toContain('oldest-maintenance');
    // The three newest rows are the ones left.
    for (const name of ['s-1', 's-2', 's-3']) expect(first).not.toContain(name);

    expect(await runSoftwareDeploymentSchedulerTick()).toMatchObject({ claimed: 3 });
    expect(await dispatchedNames(org.orgId)).toHaveLength(total);
  });

  runDb('starts from the oldest due deployment again after a full page without a failed claim', async () => {
    const org = await seedOrg();
    const now = Date.now();
    await org.deployments(Array.from({ length: MAX_DEPLOYMENTS_PER_TICK + 1 }, (_, i) => ({
      name: `s-${i}`, scheduleType: 'scheduled' as const, scheduledAt: new Date(now - HOUR + i * 1000),
    })));
    expect(await runSoftwareDeploymentSchedulerTick()).toEqual({ claimed: MAX_DEPLOYMENTS_PER_TICK, skipped: 0, errors: 0 });

    // Created now, due since its window opened, before all the others.
    const open = await org.window({ from: -5 * HOUR, to: HOUR });
    await org.deployments([{ name: 'open-window', scheduleType: 'maintenance', maintenanceWindowId: open }]);

    expect(await runSoftwareDeploymentSchedulerTick()).toEqual({ claimed: 2, skipped: 0, errors: 0 });
    expect(await dispatchedNames(org.orgId)).toContain('open-window');
  });

  runDb('repeats a failed claim after the due deployments that follow it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const org = await seedOrg();
    const now = Date.now();
    const failingIds = new Set(await org.deployments(Array.from({ length: MAX_DEPLOYMENTS_PER_TICK }, (_, i) => ({
      name: `failing-${i}`, scheduleType: 'scheduled' as const, scheduledAt: new Date(now - HOUR - i * 1000),
    }))));
    await org.deployments([{ name: 'next', scheduleType: 'scheduled', scheduledAt: new Date(now - MINUTE) }]);
    fanoutMock.mockImplementation(async (input: FanoutInput) => {
      if (failingIds.has(input.deploymentId)) throw new Error('fan-out failed');
      return { status: 'pending', dispatchedDeviceIds: input.deviceIds, deviceResults: [] };
    });

    expect(await runSoftwareDeploymentSchedulerTick())
      .toEqual({ claimed: 0, skipped: 0, errors: MAX_DEPLOYMENTS_PER_TICK });
    expect(await runSoftwareDeploymentSchedulerTick()).toEqual({ claimed: 1, skipped: 0, errors: 0 });
    expect(await dispatchedNames(org.orgId)).toEqual(['next']);
    // The failed ones are still due and are read again.
    expect(await runSoftwareDeploymentSchedulerTick())
      .toEqual({ claimed: 0, skipped: 0, errors: MAX_DEPLOYMENTS_PER_TICK });
  });

  runDb('returns the due deployment and none that is cancelled', async () => {
    const org = await seedOrg();
    const now = Date.now();
    await org.deployments(Array.from({ length: 5 * MAX_DEPLOYMENTS_PER_TICK }, (_, i) => ({
      name: `cancelled-${i}`,
      scheduleType: 'scheduled' as const,
      scheduledAt: new Date(now - HOUR - i * 1000),
      resultStatus: 'cancelled' as const,
    })));
    await org.deployments([{ name: 'due', scheduleType: 'scheduled', scheduledAt: new Date(now - MINUTE) }]);

    expect(await runSoftwareDeploymentSchedulerTick()).toEqual({ claimed: 1, skipped: 0, errors: 0 });
    expect(await dispatchedNames(org.orgId)).toEqual(['due']);
  });

  runDb('a deployment cancelled before it was dispatched is not read, however it was scheduled', async () => {
    const org = await seedOrg();
    const open = await org.window({ from: -10 * MINUTE, to: HOUR });
    const ids = await org.deployments([
      { name: 'scheduled', scheduleType: 'scheduled', scheduledAt: new Date(Date.now() - MINUTE) },
      { name: 'maintenance', scheduleType: 'maintenance', maintenanceWindowId: open },
      { name: 'maintenance_window', scheduleType: 'maintenance_window', maintenanceWindowId: open },
    ]);
    for (const id of ids) await cancel(org.orgId, id);

    expect(await runSoftwareDeploymentSchedulerTick()).toEqual({ claimed: 0, skipped: 0, errors: 0 });
    expect(fanoutMock).not.toHaveBeenCalled();
    expect(await dispatchedNames(org.orgId)).toEqual([]);
    const statuses = await getTestDb().select({ status: deploymentResults.status }).from(deploymentResults)
      .where(inArray(deploymentResults.deploymentId, ids));
    expect(statuses.map((row) => row.status)).toEqual(['cancelled', 'cancelled', 'cancelled']);
  });
});

describe('software deployment scheduler: a claim next to a cancel or a device deletion', () => {
  const dueNow = (name: string): DeploymentSpec =>
    ({ name, scheduleType: 'scheduled', scheduledAt: new Date(Date.now() - MINUTE) });

  runDb('a cancel that commits while the deployment is being claimed wins: nothing is dispatched', async () => {
    const org = await seedOrg();
    const [id] = await org.deployments([dueNow('cancelled-first')]);
    // The cancel has done all its writes and not committed yet, so the read
    // still sees the deployment as due.
    const written = signal();
    const mayCommit = signal();
    const cancelling = cancel(org.orgId, id!, async () => { written.fire(); await mayCommit.promise; });
    await Promise.race([written.promise, cancelling]);

    const tick = runSoftwareDeploymentSchedulerTick();
    let dispatchedBeforeCommit = -1;
    try {
      // Until the claim waits for the cancel, or has gone past it.
      await vi.waitFor(async () => {
        if (fanoutMock.mock.calls.length === 0) expect(await lockWaiters()).toBeGreaterThan(0);
      }, WAIT);
      dispatchedBeforeCommit = fanoutMock.mock.calls.length;
    } finally {
      mayCommit.fire();
      await Promise.allSettled([cancelling, tick]);
    }

    await cancelling;
    expect(await tick).toMatchObject({ errors: 0 });
    expect(dispatchedBeforeCommit).toBe(0);
    expect(fanoutMock).not.toHaveBeenCalled();
  });

  runDb('a cancel that starts while the deployment is being claimed cancels the queued command', async () => {
    const org = await seedOrg();
    const [id] = await org.deployments([dueNow('cancelled-second')]);
    let cancelling: Promise<void> | undefined;
    // Stands in for the fan-out's writes, on the claim transaction: the command
    // row, then its link on the result row.
    fanoutMock.mockImplementation(async (input: FanoutInput) => {
      cancelling = runOutsideDbContext(() => cancel(org.orgId, id!));
      cancelling.catch(() => undefined);
      await vi.waitFor(async () => expect(await lockWaiters()).toBeGreaterThan(0), WAIT);
      const [command] = await db.insert(deviceCommands)
        .values({ deviceId: input.deviceIds[0]!, type: 'software_install', payload: {}, status: 'pending' })
        .returning({ id: deviceCommands.id });
      await db.update(deploymentResults).set({ deviceCommandId: command!.id })
        .where(eq(deploymentResults.deploymentId, id!));
      return { status: 'pending', dispatchedDeviceIds: input.deviceIds, deviceResults: [] };
    });

    expect(await runSoftwareDeploymentSchedulerTick()).toEqual({ claimed: 1, skipped: 0, errors: 0 });
    await cancelling;

    const [row] = await getTestDb()
      .select({ result: deploymentResults.status, command: deviceCommands.status })
      .from(deploymentResults)
      .innerJoin(deviceCommands, eq(deviceCommands.id, deploymentResults.deviceCommandId))
      .where(eq(deploymentResults.deploymentId, id!));
    expect(row).toEqual({ result: 'cancelled', command: 'cancelled' });
  });

  runDb('a cancel at any moment of the claim leaves no install behind', async () => {
    fanoutMock.mockImplementation((input: FanoutInput) => realFanout.run!(input));
    const org = await seedOrg({ deviceCount: 30, restorePoints: true });
    // The length of one claim, so that the cancels below are spread over it.
    await org.deployments([dueNow('measure')]);
    const startedAt = Date.now();
    expect(await runSoftwareDeploymentSchedulerTick()).toEqual({ claimed: 1, skipped: 0, errors: 0 });
    const claimMs = Date.now() - startedAt;

    const rounds = 16;
    for (let round = 0; round < rounds; round += 1) {
      const [id] = await org.deployments([dueNow(`round-${round}`)]);
      const tick = runSoftwareDeploymentSchedulerTick();
      await new Promise((resolve) => setTimeout(resolve, (claimMs * round) / rounds));
      const [cancelled, ticked] = await Promise.allSettled([cancel(org.orgId, id!), tick]);

      expect(cancelled, `round ${round}`).toMatchObject({ status: 'fulfilled' });
      expect(ticked, `round ${round}`).toMatchObject({ status: 'fulfilled', value: { errors: 0 } });
      const results = await getTestDb().select({ status: deploymentResults.status }).from(deploymentResults)
        .where(eq(deploymentResults.deploymentId, id!));
      expect(new Set(results.map((row) => row.status)), `round ${round}`).toEqual(new Set(['cancelled']));
      const queued = await getTestDb().select({ id: deviceCommands.id }).from(deviceCommands)
        .where(and(eq(deviceCommands.status, 'pending'), sql`${deviceCommands.payload}->>'deploymentId' = ${id}`));
      expect(queued, `round ${round}`).toHaveLength(0);
    }
  }, 120_000);

  runDb.each<[string, DeploymentSpec]>([
    ['was dispatched already', { ...dueNow('dispatched'), dispatchedAt: new Date() }],
    ['the scheduler never claims', { name: 'immediate', scheduleType: 'immediate' }],
  ])('a cancel does not wait for the row of a deployment that %s', async (_label, spec) => {
    const org = await seedOrg();
    const [id] = await org.deployments([spec]);
    const held = signal();
    const release = signal();
    const holder = getTestDb().transaction(async (tx) => {
      await tx.select({ id: softwareDeployments.id }).from(softwareDeployments)
        .where(eq(softwareDeployments.id, id!)).for('update');
      held.fire();
      await release.promise;
    });
    await Promise.race([held.promise, holder]);
    try {
      await cancel(org.orgId, id!);
    } finally {
      release.fire();
      await holder;
    }
    const results = await getTestDb().select({ status: deploymentResults.status }).from(deploymentResults)
      .where(eq(deploymentResults.deploymentId, id!));
    expect(results).toEqual([{ status: 'cancelled' }]);
  });

  runDb('a device deleted while its deployment is being claimed is left out, the other device gets its install', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const org = await seedOrg({ deviceCount: 2, restorePoints: true });
    const [deletedDevice, keptDevice] = org.deviceIds as [string, string];
    await getTestDb().update(devices).set({ status: 'decommissioned' }).where(eq(devices.id, deletedDevice));
    const [id] = await org.deployments([dueNow('one-device-deleted')]);

    const atFanout = signal();
    const mayFanOut = signal();
    fanoutMock.mockImplementation(async (input: FanoutInput) => {
      atFanout.fire();
      await mayFanOut.promise;
      return realFanout.run!(input);
    });
    let ticked = false;
    const tick = runSoftwareDeploymentSchedulerTick().finally(() => { ticked = true; });
    await Promise.race([atFanout.promise, tick]);

    let deleteWritten = false;
    const deletion = withSystemDbAccessContext(async () => {
      await limitWaits();
      await purgeRemovedDevice(db as never, deletedDevice, undefined, { force: true });
      deleteWritten = true;
      // Open until the fan-out waits for the device row, or is done.
      await vi.waitFor(async () => { if (!ticked) expect(await lockWaiters()).toBeGreaterThan(0); }, WAIT);
    });
    deletion.catch(() => undefined);
    try {
      // The fan-out goes on once the deletion has written, or waits itself.
      await vi.waitFor(async () => { if (!deleteWritten) expect(await lockWaiters()).toBeGreaterThan(0); }, WAIT);
    } finally {
      mayFanOut.fire();
      await Promise.allSettled([deletion, tick]);
    }

    await deletion;
    expect(await tick).toEqual({ claimed: 1, skipped: 0, errors: 0 });
    const results = await getTestDb()
      .select({ deviceId: deploymentResults.deviceId, command: deviceCommands.status })
      .from(deploymentResults)
      .leftJoin(deviceCommands, eq(deviceCommands.id, deploymentResults.deviceCommandId))
      .where(eq(deploymentResults.deploymentId, id!));
    expect(results).toEqual([{ deviceId: keptDevice, command: 'pending' }]);
  }, 60_000);
});
