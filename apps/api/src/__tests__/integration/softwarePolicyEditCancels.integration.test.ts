/**
 * A software policy save that disarms a title cancels the list's queued
 * automatic uninstalls of it (#14736), on real Postgres as `breeze_app` under
 * forced RLS, through the production auth middleware (bearer tokens) and the
 * two AI policy tools.
 *
 * Every case seeds, beside the uninstall that must be cancelled, the commands
 * that must survive: the same title queued by another list in the same
 * organization, a person's Remove from devices run of it (has a requester),
 * and the list's uninstall of it in an organization the list does not govern.
 *
 * Fixture writes use the privileged integration connection. The global setup
 * resets the database between tests.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// The compliance check the save queues is a BullMQ job; not under test.
vi.mock('../../jobs/softwareComplianceWorker', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../jobs/softwareComplianceWorker')>()),
  scheduleSoftwareComplianceCheck: vi.fn(async () => 'job-1'),
}));

import { runOutsideDbContext, withDbAccessContext } from '../../db';
import { deviceCommands, softwareComplianceStatus, softwarePolicies, softwarePolicyAudit } from '../../db/schema';
import { softwarePoliciesRoutes } from '../../routes/softwarePolicies';
import { registerComplianceTools } from '../../services/aiToolsCompliance';
import { registerPolicyPrereqTools } from '../../services/aiToolsPolicyPrereqs';
import type { AuthContext } from '../../middleware/auth';
import {
  createDevice,
  createOrganization,
  createPartner,
  createSite,
  setupTestEnvironment,
  type TestEnvironment,
} from './db-utils';
import { getTestDb } from './setup';

const PERMS = [
  { resource: 'devices', action: 'read' },
  { resource: 'devices', action: 'write' },
  { resource: 'devices', action: 'execute' },
];
const WRITE_ONLY = PERMS.filter((perm) => perm.action !== 'execute');

type Rule = { name: string; vendor?: string; autoRemove?: boolean; minVersion?: string; maxVersion?: string };

const TITLE = 'Example Toolbar';

async function insertPolicy(values: {
  orgId: string | null;
  partnerId?: string | null;
  rules: Rule[];
  enforceMode?: boolean;
  isActive?: boolean;
  remediationOptions?: Record<string, unknown> | null;
  mode?: 'blocklist' | 'allowlist' | 'audit';
}): Promise<string> {
  const [row] = await getTestDb().insert(softwarePolicies).values({
    orgId: values.orgId,
    partnerId: values.partnerId ?? null,
    name: `List ${randomUUID().slice(0, 6)}`,
    mode: values.mode ?? 'blocklist',
    rules: { software: values.rules },
    enforceMode: values.enforceMode ?? true,
    isActive: values.isActive ?? true,
    remediationOptions: values.remediationOptions ?? null,
  }).returning({ id: softwarePolicies.id });
  return row!.id;
}

async function queueUninstall(
  deviceId: string,
  policyId: string,
  name = TITLE,
  over: { createdBy?: string | null; version?: string; status?: 'pending' | 'sent' } = {},
): Promise<string> {
  const [row] = await getTestDb().insert(deviceCommands).values({
    deviceId,
    type: 'software_uninstall',
    status: over.status ?? 'pending',
    payload: { name, version: over.version ?? '1.0', policyId, source: 'software_policy' },
    createdBy: over.createdBy ?? null,
  }).returning({ id: deviceCommands.id });
  return row!.id;
}

async function statusOf(id: string): Promise<string | undefined> {
  const [row] = await getTestDb().select({ status: deviceCommands.status }).from(deviceCommands).where(eq(deviceCommands.id, id));
  return row?.status;
}

async function cancelAudits(policyId: string) {
  // The policy audit write is fire-and-forget after the save.
  await new Promise((resolve) => setTimeout(resolve, 200));
  const rows = await getTestDb().select().from(softwarePolicyAudit).where(eq(softwarePolicyAudit.policyId, policyId));
  return rows.filter((row) => row.action === 'inventory_uninstalls_cancelled');
}

async function request(env: TestEnvironment, method: 'PATCH' | 'DELETE', policyId: string, body?: unknown): Promise<Response> {
  const instance = new Hono();
  instance.route('/software-policies', softwarePoliciesRoutes);
  return instance.request(`/software-policies/${policyId}`, {
    method,
    headers: { Authorization: `Bearer ${env.token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

/**
 * An organization-scope caller, the list under test in their organization, and
 * the commands that must survive any edit of it.
 */
async function seedOrg(opts: { rules: Rule[]; remediationOptions?: Record<string, unknown> | null; perms?: typeof PERMS }) {
  const env = await setupTestEnvironment({
    scope: 'organization',
    rolePermissions: opts.perms ?? PERMS,
    sessionWithSecondFactor: true,
  });
  const orgId = env.organization.id;
  const deviceId = (await createDevice({ orgId, siteId: env.site.id })).id;
  const policyId = await insertPolicy({ orgId, rules: opts.rules, remediationOptions: opts.remediationOptions });
  const otherListId = await insertPolicy({ orgId, rules: [{ name: TITLE, autoRemove: true }] });

  const otherOrgId = (await createOrganization({ partnerId: env.partner.id }))!.id;
  const otherSiteId = (await createSite({ orgId: otherOrgId })).id;
  const otherDeviceId = (await createDevice({ orgId: otherOrgId, siteId: otherSiteId })).id;

  const target = await queueUninstall(deviceId, policyId);
  const survivors = {
    otherList: await queueUninstall(deviceId, otherListId),
    person: await queueUninstall(deviceId, policyId, TITLE, { createdBy: env.user.id }),
    otherOrg: await queueUninstall(otherDeviceId, policyId),
  };
  // An agent already claimed this one: it is not cancelled.
  const claimed = await queueUninstall(deviceId, policyId, TITLE, { status: 'sent' });
  return { env, orgId, deviceId, policyId, target, survivors, claimed };
}

async function expectSurvivors(survivors: Record<string, string>, claimed?: string) {
  for (const [label, id] of Object.entries(survivors)) {
    expect(await statusOf(id), `${label} must stay queued`).toBe('pending');
  }
  if (claimed) expect(await statusOf(claimed), 'a claimed command is not cancelled').toBe('sent');
}

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('PATCH /software-policies/:id cancels the queued automatic uninstalls of the titles it disarms', () => {
  it('the rule\'s autoRemove cleared, by a caller without devices.execute (disarming needs only the edit permission)', async () => {
    const f = await seedOrg({ rules: [{ name: TITLE, autoRemove: true }, { name: 'Other Tool' }], perms: WRITE_ONLY });

    const res = await request(f.env, 'PATCH', f.policyId, { rules: { software: [{ name: TITLE }, { name: 'Other Tool' }] } });
    expect(res.status, await res.clone().text()).toBe(200);

    expect(await statusOf(f.target)).toBe('cancelled');
    await expectSurvivors(f.survivors, f.claimed);
    const audits = await cancelAudits(f.policyId);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actor: 'user', actorId: f.env.user.id, orgId: f.orgId });
    expect(audits[0]!.details).toMatchObject({ softwareNames: [TITLE], cancelled: 1, reason: 'policy_update' });
  });

  it('the rule deleted', async () => {
    const f = await seedOrg({ rules: [{ name: TITLE, autoRemove: true }, { name: 'Other Tool' }] });

    const res = await request(f.env, 'PATCH', f.policyId, { rules: { software: [{ name: 'Other Tool' }] } });
    expect(res.status, await res.clone().text()).toBe(200);

    expect(await statusOf(f.target)).toBe('cancelled');
    await expectSurvivors(f.survivors);
  });

  it('the list deactivated', async () => {
    const f = await seedOrg({ rules: [{ name: TITLE, autoRemove: true }] });

    const res = await request(f.env, 'PATCH', f.policyId, { isActive: false });
    expect(res.status, await res.clone().text()).toBe(200);

    expect(await statusOf(f.target)).toBe('cancelled');
    await expectSurvivors(f.survivors);
  });

  it('enforcement turned off', async () => {
    const f = await seedOrg({ rules: [{ name: TITLE, autoRemove: true }] });

    const res = await request(f.env, 'PATCH', f.policyId, { enforceMode: false });
    expect(res.status, await res.clone().text()).toBe(200);

    expect(await statusOf(f.target)).toBe('cancelled');
    await expectSurvivors(f.survivors);
  });

  it('the list-wide automatic uninstall turned off cancels the titles it alone armed, not those a rule still arms', async () => {
    const f = await seedOrg({
      rules: [{ name: TITLE }, { name: 'Kept Tool', autoRemove: true }],
      remediationOptions: { autoUninstall: true },
    });
    const kept = await queueUninstall(f.deviceId, f.policyId, 'Kept Tool');

    const res = await request(f.env, 'PATCH', f.policyId, { remediationOptions: { autoUninstall: false } });
    expect(res.status, await res.clone().text()).toBe(200);

    expect(await statusOf(f.target)).toBe('cancelled');
    expect(await statusOf(kept), 'a title its own rule still arms stays queued').toBe('pending');
    await expectSurvivors(f.survivors);
  });

  it('the list switched from blocklist to allowlist', async () => {
    const f = await seedOrg({ rules: [{ name: TITLE, autoRemove: true }] });

    const res = await request(f.env, 'PATCH', f.policyId, { mode: 'allowlist', rules: { software: [{ name: TITLE }] } });
    expect(res.status, await res.clone().text()).toBe(200);

    expect(await statusOf(f.target)).toBe('cancelled');
    await expectSurvivors(f.survivors, f.claimed);
  });

  it('a wildcard rule disarmed cancels the titles it matched', async () => {
    const f = await seedOrg({ rules: [{ name: 'Example*', autoRemove: true }] });

    const res = await request(f.env, 'PATCH', f.policyId, { rules: { software: [{ name: 'Example*' }] } });
    expect(res.status, await res.clone().text()).toBe(200);

    expect(await statusOf(f.target)).toBe('cancelled');
    await expectSurvivors(f.survivors);
  });

  it('an edit that leaves the title armed cancels nothing and writes no cancel audit', async () => {
    const f = await seedOrg({
      rules: [{ name: TITLE, autoRemove: true }, { name: 'Other Tool', autoRemove: true }],
      remediationOptions: { autoUninstall: true },
    });

    // A rename, the other rule's flag cleared, and the list-wide option turned
    // off: the title's own rule still arms it throughout.
    for (const body of [
      { name: 'Renamed list' },
      { rules: { software: [{ name: TITLE, autoRemove: true }, { name: 'Other Tool' }] } },
      { remediationOptions: { autoUninstall: false } },
    ]) {
      const res = await request(f.env, 'PATCH', f.policyId, body);
      expect(res.status, await res.clone().text()).toBe(200);
    }

    expect(await statusOf(f.target)).toBe('pending');
    await expectSurvivors(f.survivors);
    expect(await cancelAudits(f.policyId)).toHaveLength(0);
  });

  it('a partner-wide list cancels in every organization of its partner and in no other partner\'s', async () => {
    const env = await setupTestEnvironment({ scope: 'partner', rolePermissions: PERMS, sessionWithSecondFactor: true });
    const partnerId = env.partner.id;
    const deviceA = (await createDevice({ orgId: env.organization.id, siteId: env.site.id })).id;
    const orgB = (await createOrganization({ partnerId }))!.id;
    const deviceB = (await createDevice({ orgId: orgB, siteId: (await createSite({ orgId: orgB })).id })).id;
    const otherPartner = await createPartner();
    const orgC = (await createOrganization({ partnerId: otherPartner.id }))!.id;
    const deviceC = (await createDevice({ orgId: orgC, siteId: (await createSite({ orgId: orgC })).id })).id;

    const policyId = await insertPolicy({ orgId: null, partnerId, rules: [{ name: TITLE, autoRemove: true }] });
    const orgBList = await insertPolicy({ orgId: orgB, rules: [{ name: TITLE, autoRemove: true }] });
    const inA = await queueUninstall(deviceA, policyId);
    const inB = await queueUninstall(deviceB, policyId);
    const survivors = {
      otherPartner: await queueUninstall(deviceC, policyId),
      orgBOwnList: await queueUninstall(deviceB, orgBList),
      person: await queueUninstall(deviceA, policyId, TITLE, { createdBy: env.user.id }),
    };

    const res = await request(env, 'PATCH', policyId, { rules: { software: [{ name: TITLE }] } });
    expect(res.status, await res.clone().text()).toBe(200);

    expect(await statusOf(inA)).toBe('cancelled');
    expect(await statusOf(inB)).toBe('cancelled');
    await expectSurvivors(survivors);
    const audits = await cancelAudits(policyId);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ orgId: null, partnerId });
    expect(audits[0]!.details).toMatchObject({ cancelled: 2 });
  });
});

/**
 * #14794: the compliance row of a cancelled automatic uninstall. The
 * remediation worker writes `pending` and adds one attempt when it queues the
 * command; a cancel is not a failure, so the row goes back to `none` and the
 * attempt is given back.
 */
describe('a cancelled automatic uninstall leaves its compliance row as no attempt was made', () => {
  async function seedComplianceRow(deviceId: string, policyId: string, over: {
    remediationStatus?: string;
    attempts?: number;
  } = {}): Promise<string> {
    const [row] = await getTestDb().insert(softwareComplianceStatus).values({
      deviceId,
      policyId,
      status: 'violation',
      lastChecked: new Date(),
      violations: [],
      remediationStatus: over.remediationStatus ?? 'pending',
      lastRemediationAttempt: new Date(Date.now() - 60_000),
      uninstallRemediationAttempts: over.attempts ?? 3,
    }).returning({ id: softwareComplianceStatus.id });
    return row!.id;
  }

  async function queueRowUninstall(deviceId: string, policyId: string, complianceStatusId: string, status: 'pending' | 'sent' = 'pending') {
    const [row] = await getTestDb().insert(deviceCommands).values({
      deviceId,
      type: 'software_uninstall',
      status,
      payload: { name: TITLE, version: '1.0', policyId, complianceStatusId, source: 'software_policy' },
      createdBy: null,
    }).returning({ id: deviceCommands.id });
    return row!.id;
  }

  async function complianceRow(id: string) {
    const [row] = await getTestDb().select({
      remediationStatus: softwareComplianceStatus.remediationStatus,
      attempts: softwareComplianceStatus.uninstallRemediationAttempts,
      lastRemediationAttempt: softwareComplianceStatus.lastRemediationAttempt,
    }).from(softwareComplianceStatus).where(eq(softwareComplianceStatus.id, id));
    return row!;
  }

  it('a policy save that unticks the rule: the row reads none, not failed, and the attempt is not counted', async () => {
    const f = await seedOrg({ rules: [{ name: TITLE, autoRemove: true }] });
    const rowId = await seedComplianceRow(f.deviceId, f.policyId, { attempts: 3 });
    const command = await queueRowUninstall(f.deviceId, f.policyId, rowId);
    const before = await complianceRow(rowId);

    const res = await request(f.env, 'PATCH', f.policyId, { rules: { software: [{ name: TITLE }] } });
    expect(res.status, await res.clone().text()).toBe(200);

    expect(await statusOf(command)).toBe('cancelled');
    const after = await complianceRow(rowId);
    expect(after.remediationStatus).toBe('none');
    expect(after.attempts).toBe(2);
    // The cooldown still runs from the dispatch.
    expect(after.lastRemediationAttempt?.getTime()).toBe(before.lastRemediationAttempt?.getTime());
  });

  it('one job\'s several queued uninstalls cancelled by one save give back its one attempt, once', async () => {
    const f = await seedOrg({ rules: [{ name: TITLE, autoRemove: true }, { name: 'Other Tool', autoRemove: true }] });
    const rowId = await seedComplianceRow(f.deviceId, f.policyId, { attempts: 3 });
    const first = await queueRowUninstall(f.deviceId, f.policyId, rowId);
    const [second] = await getTestDb().insert(deviceCommands).values({
      deviceId: f.deviceId,
      type: 'software_uninstall',
      status: 'pending',
      payload: { name: 'Other Tool', version: '1.0', policyId: f.policyId, complianceStatusId: rowId, source: 'software_policy' },
      createdBy: null,
    }).returning({ id: deviceCommands.id });

    const res = await request(f.env, 'PATCH', f.policyId, { rules: { software: [{ name: TITLE }, { name: 'Other Tool' }] } });
    expect(res.status, await res.clone().text()).toBe(200);

    expect(await statusOf(first)).toBe('cancelled');
    expect(await statusOf(second!.id)).toBe('cancelled');
    expect(await complianceRow(rowId)).toMatchObject({ remediationStatus: 'none', attempts: 2 });
  });

  it('the attempt count never goes below zero', async () => {
    const f = await seedOrg({ rules: [{ name: TITLE, autoRemove: true }] });
    const rowId = await seedComplianceRow(f.deviceId, f.policyId, { attempts: 0 });
    await queueRowUninstall(f.deviceId, f.policyId, rowId);

    const res = await request(f.env, 'PATCH', f.policyId, { rules: { software: [{ name: TITLE }] } });
    expect(res.status, await res.clone().text()).toBe(200);

    expect(await complianceRow(rowId)).toMatchObject({ remediationStatus: 'none', attempts: 0 });
  });

  it('an attempt still in flight on the device keeps the row waiting on it', async () => {
    const f = await seedOrg({ rules: [{ name: TITLE, autoRemove: true }] });
    const rowId = await seedComplianceRow(f.deviceId, f.policyId, { attempts: 3 });
    const command = await queueRowUninstall(f.deviceId, f.policyId, rowId);
    await queueRowUninstall(f.deviceId, f.policyId, rowId, 'sent');

    const res = await request(f.env, 'PATCH', f.policyId, { rules: { software: [{ name: TITLE }] } });
    expect(res.status, await res.clone().text()).toBe(200);

    expect(await statusOf(command)).toBe('cancelled');
    expect(await complianceRow(rowId)).toMatchObject({ remediationStatus: 'pending', attempts: 3 });
  });

  it('a row that already failed keeps its failure and its attempt', async () => {
    const f = await seedOrg({ rules: [{ name: TITLE, autoRemove: true }] });
    const rowId = await seedComplianceRow(f.deviceId, f.policyId, { remediationStatus: 'failed', attempts: 3 });
    const command = await queueRowUninstall(f.deviceId, f.policyId, rowId);

    const res = await request(f.env, 'PATCH', f.policyId, { rules: { software: [{ name: TITLE }] } });
    expect(res.status, await res.clone().text()).toBe(200);

    expect(await statusOf(command)).toBe('cancelled');
    expect(await complianceRow(rowId)).toMatchObject({ remediationStatus: 'failed', attempts: 3 });
  });
});

/**
 * #14794: the Software Policies violations list shows the last recorded reason
 * beside a failed or given-up automatic uninstall, from the list answer itself
 * (no request per row).
 */
describe('GET /software-policies/violations carries the last recorded remediation reason', () => {
  it('the newest entry of remediation_errors, and null when there is none', async () => {
    const f = await seedOrg({ rules: [{ name: TITLE, autoRemove: true }] });
    const quietDevice = (await createDevice({ orgId: f.orgId, siteId: f.env.site.id })).id;
    await getTestDb().insert(softwareComplianceStatus).values([
      {
        deviceId: f.deviceId,
        policyId: f.policyId,
        status: 'violation',
        lastChecked: new Date(),
        violations: [],
        remediationStatus: 'gave_up',
        uninstallRemediationAttempts: 5,
        remediationErrors: [
          { softwareName: TITLE, message: 'Access is denied' },
          { softwareName: TITLE, message: 'Example Toolbar has no QuietUninstallString; refusing to guess silent switches' },
        ],
      },
      { deviceId: quietDevice, policyId: f.policyId, status: 'violation', lastChecked: new Date(), violations: [], remediationStatus: 'none' },
    ]);

    const instance = new Hono();
    instance.route('/software-policies', softwarePoliciesRoutes);
    const res = await instance.request(`/software-policies/violations?policyId=${f.policyId}`, {
      headers: { Authorization: `Bearer ${f.env.token}` },
    });
    expect(res.status, await res.clone().text()).toBe(200);
    const body = await res.json() as { data: Array<{ device: { id: string }; compliance: Record<string, unknown> }> };
    const byDevice = new Map(body.data.map((row) => [row.device.id, row.compliance]));
    expect(byDevice.get(f.deviceId)?.lastRemediationError)
      .toBe('Example Toolbar has no QuietUninstallString; refusing to guess silent switches');
    expect(byDevice.get(quietDevice)?.lastRemediationError).toBeNull();
    // The list answer does not carry the whole error history.
    expect(byDevice.get(f.deviceId)).not.toHaveProperty('remediationErrors');
  });
});

describe('the cancel runs in the save\'s transaction', () => {
  it('a cancel that fails rolls the save back with it: the rule keeps its flag and the uninstall stays queued', async () => {
    const f = await seedOrg({ rules: [{ name: TITLE, autoRemove: true }] });
    if (!/^[0-9a-f-]{36}$/.test(f.target)) throw new Error('bad id');
    await getTestDb().execute(sql.raw(`
      CREATE OR REPLACE FUNCTION test_refuse_command_cancel() RETURNS trigger AS $fn$
      BEGIN RAISE EXCEPTION 'test: cancel refused'; END
      $fn$ LANGUAGE plpgsql;
      DROP TRIGGER IF EXISTS test_refuse_command_cancel ON device_commands;
      CREATE TRIGGER test_refuse_command_cancel BEFORE UPDATE ON device_commands
        FOR EACH ROW WHEN (OLD.id = '${f.target}'::uuid) EXECUTE FUNCTION test_refuse_command_cancel();`));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await request(f.env, 'PATCH', f.policyId, { rules: { software: [{ name: TITLE }] } });
      expect(res.status).toBe(500);
    } finally {
      await getTestDb().execute(sql.raw(`
        DROP TRIGGER IF EXISTS test_refuse_command_cancel ON device_commands;
        DROP FUNCTION IF EXISTS test_refuse_command_cancel();`));
    }

    const [row] = await getTestDb().select().from(softwarePolicies).where(eq(softwarePolicies.id, f.policyId));
    expect((row!.rules as { software: Rule[] }).software).toEqual([{ name: TITLE, autoRemove: true }]);
    expect(await statusOf(f.target)).toBe('pending');
    expect(await cancelAudits(f.policyId)).toHaveLength(0);
  });
});

describe('DELETE /software-policies/:id cancels the list\'s queued automatic uninstalls', () => {
  it('the list deleted', async () => {
    const f = await seedOrg({ rules: [{ name: TITLE, autoRemove: true }] });

    const res = await request(f.env, 'DELETE', f.policyId);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await res.json()).toEqual({ success: true, id: f.policyId });

    expect(await statusOf(f.target)).toBe('cancelled');
    await expectSurvivors(f.survivors);
    const audits = await cancelAudits(f.policyId);
    expect(audits).toHaveLength(1);
    expect(audits[0]!.details).toMatchObject({ cancelled: 1, reason: 'policy_delete' });
  });
});

type ToolRegistry = Parameters<typeof registerComplianceTools>[0];
type RegisteredTool = ToolRegistry extends Map<string, infer T> ? T : never;
type ToolName = 'manage_software_policy' | 'manage_software_policies';

function tool(name: ToolName): RegisteredTool['handler'] {
  const registry: ToolRegistry = new Map();
  registerComplianceTools(registry);
  registerPolicyPrereqTools(registry);
  return registry.get(name)!.handler;
}

function runTool(env: TestEnvironment, name: ToolName, input: Record<string, unknown>): Promise<string> {
  const orgId = env.organization.id;
  const auth = {
    user: { id: env.user.id, email: 'tech@example.com', name: 'Tech', isPlatformAdmin: false },
    token: { mfa: true },
    scope: 'organization',
    orgId,
    partnerId: env.partner.id,
    accessibleOrgIds: [orgId],
    orgCondition: (column: Parameters<typeof eq>[0]) => eq(column, orgId),
    canAccessOrg: (id: string) => id === orgId,
  } as unknown as AuthContext;
  // As aiTools.ts runs a tool: inside the caller's own DB context transaction.
  return runOutsideDbContext(() => withDbAccessContext(
    { scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [], userId: env.user.id },
    () => tool(name)(input, auth),
  )) as Promise<string>;
}

describe('the AI policy tools cancel the queued automatic uninstalls of the titles they disarm', () => {
  it.each([
    ['manage_software_policy', { action: 'update', software: [{ name: TITLE }] }],
    ['manage_software_policy', { action: 'delete' }],
    ['manage_software_policies', { action: 'update', rules: { software: [{ name: TITLE }] } }],
  ] as const)('%s %j', async (name, input) => {
    const f = await seedOrg({ rules: [{ name: TITLE, autoRemove: true }] });

    const result = JSON.parse(await runTool(f.env, name, { ...input, policyId: f.policyId }));
    expect(result).toMatchObject({ success: true });

    expect(await statusOf(f.target)).toBe('cancelled');
    await expectSurvivors(f.survivors);
    const audits = await cancelAudits(f.policyId);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ actor: 'ai' });
    expect(audits[0]!.details).toMatchObject({ cancelled: 1, toolName: name });
  });

  it.each([
    ['manage_software_policy', { action: 'update', name: 'Renamed by AI' }],
    ['manage_software_policies', { action: 'update', name: 'Renamed by AI' }],
  ] as const)('%s: an edit that leaves the title armed cancels nothing', async (name, input) => {
    const f = await seedOrg({ rules: [{ name: TITLE, autoRemove: true }] });

    const result = JSON.parse(await runTool(f.env, name, { ...input, policyId: f.policyId }));
    expect(result).toMatchObject({ success: true });

    expect(await statusOf(f.target)).toBe('pending');
    expect(await cancelAudits(f.policyId)).toHaveLength(0);
  });
});

/**
 * An allowlist with denied titles that removes by itself. A title that a save
 * takes out of `denied` loses its queued automatic uninstalls, unless the list
 * still removes it because nothing allows it.
 */
describe('a save that takes a title out of denied', () => {
  const GAME = 'Example Game';

  async function seedAllowlist(allowUnknown: boolean, software: Rule[] = [{ name: 'Example Notes' }]) {
    const f = await seedOrg({ rules: [], perms: WRITE_ONLY });
    await getTestDb().update(softwarePolicies).set({
      mode: 'allowlist',
      remediationOptions: { autoUninstall: true },
      rules: { software, denied: [{ name: TITLE }, { name: GAME }], allowUnknown },
    }).where(eq(softwarePolicies.id, f.policyId));
    return { ...f, game: await queueUninstall(f.deviceId, f.policyId, GAME) };
  }
  type Save = (f: Awaited<ReturnType<typeof seedAllowlist>>, rules: Record<string, unknown>) => Promise<void>;
  const viaTool = (name: ToolName, wrap: (rules: Record<string, unknown>) => Record<string, unknown>): Save => async (f, rules) => {
    expect(JSON.parse(await runTool(f.env, name, { action: 'update', policyId: f.policyId, ...wrap(rules) }))).toMatchObject({ success: true });
  };
  const SAVES: Array<[string, Save]> = [
    ['PATCH /software-policies/:id', async (f, rules) => {
      const res = await request(f.env, 'PATCH', f.policyId, { rules });
      expect(res.status, await res.clone().text()).toBe(200);
    }],
    ['manage_software_policy', viaTool('manage_software_policy', (rules) => rules)],
    ['manage_software_policies', viaTool('manage_software_policies', (rules) => ({ rules }))],
  ];

  it.each(SAVES)('%s: cancels its queued uninstalls on an open list, and leaves the other denial and every other command', async (_name, save) => {
    const f = await seedAllowlist(true);

    await save(f, { denied: [{ name: GAME }] });

    expect(await statusOf(f.target)).toBe('cancelled');
    expect(await statusOf(f.game), 'a title that is still denied stays queued').toBe('pending');
    await expectSurvivors(f.survivors, f.claimed);
    const audits = await cancelAudits(f.policyId);
    expect(audits).toHaveLength(1);
    expect(audits[0]!.details).toMatchObject({ softwareNames: [TITLE], cancelled: 1, reason: 'policy_update' });
  });

  it.each(SAVES)('%s: keeps them on a strict list that still removes the title, and cancels them once something allows it', async (_name, save) => {
    const f = await seedAllowlist(false);
    await save(f, { denied: [{ name: GAME }] });
    expect(await statusOf(f.target)).toBe('pending');
    expect(await cancelAudits(f.policyId)).toHaveLength(0);

    await save(f, { software: [{ name: 'Example Notes' }, { name: GAME, permittedOnly: true }], denied: [], allowUnknown: false });
    expect(await statusOf(f.game)).toBe('cancelled');
    expect(await statusOf(f.target)).toBe('pending');
    await expectSurvivors(f.survivors, f.claimed);
  });
});
