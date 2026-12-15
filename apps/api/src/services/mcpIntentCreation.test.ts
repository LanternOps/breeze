import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { canonicalizeArguments, computeArgumentDigest } from '@breeze/shared/canonicalize';

const mocks = vi.hoisted(() => ({
  revokeApiKey: vi.fn(async () => ({ revoked: true })),
  revokeGrantsDurably: vi.fn(async () => undefined),
  writeMarker: vi.fn(async () => ({ status: 'written' })),
  createNotification: vi.fn(async (..._args: unknown[]) => 'n-1'),
  captureException: vi.fn(),
  createActionIntent: vi.fn(),
  cancelActionIntent: vi.fn(),
  validateToolInput: vi.fn(),
  rateLimiter: vi.fn(),
  loadRow: vi.fn(),
  approverRows: [] as Array<{ userId: string }>,
  resolveTarget: vi.fn(),
  resolveRowTarget: vi.fn(),
}));

vi.mock('./actionIntents/aiDesignIntentTarget', () => ({
  AI_DESIGN_INTENT_TOOLS: new Set(['manage_ai_agent_schedules', 'manage_fleet_designs']),
  resolveAiDesignIntentTarget: mocks.resolveTarget,
}));

vi.mock('./actionIntents/intentRowTarget', () => ({ resolveIntentRowTarget: mocks.resolveRowTarget }));

vi.mock('./actionIntents/intentService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./actionIntents/intentService')>();
  return { ...actual, createActionIntent: mocks.createActionIntent, cancelActionIntent: mocks.cancelActionIntent };
});
vi.mock('./aiToolSchemas', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./aiToolSchemas')>()), validateToolInput: mocks.validateToolInput,
}));
vi.mock('./rate-limit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./rate-limit')>()), rateLimiter: mocks.rateLimiter,
}));
vi.mock('./redis', () => ({ getRedis: () => ({}) }));
vi.mock('./apiKeyRevocation', () => ({ revokeApiKey: mocks.revokeApiKey }));
vi.mock('../oauth/grantStatus', () => ({ revokeGrantsDurablyInCurrentDbContext: mocks.revokeGrantsDurably }));
vi.mock('../oauth/revocationRetry', () => ({ writeOAuthRevocationMarkerDurably: mocks.writeMarker }));
vi.mock('../oauth/provider', () => ({ ACCESS_TOKEN_TTL_SECONDS: 600 }));
vi.mock('./userNotifications', () => ({ createNotification: mocks.createNotification }));
vi.mock('./sentry', () => ({ captureException: mocks.captureException }));
vi.mock('../middleware/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../middleware/auth')>()),
  withAuthDbAccessContext: (_auth: unknown, fn: () => unknown) => fn(),
}));
vi.mock('../db', () => ({
  db: {
    select: () => ({ from: () => ({ where: () => Object.assign(Promise.resolve(mocks.approverRows), { limit: () => mocks.loadRow() }) }) }),
  },
  withSystemDbAccessContext: vi.fn(async (fn: () => unknown) => fn()),
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
}));

import { cancelOwnedMcpIntent, countLiveMcpIntentsForOrigin, createMcpActionIntent, reportSuspiciousMcpOrigin, type CreateMcpActionIntentInput } from './mcpIntentCreation';
import { ActionIntentError } from './actionIntents/intentService';

const USER = '22222222-2222-4222-8222-222222222222';
const ORG = '33333333-3333-4333-8333-333333333333';
const REQ = '6f2b7c1e-1d2a-4c3b-9e8f-0a1b2c3d4e5f';
const INTENT = '77777777-7777-4777-8777-777777777777';

function input(over: Partial<CreateMcpActionIntentInput> = {}): CreateMcpActionIntentInput {
  return {
    auth: { principal: { kind: 'api_key', apiKeyId: 'key-A' }, user: { id: USER } } as never,
    apiKey: { id: 'key-A', orgId: ORG, name: 'ci key', mcpDomains: null } as never,
    toolName: 'execute_command',
    toolInput: { deviceId: 'd1', command: 'whoami' },
    executionOrgId: ORG,
    correlationRequestId: REQ,
    clientLabel: 'MCP · ci key',
    appBaseUrl: 'https://app.example.com',
    ...over,
  };
}

const row = (over: Record<string, unknown> = {}) => ({
  id: INTENT, status: 'pending_approval', actionName: 'execute_command', approvalScope: 'four_eyes',
  expiresAt: new Date('2027-01-01T00:00:00Z'), result: null, errorCode: null, executedAt: null, ...over,
});

let counters: Map<string, number>;
beforeEach(() => {
  vi.clearAllMocks();
  counters = new Map();
  mocks.validateToolInput.mockReturnValue({ success: true });
  mocks.rateLimiter.mockImplementation(async (_r: unknown, key: string, limit: number) => {
    const n = (counters.get(key) ?? 0) + 1;
    counters.set(key, n);
    return { allowed: n <= limit, remaining: Math.max(0, limit - n), resetAt: new Date() };
  });
  // Default: a new row; invoke the churn charge the way createActionIntent does.
  mocks.createActionIntent.mockImplementation(async (_auth: unknown, i: { beforeInsert?: () => Promise<void> }) => {
    await i.beforeInsert?.();
    return { id: INTENT, status: 'pending_approval' };
  });
  mocks.loadRow.mockResolvedValue([row()]);
});

describe('createMcpActionIntent', () => {
  it('invalid tool input is refused before insert', async () => {
    mocks.validateToolInput.mockReturnValue({ success: false, error: 'command is required' });
    const out = await createMcpActionIntent(input());
    expect(out).toMatchObject({ kind: 'refused', code: 'invalid_params' });
    expect(mocks.createActionIntent).not.toHaveBeenCalled();
  });

  it('org service-principal key → principal_not_supported', async () => {
    const out = await createMcpActionIntent(input({ apiKey: { id: 'key-A', orgId: ORG, principalType: 'service', mcpDomains: null } as never }));
    expect(out).toMatchObject({ kind: 'refused', code: 'principal_not_supported' });
    expect(mocks.createActionIntent).not.toHaveBeenCalled();
  });

  it('partner service principal → principal_not_supported', async () => {
    const out = await createMcpActionIntent(input({
      auth: { principal: { kind: 'api_key', apiKeyId: 'k', partnerServicePrincipalId: 'sp' }, user: { id: USER } } as never,
    }));
    expect(out).toMatchObject({ kind: 'refused', code: 'principal_not_supported' });
  });

  it('passes executionOrgId, source mcp_api, the mcp:v1 idempotency key, correlationId and the label', async () => {
    const out = await createMcpActionIntent(input());
    expect(out).toMatchObject({ kind: 'pending', isNew: true, status: { actionId: INTENT, status: 'pending_approval' } });
    const [, args] = mocks.createActionIntent.mock.calls[0]!;
    expect(args).toMatchObject({
      toolName: 'execute_command', source: 'mcp_api', orgId: ORG, correlationId: REQ,
      requestingClientLabel: 'MCP · ci key', maxLiveForOrigin: 20,
      // #10027: every MCP filing asks for registry-Tier-3 approval of a
      // non-read action rated below Tier 3 (the service applies it only then).
      mcpRegistryTierApproval: true,
    });
    expect(args.idempotencyKey).toMatch(/^mcp:v1:[0-9a-f]{64}$/);
    expect(args.input).toEqual({ deviceId: 'd1', command: 'whoami' });
  });

  // #9758: the epoch the bearer middleware verified rides into the intent row.
  it('an OAuth origin passes the verified auth epoch as originAuthEpoch', async () => {
    await createMcpActionIntent(input({
      auth: { principal: { kind: 'oauth_grant', grantId: 'grant-1' }, user: { id: USER } } as never,
      apiKey: { id: 'oauth:jti', orgId: ORG, oauthGrantId: 'grant-1', oauthAuthEpoch: 4, mcpDomains: null } as never,
    }));
    const [, args] = mocks.createActionIntent.mock.calls[0]!;
    expect(args.originAuthEpoch).toBe(4);
  });

  // #9758 review: a retry after an auth_epoch bump must not replay the live
  // intent filed at the old epoch (it can never be released) — the epoch is
  // part of an OAuth origin's idempotency key; same epoch still converges.
  it('an OAuth origin binds the idempotency key to the auth epoch', async () => {
    const oauth = (epoch: number) => input({
      auth: { principal: { kind: 'oauth_grant', grantId: 'grant-1' }, user: { id: USER } } as never,
      apiKey: { id: 'oauth:jti', orgId: ORG, oauthGrantId: 'grant-1', oauthAuthEpoch: epoch, mcpDomains: null } as never,
    });
    await createMcpActionIntent(oauth(4));
    await createMcpActionIntent(oauth(4));
    await createMcpActionIntent(oauth(5));
    const keys = mocks.createActionIntent.mock.calls.map(([, args]) => (args as { idempotencyKey: string }).idempotencyKey);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[0]);
    for (const k of keys) expect(k).toMatch(/^mcp:v1:[0-9a-f]{64}$/);
  });

  it('an OAuth origin with no verified epoch reaches createActionIntent without one (it refuses before insert)', async () => {
    await createMcpActionIntent(input({
      auth: { principal: { kind: 'oauth_grant', grantId: 'grant-1' }, user: { id: USER } } as never,
      apiKey: { id: 'oauth:jti', orgId: ORG, oauthGrantId: 'grant-1', mcpDomains: null } as never,
    }));
    const [, args] = mocks.createActionIntent.mock.calls[0]!;
    expect(args.originAuthEpoch).toBeUndefined();
  });

  it('an API-key origin passes no originAuthEpoch', async () => {
    await createMcpActionIntent(input());
    const [, args] = mocks.createActionIntent.mock.calls[0]!;
    expect(args.originAuthEpoch).toBeUndefined();
  });

  it('the argument digest equals the stored argument_digest (same canonicalisation)', async () => {
    const { mcpIntentIdempotencyKey } = await import('./mcpIntentEligibility');
    await createMcpActionIntent(input());
    const [, args] = mocks.createActionIntent.mock.calls[0]!;
    const digest = computeArgumentDigest(canonicalizeArguments({ deviceId: 'd1', command: 'whoami' }));
    expect(args.idempotencyKey).toBe(mcpIntentIdempotencyKey('api_key:key-A', 'execute_command', digest));
  });

  it('same user, different credential: separate idempotency keys', async () => {
    await createMcpActionIntent(input());
    await createMcpActionIntent(input({
      auth: { principal: { kind: 'api_key', apiKeyId: 'key-B' }, user: { id: USER } } as never,
      apiKey: { id: 'key-B', orgId: ORG, name: 'other', mcpDomains: null } as never,
    }));
    const keys = mocks.createActionIntent.mock.calls.map((c) => c[1].idempotencyKey);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it('churn guard: the 61st creation in an hour → rate_limited', async () => {
    for (let i = 0; i < 60; i++) {
      expect((await createMcpActionIntent(input())).kind).toBe('pending');
    }
    expect(await createMcpActionIntent(input())).toMatchObject({ kind: 'refused', code: 'rate_limited' });
  });

  it('a replay of a live intent is not charged', async () => {
    mocks.createActionIntent.mockResolvedValue({ id: INTENT, status: 'pending_approval' }); // never calls beforeInsert
    for (let i = 0; i < 65; i++) await createMcpActionIntent(input());
    expect(mocks.rateLimiter).not.toHaveBeenCalled();
  });

  it('per-user guard: one human across two credentials hits rate_limited at 61 creations/hour', async () => {
    const keyB = input({
      auth: { principal: { kind: 'api_key', apiKeyId: 'key-B' }, user: { id: USER } } as never,
      apiKey: { id: 'key-B', orgId: ORG, name: 'other', mcpDomains: null } as never,
    });
    for (let i = 0; i < 30; i++) await createMcpActionIntent(input());
    for (let i = 0; i < 30; i++) await createMcpActionIntent(keyB);
    expect(await createMcpActionIntent(keyB)).toMatchObject({ kind: 'refused', code: 'rate_limited' });
  });

  it.each(['no_eligible_approvers', 'no_eligible_approvers_site_ceiling'])(
    '%s maps to a refusal, not a pending result, and stays charged',
    async (code) => {
      mocks.loadRow.mockResolvedValue([row({ status: 'cancelled', errorCode: code })]);
      mocks.createActionIntent.mockImplementation(async (_a: unknown, i: { beforeInsert?: () => Promise<void> }) => {
        await i.beforeInsert?.();
        return { id: INTENT, status: 'cancelled', errorCode: code };
      });
      expect(await createMcpActionIntent(input())).toMatchObject({ kind: 'refused', code });
      expect(mocks.rateLimiter).toHaveBeenCalled();
    },
  );

  it('too_many_pending_actions and principal_not_supported from createActionIntent map to refusals', async () => {
    mocks.createActionIntent.mockRejectedValueOnce(new ActionIntentError('cap', 'too_many_pending_actions'));
    expect(await createMcpActionIntent(input())).toMatchObject({ kind: 'refused', code: 'too_many_pending_actions' });
    mocks.createActionIntent.mockRejectedValueOnce(new ActionIntentError('sp', 'principal_not_supported'));
    expect(await createMcpActionIntent(input())).toMatchObject({ kind: 'refused', code: 'principal_not_supported' });
  });

  // #12956 W03a (review B-1): a Wisp promotion filed over MCP is a refusal that
  // says where it is requested, not a fault (which the route answers -32000).
  it('a Wisp promotion refused at creation is a refusal that says where to request it', async () => {
    mocks.createActionIntent.mockRejectedValueOnce(new ActionIntentError('x', 'wisp_promotion_route_only'));
    const out = await createMcpActionIntent(input({
      toolName: 'manage_ai_agents',
      toolInput: { action: 'authorize_supervised_key', kind: 'triage', opKey: 'manage_services:restart', orgId: ORG, lane: 'wisp' },
    }));
    expect(out).toMatchObject({ kind: 'refused', code: 'wisp_promotion_route_only' });
    expect((out as { message: string }).message).toMatch(/Impact page/);
    expect(mocks.captureException).not.toHaveBeenCalled();
  });

  it('an unresolvable pin is a refusal that says nothing about why, not a fault', async () => {
    mocks.createActionIntent.mockRejectedValueOnce(new ActionIntentError('effect digest for x could not be resolved: target_absent', 'effect_digest_unresolvable'));
    const out = await createMcpActionIntent(input());
    expect(out).toMatchObject({ kind: 'refused', code: 'effect_digest_unresolvable' });
    expect(JSON.stringify(out)).not.toContain('target_absent');
  });

  describe('a design tool, which names its org through a row', () => {
    const OTHER_ORG = '44444444-4444-4444-8444-444444444444';
    const REPORT_RUN = '55555555-5555-4555-8555-555555555555';
    const partnerAuth = (reach: string[]) => ({
      principal: { kind: 'api_key', apiKeyId: 'key-A' }, user: { id: USER }, orgId: null, canAccessOrg: (id: string) => reach.includes(id),
    }) as never;
    const designInput = (over: Partial<CreateMcpActionIntentInput> = {}) => input({
      auth: partnerAuth([ORG, OTHER_ORG]),
      apiKey: { id: 'key-A', orgId: null, name: 'ci key', mcpDomains: null } as never,
      toolName: 'manage_fleet_designs',
      toolInput: { action: 'rollback', reportRunId: REPORT_RUN },
      ...over,
    });
    const filedOrg = () => (mocks.createActionIntent.mock.calls[0] as unknown as [unknown, { orgId: string }])[1].orgId;

    beforeEach(() => {
      mocks.resolveTarget.mockResolvedValue({ orgId: OTHER_ORG, partnerId: null });
    });

    it("is filed in the row's org when the caller reaches it", async () => {
      await createMcpActionIntent(designInput());
      expect(mocks.resolveTarget).toHaveBeenCalledWith('manage_fleet_designs', { action: 'rollback', reportRunId: REPORT_RUN });
      expect(filedOrg()).toBe(OTHER_ORG);
    });

    it('stays in the execution org when the row is out of reach', async () => {
      await createMcpActionIntent(designInput({ auth: partnerAuth([ORG]) }));
      expect(filedOrg()).toBe(ORG);
    });

    it('an org-pinned key never moves, whatever it reaches', async () => {
      await createMcpActionIntent(designInput({ apiKey: { id: 'key-A', orgId: ORG, name: 'ci key', mcpDomains: null } as never }));
      expect(mocks.resolveTarget).not.toHaveBeenCalled();
      expect(filedOrg()).toBe(ORG);
    });

    it('a row with no org stays in the execution org', async () => {
      mocks.resolveTarget.mockResolvedValue({ orgId: null, partnerId: 'p' });
      await createMcpActionIntent(designInput());
      expect(filedOrg()).toBe(ORG);
    });

    it('a failed lookup stays in the execution org and is reported', async () => {
      mocks.resolveTarget.mockRejectedValue(new Error('connection reset'));
      await createMcpActionIntent(designInput());
      expect(filedOrg()).toBe(ORG);
      expect(mocks.captureException).toHaveBeenCalled();
    });

    it('any other tool reads no row', async () => {
      await createMcpActionIntent(designInput({ toolName: 'execute_command', toolInput: { deviceId: 'd1', command: 'whoami' } }));
      expect(mocks.resolveTarget).not.toHaveBeenCalled();
      expect(filedOrg()).toBe(ORG);
    });
  });

  // #11181: a tool whose orgId argument names the org it changes is filed there, and a
  // named org the caller cannot reach refuses instead of falling back to another org.
  describe('a tool that names its target org as an argument (#11181)', () => {
    const ORG_B = '66666666-6666-4666-8666-666666666666';
    const FOREIGN = '88888888-8888-4888-8888-888888888888';
    const partnerAuth = (reach: string[]) => ({
      principal: { kind: 'api_key', apiKeyId: 'key-A' }, user: { id: USER }, orgId: null, canAccessOrg: (id: string) => reach.includes(id),
    }) as never;
    const sensitive = (orgId: string) => ({ action: 'set_sensitive_access', orgId, flags: { showPatches: true } });
    const partnerInput = (over: Partial<CreateMcpActionIntentInput> = {}) => input({
      auth: partnerAuth([ORG, ORG_B]),
      apiKey: { id: 'key-A', orgId: null, name: 'ci key', mcpDomains: null } as never,
      toolName: 'manage_org_portal_settings',
      toolInput: sensitive(ORG_B),
      executionOrgId: ORG_B,
      ...over,
    });
    const filedOrg = () => (mocks.createActionIntent.mock.calls[0] as unknown as [unknown, { orgId: string }])[1].orgId;

    it('set_sensitive_access is filed in the org it names', async () => {
      await createMcpActionIntent(partnerInput());
      expect(filedOrg()).toBe(ORG_B);
    });

    it('a named org out of reach refuses with invalid_params and files nothing (never the fallback org)', async () => {
      // resolveMcpExecutionOrgId discards an unreachable orgId and falls back to the first org.
      const out = await createMcpActionIntent(partnerInput({ toolInput: sensitive(FOREIGN), executionOrgId: ORG }));
      expect(out).toMatchObject({ kind: 'refused', code: 'invalid_params' });
      expect(mocks.createActionIntent).not.toHaveBeenCalled();
    });

    it('an org-pinned key naming another org refuses: the pinned org is not the target', async () => {
      const out = await createMcpActionIntent(input({ toolName: 'manage_org_portal_settings', toolInput: sensitive(ORG_B) }));
      expect(out).toMatchObject({ kind: 'refused', code: 'invalid_params' });
      expect(mocks.createActionIntent).not.toHaveBeenCalled();
    });

    it('an org-pinned key naming its own org files there', async () => {
      await createMcpActionIntent(input({ toolName: 'manage_org_portal_settings', toolInput: sensitive(ORG) }));
      expect(filedOrg()).toBe(ORG);
    });

    it('a design tool naming its org as an argument out of reach refuses, never the execution org', async () => {
      mocks.resolveTarget.mockResolvedValueOnce({ orgId: FOREIGN, partnerId: null, fromArgument: true });
      const out = await createMcpActionIntent(partnerInput({ toolName: 'manage_fleet_designs', toolInput: { action: 'run', orgId: FOREIGN }, executionOrgId: ORG }));
      expect(out).toMatchObject({ kind: 'refused', code: 'invalid_params' });
      expect(mocks.createActionIntent).not.toHaveBeenCalled();
    });

    it('a call with no org argument keeps the execution org', async () => {
      await createMcpActionIntent(partnerInput({ toolName: 'manage_billing_settings', toolInput: { action: 'update_partner' }, executionOrgId: ORG }));
      expect(filedOrg()).toBe(ORG);
    });
  });

  // #11222: a write that names its target by row id is filed in the row's org. The execution
  // org honours any reachable orgId, so without this an argument the handler ignores picks it.
  describe('a write that names its target by row id (#11222)', () => {
    const ORG_B = '66666666-6666-4666-8666-666666666666';
    const FOREIGN = '88888888-8888-4888-8888-888888888888';
    const PARTNER = '77777777-7777-4777-8777-777777777777';
    const ROW = '55555555-5555-4555-8555-555555555555';
    const partnerAuth = (reach: string[]) => ({
      principal: { kind: 'api_key', apiKeyId: 'key-A' }, user: { id: USER }, orgId: null, partnerId: PARTNER, scope: 'partner', canAccessOrg: (id: string) => reach.includes(id),
    }) as never;
    const voidInvoice = { action: 'void', invoiceId: ROW };
    const rowInput = (over: Partial<CreateMcpActionIntentInput> = {}) => input({
      auth: partnerAuth([ORG, ORG_B]),
      apiKey: { id: 'key-A', orgId: null, name: 'ci key', mcpDomains: null } as never,
      toolName: 'manage_invoices',
      toolInput: voidInvoice,
      ...over,
    });
    const filedOrg = () => (mocks.createActionIntent.mock.calls[0] as unknown as [unknown, { orgId: string }])[1].orgId;

    afterEach(() => {
      mocks.resolveRowTarget.mockReset();
    });

    it('is filed in the row\'s org when the caller reaches it', async () => {
      mocks.resolveRowTarget.mockResolvedValue({ orgId: ORG_B, partnerId: null });
      await createMcpActionIntent(rowInput());
      expect(mocks.resolveRowTarget).toHaveBeenCalledWith('manage_invoices', voidInvoice);
      expect(filedOrg()).toBe(ORG_B);
    });

    it('an orgId the handler ignores does not pick the org: the execution org it set loses to the row', async () => {
      mocks.resolveRowTarget.mockResolvedValue({ orgId: ORG, partnerId: null });
      await createMcpActionIntent(rowInput({ toolInput: { ...voidInvoice, orgId: ORG_B }, executionOrgId: ORG_B }));
      expect(filedOrg()).toBe(ORG);
    });

    it('a row out of reach refuses with invalid_params and files nothing', async () => {
      mocks.resolveRowTarget.mockResolvedValue({ orgId: FOREIGN, partnerId: null });
      expect(await createMcpActionIntent(rowInput())).toMatchObject({ kind: 'refused', code: 'invalid_params' });
      expect(mocks.createActionIntent).not.toHaveBeenCalled();
    });

    it('a missing row refuses with the same code', async () => {
      mocks.resolveRowTarget.mockResolvedValue({ orgId: null, partnerId: null });
      expect(await createMcpActionIntent(rowInput())).toMatchObject({ kind: 'refused', code: 'invalid_params' });
      expect(mocks.createActionIntent).not.toHaveBeenCalled();
    });

    it('an org-pinned key reaches only its own org, whatever the auth reaches', async () => {
      mocks.resolveRowTarget.mockResolvedValue({ orgId: ORG_B, partnerId: null });
      const pinned = rowInput({ apiKey: { id: 'key-A', orgId: ORG, name: 'ci key', mcpDomains: null } as never });
      expect(await createMcpActionIntent(pinned)).toMatchObject({ kind: 'refused', code: 'invalid_params' });
      expect(mocks.createActionIntent).not.toHaveBeenCalled();
    });

    it('an org-pinned key files a row of its own org there', async () => {
      mocks.resolveRowTarget.mockResolvedValue({ orgId: ORG, partnerId: null });
      await createMcpActionIntent(rowInput({ apiKey: { id: 'key-A', orgId: ORG, name: 'ci key', mcpDomains: null } as never }));
      expect(filedOrg()).toBe(ORG);
    });

    it('a partner-wide row of the caller\'s partner keeps the execution org', async () => {
      mocks.resolveRowTarget.mockResolvedValue({ orgId: null, partnerId: PARTNER });
      await createMcpActionIntent(rowInput({ toolName: 'manage_configuration_policy', toolInput: { action: 'delete', policyId: ROW } }));
      expect(mocks.resolveRowTarget).toHaveBeenCalledWith('manage_configuration_policy', { action: 'delete', policyId: ROW });
      expect(filedOrg()).toBe(ORG);
    });

    it('a partner-wide row of another partner refuses like a missing row', async () => {
      mocks.resolveRowTarget.mockResolvedValue({ orgId: null, partnerId: FOREIGN });
      expect(await createMcpActionIntent(rowInput())).toMatchObject({ kind: 'refused', code: 'invalid_params' });
      expect(mocks.createActionIntent).not.toHaveBeenCalled();
    });

    it('a read that fails refuses as unresolvable and is reported, never filed in the execution org', async () => {
      mocks.resolveRowTarget.mockRejectedValue(new Error('connection reset'));
      expect(await createMcpActionIntent(rowInput())).toMatchObject({ kind: 'refused', code: 'effect_digest_unresolvable' });
      expect(mocks.createActionIntent).not.toHaveBeenCalled();
      expect(mocks.captureException).toHaveBeenCalled();
    });
  });

  it('a replayed live intent returns pending with isNew false', async () => {
    mocks.createActionIntent.mockResolvedValue({ id: INTENT, status: 'approved', replayed: true });
    mocks.loadRow.mockResolvedValue([row({ status: 'approved' })]);
    expect(await createMcpActionIntent(input())).toMatchObject({
      kind: 'pending', isNew: false, status: { status: 'in_progress', approvalUrl: `https://app.example.com/approvals#intent-${INTENT}` },
    });
  });

  it('caps the client label at 255 characters', async () => {
    await createMcpActionIntent(input({ clientLabel: `MCP · ${'x'.repeat(400)}` }));
    expect(mocks.createActionIntent.mock.calls[0]![1].requestingClientLabel).toHaveLength(255);
  });
});

describe('reportSuspiciousMcpOrigin (B-W04 D-B35)', () => {
  const mcpRow = (o: Record<string, unknown> = {}) => ({
    id: INTENT, orgId: ORG, source: 'mcp_api', originPrincipalKind: 'api_key', originPrincipalId: 'key-A',
    requestedByUserId: USER, requestingClientLabel: 'MCP · ci key', actionName: 'execute_command', ...o,
  });
  const OTHER = '99999999-9999-4999-8999-999999999999';

  it('non-MCP intents return null (today\'s behaviour)', async () => {
    mocks.loadRow.mockResolvedValue([mcpRow({ source: 'chat', originPrincipalKind: 'user_session', originPrincipalId: null })]);
    expect(await reportSuspiciousMcpOrigin(INTENT, USER)).toBeNull();
    mocks.loadRow.mockResolvedValue([mcpRow({ originPrincipalKind: 'user_session', originPrincipalId: null })]);
    expect(await reportSuspiciousMcpOrigin(INTENT, USER)).toBeNull();
  });

  it('api-key intent reported by its requester revokes the key', async () => {
    mocks.loadRow.mockResolvedValue([mcpRow()]);
    expect(await reportSuspiciousMcpOrigin(INTENT, USER)).toEqual({ credentialRevoked: true });
    expect(mocks.revokeApiKey).toHaveBeenCalledWith('key-A', USER, expect.any(String), expect.objectContaining({ includeReasonInAudit: true }));
  });

  it('oauth intent reported by its requester revokes that grant (marker + durable, refresh tokens cascaded)', async () => {
    mocks.loadRow.mockResolvedValue([mcpRow({ originPrincipalKind: 'oauth_grant', originPrincipalId: 'grant-1' })]);
    expect(await reportSuspiciousMcpOrigin(INTENT, USER)).toEqual({ credentialRevoked: true });
    expect(mocks.writeMarker).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ markerType: 'grant', markerId: 'grant-1', userId: USER }));
    expect(mocks.revokeGrantsDurably).toHaveBeenCalledWith(expect.objectContaining({
      grantIds: ['grant-1'], revokedByUserId: USER, cascadeRefreshTokens: true,
    }));
  });

  it('reported by a non-owner approver → no revocation; owner and approvers notified', async () => {
    mocks.loadRow.mockResolvedValue([mcpRow()]);
    mocks.approverRows = [{ userId: OTHER }, { userId: USER }];
    expect(await reportSuspiciousMcpOrigin(INTENT, OTHER)).toEqual({ credentialRevoked: false });
    expect(mocks.revokeApiKey).not.toHaveBeenCalled();
    const notified = mocks.createNotification.mock.calls.map((c) => (c[0] as { userId: string }).userId).sort();
    expect(notified).toEqual([OTHER, USER].sort());
    expect(mocks.createNotification.mock.calls[0]![0]).toMatchObject({ type: 'security', message: expect.stringContaining('MCP · ci key') });
  });

  it('revocation failure → captureException and credentialRevoked false with revocationError', async () => {
    mocks.loadRow.mockResolvedValue([mcpRow()]);
    mocks.revokeApiKey.mockRejectedValueOnce(new Error('db down'));
    expect(await reportSuspiciousMcpOrigin(INTENT, USER)).toEqual({ credentialRevoked: false, revocationError: 'revocation_failed' });
    expect(mocks.captureException).toHaveBeenCalled();
  });

  it('a grant marker queued for retry still counts as revoked only once the durable stamp lands', async () => {
    mocks.loadRow.mockResolvedValue([mcpRow({ originPrincipalKind: 'oauth_grant', originPrincipalId: 'grant-1' })]);
    mocks.writeMarker.mockResolvedValueOnce({ status: 'retry_queued', errorCode: 'redis_unavailable' } as never);
    expect(await reportSuspiciousMcpOrigin(INTENT, USER)).toEqual({ credentialRevoked: true });
    expect(mocks.revokeGrantsDurably).toHaveBeenCalled();
  });
});

describe('B-W04 review fixes', () => {
  const mcpRow = (o: Record<string, unknown> = {}) => ({
    id: INTENT, orgId: ORG, source: 'mcp_api', originPrincipalKind: 'api_key', originPrincipalId: 'key-A',
    requestedByUserId: USER, requestingClientLabel: 'MCP · ci key', actionName: 'execute_command', ...o,
  });
  const OTHER = '99999999-9999-4999-8999-999999999999';
  const THIRD = '88888888-8888-4888-8888-888888888888';

  it('one failed notification does not stop the others', async () => {
    mocks.loadRow.mockResolvedValue([mcpRow()]);
    mocks.approverRows = [{ userId: OTHER }, { userId: THIRD }];
    mocks.createNotification.mockRejectedValueOnce(new Error('insert failed'));
    expect(await reportSuspiciousMcpOrigin(INTENT, OTHER)).toEqual({ credentialRevoked: false });
    expect(mocks.createNotification).toHaveBeenCalledTimes(3);
    expect(mocks.captureException).toHaveBeenCalled();
  });

  it('owner report of a key that is gone reports credentialRevoked false', async () => {
    mocks.loadRow.mockResolvedValueOnce([mcpRow()]).mockResolvedValueOnce([]);
    mocks.revokeApiKey.mockResolvedValueOnce({ revoked: false });
    expect(await reportSuspiciousMcpOrigin(INTENT, USER)).toEqual({ credentialRevoked: false, revocationError: 'not_found' });
  });

  it('owner report of an already-revoked key reports credentialRevoked true', async () => {
    mocks.loadRow.mockResolvedValueOnce([mcpRow()]).mockResolvedValueOnce([{ status: 'revoked' }]);
    mocks.revokeApiKey.mockResolvedValueOnce({ revoked: false });
    expect(await reportSuspiciousMcpOrigin(INTENT, USER)).toEqual({ credentialRevoked: true });
  });
});

describe('cancelOwnedMcpIntent', () => {
  const auth = { principal: { kind: 'api_key', apiKeyId: 'key-A' }, user: { id: USER } } as never;
  const owned = (o: Record<string, unknown> = {}) => ({ ...row(), source: 'mcp_api', originPrincipalKind: 'api_key', originPrincipalId: 'key-A', ...o });

  it('pending → cancelled reports the actual outcome', async () => {
    mocks.loadRow.mockResolvedValueOnce([owned()]).mockResolvedValueOnce([owned({ status: 'cancelled' })]);
    mocks.cancelActionIntent.mockResolvedValueOnce({ ok: true, status: 'cancelled' });
    expect(await cancelOwnedMcpIntent(auth, INTENT, 'https://app.example.com')).toMatchObject({
      kind: 'cancelled', status: { status: 'cancelled' },
    });
  });

  it('lost the CAS to the worker → not_cancellable with the winner\'s status', async () => {
    mocks.loadRow.mockResolvedValueOnce([owned({ status: 'approved' })]).mockResolvedValueOnce([owned({ status: 'executing' })]);
    mocks.cancelActionIntent.mockResolvedValueOnce({ ok: false, status: 'executing' });
    expect(await cancelOwnedMcpIntent(auth, INTENT, 'https://app.example.com')).toMatchObject({
      kind: 'not_cancellable', status: { status: 'in_progress' },
    });
  });

  it('a non-uuid or unowned id is not_found and never reaches cancelActionIntent', async () => {
    expect(await cancelOwnedMcpIntent(auth, 'not-a-uuid', 'https://app.example.com')).toEqual({ kind: 'not_found' });
    mocks.loadRow.mockResolvedValueOnce([]);
    expect(await cancelOwnedMcpIntent(auth, INTENT, 'https://app.example.com')).toEqual({ kind: 'not_found' });
    expect(mocks.cancelActionIntent).not.toHaveBeenCalled();
  });
});

describe('countLiveMcpIntentsForOrigin (B-W06 #6160, D-B52)', () => {
  it('counts the caller origin\'s live mcp_api intents', async () => {
    mocks.approverRows = [{ n: 7 }] as never;
    try {
      expect(await countLiveMcpIntentsForOrigin(input().auth)).toBe(7);
    } finally {
      mocks.approverRows = [];
    }
  });

  it('no row → 0', async () => {
    mocks.approverRows = [];
    expect(await countLiveMcpIntentsForOrigin(input().auth)).toBe(0);
  });

  it('a principal without an origin ref (partner service principal, user session) → 0 without a query', async () => {
    const { withSystemDbAccessContext } = await import('../db');
    vi.mocked(withSystemDbAccessContext).mockClear();
    expect(await countLiveMcpIntentsForOrigin({ principal: { kind: 'user_session' }, user: { id: USER } } as never)).toBe(0);
    expect(withSystemDbAccessContext).not.toHaveBeenCalled();
  });
});
