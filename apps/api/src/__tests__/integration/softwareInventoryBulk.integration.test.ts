/**
 * #7947 W1 on real Postgres: the organization's two default software lists
 * written by many titles at once.
 *
 *  - default list writes: Approve and Deny serialize per organization on a
 *    transaction-scoped advisory lock (services/softwareInventoryDefaultLists.ts),
 *    so two first-time writes cannot both pass the placement check and tie,
 *    and two writes of one title end with it on exactly one list. Driven
 *    through the services, each call in its own top-level withDbAccessContext
 *    transaction as `breeze_app` under forced RLS, as the tie suite
 *    (softwarePolicyTie.integration.test.ts) does.
 *  - all matching resolution: POST /software-inventory/query/targets.
 *  - bulk route tenancy: POST /software-inventory/bulk.
 *
 * Route requests use the production auth middleware (bearer tokens) and the
 * unprivileged application role; fixture writes use the privileged
 * integration connection. The global setup resets the database between tests.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { and, eq, inArray } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

// Every running server knows `approved` and `denied`; softwareSideBySide has the other answers.
vi.mock('../../services/serverFeatures', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../services/serverFeatures')>()),
  serverFeatureReady: vi.fn(async () => ({ ok: true })),
}));

import { getTestDb } from './setup';
import {
  createDevice,
  createOrganization,
  createPartner,
  createSite,
  setupTestEnvironment,
  type TestEnvironment,
} from './db-utils';
import { withDbAccessContext, type DbAccessContext } from '../../db';
import {
  configPolicyAssignments,
  configPolicyFeatureLinks,
  configurationPolicies,
  deviceCommands,
  organizationUsers,
  softwareInventory,
  softwarePolicies,
  softwarePolicyAudit,
} from '../../db/schema';
import type { AuthContext } from '../../middleware/auth';
import { softwareInventoryRoutes } from '../../routes/softwareInventory';
import type { SoftwareTitleBulkResult } from '../../routes/softwareInventoryBulk';
import { clearPermissionCache } from '../../services/permissions';
import { SITE_CEILING_WRITE_DENIED_MESSAGE } from '../../services/siteCeilingAccess';
import { approveInventorySoftware, denyInventorySoftware } from '../../services/softwareInventoryPolicy';
import { getSoftwarePolicyCoverage, SOFTWARE_POLICY_WOULD_NOT_APPLY } from '../../services/softwarePolicyCoverage';
import type { SoftwareTitleTargets } from '../../services/softwareInventoryTargets';

const READ_WRITE = [{ resource: 'devices', action: 'read' }, { resource: 'devices', action: 'write' }];

type StoredRule = { name?: string; vendor?: string; permittedOnly?: boolean; [key: string]: unknown };

// ============================================
// Service-level helpers (default list writes)
// ============================================

function orgContext(orgId: string, partnerId: string): DbAccessContext {
  return {
    scope: 'organization',
    orgId,
    accessibleOrgIds: [orgId],
    accessiblePartnerIds: [],
    userId: null,
    currentPartnerId: partnerId,
  };
}

type WriteParams = Parameters<typeof approveInventorySoftware>[0];

function writeParams(orgId: string, softwareName: string, vendor?: string): WriteParams {
  return {
    auth: { scope: 'organization', orgId, orgCondition: (column: PgColumn) => eq(column, orgId) } as unknown as AuthContext,
    orgId,
    softwareName,
    vendor,
    actorUserId: null,
    audit: vi.fn(),
  };
}

/**
 * Resolves once `parties` callers have arrived. Each concurrent write awaits
 * it INSIDE its own withDbAccessContext, so both top-level transactions are
 * open before either one starts writing: without the advisory lock, both
 * placement checks would run before either list exists.
 */
function barrier(parties: number): () => Promise<void> {
  let arrived = 0;
  let release!: () => void;
  const all = new Promise<void>((resolve) => { release = resolve; });
  return async () => {
    arrived += 1;
    if (arrived === parties) release();
    await all;
  };
}

/** One org, one or two sites, one device per listed site (two on a single site). */
async function seedOrg(opts: { sites: 1 | 2 }) {
  const partnerId = (await createPartner()).id as string;
  const orgId = (await createOrganization({ partnerId })).id as string;
  const siteA = (await createSite({ orgId, name: `Bulk site A ${randomUUID().slice(0, 6)}` })).id as string;
  if (opts.sites === 1) {
    const deviceIds = [(await createDevice({ orgId, siteId: siteA })).id, (await createDevice({ orgId, siteId: siteA })).id];
    return { partnerId, orgId, siteA, siteB: null, deviceIds };
  }
  const siteB = (await createSite({ orgId, name: `Bulk site B ${randomUUID().slice(0, 6)}` })).id as string;
  const deviceIds = [(await createDevice({ orgId, siteId: siteA })).id, (await createDevice({ orgId, siteId: siteB })).id];
  return { partnerId, orgId, siteA, siteB, deviceIds };
}

/** A default list wired to its default config policy, assigned to one site. */
async function seedSiteDefaultList(opts: {
  orgId: string;
  siteId: string;
  mode: 'allowlist' | 'blocklist';
  rules: StoredRule[];
  organizationToo?: boolean;
}): Promise<string> {
  const testDb = getTestDb();
  const name = opts.mode === 'allowlist' ? 'Default Allowlist' : 'Default Blocklist';
  const [policy] = await testDb.insert(softwarePolicies)
    .values({ orgId: opts.orgId, name, mode: opts.mode, rules: { software: opts.rules } as never })
    .returning({ id: softwarePolicies.id });
  const [config] = await testDb.insert(configurationPolicies)
    .values({ orgId: opts.orgId, name: `${name} Config`, status: 'active' })
    .returning({ id: configurationPolicies.id });
  await testDb.insert(configPolicyFeatureLinks)
    .values({ configPolicyId: config!.id, featureType: 'software_policy', featurePolicyId: policy!.id });
  await testDb.insert(configPolicyAssignments)
    .values([
      { configPolicyId: config!.id, level: 'site' as const, targetId: opts.siteId, priority: 0 },
      ...(opts.organizationToo ? [{ configPolicyId: config!.id, level: 'organization' as const, targetId: opts.orgId, priority: 0 }] : []),
    ]);
  return policy!.id;
}

async function defaultLists(orgId: string) {
  const rows = await getTestDb()
    .select({ id: softwarePolicies.id, name: softwarePolicies.name, mode: softwarePolicies.mode, rules: softwarePolicies.rules })
    .from(softwarePolicies)
    .where(and(eq(softwarePolicies.orgId, orgId), inArray(softwarePolicies.name, ['Default Allowlist', 'Default Blocklist'])));
  return rows.map((row) => ({ ...row, software: ((row.rules as { software?: StoredRule[] } | null)?.software ?? []) }));
}

async function auditRows(orgId: string) {
  return getTestDb()
    .select({ action: softwarePolicyAudit.action, policyId: softwarePolicyAudit.policyId, details: softwarePolicyAudit.details })
    .from(softwarePolicyAudit)
    .where(eq(softwarePolicyAudit.orgId, orgId));
}

// ============================================
// Route-level helpers
// ============================================

function app(): Hono {
  const instance = new Hono();
  instance.route('/software-inventory', softwareInventoryRoutes);
  return instance;
}

function post(token: string, path: string, body: unknown) {
  return app().request(`/software-inventory${path}`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function targets(token: string, body: unknown): Promise<SoftwareTitleTargets> {
  const res = await post(token, '/query/targets', body);
  expect(res.status, await res.clone().text()).toBe(200);
  return await res.json() as SoftwareTitleTargets;
}

async function installTitles(orgId: string, deviceId: string, titles: Array<{ name: string; vendor?: string | null }>) {
  await getTestDb().insert(softwareInventory).values(
    titles.map((title) => ({ orgId, deviceId, name: title.name, vendor: title.vendor ?? null, version: '1.0' })),
  );
}

async function setSiteCeiling(env: TestEnvironment, siteIds: string[] | null): Promise<void> {
  await getTestDb()
    .update(organizationUsers)
    .set({ siteIds })
    .where(and(eq(organizationUsers.userId, env.user.id), eq(organizationUsers.orgId, env.organization.id)));
  await clearPermissionCache(env.user.id);
}

/** What an organization holds of the default-list machinery: lists, config policies, audit rows. */
async function writtenFor(orgId: string) {
  const testDb = getTestDb();
  return {
    policies: (await testDb.select({ id: softwarePolicies.id }).from(softwarePolicies).where(eq(softwarePolicies.orgId, orgId))).length,
    configPolicies: (await testDb.select({ id: configurationPolicies.id }).from(configurationPolicies).where(eq(configurationPolicies.orgId, orgId))).length,
    audit: (await auditRows(orgId)).length,
  };
}

const NOTHING = { policies: 0, configPolicies: 0, audit: 0 };

/**
 * Two partners with two organizations each, one device per organization. The
 * partner-1 user (all-org access, devices read + write, MFA session) reaches
 * A and B; partner 2 owns C and D.
 */
async function seedTenancy() {
  const suffix = randomUUID().slice(0, 8);
  const p1 = await setupTestEnvironment({ scope: 'partner', rolePermissions: READ_WRITE, sessionWithSecondFactor: true });
  const p2 = await setupTestEnvironment({ scope: 'partner', rolePermissions: READ_WRITE, sessionWithSecondFactor: true });
  const orgA = p1.organization.id as string;
  const orgB = (await createOrganization({ partnerId: p1.partner.id })).id as string;
  const orgC = p2.organization.id as string;
  const orgD = (await createOrganization({ partnerId: p2.partner.id })).id as string;
  const siteB = (await createSite({ orgId: orgB })).id as string;
  const siteD = (await createSite({ orgId: orgD })).id as string;
  const deviceA = (await createDevice({ orgId: orgA, siteId: p1.site.id })).id;
  const deviceB = (await createDevice({ orgId: orgB, siteId: siteB })).id;
  const deviceC = (await createDevice({ orgId: orgC, siteId: p2.site.id })).id;
  const deviceD = (await createDevice({ orgId: orgD, siteId: siteD })).id;
  return { suffix, p1, p2, orgA, orgB, orgC, orgD, deviceA, deviceB, deviceC, deviceD };
}

// ============================================
// 1. default list writes
// ============================================

describe('default list writes', () => {
  it('two concurrent first-time Approve and Deny in one organization: the Deny makes its list, the Approve is 409 and makes nothing', async () => {
    const f = await seedOrg({ sites: 1 });
    const ctx = orgContext(f.orgId, f.partnerId);
    const arrive = barrier(2);

    // Two independent top-level transactions, started together.
    const [approved, denied] = await Promise.all([
      withDbAccessContext(ctx, async () => { await arrive(); return approveInventorySoftware(writeParams(f.orgId, 'Zoom')); }),
      withDbAccessContext(ctx, async () => { await arrive(); return denyInventorySoftware(writeParams(f.orgId, 'TeamViewer')); }),
    ]);

    // Whichever took the lock first made the list, and the other one uses it.
    expect([approved.status, denied.status].sort()).toEqual([200, 201]);
    expect(approved.body.policyId).toBe(denied.body.policyId);
    expect((await defaultLists(f.orgId)).map((row) => row.name)).toEqual(['Default Blocklist']);
    const configs = await getTestDb().select({ name: configurationPolicies.name }).from(configurationPolicies)
      .where(eq(configurationPolicies.orgId, f.orgId));
    expect(configs.map((row) => row.name)).toEqual(['Default Blocklist Config']);

    // The blocklist really governs both devices.
    const coverage = await withDbAccessContext(ctx, () => getSoftwarePolicyCoverage(denied.body.policyId as string));
    expect(coverage).toMatchObject({ assignedDeviceCount: 2, appliesToDeviceCount: 2, overriddenBy: [] });
  });

  it('concurrent Approve of A and Deny of A end with A on exactly one list', async () => {
    const f = await seedOrg({ sites: 2 });
    // Both lists exist and each governs one device: the allowlist is assigned
    // to site A, the blocklist to site B, so neither write is refused. The
    // blocklist is assigned to the organization too, so the Deny asks nothing.
    const allowlistId = await seedSiteDefaultList({ orgId: f.orgId, siteId: f.siteA, mode: 'allowlist', rules: [{ name: 'Seeded allow' }] });
    const blocklistId = await seedSiteDefaultList({ orgId: f.orgId, siteId: f.siteB!, mode: 'blocklist', rules: [{ name: 'Seeded block' }], organizationToo: true });
    const ctx = orgContext(f.orgId, f.partnerId);
    const arrive = barrier(2);

    const [approved, denied] = await Promise.all([
      withDbAccessContext(ctx, async () => { await arrive(); return approveInventorySoftware(writeParams(f.orgId, 'AnyDesk', 'AnyDesk Software')); }),
      withDbAccessContext(ctx, async () => { await arrive(); return denyInventorySoftware(writeParams(f.orgId, 'AnyDesk', 'AnyDesk Software')); }),
    ]);
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(denied.status, JSON.stringify(denied.body)).toBe(200);
    expect(approved.body.policyId).toBe(allowlistId);
    expect(denied.body.policyId).toBe(blocklistId);

    const lists = await defaultLists(f.orgId);
    const holding = lists.filter((row) => row.software.some((rule) => rule.name === 'AnyDesk'));
    expect(holding).toHaveLength(1);
    // Each list keeps its own seeded rule.
    expect(lists.find((row) => row.id === allowlistId)!.software).toContainEqual({ name: 'Seeded allow' });
    expect(lists.find((row) => row.id === blocklistId)!.software).toContainEqual({ name: 'Seeded block' });

    // The writes ran one after the other: the second moved A off the first's
    // list, and A ends on the second's list.
    const audit = (await auditRows(f.orgId)).filter((row) => row.action === 'inventory_approve' || row.action === 'inventory_deny');
    expect(audit).toHaveLength(2);
    const moved = audit.filter((row) => (row.details as { movedFromOtherList?: boolean } | null)?.movedFromOtherList === true);
    expect(moved).toHaveLength(1);
    expect(holding[0]!.id).toBe(moved[0]!.policyId);
    expect(holding[0]!.mode).toBe((moved[0]!.details as { mode: string }).mode);
  });

  it('approve takes the title off the Default Blocklist; the rule is permitted, not required', async () => {
    const f = await seedOrg({ sites: 2 });
    const allowlistId = await seedSiteDefaultList({ orgId: f.orgId, siteId: f.siteA, mode: 'allowlist', rules: [{ name: 'Seeded allow' }] });
    // The blocklist names the title in other letter cases: the key is case-insensitive.
    const blocklistId = await seedSiteDefaultList({
      orgId: f.orgId,
      siteId: f.siteB!,
      mode: 'blocklist',
      rules: [{ name: 'Seeded block' }, { name: 'teamviewer', vendor: 'TEAMVIEWER GMBH' }],
    });
    const ctx = orgContext(f.orgId, f.partnerId);

    const approved = await withDbAccessContext(ctx, () => approveInventorySoftware(writeParams(f.orgId, 'TeamViewer', 'TeamViewer GmbH')));
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(approved.body.policyId).toBe(allowlistId);

    const lists = await defaultLists(f.orgId);
    expect(lists.find((row) => row.id === allowlistId)!.software).toEqual([
      { name: 'Seeded allow' },
      { name: 'TeamViewer', vendor: 'TeamViewer GmbH', permittedOnly: true },
    ]);
    expect(lists.find((row) => row.id === blocklistId)!.software).toEqual([{ name: 'Seeded block' }]);

    const audit = await auditRows(f.orgId);
    expect(audit).toEqual([
      expect.objectContaining({
        action: 'inventory_approve',
        policyId: allowlistId,
        details: expect.objectContaining({ softwareName: 'TeamViewer', permittedOnly: true, movedFromOtherList: true }),
      }),
    ]);
  });
});

// ============================================
// 1b. Approve on a denied title (#14797)
// ============================================

describe('approve on a denied title', () => {
  const rows = (table: 'links' | 'configs', orgId: string) => (table === 'configs'
    ? getTestDb().select({ name: configurationPolicies.name }).from(configurationPolicies).where(eq(configurationPolicies.orgId, orgId))
    : getTestDb().select({ featurePolicyId: configPolicyFeatureLinks.featurePolicyId }).from(configPolicyFeatureLinks)
      .innerJoin(configurationPolicies, eq(configurationPolicies.id, configPolicyFeatureLinks.configPolicyId))
      .where(eq(configurationPolicies.orgId, orgId)));

  async function commandStatus(id: string) {
    const [row] = await getTestDb().select({ status: deviceCommands.status }).from(deviceCommands).where(eq(deviceCommands.id, id));
    return row!.status;
  }

  async function queueAutomatic(deviceId: string, orgId: string, policyId: string, name: string) {
    const [row] = await getTestDb().insert(deviceCommands).values({
      deviceId, submittedOrgId: orgId, type: 'software_uninstall', status: 'pending', targetRole: 'agent',
      payload: { name, policyId, source: 'software_policy' },
    }).returning({ id: deviceCommands.id });
    return row!.id;
  }

  it('all devices under the blocklist: Approve moves the title from denied to approved, cancels its queued uninstalls and creates no allowlist', async () => {
    const f = await seedOrg({ sites: 1 });
    const ctx = orgContext(f.orgId, f.partnerId);
    const denied = await withDbAccessContext(ctx, () => denyInventorySoftware(writeParams(f.orgId, 'Zoom')));
    expect(denied.status).toBe(201);
    await withDbAccessContext(ctx, () => denyInventorySoftware(writeParams(f.orgId, 'Slack')));
    const blocklistId = denied.body.policyId as string;
    const zoom = await queueAutomatic(f.deviceIds[0]!, f.orgId, blocklistId, 'Zoom');
    const slack = await queueAutomatic(f.deviceIds[0]!, f.orgId, blocklistId, 'Slack');

    const approved = await withDbAccessContext(ctx, () => approveInventorySoftware(writeParams(f.orgId, 'Zoom')));
    expect(approved).toEqual({
      status: 200, body: { success: true, policyId: blocklistId, approval: 'allowed', uninstallsCancelled: 1 },
    });

    const lists = await defaultLists(f.orgId);
    expect(lists.map((row) => [row.name, row.software.map((rule) => rule.name)])).toEqual([['Default Blocklist', ['Slack']]]);
    expect(await rows('configs', f.orgId)).toEqual([{ name: 'Default Blocklist Config' }]);
    expect(await rows('links', f.orgId)).toEqual([{ featurePolicyId: blocklistId }]);
    expect(await commandStatus(zoom)).toBe('cancelled');
    expect(await commandStatus(slack)).toBe('pending');
    expect((await auditRows(f.orgId)).filter((row) => row.action === 'inventory_approve')).toEqual([
      expect.objectContaining({ policyId: blocklistId, details: expect.objectContaining({ softwareName: 'Zoom', movedFromOtherList: true }) }),
    ]);

    // It is recorded as approved now, so a second Approve changes nothing.
    const again = await withDbAccessContext(ctx, () => approveInventorySoftware(writeParams(f.orgId, 'Zoom')));
    expect(again).toMatchObject({ status: 200, body: { policyId: blocklistId, approval: 'allowed' } });
  });

  it('some devices under the blocklist: the title goes from denied to approved on it, and no allowlist is created for the others', async () => {
    const f = await seedOrg({ sites: 2 });
    const blocklistId = await seedSiteDefaultList({ orgId: f.orgId, siteId: f.siteA, mode: 'blocklist', rules: [{ name: 'Zoom' }] });
    const approved = await withDbAccessContext(orgContext(f.orgId, f.partnerId), () => approveInventorySoftware(writeParams(f.orgId, 'Zoom')));
    expect(approved).toEqual({ status: 200, body: { success: true, policyId: blocklistId, approval: 'allowed' } });
    expect((await defaultLists(f.orgId)).map((row) => [row.id, row.software])).toEqual([[blocklistId, []]]);
  });

  it('says that another rule of the active blocklist still covers the title, and leaves that rule', async () => {
    const f = await seedOrg({ sites: 2 });
    const ctx = orgContext(f.orgId, f.partnerId);
    const other = [{ name: 'Zoom*' }, { name: 'zoom', maxVersion: '3.0' }, { name: 'Zoom', vendor: 'Someone Else' }, { name: 'Slack' }];
    const blocklistId = await seedSiteDefaultList({
      orgId: f.orgId, siteId: f.siteA, mode: 'blocklist', rules: [{ name: 'Zoom', vendor: 'Zoom Inc' }, ...other],
    });
    await seedSiteDefaultList({ orgId: f.orgId, siteId: f.siteB!, mode: 'allowlist', rules: [{ name: 'Seeded allow' }] });
    const approve = () => withDbAccessContext(ctx, () => approveInventorySoftware({ ...writeParams(f.orgId, 'Zoom'), vendor: 'Zoom Inc' }));
    const stillCoveredBy = [{ name: 'Zoom*', vendor: null, removes: false }, { name: 'zoom', vendor: null, removes: false }];
    expect((await approve()).body).toMatchObject({ success: true, approval: 'allowed', stillCoveredBy });
    expect((await defaultLists(f.orgId)).find((row) => row.id === blocklistId)!.software).toEqual(other);
    // Also when there is nothing left to change; not from a list that is off.
    expect((await approve()).body).toMatchObject({ approval: 'allowed', stillCoveredBy });
    await getTestDb().update(softwarePolicies).set({ isActive: false }).where(eq(softwarePolicies.id, blocklistId));
    expect((await approve()).body).not.toHaveProperty('stillCoveredBy');
  });

  it('bulk: names each approved title another rule still covers', async () => {
    const env = await setupTestEnvironment({ scope: 'partner', rolePermissions: READ_WRITE, sessionWithSecondFactor: true });
    const orgId = env.organization.id as string;
    const deviceId = (await createDevice({ orgId, siteId: env.site.id })).id;
    await installTitles(orgId, deviceId, [{ name: 'Zoom' }, { name: 'Slack' }]);
    const bulk = (action: string) => post(env.token, `/bulk?orgId=${orgId}`, { action, titles: [{ name: 'Zoom' }, { name: 'Slack' }] });
    expect((await bulk('deny')).status).toBe(200);
    const [list] = await defaultLists(orgId);
    await getTestDb().update(softwarePolicies).set({ rules: { software: [{ name: 'Zoom' }, { name: 'Slack' }, { name: 'Zo*' }] } }).where(eq(softwarePolicies.id, list!.id));
    const body = await (await bulk('approve')).json();
    expect(body).toMatchObject({ succeeded: 2, approval: { allowed: 2, takenOffBlocklist: 0 } });
    expect(body.stillCovered).toEqual([{ title: { name: 'Zoom', vendor: null }, rules: [{ name: 'Zo*', vendor: null, removes: false }] }]);
  });

  it('says of each covering rule whether it uninstalls the title now', async () => {
    const f = await seedOrg({ sites: 2 });
    const rules = [{ name: 'Zoom*', autoRemove: true }, { name: 'Zoo*' }, { name: 'Breeze *', autoRemove: true }];
    const blocklistId = await seedSiteDefaultList({ orgId: f.orgId, siteId: f.siteA, mode: 'blocklist', rules });
    await seedSiteDefaultList({ orgId: f.orgId, siteId: f.siteB!, mode: 'allowlist', rules: [{ name: 'Seeded allow' }] });
    const removes = async (set: Partial<typeof softwarePolicies.$inferInsert>, title = 'Zoom') => {
      await getTestDb().update(softwarePolicies).set(set).where(eq(softwarePolicies.id, blocklistId));
      const { body } = await withDbAccessContext(orgContext(f.orgId, f.partnerId), () => approveInventorySoftware(writeParams(f.orgId, title)));
      return (body.stillCoveredBy as Array<{ name: string; removes: boolean }>).map((rule) => [rule.name, rule.removes]);
    };
    // Enforcement off: no rule removes anything, whatever its flag.
    expect(await removes({ enforceMode: false })).toEqual([['Zoom*', false], ['Zoo*', false]]);
    expect(await removes({ enforceMode: true })).toEqual([['Zoom*', true], ['Zoo*', false]]);
    // The list removes every title it blocks, but never the agent.
    expect(await removes({ remediationOptions: { autoUninstall: true } })).toEqual([['Zoom*', true], ['Zoo*', true]]);
    expect(await removes({ enforceMode: true }, 'Breeze Agent')).toEqual([['Breeze *', false]]);
  });

  it('bulk: the denied titles and a new one are recorded as approved on the blocklist', async () => {
    const env = await setupTestEnvironment({ scope: 'partner', rolePermissions: READ_WRITE, sessionWithSecondFactor: true });
    const orgId = env.organization.id as string;
    const deviceId = (await createDevice({ orgId, siteId: env.site.id })).id;
    await installTitles(orgId, deviceId, [{ name: 'Zoom' }, { name: 'Slack' }, { name: 'Chrome' }]);
    const bulk = (action: string, names: string[]) =>
      post(env.token, `/bulk?orgId=${orgId}`, { action, titles: names.map((name) => ({ name })) });
    expect((await bulk('deny', ['Zoom', 'Slack'])).status).toBe(200);

    const res = await bulk('approve', ['Zoom', 'Slack', 'Chrome']);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await res.json()).toMatchObject({
      succeeded: 3, skipped: 0, skippedReasons: {}, approval: { allowed: 3, takenOffBlocklist: 0 },
    });
    const lists = await defaultLists(orgId);
    expect(lists.map((row) => [row.name, row.software])).toEqual([['Default Blocklist', []]]);

    const again = await bulk('approve', ['Zoom', 'Chrome']);
    expect(await again.json()).toMatchObject({ succeeded: 0, unchanged: 2 });
  });
});

describe('deny on a Default Blocklist that uninstalls automatically', () => {
  const EXECUTE = [...READ_WRITE, { resource: 'devices', action: 'execute' }];

  /**
   * A person with these grants, two installed titles, and an enforced list with
   * the list-wide option on, assigned to the whole organization unless
   * `siteOnly`. Deny assigns it to the organization where it is not.
   */
  async function seedArmed(
    rolePermissions: typeof READ_WRITE,
    over: Partial<typeof softwarePolicies.$inferInsert> = {},
    siteOnly = false,
  ) {
    const env = await setupTestEnvironment({ scope: 'organization', rolePermissions, sessionWithSecondFactor: true });
    const orgId = env.organization.id as string;
    const deviceId = (await createDevice({ orgId, siteId: env.site.id })).id;
    await installTitles(orgId, deviceId, [{ name: 'Zoom' }, { name: 'Slack' }]);
    const policyId = await seedSiteDefaultList({ orgId, siteId: env.site.id, mode: 'blocklist', rules: [{ name: 'Zoom' }] });
    await getTestDb().update(softwarePolicies)
      .set({ enforceMode: true, remediationOptions: { autoUninstall: true }, ...over })
      .where(eq(softwarePolicies.id, policyId));
    if (!siteOnly) {
      const [link] = await getTestDb().select({ configPolicyId: configPolicyFeatureLinks.configPolicyId })
        .from(configPolicyFeatureLinks).where(eq(configPolicyFeatureLinks.featurePolicyId, policyId));
      await getTestDb().insert(configPolicyAssignments)
        .values({ configPolicyId: link!.configPolicyId, level: 'organization', targetId: orgId, priority: 0 });
    }
    const organizationAssignments = () => getTestDb().select().from(configPolicyAssignments)
      .where(and(eq(configPolicyAssignments.level, 'organization'), eq(configPolicyAssignments.targetId, orgId)));
    const stored = async () => {
      const [row] = await getTestDb().select().from(softwarePolicies).where(eq(softwarePolicies.id, policyId));
      return { rules: (row!.rules as { software: StoredRule[] }).software, generation: row!.approvalGeneration };
    };
    return { env, orgId, policyId, stored, organizationAssignments };
  }
  const deny = (token: string, name: string, confirm?: { takeover: string }) => ({
    row: () => post(token, '/deny', { softwareName: name, confirm }),
    bulk: () => post(token, '/bulk', { action: 'deny', titles: [{ name }], confirm }),
  });

  it.each(['row', 'bulk'] as const)('%s: without devices.execute it is refused and nothing is written', async (kind) => {
    const f = await seedArmed(READ_WRITE);
    const before = await f.stored();
    const res = await deny(f.env.token, 'Slack')[kind]();
    expect(res.status, await res.clone().text()).toBe(403);
    expect((await res.json()).code).toBe('ARM_REMOVE_EXECUTE_DENIED');
    expect(await f.stored()).toEqual(before);
    expect(await auditRows(f.orgId)).toEqual([]);
  });

  it.each(['row', 'bulk'] as const)('%s: with devices.execute the title is added', async (kind) => {
    const f = await seedArmed(EXECUTE);
    const res = await deny(f.env.token, 'Slack')[kind]();
    expect(res.status, await res.clone().text()).toBe(200);
    expect((await f.stored()).rules).toEqual([{ name: 'Zoom' }, { name: 'Slack', since: expect.any(String) }]);
  });

  it.each(['row', 'bulk'] as const)('%s: a deny that would assign the list to the whole organization needs it too', async (kind) => {
    const f = await seedArmed(READ_WRITE, {}, true);
    const before = await f.stored();
    // Already on the list, so only the assignment asks for it.
    const res = await deny(f.env.token, 'Zoom')[kind]();
    expect(res.status, await res.clone().text()).toBe(403);
    expect((await res.json()).code).toBe('ARM_REMOVE_EXECUTE_DENIED');
    expect(await f.stored()).toEqual(before);
    expect(await f.organizationAssignments()).toEqual([]);

    const allowed = await seedArmed(EXECUTE, {}, true);
    // With the permission, a person is asked before the stored list reaches the other devices.
    const asked = await deny(allowed.env.token, 'Zoom')[kind]();
    const question = await asked.json() as { code: string; confirmCode: string };
    expect([asked.status, question.code]).toEqual([409, 'SOFTWARE_POLICY_TAKEOVER_UNCONFIRMED']);
    expect(await allowed.organizationAssignments()).toEqual([]);
    expect((await deny(allowed.env.token, 'Zoom', { takeover: question.confirmCode })[kind]()).status).toBe(200);
    expect(await allowed.organizationAssignments()).toHaveLength(1);
  });

  it('without devices.execute: a title already on the list, a list with the option off, Approve and Clear are not refused', async () => {
    const f = await seedArmed(READ_WRITE);
    expect((await deny(f.env.token, 'Zoom').row()).status).toBe(200);
    for (const path of ['/approve', '/clear']) {
      await getTestDb().update(softwarePolicies).set({ rules: { software: [{ name: 'Zoom' }, { name: 'Other' }] } }).where(eq(softwarePolicies.id, f.policyId));
      const res = await post(f.env.token, path, { softwareName: 'Zoom' });
      expect(res.status, await res.clone().text()).toBe(200);
      expect((await f.stored()).rules).toEqual([{ name: 'Other' }]);
    }
    const off = await seedArmed(READ_WRITE, { remediationOptions: { autoUninstall: false } });
    expect((await deny(off.env.token, 'Slack').row()).status).toBe(200);
    expect((await off.stored()).rules).toEqual([{ name: 'Zoom' }, { name: 'Slack', since: expect.any(String) }]);
  });
});

// ============================================
// 2. all matching resolution
// ============================================

describe('all matching resolution', () => {
  it('returns eligible keys for 40 matching titles', async () => {
    const f = await seedTenancy();
    const names = Array.from({ length: 40 }, (_, i) => `match-${f.suffix}-${String(i).padStart(2, '0')}`);
    await installTitles(f.orgA, f.deviceA, [
      ...names.map((name) => ({ name, vendor: 'Acme' })),
      { name: `unrelated-${randomUUID().slice(0, 8)}`, vendor: 'Acme' },
    ]);

    const body = await targets(f.p1.token, { query: { orgId: f.orgA, search: f.suffix }, excluded: [], action: 'approve' });
    expect(body).toEqual({
      eligibleIds: names.map((name) => ({ name, vendor: 'Acme' })),
      eligibleCount: 40,
      maxTargets: 1000,
      overCap: false,
      blockReason: null,
      skipped: {},
      deviceReportedFields: [],
    });
  });

  it('1,200 eligible → overCap, no keys, eligibleCount 1200', async () => {
    const f = await seedTenancy();
    // One multi-row insert.
    await installTitles(
      f.orgA,
      f.deviceA,
      Array.from({ length: 1200 }, (_, i) => ({ name: `cap-${f.suffix}-${String(i).padStart(4, '0')}`, vendor: null })),
    );

    const body = await targets(f.p1.token, { query: { orgId: f.orgA, search: f.suffix }, excluded: [], action: 'deny' });
    expect(body).toMatchObject({ eligibleIds: [], eligibleCount: 1200, maxTargets: 1000, overCap: true, blockReason: null });
  });

  it('excluded keys are counted under excluded', async () => {
    const f = await seedTenancy();
    const names = Array.from({ length: 5 }, (_, i) => `excl-${f.suffix}-${i}`);
    await installTitles(f.orgA, f.deviceA, [
      { name: names[0]!, vendor: 'Acme' },
      { name: names[1]!, vendor: null },
      { name: names[2]!, vendor: 'Acme' },
      { name: names[3]!, vendor: 'Acme' },
      { name: names[4]!, vendor: 'Acme' },
    ]);

    // Unticked keys match case-insensitively, and a vendor "" is the missing vendor.
    const body = await targets(f.p1.token, {
      query: { orgId: f.orgA, search: f.suffix },
      excluded: [{ name: names[0]!.toUpperCase(), vendor: 'ACME' }, { name: names[1]!, vendor: '' }],
      action: 'approve',
    });
    expect(body.skipped).toEqual({ excluded: 2 });
    expect(body.eligibleCount).toBe(3);
    expect(body.eligibleIds.map((key) => key.name)).toEqual([names[2], names[3], names[4]]);
  });

  it('titles already permitted are counted under alreadyApplied for approve', async () => {
    const f = await seedTenancy();
    const permitted = `permitted-${f.suffix}`;
    const required = `required-${f.suffix}`;
    const blocked = `blocked-${f.suffix}`;
    const none = `none-${f.suffix}`;
    await installTitles(f.orgA, f.deviceA, [permitted, required, blocked, none].map((name) => ({ name, vendor: 'Acme' })));
    await getTestDb().insert(softwarePolicies).values([
      {
        orgId: f.orgA,
        name: 'Default Allowlist',
        mode: 'allowlist',
        rules: { software: [{ name: permitted.toUpperCase(), vendor: 'acme', permittedOnly: true }, { name: required, vendor: 'Acme' }], denied: [{ name: blocked, vendor: 'Acme' }] } as never,
      },
      { orgId: f.orgA, name: 'Default Blocklist', mode: 'blocklist', rules: { software: [{ name: blocked, vendor: 'Acme' }], approved: [{ name: permitted, vendor: 'Acme' }] } as never },
    ]);

    // Approve would change what the two lists do not both hold: it would record
    // the required title on the blocklist, and move the blocked one.
    const approve = await targets(f.p1.token, { query: { orgId: f.orgA, search: f.suffix }, excluded: [], action: 'approve' });
    expect(approve.skipped).toEqual({ alreadyApplied: 1 });
    expect(approve.eligibleCount).toBe(3);
    expect(approve.eligibleIds.map((key) => key.name).sort()).toEqual([blocked, none, required].sort());

    // For deny it is the blocked title that is already applied.
    const deny = await targets(f.p1.token, { query: { orgId: f.orgA, search: f.suffix }, excluded: [], action: 'deny' });
    expect(deny.skipped).toEqual({ alreadyApplied: 1 });
    expect(deny.eligibleIds.map((key) => key.name)).not.toContain(blocked);

    // For clear it is the title on neither list.
    const clear = await targets(f.p1.token, { query: { orgId: f.orgA, search: f.suffix }, excluded: [], action: 'clear' });
    expect(clear.skipped).toEqual({ alreadyApplied: 1 });
    expect(clear.eligibleIds.map((key) => key.name).sort()).toEqual([blocked, permitted, required].sort());
  });

  it('deny counts a title as applied only when every active list denies every version and none allows it', async () => {
    const f = await seedTenancy();
    const [full, limited, allowed, approved] = ['full', 'limited', 'allowed', 'approved'].map((n) => `${n}-${f.suffix}`) as [string, string, string, string];
    await installTitles(f.orgA, f.deviceA, [full, limited, allowed, approved].map((name) => ({ name, vendor: 'Acme' })));
    const rule = (name: string) => ({ name, vendor: 'Acme' });
    await getTestDb().insert(softwarePolicies).values([
      { orgId: f.orgA, name: 'Default Allowlist', mode: 'allowlist', rules: { software: [rule(allowed)], denied: [rule(full)] } as never },
      {
        orgId: f.orgA, name: 'Default Blocklist', mode: 'blocklist',
        rules: { software: [rule(full), { ...rule(limited), maxVersion: '3' }, rule(allowed), rule(approved)], approved: [rule(approved)] } as never,
      },
    ]);
    const deny = () => targets(f.p1.token, { query: { orgId: f.orgA, search: f.suffix }, excluded: [], action: 'deny' });
    const answer = await deny();
    expect(answer.skipped).toEqual({ alreadyApplied: 1 });
    expect(answer.eligibleIds.map((key) => key.name).sort()).toEqual([limited, allowed, approved].sort());

    // A list that is switched off denies nothing, and allows nothing.
    await getTestDb().update(softwarePolicies).set({ isActive: false }).where(eq(softwarePolicies.name, 'Default Allowlist'));
    expect((await deny()).skipped).toEqual({ alreadyApplied: 2 });
    await getTestDb().update(softwarePolicies).set({ isActive: false }).where(eq(softwarePolicies.name, 'Default Blocklist'));
    expect((await deny()).eligibleCount).toBe(4);
  });

  it('clear counts the eligible titles that keep removing, over every page; the other actions say nothing', async () => {
    const f = await seedTenancy();
    const [kept, unticked, denied, disabled] = ['kept', 'unticked', 'denied', 'none'].map((n) => `${n}-${f.suffix}`) as [string, string, string, string];
    await installTitles(f.orgA, f.deviceA, [kept, unticked, denied, disabled].map((name) => ({ name, vendor: 'Acme' })));
    const [list] = await getTestDb().insert(softwarePolicies).values({
      orgId: f.orgA, name: 'Default Blocklist', mode: 'blocklist',
      rules: { software: [
        { name: kept.toUpperCase(), vendor: 'acme', autoRemove: true },
        { name: unticked, vendor: 'Acme', autoRemove: true },
        { name: denied, vendor: 'Acme' },
      ] } as never,
    }).returning({ id: softwarePolicies.id });
    const ask = (action: string) => targets(f.p1.token, {
      query: { orgId: f.orgA, search: f.suffix }, excluded: [{ name: unticked, vendor: 'Acme' }], action,
    });
    expect(await ask('clear')).toMatchObject({ eligibleCount: 2, keepRemovingCount: 1 });
    expect(await ask('approve')).not.toHaveProperty('keepRemovingCount');

    // A list that is not active keeps nothing removed.
    await getTestDb().update(softwarePolicies).set({ isActive: false }).where(eq(softwarePolicies.id, list!.id));
    expect(await ask('clear')).toMatchObject({ keepRemovingCount: 0 });
  });

  it('query.orgId the caller cannot reach is 403', async () => {
    const f = await seedTenancy();
    await installTitles(f.orgC, f.deviceC, [{ name: `p2-${f.suffix}`, vendor: 'Acme' }]);

    for (const orgId of [f.orgC, f.orgD]) {
      const res = await post(f.p1.token, '/query/targets', { query: { orgId, search: f.suffix }, excluded: [], action: 'approve' });
      expect(res.status, await res.clone().text()).toBe(403);
      expect(await res.json()).toEqual({ error: 'Access to this organization denied' });
    }
  });

  it('titles of another organization never appear', async () => {
    const f = await seedTenancy();
    const shared = `shared-${f.suffix}`;
    const onlyB = `only-b-${f.suffix}`;
    const onlyC = `only-c-${f.suffix}`;
    await installTitles(f.orgA, f.deviceA, [{ name: shared, vendor: 'Acme' }]);
    await installTitles(f.orgB, f.deviceB, [{ name: shared, vendor: 'Acme' }, { name: onlyB, vendor: 'Acme' }]);
    await installTitles(f.orgC, f.deviceC, [{ name: shared, vendor: 'Acme' }, { name: onlyC, vendor: 'Acme' }]);

    const a = await targets(f.p1.token, { query: { orgId: f.orgA, search: f.suffix }, excluded: [], action: 'approve' });
    expect(a.eligibleIds).toEqual([{ name: shared, vendor: 'Acme' }]);
    expect(a.eligibleCount).toBe(1);

    // The same caller's other organization holds its own titles only.
    const b = await targets(f.p1.token, { query: { orgId: f.orgB, search: f.suffix }, excluded: [], action: 'approve' });
    expect(b.eligibleIds.map((key) => key.name).sort()).toEqual([onlyB, shared].sort());
    expect(b.eligibleIds.map((key) => key.name)).not.toContain(onlyC);
  });
});

// ============================================
// 3. bulk route tenancy
// ============================================

describe('bulk route tenancy', () => {
  it('a title installed only in organization B, sent for organization A, is NOT_FOUND and writes nothing', async () => {
    const f = await seedTenancy();
    const onlyB = `only-b-${f.suffix}`;
    await installTitles(f.orgB, f.deviceB, [{ name: onlyB, vendor: 'Acme' }]);

    const res = await post(f.p1.token, `/bulk?orgId=${f.orgA}`, { action: 'approve', titles: [{ name: onlyB, vendor: 'Acme' }] });
    expect(res.status, await res.clone().text()).toBe(200);
    const body = await res.json() as SoftwareTitleBulkResult & { policyId?: string };
    expect(body).toMatchObject({
      total: 1,
      succeeded: 0,
      unchanged: 0,
      skipped: 1,
      failed: 0,
      skippedReasons: { NOT_FOUND: 1 },
      results: [{ id: { name: onlyB, vendor: 'Acme' }, outcome: 'skipped', code: 'NOT_FOUND' }],
    });
    expect(body.batchId).toEqual(expect.any(String));
    expect(body.policyId).toBeUndefined();

    expect(await writtenFor(f.orgA)).toEqual(NOTHING);
    expect(await writtenFor(f.orgB)).toEqual(NOTHING);
  });

  it('a partner-2 orgId is 403', async () => {
    const f = await seedTenancy();
    const title = `p2-${f.suffix}`;
    await installTitles(f.orgC, f.deviceC, [{ name: title, vendor: 'Acme' }]);

    const res = await post(f.p1.token, `/bulk?orgId=${f.orgC}`, { action: 'deny', titles: [{ name: title, vendor: 'Acme' }] });
    expect(res.status, await res.clone().text()).toBe(403);
    expect(await res.json()).toEqual({ error: 'Access to this organization denied' });
    expect(await writtenFor(f.orgC)).toEqual(NOTHING);
  });

  it('a site-restricted user is refused at the site-ceiling gate', async () => {
    const env = await setupTestEnvironment({ scope: 'organization', rolePermissions: READ_WRITE, sessionWithSecondFactor: true });
    const device = await createDevice({ orgId: env.organization.id, siteId: env.site.id });
    const title = `ceiling-${randomUUID().slice(0, 8)}`;
    await installTitles(env.organization.id, device.id, [{ name: title, vendor: 'Acme' }]);
    // Restricted to the very site that holds the device: org-wide lists are still refused.
    await setSiteCeiling(env, [env.site.id]);

    const res = await post(env.token, '/bulk', { action: 'approve', titles: [{ name: title, vendor: 'Acme' }] });
    expect(res.status, await res.clone().text()).toBe(403);
    expect(await res.json()).toEqual({ error: SITE_CEILING_WRITE_DENIED_MESSAGE });
    expect(await writtenFor(env.organization.id)).toEqual(NOTHING);
  });

  it('one batch id on every audit row', async () => {
    const f = await seedTenancy();
    const titles = ['one', 'two', 'three'].map((n) => ({ name: `batch-${n}-${f.suffix}`, vendor: 'Acme' }));
    await installTitles(f.orgA, f.deviceA, titles);
    await seedSiteDefaultList({ orgId: f.orgA, siteId: f.p1.site.id, mode: 'allowlist', rules: [{ name: 'Seeded allow' }] });

    const res = await post(f.p1.token, `/bulk?orgId=${f.orgA}`, { action: 'approve', titles });
    expect(res.status, await res.clone().text()).toBe(200);
    const body = await res.json() as SoftwareTitleBulkResult & { policyId?: string };
    expect(body).toMatchObject({ total: 3, succeeded: 3, skipped: 0, failed: 0 });
    expect(body.policyId).toEqual(expect.any(String));

    const rows = (await auditRows(f.orgA)).filter((row) => row.action === 'inventory_approve');
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row.policyId).toBe(body.policyId);
      expect((row.details as { batchId?: string }).batchId).toBe(body.batchId);
    }
    expect(rows.map((row) => (row.details as { softwareName: string }).softwareName).sort())
      .toEqual(titles.map((t) => t.name).sort());
  });
});
