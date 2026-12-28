/**
 * #13183 — `POST /software/deployment-requests` (fleet software deployments)
 * against real PostgreSQL (breeze_app, forced RLS), real Redis and the real
 * auth middleware.
 *
 * Partner P has customer organizations A and B; partner Q has organization C.
 * A partner-owned package carries a winget and a Homebrew install method.
 * Proves: one deployment per organization joined by the request id, each with
 * one create audit row in its own organization; a resend creates nothing; two
 * concurrent sends create one set; a reused id with another package is
 * refused; a platform split gives two rows in one organization; one
 * organization's failed transaction leaves the other committed and a resend
 * creates only it; a reviewed group reaches admitted devices only; a member
 * added after resolution gets no result row; the caller class; the reads; and
 * org merge of two organizations holding rows of one request.
 */
import './setup';

import { randomUUID } from 'node:crypto';

import { and, eq, inArray, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hooks = vi.hoisted(() => ({
  /** Runs inside each organization's create, before the shared path. */
  beforeCreate: null as null | ((orgId: string) => Promise<void>),
}));

vi.mock('../../services/softwareDeploymentOps', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/softwareDeploymentOps')>();
  return {
    ...actual,
    createSoftwareDeploymentFromRequest: async (params: Parameters<typeof actual.createSoftwareDeploymentFromRequest>[0]) => {
      if (hooks.beforeCreate) await hooks.beforeCreate(params.orgId);
      return actual.createSoftwareDeploymentFromRequest(params);
    },
  };
});

import { deploymentResults, softwareCatalog, softwareDeployments, softwareInstallMethods } from '../../db/schema';
import { softwareDeploymentRequestRoutes } from '../../routes/softwareDeploymentRequests';
import { resetRefusedExecutionGroupAuditThrottle } from '../../services/executionTargetGating';
import { __setReviewedGroupsExecuteForTest } from '../../services/executionGroupMembers';
import { createAccessToken } from '../../services/jwt';
import { fleetRequestLockKey } from '../../services/fleetDeploymentRequests';
import { executeOrgMerge } from '../../services/orgMerge';
import { getRedis } from '../../services/redis';
import { clearStatementFaults, failWritesOn } from './caughtQueryFaults';
import {
  assignUserToPartner,
  createDevice,
  createOrganization,
  createPartner,
  createRole,
  createSite,
  createUser,
  grantRolePermissions,
  setupTestEnvironment,
} from './db-utils';
import { getTestDb } from './setup';

const BASE = '/api/v1/software/deployment-requests';

// Mounted at the production prefix so the auth middleware's self-managed
// predicate matches: the create runs with no request transaction.
function buildApp(): Hono {
  const app = new Hono();
  app.route(BASE, softwareDeploymentRequestRoutes);
  return app;
}

const all = (...conditions: unknown[]) => ({ operator: 'AND', conditions });
const rule = (field: string, operator: string, value: unknown) => ({ field, operator, value });

async function seedPartnerGroup(
  partnerId: string,
  filter: unknown,
  fieldsUsed: string[],
  members: Array<{ deviceId: string; orgId: string }>,
): Promise<string> {
  const [group] = await getTestDb().execute<{ id: string }>(sql`
    INSERT INTO device_groups (org_id, partner_id, name, type, site_id, parent_id,
      filter_conditions, filter_fields_used, filter_revision, evaluated_revision)
    VALUES (NULL, ${partnerId}, ${`partner-group-${randomUUID().slice(0, 8)}`}, 'dynamic', NULL, NULL,
      ${JSON.stringify(filter)}::jsonb, ${`{${fieldsUsed.join(',')}}`}::text[], 1, 1)
    RETURNING id
  `);
  for (const member of members) await addMember(group!.id, member.deviceId, member.orgId);
  return group!.id;
}

async function addMember(groupId: string, deviceId: string, orgId: string): Promise<void> {
  await getTestDb().execute(sql`
    INSERT INTO device_group_memberships (device_id, group_id, org_id, added_by)
    VALUES (${deviceId}, ${groupId}, ${orgId}, 'dynamic_rule')
  `);
}

async function tokenFor(input: { userId: string; email: string; roleId: string; partnerId: string }): Promise<string> {
  return createAccessToken({
    sub: input.userId,
    email: input.email,
    roleId: input.roleId,
    orgId: null,
    partnerId: input.partnerId,
    scope: 'partner',
    mfa: true,
    aep: 1,
    mep: 1,
    sid: randomUUID(),
  });
}

async function seedPackage(owner: { partnerId: string } | { orgId: string }, name = 'Fleet App') {
  const [catalog] = await getTestDb().insert(softwareCatalog).values({
    orgId: 'orgId' in owner ? owner.orgId : null,
    partnerId: 'partnerId' in owner ? owner.partnerId : null,
    name,
  }).returning({ id: softwareCatalog.id });
  await getTestDb().insert(softwareInstallMethods).values([
    { catalogId: catalog!.id, platform: 'windows', kind: 'winget', packageId: 'Vendor.FleetApp' },
    { catalogId: catalog!.id, platform: 'macos', kind: 'homebrew_cask', packageId: 'fleet-app' },
  ]);
  return catalog!.id;
}

async function seed() {
  const env = await setupTestEnvironment({ scope: 'partner' });
  const partnerId = env.partner.id;
  const orgA = env.organization.id;
  const orgB = (await createOrganization({ partnerId, name: 'Beta Org' })).id;
  await getTestDb().execute(sql`UPDATE organizations SET name = 'Alpha Org' WHERE id = ${orgA}`);
  const otherPartnerId = (await createPartner()).id;
  const orgC = (await createOrganization({ partnerId: otherPartnerId })).id;
  const siteA = env.site.id;
  const siteB = (await createSite({ orgId: orgB }))!.id;
  const siteC = (await createSite({ orgId: orgC }))!.id;
  const a1 = (await createDevice({ orgId: orgA, siteId: siteA })).id;
  const b1 = (await createDevice({ orgId: orgB, siteId: siteB })).id;
  const c1 = (await createDevice({ orgId: orgC, siteId: siteC })).id;

  const group = await seedPartnerGroup(partnerId, all(rule('osType', 'equals', 'windows')), ['osType'], [
    { deviceId: a1, orgId: orgA }, { deviceId: b1, orgId: orgB },
  ]);
  const otherPartnerGroup = await seedPartnerGroup(otherPartnerId, all(rule('osType', 'equals', 'windows')), ['osType'], [
    { deviceId: c1, orgId: orgC },
  ]);
  const catalogId = await seedPackage({ partnerId });
  const token = await tokenFor({ userId: env.user.id, email: env.user.email, roleId: env.role.id, partnerId });

  return { env, partnerId, otherPartnerId, orgA, orgB, orgC, siteA, siteB, a1, b1, c1, group, otherPartnerGroup, catalogId, token };
}

let f: Awaited<ReturnType<typeof seed>>;
let app: Hono;

beforeEach(async () => {
  hooks.beforeCreate = null;
  resetRefusedExecutionGroupAuditThrottle();
  f = await seed();
  app = buildApp();
});

afterEach(async () => {
  hooks.beforeCreate = null;
  await clearStatementFaults();
});

function body(overrides: Record<string, unknown> = {}) {
  return {
    requestId: randomUUID(),
    name: 'Fleet App',
    catalogId: f.catalogId,
    deploymentType: 'install',
    partnerGroupIds: [f.group],
    scheduleType: 'scheduled',
    scheduledAt: new Date(Date.now() + 3_600_000).toISOString(),
    ...overrides,
  };
}

function send(path: string, json?: unknown, token = f.token) {
  return Promise.resolve(app.request(`${BASE}${path}`, {
    method: json === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(json === undefined ? {} : { body: JSON.stringify(json) }),
  }));
}

type Row = { id: string; orgId: string; requestId: string | null; installMethodId: string | null };

async function rowsOf(requestId: string): Promise<Row[]> {
  return getTestDb()
    .select({
      id: softwareDeployments.id,
      orgId: softwareDeployments.orgId,
      requestId: softwareDeployments.requestId,
      installMethodId: softwareDeployments.installMethodId,
    })
    .from(softwareDeployments)
    .where(eq(softwareDeployments.requestId, requestId));
}

async function resultDeviceIds(deploymentIds: string[]): Promise<string[]> {
  if (deploymentIds.length === 0) return [];
  const rows = await getTestDb().select({ deviceId: deploymentResults.deviceId }).from(deploymentResults)
    .where(inArray(deploymentResults.deploymentId, deploymentIds));
  return rows.map((row) => row.deviceId).sort();
}

type AuditRow = { orgId: string | null; result: string; resourceId: string | null; details: Record<string, unknown> };

/** Rows of `action`, once `count` have landed and nothing more follows (fire-and-forget writes). */
async function auditRows(action: string, requestId: string, count: number): Promise<AuditRow[]> {
  const read = async () => (await getTestDb().execute<{
    org_id: string | null; result: string; resource_id: string | null; details: Record<string, unknown>;
  }>(sql`
    SELECT org_id, result, resource_id, details FROM audit_logs
    WHERE action = ${action} AND details->>'requestId' = ${requestId} ORDER BY org_id
  `)).map((row) => ({ orgId: row.org_id, result: row.result, resourceId: row.resource_id, details: row.details }));
  if (count > 0) {
    await vi.waitFor(async () => expect((await read()).length).toBeGreaterThanOrEqual(count), { timeout: 5_000, interval: 50 });
  }
  await new Promise((resolve) => setTimeout(resolve, 400));
  return read();
}

type Outcome = { orgId: string; orgName: string; outcome: string; deploymentIds: string[]; deviceCount: number; message?: string };

describe('fleet deployment requests (#13183)', () => {
  it('one request, members in A and B → one deployment per org with the request id, one create audit row in each org', async () => {
    const req = body();
    const res = await send('', req);

    expect(res.status).toBe(201);
    const answer = await res.json() as { requestId: string; organizations: Outcome[] };
    expect(answer.requestId).toBe(req.requestId);
    expect(answer.organizations.map((o) => [o.orgName, o.outcome, o.deviceCount])).toEqual([
      ['Alpha Org', 'created', 1],
      ['Beta Org', 'created', 1],
    ]);

    const rows = await rowsOf(req.requestId);
    expect(rows.map((row) => row.orgId).sort()).toEqual([f.orgA, f.orgB].sort());
    for (const row of rows) {
      expect(await resultDeviceIds([row.id])).toEqual([row.orgId === f.orgA ? f.a1 : f.b1]);
    }

    const audits = await auditRows('software.deployment.create', req.requestId, 2);
    expect(audits.map((row) => row.orgId).sort()).toEqual([f.orgA, f.orgB].sort());
    for (const row of audits) {
      expect(row.details).toMatchObject({ requestId: req.requestId, partnerGroupIds: [f.group] });
    }
  });

  it('the same request again → both existing, no new rows', async () => {
    const req = body();
    expect((await send('', req)).status).toBe(201);
    const before = (await rowsOf(req.requestId)).map((row) => row.id).sort();

    const res = await send('', req);

    expect(res.status).toBe(201);
    const answer = await res.json() as { organizations: Outcome[] };
    expect(answer.organizations.map((o) => o.outcome)).toEqual(['existing', 'existing']);
    expect((await rowsOf(req.requestId)).map((row) => row.id).sort()).toEqual(before);
  });

  it('two concurrent calls with one request id → one set of rows and one 409 DEPLOYMENT_REQUEST_IN_PROGRESS', async () => {
    const req = body();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const firstEntered = new Promise<void>((resolve) => { entered = resolve; });
    hooks.beforeCreate = async () => {
      entered();
      await held;
    };

    const first = send('', req);
    await firstEntered;
    const second = await send('', req);
    release();
    const firstRes = await first;

    expect(second.status).toBe(409);
    expect(await second.json()).toMatchObject({ code: 'DEPLOYMENT_REQUEST_IN_PROGRESS' });
    expect(firstRes.status).toBe(201);
    expect((await rowsOf(req.requestId)).map((row) => row.orgId).sort()).toEqual([f.orgA, f.orgB].sort());
  });

  it('with the request lock lost mid-request, the per-org advisory lock still gives each org one set of rows', async () => {
    const req = body();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const firstEntered = new Promise<void>((resolve) => { entered = resolve; });
    let calls = 0;
    hooks.beforeCreate = async () => {
      if (calls++ > 0) return;
      // The first call holds its first organization's transaction open, and
      // its Redis lock goes away (expired, or Redis restarted).
      await getRedis()!.del(fleetRequestLockKey(f.partnerId, req.requestId));
      entered();
      await held;
    };

    const first = send('', req);
    await firstEntered;
    const second = send('', req);
    // Let the second call reach the first organization's advisory lock.
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    release();
    const [firstRes, secondRes] = await Promise.all([first, second]);

    expect(firstRes.status).toBe(201);
    expect(secondRes.status).toBe(201);
    const rows = await rowsOf(req.requestId);
    expect(rows.map((row) => row.orgId).sort()).toEqual([f.orgA, f.orgB].sort());
    const outcomes = (await secondRes.json() as { organizations: Outcome[] }).organizations.map((o) => o.outcome);
    expect(outcomes).toContain('existing');
  });

  it('same request id, other package → 409 DEPLOYMENT_REQUEST_ID_REUSED, no rows', async () => {
    const req = body();
    expect((await send('', req)).status).toBe(201);
    const before = await rowsOf(req.requestId);
    const otherCatalog = await seedPackage({ partnerId: f.partnerId }, 'Other App');

    const res = await send('', { ...req, catalogId: otherCatalog });

    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'DEPLOYMENT_REQUEST_ID_REUSED' });
    expect((await rowsOf(req.requestId)).length).toBe(before.length);
  });

  it('a winget plus brew item on a Windows and a Mac device in A → two rows in A with one request id', async () => {
    const mac = (await createDevice({ orgId: f.orgA, siteId: f.siteA })).id;
    await getTestDb().execute(sql`UPDATE devices SET os_type = 'macos' WHERE id = ${mac}`);
    await addMember(f.group, mac, f.orgA);
    const req = body();

    const res = await send('', req);

    expect(res.status).toBe(201);
    const rows = await rowsOf(req.requestId);
    const inA = rows.filter((row) => row.orgId === f.orgA);
    expect(inA).toHaveLength(2);
    expect(new Set(inA.map((row) => row.installMethodId)).size).toBe(2);
    const answer = await res.json() as { organizations: Outcome[] };
    expect(answer.organizations.find((o) => o.orgId === f.orgA)!.deploymentIds.sort()).toEqual(inA.map((row) => row.id).sort());
  });

  it("org B's create forced to fail → A created, B not_created with an org_failed audit in B; a resend creates B only", async () => {
    await failWritesOn('software_deployments', { ops: 'INSERT', when: `NEW.org_id = '${f.orgB}'::uuid` });
    const req = body();

    const res = await send('', req);

    expect(res.status).toBe(201);
    const answer = await res.json() as { organizations: Outcome[] };
    const byOrg = Object.fromEntries(answer.organizations.map((o) => [o.orgId, o]));
    expect(byOrg[f.orgA]!.outcome).toBe('created');
    expect(byOrg[f.orgB]).toMatchObject({ outcome: 'not_created', deploymentIds: [] });
    expect(byOrg[f.orgB]!.message).not.toContain('forced statement failure');
    expect((await rowsOf(req.requestId)).map((row) => row.orgId)).toEqual([f.orgA]);
    const failed = await auditRows('software.deployment_request.org_failed', req.requestId, 1);
    expect(failed.map((row) => [row.orgId, row.result])).toEqual([[f.orgB, 'failure']]);

    await clearStatementFaults();
    const aRowIds = (await rowsOf(req.requestId)).map((row) => row.id);
    const retry = await send('', req);

    expect(retry.status).toBe(201);
    const retried = await retry.json() as { organizations: Outcome[] };
    expect(Object.fromEntries(retried.organizations.map((o) => [o.orgId, o.outcome])))
      .toEqual({ [f.orgA]: 'existing', [f.orgB]: 'created' });
    const after = await rowsOf(req.requestId);
    expect(after.filter((row) => row.orgId === f.orgA).map((row) => row.id)).toEqual(aRowIds);
    expect(after.filter((row) => row.orgId === f.orgB)).toHaveLength(1);
  });

  it('every organization failing → 200 success false FLEET_DEPLOYMENT_NOT_CREATED with the outcomes', async () => {
    await failWritesOn('software_deployments', { ops: 'INSERT' });
    const req = body();

    const res = await send('', req);

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      success: false,
      code: 'FLEET_DEPLOYMENT_NOT_CREATED',
      requestId: req.requestId,
      organizations: [{ outcome: 'not_created' }, { outcome: 'not_created' }],
    });
    expect(await rowsOf(req.requestId)).toEqual([]);
  });

  describe('a reviewed group', () => {
    beforeEach(() => __setReviewedGroupsExecuteForTest(true));
    afterEach(() => __setReviewedGroupsExecuteForTest(null));

    it('installs on admitted devices only', async () => {
      const a2 = (await createDevice({ orgId: f.orgA, siteId: f.siteA })).id;
      // Keyed on a field the device reports about itself: a reviewed group.
      const reviewed = await seedPartnerGroup(f.partnerId, all(rule('hostname', 'contains', 'host')), ['hostname'], [
        { deviceId: f.a1, orgId: f.orgA }, { deviceId: a2, orgId: f.orgA },
      ]);
      await getTestDb().execute(sql`
        INSERT INTO device_group_admissions (group_id, device_id, org_id, state, group_revision)
        VALUES (${reviewed}::uuid, ${f.a1}::uuid, ${f.orgA}::uuid, 'admitted', 1)
      `);
      const req = body({ partnerGroupIds: [reviewed] });

      const res = await send('', req);

      expect(res.status).toBe(201);
      const rows = await rowsOf(req.requestId);
      expect(rows.map((row) => row.orgId)).toEqual([f.orgA]);
      expect(await resultDeviceIds(rows.map((row) => row.id))).toEqual([f.a1]);
    });
  });

  it('a device that joins the group after the request was resolved gets no result row', async () => {
    const late = (await createDevice({ orgId: f.orgA, siteId: f.siteA })).id;
    let added = false;
    hooks.beforeCreate = async () => {
      if (added) return;
      added = true;
      await addMember(f.group, late, f.orgA);
    };
    const req = body();

    expect((await send('', req)).status).toBe(201);
    // A resend finds both organizations' rows; nothing is added for the new member.
    expect((await send('', req)).status).toBe(201);

    const rows = await rowsOf(req.requestId);
    expect(await resultDeviceIds(rows.map((row) => row.id))).toEqual([f.a1, f.b1].sort());
  });

  it('a selected-access partner user → 403, nothing created', async () => {
    const user = await createUser({ partnerId: f.partnerId, orgId: null });
    const role = await createRole({ scope: 'partner', partnerId: f.partnerId });
    await grantRolePermissions(role.id, [{ resource: '*', action: '*' }]);
    await assignUserToPartner(user.id, f.partnerId, role.id, 'selected');
    await getTestDb().execute(sql`UPDATE partner_users SET org_ids = ARRAY[${f.orgA}, ${f.orgB}]::uuid[] WHERE user_id = ${user.id}`);
    const token = await tokenFor({ userId: user.id, email: user.email, roleId: role.id, partnerId: f.partnerId });
    const req = body();

    const res = await send('', req, token);

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'FLEET_DEPLOYMENT_FULL_ACCESS_REQUIRED' });
    expect(await rowsOf(req.requestId)).toEqual([]);
  });

  it("partner 2's group → 404 DEVICE_GROUP_NOT_FOUND, the same as an unknown id", async () => {
    const other = await send('', body({ partnerGroupIds: [f.otherPartnerGroup] }));
    const unknownId = randomUUID();
    const unknown = await send('', body({ partnerGroupIds: [unknownId] }));

    expect(other.status).toBe(404);
    expect(unknown.status).toBe(404);
    const otherBody = await other.json() as { code: string; error: string };
    const unknownBody = await unknown.json() as { code: string; error: string };
    expect(otherBody.code).toBe('DEVICE_GROUP_NOT_FOUND');
    expect(otherBody.error.replace(f.otherPartnerGroup, '<id>')).toBe(unknownBody.error.replace(unknownId, '<id>'));
  });

  it("an organization's package → 400 FLEET_DEPLOYMENT_PACKAGE_NOT_PARTNER_OWNED", async () => {
    const orgPackage = await seedPackage({ orgId: f.orgA }, 'Org App');
    const res = await send('', body({ catalogId: orgPackage }));
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'FLEET_DEPLOYMENT_PACKAGE_NOT_PARTNER_OWNED' });
  });

  it('an archived package → 404 on create and on preview', async () => {
    await getTestDb().execute(sql`UPDATE software_catalog SET deleted_at = now() WHERE id = ${f.catalogId}`);
    const req = body();
    const { requestId: _drop, ...previewBody } = req;

    expect((await send('', req)).status).toBe(404);
    expect((await send('/preview', previewBody)).status).toBe(404);
    expect(await rowsOf(req.requestId)).toEqual([]);
  });

  it("an organization's group id → 404 DEVICE_GROUP_NOT_FOUND, the same as an unknown id", async () => {
    const [orgGroup] = await getTestDb().execute<{ id: string }>(sql`
      INSERT INTO device_groups (org_id, partner_id, name, type)
      VALUES (${f.orgA}, NULL, ${`org-group-${randomUUID().slice(0, 8)}`}, 'static')
      RETURNING id
    `);
    await addMember(orgGroup!.id, f.a1, f.orgA);
    const unknownId = randomUUID();

    const orgRes = await send('', body({ partnerGroupIds: [orgGroup!.id] }));
    const unknownRes = await send('', body({ partnerGroupIds: [unknownId] }));

    expect(orgRes.status).toBe(404);
    const orgBody = await orgRes.json() as { code: string; error: string };
    const unknownBody = await unknownRes.json() as { code: string; error: string };
    expect(orgBody.code).toBe('DEVICE_GROUP_NOT_FOUND');
    expect(orgBody.error.replace(orgGroup!.id, '<id>')).toBe(unknownBody.error.replace(unknownId, '<id>'));
  });

  it("another partner's user sees none of this partner's requests; a deployment with no request id is not listed", async () => {
    const req = body();
    expect((await send('', req)).status).toBe(201);
    // A deployment made the ordinary way, in A: no request id.
    const [method] = await getTestDb().select({ id: softwareInstallMethods.id }).from(softwareInstallMethods)
      .where(eq(softwareInstallMethods.catalogId, f.catalogId)).limit(1);
    await getTestDb().insert(softwareDeployments).values({
      orgId: f.orgA, name: 'Plain', installMethodId: method!.id, deploymentType: 'install', targetType: 'devices', scheduleType: 'immediate',
    });
    const user = await createUser({ partnerId: f.otherPartnerId, orgId: null });
    const role = await createRole({ scope: 'partner', partnerId: f.otherPartnerId });
    await grantRolePermissions(role.id, [{ resource: '*', action: '*' }]);
    await assignUserToPartner(user.id, f.otherPartnerId, role.id, 'all');
    const otherToken = await tokenFor({ userId: user.id, email: user.email, roleId: role.id, partnerId: f.otherPartnerId });

    expect((await send(`/${req.requestId}`, undefined, otherToken)).status).toBe(404);
    const otherList = await (await send('', undefined, otherToken)).json() as { data: unknown[]; pagination: { total: number } };
    expect(otherList).toMatchObject({ data: [], pagination: { total: 0 } });
    // The same partner's list: the request, not the plain deployment.
    const ownList = await (await send('')).json() as { data: { requestId: string }[]; pagination: { total: number } };
    expect(ownList.pagination.total).toBe(1);
    expect(ownList.data.map((row) => row.requestId)).toEqual([req.requestId]);
  });

  it('preview answers per-org counts and writes nothing', async () => {
    const { requestId: _drop, ...previewBody } = body();
    const res = await send('/preview', previewBody);
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      deviceCount: 2,
      organizations: [{ orgId: f.orgA, orgName: 'Alpha Org', deviceCount: 1 }, { orgId: f.orgB, orgName: 'Beta Org', deviceCount: 1 }],
    });
    const [count] = await getTestDb().select({ n: sql<number>`count(*)::int` }).from(softwareDeployments)
      .where(inArray(softwareDeployments.orgId, [f.orgA, f.orgB]));
    expect(count!.n).toBe(0);
  });

  it('GET /:requestId lists A and B', async () => {
    const req = body();
    expect((await send('', req)).status).toBe(201);

    const res = await send(`/${req.requestId}`);

    expect(res.status).toBe(200);
    const detail = await res.json() as { requestId: string; organizations: { orgId: string; orgName: string; deployments: { requestId: string; status: string }[] }[] };
    expect(detail.requestId).toBe(req.requestId);
    expect(detail.organizations.map((o) => o.orgName)).toEqual(['Alpha Org', 'Beta Org']);
    for (const org of detail.organizations) {
      expect(org.deployments).toHaveLength(1);
      expect(org.deployments[0]).toMatchObject({ requestId: req.requestId, status: 'pending' });
    }
    expect((await send(`/${randomUUID()}`)).status).toBe(404);
  });

  it('GET / groups by request id and counts organizations and devices', async () => {
    const first = body();
    const second = body({ partnerGroupIds: [f.group], name: 'Second' });
    expect((await send('', first)).status).toBe(201);
    expect((await send('', second)).status).toBe(201);

    const res = await send('?page=1&limit=10');

    expect(res.status).toBe(200);
    const list = await res.json() as { data: { requestId: string; name: string; organizationCount: number; deviceCount: number; status: string }[]; pagination: { total: number } };
    expect(list.pagination.total).toBe(2);
    expect(list.data.map((row) => row.requestId)).toEqual([second.requestId, first.requestId]);
    for (const row of list.data) expect(row).toMatchObject({ organizationCount: 2, deviceCount: 2, status: 'pending' });
  });
});

describe('org merge of two organizations that both hold rows of one fleet request', () => {
  it('keeps both rows, in the surviving organization', async () => {
    const req = body();
    expect((await send('', req)).status).toBe(201);
    const before = (await rowsOf(req.requestId)).map((row) => row.id).sort();
    expect(before).toHaveLength(2);

    const priorDrain = process.env.ORG_MERGE_FENCE_DRAIN_MS;
    process.env.ORG_MERGE_FENCE_DRAIN_MS = '0';
    try {
      await executeOrgMerge({
        loserOrgId: f.orgB,
        survivorOrgId: f.orgA,
        partnerId: f.partnerId,
        performedBy: f.env.user.id,
        performedByEmail: f.env.user.email,
      });
    } finally {
      if (priorDrain === undefined) delete process.env.ORG_MERGE_FENCE_DRAIN_MS;
      else process.env.ORG_MERGE_FENCE_DRAIN_MS = priorDrain;
    }

    const after = await rowsOf(req.requestId);
    expect(after.map((row) => row.id).sort()).toEqual(before);
    expect(after.every((row) => row.orgId === f.orgA)).toBe(true);
    const inSurvivor = await getTestDb().select({ id: softwareDeployments.id }).from(softwareDeployments)
      .where(and(eq(softwareDeployments.orgId, f.orgA), eq(softwareDeployments.requestId, req.requestId)));
    expect(inSurvivor).toHaveLength(2);
  });
});
