import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import { z as zod } from 'zod';
import { SQL, Param } from 'drizzle-orm';
import { __dispatchBootstrapAuthToolForTests, __loadMcpBootstrapForTests } from './mcpServer';

// Bootstrap authTools (send_deployment_invites, configure_defaults) write into
// one concrete organization. A partner-scope caller carries no organization of
// its own, so the dispatcher picks a default. That default must come from the
// caller's own organization list (which already leaves out every organization
// that blocks the caller's OAuth client), and a caller with no organization
// gets a plain refusal before the ledger or the handler runs.

const PARTNER = '0e0e0e0e-0e0e-4e0e-8e0e-0e0e0e0e0e0e';
const ORG_OLD = '0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a'; // the partner's oldest organization
const ORG_NEW = '0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b';
const ORGS_BY_AGE = [ORG_OLD, ORG_NEW];

const testState = vi.hoisted(() => {
  const originalEnv = {
    NODE_ENV: process.env.NODE_ENV,
    EXEC_ADMIN: process.env.MCP_REQUIRE_EXECUTE_ADMIN,
    ALLOWLIST: process.env.MCP_EXECUTE_TOOL_ALLOWLIST,
  };
  process.env.NODE_ENV = 'production';
  process.env.MCP_REQUIRE_EXECUTE_ADMIN = 'false';
  process.env.MCP_EXECUTE_TOOL_ALLOWLIST = '*';
  return { originalEnv };
});

const mocks = vi.hoisted(() => ({
  ledgerBegin: vi.fn(),
  ledgerComplete: vi.fn(),
  configureHandler: vi.fn(),
  getUserPermissions: vi.fn(),
}));

// Collects the literal values a drizzle condition carries, so the fake below
// can honour an organization-id filter without a database.
function collectValues(node: unknown, out: unknown[] = []): unknown[] {
  if (Array.isArray(node)) {
    for (const item of node) collectValues(item, out);
  } else if (node instanceof Param) {
    collectValues(node.value, out);
  } else if (node instanceof SQL) {
    collectValues(node.queryChunks, out);
  } else if (typeof node === 'string') {
    out.push(node);
  }
  return out;
}

// organizations rows oldest first; a condition that names organization ids
// keeps only those rows. The partner billing-email read gets the same rows.
function rowsFor(cond: unknown) {
  const values = collectValues(cond);
  const named = ORGS_BY_AGE.filter((id) => values.includes(id));
  return (named.length > 0 ? named : ORGS_BY_AGE).map((id) => ({ id, billingEmail: 'admin@example.com' }));
}

vi.mock('../db', () => ({
  db: {
    select: () => ({
      from: () => ({
        where: (cond: unknown) => {
          const rows = rowsFor(cond);
          return {
            limit: async (n: number) => rows.slice(0, n),
            orderBy: () => ({ limit: async (n: number) => rows.slice(0, n) }),
          };
        },
      }),
    }),
  },
  withDbAccessContext: vi.fn((_ctx: any, fn: any) => fn()),
  withSystemDbAccessContext: vi.fn((fn: any) => fn()),
  runOutsideDbContext: vi.fn((fn: () => any) => fn()),
  getCurrentDbAccessContext: vi.fn(() => undefined),
}));

vi.mock('../db/schema', () => ({
  devices: {}, alerts: {}, scripts: {}, automations: {},
  organizations: { id: 'organizations.id', partnerId: 'organizations.partnerId', createdAt: 'organizations.createdAt' },
  partners: { id: 'partners.id', billingEmail: 'partners.billingEmail' },
}));

vi.mock('../services/mcpToolExecutionLedger', () => ({
  beginMcpToolExecutionLedger: (...args: any[]) => mocks.ledgerBegin(...args),
  completeMcpToolExecutionLedger: (...args: any[]) => mocks.ledgerComplete(...args),
}));
vi.mock('../services/auditEvents', () => ({
  writeAuditEvent: vi.fn(),
  requestLikeFromSnapshot: vi.fn(() => ({})),
}));
vi.mock('../services/permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/permissions')>()),
  getUserPermissions: (...args: any[]) => mocks.getUserPermissions(...args),
}));
vi.mock('../services/redis', () => ({ getRedis: () => ({}) }));
vi.mock('../services/rate-limit', () => ({
  rateLimiter: vi.fn(async () => ({ allowed: true, resetAt: new Date(Date.now() + 60000) })),
}));
vi.mock('../middleware/bearerTokenAuth', () => ({
  bearerTokenAuthMiddleware: async () => { throw new Error('not used'); },
  resolvePartnerAccessibleOrgIds: async () => ORGS_BY_AGE,
  filterBlockedOAuthClientOrgIds: async (orgIds: string[]) => orgIds,
}));
vi.mock('./mcpExecutionOrg', () => ({
  resolveMcpExecutionOrgId: () => ORG_OLD,
  resolveMcpExecutionContext: async () => ({ orgId: ORG_OLD }),
  McpExecutionOrgError: class McpExecutionOrgError extends Error {},
}));
vi.mock('../services/aiTools', () => ({
  getToolDefinitions: () => [],
  executeTool: vi.fn(),
  getToolTier: () => undefined,
}));
vi.mock('../modules/mcpInvites', () => ({
  initMcpBootstrap: () => ({
    unauthTools: [],
    authTools: [
      {
        definition: { name: 'configure_defaults', description: 'fake', inputSchema: zod.object({}).passthrough() },
        handler: (...args: any[]) => mocks.configureHandler(...args),
      },
    ],
  }),
}));

async function makeContext(): Promise<any> {
  let captured: unknown;
  const app = new Hono();
  app.get('/', (c) => {
    captured = c;
    return c.text('ok');
  });
  await app.request('/');
  return captured;
}

/** A partner-scope OAuth caller whose context lists `accessibleOrgIds`. */
async function dispatch(accessibleOrgIds: string[]) {
  const bootstrap = await __loadMcpBootstrapForTests();
  const tool = bootstrap!.authTools.find((t: any) => t.definition.name === 'configure_defaults')!;
  const apiKey = {
    id: 'oauth:jti-1',
    orgId: null,
    partnerId: PARTNER,
    name: 'OAuth bearer',
    keyPrefix: 'oauth',
    mcpDomains: null,
    scopes: ['ai:read', 'ai:execute'],
    rateLimit: 1000,
    createdBy: 'user-1',
    oauthGrantId: 'grant-1',
    oauthClientId: 'client-1',
  };
  const auth = {
    principal: { kind: 'oauth_grant', grantId: 'grant-1' },
    user: { id: 'user-1', email: 'key@example.com' },
    token: { roleId: 'role-1' },
    scope: 'partner',
    orgId: null,
    partnerId: PARTNER,
    accessibleOrgIds,
    canAccessOrg: (orgId: string) => accessibleOrgIds.includes(orgId),
    orgCondition: () => undefined,
  };
  return __dispatchBootstrapAuthToolForTests(
    1,
    tool as any,
    {},
    auth as any,
    apiKey.scopes,
    apiKey as any,
    await makeContext(),
    {
      requestId: '00000000-0000-4000-8000-0000000000b1',
      era: 'legacy',
      protocolVersion: '2025-11-25',
      transport: 'streamable_http',
      sessionId: 'sess-1',
      principalKey: 'oauth:grant-1',
      tokenJti: null,
      clientInfo: null,
    },
  ) as Promise<any>;
}

beforeEach(() => {
  process.env.NODE_ENV = 'production';
  process.env.MCP_REQUIRE_EXECUTE_ADMIN = 'false';
  process.env.MCP_EXECUTE_TOOL_ALLOWLIST = '*';
  mocks.getUserPermissions.mockReset().mockResolvedValue({
    permissions: [{ resource: '*', action: '*' }],
    partnerId: PARTNER, orgId: null, roleId: 'role-1', scope: 'partner',
  });
  mocks.ledgerBegin.mockReset().mockImplementation(async (input: { orgId?: string }) => ({
    executionId: 'exec-1', sessionId: 'sess-1', orgId: input?.orgId ?? null,
  }));
  mocks.ledgerComplete.mockReset().mockResolvedValue(undefined);
  mocks.configureHandler.mockReset().mockResolvedValue({ applied: {} });
});

afterEach(() => {
  for (const [k, v] of [
    ['NODE_ENV', testState.originalEnv.NODE_ENV],
    ['MCP_REQUIRE_EXECUTE_ADMIN', testState.originalEnv.EXEC_ADMIN],
    ['MCP_EXECUTE_TOOL_ALLOWLIST', testState.originalEnv.ALLOWLIST],
  ] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe('bootstrap authTool default organization for a partner-scope caller', () => {
  it('is chosen from the caller\'s organization list, so an organization left out of it is never chosen', async () => {
    // The partner's oldest organization is not in this caller's list (for
    // example because it blocks the caller's OAuth client).
    const res = await dispatch([ORG_NEW]);

    expect(res.error).toBeUndefined();
    expect(mocks.configureHandler).toHaveBeenCalledTimes(1);
    expect(mocks.configureHandler.mock.calls[0]![1].apiKey.defaultOrgId).toBe(ORG_NEW);
    // The caller's user id travels with the context for the tools' trust checks.
    expect(mocks.configureHandler.mock.calls[0]![1].apiKey.userId).toBe('user-1');
    expect(JSON.stringify(mocks.ledgerBegin.mock.calls)).not.toContain(ORG_OLD);
  });

  it('stays the oldest organization when the caller can reach every organization', async () => {
    const res = await dispatch([ORG_OLD, ORG_NEW]);

    expect(res.error).toBeUndefined();
    expect(mocks.configureHandler.mock.calls[0]![1].apiKey.defaultOrgId).toBe(ORG_OLD);
  });

  it('is refused plainly, before the ledger and the handler, when the caller has no organization', async () => {
    const res = await dispatch([]);

    expect(res.error).toMatchObject({ code: -32603 });
    expect(res.error.message).toMatch(/no organization/i);
    expect(mocks.ledgerBegin).not.toHaveBeenCalled();
    expect(mocks.configureHandler).not.toHaveBeenCalled();
  });
});
