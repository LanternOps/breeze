/**
 * #14718 on real Postgres, through the production auth middleware and the
 * request transaction it holds: a database error in the default list's re-link
 * (services/softwareInventoryPolicy.ts relinkDefaultList) is caught, so the
 * saved Deny entry stands and the answer says the link was not
 * written. Without a savepoint around the link, postgres.js rethrows the caught
 * failure when the request transaction ends: the answer becomes a 500 and the
 * entry is rolled back.
 *
 * The failure is a trigger that refuses the auto-created default config policy
 * (caughtQueryFaults.ts), the first write of the link, which runs before the
 * link's own savepoint for the feature link and assignment.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';

// The compliance check keep removing queues is a BullMQ job.
vi.mock('../../jobs/softwareComplianceWorker', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../jobs/softwareComplianceWorker')>()),
  scheduleSoftwareComplianceCheck: vi.fn(async () => 'job-1'),
}));

import { configurationPolicies, softwareInventory, softwarePolicies, softwarePolicyAudit } from '../../db/schema';
import { softwareInventoryRoutes } from '../../routes/softwareInventory';
import { softwareInventoryRemovalRoutes } from '../../routes/softwareInventoryRemoval';
import { clearStatementFaults, failWritesOn } from './caughtQueryFaults';
import { createDevice, setupTestEnvironment, type TestEnvironment } from './db-utils';
import { getTestDb } from './setup';

const PERMS = [
  { resource: 'devices', action: 'read' },
  { resource: 'devices', action: 'write' },
  { resource: 'devices', action: 'execute' },
];

const LINK_FAILED = 'The entry was saved, but the organization\'s default configuration policy could not be linked to it.';

type StoredRule = { name?: string; vendor?: string; autoRemove?: boolean };

function app(): Hono {
  const instance = new Hono();
  // Mounted as index.ts mounts them: the removal router first.
  instance.route('/software-inventory', softwareInventoryRemovalRoutes);
  instance.route('/software-inventory', softwareInventoryRoutes);
  return instance;
}

async function post(env: TestEnvironment, path: string, body: unknown): Promise<Response> {
  return app().request(`/software-inventory${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

/** The answer's JSON body, or {} when it is not JSON (a 500 answers in plain text). */
async function jsonOf(res: Response): Promise<Record<string, unknown>> {
  const text = await res.text();
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/** An organization with one device that reports one title. */
async function seed() {
  const env = await setupTestEnvironment({ scope: 'organization', rolePermissions: PERMS, sessionWithSecondFactor: true });
  const orgId = env.organization.id;
  const deviceId = (await createDevice({ orgId, siteId: env.site.id })).id;
  const title = `Example Tool ${randomUUID().slice(0, 6)}`;
  await getTestDb().insert(softwareInventory).values({ deviceId, orgId, name: title, vendor: 'Example', version: '1.0', lastSeen: new Date() });
  return { env, orgId, title };
}

/** The re-link's first write fails: the default config policy cannot be created. */
async function failDefaultConfigPolicyCreate(): Promise<void> {
  await failWritesOn('configuration_policies', { ops: 'INSERT', when: 'NEW.name LIKE \'Default % Config\'' });
}

async function storedList(orgId: string, name: 'Default Allowlist' | 'Default Blocklist') {
  const [row] = await getTestDb().select().from(softwarePolicies)
    .where(and(eq(softwarePolicies.orgId, orgId), eq(softwarePolicies.name, name)));
  return row ?? null;
}

const rulesOf = (row: { rules: unknown } | null) => ((row?.rules as { software?: StoredRule[] } | null)?.software ?? []);

async function configPolicyCount(orgId: string): Promise<number> {
  return (await getTestDb().select({ id: configurationPolicies.id }).from(configurationPolicies)
    .where(eq(configurationPolicies.orgId, orgId))).length;
}

async function auditActions(policyId: string): Promise<string[]> {
  const rows = await getTestDb().select({ action: softwarePolicyAudit.action }).from(softwarePolicyAudit)
    .where(eq(softwarePolicyAudit.policyId, policyId));
  return rows.map((row) => row.action);
}

afterEach(async () => {
  await clearStatementFaults();
});

describe('a failed default list link keeps the saved entry (#14718)', () => {
  it.each([
    ['deny', 'Default Blocklist'],
  ] as const)('POST /%s answers with the entry and linked: false', async (action, listName) => {
    const { env, orgId, title } = await seed();
    await failDefaultConfigPolicyCreate();

    const res = await post(env, `/${action}`, { softwareName: title, vendor: 'Example' });

    expect.soft(res.status).toBe(201);
    const body = await jsonOf(res);
    expect.soft(body).toMatchObject({ success: true, defaultConfigPolicyLink: { linked: false, error: LINK_FAILED } });
    const list = await storedList(orgId, listName);
    expect(list?.id).toBeDefined();
    expect(list?.id).toBe(body.policyId);
    expect(rulesOf(list).map((rule) => rule.name)).toEqual([title]);
    expect(await auditActions(list!.id)).toContain(`inventory_${action}`);
    expect(await configPolicyCount(orgId)).toBe(0);
  });

  it('a failed link write inside the link\'s own savepoint keeps the entry and the existing config policy', async () => {
    const { env, orgId, title } = await seed();
    await getTestDb().insert(configurationPolicies).values({ orgId, name: 'Default Blocklist Config', status: 'active' });
    await failWritesOn('config_policy_feature_links', { ops: 'INSERT' });

    const res = await post(env, '/deny', { softwareName: title, vendor: 'Example' });

    expect.soft(res.status).toBe(201);
    const body = await jsonOf(res);
    expect.soft(body).toMatchObject({ success: true, defaultConfigPolicyLink: { linked: false, error: LINK_FAILED } });
    const list = await storedList(orgId, 'Default Blocklist');
    expect(list?.id).toBeDefined();
    expect(list?.id).toBe(body.policyId);
    expect(rulesOf(list).map((rule) => rule.name)).toEqual([title]);
    expect(await configPolicyCount(orgId)).toBe(1);
  });

  it.each([
    ['deny', 'Default Blocklist'],
  ] as const)('POST /bulk %s answers with the entry and linked: false', async (action, listName) => {
    const { env, orgId, title } = await seed();
    await failDefaultConfigPolicyCreate();

    const res = await post(env, '/bulk', { action, titles: [{ name: title, vendor: 'Example' }] });

    expect.soft(res.status).toBe(200);
    const body = await jsonOf(res);
    expect.soft(body).toMatchObject({ succeeded: 1, defaultConfigPolicyLink: { linked: false, error: LINK_FAILED } });
    const list = await storedList(orgId, listName);
    expect(list?.id).toBeDefined();
    expect(list?.id).toBe(body.policyId);
    expect(rulesOf(list).map((rule) => rule.name)).toEqual([title]);
    expect(await configPolicyCount(orgId)).toBe(0);
  });

  it('POST /keep-removing answers with the flagged entry and linked: false', async () => {
    const { env, orgId, title } = await seed();
    await failDefaultConfigPolicyCreate();

    const res = await post(env, '/keep-removing', { titles: [{ name: title, vendor: 'Example' }] });

    expect.soft(res.status).toBe(200);
    const body = await jsonOf(res);
    expect.soft(body).toMatchObject({ enforcementTurnedOn: true, defaultConfigPolicyLink: { linked: false, error: LINK_FAILED } });
    const list = await storedList(orgId, 'Default Blocklist');
    expect(list?.id).toBeDefined();
    expect(list?.id).toBe(body.policyId);
    expect(rulesOf(list)).toEqual([expect.objectContaining({ name: title, autoRemove: true })]);
    expect(await configPolicyCount(orgId)).toBe(0);
  });

  it.each(['/approve', '/bulk'])('POST %s of an approval writes no link, so a link that cannot be written is never met', async (path) => {
    const { env, orgId, title } = await seed();
    const [list] = await getTestDb().insert(softwarePolicies)
      .values({ orgId, name: 'Default Allowlist', mode: 'allowlist', rules: { software: [] } }).returning({ id: softwarePolicies.id });
    await failDefaultConfigPolicyCreate();

    const res = await post(env, path, path === '/bulk'
      ? { action: 'approve', titles: [{ name: title, vendor: 'Example' }] }
      : { softwareName: title, vendor: 'Example' });

    expect(res.status).toBe(200);
    const body = await jsonOf(res);
    expect(body).toMatchObject({ policyId: list!.id });
    expect(body).not.toHaveProperty('defaultConfigPolicyLink');
    expect(rulesOf(await storedList(orgId, 'Default Allowlist')).map((rule) => rule.name)).toEqual([title]);
    expect(await configPolicyCount(orgId)).toBe(0);
  });
});
