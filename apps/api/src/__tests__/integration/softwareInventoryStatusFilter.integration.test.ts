/**
 * Real bearer/PostgreSQL coverage for the policy status on GET
 * /software-inventory: the badge and the `?policyStatus=` filter read one SQL
 * CTE, so they always agree; `total` counts the filtered titles; the order has
 * a key tie-breaker, so equal device counts page without repeats or gaps; and
 * each row carries `allowedRequired`. Requests use the production auth
 * middleware and the unprivileged application role; fixture writes use the
 * privileged integration connection.
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import { getTestDb } from './setup';
import {
  assignUserToOrganization,
  createDevice,
  createRole,
  createSite,
  createUser,
  grantRolePermissions,
  setupTestEnvironment,
  type TestEnvironment,
} from './db-utils';
import { organizationUsers, softwareInventory, softwarePolicies } from '../../db/schema';
import { softwareInventoryRoutes } from '../../routes/softwareInventory';
import { clearPermissionCache } from '../../services/permissions';
import { createAccessToken } from '../../services/jwt';

const runDb = it.runIf(!!process.env.DATABASE_URL);

const DEVICES_READ = [{ resource: 'devices', action: 'read' }];

function app(): Hono {
  const instance = new Hono();
  instance.route('/software-inventory', softwareInventoryRoutes);
  return instance;
}

async function setSiteCeiling(env: TestEnvironment, siteIds: string[] | null): Promise<void> {
  await getTestDb()
    .update(organizationUsers)
    .set({ siteIds })
    .where(and(
      eq(organizationUsers.userId, env.user.id),
      eq(organizationUsers.orgId, env.organization.id),
    ));
  await clearPermissionCache(env.user.id);
}

type ListRow = {
  name: string;
  vendor: string | null;
  deviceCount: number;
  policyStatus: 'no_policy' | 'allowed' | 'blocked' | 'audit';
  allowedRequired: boolean;
};
type ListBody = { data: ListRow[]; pagination: { total: number; limit: number; offset: number } };

function get(token: string, query: string) {
  return app().request(`/software-inventory?${query}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
}

async function list(token: string, query: string): Promise<ListBody> {
  const res = await get(token, query);
  expect(res.status, await res.clone().text()).toBe(200);
  return await res.json() as ListBody;
}

type Rule = { name: string; vendor?: string; permittedOnly?: boolean; minVersion?: string; maxVersion?: string; catalogId?: string; literalName?: boolean };

async function insertPolicy(owner: { orgId: string } | { partnerId: string }, mode: 'allowlist' | 'blocklist' | 'audit', rules: Rule[], opposite: Rule[] = []) {
  await getTestDb().insert(softwarePolicies).values({
    ...('orgId' in owner ? { orgId: owner.orgId } : { partnerId: owner.partnerId }),
    name: `status filter ${mode} ${randomUUID().slice(0, 8)}`,
    mode,
    rules: { software: rules, ...(opposite.length > 0 ? { [mode === 'allowlist' ? 'denied' : 'approved']: opposite } : {}) },
  });
}

async function installTitles(orgId: string, deviceId: string, titles: Array<{ name: string; vendor?: string | null }>) {
  await getTestDb().insert(softwareInventory).values(
    titles.map((title) => ({ orgId, deviceId, name: title.name, vendor: title.vendor ?? null, version: '1.0' })),
  );
}

/** An organization-scope token for a fresh user in `env`'s organization. */
async function orgToken(env: TestEnvironment): Promise<string> {
  const user = await createUser({
    partnerId: env.partner.id,
    orgId: env.organization.id,
    email: `status-filter-org-${randomUUID().slice(0, 8)}@example.test`,
  });
  const role = await createRole({ scope: 'organization', orgId: env.organization.id, partnerId: env.partner.id });
  await grantRolePermissions(role.id, DEVICES_READ);
  await assignUserToOrganization(user.id, env.organization.id, role.id);
  return createAccessToken({
    sub: user.id,
    email: user.email,
    roleId: role.id,
    orgId: env.organization.id,
    partnerId: env.partner.id,
    scope: 'organization',
    mfa: false,
    aep: 1,
    mep: 1,
    sid: randomUUID(),
  });
}

describe('software inventory policy status in SQL — real bearer/PostgreSQL', () => {
  runDb('a title on a blocklist and an allowlist reads blocked in the badge and in the filter', async () => {
    const env = await setupTestEnvironment({ scope: 'organization', rolePermissions: DEVICES_READ });
    const suffix = randomUUID().slice(0, 8);
    const device = await createDevice({ orgId: env.organization.id, siteId: env.site.id });
    const dual = `dual-${suffix}`;
    await installTitles(env.organization.id, device.id, [{ name: dual, vendor: 'Acme' }]);
    // The key is case-insensitive on both name and vendor.
    await insertPolicy({ orgId: env.organization.id }, 'allowlist', [{ name: dual, vendor: 'Acme' }]);
    await insertPolicy({ orgId: env.organization.id }, 'blocklist', [{ name: dual.toUpperCase(), vendor: 'ACME' }]);
    // Malformed rule lists contribute nothing and break nothing.
    await getTestDb().insert(softwarePolicies).values([
      { orgId: env.organization.id, name: `bad-a-${suffix}`, mode: 'allowlist', rules: { software: 'nope' } as never },
      { orgId: env.organization.id, name: `bad-b-${suffix}`, mode: 'allowlist', rules: { software: [42, { name: 7 }, null] } as never },
    ]);

    const all = await list(env.token, `search=${suffix}`);
    expect(all.data.map((row) => [row.name, row.policyStatus])).toEqual([[dual, 'blocked']]);
    expect(all.data[0]!.allowedRequired).toBe(false);

    const blocked = await list(env.token, `search=${suffix}&policyStatus=blocked`);
    expect(blocked.data.map((row) => row.name)).toEqual([dual]);
    expect(blocked.pagination.total).toBe(1);

    const allowed = await list(env.token, `search=${suffix}&policyStatus=allowed`);
    expect(allowed.data).toEqual([]);
    expect(allowed.pagination.total).toBe(0);
  });

  runDb('total equals the filtered rows', async () => {
    const env = await setupTestEnvironment({ scope: 'organization', rolePermissions: DEVICES_READ });
    const suffix = randomUUID().slice(0, 8);
    const device = await createDevice({ orgId: env.organization.id, siteId: env.site.id });
    const names = {
      allowed: `allowed-${suffix}`,
      blocked: `blocked-${suffix}`,
      audit: `audit-${suffix}`,
      none1: `none-1-${suffix}`,
      none2: `none-2-${suffix}`,
    };
    await installTitles(env.organization.id, device.id, Object.values(names).map((name) => ({ name })));
    await insertPolicy({ orgId: env.organization.id }, 'allowlist', [{ name: names.allowed }]);
    await insertPolicy({ orgId: env.organization.id }, 'blocklist', [{ name: names.blocked }]);
    await insertPolicy({ orgId: env.organization.id }, 'audit', [{ name: names.audit }]);

    const filtered = await list(env.token, `search=${suffix}&policyStatus=no_policy&policyStatus=audit&sortBy=name&sortOrder=asc`);
    expect(filtered.data.map((row) => row.name)).toEqual([names.audit, names.none1, names.none2]);
    expect(filtered.pagination.total).toBe(3);

    // A page smaller than the match still counts every filtered title.
    const firstOnly = await list(env.token, `search=${suffix}&policyStatus=no_policy&policyStatus=audit&limit=1`);
    expect(firstOnly.data).toHaveLength(1);
    expect(firstOnly.pagination.total).toBe(3);

    const unfiltered = await list(env.token, `search=${suffix}`);
    expect(unfiltered.pagination.total).toBe(5);

    expect((await get(env.token, `search=${suffix}&policyStatus=banned`)).status).toBe(400);
  });

  runDb('60 titles with equal device counts appear exactly once across pages 1 and 2 at size 50', async () => {
    const env = await setupTestEnvironment({ scope: 'organization', rolePermissions: DEVICES_READ });
    const suffix = randomUUID().slice(0, 8);
    const device = await createDevice({ orgId: env.organization.id, siteId: env.site.id });
    const names = Array.from({ length: 60 }, (_, index) => `page-${suffix}-${String(index).padStart(2, '0')}`);
    await installTitles(env.organization.id, device.id, names.map((name) => ({ name })));

    for (const sortOrder of ['desc', 'asc'] as const) {
      const page1 = await list(env.token, `search=${suffix}&sortBy=deviceCount&sortOrder=${sortOrder}&limit=50&offset=0`);
      const page2 = await list(env.token, `search=${suffix}&sortBy=deviceCount&sortOrder=${sortOrder}&limit=50&offset=50`);
      expect(page1.data).toHaveLength(50);
      expect(page2.data).toHaveLength(10);
      expect(page1.pagination.total).toBe(60);
      const seen = [...page1.data, ...page2.data].map((row) => row.name);
      expect(new Set(seen).size).toBe(60);
      expect([...seen].sort()).toEqual(names);
    }
  });

  runDb('a partner-wide blocklist shows for partner scope and not for an org token', async () => {
    const env = await setupTestEnvironment({ scope: 'partner', rolePermissions: DEVICES_READ });
    const suffix = randomUUID().slice(0, 8);
    const device = await createDevice({ orgId: env.organization.id, siteId: env.site.id });
    const title = `partner-wide-${suffix}`;
    await installTitles(env.organization.id, device.id, [{ name: title }]);
    await insertPolicy({ partnerId: env.partner.id }, 'blocklist', [{ name: title }]);

    const partner = await list(env.token, `search=${suffix}`);
    expect(partner.data.map((row) => [row.name, row.policyStatus])).toEqual([[title, 'blocked']]);
    const partnerBlocked = await list(env.token, `search=${suffix}&policyStatus=blocked`);
    expect(partnerBlocked.pagination.total).toBe(1);

    const token = await orgToken(env);
    const org = await list(token, `search=${suffix}`);
    expect(org.data.map((row) => [row.name, row.policyStatus])).toEqual([[title, 'no_policy']]);
    const orgBlocked = await list(token, `search=${suffix}&policyStatus=blocked`);
    expect(orgBlocked.data).toEqual([]);
    expect(orgBlocked.pagination.total).toBe(0);
    const orgNoPolicy = await list(token, `search=${suffix}&policyStatus=no_policy`);
    expect(orgNoPolicy.data.map((row) => row.name)).toEqual([title]);
  });

  runDb("a site-restricted user's filter counts only allowed sites", async () => {
    const env = await setupTestEnvironment({ scope: 'organization', rolePermissions: DEVICES_READ });
    const suffix = randomUUID().slice(0, 8);
    const siteB = await createSite({ orgId: env.organization.id, name: `Status filter site B ${suffix}` });
    const deviceA = await createDevice({ orgId: env.organization.id, siteId: env.site.id });
    const deviceB = await createDevice({ orgId: env.organization.id, siteId: siteB.id });
    const onA = `blocked-a-${suffix}`;
    const onB = `blocked-b-${suffix}`;
    await installTitles(env.organization.id, deviceA.id, [{ name: onA }]);
    await installTitles(env.organization.id, deviceB.id, [{ name: onB }]);
    await insertPolicy({ orgId: env.organization.id }, 'blocklist', [{ name: onA }, { name: onB }]);

    const unrestricted = await list(env.token, `search=${suffix}&policyStatus=blocked`);
    expect(unrestricted.pagination.total).toBe(2);

    await setSiteCeiling(env, [env.site.id]);
    const restricted = await list(env.token, `search=${suffix}&policyStatus=blocked`);
    expect(restricted.data.map((row) => row.name)).toEqual([onA]);
    expect(restricted.pagination.total).toBe(1);

    await setSiteCeiling(env, []);
    const none = await list(env.token, `search=${suffix}&policyStatus=blocked`);
    expect(none.data).toEqual([]);
    expect(none.pagination.total).toBe(0);
  });

  runDb('allowedRequired is true for a rule without permittedOnly and false for one with permittedOnly true', async () => {
    const env = await setupTestEnvironment({ scope: 'organization', rolePermissions: DEVICES_READ });
    const suffix = randomUUID().slice(0, 8);
    const device = await createDevice({ orgId: env.organization.id, siteId: env.site.id });
    const required = `required-${suffix}`;
    const permitted = `permitted-${suffix}`;
    const both = `both-${suffix}`;
    const audited = `audited-${suffix}`;
    await installTitles(env.organization.id, device.id, [required, permitted, both, audited].map((name) => ({ name })));
    await insertPolicy({ orgId: env.organization.id }, 'allowlist', [
      { name: required },
      { name: permitted, permittedOnly: true },
      { name: both, permittedOnly: true },
    ]);
    // A second allowlist names `both` without permittedOnly: one required rule is enough.
    await insertPolicy({ orgId: env.organization.id }, 'allowlist', [{ name: both }]);
    await insertPolicy({ orgId: env.organization.id }, 'audit', [{ name: audited }]);

    const body = await list(env.token, `search=${suffix}`);
    const byName = new Map(body.data.map((row) => [row.name, row]));
    expect(byName.get(required)).toMatchObject({ policyStatus: 'allowed', allowedRequired: true });
    expect(byName.get(permitted)).toMatchObject({ policyStatus: 'allowed', allowedRequired: false });
    expect(byName.get(both)).toMatchObject({ policyStatus: 'allowed', allowedRequired: true });
    expect(byName.get(audited)).toMatchObject({ policyStatus: 'audit', allowedRequired: false });
  });

  /** The status of each title in the list, in its count and filter, and in "all matching". */
  async function statuses(env: TestEnvironment, suffix: string) {
    const all = await list(env.token, `search=${suffix}&sortBy=name&sortOrder=asc`);
    const byName = Object.fromEntries(all.data.map((row) => [`${row.name}${row.vendor ? `|${row.vendor}` : ''}`, row.policyStatus]));
    for (const status of ['blocked', 'allowed', 'audit', 'no_policy'] as const) {
      const expected = all.data.filter((row) => row.policyStatus === status).map((row) => [row.name, row.vendor]);
      const filtered = await list(env.token, `search=${suffix}&policyStatus=${status}&sortBy=name&sortOrder=asc`);
      expect(filtered.data.map((row) => [row.name, row.vendor]), status).toEqual(expected);
      expect(filtered.data.every((row) => row.policyStatus === status)).toBe(true);
      expect(filtered.pagination.total, status).toBe(expected.length);
      const res = await app().request('/software-inventory/query/targets', {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.token}`, 'Content-Type': 'application/json' },
        // Clear counts a title that no default list holds as already applied, so the two together are all matches.
        body: JSON.stringify({ query: { orgId: env.organization.id, search: suffix, policyStatus: [status] }, excluded: [], action: 'clear' }),
      });
      expect(res.status, await res.clone().text()).toBe(200);
      const targets = await res.json() as { eligibleCount: number; skipped: { alreadyApplied?: number } };
      expect(targets.eligibleCount + (targets.skipped.alreadyApplied ?? 0), status).toBe(expected.length);
    }
    return byName;
  }

  runDb('denied reads blocked, approved reads allowed', async () => {
    const env = await setupTestEnvironment({ scope: 'organization', rolePermissions: DEVICES_READ });
    const s = randomUUID().slice(0, 8);
    const device = await createDevice({ orgId: env.organization.id, siteId: env.site.id });
    await installTitles(env.organization.id, device.id, ['denied', 'approved', 'both', 'never', 'required'].map((name) => ({ name: `${name}-${s}` })));
    await insertPolicy({ orgId: env.organization.id }, 'allowlist', [{ name: `required-${s}` }], [{ name: `DENIED-${s}` }]);
    await insertPolicy({ orgId: env.organization.id }, 'blocklist', [{ name: `both-${s}` }], [{ name: `approved-${s}` }, { name: `both-${s}` }]);
    // A list that the mode of the policy does not have says nothing.
    await getTestDb().insert(softwarePolicies).values([
      { orgId: env.organization.id, name: `odd-a-${s}`, mode: 'allowlist', rules: { software: [], approved: [{ name: `never-${s}` }] } },
      { orgId: env.organization.id, name: `odd-b-${s}`, mode: 'blocklist', rules: { software: [], denied: [{ name: `never-${s}` }] } },
    ]);
    expect(await statuses(env, s)).toEqual({
      [`denied-${s}`]: 'blocked', [`approved-${s}`]: 'allowed', [`both-${s}`]: 'blocked', [`never-${s}`]: 'no_policy', [`required-${s}`]: 'allowed',
    });
    const row = (await list(env.token, `search=approved-${s}`)).data[0];
    expect(row?.allowedRequired).toBe(false);
  });

  runDb('a wider denial (a wildcard, or no vendor) makes the row blocked', async () => {
    const env = await setupTestEnvironment({ scope: 'organization', rolePermissions: DEVICES_READ });
    const s = randomUUID().slice(0, 8);
    const device = await createDevice({ orgId: env.organization.id, siteId: env.site.id });
    await installTitles(env.organization.id, device.id, [
      { name: `${s} wild one`, vendor: 'Acme' }, { name: `${s} Wild two` },
      { name: `${s} plain`, vendor: 'Acme' }, { name: `${s} plain`, vendor: 'Other' },
      { name: `${s} vendor 1`, vendor: 'ACME' }, { name: `${s} vendor 2`, vendor: 'Other' },
      { name: `${s} star*`, vendor: 'Acme' }, { name: `${s} starred`, vendor: 'Acme' },
      { name: `${s} 100% done` }, { name: `${s} 1000 done` }, { name: `${s} free` },
    ]);
    const { organization: { id: orgId } } = env;
    // The approval of the exact title does not lift the wider denial.
    await insertPolicy({ orgId }, 'blocklist', [
      { name: `${s} WILD*` }, { name: `${s} plain` }, { name: `${s} vendor*`, vendor: ' acme ' }, { name: ` ${s} star*`, literalName: true },
    ], [{ name: `${s} wild one`, vendor: 'Acme' }]);
    await insertPolicy({ orgId }, 'allowlist', [{ name: `${s} plain`, vendor: 'Acme' }, { name: `${s} free` }], [{ name: `${s} 100%*done` }]);
    // A switched-off list denies nothing.
    await getTestDb().insert(softwarePolicies).values({ orgId, name: `off-${s}`, mode: 'blocklist', isActive: false, rules: { software: [{ name: `${s}*` }] } });
    expect(await statuses(env, s)).toEqual({
      [`${s} wild one|Acme`]: 'blocked', [`${s} Wild two`]: 'blocked',
      [`${s} plain|Acme`]: 'blocked', [`${s} plain|Other`]: 'blocked',
      [`${s} vendor 1|ACME`]: 'blocked', [`${s} vendor 2|Other`]: 'no_policy',
      [`${s} star*|Acme`]: 'blocked', [`${s} starred|Acme`]: 'no_policy',
      [`${s} 100% done`]: 'blocked', [`${s} 1000 done`]: 'no_policy', [`${s} free`]: 'allowed',
    });
  });

  runDb('a versioned rule reads as today', async () => {
    const env = await setupTestEnvironment({ scope: 'organization', rolePermissions: DEVICES_READ });
    const s = randomUUID().slice(0, 8);
    const device = await createDevice({ orgId: env.organization.id, siteId: env.site.id });
    await installTitles(env.organization.id, device.id, [
      { name: `${s} exact`, vendor: 'Acme' }, { name: `${s} other`, vendor: 'Acme' }, { name: `${s} wild one` }, { name: `${s} allowed` },
    ]);
    const catalogId = randomUUID();
    await insertPolicy({ orgId: env.organization.id }, 'blocklist', [
      { name: `${s} exact`, vendor: 'Acme', minVersion: '2.0' },
      // In some versions only, or one catalog item: not a denial of the whole row.
      { name: `${s} other`, maxVersion: '0.5' }, { name: `${s} wild*`, minVersion: '9.0' }, { name: `${s}*`, catalogId },
    ]);
    await insertPolicy({ orgId: env.organization.id }, 'allowlist', [{ name: `${s} allowed`, minVersion: '1.0' }]);
    expect(await statuses(env, s)).toEqual({
      [`${s} exact|Acme`]: 'blocked', [`${s} other|Acme`]: 'no_policy', [`${s} wild one`]: 'no_policy', [`${s} allowed`]: 'allowed',
    });
  });

  runDb("a wider denial of another organization, or of the other partner, never marks a row", async () => {
    const env = await setupTestEnvironment({ scope: 'organization', rolePermissions: DEVICES_READ });
    const other = await setupTestEnvironment({ scope: 'organization', rolePermissions: DEVICES_READ });
    const s = randomUUID().slice(0, 8);
    const device = await createDevice({ orgId: env.organization.id, siteId: env.site.id });
    await installTitles(env.organization.id, device.id, [{ name: `${s} app`, vendor: 'Acme' }]);
    await insertPolicy({ orgId: other.organization.id }, 'blocklist', [{ name: '*' }]);
    await insertPolicy({ partnerId: other.partner.id }, 'blocklist', [{ name: '*' }]);
    expect(await statuses(env, s)).toEqual({ [`${s} app|Acme`]: 'no_policy' });
  });

  describe('the order and the pages, against a plain computation of the same rows', () => {
    const STATUSES = ['no_policy', 'allowed', 'blocked', 'audit'] as const;
    const COLUMNS = ['name', 'vendor', 'deviceCount', 'lastSeen'] as const;
    type Expected = ListRow & { lastSeen: number };

    /** 24 titles on up to 4 devices, with equal names, vendors, counts and dates among them, and rules of every kind. */
    async function seedTitles() {
      const env = await setupTestEnvironment({ scope: 'organization', rolePermissions: DEVICES_READ });
      const orgId = env.organization.id;
      const deviceIds: string[] = [];
      for (let i = 0; i < 4; i += 1) deviceIds.push((await createDevice({ orgId, siteId: env.site.id })).id);
      const statusOf = (i: number) => STATUSES[i % 4]!;
      const titles = Array.from({ length: 24 }, (_, i) => ({
        // Two vendors for each name, so the name alone does not order them.
        name: `title ${String(Math.floor(i / 8)).padStart(2, '0')} ${statusOf(i)}`,
        vendor: i % 8 < 4 ? `vendor ${i % 3}` : `vendor ${3 + (i % 2)}`,
        deviceCount: 1 + (i % 3),
        lastSeen: Date.UTC(2026, 0, 1 + (i % 5)),
        policyStatus: statusOf(i),
        allowedRequired: statusOf(i) === 'allowed' && i % 8 < 4,
      })) satisfies Expected[];
      await getTestDb().insert(softwareInventory).values(titles.flatMap((title) =>
        deviceIds.slice(0, title.deviceCount).map((deviceId) => ({
          orgId, deviceId, name: title.name, vendor: title.vendor, version: '1.0', lastSeen: new Date(title.lastSeen),
        }))));
      const rules = (status: ListRow['policyStatus']) => titles.filter((title) => title.policyStatus === status)
        .map(({ name, vendor, allowedRequired }) => ({ name, vendor, ...(status === 'allowed' && !allowedRequired ? { permittedOnly: true } : {}) }));
      await insertPolicy({ orgId }, 'allowlist', rules('allowed'));
      await insertPolicy({ orgId }, 'audit', rules('audit'));
      // The denials: half by their own rule, half by a wildcard.
      await insertPolicy({ orgId }, 'blocklist', [...rules('blocked').slice(0, 3), { name: 'title * blocked' }]);
      return { env, titles };
    }

    const compare = (a: string | number, b: string | number) => (a < b ? -1 : a > b ? 1 : 0);
    const keysOf = (rows: Array<{ name: string; vendor: string | null }>) => rows.map((row) => `${row.name} | ${row.vendor}`);

    runDb('every filter, sorted by every column in both directions', async () => {
      const { env, titles } = await seedTitles();
      const filters: Array<{ query: string; keep: (title: Expected) => boolean }> = [
        { query: '', keep: () => true },
        ...STATUSES.map((status) => ({ query: `&policyStatus=${status}`, keep: (title: Expected) => title.policyStatus === status })),
        { query: '&policyStatus=blocked&policyStatus=no_policy', keep: (title) => ['blocked', 'no_policy'].includes(title.policyStatus) },
        { query: '&search=title%2001', keep: (title) => title.name.includes('title 01') },
        { query: '&vendor=vendor%203', keep: (title) => title.vendor === 'vendor 3' },
        { query: '&policyStatus=blocked&vendor=vendor%203', keep: (title) => title.policyStatus === 'blocked' && title.vendor === 'vendor 3' },
      ];
      for (const { query, keep } of filters) {
        for (const column of COLUMNS) {
          for (const direction of ['asc', 'desc'] as const) {
            const expected = titles.filter(keep).sort((a, b) => (direction === 'asc' ? 1 : -1)
              * (compare(a[column]!, b[column]!) || compare(a.name, b.name) || compare(a.vendor!, b.vendor!)));
            const pages: ListRow[] = [];
            for (let offset = 0; offset < Math.max(expected.length, 1); offset += 7) {
              const body = await list(env.token, `sortBy=${column}&sortOrder=${direction}&limit=7&offset=${offset}${query}`);
              expect(body.pagination).toEqual({ total: expected.length, limit: 7, offset });
              expect(body.data).toHaveLength(Math.min(7, expected.length - offset));
              pages.push(...body.data);
            }
            const what = `${query || 'no filter'} by ${column} ${direction}`;
            expect(keysOf(pages), what).toEqual(keysOf(expected));
            const facts = (rows: ListRow[]) => rows.map(({ deviceCount, policyStatus, allowedRequired }) => ({ deviceCount, policyStatus, allowedRequired }));
            expect(facts(pages), what).toEqual(facts(expected));
          }
        }
      }
    });
  });
});
