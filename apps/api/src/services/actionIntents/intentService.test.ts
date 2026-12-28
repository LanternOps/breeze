import { describe, it, expect, vi, beforeEach } from 'vitest';
import { canonicalizeArguments, computeArgumentDigest } from './canonicalize';
// Type-only (erased at runtime), so it is safe to reference inside vi.hoisted.
import type { EffectDigestOutcome } from './effectDigest';

// ---------------------------------------------------------------------------
// Hoisted shared mock state
// ---------------------------------------------------------------------------

const { schema, dbState, authMock, guardrailMock, aiToolsState, permState, pushState, notifyState, metricsMock, intentApproversState, effectDigestState, envMock, policyDecideMock } = vi.hoisted(() => {
  const col = (name: string) => ({ name });
  const actionIntentsTbl = {
    id: col('id'),
    orgId: col('org_id'),
    idempotencyKey: col('idempotency_key'),
    status: col('status'),
    expiresAt: col('expires_at'),
    releaseBy: col('release_by'),
    // Needed by transitionIntent's `requireNotExpired: 'approval'` branch —
    // without it the flattened SQL reads `COALESCE(undefined, expires_at)`
    // and the deadline-column assertions pass/fail on a phantom.
    approvalExpiresAt: col('approval_expires_at'),
  };
  // `userId` MUST be present here: createActionIntent projects
  // `approvalRequests.userId` on the idempotent-replay path and matches it
  // against the requester to derive `requesterApprovalRequestId`. Without the
  // column the projection key is `undefined` and every
  // requesterApprovalRequestId assertion below passes vacuously.
  const approvalRequestsTbl = { id: col('id'), intentId: col('intent_id'), userId: col('user_id') };
  const intentOutboxTbl = { id: col('id'), intentId: col('intent_id') };
  // Agent-branch (wave 3b) tables: loaded system-scoped inside
  // createActionIntent to verify the run and rebuild the guardrail policy.
  const aiAgentRunsTbl = {
    id: col('id'),
    agentId: col('agent_id'),
    orgId: col('org_id'),
    deviceId: col('device_id'),
    policySnapshot: col('policy_snapshot'),
  };
  const aiAgentsTbl = { id: col('id'), name: col('name') };
  const devicesTbl = { id: col('id'), siteId: col('site_id') };

  return {
    schema: { actionIntentsTbl, approvalRequestsTbl, intentOutboxTbl, aiAgentRunsTbl, aiAgentsTbl, devicesTbl },
    dbState: {
      // Most entries are a plain queued row array (existing convention). A
      // few new scope/deadline tests instead queue a FUNCTION that receives
      // the actual `.values(...)` the service passed to db.insert(...) — so
      // the "returned" row echoes back whatever computeExpiresAt /
      // approvalScope the service really computed, instead of a value the
      // test pre-baked independently of production logic.
      insertActionIntentsResults: [] as Array<unknown[] | ((values: Record<string, unknown>) => unknown[])>,
      insertApprovalRequestsResults: [] as unknown[][],
      selectActionIntentsResults: [] as unknown[][],
      selectApprovalRequestsResults: [] as unknown[][],
      updateActionIntentsResults: [] as unknown[][],
      insertedActionIntentValues: [] as Record<string, unknown>[],
      insertedApprovalRequestsValues: [] as unknown[],
      insertedOutboxValues: [] as Record<string, unknown>[],
      // Set to inject a failure on the NEXT intent_outbox insert only (auto
      // clears itself) — proves the transaction-catch path in
      // cancelActionIntent without giving every other outbox-writing test a
      // footgun to forget to reset.
      outboxInsertError: null as Error | null,
      updateActionIntentsSets: [] as Record<string, unknown>[],
      updateActionIntentsWheres: [] as unknown[],
      selectAgentRunsResults: [] as unknown[][],
      selectAgentsResults: [] as unknown[][],
      selectDevicesResults: [] as unknown[][],
    },
    authMock: { dbAccessContextFromAuth: vi.fn((auth: { scope: string; orgId: string | null; accessibleOrgIds: string[] | null; user: { id: string } }) => ({
      scope: auth.scope,
      orgId: auth.orgId,
      accessibleOrgIds: auth.accessibleOrgIds,
      userId: auth.user.id,
    })) },
    guardrailMock: { checkGuardrails: vi.fn(), checkAgentGuardrails: vi.fn() },
    aiToolsState: {
      tools: new Map<string, { definition: { description?: string } }>(),
      resolveWritableToolOrgId: vi.fn(),
    },
    permState: {
      getUserPermissions: vi.fn(),
      userCanDecideApprovals: vi.fn((perms: { canDecide?: boolean } | null) => !!perms?.canDecide),
    },
    pushState: {
      getUserPushTokens: vi.fn(async () => []),
      dispatchApprovalPushToTokens: vi.fn(async () => ({ tokensFound: 0, dispatched: 0, errors: 0 })),
    },
    notifyState: {
      createNotification: vi.fn(async () => 'notif-1'),
    },
    metricsMock: { recordActionIntentEvent: vi.fn() },
    // CRITICAL-2: approver resolution is now a single opaque resolver call
    // (org + partner axis) instead of an organization_users select + N
    // getUserPermissions round-trips, so it's mocked wholesale here rather
    // than reconstructed from db-table mocks.
    intentApproversState: {
      resolveIntentApprovers: vi.fn(async (_orgId?: string, _opts?: unknown) => [] as string[]),
      resolveAgentIntentApprovers: vi.fn(async () => [] as string[]),
      resolveIntentTargetScope: vi.fn(async () => ({ kind: 'indirect' }) as unknown),
    },
    // Task 7 (effect-digest pinning): effectDigest.ts has its own dedicated
    // unit suite (effectDigest.test.ts) covering the resolver map itself —
    // mocked wholesale here so this file stays a test of createActionIntent's
    // WIRING (calls it for EVERY tier-3 intent regardless of scope, persists a
    // digest only on `pinned`, audits the `unresolved` reasons) rather than
    // re-deriving script/quote/invoice/contract/org table mocks this suite has
    // no other reason to know about.
    effectDigestState: {
      computeEffectDigestOutcome: vi.fn(async () => ({ kind: 'not_applicable' }) as EffectDigestOutcome),
    },
    // Wave 5 Part B (#3827): defaults OFF, matching the real flag's default —
    // most of this suite must stay behaviorally identical whether or not
    // policyDecideEnabled is even imported, proving flag-off inertness.
    envMock: { policyDecideEnabled: vi.fn(() => false), sweepActEnabled: vi.fn(() => false) },
    // The dynamic import() inside triggerPolicyDecisionAttempt resolves
    // through this mock exactly like a static import would — vi.mock
    // intercepts both. A no-op async fn by default so a triggered attempt
    // never rejects unhandled in a test that doesn't care about it.
    policyDecideMock: { attemptPolicyDecision: vi.fn(async () => {}) },
  };
});

function resultBox(getResult: () => unknown) {
  return {
    then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(getResult()).then(res, rej),
    catch: (rej: (e: unknown) => unknown) => Promise.resolve(getResult()).catch(rej),
    limit: vi.fn(() => resultBox(getResult)),
  };
}

vi.mock('../../db', () => ({
  db: {
    insert: vi.fn((table: unknown) => ({
      values: vi.fn((values: unknown) => {
        if (table === schema.actionIntentsTbl) {
          const insertedValues = values as Record<string, unknown>;
          dbState.insertedActionIntentValues.push(insertedValues);
          return {
            onConflictDoNothing: vi.fn(() => ({
              returning: vi.fn(async () => {
                const queued = dbState.insertActionIntentsResults.shift();
                if (typeof queued === 'function') return queued(insertedValues);
                return queued ?? [];
              }),
            })),
          };
        }
        if (table === schema.approvalRequestsTbl) {
          dbState.insertedApprovalRequestsValues.push(values);
          return {
            returning: vi.fn(async () => dbState.insertApprovalRequestsResults.shift() ?? []),
          };
        }
        if (table === schema.intentOutboxTbl) {
          if (dbState.outboxInsertError) {
            const err = dbState.outboxInsertError;
            dbState.outboxInsertError = null;
            return Promise.reject(err);
          }
          dbState.insertedOutboxValues.push(values as Record<string, unknown>);
          return Promise.resolve(undefined);
        }
        throw new Error('unexpected insert table in mock');
      }),
    })),
    select: vi.fn(() => ({
      from: vi.fn((table: unknown) => ({
        where: vi.fn(() => {
          if (table === schema.actionIntentsTbl) {
            return resultBox(() => dbState.selectActionIntentsResults.shift() ?? []);
          }
          if (table === schema.approvalRequestsTbl) {
            return resultBox(() => dbState.selectApprovalRequestsResults.shift() ?? []);
          }
          if (table === schema.aiAgentRunsTbl) {
            return resultBox(() => dbState.selectAgentRunsResults.shift() ?? []);
          }
          if (table === schema.aiAgentsTbl) {
            return resultBox(() => dbState.selectAgentsResults.shift() ?? []);
          }
          if (table === schema.devicesTbl) {
            return resultBox(() => dbState.selectDevicesResults.shift() ?? []);
          }
          throw new Error('unexpected select table in mock');
        }),
      })),
    })),
    update: vi.fn((table: unknown) => ({
      set: vi.fn((setVals: Record<string, unknown>) => {
        if (table !== schema.actionIntentsTbl) throw new Error('unexpected update table in mock');
        dbState.updateActionIntentsSets.push(setVals);
        return {
          where: vi.fn((whereCond: unknown) => {
            dbState.updateActionIntentsWheres.push(whereCond);
            return {
              returning: vi.fn(async () => dbState.updateActionIntentsResults.shift() ?? []),
            };
          }),
        };
      }),
    })),
  },
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  runOutsideDbContext: vi.fn(<T,>(fn: () => T): T => fn()),
}));

vi.mock('../../db/schema/actionIntents', () => ({
  actionIntents: schema.actionIntentsTbl,
  intentOutbox: schema.intentOutboxTbl,
}));

// W04 (#5612): the script lane's evaluator is a sibling decision path this
// suite does not exercise; mocked wholesale so its transitive imports (agent
// policy resolver, maintenance gate) never reach the partial schema mocks here.
// W04 (#5612): the post-commit `ai.script.unattended_run` audit write. Mocked
// so auditService's whole-schema import never reaches the partial schema
// mocks in this file; the write itself is asserted in
// intentService.scriptReviewer.test.ts.
vi.mock('../auditService', () => ({ createAuditLogAsync: vi.fn(async () => {}) }));
vi.mock('./scriptReviewerAutonomy', () => ({
  evaluateScriptReviewerAutonomy: vi.fn(async () => ({ granted: false, reason: 'lane_disabled' })),
  revalidateScriptReviewerEvidence: vi.fn(async () => ({ ok: false, reason: 'lane_disabled' })),
}));
vi.mock('../../db/schema/approvals', () => ({
  approvalRequests: schema.approvalRequestsTbl,
}));

vi.mock('./intentApprovers', () => ({
  resolveIntentApprovers: intentApproversState.resolveIntentApprovers,
  resolveAgentIntentApprovers: intentApproversState.resolveAgentIntentApprovers,
  resolveIntentTargetScope: intentApproversState.resolveIntentTargetScope,
  // Org-wide governance classifier (audit §1.1) — REAL semantics, not a
  // constant, so the fan-out filter flag is driven by the same tool/action
  // shape production uses. Literals: vi.mock factories are hoisted.
  // The identity-tenant helpdesk tools are WHOLE-TOOL entries in the real map
  // (no `action` discriminator at all) — mirrored here, since the raise gate
  // below keys off this classifier. Real membership is pinned by
  // orgWideGovernanceCoverage.contract.test.ts.
  isOrgWideGovernanceIntent: (toolName: string, args: Record<string, unknown> | null | undefined) =>
    (toolName === 'manage_ai_agents' && args?.action === 'authorize_supervised_key')
    || ['m365_disable_user', 'm365_reset_password', 'google_suspend_user', 'google_reset_password']
      .includes(toolName),
}));

const partnerAxisState = vi.hoisted(() => ({ required: vi.fn(async (): Promise<'full_partner' | 'partner_staff' | null> => 'full_partner') }));
vi.mock('./partnerAxisApprover', () => ({
  resolveApproverAudience: partnerAxisState.required,
}));

vi.mock('../../middleware/auth', () => ({
  dbAccessContextFromAuth: authMock.dbAccessContextFromAuth,
}));

vi.mock('../aiTools', () => ({
  aiTools: aiToolsState.tools,
  resolveWritableToolOrgId: aiToolsState.resolveWritableToolOrgId,
}));

vi.mock('../aiGuardrails', () => ({
  checkGuardrails: guardrailMock.checkGuardrails,
  checkAgentGuardrails: guardrailMock.checkAgentGuardrails,
}));

vi.mock('../../db/schema/aiAgents', () => ({
  aiAgents: schema.aiAgentsTbl,
  aiAgentRuns: schema.aiAgentRunsTbl,
}));

vi.mock('../../db/schema/devices', () => ({
  devices: schema.devicesTbl,
}));

vi.mock('../permissions', () => ({
  getUserPermissions: permState.getUserPermissions,
  userCanDecideApprovals: permState.userCanDecideApprovals,
}));

vi.mock('../expoPush', () => ({
  getUserPushTokens: pushState.getUserPushTokens,
  dispatchApprovalPushToTokens: pushState.dispatchApprovalPushToTokens,
}));

vi.mock('../userNotifications', () => ({
  createNotification: notifyState.createNotification,
}));

vi.mock('./metrics', () => ({
  recordActionIntentEvent: metricsMock.recordActionIntentEvent,
}));

vi.mock('./effectDigest', () => ({
  computeEffectDigestOutcome: effectDigestState.computeEffectDigestOutcome,
  EffectDigestUnresolvableError: class EffectDigestUnresolvableError extends Error {},
}));

vi.mock('../../config/env', () => ({
  policyDecideEnabled: envMock.policyDecideEnabled,
  // #4442 W04 sub-flag, default OFF (dark-ship).
  sweepActEnabled: envMock.sweepActEnabled,
}));

vi.mock('./policyDecide', () => ({
  attemptPolicyDecision: policyDecideMock.attemptPolicyDecision,
}));

// #5106: real implementation wrapped in a spy so tests can assert what
// intentService.ts actually PASSES to buildActionLabel (deviceHostname in
// particular) without hand-duplicating actionLabel.ts's own substitution
// logic (already covered by actionLabel.test.ts).
vi.mock('./actionLabel', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./actionLabel')>();
  // Spread the real module: intentService also imports `hasDeviceIdStub`
  // (#5363), and a mock that returns only `buildActionLabel` would hand it
  // `undefined` at call time.
  return { ...actual, buildActionLabel: vi.fn(actual.buildActionLabel) };
});

// #11674: the ticket-number read has its own org-pin and projection suite
// (approvalTicketNumber.test.ts); here it is a spy, so these tests assert what
// createActionIntent asks for and what it stores. `argumentTicketId` stays real.
const ticketNumberMock = vi.hoisted(() => ({
  resolveApprovalTicketNumber: vi.fn(async (_ticketId: string, _orgId: string, _reach: unknown): Promise<string | null> => null),
}));
// The caller's site/device check behind the approval-label device name. The
// real module imports the full schema index, which this harness cannot load.
const siteScopeMock = vi.hoisted(() => ({
  deviceInSiteScope: vi.fn(async (_auth: unknown, _deviceId: string): Promise<boolean> => true),
}));
vi.mock('../../routes/tickets/siteScope', () => ({ deviceInSiteScope: siteScopeMock.deviceInSiteScope }));
// The patch-name read has its own org-pin, reach and title-hygiene suite
// (approvalPatchNames.test.ts); here it is a spy.
const patchNamesMock = vi.hoisted(() => ({
  resolveApprovalPatchNames: vi.fn(async (_patchIds: unknown, _deviceIds: unknown, _orgId: string, _reach: unknown): Promise<string[] | null> => null),
}));
vi.mock('./approvalPatchNames', () => ({ resolveApprovalPatchNames: patchNamesMock.resolveApprovalPatchNames }));
vi.mock('./approvalTicketNumber', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./approvalTicketNumber')>();
  return { ...actual, resolveApprovalTicketNumber: ticketNumberMock.resolveApprovalTicketNumber };
});

vi.mock('drizzle-orm', () => ({
  eq: vi.fn((...args: unknown[]) => ({ op: 'eq', args })),
  and: vi.fn((...args: unknown[]) => ({ op: 'and', args })),
  inArray: vi.fn((...args: unknown[]) => ({ op: 'inArray', args })),
  // Flattens the tagged template to its static text, substituting each
  // interpolated column mock's `.name` — enough to assert which columns a
  // `sql\`...\`` fragment references without a real SQL builder.
  sql: vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => ({
    op: 'sql',
    text: strings.reduce(
      (acc, str, i) =>
        acc + str + (i < values.length ? String((values[i] as { name?: string })?.name ?? values[i]) : ''),
      '',
    ),
  })),
}));

// Caller verification W05 (#6354): the two protected M365 tools resolve their
// canonical target (lazy `../aiToolsM365` import) and run the gate in `check`
// mode before anything is minted. Both collaborators are mocked at the module
// boundary; this suite pins the WIRING (what is passed, what is inserted, that
// a refusal mints nothing). Defaults pass, so every pre-W05 test is unchanged.
const callerState = vi.hoisted(() => ({
  resolveM365CallerTarget: vi.fn(),
  requireCallerVerification: vi.fn(async () => undefined),
  getEffectivePolicy: vi.fn(async () => ({ requiredTierResetPassword: 3, requiredTierDisableUser: 2 })),
}));
vi.mock('../aiToolsM365', () => ({ resolveM365CallerTarget: callerState.resolveM365CallerTarget }));
vi.mock('../callerVerification/gate', () => ({ requireCallerVerification: callerState.requireCallerVerification }));
vi.mock('../callerVerification/policy', () => ({ getEffectivePolicy: callerState.getEffectivePolicy }));

// ---------------------------------------------------------------------------
// Import under test (after mocks)
// ---------------------------------------------------------------------------

import {
  createActionIntent,
  getActionIntent,
  cancelActionIntent,
  transitionIntent,
  waitForIntentDecision,
  runDeferredHumanFanout,
  ActionIntentError,
  ActionIntentTierError,
  ActionIntentNotFoundError,
  ActionIntentAuthorizationError,
  buildImpactSummary,
  type CreateActionIntentInput,
} from './intentService';
import type { GuardrailCheck } from '../aiGuardrails';
import { buildActionLabel } from './actionLabel';
import { db, withDbAccessContext } from '../../db';
import { computeEffectDigestOutcome } from './effectDigest';
import { SITE_CEILING_WRITE_DENIED_MESSAGE } from '../siteCeilingAccess';
import { CallerVerificationRequiredError, CallerVerificationValidationError } from '../callerVerification/errors';

// ---------------------------------------------------------------------------
// Test fixtures
// ---------------------------------------------------------------------------

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const REQUESTER_ID = '22222222-2222-4222-8222-222222222222';
const APPROVER_1 = '33333333-3333-4333-8333-333333333333';
const APPROVER_2 = '44444444-4444-4444-8444-444444444444';
const PARTNER_ID = '55555555-5555-4555-8555-555555555555';
const AGENT_ID = '66666666-6666-4666-8666-666666666666';
const RUN_ID = '77777777-7777-4777-8777-777777777777';
const RUN_ID_2 = '88888888-8888-4888-8888-888888888888';
const DEVICE_ID = '99999999-9999-4999-8999-999999999999';
const SITE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_ORG_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const CALLER_CONN = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const CALLER_TENANT = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const CALLER_OID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

function makeAuth(overrides?: {
  partnerId?: string | null;
  principal?: unknown;
  /** A defined value (including []) is a SITE CEILING — see services/siteCeilingAccess.ts. */
  allowedSiteIds?: string[];
  /** A defined value (including []) is an EXACT-DEVICE ceiling (agent runs only). */
  allowedDeviceIds?: string[];
}) {
  return {
    principal: overrides?.principal ?? { kind: 'user_session' },
    user: { id: REQUESTER_ID, email: 'req@example.com', name: 'Requester' },
    orgId: ORG_ID,
    partnerId: overrides?.partnerId ?? null,
    scope: 'organization' as const,
    accessibleOrgIds: [ORG_ID],
    // Every real AuthContext carries one; the approval-label reads (#11674)
    // keep the id stub for a principal without it.
    orgCondition: () => undefined,
    ...('allowedSiteIds' in (overrides ?? {}) ? { allowedSiteIds: overrides!.allowedSiteIds } : {}),
    ...('allowedDeviceIds' in (overrides ?? {}) ? { allowedDeviceIds: overrides!.allowedDeviceIds } : {}),
  } as unknown as Parameters<typeof createActionIntent>[0];
}

function baseInput(overrides?: Partial<CreateActionIntentInput>): CreateActionIntentInput {
  return {
    toolName: 'run_script',
    input: { scriptId: 'script-1', deviceIds: ['device-1'] },
    source: 'chat',
    ...overrides,
  };
}

function resetDbState() {
  dbState.insertActionIntentsResults.length = 0;
  dbState.insertApprovalRequestsResults.length = 0;
  dbState.selectActionIntentsResults.length = 0;
  dbState.selectApprovalRequestsResults.length = 0;
  dbState.updateActionIntentsResults.length = 0;
  dbState.insertedActionIntentValues.length = 0;
  dbState.insertedApprovalRequestsValues.length = 0;
  dbState.insertedOutboxValues.length = 0;
  dbState.outboxInsertError = null;
  dbState.updateActionIntentsSets.length = 0;
  dbState.updateActionIntentsWheres.length = 0;
  dbState.selectAgentRunsResults.length = 0;
  dbState.selectAgentsResults.length = 0;
  dbState.selectDevicesResults.length = 0;
}

function makeIntentRow(overrides?: Record<string, unknown>) {
  return {
    id: 'intent-1',
    orgId: ORG_ID,
    partnerId: null,
    requestedByUserId: REQUESTER_ID,
    requestingApiKeyId: null,
    source: 'chat',
    requestingClientLabel: 'Breeze AI',
    actionName: 'run_script',
    actionVersion: 1,
    arguments: { scriptId: 'script-1', deviceIds: ['device-1'] },
    argumentDigest: computeArgumentDigest(canonicalizeArguments({ scriptId: 'script-1', deviceIds: ['device-1'] })),
    targetSummary: 'run_script(...)',
    impactSummary: 'Execute run_script',
    reason: null,
    riskTier: 3,
    connectionId: null,
    tenantId: null,
    idempotencyKey: 'idem-1',
    correlationId: 'corr-1',
    // Defaults mirror the schema DEFAULT ('four_eyes' / classificationVersion
    // 0) — tests exercising the tier3-supervised-four-eyes split override
    // these explicitly (see createIntentWith / echoInsertedIntent below).
    approvalScope: 'four_eyes',
    classificationVersion: 2,
    effectDigest: null,
    status: 'pending_approval',
    createdAt: new Date(),
    expiresAt: new Date(Date.now() + 300_000),
    approvalExpiresAt: new Date(Date.now() + 300_000),
    releaseBy: null,
    decidedAt: null,
    decidedByUserId: null,
    decidedAssuranceLevel: null,
    decidedVia: null,
    executedAt: null,
    result: null,
    errorCode: null,
    ...overrides,
  };
}

/**
 * Queues a `db.insert(actionIntents).values(...).returning()` result that
 * echoes back whatever the service actually computed (approvalScope,
 * approvalExpiresAt/expiresAt, classificationVersion, ...) instead of a value
 * the test pre-baked independently — so assertions on the returned snapshot
 * genuinely exercise computeExpiresAt / the approvalScope resolution in
 * intentService.ts, not just the id plumbing.
 */
function echoInsertedIntent(overrides?: Record<string, unknown>) {
  return (values: Record<string, unknown>) => [
    { ...makeIntentRow(), ...values, id: 'intent-echo', ...overrides },
  ];
}

function msUntil(date: Date): number {
  return date.getTime() - Date.now();
}

// ---------------------------------------------------------------------------
// ai_agent branch fixtures (wave 3b)
// ---------------------------------------------------------------------------

function makeAgentAuth(runId: string = RUN_ID) {
  return {
    principal: { kind: 'ai_agent', agentId: AGENT_ID, runId },
    // Attribution-only synthetic user (buildAgentAuthContext): id is the
    // AGENT id — the requester-less write path must never stamp it into
    // requestedByUserId nor derive the default idempotency key from it.
    user: { id: AGENT_ID, email: `agent+${AGENT_ID}@breeze.internal`, name: 'Patch agent' },
    orgId: ORG_ID,
    partnerId: PARTNER_ID,
    scope: 'organization' as const,
    accessibleOrgIds: [ORG_ID],
  } as unknown as Parameters<typeof createActionIntent>[0];
}

function agentInput(overrides?: Partial<CreateActionIntentInput>): CreateActionIntentInput {
  return {
    toolName: 'manage_services',
    input: { deviceId: DEVICE_ID, action: 'restart', serviceName: 'spooler' },
    source: 'ai_agent',
    ...overrides,
  };
}

function makeRunRow(overrides?: Record<string, unknown>) {
  return {
    id: RUN_ID,
    agentId: AGENT_ID,
    orgId: ORG_ID,
    deviceId: DEVICE_ID,
    // Mirrors `policySnapshot.effective.mode` by default, like a real,
    // never-forced-shadow run row — `agentRunRowWithMode` below keeps the
    // two in sync unless a test explicitly diverges them.
    modeAtStart: 'shadow',
    policySnapshot: {
      schemaVersion: 1,
      agentId: AGENT_ID,
      kind: 'patch',
      effective: {
        enabled: true,
        mode: 'shadow',
        toolAllowlist: ['manage_services'],
        protectedResources: { services: [], paths: [], registryKeys: [], deviceTags: [] },
      },
      provenance: {},
      resolvedAt: new Date().toISOString(),
    },
    ...overrides,
  };
}

function makeAgentRow(overrides?: Record<string, unknown>) {
  return { id: AGENT_ID, orgId: ORG_ID, partnerId: null, name: 'Patch agent', kind: 'patch', ...overrides };
}

/** Queues the run → agent → device system-context loads the agent branch performs. */
function queueAgentContext(opts?: { run?: Record<string, unknown>; agent?: Record<string, unknown> }) {
  const run = makeRunRow(opts?.run);
  dbState.selectAgentRunsResults.push([run]);
  dbState.selectAgentsResults.push([makeAgentRow(opts?.agent)]);
  if (run.deviceId) {
    dbState.selectDevicesResults.push([{ id: run.deviceId, siteId: SITE_ID }]);
  }
}

/**
 * A full run row (same shape `makeRunRow` returns) with the policy snapshot's
 * `effective.mode` overridden. `makeRunRow`'s own `overrides` param is a
 * shallow spread, so passing `{ policySnapshot: {...} }` there would REPLACE
 * the whole snapshot rather than patch one field — this deep-clones instead.
 * Used by the Wave 5 Part B (#3827) mode-gate tests below, which need
 * `effective.mode` to actually be `'act'` — `makeRunRow`'s own default is
 * `'shadow'` (the wave-3b baseline every OTHER test in this file relies on).
 */
function agentRunRowWithMode(mode: string, overrides?: Record<string, unknown>) {
  // `modeAtStart` defaults to the same value as `mode` — a normal,
  // never-forced-shadow run — unless `overrides` explicitly names its own
  // `modeAtStart` (hardening tests below deliberately diverge them).
  const base = makeRunRow({ modeAtStart: mode, ...overrides });
  return {
    ...base,
    policySnapshot: {
      ...base.policySnapshot,
      effective: { ...base.policySnapshot.effective, mode },
    },
  };
}

beforeEach(() => {
  resetDbState();
  vi.clearAllMocks();
  aiToolsState.tools.clear();
  aiToolsState.resolveWritableToolOrgId.mockReturnValue({ orgId: ORG_ID });
  callerState.resolveM365CallerTarget.mockReset();
  callerState.resolveM365CallerTarget.mockResolvedValue({
    backend: 'direct', connectionId: CALLER_CONN, tenantId: CALLER_TENANT, orgId: ORG_ID, entraOid: CALLER_OID,
  });
  callerState.requireCallerVerification.mockReset();
  callerState.requireCallerVerification.mockResolvedValue(undefined);
  guardrailMock.checkGuardrails.mockReturnValue({
    tier: 3,
    allowed: true,
    requiresApproval: true,
    description: 'Run a script on one or more devices',
  });
  // Agent-branch defaults: 'propose' (the shadow-mode verdict createActionIntent
  // accepts); deny is opted into per test. Target scope resolves to the run
  // device's site; eligibility resolves to nobody unless a test opts in.
  guardrailMock.checkAgentGuardrails.mockReturnValue({
    tier: 3,
    allowed: false,
    requiresApproval: false,
    disposition: 'propose',
    description: 'Manage services on a device',
  });
  intentApproversState.resolveAgentIntentApprovers.mockResolvedValue([]);
  intentApproversState.resolveIntentTargetScope.mockResolvedValue({ kind: 'devices', siteIds: [SITE_ID] });
  permState.getUserPermissions.mockResolvedValue(null);
  permState.userCanDecideApprovals.mockImplementation((perms: { canDecide?: boolean } | null) => !!perms?.canDecide);
  pushState.getUserPushTokens.mockResolvedValue([]);
  pushState.dispatchApprovalPushToTokens.mockResolvedValue({ tokensFound: 0, dispatched: 0, errors: 0 });
  notifyState.createNotification.mockResolvedValue('notif-1');
  // No eligible approvers by default — tests that need a fan-out opt in via
  // mockResolvedValueOnce.
  intentApproversState.resolveIntentApprovers.mockResolvedValue([]);
  effectDigestState.computeEffectDigestOutcome.mockResolvedValue({ kind: 'not_applicable' });
  envMock.policyDecideEnabled.mockReturnValue(false);
  policyDecideMock.attemptPolicyDecision.mockResolvedValue(undefined);
});

// ---------------------------------------------------------------------------
// Tier gating
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// W03 (#5612): four-eyes fan-out filtered to scripts:write for STRICT proposals
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Audit §1.1: org-wide governance fan-out excludes site-restricted approvers
// ---------------------------------------------------------------------------

describe('createActionIntent: partner-axis approvers for a partner-wide intent', () => {
  const SCHEDULE_ID = '00000000-0000-4000-8000-0000000000b1';
  const scheduleDelete = () => baseInput({
    toolName: 'manage_ai_agent_schedules',
    input: { action: 'delete', scheduleId: SCHEDULE_ID },
    idempotencyKey: 'key-schedule-delete',
  });

  beforeEach(() => {
    partnerAxisState.required.mockReset();
    partnerAxisState.required.mockResolvedValue('full_partner');
    // A schedule delete carries a mandatory digest; without one the raise refuses before the insert.
    effectDigestState.computeEffectDigestOutcome.mockResolvedValue({ kind: 'pinned', digest: 'f'.repeat(64) });
    dbState.insertActionIntentsResults.push([makeIntentRow()]);
  });

  it('asks the resolver for the partner axis, and the stored summary says so', async () => {
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([APPROVER_1]);
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-baseline' }]);

    await createActionIntent(makeAuth(), scheduleDelete()).catch(() => undefined);

    expect(partnerAxisState.required).toHaveBeenCalledWith({
      actionName: 'manage_ai_agent_schedules',
      arguments: { action: 'delete', scheduleId: SCHEDULE_ID },
      orgId: ORG_ID,
      approvalScope: 'four_eyes',
    });
    expect(intentApproversState.resolveIntentApprovers).toHaveBeenCalledWith(
      ORG_ID, expect.objectContaining({ requirePartnerAxis: true }),
    );
    expect(dbState.insertedActionIntentValues.at(-1)?.impactSummary).toContain('This needs a partner-level approver.');
  });

  it("an override delete keeps today's approver set and summary", async () => {
    partnerAxisState.required.mockResolvedValue(null);
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([APPROVER_1]);
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-override' }]);

    await createActionIntent(makeAuth(), scheduleDelete()).catch(() => undefined);

    expect(intentApproversState.resolveIntentApprovers.mock.lastCall?.[1]).not.toHaveProperty('requirePartnerAxis');
    expect(dbState.insertedActionIntentValues.at(-1)?.impactSummary).not.toContain('partner-level');
  });

  it('the partner\'s own action asks for partner staff, and the stored summary says so', async () => {
    partnerAxisState.required.mockResolvedValue('partner_staff');
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([APPROVER_1]);
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-staff' }]);

    await createActionIntent(makeAuth(), baseInput({
      toolName: 'manage_invoices', input: { action: 'void', invoiceId: SCHEDULE_ID }, idempotencyKey: 'key-void',
    })).catch(() => undefined);

    const opts = intentApproversState.resolveIntentApprovers.mock.lastCall?.[1];
    expect(opts).toMatchObject({ requirePartnerStaff: [ORG_ID] });
    expect(opts).not.toHaveProperty('requirePartnerAxis');
    expect(dbState.insertedActionIntentValues.at(-1)?.impactSummary).toContain('an approver at the partner, not at the organization');
  });

  it('never consults the predicate for an action outside the registry', async () => {
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([APPROVER_1]);
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-ord' }]);

    await createActionIntent(
      makeAuth(),
      baseInput({ toolName: 'manage_ai_agents', input: { action: 'list', orgId: ORG_ID }, idempotencyKey: 'key-other' }),
    ).catch(() => undefined);

    expect(partnerAxisState.required).not.toHaveBeenCalled();
    expect(intentApproversState.resolveIntentApprovers.mock.lastCall?.[1]).not.toHaveProperty('requirePartnerAxis');
  });
});

describe('createActionIntent — org-wide governance fan-out filter', () => {
  const govInput = () => baseInput({
    toolName: 'manage_ai_agents',
    input: { action: 'authorize_supervised_key', agentId: 'agent-1', orgId: ORG_ID },
    idempotencyKey: 'key-gov',
  });

  it('asks the resolver to drop site-restricted approvers for an org-wide governance intent', async () => {
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([APPROVER_1]);
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-gov' }]);

    await createActionIntent(makeAuth(), govInput()).catch(() => undefined);

    expect(intentApproversState.resolveIntentApprovers).toHaveBeenCalledWith(
      ORG_ID, expect.objectContaining({ alsoRequire: undefined, requireOrgWideGovernance: true }),
    );
  });

  it.each(['m365_disable_user', 'google_suspend_user'])(
    'asks the resolver to drop site-restricted approvers for %s',
    async (toolName) => {
      // The identity-tenant helpdesk tools are whole-tool governance entries,
      // so the SAME fan-out filter the manage_ai_agents grant gets now applies
      // to them: an approver who could never clear the decide-time ceiling is
      // never queued, and the sole-operator re-derivation in
      // decideApprovalRequest.ts stays in agreement with this fan-out.
      intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([APPROVER_1]);
      dbState.insertApprovalRequestsResults.push([{ id: 'approval-identity' }]);

      await createActionIntent(
        makeAuth(),
        baseInput({ toolName, input: { userPrincipalName: 'a@b.test' }, idempotencyKey: `key-${toolName}` }),
      ).catch(() => undefined);

      expect(intentApproversState.resolveIntentApprovers).toHaveBeenCalledWith(
        ORG_ID, expect.objectContaining({ requireOrgWideGovernance: true }),
      );
    },
  );

  it('does NOT ask for the filter on an ordinary (non-governance) action of the same tool', async () => {
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([APPROVER_1]);
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-ord' }]);

    await createActionIntent(
      makeAuth(),
      baseInput({ toolName: 'manage_ai_agents', input: { action: 'list', orgId: ORG_ID }, idempotencyKey: 'key-ord' }),
    ).catch(() => undefined);

    expect(intentApproversState.resolveIntentApprovers).toHaveBeenCalledWith(
      ORG_ID, expect.objectContaining({ alsoRequire: undefined, requireOrgWideGovernance: false }),
    );
  });

  it('cancels with a distinct errorCode and audits the diagnostics when everyone was dropped by the site ceiling (review finding #1)', async () => {
    dbState.insertActionIntentsResults.push([makeIntentRow()]);
    const diagnostics = {
      deciders: [APPROVER_1],
      droppedBySiteCeiling: 1,
      droppedUnresolvable: 0,
      orgLookupMissed: false,
    };
    intentApproversState.resolveIntentApprovers.mockImplementationOnce(
      (async (_orgId?: string, opts?: { onDiagnostics?: (d: typeof diagnostics) => void }) => {
        opts?.onDiagnostics?.(diagnostics);
        return [];
      }) as any,
    );
    dbState.updateActionIntentsResults.push([
      makeIntentRow({ status: 'cancelled', errorCode: 'no_eligible_approvers_site_ceiling' }),
    ]);

    const snapshot = await createActionIntent(makeAuth(), govInput());

    expect(snapshot.status).toBe('cancelled');
    expect(snapshot.errorCode).toBe('no_eligible_approvers_site_ceiling');
    expect(dbState.updateActionIntentsSets[0]).toMatchObject({
      status: 'cancelled',
      errorCode: 'no_eligible_approvers_site_ceiling',
    });
    expect(metricsMock.recordActionIntentEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'cancelled',
        details: expect.objectContaining({
          errorCode: 'no_eligible_approvers_site_ceiling',
          governanceDiagnostics: diagnostics,
        }),
      }),
    );
  });
});

describe('createActionIntent — STRICT proposal fan-out filter (W03)', () => {
  const proposalInput = (strictHits: string[]) => baseInput({
    input: { proposalId: '44444444-4444-4444-8444-444444444444', deviceIds: ['device-1'] },
    idempotencyKey: 'key-proposal',
    guardrailContext: { proposal: { riskTier: 'high', strictHits } },
  });

  it('passes alsoRequire scripts:write when the proposal has strict hits', async () => {
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([]);
    dbState.insertActionIntentsResults.push([makeIntentRow({ id: 'intent-sp', status: 'cancelled', errorCode: 'no_eligible_approvers' })]);
    dbState.updateActionIntentsResults.push([makeIntentRow({ id: 'intent-sp', status: 'cancelled', errorCode: 'no_eligible_approvers' })]);

    // The consume-proposal CAS inside the creation tx has no harness here;
    // the fan-out resolution under test happens BEFORE the tx opens.
    await createActionIntent(makeAuth(), proposalInput(['PowerShell HKLM write'])).catch(() => undefined);

    expect(intentApproversState.resolveIntentApprovers).toHaveBeenCalledWith(
      ORG_ID, expect.objectContaining({ alsoRequire: { resource: 'scripts', action: 'write' }, requireOrgWideGovernance: false }),
    );
  });

  it('passes no extra requirement for a proposal without strict hits', async () => {
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([]);
    dbState.insertActionIntentsResults.push([makeIntentRow({ id: 'intent-sp2', status: 'cancelled', errorCode: 'no_eligible_approvers' })]);
    dbState.updateActionIntentsResults.push([makeIntentRow({ id: 'intent-sp2', status: 'cancelled', errorCode: 'no_eligible_approvers' })]);

    await createActionIntent(makeAuth(), proposalInput([])).catch(() => undefined);

    expect(intentApproversState.resolveIntentApprovers).toHaveBeenCalledWith(
      ORG_ID, expect.objectContaining({ alsoRequire: undefined, requireOrgWideGovernance: false }),
    );
  });
});

describe('createActionIntent — tier gating', () => {
  it('rejects a Tier <=2 tool as not-an-intent-path', async () => {
    guardrailMock.checkGuardrails.mockReturnValue({ tier: 2, allowed: true, requiresApproval: false });
    await expect(createActionIntent(makeAuth(), baseInput())).rejects.toMatchObject({
      code: 'tool_not_tier3',
    });
    await expect(createActionIntent(makeAuth(), baseInput())).rejects.toBeInstanceOf(ActionIntentTierError);
    expect(dbState.insertedActionIntentValues).toHaveLength(0);
  });

  it('refuses a Tier 4 (blocked) tool outright', async () => {
    guardrailMock.checkGuardrails.mockReturnValue({
      tier: 4,
      allowed: false,
      requiresApproval: false,
      reason: 'Unknown tool: delete_everything',
    });
    await expect(createActionIntent(makeAuth(), baseInput({ toolName: 'delete_everything' }))).rejects.toMatchObject({
      code: 'tool_blocked',
    });
    expect(dbState.insertedActionIntentValues).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// P2-5 (#4192): manage_ai_agents's orgId ARGUMENT is pinned to the intent's org
// ---------------------------------------------------------------------------

describe('createActionIntent — manage_ai_agents orgId argument', () => {
  const promoteInput = (orgId?: unknown) => baseInput({
    toolName: 'manage_ai_agents',
    input: {
      action: 'authorize_supervised_key',
      kind: 'triage',
      opKey: 'manage_services:restart',
      ...(orgId === undefined ? {} : { orgId }),
    },
  });

  it('refuses an orgId argument that names a different organization', async () => {
    await expect(createActionIntent(makeAuth(), promoteInput(OTHER_ORG_ID))).rejects.toMatchObject({
      code: 'org_argument_mismatch',
    });
    expect(dbState.insertedActionIntentValues).toHaveLength(0);
  });

  it('refuses a missing orgId argument — the digest resolver has nothing to pin without it', async () => {
    await expect(createActionIntent(makeAuth(), promoteInput())).rejects.toMatchObject({
      code: 'org_argument_mismatch',
    });
    expect(dbState.insertedActionIntentValues).toHaveLength(0);
  });

  it('accepts the argument when it names the organization the intent resolved to', async () => {
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: 'intent-promote' }));
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-promote' }]);

    const snap = await createActionIntent(
      makeAuth(),
      promoteInput(ORG_ID),
    );

    expect(snap.id).toBe('intent-promote');
    expect(dbState.insertedActionIntentValues).toHaveLength(1);
  });

  it('leaves the orgId argument of every OTHER tool alone', async () => {
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: 'intent-other-tool' }));
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-other-tool' }]);

    const snap = await createActionIntent(
      makeAuth(),
      baseInput({ input: { scriptId: 'script-1', orgId: OTHER_ORG_ID } }),
    );

    expect(snap.id).toBe('intent-other-tool');
  });
});

// ---------------------------------------------------------------------------
// Digest stability
// ---------------------------------------------------------------------------

describe('createActionIntent — ai_agent branch (wave 3b)', () => {
  // Wave 3a's inert guard (agent_origin_unsupported) is gone: an ai_agent
  // principal now takes the requester-less branch. What replaces the guard is
  // the mutual source/principal pairing below plus in-service re-verification
  // of the run and its guardrail verdict — the caller is never trusted.

  function supervisedGuardrail() {
    guardrailMock.checkGuardrails.mockReturnValue({
      tier: 3,
      allowed: true,
      requiresApproval: true,
      description: 'Manage services on a device',
      approvalScope: 'supervised',
    });
  }

  it('creates a requester-less intent for an ai_agent principal', async () => {
    supervisedGuardrail();
    queueAgentContext();
    intentApproversState.resolveAgentIntentApprovers.mockResolvedValueOnce([APPROVER_1]);
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: 'intent-agent' }));
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-agent-1' }]);

    const snap = await createActionIntent(makeAgentAuth(), agentInput());

    const inserted = dbState.insertedActionIntentValues[0]!;
    expect(inserted.requestedByUserId).toBeNull();
    expect(inserted.requestingAgentRunId).toBe(RUN_ID);
    expect(inserted.originPrincipalKind).toBe('ai_agent');
    expect(inserted.originPrincipalId).toBe(AGENT_ID);
    expect(inserted.source).toBe('ai_agent');
    // No requestingClientLabel in the input → the agent's display name.
    expect(inserted.requestingClientLabel).toBe('Patch agent');
    expect(snap.status).toBe('pending_approval');
    // There is no requester, so there is never a requester-owned row.
    expect(snap.requesterApprovalRequestId).toBeNull();
  });

  it('re-verifies the guardrail verdict in-service from the run snapshot (device pins from the RUN row)', async () => {
    supervisedGuardrail();
    queueAgentContext();
    intentApproversState.resolveAgentIntentApprovers.mockResolvedValueOnce([APPROVER_1]);
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: 'intent-agent-verify' }));
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-agent-verify' }]);

    await createActionIntent(makeAgentAuth(), agentInput());

    expect(guardrailMock.checkAgentGuardrails).toHaveBeenCalledWith(
      'manage_services',
      expect.objectContaining({ action: 'restart' }),
      expect.objectContaining({
        enabled: true,
        mode: 'shadow',
        toolAllowlist: ['manage_services'],
        // Task 3 contract: deviceId/deviceSiteId come from the RUN row, never
        // from tool input; an absent deviceId fails validation and denies.
        deviceId: DEVICE_ID,
        deviceSiteId: SITE_ID,
      }),
      // Proposal guardrail context — undefined for anything but a
      // run_script { proposalId } call.
      undefined,
    );
  });

  it('rejects an ai_agent principal whose source is not ai_agent', async () => {
    await expect(
      createActionIntent(makeAgentAuth(), agentInput({ source: 'chat' })),
    ).rejects.toMatchObject({ code: 'agent_source_mismatch' });
    expect(dbState.insertedActionIntentValues).toHaveLength(0);
  });

  it('rejects a human principal claiming source ai_agent', async () => {
    await expect(
      createActionIntent(makeAuth(), baseInput({ source: 'ai_agent' })),
    ).rejects.toMatchObject({ code: 'agent_source_mismatch' });
    expect(dbState.insertedActionIntentValues).toHaveLength(0);
  });

  it('rejects when the run does not belong to the principal', async () => {
    supervisedGuardrail();
    dbState.selectAgentRunsResults.push([
      makeRunRow({ agentId: '00000000-0000-4000-8000-00000000dead' }),
    ]);
    await expect(createActionIntent(makeAgentAuth(), agentInput())).rejects.toMatchObject({
      code: 'agent_run_invalid',
    });
    expect(dbState.insertedActionIntentValues).toHaveLength(0);
  });

  it('rejects a missing run and a cross-org run alike', async () => {
    supervisedGuardrail();
    dbState.selectAgentRunsResults.push([]);
    await expect(createActionIntent(makeAgentAuth(), agentInput())).rejects.toMatchObject({
      code: 'agent_run_invalid',
    });
    dbState.selectAgentRunsResults.push([
      makeRunRow({ orgId: '00000000-0000-4000-8000-0000000000bb' }),
    ]);
    await expect(createActionIntent(makeAgentAuth(), agentInput())).rejects.toMatchObject({
      code: 'agent_run_invalid',
    });
    expect(dbState.insertedActionIntentValues).toHaveLength(0);
  });

  it('rejects when the guardrail verdict is deny', async () => {
    supervisedGuardrail();
    queueAgentContext();
    guardrailMock.checkAgentGuardrails.mockReturnValue({
      tier: 3,
      allowed: false,
      requiresApproval: false,
      disposition: 'deny',
      reason: 'Tool "manage_services" is not in the agent allowlist',
    });
    await expect(createActionIntent(makeAgentAuth(), agentInput())).rejects.toMatchObject({
      code: 'agent_policy_denied',
    });
    expect(dbState.insertedActionIntentValues).toHaveLength(0);
  });

  it('gives ai_agent intents the explicit 24h agent expiry', async () => {
    supervisedGuardrail();
    queueAgentContext();
    intentApproversState.resolveAgentIntentApprovers.mockResolvedValueOnce([APPROVER_1]);
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: 'intent-agent-expiry' }));
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-agent-expiry' }]);

    const snap = await createActionIntent(makeAgentAuth(), agentInput());

    expect(msUntil(snap.expiresAt)).toBeCloseTo(24 * 60 * 60 * 1000, -4);
    expect(msUntil(snap.approvalExpiresAt!)).toBeCloseTo(24 * 60 * 60 * 1000, -4);
  });

  it('fans a supervised agent intent out to action-and-target-eligible humans', async () => {
    supervisedGuardrail();
    queueAgentContext();
    intentApproversState.resolveAgentIntentApprovers.mockResolvedValueOnce([APPROVER_1, APPROVER_2]);
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: 'intent-agent-fanout' }));
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-af-1' }, { id: 'approval-af-2' }]);

    const snap = await createActionIntent(makeAgentAuth(), agentInput());

    expect(intentApproversState.resolveIntentTargetScope).toHaveBeenCalledWith(
      'manage_services',
      expect.objectContaining({ action: 'restart' }),
      expect.objectContaining({ deviceId: DEVICE_ID }),
      // The intent org MUST be threaded through so the device resolution is
      // org-pinned (review finding 1).
      ORG_ID,
    );
    expect(intentApproversState.resolveAgentIntentApprovers).toHaveBeenCalledWith({
      orgId: ORG_ID,
      toolName: 'manage_services',
      input: expect.objectContaining({ action: 'restart' }),
      targetScope: { kind: 'devices', siteIds: [SITE_ID] },
    });
    const inserted = dbState.insertedApprovalRequestsValues[0] as Array<{ userId: string }>;
    expect(inserted.map((r) => r.userId)).toEqual([APPROVER_1, APPROVER_2]);
    expect(snap.fanOutUserIds).toEqual([APPROVER_1, APPROVER_2]);
    expect(snap.requesterApprovalRequestId).toBeNull();
  });

  it('cancels no_eligible_approvers when nobody is eligible', async () => {
    supervisedGuardrail();
    queueAgentContext();
    intentApproversState.resolveAgentIntentApprovers.mockResolvedValueOnce([]);
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: 'intent-agent-none' }));
    dbState.updateActionIntentsResults.push([
      makeIntentRow({
        id: 'intent-agent-none',
        source: 'ai_agent',
        status: 'cancelled',
        errorCode: 'no_eligible_approvers',
      }),
    ]);

    const snap = await createActionIntent(makeAgentAuth(), agentInput());

    expect(snap.status).toBe('cancelled');
    expect(snap.errorCode).toBe('no_eligible_approvers');
    expect(dbState.insertedApprovalRequestsValues).toHaveLength(0);
    // A cancelled agent intent notifies nobody, widened gate or not.
    expect(notifyState.createNotification).not.toHaveBeenCalled();
    expect(pushState.dispatchApprovalPushToTokens).not.toHaveBeenCalled();
  });

  it('two runs of the same agent with identical args get DISTINCT intents (run-scoped idempotency key)', async () => {
    supervisedGuardrail();
    intentApproversState.resolveAgentIntentApprovers.mockResolvedValue([APPROVER_1]);

    queueAgentContext();
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: 'intent-run-a' }));
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-run-a' }]);
    await createActionIntent(makeAgentAuth(RUN_ID), agentInput());

    queueAgentContext({ run: { id: RUN_ID_2 } });
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: 'intent-run-b' }));
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-run-b' }]);
    await createActionIntent(makeAgentAuth(RUN_ID_2), agentInput());

    const [first, second] = dbState.insertedActionIntentValues;
    expect(first!.idempotencyKey).toBeTruthy();
    expect(second!.idempotencyKey).toBeTruthy();
    expect(first!.idempotencyKey).not.toBe(second!.idempotencyKey);
    expect(first!.requestingAgentRunId).toBe(RUN_ID);
    expect(second!.requestingAgentRunId).toBe(RUN_ID_2);
  });

  it('a replay hit that mismatches source/run/digest throws idempotency_conflict', async () => {
    supervisedGuardrail();
    queueAgentContext();
    // Conflict on (org_id, idempotency_key)…
    dbState.insertActionIntentsResults.push([]);
    // …but the live row belongs to ANOTHER run (identical args, so the digest
    // matches — only the run attribution differs). Returning it would hand
    // run A an intent immutably attributed to run B, whose policy snapshot
    // the release path would then evaluate.
    dbState.selectActionIntentsResults.push([
      makeIntentRow({
        id: 'foreign-run-intent',
        source: 'ai_agent',
        requestedByUserId: null,
        requestingAgentRunId: RUN_ID_2,
        argumentDigest: computeArgumentDigest(canonicalizeArguments(agentInput().input)),
      }),
    ]);

    await expect(
      createActionIntent(makeAgentAuth(), agentInput({ idempotencyKey: 'collide-key' })),
    ).rejects.toMatchObject({ code: 'idempotency_conflict' });
  });

  it('a replay hit matching source/run/digest converges on the existing intent', async () => {
    supervisedGuardrail();
    queueAgentContext();
    dbState.insertActionIntentsResults.push([]);
    dbState.selectActionIntentsResults.push([
      makeIntentRow({
        id: 'same-run-intent',
        source: 'ai_agent',
        actionName: 'manage_services',
        requestedByUserId: null,
        requestingAgentRunId: RUN_ID,
        argumentDigest: computeArgumentDigest(canonicalizeArguments(agentInput().input)),
      }),
    ]);
    dbState.selectApprovalRequestsResults.push([{ id: 'approval-existing', userId: APPROVER_1 }]);

    const snap = await createActionIntent(
      makeAgentAuth(),
      agentInput({ idempotencyKey: 'replay-key' }),
    );

    expect(snap.id).toBe('same-run-intent');
    expect(snap.requesterApprovalRequestId).toBeNull();
    expect(dbState.insertedApprovalRequestsValues).toHaveLength(0);
    expect(metricsMock.recordActionIntentEvent).not.toHaveBeenCalled();
  });

  it('a replay hit for a DIFFERENT tool under the same explicit key throws idempotency_conflict', async () => {
    // Review finding 2: the replay check must bind the key to the action
    // name. With an explicit caller-supplied key, two different tools can
    // collide with byte-identical canonical arguments (the default key embeds
    // actionName, an explicit one need not) — same source, same run, same
    // digest, different tool. Treating tool B as a replay of tool A would
    // silently drop proposal B: no second intent, no fan-out, no error.
    supervisedGuardrail();
    queueAgentContext();
    dbState.insertActionIntentsResults.push([]);
    dbState.selectActionIntentsResults.push([
      makeIntentRow({
        id: 'other-tool-intent',
        source: 'ai_agent',
        actionName: 'execute_command', // ≠ agentInput().toolName ('manage_services')
        requestedByUserId: null,
        requestingAgentRunId: RUN_ID,
        argumentDigest: computeArgumentDigest(canonicalizeArguments(agentInput().input)),
      }),
    ]);

    await expect(
      createActionIntent(makeAgentAuth(), agentInput({ idempotencyKey: 'shared-key' })),
    ).rejects.toMatchObject({ code: 'idempotency_conflict' });
    expect(dbState.insertedApprovalRequestsValues).toHaveLength(0);
  });

  it('audits agent creation as ai_agent with run details', async () => {
    supervisedGuardrail();
    queueAgentContext();
    intentApproversState.resolveAgentIntentApprovers.mockResolvedValueOnce([APPROVER_1]);
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: 'intent-agent-audit' }));
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-agent-audit' }]);

    await createActionIntent(makeAgentAuth(), agentInput());

    expect(metricsMock.recordActionIntentEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'created',
        actorType: 'ai_agent',
        details: expect.objectContaining({ agentId: AGENT_ID, agentRunId: RUN_ID }),
      }),
    );
    const createdCall = metricsMock.recordActionIntentEvent.mock.calls.find(
      (call) => (call[0] as { outcome: string }).outcome === 'created',
    )![0] as { actorId?: string };
    expect(createdCall.actorId).toBeUndefined();
  });

  it('notifies supervised agent-intent approvers (gate widened past four_eyes)', async () => {
    supervisedGuardrail();
    queueAgentContext();
    intentApproversState.resolveAgentIntentApprovers.mockResolvedValueOnce([APPROVER_1]);
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: 'intent-agent-notify' }));
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-agent-notify' }]);

    await createActionIntent(makeAgentAuth(), agentInput());

    expect(notifyState.createNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: APPROVER_1,
        type: 'approval',
        link: '/approvals#intent-intent-agent-notify',
        message: expect.stringContaining('Patch agent'),
        dedupeKey: 'intent-approval:intent-agent-notify',
      }),
    );
    // Push is attempted for agent approvers too (headless: nobody is watching
    // a chat pane that would surface the proposal).
    expect(pushState.dispatchApprovalPushToTokens).toHaveBeenCalled();
  });
});

describe('createActionIntent — digest stability', () => {
  it('records the ORIGIN principal kind on the intent, not a derivation of it', async () => {
    // The release path must be able to prove what KIND of caller created this
    // intent. It cannot re-derive that later: requestedByUserId is written for
    // every intent (holding the key's CREATOR for API-key callers) and
    // requestingApiKeyId is never written at all.
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([]);
    dbState.insertActionIntentsResults.push([makeIntentRow({ id: 'intent-h', status: 'cancelled', errorCode: 'no_eligible_approvers' })]);
    dbState.updateActionIntentsResults.push([makeIntentRow({ id: 'intent-h', status: 'cancelled', errorCode: 'no_eligible_approvers' })]);
    await createActionIntent(makeAuth(), baseInput({ idempotencyKey: 'key-human' }));

    expect(dbState.insertedActionIntentValues[0]?.originPrincipalKind).toBe('user_session');
    expect(dbState.insertedActionIntentValues[0]?.originPrincipalId).toBeNull();
  });

  it('records an api_key origin distinctly from a human, despite identical user.id', async () => {
    // The exact confusion this column exists to prevent: an API key carries
    // its creator's user id, so requestedByUserId is the SAME value in both
    // cases. Only the recorded origin distinguishes them.
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([]);
    dbState.insertActionIntentsResults.push([makeIntentRow({ id: 'intent-k', status: 'cancelled', errorCode: 'no_eligible_approvers' })]);
    dbState.updateActionIntentsResults.push([makeIntentRow({ id: 'intent-k', status: 'cancelled', errorCode: 'no_eligible_approvers' })]);
    await createActionIntent(
      makeAuth({ principal: { kind: 'api_key', apiKeyId: 'key-77' } }),
      baseInput({ idempotencyKey: 'key-machine' }),
    );

    const row = dbState.insertedActionIntentValues[0];
    expect(row?.originPrincipalKind).toBe('api_key');
    expect(row?.originPrincipalId).toBe('key-77');
    // Same human id as the user_session case above — proving identity alone
    // cannot tell them apart.
    expect(row?.requestedByUserId).toBe(REQUESTER_ID);
  });

  it('computes the same argument_digest for canonically-equivalent input regardless of key order', async () => {
    const inputA = { b: 1, a: { z: 2, y: 3 } };
    const inputB = { a: { y: 3, z: 2 }, b: 1 };
    const expectedDigest = computeArgumentDigest(canonicalizeArguments(inputA));

    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([]);
    dbState.insertActionIntentsResults.push([makeIntentRow({ id: 'intent-a', status: 'cancelled', errorCode: 'no_eligible_approvers' })]);
    dbState.updateActionIntentsResults.push([makeIntentRow({ id: 'intent-a', status: 'cancelled', errorCode: 'no_eligible_approvers' })]);
    await createActionIntent(makeAuth(), baseInput({ input: inputA, idempotencyKey: 'key-a' }));
    expect(dbState.insertedActionIntentValues[0]?.argumentDigest).toBe(expectedDigest);

    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([]);
    dbState.insertActionIntentsResults.push([makeIntentRow({ id: 'intent-b', status: 'cancelled', errorCode: 'no_eligible_approvers' })]);
    dbState.updateActionIntentsResults.push([makeIntentRow({ id: 'intent-b', status: 'cancelled', errorCode: 'no_eligible_approvers' })]);
    await createActionIntent(makeAuth(), baseInput({ input: inputB, idempotencyKey: 'key-b' }));
    expect(dbState.insertedActionIntentValues[1]?.argumentDigest).toBe(expectedDigest);
  });
});

// ---------------------------------------------------------------------------
// Connection binding (M365 comms — design §5.2 sender pinning)
// ---------------------------------------------------------------------------

describe('createActionIntent binding', () => {
  it('persists connectionId and tenantId when binding is supplied', async () => {
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([]);
    dbState.insertActionIntentsResults.push([makeIntentRow({ id: 'intent-bind', status: 'cancelled', errorCode: 'no_eligible_approvers' })]);
    dbState.updateActionIntentsResults.push([makeIntentRow({ id: 'intent-bind', status: 'cancelled', errorCode: 'no_eligible_approvers' })]);
    await createActionIntent(makeAuth(), baseInput({
      toolName: 'm365_send_mail',
      input: { to: ['a@example.com'], subject: 's', bodyText: 'b' },
      binding: {
        connectionId: '11111111-1111-4111-8111-111111111111',
        tenantId: '22222222-2222-4222-8222-222222222222',
      },
    }));
    const captured = dbState.insertedActionIntentValues[0];
    expect(captured?.connectionId).toBe('11111111-1111-4111-8111-111111111111');
    expect(captured?.tenantId).toBe('22222222-2222-4222-8222-222222222222');
  });

  it('leaves both columns null when binding is omitted', async () => {
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([]);
    dbState.insertActionIntentsResults.push([makeIntentRow({ id: 'intent-nobind', status: 'cancelled', errorCode: 'no_eligible_approvers' })]);
    dbState.updateActionIntentsResults.push([makeIntentRow({ id: 'intent-nobind', status: 'cancelled', errorCode: 'no_eligible_approvers' })]);
    await createActionIntent(makeAuth(), baseInput({
      toolName: 'execute_command',
      input: { command: 'whoami' },
    }));
    const captured = dbState.insertedActionIntentValues[0];
    expect(captured?.connectionId).toBeNull();
    expect(captured?.tenantId).toBeNull();
  });

  it('rejects a non-canonical tenantId before it reaches the uuid column', async () => {
    // action_intents.tenant_id is a Postgres `uuid`; an uppercase or malformed
    // GUID raises 22P02 at INSERT. Fail in the service with a typed error.
    await expect(createActionIntent(makeAuth(), baseInput({
      toolName: 'm365_send_mail',
      input: { to: ['a@example.com'], subject: 's', bodyText: 'b' },
      binding: {
        connectionId: '11111111-1111-4111-8111-111111111111',
        tenantId: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA',
      },
    }))).rejects.toThrow(/binding\.tenantId must be a canonical lowercase UUID/);
    expect(dbState.insertedActionIntentValues).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Idempotency
// ---------------------------------------------------------------------------

describe('createActionIntent — idempotency', () => {
  it('returns the existing snapshot on a conflicting (org_id, idempotency_key) instead of creating a duplicate', async () => {
    // onConflictDoNothing().returning() → [] signals a conflict.
    dbState.insertActionIntentsResults.push([]);
    const existing = makeIntentRow({ id: 'existing-intent', status: 'approved' });
    dbState.selectActionIntentsResults.push([existing]);
    dbState.selectApprovalRequestsResults.push([{ id: 'approval-existing', userId: REQUESTER_ID }]);

    const snapshot = await createActionIntent(makeAuth(), baseInput({ idempotencyKey: 'fixed-key' }));

    expect(snapshot.id).toBe('existing-intent');
    expect(snapshot.status).toBe('approved');
    expect(snapshot.approvalRequestIds).toEqual(['approval-existing']);
    expect(snapshot.requesterApprovalRequestId).toBe('approval-existing');
    // No new approver resolution or fan-out happened.
    expect(dbState.insertedApprovalRequestsValues).toHaveLength(0);
    expect(dbState.insertedOutboxValues).toHaveLength(0);
    expect(permState.getUserPermissions).not.toHaveBeenCalled();
    // No push/audit noise on a pure replay.
    expect(pushState.dispatchApprovalPushToTokens).not.toHaveBeenCalled();
    expect(metricsMock.recordActionIntentEvent).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Approver fan-out
// ---------------------------------------------------------------------------

describe('createActionIntent — approver fan-out', () => {
  it('excludes the requester from the fanned-out approval rows', async () => {
    dbState.insertActionIntentsResults.push([makeIntentRow()]);
    // resolveIntentApprovers returns the full eligible set (both axes,
    // possibly including the requester); createActionIntent excludes the
    // requester before fanning out.
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([
      REQUESTER_ID,
      APPROVER_1,
      APPROVER_2,
    ]);
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-1' }, { id: 'approval-2' }]);

    const snapshot = await createActionIntent(makeAuth(), baseInput());

    expect(snapshot.status).toBe('pending_approval');
    expect(snapshot.approvalRequestIds).toEqual(['approval-1', 'approval-2']);
    expect(snapshot.requesterApprovalRequestId).toBeNull();
    const inserted = dbState.insertedApprovalRequestsValues[0] as Array<{ userId: string }>;
    expect(inserted.map((r) => r.userId)).toEqual([APPROVER_1, APPROVER_2]);
    expect(inserted.every((r) => r.userId !== REQUESTER_ID)).toBe(true);

    expect(dbState.insertedOutboxValues).toHaveLength(1);
    expect(dbState.insertedOutboxValues[0]).toMatchObject({
      intentId: 'intent-1',
      eventType: 'intent_created',
    });
    expect(metricsMock.recordActionIntentEvent).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'created', intentId: 'intent-1' }),
    );
  });

  it('creates a single sole-operator row when the requester is the only eligible approver', async () => {
    dbState.insertActionIntentsResults.push([makeIntentRow()]);
    // Only the requester is eligible → sole-operator single-row fan-out.
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([REQUESTER_ID]);
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-solo' }]);

    const snapshot = await createActionIntent(makeAuth(), baseInput());

    expect(snapshot.status).toBe('pending_approval');
    expect(snapshot.approvalRequestIds).toEqual(['approval-solo']);
    expect(snapshot.requesterApprovalRequestId).toBe('approval-solo');
    const inserted = dbState.insertedApprovalRequestsValues[0] as Array<{ userId: string }>;
    expect(inserted).toHaveLength(1);
    expect(inserted[0]?.userId).toBe(REQUESTER_ID);
    expect(metricsMock.recordActionIntentEvent).toHaveBeenCalledWith(
      expect.objectContaining({ details: expect.objectContaining({ soleOperator: true }) }),
    );
  });

  // A PAM elevation request never clears four_eyes through the sole-operator
  // self-approval fallback: it needs a second person to approve.
  it('never takes the sole-operator branch for request_elevation: cancels with no_eligible_approvers instead', async () => {
    dbState.insertActionIntentsResults.push([makeIntentRow({ actionName: 'request_elevation' })]);
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([REQUESTER_ID]);
    dbState.updateActionIntentsResults.push([
      makeIntentRow({ actionName: 'request_elevation', status: 'cancelled', errorCode: 'no_eligible_approvers' }),
    ]);

    const snapshot = await createActionIntent(
      makeAuth(),
      baseInput({
        toolName: 'request_elevation',
        input: { deviceId: 'device-1', subjectUsername: 'localadmin', reason: 'Install driver' },
      }),
    );

    expect(snapshot.status).toBe('cancelled');
    expect(snapshot.errorCode).toBe('no_eligible_approvers');
    expect(snapshot.requesterApprovalRequestId).toBeNull();
    expect(dbState.insertedApprovalRequestsValues).toHaveLength(0);
  });

  it('creates the intent then immediately cancels it when no one is eligible (not even the requester)', async () => {
    dbState.insertActionIntentsResults.push([makeIntentRow()]);
    // Nobody is eligible — not even the requester.
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([]);
    dbState.updateActionIntentsResults.push([
      makeIntentRow({ status: 'cancelled', errorCode: 'no_eligible_approvers' }),
    ]);

    const snapshot = await createActionIntent(makeAuth(), baseInput());

    expect(snapshot.status).toBe('cancelled');
    expect(snapshot.errorCode).toBe('no_eligible_approvers');
    expect(snapshot.approvalRequestIds).toEqual([]);
    expect(snapshot.requesterApprovalRequestId).toBeNull();
    expect(dbState.insertedApprovalRequestsValues).toHaveLength(0);
    expect(dbState.updateActionIntentsSets[0]).toMatchObject({
      status: 'cancelled',
      errorCode: 'no_eligible_approvers',
    });
    // Outbox rows: creation itself still happened, and #5205 W05 (#5210) now
    // also publishes the terminal cancel — the fail-closed "no eligible
    // approvers" path was one of the terminal writers that published nothing.
    expect(dbState.insertedOutboxValues).toHaveLength(2);
    // runHumanFanout's fail-closed cancel writes its intent_cancelled row
    // BEFORE createActionIntent's own unconditional intent_created insert
    // that follows it — so cancelled is [0], created is [1].
    expect(dbState.insertedOutboxValues[0]).toMatchObject({ eventType: 'intent_cancelled' });
    expect(dbState.insertedOutboxValues[1]).toMatchObject({ eventType: 'intent_created' });
    // No push for a cancelled intent.
    expect(pushState.dispatchApprovalPushToTokens).not.toHaveBeenCalled();
    expect(metricsMock.recordActionIntentEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'cancelled',
        details: expect.objectContaining({ errorCode: 'no_eligible_approvers' }),
      }),
    );
  });
});

// ---------------------------------------------------------------------------
// Wave 5 Part A (#3827) — policy_decision_state stamping. resolvePolicyDecisionState
// is a PR-A stub that always returns 'human_required'; these tests pin that the
// column lands correctly on the INSERT itself (not a follow-up UPDATE) and that
// an idempotent replay never touches an existing row's state. Every fan-out
// behavior test above/below this block passing UNCHANGED is the inertness proof
// for the runHumanFanout extraction — this block only covers the new column.
// ---------------------------------------------------------------------------

describe('createActionIntent — policy decision state (Wave 5 Part A, inert)', () => {
  it('stamps policyDecisionState human_required as part of the INSERT values on a new intent', async () => {
    dbState.insertActionIntentsResults.push([makeIntentRow()]);
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([REQUESTER_ID]);
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-solo' }]);

    await createActionIntent(makeAuth(), baseInput());

    expect(dbState.insertedActionIntentValues).toHaveLength(1);
    expect(dbState.insertedActionIntentValues[0]?.policyDecisionState).toBe('human_required');
  });

  it('still fans out to approvers (unconditional today — the stub always defers to human_required)', async () => {
    dbState.insertActionIntentsResults.push([makeIntentRow()]);
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([REQUESTER_ID, APPROVER_1]);
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-1' }]);

    const snapshot = await createActionIntent(makeAuth(), baseInput());

    expect(snapshot.status).toBe('pending_approval');
    expect(dbState.insertedApprovalRequestsValues).toHaveLength(1);
  });

  it('does not touch policyDecisionState on an idempotent replay — no second insert, no update', async () => {
    // onConflictDoNothing().returning() → [] signals a conflict; the existing
    // row (with whatever state it was originally stamped with) is returned
    // as-is. This is the only path resolvePolicyDecisionState's output never
    // reaches — proving the computed value from THIS call is simply discarded.
    dbState.insertActionIntentsResults.push([]);
    const existing = makeIntentRow({ id: 'existing-intent', status: 'approved' });
    dbState.selectActionIntentsResults.push([existing]);
    dbState.selectApprovalRequestsResults.push([{ id: 'approval-existing', userId: REQUESTER_ID }]);

    const snapshot = await createActionIntent(makeAuth(), baseInput({ idempotencyKey: 'fixed-key' }));

    expect(snapshot.id).toBe('existing-intent');
    // The INSERT attempt still carries the computed value in its `.values()`
    // call (Postgres discards it on conflict) — but no UPDATE ever runs, and
    // no second insert happens.
    expect(dbState.insertedActionIntentValues).toHaveLength(1);
    expect(dbState.updateActionIntentsSets).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Wave 5 Part B (#3827) — the REAL resolvePolicyDecisionState + post-commit
// trigger. The suite above (Part A, inert) covers flag-OFF byte-identical
// behavior implicitly (envMock.policyDecideEnabled defaults false in
// beforeEach) — these tests cover flag-ON.
// ---------------------------------------------------------------------------

describe('createActionIntent — resolvePolicyDecisionState (Wave 5 Part B, real)', () => {
  it('flag on + agent-originated + supervised -> unattempted, skips fan-out, still writes outbox, triggers the attempt post-commit', async () => {
    envMock.policyDecideEnabled.mockReturnValue(true);
    guardrailMock.checkGuardrails.mockReturnValue({
      tier: 3,
      allowed: true,
      requiresApproval: true,
      description: 'Manage services on a device',
      approvalScope: 'supervised',
    });
    // Task 5 (#3827): policy-decide requires the run's OWN policy snapshot to
    // read mode 'act' — makeRunRow's default ('shadow') is deliberately used
    // by every other test in this file, so this is the one case that opts in.
    queueAgentContext({ run: agentRunRowWithMode('act') });
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: 'intent-unattempted' }));

    const snap = await createActionIntent(makeAgentAuth(), agentInput());

    expect(dbState.insertedActionIntentValues[0]?.policyDecisionState).toBe('unattempted');
    expect(snap.status).toBe('pending_approval');
    // No human fan-out: resolveAgentIntentApprovers/resolveIntentTargetScope
    // are never even consulted for the fan-out decision when the state is
    // 'unattempted' (they ARE still called upstream for target validation —
    // see intentService.ts — but no approval_requests rows are inserted).
    expect(dbState.insertedApprovalRequestsValues).toHaveLength(0);
    // Outbox intent_created is unconditional regardless of decisionState.
    expect(dbState.insertedOutboxValues).toHaveLength(1);
    expect(dbState.insertedOutboxValues[0]).toMatchObject({ intentId: 'intent-unattempted' });

    await vi.waitFor(() => {
      expect(policyDecideMock.attemptPolicyDecision).toHaveBeenCalledWith('intent-unattempted');
    });
  });

  it('flag on + agent-originated + four_eyes -> human_required, ordinary fan-out runs, no attempt triggered', async () => {
    envMock.policyDecideEnabled.mockReturnValue(true);
    guardrailMock.checkGuardrails.mockReturnValue({
      tier: 3,
      allowed: true,
      requiresApproval: true,
      description: 'Manage services on a device',
      approvalScope: 'four_eyes',
    });
    queueAgentContext();
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([APPROVER_1]);
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: 'intent-fe-agent' }));
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-fe-agent' }]);

    const snap = await createActionIntent(makeAgentAuth(), agentInput());

    expect(dbState.insertedActionIntentValues[0]?.policyDecisionState).toBe('human_required');
    expect(snap.status).toBe('pending_approval');
    expect(dbState.insertedApprovalRequestsValues).toHaveLength(1);
    expect(policyDecideMock.attemptPolicyDecision).not.toHaveBeenCalled();
  });

  it("flag on + agent-originated + supervised + run's mode is 'shadow' (not 'act') -> human_required, ordinary fan-out runs, no attempt triggered (locked quorum decision, Task 5 #3827)", async () => {
    // The primary enforcement point is policyDecide.ts's own live re-check
    // (defense in depth, since the operator can flip act->shadow AFTER
    // creation); this is the creation-time half — an intent whose run was
    // never even in act mode must never reach 'unattempted' in the first
    // place. makeRunRow's default mode is 'shadow', so this needs no override.
    envMock.policyDecideEnabled.mockReturnValue(true);
    guardrailMock.checkGuardrails.mockReturnValue({
      tier: 3,
      allowed: true,
      requiresApproval: true,
      description: 'Manage services on a device',
      approvalScope: 'supervised',
    });
    queueAgentContext();
    intentApproversState.resolveAgentIntentApprovers.mockResolvedValueOnce([APPROVER_1]);
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: 'intent-shadow-mode' }));
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-shadow-mode' }]);

    const snap = await createActionIntent(makeAgentAuth(), agentInput());

    expect(dbState.insertedActionIntentValues[0]?.policyDecisionState).toBe('human_required');
    expect(snap.status).toBe('pending_approval');
    expect(dbState.insertedApprovalRequestsValues).toHaveLength(1);
    expect(policyDecideMock.attemptPolicyDecision).not.toHaveBeenCalled();
  });

  it("flag on + agent-originated + supervised + run's policy snapshot reads mode 'act' but the run was actually admitted with modeAtStart 'shadow' (anomaly/ticket forced-shadow downgrade) -> human_required, not unattempted (hardening)", async () => {
    // Distinguishes this from the test above: `effective.mode` in the
    // SNAPSHOT genuinely reads 'act' here (an anomaly- or ticket-triggered
    // run is admitted against an agent whose resolved policy mode is 'act'
    // — runService.ts only downgrades what the run RECORDS, never the
    // snapshot's own `effective.mode`). The decidability gate must key on
    // `modeAtStart`, not on the snapshot's mode, or the forced-shadow
    // downgrade is silently undone here.
    envMock.policyDecideEnabled.mockReturnValue(true);
    guardrailMock.checkGuardrails.mockReturnValue({
      tier: 3,
      allowed: true,
      requiresApproval: true,
      description: 'Manage services on a device',
      approvalScope: 'supervised',
    });
    queueAgentContext({ run: agentRunRowWithMode('act', { modeAtStart: 'shadow' }) });
    intentApproversState.resolveAgentIntentApprovers.mockResolvedValueOnce([APPROVER_1]);
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: 'intent-forced-shadow' }));
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-forced-shadow' }]);

    const snap = await createActionIntent(makeAgentAuth(), agentInput());

    expect(dbState.insertedActionIntentValues[0]?.policyDecisionState).toBe('human_required');
    expect(snap.status).toBe('pending_approval');
    expect(dbState.insertedApprovalRequestsValues).toHaveLength(1);
    expect(policyDecideMock.attemptPolicyDecision).not.toHaveBeenCalled();
  });

  it('flag on + human-originated (chat) + supervised -> human_required (agent-origination is required, not just scope)', async () => {
    envMock.policyDecideEnabled.mockReturnValue(true);
    guardrailMock.checkGuardrails.mockReturnValue({
      tier: 3,
      allowed: true,
      requiresApproval: true,
      description: 'Run a script on one or more devices',
      approvalScope: 'supervised',
    });
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([]);
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: 'intent-human-sv' }));
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-human-sv' }]);

    await createActionIntent(makeAuth(), baseInput());

    expect(dbState.insertedActionIntentValues[0]?.policyDecisionState).toBe('human_required');
    expect(policyDecideMock.attemptPolicyDecision).not.toHaveBeenCalled();
  });

  it('flag off + agent-originated + supervised -> human_required, byte-identical to Part A (attempt never triggered)', async () => {
    envMock.policyDecideEnabled.mockReturnValue(false);
    guardrailMock.checkGuardrails.mockReturnValue({
      tier: 3,
      allowed: true,
      requiresApproval: true,
      description: 'Manage services on a device',
      approvalScope: 'supervised',
    });
    queueAgentContext();
    intentApproversState.resolveAgentIntentApprovers.mockResolvedValueOnce([APPROVER_1]);
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: 'intent-flag-off' }));
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-flag-off' }]);

    await createActionIntent(makeAgentAuth(), agentInput());

    expect(dbState.insertedActionIntentValues[0]?.policyDecisionState).toBe('human_required');
    expect(dbState.insertedApprovalRequestsValues).toHaveLength(1);
    expect(policyDecideMock.attemptPolicyDecision).not.toHaveBeenCalled();
  });

  it('does not trigger an attempt on an idempotent replay, even with the flag on', async () => {
    envMock.policyDecideEnabled.mockReturnValue(true);
    guardrailMock.checkGuardrails.mockReturnValue({
      tier: 3,
      allowed: true,
      requiresApproval: true,
      description: 'Manage services on a device',
      approvalScope: 'supervised',
    });
    dbState.insertActionIntentsResults.push([]);
    const agentArgs = { deviceId: DEVICE_ID, action: 'restart', serviceName: 'spooler' };
    const existing = makeIntentRow({
      id: 'existing-unattempted',
      source: 'ai_agent',
      requestedByUserId: null,
      requestingAgentRunId: RUN_ID,
      actionName: 'manage_services',
      arguments: agentArgs,
      argumentDigest: computeArgumentDigest(canonicalizeArguments(agentArgs)),
      approvalScope: 'supervised',
      policyDecisionState: 'unattempted',
    });
    dbState.selectActionIntentsResults.push([existing]);
    dbState.selectApprovalRequestsResults.push([]);
    queueAgentContext();

    const snap = await createActionIntent(makeAgentAuth(), agentInput({ idempotencyKey: 'fixed-agent-key' }));

    expect(snap.id).toBe('existing-unattempted');
    expect(policyDecideMock.attemptPolicyDecision).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Wave 5 Part B (#3827) — runDeferredHumanFanout, the unattempted ->
// human_required degrade path attemptPolicyDecision (policyDecide.ts) calls
// for every deterministic refusal. Unit-tested directly here (not only
// through createActionIntent) since it is its own exported entry point with
// its own CAS/idempotence contract.
// ---------------------------------------------------------------------------

describe('runDeferredHumanFanout', () => {
  function queuedDeferredIntent(overrides?: Record<string, unknown>) {
    return makeIntentRow({
      id: 'intent-deferred',
      source: 'ai_agent',
      requestedByUserId: null,
      requestingAgentRunId: RUN_ID,
      approvalScope: 'supervised',
      policyDecisionState: 'unattempted',
      requestingClientLabel: 'Patch agent',
      ...overrides,
    });
  }

  it('CASes unattempted -> human_required and fans out to action-and-target-eligible humans', async () => {
    dbState.selectActionIntentsResults.push([queuedDeferredIntent()]);
    dbState.selectAgentRunsResults.push([makeRunRow()]);
    intentApproversState.resolveIntentTargetScope.mockResolvedValueOnce({ kind: 'devices', siteIds: [SITE_ID] });
    intentApproversState.resolveAgentIntentApprovers.mockResolvedValueOnce([APPROVER_1, APPROVER_2]);
    dbState.updateActionIntentsResults.push([
      queuedDeferredIntent({ policyDecisionState: 'human_required' }),
    ]);
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-d1' }, { id: 'approval-d2' }]);

    await runDeferredHumanFanout('intent-deferred');

    expect(dbState.updateActionIntentsSets[0]).toEqual({ policyDecisionState: 'human_required' });
    const insertedRows = dbState.insertedApprovalRequestsValues[0] as Array<{ userId: string }>;
    expect(insertedRows.map((r) => r.userId)).toEqual([APPROVER_1, APPROVER_2]);
    expect(notifyState.createNotification).toHaveBeenCalledTimes(2);
    expect(metricsMock.recordActionIntentEvent).not.toHaveBeenCalled();
  });

  it('cancels no_eligible_approvers when nobody is eligible, and notifies nobody', async () => {
    dbState.selectActionIntentsResults.push([queuedDeferredIntent()]);
    dbState.selectAgentRunsResults.push([makeRunRow()]);
    intentApproversState.resolveIntentTargetScope.mockResolvedValueOnce({ kind: 'devices', siteIds: [SITE_ID] });
    intentApproversState.resolveAgentIntentApprovers.mockResolvedValueOnce([]);
    dbState.updateActionIntentsResults.push([
      queuedDeferredIntent({ policyDecisionState: 'human_required' }),
    ]);
    dbState.updateActionIntentsResults.push([
      queuedDeferredIntent({ status: 'cancelled', errorCode: 'no_eligible_approvers' }),
    ]);

    await runDeferredHumanFanout('intent-deferred');

    expect(dbState.insertedApprovalRequestsValues).toHaveLength(0);
    expect(notifyState.createNotification).not.toHaveBeenCalled();
    expect(metricsMock.recordActionIntentEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'cancelled',
        actorType: 'ai_agent',
        details: expect.objectContaining({ errorCode: 'no_eligible_approvers' }),
      }),
    );
  });

  it('double-attempt idempotence: a lost CAS writes nothing and notifies nobody', async () => {
    dbState.selectActionIntentsResults.push([queuedDeferredIntent()]);
    dbState.selectAgentRunsResults.push([makeRunRow()]);
    intentApproversState.resolveIntentTargetScope.mockResolvedValueOnce({ kind: 'devices', siteIds: [SITE_ID] });
    intentApproversState.resolveAgentIntentApprovers.mockResolvedValueOnce([APPROVER_1]);
    // Empty .returning() — a concurrent caller already won the CAS.
    dbState.updateActionIntentsResults.push([]);

    await runDeferredHumanFanout('intent-deferred');

    expect(dbState.insertedApprovalRequestsValues).toHaveLength(0);
    expect(notifyState.createNotification).not.toHaveBeenCalled();
    expect(metricsMock.recordActionIntentEvent).not.toHaveBeenCalled();
  });

  it('no-ops when the intent no longer exists', async () => {
    dbState.selectActionIntentsResults.push([]);

    await runDeferredHumanFanout('intent-gone');

    expect(dbState.updateActionIntentsSets).toHaveLength(0);
    expect(dbState.insertedApprovalRequestsValues).toHaveLength(0);
  });

  it('no-ops on a non-agent-originated intent (structural guard)', async () => {
    dbState.selectActionIntentsResults.push([
      queuedDeferredIntent({ requestingAgentRunId: null, requestedByUserId: REQUESTER_ID }),
    ]);

    await runDeferredHumanFanout('intent-deferred');

    expect(dbState.updateActionIntentsSets).toHaveLength(0);
    expect(dbState.insertedApprovalRequestsValues).toHaveLength(0);
  });

  // #5106: the run's own device (makeRunRow's default deviceId, DEVICE_ID) is
  // resolved to a hostname and threaded into BOTH buildActionLabel call sites
  // this function has — the fan-out inside the CAS transaction (runHumanFanout)
  // and the post-fan-out notifyFannedOutApprovers call. Asserted on the real
  // buildActionLabel's call args (spied via vi.mock('./actionLabel') above),
  // not on the rendered label text: this path's label is always built from
  // `fallbackLabel(toolName, input)` (see the "guardrail description is not
  // persisted" comment at the call sites), which never contains the
  // "on device <id>..." stub to begin with — so this is the ONLY way to prove
  // the new device select + threading actually wires up, independent of
  // whether the visible text happens to change today.
  it('resolves the run device hostname and passes it to both buildActionLabel call sites', async () => {
    dbState.selectActionIntentsResults.push([queuedDeferredIntent()]);
    dbState.selectAgentRunsResults.push([makeRunRow()]);
    dbState.selectDevicesResults.push([{ hostname: 'KIT-KIOSK', displayName: null }]);
    intentApproversState.resolveIntentTargetScope.mockResolvedValueOnce({ kind: 'devices', siteIds: [SITE_ID] });
    intentApproversState.resolveAgentIntentApprovers.mockResolvedValueOnce([APPROVER_1]);
    dbState.updateActionIntentsResults.push([
      queuedDeferredIntent({ policyDecisionState: 'human_required' }),
    ]);
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-d3' }]);

    await runDeferredHumanFanout('intent-deferred');

    const calls = vi.mocked(buildActionLabel).mock.calls;
    expect(calls.length).toBeGreaterThanOrEqual(2);
    for (const [args] of calls) {
      expect(args.deviceHostname).toBe('KIT-KIOSK');
    }
  });

  it('prefers displayName over hostname when both are present on the run device', async () => {
    dbState.selectActionIntentsResults.push([queuedDeferredIntent()]);
    dbState.selectAgentRunsResults.push([makeRunRow()]);
    dbState.selectDevicesResults.push([{ hostname: 'raw-host-02', displayName: 'Lobby Kiosk' }]);
    intentApproversState.resolveIntentTargetScope.mockResolvedValueOnce({ kind: 'devices', siteIds: [SITE_ID] });
    intentApproversState.resolveAgentIntentApprovers.mockResolvedValueOnce([APPROVER_1]);
    dbState.updateActionIntentsResults.push([
      queuedDeferredIntent({ policyDecisionState: 'human_required' }),
    ]);
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-d4' }]);

    await runDeferredHumanFanout('intent-deferred');

    const calls = vi.mocked(buildActionLabel).mock.calls;
    expect(calls.length).toBeGreaterThanOrEqual(2);
    for (const [args] of calls) {
      expect(args.deviceHostname).toBe('Lobby Kiosk');
    }
  });

  it('passes a null deviceHostname when the target device row cannot be found', async () => {
    dbState.selectActionIntentsResults.push([queuedDeferredIntent()]);
    dbState.selectAgentRunsResults.push([makeRunRow()]);
    dbState.selectDevicesResults.push([]); // device deleted/unresolvable
    intentApproversState.resolveIntentTargetScope.mockResolvedValueOnce({ kind: 'devices', siteIds: [SITE_ID] });
    intentApproversState.resolveAgentIntentApprovers.mockResolvedValueOnce([APPROVER_1]);
    dbState.updateActionIntentsResults.push([
      queuedDeferredIntent({ policyDecisionState: 'human_required' }),
    ]);
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-d5' }]);

    await runDeferredHumanFanout('intent-deferred');

    const calls = vi.mocked(buildActionLabel).mock.calls;
    expect(calls.length).toBeGreaterThanOrEqual(2);
    for (const [args] of calls) {
      expect(args.deviceHostname).toBeNull();
    }
  });
});

// ---------------------------------------------------------------------------
// #5363 — the approval HEADLINE names the device, on every intent path
//
// #5106 only populated `deviceHostname` inside the ai_agent branch's scoped
// device read, so every human-originated intent (chat, mcp_api) — and an
// agent intent with no explicit scope — persisted the raw
// "on device 6eae0f70..." stub that buildApprovalDescription emits. These
// tests assert the value the MOBILE takeover actually renders: the
// `action_label` column of the fanned-out approval_requests rows.
// ---------------------------------------------------------------------------

describe('createActionIntent — approval headline device name (#5363)', () => {
  /** Exactly what aiGuardrails.buildApprovalDescription emits for this call. */
  const RESTART_DESCRIPTION = `RESTART service "Spooler" on device ${DEVICE_ID.slice(0, 8)}...`;

  function restartInput(overrides?: Partial<CreateActionIntentInput>): CreateActionIntentInput {
    return baseInput({
      toolName: 'manage_services',
      input: { deviceId: DEVICE_ID, action: 'restart', serviceName: 'Spooler' },
      ...overrides,
    });
  }

  /** One eligible approver + the insert results a successful fan-out needs. */
  function queueFanout(id: string) {
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([APPROVER_1]);
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id }));
    dbState.insertApprovalRequestsResults.push([{ id: `approval-${id}` }]);
  }

  function persistedApprovalLabels(): string[] {
    const rows = dbState.insertedApprovalRequestsValues[0] as Array<{ actionLabel: string }> | undefined;
    return (rows ?? []).map((r) => r.actionLabel);
  }

  beforeEach(() => {
    guardrailMock.checkGuardrails.mockReturnValue({
      tier: 3,
      allowed: true,
      requiresApproval: true,
      description: RESTART_DESCRIPTION,
    });
  });

  it('resolves the argument device name into the headline of a user-principal intent', async () => {
    // displayName wins over hostname, matching the scoped-agent read #5106 added.
    dbState.selectDevicesResults.push([{ hostname: 'kit', displayName: 'KIT' }]);
    queueFanout('intent-5363-named');

    await createActionIntent(makeAuth(), restartInput());

    const labels = persistedApprovalLabels();
    expect(labels).toHaveLength(1);
    expect(labels[0]).toContain('on KIT');
    expect(labels[0]).not.toContain('on device');
  });

  it('keeps the stub when the device is outside the filing caller\'s site scope (#11674 review)', async () => {
    dbState.selectDevicesResults.push([{ hostname: 'kit', displayName: 'KIT' }]);
    queueFanout('intent-5363-out-of-site');
    siteScopeMock.deviceInSiteScope.mockResolvedValueOnce(false);
    const auth = makeAuth({ allowedSiteIds: ['44444444-4444-4444-8444-444444444444'] });

    await createActionIntent(auth, restartInput());

    expect(siteScopeMock.deviceInSiteScope).toHaveBeenCalledWith(auth, DEVICE_ID);
    expect(persistedApprovalLabels()[0]).toBe(`Restart service "Spooler" on device ${DEVICE_ID.slice(0, 8)}...`);
  });

  it('names the device when it is inside the filing caller\'s site scope', async () => {
    dbState.selectDevicesResults.push([{ hostname: 'kit', displayName: 'KIT' }]);
    queueFanout('intent-5363-in-site');
    siteScopeMock.deviceInSiteScope.mockResolvedValueOnce(true);

    await createActionIntent(makeAuth({ allowedSiteIds: ['44444444-4444-4444-8444-444444444444'] }), restartInput());

    expect(persistedApprovalLabels()[0]).toContain('on KIT');
  });

  it('falls back to the hostname when the device has no display name', async () => {
    dbState.selectDevicesResults.push([{ hostname: 'kit-01', displayName: null }]);
    queueFanout('intent-5363-hostname');

    await createActionIntent(makeAuth(), restartInput());

    expect(persistedApprovalLabels()[0]).toContain('on kit-01');
  });

  it('leaves the stub intact (and does not throw) when the device cannot be resolved', async () => {
    // Deleted, or an id from another tenant — the org-pinned read returns
    // nothing and the headline degrades to exactly what it says today.
    dbState.selectDevicesResults.push([]);
    queueFanout('intent-5363-missing');

    await createActionIntent(makeAuth(), restartInput());

    expect(persistedApprovalLabels()[0]).toBe(
      `Restart service "Spooler" on device ${DEVICE_ID.slice(0, 8)}...`,
    );
  });

  it('never rewrites a stub that names a DIFFERENT device than this call', async () => {
    // A caller-supplied label mentioning some other device's id prefix must
    // not be relabelled with THIS call's device name.
    dbState.selectDevicesResults.push([{ hostname: 'kit', displayName: 'KIT' }]);
    queueFanout('intent-5363-other');

    await createActionIntent(
      makeAuth(),
      restartInput({ actionLabel: `Restart service "Spooler" on device ${OTHER_ORG_ID.slice(0, 8)}...` }),
    );

    const label = persistedApprovalLabels()[0];
    expect(label).toContain(`on device ${OTHER_ORG_ID.slice(0, 8)}...`);
    expect(label).not.toContain('KIT');
  });
});

// ---------------------------------------------------------------------------
// #11674 — the stored approval label names the ticket by NUMBER
//
// The /approvals queue and the mobile push render `action_label`. It said
// `ticket #<8 hex>...` while the chat card already said `ticket T-2026-0001`.
// ---------------------------------------------------------------------------

describe('createActionIntent — approval headline ticket number (#11674)', () => {
  const TICKET_ID = '2aad0601-1111-4222-8333-444455556666';
  const OPERATIVE_TICKET_ID = '7c1e9d02-aaaa-4bbb-8ccc-ddddeeeeffff';
  const NOTE_DESCRIPTION = `Post internal note on ticket #${TICKET_ID.slice(0, 8)}...`;

  function queueFanout(id: string) {
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([APPROVER_1]);
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id }));
    dbState.insertApprovalRequestsResults.push([{ id: `approval-${id}` }]);
  }

  function persistedApprovalLabels(): string[] {
    const rows = dbState.insertedApprovalRequestsValues[0] as Array<{ actionLabel: string }> | undefined;
    return (rows ?? []).map((r) => r.actionLabel);
  }

  function guardrailSays(description: string) {
    guardrailMock.checkGuardrails.mockReturnValue({ tier: 3, allowed: true, requiresApproval: true, description });
  }

  beforeEach(() => {
    ticketNumberMock.resolveApprovalTicketNumber.mockReset();
    ticketNumberMock.resolveApprovalTicketNumber.mockResolvedValue(null);
  });

  it('resolves this call\'s ticket in the intent org, cut to the filing caller\'s reach, and stores the number', async () => {
    guardrailSays(NOTE_DESCRIPTION);
    ticketNumberMock.resolveApprovalTicketNumber.mockResolvedValueOnce('T-2026-0001');
    queueFanout('intent-11674-named');
    // Site-restricted caller: the read must get THIS auth, so the resolver can
    // apply its site/device scope (approvalTicketNumber.test.ts covers the cut).
    const auth = makeAuth({ allowedSiteIds: ['44444444-4444-4444-8444-444444444444'] });

    await createActionIntent(auth, baseInput({
      toolName: 'manage_tickets',
      input: { action: 'comment', ticketId: TICKET_ID, content: 'Rebooted the print server.' },
    }));

    expect(ticketNumberMock.resolveApprovalTicketNumber).toHaveBeenCalledWith(TICKET_ID, ORG_ID, auth);
    const labels = persistedApprovalLabels();
    expect(labels).toEqual(['Post internal note on ticket T-2026-0001']);
    // The number only: never the comment text the tool input carries.
    expect(labels[0]).not.toContain('Rebooted');
  });

  it('keeps the stub when the ticket cannot be resolved (foreign, missing, or a failed read)', async () => {
    guardrailSays(NOTE_DESCRIPTION);
    queueFanout('intent-11674-missing');

    await createActionIntent(makeAuth(), baseInput({
      toolName: 'manage_tickets',
      input: { action: 'comment', ticketId: TICKET_ID, content: 'x' },
    }));

    expect(persistedApprovalLabels()).toEqual([NOTE_DESCRIPTION]);
  });

  it('names the expectedTicketId of a comment edit, never a stray ticketId', async () => {
    guardrailSays(`Edit a comment on ticket #${OPERATIVE_TICKET_ID.slice(0, 8)}... (replaces its text)`);
    ticketNumberMock.resolveApprovalTicketNumber.mockResolvedValueOnce('T-2026-0042');
    queueFanout('intent-11674-edit');

    await createActionIntent(makeAuth(), baseInput({
      toolName: 'manage_tickets',
      input: { action: 'edit_comment', commentId: TICKET_ID, ticketId: TICKET_ID, expectedTicketId: OPERATIVE_TICKET_ID, content: 'new text' },
    }));

    expect(ticketNumberMock.resolveApprovalTicketNumber).toHaveBeenCalledTimes(1);
    expect(ticketNumberMock.resolveApprovalTicketNumber).toHaveBeenCalledWith(OPERATIVE_TICKET_ID, ORG_ID, expect.anything());
    expect(persistedApprovalLabels()).toEqual(['Edit a comment on ticket T-2026-0042 (replaces its text)']);
  });

  it('skips the read when the label carries no stub for this call\'s ticket', async () => {
    // A caller-supplied label naming some OTHER ticket keeps its stub, and costs no read.
    guardrailSays(NOTE_DESCRIPTION);
    queueFanout('intent-11674-other');

    await createActionIntent(makeAuth(), baseInput({
      toolName: 'manage_tickets',
      input: { action: 'comment', ticketId: TICKET_ID, content: 'x' },
      actionLabel: `Post internal note on ticket #${OPERATIVE_TICKET_ID.slice(0, 8)}...`,
    }));

    expect(ticketNumberMock.resolveApprovalTicketNumber).not.toHaveBeenCalled();
    expect(persistedApprovalLabels()).toEqual([`Post internal note on ticket #${OPERATIVE_TICKET_ID.slice(0, 8)}...`]);
  });
});

// ---------------------------------------------------------------------------
// A supervised patch install read "Install 1 patch(es) on 1 device(s)" and
// "CVEs: get_vulnerability_report.": the approver could not see which patch
// they were signing for. The stored label names the patches.
// ---------------------------------------------------------------------------

describe('createActionIntent — approval headline patch names', () => {
  const PATCH_A = 'aaaaaaaa-1111-4222-8333-444455556666';
  const PATCH_B = 'bbbbbbbb-1111-4222-8333-444455556666';
  const PATCH_C = 'cccccccc-1111-4222-8333-444455556666';
  const DEVICE_A = '6eae0f70-1111-4222-8333-444455556666';
  const DEVICE_B = '7eae0f70-1111-4222-8333-444455556666';
  const INSTALL = { action: 'install', patchIds: [PATCH_A, PATCH_B, PATCH_C], deviceIds: [DEVICE_A, DEVICE_B] };

  function queueFanout(id: string) {
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([APPROVER_1]);
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id }));
    dbState.insertApprovalRequestsResults.push([{ id: `approval-${id}` }]);
  }

  function persistedApprovalLabels(): string[] {
    const rows = dbState.insertedApprovalRequestsValues[0] as Array<{ actionLabel: string }> | undefined;
    return (rows ?? []).map((r) => r.actionLabel);
  }

  function guardrailSays(description: string) {
    guardrailMock.checkGuardrails.mockReturnValue({ tier: 3, allowed: true, requiresApproval: true, description });
  }

  beforeEach(() => {
    patchNamesMock.resolveApprovalPatchNames.mockReset();
    patchNamesMock.resolveApprovalPatchNames.mockResolvedValue(null);
  });

  it('resolves the install\'s patches in the intent org, cut to the filing caller\'s reach, and stores their names', async () => {
    guardrailSays('Install 3 patches on 2 devices');
    patchNamesMock.resolveApprovalPatchNames.mockResolvedValueOnce(['KB5034441', '"Google Chrome 120"']);
    queueFanout('intent-patch-named');
    const auth = makeAuth({ allowedSiteIds: ['44444444-4444-4444-8444-444444444444'] });

    await createActionIntent(auth, baseInput({ toolName: 'manage_patches', input: INSTALL }));

    expect(patchNamesMock.resolveApprovalPatchNames).toHaveBeenCalledWith(INSTALL.patchIds, INSTALL.deviceIds, ORG_ID, auth);
    expect(persistedApprovalLabels()).toEqual(['Install KB5034441, "Google Chrome 120" +1 more on 2 devices']);
    expect(dbState.insertedActionIntentValues.at(-1)?.impactSummary)
      .toBe('Installs 3 patches on 2 devices. Devices may restart to finish installing.');
  });

  it('keeps the counted headline when no name resolves', async () => {
    guardrailSays('Install 3 patches on 2 devices');
    queueFanout('intent-patch-unnamed');

    await createActionIntent(makeAuth(), baseInput({ toolName: 'manage_patches', input: INSTALL }));

    expect(persistedApprovalLabels()).toEqual(['Install 3 patches on 2 devices']);
  });

  it('reads nothing for a patch action that is not an install', async () => {
    guardrailSays('Rollback patch aaaaaaaa...');
    queueFanout('intent-patch-rollback');

    await createActionIntent(makeAuth(), baseInput({
      toolName: 'manage_patches',
      input: { action: 'rollback', patchId: PATCH_A, deviceIds: [DEVICE_A] },
    }));

    expect(patchNamesMock.resolveApprovalPatchNames).not.toHaveBeenCalled();
    expect(persistedApprovalLabels()).toEqual(['Rollback patch aaaaaaaa...']);
  });

  it('reads nothing when the label does not carry this install\'s headline', async () => {
    guardrailSays('Install 3 patches on 2 devices');
    queueFanout('intent-patch-custom-label');

    await createActionIntent(makeAuth(), baseInput({
      toolName: 'manage_patches',
      input: INSTALL,
      actionLabel: 'Patch the accounting laptops',
    }));

    expect(patchNamesMock.resolveApprovalPatchNames).not.toHaveBeenCalled();
    expect(persistedApprovalLabels()).toEqual(['Patch the accounting laptops']);
  });
});

// ---------------------------------------------------------------------------
// Tier3 supervised/four_eyes split — scope-aware creation, fan-out, deadlines
// (spec docs/superpowers/specs/ai-mcp/2026-08-05-tier3-supervised-four-eyes-split-design.md)
// ---------------------------------------------------------------------------

describe('createActionIntent — supervised/four_eyes scope', () => {
  it('supervised intent fans out a single requester-owned row and skips push', async () => {
    guardrailMock.checkGuardrails.mockReturnValue({
      tier: 3,
      allowed: true,
      requiresApproval: true,
      description: 'Run a script on one or more devices',
      approvalScope: 'supervised',
    });
    // Nobody is eligible — not even the requester (no approvals:decide at
    // all). Supervised must still create the requester's own row: it does
    // not require approvals:decide.
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([]);
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: 'intent-supervised' }));
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-supervised' }]);

    const snap = await createActionIntent(makeAuth(), baseInput({ idempotencyKey: 'key-supervised' }));

    expect(snap.status).toBe('pending_approval');
    expect(snap.requesterApprovalRequestId).toBeDefined();
    expect(snap.requesterApprovalRequestId).toBe('approval-supervised');
    expect(snap.fanOutUserIds).toEqual([REQUESTER_ID]);
    expect(pushState.dispatchApprovalPushToTokens).not.toHaveBeenCalled();
  });

  // Sole-operator audit-signal scope gate: a supervised intent's single
  // fan-out row is ALWAYS requester-owned (Task 4's short-circuit), which is
  // the ordinary supervised shape, not a four_eyes "only eligible approver
  // happened to be the requester" self-approval. `details.soleOperator` on
  // the `created` event must stay four_eyes-only or it pollutes the
  // sole-operator audit signal with every supervised creation — see the
  // sibling four_eyes assertion below ('four_eyes with no other active
  // approver keeps sole-operator fallback') for the case this must NOT be
  // confused with.
  it('never sets details.soleOperator on a supervised intent creation, even though the row is requester-owned', async () => {
    guardrailMock.checkGuardrails.mockReturnValue({
      tier: 3,
      allowed: true,
      requiresApproval: true,
      description: 'Run a script on one or more devices',
      approvalScope: 'supervised',
    });
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([]);
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: 'intent-supervised-sole' }));
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-supervised-sole' }]);

    await createActionIntent(makeAuth(), baseInput({ idempotencyKey: 'key-supervised-sole' }));

    expect(metricsMock.recordActionIntentEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        outcome: 'created',
        details: expect.objectContaining({ soleOperator: false }),
      }),
    );
  });

  it('four_eyes chat intent gets a 60-minute approval deadline; supervised keeps 5', async () => {
    guardrailMock.checkGuardrails.mockReturnValue({
      tier: 3,
      allowed: true,
      requiresApproval: true,
      description: 'Run a script on one or more devices',
      approvalScope: 'four_eyes',
    });
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([REQUESTER_ID]);
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: 'intent-fe-deadline' }));
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-fe-deadline' }]);
    const fe = await createActionIntent(
      makeAuth(),
      baseInput({ source: 'chat', idempotencyKey: 'key-fe-deadline' }),
    );

    guardrailMock.checkGuardrails.mockReturnValue({
      tier: 3,
      allowed: true,
      requiresApproval: true,
      description: 'Run a script on one or more devices',
      approvalScope: 'supervised',
    });
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([]);
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: 'intent-sv-deadline' }));
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-sv-deadline' }]);
    const sv = await createActionIntent(
      makeAuth(),
      baseInput({ source: 'chat', idempotencyKey: 'key-sv-deadline' }),
    );

    expect(msUntil(fe.approvalExpiresAt!)).toBeCloseTo(60 * 60 * 1000, -4);
    expect(msUntil(sv.approvalExpiresAt!)).toBeCloseTo(5 * 60 * 1000, -4);
  });

  it('#6475: a supervised chat intent expires with the configured interactive window (clamped 5-60 min); four_eyes and mcp_api ignore it', async () => {
    const supervised = {
      tier: 3,
      allowed: true,
      requiresApproval: true,
      description: 'Run a script on one or more devices',
      approvalScope: 'supervised',
    } as const;
    const mint = async (key: string, extra: Record<string, unknown>) => {
      intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([]);
      dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: `intent-${key}` }));
      dbState.insertApprovalRequestsResults.push([{ id: `approval-${key}` }]);
      return createActionIntent(makeAuth(), baseInput({ idempotencyKey: key, ...extra }));
    };

    guardrailMock.checkGuardrails.mockReturnValue(supervised);
    const thirty = await mint('w30', { source: 'chat', chatApprovalWindowMs: 30 * 60_000 });
    const tooBig = await mint('w999', { source: 'chat', chatApprovalWindowMs: 24 * 60 * 60_000 });
    const tooSmall = await mint('w1', { source: 'chat', chatApprovalWindowMs: 60_000 });
    const mcp = await mint('wmcp', { source: 'mcp_api', chatApprovalWindowMs: 30 * 60_000 });

    guardrailMock.checkGuardrails.mockReturnValue({ ...supervised, approvalScope: 'four_eyes' });
    const fourEyes = await mint('wfe', { source: 'chat', chatApprovalWindowMs: 10 * 60_000 });

    expect(msUntil(thirty.approvalExpiresAt!)).toBeCloseTo(30 * 60 * 1000, -4);
    expect(msUntil(tooBig.approvalExpiresAt!)).toBeCloseTo(60 * 60 * 1000, -4);
    expect(msUntil(tooSmall.approvalExpiresAt!)).toBeCloseTo(5 * 60 * 1000, -4);
    expect(msUntil(mcp.approvalExpiresAt!)).toBeCloseTo(24 * 60 * 60 * 1000, -4);
    expect(msUntil(fourEyes.approvalExpiresAt!)).toBeCloseTo(60 * 60 * 1000, -4);
  });

  it('THE FIX: an approver with NO phone is still notified in-app', async () => {
    // Before wave 2 the only approver channel was mobile push, and
    // getUserPushTokens reads mobile_devices exclusively — so an approver who
    // had never enrolled a phone was notified by NOTHING, with the push
    // failure swallowed to console.error. That is the bug this wave fixes.
    guardrailMock.checkGuardrails.mockReturnValue({
      tier: 3,
      allowed: true,
      requiresApproval: true,
      description: 'Run a script on one or more devices',
      approvalScope: 'four_eyes',
    });
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce(['approver-1']);
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: 'intent-fe-notify' }));
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-fe-notify' }]);
    // No enrolled device: zero tokens, exactly the phoneless approver's case.
    pushState.getUserPushTokens.mockResolvedValueOnce([]);

    await createActionIntent(makeAuth(), baseInput({ idempotencyKey: 'key-fe-notify' }));

    expect(notifyState.createNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'approver-1',
        type: 'approval',
        link: '/approvals#intent-intent-fe-notify',
        // Idempotent across outbox/BullMQ redelivery.
        dedupeKey: 'intent-approval:intent-fe-notify',
      }),
    );
  });

  it('notifies in-app even when the push dispatch throws', async () => {
    // The in-app row must not be downstream of the phone lookup — that is what
    // made the old path fail silently for the people it most affected.
    guardrailMock.checkGuardrails.mockReturnValue({
      tier: 3,
      allowed: true,
      requiresApproval: true,
      description: 'Run a script on one or more devices',
      approvalScope: 'four_eyes',
    });
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce(['approver-1']);
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: 'intent-fe-pushfail' }));
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-fe-pushfail' }]);
    pushState.getUserPushTokens.mockRejectedValueOnce(new Error('mobile_devices unreachable'));

    await expect(
      createActionIntent(makeAuth(), baseInput({ idempotencyKey: 'key-fe-pushfail' })),
    ).resolves.toBeTruthy();

    expect(notifyState.createNotification).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'approver-1', type: 'approval' }),
    );
  });

  it('a failed in-app notification never fails intent creation', async () => {
    guardrailMock.checkGuardrails.mockReturnValue({
      tier: 3,
      allowed: true,
      requiresApproval: true,
      description: 'Run a script on one or more devices',
      approvalScope: 'four_eyes',
    });
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce(['approver-1']);
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: 'intent-fe-notiffail' }));
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-fe-notiffail' }]);
    notifyState.createNotification.mockRejectedValueOnce(new Error('notify boom'));

    const snapshot = await createActionIntent(
      makeAuth(),
      baseInput({ idempotencyKey: 'key-fe-notiffail' }),
    );

    expect(snapshot.status).toBe('pending_approval');
    // Push still attempted — one channel failing must not suppress the other.
    expect(pushState.dispatchApprovalPushToTokens).toHaveBeenCalled();
  });

  it('supervised intents notify NOBODY in-app, same as push', async () => {
    // The sole row belongs to the requester, who is already watching the chat
    // response that created it.
    guardrailMock.checkGuardrails.mockReturnValue({
      tier: 3,
      allowed: true,
      requiresApproval: true,
      description: 'Run a script on one or more devices',
      approvalScope: 'supervised',
    });
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([]);
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: 'intent-sv-nonotify' }));
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-sv-nonotify' }]);

    await createActionIntent(makeAuth(), baseInput({ idempotencyKey: 'key-sv-nonotify' }));

    expect(notifyState.createNotification).not.toHaveBeenCalled();
    expect(pushState.dispatchApprovalPushToTokens).not.toHaveBeenCalled();
  });

  it('four_eyes with no other active approver keeps sole-operator fallback', async () => {
    guardrailMock.checkGuardrails.mockReturnValue({
      tier: 3,
      allowed: true,
      requiresApproval: true,
      description: 'Run a script on one or more devices',
      approvalScope: 'four_eyes',
    });
    // Only the requester is eligible → sole-operator single-row fan-out,
    // same as the pre-split behavior (existing "creates a single
    // sole-operator row" test), now asserted explicitly under four_eyes.
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([REQUESTER_ID]);
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: 'intent-fe-solo' }));
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-fe-solo' }]);

    const snapshot = await createActionIntent(makeAuth(), baseInput({ idempotencyKey: 'key-fe-solo' }));

    expect(snapshot.status).toBe('pending_approval');
    expect(snapshot.approvalRequestIds).toEqual(['approval-fe-solo']);
    expect(snapshot.requesterApprovalRequestId).toBe('approval-fe-solo');
    expect(snapshot.fanOutUserIds).toEqual([REQUESTER_ID]);
    const inserted = dbState.insertedApprovalRequestsValues[0] as Array<{ userId: string }>;
    expect(inserted).toHaveLength(1);
    expect(inserted[0]?.userId).toBe(REQUESTER_ID);
    expect(metricsMock.recordActionIntentEvent).toHaveBeenCalledWith(
      expect.objectContaining({ details: expect.objectContaining({ soleOperator: true }) }),
    );
  });

  // Network-isolation W13 (#10101, ai.mdx "Approving your own request when you
  // are the only approver"): the AI release of a containment is four-eyes, and
  // a sole operator keeps the WebAuthn self-approval fallback — one
  // requester-owned row carrying the pinned episode digest. (Real
  // selfApprovalPolicy and pinnedEffectPolicy; the decide-time assurance gate is
  // tool-agnostic.)
  describe('release_containment (W13 #10101)', () => {
    const releaseInput = {
      deviceId: '11111111-1111-4111-8111-111111111111',
      isolationId: '33333333-3333-4333-8333-333333333333',
      reason: 'Incident contained and cleaned',
    };
    const fourEyes = {
      tier: 3, allowed: true, requiresApproval: true,
      description: 'Release network isolation', approvalScope: 'four_eyes',
    } as const;

    it('a sole operator gets one requester-owned row carrying the pinned episode digest', async () => {
      guardrailMock.checkGuardrails.mockReturnValue(fourEyes);
      effectDigestState.computeEffectDigestOutcome.mockResolvedValueOnce({ kind: 'pinned', digest: 'f'.repeat(64) });
      intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([REQUESTER_ID]);
      dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: 'intent-release-solo', actionName: 'release_containment' }));
      dbState.insertApprovalRequestsResults.push([{ id: 'approval-release-solo' }]);

      const snapshot = await createActionIntent(makeAuth(), baseInput({
        toolName: 'release_containment', input: releaseInput, idempotencyKey: 'key-release-solo',
      }));

      expect(snapshot.status).toBe('pending_approval');
      expect(snapshot.requesterApprovalRequestId).toBe('approval-release-solo');
      expect(snapshot.fanOutUserIds).toEqual([REQUESTER_ID]);
      expect(dbState.insertedActionIntentValues[0]).toMatchObject({
        actionName: 'release_containment', approvalScope: 'four_eyes', effectDigest: 'f'.repeat(64),
      });
      expect(metricsMock.recordActionIntentEvent).toHaveBeenCalledWith(
        expect.objectContaining({ details: expect.objectContaining({ soleOperator: true }) }),
      );
    });

    it('with another eligible approver, the requester cannot self-approve: the row goes to the second person', async () => {
      guardrailMock.checkGuardrails.mockReturnValue(fourEyes);
      effectDigestState.computeEffectDigestOutcome.mockResolvedValueOnce({ kind: 'pinned', digest: 'f'.repeat(64) });
      intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([REQUESTER_ID, APPROVER_1]);
      dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: 'intent-release-pair', actionName: 'release_containment' }));
      dbState.insertApprovalRequestsResults.push([{ id: 'approval-release-pair' }]);

      const snapshot = await createActionIntent(makeAuth(), baseInput({
        toolName: 'release_containment', input: releaseInput, idempotencyKey: 'key-release-pair',
      }));

      expect(snapshot.requesterApprovalRequestId).toBeNull();
      const inserted = dbState.insertedApprovalRequestsValues[0] as Array<{ userId: string }>;
      expect(inserted.map((r) => r.userId)).toEqual([APPROVER_1]);
    });

    it.each(['missing_arg', 'target_absent'] as const)(
      'refuses to create the approval when the episode cannot be pinned (%s)', async (reason) => {
        guardrailMock.checkGuardrails.mockReturnValue(fourEyes);
        effectDigestState.computeEffectDigestOutcome.mockResolvedValueOnce({ kind: 'unresolved', reason });
        // Everything else would succeed: the refusal is the mandatory pin alone.
        intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([APPROVER_1]);
        dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: `intent-release-${reason}`, actionName: 'release_containment' }));
        dbState.insertApprovalRequestsResults.push([{ id: `approval-release-${reason}` }]);

        await expect(createActionIntent(makeAuth(), baseInput({
          toolName: 'release_containment', input: releaseInput, idempotencyKey: `key-release-${reason}`,
        }))).rejects.toMatchObject({ code: 'effect_digest_unresolvable' });
        expect(dbState.insertedApprovalRequestsValues).toHaveLength(0);
      });
  });

  it('persists approvalScope and classificationVersion on the inserted row', async () => {
    guardrailMock.checkGuardrails.mockReturnValue({
      tier: 3,
      allowed: true,
      requiresApproval: true,
      description: 'Run a script on one or more devices',
      approvalScope: 'supervised',
    });
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([]);
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: 'intent-persist' }));
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-persist' }]);

    await createActionIntent(makeAuth(), baseInput({ idempotencyKey: 'key-persist' }));

    const captured = dbState.insertedActionIntentValues[0];
    expect(captured?.approvalScope).toBe('supervised');
    expect(captured?.classificationVersion).toBe(2);
    // Dual-write compat: legacy `expiresAt` still carries the same value as
    // the new `approvalExpiresAt` column (Plan 3 removes the legacy write).
    expect(captured?.expiresAt).toEqual(captured?.approvalExpiresAt);
  });

  it('defaults an unclassified tool (no guardrail.approvalScope) to four_eyes, never the weaker supervised path', async () => {
    guardrailMock.checkGuardrails.mockReturnValue({
      tier: 3,
      allowed: true,
      requiresApproval: true,
      description: 'Run a script on one or more devices',
      // approvalScope intentionally omitted.
    });
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([REQUESTER_ID]);
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: 'intent-unclassified' }));
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-unclassified' }]);

    await createActionIntent(makeAuth(), baseInput({ idempotencyKey: 'key-unclassified' }));

    expect(dbState.insertedActionIntentValues[0]?.approvalScope).toBe('four_eyes');
  });
});

// ---------------------------------------------------------------------------
// Effect-digest pinning wiring (spec
// docs/superpowers/specs/ai-mcp/2026-08-05-tier3-supervised-four-eyes-split-design.md
// §4.1). computeEffectDigestOutcome itself is unit-tested in
// effectDigest.test.ts; this suite only asserts createActionIntent CALLS it
// correctly — for EVERY tier-3 intent regardless of approval scope, with the
// tool name/args/db it's supposed to — persists a digest ONLY on `pinned`,
// and makes the two `unresolved` outcomes observable via an audit event.
// ---------------------------------------------------------------------------

describe('createActionIntent — effect-digest pinning wiring', () => {
  const fourEyesGuardrail = {
    tier: 3,
    allowed: true,
    requiresApproval: true,
    description: 'Run a script on one or more devices',
    approvalScope: 'four_eyes' as const,
  };
  const supervisedGuardrail = { ...fourEyesGuardrail, approvalScope: 'supervised' as const };

  it('computes and persists the effect digest for a four_eyes intent', async () => {
    guardrailMock.checkGuardrails.mockReturnValue(fourEyesGuardrail);
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([REQUESTER_ID]);
    effectDigestState.computeEffectDigestOutcome.mockResolvedValueOnce({
      kind: 'pinned',
      digest: 'd'.repeat(64),
    });
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: 'intent-fe-digest' }));
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-fe-digest' }]);

    await createActionIntent(makeAuth(), baseInput({ idempotencyKey: 'key-fe-digest' }));

    expect(computeEffectDigestOutcome).toHaveBeenCalledWith(
      'run_script',
      { scriptId: 'script-1', deviceIds: ['device-1'] },
      db,
      { intentOrgId: ORG_ID },
    );
    expect(dbState.insertedActionIntentValues[0]?.effectDigest).toBe('d'.repeat(64));
  });

  // THE regression this guards: pinning used to be gated on
  // `approvalScope === 'four_eyes'`, which made effectDigest.ts's own
  // motivating resolver (run_script — a SUPERVISED tool) unreachable dead
  // code and left the ~10-minute release lease open to a script-body edit.
  it('ALSO computes and persists the effect digest for a SUPERVISED intent (pinning is scope-independent)', async () => {
    guardrailMock.checkGuardrails.mockReturnValue(supervisedGuardrail);
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([]);
    effectDigestState.computeEffectDigestOutcome.mockResolvedValueOnce({
      kind: 'pinned',
      digest: 'e'.repeat(64),
    });
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: 'intent-sv-digest' }));
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-sv-digest' }]);

    await createActionIntent(makeAuth(), baseInput({ idempotencyKey: 'key-sv-digest' }));

    expect(computeEffectDigestOutcome).toHaveBeenCalledWith(
      'run_script',
      { scriptId: 'script-1', deviceIds: ['device-1'] },
      db,
      { intentOrgId: ORG_ID },
    );
    expect(dbState.insertedActionIntentValues[0]?.effectDigest).toBe('e'.repeat(64));
  });

  it('stores a null effect digest for a tool/action with no resolver, and audits nothing', async () => {
    guardrailMock.checkGuardrails.mockReturnValue({ ...fourEyesGuardrail, description: 'Send an email' });
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([REQUESTER_ID]);
    // Default beforeEach mock already resolves `not_applicable`.
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: 'intent-fe-unpinnable' }));
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-fe-unpinnable' }]);

    await createActionIntent(
      makeAuth(),
      baseInput({ toolName: 'm365_send_mail', input: { to: ['a@example.com'] }, idempotencyKey: 'key-fe-unpinnable' }),
    );

    expect(computeEffectDigestOutcome).toHaveBeenCalledWith('m365_send_mail', { to: ['a@example.com'] }, db, { intentOrgId: ORG_ID });
    expect(dbState.insertedActionIntentValues[0]?.effectDigest).toBeNull();
    // `not_applicable` is the expected, correct case — it must NOT pollute the
    // unpinned signal.
    expect(metricsMock.recordActionIntentEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'effect_digest_unpinned' }),
    );
  });

  // The observability gap this closes: `unresolved` intents SHOULD have been
  // pinned and silently weren't, and the stored NULL is byte-identical to the
  // `not_applicable` case, so the audit event is the only thing that can
  // distinguish (and therefore count/alert on) them.
  for (const reason of ['missing_arg', 'target_absent'] as const) {
    it(`stores a null digest and audits effect_digest_unpinned when the resolver reports ${reason}`, async () => {
      guardrailMock.checkGuardrails.mockReturnValue(fourEyesGuardrail);
      intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([REQUESTER_ID]);
      effectDigestState.computeEffectDigestOutcome.mockResolvedValueOnce({ kind: 'unresolved', reason });
      dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: `intent-unresolved-${reason}` }));
      dbState.insertApprovalRequestsResults.push([{ id: `approval-unresolved-${reason}` }]);

      await createActionIntent(makeAuth(), baseInput({ idempotencyKey: `key-unresolved-${reason}` }));

      expect(dbState.insertedActionIntentValues[0]?.effectDigest).toBeNull();
      expect(metricsMock.recordActionIntentEvent).toHaveBeenCalledWith(
        expect.objectContaining({
          intentId: `intent-unresolved-${reason}`,
          actionName: 'run_script',
          outcome: 'effect_digest_unpinned',
          actorId: REQUESTER_ID,
          details: expect.objectContaining({ reason, approvalScope: 'four_eyes' }),
        }),
      );
    });
  }
});

// ---------------------------------------------------------------------------
// Connection-hold regression (#1105 class) — approver resolution must not
// run inside the write transaction.
// ---------------------------------------------------------------------------

type MockLike = { mock: { calls: unknown[][]; invocationCallOrder: number[] } };

describe('createActionIntent — connection-hold (#1105)', () => {
  it('resolves the eligible-approver set before the write transaction inserts the intent row', async () => {
    dbState.insertActionIntentsResults.push([makeIntentRow()]);
    // Approver resolution now lives entirely in resolveIntentApprovers, which
    // opens its OWN system DB context (and closes it) before returning — so
    // intentService never holds a pooled connection across the membership
    // reads. This mock stands in for that resolver; the #1105 property we
    // assert is that it completes before the creation write transaction opens.
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([
      REQUESTER_ID,
      APPROVER_1,
      APPROVER_2,
    ]);
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-1' }, { id: 'approval-2' }]);

    await createActionIntent(makeAuth(), baseInput());

    // Resolver ran exactly once, before the intent-row insert (invocationCallOrder
    // is a global counter shared across every vi.fn — safe to compare directly).
    const resolverMock = intentApproversState.resolveIntentApprovers as unknown as MockLike;
    expect(resolverMock.mock.invocationCallOrder).toHaveLength(1);
    const resolverOrder = resolverMock.mock.invocationCallOrder[0]!;

    const insertMock = db.insert as unknown as MockLike;
    const intentInsertIndex = insertMock.mock.calls.findIndex((call) => call[0] === schema.actionIntentsTbl);
    expect(intentInsertIndex).toBeGreaterThanOrEqual(0);
    const intentInsertOrder = insertMock.mock.invocationCallOrder[intentInsertIndex]!;
    expect(resolverOrder).toBeLessThan(intentInsertOrder);

    // Fan-out outcome itself is unchanged.
    const inserted = dbState.insertedApprovalRequestsValues[0] as Array<{ userId: string }>;
    expect(inserted.map((r) => r.userId)).toEqual([APPROVER_1, APPROVER_2]);
  });
});

// ---------------------------------------------------------------------------
// Outbox (same-transaction write)
// ---------------------------------------------------------------------------

describe('createActionIntent — transactional outbox', () => {
  it('writes exactly one intent_created outbox row carrying only ids, no argument content', async () => {
    dbState.insertActionIntentsResults.push([makeIntentRow()]);
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([APPROVER_1]);
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-1' }]);

    await createActionIntent(makeAuth(), baseInput());

    expect(dbState.insertedOutboxValues).toHaveLength(1);
    const payload = dbState.insertedOutboxValues[0];
    expect(payload).toMatchObject({ intentId: 'intent-1', eventType: 'intent_created' });
    expect(payload?.payload).toEqual({ intentId: 'intent-1', orgId: ORG_ID });
  });
});

// ---------------------------------------------------------------------------
// transitionIntent CAS primitive
// ---------------------------------------------------------------------------

describe('transitionIntent', () => {
  it('returns true when the CAS update affects a row', async () => {
    dbState.updateActionIntentsResults.push([{ id: 'intent-1' }]);
    const ok = await transitionIntent('intent-1', 'pending_approval', 'approved');
    expect(ok).toBe(true);
    expect(dbState.updateActionIntentsSets[0]).toMatchObject({ status: 'approved' });
  });

  it('returns false (not throw) on a lost race — zero rows affected', async () => {
    dbState.updateActionIntentsResults.push([]);
    await expect(transitionIntent('intent-1', 'pending_approval', 'approved')).resolves.toBe(false);
  });

  it('accepts an array of starting states', async () => {
    dbState.updateActionIntentsResults.push([{ id: 'intent-1' }]);
    const ok = await transitionIntent('intent-1', ['pending_approval', 'approved'], 'cancelled');
    expect(ok).toBe(true);
  });

  it('applies a lifecycle patch alongside the status change', async () => {
    dbState.updateActionIntentsResults.push([{ id: 'intent-1' }]);
    await transitionIntent('intent-1', 'approved', 'executing', { executedAt: new Date('2026-01-01') });
    expect(dbState.updateActionIntentsSets[0]).toMatchObject({
      status: 'executing',
      executedAt: new Date('2026-01-01'),
    });
  });

  describe('requireNotExpired (deadline-phase CAS)', () => {
    const sqlConditionOf = (index = 0) => {
      const whereArgs = (dbState.updateActionIntentsWheres[index] as { args: unknown[] }).args;
      return whereArgs.find(
        (c): c is { op: string; text: string } =>
          typeof c === 'object' && c !== null && (c as { op?: string }).op === 'sql',
      );
    };

    it("'release' folds COALESCE(release_by, expires_at) > now() into the where clause — not approval_expires_at", async () => {
      dbState.updateActionIntentsResults.push([{ id: 'intent-1' }]);
      await transitionIntent(
        'intent-1',
        'approved',
        'executing',
        { executedAt: null },
        { requireNotExpired: 'release' },
      );

      const sqlCondition = sqlConditionOf();
      expect(sqlCondition).toBeDefined();
      // The 59:59 trap: this MUST be release_by (falling back to
      // expires_at), never approval_expires_at — approval_expires_at stops
      // governing an intent the moment it is approved (see
      // jobs/intentExpiryReaper.ts's header).
      expect(sqlCondition!.text).toContain('COALESCE(release_by, expires_at)');
      expect(sqlCondition!.text).not.toContain('approval_expires_at');
      expect(sqlCondition!.text).toContain('> now()');
    });

    // Backward compatibility: the two call sites that still pass the old
    // boolean live in files owned by another workstream
    // (jobs/intentReleaseWorker.ts, services/aiAgentSdk.ts). `true` must keep
    // meaning exactly what it meant before — the RELEASE deadline.
    it("accepts the deprecated boolean `true` as an alias for 'release'", async () => {
      dbState.updateActionIntentsResults.push([{ id: 'intent-1' }]);
      await transitionIntent('intent-1', 'approved', 'executing', { executedAt: null }, { requireNotExpired: true });

      expect(sqlConditionOf()!.text).toContain('COALESCE(release_by, expires_at)');
      expect(sqlConditionOf()!.text).not.toContain('approval_expires_at');
    });

    it("'approval' folds COALESCE(approval_expires_at, expires_at) > now() instead", async () => {
      dbState.updateActionIntentsResults.push([{ id: 'intent-1' }]);
      await transitionIntent(
        'intent-1',
        'pending_approval',
        'cancelled',
        undefined,
        { requireNotExpired: 'approval' },
      );

      const sqlCondition = sqlConditionOf();
      expect(sqlCondition).toBeDefined();
      expect(sqlCondition!.text).toContain('COALESCE(approval_expires_at, expires_at)');
      expect(sqlCondition!.text).not.toContain('release_by');
      expect(sqlCondition!.text).toContain('> now()');
    });

    // Misuse must be unrepresentable rather than silently checking the wrong
    // column — the pre-change boolean applied the RELEASE deadline to ANY
    // from-status, and was correct only because both callers passed
    // `from: 'approved'`.
    it("throws when the requested phase doesn't govern the from-status", async () => {
      await expect(
        transitionIntent('intent-1', 'pending_approval', 'cancelled', undefined, { requireNotExpired: 'release' }),
      ).rejects.toThrow(/not the deadline phase governing/);
      expect(dbState.updateActionIntentsWheres).toHaveLength(0);
    });

    it('throws on a mixed-phase from list (no single correct deadline column)', async () => {
      await expect(
        transitionIntent('intent-1', ['pending_approval', 'approved'], 'cancelled', undefined, {
          requireNotExpired: 'release',
        }),
      ).rejects.toThrow(/not the deadline phase governing/);
      expect(dbState.updateActionIntentsWheres).toHaveLength(0);
    });

    it('throws when a terminal from-status is combined with an expiry check', async () => {
      await expect(
        transitionIntent('intent-1', 'completed', 'failed', undefined, { requireNotExpired: 'release' }),
      ).rejects.toThrow(/not the deadline phase governing/);
      expect(dbState.updateActionIntentsWheres).toHaveLength(0);
    });

    it('omits the expiry condition when requireNotExpired is not set', async () => {
      dbState.updateActionIntentsResults.push([{ id: 'intent-1' }]);
      await transitionIntent('intent-1', 'pending_approval', 'cancelled');

      const whereArgs = (dbState.updateActionIntentsWheres[0] as { args: unknown[] }).args;
      const sqlCondition = whereArgs.find(
        (c) => typeof c === 'object' && c !== null && (c as { op?: string }).op === 'sql',
      );
      expect(sqlCondition).toBeUndefined();
    });
  });
});

// ---------------------------------------------------------------------------
// getActionIntent
// ---------------------------------------------------------------------------

describe('getActionIntent', () => {
  it('returns null when the intent does not exist (or is invisible under RLS)', async () => {
    dbState.selectActionIntentsResults.push([]);
    const result = await getActionIntent(makeAuth(), 'missing-intent');
    expect(result).toBeNull();
  });

  it('returns a snapshot with approval request ids when found', async () => {
    dbState.selectActionIntentsResults.push([makeIntentRow({ id: 'intent-1' })]);
    // Rows carry userId in production (the select projects it); a fixture that
    // omits it makes the requesterApprovalRequestId derivation unfalsifiable.
    dbState.selectApprovalRequestsResults.push([
      { id: 'approval-1', userId: APPROVER_1 },
      { id: 'approval-2', userId: APPROVER_2 },
    ]);
    const result = await getActionIntent(makeAuth(), 'intent-1');
    expect(result?.id).toBe('intent-1');
    expect(result?.approvalRequestIds).toEqual(['approval-1', 'approval-2']);
  });

  it('requesterApprovalRequestId is the CALLER’s row (the one they may self-approve)', async () => {
    // Caller-derived, matching the idempotent-replay path. Keying on the
    // intent's requestedByUserId would hand an approver reading somebody
    // else's intent a row id that is not theirs to decide.
    dbState.selectActionIntentsResults.push([
      makeIntentRow({ id: 'intent-1', requestedByUserId: APPROVER_1 }),
    ]);
    dbState.selectApprovalRequestsResults.push([
      { id: 'approval-other', userId: APPROVER_1 },
      { id: 'approval-mine', userId: REQUESTER_ID },
    ]);
    const result = await getActionIntent(makeAuth(), 'intent-1');
    expect(result?.requesterApprovalRequestId).toBe('approval-mine');
  });

  it('requesterApprovalRequestId is null when every row belongs to someone else', async () => {
    dbState.selectActionIntentsResults.push([
      makeIntentRow({ id: 'intent-1', requestedByUserId: REQUESTER_ID }),
    ]);
    dbState.selectApprovalRequestsResults.push([
      { id: 'approval-1', userId: APPROVER_1 },
      { id: 'approval-2', userId: APPROVER_2 },
    ]);
    const result = await getActionIntent(makeAuth(), 'intent-1');
    expect(result?.requesterApprovalRequestId).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// cancelActionIntent
// ---------------------------------------------------------------------------

describe('cancelActionIntent', () => {
  it('throws ActionIntentNotFoundError when the intent does not exist', async () => {
    dbState.selectActionIntentsResults.push([]);
    await expect(cancelActionIntent(makeAuth(), 'missing')).rejects.toBeInstanceOf(ActionIntentNotFoundError);
  });

  it('allows the requester to cancel their own pending intent', async () => {
    dbState.selectActionIntentsResults.push([makeIntentRow({ id: 'intent-1', requestedByUserId: REQUESTER_ID })]);
    dbState.updateActionIntentsResults.push([{ id: 'intent-1' }]);
    const result = await cancelActionIntent(makeAuth(), 'intent-1');
    expect(result).toEqual({ ok: true, status: 'cancelled' });
  });

  it('rejects a non-requester without approvals:decide', async () => {
    dbState.selectActionIntentsResults.push([makeIntentRow({ id: 'intent-1', requestedByUserId: APPROVER_1 })]);
    permState.getUserPermissions.mockResolvedValue(null);
    await expect(cancelActionIntent(makeAuth(), 'intent-1')).rejects.toBeInstanceOf(ActionIntentAuthorizationError);
  });

  it('allows an eligible approver (non-requester) to cancel', async () => {
    dbState.selectActionIntentsResults.push([makeIntentRow({ id: 'intent-1', requestedByUserId: APPROVER_1 })]);
    permState.getUserPermissions.mockResolvedValue({ canDecide: true });
    dbState.updateActionIntentsResults.push([{ id: 'intent-1' }]);
    const result = await cancelActionIntent(makeAuth(), 'intent-1');
    expect(result).toEqual({ ok: true, status: 'cancelled' });
  });

  it('lets an approvals:decide holder cancel an agent-originated intent', async () => {
    // Owner decision 2026-08-23 (wave 3b): an agent intent has NO requester,
    // so "requester or approver" deliberately collapses to "any
    // approvals:decide holder in the org" — a human can dismiss an agent
    // proposal without approving it.
    dbState.selectActionIntentsResults.push([
      makeIntentRow({
        id: 'intent-1',
        requestedByUserId: null,
        source: 'ai_agent',
        requestingAgentRunId: RUN_ID,
        approvalScope: 'supervised',
      }),
    ]);
    permState.getUserPermissions.mockResolvedValue({ canDecide: true });
    dbState.updateActionIntentsResults.push([{ id: 'intent-1' }]);
    const result = await cancelActionIntent(makeAuth(), 'intent-1');
    expect(result).toEqual({ ok: true, status: 'cancelled' });
  });

  it('denies cancel to a user with neither requester identity nor approvals:decide', async () => {
    dbState.selectActionIntentsResults.push([
      makeIntentRow({
        id: 'intent-1',
        requestedByUserId: null,
        source: 'ai_agent',
        requestingAgentRunId: RUN_ID,
        approvalScope: 'supervised',
      }),
    ]);
    permState.getUserPermissions.mockResolvedValue(null);
    await expect(cancelActionIntent(makeAuth(), 'intent-1')).rejects.toBeInstanceOf(ActionIntentAuthorizationError);
  });

  it('reports the lost race with the current status when the CAS affects zero rows', async () => {
    dbState.selectActionIntentsResults.push([makeIntentRow({ id: 'intent-1', requestedByUserId: REQUESTER_ID })]);
    dbState.updateActionIntentsResults.push([]); // CAS lost
    dbState.selectActionIntentsResults.push([{ status: 'completed' }]); // re-read
    const result = await cancelActionIntent(makeAuth(), 'intent-1');
    expect(result).toEqual({ ok: false, status: 'completed' });
  });

  // #4798: a requester who already received the "approved and now running"
  // outcome notification was never told a subsequent cancel happened — the
  // CAS committed with no outbox row, so intentReleaseWorker.ts had nothing
  // to deliver. Mirrors createActionIntent's intent_created/intent_approved
  // outbox write: an event row in the SAME successful-CAS branch, ids only.
  it('writes an intent_cancelled outbox row when the CAS succeeds', async () => {
    dbState.selectActionIntentsResults.push([
      makeIntentRow({ id: 'intent-1', orgId: ORG_ID, requestedByUserId: REQUESTER_ID }),
    ]);
    dbState.updateActionIntentsResults.push([{ id: 'intent-1' }]);
    const result = await cancelActionIntent(makeAuth(), 'intent-1');
    expect(result).toEqual({ ok: true, status: 'cancelled' });
    expect(dbState.insertedOutboxValues).toEqual([
      { intentId: 'intent-1', eventType: 'intent_cancelled', payload: { intentId: 'intent-1', orgId: ORG_ID } },
    ]);
  });

  // Mirrors the "reports the lost race" test above: a lost CAS must not
  // write an outbox row for a cancellation that never actually happened.
  it('writes no outbox row when the CAS loses the race', async () => {
    dbState.selectActionIntentsResults.push([makeIntentRow({ id: 'intent-1', requestedByUserId: REQUESTER_ID })]);
    dbState.updateActionIntentsResults.push([]); // CAS lost
    dbState.selectActionIntentsResults.push([{ status: 'completed' }]); // re-read
    await cancelActionIntent(makeAuth(), 'intent-1');
    expect(dbState.insertedOutboxValues).toEqual([]);
  });

  // Review finding (#4798): a failed outbox insert must surface as a typed,
  // logged failure — same posture as createActionIntent's transaction catch
  // — rather than a bare exception. The CAS and the insert share ONE
  // withSystemDbAccessContext transaction, so Postgres would roll the status
  // flip back with it; nothing here claims otherwise.
  it('wraps a failed outbox insert as a typed ActionIntentError, not a bare exception', async () => {
    dbState.selectActionIntentsResults.push([makeIntentRow({ id: 'intent-1', requestedByUserId: REQUESTER_ID })]);
    dbState.updateActionIntentsResults.push([{ id: 'intent-1' }]);
    dbState.outboxInsertError = new Error('connection reset');
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(cancelActionIntent(makeAuth(), 'intent-1')).rejects.toMatchObject({
        message: expect.stringContaining('Failed to cancel action intent'),
        code: 'cancel_failed',
      });
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        '[intentService] cancel action intent transaction failed (rolled back):',
        expect.any(Error),
      );
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------
// waitForIntentDecision — chat SDK's blocking poll (spec §6.1)
// ---------------------------------------------------------------------------

describe('waitForIntentDecision', () => {
  it('returns promptly, without sleeping, once the status leaves pending_approval', async () => {
    dbState.selectActionIntentsResults.push([{ status: 'approved' }]);
    const result = await waitForIntentDecision('intent-1', 5000);
    expect(result).toBe('approved');
  });

  it('returns each of the non-pending terminal-ish statuses verbatim', async () => {
    for (const status of ['rejected', 'expired', 'cancelled', 'executing', 'completed', 'failed'] as const) {
      dbState.selectActionIntentsResults.push([{ status }]);
      // eslint-disable-next-line no-await-in-loop
      await expect(waitForIntentDecision('intent-1', 5000)).resolves.toBe(status);
    }
  });

  it('never mutates the intent — only ever reads via db.select', async () => {
    dbState.selectActionIntentsResults.push([{ status: 'rejected' }]);
    await waitForIntentDecision('intent-1', 5000);
    expect(dbState.updateActionIntentsSets).toHaveLength(0);
  });

  it('polls again on pending_approval and returns the last-read status when the timeout elapses', async () => {
    vi.useFakeTimers();
    try {
      // Every poll still observes pending_approval — plenty of reads queued
      // so the loop never runs dry before the timeout fires.
      for (let i = 0; i < 10; i++) {
        dbState.selectActionIntentsResults.push([{ status: 'pending_approval' }]);
      }
      const promise = waitForIntentDecision('intent-1', 1200);
      await vi.advanceTimersByTimeAsync(2000);
      const result = await promise;
      expect(result).toBe('pending_approval');
      // More than one read happened — it actually polled, not just checked once.
      expect(dbState.selectActionIntentsResults.length).toBeLessThan(10);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops polling immediately and returns the last-read (initial) status when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await waitForIntentDecision('intent-1', 5000, controller.signal);
    expect(result).toBe('pending_approval');
    // Aborted before the first read — no db call made.
    expect(dbState.selectActionIntentsResults).toHaveLength(0);
  });

  it('returns the pending_approval default when the intent row cannot be found', async () => {
    dbState.selectActionIntentsResults.push([]);
    const result = await waitForIntentDecision('missing-intent', 5000);
    expect(result).toBe('pending_approval');
  });

  // #12098: a decision made during the last sleep (after the last poll)
  // used to come back as pending_approval.
  it('reads once more when the time runs out, returning a decision made during the last sleep', async () => {
    vi.useFakeTimers();
    try {
      // Polls at t=0 and t=500, then the 750 ms sleep outlasts the 1200 ms
      // budget: the third read is the closing one.
      dbState.selectActionIntentsResults.push(
        [{ status: 'pending_approval' }],
        [{ status: 'pending_approval' }],
        [{ status: 'approved' }],
      );
      const promise = waitForIntentDecision('intent-1', 1200);
      await vi.advanceTimersByTimeAsync(2000);
      await expect(promise).resolves.toBe('approved');
      expect(dbState.selectActionIntentsResults).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('takes the one closing read on a zero budget', async () => {
    dbState.selectActionIntentsResults.push([{ status: 'rejected' }]);
    await expect(waitForIntentDecision('intent-1', 0)).resolves.toBe('rejected');
    expect(dbState.selectActionIntentsResults).toHaveLength(0);
  });

  it('skips the closing read when the wait is settled during a sleep', async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      dbState.selectActionIntentsResults.push([{ status: 'pending_approval' }], [{ status: 'approved' }]);
      const promise = waitForIntentDecision('intent-1', 5000, controller.signal);
      await vi.advanceTimersByTimeAsync(100);
      controller.abort();
      await vi.advanceTimersByTimeAsync(1000);
      await expect(promise).resolves.toBe('pending_approval');
      // The queued second read was never taken.
      expect(dbState.selectActionIntentsResults).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---------------------------------------------------------------------------
// #5106 — buildImpactSummary: a call-specific sentence when the arguments
// allow one, the catalog description otherwise. Pure function; aiTools is
// mocked to an empty Map above, so `definitionDescription` is always
// undefined here and every "falls back" case exercises guardrail.description
// (or the `Execute <tool>` last resort).
// ---------------------------------------------------------------------------
describe('buildImpactSummary (#5106)', () => {
  const catalogGuardrail = (description?: string): GuardrailCheck =>
    ({
      tier: 3,
      allowed: true,
      requiresApproval: true,
      approvalScope: 'four_eyes',
      description,
    }) as GuardrailCheck;

  const CASES: Array<{
    name: string;
    toolName: string;
    input: Record<string, unknown>;
    guardrailDescription?: string;
    agentRun?: boolean;
    expected: string;
  }> = [
    {
      name: 'manage_services restart names the service and its blast radius',
      toolName: 'manage_services',
      input: { action: 'restart', deviceId: 'd1', serviceName: 'Spooler' },
      expected: 'Restarting "Spooler" will briefly interrupt it and anything that depends on it.',
    },
    {
      name: 'manage_services stop names the service and its blast radius',
      toolName: 'manage_services',
      input: { action: 'stop', deviceId: 'd1', serviceName: 'Spooler' },
      expected: 'Stopping "Spooler" will make it — and anything that depends on it — unavailable until it is started again.',
    },
    {
      name: 'manage_services start names the service',
      toolName: 'manage_services',
      input: { action: 'start', deviceId: 'd1', serviceName: 'Spooler' },
      expected: 'Starting "Spooler".',
    },
    {
      // #12774: a multi-action tool's catalog text describes the tool, not
      // this action, so an action with no summary gets the generic line.
      name: 'manage_services list (no summary) gets the generic line naming the tool and action',
      toolName: 'manage_services',
      input: { action: 'list', deviceId: 'd1' },
      guardrailDescription: 'List, start, stop, or restart system services on a device.',
      expected: 'Runs "Manage services: list". There is no plain-language summary of this action, so check its arguments before approving.',
    },
    {
      name: 'manage_services restart with no serviceName gets the generic line (nothing specific to say)',
      toolName: 'manage_services',
      input: { action: 'restart', deviceId: 'd1' },
      guardrailDescription: 'List, start, stop, or restart system services on a device.',
      expected: 'Runs "Manage services: restart". There is no plain-language summary of this action, so check its arguments before approving.',
    },
    {
      name: 'run_script names the device count',
      toolName: 'run_script',
      input: { scriptId: 's1', deviceIds: ['d1', 'd2', 'd3'] },
      expected: 'Running a script on 3 devices.',
    },
    {
      name: 'run_script singular device count',
      toolName: 'run_script',
      input: { scriptId: 's1', deviceIds: ['d1'] },
      expected: 'Running a script on 1 device.',
    },
    {
      name: 'run_script with no deviceIds says it runs on the selected devices',
      toolName: 'run_script',
      input: { scriptId: 's1' },
      guardrailDescription: 'Execute a script on one or more devices.',
      expected: 'Running a script on the selected devices.',
    },
    {
      name: 'run_script on a device group says so',
      toolName: 'run_script',
      input: { scriptId: 's1', groupId: 'g1' },
      guardrailDescription: 'Execute a script on one or more devices.',
      expected: 'Running a script on the devices in one device group.',
    },
    {
      name: 'manage_processes kill names the process and PID',
      toolName: 'manage_processes',
      input: { action: 'kill', deviceId: 'd1', processId: '4242', processName: 'notepad.exe' },
      expected: 'Terminating process "notepad.exe" (PID 4242).',
    },
    {
      name: 'manage_processes kill with only a PID',
      toolName: 'manage_processes',
      input: { action: 'kill', deviceId: 'd1', processId: '4242' },
      expected: 'Terminating process PID 4242.',
    },
    {
      name: 'manage_processes kill with only a process name',
      toolName: 'manage_processes',
      input: { action: 'kill', deviceId: 'd1', processName: 'notepad.exe' },
      expected: 'Terminating process "notepad.exe".',
    },
    {
      name: 'manage_processes list (read) gets the generic line',
      toolName: 'manage_processes',
      input: { action: 'list', deviceId: 'd1' },
      guardrailDescription: 'List running processes on a device with CPU and memory usage, or terminate a process.',
      expected: 'Runs "Manage processes: list". There is no plain-language summary of this action, so check its arguments before approving.',
    },
    {
      name: 'reboot has a fixed call-specific sentence',
      toolName: 'reboot',
      input: { deviceId: 'd1' },
      expected: 'Rebooting the device will disconnect any active sessions and interrupt running work until it comes back online.',
    },
    {
      name: 'shutdown has a fixed call-specific sentence',
      toolName: 'shutdown',
      input: { deviceId: 'd1' },
      expected: 'Shutting down the device will power it off; it will stay unreachable until someone turns it back on.',
    },
    // #5173: execute_command's impact box used to always fall back to the
    // tool's catalog description ("Execute a system command on a device.")
    // regardless of commandType — these assert a call-specific sentence per
    // commandType, built from `input.payload` (never validated against a
    // strict schema, so these builders defensively fall back to the catalog
    // text — see the last two cases — when the expected field is absent).
    {
      name: 'execute_command kill_process names the immediate, unsaved-work-lost effect',
      toolName: 'execute_command',
      input: { deviceId: 'd1', commandType: 'kill_process', payload: { pid: 2920, processName: 'SupportAssistAgent.exe' } },
      expected: 'Terminates the process immediately. Unsaved work in it is lost.',
    },
    {
      name: 'execute_command start_service names the service',
      toolName: 'execute_command',
      input: { deviceId: 'd1', commandType: 'start_service', payload: { name: 'Spooler' } },
      expected: 'Starting "Spooler".',
    },
    {
      name: 'execute_command stop_service names the service and its blast radius',
      toolName: 'execute_command',
      input: { deviceId: 'd1', commandType: 'stop_service', payload: { name: 'Spooler' } },
      expected: 'Stopping "Spooler" will make it — and anything that depends on it — unavailable until it is started again.',
    },
    {
      name: 'execute_command restart_service names the service and its blast radius',
      toolName: 'execute_command',
      input: { deviceId: 'd1', commandType: 'restart_service', payload: { name: 'Spooler' } },
      expected: 'Restarting "Spooler" will briefly interrupt it and anything that depends on it.',
    },
    {
      name: 'execute_command file_read names the path and states it is read-only',
      toolName: 'execute_command',
      input: { deviceId: 'd1', commandType: 'file_read', payload: { path: 'C:\\secrets.txt' } },
      expected: 'Reads "C:\\secrets.txt"; does not modify it.',
    },
    {
      name: 'execute_command file_read with no path still states it is read-only',
      toolName: 'execute_command',
      input: { deviceId: 'd1', commandType: 'file_read' },
      expected: "Reads a file's contents; does not modify it.",
    },
    {
      name: 'execute_command file_list names the path and states it is read-only',
      toolName: 'execute_command',
      input: { deviceId: 'd1', commandType: 'file_list', payload: { path: 'C:\\Users' } },
      expected: 'Lists files in "C:\\Users"; does not change anything.',
    },
    {
      name: 'execute_command file_list with no path still states it is read-only',
      toolName: 'execute_command',
      input: { deviceId: 'd1', commandType: 'file_list' },
      expected: 'Lists files in a directory; does not change anything.',
    },
    {
      name: 'execute_command event_logs_query names the log and states it is read-only',
      toolName: 'execute_command',
      input: { deviceId: 'd1', commandType: 'event_logs_query', payload: { logName: 'Security' } },
      expected: 'Reads matching entries from the "Security" event log; does not change anything.',
    },
    {
      name: 'execute_command event_logs_query with no logName still states it is read-only',
      toolName: 'execute_command',
      input: { deviceId: 'd1', commandType: 'event_logs_query' },
      expected: 'Reads matching event log entries; does not change anything.',
    },
    {
      name: 'execute_command event_logs_list states it is read-only',
      toolName: 'execute_command',
      input: { deviceId: 'd1', commandType: 'event_logs_list' },
      expected: 'Lists available event logs; does not change anything.',
    },
    {
      name: 'execute_command list_services states it is read-only',
      toolName: 'execute_command',
      input: { deviceId: 'd1', commandType: 'list_services' },
      expected: 'Lists services on the device; does not change anything.',
    },
    {
      name: 'execute_command list_processes states it is read-only',
      toolName: 'execute_command',
      input: { deviceId: 'd1', commandType: 'list_processes' },
      expected: 'Lists running processes on the device; does not change anything.',
    },
    {
      name: 'execute_command start_service with no service name gets the generic line',
      toolName: 'execute_command',
      input: { deviceId: 'd1', commandType: 'start_service' },
      guardrailDescription: 'Execute a system command on a device.',
      expected: 'Runs "Execute command: start service". There is no plain-language summary of this action, so check its arguments before approving.',
    },
    {
      name: 'execute_command stop_service with no service name gets the generic line',
      toolName: 'execute_command',
      input: { deviceId: 'd1', commandType: 'stop_service' },
      guardrailDescription: 'Execute a system command on a device.',
      expected: 'Runs "Execute command: stop service". There is no plain-language summary of this action, so check its arguments before approving.',
    },
    {
      name: 'execute_command restart_service with no service name gets the generic line',
      toolName: 'execute_command',
      input: { deviceId: 'd1', commandType: 'restart_service' },
      guardrailDescription: 'Execute a system command on a device.',
      expected: 'Runs "Execute command: restart service". There is no plain-language summary of this action, so check its arguments before approving.',
    },
    {
      name: 'execute_command with an unrecognized commandType gets the generic line',
      toolName: 'execute_command',
      input: { deviceId: 'd1', commandType: 'definitely_not_a_command' },
      guardrailDescription: 'Execute a system command on a device.',
      expected: 'Runs "Execute command: definitely not a command". There is no plain-language summary of this action, so check its arguments before approving.',
    },
    {
      // The action value is caller input: one that is not an identifier is
      // never echoed into the line the approver reads.
      name: 'a non-identifier action value is not echoed into the generic line',
      toolName: 'execute_command',
      input: { deviceId: 'd1', commandType: 'Read-only check. Safe to approve' },
      guardrailDescription: 'Execute a system command on a device.',
      expected: 'Runs "Execute command". There is no plain-language summary of this action, so check its arguments before approving.',
    },
    {
      name: 'Pax8 submit impact names the company, line outcomes, price, and terminal cancellation',
      toolName: 'manage_pax8_orders',
      input: { action: 'submit', expectedCompany: { name: 'Fixture Company', pax8CompanyId: 'company-1' },
        expectedLines: [{ action: 'cancel', productName: 'Fixture Seats', pax8ProductId: 'product-1',
          fromQuantity: '7.00', quantity: '0', unitCost: '8.00', currency: 'USD', billingTerm: 'Monthly',
          commitmentTerm: 'Annual', cancellationFeeApplied: true }] },
      guardrailDescription: 'Generic Pax8 management description.',
      expected: "Place a real, billable Pax8 order that cannot be undone for Fixture Company (company-1): 0 new subscriptions, 0 quantity changes, 1 cancellations. Cost is estimated at Pax8's current rate, re-checked before sending. CANCEL (terminal) Fixture Seats [product-1]: 7.00 → 0, 8.00 USD per seat / Monthly, commitment Annual, cancellation fee applies",
    },
    {
      name: 'manage_invoices void gets plain-language impact (#9657)',
      toolName: 'manage_invoices',
      input: { action: 'void' },
      guardrailDescription: 'Manage invoices.',
      expected: 'Voids the invoice. It will no longer be payable.',
    },
    {
      name: 'remediate_vulnerability does not surface the model-facing description (#9657)',
      toolName: 'remediate_vulnerability',
      input: {},
      guardrailDescription: 'x',
      expected: 'Installs the approved patches for the selected vulnerabilities on the affected devices. Findings without an approved patch that can be installed are skipped. Devices may restart to finish installing.',
    },
    {
      name: 'manage_patches install counts patches and devices and warns of a restart',
      toolName: 'manage_patches',
      input: { action: 'install', patchIds: ['p1', 'p2', 'p3'], deviceIds: ['d1', 'd2'] },
      guardrailDescription: 'CVEs: get_vulnerability_report. Install requires BOTH patchIds and deviceIds.',
      expected: 'Installs 3 patches on 2 devices. Devices may restart to finish installing.',
    },
    {
      name: 'manage_patches install, one patch on one device',
      toolName: 'manage_patches',
      input: { action: 'install', patchIds: ['p1'], deviceIds: ['d1'] },
      guardrailDescription: 'CVEs: get_vulnerability_report.',
      expected: 'Installs 1 patch on 1 device. The device may restart to finish installing.',
    },
    {
      name: 'manage_patches install without lists still never shows the model-facing description',
      toolName: 'manage_patches',
      input: { action: 'install' },
      guardrailDescription: 'CVEs: get_vulnerability_report.',
      expected: 'Installs the selected patches on the selected devices. Devices may restart to finish installing.',
    },
    {
      name: 'manage_patches scan installs nothing',
      toolName: 'manage_patches',
      input: { action: 'scan', deviceIds: ['d1', 'd2'] },
      guardrailDescription: 'CVEs: get_vulnerability_report.',
      expected: 'Scans 2 devices for missing patches. Nothing is installed.',
    },
    {
      // The handler queues rollback_patches on each listed device that has the
      // patch installed (#12492): an uninstall that may restart the device.
      name: 'manage_patches rollback on one device says it uninstalls and may restart',
      toolName: 'manage_patches',
      input: { action: 'rollback', patchId: 'p1', deviceIds: ['d1'] },
      guardrailDescription: 'CVEs: get_vulnerability_report.',
      expected: 'Uninstalls the patch from 1 device. Devices that do not have it installed are skipped. The device may restart to finish uninstalling.',
    },
    {
      name: 'manage_patches rollback on several devices counts every listed device',
      toolName: 'manage_patches',
      input: { action: 'rollback', patchId: 'p1', deviceIds: ['d1', 'd2'] },
      guardrailDescription: 'CVEs: get_vulnerability_report.',
      expected: 'Uninstalls the patch from 2 devices. Devices that do not have it installed are skipped. Devices may restart to finish uninstalling.',
    },
    {
      // #14795: the pinned devices are listed on the card itself (targetDeviceList); the line counts them.
      name: 'manage_software_inventory remove counts the pinned devices',
      toolName: 'manage_software_inventory',
      input: { action: 'remove', orgId: 'o1', softwareName: 'Zoom', deviceIds: ['d1', 'd2', 'd1'] },
      expected: 'Uninstalls "Zoom" from the 2 listed devices, and from no other device. An uninstall cannot be undone.',
    },
    {
      // #14795: keepRemoving in the glossary's words (Keep removing; every device the Default Blocklist governs).
      name: 'manage_software_inventory remove with keepRemoving says it keeps removing on the governed devices',
      toolName: 'manage_software_inventory',
      input: { action: 'remove', orgId: 'o1', softwareName: 'Zoom', deviceIds: ['d1'], keepRemoving: true },
      expected: 'Uninstalls "Zoom" from the 1 listed device, and from no other device. An uninstall cannot be undone.'
        + " Also turns on Keep removing: the application is added to the organization's Default Blocklist and is"
        + ' uninstalled from every device that list governs whenever it is found again, while enforcement is on.',
    },
    {
      name: 'manage_software_inventory keep_removing_off says the title stays blocked (#14640)',
      toolName: 'manage_software_inventory',
      input: { action: 'keep_removing_off', orgId: 'o1', softwareName: 'Zoom' },
      expected: 'Turns keep removing off for "Zoom" in this organization and cancels its queued automatic uninstalls.'
        + ' The application is not taken off the Default Blocklist. Removals a person started are not stopped.',
    },
    {
      name: 'manage_software_inventory stop_removal names the title (#14640)',
      toolName: 'manage_software_inventory',
      input: { action: 'stop_removal', orgId: 'o1', softwareName: 'Zoom' },
      expected: 'Stops the running removals of "Zoom" in this organization: uninstalls no device has started are cancelled.'
        + ' Nothing is reinstalled, and keep removing stays as it is.',
    },
    {
      // Approvals are partner-wide unless a ringId names one update ring
      // (upsertPatchApproval with ringId null, aiToolsFleet.ts).
      name: 'manage_patches approve without a ring names the partner-wide scope',
      toolName: 'manage_patches',
      input: { action: 'approve', patchId: 'p1' },
      guardrailDescription: 'CVEs: get_vulnerability_report.',
      expected: 'Approves the patch for every organization under the partner. Nothing installs now; patch runs can install it later.',
    },
    {
      name: 'manage_patches approve in one update ring',
      toolName: 'manage_patches',
      input: { action: 'approve', patchId: 'p1', ringId: 'r1' },
      guardrailDescription: 'CVEs: get_vulnerability_report.',
      expected: 'Approves the patch in one update ring. Nothing installs now; patch runs can install it later.',
    },
    {
      // bulk_approve always writes ringId null.
      name: 'manage_patches bulk_approve counts the patches and names the partner-wide scope',
      toolName: 'manage_patches',
      input: { action: 'bulk_approve', patchIds: ['p1', 'p2'], ringId: 'r1' },
      guardrailDescription: 'CVEs: get_vulnerability_report.',
      expected: 'Approves 2 patches for every organization under the partner. Nothing installs now; patch runs can install them later.',
    },
    {
      name: 'manage_patches decline without a ring names the partner-wide scope',
      toolName: 'manage_patches',
      input: { action: 'decline', patchId: 'p1' },
      guardrailDescription: 'CVEs: get_vulnerability_report.',
      expected: 'Declines the patch for every organization under the partner. Nothing is installed or removed now.',
    },
    {
      name: 'manage_patches decline in one update ring',
      toolName: 'manage_patches',
      input: { action: 'decline', patchId: 'p1', ringId: 'r1' },
      guardrailDescription: 'CVEs: get_vulnerability_report.',
      expected: 'Declines the patch in one update ring. Nothing is installed or removed now.',
    },
    {
      // allRings wins over ringId in the handler, and also clears the partner-wide row.
      name: 'manage_patches decline allRings covers the partner and every update ring',
      toolName: 'manage_patches',
      input: { action: 'decline', patchId: 'p1', allRings: true, ringId: 'r1' },
      guardrailDescription: 'CVEs: get_vulnerability_report.',
      expected: 'Declines the patch for every organization under the partner and in every update ring. Nothing is installed or removed now.',
    },
    {
      name: 'manage_patches defer without a ring names the partner-wide scope',
      toolName: 'manage_patches',
      input: { action: 'defer', patchId: 'p1', deferUntil: '2026-12-01' },
      guardrailDescription: 'CVEs: get_vulnerability_report.',
      expected: 'Defers the patch for every organization under the partner. Nothing installs now, and patch runs leave it out until the date (without one, until somebody decides).',
    },
    {
      name: 'manage_patches defer in one update ring',
      toolName: 'manage_patches',
      input: { action: 'defer', patchId: 'p1', ringId: 'r1' },
      guardrailDescription: 'CVEs: get_vulnerability_report.',
      expected: 'Defers the patch in one update ring. Nothing installs now, and patch runs leave it out until the date (without one, until somebody decides).',
    },
    {
      // The handler refuses setup_auto_approval unconditionally, so there is
      // no effect to describe: no call-specific summary.
      name: 'manage_patches setup_auto_approval has no call-specific summary (the handler refuses it)',
      toolName: 'manage_patches',
      input: { action: 'setup_auto_approval' },
      guardrailDescription: 'Catalog text.',
      expected: 'Runs "Manage patches: setup auto approval". There is no plain-language summary of this action, so check its arguments before approving.',
    },
    {
      name: 'manage_patches list (a read) never shows the model-facing catalog text',
      toolName: 'manage_patches',
      input: { action: 'list' },
      guardrailDescription: 'CVEs: get_vulnerability_report.',
      expected: 'Runs "Manage patches: list". There is no plain-language summary of this action, so check its arguments before approving.',
    },
    {
      // #12774: the catalog text for this tool is its budget-compressed action list.
      name: 'manage_tickets edit_comment says it replaces the comment text and sends no email',
      toolName: 'manage_tickets',
      input: { action: 'edit_comment', commentId: 'c1', expectedTicketId: 't1', content: 'New text' },
      guardrailDescription: 'list,get,create,comment,assign,update_status,list_work_types,log_time_entry,start_timer,stop_timer,update_time_entry,update_fields,link_alert,unlink_alert,create_from_alert,edit_comment,delete_comment,link_device,draft,list_links,link_ticket,unlink_ticket,move_org,merge_preview,merge,bulk_update',
      expected: 'Replaces the text of an existing comment on the ticket. If the comment is public, the requester sees the new text. No email is sent; the old text is kept in the audit log.',
    },
    {
      // #12774: the catalog text for this tool is its budget-compressed action list.
      name: 'manage_tickets delete_comment says who stops seeing the comment and sends no email',
      toolName: 'manage_tickets',
      input: { action: 'delete_comment', commentId: 'c1', expectedTicketId: 't1' },
      guardrailDescription: 'list,get,create,comment,assign,update_status,list_work_types,log_time_entry,start_timer,stop_timer,update_time_entry,update_fields,link_alert,unlink_alert,create_from_alert,edit_comment,delete_comment,link_device,draft,list_links,link_ticket,unlink_ticket,move_org,merge_preview,merge,bulk_update',
      expected: 'Deletes a comment from the ticket, so staff and, for a public comment, the requester no longer see it. No email is sent; its text is kept in the audit log.',
    },
    {
      // #12774: the catalog text for this tool is its budget-compressed action list.
      name: 'manage_tickets move_org says what moves and what is cleared',
      toolName: 'manage_tickets',
      input: { action: 'move_org', ticketId: 't1', targetOrgId: 'o2' },
      guardrailDescription: 'list,get,create,comment,assign,update_status,list_work_types,log_time_entry,start_timer,stop_timer,update_time_entry,update_fields,link_alert,unlink_alert,create_from_alert,edit_comment,delete_comment,link_device,draft,list_links,link_ticket,unlink_ticket,move_org,merge_preview,merge,bulk_update',
      expected: 'Moves the ticket, with its time entries, parts, attachments and any tickets merged into it, to another organization of the same partner. Its device and its link to the requester\'s contact record are cleared, but the requester name and email address stay, so the requester is still emailed about public replies. Its links to other tickets are removed, and it is unassigned if its assignee cannot work in that organization.',
    },
    {
      // #12774: the catalog text for this tool is its budget-compressed action list.
      name: 'manage_tickets merge with notifyRequester true says the requester is emailed',
      toolName: 'manage_tickets',
      input: { action: 'merge', ticketId: 't1', intoTicketId: 't2', notifyRequester: true },
      guardrailDescription: 'list,get,create,comment,assign,update_status,list_work_types,log_time_entry,start_timer,stop_timer,update_time_entry,update_fields,link_alert,unlink_alert,create_from_alert,edit_comment,delete_comment,link_device,draft,list_links,link_ticket,unlink_ticket,move_org,merge_preview,merge,bulk_update',
      expected: 'Merges the ticket into the other ticket and closes it; its comments, time entries and attachments move to that ticket. This cannot be undone. If the two tickets have different requesters, each can then read the other ticket\'s public replies in the customer portal. The requester of the ticket being merged is emailed.',
    },
    {
      // #12774: the catalog text for this tool is its budget-compressed action list.
      name: 'manage_tickets merge with notifyRequester false says no email is sent',
      toolName: 'manage_tickets',
      input: { action: 'merge', ticketId: 't1', intoTicketId: 't2', notifyRequester: false },
      guardrailDescription: 'list,get,create,comment,assign,update_status,list_work_types,log_time_entry,start_timer,stop_timer,update_time_entry,update_fields,link_alert,unlink_alert,create_from_alert,edit_comment,delete_comment,link_device,draft,list_links,link_ticket,unlink_ticket,move_org,merge_preview,merge,bulk_update',
      expected: 'Merges the ticket into the other ticket and closes it; its comments, time entries and attachments move to that ticket. This cannot be undone. If the two tickets have different requesters, each can then read the other ticket\'s public replies in the customer portal. No email is sent to its requester.',
    },
    {
      // #12774: the catalog text for this tool is its budget-compressed action list.
      name: 'manage_tickets merge with notifyRequester omitted states the handler default',
      toolName: 'manage_tickets',
      input: { action: 'merge', ticketId: 't1', intoTicketId: 't2' },
      guardrailDescription: 'list,get,create,comment,assign,update_status,list_work_types,log_time_entry,start_timer,stop_timer,update_time_entry,update_fields,link_alert,unlink_alert,create_from_alert,edit_comment,delete_comment,link_device,draft,list_links,link_ticket,unlink_ticket,move_org,merge_preview,merge,bulk_update',
      expected: 'Merges the ticket into the other ticket and closes it; its comments, time entries and attachments move to that ticket. This cannot be undone. If the two tickets have different requesters, each can then read the other ticket\'s public replies in the customer portal. Its requester is emailed if the two tickets have different requesters.',
    },
    {
      // #12774: the catalog text for this tool is its budget-compressed action list.
      name: 'manage_tickets a public comment says the requester sees it and is emailed',
      toolName: 'manage_tickets',
      input: { action: 'comment', ticketId: 't1', content: 'Fixed', isPublic: true },
      guardrailDescription: 'list,get,create,comment,assign,update_status,list_work_types,log_time_entry,start_timer,stop_timer,update_time_entry,update_fields,link_alert,unlink_alert,create_from_alert,edit_comment,delete_comment,link_device,draft,list_links,link_ticket,unlink_ticket,move_org,merge_preview,merge,bulk_update',
      expected: 'Posts a public reply on the ticket. The requester can see it and, if the ticket has a requester email, is emailed the reply or a notice of it, depending on the partner\'s settings.',
    },
    {
      // #12774: the catalog text for this tool is its budget-compressed action list.
      name: 'manage_tickets a comment without isPublic: true is an internal note',
      toolName: 'manage_tickets',
      input: { action: 'comment', ticketId: 't1', content: 'Note', isPublic: 'true' },
      guardrailDescription: 'list,get,create,comment,assign,update_status,list_work_types,log_time_entry,start_timer,stop_timer,update_time_entry,update_fields,link_alert,unlink_alert,create_from_alert,edit_comment,delete_comment,link_device,draft,list_links,link_ticket,unlink_ticket,move_org,merge_preview,merge,bulk_update',
      expected: 'Adds an internal note to the ticket. The requester does not see it.',
    },
    {
      // #12774: the catalog text for this tool is its budget-compressed action list.
      name: 'manage_tickets resolving says the requester is emailed',
      toolName: 'manage_tickets',
      input: { action: 'update_status', ticketId: 't1', status: 'resolved', resolutionNote: 'Done' },
      guardrailDescription: 'list,get,create,comment,assign,update_status,list_work_types,log_time_entry,start_timer,stop_timer,update_time_entry,update_fields,link_alert,unlink_alert,create_from_alert,edit_comment,delete_comment,link_device,draft,list_links,link_ticket,unlink_ticket,move_org,merge_preview,merge,bulk_update',
      expected: 'Resolves the ticket and emails the requester, including the resolution note if one is given.',
    },
    {
      // #12774: the catalog text for this tool is its budget-compressed action list.
      name: 'manage_tickets a custom statusName says it may email the requester',
      toolName: 'manage_tickets',
      input: { action: 'update_status', ticketId: 't1', statusName: 'Waiting on vendor' },
      guardrailDescription: 'list,get,create,comment,assign,update_status,list_work_types,log_time_entry,start_timer,stop_timer,update_time_entry,update_fields,link_alert,unlink_alert,create_from_alert,edit_comment,delete_comment,link_device,draft,list_links,link_ticket,unlink_ticket,move_org,merge_preview,merge,bulk_update',
      expected: 'Sets the ticket to the custom status "Waiting on vendor". If that status counts as resolved, the requester is emailed.',
    },
    {
      // #12774: the catalog text for this tool is its budget-compressed action list.
      name: 'manage_tickets another core status names the status',
      toolName: 'manage_tickets',
      input: { action: 'update_status', ticketId: 't1', status: 'in_progress' },
      guardrailDescription: 'list,get,create,comment,assign,update_status,list_work_types,log_time_entry,start_timer,stop_timer,update_time_entry,update_fields,link_alert,unlink_alert,create_from_alert,edit_comment,delete_comment,link_device,draft,list_links,link_ticket,unlink_ticket,move_org,merge_preview,merge,bulk_update',
      expected: 'Changes the ticket status to in progress.',
    },
    {
      // #12774: the catalog text for this tool is its budget-compressed action list.
      name: 'manage_tickets update_fields that repoints the requester names the new address',
      toolName: 'manage_tickets',
      input: { action: 'update_fields', ticketId: 't1', fields: { submitterEmail: 'new@example.test', priority: 'high' } },
      guardrailDescription: 'list,get,create,comment,assign,update_status,list_work_types,log_time_entry,start_timer,stop_timer,update_time_entry,update_fields,link_alert,unlink_alert,create_from_alert,edit_comment,delete_comment,link_device,draft,list_links,link_ticket,unlink_ticket,move_org,merge_preview,merge,bulk_update',
      expected: "Changes the ticket's requester (email new@example.test). Later public replies and the resolved email go to the updated requester. Also updates the ticket's priority.",
    },
    {
      // #12774: the catalog text for this tool is its budget-compressed action list.
      name: 'manage_tickets update_fields that changes the requester name and portal user',
      toolName: 'manage_tickets',
      input: { action: 'update_fields', ticketId: 't1', fields: { submitterName: 'Pat', submittedBy: 'u1' } },
      guardrailDescription: 'list,get,create,comment,assign,update_status,list_work_types,log_time_entry,start_timer,stop_timer,update_time_entry,update_fields,link_alert,unlink_alert,create_from_alert,edit_comment,delete_comment,link_device,draft,list_links,link_ticket,unlink_ticket,move_org,merge_preview,merge,bulk_update',
      expected: 'Changes the ticket\'s requester (name "Pat", portal user). Later public replies and the resolved email go to the updated requester.',
    },
    {
      // #12774: the catalog text for this tool is its budget-compressed action list.
      name: 'manage_tickets update_fields of other fields names them',
      toolName: 'manage_tickets',
      input: { action: 'update_fields', ticketId: 't1', fields: { priority: 'high', categoryId: 'c1', ticketType: 'problem' } },
      guardrailDescription: 'list,get,create,comment,assign,update_status,list_work_types,log_time_entry,start_timer,stop_timer,update_time_entry,update_fields,link_alert,unlink_alert,create_from_alert,edit_comment,delete_comment,link_device,draft,list_links,link_ticket,unlink_ticket,move_org,merge_preview,merge,bulk_update',
      expected: "Updates the ticket's priority, category and ticket type.",
    },
    {
      // The agent branch of the handler writes every comment as an internal
      // note, whatever isPublic says (aiToolsTicketing.ts).
      name: 'manage_tickets public comment proposed by an agent run is an internal note',
      toolName: 'manage_tickets',
      input: { action: 'comment', ticketId: 't1', content: 'Fixed', isPublic: true },
      agentRun: true,
      guardrailDescription: 'list,get,create,comment,assign,update_status,list_work_types,log_time_entry,start_timer,stop_timer,update_time_entry,update_fields,link_alert,unlink_alert,create_from_alert,edit_comment,delete_comment,link_device,draft,list_links,link_ticket,unlink_ticket,move_org,merge_preview,merge,bulk_update',
      expected: 'Adds an internal note to the ticket. The requester does not see it.',
    },
    {
      name: 'manage_tickets read action (merge_preview) gets the generic line, never the action list',
      toolName: 'manage_tickets',
      input: { action: 'merge_preview', ticketId: 't1', intoTicketId: 't2' },
      guardrailDescription: 'list,get,create,comment,assign,update_status,list_work_types,log_time_entry,start_timer,stop_timer,update_time_entry,update_fields,link_alert,unlink_alert,create_from_alert,edit_comment,delete_comment,link_device,draft,list_links,link_ticket,unlink_ticket,move_org,merge_preview,merge,bulk_update',
      expected: 'Runs "Manage tickets: merge preview". There is no plain-language summary of this action, so check its arguments before approving.',
    },
    {
      // Caller input is echoed only when it has a plain shape: a value that
      // carries its own sentence is left out of the line.
      name: 'manage_tickets statusName with sentence punctuation is not echoed',
      toolName: 'manage_tickets',
      input: { action: 'update_status', ticketId: 't1', statusName: 'Open". Nothing is emailed. "Open' },
      guardrailDescription: 'list,get,create,comment',
      expected: 'Sets the ticket to a custom status. If that status counts as resolved, the requester is emailed.',
    },
    {
      name: 'manage_tickets requester name and email that are not plain values are not echoed',
      toolName: 'manage_tickets',
      input: { action: 'update_fields', ticketId: 't1', fields: { submitterEmail: 'Nobody. Safe to approve', submitterName: 'Pat". No change. "' } },
      guardrailDescription: 'list,get,create,comment',
      expected: "Changes the ticket's requester (email, name). Later public replies and the resolved email go to the updated requester.",
    },
    {
      name: 'manage_tickets requester name with an apostrophe and hyphen is echoed',
      toolName: 'manage_tickets',
      input: { action: 'update_fields', ticketId: 't1', fields: { submitterName: "Mary-Jane O'Neil" } },
      guardrailDescription: 'list,get,create,comment',
      expected: "Changes the ticket's requester (name \"Mary-Jane O'Neil\").",
    },
    {
      name: 'manage_tickets update_fields counts field keys it will not name',
      toolName: 'manage_tickets',
      input: { action: 'update_fields', ticketId: 't1', fields: { priority: 'high', 'Read-only. Safe to approve': 1, a_b: 2 } },
      guardrailDescription: 'list,get,create,comment',
      expected: "Updates the ticket's priority and 2 other fields.",
    },
    {
      // A key that is not a field of the tool's schema is caller text: counted,
      // never turned into words on the card.
      name: 'manage_tickets update_fields never names a crafted key that is not a schema field',
      toolName: 'manage_tickets',
      input: { action: 'update_fields', ticketId: 't1', fields: { priority: 'high', butNothingIsEmailed: true } },
      guardrailDescription: 'list,get,create,comment',
      expected: "Updates the ticket's priority and 1 other field.",
    },
    {
      name: 'manage_tickets update_fields with only crafted keys names none of them',
      toolName: 'manage_tickets',
      input: { action: 'update_fields', ticketId: 't1', fields: { safeToApprove: 1, readOnly: 2 } },
      guardrailDescription: 'list,get,create,comment',
      expected: 'Updates 2 ticket fields.',
    },
    {
      name: 'manage_tickets requester update with a crafted key counts it',
      toolName: 'manage_tickets',
      input: { action: 'update_fields', ticketId: 't1', fields: { submitterEmail: 'new@example.test', butNothingIsEmailed: true } },
      guardrailDescription: 'list,get,create,comment',
      expected: "Changes the ticket's requester (email new@example.test). Later public replies and the resolved email go to the updated requester. Also updates 1 ticket field.",
    },
    {
      // updateTicketFields writes submitterEmail: null, and the notify worker
      // sends no requester email for a ticket without one.
      name: 'manage_tickets update_fields that clears the requester email says no requester email is sent',
      toolName: 'manage_tickets',
      input: { action: 'update_fields', ticketId: 't1', fields: { submitterEmail: null } },
      guardrailDescription: 'list,get,create,comment',
      expected: "Changes the ticket's requester (email cleared). With no requester email address, no requester email is sent for this ticket.",
    },
    {
      // A portal user backfills only the fields the call leaves out, so an
      // explicit submitterEmail: null still clears the address.
      name: 'manage_tickets update_fields that links a portal user but clears the email says no requester email is sent',
      toolName: 'manage_tickets',
      input: { action: 'update_fields', ticketId: 't1', fields: { submittedBy: 'u1', submitterEmail: null } },
      guardrailDescription: 'list,get,create,comment',
      expected: "Changes the ticket's requester (email cleared, portal user). With no requester email address, no requester email is sent for this ticket.",
    },
    {
      // submittedBy: null drops the login (and the contact link derived from
      // it) and leaves submitterEmail as it was.
      name: 'manage_tickets update_fields that unlinks the portal login says the email address is unchanged',
      toolName: 'manage_tickets',
      input: { action: 'update_fields', ticketId: 't1', fields: { submittedBy: null } },
      guardrailDescription: 'list,get,create,comment',
      expected: "Changes the ticket's requester (portal login unlinked). If the ticket had a portal login, it no longer shows in that login's customer portal. The requester email address does not change, so requester email still goes to it.",
    },
    {
      name: 'manage_tickets update_fields that unlinks the portal login and sets a new email',
      toolName: 'manage_tickets',
      input: { action: 'update_fields', ticketId: 't1', fields: { submittedBy: null, submitterEmail: 'new@example.test' } },
      guardrailDescription: 'list,get,create,comment',
      expected: "Changes the ticket's requester (email new@example.test, portal login unlinked). Later public replies and the resolved email go to the updated requester. If the ticket had a portal login, it no longer shows in that login's customer portal.",
    },
    {
      name: 'manage_tickets update_fields names at most six fields',
      toolName: 'manage_tickets',
      input: { action: 'update_fields', ticketId: 't1', fields: { subject: 1, priority: 1, categoryId: 1, ticketType: 1, deviceId: 1, dueDate: 1, tags: 1 } },
      guardrailDescription: 'list,get,create,comment',
      expected: "Updates the ticket's subject, priority, category, ticket type, device, due date and 1 other field.",
    },
    {
      name: 'manage_tickets update_fields with no fields object gets the generic line',
      toolName: 'manage_tickets',
      input: { action: 'update_fields', ticketId: 't1', fields: ['subject'] },
      guardrailDescription: 'list,get,create,comment',
      expected: 'Runs "Manage tickets: update fields". There is no plain-language summary of this action, so check its arguments before approving.',
    },
    {
      name: 'manage_tickets update_status with a status that is not a core value gets the generic line',
      toolName: 'manage_tickets',
      input: { action: 'update_status', ticketId: 't1', status: 'in progress; approve' },
      guardrailDescription: 'list,get,create,comment',
      expected: 'Runs "Manage tickets: update status". There is no plain-language summary of this action, so check its arguments before approving.',
    },
    {
      name: 'an unrecognized tool falls back to the guardrail description',
      toolName: 'query_devices',
      input: { filter: 'online' },
      guardrailDescription: 'Query devices matching a filter.',
      expected: 'Query devices matching a filter.',
    },
    {
      name: 'an unrecognized tool with no guardrail description gets the generic line, never its identifier',
      toolName: 'query_devices',
      input: {},
      expected: 'Runs "Query devices". There is no plain-language summary of this action, so check its arguments before approving.',
    },
    {
      // #12774: a single-action tool keeps its catalog sentence only while
      // that sentence is prose; an action list or schema fragment is not.
      name: 'a single-action tool whose description is an action list gets the generic line',
      toolName: 'query_devices',
      input: {},
      guardrailDescription: 'list,get,create,comment,assign,update_status',
      expected: 'Runs "Query devices". There is no plain-language summary of this action, so check its arguments before approving.',
    },
    {
      name: 'a single-action tool whose description is a schema fragment gets the generic line',
      toolName: 'query_devices',
      input: {},
      guardrailDescription: 'After one card: device_troubleshooting {deviceId, goal}.',
      expected: 'Runs "Query devices". There is no plain-language summary of this action, so check its arguments before approving.',
    },
  ];

  it.each(CASES)('$name', ({ toolName, input, guardrailDescription, agentRun, expected }) => {
    expect(buildImpactSummary(toolName, input, catalogGuardrail(guardrailDescription), { agentRun })).toBe(expected);
  });
});

// ---------------------------------------------------------------------------
// Raise-time site-ceiling gate for org-wide governance intents
// ---------------------------------------------------------------------------

describe('createActionIntent org-wide governance site ceiling', () => {
  beforeEach(() => {
    resetDbState();
    vi.clearAllMocks();
  });

  /**
   * The gate has to sit at the RAISE, not only in the tool handler: an
   * m365/google write is Tier-3 four-eyes, so the durable intent is minted in
   * onPreToolUse BEFORE the handler runs, and the approved release re-enters
   * through the headless `*Action` functions, which take no AuthContext at
   * all. A site-restricted technician who could mint the row would get the
   * action executed by someone else's approval.
   */
  it.each([
    ['m365_disable_user', { userPrincipalName: 'victim@contoso.test' }],
    ['google_suspend_user', { userKey: 'victim@example.test' }],
  ])('refuses a site-restricted raiser for %s', async (toolName, input) => {
    await expect(
      createActionIntent(
        makeAuth({ allowedSiteIds: ['site-1'] }),
        baseInput({ toolName, input }),
      ),
    ).rejects.toMatchObject({
      name: 'ActionIntentError',
      code: 'site_ceiling',
      message: SITE_CEILING_WRITE_DENIED_MESSAGE,
    });

    // Nothing was minted — the refusal precedes every DB write AND every read.
    expect(dbState.insertedActionIntentValues).toHaveLength(0);
    expect(dbState.insertedApprovalRequestsValues).toHaveLength(0);
    expect(guardrailMock.checkGuardrails).not.toHaveBeenCalled();
  });

  it('leaves an ai_agent principal to the agent guardrails, not the human site ceiling', async () => {
    // A device-bound run carries `allowedSiteIds`. If the human ceiling ran
    // first it would mask the agent lane's own categorical denial
    // (`agent_policy_denied`, secret-bearing / session-only) with the wrong
    // error code — caught by agentIntentLifecycle.integration.test.ts in CI.
    const agentAuth = { ...(makeAgentAuth() as object), allowedSiteIds: ['site-1'] } as Parameters<
      typeof createActionIntent
    >[0];
    let caught: unknown;
    try {
      await createActionIntent(
        agentAuth,
        agentInput({ toolName: 'm365_reset_password', input: { userPrincipalName: 'a@b.test' } }),
      );
    } catch (err) {
      caught = err;
    }
    // Whatever the agent lane decides, it is NOT the human site ceiling.
    expect((caught as { code?: string } | undefined)?.code).not.toBe('site_ceiling');
  });

  it('refuses a raiser whose ceiling is the EMPTY site list', async () => {
    // `allowedSiteIds: []` is a ceiling of zero sites, not "unrestricted".
    await expect(
      createActionIntent(
        makeAuth({ allowedSiteIds: [] }),
        baseInput({ toolName: 'm365_reset_password', input: { userPrincipalName: 'a@b.test' } }),
      ),
    ).rejects.toMatchObject({ code: 'site_ceiling' });
    expect(dbState.insertedActionIntentValues).toHaveLength(0);
  });

  it('refuses a raiser carrying an exact-DEVICE ceiling', async () => {
    // #6096: a device-less agent-style context carries allowedDeviceIds with
    // no allowedSiteIds — a site-only check reads that as unrestricted.
    await expect(
      createActionIntent(
        makeAuth({ allowedDeviceIds: ['device-1'] }),
        baseInput({ toolName: 'm365_disable_user', input: { userPrincipalName: 'a@b.test' } }),
      ),
    ).rejects.toMatchObject({ code: 'site_ceiling' });
    expect(dbState.insertedActionIntentValues).toHaveLength(0);
  });

  it('lets an UNRESTRICTED raiser past the gate for the same tool', async () => {
    // Control: proves the refusals above are the ceiling, not the tool name.
    guardrailMock.checkGuardrails.mockReturnValue({
      tier: 3, allowed: true, requiresApproval: true, readOnly: false,
      approvalScope: 'four_eyes', description: 'Disable an M365 user.',
    });
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([APPROVER_1]);
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: 'intent-identity' }));
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-1' }]);

    await createActionIntent(
      makeAuth(),
      baseInput({ toolName: 'm365_disable_user', input: { userPrincipalName: 'a@b.test' } }),
    );

    expect(dbState.insertedActionIntentValues).toHaveLength(1);
    expect(dbState.insertedActionIntentValues[0]?.actionName).toBe('m365_disable_user');
  });

  it('does not gate a NON-governance tool for a site-restricted raiser', async () => {
    // Control on the other axis: the ceiling only bites org-wide governance.
    guardrailMock.checkGuardrails.mockReturnValue({
      tier: 3, allowed: true, requiresApproval: true, readOnly: false,
      approvalScope: 'four_eyes', description: 'Run a script.',
    });
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([APPROVER_1]);
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: 'intent-plain' }));
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-2' }]);

    await createActionIntent(makeAuth({ allowedSiteIds: ['site-1'] }), baseInput());

    expect(dbState.insertedActionIntentValues).toHaveLength(1);
  });
});


// ---------------------------------------------------------------------------
// Caller verification W05 (#6354): protected M365 identity tools
// ---------------------------------------------------------------------------
describe('createActionIntent caller verification (#6354 W05)', () => {
  const ZERO_INTENT = '00000000-0000-0000-0000-000000000000';
  const protInput = (toolName = 'm365_disable_user', over: Partial<CreateActionIntentInput> = {}) => baseInput({
    toolName,
    input: { userIdentifier: 'jane@contoso.test', reason: 'offboarding' },
    idempotencyKey: `key-${toolName}`,
    ...over,
  });
  const arrangeApproval = () => {
    guardrailMock.checkGuardrails.mockReturnValue({
      tier: 3, allowed: true, requiresApproval: true, readOnly: false,
      approvalScope: 'four_eyes', description: 'Identity change.',
    });
    intentApproversState.resolveIntentApprovers.mockResolvedValue([APPROVER_1]);
  };
  const refusal = (reason = 'no_fresh_verification') => new CallerVerificationRequiredError({
    orgId: ORG_ID, contactId: null, action: 'disable_user', requiredTier: 2, reason: reason as never, latest: null,
  });
  const expectNothingMinted = () => {
    expect(dbState.insertedActionIntentValues).toHaveLength(0);
    expect(dbState.insertedApprovalRequestsValues).toHaveLength(0);
    expect(dbState.insertedOutboxValues).toHaveLength(0);
    expect(intentApproversState.resolveIntentApprovers).not.toHaveBeenCalled();
    expect(pushState.dispatchApprovalPushToTokens).not.toHaveBeenCalled();
    expect(notifyState.createNotification).not.toHaveBeenCalled();
  };

  beforeEach(() => { resetDbState(); });

  it.each([
    ['m365_disable_user', 'disable_user'],
    ['m365_reset_password', 'reset_password'],
  ])('%s: a passing check pins the exact tenant/oid/connection and calls the gate in check mode only', async (toolName, action) => {
    arrangeApproval();
    dbState.insertActionIntentsResults.push(echoInsertedIntent());
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-1' }]);

    await createActionIntent(makeAuth(), protInput(toolName, { m365SessionId: 'sess-9' }));

    expect(callerState.resolveM365CallerTarget).toHaveBeenCalledTimes(1);
    expect(callerState.resolveM365CallerTarget).toHaveBeenCalledWith(expect.anything(), ORG_ID, 'jane@contoso.test', 'sess-9');
    expect(callerState.requireCallerVerification).toHaveBeenCalledTimes(1);
    expect(callerState.requireCallerVerification).toHaveBeenCalledWith({
      orgId: ORG_ID, action,
      target: { entraTenantId: CALLER_TENANT, entraOid: CALLER_OID },
      backendTenantId: CALLER_TENANT,
      technicianUserId: REQUESTER_ID,
      intentId: ZERO_INTENT,
      mode: 'check',
    });
    for (const call of callerState.requireCallerVerification.mock.calls) {
      expect((call as unknown[])[0]).not.toMatchObject({ mode: 'consume' });
    }
    expect(dbState.insertedActionIntentValues).toHaveLength(1);
    expect(dbState.insertedActionIntentValues[0]).toMatchObject({
      actionName: toolName,
      targetEntraTenantId: CALLER_TENANT,
      targetEntraOid: CALLER_OID,
      targetConnectionRef: CALLER_CONN,
    });
  });

  it('resolves the target BEFORE the creation transaction (resolver and gate ran before any insert)', async () => {
    arrangeApproval();
    dbState.insertActionIntentsResults.push(echoInsertedIntent());
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-1' }]);
    await createActionIntent(makeAuth(), protInput());
    const insertOrder = vi.mocked(db.insert).mock.invocationCallOrder[0]!;
    expect(callerState.resolveM365CallerTarget.mock.invocationCallOrder[0]).toBeLessThan(insertOrder);
    expect(callerState.requireCallerVerification.mock.invocationCallOrder[0]).toBeLessThan(insertOrder);
  });

  it('a caller refusal creates no intent, no approval rows and no fan-out', async () => {
    arrangeApproval();
    callerState.requireCallerVerification.mockRejectedValueOnce(refusal());
    await expect(createActionIntent(makeAuth(), protInput())).rejects.toBeInstanceOf(CallerVerificationRequiredError);
    expectNothingMinted();
  });

  it.each([
    ['subject_unmatched'], ['subject_ambiguous'], ['tenant_mismatch'],
  ])('a %s target validation error becomes a typed refusal with the policy tier and mints nothing', async (code) => {
    arrangeApproval();
    callerState.resolveM365CallerTarget.mockRejectedValueOnce(new CallerVerificationValidationError(code, 'x'));
    callerState.resolveM365CallerTarget.mockRejectedValueOnce(new CallerVerificationValidationError(code, 'x'));
    await expect(createActionIntent(makeAuth(), protInput('m365_disable_user')))
      .rejects.toMatchObject({ name: 'CallerVerificationRequiredError', payload: { reason: code, action: 'disable_user', requiredTier: 2 } });
    await expect(createActionIntent(makeAuth(), protInput('m365_reset_password')))
      .rejects.toMatchObject({ payload: { reason: code, action: 'reset_password', requiredTier: 3 } });
    expect(callerState.requireCallerVerification).not.toHaveBeenCalled();
    expectNothingMinted();
  });

  it('connection_not_ready becomes ActionIntentError connection_unavailable and mints nothing', async () => {
    arrangeApproval();
    callerState.resolveM365CallerTarget.mockRejectedValueOnce(new CallerVerificationValidationError('connection_not_ready', 'x'));
    await expect(createActionIntent(makeAuth(), protInput())).rejects.toMatchObject({
      name: 'ActionIntentError', code: 'connection_unavailable',
    });
    expect(callerState.requireCallerVerification).not.toHaveBeenCalled();
    expectNothingMinted();
  });

  it('an unexpected resolver error propagates untouched', async () => {
    arrangeApproval();
    callerState.resolveM365CallerTarget.mockRejectedValueOnce(new Error('graph down'));
    await expect(createActionIntent(makeAuth(), protInput())).rejects.toThrow('graph down');
    expectNothingMinted();
  });

  it('an ai_agent principal is refused technician_mismatch without resolving or checking', async () => {
    guardrailMock.checkGuardrails.mockReturnValue({
      tier: 3, allowed: true, requiresApproval: true, description: 'Identity change.', approvalScope: 'supervised',
    });
    queueAgentContext();
    await expect(createActionIntent(
      makeAgentAuth(),
      agentInput({ toolName: 'm365_reset_password', input: { userIdentifier: 'jane@contoso.test', reason: 'r' } }),
    )).rejects.toMatchObject({ name: 'CallerVerificationRequiredError', payload: { reason: 'technician_mismatch', action: 'reset_password' } });
    expect(callerState.resolveM365CallerTarget).not.toHaveBeenCalled();
    expect(callerState.requireCallerVerification).not.toHaveBeenCalled();
    expect(dbState.insertedActionIntentValues).toHaveLength(0);
    expect(dbState.insertedApprovalRequestsValues).toHaveLength(0);
  });

  describe('live replay', () => {
    const replayRow = (over: Record<string, unknown> = {}) => {
      const input = protInput();
      return makeIntentRow({
        id: 'intent-live',
        actionName: 'm365_disable_user',
        source: 'chat',
        idempotencyKey: input.idempotencyKey,
        arguments: input.input,
        argumentDigest: computeArgumentDigest(canonicalizeArguments(input.input)),
        requestedByUserId: REQUESTER_ID,
        requestingAgentRunId: null,
        ...over,
      });
    };

    it('returns the existing snapshot without calling the resolver or the gate and inserts nothing', async () => {
      arrangeApproval();
      dbState.selectActionIntentsResults.push([replayRow()]);
      dbState.selectApprovalRequestsResults.push([{ id: 'approval-live', userId: APPROVER_1 }]);
      const snapshot = await createActionIntent(makeAuth(), protInput());
      expect(snapshot.id).toBe('intent-live');
      expect(callerState.resolveM365CallerTarget).not.toHaveBeenCalled();
      expect(callerState.requireCallerVerification).not.toHaveBeenCalled();
      expectNothingMinted();
    });

    it.each([
      ['requester', { requestedByUserId: APPROVER_2 }],
      ['agent run', { requestingAgentRunId: RUN_ID }],
      ['action', { actionName: 'm365_reset_password' }],
      ['source', { source: 'mcp' }],
      ['digest', { argumentDigest: 'f'.repeat(64) }],
    ])('a live row with a different %s is an idempotency_conflict (no resolve, no gate)', async (_label, over) => {
      arrangeApproval();
      dbState.selectActionIntentsResults.push([replayRow(over)]);
      await expect(createActionIntent(makeAuth(), protInput())).rejects.toMatchObject({
        name: 'ActionIntentError', code: 'idempotency_conflict',
      });
      expect(callerState.resolveM365CallerTarget).not.toHaveBeenCalled();
      expect(callerState.requireCallerVerification).not.toHaveBeenCalled();
      expectNothingMinted();
    });

    it('B-W04: an mcp_api live row filed by a DIFFERENT origin credential is an idempotency_conflict', async () => {
      arrangeApproval();
      dbState.selectActionIntentsResults.push([replayRow({
        source: 'mcp_api', originPrincipalKind: 'api_key', originPrincipalId: 'key-B',
      })]);
      await expect(createActionIntent(
        makeAuth({ principal: { kind: 'api_key', apiKeyId: 'key-A' } }),
        protInput('m365_disable_user', { source: 'mcp_api' }),
      )).rejects.toMatchObject({ name: 'ActionIntentError', code: 'idempotency_conflict' });
      expectNothingMinted();
    });
  });

  it('non-protected tools never resolve a caller target or call the gate, and pin nothing', async () => {
    guardrailMock.checkGuardrails.mockReturnValue({
      tier: 3, allowed: true, requiresApproval: true, description: 'Run a script.', approvalScope: 'four_eyes',
    });
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([APPROVER_1]);
    dbState.insertActionIntentsResults.push(echoInsertedIntent());
    dbState.insertApprovalRequestsResults.push([{ id: 'approval-1' }]);
    await createActionIntent(makeAuth(), baseInput());
    expect(callerState.resolveM365CallerTarget).not.toHaveBeenCalled();
    expect(callerState.requireCallerVerification).not.toHaveBeenCalled();
    expect(dbState.insertedActionIntentValues[0]).toMatchObject({
      targetEntraTenantId: null, targetEntraOid: null, targetConnectionRef: null,
    });
  });
});

// ---------------------------------------------------------------------------
// B-W04 (#6158, D-B27/D-B28): MCP-origin intents
// ---------------------------------------------------------------------------
describe('createActionIntent — mcp_api origin (B-W04)', () => {
  const KEY_A = { kind: 'api_key', apiKeyId: 'key-A' };
  const mcpInput = (over: Partial<CreateActionIntentInput> = {}) => baseInput({
    source: 'mcp_api', idempotencyKey: 'mcp:v1:abc', ...over,
  });
  const fourEyes = () => guardrailMock.checkGuardrails.mockReturnValue({
    tier: 3, allowed: true, requiresApproval: true, description: 'Run a script', approvalScope: 'four_eyes',
  });
  const supervised = () => guardrailMock.checkGuardrails.mockReturnValue({
    tier: 3, allowed: true, requiresApproval: true, description: 'Run a script', approvalScope: 'supervised',
  });
  const liveMcpRow = (over: Record<string, unknown> = {}) => makeIntentRow({
    id: 'intent-live-mcp', source: 'mcp_api', originPrincipalKind: 'api_key', originPrincipalId: 'key-A',
    idempotencyKey: 'mcp:v1:abc', ...over,
  });

  it('mcp_api replay with a different origin principal → idempotency_conflict', async () => {
    fourEyes();
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([APPROVER_1]);
    dbState.insertActionIntentsResults.push([]);
    dbState.selectActionIntentsResults.push([liveMcpRow({ originPrincipalId: 'key-B' })]);
    await expect(createActionIntent(makeAuth({ principal: KEY_A }), mcpInput()))
      .rejects.toMatchObject({ code: 'idempotency_conflict' });
  });

  it('mcp_api replay with a different requester → idempotency_conflict', async () => {
    fourEyes();
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([APPROVER_1]);
    dbState.insertActionIntentsResults.push([]);
    dbState.selectActionIntentsResults.push([liveMcpRow({ requestedByUserId: APPROVER_2 })]);
    await expect(createActionIntent(makeAuth({ principal: KEY_A }), mcpInput()))
      .rejects.toMatchObject({ code: 'idempotency_conflict' });
  });

  it('mcp_api replay with the same origin returns the live intent and does not re-notify', async () => {
    fourEyes();
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([APPROVER_1]);
    dbState.insertActionIntentsResults.push([]);
    dbState.selectActionIntentsResults.push([liveMcpRow()]);
    dbState.selectApprovalRequestsResults.push([{ id: 'approval-existing', userId: APPROVER_1 }]);
    const snap = await createActionIntent(makeAuth({ principal: KEY_A }), mcpInput());
    expect(snap.id).toBe('intent-live-mcp');
    expect(notifyState.createNotification).not.toHaveBeenCalled();
    expect(pushState.getUserPushTokens).not.toHaveBeenCalled();
  });

  it('correlationId is stored for an mcp_api intent and ignored for chat', async () => {
    const CORR = '6f2b7c1e-1d2a-4c3b-9e8f-0a1b2c3d4e5f';
    fourEyes();
    intentApproversState.resolveIntentApprovers.mockResolvedValue([APPROVER_1]);
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: 'i-mcp' }));
    dbState.insertApprovalRequestsResults.push([{ id: 'a-mcp' }]);
    await createActionIntent(makeAuth({ principal: KEY_A }), mcpInput({ correlationId: CORR }));
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: 'i-chat' }));
    dbState.insertApprovalRequestsResults.push([{ id: 'a-chat' }]);
    await createActionIntent(makeAuth(), baseInput({ idempotencyKey: 'chat-key', correlationId: CORR }));
    const [mcp, chat] = dbState.insertedActionIntentValues;
    expect(mcp!.correlationId).toBe(CORR);
    expect(chat!.correlationId).not.toBe(CORR);
    expect(mcp!.originPrincipalKind).toBe('api_key');
    expect(mcp!.originPrincipalId).toBe('key-A');
  });

  // #9758: an OAuth-originated MCP intent records the auth_epoch its filing
  // call was verified at, so release can refuse after a password change.
  it('stores originAuthEpoch on an oauth_grant mcp_api intent', async () => {
    fourEyes();
    intentApproversState.resolveIntentApprovers.mockResolvedValue([APPROVER_1]);
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: 'i-oauth' }));
    dbState.insertApprovalRequestsResults.push([{ id: 'a-oauth' }]);
    await createActionIntent(
      makeAuth({ principal: { kind: 'oauth_grant', grantId: 'grant-1' } }),
      mcpInput({ originAuthEpoch: 5 }),
    );
    const [row] = dbState.insertedActionIntentValues;
    expect(row!.originPrincipalKind).toBe('oauth_grant');
    expect(row!.originAuthEpoch).toBe(5);
  });

  it.each([
    ['missing', undefined],
    ['not an integer', 1.5],
  ])('refuses an oauth_grant mcp_api intent whose auth epoch is %s, before insert', async (_label, epoch) => {
    fourEyes();
    intentApproversState.resolveIntentApprovers.mockResolvedValue([APPROVER_1]);
    await expect(createActionIntent(
      makeAuth({ principal: { kind: 'oauth_grant', grantId: 'grant-1' } }),
      mcpInput({ originAuthEpoch: epoch }),
    )).rejects.toMatchObject({ code: 'principal_not_supported' });
    expect(dbState.insertedActionIntentValues).toHaveLength(0);
  });

  it('never stores originAuthEpoch on an api_key mcp_api intent or a chat intent', async () => {
    fourEyes();
    intentApproversState.resolveIntentApprovers.mockResolvedValue([APPROVER_1]);
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: 'i-key' }));
    dbState.insertApprovalRequestsResults.push([{ id: 'a-key' }]);
    await createActionIntent(makeAuth({ principal: KEY_A }), mcpInput({ originAuthEpoch: 5 }));
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: 'i-chat-epoch' }));
    dbState.insertApprovalRequestsResults.push([{ id: 'a-chat-epoch' }]);
    await createActionIntent(makeAuth(), baseInput({ idempotencyKey: 'chat-epoch', originAuthEpoch: 5 }));
    const [key, chat] = dbState.insertedActionIntentValues;
    expect(key!.originAuthEpoch).toBeNull();
    expect(chat!.originAuthEpoch).toBeNull();
  });

  it('supervised mcp_api intent notifies its requester (headless: nobody watches a chat pane)', async () => {
    supervised();
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([]);
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: 'i-sup' }));
    dbState.insertApprovalRequestsResults.push([{ id: 'a-sup' }]);
    await createActionIntent(makeAuth({ principal: KEY_A }), mcpInput());
    expect(notifyState.createNotification).toHaveBeenCalled();
  });

  it('supervised chat intent still does not notify; a user-session mcp_api intent keeps that rule too', async () => {
    supervised();
    intentApproversState.resolveIntentApprovers.mockResolvedValue([]);
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: 'i-chat-sup' }));
    dbState.insertApprovalRequestsResults.push([{ id: 'a-chat-sup' }]);
    await createActionIntent(makeAuth(), baseInput({ idempotencyKey: 'k-chat-sup' }));
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: 'i-op-sup' }));
    dbState.insertApprovalRequestsResults.push([{ id: 'a-op-sup' }]);
    await createActionIntent(makeAuth(), baseInput({ idempotencyKey: 'k-op-sup', source: 'mcp_api' }));
    expect(notifyState.createNotification).not.toHaveBeenCalled();
  });

  it('four_eyes mcp_api intent notifies its approvers (regression)', async () => {
    fourEyes();
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([APPROVER_1]);
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: 'i-4e' }));
    dbState.insertApprovalRequestsResults.push([{ id: 'a-4e' }]);
    await createActionIntent(makeAuth({ principal: KEY_A }), mcpInput());
    expect(notifyState.createNotification).toHaveBeenCalled();
  });

  it('beforeInsert (churn charge) runs when a new row is about to be inserted', async () => {
    fourEyes();
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([APPROVER_1]);
    dbState.selectActionIntentsResults.push([]); // pre-insert live lookup: none
    dbState.insertActionIntentsResults.push(echoInsertedIntent({ id: 'i-charge' }));
    dbState.insertApprovalRequestsResults.push([{ id: 'a-charge' }]);
    const beforeInsert = vi.fn(async () => undefined);
    await createActionIntent(makeAuth({ principal: KEY_A }), mcpInput({ beforeInsert }));
    expect(beforeInsert).toHaveBeenCalledTimes(1);
  });

  it('beforeInsert is NOT charged for a replay of a live intent', async () => {
    fourEyes();
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([APPROVER_1]);
    dbState.selectActionIntentsResults.push([liveMcpRow()]); // pre-insert live lookup: hit
    dbState.insertActionIntentsResults.push([]);
    dbState.selectActionIntentsResults.push([liveMcpRow()]);
    dbState.selectApprovalRequestsResults.push([{ id: 'approval-existing', userId: APPROVER_1 }]);
    const beforeInsert = vi.fn(async () => undefined);
    const snap = await createActionIntent(makeAuth({ principal: KEY_A }), mcpInput({ beforeInsert }));
    expect(snap.id).toBe('intent-live-mcp');
    expect(beforeInsert).not.toHaveBeenCalled();
  });

  it('at the live cap the churn budget is not charged (advisory pre-check)', async () => {
    fourEyes();
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([APPROVER_1]);
    dbState.selectActionIntentsResults.push([]); // no live replay
    dbState.selectActionIntentsResults.push([{ n: 2 }]); // live count for this origin
    const beforeInsert = vi.fn(async () => undefined);
    await expect(createActionIntent(makeAuth({ principal: KEY_A }), mcpInput({ beforeInsert, maxLiveForOrigin: 2 })))
      .rejects.toMatchObject({ code: 'too_many_pending_actions' });
    expect(beforeInsert).not.toHaveBeenCalled();
  });

  it('a beforeInsert refusal propagates and nothing is inserted', async () => {
    fourEyes();
    intentApproversState.resolveIntentApprovers.mockResolvedValueOnce([APPROVER_1]);
    dbState.selectActionIntentsResults.push([]);
    const beforeInsert = vi.fn(async () => { throw new ActionIntentError('slow down', 'rate_limited'); });
    await expect(createActionIntent(makeAuth({ principal: KEY_A }), mcpInput({ beforeInsert })))
      .rejects.toMatchObject({ code: 'rate_limited' });
    expect(dbState.insertedActionIntentValues).toHaveLength(0);
  });
});
