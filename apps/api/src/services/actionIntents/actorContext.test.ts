import { describe, it, expect, vi, beforeEach } from 'vitest';

// ---------------------------------------------------------------------------
// Hoisted shared mock state
// ---------------------------------------------------------------------------

const { schema, dbState, permState } = vi.hoisted(() => {
  const col = (name: string) => ({ name });
  const usersTbl = {
    id: col('id'),
    email: col('email'),
    name: col('name'),
    status: col('status'),
    isPlatformAdmin: col('is_platform_admin'),
  };
  const apiKeysTbl = { id: col('id'), status: col('status') };
  const aiAgentRunsTbl = {
    id: col('id'),
    agentId: col('agent_id'),
    orgId: col('org_id'),
    deviceId: col('device_id'),
  };
  const aiAgentsTbl = {
    id: col('id'),
    orgId: col('org_id'),
    partnerId: col('partner_id'),
    name: col('name'),
    kind: col('kind'),
  };
  const organizationsTbl = { id: col('id'), partnerId: col('partner_id') };
  const devicesTbl = { id: col('id'), siteId: col('site_id') };
  const ticketsTbl = {
    id: col('id'),
    orgId: col('org_id'),
    status: col('status'),
    deletedAt: col('deleted_at'),
  };

  return {
    schema: { usersTbl, apiKeysTbl, aiAgentRunsTbl, aiAgentsTbl, organizationsTbl, devicesTbl, ticketsTbl },
    dbState: {
      selectUsersResults: [] as unknown[][],
      selectApiKeysResults: [] as unknown[][],
      selectAgentRunsResults: [] as unknown[][],
      selectAgentsResults: [] as unknown[][],
      selectOrgsResults: [] as unknown[][],
      selectDevicesResults: [] as unknown[][],
      selectTicketsResults: [] as unknown[][],
    },
    permState: {
      getUserPermissions: vi.fn(),
    },
  };
});

function resultBox(getResult: () => unknown) {
  return {
    limit: vi.fn(() => Promise.resolve(getResult())),
  };
}

vi.mock('../../db', () => ({
  db: {
    select: vi.fn(() => ({
      from: vi.fn((table: unknown) => ({
        where: vi.fn(() => {
          if (table === schema.usersTbl) {
            return resultBox(() => dbState.selectUsersResults.shift() ?? []);
          }
          if (table === schema.apiKeysTbl) {
            return resultBox(() => dbState.selectApiKeysResults.shift() ?? []);
          }
          if (table === schema.aiAgentRunsTbl) {
            return resultBox(() => dbState.selectAgentRunsResults.shift() ?? []);
          }
          if (table === schema.aiAgentsTbl) {
            return resultBox(() => dbState.selectAgentsResults.shift() ?? []);
          }
          if (table === schema.organizationsTbl) {
            return resultBox(() => dbState.selectOrgsResults.shift() ?? []);
          }
          if (table === schema.devicesTbl) {
            return resultBox(() => dbState.selectDevicesResults.shift() ?? []);
          }
          if (table === schema.ticketsTbl) {
            return resultBox(() => dbState.selectTicketsResults.shift() ?? []);
          }
          throw new Error('unexpected select table in mock');
        }),
      })),
    })),
  },
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
}));

vi.mock('../../db/schema/users', () => ({ users: schema.usersTbl }));
vi.mock('../../db/schema/apiKeys', () => ({ apiKeys: schema.apiKeysTbl }));
vi.mock('../../db/schema/aiAgents', () => ({
  aiAgentRuns: schema.aiAgentRunsTbl,
  aiAgents: schema.aiAgentsTbl,
}));
vi.mock('../../db/schema/orgs', () => ({ organizations: schema.organizationsTbl }));
vi.mock('../../db/schema/devices', () => ({ devices: schema.devicesTbl }));
vi.mock('../../db/schema/portal', () => ({ tickets: schema.ticketsTbl }));

vi.mock('../permissions', () => ({
  getUserPermissions: permState.getUserPermissions,
  // Faithful reimplementation of the real canAccessOrg (permissions.ts) — the
  // release-time org-access gate. org-scope perms match their own org; partner-
  // scope perms honor all/none/selected; system scope is unrestricted.
  canAccessOrg: (perms: {
    scope: string;
    orgId?: string | null;
    orgAccess?: 'all' | 'selected' | 'none';
    allowedOrgIds?: string[];
  }, orgId: string) => {
    if (perms.scope === 'organization') return perms.orgId === orgId;
    if (perms.scope === 'partner') {
      if (perms.orgAccess === 'all') return true;
      if (perms.orgAccess === 'none') return false;
      if (perms.orgAccess === 'selected') return perms.allowedOrgIds?.includes(orgId) ?? false;
      return false;
    }
    return true;
  },
}));

// Mock middleware/auth wholesale rather than importing it for real: auth.ts
// pulls in jwt/tokenRevocation/tenantStatus/auditEvents/sentry/mfaPolicy/etc,
// none of which are relevant to this unit test and several of which have
// their own real-module side effects. buildOrgAccessClosures/siteAccessCheck
// themselves are covered by auth.test.ts / auth.siteAccess.test.ts — this
// test only needs to assert buildAuthContextForIntent WIRES the factories up
// correctly, so a faithful-but-independent reimplementation is sufficient.
vi.mock('../../middleware/auth', () => ({
  buildOrgAccessClosures: vi.fn((accessibleOrgIds: string[] | null) => ({
    orgCondition: vi.fn(() => ({ mock: 'orgCondition', accessibleOrgIds })),
    canAccessOrg: (orgId: string) => !!accessibleOrgIds && accessibleOrgIds.includes(orgId),
  })),
  siteAccessCheck: vi.fn(
    (allowedSiteIds?: string[]) => (siteId: string | null | undefined) => {
      if (!allowedSiteIds) return true;
      if (!siteId) return false;
      return allowedSiteIds.includes(siteId);
    },
  ),
}));

const { quickSupport } = vi.hoisted(() => ({ quickSupport: { isLive: vi.fn(async (_partnerId: string, _orgId: string) => false) } }));
vi.mock('../quickSupportOrg', () => ({ isLiveQuickSupportOrgOf: quickSupport.isLive }));

const { mcpOrigin } = vi.hoisted(() => ({ mcpOrigin: { rebuild: vi.fn() } }));
vi.mock('../mcpPrincipalAuth', () => ({ rebuildMcpOriginAuthContext: mcpOrigin.rebuild }));

vi.mock('drizzle-orm', () => ({
  eq: vi.fn((...args: unknown[]) => ({ op: 'eq', args })),
}));

// ---------------------------------------------------------------------------
// Import under test (after mocks)
// ---------------------------------------------------------------------------

import { buildApproverAuthContextForIntent, buildAuthContextForIntent, originPrincipalFor, PARTNER_AXIS_RELEASE_ACTIONS, releaseCarriesSessionEpochs } from './actorContext';
import { IntentScopeLostError } from './intentTargetScope';
import type { ActionIntent } from '../../db/schema/actionIntents';

function baseIntent(overrides: Partial<ActionIntent> = {}): ActionIntent {
  return {
    id: 'intent-1',
    orgId: 'org-1',
    partnerId: null,
    requestedByUserId: 'user-1',
    requestingApiKeyId: null,
    source: 'chat',
    requestingClientLabel: null,
    actionName: 'run_script',
    actionVersion: 1,
    arguments: {},
    argumentDigest: 'digest-1',
    targetSummary: 'run_script(scriptId=abc)',
    impactSummary: 'Runs a script',
    reason: null,
    riskTier: 3,
    connectionId: null,
    tenantId: null,
    idempotencyKey: 'idem-1',
    correlationId: 'corr-1',
    status: 'executing',
    createdAt: new Date(),
    expiresAt: new Date(),
    decidedAt: new Date(),
    decidedByUserId: 'approver-1',
    decidedAssuranceLevel: 1,
    decidedVia: 'session_tap',
    executedAt: null,
    result: null,
    errorCode: null,
    ...overrides,
  } as ActionIntent;
}

const activeUser = {
  id: 'user-1',
  email: 'requester@example.com',
  name: 'Requester',
  status: 'active',
  isPlatformAdmin: false,
};

describe('buildAuthContextForIntent — user-owned intents', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbState.selectUsersResults.length = 0;
    dbState.selectApiKeysResults.length = 0;
  });

  it('returns null when the user is not found', async () => {
    dbState.selectUsersResults.push([]);

    const result = await buildAuthContextForIntent(baseIntent());

    expect(result).toBeNull();
    expect(permState.getUserPermissions).not.toHaveBeenCalled();
  });

  it('returns null when the user is disabled', async () => {
    dbState.selectUsersResults.push([{ ...activeUser, status: 'disabled' }]);

    const result = await buildAuthContextForIntent(baseIntent());

    expect(result).toBeNull();
    expect(permState.getUserPermissions).not.toHaveBeenCalled();
  });

  it('returns null when the user is only invited (never completed setup)', async () => {
    dbState.selectUsersResults.push([{ ...activeUser, status: 'invited' }]);

    const result = await buildAuthContextForIntent(baseIntent());

    expect(result).toBeNull();
  });

  it('returns null when getUserPermissions returns null (lost org access since creation)', async () => {
    dbState.selectUsersResults.push([activeUser]);
    permState.getUserPermissions.mockResolvedValueOnce(null);

    const result = await buildAuthContextForIntent(baseIntent());

    expect(result).toBeNull();
    // baseIntent() defaults partnerId to null → threaded through as
    // undefined (CRITICAL-2b).
    expect(permState.getUserPermissions).toHaveBeenCalledWith('user-1', { partnerId: undefined, orgId: 'org-1' });
  });

  it('returns null when a partner requester lost selected access to intent.orgId', async () => {
    // The bug this guards: getUserPermissions resolves the PARTNER axis for a
    // partner-scope requester (they have no organization_users row), returning
    // a non-null perms object carrying orgAccess='selected' + allowedOrgIds
    // that NO LONGER includes intent.orgId. A non-null perms alone must NOT
    // authorize release — canAccessOrg re-applies the selected-org gate.
    dbState.selectUsersResults.push([activeUser]);
    permState.getUserPermissions.mockResolvedValueOnce({
      permissions: [],
      partnerId: 'partner-1',
      orgId: 'org-1',
      roleId: 'role-1',
      scope: 'partner',
      orgAccess: 'selected',
      allowedOrgIds: ['org-99'], // org-1 was removed
    });

    const result = await buildAuthContextForIntent(baseIntent({ partnerId: 'partner-1' }));

    expect(result).toBeNull();
  });

  it('a selected-access requester still reaches the partner\'s own Quick Support org, which no list can name', async () => {
    const perms = { permissions: [], partnerId: 'partner-1', orgId: 'org-1', roleId: 'role-1', scope: 'partner', allowedOrgIds: ['org-99'] };
    dbState.selectUsersResults.push([activeUser]);
    permState.getUserPermissions.mockResolvedValueOnce({ ...perms, orgAccess: 'selected' });
    quickSupport.isLive.mockResolvedValueOnce(true);
    expect((await buildAuthContextForIntent(baseIntent({ partnerId: 'partner-1' })))?.accessibleOrgIds).toEqual(['org-1']);
    expect(quickSupport.isLive).toHaveBeenCalledWith('partner-1', 'org-1');

    // A member with no organization access is not asked about.
    quickSupport.isLive.mockClear();
    dbState.selectUsersResults.push([activeUser]);
    permState.getUserPermissions.mockResolvedValueOnce({ ...perms, orgAccess: 'none' });
    expect(await buildAuthContextForIntent(baseIntent({ partnerId: 'partner-1' }))).toBeNull();
    expect(quickSupport.isLive).not.toHaveBeenCalled();
  });

  it('builds a partner-scoped AuthContext when selected access still covers intent.orgId', async () => {
    dbState.selectUsersResults.push([activeUser]);
    permState.getUserPermissions.mockResolvedValueOnce({
      permissions: [],
      partnerId: 'partner-1',
      orgId: 'org-1',
      roleId: 'role-1',
      scope: 'partner',
      orgAccess: 'selected',
      allowedOrgIds: ['org-1', 'org-99'],
    });

    const result = await buildAuthContextForIntent(baseIntent({ partnerId: 'partner-1' }));

    expect(result).not.toBeNull();
    expect(result!.accessibleOrgIds).toEqual(['org-1']);
  });

  it('builds an org-scoped AuthContext on the happy path', async () => {
    dbState.selectUsersResults.push([activeUser]);
    permState.getUserPermissions.mockResolvedValueOnce({
      permissions: [],
      partnerId: null,
      orgId: 'org-1',
      roleId: 'role-1',
      scope: 'organization',
      allowedSiteIds: ['site-1'],
    });

    const result = await buildAuthContextForIntent(baseIntent({ partnerId: 'partner-1' }));

    expect(result).not.toBeNull();
    expect(result!.scope).toBe('organization');
    expect(result!.orgId).toBe('org-1');
    expect(result!.partnerId).toBe('partner-1');
    expect(result!.accessibleOrgIds).toEqual(['org-1']);
    expect(result!.canAccessOrg('org-1')).toBe(true);
    expect(result!.canAccessOrg('org-2')).toBe(false);
    expect(result!.allowedSiteIds).toEqual(['site-1']);
    expect(result!.canAccessSite!('site-1')).toBe(true);
    expect(result!.canAccessSite!('site-2')).toBe(false);
    expect(result!.user).toEqual({
      id: 'user-1',
      email: 'requester@example.com',
      name: 'Requester',
      isPlatformAdmin: false,
    });
    expect(result!.token!.roleId).toBe('role-1');
    expect(result!.token!.sub).toBe('user-1');
    expect(result!.token!.scope).toBe('organization');
    // CRITICAL-2b: intent.partnerId is threaded into getUserPermissions so a
    // partner-scope requester's role (which lives in partner_users, not
    // organization_users) can resolve at release time.
    expect(permState.getUserPermissions).toHaveBeenCalledWith('user-1', { partnerId: 'partner-1', orgId: 'org-1' });
  });

  it('a fully unrestricted permission set (no allowedSiteIds) allows every site', async () => {
    dbState.selectUsersResults.push([activeUser]);
    permState.getUserPermissions.mockResolvedValueOnce({
      permissions: [],
      partnerId: null,
      orgId: 'org-1',
      roleId: 'role-1',
      scope: 'organization',
    });

    const result = await buildAuthContextForIntent(baseIntent());

    expect(result!.allowedSiteIds).toBeUndefined();
    expect(result!.canAccessSite!('any-site')).toBe(true);
  });
});

describe('buildAuthContextForIntent — #4650 tenant-mutation target-org widening (user-owned)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbState.selectUsersResults.length = 0;
    dbState.selectOrgsResults.length = 0;
  });

  const moveOrgIntent = (overrides: Partial<ActionIntent> = {}) => baseIntent({
    partnerId: 'partner-1',
    actionName: 'manage_tickets',
    arguments: { action: 'move_org', ticketId: 'ticket-1', targetOrgId: 'org-2' },
    ...overrides,
  } as Partial<ActionIntent>);

  it('widens accessibleOrgIds to the recorded target org when the requester (partner, orgAccess: all) can reach it AND the target shares the intent\'s partner', async () => {
    dbState.selectUsersResults.push([activeUser]);
    dbState.selectOrgsResults.push([{ partnerId: 'partner-1' }]); // target org — SAME partner as intent.partnerId
    permState.getUserPermissions.mockResolvedValueOnce({
      permissions: [],
      partnerId: 'partner-1',
      orgId: 'org-1',
      roleId: 'role-1',
      scope: 'partner',
      orgAccess: 'all',
    });

    const result = await buildAuthContextForIntent(moveOrgIntent());

    expect(result).not.toBeNull();
    expect(result!.accessibleOrgIds).toEqual(['org-1', 'org-2']);
    expect(result!.canAccessOrg('org-1')).toBe(true);
    expect(result!.canAccessOrg('org-2')).toBe(true);
    expect(result!.canAccessOrg('org-3')).toBe(false);
    // The AuthContext's own "home" org is unchanged — only accessibleOrgIds
    // widens, same as a live partner-scope request.
    expect(result!.orgId).toBe('org-1');
  });

  it('does NOT widen when orgAccess:all would pass but the recorded target org belongs to a DIFFERENT partner (independent tenancy check, not permsCanAccessOrg alone)', async () => {
    // permsCanAccessOrg('all') returns true for ANY org id — it never checks
    // tenancy. This is the regression case a permsCanAccessOrg-only bound
    // would have missed: the requester's own partner grants blanket org
    // access, but the RECORDED target belongs to someone else's partner.
    dbState.selectUsersResults.push([activeUser]);
    dbState.selectOrgsResults.push([{ partnerId: 'partner-2' }]); // target org — DIFFERENT partner
    permState.getUserPermissions.mockResolvedValueOnce({
      permissions: [],
      partnerId: 'partner-1',
      orgId: 'org-1',
      roleId: 'role-1',
      scope: 'partner',
      orgAccess: 'all',
    });

    const result = await buildAuthContextForIntent(moveOrgIntent());

    expect(result).not.toBeNull();
    expect(result!.accessibleOrgIds).toEqual(['org-1']);
    expect(result!.canAccessOrg('org-2')).toBe(false);
  });

  it('does NOT widen when intent.partnerId is null (defensive — a partner-scope intent should always carry one)', async () => {
    dbState.selectUsersResults.push([activeUser]);
    dbState.selectOrgsResults.push([{ partnerId: null }]); // target org's own partner (irrelevant — comparand is null)
    permState.getUserPermissions.mockResolvedValueOnce({
      permissions: [],
      partnerId: 'partner-1',
      orgId: 'org-1',
      roleId: 'role-1',
      scope: 'partner',
      orgAccess: 'all',
    });

    const result = await buildAuthContextForIntent(moveOrgIntent({ partnerId: null }));

    expect(result).not.toBeNull();
    expect(result!.accessibleOrgIds).toEqual(['org-1']);
  });

  it('does NOT widen when the requester (partner, orgAccess: selected) cannot reach the recorded target org — the tool gate refuses for the RIGHT reason', async () => {
    dbState.selectUsersResults.push([activeUser]);
    permState.getUserPermissions.mockResolvedValueOnce({
      permissions: [],
      partnerId: 'partner-1',
      orgId: 'org-1',
      roleId: 'role-1',
      scope: 'partner',
      orgAccess: 'selected',
      allowedOrgIds: ['org-1'], // org-2 (the recorded target) is NOT selected
    });

    const result = await buildAuthContextForIntent(moveOrgIntent());

    expect(result).not.toBeNull();
    expect(result!.accessibleOrgIds).toEqual(['org-1']);
    expect(result!.canAccessOrg('org-2')).toBe(false);
  });

  it('never widens for an org-scoped requester, even when they can reach intent.orgId', async () => {
    dbState.selectUsersResults.push([activeUser]);
    permState.getUserPermissions.mockResolvedValueOnce({
      permissions: [],
      partnerId: null,
      orgId: 'org-1',
      roleId: 'role-1',
      scope: 'organization',
    });

    const result = await buildAuthContextForIntent(moveOrgIntent());

    expect(result).not.toBeNull();
    expect(result!.accessibleOrgIds).toEqual(['org-1']);
    expect(result!.canAccessOrg('org-2')).toBe(false);
  });

  it('does NOT widen a tool/action pair outside the allowlist, even one carrying a same-shaped "targetOrgId" argument', async () => {
    dbState.selectUsersResults.push([activeUser]);
    permState.getUserPermissions.mockResolvedValueOnce({
      permissions: [],
      partnerId: 'partner-1',
      orgId: 'org-1',
      roleId: 'role-1',
      scope: 'partner',
      orgAccess: 'all', // would reach org-2 easily IF the widening ran
    });

    const result = await buildAuthContextForIntent(
      moveOrgIntent({
        actionName: 'manage_tickets',
        arguments: { action: 'assign', ticketId: 'ticket-1', targetOrgId: 'org-2' },
      }),
    );

    expect(result).not.toBeNull();
    expect(result!.accessibleOrgIds).toEqual(['org-1']);
  });

  it('does NOT widen manage_tickets:move_org missing a recorded targetOrgId (defensive — createActionIntent always requires one)', async () => {
    dbState.selectUsersResults.push([activeUser]);
    permState.getUserPermissions.mockResolvedValueOnce({
      permissions: [],
      partnerId: 'partner-1',
      orgId: 'org-1',
      roleId: 'role-1',
      scope: 'partner',
      orgAccess: 'all',
    });

    const result = await buildAuthContextForIntent(
      moveOrgIntent({ arguments: { action: 'move_org', ticketId: 'ticket-1' } }),
    );

    expect(result).not.toBeNull();
    expect(result!.accessibleOrgIds).toEqual(['org-1']);
  });
});

describe('buildAuthContextForIntent — api-key-owned intents (Plan 2 not implemented)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbState.selectUsersResults.length = 0;
    dbState.selectApiKeysResults.length = 0;
  });

  it('returns null even when the api key is active — Plan 2 completes this branch', async () => {
    dbState.selectApiKeysResults.push([{ id: 'key-1', status: 'active' }]);

    const result = await buildAuthContextForIntent(
      baseIntent({ requestedByUserId: null, requestingApiKeyId: 'key-1' }),
    );

    expect(result).toBeNull();
    expect(permState.getUserPermissions).not.toHaveBeenCalled();
  });

  it('returns null when the api key is revoked', async () => {
    dbState.selectApiKeysResults.push([{ id: 'key-1', status: 'revoked' }]);

    const result = await buildAuthContextForIntent(
      baseIntent({ requestedByUserId: null, requestingApiKeyId: 'key-1' }),
    );

    expect(result).toBeNull();
  });

  it('returns null when the api key is not found', async () => {
    dbState.selectApiKeysResults.push([]);

    const result = await buildAuthContextForIntent(
      baseIntent({ requestedByUserId: null, requestingApiKeyId: 'key-1' }),
    );

    expect(result).toBeNull();
  });
});

describe('buildAuthContextForIntent — malformed intent (neither actor set)', () => {
  it('returns null and never queries the DB', async () => {
    const result = await buildAuthContextForIntent(
      baseIntent({ requestedByUserId: null, requestingApiKeyId: null }),
    );

    expect(result).toBeNull();
  });
});

describe('buildAuthContextForIntent — agent-owned intents (wave 3b)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbState.selectAgentRunsResults.length = 0;
    dbState.selectAgentsResults.length = 0;
    dbState.selectOrgsResults.length = 0;
    dbState.selectDevicesResults.length = 0;
  });

  const agentIntent = (overrides: Partial<ActionIntent> = {}) => baseIntent({
    requestedByUserId: null,
    requestingApiKeyId: null,
    requestingAgentRunId: 'run-1',
    originPrincipalKind: 'ai_agent',
    originPrincipalId: 'agent-1',
    source: 'ai_agent',
    ...overrides,
  } as Partial<ActionIntent>);

  const runRow = { id: 'run-1', agentId: 'agent-1', orgId: 'org-1', deviceId: 'dev-1' };
  const agentRow = { id: 'agent-1', orgId: null, partnerId: 'partner-1', name: 'Alert Triage', kind: 'triage' };

  it('builds an ai_agent context pinned to the run org and the device site', async () => {
    dbState.selectAgentRunsResults.push([runRow]);
    dbState.selectAgentsResults.push([agentRow]);
    dbState.selectOrgsResults.push([{ partnerId: 'partner-1' }]);
    dbState.selectDevicesResults.push([{ siteId: 'site-1' }]);

    const result = await buildAuthContextForIntent(agentIntent());

    expect(result).not.toBeNull();
    expect(result!.principal).toEqual({ kind: 'ai_agent', agentId: 'agent-1', runId: 'run-1' });
    expect(result!.orgId).toBe('org-1');
    expect(result!.accessibleOrgIds).toEqual(['org-1']);
    expect(result!.canAccessOrg('org-1')).toBe(true);
    expect(result!.canAccessOrg('org-2')).toBe(false);
    // Spec §3.2: a device-bound run is pinned to the device's CURRENT site.
    expect(result!.allowedSiteIds).toEqual(['site-1']);
    expect(result!.canAccessSite!('site-1')).toBe(true);
    expect(result!.canAccessSite!('site-2')).toBe(false);
    // No user token is ever minted for an agent; RBAC paths must keep denying it.
    expect(result!.token).toBeNull();
    expect(permState.getUserPermissions).not.toHaveBeenCalled();
  });

  it('returns null when the run is missing', async () => {
    dbState.selectAgentRunsResults.push([]);

    expect(await buildAuthContextForIntent(agentIntent())).toBeNull();
  });

  it('returns null when the run targets another org than the intent', async () => {
    dbState.selectAgentRunsResults.push([{ ...runRow, orgId: 'org-2' }]);

    expect(await buildAuthContextForIntent(agentIntent())).toBeNull();
  });

  it('returns null when the run agent does not match originPrincipalId', async () => {
    dbState.selectAgentRunsResults.push([{ ...runRow, agentId: 'agent-9' }]);

    expect(await buildAuthContextForIntent(agentIntent())).toBeNull();
  });

  it('returns null when the agent row is gone', async () => {
    dbState.selectAgentRunsResults.push([runRow]);
    dbState.selectAgentsResults.push([]);

    expect(await buildAuthContextForIntent(agentIntent())).toBeNull();
  });

  it('returns null when run ownership fails (org agent of another org)', async () => {
    dbState.selectAgentRunsResults.push([runRow]);
    dbState.selectAgentsResults.push([{ ...agentRow, orgId: 'org-2', partnerId: null }]);
    dbState.selectOrgsResults.push([{ partnerId: 'partner-1' }]);
    dbState.selectDevicesResults.push([{ siteId: 'site-1' }]);

    expect(await buildAuthContextForIntent(agentIntent())).toBeNull();
  });

  // -------------------------------------------------------------------------
  // P2-2 (Task A3, #4189): explicit device scope
  // -------------------------------------------------------------------------

  /** A SWEEP-minted intent: device-less run, target from `scope_device_id`. */
  const scopedIntent = (overrides: Partial<ActionIntent> = {}) => agentIntent({
    scopeKind: 'device',
    scopeDeviceId: 'dev-scope',
    ...overrides,
  } as Partial<ActionIntent>);

  /** The scope branch projects `org_id` alongside `site_id` (the run-device
   *  branch only ever needed the site), so the device row shape differs. */
  function seedScoped(device: unknown[] = [{ orgId: 'org-1', siteId: 'site-scope' }]) {
    dbState.selectAgentRunsResults.push([{ ...runRow, deviceId: null }]);
    dbState.selectAgentsResults.push([agentRow]);
    dbState.selectOrgsResults.push([{ partnerId: 'partner-1' }]);
    dbState.selectDevicesResults.push(device);
  }

  it('pins the rebuilt context to the SCOPE device and its CURRENT site, not the run', async () => {
    seedScoped();

    const result = await buildAuthContextForIntent(scopedIntent());

    expect(result).not.toBeNull();
    // The run carries NO device — every one of these comes from the scope.
    expect(result!.allowedDeviceIds).toEqual(['dev-scope']);
    expect(result!.allowedSiteIds).toEqual(['site-scope']);
    expect(result!.canAccessSite!('site-scope')).toBe(true);
    expect(result!.canAccessSite!('site-1')).toBe(false);
  });

  it('throws IntentScopeLostError (not null) when the scope was tombstoned', async () => {
    dbState.selectAgentRunsResults.push([{ ...runRow, deviceId: null }]);
    dbState.selectAgentsResults.push([agentRow]);
    dbState.selectOrgsResults.push([{ partnerId: 'partner-1' }]);

    // Distinct from `null`/actor_invalid on purpose: revalidateRelease maps
    // this to the terminal `agent_scope_lost` errorCode.
    await expect(
      buildAuthContextForIntent(scopedIntent({ scopeDeviceId: null } as Partial<ActionIntent>)),
    ).rejects.toBeInstanceOf(IntentScopeLostError);
  });

  it('throws IntentScopeLostError when the scoped device is gone', async () => {
    seedScoped([]);

    await expect(buildAuthContextForIntent(scopedIntent())).rejects.toBeInstanceOf(IntentScopeLostError);
  });

  it('throws IntentScopeLostError when the scoped device moved to another org', async () => {
    seedScoped([{ orgId: 'org-2', siteId: 'site-scope' }]);

    await expect(buildAuthContextForIntent(scopedIntent())).rejects.toBeInstanceOf(IntentScopeLostError);
  });

  // -------------------------------------------------------------------------
  // P2-4 (Task A3, #4191): explicit ticket scope
  // -------------------------------------------------------------------------

  /** A ticket-triage-minted intent: device-less run, target from `scope_ticket_id`. */
  const ticketScopedIntent = (overrides: Partial<ActionIntent> = {}) => agentIntent({
    scopeKind: 'ticket',
    scopeTicketId: 'ticket-scope',
    ...overrides,
  } as Partial<ActionIntent>);

  function seedTicketScoped(ticket: unknown[]) {
    dbState.selectAgentRunsResults.push([{ ...runRow, deviceId: null }]);
    dbState.selectAgentsResults.push([agentRow]);
    dbState.selectOrgsResults.push([{ partnerId: 'partner-1' }]);
    dbState.selectTicketsResults.push(ticket);
  }

  it('throws IntentScopeLostError immediately when the ticket scope was tombstoned (no DB read)', async () => {
    dbState.selectAgentRunsResults.push([{ ...runRow, deviceId: null }]);
    dbState.selectAgentsResults.push([agentRow]);
    dbState.selectOrgsResults.push([{ partnerId: 'partner-1' }]);

    await expect(
      buildAuthContextForIntent(ticketScopedIntent({ scopeTicketId: null } as Partial<ActionIntent>)),
    ).rejects.toBeInstanceOf(IntentScopeLostError);
    expect(dbState.selectTicketsResults.length).toBe(0);
  });

  it('throws IntentScopeLostError when the scoped ticket is missing', async () => {
    seedTicketScoped([]);

    await expect(buildAuthContextForIntent(ticketScopedIntent())).rejects.toBeInstanceOf(IntentScopeLostError);
  });

  it('throws IntentScopeLostError when the scoped ticket was soft-deleted', async () => {
    seedTicketScoped([{ id: 'ticket-scope', orgId: 'org-1', status: 'open', deletedAt: new Date() }]);

    await expect(buildAuthContextForIntent(ticketScopedIntent())).rejects.toBeInstanceOf(IntentScopeLostError);
  });

  it('throws IntentScopeLostError when the scoped ticket moved to another org', async () => {
    seedTicketScoped([{ id: 'ticket-scope', orgId: 'org-2', status: 'open', deletedAt: null }]);

    await expect(buildAuthContextForIntent(ticketScopedIntent())).rejects.toBeInstanceOf(IntentScopeLostError);
  });

  it('throws IntentScopeLostError when the scoped ticket is closed', async () => {
    seedTicketScoped([{ id: 'ticket-scope', orgId: 'org-1', status: 'closed', deletedAt: null }]);

    await expect(buildAuthContextForIntent(ticketScopedIntent())).rejects.toBeInstanceOf(IntentScopeLostError);
  });

  it('builds an AuthContext for a resolved ticket — resolution-note drafts execute on resolved tickets', async () => {
    seedTicketScoped([{ id: 'ticket-scope', orgId: 'org-1', status: 'resolved', deletedAt: null }]);

    const result = await buildAuthContextForIntent(ticketScopedIntent());

    expect(result).not.toBeNull();
    expect(result!.orgId).toBe('org-1');
  });

  it('builds an AuthContext for every other live status (open)', async () => {
    seedTicketScoped([{ id: 'ticket-scope', orgId: 'org-1', status: 'open', deletedAt: null }]);

    const result = await buildAuthContextForIntent(ticketScopedIntent());

    expect(result).not.toBeNull();
  });

  // ---------------------------------------------------------------------
  // #5789 — agent-owned aiOrigin: persisted vs. freshly-minted
  // ---------------------------------------------------------------------

  it('prefers the PERSISTED aiOrigin (from a chat session) over the freshly-minted one', async () => {
    dbState.selectAgentRunsResults.push([runRow]);
    dbState.selectAgentsResults.push([agentRow]);
    dbState.selectOrgsResults.push([{ partnerId: 'partner-1' }]);
    dbState.selectDevicesResults.push([{ siteId: 'site-1' }]);

    const result = await buildAuthContextForIntent(agentIntent({
      aiOriginKind: 'ai_assistant',
      aiOriginSessionId: 'sess-1',
      aiOriginAgentRunId: null,
    } as Partial<ActionIntent>));

    expect(result).not.toBeNull();
    // The persisted origin, NOT the freshly-minted { kind: 'ai_agent',
    // agentRunId: 'run-1' } buildAgentAuthContext would otherwise mint.
    expect(result!.aiOrigin).toEqual({ kind: 'ai_assistant', sessionId: 'sess-1' });
  });

  it('falls back to the freshly-minted { kind: ai_agent, agentRunId } origin when the intent has no persisted one', async () => {
    dbState.selectAgentRunsResults.push([runRow]);
    dbState.selectAgentsResults.push([agentRow]);
    dbState.selectOrgsResults.push([{ partnerId: 'partner-1' }]);
    dbState.selectDevicesResults.push([{ siteId: 'site-1' }]);

    const result = await buildAuthContextForIntent(agentIntent({
      aiOriginKind: null,
      aiOriginSessionId: null,
      aiOriginAgentRunId: null,
    } as Partial<ActionIntent>));

    expect(result).not.toBeNull();
    expect(result!.aiOrigin).toEqual({ kind: 'ai_agent', agentRunId: 'run-1' });
  });
});

describe('buildAuthContextForIntent — #4650 tenant-mutation target-org widening (agent-owned)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbState.selectAgentRunsResults.length = 0;
    dbState.selectAgentsResults.length = 0;
    dbState.selectOrgsResults.length = 0;
    dbState.selectDevicesResults.length = 0;
  });

  const moveOrgAgentIntent = (overrides: Partial<ActionIntent> = {}) => baseIntent({
    requestedByUserId: null,
    requestingApiKeyId: null,
    requestingAgentRunId: 'run-1',
    originPrincipalKind: 'ai_agent',
    originPrincipalId: 'agent-1',
    source: 'ai_agent',
    partnerId: 'partner-1',
    actionName: 'manage_tickets',
    arguments: { action: 'move_org', ticketId: 'ticket-1', targetOrgId: 'org-2' },
    ...overrides,
  } as Partial<ActionIntent>);

  const runRow = { id: 'run-1', agentId: 'agent-1', orgId: 'org-1', deviceId: 'dev-1' };
  const partnerAgentRow = { id: 'agent-1', orgId: null, partnerId: 'partner-1', name: 'Ticket Triage', kind: 'triage' };
  const orgAgentRow = { id: 'agent-1', orgId: 'org-1', partnerId: null, name: 'Ticket Triage', kind: 'triage' };

  it('widens for a partner-scoped agent when the recorded target org shares the agent\'s partner', async () => {
    dbState.selectAgentRunsResults.push([runRow]);
    dbState.selectAgentsResults.push([partnerAgentRow]);
    dbState.selectOrgsResults.push([{ partnerId: 'partner-1' }]); // source org (run.orgId)
    dbState.selectDevicesResults.push([{ siteId: 'site-1' }]);
    dbState.selectOrgsResults.push([{ partnerId: 'partner-1' }]); // target org — SAME partner

    const result = await buildAuthContextForIntent(moveOrgAgentIntent());

    expect(result).not.toBeNull();
    expect(result!.accessibleOrgIds).toEqual(['org-1', 'org-2']);
    expect(result!.canAccessOrg('org-1')).toBe(true);
    expect(result!.canAccessOrg('org-2')).toBe(true);
    expect(result!.canAccessOrg('org-3')).toBe(false);
    // #5789: the widened-accessibleOrgIds branch rebuilds the returned object
    // as `{ ...withOrigin, accessibleOrgIds, orgCondition, canAccessOrg }` —
    // aiOrigin must still survive that spread.
    expect(result!.aiOrigin).toEqual({ kind: 'ai_agent', agentRunId: 'run-1' });
  });

  it('does NOT widen for a partner-scoped agent when the recorded target org belongs to ANOTHER partner', async () => {
    dbState.selectAgentRunsResults.push([runRow]);
    dbState.selectAgentsResults.push([partnerAgentRow]);
    dbState.selectOrgsResults.push([{ partnerId: 'partner-1' }]); // source org
    dbState.selectDevicesResults.push([{ siteId: 'site-1' }]);
    dbState.selectOrgsResults.push([{ partnerId: 'partner-2' }]); // target org — DIFFERENT partner

    const result = await buildAuthContextForIntent(moveOrgAgentIntent());

    expect(result).not.toBeNull();
    expect(result!.accessibleOrgIds).toEqual(['org-1']);
    expect(result!.canAccessOrg('org-2')).toBe(false);
  });

  it('never widens for an ORG-scoped agent — its home IS a single org', async () => {
    dbState.selectAgentRunsResults.push([runRow]);
    dbState.selectAgentsResults.push([orgAgentRow]);
    dbState.selectOrgsResults.push([{ partnerId: null }]); // source org has no partner for an org agent's ownership check
    dbState.selectDevicesResults.push([{ siteId: 'site-1' }]);

    const result = await buildAuthContextForIntent(moveOrgAgentIntent());

    expect(result).not.toBeNull();
    expect(result!.accessibleOrgIds).toEqual(['org-1']);
    expect(result!.canAccessOrg('org-2')).toBe(false);
    // No second `organizations` lookup for an org-scoped agent — it is never
    // eligible for the widening, so resolveTenantMutationTargetOrgId's result
    // must never trigger the target-org DB read at all.
    expect(dbState.selectOrgsResults).toHaveLength(0);
  });

  it('does NOT widen a tool/action pair outside the allowlist for a partner-scoped agent', async () => {
    dbState.selectAgentRunsResults.push([runRow]);
    dbState.selectAgentsResults.push([partnerAgentRow]);
    dbState.selectOrgsResults.push([{ partnerId: 'partner-1' }]); // source org only
    dbState.selectDevicesResults.push([{ siteId: 'site-1' }]);

    const result = await buildAuthContextForIntent(
      moveOrgAgentIntent({
        arguments: { action: 'assign', ticketId: 'ticket-1', targetOrgId: 'org-2' },
      }),
    );

    expect(result).not.toBeNull();
    expect(result!.accessibleOrgIds).toEqual(['org-1']);
    expect(dbState.selectOrgsResults).toHaveLength(0);
  });
});

describe('originPrincipalFor — ai_agent', () => {
  it('maps an agent intent to { kind: ai_agent, agentId, runId }', () => {
    const principal = originPrincipalFor(baseIntent({
      requestedByUserId: null,
      requestingAgentRunId: 'run-1',
      originPrincipalKind: 'ai_agent',
      originPrincipalId: 'agent-1',
    } as Partial<ActionIntent>));

    expect(principal).toEqual({ kind: 'ai_agent', agentId: 'agent-1', runId: 'run-1' });
  });

  it('falls to unknown when the run id or agent id is missing (corruption stays untrusted)', () => {
    expect(originPrincipalFor(baseIntent({
      originPrincipalKind: 'ai_agent',
      originPrincipalId: 'agent-1',
      requestingAgentRunId: null,
    } as Partial<ActionIntent>))).toEqual({ kind: 'unknown' });
    expect(originPrincipalFor(baseIntent({
      originPrincipalKind: 'ai_agent',
      originPrincipalId: null,
      requestingAgentRunId: 'run-1',
    } as Partial<ActionIntent>))).toEqual({ kind: 'unknown' });
  });
});

// Tool catalog W04 (#5219), plan Task A5: a flow-origin intent rebuilds the
// RUN's flow principal (flowId = originPrincipalId, runId = the FK column).
const { flowAuthority } = vi.hoisted(() => ({ flowAuthority: vi.fn() }));
vi.mock('../flows/releaseAuthority', () => ({ checkFlowReleaseAuthority: flowAuthority }));

describe('flow-origin intents (#5219)', () => {
  const flowIntent = (over: Partial<ActionIntent> = {}) => baseIntent({
    requestedByUserId: null,
    requestingFlowRunId: 'run-f',
    originPrincipalKind: 'flow',
    originPrincipalId: 'flow-1',
    source: 'flow',
    ...over,
  } as Partial<ActionIntent>);

  it('originPrincipalFor maps a flow intent to { kind: flow, flowId, runId }', () => {
    expect(originPrincipalFor(flowIntent())).toEqual({ kind: 'flow', flowId: 'flow-1', runId: 'run-f' });
  });

  it('originPrincipalFor falls to unknown when the run or flow id is missing', () => {
    expect(originPrincipalFor(flowIntent({ requestingFlowRunId: null }))).toEqual({ kind: 'unknown' });
    expect(originPrincipalFor(flowIntent({ originPrincipalId: null }))).toEqual({ kind: 'unknown' });
  });

  it('buildAuthContextForIntent rebuilds through checkFlowReleaseAuthority', async () => {
    const auth = { principal: { kind: 'flow', flowId: 'flow-1', runId: 'run-f' } };
    flowAuthority.mockResolvedValueOnce({ ok: true, auth });
    await expect(buildAuthContextForIntent(flowIntent())).resolves.toBe(auth);
    expect(permState.getUserPermissions).not.toHaveBeenCalled();
  });

  it('buildAuthContextForIntent fails closed (null) on a refused flow rebuild', async () => {
    flowAuthority.mockResolvedValueOnce({ ok: false, code: 'ownership_mismatch' });
    await expect(buildAuthContextForIntent(flowIntent())).resolves.toBeNull();
  });
});

// ============================================================================
// #5022 W01 Task 12 — the AI origin survives the approval boundary.
//
// `intentReleaseWorker` executes under an AuthContext rebuilt FROM SCRATCH by
// `revalidateApprovedIntentForRelease`. For a human-owned intent that is
// `buildUserOwnedAuthContext`, which synthesises the context from the `users`
// row — so a chat-minted origin would be gone by the time the approved action
// dispatches. It is read back off the persisted columns instead.
// ============================================================================
describe('buildAuthContextForIntent — AI origin reconstruction (#5022 W01)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbState.selectUsersResults.length = 0;
    dbState.selectApiKeysResults.length = 0;
    dbState.selectAgentRunsResults.length = 0;
    dbState.selectAgentsResults.length = 0;
    dbState.selectOrgsResults.length = 0;
    dbState.selectDevicesResults.length = 0;
  });

  it('reconstructs the AI origin for a human-owned intent created from a chat session', async () => {
    dbState.selectUsersResults.push([activeUser]);
    permState.getUserPermissions.mockResolvedValueOnce({
      roleId: 'role-1', accessibleOrgIds: ['org-1'], allowedSiteIds: undefined,
    });

    const result = await buildAuthContextForIntent(
      baseIntent({
        aiOriginKind: 'ai_assistant',
        aiOriginSessionId: 'sess-1',
        aiOriginAgentRunId: null,
      } as Partial<ActionIntent>),
    );

    expect(result?.aiOrigin).toEqual({ kind: 'ai_assistant', sessionId: 'sess-1' });
  });

  it('leaves aiOrigin undefined for an intent that had no AI origin', async () => {
    dbState.selectUsersResults.push([activeUser]);
    permState.getUserPermissions.mockResolvedValueOnce({
      roleId: 'role-1', accessibleOrgIds: ['org-1'], allowedSiteIds: undefined,
    });

    const result = await buildAuthContextForIntent(
      baseIntent({
        aiOriginKind: null,
        aiOriginSessionId: null,
        aiOriginAgentRunId: null,
      } as Partial<ActionIntent>),
    );

    expect(result?.aiOrigin).toBeUndefined();
  });

  it('does not fabricate an origin from ids alone when the persisted kind is missing', async () => {
    dbState.selectUsersResults.push([activeUser]);
    permState.getUserPermissions.mockResolvedValueOnce({
      roleId: 'role-1', accessibleOrgIds: ['org-1'], allowedSiteIds: undefined,
    });

    const result = await buildAuthContextForIntent(
      baseIntent({
        aiOriginKind: null,
        aiOriginSessionId: 'sess-1',
        aiOriginAgentRunId: null,
      } as Partial<ActionIntent>),
    );

    expect(result?.aiOrigin).toBeUndefined();
  });
});

// -----------------------------------------------------------------------------
// #4177 (W04): the APPROVER's context for a user-owned release
// (manage_tickets:log_time_entry). Partner-scoped, user_session principal,
// and fail-closed unless the approver resolves on the partner axis of the
// intent's own partner — time_entries is a partner-axis table.
// -----------------------------------------------------------------------------
describe('buildApproverAuthContextForIntent (#4177, W04)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbState.selectUsersResults.length = 0;
    dbState.selectApiKeysResults.length = 0;
  });

  const approver = { ...activeUser, id: 'approver-1', email: 'tech@example.com', name: 'Tess Tech' };
  const agentIntent = () => baseIntent({
    partnerId: 'partner-1',
    requestedByUserId: null,
    requestingAgentRunId: 'run-1',
    originPrincipalKind: 'ai_agent',
    originPrincipalId: 'agent-1',
    actionName: 'manage_tickets',
    arguments: { action: 'log_time_entry' },
    decidedByUserId: 'approver-1',
  } as Partial<ActionIntent>);

  it('builds a PARTNER-scoped user_session context for a partner-axis approver', async () => {
    dbState.selectUsersResults.push([approver]);
    permState.getUserPermissions.mockResolvedValueOnce({
      permissions: [], partnerId: 'partner-1', orgId: null, roleId: 'role-1', scope: 'partner', orgAccess: 'all',
    });

    const result = await buildApproverAuthContextForIntent(agentIntent(), 'approver-1');

    expect(result).not.toBeNull();
    expect(result!.principal).toEqual({ kind: 'user_session' });
    expect(result!.user.id).toBe('approver-1');
    expect(result!.scope).toBe('partner');
    expect(result!.partnerId).toBe('partner-1');
    expect(result!.orgId).toBe('org-1');
    expect(result!.accessibleOrgIds).toEqual(['org-1']);
    expect(result!.token).toMatchObject({ sub: 'approver-1', scope: 'partner', partnerId: 'partner-1', roleId: 'role-1' });
    expect(permState.getUserPermissions).toHaveBeenCalledWith('approver-1', { partnerId: 'partner-1', orgId: 'org-1' });
  });

  // Full-control W14 PR B (#6784, PR B quorum QB6): the partner-wide gate (canManagePartnerWidePolicies) reads
  // partnerOrgAccess; a released partner-axis context must carry the CURRENT membership's value.
  it.each(['all', 'selected'] as const)('carries the live partner membership orgAccess (%s) as partnerOrgAccess', async (orgAccess) => {
    dbState.selectUsersResults.push([approver]);
    permState.getUserPermissions.mockResolvedValueOnce({
      permissions: [], partnerId: 'partner-1', orgId: null, roleId: 'role-1', scope: 'partner', orgAccess,
      ...(orgAccess === 'selected' ? { allowedOrgIds: ['org-1'] } : {}),
    });
    const result = await buildApproverAuthContextForIntent(agentIntent(), 'approver-1');
    expect(result!.partnerOrgAccess).toBe(orgAccess);
  });

  it('an org-scoped user-owned release carries no partnerOrgAccess, even for an orgAccess:all partner member', async () => {
    dbState.selectUsersResults.push([activeUser]);
    permState.getUserPermissions.mockResolvedValueOnce({
      permissions: [], partnerId: 'partner-1', orgId: 'org-1', roleId: 'role-1', scope: 'partner', orgAccess: 'all',
    });
    const result = await buildAuthContextForIntent(baseIntent({ partnerId: 'partner-1', originPrincipalKind: 'user_session' } as Partial<ActionIntent>));
    expect(result!.scope).toBe('organization');
    expect(result!.partnerOrgAccess ?? null).toBeNull();
  });

  it('returns null for an org-axis approver — never widens an org member to partner scope', async () => {
    dbState.selectUsersResults.push([approver]);
    permState.getUserPermissions.mockResolvedValueOnce({
      permissions: [], partnerId: null, orgId: 'org-1', roleId: 'role-1', scope: 'organization',
    });
    expect(await buildApproverAuthContextForIntent(agentIntent(), 'approver-1')).toBeNull();
  });

  it('returns null when the approver resolves on a DIFFERENT partner than the intent', async () => {
    dbState.selectUsersResults.push([approver]);
    permState.getUserPermissions.mockResolvedValueOnce({
      permissions: [], partnerId: 'partner-other', orgId: null, roleId: 'role-1', scope: 'partner', orgAccess: 'all',
    });
    expect(await buildApproverAuthContextForIntent(agentIntent(), 'approver-1')).toBeNull();
  });

  it('returns null when the approver is no longer active', async () => {
    dbState.selectUsersResults.push([{ ...approver, status: 'disabled' }]);
    expect(await buildApproverAuthContextForIntent(agentIntent(), 'approver-1')).toBeNull();
    expect(permState.getUserPermissions).not.toHaveBeenCalled();
  });

  it('returns null when a selected-org partner approver no longer covers intent.orgId', async () => {
    dbState.selectUsersResults.push([approver]);
    permState.getUserPermissions.mockResolvedValueOnce({
      permissions: [], partnerId: 'partner-1', orgId: null, roleId: 'role-1', scope: 'partner', orgAccess: 'selected', allowedOrgIds: ['org-99'],
    });
    expect(await buildApproverAuthContextForIntent(agentIntent(), 'approver-1')).toBeNull();
  });

  it('the ordinary user-owned builder is unchanged: still org-scoped, still the recorded origin principal', async () => {
    dbState.selectUsersResults.push([activeUser]);
    permState.getUserPermissions.mockResolvedValueOnce({
      permissions: [], partnerId: 'partner-1', orgId: 'org-1', roleId: 'role-1', scope: 'partner', orgAccess: 'all',
    });
    const result = await buildAuthContextForIntent(baseIntent({ partnerId: 'partner-1', originPrincipalKind: 'user_session' } as Partial<ActionIntent>));
    expect(result!.scope).toBe('organization');
    expect(result!.principal).toEqual({ kind: 'user_session' });
  });
});

// B-W04 (#6158, D-B26): every caller of buildAuthContextForIntent — release
// revalidation, the worker's M365 headless dispatch (m365ToolsHeadless) and the
// supervised approve-time RBAC re-check (decideApprovalRequest) — gets the
// origin-credential context for an MCP-origin intent, never the user rebuild.
describe('buildAuthContextForIntent — mcp_api origin intents', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbState.selectUsersResults.length = 0;
  });

  it.each(['api_key', 'oauth_grant'])('%s origin → the rebuilt origin context (token {}, key org pin)', async (kind) => {
    const originAuth = { principal: { kind }, token: {}, accessibleOrgIds: ['org-1'] };
    mcpOrigin.rebuild.mockResolvedValueOnce({ auth: originAuth, credential: {} });
    const result = await buildAuthContextForIntent(baseIntent({
      source: 'mcp_api', originPrincipalKind: kind as never, originPrincipalId: 'origin-1',
    }));
    expect(result).toBe(originAuth);
    expect(permState.getUserPermissions).not.toHaveBeenCalled();
  });

  it('origin rebuild failure → null (actor_invalid), never a fallback to the user rebuild', async () => {
    mcpOrigin.rebuild.mockResolvedValueOnce({ error: 'mcp_origin_revoked' });
    dbState.selectUsersResults.push([activeUser]);
    const result = await buildAuthContextForIntent(baseIntent({
      source: 'mcp_api', originPrincipalKind: 'api_key', originPrincipalId: 'key-1',
    }));
    expect(result).toBeNull();
    expect(permState.getUserPermissions).not.toHaveBeenCalled();
  });

  it('chat and user-session mcp_api intents never reach the origin rebuild', async () => {
    for (const overrides of [
      { source: 'chat', originPrincipalKind: 'user_session' },
      { source: 'mcp_api', originPrincipalKind: 'user_session' },
    ] as const) {
      dbState.selectUsersResults.push([]);
      await buildAuthContextForIntent(baseIntent(overrides as never));
    }
    expect(mcpOrigin.rebuild).not.toHaveBeenCalled();
  });
});

// Full-control W08 (#6778, quorum QW4/QW5): the ONE release that carries the requester's live session epochs.
describe('buildAuthContextForIntent — apply_topology_template session epochs (W08-D2)', () => {
  const applyIntent = (overrides: Partial<ActionIntent> = {}) => baseIntent({
    actionName: 'apply_topology_template', arguments: { action: 'apply', token: 't' },
    originPrincipalKind: 'user_session', partnerId: 'partner-1', ...overrides,
  } as never);
  const withEpochs = { ...activeUser, authEpoch: 7, mfaEpoch: 3 };
  const orgPerms = { scope: 'organization', partnerId: null, orgId: 'org-1', roleId: 'role-1' };
  const partnerPerms = { scope: 'partner', partnerId: 'partner-1', orgId: null, roleId: 'role-1', orgAccess: 'all' };

  beforeEach(() => {
    vi.clearAllMocks();
    dbState.selectUsersResults.length = 0;
  });

  it("carries the requester's current epochs for apply, on a user_session origin", async () => {
    dbState.selectUsersResults.push([withEpochs]);
    permState.getUserPermissions.mockResolvedValueOnce(orgPerms);
    const result = await buildAuthContextForIntent(applyIntent({ partnerId: null }));
    expect(result?.token).toMatchObject({ aep: 7, mep: 3 });
    expect(result?.principal).toEqual({ kind: 'user_session' });
    expect(result?.scope).toBe('organization');
  });

  it('a partner-axis requester keeps the partner axis (an organization-scoped actor is revalidated against users.orgId)', async () => {
    dbState.selectUsersResults.push([withEpochs]);
    permState.getUserPermissions.mockResolvedValueOnce(partnerPerms);
    const result = await buildAuthContextForIntent(applyIntent());
    expect(result?.scope).toBe('partner');
    expect(result?.partnerId).toBe('partner-1');
    expect(result?.accessibleOrgIds).toEqual(['org-1']);
    expect(result?.token).toMatchObject({ aep: 7, mep: 3 });
  });

  it('a partner-axis requester of ANOTHER partner is not widened to partner scope', async () => {
    dbState.selectUsersResults.push([withEpochs]);
    permState.getUserPermissions.mockResolvedValueOnce({ ...partnerPerms, partnerId: 'partner-2' });
    const result = await buildAuthContextForIntent(applyIntent());
    expect(result?.scope).toBe('organization');
  });

  it.each([
    ['another action of the same tool', { arguments: { action: 'preview' } }],
    ['another tool', { actionName: 'manage_topology_templates', arguments: { action: 'apply' } }],
    ['an agent origin', { originPrincipalKind: 'ai_agent' }],
  ])('%s never carries epochs', async (_label, overrides) => {
    dbState.selectUsersResults.push([withEpochs]);
    permState.getUserPermissions.mockResolvedValueOnce(orgPerms);
    const result = await buildAuthContextForIntent(applyIntent(overrides as never));
    expect(result, 'the context is built (a null here would make this test vacuous)').not.toBeNull();
    const token = result!.token as unknown as Record<string, unknown>;
    expect(token.mfa).toBe(true);
    expect(token.aep).toBeUndefined();
    expect(token.mep).toBeUndefined();
  });

  it('the policy is one entry and pinned', () => {
    expect(releaseCarriesSessionEpochs({ actionName: 'apply_topology_template', arguments: { action: 'apply' } }, { kind: 'user_session' })).toBe(true);
    expect(releaseCarriesSessionEpochs({ actionName: 'apply_topology_template', arguments: { action: 'apply' } }, { kind: 'api_key' } as never)).toBe(false);
    expect(releaseCarriesSessionEpochs({ actionName: 'run_script', arguments: { action: 'apply' } }, { kind: 'user_session' })).toBe(false);
  });
});

describe('buildAuthContextForIntent — named partner-axis release (W16 Decision 8, #11135)', () => {
  const scheduleIntent = (overrides: Partial<ActionIntent> = {}) => baseIntent({
    actionName: 'manage_ai_agent_schedules',
    arguments: { action: 'create', ownerScope: 'partner' },
    originPrincipalKind: 'user_session',
    partnerId: 'partner-1',
    ...overrides,
  } as never);
  const partnerPerms = { scope: 'partner', partnerId: 'partner-1', orgId: null, roleId: 'role-1', orgAccess: 'all' };
  const orgPerms = { scope: 'organization', partnerId: null, orgId: 'org-1', roleId: 'role-1' };

  beforeEach(() => {
    vi.clearAllMocks();
    dbState.selectUsersResults.length = 0;
    dbState.selectUsersResults.push([activeUser]);
  });

  it.each([
    ['manage_ai_agent_schedules', 'create'],
    ['manage_ai_agent_schedules', 'update'],
    ['manage_ai_agent_schedules', 'delete'],
    ['manage_org_portal_settings', 'set_sensitive_access'],
  ])('a full-partner requester releases %s:%s on the partner axis with live partnerOrgAccess', async (actionName, action) => {
    permState.getUserPermissions.mockResolvedValueOnce(partnerPerms);
    const result = await buildAuthContextForIntent(scheduleIntent({ actionName, arguments: { action } } as never));
    expect(result?.scope).toBe('partner');
    expect(result?.token).toMatchObject({ scope: 'partner', partnerId: 'partner-1' });
    expect(result?.partnerId).toBe('partner-1');
    expect(result?.partnerOrgAccess).toBe('all');
    expect(result?.accessibleOrgIds).toEqual(['org-1']);
  });

  it("carries the membership's CURRENT access, so a member narrowed to selected fails the partner-wide gate", async () => {
    permState.getUserPermissions.mockResolvedValueOnce({ ...partnerPerms, orgAccess: 'selected', allowedOrgIds: ['org-1'] });
    const result = await buildAuthContextForIntent(scheduleIntent());
    expect(result?.scope).toBe('partner');
    expect(result?.partnerOrgAccess).toBe('selected');
  });

  it('an org-axis requester keeps organization scope and no partner authority', async () => {
    permState.getUserPermissions.mockResolvedValueOnce(orgPerms);
    const result = await buildAuthContextForIntent(scheduleIntent());
    expect(result?.scope).toBe('organization');
    expect(result?.partnerOrgAccess).toBeNull();
  });

  it('a requester of another partner never takes the partner axis', async () => {
    permState.getUserPermissions.mockResolvedValueOnce({ ...partnerPerms, partnerId: 'partner-2' });
    const result = await buildAuthContextForIntent(scheduleIntent());
    expect(result, 'the context is built (a null here would make this test vacuous)').not.toBeNull();
    expect(result?.scope).toBe('organization');
    expect(result?.partnerOrgAccess).toBeNull();
  });

  it('an intent with no partner id never takes the partner axis', async () => {
    permState.getUserPermissions.mockResolvedValueOnce(partnerPerms);
    const result = await buildAuthContextForIntent(scheduleIntent({ partnerId: null }));
    expect(result, 'the context is built (a null here would make this test vacuous)').not.toBeNull();
    expect(result?.scope).toBe('organization');
  });

  it.each([
    ['a read action of a listed tool', { arguments: { action: 'list' } }],
    ['an unlisted action of a listed tool', { actionName: 'manage_org_portal_settings', arguments: { action: 'update' } }],
    ['an unlisted tool', { actionName: 'run_script', arguments: { action: 'create' } }],
    ['no action at all', { arguments: {} }],
  ])('%s keeps the exact organization-axis context', async (_label, overrides) => {
    permState.getUserPermissions.mockResolvedValueOnce(partnerPerms);
    const result = await buildAuthContextForIntent(scheduleIntent(overrides as never));
    expect(result, 'the context is built (a null here would make this test vacuous)').not.toBeNull();
    expect(result?.scope).toBe('organization');
    expect(result?.partnerOrgAccess).toBeNull();
    const token = result!.token as unknown as Record<string, unknown>;
    expect(token.scope).toBe('organization');
    expect(token.aep).toBeUndefined();
    expect(token.mep).toBeUndefined();
  });

  it.each(['client_user', 'unknown', 'helper', 'agent'])('a recorded %s origin never takes the axis', async (originPrincipalKind) => {
    permState.getUserPermissions.mockResolvedValueOnce(partnerPerms);
    const result = await buildAuthContextForIntent(scheduleIntent({ originPrincipalKind } as never));
    expect(result, 'the context is built (a null here would make this test vacuous)').not.toBeNull();
    expect(result?.scope).toBe('organization');
    expect(result?.partnerOrgAccess).toBeNull();
  });

  it('carries no session epochs', async () => {
    permState.getUserPermissions.mockResolvedValueOnce(partnerPerms);
    dbState.selectUsersResults.length = 0;
    dbState.selectUsersResults.push([{ ...activeUser, authEpoch: 7, mfaEpoch: 3 }]);
    const result = await buildAuthContextForIntent(scheduleIntent());
    const token = result!.token as unknown as Record<string, unknown>;
    expect(token.aep).toBeUndefined();
    expect(token.mep).toBeUndefined();
  });

  it('the registry names exactly these actions', () => {
    expect([...PARTNER_AXIS_RELEASE_ACTIONS.entries()]).toEqual([
      ['manage_ai_agent_schedules', ['create', 'update', 'delete']],
      ['manage_org_portal_settings', ['set_sensitive_access']],
      ['delete_tenant', 'every_call'],
      ['manage_invoices', ['issue', 'void', 'record_payment', 'void_payment']],
      ['manage_contracts', ['activate', 'cancel', 'generate_invoice']],
      ['manage_quotes', ['send']],
      ['manage_pax8_orders', ['submit']],
      ['manage_accounting_sync', ['push', 'push_bulk']],
      ['manage_organizations', ['create_org', 'update_org']],
      ['manage_ticket_config', ['delete_domain']],
      ['manage_ticket_forms', ['delete']],
      ['manage_ticket_checklist_templates', ['delete']],
      ['manage_ticket_response_templates', ['delete']],
      ['manage_notification_channels', ['delete']],
      ['manage_compliance_policies', ['deactivate']],
      ['manage_security_policies', ['create']],
    ]);
  });

  it('tenant deletion (no action argument) is released on the partner axis for every call', async () => {
    permState.getUserPermissions.mockResolvedValueOnce(partnerPerms);
    const result = await buildAuthContextForIntent(scheduleIntent({
      actionName: 'delete_tenant',
      arguments: { tenant_id: 'partner-1', confirmation_phrase: 'x' },
    } as never));
    expect(result?.scope).toBe('partner');
    expect(result?.partnerOrgAccess).toBe('all');
    expect(result?.accessibleOrgIds).toEqual(['org-1']);
  });

  it('tenant deletion by a member narrowed to selected carries selected, so the handler refuses it', async () => {
    permState.getUserPermissions.mockResolvedValueOnce({ ...partnerPerms, orgAccess: 'selected', allowedOrgIds: ['org-1'] });
    const result = await buildAuthContextForIntent(scheduleIntent({ actionName: 'delete_tenant', arguments: {} } as never));
    expect(result?.scope).toBe('partner');
    expect(result?.partnerOrgAccess).toBe('selected');
  });

  it('a partner-axis release reads the requester permissions fresh, never from the permission cache', async () => {
    permState.getUserPermissions.mockResolvedValueOnce(partnerPerms);
    const result = await buildAuthContextForIntent(scheduleIntent({ actionName: 'delete_tenant', arguments: {} } as never));
    expect(result?.partnerOrgAccess, 'the context is built (a null here would make this test vacuous)').toBe('all');
    expect(permState.getUserPermissions).toHaveBeenCalledWith(
      'user-1',
      { partnerId: 'partner-1', orgId: 'org-1' },
      { bypassCache: true },
    );
  });

  it('a release off the partner axis keeps the cached permission read', async () => {
    permState.getUserPermissions.mockResolvedValueOnce(orgPerms);
    await buildAuthContextForIntent(scheduleIntent({ actionName: 'run_script', arguments: {} } as never));
    expect(permState.getUserPermissions).toHaveBeenCalledWith('user-1', { partnerId: 'partner-1', orgId: 'org-1' });
  });
});
