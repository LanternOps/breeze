/**
 * The way of a new customer through the REAL routes (authMiddleware -> handler)
 * on real Postgres, with minted tokens: nothing is watched, one monitor is
 * attached to a policy for all organizations, everything is watched.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { configPolicyAssignments, configurationPolicies, devices, monitorDefinitions, partnerUsers } from '../../db/schema';
import { shutdownPeripheralJobs } from '../../jobs/peripheralJobs';
import { shutdownPolicyEvaluationWorker } from '../../jobs/policyEvaluationWorker';
import { monitorDefinitionRoutes } from '../../routes/monitorDefinitions';
import { createAccessToken } from '../../services/jwt';
import { closeRedis } from '../../services/redis';
import {
  assignUserToOrganization, assignUserToPartner, createOrganization, createPartner, createRole, createSite, createUser, grantRolePermissions,
} from './db-utils';
import { getTestDb } from './setup';

afterAll(async () => {
  await shutdownPeripheralJobs();
  await shutdownPolicyEvaluationWorker();
  await closeRedis();
});

const ALERTS = [{ resource: 'alerts', action: 'read' }, { resource: 'alerts', action: 'write' }];
const app = new Hono().route('/monitor-definitions', monitorDefinitionRoutes);
const call = (token: string, method: string, path: string, body?: unknown) => app.request(`/monitor-definitions${path}`, {
  method,
  headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});

async function token(scope: 'partner' | 'organization', partnerId: string, orgId: string | null, onlyOrgIds?: string[]) {
  const user = await createUser({ partnerId, orgId, email: `cov-${randomUUID().slice(0, 8)}@example.com` });
  const role = await createRole({ scope, partnerId, ...(orgId ? { orgId } : {}) });
  await grantRolePermissions(role.id, ALERTS);
  if (orgId) await assignUserToOrganization(user.id, orgId, role.id);
  else await assignUserToPartner(user.id, partnerId, role.id, onlyOrgIds ? 'selected' : 'all');
  if (onlyOrgIds) await getTestDb().update(partnerUsers).set({ orgIds: onlyOrgIds }).where(eq(partnerUsers.userId, user.id));
  return createAccessToken({ sub: user.id, email: user.email, roleId: role.id, scope, orgId, partnerId, mfa: true, aep: 1, mep: 1, sid: randomUUID() });
}

async function customer(partnerId: string) {
  const org = await createOrganization({ partnerId });
  const site = await createSite({ orgId: org.id });
  await getTestDb().insert(devices).values({
    orgId: org.id, siteId: site.id, agentId: `agent-${randomUUID()}`, hostname: `host-${randomUUID().slice(0, 8)}`, osType: 'windows',
    osVersion: '1.0', architecture: 'amd64', agentVersion: '1.0.0', status: 'online',
  });
  return org.id;
}

const answers = async (response: Response) => {
  expect(response.status).toBe(200);
  const { data } = await response.json() as { data: Array<{ orgId: string; watched: string }> };
  return Object.fromEntries(data.map((row) => [row.orgId, row.watched]));
};

describe('coverage and a policy for all organizations, through the routes', () => {
  it('nothing is watched, then a policy for all organizations watches every customer', async () => {
    const partner = await createPartner();
    const [a, b] = [await customer(partner.id), await customer(partner.id)];
    const [monitor] = await getTestDb().insert(monitorDefinitions).values({
      partnerId: partner.id, name: 'CPU', kind: 'cpu', condition: { operator: 'gt', value: 90 }, severity: 'high',
    }).returning();
    const owner = await token('partner', partner.id, null);
    const technician = await token('partner', partner.id, null, [a]);
    const person = await token('organization', partner.id, a);

    expect(await answers(await call(owner, 'GET', '/coverage'))).toEqual({ [a]: 'no', [b]: 'no' });
    expect(await answers(await call(technician, 'GET', '/coverage'))).toEqual({ [a]: 'no' });
    expect((await call(person, 'GET', `/coverage?orgId=${b}`)).status).toBe(403);

    const [policy] = await getTestDb().insert(configurationPolicies).values({ partnerId: partner.id, name: 'For all' }).returning();
    await getTestDb().insert(configPolicyAssignments).values({ configPolicyId: policy!.id, level: 'partner', targetId: partner.id, priority: 0 });
    const attach = (who: string) => call(who, 'POST', `/${monitor!.id}/attachments`, { configPolicyId: policy!.id });
    expect((await attach(technician)).status).toBe(403);
    // A person of one organization does not find a policy for all organizations.
    expect((await attach(person)).status).toBe(404);
    expect((await attach(owner)).status).toBe(201);

    expect(await answers(await call(owner, 'GET', '/coverage'))).toEqual({ [a]: 'yes', [b]: 'yes' });
    expect(await answers(await call(person, 'GET', '/coverage'))).toEqual({ [a]: 'yes' });
  });
});
