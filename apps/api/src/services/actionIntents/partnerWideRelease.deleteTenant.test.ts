/**
 * Tenant deletion through the four-eyes flow, end to end at the durable release: file as a
 * full-access partner user (or a partner-scoped key), approve as a second full-access partner
 * user, revalidate the approved intent the way the release worker does, then run the handler
 * under the context the release rebuilt.
 *
 * Real: the filing check and handler (`deleteTenant.ts`), the partner-wide gate
 * (`partnerWideAccess.ts`), the approver-scope reads (`partnerAxisApprover.ts`), the actor
 * rebuild (`actorContext.ts`) and the release revalidation (`revalidateRelease.ts`). Mocked:
 * rows, permission resolution, and the collaborators of the release that have their own suites.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { canonicalizeArguments, computeArgumentDigest } from '@breeze/shared/canonicalize';

const { rows, perms, approvers, revoke, mcp } = vi.hoisted(() => ({
  rows: {
    users: [] as unknown[][],
    organizations: [] as unknown[][],
    partners: [] as unknown[][],
    updates: [] as Array<{ table: string; values: unknown }>,
  },
  perms: { getUserPermissions: vi.fn() },
  approvers: { resolvePartnerUsersWithPermission: vi.fn() },
  revoke: { revokePartnerTenantAccess: vi.fn(async () => undefined) },
  mcp: { rebuild: vi.fn(), authority: vi.fn(() => ({ ok: true })) },
}));

const tableName = (table: unknown): string =>
  (table as Record<symbol, string>)[Symbol.for('drizzle:Name')] ?? 'unknown';

vi.mock('../../db', async (orig) => {
  const actual = await (orig as () => Promise<Record<string, unknown>>)();
  const queue = (name: string): unknown[] => {
    const list = (rows as unknown as Record<string, unknown[][]>)[name === 'organizations' ? 'organizations' : name];
    if (!list) throw new Error(`unexpected select from ${name}`);
    return list.shift() ?? [];
  };
  return {
    ...actual,
    db: {
      select: vi.fn(() => ({
        from: vi.fn((table: unknown) => ({
          where: vi.fn(() => ({ limit: vi.fn(async () => queue(tableName(table))) })),
        })),
      })),
      update: vi.fn((table: unknown) => ({
        set: vi.fn((values: unknown) => ({
          where: vi.fn(async () => {
            rows.updates.push({ table: tableName(table), values });
          }),
        })),
      })),
    },
    runOutsideDbContext: (fn: () => unknown) => fn(),
    withSystemDbAccessContext: (fn: () => unknown) => fn(),
  };
});

vi.mock('../permissions', async (orig) => {
  const actual = await (orig as () => Promise<Record<string, unknown>>)();
  return { ...actual, getUserPermissions: perms.getUserPermissions };
});
vi.mock('../usersWithPermission', () => ({
  resolvePartnerUsersWithPermission: approvers.resolvePartnerUsersWithPermission,
}));
vi.mock('../tenantLifecycle', () => ({ revokePartnerTenantAccess: revoke.revokePartnerTenantAccess }));
vi.mock('../auditEvents', () => ({ writeAuditEvent: vi.fn(), requestLikeFromSnapshot: vi.fn(() => ({})) }));
vi.mock('../sentry', () => ({ captureException: vi.fn() }));
vi.mock('../../middleware/auth', () => ({
  buildOrgAccessClosures: vi.fn((accessibleOrgIds: string[]) => ({
    orgCondition: vi.fn(() => undefined),
    canAccessOrg: (orgId: string) => accessibleOrgIds.includes(orgId),
  })),
  siteAccessCheck: vi.fn(() => () => true),
}));
// The live credential rebuild has its own suite (mcpPrincipalAuth); here it returns the shape
// `buildAuthFromApiKey` gives a partner-scoped key (mcpPrincipalAuth.ts partner branch).
vi.mock('../mcpPrincipalAuth', () => ({
  rebuildMcpOriginAuthContext: mcp.rebuild,
  checkMcpOriginReleaseAuthority: mcp.authority,
}));

// Release collaborators with their own suites (same treatment as revalidateRelease.test.ts).
vi.mock('../aiTools', () => ({ getToolTier: vi.fn(() => 3), aiTools: new Map() }));
vi.mock('../aiGuardrails', () => ({
  checkToolPermission: vi.fn(async () => null),
  checkPermissionRequirements: vi.fn(async () => null),
}));
vi.mock('../toolSources/resolver', () => ({
  loadTenantToolBindingState: vi.fn(async () => null),
  loadTenantToolForExecution: vi.fn(async () => null),
}));
vi.mock('./agentReleaseAuthority', () => ({ checkAgentReleaseAuthority: vi.fn(async () => ({ ok: true })) }));
vi.mock('../tenantStatus', () => ({ getActiveOrgTenant: vi.fn(async () => ({ status: 'active' })) }));
vi.mock('./scriptReviewerAutonomy', () => ({ revalidateScriptReviewerEvidence: vi.fn(async () => ({ ok: true })) }));
vi.mock('./policyDecidable', () => ({ validateAuthorizationKeys: vi.fn((keys: string[]) => ({ ok: keys, rejected: [] })) }));
vi.mock('../../config/env', () => ({ policyDecideEnabled: vi.fn(() => true) }));
vi.mock('../aiAgents/sweepActMode', () => ({ checkSweepScheduleBrake: vi.fn(async () => ({ ok: true })) }));
vi.mock('../callerVerification/gate', () => ({ requireCallerVerification: vi.fn(async () => undefined) }));
vi.mock('../wisp/releaseCeiling', () => ({
  checkWispCeilingForRelease: vi.fn(async (_intent: unknown, auth: unknown) => ({ ok: true, auth })),
}));

import type { AuthContext } from '../../middleware/auth';
import type { AiTool } from '../aiTools';
import { registerDeleteTenantTool } from '../deleteTenant';
import { isPartnerAxisApprover } from './partnerAxisApprover';
import { revalidateApprovedIntentForRelease } from './revalidateRelease';

const PARTNER = 'partner-1';
const ORG = 'org-1';
const FILER = 'filer-1';
const APPROVER = 'approver-1';
const ARGS = { tenant_id: PARTNER, confirmation_phrase: 'delete acme msp permanently' };
const DIGEST = computeArgumentDigest(canonicalizeArguments(ARGS));

const fullPartnerPerms = { scope: 'partner', partnerId: PARTNER, orgId: null, roleId: 'role-admin', orgAccess: 'all' };

const tools = new Map<string, AiTool>();
registerDeleteTenantTool(tools);
const tool = tools.get('delete_tenant')!;

function partnerSession(overrides: Partial<AuthContext> = {}): AuthContext {
  return {
    principal: { kind: 'user_session' },
    user: { id: FILER, email: 'filer@example.test', name: 'Filer', isPlatformAdmin: false },
    scope: 'partner',
    partnerId: PARTNER,
    orgId: null,
    partnerOrgAccess: 'all',
    accessibleOrgIds: [ORG],
    canAccessOrg: (id: string) => id === ORG,
    ...overrides,
  } as unknown as AuthContext;
}

function approvedIntent(overrides: Record<string, unknown> = {}) {
  return {
    id: 'intent-1',
    orgId: ORG,
    partnerId: PARTNER,
    requestedByUserId: FILER,
    requestingApiKeyId: null,
    requestingAgentRunId: null,
    requestingFlowRunId: null,
    originPrincipalKind: 'user_session',
    originPrincipalId: null,
    source: 'chat',
    actionName: 'delete_tenant',
    arguments: ARGS,
    argumentDigest: DIGEST,
    riskTier: 3,
    status: 'approved',
    decidedByUserId: APPROVER,
    aiOriginKind: null,
    aiOriginSessionId: null,
    aiOriginAgentRunId: null,
    ...overrides,
  } as never;
}

function seedRelease() {
  rows.users.push([{ id: FILER, email: 'filer@example.test', name: 'Filer', status: 'active', isPlatformAdmin: false, authEpoch: 1, mfaEpoch: 1 }]);
  rows.partners.push([{ id: PARTNER, name: 'Acme MSP', deletedAt: null }]);
  // partnerOfOrg at the release's approver re-check
  rows.organizations.push([{ partnerId: PARTNER }]);
}

beforeEach(() => {
  vi.clearAllMocks();
  rows.users.length = 0;
  rows.organizations.length = 0;
  rows.partners.length = 0;
  rows.updates.length = 0;
  approvers.resolvePartnerUsersWithPermission.mockResolvedValue([FILER, APPROVER]);
  mcp.authority.mockReturnValue({ ok: true });
});

async function fileAndApprove(filerAuth: AuthContext): Promise<void> {
  expect(await tool.validateBeforeFiling!(ARGS, filerAuth)).toEqual({ ok: true });
  // The decide gate's partner-axis check, with the approver's own session.
  rows.organizations.push([{ partnerId: PARTNER }]);
  const approverSession = partnerSession({ user: { id: APPROVER } as AuthContext['user'] });
  expect(await isPartnerAxisApprover(APPROVER, ORG, approverSession)).toBe(true);
}

async function releaseAndRun(intent: never): Promise<{ released: boolean; errorCode?: string; output?: Record<string, unknown> }> {
  const revalidation = await revalidateApprovedIntentForRelease(intent, { boundArgumentDigest: DIGEST });
  if (!revalidation.ok) return { released: false, errorCode: revalidation.errorCode };
  const output = JSON.parse(await tool.handler(ARGS, revalidation.auth)) as Record<string, unknown>;
  return { released: true, output };
}

describe('tenant deletion released by the worker', () => {
  it('a full-access partner user files it, a second full-access user approves it, and the release runs it', async () => {
    await fileAndApprove(partnerSession());
    seedRelease();
    perms.getUserPermissions.mockResolvedValueOnce(fullPartnerPerms);

    const result = await releaseAndRun(approvedIntent());

    expect(result.released).toBe(true);
    expect(result.output).toMatchObject({ soft_deleted: true, tenant_id: PARTNER });
    expect(rows.updates).toEqual([{ table: 'partners', values: expect.objectContaining({ status: 'churned' }) }]);
    expect(revoke.revokePartnerTenantAccess).toHaveBeenCalledWith(PARTNER);
  });

  it('refuses when the filer has since been narrowed to selected organizations', async () => {
    await fileAndApprove(partnerSession());
    seedRelease();
    perms.getUserPermissions.mockResolvedValueOnce({ ...fullPartnerPerms, orgAccess: 'selected', allowedOrgIds: [ORG] });

    const result = await releaseAndRun(approvedIntent());

    expect(result.output).toMatchObject({ code: 'PARTNER_WIDE_ACCESS_REQUIRED' });
    expect(rows.updates).toEqual([]);
    expect(revoke.revokePartnerTenantAccess).not.toHaveBeenCalled();
  });

  it('refuses when the filer now resolves on an organization membership only', async () => {
    await fileAndApprove(partnerSession());
    seedRelease();
    perms.getUserPermissions.mockResolvedValueOnce({ scope: 'organization', partnerId: null, orgId: ORG, roleId: 'role-org' });

    const result = await releaseAndRun(approvedIntent());

    expect(result.output).toMatchObject({ code: 'PARTNER_WIDE_ACCESS_REQUIRED' });
    expect(rows.updates).toEqual([]);
  });

  it('refuses at release when the approver does not hold full partner access', async () => {
    await fileAndApprove(partnerSession());
    seedRelease();
    perms.getUserPermissions.mockResolvedValueOnce(fullPartnerPerms);
    approvers.resolvePartnerUsersWithPermission.mockResolvedValue([FILER]);

    const result = await releaseAndRun(approvedIntent());

    expect(result).toEqual({ released: false, errorCode: 'approver_scope_required' });
    expect(rows.updates).toEqual([]);
  });

  it('the decide gate refuses an approver signed in without full partner access', async () => {
    rows.organizations.push([{ partnerId: PARTNER }]);
    const selectedSession = partnerSession({ user: { id: APPROVER } as AuthContext['user'], partnerOrgAccess: 'selected' });
    expect(await isPartnerAxisApprover(APPROVER, ORG, selectedSession)).toBe(false);
  });

  it('a partner-scoped key files it, a full-access user approves it, and the release runs it', async () => {
    const keyAuth = partnerSession({
      principal: { kind: 'api_key', apiKeyId: 'key-1' },
      partnerOrgAccess: undefined,
      token: {} as AuthContext['token'],
    });
    await fileAndApprove(keyAuth);
    rows.partners.push([{ id: PARTNER, name: 'Acme MSP', deletedAt: null }]);
    rows.organizations.push([{ partnerId: PARTNER }]);
    mcp.rebuild.mockResolvedValueOnce({ auth: keyAuth, credential: { kind: 'api_key', scopes: ['ai:execute'] } });

    const result = await releaseAndRun(approvedIntent({
      source: 'mcp_api',
      originPrincipalKind: 'api_key',
      originPrincipalId: 'key-1',
    }));

    expect(result.released).toBe(true);
    expect(result.output).toMatchObject({ soft_deleted: true });
    expect(perms.getUserPermissions).not.toHaveBeenCalled();
  });

  it('a partner-scoped key filing is refused at release when the approver does not hold full partner access', async () => {
    const keyAuth = partnerSession({ principal: { kind: 'api_key', apiKeyId: 'key-1' }, partnerOrgAccess: undefined });
    rows.organizations.push([{ partnerId: PARTNER }]);
    approvers.resolvePartnerUsersWithPermission.mockResolvedValue([FILER]);
    mcp.rebuild.mockResolvedValueOnce({ auth: keyAuth, credential: { kind: 'api_key', scopes: ['ai:execute'] } });

    const result = await releaseAndRun(approvedIntent({ source: 'mcp_api', originPrincipalKind: 'api_key', originPrincipalId: 'key-1' }));

    expect(result).toEqual({ released: false, errorCode: 'approver_scope_required' });
  });
});
