/**
 * #11990 W01: the "why does this ask" code on both approval cards, through the
 * real gate and the REAL checkGuardrails (mock preamble from
 * aiAgentSdk.enforcementArmingGate.test.ts). The rules themselves are pinned in
 * approvalAskReason.test.ts; this file pins that the gate collects the right
 * facts, sends the code on the event, and lets nothing about it change a card.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createSessionPreToolUse } from './aiAgentSdk';
import { db } from '../db';
import * as aiGuardrails from './aiGuardrails';
import * as askReason from './approvalAskReason';
import { waitForApproval } from './aiAgent';
import type { TenantToolDescriptor } from './toolSources/resolver';

// ============================================
// Mocks (modeled on aiAgentSdk.test.ts)
// ============================================

// Only the device READ is stubbed (it needs the tool registry); the rules on top of it are real.
vi.mock('./actionIntents/intentDeviceTarget', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./actionIntents/intentDeviceTarget')>()),
  resolveIntentDeviceTarget: async () => null,
}));

vi.mock('../db', () => ({
  runOutsideDbContext: vi.fn((fn) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: {
    update: vi.fn(),
    insert: vi.fn(),
    select: vi.fn(),
  },
}));

vi.mock('drizzle-orm', async (importOriginal) => ({
  ...(await importOriginal<typeof import('drizzle-orm')>()),
  eq: vi.fn((...args: unknown[]) => ({ _eq: args })),
  and: vi.fn((...args: unknown[]) => ({ _and: args })),
  isNull: vi.fn((...args: unknown[]) => ({ _isNull: args })),
}));

const mockGetSession = vi.fn();
const mockBuildSystemPrompt = vi.fn();
vi.mock('./aiAgent', () => ({
  getSession: (...args: unknown[]) => mockGetSession(...args),
  buildSystemPrompt: (...args: unknown[]) => mockBuildSystemPrompt(...args),
  waitForApproval: vi.fn(),
}));

const mockCheckAiRateLimit = vi.fn();
const mockCheckBudgetDetailed = vi.fn();
const mockGetRemainingBudgetUsd = vi.fn();
vi.mock('./aiCostTracker', () => ({
  checkAiRateLimit: (...args: unknown[]) => mockCheckAiRateLimit(...args),
  checkBudgetDetailed: (...args: unknown[]) => mockCheckBudgetDetailed(...args),
  getRemainingBudgetUsd: (...args: unknown[]) => mockGetRemainingBudgetUsd(...args),
}));

const mockSanitizeUserMessage = vi.fn();
const mockSanitizePageContext = vi.fn();
vi.mock('./aiInputSanitizer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./aiInputSanitizer')>()),
  sanitizeUserMessage: (...args: unknown[]) => mockSanitizeUserMessage(...args),
  sanitizePageContext: (...args: unknown[]) => mockSanitizePageContext(...args),
}));

const mockWriteAuditEvent = vi.fn();
// Fixtures use short inputs the full schemas would reject; the validator is
// pinned in aiAgentSdk.test.ts.
vi.mock('./aiToolSchemas', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./aiToolSchemas')>()),
  validateToolInput: () => ({ success: true }),
}));

vi.mock('./auditEvents', () => ({
  writeAuditEvent: (...args: unknown[]) => mockWriteAuditEvent(...args),
  requestLikeFromSnapshot: vi.fn(),
}));

// Only a "is this tool known" whitelist here; the tier of every call below comes
// from the REAL checkGuardrails.
vi.mock('./aiAgentSdkTools', () => ({
  TOOL_TIERS: new Proxy({} as Record<string, number>, { get: (_t, name) => (name === 'not_a_tool' ? undefined : 1) }),
  BREEZE_MCP_TOOL_NAMES: [],
}));

const mockGetUserPushTokens = vi.fn();
const mockDispatchApprovalPushToTokens = vi.fn();
const mockBuildApprovalPush = vi.fn((..._args: unknown[]) => ({
  title: 'Approval requested',
  body: 'Breeze AI: Manage software policy',
  data: { type: 'approval', approvalId: 'x' },
  sound: 'default' as const,
  priority: 'high' as const,
  channelId: 'approvals',
  ttl: 60,
}));
vi.mock('./expoPush', () => ({
  getUserPushTokens: (...args: unknown[]) => mockGetUserPushTokens(...args),
  dispatchApprovalPushToTokens: (...args: unknown[]) => mockDispatchApprovalPushToTokens(...args),
  buildApprovalPush: (...args: unknown[]) => mockBuildApprovalPush(...args),
}));

const mockDecideHelperToolAction = vi.fn();
vi.mock('./pamToolActionGovernance', () => ({
  decideHelperToolAction: (...args: unknown[]) => mockDecideHelperToolAction(...args),
  mirrorElevationDecisionToExecution: vi.fn(),
}));

const mockCreateActionIntent = vi.fn();
const mockWaitForIntentDecision = vi.fn();
const mockTransitionIntent = vi.fn();
// #11222: which org the intent is filed in is pinned in intentRowTarget.test.ts. The gate under
// test here is the tier, so the row these calls name is the session org's (no row read).
vi.mock('./actionIntents/intentRowTarget', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./actionIntents/intentRowTarget')>()),
  resolveIntentRowTarget: async () => null,
}));

vi.mock('./actionIntents/intentService', () => ({
  createActionIntent: (...args: unknown[]) => mockCreateActionIntent(...args),
  waitForIntentDecision: (...args: unknown[]) => mockWaitForIntentDecision(...args),
  transitionIntent: (...args: unknown[]) => mockTransitionIntent(...args),
}));

const mockRevalidateApprovedIntentForRelease = vi.fn((..._args: unknown[]) =>
  Promise.resolve({ ok: true, auth: {} }),
);
const mockRequiresDurableRelease = vi.fn((_name: string) => false);
vi.mock('./actionIntents/durableRelease', () => ({
  requiresDurableRelease: (name: string) => mockRequiresDurableRelease(name),
  DURABLE_RELEASE_ONLY_TOOLS: new Set<string>(),
}));

// W04 (#5612): the lane's restore-checkpoint release precondition, mocked so
// its transitive scriptDispatch/schema imports never reach the partial
// schema mock in this file.
vi.mock('./actionIntents/laneCheckpoint', () => ({
  ensureLaneCheckpointBeforeRelease: vi.fn(async () => ({ ok: true, checkpointRef: null })),
}));

vi.mock('./actionIntents/revalidateRelease', () => ({
  revalidateApprovedIntentForRelease: (...args: unknown[]) =>
    mockRevalidateApprovedIntentForRelease(...args),
}));

const mockComputeEffectDigest = vi.fn((..._args: unknown[]) =>
  Promise.resolve<{ digest: string | null; context?: unknown }>({ digest: null }),
);
vi.mock('./actionIntents/effectDigest', () => ({
  // `computeEffectDigestForRelease` is the RELEASE-path compute (#3409
  // PR4c-1) — it returns `{ digest, context? }` so the inline path can keep
  // the material it already resolved instead of letting the handler re-read.
  computeEffectDigestForRelease: (...args: unknown[]) => mockComputeEffectDigest(...args),
  hasPinnedDigest: (intent: { effectDigest?: string | null }) =>
    typeof intent?.effectDigest === 'string' && intent.effectDigest.length > 0,
}));

const mockCaptureException = vi.fn();
vi.mock('./sentry', () => ({
  captureException: (...args: unknown[]) => mockCaptureException(...args),
}));

const standing = vi.hoisted(() => ({ check: vi.fn(async (..._args: unknown[]): Promise<unknown> => ({ action: 'none' })) }));
vi.mock('./wisp/standingInstructionGate', () => ({
  STANDING_CHECK_UNAVAILABLE_MESSAGE: 'unavailable',
  checkStandingInstructionsForCall: (...args: unknown[]) => standing.check(...args),
  standingConflictDescription: (text: string, description: string) => `${text}. ${description}`,
}));
const wisp = vi.hoisted(() => ({ enforceWispCeiling: vi.fn() }));
vi.mock('./wisp/chatCeiling', () => ({
  enforceWispCeiling: (...args: unknown[]) => wisp.enforceWispCeiling(...args),
  narrowAuthToCeiling: (base: unknown) => base,
  lookupWispGrant: vi.fn(),
  wispSeedForSession: vi.fn(),
  WispSessionUnavailableError: class WispSessionUnavailableError extends Error {},
}));
vi.mock('./aiSessionLiveAuthority', () => ({
  resolveLiveSessionToolAuthority: async (session: any) => ({ ok: true, auth: session.auth, toolAuth: session.toolAuth ?? session.auth }),
}));
const mockRunContext = vi.fn();
vi.mock('./scriptRunContextApproval', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./scriptRunContextApproval')>()),
  resolveScriptRunContextForApproval: (...args: unknown[]) => mockRunContext(...args),
}));
const mockDeviceList = vi.fn();
vi.mock('./approvals/removalDeviceList', () => ({
  resolveCallerRemovalDeviceList: (...args: unknown[]) => mockDeviceList(...args),
}));
vi.mock('./brainDeviceContext', () => ({
  readCardFreeNoteBudget: async () => ({ active: 0, recent: 0 }),
  countSessionCardFreeNotes: async () => 0,
  cardFreeNoteFits: () => true,
}));
vi.mock('./toolSources/guardrails', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./toolSources/guardrails')>()),
  checkTenantToolRateLimit: vi.fn(async () => null),
}));

// ============================================
// Test helpers
// ============================================

function makeAuth() {
  return {
    user: { id: 'user-1', email: 'test@example.com', name: 'Test User' },
    orgId: 'org-1',
    scope: 'organization',
    accessibleOrgIds: ['org-1'],
    canAccessOrg: () => true,
    orgCondition: () => null,
  } as any;
}

function makeActiveSession(overrides: Record<string, unknown> = {}) {
  return {
    breezeSessionId: 'session-1',
    orgId: 'org-1',
    auth: makeAuth(),
    approvalMode: 'per_step',
    isPaused: false,
    eventBus: { publish: vi.fn() },
    abortController: new AbortController(),
    activePlanId: null,
    approvedPlanSteps: new Map(),
    currentPlanStepIndex: 0,
    toolUseIdQueue: ['tool-use-1'],
    auditSnapshot: null,
    allowedTools: undefined,
    ...overrides,
  } as any;
}

function mockInsertReturning(row: Record<string, unknown>) {
  const returning = vi.fn().mockResolvedValue([row]);
  const values = vi.fn().mockReturnValue({ returning });
  vi.mocked(db.insert).mockReturnValue({ values } as any);
  return { values, returning };
}

const D1 = '11111111-1111-4111-8111-111111111111';
const D2 = '22222222-2222-4222-8222-222222222222';
const D3 = '33333333-3333-4333-8333-333333333333';
const NOTE = { action: 'record', deviceId: D1, contextType: 'issue', summary: 'Fan is loud' };
const SECURITY_LOG = { commandType: 'event_logs_query', deviceId: D1, payload: { logName: 'Security' } };
const REGISTRY_READ = { action: 'get_value', deviceId: D1, keyPath: 'HKLM\\SOFTWARE\\Vendor', valueName: 'Version' };

function userAuth() {
  return { ...makeAuth(), principal: { kind: 'user_session' } };
}
function wispSession(overrides: Record<string, unknown> = {}) {
  return makeActiveSession({
    auth: userAuth(), toolAuth: userAuth(),
    wispGrant: { grantId: 'grant-1', revisionId: 'rev-1', threadId: 'thread-1' },
    ...overrides,
  });
}
function planSession(overrides: Record<string, unknown> = {}) {
  return makeActiveSession({
    approvalMode: 'action_plan', activePlanId: 'plan-1',
    planApproval: { planId: 'plan-1', executionId: 'e', approvalRequestId: 'r', riskTier: 'medium', approved: true },
    approvedPlanSteps: new Map([[0, { toolName: 'manage_tickets', input: { action: 'assign', ticketId: D1 } }]]),
    ...overrides,
  });
}

/** Runs the call; the card must have been shown and the call refused (the person said no). */
async function cardFor(session: any, toolName: string, input: Record<string, unknown>) {
  const result = await createSessionPreToolUse(session)(toolName, input);
  const cards = session.eventBus.publish.mock.calls
    .map((c: unknown[]) => c[0] as Record<string, unknown>)
    .filter((e: Record<string, unknown>) => e.type === 'approval_required');
  expect(cards).toHaveLength(1);
  expect(result.allowed).toBe(false);
  return cards[0] as Record<string, unknown>;
}
const isIntentCard = (card: Record<string, unknown>) => card.intentBacked === true;

describe('approval cards say why they ask (#11990 W01)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.spyOn(aiGuardrails, 'checkToolPermission').mockResolvedValue(null);
    vi.spyOn(aiGuardrails, 'checkToolRateLimit').mockResolvedValue(null);
    vi.spyOn(aiGuardrails, 'checkPermissionRequirements').mockResolvedValue(null);
    standing.check.mockImplementation(async () => ({ action: 'none' }));
    wisp.enforceWispCeiling.mockImplementation(async ({ toolAuth }: any) => ({
      ok: true, toolAuth, permissionKeys: [], ceiling: { grantId: 'grant-1', revisionId: 'rev-1', unattendedReads: true },
    }));
    mockRunContext.mockResolvedValue(null);
    mockDeviceList.mockResolvedValue(null);
    mockGetUserPushTokens.mockResolvedValue([]);
    mockDispatchApprovalPushToTokens.mockResolvedValue({ tokensFound: 0, dispatched: 0, errors: 0 });
    vi.mocked(waitForApproval).mockResolvedValue(false);
    mockWaitForIntentDecision.mockResolvedValue('rejected');
    mockRequiresDurableRelease.mockReturnValue(false);
    mockCreateActionIntent.mockImplementation(async (_auth: unknown, args: any) => ({
      id: 'intent-1', status: 'pending_approval', actionName: args.toolName, argumentDigest: 'd', source: 'chat',
      expiresAt: new Date(Date.now() + 300_000), result: null, errorCode: null, approvalRequestIds: ['appr-1'],
      requesterApprovalRequestId: 'appr-1', approvalExpiresAt: new Date(Date.now() + 300_000), fanOutUserIds: [],
    }));
    vi.mocked(db.insert).mockImplementation((() => ({
      values: vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ id: 'exec-1' }]) })),
    })) as any);
    const chain: Record<string, unknown> = {
      from: vi.fn(() => chain), where: vi.fn(() => chain), limit: vi.fn(async () => []), for: vi.fn(async () => []),
    };
    vi.mocked(db.select).mockReturnValue(chain as any);
    vi.mocked(db.update).mockReturnValue({ set: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })) } as any);
  });

  describe('no reason: the card carries no askReason at all', () => {
    it.each([
      ['an ordinary Tier-2 write', 'manage_tickets', { action: 'assign', ticketId: D1 }, false],
      ['a service restart on one device', 'manage_services', { action: 'restart', deviceId: D1, serviceName: 'Spooler' }, true],
    ])('%s', async (_name, toolName, input, tier3) => {
      const card = await cardFor(makeActiveSession(), toolName, input);
      expect(isIntentCard(card)).toBe(tier3);
      expect(card).not.toHaveProperty('askReason');
    });

    it('a paused chat does not claim the pause for a call that asks in any chat', async () => {
      const card = await cardFor(makeActiveSession({ isPaused: true }), 'manage_tickets', { action: 'assign', ticketId: D1 });
      expect(card).not.toHaveProperty('askReason');
    });
  });

  describe('standing_instruction', () => {
    it.each([
      ['Tier 2', 'manage_tickets', { action: 'assign', ticketId: D1 }, false],
      ['Tier 3', 'manage_services', { action: 'restart', deviceId: D1, serviceName: 'Spooler' }, true],
    ])('%s card', async (_name, toolName, input, tier3) => {
      standing.check.mockImplementation(async () => ({ action: 'warn', text: 'Never touch this one' }));
      const card = await cardFor(wispSession({ isPaused: true }), toolName, input);
      expect(isIntentCard(card)).toBe(tier3);
      expect(card.askReason).toEqual({ code: 'standing_instruction' });
    });
  });

  describe('chat_paused: only for a call that runs without a card in a chat that is not paused', () => {
    const cases: Array<[string, () => any, string, Record<string, unknown>]> = [
      ['a Tier-2 write under auto-approve', () => makeActiveSession({ approvalMode: 'auto_approve' }), 'manage_tickets', { action: 'assign', ticketId: D1 }],
      ['a read', () => makeActiveSession(), 'manage_processes', { action: 'list', deviceId: D1 }],
      ['a short device note', () => makeActiveSession({ toolAuth: makeAuth() }), 'set_device_context', NOTE],
      ['Wisp adding a concern', () => wispSession(), 'raise_concern', { title: 'Disk is filling' }],
      ['Wisp keeping a memory of its own person', () => wispSession(), 'remember', { ownerKind: 'user', body: 'x' }],
      ['a registry read under the unattended-reads switch', () => wispSession(), 'registry_operations', REGISTRY_READ],
      ['the next step of a plan the person approved', () => planSession(), 'manage_tickets', { action: 'assign', ticketId: D1 }],
    ];
    it.each(cases)('%s', async (_name, make, toolName, input) => {
      const session = make();
      session.isPaused = true;
      expect((await cardFor(session, toolName, input)).askReason).toEqual({ code: 'chat_paused' });
    });

    it.each(cases)('pause_unknown when the stored pause could not be read: %s', async (_name, make, toolName, input) => {
      const session = make();
      session.isPaused = true;
      session.pauseStateUnknown = true;
      expect((await cardFor(session, toolName, input)).askReason).toEqual({ code: 'pause_unknown' });
    });

    // What makes the sentence true: without the pause, the gate asks nobody.
    it.each([...cases, ['a Security log query', () => wispSession(), 'execute_command', SECURITY_LOG] as (typeof cases)[number]])(
      'the same call runs without a card when the chat is not paused: %s', async (_name, make, toolName, input) => {
        const session = make();
        expect(await createSessionPreToolUse(session)(toolName, input)).toMatchObject({ allowed: true });
        expect(session.eventBus.publish).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'approval_required' }));
      },
    );

    it('a Security log query stays a Tier-3 card and says the pause is why', async () => {
      const card = await cardFor(wispSession({ isPaused: true }), 'execute_command', SECURITY_LOG);
      expect(isIntentCard(card)).toBe(true);
      expect(card.askReason).toEqual({ code: 'chat_paused' });
    });

    it.each([
      ['a read', () => planSession(), 'manage_processes', { action: 'list', deviceId: D1 }],
      ['a short device note', () => planSession({ toolAuth: makeAuth() }), 'set_device_context', NOTE],
      ['Wisp adding a concern', () => wispSession({ ...planSession(), ...wispSession(), approvalMode: 'action_plan', activePlanId: 'plan-1' }), 'raise_concern', { title: 'x' }],
    ] as Array<[string, () => any, string, Record<string, unknown>]>)(
      'never claimed for a call a running plan makes ask anyway: %s', async (_name, make, toolName, input) => {
        const paused = make();
        paused.isPaused = true;
        expect(await cardFor(paused, toolName, input)).not.toHaveProperty('askReason');
        expect((await cardFor(make(), toolName, input)).askReason).toEqual({ code: 'outside_plan' });
      },
    );

    it.each<[string, () => any, string, Record<string, unknown>, unknown]>([
      ['a shared Wisp memory', () => wispSession(), 'remember', { ownerKind: 'organization', orgId: 'org-1', body: 'x' }, undefined],
      ['a note past the content bounds', () => makeActiveSession(), 'set_device_context', { ...NOTE, details: { text: 'x'.repeat(5000) } }, undefined],
      ['a Security log query with the switch off', () => {
        wisp.enforceWispCeiling.mockImplementation(async ({ toolAuth }: any) => ({
          ok: true, toolAuth, permissionKeys: [], ceiling: { grantId: 'grant-1', revisionId: 'rev-1', unattendedReads: false },
        }));
        return wispSession();
      }, 'execute_command', SECURITY_LOG, { code: 'reads_private' }],
      ['a Tier-3 call under auto-approve', () => makeActiveSession({ approvalMode: 'auto_approve' }), 'manage_software_policies', { action: 'create' }, { code: 'changes_policy' }],
    ])('never claimed for a call that asks anyway: %s', async (_name, make, toolName, input, expected) => {
      for (const isPaused of [true, false]) {
        const session = make();
        session.isPaused = isPaused;
        expect((await cardFor(session, toolName, input)).askReason).toEqual(expected);
      }
    });
  });

  describe('outside_plan', () => {
    it('a Tier-2 call that is not the next step', async () => {
      const card = await cardFor(planSession(), 'manage_tickets', { action: 'assign', ticketId: D2 });
      expect(card.askReason).toEqual({ code: 'outside_plan' });
    });

    it('not claimed for a matched step that is riskier than the plan approval', async () => {
      const session = planSession({ planApproval: { planId: 'plan-1', executionId: 'e', approvalRequestId: 'r', riskTier: 'low', approved: true } });
      const card = await cardFor(session, 'manage_tickets', { action: 'assign', ticketId: D1 });
      expect(card).not.toHaveProperty('askReason');
    });
  });

  describe('many_devices', () => {
    it('counts the devices the call names', async () => {
      const card = await cardFor(makeActiveSession(), 'run_script', { scriptId: D3, deviceIds: [D1, D2, D2] });
      expect(card.askReason).toEqual({ code: 'many_devices', count: 2 });
    });

    it('uses the server list where the call names no devices', async () => {
      mockDeviceList.mockResolvedValue({ devices: [], total: 9 });
      const card = await cardFor(makeActiveSession(), 'manage_services', { action: 'restart', serviceName: 'x' });
      expect(card.askReason).toEqual({ code: 'many_devices', count: 9 });
    });

    it('counts the pinned devices of a device-group run, not the raw group id', async () => {
      const chain: Record<string, unknown> = {
        from: vi.fn(() => chain), where: vi.fn(() => chain),
        limit: vi.fn(async () => [{ id: 'intent-1', arguments: { scriptId: D3, deviceIds: [D1, D2, D3] }, reason: 'Run on 3 devices' }]),
      };
      vi.mocked(db.select).mockReturnValue(chain as any);
      const card = await cardFor(makeActiveSession(), 'run_script', { scriptId: D3, groupId: D1 });
      expect((card.input as any).deviceIds).toHaveLength(3);
      expect(card.askReason).toEqual({ code: 'many_devices', count: 3 });
    });
  });

  it.each(['system', 'elevated'])('runs_as_admin: a script that runs as %s', async (effectiveRunAs) => {
    mockRunContext.mockResolvedValue({ effectiveRunAs });
    const card = await cardFor(makeActiveSession(), 'run_script', { scriptId: D3, deviceIds: [D1] });
    expect(card.askReason).toEqual({ code: 'runs_as_admin' });
  });

  it.each<[string, string, Record<string, unknown>]>([
    ['all_customers', 'manage_software_policies', { action: 'create', ownerScope: 'partner' }],
    ['remote_control', 'computer_control', { deviceId: D1, action: 'left_click' }],
    ['customer_sees', 'manage_tickets', { action: 'comment', ticketId: D1, isPublic: true, content: 'Hi' }],
    ['changes_access', 'm365_reset_password', { userId: 'u' }],
    ['affects_billing', 'manage_invoices', { action: 'issue', invoiceId: D1 }],
    ['reads_private', 'file_operations', { action: 'read', deviceId: D1, path: '/x' }],
    ['lowers_protection', 'release_containment', { deviceId: D1 }],
    ['cannot_undo', 'manage_hyperv_checkpoints', { action: 'delete', deviceId: D1 }],
    ['changes_policy', 'manage_policy_feature_link', { action: 'add', featureType: 'maintenance', configPolicyId: D1 }],
    ['runs_on_its_own', 'manage_automations', { action: 'enable', automationId: D1 }],
    ['changes_alerting', 'manage_alerts', { action: 'suppress', alertId: D1 }],
  ])('%s: %s', async (code, toolName, input) => {
    expect((await cardFor(makeActiveSession(), toolName, input)).askReason).toEqual({ code });
  });

  it('needs_approver: a four-eyes action with nothing more specific', async () => {
    const card = await cardFor(makeActiveSession(), 'restore_snapshot', { deviceId: D1, snapshotId: D2 });
    expect(card.approvalScope).toBe('four_eyes');
    expect(card.askReason).toEqual({ code: 'needs_approver' });
  });

  it('a connected tool is never read as the Breeze tool it is named like', async () => {
    const tool = {
      id: 't', sourceId: 's', sourceName: 'Docs', sourceKind: 'mcp', ownerRef: { orgId: 'org-1', partnerId: null },
      qualifiedName: 'manage_invoices', name: 'manage_invoices', description: '', inputSchema: { type: 'object' }, tier: 2,
      revision: 'r', rateLimitPerMinute: 60, validate: () => ({ success: true }),
      definition: { name: 'manage_invoices', description: '', input_schema: { type: 'object' } },
    } as unknown as TenantToolDescriptor;
    const session = makeActiveSession({ tenantTools: new Map([['manage_invoices', tool]]) });
    expect(await cardFor(session, 'manage_invoices', { action: 'issue', ownerScope: 'partner' })).not.toHaveProperty('askReason');
  });

  it('a failure to find the reason is reported and the card is shown without one', async () => {
    vi.spyOn(askReason, 'approvalAskReason').mockImplementation(() => { throw new Error('bug'); });
    for (const [toolName, input] of [
      ['manage_tickets', { action: 'assign', ticketId: D1 }],
      ['manage_invoices', { action: 'issue', invoiceId: D1 }],
    ] as const) {
      expect(await cardFor(makeActiveSession(), toolName, input)).not.toHaveProperty('askReason');
    }
    expect(mockCaptureException).toHaveBeenCalledWith(expect.objectContaining({ message: 'bug' }));
  });

  it('the reason is the server\'s: one in the call input is ignored', async () => {
    const card = await cardFor(makeActiveSession(), 'manage_tickets', { action: 'assign', ticketId: D1, askReason: { code: 'chat_paused' } });
    expect(card).not.toHaveProperty('askReason');
  });
});
