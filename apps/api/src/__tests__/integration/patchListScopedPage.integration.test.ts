/**
 * GET /patches for organization- and partner-scope callers resolves the
 * caller's visible rows once per request (routes/patches/list.ts
 * `loadScopedCatalogPage`): one grouped read of the catalog rows a device in
 * the caller's device scope reported, then one read of the page's values.
 *
 * This pins, against real Postgres as the app role with RLS on:
 *   - which rows each caller sees: a partner user (two organizations), an
 *     organization user, a site-restricted user, and ?orgId= narrowing; never
 *     another partner's rows, never a row only a Quick Support device reported;
 *   - the count, the per-source counts and the page walk;
 *   - that every per-row value equals the one GET /patches/:id returns for the
 *     same caller, which reads them through the correlated catalog-row
 *     fragments, including "latest report" ties, a curated row and the
 *     `feature`-wins category rule.
 *
 * Prerequisites:
 *   pnpm test-stack up
 * Run:
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/patchListScopedPage.integration.test.ts
 */
import './setup';

import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { getTestDb } from './setup';
import { devicePatches, devices, organizationUsers, patches, thirdPartyPackageCatalog } from '../../db/schema';
import { createAccessToken } from '../../services/jwt';
import { clearPermissionCache } from '../../services/permissions';
import {
  assignUserToOrganization,
  createDevice,
  createIntegrationTestClient,
  createOrganization,
  createRole,
  createSite,
  createUser,
  grantRolePermissions,
} from './db-utils';
import { buildUserApp } from './patchPerTenantFixtures';

type Row = {
  id: string;
  title: string;
  vendor: string | null;
  packageId: string | null;
  version: string | null;
  releaseDate: string | null;
  description: string | null;
  requiresReboot: boolean;
  severity: string;
  category: string | null;
  source: string;
};
type ListBody = { data: Row[]; counts: Record<string, number>; pagination: { page: number; limit: number; total: number } };

const VALUE_KEYS = ['title', 'vendor', 'packageId', 'version', 'releaseDate', 'description', 'requiresReboot', 'severity', 'category'] as const;

async function fixture() {
  const app = buildUserApp();
  const partnerClient = await createIntegrationTestClient(app, { scope: 'partner' });
  const otherPartner = await createIntegrationTestClient(app, { scope: 'partner' });
  const { partner, organization: orgA, site: siteA1 } = partnerClient.env;
  const siteA2 = await createSite({ orgId: orgA.id });
  const orgB = await createOrganization({ partnerId: partner.id });
  const siteB = await createSite({ orgId: orgB.id });
  const orgC = otherPartner.env.organization;

  const dA1 = await createDevice({ orgId: orgA.id, siteId: siteA1.id });
  const dA2 = await createDevice({ orgId: orgA.id, siteId: siteA2.id });
  const dB = await createDevice({ orgId: orgB.id, siteId: siteB.id });
  const dC = await createDevice({ orgId: orgC.id, siteId: otherPartner.env.site.id });
  const dEph = await createDevice({ orgId: orgA.id, siteId: siteA1.id });
  await getTestDb().update(devices).set({ isEphemeral: true }).where(eq(devices.id, dEph.id));

  // An organization user of org A, and a second one restricted to site A1.
  const orgUserToken = async (siteIds: string[] | null) => {
    const user = await createUser({ partnerId: partner.id, orgId: orgA.id, email: `pl-${randomUUID()}@example.test` });
    const role = await createRole({ scope: 'organization', orgId: orgA.id, partnerId: partner.id });
    await grantRolePermissions(role!.id, [{ resource: '*', action: '*' }]);
    await assignUserToOrganization(user.id, orgA.id, role!.id);
    if (siteIds) {
      await getTestDb().update(organizationUsers).set({ siteIds }).where(eq(organizationUsers.userId, user.id));
      await clearPermissionCache(user.id);
    }
    return createAccessToken({
      sub: user.id, email: user.email, roleId: role!.id, orgId: orgA.id, partnerId: partner.id,
      scope: 'organization', mfa: false, aep: 1, mep: 1, sid: randomUUID(),
    });
  };
  const orgToken = await orgUserToken(null);
  const siteToken = await orgUserToken([siteA1.id]);

  const tag = randomUUID().slice(0, 8);
  const [curated] = await getTestDb().insert(thirdPartyPackageCatalog).values({
    source: 'third_party', packageId: `Curated.App.${tag}`, vendor: 'Curated Vendor', friendlyName: `Curated App ${tag}`,
  }).returning({ id: thirdPartyPackageCatalog.id });
  const patch = async (name: string, values: Partial<typeof patches.$inferInsert> = {}) => {
    const [row] = await getTestDb().insert(patches).values({
      source: 'microsoft', externalId: `${name}-${tag}`, title: `Shared ${name}`, severity: 'unknown',
      requiresReboot: false, version: '1.0', packageId: `shared.${name}`, ...values,
    }).returning({ id: patches.id });
    return row!.id;
  };
  const p = {
    shared: await patch('shared'),
    siteA2Only: await patch('siteA2Only', { source: 'linux' }),
    orgBOnly: await patch('orgBOnly', { source: 'third_party', severity: 'important', category: 'application' }),
    otherPartnerOnly: await patch('otherPartnerOnly'),
    ephemeralOnly: await patch('ephemeralOnly'),
    ties: await patch('ties', { source: 'apple' }),
    curated: await patch('curated', { source: 'third_party', curatedCatalogId: curated!.id, title: 'Stale shared title', vendor: 'Stale vendor' }),
    feature: await patch('feature', { source: 'apple', category: 'security' }),
    unreported: await patch('unreported'),
  };

  const at = (iso: string | null) => (iso ? new Date(iso) : null);
  const report = async (device: { id: string }, orgId: string, patchId: string, values: Partial<typeof devicePatches.$inferInsert>) => {
    await getTestDb().insert(devicePatches).values({ deviceId: device.id, orgId, patchId, status: 'pending', ...values });
  };
  // shared: A1 and B report different values; the other partner's device and
  // the Quick Support device report the most recent ones, which no caller of
  // this partner may read.
  await report(dA1, orgA.id, p.shared, {
    lastCheckedAt: at('2026-11-01T00:00:00Z'), reportedTitle: 'A1 title', reportedVendor: 'A1 vendor', reportedPackageId: 'a1.pkg',
    availableVersion: '2.1', reportedReleaseDate: '2026-10-01', reportedDescription: 'A1 notes', reportedRequiresReboot: false,
    reportedSeverity: 'moderate', reportedCategory: 'security',
  });
  await report(dB, orgB.id, p.shared, {
    lastCheckedAt: at('2026-11-02T00:00:00Z'), reportedTitle: 'B title', reportedVendor: null, reportedPackageId: 'b.pkg',
    availableVersion: null, reportedReleaseDate: null, reportedDescription: 'B notes', reportedRequiresReboot: true,
    reportedSeverity: 'critical', reportedCategory: 'driver',
  });
  for (const [device, orgId] of [[dC, orgC.id], [dEph, orgA.id]] as const) {
    await report(device, orgId, p.shared, {
      lastCheckedAt: at('2030-01-01T00:00:00Z'), reportedTitle: 'Foreign title', reportedVendor: 'Foreign vendor',
      reportedPackageId: 'foreign.pkg', availableVersion: '9.9', reportedReleaseDate: '2030-01-01', reportedDescription: 'Foreign notes',
      reportedRequiresReboot: true, reportedSeverity: 'critical', reportedCategory: 'feature',
    });
  }
  await report(dA2, orgA.id, p.siteA2Only, { lastCheckedAt: at('2026-11-03T00:00:00Z'), reportedTitle: 'A2 only' });
  await report(dB, orgB.id, p.orgBOnly, { lastCheckedAt: at('2026-11-03T00:00:00Z'), reportedVendor: 'B vendor' });
  await report(dC, orgC.id, p.otherPartnerOnly, { lastCheckedAt: at('2026-11-03T00:00:00Z') });
  await report(dEph, orgA.id, p.ephemeralOnly, { lastCheckedAt: at('2026-11-03T00:00:00Z') });
  // ties: same last_checked_at (the higher device_patches.id wins), and one
  // row with none (sorts last).
  await report(dA1, orgA.id, p.ties, { lastCheckedAt: at('2026-11-05T00:00:00Z'), reportedTitle: 'Tie one', reportedDescription: 'Tie one notes' });
  await report(dA2, orgA.id, p.ties, { lastCheckedAt: at('2026-11-05T00:00:00Z'), reportedTitle: 'Tie two', reportedDescription: 'Tie two notes' });
  await report(dB, orgB.id, p.ties, { lastCheckedAt: null, reportedTitle: 'Never checked', reportedVendor: 'Unchecked vendor' });
  // curated: the device's title and vendor are ignored for the catalog entry's.
  await report(dA1, orgA.id, p.curated, { lastCheckedAt: at('2026-11-06T00:00:00Z'), reportedTitle: 'Device title', reportedVendor: 'Device vendor', availableVersion: '3.0' });
  // feature: the newest report says security, an older one ' Feature '.
  await report(dA1, orgA.id, p.feature, { lastCheckedAt: at('2026-11-07T00:00:00Z'), reportedCategory: 'security' });
  await report(dA2, orgA.id, p.feature, { lastCheckedAt: at('2026-11-01T00:00:00Z'), reportedCategory: ' Feature ' });

  const get = async (token: string, path: string): Promise<Response> =>
    app.request(path, { headers: { Authorization: `Bearer ${token}` } });
  return { app, get, p, orgA, orgB, tokens: { partner: partnerClient.token, org: orgToken, site: siteToken, other: otherPartner.token } };
}

async function list(get: (token: string, path: string) => Promise<Response>, token: string, qs = 'limit=200'): Promise<ListBody> {
  const res = await get(token, `/patches?${qs}`);
  expect(res.status).toBe(200);
  return (await res.json()) as ListBody;
}

describe('GET /patches resolves the caller\'s visible rows once', () => {
  it('lists exactly the rows a device in each caller\'s scope reported', async () => {
    const { get, p, orgB, tokens } = await fixture();
    const ids = async (token: string, qs?: string) => (await list(get, token, qs)).data.map((row) => row.id).sort();
    const sorted = (xs: string[]) => [...xs].sort();

    expect(await ids(tokens.partner)).toEqual(sorted([p.shared, p.siteA2Only, p.orgBOnly, p.ties, p.curated, p.feature]));
    expect(await ids(tokens.org)).toEqual(sorted([p.shared, p.siteA2Only, p.ties, p.curated, p.feature]));
    expect(await ids(tokens.site)).toEqual(sorted([p.shared, p.ties, p.curated, p.feature]));
    expect(await ids(tokens.partner, `limit=200&orgId=${orgB.id}`)).toEqual(sorted([p.shared, p.orgBOnly, p.ties]));
    // The other partner sees only its own device's rows.
    expect(await ids(tokens.other)).toEqual(sorted([p.shared, p.otherPartnerOnly]));
  });

  it('counts, totals and pages only the visible rows', async () => {
    const { get, tokens } = await fixture();
    const all = await list(get, tokens.partner);
    expect(all.pagination.total).toBe(6);
    expect(all.counts).toEqual({ microsoft: 1, apple: 2, linux: 1, third_party: 2, custom: 0 });

    const apple = await list(get, tokens.partner, 'limit=200&source=apple');
    expect(apple.pagination.total).toBe(2);
    expect(apple.data.every((row) => row.source === 'apple')).toBe(true);
    expect(apple.counts).toEqual(all.counts);

    const critical = await list(get, tokens.partner, 'limit=200&severity=critical');
    expect(critical.data.map((row) => row.severity)).toEqual(critical.data.map(() => 'critical'));
    expect(critical.pagination.total).toBe(critical.data.length);
    expect(Object.values(critical.counts).reduce((a, b) => a + b, 0)).toBe(critical.data.length);

    // A walk of pages of 2, in title order, enumerates every row once.
    const byTitle = await list(get, tokens.partner, 'limit=200&sortBy=title');
    const walked: string[] = [];
    for (let page = 1; page <= 3; page++) {
      const body = await list(get, tokens.partner, `limit=2&page=${page}&sortBy=title`);
      expect(body.pagination.total).toBe(6);
      walked.push(...body.data.map((row) => row.id));
    }
    expect(walked).toEqual(byTitle.data.map((row) => row.id));
    const titles = byTitle.data.map((row) => row.title);
    expect(titles).toEqual([...titles].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
  });

  it('shows each caller only its own devices\' values, the same values GET /patches/:id shows', async () => {
    const { get, p, tokens } = await fixture();
    for (const [who, token] of Object.entries({ partner: tokens.partner, org: tokens.org, site: tokens.site })) {
      const rows = (await list(get, token)).data;
      expect(rows.length, who).toBeGreaterThan(0);
      for (const row of rows) {
        const res = await get(token, `/patches/${row.id}`);
        expect(res.status, `${who} ${row.id}`).toBe(200);
        const detail = (await res.json()) as Record<string, unknown>;
        for (const key of VALUE_KEYS) expect(row[key], `${who} ${row.id} ${key}`).toEqual(detail[key]);
      }
    }

    const partnerRows = new Map((await list(get, tokens.partner)).data.map((row) => [row.id, row]));
    const orgRows = new Map((await list(get, tokens.org)).data.map((row) => [row.id, row]));
    // Latest report among the caller's devices; never the other partner's or
    // the Quick Support device's newer report.
    expect(partnerRows.get(p.shared)).toMatchObject({
      title: 'B title', vendor: 'A1 vendor', packageId: 'b.pkg', version: '2.1', releaseDate: '2026-10-01',
      description: 'B notes', requiresReboot: true, severity: 'critical', category: 'driver',
    });
    expect(orgRows.get(p.shared)).toMatchObject({
      title: 'A1 title', vendor: 'A1 vendor', packageId: 'a1.pkg', version: '2.1', releaseDate: '2026-10-01',
      description: 'A1 notes', requiresReboot: false, severity: 'moderate', category: 'security',
    });
    // A tie on last_checked_at goes to the higher device_patches.id; a row
    // never checked sorts last, so its vendor is read only because no other
    // row has one.
    const tieRows = (await getTestDb().select({ id: devicePatches.id, title: devicePatches.reportedTitle, checked: devicePatches.lastCheckedAt })
      .from(devicePatches).where(eq(devicePatches.patchId, p.ties)))
      .filter((r) => r.checked !== null)
      .sort((a, b) => (a.id < b.id ? 1 : -1));
    expect(partnerRows.get(p.ties)?.title).toBe(tieRows[0]!.title);
    expect(partnerRows.get(p.ties)?.vendor).toBe('Unchecked vendor');
    // Curated: the catalog entry's title and vendor, the device's version.
    expect(partnerRows.get(p.curated)).toMatchObject({ vendor: 'Curated Vendor', version: '3.0' });
    expect(partnerRows.get(p.curated)?.title).toMatch(/^Curated App /);
    // An older ' Feature ' report wins over a newer 'security' one.
    expect(orgRows.get(p.feature)?.category).toBe('feature');
  });
});
