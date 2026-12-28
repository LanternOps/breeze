/** Real-PostgreSQL proof that the refused deployment calls leave both tables as they were, and what the reaper says about old rows. */
import './setup';
import { randomUUID } from 'node:crypto';
import { asc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { deploymentDevices, deployments, deviceCommands, devices } from '../../db/schema';
import { runStaleCommandReaperCycle } from '../../jobs/staleCommandReaper';
import { deploymentRoutes } from '../../routes/deployments';
import { DEPLOYMENT_NOT_SENT_TO_DEVICE_ERROR, DEPLOYMENT_SENDING_NOT_AVAILABLE_CODE } from '../../services/deploymentSending';
import { createIntegrationTestClient, createOrganization, createPartner } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const EXECUTE = [{ resource: 'devices', action: 'read' }, { resource: 'devices', action: 'execute' }];

function makeApp() {
  const app = new Hono();
  app.route('/deployments', deploymentRoutes);
  return app;
}

async function seedDevice(orgId: string, siteId: string) {
  const [device] = await getTestDb().insert(devices).values({
    orgId, siteId, agentId: `deploy-send-${randomUUID()}`, hostname: 'deploy-send', osType: 'linux',
    osVersion: '1', architecture: 'amd64', agentVersion: '1', status: 'online',
  }).returning();
  return device!.id;
}

type Seed = Partial<Pick<typeof deployments.$inferInsert, 'status' | 'createdAt'>>;
async function seedDeployment(orgId: string, deviceId: string, over: Seed, member?: Partial<typeof deploymentDevices.$inferInsert>) {
  const [row] = await getTestDb().insert(deployments).values({
    orgId, name: `deploy-${randomUUID()}`, type: 'script', payload: {}, targetType: 'devices',
    targetConfig: { type: 'devices', deviceIds: [deviceId] },
    rolloutConfig: { type: 'immediate', respectMaintenanceWindows: false }, ...over,
  }).returning();
  if (member) await getTestDb().insert(deploymentDevices).values({ deploymentId: row!.id, deviceId, ...member });
  return row!.id;
}

const snapshot = async () => ({
  deployments: await getTestDb().select().from(deployments).orderBy(asc(deployments.id)),
  members: await getTestDb().select().from(deploymentDevices).orderBy(asc(deploymentDevices.id)),
  commands: await getTestDb().select({ id: deviceCommands.id }).from(deviceCommands),
});

describe('deployment calls that would send work to devices', () => {
  runDb('initialize, start, resume and retry answer 501 and leave the rows unchanged', async () => {
    const client = await createIntegrationTestClient(makeApp(), { scope: 'organization', rolePermissions: EXECUTE, sessionWithSecondFactor: true });
    const orgId = client.env.organization.id;
    const deviceId = await seedDevice(orgId, client.env.site.id);
    const draft = await seedDeployment(orgId, deviceId, { status: 'draft' });
    const pending = await seedDeployment(orgId, deviceId, { status: 'pending' }, {});
    const paused = await seedDeployment(orgId, deviceId, { status: 'paused' }, {});
    const failed = await seedDeployment(orgId, deviceId, { status: 'failed' }, { status: 'failed', result: { error: 'old' } });
    const foreignOrg = await createOrganization({ partnerId: (await createPartner()).id });
    const foreign = await seedDeployment(foreignOrg.id, deviceId, { status: 'draft' });
    const before = await snapshot();

    for (const path of [
      `${draft}/initialize`, `${draft}/start`, `${pending}/start`, `${pending}/resume`, `${paused}/resume`,
      `${failed}/devices/${deviceId}/retry`,
    ]) {
      const res = await client.post(`/deployments/${path}`);
      expect(res.status, path).toBe(501);
      expect(await res.json(), path).toMatchObject({ code: DEPLOYMENT_SENDING_NOT_AVAILABLE_CODE });
    }
    for (const path of ['initialize', 'start', 'resume']) {
      expect((await client.post(`/deployments/${foreign}/${path}`)).status).toBe(404);
    }
    expect(await snapshot()).toEqual(before);
  });

  runDb('a session without MFA, or without the permission, is refused before that', async () => {
    const noMfa = await createIntegrationTestClient(makeApp(), { scope: 'organization', rolePermissions: EXECUTE });
    const reader = await createIntegrationTestClient(makeApp(), {
      scope: 'organization', rolePermissions: [{ resource: 'devices', action: 'read' }], sessionWithSecondFactor: true,
    });
    for (const client of [noMfa, reader]) {
      const deviceId = await seedDevice(client.env.organization.id, client.env.site.id);
      const id = await seedDeployment(client.env.organization.id, deviceId, { status: 'draft' });
      for (const path of ['initialize', 'start', 'resume', `devices/${deviceId}/retry`]) {
        expect((await client.post(`/deployments/${id}/${path}`)).status).toBe(403);
      }
    }
  });
});

describe('the stale command reaper on deployment rows that exist already', () => {
  runDb('says the deployment was not sent to the device, with the status and fields it always wrote', async () => {
    const client = await createIntegrationTestClient(makeApp(), { scope: 'organization', rolePermissions: EXECUTE });
    const orgId = client.env.organization.id;
    const deviceId = await seedDevice(orgId, client.env.site.id);
    const old = await seedDeployment(orgId, deviceId, { status: 'pending', createdAt: new Date(Date.now() - 3 * 60 * 60 * 1000) }, {});

    await runStaleCommandReaperCycle();

    const [member] = await getTestDb().select().from(deploymentDevices).where(eq(deploymentDevices.deploymentId, old));
    expect(member).toMatchObject({ status: 'failed', result: { error: DEPLOYMENT_NOT_SENT_TO_DEVICE_ERROR, timedOutBy: 'server' } });
    expect(member!.completedAt).toBeInstanceOf(Date);
    const [parent] = await getTestDb().select().from(deployments).where(eq(deployments.id, old));
    expect(parent!.status).toBe('failed');
  });
});
