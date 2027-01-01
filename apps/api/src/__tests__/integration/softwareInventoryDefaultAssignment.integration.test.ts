/**
 * Inventory Deny assigns the organization's default software configuration
 * policy to the whole organization. Through the real routes, roles and
 * Postgres: a new assignment is written only when the caller passes the checks
 * the assignment routes run, and a refusal keeps the list entry and rolls the
 * link and the assignment back. An Approve assigns nothing.
 */
import './setup';
import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { and, eq } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { configPolicyAssignments, configPolicyFeatureLinks, configurationPolicies, softwarePolicies } from '../../db/schema';
import { softwareInventoryRoutes } from '../../routes/softwareInventory';
import { createIntegrationTestClient } from './db-utils';

const READ_WRITE = [{ resource: 'devices', action: 'read' }, { resource: 'devices', action: 'write' }];
const EXECUTE = [...READ_WRITE, { resource: 'devices', action: 'execute' }];
const VENDOR_UPDATES = {
  version: 1, enabled: true,
  schedule: { weekOfMonth: 'third', dayOfWeek: 'wed', windowStart: '01:00', windowHours: 4 },
  catchUpNights: 7, reboot: 'overnight',
  vendors: { dell: { enabled: true, categories: { driver: true }, blockedUpdateIds: [] } },
};

const app = new Hono();
app.route('/software-inventory', softwareInventoryRoutes);

async function seedPolicy(orgId: string, name: string, opts: { parentPolicyId?: string; armed: boolean }) {
  return withSystemDbAccessContext(async () => {
    const [policy] = await db.insert(configurationPolicies)
      .values({ orgId, name, status: 'active', parentPolicyId: opts.parentPolicyId ?? null })
      .returning({ id: configurationPolicies.id });
    if (opts.armed) {
      await db.insert(configPolicyFeatureLinks).values({ configPolicyId: policy!.id, featureType: 'oem_updates', inlineSettings: VENDOR_UPDATES });
    }
    return policy!.id;
  });
}

async function stateOf(configPolicyId: string, orgId: string) {
  return withSystemDbAccessContext(async () => ({
    orgAssignments: (await db.select({ id: configPolicyAssignments.id }).from(configPolicyAssignments).where(and(
      eq(configPolicyAssignments.configPolicyId, configPolicyId), eq(configPolicyAssignments.level, 'organization'),
    ))).length,
    softwareLinks: (await db.select({ id: configPolicyFeatureLinks.id }).from(configPolicyFeatureLinks).where(and(
      eq(configPolicyFeatureLinks.configPolicyId, configPolicyId), eq(configPolicyFeatureLinks.featureType, 'software_policy'),
    ))).length,
    lists: (await db.select({ id: softwarePolicies.id }).from(softwarePolicies).where(eq(softwarePolicies.orgId, orgId))).length,
  }));
}

describe('inventory deny and the default policy assignment', () => {
  it.each([['its own', false], ['an inherited', true]])('without devices.execute, %s vendor updates link is not assigned', async (_label, inherited) => {
    const client = await createIntegrationTestClient(app, { rolePermissions: READ_WRITE, sessionWithSecondFactor: true });
    const orgId = client.env.organization.id;
    const parentPolicyId = inherited ? await seedPolicy(orgId, 'Baseline', { armed: true }) : undefined;
    const policyId = await seedPolicy(orgId, 'Default Blocklist Config', { parentPolicyId, armed: !inherited });

    const res = await client.post('/software-inventory/deny', { softwareName: 'Acme' });

    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({ success: true, defaultConfigPolicyLink: { linked: false, code: 'oem_updates_execute_required' } });
    expect(await stateOf(policyId, orgId)).toEqual({ orgAssignments: 0, softwareLinks: 0, lists: 1 });
  });

  it('with devices.execute and MFA it is assigned', async () => {
    const client = await createIntegrationTestClient(app, { rolePermissions: EXECUTE, sessionWithSecondFactor: true });
    const orgId = client.env.organization.id;
    const policyId = await seedPolicy(orgId, 'Default Blocklist Config', { armed: true });

    const res = await client.post('/software-inventory/deny', { softwareName: 'Acme' });

    expect(res.status).toBe(201);
    expect(await res.json()).not.toHaveProperty('defaultConfigPolicyLink');
    expect(await stateOf(policyId, orgId)).toEqual({ orgAssignments: 1, softwareLinks: 1, lists: 1 });
  });

  it('Approve assigns and links nothing, whoever asks and whatever the default configuration policy carries', async () => {
    for (const rolePermissions of [READ_WRITE, EXECUTE]) {
      const client = await createIntegrationTestClient(app, { rolePermissions, sessionWithSecondFactor: true });
      const orgId = client.env.organization.id;
      const policyId = await seedPolicy(orgId, 'Default Allowlist Config', { armed: true });
      await withSystemDbAccessContext(() => db.insert(softwarePolicies).values({ orgId, name: 'Default Allowlist', mode: 'allowlist', rules: { software: [] } }));

      const res = await client.post('/software-inventory/approve', { softwareName: 'Acme' });

      expect(res.status).toBe(200);
      expect(await res.json()).not.toHaveProperty('defaultConfigPolicyLink');
      expect(await stateOf(policyId, orgId)).toEqual({ orgAssignments: 0, softwareLinks: 0, lists: 1 });
    }
  });
});
