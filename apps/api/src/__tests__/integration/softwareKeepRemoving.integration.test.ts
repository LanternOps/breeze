/**
 * Keep removing (#8959 W4a) on real Postgres, as `breeze_app` under forced RLS.
 *
 *  - POST /software-inventory/keep-removing and /stop-removing through the
 *    production auth middleware (bearer tokens): the Default Blocklist write,
 *    the flag, enforcement, the allowlist refusal, the cancel of queued
 *    automatic uninstalls, the audit rows.
 *  - Clear ends keep removing and cancels the same queued uninstalls.
 *  - Review Focus 1: a partner-wide blocklist with autoRemove removes the
 *    flagged title only on devices it governs, fanned out by the device's
 *    organization, and leaves a second organization's own armed list alone.
 *
 * Fixture writes use the privileged integration connection. The global setup
 * resets the database between tests.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../db', async (importOriginal) =>
  (await import('./softwareRemovalPushes.fixtures')).trackPushes(await importOriginal()));


const { uninstallTargets } = vi.hoisted(() => ({ uninstallTargets: [] as Array<{ policyId: string; deviceId: string }> }));
vi.mock('../../jobs/softwareRemediationWorker', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../jobs/softwareRemediationWorker')>()),
  scheduleSoftwareRemediation: vi.fn(async (policyId: string, deviceIds: string[]) => {
    uninstallTargets.push(...deviceIds.map((deviceId) => ({ policyId, deviceId })));
    return deviceIds.length;
  }),
}));
// The compliance check the writes queue is a BullMQ job; the worker is driven
// directly below instead.
vi.mock('../../jobs/softwareComplianceWorker', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../jobs/softwareComplianceWorker')>()),
  scheduleSoftwareComplianceCheck: vi.fn(async () => 'job-1'),
}));

import { db, runOutsideDbContext, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import {
  configPolicyAssignments,
  configPolicyFeatureLinks,
  configurationPolicies,
  deviceCommands,
  organizationUsers,
  softwareInventory,
  softwarePolicies,
  softwarePolicyAudit,
  softwareRemovalRuns,
} from '../../db/schema';
import { processCheckPolicy } from '../../jobs/softwareComplianceWorker';
import { processRemediateDevice } from '../../jobs/softwareRemediationWorker';
import { softwareInventoryRoutes } from '../../routes/softwareInventory';
import { softwarePoliciesRoutes } from '../../routes/softwarePolicies';
import { softwareInventoryRemovalRoutes } from '../../routes/softwareInventoryRemoval';
import { clearPermissionCache } from '../../services/permissions';
import { keepRemovingTitles, stopRemovingTitles } from '../../services/softwareKeepRemoving';
import { registerComplianceTools } from '../../services/aiToolsCompliance';
import { registerPolicyPrereqTools } from '../../services/aiToolsPolicyPrereqs';
import type { AuthContext } from '../../middleware/auth';
import { createDevice, createOrganization, createSite, setupTestEnvironment, type TestEnvironment } from './db-utils';
import { getTestDb } from './setup';
import { afterPushes } from './softwareRemovalPushes.fixtures';

const asSystem = <T>(fn: () => Promise<T>) => runOutsideDbContext(() => withSystemDbAccessContext(fn));

const PERMS = [
  { resource: 'devices', action: 'read' },
  { resource: 'devices', action: 'write' },
  { resource: 'devices', action: 'execute' },
];

type StoredRule = { name?: string; vendor?: string; autoRemove?: boolean; [key: string]: unknown };

function app(): Hono {
  const instance = new Hono();
  // Mounted as index.ts mounts them: the removal router first.
  instance.route('/software-inventory', softwareInventoryRemovalRoutes);
  instance.route('/software-inventory', softwareInventoryRoutes);
  return instance;
}

async function call(env: TestEnvironment, path: string, body: unknown, query = ''): Promise<Response> {
  return afterPushes(app().request(`/software-inventory${path}${query}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }));
}

async function seedOrgEnv() {
  const env = await setupTestEnvironment({ scope: 'organization', rolePermissions: PERMS, sessionWithSecondFactor: true });
  const orgId = env.organization.id;
  const deviceId = (await createDevice({ orgId, siteId: env.site.id })).id;
  const title = `Example Toolbar ${randomUUID().slice(0, 6)}`;
  await getTestDb().insert(softwareInventory).values({ deviceId, orgId, name: title, vendor: 'Example', version: '1.0', lastSeen: new Date() });
  return { env, orgId, deviceId, title };
}

async function defaultList(orgId: string, name: 'Default Blocklist' | 'Default Allowlist') {
  const [row] = await getTestDb().select().from(softwarePolicies)
    .where(and(eq(softwarePolicies.orgId, orgId), eq(softwarePolicies.name, name)));
  return row ?? null;
}

const rulesOf = (row: { rules: unknown } | null) => ((row?.rules as { software?: StoredRule[] } | null)?.software ?? []);

async function policyAuditActions(policyId: string): Promise<string[]> {
  await new Promise((resolve) => setTimeout(resolve, 200));
  const rows = await getTestDb().select({ action: softwarePolicyAudit.action }).from(softwarePolicyAudit)
    .where(eq(softwarePolicyAudit.policyId, policyId));
  return rows.map((row) => row.action);
}

async function insertUninstall(deviceId: string, payload: Record<string, unknown>, over: { status?: 'pending' | 'sent'; createdBy?: string | null } = {}) {
  const [row] = await getTestDb().insert(deviceCommands).values({
    deviceId,
    type: 'software_uninstall',
    status: over.status ?? 'pending',
    payload,
    createdBy: over.createdBy ?? null,
  }).returning({ id: deviceCommands.id });
  return row!.id;
}

async function commandStatus(id: string) {
  const [row] = await getTestDb().select({ status: deviceCommands.status }).from(deviceCommands).where(eq(deviceCommands.id, id));
  return row?.status;
}

beforeEach(() => {
  uninstallTargets.length = 0;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

describe('POST /software-inventory/keep-removing (real routes)', () => {
  it('creates the Default Blocklist when absent, adds the rule with autoRemove and the row vendor, sets enforceMode true', async () => {
    const f = await seedOrgEnv();
    expect(await defaultList(f.orgId, 'Default Blocklist')).toBeNull();

    const res = await call(f.env, '/keep-removing', { orgId: f.orgId, titles: [{ name: f.title, vendor: 'Example' }] });
    expect(res.status, await res.clone().text()).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      created: true,
      enforcementTurnedOn: true,
      autoUninstallAlreadyOn: false,
      titles: [{ name: f.title, vendor: 'Example', outcome: 'changed' }],
    });

    const list = await defaultList(f.orgId, 'Default Blocklist');
    expect(list).toMatchObject({ id: body.policyId, mode: 'blocklist', enforceMode: true, remediationOptions: null });
    expect(rulesOf(list)).toEqual([{ name: f.title, vendor: 'Example', autoRemove: true, since: expect.any(String) }]);
    expect(await policyAuditActions(list!.id)).toEqual(expect.arrayContaining(['inventory_deny', 'inventory_keep_removing_on']));
  });

  it('on an existing list: bumps approvalGeneration, leaves autoUninstall untouched and reports autoUninstallAlreadyOn', async () => {
    const f = await seedOrgEnv();
    await call(f.env, '/deny', { softwareName: f.title, vendor: 'Example' });
    const before = await defaultList(f.orgId, 'Default Blocklist');
    await getTestDb().update(softwarePolicies)
      .set({ enforceMode: true, remediationOptions: { autoUninstall: true, cooldownMinutes: 60 } })
      .where(eq(softwarePolicies.id, before!.id));

    const res = await call(f.env, '/keep-removing', { orgId: f.orgId, titles: [{ name: f.title, vendor: 'Example' }] });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await res.json()).toMatchObject({ created: false, autoUninstallAlreadyOn: true, enforcementTurnedOn: false, policyId: before!.id });

    const after = await defaultList(f.orgId, 'Default Blocklist');
    expect(after!.approvalGeneration).toBeGreaterThan(before!.approvalGeneration);
    expect(after!.remediationOptions).toEqual({ autoUninstall: true, cooldownMinutes: 60 });
    expect(after!.enforceMode).toBe(true);
    expect(rulesOf(after)).toEqual([{ name: f.title, vendor: 'Example', autoRemove: true, since: expect.any(String) }]);
  });

  it('takes several titles in one request', async () => {
    const f = await seedOrgEnv();
    const res = await call(f.env, '/keep-removing', {
      orgId: f.orgId,
      titles: [{ name: f.title, vendor: 'Example' }, { name: 'Second Tool', vendor: null }],
    });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(rulesOf(await defaultList(f.orgId, 'Default Blocklist'))).toEqual([
      { name: f.title, vendor: 'Example', autoRemove: true, since: expect.any(String) },
      { name: 'Second Tool', autoRemove: true, since: expect.any(String) },
    ]);
  });

  it('refuses a title on the Default Allowlist KEEP_REMOVING_APPROVED and writes nothing', async () => {
    const f = await seedOrgEnv();
    await getTestDb().insert(softwarePolicies).values({ orgId: f.orgId, name: 'Default Allowlist', mode: 'allowlist', rules: { software: [] } });
    expect((await call(f.env, '/approve', { softwareName: f.title, vendor: 'Example' })).status).toBeLessThan(300);

    const res = await call(f.env, '/keep-removing', { orgId: f.orgId, titles: [{ name: f.title, vendor: 'Example' }] });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('KEEP_REMOVING_APPROVED');
    expect(await defaultList(f.orgId, 'Default Blocklist')).toBeNull();
  });

  it('refuses a wildcard name and a protected title before any write', async () => {
    const f = await seedOrgEnv();
    const wildcard = await call(f.env, '/keep-removing', { orgId: f.orgId, titles: [{ name: 'Tool*' }] });
    expect(wildcard.status).toBe(400);
    expect((await wildcard.json()).code).toBe('KEEP_REMOVING_WILDCARD');
    const agent = await call(f.env, '/keep-removing', { orgId: f.orgId, titles: [{ name: 'Breeze Agent' }] });
    expect(agent.status).toBe(400);
    expect((await agent.json()).code).toBe('SOFTWARE_REMOVAL_PROTECTED_TITLE');
    expect(await defaultList(f.orgId, 'Default Blocklist')).toBeNull();
  });

  it('refuses when the list has automatic uninstall on and enforcement off (it would remove every title)', async () => {
    const f = await seedOrgEnv();
    await call(f.env, '/deny', { softwareName: 'Something Else' });
    const list = await defaultList(f.orgId, 'Default Blocklist');
    await getTestDb().update(softwarePolicies)
      .set({ enforceMode: false, remediationOptions: { autoUninstall: true } })
      .where(eq(softwarePolicies.id, list!.id));

    const res = await call(f.env, '/keep-removing', { orgId: f.orgId, titles: [{ name: f.title, vendor: 'Example' }] });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('KEEP_REMOVING_WOULD_ARM_LIST');
    const after = await defaultList(f.orgId, 'Default Blocklist');
    expect(after!.enforceMode).toBe(false);
    expect(rulesOf(after).map((rule) => rule.name)).toEqual(['Something Else']);
  });

  it('refuses while enforcement is off and other titles are flagged: they would start being removed too', async () => {
    const f = await seedOrgEnv();
    expect((await call(f.env, '/keep-removing', { orgId: f.orgId, titles: [{ name: 'Paused App', vendor: 'Example' }] })).status).toBe(200);
    const list = await defaultList(f.orgId, 'Default Blocklist');
    // Enforce switched off in the policy editor: the flag stays, nothing is removed.
    await getTestDb().update(softwarePolicies).set({ enforceMode: false }).where(eq(softwarePolicies.id, list!.id));

    for (const path of ['/keep-removing', '/remove']) {
      const res = await call(f.env, path, path === '/remove'
        ? { orgId: f.orgId, name: f.title, vendor: 'Example', deviceIds: [f.deviceId], keepRemoving: true }
        : { orgId: f.orgId, titles: [{ name: f.title, vendor: 'Example' }] });
      expect(res.status, path).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'KEEP_REMOVING_WOULD_ARM_LIST', titles: [{ name: 'Paused App', vendor: 'Example' }] });
    }
    const after = await defaultList(f.orgId, 'Default Blocklist');
    expect(after!.enforceMode).toBe(false);
    expect(rulesOf(after).map((rule) => rule.name)).toEqual(['Paused App']);
    expect(await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.deviceId, f.deviceId))).toEqual([]);

    // The paused title itself is what the person asks for: nothing else starts.
    const own = await call(f.env, '/keep-removing', { orgId: f.orgId, titles: [{ name: 'Paused App', vendor: 'Example' }] });
    expect(own.status, await own.clone().text()).toBe(200);
    expect((await defaultList(f.orgId, 'Default Blocklist'))!.enforceMode).toBe(true);
    // With enforcement on, another title only adds itself.
    expect((await call(f.env, '/keep-removing', { orgId: f.orgId, titles: [{ name: f.title, vendor: 'Example' }] })).status).toBe(200);
  });

  it('for the assistant, refuses a default configuration policy that carries other settings, and writes nothing', async () => {
    const f = await seedOrgEnv();
    const [config] = await getTestDb().insert(configurationPolicies)
      .values({ orgId: f.orgId, name: 'Default Blocklist Config', status: 'active' }).returning();
    await getTestDb().insert(configPolicyFeatureLinks).values({ configPolicyId: config!.id, featureType: 'maintenance' });
    const keep = (actor: 'user' | 'ai') => asSystem(() => keepRemovingTitles({
      auth: { scope: 'organization', orgId: f.orgId, user: f.env.user, token: { mfa: true } } as unknown as AuthContext,
      orgId: f.orgId, titles: [{ name: f.title, vendor: 'Example' }], actorUserId: f.env.user.id, actor, audit: () => undefined,
    }));
    expect(await keep('ai')).toMatchObject({ ok: false, status: 409 });
    expect(await defaultList(f.orgId, 'Default Blocklist')).toBeNull();
    expect(await getTestDb().select().from(configPolicyAssignments).where(eq(configPolicyAssignments.configPolicyId, config!.id))).toEqual([]);
    // A person may: the policy is theirs to put into effect.
    expect(await keep('user')).toMatchObject({ ok: true });
    const actors = async () => {
      await new Promise((resolve) => setTimeout(resolve, 200));
      return [...new Set((await getTestDb().select({ actor: softwarePolicyAudit.actor }).from(softwarePolicyAudit)).map((row) => row.actor))].sort();
    };
    expect(await actors()).toEqual(['user']);
    // Assigned now: nothing else comes into effect, and what the assistant does is recorded as its own.
    await getTestDb().delete(configPolicyFeatureLinks).where(eq(configPolicyFeatureLinks.featureType, 'maintenance'));
    expect(await keep('ai')).toMatchObject({ ok: true });
    const stopped = await asSystem(() => stopRemovingTitles({
      auth: { scope: 'organization', orgId: f.orgId, user: f.env.user, token: { mfa: true } } as unknown as AuthContext,
      orgId: f.orgId, titles: [{ name: f.title, vendor: 'Example' }], actorUserId: f.env.user.id, actor: 'ai', audit: () => undefined,
    }));
    expect(stopped).toMatchObject({ ok: true });
    expect(await actors()).toEqual(['ai', 'user']);
  });

  it('a role without devices.execute is refused (real RBAC)', async () => {
    const env = await setupTestEnvironment({
      scope: 'organization',
      rolePermissions: PERMS.filter((perm) => perm.action !== 'execute'),
      sessionWithSecondFactor: true,
    });
    for (const path of ['/keep-removing', '/stop-removing']) {
      const res = await call(env, path, { orgId: env.organization.id, titles: [{ name: 'Example Toolbar' }] });
      expect(res.status, path).toBe(403);
    }
    expect(await defaultList(env.organization.id, 'Default Blocklist')).toBeNull();
  });

  it('refuses a site-restricted user', async () => {
    const f = await seedOrgEnv();
    await getTestDb().update(organizationUsers).set({ siteIds: [f.env.site.id] })
      .where(and(eq(organizationUsers.userId, f.env.user.id), eq(organizationUsers.orgId, f.orgId)));
    await clearPermissionCache(f.env.user.id);

    const res = await call(f.env, '/keep-removing', { orgId: f.orgId, titles: [{ name: f.title, vendor: 'Example' }] });
    expect(res.status).toBe(403);
    expect(await defaultList(f.orgId, 'Default Blocklist')).toBeNull();
  });
});

describe('stop removing and Clear cancel queued automatic uninstalls (real routes)', () => {
  async function keptFixture() {
    const f = await seedOrgEnv();
    const kept = await call(f.env, '/keep-removing', { orgId: f.orgId, titles: [{ name: f.title, vendor: 'Example' }] });
    expect(kept.status, await kept.clone().text()).toBe(200);
    const policyId = (await kept.json()).policyId as string;
    const ids = {
      automatic: await insertUninstall(f.deviceId, { name: f.title, version: '1.0', policyId, source: 'software_policy' }),
      delivered: await insertUninstall(f.deviceId, { name: f.title, version: '0.9', policyId, source: 'software_policy' }, { status: 'sent' }),
      person: await insertUninstall(f.deviceId, { name: f.title, version: '1.0', source: 'device_software_tab' }, { createdBy: f.env.user.id }),
      otherTitle: await insertUninstall(f.deviceId, { name: 'Other Tool', version: '1.0', policyId, source: 'software_policy' }),
    };
    return { ...f, policyId, ids };
  }

  it('stop-removing clears the flag, keeps the Deny, and cancels that title\'s undelivered policy uninstalls in the organization', async () => {
    const f = await keptFixture();
    const res = await call(f.env, '/stop-removing', { orgId: f.orgId, titles: [{ name: f.title, vendor: 'Example' }] });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await res.json()).toMatchObject({ policyId: f.policyId, cancelled: 1, titles: [{ outcome: 'changed' }] });

    expect(rulesOf(await defaultList(f.orgId, 'Default Blocklist'))).toEqual([{ name: f.title, vendor: 'Example', since: expect.any(String) }]);
    expect(await commandStatus(f.ids.automatic)).toBe('cancelled');
    expect(await commandStatus(f.ids.delivered)).toBe('sent');
    expect(await commandStatus(f.ids.person)).toBe('pending');
    expect(await commandStatus(f.ids.otherTitle)).toBe('pending');
    expect(await policyAuditActions(f.policyId)).toContain('inventory_keep_removing_off');
  });

  it('Clear ends keep removing (the rule goes) and cancels the same queued uninstalls', async () => {
    const f = await keptFixture();
    const res = await call(f.env, '/clear', { softwareName: f.title, vendor: 'Example' });
    expect(res.status, await res.clone().text()).toBe(200);

    expect(rulesOf(await defaultList(f.orgId, 'Default Blocklist'))).toEqual([]);
    expect(await commandStatus(f.ids.automatic)).toBe('cancelled');
    expect(await commandStatus(f.ids.delivered)).toBe('sent');
    expect(await commandStatus(f.ids.person)).toBe('pending');
    expect(await commandStatus(f.ids.otherTitle)).toBe('pending');
  });

  it('the cancel matches the name case-insensitively and stays inside the organization', async () => {
    const f = await keptFixture();
    const upper = await insertUninstall(f.deviceId, { name: f.title.toUpperCase(), version: '2.0', policyId: f.policyId, source: 'software_policy' });
    // A device of another organization carrying the same policy id and name.
    const otherOrg = (await createOrganization({ partnerId: f.env.partner.id }))!.id;
    const otherSite = (await createSite({ orgId: otherOrg }))!.id;
    const otherDevice = (await createDevice({ orgId: otherOrg, siteId: otherSite })).id;
    const foreign = await insertUninstall(otherDevice, { name: f.title, version: '1.0', policyId: f.policyId, source: 'software_policy' });

    const res = await call(f.env, '/stop-removing', { orgId: f.orgId, titles: [{ name: f.title, vendor: 'Example' }] });
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await commandStatus(upper)).toBe('cancelled');
    expect(await commandStatus(foreign)).toBe('pending');
  });

  it('stop-removing with no Default Blocklist changes nothing', async () => {
    const f = await seedOrgEnv();
    const res = await call(f.env, '/stop-removing', { orgId: f.orgId, titles: [{ name: f.title }] });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ policyId: null, cancelled: 0 });
  });
});

// ---------------------------------------------------------------------------
// Review Focus 1: the workers, partner-wide.
// ---------------------------------------------------------------------------

async function linkedPolicy(opts: {
  orgId: string | null;
  partnerId: string | null;
  name: string;
  rules: StoredRule[];
  level: 'organization' | 'partner';
  targetId: string;
}): Promise<string> {
  const testDb = getTestDb();
  const [policy] = await testDb.insert(softwarePolicies).values({
    orgId: opts.orgId,
    partnerId: opts.partnerId,
    name: opts.name,
    mode: 'blocklist',
    rules: { software: opts.rules as Array<{ name: string }> },
    enforceMode: true,
    remediationOptions: { cooldownMinutes: 120 },
  }).returning({ id: softwarePolicies.id });
  const [configPolicy] = await testDb.insert(configurationPolicies)
    .values({ orgId: opts.orgId, partnerId: opts.partnerId, name: `${opts.name} config`, status: 'active' })
    .returning({ id: configurationPolicies.id });
  await testDb.insert(configPolicyFeatureLinks).values({ configPolicyId: configPolicy!.id, featureType: 'software_policy', featurePolicyId: policy!.id });
  await testDb.insert(configPolicyAssignments).values({ configPolicyId: configPolicy!.id, level: opts.level, targetId: opts.targetId });
  return policy!.id;
}

async function checkPolicy(policyId: string) {
  const [row] = await getTestDb().select({ generation: softwarePolicies.approvalGeneration })
    .from(softwarePolicies).where(eq(softwarePolicies.id, policyId));
  return asSystem(() => processCheckPolicy({ type: 'check-policy', policyId, generation: row!.generation }));
}

describe('a partner-wide blocklist with autoRemove (Review Focus 1)', () => {
  it('fans out by the device\'s organization and leaves a second organization\'s armed list alone', async () => {
    const env = await setupTestEnvironment({ scope: 'partner', rolePermissions: PERMS });
    const partnerId = env.partner.id;
    const orgA = env.organization.id; // no Default Blocklist of its own
    const orgB = (await createOrganization({ partnerId }))!.id;
    const siteB = (await createSite({ orgId: orgB }))!.id;
    const deviceA = (await createDevice({ orgId: orgA, siteId: env.site.id })).id;
    const deviceB = (await createDevice({ orgId: orgB, siteId: siteB })).id;
    const flagged = 'Flagged Toolbar';
    const denied = 'Denied Only Tool';
    for (const [deviceId, orgId] of [[deviceA, orgA], [deviceB, orgB]] as const) {
      await getTestDb().insert(softwareInventory).values([
        { deviceId, orgId, name: flagged, vendor: 'Example', version: '1.0', lastSeen: new Date() },
        { deviceId, orgId, name: denied, vendor: 'Example', version: '1.0', lastSeen: new Date() },
      ]);
    }

    const partnerPolicy = await linkedPolicy({
      orgId: null, partnerId, name: `MSP Blocklist ${randomUUID().slice(0, 6)}`, level: 'partner', targetId: partnerId,
      rules: [{ name: flagged, autoRemove: true }, { name: denied }],
    });
    // Org B's own list is closer, so it governs org B's device; it arms only `denied`.
    const orgBPolicy = await linkedPolicy({
      orgId: orgB, partnerId: null, name: 'Default Blocklist', level: 'organization', targetId: orgB,
      rules: [{ name: flagged }, { name: denied, autoRemove: true }],
    });
    const orgBRulesBefore = (await getTestDb().select({ rules: softwarePolicies.rules }).from(softwarePolicies).where(eq(softwarePolicies.id, orgBPolicy)))[0]!.rules;

    // The partner-wide pass reaches only org A's device.
    const partnerPass = await checkPolicy(partnerPolicy);
    expect(partnerPass.devicesEvaluated).toBe(1);
    expect(uninstallTargets).toEqual([{ policyId: partnerPolicy, deviceId: deviceA }]);

    // Its automatic job removes only the flagged title.
    const job = await asSystem(() => processRemediateDevice({ type: 'remediate-device', policyId: partnerPolicy, deviceId: deviceA, trigger: 'auto' }));
    expect(job.commandsQueued).toBe(1);
    const commandsA = await getTestDb().select({ payload: deviceCommands.payload }).from(deviceCommands)
      .where(and(eq(deviceCommands.deviceId, deviceA), eq(deviceCommands.type, 'software_uninstall')));
    expect(commandsA.map((c) => (c.payload as { name: string }).name)).toEqual([flagged]);
    expect(commandsA[0]!.payload).toMatchObject({ policyId: partnerPolicy, source: 'software_policy' });
    expect(await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.deviceId, deviceB))).toHaveLength(0);

    // Org B's list is untouched and removes its own armed title on its own device.
    const orgBRulesAfter = (await getTestDb().select({ rules: softwarePolicies.rules }).from(softwarePolicies).where(eq(softwarePolicies.id, orgBPolicy)))[0]!.rules;
    expect(orgBRulesAfter).toEqual(orgBRulesBefore);
    uninstallTargets.length = 0;
    await checkPolicy(orgBPolicy);
    expect(uninstallTargets).toEqual([{ policyId: orgBPolicy, deviceId: deviceB }]);
    const jobB = await asSystem(() => processRemediateDevice({ type: 'remediate-device', policyId: orgBPolicy, deviceId: deviceB, trigger: 'auto' }));
    expect(jobB.commandsQueued).toBe(1);
    const commandsB = await getTestDb().select({ payload: deviceCommands.payload }).from(deviceCommands)
      .where(and(eq(deviceCommands.deviceId, deviceB), eq(deviceCommands.type, 'software_uninstall')));
    expect(commandsB.map((c) => (c.payload as { name: string }).name)).toEqual([denied]);
  });

  it('the list keep-removing creates is removed by the workers: the flagged title only, a vendorless rule too', async () => {
    const f = await seedOrgEnv();
    await getTestDb().insert(softwareInventory).values([
      { deviceId: f.deviceId, orgId: f.orgId, name: 'Second Tool', vendor: 'Anyone', version: '2.0', lastSeen: new Date() },
      { deviceId: f.deviceId, orgId: f.orgId, name: 'Denied Only', vendor: 'Example', version: '1.0', lastSeen: new Date() },
    ]);
    expect((await call(f.env, '/deny', { softwareName: 'Denied Only', vendor: 'Example' })).status).toBeLessThan(300);
    const titles = [{ name: f.title, vendor: 'Example' }, { name: 'Second Tool', vendor: null }];
    // An entry without a vendor covers the one the device reports, so a person confirms it.
    const asked = await call(f.env, '/keep-removing', { orgId: f.orgId, titles });
    const question = await asked.json();
    expect([asked.status, question.code]).toEqual([409, 'SOFTWARE_DENY_OTHER_VENDORS']);
    const kept = await call(f.env, '/keep-removing', { orgId: f.orgId, titles, confirm: { otherVendors: question.confirmCode } });
    expect(kept.status, await kept.clone().text()).toBe(200);
    const policyId = (await kept.json()).policyId as string;

    await checkPolicy(policyId);
    expect(uninstallTargets).toEqual([{ policyId, deviceId: f.deviceId }]);
    const job = await asSystem(() => processRemediateDevice({ type: 'remediate-device', policyId, deviceId: f.deviceId, trigger: 'auto' }));
    expect(job.commandsQueued).toBe(2);
    const commands = await getTestDb().select({ payload: deviceCommands.payload }).from(deviceCommands)
      .where(and(eq(deviceCommands.deviceId, f.deviceId), eq(deviceCommands.type, 'software_uninstall')));
    expect(commands.map((c) => (c.payload as { name: string }).name).sort()).toEqual(['Second Tool', f.title].sort());
  });

  it('a wildcard rule matching the Breeze agent never queues it, and the row does not give up', async () => {
    const env = await setupTestEnvironment({ scope: 'organization', rolePermissions: PERMS });
    const orgId = env.organization.id;
    const deviceId = (await createDevice({ orgId, siteId: env.site.id })).id;
    await getTestDb().insert(softwareInventory).values({ deviceId, orgId, name: 'Breeze Agent', vendor: 'Breeze', version: '2.0.0', lastSeen: new Date() });
    const policyId = await linkedPolicy({ orgId, partnerId: null, name: 'Wildcard list', level: 'organization', targetId: orgId, rules: [{ name: 'Breeze*', autoRemove: true }] });
    await getTestDb().update(softwarePolicies).set({ remediationOptions: { autoUninstall: true } }).where(eq(softwarePolicies.id, policyId));

    for (let pass = 0; pass < 6; pass += 1) {
      await checkPolicy(policyId);
    }
    expect(uninstallTargets).toEqual([]);
    const [row] = await getTestDb().execute<{ remediation_status: string; uninstall_remediation_attempts: number }>(sql`
      SELECT remediation_status, uninstall_remediation_attempts FROM software_compliance_status
       WHERE policy_id = ${policyId}::uuid AND device_id = ${deviceId}::uuid`);
    expect(row).toMatchObject({ uninstall_remediation_attempts: 0 });
    // It was detected (so the empty queue is the arming, not a missed match).
    const [detected] = await getTestDb().execute<{ status: string; violations: Array<{ type: string; software?: { name: string } }> }>(sql`
      SELECT status, violations FROM software_compliance_status
       WHERE policy_id = ${policyId}::uuid AND device_id = ${deviceId}::uuid`);
    expect(detected!.status).toBe('violation');
    expect(detected!.violations.some((v) => v.type === 'unauthorized' && v.software?.name === 'Breeze Agent')).toBe(true);
    expect(row!.remediation_status).not.toBe('gave_up');
  });
});

describe('POST /software-inventory/remove with keepRemoving (real routes)', () => {
  it('sets the flag first and stamps the Default Blocklist policyId on each command', async () => {
    const f = await seedOrgEnv();
    const res = await call(f.env, '/remove', {
      orgId: f.orgId, name: f.title, vendor: 'Example', deviceIds: [f.deviceId], keepRemoving: true,
    });
    expect(res.status, await res.clone().text()).toBe(200);

    const list = await defaultList(f.orgId, 'Default Blocklist');
    expect(rulesOf(list)).toEqual([{ name: f.title, vendor: 'Example', autoRemove: true, since: expect.any(String) }]);
    const commands = await getTestDb().select({ payload: deviceCommands.payload, createdBy: deviceCommands.createdBy })
      .from(deviceCommands)
      .where(and(eq(deviceCommands.deviceId, f.deviceId), eq(deviceCommands.type, 'software_uninstall')));
    expect(commands).toHaveLength(1);
    expect(commands[0]!.payload).toMatchObject({ name: f.title, source: 'software_inventory', policyId: list!.id });
    expect(commands[0]!.createdBy).toBe(f.env.user.id);

    // The run records keep removing and the list it armed (#14781).
    const runs = await getTestDb().select({ id: softwareRemovalRuns.id, keepRemoving: softwareRemovalRuns.keepRemoving, policyId: softwareRemovalRuns.policyId })
      .from(softwareRemovalRuns).where(eq(softwareRemovalRuns.orgId, f.orgId));
    expect(runs).toEqual([{ id: (commands[0]!.payload as { removalRunId: string }).removalRunId, keepRemoving: true, policyId: list!.id }]);
  });

  it('a refused keep-removing step writes no run and queues nothing', async () => {
    const f = await seedOrgEnv();
    await getTestDb().insert(softwarePolicies).values({ orgId: f.orgId, name: 'Default Allowlist', mode: 'allowlist', rules: { software: [] } });
    expect((await call(f.env, '/approve', { softwareName: f.title, vendor: 'Example' })).status).toBeLessThan(300);

    const res = await call(f.env, '/remove', {
      orgId: f.orgId, name: f.title, vendor: 'Example', deviceIds: [f.deviceId], keepRemoving: true,
    });
    expect(res.status).toBe(409);
    expect((await res.json()).code).toBe('KEEP_REMOVING_APPROVED');
    expect(await getTestDb().select().from(softwareRemovalRuns).where(eq(softwareRemovalRuns.orgId, f.orgId))).toEqual([]);
    expect(await getTestDb().select().from(deviceCommands).where(eq(deviceCommands.deviceId, f.deviceId))).toEqual([]);
  });

  it('a person\'s removal of a title resets uninstall_remediation_attempts and gave_up on that device\'s rows that name it', async () => {
    const f = await seedOrgEnv();
    const policyId = await linkedPolicy({ orgId: f.orgId, partnerId: null, name: 'Other list', level: 'organization', targetId: f.orgId, rules: [{ name: f.title }] });
    const otherPolicy = await linkedPolicy({ orgId: f.orgId, partnerId: null, name: 'Unrelated list', level: 'organization', targetId: f.orgId, rules: [{ name: 'Unrelated' }] });
    const violation = (name: string) => [{ type: 'unauthorized', software: { name, version: '1.0' }, severity: 'critical', detectedAt: new Date().toISOString() }];
    await getTestDb().execute(sql`
      INSERT INTO software_compliance_status (device_id, policy_id, status, last_checked, violations, remediation_status, uninstall_remediation_attempts)
      VALUES (${f.deviceId}::uuid, ${policyId}::uuid, 'violation', now(), ${JSON.stringify(violation(f.title.toUpperCase()))}::jsonb, 'gave_up', 5),
             (${f.deviceId}::uuid, ${otherPolicy}::uuid, 'violation', now(), ${JSON.stringify(violation('Unrelated'))}::jsonb, 'gave_up', 5)`);

    const res = await call(f.env, '/remove', { orgId: f.orgId, name: f.title, vendor: 'Example', deviceIds: [f.deviceId] });
    expect(res.status, await res.clone().text()).toBe(200);

    const rows = await getTestDb().execute<{ policy_id: string; remediation_status: string; uninstall_remediation_attempts: number }>(sql`
      SELECT policy_id, remediation_status, uninstall_remediation_attempts FROM software_compliance_status
       WHERE device_id = ${f.deviceId}::uuid`);
    const byPolicy = new Map(rows.map((row) => [row.policy_id, row]));
    expect(byPolicy.get(policyId)).toMatchObject({ remediation_status: 'none', uninstall_remediation_attempts: 0 });
    expect(byPolicy.get(otherPolicy)).toMatchObject({ remediation_status: 'gave_up', uninstall_remediation_attempts: 5 });
  });
});

// ---------------------------------------------------------------------------
// Arming is judged on the row the write locks, never on an earlier read.
//
// Two concurrent PATCHes from a caller WITHOUT devices.execute: one stages
// autoRemove with enforcement off, one turns enforcement on. Each alone arms
// nothing; together they would. A trigger holds the first PATCH at its UPDATE
// (its row lock taken at the read) on an advisory lock the test owns, the
// second PATCH starts, and only then is the first released. The second must
// be judged on the first's committed result and refused.
// ---------------------------------------------------------------------------

const HOLD_KEY = 81_595_404;

async function installUpdateHold(policyId: string): Promise<void> {
  if (!/^[0-9a-f-]{36}$/.test(policyId)) throw new Error('bad id');
  await getTestDb().execute(sql.raw(`
    CREATE OR REPLACE FUNCTION test_hold_software_policy_update() RETURNS trigger AS $fn$
    BEGIN PERFORM pg_advisory_lock(${HOLD_KEY}); PERFORM pg_advisory_unlock(${HOLD_KEY}); RETURN NEW; END
    $fn$ LANGUAGE plpgsql;
    DROP TRIGGER IF EXISTS test_hold_software_policy_update ON software_policies;
    CREATE TRIGGER test_hold_software_policy_update BEFORE UPDATE ON software_policies
      FOR EACH ROW WHEN (OLD.id = '${policyId}'::uuid) EXECUTE FUNCTION test_hold_software_policy_update();`));
}

async function removeUpdateHold(): Promise<void> {
  await getTestDb().execute(sql.raw(`
    DROP TRIGGER IF EXISTS test_hold_software_policy_update ON software_policies;
    DROP FUNCTION IF EXISTS test_hold_software_policy_update();`));
}

/** Holds HOLD_KEY in a privileged transaction until `release()` is called. */
async function holdAdvisoryKey(): Promise<{ release: () => Promise<void> }> {
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let locked!: () => void;
  const isLocked = new Promise<void>((resolve) => { locked = resolve; });
  const holder = getTestDb().transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(${HOLD_KEY})`);
    locked();
    await released;
  });
  await isLocked;
  return { release: async () => { release(); await holder; } };
}

/** Polls a condition on pg_locks; never a fixed sleep. */
async function waitUntil(query: () => Promise<boolean>, label: string): Promise<void> {
  for (let i = 0; i < 400; i += 1) {
    if (await query()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for ${label}`);
}

const someoneWaitsOnTheHold = async () => {
  const rows = await getTestDb().execute<{ n: number }>(sql`
    SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND objid = ${HOLD_KEY}`);
  return (rows[0]?.n ?? 0) > 0;
};
const someoneWaitsOnARowLock = async () => {
  const rows = await getTestDb().execute<{ n: number }>(sql`
    SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted AND locktype IN ('transactionid', 'tuple')`);
  return (rows[0]?.n ?? 0) > 0;
};

async function patchPolicy(env: TestEnvironment, policyId: string, body: unknown): Promise<Response> {
  const instance = new Hono();
  instance.route('/software-policies', softwarePoliciesRoutes);
  return instance.request(`/software-policies/${policyId}`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${env.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('two concurrent PATCHes cannot together arm removal without devices.execute', () => {
  const flagged = { software: [{ name: 'Example Toolbar', autoRemove: true }] };
  const plain = { software: [{ name: 'Example Toolbar' }] };

  it.each([
    ['flag first, then enforcement', { rules: plain, enforceMode: false }, { rules: flagged }, { enforceMode: true }],
    ['enforcement first, then flag', { rules: plain, enforceMode: false }, { enforceMode: true }, { rules: flagged }],
  ])('%s', async (_label, initial, first, second) => {
    const env = await setupTestEnvironment({
      scope: 'organization',
      rolePermissions: PERMS.filter((perm) => perm.action !== 'execute'),
      sessionWithSecondFactor: true,
    });
    const [policy] = await getTestDb().insert(softwarePolicies).values({
      orgId: env.organization.id,
      name: `Race list ${randomUUID().slice(0, 6)}`,
      mode: 'blocklist',
      rules: initial.rules as { software: Array<{ name: string }> },
      enforceMode: initial.enforceMode,
    }).returning({ id: softwarePolicies.id });
    const policyId = policy!.id;

    await installUpdateHold(policyId);
    const hold = await holdAdvisoryKey();
    try {
      // A: alone it arms nothing, so it passes the gate, then stalls at its UPDATE.
      const firstRes = patchPolicy(env, policyId, first);
      await waitUntil(someoneWaitsOnTheHold, 'the first PATCH to reach its UPDATE');
      // B starts while A holds the row: it must wait for A, not read around it.
      const secondRes = patchPolicy(env, policyId, second);
      const secondDone = secondRes.then(() => 'done' as const);
      const outcome = await Promise.race([
        secondDone,
        waitUntil(someoneWaitsOnARowLock, 'the second PATCH to wait on the row').then(() => 'waiting' as const),
      ]);
      await hold.release();

      expect((await firstRes).status).toBe(200);
      const secondStatus = (await secondRes).status;
      const [row] = await getTestDb().select().from(softwarePolicies).where(eq(softwarePolicies.id, policyId));
      const armed = row!.enforceMode === true && rulesOf(row!).some((rule) => rule.autoRemove === true);
      expect(outcome, 'the second PATCH must wait for the first one\'s row lock').toBe('waiting');
      expect(secondStatus).toBe(403);
      expect(armed, 'no armed autoRemove rule may be left by callers without devices.execute').toBe(false);
    } finally {
      await hold.release().catch(() => undefined);
      await removeUpdateHold();
    }
  });
});

type ToolRegistry = Parameters<typeof registerComplianceTools>[0];
type RegisteredTool = ToolRegistry extends Map<string, infer T> ? T : never;

describe('two concurrent AI policy writes cannot together arm removal without devices.execute', () => {
  function tool(name: 'manage_software_policy' | 'manage_software_policies'): RegisteredTool['handler'] {
    const registry: ToolRegistry = new Map();
    registerComplianceTools(registry);
    registerPolicyPrereqTools(registry);
    return registry.get(name)!.handler;
  }

  function runTool(env: TestEnvironment, name: 'manage_software_policy' | 'manage_software_policies', input: Record<string, unknown>) {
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
      () => tool(name)({ action: 'update', ...input }, auth),
    ));
  }

  it.each([
    ['manage_software_policy', { software: [{ name: 'Example Toolbar', autoRemove: true }] }, { enforceMode: true }],
    ['manage_software_policy', { enforceMode: true }, { software: [{ name: 'Example Toolbar', autoRemove: true }] }],
    ['manage_software_policies', { rules: { software: [{ name: 'Example Toolbar', autoRemove: true }] } }, { enforceMode: true }],
    ['manage_software_policies', { enforceMode: true }, { rules: { software: [{ name: 'Example Toolbar', autoRemove: true }] } }],
  ] as const)('%s: %j then %j', async (name, first, second) => {
    const env = await setupTestEnvironment({
      scope: 'organization',
      rolePermissions: PERMS.filter((perm) => perm.action !== 'execute'),
    });
    const [policy] = await getTestDb().insert(softwarePolicies).values({
      orgId: env.organization.id,
      name: `AI race list ${randomUUID().slice(0, 6)}`,
      mode: 'blocklist',
      rules: { software: [{ name: 'Example Toolbar' }] },
      enforceMode: false,
    }).returning({ id: softwarePolicies.id });
    const policyId = policy!.id;

    await installUpdateHold(policyId);
    const hold = await holdAdvisoryKey();
    try {
      const firstRun = runTool(env, name, { policyId, ...first });
      await waitUntil(someoneWaitsOnTheHold, 'the first write to reach its UPDATE');
      const secondRun = runTool(env, name, { policyId, ...second });
      const outcome = await Promise.race([
        secondRun.then(() => 'done' as const),
        waitUntil(someoneWaitsOnARowLock, 'the second write to wait on the row').then(() => 'waiting' as const),
      ]);
      await hold.release();

      expect(JSON.parse(await firstRun)).toMatchObject({ success: true });
      const secondResult = JSON.parse(await secondRun);
      const [row] = await getTestDb().select().from(softwarePolicies).where(eq(softwarePolicies.id, policyId));
      const armed = row!.enforceMode === true && rulesOf(row!).some((rule) => rule.autoRemove === true);
      expect(outcome, 'the second write must wait for the first one\'s row lock').toBe('waiting');
      expect(secondResult.code).toBe('ARM_REMOVE_EXECUTE_DENIED');
      expect(armed).toBe(false);
    } finally {
      await hold.release().catch(() => undefined);
      await removeUpdateHold();
    }
  });
});

describe('keep removing judges the whole-list refusal on the row it locks', () => {
  it('a concurrent edit that turns automatic uninstall on is seen, and keep removing is refused', async () => {
    const f = await seedOrgEnv();
    expect((await call(f.env, '/deny', { softwareName: 'Something Else' })).status).toBeLessThan(300);
    const list = await defaultList(f.orgId, 'Default Blocklist');
    expect(list!.enforceMode).toBe(false);

    await installUpdateHold(list!.id);
    const hold = await holdAdvisoryKey();
    try {
      // A: automatic uninstall on, enforcement still off (arms nothing on its own).
      const edit = patchPolicy(f.env, list!.id, { remediationOptions: { autoUninstall: true } });
      await waitUntil(someoneWaitsOnTheHold, 'the edit to reach its UPDATE');
      const kept = call(f.env, '/keep-removing', { orgId: f.orgId, titles: [{ name: f.title, vendor: 'Example' }] });
      const outcome = await Promise.race([
        kept.then(() => 'done' as const),
        waitUntil(someoneWaitsOnARowLock, 'keep removing to wait on the row').then(() => 'waiting' as const),
      ]);
      await hold.release();

      expect((await edit).status).toBe(200);
      const res = await kept;
      expect(outcome).toBe('waiting');
      expect(res.status, await res.clone().text()).toBe(409);
      expect((await res.json()).code).toBe('KEEP_REMOVING_WOULD_ARM_LIST');
      const after = await defaultList(f.orgId, 'Default Blocklist');
      expect(after!.enforceMode).toBe(false);
      expect(rulesOf(after).map((rule) => rule.name)).toEqual(['Something Else']);
    } finally {
      await hold.release().catch(() => undefined);
      await removeUpdateHold();
    }
  });
});
