import { describe, expect, it, vi, beforeEach } from 'vitest';
import { z as zod } from 'zod';
import { SQL, Param } from 'drizzle-orm';

// An organization can block a connected OAuth client. For a partner-scope
// bearer token the MCP server builds the tool-call AuthContext itself
// (buildAuthFromApiKey), and every tool handler and every self-managed DB
// phase takes its organization list from that context. This suite drives the
// real MCP route and the real context builder and checks the context handed
// to tool dispatch: the blocking organization is absent while the block
// stands, the other organizations stay reachable, an unblocked client is
// unchanged, and lifting the block restores access.

const ORG_A = '0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a';
const ORG_B = '0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b';
const CLIENT = 'client-blocked-test';
const OTHER_CLIENT = 'client-unblocked-test';

const state = vi.hoisted(() => ({
  oauthEnabled: true,
  // `${clientId}:${orgId}` pairs with an active block.
  blocks: new Set<string>(),
  clientId: 'client-blocked-test' as string | undefined,
}));

const mocks = vi.hoisted(() => ({
  getUserPermissions: vi.fn(async () => ({
    permissions: [
      { resource: 'devices', action: 'read' },
      { resource: 'invoices', action: 'read' },
      { resource: 'invoices', action: 'write' },
    ],
    partnerId: 'partner-1',
    orgId: null,
    roleId: 'role-1',
    scope: 'partner' as const,
    allowedSiteIds: undefined as string[] | undefined,
  })),
  executeTool: vi.fn(async (..._args: unknown[]) => JSON.stringify({ ok: true })),
  filterBlockedOAuthClientOrgIds: vi.fn(async (orgIds: string[], clientId: string | undefined) => {
    if (!clientId) return orgIds;
    return orgIds.filter((orgId) => !state.blocks.has(`${clientId}:${orgId}`));
  }),
}));

vi.mock('../config/env', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config/env')>()),
  get MCP_OAUTH_ENABLED() { return state.oauthEnabled; },
}));

vi.mock('../services/permissions', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/permissions')>();
  return { ...actual, getUserPermissions: mocks.getUserPermissions };
});

vi.mock('../services/aiGuardrails', () => ({
  checkGuardrails: () => ({ allowed: true, tier: 1 }),
  checkToolPermission: async () => null,
  checkToolRateLimit: async () => null,
}));

vi.mock('../services/aiTools', () => ({
  getToolDefinitions: () => [
    { name: 'manage_invoices', description: 'invoices', inputSchema: zod.object({}).passthrough() },
    { name: 'get_invoice', description: 'invoice', inputSchema: zod.object({}).passthrough() },
  ],
  executeTool: mocks.executeTool,
  getToolTier: () => 1,
}));

// Collects the literal values a drizzle condition carries, so the fake
// organizations read below can honour an organization-id filter.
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

// The partner's organizations, oldest first (ORG_A is the oldest).
function orgRowsFor(cond: unknown) {
  const values = collectValues(cond);
  const named = [ORG_A, ORG_B].filter((id) => values.includes(id));
  return (named.length > 0 ? named : [ORG_A, ORG_B]).map((id) => ({ id }));
}

vi.mock('../db', () => {
  const dbMock = {
    db: {
      select: () => ({
        from: () => ({
          where: (cond: unknown) => ({
            orderBy: () => ({ limit: async (n: number) => orgRowsFor(cond).slice(0, n) }),
          }),
        }),
      }),
    },
    withDbAccessContext: vi.fn((_ctx: any, fn: any) => fn()),
    withSystemDbAccessContext: vi.fn((fn: any) => fn()),
    runOutsideDbContext: vi.fn((fn: () => any) => fn()),
  };
  return { ...dbMock, withRequestDbAccessContext: dbMock.withDbAccessContext };
});

vi.mock('../db/schema', () => ({
  devices: {}, alerts: {}, scripts: {}, automations: {},
  organizations: { id: 'organizations.id', partnerId: 'organizations.partnerId', createdAt: 'organizations.createdAt' },
  partners: { id: 'partners.id', billingEmail: 'partners.billingEmail' },
  partnerUsers: {}, apiKeys: {},
}));

vi.mock('../services/auditEvents', () => ({
  writeAuditEvent: vi.fn(),
  requestLikeFromSnapshot: vi.fn(),
}));
vi.mock('../services/redis', () => ({ getRedis: () => null }));
vi.mock('../services/rate-limit', () => ({
  rateLimiter: vi.fn(async () => ({ allowed: true, resetAt: new Date(Date.now() + 60000) })),
}));
vi.mock('../modules/mcpInvites', () => ({ initMcpBootstrap: () => ({ unauthTools: [], authTools: [] }) }));

// The bearer middleware's own token checks are covered elsewhere; here it
// only injects the partner-scope OAuth context it builds for a valid token.
vi.mock('../middleware/bearerTokenAuth', () => ({
  bearerTokenAuthMiddleware: async (c: any, next: any) => {
    c.set('apiKey', {
      id: 'oauth:jti-1',
      orgId: null,
      partnerId: 'partner-1',
      name: 'OAuth bearer',
      keyPrefix: 'oauth',
      scopes: ['ai:read', 'ai:write'],
      rateLimit: 1000,
      createdBy: 'partner-user-1',
      oauthGrantId: 'grant-1',
      ...(state.clientId ? { oauthClientId: state.clientId } : {}),
      mcpDomains: null,
      mcpToolListMode: null,
      oauthAuthEpoch: 1,
    });
    await next();
  },
  resolvePartnerAccessibleOrgIds: async () => [ORG_A, ORG_B],
  filterBlockedOAuthClientOrgIds: mocks.filterBlockedOAuthClientOrgIds,
  expandOAuthScopes: (scopes: string[]) => scopes,
}));
vi.mock('./mcpExecutionOrg', () => ({
  resolveMcpExecutionOrgId: () => ORG_A,
  resolveMcpExecutionContext: async () => ({ orgId: ORG_A }),
  McpExecutionOrgError: class McpExecutionOrgError extends Error {},
}));
vi.mock('../services/mcpToolExecutionLedger', () => ({
  beginMcpToolExecutionLedger: async () => ({ id: 'ledger-1' }),
  completeMcpToolExecutionLedger: async () => undefined,
}));

import { mcpServerRoutes } from './mcpServer';
import { writeAuditEvent } from '../services/auditEvents';
import type { AuthContext } from '../middleware/auth';

async function callTool(name: string, args: Record<string, unknown>) {
  return mcpServerRoutes.request('/message', {
    method: 'POST',
    headers: { 'content-type': 'application/json', Authorization: 'Bearer token' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
}

function lastDispatchedAuth(): AuthContext {
  const call = mocks.executeTool.mock.calls.at(-1);
  if (!call) throw new Error('executeTool was not called');
  return call[2] as AuthContext;
}

const TOOL_CALLS: Array<[string, Record<string, unknown>]> = [
  ['manage_invoices', { action: 'create_pay_link', invoiceId: '0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c' }],
  ['get_invoice', { invoiceId: '0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c' }],
];

describe('MCP partner-scope OAuth context honours the organization client block', () => {
  beforeEach(() => {
    state.blocks.clear();
    state.clientId = CLIENT;
    mocks.executeTool.mockClear();
    mocks.filterBlockedOAuthClientOrgIds.mockClear();
    vi.mocked(writeAuditEvent).mockClear();
  });

  it.each(TOOL_CALLS)('%s: the blocking organization is not in the dispatched context; the others are', async (name, args) => {
    state.blocks.add(`${CLIENT}:${ORG_B}`);

    const res = await callTool(name, args);

    expect(res.status).toBe(200);
    const auth = lastDispatchedAuth();
    expect(auth.scope).toBe('partner');
    expect(auth.accessibleOrgIds).toEqual([ORG_A]);
    expect(auth.canAccessOrg(ORG_B)).toBe(false);
    expect(auth.canAccessOrg(ORG_A)).toBe(true);
    expect(mocks.filterBlockedOAuthClientOrgIds).toHaveBeenCalledWith([ORG_A, ORG_B], CLIENT);
  });

  it.each(TOOL_CALLS)('%s: an unblocked client keeps every organization', async (name, args) => {
    state.blocks.add(`${OTHER_CLIENT}:${ORG_B}`);

    const res = await callTool(name, args);

    expect(res.status).toBe(200);
    const auth = lastDispatchedAuth();
    expect(auth.accessibleOrgIds).toEqual([ORG_A, ORG_B]);
    expect(auth.canAccessOrg(ORG_B)).toBe(true);
  });

  it('lifting the block restores the organization on the next call', async () => {
    state.blocks.add(`${CLIENT}:${ORG_B}`);
    await callTool(...TOOL_CALLS[0]!);
    expect(lastDispatchedAuth().canAccessOrg(ORG_B)).toBe(false);

    state.blocks.delete(`${CLIENT}:${ORG_B}`);
    await callTool(...TOOL_CALLS[0]!);
    expect(lastDispatchedAuth().canAccessOrg(ORG_B)).toBe(true);
    expect(lastDispatchedAuth().accessibleOrgIds).toEqual([ORG_A, ORG_B]);
  });

  it('the request audit row is attributed to an organization the client can reach, never one that blocks it', async () => {
    const requestAuditOrgId = () => {
      const row = vi.mocked(writeAuditEvent).mock.calls
        .map((call) => call[1] as { resourceType?: string; orgId?: string | null })
        .find((event) => event.resourceType === 'mcp_request');
      if (!row) throw new Error('no mcp_request audit row');
      return row.orgId;
    };

    // ORG_A is the partner's oldest organization and blocks the client.
    state.blocks.add(`${CLIENT}:${ORG_A}`);
    await callTool(...TOOL_CALLS[1]!);
    expect(requestAuditOrgId()).toBe(ORG_B);

    vi.mocked(writeAuditEvent).mockClear();
    state.blocks.clear();
    await callTool(...TOOL_CALLS[1]!);
    expect(requestAuditOrgId()).toBe(ORG_A);
  });

  it('the legacy stream-open audit row never names an organization that blocks the client', async () => {
    const openAudit = async () => {
      vi.mocked(writeAuditEvent).mockClear();
      const res = await mcpServerRoutes.request('/sse', { method: 'GET', headers: { Authorization: 'Bearer token' } });
      await res.body?.cancel();
      const row = vi.mocked(writeAuditEvent).mock.calls
        .map((call) => call[1] as { action?: string; orgId?: string | null; partnerId?: string | null })
        .find((event) => event.action === 'mcp.transport.http_sse.open');
      if (!row) throw new Error('no stream-open audit row');
      return row;
    };

    // ORG_A is the partner's oldest organization and blocks the client; the
    // row keeps its partner attribution.
    state.blocks.add(`${CLIENT}:${ORG_A}`);
    expect(await openAudit()).toMatchObject({ orgId: null, partnerId: 'partner-1' });

    state.blocks.clear();
    expect(await openAudit()).toMatchObject({ orgId: ORG_A, partnerId: 'partner-1' });
  });

  it('a failed block read refuses the call instead of dispatching with every organization', async () => {
    mocks.filterBlockedOAuthClientOrgIds.mockRejectedValueOnce(new Error('block read failed'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const res = await callTool(...TOOL_CALLS[0]!);

    expect(res.status).toBeGreaterThanOrEqual(500);
    expect(mocks.executeTool).not.toHaveBeenCalled();
    error.mockRestore();
  });
});
