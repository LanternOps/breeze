/**
 * #14718 on real Postgres, through the production auth middleware and the
 * request transaction it holds: a database error in the default list's link is
 * caught outside the transaction that holds the whole Deny, so the answer is a
 * 503 that says nothing was saved, and nothing is (#15430). An Approve writes no
 * link, so it never meets the failure.
 *
 * The failure is a trigger that refuses the auto-created default config policy
 * (caughtQueryFaults.ts), the first write of the link.
 * softwareDenyUnit.integration.test.ts has the other writes of the link.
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

const LINK_FAILED = 'The organization\'s default configuration policy could not be linked to the list, so nothing was saved. Try again.';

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

afterEach(async () => {
  await clearStatementFaults();
});

describe('a default list link that cannot be written (#14718)', () => {
  it.each<[string, (title: { name: string; vendor: string }) => Record<string, unknown>]>([
    ['/deny', ({ name, vendor }) => ({ softwareName: name, vendor })],
    ['/bulk', (title) => ({ action: 'deny', titles: [title] })],
    ['/keep-removing', (title) => ({ titles: [title] })],
  ])('POST %s answers 503, and nothing is saved', async (path, body) => {
    const { env, orgId, title } = await seed();
    await failDefaultConfigPolicyCreate();

    const res = await post(env, path, body({ name: title, vendor: 'Example' }));

    expect(res.status).toBe(503);
    expect(await jsonOf(res)).toEqual({ error: LINK_FAILED });
    expect(await storedList(orgId, 'Default Blocklist')).toBeNull();
    expect(await getTestDb().select().from(softwarePolicyAudit)).toEqual([]);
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
