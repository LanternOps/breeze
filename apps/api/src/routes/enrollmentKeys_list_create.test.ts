import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

// `db.transaction` is mocked to invoke its callback with the SAME object, so a
// nested savepoint (used by the installer-usage aggregate, #2992) routes
// straight back to the `db.select` mocks these tests already configure.
const dbMock = vi.hoisted(() => {
  const m: Record<string, any> = {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
  };
  m.transaction = vi.fn(async (fn: (tx: unknown) => unknown) => fn(m));
  return m;
});

// The generic key mint routes refuse an org Breeze manages; these tests
// target ordinary orgs.
vi.mock('../services/unassignedPool/protectedOrg', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/unassignedPool/protectedOrg')>()),
  managedOrgRefusal: vi.fn(async () => null),
}));

vi.mock('../db', () => ({
  runOutsideDbContext: vi.fn((fn) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: dbMock,
}));

vi.mock('../db/schema', () => ({
  enrollmentKeys: {
    id: 'enrollmentKeys.id',
    orgId: 'enrollmentKeys.orgId',
    siteId: 'enrollmentKeys.siteId',
    name: 'enrollmentKeys.name',
    key: 'enrollmentKeys.key',
    maxUsage: 'enrollmentKeys.maxUsage',
    usageCount: 'enrollmentKeys.usageCount',
    expiresAt: 'enrollmentKeys.expiresAt',
    createdAt: 'enrollmentKeys.createdAt',
    createdBy: 'enrollmentKeys.createdBy',
  },
}));

vi.mock('../middleware/auth', async () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', {
      user: { id: 'user-1', email: 'test@example.com', name: 'Test User' },
      scope: 'organization',
      partnerId: null,
      orgId: 'org-111',
      accessibleOrgIds: ['org-111'],
      // Real hasSatisfiedMfa (imported actual below) reads this — an
      // MFA-satisfied session by default so the many pre-existing tests in
      // this file exercise the same "trusted caller" shape as before.
      token: { mfa: true },
      orgCondition: () => undefined,
      canAccessOrg: (id: string) => id === 'org-111',
    });
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => async (_c: any, next: any) => next()),
  requireMfa: vi.fn(() => async (_c: any, next: any) => next()),
  // Pull the production pure helper so the security-boundary tests cannot
  // pass against a stale test-only reimplementation of allowlist semantics.
  siteAccessCheck: (
    await vi.importActual<typeof import('../middleware/auth')>('../middleware/auth')
  ).siteAccessCheck,
  hasSatisfiedMfa: (
    await vi.importActual<typeof import('../middleware/auth')>('../middleware/auth')
  ).hasSatisfiedMfa,
}));

vi.mock('../services/auditService', () => ({
  createAuditLogAsync: vi.fn(),
}));

// Controls whether the caller resolves as holding organizations:write — the
// permission the list route requires to reveal an enrollment key's
// shortCode. Defaults to granted so the many pre-existing tests in this file
// (none of which assert on `shortCode`) are unaffected.
const { shortCodeVisibilityGate } = vi.hoisted(() => ({
  shortCodeVisibilityGate: { grantOrgsWrite: true },
}));

vi.mock('../services/permissions', () => ({
  PERMISSIONS: {
    ORGS_READ: { resource: 'orgs', action: 'read' },
    ORGS_WRITE: { resource: 'orgs', action: 'write' },
  },
  getUserPermissions: vi.fn(async () => ({
    permissions: shortCodeVisibilityGate.grantOrgsWrite
      ? ['orgs:read', 'orgs:write']
      : ['orgs:read'],
  })),
  hasPermission: (
    userPerms: { permissions: string[] },
    resource: string,
    action: string,
  ) =>
    userPerms.permissions.includes(`${resource}:${action}`) ||
    userPerms.permissions.includes('*:*'),
}));

vi.mock('../services/enrollmentKeySecurity', () => ({
  hashEnrollmentKey: vi.fn((key: string) => `hashed_${key}`),
  hashEnrollmentKeyCandidates: vi.fn((key: string) => [`hashed_${key}`]),
}));

vi.mock('../services/redis', () => ({
  getRedis: vi.fn(() => ({})),
}));

vi.mock('../services/rate-limit', () => ({
  rateLimiter: vi.fn(async () => ({ allowed: true, remaining: 10, resetAt: new Date() })),
}));

// Partner-cap enforcement (#2776 task 3.4, fix round 1). Mocked at the wiring
// level — see enrollmentKeys.test.ts's identically-named helper for
// rationale. None of the tests in this file exercise a partner-configured
// cap (that's covered in enrollmentKeys.test.ts's dedicated "partner cap
// enforcement" describe block); this permissive default just keeps every
// pre-existing test in this file — which predates the cap gate — passing.
const assertTtlWithinCapMock = vi.fn(
  async (_orgId: string, _ttlMinutes: number | undefined) => null as string | null,
);
// #9616: the no-expiry / no-maxUsage branch resolves the partner/org defaults.
// Default = nothing configured at partner/org level (product fallbacks only).
const getEnrollmentDefaultsForOrgMock = vi.fn(async (_orgId: string) => ({
  ttlMinutes: 43200,
  deviceCount: 50,
  maxTtlMinutes: 525600,
  ttlConfigured: false,
  deviceCountConfigured: false,
}));
// Non-default deployment TTL (stands in for ENROLLMENT_KEY_DEFAULT_TTL_MINUTES)
// so the env-fallback assertion discriminates from the 43200 product default.
vi.mock('../services/enrollmentKeyTtlDefault', () => ({
  getDefaultEnrollmentKeyTtlMinutes: () => 720,
}));
vi.mock('../services/enrollmentDefaults', () => ({
  assertTtlWithinCap: (...args: [string, number | undefined]) =>
    assertTtlWithinCapMock(...args),
  getEnrollmentDefaultsForOrg: (orgId: string) => getEnrollmentDefaultsForOrgMock(orgId),
}));

import { enrollmentKeyRoutes } from './enrollmentKeys';
import { db } from '../db';
import { createAuditLogAsync } from '../services/auditService';

const ORG_ID = 'org-111';
const KEY_ID = '11111111-1111-1111-1111-111111111111';

function makeEnrollmentKey(overrides: Record<string, any> = {}) {
  return {
    id: KEY_ID,
    orgId: ORG_ID,
    siteId: null,
    name: 'Test Key',
    key: 'hashed_abc123',
    maxUsage: 10,
    usageCount: 0,
    expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    createdAt: new Date(),
    createdBy: 'user-1',
    ...overrides,
  };
}

/** Mock for db.select().from().where() — resolves directly (count queries) */
function mockSelectFromWhere(rows: any[]) {
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockResolvedValue(rows),
    }),
  } as any);
}

/** Mock for db.select().from().where().limit() — single-row lookups. */
function mockSelectFromWhereLimit(rows: any[]) {
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        limit: vi.fn().mockResolvedValue(rows),
      }),
    }),
  } as any);
}

async function useOrganizationSiteScope(allowedSiteIds: string[] | undefined) {
  const { authMiddleware } = await import('../middleware/auth');
  vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
    c.set('auth', {
      user: { id: 'user-1', email: 'test@example.com', name: 'Test User' },
      scope: 'organization',
      partnerId: null,
      orgId: ORG_ID,
      accessibleOrgIds: [ORG_ID],
      orgCondition: () => undefined,
      canAccessOrg: (id: string) => id === ORG_ID,
      allowedSiteIds,
    });
    return next();
  });
}

/** Mock for db.select().from().where().orderBy().limit().offset() — paginated lists */
function mockSelectFromWhereOrderByLimitOffset(rows: any[]) {
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        orderBy: vi.fn().mockReturnValue({
          limit: vi.fn().mockReturnValue({
            offset: vi.fn().mockResolvedValue(rows),
          }),
        }),
      }),
    }),
  } as any);
}

/**
 * Mock for db.select().from().where().groupBy() — the batched installer
 * bootstrap-token aggregate the list/detail routes run after loading keys
 * (#2992). Rows are `{ parentEnrollmentKeyId, consumed, max, liveConsumed,
 * liveMax }` — the live pair being the same sums FILTERed to unexpired tokens
 * (#3039).
 */
function mockSelectFromWhereGroupBy(rows: any[]) {
  vi.mocked(db.select).mockReturnValueOnce({
    from: vi.fn().mockReturnValue({
      where: vi.fn().mockReturnValue({
        groupBy: vi.fn().mockResolvedValue(rows),
      }),
    }),
  } as any);
}

/** Mock for db.insert().values().returning() */
function mockInsertValuesReturning(rows: any[]) {
  vi.mocked(db.insert).mockReturnValueOnce({
    values: vi.fn().mockReturnValue({
      returning: vi.fn().mockResolvedValue(rows),
    }),
  } as any);
}

/**
 * Like mockInsertValuesReturning, but captures the exact payload the handler
 * passes to .values() so a test can assert on the server-computed expiresAt
 * directly — no reaching into vi mock internals, no conditionally-skipped
 * assertions (PR #739 review). Returns a getter for the captured row.
 */
function mockInsertCapture(rows: any[]): () => any {
  let captured: any;
  vi.mocked(db.insert).mockReturnValueOnce({
    values: vi.fn((v: any) => {
      captured = v;
      return { returning: vi.fn().mockResolvedValue(rows) };
    }),
  } as any);
  return () => captured;
}

// Server default when neither ttlMinutes nor expiresAt is supplied:
// DEFAULT_ENROLLMENT_KEY_TTL_MINUTES = envInt("ENROLLMENT_KEY_DEFAULT_TTL_MINUTES", 43200).
// The env var is unset in tests, so the literal 43200 (30 days) is the resolved value
// (the constant is captured at module import — a later env mutation cannot
// change it).
const DEFAULT_TTL_MINUTES = 720;

describe('enrollment key routes — list & create', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    // vi.clearAllMocks clears call history but NOT implementations — restore
    // the permissive default every test (mirrors the other route suites).
    assertTtlWithinCapMock.mockReset();
    assertTtlWithinCapMock.mockImplementation(async () => null);
    shortCodeVisibilityGate.grantOrgsWrite = true;
    app = new Hono();
    app.route('/enrollment-keys', enrollmentKeyRoutes);
  });

  // ============================================
  // GET / — List enrollment keys
  // ============================================
  describe('GET /enrollment-keys', () => {
    // ------------------------------------------------------------------
    // #2992 — installer capacity on the list rows.
    //
    // The Add-Device / guided-setup download paths mint NO child enrollment
    // key: the device count the operator chose lives on an
    // installer_bootstrap_tokens row, so the key row alone rendered "0 / 1"
    // for an installer built for X devices. The list route now reports that
    // token capacity alongside the key's own counters.
    // ------------------------------------------------------------------
    it('attaches installer bootstrap-token capacity to the matching key only', async () => {
      mockSelectFromWhere([{ count: 2 }]);
      mockSelectFromWhereOrderByLimitOffset([
        makeEnrollmentKey({ name: 'Installer parent' }),
        makeEnrollmentKey({ id: 'key-2', name: 'Plain key' }),
      ]);
      mockSelectFromWhereGroupBy([
        { parentEnrollmentKeyId: KEY_ID, consumed: 3, max: 7, liveConsumed: 3, liveMax: 7 },
      ]);

      const res = await app.request('/enrollment-keys', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      // One aggregate row must not fan out or reorder the page.
      expect(body.data).toHaveLength(2);
      expect(body.pagination.total).toBe(2);

      expect(body.data[0].installerTokens).toEqual({
        consumed: 3,
        max: 7,
        liveConsumed: 3,
        liveMax: 7,
      });
      // A key that never minted an installer reports null, so the UI keeps
      // showing its own usage_count — which IS claimed for short-link and
      // MCP-invite keys.
      expect(body.data[1].installerTokens).toBeNull();

      // The key's own budget is untouched: this is a read-side addition, and
      // max_usage stays an enforced enrollment budget, not a display label.
      expect(body.data[0].maxUsage).toBe(10);
      expect(body.data[0].usageCount).toBe(0);
    });

    // #7217 — Add Device mints keys with identical names; the bound site is
    // what tells them apart, so the list must select it.
    it('selects the bound site name for each row', async () => {
      mockSelectFromWhere([{ count: 1 }]);
      mockSelectFromWhereOrderByLimitOffset([
        makeEnrollmentKey({ siteName: 'Branch Office' }),
      ]);
      mockSelectFromWhereGroupBy([]);

      const res = await app.request('/enrollment-keys', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      // The page query (second select) carries an explicit siteName column.
      const pageSelection = vi.mocked(db.select).mock.calls[1]?.[0] as
        | Record<string, unknown>
        | undefined;
      expect(pageSelection).toBeDefined();
      expect(pageSelection).toHaveProperty('siteName');
      const body = await res.json();
      expect(body.data[0].siteName).toBe('Branch Office');
    });

    it('sums capacity across several tokens minted from one key', async () => {
      mockSelectFromWhere([{ count: 1 }]);
      mockSelectFromWhereOrderByLimitOffset([makeEnrollmentKey()]);
      // Postgres SUM() comes back as a string over the wire; the route must
      // coerce or the UI renders "12" as "0"+"12" style garbage.
      mockSelectFromWhereGroupBy([
        { parentEnrollmentKeyId: KEY_ID, consumed: '4', max: '12', liveConsumed: '1', liveMax: '7' },
      ]);

      const res = await app.request('/enrollment-keys', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      const body = await res.json();
      expect(body.data[0].installerTokens).toEqual({
        consumed: 4,
        max: 12,
        liveConsumed: 1,
        liveMax: 7,
      });
    });

    // ------------------------------------------------------------------
    // #3039 — the liveness cut rides the same aggregate row. A key whose
    // installers have all expired reports liveMax 0 so the UI can stop
    // rendering "0 / 7" as seven usable slots (and can derive the row's
    // effective status from token liveness instead of the transient parent).
    // ------------------------------------------------------------------
    it('reports zero live capacity for a key whose installers have all expired', async () => {
      mockSelectFromWhere([{ count: 1 }]);
      mockSelectFromWhereOrderByLimitOffset([makeEnrollmentKey()]);
      mockSelectFromWhereGroupBy([
        { parentEnrollmentKeyId: KEY_ID, consumed: 3, max: 7, liveConsumed: 0, liveMax: 0 },
      ]);

      const res = await app.request('/enrollment-keys', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      const body = await res.json();
      // The historical totals survive (those three devices really enrolled);
      // the live pair is what withdraws the capacity claim.
      expect(body.data[0].installerTokens).toEqual({
        consumed: 3,
        max: 7,
        liveConsumed: 0,
        liveMax: 0,
      });
    });

    it('skips the aggregate query entirely when the page is empty', async () => {
      mockSelectFromWhere([{ count: 0 }]);
      mockSelectFromWhereOrderByLimitOffset([]);
      // Deliberately NO groupBy mock: an empty page must not issue the second
      // query at all (a bare `IN ()` is both wasteful and invalid SQL).
      //
      // Omitting the mock is NOT what proves that. Mutant: delete
      // `if (keyIds.length === 0) return usage`. Then `tx.select()` returns
      // undefined, `.from` throws a TypeError, fetchInstallerTokenUsage's
      // blanket catch swallows it and returns an empty map, and `data` is STILL
      // [] — the response assertion alone is green either way. The call counts
      // below are the assertions that kill it: the route may issue exactly its
      // two selects (count + page) and must never open the aggregate savepoint.

      const res = await app.request('/enrollment-keys', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toEqual([]);
      expect(dbMock.transaction).not.toHaveBeenCalled();
      expect(vi.mocked(db.select)).toHaveBeenCalledTimes(2);
    });

    // ------------------------------------------------------------------
    // #3034 — the installer line follows the TOKEN, not the parent key.
    //
    // #2992 suppressed the line for every short_code-bearing row, because
    // `/s/:code` mints a `maxUsage: 1` token per DOWNLOAD and Σ max_usage there
    // counts clicks, not device slots. But the authenticated build routes accept
    // ANY key id the caller can reach — including a short-link child, which is a
    // visible row on this very page — so that per-key proxy hid figures that
    // were real. The discriminator is now `installer_bootstrap_tokens.usage_kind`
    // and the route asks for every key on the page.
    // ------------------------------------------------------------------
    it('reports the installer line for a short-link child that has a capacity token (#3034)', async () => {
      mockSelectFromWhere([{ count: 2 }]);
      mockSelectFromWhereOrderByLimitOffset([
        makeEnrollmentKey({ name: 'Add Device parent' }),
        makeEnrollmentKey({
          id: 'key-link',
          name: 'Add Device parent (link x7)',
          shortCode: 'A1B2C3D4E5',
          maxUsage: 7,
          usageCount: 3,
        }),
      ]);
      // The operator built a 3-device installer FROM the short-link child row.
      // The aggregate — which filters `usage_kind = 'capacity'` in SQL — returns
      // a group for it, and the route must surface that group rather than
      // discarding it because the key happens to carry a short_code. This is the
      // exact regression #3034 reported; reinstating any per-key `shortCode`
      // gate on the read turns `data[1].installerTokens` back to null.
      mockSelectFromWhereGroupBy([
        { parentEnrollmentKeyId: KEY_ID, consumed: 0, max: 5, liveConsumed: 0, liveMax: 5 },
        { parentEnrollmentKeyId: 'key-link', consumed: 1, max: 3, liveConsumed: 1, liveMax: 3 },
      ]);

      const res = await app.request('/enrollment-keys', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      // Add-Device parent (no short_code) still reports genuine capacity —
      // kills the "suppress everything" mutant.
      expect(body.data[0].installerTokens).toEqual({
        consumed: 0,
        max: 5,
        liveConsumed: 0,
        liveMax: 5,
      });
      expect(body.data[1].installerTokens).toEqual({
        consumed: 1,
        max: 3,
        liveConsumed: 1,
        liveMax: 3,
      });
      // The child's own counters are untouched and still tell their own story —
      // they are what `/s/:code` atomically claims.
      expect(body.data[1].usageCount).toBe(3);
      expect(body.data[1].maxUsage).toBe(7);
    });

    it('reports no installer line for a short-link child whose tokens are all per-download', async () => {
      mockSelectFromWhere([{ count: 1 }]);
      mockSelectFromWhereOrderByLimitOffset([
        makeEnrollmentKey({ shortCode: 'A1B2C3D4E5', maxUsage: 7, usageCount: 3 }),
      ]);
      // The aggregate runs (see the call-count assertions below) but its
      // `usage_kind = 'capacity'` predicate matches nothing, so the key gets no
      // group back and the route renders null — the same shape as a key that
      // never built an installer. This is what stops a 7-device link clicked 3
      // times from rendering "Installer devices 0 / 3" under its own "3 / 7".
      mockSelectFromWhereGroupBy([]);

      const res = await app.request('/enrollment-keys', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data[0].installerTokens).toBeNull();
      // The route no longer pre-filters the id list by shortCode (#3034): no key
      // property predicts which tokens count, so every id on the page is handed
      // to the aggregate and the WHERE clause decides. Mutant killed:
      // reintroducing an id-list filter would skip the query entirely here.
      expect(dbMock.transaction).toHaveBeenCalledTimes(1);
      // Three selects: count, page, aggregate. The old gate stopped at two for
      // an all-short-link page.
      expect(vi.mocked(db.select)).toHaveBeenCalledTimes(3);
    });

    it('lists enrollment keys for org-scoped user', async () => {
      mockSelectFromWhere([{ count: 2 }]);
      mockSelectFromWhereOrderByLimitOffset([
        makeEnrollmentKey({ name: 'Key 1' }),
        makeEnrollmentKey({ id: 'key-2', name: 'Key 2' }),
      ]);
      mockSelectFromWhereGroupBy([]);

      const res = await app.request('/enrollment-keys', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toHaveLength(2);
      expect(body.pagination.total).toBe(2);
      expect(body.data[0].key).toBeUndefined();
    });

    // A read-only caller (organizations:read only, no organizations:write)
    // must not receive shortCode: it is a bearer secret for the
    // unauthenticated /s/:code self-enrollment endpoint.
    it('redacts shortCode on the list for a caller without organizations:write', async () => {
      shortCodeVisibilityGate.grantOrgsWrite = false;
      mockSelectFromWhere([{ count: 1 }]);
      mockSelectFromWhereOrderByLimitOffset([
        makeEnrollmentKey({ name: 'Key 1', shortCode: 'A1B2C3D4E5' }),
      ]);
      mockSelectFromWhereGroupBy([]);

      const res = await app.request('/enrollment-keys', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data[0].shortCode).toBeNull();
      expect(body.data[0].hasShortLink).toBe(true);
    });

    it('reveals shortCode on the list for a caller with organizations:write', async () => {
      shortCodeVisibilityGate.grantOrgsWrite = true;
      mockSelectFromWhere([{ count: 1 }]);
      mockSelectFromWhereOrderByLimitOffset([
        makeEnrollmentKey({ name: 'Key 1', shortCode: 'A1B2C3D4E5' }),
      ]);
      mockSelectFromWhereGroupBy([]);

      const res = await app.request('/enrollment-keys', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data[0].shortCode).toBe('A1B2C3D4E5');
      expect(body.data[0].hasShortLink).toBe(true);
    });

    it('returns an empty page without database or capacity work for an empty site ceiling', async () => {
      const { authMiddleware } = await import('../middleware/auth');
      vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-1', email: 'test@example.com' },
          scope: 'organization',
          orgId: ORG_ID,
          accessibleOrgIds: [ORG_ID],
          allowedSiteIds: [],
          canAccessOrg: (id: string) => id === ORG_ID,
        });
        return next();
      });

      const res = await app.request('/enrollment-keys', {
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      await expect(res.json()).resolves.toEqual({
        data: [],
        pagination: { page: 1, limit: 50, total: 0 },
      });
      expect(db.select).not.toHaveBeenCalled();
      expect(dbMock.transaction).not.toHaveBeenCalled();
    });

    it('returns empty for partner with no accessible orgs', async () => {
      const { authMiddleware } = await import('../middleware/auth');
      vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-1', email: 'test@example.com' },
          scope: 'partner',
          orgId: null,
          accessibleOrgIds: [],
          canAccessOrg: () => false,
        });
        return next();
      });

      const res = await app.request('/enrollment-keys', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toEqual([]);
      expect(body.pagination.total).toBe(0);
    });

    it.each(['partner', 'system'] as const)(
      'keeps site-null rows visible for an unrestricted %s caller',
      async (scope) => {
        const { authMiddleware } = await import('../middleware/auth');
        vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
          c.set('auth', {
            user: { id: 'user-1', email: 'test@example.com' },
            scope,
            orgId: null,
            accessibleOrgIds: scope === 'system' ? null : [ORG_ID],
            canAccessOrg: () => true,
          });
          return next();
        });
        mockSelectFromWhere([{ count: 1 }]);
        mockSelectFromWhereOrderByLimitOffset([makeEnrollmentKey({ siteId: null })]);
        mockSelectFromWhereGroupBy([]);

        const res = await app.request('/enrollment-keys', {
          headers: { Authorization: 'Bearer token' },
        });

        expect(res.status).toBe(200);
        expect((await res.json()).data).toHaveLength(1);
      },
    );

    it('returns 403 for partner accessing denied org', async () => {
      const { authMiddleware } = await import('../middleware/auth');
      vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-1', email: 'test@example.com' },
          scope: 'partner',
          orgId: null,
          accessibleOrgIds: ['org-111'],
          canAccessOrg: (id: string) => id === 'org-111',
        });
        return next();
      });

      const res = await app.request('/enrollment-keys?orgId=22222222-2222-2222-2222-222222222222', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(403);
    });

    it('returns 403 when org-scoped user has no orgId', async () => {
      const { authMiddleware } = await import('../middleware/auth');
      vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-1', email: 'test@example.com' },
          scope: 'organization',
          orgId: null,
          accessibleOrgIds: [],
          canAccessOrg: () => false,
        });
        return next();
      });

      const res = await app.request('/enrollment-keys', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(403);
    });

    it('supports pagination parameters', async () => {
      mockSelectFromWhere([{ count: 100 }]);
      mockSelectFromWhereOrderByLimitOffset([makeEnrollmentKey()]);
      mockSelectFromWhereGroupBy([]);

      const res = await app.request('/enrollment-keys?page=3&limit=10', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' },
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.pagination.page).toBe(3);
      expect(body.pagination.limit).toBe(10);
    });
  });

  // ============================================
  // POST / — Create enrollment key
  // ============================================
  describe('POST /enrollment-keys', () => {
    const SITE_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const SITE_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const UNKNOWN_SITE = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

    it.each([
      ['same-org hidden site', [SITE_A], SITE_B, null],
      ['empty site allowlist', [], SITE_B, null],
      ['foreign site accidentally present in the allowlist', [SITE_B], SITE_B, []],
      ['unknown site accidentally present in the allowlist', [UNKNOWN_SITE], UNKNOWN_SITE, []],
    ])(
      'denies a restricted organization caller an opaque response for %s before credential minting',
      async (_name, allowedSiteIds, siteId, siteRows) => {
        await useOrganizationSiteScope(allowedSiteIds);
        if (siteRows) mockSelectFromWhereLimit(siteRows);

        const res = await app.request('/enrollment-keys', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
          body: JSON.stringify({ name: 'Denied Key', siteId }),
        });

        expect(res.status).toBe(403);
        await expect(res.json()).resolves.toEqual({ error: 'Access to this site denied' });
        expect(db.insert).not.toHaveBeenCalled();
        expect(createAuditLogAsync).not.toHaveBeenCalled();
        const { hashEnrollmentKey } = await import('../services/enrollmentKeySecurity');
        expect(hashEnrollmentKey).not.toHaveBeenCalled();
      },
    );

    it('refuses an org Breeze manages with 409 before minting anything', async () => {
      const { managedOrgRefusal } = await import('../services/unassignedPool/protectedOrg');
      vi.mocked(managedOrgRefusal).mockResolvedValueOnce({ error: 'managed', code: 'ORG_PROTECTED' } as any);
      await useOrganizationSiteScope(undefined);

      const res = await app.request('/enrollment-keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Managed Key' }),
      });

      expect(res.status).toBe(409);
      await expect(res.json()).resolves.toMatchObject({ code: 'ORG_PROTECTED' });
      expect(managedOrgRefusal).toHaveBeenCalledWith(ORG_ID);
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('refuses an Add Device parent key in an org Breeze manages with 409', async () => {
      const { managedOrgRefusal } = await import('../services/unassignedPool/protectedOrg');
      vi.mocked(managedOrgRefusal).mockResolvedValueOnce({ error: 'managed', code: 'ORG_PROTECTED' } as any);
      await useOrganizationSiteScope(undefined);

      const res = await app.request('/enrollment-keys/add-device-parent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ siteId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' }),
      });

      expect(res.status).toBe(409);
      await expect(res.json()).resolves.toMatchObject({ code: 'ORG_PROTECTED' });
      expect(managedOrgRefusal).toHaveBeenCalledWith(ORG_ID);
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('allows a restricted organization caller to create a key for an allowed current site', async () => {
      await useOrganizationSiteScope([SITE_A]);
      mockSelectFromWhereLimit([{ id: SITE_A }]);
      mockInsertValuesReturning([makeEnrollmentKey({ siteId: SITE_A })]);

      const res = await app.request('/enrollment-keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Allowed Key', siteId: SITE_A }),
      });

      expect(res.status).toBe(201);
      expect(db.insert).toHaveBeenCalledTimes(1);
      expect(createAuditLogAsync).toHaveBeenCalledTimes(1);
    });

    it('preserves unrestricted organization access to a current same-org site', async () => {
      await useOrganizationSiteScope(undefined);
      mockSelectFromWhereLimit([{ id: SITE_B }]);
      mockInsertValuesReturning([makeEnrollmentKey({ siteId: SITE_B })]);

      const res = await app.request('/enrollment-keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Unrestricted Key', siteId: SITE_B }),
      });

      expect(res.status).toBe(201);
    });

    it.each(['partner', 'system'] as const)(
      'preserves genuine %s-scope creation for a current site',
      async (scope) => {
        const targetOrgId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
        const { authMiddleware } = await import('../middleware/auth');
        vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
          c.set('auth', {
            user: { id: `${scope}-user`, email: `${scope}@example.com` },
            scope,
            partnerId: scope === 'partner' ? 'partner-1' : null,
            orgId: null,
            accessibleOrgIds: scope === 'partner' ? [targetOrgId] : null,
            canAccessOrg: (id: string) => scope === 'system' || id === targetOrgId,
          });
          return next();
        });
        mockSelectFromWhereLimit([{ id: SITE_B }]);
        mockInsertValuesReturning([makeEnrollmentKey({ orgId: targetOrgId, siteId: SITE_B })]);

        const res = await app.request('/enrollment-keys', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
          body: JSON.stringify({ name: `${scope} key`, orgId: targetOrgId, siteId: SITE_B }),
        });

        expect(res.status).toBe(201);
      },
    );

    it('preserves the unrestricted organization validation response for an unknown site', async () => {
      await useOrganizationSiteScope(undefined);
      mockSelectFromWhereLimit([]);

      const res = await app.request('/enrollment-keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Unknown site', siteId: UNKNOWN_SITE }),
      });

      expect(res.status).toBe(400);
      await expect(res.json()).resolves.toEqual({
        error: 'siteId does not belong to the specified org',
      });
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('creates a new enrollment key', async () => {
      const created = makeEnrollmentKey();
      // Capture rather than ignore the insert payload: the returned row is a
      // fixture, so asserting on the response cannot tell whether maxUsage was
      // persisted or silently swallowed by the `?? 1` default. The web
      // installer-download flow depends on that field surviving (#2992), and
      // createEnrollmentKeySchema is .strict() — a rename here 400s every
      // installer download, which nothing else in the repo would catch.
      const captured = mockInsertCapture([created]);

      const res = await app.request('/enrollment-keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Test Key', maxUsage: 10 }),
      });

      expect(res.status).toBe(201);
      const body = await res.json();
      expect(body.name).toBe('Test Key');
      expect(body.key).toBeDefined();
      expect(typeof body.key).toBe('string');
      expect(body.key.length).toBeGreaterThan(0);
      expect(captured().maxUsage).toBe(10);
      expect(createAuditLogAsync).toHaveBeenCalledTimes(1);
    });

    it('defaults maxUsage to the explicitly configured partner/org device count when the caller omits it (#9616)', async () => {
      getEnrollmentDefaultsForOrgMock.mockResolvedValueOnce({
        ttlMinutes: 43200,
        deviceCount: 10,
        maxTtlMinutes: 525600,
        ttlConfigured: false,
        deviceCountConfigured: true,
      });
      const created = makeEnrollmentKey();
      const captured = mockInsertCapture([created]);

      const res = await app.request('/enrollment-keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Test Key' }),
      });

      expect(res.status).toBe(201);
      expect(captured().maxUsage).toBe(10);
    });

    it('keeps the previous default of 1 when maxUsage is omitted and no partner/org device count is configured (#9616)', async () => {
      // Resolver reports the 50-device PRODUCT default but deviceCountConfigured=false:
      // an API caller that never set a count must not get a 50-device key.
      const captured = mockInsertCapture([makeEnrollmentKey()]);
      const res = await app.request('/enrollment-keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Unconfigured count', ttlMinutes: 60 }),
      });
      expect(res.status).toBe(201);
      expect(captured().maxUsage).toBe(1);
    });

    it('rejects missing name', async () => {
      const res = await app.request('/enrollment-keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ maxUsage: 10 }),
      });

      expect(res.status).toBe(400);
    });

    it('returns 403 when org user creates key for different org', async () => {
      const res = await app.request('/enrollment-keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Key', orgId: '22222222-2222-2222-2222-222222222222' }),
      });

      expect(res.status).toBe(403);
    });

    it('returns 400 when partner has multiple orgs and no orgId specified', async () => {
      const { authMiddleware } = await import('../middleware/auth');
      vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-1', email: 'test@example.com' },
          scope: 'partner',
          orgId: null,
          accessibleOrgIds: ['org-a', 'org-b'],
          canAccessOrg: (id: string) => ['org-a', 'org-b'].includes(id),
        });
        return next();
      });

      const res = await app.request('/enrollment-keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Key' }),
      });

      expect(res.status).toBe(400);
    });

    it('auto-resolves orgId for partner with single org', async () => {
      const { authMiddleware } = await import('../middleware/auth');
      vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-1', email: 'test@example.com' },
          scope: 'partner',
          orgId: null,
          accessibleOrgIds: ['org-111'],
          canAccessOrg: (id: string) => id === 'org-111',
        });
        return next();
      });
      mockInsertValuesReturning([makeEnrollmentKey()]);

      const res = await app.request('/enrollment-keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Key' }),
      });

      expect(res.status).toBe(201);
    });

    it('resolves expiresAt from ttlMinutes server-side (now + ttl)', async () => {
      const getInserted = mockInsertCapture([makeEnrollmentKey()]);
      const before = Date.now();

      const res = await app.request('/enrollment-keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'TTL key', ttlMinutes: 10080 }),
      });

      const after = Date.now();
      expect(res.status).toBe(201);
      // Unconditional: if the payload can't be captured the test must FAIL,
      // not silently pass (PR #739 review — the prior guard skipped this).
      const inserted = getInserted();
      expect(inserted?.expiresAt).toBeInstanceOf(Date);
      const ttlMs = 10080 * 60 * 1000;
      expect(inserted.expiresAt.getTime()).toBeGreaterThanOrEqual(before + ttlMs - 50);
      expect(inserted.expiresAt.getTime()).toBeLessThanOrEqual(after + ttlMs + 50);
    });

    it('honors an explicit expiresAt when ttlMinutes is omitted (regression — pre-existing caller contract)', async () => {
      const getInserted = mockInsertCapture([makeEnrollmentKey()]);
      const explicit = new Date(Date.now() + 86_400_000); // +24h

      const res = await app.request('/enrollment-keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Explicit', expiresAt: explicit.toISOString() }),
      });

      expect(res.status).toBe(201);
      const inserted = getInserted();
      expect(inserted?.expiresAt).toBeInstanceOf(Date);
      // Exact round-trip of the supplied timestamp (ms precision).
      expect(inserted.expiresAt.getTime()).toBe(explicit.getTime());
    });

    it('rejects an explicit expiresAt that is already in the past (key would be born expired)', async () => {
      const res = await app.request('/enrollment-keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Past', expiresAt: new Date(Date.now() - 60_000).toISOString() }),
      });

      expect(res.status).toBe(400);
      expect(JSON.stringify(await res.json())).toContain('Expiry must be in the future');
      expect(db.insert).not.toHaveBeenCalled();
    });

    it('does not consult the defaults resolver when maxUsage and ttlMinutes are both explicit, and persists them (#9616)', async () => {
      getEnrollmentDefaultsForOrgMock.mockClear();
      const captured = mockInsertCapture([makeEnrollmentKey()]);
      const res = await app.request('/enrollment-keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Explicit', maxUsage: 3, ttlMinutes: 60 }),
      });
      expect(res.status).toBe(201);
      expect(getEnrollmentDefaultsForOrgMock).not.toHaveBeenCalled();
      expect(captured().maxUsage).toBe(3);
    });

    it('keeps an explicit maxUsage over the resolved device count when only the expiry is omitted (#9616)', async () => {
      getEnrollmentDefaultsForOrgMock.mockResolvedValueOnce({
        ttlMinutes: 1440,
        deviceCount: 10,
        maxTtlMinutes: 525600,
        ttlConfigured: true,
        deviceCountConfigured: true,
      });
      const captured = mockInsertCapture([makeEnrollmentKey()]);
      const res = await app.request('/enrollment-keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Explicit count', maxUsage: 3 }),
      });
      expect(res.status).toBe(201);
      expect(captured().maxUsage).toBe(3);
    });

    it('uses the resolved partner/org default TTL when neither ttlMinutes nor expiresAt is sent (#9616)', async () => {
      getEnrollmentDefaultsForOrgMock.mockResolvedValueOnce({
        ttlMinutes: 1440,
        deviceCount: 50,
        maxTtlMinutes: 525600,
        ttlConfigured: true,
        deviceCountConfigured: false,
      });
      const getInserted = mockInsertCapture([makeEnrollmentKey()]);
      const before = Date.now();

      const res = await app.request('/enrollment-keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Org default TTL' }),
      });

      const after = Date.now();
      expect(res.status).toBe(201);
      const ttlMs = 1440 * 60 * 1000;
      const inserted = getInserted();
      expect(inserted.expiresAt.getTime()).toBeGreaterThanOrEqual(before + ttlMs - 50);
      expect(inserted.expiresAt.getTime()).toBeLessThanOrEqual(after + ttlMs + 50);
    });

    it('falls back to the deployment default TTL (ENROLLMENT_KEY_DEFAULT_TTL_MINUTES) when no partner/org expiry is configured (#9616)', async () => {
      const getInserted = mockInsertCapture([makeEnrollmentKey()]);
      const before = Date.now();

      const res = await app.request('/enrollment-keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Default TTL' }),
      });

      const after = Date.now();
      expect(res.status).toBe(201);
      const inserted = getInserted();
      expect(inserted?.expiresAt).toBeInstanceOf(Date);
      const ttlMs = DEFAULT_TTL_MINUTES * 60 * 1000;
      expect(inserted.expiresAt.getTime()).toBeGreaterThanOrEqual(before + ttlMs - 50);
      expect(inserted.expiresAt.getTime()).toBeLessThanOrEqual(after + ttlMs + 50);
    });

    it('clamps the deployment fallback TTL to the partner cap when no expiry default is configured (#9616)', async () => {
      getEnrollmentDefaultsForOrgMock.mockResolvedValueOnce({
        ttlMinutes: 43200,
        deviceCount: 50,
        maxTtlMinutes: 60,
        ttlConfigured: false,
        deviceCountConfigured: false,
      });
      const getInserted = mockInsertCapture([makeEnrollmentKey()]);
      const before = Date.now();
      const res = await app.request('/enrollment-keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Capped fallback', maxUsage: 1 }),
      });
      expect(res.status).toBe(201);
      expect(getInserted().expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + 60 * 60 * 1000 + 50);
      expect(getInserted().expiresAt.getTime()).toBeGreaterThanOrEqual(before + 60 * 60 * 1000 - 50);
    });

    it('rejects when both ttlMinutes and expiresAt are sent', async () => {
      const res = await app.request('/enrollment-keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          name: 'Conflicting',
          ttlMinutes: 60,
          expiresAt: new Date(Date.now() + 86400_000).toISOString(),
        }),
      });
      expect(res.status).toBe(400);
    });

    it('accepts the inclusive ttlMinutes boundaries (1 and 525_600)', async () => {
      mockInsertValuesReturning([makeEnrollmentKey()]);
      const minRes = await app.request('/enrollment-keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Min', ttlMinutes: 1 }),
      });
      expect(minRes.status).toBe(201);

      mockInsertValuesReturning([makeEnrollmentKey()]);
      const maxRes = await app.request('/enrollment-keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Max', ttlMinutes: 525_600 }),
      });
      expect(maxRes.status).toBe(201);
    });

    it('rejects ttlMinutes outside the 1..525_600 range and non-integers', async () => {
      const cases = [0, 525_601, 60.5];
      for (const ttlMinutes of cases) {
        const res = await app.request('/enrollment-keys', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
          body: JSON.stringify({ name: 'X', ttlMinutes }),
        });
        expect(res.status, `ttlMinutes=${ttlMinutes} should be rejected`).toBe(400);
      }
    });

    it('returns 400 when system user provides no orgId', async () => {
      const { authMiddleware } = await import('../middleware/auth');
      vi.mocked(authMiddleware).mockImplementationOnce((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'admin-1', email: 'admin@example.com' },
          scope: 'system',
          orgId: null,
          accessibleOrgIds: null,
          canAccessOrg: () => true,
        });
        return next();
      });

      const res = await app.request('/enrollment-keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Key' }),
      });

      expect(res.status).toBe(400);
    });
  });
});
