// A rehearsal runs only steps that have a rehearsal form. Starting one through
// the real route is refused for any other plan, with the names of the groups in
// the way, and leaves no execution row. Only the queue is stubbed.
import './setup';

import { randomUUID } from 'node:crypto';
import { DR_REHEARSAL_STEP_TYPES, DR_STEP_TYPES } from '@breeze/shared/constants';
import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const enqueue = vi.hoisted(() => vi.fn(async (_executionId: string) => 'job'));
vi.mock('../../jobs/drExecutionWorker', () => ({ enqueueDrExecutionReconcile: enqueue }));

import {
  backupConfigs,
  backupJobs,
  backupSnapshots,
  devices,
  drExecutions,
  drPlanGroups,
  drPlans,
  organizationUsers,
} from '../../db/schema';
import { withSystemDbAccessContext } from '../../db';
import { drRoutes } from '../../routes/dr';
import { reconcileDrExecution } from '../../services/drExecutionService';
import { clearPermissionCache } from '../../services/permissions';
import { createOrganization, createSite, setupTestEnvironment } from './db-utils';
import { getTestDb } from './setup';

const dbCases = it.runIf(!!process.env.DATABASE_URL);
const REFUSED = DR_STEP_TYPES.filter((type) => !(DR_REHEARSAL_STEP_TYPES as readonly string[]).includes(type));

async function seedWorld() {
  const env = await setupTestEnvironment({ scope: 'organization', sessionWithSecondFactor: true });
  const orgId = env.organization.id;
  const sfx = randomUUID().slice(0, 8);
  const testDb = getTestDb();
  const [device] = await testDb.insert(devices).values({
    orgId, siteId: env.site.id, agentId: `dr-start-${sfx}`, hostname: `dr-start-${sfx}`, osType: 'linux',
    osVersion: '24.04', architecture: 'x86_64', agentVersion: 'test',
  }).returning({ id: devices.id });
  const [config] = await testDb.insert(backupConfigs).values({
    orgId, name: `dr-start-${sfx}`, type: 'file', provider: 'local', providerConfig: {},
  }).returning({ id: backupConfigs.id });
  const [job] = await testDb.insert(backupJobs).values({
    orgId, configId: config!.id, deviceId: device!.id, status: 'completed',
  }).returning({ id: backupJobs.id });
  const [snapshot] = await testDb.insert(backupSnapshots).values({
    orgId, jobId: job!.id, deviceId: device!.id, configId: config!.id, snapshotId: `snap-${sfx}`,
    timestamp: new Date(), bareMetalRestorable: true,
  }).returning({ id: backupSnapshots.id });

  const restoreConfig = (commandType: string, host = device!.id) => (commandType === 'BARE_METAL_REBUILD'
    ? { commandType, rebuildHostDeviceId: host }
    : { commandType, payload: { snapshotId: snapshot!.id } });
  const seedPlan = async (groups: Array<{ name: string; commandType: string; host?: string }>) => {
    const [plan] = await testDb.insert(drPlans).values({ orgId, name: `DR ${randomUUID()}`, status: 'active' })
      .returning({ id: drPlans.id });
    await testDb.insert(drPlanGroups).values(groups.map((group, sequence) => ({
      planId: plan!.id, orgId, name: group.name, sequence, devices: [device!.id],
      restoreConfig: restoreConfig(group.commandType, group.host),
    })));
    return plan!.id;
  };

  const app = new Hono();
  app.route('/dr', drRoutes);
  const start = async (planId: string, executionType: string) => {
    const res = await app.request(`/dr/plans/${planId}/execute`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ executionType }),
    });
    return { status: res.status, body: await res.json() as Record<string, any> };
  };
  const executionsOf = (planId: string) =>
    testDb.select({ id: drExecutions.id }).from(drExecutions).where(eq(drExecutions.planId, planId));
  return { env, orgId, seedPlan, start, executionsOf };
}

// Two step types belong to features that are hidden unless previewed.
beforeEach(() => {
  enqueue.mockClear();
  vi.stubEnv('BREEZE_PREVIEW_FEATURES', 'backup_vm_restore_new,backup_instant_boot');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

describe('starting a rehearsal through the route against real PostgreSQL', () => {
  dbCases.each(REFUSED)('refuses a plan with a %s group; its failover still starts', async (commandType) => {
    const { seedPlan, start, executionsOf } = await seedWorld();
    const planId = await seedPlan([
      { name: 'Rebuild tier', commandType: 'BARE_METAL_REBUILD' },
      { name: 'Restore tier', commandType },
    ]);

    const refused = await start(planId, 'rehearsal');
    expect(refused).toMatchObject({ status: 400, body: { error: 'rehearsal_not_supported', groups: ['Restore tier'] } });
    expect(refused.body.message).toContain('Restore tier');
    expect(await executionsOf(planId)).toHaveLength(0);
    expect(enqueue).not.toHaveBeenCalled();

    expect((await start(planId, 'failover')).status).toBe(201);
    expect(await executionsOf(planId)).toHaveLength(1);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  dbCases('starts the rehearsal of a plan that holds only bare-metal rebuild groups', async () => {
    const { seedPlan, start, executionsOf } = await seedWorld();
    const planId = await seedPlan([{ name: 'Rebuild tier', commandType: 'BARE_METAL_REBUILD' }]);
    expect((await start(planId, 'rehearsal')).status).toBe(201);
    expect(await executionsOf(planId)).toHaveLength(1);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  // The host is for rehearsals only. A failover must start whatever became of it.
  dbCases.each(['deleted', 'moved to another organization'])('a rebuild host that was %s stops no failover', async (fate) => {
    const { env, seedPlan, start, executionsOf } = await seedWorld();
    let host: string = randomUUID();
    if (fate !== 'deleted') {
      const other = await createOrganization({ partnerId: env.partner.id });
      const site = await createSite({ orgId: other.id, name: 'Other org site' });
      const [row] = await getTestDb().insert(devices).values({
        orgId: other.id, siteId: site.id, agentId: `dr-host-${host}`, hostname: 'dr-host', osType: 'linux',
        osVersion: '24.04', architecture: 'x86_64', agentVersion: 'test',
      }).returning({ id: devices.id });
      host = row!.id;
    }

    for (const executionType of ['failover', 'failback']) {
      const planId = await seedPlan([{ name: 'Rebuild tier', commandType: 'BARE_METAL_REBUILD', host }]);
      expect((await start(planId, executionType)).status, executionType).toBe(201);
      const [execution] = await executionsOf(planId);
      // The worker authorizes the group again before it runs it.
      const { execution: after } = await withSystemDbAccessContext(() => reconcileDrExecution(execution!.id));
      expect(after, executionType).toMatchObject({ authorizationState: 'authorized', authorizationDenialCode: null });
    }

    const planId = await seedPlan([{ name: 'Rebuild tier', commandType: 'BARE_METAL_REBUILD', host }]);
    expect((await start(planId, 'rehearsal')).status).toBeGreaterThanOrEqual(400);
    expect(await executionsOf(planId)).toHaveLength(0);
  });

  dbCases('names no group to a caller whose sites do not cover the plan', async () => {
    const { env, orgId, seedPlan, start, executionsOf } = await seedWorld();
    const planId = await seedPlan([{ name: 'Restore tier', commandType: 'hyperv_restore' }]);
    const elsewhere = await createSite({ orgId, name: 'Other site' });
    await getTestDb().update(organizationUsers).set({ siteIds: [elsewhere.id] })
      .where(and(eq(organizationUsers.userId, env.user.id), eq(organizationUsers.orgId, orgId)));
    await clearPermissionCache(env.user.id);

    const refused = await start(planId, 'rehearsal');
    expect(refused).toMatchObject({ status: 400, body: { error: 'rehearsal_not_supported', groups: [] } });
    expect(JSON.stringify(refused.body)).not.toContain('Restore tier');
    expect(await executionsOf(planId)).toHaveLength(0);
  });
});
