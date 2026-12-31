import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';

const mocks = vi.hoisted(() => ({
  auth: {} as any,
  select: vi.fn(),
  update: vi.fn(),
  delete: vi.fn(),
  transaction: vi.fn(async (fn: (tx: any) => Promise<unknown>) =>
    fn({ update: mocks.update, delete: mocks.delete }),
  ),
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  // Grant-family revocation is delegated to the central service; the route's
  // job is just authorization (join-row check), scope selection, and 503 on
  // marker-write failure. The service's own behavior is covered in
  // oauth/revocationService.test.ts + the integration suite.
  revokeClientFamilies: vi.fn(async () => ({ grants: 0, refreshTokens: 0, affectedPeople: 0 })),
  permissionDenied: false,
  mfaDenied: false,
  eq: vi.fn((left: unknown, right: unknown) => ({ op: 'eq', left, right })),
  and: vi.fn((...conditions: unknown[]) => ({ op: 'and', conditions })),
}));

vi.mock('drizzle-orm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('drizzle-orm')>();
  return { ...actual, eq: mocks.eq, and: mocks.and };
});

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn(async (c: any, next: any) => {
    c.set('auth', mocks.auth);
    await next();
  }),
  requireScope: vi.fn((...scopes: string[]) => async (c: any, next: any) => {
    if (!scopes.includes(mocks.auth.scope)) return c.json({ error: 'Insufficient scope' }, 403);
    return next();
  }),
  requirePermission: vi.fn(() => async (c: any, next: any) => {
    if (mocks.permissionDenied) return c.json({ error: 'Permission denied' }, 403);
    return next();
  }),
  requireMfa: vi.fn(() => async (c: any, next: any) => {
    if (mocks.mfaDenied) return c.json({ error: 'MFA required', code: 'MFA_REQUIRED' }, 403);
    return next();
  }),
}));

vi.mock('../db', () => ({
  db: {
    select: mocks.select,
    update: mocks.update,
    delete: mocks.delete,
    transaction: mocks.transaction,
  },
  runOutsideDbContext: mocks.runOutsideDbContext,
  withSystemDbAccessContext: mocks.withSystemDbAccessContext,
}));

vi.mock('../db/schema', () => ({
  oauthClients: {
    id: { name: 'id' },
    metadata: { name: 'metadata' },
    createdAt: { name: 'created_at' },
    lastUsedAt: { name: 'last_used_at' },
    disabledAt: { name: 'disabled_at' },
  },
  oauthClientPartnerGrants: {
    clientId: { name: 'client_id' },
    partnerId: { name: 'partner_id' },
  },
}));

const { RetryQueued } = vi.hoisted(() => ({
  RetryQueued: class extends Error {
    constructor(readonly result: { grants: number; refreshTokens: number; affectedPeople?: number }) { super('queued'); }
  },
}));
vi.mock('../oauth/revocationService', () => ({
  revokeClientFamilies: mocks.revokeClientFamilies,
  OAuthRevocationRetryQueuedError: RetryQueued,
}));

vi.mock('../config/env', () => ({ MCP_OAUTH_ENABLED: true }));

const toolListModes = vi.hoisted(() => ({ getPartnerClientToolListModes: vi.fn() }));
vi.mock('../services/mcpConnectionToolListMode', () => toolListModes);

// The query is proved on real Postgres in connectedAppsAuthorizedBy.integration.test.ts.
const people = vi.hoisted(() => ({ getPartnerConnectedAppPeople: vi.fn() }));
vi.mock('../services/connectedAppPeople', () => people);

const audit = vi.hoisted(() => ({ writeRouteAudit: vi.fn() }));
vi.mock('../services/auditEvents', () => audit);

import { connectedAppsRoutes } from './connectedApps';

function resetAuth(partnerId: string | null = 'current-partner') {
  mocks.auth = {
    principal: { kind: 'user_session' },
    user: { id: 'u1', email: 'user@example.com', name: 'User One' },
    token: {},
    partnerId,
    orgId: 'current-org',
    scope: partnerId ? 'partner' : 'system',
    partnerOrgAccess: partnerId ? 'all' : undefined,
    accessibleOrgIds: null,
    orgCondition: vi.fn(),
    canAccessOrg: vi.fn(),
  };
}

function queueSelect(rows: unknown[], mode: 'where' | 'limit' = 'where') {
  const limit = vi.fn(async () => rows);
  const where = mode === 'limit' ? vi.fn(() => ({ limit })) : vi.fn(async () => rows);
  // The GET handler uses .from(...).innerJoin(...).where(...). The DELETE
  // handler uses .from(...).where(...).limit(...) and .from(...).where(...).
  // Expose innerJoin returning the same { where } so a single helper covers
  // both shapes.
  const innerJoin = vi.fn(() => ({ where }));
  const from = vi.fn(() => ({ where, innerJoin }));
  mocks.select.mockImplementationOnce(() => ({ from }));
  return { from, where, limit, innerJoin };
}

function queueUpdate() {
  const where = vi.fn(async () => []);
  const set = vi.fn(() => ({ where }));
  mocks.update.mockImplementationOnce(() => ({ set }));
  return { set, where };
}

function queueDelete() {
  const where = vi.fn(async () => []);
  mocks.delete.mockImplementationOnce(() => ({ where }));
  return { where };
}

function loadApp() {
  const app = new Hono().route('/api/v1/settings/connected-apps', connectedAppsRoutes);
  app.onError((err, c) => {
    if (err instanceof HTTPException) {
      return c.json({ message: err.message }, err.status);
    }
    throw err;
  });
  return app;
}

describe('connectedAppsRoutes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.select.mockReset();
    mocks.update.mockReset();
    mocks.delete.mockReset();
    mocks.revokeClientFamilies.mockReset();
    mocks.revokeClientFamilies.mockResolvedValue({ grants: 0, refreshTokens: 0, affectedPeople: 0 });
    mocks.permissionDenied = false;
    mocks.mfaDenied = false;
    toolListModes.getPartnerClientToolListModes.mockReset();
    toolListModes.getPartnerClientToolListModes.mockResolvedValue((id: string) => (id === 'client-1' ? 'mixed' : null));
    people.getPartnerConnectedAppPeople.mockReset();
    people.getPartnerConnectedAppPeople.mockResolvedValue(() => ({ people: [], count: 0 }));
    resetAuth();
  });

  it.each(['selected', 'none'] as const)(
    'denies a partner member with orgAccess=%s before listing connected apps',
    async (partnerOrgAccess) => {
      mocks.auth.partnerOrgAccess = partnerOrgAccess;
      const res = await loadApp().request('/api/v1/settings/connected-apps');
      expect(res.status).toBe(403);
      expect(mocks.select).not.toHaveBeenCalled();
    },
  );

  it('denies system scope because this partner-pinned route has no target partner parameter', async () => {
    resetAuth(null);
    const res = await loadApp().request('/api/v1/settings/connected-apps');
    expect(res.status).toBe(403);
    expect(mocks.select).not.toHaveBeenCalled();
  });

  it('requires connected-app read permission before listing', async () => {
    mocks.permissionDenied = true;
    const res = await loadApp().request('/api/v1/settings/connected-apps');
    expect(res.status).toBe(403);
    expect(mocks.select).not.toHaveBeenCalled();
  });

  it('returns 403 when auth has no partner scope', async () => {
    resetAuth(null);
    const res = await loadApp().request('/api/v1/settings/connected-apps');
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Insufficient scope' });
    expect(mocks.select).not.toHaveBeenCalled();
  });

  it('returns a shaped client list for the caller partner', async () => {
    queueSelect([
      {
        clientId: 'client-1',
        metadata: { client_name: 'Claude Desktop', redirect_uris: ['https://secret.example/cb'] },
        createdAt: new Date('2026-04-20T12:00:00.000Z'),
        lastUsedAt: new Date('2026-04-22T12:00:00.000Z'),
        disabledAt: null,
      },
      {
        clientId: 'client-2',
        metadata: {},
        createdAt: new Date('2026-04-21T12:00:00.000Z'),
        lastUsedAt: null,
        disabledAt: null,
      },
    ]);
    people.getPartnerConnectedAppPeople.mockResolvedValue((id: string) => (id === 'client-1'
      ? {
          people: [{
            id: 'u2', name: 'Ada', email: 'ada@example.test',
            authorizedAt: new Date('2026-04-21T09:00:00.000Z'), lastUsedAt: null,
          }],
          count: 73,
        }
      : { people: [], count: 0 }));
    const res = await loadApp().request('/api/v1/settings/connected-apps');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      clients: [
        {
          client_id: 'client-1',
          client_name: 'Claude Desktop',
          created_at: '2026-04-20T12:00:00.000Z',
          last_used_at: '2026-04-22T12:00:00.000Z',
          mcp_tool_list_mode: 'mixed',
          authorized_by: [{
            id: 'u2', name: 'Ada', email: 'ada@example.test',
            authorized_at: '2026-04-21T09:00:00.000Z', last_used_at: null,
          }],
          authorized_by_count: 73,
        },
        {
          client_id: 'client-2',
          client_name: 'client-2',
          created_at: '2026-04-21T12:00:00.000Z',
          last_used_at: null,
          mcp_tool_list_mode: null,
          authorized_by: [],
          authorized_by_count: 0,
        },
      ],
    });
    // #12429: summarised for the caller's own partner, and no other.
    expect(toolListModes.getPartnerClientToolListModes).toHaveBeenCalledTimes(1);
    expect(toolListModes.getPartnerClientToolListModes).toHaveBeenCalledWith('current-partner');
    // One read for all apps, for the caller's own partner.
    expect(people.getPartnerConnectedAppPeople).toHaveBeenCalledTimes(1);
    expect(people.getPartnerConnectedAppPeople).toHaveBeenCalledWith('current-partner');
  });

  it('returns an empty client list', async () => {
    queueSelect([]);
    const res = await loadApp().request('/api/v1/settings/connected-apps');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ clients: [] });
  });

  it('omits disabled clients from the connected app list', async () => {
    queueSelect([
      {
        clientId: 'client-1',
        metadata: { client_name: 'Revoked app' },
        createdAt: new Date('2026-04-20T12:00:00.000Z'),
        lastUsedAt: null,
        disabledAt: new Date('2026-04-23T12:00:00.000Z'),
      },
      {
        clientId: 'client-2',
        metadata: { client_name: 'Active app' },
        createdAt: new Date('2026-04-21T12:00:00.000Z'),
        lastUsedAt: null,
        disabledAt: null,
      },
    ]);

    const res = await loadApp().request('/api/v1/settings/connected-apps');

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      clients: [
        {
          client_id: 'client-2',
          client_name: 'Active app',
          created_at: '2026-04-21T12:00:00.000Z',
          last_used_at: null,
          mcp_tool_list_mode: null,
          authorized_by: [],
          authorized_by_count: 0,
        },
      ],
    });
  });

  it('filters GET clients by partner id (via the join table)', async () => {
    queueSelect([]);
    await loadApp().request('/api/v1/settings/connected-apps');
    // After the H2 proper fix, the partner filter is on
    // `oauth_client_partner_grants.partner_id`, not `oauth_clients.partner_id`.
    expect(mocks.eq).toHaveBeenCalledWith(expect.objectContaining({ name: 'partner_id' }), 'current-partner');
  });

  it('DELETE returns 403 when auth has no partner scope and skips DB calls', async () => {
    resetAuth(null);
    const res = await loadApp().request('/api/v1/settings/connected-apps/client-1', {
      method: 'DELETE',
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Insufficient scope' });
    expect(mocks.select).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.delete).not.toHaveBeenCalled();
  });

  it.each(['selected', 'none'] as const)(
    'DELETE denies a partner member with orgAccess=%s before lookup or revocation',
    async (partnerOrgAccess) => {
      mocks.auth.partnerOrgAccess = partnerOrgAccess;
      const res = await loadApp().request('/api/v1/settings/connected-apps/client-1', {
        method: 'DELETE',
      });
      expect(res.status).toBe(403);
      expect(mocks.select).not.toHaveBeenCalled();
      expect(mocks.revokeClientFamilies).not.toHaveBeenCalled();
    },
  );

  it('DELETE requires connected-app management permission before lookup or revocation', async () => {
    mocks.permissionDenied = true;
    const res = await loadApp().request('/api/v1/settings/connected-apps/client-1', {
      method: 'DELETE',
    });
    expect(res.status).toBe(403);
    expect(mocks.select).not.toHaveBeenCalled();
    expect(mocks.revokeClientFamilies).not.toHaveBeenCalled();
  });

  it('DELETE requires MFA before lookup or revocation', async () => {
    mocks.mfaDenied = true;
    const res = await loadApp().request('/api/v1/settings/connected-apps/client-1', {
      method: 'DELETE',
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'MFA required', code: 'MFA_REQUIRED' });
    expect(mocks.select).not.toHaveBeenCalled();
    expect(mocks.revokeClientFamilies).not.toHaveBeenCalled();
  });

  it('returns 404 when this partner has no join row for the client', async () => {
    // Lookup is now against oauth_client_partner_grants — a missing row means
    // either the client doesn't exist or another partner installed it but
    // this one didn't. Either way, return 404 without touching anything.
    queueSelect([], 'limit');
    const res = await loadApp().request('/api/v1/settings/connected-apps/client-missing', {
      method: 'DELETE',
    });
    expect(res.status).toBe(404);
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.delete).not.toHaveBeenCalled();
  });

  it('returns 404 when deleting a client where another partner has the join row', async () => {
    queueSelect([], 'limit');
    const res = await loadApp().request('/api/v1/settings/connected-apps/other-client', {
      method: 'DELETE',
    });
    expect(res.status).toBe(404);
    expect(mocks.eq).toHaveBeenCalledWith(expect.objectContaining({ name: 'partner_id' }), 'current-partner');
  });

  it('delegates to the central service with partner scope after the join-row check', async () => {
    // The route no longer discovers/revokes families inline. It authorizes via
    // the join-row lookup, then hands off to revokeClientFamilies with PARTNER
    // scope so code-only grants are revoked and other partners on the shared
    // client are left untouched (MCP-OAUTH-07).
    queueSelect([{ clientId: 'client-1', partnerId: 'current-partner' }], 'limit');
    mocks.revokeClientFamilies.mockResolvedValueOnce({ grants: 5, refreshTokens: 4, affectedPeople: 3 });

    const res = await loadApp().request('/api/v1/settings/connected-apps/client-1', {
      method: 'DELETE',
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ affected_people: 3 });
    expect(audit.writeRouteAudit).toHaveBeenCalledTimes(1);
    expect(audit.writeRouteAudit).toHaveBeenCalledWith(expect.anything(), {
      orgId: null,
      action: 'oauth.client.partner_revoke',
      resourceType: 'oauth_client',
      resourceId: 'client-1',
      details: { affectedPeople: 3, grantsRevoked: 5, refreshTokensRevoked: 4 },
    });
    expect(mocks.revokeClientFamilies).toHaveBeenCalledTimes(1);
    expect(mocks.revokeClientFamilies).toHaveBeenCalledWith('client-1', {
      kind: 'partner',
      partnerId: 'current-partner',
    });
  });

  it('does not call the revocation service when the join row is missing (404)', async () => {
    queueSelect([], 'limit');
    const res = await loadApp().request('/api/v1/settings/connected-apps/client-1', {
      method: 'DELETE',
    });
    expect(res.status).toBe(404);
    expect(mocks.revokeClientFamilies).not.toHaveBeenCalled();
  });

  it('fails DELETE with 503 when the revocation service throws (fail closed)', async () => {
    // A marker-write failure inside the service must surface as 5xx. Silently
    // returning 204 would tell the client "disconnected" while access JWTs
    // keep validating until natural expiry — a partial-revoke security gap.
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mocks.revokeClientFamilies.mockRejectedValueOnce(new Error('redis down'));
    queueSelect([{ clientId: 'client-1', partnerId: 'current-partner' }], 'limit');

    const res = await loadApp().request('/api/v1/settings/connected-apps/client-1', {
      method: 'DELETE',
    });

    expect(res.status).toBe(503);
    expect(audit.writeRouteAudit).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('a revoke that was saved but whose cache markers were queued stays a 503, and its audit entry carries the number', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mocks.revokeClientFamilies.mockRejectedValueOnce(new RetryQueued({ grants: 5, refreshTokens: 4, affectedPeople: 3 }));
    queueSelect([{ clientId: 'client-1', partnerId: 'current-partner' }], 'limit');

    const res = await loadApp().request('/api/v1/settings/connected-apps/client-1', { method: 'DELETE' });

    expect(res.status).toBe(503);
    expect(audit.writeRouteAudit).toHaveBeenCalledTimes(1);
    expect(audit.writeRouteAudit).toHaveBeenCalledWith(expect.anything(), {
      orgId: null,
      action: 'oauth.client.partner_revoke',
      resourceType: 'oauth_client',
      resourceId: 'client-1',
      details: { affectedPeople: 3, grantsRevoked: 5, refreshTokensRevoked: 4, retryQueued: true },
      result: 'failure',
    });
    errorSpy.mockRestore();
  });
});
