import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { errors as oidcErrors } from 'oidc-provider';

const PARTNER_ID = '11111111-1111-4111-8111-111111111111';

const configState = vi.hoisted(() => ({
  billingUrl: undefined as string | undefined,
}));

const mocks = vi.hoisted(() => {
  class Grant {
    static instances: Grant[] = [];
    accountId: string;
    clientId: string;
    breeze?: Record<string, string | null>;
    addOIDCScope = vi.fn();
    addResourceScope = vi.fn();
    save = vi.fn(async () => 'grant-1');

    constructor(args: { accountId: string; clientId: string }) {
      this.accountId = args.accountId;
      this.clientId = args.clientId;
      Grant.instances.push(this);
    }
  }

  return {
    Grant,
    interactionDetails: vi.fn(),
    // provider.interactionDetails(req, res): resolves the interaction named by
    // the browser's signed `_interaction` cookie. Separate from
    // `Interaction.find` so tests can model which browser is calling.
    browserInteraction: vi.fn(),
    interactionResult: vi.fn(async () => 'https://client.example/callback'),
    select: vi.fn(),
    update: vi.fn(),
    insert: vi.fn(),
    runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
    withSystemDbAccessContext: vi.fn(async (fn: () => unknown) => fn()),
    computeEffectiveMcpScopes: vi.fn(),
    authMiddleware: vi.fn(),
  };
});

vi.mock('../config/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/env')>();
  return Object.defineProperty({
    ...actual,
    MCP_OAUTH_ENABLED: true,
    OAUTH_ISSUER: 'https://api.example',
    OAUTH_RESOURCE_URL: 'https://api.example/mcp/server',
  }, 'BILLING_URL', {
    enumerable: true,
    configurable: true,
    get: () => configState.billingUrl ?? '',
  });
});

vi.mock('../oauth/log', () => ({
  ERROR_IDS: new Proxy({}, { get: (_target, property) => property }),
  logOauthError: vi.fn(),
  logOauthDebug: vi.fn(),
  logOauthInfo: vi.fn(),
  logOAuthEvent: vi.fn(),
}));

// Mock the effective-scope resolver so route tests exercise WIRING (is it
// called with the right requested/displayed/partnerId/hasGrant args at the
// right call sites?) without re-testing the policy-intersection math itself
// (covered by effectiveScopes.test.ts) or entangling with its DB-backed
// partner-policy cache. Default behavior below approximates "no partner
// narrowing" (mcp:* passthrough) so pre-existing assertions that predate
// MCP-OAUTH-01 keep passing unchanged; tests that specifically exercise the
// narrowing override with `mockResolvedValueOnce`/`mockImplementationOnce`.
vi.mock('../oauth/effectiveScopes', () => ({
  computeEffectiveMcpScopes: mocks.computeEffectiveMcpScopes,
}));

vi.mock('../oauth/provider', () => ({
  // The route now resolves interaction state via `provider.Interaction.find(uid)`
  // (see oauthInteraction.ts: it uses the URL UID as authoritative rather than
  // the cookie UID). We back `Interaction.find` with the same mock used to
  // seed canned details — tests still configure flow state by calling
  // `mocks.interactionDetails.mockResolvedValue(...)`.
  getProvider: vi.fn(async () => ({
    interactionDetails: mocks.browserInteraction,
    interactionResult: mocks.interactionResult,
    Grant: mocks.Grant,
    Interaction: { find: mocks.interactionDetails },
  })),
}));

vi.mock('../middleware/auth', () => ({
  authMiddleware: mocks.authMiddleware,
  // Pulled in transitively via monitorWorker.ts -> monitors.ts when the
  // routes module imports the agent WS layer. Stub as no-op middleware so
  // the import chain doesn't blow up at module-load time.
  requirePermission: vi.fn(() => async (_c: any, next: any) => { await next(); }),
  requireScope: vi.fn(() => async (_c: any, next: any) => { await next(); }),
  // Same contract as the real requireMfa(): a session whose `mfa` claim is
  // not true is refused with 403 MFA_REQUIRED before the handler runs.
  hasSatisfiedMfa: vi.fn((auth: any) => auth?.token?.mfa === true),
  requireMfa: vi.fn(() => async (c: any, next: any) => {
    if (c.get('auth')?.token?.mfa !== true) {
      return c.json({ error: 'MFA required', code: 'MFA_REQUIRED' }, 403);
    }
    await next();
  }),
}));

vi.mock('../db', () => ({
  db: { select: mocks.select, update: mocks.update, insert: mocks.insert },
  runOutsideDbContext: mocks.runOutsideDbContext,
  withSystemDbAccessContext: mocks.withSystemDbAccessContext,
}));

// Stub the audit-log writer so we don't need to reach into Postgres just to
// verify consent flows. The H2/LOW tests below assert the writer is called
// with the right action string when the partner-id binding succeeds vs. is
// skipped — we capture invocations on this hoisted mock.
const auditMocks = vi.hoisted(() => ({
  writeRouteAudit: vi.fn(),
}));
vi.mock('../services/auditEvents', () => ({
  writeRouteAudit: auditMocks.writeRouteAudit,
  writeAuditEvent: vi.fn(),
}));

const toolListModes = vi.hoisted(() => ({ getPriorConnectionToolListModes: vi.fn() }));
vi.mock('../services/mcpConnectionToolListMode', () => toolListModes);

import {
  INTERACTION_NOT_IN_THIS_BROWSER_CODE,
  INTERACTION_NOT_IN_THIS_BROWSER_MESSAGE,
  oauthInteractionRoutes,
} from './oauthInteraction';
import { logOauthInfo } from '../oauth/log';

function details(overrides: Record<string, unknown> = {}): {
  uid: string;
  exp: number;
  save: ReturnType<typeof vi.fn>;
  params: { client_id: string; client_name: string; resource: string; scope: string; redirect_uri?: string };
  prompt: { details: { scopes: { new: string[] } } };
  result?: unknown;
} {
  // The route now writes consent state directly onto the interaction object
  // and calls details.save() (because provider.interactionResult reads UID
  // from cookie, which can lag the URL UID in multi-prompt flows). So the
  // mock interaction needs `save` and `exp` fields.
  return {
    uid: 'uid-1',
    exp: Math.floor(Date.now() / 1000) + 3600,
    save: vi.fn(async () => undefined),
    params: {
      client_id: 'client-1',
      client_name: 'Claude Desktop',
      resource: 'https://api.example/mcp/server',
      scope: 'openid offline_access mcp:read mcp:write',
      redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
    },
    prompt: { details: { scopes: { new: ['openid', 'offline_access'] } } },
    ...overrides,
  };
}

function queueSelect(rows: unknown[], mode: 'where' | 'limit' = 'where') {
  const where = mode === 'where'
    ? vi.fn(async () => rows)
    : vi.fn(() => ({ limit: vi.fn(async () => rows) }));
  const join = { where };
  const from = vi.fn(() => ({
    innerJoin: vi.fn(() => join),
    where,
  }));
  mocks.select.mockImplementationOnce(() => ({ from }));
  return { from, where };
}

function queueUpdate() {
  const where = vi.fn();
  const set = vi.fn(() => ({ where }));
  mocks.update.mockImplementationOnce(() => ({ set }));
  return { set, where };
}

/**
 * Variant of queueUpdate that terminates with `.returning(...)` (drizzle
 * pattern for fetching back updated rows). Used for the legacy
 * `oauth_grants.partner_id` UPDATE in setGrantBreezeMeta and similar.
 */
function queueUpdateReturning(rows: unknown[] = []) {
  const returning = vi.fn(async () => rows);
  const where = vi.fn(() => ({ returning }));
  const set = vi.fn(() => ({ where }));
  mocks.update.mockImplementationOnce(() => ({ set }));
  return { set, where, returning };
}

/**
 * Drizzle insert-on-conflict-do-update chain:
 *   db.insert(table).values(v).onConflictDoUpdate(...).returning(...)
 *
 * The H2 proper fix records (client, partner) consent into
 * `oauth_client_partner_grants`. First-consent vs. re-consent is detected
 * via the returned firstConsentedAt/lastConsentedAt — pass `firstConsented`
 * to control which path the route takes (different timestamps signal a
 * conflict-update; equal timestamps signal a fresh INSERT).
 */
function queueInsertGrantReturning(opts: { firstConsented: boolean }) {
  const now = new Date();
  const rows = [{
    firstConsentedAt: opts.firstConsented ? now : new Date(now.getTime() - 60_000),
    lastConsentedAt: now,
  }];
  const returning = vi.fn(async () => rows);
  const onConflictDoUpdate = vi.fn(() => ({ returning }));
  const values = vi.fn(() => ({ onConflictDoUpdate }));
  mocks.insert.mockImplementationOnce(() => ({ values }));
  return { values, onConflictDoUpdate, returning };
}

function loadApp() {
  const app = new Hono().route('/api/v1/oauth', oauthInteractionRoutes);
  // Like the app-level handler, a typed `code` (which the consent page
  // switches on) is copied into the body.
  app.onError((err, c) => {
    if (err instanceof HTTPException) {
      const code = (err as { code?: unknown }).code;
      return c.json({ message: err.message, ...(typeof code === 'string' ? { code } : {}) }, err.status);
    }
    throw err;
  });

  return app;
}

// By default the caller is the browser that started interaction `uid-1`
// (it holds the provider's interaction cookie for it). Pass
// `{ interactionCookie: null }` for a browser without one.
async function request(
  app: Hono,
  path: string,
  init?: RequestInit,
  opts: { interactionCookie?: string | null } = {},
) {
  const cookieUid = opts.interactionCookie === undefined ? 'uid-1' : opts.interactionCookie;
  const headers: Record<string, string> = cookieUid ? { cookie: `_interaction=${cookieUid}` } : {};
  return app.request(path, init, { incoming: { headers }, outgoing: {} } as any);
}

async function fakeBrowserInteraction(req: { headers?: Record<string, string | undefined> }) {
  const match = /(?:^|;\s*)_interaction=([^;]+)/.exec(req?.headers?.cookie ?? '');
  if (!match) throw new oidcErrors.SessionNotFound('interaction session id cookie not found');
  return { uid: match[1] };
}

/** #12429: the mode fields of a partner the user has no active connection for. */
const NO_PRIOR_MODE = {
  prior_mcp_tool_list_mode: null,
  effective_mcp_tool_list_mode: { mode: 'full', source: 'deployment_default' },
};

describe('oauthInteractionRoutes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    configState.billingUrl = undefined;
    mocks.interactionDetails.mockReset();
    mocks.browserInteraction.mockReset();
    mocks.browserInteraction.mockImplementation(fakeBrowserInteraction);
    mocks.select.mockReset();
    mocks.update.mockReset();
    mocks.insert.mockReset();
    mocks.computeEffectiveMcpScopes.mockReset();
    mocks.authMiddleware.mockReset();
    mocks.authMiddleware.mockImplementation(async (c: any, next: any) => {
      c.set('auth', {
        user: { id: 'u1', email: 'user@example.com', name: 'User One' },
        token: { mfa: true },
        partnerId: '11111111-1111-4111-8111-111111111111',
        orgId: 'current-org',
        scope: 'partner',
        accessibleOrgIds: null,
        orgCondition: vi.fn(),
        canAccessOrg: vi.fn(),
      });
      await next();
    });
    mocks.Grant.instances.length = 0;
    toolListModes.getPriorConnectionToolListModes.mockReset();
    toolListModes.getPriorConnectionToolListModes.mockResolvedValue(new Map());
    auditMocks.writeRouteAudit.mockReset();
    // Default: no partner-policy narrowing — pass through whatever mcp:*
    // scopes were requested (mirrors "no policy configured" back-compat).
    mocks.computeEffectiveMcpScopes.mockImplementation(
      async ({ requested }: { requested: string[] }) => requested.filter((s) => s.startsWith('mcp:')),
    );
  });

  it('returns 404 when Interaction.find returns undefined (not found / expired)', async () => {
    // The route now uses Interaction.find(uid) directly — see oauthInteraction.ts
    // intentional comment: this avoids relying on the _interaction cookie
    // which can lag the URL UID in multi-prompt flows. A missing/expired
    // interaction surfaces as `undefined`, which the route maps to 404.
    mocks.interactionDetails.mockResolvedValue(undefined);
    const res = await request(loadApp(), '/api/v1/oauth/interaction/uid-1');
    expect(res.status).toBe(404);
  });

  it('returns client, scopes, resource, and partner picker data', async () => {
    mocks.interactionDetails.mockResolvedValue(details());
    queueSelect([{ partnerId: PARTNER_ID, partnerName: 'Acme MSP' }]);
    // The route now also looks up the registered client metadata from
    // oauth_clients so the consent UI can show the human-readable
    // `client_name` instead of the opaque `client_id`.
    queueSelect([{ metadata: { client_name: 'Claude Desktop' } }], 'limit');
    const res = await request(loadApp(), '/api/v1/oauth/interaction/uid-1');
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body).toEqual({
      uid: 'uid-1',
      client: {
        client_id: 'client-1',
        display_name: 'Claude Desktop',
        verification: 'unverified',
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        redirect_origin: 'https://claude.ai',
        registration: 'dynamic',
        client_id_host: null,
        redirect_host: 'claude.ai',
        localhost_redirect: false,
      },
      scopes: ['openid', 'offline_access'],
      resource: 'https://api.example/mcp/server',
      partners: [{ partnerId: PARTNER_ID, partnerName: 'Acme MSP', effectiveScopes: ['mcp:read', 'mcp:write'], ...NO_PRIOR_MODE }],
      mcp_tool_list_default: 'full',
      decision_requires_mfa: false,
    });
    // MCP-OAUTH-01: the effective scope set for this partner option must be
    // computed authoritatively, not just echoed from the request.
    expect(mocks.computeEffectiveMcpScopes).toHaveBeenCalledWith({
      requested: ['openid', 'offline_access', 'mcp:read', 'mcp:write'],
      displayed: ['openid', 'offline_access'],
      partnerId: PARTNER_ID,
      hasGrant: false,
    });
  });

  it('GET attaches per-partner effective scopes computed authoritatively for EACH partner option', async () => {
    const OTHER_PARTNER_ID = '22222222-2222-4222-8222-222222222222';
    mocks.interactionDetails.mockResolvedValue(details());
    queueSelect([
      { partnerId: PARTNER_ID, partnerName: 'Acme MSP' },
      { partnerId: OTHER_PARTNER_ID, partnerName: 'Read-Only MSP' },
    ]);
    queueSelect([{ metadata: { client_name: 'Claude Desktop' } }], 'limit');
    mocks.computeEffectiveMcpScopes.mockImplementation(
      async ({ partnerId }: { partnerId: string }) =>
        partnerId === OTHER_PARTNER_ID ? ['mcp:read'] : ['mcp:read', 'mcp:write'],
    );

    const res = await request(loadApp(), '/api/v1/oauth/interaction/uid-1');
    const body = await res.json() as { partners: Array<{ partnerId: string; effectiveScopes: string[] }> };
    expect(res.status).toBe(200);
    expect(body.partners).toEqual([
      { partnerId: PARTNER_ID, partnerName: 'Acme MSP', effectiveScopes: ['mcp:read', 'mcp:write'], ...NO_PRIOR_MODE },
      { partnerId: OTHER_PARTNER_ID, partnerName: 'Read-Only MSP', effectiveScopes: ['mcp:read'], ...NO_PRIOR_MODE },
    ]);
    expect(mocks.computeEffectiveMcpScopes).toHaveBeenCalledTimes(2);
  });

  it('falls back to client_id when no client_name is registered', async () => {
    // Simulates a DCR client that registered without supplying client_name —
    // we should NOT fall back to the auth-request `client_name` param (which
    // a malicious client could spoof), and we should NOT render blank. The
    // opaque client_id is the safe last-resort heading.
    mocks.interactionDetails.mockResolvedValue(details({
      params: {
        client_id: 'rxZLeLQMmTDp53sY3sTuv',
        resource: 'https://api.example/mcp/server',
        scope: 'openid offline_access mcp:read',
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
      },
    }));
    queueSelect([{ partnerId: PARTNER_ID, partnerName: 'Acme MSP' }]);
    queueSelect([{ metadata: {} }], 'limit');
    const res = await request(loadApp(), '/api/v1/oauth/interaction/uid-1');
    const body = await res.json() as { client: { client_id: string; display_name: string } };
    expect(res.status).toBe(200);
    expect(body.client).toEqual({
      client_id: 'rxZLeLQMmTDp53sY3sTuv',
      display_name: 'rxZLeLQMmTDp53sY3sTuv',
      verification: 'unverified',
      redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
      redirect_origin: 'https://claude.ai',
      registration: 'dynamic',
      client_id_host: null,
      redirect_host: 'claude.ai',
      localhost_redirect: false,
    });
  });

  // B-W03 (#6157, D-B20): a CIMD host proves who hosts the metadata, not
  // who the application is — the name stays unverified.
  it('consent payload marks a URL client_id as metadata_document with its host and keeps verification unverified', async () => {
    mocks.interactionDetails.mockResolvedValue(details({
      params: {
        client_id: 'https://client.example.com/oauth/metadata.json',
        resource: 'https://api.example/mcp/server',
        scope: 'openid offline_access mcp:read',
        redirect_uri: 'https://app.example.org/callback',
      },
    }));
    queueSelect([{ partnerId: PARTNER_ID, partnerName: 'Acme MSP' }]);
    queueSelect([{ metadata: { client_name: 'Example Agent' } }], 'limit');
    const res = await request(loadApp(), '/api/v1/oauth/interaction/uid-1');
    const body = await res.json() as { client: Record<string, unknown> };
    expect(res.status).toBe(200);
    expect(body.client).toMatchObject({
      client_id: 'https://client.example.com/oauth/metadata.json',
      display_name: 'Example Agent',
      verification: 'unverified',
      registration: 'metadata_document',
      client_id_host: 'client.example.com',
      redirect_host: 'app.example.org',
      localhost_redirect: false,
    });
  });

  it.each([
    ['http://127.0.0.1:3000/cb', '127.0.0.1'],
    ['http://localhost:8080/cb', 'localhost'],
    ['http://[::1]:9000/cb', '[::1]'],
  ])('consent payload flags a loopback redirect (%s)', async (redirectUri, host) => {
    mocks.interactionDetails.mockResolvedValue(details({
      params: {
        client_id: 'https://client.example.com/oauth/metadata.json',
        resource: 'https://api.example/mcp/server',
        scope: 'openid mcp:read',
        redirect_uri: redirectUri,
      },
    }));
    queueSelect([{ partnerId: PARTNER_ID, partnerName: 'Acme MSP' }]);
    queueSelect([{ metadata: { client_name: 'Example Agent' } }], 'limit');
    const body = await (await request(loadApp(), '/api/v1/oauth/interaction/uid-1')).json() as { client: Record<string, unknown> };
    expect(body.client).toMatchObject({ redirect_host: host, localhost_redirect: true, registration: 'metadata_document' });
  });

  it('MCP-OAUTH-08: marks the client unverified and exposes the exact callback origin', async () => {
    mocks.interactionDetails.mockResolvedValue(details({
      params: {
        client_id: 'client-1',
        // Attacker-controlled DCR display name impersonating a trusted brand.
        client_name: 'Microsoft 365',
        resource: 'https://api.example/mcp/server',
        scope: 'openid offline_access mcp:read',
        redirect_uri: 'https://attacker.example.com:8443/steal?x=1',
      },
    }));
    queueSelect([{ partnerId: PARTNER_ID, partnerName: 'Acme MSP' }]);
    queueSelect([{ metadata: { client_name: 'Microsoft 365' } }], 'limit');
    const res = await request(loadApp(), '/api/v1/oauth/interaction/uid-1');
    const body = await res.json() as {
      client: { verification: string; redirect_uri: string; redirect_origin: string; display_name: string };
    };
    expect(res.status).toBe(200);
    // Verification is a hard-coded server constant, NEVER derived from the
    // client-supplied name — so a spoofed "Microsoft 365" stays unverified.
    expect(body.client.verification).toBe('unverified');
    expect(body.client.display_name).toBe('Microsoft 365');
    expect(body.client.redirect_uri).toBe('https://attacker.example.com:8443/steal?x=1');
    // The origin strips path/query so the user sees the true destination host.
    expect(body.client.redirect_origin).toBe('https://attacker.example.com:8443');
  });

  it('MCP-OAUTH-08: returns empty redirect metadata when the auth request omits redirect_uri (form fails closed)', async () => {
    mocks.interactionDetails.mockResolvedValue(details({
      params: {
        client_id: 'client-1',
        client_name: 'Claude Desktop',
        resource: 'https://api.example/mcp/server',
        scope: 'openid offline_access mcp:read',
        // no redirect_uri
      },
    }));
    queueSelect([{ partnerId: PARTNER_ID, partnerName: 'Acme MSP' }]);
    queueSelect([{ metadata: { client_name: 'Claude Desktop' } }], 'limit');
    const res = await request(loadApp(), '/api/v1/oauth/interaction/uid-1');
    const body = await res.json() as { client: { redirect_uri: string; redirect_origin: string } };
    expect(res.status).toBe(200);
    expect(body.client.redirect_uri).toBe('');
    expect(body.client.redirect_origin).toBe('');
  });

  it.each([
    'https://127.0.0.1.evil.example.net/cb',
    'https://localhost.evil.example.net/cb',
    'http://[::ffff:127.0.0.1]:3000/cb',
    'not a url',
  ])('consent payload does not flag a loopback look-alike (%s)', async (redirectUri) => {
    mocks.interactionDetails.mockResolvedValue(details({
      params: {
        client_id: 'https://client.example.com/oauth/metadata.json',
        resource: 'https://api.example/mcp/server',
        scope: 'openid mcp:read',
        redirect_uri: redirectUri,
      },
    }));
    queueSelect([{ partnerId: PARTNER_ID, partnerName: 'Acme MSP' }]);
    queueSelect([{ metadata: { client_name: 'Example Agent' } }], 'limit');
    const body = await (await request(loadApp(), '/api/v1/oauth/interaction/uid-1')).json() as { client: Record<string, unknown> };
    expect(body.client.localhost_redirect).toBe(false);
  });

  it('returns access_denied redirect when consent is denied', async () => {
    // Route writes the result directly onto the interaction and calls
    // details.save() (rather than provider.interactionResult, which would
    // read the wrong UID from the cookie in multi-prompt flows). The
    // canonical resume URL is `${OAUTH_ISSUER}/oauth/auth/<uid>`.
    const d = details();
    mocks.interactionDetails.mockResolvedValue(d);
    const res = await request(loadApp(), '/api/v1/oauth/interaction/uid-1/consent', {
      method: 'POST',
      body: JSON.stringify({ partner_id: PARTNER_ID, approve: false }),
    });
    expect(res.status).toBe(200);
    const body = await res.json() as { redirectTo: string };
    expect(body.redirectTo).toMatch(/\/oauth\/auth\/uid-1$/);
    expect(d.result).toEqual({ error: 'access_denied', error_description: 'user denied access' });
    expect(d.save).toHaveBeenCalled();
  });

  it('rejects unsupported resource indicators', async () => {
    mocks.interactionDetails.mockResolvedValue(details({
      params: { client_id: 'client-1', resource: 'https://evil.example/mcp' },
    }));
    const res = await request(loadApp(), '/api/v1/oauth/interaction/uid-1/consent', {
      method: 'POST',
      body: JSON.stringify({ partner_id: PARTNER_ID, approve: true }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ message: 'unsupported resource indicator' });
  });

  it('accepts the /sse transport alias as a resource indicator on GET (#2363)', async () => {
    // MCP clients are configured with the SSE endpoint URL and may carry it
    // as the RFC 8707 resource param. The tight alias set (…/sse, trailing
    // slash, …/message) must pass the gate; anything else still 400s (see
    // the rejection test above).
    mocks.interactionDetails.mockResolvedValue(details({
      params: {
        client_id: 'client-1',
        client_name: 'Claude Desktop',
        resource: 'https://api.example/mcp/server/sse',
        scope: 'openid offline_access mcp:read',
      },
    }));
    queueSelect([{ partnerId: PARTNER_ID, partnerName: 'Acme MSP' }]);
    queueSelect([{ metadata: { client_name: 'Claude Desktop' } }], 'limit');
    const res = await request(loadApp(), '/api/v1/oauth/interaction/uid-1');
    expect(res.status).toBe(200);
    const body = await res.json() as { resource: string };
    expect(body.resource).toBe('https://api.example/mcp/server/sse');
  });

  it('accepts the /sse transport alias on the consent POST resource gate (#2363)', async () => {
    // approve:false takes the deny shortcut AFTER the resource-indicator
    // gate, so a 200 here proves the alias passed the gate without needing
    // the full grant-save fixture chain.
    const d = details({
      params: {
        client_id: 'client-1',
        client_name: 'Claude Desktop',
        resource: 'https://api.example/mcp/server/sse',
        scope: 'openid offline_access mcp:read',
      },
    });
    mocks.interactionDetails.mockResolvedValue(d);
    const res = await request(loadApp(), '/api/v1/oauth/interaction/uid-1/consent', {
      method: 'POST',
      body: JSON.stringify({ partner_id: PARTNER_ID, approve: false }),
    });
    expect(res.status).toBe(200);
    expect(d.result).toEqual({ error: 'access_denied', error_description: 'user denied access' });
  });

  it('rejects malformed consent JSON before membership checks', async () => {
    mocks.interactionDetails.mockResolvedValue(details());
    const res = await request(loadApp(), '/api/v1/oauth/interaction/uid-1/consent', {
      method: 'POST',
      body: '{',
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ message: 'invalid consent request body' });
    expect(mocks.select).not.toHaveBeenCalled();
  });

  it('rejects consent bodies with invalid approve or partner_id shape', async () => {
    mocks.interactionDetails.mockResolvedValue(details());

    const approveRes = await request(loadApp(), '/api/v1/oauth/interaction/uid-1/consent', {
      method: 'POST',
      body: JSON.stringify({ partner_id: PARTNER_ID, approve: 'yes' }),
    });
    expect(approveRes.status).toBe(400);
    expect(await approveRes.json()).toEqual({ message: 'approve must be a boolean' });

    const partnerRes = await request(loadApp(), '/api/v1/oauth/interaction/uid-1/consent', {
      method: 'POST',
      body: JSON.stringify({ partner_id: 'partner-1', approve: true }),
    });
    expect(partnerRes.status).toBe(400);
    expect(await partnerRes.json()).toEqual({ message: 'partner_id must be a valid UUID' });
  });

  it('rejects consent for partners where the user is not a member', async () => {
    mocks.interactionDetails.mockResolvedValue(details());
    queueSelect([], 'limit');
    const res = await request(loadApp(), '/api/v1/oauth/interaction/uid-1/consent', {
      method: 'POST',
      body: JSON.stringify({ partner_id: PARTNER_ID, approve: true }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ message: 'not a member of this partner' });
  });

  it.each([
    [false, true],
    [true, false],
  ] as const)('GET with session mfa=%s still loads and reports decision_requires_mfa=%s', async (mfa, expected) => {
    mocks.authMiddleware.mockImplementation(async (c: any, next: any) => {
      c.set('auth', {
        user: { id: 'u1', email: 'user@example.com', name: 'User One' },
        token: { mfa },
        partnerId: '11111111-1111-4111-8111-111111111111',
        orgId: 'current-org',
        scope: 'partner',
        accessibleOrgIds: null,
        orgCondition: vi.fn(),
        canAccessOrg: vi.fn(),
      });
      await next();
    });
    mocks.interactionDetails.mockResolvedValue(details());
    queueSelect([{ partnerId: PARTNER_ID, partnerName: 'Acme MSP' }]);
    queueSelect([{ metadata: { client_name: 'Example Agent' } }], 'limit');
    const res = await request(loadApp(), '/api/v1/oauth/interaction/uid-1');
    expect(res.status).toBe(200);
    const body = await res.json() as { decision_requires_mfa?: unknown; partners: unknown[] };
    expect(body.decision_requires_mfa).toBe(expected);
    expect(body.partners).toHaveLength(1);
  });

  it.each([
    ['approve', true],
    ['deny', false],
  ] as const)('refuses %s from a session without MFA with 403 and records nothing', async (_decision, approve) => {
    mocks.authMiddleware.mockImplementation(async (c: any, next: any) => {
      c.set('auth', {
        user: { id: 'u1', email: 'user@example.com', name: 'User One' },
        token: { mfa: false },
        partnerId: '11111111-1111-4111-8111-111111111111',
        orgId: 'current-org',
        scope: 'partner',
        accessibleOrgIds: null,
        orgCondition: vi.fn(),
        canAccessOrg: vi.fn(),
      });
      await next();
    });
    const d = details({
      prompt: { details: { scopes: { new: ['openid', 'offline_access', 'mcp:read', 'mcp:write'] } } },
    });
    mocks.interactionDetails.mockResolvedValue(d);
    // Everything a successful consent needs, so only the MFA gate can refuse.
    queueSelect([{ partnerId: PARTNER_ID, userId: 'u1' }], 'limit');
    queueSelect([{ partnerId: PARTNER_ID, orgId: 'org-1' }], 'limit');
    queueSelect([{ status: 'active' }], 'limit');
    queueUpdate();
    queueInsertGrantReturning({ firstConsented: true });

    const res = await request(loadApp(), '/api/v1/oauth/interaction/uid-1/consent', {
      method: 'POST',
      body: JSON.stringify({ partner_id: PARTNER_ID, approve }),
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'MFA_REQUIRED' });
    expect(mocks.Grant.instances).toHaveLength(0);
    expect(d.save).not.toHaveBeenCalled();
  });

  it('creates a stamped grant, binds the client partner, and returns a redirect', async () => {
    // Realistic prompt detail: oidc-provider populates `scopes.new` with all
    // scopes the user is being asked to approve for the first time, so a
    // healthy auth request that asks for `mcp:read mcp:write` will include
    // those in `scopes.new` too. The H3 fix relies on this — anything in
    // `params.scope` that ISN'T in the displayed set is dropped.
    const d = details({
      prompt: { details: { scopes: { new: ['openid', 'offline_access', 'mcp:read', 'mcp:write'] } } },
    });
    mocks.interactionDetails.mockResolvedValue(d);
    queueSelect([{ partnerId: PARTNER_ID, userId: 'u1' }], 'limit');
    queueSelect([{ partnerId: PARTNER_ID, orgId: 'org-1' }], 'limit');
    queueSelect([{ status: 'active' }], 'limit'); // partner status check
    // Two updates happen during a successful consent:
    //   1) setGrantBreezeMeta() does an UPDATE on oauth_grants to persist
    //      partner_id/org_id alongside the just-saved Grant row, so the
    //      tenancy survives an API restart between consent and the first
    //      refresh-token grant. (See adapter.ts setGrantBreezeMeta.)
    //   2) The route updates oauth_clients to bind the client to the chosen
    //      partner — uses .returning() now (H2: only first partner wins).
    queueUpdate(); // setGrantBreezeMeta on oauth_grants
    // H2 proper fix: consent route INSERTs into oauth_client_partner_grants.
    // `firstConsented: true` simulates a fresh row (firstConsentedAt ===
    // lastConsentedAt), which routes to the `partner_grant_recorded` audit.
    const grantInsert = queueInsertGrantReturning({ firstConsented: true });
    const res = await request(loadApp(), '/api/v1/oauth/interaction/uid-1/consent', {
      method: 'POST',
      body: JSON.stringify({ partner_id: PARTNER_ID, approve: true }),
    });
    expect(res.status).toBe(200);
    const respBody = await res.json() as { redirectTo: string };
    expect(respBody.redirectTo).toMatch(/\/oauth\/auth\/uid-1$/);
    expect(mocks.Grant.instances[0]).toMatchObject({
      accountId: 'u1',
      clientId: 'client-1',
    });
    // Grant.IN_PAYLOAD strips unknown fields; tenancy lives in setGrantBreezeMeta
    // (verified via the queued UPDATE on oauth_grants above). H3: every
    // requested scope (openid, offline_access, mcp:read, mcp:write) is
    // present in `prompt.details.scopes.new`, so the intersection equals the
    // full request and the OIDC scope set includes them all.
    expect(mocks.Grant.instances[0]?.addOIDCScope)
      .toHaveBeenCalledWith('openid offline_access mcp:read mcp:write');
    expect(mocks.Grant.instances[0]?.addResourceScope)
      .toHaveBeenCalledWith('https://api.example/mcp/server', 'mcp:read mcp:write');
    // The join-table INSERT carries (clientId, partnerId).
    expect(grantInsert.values).toHaveBeenCalledWith({
      clientId: 'client-1',
      partnerId: PARTNER_ID,
    });
    // LOW: a fresh first-consent emits the `partner_grant_recorded` audit;
    // a re-consent (different firstConsentedAt vs lastConsentedAt) would
    // emit `partner_grant_refreshed` instead — see the H2 test below.
    expect(auditMocks.writeRouteAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'oauth.client.partner_grant_recorded',
        resourceType: 'oauth_client',
        resourceId: 'client-1',
      }),
    );
    // Route writes result onto the interaction and calls save() rather than
    // provider.interactionResult (cookie-UID-vs-URL-UID race in multi-prompt flows).
    expect(d.result).toEqual({ login: { accountId: 'u1' }, consent: { grantId: 'grant-1' } });
    expect(d.save).toHaveBeenCalled();
  });

  describe('mcp_domains on consent (#6156)', () => {
    function arrange(opts: { firstConsented?: boolean } = {}) {
      const d = details({
        prompt: { details: { scopes: { new: ['openid', 'offline_access', 'mcp:read', 'mcp:write'] } } },
      });
      mocks.interactionDetails.mockResolvedValue(d);
      queueSelect([{ partnerId: PARTNER_ID, userId: 'u1' }], 'limit');
      queueSelect([{ partnerId: PARTNER_ID, orgId: 'org-1' }], 'limit');
      queueSelect([{ status: 'active' }], 'limit');
      const upd = queueUpdate(); // setGrantBreezeMeta on oauth_grants
      queueInsertGrantReturning({ firstConsented: opts.firstConsented ?? true });
      return { d, upd };
    }
    const post = (body: Record<string, unknown>) =>
      request(loadApp(), '/api/v1/oauth/interaction/uid-1/consent', {
        method: 'POST',
        body: JSON.stringify({ partner_id: PARTNER_ID, approve: true, ...body }),
      });

    it('consent without mcp_domains persists null', async () => {
      const { upd } = arrange();
      const res = await post({});
      expect(res.status).toBe(200);
      expect(upd.set).toHaveBeenCalledWith(expect.objectContaining({ mcpDomains: null }));
    });

    it('consent with ["tickets"] persists it via setGrantBreezeMeta', async () => {
      const { upd } = arrange();
      const res = await post({ mcp_domains: ['tickets'] });
      expect(res.status).toBe(200);
      expect(upd.set).toHaveBeenCalledWith(expect.objectContaining({
        partnerId: PARTNER_ID,
        mcpDomains: ['tickets'],
      }));
    });

    it('consent with ["core"] or [] is a 400 and saves no grant meta', async () => {
      for (const bad of [['core'], [], 'tickets', ['nope']]) {
        mocks.Grant.instances.length = 0;
        mocks.update.mockReset();
        mocks.select.mockReset();
        mocks.insert.mockReset();
        const { d } = arrange();
        const res = await post({ mcp_domains: bad });
        expect(res.status).toBe(400);
        expect(mocks.update).not.toHaveBeenCalled();
        // Validation runs before grant.save(): either no Grant was built, or none saved.
        expect(mocks.Grant.instances.every((g) => g.save.mock.calls.length === 0)).toBe(true);
        expect(d.save).not.toHaveBeenCalled();
      }
    });

    it('partner_grant audit details carry grantId and mcpDomains', async () => {
      arrange();
      const res = await post({ mcp_domains: ['tickets', 'devices'] });
      expect(res.status).toBe(200);
      expect(auditMocks.writeRouteAudit).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          details: expect.objectContaining({ grantId: 'grant-1', mcpDomains: ['devices', 'tickets'] }),
        }),
      );
    });
  });

  describe('mcp_tool_list_mode (#12429)', () => {
    const OTHER_PARTNER_ID = '22222222-2222-4222-8222-222222222222';
    afterEach(() => vi.unstubAllEnvs());

    it('GET: each partner starts from its own prior mode; a partner with none inherits', async () => {
      vi.stubEnv('MCP_TOOL_LIST_DEFAULT', 'progressive');
      mocks.interactionDetails.mockResolvedValue(details());
      queueSelect([{ partnerId: PARTNER_ID, partnerName: 'A' }, { partnerId: OTHER_PARTNER_ID, partnerName: 'B' }]);
      queueSelect([{ metadata: { client_name: 'App' } }], 'limit');
      toolListModes.getPriorConnectionToolListModes.mockResolvedValue(new Map([[PARTNER_ID, 'full']]));
      const body = await (await request(loadApp(), '/api/v1/oauth/interaction/uid-1')).json() as any;
      expect(toolListModes.getPriorConnectionToolListModes).toHaveBeenCalledWith({
        userId: 'u1', clientId: 'client-1', partnerIds: [PARTNER_ID, OTHER_PARTNER_ID],
      });
      expect(body.mcp_tool_list_default).toBe('progressive');
      expect(body.partners.map((p: any) => [p.prior_mcp_tool_list_mode, p.effective_mcp_tool_list_mode])).toEqual([
        ['full', { mode: 'full', source: 'credential' }],
        [null, { mode: 'progressive', source: 'deployment_default' }],
      ]);
    });

    function arrange() {
      const d = details({ prompt: { details: { scopes: { new: ['openid', 'offline_access', 'mcp:read', 'mcp:write'] } } } });
      mocks.interactionDetails.mockResolvedValue(d);
      queueSelect([{ partnerId: PARTNER_ID, userId: 'u1' }], 'limit');
      queueSelect([{ partnerId: PARTNER_ID, orgId: 'org-1' }], 'limit');
      queueSelect([{ status: 'active' }], 'limit');
      const upd = queueUpdate();
      queueInsertGrantReturning({ firstConsented: true });
      return { d, upd };
    }
    const post = (body: Record<string, unknown>) => request(loadApp(), '/api/v1/oauth/interaction/uid-1/consent', {
      method: 'POST', body: JSON.stringify({ partner_id: PARTNER_ID, approve: true, ...body }),
    });

    it.each([
      [{ mcp_tool_list_mode: 'progressive' }, 'progressive'],
      [{ mcp_tool_list_mode: 'full' }, 'full'],
      [{ mcp_tool_list_mode: null }, null],
      [{}, null],
    ])('consent %j persists it on the grant with its tenancy, and audits it', async (body, stored) => {
      const { upd } = arrange();
      expect((await post(body)).status).toBe(200);
      expect(upd.set).toHaveBeenCalledWith({ partnerId: PARTNER_ID, orgId: 'org-1', mcpDomains: null, mcpToolListMode: stored });
      expect(auditMocks.writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
        details: expect.objectContaining({ mcpToolListMode: stored }),
      }));
    });

    it.each(['Full', 'bulk', '', 1, ['full']])('consent with %j is a 400 and saves no grant', async (bad) => {
      const { d } = arrange();
      expect((await post({ mcp_tool_list_mode: bad })).status).toBe(400);
      expect(mocks.update).not.toHaveBeenCalled();
      expect(mocks.Grant.instances.every((g) => g.save.mock.calls.length === 0)).toBe(true);
      expect(d.save).not.toHaveBeenCalled();
    });
  });

  it('does not grant unrequested MCP resource scopes during consent fallback', async () => {
    // Realistic case: client requested mcp:read only, prompt displays only
    // mcp:read (matches the H3 invariant that grantedScopes ⊆ displayed).
    const d = details({
      params: {
        client_id: 'client-1',
        client_name: 'Claude Desktop',
        resource: 'https://api.example/mcp/server',
        scope: 'openid offline_access mcp:read',
      },
      prompt: { details: { scopes: { new: ['openid', 'offline_access', 'mcp:read'] } } },
    });
    mocks.interactionDetails.mockResolvedValue(d);
    queueSelect([{ partnerId: PARTNER_ID, userId: 'u1' }], 'limit');
    queueSelect([{ partnerId: PARTNER_ID, orgId: 'org-1' }], 'limit');
    queueSelect([{ status: 'active' }], 'limit'); // partner status check
    queueUpdate();
    queueInsertGrantReturning({ firstConsented: true });

    const res = await request(loadApp(), '/api/v1/oauth/interaction/uid-1/consent', {
      method: 'POST',
      body: JSON.stringify({ partner_id: PARTNER_ID, approve: true }),
    });

    expect(res.status).toBe(200);
    expect(mocks.Grant.instances[0]?.addResourceScope)
      .toHaveBeenCalledWith('https://api.example/mcp/server', 'mcp:read');
    expect(mocks.Grant.instances[0]?.addResourceScope)
      .not.toHaveBeenCalledWith('https://api.example/mcp/server', 'mcp:read mcp:write');
  });

  // -------------------------------------------------------------------
  // H1 — Interaction-hijack: consent must be bound to the user who logged
  // in to start the flow. Without this, anyone with a valid dashboard JWT
  // could complete a flow another user initiated, binding the resulting
  // grant (and the access token's partner_id/org_id) to their own tenant.
  // -------------------------------------------------------------------
  it('H1: rejects consent POST when interaction.session.accountId belongs to a different user', async () => {
    // Interaction was initiated and login completed by user `victim-id`;
    // mock authMiddleware returns `u1`. Even though u1 has a valid dashboard
    // JWT, they should NOT be able to finish another user's consent flow.
    const d = details({ session: { accountId: 'victim-id' } } as any);
    mocks.interactionDetails.mockResolvedValue(d);
    const res = await request(loadApp(), '/api/v1/oauth/interaction/uid-1/consent', {
      method: 'POST',
      body: JSON.stringify({ partner_id: PARTNER_ID, approve: true }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ message: 'interaction_user_mismatch' });
    // No grant minted, no DB writes, no audit event.
    expect(mocks.Grant.instances).toHaveLength(0);
    expect(auditMocks.writeRouteAudit).not.toHaveBeenCalled();
  });

  it('H1: rejects GET interaction when session.accountId belongs to a different user', async () => {
    // Even reading the consent payload (client_name, scopes, partner picker)
    // leaks information about a victim's flow — fail closed on GET too.
    const d = details({ session: { accountId: 'victim-id' } } as any);
    mocks.interactionDetails.mockResolvedValue(d);
    const res = await request(loadApp(), '/api/v1/oauth/interaction/uid-1');
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ message: 'interaction_user_mismatch' });
  });

  it('H1: rejects second POST when first POST already pinned a different user', async () => {
    // Pre-login resume edge: session.accountId not yet set, but a previous
    // POST (by user A) already wrote `lastSubmission.accountId`. The second
    // POST (by user B = u1 from authMiddleware mock) must be rejected.
    const d = details({ lastSubmission: { accountId: 'user-a-id' } } as any);
    mocks.interactionDetails.mockResolvedValue(d);
    const res = await request(loadApp(), '/api/v1/oauth/interaction/uid-1/consent', {
      method: 'POST',
      body: JSON.stringify({ partner_id: PARTNER_ID, approve: true }),
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ message: 'interaction_user_mismatch' });
  });

  it('H1: allows consent when session.accountId equals the dashboard user', async () => {
    // Happy path: login interaction populated session.accountId = u1, the
    // same user posts consent. Must succeed.
    const d = details({
      session: { accountId: 'u1' },
      prompt: { details: { scopes: { new: ['openid', 'offline_access', 'mcp:read', 'mcp:write'] } } },
    } as any);
    mocks.interactionDetails.mockResolvedValue(d);
    queueSelect([{ partnerId: PARTNER_ID, userId: 'u1' }], 'limit');
    queueSelect([{ partnerId: PARTNER_ID, orgId: 'org-1' }], 'limit');
    queueSelect([{ status: 'active' }], 'limit'); // partner status check
    queueUpdate();
    queueInsertGrantReturning({ firstConsented: true });
    const res = await request(loadApp(), '/api/v1/oauth/interaction/uid-1/consent', {
      method: 'POST',
      body: JSON.stringify({ partner_id: PARTNER_ID, approve: true }),
    });
    expect(res.status).toBe(200);
    // Pin marker written for follow-up POSTs.
    expect((d as any).lastSubmission).toEqual({ accountId: 'u1' });
  });

  // -------------------------------------------------------------------
  // H2 (proper fix) — `oauth_client_partner_grants` join table replaces
  // the single-winner `oauth_clients.partner_id` column. Each consenting
  // partner gets its own (client_id, partner_id) row; re-consent bumps
  // `last_consented_at` and emits a `partner_grant_refreshed` audit; first
  // consent emits `partner_grant_recorded`. Both partners independently
  // visible/revocable in the connected-apps UI.
  // -------------------------------------------------------------------
  it('H2 (proper fix): a re-consent updates last_consented_at and audits as partner_grant_refreshed', async () => {
    const d = details({
      session: { accountId: 'u1' },
      prompt: { details: { scopes: { new: ['openid', 'offline_access', 'mcp:read', 'mcp:write'] } } },
    } as any);
    mocks.interactionDetails.mockResolvedValue(d);
    queueSelect([{ partnerId: PARTNER_ID, userId: 'u1' }], 'limit');
    queueSelect([{ partnerId: PARTNER_ID, orgId: 'org-1' }], 'limit');
    queueSelect([{ status: 'active' }], 'limit'); // partner status check
    queueUpdate(); // setGrantBreezeMeta on oauth_grants
    // `firstConsented: false` => firstConsentedAt < lastConsentedAt =>
    // route classifies this as a re-consent (existing row, conflict-update).
    queueInsertGrantReturning({ firstConsented: false });

    const res = await request(loadApp(), '/api/v1/oauth/interaction/uid-1/consent', {
      method: 'POST',
      body: JSON.stringify({ partner_id: PARTNER_ID, approve: true }),
    });
    expect(res.status).toBe(200);
    expect(auditMocks.writeRouteAudit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'oauth.client.partner_grant_refreshed',
        resourceType: 'oauth_client',
        resourceId: 'client-1',
      }),
    );
  });

  it('H2 (proper fix): two different partners both succeed without stomping each other', async () => {
    // Partner A consents first. The mocks simulate an INSERT (firstConsentedAt
    // === lastConsentedAt). The route must record `partner_grant_recorded`
    // for partner A — and crucially, never UPDATEs `oauth_clients.partner_id`
    // (we don't queue a queueUpdateReturning for that path), so when partner B
    // arrives next the legacy single-winner column doesn't get clobbered.
    const dA = details({
      session: { accountId: 'u1' },
      prompt: { details: { scopes: { new: ['openid', 'offline_access'] } } },
    } as any);
    mocks.interactionDetails.mockResolvedValue(dA);
    queueSelect([{ partnerId: PARTNER_ID, userId: 'u1' }], 'limit');
    queueSelect([{ partnerId: PARTNER_ID, orgId: 'org-1' }], 'limit');
    queueSelect([{ status: 'active' }], 'limit'); // partner status check
    queueUpdate();
    queueInsertGrantReturning({ firstConsented: true });

    const resA = await request(loadApp(), '/api/v1/oauth/interaction/uid-1/consent', {
      method: 'POST',
      body: JSON.stringify({ partner_id: PARTNER_ID, approve: true }),
    });
    expect(resA.status).toBe(200);
    expect(mocks.update).toHaveBeenCalledTimes(1); // only setGrantBreezeMeta
    // No UPDATE on oauth_clients — the legacy stomping path is gone.
    expect(mocks.insert).toHaveBeenCalledTimes(1); // only the join-table INSERT
  });

  // -------------------------------------------------------------------
  // H3 — Scope intersection. Granted scopes MUST be a subset of what the
  // consent UI displayed (prompt.details.scopes.new ∪ scopes.accepted).
  // -------------------------------------------------------------------
  it('H3: grants only the intersection of requested ∩ displayed scopes', async () => {
    // Requested set is larger than displayed set: user is told they're
    // approving `openid` and `mcp:read`, but params.scope also asks for
    // `mcp:execute`. The grant must NOT include mcp:execute.
    const d = details({
      session: { accountId: 'u1' },
      params: {
        client_id: 'client-1',
        client_name: 'Claude Desktop',
        resource: 'https://api.example/mcp/server',
        scope: 'openid mcp:read mcp:execute',
      },
      prompt: { details: { scopes: { new: ['openid', 'mcp:read'] } } },
    } as any);
    mocks.interactionDetails.mockResolvedValue(d);
    queueSelect([{ partnerId: PARTNER_ID, userId: 'u1' }], 'limit');
    queueSelect([{ partnerId: PARTNER_ID, orgId: 'org-1' }], 'limit');
    queueSelect([{ status: 'active' }], 'limit'); // partner status check
    queueUpdate();
    queueInsertGrantReturning({ firstConsented: true });

    const res = await request(loadApp(), '/api/v1/oauth/interaction/uid-1/consent', {
      method: 'POST',
      body: JSON.stringify({ partner_id: PARTNER_ID, approve: true }),
    });
    expect(res.status).toBe(200);
    // OIDC scope set: only the intersection.
    expect(mocks.Grant.instances[0]?.addOIDCScope).toHaveBeenCalledWith('openid mcp:read');
    expect(mocks.Grant.instances[0]?.addOIDCScope)
      .not.toHaveBeenCalledWith('openid mcp:read mcp:execute');
    // Resource scope: only mcp:read (mcp:execute was requested but not
    // displayed, so it's stripped).
    expect(mocks.Grant.instances[0]?.addResourceScope)
      .toHaveBeenCalledWith('https://api.example/mcp/server', 'mcp:read');
    expect(mocks.Grant.instances[0]?.addResourceScope)
      .not.toHaveBeenCalledWith('https://api.example/mcp/server', 'mcp:read mcp:execute');
    expect(mocks.Grant.instances[0]?.addResourceScope)
      .not.toHaveBeenCalledWith('https://api.example/mcp/server', 'mcp:execute');
  });

  it('H3: returns 400 invalid_scope when no requested scope is displayed', async () => {
    // Pathological case: every requested scope is outside the displayed set.
    // We refuse rather than silently mint an empty-scope token.
    const d = details({
      session: { accountId: 'u1' },
      params: {
        client_id: 'client-1',
        client_name: 'Claude Desktop',
        resource: 'https://api.example/mcp/server',
        scope: 'mcp:execute',
      },
      prompt: { details: { scopes: { new: ['openid', 'mcp:read'] } } },
    } as any);
    mocks.interactionDetails.mockResolvedValue(d);
    queueSelect([{ partnerId: PARTNER_ID, userId: 'u1' }], 'limit');
    queueSelect([{ partnerId: PARTNER_ID, orgId: 'org-1' }], 'limit');
    queueSelect([{ status: 'active' }], 'limit'); // partner status check

    const res = await request(loadApp(), '/api/v1/oauth/interaction/uid-1/consent', {
      method: 'POST',
      body: JSON.stringify({ partner_id: PARTNER_ID, approve: true }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ message: 'invalid_scope' });
  });

  it('H3: login-prompt fallback grants params.scope when prompt.details is empty', async () => {
    // First-visit single-step flow: oidc-provider has issued a `login`
    // prompt but not yet a `consent` prompt, so `prompt.details` is empty.
    // The consent UI in this state is rendered from `details.params.scope`,
    // so the H3 displayed-scope check must fall back to the request param.
    // Without this fallback the consent POST would 400 on every fresh
    // login+consent cycle (regression caught by the OAuth integration test
    // in CI smoke).
    const d = details({
      session: undefined,
      prompt: { name: 'login', details: {} },
    } as any);
    mocks.interactionDetails.mockResolvedValue(d);
    queueSelect([{ partnerId: PARTNER_ID, userId: 'u1' }], 'limit');
    queueSelect([{ partnerId: PARTNER_ID, orgId: 'org-1' }], 'limit');
    queueSelect([{ status: 'active' }], 'limit'); // partner status check
    queueUpdate(); // setGrantBreezeMeta on oauth_grants
    queueInsertGrantReturning({ firstConsented: true });

    const res = await request(loadApp(), '/api/v1/oauth/interaction/uid-1/consent', {
      method: 'POST',
      body: JSON.stringify({ partner_id: PARTNER_ID, approve: true }),
    });
    expect(res.status).toBe(200);
    expect(mocks.Grant.instances[0]?.addOIDCScope)
      .toHaveBeenCalledWith('openid offline_access mcp:read mcp:write');
    expect(mocks.Grant.instances[0]?.addResourceScope)
      .toHaveBeenCalledWith('https://api.example/mcp/server', 'mcp:read mcp:write');
  });

  it('H3: re-consent with prompt=consent and an existing grant falls back to params.scope', async () => {
    // Second authorize for a client the user already consented to (e.g. the
    // MCP client lost its token and restarted the flow with prompt=consent).
    // oidc-provider raises a `consent` prompt whose only reason is
    // `consent_prompt`; the existing grant already covers every scope, so
    // `prompt.details` carries no new/accepted/missing scopes. The GET
    // handler renders the consent UI from `params.scope` in that state, so
    // the POST must accept the same set — previously it 400'd invalid_scope
    // and the user could never re-authorize (2026-09-11).
    const d = details({
      session: { accountId: 'u1' },
      prompt: { name: 'consent', reasons: ['consent_prompt'], details: {} },
    } as any);
    mocks.interactionDetails.mockResolvedValue(d);
    queueSelect([{ partnerId: PARTNER_ID, userId: 'u1' }], 'limit');
    queueSelect([{ partnerId: PARTNER_ID, orgId: 'org-1' }], 'limit');
    queueSelect([{ status: 'active' }], 'limit'); // partner status check
    queueUpdate(); // setGrantBreezeMeta on oauth_grants
    queueInsertGrantReturning({ firstConsented: false });

    const res = await request(loadApp(), '/api/v1/oauth/interaction/uid-1/consent', {
      method: 'POST',
      body: JSON.stringify({ partner_id: PARTNER_ID, approve: true }),
    });
    expect(res.status).toBe(200);
    expect(mocks.Grant.instances[0]?.addResourceScope)
      .toHaveBeenCalledWith('https://api.example/mcp/server', 'mcp:read mcp:write');
  });

  // -------------------------------------------------------------------
  // MCP-OAUTH-01 — consent bug (a): the POST handler must recompute the
  // MCP-scope intersection against the SELECTED partner's authoritative
  // policy server-side. A client that requests (and is even shown) a
  // broader scope set than the partner's `mcp_allowed_scopes` policy
  // permits must still only get the policy-allowed subset persisted into
  // the grant.
  // -------------------------------------------------------------------
  it('MCP-OAUTH-01: consent POST persists only the partner-policy-allowed scope subset', async () => {
    const d = details({
      session: { accountId: 'u1' },
      prompt: { details: { scopes: { new: ['openid', 'offline_access', 'mcp:read', 'mcp:write'] } } },
    } as any);
    mocks.interactionDetails.mockResolvedValue(d);
    queueSelect([{ partnerId: PARTNER_ID, userId: 'u1' }], 'limit');
    queueSelect([{ partnerId: PARTNER_ID, orgId: 'org-1' }], 'limit');
    queueSelect([{ status: 'active' }], 'limit'); // partner status check
    queueUpdate();
    queueInsertGrantReturning({ firstConsented: true });
    // Selected partner's policy narrows requested+displayed mcp:read+mcp:write
    // down to mcp:read only — simulates a read-only partner.
    mocks.computeEffectiveMcpScopes.mockResolvedValueOnce(['mcp:read']);

    const res = await request(loadApp(), '/api/v1/oauth/interaction/uid-1/consent', {
      method: 'POST',
      body: JSON.stringify({ partner_id: PARTNER_ID, approve: true }),
    });

    expect(res.status).toBe(200);
    expect(mocks.computeEffectiveMcpScopes).toHaveBeenCalledWith({
      requested: ['openid', 'offline_access', 'mcp:read', 'mcp:write'],
      partnerId: PARTNER_ID,
      hasGrant: true,
    });
    // The policy-narrowed set IS the final addOIDCScope call. (A separate,
    // EARLIER addOIDCScope call — pre-existing, unrelated to this fix —
    // satisfies oidc-provider's own `missingOIDCScope` prompt bookkeeping
    // from the unfiltered `prompt.details.scopes.new`; oidc-provider unions
    // OIDC-scope calls rather than replacing, so that call's mcp:write is
    // harmless dead storage here: this provider always defaults a resource
    // indicator (`defaultResource` in provider.ts), so the actual MCP
    // access-token scope is ALWAYS drawn from `getResourceScopeFiltered`
    // against `addResourceScope`'s narrowed set below, never from
    // `openid.scope`/`getOIDCScopeFiltered`.)
    expect(mocks.Grant.instances[0]?.addOIDCScope).toHaveBeenCalledWith('openid offline_access mcp:read');
    expect(mocks.Grant.instances[0]?.addResourceScope)
      .toHaveBeenCalledWith('https://api.example/mcp/server', 'mcp:read');
    expect(mocks.Grant.instances[0]?.addResourceScope)
      .not.toHaveBeenCalledWith('https://api.example/mcp/server', 'mcp:read mcp:write');
  });

  it('MCP-OAUTH-01: partner-policy narrowing also applies on the prompt=login single-step path', async () => {
    // Same scenario as the H3 login-prompt-fallback test above, but the
    // selected partner's policy only allows mcp:read. Before the fix, the
    // login-prompt fallback seeded `displayedScopeSet` straight from
    // `params.scope` with no partner-policy narrowing at all — this is the
    // exact regression MCP-OAUTH-01 closes on that path.
    const d = details({
      session: undefined,
      prompt: { name: 'login', details: {} },
    } as any);
    mocks.interactionDetails.mockResolvedValue(d);
    queueSelect([{ partnerId: PARTNER_ID, userId: 'u1' }], 'limit');
    queueSelect([{ partnerId: PARTNER_ID, orgId: 'org-1' }], 'limit');
    queueSelect([{ status: 'active' }], 'limit'); // partner status check
    queueUpdate();
    queueInsertGrantReturning({ firstConsented: true });
    mocks.computeEffectiveMcpScopes.mockResolvedValueOnce(['mcp:read']);

    const res = await request(loadApp(), '/api/v1/oauth/interaction/uid-1/consent', {
      method: 'POST',
      body: JSON.stringify({ partner_id: PARTNER_ID, approve: true }),
    });

    expect(res.status).toBe(200);
    expect(mocks.computeEffectiveMcpScopes).toHaveBeenCalledWith({
      requested: ['openid', 'offline_access', 'mcp:read', 'mcp:write'],
      partnerId: PARTNER_ID,
      hasGrant: true,
    });
    expect(mocks.Grant.instances[0]?.addOIDCScope).toHaveBeenCalledWith('openid offline_access mcp:read');
    expect(mocks.Grant.instances[0]?.addResourceScope)
      .toHaveBeenCalledWith('https://api.example/mcp/server', 'mcp:read');
  });

  it('MCP-OAUTH-01 (Fix round 1): the un-narrowed missingResourceScopes union cannot smuggle broader scopes into the grant', async () => {
    // Mirrors REAL oidc-provider state, not the idealized shape the earlier
    // MCP-OAUTH-01 tests used. `checkResource` runs at /oauth/auth time,
    // BEFORE any partner is chosen (hasGrant:false), so on essentially every
    // real first-time MCP consent `prompt.details.missingResourceScopes`
    // is populated with the CLIENT'S FULL REQUESTED scope set for the MCP
    // resource — not narrowed by any partner policy. The pre-existing
    // unconditional loop over `missingResourceScopes` (oauthInteraction.ts
    // ~line 299) used to call `grant.addResourceScope(res, ...)` with that
    // full set. Because `Grant.addResourceScope` UNIONS with prior values
    // (node_modules/.../oidc-provider/lib/models/grant.js:143-160), a LATER
    // narrower `addResourceScope` call from the effective-scopes narrowing
    // below could never shrink it back down — so the first access token
    // minted after consent would carry the client's full requested scopes,
    // not the partner's `mcp_allowed_scopes` policy. This is MCP-OAUTH-01.
    const d = details({
      session: { accountId: 'u1' },
      prompt: {
        details: {
          scopes: { new: ['openid', 'offline_access', 'mcp:read', 'mcp:write', 'mcp:execute'] },
          missingResourceScopes: {
            'https://api.example/mcp/server': ['mcp:read', 'mcp:write', 'mcp:execute'],
          },
        },
      },
    } as any);
    mocks.interactionDetails.mockResolvedValue(d);
    queueSelect([{ partnerId: PARTNER_ID, userId: 'u1' }], 'limit');
    queueSelect([{ partnerId: PARTNER_ID, orgId: 'org-1' }], 'limit');
    queueSelect([{ status: 'active' }], 'limit'); // partner status check
    queueUpdate();
    queueInsertGrantReturning({ firstConsented: true });
    // Selected partner's policy allows only mcp:read.
    mocks.computeEffectiveMcpScopes.mockResolvedValueOnce(['mcp:read']);

    const res = await request(loadApp(), '/api/v1/oauth/interaction/uid-1/consent', {
      method: 'POST',
      body: JSON.stringify({ partner_id: PARTNER_ID, approve: true }),
    });

    expect(res.status).toBe(200);

    // Assert on the calls themselves — not just the net getResourceScope()
    // result — so union semantics cannot smuggle a broader scope through:
    // collect every addResourceScope call that ever touched the MCP
    // resource and every rejectResourceScope call that ever subtracted from
    // it, and prove the union of (added - rejected) is exactly {mcp:read}.
    const grantInstance = mocks.Grant.instances[0] as unknown as {
      addResourceScope: { mock: { calls: [string, string][] } };
      rejectResourceScope?: { mock: { calls: [string, string][] } };
    };
    const MCP_RESOURCE = 'https://api.example/mcp/server';
    const addedScopes = new Set(
      grantInstance.addResourceScope.mock.calls
        .filter(([res]) => res === MCP_RESOURCE)
        .flatMap(([, scope]) => scope.split(' ')),
    );
    const rejectedScopes = new Set(
      (grantInstance.rejectResourceScope?.mock.calls ?? [])
        .filter(([res]) => res === MCP_RESOURCE)
        .flatMap(([, scope]) => scope.split(' ')),
    );
    const netScopes = new Set([...addedScopes].filter((s) => !rejectedScopes.has(s)));

    expect(netScopes).toEqual(new Set(['mcp:read']));
    // Belt-and-suspenders: this implementation's chosen fix owns the MCP
    // resource with a single write of exactly the narrowed set — prove that
    // directly too, so a future refactor that reintroduces a second,
    // broader `addResourceScope` call for this resource (even one that
    // "happens" to net out correctly today) fails this test immediately.
    const mcpResourceCalls = grantInstance.addResourceScope.mock.calls
      .filter(([res]) => res === MCP_RESOURCE);
    expect(mcpResourceCalls).toEqual([[MCP_RESOURCE, 'mcp:read']]);
  });

  it('GET /interaction/:uid: login-prompt fallback returns scopes from params', async () => {
    // Mirror of the POST fallback: the GET endpoint serving the consent UI
    // must surface the requested scopes when prompt.details is empty,
    // otherwise the user sees a blank consent screen.
    const d = details({
      session: { accountId: 'u1' },
      lastSubmission: { accountId: 'u1' },
      prompt: { name: 'login', details: {} },
    } as any);
    mocks.interactionDetails.mockResolvedValue(d);
    queueSelect([{ partnerId: PARTNER_ID, partnerName: 'Acme' }]);
    queueSelect([{ metadata: { client_name: 'Claude Desktop' } }], 'limit');

    const res = await request(loadApp(), '/api/v1/oauth/interaction/uid-1');
    expect(res.status).toBe(200);
    const body = await res.json() as { scopes: string[] };
    expect(body.scopes).toEqual(['openid', 'offline_access', 'mcp:read', 'mcp:write']);
  });

  // -------------------------------------------------------------------
  // BILLING_URL redirect — inactive partner status gate
  // When a partner's status is not 'active', the consent handler hands off
  // to the billing service (if BILLING_URL is set) or returns 402.
  // -------------------------------------------------------------------
  describe('consent redirects inactive partners to BILLING_URL', () => {
    it('returns redirectTo BILLING_URL when partner.status=pending and BILLING_URL is set', async () => {
      configState.billingUrl = 'https://billing.example.com/setup';
      const d = details({
        session: { accountId: 'u1' },
        prompt: { details: { scopes: { new: ['openid', 'offline_access', 'mcp:read', 'mcp:write'] } } },
      } as any);
      mocks.interactionDetails.mockResolvedValue(d);
      // Queue 1: membership check (hasAccess)
      queueSelect([{ partnerId: PARTNER_ID, userId: 'u1' }], 'limit');
      // Queue 2: user org lookup
      queueSelect([{ partnerId: PARTNER_ID, orgId: 'org-1' }], 'limit');
      // Queue 3: partner status check — returns 'pending'
      queueSelect([{ status: 'pending' }], 'limit');

      const res = await request(loadApp(), '/api/v1/oauth/interaction/uid-1/consent', {
        method: 'POST',
        body: JSON.stringify({ partner_id: PARTNER_ID, approve: true }),
      });
      expect(res.status).toBe(200);
      const body = await res.json() as { redirectTo: string };
      expect(body.redirectTo).toBe(`https://billing.example.com/setup?uid=uid-1`);
      // No grant should be minted
      expect(mocks.Grant.instances).toHaveLength(0);
    });

    it('falls through to grant.save when partner.status=active', async () => {
      configState.billingUrl = 'https://billing.example.com/setup';
      const d = details({
        session: { accountId: 'u1' },
        prompt: { details: { scopes: { new: ['openid', 'offline_access', 'mcp:read', 'mcp:write'] } } },
      } as any);
      mocks.interactionDetails.mockResolvedValue(d);
      // Queue 1: membership check
      queueSelect([{ partnerId: PARTNER_ID, userId: 'u1' }], 'limit');
      // Queue 2: user org lookup
      queueSelect([{ partnerId: PARTNER_ID, orgId: 'org-1' }], 'limit');
      // Queue 3: partner status check — returns 'active', falls through
      queueSelect([{ status: 'active' }], 'limit');
      queueUpdate(); // setGrantBreezeMeta on oauth_grants
      queueInsertGrantReturning({ firstConsented: true });

      const res = await request(loadApp(), '/api/v1/oauth/interaction/uid-1/consent', {
        method: 'POST',
        body: JSON.stringify({ partner_id: PARTNER_ID, approve: true }),
      });
      expect(res.status).toBe(200);
      const body = await res.json() as { redirectTo: string };
      // Should follow normal consent flow — redirectTo points to OIDC auth resume
      expect(body.redirectTo).toMatch(/\/oauth\/auth\/uid-1$/);
      // Grant WAS minted
      expect(mocks.Grant.instances).toHaveLength(1);
    });

    it('returns 404 when partner row is missing despite confirmed membership', async () => {
      configState.billingUrl = 'https://billing.example.com/setup';
      const d = details({
        session: { accountId: 'u1' },
        prompt: { details: { scopes: { new: ['openid', 'offline_access', 'mcp:read', 'mcp:write'] } } },
      } as any);
      mocks.interactionDetails.mockResolvedValue(d);
      // Queue 1: membership check — confirms hasAccess
      queueSelect([{ partnerId: PARTNER_ID, userId: 'u1' }], 'limit');
      // Queue 2: user org lookup
      queueSelect([{ partnerId: PARTNER_ID, orgId: 'org-1' }], 'limit');
      // Queue 3: partner status check — returns [] (row missing, data integrity edge case)
      queueSelect([], 'limit');

      const res = await request(loadApp(), '/api/v1/oauth/interaction/uid-1/consent', {
        method: 'POST',
        body: JSON.stringify({ partner_id: PARTNER_ID, approve: true }),
      });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ message: 'partner not found' });
      // No grant should be minted
      expect(mocks.Grant.instances).toHaveLength(0);
    });

    it('redirects to BILLING_URL when partner.status=suspended', async () => {
      configState.billingUrl = 'https://billing.example.com/setup';
      const d = details({
        session: { accountId: 'u1' },
        prompt: { details: { scopes: { new: ['openid', 'offline_access', 'mcp:read', 'mcp:write'] } } },
      } as any);
      mocks.interactionDetails.mockResolvedValue(d);
      // Queue 1: membership check
      queueSelect([{ partnerId: PARTNER_ID, userId: 'u1' }], 'limit');
      // Queue 2: user org lookup
      queueSelect([{ partnerId: PARTNER_ID, orgId: 'org-1' }], 'limit');
      // Queue 3: partner status check — returns 'suspended'
      queueSelect([{ status: 'suspended' }], 'limit');

      const res = await request(loadApp(), '/api/v1/oauth/interaction/uid-1/consent', {
        method: 'POST',
        body: JSON.stringify({ partner_id: PARTNER_ID, approve: true }),
      });
      expect(res.status).toBe(200);
      const body = await res.json() as { redirectTo: string };
      expect(body.redirectTo).toBe(`https://billing.example.com/setup?uid=uid-1`);
      // No grant should be minted
      expect(mocks.Grant.instances).toHaveLength(0);
    });

    it('returns 402 subscription_required when status=pending and BILLING_URL is empty', async () => {
      configState.billingUrl = undefined;
      const d = details({
        session: { accountId: 'u1' },
        prompt: { details: { scopes: { new: ['openid', 'offline_access', 'mcp:read', 'mcp:write'] } } },
      } as any);
      mocks.interactionDetails.mockResolvedValue(d);
      // Queue 1: membership check
      queueSelect([{ partnerId: PARTNER_ID, userId: 'u1' }], 'limit');
      // Queue 2: user org lookup
      queueSelect([{ partnerId: PARTNER_ID, orgId: 'org-1' }], 'limit');
      // Queue 3: partner status check — returns 'pending', no BILLING_URL
      queueSelect([{ status: 'pending' }], 'limit');

      const res = await request(loadApp(), '/api/v1/oauth/interaction/uid-1/consent', {
        method: 'POST',
        body: JSON.stringify({ partner_id: PARTNER_ID, approve: true }),
      });
      expect(res.status).toBe(402);
      expect(await res.json()).toEqual({ message: 'subscription_required' });
      expect(mocks.Grant.instances).toHaveLength(0);
    });
  });

  it('returns 500 when interactionDetails throws an unexpected error', async () => {
    mocks.interactionDetails.mockRejectedValueOnce(new Error('boom'));
    const res = await request(loadApp(), '/api/v1/oauth/interaction/uid-1');
    expect(res.status).toBe(500);
  });

  it('returns 401 when authMiddleware rejects (no Bearer header)', async () => {
    // Replace the per-test authMiddleware mock with the real-shape rejection
    // so we can assert the routes propagate auth failures rather than silently
    // accepting all callers.
    const authMod = await import('../middleware/auth');
    const HTTPException = (await import('hono/http-exception')).HTTPException;
    vi.mocked(authMod.authMiddleware).mockImplementationOnce(async () => {
      throw new HTTPException(401, { message: 'Missing or invalid authorization header' });
    });
    const res = await request(loadApp(), '/api/v1/oauth/interaction/uid-1');
    expect(res.status).toBe(401);
  });
  describe('decisions only from the browser that started the request', () => {
    const consent = (body: Record<string, unknown>, interactionCookie: string | null) =>
      request(loadApp(), '/api/v1/oauth/interaction/uid-1/consent', {
        method: 'POST',
        body: JSON.stringify(body),
      }, { interactionCookie });

    it('GET refuses a browser without the interaction cookie and reveals nothing', async () => {
      mocks.interactionDetails.mockResolvedValueOnce(details());
      const res = await request(loadApp(), '/api/v1/oauth/interaction/uid-1', undefined, { interactionCookie: null });
      expect(res.status).toBe(403);
      const body = await res.json() as { message: string; client?: unknown; partners?: unknown };
      expect(body.message).toMatch(/started in another browser/);
      expect(body.client).toBeUndefined();
      expect(body.partners).toBeUndefined();
      expect(mocks.select).not.toHaveBeenCalled();
    });

    it('GET refuses a browser whose interaction cookie names a different request', async () => {
      mocks.interactionDetails.mockResolvedValueOnce(details());
      const res = await request(loadApp(), '/api/v1/oauth/interaction/uid-1', undefined, { interactionCookie: 'uid-other' });
      expect(res.status).toBe(403);
      expect(mocks.select).not.toHaveBeenCalled();
    });

    it('approve from a browser without the interaction cookie changes nothing', async () => {
      const interaction = details();
      mocks.interactionDetails.mockResolvedValueOnce(interaction);
      const res = await consent({ partner_id: PARTNER_ID, approve: true }, null);
      expect(res.status).toBe(403);
      expect(mocks.Grant.instances).toHaveLength(0);
      expect(interaction.save).not.toHaveBeenCalled();
      expect(interaction.result).toBeUndefined();
      expect((interaction as { lastSubmission?: unknown }).lastSubmission).toBeUndefined();
      expect(mocks.insert).not.toHaveBeenCalled();
      expect(auditMocks.writeRouteAudit).not.toHaveBeenCalled();
    });

    it('approve from a browser holding the cookie of another request changes nothing', async () => {
      const interaction = details();
      mocks.interactionDetails.mockResolvedValueOnce(interaction);
      const res = await consent({ partner_id: PARTNER_ID, approve: true }, 'uid-other');
      expect(res.status).toBe(403);
      expect(mocks.Grant.instances).toHaveLength(0);
      expect(interaction.save).not.toHaveBeenCalled();
      expect(interaction.result).toBeUndefined();
    });

    it('deny from a browser without the interaction cookie changes nothing', async () => {
      const interaction = details();
      mocks.interactionDetails.mockResolvedValueOnce(interaction);
      const res = await consent({ partner_id: PARTNER_ID, approve: false }, null);
      expect(res.status).toBe(403);
      expect(interaction.save).not.toHaveBeenCalled();
      expect(interaction.result).toBeUndefined();
    });

    it('reads the interaction cookie through the provider from the raw request', async () => {
      mocks.interactionDetails.mockResolvedValueOnce(details());
      queueSelect([]);
      queueSelect([], 'limit');
      await request(loadApp(), '/api/v1/oauth/interaction/uid-1');
      expect(mocks.browserInteraction).toHaveBeenCalledTimes(1);
      const [req, res] = mocks.browserInteraction.mock.calls[0] as [any, any];
      expect(req.headers.cookie).toBe('_interaction=uid-1');
      expect(res).toBeDefined();
    });

    it('returns 500, not a browser refusal, when the cookie lookup fails unexpectedly', async () => {
      mocks.interactionDetails.mockResolvedValueOnce(details());
      mocks.browserInteraction.mockRejectedValueOnce(new Error('adapter down'));
      const res = await request(loadApp(), '/api/v1/oauth/interaction/uid-1');
      expect(res.status).toBe(500);
    });

    // One message for every refusal: the server cannot tell an older request
    // that a newer one in this browser replaced from a request another
    // browser started, and the text must say nothing about anyone else's.
    const refusals: Array<[string, () => void, string | null]> = [
      ['a request another browser started (no cookie)', () => {}, null],
      ['an older request replaced by a newer one in this browser', () => {}, 'uid-newer'],
      ['a session that ended', () => {
        mocks.browserInteraction.mockRejectedValueOnce(new oidcErrors.SessionNotFound('session not found'));
      }, 'uid-1'],
      ['a session whose account changed', () => {
        mocks.browserInteraction.mockRejectedValueOnce(new oidcErrors.SessionNotFound('session principal changed'));
      }, 'uid-1'],
    ];
    for (const [label, arrange, cookie] of refusals) {
      it(`refusal for ${label} names every cause, carries a code, and reveals no other request`, async () => {
        for (const approve of [undefined, true, false]) {
          mocks.interactionDetails.mockResolvedValueOnce(details());
          arrange();
          const res = approve === undefined
            ? await request(loadApp(), '/api/v1/oauth/interaction/uid-1', undefined, { interactionCookie: cookie })
            : await consent({ partner_id: PARTNER_ID, approve }, cookie);
          expect(res.status).toBe(403);
          const body = await res.json() as Record<string, unknown>;
          expect(body.code).toBe('interaction_not_in_this_browser');
          expect(INTERACTION_NOT_IN_THIS_BROWSER_CODE).toBe(body.code);
          expect(body.message).toBe(INTERACTION_NOT_IN_THIS_BROWSER_MESSAGE);
          expect(String(body.message)).toMatch(/another browser/);
          expect(String(body.message)).toMatch(/replaced by a newer request/);
          expect(String(body.message)).toMatch(/session .* ended or changed/);
          expect(JSON.stringify(body)).not.toContain('uid-newer');
          expect(Object.keys(body).sort()).toEqual(['code', 'message']);
        }
      });
    }

    it('logs why the provider refused, so support can tell the cases apart', async () => {
      const info = vi.mocked(logOauthInfo);
      info.mockClear();
      mocks.interactionDetails.mockResolvedValueOnce(details());
      mocks.browserInteraction.mockRejectedValueOnce(new oidcErrors.SessionNotFound('session principal changed'));
      await request(loadApp(), '/api/v1/oauth/interaction/uid-1');
      mocks.interactionDetails.mockResolvedValueOnce(details());
      await request(loadApp(), '/api/v1/oauth/interaction/uid-1', undefined, { interactionCookie: 'uid-newer' });
      expect(info.mock.calls.map(([args]) => args.context)).toEqual([
        { uid: 'uid-1', reason: 'session principal changed' },
        { uid: 'uid-1', reason: 'cookie names a different request' },
      ]);
    });

    it('still reports an expired request as 404 before checking the browser', async () => {
      mocks.interactionDetails.mockResolvedValueOnce(undefined);
      const res = await request(loadApp(), '/api/v1/oauth/interaction/uid-1', undefined, { interactionCookie: null });
      expect(res.status).toBe(404);
    });
  });
});
