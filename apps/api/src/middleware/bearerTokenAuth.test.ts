import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Context } from 'hono';

const jwksState = vi.hoisted(() => ({
  importedPublicKey: undefined as unknown,
}));

const envState = vi.hoisted(() => ({
  issuer: 'https://issuer.test',
  resourceUrl: 'https://issuer.test/mcp/server',
  authEpochEnforceAfter: new Date('2099-01-01T00:00:00.000Z'),
}));

vi.mock('../config/env', () => ({
  get OAUTH_ISSUER() {
    return envState.issuer;
  },
  get OAUTH_RESOURCE_URL() {
    return envState.resourceUrl;
  },
  get OAUTH_AUTH_EPOCH_ENFORCE_AFTER() {
    return envState.authEpochEnforceAfter;
  },
}));

// resolvePartnerAccessibleOrgIds queries partner_users + organizations under
// withSystemDbAccessContext. The `db` mock below feeds a sequence of rows so
// each call (membership lookup, then org enumeration) gets predictable data.
// `dbState.next` is the queue; tests push rows in the order the resolver will
// read them. The resolver runs INSIDE withSystemDbAccessContext, which we
// stub to a passthrough.
const dbState = vi.hoisted(() => ({
  rows: [] as unknown[][],
  wherePredicates: [] as unknown[],
  liveUserRows: [] as unknown[],
  liveUserError: null as unknown,
  // Every (table, on-condition) pair the live-user query joined. Bearer
  // admission must resolve the Grant in THAT query, not a second round-trip.
  liveUserJoins: [] as { table: unknown; on: unknown }[],
}));

vi.mock('../db', () => {
  function makeChain(rows: unknown[], error?: unknown, collectPredicate = true) {
    // The production code may end a query at either `.limit(1)` (partner_users
    // lookup) OR `.where(...)` alone (organizations enumeration). Both must
    // be thenable/iterable to the same row list for the mock to be correct.
    const limit = vi.fn(async () => {
      if (error) throw error;
      return rows;
    });
    const where = vi.fn((predicate: unknown) => {
      if (collectPredicate) dbState.wherePredicates.push(predicate);
      const thenable = Promise.resolve(rows) as Promise<unknown[]> & { limit: typeof limit };
      thenable.limit = limit;
      return thenable;
    });
    const leftJoin = vi.fn((table: unknown, on: unknown) => {
      if (!collectPredicate) dbState.liveUserJoins.push({ table, on });
      return { where, limit, leftJoin };
    });
    const from = vi.fn(() => ({ where, limit, leftJoin }));
    return { from };
  }
  return {
    runOutsideDbContext: vi.fn((fn) => fn()),
    withRequestDbAccessContext: vi.fn(async (_context, fn) => fn()),
    withDbAccessContext: vi.fn(async (_context, fn) => fn()),
    withSystemDbAccessContext: vi.fn(async (fn) => fn()),
    db: {
      select: vi.fn((selection?: Record<string, unknown>) => {
        if (selection && 'authEpoch' in selection) {
          return makeChain(dbState.liveUserRows, dbState.liveUserError, false);
        }
        const next = dbState.rows.shift() ?? [];
        return makeChain(next);
      }),
    },
  };
});

vi.mock('../oauth/revocationCache', () => ({
  isJtiRevoked: vi.fn().mockResolvedValue(false),
  isGrantRevoked: vi.fn().mockResolvedValue(false),
}));

vi.mock('../oauth/grantStatus', async () => {
  // Keep the REAL predicate builder — the join-condition assertions below are
  // only meaningful if the middleware composes the genuine active-Grant
  // condition rather than a test double.
  const actual = await vi.importActual<typeof import('../oauth/grantStatus')>('../oauth/grantStatus');
  return { activeGrantCondition: actual.activeGrantCondition };
});

vi.mock('../services/tenantStatus', () => ({
  TenantInactiveError: class TenantInactiveError extends Error {},
  assertActiveTenantContext: vi.fn().mockResolvedValue(undefined),
}));

const sentryMetricsState = vi.hoisted(() => ({
  count: vi.fn(),
}));

vi.mock('@sentry/node', () => ({
  metrics: {
    count: sentryMetricsState.count,
  },
}));

vi.mock('jose', async () => {
  const actual = await vi.importActual<typeof import('jose')>('jose');
  return {
    ...actual,
    jwtVerify: vi.fn(actual.jwtVerify),
    createRemoteJWKSet: vi.fn(
      () => async () => jwksState.importedPublicKey as Awaited<ReturnType<typeof actual.importJWK>>
    ),
  };
});

import { errors, importJWK, jwtVerify, type JWK } from 'jose';
import { db, withRequestDbAccessContext, withSystemDbAccessContext } from '../db';
import { getRequestStatementBudgetMs } from '../db/requestStatementBudget';
import { MCP_SKIP_AMBIENT_DB_CONTEXT_KEY } from './mcpTenantToolSelfManagedContext';
import { oauthGrants } from '../db/schema';
import { isGrantRevoked, isJtiRevoked } from '../oauth/revocationCache';
import { assertActiveTenantContext, TenantInactiveError } from '../services/tenantStatus';
import { generateTestKeypair, signTestJwt, type TestKeypair } from '../oauth/testHelpers';
import {
  _resetJwksCacheForTests,
  assertLiveOAuthUser,
  bearerTokenAuthMiddleware,
} from './bearerTokenAuth';

type TestContext = Context & {
  get: (key: string) => unknown;
};

/**
 * Reduce a drizzle clause to the columns it names and the literal SQL it
 * renders, so the join condition can be asserted structurally instead of by a
 * string match that would also see bound values.
 */
function inspectClause(clause: unknown): { columns: string[]; sql: string } {
  const columns: string[] = [];
  const fragments: string[] = [];
  const visit = (node: unknown) => {
    if (!node || typeof node !== 'object') return;
    const chunks = (node as { queryChunks?: unknown[] }).queryChunks;
    if (Array.isArray(chunks)) {
      chunks.forEach(visit);
      return;
    }
    const { name, table, value } = node as { name?: unknown; table?: unknown; value?: unknown };
    if (typeof name === 'string' && table) {
      columns.push(name);
      return;
    }
    if (Array.isArray(value) && value.every((v) => typeof v === 'string')) {
      fragments.push(...(value as string[]));
    }
  };
  visit(clause);
  return { columns, sql: fragments.join('').toLowerCase().replace(/\s+/g, ' ') };
}

const issuer = 'https://issuer.test';
const audience = 'https://issuer.test/mcp/server';
const partnerId = '11111111-1111-4111-8111-111111111111';
const orgId = '22222222-2222-4222-8222-222222222222';
const userId = '33333333-3333-4333-8333-333333333333';

let keypair: TestKeypair;

function createContext(headers: Record<string, string | undefined> = {}): TestContext {
  const store = new Map<string, unknown>();
  const normalized = Object.fromEntries(Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value]));

  return {
    req: {
      header: (name: string) => normalized[name.toLowerCase()],
    },
    set: (key: string, value: unknown) => {
      store.set(key, value);
    },
    get: (key: string) => store.get(key),
    // B-W02: 401s set WWW-Authenticate on the context before throwing.
    header: () => undefined,
  } as unknown as TestContext;
}

async function mintToken(claims: Record<string, unknown>, opts: { issuer?: string; audience?: string; ttlSeconds?: number } = {}) {
  return signTestJwt(keypair.privateJwk, keypair.kid, { grant_id: 'grant-test-default', ...claims }, {
    issuer: opts.issuer ?? issuer,
    audience: opts.audience ?? audience,
    ttlSeconds: opts.ttlSeconds,
  });
}

async function expectUnauthorized(
  c: TestContext,
  message: string | RegExp,
  next = vi.fn()
) {
  await expect(bearerTokenAuthMiddleware(c, next)).rejects.toMatchObject({ status: 401, message });
  expect(next).not.toHaveBeenCalled();
}

function collectPredicateFacts(value: unknown, seen = new Set<unknown>()): { columns: string[]; params: unknown[] } {
  const facts = { columns: [] as string[], params: [] as unknown[] };
  const walk = (node: unknown) => {
    if (!node || typeof node !== 'object' || seen.has(node)) return;
    seen.add(node);

    const record = node as Record<string, unknown>;
    if (typeof record.name === 'string' && typeof record.columnType === 'string') {
      facts.columns.push(record.name);
    }
    if (node.constructor?.name === 'Param') {
      facts.params.push(record.value);
    }

    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }

    if (Array.isArray(record.queryChunks)) {
      for (const chunk of record.queryChunks) walk(chunk);
    }
  };

  walk(value);
  return facts;
}

describe('bearerTokenAuthMiddleware', () => {
  beforeAll(async () => {
    keypair = await generateTestKeypair();
    jwksState.importedPublicKey = await importJWK(keypair.publicJwk as JWK, 'EdDSA');
  });

  beforeEach(() => {
    vi.clearAllMocks();
    dbState.rows = [];
    dbState.wherePredicates = [];
    dbState.liveUserJoins = [];
    dbState.liveUserRows = [{ id: userId, status: 'active', authEpoch: 1, grantActive: true }];
    dbState.liveUserError = null;
    _resetJwksCacheForTests();
    envState.issuer = issuer;
    envState.resourceUrl = audience;
    envState.authEpochEnforceAfter = new Date('2099-01-01T00:00:00.000Z');
    vi.mocked(isJtiRevoked).mockResolvedValue(false);
    vi.mocked(isGrantRevoked).mockResolvedValue(false);
    vi.mocked(assertActiveTenantContext).mockResolvedValue(undefined);
  });

  it('fails fast when OAuth issuer and resource URL are not configured', async () => {
    envState.issuer = '';
    envState.resourceUrl = '';

    await expect(bearerTokenAuthMiddleware(createContext(), vi.fn())).rejects.toMatchObject({
      status: 500,
      message: 'OAuth not configured: OAUTH_ISSUER and OAUTH_RESOURCE_URL must be set',
    });
  });

  it('rejects when Authorization header is missing', async () => {
    await expectUnauthorized(createContext(), 'missing bearer token');
  });

  it('rejects when Authorization header is not bearer auth', async () => {
    await expectUnauthorized(createContext({ Authorization: 'Basic abc' }), 'missing bearer token');
  });

  it('rejects an invalid signature', async () => {
    const otherKeypair = await generateTestKeypair();
    const token = await signTestJwt(
      otherKeypair.privateJwk,
      otherKeypair.kid,
      { sub: userId, partner_id: partnerId, org_id: orgId },
      { issuer, audience }
    );

    await expectUnauthorized(createContext({ Authorization: `Bearer ${token}` }), /invalid token:/);
    expect(isJtiRevoked).not.toHaveBeenCalled();
  });

  it('rejects a token with the wrong audience', async () => {
    const token = await mintToken(
      { sub: userId, partner_id: partnerId, org_id: orgId },
      { audience: 'https://issuer.test/not-mcp' }
    );

    await expectUnauthorized(createContext({ Authorization: `Bearer ${token}` }), /invalid token:/);
  });

  it('rejects a token with the wrong issuer', async () => {
    const token = await mintToken(
      { sub: userId, partner_id: partnerId, org_id: orgId },
      { issuer: 'https://other-issuer.test' }
    );

    await expectUnauthorized(createContext({ Authorization: `Bearer ${token}` }), /invalid token:/);
  });

  it('rejects a token missing exp', async () => {
    // jose's jwtVerify without `requiredClaims` accepts missing exp by
    // default — but bearer auth pins `algorithms: ['EdDSA']` and treats
    // `exp` as load-bearing for revocation cache TTLs. Sign a JWT with
    // no `setExpirationTime` to confirm it's rejected.
    const { SignJWT, importJWK } = await import('jose');
    const key = await importJWK(keypair.privateJwk as JWK, 'EdDSA');
    const token = await new SignJWT({
      sub: userId,
      partner_id: partnerId,
      org_id: orgId,
    })
      .setProtectedHeader({ alg: 'EdDSA', kid: keypair.kid })
      .setIssuer(issuer)
      .setAudience(audience)
      .setIssuedAt()
      .setJti('no-exp-jti')
      .sign(key);

    await expectUnauthorized(createContext({ Authorization: `Bearer ${token}` }), /invalid token:/);
  });

  it('rejects an expired token', async () => {
    const token = await mintToken(
      { sub: userId, partner_id: partnerId, org_id: orgId },
      { ttlSeconds: -60 }
    );

    await expectUnauthorized(createContext({ Authorization: `Bearer ${token}` }), /invalid token:/);
  });

  it('returns 503 when JWT verification fails for a non-jose error', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(jwtVerify).mockRejectedValueOnce(new TypeError('fetch failed'));

    await expect(
      bearerTokenAuthMiddleware(createContext({ Authorization: 'Bearer token' }), vi.fn())
    ).rejects.toMatchObject({
      status: 503,
      message: 'oauth verification temporarily unavailable',
    });
    expect(errorSpy).toHaveBeenCalledWith(
      '[oauth] jwt verification failed for non-token reason (jwks fetch?)',
      expect.any(TypeError)
    );
    errorSpy.mockRestore();
  });

  it.each([
    ['non-200 JWKS response', () => new errors.JOSEError('Expected 200 OK from the JSON Web Key Set HTTP response')],
    ['JWKS fetch timeout', () => new errors.JWKSTimeout()],
    ['malformed JWKS document', () => new errors.JWKSInvalid('JSON Web Key Set malformed')],
    ['unparseable JWKS body', () => new errors.JOSEError('Failed to parse the JSON Web Key Set HTTP response as JSON')],
  ])('returns 503 (not 401) when the JWKS endpoint is unavailable: %s', async (_name, makeErr) => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(jwtVerify).mockRejectedValueOnce(makeErr());

    await expect(
      bearerTokenAuthMiddleware(createContext({ Authorization: 'Bearer token' }), vi.fn())
    ).rejects.toMatchObject({
      status: 503,
      message: 'oauth verification temporarily unavailable',
    });
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('keeps no-matching-key JWKS errors at 401', async () => {
    vi.mocked(jwtVerify).mockRejectedValueOnce(new errors.JWKSNoMatchingKey());
    await expectUnauthorized(createContext({ Authorization: 'Bearer token' }), /invalid token: ERR_JWKS_NO_MATCHING_KEY/);
  });

  it('keeps multiple-matching-keys at 401 (token-triggerable via a kid-less header)', async () => {
    vi.mocked(jwtVerify).mockRejectedValueOnce(new errors.JWKSMultipleMatchingKeys());
    await expectUnauthorized(createContext({ Authorization: 'Bearer token' }), /invalid token: ERR_JWKS_MULTIPLE_MATCHING_KEYS/);
  });

  it('authorizes a matching live auth epoch before consulting Redis', async () => {
    dbState.liveUserRows = [{ id: userId, status: 'active', authEpoch: 6, grantActive: true }];
    const token = await mintToken({
      sub: userId,
      partner_id: partnerId,
      org_id: orgId,
      auth_epoch: 6,
      jti: 'matching-epoch-jti',
    });
    const next = vi.fn();

    await bearerTokenAuthMiddleware(createContext({ Authorization: `Bearer ${token}` }), next);

    expect(next).toHaveBeenCalledOnce();
    expect(vi.mocked(isJtiRevoked).mock.invocationCallOrder[0]).toBeGreaterThan(
      vi.mocked(withSystemDbAccessContext).mock.invocationCallOrder[0]!,
    );
    expect(sentryMetricsState.count).toHaveBeenCalledWith(
      'breeze.oauth.live_authorization',
      1,
      { attributes: { reason: 'authorized', legacyClaim: false } },
    );
  });

  // #9758: an MCP Tier-3 intent filed by this request records the epoch the
  // token was verified at, so release can refuse after a bump.
  it('carries the verified live auth epoch onto the OAuth apiKey context', async () => {
    dbState.liveUserRows = [{ id: userId, status: 'active', authEpoch: 6, grantActive: true }];
    const token = await mintToken({ sub: userId, partner_id: partnerId, org_id: orgId, auth_epoch: 6, jti: 'epoch-ctx-jti' });
    const c = createContext({ Authorization: `Bearer ${token}` });

    await bearerTokenAuthMiddleware(c, vi.fn());

    expect((c.get('apiKey') as { oauthAuthEpoch?: unknown }).oauthAuthEpoch).toBe(6);
  });

  it.each([
    ['missing', [], 4, 'user_missing'],
    ['inactive', [{ id: userId, status: 'disabled', authEpoch: 4 }], 4, 'user_inactive'],
    ['epoch-mismatched', [{ id: userId, status: 'active', authEpoch: 5 }], 4, 'auth_epoch_mismatch'],
  ])('denies an %s live user before any Redis lookup', async (_case, rows, tokenEpoch, reason) => {
    dbState.liveUserRows = rows;
    vi.mocked(isJtiRevoked).mockRejectedValue(new Error('redis unavailable'));
    vi.mocked(isGrantRevoked).mockRejectedValue(new Error('redis unavailable'));
    const token = await mintToken({
      sub: userId,
      partner_id: partnerId,
      org_id: orgId,
      auth_epoch: tokenEpoch,
      jti: 'must-not-reach-redis-jti',
      grant_id: 'must-not-reach-redis-grant',
    });
    const next = vi.fn();

    await expectUnauthorized(
      createContext({ Authorization: `Bearer ${token}` }),
      `oauth live authorization denied: ${reason}`,
      next,
    );
    expect(isJtiRevoked).not.toHaveBeenCalled();
    expect(isGrantRevoked).not.toHaveBeenCalled();
    expect(assertActiveTenantContext).not.toHaveBeenCalled();
  });

  it('accepts a claimless compatibility token before the deadline only after an active live lookup', async () => {
    envState.authEpochEnforceAfter = new Date('2099-01-01T00:00:00.000Z');
    dbState.liveUserRows = [{ id: userId, status: 'active', authEpoch: 12, grantActive: true }];
    const result = await assertLiveOAuthUser(
      { sub: userId },
      new Date('2098-12-31T23:59:59.999Z'),
    );

    expect(result).toEqual({
      ok: true,
      userId,
      authEpoch: 12,
      legacyClaim: true,
      // No grant id was asked about, so the join answers nothing. `null` is
      // "not asked" and must stay distinct from `false` ("asked, and dead").
      grantActive: null,
      grantMcpDomains: undefined,
    });
    expect(vi.mocked(db.select)).toHaveBeenCalled();
  });

  it('reports grantActive from the joined row when a grant id is supplied', async () => {
    dbState.liveUserRows = [{ id: userId, status: 'active', authEpoch: 3, grantActive: false }];
    await expect(
      assertLiveOAuthUser({ sub: userId, auth_epoch: 3 }, new Date(), { grantId: 'grant-dead' }),
    ).resolves.toEqual(expect.objectContaining({ ok: true, grantActive: false }));

    dbState.liveUserRows = [{ id: userId, status: 'active', authEpoch: 3, grantActive: true }];
    await expect(
      assertLiveOAuthUser({ sub: userId, auth_epoch: 3 }, new Date(), { grantId: 'grant-live' }),
    ).resolves.toEqual(expect.objectContaining({ ok: true, grantActive: true }));
  });

  it('rejects a claimless token exactly at and after the compatibility deadline', async () => {
    envState.authEpochEnforceAfter = new Date('2026-08-06T00:30:00.000Z');
    dbState.liveUserRows = [{ id: userId, status: 'active', authEpoch: 12, grantActive: true }];

    await expect(
      assertLiveOAuthUser({ sub: userId }, new Date('2026-08-06T00:30:00.000Z')),
    ).resolves.toEqual({
      ok: false,
      status: 401,
      reason: 'legacy_claim_expired',
    });
    await expect(
      assertLiveOAuthUser({ sub: userId }, new Date('2026-08-06T00:30:00.001Z')),
    ).resolves.toEqual({
      ok: false,
      status: 401,
      reason: 'legacy_claim_expired',
    });
  });

  it('returns a retryable 503 result when live database state is unavailable', async () => {
    dbState.liveUserError = new Error('database unavailable');

    await expect(
      assertLiveOAuthUser({ sub: userId, auth_epoch: 1 }, new Date()),
    ).resolves.toEqual({
      ok: false,
      status: 503,
      reason: 'live_state_unavailable',
    });
  });

  it('rejects a valid token with a revoked jti', async () => {
    vi.mocked(isJtiRevoked).mockResolvedValue(true);
    const token = await mintToken({
      sub: userId,
      partner_id: partnerId,
      org_id: orgId,
      auth_epoch: 1,
      jti: 'revoked-jti',
    });

    await expectUnauthorized(createContext({ Authorization: `Bearer ${token}` }), 'token revoked');
    expect(isJtiRevoked).toHaveBeenCalledWith('revoked-jti');
  });

  it('rejects a valid token whose Grant has been revoked, even if the jti itself is not revoked', async () => {
    // The grant-wide revocation path is what makes "Revoke" on a connected
    // app or POST /oauth/token/revocation with a refresh token actually kill
    // every in-flight access JWT minted under the same Grant. Without this
    // check the access tokens would survive until natural ~10-minute expiry.
    vi.mocked(isJtiRevoked).mockResolvedValue(false);
    vi.mocked(isGrantRevoked).mockResolvedValue(true);
    const token = await mintToken({
      sub: userId,
      partner_id: partnerId,
      org_id: orgId,
      auth_epoch: 1,
      jti: 'still-valid-jti',
      grant_id: 'revoked-grant',
    });

    await expectUnauthorized(createContext({ Authorization: `Bearer ${token}` }), 'token revoked');
    expect(isGrantRevoked).toHaveBeenCalledWith('revoked-grant');
  });

  it('rejects a token missing partner_id', async () => {
    const token = await mintToken({ sub: userId, org_id: orgId });

    await expectUnauthorized(createContext({ Authorization: `Bearer ${token}` }), 'token missing required claims');
  });

  it('rejects a token missing sub', async () => {
    const token = await mintToken({ partner_id: partnerId, org_id: orgId });

    await expectUnauthorized(createContext({ Authorization: `Bearer ${token}` }), 'token missing required claims');
    expect(db).toBeDefined();
    expect(vi.mocked(db.select)).not.toHaveBeenCalled();
    expect(isJtiRevoked).not.toHaveBeenCalled();
  });

  it('rejects OAuth bearer tokens for inactive or deleted tenant contexts', async () => {
    vi.mocked(assertActiveTenantContext).mockRejectedValue(new TenantInactiveError('Partner is not active'));
    const token = await mintToken({
      sub: userId,
      partner_id: partnerId,
      org_id: orgId,
      jti: 'inactive-tenant-jti',
    });

    await expectUnauthorized(createContext({ Authorization: `Bearer ${token}` }), 'tenant inactive');
  });

  it('asserts tenant context in strictForOauth mode (Task 15 / MCP H-1)', async () => {
    // Pin the contract: OAuth bearer auth MUST call assertActiveTenantContext
    // with { strictForOauth: true } so partners in `pending`/`suspended`/
    // `churned` status are rejected at request time — even though first-party
    // session JWTs (auth.ts) admit `pending` so partnerGuard can redirect to
    // billing. The lax behavior is correct for the dashboard cookie path but
    // wrong for OAuth bearers; this guards against future refactors that
    // accidentally drop the flag.
    const token = await mintToken({
      sub: userId,
      partner_id: partnerId,
      org_id: null,
      scope: 'mcp:read',
      jti: 'strict-flag-partner-jti',
    });
    dbState.rows = [
      [{ orgAccess: 'all', orgIds: null }],
      [],
    ];

    await bearerTokenAuthMiddleware(createContext({ Authorization: `Bearer ${token}` }), vi.fn());

    expect(assertActiveTenantContext).toHaveBeenCalledWith(
      {
        scope: 'partner',
        partnerId,
        orgId: null,
      },
      { strictForOauth: true },
    );
  });

  it('rejects bearer when partner status is pending (strictForOauth mode)', async () => {
    // Semantic test: a `pending` partner — which a first-party session JWT
    // would admit — must be rejected when authenticating via OAuth bearer.
    // The strict variant of the helper enforces this; here we simulate it
    // by having the mocked helper reject as it would for any non-`active`
    // status under `{ strictForOauth: true }`.
    vi.mocked(assertActiveTenantContext).mockImplementation(async (_ctx, opts) => {
      if (opts?.strictForOauth) {
        throw new TenantInactiveError('Partner is not active');
      }
    });
    const token = await mintToken({
      sub: userId,
      partner_id: partnerId,
      org_id: orgId,
      jti: 'pending-partner-jti',
    });

    await expectUnauthorized(createContext({ Authorization: `Bearer ${token}` }), 'tenant inactive');
  });

  it('mcp:write no longer implicitly grants ai:execute (Task 24 / MCP MED-4 — legacy cutoff 2026-05-15 has passed)', async () => {
    // Pre-2026-05-15 the bearer middleware expanded `mcp:write` to also
    // include `ai:execute` so 14-day live refresh tokens issued before the
    // scope split kept working without re-consent. That migration window has
    // closed: any token still presenting only `mcp:write` must now be denied
    // ai:execute and re-consent to obtain `mcp:execute` for tool execution.
    const { _resetLegacyMcpWriteWarningsForTests } = await import('./bearerTokenAuth');
    _resetLegacyMcpWriteWarningsForTests();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const token = await mintToken({
      sub: userId,
      partner_id: partnerId,
      org_id: orgId,
      scope: 'mcp:read mcp:write',
      jti: 'org-token-jti',
    });
    const c = createContext({ Authorization: `Bearer ${token}` });
    const next = vi.fn();

    await bearerTokenAuthMiddleware(c, next);

    // ai:write is still granted (mcp:write → ai:read + ai:write).
    // ai:execute is NOT granted — that now requires mcp:execute.
    expect(c.get('apiKey')).toEqual({
      id: 'oauth:org-token-jti',
      oauthGrantId: 'grant-test-default',
      orgId,
      partnerId,
      name: 'OAuth bearer',
      keyPrefix: 'oauth',
      scopes: ['mcp:read', 'mcp:write', 'ai:read', 'ai:write'],
      rateLimit: 1000,
      oauthAuthEpoch: 1,
      createdBy: userId,
    });
    expect(c.get('apiKeyOrgId')).toBe(orgId);
    // MCP-OAUTH-06: an org-scoped bearer must NOT carry a partner-axis
    // allowlist. accessiblePartnerIds is [] so breeze_has_partner_access()
    // fails for it — no broad partner-wide visibility. currentPartnerId is
    // retained so the read-only catalog branch (scripts/alert_templates/…)
    // still resolves the caller's own partner-owned rows.
    expect(withRequestDbAccessContext).toHaveBeenCalledWith(
      {
        scope: 'organization',
        orgId,
        accessibleOrgIds: [orgId],
        accessiblePartnerIds: [],
        userId,
        currentPartnerId: partnerId,
      },
      expect.any(Function)
    );
    expect(next).toHaveBeenCalledOnce();
    // One-time deprecation warning is emitted per client_id so operators can
    // see who still holds pre-split tokens. The grant itself is denied.
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('maps mcp:execute to internal execute scope', async () => {
    const token = await mintToken({
      sub: userId,
      partner_id: partnerId,
      org_id: orgId,
      scope: 'mcp:read mcp:write mcp:execute',
      jti: 'execute-token-jti',
    });
    const c = createContext({ Authorization: `Bearer ${token}` });
    const next = vi.fn();

    await bearerTokenAuthMiddleware(c, next);

    expect(c.get('apiKey')).toMatchObject({
      scopes: ['mcp:read', 'mcp:write', 'mcp:execute', 'ai:read', 'ai:write', 'ai:execute'],
    });
    expect(next).toHaveBeenCalledOnce();
  });

  it('rejects org-scoped bearer tokens for an actively blocked OAuth client', async () => {
    dbState.rows = [[{ orgId }]];
    const token = await mintToken({
      sub: userId,
      partner_id: partnerId,
      org_id: orgId,
      scope: 'mcp:read',
      jti: 'org-blocked-client-jti',
      client_id: 'client-blocked-for-org',
    });
    const next = vi.fn();

    await expect(
      bearerTokenAuthMiddleware(createContext({ Authorization: `Bearer ${token}` }), next)
    ).rejects.toMatchObject({
      status: 403,
      message: 'oauth client blocked for this organization',
    });
    expect(next).not.toHaveBeenCalled();
  });

  it('preserves grant_id for stable MCP session and rate-limit ownership', async () => {
    const token = await mintToken({
      sub: userId,
      partner_id: partnerId,
      org_id: orgId,
      scope: 'mcp:read',
      jti: 'access-token-jti',
      grant_id: 'grant-stable-id',
    });
    const c = createContext({ Authorization: `Bearer ${token}` });
    const next = vi.fn();

    await bearerTokenAuthMiddleware(c, next);

    expect(c.get('apiKey')).toMatchObject({
      id: 'oauth:access-token-jti',
      oauthGrantId: 'grant-stable-id',
    });
    expect(next).toHaveBeenCalledOnce();
  });

  it('rejects a bearer whose Redis marker expired but whose Grant is durably revoked', async () => {
    // Redis says nothing (marker lapsed); the durable join says the Grant is
    // gone. The durable answer is the authority.
    dbState.liveUserRows = [{ id: userId, status: 'active', authEpoch: 1, grantActive: false }];
    const token = await mintToken({
      sub: userId,
      partner_id: partnerId,
      org_id: orgId,
      scope: 'mcp:read',
      jti: 'durable-revocation-jti',
      grant_id: 'durably-revoked-grant',
    });
    const next = vi.fn();

    await expectUnauthorized(
      createContext({ Authorization: `Bearer ${token}` }),
      'token revoked',
      next,
    );
    expect(isGrantRevoked).toHaveBeenCalledWith('durably-revoked-grant');
  });

  it('resolves the durable Grant in the SAME query as the live user (one round-trip)', async () => {
    // Two sequential system-context queries per accepted bearer doubled pool
    // pressure on the hottest OAuth path for no isolation benefit.
    const token = await mintToken({
      sub: userId,
      partner_id: partnerId,
      org_id: orgId,
      scope: 'mcp:read',
      jti: 'single-roundtrip-jti',
      grant_id: 'grant-single-roundtrip',
    });
    const next = vi.fn();

    await bearerTokenAuthMiddleware(createContext({ Authorization: `Bearer ${token}` }), next);

    expect(next).toHaveBeenCalledOnce();
    expect(dbState.liveUserJoins).toHaveLength(1);
    const join = dbState.liveUserJoins[0]!;
    expect(join.table).toBe(oauthGrants);
    const { columns, sql } = inspectClause(join.on);
    expect(columns).toEqual(expect.arrayContaining([
      oauthGrants.id.name,
      oauthGrants.revokedAt.name,
      oauthGrants.expiresAt.name,
    ]));
    expect(sql).toContain('is null');
    expect(sql).toContain('>=');
  });

  describe('B-W02 (#6156): bearer 401s carry the challenge', () => {
    // Through a real Hono app whose onError rebuilds the body the way
    // apps/api/src/index.ts does (it ignores HTTPException#res), proving the
    // header set on the context before the throw survives.
    async function requestThroughApp(authorization: string) {
      const { Hono } = await import('hono');
      const { HTTPException } = await import('hono/http-exception');
      const app = new Hono();
      app.use('*', bearerTokenAuthMiddleware);
      app.get('/mcp', (c) => c.json({ ok: true }));
      app.onError((err, c) => {
        if (err instanceof HTTPException) return c.json({ error: err.message }, err.status);
        return c.json({ error: 'Internal Server Error' }, 500);
      });
      return app.request('/mcp', { headers: { Authorization: authorization } });
    }
    const CHALLENGE =
      'Bearer realm="breeze", error="invalid_token", resource_metadata="https://issuer.test/.well-known/oauth-protected-resource", scope="mcp:read mcp:write mcp:execute"';

    it('expired-token 401 carries the bearer challenge', async () => {
      const token = await mintToken({ sub: userId, partner_id: partnerId, org_id: orgId, scope: 'mcp:read' }, { ttlSeconds: -60 });
      const res = await requestThroughApp(`Bearer ${token}`);
      expect(res.status).toBe(401);
      expect(res.headers.get('www-authenticate')).toBe(CHALLENGE);
    });

    it('revoked-grant and live-authorization 401s carry it too', async () => {
      dbState.liveUserRows = [{ id: userId, status: 'active', authEpoch: 1, grantActive: false, mcpDomains: null }];
      const revoked = await requestThroughApp(`Bearer ${await mintToken({ sub: userId, partner_id: partnerId, org_id: orgId, jti: 'j-rev' })}`);
      expect(revoked.status).toBe(401);
      expect(revoked.headers.get('www-authenticate')).toBe(CHALLENGE);

      dbState.liveUserRows = [{ id: userId, status: 'disabled', authEpoch: 1, grantActive: true, mcpDomains: null }];
      const inactive = await requestThroughApp(`Bearer ${await mintToken({ sub: userId, partner_id: partnerId, org_id: orgId, jti: 'j-inactive' })}`);
      expect(inactive.status).toBe(401);
      expect(inactive.headers.get('www-authenticate')).toBe(CHALLENGE);
    });

    it('a 503 (verification unavailable) carries no challenge', async () => {
      dbState.liveUserError = new Error('db down');
      const res = await requestThroughApp(`Bearer ${await mintToken({ sub: userId, partner_id: partnerId, org_id: orgId, jti: 'j-503' })}`);
      expect(res.status).toBe(503);
      expect(res.headers.get('www-authenticate')).toBeNull();
    });
  });

  describe('B-W02 (#6156): grant mcp_domains', () => {
    const mint = (grantId: string, jti: string) => mintToken({
      sub: userId,
      partner_id: partnerId,
      org_id: orgId,
      scope: 'mcp:read',
      jti,
      grant_id: grantId,
    });
    const liveUserSelects = () => vi.mocked(db.select).mock.calls
      .map((call) => call[0] as Record<string, unknown> | undefined)
      .filter((selection) => selection && 'authEpoch' in selection);

    it('mcpDomains comes from the grant row in the same live query', async () => {
      dbState.liveUserRows = [{ id: userId, status: 'active', authEpoch: 1, grantActive: true, mcpDomains: ['devices'] }];
      const c = createContext({ Authorization: `Bearer ${await mint('grant-domains', 'jti-domains')}` });
      const next = vi.fn();

      await bearerTokenAuthMiddleware(c, next);

      expect(next).toHaveBeenCalledOnce();
      expect((c.get('apiKey') as { mcpDomains: unknown }).mcpDomains).toEqual(['devices']);
      // One round-trip: the live-user query selects the column; no second grant query.
      const selects = liveUserSelects();
      expect(selects).toHaveLength(1);
      expect(selects[0]).toHaveProperty('mcpDomains');
      expect(dbState.liveUserJoins).toHaveLength(1);
      expect(vi.mocked(db.select)).toHaveBeenCalledTimes(1);
    });

    it('two grants for one client resolve their own domains', async () => {
      const contexts: unknown[] = [];
      for (const [grantId, domains] of [['grant-a', ['devices']], ['grant-b', null]] as const) {
        dbState.liveUserRows = [{ id: userId, status: 'active', authEpoch: 1, grantActive: true, mcpDomains: domains }];
        const token = await mintToken({
          sub: userId, partner_id: partnerId, org_id: orgId, scope: 'mcp:read',
          jti: `jti-${grantId}`, grant_id: grantId, client_id: 'shared-client',
        });
        const c = createContext({ Authorization: `Bearer ${token}` });
        await bearerTokenAuthMiddleware(c, vi.fn());
        contexts.push(c.get('apiKey'));
      }
      expect(contexts[0]).toMatchObject({ oauthGrantId: 'grant-a', oauthClientId: 'shared-client', mcpDomains: ['devices'] });
      expect(contexts[1]).toMatchObject({ oauthGrantId: 'grant-b', oauthClientId: 'shared-client', mcpDomains: null });
    });

    it('inactive grant never reaches the context with a NULL (unrestricted) mcpDomains', async () => {
      // A revoked/expired Grant's LEFT JOIN side is NULL, which would read as
      // unrestricted — safe only because grantActive=false 401s first.
      dbState.liveUserRows = [{ id: userId, status: 'active', authEpoch: 1, grantActive: false, mcpDomains: null }];
      const c = createContext({ Authorization: `Bearer ${await mint('grant-dead', 'jti-dead')}` });
      await expectUnauthorized(c, 'token revoked');
      expect(c.get('apiKey')).toBeUndefined();
    });

    it('assertLiveOAuthUser reports grantMcpDomains only for a live grant', async () => {
      dbState.liveUserRows = [{ id: userId, status: 'active', authEpoch: 3, grantActive: true, mcpDomains: ['tickets'] }];
      await expect(
        assertLiveOAuthUser({ sub: userId, auth_epoch: 3 }, new Date(), { grantId: 'g' }),
      ).resolves.toEqual(expect.objectContaining({ ok: true, grantActive: true, grantMcpDomains: ['tickets'] }));
      dbState.liveUserRows = [{ id: userId, status: 'active', authEpoch: 3, grantActive: false, mcpDomains: null }];
      await expect(
        assertLiveOAuthUser({ sub: userId, auth_epoch: 3 }, new Date(), { grantId: 'g' }),
      ).resolves.toEqual(expect.objectContaining({ ok: true, grantActive: false, grantMcpDomains: undefined }));
    });
  });

  describe('#12429: grant mcp_tool_list_mode', () => {
    it('comes from the grant row in the same live query, per grant', async () => {
      const contexts: unknown[] = [];
      for (const [grantId, mode] of [['grant-a', 'progressive'], ['grant-b', 'full'], ['grant-c', null]] as const) {
        dbState.liveUserRows = [{ id: userId, status: 'active', authEpoch: 1, grantActive: true, mcpDomains: null, mcpToolListMode: mode }];
        const token = await mintToken({
          sub: userId, partner_id: partnerId, org_id: orgId, scope: 'mcp:read',
          jti: `jti-${grantId}`, grant_id: grantId, client_id: 'shared-client',
        });
        const c = createContext({ Authorization: `Bearer ${token}` });
        await bearerTokenAuthMiddleware(c, vi.fn());
        contexts.push(c.get('apiKey'));
      }
      expect(contexts[0]).toMatchObject({ oauthGrantId: 'grant-a', mcpToolListMode: 'progressive' });
      expect(contexts[1]).toMatchObject({ oauthGrantId: 'grant-b', mcpToolListMode: 'full' });
      expect(contexts[2]).toMatchObject({ oauthGrantId: 'grant-c', mcpToolListMode: null });
      const liveSelects = vi.mocked(db.select).mock.calls
        .map((call) => call[0] as Record<string, unknown> | undefined)
        .filter((selection) => selection && 'authEpoch' in selection);
      expect(liveSelects).toHaveLength(3);
      for (const selection of liveSelects) expect(selection).toHaveProperty('mcpToolListMode');
    });

    it('assertLiveOAuthUser reports it only for a live grant, on both claim paths', async () => {
      for (const claims of [{ sub: userId, auth_epoch: 3 }, { sub: userId }]) {
        dbState.liveUserRows = [{ id: userId, status: 'active', authEpoch: 3, grantActive: true, mcpDomains: null, mcpToolListMode: 'progressive' }];
        await expect(assertLiveOAuthUser(claims, new Date(), { grantId: 'g' }))
          .resolves.toEqual(expect.objectContaining({ ok: true, grantMcpToolListMode: 'progressive' }));
        dbState.liveUserRows = [{ id: userId, status: 'active', authEpoch: 3, grantActive: false, mcpDomains: null, mcpToolListMode: 'progressive' }];
        await expect(assertLiveOAuthUser(claims, new Date(), { grantId: 'g' }))
          .resolves.toEqual(expect.objectContaining({ ok: true, grantActive: false, grantMcpToolListMode: undefined }));
      }
    });
  });

  it('rejects a bearer without a durable Grant identifier', async () => {
    const token = await mintToken({
      sub: userId,
      partner_id: partnerId,
      org_id: orgId,
      scope: 'mcp:read',
      jti: 'missing-grant-jti',
      grant_id: undefined,
    });
    const next = vi.fn();

    await expectUnauthorized(
      createContext({ Authorization: `Bearer ${token}` }),
      'token missing required claims',
      next,
    );
  });

  it('fails closed with 503 when durable Grant status cannot be read', async () => {
    // The Grant now rides along in the live-user query, so a failure there is
    // uncertainty about BOTH facts. It must never be admitted as "active".
    dbState.liveUserError = new Error('database unavailable');
    const token = await mintToken({
      sub: userId,
      partner_id: partnerId,
      org_id: orgId,
      scope: 'mcp:read',
      jti: 'grant-read-error-jti',
      grant_id: 'grant-read-error',
    });
    const next = vi.fn();

    await expect(
      bearerTokenAuthMiddleware(createContext({ Authorization: `Bearer ${token}` }), next),
    ).rejects.toMatchObject({
      status: 503,
      message: expect.stringContaining('temporarily unavailable'),
    });
    expect(next).not.toHaveBeenCalled();
  });

  it('sets partner-scope API key context when org_id is null and resolves the partner org allowlist (M-B1)', async () => {
    // Defense-in-depth: partner-scope tokens used to pass `accessibleOrgIds: null`
    // to withRequestDbAccessContext, which downstream auth.orgCondition() interprets
    // as "system, no filter". This regression test pins the new behavior:
    // we resolve the actual partner→org list (via partner_users + organizations
    // under system DB context) and pass it through.
    const orgA = '44444444-4444-4444-8444-444444444444';
    const orgB = '55555555-5555-5555-8555-555555555555';
    // Resolver does: SELECT partner_users (membership), then SELECT organizations.
    dbState.rows = [
      [{ orgAccess: 'all', orgIds: null }],
      [{ id: orgA }, { id: orgB }],
    ];

    const token = await mintToken({
      sub: userId,
      partner_id: partnerId,
      org_id: null,
      scope: 'mcp:read',
      jti: 'partner-token-jti',
    });
    const c = createContext({ Authorization: `Bearer ${token}` });
    const next = vi.fn();

    await bearerTokenAuthMiddleware(c, next);

    expect(c.get('apiKey')).toEqual({
      id: 'oauth:partner-token-jti',
      oauthGrantId: 'grant-test-default',
      orgId: null,
      partnerId,
      name: 'OAuth bearer',
      keyPrefix: 'oauth',
      scopes: ['mcp:read', 'ai:read'],
      rateLimit: 1000,
      oauthAuthEpoch: 1,
      createdBy: userId,
    });
    expect(c.get('apiKeyOrgId')).toBeUndefined();
    expect(withRequestDbAccessContext).toHaveBeenCalledWith(
      {
        scope: 'partner',
        orgId: null,
        accessibleOrgIds: [orgA, orgB],
        accessiblePartnerIds: [partnerId],
        userId,
        currentPartnerId: partnerId,
      },
      expect.any(Function)
    );
    expect(next).toHaveBeenCalledOnce();

    const orgPredicate = dbState.wherePredicates[1];
    const facts = collectPredicateFacts(orgPredicate);
    expect(facts.columns).toEqual(expect.arrayContaining(['partner_id', 'status', 'deleted_at']));
    expect(facts.params).toEqual(expect.arrayContaining(['active', 'trial']));
  });

  it('removes orgs with active OAuth client blocks from partner-scope bearer access', async () => {
    const blockedOrg = '44444444-4444-4444-8444-444444444444';
    const allowedOrg = '55555555-5555-5555-8555-555555555555';
    dbState.rows = [
      [{ orgAccess: 'all', orgIds: null }],
      [{ id: blockedOrg }, { id: allowedOrg }],
      [{ orgId: blockedOrg }],
    ];

    const token = await mintToken({
      sub: userId,
      partner_id: partnerId,
      org_id: null,
      scope: 'mcp:read',
      jti: 'partner-blocked-client-jti',
      client_id: 'client-blocked-in-one-org',
    });
    const c = createContext({ Authorization: `Bearer ${token}` });
    const next = vi.fn();

    await bearerTokenAuthMiddleware(c, next);

    expect(c.get('apiKey')).toMatchObject({
      id: 'oauth:partner-blocked-client-jti',
      orgId: null,
      partnerId,
      oauthClientId: 'client-blocked-in-one-org',
    });
    expect(withRequestDbAccessContext).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: 'partner',
        accessibleOrgIds: [allowedOrg],
      }),
      expect.any(Function)
    );
    expect(next).toHaveBeenCalledOnce();
  });

  // B-W03 (#6157, D-B20): a CIMD client's id is its metadata-document URL;
  // org blocks key on that same id, so they apply unchanged.
  it('a CIMD client honours an org block', async () => {
    const cimdClientId = 'https://client.example.com/oauth/metadata.json';
    const blockedOrg = '44444444-4444-4444-8444-444444444444';
    const allowedOrg = '55555555-5555-5555-8555-555555555555';
    dbState.rows = [
      [{ orgAccess: 'all', orgIds: null }],
      [{ id: blockedOrg }, { id: allowedOrg }],
      [{ orgId: blockedOrg }],
    ];
    const token = await mintToken({
      sub: userId,
      partner_id: partnerId,
      org_id: null,
      scope: 'mcp:read',
      jti: 'cimd-client-jti',
      client_id: cimdClientId,
    });
    const c = createContext({ Authorization: `Bearer ${token}` });
    const next = vi.fn();

    await bearerTokenAuthMiddleware(c, next);

    expect(c.get('apiKey')).toMatchObject({ oauthClientId: cimdClientId });
    expect(collectPredicateFacts(dbState.wherePredicates[2]).params).toContain(cimdClientId);
    expect(withRequestDbAccessContext).toHaveBeenCalledWith(
      expect.objectContaining({ scope: 'partner', accessibleOrgIds: [allowedOrg] }),
      expect.any(Function),
    );
    expect(next).toHaveBeenCalledOnce();
  });

  it('passes [] (not null) for partner-scope tokens whose partner has no orgs (M-B1)', async () => {
    // Edge case: a brand-new partner with no orgs. Resolver returns []. We
    // MUST pass [] to withRequestDbAccessContext — passing null would be the
    // historical "system, no filter" shape that defeats defense-in-depth.
    dbState.rows = [
      [{ orgAccess: 'all', orgIds: null }],
      [],
    ];

    const token = await mintToken({
      sub: userId,
      partner_id: partnerId,
      org_id: null,
      scope: 'mcp:read',
      jti: 'partner-empty-token-jti',
    });
    const c = createContext({ Authorization: `Bearer ${token}` });
    const next = vi.fn();

    await bearerTokenAuthMiddleware(c, next);

    expect(withRequestDbAccessContext).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: 'partner',
        accessibleOrgIds: [],
      }),
      expect.any(Function)
    );
  });

  it('passes [] for partner-scope tokens whose user has no partner_users membership (M-B1)', async () => {
    // The user is no longer a member of the partner — happens when an admin
    // revokes membership but a token is mid-flight. Resolver returns []
    // immediately; the middleware MUST still pass [] (not null) so any
    // downstream query produces zero rows instead of system-wide.
    dbState.rows = [[]];

    const token = await mintToken({
      sub: userId,
      partner_id: partnerId,
      org_id: null,
      scope: 'mcp:read',
      jti: 'no-membership-jti',
    });
    const c = createContext({ Authorization: `Bearer ${token}` });
    const next = vi.fn();

    await bearerTokenAuthMiddleware(c, next);

    expect(withRequestDbAccessContext).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: 'partner',
        accessibleOrgIds: [],
        // No membership row → no partner axis either, consistent with the
        // empty org list.
        accessiblePartnerIds: [],
      }),
      expect.any(Function)
    );
  });

  it('keeps the partner axis for a member whose orgAccess is none', async () => {
    dbState.rows = [[{ orgAccess: 'none', orgIds: null }]];

    const token = await mintToken({
      sub: userId,
      partner_id: partnerId,
      org_id: null,
      scope: 'mcp:read',
      jti: 'member-no-orgs-jti',
    });
    const c = createContext({ Authorization: `Bearer ${token}` });
    const next = vi.fn();

    await bearerTokenAuthMiddleware(c, next);

    expect(withRequestDbAccessContext).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: 'partner',
        accessibleOrgIds: [],
        accessiblePartnerIds: [partnerId],
      }),
      expect.any(Function)
    );
  });

  it('skips the ambient withRequestDbAccessContext wrap when the MCP tenant-tool-call flag is set (org token)', async () => {
    const token = await mintToken({
      sub: userId,
      partner_id: partnerId,
      org_id: orgId,
      jti: 'org-token-skip-ambient-jti',
    });
    const c = createContext({ Authorization: `Bearer ${token}` });
    c.set(MCP_SKIP_AMBIENT_DB_CONTEXT_KEY, true);
    const next = vi.fn();

    await bearerTokenAuthMiddleware(c, next);

    expect(next).toHaveBeenCalled();
    expect(withRequestDbAccessContext).not.toHaveBeenCalled();
  });

  it('still wraps the ambient context for an ordinary org-token request (flag unset)', async () => {
    const token = await mintToken({
      sub: userId,
      partner_id: partnerId,
      org_id: orgId,
      jti: 'org-token-ambient-jti',
    });
    const c = createContext({ Authorization: `Bearer ${token}` });
    const next = vi.fn();

    await bearerTokenAuthMiddleware(c, next);

    expect(next).toHaveBeenCalled();
    expect(withRequestDbAccessContext).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['the request-long wrap', false],
    ['the MCP self-managed tool call (no wrap)', true],
  ])('runs the rest of the request with DB_REQUEST_STATEMENT_TIMEOUT_MS as the budget: %s', async (_label, skip) => {
    const original = process.env.DB_REQUEST_STATEMENT_TIMEOUT_MS;
    process.env.DB_REQUEST_STATEMENT_TIMEOUT_MS = '4321';
    try {
      const token = await mintToken({
        sub: userId,
        partner_id: partnerId,
        org_id: orgId,
        jti: `org-token-budget-${skip ? 'skip' : 'wrap'}-jti`,
      });
      const c = createContext({ Authorization: `Bearer ${token}` });
      if (skip) c.set(MCP_SKIP_AMBIENT_DB_CONTEXT_KEY, true);
      let seen: number | undefined;
      const next = vi.fn(async () => { seen = getRequestStatementBudgetMs(); });

      await bearerTokenAuthMiddleware(c, next);

      expect(next).toHaveBeenCalledOnce();
      expect(withRequestDbAccessContext).toHaveBeenCalledTimes(skip ? 0 : 1);
      expect(seen).toBe(4321);
      expect(getRequestStatementBudgetMs()).toBeUndefined();
    } finally {
      if (original === undefined) delete process.env.DB_REQUEST_STATEMENT_TIMEOUT_MS;
      else process.env.DB_REQUEST_STATEMENT_TIMEOUT_MS = original;
    }
  });
});

describe('OAUTH_AUTH_EPOCH_ENFORCE_AFTER parsing', () => {
  it('accepts an absolute ISO timestamp and normalizes it to a Date', async () => {
    const actualEnv = await vi.importActual<typeof import('../config/env')>('../config/env');

    expect(
      actualEnv.parseOAuthAuthEpochEnforceAfter('2026-08-06T00:30:00Z', {
        oauthEnabled: true,
        nodeEnv: 'production',
      }),
    ).toEqual(new Date('2026-08-06T00:30:00.000Z'));
  });

  it.each([
    '2026-08-06',
    '2026-08-06T00:30:00',
    'not-a-date',
  ])('rejects non-absolute deadline %j', async (value) => {
    const actualEnv = await vi.importActual<typeof import('../config/env')>('../config/env');

    expect(() =>
      actualEnv.parseOAuthAuthEpochEnforceAfter(value, {
        oauthEnabled: true,
        nodeEnv: 'production',
      }),
    ).toThrow(/absolute ISO timestamp/i);
  });

  it.each(['production', 'staging'])(
    'requires the deadline when OAuth is enabled in %s',
    async (nodeEnv) => {
      const actualEnv = await vi.importActual<typeof import('../config/env')>('../config/env');

      expect(() =>
        actualEnv.parseOAuthAuthEpochEnforceAfter('', {
          oauthEnabled: true,
          nodeEnv,
        }),
      ).toThrow(/OAUTH_AUTH_EPOCH_ENFORCE_AFTER is required/i);
    },
  );

  it('allows an unset deadline when OAuth is disabled or outside production/staging', async () => {
    const actualEnv = await vi.importActual<typeof import('../config/env')>('../config/env');

    expect(
      actualEnv.parseOAuthAuthEpochEnforceAfter('', {
        oauthEnabled: false,
        nodeEnv: 'production',
      }),
    ).toBeNull();
    expect(
      actualEnv.parseOAuthAuthEpochEnforceAfter('', {
        oauthEnabled: true,
        nodeEnv: 'test',
      }),
    ).toBeNull();
  });
});

describe('legacy mcp:write warning', () => {
  it('warns once per client and keeps the warned-client set bounded', async () => {
    const mod = await import('./bearerTokenAuth');
    const count = (mod as unknown as { _legacyMcpWriteWarnedClientCountForTests: () => number })
      ._legacyMcpWriteWarnedClientCountForTests;
    mod._resetLegacyMcpWriteWarningsForTests();
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      mod.expandOAuthScopes(['mcp:write'], 'client-a');
      mod.expandOAuthScopes(['mcp:write'], 'client-a');
      expect(warnSpy).toHaveBeenCalledTimes(1);

      for (let i = 0; i < 5_000; i += 1) {
        mod.expandOAuthScopes(['mcp:write'], `client-${i}`);
      }
      expect(count()).toBeLessThanOrEqual(1_000);
    } finally {
      warnSpy.mockRestore();
      mod._resetLegacyMcpWriteWarningsForTests();
    }
  });
});
