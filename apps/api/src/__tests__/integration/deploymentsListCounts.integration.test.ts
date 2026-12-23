/** Real-PostgreSQL proof of the deployment list's organization filter and count by status. */
import './setup';
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';
import { deploymentDevices, deployments, devices, organizationUsers } from '../../db/schema';
import { deploymentRoutes } from '../../routes/deployments';
import { clearPermissionCache } from '../../services/permissions';
import { createIntegrationTestClient, createOrganization, createPartner, createSite } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);
const READ = [{ resource: 'devices', action: 'read' }];

function makeApp() {
  const app = new Hono();
  app.route('/deployments', deploymentRoutes);
  return app;
}

async function seedDevice(orgId: string, siteId: string) {
  const [device] = await getTestDb().insert(devices).values({
    orgId, siteId, agentId: `deploy-counts-${randomUUID()}`, hostname: 'deploy-counts', osType: 'linux',
    osVersion: '1', architecture: 'amd64', agentVersion: '1', status: 'online',
  }).returning();
  return device!.id;
}

async function seedDeployment(orgId: string, status: 'running' | 'completed' | 'failed', deviceIds: string[]) {
  const [row] = await getTestDb().insert(deployments).values({
    orgId, name: `deploy-${randomUUID()}`, type: 'script', payload: {}, targetType: 'devices',
    targetConfig: { type: 'devices', deviceIds }, rolloutConfig: { type: 'immediate' }, status,
  }).returning();
  if (deviceIds.length) {
    await getTestDb().insert(deploymentDevices).values(deviceIds.map((deviceId) => ({ deploymentId: row!.id, deviceId })));
  }
}

describe('GET /deployments counts', () => {
  runDb('counts the whole list by status, and only what a site-limited caller may read', async () => {
    const reader = await createIntegrationTestClient(makeApp(), { scope: 'organization', rolePermissions: READ });
    const orgId = reader.env.organization.id;
    const hiddenSite = await createSite({ orgId });
    const own = await seedDevice(orgId, reader.env.site.id);
    const hidden = await seedDevice(orgId, hiddenSite.id);
    await seedDeployment(orgId, 'running', [own]);
    await seedDeployment(orgId, 'running', [own]);
    await seedDeployment(orgId, 'completed', [own]);
    await seedDeployment(orgId, 'running', [own, hidden]);
    await seedDeployment(orgId, 'failed', [hidden]);

    const all = await (await reader.get('/deployments?counts=status&limit=1')).json();
    expect(all.data).toHaveLength(1);
    expect(all).toMatchObject({ total: 5, byStatus: { running: 3, completed: 1, failed: 1 } });
    // Without the parameter the answer is what it was.
    expect(await (await reader.get('/deployments?limit=1')).json()).not.toHaveProperty('byStatus');

    await getTestDb().update(organizationUsers).set({ siteIds: [reader.env.site.id] }).where(and(
      eq(organizationUsers.userId, reader.env.user.id), eq(organizationUsers.orgId, orgId),
    ));
    await clearPermissionCache(reader.env.user.id);
    const limited = await (await reader.get('/deployments?counts=status&limit=1')).json();
    expect(limited.total).toBe(3);
    expect(limited.byStatus).toEqual({ running: 2, completed: 1 });
  });

  runDb('orgId narrows a partner caller to one organization and refuses one that is not theirs', async () => {
    const reader = await createIntegrationTestClient(makeApp(), { scope: 'partner', rolePermissions: READ });
    const other = await createOrganization({ partnerId: reader.env.partner.id });
    const foreign = await createOrganization({ partnerId: (await createPartner()).id });
    await seedDeployment(reader.env.organization.id, 'running', []);
    await seedDeployment(other.id, 'failed', []);

    const everything = await (await reader.get('/deployments?counts=status')).json();
    expect(everything.byStatus).toEqual({ running: 1, failed: 1 });
    const one = await (await reader.get(`/deployments?counts=status&orgId=${other.id}`)).json();
    expect(one).toMatchObject({ total: 1, byStatus: { failed: 1 } });
    expect((await reader.get(`/deployments?orgId=${foreign.id}`)).status).toBe(403);
  });
});
