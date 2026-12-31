/**
 * Erasing an organization that owns backup configuration policies.
 *
 * The erasure walk deletes each table in its own transaction. A backup feature
 * link names its profile (or, on older links, its destination) and the
 * normalized settings row repeats it; deferred triggers check at every commit
 * that the two agree. The link has no org_id, so it is not a walk table of its
 * own, and a walk that removes only the settings row, the profile or the
 * destination leaves a link that no longer agrees with anything.
 *
 * Everything here goes through the product's own path: destinations, profiles,
 * policies and links through the real routes as `breeze_app` with minted
 * tokens; the erasure through POST /admin/tenant-erasure (or the archive purge
 * sweep) and the real BullMQ worker.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { eq, sql, type SQL } from 'drizzle-orm';
import { withSystemDbAccessContext } from '../../db';
import { devices, organizations, users } from '../../db/schema';
import { pgErrorCode } from '../../utils/pgErrors';
import { adminRoutes } from '../../routes/admin';
import { backupRoutes } from '../../routes/backup';
import { configPolicyRoutes } from '../../routes/configurationPolicies';
import { moveOrgRoutes } from '../../routes/devices/moveOrg';
import { createTenantErasureWorker, getTenantErasureQueue } from '../../jobs/tenantErasure';
import { shutdownPeripheralJobs } from '../../jobs/peripheralJobs';
import { shutdownPolicyEvaluationWorker } from '../../jobs/policyEvaluationWorker';
import { createAccessToken } from '../../services/jwt';
import { executeOrgMerge } from '../../services/orgMerge';
import { LINKED_POLICY_TABLES } from '../../services/orgMergeExecutors';
import { closeRedis } from '../../services/redis';
import { addFeatureLink, createConfigPolicy } from '../../services/configurationPolicy';
import { ARCHIVE_PURGING_RECOVERY_ATTEMPTS_KEY } from '../../services/orgSettingsInternalKeys';
import { __tenantCascadeTestHooks, cascadeDeleteOrg, cascadeDeletePartner, FEATURE_LINK_LIBRARY_TABLES } from '../../services/tenantCascade';
import { sweepOffboardingTenants } from '../../services/tenantOffboarding';
import {
  assignUserToPartner, createOrganization, createPartner, createRole, createSite, createUser, grantRolePermissions,
} from './db-utils';
import { withMoveOrgStepUpGrant } from './moveOrgStepUpFixture';
import { getTestDb } from './setup';

const PERMISSIONS = [
  ...['read', 'write', 'execute', 'delete'].map((action) => ({ resource: 'devices', action })),
  ...['read', 'write'].map((action) => ({ resource: 'backup', action })),
  ...['read', 'write'].map((action) => ({ resource: 'organizations', action })),
];
const SCHEDULE = { schedule: { frequency: 'daily', time: '02:00' }, retention: { preset: 'standard' } };
const FILES = { file: { enabled: true, paths: ['C:\\Data'] } };

const app = new Hono();
app.route('/configuration-policies', configPolicyRoutes);
app.route('/backup', backupRoutes);
app.route('/admin', adminRoutes);
app.route('/devices', moveOrgRoutes);

let worker: ReturnType<typeof createTenantErasureWorker>;
const priorDrain = process.env.ORG_MERGE_FENCE_DRAIN_MS;
process.env.ORG_MERGE_FENCE_DRAIN_MS = '0';
beforeEach(() => { worker = createTenantErasureWorker(); });
afterEach(async () => { delete __tenantCascadeTestHooks.afterTableStep; await worker.close(); });
afterAll(async () => {
  if (priorDrain === undefined) delete process.env.ORG_MERGE_FENCE_DRAIN_MS;
  else process.env.ORG_MERGE_FENCE_DRAIN_MS = priorDrain;
  await shutdownPeripheralJobs();
  await shutdownPolicyEvaluationWorker();
  await closeRedis();
});

const rows = async <T>(query: SQL) => (await getTestDb().execute(query)) as unknown as T[];
const count = async (query: SQL) => (await rows<{ n: number }>(query))[0]!.n;

async function seedTenant() {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  // Another customer of the same partner: the control no erasure may touch.
  const other = await createOrganization({ partnerId: partner.id });
  const user = await createUser({ partnerId: partner.id, orgId: null, email: `erase-${randomUUID().slice(0, 8)}@example.test` });
  await getTestDb().update(users).set({ isPlatformAdmin: true }).where(eq(users.id, user.id));
  const role = await createRole({ scope: 'partner', partnerId: partner.id });
  await grantRolePermissions(role.id, PERMISSIONS);
  await assignUserToPartner(user.id, partner.id, role.id, 'all');
  const token = await createAccessToken({
    sub: user.id, email: user.email, roleId: role.id, scope: 'partner',
    orgId: null, partnerId: partner.id, mfa: true, aep: 1, mep: 1, sid: randomUUID(),
  });
  const call = (method: string, path: string, body?: unknown) => app.request(path, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const ok = async (method: string, path: string, body?: unknown) => {
    const res = await call(method, path, body);
    expect(res.status, `${method} ${path}: ${await res.clone().text()}`).toBeLessThan(300);
    return await res.json() as { id: string; data: { id: string }; jobId: string };
  };
  return { partnerId: partner.id, orgId: org.id, otherOrgId: other.id, user, token, call, ok };
}
type Tenant = Awaited<ReturnType<typeof seedTenant>>;

const addDestination = async (t: Tenant, orgId = t.orgId) => (await t.ok('POST', `/backup/configs?orgId=${orgId}`, {
  name: 'Local disk', provider: 'local', details: { path: 'D:\\Backups' },
})).id;

const addProfile = async (t: Tenant, owner: { orgId: string } | { ownerScope: 'partner' }) => (
  await t.ok('POST', '/backup/profiles', { name: `Servers ${randomUUID().slice(0, 6)}`, selections: FILES, ...owner })
).data.id;

/** A policy with a Backup feature. `link` is the request's feature part; none adds a policy without backup. */
async function addPolicy(
  t: Tenant,
  link: { featurePolicyId?: string; inlineSettings: Record<string, unknown> } | null,
  owner: { orgId: string } | { ownerScope: 'partner' } = { orgId: t.orgId },
) {
  const { id } = await t.ok('POST', '/configuration-policies', { name: `Policy ${randomUUID().slice(0, 6)}`, status: 'active', ...owner });
  if (link) {
    await t.ok('POST', `/configuration-policies/${id}/features`, { featureType: 'backup', ...link });
  } else {
    await t.ok('POST', `/configuration-policies/${id}/features`, {
      featureType: 'warranty', inlineSettings: { enabled: true, warnDays: 90, criticalDays: 30 },
    });
  }
  return id;
}

const ownSelection = (destinationConfigId?: string) => ({
  inlineSettings: { ...SCHEDULE, backupMode: 'file', paths: ['C:\\Data'], targets: { paths: ['C:\\Data'] }, ...(destinationConfigId ? { destinationConfigId } : {}) },
});
const profileLink = (featurePolicyId: string, destinationConfigId?: string) => ({
  featurePolicyId, inlineSettings: { ...SCHEDULE, ...(destinationConfigId ? { destinationConfigId } : {}) },
});

async function finished(jobId: string) {
  for (const deadline = Date.now() + 40_000; ;) {
    const job = await getTenantErasureQueue().getJob(jobId);
    const state = await job?.getState();
    if (job && (state === 'completed' || state === 'failed')) return { state, reason: job.failedReason ?? null };
    if (Date.now() >= deadline) throw new Error(`job ${jobId} still ${state}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** Asks for the erasure as a platform admin does and waits for the worker. */
async function erase(t: Tenant, orgId = t.orgId) {
  const { jobId } = await t.ok('POST', '/admin/tenant-erasure', { orgId, confirmEmail: t.user.email });
  return finished(jobId);
}

/** What is left of an organization's policies and backup setup. */
const left = async (orgId: string) => (await rows<Record<string, number>>(sql`
  SELECT (SELECT count(*)::int FROM organizations WHERE id = ${orgId}) AS org,
         (SELECT count(*)::int FROM configuration_policies WHERE org_id = ${orgId}) AS policies,
         (SELECT count(*)::int FROM config_policy_backup_settings WHERE org_id = ${orgId}) AS settings,
         (SELECT count(*)::int FROM backup_profiles WHERE org_id = ${orgId}) AS profiles,
         (SELECT count(*)::int FROM backup_configs WHERE org_id = ${orgId}) AS destinations`))[0];
const NOTHING = { org: 0, policies: 0, settings: 0, profiles: 0, destinations: 0 };
const ERASED = { state: 'completed', reason: null };

/**
 * Every other library policy a feature link can name: [link type, columns after the owner, their values].
 * `alert_rule` is retired: no route writes that link any more, but existing ones stay in the database.
 */
const LIBRARY = [
  ['alert_rule', 'alert_rules', 'name, target_type, target_id, template_id', "'Linked', 'org', $owner, $template"],
  ['compliance', 'automation_policies', 'name, targets, rules', "'Linked', '{}', '[]'"],
  ['maintenance', 'maintenance_windows', 'name, start_time, end_time, target_type', "'Linked', now(), now() + interval '1 hour', 'organization'"],
  ['peripheral_control', 'peripheral_policies', 'name, device_class, action, target_type', "'Linked', 'storage', 'block', 'organization'"],
  ['security', 'security_policies', 'name', "'Linked'"],
  ['sensitive_data', 'sensitive_data_policies', 'name', "'Linked'"],
  ['software_policy', 'software_policies', 'name, mode, rules', `'Linked', 'audit', '{"software":[]}'`],
] as const;
const LIBRARY_CASES = LIBRARY.map((entry) => ({ type: entry[0], entry }));

/** A policy whose link names a library policy of the same owner, written by the product's own services. */
async function addLinkedLibraryPolicy(
  owner: { orgId: string } | { partnerId: string }, userId: string, [type, table, columns, values]: (typeof LIBRARY)[number],
) {
  const [axis, ownerId] = 'orgId' in owner ? ['org_id', owner.orgId] : ['partner_id', owner.partnerId];
  const template = type === 'alert_rule' ? (await rows<{ id: string }>(sql.raw(`
    INSERT INTO alert_templates (${axis}, name, conditions, severity, title_template, message_template)
    VALUES ('${ownerId}', 'Linked', '{}', 'low', 't', 'm') RETURNING id`)))[0]!.id : '';
  const [library] = await rows<{ id: string }>(sql.raw(`
    INSERT INTO ${table} (${axis}, ${columns})
    VALUES ('${ownerId}', ${values.replace('$owner', `'${ownerId}'`).replace('$template', `'${template}'`)}) RETURNING id`));
  await withSystemDbAccessContext(async () => {
    const policy = await createConfigPolicy(owner, { name: 'Linked' }, userId);
    // The cast lets the retired type through; the service itself still accepts it.
    await addFeatureLink(policy.id, type as Parameters<typeof addFeatureLink>[1], library!.id);
  });
  return { table, id: library!.id };
}
const ownerOf = async ({ table, id }: { table: string; id: string }) =>
  (await rows<{ org_id: string }>(sql.raw(`SELECT org_id FROM ${table} WHERE id = '${id}'`)))[0]?.org_id ?? null;

describe('erasing an organization with backup policies', () => {
  it.each([
    ['its own profile, no destination', 'own', false],
    ['its own profile and a destination', 'own', true],
    ["its partner's profile, no destination", 'partner', false],
    ["its partner's profile and a destination", 'partner', true],
  ] as const)('a policy with %s', async (_name, owner, withDestination) => {
    const t = await seedTenant();
    const profileId = await addProfile(t, owner === 'own' ? { orgId: t.orgId } : { ownerScope: 'partner' });
    const destination = withDestination ? await addDestination(t) : undefined;
    const policyId = await addPolicy(t, profileLink(profileId, destination));
    await t.ok('POST', `/configuration-policies/${policyId}/assignments`, { level: 'organization', targetId: t.orgId });

    expect(await erase(t)).toEqual(ERASED);
    expect(await left(t.orgId)).toEqual(NOTHING);
    expect(await count(sql`SELECT count(*)::int AS n FROM backup_profiles WHERE id = ${profileId}`)).toBe(owner === 'own' ? 0 : 1);
  }, 60_000);

  it.each([['no destination', false], ['a destination', true]] as const)('a policy with its own selection and %s', async (_name, withDestination) => {
    const t = await seedTenant();
    await addPolicy(t, ownSelection(withDestination ? await addDestination(t) : undefined));

    expect(await erase(t)).toEqual(ERASED);
    expect(await left(t.orgId)).toEqual(NOTHING);
  }, 60_000);

  it('an older link that names the destination itself', async () => {
    const t = await seedTenant();
    const destination = await addDestination(t);
    await addPolicy(t, { featurePolicyId: destination, ...ownSelection(destination) });

    expect(await erase(t)).toEqual(ERASED);
    expect(await left(t.orgId)).toEqual(NOTHING);
  }, 60_000);

  it('several policies, one without backup; another customer and the partner keep theirs', async () => {
    const t = await seedTenant();
    const partnerProfile = await addProfile(t, { ownerScope: 'partner' });
    await addPolicy(t, profileLink(await addProfile(t, { orgId: t.orgId })));
    await addPolicy(t, profileLink(partnerProfile));
    await addPolicy(t, null);
    const partnerPolicy = await addPolicy(t, profileLink(partnerProfile), { ownerScope: 'partner' });
    await t.ok('POST', `/configuration-policies/${partnerPolicy}/assignments`, { level: 'organization', targetId: t.orgId });
    await addPolicy(t, profileLink(await addProfile(t, { orgId: t.otherOrgId }), await addDestination(t, t.otherOrgId)), { orgId: t.otherOrgId });
    const otherBefore = await left(t.otherOrgId);

    expect(await erase(t)).toEqual(ERASED);
    expect(await left(t.orgId)).toEqual(NOTHING);
    expect(await left(t.otherOrgId)).toEqual(otherBefore);
    expect(otherBefore).toEqual({ org: 1, policies: 1, settings: 1, profiles: 1, destinations: 1 });
    expect(await count(sql`
      SELECT count(*)::int AS n FROM config_policy_feature_links l
        JOIN config_policy_backup_settings s ON s.feature_link_id = l.id AND s.backup_profile_id = l.feature_policy_id
       WHERE l.config_policy_id = ${partnerPolicy}`)).toBe(1);
  }, 60_000);

  it.each(LIBRARY_CASES)('a policy linked to a library policy: $type', async ({ entry }) => {
    const t = await seedTenant();
    const library = await addLinkedLibraryPolicy({ orgId: t.orgId }, t.user.id, entry);

    expect(await erase(t)).toEqual(ERASED);
    expect(await left(t.orgId)).toEqual(NOTHING);
    expect(await ownerOf(library)).toBeNull();
  }, 60_000);

  it('the purge of an archived organization', async () => {
    const t = await seedTenant();
    await addPolicy(t, profileLink(await addProfile(t, { orgId: t.orgId }), await addDestination(t)));
    await getTestDb().update(organizations)
      .set({ status: 'archived', purgeAt: new Date(Date.now() - 3_600_000) }).where(eq(organizations.id, t.orgId));

    expect((await sweepOffboardingTenants(new Date())).archivePurgesEnqueued).toBe(1);
    expect(await finished(`tenant-erasure-${t.orgId}`)).toEqual(ERASED);
    expect(await left(t.orgId)).toEqual(NOTHING);
  }, 60_000);

  it('an erasure that stopped half way is finished by asking for it again', async () => {
    const t = await seedTenant();
    await addPolicy(t, profileLink(await addProfile(t, { orgId: t.orgId }), await addDestination(t)));
    // Where the walk used to stop: the restore points and jobs are gone,
    // the policies are not. The sweeper gave up after its last attempt, so only a new request is left.
    __tenantCascadeTestHooks.afterTableStep = async (table) => { if (table === 'backup_jobs') throw new Error('stopped'); };
    expect(await erase(t)).toMatchObject({ state: 'failed' });
    expect(await left(t.orgId)).toEqual({ org: 1, policies: 1, settings: 1, profiles: 1, destinations: 1 });
    delete __tenantCascadeTestHooks.afterTableStep;
    await getTestDb().update(organizations).set({
      status: 'purging', updatedAt: new Date(Date.now() - 3_600_000), settings: { [ARCHIVE_PURGING_RECOVERY_ATTEMPTS_KEY]: 6 },
    }).where(eq(organizations.id, t.orgId));
    expect(await sweepOffboardingTenants(new Date())).toMatchObject({ purgingRecoveryReenqueued: 0, purgingRecoveryExhausted: 0 });

    expect(await erase(t)).toEqual(ERASED);
    expect(await left(t.orgId)).toEqual(NOTHING);
  }, 60_000);

  it("the purge of a partner that has partner-wide policies", async () => {
    const t = await seedTenant();
    await addPolicy(t, profileLink(await addProfile(t, { ownerScope: 'partner' })), { ownerScope: 'partner' });
    await addLinkedLibraryPolicy({ partnerId: t.partnerId }, t.user.id, LIBRARY[1]);

    await cascadeDeletePartner(t.partnerId, t.user.id);
    expect(await count(sql`SELECT count(*)::int AS n FROM partners WHERE id = ${t.partnerId}`)).toBe(0);
  }, 60_000);
});

it('covers every table whose rows a feature link can name', async () => {
  // A new linkable table gets a delete trigger that checks the links. Add it to
  // LIBRARY here, FEATURE_LINK_LIBRARY_TABLES and LINKED_POLICY_TABLES.
  const checked = await rows<{ name: string }>(sql`
    SELECT DISTINCT c.relname::text AS name FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_proc p ON p.oid = t.tgfoid
      JOIN information_schema.columns col ON col.table_schema = 'public' AND col.table_name = c.relname AND col.column_name = 'org_id'
     WHERE NOT t.tgisinternal
       AND (p.proname LIKE 'breeze_revalidate_config_policy_feature_reference_target_stat%' OR p.proname = 'breeze_revalidate_backup_refs_stmt')
     ORDER BY 1`);
  const linkable = [...LIBRARY.map(([, table]) => table), 'backup_configs', 'backup_profiles'];
  expect(checked.map(({ name }) => name).sort()).toEqual([...linkable, 'configuration_policies'].sort());
  expect([...FEATURE_LINK_LIBRARY_TABLES].sort()).toEqual(LIBRARY.map(([, table]) => table).sort());
  expect(LINKED_POLICY_TABLES).toEqual(expect.arrayContaining(linkable));
});

describe('the same policies outside an erasure', () => {
  it('deletes the policy alone, then the profile alone', async () => {
    const t = await seedTenant();
    const profileId = await addProfile(t, { orgId: t.orgId });
    const policyId = await addPolicy(t, profileLink(profileId, await addDestination(t)));

    // In use: refused, and nothing changes.
    expect((await t.call('DELETE', `/backup/profiles/${profileId}`)).status).toBe(409);
    expect(await left(t.orgId)).toMatchObject({ policies: 1, settings: 1, profiles: 1 });
    await t.ok('DELETE', `/configuration-policies/${policyId}`);
    expect(await left(t.orgId)).toMatchObject({ policies: 0, settings: 0, profiles: 1 });
    await t.ok('DELETE', `/backup/profiles/${profileId}`);
    expect(await left(t.orgId)).toMatchObject({ profiles: 0 });
  }, 60_000);

  it('still refuses to separate a policy from what it names', async () => {
    const t = await seedTenant();
    const profileId = await addProfile(t, { orgId: t.orgId });
    const destination = await addDestination(t);
    await addPolicy(t, profileLink(profileId, destination));
    const before = await left(t.orgId);
    const refused = async (query: SQL, merging = false) => {
      const error = await getTestDb().transaction(async (tx) => {
        await tx.execute(sql`SELECT set_config('breeze.scope', 'system', true), set_config('breeze.org_merge', ${merging ? 'on' : ''}, true)`);
        await tx.execute(query);
      }).then(() => null, (err: unknown) => err);
      return pgErrorCode(error);
    };

    for (const merging of [false, true]) {
      expect(await refused(sql`DELETE FROM config_policy_backup_settings WHERE org_id = ${t.orgId}`, merging)).toBe('23514');
      expect(await refused(sql`UPDATE config_policy_backup_settings SET backup_profile_id = NULL WHERE org_id = ${t.orgId}`, merging)).toBe('23514');
      for (const table of ['configuration_policies', 'config_policy_backup_settings', 'backup_profiles', 'backup_configs']) {
        expect(await refused(sql`UPDATE ${sql.identifier(table)} SET org_id = ${t.otherOrgId} WHERE org_id = ${t.orgId}`, merging), table).toBe('23503');
      }
    }
    expect(await left(t.orgId)).toEqual(before);
  }, 60_000);

  const merge = (t: Tenant) => executeOrgMerge({
    loserOrgId: t.orgId, survivorOrgId: t.otherOrgId, partnerId: t.partnerId, performedBy: t.user.id, performedByEmail: t.user.email,
  });

  it.each([
    ['its own selection', async (t: Tenant) => ownSelection(await addDestination(t)), 0, 1],
    ['its own profile', async (t: Tenant) => profileLink(await addProfile(t, { orgId: t.orgId }), await addDestination(t)), 1, 1],
    ["its partner's profile", async (t: Tenant) => profileLink(await addProfile(t, { ownerScope: 'partner' })), 0, 0],
  ] as const)('merges an organization whose backup policy has %s, then erases what is left of it', async (_name, link, profiles, destinations) => {
    const t = await seedTenant();
    const policyId = await addPolicy(t, await link(t));
    const read = () => t.ok('GET', `/configuration-policies/${policyId}/features`);
    const before = await read();

    const { summary } = await merge(t);
    expect(summary).toMatchObject({
      configuration_policies: { moved: 1, dropped: 0 }, config_policy_backup_settings: { moved: 1, dropped: 0 },
      ...(profiles ? { backup_profiles: { moved: 1, dropped: 0 } } : {}),
      ...(destinations ? { backup_configs: { moved: 1, dropped: 0 } } : {}),
    });
    const merged = { org: 1, policies: 1, settings: 1, profiles, destinations };
    expect(await left(t.otherOrgId)).toEqual(merged);
    expect(await read()).toEqual(before);
    await cascadeDeleteOrg(t.orgId, t.user.id);
    expect(await left(t.orgId)).toEqual(NOTHING);
    expect(await left(t.otherOrgId)).toEqual(merged);
  }, 60_000);

  it('merges two organizations that each have a default destination, and keeps one default', async () => {
    const t = await seedTenant();
    const own = await addDestination(t);
    const kept = await addDestination(t, t.otherOrgId);
    await getTestDb().execute(sql`UPDATE backup_configs SET is_default = true WHERE id IN (${own}, ${kept})`);
    await addPolicy(t, ownSelection(own));

    const { warnings } = await merge(t);
    expect(await rows(sql`SELECT id FROM backup_configs WHERE org_id = ${t.otherOrgId} AND is_default`)).toEqual([{ id: kept }]);
    expect(await left(t.otherOrgId)).toMatchObject({ destinations: 2, settings: 1 });
    expect(JSON.stringify(warnings).match(/cleared the default flag on 1 backup destination/g)).toHaveLength(1);
  }, 60_000);

  it.each(LIBRARY_CASES)('merges an organization with a policy linked to a library policy: $type', async ({ entry }) => {
    const t = await seedTenant();
    const library = await addLinkedLibraryPolicy({ orgId: t.orgId }, t.user.id, entry);

    await merge(t);
    expect(await ownerOf(library)).toBe(t.otherOrgId);
    expect(await left(t.otherOrgId)).toMatchObject({ policies: 1 });
  }, 60_000);

  it('merges an organization with a OneDrive policy', async () => {
    const t = await seedTenant();
    const { id } = await t.ok('POST', '/configuration-policies', { name: 'OneDrive', status: 'active', orgId: t.orgId });
    await withSystemDbAccessContext(() => addFeatureLink(id, 'onedrive_helper', null, {
      silentAccountConfig: true,
      libraries: [{ siteId: 's', siteUrl: 'https://x.sharepoint.com', webId: 'w', listId: 'l', libraryId: 'lib', displayName: 'Docs' }],
    }));

    await merge(t);
    for (const table of ['config_policy_onedrive_settings', 'config_policy_onedrive_libraries']) {
      expect(await rows(sql`SELECT org_id FROM ${sql.identifier(table)}`), table).toEqual([{ org_id: t.otherOrgId }]);
    }
  }, 60_000);

  it('moves a device to another organization', async () => {
    const t = await seedTenant();
    const policyId = await addPolicy(t, profileLink(await addProfile(t, { orgId: t.orgId }), await addDestination(t)));
    const [site, otherSite] = [await createSite({ orgId: t.orgId }), await createSite({ orgId: t.otherOrgId })];
    const [device] = await getTestDb().insert(devices).values({
      orgId: t.orgId, siteId: site.id, agentId: randomUUID(), hostname: 'mover', osType: 'windows',
      osVersion: '11', architecture: 'x86_64', agentVersion: '0.0.0-test', status: 'offline',
    }).returning();
    await t.ok('POST', `/configuration-policies/${policyId}/assignments`, { level: 'device', targetId: device!.id });

    await t.ok('POST', `/devices/${device!.id}/move-org`, await withMoveOrgStepUpGrant(t.token, device!.id, { orgId: t.otherOrgId, siteId: otherSite.id }));
    expect(await left(t.orgId)).toMatchObject({ policies: 1, settings: 1, profiles: 1 });
  }, 60_000);
});
