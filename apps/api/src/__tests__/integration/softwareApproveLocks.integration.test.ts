/**
 * What an inventory Approve holds while it runs, and what its answer names
 * (#15430), on real rows through the production route:
 *  - it locks the waiting uninstalls of both default lists in id order, then
 *    their compliance rows in id order, as a removal that a person orders does;
 *  - it works out the devices that another policy decides before it locks a
 *    row, and only for the devices that such an assignment can reach;
 *  - it names only the policies that the caller may open.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Every running server knows `approved` and `denied`; softwareSideBySide has the other answers.
vi.mock('../../services/serverFeatures', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/serverFeatures')>()),
  serverFeatureReady: vi.fn(async () => ({ ok: true })),
}));

const h = vi.hoisted(() => ({ recording: false, statements: [] as string[], asked: [] as string[] }));
vi.mock('postgres', async (importOriginal) => {
  const actual = await importOriginal<typeof import('postgres')>();
  const original = (actual as unknown as { default: (...args: unknown[]) => unknown }).default;
  const wrapped = (...args: unknown[]) => {
    const options = (typeof args[0] === 'string' ? args[1] : args[0]) as { connection?: { application_name?: string } } | undefined;
    if (options?.connection?.application_name !== 'breeze-api') return original(...args);
    const instrumented = { ...options, debug: (_connection: number, query: string) => {
      if (h.recording) h.statements.push(query);
    } };
    return typeof args[0] === 'string' ? original(args[0], instrumented) : original(instrumented);
  };
  Object.assign(wrapped, original);
  return { ...actual, default: wrapped };
});
vi.mock('../../services/featureConfigResolver', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/featureConfigResolver')>();
  return {
    ...actual,
    resolveSoftwarePolicyWinnersForDevices: (ids: readonly string[], options?: object) => {
      h.asked.push(...ids);
      return actual.resolveSoftwarePolicyWinnersForDevices(ids, options);
    },
  };
});

import {
  configPolicyAssignments, configPolicyFeatureLinks, configurationPolicies, deviceCommands, deviceGroupMemberships, deviceGroups, devices,
  softwareComplianceStatus, softwarePolicies, type SoftwarePolicyRulesDefinition,
} from '../../db/schema';
import { softwareInventoryRoutes } from '../../routes/softwareInventory';
import { softwarePoliciesRoutes } from '../../routes/softwarePolicies';
import { createDevice, setupTestEnvironment, type TestEnvironment } from './db-utils';
import { getTestDb } from './setup';
import { LIST_EDITOR, seedListAnswersWorld } from './softwareListAnswers.fixtures';

const APP = { name: 'Example Toolbar', vendor: 'Example Corp' };
type Level = 'organization' | 'partner' | 'site' | 'device' | 'device_group';

const app = new Hono();
app.route('/software-inventory', softwareInventoryRoutes);
app.route('/software-policies', softwarePoliciesRoutes);

function approve(env: TestEnvironment, orgId = env.organization.id) {
  return app.request(`/software-inventory/approve?orgId=${orgId}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ softwareName: APP.name, vendor: APP.vendor }),
  });
}

async function insertList(
  owner: { orgId: string } | { partnerId: string },
  name: string,
  mode: 'allowlist' | 'blocklist',
  rules: SoftwarePolicyRulesDefinition,
  assigned?: { level: Level; targetId: string },
): Promise<string> {
  const pg = getTestDb();
  const [policy] = await pg.insert(softwarePolicies).values({ ...owner, name, mode, rules }).returning({ id: softwarePolicies.id });
  if (assigned) {
    const [config] = await pg.insert(configurationPolicies)
      .values({ ...owner, name: `Config ${randomUUID().slice(0, 8)}`, status: 'active' }).returning({ id: configurationPolicies.id });
    await pg.insert(configPolicyFeatureLinks).values({ configPolicyId: config!.id, featureType: 'software_policy', featurePolicyId: policy!.id });
    await pg.insert(configPolicyAssignments).values({ configPolicyId: config!.id, ...assigned, priority: 0 });
  }
  return policy!.id;
}

/** Waits until a statement of another connection waits for a lock. */
async function somethingWaits() {
  await vi.waitFor(async () => {
    const waiting = await getTestDb().execute(sql`
      SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`);
    expect(waiting.length).toBeGreaterThan(0);
  }, { timeout: 10_000, interval: 20 });
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  h.recording = false;
  h.statements.length = 0;
  h.asked.length = 0;
});

describe('the locks of an Approve that changes both default lists', () => {
  // Ids in a fixed order: the Blocklist's rows come first, the Allowlist is changed first.
  const id = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`;

  async function bothLists() {
    const { a } = await seedListAnswersWorld();
    const orgId = a.organization.id;
    const device = await createDevice({ orgId, siteId: a.site.id });
    const allowlist = await insertList({ orgId }, 'Default Allowlist', 'allowlist', { software: [] });
    const blocklist = await insertList({ orgId }, 'Default Blocklist', 'blocklist', { software: [APP] });
    await getTestDb().insert(softwareComplianceStatus).values([
      { id: id(1), deviceId: device.id, policyId: blocklist, status: 'violation', lastChecked: new Date(), remediationStatus: 'pending' },
      { id: id(2), deviceId: device.id, policyId: allowlist, status: 'violation', lastChecked: new Date(), remediationStatus: 'pending' },
    ]);
    const command = (n: number, policyId: string) => ({
      id: id(n), deviceId: device.id, submittedOrgId: orgId, type: 'software_uninstall', status: 'pending' as const, targetRole: 'agent',
      payload: { name: APP.name, policyId, source: 'software_policy', complianceStatusId: id(n) },
    });
    await getTestDb().insert(deviceCommands).values([command(1, blocklist), command(2, allowlist)]);
    return a;
  }

  it.each([
    ['the commands', 'device_commands'],
    ['the compliance rows', 'software_compliance_status'],
  ])('%s are locked in id order, so a transaction that locks them in id order never deadlocks with it', async (_what, table) => {
    const env = await bothLists();
    const lock = (n: number) => sql`SELECT id FROM ${sql.identifier(table)} WHERE id = ${id(n)}::uuid FOR UPDATE`;
    let approved!: Promise<Response>;

    await getTestDb().transaction(async (tx) => {
      await tx.execute(lock(1));
      approved = Promise.resolve(approve(env));
      approved.catch(() => {});
      await somethingWaits();
      await tx.execute(lock(2));
    });

    const res = await approved;
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await res.json()).toMatchObject({ approval: 'allowed', uninstallsCancelled: 2 });
    const rows = await getTestDb().select({ status: deviceCommands.status }).from(deviceCommands);
    expect(rows.map((row) => row.status)).toEqual(['cancelled', 'cancelled']);
  });

  it('the answer counts both lists and each has its own audit row', async () => {
    const env = await bothLists();
    expect(await (await approve(env)).json()).toMatchObject({ uninstallsCancelled: 2 });
    const audits = await getTestDb().execute<{ name: string; cancelled: number }>(sql`
      SELECT p.name, (a.details ->> 'cancelled')::int AS cancelled FROM software_policy_audit a
      JOIN software_policies p ON p.id = a.policy_id WHERE a.action = 'inventory_uninstalls_cancelled' ORDER BY p.name`);
    expect([...audits]).toEqual([{ name: 'Default Allowlist', cancelled: 1 }, { name: 'Default Blocklist', cancelled: 1 }]);
  });
});

describe('what the reach costs', () => {
  /** An organization of `count` devices, and a policy on one group of five of them. */
  async function oneGroup(count: number, level: Level = 'device_group') {
    const { a } = await seedListAnswersWorld();
    const orgId = a.organization.id;
    const rows = await getTestDb().insert(devices).values(Array.from({ length: count }, (_, i) => ({
      orgId, siteId: a.site.id, agentId: `reach-${randomUUID()}`, hostname: `reach-${i}`,
      osType: 'windows' as const, osVersion: '11', architecture: 'amd64', agentVersion: '2.0.0', status: 'online' as const,
    }))).returning({ id: devices.id });
    const members = rows.slice(0, 5).map((row) => row.id);
    const [group] = await getTestDb().insert(deviceGroups).values({ orgId, name: 'Five', type: 'static' }).returning({ id: deviceGroups.id });
    await getTestDb().insert(deviceGroupMemberships).values(members.map((deviceId) => ({ deviceId, groupId: group!.id, orgId, addedBy: 'manual' as const })));
    await insertList({ orgId }, 'Default Allowlist', 'allowlist', { software: [] }, { level: 'organization', targetId: orgId });
    await insertList({ orgId }, 'Group list', 'blocklist', { software: [] }, { level, targetId: level === 'organization' ? orgId : group!.id });
    h.statements.length = 0;
    h.asked.length = 0;
    h.recording = true;
    const res = await approve(a);
    h.recording = false;
    // The reads of devices, groups and assignments: an audit row is written in the background, at any moment.
    const statements = h.statements.filter((query) => /"(devices|device_groups|device_group_\w+|config_policy_\w+)"/.test(query)).length;
    return { body: await res.json() as Record<string, unknown>, statements, asked: [...h.asked].sort(), members: members.sort() };
  }

  it('one group of 5 among 300 devices: only those 5 are asked, with the statements of a small organization', async () => {
    const small = await oneGroup(10);
    const large = await oneGroup(300);
    for (const run of [small, large]) {
      expect(run.body.reach).toEqual({ decidedElsewhere: 5, by: [{ name: 'Group list', deviceCount: 5 }] });
      expect(run.asked).toEqual(run.members);
    }
    expect(small.statements).toBeGreaterThan(5);
    expect(large.statements).toBe(small.statements);
  });

  it('is read before the first row of the write is locked', async () => {
    await oneGroup(10);
    const locked = h.statements.findIndex((query) => /for (no key )?update/i.test(query) && query.includes('software_policies'));
    const lastAsked = h.statements.map((query) => query.includes('config_policy_assignments')).lastIndexOf(true);
    expect(locked).toBeGreaterThan(0);
    expect(lastAsked).toBeGreaterThan(0);
    expect(lastAsked).toBeLessThan(locked);
  });

  it('is read again when another person switched a default list off before the rows were locked', async () => {
    const { a } = await seedListAnswersWorld();
    const orgId = a.organization.id;
    await createDevice({ orgId, siteId: a.site.id });
    await insertList({ orgId }, 'Default Allowlist', 'allowlist', { software: [] });
    const blocklist = await insertList({ orgId }, 'Default Blocklist', 'blocklist', { software: [] }, { level: 'organization', targetId: orgId });
    let approved!: Promise<Response>;
    await getTestDb().transaction(async (tx) => {
      await tx.update(softwarePolicies).set({ isActive: false }).where(eq(softwarePolicies.id, blocklist));
      approved = Promise.resolve(approve(a));
      approved.catch(() => {});
      await somethingWaits();
    });
    expect(await (await approved).json()).toMatchObject({ reach: { decidedElsewhere: 1, by: [{ name: 'Default Blocklist', deviceCount: 1 }] } });
  });
});

describe('the names in the answer', () => {
  it('a policy of the partner is counted and named only for a person who may open it', async () => {
    const partnerEnv = await setupTestEnvironment({ scope: 'partner', rolePermissions: LIST_EDITOR, sessionWithSecondFactor: true });
    const { a: orgEnv } = await seedListAnswersWorld();
    for (const [env, status, name] of [[orgEnv, 404, null], [partnerEnv, 200, 'Partner list']] as const) {
      const [orgId, partnerId] = [env.organization.id, env.partner.id];
      await createDevice({ orgId, siteId: env.site.id });
      await insertList({ orgId }, 'Default Allowlist', 'allowlist', { software: [] });
      const listId = await insertList({ partnerId }, 'Partner list', 'blocklist', { software: [] }, { level: 'partner', targetId: partnerId });

      const opened = await app.request(`/software-policies/${listId}`, { headers: { Authorization: `Bearer ${env.token}` } });
      expect(opened.status).toBe(status);
      const res = await approve(env);
      expect(res.status, await res.clone().text()).toBe(200);
      expect((await res.json()).reach).toEqual({ decidedElsewhere: 1, by: [{ name, deviceCount: 1 }] });
    }
  });
});

describe('two names that only lower case joins', () => {
  it('an Approve of one leaves the denial of the other', async () => {
    const { a } = await seedListAnswersWorld();
    const orgId = a.organization.id;
    // The Kelvin sign: the evaluator tells it from K.
    const other = { ...APP, name: '\u212aiosk Tool' };
    const listId = await insertList({ orgId }, 'Default Blocklist', 'blocklist', { software: [other, { ...APP, name: 'Kiosk Tool' }] });
    const res = await app.request('/software-inventory/approve', {
      method: 'POST',
      headers: { Authorization: `Bearer ${a.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ softwareName: 'Kiosk Tool', vendor: APP.vendor }),
    });
    expect(res.status).toBe(200);
    const [row] = await getTestDb().select({ rules: softwarePolicies.rules }).from(softwarePolicies).where(eq(softwarePolicies.id, listId));
    expect(row!.rules).toEqual({ software: [other], approved: [{ name: 'Kiosk Tool', vendor: APP.vendor }] });
  });
});
