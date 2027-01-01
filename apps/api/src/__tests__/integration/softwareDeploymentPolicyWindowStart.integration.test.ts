/**
 * The scheduler's step for `policy_window` deployments and the start of their
 * devices: which rows are looked at, what becomes of each, and that nothing that
 * runs at the same time can start a device twice or leave it waiting for ever.
 * The first part holds what the tick does for the other schedules.
 *
 * Real Postgres and Redis, real connections, no guessed sleeps. The pairs run in
 * both arrivals: one path is held still with its locks, and the other one starts
 * then.
 *
 * Run (needs `pnpm test-stack up`):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts --maxWorkers 1 \
 *     src/__tests__/integration/softwareDeploymentPolicyWindowStart.integration.test.ts
 */
import './setup';
import { asc, eq, inArray } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { deploymentResults, deviceCommands, maintenanceWindows, softwareCatalog, softwareDeployments, softwareVersions } from '../../db/schema';
import { resetDueCursorForTests, runSoftwareDeploymentSchedulerTick } from '../../jobs/softwareDeploymentScheduler';
import { fingerprintSoftwareVersionDependency } from '../../services/softwareDependencyIdentity';
import { endOpenPaths } from './helpers/heldLocks';
import { createPolicyWindowDeployment, seedWindowOrganizations, type WindowOrganization } from './policyWindowDeployment.fixtures';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

let first: WindowOrganization;

beforeEach(async () => {
  if (!process.env.DATABASE_URL) return;
  ({ first } = await seedWindowOrganizations());
  resetDueCursorForTests();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await endOpenPaths();
});

const result = async (id: string) => (await getTestDb().select().from(deploymentResults).where(eq(deploymentResults.id, id)))[0]!;
const commandsOf = (deviceId: string) => getTestDb().select().from(deviceCommands).where(eq(deviceCommands.deviceId, deviceId));
async function fingerprintOfPackage(): Promise<string> {
  const [found] = await getTestDb().select({ version: softwareVersions, catalog: softwareCatalog }).from(softwareVersions)
    .innerJoin(softwareCatalog, eq(softwareCatalog.id, softwareVersions.catalogId)).where(eq(softwareVersions.id, first.versionId));
  return fingerprintSoftwareVersionDependency(found!.version, found!.catalog);
}

// ── Today: the other schedules ──────────────────────────────────────────────

describe('the other schedules keep what the tick does for them', () => {
  /** A deployment of another schedule with two devices, as its create makes it. */
  async function deployAs(name: string, set: Partial<typeof softwareDeployments.$inferInsert>) {
    const { deploymentId, rows } = await createPolicyWindowDeployment({ org: first, rows: ['waiting', 'waiting'], name });
    await getTestDb().update(softwareDeployments).set({ dependencyFingerprint: await fingerprintOfPackage(), ...set })
      .where(eq(softwareDeployments.id, deploymentId));
    await getTestDb().update(deploymentResults)
      .set({ windowNextCheckAt: null, windowOpensAt: null, windowClosesAt: null, windowWaitUntil: null })
      .where(eq(deploymentResults.deploymentId, deploymentId));
    return { deploymentId, rows };
  }

  runDb('due ones start all their devices at once, the oldest first, with the standard deadline; the others stay', async () => {
    const [window] = await getTestDb().insert(maintenanceWindows).values({
      orgId: first.orgId, name: 'Window', targetType: 'all', status: 'scheduled',
      startTime: new Date(Date.now() - HOUR), endTime: new Date(Date.now() + HOUR),
    }).returning({ id: maintenanceWindows.id });
    const later = await deployAs('later', { scheduleType: 'scheduled', scheduledAt: new Date(Date.now() + DAY) });
    const young = await deployAs('young', { scheduleType: 'scheduled', scheduledAt: new Date(Date.now() - MINUTE) });
    const inWindow = await deployAs('in window', { scheduleType: 'maintenance', maintenanceWindowId: window!.id });
    const changed = await deployAs('changed', { scheduleType: 'scheduled', scheduledAt: new Date(Date.now() - 2 * MINUTE), dependencyFingerprint: 'f'.repeat(64) });
    const order: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => {
      const started = /Dispatched deployment (\S+)/.exec(String(line));
      if (started) order.push(started[1]!);
    });

    expect(await runSoftwareDeploymentSchedulerTick()).toEqual({ claimed: 3, skipped: 0, errors: 0 });
    expect(order).toEqual([inWindow.deploymentId, young.deploymentId]);
    for (const { rows } of [inWindow, young]) {
      for (const row of rows) {
        const [command, ...more] = await commandsOf(row.deviceId);
        expect(more).toEqual([]);
        expect(command).toMatchObject({ status: 'pending', type: 'software_install', payload: { retryCount: 0 } });
        expect(command!.deliverBy!.getTime() - Date.now()).toBeGreaterThan(160 * HOUR);
        expect(await result(row.resultId)).toMatchObject({
          status: 'pending', deviceCommandId: command!.id, retryCount: 0, errorMessage: null,
          dispatchedAt: null, windowNextCheckAt: null, windowOpensAt: null, windowClosesAt: null, windowWaitUntil: null,
        });
      }
    }
    for (const row of changed.rows) {
      expect(await result(row.resultId)).toMatchObject({ status: 'failed', errorMessage: expect.stringMatching(/changed/i), deviceCommandId: null });
    }
    const untouched = await getTestDb().select().from(deploymentResults)
      .where(inArray(deploymentResults.id, later.rows.map((row) => row.resultId))).orderBy(asc(deploymentResults.id));
    expect(untouched).toMatchObject([{ status: 'pending', deviceCommandId: null }, { status: 'pending', deviceCommandId: null }]);

    expect(await runSoftwareDeploymentSchedulerTick()).toEqual({ claimed: 0, skipped: 0, errors: 0 });
  });
});
