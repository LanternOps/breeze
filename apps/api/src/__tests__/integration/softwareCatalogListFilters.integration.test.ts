/**
 * GET /software/catalog finds a package anywhere in the library (#14905):
 * search ignores case and takes `%`, `_` and `\` as text, and the source and
 * the offered categories come from every row, not from one page. The mocked
 * route tests ignore WHERE clauses, so this runs against real Postgres.
 */
import './setup';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

let activeOrg: { orgId: string; partnerId: string } | null = null;

vi.mock('../../middleware/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../middleware/auth')>();
  const { withDbAccessContext } = await import('../../db');
  return {
    ...actual,
    authMiddleware: (c: any, next: any) => {
      if (!activeOrg) return c.json({ error: 'Unauthorized' }, 401);
      c.set('auth', {
        scope: 'organization',
        partnerId: activeOrg.partnerId,
        orgId: activeOrg.orgId,
        accessibleOrgIds: [activeOrg.orgId],
        user: { id: null, email: 'integration@test' },
      });
      return withDbAccessContext({
        scope: 'organization',
        orgId: activeOrg.orgId,
        accessibleOrgIds: [activeOrg.orgId],
        accessiblePartnerIds: null,
        currentPartnerId: activeOrg.partnerId,
        userId: null,
      }, () => next());
    },
    requireScope: () => (_c: any, next: any) => next(),
    requirePermission: () => (_c: any, next: any) => next(),
    requireMfa: () => (_c: any, next: any) => next(),
  };
});

import { getTestDb } from './setup';
import { softwareCatalog, softwareInstallMethods, softwareVersions } from '../../db/schema';
import { softwareRoutes } from '../../routes/software';
import { createOrganization, createPartner } from './db-utils';

const runDb = it.runIf(!!process.env.DATABASE_URL);
let orgId: string;

async function seedPackage(name: string, extra: Partial<typeof softwareCatalog.$inferInsert> = {}): Promise<string> {
  const [row] = await getTestDb().insert(softwareCatalog)
    .values({ orgId, name, ...extra }).returning({ id: softwareCatalog.id });
  return row!.id;
}

async function get(path: string, params: Record<string, string>) {
  const app = new Hono();
  app.route('/software', softwareRoutes);
  const res = await app.request(`/software${path}?${new URLSearchParams({ orgId, ...params })}`);
  expect(res.status).toBe(200);
  const body = await res.json() as {
    data: Array<{ name: string }>;
    pagination?: { total: number };
    total?: number;
    categories?: string[];
  };
  return { ...body, names: body.data.map((row) => row.name) };
}

beforeEach(async () => {
  if (!process.env.DATABASE_URL) return;
  const partner = await createPartner();
  orgId = (await createOrganization({ partnerId: partner.id })).id;
  activeOrg = { orgId, partnerId: partner.id };
});

describe('software catalog search', () => {
  runDb('ignores upper and lower case in name, vendor and description, on both routes', async () => {
    await seedPackage('Mozilla Firefox');
    await seedPackage('Reader', { vendor: 'FIREFOX Labs' });
    await seedPackage('Zip', { description: 'for firefox users' });
    await seedPackage('Other');
    for (const path of ['/catalog', '/catalog/search']) {
      const found = await get(path, { q: 'fIREfox' });
      expect(found.names.sort(), path).toEqual(['Mozilla Firefox', 'Reader', 'Zip']);
      expect(found.pagination?.total ?? found.total, path).toBe(3);
    }
  });

  runDb('takes %, _ and \\ as the characters that were typed', async () => {
    await seedPackage('100% Tool');
    await seedPackage('snake_case');
    await seedPackage('back\\slash');
    await seedPackage('Plain');
    for (const path of ['/catalog', '/catalog/search']) {
      expect((await get(path, { q: '%' })).names, path).toEqual(['100% Tool']);
      expect((await get(path, { q: '_' })).names, path).toEqual(['snake_case']);
      expect((await get(path, { q: '\\' })).names, path).toEqual(['back\\slash']);
    }
  });
});

describe('software catalog source and categories', () => {
  runDb('finds the packages of one source; a disabled method is none', async () => {
    const winget = await seedPackage('By winget');
    const cask = await seedPackage('By cask');
    const formula = await seedPackage('By formula');
    const off = await seedPackage('Switched off');
    const installer = await seedPackage('By installer');
    await seedPackage('Nothing yet');
    await getTestDb().insert(softwareInstallMethods).values([
      { catalogId: winget, platform: 'windows', kind: 'winget', packageId: 'a.b' },
      { catalogId: cask, platform: 'macos', kind: 'homebrew_cask', packageId: 'c' },
      { catalogId: formula, platform: 'macos', kind: 'homebrew_formula', packageId: 'f' },
      { catalogId: off, platform: 'windows', kind: 'winget', packageId: 'x.y', enabled: false },
    ]);
    await getTestDb().insert(softwareVersions).values({ catalogId: installer, version: '1' });

    expect((await get('/catalog', { source: 'winget' })).names).toEqual(['By winget']);
    expect((await get('/catalog', { source: 'brew' })).names).toEqual(['By cask', 'By formula']);
    const page = await get('/catalog', { source: 'brew', limit: '1' });
    expect(page.names).toEqual(['By cask']);
    expect(page.pagination?.total).toBe(2);
    expect((await get('/catalog', { source: 'installer' })).names).toEqual(['By installer']);
  });

  runDb('offers every category of the library, whatever the page and the filter', async () => {
    await seedPackage('A', { category: 'browser' });
    await seedPackage('B', { category: 'application' });
    await seedPackage('C', { category: 'browser' });
    await seedPackage('D', { category: null });

    const page = await get('/catalog', { includeCategories: 'true', limit: '1', search: 'A', category: 'browser' });
    expect(page.names).toEqual(['A']);
    expect(page.categories).toEqual(['application', 'browser']);
    // The category an imported package gets can be filtered on like any other.
    expect((await get('/catalog', { category: 'application' })).names).toEqual(['B']);
    expect(await get('/catalog', {})).not.toHaveProperty('categories');
  });

  runDb('integrationsOnly gives the packages of integrations alone', async () => {
    await seedPackage('Plain');
    await seedPackage('EDR', { integrationProvider: 'huntress' });
    expect((await get('/catalog', { integrationsOnly: 'true' })).names).toEqual(['EDR']);
  });
});
