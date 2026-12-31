/**
 * #13193 — `POST /scripts/:id/execute` with a `target` naming the caller's
 * partner's device groups, against real PostgreSQL (breeze_app, forced RLS)
 * and the real auth middleware.
 *
 * Partner P has customer organizations A and B and a Quick Support
 * organization; partner Q has organization C. Proves:
 *  - a partner user with access to every organization runs a partner group's
 *    stored members in A and B (one batch, one `script.execute_group_target`
 *    row and one `script.execute` row per organization, all with the
 *    admission request id), and not a stored membership in Quick Support;
 *  - a partner group the execution-target gate refuses runs none of its own
 *    members, and its refusal is audited against no organization;
 *  - a member added after resolution is not run, and no request transaction
 *    is held when admission starts;
 *  - ids are lowercased; another partner's group and an unknown id get the
 *    same 404 body;
 *  - every existing guardrail still applies: MFA, `scripts:execute`, per-device
 *    admission (organization mismatch, OS, decommissioned), maintenance
 *    suppression, the partner trust gate, the 500 cap across organizations,
 *    `targetSessionId` and `runAs` validation, the session-token-only route;
 *  - a partner user with selected access gets 403, an organization user keeps
 *    today's 400, and a rejected request is audited against no organization
 *    and attributed to the caller's partner.
 */
import './setup';

import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __setReviewedGroupsExecuteForTest } from '../../services/executionGroupMembers';

const hooks = vi.hoisted(() => ({
  /** Runs when the route hands the resolved ids to admission. */
  beforeExecute: null as null | (() => Promise<void>),
  /** The ambient DB context at that moment, one entry per call. */
  contextAtExecute: [] as unknown[],
  /** Devices the maintenance check reports in an active script-suppressing window. */
  suppressed: new Set<string>(),
}));

vi.mock('../../services/scriptExecution', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/scriptExecution')>();
  const { getCurrentDbAccessContext } = await import('../../db');
  return {
    ...actual,
    executeScriptOnDevices: async (input: Parameters<typeof actual.executeScriptOnDevices>[0]) => {
      hooks.contextAtExecute.push(getCurrentDbAccessContext() ?? null);
      if (hooks.beforeExecute) await hooks.beforeExecute();
      return actual.executeScriptOnDevices(input);
    },
  };
});

// The window rules themselves are covered by the maintenance suites; here only
// "a device in a script-suppressing window is suppressed on this run".
vi.mock('../../services/featureConfigResolver', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/featureConfigResolver')>();
  return {
    ...actual,
    checkDeviceMaintenanceWindow: async (deviceId: string, now?: Date) => hooks.suppressed.has(deviceId)
      ? {
        active: true, suppressAlerts: false, suppressPatching: false, suppressAutomations: false,
        suppressScripts: true, rebootIfPending: false, endsAt: null,
      } as never
      : actual.checkDeviceMaintenanceWindow(deviceId, now),
  };
});
vi.mock('../../services/maintenanceWindowBatch', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/maintenanceWindowBatch')>();
  return {
    ...actual,
    checkDeviceMaintenanceWindows: async (deviceIds: readonly string[], now: Date) => new Map([
      ...await actual.checkDeviceMaintenanceWindows(deviceIds, now),
      ...deviceIds.filter((id) => hooks.suppressed.has(id)).map((id) => [id, {
        active: true, suppressAlerts: false, suppressPatching: false, suppressAutomations: false,
        suppressScripts: true, rebootIfPending: false, endsAt: null,
      } as never] as const),
    ]),
  };
});

import { apiKeys, partners, scriptExecutionBatches, scriptExecutions, scripts } from '../../db/schema';
import { apiKeyAuthMiddleware } from '../../middleware/apiKeyAuth';
import { scriptRoutes } from '../../routes/scripts';
import { resetRefusedExecutionGroupAuditThrottle } from '../../services/executionTargetGating';
import { createAccessToken } from '../../services/jwt';
import {
  assignUserToOrganization,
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

const REFUSED_ACTION = 'device_group.execution_target_refused_agent_reported_fields';

// Mounted at the production prefix so the auth middleware's self-managed
// predicate matches (#7103): the handler runs with no request transaction.
function buildApp(): Hono {
  const app = new Hono();
  app.route('/api/v1/scripts', scriptRoutes);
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

async function tokenFor(input: {
  userId: string; email: string; roleId: string; partnerId: string; orgId: string | null;
  scope: 'partner' | 'organization'; mfa?: boolean;
}): Promise<string> {
  return createAccessToken({
    sub: input.userId,
    email: input.email,
    roleId: input.roleId,
    orgId: input.orgId,
    partnerId: input.partnerId,
    scope: input.scope,
    mfa: input.mfa ?? true,
    aep: 1,
    mep: 1,
    sid: randomUUID(),
  });
}

async function seed() {
  const env = await setupTestEnvironment({ scope: 'partner' });
  const partnerId = env.partner.id;
  const orgA = env.organization.id;
  const orgB = (await createOrganization({ partnerId })).id;
  const quickSupport = (await createOrganization({ partnerId, type: 'quick_support' })).id;
  const otherPartnerId = (await createPartner()).id;
  const orgC = (await createOrganization({ partnerId: otherPartnerId })).id;
  const siteA = env.site.id;
  const siteB = (await createSite({ orgId: orgB }))!.id;
  const siteQS = (await createSite({ orgId: quickSupport }))!.id;
  const siteC = (await createSite({ orgId: orgC }))!.id;
  const a1 = (await createDevice({ orgId: orgA, siteId: siteA })).id;
  const a2 = (await createDevice({ orgId: orgA, siteId: siteA })).id;
  const b1 = (await createDevice({ orgId: orgB, siteId: siteB })).id;
  const qs1 = (await createDevice({ orgId: quickSupport, siteId: siteQS })).id;
  const c1 = (await createDevice({ orgId: orgC, siteId: siteC })).id;

  // Keyed on a server-controlled field: accepted. A stored membership in the
  // partner's Quick Support organization sits beside the two real members.
  const gAccepted = await seedPartnerGroup(partnerId, all(rule('osType', 'equals', 'windows')), ['osType'], [
    { deviceId: a1, orgId: orgA }, { deviceId: b1, orgId: orgB }, { deviceId: qs1, orgId: quickSupport },
  ]);
  // Keyed on a field the device reports about itself: refused. Its own member differs.
  const gRefused = await seedPartnerGroup(partnerId, all(rule('hostname', 'contains', 'host')), ['hostname'], [
    { deviceId: a2, orgId: orgA },
  ]);
  const gOtherPartner = await seedPartnerGroup(otherPartnerId, all(rule('osType', 'equals', 'windows')), ['osType'], [
    { deviceId: c1, orgId: orgC },
  ]);

  const [script] = await getTestDb().insert(scripts).values({
    orgId: null,
    partnerId,
    name: 'Partner Script',
    osTypes: ['windows'],
    language: 'powershell',
    content: 'Write-Output ok',
  }).returning({ id: scripts.id });

  const token = await tokenFor({
    userId: env.user.id, email: env.user.email, roleId: env.role.id, partnerId, orgId: null, scope: 'partner',
  });

  return {
    env, partnerId, otherPartnerId, orgA, orgB, orgC, quickSupport, siteA, siteB,
    a1, a2, b1, qs1, c1, gAccepted, gRefused, gOtherPartner, scriptId: script!.id, token,
  };
}

let f: Awaited<ReturnType<typeof seed>>;
let app: Hono;

beforeEach(async () => {
  hooks.beforeExecute = null;
  hooks.contextAtExecute = [];
  hooks.suppressed = new Set();
  resetRefusedExecutionGroupAuditThrottle();
  f = await seed();
  app = buildApp();
});

function execute(body: Record<string, unknown>, token = f.token, scriptId = f.scriptId, headers: Record<string, string> = {}) {
  return Promise.resolve(app.request(`/api/v1/scripts/${scriptId}/execute`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  }));
}

const target = (...groupIds: string[]) => ({ target: { type: 'groups', groupIds } });

async function executedDeviceIds(scriptId = f.scriptId): Promise<string[]> {
  const rows = await getTestDb().select({ deviceId: scriptExecutions.deviceId }).from(scriptExecutions)
    .where(eq(scriptExecutions.scriptId, scriptId));
  return rows.map((row) => row.deviceId).sort();
}

type AuditRow = { orgId: string | null; partnerId: string | null; result: string; details: Record<string, unknown> };

/** Rows of `action` for `resourceId`, once `count` have landed and nothing more follows (fire-and-forget writes). */
async function auditRows(action: string, resourceId: string, count: number): Promise<AuditRow[]> {
  const read = async () => (await getTestDb().execute<{
    org_id: string | null; partner_id: string | null; result: string; details: Record<string, unknown>;
  }>(sql`
    SELECT org_id, partner_id, result, details FROM audit_logs
    WHERE action = ${action} AND resource_id = ${resourceId}::uuid ORDER BY org_id NULLS FIRST
  `)).map((row) => ({ orgId: row.org_id, partnerId: row.partner_id, result: row.result, details: row.details }));
  if (count > 0) {
    await vi.waitFor(async () => expect((await read()).length).toBeGreaterThanOrEqual(count), { timeout: 5_000, interval: 50 });
  }
  await new Promise((resolve) => setTimeout(resolve, 400));
  return read();
}

const byOrg = (rows: AuditRow[]) => Object.fromEntries(rows.map((row) => [row.orgId, row]));

describe('script runs on partner groups (#13193)', () => {
  // A hostname group is refused only while reviewed groups do not run; these
  // tests turn them off (the test switch) to cover the refusal path.
  beforeEach(() => __setReviewedGroupsExecuteForTest(false));
  afterEach(() => __setReviewedGroupsExecuteForTest(null));

  it("runs a partner group's stored members in each organization, one batch and one audit pair per organization", async () => {
    const res = await execute(target(f.gAccepted));

    expect(res.status).toBe(201);
    const body = await res.json() as { requestId: string; targets: { requestedDeviceId: string; admission: string }[] };
    expect(body.targets.map((t) => [t.requestedDeviceId, t.admission]).sort())
      .toEqual([[f.a1, 'admitted'], [f.b1, 'admitted']].sort());
    // The Quick Support organization's stored membership is not an owner organization's.
    expect(await executedDeviceIds()).toEqual([f.a1, f.b1].sort());

    const batches = await getTestDb().select({ orgId: scriptExecutionBatches.orgId, devicesTargeted: scriptExecutionBatches.devicesTargeted })
      .from(scriptExecutionBatches).where(eq(scriptExecutionBatches.scriptId, f.scriptId));
    expect(batches).toHaveLength(2);
    expect(batches.map((b) => [b.orgId, b.devicesTargeted]).sort()).toEqual([[f.orgA, 1], [f.orgB, 1]].sort());

    const groupRows = await auditRows('script.execute_group_target', f.scriptId, 2);
    expect(groupRows).toHaveLength(2);
    const groupByOrg = byOrg(groupRows);
    expect(Object.keys(groupByOrg).sort()).toEqual([f.orgA, f.orgB].sort());
    expect(groupByOrg[f.orgA]!.details).toMatchObject({ count: 1, outcome: 'admitted', requestId: body.requestId });
    expect(groupByOrg[f.orgB]!.details).toMatchObject({ count: 1, outcome: 'admitted', requestId: body.requestId });
    for (const [orgId, deviceId] of [[f.orgA, f.a1], [f.orgB, f.b1]] as const) {
      expect(groupByOrg[orgId]!.details.deviceIds).toEqual([deviceId]);
      expect(groupByOrg[orgId]!.details.target).toEqual({ type: 'groups', groupIds: [f.gAccepted] });
    }

    const executeRows = await auditRows('script.execute', f.scriptId, 2);
    expect(executeRows).toHaveLength(2);
    for (const orgId of [f.orgA, f.orgB]) {
      const row = byOrg(executeRows)[orgId]!;
      expect(row.details.requestId).toBe(body.requestId);
      expect((row.details.targets as { requestedDeviceId: string }[]).map((t) => t.requestedDeviceId))
        .toEqual([orgId === f.orgA ? f.a1 : f.b1]);
    }
    // Nothing is recorded in the Quick Support organization.
    expect(groupRows.concat(executeRows).some((row) => row.orgId === f.quickSupport)).toBe(false);
  });

  it("a refused partner group runs none of its own members; the accepted group's members run", async () => {
    const res = await execute(target(f.gAccepted, f.gRefused));

    expect(res.status).toBe(201);
    const body = await res.json() as { warnings: string[] };
    expect(body.warnings).toEqual([expect.stringContaining(f.gRefused)]);
    expect(await executedDeviceIds()).toEqual([f.a1, f.b1].sort());
    const refusals = await auditRows(REFUSED_ACTION, f.gRefused, 1);
    expect(refusals.map((row) => ({ orgId: row.orgId, partnerId: row.partnerId }))).toEqual([{ orgId: null, partnerId: f.partnerId }]);
  });

  it('a member that moved to an organization of another partner is not resolved at all', async () => {
    const siteC = (await createSite({ orgId: f.orgC }))!.id;
    await getTestDb().execute(sql`UPDATE devices SET org_id = ${f.orgC}, site_id = ${siteC} WHERE id = ${f.b1}`);

    const res = await execute(target(f.gAccepted));

    expect(res.status).toBe(201);
    const body = await res.json() as { targets: { requestedDeviceId: string }[] };
    expect(body.targets.map((t) => t.requestedDeviceId)).toEqual([f.a1]);
    expect(await executedDeviceIds()).toEqual([f.a1]);
  });

  it('a member added after resolution is not run, and no request transaction is held when admission starts', async () => {
    const late = (await createDevice({ orgId: f.orgA, siteId: f.siteA })).id;
    hooks.beforeExecute = () => addMember(f.gAccepted, late, f.orgA);

    const res = await execute(target(f.gAccepted));

    expect(res.status).toBe(201);
    expect(await executedDeviceIds()).toEqual([f.a1, f.b1].sort());
    expect(hooks.contextAtExecute).toEqual([null]);
  });

  it('resolves an owned id given in uppercase', async () => {
    const res = await execute(target(f.gAccepted.toUpperCase()));

    expect(res.status).toBe(201);
    expect(await executedDeviceIds()).toEqual([f.a1, f.b1].sort());
  });

  it("another partner's group and an unknown id get the same 404 body", async () => {
    const unknown = randomUUID();
    const other = await execute(target(f.gOtherPartner));
    const missing = await execute(target(unknown));

    expect(other.status).toBe(404);
    expect(missing.status).toBe(404);
    const otherBody = (await other.text()).replaceAll(f.gOtherPartner, '<id>');
    const missingBody = (await missing.text()).replaceAll(unknown, '<id>');
    expect(otherBody).toBe(missingBody);
    expect(JSON.parse(otherBody)).toMatchObject({ code: 'GROUP_NOT_FOUND', groupIds: ['<id>'] });
    expect(await executedDeviceIds()).toEqual([]);
  });

  it('a partner user with selected organization access gets 403, audited against no organization', async () => {
    const user = await createUser({ partnerId: f.partnerId, orgId: null });
    const role = await createRole({ scope: 'partner', partnerId: f.partnerId });
    await grantRolePermissions(role.id, [{ resource: '*', action: '*' }]);
    await assignUserToPartner(user.id, f.partnerId, role.id, 'selected');
    await getTestDb().execute(sql`UPDATE partner_users SET org_ids = ARRAY[${f.orgA}]::uuid[] WHERE user_id = ${user.id}`);
    const token = await tokenFor({ userId: user.id, email: user.email, roleId: role.id, partnerId: f.partnerId, orgId: null, scope: 'partner' });

    const res = await execute(target(f.gAccepted), token);

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      code: 'PARTNER_GROUP_TARGET_UNSUPPORTED',
      groupIds: [f.gAccepted],
      error: expect.stringContaining('access to all organizations'),
    });
    expect(await executedDeviceIds()).toEqual([]);
    const rows = await auditRows('script.execute_group_target', f.scriptId, 1);
    expect(rows.map((row) => ({ orgId: row.orgId, partnerId: row.partnerId, result: row.result })))
      .toEqual([{ orgId: null, partnerId: f.partnerId, result: 'failure' }]);
  });

  it("an organization user keeps today's 400 refusal", async () => {
    const user = await createUser({ partnerId: f.partnerId, orgId: f.orgA });
    const role = await createRole({ scope: 'organization', orgId: f.orgA });
    await grantRolePermissions(role.id, [{ resource: '*', action: '*' }]);
    await assignUserToOrganization(user.id, f.orgA, role.id);
    const token = await tokenFor({ userId: user.id, email: user.email, roleId: role.id, partnerId: f.partnerId, orgId: f.orgA, scope: 'organization' });

    const res = await execute(target(f.gAccepted), token);

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'PARTNER_GROUP_TARGET_UNSUPPORTED', groupIds: [f.gAccepted] });
    expect(await executedDeviceIds()).toEqual([]);
  });

  it('holds the run to 500 devices across organizations, never truncating, audited against no organization', async () => {
    // 250 more members in each organization: 502 with a1 and b1.
    for (const [orgId, siteId] of [[f.orgA, f.siteA], [f.orgB, f.siteB]] as const) {
      await getTestDb().execute(sql`
        WITH added AS (
          INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version)
          SELECT ${orgId}, ${siteId}, 'bulk-' || gen_random_uuid(), 'bulk-' || n, 'windows', '11', 'amd64', '2.0.0'
          FROM generate_series(1, 250) AS n
          RETURNING id
        )
        INSERT INTO device_group_memberships (device_id, group_id, org_id, added_by)
        SELECT id, ${f.gAccepted}, ${orgId}, 'dynamic_rule' FROM added
      `);
    }

    const res = await execute(target(f.gAccepted));

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'TOO_MANY_TARGETS', count: 502, perGroupCounts: [{ id: f.gAccepted, memberCount: 502 }] });
    expect(await executedDeviceIds()).toEqual([]);
    const rows = await auditRows('script.execute_group_target', f.scriptId, 1);
    expect(rows.map((row) => ({ orgId: row.orgId, partnerId: row.partnerId, code: row.details.code })))
      .toEqual([{ orgId: null, partnerId: f.partnerId, code: 'TOO_MANY_TARGETS' }]);
  });

  it("an organization-owned script runs only on its organization's members; the rest are denied one by one and recorded once at partner level", async () => {
    const [orgScript] = await getTestDb().insert(scripts).values({
      orgId: f.orgA, name: 'Org A Script', osTypes: ['windows'], language: 'powershell', content: 'Write-Output ok',
    }).returning({ id: scripts.id });

    const res = await execute(target(f.gAccepted), f.token, orgScript!.id);

    expect(res.status).toBe(201);
    const body = await res.json() as { requestId: string; targets: { requestedDeviceId: string; admission: string; reasonCode?: string }[] };
    expect(body.targets.map((t) => [t.requestedDeviceId, t.admission, t.reasonCode ?? null]).sort()).toEqual([
      [f.a1, 'admitted', null],
      [f.b1, 'denied', 'script_org_mismatch'],
    ].sort());
    expect(await executedDeviceIds(orgScript!.id)).toEqual([f.a1]);

    const groupRows = await auditRows('script.execute_group_target', orgScript!.id, 2);
    expect(groupRows.map((row) => ({
      orgId: row.orgId,
      partnerId: row.partnerId,
      deviceIds: row.details.deviceIds,
      groupIds: (row.details.target as { groupIds: string[] }).groupIds,
      outcome: row.details.outcome,
    }))).toEqual([
      // org_id NULLS FIRST: the partner-level row for the denied remainder, then A's own.
      { orgId: null, partnerId: f.partnerId, deviceIds: [f.b1], groupIds: [f.gAccepted], outcome: 'none_admitted' },
      { orgId: f.orgA, partnerId: null, deviceIds: [f.a1], groupIds: [f.gAccepted], outcome: 'admitted' },
    ]);
    expect(groupRows[0]!.details).toMatchObject({
      count: 1,
      admissionStatus: 'rejected',
      requestId: body.requestId,
      targets: [{ requestedDeviceId: f.b1, admission: 'denied', reasonCode: 'script_org_mismatch' }],
    });
    const executeRows = await auditRows('script.execute', orgScript!.id, 1);
    expect(executeRows.map((row) => ({
      orgId: row.orgId,
      devices: (row.details.targets as { requestedDeviceId: string }[]).map((t) => t.requestedDeviceId),
    }))).toEqual([{ orgId: f.orgA, devices: [f.a1] }]);

    // Nothing under B carries A's script, by id, name or in its details.
    const underB = await getTestDb().execute<{ id: string }>(sql`
      SELECT id FROM audit_logs
      WHERE org_id = ${f.orgB}
        AND (resource_id = ${orgScript!.id}::uuid OR resource_name = 'Org A Script' OR details::text LIKE ${`%${orgScript!.id}%`})
    `);
    expect(underB).toHaveLength(0);
  });

  it('a partner-owned script: an organization none of whose devices was admitted gets its group-target row and its own rejected script.execute row', async () => {
    await getTestDb().execute(sql`UPDATE devices SET os_type = 'linux' WHERE id = ${f.b1}`);

    const res = await execute(target(f.gAccepted));

    expect(res.status).toBe(201);
    const body = await res.json() as { requestId: string };
    const groupRows = await auditRows('script.execute_group_target', f.scriptId, 2);
    expect(groupRows.map((row) => [row.orgId, row.details.deviceIds, row.details.outcome]).sort())
      .toEqual([[f.orgA, [f.a1], 'admitted'], [f.orgB, [f.b1], 'none_admitted']].sort());

    // The run admitted a device, so every organization of the run gets its
    // script.execute row, each with only its own devices' results.
    const executeRows = await auditRows('script.execute', f.scriptId, 2);
    expect(executeRows.map((row) => row.orgId).sort()).toEqual([f.orgA, f.orgB].sort());
    const executeByOrg = byOrg(executeRows);
    expect(executeByOrg[f.orgA]!.details).toMatchObject({ requestId: body.requestId, admissionStatus: 'queued' });
    expect((executeByOrg[f.orgA]!.details.targets as { requestedDeviceId: string }[]).map((t) => t.requestedDeviceId))
      .toEqual([f.a1]);
    expect(executeByOrg[f.orgB]!.details).toMatchObject({ requestId: body.requestId, admissionStatus: 'rejected' });
    expect((executeByOrg[f.orgB]!.details.targets as { requestedDeviceId: string; admission: string; reasonCode?: string }[])
      .map((t) => [t.requestedDeviceId, t.admission, t.reasonCode ?? null]))
      .toEqual([[f.b1, 'excluded', 'os_incompatible']]);
    // A's row names none of B's devices, anywhere in its details.
    expect(JSON.stringify(executeByOrg[f.orgA]!.details)).not.toContain(f.b1);
  });

  it('excludes members whose OS the script does not support and decommissioned members', async () => {
    await getTestDb().execute(sql`UPDATE devices SET os_type = 'linux' WHERE id = ${f.a1}`);
    await getTestDb().execute(sql`UPDATE devices SET status = 'decommissioned' WHERE id = ${f.b1}`);
    const extra = (await createDevice({ orgId: f.orgB, siteId: f.siteB })).id;
    await addMember(f.gAccepted, extra, f.orgB);

    const res = await execute(target(f.gAccepted));

    expect(res.status).toBe(201);
    const body = await res.json() as { targets: { requestedDeviceId: string; admission: string; reasonCode?: string }[] };
    expect(body.targets.map((t) => [t.requestedDeviceId, t.admission, t.reasonCode ?? null]).sort()).toEqual([
      [f.a1, 'excluded', 'os_incompatible'],
      [f.b1, 'excluded', 'device_decommissioned'],
      [extra, 'admitted', null],
    ].sort());
    expect(await executedDeviceIds()).toEqual([extra]);
  });

  it('suppresses a member in a script-suppressing maintenance window', async () => {
    hooks.suppressed.add(f.b1);

    const res = await execute(target(f.gAccepted));

    expect(res.status).toBe(201);
    const body = await res.json() as { targets: { requestedDeviceId: string; admission: string; reasonCode?: string }[] };
    expect(body.targets.find((t) => t.requestedDeviceId === f.b1)).toMatchObject({ admission: 'suppressed', reasonCode: 'maintenance_suppressed' });
    expect(await executedDeviceIds()).toEqual([f.a1]);
  });

  describe('partner trust gate', () => {
    const saved = { IS_HOSTED: process.env.IS_HOSTED, PARTNER_TRUST_MODE: process.env.PARTNER_TRUST_MODE };
    afterEach(() => {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });

    it("queues no command for a restricted partner's devices", async () => {
      process.env.IS_HOSTED = 'true';
      process.env.PARTNER_TRUST_MODE = 'enforce';
      await getTestDb().update(partners).set({ trustState: 'restricted' }).where(eq(partners.id, f.partnerId));

      const res = await execute(target(f.gAccepted));

      // The gate's denial aborts the run inside the dispatch transaction, as it
      // does for a deviceIds run: the request is refused and nothing is written.
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'TRUST_RESTRICTED' });
      expect(await executedDeviceIds()).toEqual([]);
      const commands = await getTestDb().execute<{ id: string }>(sql`
        SELECT id FROM device_commands WHERE device_id IN (${f.a1}, ${f.b1})
      `);
      expect(commands).toHaveLength(0);
    });
  });

  it('requires MFA before anything is read', async () => {
    const token = await tokenFor({
      userId: f.env.user.id, email: f.env.user.email, roleId: f.env.role.id, partnerId: f.partnerId, orgId: null,
      scope: 'partner', mfa: false,
    });

    const res = await execute(target(f.gAccepted), token);

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'MFA_REQUIRED' });
    expect(await executedDeviceIds()).toEqual([]);
    expect(await auditRows('script.execute_group_target', f.scriptId, 0)).toEqual([]);
  });

  it('requires the scripts:execute permission', async () => {
    const user = await createUser({ partnerId: f.partnerId, orgId: null });
    const role = await createRole({ scope: 'partner', partnerId: f.partnerId });
    await grantRolePermissions(role.id, [{ resource: 'scripts', action: 'read' }]);
    await assignUserToPartner(user.id, f.partnerId, role.id, 'all');
    const token = await tokenFor({ userId: user.id, email: user.email, roleId: role.id, partnerId: f.partnerId, orgId: null, scope: 'partner' });

    const res = await execute(target(f.gAccepted), token);

    expect(res.status).toBe(403);
    expect(await executedDeviceIds()).toEqual([]);
    expect(await auditRows('script.execute_group_target', f.scriptId, 0)).toEqual([]);
  });

  it('takes a session token only: a valid API key with scripts permissions is refused before the handler', async () => {
    const rawKey = `brz_${randomBytes(24).toString('hex')}`;
    await getTestDb().insert(apiKeys).values({
      orgId: f.orgA, createdBy: f.env.user.id, name: 'scripts key',
      keyHash: createHash('sha256').update(rawKey).digest('hex'), keyPrefix: rawKey.slice(0, 12),
      scopes: ['scripts:read', 'scripts:execute'], status: 'active',
    });
    // Control: the key authenticates where API keys are accepted.
    const keyApp = new Hono();
    keyApp.use('*', apiKeyAuthMiddleware);
    keyApp.get('/probe', (c) => c.json({ ok: true }));
    expect((await keyApp.request('/probe', { headers: { 'X-API-Key': rawKey } })).status).toBe(200);

    const header = await Promise.resolve(app.request(`/api/v1/scripts/${f.scriptId}/execute`, {
      method: 'POST',
      headers: { 'X-API-Key': rawKey, 'Content-Type': 'application/json' },
      body: JSON.stringify(target(f.gAccepted)),
    }));
    const bearer = await execute(target(f.gAccepted), rawKey);

    expect(header.status).toBe(401);
    expect(bearer.status).toBe(401);
    expect(hooks.contextAtExecute).toEqual([]);
    expect(await executedDeviceIds()).toEqual([]);
    expect(await auditRows('script.execute_group_target', f.scriptId, 0)).toEqual([]);
  });

  it('refuses targetSessionId and runAs "elevated" with a group target before resolving', async () => {
    const session = await execute({ ...target(f.gAccepted), runAs: 'user', targetSessionId: 2 });
    const elevated = await execute({ ...target(f.gAccepted), runAs: 'elevated' });

    expect(session.status).toBe(400);
    expect(elevated.status).toBe(400);
    expect(hooks.contextAtExecute).toEqual([]);
    expect(await executedDeviceIds()).toEqual([]);
  });
});
