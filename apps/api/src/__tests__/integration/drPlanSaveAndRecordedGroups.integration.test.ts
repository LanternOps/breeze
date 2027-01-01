// A recovery plan is created with its groups in one transaction, an emptied
// field is stored as empty, and an execution answers the groups it was started
// with (#14917). Runs the real routes on real PostgreSQL: only that shows what
// a refused request left behind.
import './setup';

import { Hono } from 'hono';
import { and, eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withSystemDbAccessContext } from '../../db';
import { devices, drExecutions, drPlanGroups, drPlans, organizationUsers } from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { drRoutes } from '../../routes/dr';
import type { AiTool } from '../../services/aiTools';
import { registerDRTools } from '../../services/aiToolsDR';
import { DR_READ_MAX_CANDIDATES } from '../../services/drReadAuthorization';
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

describe('an execution answers the groups it was started with', () => {
  const results = (deviceId: string, groups: Array<{ id: string; name: string; sequence: number }>, withDefinition = true) => ({
    dispatchStatus: 'completed', queuedCommands: [], queuedRecoveries: [], failedDispatches: [],
    plannedGroups: groups.map((group) => ({ ...group, deviceCount: 1, estimatedDurationMinutes: 15 })),
    groupResults: groups.map((group) => ({
      groupId: group.id, name: group.name, sequence: group.sequence, dependsOnGroupId: null, status: 'completed',
      startedAt: null, completedAt: null, devices: [{ id: deviceId, status: 'completed' }],
    })),
    ...(withDefinition ? {
      definition: {
        version: 1,
        groups: groups.map((group) => ({
          ...group, dependsOnGroupId: null, devices: [deviceId], estimatedDurationMinutes: 15, restoreConfig: { marker: 'stored' },
        })),
      },
    } : {}),
  });

  async function seedExecution(planId: string, orgId: string, stored: unknown) {
    const [row] = await getTestDb().insert(drExecutions).values({
      planId, orgId, executionType: 'rehearsal', status: 'completed', results: stored,
      authorizationPrincipalKind: 'api_key', authorizationPrincipalId: crypto.randomUUID(),
      authorizationGrantRevision: 'grant', authorizationState: 'authorized', authorizationCheckedAt: new Date(),
    }).returning({ id: drExecutions.id });
    return row!.id;
  }

  runDb('after the plan was changed, with or without a stored definition, and says when nothing was recorded', async () => {
    const { env, send, addDevice } = await seed();
    const orgId = env.organization.id;
    const ran = await addDevice(env.site.id);
    const later = await addDevice(env.site.id);
    const created = await send('POST', '/plans', { name: 'Head office', groups: [{ name: 'Tier 1', devices: [ran] }] });
    const planId = created.body.data.id as string;
    const group = { id: created.body.data.groups[0].id as string, name: 'Tier 1', sequence: 0 };
    const withDefinition = await seedExecution(planId, orgId, results(ran, [group]));
    const withResults = await seedExecution(planId, orgId, results(ran, [group], false));
    const withNothing = await seedExecution(planId, orgId, null);

    // The plan of today: the group renamed and on another device, and one more group.
    expect((await send('PATCH', `/plans/${planId}/groups/${group.id}`, { name: 'Renamed', devices: [later] })).status).toBe(200);
    expect((await send('POST', `/plans/${planId}/groups`, { name: 'Added later', sequence: 1, devices: [later] })).status).toBe(201);

    // The assistant's tool answers the same as the page.
    const tools = new Map<string, AiTool>();
    registerDRTools(tools);
    const auth = {
      principal: { kind: 'user_session' }, user: { id: env.user.id }, scope: 'organization', partnerId: null,
      orgId, accessibleOrgIds: [orgId], canAccessOrg: (id: string) => id === orgId, canAccessSite: () => true,
      orgCondition: (column: never) => eq(column, orgId as never),
    } as unknown as AuthContext;
    const ask = async (executionId: string) => JSON.parse(await withSystemDbAccessContext(
      () => tools.get('get_dr_execution_status')!.handler({ executionId }, auth)));

    for (const id of [withDefinition, withResults]) {
      for (const answer of [(await send('GET', `/executions/${id}`)).body.data, await ask(id)]) {
        expect(answer.groupsRecorded).toBe(true);
        expect(answer.groups).toEqual([{
          id: group.id, name: 'Tier 1', sequence: 0, dependsOnGroupId: null, devices: [ran], estimatedDurationMinutes: 15,
        }]);
        expect(answer.results).not.toHaveProperty('definition');
      }
    }
    for (const answer of [(await send('GET', `/executions/${withNothing}`)).body.data, await ask(withNothing)]) {
      expect(answer).toMatchObject({ groupsRecorded: false, groups: [], plan: { id: planId } });
    }
  });

  runDb('only to a caller who can reach every recorded device', async () => {
    const { env, send, addDevice } = await seed();
    const hiddenSite = await createSite({ orgId: env.organization.id, name: 'Hidden DR site' });
    const hidden = await addDevice(hiddenSite.id);
    const own = await addDevice(env.site.id);
    const created = await send('POST', '/plans', { name: 'Head office', groups: [{ name: 'Tier 1', devices: [own] }] });
    const planId = created.body.data.id as string;
    const group = { id: created.body.data.groups[0].id as string, name: 'Tier 1', sequence: 0 };
    const visible = await seedExecution(planId, env.organization.id, results(own, [group]));
    const recordedElsewhere = await seedExecution(planId, env.organization.id, {
      ...results(own, [group]), definition: results(hidden, [group]).definition,
    });
    expect((await send('GET', `/executions/${recordedElsewhere}`)).status).toBe(200);

    await getTestDb().update(organizationUsers).set({ siteIds: [env.site.id] })
      .where(and(eq(organizationUsers.userId, env.user.id), eq(organizationUsers.orgId, env.organization.id)));
    await clearPermissionCache(env.user.id);
    expect((await send('GET', `/executions/${visible}`)).status).toBe(200);
    expect((await send('GET', `/executions/${recordedElsewhere}`)).status).toBe(404);
  });
});

describe('older executions can be read page by page', () => {
  runDb('with none left out and none repeated, also within one millisecond', async () => {
    const { env, send } = await seed();
    const plan = await send('POST', '/plans', { name: 'Head office' });
    // The stored time is finer than what the API answers.
    const times = ['10:00:00.123900', '10:00:00.123500', '10:00:00.123100', '09:00:00.000000', '08:00:00.000000'];
    const ids: string[] = [];
    for (const time of times) {
      const [row] = await getTestDb().insert(drExecutions).values({
        planId: plan.body.data.id, orgId: env.organization.id, executionType: 'rehearsal', status: 'completed',
        createdAt: sql`${`2026-03-29 ${time}`}::timestamp` as never,
        authorizationPrincipalKind: 'api_key', authorizationPrincipalId: crypto.randomUUID(),
        authorizationGrantRevision: 'grant', authorizationState: 'authorized', authorizationCheckedAt: new Date(),
      }).returning({ id: drExecutions.id });
      ids.push(row!.id);
    }

    const seen: string[][] = [];
    let cursor: string | null = null;
    do {
      const { status, body }: { status: number; body: any } = await send('GET', `/executions?limit=2${cursor ? `&cursor=${cursor}` : ''}`);
      expect(status).toBe(200);
      seen.push(body.data.map((entry: { id: string }) => entry.id));
      cursor = body.page.nextCursor;
      expect(body.page.hasMore).toBe(cursor !== null);
    } while (cursor && seen.length < 6);
    expect(seen).toEqual([ids.slice(0, 2), ids.slice(2, 4), ids.slice(4)]);
  });

  runDb('past a long stretch that holds nothing for the caller', async () => {
    const { env, send, addDevice } = await seed();
    const orgId = env.organization.id;
    const hidden = await addDevice((await createSite({ orgId, name: 'Hidden DR site' })).id);
    const own = await addDevice(env.site.id);
    const results = (id: string) => JSON.stringify({
      plannedGroups: [], queuedCommands: [], failedDispatches: [],
      groupResults: [{ groupId: 'g', name: 'Tier 1', devices: [{ id, status: 'completed' }] }],
    });
    const planId = (await send('POST', '/plans', { name: 'Head office' })).body.data.id as string;
    const add = (count: number, deviceId: string, newest: string) => getTestDb().execute(sql`
      insert into dr_executions (plan_id, org_id, execution_type, status, results, created_at,
        authorization_principal_kind, authorization_state, authorization_denial_code)
      select ${planId}, ${orgId}, 'rehearsal', 'completed', ${results(deviceId)}::jsonb,
        ${newest}::timestamp - n * interval '1 second',
        'unknown', 'quarantined_authorization_unknown', 'authorization_subject_unknown'
      from generate_series(1, ${count}) n`);
    await add(1, own, '2026-03-29 12:00:00');
    await add(DR_READ_MAX_CANDIDATES + 5, hidden, '2026-03-29 11:00:00');
    await add(1, own, '2026-03-28 00:00:00');

    await getTestDb().update(organizationUsers).set({ siteIds: [env.site.id] })
      .where(and(eq(organizationUsers.userId, env.user.id), eq(organizationUsers.orgId, orgId)));
    await clearPermissionCache(env.user.id);

    const first = (await send('GET', '/executions?limit=50')).body;
    expect(first.data).toHaveLength(1);
    expect(first.page).toEqual({ hasMore: true, nextCursor: expect.any(String) });
    const second = (await send('GET', `/executions?limit=50&cursor=${first.page.nextCursor}`)).body;
    expect(second.data).toHaveLength(1);
    expect(second.data[0].id).not.toBe(first.data[0].id);
    expect(second.page).toEqual({ hasMore: false, nextCursor: null });
  });
});
