import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';

// #5645: every inline release hands the handler the released intent's decision
// record (`approvalScope` + `decidedVia`) on the execution context — the same
// bag the durable worker builds. The default mocked intent row below carries
// this record, so the terminal return of a won release is asserted against it.
const RELEASED_INTENT_DECISION = { approvalScope: 'four_eyes', decidedVia: 'session_tap' } as const;
const RELEASED_CONTEXT = { releaseDecision: RELEASED_INTENT_DECISION };
import { createSessionPostToolUse, createSessionPreToolUse, intentCreationRefusal, runPreFlightChecks, safeParseJson, settleApprovalWaits } from './aiAgentSdk';
import { flushDeferredToolFailureFlags } from './aiSessionAutoFlag';
import { classifyChatReadOnlyDeviceEventLogRead, classifyChatReadOnlyEventLogsQuery } from './aiChatEventLogsReadOnly';
import { db, withDbAccessContext } from '../db';
import { aiToolExecutions } from '../db/schema';
import { checkGuardrails, checkToolPermission, checkToolRateLimit, checkPermissionRequirements } from './aiGuardrails';
import { checkTenantToolRateLimit } from './toolSources/guardrails';
import type { TenantToolDescriptor } from './toolSources/resolver';
import { waitForApproval } from './aiAgent';
import type { ActionIntentSnapshot } from './actionIntents/intentService';
import type { IntentReleaseRevalidation } from './actionIntents/revalidateRelease';
import { APPROVED_COMPLETED_STATUS, APPROVED_EXECUTING_MESSAGE, APPROVED_EXECUTING_STATUS, APPROVED_FAILED_STATUS } from './aiToolHandoff';
import { setActionIntentMetricsRecorder } from './actionIntents/metrics';
import { makeResolvedModel } from './aiModels/__fixtures__/resolvedModel';
import { CallerVerificationRequiredError } from './callerVerification/errors';
import { metricsRegistry } from './metricsRegistry';
import { createToolDiscoveryObserver } from './aiToolDiscoveryObserver';
import { assistantToolSearch, userToolSearchResult } from './aiToolDiscoveryObserver.fixtures';
import { newRoundTripTally } from './aiToolSearchPolicy';

const mockResolveLiveSessionToolAuthority = vi.fn(async (session: any): Promise<any> => ({
  ok: true,
  auth: session.auth,
  toolAuth: session.toolAuth ?? session.auth,
}));
const mockResolveDeviceTarget = vi.hoisted(() => vi.fn());
const mockResolveApprovalOrgName = vi.hoisted(() => vi.fn());
// Only what needs the tool registry is stubbed; the rules on top of it are real.
vi.mock('./actionIntents/intentDeviceTarget', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./actionIntents/intentDeviceTarget')>()),
  resolveIntentDeviceTarget: (...args: unknown[]) => mockResolveDeviceTarget(...args),
  deviceArgsFor: async () => [],
}));

vi.mock('./aiSessionLiveAuthority', () => ({
  resolveLiveSessionToolAuthority: (...args: unknown[]) => (mockResolveLiveSessionToolAuthority as any)(...args),
}));

// ============================================
// Mocks
// ============================================

const finalizeMock = vi.hoisted(() => vi.fn(async (_id: string) => ({ updated: false })));
vi.mock('./wisp/threadSummary', () => ({ finalizeWispSessionSummary: finalizeMock }));
const mockResolveDesignTarget = vi.hoisted(() => vi.fn());
vi.mock('./actionIntents/aiDesignIntentTarget', () => ({
  AI_DESIGN_INTENT_TOOLS: new Set(['manage_ai_agent_schedules', 'manage_fleet_designs']),
  resolveAiDesignIntentTarget: mockResolveDesignTarget,
}));
const mockResolveRowTarget = vi.hoisted(() => vi.fn());
vi.mock('./actionIntents/intentRowTarget', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./actionIntents/intentRowTarget')>()),
  resolveIntentRowTarget: mockResolveRowTarget,
}));

vi.mock('../db', () => ({
  runAfterDbContextCommit: vi.fn((_label: string, work: () => unknown) => { void work(); }),
  runOutsideDbContext: vi.fn((fn) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: {
    update: vi.fn(),
    insert: vi.fn(),
    select: vi.fn(),
  },
}));

vi.mock('../db/schema', () => ({
  aiSessions: { id: 'id', status: 'status', orgId: 'orgId' },
  aiMessages: {},
  aiToolExecutions: {},
  aiActionPlans: {},
  devices: {},
  deviceSessions: {},
  approvalRequests: { id: 'id' },
}));

// Spread the real module rather than replacing it: schema modules evaluate
// other drizzle-orm exports (notably `sql`) at import time.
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

// W06: an env OpenAI-compatible deployment (MCP_LLM_PROVIDER) is plain config;
// chat on it resolves through the registry like every other surface.
const envConfig = vi.hoisted(() => ({ provider: null as string | null }));
vi.mock('../config/validate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../config/validate')>();
  return {
    ...actual,
    getConfig: () => (envConfig.provider
      ? ({ MCP_LLM_PROVIDER: envConfig.provider } as unknown as ReturnType<typeof actual.getConfig>)
      : actual.getConfig()),
  };
});

// W03 Task 7: every Agent SDK turn resolves through the registry.
const mockResolveSessionTurn = vi.fn();
vi.mock('./aiModels/sessionModel', () => ({
  resolveSessionTurn: (...args: unknown[]) => mockResolveSessionTurn(...args),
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
// Partial: the output compactor (aiToolOutput.ts) fences device text with the
// real sanitizer (#8852 W04); only the two chat-input entry points are stubbed.
vi.mock('./aiInputSanitizer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./aiInputSanitizer')>()),
  sanitizeUserMessage: (...args: unknown[]) => mockSanitizeUserMessage(...args),
  sanitizePageContext: (...args: unknown[]) => mockSanitizePageContext(...args),
}));

vi.mock('./aiGuardrails', () => ({
  checkGuardrails: vi.fn(),
  checkToolPermission: vi.fn(),
  checkToolRateLimit: vi.fn(),
  checkPermissionRequirements: vi.fn(),
}));

// Real guardrailCheckForTenantTool/tenantToolPermissionRequirement (pure,
// no side effects) — only checkTenantToolRateLimit (redis) is mocked.
vi.mock('./toolSources/guardrails', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./toolSources/guardrails')>()),
  checkTenantToolRateLimit: vi.fn(),
}));

const mockWriteAuditEvent = vi.fn();
vi.mock('./auditEvents', () => ({
  writeAuditEvent: (...args: unknown[]) => mockWriteAuditEvent(...args),
  requestLikeFromSnapshot: vi.fn(),
}));

vi.mock('./aiAgentSdkTools', () => ({
  TOOL_TIERS: {
    query_devices: 1,
    take_screenshot: 2,
    execute_command: 3,
    m365_reset_password: 3,
    google_reset_password: 3,
    // Base (static) tier 1 — file_operations only reaches tier 3 via
    // action-escalation (action === 'read') in aiGuardrails.ts, which the
    // tests below stub via checkGuardrails, not this map.
    file_operations: 1,
    get_device_details: 1,
    // #12453: base tier 1; query / get_event reach Tier 3 via TIER3_ACTIONS,
    // stubbed here through checkGuardrails.
    browse_device_event_log: 1,
    // #4883: the handler behind script builder's `execute_script_on_device`.
    run_script: 3,
    // #14795: `remove` reaches Tier 3 via its action (stubbed through checkGuardrails); the card lists its devices.
    manage_software_inventory: 1,
    manage_software_deployments: 1,
    // Network-isolation W13 (#10101): four-eyes release.
    release_containment: 3,
    // W16 PR A (#6786): the launch tools, and a control that also names an org.
    run_patch_plan: 3,
    create_operator_task: 3,
    manage_org_portal_settings: 1,
    manage_ai_agent_schedules: 1,
    manage_fleet_designs: 1,
    // #11181: tools whose orgId argument names the org they change.
    manage_billing_settings: 1,
    manage_invoices: 2,
    manage_tenant_variables: 1,
    manage_peripheral_policy: 3,
    s1_threat_action: 3,
    // #11674: a public ticket reply's approval card names the ticket.
    manage_tickets: 2,
    // Tools that name their target as a device, and a chat-only tool that names its org.
    edr_endpoint_action: 3,
    manage_patches: 1,
    manage_services: 1,
    s1_isolate_device: 3,
    m365_revoke_sessions: 3,
    // #12149: the topology investigation's inline tier-3 diagnostic.
    diagnose_connectivity: 3,
  },
  BREEZE_MCP_TOOL_NAMES: [],
  // #11395: read by the preflight only under a constrained chat tool profile.
  listChatSurfaceToolNames: () => ['query_devices', 'get_device_details', 'set_device_context', 'execute_command'],
  chatToolDomain: () => undefined,
}));

const mockGetUserPushTokens = vi.fn();
const mockDispatchApprovalPushToTokens = vi.fn();
const mockBuildApprovalPush = vi.fn((..._args: unknown[]) => ({
  title: 'Approval requested',
  body: 'Breeze AI: Execute command',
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
const mockWaitForIntentTerminalOutcome = vi.fn();
vi.mock('./actionIntents/intentService', () => ({
  createActionIntent: (...args: unknown[]) => mockCreateActionIntent(...args),
  waitForIntentDecision: (...args: unknown[]) => mockWaitForIntentDecision(...args),
  waitForIntentTerminalOutcome: (...args: unknown[]) => mockWaitForIntentTerminalOutcome(...args),
  transitionIntent: (...args: unknown[]) => mockTransitionIntent(...args),
}));

// #12098: the close-out every undecided wait is settled with. Default: still
// undecided before its deadline (database clock).
const mockCloseOutUndecidedIntent = vi.fn(
  async (_intentId: string): Promise<unknown> => ({ kind: 'decided', status: 'pending_approval' }),
);
vi.mock('./actionIntents/intentExpiry', () => ({
  closeOutUndecidedIntent: (intentId: string) => mockCloseOutUndecidedIntent(intentId),
}));

// #5205 W05 (#5210): the terminal outbox publication, mocked wholesale — its
// own contract (the intent_outbox row, the conditional task_outbox leg) is
// pinned by taskOutbox.test.ts and the writer contract integration test, not
// here. The real function reads `intentOutbox` from the `../db/schema/
// actionIntents` mock below, which only stubs `actionIntents`.
const mockPublishIntentTerminalOutbox = vi.fn((..._args: unknown[]) => Promise.resolve());
vi.mock('./aiOperator/taskOutbox', () => ({
  publishIntentTerminalOutbox: (...args: unknown[]) => mockPublishIntentTerminalOutbox(...args),
}));

// Mocked as a collaborator (like intentService): the inline release path calls
// this to re-prove the requester's authorization before executing. Also cuts
// the real module's ../aiTools import chain (which would otherwise drag in
// aiToolSchemas' drizzle-enum schemas the ../db/schema mock doesn't provide).
// Default: still authorized. Fail-path tests override the resolved value.
// Typed as the real discriminated union (not a loosened `{ ok, auth }`
// shape) so a test can legitimately assert the `{ ok: false; errorCode }`
// failure arm without a type-checker escape hatch.
const mockRevalidateApprovedIntentForRelease = vi.fn((..._args: unknown[]) =>
  Promise.resolve({ ok: true, auth: {} } as IntentReleaseRevalidation),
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

// #10384: the chat gate resolves a run_script proposal within the caller's
// reach and keys the intent, card and terminal outbox on the proposal's org.
// Spread the real module; only the reach lookup and the card summary are
// controllable. Default: no proposal (every other test is unaffected).
const mockProposalInReach = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => ({
  context: undefined as unknown, proposalOrgId: null as string | null,
})));
vi.mock('./scriptProposals', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./scriptProposals')>()),
  loadProposalGuardrailContextInReach: (...args: unknown[]) => mockProposalInReach(...args),
}));
const mockProposalApprovalSummary = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => null));
vi.mock('./scriptProposals/approvalSummary', () => ({
  loadProposalApprovalSummary: (...args: unknown[]) => mockProposalApprovalSummary(...args),
}));

vi.mock('./actionIntents/revalidateRelease', () => ({
  revalidateApprovedIntentForRelease: (...args: unknown[]) =>
    mockRevalidateApprovedIntentForRelease(...args),
}));

// Mocked so the inline release-CAS effect-digest recheck (mirrors
// jobs/intentReleaseWorker.ts's same-named step) is controllable per-test
// without wiring a real resolver's DB reads through the ../db mock. Default:
// resolves to null (no digest computed) — irrelevant to every pre-existing
// test in this file, since none of them set a truthy intentRow.effectDigest.
const mockComputeEffectDigest = vi.fn((..._args: unknown[]) =>
  Promise.resolve<{ digest: string | null; context?: unknown }>({ digest: null }),
);
vi.mock('./actionIntents/effectDigest', () => ({
  // The RELEASE-path compute (#3409 PR4c-1) — returns `{ digest, context? }`
  // so this path can compare the digest AND keep the material the recompute
  // already resolved, instead of letting the handler read it a second time.
  computeEffectDigestForRelease: (...args: unknown[]) => mockComputeEffectDigest(...args),
  // Faithful stand-in for the SHARED pinned-digest predicate both release
  // paths now use (jobs/intentReleaseWorker.ts and the inline path here);
  // its real semantics live in services/actionIntents/effectDigest.ts and
  // are unit-tested there. Mocked rather than passed through because this
  // file mocks `drizzle-orm` and `../db/schema/actionIntents`, which the
  // real module's schema imports would not survive.
  hasPinnedDigest: (intent: { effectDigest?: string | null }) =>
    typeof intent?.effectDigest === 'string' && intent.effectDigest.length > 0,
}));

// Real actionIntents schema is imported by aiAgentSdk for the inline system
// read; the ../db/schema mock above only stubs approvalRequests, so stub the
// actionIntents table object the query builder references here too.
vi.mock('../db/schema/actionIntents', () => ({
  actionIntents: { id: 'id', status: 'status' },
}));

// Real (unmocked) module: TEMP_PASSWORD_ENC_KEY is a plain string constant,
// no DB/network surface, and asserting against the real value pins the
// actual key resultSecrets.ts uses rather than a test-local guess.
const mockCaptureException = vi.fn();
// #4888 — PARTIAL mock: only the DB-reading resolver is stubbed, so the real
// `describeScriptRunContext` still builds the sentence this file asserts on.
// Mocking both would leave the approval prose untested from every angle.
const mockResolveScriptRunContext = vi.fn();
vi.mock('./scriptRunContextApproval', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./scriptRunContextApproval')>();
  return {
    ...actual,
    resolveScriptRunContextForApproval: (...args: unknown[]) => mockResolveScriptRunContext(...args),
  };
});

// #11674 — PARTIAL mock: only the ticket read is stubbed; the real
// `nameApprovalCardTargets` rewrites the card headline this file asserts on.
const mockResolveApprovalTicketContext = vi.fn();
vi.mock('./actionIntents/approvalCardContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./actionIntents/approvalCardContext')>();
  return {
    ...actual,
    resolveApprovalTicketContext: async (...args: unknown[]) => (await mockResolveApprovalTicketContext(...args)) ?? null,
    resolveApprovalOrgName: async (...args: unknown[]) => (await mockResolveApprovalOrgName(...args)) ?? null,
  };
});

// #14795: the chat card's removal device list (resolved under the caller's reach; real-Postgres proof in
// softwareRemovalApprovalDevices.integration.test.ts).
const mockResolveCallerRemovalDeviceList = vi.fn();
vi.mock('./approvals/removalDeviceList', () => ({
  resolveCallerRemovalDeviceList: async (...args: unknown[]) => (await mockResolveCallerRemovalDeviceList(...args)) ?? null,
}));

// #14640: the organization's name on a stop_removal / keep_removing_off card (read under the caller's reach).
const mockResolveInventoryActionOrgName = vi.fn();
const mockResolveDeploymentWindowFacts = vi.fn();
vi.mock('./actionIntents/approvalDeploymentWindows', () => ({
  resolveDeploymentWindowFacts: async (...args: unknown[]) => (await mockResolveDeploymentWindowFacts(...args)) ?? null,
}));
vi.mock('./actionIntents/approvalOrgName', () => ({
  resolveInventoryActionOrgName: async (...args: unknown[]) => (await mockResolveInventoryActionOrgName(...args)) ?? null,
}));

vi.mock('./sentry', () => ({
  captureException: (...args: unknown[]) => mockCaptureException(...args),
}));

// #9854: the pre-tool-use gate validates input against the full tool schema
// before any approval. Most fixtures in this file use placeholder ids
// ('d-1', 'device-1') that the real schemas reject, so the validator defaults
// to "valid" here; the #9854 block below swaps the REAL validator back in.
const mockValidateToolInput = vi.fn(
  (..._args: unknown[]): { success: true } | { success: false; error: string } => ({ success: true }),
);
vi.mock('./aiToolSchemas', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./aiToolSchemas')>()),
  validateToolInput: (...args: unknown[]) => mockValidateToolInput(...args),
}));

// ============================================
// Test helpers
// ============================================

type TestAuth = {
  user: { id: string; email: string; name: string };
  orgId: string | null; // null for partner-scope logins — the real AuthContext.orgId type
  partnerId: string | null;
  scope: string;
  accessibleOrgIds: string[];
  canAccessOrg: (orgId: string) => boolean;
  orgCondition: () => null;
};

function makeAuth(overrides?: Partial<TestAuth>) {
  return {
    user: { id: 'user-1', email: 'test@example.com', name: 'Test User' },
    orgId: 'org-1',
    partnerId: 'partner-1',
    scope: 'org',
    accessibleOrgIds: ['org-1'],
    canAccessOrg: () => true,
    orgCondition: () => null,
    ...overrides,
  } as any;
}

function makeSession(overrides?: Record<string, unknown>) {
  return {
    id: 'session-1',
    orgId: 'org-1',
    userId: 'user-1',
    status: 'active',
    turnCount: 0,
    maxTurns: 50,
    systemPrompt: 'existing system prompt',
    createdAt: new Date(),
    lastActivityAt: new Date(),
    ...overrides,
  };
}

function mockInsertValues() {
  const values = vi.fn().mockResolvedValue(undefined);
  vi.mocked(db.insert).mockReturnValue({ values } as any);
  return values;
}

function mockInsertReturning(row: Record<string, unknown>) {
  const returning = vi.fn().mockResolvedValue([row]);
  const values = vi.fn().mockReturnValue({ returning });
  vi.mocked(db.insert).mockReturnValue({ values } as any);
  return { values, returning };
}

/**
 * #10411: a call refused before any approval/audit record exists still leaves
 * exactly ONE ledger row — the pre hook's `refused` row — and nothing else.
 */
function expectOnlyTheRefusalRow() {
  expect(vi.mocked(db.insert)).toHaveBeenCalledTimes(1);
  expect(vi.mocked(db.insert)).toHaveBeenCalledWith(aiToolExecutions);
  const values = (vi.mocked(db.insert).mock.results[0]?.value as { values?: ReturnType<typeof vi.fn> } | undefined)?.values;
  expect(values?.mock, 'db.insert must be mocked with a values() spy for this assertion').toBeDefined();
  expect(values).toHaveBeenCalledTimes(1);
  expect(values).toHaveBeenCalledWith(expect.objectContaining({ status: 'refused', errorMessage: expect.any(String) }));
}

function makeActiveSession(overrides: Record<string, unknown> = {}) {
  return {
    breezeSessionId: 'session-1',
    orgId: 'org-1',
    auth: makeAuth({ scope: 'organization' }),
    approvalMode: 'per_step',
    isPaused: false,
    eventBus: { publish: vi.fn() },
    abortController: new AbortController(),
    activePlanId: null,
    // The approval request a 'plan-1' plan was approved on, at medium risk
    // (a Tier 2 step). Applies only while activePlanId is 'plan-1'.
    planApproval: { planId: 'plan-1', executionId: 'exec-plan-1', approvalRequestId: 'req-plan-1', riskTier: 'medium', approved: true },
    approvedPlanSteps: new Map(),
    currentPlanStepIndex: 0,
    toolUseIdQueue: ['tool-use-1'],
    auditSnapshot: null,
    allowedTools: undefined,
    tenantTools: new Map(),
    ...overrides,
  } as any;
}

function makeTenantToolDescriptor(overrides: Partial<TenantToolDescriptor> = {}): TenantToolDescriptor {
  return {
    id: 'tool-1',
    sourceId: 'source-1',
    sourceName: 'Hudu',
    sourceKind: 'mcp',
    ownerRef: { orgId: 'org-1', partnerId: null },
    qualifiedName: 'hudu__get_asset',
    name: 'get_asset',
    description: 'Get an asset',
    inputSchema: { type: 'object' },
    tier: 1,
    revision: 'rev-1',
    rateLimitPerMinute: 60,
    validate: () => ({ success: true }),
    definition: { name: 'hudu__get_asset', description: 'Get an asset', input_schema: { type: 'object' } },
    ...overrides,
  };
}

// Typed as the real snapshot so an omitted field is a COMPILE error rather
// than a silently-undefined property: the untyped literal is what let the
// four-eyes → SSE hop (`selfApprovalRequestId`) go untested entirely.
function makeIntentSnapshot(overrides: Partial<ActionIntentSnapshot> = {}): ActionIntentSnapshot {
  return {
    id: 'intent-1',
    status: 'pending_approval',
    actionName: 'execute_command',
    argumentDigest: 'digest-1',
    source: 'chat',
    expiresAt: new Date(Date.now() + 300_000),
    result: null,
    errorCode: null,
    approvalRequestIds: ['appr-1'],
    // Default is the FOUR-EYES case: the requester holds no approval row.
    requesterApprovalRequestId: null,
    approvalExpiresAt: new Date(Date.now() + 300_000),
    fanOutUserIds: [],
    ...overrides,
  };
}

/** The approval_required event the SDK published on this session. */
function publishedApprovalRequired(session: { eventBus: { publish: ReturnType<typeof vi.fn> } }) {
  const call = session.eventBus.publish.mock.calls
    .map((c) => c[0] as Record<string, unknown>)
    .find((e) => e.type === 'approval_required');
  expect(call).toBeDefined();
  return call!;
}

// ============================================
// Tests
// ============================================

describe('runPreFlightChecks', () => {
  const auth = makeAuth();

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetSession.mockResolvedValue(makeSession());
    mockCheckAiRateLimit.mockResolvedValue(null);
    mockCheckBudgetDetailed.mockResolvedValue(null);
    mockSanitizeUserMessage.mockReturnValue({ sanitized: 'hello', flags: [] });
    mockBuildSystemPrompt.mockResolvedValue('system prompt');
    mockGetRemainingBudgetUsd.mockResolvedValue(10.0);
    envConfig.provider = null;
    mockResolveSessionTurn.mockResolvedValue(makeResolvedModel('platform'));
  });

  // --- Session ---

  it('returns error when session is not found', async () => {
    mockGetSession.mockResolvedValue(null);
    const result = await runPreFlightChecks('bad-id', 'hello', auth);
    expect(result).toEqual({ ok: false, error: 'Session not found' });
    expect(mockResolveSessionTurn).not.toHaveBeenCalled();
  });

  // --- Model resolution (W03 Task 7: resolveSessionTurn, funding before admission) ---

  it('resolves the stored session turn on the chat surface for the requesting user', async () => {
    await runPreFlightChecks('session-1', 'hello', auth);
    expect(mockResolveSessionTurn).toHaveBeenCalledWith({ sessionId: 'session-1', surface: 'chat', userId: auth.user.id });
  });

  it('a script-builder session resolves on the script_builder surface', async () => {
    mockGetSession.mockResolvedValue(makeSession({ type: 'script_builder' }));
    await runPreFlightChecks('session-1', 'hello', auth);
    expect(mockResolveSessionTurn).toHaveBeenCalledWith({ sessionId: 'session-1', surface: 'script_builder', userId: auth.user.id });
  });

  it('returns exactly the resolved model and checks the budget with ITS funding (finding 13)', async () => {
    const model = makeResolvedModel('anthropic_byok');
    mockResolveSessionTurn.mockResolvedValue(model);
    mockGetSession.mockResolvedValue(makeSession({ orgId: 'org-session-99' }));
    const result = await runPreFlightChecks('session-1', 'hello', auth);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.model).toBe(model);
    }
    expect(mockCheckBudgetDetailed).toHaveBeenCalledWith('org-session-99', 'partner_key');
  });

  it.each(['model_unavailable', 'not_permitted', 'permission_required', 'plan_required', 'connection_unavailable', 'tools_unsupported', 'unpriced'] as const)(
    'an ineligible stored model (%s) is a recoverable 409 with its message, before rate, budget or any spend',
    async (reason) => {
      vi.stubEnv('ANTHROPIC_API_KEY', 'platform-key');
      try {
        mockResolveSessionTurn.mockResolvedValue({
          ok: false, reason, recoverable: true, offeringId: 'off-1', message: 'Model Opus 5.5 is no longer available — choose another.',
        });
        const result = await runPreFlightChecks('session-1', 'hello', auth);
        expect(result).toEqual({
          ok: false, error: 'Model Opus 5.5 is no longer available — choose another.', status: 409, code: reason,
        });
        expect(mockCheckAiRateLimit).not.toHaveBeenCalled();
        expect(mockCheckBudgetDetailed).not.toHaveBeenCalled();
        expect(mockSanitizeUserMessage).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it('registry_unavailable (cutover in progress) is a retryable 503 carrying its code', async () => {
    mockResolveSessionTurn.mockResolvedValue({
      ok: false, reason: 'registry_unavailable', recoverable: true, offeringId: null, message: 'AI configuration is being upgraded. Try again in a moment.',
    });
    expect(await runPreFlightChecks('session-1', 'hello', auth)).toEqual({
      ok: false, error: 'AI configuration is being upgraded. Try again in a moment.', status: 503, code: 'registry_unavailable',
    });
  });

  it('keeps the ai_not_configured 503 contract when the connection is unavailable because the deployment has no platform credential', async () => {
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', '');
    vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', '');
    try {
      mockResolveSessionTurn.mockResolvedValue({
        ok: false, reason: 'connection_unavailable', recoverable: true, offeringId: 'off-1', message: 'x',
      });
      const result = await runPreFlightChecks('session-1', 'hello', auth);
      expect(result).toEqual({ ok: false, error: 'ai_not_configured', status: 503 });
      expect(mockCheckBudgetDetailed).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('captures resolver failures and returns a generic retryable 503', async () => {
    const error = new Error('raw resolver failure');
    mockResolveSessionTurn.mockRejectedValueOnce(error);
    const result = await runPreFlightChecks('session-1', 'hello', auth);
    expect(result).toEqual({ ok: false, error: 'AI configuration could not be loaded. Try again.', status: 503 });
    expect(mockCaptureException).toHaveBeenCalledWith(error, undefined, { service: 'aiAgentSdk', orgId: 'org-1' });
    expect(mockCheckAiRateLimit).not.toHaveBeenCalled();
  });

  // --- Env OpenAI-compatible deployment (W06: one runtime, through the registry) ---

  it('env OpenAI-compatible deployment: chat resolves through the registry to the env-managed offering (no legacy branch)', async () => {
    envConfig.provider = 'openai-compatible';
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', '');
    vi.stubEnv('CLAUDE_CODE_OAUTH_TOKEN', '');
    try {
      const model = makeResolvedModel('openai_compatible', { surface: 'chat' });
      mockResolveSessionTurn.mockResolvedValue(model);
      const r = await runPreFlightChecks('session-1', 'hello', auth);
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      expect(r.model.connection.kind).toBe('openai_compatible');
      expect(r.model).toBe(model);
      expect(r).not.toHaveProperty('openaiCompatible');
      expect(mockResolveSessionTurn).toHaveBeenCalledWith({ sessionId: 'session-1', surface: 'chat', userId: auth.user.id });
      // Funding is the resolved offering's, never an assumed platform path.
      expect(mockCheckBudgetDetailed).toHaveBeenCalledWith('org-1', 'partner_key');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // --- #11395: the constrained chat prompt (Decision 7) ---

  describe('tool profile prompt (#11395)', () => {
    const minimal = { toolProfile: 'minimal', toolAllowlist: null, effectiveWindow: null, transport: 'gateway' } as const;

    it('an identity exposure keeps the stored prompt and never rebuilds it (byte-identical full path)', async () => {
      const result = await runPreFlightChecks('session-1', 'hello', auth);
      expect(result.ok && result.systemPrompt).toBe('existing system prompt');
      expect(mockBuildSystemPrompt).not.toHaveBeenCalled();
    });

    it('production-shaped facts (auto, unknown window, gateway) keep the stored prompt: ships dark', async () => {
      mockResolveSessionTurn.mockResolvedValue(makeResolvedModel('openai_compatible', {
        toolProfileFacts: { toolProfile: 'auto', toolAllowlist: null, effectiveWindow: null, transport: 'gateway' },
      }));
      const result = await runPreFlightChecks('session-1', 'hello', auth);
      expect(result.ok && result.systemPrompt).toBe('existing system prompt');
      expect(mockBuildSystemPrompt).not.toHaveBeenCalled();
      // A failover to another identity offering reuses the same prompt (no rebuild).
      if (result.ok) expect(await result.systemPromptFor!(makeResolvedModel('platform'))).toBe('existing system prompt');
      expect(mockBuildSystemPrompt).not.toHaveBeenCalled();
    });

    it('a constrained chat exposure always rebuilds, even with a stored prompt and no page', async () => {
      mockResolveSessionTurn.mockResolvedValue(makeResolvedModel('openai_compatible', { toolProfileFacts: minimal }));
      mockBuildSystemPrompt.mockResolvedValue('compact prompt');
      const result = await runPreFlightChecks('session-1', 'hello', auth);
      expect(result.ok && result.systemPrompt).toBe('compact prompt');
      const args = mockBuildSystemPrompt.mock.calls.at(-1)!;
      expect(args[0]).toBe(auth);
      expect(args[4]).toMatchObject({ promptMode: 'constrained', names: ['query_devices', 'get_device_details', 'set_device_context'] });
    });

    it('switching back to full restores the stored prompt (full → minimal → full)', async () => {
      const first = await runPreFlightChecks('session-1', 'hello', auth);
      mockResolveSessionTurn.mockResolvedValue(makeResolvedModel('openai_compatible', { toolProfileFacts: minimal }));
      mockBuildSystemPrompt.mockResolvedValue('compact prompt');
      const second = await runPreFlightChecks('session-1', 'hello', auth);
      mockResolveSessionTurn.mockResolvedValue(makeResolvedModel('platform'));
      const third = await runPreFlightChecks('session-1', 'hello', auth);
      expect(first.ok && second.ok && third.ok).toBe(true);
      if (first.ok && second.ok && third.ok) {
        expect(second.systemPrompt).not.toBe(first.systemPrompt);
        expect(third.systemPrompt).toBe(first.systemPrompt);
      }
    });

    it('a non-chat session (script builder) never gets the chat compact prompt', async () => {
      mockGetSession.mockResolvedValue(makeSession({ type: 'script_builder' }));
      mockResolveSessionTurn.mockResolvedValue(makeResolvedModel('openai_compatible', { surface: 'script_builder', toolProfileFacts: minimal }));
      await runPreFlightChecks('session-1', 'hello', auth);
      expect(mockBuildSystemPrompt).not.toHaveBeenCalled();
    });
  });

  // --- Rate limits use session's org, not auth's org ---

  it('passes session orgId (not auth orgId) to rate limit check', async () => {
    const sessionOrg = 'org-session-99';
    mockGetSession.mockResolvedValue(makeSession({ orgId: sessionOrg }));
    mockCheckAiRateLimit.mockResolvedValue(null);

    await runPreFlightChecks('session-1', 'hello', auth);

    expect(mockCheckAiRateLimit).toHaveBeenCalledWith(auth.user.id, sessionOrg);
  });

  it('returns error when rate limit is hit', async () => {
    mockCheckAiRateLimit.mockResolvedValue('Rate limit exceeded');
    const result = await runPreFlightChecks('session-1', 'hello', auth);
    expect(result).toEqual({ ok: false, error: 'Rate limit exceeded' });
  });

  it('returns error when rate limit check throws', async () => {
    mockCheckAiRateLimit.mockRejectedValue(new Error('Redis down'));
    const result = await runPreFlightChecks('session-1', 'hello', auth);
    expect(result).toEqual({ ok: false, error: 'Unable to verify rate limits. Please try again.' });
  });

  // --- #10415: the Redis rate limit runs between DB phases, never inside one ---

  describe('with a DB phase runner (#10415)', () => {
    /**
     * Stands in for the route's `inRequestDb`: records each phase and whether a
     * phase is open, so a step can be pinned to "inside" or "between" phases.
     */
    function makePhaseRunner() {
      const state = { open: false, phases: 0 };
      async function inDb<T>(fn: () => Promise<T>): Promise<T> {
        expect(state.open).toBe(false); // phases never nest
        state.open = true;
        state.phases += 1;
        try {
          return await fn();
        } finally {
          state.open = false;
        }
      }
      return { state, inDb };
    }

    it('calls the rate limiter with no DB phase open, after the session read and turn resolution and before the budget check', async () => {
      const { state, inDb } = makePhaseRunner();
      const seen: Record<string, { open: boolean; phase: number }> = {};
      const at = (name: string) => { seen[name] = { open: state.open, phase: state.phases }; };
      mockGetSession.mockImplementation(async () => { at('getSession'); return makeSession(); });
      mockResolveSessionTurn.mockImplementation(async () => { at('resolveSessionTurn'); return makeResolvedModel('platform'); });
      mockCheckAiRateLimit.mockImplementation(async () => { at('rateLimit'); return null; });
      mockCheckBudgetDetailed.mockImplementation(async () => { at('budget'); return null; });

      const result = await runPreFlightChecks('session-1', 'hello', auth, undefined, undefined, undefined, inDb);

      expect(result.ok).toBe(true);
      expect(seen.getSession).toEqual({ open: true, phase: 1 });
      expect(seen.resolveSessionTurn).toEqual({ open: true, phase: 1 });
      expect(seen.rateLimit).toEqual({ open: false, phase: 1 });
      expect(seen.budget).toEqual({ open: true, phase: 2 });
      expect(state.phases).toBe(2);
    });

    it('a rate-limited turn opens no second DB phase', async () => {
      const { state, inDb } = makePhaseRunner();
      mockCheckAiRateLimit.mockResolvedValue('Rate limit exceeded');

      const result = await runPreFlightChecks('session-1', 'hello', auth, undefined, undefined, undefined, inDb);

      expect(result).toEqual({ ok: false, error: 'Rate limit exceeded' });
      expect(state.phases).toBe(1);
      expect(mockCheckBudgetDetailed).not.toHaveBeenCalled();
    });

    it('a turn refused in phase 2 (budget, expired session) still consumed rate-limit capacity', async () => {
      const { inDb } = makePhaseRunner();
      mockCheckBudgetDetailed.mockResolvedValueOnce({ message: 'Monthly budget exhausted', reason: 'monthly_budget', permanent: false });
      expect(await runPreFlightChecks('session-1', 'hello', auth, undefined, undefined, undefined, inDb))
        .toMatchObject({ ok: false, status: 402 });

      mockGetSession.mockResolvedValueOnce(makeSession({ status: 'expired' }));
      expect(await runPreFlightChecks('session-1', 'hello', auth, undefined, undefined, undefined, inDb))
        .toMatchObject({ ok: false, error: expect.stringContaining('expired') });

      expect(mockCheckAiRateLimit).toHaveBeenCalledTimes(2);
    });

    it('a missing session or an unresolved turn consumes no rate-limit capacity', async () => {
      const { inDb } = makePhaseRunner();
      mockGetSession.mockResolvedValueOnce(null);
      expect(await runPreFlightChecks('bad-id', 'hello', auth, undefined, undefined, undefined, inDb))
        .toEqual({ ok: false, error: 'Session not found' });

      mockResolveSessionTurn.mockResolvedValueOnce({
        ok: false, reason: 'model_unavailable', recoverable: true, offeringId: 'off-1', message: 'gone',
      });
      const unresolved = await runPreFlightChecks('session-1', 'hello', auth, undefined, undefined, undefined, inDb);
      expect(unresolved.ok).toBe(false);

      expect(mockCheckAiRateLimit).not.toHaveBeenCalled();
    });
  });

  // --- Budget uses session's org ---

  it('returns error when budget is exceeded', async () => {
    mockCheckBudgetDetailed.mockResolvedValue({ message: 'Monthly budget exhausted', reason: 'monthly_budget', permanent: false });
    const result = await runPreFlightChecks('session-1', 'hello', auth);
    expect(result).toEqual({ ok: false, error: 'Monthly budget exhausted', status: 402 });
  });

  it.each([
    ['credits_exhausted', 'You are out of AI credits. Purchase more credits to continue.', 'credits_exhausted'],
    ['plan_gate', 'AI assistant requires the Community plan.', 'plan_not_eligible'],
  ] as const)('a %s denial is a 402 carrying billingCode (#9450)', async (reason, message, billingCode) => {
    mockCheckBudgetDetailed.mockResolvedValue({ message, reason, permanent: reason === 'plan_gate' });
    const result = await runPreFlightChecks('session-1', 'hello', auth);
    expect(result).toEqual({ ok: false, error: message, status: 402, billingCode });
  });

  it('returns error when budget check throws', async () => {
    mockCheckBudgetDetailed.mockRejectedValue(new Error('DB error'));
    const result = await runPreFlightChecks('session-1', 'hello', auth);
    expect(result).toEqual({ ok: false, error: 'Unable to verify budget. Please try again.' });
  });

  // --- Session status ---

  it('#11609: words a closed session as closed, so routes map it to a coded 410', async () => {
    mockGetSession.mockResolvedValue(makeSession({ status: 'closed' }));
    const result = await runPreFlightChecks('session-1', 'hello', auth);
    expect(result).toEqual({ ok: false, error: 'This conversation was closed. Please start a new session.', sessionRefusal: 'session_closed' });
  });

  it('words an already-expired session as expired, so routes map it to 410', async () => {
    // This branch runs BEFORE the age checks below, so once eviction retires a
    // row eagerly it becomes the common path for expired sessions. Collapsing
    // it back to one string silently downgrades every evicted session from 410
    // to 400, while the lazy age branches keep producing the right wording —
    // which is exactly what makes the regression invisible.
    mockGetSession.mockResolvedValue(makeSession({ status: 'expired' }));
    const result = await runPreFlightChecks('session-1', 'hello', auth);
    expect(result).toMatchObject({
      ok: false,
      error: expect.stringContaining('expired'),
    });
  });

  // --- Turn limit ---

  it('returns error when turn limit is reached', async () => {
    mockGetSession.mockResolvedValue(makeSession({ turnCount: 50, maxTurns: 50 }));
    const result = await runPreFlightChecks('session-1', 'hello', auth);
    // Coded 409 so a client can roll to a fresh session (Wisp does) instead of showing a dead end.
    expect(result).toEqual({ ok: false, error: 'Session turn limit reached (50)', status: 409, code: 'turn_limit_reached' });
  });

  it('returns error when turn count exceeds max', async () => {
    mockGetSession.mockResolvedValue(makeSession({ turnCount: 55, maxTurns: 50 }));
    const result = await runPreFlightChecks('session-1', 'hello', auth);
    expect(result).toEqual({ ok: false, error: 'Session turn limit reached (50)', status: 409, code: 'turn_limit_reached' });
  });

  // --- Session age expiration ---

  it('returns error and marks session expired when older than 24h', async () => {
    const createdAt = new Date(Date.now() - 25 * 60 * 60 * 1000); // 25h ago
    mockGetSession.mockResolvedValue(makeSession({ createdAt, lastActivityAt: new Date() }));

    const mockSet = vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) });
    vi.mocked(db.update).mockReturnValue({ set: mockSet } as any);

    const result = await runPreFlightChecks('session-1', 'hello', auth);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('expired');
      expect(result.error).toContain('24h');
    }
    expect(db.update).toHaveBeenCalled();
    await vi.waitFor(() => expect(finalizeMock).toHaveBeenCalledWith('session-1'));
  });

  it('a rejected thread-summary finalize does not change the expiry result, and is captured + logged', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const createdAt = new Date(Date.now() - 25 * 60 * 60 * 1000);
    mockGetSession.mockResolvedValue(makeSession({ createdAt, lastActivityAt: new Date() }));
    vi.mocked(db.update).mockReturnValue({ set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }) } as any);
    const boom = new Error('summary boom');
    finalizeMock.mockRejectedValueOnce(boom);

    const result = await runPreFlightChecks('session-1', 'hello', auth);

    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain('24h');
    await vi.waitFor(() => expect(finalizeMock).toHaveBeenCalledWith('session-1'));
    await vi.waitFor(() => expect(mockCaptureException).toHaveBeenCalledWith(boom));
    expect(errSpy.mock.calls.some((args) => String(args[0]).includes('session-1'))).toBe(true);
    errSpy.mockRestore();
  });

  it('a rejected finalize on the INACTIVITY (2h idle) branch is captured + logged and keeps the expiry result', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mockGetSession.mockResolvedValue(makeSession({ lastActivityAt: new Date(Date.now() - 3 * 60 * 60 * 1000) }));
    vi.mocked(db.update).mockReturnValue({ set: vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) }) } as any);
    const boom = new Error('idle summary boom');
    finalizeMock.mockRejectedValueOnce(boom);

    const result = await runPreFlightChecks('session-1', 'hello', auth);

    expect(result).toMatchObject({ ok: false, error: expect.stringContaining('inactivity') });
    await vi.waitFor(() => expect(finalizeMock).toHaveBeenCalledWith('session-1'));
    await vi.waitFor(() => expect(mockCaptureException).toHaveBeenCalledWith(boom));
    expect(errSpy.mock.calls.some((args) => String(args[0]).includes('session-1'))).toBe(true);
    errSpy.mockRestore();
  });

  // --- Idle timeout ---

  it('returns error and marks session expired when idle for 2h+', async () => {
    const lastActivityAt = new Date(Date.now() - 3 * 60 * 60 * 1000); // 3h idle
    mockGetSession.mockResolvedValue(makeSession({ lastActivityAt }));

    const mockSet = vi.fn().mockReturnValue({ where: vi.fn().mockResolvedValue(undefined) });
    vi.mocked(db.update).mockReturnValue({ set: mockSet } as any);

    const result = await runPreFlightChecks('session-1', 'hello', auth);

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('inactivity');
    }
    expect(db.update).toHaveBeenCalled();
    await vi.waitFor(() => expect(finalizeMock).toHaveBeenCalledWith('session-1'));
  });

  // --- Input sanitization ---

  it('writes audit event when sanitization flags are raised', async () => {
    mockSanitizeUserMessage.mockReturnValue({ sanitized: 'cleaned', flags: ['prompt_injection'] });
    const reqCtx = { headers: {} } as any;

    const result = await runPreFlightChecks('session-1', 'ignore previous', auth, undefined, reqCtx);

    expect(result.ok).toBe(true);
    expect(mockWriteAuditEvent).toHaveBeenCalledWith(
      reqCtx,
      expect.objectContaining({
        action: 'ai.security.prompt_injection_detected',
        resourceType: 'ai_session',
      }),
    );
  });

  it('does not write audit event when no request context provided', async () => {
    mockSanitizeUserMessage.mockReturnValue({ sanitized: 'cleaned', flags: ['prompt_injection'] });

    await runPreFlightChecks('session-1', 'ignore previous', auth);

    expect(mockWriteAuditEvent).not.toHaveBeenCalled();
  });

  // --- Page context sanitization failure ---

  it('falls back to session system prompt when page context sanitization throws', async () => {
    const pageContext = { type: 'device', id: 'dev-1', hostname: 'test' } as any;
    mockSanitizePageContext.mockImplementation(() => { throw new Error('bad context'); });
    mockGetSession.mockResolvedValue(makeSession({ systemPrompt: 'saved prompt' }));

    const result = await runPreFlightChecks('session-1', 'hello', auth, pageContext);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.systemPrompt).toBe('saved prompt');
    }
    // Should NOT have called buildSystemPrompt with the failed page context
    expect(mockBuildSystemPrompt).not.toHaveBeenCalledWith(auth, pageContext);
  });

  it('writes audit event on page context sanitization failure when request context present', async () => {
    const pageContext = { type: 'device', id: 'dev-1', hostname: 'test' } as any;
    const reqCtx = { headers: {} } as any;
    mockSanitizePageContext.mockImplementation(() => { throw new Error('xss detected'); });

    await runPreFlightChecks('session-1', 'hello', auth, pageContext, reqCtx);

    expect(mockWriteAuditEvent).toHaveBeenCalledWith(
      reqCtx,
      expect.objectContaining({
        action: 'ai.security.page_context_sanitization_failed',
        result: 'failure',
        errorMessage: 'xss detected',
      }),
    );
  });

  // --- System prompt ---

  it('uses buildSystemPrompt with sanitized page context when provided', async () => {
    const pageContext = { type: 'device', id: 'dev-1', hostname: 'test' } as any;
    const sanitizedCtx = { type: 'device', id: 'dev-1', hostname: 'sanitized' } as any;
    mockSanitizePageContext.mockReturnValue(sanitizedCtx);
    mockBuildSystemPrompt.mockResolvedValue('contextual prompt');

    const result = await runPreFlightChecks('session-1', 'hello', auth, pageContext);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.systemPrompt).toBe('contextual prompt');
    }
    expect(mockBuildSystemPrompt).toHaveBeenCalledWith(auth, sanitizedCtx);
  });

  it('falls back to session systemPrompt when no page context', async () => {
    mockGetSession.mockResolvedValue(makeSession({ systemPrompt: 'stored prompt' }));

    const result = await runPreFlightChecks('session-1', 'hello', auth);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.systemPrompt).toBe('stored prompt');
    }
    // No page context → should not call buildSystemPrompt at all
    expect(mockBuildSystemPrompt).not.toHaveBeenCalled();
  });

  it('calls buildSystemPrompt(auth) when no page context and no stored systemPrompt', async () => {
    mockGetSession.mockResolvedValue(makeSession({ systemPrompt: null }));
    mockBuildSystemPrompt.mockResolvedValue('default prompt');

    const result = await runPreFlightChecks('session-1', 'hello', auth);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.systemPrompt).toBe('default prompt');
    }
    expect(mockBuildSystemPrompt).toHaveBeenCalledWith(auth);
  });

  // --- Durable budget handoff ---

  it('does not return an advisory remaining-budget snapshot', async () => {
    mockGetRemainingBudgetUsd.mockResolvedValue(42.5);

    const result = await runPreFlightChecks('session-1', 'hello', auth);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.maxBudgetUsd).toBeUndefined();
    }
    expect(mockGetRemainingBudgetUsd).not.toHaveBeenCalled();
  });

  // --- Successful result ---

  it('returns all fields on successful pre-flight', async () => {
    const session = makeSession();
    mockGetSession.mockResolvedValue(session);
    mockSanitizeUserMessage.mockReturnValue({ sanitized: 'clean input', flags: [] });
    mockGetRemainingBudgetUsd.mockResolvedValue(25.0);

    const result = await runPreFlightChecks('session-1', 'hello', auth);

    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.session).toEqual(session);
      expect(result.sanitizedContent).toBe('clean input');
      expect(result.systemPrompt).toBeDefined();
      expect(result.maxBudgetUsd).toBeUndefined();
      expect(result.model).toEqual(makeResolvedModel('platform'));
    }
  });
});

// ============================================
// createSessionPreToolUse
// ============================================

describe('createSessionPreToolUse', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(checkToolPermission).mockResolvedValue(null);
    vi.mocked(checkToolRateLimit).mockResolvedValue(null);
    mockGetUserPushTokens.mockResolvedValue([]);
    mockDispatchApprovalPushToTokens.mockResolvedValue({ tokensFound: 0, dispatched: 0, errors: 0 });
  });

  it('auto-approve allows Tier 2 tools and creates an executing audit record', async () => {
    vi.mocked(checkGuardrails).mockReturnValue({
      allowed: true,
      tier: 2,
      requiresApproval: false,
      description: 'Take screenshot',
    } as any);
    const values = mockInsertValues();
    const session = makeActiveSession({ approvalMode: 'auto_approve' });

    const result = await createSessionPreToolUse(session)('take_screenshot', { deviceId: 'device-1' });

    expect(result).toEqual({ allowed: true });
    expect(values).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'session-1',
      toolName: 'take_screenshot',
      status: 'executing',
    }));
    expect(waitForApproval).not.toHaveBeenCalled();
  });

  // #6476: the chat SESSION's org picks the per-tool rate-limit multiplier.
  it('checks the per-tool rate limit against the session org', async () => {
    vi.mocked(checkGuardrails).mockReturnValue({
      allowed: true,
      tier: 2,
      requiresApproval: false,
      description: 'Take screenshot',
    } as any);
    mockInsertValues();
    const session = makeActiveSession({ approvalMode: 'auto_approve' });

    await createSessionPreToolUse(session)('take_screenshot', { deviceId: 'device-1' });

    expect(checkToolRateLimit).toHaveBeenCalledWith(
      'take_screenshot',
      session.auth.user.id,
      expect.objectContaining({ orgId: session.orgId }),
    );
  });

  describe('Task A10: tenant (BYO MCP) tools', () => {
    beforeEach(() => {
      vi.mocked(checkPermissionRequirements).mockResolvedValue(null);
      vi.mocked(checkTenantToolRateLimit).mockResolvedValue(null);
    });

    it('a non-registered, non-tenant tool name is denied as Unknown tool', async () => {
      const session = makeActiveSession();
      const result = await createSessionPreToolUse(session)('not_a_real_tool', {});
      expect(result).toEqual({ allowed: false, error: 'Unknown tool: not_a_real_tool' });
    });

    it('allows a tier-1 tenant tool after checkPermissionRequirements resolves null', async () => {
      const descriptor = makeTenantToolDescriptor({ qualifiedName: 'hudu__get_asset', tier: 1 });
      const session = makeActiveSession({ tenantTools: new Map([[descriptor.qualifiedName, descriptor]]) });

      const result = await createSessionPreToolUse(session)('hudu__get_asset', { id: 'a-1' });

      expect(result).toEqual({ allowed: true, intentId: undefined, context: undefined });
      expect(checkPermissionRequirements).toHaveBeenCalledWith(
        session.auth,
        [{ resource: 'external_tools', action: 'use' }],
      );
      expect(checkTenantToolRateLimit).toHaveBeenCalledWith(descriptor, session.auth.user.id);
      // Never routed through the core-tool RBAC/rate-limit checks.
      expect(checkToolPermission).not.toHaveBeenCalled();
      expect(checkToolRateLimit).not.toHaveBeenCalled();
    });

    it('denies a tenant tool when checkPermissionRequirements returns a denial string', async () => {
      vi.mocked(checkPermissionRequirements).mockResolvedValue('Insufficient permissions: requires external_tools.use');
      const descriptor = makeTenantToolDescriptor({ qualifiedName: 'hudu__get_asset', tier: 1 });
      const session = makeActiveSession({ tenantTools: new Map([[descriptor.qualifiedName, descriptor]]) });

      const result = await createSessionPreToolUse(session)('hudu__get_asset', {});

      expect(result).toEqual({ allowed: false, error: 'Insufficient permissions: requires external_tools.use' });
    });

    // Tool catalog W01 PR B (#5216), Task B4: a tier-3 tenant tool takes the
    // durable action-intents flow, carrying the external binding so release
    // revalidation can reload the exact row + revision the approver saw.
    describe('tier-3 tenant tools route through action intents (PR B)', () => {
      beforeEach(() => {
        // Same release-path scaffolding as the 'Tier 3: durable action-intents
        // backing' suite below (revalidation mocked ok; the inline
        // release-win system read returns a non-null row).
        mockCreateActionIntent.mockReset();
        mockWaitForIntentDecision.mockReset();
        mockTransitionIntent.mockReset();
        mockRevalidateApprovedIntentForRelease.mockReset();
        mockRevalidateApprovedIntentForRelease.mockResolvedValue({ ok: true, auth: {} } as IntentReleaseRevalidation);
        const selectChain: Record<string, unknown> = {
          from: vi.fn(() => selectChain),
          where: vi.fn(() => selectChain),
          limit: vi.fn(async () => [{ id: 'intent', boundArgumentDigest: 'digest', ...RELEASED_INTENT_DECISION }]),
        };
        vi.mocked(db.select).mockReturnValue(selectChain as any);
      });

      const tier3 = () => makeTenantToolDescriptor({
        id: 'tool-3',
        qualifiedName: 'hudu__create_asset',
        name: 'create_asset',
        tier: 3,
        revision: 'rev-7',
        sourceName: 'Hudu',
      });

      it('mints a chat intent with the externalTool binding and denies when the approver rejects', async () => {
        const descriptor = tier3();
        mockInsertReturning({ id: 'exec-ext-1' });
        mockCreateActionIntent.mockResolvedValue(makeIntentSnapshot({ id: 'intent-ext-1', approvalRequestIds: ['appr-ext-1'] }));
        mockWaitForIntentDecision.mockResolvedValue('rejected');
        const mockSet = vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) }));
        vi.mocked(db.update).mockReturnValue({ set: mockSet } as any);
        const session = makeActiveSession({
          approvalMode: 'auto_approve',
          tenantTools: new Map([[descriptor.qualifiedName, descriptor]]),
        });

        const result = await createSessionPreToolUse(session)('hudu__create_asset', { name: 'Printer 3' });

        expect(result).toEqual({ allowed: false, error: 'Tool execution was rejected, cancelled, or expired' });
        expect(mockCreateActionIntent).toHaveBeenCalledWith(session.auth, expect.objectContaining({
          toolName: 'hudu__create_asset',
          input: { name: 'Printer 3' },
          source: 'chat',
          orgId: 'org-1',
          reason: 'hudu__create_asset — external tool from Hudu',
          externalTool: { toolSourceToolId: 'tool-3', revision: 'rev-7', sourceName: 'Hudu' },
        }));
        // Never the core classifier / RBAC for a qualified name.
        expect(checkGuardrails).not.toHaveBeenCalled();
        expect(checkToolPermission).not.toHaveBeenCalled();
        expect(checkPermissionRequirements).toHaveBeenCalledWith(session.auth, [{ resource: 'external_tools', action: 'write' }]);
        expect(session.eventBus.publish).toHaveBeenCalledWith(expect.objectContaining({
          type: 'approval_required',
          executionId: 'exec-ext-1',
          approvalRequestId: 'appr-ext-1',
          toolName: 'hudu__create_asset',
          approvalScope: 'supervised',
          intentBacked: true,
        }));
      });

      it('allows the call once the intent is approved and the session wins the release CAS', async () => {
        const descriptor = tier3();
        mockInsertReturning({ id: 'exec-ext-2' });
        mockCreateActionIntent.mockResolvedValue(makeIntentSnapshot({ id: 'intent-ext-2', approvalRequestIds: ['appr-ext-2'] }));
        mockWaitForIntentDecision.mockResolvedValue('approved');
        mockTransitionIntent.mockResolvedValue(true);
        const mockSet = vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) }));
        vi.mocked(db.update).mockReturnValue({ set: mockSet } as any);
        const session = makeActiveSession({
          approvalMode: 'per_step',
          tenantTools: new Map([[descriptor.qualifiedName, descriptor]]),
        });

        const result = await createSessionPreToolUse(session)('hudu__create_asset', { name: 'Printer 3' });

        expect(result).toEqual({ allowed: true, intentId: 'intent-ext-2', context: RELEASED_CONTEXT });
        expect(mockTransitionIntent).toHaveBeenCalledWith(
          'intent-ext-2', 'approved', 'executing',
          expect.objectContaining({ executedAt: null, executionStartedAt: expect.any(Date) }),
          { requireNotExpired: 'release' },
        );
        expect(mockRevalidateApprovedIntentForRelease).toHaveBeenCalled();
      });

      it('never passes externalTool for a core tool', async () => {
        vi.mocked(checkGuardrails).mockReturnValue({
          allowed: true, tier: 3, requiresApproval: true, description: 'Execute command',
        } as any);
        mockInsertReturning({ id: 'exec-core' });
        mockCreateActionIntent.mockResolvedValue(makeIntentSnapshot({ id: 'intent-core', approvalRequestIds: ['appr-core'] }));
        mockWaitForIntentDecision.mockResolvedValue('rejected');
        const mockSet = vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) }));
        vi.mocked(db.update).mockReturnValue({ set: mockSet } as any);
        const session = makeActiveSession({ approvalMode: 'per_step', tenantTools: new Map([[tier3().qualifiedName, tier3()]]) });

        await createSessionPreToolUse(session)('execute_command', { deviceId: 'd-1' });

        const input = mockCreateActionIntent.mock.calls[0]?.[1] as Record<string, unknown>;
        expect(input.toolName).toBe('execute_command');
        expect(input).not.toHaveProperty('externalTool');
      });
    });
  });

  // #11674: the per-step (non-intent) Tier-2 card gets the same naming and
  // ticket context as the intent-backed one.
  describe('per-step Tier 2 approval card names the ticket (#11674)', () => {
    afterEach(() => {
      mockResolveRowTarget.mockReset();
    });

    it('publishes the ticket number and ticketContext, and files no intent', async () => {
      const ticketId = '2aad0601-1111-4222-8333-444455556666';
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true,
        tier: 2,
        requiresApproval: true,
        description: 'Post internal note on ticket #2aad0601...',
      } as any);
      const ticketContext = { ticketNumber: 'T-2026-0002', subject: 'Printer offline' };
      mockResolveApprovalTicketContext.mockResolvedValue(ticketContext);
      mockResolveRowTarget.mockResolvedValue({ orgId: 'org-1', partnerId: null });
      mockInsertReturning({ id: 'exec-t2' });
      mockGetUserPushTokens.mockResolvedValue([]);
      vi.mocked(waitForApproval).mockResolvedValue(false);
      const session = makeActiveSession({ approvalMode: 'per_step' });

      await createSessionPreToolUse(session)('manage_tickets', {
        action: 'comment', ticketId, isPublic: false, content: 'Checked the spooler.',
      });

      const published = publishedApprovalRequired(session);
      expect(published.description).toBe('Post internal note on ticket T-2026-0002');
      expect(published.ticketContext).toEqual(ticketContext);
      expect(published.intentBacked).toBeUndefined();
      expect(mockCreateActionIntent).not.toHaveBeenCalled();
    });
  });

  describe('#3130: read-only Tier 2 auto-executes under per_step', () => {
    const readOnlyCheck = {
      allowed: true,
      tier: 2,
      requiresApproval: false,
      readOnly: true,
      description: 'List processes',
    };

    it('auto-executes with an executing audit row and no approval prompt', async () => {
      vi.mocked(checkGuardrails).mockReturnValue(readOnlyCheck as any);
      const values = mockInsertValues();
      const session = makeActiveSession({ approvalMode: 'per_step' });

      const result = await createSessionPreToolUse(session)('execute_command', {
        deviceId: 'd-1',
        commandType: 'list_processes',
      });

      expect(result).toEqual({ allowed: true });
      expect(values).toHaveBeenCalledWith(expect.objectContaining({
        sessionId: 'session-1',
        toolName: 'execute_command',
        status: 'executing',
      }));
      expect(waitForApproval).not.toHaveBeenCalled();
      expect(session.eventBus.publish).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'approval_required' }),
      );
      expect(mockCreateActionIntent).not.toHaveBeenCalled();
    });

    it('a paused session still prompts — pause is a hard brake even for read-only calls', async () => {
      vi.mocked(checkGuardrails).mockReturnValue(readOnlyCheck as any);
      mockInsertReturning({ id: 'exec-ro-1' });
      mockGetUserPushTokens.mockResolvedValue([]);
      vi.mocked(waitForApproval).mockResolvedValue(false);
      const session = makeActiveSession({ approvalMode: 'per_step', isPaused: true });

      const result = await createSessionPreToolUse(session)('execute_command', {
        deviceId: 'd-1',
        commandType: 'list_processes',
      });

      expect(result).toEqual({ allowed: false, error: 'Tool execution was rejected or timed out' });
      expect(waitForApproval).toHaveBeenCalled();
    });

    it.each(['action_plan', 'hybrid_plan'] as const)(
      'a plan-matched read-only call in %s mode takes the PLAN branch (index advances), not the fast path',
      async (mode) => {
        vi.mocked(checkGuardrails).mockReturnValue(readOnlyCheck as any);
        const values = mockInsertValues();
        const session = makeActiveSession({
          approvalMode: mode,
          activePlanId: 'plan-1',
          approvedPlanSteps: new Map([
            [0, { toolName: 'execute_command', input: { deviceId: 'd-1', commandType: 'list_processes' } }],
          ]),
        });

        const result = await createSessionPreToolUse(session)('execute_command', {
          deviceId: 'd-1',
          commandType: 'list_processes',
        });

        expect(result).toEqual({ allowed: true });
        // The direct evidence this went through the plan branch rather than
        // the read-only fast path: the step index advanced and
        // plan_step_start was emitted — the fast path does neither, which is
        // exactly the desync the plan carve-out prevents.
        expect(session.currentPlanStepIndex).toBe(1);
        expect(session.eventBus.publish).toHaveBeenCalledWith(
          expect.objectContaining({ type: 'plan_step_start', stepIndex: 0 }),
        );
        expect(values).toHaveBeenCalledWith(expect.objectContaining({ status: 'executing' }));
      },
    );

    it('an UNmatched read-only call during an active plan is a deviation and still prompts', async () => {
      vi.mocked(checkGuardrails).mockReturnValue(readOnlyCheck as any);
      mockInsertReturning({ id: 'exec-ro-dev' });
      mockGetUserPushTokens.mockResolvedValue([]);
      vi.mocked(waitForApproval).mockResolvedValue(false);
      const session = makeActiveSession({
        approvalMode: 'action_plan',
        activePlanId: 'plan-1',
        approvedPlanSteps: new Map([
          [0, { toolName: 'take_screenshot', input: { deviceId: 'd-1' } }],
        ]),
      });

      const result = await createSessionPreToolUse(session)('execute_command', {
        deviceId: 'd-1',
        commandType: 'list_processes',
      });

      expect(result).toEqual({ allowed: false, error: 'Tool execution was rejected or timed out' });
      expect(waitForApproval).toHaveBeenCalled();
      expect(session.currentPlanStepIndex).toBe(0);
    });

    it('mutating Tier 2 (no readOnly flag) still takes the per_step approval bridge', async () => {
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true,
        tier: 2,
        requiresApproval: false,
        description: 'Take screenshot',
      } as any);
      mockInsertReturning({ id: 'exec-ro-2' });
      mockGetUserPushTokens.mockResolvedValue([]);
      vi.mocked(waitForApproval).mockResolvedValue(false);
      const session = makeActiveSession({ approvalMode: 'per_step' });

      const result = await createSessionPreToolUse(session)('take_screenshot', {});

      expect(result).toEqual({ allowed: false, error: 'Tool execution was rejected or timed out' });
      expect(waitForApproval).toHaveBeenCalled();
    });

    it('#6268: the ai.tool.ioc_hunt row carries iocs as { count, kinds }, never the IOC values', async () => {
      vi.mocked(checkGuardrails).mockReturnValue(readOnlyCheck as any);
      mockInsertValues();
      const mockSet = vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) }));
      vi.mocked(db.update).mockReturnValue({ set: mockSet } as any);
      const session = makeActiveSession({ approvalMode: 'per_step', auditSnapshot: {} });
      const md5 = 'f'.repeat(32);
      const input = { action: 'import_iocs', ruleSetId: 'set-1', label: 'Advisory 7', iocs: [{ kind: 'md5', value: md5 }, { kind: 'domain', value: 'bad.example' }] };

      await createSessionPreToolUse(session)('ioc_hunt', input);
      await createSessionPostToolUse(session)('ioc_hunt', input, JSON.stringify({ ok: true }), false, 3);

      const auditCall = mockWriteAuditEvent.mock.calls.find((c) => (c[1] as any)?.action === 'ai.tool.ioc_hunt');
      expect(auditCall).toBeDefined();
      expect((auditCall![1] as any).details.toolInput).toEqual({
        action: 'import_iocs', ruleSetId: 'set-1', label: 'Advisory 7', iocs: { count: 2, kinds: ['domain', 'md5'] },
      });
      expect(JSON.stringify(auditCall![1])).not.toContain(md5);
      expect(JSON.stringify(auditCall![1])).not.toContain('bad.example');
    });

    it('audits read_only_auto executions as approved:false with the concrete method', async () => {
      vi.mocked(checkGuardrails).mockReturnValue(readOnlyCheck as any);
      mockInsertValues();
      const mockSet = vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) }));
      vi.mocked(db.update).mockReturnValue({ set: mockSet } as any);
      const session = makeActiveSession({ approvalMode: 'per_step', auditSnapshot: {} });

      const input = { commandType: 'list_processes' }; // one object, as the MCP handler passes it to both hooks (#11989)
      const pre = await createSessionPreToolUse(session)('execute_command', input);
      expect(pre).toEqual({ allowed: true });
      await createSessionPostToolUse(session)(
        'execute_command',
        input,
        JSON.stringify({ status: 'completed' }),
        false,
        3,
      );

      const auditCall = mockWriteAuditEvent.mock.calls.find(
        (c) => (c[1] as any)?.action === 'ai.tool.execute_command',
      );
      expect(auditCall).toBeDefined();
      expect((auditCall![1] as any).details).toMatchObject({
        approved: false,
        approvalMethod: 'read_only_auto',
      });
    });

    it('audits a human per_step Tier-2 approval as approved:true / per_step_user', async () => {
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true,
        tier: 2,
        requiresApproval: false,
        description: 'Take screenshot',
      } as any);
      mockInsertReturning({ id: 'exec-ro-3' });
      mockGetUserPushTokens.mockResolvedValue([]);
      vi.mocked(waitForApproval).mockResolvedValue(true);
      const mockSet = vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) }));
      vi.mocked(db.update).mockReturnValue({ set: mockSet } as any);
      const session = makeActiveSession({ approvalMode: 'per_step', auditSnapshot: {} });

      const input = {}; // one object, as the MCP handler passes it to both hooks (#11989)
      const pre = await createSessionPreToolUse(session)('take_screenshot', input);
      expect(pre).toEqual({ allowed: true });
      await createSessionPostToolUse(session)(
        'take_screenshot',
        input,
        JSON.stringify({ status: 'completed' }),
        false,
        3,
      );

      const auditCall = mockWriteAuditEvent.mock.calls.find(
        (c) => (c[1] as any)?.action === 'ai.tool.take_screenshot',
      );
      expect(auditCall).toBeDefined();
      expect((auditCall![1] as any).details).toMatchObject({
        approved: true,
        approvalMethod: 'per_step_user',
      });
    });
  });

  // #11989: the approval method is recorded against the CALL (its SDK
  // tool_use id), not the session. The SDK runs sibling tool calls
  // concurrently, so two approval-gated calls can both pass the gate before
  // either one's postToolUse audit runs.
  describe('#11989: overlapping approval-gated calls each audit their own approval method', () => {
    const cardCheck = { allowed: true, tier: 2, requiresApproval: false, description: 'Needs a card' };
    const readOnlyAutoCheck = { allowed: true, tier: 2, requiresApproval: false, readOnly: true, description: 'List processes' };

    // The approval-card path inserts with `.returning()`, the auto-execute
    // paths await `.values()` directly; one stand-in serves both.
    function mockInsertForBothPaths() {
      const values = vi.fn(() =>
        Object.assign(Promise.resolve(undefined), { returning: vi.fn().mockResolvedValue([{ id: 'exec-card' }]) }),
      );
      vi.mocked(db.insert).mockReturnValue({ values } as any);
      vi.mocked(db.update).mockReturnValue({ set: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })) } as any);
    }

    function auditDetailsFor(toolName: string): Array<Record<string, unknown>> {
      return mockWriteAuditEvent.mock.calls
        .filter((c) => (c[1] as any)?.action === `ai.tool.${toolName}`)
        .map((c) => (c[1] as any).details);
    }

    beforeEach(() => {
      mockInsertForBothPaths();
      vi.mocked(waitForApproval).mockResolvedValue(true);
    });

    it('two different tools: both pass the gate, then both finish — each keeps its own method', async () => {
      vi.mocked(checkGuardrails).mockImplementation(((toolName: string) =>
        toolName === 'take_screenshot' ? cardCheck : readOnlyAutoCheck) as any);
      const session = makeActiveSession({ approvalMode: 'per_step', auditSnapshot: {} });
      const pre = createSessionPreToolUse(session);
      const post = createSessionPostToolUse(session);
      const screenshotInput = { deviceId: 'device-1' };
      const listInput = { commandType: 'list_processes' };

      expect(await pre('take_screenshot', screenshotInput, undefined, 'toolu_a')).toEqual({ allowed: true });
      expect(await pre('execute_command', listInput, undefined, 'toolu_b')).toEqual({ allowed: true });
      await post('take_screenshot', screenshotInput, JSON.stringify({ ok: true }), false, 3, undefined, undefined, 'toolu_a');
      await post('execute_command', listInput, JSON.stringify({ ok: true }), false, 3, undefined, undefined, 'toolu_b');

      expect(auditDetailsFor('take_screenshot')).toEqual([
        expect.objectContaining({ approved: true, approvalMethod: 'per_step_user' }),
      ]);
      expect(auditDetailsFor('execute_command')).toEqual([
        expect.objectContaining({ approved: false, approvalMethod: 'read_only_auto' }),
      ]);
    });

    it('the same tool twice by different paths, finishing in reverse order — each keeps its own method', async () => {
      vi.mocked(checkGuardrails).mockImplementation(((_toolName: string, input: Record<string, unknown>) =>
        input.commandType === 'list_processes' ? readOnlyAutoCheck : cardCheck) as any);
      const session = makeActiveSession({ approvalMode: 'per_step', auditSnapshot: {} });
      const pre = createSessionPreToolUse(session);
      const post = createSessionPostToolUse(session);
      const approvedInput = { commandType: 'kill_process', pid: 42 };
      const autoInput = { commandType: 'list_processes' };

      expect(await pre('execute_command', approvedInput, undefined, 'toolu_card')).toEqual({ allowed: true });
      expect(await pre('execute_command', autoInput, undefined, 'toolu_auto')).toEqual({ allowed: true });
      // The auto-executed read finishes first, then the approved call.
      await post('execute_command', autoInput, JSON.stringify({ ok: true }), false, 3, undefined, undefined, 'toolu_auto');
      await post('execute_command', approvedInput, JSON.stringify({ ok: true }), false, 3, undefined, undefined, 'toolu_card');

      expect(auditDetailsFor('execute_command')).toEqual([
        expect.objectContaining({ approved: false, approvalMethod: 'read_only_auto', toolInput: autoInput }),
        expect.objectContaining({ approved: true, approvalMethod: 'per_step_user', toolInput: approvedInput }),
      ]);
    });

    it('without an SDK tool_use id, the call is still matched by its own input object', async () => {
      vi.mocked(checkGuardrails).mockImplementation(((_toolName: string, input: Record<string, unknown>) =>
        input.commandType === 'list_processes' ? readOnlyAutoCheck : cardCheck) as any);
      const session = makeActiveSession({ approvalMode: 'per_step', auditSnapshot: {} });
      const pre = createSessionPreToolUse(session);
      const post = createSessionPostToolUse(session);
      const approvedInput = { commandType: 'kill_process', pid: 42 };
      const autoInput = { commandType: 'list_processes' };

      await pre('execute_command', approvedInput);
      await pre('execute_command', autoInput);
      await post('execute_command', autoInput, JSON.stringify({ ok: true }), false, 3);
      await post('execute_command', approvedInput, JSON.stringify({ ok: true }), false, 3);

      expect(auditDetailsFor('execute_command')).toEqual([
        expect.objectContaining({ approved: false, approvalMethod: 'read_only_auto', toolInput: autoInput }),
        expect.objectContaining({ approved: true, approvalMethod: 'per_step_user', toolInput: approvedInput }),
      ]);
    });

    it('a plan step and a card-approved call of the same tool, overlapping — plan_step and per_step_user', async () => {
      vi.mocked(checkGuardrails).mockImplementation(((_toolName: string, input: Record<string, unknown>) =>
        input.commandType === 'list_processes' ? readOnlyAutoCheck : cardCheck) as any);
      const planInput = { command: 'whoami' };
      const autoInput = { commandType: 'list_processes' };
      const session = makeActiveSession({
        approvalMode: 'action_plan',
        auditSnapshot: {},
        activePlanId: 'plan-1',
        approvedPlanSteps: new Map([[0, { toolName: 'execute_command', input: { command: 'whoami' } }]]),
      });
      const pre = createSessionPreToolUse(session);
      const post = createSessionPostToolUse(session);

      expect(await pre('execute_command', planInput, undefined, 'toolu_plan')).toEqual({ allowed: true });
      expect(await pre('execute_command', autoInput, undefined, 'toolu_auto')).toEqual({ allowed: true });
      // The off-plan call (an approval card under action_plan) finishes first.
      await post('execute_command', autoInput, JSON.stringify({ ok: true }), false, 3, undefined, undefined, 'toolu_auto');
      await post('execute_command', planInput, JSON.stringify({ ok: true }), false, 3, undefined, undefined, 'toolu_plan');

      expect(auditDetailsFor('execute_command')).toEqual([
        expect.objectContaining({ approved: true, approvalMethod: 'per_step_user', toolInput: autoInput }),
        expect.objectContaining({ approved: true, approvalMethod: 'plan_step', toolInput: planInput }),
      ]);
    });

    it('a record is never read back under another tool name', async () => {
      vi.mocked(checkGuardrails).mockReturnValue(cardCheck as any);
      const session = makeActiveSession({ approvalMode: 'per_step', auditSnapshot: {} });
      const input = { deviceId: 'device-1' };

      await createSessionPreToolUse(session)('take_screenshot', input, undefined, 'toolu_a');
      await createSessionPostToolUse(session)('execute_command', input, JSON.stringify({ ok: true }), false, 3, undefined, undefined, 'toolu_a');

      expect(auditDetailsFor('execute_command')).toEqual([
        expect.objectContaining({ approved: false, approvalMethod: 'unknown' }),
      ]);
    });

    it('the post hook consumes the record even when it writes no tier>=2 audit detail', async () => {
      // The gate records at tier 2; the post hook's own re-check resolves
      // tier 1, so no approval detail is written for that call. Its record
      // must still be removed, or it would sit in the session map — shown
      // here by a later call reusing the same id and finding nothing.
      vi.mocked(checkGuardrails).mockReturnValueOnce(cardCheck as any); // gate
      vi.mocked(checkGuardrails).mockReturnValueOnce({ allowed: true, tier: 1, requiresApproval: false } as any); // post re-check
      vi.mocked(checkGuardrails).mockReturnValue(readOnlyAutoCheck as any);
      const session = makeActiveSession({ approvalMode: 'per_step', auditSnapshot: {} });
      const pre = createSessionPreToolUse(session);
      const post = createSessionPostToolUse(session);

      await pre('take_screenshot', { deviceId: 'device-1' }, undefined, 'toolu_reused');
      await post('take_screenshot', { deviceId: 'device-1' }, JSON.stringify({ ok: true }), false, 3, undefined, undefined, 'toolu_reused');
      await post('take_screenshot', { deviceId: 'device-1' }, JSON.stringify({ ok: true }), false, 3, undefined, undefined, 'toolu_reused');

      expect(auditDetailsFor('take_screenshot')).toEqual([
        expect.not.objectContaining({ approvalMethod: expect.anything() }),
        expect.objectContaining({ approved: false, approvalMethod: 'unknown' }),
      ]);
    });

    it('a call the gate recorded nothing for still audits approved:false / unknown', async () => {
      vi.mocked(checkGuardrails).mockReturnValue(readOnlyAutoCheck as any);
      const session = makeActiveSession({ approvalMode: 'per_step', auditSnapshot: {} });
      const pre = createSessionPreToolUse(session);
      const post = createSessionPostToolUse(session);
      const gatedInput = { commandType: 'list_processes' };

      await pre('execute_command', gatedInput, undefined, 'toolu_gated');
      // A different call (new id, new input object) that never passed this gate.
      await post('execute_command', { commandType: 'list_processes' }, JSON.stringify({ ok: true }), false, 3, undefined, undefined, 'toolu_other');

      expect(auditDetailsFor('execute_command')).toEqual([
        expect.objectContaining({ approved: false, approvalMethod: 'unknown' }),
      ]);
    });
  });

  describe('#7906: chat-only read-only event_logs_query (System/Setup, no XPath)', () => {
    const pinned = { payload: Object.freeze({ logName: 'System', level: 'error' }) };
    const eligibleCheck = {
      allowed: true,
      tier: 2,
      requiresApproval: false,
      readOnly: true,
      pinnedEventLogsQuery: pinned,
      description: 'Query System event log',
    };
    const input = { deviceId: 'd-1', commandType: 'event_logs_query', payload: { logName: 'System', level: 'error' } };
    const chatAuth = () => makeAuth({ principal: { kind: 'user_session' } } as any);

    it('an interactive user chat session opts in to the payload-aware classification', async () => {
      vi.mocked(checkGuardrails).mockReturnValue(eligibleCheck as any);
      mockInsertValues();
      const session = makeActiveSession({ approvalMode: 'per_step', auth: chatAuth() });

      await createSessionPreToolUse(session)('execute_command', input);

      expect(checkGuardrails).toHaveBeenCalledWith(
        'execute_command',
        input,
        expect.objectContaining({ chatSession: true }),
      );
    });

    it.each([
      ['no principal', () => makeAuth()],
      ['an ai_agent principal', () => makeAuth({ principal: { kind: 'ai_agent' } } as any)],
      ['an api_key principal', () => makeAuth({ principal: { kind: 'api_key' } } as any)],
      ['a helper session', () => makeAuth({ principal: { kind: 'user_session' }, helperDeviceId: 'dev-h' } as any)],
    ])('%s does NOT opt in (stays Tier 3)', async (_label, auth) => {
      vi.mocked(checkGuardrails).mockReturnValue({ allowed: false, tier: 4, reason: 'stop' } as any);
      const session = makeActiveSession({ approvalMode: 'per_step', auth: auth() });

      await createSessionPreToolUse(session)('execute_command', input);

      const ctx = vi.mocked(checkGuardrails).mock.calls[0]![2] as Record<string, unknown> | undefined;
      expect(ctx?.chatSession).toBeUndefined();
    });

    it.each(['per_step', 'auto_approve'] as const)(
      '%s: auto-executes with the audit row and hands the PINNED payload to dispatch',
      async (approvalMode) => {
        vi.mocked(checkGuardrails).mockReturnValue(eligibleCheck as any);
        const values = mockInsertValues();
        const session = makeActiveSession({ approvalMode, auth: chatAuth() });

        const result = await createSessionPreToolUse(session)('execute_command', input);

        expect(result).toEqual({ allowed: true, context: { pinnedEventLogsQuery: pinned } });
        expect(values).toHaveBeenCalledWith(expect.objectContaining({
          sessionId: 'session-1',
          toolName: 'execute_command',
          status: 'executing',
        }));
        expect(waitForApproval).not.toHaveBeenCalled();
        expect(session.eventBus.publish).not.toHaveBeenCalledWith(
          expect.objectContaining({ type: 'approval_required' }),
        );
        expect(mockCreateActionIntent).not.toHaveBeenCalled();
      },
    );

    it('a paused session still prompts for an eligible call', async () => {
      vi.mocked(checkGuardrails).mockReturnValue(eligibleCheck as any);
      mockInsertReturning({ id: 'exec-ev-1' });
      vi.mocked(waitForApproval).mockResolvedValue(false);
      const session = makeActiveSession({ approvalMode: 'per_step', isPaused: true, auth: chatAuth() });

      const result = await createSessionPreToolUse(session)('execute_command', input);

      expect(result).toEqual({ allowed: false, error: 'Tool execution was rejected or timed out' });
      expect(waitForApproval).toHaveBeenCalled();
    });

    it('RBAC still applies: a caller without devices:execute is refused before any audit row', async () => {
      vi.mocked(checkGuardrails).mockReturnValue(eligibleCheck as any);
      vi.mocked(checkToolPermission).mockResolvedValue('Permission denied: devices:execute');
      const values = mockInsertValues();
      const session = makeActiveSession({ approvalMode: 'auto_approve', auth: chatAuth() });

      const result = await createSessionPreToolUse(session)('execute_command', input);

      expect(result).toEqual({ allowed: false, error: 'Permission denied: devices:execute' });
      expect(checkToolPermission).toHaveBeenCalledWith('execute_command', input, session.auth);
      expectOnlyTheRefusalRow();
    });

    it('a plan-matched eligible call also carries the pinned payload to dispatch', async () => {
      vi.mocked(checkGuardrails).mockReturnValue(eligibleCheck as any);
      mockInsertValues();
      const session = makeActiveSession({
        approvalMode: 'action_plan',
        activePlanId: 'plan-1',
        auth: chatAuth(),
        approvedPlanSteps: new Map([[0, { toolName: 'execute_command', input }]]),
      });

      const result = await createSessionPreToolUse(session)('execute_command', input);

      expect(result).toEqual({ allowed: true, context: { pinnedEventLogsQuery: pinned } });
      expect(session.currentPlanStepIndex).toBe(1);
    });

    it('paused then approved: the approval exit still carries the pinned payload to dispatch', async () => {
      vi.mocked(checkGuardrails).mockReturnValue(eligibleCheck as any);
      mockInsertReturning({ id: 'exec-ev-2' });
      vi.mocked(waitForApproval).mockResolvedValue(true);
      const mockSet = vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) }));
      vi.mocked(db.update).mockReturnValue({ set: mockSet } as any);
      const session = makeActiveSession({ approvalMode: 'per_step', isPaused: true, auth: chatAuth() });

      const result = await createSessionPreToolUse(session)('execute_command', input);

      expect(waitForApproval).toHaveBeenCalled();
      expect(result).toEqual(expect.objectContaining({ allowed: true, context: { pinnedEventLogsQuery: pinned } }));
    });

    // The real aiGuardrails module cannot load under this file's db/schema
    // mocks, so the stand-in below reproduces checkGuardrails' #7906 branch
    // (pinned by aiGuardrails.chatEventLogsReadOnly.test.ts against the real
    // module) on top of the REAL classifier. What this proves is the wiring:
    // the gate passes the chat opt-in and the raw input, and what it hands to
    // dispatch is exactly what the real classifier parsed.
    describe('with the real classifier (gate ↔ classifier integration)', () => {
      beforeEach(() => {
        vi.mocked(checkGuardrails).mockImplementation((toolName, toolInput, ctx) => {
          const pinnedEventLogsQuery = ctx?.chatSession
            ? classifyChatReadOnlyEventLogsQuery(toolName, toolInput)
            : null;
          return pinnedEventLogsQuery
            ? { allowed: true, tier: 2, requiresApproval: false, readOnly: true, pinnedEventLogsQuery, description: 'q' }
            : { allowed: true, tier: 3, requiresApproval: true, approvalScope: 'supervised', description: 'q' };
        });
      });

      it.each(['per_step', 'auto_approve'] as const)(
        '%s: an eligible System query auto-executes and pins the parsed payload',
        async (approvalMode) => {
          const values = mockInsertValues();
          const session = makeActiveSession({ approvalMode, auth: chatAuth() });

          const result = await createSessionPreToolUse(session)('execute_command', input);

          expect(result).toEqual({
            allowed: true,
            context: { pinnedEventLogsQuery: { payload: { logName: 'System', level: 'error' } } },
          });
          expect(values).toHaveBeenCalledWith(expect.objectContaining({ status: 'executing' }));
          expect(waitForApproval).not.toHaveBeenCalled();
        },
      );

      it.each([
        ['a QueryList selecting Security', { logName: 'System', query: '<QueryList><Query><Select Path="Security">*</Select></Query></QueryList>' }],
        ['Application', { logName: 'Application' }],
      ])('%s does not auto-execute and pins nothing', async (_label, payload) => {
        mockInsertReturning({ id: 'exec-ev-3' });
        vi.mocked(waitForApproval).mockResolvedValue(false);
        const session = makeActiveSession({ approvalMode: 'auto_approve', auth: chatAuth() });

        const result = await createSessionPreToolUse(session)('execute_command', { ...input, payload });

        expect(result).toMatchObject({ allowed: false });
        expect((result as any).context).toBeUndefined();
        expect(mockCreateActionIntent).toHaveBeenCalled();
      });

      it.each([
        ['an ai_agent principal', () => makeAuth({ principal: { kind: 'ai_agent' } } as any)],
        ['no user_session principal', () => makeAuth()],
      ])('%s with an eligible payload does not auto-execute', async (_label, auth) => {
        mockInsertReturning({ id: 'exec-ev-4' });
        vi.mocked(waitForApproval).mockResolvedValue(false);
        const session = makeActiveSession({ approvalMode: 'auto_approve', auth: auth() });

        const result = await createSessionPreToolUse(session)('execute_command', input);

        expect(result).toMatchObject({ allowed: false });
        expect(mockCreateActionIntent).toHaveBeenCalled();
      });
    });

    it('postToolUse resolves the SAME tier as the gate (chat opt-in passed there too)', async () => {
      vi.mocked(checkGuardrails).mockReturnValue(eligibleCheck as any);
      mockInsertValues();
      const mockSet = vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) }));
      vi.mocked(db.update).mockReturnValue({ set: mockSet } as any);
      const session = makeActiveSession({ approvalMode: 'per_step', auth: chatAuth() });

      await createSessionPostToolUse(session)('execute_command', input, JSON.stringify({ status: 'completed' }), false, 3);

      expect(checkGuardrails).toHaveBeenCalledWith(
        'execute_command',
        input,
        expect.objectContaining({ chatSession: true }),
      );
    });
  });

  describe('#12453: chat-only browse_device_event_log reads (System/Setup)', () => {
    const pinned = Object.freeze({ action: 'query' as const, logName: 'System' as const, level: 'error' as const });
    const eligibleCheck = {
      allowed: true,
      tier: 2,
      requiresApproval: false,
      readOnly: true,
      pinnedDeviceEventLogRead: pinned,
      description: 'Query System event log',
    };
    const input = { action: 'query', deviceId: 'd-1', logName: 'System', level: 'error' };
    const chatAuth = () => makeAuth({ principal: { kind: 'user_session' } } as any);

    it.each(['per_step', 'auto_approve'] as const)(
      '%s: auto-executes with the audit row and hands the PINNED read to dispatch',
      async (approvalMode) => {
        vi.mocked(checkGuardrails).mockReturnValue(eligibleCheck as any);
        const values = mockInsertValues();
        const session = makeActiveSession({ approvalMode, auth: chatAuth() });

        const result = await createSessionPreToolUse(session)('browse_device_event_log', input);

        expect(checkGuardrails).toHaveBeenCalledWith(
          'browse_device_event_log',
          input,
          expect.objectContaining({ chatSession: true }),
        );
        expect(result).toEqual({ allowed: true, context: { pinnedDeviceEventLogRead: pinned } });
        expect(values).toHaveBeenCalledWith(expect.objectContaining({
          toolName: 'browse_device_event_log',
          status: 'executing',
        }));
        expect(waitForApproval).not.toHaveBeenCalled();
        expect(mockCreateActionIntent).not.toHaveBeenCalled();
      },
    );

    it('a plan-matched eligible call also carries the pinned read to dispatch', async () => {
      vi.mocked(checkGuardrails).mockReturnValue(eligibleCheck as any);
      mockInsertValues();
      const session = makeActiveSession({
        approvalMode: 'action_plan',
        activePlanId: 'plan-1',
        auth: chatAuth(),
        approvedPlanSteps: new Map([[0, { toolName: 'browse_device_event_log', input }]]),
      });

      const result = await createSessionPreToolUse(session)('browse_device_event_log', input);

      expect(result).toEqual({ allowed: true, context: { pinnedDeviceEventLogRead: pinned } });
    });

    it('paused then approved: the approval exit still carries the pinned read', async () => {
      vi.mocked(checkGuardrails).mockReturnValue(eligibleCheck as any);
      mockInsertReturning({ id: 'exec-del-1' });
      vi.mocked(waitForApproval).mockResolvedValue(true);
      const mockSet = vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) }));
      vi.mocked(db.update).mockReturnValue({ set: mockSet } as any);
      const session = makeActiveSession({ approvalMode: 'per_step', isPaused: true, auth: chatAuth() });

      const result = await createSessionPreToolUse(session)('browse_device_event_log', input);

      expect(waitForApproval).toHaveBeenCalled();
      expect(result).toEqual(expect.objectContaining({ allowed: true, context: { pinnedDeviceEventLogRead: pinned } }));
    });

    // Same stand-in approach as the #7906 block above: checkGuardrails' #12453
    // branch (pinned against the real module by
    // aiGuardrails.chatDeviceEventLogRead.test.ts) on top of the REAL classifier.
    describe('with the real classifier (gate ↔ classifier integration)', () => {
      beforeEach(() => {
        vi.mocked(checkGuardrails).mockImplementation((toolName, toolInput, ctx) => {
          const pinnedDeviceEventLogRead = ctx?.chatSession
            ? classifyChatReadOnlyDeviceEventLogRead(toolName, toolInput)
            : null;
          return pinnedDeviceEventLogRead
            ? { allowed: true, tier: 2, requiresApproval: false, readOnly: true, pinnedDeviceEventLogRead, description: 'q' }
            : { allowed: true, tier: 3, requiresApproval: true, approvalScope: 'supervised', description: 'q' };
        });
      });

      it('a padded System query auto-executes and pins the canonical channel', async () => {
        const values = mockInsertValues();
        const session = makeActiveSession({ approvalMode: 'per_step', auth: chatAuth() });

        const result = await createSessionPreToolUse(session)('browse_device_event_log', { ...input, logName: '  system ' });

        expect(result).toEqual({
          allowed: true,
          context: { pinnedDeviceEventLogRead: { action: 'query', logName: 'System', level: 'error' } },
        });
        expect(values).toHaveBeenCalledWith(expect.objectContaining({ status: 'executing' }));
        expect(waitForApproval).not.toHaveBeenCalled();
      });

      it.each(['Security', 'Application'])('%s does not auto-execute and pins nothing', async (logName) => {
        mockInsertReturning({ id: 'exec-del-2' });
        vi.mocked(waitForApproval).mockResolvedValue(false);
        const session = makeActiveSession({ approvalMode: 'auto_approve', auth: chatAuth() });

        const result = await createSessionPreToolUse(session)('browse_device_event_log', { ...input, logName });

        expect(result).toMatchObject({ allowed: false });
        expect((result as any).context).toBeUndefined();
        expect(mockCreateActionIntent).toHaveBeenCalled();
      });

      it.each([
        ['an ai_agent principal', () => makeAuth({ principal: { kind: 'ai_agent' } } as any)],
        ['a helper session', () => makeAuth({ principal: { kind: 'user_session' }, helperDeviceId: 'dev-h' } as any)],
      ])('%s with a System read does not auto-execute', async (_label, auth) => {
        mockInsertReturning({ id: 'exec-del-3' });
        vi.mocked(waitForApproval).mockResolvedValue(false);
        const session = makeActiveSession({ approvalMode: 'auto_approve', auth: auth() });

        const result = await createSessionPreToolUse(session)('browse_device_event_log', input);

        expect(result).toMatchObject({ allowed: false });
        expect((result as any).context).toBeUndefined();
      });
    });

    it('postToolUse resolves the SAME tier as the gate (chat opt-in passed there too)', async () => {
      vi.mocked(checkGuardrails).mockReturnValue(eligibleCheck as any);
      mockInsertValues();
      const mockSet = vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) }));
      vi.mocked(db.update).mockReturnValue({ set: mockSet } as any);
      const session = makeActiveSession({ approvalMode: 'per_step', auth: chatAuth() });

      await createSessionPostToolUse(session)('browse_device_event_log', input, JSON.stringify({ events: [] }), false, 3);

      expect(checkGuardrails).toHaveBeenCalledWith(
        'browse_device_event_log',
        input,
        expect.objectContaining({ chatSession: true }),
      );
    });
  });

  describe('#9854: input is validated before any approval is requested', () => {
    const DEVICE_ID = '11111111-1111-4111-8111-111111111111';
    const HELPER_DEVICE_ID = '22222222-2222-4222-8222-222222222222';

    beforeEach(async () => {
      const actual = await vi.importActual<typeof import('./aiToolSchemas')>('./aiToolSchemas');
      mockValidateToolInput.mockImplementation((toolName, input) =>
        actual.validateToolInput(toolName as string, input as Record<string, unknown>));
      mockCreateActionIntent.mockReset();
      mockWaitForIntentDecision.mockReset();
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true,
        tier: 3,
        requiresApproval: true,
        description: 'Execute command',
      } as any);
    });

    afterEach(() => {
      mockValidateToolInput.mockReset();
      mockValidateToolInput.mockImplementation(() => ({ success: true }));
    });

    it('refuses an execute_command file_read on a deny-listed path with no intent, approval card or audit row', async () => {
      const session = makeActiveSession({ approvalMode: 'per_step' });

      const result = await createSessionPreToolUse(session)('execute_command', {
        deviceId: DEVICE_ID,
        commandType: 'file_read',
        payload: { path: '/proc/1/status' },
      });

      expect(result).toEqual({
        allowed: false,
        error: expect.stringMatching(/^Invalid input: payload\.path: .*blocked/i),
      });
      expect(mockCreateActionIntent).not.toHaveBeenCalled();
      expectOnlyTheRefusalRow();
      expect(session.eventBus.publish).not.toHaveBeenCalled();
      expect(mockWaitForIntentDecision).not.toHaveBeenCalled();
      expect(mockGetUserPushTokens).not.toHaveBeenCalled();
      // Refused before the guardrail/RBAC/rate-limit gates spend anything.
      expect(checkGuardrails).not.toHaveBeenCalled();
      expect(checkToolRateLimit).not.toHaveBeenCalled();
    });

    it('still creates exactly one intent for a valid Tier-3 execute_command', async () => {
      mockInsertReturning({ id: 'exec-valid' });
      mockCreateActionIntent.mockResolvedValue(makeIntentSnapshot({ id: 'intent-valid', approvalRequestIds: ['appr-v'] }));
      mockWaitForIntentDecision.mockResolvedValue('rejected');
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })),
      } as any);
      const session = makeActiveSession({ approvalMode: 'per_step' });
      const input = { deviceId: DEVICE_ID, commandType: 'file_read', payload: { path: '/var/log/syslog' } };

      const result = await createSessionPreToolUse(session)('execute_command', input);

      expect(result).toEqual({ allowed: false, error: 'Tool execution was rejected, cancelled, or expired' });
      expect(mockCreateActionIntent).toHaveBeenCalledTimes(1);
      expect(mockCreateActionIntent).toHaveBeenCalledWith(session.auth, expect.objectContaining({
        toolName: 'execute_command',
        input,
      }));
    });

    it('validates a helper session call against the helper-scoped input, as executeTool will', async () => {
      const session = makeActiveSession({
        auth: makeAuth({
          scope: 'organization',
          helperDeviceId: HELPER_DEVICE_ID,
          user: { id: HELPER_DEVICE_ID, email: 'helper@host-01', name: 'HOST-01' },
        } as any),
      });

      // No deviceId from the model: the helper scope supplies it, so this is
      // valid and must reach PAM governance.
      mockInsertReturning({ id: 'exec-h-valid' });
      mockDecideHelperToolAction.mockResolvedValue('denied');
      const allowedShape = await createSessionPreToolUse(session)('execute_command', {
        commandType: 'file_read',
        payload: { path: '/var/log/syslog' },
      });
      expect(allowedShape).toEqual({ allowed: false, error: 'This action was denied by organization policy' });
      expect(mockDecideHelperToolAction).toHaveBeenCalledTimes(1);

      // A deny-listed path never reaches PAM.
      vi.mocked(db.insert).mockClear();
      mockInsertValues();
      mockDecideHelperToolAction.mockClear();
      const blocked = await createSessionPreToolUse(session)('execute_command', {
        commandType: 'file_read',
        payload: { path: '/proc/1/status' },
      });
      expect(blocked).toEqual({
        allowed: false,
        error: expect.stringMatching(/^Invalid input: payload\.path: .*blocked/i),
      });
      expectOnlyTheRefusalRow();
      expect(mockDecideHelperToolAction).not.toHaveBeenCalled();
    });

    it('refuses a helper session call to a tool the helper scope does not cover, before PAM', async () => {
      const session = makeActiveSession({
        auth: makeAuth({
          scope: 'organization',
          helperDeviceId: HELPER_DEVICE_ID,
          user: { id: HELPER_DEVICE_ID, email: 'helper@host-01', name: 'HOST-01' },
        } as any),
      });

      // query_devices has a core schema but is org-wide: no HELPER_TOOL_SCOPING entry.
      const result = await createSessionPreToolUse(session)('query_devices', {});

      expect(result).toEqual({ allowed: false, error: "Tool 'query_devices' is not available in the Helper context" });
      expectOnlyTheRefusalRow();
      expect(mockDecideHelperToolAction).not.toHaveBeenCalled();
      expect(checkGuardrails).not.toHaveBeenCalled();
    });

    it('leaves a tool with no core input schema to its own handler (session-aware tools)', async () => {
      mockInsertReturning({ id: 'exec-m365' });
      mockCreateActionIntent.mockResolvedValue(makeIntentSnapshot({ id: 'intent-m365', actionName: 'm365_reset_password' }));
      mockWaitForIntentDecision.mockResolvedValue('rejected');
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })),
      } as any);
      const session = makeActiveSession({ approvalMode: 'per_step' });

      const result = await createSessionPreToolUse(session)('m365_reset_password', { userPrincipalName: 'a@b.test' });

      expect(result).not.toEqual(expect.objectContaining({ error: expect.stringContaining('No input schema') }));
      expect(mockCreateActionIntent).toHaveBeenCalledTimes(1);
    });
  });

  describe('Tier 3: durable action-intents backing (spec §6.1)', () => {
    beforeEach(() => {
      mockCreateActionIntent.mockReset();
      mockWaitForIntentDecision.mockReset();
      mockTransitionIntent.mockReset();
      mockRevalidateApprovedIntentForRelease.mockReset();
      mockRevalidateApprovedIntentForRelease.mockResolvedValue({ ok: true, auth: {} } as IntentReleaseRevalidation);
      // Default chainable for the inline release-win system read (loads the
      // intent row + winning approval before revalidation). Revalidation itself
      // is mocked above, so the row contents only need to be non-null.
      const selectChain: Record<string, unknown> = {
        from: vi.fn(() => selectChain),
        where: vi.fn(() => selectChain),
        limit: vi.fn(async () => [{ id: 'intent', boundArgumentDigest: 'digest', ...RELEASED_INTENT_DECISION }]),
      };
      vi.mocked(db.select).mockReturnValue(selectChain as any);
    });

    it('creates a chat-sourced action intent and blocks on waitForIntentDecision, even under auto-approve', async () => {
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true,
        tier: 3,
        requiresApproval: true,
        description: 'Execute command',
      } as any);
      mockInsertReturning({ id: 'exec-1' });
      mockCreateActionIntent.mockResolvedValue(makeIntentSnapshot({ id: 'intent-1', approvalRequestIds: ['appr-1'] }));
      mockWaitForIntentDecision.mockResolvedValue('rejected');
      const mockSet = vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) }));
      vi.mocked(db.update).mockReturnValue({ set: mockSet } as any);
      const session = makeActiveSession({ approvalMode: 'auto_approve' });

      const result = await createSessionPreToolUse(session)('execute_command', { deviceId: 'd-1' });

      expect(result).toEqual({ allowed: false, error: 'Tool execution was rejected, cancelled, or expired' });
      expect(mockCreateActionIntent).toHaveBeenCalledWith(session.auth, expect.objectContaining({
        toolName: 'execute_command',
        input: { deviceId: 'd-1' },
        source: 'chat',
        reason: 'Execute command',
        orgId: 'org-1',
      }));
      // The ledger row is stamped with the intent id so the chat decision can
      // detect it's intent-backed (CRITICAL-3).
      expect(mockSet).toHaveBeenCalledWith({ intentId: 'intent-1' });
      expect(session.eventBus.publish).toHaveBeenCalledWith(expect.objectContaining({
        type: 'approval_required',
        executionId: 'exec-1',
        approvalRequestId: 'appr-1',
        toolName: 'execute_command',
        intentBacked: true,
      }));
      expect(mockWaitForIntentDecision).toHaveBeenCalledWith('intent-1', 300_000, expect.any(AbortSignal));
      // The old direct approval_requests bridge + push are gone — createActionIntent owns both now.
      expect(mockGetUserPushTokens).not.toHaveBeenCalled();
      expect(mockDispatchApprovalPushToTokens).not.toHaveBeenCalled();
    });

    /**
     * #11674 — the chat card names the ticket by its number and carries the
     * ticket (number, subject, requester) for the card body. The intent's
     * stored `reason` is untouched: the intent service does its own naming
     * for the queue and the push.
     */
    it('names the ticket by number on the approval card and sends its context', async () => {
      const ticketId = '2aad0601-1111-4222-8333-444455556666';
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true,
        tier: 3,
        requiresApproval: true,
        description: 'Post PUBLIC comment on ticket #2aad0601... (customer-visible; emails the requester)',
      } as any);
      const ticketContext = { ticketNumber: 'T-2026-0001', subject: 'X-ray workstation is really slow', requesterName: 'Dana', requesterEmail: 'dana@example.test' };
      mockResolveApprovalTicketContext.mockResolvedValue(ticketContext);
      // A ticket write names its row by id, so the row picks the intent org
      // (#11222) — here an org in reach that is NOT the session org, so the
      // assertion below can tell the intent org from `session.orgId`.
      mockResolveRowTarget.mockResolvedValueOnce({ orgId: 'org-ticket', partnerId: null });
      mockInsertReturning({ id: 'exec-t' });
      mockCreateActionIntent.mockResolvedValue(makeIntentSnapshot({ id: 'intent-t', approvalRequestIds: ['appr-t'] }));
      mockWaitForIntentDecision.mockResolvedValue('rejected');
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })),
      } as any);
      const reach = makeAuth({
        scope: 'partner',
        orgId: null,
        accessibleOrgIds: ['org-1', 'org-ticket'],
        canAccessOrg: (orgId: string) => ['org-1', 'org-ticket'].includes(orgId),
      });
      const session = makeActiveSession({ approvalMode: 'auto_approve', auth: reach, toolAuth: reach });

      await createSessionPreToolUse(session)('manage_tickets', {
        action: 'comment', ticketId, isPublic: true, content: 'Hi Dana,\nsee you at 2pm.',
      });

      expect(mockCreateActionIntent.mock.calls[0]![1]).toMatchObject({ orgId: 'org-ticket' });
      // Pinned to the intent's org and cut to the call's own reach.
      expect(mockResolveApprovalTicketContext).toHaveBeenCalledWith(ticketId, 'org-ticket', reach);
      const published = publishedApprovalRequired(session);
      expect(published.description).toBe('Post PUBLIC comment on ticket T-2026-0001 (customer-visible; emails the requester)');
      expect(published.ticketContext).toEqual(ticketContext);
      const intentArgs = mockCreateActionIntent.mock.calls[0]![1] as { reason: string };
      expect(intentArgs.reason).toBe('Post PUBLIC comment on ticket #2aad0601... (customer-visible; emails the requester)');
    });

    it('sends the removal device list, read under the call\'s own reach, on the approval card (#14795)', async () => {
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true,
        tier: 3,
        requiresApproval: true,
        description: 'Manage software inventory: remove',
      } as any);
      const deviceList = {
        orgName: 'Acme Dental', total: 2, notViewable: 1, notFound: 0,
        devices: [{ id: '8f14580d-1111-4222-8333-444455556666', displayName: 'Front desk', hostname: 'fd-01' }],
      };
      mockResolveCallerRemovalDeviceList.mockResolvedValue(deviceList);
      mockInsertReturning({ id: 'exec-r' });
      mockCreateActionIntent.mockResolvedValue(makeIntentSnapshot({ id: 'intent-r', approvalRequestIds: ['appr-r'] }));
      mockWaitForIntentDecision.mockResolvedValue('rejected');
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })),
      } as any);
      const session = makeActiveSession({ approvalMode: 'auto_approve' });
      const input = {
        action: 'remove', orgId: session.orgId, softwareName: 'Zoom',
        deviceIds: ['8f14580d-1111-4222-8333-444455556666', '9a14580d-1111-4222-8333-444455556666'],
      };

      await createSessionPreToolUse(session)('manage_software_inventory', input);

      expect(mockResolveCallerRemovalDeviceList).toHaveBeenCalledWith(
        'manage_software_inventory', input, session.orgId, session.toolAuth ?? session.auth,
      );
      expect(publishedApprovalRequired(session).deviceList).toEqual(deviceList);
      // The impact line rides on the card too, so the count survives a list that could not be loaded.
      // As its own sentence after the headline (the headline has no closing punctuation).
      expect(publishedApprovalRequired(session).description)
        .toBe('Manage software inventory: remove. Uninstalls "Zoom" from the 2 listed devices, and from no other device. An uninstall cannot be undone.');
    });

    it.each([
      ['keep_removing_off', 'keep removing off', 'Turns keep removing off for "Zoom" in "Acme Dental" and cancels its queued automatic uninstalls.'
        + ' The application is not taken off the Default Blocklist. Removals a person started are not stopped.'],
      ['stop_removal', 'stop removal', 'Stops the running removals of "Zoom" in "Acme Dental": uninstalls no device has started are cancelled.'
        + ' Nothing is reinstalled, and keep removing stays as it is.'],
    ])('says on the %s approval card which application, in which organization, and what happens (#14640)', async (action, words, detail) => {
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true, tier: 3, requiresApproval: true, description: `Manage software inventory: ${words}`,
      } as any);
      mockResolveInventoryActionOrgName.mockResolvedValue('Acme Dental');
      mockInsertReturning({ id: 'exec-k' });
      mockCreateActionIntent.mockResolvedValue(makeIntentSnapshot({ id: 'intent-k', approvalRequestIds: ['appr-k'] }));
      mockWaitForIntentDecision.mockResolvedValue('rejected');
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })),
      } as any);
      const session = makeActiveSession({ approvalMode: 'auto_approve' });
      const input = { action, orgId: session.orgId, softwareName: 'Zoom' };

      await createSessionPreToolUse(session)('manage_software_inventory', input);

      expect(mockResolveInventoryActionOrgName).toHaveBeenCalledWith(
        'manage_software_inventory', input, session.orgId, session.toolAuth ?? session.auth,
      );
      expect(publishedApprovalRequired(session).description).toBe(`Manage software inventory: ${words}. ${detail}`);
      mockResolveInventoryActionOrgName.mockReset();
    });

    it('says on the card of a deployment into the maintenance windows what, where, how long and how many (#15461)', async () => {
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true, tier: 3, requiresApproval: true, description: 'Manage software deployments: create',
      } as any);
      mockResolveDeploymentWindowFacts.mockResolvedValue({
        package: { name: 'Reader', version: '1.0.0' }, counts: { asOf: '2027-01-01T10:05:00.000Z', devices: 2, withWindow: 1, openNow: 0, withoutWindow: 1 },
      });
      mockInsertReturning({ id: 'exec-w' });
      mockCreateActionIntent.mockResolvedValue(makeIntentSnapshot({ id: 'intent-w', approvalRequestIds: ['appr-w'] }));
      mockWaitForIntentDecision.mockResolvedValue('rejected');
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })),
      } as any);
      const session = makeActiveSession({ approvalMode: 'auto_approve' });
      const input = { action: 'create', scheduleType: 'policy_window', orgId: session.orgId, softwareVersionId: '8f14580d-1111-4222-8333-444455556670', deviceIds: ['8f14580d-1111-4222-8333-444455556671', '8f14580d-1111-4222-8333-444455556672'] };

      await createSessionPreToolUse(session)('manage_software_deployments', input);

      expect(mockResolveDeploymentWindowFacts).toHaveBeenCalledWith(
        'manage_software_deployments', input, session.orgId, session.toolAuth ?? session.auth,
      );
      expect(publishedApprovalRequired(session).description).toBe(
        'Manage software deployments: create. Installs "Reader 1.0.0" on 2 devices, in each device\'s maintenance window, for up to 35 days.'
        + ' 1 of them has a window in that time and 1 has none, counted 2027-01-01 10:05 UTC.'
        + ' A device without one gets no install, unless a policy gives it a window in that time. Nor does a device whose system the package does not support.',
      );
      mockResolveDeploymentWindowFacts.mockReset();
    });

    it('names the device by its display name on the approval card', async () => {
      const deviceId = '8f14580d-1111-4222-8333-444455556666';
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true,
        tier: 3,
        requiresApproval: true,
        description: 'List services on device 8f14580d...',
      } as any);
      const deviceChain: Record<string, unknown> = {
        from: vi.fn(() => deviceChain),
        where: vi.fn(() => deviceChain),
        limit: vi.fn(async () => [{ hostname: 'nw-rec-01', displayName: 'NW-RECEPTION-PC', status: 'online', lastSeenAt: null }]),
        then: (resolve: (rows: unknown[]) => unknown) => resolve([]),
      };
      vi.mocked(db.select).mockReturnValue(deviceChain as any);
      mockInsertReturning({ id: 'exec-d' });
      mockCreateActionIntent.mockResolvedValue(makeIntentSnapshot({ id: 'intent-d', approvalRequestIds: ['appr-d'] }));
      mockWaitForIntentDecision.mockResolvedValue('rejected');
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })),
      } as any);
      const session = makeActiveSession({ approvalMode: 'auto_approve' });

      await createSessionPreToolUse(session)('execute_command', { deviceId, commandType: 'list_services' });

      const published = publishedApprovalRequired(session);
      expect(published.description).toBe('List services on NW-RECEPTION-PC');
      expect(published.ticketContext).toBeUndefined();
      expect(mockResolveApprovalTicketContext).not.toHaveBeenCalled();
    });

    /**
     * #4888 — the approval an assistant-chosen run context has to clear.
     *
     * Allowing the model to pick `runAs` is a privilege decision, and the
     * condition attached to allowing it is that the human deciding the
     * approval is told which context the run will use. These pin BOTH carriers
     * of that fact, because they reach different surfaces: the structured
     * `scriptRunContext` drives the web card's visible row, and the sentence
     * folded into `description` is what the durable intent stores as its
     * `reason` — i.e. what the /approvals queue and the mobile push show.
     */
    it('names the SYSTEM run context on the approval card and in the intent reason', async () => {
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true,
        tier: 3,
        requiresApproval: true,
        description: 'Run script abcd1234... on 1 device(s)',
      } as any);
      mockResolveScriptRunContext.mockResolvedValue({
        effectiveRunAs: 'system',
        scriptDefaultRunAs: 'user',
        chosenByAssistant: true,
        targetSessionId: null,
      });
      mockInsertReturning({ id: 'exec-rc' });
      mockCreateActionIntent.mockResolvedValue(makeIntentSnapshot({ id: 'intent-rc', approvalRequestIds: ['appr-rc'] }));
      mockWaitForIntentDecision.mockResolvedValue('rejected');
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })),
      } as any);
      const session = makeActiveSession({ approvalMode: 'auto_approve' });

      await createSessionPreToolUse(session)('run_script', {
        scriptId: 'abcd1234-0000-0000-0000-000000000000',
        deviceIds: ['d-1'],
        runAs: 'system',
      });

      // The prose an approver reads on the queue / push must say SYSTEM, and
      // must say it is an override — "runs as SYSTEM" alone does not tell a
      // reviewer that this script normally runs as the logged-in user.
      const intentArgs = mockCreateActionIntent.mock.calls[0]![1] as { reason: string };
      expect(intentArgs.reason).toMatch(/SYSTEM/);
      expect(intentArgs.reason).toMatch(/overriding the script's saved default/i);

      const published = (vi.mocked(session.eventBus.publish).mock.calls as unknown[][])
        .map((call): Record<string, unknown> => call[0] as Record<string, unknown>)
        .find((event: Record<string, unknown>) => event.type === 'approval_required')!;
      expect(published.description).toMatch(/SYSTEM/);
      expect(published.scriptRunContext).toEqual({
        effectiveRunAs: 'system',
        scriptDefaultRunAs: 'user',
        chosenByAssistant: true,
        targetSessionId: null,
      });
    });

    // #8600 — a device-group run_script: the intent froze the group's resolved
    // deviceIds, and the chat approver must read THAT (plus the count + id
    // hash folded into the stored reason), never the model's `{ groupId }`.
    it('shows the frozen resolved deviceIds, not the raw groupId, on a device-group run_script card', async () => {
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true,
        tier: 3,
        requiresApproval: true,
        description: 'Run script abcd1234...',
      } as any);
      mockResolveScriptRunContext.mockResolvedValue(null);
      mockInsertReturning({ id: 'exec-grp' });
      mockCreateActionIntent.mockResolvedValue(makeIntentSnapshot({ id: 'intent-grp', approvalRequestIds: ['appr-grp'] }));
      mockWaitForIntentDecision.mockResolvedValue('rejected');
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })),
      } as any);
      const frozenArgs = { scriptId: 'abcd1234-0000-0000-0000-000000000000', deviceIds: ['d-1', 'd-2'] };
      const frozenReason = 'Run script abcd1234.... Device group 44444444... resolved to 2 devices (ids sha256 0123456789ab)';
      vi.mocked(db.select).mockImplementation(((projection?: Record<string, unknown>) => ({
        from: vi.fn(() => ({
          where: vi.fn(() => ({
            limit: vi.fn().mockResolvedValue(
              projection && 'arguments' in projection ? [{ arguments: frozenArgs, reason: frozenReason }] : [],
            ),
          })),
        })),
      })) as any);
      const session = makeActiveSession({ approvalMode: 'auto_approve' });

      await createSessionPreToolUse(session)('run_script', {
        scriptId: 'abcd1234-0000-0000-0000-000000000000',
        groupId: '44444444-4444-4444-8444-444444444444',
      });

      const published = (vi.mocked(session.eventBus.publish).mock.calls as unknown[][])
        .map((call): Record<string, unknown> => call[0] as Record<string, unknown>)
        .find((event: Record<string, unknown>) => event.type === 'approval_required')!;
      expect(published.input).toEqual(frozenArgs);
      expect(published.input).not.toHaveProperty('groupId');
      expect(published.description).toBe(frozenReason);
    });

    it('leaves a non-script tool\'s approval untouched — no run-context sentence, no structured field', async () => {
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true,
        tier: 3,
        requiresApproval: true,
        description: 'Execute command',
      } as any);
      mockResolveScriptRunContext.mockResolvedValue(null);
      mockInsertReturning({ id: 'exec-nc' });
      mockCreateActionIntent.mockResolvedValue(makeIntentSnapshot({ id: 'intent-nc', approvalRequestIds: ['appr-nc'] }));
      mockWaitForIntentDecision.mockResolvedValue('rejected');
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })),
      } as any);
      const session = makeActiveSession({ approvalMode: 'auto_approve' });

      await createSessionPreToolUse(session)('execute_command', { deviceId: 'd-1' });

      const intentArgs = mockCreateActionIntent.mock.calls[0]![1] as { reason: string };
      expect(intentArgs.reason).toBe('Execute command');
      const published = (vi.mocked(session.eventBus.publish).mock.calls as unknown[][])
        .map((call): Record<string, unknown> => call[0] as Record<string, unknown>)
        .find((event: Record<string, unknown>) => event.type === 'approval_required')!;
      expect(published.scriptRunContext ?? null).toBeNull();
    });

    it('four-eyes: publishes NO selfApprovalRequestId when the requester holds no approval row', async () => {
      // The requester must never be handed a self-approve button (nor another
      // approver's row id) in a multi-approver org. objectContaining cannot
      // fail on a wrong value here, so assert the exact field.
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true,
        tier: 3,
        requiresApproval: true,
        description: 'Execute command',
      } as any);
      mockInsertReturning({ id: 'exec-fe' });
      mockCreateActionIntent.mockResolvedValue(
        makeIntentSnapshot({
          id: 'intent-fe',
          approvalRequestIds: ['appr-a', 'appr-b'],
          requesterApprovalRequestId: null,
        }),
      );
      mockWaitForIntentDecision.mockResolvedValue('rejected');
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })),
      } as any);
      const session = makeActiveSession({ approvalMode: 'per_step' });

      await createSessionPreToolUse(session)('execute_command', { deviceId: 'd-1' });

      const event = publishedApprovalRequired(session);
      expect(event.intentBacked).toBe(true);
      expect(event.selfApprovalRequestId).toBeUndefined();
    });

    it('sole operator: publishes the REQUESTER’s row id, not the first fanned-out row', async () => {
      // The two ids differ deliberately: with identical values this assertion
      // would still pass against `approvalRequestIds[0]`, which is exactly the
      // four-eyes-breaking mutation this test exists to kill.
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true,
        tier: 3,
        requiresApproval: true,
        description: 'Execute command',
      } as any);
      mockInsertReturning({ id: 'exec-solo' });
      mockCreateActionIntent.mockResolvedValue(
        makeIntentSnapshot({
          id: 'intent-solo',
          approvalRequestIds: ['appr-1'],
          requesterApprovalRequestId: 'appr-solo',
        }),
      );
      mockWaitForIntentDecision.mockResolvedValue('rejected');
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })),
      } as any);
      const session = makeActiveSession({ approvalMode: 'per_step' });

      await createSessionPreToolUse(session)('execute_command', { deviceId: 'd-1' });

      const event = publishedApprovalRequired(session);
      expect(event.selfApprovalRequestId).toBe('appr-solo');
      expect(event.approvalRequestId).toBe('appr-1');
    });

    it('executes inline when the session wins the approved -> executing release CAS', async () => {
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true,
        tier: 3,
        requiresApproval: true,
        description: 'Execute command on host-1',
      } as any);
      mockInsertReturning({ id: 'exec-2' });
      mockCreateActionIntent.mockResolvedValue(makeIntentSnapshot({ id: 'intent-2', approvalRequestIds: ['appr-2'] }));
      mockWaitForIntentDecision.mockResolvedValue('approved');
      mockTransitionIntent.mockResolvedValue(true);
      const mockSet = vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) }));
      vi.mocked(db.update).mockReturnValue({ set: mockSet } as any);
      const session = makeActiveSession({ approvalMode: 'per_step' });

      const result = await createSessionPreToolUse(session)('execute_command', { deviceId: 'd-1' });

      // The tier-3 branch now threads the created intent id back on the
      // terminal return (Task 6) — this is what lets postToolUse seal
      // against the right intent without relying solely on the WeakMap.
      expect(result).toEqual({ allowed: true, intentId: 'intent-2', context: RELEASED_CONTEXT });
      expect(mockTransitionIntent).toHaveBeenCalledWith('intent-2', 'approved', 'executing', expect.objectContaining({ executedAt: null, executionStartedAt: expect.any(Date) }), { requireNotExpired: 'release' });
      // ai_tool_executions ledger row marked executing (the inline path today's UX).
      expect(mockSet).toHaveBeenCalledWith({ status: 'executing' });
    });

    // #6354 W05 — typed caller-verification refusals survive the SDK adapter.
    const callerPayload = {
      orgId: 'org-1', contactId: null, action: 'disable_user' as const,
      requiredTier: 2, reason: 'no_fresh_verification' as const, latest: null,
    };

    it('creation refusal reaches the SDK pre-tool result intact and binds the chat session', async () => {
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true, tier: 3, requiresApproval: true, description: 'Disable user', warnings: [],
      } as any);
      mockInsertReturning({ id: 'exec-caller' });
      mockCreateActionIntent.mockRejectedValueOnce(new CallerVerificationRequiredError(callerPayload));
      const session = makeActiveSession();

      const result = await createSessionPreToolUse(session)('execute_command', { command: 'whoami' });

      expect(result).toEqual({
        allowed: false,
        error: 'Caller verification required',
        requiresCallerVerification: callerPayload,
      });
      expect(mockCreateActionIntent).toHaveBeenCalledWith(
        session.auth,
        expect.objectContaining({ m365SessionId: session.breezeSessionId }),
      );
    });

    it('inline release persists and returns the caller payload after its claim', async () => {
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true, tier: 3, requiresApproval: true, description: 'Disable user',
      } as any);
      mockInsertReturning({ id: 'exec-inline-caller' });
      mockCreateActionIntent.mockResolvedValue(
        makeIntentSnapshot({ id: 'intent-inline-caller', approvalRequestIds: ['approval-caller'] }),
      );
      mockWaitForIntentDecision.mockResolvedValue('approved');
      mockTransitionIntent.mockResolvedValue(true);
      mockRevalidateApprovedIntentForRelease.mockResolvedValue({
        ok: false, errorCode: 'caller_verification_required',
        details: { requiresCallerVerification: callerPayload, secretDetail: 'must not leak' },
      });
      const session = makeActiveSession({ approvalMode: 'per_step' });

      const result = await createSessionPreToolUse(session)('execute_command', { command: 'whoami' });

      expect(result).toEqual({
        allowed: false,
        error: 'Caller verification required',
        requiresCallerVerification: callerPayload,
      });
      expect(mockTransitionIntent).toHaveBeenCalledWith(
        'intent-inline-caller', 'executing', 'failed',
        expect.objectContaining({
          errorCode: 'caller_verification_required',
          result: { error: 'Caller verification required', requiresCallerVerification: callerPayload },
        }),
      );
    });

    it('inline revalidation failure for any other code never exposes details or a result', async () => {
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true, tier: 3, requiresApproval: true, description: 'Execute command',
      } as any);
      mockInsertReturning({ id: 'exec-inline-other' });
      mockCreateActionIntent.mockResolvedValue(
        makeIntentSnapshot({ id: 'intent-inline-other', approvalRequestIds: ['approval-other'] }),
      );
      mockWaitForIntentDecision.mockResolvedValue('approved');
      mockTransitionIntent.mockResolvedValue(true);
      mockRevalidateApprovedIntentForRelease.mockResolvedValue({
        ok: false, errorCode: 'actor_invalid',
        details: { requiresCallerVerification: callerPayload },
      });
      const session = makeActiveSession({ approvalMode: 'per_step' });

      const result = await createSessionPreToolUse(session)('execute_command', { command: 'whoami' });

      expect(result).toEqual({
        allowed: false,
        error: 'Authorization for this action could no longer be verified; it was not executed.',
      });
      const patch = mockTransitionIntent.mock.calls.find((c) => c[2] === 'failed')?.[3] as Record<string, unknown>;
      expect(patch).toEqual({ errorCode: 'actor_invalid' });
    });

    it('does NOT execute inline when the session loses the release CAS to the durable worker (no double execution)', async () => {
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true,
        tier: 3,
        requiresApproval: true,
        description: 'Execute command',
      } as any);
      mockInsertReturning({ id: 'exec-3' });
      mockCreateActionIntent.mockResolvedValue(makeIntentSnapshot({ id: 'intent-3', approvalRequestIds: ['appr-3'] }));
      mockWaitForIntentDecision.mockResolvedValue('approved');
      mockTransitionIntent.mockResolvedValue(false);
      const mockSet = vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) }));
      vi.mocked(db.update).mockReturnValue({ set: mockSet } as any);
      const session = makeActiveSession({ approvalMode: 'per_step' });

      const result = await createSessionPreToolUse(session)('execute_command', {});

      // #5107: losing the CAS is the worker executing an APPROVED action, not
      // a failure — the decision carries the handoff marker so the tool result
      // is published with isError:false instead of painting "FAILED" in the
      // chat the user just approved from.
      expect(result).toEqual({
        allowed: false,
        error: APPROVED_EXECUTING_MESSAGE,
        handoff: 'approved_executing',
      });
      expect(mockTransitionIntent).toHaveBeenCalledWith('intent-3', 'approved', 'executing', expect.objectContaining({ executedAt: null, executionStartedAt: expect.any(Date) }), { requireNotExpired: 'release' });
      // The intent-id link stamp (unconditional, ahead of the release CAS)
      // still happens, but no inline execution: the "mark as executing"
      // update never fires.
      expect(mockSet).toHaveBeenCalledWith({ intentId: 'intent-3' });
      expect(mockSet).not.toHaveBeenCalledWith({ status: 'executing' });
    });

    it('returns allowed:false without touching the intent when rejected/cancelled/expired', async () => {
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true,
        tier: 3,
        requiresApproval: true,
        description: 'Execute command',
      } as any);
      mockInsertReturning({ id: 'exec-4' });
      mockCreateActionIntent.mockResolvedValue(makeIntentSnapshot({ id: 'intent-4', approvalRequestIds: ['appr-4'] }));
      mockWaitForIntentDecision.mockResolvedValue('expired');
      const session = makeActiveSession({ approvalMode: 'per_step' });

      const result = await createSessionPreToolUse(session)('execute_command', {});

      expect(result).toEqual({ allowed: false, error: 'Tool execution was rejected, cancelled, or expired' });
      expect(mockTransitionIntent).not.toHaveBeenCalled();
    });

    it('leaves the intent pending_approval on a chat timeout — durable, no mutation', async () => {
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true,
        tier: 3,
        requiresApproval: true,
        description: 'Execute command',
      } as any);
      mockInsertReturning({ id: 'exec-5' });
      mockCreateActionIntent.mockResolvedValue(makeIntentSnapshot({ id: 'intent-5', approvalRequestIds: ['appr-5'] }));
      mockWaitForIntentDecision.mockResolvedValue('pending_approval');
      const session = makeActiveSession({ approvalMode: 'per_step' });

      const result = await createSessionPreToolUse(session)('execute_command', {});

      // No plan is active on this session, so nothing was stopped — the
      // "plan has been stopped" clause must NOT appear (Important 1 fix:
      // that sentence is now appended only when failMatchedPlanStep actually
      // aborts a plan).
      expect(result).toEqual({
        allowed: false,
        error: 'Approval still pending; this action will complete once approved.',
      });
      // The intent is left exactly as-is: no release CAS attempted.
      expect(mockTransitionIntent).not.toHaveBeenCalled();
    });

    // #3090: waitForIntentDecision can still read `pending_approval` from a
    // stale DB row after the intent's own `expiresAt` has already passed —
    // jobs/intentExpiryReaper.ts flips the row to `expired` on a 30s sweep,
    // and the chat wait's own local timeout races that sweep by design. The
    // tool result must say "expired", never "still pending", once wall-clock
    // time is past the intent's deadline — the old message was false on both
    // counts (not pending, and never completing on a later approval).
    it('reports the approval as expired — not "still pending" — once the intent deadline has passed', async () => {
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true,
        tier: 3,
        requiresApproval: true,
        description: 'Execute command',
      } as any);
      mockInsertReturning({ id: 'exec-5-expired' });
      mockCreateActionIntent.mockResolvedValue(
        makeIntentSnapshot({
          id: 'intent-5-expired',
          approvalRequestIds: ['appr-5-expired'],
          // Deadline already in the past — the sweep just hasn't caught up yet.
          expiresAt: new Date(Date.now() - 1_000),
          approvalExpiresAt: new Date(Date.now() - 1_000),
        }),
      );
      mockWaitForIntentDecision.mockResolvedValue('pending_approval');
      // #12098: the close-out expired it (database clock past the deadline).
      mockCloseOutUndecidedIntent.mockResolvedValueOnce({ kind: 'expired' });
      const session = makeActiveSession({ approvalMode: 'per_step' });

      const result = await createSessionPreToolUse(session)('execute_command', {});

      expect(result).toEqual({
        allowed: false,
        error:
          'Approval request expired before a decision was made; the action was not executed. Re-issue the tool call if it is still needed.',
      });
      // No release claim. #12098: "expired" is said only after the close-out
      // expired the intent, so a late approval can no longer release it.
      expect(mockTransitionIntent).not.toHaveBeenCalled();
      expect(mockCloseOutUndecidedIntent).toHaveBeenCalledWith('intent-5-expired');
    });

    // #12098: a decision can land in the last sleep of the wait (after its
    // last poll) or in the moment before the close-out. The close-out loses to
    // it and returns the decision, which must be reported as it is.
    describe('a decision that beat the past-deadline close-out (#12098)', () => {
      const REISSUE = /re-issue/i;

      beforeEach(() => {
        vi.mocked(checkGuardrails).mockReturnValue({
          allowed: true,
          tier: 3,
          requiresApproval: true,
          description: 'Execute command',
        } as any);
        mockInsertReturning({ id: 'exec-12098' });
        mockCreateActionIntent.mockResolvedValue(
          makeIntentSnapshot({
            id: 'intent-12098',
            approvalRequestIds: ['appr-12098'],
            expiresAt: new Date(Date.now() - 1_000),
            approvalExpiresAt: new Date(Date.now() - 1_000),
          }),
        );
        mockWaitForIntentDecision.mockResolvedValue('pending_approval');
        mockCloseOutUndecidedIntent.mockClear();
      });

      it('an approval is released inline once and never reported expired', async () => {
        mockCloseOutUndecidedIntent.mockResolvedValueOnce({ kind: 'decided', status: 'approved' });
        mockTransitionIntent.mockResolvedValue(true);
        vi.mocked(db.update).mockReturnValue({
          set: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })),
        } as any);
        const session = makeActiveSession({ approvalMode: 'per_step' });

        const result = await createSessionPreToolUse(session)('execute_command', {});

        expect(mockCloseOutUndecidedIntent).toHaveBeenCalledWith('intent-12098');
        expect(result).toEqual({ allowed: true, intentId: 'intent-12098', context: RELEASED_CONTEXT });
        // The single approved -> executing claim, against the release lease.
        expect(mockTransitionIntent).toHaveBeenCalledTimes(1);
        expect(mockTransitionIntent).toHaveBeenCalledWith(
          'intent-12098',
          'approved',
          'executing',
          expect.anything(),
          { requireNotExpired: 'release' },
        );
      });

      it('an approval the release worker already claimed is a handoff, not an expiry', async () => {
        mockCloseOutUndecidedIntent.mockResolvedValueOnce({ kind: 'decided', status: 'executing' });
        mockTransitionIntent.mockResolvedValue(false);
        const session = makeActiveSession({ approvalMode: 'per_step' });

        const result = await createSessionPreToolUse(session)('execute_command', {});

        expect(result).toMatchObject({ allowed: false, handoff: expect.anything() });
        expect(JSON.stringify(result)).not.toMatch(REISSUE);
        expect(JSON.stringify(result)).not.toMatch(/expired/i);
      });

      it('a denial is reported as a denial, with no re-issue wording', async () => {
        mockCloseOutUndecidedIntent.mockResolvedValueOnce({ kind: 'decided', status: 'rejected' });
        const session = makeActiveSession({ approvalMode: 'per_step' });

        const result = await createSessionPreToolUse(session)('execute_command', {});

        expect(result).toEqual({ allowed: false, error: 'Tool execution was rejected, cancelled, or expired' });
        expect(mockTransitionIntent).not.toHaveBeenCalled();
      });

      it('still pending by the database clock: reported pending, not expired', async () => {
        mockCloseOutUndecidedIntent.mockResolvedValueOnce({ kind: 'decided', status: 'pending_approval' });
        const session = makeActiveSession({ approvalMode: 'per_step' });

        const result = await createSessionPreToolUse(session)('execute_command', {});

        expect(result).toEqual({
          allowed: false,
          error: 'Approval still pending; this action will complete once approved.',
        });
        expect(mockTransitionIntent).not.toHaveBeenCalled();
      });

      it('a failed close-out says the outcome is unconfirmed and does not invite a re-issue', async () => {
        mockCloseOutUndecidedIntent.mockResolvedValueOnce({ kind: 'unknown' });
        const session = makeActiveSession({ approvalMode: 'per_step' });

        const result = (await createSessionPreToolUse(session)('execute_command', {})) as {
          allowed: boolean;
          error?: string;
        };

        expect(result.allowed).toBe(false);
        expect(result.error).toMatch(/could not be confirmed/);
        expect(result.error).toMatch(/do not re-issue/i);
        expect(result.error).not.toMatch(/was not executed/);
        expect(mockTransitionIntent).not.toHaveBeenCalled();
      });

      it('a failed close-out before the deadline is still pending, not unconfirmed', async () => {
        mockCreateActionIntent.mockResolvedValue(
          makeIntentSnapshot({ id: 'intent-12098', approvalRequestIds: ['appr-12098'] }),
        );
        mockCloseOutUndecidedIntent.mockResolvedValueOnce({ kind: 'unknown' });
        const session = makeActiveSession({ approvalMode: 'per_step' });

        const result = await createSessionPreToolUse(session)('execute_command', {});

        expect(result).toEqual({
          allowed: false,
          error: 'Approval still pending; this action will complete once approved.',
        });
      });

      it('an intent row that vanished mid-wait is refused, not left as pending', async () => {
        mockCloseOutUndecidedIntent.mockResolvedValueOnce({ kind: 'missing' });
        const session = makeActiveSession({ approvalMode: 'per_step' });

        const result = await createSessionPreToolUse(session)('execute_command', {});

        expect(result).toEqual({ allowed: false, error: 'Tool execution was rejected, cancelled, or expired' });
        expect(mockTransitionIntent).not.toHaveBeenCalled();
      });

      it('an expiry the 30 s sweep won carries the same re-issue hint as the close-out expiry', async () => {
        mockCloseOutUndecidedIntent.mockResolvedValueOnce({ kind: 'decided', status: 'expired' });
        const session = makeActiveSession({ approvalMode: 'per_step' });

        const result = await createSessionPreToolUse(session)('execute_command', {});

        expect(result).toEqual({
          allowed: false,
          error:
            'Approval request expired before a decision was made; the action was not executed. Re-issue the tool call if it is still needed.',
        });
        expect(mockTransitionIntent).not.toHaveBeenCalled();
      });

      // Review follow-up: a wait that was ended early (teardown, interrupt,
      // new user message) must not take the inline claim even when an
      // approval landed just before it ended. On teardown the SDK never calls
      // the tool, so a claimed intent would sit in `executing`; on a new
      // message the tool would run in a turn the user has moved past. The
      // release worker runs it instead.
      const teardown = (s: ReturnType<typeof makeActiveSession>) => s.abortController.abort();
      const settle = (s: ReturnType<typeof makeActiveSession>) => { settleApprovalWaits(s as any); };
      it.each([
        // [label, how the wait ends, close-out status, when the end arrives]
        ['session teardown', teardown, 'approved', 'wait'],
        ['a new user message / interrupt', settle, 'approved', 'wait'],
        // The worker already claimed or finished it: still the dying turn's handoff.
        ['session teardown, worker claimed', teardown, 'executing', 'wait'],
        ['a new user message, worker finished', settle, 'completed', 'wait'],
        // Teardown while the close-out itself runs still counts. (A new
        // message then does not settle anything: the wait has already ended.)
        ['session teardown during the close-out', teardown, 'approved', 'closeOut'],
      ] as const)('an approval found after the wait was ended early (%s) is handed off, never claimed inline', async (_label, endWait, status, endsDuring) => {
        mockTransitionIntent.mockResolvedValue(true);
        mockWaitForIntentTerminalOutcome.mockResolvedValueOnce(null);
        const session = makeActiveSession({ approvalMode: 'per_step' });
        mockWaitForIntentDecision.mockImplementationOnce(async () => {
          if (endsDuring === 'wait') endWait(session);
          return 'pending_approval';
        });
        mockCloseOutUndecidedIntent.mockImplementationOnce(async () => {
          if (endsDuring === 'closeOut') endWait(session);
          return { kind: 'decided', status };
        });

        const result = await createSessionPreToolUse(session)('execute_command', {});

        expect(mockCloseOutUndecidedIntent).toHaveBeenCalledWith('intent-12098');
        // No approved -> executing claim from the dying turn.
        expect(mockTransitionIntent).not.toHaveBeenCalledWith(
          'intent-12098',
          'approved',
          'executing',
          expect.anything(),
          expect.anything(),
        );
        expect(result).toMatchObject({ allowed: false, handoff: expect.anything() });
        expect(JSON.stringify(result)).not.toMatch(REISSUE);
        expect(JSON.stringify(result)).not.toMatch(/expired/i);
      });

      it('a decision the wait itself saw is not closed out again', async () => {
        mockWaitForIntentDecision.mockResolvedValue('rejected');
        const session = makeActiveSession({ approvalMode: 'per_step' });

        await createSessionPreToolUse(session)('execute_command', {});

        expect(mockCloseOutUndecidedIntent).not.toHaveBeenCalled();
      });
    });

    it('CASes the intent executing -> completed once the inline tool call finishes successfully', async () => {
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true,
        tier: 3,
        requiresApproval: true,
        description: 'Execute command',
      } as any);
      mockInsertReturning({ id: 'exec-6' });
      mockCreateActionIntent.mockResolvedValue(makeIntentSnapshot({ id: 'intent-6', approvalRequestIds: ['appr-6'] }));
      mockWaitForIntentDecision.mockResolvedValue('approved');
      mockTransitionIntent.mockResolvedValue(true);
      const mockSet = vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) }));
      vi.mocked(db.update).mockReturnValue({ set: mockSet } as any);
      const session = makeActiveSession({ approvalMode: 'per_step' });

      const input = {}; // one object, as the MCP handler passes it to both hooks (#11994)
      const preResult = await createSessionPreToolUse(session)('execute_command', input);
      expect(preResult).toEqual({ allowed: true, intentId: 'intent-6', context: RELEASED_CONTEXT });

      mockTransitionIntent.mockClear();
      const postToolUse = createSessionPostToolUse(session);
      await postToolUse('execute_command', input, JSON.stringify({ status: 'completed' }), false, 10);

      expect(mockTransitionIntent).toHaveBeenCalledWith('intent-6', 'executing', 'completed', expect.objectContaining({
        executedAt: expect.any(Date),
        result: expect.objectContaining({ status: 'completed' }),
      }));
      // #5205 W05 (#5210): the CAS win must also publish the terminal outbox
      // event, with taskId always null here (this file never threads a task
      // context through createActionIntent).
      expect(mockPublishIntentTerminalOutbox).toHaveBeenCalledWith(
        expect.anything(),
        { id: 'intent-6', orgId: 'org-1', taskId: null, requestingFlowRunId: null },
        'intent_completed',
      );
    });

    // W16 PR A (#6786): a launch names its org as an argument, and a partner-scope
    // session can be bound to another org in reach. The intent lives in the org
    // the launch acts on: its approvers, its stored reason and a durable release's
    // rebuilt authority are all keyed on `action_intents.org_id`.
    describe('a launch tool naming an org other than the session org (#6786)', () => {
      const reachOf = (...orgIds: string[]) => makeAuth({
        scope: 'partner',
        orgId: null,
        accessibleOrgIds: orgIds,
        canAccessOrg: (orgId: string) => orgIds.includes(orgId),
      });

      beforeEach(() => {
        vi.mocked(checkGuardrails).mockReturnValue({
          allowed: true, tier: 3, requiresApproval: true, description: 'Launch',
        } as any);
        mockInsertReturning({ id: 'exec-l' });
        mockCreateActionIntent.mockResolvedValue(makeIntentSnapshot({ id: 'intent-l', approvalRequestIds: ['appr-l'] }));
        vi.mocked(db.update).mockReturnValue({
          set: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })),
        } as any);
        mockWaitForIntentDecision.mockResolvedValue('rejected');
      });

      const ORG_2 = '00000000-0000-4000-8000-0000000000c2';
      const ORG_9 = '00000000-0000-4000-8000-0000000000c9';
      const DEVICE = '00000000-0000-4000-8000-0000000000d1';

      it.each([
        ['run_patch_plan', { orgId: ORG_2 }],
        ['create_operator_task', { orgId: ORG_2, deviceId: DEVICE, serviceName: 'Spooler' }],
      ])('%s files its intent in the named org', async (toolName, input) => {
        const auth = reachOf('org-1', ORG_2);
        const session = makeActiveSession({ auth, toolAuth: auth });
        await createSessionPreToolUse(session)(toolName, input);
        expect(mockCreateActionIntent.mock.calls[0]![1]).toMatchObject({ toolName, orgId: ORG_2 });
      });

      // #11181: an org argument outside reach refuses; it is never filed in the session org.
      it('an org outside the call\'s reach refuses, and no intent is filed anywhere', async () => {
        const auth = reachOf('org-1');
        const session = makeActiveSession({ auth, toolAuth: auth });
        const result = await createSessionPreToolUse(session)('run_patch_plan', { orgId: ORG_9 });
        expect(result).toEqual({ allowed: false, error: 'Access denied to this organization' });
        expect(mockCreateActionIntent).not.toHaveBeenCalled();
      });

      it('a call naming no org keeps the session org (control)', async () => {
        const auth = reachOf('org-1', ORG_2);
        const session = makeActiveSession({ auth, toolAuth: auth });
        await createSessionPreToolUse(session)('manage_billing_settings', { action: 'update_partner' });
        expect(mockCreateActionIntent.mock.calls[0]![1]).toMatchObject({ orgId: 'org-1' });
      });

      // #11181: the general rule, for every tool whose orgId argument names the org it
      // changes. Four-eyes and supervised writes alike; the approvers createActionIntent
      // fans out to are the filed org's (resolveIntentApprovers(orgId)).
      it.each<[string, Record<string, unknown>]>([
        ['manage_org_portal_settings', { action: 'set_sensitive_access', orgId: ORG_2, flags: { showPatches: true } }],
        ['manage_org_portal_settings', { action: 'update', orgId: ORG_2, settings: { enableTickets: true } }],
        ['manage_tenant_variables', { action: 'create', orgId: ORG_2, key: 'K', value: 'v' }],
        ['manage_peripheral_policy', { action: 'create', org_id: ORG_2, name: 'p' }],
        ['s1_threat_action', { action: 'kill', orgId: ORG_2, threatIds: ['t1'] }],
      ])('%s %j files its intent in the named org (#11181)', async (toolName, input) => {
        const auth = reachOf('org-1', ORG_2);
        const session = makeActiveSession({ auth, toolAuth: auth });
        await createSessionPreToolUse(session)(toolName, input);
        expect(mockCreateActionIntent.mock.calls[0]![1]).toMatchObject({ toolName, orgId: ORG_2 });
      });

      // Partner-wide: the handler ignores orgId, so an orgId the model adds must not move the
      // intent (intentTargetOrg.ts: ORG_ARGUMENT_NOT_TARGET).
      it.each<[string, Record<string, unknown>]>([
        ['manage_tenant_variables', { action: 'create', ownerScope: 'partner', orgId: ORG_2, key: 'K', value: 'v' }],
        ['manage_billing_settings', { action: 'update_partner', orgId: ORG_2 }],
      ])('%s %j: an orgId the handler does not write to keeps the session org (#11181)', async (toolName, input) => {
        const auth = reachOf('org-1', ORG_2);
        const session = makeActiveSession({ auth, toolAuth: auth });
        await createSessionPreToolUse(session)(toolName, input);
        expect(mockCreateActionIntent.mock.calls[0]![1]).toMatchObject({ toolName, orgId: 'org-1' });
      });

      // #11222: these name the row they change by id, so the row picks the org, and an
      // orgId the model adds does not (intentRowTarget.ts).
      describe('a write that names its target by row id (#11222)', () => {
        // Every converted action is pinned in intentRowTarget.test.ts; these prove the gate.
        const rowWrites: Array<[string, Record<string, unknown>]> = [
          ['manage_invoices', { action: 'void', invoiceId: DEVICE }],
          ['manage_tenant_variables', { action: 'delete', variableId: DEVICE }],
        ];

        afterEach(() => {
          mockResolveRowTarget.mockReset();
        });

        it.each(rowWrites)('%s %j files its intent in the row\'s org', async (toolName, input) => {
          mockResolveRowTarget.mockResolvedValue({ orgId: ORG_2, partnerId: null });
          const auth = reachOf('org-1', ORG_2);
          const session = makeActiveSession({ auth, toolAuth: auth });
          await createSessionPreToolUse(session)(toolName, input);
          expect(mockResolveRowTarget).toHaveBeenCalledWith(toolName, input);
          expect(mockCreateActionIntent.mock.calls[0]![1]).toMatchObject({ toolName, orgId: ORG_2 });
        });

        it.each(rowWrites)('%s %j refuses a row outside reach before any approval card', async (toolName, input) => {
          mockResolveRowTarget.mockResolvedValue({ orgId: ORG_9, partnerId: null });
          const auth = reachOf('org-1', ORG_2);
          const session = makeActiveSession({ auth, toolAuth: auth });
          const result = await createSessionPreToolUse(session)(toolName, input);
          expect(result).toEqual({ allowed: false, error: 'Access denied to this organization' });
          expect(mockCreateActionIntent).not.toHaveBeenCalled();
        });

        it.each(rowWrites)('%s %j refuses a missing row with the same answer', async (toolName, input) => {
          mockResolveRowTarget.mockResolvedValue({ orgId: null, partnerId: null });
          const auth = reachOf('org-1', ORG_2);
          const session = makeActiveSession({ auth, toolAuth: auth });
          const result = await createSessionPreToolUse(session)(toolName, input);
          expect(result).toEqual({ allowed: false, error: 'Access denied to this organization' });
          expect(mockCreateActionIntent).not.toHaveBeenCalled();
        });

        it('an orgId the model adds does not move the intent off the row\'s org', async () => {
          mockResolveRowTarget.mockResolvedValue({ orgId: ORG_2, partnerId: null });
          const auth = reachOf('org-1', ORG_2);
          const session = makeActiveSession({ auth, toolAuth: auth });
          await createSessionPreToolUse(session)('manage_invoices', { action: 'void', orgId: 'org-1', invoiceId: DEVICE });
          expect(mockCreateActionIntent.mock.calls[0]![1]).toMatchObject({ orgId: ORG_2 });
        });

        it('a partner-wide row of the caller\'s own partner stays in the session org', async () => {
          const auth = reachOf('org-1', ORG_2);
          mockResolveRowTarget.mockResolvedValue({ orgId: null, partnerId: auth.partnerId });
          const session = makeActiveSession({ auth, toolAuth: auth });
          await createSessionPreToolUse(session)('manage_tenant_variables', { action: 'delete', variableId: DEVICE });
          expect(mockCreateActionIntent.mock.calls[0]![1]).toMatchObject({ orgId: 'org-1' });
        });

        it('a partner-wide row of another partner refuses like a missing row', async () => {
          mockResolveRowTarget.mockResolvedValue({ orgId: null, partnerId: '00000000-0000-4000-8000-0000000000ee' });
          const auth = reachOf('org-1', ORG_2);
          const session = makeActiveSession({ auth, toolAuth: auth });
          const result = await createSessionPreToolUse(session)('manage_tenant_variables', { action: 'delete', variableId: DEVICE });
          expect(result).toEqual({ allowed: false, error: 'Access denied to this organization' });
          expect(mockCreateActionIntent).not.toHaveBeenCalled();
        });

        it('a failed read refuses: never filed in the session org', async () => {
          mockResolveRowTarget.mockRejectedValue(new Error('connection reset'));
          const auth = reachOf('org-1', ORG_2);
          const session = makeActiveSession({ auth, toolAuth: auth });
          const result = await createSessionPreToolUse(session)('manage_invoices', { action: 'void', invoiceId: DEVICE });
          expect(result).toEqual({ allowed: false, error: 'The target of this action could not be read, so it was not filed.' });
          expect(mockCreateActionIntent).not.toHaveBeenCalled();
        });

        it('reach is the call\'s tool auth: a row only the session auth reaches refuses', async () => {
          mockResolveRowTarget.mockResolvedValue({ orgId: ORG_2, partnerId: null });
          const session = makeActiveSession({ auth: reachOf('org-1', ORG_2), toolAuth: reachOf('org-1') });
          const result = await createSessionPreToolUse(session)('manage_invoices', { action: 'void', invoiceId: DEVICE });
          expect(result).toEqual({ allowed: false, error: 'Access denied to this organization' });
          expect(mockCreateActionIntent).not.toHaveBeenCalled();
        });

        it('a call that resolves below Tier 3 is not refused here: no intent, the handler answers', async () => {
          vi.mocked(checkGuardrails).mockReturnValue({ allowed: true, tier: 1, requiresApproval: false, readOnly: true, description: 'Read' } as any);
          mockResolveRowTarget.mockResolvedValue({ orgId: ORG_9, partnerId: null });
          const auth = reachOf('org-1');
          const session = makeActiveSession({ auth, toolAuth: auth });
          const result = await createSessionPreToolUse(session)('manage_invoices', { action: 'void', invoiceId: DEVICE });
          expect(result).toMatchObject({ allowed: true });
        });
      });

      describe('a call that names its target as a device', () => {
        const guard = (overrides: Record<string, unknown> = {}) => vi.mocked(checkGuardrails).mockReturnValue({
          allowed: true, tier: 3, requiresApproval: true, approvalScope: 'four_eyes', description: 'Isolate a device', ...overrides,
        } as any);
        const call = async (toolName: string, input: Record<string, unknown>, ...orgIds: string[]) => {
          const auth = reachOf(...orgIds);
          const session = makeActiveSession({ auth, toolAuth: auth });
          return { session, result: await createSessionPreToolUse(session)(toolName, input) };
        };

        beforeEach(() => { guard(); });
        afterEach(() => {
          mockResolveDeviceTarget.mockReset();
          mockResolveApprovalOrgName.mockReset();
          mockResolveRowTarget.mockReset();
        });

        it('files the intent in the device\'s org and names that org on the card', async () => {
          mockResolveDeviceTarget.mockResolvedValue({ kind: 'one', orgId: ORG_2 });
          mockResolveApprovalOrgName.mockResolvedValue('Acme Dental');
          const { session } = await call('edr_endpoint_action', { action: 'isolate', deviceId: DEVICE }, 'org-1', ORG_2);
          expect(mockCreateActionIntent.mock.calls[0]![1]).toMatchObject({ orgId: ORG_2 });
          expect(publishedApprovalRequired(session).description).toBe('Isolate a device. Organization: Acme Dental.');
        });

        it('a device of the session org stays there, and the card says nothing extra', async () => {
          mockResolveDeviceTarget.mockResolvedValue({ kind: 'one', orgId: 'org-1' });
          const { session } = await call('edr_endpoint_action', { action: 'isolate', deviceId: DEVICE }, 'org-1', ORG_2);
          expect(mockCreateActionIntent.mock.calls[0]![1]).toMatchObject({ orgId: 'org-1' });
          expect(mockResolveApprovalOrgName).not.toHaveBeenCalled();
          expect(publishedApprovalRequired(session).description).toBe('Isolate a device');
        });

        it.each([
          ['out of reach', { kind: 'one', orgId: ORG_9 }, 'Access denied to this organization'],
          ['unknown', { kind: 'unknown', orgIds: [] }, 'Access denied to this organization'],
          ['unreadable', { kind: 'unreadable' }, 'The target of this action could not be read, so it was not filed.'],
          ['of several orgs', { kind: 'many', orgIds: ['org-1', ORG_2] }, 'The devices belong to more than one organization, and an approval covers one. Call the tool once per organization.'],
        ])('refuses devices %s before any approval card', async (_name, target, error) => {
          mockResolveDeviceTarget.mockResolvedValue(target);
          const { result } = await call('manage_patches', { action: 'rollback', deviceIds: [DEVICE] }, 'org-1', ORG_2);
          expect(result).toEqual({ allowed: false, error });
          expect(mockCreateActionIntent).not.toHaveBeenCalled();
        });

        it('a supervised call over several orgs, all in reach, stays in the session org', async () => {
          guard({ approvalScope: 'supervised' });
          mockResolveDeviceTarget.mockResolvedValue({ kind: 'many', orgIds: ['org-1', ORG_2] });
          await call('run_script', { scriptId: DEVICE, deviceIds: [DEVICE] }, 'org-1', ORG_2);
          expect(mockCreateActionIntent.mock.calls[0]![1]).toMatchObject({ orgId: 'org-1' });
        });

        it('devices outside the org the call names refuse', async () => {
          mockResolveDeviceTarget.mockResolvedValue({ kind: 'one', orgId: 'org-1' });
          const { result } = await call('s1_isolate_device', { orgId: ORG_2, deviceIds: [DEVICE] }, 'org-1', ORG_2);
          expect(result).toEqual({ allowed: false, error: 'The devices do not belong to the organization this call names. Use the organization of the devices.' });
          expect(mockCreateActionIntent).not.toHaveBeenCalled();
        });

        it('a Helper session, whose call is forced onto its own device, is not judged by the id it wrote', async () => {
          mockResolveDeviceTarget.mockResolvedValue({ kind: 'unknown', orgIds: [] });
          const auth = { ...reachOf('org-1'), helperDeviceId: DEVICE } as any;
          const result = await createSessionPreToolUse(makeActiveSession({ auth, toolAuth: auth }))('execute_command', { deviceId: ORG_9, commandType: 'list_processes' });
          expect(mockResolveDeviceTarget).not.toHaveBeenCalled();
          expect(result).not.toMatchObject({ error: 'Access denied to this organization' });
        });

        it('reads the card\'s device under the call\'s own reach, not the session org', async () => {
          mockResolveDeviceTarget.mockResolvedValue({ kind: 'one', orgId: ORG_2 });
          vi.mocked(withDbAccessContext).mockClear();
          await call('edr_endpoint_action', { action: 'isolate', deviceId: DEVICE }, 'org-1', ORG_2);
          expect(vi.mocked(withDbAccessContext).mock.calls.map(([context]) => context))
            .toContainEqual(expect.objectContaining({ scope: 'partner', accessibleOrgIds: ['org-1', ORG_2] }));
        });

        it('a call that files no intent reads no device here', async () => {
          guard({ tier: 1, requiresApproval: false, readOnly: true });
          await call('manage_services', { action: 'list', deviceId: DEVICE }, 'org-1');
          expect(mockResolveDeviceTarget).not.toHaveBeenCalled();
        });
      });

      it('a chat-only tool that names its org files its intent there and names that org on the card', async () => {
        mockResolveApprovalOrgName.mockResolvedValue('Acme Dental');
        const auth = reachOf('org-1', ORG_2);
        const session = makeActiveSession({ auth, toolAuth: auth });
        await createSessionPreToolUse(session)('m365_revoke_sessions', { orgId: ORG_2, userIdentifier: 'a@b.test' });
        const filed = mockCreateActionIntent.mock.calls[0]![1] as { orgId: string; reason: string };
        expect(filed.orgId).toBe(ORG_2);
        expect(filed.reason).toBe('Revoke all M365 sessions for a@b.test on Acme Dental.');
        mockResolveApprovalOrgName.mockReset();
      });

      it('set_sensitive_access naming an org out of reach refuses before any approval card (#11181)', async () => {
        const auth = reachOf('org-1', ORG_2);
        const session = makeActiveSession({ auth, toolAuth: auth });
        const result = await createSessionPreToolUse(session)(
          'manage_org_portal_settings',
          { action: 'set_sensitive_access', orgId: ORG_9, flags: { showPatches: true } },
        );
        expect(result).toEqual({ allowed: false, error: 'Access denied to this organization' });
        expect(mockCreateActionIntent).not.toHaveBeenCalled();
      });

      it('reach is the call\'s tool auth, not the session auth: an org only the session auth reaches refuses (#11181)', async () => {
        const session = makeActiveSession({ auth: reachOf('org-1', ORG_2), toolAuth: reachOf('org-1') });
        const result = await createSessionPreToolUse(session)('run_patch_plan', { orgId: ORG_2 });
        expect(result).toEqual({ allowed: false, error: 'Access denied to this organization' });
        expect(mockCreateActionIntent).not.toHaveBeenCalled();
      });

      it('a design tool naming its org as an ARGUMENT out of reach refuses like any argument (#11181)', async () => {
        mockResolveDesignTarget.mockResolvedValueOnce({ orgId: ORG_9, partnerId: null, fromArgument: true });
        const auth = reachOf('org-1');
        const session = makeActiveSession({ auth, toolAuth: auth });
        const result = await createSessionPreToolUse(session)('manage_fleet_designs', { action: 'run', orgId: ORG_9 });
        expect(result).toEqual({ allowed: false, error: 'Access denied to this organization' });
        expect(mockCreateActionIntent).not.toHaveBeenCalled();
      });

      it('a Tier-1 call naming an out-of-reach org is not refused here: no intent, the handler answers (#11181)', async () => {
        vi.mocked(checkGuardrails).mockReturnValue({ allowed: true, tier: 1, requiresApproval: false, readOnly: true, description: 'Read' } as any);
        const auth = reachOf('org-1');
        const session = makeActiveSession({ auth, toolAuth: auth });
        const result = await createSessionPreToolUse(session)('manage_org_portal_settings', { action: 'get', orgId: ORG_9 });
        expect(result).toMatchObject({ allowed: true });
      });

      // W16 PR B (#6786, #11181): these name the org through a row, so an approver of
      // org A is never approving a change to org B.
      describe('a design tool whose target lives in another org (W16 PR B, #11181)', () => {
        const SCHEDULE = '00000000-0000-4000-8000-0000000000b1';
        const RUN = '00000000-0000-4000-8000-0000000000b2';
        const fourEyes: Array<[string, Record<string, unknown>]> = [
          ['manage_ai_agent_schedules', { action: 'delete', scheduleId: SCHEDULE }],
          ['manage_fleet_designs', { action: 'apply', reportRunId: RUN, approval: {} }],
          ['manage_fleet_designs', { action: 'rollback', reportRunId: RUN }],
        ];

        beforeEach(() => {
          mockResolveDesignTarget.mockReset();
        });

        it.each(fourEyes)('%s %j files its intent in the org the row lives in, and the card carries the detail', async (toolName, input) => {
          mockResolveDesignTarget.mockResolvedValue({ orgId: ORG_2, partnerId: null, cardDetail: 'It covers 3 devices.' });
          const auth = reachOf('org-1', ORG_2);
          const session = makeActiveSession({ auth, toolAuth: auth });
          await createSessionPreToolUse(session)(toolName, input);
          expect(mockResolveDesignTarget).toHaveBeenCalledWith(toolName, input);
          expect(mockCreateActionIntent.mock.calls[0]![1]).toMatchObject({ toolName, orgId: ORG_2 });
          expect(mockCreateActionIntent.mock.calls[0]![1].reason).toContain('It covers 3 devices.');
        });

        it.each(fourEyes)('%s %j: a row outside reach stays in the session org, and nothing about it reaches the card', async (toolName, input) => {
          mockResolveDesignTarget.mockResolvedValue({ orgId: ORG_9, partnerId: null, cardDetail: 'It covers 3 devices.' });
          const auth = reachOf('org-1');
          const session = makeActiveSession({ auth, toolAuth: auth });
          await createSessionPreToolUse(session)(toolName, input);
          expect(mockCreateActionIntent.mock.calls[0]![1]).toMatchObject({ toolName, orgId: 'org-1' });
          expect(mockCreateActionIntent.mock.calls[0]![1].reason).not.toContain('3 devices');
        });

        it("a partner baseline stays in the session org; the card names its overrides only for the caller's own partner", async () => {
          const input = { action: 'delete', scheduleId: SCHEDULE };
          const auth = reachOf('org-1', ORG_2);
          const session = makeActiveSession({ auth, toolAuth: auth });

          mockResolveDesignTarget.mockResolvedValue({ orgId: null, partnerId: auth.partnerId, cardDetail: 'It also deletes 4 overrides.' });
          await createSessionPreToolUse(session)('manage_ai_agent_schedules', input);
          expect(mockCreateActionIntent.mock.calls[0]![1]).toMatchObject({ orgId: 'org-1' });
          expect(mockCreateActionIntent.mock.calls[0]![1].reason).toContain('It also deletes 4 overrides.');

          mockCreateActionIntent.mockClear();
          mockResolveDesignTarget.mockResolvedValue({ orgId: null, partnerId: 'another-partner', cardDetail: 'It also deletes 4 overrides.' });
          await createSessionPreToolUse(session)('manage_ai_agent_schedules', input);
          expect(mockCreateActionIntent.mock.calls[0]![1].reason).not.toContain('overrides.');
        });

        it('a failed lookup keeps the session org and files the intent: the handler refuses at release', async () => {
          const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
          const boom = new Error('db down');
          mockResolveDesignTarget.mockImplementation(async () => { throw boom; });
          const auth = reachOf('org-1', ORG_2);
          const session = makeActiveSession({ auth, toolAuth: auth });
          await createSessionPreToolUse(session)('manage_fleet_designs', { action: 'apply', reportRunId: RUN, approval: {} });
          expect(mockCreateActionIntent.mock.calls[0]![1]).toMatchObject({ orgId: 'org-1' });
          expect(mockCaptureException).toHaveBeenCalledWith(boom);
          // The approver must know the card is short, not read its silence as "nothing more to know".
          expect(mockCreateActionIntent.mock.calls[0]![1].reason).toContain('could not be loaded');
          errSpy.mockRestore();
        });

        it('any other tool never asks (control)', async () => {
          const auth = reachOf('org-1', ORG_2);
          const session = makeActiveSession({ auth, toolAuth: auth });
          await createSessionPreToolUse(session)('run_patch_plan', { orgId: ORG_2 });
          expect(mockResolveDesignTarget).not.toHaveBeenCalled();
        });
      });
    });

    // #10384: a partner-scope session bound to org-1 runs a reviewed proposal
    // that propose_script filed under org-2 (its target device's org). The
    // proposal is resolved within the call's reach, and the intent, the
    // approval card and the terminal outbox all follow the PROPOSAL's org,
    // which is the org consumeProposalForIntent / loadProposalForRelease and
    // the release ceiling key on.
    describe('run_script on a proposal outside the session org (#10384)', () => {
      const reachOf = (...orgIds: string[]) => makeAuth({
        scope: 'partner',
        orgId: null,
        accessibleOrgIds: orgIds,
        canAccessOrg: (orgId: string) => orgIds.includes(orgId),
      });
      const reviewed = { proposal: { riskTier: 'medium', strictHits: [] } };

      beforeEach(() => {
        mockProposalInReach.mockResolvedValue({ context: undefined, proposalOrgId: null });
        vi.mocked(checkGuardrails).mockReturnValue({
          allowed: true, tier: 3, requiresApproval: true, description: 'Run reviewed proposal',
        } as any);
        mockResolveScriptRunContext.mockResolvedValue(null);
        mockInsertReturning({ id: 'exec-x' });
        mockCreateActionIntent.mockResolvedValue(makeIntentSnapshot({ id: 'intent-x', approvalRequestIds: ['appr-x'] }));
        vi.mocked(db.update).mockReturnValue({
          set: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })),
        } as any);
      });

      it('looks the proposal up within the session tool reach and files the intent + card in the proposal org', async () => {
        mockProposalInReach.mockResolvedValueOnce({ context: reviewed, proposalOrgId: 'org-2' });
        mockWaitForIntentDecision.mockResolvedValue('rejected');
        const auth = reachOf('org-1', 'org-2');
        const session = makeActiveSession({ auth, toolAuth: auth });

        await createSessionPreToolUse(session)('run_script', { proposalId: 'p-x', deviceIds: ['d-2'] });

        expect(mockProposalInReach).toHaveBeenCalledWith({ proposalId: 'p-x', deviceIds: ['d-2'] }, expect.any(Function));
        const canAccessOrg = mockProposalInReach.mock.calls[0]![1] as (orgId: string) => boolean;
        expect(canAccessOrg('org-2')).toBe(true);
        expect(canAccessOrg('org-9')).toBe(false);
        expect(checkGuardrails).toHaveBeenCalledWith('run_script', expect.anything(), expect.objectContaining(reviewed));
        expect(mockCreateActionIntent.mock.calls[0]![1]).toMatchObject({ toolName: 'run_script', orgId: 'org-2' });
        expect(mockProposalApprovalSummary).toHaveBeenCalledWith(expect.objectContaining({ proposalId: 'p-x' }), 'org-2');
      });

      it('publishes the inline completion under the proposal org, and records the tier from the reviewed context', async () => {
        mockProposalInReach.mockResolvedValue({ context: reviewed, proposalOrgId: 'org-2' });
        mockWaitForIntentDecision.mockResolvedValue('approved');
        mockTransitionIntent.mockResolvedValue(true);
        const auth = reachOf('org-1', 'org-2');
        const session = makeActiveSession({ auth, toolAuth: auth });

        const input = { proposalId: 'p-x', deviceIds: ['d-2'] }; // one object, as the MCP handler passes it to both hooks (#11994)
        const pre = await createSessionPreToolUse(session)('run_script', input);
        expect(pre).toMatchObject({ allowed: true, intentId: 'intent-x' });
        vi.mocked(checkGuardrails).mockClear();
        await createSessionPostToolUse(session)('run_script', input, JSON.stringify({ results: {} }), false, 10);

        expect(mockPublishIntentTerminalOutbox).toHaveBeenCalledWith(
          expect.anything(),
          { id: 'intent-x', orgId: 'org-2', taskId: null, requestingFlowRunId: null },
          'intent_completed',
        );
        // The post hook's audit tier comes from the SAME reach-resolved
        // context: a session-org lookup would hand checkGuardrails
        // proposal_not_found, which fails closed to tier 4.
        expect(checkGuardrails).toHaveBeenCalledWith('run_script', expect.anything(), expect.objectContaining(reviewed));
      });

      afterAll(() => { mockProposalInReach.mockResolvedValue({ context: undefined, proposalOrgId: null }); });

      it('fails a cross-org intent whose release revalidation fails under the proposal org', async () => {
        mockProposalInReach.mockResolvedValueOnce({ context: reviewed, proposalOrgId: 'org-2' });
        mockWaitForIntentDecision.mockResolvedValue('approved');
        mockTransitionIntent.mockResolvedValue(true);
        mockRevalidateApprovedIntentForRelease.mockResolvedValueOnce({ ok: false, errorCode: 'actor_inactive' } as IntentReleaseRevalidation);
        const auth = reachOf('org-1', 'org-2');
        const session = makeActiveSession({ auth, toolAuth: auth });

        const res = await createSessionPreToolUse(session)('run_script', { proposalId: 'p-x', deviceIds: ['d-2'] });

        expect(res).toMatchObject({ allowed: false });
        expect(mockTransitionIntent).toHaveBeenCalledWith('intent-x', 'executing', 'failed', expect.objectContaining({ errorCode: 'actor_inactive' }));
        expect(mockPublishIntentTerminalOutbox).toHaveBeenCalledWith(
          expect.anything(),
          { id: 'intent-x', orgId: 'org-2', taskId: null, requestingFlowRunId: null },
          'intent_failed',
        );
      });

      it('keeps the session org for a library run_script (no proposal)', async () => {
        mockWaitForIntentDecision.mockResolvedValue('approved');
        mockTransitionIntent.mockResolvedValue(true);
        const auth = reachOf('org-1', 'org-2');
        const session = makeActiveSession({ auth, toolAuth: auth });

        const input = { scriptId: 'abcd1234-0000-0000-0000-000000000000', deviceIds: ['d-1'] }; // one object, as the MCP handler passes it to both hooks (#11994)
        await createSessionPreToolUse(session)('run_script', input);
        await createSessionPostToolUse(session)('run_script', input, JSON.stringify({ results: {} }), false, 10);

        expect(mockCreateActionIntent.mock.calls[0]![1]).toMatchObject({ toolName: 'run_script', orgId: 'org-1' });
        expect(mockPublishIntentTerminalOutbox).toHaveBeenCalledWith(
          expect.anything(),
          { id: 'intent-x', orgId: 'org-1', taskId: null, requestingFlowRunId: null },
          'intent_completed',
        );
      });

      // Wiring only: the reach logic itself is exercised against the real
      // loader in aiAgentSdk.wispCeiling.test.ts and guardrailContext.test.ts.
      it('hands an out-of-reach lookup (proposal_not_found) straight to the guardrail and raises no intent', async () => {
        mockProposalInReach.mockResolvedValueOnce({ context: { proposalDenyReason: 'proposal_not_found' }, proposalOrgId: null });
        vi.mocked(checkGuardrails).mockReturnValue({ allowed: false, tier: 3, reason: 'proposal_not_found' } as any);
        const auth = reachOf('org-1');
        const session = makeActiveSession({ auth, toolAuth: auth });

        const res = await createSessionPreToolUse(session)('run_script', { proposalId: 'p-far', deviceIds: ['d-9'] });

        expect(res).toEqual({ allowed: false, error: 'proposal_not_found' });
        expect(checkGuardrails).toHaveBeenCalledWith(
          'run_script', expect.anything(), expect.objectContaining({ proposalDenyReason: 'proposal_not_found' }),
        );
        expect(mockCreateActionIntent).not.toHaveBeenCalled();
      });
    });

    it('terminalizes a handler-thrown caller refusal as caller_verification_required with the typed result', async () => {
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true, tier: 3, requiresApproval: true, description: 'Disable user',
      } as any);
      mockInsertReturning({ id: 'exec-guard' });
      mockCreateActionIntent.mockResolvedValue(makeIntentSnapshot({ id: 'intent-guard', approvalRequestIds: ['appr-guard'] }));
      mockWaitForIntentDecision.mockResolvedValue('approved');
      mockTransitionIntent.mockResolvedValue(true);
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })),
      } as any);
      const session = makeActiveSession({ approvalMode: 'per_step' });
      const input = {}; // one object, as the MCP handler passes it to both hooks (#11994)
      await createSessionPreToolUse(session)('execute_command', input);

      const payload = {
        orgId: 'org-1', contactId: null, action: 'disable_user' as const,
        requiredTier: 2, reason: 'contact_fenced' as const, latest: null,
      };
      const refusal = { error: 'Caller verification required', requiresCallerVerification: payload };
      mockTransitionIntent.mockClear();
      await createSessionPostToolUse(session)(
        'execute_command', input, JSON.stringify(refusal), true, 5,
      );

      expect(mockTransitionIntent).toHaveBeenCalledWith('intent-guard', 'executing', 'failed', expect.objectContaining({
        errorCode: 'caller_verification_required',
        result: refusal,
      }));
    });

    it('keeps tool_execution_failed for an ordinary tool error that merely resembles a refusal without a payload', async () => {
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true, tier: 3, requiresApproval: true, description: 'Execute command',
      } as any);
      mockInsertReturning({ id: 'exec-plain-err' });
      mockCreateActionIntent.mockResolvedValue(makeIntentSnapshot({ id: 'intent-plain-err', approvalRequestIds: ['appr-pe'] }));
      mockWaitForIntentDecision.mockResolvedValue('approved');
      mockTransitionIntent.mockResolvedValue(true);
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })),
      } as any);
      const session = makeActiveSession({ approvalMode: 'per_step' });
      const input = {}; // one object, as the MCP handler passes it to both hooks (#11994)
      await createSessionPreToolUse(session)('execute_command', input);
      mockTransitionIntent.mockClear();
      await createSessionPostToolUse(session)(
        'execute_command', input, JSON.stringify({ error: 'Caller verification required' }), true, 5,
      );
      expect(mockTransitionIntent).toHaveBeenCalledWith('intent-plain-err', 'executing', 'failed', expect.objectContaining({
        errorCode: 'tool_execution_failed',
      }));
    });

    // ---------------------------------------------------------------------
    // #5232: a LOST executing -> terminal CAS after the tool already ran.
    // `transitionIntent` returns false and never throws, so before this the
    // inline path executed a real side effect and then discarded its result
    // with no log line, no Sentry event and no audit row — strictly more
    // silent than jobs/intentReleaseWorker.ts, which handles the same race.
    // ---------------------------------------------------------------------
    async function runInlineTier3WithCasOutcome(opts: {
      intentId: string;
      execId: string;
      casWon: boolean;
    }) {
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true,
        tier: 3,
        requiresApproval: true,
        description: 'Execute command',
      } as any);
      mockInsertReturning({ id: opts.execId });
      mockCreateActionIntent.mockResolvedValue(
        makeIntentSnapshot({ id: opts.intentId, approvalRequestIds: ['appr-cas'] }),
      );
      mockWaitForIntentDecision.mockResolvedValue('approved');
      // The approved -> executing release CAS must WIN, otherwise the session
      // never runs the tool and there is no post-execution race to test.
      mockTransitionIntent.mockResolvedValue(true);
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })),
      } as any);
      const session = makeActiveSession({ approvalMode: 'per_step' });
      const input = {}; // one object, as the MCP handler passes it to both hooks (#11994)

      const pre = await createSessionPreToolUse(session)('execute_command', input);
      expect(pre).toEqual({ allowed: true, intentId: opts.intentId, context: RELEASED_CONTEXT });

      // Only the TERMINAL CAS loses.
      mockTransitionIntent.mockClear();
      mockWriteAuditEvent.mockClear();
      mockCaptureException.mockClear();
      mockTransitionIntent.mockResolvedValue(opts.casWon);

      await createSessionPostToolUse(session)(
        'execute_command',
        input,
        JSON.stringify({ status: 'completed' }),
        false,
        10,
      );

      expect(mockTransitionIntent).toHaveBeenCalledWith(
        opts.intentId,
        'executing',
        'completed',
        expect.anything(),
      );
      return mockWriteAuditEvent.mock.calls.find(
        (c) => (c[1] as any)?.action === 'action_intent.executed',
      );
    }

    it('records a CAS-lost marker + Sentry event when the terminal CAS loses after the tool ran (#5232)', async () => {
      const marker = await runInlineTier3WithCasOutcome({
        intentId: 'intent-cas-lost',
        execId: 'exec-cas-lost',
        casWon: false,
      });

      // The side effect already happened and cannot be undone — but the
      // intent now carries someone else's terminal state, so the result this
      // execution produced is recorded nowhere. That must be loud.
      expect(marker).toBeDefined();
      expect(marker![1]).toMatchObject({
        orgId: 'org-1',
        resourceType: 'action_intent',
        resourceId: 'intent-cas-lost',
        result: 'failure',
        details: expect.objectContaining({
          actionName: 'execute_command',
          source: 'chat',
          errorCode: 'execution_cas_lost',
          intendedStatus: 'completed',
          // Pins WHICH of the five call sites lost — a copy-pasted label
          // would make the marker untriageable.
          casLabel: 'ai_sdk_inline_completion',
          executed: true,
        }),
      });
      expect(mockCaptureException).toHaveBeenCalled();
      // The Sentry tag must be the snake_case `cas_label` (allowlisted in
      // services/sentry.ts); a camelCase key is voided by the scrubber.
      expect(mockCaptureException.mock.calls[0]?.[2]).toEqual({
        cas_label: 'ai_sdk_inline_completion',
      });
    });

    it('writes NO CAS-lost marker when the terminal CAS wins (#5232)', async () => {
      // Discriminating control: without it, a helper that unconditionally
      // wrote the marker would satisfy the test above.
      const marker = await runInlineTier3WithCasOutcome({
        intentId: 'intent-cas-won',
        execId: 'exec-cas-won',
        casWon: true,
      });

      expect(marker).toBeUndefined();
      expect(mockCaptureException).not.toHaveBeenCalled();
    });

    // ---------------------------------------------------------------------
    // approvalMethod audit fidelity for the tier-3 scope split
    // (tier3-supervised-four-eyes design §4.2). `supervised_self` had NO test
    // anywhere: grepping for it in the suite hit only the route-side audit
    // detail, which is a different code path. These pin both halves of the
    // ternary AND membership in DECIDED_APPROVAL_METHODS — a supervised
    // intent is still an explicit human decision (the requester's own), so
    // it must audit `approved: true`, not be quietly demoted to `false` the
    // way an un-decided auto-execution is.
    // ---------------------------------------------------------------------
    async function runTier3AndReadAudit(opts: {
      approvalScope: 'supervised' | 'four_eyes';
      intentId: string;
      execId: string;
    }) {
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true,
        tier: 3,
        requiresApproval: true,
        description: 'Execute command',
        approvalScope: opts.approvalScope,
      } as any);
      mockInsertReturning({ id: opts.execId });
      mockCreateActionIntent.mockResolvedValue(
        makeIntentSnapshot({ id: opts.intentId, approvalRequestIds: ['appr-x'] }),
      );
      mockWaitForIntentDecision.mockResolvedValue('approved');
      mockTransitionIntent.mockResolvedValue(true);
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })),
      } as any);
      const session = makeActiveSession({ approvalMode: 'per_step', auditSnapshot: {} });

      const input = { deviceId: 'd-1' }; // one object, as the MCP handler passes it to both hooks (#11989)
      const pre = await createSessionPreToolUse(session)('execute_command', input);
      expect(pre).toEqual({ allowed: true, intentId: opts.intentId, context: RELEASED_CONTEXT });

      await createSessionPostToolUse(session)(
        'execute_command',
        input,
        JSON.stringify({ status: 'completed' }),
        false,
        10,
      );

      const auditCall = mockWriteAuditEvent.mock.calls.find(
        (c) => (c[1] as any)?.action === 'ai.tool.execute_command',
      );
      expect(auditCall).toBeDefined();
      return (auditCall![1] as any).details;
    }

    it('audits a SUPERVISED tier-3 release as approved:true / supervised_self', async () => {
      const details = await runTier3AndReadAudit({
        approvalScope: 'supervised',
        intentId: 'intent-sup',
        execId: 'exec-sup',
      });

      expect(details).toMatchObject({ approved: true, approvalMethod: 'supervised_self' });
    });

    it('audits a FOUR_EYES tier-3 release as approved:true / action_intent — the two scopes are not collapsed', async () => {
      // Asserted alongside the supervised case on purpose: a ternary that
      // returned one constant for both scopes would satisfy either test
      // alone. `approvalMethod` is the only place the audit trail records
      // whether a SECOND human signed off, so the two values must differ.
      const details = await runTier3AndReadAudit({
        approvalScope: 'four_eyes',
        intentId: 'intent-fe-audit',
        execId: 'exec-fe-audit',
      });

      expect(details).toMatchObject({ approved: true, approvalMethod: 'action_intent' });
    });

    // #9530: when the durable release worker wins the approved -> executing
    // claim, the pre-tool-use gate hands off and returned BEFORE recording the
    // approval method, so the `ai.tool.<name>` audit row said approved:false /
    // approvalMethod:'unknown' two seconds after `action_intent.approved`
    // recorded the human's decision for the same call.
    for (const scope of [
      { approvalScope: 'supervised' as const, method: 'supervised_self' },
      { approvalScope: 'four_eyes' as const, method: 'action_intent' },
    ]) {
      it(`audits a HAND-OFF (worker won the claim) as approved:true / ${scope.method}`, async () => {
        vi.mocked(checkGuardrails).mockReturnValue({
          allowed: true,
          tier: 3,
          requiresApproval: true,
          description: 'Execute command',
          approvalScope: scope.approvalScope,
        } as any);
        mockInsertReturning({ id: `exec-handoff-${scope.method}` });
        mockCreateActionIntent.mockResolvedValue(
          makeIntentSnapshot({ id: `intent-handoff-${scope.method}`, approvalRequestIds: ['appr-h'] }),
        );
        mockWaitForIntentDecision.mockResolvedValue('approved');
        mockTransitionIntent.mockResolvedValue(false); // the worker won the CAS
        mockWaitForIntentTerminalOutcome.mockResolvedValueOnce({ status: 'completed', errorCode: null, result: null });
        vi.mocked(db.update).mockReturnValue({
          set: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })),
        } as any);
        const session = makeActiveSession({ approvalMode: 'per_step', auditSnapshot: {} });

        const input = { deviceId: 'd-1' }; // one object, as the MCP handler passes it to both hooks (#11989)
        const pre = (await createSessionPreToolUse(session)('execute_command', input)) as {
          allowed: boolean;
          error: string;
          handoff?: string;
        };
        expect(pre.allowed).toBe(false);
        expect(pre.handoff).toBe(APPROVED_COMPLETED_STATUS);

        await createSessionPostToolUse(session)(
          'execute_command',
          input,
          JSON.stringify({ status: APPROVED_COMPLETED_STATUS, message: pre.error }),
          false,
          0,
          undefined,
          APPROVED_COMPLETED_STATUS,
        );

        const auditCall = mockWriteAuditEvent.mock.calls.find(
          (c) => (c[1] as any)?.action === 'ai.tool.execute_command',
        );
        expect((auditCall![1] as any).details).toMatchObject({
          approved: true,
          approvalMethod: scope.method,
          toolOutcome: APPROVED_COMPLETED_STATUS,
        });
      });
    }

    it('audits a HAND-OFF whose worker execution FAILED as approved:true with the failure outcome', async () => {
      // The human approved; the worker then failed it. The audit row must keep
      // both facts — approved, and approved_failed / result:failure — rather
      // than demoting the approval because the action did not take effect.
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true,
        tier: 3,
        requiresApproval: true,
        description: 'Execute command',
        approvalScope: 'four_eyes',
      } as any);
      mockInsertReturning({ id: 'exec-handoff-failed' });
      mockCreateActionIntent.mockResolvedValue(
        makeIntentSnapshot({ id: 'intent-handoff-failed', approvalRequestIds: ['appr-hf'] }),
      );
      mockWaitForIntentDecision.mockResolvedValue('approved');
      mockTransitionIntent.mockResolvedValue(false);
      mockWaitForIntentTerminalOutcome.mockResolvedValueOnce({
        status: 'failed',
        errorCode: 'tool_returned_error',
        result: { error: 'guardrail refused' },
      });
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })),
      } as any);
      const session = makeActiveSession({ approvalMode: 'per_step', auditSnapshot: {} });

      const input = { deviceId: 'd-1' }; // one object, as the MCP handler passes it to both hooks (#11989)
      const pre = (await createSessionPreToolUse(session)('execute_command', input)) as {
        error: string;
        handoff?: string;
      };
      expect(pre.handoff).toBe(APPROVED_FAILED_STATUS);

      await createSessionPostToolUse(session)(
        'execute_command',
        input,
        JSON.stringify({ status: APPROVED_FAILED_STATUS, message: pre.error }),
        true,
        0,
        undefined,
        APPROVED_FAILED_STATUS,
      );

      const auditCall = mockWriteAuditEvent.mock.calls.find(
        (c) => (c[1] as any)?.action === 'ai.tool.execute_command',
      );
      expect(auditCall![1]).toMatchObject({
        result: 'failure',
        details: { approved: true, approvalMethod: 'action_intent', toolOutcome: APPROVED_FAILED_STATUS },
      });
    });

    it('defaults to action_intent when the guardrail carries no approvalScope (never the weaker supervised_self)', async () => {
      // Fail-safe direction: an unclassified tier-3 tool must not be recorded
      // as self-approved. Mirrors intentService.ts's own default-to-four_eyes
      // rule for the same reason.
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true,
        tier: 3,
        requiresApproval: true,
        description: 'Execute command',
      } as any);
      mockInsertReturning({ id: 'exec-unscoped' });
      mockCreateActionIntent.mockResolvedValue(
        makeIntentSnapshot({ id: 'intent-unscoped', approvalRequestIds: ['appr-u'] }),
      );
      mockWaitForIntentDecision.mockResolvedValue('approved');
      mockTransitionIntent.mockResolvedValue(true);
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })),
      } as any);
      const session = makeActiveSession({ approvalMode: 'per_step', auditSnapshot: {} });

      const input = { deviceId: 'd-1' }; // one object, as the MCP handler passes it to both hooks (#11989)
      await createSessionPreToolUse(session)('execute_command', input);
      await createSessionPostToolUse(session)(
        'execute_command',
        input,
        JSON.stringify({ status: 'completed' }),
        false,
        10,
      );

      const auditCall = mockWriteAuditEvent.mock.calls.find(
        (c) => (c[1] as any)?.action === 'ai.tool.execute_command',
      );
      expect((auditCall![1] as any).details).toMatchObject({
        approved: true,
        approvalMethod: 'action_intent',
      });
    });

    it('CASes the intent executing -> failed with an error code when the inline tool call fails', async () => {
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true,
        tier: 3,
        requiresApproval: true,
        description: 'Execute command',
      } as any);
      mockInsertReturning({ id: 'exec-7' });
      mockCreateActionIntent.mockResolvedValue(makeIntentSnapshot({ id: 'intent-7', approvalRequestIds: ['appr-7'] }));
      mockWaitForIntentDecision.mockResolvedValue('approved');
      mockTransitionIntent.mockResolvedValue(true);
      const mockSet = vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) }));
      vi.mocked(db.update).mockReturnValue({ set: mockSet } as any);
      const session = makeActiveSession({ approvalMode: 'per_step' });

      const input = {}; // one object, as the MCP handler passes it to both hooks (#11994)
      const preResult = await createSessionPreToolUse(session)('execute_command', input);
      expect(preResult).toEqual({ allowed: true, intentId: 'intent-7', context: RELEASED_CONTEXT });

      mockTransitionIntent.mockClear();
      const postToolUse = createSessionPostToolUse(session);
      await postToolUse('execute_command', input, JSON.stringify({ error: 'boom' }), true, 10);

      // error_code is a stable, categorized short code (matches the durable
      // release worker's vocabulary) — never the raw, unbounded tool error
      // text. The raw message still lands in `result` for diagnosis.
      expect(mockTransitionIntent).toHaveBeenCalledWith('intent-7', 'executing', 'failed', expect.objectContaining({
        executedAt: expect.any(Date),
        errorCode: 'tool_execution_failed',
        result: expect.objectContaining({ error: 'boom' }),
      }));
    });

    it('does not touch any intent from postToolUse when this session never won an inline release CAS', async () => {
      // Tier >= 2 so postToolUse takes the update branch that takes this
      // call's releasedIntents record — but preToolUse was never called for
      // this call (e.g. a Tier-3 call that lost the CAS / timed out earlier),
      // so nothing was recorded for it.
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true,
        tier: 2,
        requiresApproval: false,
      } as any);
      const mockSet = vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) }));
      vi.mocked(db.update).mockReturnValue({ set: mockSet } as any);
      mockInsertValues();
      const session = makeActiveSession();
      const postToolUse = createSessionPostToolUse(session);

      await postToolUse('take_screenshot', {}, JSON.stringify({ status: 'completed' }), false, 5);

      expect(mockTransitionIntent).not.toHaveBeenCalled();
    });
  });

  describe('Tier 2 per_step: legacy lightweight approval bridge (regression fix)', () => {
    beforeEach(() => {
      mockCreateActionIntent.mockReset();
      mockWaitForIntentDecision.mockReset();
      mockTransitionIntent.mockReset();
    });

    it('inserts a linked approval_requests row, waits via waitForApproval, and executes on approve — WITHOUT creating an action intent', async () => {
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true,
        tier: 2,
        requiresApproval: false,
        description: 'Take screenshot',
      } as any);
      const { values } = mockInsertReturning({ id: 'exec-2' });
      mockGetUserPushTokens.mockResolvedValue([
        { token: 'ExponentPushToken[abc]', platform: 'ios', provider: 'expo' },
      ]);
      mockDispatchApprovalPushToTokens.mockResolvedValue({ tokensFound: 1, dispatched: 1, errors: 0 });
      vi.mocked(waitForApproval).mockResolvedValue(true);
      const mockSet = vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) }));
      vi.mocked(db.update).mockReturnValue({ set: mockSet } as any);
      const session = makeActiveSession({ approvalMode: 'per_step' });

      const result = await createSessionPreToolUse(session)('take_screenshot', { deviceId: 'd-1' });

      expect(result).toEqual({ allowed: true });

      // Both inserts fire: ai_tool_executions THEN approval_requests (old
      // direct bridge — NOT createActionIntent).
      expect(values).toHaveBeenCalledWith(expect.objectContaining({
        sessionId: 'session-1',
        toolName: 'take_screenshot',
        status: 'pending',
      }));
      expect(values).toHaveBeenCalledWith(expect.objectContaining({
        userId: 'user-1',
        executionId: 'exec-2',
        requestingClientLabel: 'Breeze AI',
        actionToolName: 'take_screenshot',
        riskTier: 'medium',
        status: 'pending',
      }));

      // Push dispatched (best-effort), same as the pre-Task-8 behavior.
      expect(mockGetUserPushTokens).toHaveBeenCalledWith('user-1');
      expect(mockDispatchApprovalPushToTokens).toHaveBeenCalled();

      expect(session.eventBus.publish).toHaveBeenCalledWith(expect.objectContaining({
        type: 'approval_required',
        executionId: 'exec-2',
        toolName: 'take_screenshot',
        description: 'Take screenshot',
      }));
      // Legacy Tier-2 per_step bridge is NOT intent-backed — the web chat
      // card must still show a normal self-approve button for this one.
      const publishedEvent = vi.mocked(session.eventBus.publish).mock.calls
        .map(([evt]: [any]) => evt)
        .find((evt: any) => evt.type === 'approval_required');
      expect((publishedEvent as any)?.intentBacked).toBeUndefined();

      expect(waitForApproval).toHaveBeenCalledWith('exec-2', 300_000, expect.any(AbortSignal), expect.any(Object));
      expect(mockSet).toHaveBeenCalledWith({ status: 'executing' });

      // THE REGRESSION: Tier 2 under per_step must never route through the
      // durable action-intents layer — createActionIntent throws
      // ActionIntentTierError('tool_not_tier3') for anything below Tier 3.
      expect(mockCreateActionIntent).not.toHaveBeenCalled();
      expect(mockWaitForIntentDecision).not.toHaveBeenCalled();
      expect(mockTransitionIntent).not.toHaveBeenCalled();
    });

    it('fails closed when the requester loses the underlying tool authority while awaiting self-approval', async () => {
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true, tier: 2, requiresApproval: true, description: 'Take screenshot',
      } as any);
      mockInsertReturning({ id: 'exec-live-deny' });
      vi.mocked(waitForApproval).mockResolvedValue(true);
      mockResolveLiveSessionToolAuthority.mockResolvedValueOnce({
        ok: false,
        reason: 'Insufficient permissions: requires devices.control',
      });
      const mockSet = vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) }));
      vi.mocked(db.update).mockReturnValue({ set: mockSet } as any);
      const session = makeActiveSession({ approvalMode: 'per_step', auditSnapshot: {} });

      const result = await createSessionPreToolUse(session)('take_screenshot', { deviceId: 'd-1' });

      expect(result).toEqual({ allowed: false, error: 'Authorization changed while awaiting approval; the action was not executed.' });
      expect(mockResolveLiveSessionToolAuthority).toHaveBeenCalledTimes(1);
      expect(mockSet).toHaveBeenCalledWith(expect.objectContaining({ status: 'rejected' }));
      expect(mockSet).not.toHaveBeenCalledWith(expect.objectContaining({ status: 'executing' }));
      expect(mockWriteAuditEvent).toHaveBeenCalledWith(undefined, expect.objectContaining({
        action: 'ai.security.tool_authority_changed',
        result: 'failure',
      }));
    });

    it('returns allowed:false without creating an action intent when rejected or timed out', async () => {
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true,
        tier: 2,
        requiresApproval: false,
        description: 'Take screenshot',
      } as any);
      mockInsertReturning({ id: 'exec-3' });
      mockGetUserPushTokens.mockResolvedValue([]);
      vi.mocked(waitForApproval).mockResolvedValue(false);
      const session = makeActiveSession({ approvalMode: 'per_step' });

      const result = await createSessionPreToolUse(session)('take_screenshot', {});

      expect(result).toEqual({ allowed: false, error: 'Tool execution was rejected or timed out' });
      expect(mockCreateActionIntent).not.toHaveBeenCalled();
    });

    it('does not record a released intent for the call, so the postToolUse completion-CAS stays a no-op', async () => {
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true,
        tier: 2,
        requiresApproval: false,
        description: 'Take screenshot',
      } as any);
      mockInsertReturning({ id: 'exec-4' });
      mockGetUserPushTokens.mockResolvedValue([]);
      vi.mocked(waitForApproval).mockResolvedValue(true);
      const mockSet = vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) }));
      vi.mocked(db.update).mockReturnValue({ set: mockSet } as any);
      const session = makeActiveSession({ approvalMode: 'per_step' });

      const preResult = await createSessionPreToolUse(session)('take_screenshot', {});
      expect(preResult).toEqual({ allowed: true });

      mockTransitionIntent.mockClear();
      const postToolUse = createSessionPostToolUse(session);
      await postToolUse('take_screenshot', {}, JSON.stringify({ status: 'completed' }), false, 5);

      expect(mockTransitionIntent).not.toHaveBeenCalled();
    });
  });

  it('fails closed and aborts an approved plan before a Tier-2 step can use stale site authority', async () => {
    vi.mocked(checkGuardrails).mockReturnValue({
      allowed: true, tier: 2, requiresApproval: true, description: 'Take screenshot',
    } as any);
    mockResolveLiveSessionToolAuthority.mockResolvedValueOnce({
      ok: false,
      reason: 'Site authority changed',
    });
    const session = makeActiveSession({
      approvalMode: 'action_plan',
      auditSnapshot: {},
      activePlanId: 'plan-live-deny',
      planApproval: { planId: 'plan-live-deny', executionId: 'exec-plan', approvalRequestId: 'req-plan', riskTier: 'medium', approved: true },
      approvedPlanSteps: new Map([[0, { toolName: 'take_screenshot', input: { deviceId: 'd-1' } }]]),
    });

    const result = await createSessionPreToolUse(session)('take_screenshot', { deviceId: 'd-1' });

    expect(result).toEqual({ allowed: false, error: 'Authorization changed after plan approval; the action was not executed.' });
    expect(session.activePlanId).toBeNull();
    expect(session.eventBus.publish).toHaveBeenCalledWith(expect.objectContaining({
      type: 'plan_complete', status: 'aborted',
    }));
    expect(session.eventBus.publish).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'plan_step_start' }));
    expect(mockWriteAuditEvent).toHaveBeenCalledWith(undefined, expect.objectContaining({
      action: 'ai.security.tool_authority_changed',
      result: 'failure',
    }));
  });

  it('revalidates live authority at the auto-approve release point and fails closed', async () => {
    vi.mocked(checkGuardrails).mockReturnValue({
      allowed: true, tier: 2, requiresApproval: false, description: 'Take screenshot',
    } as any);
    mockResolveLiveSessionToolAuthority.mockResolvedValueOnce({
      ok: false,
      reason: 'User is no longer active',
    });
    const session = makeActiveSession({ approvalMode: 'auto_approve', auditSnapshot: {} });

    const result = await createSessionPreToolUse(session)('take_screenshot', { deviceId: 'd-1' });

    // Release point #1: auto_approve / readOnlyAutoExec. This branch has no
    // approval prompt at all, so without revalidation a revoked user's queued
    // Tier-2 tool would execute on the session's start-time snapshot.
    expect(result).toEqual({
      allowed: false,
      error: 'Authorization changed before execution; the action was not executed.',
    });
    expect(mockResolveLiveSessionToolAuthority).toHaveBeenCalledTimes(1);
    expectOnlyTheRefusalRow();
    expect(mockWriteAuditEvent).toHaveBeenCalledWith(undefined, expect.objectContaining({
      action: 'ai.security.tool_authority_changed',
      result: 'failure',
    }));
  });

  it('fails closed when the live authority revalidation itself throws', async () => {
    vi.mocked(checkGuardrails).mockReturnValue({
      allowed: true, tier: 2, requiresApproval: false, description: 'Take screenshot',
    } as any);
    mockResolveLiveSessionToolAuthority.mockRejectedValueOnce(new Error('db unreachable'));
    const session = makeActiveSession({ approvalMode: 'auto_approve', auditSnapshot: {} });

    const result = await createSessionPreToolUse(session)('take_screenshot', { deviceId: 'd-1' });

    // A revalidation that cannot complete must DENY, never fall through to the
    // stale snapshot — a database blip would otherwise reopen the whole window.
    expect(result).toEqual({
      allowed: false,
      error: 'Authorization changed before execution; the action was not executed.',
    });
    expectOnlyTheRefusalRow();
    expect(mockWriteAuditEvent).toHaveBeenCalledWith(undefined, expect.objectContaining({
      action: 'ai.security.tool_authority_changed',
      result: 'failure',
      errorMessage: 'Live authority revalidation failed',
    }));
  });

  it('updates the session authority in place when live revalidation succeeds', async () => {
    vi.mocked(checkGuardrails).mockReturnValue({
      allowed: true, tier: 2, requiresApproval: false, description: 'Take screenshot',
    } as any);
    const freshAuth = { ...makeAuth({ scope: 'organization' }), token: { roleId: 'role-fresh' } } as any;
    const freshToolAuth = { ...freshAuth, accessibleOrgIds: ['org-1'] } as any;
    mockResolveLiveSessionToolAuthority.mockResolvedValueOnce({
      ok: true, auth: freshAuth, toolAuth: freshToolAuth,
    });
    mockInsertReturning({ id: 'exec-live-ok' });
    const session = makeActiveSession({ approvalMode: 'auto_approve', auditSnapshot: {} });

    const result = await createSessionPreToolUse(session)('take_screenshot', { deviceId: 'd-1' });

    expect(result).toEqual({ allowed: true });
    // The refreshed authority must REPLACE the snapshot, or the tool still
    // runs on stale reach even though revalidation passed.
    expect(session.auth).toBe(freshAuth);
    expect(session.toolAuth).toBe(freshToolAuth);
    expect(mockWriteAuditEvent).not.toHaveBeenCalledWith(undefined, expect.objectContaining({
      action: 'ai.security.tool_authority_changed',
    }));
  });

  it('blocks tools outside the session allowlist before approval handling', async () => {
    const session = makeActiveSession({
      approvalMode: 'auto_approve',
      allowedTools: ['mcp__breeze__query_devices'],
    });

    const result = await createSessionPreToolUse(session)('execute_command', {});

    expect(result).toEqual({
      allowed: false,
      error: "Tool 'execute_command' is not allowed for this session",
    });
    expect(checkGuardrails).not.toHaveBeenCalled();
    expectOnlyTheRefusalRow();
  });

  describe('helper sessions (PAM governance, Phase 1)', () => {
    function makeHelperSession(overrides: Record<string, unknown> = {}) {
      return makeActiveSession({
        auth: makeAuth({
          scope: 'organization',
          helperDeviceId: 'device-7',
          user: { id: 'device-7', email: 'helper@host-01', name: 'HOST-01' },
        } as any),
        approvalMode: 'per_step',
        ...overrides,
      });
    }

    it('routes tier-2 tools through PAM governance, skipping the approval_requests bridge and push', async () => {
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true,
        tier: 2,
        requiresApproval: false,
        description: 'Take screenshot',
      } as any);
      const { values } = mockInsertReturning({ id: 'exec-h1' });
      mockDecideHelperToolAction.mockResolvedValue('pending');
      vi.mocked(waitForApproval).mockResolvedValue(true);
      const mockSet = vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) }));
      vi.mocked(db.update).mockReturnValue({ set: mockSet } as any);
      const session = makeHelperSession();

      const result = await createSessionPreToolUse(session)('take_screenshot', { deviceId: 'forged' });

      expect(result).toEqual({ allowed: true });
      // Only the ai_tool_executions insert — NO approval_requests row.
      expect(values).toHaveBeenCalledTimes(1);
      expect(values).toHaveBeenCalledWith(expect.objectContaining({
        sessionId: 'session-1',
        toolName: 'take_screenshot',
        status: 'pending',
      }));
      expect(mockGetUserPushTokens).not.toHaveBeenCalled();
      expect(mockDispatchApprovalPushToTokens).not.toHaveBeenCalled();

      expect(mockDecideHelperToolAction).toHaveBeenCalledWith({
        orgId: 'org-1',
        deviceId: 'device-7',
        executionId: 'exec-h1',
        toolName: 'take_screenshot',
        toolInput: { deviceId: 'forged' },
        riskTier: 2,
        subjectUsername: 'HOST-01',
      });

      // SSE event marks the approval as admin-side, decided by someone else (#10416).
      expect(session.eventBus.publish).toHaveBeenCalledWith(expect.objectContaining({
        type: 'approval_required',
        executionId: 'exec-h1',
        requiresAdminApproval: true,
        waitingOn: 'other_approvers',
      }));

      expect(waitForApproval).toHaveBeenCalledWith('exec-h1', 300_000, expect.any(AbortSignal), expect.any(Object));
      // Marked executing after approval.
      expect(mockSet).toHaveBeenCalledWith({ status: 'executing' });
    });

    it('policy auto-deny short-circuits without waiting', async () => {
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true,
        tier: 3,
        requiresApproval: true,
        description: 'Execute command',
      } as any);
      mockInsertReturning({ id: 'exec-h2' });
      mockDecideHelperToolAction.mockResolvedValue('denied');
      const session = makeHelperSession();

      const result = await createSessionPreToolUse(session)('execute_command', {});

      expect(result).toEqual({
        allowed: false,
        error: 'This action was denied by organization policy',
      });
      expect(waitForApproval).not.toHaveBeenCalled();
    });

    it('rejection or timeout after pending decision denies the tool', async () => {
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true,
        tier: 3,
        requiresApproval: true,
        description: 'Execute command',
      } as any);
      mockInsertReturning({ id: 'exec-h3' });
      mockDecideHelperToolAction.mockResolvedValue('pending');
      vi.mocked(waitForApproval).mockResolvedValue(false);
      const session = makeHelperSession();

      const result = await createSessionPreToolUse(session)('execute_command', {});

      expect(result).toEqual({
        allowed: false,
        error: 'Tool execution was rejected or timed out awaiting administrator approval',
      });
    });

    it('auto_approve session mode cannot bypass PAM for helper sessions', async () => {
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true,
        tier: 2,
        requiresApproval: false,
        description: 'Take screenshot',
      } as any);
      const { values } = mockInsertReturning({ id: 'exec-h4' });
      mockDecideHelperToolAction.mockResolvedValue('auto_approved');
      vi.mocked(waitForApproval).mockResolvedValue(true);
      const mockSet = vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) }));
      vi.mocked(db.update).mockReturnValue({ set: mockSet } as any);
      const session = makeHelperSession({ approvalMode: 'auto_approve' });

      const result = await createSessionPreToolUse(session)('take_screenshot', {});

      expect(result).toEqual({ allowed: true });
      // Went through governance, not the auto-approve 'executing' fast path.
      expect(mockDecideHelperToolAction).toHaveBeenCalled();
      expect(values).toHaveBeenCalledWith(expect.objectContaining({ status: 'pending' }));
      expect(waitForApproval).toHaveBeenCalled();
    });
  });

  it('matches session allowlists across MCP server prefixes', async () => {
    vi.mocked(checkGuardrails).mockReturnValue({
      allowed: true,
      tier: 2,
      requiresApproval: false,
      description: 'Execute allowed custom tool',
    } as any);
    const values = mockInsertValues();
    const session = makeActiveSession({
      approvalMode: 'auto_approve',
      allowedTools: ['mcp__script_builder__take_screenshot'],
    });

    const result = await createSessionPreToolUse(session)('take_screenshot', {});

    expect(result).toEqual({ allowed: true });
    expect(values).toHaveBeenCalledWith(expect.objectContaining({
      toolName: 'take_screenshot',
      status: 'executing',
    }));
  });

  // #4883: script builder exposes `execute_script_on_device` but dispatches to
  // the `run_script` handler. The session allowlist only ever holds the exposed
  // MCP name, so the gate must be told which name the session actually granted
  // — checking the handler name denied every Script Builder test run before
  // tier/approval logic ran at all.
  describe('#4883: tools exposed under a different name than their handler', () => {
    const SCRIPT_BUILDER_ALLOWLIST = ['mcp__script_builder__execute_script_on_device'];

    it('allows the call when the EXPOSED MCP name is on the allowlist', async () => {
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true,
        tier: 2,
        requiresApproval: false,
        description: 'Run script on device',
      } as any);
      const values = mockInsertValues();
      const session = makeActiveSession({
        approvalMode: 'auto_approve',
        allowedTools: SCRIPT_BUILDER_ALLOWLIST,
      });

      const result = await createSessionPreToolUse(session)(
        'run_script',
        { scriptId: 'script-1' },
        'mcp__script_builder__execute_script_on_device',
      );

      expect(result).toEqual({ allowed: true });
      // Only the allowlist check moved to the exposed name. Tier, RBAC and the
      // audit row still describe the capability that actually runs.
      // Third arg is the proposal guardrail context — undefined for a library run.
      expect(checkGuardrails).toHaveBeenCalledWith('run_script', { scriptId: 'script-1' }, undefined);
      expect(checkToolPermission).toHaveBeenCalledWith(
        'run_script',
        { scriptId: 'script-1' },
        session.auth,
      );
      expect(values).toHaveBeenCalledWith(expect.objectContaining({
        toolName: 'run_script',
        status: 'executing',
      }));
    });

    it('does not widen the allowlist — the bare handler name alone is still denied', async () => {
      const session = makeActiveSession({
        approvalMode: 'auto_approve',
        allowedTools: SCRIPT_BUILDER_ALLOWLIST,
      });

      const result = await createSessionPreToolUse(session)('run_script', {});

      expect(result).toEqual({
        allowed: false,
        error: "Tool 'run_script' is not allowed for this session",
      });
      expect(checkGuardrails).not.toHaveBeenCalled();
      expectOnlyTheRefusalRow();
    });

    // The exposed name is AUTHORITATIVE. A session that somehow granted only
    // the handler alias must not thereby gain the tool the model actually
    // calls — this is the case that goes green if createSessionPreToolUse
    // reverts to checking `toolName`, so it pins the direction of the fix and
    // not just its effect.
    it('denies when only the HANDLER name is granted and the exposed name is not', async () => {
      const session = makeActiveSession({
        approvalMode: 'auto_approve',
        allowedTools: ['mcp__script_builder__run_script'],
      });

      const result = await createSessionPreToolUse(session)(
        'run_script',
        { scriptId: 'script-1' },
        'mcp__script_builder__execute_script_on_device',
      );

      expect(result).toEqual({
        allowed: false,
        error: "Tool 'execute_script_on_device' is not allowed for this session",
      });
      expect(checkGuardrails).not.toHaveBeenCalled();
      expectOnlyTheRefusalRow();
    });

    it('rejects an exposed name the session never granted', async () => {
      const session = makeActiveSession({
        approvalMode: 'auto_approve',
        allowedTools: SCRIPT_BUILDER_ALLOWLIST,
      });

      const result = await createSessionPreToolUse(session)(
        'take_screenshot',
        {},
        'mcp__script_builder__take_screenshot',
      );

      // Named by the model-facing tool, not the internal handler, so the
      // assistant can tell the user which capability it lacks.
      expect(result).toEqual({
        allowed: false,
        error: "Tool 'take_screenshot' is not allowed for this session",
      });
      expect(checkGuardrails).not.toHaveBeenCalled();
      expectOnlyTheRefusalRow();
    });
  });

  describe('plan-step shortcut is gated on effective tier', () => {
    // A "still shortcuts an effective-tier-1 step" case originally lived here.
    // Removed: tier 1 never enters the `guardrailCheck.tier >= 2` block at
    // all (:313), so the whole plan-shortcut code path — gate included — is
    // unreached. The assertions (`allowed:true`, createActionIntent not
    // called) would pass identically with the gate deleted, the plan block
    // deleted, or the gate set to `tier < 0`; it proved nothing about this
    // change. The real "shortcut still works for an eligible tool" case is
    // covered below by "still takes the plan shortcut for a non-secret,
    // effective-tier-2 tool".
    it.each(['action_plan', 'hybrid_plan'] as const)(
      'does NOT shortcut a statically-tier-3 step in %s mode',
      async (mode) => {
        vi.mocked(checkGuardrails).mockReturnValue({
          allowed: true,
          tier: 3,
          requiresApproval: true,
          description: 'Execute command',
        } as any);
        mockInsertReturning({ id: 'exec-gate-1' });
        mockCreateActionIntent.mockResolvedValue(
          makeIntentSnapshot({ id: 'intent-gate-1', approvalRequestIds: ['appr-gate-1'] }),
        );
        mockWaitForIntentDecision.mockResolvedValue('rejected');
        vi.mocked(db.update).mockReturnValue({
          set: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })),
        } as any);
        const session = makeActiveSession({
          approvalMode: mode,
          activePlanId: 'plan-1',
          approvedPlanSteps: new Map([[0, { toolName: 'execute_command', input: { command: 'whoami' } }]]),
        });

        await createSessionPreToolUse(session)('execute_command', { command: 'whoami' });

        expect(mockCreateActionIntent).toHaveBeenCalled();
      },
    );

    // THE test that distinguishes a correct implementation from one that reads
    // the base TOOL_TIERS map: file_operations is tier 1 statically and tier 3
    // only because action === 'read' is in TIER3_ACTIONS (aiGuardrails.ts:89-126).
    it('does NOT shortcut an ACTION-ESCALATED tier-3 step', async () => {
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true,
        tier: 3, // effective tier, post action-escalation
        requiresApproval: true,
        description: 'Read file',
      } as any);
      mockInsertReturning({ id: 'exec-gate-2' });
      mockCreateActionIntent.mockResolvedValue(
        makeIntentSnapshot({ id: 'intent-gate-2', approvalRequestIds: ['appr-gate-2'] }),
      );
      mockWaitForIntentDecision.mockResolvedValue('rejected');
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })),
      } as any);
      const session = makeActiveSession({
        approvalMode: 'action_plan',
        activePlanId: 'plan-1',
        approvedPlanSteps: new Map([
          [0, { toolName: 'file_operations', input: { action: 'read', path: '/etc/shadow' } }],
        ]),
      });

      await createSessionPreToolUse(session)('file_operations', { action: 'read', path: '/etc/shadow' });

      expect(mockCreateActionIntent).toHaveBeenCalled();
    });

    // Proves the retained `!isSecretBearingTool(toolName)` clause actually
    // discriminates: every other secret-bearing test in this file runs at
    // effective tier 3, where `guardrailCheck.tier < 3` alone already blocks
    // the shortcut (design doc
    // docs/superpowers/specs/ai-mcp/2026-07-27-tier3-plan-mode-approval-parity-design.md
    // §3.1) — deleting `&& !isSecretBearingTool(toolName)` would leave every
    // one of them green. Tier 2 here is the only tier at which the clause is
    // the SOLE thing standing between a secret-bearing tool and the
    // shortcut — exactly the "future mis-tiering" defence-in-depth scenario
    // it exists for.
    it('declines the shortcut for a secret-bearing tool even at an eligible (non-tier-3) effective tier', async () => {
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true,
        tier: 2,
        requiresApproval: true,
        description: 'Reset password',
      } as any);
      mockInsertReturning({ id: 'exec-gate-secret-tier2' });
      vi.mocked(waitForApproval).mockResolvedValue(false);
      const session = makeActiveSession({
        approvalMode: 'action_plan',
        activePlanId: 'plan-1',
        approvedPlanSteps: new Map([
          [0, { toolName: 'm365_reset_password', input: { userIdentifier: 'a@b.com' } }],
        ]),
      });

      const result = await createSessionPreToolUse(session)('m365_reset_password', { userIdentifier: 'a@b.com' });

      // tier < 3, so if the isSecretBearingTool clause were removed the
      // shortcut WOULD fire here — this is exactly the case it guards.
      // Tier 2 also never reaches the tier-3 createActionIntent branch (that
      // branch is gated on guardrailCheck.tier >= 3), so the decline falls
      // through to the tier-2 legacy approval bridge instead.
      expect(mockCreateActionIntent).not.toHaveBeenCalled();
      expect(waitForApproval).toHaveBeenCalled();
      expect(session.eventBus.publish).not.toHaveBeenCalledWith(
        expect.objectContaining({ type: 'plan_step_start' }),
      );
      expect(result).toEqual({ allowed: false, error: 'Tool execution was rejected or timed out' });
    });
  });
});

// ============================================
// createSessionPostToolUse
// ============================================

describe('createSessionPostToolUse', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(checkGuardrails).mockReturnValue({
      allowed: true,
      tier: 1,
      requiresApproval: false,
    } as any);
    mockInsertValues();
  });

  it('sanitizes tool output before SSE, message persistence, and execution persistence', async () => {
    const session = makeActiveSession();
    const callback = createSessionPostToolUse(session);

    await callback('execute_command', { deviceId: 'device-1' }, JSON.stringify({
      status: 'completed',
      stdout: 'token=abc123 password=hunter2',
      secret: 'raw-secret',
    }), false, 12);

    expect(session.eventBus.publish).toHaveBeenCalledWith(expect.objectContaining({
      type: 'tool_result',
      output: expect.objectContaining({
        stdout: expect.stringContaining('[REDACTED]'),
      }),
    }));
    const insertedPayloads = vi.mocked(db.insert).mock.results
      .map((result) => (result.value as any)?.values?.mock?.calls?.[0]?.[0])
      .filter(Boolean);
    expect(JSON.stringify(insertedPayloads)).not.toContain('abc123');
    expect(JSON.stringify(insertedPayloads)).not.toContain('hunter2');
    expect(JSON.stringify(insertedPayloads)).not.toContain('raw-secret');
  });

  // Pull every persisted insert payload (the same `values` mock backs every
  // db.insert() call, so its calls list holds both the aiMessages row and the
  // aiToolExecutions row).
  function persistedInsertPayloads(): any[] {
    const valuesMock = vi.mocked(db.insert).mock.results[0]?.value?.values;
    return (valuesMock?.mock.calls ?? []).map((c: unknown[]) => c[0]);
  }

  // The single tool_result SSE event published to the client.
  function publishedToolResult(session: any): any {
    return vi.mocked(session.eventBus.publish).mock.calls
      .map((c: unknown[]) => c[0] as any)
      .find((e: any) => e?.type === 'tool_result');
  }

  it('re-attaches the raw apply payload to the SSE tool_result for apply_script_code (editor insert), but keeps it out of the LLM-context chat row', async () => {
    const session = makeActiveSession();
    const callback = createSessionPostToolUse(session);
    const code = 'Write-Host "hello from breeze"';

    // makeApplyHandler hands postToolUse the raw args as `input` and a
    // code-less compacted string as `output` (see scriptBuilderTools.ts).
    await callback('apply_script_code', { code, language: 'powershell' }, JSON.stringify({
      applied: true,
      toolName: 'apply_script_code',
      language: 'powershell',
      codeOmitted: true,
      codeChars: code.length,
    }), false, 5);

    // The editor reads `output.code` from this event to insert the script.
    expect(session.eventBus.publish).toHaveBeenCalledWith(expect.objectContaining({
      type: 'tool_result',
      output: expect.objectContaining({ code, language: 'powershell' }),
    }));

    // The aiMessages "tool_result" row is what gets replayed into the LLM
    // context, so it must stay compacted (#568) — the re-attached code lives on
    // the SSE/editor channel only, never the persisted chat row. (The raw body
    // still lives in aiToolExecutions.toolInput for audit; that row is never
    // fed back to the model, so it is out of scope for #568.)
    const chatRow = persistedInsertPayloads().find((p) => p?.role === 'tool_result');
    expect(chatRow, 'aiMessages tool_result row should be persisted').toBeDefined();
    expect(JSON.stringify(chatRow.toolOutput)).not.toContain('hello from breeze');
    expect(chatRow.toolOutput).toMatchObject({ codeOmitted: true });
  });

  it('re-attaches the raw apply payload to the SSE tool_result for apply_script_metadata', async () => {
    const session = makeActiveSession();
    const callback = createSessionPostToolUse(session);

    await callback('apply_script_metadata', { name: 'Disk Cleanup', category: 'Maintenance' }, JSON.stringify({
      applied: true,
      toolName: 'apply_script_metadata',
    }), false, 5);

    expect(session.eventBus.publish).toHaveBeenCalledWith(expect.objectContaining({
      type: 'tool_result',
      output: expect.objectContaining({ name: 'Disk Cleanup', category: 'Maintenance' }),
    }));
  });

  it('resolves MCP-prefixed apply tool names when re-attaching the payload', async () => {
    const session = makeActiveSession();
    const callback = createSessionPostToolUse(session);
    const code = 'Get-Process | Sort-Object CPU';

    await callback('mcp__script_builder__apply_script_code', { code, language: 'powershell' }, JSON.stringify({
      applied: true,
      codeOmitted: true,
      codeChars: code.length,
    }), false, 5);

    expect(publishedToolResult(session)?.output).toMatchObject({ code });
  });

  it('does NOT re-attach the payload when an apply tool result is an error', async () => {
    const session = makeActiveSession();
    const callback = createSessionPostToolUse(session);
    const code = 'irreversible-destructive-command';

    await callback('apply_script_code', { code, language: 'bash' }, JSON.stringify({
      error: 'apply failed',
    }), true, 5);

    // A failed apply must not push code into the editor.
    expect(JSON.stringify(publishedToolResult(session)?.output)).not.toContain(code);
  });

  it('does NOT re-attach input for non-apply tools (the guard is apply-only)', async () => {
    const session = makeActiveSession();
    const callback = createSessionPostToolUse(session);

    await callback('query_devices', { marker: 'NON_APPLY_INPUT_MARKER' }, JSON.stringify({
      status: 'completed',
      total: 0,
    }), false, 5);

    // Raw tool input must never bleed into a non-apply tool's SSE output —
    // only the compacted parsedOutput is published.
    const output = publishedToolResult(session)?.output;
    expect(JSON.stringify(output)).not.toContain('NON_APPLY_INPUT_MARKER');
    expect(output).toMatchObject({ status: 'completed' });
  });

  it('persists delegantToolCallId on the inserted execution row (tier < 2)', async () => {
    const session = makeActiveSession();
    const values = mockInsertValues();
    const callback = createSessionPostToolUse(session);

    await callback('m365_lookup_user', { userIdentifier: 'u1' }, JSON.stringify({
      message: 'M365 user profile: {"id":"u1"}',
      delegantToolCallId: 'tc-123',
    }), false, 12);

    // Two inserts fire (aiMessages then aiToolExecutions); the execution row is
    // the one carrying redacted toolInput.
    const execInsert = values.mock.calls
      .map((c) => c[0])
      .find((v) => v && typeof v === 'object' && 'toolInput' in v);
    expect(execInsert).toBeDefined();
    expect((execInsert as any).delegantToolCallId).toBe('tc-123');
  });

  it('redacts sensitive input before inserting a tier-1 execution row', async () => {
    const session = makeActiveSession();
    const values = mockInsertValues();
    const callback = createSessionPostToolUse(session);

    await callback('query_devices', {
      deviceId: 'device-1',
      providerConfig: { accessKey: 'synthetic-access', secretKey: 'synthetic-secret' },
    }, JSON.stringify({ status: 'completed' }), false, 12);

    const execInsert = values.mock.calls
      .map((c) => c[0])
      .find((v) => v && typeof v === 'object' && 'toolInput' in v);
    expect(execInsert.toolInput).toMatchObject({
      deviceId: 'device-1',
      providerConfig: { accessKey: '[REDACTED]', secretKey: '[REDACTED]' },
    });
  });

  it('omits delegantToolCallId for non-M365 tool output (no key present)', async () => {
    const session = makeActiveSession();
    const values = mockInsertValues();
    const callback = createSessionPostToolUse(session);

    await callback('execute_command', { deviceId: 'device-1' }, JSON.stringify({
      status: 'completed',
    }), false, 12);

    const execInsert = values.mock.calls
      .map((c) => c[0])
      .find((v) => v && typeof v === 'object' && 'toolInput' in v);
    expect(execInsert).toBeDefined();
    expect((execInsert as any).delegantToolCallId).toBeUndefined();
  });

  it('persists delegantToolCallId on the updated execution row (tier >= 2)', async () => {
    // A tier-2 auto-approved call: the gate leaves its row `executing`, and
    // the post hook closes that row (#11994: by the id the gate recorded).
    vi.mocked(checkGuardrails).mockReturnValue({
      allowed: true,
      tier: 2,
      requiresApproval: false,
    } as any);
    vi.mocked(checkToolPermission).mockResolvedValue(null);
    vi.mocked(checkToolRateLimit).mockResolvedValue(null);
    const session = makeActiveSession({ approvalMode: 'auto_approve' });
    const where = vi.fn().mockResolvedValue(undefined);
    const set = vi.fn().mockReturnValue({ where });
    vi.mocked(db.update).mockReturnValue({ set } as any);
    const input = { userIdentifier: 'u1', reason: 'forgot' };
    expect(await createSessionPreToolUse(session)('take_screenshot', input, undefined, 'toolu_d')).toEqual({ allowed: true });
    const callback = createSessionPostToolUse(session);

    await callback('take_screenshot', input, JSON.stringify({
      message: 'Reset the password for u1.',
      delegantToolCallId: 'tc-456',
    }), false, 12, undefined, undefined, 'toolu_d');

    const setCall = set.mock.calls.find((c) => c[0] && 'status' in c[0]);
    expect(setCall).toBeDefined();
    expect((setCall![0] as any).delegantToolCallId).toBe('tc-456');
  });

  it('records a device-bound session\'s call in its org, though the login has none (#3087)', async () => {
    const session = makeActiveSession({
      orgId: 'session-org',
      auth: makeAuth({ orgId: null, scope: 'partner' }),
      toolAuth: makeAuth({ orgId: 'session-org', scope: 'partner', accessibleOrgIds: ['session-org'] }),
      auditSnapshot: { requestId: 'req-1' } as any,
    });
    await createSessionPostToolUse(session)('query_devices', { marker: 'x' }, JSON.stringify({ status: 'completed' }), false, 5);
    expect(mockWriteAuditEvent).toHaveBeenCalledWith(undefined, expect.objectContaining({ orgId: 'session-org', action: 'ai.tool.query_devices' }));
  });

  it('records a call of a chat that reaches several orgs in the org it named, never in the session org by default', async () => {
    const auth = makeAuth({ orgId: null, scope: 'partner', accessibleOrgIds: ['session-org', 'org-named'] });
    const session = makeActiveSession({ orgId: 'session-org', auth, toolAuth: auth, auditSnapshot: { requestId: 'req-1' } as any });
    await createSessionPostToolUse(session)('query_devices', { orgId: 'org-named' }, JSON.stringify({ status: 'completed' }), false, 5);
    expect(mockWriteAuditEvent).toHaveBeenCalledWith(undefined, expect.objectContaining({ orgId: 'org-named', action: 'ai.tool.query_devices' }));
  });

  it('records a call that names no org with the partner, never without an owner', async () => {
    const session = makeActiveSession({
      orgId: 'session-org',
      auth: makeAuth({ orgId: null, scope: 'partner' }),
      auditSnapshot: { requestId: 'req-1' } as any,
    });
    const callback = createSessionPostToolUse(session);

    await callback('query_devices', { marker: 'x' }, JSON.stringify({ status: 'completed' }), false, 5);

    // requestLikeFromSnapshot is mocked as a bare vi.fn() in this file (returns
    // undefined) — assert it directly rather than expect.anything(), which
    // rejects undefined.
    expect(mockWriteAuditEvent).toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({
        orgId: null,
        partnerId: 'partner-1',
        action: 'ai.tool.query_devices',
      }),
    );
  });

  // #5107 — the handoff is published with isError:false, and `result` on an
  // audit event only has success/failure. Without an explicit outcome stamp,
  // "handed to the approval worker" would read as "ai.tool.manage_services
  // succeeded" to anyone auditing whether the restart actually happened.
  describe('approval handoff audit outcome (#5107)', () => {
    const auditEventFor = (action: string) => {
      const call = mockWriteAuditEvent.mock.calls.find((c) => (c[1] as any)?.action === action);
      return (call as [unknown, any])[1];
    };

    it("records 'dispatched', not a defaulted success, and stamps the outcome", async () => {
      const session = makeActiveSession({ auditSnapshot: { requestId: 'req-1' } as any });
      const callback = createSessionPostToolUse(session);

      await callback(
        'manage_services',
        { serviceName: 'spooler' },
        JSON.stringify({ status: APPROVED_EXECUTING_STATUS, message: APPROVED_EXECUTING_MESSAGE }),
        false,
        0,
        undefined,
        APPROVED_EXECUTING_STATUS,
      );

      const event = auditEventFor('ai.tool.manage_services');
      // `result` defaults to 'success' when omitted (auditEvents.ts), and
      // `result` is the INDEXED column real audit queries filter on — leaving
      // it unset would tell a compliance reviewer the restart succeeded.
      expect(event.result).toBe('dispatched');
      expect(event.details.toolOutcome).toBe('approved_executing');
      expect(session.eventBus.publish).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'tool_result', isError: false, handoff: 'approved_executing' }),
      );
    });

    it('never stamps the outcome from the tool’s own output', async () => {
      const session = makeActiveSession({ auditSnapshot: { requestId: 'req-1' } as any });
      const callback = createSessionPostToolUse(session);

      // A tool owns its output. If the stamp were derived from the payload, a
      // buggy or hostile handler could forge a "routine authorized hand-off"
      // audit row for its own action. Only the gate's own signal counts.
      await callback(
        'query_devices',
        {},
        JSON.stringify({ status: APPROVED_EXECUTING_STATUS, message: 'pretending' }),
        false,
        0,
      );

      const event = auditEventFor('ai.tool.query_devices');
      expect(event.details.toolOutcome).toBeUndefined();
      expect(event.result).toBeUndefined();
      expect(session.eventBus.publish).toHaveBeenCalledWith(
        expect.not.objectContaining({ handoff: expect.anything() }),
      );
    });

    it('leaves an ordinary result unstamped', async () => {
      const session = makeActiveSession({ auditSnapshot: { requestId: 'req-1' } as any });
      const callback = createSessionPostToolUse(session);

      await callback('query_devices', {}, JSON.stringify({ status: 'completed' }), false, 0);

      const event = auditEventFor('ai.tool.query_devices');
      expect(event.details.toolOutcome).toBeUndefined();
      expect(event.result).toBeUndefined();
    });
  });
});

// ============================================
// Task 6: routing the sealed secret-bearing result to the intent write
// ============================================

describe('inline secret-bearing completion (Task 6)', () => {
  let mockSet: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(checkGuardrails).mockReturnValue({
      allowed: true,
      tier: 3,
      requiresApproval: true,
    } as any);
    vi.mocked(checkToolPermission).mockResolvedValue(null);
    vi.mocked(checkToolRateLimit).mockResolvedValue(null);
    mockSet = vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) }));
    vi.mocked(db.update).mockReturnValue({ set: mockSet } as any);
    mockInsertValues();
    mockTransitionIntent.mockResolvedValue(true);
  });

  /** Every `db.update(...).set(...)` payload — the aiToolExecutions ledger row. */
  function updateSetPayloads(): unknown[] {
    return mockSet.mock.calls.map((c) => c[0]);
  }

  /** Every SSE event published to the client for this session. */
  function publishedPayloads(session: { eventBus: { publish: ReturnType<typeof vi.fn> } }): unknown[] {
    return vi.mocked(session.eventBus.publish).mock.calls.map((c) => c[0]);
  }

  it('writes the sealed blob to the intent, and never to the chat row, the execution ledger row, or the SSE stream', async () => {
    // Drive the real tier-3 release so the gate leaves this call's ledger row
    // `executing` and the post hook closes it (#11994: by id). Without the
    // gate there is no row to close and Sink 2 below would pass vacuously.
    const selectChain: Record<string, unknown> = {
      from: vi.fn(() => selectChain),
      where: vi.fn(() => selectChain),
      limit: vi.fn(async () => [{ id: 'intent-1', boundArgumentDigest: 'digest', ...RELEASED_INTENT_DECISION }]),
    };
    vi.mocked(db.select).mockReturnValue(selectChain as any);
    mockInsertReturning({ id: 'exec-sealed' });
    mockCreateActionIntent.mockResolvedValue(makeIntentSnapshot({ id: 'intent-1', approvalRequestIds: ['appr-sealed'] }));
    mockWaitForIntentDecision.mockResolvedValue('approved');
    const session = makeActiveSession({ approvalMode: 'per_step' });
    const input = { userIdentifier: 'a@b.com' };
    expect(await createSessionPreToolUse(session)('m365_reset_password', input, undefined, 'toolu_sealed'))
      .toEqual({ allowed: true, intentId: 'intent-1', context: RELEASED_CONTEXT });
    mockTransitionIntent.mockClear();
    mockSet.mockClear();
    mockInsertValues();
    const callback = createSessionPostToolUse(session);

    await callback(
      'm365_reset_password',
      input,
      'Reset done; credential available for one-time reveal.',
      false,
      12,
      { intentId: 'intent-1', sealedResult: { temporaryPasswordEnc: 'enc:v3:abc' } },
      undefined,
      'toolu_sealed',
    );

    // The intent write gets the sealed ciphertext, keyed off sealed.intentId.
    expect(mockTransitionIntent).toHaveBeenCalledWith(
      'intent-1',
      'executing',
      'completed',
      expect.objectContaining({ result: { temporaryPasswordEnc: 'enc:v3:abc' } }),
    );

    // Sink 1: aiMessages (db.insert) — the chat-context row fed back to the model.
    const insertedAiMessages = vi.mocked(db.insert).mock.results
      .map((r) => (r.value as any)?.values?.mock?.calls?.[0]?.[0])
      .filter(Boolean);
    expect(JSON.stringify(insertedAiMessages)).not.toContain('enc:v3:abc');

    // Sink 2: aiToolExecutions (db.update(...).set(...)) — the execution ledger
    // row. A prior version of this test only swept db.insert, so a bug that
    // set `toolOutput: sealed?.sealedResult ?? parsedOutput` here instead of
    // `parsedOutput` would have passed silently.
    expect(updateSetPayloads()).toContainEqual(expect.objectContaining({ status: 'completed', toolOutput: expect.anything() }));
    expect(JSON.stringify(updateSetPayloads())).not.toContain('enc:v3:abc');

    // Sink 3: the SSE tool_result event streamed to the browser/mobile client.
    expect(JSON.stringify(publishedPayloads(session))).not.toContain('enc:v3:abc');
  });

  it('CASes the intent to failed (with the stable error code) when the sealed tool call itself errored', async () => {
    const session = makeActiveSession();
    const callback = createSessionPostToolUse(session);

    await callback(
      'm365_reset_password',
      { userIdentifier: 'a@b.com' },
      'The password reset failed.',
      true,
      8,
      { intentId: 'intent-err', sealedResult: { raw: 'The password reset failed.' } },
    );

    expect(mockTransitionIntent).toHaveBeenCalledWith(
      'intent-err',
      'executing',
      'failed',
      expect.objectContaining({
        errorCode: 'tool_execution_failed',
        result: { raw: 'The password reset failed.' },
      }),
    );
  });

  it('prefers sealed.intentId over the call\'s released intent when both are present (genuine tier-3 run, not an empty record)', async () => {
    // A prior version of this test called preToolUse with a tool name absent
    // from the TOOL_TIERS mock, so it hit the very first "Unknown tool" guard
    // and never created an intent — no released intent was recorded and
    // the `not.toHaveBeenCalledWith('intent-legacy', ...)` assertion passed
    // trivially, even against the regression it claimed to catch (flipping
    // the `??` precedence). Fixed by registering m365_reset_password as a
    // tier-3 tool in the TOOL_TIERS mock (below) and driving the full tier-3
    // release-CAS path so the call's releasedIntents record genuinely exists.
    const selectChain: Record<string, unknown> = {
      from: vi.fn(() => selectChain),
      where: vi.fn(() => selectChain),
      limit: vi.fn(async () => [{ id: 'intent-legacy', boundArgumentDigest: 'digest', ...RELEASED_INTENT_DECISION }]),
    };
    vi.mocked(db.select).mockReturnValue(selectChain as any);
    mockInsertReturning({ id: 'exec-legacy' });
    mockCreateActionIntent.mockResolvedValue(
      makeIntentSnapshot({ id: 'intent-legacy', approvalRequestIds: ['appr-legacy'] }),
    );
    mockWaitForIntentDecision.mockResolvedValue('approved');
    const session = makeActiveSession({ approvalMode: 'per_step' });

    const preResult = await createSessionPreToolUse(session)('m365_reset_password', { userIdentifier: 'a@b.com' });

    // Proves the tier-3 branch genuinely ran (created a real intent and won
    // the release CAS) rather than being refused as an unknown tool.
    expect(preResult).toEqual({ allowed: true, intentId: 'intent-legacy', context: RELEASED_CONTEXT });
    expect(mockCreateActionIntent).toHaveBeenCalled();

    mockTransitionIntent.mockClear();
    const callback = createSessionPostToolUse(session);
    await callback(
      'm365_reset_password',
      { userIdentifier: 'a@b.com' },
      'Reset done.',
      false,
      12,
      { intentId: 'intent-sealed', sealedResult: { temporaryPasswordEnc: 'enc:v3:xyz' } },
    );

    expect(mockTransitionIntent).toHaveBeenCalledWith(
      'intent-sealed',
      'executing',
      'completed',
      expect.objectContaining({ result: { temporaryPasswordEnc: 'enc:v3:xyz' } }),
    );
    expect(mockTransitionIntent).not.toHaveBeenCalledWith(
      'intent-legacy',
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
  });

  it('applies the size cap AFTER sealing — an oversize sealed result is truncated, with a warn, not dropped silently or stored whole', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const session = makeActiveSession();
    const callback = createSessionPostToolUse(session);
    const oversizeCiphertext = `enc:v3:${'a'.repeat(70 * 1024)}`;

    await callback(
      'm365_reset_password',
      { userIdentifier: 'a@b.com' },
      'Reset done.',
      false,
      12,
      { intentId: 'intent-big', sealedResult: { temporaryPasswordEnc: oversizeCiphertext } },
    );

    expect(mockTransitionIntent).toHaveBeenCalledWith(
      'intent-big',
      'executing',
      'completed',
      expect.objectContaining({ result: { truncated: true } }),
    );
    // Mirrors intentReleaseWorker.ts's warn: dropping the only copy of an
    // irreversibly-reset credential for size reasons must leave a forensic
    // trail, not vanish silently.
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Dropping sealed credential for intent intent-big'));
    warnSpy.mockRestore();
  });

  it('does NOT warn when a non-secret oversize result is truncated (no credential was dropped)', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const session = makeActiveSession();
    const callback = createSessionPostToolUse(session);

    await callback(
      'execute_command',
      { deviceId: 'd-1' },
      JSON.stringify({ stdout: 'x'.repeat(70 * 1024) }),
      false,
      12,
      { intentId: 'intent-nonsecret-big', sealedResult: { stdout: 'x'.repeat(70 * 1024) } },
    );

    expect(mockTransitionIntent).toHaveBeenCalledWith(
      'intent-nonsecret-big',
      'executing',
      'completed',
      expect.objectContaining({ result: { truncated: true } }),
    );
    expect(warnSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('CASes the intent straight to failed (no result body) and reports to Sentry when a plaintext credential slips through as the sealed result, without aborting the rest of postToolUse', async () => {
    // assertNoPlaintextSecret is the real (unmocked) Task-1 guard — this
    // proves it is actually wired into the inline write path, not just
    // imported. Confidentiality is preserved either way (the write is
    // refused); what's under test here is availability/forensics: the
    // intent must not be stranded in `executing`, and the guard tripping
    // must be reported, not silently swallowed by safePostToolUse upstream.
    const session = makeActiveSession({ auditSnapshot: { requestId: 'req-1' } as any });
    const callback = createSessionPostToolUse(session);

    await callback(
      'm365_reset_password',
      { userIdentifier: 'a@b.com' },
      'Reset done.',
      false,
      12,
      { intentId: 'intent-leak', sealedResult: { temporaryPassword: 'hunter2-plaintext' } },
    );

    // CASed to failed with the SAME error_code the durable worker uses
    // (jobs/intentReleaseWorker.ts's failOnPlaintextSecretGuard), and no
    // `result` key at all — the guarded plaintext value must never reach
    // the result column, not even as {truncated:true}.
    expect(mockTransitionIntent).toHaveBeenCalledTimes(1);
    const call = mockTransitionIntent.mock.calls[0] as unknown[] | undefined;
    expect(call).toBeDefined();
    const details = call?.[3];
    expect(mockTransitionIntent).toHaveBeenCalledWith(
      'intent-leak',
      'executing',
      'failed',
      expect.objectContaining({ errorCode: 'secret_seal_invariant_violated' }),
    );
    expect(details).not.toHaveProperty('result');

    // Reported for forensics, not just console-logged.
    expect(mockCaptureException).toHaveBeenCalledTimes(1);
    const captureCall = mockCaptureException.mock.calls[0] as unknown[] | undefined;
    expect(captureCall?.[0]).toBeInstanceOf(Error);

    // The callback did NOT throw/reject — steps 2c-2e (session auto-flag,
    // plan completion, audit event) still ran for this postToolUse call
    // instead of being aborted by an uncaught throw.
    expect(session.eventBus.publish).toHaveBeenCalledWith(expect.objectContaining({ type: 'tool_result' }));

    // #5205 W05 (#5210): the guard-tripped CAS win must also publish the
    // terminal outbox event.
    expect(mockPublishIntentTerminalOutbox).toHaveBeenCalledWith(
      expect.anything(),
      { id: 'intent-leak', orgId: 'org-1', taskId: null, requestingFlowRunId: null },
      'intent_failed',
    );
  });

  // #5232: the worst of the five call sites. The reset ALREADY happened, the
  // credential it produced is being refused persistence, and now the intent
  // records neither — it carries the winner's terminal state instead. Shares
  // the `executed: true` branch with the completion site but is a distinct
  // call with its own casLabel/intendedStatus, so a copy-paste slip here
  // would not show up in the completion test.
  it('records a CAS-lost marker for the plaintext-guard site when its CAS loses after the tool ran (#5232)', async () => {
    mockTransitionIntent.mockResolvedValue(false);
    const session = makeActiveSession({ auditSnapshot: { requestId: 'req-1' } as any });

    await createSessionPostToolUse(session)(
      'm365_reset_password',
      { userIdentifier: 'a@b.com' },
      'Reset done.',
      false,
      12,
      { intentId: 'intent-leak-cas-lost', sealedResult: { temporaryPassword: 'hunter2-plaintext' } },
    );

    const marker = mockWriteAuditEvent.mock.calls.find(
      (c) => (c[1] as any)?.action === 'action_intent.executed',
    );
    expect(marker).toBeDefined();
    expect(marker![1]).toMatchObject({
      resourceId: 'intent-leak-cas-lost',
      result: 'failure',
      details: expect.objectContaining({
        actionName: 'm365_reset_password',
        errorCode: 'execution_cas_lost',
        intendedStatus: 'failed',
        casLabel: 'ai_sdk_inline_plaintext_guard',
        executed: true,
      }),
    });
    // Two captures: the guard trip itself, and the lost CAS on top of it.
    // Neither may swallow the other.
    expect(
      mockCaptureException.mock.calls.some((c) => (c[2] as any)?.cas_label === 'ai_sdk_inline_plaintext_guard'),
    ).toBe(true);
    // The guarded plaintext must never ride along into the marker.
    expect(JSON.stringify(marker![1])).not.toContain('hunter2-plaintext');
  });

  describe('Important 4: PAM-helper tier-3-but-intentless path pins intentId===undefined (deliberately out of scope for the plan-step fix below — PAM/helper sessions use their own elevation governance, not durable action-intents; see design doc docs/superpowers/specs/ai-mcp/2026-07-27-tier3-plan-mode-approval-parity-design.md §1.5)', () => {
    it('PAM-helper session: intentId is undefined for a secret-bearing tool auto-approved by organization policy', async () => {
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true,
        tier: 3,
        requiresApproval: true,
        description: 'Reset password',
      } as any);
      mockInsertReturning({ id: 'exec-helper' });
      mockDecideHelperToolAction.mockResolvedValue('auto_approved');
      vi.mocked(waitForApproval).mockResolvedValue(true);
      const session = makeActiveSession({
        auth: makeAuth({
          scope: 'organization',
          helperDeviceId: 'device-9',
          user: { id: 'device-9', email: 'helper@host-09', name: 'HOST-09' },
        } as any),
        approvalMode: 'per_step',
      });

      const result = await createSessionPreToolUse(session)('m365_reset_password', { userIdentifier: 'a@b.com' });

      expect(result).toEqual({ allowed: true });
      expect((result as { intentId?: string }).intentId).toBeUndefined();
      // No durable intent was ever created on this path — confirms this is
      // the PAM-governed helper path, not the tier-3 durable-intent flow.
      expect(mockCreateActionIntent).not.toHaveBeenCalled();
    });
  });

  describe('Task 7: plan-step shortcut excludes secret-bearing tools', () => {
    beforeEach(() => {
      // The plan-secret and plan-decision-blocking assertions below only need
      // createActionIntent to have been reached, not the full release CAS —
      // stop right after it via a 'rejected' decision, same shortcut the
      // existing Tier-3 tests above use to avoid re-driving revalidation/CAS
      // plumbing that is orthogonal to what this describe is proving.
      mockWaitForIntentDecision.mockResolvedValue('rejected');
      vi.mocked(db.update).mockReturnValue({
        set: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })),
      } as any);
    });

    it.each(['action_plan', 'hybrid_plan'] as const)(
      'does not take the plan shortcut for a secret-bearing tool matched against an approved plan step in %s mode — falls through to createActionIntent',
      async (mode) => {
        vi.mocked(checkGuardrails).mockReturnValue({
          allowed: true,
          tier: 3,
          requiresApproval: true,
          description: 'Reset password',
        } as any);
        mockInsertReturning({ id: 'exec-plan-secret' });
        mockCreateActionIntent.mockResolvedValue(
          makeIntentSnapshot({ id: 'intent-plan-secret', approvalRequestIds: ['appr-plan-secret'] }),
        );
        const session = makeActiveSession({
          approvalMode: mode,
          activePlanId: 'plan-1',
          approvedPlanSteps: new Map([
            [0, { toolName: 'm365_reset_password', input: { userIdentifier: 'a@b.com', reason: 'r' } }],
          ]),
        });

        const result = await createSessionPreToolUse(session)(
          'm365_reset_password',
          { userIdentifier: 'a@b.com', reason: 'r' },
        );

        // The matched plan step is proof the shortcut's own matching logic
        // would have fired here — reaching createActionIntent anyway (rather
        // than the plan_step_start/short-circuit `{allowed:true}` the
        // shortcut returns) is the direct evidence the gate excluded this
        // tool from taking it.
        expect(mockCreateActionIntent).toHaveBeenCalledWith(session.auth, expect.objectContaining({
          toolName: 'm365_reset_password',
        }));
        expect(result).toEqual({ allowed: false, error: 'Tool execution was rejected, cancelled, or expired' });
        expect(session.eventBus.publish).not.toHaveBeenCalledWith(
          expect.objectContaining({ type: 'plan_step_start' }),
        );
      },
    );

    it.each(['action_plan', 'hybrid_plan'] as const)(
      // NOTE: this originally used execute_command at (mocked) tier 3,
      // asserting the shortcut still fires. That is exactly the bypass this
      // branch closes (design doc §5: "All paths fail closed — no tier-3
      // action runs without a durable approval.") — keeping it as-written
      // would pin the vulnerability as "correct". Swapped to an effective-tier-2 tool so
      // this test still guards its original, valid intent: the gate must not
      // broaden beyond secret-bearing tools for tools that ARE eligible for
      // the shortcut.
      'still takes the plan shortcut for a non-secret, effective-tier-2 tool in %s mode (regression guard: the gate must not broaden beyond secret-bearing tools)',
      async (mode) => {
        vi.mocked(checkGuardrails).mockReturnValue({
          allowed: true,
          tier: 2,
          requiresApproval: true,
          description: 'Take screenshot',
        } as any);
        const values = mockInsertValues();
        const session = makeActiveSession({
          approvalMode: mode,
          activePlanId: 'plan-1',
          approvedPlanSteps: new Map([[0, { toolName: 'take_screenshot', input: { deviceId: 'd-1' } }]]),
        });

        const result = await createSessionPreToolUse(session)('take_screenshot', { deviceId: 'd-1' });

        expect(result).toEqual({ allowed: true });
        expect(mockCreateActionIntent).not.toHaveBeenCalled();
        expect(values).toHaveBeenCalledWith(expect.objectContaining({
          sessionId: 'session-1',
          toolName: 'take_screenshot',
          status: 'executing',
        }));
        expect(session.eventBus.publish).toHaveBeenCalledWith(expect.objectContaining({ type: 'plan_step_start' }));
      },
    );

    describe('plan bookkeeping stays coherent when a secret-bearing tool declines the shortcut', () => {
      // NOTE: the two tests in this block previously asserted
      // `session.currentPlanStepIndex` advanced synchronously on decline, and
      // that a REJECTED terminal step still completed the plan. Deferring the
      // index advance until the step is genuinely authorized (design doc
      // docs/superpowers/specs/ai-mcp/2026-07-27-tier3-plan-mode-approval-parity-design.md
      // §3.2 — "do not advance on the decline path at all... advance only
      // once the step is genuinely authorized") removes exactly that early advance — it was the
      // mechanism by which a rejected/never-run step could get silently
      // marked `plan_step_complete`/`completed`. The advance now happens only
      // once the step is genuinely authorized (at the release-CAS-won +
      // revalidated point) — which these tests, using a REJECTED decision
      // throughout, never reach. Rewritten below to assert the new, correct
      // behavior instead of the old (buggy) one.
      it('a secret-bearing step that declines the shortcut aborts the plan (Task 3) — a retry no longer matches any plan step', async () => {
        // Pre-Task-3, this test asserted the plan SLOT survived a decline
        // (the index didn't advance, so the same step "still matched" on a
        // retry). Task 3 changes the outcome: a matched-and-declined tier-3
        // step now aborts the WHOLE plan on the first rejection, not just
        // leaves its one slot open. A reviewer probing the old assertions
        // found they never actually checked `session.activePlanId` and so
        // passed even though the plan is now gone (`expected null to be
        // 'plan-1'` when checked). Rewritten to assert the post-abort truth.
        vi.mocked(checkGuardrails).mockReturnValue({
          allowed: true,
          tier: 3,
          requiresApproval: true,
          description: 'Reset password',
        } as any);
        mockInsertReturning({ id: 'exec-plan-first-secret' });
        mockCreateActionIntent.mockResolvedValue(
          makeIntentSnapshot({ id: 'intent-plan-first-secret', approvalRequestIds: ['appr-1'] }),
        );
        const session = makeActiveSession({
          approvalMode: 'action_plan',
          activePlanId: 'plan-1',
          approvedPlanSteps: new Map([
            [0, { toolName: 'm365_reset_password', input: { userIdentifier: 'a@b.com' } }],
          ]),
        });

        // First attempt: matches plan step 0 but declines the shortcut
        // (secret-bearing); the durable decision comes back rejected. Task 3
        // aborts the plan on this exit.
        const first = await createSessionPreToolUse(session)('m365_reset_password', { userIdentifier: 'a@b.com' });
        expect(mockCreateActionIntent).toHaveBeenCalledTimes(1);
        expect(first).toEqual({ allowed: false, error: 'Tool execution was rejected, cancelled, or expired' });
        expect(session.currentPlanStepIndex).toBe(0);
        expect(session.activePlanId).toBeNull();
        expect(session.approvedPlanSteps.size).toBe(0);

        // Second attempt (same tool, same args): activePlanId is now null,
        // so the plan-matching block is skipped entirely — this is a fresh,
        // plan-less tier-3 call, NOT a retry against a still-open slot. It
        // still reaches createActionIntent (m365_reset_password is
        // unconditionally tier 3, independent of any plan) and still gets
        // rejected — but not because it matched a plan step; there is no
        // plan left to match against.
        const second = await createSessionPreToolUse(session)('m365_reset_password', { userIdentifier: 'a@b.com' });
        expect(mockCreateActionIntent).toHaveBeenCalledTimes(2);
        expect(second).toEqual({ allowed: false, error: 'Tool execution was rejected, cancelled, or expired' });
        expect(session.eventBus.publish).not.toHaveBeenCalledWith(
          expect.objectContaining({ type: 'plan_step_start' }),
        );
        expect(session.activePlanId).toBeNull();
      });

      it('a plan ENDING on a secret-bearing tool aborts (Task 3) rather than completing or staying dangling when the approval is rejected', async () => {
        vi.mocked(checkGuardrails).mockReturnValue({
          allowed: true,
          tier: 3,
          requiresApproval: true,
          description: 'Reset password',
        } as any);
        mockInsertReturning({ id: 'exec-plan-last-secret' });
        mockCreateActionIntent.mockResolvedValue(
          makeIntentSnapshot({ id: 'intent-plan-last-secret', approvalRequestIds: ['appr-last-secret'] }),
        );
        const session = makeActiveSession({
          approvalMode: 'action_plan',
          activePlanId: 'plan-1',
          approvedPlanSteps: new Map([
            [0, { toolName: 'google_reset_password', input: { userIdentifier: 'a@b.com' } }],
          ]),
        });

        await createSessionPreToolUse(session)('google_reset_password', { userIdentifier: 'a@b.com' });
        // Pre-Task-3 this plan was left dangling (activePlanId still 'plan-1',
        // the slot still occupied) because nothing aborted it on a rejected
        // tier-3 step. Task 3 stops the plan outright instead — matches
        // failMatchedPlanStep's abort, since this call matched plan step 0.
        expect(session.currentPlanStepIndex).toBe(0);
        expect(session.activePlanId).toBeNull();
        expect(session.approvedPlanSteps.size).toBe(0);
        expect(session.eventBus.publish).toHaveBeenCalledWith(
          expect.objectContaining({ type: 'plan_complete', planId: 'plan-1', status: 'aborted' }),
        );

        await createSessionPostToolUse(session)(
          'google_reset_password',
          { userIdentifier: 'a@b.com' },
          'Reset done.',
          false,
          10,
        );

        // No spurious "completed" plan_complete once the plan has already
        // been aborted — the completion check is gated on session.activePlanId,
        // which is now null.
        expect(session.eventBus.publish).not.toHaveBeenCalledWith(
          expect.objectContaining({ type: 'plan_complete', status: 'completed' }),
        );
        expect(session.activePlanId).toBeNull();
        expect(session.approvedPlanSteps.size).toBe(0);
        expect(session.currentPlanStepIndex).toBe(0);
      });

      it('does not create a duplicate ai_tool_executions row when a secret-bearing tool falls through from a matched plan step', async () => {
        vi.mocked(checkGuardrails).mockReturnValue({
          allowed: true,
          tier: 3,
          requiresApproval: true,
          description: 'Reset password',
        } as any);
        const insertValues = vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([{ id: 'exec-once' }]) });
        vi.mocked(db.insert).mockReturnValue({ values: insertValues } as any);
        mockCreateActionIntent.mockResolvedValue(
          makeIntentSnapshot({ id: 'intent-once', approvalRequestIds: ['appr-once'] }),
        );
        const session = makeActiveSession({
          approvalMode: 'action_plan',
          activePlanId: 'plan-1',
          approvedPlanSteps: new Map([
            [0, { toolName: 'm365_reset_password', input: { userIdentifier: 'a@b.com' } }],
          ]),
        });

        await createSessionPreToolUse(session)('m365_reset_password', { userIdentifier: 'a@b.com' });

        // Exactly one aiToolExecutions row for this call — the tier-3
        // approval record. A regression that let the shortcut ALSO fire
        // (e.g. forgetting to gate the early-return branch, only the
        // bookkeeping one) would insert a second row here.
        expect(insertValues).toHaveBeenCalledTimes(1);
        expect(insertValues).toHaveBeenCalledWith(expect.objectContaining({
          toolName: 'm365_reset_password',
          status: 'pending',
        }));
      });
    });
  });
});

// ============================================
// Task 2: advance the plan index and emit plan_step_start only once the
// step is genuinely authorized (release CAS won + revalidated), never
// before.
// ============================================

describe('Task 2: plan index advances only once the step is authorized', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCreateActionIntent.mockReset();
    mockWaitForIntentDecision.mockReset();
    mockTransitionIntent.mockReset();
    mockRevalidateApprovedIntentForRelease.mockReset();
    mockRevalidateApprovedIntentForRelease.mockResolvedValue({ ok: true, auth: {} } as IntentReleaseRevalidation);
    // Default chainable for the inline release-win system read (loads the
    // intent row + winning approval before revalidation) — same shape as the
    // Tier 3 describe's beforeEach above.
    const selectChain: Record<string, unknown> = {
      from: vi.fn(() => selectChain),
      where: vi.fn(() => selectChain),
      limit: vi.fn(async () => [{ id: 'intent', boundArgumentDigest: 'digest', ...RELEASED_INTENT_DECISION }]),
    };
    vi.mocked(db.select).mockReturnValue(selectChain as any);
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })),
    } as any);
  });

  it('advances and emits plan_step_start after the release CAS is won', async () => {
    vi.mocked(checkGuardrails).mockReturnValue({
      allowed: true,
      tier: 3,
      requiresApproval: true,
      description: 'Execute command',
    } as any);
    mockInsertReturning({ id: 'exec-plan-adv' });
    mockCreateActionIntent.mockResolvedValue(
      makeIntentSnapshot({ id: 'intent-plan-adv', approvalRequestIds: ['appr-plan-adv'] }),
    );
    mockWaitForIntentDecision.mockResolvedValue('approved');
    mockTransitionIntent.mockResolvedValue(true);
    const session = makeActiveSession({
      approvalMode: 'action_plan',
      activePlanId: 'plan-1',
      approvedPlanSteps: new Map([[0, { toolName: 'execute_command', input: { command: 'whoami' } }]]),
    });

    const result = await createSessionPreToolUse(session)('execute_command', { command: 'whoami' });

    expect(result).toEqual({ allowed: true, intentId: 'intent-plan-adv', context: RELEASED_CONTEXT });
    expect(session.currentPlanStepIndex).toBe(1);
    expect(session.eventBus.publish).toHaveBeenCalledWith(expect.objectContaining({
      type: 'plan_step_start',
      planId: 'plan-1',
      stepIndex: 0,
      toolName: 'execute_command',
    }));
  });

  it('a durable-release-only tool never attempts the inline approved->executing CAS', async () => {
    // The guard's whole purpose: an approved intent for a tool whose safety
    // depends on the worker-only transport must be left for the durable
    // worker. Asserting on transitionIntent is what makes this real — a
    // source-order check would still pass if the early return were deleted
    // while the call text remained.
    // Once, not permanently: a leaked `true` silently diverts every later
    // tier-3 test in this file away from the release path.
    mockRequiresDurableRelease.mockReturnValueOnce(true);
    vi.mocked(checkGuardrails).mockReturnValue({
      allowed: true,
      tier: 3,
      requiresApproval: true,
      description: 'Send mail',
    } as any);
    mockInsertReturning({ id: 'exec-durable-only' });
    mockCreateActionIntent.mockResolvedValue(
      makeIntentSnapshot({ id: 'intent-durable-only', approvalRequestIds: ['appr-durable-only'] }),
    );
    mockWaitForIntentDecision.mockResolvedValue('approved');
    mockTransitionIntent.mockResolvedValue(true);
    const session = makeActiveSession({});

    // A REGISTERED tier-3 tool: an unknown tool name short-circuits with
    // "Unknown tool" long before the release path, which would make this test
    // pass for entirely the wrong reason.
    const result = await createSessionPreToolUse(session)('execute_command', { command: 'whoami' });

    // Not executed inline...
    expect(result).toEqual(expect.objectContaining({ allowed: false }));
    // ...but NOT reported as a failure (#5107): the human approved and the
    // worker is running it, so the decision carries the handoff marker that
    // makes the tool result publish with isError:false.
    expect(result).toEqual(
      expect.objectContaining({ handoff: 'approved_executing', error: APPROVED_EXECUTING_MESSAGE }),
    );
    // ...and critically, the CAS was never even attempted, so the worker's
    // claim is still available and the intent is not stranded in `executing`.
    expect(mockTransitionIntent).not.toHaveBeenCalledWith(
      expect.anything(),
      'approved',
      'executing',
      expect.anything(),
      expect.anything(),
    );
  });

  it('does NOT advance when the approval is denied', async () => {
    vi.mocked(checkGuardrails).mockReturnValue({
      allowed: true,
      tier: 3,
      requiresApproval: true,
      description: 'Execute command',
    } as any);
    mockInsertReturning({ id: 'exec-plan-deny' });
    mockCreateActionIntent.mockResolvedValue(
      makeIntentSnapshot({ id: 'intent-plan-deny', approvalRequestIds: ['appr-plan-deny'] }),
    );
    mockWaitForIntentDecision.mockResolvedValue('rejected');
    const session = makeActiveSession({
      approvalMode: 'action_plan',
      activePlanId: 'plan-1',
      approvedPlanSteps: new Map([[0, { toolName: 'execute_command', input: { command: 'whoami' } }]]),
    });

    await createSessionPreToolUse(session)('execute_command', { command: 'whoami' });

    expect(session.currentPlanStepIndex).toBe(0);
    expect(session.eventBus.publish).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'plan_step_start' }),
    );
  });

  it('does NOT advance when the release CAS is lost to the worker', async () => {
    vi.mocked(checkGuardrails).mockReturnValue({
      allowed: true,
      tier: 3,
      requiresApproval: true,
      description: 'Execute command',
    } as any);
    mockInsertReturning({ id: 'exec-plan-lost' });
    mockCreateActionIntent.mockResolvedValue(
      makeIntentSnapshot({ id: 'intent-plan-lost', approvalRequestIds: ['appr-plan-lost'] }),
    );
    mockWaitForIntentDecision.mockResolvedValue('approved');
    mockTransitionIntent.mockResolvedValue(false);
    const session = makeActiveSession({
      approvalMode: 'action_plan',
      activePlanId: 'plan-1',
      approvedPlanSteps: new Map([[0, { toolName: 'execute_command', input: { command: 'whoami' } }]]),
    });

    const result = await createSessionPreToolUse(session)('execute_command', { command: 'whoami' });

    expect(result).toEqual({
      allowed: false,
      error: APPROVED_EXECUTING_MESSAGE,
      handoff: 'approved_executing',
    });
    expect(session.currentPlanStepIndex).toBe(0);
  });

  // The release CAS win alone is NOT authorization — the requester's access
  // must also be re-proved by revalidateApprovedIntentForRelease before the
  // step counts as run. Winning the CAS but failing revalidation must not
  // advance the plan.
  it('a Wisp release refusal surfaces its own reason, not the generic revalidation copy (W04 Review Focus 2)', async () => {
    vi.mocked(checkGuardrails).mockReturnValue({
      allowed: true,
      tier: 3,
      requiresApproval: true,
      description: 'Execute command',
    } as any);
    mockInsertReturning({ id: 'exec-wisp-revalidate-fail' });
    mockCreateActionIntent.mockResolvedValue(
      makeIntentSnapshot({ id: 'intent-wisp-revalidate-fail', approvalRequestIds: ['appr-wisp-revalidate-fail'] }),
    );
    mockWaitForIntentDecision.mockResolvedValue('approved');
    mockTransitionIntent.mockResolvedValue(true);
    mockRevalidateApprovedIntentForRelease.mockResolvedValue({
      ok: false,
      errorCode: 'wisp_grant_inactive',
      details: { wispRefusal: 'inactive', reason: 'Wisp is paused for this grant.', grantId: 'g-1', aiSessionId: 's-1' },
    });
    const result = await createSessionPreToolUse(makeActiveSession())('execute_command', { command: 'whoami' });
    expect(result).toEqual({ allowed: false, error: 'Wisp is paused for this grant.' });
  });

  it('a non-Wisp revalidation failure never surfaces details.reason', async () => {
    vi.mocked(checkGuardrails).mockReturnValue({
      allowed: true,
      tier: 3,
      requiresApproval: true,
      description: 'Execute command',
    } as any);
    mockInsertReturning({ id: 'exec-nonwisp-revalidate-fail' });
    mockCreateActionIntent.mockResolvedValue(
      makeIntentSnapshot({ id: 'intent-nonwisp-revalidate-fail', approvalRequestIds: ['appr-nonwisp-revalidate-fail'] }),
    );
    mockWaitForIntentDecision.mockResolvedValue('approved');
    mockTransitionIntent.mockResolvedValue(true);
    mockRevalidateApprovedIntentForRelease.mockResolvedValue({
      ok: false,
      errorCode: 'actor_invalid',
      details: { reason: 'internal detail that must stay private' },
    });
    const result = await createSessionPreToolUse(makeActiveSession())('execute_command', { command: 'whoami' });
    expect(result).toEqual({
      allowed: false,
      error: 'Authorization for this action could no longer be verified; it was not executed.',
    });
  });

  it('does NOT advance when the release CAS is won but revalidation fails', async () => {
    vi.mocked(checkGuardrails).mockReturnValue({
      allowed: true,
      tier: 3,
      requiresApproval: true,
      description: 'Execute command',
    } as any);
    mockInsertReturning({ id: 'exec-plan-revalidate-fail' });
    mockCreateActionIntent.mockResolvedValue(
      makeIntentSnapshot({ id: 'intent-plan-revalidate-fail', approvalRequestIds: ['appr-plan-revalidate-fail'] }),
    );
    mockWaitForIntentDecision.mockResolvedValue('approved');
    mockTransitionIntent.mockResolvedValue(true); // wins the release CAS
    mockRevalidateApprovedIntentForRelease.mockResolvedValue({ ok: false, errorCode: 'actor_invalid' });
    const session = makeActiveSession({
      approvalMode: 'action_plan',
      activePlanId: 'plan-1',
      approvedPlanSteps: new Map([[0, { toolName: 'execute_command', input: { command: 'whoami' } }]]),
    });

    const result = await createSessionPreToolUse(session)('execute_command', { command: 'whoami' });

    expect(result).toEqual({
      allowed: false,
      error: 'Authorization for this action could no longer be verified; it was not executed.',
    });
    expect(session.currentPlanStepIndex).toBe(0);
    expect(session.eventBus.publish).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'plan_step_start' }),
    );
    // #5205 W05 (#5210): the executing -> failed CAS this revalidation
    // failure drives must also publish the terminal outbox event.
    expect(mockPublishIntentTerminalOutbox).toHaveBeenCalledWith(
      expect.anything(),
      { id: 'intent-plan-revalidate-fail', orgId: 'org-1', taskId: null, requestingFlowRunId: null },
      'intent_failed',
    );
  });

  // #5326: a pre-execution terminal-CAS loss (this one on the revalidation
  // -failure path) used to be a bare console.warn — invisible to Prometheus.
  // It now bumps breeze_action_intents_total{outcome="cas_lost"} so contention
  // on the pre-execution terminalization paths is countable and alertable.
  it('bumps the cas_lost action-intent metric when a PRE-EXECUTION terminal CAS loses (#5326)', async () => {
    const onEvent = vi.fn();
    setActionIntentMetricsRecorder({ onEvent });
    try {
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true,
        tier: 3,
        requiresApproval: true,
        description: 'Execute command',
      } as any);
      mockInsertReturning({ id: 'exec-plan-revalidate-cas-lost' });
      mockCreateActionIntent.mockResolvedValue(
        makeIntentSnapshot({
          id: 'intent-plan-revalidate-cas-lost',
          approvalRequestIds: ['appr-plan-revalidate-cas-lost'],
        }),
      );
      mockWaitForIntentDecision.mockResolvedValue('approved');
      // Wins the approved -> executing release CAS; LOSES the terminal
      // executing -> failed CAS that the revalidation failure drives.
      mockTransitionIntent.mockResolvedValueOnce(true).mockResolvedValue(false);
      mockRevalidateApprovedIntentForRelease.mockResolvedValue({ ok: false, errorCode: 'actor_invalid' });
      const session = makeActiveSession({
        approvalMode: 'action_plan',
        activePlanId: 'plan-1',
        approvedPlanSteps: new Map([[0, { toolName: 'execute_command', input: { command: 'whoami' } }]]),
      });

      const result = await createSessionPreToolUse(session)('execute_command', { command: 'whoami' });

      expect(result).toEqual({
        allowed: false,
        error: 'Authorization for this action could no longer be verified; it was not executed.',
      });
      expect(onEvent).toHaveBeenCalledWith('chat', 'execute_command', 'cas_lost');
      // Discriminating control: the tool never ran, so this must NOT be
      // counted as an execution.
      expect(onEvent).not.toHaveBeenCalledWith('chat', 'execute_command', 'executed');
    } finally {
      setActionIntentMetricsRecorder(null);
    }
  });

  // Guard for the metric call itself: a throw out of the metrics layer must
  // not unwind into the caller's outer catch and replace the specific
  // revalidation diagnosis with a generic execution_error.
  it('keeps the specific revalidation error when the cas_lost metric recorder throws (#5326)', async () => {
    setActionIntentMetricsRecorder({
      onEvent: () => {
        throw new Error('prom registry exploded');
      },
    });
    try {
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true,
        tier: 3,
        requiresApproval: true,
        description: 'Execute command',
      } as any);
      mockInsertReturning({ id: 'exec-plan-metric-throws' });
      mockCreateActionIntent.mockResolvedValue(
        makeIntentSnapshot({
          id: 'intent-plan-metric-throws',
          approvalRequestIds: ['appr-plan-metric-throws'],
        }),
      );
      mockWaitForIntentDecision.mockResolvedValue('approved');
      mockTransitionIntent.mockResolvedValueOnce(true).mockResolvedValue(false);
      mockRevalidateApprovedIntentForRelease.mockResolvedValue({ ok: false, errorCode: 'actor_invalid' });
      const session = makeActiveSession({
        approvalMode: 'action_plan',
        activePlanId: 'plan-1',
        approvedPlanSteps: new Map([[0, { toolName: 'execute_command', input: { command: 'whoami' } }]]),
      });

      const result = await createSessionPreToolUse(session)('execute_command', { command: 'whoami' });

      expect(result).toEqual({
        allowed: false,
        error: 'Authorization for this action could no longer be verified; it was not executed.',
      });
    } finally {
      setActionIntentMetricsRecorder(null);
    }
  });

  // Control for the test above: when the terminal CAS WINS there is no
  // contention to report, so nothing may be counted as cas_lost.
  it('does NOT bump cas_lost when the pre-execution terminal CAS wins (#5326)', async () => {
    const onEvent = vi.fn();
    setActionIntentMetricsRecorder({ onEvent });
    try {
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true,
        tier: 3,
        requiresApproval: true,
        description: 'Execute command',
      } as any);
      mockInsertReturning({ id: 'exec-plan-revalidate-cas-won' });
      mockCreateActionIntent.mockResolvedValue(
        makeIntentSnapshot({
          id: 'intent-plan-revalidate-cas-won',
          approvalRequestIds: ['appr-plan-revalidate-cas-won'],
        }),
      );
      mockWaitForIntentDecision.mockResolvedValue('approved');
      mockTransitionIntent.mockResolvedValue(true);
      mockRevalidateApprovedIntentForRelease.mockResolvedValue({ ok: false, errorCode: 'actor_invalid' });
      const session = makeActiveSession({
        approvalMode: 'action_plan',
        activePlanId: 'plan-1',
        approvedPlanSteps: new Map([[0, { toolName: 'execute_command', input: { command: 'whoami' } }]]),
      });

      await createSessionPreToolUse(session)('execute_command', { command: 'whoami' });

      expect(onEvent).not.toHaveBeenCalledWith('chat', 'execute_command', 'cas_lost');
    } finally {
      setActionIntentMetricsRecorder(null);
    }
  });

  // Effect-digest revalidation (tier3-supervised-four-eyes design §4.1): the
  // inline chat-session release path must recompute and CAS-check the pinned
  // effect digest exactly like the durable release worker
  // (jobs/intentReleaseWorker.ts) does — a bare content_changed mismatch on
  // this path used to silently execute a stale-target action.
  it('does NOT advance and CASes to failed:content_changed when the recomputed effect digest mismatches', async () => {
    vi.mocked(checkGuardrails).mockReturnValue({
      allowed: true,
      tier: 3,
      requiresApproval: true,
      description: 'Execute command',
    } as any);
    mockInsertReturning({ id: 'exec-plan-digest-mismatch' });
    mockCreateActionIntent.mockResolvedValue(
      makeIntentSnapshot({ id: 'intent-plan-digest-mismatch', approvalRequestIds: ['appr-plan-digest-mismatch'] }),
    );
    mockWaitForIntentDecision.mockResolvedValue('approved');
    mockTransitionIntent.mockResolvedValue(true); // wins the release CAS
    // The stored digest was pinned at approval time; the freshly-recomputed
    // one no longer matches — the referenced content drifted underneath the
    // approval window.
    const selectChain: Record<string, unknown> = {
      from: vi.fn(() => selectChain),
      where: vi.fn(() => selectChain),
      limit: vi.fn(async () => [
        {
          id: 'intent-plan-digest-mismatch',
          boundArgumentDigest: 'digest',
          actionName: 'execute_command',
          arguments: { command: 'whoami' },
          effectDigest: 'stored-digest-abc',
        },
      ]),
    };
    vi.mocked(db.select).mockReturnValue(selectChain as any);
    mockComputeEffectDigest.mockResolvedValueOnce({ digest: 'recomputed-digest-xyz' });
    const session = makeActiveSession({
      approvalMode: 'action_plan',
      activePlanId: 'plan-1',
      approvedPlanSteps: new Map([[0, { toolName: 'execute_command', input: { command: 'whoami' } }]]),
    });

    const result = await createSessionPreToolUse(session)('execute_command', { command: 'whoami' });

    expect(result).toEqual({
      allowed: false,
      error: 'The referenced content changed after approval; it was not executed.',
    });
    // Never executed: the plan did not advance and no plan_step_start fired.
    expect(session.currentPlanStepIndex).toBe(0);
    expect(session.eventBus.publish).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: 'plan_step_start' }),
    );
    // The intent was CAS'd executing -> failed with the same error_code the
    // durable release worker uses for this exact condition.
    expect(mockTransitionIntent).toHaveBeenCalledWith(
      'intent-plan-digest-mismatch',
      'executing',
      'failed',
      { errorCode: 'content_changed' },
    );
    // #5205 W05 (#5210): same CAS win must publish the terminal outbox event.
    expect(mockPublishIntentTerminalOutbox).toHaveBeenCalledWith(
      expect.anything(),
      { id: 'intent-plan-digest-mismatch', orgId: 'org-1', taskId: null, requestingFlowRunId: null },
      'intent_failed',
    );
  });

  // Topology M4-D3 (#6000): the inline release refuses a mandatory-pin tool
  // with no pinned digest — same explicit refusal as the durable worker.
  it('CASes to failed:digest_required and never recomputes when diagnose_connectivity carries no digest', async () => {
    vi.mocked(checkGuardrails).mockReturnValue({
      allowed: true, tier: 3, requiresApproval: true, description: 'Topology diagnostic',
    } as any);
    mockInsertReturning({ id: 'exec-topology-unpinned' });
    mockCreateActionIntent.mockResolvedValue(
      makeIntentSnapshot({ id: 'intent-topology-unpinned', approvalRequestIds: ['appr-topology-unpinned'] }),
    );
    mockWaitForIntentDecision.mockResolvedValue('approved');
    mockTransitionIntent.mockResolvedValue(true);
    const selectChain: Record<string, unknown> = {
      from: vi.fn(() => selectChain),
      where: vi.fn(() => selectChain),
      limit: vi.fn(async () => [{
        id: 'intent-topology-unpinned', boundArgumentDigest: 'digest', actionName: 'diagnose_connectivity',
        arguments: { site_id: 's' }, effectDigest: null,
      }]),
    };
    vi.mocked(db.select).mockReturnValue(selectChain as any);
    mockComputeEffectDigest.mockClear();

    // The mocked registry only knows ordinary tools; the refusal keys off the
    // STORED intent's action name, which is what the release actually runs.
    const result = await createSessionPreToolUse(makeActiveSession())('execute_command', { command: 'whoami' });

    expect(result).toEqual({ allowed: false, error: 'This action requires a pinned effect and could not be verified; it was not executed.' });
    expect(mockComputeEffectDigest).not.toHaveBeenCalled();
    expect(mockTransitionIntent).toHaveBeenCalledWith('intent-topology-unpinned', 'executing', 'failed', { errorCode: 'digest_required' });
  });

  it('CASes to failed:digest_required when manage_accounting_sync push carries no digest', async () => {
    for (const [args, expectRefusal] of [
      [{ action: 'push', provider: 'xero', invoiceId: 'inv-1' }, true],
    ] as const) {
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true, tier: 3, requiresApproval: true, description: 'Accounting push',
      } as any);
      mockInsertReturning({ id: 'exec-acct-unpinned' });
      mockCreateActionIntent.mockResolvedValue(
        makeIntentSnapshot({ id: 'intent-acct-unpinned', approvalRequestIds: ['appr-acct-unpinned'] }),
      );
      mockWaitForIntentDecision.mockResolvedValue('approved');
      mockTransitionIntent.mockResolvedValue(true);
      const selectChain: Record<string, unknown> = {
        from: vi.fn(() => selectChain),
        where: vi.fn(() => selectChain),
        limit: vi.fn(async () => [{
          id: 'intent-acct-unpinned', boundArgumentDigest: 'digest', actionName: 'manage_accounting_sync',
          arguments: args, effectDigest: null,
        }]),
      };
      vi.mocked(db.select).mockReturnValue(selectChain as any);
      mockComputeEffectDigest.mockClear();

      await createSessionPreToolUse(makeActiveSession())('execute_command', { command: 'whoami' }).catch(() => undefined);

      const refused = mockTransitionIntent.mock.calls.some(
        (c) => c[3] && (c[3] as { errorCode?: string }).errorCode === 'digest_required',
      );
      expect(refused).toBe(expectRefusal);
      if (expectRefusal) {
        expect(mockTransitionIntent).toHaveBeenCalledWith('intent-acct-unpinned', 'executing', 'failed', { errorCode: 'digest_required' });
        expect(mockComputeEffectDigest).not.toHaveBeenCalled();
      }
    }
  });

  // #5232, `executed: false` branch. The other half of `reportLostTerminalCas`:
  // a CAS lost BEFORE the tool ran is the mutual exclusion working, not a lost
  // outcome — nothing executed, so there is no result to strand and no reason
  // to duplicate an audit row the winner already wrote. Without this test the
  // "quiet on the pre-execution path" decision (which mirrors
  // intentReleaseWorker.ts's failIntent) is unproven, and a regression that
  // started marking these would look identical to the real thing.
  it('does NOT write a CAS-lost marker or capture when the digest-mismatch CAS loses BEFORE the tool ran (#5232)', async () => {
    vi.mocked(checkGuardrails).mockReturnValue({
      allowed: true,
      tier: 3,
      requiresApproval: true,
      description: 'Execute command',
    } as any);
    mockInsertReturning({ id: 'exec-digest-cas-lost' });
    mockCreateActionIntent.mockResolvedValue(
      makeIntentSnapshot({ id: 'intent-digest-cas-lost', approvalRequestIds: ['appr-digest-cas-lost'] }),
    );
    mockWaitForIntentDecision.mockResolvedValue('approved');
    // The approved -> executing release CAS WINS; only the terminal
    // executing -> failed:content_changed CAS loses.
    mockTransitionIntent.mockResolvedValueOnce(true).mockResolvedValue(false);
    const selectChain: Record<string, unknown> = {
      from: vi.fn(() => selectChain),
      where: vi.fn(() => selectChain),
      limit: vi.fn(async () => [
        {
          id: 'intent-digest-cas-lost',
          orgId: 'org-of-the-intent',
          boundArgumentDigest: 'digest',
          actionName: 'execute_command',
          arguments: { command: 'whoami' },
          effectDigest: 'stored-digest-abc',
        },
      ]),
    };
    vi.mocked(db.select).mockReturnValue(selectChain as any);
    mockComputeEffectDigest.mockResolvedValueOnce({ digest: 'recomputed-digest-xyz' });
    const session = makeActiveSession({ approvalMode: 'per_step' });

    const result = await createSessionPreToolUse(session)('execute_command', { command: 'whoami' });

    // The recompute is for the org the intent is filed in (W16 PR B, #6786).
    expect(mockComputeEffectDigest).toHaveBeenCalledWith(
      'execute_command', { command: 'whoami' }, expect.anything(), { intentOrgId: 'org-of-the-intent' },
    );

    // Still refuses to execute — losing the terminal CAS must not turn a
    // content_changed stop into an allowed run.
    expect(result).toEqual({
      allowed: false,
      error: 'The referenced content changed after approval; it was not executed.',
    });
    expect(mockTransitionIntent).toHaveBeenCalledWith(
      'intent-digest-cas-lost',
      'executing',
      'failed',
      { errorCode: 'content_changed' },
    );
    // No side effect happened, so no marker and no Sentry event.
    expect(
      mockWriteAuditEvent.mock.calls.find((c) => (c[1] as any)?.action === 'action_intent.executed'),
    ).toBeUndefined();
    expect(mockCaptureException).not.toHaveBeenCalled();
    // A lost CAS means the winner owns the outbox row too.
    expect(mockPublishIntentTerminalOutbox).not.toHaveBeenCalled();
  });

  // The mirror image: a stored NULL effect digest (supervised intents never
  // pin one; unpinnable four_eyes intents skip it too) must skip the
  // recompute entirely and let the step execute normally — proves the check
  // is opt-in on a stored digest, not a blanket recompute-and-compare.
  it('executes normally and never calls the digest recompute when the stored effect digest is null', async () => {
    vi.mocked(checkGuardrails).mockReturnValue({
      allowed: true,
      tier: 3,
      requiresApproval: true,
      description: 'Execute command',
    } as any);
    mockInsertReturning({ id: 'exec-plan-digest-null' });
    mockCreateActionIntent.mockResolvedValue(
      makeIntentSnapshot({ id: 'intent-plan-digest-null', approvalRequestIds: ['appr-plan-digest-null'] }),
    );
    mockWaitForIntentDecision.mockResolvedValue('approved');
    mockTransitionIntent.mockResolvedValue(true);
    const selectChain: Record<string, unknown> = {
      from: vi.fn(() => selectChain),
      where: vi.fn(() => selectChain),
      limit: vi.fn(async () => [
        {
          id: 'intent-plan-digest-null',
          boundArgumentDigest: 'digest',
          actionName: 'execute_command',
          arguments: { command: 'whoami' },
          effectDigest: null,
          approvalScope: 'supervised',
          decidedVia: 'session_tap',
        },
      ]),
    };
    vi.mocked(db.select).mockReturnValue(selectChain as any);
    const session = makeActiveSession({
      approvalMode: 'action_plan',
      activePlanId: 'plan-1',
      approvedPlanSteps: new Map([[0, { toolName: 'execute_command', input: { command: 'whoami' } }]]),
    });

    const result = await createSessionPreToolUse(session)('execute_command', { command: 'whoami' });

    // #5645: the inline release, like the durable worker, ALWAYS hands the
    // handler the released intent's decision record (approval_method is
    // derived from it) — but nothing was verified, so no verified material.
    expect(result).toEqual({
      allowed: true,
      intentId: 'intent-plan-digest-null',
      context: { releaseDecision: { approvalScope: 'supervised', decidedVia: 'session_tap' } },
    });
    expect(session.currentPlanStepIndex).toBe(1);
    expect(mockComputeEffectDigest).not.toHaveBeenCalled();
    expect((result as { context?: { verifiedRunScript?: unknown } }).context?.verifiedRunScript).toBeUndefined();
    // No content_changed CAS — only the approved -> executing CAS ran.
    expect(mockTransitionIntent).not.toHaveBeenCalledWith(
      expect.anything(),
      'executing',
      'failed',
      expect.objectContaining({ errorCode: 'content_changed' }),
    );
  });

  // #3409 PR4c-1: the inline path verifies here (createSessionPreToolUse) but
  // the tool runs later, from aiAgentSdkTools.ts's makeHandler. The two are
  // coupled by this callback's RETURN VALUE (the same channel `intentId`
  // already travels on), so the material the recompute resolved is carried
  // across rather than re-read inside the handler.
  it('carries the verified material from a MATCHING recompute back to the handler', async () => {
    vi.mocked(checkGuardrails).mockReturnValue({
      allowed: true,
      tier: 3,
      requiresApproval: true,
      description: 'Execute command',
    } as any);
    mockInsertReturning({ id: 'exec-plan-digest-match' });
    mockCreateActionIntent.mockResolvedValue(
      makeIntentSnapshot({ id: 'intent-plan-digest-match', approvalRequestIds: ['appr-plan-digest-match'] }),
    );
    mockWaitForIntentDecision.mockResolvedValue('approved');
    mockTransitionIntent.mockResolvedValue(true); // wins the release CAS
    const selectChain: Record<string, unknown> = {
      from: vi.fn(() => selectChain),
      where: vi.fn(() => selectChain),
      limit: vi.fn(async () => [
        {
          id: 'intent-plan-digest-match',
          boundArgumentDigest: 'digest',
          actionName: 'execute_command',
          arguments: { command: 'whoami' },
          effectDigest: 'stored-digest-abc',
          approvalScope: 'four_eyes',
          decidedVia: 'webauthn_platform',
        },
      ]),
    };
    vi.mocked(db.select).mockReturnValue(selectChain as any);
    const verifiedRunScript = {
      snapshot: { script: { id: 's-1' } },
      scriptRow: { id: 's-1' },
      scope: { orgIds: new Set(['org-1']) },
    };
    mockComputeEffectDigest.mockResolvedValueOnce({
      digest: 'stored-digest-abc', // matches
      context: { verifiedRunScript },
    });
    const session = makeActiveSession({
      approvalMode: 'action_plan',
      activePlanId: 'plan-1',
      approvedPlanSteps: new Map([[0, { toolName: 'execute_command', input: { command: 'whoami' } }]]),
    });

    const result = await createSessionPreToolUse(session)('execute_command', { command: 'whoami' });

    expect(result.allowed).toBe(true);
    // Identity, not shape: the handler must get the very object the recompute
    // resolved, so a re-read cannot masquerade as the verified one.
    expect((result as { context?: { verifiedRunScript?: unknown } }).context?.verifiedRunScript)
      .toBe(verifiedRunScript);
    // #5645: the decision record rides ALONGSIDE the verified material.
    expect((result as { context?: { releaseDecision?: unknown } }).context?.releaseDecision)
      .toEqual({ approvalScope: 'four_eyes', decidedVia: 'webauthn_platform' });
  });

  // Network-isolation W13 (#10101): the episode binding a four-eyes
  // release_containment approval was pinned over reaches the handler from the
  // same matching recompute (the handler refuses without it).
  it('carries the release_containment episode binding from a MATCHING recompute back to the handler', async () => {
    const releaseInput = {
      deviceId: '11111111-1111-4111-8111-111111111111',
      isolationId: '33333333-3333-4333-8333-333333333333',
      reason: 'Incident contained',
    };
    vi.mocked(checkGuardrails).mockReturnValue({
      allowed: true, tier: 3, requiresApproval: true, approvalScope: 'four_eyes', description: 'Release network isolation',
    } as any);
    mockInsertReturning({ id: 'exec-plan-release' });
    mockCreateActionIntent.mockResolvedValue(
      makeIntentSnapshot({ id: 'intent-plan-release', approvalRequestIds: ['appr-plan-release'] }),
    );
    mockWaitForIntentDecision.mockResolvedValue('approved');
    mockTransitionIntent.mockResolvedValue(true); // wins the release CAS
    const selectChain: Record<string, unknown> = {
      from: vi.fn(() => selectChain),
      where: vi.fn(() => selectChain),
      limit: vi.fn(async () => [
        {
          id: 'intent-plan-release',
          boundArgumentDigest: 'digest',
          actionName: 'release_containment',
          arguments: releaseInput,
          effectDigest: 'stored-release-digest',
          approvalScope: 'four_eyes',
          decidedVia: 'webauthn_platform',
        },
      ]),
    };
    vi.mocked(db.select).mockReturnValue(selectChain as any);
    const verifiedIsolationRelease = {
      orgId: '22222222-2222-4222-8222-222222222222', deviceId: releaseInput.deviceId,
      isolationId: releaseInput.isolationId, generation: 3,
    };
    mockComputeEffectDigest.mockResolvedValueOnce({
      digest: 'stored-release-digest', // matches
      context: { verifiedIsolationRelease },
    });
    const session = makeActiveSession({
      approvalMode: 'action_plan',
      activePlanId: 'plan-1',
      approvedPlanSteps: new Map([[0, { toolName: 'release_containment', input: releaseInput }]]),
    });

    const result = await createSessionPreToolUse(session)('release_containment', releaseInput);

    expect(result.allowed).toBe(true);
    expect((result as { context?: { verifiedIsolationRelease?: unknown } }).context?.verifiedIsolationRelease)
      .toBe(verifiedIsolationRelease);
    expect((result as { intentId?: string }).intentId).toBe('intent-plan-release');
  });

  // Regression guards restored from PR #2853. Task 1 necessarily inverted the
  // originals (they asserted the pre-Task-1 early-advance behavior); they
  // become meaningful again now that the advance happens at the authorize
  // point instead of being removed outright.
  it('a following step still matches after an earlier tier-3 step was authorized (regression guard restored from PR #2853)', async () => {
    vi.mocked(checkGuardrails).mockReturnValueOnce({
      allowed: true,
      tier: 3,
      requiresApproval: true,
      description: 'Execute command',
    } as any);
    mockInsertReturning({ id: 'exec-plan-seq-0' });
    mockCreateActionIntent.mockResolvedValue(
      makeIntentSnapshot({ id: 'intent-plan-seq-0', approvalRequestIds: ['appr-plan-seq-0'] }),
    );
    mockWaitForIntentDecision.mockResolvedValue('approved');
    mockTransitionIntent.mockResolvedValue(true);
    const session = makeActiveSession({
      approvalMode: 'action_plan',
      activePlanId: 'plan-1',
      approvedPlanSteps: new Map([
        [0, { toolName: 'execute_command', input: { command: 'whoami' } }],
        [1, { toolName: 'take_screenshot', input: { deviceId: 'd-1' } }],
      ]),
    });

    // Step 0: effective tier 3 — goes through the durable intent, wins the
    // release CAS, and is authorized. The index must land on 1.
    const first = await createSessionPreToolUse(session)('execute_command', { command: 'whoami' });
    expect(first).toEqual({ allowed: true, intentId: 'intent-plan-seq-0', context: RELEASED_CONTEXT });
    expect(session.currentPlanStepIndex).toBe(1);

    // Step 1: effective tier 2, non-secret — eligible for the plan shortcut.
    // If the plan desynced (e.g. treated every later call as a deviation
    // because it stopped reading matchPlanStep against the advanced index),
    // this would fall through to the per-step approval bridge instead of
    // matching step 1 and taking the shortcut.
    vi.mocked(checkGuardrails).mockReturnValue({
      allowed: true,
      tier: 2,
      requiresApproval: true,
      description: 'Take screenshot',
    } as any);
    const values = mockInsertValues();

    const second = await createSessionPreToolUse(session)('take_screenshot', { deviceId: 'd-1' });

    expect(second).toEqual({ allowed: true });
    expect(mockCreateActionIntent).toHaveBeenCalledTimes(1); // not called again for step 1
    expect(values).toHaveBeenCalledWith(expect.objectContaining({
      toolName: 'take_screenshot',
      status: 'executing',
    }));
    expect(session.eventBus.publish).toHaveBeenCalledWith(expect.objectContaining({
      type: 'plan_step_start',
      stepIndex: 1,
      toolName: 'take_screenshot',
    }));
    expect(session.currentPlanStepIndex).toBe(2);
  });

  it('a plan ENDING on an approved tier-3 step reaches completion (regression guard restored from PR #2853)', async () => {
    vi.mocked(checkGuardrails).mockReturnValue({
      allowed: true,
      tier: 3,
      requiresApproval: true,
      description: 'Execute command',
    } as any);
    mockInsertReturning({ id: 'exec-plan-end' });
    mockCreateActionIntent.mockResolvedValue(
      makeIntentSnapshot({ id: 'intent-plan-end', approvalRequestIds: ['appr-plan-end'] }),
    );
    mockWaitForIntentDecision.mockResolvedValue('approved');
    mockTransitionIntent.mockResolvedValue(true);
    const session = makeActiveSession({
      approvalMode: 'action_plan',
      activePlanId: 'plan-1',
      approvedPlanSteps: new Map([[0, { toolName: 'execute_command', input: { command: 'whoami' } }]]),
    });

    const preResult = await createSessionPreToolUse(session)('execute_command', { command: 'whoami' });
    expect(preResult).toEqual({ allowed: true, intentId: 'intent-plan-end', context: RELEASED_CONTEXT });
    expect(session.currentPlanStepIndex).toBe(1);

    mockTransitionIntent.mockClear();
    const postToolUse = createSessionPostToolUse(session);
    await postToolUse(
      'execute_command',
      { command: 'whoami' },
      JSON.stringify({ status: 'completed' }),
      false,
      10,
    );

    // This is the "stranded plan" bug PR #2853 fixed: a plan whose LAST step
    // requires durable tier-3 approval must still reach plan_complete once
    // that step is genuinely authorized and finishes — not get stuck with
    // activePlanId set forever.
    expect(session.eventBus.publish).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'plan_complete', planId: 'plan-1', status: 'completed' }),
    );
    expect(session.activePlanId).toBeNull();
    // Matches the original PR #2853 assertion this guard restores: the plan
    // slot map itself is cleared on completion, not just the id/index.
    expect(session.approvedPlanSteps.size).toBe(0);
    // Pins the actual defect narrative from this commit: plan_step_complete
    // must be indexed against the step that just ran (0), not a stale or
    // off-by-one index — mis-indexing this event is exactly what a
    // regressed advance point would produce.
    expect(session.eventBus.publish).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'plan_step_complete', planId: 'plan-1', stepIndex: 0, toolName: 'execute_command' }),
    );
  });
});

// ============================================
// Task 3: abort the plan on every non-executing exit. Without this the plan
// stays active after a denied, timed-out, or failed tier-3 step and the
// model can proceed straight to the next step as if the refused step had
// run — exactly the shortcut Tasks 1/2 close for the EXECUTING path, left
// open here for the non-executing exits.
// ============================================

describe('Task 3: a plan aborts when a tier-3 step does not execute', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockCreateActionIntent.mockReset();
    mockWaitForIntentDecision.mockReset();
    mockTransitionIntent.mockReset();
    mockRevalidateApprovedIntentForRelease.mockReset();
    mockRevalidateApprovedIntentForRelease.mockResolvedValue({ ok: true, auth: {} } as IntentReleaseRevalidation);
    // Chainable system-context select used by the inline release-win read
    // (loads the intent row + winning approval before revalidation) — same
    // shape as the Task 2 describe's beforeEach above.
    const selectChain: Record<string, unknown> = {
      from: vi.fn(() => selectChain),
      where: vi.fn(() => selectChain),
      limit: vi.fn(async () => [{ id: 'intent', boundArgumentDigest: 'digest', ...RELEASED_INTENT_DECISION }]),
    };
    vi.mocked(db.select).mockReturnValue(selectChain as any);
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn(() => ({ where: vi.fn().mockResolvedValue(undefined) })),
    } as any);
  });

  const denials: Array<[string, () => void]> = [
    ['denied', () => { mockWaitForIntentDecision.mockResolvedValue('rejected'); }],
    ['timed out', () => { mockWaitForIntentDecision.mockResolvedValue('pending_approval'); }],
    ['lost the release CAS', () => {
      mockWaitForIntentDecision.mockResolvedValue('approved');
      mockTransitionIntent.mockResolvedValue(false);
    }],
    ['intent creation failed', () => { mockCreateActionIntent.mockRejectedValue(new Error('boom')); }],
  ];

  it.each(denials)('aborts the plan when the step %s', async (_label, arrange) => {
    vi.mocked(checkGuardrails).mockReturnValue({
      allowed: true,
      tier: 3,
      requiresApproval: true,
      description: 'Execute command',
    } as any);
    mockInsertReturning({ id: 'exec-task3-denial' });
    mockCreateActionIntent.mockResolvedValue(
      makeIntentSnapshot({ id: 'intent-task3-denial', approvalRequestIds: ['appr-task3-denial'] }),
    );
    const session = makeActiveSession({
      approvalMode: 'action_plan',
      activePlanId: 'plan-1',
      approvedPlanSteps: new Map([[0, { toolName: 'execute_command', input: { command: 'whoami' } }]]),
    });
    arrange();

    const res = await createSessionPreToolUse(session)('execute_command', { command: 'whoami' });

    expect(res.allowed).toBe(false);
    // The plan must not stay active past a step nobody authorized.
    expect(session.activePlanId).toBeNull();
    expect(session.currentPlanStepIndex).toBe(0);
    expect(session.approvedPlanSteps.size).toBe(0);
    expect(session.eventBus.publish).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'plan_complete', planId: 'plan-1', status: 'aborted' }),
    );
  });

  // NOTE (review finding, Important 3): a prior version of this describe
  // block had a test named "a following step does not execute after the
  // plan aborted" that called createSessionPreToolUse a second time for a
  // DIFFERENT tool at plan index 1 and asserted the second call didn't take
  // the shortcut. It was vacuous — with the abort disabled, every
  // substantive assertion in it still passed identically. The reason:
  // matchPlanStep only ever reads `session.currentPlanStepIndex`, and Task 2
  // deliberately leaves that at 0 after any non-executing exit (advancing it
  // early is exactly the bug Task 2 removes) — so a "step 1" entry can never
  // be reached from this flow, whether or not the plan aborted. The only
  // observable, abort-caused differences are `session.activePlanId`,
  // `session.approvedPlanSteps`, and the `plan_complete`/'aborted' event —
  // all already covered by the `it.each(denials)` block above and the
  // dedicated per-exit tests below. Deleted rather than kept as a test whose
  // title and comments describe a mechanism that cannot fire.

  // ----------------------------------------------------------------------
  // Per-exit coverage for sites the `it.each(denials)` block above does NOT
  // reach: the shared ledger-insert try/catch and the `!approvalExec` check
  // (both before the tier>=3 split), the `!intentRow` exit after winning the
  // release CAS, and the `!revalidation.ok` exit. A prior review unwrapped
  // all four simultaneously and the suite stayed green — these tests close
  // that gap, one exit per test.
  // ----------------------------------------------------------------------

  // #7918: a second run_script on a proposal an earlier intent already
  // claimed used to come back as the generic "Failed to create approval
  // record", which told the model nothing — it reported that nothing ran.
  it('tells the model why a run_script proposal cannot be run again instead of a generic failure (#7918)', async () => {
    vi.mocked(checkGuardrails).mockReturnValue({
      allowed: true, tier: 3, requiresApproval: true, description: 'Run script',
    } as any);
    mockInsertReturning({ id: 'exec-7918' });
    mockCreateActionIntent.mockRejectedValue(Object.assign(
      new Error('Proposal p-7918 is not runnable: it is not reviewed, has expired, or has already been claimed by another intent'),
      { name: 'ActionIntentError', code: 'proposal_not_runnable' },
    ));
    const session = makeActiveSession({});

    const res = await createSessionPreToolUse(session)('run_script', { proposalId: 'p-7918', deviceIds: ['d1'] });

    expect(res.allowed).toBe(false);
    const error = (res as { error: string }).error;
    expect(error).toMatch(/^proposal_not_runnable: /);
    expect(error).toContain('p-7918');
    expect(error).toContain('get_script_proposal');
    expect(error).toContain('get_script_execution');
    expect(error).not.toContain('Failed to create approval record');
  });

  it('keeps the generic message for any other intent-creation failure (#7918)', async () => {
    vi.mocked(checkGuardrails).mockReturnValue({
      allowed: true, tier: 3, requiresApproval: true, description: 'Run script',
    } as any);
    mockInsertReturning({ id: 'exec-7918b' });
    mockCreateActionIntent.mockRejectedValue(new Error('connection reset'));

    const res = await createSessionPreToolUse(makeActiveSession({}))('run_script', { proposalId: 'p-1', deviceIds: ['d1'] });

    expect(res).toEqual({ allowed: false, error: 'Failed to create approval record' });
  });

  it('aborts the plan when creating the approval ledger record throws', async () => {
    vi.mocked(checkGuardrails).mockReturnValue({
      allowed: true,
      tier: 3,
      requiresApproval: true,
      description: 'Execute command',
    } as any);
    vi.mocked(db.insert).mockReturnValue({
      values: vi.fn(() => ({ returning: vi.fn().mockRejectedValue(new Error('db down')) })),
    } as any);
    const session = makeActiveSession({
      approvalMode: 'action_plan',
      activePlanId: 'plan-1',
      approvedPlanSteps: new Map([[0, { toolName: 'execute_command', input: { command: 'whoami' } }]]),
    });

    const res = await createSessionPreToolUse(session)('execute_command', { command: 'whoami' });

    expect(res).toEqual({ allowed: false, error: 'Failed to create approval record' });
    // Never reached createActionIntent — the ledger insert failed first.
    expect(mockCreateActionIntent).not.toHaveBeenCalled();
    expect(session.activePlanId).toBeNull();
    expect(session.approvedPlanSteps.size).toBe(0);
  });

  it('aborts the plan when the approval ledger insert returns no row', async () => {
    vi.mocked(checkGuardrails).mockReturnValue({
      allowed: true,
      tier: 3,
      requiresApproval: true,
      description: 'Execute command',
    } as any);
    vi.mocked(db.insert).mockReturnValue({
      values: vi.fn(() => ({ returning: vi.fn().mockResolvedValue([]) })),
    } as any);
    const session = makeActiveSession({
      approvalMode: 'action_plan',
      activePlanId: 'plan-1',
      approvedPlanSteps: new Map([[0, { toolName: 'execute_command', input: { command: 'whoami' } }]]),
    });

    const res = await createSessionPreToolUse(session)('execute_command', { command: 'whoami' });

    expect(res).toEqual({ allowed: false, error: 'Failed to create approval record' });
    expect(mockCreateActionIntent).not.toHaveBeenCalled();
    expect(session.activePlanId).toBeNull();
    expect(session.approvedPlanSteps.size).toBe(0);
  });

  it('aborts the plan when the intent row vanished after winning the release CAS', async () => {
    vi.mocked(checkGuardrails).mockReturnValue({
      allowed: true,
      tier: 3,
      requiresApproval: true,
      description: 'Execute command',
    } as any);
    mockInsertReturning({ id: 'exec-task3-vanish' });
    mockCreateActionIntent.mockResolvedValue(
      makeIntentSnapshot({ id: 'intent-task3-vanish', approvalRequestIds: ['appr-task3-vanish'] }),
    );
    mockWaitForIntentDecision.mockResolvedValue('approved');
    mockTransitionIntent.mockResolvedValue(true); // wins the release CAS
    // Override this test's system-context select so BOTH the intent-row and
    // approval-row reads come back empty — reaches the `!intentRow` branch.
    const vanishedSelectChain: Record<string, unknown> = {
      from: vi.fn(() => vanishedSelectChain),
      where: vi.fn(() => vanishedSelectChain),
      limit: vi.fn(async () => []),
    };
    vi.mocked(db.select).mockReturnValue(vanishedSelectChain as any);
    const session = makeActiveSession({
      approvalMode: 'action_plan',
      activePlanId: 'plan-1',
      approvedPlanSteps: new Map([[0, { toolName: 'execute_command', input: { command: 'whoami' } }]]),
    });

    const res = await createSessionPreToolUse(session)('execute_command', { command: 'whoami' });

    expect(res).toEqual({ allowed: false, error: 'Approved action could not be revalidated for execution.' });
    expect(session.activePlanId).toBeNull();
    expect(session.approvedPlanSteps.size).toBe(0);
  });

  it('aborts the plan when the release CAS is won but revalidation fails', async () => {
    vi.mocked(checkGuardrails).mockReturnValue({
      allowed: true,
      tier: 3,
      requiresApproval: true,
      description: 'Execute command',
    } as any);
    mockInsertReturning({ id: 'exec-task3-revalidate' });
    mockCreateActionIntent.mockResolvedValue(
      makeIntentSnapshot({ id: 'intent-task3-revalidate', approvalRequestIds: ['appr-task3-revalidate'] }),
    );
    mockWaitForIntentDecision.mockResolvedValue('approved');
    mockTransitionIntent.mockResolvedValue(true); // wins the release CAS
    mockRevalidateApprovedIntentForRelease.mockResolvedValue({ ok: false, errorCode: 'actor_invalid' });
    const session = makeActiveSession({
      approvalMode: 'action_plan',
      activePlanId: 'plan-1',
      approvedPlanSteps: new Map([[0, { toolName: 'execute_command', input: { command: 'whoami' } }]]),
    });

    const res = await createSessionPreToolUse(session)('execute_command', { command: 'whoami' });

    expect(res).toEqual({
      allowed: false,
      error: 'Authorization for this action could no longer be verified; it was not executed.',
    });
    expect(session.activePlanId).toBeNull();
    expect(session.approvedPlanSteps.size).toBe(0);
    // #5205 W05 (#5210): the executing -> failed CAS this revalidation
    // failure drives must also publish the terminal outbox event.
    expect(mockPublishIntentTerminalOutbox).toHaveBeenCalledWith(
      expect.anything(),
      { id: 'intent-task3-revalidate', orgId: 'org-1', taskId: null, requestingFlowRunId: null },
      'intent_failed',
    );
  });

  // ----------------------------------------------------------------------
  // Important 5: an uncaught throw anywhere in the tier-3 body (not just a
  // handled `allowed:false` exit) must still funnel through
  // failMatchedPlanStep, not propagate out and skip the abort entirely.
  // ----------------------------------------------------------------------

  it('aborts the plan when an uncaught error is thrown mid-flow (Important 5 — e.g. waitForIntentDecision throws)', async () => {
    vi.mocked(checkGuardrails).mockReturnValue({
      allowed: true,
      tier: 3,
      requiresApproval: true,
      description: 'Execute command',
    } as any);
    mockInsertReturning({ id: 'exec-task3-throw' });
    mockCreateActionIntent.mockResolvedValue(
      makeIntentSnapshot({ id: 'intent-task3-throw', approvalRequestIds: ['appr-task3-throw'] }),
    );
    mockWaitForIntentDecision.mockRejectedValue(new Error('boom-throw'));
    const session = makeActiveSession({
      approvalMode: 'action_plan',
      activePlanId: 'plan-1',
      approvedPlanSteps: new Map([[0, { toolName: 'execute_command', input: { command: 'whoami' } }]]),
    });

    const res = await createSessionPreToolUse(session)('execute_command', { command: 'whoami' });

    expect(res).toEqual({
      allowed: false,
      error: 'An unexpected error occurred while processing this action; it was not executed.',
    });
    expect(session.activePlanId).toBeNull();
    expect(session.approvedPlanSteps.size).toBe(0);
  });

  it('CASes the intent executing -> failed (self-heal) when an uncaught error is thrown AFTER winning the release CAS', async () => {
    // Distinct from "aborts the plan when an uncaught error is thrown
    // mid-flow" above: that test throws from waitForIntentDecision, which
    // fires BEFORE the approved -> executing CAS is even attempted, so
    // mockTransitionIntent is only ever called once (and never wins). This
    // test throws from the post-CAS-win system-context read instead — the
    // window where `intent` (declared with `let` inside the try) has
    // already gone out of scope by the time the catch runs, so only a
    // hoisted id captured at the CAS win can be used to self-heal the row.
    // Without that self-heal the intent is stranded at `executing` until
    // the stale-execution reaper sweeps it 20 minutes later.
    vi.mocked(checkGuardrails).mockReturnValue({
      allowed: true,
      tier: 3,
      requiresApproval: true,
      description: 'Execute command',
    } as any);
    mockInsertReturning({ id: 'exec-selfheal' });
    mockCreateActionIntent.mockResolvedValue(
      makeIntentSnapshot({ id: 'intent-selfheal', approvalRequestIds: ['appr-selfheal'] }),
    );
    mockWaitForIntentDecision.mockResolvedValue('approved');
    mockTransitionIntent.mockResolvedValue(true); // wins the approved -> executing CAS
    // Override this test's system-context select (intent-row + winning-
    // approval read) to throw synchronously, simulating a DB hiccup strictly
    // after the CAS win.
    vi.mocked(db.select).mockImplementation(() => {
      throw new Error('system-context select blew up');
    });
    const session = makeActiveSession({
      approvalMode: 'action_plan',
      activePlanId: 'plan-1',
      approvedPlanSteps: new Map([[0, { toolName: 'execute_command', input: { command: 'whoami' } }]]),
    });

    const res = await createSessionPreToolUse(session)('execute_command', { command: 'whoami' });

    expect(res).toEqual({
      allowed: false,
      error: 'An unexpected error occurred while processing this action; it was not executed.',
    });
    // The CAS that won release ('approved' -> 'executing') is the first
    // call; the self-heal CAS ('executing' -> 'failed') must be the second.
    expect(mockTransitionIntent).toHaveBeenNthCalledWith(
      1,
      'intent-selfheal',
      'approved',
      'executing',
      expect.objectContaining({ executedAt: null, executionStartedAt: expect.any(Date) }),
      { requireNotExpired: 'release' },
    );
    expect(mockTransitionIntent).toHaveBeenNthCalledWith(
      2,
      'intent-selfheal',
      'executing',
      'failed',
      { errorCode: 'execution_error' },
    );
    expect(session.activePlanId).toBeNull();
    expect(session.approvedPlanSteps.size).toBe(0);
    // #5205 W05 (#5210): the self-heal CAS win must also publish the
    // terminal outbox event — without this, a stranded-intent self-heal
    // would silently never wake anything watching for the outcome.
    expect(mockPublishIntentTerminalOutbox).toHaveBeenCalledWith(
      expect.anything(),
      { id: 'intent-selfheal', orgId: 'org-1', taskId: null, requestingFlowRunId: null },
      'intent_failed',
    );
  });

  // ----------------------------------------------------------------------
  // Important 2 (guard clause): only a call that MATCHED an approved plan
  // step may stop the plan. A tier-3 call that deviated from the plan
  // (never matched — `matchedPlanStepIndex` stays null) must leave a live
  // plan alone, even though it fails for the exact same underlying reason
  // (denial) as a matched step would. Deleting the
  // `matchedPlanStepIndex !== null &&` half of the guard clause makes every
  // tier-3 exit abort ANY active plan, including this one — this test is
  // what catches that regression (a prior review found removing the guard
  // clause was invisible without it).
  // ----------------------------------------------------------------------

  it('does NOT abort the plan when the tier-3 call deviated from the plan (never matched a step)', async () => {
    vi.mocked(checkGuardrails).mockReturnValue({
      allowed: true,
      tier: 3,
      requiresApproval: true,
      description: 'Execute command',
    } as any);
    mockInsertReturning({ id: 'exec-task3-deviate' });
    mockCreateActionIntent.mockResolvedValue(
      makeIntentSnapshot({ id: 'intent-task3-deviate', approvalRequestIds: ['appr-task3-deviate'] }),
    );
    mockWaitForIntentDecision.mockResolvedValue('rejected');
    const session = makeActiveSession({
      approvalMode: 'action_plan',
      activePlanId: 'plan-1',
      // Plan step 0 is take_screenshot — execute_command was never part of
      // this plan, so matchPlanStep returns matches:false and
      // matchedPlanStepIndex stays null.
      approvedPlanSteps: new Map([[0, { toolName: 'take_screenshot', input: { deviceId: 'd-1' } }]]),
    });

    const res = await createSessionPreToolUse(session)('execute_command', { command: 'whoami' });

    expect(res).toEqual({ allowed: false, error: 'Tool execution was rejected, cancelled, or expired' });
    // The still-live plan (for its own, unrelated step) must be untouched.
    expect(session.activePlanId).toBe('plan-1');
    expect(session.approvedPlanSteps.size).toBe(1);
  });

  // ----------------------------------------------------------------------
  // Important 1: the timeout message must state "the plan has been stopped"
  // ONLY when a plan actually stopped — not unconditionally. `check.error`
  // is serialized straight into the tool result the model reads
  // (aiAgentSdkTools.ts:321-327), so a false claim here misleads the model,
  // not just an operator.
  // ----------------------------------------------------------------------

  it('states both facts in the timeout message when the plan actually aborts', async () => {
    vi.mocked(checkGuardrails).mockReturnValue({
      allowed: true,
      tier: 3,
      requiresApproval: true,
      description: 'Execute command',
    } as any);
    mockInsertReturning({ id: 'exec-task3-timeout-msg' });
    mockCreateActionIntent.mockResolvedValue(
      makeIntentSnapshot({ id: 'intent-task3-timeout-msg', approvalRequestIds: ['appr-task3-timeout-msg'] }),
    );
    mockWaitForIntentDecision.mockResolvedValue('pending_approval');
    const session = makeActiveSession({
      approvalMode: 'action_plan',
      activePlanId: 'plan-1',
      approvedPlanSteps: new Map([[0, { toolName: 'execute_command', input: { command: 'whoami' } }]]),
    });

    const res = await createSessionPreToolUse(session)('execute_command', { command: 'whoami' });

    expect(res).toEqual({
      allowed: false,
      error: 'Approval still pending; this action will complete once approved. The plan has been stopped.',
    });
    expect(session.activePlanId).toBeNull();
  });

  it('does NOT claim the plan stopped when a deviating tier-3 call times out and the plan is still live', async () => {
    vi.mocked(checkGuardrails).mockReturnValue({
      allowed: true,
      tier: 3,
      requiresApproval: true,
      description: 'Execute command',
    } as any);
    mockInsertReturning({ id: 'exec-task3-deviate-timeout' });
    mockCreateActionIntent.mockResolvedValue(
      makeIntentSnapshot({ id: 'intent-task3-deviate-timeout', approvalRequestIds: ['appr-task3-deviate-timeout'] }),
    );
    mockWaitForIntentDecision.mockResolvedValue('pending_approval');
    const session = makeActiveSession({
      approvalMode: 'action_plan',
      activePlanId: 'plan-1',
      // execute_command was never part of the plan (step 0 is
      // take_screenshot) — a deviation, so matchedPlanStepIndex stays null
      // and this call must not abort, or claim to have aborted, the plan.
      approvedPlanSteps: new Map([[0, { toolName: 'take_screenshot', input: { deviceId: 'd-1' } }]]),
    });

    const res = await createSessionPreToolUse(session)('execute_command', { command: 'whoami' });

    expect(res).toEqual({
      allowed: false,
      error: 'Approval still pending; this action will complete once approved.',
    });
    expect(session.activePlanId).toBe('plan-1');
  });

  // ----------------------------------------------------------------------
  // "Also fold in" item: the tier-2 legacy per-step bridge's own
  // `!approved` exit (line ~978) now also routes through
  // failMatchedPlanStep. Not reachable with a non-null matchedPlanStepIndex
  // under the REAL static TOOL_TIERS map (both secret-bearing tools are
  // statically tier 3), but exercised here by mocking checkGuardrails to
  // report tier 2 for a secret-bearing tool — proving the wrap is correct
  // and safe rather than leaving it as an unverified, "should be a no-op"
  // claim resting on two other files' tier assignments never changing.
  // ----------------------------------------------------------------------

  it('aborts the plan when a tier-2 secret-bearing step is rejected via the legacy per-step bridge (defensive coverage)', async () => {
    vi.mocked(checkGuardrails).mockReturnValue({
      allowed: true,
      tier: 2,
      requiresApproval: true,
      description: 'Reset password',
    } as any);
    mockInsertReturning({ id: 'exec-task3-legacy-secret' });
    vi.mocked(waitForApproval).mockResolvedValue(false);
    const session = makeActiveSession({
      approvalMode: 'action_plan',
      activePlanId: 'plan-1',
      approvedPlanSteps: new Map([[0, { toolName: 'm365_reset_password', input: { userIdentifier: 'a@b.com' } }]]),
    });

    const res = await createSessionPreToolUse(session)('m365_reset_password', { userIdentifier: 'a@b.com' });

    expect(res).toEqual({ allowed: false, error: 'Tool execution was rejected or timed out' });
    // Legacy bridge, not the durable-intent flow.
    expect(mockCreateActionIntent).not.toHaveBeenCalled();
    expect(session.activePlanId).toBeNull();
    expect(session.approvedPlanSteps.size).toBe(0);
  });
});

// ============================================
// safeParseJson
// ============================================

describe('safeParseJson', () => {
  it('parses valid JSON objects', () => {
    expect(safeParseJson('{"key":"value"}')).toEqual({ key: 'value' });
  });

  it('wraps arrays in { value: ... }', () => {
    expect(safeParseJson('[1,2,3]')).toEqual({ value: [1, 2, 3] });
  });

  it('wraps primitives in { value: ... }', () => {
    expect(safeParseJson('42')).toEqual({ value: 42 });
    expect(safeParseJson('"hello"')).toEqual({ value: 'hello' });
    expect(safeParseJson('true')).toEqual({ value: true });
    expect(safeParseJson('null')).toEqual({ value: null });
  });

  it('returns { raw: ... } for invalid JSON', () => {
    expect(safeParseJson('not json')).toEqual({ raw: 'not json' });
  });
});

// #8600 — a device-group run_script refused at intent creation must tell the
// model WHY (too large, not found, empty, out of scope), not a generic
// failure: the messages are existence-neutral and say what to do instead.
describe('intentCreationRefusal — device-group run_script refusals', () => {
  const refusal = (code: string, message: string) => Object.assign(new Error(message), { code });

  it.each([
    'group_target_too_large',
    'group_target_not_found',
    'group_target_no_targets',
    'group_target_out_of_scope',
    'group_target_invalid',
  ])('passes the %s message through for run_script', (code) => {
    const message = `the reason for ${code}`;
    expect(intentCreationRefusal('run_script', { groupId: 'g' }, refusal(code, message))).toBe(`${code}: ${message}`);
  });

  it('a Fleet Design with no pin says what to check, without the resolver detail or whose design it might be', () => {
    const text = intentCreationRefusal('manage_fleet_designs', { action: 'apply' }, refusal('effect_digest_unresolvable', 'effect digest for manage_fleet_designs could not be resolved: target_absent'));
    expect(text).toContain('list_fleet_designs');
    expect(text).not.toContain('target_absent');
    expect(text).not.toContain('Failed to create approval record');
    expect(intentCreationRefusal('manage_ai_agent_schedules', {}, refusal('effect_digest_unresolvable', 'x'))).toBe('Failed to create approval record');
  });

  // #12956 W03a (review B-1): a Wisp promotion is requested only on the Impact
  // page; the person is told where, not that something failed.
  it('a Wisp promotion filed from chat says where it is requested', () => {
    const message = 'A Wisp promotion is requested by a person on the Breeze AI Impact page.';
    expect(intentCreationRefusal('manage_ai_agents', { lane: 'wisp' }, refusal('wisp_promotion_route_only', message)))
      .toBe(`wisp_promotion_route_only: ${message}`);
  });

  it('keeps the generic message for any other code or tool', () => {
    expect(intentCreationRefusal('run_script', {}, refusal('org_resolution_failed', 'x'))).toBe('Failed to create approval record');
    expect(intentCreationRefusal('execute_command', {}, refusal('group_target_too_large', 'x'))).toBe('Failed to create approval record');
  });
});

// #10411: a call the pre-tool hook refused left no ai_tool_executions row when
// the tool was Tier 2+ (postToolUse only UPDATEs an `executing` row there),
// so a reviewer counted 36 calls and 35 rows. Every refusal must leave
// exactly ONE row — status `rejected`, the refusal text in `error_message` —
// and the tool must not run.
describe('#10411: a pre-hook refusal leaves exactly one ledger row', () => {
  let insertedRows: Array<{ table: unknown; values: Record<string, unknown> }>;
  let updatedRows: Array<{ table: unknown; values: Record<string, unknown> }>;
  let ledgerInsertFails: boolean;

  beforeEach(async () => {
    vi.clearAllMocks();
    insertedRows = [];
    updatedRows = [];
    ledgerInsertFails = false;
    const schema = await import('../db/schema');
    vi.mocked(db.insert).mockImplementation(((table: unknown) => ({
      values: vi.fn(async (values: Record<string, unknown>) => {
        if (ledgerInsertFails && table === schema.aiToolExecutions) throw new Error('db down');
        insertedRows.push({ table, values });
      }),
    })) as any);
    vi.mocked(db.update).mockImplementation(((table: unknown) => ({
      set: vi.fn((values: Record<string, unknown>) => ({
        where: vi.fn(async () => { updatedRows.push({ table, values }); }),
      })),
    })) as any);
    vi.mocked(checkToolPermission).mockResolvedValue(null);
    vi.mocked(checkToolRateLimit).mockResolvedValue(null);
  });

  async function ledgerInserts() {
    const schema = await import('../db/schema');
    return insertedRows.filter((r) => r.table === schema.aiToolExecutions).map((r) => r.values);
  }
  async function ledgerUpdates() {
    const schema = await import('../db/schema');
    return updatedRows.filter((r) => r.table === schema.aiToolExecutions).map((r) => r.values);
  }

  it('a guardrail-blocked Tier 3 call writes one refused row with the reason, and its result echo writes nothing more', async () => {
    vi.mocked(checkGuardrails).mockReturnValue({
      allowed: false, tier: 3, requiresApproval: false, reason: 'Blocked: destructive command',
    } as any);
    const session = makeActiveSession();
    const input = { deviceId: 'device-1', commandType: 'shell', payload: { password: 'hunter2' } };

    const verdict = await createSessionPreToolUse(session)('execute_command', input, undefined, 'tu-1');
    expect(verdict).toEqual({ allowed: false, error: 'Blocked: destructive command' });

    const rows = await ledgerInserts();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      sessionId: 'session-1',
      toolName: 'execute_command',
      status: 'refused',
      errorMessage: 'Blocked: destructive command',
      durationMs: 0,
    });
    expect(rows[0]!.completedAt).toBeInstanceOf(Date);
    // Same redaction as every other ledger row's tool_input.
    expect(JSON.stringify(rows[0]!.toolInput)).not.toContain('hunter2');

    // The handler echoes the denial through postToolUse (aiAgentSdkTools'
    // preToolUseDenialResult). It must neither add a row nor touch one.
    await createSessionPostToolUse(session)(
      'execute_command', input, JSON.stringify({ error: 'Blocked: destructive command' }), true, 0, undefined, undefined, 'tu-1',
    );
    expect(await ledgerInserts()).toHaveLength(1);
    expect(await ledgerUpdates()).toHaveLength(0);
  });

  it('a Tier 1 call refused by the rate limit gets ONE refused row, not a second failed row from postToolUse', async () => {
    vi.mocked(checkGuardrails).mockReturnValue({ allowed: true, tier: 1, requiresApproval: false } as any);
    vi.mocked(checkToolRateLimit).mockResolvedValue('Rate limit exceeded for query_devices');
    const session = makeActiveSession();

    const verdict = await createSessionPreToolUse(session)('query_devices', {}, undefined, 'tu-2');
    expect(verdict).toEqual({ allowed: false, error: 'Rate limit exceeded for query_devices' });
    await createSessionPostToolUse(session)(
      'query_devices', {}, JSON.stringify({ error: 'Rate limit exceeded for query_devices' }), true, 0, undefined, undefined, 'tu-2',
    );

    const rows = await ledgerInserts();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'refused', errorMessage: 'Rate limit exceeded for query_devices' });
  });

  it('pairs a refusal with its echo by tool name and reason when the SDK sent no tool_use id', async () => {
    vi.mocked(checkGuardrails).mockReturnValue({ allowed: true, tier: 1, requiresApproval: false } as any);
    vi.mocked(checkToolRateLimit).mockResolvedValue('Rate limit exceeded');
    const session = makeActiveSession();

    await createSessionPreToolUse(session)('query_devices', {});
    await createSessionPostToolUse(session)('query_devices', {}, JSON.stringify({ error: 'Rate limit exceeded' }), true, 0);

    const rows = await ledgerInserts();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'refused' });
  });

  it('a refusal echo never swallows a same-name ALLOWED call\'s own row', async () => {
    vi.mocked(checkGuardrails).mockReturnValue({ allowed: true, tier: 1, requiresApproval: false } as any);
    vi.mocked(checkToolRateLimit).mockResolvedValueOnce('Rate limit exceeded');
    const session = makeActiveSession();
    const pre = createSessionPreToolUse(session);
    const post = createSessionPostToolUse(session);

    await pre('query_devices', {}, undefined, 'tu-refused');
    expect(await pre('query_devices', {}, undefined, 'tu-allowed')).toEqual({ allowed: true });
    // The allowed sibling finishes (with an error of its own) before the echo.
    await post('query_devices', {}, JSON.stringify({ error: 'Device offline' }), true, 9, undefined, undefined, 'tu-allowed');
    await post('query_devices', {}, JSON.stringify({ error: 'Rate limit exceeded' }), true, 0, undefined, undefined, 'tu-refused');

    const rows = await ledgerInserts();
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.status).sort()).toEqual(['failed', 'refused']);
  });

  it('a failed refusal-row write is logged and never changes the verdict', async () => {
    vi.mocked(checkGuardrails).mockReturnValue({
      allowed: false, tier: 3, requiresApproval: false, reason: 'Blocked: nope',
    } as any);
    ledgerInsertFails = true;
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const session = makeActiveSession();

    const verdict = await createSessionPreToolUse(session)('execute_command', { deviceId: 'device-1' }, undefined, 'tu-4');

    expect(verdict).toEqual({ allowed: false, error: 'Blocked: nope' });
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('refusal ledger row'), 'execute_command', expect.anything());
    errorSpy.mockRestore();
  });

  it('a Tier 3 call whose intent cannot be created closes its own pending row as refused — no second row', async () => {
    const schema = await import('../db/schema');
    vi.mocked(checkGuardrails).mockReturnValue({
      allowed: true, tier: 3, requiresApproval: true, description: 'Execute command',
    } as any);
    vi.mocked(db.insert).mockImplementation(((table: unknown) => ({
      values: vi.fn((values: Record<string, unknown>) => {
        insertedRows.push({ table, values });
        return { returning: vi.fn(async () => [{ id: 'exec-pending' }]) };
      }),
    })) as any);
    mockCreateActionIntent.mockRejectedValueOnce(new Error('connection reset'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const session = makeActiveSession();

    const verdict = await createSessionPreToolUse(session)('execute_command', { deviceId: 'device-1' }, undefined, 'tu-6');

    expect(verdict).toEqual({ allowed: false, error: 'Failed to create approval record' });
    const rows = await ledgerInserts();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'pending' });
    expect(await ledgerUpdates()).toContainEqual(expect.objectContaining({
      status: 'refused', errorMessage: 'Failed to create approval record',
    }));
    expect(updatedRows.every((r) => r.table === schema.aiToolExecutions)).toBe(true);
  });

  // #11678 §1: a Tier 3 intent denied (or cancelled, or expired) while the
  // chat waits on it never runs, so postToolUse never closes its ledger row.
  // The gate closes it itself, or the row sits in `pending` forever.
  describe('#11678: a Tier 3 intent that ends undecided-or-denied closes its pending row', () => {
    beforeEach(() => {
      vi.mocked(checkGuardrails).mockReturnValue({
        allowed: true, tier: 3, requiresApproval: true, description: 'Execute command',
      } as any);
      vi.mocked(db.insert).mockImplementation(((table: unknown) => ({
        values: vi.fn((values: Record<string, unknown>) => {
          insertedRows.push({ table, values });
          return { returning: vi.fn(async () => [{ id: 'exec-denied' }]) };
        }),
      })) as any);
      mockCreateActionIntent.mockResolvedValue(makeIntentSnapshot({ id: 'intent-denied' }));
    });

    // Ignore the intent-id stamp written once the intent exists; only status writes matter here.
    async function statusUpdates() {
      return (await ledgerUpdates()).filter((u) => 'status' in u);
    }

    it.each([
      ['rejected', 'denied'],
      ['cancelled', 'cancelled'],
      ['expired', 'expired'],
    ] as const)('a %s intent closes the row as rejected, saying it was %s', async (status, word) => {
      mockWaitForIntentDecision.mockResolvedValueOnce(status);
      const session = makeActiveSession();

      const verdict = await createSessionPreToolUse(session)('execute_command', { deviceId: 'device-1' }, undefined, 'tu-d');

      expect(verdict).toEqual({ allowed: false, error: 'Tool execution was rejected, cancelled, or expired' });
      expect(await ledgerInserts()).toEqual([expect.objectContaining({ status: 'pending' })]);
      expect(await statusUpdates()).toEqual([expect.objectContaining({
        status: 'rejected', errorMessage: expect.stringContaining(word), completedAt: expect.any(Date),
      })]);
    });

    it('an intent the close-out expired at its deadline closes the row as rejected', async () => {
      mockWaitForIntentDecision.mockResolvedValueOnce('pending_approval');
      mockCloseOutUndecidedIntent.mockResolvedValueOnce({ kind: 'expired' });
      const session = makeActiveSession();

      await createSessionPreToolUse(session)('execute_command', { deviceId: 'device-1' }, undefined, 'tu-e');

      expect(await statusUpdates()).toEqual([expect.objectContaining({
        status: 'rejected', errorMessage: expect.stringContaining('expired'),
      })]);
    });

    it('an intent still pending before its deadline keeps its row pending (an approval may still run it)', async () => {
      mockWaitForIntentDecision.mockResolvedValueOnce('pending_approval');
      mockCloseOutUndecidedIntent.mockResolvedValueOnce({ kind: 'decided', status: 'pending_approval' });
      const session = makeActiveSession();

      const verdict = await createSessionPreToolUse(session)('execute_command', { deviceId: 'device-1' }, undefined, 'tu-p');

      expect(verdict).toMatchObject({ allowed: false, error: expect.stringContaining('Approval still pending') });
      expect(await statusUpdates()).toEqual([]);
    });
  });

  it('redacts secret-shaped text in the stored refusal reason', async () => {
    vi.mocked(checkGuardrails).mockReturnValue({ allowed: true, tier: 1, requiresApproval: false } as any);
    vi.mocked(checkToolRateLimit).mockResolvedValue('Refused: password=hunter2 is not allowed');
    const session = makeActiveSession();

    await createSessionPreToolUse(session)('query_devices', {}, undefined, 'tu-7');

    const rows = await ledgerInserts();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.errorMessage).not.toContain('hunter2');
  });

  it('a pre-hook that throws still leaves a refused row, and the throw propagates', async () => {
    vi.mocked(checkGuardrails).mockImplementation(() => { throw new Error('classifier exploded'); });
    const session = makeActiveSession();

    await expect(createSessionPreToolUse(session)('execute_command', { deviceId: 'device-1' }, undefined, 'tu-5'))
      .rejects.toThrow('classifier exploded');

    const rows = await ledgerInserts();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'refused', errorMessage: 'Guardrails check failed' });
  });
});

// #11994: the SDK runs sibling tool calls concurrently, so two calls in one
// session can both pass the gate before either one's postToolUse runs. Each
// call must complete its OWN action intent and its OWN ai_tool_executions row
// with its own output, never a sibling's.
describe('#11994: overlapping calls complete their own intent and ledger row', () => {
  let ledgerUpdates: Array<{ values: Record<string, unknown>; where: unknown }>;
  let ledgerIds: string[];
  let sessionFlags: Array<Record<string, unknown>>;

  const tier3Check = { allowed: true, tier: 3, requiresApproval: true, description: 'Execute command' };
  const cardCheck = { allowed: true, tier: 2, requiresApproval: false, description: 'Take screenshot' };
  const readOnlyAutoCheck = { allowed: true, tier: 2, requiresApproval: false, readOnly: true, description: 'List processes' };

  beforeEach(async () => {
    vi.clearAllMocks();
    mockCreateActionIntent.mockReset();
    mockWaitForIntentDecision.mockReset();
    mockWaitForIntentDecision.mockResolvedValue('approved');
    mockTransitionIntent.mockReset();
    mockTransitionIntent.mockResolvedValue(true);
    mockRevalidateApprovedIntentForRelease.mockReset();
    mockRevalidateApprovedIntentForRelease.mockResolvedValue({ ok: true, auth: {} } as IntentReleaseRevalidation);
    vi.mocked(checkToolPermission).mockResolvedValue(null);
    vi.mocked(checkToolRateLimit).mockResolvedValue(null);
    mockGetUserPushTokens.mockResolvedValue([]);
    mockDispatchApprovalPushToTokens.mockResolvedValue({ tokensFound: 0, dispatched: 0, errors: 0 });
    const selectChain: Record<string, unknown> = {
      from: vi.fn(() => selectChain),
      where: vi.fn(() => selectChain),
      limit: vi.fn(async () => [{ id: 'intent', boundArgumentDigest: 'digest', ...RELEASED_INTENT_DECISION }]),
    };
    vi.mocked(db.select).mockReturnValue(selectChain as any);

    const schema = await import('../db/schema');
    ledgerUpdates = [];
    ledgerIds = [];
    sessionFlags = [];
    let next = 0;
    // An insert that can be awaited at `.values()` or chained to
    // `.returning()`. A ledger row keeps the id the caller supplied, or gets
    // the next `exec-N` (what the column's defaultRandom would hand back).
    vi.mocked(db.insert).mockImplementation(((table: unknown) => ({
      values: vi.fn((values: Record<string, unknown>) => {
        const isLedger = table === schema.aiToolExecutions;
        const id = isLedger && typeof values?.id === 'string' ? values.id : `${isLedger ? 'exec' : 'row'}-${++next}`;
        if (isLedger) ledgerIds.push(id);
        return Object.assign(Promise.resolve(undefined), { returning: vi.fn().mockResolvedValue([{ id }]) });
      }),
    })) as any);
    vi.mocked(db.update).mockImplementation(((table: unknown) => ({
      set: vi.fn((values: Record<string, unknown>) => ({
        where: vi.fn(async (where: unknown) => {
          if (table === schema.aiToolExecutions) ledgerUpdates.push({ values, where });
          if (table === schema.aiSessions && 'flagReason' in values) sessionFlags.push(values);
        }),
      })),
    })) as any);
  });

  /** The post hook's terminal ledger writes (status completed|failed, with an output). */
  function terminalLedgerUpdates() {
    return ledgerUpdates.filter((u) => u.values.completedAt instanceof Date && 'toolOutput' in u.values);
  }
  function intentCompletions() {
    return mockTransitionIntent.mock.calls
      .filter((c) => c[1] === 'executing' && (c[2] === 'completed' || c[2] === 'failed'))
      .map((c) => ({ intentId: c[0], to: c[2], result: (c[3] as { result?: unknown } | undefined)?.result }));
  }

  it('two inline Tier-3 releases: each intent and each ledger row gets its own call\'s output', async () => {
    vi.mocked(checkGuardrails).mockReturnValue(tier3Check as any);
    mockCreateActionIntent
      .mockResolvedValueOnce(makeIntentSnapshot({ id: 'intent-a', approvalRequestIds: ['appr-a'] }))
      .mockResolvedValueOnce(makeIntentSnapshot({ id: 'intent-b', approvalRequestIds: ['appr-b'] }));
    const session = makeActiveSession({ approvalMode: 'per_step' });
    const pre = createSessionPreToolUse(session);
    const post = createSessionPostToolUse(session);
    const inputA = { deviceId: 'd-a' };
    const inputB = { deviceId: 'd-b' };

    expect(await pre('execute_command', inputA, undefined, 'toolu_a')).toEqual({ allowed: true, intentId: 'intent-a', context: RELEASED_CONTEXT });
    expect(await pre('execute_command', inputB, undefined, 'toolu_b')).toEqual({ allowed: true, intentId: 'intent-b', context: RELEASED_CONTEXT });
    const [execA, execB] = ledgerIds;
    mockTransitionIntent.mockClear();

    // The FIRST release finishes first: the call whose entry the second
    // release used to overwrite.
    await post('execute_command', inputA, JSON.stringify({ who: 'a' }), false, 5, undefined, undefined, 'toolu_a');
    await post('execute_command', inputB, JSON.stringify({ who: 'b' }), false, 5, undefined, undefined, 'toolu_b');

    expect(intentCompletions()).toEqual([
      { intentId: 'intent-a', to: 'completed', result: { who: 'a' } },
      { intentId: 'intent-b', to: 'completed', result: { who: 'b' } },
    ]);
    const terminal = terminalLedgerUpdates();
    expect(terminal).toHaveLength(2);
    expect(terminal[0]!.values.toolOutput).toEqual({ who: 'a' });
    expect(JSON.stringify(terminal[0]!.where)).toContain(execA!);
    expect(JSON.stringify(terminal[0]!.where)).not.toContain(execB!);
    expect(terminal[1]!.values.toolOutput).toEqual({ who: 'b' });
    expect(JSON.stringify(terminal[1]!.where)).toContain(execB!);
  });

  it('without SDK tool_use ids, each Tier-3 call is matched by its own input object', async () => {
    vi.mocked(checkGuardrails).mockReturnValue(tier3Check as any);
    mockCreateActionIntent
      .mockResolvedValueOnce(makeIntentSnapshot({ id: 'intent-a', approvalRequestIds: ['appr-a'] }))
      .mockResolvedValueOnce(makeIntentSnapshot({ id: 'intent-b', approvalRequestIds: ['appr-b'] }));
    const session = makeActiveSession({ approvalMode: 'per_step' });
    const pre = createSessionPreToolUse(session);
    const post = createSessionPostToolUse(session);
    const inputA = { deviceId: 'd-a' };
    const inputB = { deviceId: 'd-b' };

    await pre('execute_command', inputA);
    await pre('execute_command', inputB);
    mockTransitionIntent.mockClear();
    await post('execute_command', inputA, JSON.stringify({ who: 'a' }), false, 5);
    await post('execute_command', inputB, JSON.stringify({ who: 'b' }), true, 5);

    expect(intentCompletions()).toEqual([
      { intentId: 'intent-a', to: 'completed', result: { who: 'a' } },
      { intentId: 'intent-b', to: 'failed', result: { who: 'b' } },
    ]);
  });

  it('a Tier-2 call finishing during a Tier-3 execution leaves the Tier-3 intent to its own call', async () => {
    vi.mocked(checkGuardrails).mockImplementation(((toolName: string) =>
      toolName === 'execute_command' ? tier3Check : cardCheck) as any);
    vi.mocked(waitForApproval).mockResolvedValue(true);
    mockCreateActionIntent.mockResolvedValueOnce(makeIntentSnapshot({ id: 'intent-t3', approvalRequestIds: ['appr-t3'] }));
    const session = makeActiveSession({ approvalMode: 'per_step' });
    const pre = createSessionPreToolUse(session);
    const post = createSessionPostToolUse(session);
    const t3Input = { deviceId: 'd-1' };
    const t2Input = { deviceId: 'd-2' };

    expect(await pre('execute_command', t3Input, undefined, 'toolu_t3')).toEqual({ allowed: true, intentId: 'intent-t3', context: RELEASED_CONTEXT });
    expect(await pre('take_screenshot', t2Input, undefined, 'toolu_t2')).toEqual({ allowed: true });
    mockTransitionIntent.mockClear();

    await post('take_screenshot', t2Input, JSON.stringify({ image: 't2' }), false, 5, undefined, undefined, 'toolu_t2');
    expect(intentCompletions()).toEqual([]);

    await post('execute_command', t3Input, JSON.stringify({ who: 't3' }), false, 5, undefined, undefined, 'toolu_t3');
    expect(intentCompletions()).toEqual([
      { intentId: 'intent-t3', to: 'completed', result: { who: 't3' } },
    ]);
  });

  it('a refused same-name sibling never closes another call\'s executing ledger row', async () => {
    // A auto-executes (read-only Tier 2) and is still running; B, the same
    // tool, gets a card that is rejected. B's refusal echo must not land on
    // A's `executing` row, and A must still close its own row afterwards.
    vi.mocked(checkGuardrails).mockImplementation(((_toolName: string, input: Record<string, unknown>) =>
      input.commandType === 'list_processes' ? readOnlyAutoCheck : cardCheck) as any);
    vi.mocked(waitForApproval).mockResolvedValue(false);
    const session = makeActiveSession({ approvalMode: 'per_step' });
    const pre = createSessionPreToolUse(session);
    const post = createSessionPostToolUse(session);
    const inputA = { commandType: 'list_processes' };
    const inputB = { commandType: 'kill_process', pid: 42 };

    expect(await pre('execute_command', inputA, undefined, 'toolu_a')).toEqual({ allowed: true });
    const execA = ledgerIds[0]!;
    const refused = await pre('execute_command', inputB, undefined, 'toolu_b');
    expect(refused.allowed).toBe(false);

    await post('execute_command', inputB, JSON.stringify({ error: 'rejected' }), true, 0, undefined, undefined, 'toolu_b');
    await post('execute_command', inputA, JSON.stringify({ processes: [] }), false, 5, undefined, undefined, 'toolu_a');

    const terminal = terminalLedgerUpdates();
    expect(terminal).toHaveLength(1);
    expect(terminal[0]!.values).toMatchObject({ status: 'completed', toolOutput: { processes: [] } });
    expect(JSON.stringify(terminal[0]!.where)).toContain(execA);
  });

  it('two overlapping helper (PAM) calls of one tool each close their own row, finishing in reverse order', async () => {
    vi.mocked(checkGuardrails).mockReturnValue(cardCheck as any);
    mockDecideHelperToolAction.mockResolvedValue('pending');
    vi.mocked(waitForApproval).mockResolvedValue(true);
    const session = makeActiveSession({
      auth: makeAuth({
        scope: 'organization',
        helperDeviceId: 'device-7',
        user: { id: 'device-7', email: 'helper@host-01', name: 'HOST-01' },
      } as any),
      approvalMode: 'per_step',
    });
    const pre = createSessionPreToolUse(session);
    const post = createSessionPostToolUse(session);
    const inputA = { deviceId: 'd-a' };
    const inputB = { deviceId: 'd-b' };

    expect(await pre('take_screenshot', inputA, undefined, 'toolu_a')).toEqual({ allowed: true });
    expect(await pre('take_screenshot', inputB, undefined, 'toolu_b')).toEqual({ allowed: true });
    const [execA, execB] = ledgerIds;
    await post('take_screenshot', inputB, JSON.stringify({ who: 'b' }), false, 5, undefined, undefined, 'toolu_b');
    await post('take_screenshot', inputA, JSON.stringify({ who: 'a' }), false, 5, undefined, undefined, 'toolu_a');

    const terminal = terminalLedgerUpdates();
    expect(terminal).toHaveLength(2);
    expect(terminal[0]!.values.toolOutput).toEqual({ who: 'b' });
    expect(JSON.stringify(terminal[0]!.where)).toContain(execB!);
    expect(terminal[1]!.values.toolOutput).toEqual({ who: 'a' });
    expect(JSON.stringify(terminal[1]!.where)).toContain(execA!);
  });

  it('a plan step and an off-plan card-approved call of one tool each close their own row', async () => {
    vi.mocked(checkGuardrails).mockReturnValue(cardCheck as any);
    vi.mocked(waitForApproval).mockResolvedValue(true);
    const session = makeActiveSession({
      approvalMode: 'action_plan',
      activePlanId: 'plan-1',
      approvedPlanSteps: new Map([[0, { toolName: 'execute_command', input: { command: 'whoami' } }]]),
    });
    const pre = createSessionPreToolUse(session);
    const post = createSessionPostToolUse(session);
    const planInput = { command: 'whoami' };
    const autoInput = { command: 'hostname' }; // off-plan: an approval card under action_plan

    expect(await pre('execute_command', planInput, undefined, 'toolu_plan')).toEqual({ allowed: true });
    expect(await pre('execute_command', autoInput, undefined, 'toolu_auto')).toEqual({ allowed: true });
    const [planExec, autoExec] = ledgerIds;
    // The plan-step row was inserted with an id the gate chose (what postToolUse closes).
    expect(planExec).toMatch(/^[0-9a-f-]{36}$/);
    expect(autoExec).toBeDefined();
    await post('execute_command', autoInput, JSON.stringify({ who: 'auto' }), false, 5, undefined, undefined, 'toolu_auto');
    await post('execute_command', planInput, JSON.stringify({ who: 'plan' }), false, 5, undefined, undefined, 'toolu_plan');

    const terminal = terminalLedgerUpdates();
    expect(terminal).toHaveLength(2);
    expect(terminal[0]!.values.toolOutput).toEqual({ who: 'auto' });
    expect(JSON.stringify(terminal[0]!.where)).toContain(autoExec!);
    expect(terminal[1]!.values.toolOutput).toEqual({ who: 'plan' });
    expect(JSON.stringify(terminal[1]!.where)).toContain(planExec!);
  });

  // #11994 x #11968: a Tier-3 call whose input the tool refuses, corrected on
  // the model's retry, beside a same-name sibling Tier-3 call in the same turn.
  // The refusal, the sibling and the retry each pass the gate under their own
  // tool_use id, so each closes exactly its own intent and its own ledger row,
  // once, with its own outcome — and the corrected refusal does not flag the
  // session.
  it('a refusal corrected on retry beside a Tier-3 sibling: each intent and ledger row closes once with its own outcome', async () => {
    vi.mocked(checkGuardrails).mockReturnValue(tier3Check as any);
    mockCreateActionIntent
      .mockResolvedValueOnce(makeIntentSnapshot({ id: 'intent-first', approvalRequestIds: ['appr-first'] }))
      .mockResolvedValueOnce(makeIntentSnapshot({ id: 'intent-sibling', approvalRequestIds: ['appr-sibling'] }))
      .mockResolvedValueOnce(makeIntentSnapshot({ id: 'intent-retry', approvalRequestIds: ['appr-retry'] }));
    const session = makeActiveSession({ approvalMode: 'per_step' });
    const pre = createSessionPreToolUse(session);
    const post = createSessionPostToolUse(session);
    const firstInput = { deviceId: 'd-a', command: '' };
    const siblingInput = { deviceId: 'd-b', command: 'hostname' };
    const retryInput = { deviceId: 'd-a', command: 'whoami' };
    const refusal = JSON.stringify({ error: 'Invalid input: command: Too small' });

    expect(await pre('execute_command', firstInput, undefined, 'toolu_first')).toMatchObject({ allowed: true, intentId: 'intent-first' });
    expect(await pre('execute_command', siblingInput, undefined, 'toolu_sibling')).toMatchObject({ allowed: true, intentId: 'intent-sibling' });
    // The refused call returns while the sibling is still running.
    await post('execute_command', firstInput, refusal, true, 2, undefined, undefined, 'toolu_first');
    // The model corrects its input and calls again; the sibling finishes
    // before the retry does.
    expect(await pre('execute_command', retryInput, undefined, 'toolu_retry')).toMatchObject({ allowed: true, intentId: 'intent-retry' });
    const [firstExec, siblingExec, retryExec] = ledgerIds;
    await post('execute_command', siblingInput, JSON.stringify({ who: 'sibling' }), false, 5, undefined, undefined, 'toolu_sibling');
    await post('execute_command', retryInput, JSON.stringify({ who: 'retry' }), false, 5, undefined, undefined, 'toolu_retry');

    expect(ledgerIds).toHaveLength(3);
    expect(intentCompletions()).toEqual([
      { intentId: 'intent-first', to: 'failed', result: { error: 'Invalid input: command: Too small' } },
      { intentId: 'intent-sibling', to: 'completed', result: { who: 'sibling' } },
      { intentId: 'intent-retry', to: 'completed', result: { who: 'retry' } },
    ]);
    const terminal = terminalLedgerUpdates();
    expect(terminal).toHaveLength(3);
    const closes = (exec: string) => terminal.filter((u) => JSON.stringify(u.where).includes(exec));
    expect(closes(firstExec!)).toHaveLength(1);
    expect(closes(firstExec!)[0]!.values).toMatchObject({ status: 'failed', toolOutput: { error: 'Invalid input: command: Too small' } });
    expect(closes(siblingExec!)).toHaveLength(1);
    expect(closes(siblingExec!)[0]!.values).toMatchObject({ status: 'completed', toolOutput: { who: 'sibling' } });
    expect(closes(retryExec!)).toHaveLength(1);
    expect(closes(retryExec!)[0]!.values).toMatchObject({ status: 'completed', toolOutput: { who: 'retry' } });

    // The refusal was corrected within the turn: no flag now or at turn end.
    expect(sessionFlags).toEqual([]);
    await flushDeferredToolFailureFlags(session);
    expect(sessionFlags).toEqual([]);
  });

  // #12131: the close binds the row to its session as well as its id and
  // `executing` status — the id comes from an in-memory store, so the filter
  // must not trust it alone.
  /** The values each `eq(column, value)` term of a `where(and(...))` compares against. */
  function whereValues(where: unknown): unknown[] {
    return ((where as { _and?: Array<{ _eq?: unknown[] }> })._and ?? []).map((term) => term._eq?.[1]);
  }

  it('closes the call\'s executing row by id, status AND session (#12131)', async () => {
    vi.mocked(checkGuardrails).mockReturnValue(tier3Check as any);
    mockCreateActionIntent.mockResolvedValueOnce(makeIntentSnapshot({ id: 'intent-a', approvalRequestIds: ['appr-a'] }));
    const session = makeActiveSession({ approvalMode: 'per_step', breezeSessionId: 'session-12131' });
    const input = { deviceId: 'd-a' };

    expect(await createSessionPreToolUse(session)('execute_command', input, undefined, 'toolu_a')).toMatchObject({ allowed: true });
    const [execA] = ledgerIds;
    await createSessionPostToolUse(session)('execute_command', input, JSON.stringify({ who: 'a' }), false, 5, undefined, undefined, 'toolu_a');

    const terminal = terminalLedgerUpdates();
    expect(terminal).toHaveLength(1);
    expect(whereValues(terminal[0]!.where)).toEqual(expect.arrayContaining([execA, 'executing', 'session-12131']));
  });

  // #12131: a call whose row the gate left `executing` must not keep it
  // `executing` (until the stale-execution reaper) when its post hook takes a
  // topology early return. The topology paths withhold raw tool output, so the
  // row closes with the same withheld marker the topology ledger row carries.
  const WITHHELD = { topologyInvestigation: true, outputWithheld: true };

  it('a sealed (timed-out) topology turn closes the call\'s executing row without its raw output (#12131)', async () => {
    vi.mocked(checkGuardrails).mockReturnValue(tier3Check as any);
    mockCreateActionIntent.mockResolvedValueOnce(makeIntentSnapshot({ id: 'intent-a', approvalRequestIds: ['appr-a'] }));
    const session = makeActiveSession({ approvalMode: 'per_step', pendingTurnToolExecutionCount: 0, toolUseNames: new Map() });
    const input = { deviceId: 'd-a' };

    expect(await createSessionPreToolUse(session)('execute_command', input, undefined, 'toolu_a')).toMatchObject({ allowed: true });
    const [execA] = ledgerIds;
    // The turn times out while the call is still running (streamingSessionManager C1).
    session.topologyTurnSealed = true;
    await createSessionPostToolUse(session)('execute_command', input, JSON.stringify({ secret: 'LATE-RAW-OUTPUT' }), false, 5, undefined, undefined, 'toolu_a');

    const terminal = terminalLedgerUpdates();
    expect(terminal).toHaveLength(1);
    expect(terminal[0]!.values).toMatchObject({ status: 'completed', toolOutput: WITHHELD });
    expect(whereValues(terminal[0]!.where)).toEqual(expect.arrayContaining([execA, 'executing', 'session-1']));
    expect(JSON.stringify(ledgerUpdates)).not.toContain('LATE-RAW-OUTPUT');
    // No second ledger row for the call.
    expect(ledgerIds).toEqual([execA]);
  });

  it('a topology investigation closes the call\'s executing row instead of writing a second one (#12131)', async () => {
    vi.mocked(checkGuardrails).mockReturnValue(tier3Check as any);
    mockCreateActionIntent.mockResolvedValueOnce(makeIntentSnapshot({ id: 'intent-a', approvalRequestIds: ['appr-a'] }));
    const session = makeActiveSession({
      approvalMode: 'per_step',
      pendingTurnToolExecutionCount: 0,
      toolUseNames: new Map(),
      topologyInvestigation: {
        investigationId: 'session-1', allowedToolNames: new Set(['execute_command']), append: vi.fn(), startBlock: vi.fn(), noteUsage: vi.fn(() => true),
        beforeToolCall: vi.fn(async () => ({ allowed: true as const })), complete: vi.fn(), abort: vi.fn(),
      },
    });
    const input = { deviceId: 'd-a' };

    expect(await createSessionPreToolUse(session)('execute_command', input, undefined, 'toolu_a')).toMatchObject({ allowed: true });
    const [execA] = ledgerIds;
    await createSessionPostToolUse(session)('execute_command', input, JSON.stringify({ secret: 'RAW-OUTPUT' }), true, 5, undefined, undefined, 'toolu_a');

    const terminal = terminalLedgerUpdates();
    expect(terminal).toHaveLength(1);
    expect(terminal[0]!.values).toMatchObject({ status: 'failed', toolOutput: WITHHELD, durationMs: 5 });
    expect(whereValues(terminal[0]!.where)).toEqual(expect.arrayContaining([execA, 'executing', 'session-1']));
    expect(JSON.stringify(ledgerUpdates)).not.toContain('RAW-OUTPUT');
    expect(ledgerIds).toEqual([execA]);
  });

  // #12149: the intent the call's release CASed to `executing` must reach its
  // terminal status on the topology early returns too — not sit `executing`
  // until the stale-execution reaper fails a run that succeeded as
  // `execution_lost`. Its result never carries the raw tool output.
  const TOPOLOGY_RUN = '90000000-0000-4000-8000-000000000001';
  function topologySession() {
    return makeActiveSession({
      approvalMode: 'per_step',
      pendingTurnToolExecutionCount: 0,
      toolUseNames: new Map(),
      topologyInvestigation: {
        investigationId: 'session-1', allowedToolNames: new Set(['diagnose_connectivity']), append: vi.fn(), startBlock: vi.fn(), noteUsage: vi.fn(() => true),
        beforeToolCall: vi.fn(async () => ({ allowed: true as const })), complete: vi.fn(), abort: vi.fn(),
      },
    });
  }
  function intentTerminalPatch(intentId: string) {
    return mockTransitionIntent.mock.calls.find((c) => c[0] === intentId && c[1] === 'executing')?.[3] as Record<string, unknown> | undefined;
  }

  it('a sealed (timed-out) topology turn completes the call\'s released intent, raw output withheld (#12149)', async () => {
    vi.mocked(checkGuardrails).mockReturnValue(tier3Check as any);
    mockCreateActionIntent.mockResolvedValueOnce(makeIntentSnapshot({ id: 'intent-a', approvalRequestIds: ['appr-a'] }));
    const session = topologySession();
    const input = { site_id: 's' };

    expect(await createSessionPreToolUse(session)('diagnose_connectivity', input, undefined, 'toolu_a')).toMatchObject({ allowed: true, intentId: 'intent-a' });
    session.topologyTurnSealed = true;
    await createSessionPostToolUse(session)('diagnose_connectivity', input,
      JSON.stringify({ runId: TOPOLOGY_RUN, state: 'queued', note: 'LATE-RAW-OUTPUT' }), false, 5, undefined, undefined, 'toolu_a');

    expect(intentCompletions()).toEqual([
      { intentId: 'intent-a', to: 'completed', result: { ...WITHHELD, runId: TOPOLOGY_RUN, state: 'queued' } },
    ]);
    expect(intentTerminalPatch('intent-a')).toMatchObject({ executedAt: expect.any(Date) });
    expect(JSON.stringify(mockTransitionIntent.mock.calls)).not.toContain('LATE-RAW-OUTPUT');
  });

  it('a topology investigation completes the released intent with the run id and state only (#12149)', async () => {
    vi.mocked(checkGuardrails).mockReturnValue(tier3Check as any);
    mockCreateActionIntent.mockResolvedValueOnce(makeIntentSnapshot({ id: 'intent-a', approvalRequestIds: ['appr-a'] }));
    const session = topologySession();
    const input = { site_id: 's' };

    expect(await createSessionPreToolUse(session)('diagnose_connectivity', input, undefined, 'toolu_a')).toMatchObject({ allowed: true, intentId: 'intent-a' });
    await createSessionPostToolUse(session)('diagnose_connectivity', input,
      JSON.stringify({ runId: TOPOLOGY_RUN, state: 'queued', siteId: 's', note: 'FOREIGN-SITE-SECRET' }), false, 5, undefined, undefined, 'toolu_a');

    expect(intentCompletions()).toEqual([
      { intentId: 'intent-a', to: 'completed', result: { ...WITHHELD, runId: TOPOLOGY_RUN, state: 'queued' } },
    ]);
    expect(intentTerminalPatch('intent-a')).toMatchObject({ executedAt: expect.any(Date) });
    expect(JSON.stringify(mockTransitionIntent.mock.calls)).not.toContain('FOREIGN-SITE-SECRET');
  });

  it('a failed topology call fails its released intent with the stable error code and the withheld marker (#12149)', async () => {
    vi.mocked(checkGuardrails).mockReturnValue(tier3Check as any);
    mockCreateActionIntent.mockResolvedValueOnce(makeIntentSnapshot({ id: 'intent-a', approvalRequestIds: ['appr-a'] }));
    const session = topologySession();
    const input = { site_id: 's' };

    expect(await createSessionPreToolUse(session)('diagnose_connectivity', input, undefined, 'toolu_a')).toMatchObject({ allowed: true, intentId: 'intent-a' });
    await createSessionPostToolUse(session)('diagnose_connectivity', input,
      JSON.stringify({ error: 'RAW-ERROR-TEXT' }), true, 5, undefined, undefined, 'toolu_a');

    expect(intentCompletions()).toEqual([{ intentId: 'intent-a', to: 'failed', result: WITHHELD }]);
    expect(intentTerminalPatch('intent-a')).toMatchObject({ executedAt: expect.any(Date), errorCode: 'tool_execution_failed' });
    expect(JSON.stringify(mockTransitionIntent.mock.calls)).not.toContain('RAW-ERROR-TEXT');
  });

  it('a successful topology call with a malformed result still completes its intent, marker only (#12149)', async () => {
    vi.mocked(checkGuardrails).mockReturnValue(tier3Check as any);
    mockCreateActionIntent.mockResolvedValueOnce(makeIntentSnapshot({ id: 'intent-a', approvalRequestIds: ['appr-a'] }));
    const session = topologySession();
    const input = { site_id: 's' };

    expect(await createSessionPreToolUse(session)('diagnose_connectivity', input, undefined, 'toolu_a')).toMatchObject({ allowed: true, intentId: 'intent-a' });
    await createSessionPostToolUse(session)('diagnose_connectivity', input,
      JSON.stringify({ runId: 'not-a-uuid', state: 'queued' }), false, 5, undefined, undefined, 'toolu_a');

    expect(intentCompletions()).toEqual([{ intentId: 'intent-a', to: 'completed', result: WITHHELD }]);
  });

  it('a topology call still finishes its intent when the investigation post hook throws (#12149)', async () => {
    vi.mocked(checkGuardrails).mockReturnValue(tier3Check as any);
    mockCreateActionIntent.mockResolvedValueOnce(makeIntentSnapshot({ id: 'intent-a', approvalRequestIds: ['appr-a'] }));
    const session = topologySession();
    const input = { site_id: 's' };

    expect(await createSessionPreToolUse(session)('diagnose_connectivity', input, undefined, 'toolu_a')).toMatchObject({ allowed: true, intentId: 'intent-a' });
    vi.mocked(session.eventBus.publish).mockImplementation(() => { throw new Error('bus down'); });
    await expect(createSessionPostToolUse(session)('diagnose_connectivity', input,
      JSON.stringify({ runId: TOPOLOGY_RUN, state: 'queued' }), false, 5, undefined, undefined, 'toolu_a')).rejects.toThrow('bus down');

    expect(intentCompletions()).toEqual([
      { intentId: 'intent-a', to: 'completed', result: { ...WITHHELD, runId: TOPOLOGY_RUN, state: 'queued' } },
    ]);
  });

  it('a lost topology completion CAS is reported, not retried (#12149)', async () => {
    vi.mocked(checkGuardrails).mockReturnValue(tier3Check as any);
    mockCreateActionIntent.mockResolvedValueOnce(makeIntentSnapshot({ id: 'intent-a', approvalRequestIds: ['appr-a'] }));
    const session = topologySession();
    const input = { site_id: 's' };

    expect(await createSessionPreToolUse(session)('diagnose_connectivity', input, undefined, 'toolu_a')).toMatchObject({ allowed: true, intentId: 'intent-a' });
    mockWriteAuditEvent.mockClear();
    mockTransitionIntent.mockResolvedValue(false);
    await createSessionPostToolUse(session)('diagnose_connectivity', input,
      JSON.stringify({ runId: TOPOLOGY_RUN, state: 'queued' }), false, 5, undefined, undefined, 'toolu_a');

    expect(intentCompletions()).toHaveLength(1);
    const marker = mockWriteAuditEvent.mock.calls.find((c) => (c[1] as any)?.action === 'action_intent.executed');
    expect(marker?.[1]).toMatchObject({
      resourceId: 'intent-a',
      result: 'failure',
      details: expect.objectContaining({ errorCode: 'execution_cas_lost', intendedStatus: 'completed' }),
    });
  });
});

// #11968: an input refusal the model corrects on its next call must not flag
// the whole session; one it never corrects within the turn still does.
describe('createSessionPostToolUse — auto-flag on a correctable input refusal (#11968)', () => {
  let flagSets: Array<Record<string, unknown>>;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(checkGuardrails).mockReturnValue({ allowed: true, tier: 1, requiresApproval: false } as any);
    mockInsertValues();
    flagSets = [];
    vi.mocked(db.update).mockReturnValue({
      set: vi.fn((payload: Record<string, unknown>) => {
        if ('flagReason' in payload) flagSets.push(payload);
        return { where: vi.fn().mockResolvedValue(undefined) };
      }),
    } as any);
  });

  const refusal = JSON.stringify({ error: 'invalid_params', detail: 'params.goal: Too big' });
  const success = JSON.stringify({ requestId: 'req-1', status: 'queued' });

  it('does not flag when the same tool succeeds after an invalid_params refusal in the same turn', async () => {
    const session = makeActiveSession({ toolUseIdQueue: ['tu-1', 'tu-2'] });
    const callback = createSessionPostToolUse(session);

    await callback('launch_specialist', { kind: 'x' }, refusal, true, 0);
    await callback('launch_specialist', { kind: 'x' }, success, false, 10);

    expect(flagSets).toEqual([]);
    await flushDeferredToolFailureFlags(session);
    expect(flagSets).toEqual([]);
  });

  it('does not flag when the same tool succeeds after a schema refusal (Invalid input: …)', async () => {
    const session = makeActiveSession({ toolUseIdQueue: ['tu-1', 'tu-2'] });
    const callback = createSessionPostToolUse(session);

    await callback('query_devices', {}, JSON.stringify({ error: 'Invalid input: limit: Too big' }), true, 0);
    await callback('query_devices', {}, JSON.stringify({ devices: [] }), false, 5);
    await flushDeferredToolFailureFlags(session);

    expect(flagSets).toEqual([]);
  });

  it('holds an uncorrected invalid_params refusal until the turn ends, then flags with the same reason', async () => {
    const session = makeActiveSession({ toolUseIdQueue: ['tu-1'] });
    const callback = createSessionPostToolUse(session);

    await callback('launch_specialist', { kind: 'x' }, refusal, true, 0);
    expect(flagSets).toEqual([]);

    await flushDeferredToolFailureFlags(session);
    expect(flagSets).toEqual([
      expect.objectContaining({ flagReason: 'Tool failed: launch_specialist — invalid_params', flaggedAt: expect.any(Date) }),
    ]);
  });

  it('a success of a DIFFERENT tool does not clear the held refusal', async () => {
    const session = makeActiveSession({ toolUseIdQueue: ['tu-1', 'tu-2'] });
    const callback = createSessionPostToolUse(session);

    await callback('launch_specialist', { kind: 'x' }, refusal, true, 0);
    await callback('query_devices', {}, JSON.stringify({ devices: [] }), false, 5);
    await flushDeferredToolFailureFlags(session);

    expect(flagSets).toHaveLength(1);
    expect(flagSets[0]!.flagReason).toBe('Tool failed: launch_specialist — invalid_params');
  });

  it('a refusal after the correcting success is held again and flagged if the turn ends on it', async () => {
    const session = makeActiveSession({ toolUseIdQueue: ['tu-1', 'tu-2', 'tu-3'] });
    const callback = createSessionPostToolUse(session);

    await callback('launch_specialist', { kind: 'x' }, refusal, true, 0);
    await callback('launch_specialist', { kind: 'x' }, success, false, 10);
    await callback('launch_specialist', { kind: 'y' }, refusal, true, 0);
    await flushDeferredToolFailureFlags(session);

    expect(flagSets).toHaveLength(1);
  });

  it('any other tool failure still flags the session at once', async () => {
    const session = makeActiveSession({ toolUseIdQueue: ['tu-1'] });
    const callback = createSessionPostToolUse(session);

    await callback('execute_command', { deviceId: 'd-1' }, JSON.stringify({ error: 'Device is offline' }), true, 3);

    expect(flagSets).toEqual([
      expect.objectContaining({ flagReason: 'Tool failed: execute_command — Device is offline' }),
    ]);
    // Nothing was held, so the turn end adds no second write.
    await flushDeferredToolFailureFlags(session);
    expect(flagSets).toHaveLength(1);
  });
});

describe('discovery + tool_use_id stamping, terminal-status counter (#12421 W01)', () => {
  let ledgerRows: Array<Record<string, unknown>>;
  let ledgerUpdateCalls: Array<Record<string, unknown>>;
  let ledgerInsertFails: boolean;
  let ledgerUpdateResult: unknown;

  const tier1 = { allowed: true, tier: 1, requiresApproval: false };
  const tier2Card = { allowed: true, tier: 2, requiresApproval: false, description: 'Take screenshot' };

  beforeEach(async () => {
    vi.clearAllMocks();
    metricsRegistry.resetMetrics();
    ledgerRows = [];
    ledgerUpdateCalls = [];
    ledgerInsertFails = false;
    ledgerUpdateResult = Object.assign([], { count: 1 });
    const schema = await import('../db/schema');
    vi.mocked(db.insert).mockImplementation(((table: unknown) => ({
      values: vi.fn((values: Record<string, unknown>) => {
        const isLedger = table === schema.aiToolExecutions;
        if (isLedger && ledgerInsertFails) return Promise.reject(new Error('db down'));
        if (isLedger) ledgerRows.push(values);
        return Object.assign(Promise.resolve(undefined), {
          returning: vi.fn().mockResolvedValue([{ id: typeof values?.id === 'string' ? values.id : 'exec-1' }]),
        });
      }),
    })) as any);
    vi.mocked(db.update).mockImplementation(((table: unknown) => ({
      set: vi.fn((values: Record<string, unknown>) => ({
        where: vi.fn(async () => {
          if (table !== schema.aiToolExecutions) return undefined;
          ledgerUpdateCalls.push(values);
          return ledgerUpdateResult;
        }),
      })),
    })) as any);
    vi.mocked(checkToolPermission).mockResolvedValue(null);
    vi.mocked(checkToolRateLimit).mockResolvedValue(null);
    vi.mocked(checkGuardrails).mockReturnValue(tier1 as any);
    mockGetUserPushTokens.mockResolvedValue([]);
    mockDispatchApprovalPushToTokens.mockResolvedValue({ tokensFound: 0, dispatched: 0, errors: 0 });
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.mocked(console.error).mockRestore?.();
  });

  async function toolCalls(): Promise<Array<{ labels: Record<string, unknown>; value: number }>> {
    const metric = metricsRegistry.getSingleMetric('breeze_ai_tool_call_total');
    if (!metric) return [];
    return (await metric.get()).values.map((v) => ({ labels: v.labels as Record<string, unknown>, value: v.value }));
  }
  async function countFor(status: string): Promise<number> {
    return (await toolCalls()).find((s) => s.labels.status === status)?.value ?? 0;
  }
  function helperSession(overrides: Record<string, unknown> = {}) {
    return makeActiveSession({
      auth: makeAuth({
        scope: 'organization',
        helperDeviceId: 'device-7',
        user: { id: 'device-7', email: 'helper@host-01', name: 'HOST-01' },
      } as any),
      ...overrides,
    });
  }
  function rowFor(status: string): Record<string, unknown> {
    const row = ledgerRows.find((r) => r.status === status);
    expect(row, `a ${status} ledger row was written`).toBeDefined();
    return row!;
  }

  // One entry per `insert(aiToolExecutions)` site. `run` drives the site with
  // the given session and SDK id; `status` selects the row the site wrote.
  const sites: Array<{
    name: string;
    status: string;
    tool: string;
    make: (overrides: Record<string, unknown>) => any;
    run: (session: any, toolUseId: string | undefined) => Promise<unknown>;
    skipNullId?: boolean;
    arrange?: () => void;
  }> = [
    {
      name: 'recordPreHookRefusal (refused)',
      status: 'refused',
      tool: 'take_screenshot',
      make: (o) => makeActiveSession(o),
      arrange: () => vi.mocked(checkGuardrails).mockReturnValue({ allowed: false, tier: 3, requiresApproval: false, reason: 'Blocked' } as any),
      run: (s, id) => createSessionPreToolUse(s)('take_screenshot', { deviceId: 'd-1' }, undefined, id),
    },
    {
      name: 'helper pending-approval insert',
      status: 'pending',
      tool: 'take_screenshot',
      make: (o) => helperSession({ approvalMode: 'per_step', ...o }),
      arrange: () => {
        vi.mocked(checkGuardrails).mockReturnValue(tier2Card as any);
        mockDecideHelperToolAction.mockResolvedValue('pending');
        vi.mocked(waitForApproval).mockResolvedValue(true);
      },
      run: (s, id) => createSessionPreToolUse(s)('take_screenshot', {}, undefined, id),
    },
    {
      name: 'auto-approve executing insert',
      status: 'executing',
      tool: 'take_screenshot',
      make: (o) => makeActiveSession({ approvalMode: 'auto_approve', ...o }),
      arrange: () => vi.mocked(checkGuardrails).mockReturnValue(tier2Card as any),
      run: (s, id) => createSessionPreToolUse(s)('take_screenshot', { deviceId: 'd-1' }, undefined, id),
    },
    {
      name: 'plan-step executing insert',
      status: 'executing',
      tool: 'take_screenshot',
      make: (o) => makeActiveSession({
        approvalMode: 'action_plan',
        activePlanId: 'plan-1',
        approvedPlanSteps: new Map([[0, { toolName: 'take_screenshot', input: { deviceId: 'd-1' } }]]),
        ...o,
      }),
      arrange: () => vi.mocked(checkGuardrails).mockReturnValue({ ...tier2Card, requiresApproval: true } as any),
      run: (s, id) => createSessionPreToolUse(s)('take_screenshot', { deviceId: 'd-1' }, undefined, id),
    },
    {
      name: 'approval pending insert',
      status: 'pending',
      tool: 'take_screenshot',
      make: (o) => makeActiveSession({ approvalMode: 'per_step', ...o }),
      arrange: () => {
        vi.mocked(checkGuardrails).mockReturnValue(tier2Card as any);
        vi.mocked(waitForApproval).mockResolvedValue(true);
      },
      run: (s, id) => createSessionPreToolUse(s)('take_screenshot', { deviceId: 'd-1' }, undefined, id),
    },
    {
      name: 'Tier-1 post insert',
      status: 'completed',
      tool: 'query_devices',
      make: (o) => makeActiveSession(o),
      run: (s, id) => createSessionPostToolUse(s)('query_devices', {}, JSON.stringify({ ok: true }), false, 5, undefined, undefined, id),
    },
    {
      name: 'topology post insert',
      skipNullId: true, // a topology post with no SDK id reaches claimToolUseId's captureMessage, which this file's sentry mock lacks
      status: 'completed',
      tool: 'get_topology',
      make: (o) => makeActiveSession({
        topologyInvestigation: {
          investigationId: 'session-1', allowedToolNames: new Set(['get_topology']),
          append: vi.fn(), startBlock: vi.fn(), noteUsage: vi.fn(() => true),
          beforeToolCall: vi.fn(async () => ({ allowed: true as const })),
        },
        pendingTurnToolExecutionCount: 0,
        toolUseNames: new Map(),
        ...o,
      }),
      run: (s, id) => createSessionPostToolUse(s)('get_topology', { site_id: 's' }, '{}', false, 5, undefined, undefined, id),
    },
  ];

  describe.each(sites)('$name', (site) => {
    it('stamps discovery from session.discovery.discoveryOf, called with the bare tool name', async () => {
      site.arrange?.();
      const discoveryOf = vi.fn(() => 'loaded_earlier');

      await site.run(site.make({ discovery: { discoveryOf } }), 'tu-disc');

      expect(rowFor(site.status)).toMatchObject({ discovery: 'loaded_earlier' });
      expect(discoveryOf).toHaveBeenCalledWith(site.tool);
    });

    it('stamps discovery "unknown" when the session has no observer', async () => {
      site.arrange?.();

      await site.run(site.make({ discovery: null }), 'tu-none');

      expect(rowFor(site.status)).toMatchObject({ discovery: 'unknown' });
    });

    it('stamps toolUseId from the hook id', async () => {
      site.arrange?.();

      await site.run(site.make({}), 'toolu_abc');

      expect(rowFor(site.status)).toMatchObject({ toolUseId: 'toolu_abc' });
    });

    it.skipIf(site.skipNullId === true)('stamps toolUseId null when the SDK sent none', async () => {
      site.arrange?.();

      await site.run(site.make({}), undefined);

      expect(rowFor(site.status)).toHaveProperty('toolUseId', null);
    });
  });

  describe('with a real observer', () => {
    const ALWAYS = new Set(['query_devices']);
    function observerSession() {
      const discovery = createToolDiscoveryObserver({ isAlwaysLoaded: (n) => ALWAYS.has(n) });
      return { discovery, session: makeActiveSession({ discovery }) };
    }
    async function stampedFor(session: any, tool: string, id: string): Promise<unknown> {
      ledgerRows.length = 0;
      await createSessionPostToolUse(session)(tool, {}, JSON.stringify({ ok: true }), false, 5, undefined, undefined, id);
      return ledgerRows[0]?.discovery;
    }

    it('stamps always_loaded, searched_this_turn and loaded_earlier', async () => {
      const { discovery, session } = observerSession();
      expect(await stampedFor(session, 'query_devices', 'tu-1')).toBe('always_loaded');

      discovery.onMessage(assistantToolSearch({ toolUseId: 'ts-1', query: 'services' }));
      discovery.onMessage(userToolSearchResult({ toolUseId: 'ts-1', toolNames: ['manage_services'] }));
      expect(await stampedFor(session, 'manage_services', 'tu-2')).toBe('searched_this_turn');

      discovery.endTurn({ aborted: false, tally: newRoundTripTally() });
      expect(await stampedFor(session, 'manage_services', 'tu-3')).toBe('loaded_earlier');
    });

    it('recordPreHookRefusal stamps the observer verdict too', async () => {
      const { session } = observerSession();
      vi.mocked(checkGuardrails).mockReturnValue({ allowed: false, tier: 3, requiresApproval: false, reason: 'Blocked' } as any);
      await createSessionPreToolUse(session)('query_devices', {}, undefined, 'tu-r');
      expect(rowFor('refused')).toMatchObject({ discovery: 'always_loaded', toolUseId: 'tu-r' });
    });
  });

  describe('breeze_ai_tool_call_total', () => {
    it('counts a refusal only after its row was written, with no label but status', async () => {
      vi.mocked(checkGuardrails).mockReturnValue({ allowed: false, tier: 3, requiresApproval: false, reason: 'Blocked' } as any);
      await createSessionPreToolUse(makeActiveSession())('execute_command', { deviceId: 'd-1' }, undefined, 'tu-1');

      expect(await countFor('refused')).toBe(1);
      expect((await toolCalls()).every((s) => Object.keys(s.labels).join() === 'status')).toBe(true);
    });

    it('counts nothing when the refusal row failed to write', async () => {
      vi.mocked(checkGuardrails).mockReturnValue({ allowed: false, tier: 3, requiresApproval: false, reason: 'Blocked' } as any);
      ledgerInsertFails = true;
      await createSessionPreToolUse(makeActiveSession())('execute_command', { deviceId: 'd-1' }, undefined, 'tu-2');

      expect(await countFor('refused')).toBe(0);
    });

    it.each([
      [false, 'completed'],
      [true, 'failed'],
    ] as const)('Tier-1 post insert (isError=%s) counts the status it wrote: %s', async (isError, status) => {
      await createSessionPostToolUse(makeActiveSession())('query_devices', {}, JSON.stringify(isError ? { error: 'x' } : { ok: true }), isError, 5, undefined, undefined, 'tu-t1');

      expect(ledgerRows[0]).toMatchObject({ status });
      expect(await countFor(status)).toBe(1);
    });

    it('Tier-1 post insert that rejects counts nothing', async () => {
      ledgerInsertFails = true;
      await createSessionPostToolUse(makeActiveSession())('query_devices', {}, JSON.stringify({ ok: true }), false, 5, undefined, undefined, 'tu-t1');

      expect(await countFor('completed')).toBe(0);
    });

    async function closeExecutingRow(isError: boolean) {
      vi.mocked(checkGuardrails).mockReturnValue(tier2Card as any);
      const session = makeActiveSession({ approvalMode: 'auto_approve' });
      await createSessionPreToolUse(session)('take_screenshot', { deviceId: 'd-1' }, undefined, 'tu-x');
      expect(rowFor('executing')).toBeDefined();
      await createSessionPostToolUse(session)(
        'take_screenshot', { deviceId: 'd-1' }, JSON.stringify(isError ? { error: 'boom' } : { ok: true }), isError, 5, undefined, undefined, 'tu-x',
      );
    }

    it.each([
      [false, 'completed'],
      [true, 'failed'],
    ] as const)('closing an executing row (isError=%s) counts %s when the update changed a row', async (isError, status) => {
      ledgerUpdateResult = Object.assign([], { count: 1 });
      await closeExecutingRow(isError);

      expect(ledgerUpdateCalls).toContainEqual(expect.objectContaining({ status }));
      expect(await countFor(status)).toBe(1);
    });

    it('closing an executing row counts nothing when the update matched zero rows', async () => {
      ledgerUpdateResult = Object.assign([], { count: 0 });
      await closeExecutingRow(false);

      expect(ledgerUpdateCalls).toContainEqual(expect.objectContaining({ status: 'completed' }));
      expect(await countFor('completed')).toBe(0);
    });

    async function liveAuthorityDenial() {
      vi.mocked(checkGuardrails).mockReturnValue({ ...tier2Card, requiresApproval: true } as any);
      vi.mocked(waitForApproval).mockResolvedValue(true);
      mockResolveLiveSessionToolAuthority.mockResolvedValueOnce({ ok: false, reason: 'Insufficient permissions' });
      const verdict = await createSessionPreToolUse(makeActiveSession({ approvalMode: 'per_step', auditSnapshot: {} }))(
        'take_screenshot', { deviceId: 'd-1' }, undefined, 'tu-live',
      );
      expect(verdict).toMatchObject({ allowed: false });
      expect(ledgerUpdateCalls).toContainEqual(expect.objectContaining({ status: 'rejected' }));
    }

    it('a rejected close-out (live authority lost after approval) counts rejected when a row changed', async () => {
      ledgerUpdateResult = Object.assign([], { count: 1 });
      await liveAuthorityDenial();
      expect(await countFor('rejected')).toBe(1);
    });

    it('a rejected close-out counts nothing when the update matched zero rows', async () => {
      ledgerUpdateResult = Object.assign([], { count: 0 });
      await liveAuthorityDenial();
      expect(await countFor('rejected')).toBe(0);
    });

    async function deniedTier3Intent() {
      vi.mocked(checkGuardrails).mockReturnValue({ allowed: true, tier: 3, requiresApproval: true, description: 'Execute command' } as any);
      mockCreateActionIntent.mockResolvedValue(makeIntentSnapshot({ id: 'intent-denied' }));
      mockWaitForIntentDecision.mockResolvedValueOnce('rejected');
      await createSessionPreToolUse(makeActiveSession())('execute_command', { deviceId: 'd-1' }, undefined, 'tu-i');
      expect(ledgerUpdateCalls).toContainEqual(expect.objectContaining({ status: 'rejected' }));
    }

    it('a denied Tier 3 intent counts rejected when its pending row was closed', async () => {
      ledgerUpdateResult = Object.assign([], { count: 1 });
      await deniedTier3Intent();
      expect(await countFor('rejected')).toBe(1);
    });

    it('a denied Tier 3 intent counts nothing when the close-out matched zero rows', async () => {
      ledgerUpdateResult = Object.assign([], { count: 0 });
      await deniedTier3Intent();
      expect(await countFor('rejected')).toBe(0);
    });
  });
});
