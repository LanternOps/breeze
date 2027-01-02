import { describe, expect, it, vi, beforeEach } from 'vitest';

/**
 * #12956 W01 Task 8 — `CreateActionIntentInput.wispAssessment` (wave map C1,
 * C4) and the `runDeferredHumanFanout` CAS (wave map C1, status-path rows 5-6).
 *
 * Mock scaffolding follows `intentService.scope.test.ts`, with three additions:
 *  - the `onConflictDoNothing` argument is captured, so a case can assert WHICH
 *    unique index is the arbiter (the Wisp identity index vs the live index);
 *  - `db.update(...)` EVALUATES its `where` against an in-memory intent row, so
 *    the deferred fan-out CAS wins or loses exactly as Postgres would decide it
 *    from the predicate, not because a case queued an empty result;
 *  - every side effect a closed proposal must skip (proposal claim, script and
 *    ticket autonomy evaluators, policy-decide trigger) is a spy.
 */

const h = vi.hoisted(() => {
  const col = (name: string) => ({ name });
  const actionIntentsTbl = {
    id: col('id'),
    orgId: col('org_id'),
    idempotencyKey: col('idempotency_key'),
    status: col('status'),
    requestingAgentRunId: col('requesting_agent_run_id'),
    triggerKind: col('trigger_kind'),
    policyDecisionState: col('policy_decision_state'),
    expiresAt: col('expires_at'),
    releaseBy: col('release_by'),
    approvalExpiresAt: col('approval_expires_at'),
  };
  return {
    schema: {
      actionIntentsTbl,
      approvalRequestsTbl: { id: col('id'), intentId: col('intent_id'), userId: col('user_id') },
      intentOutboxTbl: { id: col('id'), intentId: col('intent_id') },
      aiAgentRunsTbl: {
        id: col('id'),
        agentId: col('agent_id'),
        orgId: col('org_id'),
        deviceId: col('device_id'),
        policySnapshot: col('policy_snapshot'),
        profile: col('profile'),
        grantId: col('grant_id'),
      },
      aiAgentsTbl: { id: col('id'), name: col('name') },
      devicesTbl: { id: col('id'), orgId: col('org_id'), siteId: col('site_id') },
    },
    // Column name -> row field, for the `where` evaluator below.
    fieldOf: {
      id: 'id',
      org_id: 'orgId',
      idempotency_key: 'idempotencyKey',
      status: 'status',
      requesting_agent_run_id: 'requestingAgentRunId',
      trigger_kind: 'triggerKind',
      policy_decision_state: 'policyDecisionState',
    } as Record<string, string>,
    state: {
      insertedIntents: [] as Record<string, unknown>[],
      onConflictArgs: [] as Array<{ target: Array<{ name: string }>; where?: unknown }>,
      /** When set, the intent insert returns no row (a conflict on the arbiter). */
      onConflictReturnsNothing: false,
      /** When set, the intent insert rejects with this error. */
      insertError: null as unknown,
      approvalInserts: [] as unknown[],
      approvalInsertResults: [] as unknown[][],
      outboxInserts: [] as Record<string, unknown>[],
      selectIntentResults: [] as unknown[][],
      selectIntentWheres: [] as unknown[],
      selectApprovalResults: [] as unknown[][],
      selectRunResults: [] as unknown[][],
      selectAgentResults: [] as unknown[][],
      selectDeviceResults: [] as unknown[][],
      /** The one row `db.update(actionIntents)` evaluates its predicate against. */
      intentRow: null as Record<string, unknown> | null,
      updateSets: [] as Record<string, unknown>[],
      updateWheres: [] as unknown[],
    },
    mocks: {
      checkGuardrails: vi.fn(),
      checkAgentGuardrails: vi.fn(),
      resolveWritableToolOrgId: vi.fn(),
      resolveIntentApprovers: vi.fn(async () => [] as string[]),
      resolveAgentIntentApprovers: vi.fn(async () => [] as string[]),
      resolveIntentTargetScope: vi.fn(async () => ({ kind: 'indirect' }) as unknown),
      createNotification: vi.fn(async () => 'notif-1'),
      getUserPushTokens: vi.fn(async () => []),
      dispatchApprovalPushToTokens: vi.fn(async () => ({ tokensFound: 0, dispatched: 0, errors: 0 })),
      recordActionIntentEvent: vi.fn(),
      computeEffectDigestOutcome: vi.fn(async () => ({ kind: 'not_applicable' }) as { kind: string }),
      policyDecideEnabled: vi.fn(() => false),
      sweepActEnabled: vi.fn(() => false),
      attemptPolicyDecision: vi.fn(async () => {}),
      evaluateScriptReviewerAutonomy: vi.fn(async () => ({ granted: false, reason: 'lane_disabled' })),
      evaluateTicketAutonomy: vi.fn(async () => ({ granted: false, reason: 'not_requested' })),
      consumeProposalForIntent: vi.fn(async () => true),
      loadProposalForRelease: vi.fn(async () => ({ id: 'proposal-1' }) as unknown),
      latestCompletedReview: vi.fn(async () => null),
      loadProposalGuardrailContext: vi.fn(async () => ({ proposal: { riskTier: 'high', strictHits: [] } })),
    },
  };
});

const { schema, state, mocks } = h;

function resultBox(getResult: () => unknown) {
  return {
    then: (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => Promise.resolve(getResult()).then(res, rej),
    catch: (rej: (e: unknown) => unknown) => Promise.resolve(getResult()).catch(rej),
    limit: vi.fn(() => resultBox(getResult)),
  };
}

type Pred = { op: string; args: unknown[] };
/** Evaluates the drizzle-orm mock predicates below against one row. */
function matches(pred: unknown, row: Record<string, unknown>): boolean {
  const p = pred as Pred;
  if (p.op === 'and') return p.args.every((a) => matches(a, row));
  if (p.op === 'eq') {
    const [column, value] = p.args as [{ name: string }, unknown];
    const field = h.fieldOf[column.name];
    if (!field) throw new Error(`where evaluator: unmapped column ${column.name}`);
    return row[field] === value;
  }
  if (p.op === 'inArray') {
    const [column, values] = p.args as [{ name: string }, unknown[]];
    const field = h.fieldOf[column.name];
    if (!field) throw new Error(`where evaluator: unmapped column ${column.name}`);
    return values.includes(row[field]);
  }
  throw new Error(`where evaluator: unsupported op ${p.op}`);
}

vi.mock('../../db', () => ({
  db: {
    insert: vi.fn((table: unknown) => ({
      values: vi.fn((values: unknown) => {
        if (table === h.schema.actionIntentsTbl) {
          const v = values as Record<string, unknown>;
          h.state.insertedIntents.push(v);
          return {
            onConflictDoNothing: vi.fn((arg: { target: Array<{ name: string }>; where?: unknown }) => {
              h.state.onConflictArgs.push(arg);
              return {
                returning: vi.fn(async () => {
                  if (h.state.insertError) throw h.state.insertError;
                  return h.state.onConflictReturnsNothing
                  ? []
                  : [{
                    id: 'intent-new',
                    partnerId: null,
                    requestedByUserId: null,
                    status: 'pending_approval',
                    errorCode: null,
                    result: null,
                    createdAt: new Date(),
                    ...v,
                  }];
                }),
              };
            }),
          };
        }
        if (table === h.schema.approvalRequestsTbl) {
          h.state.approvalInserts.push(values);
          return { returning: vi.fn(async () => h.state.approvalInsertResults.shift() ?? []) };
        }
        if (table === h.schema.intentOutboxTbl) {
          h.state.outboxInserts.push(values as Record<string, unknown>);
          return Promise.resolve(undefined);
        }
        throw new Error('unexpected insert table in mock');
      }),
    })),
    select: vi.fn(() => ({
      from: vi.fn((table: unknown) => ({
        where: vi.fn((where: unknown) => {
          if (table === h.schema.actionIntentsTbl) {
            h.state.selectIntentWheres.push(where);
            return resultBox(() => h.state.selectIntentResults.shift() ?? []);
          }
          if (table === h.schema.approvalRequestsTbl) return resultBox(() => h.state.selectApprovalResults.shift() ?? []);
          if (table === h.schema.aiAgentRunsTbl) return resultBox(() => h.state.selectRunResults.shift() ?? []);
          if (table === h.schema.aiAgentsTbl) return resultBox(() => h.state.selectAgentResults.shift() ?? []);
          if (table === h.schema.devicesTbl) return resultBox(() => h.state.selectDeviceResults.shift() ?? []);
          throw new Error('unexpected select table in mock');
        }),
      })),
    })),
    update: vi.fn((table: unknown) => ({
      set: vi.fn((set: Record<string, unknown>) => ({
        where: vi.fn((where: unknown) => ({
          returning: vi.fn(async () => {
            if (table !== h.schema.actionIntentsTbl) throw new Error('unexpected update table in mock');
            h.state.updateSets.push(set);
            h.state.updateWheres.push(where);
            const row = h.state.intentRow;
            if (!row || !matches(where, row)) return [];
            Object.assign(row, set);
            return [{ ...row }];
          }),
        })),
      })),
    })),
  },
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  runOutsideDbContext: vi.fn(<T,>(fn: () => T): T => fn()),
}));

vi.mock('../../db/schema/actionIntents', () => ({
  actionIntents: h.schema.actionIntentsTbl,
  intentOutbox: h.schema.intentOutboxTbl,
}));
vi.mock('../../db/schema/approvals', () => ({ approvalRequests: h.schema.approvalRequestsTbl }));
vi.mock('../../db/schema/aiAgents', () => ({ aiAgents: h.schema.aiAgentsTbl, aiAgentRuns: h.schema.aiAgentRunsTbl }));
vi.mock('../../db/schema/devices', () => ({ devices: h.schema.devicesTbl }));
vi.mock('../auditService', () => ({ createAuditLogAsync: vi.fn(async () => {}) }));
vi.mock('./scriptReviewerAutonomy', () => ({
  evaluateScriptReviewerAutonomy: h.mocks.evaluateScriptReviewerAutonomy,
  revalidateScriptReviewerEvidence: vi.fn(async () => ({ ok: false, reason: 'lane_disabled' })),
}));
vi.mock('./ticketAutonomy', () => ({ evaluateTicketAutonomy: h.mocks.evaluateTicketAutonomy }));
vi.mock('../scriptProposals', () => ({
  consumeProposalForIntent: h.mocks.consumeProposalForIntent,
  loadProposalForRelease: h.mocks.loadProposalForRelease,
  latestCompletedReview: h.mocks.latestCompletedReview,
  loadProposalGuardrailContext: h.mocks.loadProposalGuardrailContext,
}));
vi.mock('./intentApprovers', () => ({
  resolveIntentApprovers: h.mocks.resolveIntentApprovers,
  resolveAgentIntentApprovers: h.mocks.resolveAgentIntentApprovers,
  resolveIntentTargetScope: h.mocks.resolveIntentTargetScope,
  isOrgWideGovernanceIntent: () => false,
  DEVICE_COMPLETE_TARGET_TOOLS: new Set(['execute_command', 'manage_services', 'remediate_vulnerability', 'run_script']),
}));
vi.mock('../../middleware/auth', () => ({
  dbAccessContextFromAuth: vi.fn((auth: { scope: string; orgId: string | null; accessibleOrgIds: string[] | null; user: { id: string } }) => ({
    scope: auth.scope,
    orgId: auth.orgId,
    accessibleOrgIds: auth.accessibleOrgIds,
    userId: auth.user.id,
  })),
}));
vi.mock('../aiTools', () => ({ aiTools: new Map(), resolveWritableToolOrgId: h.mocks.resolveWritableToolOrgId }));
vi.mock('../aiGuardrails', () => ({
  checkGuardrails: h.mocks.checkGuardrails,
  checkAgentGuardrails: h.mocks.checkAgentGuardrails,
}));
vi.mock('../permissions', () => ({
  getUserPermissions: vi.fn(async () => null),
  userCanDecideApprovals: vi.fn(() => false),
}));
vi.mock('../expoPush', () => ({
  getUserPushTokens: h.mocks.getUserPushTokens,
  dispatchApprovalPushToTokens: h.mocks.dispatchApprovalPushToTokens,
}));
vi.mock('../userNotifications', () => ({ createNotification: h.mocks.createNotification }));
vi.mock('./metrics', () => ({ recordActionIntentEvent: h.mocks.recordActionIntentEvent }));
vi.mock('./effectDigest', () => ({
  computeEffectDigestOutcome: h.mocks.computeEffectDigestOutcome,
  EffectDigestUnresolvableError: class EffectDigestUnresolvableError extends Error {},
}));
vi.mock('../../config/env', () => ({
  policyDecideEnabled: h.mocks.policyDecideEnabled,
  sweepActEnabled: h.mocks.sweepActEnabled,
  flowApprovalTtlHours: () => 24,
}));
vi.mock('./policyDecide', () => ({ attemptPolicyDecision: h.mocks.attemptPolicyDecision }));
// #12956 W02 (wave map C7): the identity and the effect guard run against real
// Postgres in wispEffectGuard.integration.test.ts. Here they are seams, so a
// case can drive each guard outcome and see what createActionIntent does with it.
const guard = vi.hoisted(() => ({
  identityOk: true,
  resolveWispProposalIdentity: vi.fn(async () => ({
    ok: true as const, opKey: 'manage_services:restart', effectKey: `sha256:${'e'.repeat(64)}`, rule: 'case_insensitive' as const,
  })),
  runWispEffectGuard: vi.fn(async (): Promise<unknown> => ({ kind: 'free' })),
}));
vi.mock('../wisp/effectIdentity', () => ({
  wispEffectIdentity: vi.fn(() => (guard.identityOk
    ? { ok: true, opKey: 'manage_services:restart', effectKey: `sha256:${'e'.repeat(64)}` }
    : { ok: false, reason: 'op_key_too_long' })),
}));
vi.mock('./wispEffectGuard', () => ({
  resolveWispProposalIdentity: guard.resolveWispProposalIdentity,
  runWispEffectGuard: guard.runWispEffectGuard,
}));

vi.mock('drizzle-orm', () => ({
  eq: vi.fn((...args: unknown[]) => ({ op: 'eq', args })),
  and: vi.fn((...args: unknown[]) => ({ op: 'and', args })),
  inArray: vi.fn((...args: unknown[]) => ({ op: 'inArray', args })),
  sql: vi.fn((strings: TemplateStringsArray, ...values: unknown[]) => ({
    op: 'sql',
    text: String.raw({ raw: strings }, ...values.map((v) => (v as { name?: string } | null)?.name ?? '?')),
  })),
}));

// ---------------------------------------------------------------------------
// Import under test (after mocks)
// ---------------------------------------------------------------------------

import { createActionIntent, runDeferredHumanFanout, type CreateActionIntentInput } from './intentService';

const ORG_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG_ID = '1e1e1e1e-1e1e-4e1e-8e1e-1e1e1e1e1e1e';
const USER_ID = '22222222-2222-4222-8222-222222222222';
const PARTNER_ID = '55555555-5555-4555-8555-555555555555';
const AGENT_ID = '66666666-6666-4666-8666-666666666666';
const RUN = '77777777-7777-4777-8777-777777777777';
const GRANT_ID = '44444444-4444-4444-8444-444444444444';
const DEV = '99999999-9999-4999-8999-999999999999';
const OTHER_DEV = '88888888-8888-4888-8888-888888888888';
const SITE_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const C1 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const APPROVER_1 = '33333333-3333-4333-8333-333333333333';
const API_KEY_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PROPOSAL_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

type Auth = Parameters<typeof createActionIntent>[0];

const agentAuth = {
  principal: { kind: 'ai_agent', agentId: AGENT_ID, runId: RUN },
  user: { id: AGENT_ID, email: `agent+${AGENT_ID}@breeze.internal`, name: 'Assessment agent' },
  orgId: ORG_ID,
  partnerId: PARTNER_ID,
  scope: 'organization' as const,
  accessibleOrgIds: [ORG_ID],
} as unknown as Auth;

const userAuth = {
  principal: { kind: 'user_session' },
  user: { id: USER_ID, email: 'req@example.com', name: 'Requester' },
  orgId: ORG_ID,
  partnerId: PARTNER_ID,
  scope: 'organization' as const,
  accessibleOrgIds: [ORG_ID],
} as unknown as Auth;

const mcpAuth = {
  principal: { kind: 'api_key', apiKeyId: API_KEY_ID },
  user: { id: USER_ID, email: 'req@example.com', name: 'Requester' },
  orgId: ORG_ID,
  partnerId: PARTNER_ID,
  scope: 'organization' as const,
  accessibleOrgIds: [ORG_ID],
} as unknown as Auth;

const base: CreateActionIntentInput = {
  toolName: 'manage_services',
  input: { action: 'restart', deviceId: DEV, serviceName: 'Spooler' },
  source: 'ai_agent',
  orgId: ORG_ID,
};

const mcpBase: CreateActionIntentInput = {
  toolName: 'manage_services',
  input: { action: 'restart', deviceId: DEV, serviceName: 'Spooler' },
  source: 'mcp_api',
  orgId: ORG_ID,
};

const wisp = (o: Record<string, unknown> = {}) => ({
  wispAssessment: { level: 'ask' as const, reason: 'grant_live:ask', ordinal: 0, concernId: C1, ...o },
  scope: { deviceId: DEV },
}) as Pick<CreateActionIntentInput, 'wispAssessment' | 'scope'>;

/** An assessment run under a grant, forced shadow like every real one. */
let run: Record<string, unknown>;
function makeRun(overrides: Record<string, unknown> = {}) {
  return {
    id: RUN,
    agentId: AGENT_ID,
    orgId: ORG_ID,
    deviceId: null,
    profile: 'assessment',
    grantId: GRANT_ID,
    taskId: null,
    taskStepKey: null,
    modeAtStart: 'shadow',
    policySnapshot: {
      schemaVersion: 1,
      agentId: AGENT_ID,
      kind: 'assessment',
      effective: {
        enabled: true,
        mode: 'shadow',
        toolAllowlist: ['manage_services', 'run_script'],
        protectedResources: { services: [], paths: [], registryKeys: [], deviceTags: [] },
      },
      provenance: {},
      resolvedAt: new Date().toISOString(),
    },
    ...overrides,
  };
}

/** Queues the run -> agent -> scoped-device system reads the agent branch performs. */
function queueAgentContext(scopedDevice: unknown[] = [{ id: DEV, orgId: ORG_ID, siteId: SITE_ID, hostname: 'host-1', displayName: null }]) {
  state.selectRunResults.push([run]);
  state.selectAgentResults.push([{ id: AGENT_ID, name: 'Assessment agent' }]);
  state.selectDeviceResults.push(scopedDevice);
}

function namesOf(target: Array<{ name: string }> | undefined): string[] {
  return (target ?? []).map((c) => c.name);
}

/** Every literal parameter anywhere inside a mock predicate tree. */
function paramsOf(pred: unknown): unknown[] {
  if (!pred || typeof pred !== 'object') return [];
  const p = pred as Pred;
  if (!Array.isArray(p.args)) return [];
  return p.args.flatMap((a) => {
    if (a && typeof a === 'object' && 'name' in (a as object)) return [];
    if (Array.isArray(a)) return a;
    if (a && typeof a === 'object' && 'op' in (a as object)) return paramsOf(a);
    return [a];
  });
}

function reset() {
  state.insertedIntents.length = 0;
  state.onConflictArgs.length = 0;
  state.onConflictReturnsNothing = false;
  state.insertError = null;
  state.approvalInserts.length = 0;
  state.approvalInsertResults.length = 0;
  state.outboxInserts.length = 0;
  state.selectIntentResults.length = 0;
  state.selectIntentWheres.length = 0;
  state.selectApprovalResults.length = 0;
  state.selectRunResults.length = 0;
  state.selectAgentResults.length = 0;
  state.selectDeviceResults.length = 0;
  state.intentRow = null;
  state.updateSets.length = 0;
  state.updateWheres.length = 0;
}

beforeEach(() => {
  reset();
  vi.clearAllMocks();
  guard.identityOk = true;
  guard.runWispEffectGuard.mockResolvedValue({ kind: 'free' });
  run = makeRun();
  mocks.resolveWritableToolOrgId.mockReturnValue({ orgId: ORG_ID });
  mocks.checkGuardrails.mockReturnValue({
    tier: 3,
    allowed: true,
    requiresApproval: true,
    approvalScope: 'supervised',
    description: 'Restart a service',
  });
  mocks.checkAgentGuardrails.mockReturnValue({
    tier: 3,
    allowed: false,
    requiresApproval: true,
    disposition: 'propose',
    description: 'Restart a service',
  });
  mocks.resolveIntentApprovers.mockResolvedValue([]);
  mocks.resolveAgentIntentApprovers.mockResolvedValue([APPROVER_1]);
  mocks.resolveIntentTargetScope.mockResolvedValue({ kind: 'devices', siteIds: [SITE_ID] });
  mocks.computeEffectDigestOutcome.mockResolvedValue({ kind: 'not_applicable' });
  mocks.policyDecideEnabled.mockReturnValue(false);
  mocks.sweepActEnabled.mockReturnValue(false);
  mocks.evaluateScriptReviewerAutonomy.mockResolvedValue({ granted: false, reason: 'lane_disabled' });
  mocks.evaluateTicketAutonomy.mockResolvedValue({ granted: false, reason: 'not_requested' });
  mocks.consumeProposalForIntent.mockResolvedValue(true);
  mocks.loadProposalForRelease.mockResolvedValue({ id: PROPOSAL_ID });
  mocks.latestCompletedReview.mockResolvedValue(null);
  mocks.loadProposalGuardrailContext.mockResolvedValue({ proposal: { riskTier: 'high', strictHits: [] } });
  state.approvalInsertResults.push([{ id: 'approval-1' }]);
});

// ---------------------------------------------------------------------------
// Input guards
// ---------------------------------------------------------------------------

describe('createActionIntent — wispAssessment input guards', () => {
  it('refuses wispAssessment from a run that is not an assessment under a grant', async () => {
    run = makeRun({ profile: 'full', grantId: null });
    queueAgentContext();
    await expect(createActionIntent(agentAuth, { ...base, ...wisp() })).rejects.toMatchObject({ code: 'wisp_input_invalid' });
    expect(state.insertedIntents).toHaveLength(0);
  });

  it('refuses wispAssessment from an assessment run bound to a device', async () => {
    // Assessment runs are device-less; a device-bound run would let a
    // proposal with no resolved target inherit the run's device.
    run = makeRun({ deviceId: DEV });
    state.selectRunResults.push([run]);
    state.selectAgentResults.push([{ id: AGENT_ID, name: 'Assessment agent' }]);
    // The run's own device read, then the scoped device.
    state.selectDeviceResults.push([{ siteId: SITE_ID }]);
    state.selectDeviceResults.push([{ id: DEV, orgId: ORG_ID, siteId: SITE_ID, hostname: 'host-1', displayName: null }]);
    await expect(createActionIntent(agentAuth, { ...base, ...wisp() })).rejects.toMatchObject({ code: 'wisp_input_invalid' });
    expect(state.insertedIntents).toHaveLength(0);
  });

  it('refuses wispAssessment from an assessment run with no grant', async () => {
    run = makeRun({ grantId: null });
    queueAgentContext();
    await expect(createActionIntent(agentAuth, { ...base, ...wisp() })).rejects.toMatchObject({ code: 'wisp_input_invalid' });
    expect(state.insertedIntents).toHaveLength(0);
  });

  it.each([
    ['a human principal', userAuth, { source: 'chat' }],
    ['a wisp_assessment trigger without wispAssessment', agentAuth, { wispAssessment: undefined, trigger: { kind: 'wisp_assessment' } }],
    ['a trigger alongside wispAssessment', agentAuth, { trigger: { kind: 'alert' } }],
    ['an explicit key alongside wispAssessment', agentAuth, { idempotencyKey: 'k' }],
    ['a reason over 200 chars', agentAuth, wisp({ reason: 'x'.repeat(201) })],
    ['an empty reason', agentAuth, wisp({ reason: '' })],
    ['a level that is not built (full_auto)', agentAuth, wisp({ level: 'full_auto' })],
    ['an unknown level', agentAuth, wisp({ level: 'yolo' })],
    ['a negative ordinal', agentAuth, wisp({ ordinal: -1 })],
    ['a fractional ordinal', agentAuth, wisp({ ordinal: 1.5 })],
    ['a concern id that is not a canonical UUID', agentAuth, wisp({ concernId: C1.toUpperCase() })],
    ['task context alongside wispAssessment', agentAuth, { task: { taskId: C1, taskStepKey: 's', operationKey: 'o', attemptOrdinal: 1 } }],
    ['ticket autonomy alongside wispAssessment', agentAuth, { autonomy: { kind: 'ticket_autonomy' } }],
  ] as Array<[string, Auth, Partial<CreateActionIntentInput>]>)('refuses %s', async (_n, auth, extra) => {
    queueAgentContext();
    await expect(createActionIntent(auth, { ...base, ...wisp(), ...extra })).rejects.toMatchObject({ code: 'wisp_input_invalid' });
    expect(state.insertedIntents).toHaveLength(0);
    expect(mocks.checkGuardrails).not.toHaveBeenCalled();
  });

  it('refuses a reserved key from an MCP caller', async () => {
    await expect(createActionIntent(mcpAuth, { ...mcpBase, idempotencyKey: `wisp-proposal:${RUN}:0` }))
      .rejects.toMatchObject({ code: 'idempotency_key_reserved' });
    expect(state.insertedIntents).toHaveLength(0);
  });

  it('refuses a reserved key from an agent caller without wispAssessment', async () => {
    queueAgentContext();
    await expect(createActionIntent(agentAuth, { ...base, scope: { deviceId: DEV }, idempotencyKey: 'wisp-proposal:R:0' }))
      .rejects.toMatchObject({ code: 'idempotency_key_reserved' });
    expect(state.insertedIntents).toHaveLength(0);
  });

  it('accepts an ordinary explicit key from an MCP caller (control)', async () => {
    const out = await createActionIntent(mcpAuth, { ...mcpBase, idempotencyKey: 'client-key-1' });
    expect(out.status).toBe('pending_approval');
    expect(state.insertedIntents[0]).toMatchObject({ idempotencyKey: 'client-key-1', assessmentAutonomy: null });
  });
});

// ---------------------------------------------------------------------------
// Ask first
// ---------------------------------------------------------------------------

describe('createActionIntent — wispAssessment at ask', () => {
  it('Ask: a scoped pending card, human_required, keyed by run and ordinal', async () => {
    queueAgentContext();
    const out = await createActionIntent(agentAuth, { ...base, ...wisp() });
    expect(out.status).toBe('pending_approval');
    expect(state.insertedIntents[0]).toMatchObject({
      triggerKind: 'wisp_assessment',
      triggerRefId: RUN,
      triggerKey: `wisp_assessment:concern:${C1}`,
      assessmentAutonomy: 'ask',
      assessmentAutonomyReason: 'grant_live:ask',
      idempotencyKey: `wisp-proposal:${RUN}:0`,
      scopeKind: 'device',
      scopeDeviceId: DEV,
      policyDecisionState: 'human_required',
      requestingAgentRunId: RUN,
      source: 'ai_agent',
    });
    expect(namesOf(state.onConflictArgs[0]?.target)).toEqual(['org_id', 'requesting_agent_run_id', 'idempotency_key']);
    expect(state.onConflictArgs[0]?.where).toEqual({ op: 'sql', text: "trigger_kind = 'wisp_assessment'" });
    expect(state.approvalInserts.length).toBeGreaterThan(0);
    expect(state.outboxInserts).toEqual([expect.objectContaining({ eventType: 'intent_created' })]);
    expect(mocks.createNotification).toHaveBeenCalled();
  });

  // #12956 W03b (D2, B1): a level the grant may store is recorded as resolved.
  // Creation is otherwise the Ask card, unchanged: human_required, approvers
  // fanned out and notified, intent_created written, no policy attempt.
  it('Act within policy: recorded as such, and still exactly the Ask card (card first)', async () => {
    queueAgentContext();
    mocks.policyDecideEnabled.mockReturnValue(true);
    const out = await createActionIntent(agentAuth, {
      ...base,
      ...wisp({ level: 'act_within_policy', reason: 'grant_live:act_within_policy' }),
    });
    expect(out.status).toBe('pending_approval');
    expect(state.insertedIntents[0]).toMatchObject({
      triggerKind: 'wisp_assessment',
      assessmentAutonomy: 'act_within_policy',
      assessmentAutonomyReason: 'grant_live:act_within_policy',
      policyDecisionState: 'human_required',
    });
    expect(state.approvalInserts.length).toBeGreaterThan(0);
    expect(state.outboxInserts).toEqual([expect.objectContaining({ eventType: 'intent_created' })]);
    expect(mocks.createNotification).toHaveBeenCalled();
    expect(mocks.attemptPolicyDecision).not.toHaveBeenCalled();
  });

  it('a concern-less proposal has no trigger key', async () => {
    queueAgentContext();
    await createActionIntent(agentAuth, { ...base, ...wisp({ concernId: null, ordinal: 2 }) });
    expect(state.insertedIntents[0]).toMatchObject({ triggerKey: null, idempotencyKey: `wisp-proposal:${RUN}:2` });
  });

  it('Ask is never policy-decided, even for an unscoped proposal from a run recorded as act', async () => {
    // Every real assessment run is forced shadow at admission; this pins that
    // W01 does not depend on it alone.
    run = makeRun({ modeAtStart: 'act' });
    mocks.policyDecideEnabled.mockReturnValue(true);
    state.selectRunResults.push([run]);
    state.selectAgentResults.push([{ id: AGENT_ID, name: 'Assessment agent' }]);
    const out = await createActionIntent(agentAuth, {
      ...base,
      wispAssessment: { level: 'ask', reason: 'grant_live:ask', ordinal: 0, concernId: C1 },
    });
    expect(out.status).toBe('pending_approval');
    expect(state.insertedIntents[0]).toMatchObject({ policyDecisionState: 'human_required' });
    expect(state.approvalInserts.length).toBeGreaterThan(0);
    expect(mocks.attemptPolicyDecision).not.toHaveBeenCalled();
  });

  it('an Ask run_script proposal is never script-lane approved, even from a run recorded as act', async () => {
    run = makeRun({ modeAtStart: 'act' });
    mocks.evaluateScriptReviewerAutonomy.mockResolvedValue({ granted: true, reason: 'granted' } as never);
    queueAgentContext();
    const out = await createActionIntent(agentAuth, {
      ...base,
      toolName: 'run_script',
      input: { proposalId: PROPOSAL_ID, deviceIds: [DEV] },
      ...wisp(),
    });
    expect(mocks.evaluateScriptReviewerAutonomy).not.toHaveBeenCalled();
    expect(out.status).toBe('pending_approval');
    expect(state.insertedIntents[0]).toMatchObject({ policyDecisionState: 'human_required' });
  });

  it('a live-index unique violation on a Wisp proposal is idempotency_race, not fanout_failed', async () => {
    queueAgentContext();
    state.insertError = Object.assign(new Error('Failed query'), {
      cause: Object.assign(new Error('duplicate key value violates unique constraint'), {
        code: '23505', constraint_name: 'action_intents_org_idem_uniq',
      }),
    });
    const err = await createActionIntent(agentAuth, { ...base, ...wisp() }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'idempotency_race' });
  });

  it('a unique violation on another constraint, or for a non-Wisp caller, is still fanout_failed (control)', async () => {
    const pgErr = (constraint: string) => Object.assign(new Error('Failed query'), {
      cause: Object.assign(new Error('duplicate key'), { code: '23505', constraint_name: constraint }),
    });
    queueAgentContext();
    state.insertError = pgErr('some_other_uniq');
    await expect(createActionIntent(agentAuth, { ...base, ...wisp() })).rejects.toMatchObject({ code: 'fanout_failed' });

    reset();
    run = makeRun({ profile: 'full', grantId: null });
    queueAgentContext();
    state.insertError = pgErr('action_intents_org_idem_uniq');
    await expect(createActionIntent(agentAuth, { ...base, scope: { deviceId: DEV } })).rejects.toMatchObject({ code: 'fanout_failed' });
  });

  it('a non-Wisp agent caller still uses the live arbiter and stamps no level', async () => {
    run = makeRun({ profile: 'full', grantId: null });
    queueAgentContext();
    await createActionIntent(agentAuth, { ...base, scope: { deviceId: DEV } });
    expect(namesOf(state.onConflictArgs[0]?.target)).toEqual(['org_id', 'idempotency_key']);
    expect(state.onConflictArgs[0]?.where).toEqual({ op: 'sql', text: "status IN ('pending_approval', 'approved', 'executing')" });
    expect(state.insertedIntents[0]).toMatchObject({ assessmentAutonomy: null, assessmentAutonomyReason: null, triggerKind: null });
    expect(String(state.insertedIntents[0]?.idempotencyKey).startsWith('wisp-proposal:')).toBe(false);
  });

  it('an ask conflict replay returns the existing pending row without a fan-out', async () => {
    queueAgentContext();
    state.onConflictReturnsNothing = true;
    state.selectIntentResults.push([{
      id: 'first',
      status: 'pending_approval',
      errorCode: null,
      actionName: 'manage_services',
      argumentDigest: 'digest-of-the-first-proposal',
      source: 'ai_agent',
      expiresAt: new Date(),
      approvalExpiresAt: new Date(),
      result: null,
    }]);
    state.selectApprovalResults.push([{ id: 'approval-existing', userId: APPROVER_1 }]);
    const out = await createActionIntent(agentAuth, { ...base, ...wisp() });
    expect(out).toMatchObject({ id: 'first', replayed: true, status: 'pending_approval', approvalRequestIds: ['approval-existing'] });
    expect(paramsOf(state.selectIntentWheres[0])).toEqual([ORG_ID, RUN, `wisp-proposal:${RUN}:0`, 'wisp_assessment']);
    expect(state.approvalInserts).toHaveLength(0);
    expect(state.outboxInserts).toHaveLength(0);
    expect(mocks.createNotification).not.toHaveBeenCalled();
    expect(mocks.recordActionIntentEvent).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// W02: identity and the effect guard (wave map C7)
// ---------------------------------------------------------------------------

describe('createActionIntent — the effect guard (W02)', () => {
  const holderRow = {
    id: 'holder',
    status: 'pending_approval',
    errorCode: null,
    actionName: 'manage_services',
    argumentDigest: 'digest-of-the-holder',
    source: 'ai_agent',
    expiresAt: new Date(),
    approvalExpiresAt: new Date(),
    result: null,
  };

  it('stamps the op and effect keys from the full arguments on the insert', async () => {
    queueAgentContext();
    await createActionIntent(agentAuth, { ...base, ...wisp() });
    expect(guard.resolveWispProposalIdentity).toHaveBeenCalledWith({
      orgId: ORG_ID, deviceId: DEV, toolName: 'manage_services', fullArgs: base.input,
    });
    expect(state.insertedIntents[0]).toMatchObject({
      wispOpKey: 'manage_services:restart',
      wispEffectKey: `sha256:${'e'.repeat(64)}`,
    });
  });

  it('guards on the scoped device, with the record-only flag of the new proposal', async () => {
    queueAgentContext();
    await createActionIntent(agentAuth, { ...base, ...wisp({ level: 'record_only' }) });
    expect(guard.runWispEffectGuard).toHaveBeenCalledWith(expect.objectContaining({
      orgId: ORG_ID, deviceId: DEV, effectKey: `sha256:${'e'.repeat(64)}`, rule: 'case_insensitive', newIsRecordOnly: true,
    }));
  });

  it('a guarded proposal stores nothing and returns the holder as effectGuardedBy', async () => {
    queueAgentContext();
    guard.runWispEffectGuard.mockResolvedValue({ kind: 'guarded', holder: { intentId: 'holder', status: 'pending_approval' } });
    state.selectIntentResults.push([holderRow]);
    const out = await createActionIntent(agentAuth, { ...base, ...wisp() });
    expect(out).toMatchObject({
      id: 'holder',
      replayed: true,
      approvalRequestIds: [],
      effectGuardedBy: { intentId: 'holder', status: 'pending_approval' },
    });
    expect(state.insertedIntents).toHaveLength(0);
    expect(state.approvalInserts).toHaveLength(0);
    expect(state.outboxInserts).toHaveLength(0);
    expect(mocks.createNotification).not.toHaveBeenCalled();
    expect(mocks.recordActionIntentEvent).not.toHaveBeenCalled();
  });

  it('the own row read under the lock is a plain replay (no effectGuardedBy)', async () => {
    queueAgentContext();
    guard.runWispEffectGuard.mockResolvedValue({ kind: 'own', own: { ...holderRow, id: 'mine' } });
    state.selectApprovalResults.push([{ id: 'approval-mine', userId: APPROVER_1 }]);
    const out = await createActionIntent(agentAuth, { ...base, ...wisp() });
    expect(out).toMatchObject({ id: 'mine', replayed: true, approvalRequestIds: ['approval-mine'] });
    expect(out.effectGuardedBy).toBeUndefined();
    expect(state.insertedIntents).toHaveLength(0);
  });

  it('a guard that throws is a fault: nothing stored, fanout_failed', async () => {
    queueAgentContext();
    guard.runWispEffectGuard.mockRejectedValue(new Error('lock wait'));
    await expect(createActionIntent(agentAuth, { ...base, ...wisp() })).rejects.toMatchObject({ code: 'fanout_failed' });
    expect(state.insertedIntents).toHaveLength(0);
  });

  it('an unkeyable proposal is refused wisp_effect_unkeyable before any read', async () => {
    guard.identityOk = false;
    await expect(createActionIntent(agentAuth, { ...base, ...wisp() })).rejects.toMatchObject({ code: 'wisp_effect_unkeyable' });
    expect(state.selectRunResults).toHaveLength(0);
    expect(guard.runWispEffectGuard).not.toHaveBeenCalled();
    expect(state.insertedIntents).toHaveLength(0);
  });

  it('a non-Wisp caller is never keyed or guarded (control)', async () => {
    state.selectRunResults.push([makeRun({ profile: null, grantId: null })]);
    state.selectAgentResults.push([{ id: AGENT_ID, name: 'Assessment agent' }]);
    state.selectDeviceResults.push([{ id: DEV, orgId: ORG_ID, siteId: SITE_ID, hostname: 'host-1', displayName: null }]);
    await createActionIntent(agentAuth, { ...base, scope: { deviceId: DEV } });
    expect(guard.resolveWispProposalIdentity).not.toHaveBeenCalled();
    expect(guard.runWispEffectGuard).not.toHaveBeenCalled();
    expect(state.insertedIntents[0]).toMatchObject({ wispOpKey: null, wispEffectKey: null });
  });
});

// ---------------------------------------------------------------------------
// Record only
// ---------------------------------------------------------------------------

describe('createActionIntent — wispAssessment at record_only', () => {
  const scriptProposal = {
    toolName: 'run_script',
    input: { proposalId: PROPOSAL_ID, deviceIds: [DEV] },
  };

  it('Record only: inserted closed, with no side effects', async () => {
    queueAgentContext();
    const before = Date.now();
    const out = await createActionIntent(agentAuth, {
      ...base,
      ...scriptProposal,
      ...wisp({ level: 'record_only', reason: 'grant_live:record_only' }),
    });
    expect(out).toMatchObject({ status: 'cancelled', errorCode: 'wisp_record_only', approvalRequestIds: [], replayed: false });
    const row = state.insertedIntents[0]!;
    expect(row).toMatchObject({
      status: 'cancelled',
      errorCode: 'wisp_record_only',
      policyDecisionState: 'human_required',
      policyAuthorizationKey: null,
      policySnapshotDigest: null,
      policyClassificationVersion: null,
      policyReservationId: null,
      policyKillEpoch: null,
      decidedByUserId: null,
      decidedVia: null,
      decidedAssuranceLevel: null,
      releaseBy: null,
      result: null,
      triggerKind: 'wisp_assessment',
      triggerRefId: RUN,
      triggerKey: `wisp_assessment:concern:${C1}`,
      assessmentAutonomy: 'record_only',
      assessmentAutonomyReason: 'grant_live:record_only',
      idempotencyKey: `wisp-proposal:${RUN}:0`,
      actionName: 'run_script',
      scopeDeviceId: DEV,
    });
    // Insert time, once, for all three.
    expect(row.decidedAt).toBeInstanceOf(Date);
    expect((row.decidedAt as Date).getTime()).toBeGreaterThanOrEqual(before);
    expect(row.expiresAt).toEqual(row.decidedAt);
    expect(row.approvalExpiresAt).toEqual(row.decidedAt);
    expect(row.correlationId).toMatch(/^[0-9a-f-]{36}$/);
    expect(namesOf(state.onConflictArgs[0]?.target)).toEqual(['org_id', 'requesting_agent_run_id', 'idempotency_key']);
    // No side effects (wave map C1).
    expect(state.approvalInserts).toHaveLength(0);
    expect(state.outboxInserts).toHaveLength(0);
    expect(mocks.consumeProposalForIntent).not.toHaveBeenCalled();
    expect(mocks.loadProposalForRelease).not.toHaveBeenCalled();
    expect(mocks.evaluateScriptReviewerAutonomy).not.toHaveBeenCalled();
    expect(mocks.evaluateTicketAutonomy).not.toHaveBeenCalled();
    expect(mocks.attemptPolicyDecision).not.toHaveBeenCalled();
    expect(mocks.createNotification).not.toHaveBeenCalled();
    expect(mocks.dispatchApprovalPushToTokens).not.toHaveBeenCalled();
    // The existing post-commit audit reports the cancelled row, once.
    expect(mocks.recordActionIntentEvent).toHaveBeenCalledTimes(1);
    expect(mocks.recordActionIntentEvent).toHaveBeenCalledWith(expect.objectContaining({
      outcome: 'cancelled',
      intentId: 'intent-new',
      details: expect.objectContaining({ errorCode: 'wisp_record_only', triggerKind: 'wisp_assessment' }),
    }));
  });

  it('the same proposal at ask runs the card path the record-only case skips (control)', async () => {
    queueAgentContext();
    await createActionIntent(agentAuth, { ...base, ...scriptProposal, ...wisp() });
    expect(mocks.consumeProposalForIntent).toHaveBeenCalledWith(expect.anything(), PROPOSAL_ID, 'intent-new');
    // The script-reviewer lane is skipped for every Wisp proposal, Ask included.
    expect(mocks.evaluateScriptReviewerAutonomy).not.toHaveBeenCalled();
    expect(mocks.evaluateTicketAutonomy).toHaveBeenCalled();
    expect(state.approvalInserts.length).toBeGreaterThan(0);
    expect(state.outboxInserts.length).toBeGreaterThan(0);
  });

  it('a conflict on the proposal identity returns the existing row, in any status', async () => {
    queueAgentContext();
    state.onConflictReturnsNothing = true;
    state.selectIntentResults.push([{
      id: 'first',
      status: 'cancelled',
      errorCode: 'wisp_refused:agent_policy_denied',
      // A different first outcome: no identity-mismatch check, the first one is final.
      actionName: 'manage_services',
      argumentDigest: 'another-digest',
      source: 'ai_agent',
      expiresAt: new Date(),
      approvalExpiresAt: new Date(),
      result: null,
    }]);
    state.selectApprovalResults.push([]);
    const out = await createActionIntent(agentAuth, { ...base, ...scriptProposal, ...wisp({ level: 'record_only' }) });
    expect(out).toMatchObject({ id: 'first', replayed: true, status: 'cancelled', errorCode: 'wisp_refused:agent_policy_denied' });
    expect(state.approvalInserts).toHaveLength(0);
    expect(state.outboxInserts).toHaveLength(0);
    expect(mocks.recordActionIntentEvent).not.toHaveBeenCalled();
  });

  it('a conflict whose row cannot be read back is a fault (idempotency_race)', async () => {
    queueAgentContext();
    state.onConflictReturnsNothing = true;
    state.selectIntentResults.push([]);
    await expect(createActionIntent(agentAuth, { ...base, ...wisp({ level: 'record_only' }) }))
      .rejects.toMatchObject({ code: 'idempotency_race' });
  });

  it('Record only still runs every check a card runs: agent guardrails', async () => {
    queueAgentContext();
    mocks.checkAgentGuardrails.mockReturnValue({ tier: 3, allowed: false, disposition: 'deny', reason: 'denied' });
    await expect(createActionIntent(agentAuth, { ...base, ...wisp({ level: 'record_only' }) }))
      .rejects.toMatchObject({ code: 'agent_policy_denied' });
    expect(state.insertedIntents).toHaveLength(0);
  });

  it('Record only still runs every check a card runs: tier', async () => {
    queueAgentContext();
    mocks.checkGuardrails.mockReturnValue({ tier: 4, allowed: false, requiresApproval: false, reason: 'blocked' });
    await expect(createActionIntent(agentAuth, { ...base, ...wisp({ level: 'record_only' }) }))
      .rejects.toMatchObject({ code: 'tool_blocked' });
    expect(state.insertedIntents).toHaveLength(0);
  });

  it('Record only still runs every check a card runs: scope and arguments', async () => {
    queueAgentContext([{ id: DEV, orgId: OTHER_ORG_ID, siteId: SITE_ID }]);
    await expect(createActionIntent(agentAuth, { ...base, ...wisp({ level: 'record_only' }) }))
      .rejects.toMatchObject({ code: 'scope_device_invalid' });
    queueAgentContext();
    await expect(createActionIntent(agentAuth, {
      ...base,
      input: { action: 'restart', deviceId: OTHER_DEV, serviceName: 'Spooler' },
      ...wisp({ level: 'record_only' }),
    })).rejects.toMatchObject({ code: 'scope_argument_mismatch' });
    expect(state.insertedIntents).toHaveLength(0);
  });

  it('Record only still resolves the target and its approvers', async () => {
    queueAgentContext();
    mocks.resolveIntentTargetScope.mockRejectedValueOnce(new Error('device gone'));
    await expect(createActionIntent(agentAuth, { ...base, ...wisp({ level: 'record_only' }) }))
      .rejects.toMatchObject({ code: 'agent_target_invalid' });
    expect(state.insertedIntents).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// runDeferredHumanFanout CAS (wave map C1, status-path rows 5-6)
// ---------------------------------------------------------------------------

describe('runDeferredHumanFanout — never fans out a terminal intent', () => {
  const INTENT = 'intent-deferred';
  function intentRow(overrides: Record<string, unknown> = {}) {
    return {
      id: INTENT,
      orgId: ORG_ID,
      source: 'ai_agent',
      status: 'pending_approval',
      policyDecisionState: 'unattempted',
      requestedByUserId: null,
      requestingAgentRunId: RUN,
      requestingFlowRunId: null,
      taskId: null,
      scopeKind: 'device',
      scopeDeviceId: DEV,
      scopeTicketId: null,
      actionName: 'manage_services',
      arguments: { action: 'restart', deviceId: DEV, serviceName: 'Spooler' },
      argumentDigest: 'digest',
      requestingClientLabel: 'Agent',
      targetSummary: 'manage_services',
      impactSummary: 'Restart a service',
      riskTier: 3,
      approvalScope: 'supervised',
      errorCode: null,
      expiresAt: new Date(Date.now() + 60_000),
      approvalExpiresAt: new Date(Date.now() + 60_000),
      ...overrides,
    };
  }
  function queue(row: Record<string, unknown>) {
    state.intentRow = row;
    state.selectIntentResults.push([{ ...row }]);
    state.selectRunResults.push([{ id: RUN, agentId: AGENT_ID, orgId: ORG_ID, deviceId: null }]);
    state.selectDeviceResults.push([{ hostname: 'host-1', displayName: null }]);
  }

  it('fans out a pending unattempted intent (control)', async () => {
    queue(intentRow());
    await runDeferredHumanFanout(INTENT);
    expect(state.updateSets[0]).toEqual({ policyDecisionState: 'human_required' });
    expect(state.approvalInserts).toHaveLength(1);
    expect(state.intentRow).toMatchObject({ status: 'pending_approval', policyDecisionState: 'human_required' });
  });

  it.each(['cancelled', 'expired', 'rejected'])(
    'never fans out a terminal intent, even one still unattempted (%s)',
    async (status) => {
      queue(intentRow({ status, errorCode: status === 'cancelled' ? 'wisp_record_only' : null }));
      await runDeferredHumanFanout(INTENT);
      expect(paramsOf(state.updateWheres[0])).toContain('pending_approval');
      expect(state.approvalInserts).toHaveLength(0);
      expect(state.outboxInserts).toHaveLength(0);
      expect(state.updateSets).toHaveLength(1); // the lost CAS only
      expect(state.intentRow).toMatchObject({ status, policyDecisionState: 'unattempted' });
      expect(mocks.createNotification).not.toHaveBeenCalled();
      expect(mocks.recordActionIntentEvent).not.toHaveBeenCalled();
    },
  );

  it('never rewrites a terminal intent with no eligible approver (no cancel, no outbox)', async () => {
    mocks.resolveAgentIntentApprovers.mockResolvedValue([]);
    queue(intentRow({ status: 'expired' }));
    await runDeferredHumanFanout(INTENT);
    expect(state.approvalInserts).toHaveLength(0);
    expect(state.outboxInserts).toHaveLength(0);
    expect(state.updateSets).toHaveLength(1);
    expect(state.intentRow).toMatchObject({ status: 'expired', errorCode: null, policyDecisionState: 'unattempted' });
    expect(mocks.recordActionIntentEvent).not.toHaveBeenCalled();
  });
});
