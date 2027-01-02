import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import {
  softwareInstallMethodRoutes,
  installMethodBodySchema,
  WINGET_PACKAGE_ID_RE,
  BREW_PACKAGE_NAME_RE,
  validatePackageIdForKind,
} from './softwareInstallMethods';
import { db } from '../db';
import { writeRouteAudit } from '../services/auditEvents';
import { authMiddleware } from '../middleware/auth';

// Chain-friendly mock builder for Drizzle query builder patterns (mirrors the
// `selectResult` helper in software.test.ts). A single self-referential proxy
// resolves regardless of chain depth — `.from().where()`, `.values().returning()`,
// etc. all terminate at the same `p`, so `.then` is the only special case.
function chainMock(terminalValue: any): any {
  const p: any = new Proxy(() => p, {
    get: (_t, prop) => (prop === 'then' ? (resolve: any) => resolve(terminalValue) : () => p),
  });
  return p;
}

vi.mock('../db', () => ({
  runOutsideDbContext: vi.fn((fn: any) => fn()),
  withDbTransaction: (fn: () => Promise<unknown>) => fn(),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: {
    // The package lock before a write (lockSoftwareCatalogForWrite).
    execute: vi.fn(async () => [{ id: 'locked' }]),
    select: vi.fn(() => chainMock([])),
    insert: vi.fn(() => chainMock([])),
    update: vi.fn(() => chainMock([])),
    delete: vi.fn(() => chainMock(undefined)),
    transaction: vi.fn(async (fn: any) => fn({ insert: vi.fn(() => chainMock([])) })),
  }
}));

vi.mock('../db/schema', () => ({
  softwareCatalog: { id: 'id', orgId: 'org_id', name: 'name', integrationProvider: 'integration_provider' },
  softwareInstallMethods: {
    id: 'im_id',
    catalogId: 'im_catalog_id',
    platform: 'im_platform',
    kind: 'im_kind',
    packageId: 'im_package_id',
    enabled: 'im_enabled',
    createdAt: 'im_created_at',
  },
}));

const { permissionGate, mfaGate } = vi.hoisted(() => ({
  permissionGate: { deny: false, missing: new Set<string>() },
  mfaGate: { deny: false },
}));

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', {
      user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
      userId: 'user-123',
      scope: 'organization',
      orgId: 'org-123',
      partnerId: null,
    });
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn((resource: string, action: string) => async (c: any, next: any) => {
    if (permissionGate.deny || permissionGate.missing.has(`${resource}:${action}`)) {
      return c.json({ error: 'Permission denied' }, 403);
    }
    return next();
  }),
  requireMfa: vi.fn(() => async (c: any, next: any) => {
    if (mfaGate.deny) return c.json({ error: 'MFA required' }, 403);
    return next();
  }),
}));

vi.mock('../services/auditEvents', () => ({
  writeRouteAudit: vi.fn(),
}));

const CATALOG_ID = '11111111-1111-4111-8111-111111111111';
const METHOD_ID = '22222222-2222-4222-8222-222222222222';

function ownedCatalogItem(overrides: Record<string, unknown> = {}) {
  return {
    id: CATALOG_ID,
    orgId: 'org-123',
    name: 'Some App',
    integrationProvider: null,
    ...overrides,
  };
}

/**
 * The shape drizzle-orm/postgres-js actually throws: a DrizzleQueryError whose
 * OWN `.code` is undefined, wrapping the postgres-js PostgresError on `.cause`.
 * A flat `{ code }` fixture passes against a broken top-level `err.code` check
 * and proves nothing (issue #3881), so every SQLSTATE mapping is exercised
 * through this builder as well as the flat one below.
 */
function drizzleWrapped(code: string, message: string, extra: Record<string, unknown> = {}) {
  const pgError = Object.assign(new Error(message), { code, severity: 'ERROR', ...extra });
  // NB: no `name` override — the real DrizzleQueryError never sets `this.name`,
  // so a genuine instance reports `name === 'Error'`. Keeping the fixture
  // faithful here matters: it is the whole point of this builder.
  const wrapper = Object.assign(new Error('Failed query: insert into "software_install_methods" ...'), {
    cause: pgError,
  });
  return wrapper;
}

/** Raw postgres-js shape (no Drizzle wrapper) — still must map. */
function flatPgError(code: string, message: string, extra: Record<string, unknown> = {}) {
  return Object.assign(new Error(message), { code, severity: 'ERROR', ...extra });
}

const SQLSTATE_SHAPES = [
  ['DrizzleQueryError-wrapped (real driver shape)', drizzleWrapped] as const,
  ['flat postgres-js error', flatPgError] as const,
];

function installedMethod(overrides: Record<string, unknown> = {}) {
  return {
    id: METHOD_ID,
    catalogId: CATALOG_ID,
    platform: 'windows',
    kind: 'winget',
    packageId: 'Vendor.App',
    enabled: true,
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

describe('softwareInstallMethodRoutes', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    permissionGate.deny = false;
    mfaGate.deny = false;
    app = new Hono();
    // No extra auth-setting middleware needed here: softwareInstallMethodRoutes
    // applies its own `use('*', authMiddleware)` (mocked above), which already
    // sets `auth` on every request.
    app.route('/software', softwareInstallMethodRoutes);
  });

  describe('validatePackageIdForKind', () => {
    it('accepts a normal winget package id', () => {
      expect(validatePackageIdForKind('winget', 'Vendor.App')).toBeNull();
    });
    it('rejects a malformed winget package id', () => {
      expect(validatePackageIdForKind('winget', 'bad id;rm')).not.toBeNull();
    });
    it('rejects a malformed brew name', () => {
      expect(validatePackageIdForKind('homebrew_cask', '../evil')).not.toBeNull();
    });
    it('rejects overly long package ids', () => {
      expect(validatePackageIdForKind('winget', 'a'.repeat(300))).not.toBeNull();
    });
  });

  describe('installMethodBodySchema', () => {
    it('rejects kind/platform mismatch (winget + macos)', () => {
      const result = installMethodBodySchema.safeParse({ platform: 'macos', kind: 'winget', packageId: 'Vendor.App' });
      expect(result.success).toBe(false);
    });
  });

  describe('POST /software/catalog/:id/install-methods', () => {
    it('creates a winget method on an owned catalog item', async () => {
      vi.mocked(db.select).mockReturnValueOnce(chainMock([ownedCatalogItem()]) as any);
      vi.mocked(db.insert).mockReturnValueOnce(chainMock([installedMethod()]) as any);

      const res = await app.request(`/software/catalog/${CATALOG_ID}/install-methods`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ platform: 'windows', kind: 'winget', packageId: 'Vendor.App' }),
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.data).toMatchObject({ id: METHOD_ID });
      expect(db.insert).toHaveBeenCalled();
      expect(writeRouteAudit).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: 'software.install_method.create', resourceId: METHOD_ID }),
      );
    });

    it('rejects kind/platform mismatch (winget + macos)', async () => {
      // No db.select mock needed: zValidator's superRefine rejects before the
      // handler (and thus loadOwnedCatalogItem) ever runs.

      const res = await app.request(`/software/catalog/${CATALOG_ID}/install-methods`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ platform: 'macos', kind: 'winget', packageId: 'Vendor.App' }),
      });

      expect(res.status).toBe(400);
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('rejects malformed winget packageId ("bad id;rm")', async () => {
      const res = await app.request(`/software/catalog/${CATALOG_ID}/install-methods`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ platform: 'windows', kind: 'winget', packageId: 'bad id;rm' }),
      });

      expect(res.status).toBe(400);
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('rejects malformed brew name ("../evil")', async () => {
      const res = await app.request(`/software/catalog/${CATALOG_ID}/install-methods`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ platform: 'macos', kind: 'homebrew_cask', packageId: '../evil' }),
      });

      expect(res.status).toBe(400);
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('404s when the catalog item is not visible/owned', async () => {
      vi.mocked(db.select).mockReturnValueOnce(chainMock([]) as any);

      const res = await app.request(`/software/catalog/${CATALOG_ID}/install-methods`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ platform: 'windows', kind: 'winget', packageId: 'Vendor.App' }),
      });

      expect(res.status).toBe(404);
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('rejects methods on built-in items (integrationProvider set)', async () => {
      vi.mocked(db.select).mockReturnValueOnce(chainMock([ownedCatalogItem({ integrationProvider: 'ninite' })]) as any);

      const res = await app.request(`/software/catalog/${CATALOG_ID}/install-methods`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ platform: 'windows', kind: 'winget', packageId: 'Vendor.App' }),
      });

      expect(res.status).toBe(400);
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('rejects methods on Breeze built-in packages (builtinPackageKey set, #6958)', async () => {
      vi.mocked(db.select).mockReturnValueOnce(
        chainMock([ownedCatalogItem({ builtinPackageKey: 'controld_windows' })]) as any,
      );

      const res = await app.request(`/software/catalog/${CATALOG_ID}/install-methods`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ platform: 'windows', kind: 'winget', packageId: 'Vendor.App' }),
      });

      expect(res.status).toBe(400);
      expect(db.insert).not.toHaveBeenCalled();
    });

    async function postDuplicate() {
      return app.request(`/software/catalog/${CATALOG_ID}/install-methods`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ platform: 'windows', kind: 'winget', packageId: 'Vendor.App' }),
      });
    }

    it.each(SQLSTATE_SHAPES)('maps unique-violation (23505) to 409 — %s', async (_label, build) => {
      vi.mocked(db.select).mockReturnValueOnce(chainMock([ownedCatalogItem()]) as any);
      vi.mocked(db.insert).mockImplementationOnce(() => {
        throw build('23505', 'duplicate key value violates unique constraint', {
          constraint_name: 'software_install_methods_catalog_platform_kind_uniq',
        });
      });

      const res = await postDuplicate();

      expect(res.status).toBe(409);
      const body = await res.json();
      expect(body.error).toMatch(/already exists/i);
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });

    it('does not swallow a non-unique-violation error as a 409', async () => {
      vi.mocked(db.select).mockReturnValueOnce(chainMock([ownedCatalogItem()]) as any);
      vi.mocked(db.insert).mockImplementationOnce(() => {
        throw drizzleWrapped('23502', 'null value in column "package_id" violates not-null constraint');
      });

      const res = await postDuplicate();

      expect(res.status).toBe(500);
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });
  });

  describe('PATCH /software/catalog/:id/install-methods/:methodId', () => {
    it('updates enabled/packageId', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce(chainMock([ownedCatalogItem()]) as any)
        .mockReturnValueOnce(chainMock([installedMethod()]) as any);
      vi.mocked(db.update).mockReturnValueOnce(chainMock([installedMethod({ enabled: false })]) as any);

      const res = await app.request(`/software/catalog/${CATALOG_ID}/install-methods/${METHOD_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ enabled: false }),
      });

      expect(res.status).toBe(200);
      expect(db.update).toHaveBeenCalled();
      expect(writeRouteAudit).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: 'software.install_method.update' }),
      );
    });

    it('validates packageId against the method kind on update', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce(chainMock([ownedCatalogItem()]) as any)
        .mockReturnValueOnce(chainMock([installedMethod({ kind: 'winget' })]) as any);

      const res = await app.request(`/software/catalog/${CATALOG_ID}/install-methods/${METHOD_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ packageId: 'bad id;rm' }),
      });

      expect(res.status).toBe(400);
      expect(db.update).not.toHaveBeenCalled();
    });

    it('rejects an empty PATCH body as a no-op', async () => {
      // No db.select mock needed: zValidator's refine rejects the empty body
      // before the handler (and thus loadOwnedCatalogItem) ever runs.
      const res = await app.request(`/software/catalog/${CATALOG_ID}/install-methods/${METHOD_ID}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({}),
      });

      expect(res.status).toBe(400);
      expect(db.update).not.toHaveBeenCalled();
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });
  });

  describe('DELETE /software/catalog/:id/install-methods/:methodId', () => {
    it('deletes and audits', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce(chainMock([ownedCatalogItem()]) as any)
        .mockReturnValueOnce(chainMock([installedMethod()]) as any);
      vi.mocked(db.delete).mockReturnValueOnce(chainMock(undefined) as any);

      const res = await app.request(`/software/catalog/${CATALOG_ID}/install-methods/${METHOD_ID}`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      expect(db.delete).toHaveBeenCalled();
      expect(writeRouteAudit).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: 'software.install_method.delete', resourceId: METHOD_ID }),
      );
    });

    function mockOwnedMethodLookup() {
      vi.mocked(db.select)
        .mockReturnValueOnce(chainMock([ownedCatalogItem()]) as any)
        .mockReturnValueOnce(chainMock([installedMethod()]) as any);
    }

    async function deleteMethod() {
      return app.request(`/software/catalog/${CATALOG_ID}/install-methods/${METHOD_ID}`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer token' },
      });
    }

    // 23001: Postgres 18's code for a RESTRICT foreign-key refusal (#11624).
    it.each(SQLSTATE_SHAPES.flatMap(([label, build]) => (['23503', '23001'] as const).map((code) => [`${code}, ${label}`, build, code] as const)))(
      'maps a referencing-deployment FK violation to 409 without auditing — %s',
      async (_label, build, code) => {
        mockOwnedMethodLookup();
        vi.mocked(db.delete).mockImplementationOnce(() => {
          throw build(code, 'update or delete on table violates foreign key constraint', {
            table_name: 'software_deployments',
            detail: 'Key (id)=(...) is still referenced from table "software_deployments".',
          });
        });

        const res = await deleteMethod();

        expect(res.status).toBe(409);
        const body = await res.json();
        expect(body.error).toMatch(/referenced by past deployments/i);
        expect(writeRouteAudit).not.toHaveBeenCalled();
      },
    );

    it('does not swallow a non-FK-violation error as a 409', async () => {
      mockOwnedMethodLookup();
      vi.mocked(db.delete).mockImplementationOnce(() => {
        throw drizzleWrapped('40P01', 'deadlock detected');
      });

      const res = await deleteMethod();

      expect(res.status).toBe(500);
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });
  });

  describe('GET /software/catalog/:id/install-methods', () => {
    it('lists methods for the item', async () => {
      vi.mocked(db.select)
        .mockReturnValueOnce(chainMock([ownedCatalogItem()]) as any)
        .mockReturnValueOnce(chainMock([installedMethod()]) as any);

      const res = await app.request(`/software/catalog/${CATALOG_ID}/install-methods`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(1);
    });
  });

  // #13183: a fleet deployment lists a partner-owned package's methods with no
  // organization selected, for a caller with access to every organization.
  describe('GET install-methods with no orgId (fleet deployments)', () => {
    const PARTNER_ID = '33333333-3333-4333-8333-333333333333';
    const OTHER_PARTNER_ID = '66666666-6666-4666-8666-666666666666';
    const ORG_A = '44444444-4444-4444-8444-444444444444';
    const ORG_B = '55555555-5555-4555-8555-555555555555';

    const setPartnerAuth = (partnerOrgAccess: 'all' | 'selected') => {
      vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
          userId: 'user-123',
          scope: 'partner',
          orgId: null,
          partnerId: PARTNER_ID,
          partnerOrgAccess,
          accessibleOrgIds: [ORG_A, ORG_B],
          canAccessOrg: (orgId: string) => [ORG_A, ORG_B].includes(orgId),
        });
        return next();
      });
    };
    const list = () => app.request(`/software/catalog/${CATALOG_ID}/install-methods`, {
      method: 'GET',
      headers: { Authorization: 'Bearer token' },
    });

    afterEach(() => {
      vi.mocked(db.select).mockReset().mockImplementation(() => chainMock([]));
    });

    it("a full-access partner caller with no orgId lists a partner-owned package's methods", async () => {
      setPartnerAuth('all');
      vi.mocked(db.select)
        .mockReturnValueOnce(chainMock([ownedCatalogItem({ orgId: null, partnerId: PARTNER_ID })]) as any)
        .mockReturnValueOnce(chainMock([installedMethod()]) as any);

      const res = await list();

      expect(res.status).toBe(200);
      expect((await res.json()).data).toEqual([expect.objectContaining({ id: METHOD_ID })]);
    });

    it('the same caller with no orgId and an org-owned package gets 400 as today', async () => {
      setPartnerAuth('all');
      vi.mocked(db.select).mockReturnValueOnce(chainMock([ownedCatalogItem({ orgId: ORG_A, partnerId: null })]) as any);

      const res = await list();

      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe('orgId is required for this scope');
      expect(db.select).toHaveBeenCalledTimes(1);
    });

    it('a selected-access partner with no orgId gets 400 as today, with no read', async () => {
      setPartnerAuth('selected');

      const res = await list();

      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe('orgId is required for this scope');
      expect(db.select).not.toHaveBeenCalled();
    });

    it("another partner's package is 404", async () => {
      setPartnerAuth('all');
      vi.mocked(db.select).mockReturnValueOnce(chainMock([ownedCatalogItem({ orgId: null, partnerId: OTHER_PARTNER_ID })]) as any);

      const res = await list();

      expect(res.status).toBe(404);
      expect(db.select).toHaveBeenCalledTimes(1);
    });

    it('an unknown package is 404', async () => {
      setPartnerAuth('all');

      const res = await list();

      expect(res.status).toBe(404);
    });
  });

  // Install-method writes apply the same ownership check as the package routes
  // (authorizeCatalogItemWrite, #12675): a partner-owned package is changed
  // only by a full-partner caller of its own partner.
  describe('install-method writes on a partner-owned package', () => {
    const PARTNER_ID = '33333333-3333-4333-8333-333333333333';
    const ORG_A = '44444444-4444-4444-8444-444444444444';
    const ORG_B = '55555555-5555-4555-8555-555555555555';

    const setAuth = (auth: Record<string, unknown>) => {
      vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
          userId: 'user-123',
          canAccessOrg: (orgId: string) => [ORG_A, ORG_B].includes(orgId),
          ...auth,
        });
        return next();
      });
    };
    const setPartnerAuth = (partnerOrgAccess: 'all' | 'selected') =>
      setAuth({
        scope: 'partner',
        orgId: null,
        partnerId: PARTNER_ID,
        partnerOrgAccess,
        accessibleOrgIds: [ORG_A, ORG_B],
      });

    const partnerOwned = () =>
      ownedCatalogItem({ orgId: null, partnerId: PARTNER_ID, builtinPackageKey: null });
    const orgOwned = () => ownedCatalogItem({ orgId: ORG_A, partnerId: null, builtinPackageKey: null });

    // Every write is primed to succeed, so only the ownership check can refuse.
    const mockLookups = (item: Record<string, unknown>, withMethod: boolean) => {
      const select = vi.mocked(db.select).mockReturnValueOnce(chainMock([item]) as any);
      if (withMethod) select.mockReturnValueOnce(chainMock([installedMethod()]) as any);
      vi.mocked(db.insert).mockReturnValueOnce(chainMock([installedMethod()]) as any);
      vi.mocked(db.update).mockReturnValueOnce(chainMock([installedMethod({ packageId: 'Other.App' })]) as any);
      vi.mocked(db.delete).mockReturnValueOnce(chainMock(undefined) as any);
    };

    const createMethod = () =>
      app.request(`/software/catalog/${CATALOG_ID}/install-methods?orgId=${ORG_A}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ platform: 'macos', kind: 'homebrew_cask', packageId: 'some-app' }),
      });
    const patchMethod = () =>
      app.request(`/software/catalog/${CATALOG_ID}/install-methods/${METHOD_ID}?orgId=${ORG_A}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ packageId: 'Other.App' }),
      });
    const deleteMethod = () =>
      app.request(`/software/catalog/${CATALOG_ID}/install-methods/${METHOD_ID}?orgId=${ORG_A}`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer token' },
      });

    // A refused request leaves the queued method lookup unconsumed; drop it so
    // it cannot leak into the next test.
    afterEach(() => {
      vi.mocked(db.select).mockReset().mockImplementation(() => chainMock([]));
      vi.mocked(db.insert).mockReset().mockImplementation(() => chainMock([]));
      vi.mocked(db.update).mockReset().mockImplementation(() => chainMock([]));
      vi.mocked(db.delete).mockReset().mockImplementation(() => chainMock(undefined));
    });

    const expectNoWrite = () => {
      expect(db.insert).not.toHaveBeenCalled();
      expect(db.update).not.toHaveBeenCalled();
      expect(db.delete).not.toHaveBeenCalled();
      expect(writeRouteAudit).not.toHaveBeenCalled();
    };

    it('POST refuses a partner caller with orgAccess selected', async () => {
      setPartnerAuth('selected');
      mockLookups(partnerOwned(), false);

      const res = await createMethod();

      expect(res.status).toBe(403);
      expect((await res.json()).error).toMatch(/full partner org access/);
      expectNoWrite();
    });

    it('PATCH refuses a partner caller with orgAccess selected, before the method is looked up', async () => {
      setPartnerAuth('selected');
      mockLookups(partnerOwned(), true);

      const res = await patchMethod();

      expect(res.status).toBe(403);
      expect((await res.json()).error).toMatch(/full partner org access/);
      expect(db.select).toHaveBeenCalledTimes(1);
      expectNoWrite();
    });

    it('DELETE refuses a partner caller with orgAccess selected, before the method is looked up', async () => {
      setPartnerAuth('selected');
      mockLookups(partnerOwned(), true);

      const res = await deleteMethod();

      expect(res.status).toBe(403);
      expect((await res.json()).error).toMatch(/full partner org access/);
      expect(db.select).toHaveBeenCalledTimes(1);
      expectNoWrite();
    });

    it.each([
      ['POST', createMethod, false],
      ['PATCH', patchMethod, true],
      ['DELETE', deleteMethod, true],
    ] as const)('%s refuses an organization-scoped token that carries the partnerId', async (_m, send, withMethod) => {
      setAuth({ scope: 'organization', orgId: ORG_A, partnerId: PARTNER_ID, accessibleOrgIds: [ORG_A] });
      mockLookups(partnerOwned(), withMethod);

      const res = await send();

      expect(res.status).toBe(404);
      expectNoWrite();
    });

    it.each([
      ['partner-owned package, full-partner caller', 'all', partnerOwned],
      ['org-owned package, partner caller with orgAccess selected', 'selected', orgOwned],
    ] as const)('POST still creates the method: %s', async (_label, access, item) => {
      setPartnerAuth(access);
      mockLookups(item(), false);

      const res = await createMethod();

      expect(res.status).toBe(201);
      expect(db.insert).toHaveBeenCalled();
    });

    it.each([
      ['partner-owned package, full-partner caller', 'all', partnerOwned],
      ['org-owned package, partner caller with orgAccess selected', 'selected', orgOwned],
    ] as const)('PATCH still updates the method: %s', async (_label, access, item) => {
      setPartnerAuth(access);
      mockLookups(item(), true);

      const res = await patchMethod();

      expect(res.status).toBe(200);
      expect(db.update).toHaveBeenCalled();
    });

    it.each([
      ['partner-owned package, full-partner caller', 'all', partnerOwned],
      ['org-owned package, partner caller with orgAccess selected', 'selected', orgOwned],
    ] as const)('DELETE still deletes the method: %s', async (_label, access, item) => {
      setPartnerAuth(access);
      mockLookups(item(), true);

      const res = await deleteMethod();

      expect(res.status).toBe(200);
      expect(db.delete).toHaveBeenCalled();
    });
  });

  describe('POST /software/catalog/import-package', () => {
    const importedCatalogRow = () => ({
      id: CATALOG_ID,
      orgId: 'org-123',
      name: 'New App',
      vendor: null,
      description: null,
      category: 'application',
      iconUrl: null,
      websiteUrl: null,
      integrationProvider: null,
    });

    const validMethodsPayload = [
      { platform: 'windows', kind: 'winget', packageId: 'Vendor.App' },
      { platform: 'macos', kind: 'homebrew_cask', packageId: 'vendor-app' },
    ];

    it('creates a catalog row + N method rows in one db.transaction', async () => {
      const catalogRow = importedCatalogRow();
      const methodRows = [
        installedMethod({ id: 'm-1', platform: 'windows', kind: 'winget', packageId: 'Vendor.App' }),
        installedMethod({ id: 'm-2', platform: 'macos', kind: 'homebrew_cask', packageId: 'vendor-app' }),
      ];
      const txInsert = vi.fn()
        .mockReturnValueOnce(chainMock([catalogRow]))
        .mockReturnValueOnce(chainMock(methodRows));
      vi.mocked(db.transaction).mockImplementationOnce(async (fn: any) => fn({ insert: txInsert }));

      const res = await app.request('/software/catalog/import-package', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'New App', methods: validMethodsPayload }),
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.data.catalogItem).toMatchObject({ id: CATALOG_ID, name: 'New App' });
      expect(body.data.methods).toHaveLength(2);
      expect(db.transaction).toHaveBeenCalled();
      expect(txInsert).toHaveBeenCalledTimes(2);
      expect(writeRouteAudit).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ action: 'software.catalog.import', resourceId: CATALOG_ID }),
      );
    });

    describe('ownership axis (#12675)', () => {
      const PARTNER_ID = '33333333-3333-4333-8333-333333333333';
      const ORG_A = '44444444-4444-4444-8444-444444444444';
      const ORG_B = '55555555-5555-4555-8555-555555555555';

      const setAuth = (auth: Record<string, unknown>) => {
        vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
          c.set('auth', {
            user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
            userId: 'user-123',
            ...auth,
          });
          return next();
        });
      };
      const setPartnerAuth = (partnerOrgAccess: 'all' | 'selected' | 'none') =>
        setAuth({
          scope: 'partner',
          orgId: null,
          partnerId: PARTNER_ID,
          partnerOrgAccess,
          accessibleOrgIds: [ORG_A, ORG_B],
        });

      /** Records what each insert of the import transaction was asked to write. */
      const captureInserts = () => {
        const written: unknown[] = [];
        vi.mocked(db.transaction).mockImplementationOnce(async (fn: any) =>
          fn({
            insert: () => ({
              values: (v: any) => {
                written.push(v);
                return {
                  returning: async () =>
                    Array.isArray(v) ? v.map((m, i) => ({ id: `m-${i}`, ...m })) : [{ id: CATALOG_ID, ...v }],
                };
              },
            }),
          }),
        );
        return written;
      };

      const importPackage = (body: Record<string, unknown>, query = '') =>
        app.request(`/software/catalog/import-package${query}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
          body: JSON.stringify({ name: 'New App', methods: validMethodsPayload, ...body }),
        });

      it('writes a partner-owned row for a full-partner caller with no organization selected', async () => {
        setPartnerAuth('all');
        const written = captureInserts();

        const res = await importPackage({ ownerScope: 'partner' });

        expect(res.status).toBe(201);
        expect(written[0]).toMatchObject({ orgId: null, partnerId: PARTNER_ID });
        expect(written[1]).toHaveLength(2);
        expect(writeRouteAudit).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ action: 'software.catalog.import', orgId: null, resourceId: CATALOG_ID }),
        );
      });

      it('ownerScope partner wins over an organization selected in the header and one in the body', async () => {
        setPartnerAuth('all');
        const written = captureInserts();

        const res = await importPackage({ ownerScope: 'partner', orgId: ORG_A }, `?orgId=${ORG_A}`);

        expect(res.status).toBe(201);
        expect(written[0]).toMatchObject({ orgId: null, partnerId: PARTNER_ID });
      });

      it.each(['selected', 'none'] as const)(
        'refuses a partner-wide import for a partner caller with orgAccess %s',
        async (access) => {
          setPartnerAuth(access);

          const res = await importPackage({ ownerScope: 'partner' });

          expect(res.status).toBe(403);
          expect((await res.json()).error).toMatch(/full partner org access/);
          expect(db.transaction).not.toHaveBeenCalled();
        },
      );

      it('refuses a partner-wide import for an org-scoped token that carries a partnerId', async () => {
        setAuth({ scope: 'organization', orgId: ORG_A, partnerId: PARTNER_ID, accessibleOrgIds: [ORG_A] });

        const res = await importPackage({ ownerScope: 'partner' });

        expect(res.status).toBe(403);
        expect((await res.json()).error).toMatch(/full partner org access/);
        expect(db.transaction).not.toHaveBeenCalled();
      });

      it('refuses a partner-wide import for system scope, which has no partner of its own', async () => {
        setAuth({ scope: 'system', orgId: null, partnerId: null, accessibleOrgIds: null });

        const res = await importPackage({ ownerScope: 'partner' });

        expect(res.status).toBe(403);
        expect(db.transaction).not.toHaveBeenCalled();
      });

      it('writes an org-owned row when ownerScope is organization', async () => {
        setPartnerAuth('all');
        const written = captureInserts();

        const res = await importPackage({ ownerScope: 'organization' }, `?orgId=${ORG_B}`);

        expect(res.status).toBe(201);
        expect(written[0]).toMatchObject({ orgId: ORG_B, partnerId: null });
      });

      it('still requires an organization when ownerScope is omitted in the All-organizations view', async () => {
        setPartnerAuth('all');

        const res = await importPackage({});

        expect(res.status).toBe(400);
        expect((await res.json()).error).toBe('orgId is required for this scope');
        expect(db.transaction).not.toHaveBeenCalled();
      });

      it('rejects an unknown ownerScope', async () => {
        setPartnerAuth('all');

        const res = await importPackage({ ownerScope: 'site' });

        expect(res.status).toBe(400);
        expect(db.transaction).not.toHaveBeenCalled();
      });
    });

    it('rejects duplicate platform+kind pairs in the body', async () => {
      const res = await app.request('/software/catalog/import-package', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          name: 'New App',
          methods: [
            { platform: 'windows', kind: 'winget', packageId: 'Vendor.App' },
            { platform: 'windows', kind: 'winget', packageId: 'Vendor.App2' },
          ],
        }),
      });

      expect(res.status).toBe(400);
      expect(db.transaction).not.toHaveBeenCalled();
    });

    it('rejects an empty methods array', async () => {
      const res = await app.request('/software/catalog/import-package', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'New App', methods: [] }),
      });

      expect(res.status).toBe(400);
      expect(db.transaction).not.toHaveBeenCalled();
    });

    it('reuses validatePackageIdForKind for method validation', async () => {
      const res = await app.request('/software/catalog/import-package', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          name: 'New App',
          methods: [{ platform: 'windows', kind: 'winget', packageId: 'bad id;rm' }],
        }),
      });

      expect(res.status).toBe(400);
      expect(db.transaction).not.toHaveBeenCalled();
    });

    it('rejects kind/platform mismatch within a method entry', async () => {
      const res = await app.request('/software/catalog/import-package', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          name: 'New App',
          methods: [{ platform: 'macos', kind: 'winget', packageId: 'Vendor.App' }],
        }),
      });

      expect(res.status).toBe(400);
      expect(db.transaction).not.toHaveBeenCalled();
    });
  });
});

// Sanity-check the exported regexes directly, since Tasks 3/4 import them.
describe('install-method writes change what armed auto-install runs', () => {
  // The auto-install resolver takes an enabled install method before the
  // latest version, so adding, editing or removing one needs devices:execute
  // and is refused for a site-restricted caller, as a version change is.
  let app: Hono;
  const SITE = '66666666-6666-4666-8666-666666666666';

  beforeEach(() => {
    vi.clearAllMocks();
    permissionGate.deny = false;
    permissionGate.missing = new Set();
    mfaGate.deny = false;
    app = new Hono();
    app.route('/software', softwareInstallMethodRoutes);
  });

  afterEach(() => {
    permissionGate.missing = new Set();
    vi.mocked(db.select).mockReset().mockImplementation(() => chainMock([]));
    vi.mocked(db.insert).mockReset().mockImplementation(() => chainMock([]));
    vi.mocked(db.update).mockReset().mockImplementation(() => chainMock([]));
    vi.mocked(db.delete).mockReset().mockImplementation(() => chainMock(undefined));
  });

  const siteRestricted = () => {
    vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
      c.set('auth', {
        user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
        userId: 'user-123',
        scope: 'organization',
        orgId: 'org-123',
        partnerId: null,
        allowedSiteIds: [SITE],
      });
      return next();
    });
  };
  const primeWrites = () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(chainMock([ownedCatalogItem()]) as any)
      .mockReturnValueOnce(chainMock([installedMethod()]) as any);
    vi.mocked(db.insert).mockReturnValueOnce(chainMock([installedMethod()]) as any);
    vi.mocked(db.update).mockReturnValueOnce(chainMock([installedMethod({ enabled: false })]) as any);
    vi.mocked(db.delete).mockReturnValueOnce(chainMock(undefined) as any);
  };
  const writes = {
    POST: () => app.request(`/software/catalog/${CATALOG_ID}/install-methods`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ platform: 'windows', kind: 'winget', packageId: 'Vendor.App' }),
    }),
    PATCH: () => app.request(`/software/catalog/${CATALOG_ID}/install-methods/${METHOD_ID}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify({ packageId: 'Other.App' }),
    }),
    DELETE: () => app.request(`/software/catalog/${CATALOG_ID}/install-methods/${METHOD_ID}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer token' },
    }),
  } as const;
  const expectNoWrite = () => {
    expect(db.insert).not.toHaveBeenCalled();
    expect(db.update).not.toHaveBeenCalled();
    expect(db.delete).not.toHaveBeenCalled();
    expect(writeRouteAudit).not.toHaveBeenCalled();
  };

  for (const method of ['POST', 'PATCH', 'DELETE'] as const) {
    it(`${method} without devices:execute is refused with no write`, async () => {
      permissionGate.missing = new Set(['devices:execute']);
      primeWrites();
      const res = await writes[method]();
      expect(res.status).toBe(403);
      expectNoWrite();
    });

    it(`${method} from a site-restricted caller is refused with no write`, async () => {
      siteRestricted();
      primeWrites();
      const res = await writes[method]();
      expect(res.status).toBe(403);
      expect((await res.json()).error).toMatch(/Site-restricted users/);
      expectNoWrite();
    });

    it(`${method} from an unrestricted caller holding devices:execute is written`, async () => {
      primeWrites();
      const res = await writes[method]();
      expect(res.status).toBe(method === 'POST' ? 201 : 200);
      expect(writeRouteAudit).toHaveBeenCalledTimes(1);
    });
  }

  it('reading install methods still needs only devices:read', async () => {
    permissionGate.missing = new Set(['devices:execute', 'devices:write']);
    vi.mocked(db.select)
      .mockReturnValueOnce(chainMock([ownedCatalogItem()]) as any)
      .mockReturnValueOnce(chainMock([installedMethod()]) as any);
    const res = await app.request(`/software/catalog/${CATALOG_ID}/install-methods`, {
      headers: { Authorization: 'Bearer token' },
    });
    expect(res.status).toBe(200);
  });
});

describe('exported regexes', () => {
  it('WINGET_PACKAGE_ID_RE matches typical winget ids', () => {
    expect(WINGET_PACKAGE_ID_RE.test('Microsoft.VisualStudioCode')).toBe(true);
    expect(WINGET_PACKAGE_ID_RE.test('bad id;rm')).toBe(false);
  });
  it('BREW_PACKAGE_NAME_RE matches typical brew names', () => {
    expect(BREW_PACKAGE_NAME_RE.test('google-chrome')).toBe(true);
    expect(BREW_PACKAGE_NAME_RE.test('../evil')).toBe(false);
  });
});
