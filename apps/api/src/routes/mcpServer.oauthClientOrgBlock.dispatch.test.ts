import { describe, expect, it, vi, beforeEach } from 'vitest';

// One chain, end to end in-process: the MCP route builds the partner-scope
// OAuth context with the real builder, the real tool dispatcher (executeTool)
// opens its own database phase from that context for a self-managed action,
// and the real invoice pay-link handler authorizes against it. An organization
// that blocks the client is refused; the others get past the organization
// check.

const ORG_A = '0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a';
const ORG_B = '0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b';
const INVOICE = '0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c';
const CLIENT = 'client-blocked-test';

const h = vi.hoisted(() => ({
  blocks: new Set<string>(),
  invoiceOrgId: '',
  // Database contexts the dispatcher opened for its own phases.
  dispatchContexts: [] as Array<{ accessibleOrgIds?: string[] | null }>,
  held: false,
  pastOrgCheck: vi.fn(async (_orgId: string) => { throw new Error('stop after the organization check'); }),
}));

vi.mock('../db', () => {
  const chain = (rows: unknown[]): unknown => {
    const target = () => undefined;
    return new Proxy(target, {
      get(_t, prop) {
        if (prop === 'then') {
          return (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
            Promise.resolve(rows).then(resolve, reject);
        }
        return () => chain(rows);
      },
    });
  };
  const withDbAccessContext = async (ctx: { accessibleOrgIds?: string[] | null }, fn: () => unknown) => {
    if (h.held) return fn();
    h.dispatchContexts.push(ctx);
    h.held = true;
    try {
      return await fn();
    } finally {
      h.held = false;
    }
  };
  return {
    // Every read returns the one invoice row (the pay-link read is the only
    // read that reaches the database before the organization check).
    db: {
      select: () => chain([{
        id: INVOICE, orgId: h.invoiceOrgId, partnerId: 'partner-1', siteId: null, status: 'sent',
        currencyCode: 'USD', partnerName: 'Test Partner',
      }]),
    },
    withDbAccessContext,
    withRequestDbAccessContext: withDbAccessContext,
    withSystemDbAccessContext: async (fn: () => unknown) => fn(),
    runOutsideDbContext: (fn: () => unknown) => fn(),
    hasDbAccessContext: () => h.held,
    getCurrentDbAccessContext: () => undefined,
  };
});

vi.mock('../config/env', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../config/env')>()),
  MCP_OAUTH_ENABLED: true,
}));

vi.mock('../services/invoiceBillingGate', () => ({
  assertInvoiceBillingEnabled: (orgId: string) => h.pastOrgCheck(orgId),
}));

vi.mock('../services/permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/permissions')>()),
  getUserPermissions: vi.fn(async () => ({
    permissions: [{ resource: 'invoices', action: 'read' }, { resource: 'invoices', action: 'write' }],
    partnerId: 'partner-1', orgId: null, roleId: 'role-1', scope: 'partner', allowedSiteIds: undefined,
  })),
}));

vi.mock('../services/aiGuardrails', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/aiGuardrails')>()),
  checkGuardrails: () => ({ allowed: true, tier: 1 }),
  checkToolPermission: async () => null,
  checkToolRateLimit: async () => null,
}));

vi.mock('../services/auditEvents', () => ({ writeAuditEvent: vi.fn(), requestLikeFromSnapshot: vi.fn() }));
vi.mock('../services/redis', () => ({ getRedis: () => null }));
vi.mock('../services/rate-limit', () => ({
  rateLimiter: vi.fn(async () => ({ allowed: true, resetAt: new Date(Date.now() + 60000) })),
}));
vi.mock('../modules/mcpInvites', () => ({ initMcpBootstrap: () => ({ unauthTools: [], authTools: [] }) }));

vi.mock('../middleware/bearerTokenAuth', () => ({
  bearerTokenAuthMiddleware: async (c: any, next: any) => {
    c.set('apiKey', {
      id: 'oauth:jti-1', orgId: null, partnerId: 'partner-1', name: 'OAuth bearer', keyPrefix: 'oauth',
      scopes: ['ai:read', 'ai:write'], rateLimit: 1000, createdBy: 'partner-user-1',
      oauthGrantId: 'grant-1', oauthClientId: CLIENT,
      mcpDomains: null, mcpToolListMode: null, oauthAuthEpoch: 1,
    });
    await next();
  },
  resolvePartnerAccessibleOrgIds: async () => [ORG_A, ORG_B],
  resolvePartnerAccess: async () => ({ isMember: true, orgIds: [ORG_A, ORG_B] }),
  filterBlockedOAuthClientOrgIds: async (orgIds: string[], clientId: string | undefined) =>
    clientId ? orgIds.filter((orgId) => !h.blocks.has(`${clientId}:${orgId}`)) : orgIds,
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

async function createPayLink(invoiceOrgId: string): Promise<string> {
  h.invoiceOrgId = invoiceOrgId;
  const res = await mcpServerRoutes.request('/message', {
    method: 'POST',
    headers: { 'content-type': 'application/json', Authorization: 'Bearer token' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'manage_invoices', arguments: { action: 'create_pay_link', invoiceId: INVOICE } },
    }),
  });
  expect(res.status).toBe(200);
  const body = await res.json();
  return JSON.stringify(body);
}

describe('route → tool dispatch → handler: organization client block', () => {
  beforeEach(() => {
    h.blocks.clear();
    h.dispatchContexts.length = 0;
    h.held = false;
    h.pastOrgCheck.mockClear();
  });

  it('the pay-link action is refused for the blocking organization and reaches the next step for another', async () => {
    h.blocks.add(`${CLIENT}:${ORG_B}`);

    const refused = await createPayLink(ORG_B);
    expect(refused).toContain('ORG_DENIED');
    expect(h.pastOrgCheck).not.toHaveBeenCalled();
    // The dispatcher's own database phase was built from the filtered context.
    expect(h.dispatchContexts.length).toBeGreaterThan(0);
    expect(h.dispatchContexts.every((ctx) => JSON.stringify(ctx.accessibleOrgIds) === JSON.stringify([ORG_A]))).toBe(true);

    const allowed = await createPayLink(ORG_A);
    expect(allowed).not.toContain('ORG_DENIED');
    expect(h.pastOrgCheck).toHaveBeenCalledWith(ORG_A);
  });

  it('without a block, the same call reaches the next step for both organizations', async () => {
    expect(await createPayLink(ORG_B)).not.toContain('ORG_DENIED');
    expect(h.pastOrgCheck).toHaveBeenCalledWith(ORG_B);
    expect(h.dispatchContexts.at(-1)?.accessibleOrgIds).toEqual([ORG_A, ORG_B]);
  });
});
