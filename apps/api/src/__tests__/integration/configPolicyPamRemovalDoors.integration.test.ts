/**
 * Taking a configuration policy that carries PAM settings out of force, through
 * the REAL routes (authMiddleware → requirePermission → requireMfa → handler)
 * on real Postgres, as `breeze_app` under forced RLS, with minted tokens.
 *
 * A device's elevation-capture setting is the `pam` link of the winning
 * assignment among active policies, else the organization's stored fallback,
 * else off. So unassigning, deactivating, archiving or deleting the policy
 * whose link wins hands the decision to the next one. Each of those doors
 * needs pam.manage_policy with MFA, the same as writing the link.
 *
 * Fixture: a site-level policy whose link says OFF wins over an
 * organization-level policy whose link says ON.
 *
 * Run (needs `pnpm test-stack up`):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/configPolicyPamRemovalDoors.integration.test.ts
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';
import { configPolicyRoutes } from '../../routes/configurationPolicies';
import { configPolicyAssignments, configurationPolicies } from '../../db/schema';
import { createAccessToken } from '../../services/jwt';
import { buildPamConfigUpdate } from '../../routes/agents/helpers';
import { withSystemDbAccessContext } from '../../db';
import { allDevicePolicyCacheKeys } from '../../services/devicePolicyCache';
import { shutdownPeripheralJobs } from '../../jobs/peripheralJobs';
import { shutdownPolicyEvaluationWorker } from '../../jobs/policyEvaluationWorker';
import { closeRedis, getRedis } from '../../services/redis';
import {
  assignUserToOrganization,
  createDevice,
  createOrganization,
  createPartner,
  createRole,
  createSite,
  createUser,
  grantRolePermissions,
} from './db-utils';
import { getTestDb } from './setup';

const runDb = it.runIf(!!process.env.DATABASE_URL);

afterAll(async () => {
  await shutdownPeripheralJobs();
  await shutdownPolicyEvaluationWorker();
  await closeRedis();
});

const WRITE = [
  { resource: 'devices', action: 'read' },
  { resource: 'devices', action: 'write' },
];
const WRITE_AND_PAM = [...WRITE, { resource: 'pam', action: 'manage_policy' }];

function buildApp(): Hono {
  const app = new Hono();
  app.route('/configuration-policies', configPolicyRoutes);
  return app;
}

function call(app: Hono, token: string, method: string, path: string, body?: unknown) {
  return app.request(path, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function orgToken(partnerId: string, orgId: string, permissions: Array<{ resource: string; action: string }>) {
  const user = await createUser({ partnerId, orgId, email: `pam-doors-${randomUUID().slice(0, 8)}@example.test` });
  const role = await createRole({ scope: 'organization', orgId, partnerId });
  await grantRolePermissions(role.id, permissions);
  await assignUserToOrganization(user.id, orgId, role.id);
  return createAccessToken({
    sub: user.id, email: user.email, roleId: role.id, scope: 'organization',
    orgId, partnerId, mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  });
}

async function createPolicy(app: Hono, token: string, orgId: string, name: string): Promise<string> {
  const res = await call(app, token, 'POST', '/configuration-policies', { name, orgId, status: 'active' });
  expect(res.status, await res.clone().text()).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

async function addPamLink(app: Hono, token: string, policyId: string, uacInterceptionEnabled: boolean) {
  const res = await call(app, token, 'POST', `/configuration-policies/${policyId}/features`, {
    featureType: 'pam', inlineSettings: { uacInterceptionEnabled },
  });
  expect(res.status, await res.clone().text()).toBe(201);
}

async function assign(app: Hono, token: string, policyId: string, level: string, targetId: string): Promise<string> {
  const res = await call(app, token, 'POST', `/configuration-policies/${policyId}/assignments`, { level, targetId, priority: 0 });
  expect(res.status, await res.clone().text()).toBe(201);
  return ((await res.json()) as { id: string }).id;
}

/** The device's live setting, never a cached one. */
async function resolvedCapture(deviceId: string): Promise<boolean> {
  const redis = getRedis();
  if (redis) await redis.del(...allDevicePolicyCacheKeys(deviceId));
  const settings = await withSystemDbAccessContext(() => buildPamConfigUpdate(deviceId, { skipCacheWrite: true }));
  return settings.uacInterceptionEnabled;
}

async function policyState(policyId: string) {
  const db = getTestDb() as any;
  const [row] = await db.select({ status: configurationPolicies.status })
    .from(configurationPolicies).where(eq(configurationPolicies.id, policyId));
  const assignments = await db.select({ id: configPolicyAssignments.id })
    .from(configPolicyAssignments).where(eq(configPolicyAssignments.configPolicyId, policyId));
  return { status: (row?.status ?? null) as string | null, assignments: assignments.length as number };
}

/** Site-level "off" wins over org-level "on" on one device; returns the ids and both tokens. */
async function seed(app: Hono, withPam = true) {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const device = await createDevice({ orgId: org.id, siteId: site.id });
  const admin = await orgToken(partner.id, org.id, WRITE_AND_PAM);
  const technician = await orgToken(partner.id, org.id, WRITE);

  const low = await createPolicy(app, admin, org.id, `PAM on ${randomUUID().slice(0, 6)}`);
  await addPamLink(app, admin, low, true);
  await assign(app, admin, low, 'organization', org.id);

  const high = await createPolicy(app, admin, org.id, `PAM off ${randomUUID().slice(0, 6)}`);
  if (withPam) await addPamLink(app, admin, high, false);
  const highAssignment = await assign(app, admin, high, 'site', site.id);

  return { org, site, device, admin, technician, low, high, highAssignment };
}

type Door = {
  name: string;
  run: (app: Hono, token: string, f: Awaited<ReturnType<typeof seed>>) => Response | Promise<Response>;
  ok: number;
};

const DOORS: Door[] = [
  {
    name: 'unassign (DELETE /:id/assignments/:aid)',
    run: (app, token, f) => call(app, token, 'DELETE', `/configuration-policies/${f.high}/assignments/${f.highAssignment}`),
    ok: 200,
  },
  {
    name: 'staged Apply remove',
    run: (app, token, f) => call(app, token, 'POST', `/configuration-policies/${f.high}/assignments/apply`, { remove: [f.highAssignment] }),
    ok: 201,
  },
  {
    name: 'deactivate (PATCH status inactive)',
    run: (app, token, f) => call(app, token, 'PATCH', `/configuration-policies/${f.high}`, { status: 'inactive' }),
    ok: 200,
  },
  {
    name: 'archive (PATCH status archived)',
    run: (app, token, f) => call(app, token, 'PATCH', `/configuration-policies/${f.high}`, { status: 'archived' }),
    ok: 200,
  },
  {
    name: 'delete (DELETE /:id)',
    run: (app, token, f) => call(app, token, 'DELETE', `/configuration-policies/${f.high}`),
    ok: 200,
  },
];

describe('taking a policy with PAM settings out of force needs pam.manage_policy (real Postgres)', () => {
  for (const door of DOORS) {
    runDb(`${door.name}: devices.write alone is refused and the device keeps its setting; with pam.manage_policy it goes through`, async () => {
      const app = buildApp();
      const f = await seed(app);
      expect(await resolvedCapture(f.device.id)).toBe(false);
      const before = await policyState(f.high);

      const refused = await door.run(app, f.technician, f);
      expect(refused.status, await refused.clone().text()).toBe(403);
      expect(await refused.json()).toMatchObject({ code: 'PAM_MANAGE_POLICY_REQUIRED' });
      expect(await policyState(f.high)).toEqual(before);
      expect(await resolvedCapture(f.device.id)).toBe(false);

      const allowed = await door.run(app, f.admin, f);
      expect(allowed.status, await allowed.clone().text()).toBe(door.ok);
      expect(await resolvedCapture(f.device.id)).toBe(true);
    });
  }

  runDb('a staged Apply dry run that removes the winning assignment is refused the same way', async () => {
    const app = buildApp();
    const f = await seed(app);
    const res = await call(app, f.technician, 'POST', `/configuration-policies/${f.high}/assignments/apply`, {
      remove: [f.highAssignment], dryRun: true,
    });
    expect(res.status, await res.clone().text()).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'PAM_MANAGE_POLICY_REQUIRED' });
  });

  for (const door of DOORS) {
    runDb(`${door.name}: a policy with no PAM settings is unaffected for a devices.write holder`, async () => {
      const app = buildApp();
      const f = await seed(app, false);
      // The org-level "on" policy decides; the site-level one carries no PAM settings.
      expect(await resolvedCapture(f.device.id)).toBe(true);
      const res = await door.run(app, f.technician, f);
      expect(res.status, await res.clone().text()).toBe(door.ok);
      expect(await resolvedCapture(f.device.id)).toBe(true);
    });
  }
});
