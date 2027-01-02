// The rebuild host is one of the devices a DR group names: the real routes
// judge it with the group's devices on every group write, and an answer shows
// it to readers who may open it. A device result updates the execution that
// recorded its command.
import './setup';

import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../jobs/drExecutionWorker', () => ({ enqueueDrExecutionReconcile: vi.fn(async () => 'job') }));

import { withSystemDbAccessContext } from '../../db';
import {
  backupConfigs, backupJobs, backupSnapshots, bareMetalRecoveries, deviceCommands, devices, drExecutions, drPlanGroups, drPlans, organizationUsers,
} from '../../db/schema';
import { backupRoutes } from '../../routes/backup';
import { handleDrCommandResult } from '../../routes/backup/drResultHandler';
import { drRoutes } from '../../routes/dr';
import { reconcileDrExecution, type DrExecutionResults } from '../../services/drExecutionService';
import { clearPermissionCache } from '../../services/permissions';
import { createOrganization, createSite, setupTestEnvironment } from './db-utils';
import { attestSnapshotForTest } from './restoreIntegrityFixture';
import { getTestDb } from './setup';

const dbCases = it.runIf(!!process.env.DATABASE_URL);
const OUTSIDE_ORG = 'One or more devices do not belong to this organization';

async function seedDevice(orgId: string, siteId: string) {
  const sfx = randomUUID().slice(0, 8);
  const [row] = await getTestDb().insert(devices).values({
    orgId, siteId, agentId: `dr-host-${sfx}`, hostname: `dr-host-${sfx}`, osType: 'linux', osVersion: '24.04',
    architecture: 'x86_64', agentVersion: 'test',
  }).returning({ id: devices.id });
  return row!.id;
}

const rebuild = (rebuildHostDeviceId?: string) => ({
  commandType: 'BARE_METAL_REBUILD', ...(rebuildHostDeviceId ? { rebuildHostDeviceId } : {}),
});

async function seedWorld({ scope = 'organization' }: { scope?: 'organization' | 'partner' } = {}) {
  const env = await setupTestEnvironment({ scope, sessionWithSecondFactor: true });
  const orgId = env.organization.id;
  const siteB = await createSite({ orgId, name: 'Site B' });
  const otherOrg = await createOrganization({ partnerId: env.partner.id });
  const otherSite = await createSite({ orgId: otherOrg.id, name: 'Other org site' });
  const device = await seedDevice(orgId, env.site.id);
  const hostA = await seedDevice(orgId, env.site.id);
  const hostB = await seedDevice(orgId, siteB.id);
  const hostElsewhere = await seedDevice(otherOrg.id, otherSite.id);
  const [plan] = await getTestDb().insert(drPlans).values({ orgId, name: `DR host ${randomUUID()}`, status: 'active' })
    .returning({ id: drPlans.id });
  const planId = plan!.id;

  const app = new Hono();
  app.route('/dr', drRoutes);
  app.route('/backup', backupRoutes);
  const call = async (method: string, path: string, body?: unknown, mount = '/dr') => {
    const res = await app.request(`${mount}${path}?orgId=${orgId}`, {
      method,
      headers: { Authorization: `Bearer ${env.token}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: await res.json() as Record<string, any> };
  };
  return {
    orgId, planId, device, hostA, hostB, hostElsewhere, call,
    seedGroup: async (host: string) => {
      const [group] = await getTestDb().insert(drPlanGroups).values({
        planId, orgId, name: 'Tier 1', sequence: 1, devices: [device], restoreConfig: rebuild(host),
      }).returning({ id: drPlanGroups.id });
      return group!.id;
    },
    groups: () => getTestDb().select().from(drPlanGroups).where(eq(drPlanGroups.planId, planId)),
    /** What a rebuild of the recovered device starts from. */
    seedSnapshot: async () => {
      const [config] = await getTestDb().insert(backupConfigs).values({
        orgId, name: 'DR host', type: 'file', provider: 'local', providerConfig: {},
      }).returning({ id: backupConfigs.id });
      const [job] = await getTestDb().insert(backupJobs).values({
        orgId, configId: config!.id, deviceId: device, status: 'completed',
      }).returning({ id: backupJobs.id });
      const [snapshot] = await getTestDb().insert(backupSnapshots).values({
        orgId, jobId: job!.id, deviceId: device, configId: config!.id, snapshotId: `snap-${randomUUID()}`,
        timestamp: new Date(), bareMetalRestorable: true, storageIdentity: `local::/tmp/dr-host-${randomUUID()}`,
      }).returning({ id: backupSnapshots.id });
      return snapshot!.id;
    },
    /** A group as an older row can hold it: the list is stored as given. */
    seedGroupOf: async (named: string[], restoreConfig: Record<string, unknown> = {}) => {
      await getTestDb().insert(drPlanGroups).values({ planId, orgId, name: 'Stored', sequence: 1, devices: named, restoreConfig });
    },
    seedRecovery: async (executingDeviceId: string, status: 'created' | 'completed') => {
      const [row] = await getTestDb().insert(bareMetalRecoveries).values({
        orgId, deviceId: device, identity: 'new', executingDeviceId, status,
        codeHash: randomUUID(), nonceHash: randomUUID(), codeExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
      }).returning({ id: bareMetalRecoveries.id });
      return row!.id;
    },
    restrictToSiteA: async () => {
      await getTestDb().update(organizationUsers).set({ siteIds: [env.site.id] })
        .where(and(eq(organizationUsers.userId, env.user.id), eq(organizationUsers.orgId, orgId)));
      await clearPermissionCache(env.user.id);
    },
  };
}

describe('the rebuild host of a DR group through the routes, on real PostgreSQL', () => {
  dbCases('creating a group judges the host with the devices', async () => {
    const w = await seedWorld();
    const create = (host: string) =>
      w.call('POST', `/plans/${w.planId}/groups`, { name: 'Tier 1', devices: [w.device], restoreConfig: rebuild(host) });

    expect(await create(w.hostElsewhere)).toEqual({ status: 403, body: { error: OUTSIDE_ORG } });
    expect(await create(randomUUID())).toEqual({ status: 403, body: { error: OUTSIDE_ORG } });
    expect((await create(w.hostB)).status).toBe(201);
    await w.restrictToSiteA();
    expect(await create(w.hostB)).toEqual({ status: 403, body: { error: 'site_access_denied' } });
    expect(await w.groups()).toHaveLength(1);
    expect((await create(w.hostA)).status).toBe(201);
  });

  dbCases('creating a plan with its groups judges every group as if it were added alone', async () => {
    const w = await seedWorld();
    const plansNamed = async (name: string) =>
      getTestDb().select({ id: drPlans.id }).from(drPlans).where(and(eq(drPlans.orgId, w.orgId), eq(drPlans.name, name)));
    const create = (name: string, second: Record<string, unknown>) => w.call('POST', '/plans', {
      name, groups: [{ name: 'Tier 1', devices: [w.device], restoreConfig: rebuild(w.hostA) }, { name: 'Tier 2', ...second }],
    });
    const outside = { status: 403, body: { error: OUTSIDE_ORG } };
    const denied = { status: 403, body: { error: 'site_access_denied' } };

    expect(await create('Refused', { devices: [w.hostElsewhere] })).toEqual(outside);
    expect(await create('Refused', { devices: [w.device], restoreConfig: rebuild(w.hostElsewhere) })).toEqual(outside);
    expect(await create('Refused', { restoreConfig: rebuild(randomUUID()) })).toEqual(outside);
    expect((await create('Unrestricted', { devices: [w.device], restoreConfig: rebuild(w.hostB) })).status).toBe(201);
    await w.restrictToSiteA();
    expect(await create('Refused', { devices: [w.hostB] })).toEqual(denied);
    expect(await create('Refused', { devices: [w.device], restoreConfig: rebuild(w.hostB) })).toEqual(denied);
    expect(await plansNamed('Refused')).toEqual([]);
    const created = await create('Own site', { devices: [w.device.toUpperCase(), w.device], restoreConfig: rebuild(w.hostA) });
    expect(created).toMatchObject({ status: 201, body: { data: { name: 'Own site' } } });
    expect(created.body.data.groups.map((group: { devices: string[] }) => group.devices)).toEqual([[w.device], [w.device]]);
  });

  dbCases('editing a group judges the host it proposes', async () => {
    const w = await seedWorld();
    const groupId = await w.seedGroup(w.hostA);
    const edit = (host: string) => w.call('PATCH', `/plans/${w.planId}/groups/${groupId}`, { restoreConfig: rebuild(host) });

    expect(await edit(w.hostElsewhere)).toEqual({ status: 403, body: { error: OUTSIDE_ORG } });
    await w.restrictToSiteA();
    expect(await edit(w.hostB)).toEqual({ status: 403, body: { error: 'site_access_denied' } });
    expect((await w.groups())[0]!.restoreConfig).toEqual(rebuild(w.hostA));
    expect((await edit(w.hostA)).status).toBe(200);
  });

  dbCases('a group write judges the host the group already names; a plan write judges the recovered devices', async () => {
    const w = await seedWorld();
    const groupId = await w.seedGroup(w.hostB);
    await w.restrictToSiteA();
    const denied = { status: 403, body: { error: 'site_access_denied' } };

    expect(await w.call('PATCH', `/plans/${w.planId}/groups/${groupId}`, { restoreConfig: rebuild() })).toEqual(denied);
    expect(await w.call('DELETE', `/plans/${w.planId}/groups/${groupId}`)).toEqual(denied);
    expect((await w.groups())[0]!.restoreConfig).toEqual(rebuild(w.hostB));
    expect(await w.call('PATCH', `/plans/${w.planId}`, { name: 'Renamed' }))
      .toMatchObject({ status: 200, body: { data: { name: 'Renamed' } } });
    expect(await w.call('DELETE', `/plans/${w.planId}`)).toMatchObject({ status: 200, body: { data: { status: 'archived' } } });
  });

  // The editor saves what it was shown: without the host it asks for another one.
  dbCases('a host that moved to another organization is not shown, and the group can be saved', async () => {
    const w = await seedWorld({ scope: 'partner' });
    const groupId = await w.seedGroup(w.hostElsewhere);

    const { body } = await w.call('GET', `/plans/${w.planId}`);
    const [shown] = body.data.groups;
    expect(shown).toMatchObject({ id: groupId, rebuildHostWithheld: true });
    expect(shown.restoreConfig).toEqual(rebuild());
    const saved = await w.call('PATCH', `/plans/${w.planId}/groups/${groupId}`, { name: 'Tier 1b', devices: shown.devices, restoreConfig: shown.restoreConfig });
    expect(saved).toMatchObject({ status: 200, body: { data: { name: 'Tier 1b' } } });
    expect((await w.call('PATCH', `/plans/${w.planId}/groups/${groupId}`, { restoreConfig: rebuild(w.hostA) })).status).toBe(200);
  });

  dbCases('starting: a failover needs the recovered devices, a rehearsal also its host', async () => {
    const w = await seedWorld();
    await w.seedGroup(w.hostB);
    await w.seedSnapshot();
    await w.restrictToSiteA();
    expect(await w.call('POST', `/plans/${w.planId}/execute`, { executionType: 'rehearsal' }))
      .toEqual({ status: 403, body: { error: 'site_access_denied' } });
    expect((await w.call('POST', `/plans/${w.planId}/execute`, { executionType: 'failover' })).status).toBe(201);
  });

  dbCases('the recovery list and detail show the host to a reader who may open it', async () => {
    const w = await seedWorld();
    const recoveryIds = [await w.seedRecovery(w.hostA, 'completed'), await w.seedRecovery(w.hostB, 'created')];
    const hostsShown = async () => {
      const list = await w.call('GET', '/bmr/recoveries', undefined, '/backup');
      expect(list.status).toBe(200);
      const details = await Promise.all(recoveryIds.map((id) => w.call('GET', `/bmr/recoveries/${id}`, undefined, '/backup')));
      const byId = new Map(list.body.data.map((row: Record<string, unknown>) => [row.id, row.executingDeviceId]));
      expect(details.map(({ body }) => body.executingDeviceId)).toEqual(recoveryIds.map((id) => byId.get(id)));
      return details.map(({ status, body }) => [status, body.executingDeviceId]);
    };

    expect(await hostsShown()).toEqual([[200, w.hostA], [200, w.hostB]]);
    await w.restrictToSiteA();
    expect(await hostsShown()).toEqual([[200, w.hostA], [200, null]]);
    const cancelled = await w.call('POST', `/bmr/recoveries/${recoveryIds[1]}/cancel`, {}, '/backup');
    expect(cancelled).toMatchObject({ status: 200, body: { id: recoveryIds[1], executingDeviceId: null } });
  });

  dbCases('plan and execution answers show the host to a reader who may open it', async () => {
    const w = await seedWorld();
    await w.seedGroup(w.hostB);
    const groups = await w.groups();
    const groupId = groups[0]!.id;
    const [execution] = await getTestDb().insert(drExecutions).values({
      planId: w.planId, orgId: w.orgId, executionType: 'rehearsal', status: 'running',
      results: {
        definition: { version: 1, planId: w.planId, orgId: w.orgId, groups },
        plannedGroups: [{ id: groupId, deviceCount: 1, restoreConfig: rebuild(w.hostB) }],
        queuedCommands: [], failedDispatches: [],
        queuedRecoveries: [{ groupId, deviceId: w.device, recoveryId: 'r-1', executingDeviceId: w.hostB }],
        groupResults: [{ groupId, devices: [{ id: w.device, status: 'running', recoveryId: 'r-1', executingDeviceId: w.hostB }] }],
      },
      authorizationPrincipalKind: 'api_key', authorizationPrincipalId: randomUUID(), authorizationGrantRevision: 'grant',
      authorizationState: 'authorized', authorizationCheckedAt: new Date(),
    }).returning({ id: drExecutions.id });
    const paths = [`/plans/${w.planId}`, `/executions/${execution!.id}`, '/executions'];

    for (const path of paths) expect(JSON.stringify((await w.call('GET', path)).body), path).toContain(w.hostB);
    await w.restrictToSiteA();
    for (const path of paths) {
      const answer = await w.call('GET', path);
      expect(answer.status, path).toBe(200);
      expect(JSON.stringify(answer.body), path).not.toContain(w.hostB);
      expect(JSON.stringify(answer.body), path).toContain(w.planId);
    }
    const aborted = await w.call('POST', `/executions/${execution!.id}/abort`);
    expect(aborted.status).toBe(200);
    expect(JSON.stringify(aborted.body)).not.toContain(w.hostB);
  });
});

describe('stopping a run', () => {
  dbCases('cancels its commands that no device has yet, and no others', async () => {
    const w = await seedWorld();
    const [runId, otherRunId] = [randomUUID(), randomUUID()];
    const command = async (status: 'pending' | 'sent', drExecutionId: string) => {
      const [row] = await getTestDb().insert(deviceCommands).values({
        deviceId: w.device, type: 'hyperv_restore', status, targetRole: 'agent', submittedOrgId: w.orgId, payload: { drExecutionId, executionType: 'failover' },
      }).returning({ id: deviceCommands.id });
      return row!.id;
    };
    const waiting = await command('pending', runId);
    const others = { sent: await command('sent', runId), pending: await command('pending', otherRunId) };
    await getTestDb().insert(drExecutions).values({
      id: runId, planId: w.planId, orgId: w.orgId, executionType: 'failover', status: 'running', startedAt: new Date(),
      results: {
        queuedCommands: [waiting, others.sent, others.pending].map((commandId) =>
          ({ groupId: randomUUID(), groupName: 'Tier 1', deviceId: w.device, commandId, commandType: 'hyperv_restore', status: 'pending' })),
      },
      authorizationPrincipalKind: 'api_key', authorizationPrincipalId: randomUUID(), authorizationGrantRevision: 'grant',
      authorizationState: 'authorized', authorizationCheckedAt: new Date(),
    });

    expect((await w.call('POST', `/executions/${runId}/abort`)).body.data).toMatchObject({ id: runId, status: 'aborted' });

    const read = async (id: string) => (await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.id, id)))[0]!;
    expect(await read(waiting)).toMatchObject({ status: 'cancelled', completedAt: expect.any(Date), result: { status: 'cancelled', reason: 'dr_run_stopped' } });
    for (const [status, id] of Object.entries(others)) expect(await read(id)).toMatchObject({ status, result: null });
  });

  const recoveryOf = async (id: string) => (await getTestDb().select().from(bareMetalRecoveries).where(eq(bareMetalRecoveries.id, id)))[0]!;
  const commandOf = async (id: string) => (await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.id, id)))[0]!;
  const seedRun = async (w: Awaited<ReturnType<typeof seedWorld>>, results: Record<string, unknown>, over: Partial<typeof drExecutions.$inferInsert> = {}) => {
    const [run] = await getTestDb().insert(drExecutions).values({
      planId: w.planId, orgId: w.orgId, executionType: 'rehearsal', status: 'running', startedAt: new Date(), results,
      authorizationPrincipalKind: 'api_key', authorizationPrincipalId: randomUUID(), authorizationGrantRevision: 'grant',
      authorizationState: 'authorized', authorizationCheckedAt: new Date(), ...over,
    }).returning({ id: drExecutions.id });
    return run!.id;
  };

  dbCases('cancels the rebuilds that have not begun, so that the devices can be rehearsed again', async () => {
    const w = await seedWorld();
    const [runId, otherRunId] = [await seedRun(w, {}), await seedRun(w, {})];
    const rebuildOf = async (deviceId: string, drExecutionId: string, recoveryStatus: 'created' | 'restoring', status: 'pending' | 'sent') => {
      const [recovery] = await getTestDb().insert(bareMetalRecoveries).values({
        orgId: w.orgId, deviceId, identity: 'new', executingDeviceId: w.hostA, drExecutionId, status: recoveryStatus,
        codeHash: randomUUID(), nonceHash: randomUUID(), codeExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
      }).returning({ id: bareMetalRecoveries.id });
      const [command] = await getTestDb().insert(deviceCommands).values({
        deviceId: w.hostA, type: 'bare_metal_rebuild', status, targetRole: 'agent', submittedOrgId: w.orgId, payload: { recoveryId: recovery!.id },
      }).returning({ id: deviceCommands.id });
      return { recoveryId: recovery!.id, commandId: command!.id, deviceId };
    };
    const waiting = await rebuildOf(w.device, runId, 'created', 'pending');
    const begun = await rebuildOf(w.hostA, runId, 'restoring', 'sent');
    const elsewhere = await rebuildOf(w.hostB, otherRunId, 'created', 'pending');
    await getTestDb().update(drExecutions).set({
      results: { queuedRecoveries: [waiting, begun, elsewhere].map((entry) => ({ groupId: randomUUID(), groupName: 'Tier 1', executingDeviceId: w.hostA, createdAt: new Date().toISOString(), ...entry })) },
    }).where(eq(drExecutions.id, runId));

    expect((await w.call('POST', `/executions/${runId}/abort`)).status).toBe(200);

    expect(await recoveryOf(waiting.recoveryId)).toMatchObject({ status: 'failed', failureReason: 'cancelled' });
    expect(await commandOf(waiting.commandId)).toMatchObject({ status: 'cancelled', result: { status: 'cancelled', reason: 'dr_run_stopped' } });
    expect(await recoveryOf(begun.recoveryId)).toMatchObject({ status: 'restoring' });
    expect(await commandOf(begun.commandId)).toMatchObject({ status: 'sent', result: null });
    expect(await recoveryOf(elsewhere.recoveryId)).toMatchObject({ status: 'created' });
    expect(await commandOf(elsewhere.commandId)).toMatchObject({ status: 'pending', result: null });
  });

  dbCases('closes the recoveries that the server was creating at that moment', async () => {
    const w = await seedWorld();
    await attestSnapshotForTest(await w.seedSnapshot());
    await w.seedGroup(w.hostA);
    const started = await w.call('POST', `/plans/${w.planId}/execute`, { executionType: 'failover' });
    // Stops the run between the new recovery and the write that records it.
    await getTestDb().execute(sql`CREATE FUNCTION public.test_stop_run() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN UPDATE dr_executions SET status = 'aborted' WHERE id = NEW.dr_execution_id; RETURN NEW; END $$`);
    await getTestDb().execute(sql`CREATE TRIGGER test_stop_run AFTER INSERT ON bare_metal_recoveries FOR EACH ROW EXECUTE FUNCTION public.test_stop_run()`);
    try {
      const outcome = await withSystemDbAccessContext(() => reconcileDrExecution(started.body.data.id));
      expect(outcome).toMatchObject({ nextDelayMs: null, deliveries: [], execution: { status: 'aborted' } });
    } finally {
      await getTestDb().execute(sql`DROP TRIGGER test_stop_run ON bare_metal_recoveries`);
      await getTestDb().execute(sql`DROP FUNCTION public.test_stop_run()`);
    }
    const recoveries = await getTestDb().select().from(bareMetalRecoveries).where(eq(bareMetalRecoveries.drExecutionId, started.body.data.id));
    expect(recoveries).toMatchObject([{ status: 'failed', failureReason: 'cancelled' }]);
  });

  dbCases('needs access to every device that the run recorded, as opening it does', async () => {
    const w = await seedWorld();
    await w.seedGroupOf([w.device]);
    const [command] = await getTestDb().insert(deviceCommands).values({
      deviceId: w.hostB, type: 'hyperv_restore', status: 'pending', targetRole: 'agent', submittedOrgId: w.orgId, payload: { executionType: 'failover' },
    }).returning({ id: deviceCommands.id });
    const runId = await seedRun(w, {
      queuedCommands: [{ groupId: randomUUID(), groupName: 'Tier 1', deviceId: w.hostB, commandId: command!.id, commandType: 'hyperv_restore', status: 'pending' }],
    }, { executionType: 'failover', status: 'failed' });
    await getTestDb().update(deviceCommands).set({ payload: { drExecutionId: runId, executionType: 'failover' } }).where(eq(deviceCommands.id, command!.id));
    await w.restrictToSiteA();

    expect((await w.call('GET', `/executions/${runId}`)).status).toBe(404);
    expect(await w.call('POST', `/executions/${runId}/abort`)).toEqual({ status: 404, body: { error: 'Execution not found' } });
    const [run] = await getTestDb().select().from(drExecutions).where(eq(drExecutions.id, runId));
    expect(run!.status).toBe('failed');
    expect(await commandOf(command!.id)).toMatchObject({ status: 'pending', result: null });
  });
});

describe('the devices of a DR group in upper and lower case, on real PostgreSQL', () => {
  dbCases('a group write stores each device once, in lower case', async () => {
    const w = await seedWorld();
    const devicesOf = async () => (await w.groups()).map((group) => group.devices);
    const created = await w.call('POST', `/plans/${w.planId}/groups`, {
      name: 'Tier 1', devices: [w.device.toUpperCase(), w.device], restoreConfig: rebuild(w.hostA.toUpperCase()),
    });
    expect(created).toMatchObject({ status: 201, body: { data: { devices: [w.device] } } });
    expect(await devicesOf()).toEqual([[w.device]]);
    expect((await w.groups())[0]!.restoreConfig).toMatchObject({ rebuildHostDeviceId: w.hostA });

    const edited = await w.call('PATCH', `/plans/${w.planId}/groups/${created.body.data.id}`, {
      devices: [w.hostB, w.device.toUpperCase(), w.hostB.toUpperCase()],
    });
    expect(edited.status).toBe(200);
    expect(await devicesOf()).toEqual([[w.hostB, w.device]]);
  });

  dbCases('a failover handles a device once that a stored group names in both', async () => {
    const w = await seedWorld();
    await w.seedSnapshot();
    await w.seedGroupOf([w.device.toUpperCase(), w.device], rebuild());
    const started = await w.call('POST', `/plans/${w.planId}/execute`, { executionType: 'failover' });
    expect(started.status).toBe(201);

    await withSystemDbAccessContext(() => reconcileDrExecution(started.body.data.id));
    const [execution] = await getTestDb().select().from(drExecutions).where(eq(drExecutions.id, started.body.data.id));
    const results = execution!.results as DrExecutionResults;
    // The seeded snapshot has no attestation, so the one dispatch is a refused one.
    expect([...results.queuedRecoveries, ...results.failedDispatches].map((entry) => entry.deviceId)).toEqual([w.device]);
    expect(results.groupResults[0]!.devices.map((entry) => entry.id)).toEqual([w.device]);
  });

  dbCases('a plan is read by the sites of its stored devices in either', async () => {
    const w = await seedWorld();
    await w.seedGroupOf([w.device.toUpperCase()]);
    await w.restrictToSiteA();
    expect((await w.call('GET', `/plans/${w.planId}`)).status).toBe(200);

    await w.seedGroupOf([w.hostB.toUpperCase()]);
    expect((await w.call('GET', `/plans/${w.planId}`)).status).toBe(404);
    expect((await w.call('GET', '/plans')).body.data).toEqual([]);
  });
});

describe('a device result and the execution that recorded its command', () => {
  async function seedExecution() {
    const w = await seedWorld();
    const commandId = randomUUID();
    const groupId = randomUUID();
    const [execution] = await getTestDb().insert(drExecutions).values({
      planId: w.planId, orgId: w.orgId, executionType: 'failover', status: 'pending',
      results: {
        plannedGroups: [{ groupId, deviceCount: 1 }], groupResults: [], failedDispatches: [],
        queuedCommands: [{ groupId, groupName: 'Tier 1', deviceId: w.device, commandId, commandType: 'hyperv_restore', status: 'sent' }],
      },
      authorizationPrincipalKind: 'api_key', authorizationPrincipalId: randomUUID(), authorizationGrantRevision: 'grant',
      authorizationState: 'authorized', authorizationCheckedAt: new Date(),
    }).returning();
    const read = async () => {
      const [row] = await getTestDb().select().from(drExecutions).where(eq(drExecutions.id, execution!.id));
      return row!;
    };
    const report = (over: Partial<{ commandId: string; deviceId: string; groupId: string }> = {}) =>
      withSystemDbAccessContext(() => handleDrCommandResult({
        commandId: over.commandId ?? commandId,
        commandType: 'hyperv_restore',
        deviceId: over.deviceId ?? w.device,
        status: 'completed',
        result: {},
        payload: { drExecutionId: execution!.id, drGroupId: over.groupId ?? groupId, groupName: 'Tier 1' },
      }));
    return { w, commandId, groupId, before: execution!, read, report };
  }

  dbCases('updates the execution when the command is one of its own', async () => {
    const { w, commandId, groupId, read, report } = await seedExecution();
    await report();
    const after = await read();
    expect(after.status).toBe('completed');
    expect((after.results as Record<string, any>).groupResults).toEqual([
      { groupId, groupName: 'Tier 1', devices: [expect.objectContaining({ deviceId: w.device, commandId, status: 'completed' })] },
    ]);
  });

  dbCases('leaves the execution as it is for any other command, device or group', async () => {
    const { w, before, read, report } = await seedExecution();
    await report({ commandId: randomUUID() });
    await report({ deviceId: w.hostA });
    await report({ groupId: randomUUID() });
    const after = await read();
    expect(after.status).toBe('pending');
    expect(after.results).toEqual(before.results);
  });
});
