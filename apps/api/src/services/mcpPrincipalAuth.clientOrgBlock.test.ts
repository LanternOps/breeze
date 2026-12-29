import { beforeEach, describe, expect, it, vi } from 'vitest';

// An organization can block a connected OAuth client. The MCP context builder
// (buildAuthFromApiKey) is where every MCP tool call gets its organization
// list, including tools that open their own database contexts. This suite
// builds the context with the real builder and runs the real invoice tool
// handlers and services on it: the pay-link action (which reads the invoice
// under system scope and authorizes against the context's organization list)
// and the invoice read.

const ORG_A = '0a0a0a0a-0a0a-4a0a-8a0a-0a0a0a0a0a0a';
const ORG_B = '0b0b0b0b-0b0b-4b0b-8b0b-0b0b0b0b0b0b';
const PARTNER = '0e0e0e0e-0e0e-4e0e-8e0e-0e0e0e0e0e0e';
const USER = '0f0f0f0f-0f0f-4f0f-8f0f-0f0f0f0f0f0f';
const INVOICE = '0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c';
const CLIENT = 'client-blocked-test';
const OTHER_CLIENT = 'client-unblocked-test';

const h = vi.hoisted(() => ({
  blocks: new Set<string>(),
  invoiceOrgId: '',
  selects: 0,
  blockReadError: null as Error | null,
}));

const filterBlocked = vi.hoisted(() => vi.fn(async (orgIds: string[], clientId: string | undefined) => {
  if (h.blockReadError) throw h.blockReadError;
  return clientId ? orgIds.filter((orgId) => !h.blocks.has(`${clientId}:${orgId}`)) : orgIds;
}));

// Reached only once the organization check has let the call through.
const PAST_ORG_CHECK = 'past-org-check';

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
  const db = {
    select: () => {
      h.selects += 1;
      if (h.selects > 1) throw new Error(PAST_ORG_CHECK);
      return chain([{
        id: INVOICE, orgId: h.invoiceOrgId, partnerId: PARTNER, siteId: null, status: 'sent',
        currencyCode: 'USD', partnerName: 'Test Partner',
      }]);
    },
  };
  return {
    db,
    withSystemDbAccessContext: async (fn: () => unknown) => fn(),
    withDbAccessContext: async (_ctx: unknown, fn: () => unknown) => fn(),
    runOutsideDbContext: (fn: () => unknown) => fn(),
  };
});

vi.mock('./invoiceBillingGate', () => ({
  assertInvoiceBillingEnabled: async () => { throw new Error(PAST_ORG_CHECK); },
}));

vi.mock('../middleware/bearerTokenAuth', () => ({
  resolvePartnerAccessibleOrgIds: async () => [ORG_A, ORG_B],
  resolvePartnerAccess: async () => ({ isMember: true, orgIds: [ORG_A, ORG_B] }),
  filterBlockedOAuthClientOrgIds: filterBlocked,
  expandOAuthScopes: (scopes: string[]) => scopes,
}));

vi.mock('./permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./permissions')>()),
  getUserPermissions: vi.fn(async () => ({
    permissions: [{ resource: 'invoices', action: 'read' }, { resource: 'invoices', action: 'write' }],
    partnerId: PARTNER, orgId: null, roleId: 'role-1', scope: 'partner', allowedSiteIds: undefined,
  })),
}));

vi.mock('./apiKeyAuthorization', () => ({
  authorizeHumanApiKeyCreator: async ({ scopes }: { scopes: string[] }) =>
    ({ ok: true, permissions: {}, allowedSiteIds: undefined, clampedScopes: scopes }),
  authorizeServicePrincipalKey: async () => ({ ok: false, reason: 'no_principal' }),
}));

vi.mock('./tenantStatus', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./tenantStatus')>()),
  getActiveOrgTenant: async (orgId: string) => ({ orgId, partnerId: PARTNER }),
}));

import { buildAuthFromApiKey } from './mcpPrincipalAuth';
import { registerBillingTools } from './aiToolsBilling';
import type { AiTool } from './aiTools';
import type { AuthContext } from '../middleware/auth';

const tools = new Map<string, AiTool>();
registerBillingTools(tools);

async function oauthPartnerAuth(clientId: string | null): Promise<AuthContext> {
  const auth = await buildAuthFromApiKey({
    id: 'oauth:jti-1',
    orgId: null,
    partnerId: PARTNER,
    name: 'OAuth bearer',
    createdBy: USER,
    scopes: ['ai:read', 'ai:write'],
    oauthGrantId: 'grant-1',
    oauthClientId: clientId,
  });
  if (!auth) throw new Error('context was not built');
  return auth;
}

async function run(tool: string, input: Record<string, unknown>, auth: AuthContext, invoiceOrgId: string) {
  h.selects = 0;
  h.invoiceOrgId = invoiceOrgId;
  try {
    return await tools.get(tool)!.handler(input, auth);
  } catch (err) {
    if (err instanceof Error && err.message === PAST_ORG_CHECK) return PAST_ORG_CHECK;
    throw err;
  }
}

const CALLS: Array<[string, Record<string, unknown>]> = [
  ['manage_invoices', { action: 'create_pay_link', invoiceId: INVOICE }],
  ['get_invoice', { invoiceId: INVOICE }],
];

describe('MCP OAuth context: organization client block reaches tool handlers', () => {
  beforeEach(() => {
    h.blocks.clear();
    h.blockReadError = null;
    filterBlocked.mockClear();
  });

  it.each(CALLS)('%s is refused for the blocking organization and still works for the others', async (tool, input) => {
    h.blocks.add(`${CLIENT}:${ORG_B}`);
    const auth = await oauthPartnerAuth(CLIENT);

    const refused = await run(tool, input, auth, ORG_B);
    expect(JSON.parse(refused as string)).toMatchObject({ code: 'ORG_DENIED' });

    expect(await run(tool, input, auth, ORG_A)).toBe(PAST_ORG_CHECK);
  });

  it.each(CALLS)('%s: an unblocked client is unchanged', async (tool, input) => {
    h.blocks.add(`${OTHER_CLIENT}:${ORG_B}`);
    const auth = await oauthPartnerAuth(CLIENT);

    expect(await run(tool, input, auth, ORG_B)).toBe(PAST_ORG_CHECK);
    expect(await run(tool, input, auth, ORG_A)).toBe(PAST_ORG_CHECK);
  });

  it('lifting the block restores access on the next context build', async () => {
    h.blocks.add(`${CLIENT}:${ORG_B}`);
    const blocked = await oauthPartnerAuth(CLIENT);
    expect(JSON.parse(await run(...CALLS[0]!, blocked, ORG_B) as string)).toMatchObject({ code: 'ORG_DENIED' });

    h.blocks.delete(`${CLIENT}:${ORG_B}`);
    const unblocked = await oauthPartnerAuth(CLIENT);
    expect(await run(...CALLS[0]!, unblocked, ORG_B)).toBe(PAST_ORG_CHECK);
  });

  it('an API-key credential (partner service principal) is built without reading client blocks', async () => {
    h.blocks.add(`${CLIENT}:${ORG_B}`);
    const auth = await buildAuthFromApiKey({
      id: 'key-1', orgId: null, partnerId: PARTNER, name: 'partner key', createdBy: USER,
      scopes: ['ai:read'], partnerServicePrincipalId: 'sp-1',
    });
    expect(auth?.principal).toMatchObject({ kind: 'api_key', apiKeyId: 'key-1' });
    expect(auth?.accessibleOrgIds).toEqual([ORG_A, ORG_B]);
    expect(filterBlocked).not.toHaveBeenCalled();
  });

  it('an organization-pinned API key is built without reading client blocks', async () => {
    h.blocks.add(`${CLIENT}:${ORG_B}`);
    const auth = await buildAuthFromApiKey({
      id: 'key-2', orgId: ORG_B, partnerId: null, name: 'org key', createdBy: USER, scopes: ['ai:read'],
    });
    expect(auth?.principal).toMatchObject({ kind: 'api_key', apiKeyId: 'key-2' });
    expect(auth?.accessibleOrgIds).toEqual([ORG_B]);
    expect(filterBlocked).not.toHaveBeenCalled();
  });

  it.each([
    ['partner-scope', null],
    ['organization-pinned', ORG_B],
  ])('a failed block read fails the %s OAuth context build instead of skipping the block', async (_label, orgId) => {
    h.blockReadError = new Error('block read failed');
    await expect(buildAuthFromApiKey({
      id: 'oauth:jti-3', orgId, partnerId: PARTNER, name: 'OAuth bearer', createdBy: USER,
      scopes: ['ai:read'], oauthGrantId: 'grant-3', oauthClientId: CLIENT,
    })).rejects.toThrow('block read failed');
  });

  it('an organization-pinned OAuth context for a blocking organization is not built', async () => {
    h.blocks.add(`${CLIENT}:${ORG_B}`);
    const auth = await buildAuthFromApiKey({
      id: 'oauth:jti-2', orgId: ORG_B, partnerId: PARTNER, name: 'OAuth bearer', createdBy: USER,
      scopes: ['ai:read'], oauthGrantId: 'grant-2', oauthClientId: CLIENT,
    });
    expect(auth).toBeNull();
  });
});
