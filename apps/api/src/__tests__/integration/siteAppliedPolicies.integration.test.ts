/**
 * #14513: `GET /orgs/sites/:id/applied-policies` lists the configuration
 * policies that reach a site from the partner, the organization and device
 * groups. Runs as `breeze_app` under forced RLS with real JWTs through the real
 * auth middleware: what each caller sees, that nothing crosses an organization
 * or a partner, that every count equals the device list its link opens, parity
 * with the per-device resolver, a fixed number of statements, and the time
 * limit.
 */
import './setup';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { Hono, type Context, type Next } from 'hono';
import { eq, sql } from 'drizzle-orm';
import { ERROR_CODES, type SiteAppliedPolicies, type SiteAppliedPolicyRow } from '@breeze/shared';
import {
  configPolicyAssignments,
  configPolicyFeatureLinks,
  configurationPolicies,
  deviceGroupMemberships,
  deviceGroups,
  organizationUsers,
  partnerUsers,
  users,
} from '../../db/schema';
import { configPolicyRoutes } from '../../routes/configurationPolicies';
import { deviceRoutes } from '../../routes/devices';
import { siteAppliedPoliciesRoutes } from '../../routes/siteAppliedPolicies';
import { createAccessToken } from '../../services/jwt';
import { assignUserToOrganization, assignUserToPartner, createOrganization, createRole, createSite, createUser, grantRolePermissions } from './db-utils';
import { insertDevices, seedTwoPartners, type TwoPartners } from './deviceListQuery.fixtures';
import { getAppDb, getTestDb } from './setup';

const recorder = vi.hoisted(() => ({ recording: false, statements: [] as string[] }));

// Records the statements the API's own pool sends.
vi.mock('postgres', async (importOriginal) => {
  const actual = await importOriginal<typeof import('postgres')>();
  const original = (actual as unknown as { default: (...args: unknown[]) => unknown }).default;
  const wrapped = (url: unknown, options?: { connection?: { application_name?: string } }) => {
    if (options?.connection?.application_name !== 'breeze-api') return original(url, options);
    return original(url, {
      ...options,
      debug: (_connection: number, query: string) => {
        if (recorder.recording) recorder.statements.push(query);
      },
    });
  };
  Object.assign(wrapped, original);
  return { ...actual, default: wrapped };
});

// A credential pinned to exact devices is an auth context, not a kind of
// token: the header pins the context the real middleware built.
const PIN_HEADER = 'x-test-pinned-device';
vi.mock('../../middleware/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../middleware/auth')>();
  return {
    ...actual,
    authMiddleware: (c: Context, next: Next) => actual.authMiddleware(c, async () => {
      const pinned = c.req.header('x-test-pinned-device');
      if (pinned) c.set('auth', { ...c.get('auth'), allowedDeviceIds: [pinned] });
      await next();
    }),
  };
});

const app = new Hono()
  .route('/orgs', siteAppliedPoliciesRoutes)
  .route('/devices', deviceRoutes)
  .route('/configuration-policies', configPolicyRoutes);

const runDb = it.runIf(!!process.env.DATABASE_URL);

type Grant = { resource: string; action: string };
const SITES_READ: Grant = { resource: 'sites', action: 'read' };
const DEVICES_READ: Grant = { resource: 'devices', action: 'read' };
const READS = [SITES_READ, DEVICES_READ];

type Caller = (method: 'GET' | 'POST', path: string, body?: unknown, headers?: Record<string, string>) => Promise<Response>;

async function callerFor(
  user: { id: string; email: string },
  roleId: string,
  scope: 'organization' | 'partner' | 'system',
  partnerId: string | null,
  orgId: string | null,
): Promise<Caller> {
  const token = await createAccessToken({ sub: user.id, email: user.email, roleId, orgId, partnerId, scope, mfa: false, aep: 1, mep: 1, sid: randomUUID() });
  return async (method, path, body, headers = {}) => app.request(path, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function orgUser(partnerId: string, orgId: string, siteIds?: string[], grants = READS): Promise<Caller> {
  const user = await createUser({ partnerId, orgId, email: `applied-org-${randomUUID()}@example.com` });
  const role = await createRole({ scope: 'organization', orgId });
  await grantRolePermissions(role.id, grants);
  await assignUserToOrganization(user.id, orgId, role.id);
  if (siteIds) await getTestDb().update(organizationUsers).set({ siteIds }).where(eq(organizationUsers.userId, user.id));
  return callerFor(user, role.id, 'organization', partnerId, orgId);
}

async function partnerUser(partnerId: string, selectedOrgIds?: string[]): Promise<Caller> {
  const user = await createUser({ partnerId, email: `applied-partner-${randomUUID()}@example.com` });
  const role = await createRole({ scope: 'partner', partnerId });
  await grantRolePermissions(role.id, READS);
  await assignUserToPartner(user.id, partnerId, role.id, selectedOrgIds ? 'selected' : 'all');
  if (selectedOrgIds) await getTestDb().update(partnerUsers).set({ orgIds: selectedOrgIds }).where(eq(partnerUsers.userId, user.id));
  return callerFor(user, role.id, 'partner', partnerId, null);
}

async function systemUser(homePartnerId: string): Promise<Caller> {
  const user = await createUser({ partnerId: homePartnerId, email: `applied-system-${randomUUID()}@example.com` });
  await getTestDb().update(users).set({ isPlatformAdmin: true }).where(eq(users.id, user.id));
  const role = await createRole({ scope: 'system' });
  await grantRolePermissions(role.id, [{ resource: '*', action: '*' }]);
  return callerFor(user, role.id, 'system', null, null);
}

type Owner = { orgId: string } | { partnerId: string };
type Level = 'partner' | 'organization' | 'site' | 'device_group' | 'device';
type FeatureType = typeof configPolicyFeatureLinks.$inferInsert['featureType'];
type Filters = { roleFilter?: string[]; osFilter?: string[]; priority?: number };

async function policy(owner: Owner, name: string, options: { features?: FeatureType[]; status?: 'active' | 'inactive' | 'archived'; parentPolicyId?: string } = {}): Promise<string> {
  const { features = ['event_log'], status = 'active', parentPolicyId } = options;
  const [row] = await getTestDb().insert(configurationPolicies)
    .values({ orgId: null, partnerId: null, ...owner, name, status, parentPolicyId })
    .returning({ id: configurationPolicies.id });
  if (features.length > 0) {
    await getTestDb().insert(configPolicyFeatureLinks)
      .values(features.map((featureType) => ({ configPolicyId: row!.id, featureType, inlineSettings: {} })));
  }
  return row!.id;
}

async function assign(configPolicyId: string, level: Level, targetId: string, filters: Filters = {}): Promise<string> {
  const [row] = await getTestDb().insert(configPolicyAssignments)
    .values({ configPolicyId, level, targetId, priority: 0, ...filters })
    .returning({ id: configPolicyAssignments.id });
  return row!.id;
}

async function group(owner: Owner, name: string, members: Array<{ deviceId: string; orgId: string }>, siteId?: string): Promise<string> {
  const [row] = await getTestDb().insert(deviceGroups).values({ ...owner, name, siteId, type: 'static' }).returning({ id: deviceGroups.id });
  if (members.length > 0) {
    await getTestDb().insert(deviceGroupMemberships).values(members.map((member) => ({ ...member, groupId: row!.id })));
  }
  return row!.id;
}

async function applied(caller: Caller, siteId: string): Promise<SiteAppliedPolicies> {
  const response = await caller('GET', `/orgs/sites/${siteId}/applied-policies`);
  const body = await response.text();
  expect(response.status, body).toBe(200);
  return JSON.parse(body) as SiteAppliedPolicies;
}

const byName = (list: SiteAppliedPolicies, name: string): SiteAppliedPolicyRow | undefined => list.rows.find((row) => row.policy.name === name);
const names = (list: SiteAppliedPolicies) => list.rows.map((row) => row.policy.name);

interface Tenant extends TwoPartners {
  devices: { win: string; linuxServer: string; mac: string; elsewhere: string; orgB: string };
  groups: { org: string; partner: string; otherSite: string; thisSite: string };
}

/**
 * Site A1 holds three listed devices (a Windows workstation, a Linux server, a
 * Mac) and two the device list leaves out. Every level reaches it, with
 * neighbours at another site, organization and partner that must not show.
 */
async function seed(): Promise<Tenant> {
  const t = await seedTwoPartners();
  const { p1, p2 } = t;
  const [win, linuxServer, mac] = await insertDevices([
    { orgId: p1.orgA, siteId: p1.siteA1, osType: 'windows', deviceRole: 'workstation' },
    { orgId: p1.orgA, siteId: p1.siteA1, osType: 'linux', deviceRole: 'server' },
    { orgId: p1.orgA, siteId: p1.siteA1, osType: 'macos', deviceRole: 'workstation' },
  ]);
  const [decommissioned, ephemeral] = await insertDevices([
    { orgId: p1.orgA, siteId: p1.siteA1, osType: 'windows', deviceRole: 'workstation', status: 'decommissioned' },
    { orgId: p1.orgA, siteId: p1.siteA1, osType: 'windows', deviceRole: 'workstation', isEphemeral: true },
  ]);
  const [elsewhere] = await insertDevices([{ orgId: p1.orgA, siteId: p1.siteA2, osType: 'windows', deviceRole: 'workstation' }]);
  const [orgB] = await insertDevices([{ orgId: p1.orgB, siteId: p1.siteB1, osType: 'windows', deviceRole: 'workstation' }]);
  const [orgC] = await insertDevices([{ orgId: p2.orgC, siteId: p2.siteC1, osType: 'windows', deviceRole: 'workstation' }]);
  const inA = (id: string | undefined) => ({ deviceId: id!, orgId: p1.orgA });

  const groups = {
    org: await group({ orgId: p1.orgA }, 'Org group', [inA(win), inA(linuxServer), inA(decommissioned), inA(ephemeral), inA(elsewhere)]),
    partner: await group({ partnerId: p1.id }, 'Partner group', [inA(mac), { deviceId: orgB!, orgId: p1.orgB }]),
    thisSite: await group({ orgId: p1.orgA }, 'Site group', [inA(win)], p1.siteA1),
    otherSite: await group({ orgId: p1.orgA }, 'Other site group', [inA(linuxServer), inA(elsewhere)], p1.siteA2),
  };

  await assign(await policy({ partnerId: p1.id }, 'Partner baseline', { features: ['patch', 'event_log'] }), 'partner', p1.id);
  await assign(await policy({ partnerId: p1.id }, 'Partner on organization'), 'organization', p1.orgA);
  await assign(await policy({ orgId: p1.orgA }, 'Organization windows'), 'organization', p1.orgA, { osFilter: ['windows'] });
  await assign(await policy({ orgId: p1.orgA }, 'Organization group'), 'device_group', groups.org);
  await assign(await policy({ partnerId: p1.id }, 'Partner group policy'), 'device_group', groups.partner);
  await assign(await policy({ orgId: p1.orgA }, 'This site group'), 'device_group', groups.thisSite);
  await assign(await policy({ orgId: p1.orgA }, 'Other site group policy'), 'device_group', groups.otherSite);

  // Neighbours.
  await assign(await policy({ partnerId: p1.id }, 'Partner on organization B'), 'organization', p1.orgB);
  await assign(await policy({ orgId: p1.orgB }, 'Organization B'), 'organization', p1.orgB);
  const foreignGroup = await group({ partnerId: p2.id }, 'Foreign group', [{ deviceId: orgC!, orgId: p2.orgC }]);
  await assign(await policy({ partnerId: p2.id }, 'Foreign partner'), 'partner', p2.id);
  await assign(await policy({ orgId: p2.orgC }, 'Foreign organization'), 'organization', p2.orgC);
  await assign(await policy({ partnerId: p2.id }, 'Foreign group policy'), 'device_group', foreignGroup);

  return { ...t, devices: { win: win!, linuxServer: linuxServer!, mac: mac!, elsewhere: elsewhere!, orgB: orgB! }, groups };
}

const EVERY_ROW = [
  'Partner baseline',
  'Organization windows', 'Partner on organization',
  'Organization group', 'Other site group policy', 'Partner group policy', 'This site group',
];

describe('GET /orgs/sites/:id/applied-policies (#14513)', () => {
  runDb('runs as the unprivileged application role', async () => {
    const roles = await getAppDb().execute(sql`SELECT current_user AS role, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`);
    expect(roles[0]).toMatchObject({ role: 'breeze_app', rolsuper: false, rolbypassrls: false });
  });

  describe('what each caller sees', () => {
    runDb('a partner user: every partner, organization and group row, groups by name, with the counts of this site only', async () => {
      const t = await seed();
      const list = await applied(await partnerUser(t.p1.id), t.p1.siteA1);
      expect(list).toMatchObject({ siteId: t.p1.siteA1, deviceCount: 3 });
      expect(names(list)).toEqual(EVERY_ROW);
      expect(byName(list, 'Partner baseline')).toEqual({
        assignmentId: expect.any(String),
        policy: { id: expect.any(String), name: 'Partner baseline' },
        level: 'partner', group: null, roleFilter: null, osFilter: null, matchingDevices: 3, features: ['event_log', 'patch'],
      });
      expect(byName(list, 'Partner on organization')).toMatchObject({ level: 'organization', group: null, matchingDevices: 3 });
      expect(byName(list, 'Organization windows')).toMatchObject({ level: 'organization', osFilter: ['windows'], matchingDevices: 1 });
      // Not the decommissioned or Quick Support member, nor the one at the other site.
      expect(byName(list, 'Organization group')).toMatchObject({ level: 'device_group', group: { id: t.groups.org, name: 'Org group' }, matchingDevices: 2 });
      expect(byName(list, 'Partner group policy')).toMatchObject({ group: { id: t.groups.partner, name: 'Partner group' }, matchingDevices: 1 });
      expect(byName(list, 'Other site group policy')).toMatchObject({ group: { id: t.groups.otherSite, name: 'Other site group' }, matchingDevices: 1 });
    });

    runDb('a partner user with selected organizations: the partner rows that apply to an organization they have, groups by name', async () => {
      const t = await seed();
      const caller = await partnerUser(t.p1.id, [t.p1.orgA]);
      const list = await applied(caller, t.p1.siteA1);
      expect(names(list)).toEqual(EVERY_ROW);
      expect(byName(list, 'Partner group policy')?.group).toEqual({ id: t.groups.partner, name: 'Partner group' });
      expect((await caller('GET', `/orgs/sites/${t.p1.siteB1}/applied-policies`)).status).not.toBe(200);
    });

    runDb('an organization user: the same rows, the partner group by name and count and nothing of its rule', async () => {
      const t = await seed();
      await getTestDb().update(deviceGroups).set({ description: 'secret description' }).where(eq(deviceGroups.id, t.groups.partner));
      const list = await applied(await orgUser(t.p1.id, t.p1.orgA), t.p1.siteA1);
      expect(names(list)).toEqual(EVERY_ROW);
      expect(byName(list, 'Partner group policy')).toMatchObject({ group: { id: t.groups.partner, name: 'Partner group' }, matchingDevices: 1 });
      expect(Object.keys(byName(list, 'Partner group policy')!.group!)).toEqual(['id', 'name']);
      expect(JSON.stringify(list)).not.toContain('secret description');
    });

    runDb('an organization user limited to sites: every row, with the name only of a group of one of their sites', async () => {
      const t = await seed();
      const list = await applied(await orgUser(t.p1.id, t.p1.orgA, [t.p1.siteA1]), t.p1.siteA1);
      expect(names(list).sort()).toEqual([...EVERY_ROW].sort());
      expect(byName(list, 'This site group')).toMatchObject({ group: { id: t.groups.thisSite, name: 'Site group' }, matchingDevices: 1 });
      for (const [name, count] of [['Organization group', 2], ['Partner group policy', 1], ['Other site group policy', 1]] as const) {
        expect(byName(list, name), name).toMatchObject({ level: 'device_group', group: null, matchingDevices: count });
      }
      const text = JSON.stringify(list);
      for (const id of [t.groups.org, t.groups.partner, t.groups.otherSite]) expect(text).not.toContain(id);
      for (const name of ['Org group', 'Partner group"', 'Other site group"']) expect(text).not.toContain(name);
    });

    runDb('system scope: everything', async () => {
      const t = await seed();
      const list = await applied(await systemUser(t.p1.id), t.p1.siteA1);
      expect(names(list)).toEqual(EVERY_ROW);
      expect(byName(list, 'Partner group policy')?.group).toEqual({ id: t.groups.partner, name: 'Partner group' });
    });

    runDb('a credential pinned to exact devices is refused', async () => {
      const t = await seed();
      const caller = await orgUser(t.p1.id, t.p1.orgA);
      const response = await caller('GET', `/orgs/sites/${t.p1.siteA1}/applied-policies`, undefined, { [PIN_HEADER]: t.devices.win });
      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'Access to this site denied', code: ERROR_CODES.ACCESS_DENIED });
    });
  });

  describe('what never crosses', () => {
    runDb('no row, name or count crosses between organizations or partners', async () => {
      const t = await seed();
      const ofB = await applied(await orgUser(t.p1.id, t.p1.orgB), t.p1.siteB1);
      expect(names(ofB)).toEqual(['Partner baseline', 'Organization B', 'Partner on organization B', 'Partner group policy']);
      expect(ofB.deviceCount).toBe(1);
      expect(byName(ofB, 'Partner group policy')?.matchingDevices).toBe(1);

      const foreign = await applied(await partnerUser(t.p2.id), t.p2.siteC1);
      expect(names(foreign)).toEqual(['Foreign partner', 'Foreign organization', 'Foreign group policy']);
      expect(foreign.rows.map((row) => row.matchingDevices)).toEqual([1, 1, 1]);
    });

    runDb('another partner\'s, another organization\'s and another site answer no rows; an empty allowlist admits no site', async () => {
      const t = await seed();
      const url = (id: string) => `/orgs/sites/${id}/applied-policies`;
      const partner = await partnerUser(t.p1.id);
      expect([403, 404]).toContain((await partner('GET', url(t.p2.siteC1))).status);
      const org = await orgUser(t.p1.id, t.p1.orgA);
      expect([403, 404]).toContain((await org('GET', url(t.p1.siteB1))).status);
      const limited = await orgUser(t.p1.id, t.p1.orgA, [t.p1.siteA1]);
      expect((await limited('GET', url(t.p1.siteA2))).status).toBe(403);
      const none = await orgUser(t.p1.id, t.p1.orgA, []);
      expect((await none('GET', url(t.p1.siteA1))).status).toBe(403);
    });

    runDb('without sites:read or devices:read it is 403 and names nothing', async () => {
      const t = await seed();
      for (const grants of [[SITES_READ], [DEVICES_READ]]) {
        const response = await (await orgUser(t.p1.id, t.p1.orgA, undefined, grants))('GET', `/orgs/sites/${t.p1.siteA1}/applied-policies`);
        expect(response.status).toBe(403);
        expect(await response.text()).not.toMatch(/policy|hidden|row/i);
      }
    });

    runDb('an unknown site, a malformed id and a site of a hidden organization are 404 for every caller', async () => {
      const t = await seed();
      const quickSupport = await createOrganization({ partnerId: t.p1.id, type: 'quick_support' });
      const quickSupportSite = await createSite({ orgId: quickSupport.id });
      for (const caller of [await partnerUser(t.p1.id), await systemUser(t.p1.id)]) {
        for (const id of [randomUUID(), 'not-a-site', t.p1.siteHolding, quickSupportSite.id]) {
          const response = await caller('GET', `/orgs/sites/${id}/applied-policies`);
          expect(response.status, id).toBe(404);
          expect(await response.json()).toEqual({ error: 'Site not found', code: ERROR_CODES.NOT_FOUND });
        }
      }
    });

    runDb('settings never leave: only names, levels, filters, counts and feature types', async () => {
      const t = await seed();
      const id = await policy({ orgId: t.p1.orgA }, 'With settings', { features: [] });
      await getTestDb().insert(configPolicyFeatureLinks).values({ configPolicyId: id, featureType: 'warranty', inlineSettings: { marker: 'inline-secret' } });
      await assign(id, 'organization', t.p1.orgA);
      const list = await applied(await partnerUser(t.p1.id), t.p1.siteA1);
      expect(JSON.stringify(list)).not.toContain('inline-secret');
      expect(Object.keys(byName(list, 'With settings')!).sort())
        .toEqual(['assignmentId', 'features', 'group', 'level', 'matchingDevices', 'osFilter', 'policy', 'roleFilter']);
    });
  });

  describe('which rows', () => {
    runDb('inactive, featureless, site-level and device-level policies are not listed; an inherited feature counts', async () => {
      const t = await seed();
      const own = { orgId: t.p1.orgA };
      await assign(await policy(own, 'Inactive', { status: 'inactive' }), 'organization', t.p1.orgA);
      await assign(await policy(own, 'Archived', { status: 'archived' }), 'organization', t.p1.orgA);
      await assign(await policy(own, 'Featureless', { features: [] }), 'organization', t.p1.orgA);
      await assign(await policy(own, 'Retired feature', { features: ['monitoring'] }), 'organization', t.p1.orgA);
      await assign(await policy(own, 'At the site'), 'site', t.p1.siteA1);
      await assign(await policy(own, 'On a device'), 'device', t.devices.win);
      const parentPolicyId = await policy({ partnerId: t.p1.id }, 'Parent', { features: ['warranty'] });
      await assign(await policy(own, 'Child', { features: [], parentPolicyId }), 'organization', t.p1.orgA);
      for (const caller of [await partnerUser(t.p1.id), await orgUser(t.p1.id, t.p1.orgA)]) {
        const list = await applied(caller, t.p1.siteA1);
        expect(names(list).sort()).toEqual([...EVERY_ROW, 'Child'].sort());
        expect(byName(list, 'Child')?.features).toEqual(['warranty']);
      }
    });

    runDb('a partner or organization row stays with 0; a group row needs a member here that passes the filter', async () => {
      const t = await seed();
      await assign(await policy({ partnerId: t.p1.id }, 'Partner routers'), 'partner', t.p1.id, { roleFilter: ['router'] });
      await assign(await policy({ orgId: t.p1.orgA }, 'Group mac'), 'device_group', t.groups.org, { osFilter: ['macos'] });
      await assign(await policy({ orgId: t.p1.orgA }, 'Group linux servers'), 'device_group', t.groups.org, { osFilter: ['linux'], roleFilter: ['server'] });
      const empty = await group({ orgId: t.p1.orgA }, 'Elsewhere only', [{ deviceId: t.devices.elsewhere, orgId: t.p1.orgA }]);
      await assign(await policy({ orgId: t.p1.orgA }, 'Group elsewhere'), 'device_group', empty);
      const caller = await partnerUser(t.p1.id);
      const list = await applied(caller, t.p1.siteA1);
      expect(byName(list, 'Partner routers')).toMatchObject({ matchingDevices: 0, roleFilter: ['router'] });
      expect(byName(list, 'Group mac')).toBeUndefined();
      expect(byName(list, 'Group elsewhere')).toBeUndefined();
      expect(byName(list, 'Group linux servers')?.matchingDevices).toBe(1);

      const bare = await createSite({ orgId: t.p1.orgA });
      const atBare = await applied(caller, bare.id);
      expect(atBare.deviceCount).toBe(0);
      expect(names(atBare).sort()).toEqual(['Organization windows', 'Partner baseline', 'Partner on organization', 'Partner routers']);
      expect(atBare.rows.every((row) => row.matchingDevices === 0)).toBe(true);
    });

    runDb('parity: every partner, organization and group policy that wins a feature on a device here is in the list', async () => {
      const t = await seed();
      await assign(await policy({ orgId: t.p1.orgA }, 'Group warranty', { features: ['warranty'] }), 'device_group', t.groups.org, { osFilter: ['linux'] });
      await assign(await policy({ partnerId: t.p1.id }, 'Partner warranty', { features: ['warranty'] }), 'partner', t.p1.id);
      const caller = await partnerUser(t.p1.id);
      const listed = new Set((await applied(caller, t.p1.siteA1)).rows.map((row) => `${row.level}:${row.policy.id}`));
      const winners = new Set<string>();
      for (const deviceId of [t.devices.win, t.devices.linuxServer, t.devices.mac]) {
        const response = await caller('GET', `/configuration-policies/effective/${deviceId}`);
        expect(response.status).toBe(200);
        const { features } = await response.json() as { features: Record<string, { sourceLevel: string; sourcePolicyId: string }> };
        for (const feature of Object.values(features)) {
          if (['partner', 'organization', 'device_group'].includes(feature.sourceLevel)) winners.add(`${feature.sourceLevel}:${feature.sourcePolicyId}`);
        }
      }
      expect(new Set([...winners].map((key) => key.split(':')[0]))).toEqual(new Set(['partner', 'device_group']));
      expect([...winners].filter((key) => !listed.has(key))).toEqual([]);
    });
  });

  describe('counts', () => {
    interface LinkFixture {
      orgId: string; siteId: string; groupId: string;
      cases: Array<{ name: string; row: { level: 'partner' | 'organization' | 'device_group'; inGroup: boolean; roleFilter: string[] | null; osFilter: string[] | null }; conditions: unknown[] }>;
    }
    const links = JSON.parse(readFileSync(
      fileURLToPath(new URL('../../../../../packages/shared/src/fixtures/site-applied-policy-links.json', import.meta.url)), 'utf8',
    )) as LinkFixture;

    // `siteLinks.test.ts` (web) proves each case's link parses to this query.
    runDb('each count equals the total of the device list its link opens', async () => {
      const t = await seed();
      await insertDevices([
        { orgId: t.p1.orgA, siteId: t.p1.siteA1, osType: 'linux', deviceRole: 'nas' },
        { orgId: t.p1.orgA, siteId: t.p1.siteA1, osType: 'windows', deviceRole: 'server' },
      ]);
      for (const [index, { row }] of links.cases.entries()) {
        const target = row.level === 'partner' ? t.p1.id : row.level === 'organization' ? t.p1.orgA : t.groups.org;
        const id = await policy(row.level === 'partner' ? { partnerId: t.p1.id } : { orgId: t.p1.orgA }, `Case ${index}`);
        await assign(id, row.level, target, { roleFilter: row.roleFilter ?? undefined, osFilter: row.osFilter ?? undefined });
      }
      const totals: number[] = [];
      for (const caller of [await partnerUser(t.p1.id), await orgUser(t.p1.id, t.p1.orgA)]) {
        const list = await applied(caller, t.p1.siteA1);
        totals.length = 0;
        for (const [index, { name, row, conditions }] of links.cases.entries()) {
          const listed = byName(list, `Case ${index}`)!;
          expect(listed, name).toMatchObject({ level: row.level, roleFilter: row.roleFilter, osFilter: row.osFilter });
          const real = JSON.parse(JSON.stringify(conditions).replaceAll(links.groupId, t.groups.org)) as unknown[];
          const response = await caller('POST', '/devices/query', {
            scope: { orgIds: [t.p1.orgA] },
            class: 'agent',
            filter: { operator: 'AND', conditions: [{ field: 'siteId', operator: 'equals', value: t.p1.siteA1 }, ...real] },
            page: 1,
            pageSize: 50,
          });
          expect(response.status, name).toBe(200);
          const { pagination } = await response.json() as { pagination: { total: number } };
          expect(listed.matchingDevices, name).toBe(pagination.total);
          totals.push(pagination.total);
        }
        expect(list.deviceCount).toBe(5);
      }
      // Not vacuous: each case selects a different, non-empty part of the site.
      expect(totals).toEqual([5, 2, 3, 2, 1]);
    });

    runDb('the same statements for 1 assigned group and for 50', async () => {
      const t = await seedTwoPartners();
      const [device] = await insertDevices([{ orgId: t.p1.orgA, siteId: t.p1.siteA1 }]);
      const addGroups = async (from: number, to: number) => {
        for (let n = from; n < to; n++) {
          const id = await group({ orgId: t.p1.orgA }, `Group ${n}`, [{ deviceId: device!, orgId: t.p1.orgA }]);
          await assign(await policy({ orgId: t.p1.orgA }, `Policy ${n}`), 'device_group', id);
        }
      };
      const caller = await orgUser(t.p1.id, t.p1.orgA);
      const record = async () => {
        await applied(caller, t.p1.siteA1); // warm the caches the auth middleware fills
        recorder.statements.length = 0;
        recorder.recording = true;
        try {
          const list = await applied(caller, t.p1.siteA1);
          return { rows: list.rows.length, statements: recorder.statements.map((q) => q.replace(/\$\d+(, \$\d+)*/g, '$n')) };
        } finally {
          recorder.recording = false;
        }
      };
      await addGroups(0, 1);
      const one = await record();
      await addGroups(1, 50);
      const fifty = await record();
      expect([one.rows, fifty.rows]).toEqual([1, 50]);
      expect(one.statements.filter((q) => /device_group_memberships/.test(q)).length).toBeGreaterThan(0);
      expect(fifty.statements).toEqual(one.statements);
    });
  });

  describe('the time limit', () => {
    // The read rule of an organization user's policies also reads devices and memberships.
    for (const [table, who] of [['devices', 'partner'], ['device_group_memberships', 'partner'], ['device_group_memberships', 'organization']] as const) {
      runDb(`a read that runs over it answers 503, not a failed request (${table}, ${who} user)`, async () => {
        const t = await seed();
        const caller = who === 'partner' ? await partnerUser(t.p1.id) : await orgUser(t.p1.id, t.p1.orgA);
        await applied(caller, t.p1.siteA1);
        const response = await getTestDb().transaction(async (tx) => {
          await tx.execute(sql.raw(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`));
          return caller('GET', `/orgs/sites/${t.p1.siteA1}/applied-policies`);
        });
        expect(response.status).toBe(503);
        expect(await response.json()).toMatchObject({ code: ERROR_CODES.LIST_QUERY_TIMEOUT });
        expect((await applied(caller, t.p1.siteA1)).rows).toHaveLength(EVERY_ROW.length);
      }, 30_000);
    }
  });
});
