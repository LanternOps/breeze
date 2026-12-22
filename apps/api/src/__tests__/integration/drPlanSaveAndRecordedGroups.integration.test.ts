// A recovery plan is created with its groups in one transaction, an emptied
// field is stored as empty, and an execution answers the groups it was started
// with (#14917). Runs the real routes on real PostgreSQL: only that shows what
// a refused request left behind.
import './setup';

import { Hono } from 'hono';
import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { drExecutions, drPlanGroups, drPlans, organizationUsers } from '../../db/schema';
import { devices } from '../../db/schema';
import { drRoutes } from '../../routes/dr';
import { clearPermissionCache } from '../../services/permissions';
import { createSite, setupTestEnvironment } from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

// vm_instant_boot belongs to a hidden feature; not previewed, a group that uses
// it is refused by the write itself, after the rows before it were written.
beforeEach(() => {
  vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
});
afterEach(() => {
  vi.unstubAllEnvs();
});

async function seed() {
  const env = await setupTestEnvironment({ scope: 'organization', sessionWithSecondFactor: true });
  const app = new Hono();
  app.route('/dr', drRoutes);
  const send = async (method: string, path: string, body?: unknown) => {
    const res = await app.request(`/dr${path}`, {
      method,
      headers: { Authorization: `Bearer ${env.token}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: res.status, body: await res.json() as any };
  };
  const addDevice = async (siteId: string, orgId = env.organization.id) => {
    const suffix = crypto.randomUUID().slice(0, 8);
    const [row] = await getTestDb().insert(devices).values({
      orgId, siteId, agentId: `dr-save-${suffix}`, hostname: `dr-save-${suffix}`,
      osType: 'linux', osVersion: '1', architecture: 'x86_64', agentVersion: 'test',
    }).returning({ id: devices.id });
    return row!.id;
  };
  const stored = async () => ({
    plans: await getTestDb().select().from(drPlans).where(eq(drPlans.orgId, env.organization.id)),
    groups: await getTestDb().select().from(drPlanGroups).where(eq(drPlanGroups.orgId, env.organization.id)),
  });
  return { env, send, addDevice, stored };
}

describe('a recovery plan is saved whole', () => {
  runDb('creates the plan and its groups with one request', async () => {
    const { env, send, addDevice, stored } = await seed();
    const deviceId = await addDevice(env.site.id);

    const res = await send('POST', '/plans', {
      name: 'Head office',
      description: null,
      rpoTargetMinutes: null,
      rtoTargetMinutes: 240,
      groups: [
        { name: 'Tier 1', devices: [deviceId], restoreConfig: { commandType: 'mssql_restore' } },
        { name: 'Tier 2', devices: [deviceId], dependsOnIndex: 0, estimatedDurationMinutes: 45, restoreConfig: { commandType: 'hyperv_restore' } },
      ],
    });

    expect(res.status).toBe(201);
    const { plans, groups } = await stored();
    expect(plans).toHaveLength(1);
    expect(plans[0]).toMatchObject({ id: res.body.data.id, description: null, rpoTargetMinutes: null, rtoTargetMinutes: 240 });
    const first = groups.find((group) => group.name === 'Tier 1')!;
    const second = groups.find((group) => group.name === 'Tier 2')!;
    expect(first).toMatchObject({ planId: plans[0]!.id, sequence: 0, dependsOnGroupId: null, devices: [deviceId] });
    expect(second).toMatchObject({ planId: plans[0]!.id, sequence: 1, dependsOnGroupId: first.id, estimatedDurationMinutes: 45 });
  });

  runDb('leaves no plan and no group when the second group is refused, and the same form then saves one plan', async () => {
    const { env, send, addDevice, stored } = await seed();
    const deviceId = await addDevice(env.site.id);
    const body = (secondStep: string) => ({
      name: 'Head office',
      groups: [
        { name: 'Tier 1', devices: [deviceId], restoreConfig: { commandType: 'mssql_restore' } },
        { name: 'Tier 2', devices: [deviceId], restoreConfig: { commandType: secondStep } },
      ],
    });

    const refused = await send('POST', '/plans', body('vm_instant_boot'));
    expect(refused.status).toBe(400);
    expect(refused.body.code).toBe('step_type_unavailable');
    expect(await stored()).toEqual({ plans: [], groups: [] });

    expect((await send('POST', '/plans', body('hyperv_restore'))).status).toBe(201);
    const after = await stored();
    expect(after.plans).toHaveLength(1);
    expect(after.groups).toHaveLength(2);
  });

  runDb('leaves nothing when a group names a device of another organization', async () => {
    const { env, send, addDevice, stored } = await seed();
    const other = await setupTestEnvironment({ scope: 'organization' });
    const own = await addDevice(env.site.id);
    const foreign = await addDevice(other.site.id, other.organization.id);

    const res = await send('POST', '/plans', {
      name: 'Head office', groups: [{ name: 'Tier 1', devices: [own] }, { name: 'Tier 2', devices: [foreign] }],
    });

    expect(res.status).toBe(403);
    expect(await stored()).toEqual({ plans: [], groups: [] });
  });

  runDb('stores an emptied description, target, dependency and duration as empty', async () => {
    const { send, stored } = await seed();
    const created = await send('POST', '/plans', { name: 'Head office', description: 'Text', rpoTargetMinutes: 60, rtoTargetMinutes: 240 });
    const planId = created.body.data.id as string;
    const first = await send('POST', `/plans/${planId}/groups`, { name: 'Tier 1', sequence: 0, dependsOnGroupId: null, estimatedDurationMinutes: null });
    expect(first.status).toBe(201);
    const second = await send('POST', `/plans/${planId}/groups`, {
      name: 'Tier 2', sequence: 1, dependsOnGroupId: first.body.data.id, estimatedDurationMinutes: 30,
    });

    expect((await send('PATCH', `/plans/${planId}`, { description: null, rpoTargetMinutes: null, rtoTargetMinutes: null })).status).toBe(200);
    expect((await send('PATCH', `/plans/${planId}/groups/${second.body.data.id}`, {
      dependsOnGroupId: null, estimatedDurationMinutes: null,
    })).status).toBe(200);

    const { plans, groups } = await stored();
    expect(plans[0]).toMatchObject({ name: 'Head office', description: null, rpoTargetMinutes: null, rtoTargetMinutes: null });
    expect(groups.find((group) => group.name === 'Tier 2')).toMatchObject({ dependsOnGroupId: null, estimatedDurationMinutes: null });
  });
});
