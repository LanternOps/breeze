import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import { canonicalizeArguments, computeArgumentDigest } from '@breeze/shared/canonicalize';
import type { AgentReleaseAuthority } from '../services/actionIntents/agentReleaseAuthority';

// ---------------------------------------------------------------------------
// Hoisted shared mock state
// ---------------------------------------------------------------------------

/** The value the mocked canonical resolver returns — the worker must pass
 *  THIS through to the evidence row rather than rebuilding a key itself. */
const CANONICAL_OP_KEY = 'run_script:execute';

const { schema, dbState, dbMock, intentServiceMock, actorContextMock, tenantStatusMock, aiToolsMock, aiGuardrailsMock, toolSourcesMock, agentReleaseAuthorityMock, authMock, auditMock, metricsMock, sentryMock, toolTimeoutsMock, googleHeadlessMock, m365HeadlessMock, effectDigestMock, notifyMock, recipientsMock, policyDecideMock, killStateMock, opEvidenceMock, canonicalKeyMock, fixWatchMock, demoteMock, dispatchClaimMock, operationServiceMock } = vi.hoisted(() => {
  const col = (name: string) => ({ name });
  const actionIntentsTbl = { id: col('id') };
  const approvalRequestsTbl = { id: col('id'), intentId: col('intent_id'), status: col('status'), decisionReason: col('decision_reason'), refusalReason: col('refusal_reason') };
  const aiAgentRunsTbl = { id: col('id'), agentId: col('agent_id'), orgId: col('org_id'), alertId: col('alert_id') };
  const aiAgentsTbl = { id: col('id'), orgId: col('org_id'), partnerId: col('partner_id'), recipients: col('recipients') };

  const notifyMock = {
    createNotification: vi.fn(async (_input: Record<string, unknown>) => 'notif-1' as string | null),
  };
  const recipientsMock = {
    // Membership resolution is unit-tested where it lives
    // (services/aiAgents/recipients.test.ts); here it is a collaborator — the
    // worker must hand it the loaded agent row plus the INTENT's org, and
    // notify exactly what it returns.
    resolveRecipientUserIds: vi.fn(async (_agent: unknown, _orgId: string) => [] as string[]),
  };
  // P2-5 (#4192) Task 4 fix round 1. `recordIntentTerminalEvidence` runs its
  // read + insert in a SAVEPOINT (`db.transaction`) nested inside the terminal
  // CAS's transaction, and threads THAT savepoint's executor into both — the
  // ambient `db` proxy would issue them on the OUTER postgres-js scope, whose
  // `uncaughtError` aborts the outer transaction even when the caller catches
  // the rejection. `executor` is the object the savepoint callback receives,
  // so a test can assert the writer was handed it rather than the ambient db.
  const dbMock = {
    transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(dbMock.executor)),
    /** The object the savepoint callback receives — deliberately NOT the ambient db. */
    executor: null as unknown,
    /** The ambient (outer-transaction) db the module exports. */
    ambient: null as unknown,
  };

  return {
    notifyMock,
    recipientsMock,
    dbMock,
    schema: { actionIntentsTbl, approvalRequestsTbl, aiAgentRunsTbl, aiAgentsTbl },
    dbState: {
      selectActionIntentsResults: [] as unknown[][],
      /** #12956 W03b: the `intent_approved` route read ({ id, decidedVia, triggerKind }),
       *  its own queue so the release's reads keep theirs. Empty → the generic release. */
      selectApprovedRouteResults: [] as unknown[][],
      selectApprovalRequestsResults: [] as unknown[][],
      selectAgentRunsResults: [] as unknown[][],
      selectAgentsResults: [] as unknown[][],
      /** One-shot override (#4464): the NEXT actionIntents SELECT rejects
       *  with this instead of resolving from selectActionIntentsResults,
       *  then clears itself. Lets a test simulate a transient read fault
       *  (e.g. loadIntentDecidedVia's SELECT) without disturbing every
       *  other test that relies on the queue-based happy path above. */
      selectActionIntentsNextError: null as Error | null,
      selectApprovalRequestsNextError: null as Error | null,
    },
    intentServiceMock: { transitionIntent: vi.fn() },
    actorContextMock: { buildAuthContextForIntent: vi.fn(), buildApproverAuthContextForIntent: vi.fn(), buildFlowToolApproverAuthContext: vi.fn() },
    tenantStatusMock: { getActiveOrgTenant: vi.fn() },
    aiToolsMock: {
      getToolTier: vi.fn(), executeTool: vi.fn(), requiresLiveSession: vi.fn(),
      // #7918: the worker reads the registry's `selfManagedDbContext` through
      // the real predicate's shape; tests register a stub tool to flip it.
      aiTools: new Map<string, { selfManagedDbContext?: true | readonly string[] }>(),
      toolManagesDbContext: vi.fn((tool: { selfManagedDbContext?: true | readonly string[] } | undefined, input: Record<string, unknown>) =>
        tool?.selfManagedDbContext === true
        || (Array.isArray(tool?.selfManagedDbContext) && tool!.selfManagedDbContext.includes(input.action as string))),
    },
    aiGuardrailsMock: { checkToolPermission: vi.fn(), checkPermissionRequirements: vi.fn(async () => null) },
    // Tool catalog W01 PR B (#5216): the external-tool release branch. The
    // resolver/executor are mocked at the module boundary; the worker's own
    // contract is "dispatch through executeTenantTool with the descriptor
    // revalidation handed back, never through executeTool".
    toolSourcesMock: {
      loadTenantToolBindingState: vi.fn(async () => null as unknown),
      loadTenantToolForExecution: vi.fn(async () => null as unknown),
      executeTenantToolDetailed: vi.fn(async () => ({ isError: false, text: JSON.stringify({ ok: true }) })),
    },
    // Wave-5A review fix (#3827): mocked at the module boundary so a
    // kill_switch_engaged veto can be driven WITHOUT constructing the agent
    // authority's own real DB chain (ai_agent_runs/ai_agents/organizations/
    // devices/ai_kill_state, none of which this file otherwise mocks) — real
    // `revalidateApprovedIntentForRelease` still runs; only its transitive
    // `checkAgentReleaseAuthority` import is swapped. No existing test in
    // this file sets `requestingAgentRunId` on an `intent_approved` release,
    // so this mock is purely additive — it never fires for the pre-existing
    // suite. Default `{ ok: true }` matches "an agent intent that clears
    // authority" so a forgotten override fails LOUD downstream (e.g. at
    // executeTool) rather than silently.
    agentReleaseAuthorityMock: {
      checkAgentReleaseAuthority: vi.fn(async (): Promise<AgentReleaseAuthority> => ({ ok: true })),
    },
    authMock: { dbAccessContextFromAuth: vi.fn((auth: unknown) => ({ mock: 'dbContext', auth })) },
    auditMock: {
      writeAuditEvent: vi.fn(),
      requestLikeFromSnapshot: vi.fn((..._args: unknown[]) => ({ req: { header: () => undefined } })),
    },
    metricsMock: {
      recordActionIntentEvent: vi.fn(),
      recordActionIntentMetric: vi.fn(),
    },
    sentryMock: { captureException: vi.fn() },
    policyDecideMock: { attemptPolicyDecision: vi.fn(async () => {}) },
    // Wave 5 Part B (#3827) final pre-effect kill read: mocked wholesale
    // (same treatment as agentReleaseAuthorityMock above) so the worker's
    // OWN `readAiKillState()` call before dispatch doesn't need this file's
    // narrow per-table db mock to also cover `ai_kill_state` — and so a real
    // module-level TTL-cache read failure in one test can never poison every
    // later test's dispatch to fail-closed `killed: true` (aiKillState.ts's
    // own fail-closed contract). Default not-killed; the dedicated
    // "final pre-dispatch kill read" describe block below overrides per test.
    killStateMock: { readAiKillState: vi.fn(async () => ({ killed: false, epoch: 0 })) },
    // P2-5 (#4192) Task 4. Both are collaborators mocked at the module
    // boundary, same treatment (and same reason) as effectDigestMock above:
    // `opEvidence.ts`'s exactly-once ON CONFLICT contract is pinned against
    // the real dialect in services/aiAgents/opEvidence.test.ts, and the
    // canonical `tool:action` derivation in
    // services/actionIntents/canonicalPolicyKey.test.ts. Neither module can
    // load for real here anyway — `drizzle-orm` is mocked wholesale in this
    // file. What THIS file proves is that the worker calls the shared
    // resolver (never a second ad hoc parse of `arguments`) and hands the
    // writer the right metric, for the right branches, only when it won the
    // terminal CAS.
    opEvidenceMock: {
      // Second parameter mirrors the real writer's `database` executor — the
      // savepoint threading is asserted, so it has to be in the signature.
      insertOpEvidence: vi.fn(async (_rows: unknown[], _database?: unknown) => 1),
      intentEvidenceSourceId: vi.fn((intentId: string) => intentId),
    },
    canonicalKeyMock: { canonicalPolicyKey: vi.fn(() => CANONICAL_OP_KEY) },
    // P2-5 (#4192) Task 5. Both mocked at the module boundary, same treatment
    // as opEvidence above: `createIntentFixWatchRow`'s own denormalisation and
    // partial-conflict contract are pinned in
    // services/aiAgents/fixWatch.test.ts + fixWatch.sql.test.ts, and the
    // enqueue's jobId/delay in jobs/fixWatchWorker.test.ts. What THIS file
    // proves is the SEQUENCING: the watch row is written inside the terminal
    // CAS's transaction, the BullMQ enqueue strictly after it commits (the
    // #1105 held-context tripwire throws otherwise), and the `verified`
    // fallback row is written when — and only when — no watch will ever
    // verify the operation.
    fixWatchMock: {
      createIntentFixWatchRow: vi.fn(async () => 'watch-1' as string | null),
      // #5751 W02 (#5753) — the alert-less sibling. Same boundary, same
      // reason: its own insert/conflict contract is pinned in
      // services/aiAgents/fixWatch.test.ts; what THIS file proves is WHICH
      // arm of watchReleasedIntent a given intent takes.
      createSweepFixWatchRow: vi.fn(async () => 'watch-1' as string | null),
      enqueueFixWatchPhase1: vi.fn(async () => undefined),
    },
    // P2-5 (#4192) Task 6 — auto-demote. Mocked at the module boundary for
    // the same reason as opEvidence/fixWatch above: the revoke's own
    // advisory-lock/FOR UPDATE/SET-clause contract is pinned against the real
    // dialect in services/aiAgents/supervisedKeyDemote.test.ts. What THIS
    // file proves is the SEQUENCING and the TRIGGER SET: the revoke shares
    // the evidence savepoint (so it can never commit without the `failed`
    // row that justifies it), it fires on every ATTEMPTED failure and no
    // other exit, and the notification runs strictly after that transaction
    // closed.
    demoteMock: {
      demoteSupervisedKey: vi.fn(async () => ({ revoked: false, orgAgentId: null as string | null })),
      notifyDemotion: vi.fn(async () => undefined),
    },
    // getToolTimeout is mocked (per-test override); withToolTimeout is kept
    // REAL (see vi.mock below) so the timeout test's timer actually fires.
    toolTimeoutsMock: { getToolTimeout: vi.fn() },
    googleHeadlessMock: {
      isHeadlessGoogleTool: vi.fn(() => false),
      executeGoogleToolHeadless: vi.fn(),
      executeGoogleSecretToolHeadless: vi.fn(),
      // A plain (non-mock-fn) object, mutated in place by tests via
      // mockHeadlessGoogleSecret/resetGoogleSecretActions — vi.mock's factory
      // captures this object reference once, so tests must mutate its keys
      // rather than reassigning the variable.
      secretActions: {} as Record<string, unknown>,
    },
    m365HeadlessMock: {
      isHeadlessM365Tool: vi.fn(() => false),
      executeM365ToolHeadless: vi.fn(),
    },
    // Task 7: the digest compute itself is unit-tested in
    // services/actionIntents/effectDigest.test.ts (the resolver map). Mocked
    // wholesale here, same treatment as buildAuthContextForIntent/
    // getActiveOrgTenant/checkToolPermission above — this file only needs to
    // prove the WORKER calls it and reacts correctly to a mismatch, not
    // re-derive scripts/quotes/invoices table mocks it has no other reason
    // to know about.
    effectDigestMock: {
      // The RELEASE-path compute (#3409 PR4c-1): returns the digest AND, for
      // run_script, the verified material the handler can execute from
      // without re-reading — the whole point being that the worker KEEPS what
      // the recompute already resolved instead of taking a bare digest and
      // letting the handler read the row a second time.
      computeEffectDigestForRelease: vi.fn(
        async () => ({ digest: null }) as { digest: string | null; context?: unknown },
      ),
      // hasPinnedDigest is the SHARED "is a digest pinned on this intent?"
      // predicate both release paths must use (the worker here and the
      // inline chat path in services/aiAgentSdk.ts) — they previously
      // hand-rolled DIFFERENT predicates and diverged on `undefined`. Its
      // real semantics (including that `undefined` case) are unit-tested
      // where it lives, services/actionIntents/effectDigest.test.ts; this
      // spy is a faithful stand-in because the real module cannot be loaded
      // here at all — `drizzle-orm` is mocked wholesale in this file, so
      // effectDigest.ts's db/schema barrel import would not resolve. What
      // THIS file proves is that the worker consults the shared predicate
      // instead of re-deriving one.
      hasPinnedDigest: vi.fn((intent: { effectDigest?: string | null }) =>
        typeof intent.effectDigest === 'string' && intent.effectDigest.length > 0,
      ),
    },
    // #5205 W04 (#5209): the ONE durable dispatch claim for a task-linked
    // intent (dispatchClaim.ts) and the operation-row writers it and the
    // worker share (operationService.ts). Both are mocked at the module
    // boundary — neither can load for real here (they pull in the db/schema
    // barrel this file's narrow per-table db mock doesn't cover) — but
    // `isTaskLinkedIntent` is re-exported from the REAL module below (see the
    // `vi.mock('../services/aiOperator/operationService', ...)` factory): it
    // is the branch predicate every case in this section exercises, and
    // mocking it to a constant would make every one of them vacuous.
    dispatchClaimMock: {
      claimTaskLinkedIntentForDispatch: vi.fn(),
      revertTaskLinkedDispatchClaim: vi.fn(),
    },
    operationServiceMock: {
      markOperationDispatchFailed: vi.fn(async () => undefined),
      recordOperationExecutionRef: vi.fn(async () => undefined),
      recordOperationResult: vi.fn(async () => undefined),
    },
  };
});

vi.mock('../db', () => {
  const isApprovedRouteRead = (projection: unknown) =>
    projection !== null && typeof projection === 'object'
    && Object.keys(projection).sort().join(',') === 'decidedVia,id,triggerKind';
  const makeSelect = () => vi.fn((projection?: unknown) => ({
    from: vi.fn((table: unknown) => ({
      where: vi.fn(() => ({
        limit: vi.fn(() => {
          if (table === schema.actionIntentsTbl && isApprovedRouteRead(projection)) {
            return Promise.resolve(dbState.selectApprovedRouteResults.shift() ?? []);
          }
          if (table === schema.actionIntentsTbl) {
            if (dbState.selectActionIntentsNextError) {
              const err = dbState.selectActionIntentsNextError;
              dbState.selectActionIntentsNextError = null;
              return Promise.reject(err);
            }
            return Promise.resolve(dbState.selectActionIntentsResults.shift() ?? []);
          }
          if (table === schema.approvalRequestsTbl) {
            if (dbState.selectApprovalRequestsNextError) {
              const err = dbState.selectApprovalRequestsNextError;
              dbState.selectApprovalRequestsNextError = null;
              return Promise.reject(err);
            }
            return Promise.resolve(dbState.selectApprovalRequestsResults.shift() ?? []);
          }
          if (table === schema.aiAgentRunsTbl) {
            return Promise.resolve(dbState.selectAgentRunsResults.shift() ?? []);
          }
          if (table === schema.aiAgentsTbl) {
            return Promise.resolve(dbState.selectAgentsResults.shift() ?? []);
          }
          throw new Error('unexpected select table in mock');
        }),
      })),
    })),
  }));

  // The SAVEPOINT executor is a DISTINCT object from the ambient db, routing
  // selects the same way. Identity is the point: an evidence write that
  // reverted to the ambient `db` proxy would issue on the OUTER postgres-js
  // scope — whose `uncaughtError` aborts the whole transaction even when the
  // caller catches the rejection — so "was handed the savepoint's executor"
  // has to be assertable, not assumed.
  const savepoint = { select: makeSelect(), insert: vi.fn() };
  dbMock.executor = savepoint;

  const database = {
    select: makeSelect(),
    transaction: dbMock.transaction,
    // #12956 W02: a Wisp attempt's terminal write takes its per-operation
    // advisory lock through db.execute before the CAS.
    // A Wisp restart's claim also reads the database clock through it
    // (`SELECT ... AS ms`), so it answers with one row.
    execute: vi.fn(async () => [{ ms: Date.now() }]),
  };
  dbMock.ambient = database;

  return {
    db: database,
    withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
    withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
    runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  };
});

vi.mock('../db/schema/actionIntents', () => ({ actionIntents: schema.actionIntentsTbl }));
vi.mock('../db/schema/approvals', () => ({ approvalRequests: schema.approvalRequestsTbl }));
// Partial: only the two table objects become routable sentinels; every other
// export stays real so transitive importers (revalidateRelease ->
// agentReleaseAuthority -> effectivePolicy) keep loading unchanged.
vi.mock('../db/schema/aiAgents', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../db/schema/aiAgents')>();
  return { ...actual, aiAgentRuns: schema.aiAgentRunsTbl, aiAgents: schema.aiAgentsTbl };
});

vi.mock('../services/redis', () => ({ getBullMQConnection: vi.fn(() => ({})) }));
vi.mock('../services/sentry', () => ({ captureException: sentryMock.captureException }));
vi.mock('../services/auditEvents', () => ({
  writeAuditEvent: auditMock.writeAuditEvent,
  requestLikeFromSnapshot: auditMock.requestLikeFromSnapshot,
}));
vi.mock('../services/actionIntents/metrics', () => ({
  recordActionIntentEvent: metricsMock.recordActionIntentEvent,
  recordActionIntentMetric: metricsMock.recordActionIntentMetric,
}));
vi.mock('../services/actionIntents/intentService', () => ({
  transitionIntent: intentServiceMock.transitionIntent,
}));
// #5205 W04 (#5209): the task-linked dispatch claim, mocked wholesale — same
// reason as intentService above, and neither collaborator's own contract
// (the FOR-UPDATE lock order, the EXISTS predicate) belongs in THIS file;
// those are pinned where they live (dispatchClaim's own future integration
// coverage). What this file proves is that the worker calls the right one
// for the right kind of intent and reacts correctly to each result shape.
vi.mock('../services/aiOperator/dispatchClaim', () => ({
  claimTaskLinkedIntentForDispatch: dispatchClaimMock.claimTaskLinkedIntentForDispatch,
  revertTaskLinkedDispatchClaim: dispatchClaimMock.revertTaskLinkedDispatchClaim,
}));
// #5205 W05 (#5210): the terminal outbox publication, mocked wholesale — same
// reason as dispatchClaim above. Its own contract (the intent_outbox row, the
// conditional task_outbox leg) is pinned by taskOutbox.test.ts and the writer
// contract integration test, not here; this file's `db` mock has no `insert`
// at all, so the real function would throw on every terminal transition.
vi.mock('../services/aiOperator/taskOutbox', () => ({
  publishIntentTerminalOutbox: vi.fn(async () => undefined),
}));
// Partial mock: `isTaskLinkedIntent` stays the REAL implementation (it is a
// pure function with no db dependency, and it is the branch predicate this
// file's task-linked cases exist to exercise) — only the operation-row
// writers are swapped for spies, same treatment as opEvidence/fixWatch below.
vi.mock('../services/aiOperator/operationService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/aiOperator/operationService')>();
  return {
    ...actual,
    markOperationDispatchFailed: operationServiceMock.markOperationDispatchFailed,
    recordOperationExecutionRef: operationServiceMock.recordOperationExecutionRef,
    recordOperationResult: operationServiceMock.recordOperationResult,
  };
});
// Pass-through spy over the REAL revalidation so one test can inject the typed
// caller-verification refusal that the orchestrator's revalidation now returns
// (#6354 W05); every other test keeps the real behaviour.
vi.mock('../services/actionIntents/revalidateRelease', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/actionIntents/revalidateRelease')>();
  return { ...actual, revalidateApprovedIntentForRelease: vi.fn(actual.revalidateApprovedIntentForRelease) };
});
// The target-org check has its own truth table (intentTargetRelease.test.ts) and reads through
// the full schema graph, which this file mocks only in part.
vi.mock('../services/actionIntents/intentTargetRelease', () => ({ refuseForeignTargetRelease: vi.fn(async () => null) }));
// The release revalidation now consumes a caller verification for the two
// protected M365 actions (#6354 W05). The gate/policy/backend are stubbed so
// the worker tests exercise the worker, not the gate's own DB reads.
const callerGateMock = vi.hoisted(() => ({
  requireCallerVerification: vi.fn(async () => ({ verificationId: 'ver-1', tier: 2 })),
  getEffectivePolicy: vi.fn(async () => ({ requiredTierResetPassword: 2, requiredTierDisableUser: 2 })),
  loadPinnedCallerBackend: vi.fn(async () => ({ backend: 'controlPlane', orgId: 'org-1', connectionId: 'connection', tenantId: 'tenant' })),
}));
vi.mock('../services/callerVerification/gate', () => ({ requireCallerVerification: callerGateMock.requireCallerVerification }));
vi.mock('../services/callerVerification/policy', () => ({ getEffectivePolicy: callerGateMock.getEffectivePolicy }));
vi.mock('../services/actionIntents/callerTarget', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/actionIntents/callerTarget')>()),
  loadPinnedCallerBackend: callerGateMock.loadPinnedCallerBackend,
}));
vi.mock('../services/actionIntents/policyDecide', () => {
  // A local (not imported-from-real) `PolicyDecisionTransientError` — the
  // real module pulls in the full db/schema graph transitively, which this
  // test file mocks only partially elsewhere, so `importOriginal` here blows
  // up on an unrelated missing export deep in that chain. Defining the class
  // locally is sufficient: every import of '../services/actionIntents/
  // policyDecide' in this test run (both intentReleaseWorker.ts's source
  // import and this file's own top-level import) resolves to THIS mocked
  // module, so they share the same class reference and `instanceof` works.
  class PolicyDecisionTransientError extends Error {
    constructor(intentId: string, cause: unknown) {
      super(`attemptPolicyDecision transient failure for intent ${intentId}: ${cause instanceof Error ? cause.message : String(cause)}`);
      this.name = 'PolicyDecisionTransientError';
      this.cause = cause;
    }
  }
  return {
    attemptPolicyDecision: policyDecideMock.attemptPolicyDecision,
    PolicyDecisionTransientError,
  };
});
// #12956 W03b: the Wisp branch of the intent_created consumer. The decision
// itself is proven on a live database (wispCardFirst.integration.test.ts);
// here only the consumer's routing and error handling around it.
const wispDecisionMock = vi.hoisted(() => ({
  decideWispUnattended: vi.fn(async (_intentId: string) => 'not_candidate'),
}));
vi.mock('../services/wisp/unattendedDecision', () => ({
  decideWispUnattended: wispDecisionMock.decideWispUnattended,
}));
// B-W04 (#6158, D-B29): the MCP-origin release seams. The origin rebuild is
// covered by mcpPrincipalAuth.test.ts; the lifecycle by mcpTier3Lifecycle.test.ts.
const mcpReleaseMock = vi.hoisted(() => ({
  finish: vi.fn(async () => undefined),
  beginMcpReleaseLifecycle: vi.fn(),
  writeMcpIntentOutcomeAudit: vi.fn(async () => undefined),
  rebuildMcpOriginAuthContext: vi.fn(),
  checkMcpOriginReleaseAuthority: vi.fn(() => ({ ok: true })),
}));
vi.mock('../services/mcpTier3Lifecycle', () => ({
  beginMcpReleaseLifecycle: mcpReleaseMock.beginMcpReleaseLifecycle,
  writeMcpIntentOutcomeAudit: mcpReleaseMock.writeMcpIntentOutcomeAudit,
}));
// #10129: the AI Operator release ledger seam. The real predicate runs; the
// ledger writes are covered by aiOperatorRevealFeed.integration.test.ts.
const operatorLedgerMock = vi.hoisted(() => ({
  finish: vi.fn(async () => undefined),
  beginOperatorReleaseLedger: vi.fn(),
}));
vi.mock('../services/aiOperator/operatorReleaseLedger', async (orig) => ({
  ...(await orig<Record<string, unknown>>()),
  beginOperatorReleaseLedger: operatorLedgerMock.beginOperatorReleaseLedger,
}));
vi.mock('../services/mcpPrincipalAuth', () => ({
  rebuildMcpOriginAuthContext: mcpReleaseMock.rebuildMcpOriginAuthContext,
  checkMcpOriginReleaseAuthority: mcpReleaseMock.checkMcpOriginReleaseAuthority,
}));
vi.mock('../services/actionIntents/actorContext', () => ({
  buildAuthContextForIntent: actorContextMock.buildAuthContextForIntent,
  buildApproverAuthContextForIntent: actorContextMock.buildApproverAuthContextForIntent,
  buildFlowToolApproverAuthContext: actorContextMock.buildFlowToolApproverAuthContext,
}));
vi.mock('../services/actionIntents/effectDigest', () => ({
  computeEffectDigestForRelease: effectDigestMock.computeEffectDigestForRelease,
  hasPinnedDigest: effectDigestMock.hasPinnedDigest,
}));
// W04 (#5612): the lane's restore-checkpoint release precondition, mocked
// wholesale (its own truth table is laneCheckpoint.test.ts). Default: no
// checkpoint needed — the pre-existing cases must be inert.
const laneCheckpointMock = vi.hoisted(() => ({
  ensureLaneCheckpointBeforeRelease: vi.fn(async () => ({ ok: true as const, checkpointRef: null as string | null })),
}));
vi.mock('../services/actionIntents/laneCheckpoint', () => laneCheckpointMock);
// The lane's release revalidation is reached only through revalidateRelease
// (itself real here); stub the evaluator so its transitive imports never
// reach this file's partial schema mocks.
vi.mock('../services/actionIntents/scriptReviewerAutonomy', () => ({
  revalidateScriptReviewerEvidence: vi.fn(async () => ({ ok: true })),
}));
// The approver's place at the partner has its own suite (partnerAxisApprover.test.ts); here every approver qualifies.
vi.mock('../services/actionIntents/partnerAxisApprover', () => ({
  resolveApproverAudience: vi.fn(async () => null),
  isApproverInAudience: vi.fn(async () => true),
}));
// A partner-axis release re-reads permissions uncached; the real module needs the full schema.
vi.mock('../services/permissions', () => ({
  runWithUncachedPermissionsFor: vi.fn(async (_userId: string, fn: () => unknown) => fn()),
}));
vi.mock('../services/tenantStatus', () => ({
  getActiveOrgTenant: tenantStatusMock.getActiveOrgTenant,
}));
vi.mock('../services/aiTools', () => ({
  getToolTier: aiToolsMock.getToolTier,
  executeTool: aiToolsMock.executeTool,
  requiresLiveSession: aiToolsMock.requiresLiveSession,
  aiTools: aiToolsMock.aiTools,
  toolManagesDbContext: aiToolsMock.toolManagesDbContext,
}));
vi.mock('../services/aiGuardrails', () => ({
  checkToolPermission: aiGuardrailsMock.checkToolPermission,
  checkPermissionRequirements: aiGuardrailsMock.checkPermissionRequirements,
}));
vi.mock('../services/toolSources/resolver', () => ({
  loadTenantToolBindingState: toolSourcesMock.loadTenantToolBindingState,
  loadTenantToolForExecution: toolSourcesMock.loadTenantToolForExecution,
}));
vi.mock('../services/toolSources/guardrails', () => ({
  tenantToolPermissionRequirement: vi.fn(() => ({ resource: 'external_tools', action: 'write' })),
}));
vi.mock('../services/toolSources/execute', () => ({
  executeTenantToolDetailed: toolSourcesMock.executeTenantToolDetailed,
}));
// See the hoisted `agentReleaseAuthorityMock` comment: real
// `revalidateApprovedIntentForRelease` runs, only its `checkAgentReleaseAuthority`
// collaborator is swapped so agent-originated releases don't need this file's
// db mock to also cover ai_agent_runs/ai_agents/organizations/devices/ai_kill_state.
vi.mock('../services/actionIntents/agentReleaseAuthority', () => ({
  checkAgentReleaseAuthority: agentReleaseAuthorityMock.checkAgentReleaseAuthority,
}));
vi.mock('../services/aiKillState', () => ({
  readAiKillState: killStateMock.readAiKillState,
}));
// Review R1: the topology release pre-resolves AI preconditions before the
// release context opens; observable through this spy.
const topologyPreconditionsMock = vi.hoisted(() => ({
  calls: [] as string[],
  withTopologyReleasePreconditions: vi.fn(async (_action: string, _orgId: string, fn: () => Promise<unknown>) => fn()),
}));
vi.mock('../services/topology/aiToolGate', () => ({
  withTopologyReleasePreconditions: topologyPreconditionsMock.withTopologyReleasePreconditions,
  isTopologyAiToolName: (name: string) => name.startsWith('topology_'),
}));
vi.mock('../middleware/auth', () => ({
  dbAccessContextFromAuth: authMock.dbAccessContextFromAuth,
  // The worker replays the released intent's captured AuthContext in a fresh
  // short context; keep the context derivation observable via the same spy.
  withAuthDbAccessContext: vi.fn((auth: unknown, fn: () => Promise<unknown>) => {
    authMock.dbAccessContextFromAuth(auth);
    return fn();
  }),
}));
vi.mock('../services/googleToolsHeadless', () => ({
  isHeadlessGoogleTool: googleHeadlessMock.isHeadlessGoogleTool,
  executeGoogleToolHeadless: googleHeadlessMock.executeGoogleToolHeadless,
  executeGoogleSecretToolHeadless: googleHeadlessMock.executeGoogleSecretToolHeadless,
  GOOGLE_HEADLESS_SECRET_ACTIONS: googleHeadlessMock.secretActions,
  GoogleConnectionUnavailableError: class GoogleConnectionUnavailableError extends Error {
    constructor(public readonly toolResult: string) { super('unavailable'); }
  },
}));
// Wholesale mock, same reason as googleToolsHeadless above: the real module
// pulls in writeActionService.ts -> the db/schema barrel (elevations.ts etc.),
// which this file's narrow per-table db/schema mocks don't cover.
vi.mock('../services/m365ToolsHeadless', () => ({
  isHeadlessM365Tool: m365HeadlessMock.isHeadlessM365Tool,
  executeM365ToolHeadless: m365HeadlessMock.executeM365ToolHeadless,
  M365ConnectionUnavailableError: class M365ConnectionUnavailableError extends Error {
    constructor(public readonly toolResult: string) { super('unavailable'); }
  },
}));
// resultSecrets.ts stays REAL; only the crypto primitive is stubbed so sealing
// is deterministic and needs no APP_ENCRYPTION_KEY. The fake ciphertext
// base64-encodes the plaintext rather than embedding it verbatim (matching
// resultSecrets.test.ts's mock), so it never contains the plaintext as an
// ASCII substring — required for this file's JSON.stringify non-containment
// assertion to mean anything.
vi.mock('../services/secretCrypto', () => ({
  encryptSecret: vi.fn((v: string | null | undefined) =>
    v == null ? null : `enc:v3:test:${Buffer.from(v).toString('base64')}`,
  ),
  decryptSecret: vi.fn(),
}));
// Partial mock: getToolTimeout is stubbed per-test, withToolTimeout stays the
// REAL implementation so its setTimeout-based rejection genuinely fires.
vi.mock('../services/toolTimeouts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/toolTimeouts')>();
  return { ...actual, getToolTimeout: toolTimeoutsMock.getToolTimeout };
});

vi.mock('drizzle-orm', () => ({
  eq: vi.fn((...args: unknown[]) => ({ op: 'eq', args })),
  and: vi.fn((...args: unknown[]) => ({ op: 'and', args })),
  isNull: vi.fn((...args: unknown[]) => ({ op: 'isNull', args })),
  // Reached transitively via services/userNotifications (countUnread).
  sql: Object.assign(() => ({}), { raw: () => ({}) }),
}));

// The outcome notification is a collaborator, stubbed so these tests stay a
// unit test of the release/dispatch logic.
vi.mock('../services/userNotifications', () => ({
  createNotification: notifyMock.createNotification,
}));

vi.mock('../services/aiAgents/recipients', () => ({
  resolveRecipientUserIds: recipientsMock.resolveRecipientUserIds,
}));

vi.mock('../services/aiAgents/opEvidence', () => ({
  insertOpEvidence: opEvidenceMock.insertOpEvidence,
  intentEvidenceSourceId: opEvidenceMock.intentEvidenceSourceId,
}));
vi.mock('../services/actionIntents/canonicalPolicyKey', () => ({
  canonicalPolicyKey: canonicalKeyMock.canonicalPolicyKey,
}));
vi.mock('../services/aiAgents/fixWatch', () => ({
  createIntentFixWatchRow: fixWatchMock.createIntentFixWatchRow,
  createSweepFixWatchRow: fixWatchMock.createSweepFixWatchRow,
}));
vi.mock('./fixWatchWorker', () => ({
  enqueueFixWatchPhase1: fixWatchMock.enqueueFixWatchPhase1,
}));
vi.mock('../services/aiAgents/supervisedKeyDemote', () => ({
  demoteSupervisedKey: demoteMock.demoteSupervisedKey,
  notifyDemotion: demoteMock.notifyDemotion,
}));

// bullmq is a real dependency we don't want to spin up — mock Worker/Job to
// inert stand-ins since these tests only exercise the exported functions,
// never `createWorker` itself.
// Wisp W04a: the delegation ceiling at release, consulted by the REAL
// revalidation for a chat-originated intent (`ai_origin_session_id` set). Mocked
// at the module boundary — its own reads/codes/audit are covered in
// services/wisp/releaseCeiling.test.ts and the real-Postgres
// wispIntentRelease.integration.test.ts; what THIS file proves is that the
// worker never executes a refused intent and executes a passing one under the
// auth the check hands back.
const wispReleaseMock = vi.hoisted(() => ({
  checkWispCeilingForRelease: vi.fn(async (_intent: unknown, auth: unknown) => ({ ok: true as const, auth }) as unknown),
}));
// W2 (#11085): the specialist step post-back after a release.
const specialistResultMock = vi.hoisted(() => ({ postSpecialistStepOutcome: vi.fn(async () => ({ posted: false, reason: 'not_a_specialist_run' })) }));
vi.mock('../services/wisp/specialistResult', () => specialistResultMock);
const settlementMock = vi.hoisted(() => ({ settleApprovalParkedRunForIntent: vi.fn(async () => false) }));
vi.mock('../services/aiAgents/runApprovalSettlement', () => settlementMock);
// #4176 W04: the ticket_work result note after a final step.
const ticketWorkNotesMock = vi.hoisted(() => ({ postTicketWorkResultNote: vi.fn(async () => ({ posted: false, reason: 'not_ticket_work' })), logTicketWorkNoteSkip: vi.fn() }));
vi.mock('../services/aiAgents/ticketWorkNotes', () => ticketWorkNotesMock);
vi.mock('../services/wisp/releaseCeiling', () => ({
  checkWispCeilingForRelease: wispReleaseMock.checkWispCeilingForRelease,
}));
// #12956 W02 Task 7: the monitoring read a Wisp restart's claim makes. The
// decision over it stays real; the read is proved on Postgres in
// wispRelease.integration.test.ts.
const serviceChecksMock = vi.hoisted(() => ({ readNewestServiceSample: vi.fn(async () => null as unknown) }));
vi.mock('../services/wisp/serviceChecks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/wisp/serviceChecks')>()),
  readNewestServiceSample: serviceChecksMock.readNewestServiceSample,
}));
vi.mock('bullmq', () => ({
  // `function`, not an arrow: the #4156 reporting tests construct it with `new`.
  Worker: vi.fn().mockImplementation(function () {
    return { on: vi.fn(), close: vi.fn() };
  }),
  Job: class {},
}));

// ---------------------------------------------------------------------------
// Import under test (after mocks)
// ---------------------------------------------------------------------------

import {
  releaseApprovedIntent,
  processIntentReleaseJob,
  classifyIntentReleaseFailure,
  initializeIntentReleaseWorker,
  shutdownIntentReleaseWorker,
} from './intentReleaseWorker';
import { Worker } from 'bullmq';
// The mocked db handle the worker threads into the digest recompute — imported
// so that call can be asserted against the real object rather than
// expect.anything().
import { db as mockedDb, runOutsideDbContext as mockedRunOutside, withSystemDbAccessContext as mockedWithSystemContext } from '../db';
// The mocked drizzle predicate builders — imported so the evidence loader's
// `org_id` predicate (a tenancy invariant, not an implementation detail) can
// be asserted rather than assumed.
import { eq as mockedEq } from 'drizzle-orm';
import type { ActionIntent } from '../db/schema/actionIntents';
import type { ToolExecutionContext } from '../services/toolExecutionContext';
import { GoogleConnectionUnavailableError } from '../services/googleToolsHeadless';
import { withAuthDbAccessContext as mockedWithAuthContext } from '../middleware/auth';
import { M365ConnectionUnavailableError } from '../services/m365ToolsHeadless';
import { CallerVerificationRequiredError } from '../services/callerVerification/errors';
import { revalidateApprovedIntentForRelease } from '../services/actionIntents/revalidateRelease';
import { PolicyDecisionTransientError } from '../services/actionIntents/policyDecide';
// Deliberately REAL (not mocked) — assertNoPlaintextSecret is the exact guard
// the worker calls on both persistence paths; testing it directly here pins
// the invariant the worker relies on without inventing a parallel harness.
import { assertNoPlaintextSecret, type SecretToolResult } from '../services/actionIntents/secretBearingTools';

const RUN_SCRIPT_ARGS = { scriptId: 'abc' };
const RUN_SCRIPT_DIGEST = computeArgumentDigest(canonicalizeArguments(RUN_SCRIPT_ARGS));

function baseIntent(overrides: Partial<ActionIntent> = {}): ActionIntent {
  return {
    id: 'intent-1',
    orgId: 'org-1',
    partnerId: null,
    requestedByUserId: 'user-1',
    // Pinned caller-verification target (#6354 W05); only the two protected
    // M365 actions read these, every other fixture ignores them.
    targetEntraTenantId: 'tenant',
    targetEntraOid: 'oid',
    targetConnectionRef: 'connection',
    requestingApiKeyId: null,
    source: 'chat',
    requestingClientLabel: null,
    actionName: 'run_script',
    actionVersion: 1,
    arguments: RUN_SCRIPT_ARGS,
    // Must be the REAL canonical digest: revalidateApprovedIntentForRelease
    // recomputes it from `arguments` and refuses with digest_mismatch when the
    // two disagree (design §5.2). A placeholder string passes the stored-string
    // comparison but not the recompute.
    argumentDigest: RUN_SCRIPT_DIGEST,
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
    approvalScope: 'four_eyes',
    executedAt: null,
    result: null,
    errorCode: null,
    // Task 7: NULL by default (matches supervised intents and legacy/
    // unpinnable four_eyes intents) — the worker's effect-digest check
    // short-circuits on null and never calls the digest recompute, so the
    // existing fixtures/tests above don't need to know effectDigest exists.
    // Tests that DO exercise the check override this explicitly.
    effectDigest: null,
    ...overrides,
  } as ActionIntent;
}

const fakeAuth = {
  user: { id: 'user-1', email: 'a@b.com', name: 'A', isPlatformAdmin: false },
  token: {},
  partnerId: null,
  orgId: 'org-1',
  scope: 'organization' as const,
  accessibleOrgIds: ['org-1'],
  orgCondition: () => undefined,
  canAccessOrg: () => true,
};

const FOUR_EYES_INTENT = {
  id: 'intent-1',
  orgId: 'org-1',
  requestedByUserId: 'requester-1',
  targetSummary: 'run_script(deviceId=d-1)',
  status: 'executing',
  approvalScope: 'four_eyes',
};

function resetDbState() {
  dbState.selectActionIntentsResults.length = 0;
  dbState.selectApprovedRouteResults.length = 0;
  dbState.selectApprovalRequestsResults.length = 0;
  dbState.selectAgentRunsResults.length = 0;
  dbState.selectAgentsResults.length = 0;
  dbState.selectActionIntentsNextError = null;
  dbState.selectApprovalRequestsNextError = null;
}

/** Clears GOOGLE_HEADLESS_SECRET_ACTIONS keys in place (see the hoisted
 *  comment on googleHeadlessMock.secretActions for why this mutates rather
 *  than reassigns). */
function resetGoogleSecretActions() {
  for (const key of Object.keys(googleHeadlessMock.secretActions)) {
    delete googleHeadlessMock.secretActions[key];
  }
}

/** Arranges the worker's secret-bearing Google branch to fire for `actionName`,
 *  resolving executeGoogleSecretToolHeadless with `carrier`. */
function mockHeadlessGoogleSecret(actionName: string, carrier: SecretToolResult) {
  googleHeadlessMock.secretActions[actionName] = true;
  googleHeadlessMock.isHeadlessGoogleTool.mockReturnValue(true);
  googleHeadlessMock.executeGoogleSecretToolHeadless.mockResolvedValueOnce(carrier);
}

/** Runs releaseApprovedIntent through to the executing->completed CAS and
 *  returns the `result` payload it persisted. */
async function runReleaseAndCaptureResult(opts: {
  actionName: string;
  orgId: string;
}): Promise<Record<string, unknown>> {
  const intent = baseIntent({ actionName: opts.actionName, orgId: opts.orgId });
  primeThroughRevalidation(intent);
  intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> completed

  await releaseApprovedIntent(intent.id);

  const lastPatch = intentServiceMock.transitionIntent.mock.lastCall![3] as {
    result: Record<string, unknown>;
  };
  return lastPatch.result;
}

/** Exercises the exact guard the worker calls immediately before persisting a
 *  result (both the returned-error and completion paths call
 *  assertNoPlaintextSecret) — proves it rejects a plaintext credential rather
 *  than trusting a particular code path was taken. */
async function persistResultForTest(actionName: string, result: Record<string, unknown>): Promise<void> {
  assertNoPlaintextSecret(actionName, result);
}

/** Sets up the common happy-path mocks through the last revalidation step, before executeTool. */
function primeThroughRevalidation(intent: ActionIntent) {
  intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // approved -> executing
  dbState.selectActionIntentsResults.push([intent]);
  dbState.selectApprovalRequestsResults.push([
    { id: 'approval-1', status: 'approved', boundArgumentDigest: intent.argumentDigest },
  ]);
  aiToolsMock.getToolTier.mockReturnValue(intent.riskTier);
  actorContextMock.buildAuthContextForIntent.mockResolvedValueOnce(fakeAuth);
  tenantStatusMock.getActiveOrgTenant.mockResolvedValueOnce({ orgId: intent.orgId, partnerId: 'partner-1' });
  aiGuardrailsMock.checkToolPermission.mockResolvedValueOnce(null);
  // Safe default so withToolTimeout's real timer never fires during tests
  // that aren't specifically exercising the timeout path.
  toolTimeoutsMock.getToolTimeout.mockReturnValue(60_000);
}

describe('releaseApprovedIntent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetDbState();
    resetGoogleSecretActions();
    googleHeadlessMock.isHeadlessGoogleTool.mockReturnValue(false);
    m365HeadlessMock.isHeadlessM365Tool.mockReturnValue(false);
    effectDigestMock.computeEffectDigestForRelease.mockResolvedValue({ digest: null });
  });

  it('double delivery: CAS approved->executing returns false — exits without touching anything else', async () => {
    // #5205 W04 (#5209): the intent row is now loaded BEFORE the claim (so the
    // claim can branch on `task_id` without a second read), so a test that
    // exercises a refused claim has to make the load succeed first. The claim's
    // own semantics are unchanged — that is what the assertions below still pin.
    dbState.selectActionIntentsResults.push([baseIntent()]);
    dbState.selectApprovalRequestsResults.push([]);
    intentServiceMock.transitionIntent.mockResolvedValueOnce(false);

    await releaseApprovedIntent('intent-1');

    expect(intentServiceMock.transitionIntent).toHaveBeenCalledTimes(1);
    expect(intentServiceMock.transitionIntent).toHaveBeenCalledWith(
      'intent-1', 'approved', 'executing',
      expect.objectContaining({ executedAt: null, executionStartedAt: expect.any(Date) }),
      { requireNotExpired: 'release' },
    );
    expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
    expect(actorContextMock.buildAuthContextForIntent).not.toHaveBeenCalled();
  });

  describe('release-lease claim (the 59:59 trap)', () => {
    /**
     * Primes the happy path EXCEPT the claim CAS, which is given an
     * implementation that actually evaluates the deadline the way
     * `transitionIntent`'s SQL predicate does — `COALESCE(release_by,
     * expires_at) > now()`, proved against real Postgres in
     * `intentExpiryReaper.integration.test.ts`
     * ('transitionIntent requireNotExpired (real PG)').
     *
     * This exists because the previous single test here set a past
     * `approvalExpiresAt` and a future `releaseBy` and then stubbed the CAS
     * to `true` UNCONDITIONALLY — so the fixture dates had zero causal
     * effect and the test passed identically with `releaseBy` in the past,
     * i.e. it asserted the exact opposite of its own title. With the
     * predicate emulated, the dates decide the outcome and the two cases
     * below genuinely diverge.
     */
    function leaseAwareClaimOnce(intent: ActionIntent) {
      // mockImplementationOnce (not mockImplementation): vi.clearAllMocks()
      // in beforeEach clears CALLS but not implementations, so a persistent
      // stub here would leak into every later test in the file. For the same
      // reason nothing DOWNSTREAM of the claim is primed by this helper — an
      // unconsumed `*Once` queued by a test whose claim is refused leaks into
      // the next test and silently answers ITS first call.
      intentServiceMock.transitionIntent.mockImplementationOnce(
        async (
          _id: string,
          _from: string,
          _to: string,
          _patch?: unknown,
          opts?: { requireNotExpired?: unknown },
        ) => {
          if (!opts?.requireNotExpired) return true;
          const deadline = ((intent as ActionIntent & { releaseBy?: Date | null }).releaseBy
            ?? intent.expiresAt) as Date;
          return deadline.getTime() > Date.now();
        },
      );
    }

    /** Everything `primeThroughRevalidation` sets up EXCEPT its unconditional
     *  claim stub, which `leaseAwareClaimOnce` replaces. */
    function primeAfterClaim(intent: ActionIntent) {
      dbState.selectActionIntentsResults.push([intent]);
      dbState.selectApprovalRequestsResults.push([
        { id: 'approval-1', status: 'approved', boundArgumentDigest: intent.argumentDigest },
      ]);
      aiToolsMock.getToolTier.mockReturnValue(intent.riskTier);
      actorContextMock.buildAuthContextForIntent.mockResolvedValueOnce(fakeAuth);
      tenantStatusMock.getActiveOrgTenant.mockResolvedValueOnce({ orgId: intent.orgId, partnerId: 'partner-1' });
      aiGuardrailsMock.checkToolPermission.mockResolvedValueOnce(null);
      toolTimeoutsMock.getToolTimeout.mockReturnValue(60_000);
    }

    it('#6268: passes the intent\'s own source through as context.intentSource (not a constant)', async () => {
      const intent = baseIntent({
        source: 'ai_agent',
        approvalExpiresAt: new Date(Date.now() - 60_000),
        releaseBy: new Date(Date.now() + 5 * 60_000),
      } as Partial<ActionIntent>);
      leaseAwareClaimOnce(intent);
      primeAfterClaim(intent);
      aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true);

      await releaseApprovedIntent(intent.id);

      const call = aiToolsMock.executeTool.mock.calls.at(-1);
      expect(call?.[3]).toMatchObject({ context: { actionIntentId: intent.id, intentSource: 'ai_agent' } });
    });

    it('claims and executes when approval_expires_at is already past but the release lease is still live', async () => {
      const intent = baseIntent({
        approvalExpiresAt: new Date(Date.now() - 60_000),
        releaseBy: new Date(Date.now() + 5 * 60_000),
      } as Partial<ActionIntent>);
      leaseAwareClaimOnce(intent);
      primeAfterClaim(intent);
      aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> completed

      await releaseApprovedIntent(intent.id);

      expect(intentServiceMock.transitionIntent).toHaveBeenCalledWith(
        intent.id, 'approved', 'executing',
        expect.objectContaining({ executedAt: null, executionStartedAt: expect.any(Date) }),
        { requireNotExpired: 'release' },
      );
      expect(aiToolsMock.executeTool).toHaveBeenCalledWith(
        intent.actionName, intent.arguments, fakeAuth,
        // P2-5 (#4192): the durable worker ALWAYS names the intent it is
        // releasing. A handler that may only run as an approved release
        // (manage_ai_agents:authorize_supervised_key) reads it from here.
        { context: { actionIntentId: intent.id, releaseDecision: { approvalScope: intent.approvalScope, decidedVia: intent.decidedVia }, intentSource: intent.source } },
      );
      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
        intent.id, 'executing', 'completed', expect.anything(),
      );
    });

    it('does NOT claim or execute once the release lease itself has passed, even with approval_expires_at still in the future', async () => {
      // The inverse of the case above, and the reason the worker delegates
      // the deadline to the CAS instead of re-deriving one: a refused claim
      // must be a SILENT exit — no execution, and no second transition that
      // would terminalize a row the reaper owns.
      const intent = baseIntent({
        approvalExpiresAt: new Date(Date.now() + 60 * 60_000),
        releaseBy: new Date(Date.now() - 1_000),
      } as Partial<ActionIntent>);
      // Only the claim is primed BEYOND the load: a refused claim must not
      // reach anything downstream, so priming past it would both weaken the
      // test and leak unconsumed `*Once` stubs into the next one. The load
      // itself must succeed — see the double-delivery case above for why it
      // now runs first (#5205 W04, #5209).
      dbState.selectActionIntentsResults.push([intent]);
      dbState.selectApprovalRequestsResults.push([]);
      leaseAwareClaimOnce(intent);

      await releaseApprovedIntent(intent.id);

      expect(intentServiceMock.transitionIntent).toHaveBeenCalledTimes(1);
      expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
      expect(actorContextMock.buildAuthContextForIntent).not.toHaveBeenCalled();
      expect(auditMock.writeAuditEvent).not.toHaveBeenCalled();
    });
  });

  it('stamps execution_started_at when it claims the intent (approved -> executing)', async () => {
    // #5205 W04 (#5209): the load now runs before the claim, so this drives the
    // WHOLE happy path rather than short-circuiting on a missing row — which
    // also keeps every `*Once` stub consumed instead of leaking into the next
    // test. The assertion is unchanged: the claim patch is what this pins.
    const intent = baseIntent();
    primeThroughRevalidation(intent);
    aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> completed

    await releaseApprovedIntent(intent.id);

    expect(intentServiceMock.transitionIntent).toHaveBeenCalledWith(
      intent.id, 'approved', 'executing',
      expect.objectContaining({ executedAt: null, executionStartedAt: expect.any(Date) }),
      { requireNotExpired: 'release' },
    );
  });

  it('never claims — and never dispatches — when the intent row is gone', async () => {
    // #5205 W04 (#5209): the load moved ahead of the claim, so a deleted or
    // erased intent short-circuits BEFORE anything is claimed. Previously the
    // worker CASed the row to `executing` and only then discovered it was
    // missing, which is a claim taken on a row that does not exist.
    dbState.selectActionIntentsResults.push([]);

    await releaseApprovedIntent('intent-gone');

    expect(intentServiceMock.transitionIntent).not.toHaveBeenCalled();
    expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
  });

  it('happy path: CAS -> revalidate -> executeTool -> CAS completed, with a JSON result', async () => {
    const intent = baseIntent();
    primeThroughRevalidation(intent);
    aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true, message: 'done' }));
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> completed

    await releaseApprovedIntent(intent.id);

    expect(aiGuardrailsMock.checkToolPermission).toHaveBeenCalledWith(
      intent.actionName,
      intent.arguments,
      fakeAuth,
    );
    expect(aiToolsMock.executeTool).toHaveBeenCalledWith(
        intent.actionName, intent.arguments, fakeAuth,
        // P2-5 (#4192): the durable worker ALWAYS names the intent it is
        // releasing. A handler that may only run as an approved release
        // (manage_ai_agents:authorize_supervised_key) reads it from here.
        { context: { actionIntentId: intent.id, releaseDecision: { approvalScope: intent.approvalScope, decidedVia: intent.decidedVia }, intentSource: intent.source } },
      );
    expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
      intent.id,
      'executing',
      'completed',
      expect.objectContaining({
        result: { ok: true, message: 'done' },
        executedAt: expect.any(Date),
      }),
    );
    expect(metricsMock.recordActionIntentEvent).toHaveBeenCalledWith(
      expect.objectContaining({ intentId: intent.id, outcome: 'executed' }),
    );
    expect(auditMock.writeAuditEvent).not.toHaveBeenCalled();
  });

  describe('self-managed DB context tools (#7918)', () => {
    afterEach(() => { aiToolsMock.aiTools.clear(); });

    it('releases a self-managed core tool with NO held transaction around executeTool', async () => {
      const intent = baseIntent();
      aiToolsMock.aiTools.set(intent.actionName, { selfManagedDbContext: true });
      primeThroughRevalidation(intent);
      aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> completed

      await releaseApprovedIntent(intent.id);

      // Same auth and context bag as any other release — only the wrapper differs.
      expect(aiToolsMock.executeTool).toHaveBeenCalledWith(
        intent.actionName, intent.arguments, fakeAuth,
        { context: { actionIntentId: intent.id, releaseDecision: { approvalScope: intent.approvalScope, decidedVia: intent.decidedVia }, intentSource: intent.source } },
      );
      expect(mockedWithAuthContext).not.toHaveBeenCalled();
      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
        intent.id, 'executing', 'completed', expect.anything(),
      );
    });

    it('an action list opts out only those actions; every other release keeps its transaction', async () => {
      const intent = baseIntent();
      aiToolsMock.aiTools.set(intent.actionName, { selfManagedDbContext: ['some_other_action'] });
      primeThroughRevalidation(intent);
      aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true);

      await releaseApprovedIntent(intent.id);

      expect(mockedWithAuthContext).toHaveBeenCalledTimes(1);
      expect(mockedWithAuthContext).toHaveBeenCalledWith(fakeAuth, expect.any(Function));
    });
  });

  describe('external (tool-source) tools — tool catalog W01 PR B (#5216)', () => {
    const TOOL_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const EXT_ARGS = { name: 'Printer 3', companyId: 42 };
    const EXT_DIGEST = computeArgumentDigest(canonicalizeArguments(EXT_ARGS));
    const descriptor = { id: TOOL_ID, qualifiedName: 'hudu__create_asset', tier: 3, revision: 'rev-7', sourceName: 'Hudu' };
    const externalIntent = () => baseIntent({
      actionName: 'hudu__create_asset',
      arguments: EXT_ARGS,
      argumentDigest: EXT_DIGEST,
      approvalScope: 'supervised',
      toolSourceToolId: TOOL_ID,
      toolRevision: 'rev-7',
    } as Partial<ActionIntent>);

    // Deliberately NOT primeThroughRevalidation(): the external branch never
    // consumes its queued checkToolPermission Once-value (and a drift stop
    // returns before the actor/org loads), and a leftover Once leaks into the
    // next test in this file.
    function primeExternal(intent: ActionIntent, opts: { throughActor?: boolean } = { throughActor: true }) {
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // approved -> executing
      dbState.selectActionIntentsResults.push([intent]);
      dbState.selectApprovalRequestsResults.push([
        { id: 'approval-1', status: 'approved', boundArgumentDigest: intent.argumentDigest },
      ]);
      if (opts.throughActor) {
        actorContextMock.buildAuthContextForIntent.mockResolvedValueOnce(fakeAuth);
        tenantStatusMock.getActiveOrgTenant.mockResolvedValueOnce({ orgId: intent.orgId, partnerId: 'partner-1' });
      }
      toolTimeoutsMock.getToolTimeout.mockReturnValue(60_000);
    }

    beforeEach(() => {
      toolSourcesMock.loadTenantToolBindingState.mockResolvedValue({
        tool: { id: TOOL_ID, enabled: true, removedAt: null, revision: 'rev-7', tier: 3 },
        source: { id: 'src-1', status: 'active' },
      });
      toolSourcesMock.loadTenantToolForExecution.mockResolvedValue({ descriptor, source: {} });
      // Not a registered core tool: the registry answers undefined, which
      // must NOT be consulted for an external release (it would read as
      // tier_escalated).
      aiToolsMock.getToolTier.mockReturnValue(undefined);
      aiToolsMock.requiresLiveSession.mockReturnValue(false);
    });

    it('dispatches through executeTenantTool with the revalidated descriptor — never executeTool', async () => {
      const intent = externalIntent();
      primeExternal(intent);
      toolSourcesMock.executeTenantToolDetailed.mockResolvedValueOnce({ isError: false, text: JSON.stringify({ id: 'asset-9' }) });
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> completed

      await releaseApprovedIntent(intent.id);

      expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
      expect(aiGuardrailsMock.checkToolPermission).not.toHaveBeenCalled();
      expect(toolSourcesMock.executeTenantToolDetailed).toHaveBeenCalledWith(
        descriptor,
        EXT_ARGS,
        fakeAuth,
        { surface: 'chat', orgId: intent.orgId, actor: { kind: 'user', id: fakeAuth.user.id } },
      );
      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
        intent.id,
        'executing',
        'completed',
        expect.objectContaining({ result: { id: 'asset-9' }, executedAt: expect.any(Date) }),
      );
    });

    it('a returned {error} from the external tool fails the release as tool_returned_error', async () => {
      const intent = externalIntent();
      primeExternal(intent);
      toolSourcesMock.executeTenantToolDetailed.mockResolvedValueOnce({ isError: true, text: 'MCP call failed: 502' });
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> failed

      await releaseApprovedIntent(intent.id);

      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
        intent.id,
        'executing',
        'failed',
        expect.objectContaining({ errorCode: 'tool_returned_error', result: { error: 'MCP call failed: 502' } }),
      );
    });

    it('fails the release with execution_error when the external tool exceeds its timeout', async () => {
      const intent = externalIntent();
      primeExternal(intent);
      toolTimeoutsMock.getToolTimeout.mockReturnValue(5);
      toolSourcesMock.executeTenantToolDetailed.mockImplementationOnce(() => new Promise(() => {}));
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> failed

      await releaseApprovedIntent(intent.id);

      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
        intent.id,
        'executing',
        'failed',
        expect.objectContaining({ errorCode: 'execution_error' }),
      );
    });

    it("trusts the executor's isError over the body-shape heuristic: {error:null,...} is a SUCCESS", async () => {
      // A third-party MCP body Breeze does not control. `isReturnedToolError`
      // would call this a failure (an `error` key, none of
      // success/data/configured); the executor said otherwise.
      const intent = externalIntent();
      primeExternal(intent);
      toolSourcesMock.executeTenantToolDetailed.mockResolvedValueOnce({
        isError: false,
        text: JSON.stringify({ error: null, ticket: { id: 42 } }),
      });
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> completed

      await releaseApprovedIntent(intent.id);

      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
        intent.id,
        'executing',
        'completed',
        expect.objectContaining({ result: { error: null, ticket: { id: 42 } } }),
      );
    });

    it('an OVERSIZE external error body is still a failed release, not a truncated completion', async () => {
      // > MAX_RESULT_BYTES (64 KiB): the `!truncated` guard would have
      // suppressed the heuristic and recorded this as a completion.
      const intent = externalIntent();
      primeExternal(intent);
      toolSourcesMock.executeTenantToolDetailed.mockResolvedValueOnce({
        isError: true,
        text: 'x'.repeat(70 * 1024),
      });
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> failed

      await releaseApprovedIntent(intent.id);

      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
        intent.id,
        'executing',
        'failed',
        expect.objectContaining({ errorCode: 'tool_returned_error', result: { truncated: true } }),
      );
    });

    it('external_tool_drift: the tool revision changed since approval — failed, nothing dispatched', async () => {
      const intent = externalIntent();
      primeExternal(intent, { throughActor: false });
      toolSourcesMock.loadTenantToolBindingState.mockResolvedValueOnce({
        tool: { id: TOOL_ID, enabled: true, removedAt: null, revision: 'rev-8', tier: 3 },
        source: { id: 'src-1', status: 'active' },
      });
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> failed

      await releaseApprovedIntent(intent.id);

      expect(toolSourcesMock.executeTenantToolDetailed).not.toHaveBeenCalled();
      expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
        intent.id,
        'executing',
        'failed',
        expect.objectContaining({ errorCode: 'external_tool_drift' }),
      );
    });
  });

  it('m365 reset: temporaryPassword is sealed before the completed transition', async () => {
    const intent = baseIntent({ actionName: 'm365_reset_password' });
    primeThroughRevalidation(intent);
    googleHeadlessMock.isHeadlessGoogleTool.mockReturnValue(false);
    m365HeadlessMock.isHeadlessM365Tool.mockReturnValue(true);
    m365HeadlessMock.executeM365ToolHeadless.mockResolvedValueOnce(
      JSON.stringify({
        success: true,
        action: 'm365.user.reset_password',
        userId: 'target-user-1',
        temporaryPassword: 'Tmp-Pass-1234!',
        forceChangeNextSignIn: true,
      }),
    );
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> completed

    await releaseApprovedIntent(intent.id);

    const expectedEnc = `enc:v3:test:${Buffer.from('Tmp-Pass-1234!').toString('base64')}`;
    expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
      intent.id,
      'executing',
      'completed',
      expect.objectContaining({
        result: expect.objectContaining({
          temporaryPasswordEnc: expectedEnc,
          userId: 'target-user-1',
        }),
      }),
    );
    const lastPatch = intentServiceMock.transitionIntent.mock.lastCall![3] as {
      result: Record<string, unknown>;
    };
    expect(lastPatch.result).not.toHaveProperty('temporaryPassword');
    expect(JSON.stringify(lastPatch.result)).not.toContain('Tmp-Pass-1234!');
  });

  it('returned tool error (JSON {error}) -> failed:tool_returned_error, not completed', async () => {
    const intent = baseIntent();
    primeThroughRevalidation(intent);
    // executeTool did not throw, but handed back an error body (e.g. device
    // access revoked after approval). Must be recorded as a FAILED release.
    aiToolsMock.executeTool.mockResolvedValueOnce(
      JSON.stringify({ error: 'Device not found or access denied' }),
    );
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> failed

    await releaseApprovedIntent(intent.id);

    expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
      intent.id,
      'executing',
      'failed',
      expect.objectContaining({
        errorCode: 'tool_returned_error',
        result: { error: 'Device not found or access denied' },
        executedAt: expect.any(Date),
      }),
    );
    // Failure audit written, and NOT recorded as an executed success.
    expect(auditMock.writeAuditEvent).toHaveBeenCalled();
    expect(metricsMock.recordActionIntentEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'executed' }),
    );
  });

  it('a JSON body with both {error} and {success} is treated as success (not a returned error)', async () => {
    const intent = baseIntent();
    primeThroughRevalidation(intent);
    aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ success: true, error: null }));
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> completed

    await releaseApprovedIntent(intent.id);

    expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
      intent.id,
      'executing',
      'completed',
      expect.anything(),
    );
  });

  it('digest_mismatch: no winning approval row found -> failed, executeTool never called', async () => {
    const intent = baseIntent();
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true);
    dbState.selectActionIntentsResults.push([intent]);
    dbState.selectApprovalRequestsResults.push([]); // no approved row
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> failed

    await releaseApprovedIntent(intent.id);

    expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
    expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
      intent.id,
      'executing',
      'failed',
      expect.objectContaining({ errorCode: 'digest_mismatch' }),
    );
    expect(auditMock.writeAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ result: 'failure', details: expect.objectContaining({ errorCode: 'digest_mismatch' }) }),
    );
    expect(metricsMock.recordActionIntentMetric).toHaveBeenCalledWith(intent.source, intent.actionName, 'executed');
  });

  it('digest_mismatch: winning approval digest no longer matches the intent', async () => {
    const intent = baseIntent();
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true);
    dbState.selectActionIntentsResults.push([intent]);
    dbState.selectApprovalRequestsResults.push([
      { id: 'approval-1', status: 'approved', boundArgumentDigest: 'stale-digest' },
    ]);
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true);

    await releaseApprovedIntent(intent.id);

    expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
    expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
      intent.id,
      'executing',
      'failed',
      expect.objectContaining({ errorCode: 'digest_mismatch' }),
    );
  });

  it('tier_escalated: getToolTier increased since intent creation', async () => {
    const intent = baseIntent({ riskTier: 3 });
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true);
    dbState.selectActionIntentsResults.push([intent]);
    dbState.selectApprovalRequestsResults.push([
      { id: 'approval-1', status: 'approved', boundArgumentDigest: intent.argumentDigest },
    ]);
    aiToolsMock.getToolTier.mockReturnValue(4);
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true);

    await releaseApprovedIntent(intent.id);

    expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
    expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
      intent.id,
      'executing',
      'failed',
      expect.objectContaining({ errorCode: 'tier_escalated' }),
    );
  });

  it('tier_escalated: tool no longer exists (getToolTier undefined)', async () => {
    const intent = baseIntent();
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true);
    dbState.selectActionIntentsResults.push([intent]);
    dbState.selectApprovalRequestsResults.push([
      { id: 'approval-1', status: 'approved', boundArgumentDigest: intent.argumentDigest },
    ]);
    aiToolsMock.getToolTier.mockReturnValue(undefined);
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true);

    await releaseApprovedIntent(intent.id);

    expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
    expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
      intent.id,
      'executing',
      'failed',
      expect.objectContaining({ errorCode: 'tier_escalated' }),
    );
  });

  it('actor_invalid: buildAuthContextForIntent returns null', async () => {
    const intent = baseIntent();
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true);
    dbState.selectActionIntentsResults.push([intent]);
    dbState.selectApprovalRequestsResults.push([
      { id: 'approval-1', status: 'approved', boundArgumentDigest: intent.argumentDigest },
    ]);
    aiToolsMock.getToolTier.mockReturnValue(intent.riskTier);
    actorContextMock.buildAuthContextForIntent.mockResolvedValueOnce(null);
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true);

    await releaseApprovedIntent(intent.id);

    expect(tenantStatusMock.getActiveOrgTenant).not.toHaveBeenCalled();
    expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
    expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
      intent.id,
      'executing',
      'failed',
      expect.objectContaining({ errorCode: 'actor_invalid' }),
    );
  });

  it('org_inactive: getActiveOrgTenant returns null', async () => {
    const intent = baseIntent();
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true);
    dbState.selectActionIntentsResults.push([intent]);
    dbState.selectApprovalRequestsResults.push([
      { id: 'approval-1', status: 'approved', boundArgumentDigest: intent.argumentDigest },
    ]);
    aiToolsMock.getToolTier.mockReturnValue(intent.riskTier);
    actorContextMock.buildAuthContextForIntent.mockResolvedValueOnce(fakeAuth);
    tenantStatusMock.getActiveOrgTenant.mockResolvedValueOnce(null);
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true);

    await releaseApprovedIntent(intent.id);

    expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
    expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
      intent.id,
      'executing',
      'failed',
      expect.objectContaining({ errorCode: 'org_inactive' }),
    );
  });

  it('rbac_denied: actor is still an active org member but no longer holds the tool permission', async () => {
    const intent = baseIntent();
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // approved -> executing
    dbState.selectActionIntentsResults.push([intent]);
    dbState.selectApprovalRequestsResults.push([
      { id: 'approval-1', status: 'approved', boundArgumentDigest: intent.argumentDigest },
    ]);
    aiToolsMock.getToolTier.mockReturnValue(intent.riskTier);
    actorContextMock.buildAuthContextForIntent.mockResolvedValueOnce(fakeAuth);
    tenantStatusMock.getActiveOrgTenant.mockResolvedValueOnce({ orgId: intent.orgId, partnerId: 'partner-1' });
    aiGuardrailsMock.checkToolPermission.mockResolvedValueOnce(
      'Insufficient permissions: requires scripts.run',
    );
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> failed

    await releaseApprovedIntent(intent.id);

    expect(aiGuardrailsMock.checkToolPermission).toHaveBeenCalledWith(
      intent.actionName,
      intent.arguments,
      fakeAuth,
    );
    expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
    expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
      intent.id,
      'executing',
      'failed',
      expect.objectContaining({ errorCode: 'rbac_denied' }),
    );
    expect(auditMock.writeAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        result: 'failure',
        details: expect.objectContaining({
          errorCode: 'rbac_denied',
          reason: 'Insufficient permissions: requires scripts.run',
        }),
      }),
    );
    expect(metricsMock.recordActionIntentMetric).toHaveBeenCalledWith(intent.source, intent.actionName, 'executed');
  });

  // Wave-5A review fix (#3827): a kill-derived release veto
  // ('kill_switch_engaged', agentReleaseAuthority.ts) must PAUSE — CAS back
  // to `approved` — never terminally fail an already-human-approved intent,
  // unlike every OTHER revalidation stop above (digest_mismatch,
  // tier_escalated, actor_invalid, org_inactive, rbac_denied, and a
  // non-kill 'agent_policy_denied'), which all still CAS straight to
  // `failed`.
  describe('kill_switch_engaged: pause, do not fail, an agent-originated release', () => {
    function primeAgentIntentThroughClaim(intent: ActionIntent) {
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // approved -> executing
      dbState.selectActionIntentsResults.push([intent]);
      dbState.selectApprovalRequestsResults.push([
        { id: 'approval-1', status: 'approved', boundArgumentDigest: intent.argumentDigest },
      ]);
      aiToolsMock.getToolTier.mockReturnValue(intent.riskTier);
      // revalidateApprovedIntentForRelease's (c)/(d) steps — actor + org
      // active — run BEFORE its (e) agent-authority branch even for an
      // agent-originated intent, so both must resolve truthy to reach
      // checkAgentReleaseAuthority at all.
      actorContextMock.buildAuthContextForIntent.mockResolvedValueOnce(fakeAuth);
      tenantStatusMock.getActiveOrgTenant.mockResolvedValueOnce({ orgId: intent.orgId, partnerId: 'partner-1' });
    }

    it('CASes executing -> approved (not failed) and never calls executeTool', async () => {
      const intent = baseIntent({ requestingAgentRunId: 'run-1' } as Partial<ActionIntent>);
      primeAgentIntentThroughClaim(intent);
      agentReleaseAuthorityMock.checkAgentReleaseAuthority.mockResolvedValueOnce({
        ok: false,
        errorCode: 'kill_switch_engaged',
        details: { policy: 'snapshot', epoch: 7, reason: 'Autonomous AI agents are kill-switched (epoch 7)' },
      });
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> approved

      await releaseApprovedIntent(intent.id);

      expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
        intent.id,
        'executing',
        'approved',
        { executionStartedAt: null },
      );
      // Never the destructive terminal transition this fix replaces.
      expect(intentServiceMock.transitionIntent).not.toHaveBeenCalledWith(
        intent.id, 'executing', 'failed', expect.anything(),
      );
      // Not the same audit/metrics path failIntent takes — no failure record
      // for a paused (not failed) release.
      expect(auditMock.writeAuditEvent).not.toHaveBeenCalled();
      expect(sentryMock.captureException).toHaveBeenCalled();
    });

    it('a lost CAS (row already moved by another delivery) is a silent no-op, matching failIntent', async () => {
      const intent = baseIntent({ requestingAgentRunId: 'run-1' } as Partial<ActionIntent>);
      primeAgentIntentThroughClaim(intent);
      agentReleaseAuthorityMock.checkAgentReleaseAuthority.mockResolvedValueOnce({
        ok: false,
        errorCode: 'kill_switch_engaged',
        details: {},
      });
      intentServiceMock.transitionIntent.mockResolvedValueOnce(false); // lost race

      await releaseApprovedIntent(intent.id);

      expect(auditMock.writeAuditEvent).not.toHaveBeenCalled();
    });

    it('a non-kill agent_policy_denied veto still fails the intent terminally, unchanged', async () => {
      const intent = baseIntent({ requestingAgentRunId: 'run-1' } as Partial<ActionIntent>);
      primeAgentIntentThroughClaim(intent);
      agentReleaseAuthorityMock.checkAgentReleaseAuthority.mockResolvedValueOnce({
        ok: false,
        errorCode: 'agent_policy_denied',
        details: { policy: 'current', reason: 'Agent is disabled' },
      });
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> failed

      await releaseApprovedIntent(intent.id);

      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
        intent.id,
        'executing',
        'failed',
        expect.objectContaining({ errorCode: 'agent_policy_denied' }),
      );
      expect(auditMock.writeAuditEvent).toHaveBeenCalled();
    });

    // Wisp W02: a paused/revoked delegation grant PAUSES like the kill
    // switch; a ceiling violation is terminal.
    it('grant_inactive CASes executing -> approved (pausable) like kill_switch_engaged', async () => {
      const intent = baseIntent({ requestingAgentRunId: 'run-1' } as Partial<ActionIntent>);
      primeAgentIntentThroughClaim(intent);
      agentReleaseAuthorityMock.checkAgentReleaseAuthority.mockResolvedValueOnce({
        ok: false,
        errorCode: 'grant_inactive',
        details: { grantId: 'g1', grantRevisionId: 'r1', code: 'inactive' },
      });
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> approved

      await releaseApprovedIntent(intent.id);

      expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(intent.id, 'executing', 'approved', { executionStartedAt: null });
      expect(intentServiceMock.transitionIntent).not.toHaveBeenCalledWith(
        intent.id, 'executing', 'failed', expect.anything(),
      );
      expect(auditMock.writeAuditEvent).not.toHaveBeenCalled();
    });

    it('grant_ceiling_violation CASes executing -> failed', async () => {
      const intent = baseIntent({ requestingAgentRunId: 'run-1' } as Partial<ActionIntent>);
      primeAgentIntentThroughClaim(intent);
      agentReleaseAuthorityMock.checkAgentReleaseAuthority.mockResolvedValueOnce({
        ok: false,
        errorCode: 'grant_ceiling_violation',
        details: { grantId: 'g1', grantRevisionId: 'r1', code: 'org' },
      });
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> failed

      await releaseApprovedIntent(intent.id);

      expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
        intent.id,
        'executing',
        'failed',
        expect.objectContaining({ errorCode: 'grant_ceiling_violation' }),
      );
    });
  });

  // Wave 5 Part B (#3827): the FINAL pre-effect kill read, immediately
  // before dispatch — a SEPARATE `readAiKillState()` call from the one
  // `checkAgentReleaseAuthority` already makes during revalidation, covering
  // the gap between revalidation finishing and the tool actually dispatching
  // (effect-digest recompute I/O, scheduling jitter, …). Review fix: scoped
  // to AGENT-ORIGINATED releases only (`intent.requestingAgentRunId` set) —
  // an earlier version ran this unconditionally, which reached human-
  // approved chat/mcp_api releases that have never consulted the kill switch
  // and broke flag-off/human-lane inertness. This suite's default fixture
  // (`baseIntent()`) is human/chat-originated, so it now proves the OPPOSITE
  // of what it originally proved: the check does NOT fire for that lane.
  describe('final pre-dispatch kill read (wave 5b, #3827)', () => {
    /** Same shape as `primeAgentIntentThroughClaim` above, duplicated at this
     *  narrower scope: gets an agent-originated intent through revalidation
     *  (actor + org + checkAgentReleaseAuthority) up to the pre-dispatch read. */
    function primeAgentIntentThroughClaim(intent: ActionIntent) {
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // approved -> executing
      dbState.selectActionIntentsResults.push([intent]);
      dbState.selectApprovalRequestsResults.push([
        { id: 'approval-1', status: 'approved', boundArgumentDigest: intent.argumentDigest },
      ]);
      aiToolsMock.getToolTier.mockReturnValue(intent.riskTier);
      actorContextMock.buildAuthContextForIntent.mockResolvedValueOnce(fakeAuth);
      tenantStatusMock.getActiveOrgTenant.mockResolvedValueOnce({ orgId: intent.orgId, partnerId: 'partner-1' });
      toolTimeoutsMock.getToolTimeout.mockReturnValue(60_000);
    }

    it('pauses (executing -> approved), never dispatches executeTool, when the pre-dispatch read comes back killed for an agent-originated release', async () => {
      const intent = baseIntent({ requestingAgentRunId: 'run-1' } as Partial<ActionIntent>);
      primeAgentIntentThroughClaim(intent);
      killStateMock.readAiKillState.mockResolvedValueOnce({ killed: true, epoch: 9 });
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> approved

      await releaseApprovedIntent(intent.id);

      expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
        intent.id,
        'executing',
        'approved',
        { executionStartedAt: null },
      );
      expect(intentServiceMock.transitionIntent).not.toHaveBeenCalledWith(
        intent.id, 'executing', 'failed', expect.anything(),
      );
      expect(auditMock.writeAuditEvent).not.toHaveBeenCalled();
    });

    it('a lost CAS on the pre-dispatch pause is a silent no-op, matching the other kill-derived pause path', async () => {
      const intent = baseIntent({ requestingAgentRunId: 'run-1' } as Partial<ActionIntent>);
      primeAgentIntentThroughClaim(intent);
      killStateMock.readAiKillState.mockResolvedValueOnce({ killed: true, epoch: 9 });
      intentServiceMock.transitionIntent.mockResolvedValueOnce(false); // lost race

      await releaseApprovedIntent(intent.id);

      expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
      expect(auditMock.writeAuditEvent).not.toHaveBeenCalled();
    });

    it('dispatches normally for an agent-originated release when the pre-dispatch read is not killed', async () => {
      const intent = baseIntent({ requestingAgentRunId: 'run-1' } as Partial<ActionIntent>);
      primeAgentIntentThroughClaim(intent);
      aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> completed

      await releaseApprovedIntent(intent.id);

      expect(killStateMock.readAiKillState).toHaveBeenCalled();
      expect(aiToolsMock.executeTool).toHaveBeenCalledWith(
        intent.actionName, intent.arguments, fakeAuth,
        // P2-5 (#4192): the durable worker ALWAYS names the intent it is
        // releasing. A handler that may only run as an approved release
        // (manage_ai_agents:authorize_supervised_key) reads it from here.
        { context: { actionIntentId: intent.id, releaseDecision: { approvalScope: intent.approvalScope, decidedVia: intent.decidedVia }, intentSource: intent.source } },
      );
      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
        intent.id, 'executing', 'completed', expect.anything(),
      );
    });

    // Review fix: this is the load-bearing test for the fix itself. Before
    // it, this exact scenario (a human/chat-originated release, killed:
    // true) would have PAUSED a human's already-approved action on a lane
    // that has never consulted the kill switch — breaking BOTH flag-off
    // inertness (a new, unflagged path became reachable on the human lane)
    // and durability (a transient DB blip on this shared, fail-closed read
    // could silently strand an approved human action until the expiry
    // reaper terminalises it).
    it('does NOT consult the kill switch, and dispatches normally, for a human/chat-originated release even when the (unread) kill state would report killed', async () => {
      const intent = baseIntent(); // default: human/chat-originated, no requestingAgentRunId
      primeThroughRevalidation(intent);
      // If the worker read this at all for a human intent, it would pause —
      // proving the assertions below actually distinguish "not called" from
      // "called and happened to come back not-killed".
      killStateMock.readAiKillState.mockResolvedValueOnce({ killed: true, epoch: 9 });
      aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> completed

      await releaseApprovedIntent(intent.id);

      expect(killStateMock.readAiKillState).not.toHaveBeenCalled();
      expect(aiToolsMock.executeTool).toHaveBeenCalledWith(
        intent.actionName, intent.arguments, fakeAuth,
        // P2-5 (#4192): the durable worker ALWAYS names the intent it is
        // releasing. A handler that may only run as an approved release
        // (manage_ai_agents:authorize_supervised_key) reads it from here.
        { context: { actionIntentId: intent.id, releaseDecision: { approvalScope: intent.approvalScope, decidedVia: intent.decidedVia }, intentSource: intent.source } },
      );
      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
        intent.id, 'executing', 'completed', expect.anything(),
      );
    });
  });

  // Task 7 — effect-digest revalidation (tier3-supervised-four-eyes design
  // §4.1): a four_eyes intent whose stored effect_digest no longer matches
  // the freshly recomputed one (e.g. the approved script's body was edited
  // during the approval window) must fail closed and never execute — this
  // is the TOCTOU gap argumentDigest alone cannot close (see
  // effectDigest.ts's header comment).
  describe('effect-digest revalidation', () => {
    it('content_changed: recomputed digest no longer matches the stored one — fails before executeTool, audit records the code', async () => {
      const intent = baseIntent({ effectDigest: 'a'.repeat(64) });
      primeThroughRevalidation(intent);
      effectDigestMock.computeEffectDigestForRelease.mockResolvedValueOnce({ digest: 'b'.repeat(64) }); // drifted
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> failed

      await releaseApprovedIntent(intent.id);

      // The third argument is asserted as the ACTUAL db handle, not
      // expect.anything(): the recompute has to run against the same
      // system-scoped handle the worker wrapped in withSystemDbAccessContext.
      // With expect.anything() this assertion still passed when the wrong
      // handle (or any truthy value) was threaded through — and a resolver
      // reading through a GUC-less handle silently returns zero rows, which
      // would fail EVERY pinned release as content_changed.
      expect(effectDigestMock.computeEffectDigestForRelease).toHaveBeenCalledWith(
        intent.actionName,
        intent.arguments,
        mockedDb,
        { intentOrgId: intent.orgId },
      );
      expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
        intent.id,
        'executing',
        'failed',
        expect.objectContaining({ errorCode: 'content_changed' }),
      );
      expect(auditMock.writeAuditEvent).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          result: 'failure',
          details: expect.objectContaining({ errorCode: 'content_changed' }),
        }),
      );
      expect(metricsMock.recordActionIntentMetric).toHaveBeenCalledWith(intent.source, intent.actionName, 'executed');
    });

    // Feature maturity registry: an approved intent for a hidden feature's tool (the feature was
    // hidden after approval) fails terminally before any dispatch, and the server log says why.
    // Fixture index: no hidden feature owns a tool yet.
    it('tool_unavailable: a hidden feature\'s tool is refused terminally, never executed', async () => {
      const { _setAiToolFeatureIndexForTest } = await import('../services/aiToolEnvGates');
      const intent = baseIntent();
      _setAiToolFeatureIndexForTest(new Map([[intent.actionName, 'asset_circuits']]));
      vi.stubEnv('BREEZE_PREVIEW_FEATURES', '');
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        primeThroughRevalidation(intent);
        intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> failed

        await releaseApprovedIntent(intent.id);

        expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
        expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
          intent.id, 'executing', 'failed', expect.objectContaining({ errorCode: 'tool_unavailable' }),
        );
        expect(warn).toHaveBeenCalledWith(expect.stringContaining(`[featureMaturity] refused released intent ${intent.id}`));
      } finally {
        _setAiToolFeatureIndexForTest(null);
        vi.unstubAllEnvs();
        warn.mockRestore();
      }
    });

    // Topology M4-D3 (#6000): a tool whose pin is MANDATORY never inherits the
    // "NULL digest means nothing to check" fallback.
    it('digest_required: diagnose_connectivity with no pinned digest fails before any recompute or execution', async () => {
      const intent = baseIntent({ actionName: 'diagnose_connectivity', effectDigest: null });
      primeThroughRevalidation(intent);
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> failed

      await releaseApprovedIntent(intent.id);

      expect(effectDigestMock.computeEffectDigestForRelease).not.toHaveBeenCalled();
      expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
        intent.id, 'executing', 'failed', expect.objectContaining({ errorCode: 'digest_required' }),
      );
    });

    it.each([
      ['push', { action: 'push', provider: 'xero', invoiceId: '00000000-0000-4000-8000-0000000000a1' }],
      ['push_bulk', { action: 'push_bulk', provider: 'xero', invoiceIds: ['00000000-0000-4000-8000-0000000000a1'] }],
    ])('digest_required: manage_accounting_sync %s with no pinned digest fails before any recompute or execution', async (_n, args) => {
      const intent = baseIntent({ actionName: 'manage_accounting_sync', arguments: args, argumentDigest: computeArgumentDigest(canonicalizeArguments(args)), effectDigest: null });
      primeThroughRevalidation(intent);
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> failed

      await releaseApprovedIntent(intent.id);

      expect(effectDigestMock.computeEffectDigestForRelease).not.toHaveBeenCalled();
      expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
        intent.id, 'executing', 'failed', expect.objectContaining({ errorCode: 'digest_required' }),
      );
    });

    it('digest_required: a remediate_vulnerability approval from before #14577 has no digest and installs nothing', async () => {
      const args = { deviceVulnerabilityIds: ['00000000-0000-4000-8000-0000000000a1'] };
      const intent = baseIntent({ actionName: 'remediate_vulnerability', arguments: args, argumentDigest: computeArgumentDigest(canonicalizeArguments(args)), effectDigest: null });
      primeThroughRevalidation(intent);
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> failed

      await releaseApprovedIntent(intent.id);

      expect(effectDigestMock.computeEffectDigestForRelease).not.toHaveBeenCalled();
      expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
        intent.id, 'executing', 'failed', expect.objectContaining({ errorCode: 'digest_required' }),
      );
    });

    const STATUS_ARGS = { action: 'status', provider: 'xero' };
    it('control: manage_accounting_sync status with a null digest does not fail on digest_required', async () => {
      const intent = baseIntent({ actionName: 'manage_accounting_sync', arguments: STATUS_ARGS, argumentDigest: computeArgumentDigest(canonicalizeArguments(STATUS_ARGS)), effectDigest: null });
      primeThroughRevalidation(intent);
      aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true);

      await releaseApprovedIntent(intent.id);

      expect(aiToolsMock.executeTool).toHaveBeenCalledTimes(1);
      for (const call of intentServiceMock.transitionIntent.mock.calls) {
        expect(call[3]).not.toEqual(expect.objectContaining({ errorCode: 'digest_required' }));
      }
    });

    it('releases diagnose_connectivity with its topology AI preconditions resolved BEFORE the release context opens (review R1)', async () => {
      const digest = 'd'.repeat(64);
      const intent = baseIntent({ actionName: 'diagnose_connectivity', effectDigest: digest });
      primeThroughRevalidation(intent);
      effectDigestMock.computeEffectDigestForRelease.mockResolvedValueOnce({ digest });
      const order: string[] = [];
      topologyPreconditionsMock.withTopologyReleasePreconditions.mockImplementationOnce(async (_a: string, _o: string, fn: () => Promise<unknown>) => {
        order.push('preconditions');
        return fn();
      });
      authMock.dbAccessContextFromAuth.mockImplementationOnce((auth: unknown) => { order.push('releaseContext'); return { mock: 'ctx', auth }; });
      aiToolsMock.executeTool.mockImplementationOnce(async () => { order.push('execute'); return JSON.stringify({ ok: true }); });
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true);

      await releaseApprovedIntent(intent.id);

      expect(topologyPreconditionsMock.withTopologyReleasePreconditions).toHaveBeenCalledWith('diagnose_connectivity', intent.orgId, expect.any(Function));
      expect(order).toEqual(['preconditions', 'releaseContext', 'execute']);
    });

    it('proceeds to execute when the recomputed digest still matches the stored one', async () => {
      const digest = 'c'.repeat(64);
      const intent = baseIntent({ effectDigest: digest });
      primeThroughRevalidation(intent);
      effectDigestMock.computeEffectDigestForRelease.mockResolvedValueOnce({ digest }); // unchanged
      aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> completed

      await releaseApprovedIntent(intent.id);

      // No verified material came back (this tool has no snapshot to carry),
      // so `verifiedRunScript` is absent — the context bag itself is still
      // present, carrying only the releasing intent's id (P2-5, #4192).
      expect(aiToolsMock.executeTool).toHaveBeenCalledWith(
        intent.actionName, intent.arguments, fakeAuth,
        // P2-5 (#4192): the durable worker ALWAYS names the intent it is
        // releasing. A handler that may only run as an approved release
        // (manage_ai_agents:authorize_supervised_key) reads it from here.
        { context: { actionIntentId: intent.id, releaseDecision: { approvalScope: intent.approvalScope, decidedVia: intent.decidedVia }, intentSource: intent.source } },
      );
      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
        intent.id,
        'executing',
        'completed',
        expect.anything(),
      );
    });

    // #3409 PR4c-1: the recompute already read the script row and resolved the
    // tenant variables. Handing that verified material to the handler is what
    // closes the check/use window — a handler that re-reads can execute
    // something the digest never saw.
    it('hands the verified material from the matching recompute to executeTool as the execution context', async () => {
      const digest = 'c'.repeat(64);
      const intent = baseIntent({ effectDigest: digest });
      primeThroughRevalidation(intent);
      const verifiedRunScript = {
        snapshot: { script: { id: 'script-1' } },
        scriptRow: { id: 'script-1' },
        scope: { orgIds: new Set(['org-1']) },
      };
      effectDigestMock.computeEffectDigestForRelease.mockResolvedValueOnce({
        digest,
        context: { verifiedRunScript },
      });
      aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> completed

      await releaseApprovedIntent(intent.id);

      const call = aiToolsMock.executeTool.mock.calls[0]!;
      expect(call.slice(0, 3)).toEqual([intent.actionName, intent.arguments, fakeAuth]);
      // Identity, not shape: the handler must receive the very object the
      // recompute resolved, not an equal-looking reconstruction.
      const context = (call[3] as { context?: ToolExecutionContext }).context!;
      expect(context.verifiedRunScript).toBe(verifiedRunScript);
      // …and the releasing intent's id rides ALONGSIDE it, not instead of it.
      expect(context.actionIntentId).toBe(intent.id);
    });

    // Network-isolation W13 (#10101): the release_containment handler refuses
    // without the episode binding the approval was pinned over, so the worker
    // must forward it from the matching recompute, by identity.
    it('forwards the release_containment episode binding from the matching recompute', async () => {
      const digest = 'c'.repeat(64);
      const releaseArgs = {
        deviceId: '11111111-1111-4111-8111-111111111111',
        isolationId: '33333333-3333-4333-8333-333333333333',
        reason: 'Incident contained',
      };
      const intent = baseIntent({
        effectDigest: digest, actionName: 'release_containment', arguments: releaseArgs,
        argumentDigest: computeArgumentDigest(canonicalizeArguments(releaseArgs)),
      });
      primeThroughRevalidation(intent);
      const verifiedIsolationRelease = {
        orgId: intent.orgId, deviceId: releaseArgs.deviceId, isolationId: releaseArgs.isolationId, generation: 3,
      };
      effectDigestMock.computeEffectDigestForRelease.mockResolvedValueOnce({ digest, context: { verifiedIsolationRelease } });
      aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ success: true }));
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> completed

      await releaseApprovedIntent(intent.id);

      expect(effectDigestMock.computeEffectDigestForRelease).toHaveBeenCalledWith('release_containment', releaseArgs, expect.anything(), { intentOrgId: intent.orgId });
      const call = aiToolsMock.executeTool.mock.calls[0]!;
      expect(call.slice(0, 2)).toEqual(['release_containment', releaseArgs]);
      const context = (call[3] as { context?: ToolExecutionContext }).context!;
      expect(context.verifiedIsolationRelease).toBe(verifiedIsolationRelease);
      expect(context.actionIntentId).toBe(intent.id);
    });

    it('refuses a release_containment intent with no pinned digest before executing (mandatory pin)', async () => {
      const args = { deviceId: 'd', isolationId: 'i', reason: 'r' };
      const intent = baseIntent({
        effectDigest: null, actionName: 'release_containment', arguments: args,
        argumentDigest: computeArgumentDigest(canonicalizeArguments(args)),
      });
      primeThroughRevalidation(intent);
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> failed

      await releaseApprovedIntent(intent.id);

      expect(effectDigestMock.computeEffectDigestForRelease).not.toHaveBeenCalled();
      expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
        intent.id, 'executing', 'failed', expect.objectContaining({ errorCode: 'digest_required' }),
      );
    });

    it('never executes — and never forwards the verified material — when the digest mismatches', async () => {
      const intent = baseIntent({ effectDigest: 'a'.repeat(64) });
      primeThroughRevalidation(intent);
      effectDigestMock.computeEffectDigestForRelease.mockResolvedValueOnce({
        digest: 'b'.repeat(64), // drifted
        context: { verifiedRunScript: { snapshot: {}, scriptRow: {}, scope: {} } },
      });
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> failed

      await releaseApprovedIntent(intent.id);

      expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
        intent.id,
        'executing',
        'failed',
        expect.objectContaining({ errorCode: 'content_changed' }),
      );
    });

    it('a NULL stored effect digest (supervised, or an unpinnable four_eyes intent) skips the check entirely', async () => {
      const intent = baseIntent({ effectDigest: null });
      primeThroughRevalidation(intent);
      aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> completed

      await releaseApprovedIntent(intent.id);

      // The skip must come from the SHARED predicate, not a locally
      // re-derived one — that divergence (`!== null` here vs truthiness in
      // services/aiAgentSdk.ts) is what made the two release paths behave
      // oppositely on an `undefined` effectDigest.
      expect(effectDigestMock.hasPinnedDigest).toHaveBeenCalledWith(intent);
      expect(effectDigestMock.computeEffectDigestForRelease).not.toHaveBeenCalled();
      expect(aiToolsMock.executeTool).toHaveBeenCalled();
      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
        intent.id,
        'executing',
        'completed',
        expect.anything(),
      );
    });

    it('digest_check_failed: a throwing recompute fails the intent closed and categorized, instead of stranding it for the 20-minute stale-executing reaper', async () => {
      // The recompute is issued AFTER the intent is already CASed to
      // `executing`. Left unwrapped, a transient DB fault here escapes
      // releaseApprovedIntent -> BullMQ retries -> the retry's claim CAS
      // sees `executing` and returns silently -> the row sits until
      // reapStaleExecutingIntents flips it to failed:execution_lost at
      // STALE_EXECUTING_TIMEOUT_MINUTES. That code means "the worker died
      // mid-flight, unknown whether the tool ran" — provably false here,
      // since the failure happens strictly before execution.
      const intent = baseIntent({ effectDigest: 'd'.repeat(64) });
      primeThroughRevalidation(intent);
      effectDigestMock.computeEffectDigestForRelease.mockRejectedValueOnce(new Error('connection terminated'));
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> failed

      await expect(releaseApprovedIntent(intent.id)).resolves.toBeUndefined();

      expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
        intent.id,
        'executing',
        'failed',
        // No executedAt: nothing ran, so the row must NOT look like a
        // post-execution failure.
        { errorCode: 'digest_check_failed' },
      );
      expect(auditMock.writeAuditEvent).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          result: 'failure',
          details: expect.objectContaining({
            errorCode: 'digest_check_failed',
            error: 'connection terminated',
          }),
        }),
      );
      expect(metricsMock.recordActionIntentMetric).toHaveBeenCalledWith(
        intent.source, intent.actionName, 'executed',
      );
      expect(sentryMock.captureException).toHaveBeenCalled();
    });

    it('digest_check_failed is distinct from content_changed — a drifted digest is not reported as an infrastructure fault', async () => {
      // Two different operator signals: "the target changed under the
      // approval" (a real security stop) vs "we could not check". Collapsing
      // them would make a DB blip read as tampering.
      const intent = baseIntent({ effectDigest: 'e'.repeat(64) });
      primeThroughRevalidation(intent);
      effectDigestMock.computeEffectDigestForRelease.mockResolvedValueOnce({ digest: 'f'.repeat(64) });
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true);

      await releaseApprovedIntent(intent.id);

      const patch = intentServiceMock.transitionIntent.mock.lastCall![3] as { errorCode: string };
      expect(patch.errorCode).toBe('content_changed');
      expect(patch.errorCode).not.toBe('digest_check_failed');
    });
  });

  it('fails a session-aware tool with session_required and never calls executeTool', async () => {
    // Not google_* or m365_disable_user/m365_reset_password (both headless as
    // of Task 9) — a generic session-aware, non-headless tool name so this
    // case can't be confused with either headless carve-out.
    const intent = baseIntent({ id: 'intent-2', actionName: 'some_session_aware_tool' });
    primeThroughRevalidation(intent);
    aiToolsMock.requiresLiveSession.mockReturnValueOnce(true);
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> failed

    await releaseApprovedIntent('intent-2');

    expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
    expect(intentServiceMock.transitionIntent).toHaveBeenCalledWith(
      'intent-2',
      'executing',
      'failed',
      expect.objectContaining({ errorCode: 'session_required' }),
    );
  });

  it('executeTool throws -> failed:execution_error, with executedAt stamped', async () => {
    const intent = baseIntent();
    primeThroughRevalidation(intent);
    aiToolsMock.executeTool.mockRejectedValueOnce(new Error('boom'));
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> failed

    await releaseApprovedIntent(intent.id);

    expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
      intent.id,
      'executing',
      'failed',
      expect.objectContaining({ errorCode: 'execution_error', executedAt: expect.any(Date) }),
    );
    expect(auditMock.writeAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ details: expect.objectContaining({ error: 'boom' }) }),
    );
  });

  it('fails the intent with execution_error when the tool exceeds its timeout', async () => {
    const intent = baseIntent();
    primeThroughRevalidation(intent);
    toolTimeoutsMock.getToolTimeout.mockReturnValue(5); // tiny — real withToolTimeout fires fast
    aiToolsMock.executeTool.mockReturnValue(new Promise<string>(() => {})); // never settles
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> failed

    await releaseApprovedIntent(intent.id);

    expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
      intent.id,
      'executing',
      'failed',
      expect.objectContaining({ errorCode: 'execution_error', executedAt: expect.any(Date) }),
    );
  });

  it('result over 64 KiB is stored as {truncated:true}, and still completes', async () => {
    const intent = baseIntent();
    primeThroughRevalidation(intent);
    const hugeResult = JSON.stringify({ data: 'x'.repeat(70 * 1024) });
    aiToolsMock.executeTool.mockResolvedValueOnce(hugeResult);
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true);

    await releaseApprovedIntent(intent.id);

    expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
      intent.id,
      'executing',
      'completed',
      expect.objectContaining({ result: { truncated: true } }),
    );
    expect(metricsMock.recordActionIntentEvent).toHaveBeenCalledWith(
      expect.objectContaining({ details: expect.objectContaining({ truncated: true }) }),
    );
  });

  it('non-JSON string result is wrapped as {raw: ...}', async () => {
    const intent = baseIntent();
    primeThroughRevalidation(intent);
    aiToolsMock.executeTool.mockResolvedValueOnce('plain text result');
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true);

    await releaseApprovedIntent(intent.id);

    expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
      intent.id,
      'executing',
      'completed',
      expect.objectContaining({ result: { raw: 'plain text result' } }),
    );
  });

  it('lost the executing->completed CAS after real execution: logs, does not throw', async () => {
    const intent = baseIntent();
    primeThroughRevalidation(intent);
    aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
    intentServiceMock.transitionIntent.mockResolvedValueOnce(false); // lost completed CAS

    await expect(releaseApprovedIntent(intent.id)).resolves.toBeUndefined();

    expect(sentryMock.captureException).toHaveBeenCalled();
    expect(metricsMock.recordActionIntentEvent).not.toHaveBeenCalled();
  });

  it('intent row missing after the CAS (unreachable in practice): logs and returns', async () => {
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true);
    dbState.selectActionIntentsResults.push([]);

    await expect(releaseApprovedIntent('intent-missing')).resolves.toBeUndefined();
    expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
  });

  describe('headless Google branch', () => {
    it('executes a headless Google tool and CASes to completed (not session_required)', async () => {
      // orgId deliberately distinct from fakeAuth.orgId ('org-1') so the
      // executeGoogleToolHeadless assertion below can only pass if the worker
      // threads intent.orgId through — not auth.orgId.
      const intent = baseIntent({ actionName: 'google_suspend_user', orgId: 'org-2' });
      primeThroughRevalidation(intent);
      googleHeadlessMock.isHeadlessGoogleTool.mockReturnValue(true);
      // Real-world case is isHeadlessGoogleTool=true AND requiresLiveSession=true:
      // this proves the worker's `!isHeadlessGoogleTool(...) && requiresLiveSession(...)`
      // gate genuinely short-circuits on the headless clause rather than the
      // test passing only because requiresLiveSession defaulted to falsy.
      aiToolsMock.requiresLiveSession.mockReturnValue(true);
      googleHeadlessMock.executeGoogleToolHeadless.mockResolvedValueOnce('Suspended Google Workspace user u@x.com.');
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> completed

      await releaseApprovedIntent(intent.id);

      expect(googleHeadlessMock.executeGoogleToolHeadless).toHaveBeenCalledWith(
        'google_suspend_user', intent.arguments, intent.orgId,
      );
      expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
        intent.id, 'executing', 'completed', expect.objectContaining({ executedAt: expect.any(Date) }),
      );
    });

    it('fails connection_unavailable when the headless executor throws GoogleConnectionUnavailableError', async () => {
      const intent = baseIntent({ actionName: 'google_suspend_user' });
      primeThroughRevalidation(intent);
      googleHeadlessMock.isHeadlessGoogleTool.mockReturnValue(true);
      googleHeadlessMock.executeGoogleToolHeadless.mockRejectedValueOnce(
        new GoogleConnectionUnavailableError(JSON.stringify({ error: 'no_google_connection' })),
      );
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> failed

      await releaseApprovedIntent(intent.id);

      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
        intent.id, 'executing', 'failed', expect.objectContaining({ errorCode: 'connection_unavailable' }),
      );
      expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
    });

    it('still fails session_required for a non-headless session-aware tool (deferral intact for everything else)', async () => {
      const intent = baseIntent({ actionName: 'some_other_session_tool' });
      primeThroughRevalidation(intent);
      googleHeadlessMock.isHeadlessGoogleTool.mockReturnValue(false);
      m365HeadlessMock.isHeadlessM365Tool.mockReturnValue(false);
      aiToolsMock.requiresLiveSession.mockReturnValue(true);
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> failed

      await releaseApprovedIntent(intent.id);

      expect(googleHeadlessMock.executeGoogleToolHeadless).not.toHaveBeenCalled();
      expect(m365HeadlessMock.executeM365ToolHeadless).not.toHaveBeenCalled();
      expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
        intent.id, 'executing', 'failed', expect.objectContaining({ errorCode: 'session_required' }),
      );
    });
  });

  describe('headless M365 branch', () => {
    it('executes a headless M365 tool and CASes to completed (not session_required), threading intent.id as idempotencyKey', async () => {
      // orgId deliberately distinct from fakeAuth.orgId ('org-1') so the
      // executeM365ToolHeadless assertion below can only pass if the worker
      // threads intent.orgId through — not auth.orgId.
      const intent = baseIntent({ actionName: 'm365_disable_user', orgId: 'org-2' });
      primeThroughRevalidation(intent);
      m365HeadlessMock.isHeadlessM365Tool.mockReturnValue(true);
      // Real-world case is isHeadlessM365Tool=true AND requiresLiveSession=true:
      // proves the worker's guard genuinely short-circuits on the headless
      // clause rather than passing only because requiresLiveSession defaulted
      // to falsy.
      aiToolsMock.requiresLiveSession.mockReturnValue(true);
      m365HeadlessMock.executeM365ToolHeadless.mockResolvedValueOnce(
        JSON.stringify({ success: true, action: 'm365.user.disable', userId: 'u1' }),
      );
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> completed

      await releaseApprovedIntent(intent.id);

      expect(m365HeadlessMock.executeM365ToolHeadless).toHaveBeenCalledWith(
        'm365_disable_user', intent.arguments, intent.orgId, intent.id,
      );
      expect(googleHeadlessMock.executeGoogleToolHeadless).not.toHaveBeenCalled();
      expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
        intent.id, 'executing', 'completed', expect.objectContaining({ executedAt: expect.any(Date) }),
      );
    });

    it('fails connection_unavailable when the headless executor throws M365ConnectionUnavailableError', async () => {
      const intent = baseIntent({ actionName: 'm365_reset_password' });
      primeThroughRevalidation(intent);
      m365HeadlessMock.isHeadlessM365Tool.mockReturnValue(true);
      m365HeadlessMock.executeM365ToolHeadless.mockRejectedValueOnce(
        new M365ConnectionUnavailableError(JSON.stringify({ error: 'connection_not_ready' })),
      );
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> failed

      await releaseApprovedIntent(intent.id);

      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
        intent.id, 'executing', 'failed', expect.objectContaining({ errorCode: 'connection_unavailable' }),
      );
      expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
    });
  });

  // #6354 W05 — typed caller-verification refusals through the worker.
  describe('caller-verification refusals', () => {
    const payload = {
      orgId: 'org-1', contactId: null, action: 'disable_user' as const,
      requiredTier: 2, reason: 'contact_fenced' as const, latest: null,
    };
    const refusal = { error: 'Caller verification required', requiresCallerVerification: payload };
    // Runs the REAL revalidation (so every `*Once` mock primeThroughRevalidation
    // queued is consumed and cannot leak into later tests), then substitutes
    // the refusal the orchestrator's consume step would return.
    async function refuseRevalidationOnce(errorCode: string) {
      const actual = await vi.importActual<typeof import('../services/actionIntents/revalidateRelease')>(
        '../services/actionIntents/revalidateRelease',
      );
      vi.mocked(revalidateApprovedIntentForRelease).mockImplementationOnce(async (...args) => {
        await actual.revalidateApprovedIntentForRelease(...args);
        return { ok: false, errorCode, details: { requiresCallerVerification: payload } };
      });
    }

    it('a typed refusal from dispatch terminalises once as caller_verification_required with the result and does not rethrow', async () => {
      const intent = baseIntent({ actionName: 'm365_disable_user' });
      primeThroughRevalidation(intent);
      m365HeadlessMock.isHeadlessM365Tool.mockReturnValue(true);
      m365HeadlessMock.executeM365ToolHeadless.mockRejectedValueOnce(new CallerVerificationRequiredError(payload));
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> failed

      await expect(releaseApprovedIntent(intent.id)).resolves.toBeUndefined();

      const failedCalls = intentServiceMock.transitionIntent.mock.calls.filter((c) => c[2] === 'failed');
      expect(failedCalls).toHaveLength(1);
      expect(failedCalls[0]).toEqual([
        intent.id, 'executing', 'failed',
        expect.objectContaining({ errorCode: 'caller_verification_required', result: refusal }),
      ]);
      // Nothing was sent, so it is not an attempted execution.
      expect((failedCalls[0]![3] as Record<string, unknown>).executedAt).toBeUndefined();
      expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
    });

    it('a revalidation refusal persists the typed result for that code', async () => {
      const intent = baseIntent({ actionName: 'm365_disable_user' });
      primeThroughRevalidation(intent);
      await refuseRevalidationOnce('caller_verification_required');
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> failed

      await expect(releaseApprovedIntent(intent.id)).resolves.toBeUndefined();

      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
        intent.id, 'executing', 'failed',
        expect.objectContaining({ errorCode: 'caller_verification_required', result: refusal }),
      );
      expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
      expect(m365HeadlessMock.executeM365ToolHeadless).not.toHaveBeenCalled();
    });

    it('other failure codes never persist a result even when details carry a payload', async () => {
      const intent = baseIntent({ actionName: 'm365_disable_user' });
      primeThroughRevalidation(intent);
      await refuseRevalidationOnce('actor_invalid');
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true);

      await releaseApprovedIntent(intent.id);

      const patch = intentServiceMock.transitionIntent.mock.calls.at(-1)![3] as Record<string, unknown>;
      expect(patch.errorCode).toBe('actor_invalid');
      expect(patch).not.toHaveProperty('result');
    });
  });

  // P2-1 (#4188, Task 3): a Tier-2 `supervised` agent intent (manage_alerts:
  // suppress — see intentService.tier2Agent.test.ts for the creation-side
  // classification) needs NO change to this worker's own release logic: the
  // release path never hard-codes `riskTier >= 3` anywhere (checked directly
  // — revalidateApprovedIntentForRelease's own tier check at (b) only rejects
  // an ESCALATION, `currentTier > intent.riskTier`, which a Tier-2 row with a
  // Tier-1 base-registered tool never trips), so this is a same-shape release
  // as any other agent-originated intent. This test proves that empirically
  // rather than by inspection alone. Modeled on "dispatches normally for an
  // agent-originated release when the pre-dispatch read is not killed" above
  // — the only difference is the intent's own content (manage_alerts, riskTier
  // 2, approvalScope supervised) and a distinct `agentAuth` (rather than the
  // human `fakeAuth`) returned by `buildAuthContextForIntent`, proving
  // `executeTool` is invoked with the REBUILT AGENT auth, not a human one.
  describe('Tier-2 supervised agent intents (P2-1, #4188)', () => {
    const agentAuth = {
      principal: { kind: 'ai_agent' as const, agentId: 'agent-1', runId: 'run-1' },
      user: { id: 'agent-1', email: 'agent+agent-1@breeze.internal', name: 'Verdict agent', isPlatformAdmin: false },
      token: {},
      partnerId: 'partner-1',
      orgId: 'org-1',
      scope: 'organization' as const,
      accessibleOrgIds: ['org-1'],
      orgCondition: () => undefined,
      canAccessOrg: () => true,
    };

    // #6907: this test used to assert the release ran under the rebuilt AGENT
    // auth. That was the bug — every mutating `manage_alerts` action writes a
    // `users` FK (`ml_feedback_events.actor_user_id` for suppress), so under
    // the agent id the write is a 23503 on a real database. The Tier-2 release
    // mechanics this test exists for are unchanged; only the executing
    // principal is now the approver (USER_OWNED_RELEASE_ACTIONS).
    const approverAuth = {
      principal: { kind: 'user_session' as const },
      user: { id: 'approver-1', email: 'tech@example.com', name: 'Tess Tech', isPlatformAdmin: false },
      token: {},
      partnerId: 'partner-1',
      orgId: 'org-1',
      scope: 'organization' as const,
      accessibleOrgIds: ['org-1'],
      orgCondition: () => undefined,
      canAccessOrg: () => true,
    };

    it('releaseApprovedIntent executes a Tier-2 manage_alerts intent through executeTool as the approver (#6907)', async () => {
      const args = { action: 'suppress', alertId: 'alert-1', suppressDuration: 24 };
      const intent = baseIntent({
        actionName: 'manage_alerts',
        arguments: args,
        argumentDigest: computeArgumentDigest(canonicalizeArguments(args)),
        riskTier: 2,
        approvalScope: 'supervised',
        requestedByUserId: null,
        requestingAgentRunId: 'run-1',
      } as Partial<ActionIntent>);

      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // approved -> executing
      dbState.selectActionIntentsResults.push([intent]);
      dbState.selectApprovalRequestsResults.push([
        { id: 'approval-1', status: 'approved', boundArgumentDigest: intent.argumentDigest },
      ]);
      // revalidateApprovedIntentForRelease's (b) tier-escalation check: the
      // tool's CURRENT base-registered tier (1 for manage_alerts) must not
      // exceed the intent's OWN stored riskTier (2) — it doesn't, so this
      // passes exactly like every other release's tier check.
      aiToolsMock.getToolTier.mockReturnValue(1);
      // manage_alerts is not session-required, but `requiresLiveSession` is a
      // plain vi.fn() whose LAST mockReturnValue survives vi.clearAllMocks()
      // (it clears call history, not implementations) — an earlier test in
      // this suite sets it to true, so pin it explicitly rather than
      // inheriting whatever the previous test left behind.
      aiToolsMock.requiresLiveSession.mockReturnValue(false);
      actorContextMock.buildAuthContextForIntent.mockResolvedValueOnce(agentAuth);
      tenantStatusMock.getActiveOrgTenant.mockResolvedValueOnce({ orgId: intent.orgId, partnerId: 'partner-1' });
      // Same leakage risk as requiresLiveSession above, one level worse: an
      // earlier test ("does NOT consult the kill switch... for a human/
      // chat-originated release") deliberately queues a killed:true
      // ONCE-value it never consumes (that IS its point — a human release
      // must never read it). A plain mockResolvedValueOnce here would queue
      // BEHIND that leaked entry, not replace it (vi.clearAllMocks() drains
      // neither), so this test would still consume the STALE killed:true
      // first. mockReset() is the only thing that actually empties the
      // once-queue; re-establish the not-killed default afterward.
      killStateMock.readAiKillState.mockReset();
      killStateMock.readAiKillState.mockResolvedValue({ killed: false, epoch: 0 });
      toolTimeoutsMock.getToolTimeout.mockReturnValue(60_000);
      actorContextMock.buildApproverAuthContextForIntent.mockResolvedValueOnce(approverAuth);
      aiGuardrailsMock.checkToolPermission.mockResolvedValueOnce(null);
      aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> completed

      await releaseApprovedIntent(intent.id);

      // The agent's release authority is still what gates the release…
      expect(agentReleaseAuthorityMock.checkAgentReleaseAuthority).toHaveBeenCalledWith(
        expect.objectContaining({ id: intent.id, requestingAgentRunId: 'run-1' }),
      );
      // …but the write runs as the human who approved it.
      expect(aiToolsMock.executeTool).toHaveBeenCalledWith(
        'manage_alerts',
        expect.objectContaining({ action: 'suppress', alertId: 'alert-1' }),
        approverAuth,
        {
          context: {
            actionIntentId: intent.id,
            releaseDecision: { approvalScope: intent.approvalScope, decidedVia: intent.decidedVia }, intentSource: intent.source,
            approverRelease: { approverUserId: 'approver-1' },
          },
        },
      );
      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
        intent.id, 'executing', 'completed', expect.anything(),
      );
    });
  });

  // -------------------------------------------------------------------------
  // #4177 (W04): a released `manage_tickets:log_time_entry` proposal is OWNED
  // by the approving technician. `time_entries.user_id` is a users FK NOT
  // NULL; an agent-originated intent's rebuilt auth carries
  // `auth.user.id = aiAgents.id` — attribution only — so releasing under it
  // is a guaranteed 23503 at approval time. The worker swaps in the approver's
  // own AuthContext (decided_by_user_id) and names them in the context bag.
  // -------------------------------------------------------------------------
  describe('user-owned release actions (#4177, W04)', () => {
    const TICKET_ID = '11111111-1111-4111-8111-111111111111';
    const APPROVER_ID = 'approver-7';
    const agentAuth = {
      principal: { kind: 'ai_agent' as const, agentId: 'agent-1', runId: 'run-1' },
      user: { id: 'agent-1', email: 'agent+agent-1@breeze.internal', name: 'Helpdesk agent', isPlatformAdmin: false },
      token: null,
      partnerId: 'partner-1',
      orgId: 'org-1',
      scope: 'organization' as const,
      accessibleOrgIds: ['org-1'],
      orgCondition: () => undefined,
      canAccessOrg: () => true,
    };
    const approverAuth = {
      principal: { kind: 'user_session' as const },
      user: { id: APPROVER_ID, email: 'tech@example.com', name: 'Tess Tech', isPlatformAdmin: false },
      token: {},
      partnerId: 'partner-1',
      orgId: 'org-1',
      scope: 'organization' as const,
      accessibleOrgIds: ['org-1'],
      orgCondition: () => undefined,
      canAccessOrg: () => true,
    };
    const args = {
      action: 'log_time_entry', ticketId: TICKET_ID,
      startedAt: '2026-06-11T09:00:00.000Z', endedAt: '2026-06-11T09:15:00.000Z',
      durationMinutes: 15, isBillable: false, description: 'AI-assisted reply sent',
    };

    function timeEntryIntent(overrides: Partial<ActionIntent> = {}): ActionIntent {
      return baseIntent({
        actionName: 'manage_tickets',
        arguments: args,
        argumentDigest: computeArgumentDigest(canonicalizeArguments(args)),
        riskTier: 2,
        approvalScope: 'supervised',
        requestedByUserId: null,
        requestingAgentRunId: 'run-1',
        originPrincipalKind: 'ai_agent',
        originPrincipalId: 'agent-1',
        decidedByUserId: APPROVER_ID,
        ...overrides,
      } as Partial<ActionIntent>);
    }

    function primeAgentRelease(intent: ActionIntent) {
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // approved -> executing
      dbState.selectActionIntentsResults.push([intent]);
      dbState.selectApprovalRequestsResults.push([
        { id: 'approval-1', status: 'approved', boundArgumentDigest: intent.argumentDigest },
      ]);
      aiToolsMock.getToolTier.mockReturnValue(1);
      aiToolsMock.requiresLiveSession.mockReturnValue(false);
      actorContextMock.buildAuthContextForIntent.mockResolvedValueOnce(agentAuth);
      tenantStatusMock.getActiveOrgTenant.mockResolvedValueOnce({ orgId: intent.orgId, partnerId: 'partner-1' });
      killStateMock.readAiKillState.mockReset();
      killStateMock.readAiKillState.mockResolvedValue({ killed: false, epoch: 0 });
      toolTimeoutsMock.getToolTimeout.mockReturnValue(60_000);
    }

    it('releases a log_time_entry intent as the approving technician, never the agent', async () => {
      const intent = timeEntryIntent();
      primeAgentRelease(intent);
      actorContextMock.buildApproverAuthContextForIntent.mockResolvedValueOnce(approverAuth);
      aiGuardrailsMock.checkToolPermission.mockResolvedValueOnce(null);
      aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ timeEntry: { id: 'te-1' } }));
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> completed

      await releaseApprovedIntent(intent.id);

      expect(actorContextMock.buildApproverAuthContextForIntent).toHaveBeenCalledWith(
        expect.objectContaining({ id: intent.id }), APPROVER_ID,
      );
      expect(aiToolsMock.executeTool).toHaveBeenCalledWith(
        'manage_tickets',
        expect.objectContaining({ action: 'log_time_entry', ticketId: TICKET_ID }),
        approverAuth,
        {
          context: {
            actionIntentId: intent.id,
            releaseDecision: { approvalScope: 'supervised', decidedVia: intent.decidedVia }, intentSource: intent.source,
            approverRelease: { approverUserId: APPROVER_ID },
          },
        },
      );
      // The DB context the tool ran under is the approver's, not the agent's.
      expect(authMock.dbAccessContextFromAuth).toHaveBeenCalledWith(approverAuth);
      expect(aiGuardrailsMock.checkToolPermission).toHaveBeenCalledWith('manage_tickets', args, approverAuth);
      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
        intent.id, 'executing', 'completed', expect.anything(),
      );
    });

    it('an off-card time proposal refused by the shared tool fails release under the human approver', async () => {
      const argumentsWithRate = { ...args, hourlyRate: 999 };
      const intent = timeEntryIntent({ arguments: argumentsWithRate,
        argumentDigest: computeArgumentDigest(canonicalizeArguments(argumentsWithRate)) });
      primeAgentRelease(intent);
      actorContextMock.buildApproverAuthContextForIntent.mockResolvedValueOnce(approverAuth);
      aiGuardrailsMock.checkToolPermission.mockResolvedValueOnce(null);
      // The AI tool suite exercises this result through the REAL service gate;
      // this suite pins the worker's identity handoff and refusal propagation.
      aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({
        error: 'Changing billing terms requires manage billing permission',
      }));
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true);
      await releaseApprovedIntent(intent.id);
      expect(aiToolsMock.executeTool).toHaveBeenCalledWith('manage_tickets', argumentsWithRate,
        approverAuth, expect.objectContaining({ context: expect.objectContaining({
          approverRelease: { approverUserId: APPROVER_ID },
        }) }));
      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
        intent.id, 'executing', 'failed', expect.objectContaining({ errorCode: 'tool_returned_error' }),
      );
    });

    it('refuses to release a log_time_entry intent with no decided_by_user_id (fails closed, never executes)', async () => {
      const intent = timeEntryIntent({ decidedByUserId: null });
      primeAgentRelease(intent);
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> failed

      await releaseApprovedIntent(intent.id);

      expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
      expect(actorContextMock.buildApproverAuthContextForIntent).not.toHaveBeenCalled();
      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
        intent.id, 'executing', 'failed',
        expect.objectContaining({ errorCode: 'approver_required' }),
      );
      expect(auditMock.writeAuditEvent).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          result: 'failure',
          details: expect.objectContaining({ errorCode: 'approver_required', reason: expect.stringContaining('decided_by_user_id') }),
        }),
      );
    });

    it('fails closed with actor_invalid when the approver can no longer stand behind the release', async () => {
      const intent = timeEntryIntent();
      primeAgentRelease(intent);
      actorContextMock.buildApproverAuthContextForIntent.mockResolvedValueOnce(null);
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> failed

      await releaseApprovedIntent(intent.id);

      expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
        intent.id, 'executing', 'failed', expect.objectContaining({ errorCode: 'actor_invalid' }),
      );
    });

    it('fails closed with rbac_denied when the approver lacks the tool\'s own permission', async () => {
      const intent = timeEntryIntent();
      primeAgentRelease(intent);
      actorContextMock.buildApproverAuthContextForIntent.mockResolvedValueOnce(approverAuth);
      aiGuardrailsMock.checkToolPermission.mockResolvedValueOnce('Missing permission: time_entries:write');
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> failed

      await releaseApprovedIntent(intent.id);

      expect(aiGuardrailsMock.checkToolPermission).toHaveBeenCalledWith('manage_tickets', args, approverAuth);
      expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
        intent.id, 'executing', 'failed', expect.objectContaining({ errorCode: 'rbac_denied' }),
      );
    });

    it('leaves every other agent action on the rebuilt agent auth (no approver swap)', async () => {
      const otherArgs = { action: 'comment', ticketId: TICKET_ID, content: 'hi' };
      const intent = timeEntryIntent({ arguments: otherArgs, argumentDigest: computeArgumentDigest(canonicalizeArguments(otherArgs)) });
      primeAgentRelease(intent);
      aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true);

      await releaseApprovedIntent(intent.id);

      expect(actorContextMock.buildApproverAuthContextForIntent).not.toHaveBeenCalled();
      expect(aiToolsMock.executeTool).toHaveBeenCalledWith(
        'manage_tickets', expect.anything(), agentAuth,
        { context: { actionIntentId: intent.id, releaseDecision: { approvalScope: 'supervised', decidedVia: intent.decidedVia }, intentSource: intent.source } },
      );
    });

    // -----------------------------------------------------------------------
    // #6200: `manage_patches:install` has the exact same shape as
    // log_time_entry — `patch_jobs.created_by` is a `users` FK NOT NULL and
    // `services/aiToolsFleet.ts`'s install branch writes `auth.user.id` into
    // it. Released under the rebuilt AGENT auth that id is an `aiAgents.id`,
    // so the insert is a guaranteed 23503 the technician sees as
    // `execution_error` right after their WebAuthn approval (observed three
    // times on US prod 2026-09-18). The approver owns the job they approved.
    // -----------------------------------------------------------------------
    describe('manage_patches:install (#6200)', () => {
      const DEVICE_ID = '22222222-2222-4222-8222-222222222222';
      const PATCH_ID = '33333333-3333-4333-8333-333333333333';
      const installArgs = {
        action: 'install',
        patchIds: [PATCH_ID],
        deviceIds: [DEVICE_ID],
      };

      function installIntent(overrides: Partial<ActionIntent> = {}): ActionIntent {
        return baseIntent({
          actionName: 'manage_patches',
          arguments: installArgs,
          argumentDigest: computeArgumentDigest(canonicalizeArguments(installArgs)),
          riskTier: 3,
          approvalScope: 'supervised',
          requestedByUserId: null,
          requestingAgentRunId: 'run-1',
          originPrincipalKind: 'ai_agent',
          originPrincipalId: 'agent-1',
          decidedByUserId: APPROVER_ID,
          ...overrides,
        } as Partial<ActionIntent>);
      }

      it('releases an install intent as the approving technician so patch_jobs.created_by is a real user', async () => {
        const intent = installIntent();
        primeAgentRelease(intent);
        actorContextMock.buildApproverAuthContextForIntent.mockResolvedValueOnce(approverAuth);
        aiGuardrailsMock.checkToolPermission.mockResolvedValueOnce(null);
        aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ success: true, jobId: 'job-1' }));
        intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> completed

        await releaseApprovedIntent(intent.id);

        expect(actorContextMock.buildApproverAuthContextForIntent).toHaveBeenCalledWith(
          expect.objectContaining({ id: intent.id }), APPROVER_ID,
        );
        expect(aiToolsMock.executeTool).toHaveBeenCalledWith(
          'manage_patches',
          expect.objectContaining({ action: 'install', deviceIds: [DEVICE_ID] }),
          approverAuth,
          {
            context: {
              actionIntentId: intent.id,
              releaseDecision: { approvalScope: 'supervised', decidedVia: intent.decidedVia }, intentSource: intent.source,
              approverRelease: { approverUserId: APPROVER_ID },
            },
          },
        );
        // The DB context the install ran under is the approver's, not the
        // agent's — `patch_jobs.created_by` is only a valid users FK because
        // of this swap.
        expect(authMock.dbAccessContextFromAuth).toHaveBeenCalledWith(approverAuth);
        expect(aiGuardrailsMock.checkToolPermission).toHaveBeenCalledWith('manage_patches', installArgs, approverAuth);
        expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
          intent.id, 'executing', 'completed', expect.anything(),
        );
      });

      it('refuses to release an install intent with no decided_by_user_id (fails closed, never executes)', async () => {
        const intent = installIntent({ decidedByUserId: null });
        primeAgentRelease(intent);
        intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> failed

        await releaseApprovedIntent(intent.id);

        expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
        expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
          intent.id, 'executing', 'failed',
          expect.objectContaining({ errorCode: 'approver_required' }),
        );
      });

      it('fails closed with rbac_denied when the approver lacks patches:write', async () => {
        const intent = installIntent();
        primeAgentRelease(intent);
        actorContextMock.buildApproverAuthContextForIntent.mockResolvedValueOnce(approverAuth);
        aiGuardrailsMock.checkToolPermission.mockResolvedValueOnce('Missing permission: patches:write');
        intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> failed

        await releaseApprovedIntent(intent.id);

        expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
        expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
          intent.id, 'executing', 'failed', expect.objectContaining({ errorCode: 'rbac_denied' }),
        );
      });

      it('leaves a non-user-owned manage_patches action (scan) on the rebuilt agent auth', async () => {
        const scanArgs = { action: 'scan', deviceIds: [DEVICE_ID] };
        const intent = installIntent({
          arguments: scanArgs,
          argumentDigest: computeArgumentDigest(canonicalizeArguments(scanArgs)),
        });
        primeAgentRelease(intent);
        aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
        intentServiceMock.transitionIntent.mockResolvedValueOnce(true);

        await releaseApprovedIntent(intent.id);

        expect(actorContextMock.buildApproverAuthContextForIntent).not.toHaveBeenCalled();
        expect(aiToolsMock.executeTool).toHaveBeenCalledWith(
          'manage_patches', expect.anything(), agentAuth,
          { context: { actionIntentId: intent.id, releaseDecision: { approvalScope: 'supervised', decidedVia: intent.decidedVia }, intentSource: intent.source } },
        );
      });
    });

    // -----------------------------------------------------------------------
    // #6200 review round: `USER_OWNED_RELEASE_ACTIONS`'s own header requires
    // "a pair only with its own release test". `manage_patches:install` got
    // one above; these are the other two entries. `manage_deployments:create`
    // matters most — it is a DIFFERENT tool with its own org/site plumbing, so
    // nothing above proves the worker hands IT an approver auth; and
    // `manage_patches:rollback` is the only four_eyes entry, where
    // `decided_by_user_id` is the single deciding approver (four_eyes means
    // the agent proposes and one human disposes, not two human approvers).
    // -----------------------------------------------------------------------
    describe.each([
      {
        label: 'manage_deployments:create (supervised, deployments.created_by)',
        tool: 'manage_deployments',
        scope: 'supervised' as const,
        args: {
          action: 'create',
          name: 'Agent-proposed rollout',
          type: 'script',
          payload: { scriptId: '44444444-4444-4444-8444-444444444444' },
          targetType: 'device_group',
          targetConfig: { groupId: '55555555-5555-4555-8555-555555555555' },
          rolloutConfig: { batchSize: 10 },
        },
      },
      {
        label: 'manage_patches:rollback (four_eyes, patch_rollbacks.initiated_by)',
        tool: 'manage_patches',
        scope: 'four_eyes' as const,
        args: {
          action: 'rollback',
          patchId: '66666666-6666-4666-8666-666666666666',
          deviceIds: ['77777777-7777-4777-8777-777777777777'],
        },
      },
      // #6907: the alert-triage agent's Tier-2 supervised lane (P2-1). All
      // three write a `users` FK with `auth.user.id` — `alerts.resolved_by` /
      // `alerts.acknowledged_by` on the row, and `ml_feedback_events.
      // actor_user_id` via `emitAlertStateFeedback` for all three, suppress
      // included. Two approved `resolve` intents failed exactly this way on
      // US prod (2026-09-22, 2026-09-24).
      {
        label: 'manage_alerts:resolve (supervised Tier-2 lane, alerts.resolved_by)',
        tool: 'manage_alerts',
        scope: 'supervised' as const,
        riskTier: 2,
        args: { action: 'resolve', alertId: '88888888-8888-4888-8888-888888888888' },
      },
      {
        label: 'manage_alerts:acknowledge (supervised Tier-2 lane, alerts.acknowledged_by)',
        tool: 'manage_alerts',
        scope: 'supervised' as const,
        riskTier: 2,
        args: { action: 'acknowledge', alertId: '88888888-8888-4888-8888-888888888888' },
      },
      {
        label: 'manage_alerts:suppress (supervised Tier-2 lane, ml_feedback_events.actor_user_id)',
        tool: 'manage_alerts',
        scope: 'supervised' as const,
        riskTier: 2,
        args: { action: 'suppress', alertId: '88888888-8888-4888-8888-888888888888', suppressDuration: 24 },
      },
    ])('$label', ({ tool, scope, args: releaseArgs, ...rest }) => {
      const releaseRiskTier = 'riskTier' in rest ? rest.riskTier : 3;
      function siblingIntent(overrides: Partial<ActionIntent> = {}): ActionIntent {
        return baseIntent({
          actionName: tool,
          arguments: releaseArgs,
          argumentDigest: computeArgumentDigest(canonicalizeArguments(releaseArgs)),
          riskTier: releaseRiskTier,
          approvalScope: scope,
          requestedByUserId: null,
          requestingAgentRunId: 'run-1',
          originPrincipalKind: 'ai_agent',
          originPrincipalId: 'agent-1',
          decidedByUserId: APPROVER_ID,
          ...overrides,
        } as Partial<ActionIntent>);
      }

      it('releases as the approving technician, never the agent', async () => {
        const intent = siblingIntent();
        primeAgentRelease(intent);
        actorContextMock.buildApproverAuthContextForIntent.mockResolvedValueOnce(approverAuth);
        aiGuardrailsMock.checkToolPermission.mockResolvedValueOnce(null);
        aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ success: true }));
        intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> completed

        await releaseApprovedIntent(intent.id);

        expect(actorContextMock.buildApproverAuthContextForIntent).toHaveBeenCalledWith(
          expect.objectContaining({ id: intent.id }), APPROVER_ID,
        );
        expect(aiToolsMock.executeTool).toHaveBeenCalledWith(
          tool,
          expect.objectContaining({ action: releaseArgs.action }),
          approverAuth,
          {
            context: {
              actionIntentId: intent.id,
              releaseDecision: { approvalScope: scope, decidedVia: intent.decidedVia }, intentSource: intent.source,
              approverRelease: { approverUserId: APPROVER_ID },
            },
          },
        );
        expect(authMock.dbAccessContextFromAuth).toHaveBeenCalledWith(approverAuth);
        expect(aiGuardrailsMock.checkToolPermission).toHaveBeenCalledWith(tool, releaseArgs, approverAuth);
        expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
          intent.id, 'executing', 'completed', expect.anything(),
        );
      });

      it('refuses with no decided_by_user_id (fails closed, never executes)', async () => {
        const intent = siblingIntent({ decidedByUserId: null });
        primeAgentRelease(intent);
        intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> failed

        await releaseApprovedIntent(intent.id);

        expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
        expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
          intent.id, 'executing', 'failed', expect.objectContaining({ errorCode: 'approver_required' }),
        );
      });

      it("fails closed with rbac_denied when the approver lacks the tool's own permission", async () => {
        const intent = siblingIntent();
        primeAgentRelease(intent);
        actorContextMock.buildApproverAuthContextForIntent.mockResolvedValueOnce(approverAuth);
        aiGuardrailsMock.checkToolPermission.mockResolvedValueOnce('Missing permission');
        intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> failed

        await releaseApprovedIntent(intent.id);

        expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
        expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
          intent.id, 'executing', 'failed', expect.objectContaining({ errorCode: 'rbac_denied' }),
        );
      });
    });
  });

  // -------------------------------------------------------------------------
  // P2-5 (#4192) Task 4 — graduation op evidence on terminal writes
  //
  // The rule under test reduces to ONE discriminator: evidence is written iff
  // the terminal write stamps `executedAt` (`failIntent`'s existing
  // `executed?: boolean` option), `completed -> executed` and
  // `failed -> failed`. Every other exit of `releaseApprovedIntent` — the
  // lost claim CAS, both kill-switch pauses, and every pre-execution
  // revalidation/digest/session stop — is NOT an attempted operation and must
  // leave the ledger untouched, or an agent would be graded down for actions
  // it was never allowed to try.
  // -------------------------------------------------------------------------
  describe('op evidence on terminal writes (P2-5, #4192)', () => {
    const AGENT_RUN_ID = 'run-1';
    /** The EFFECTIVE (partner-baseline) agent id the run row records. */
    const AGENT_ID = 'agent-baseline-1';
    /** The alert that triggered the run — what an intent-anchored fix watch
     *  is anchored to (P2-5 Task 5). */
    const RUN_ALERT_ID = 'alert-1';
    const WATCH_ID = 'watch-1';
    /** A sweep run is device-LESS, so a sweep-minted intent carries its target
     *  in `scope_device_id` — the device a subject watch probes (#5753). */
    const SCOPE_DEVICE_ID = 'device-scope-1';

    const agentAuth = {
      principal: { kind: 'ai_agent' as const, agentId: AGENT_ID, runId: AGENT_RUN_ID },
      user: { id: AGENT_ID, email: `agent+${AGENT_ID}@breeze.internal`, name: 'Fix agent', isPlatformAdmin: false },
      token: {},
      partnerId: 'partner-1',
      orgId: 'org-1',
      scope: 'organization' as const,
      accessibleOrgIds: ['org-1'],
      orgCondition: () => undefined,
      canAccessOrg: () => true,
    };

    function agentIntent(overrides: Partial<ActionIntent> = {}): ActionIntent {
      return baseIntent({
        requestedByUserId: null,
        requestingAgentRunId: AGENT_RUN_ID,
        approvalScope: 'supervised',
        ...overrides,
      } as Partial<ActionIntent>);
    }

    /**
     * Everything an AGENT-originated release needs to reach dispatch.
     * Deliberately NOT `primeThroughRevalidation`: an agent intent branches
     * out of `revalidateApprovedIntentForRelease` at (e) into
     * `checkAgentReleaseAuthority` and never reaches `checkToolPermission`.
     */
    function primeAgentThroughRevalidation(
      intent: ActionIntent,
      opts: { runRow?: unknown[] } = {},
    ) {
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // approved -> executing
      dbState.selectActionIntentsResults.push([intent]);
      dbState.selectApprovalRequestsResults.push([
        { id: 'approval-1', status: 'approved', boundArgumentDigest: intent.argumentDigest },
      ]);
      aiToolsMock.getToolTier.mockReturnValue(intent.riskTier);
      actorContextMock.buildAuthContextForIntent.mockResolvedValueOnce(agentAuth);
      tenantStatusMock.getActiveOrgTenant.mockResolvedValueOnce({ orgId: intent.orgId, partnerId: 'partner-1' });
      toolTimeoutsMock.getToolTimeout.mockReturnValue(60_000);
      dbState.selectAgentRunsResults.push(opts.runRow ?? [{ agentId: AGENT_ID, alertId: RUN_ALERT_ID }]);
    }

    beforeEach(() => {
      // `vi.clearAllMocks()` clears call history, never implementations or the
      // `...Once` queues — and several tests earlier in this file leave both
      // behind (see the Tier-2 block's comment). Pin every collaborator this
      // describe depends on rather than inheriting whatever ran last.
      agentReleaseAuthorityMock.checkAgentReleaseAuthority.mockReset();
      agentReleaseAuthorityMock.checkAgentReleaseAuthority.mockResolvedValue({ ok: true });
      killStateMock.readAiKillState.mockReset();
      killStateMock.readAiKillState.mockResolvedValue({ killed: false, epoch: 0 });
      aiToolsMock.requiresLiveSession.mockReturnValue(false);
      opEvidenceMock.insertOpEvidence.mockReset();
      opEvidenceMock.insertOpEvidence.mockResolvedValue(1);
      opEvidenceMock.intentEvidenceSourceId.mockReset();
      opEvidenceMock.intentEvidenceSourceId.mockImplementation((intentId: string) => intentId);
      canonicalKeyMock.canonicalPolicyKey.mockReset();
      canonicalKeyMock.canonicalPolicyKey.mockReturnValue(CANONICAL_OP_KEY);
      fixWatchMock.createIntentFixWatchRow.mockReset();
      fixWatchMock.createIntentFixWatchRow.mockResolvedValue(WATCH_ID);
      fixWatchMock.createSweepFixWatchRow.mockReset();
      fixWatchMock.createSweepFixWatchRow.mockResolvedValue(WATCH_ID);
      fixWatchMock.enqueueFixWatchPhase1.mockReset();
      fixWatchMock.enqueueFixWatchPhase1.mockResolvedValue(undefined);
      demoteMock.demoteSupervisedKey.mockReset();
      demoteMock.demoteSupervisedKey.mockResolvedValue({ revoked: false, orgAgentId: null });
      demoteMock.notifyDemotion.mockReset();
      demoteMock.notifyDemotion.mockResolvedValue(undefined);
      dbMock.transaction.mockClear();
      (mockedWithSystemContext as unknown as Mock).mockImplementation(
        async (fn: () => Promise<unknown>) => fn(),
      );
    });

    /**
     * The transition that IS this branch's identity.
     *
     * Fix round 1: the eight `metric: null` cases used to assert only
     * `insertOpEvidence` was never called, which every one of them satisfied
     * before any implementation existed — a non-discriminating negative. If
     * an arrange ever stops steering the flow (a collaborator signature
     * moves, a guard is reordered, `getToolTier`/`requiresLiveSession` stops
     * being the trigger), the intent falls through to some OTHER exit and the
     * case still reads green. Naming the terminal write each branch must
     * reach makes the arrange load-bearing again. Same failure mode, same
     * remedy as the `release-lease claim (the 59:59 trap)` block above.
     */
    type ExpectedTerminal =
      /** The claim CAS lost: the body never started, so it is the ONLY call. */
      | { kind: 'claim_lost' }
      /** Kill switch: `executing -> approved`, never terminal. */
      | { kind: 'pause' }
      | { kind: 'terminal'; to: 'failed'; errorCode: string; executed: boolean }
      | { kind: 'terminal'; to: 'completed'; executed: true };

    type Branch = {
      name: string;
      /** null = this exit writes no evidence row at all. */
      metric: 'executed' | 'failed' | null;
      expectedTerminal: ExpectedTerminal;
      intent?: Partial<ActionIntent>;
      /** Runs INSTEAD of priming — the claim CAS never lets the body start. */
      unclaimed?: boolean;
      arrange: () => void;
    };

    // One case per exit of `releaseApprovedIntent`, in source order.
    const BRANCHES: Branch[] = [
      {
        name: 'claim CAS approved->executing lost — silent return, nothing ran',
        metric: null,
        expectedTerminal: { kind: 'claim_lost' },
        unclaimed: true,
        // #5205 W04 (#5209): the intent row must be primed so the pre-claim
        // load succeeds and the claim is genuinely ATTEMPTED and lost — which
        // is the branch this case is about. Without the row the worker would
        // short-circuit at the load and never claim at all, and the queued
        // claim result would leak into the next test unconsumed.
        arrange: () => {
          // `mockReset` + a STANDING `false`, not a `*Once`: `vi.clearAllMocks()`
          // clears recorded calls but NOT queued one-shot results, so an
          // unconsumed `*Once` left by an earlier case in this file can be
          // handed to this claim instead. A standing implementation makes the
          // branch deterministic regardless of what ran before it, and the
          // reset runs before the call under test so `transitions` still
          // records exactly the claim.
          intentServiceMock.transitionIntent.mockReset();
          intentServiceMock.transitionIntent.mockResolvedValue(false);
        },
      },
      {
        name: 'kill switch during revalidation — pauses executing->approved, never terminal',
        metric: null,
        expectedTerminal: { kind: 'pause' },
        arrange: () => {
          agentReleaseAuthorityMock.checkAgentReleaseAuthority.mockResolvedValue({
            ok: false,
            errorCode: 'kill_switch_engaged',
          });
          intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> approved
        },
      },
      {
        name: 'revalidation stop (tier_escalated) — failed with no executedAt',
        metric: null,
        expectedTerminal: { kind: 'terminal', to: 'failed', errorCode: 'tier_escalated', executed: false },
        arrange: () => {
          aiToolsMock.getToolTier.mockReturnValue(4);
          intentServiceMock.transitionIntent.mockResolvedValueOnce(true);
        },
      },
      {
        name: 'digest_check_failed — the recompute threw before any dispatch',
        metric: null,
        expectedTerminal: { kind: 'terminal', to: 'failed', errorCode: 'digest_check_failed', executed: false },
        intent: { effectDigest: 'pinned-1' },
        arrange: () => {
          effectDigestMock.computeEffectDigestForRelease.mockRejectedValueOnce(new Error('db down'));
          intentServiceMock.transitionIntent.mockResolvedValueOnce(true);
        },
      },
      {
        name: 'content_changed — the pinned target drifted, nothing dispatched',
        metric: null,
        expectedTerminal: { kind: 'terminal', to: 'failed', errorCode: 'content_changed', executed: false },
        intent: { effectDigest: 'pinned-1' },
        arrange: () => {
          effectDigestMock.computeEffectDigestForRelease.mockResolvedValueOnce({ digest: 'pinned-2' });
          intentServiceMock.transitionIntent.mockResolvedValueOnce(true);
        },
      },
      {
        name: 'session_required — no headless path exists for this tool',
        metric: null,
        expectedTerminal: { kind: 'terminal', to: 'failed', errorCode: 'session_required', executed: false },
        arrange: () => {
          aiToolsMock.requiresLiveSession.mockReturnValue(true);
          intentServiceMock.transitionIntent.mockResolvedValueOnce(true);
        },
      },
      {
        name: 'pre-dispatch kill read — pauses executing->approved, never terminal',
        metric: null,
        expectedTerminal: { kind: 'pause' },
        arrange: () => {
          killStateMock.readAiKillState.mockResolvedValue({ killed: true, epoch: 3 });
          intentServiceMock.transitionIntent.mockResolvedValueOnce(true);
        },
      },
      {
        name: 'connection_unavailable — the provider call was never made',
        metric: null,
        expectedTerminal: { kind: 'terminal', to: 'failed', errorCode: 'connection_unavailable', executed: false },
        arrange: () => {
          googleHeadlessMock.isHeadlessGoogleTool.mockReturnValue(true);
          googleHeadlessMock.executeGoogleToolHeadless.mockRejectedValueOnce(
            new GoogleConnectionUnavailableError('{"error":"no connection"}'),
          );
          intentServiceMock.transitionIntent.mockResolvedValueOnce(true);
        },
      },
      {
        name: 'execution_error — the executor threw after dispatch (ATTEMPTED)',
        metric: 'failed',
        expectedTerminal: { kind: 'terminal', to: 'failed', errorCode: 'execution_error', executed: true },
        arrange: () => {
          aiToolsMock.executeTool.mockRejectedValueOnce(new Error('boom'));
          intentServiceMock.transitionIntent.mockResolvedValueOnce(true);
        },
      },
      {
        name: 'tool_returned_error — an error body, not a throw (ATTEMPTED)',
        metric: 'failed',
        expectedTerminal: { kind: 'terminal', to: 'failed', errorCode: 'tool_returned_error', executed: true },
        arrange: () => {
          aiToolsMock.executeTool.mockResolvedValueOnce(
            JSON.stringify({ error: 'Device not found or access denied' }),
          );
          intentServiceMock.transitionIntent.mockResolvedValueOnce(true);
        },
      },
      {
        name: 'secret_seal_invariant_violated — the guard tripped after the reset happened (ATTEMPTED)',
        metric: 'failed',
        expectedTerminal: {
          kind: 'terminal',
          to: 'failed',
          errorCode: 'secret_seal_invariant_violated',
          executed: true,
        },
        intent: { actionName: 'google_reset_password' },
        arrange: () => {
          mockHeadlessGoogleSecret('google_reset_password', {
            kind: 'error',
            llmText: 'Reset partially failed. Temporary password: hunter2leaked (raw prose bypass)',
          });
          intentServiceMock.transitionIntent.mockResolvedValueOnce(true);
        },
      },
      {
        name: 'success — completed with a result (ATTEMPTED)',
        metric: 'executed',
        expectedTerminal: { kind: 'terminal', to: 'completed', executed: true },
        arrange: () => {
          aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
          intentServiceMock.transitionIntent.mockResolvedValueOnce(true);
        },
      },
    ];

    /**
     * Proves the branch under test is the branch that actually ran. Without
     * this the eight no-evidence rows are satisfied by ANY flow that happens
     * not to write evidence — including one that never reached the named exit.
     */
    function expectBranchReached(intent: ActionIntent, expected: ExpectedTerminal): void {
      const transitions = intentServiceMock.transitionIntent.mock.calls;
      if (expected.kind === 'claim_lost') {
        // The claim CAS is attempted and lost; the body returns immediately,
        // so it is the one and only transition of the whole release.
        expect(transitions).toHaveLength(1);
        expect(intentServiceMock.transitionIntent).toHaveBeenCalledWith(
          intent.id, 'approved', 'executing', expect.anything(), expect.anything(),
        );
        // This used to assert `dbMock.ambient.select` was never called, on the
        // grounds that step 2's load ran only after a WON claim. #5205 W04
        // (#5209) swapped that order — the row is loaded first so the claim can
        // branch on `task_id` — so the load now runs on every delivery and that
        // assertion is no longer true of correct code.
        //
        // Its PURPOSE survives and is asserted more directly here: the guard
        // existed so this case could not be satisfied "by any flow that exits
        // after one transition for some other reason". A lost claim must do
        // nothing OBSERVABLE — no tool execution, no terminal transaction, no
        // evidence row. A read is not an effect; these three are.
        expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
        expect(dbMock.transaction).not.toHaveBeenCalled();
        expect((dbMock.executor as { insert: Mock }).insert).not.toHaveBeenCalled();
        return;
      }
      // Every other branch claimed first, then reached exactly one more
      // transition — its own.
      expect(transitions).toHaveLength(2);
      if (expected.kind === 'pause') {
        expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
          intent.id, 'executing', 'approved', { executionStartedAt: null },
        );
        return;
      }
      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
        intent.id,
        'executing',
        expected.to,
        expected.to === 'failed'
          ? expect.objectContaining({ errorCode: expected.errorCode })
          : expect.objectContaining({ result: expect.anything() }),
      );
      // `executedAt` IS the attempted-ness discriminator the implementation
      // keys on, so pin it per branch rather than inferring it from `metric`.
      const patch = transitions[1]?.[3] as Record<string, unknown> | undefined;
      expect(patch?.executedAt instanceof Date).toBe(expected.executed);
    }

    it.each(BRANCHES)('$name', async (branch) => {
      const intent = agentIntent(branch.intent);
      if (!branch.unclaimed) {
        primeAgentThroughRevalidation(intent);
      } else {
        // #5205 W04 (#5209): the pre-claim load runs on EVERY delivery now, so
        // even the lost-claim branch needs its row — and it must be THIS
        // branch's intent, not a generic one, or the flow continues past the
        // claim against a mismatched row.
        dbState.selectActionIntentsResults.push([intent]);
        dbState.selectApprovalRequestsResults.push([]);
      }
      branch.arrange();

      await releaseApprovedIntent(intent.id);

      expectBranchReached(intent, branch.expectedTerminal);

      if (branch.metric === null) {
        expect(opEvidenceMock.insertOpEvidence).not.toHaveBeenCalled();
        return;
      }
      expect(opEvidenceMock.insertOpEvidence).toHaveBeenCalledTimes(1);
      expect(opEvidenceMock.insertOpEvidence).toHaveBeenCalledWith(
        [
          {
            orgId: intent.orgId,
            agentId: AGENT_ID,
            namespace: 'policy_key',
            opKey: CANONICAL_OP_KEY,
            ruleId: null,
            sourceKind: 'intent',
            sourceId: intent.id,
            metric: branch.metric,
            runId: AGENT_RUN_ID,
            occurredAt: expect.any(Date),
          },
        ],
        // The SAVEPOINT's executor, never the ambient db — see the
        // `db.transaction` mock's comment.
        dbMock.executor,
      );
    });

    it('redelivery: a second release of the same intent adds no second row — the claim CAS loses', async () => {
      const intent = agentIntent();
      primeAgentThroughRevalidation(intent);
      aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> completed

      await releaseApprovedIntent(intent.id);
      expect(opEvidenceMock.insertOpEvidence).toHaveBeenCalledTimes(1);

      // BullMQ redelivers: the row is terminal now, so the claim CAS returns
      // false and the whole body — evidence included — is skipped.
      // #5205 W04 (#5209): the load now runs before the claim on EVERY
      // delivery, so the redelivered call needs its own primed row too — else
      // the load itself short-circuits on a missing row, the claim is never
      // even attempted, and this `false` stub leaks unconsumed into whatever
      // test runs next.
      dbState.selectActionIntentsResults.push([intent]);
      intentServiceMock.transitionIntent.mockResolvedValueOnce(false);
      await releaseApprovedIntent(intent.id);

      expect(opEvidenceMock.insertOpEvidence).toHaveBeenCalledTimes(1);
    });

    it('a human/chat intent (no requesting agent run) completes but produces no agent evidence', async () => {
      const intent = baseIntent();
      primeThroughRevalidation(intent);
      aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> completed

      await releaseApprovedIntent(intent.id);

      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
        intent.id, 'executing', 'completed', expect.anything(),
      );
      expect(opEvidenceMock.insertOpEvidence).not.toHaveBeenCalled();
    });

    it('a LOST terminal CAS writes no evidence — the outcome belongs to whoever won it', async () => {
      const intent = agentIntent();
      primeAgentThroughRevalidation(intent);
      aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
      intentServiceMock.transitionIntent.mockResolvedValueOnce(false); // executing -> completed LOST

      await releaseApprovedIntent(intent.id);

      expect(opEvidenceMock.insertOpEvidence).not.toHaveBeenCalled();
      expect(sentryMock.captureException).toHaveBeenCalled();
    });

    it('writes nothing when the requesting run is not readable in the intent org', async () => {
      const intent = agentIntent();
      primeAgentThroughRevalidation(intent, { runRow: [] });
      aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true);

      await releaseApprovedIntent(intent.id);

      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
        intent.id, 'executing', 'completed', expect.anything(),
      );
      expect(opEvidenceMock.insertOpEvidence).not.toHaveBeenCalled();
    });

    it('loads the run predicated by BOTH id and org_id, and takes the op key from the shared canonical resolver', async () => {
      const intent = agentIntent();
      primeAgentThroughRevalidation(intent);
      aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true);

      await releaseApprovedIntent(intent.id);

      expect(mockedEq).toHaveBeenCalledWith(schema.aiAgentRunsTbl.id, AGENT_RUN_ID);
      expect(mockedEq).toHaveBeenCalledWith(schema.aiAgentRunsTbl.orgId, intent.orgId);
      expect(canonicalKeyMock.canonicalPolicyKey).toHaveBeenCalledWith(
        intent.actionName, intent.arguments,
      );
    });

    it('opens the evidence SAVEPOINT AFTER the terminal CAS, so a rollback there cannot undo it', async () => {
      const intent = agentIntent();
      primeAgentThroughRevalidation(intent);
      aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> completed

      await releaseApprovedIntent(intent.id);

      // Two savepoints on a successful agent release — one for the ledger
      // row, one for the verification watch — and BOTH opened after the CAS,
      // which is the whole point of the nesting. A savepoint that enclosed
      // the CAS would put the terminal write back on the losing side; a
      // SHARED savepoint would let a watch-insert failure roll the already-
      // earned `executed` row back with it.
      expect(dbMock.transaction).toHaveBeenCalledTimes(2);
      const casOrder = intentServiceMock.transitionIntent.mock.invocationCallOrder[1] ?? -1;
      expect(Math.min(...dbMock.transaction.mock.invocationCallOrder)).toBeGreaterThan(casOrder);
      expect(casOrder).toBeGreaterThan(0);
      expect(opEvidenceMock.insertOpEvidence).toHaveBeenCalledWith(expect.anything(), dbMock.executor);
    });

    it('opens NO savepoint on a branch that earns no evidence', async () => {
      const intent = agentIntent();
      primeAgentThroughRevalidation(intent);
      aiToolsMock.requiresLiveSession.mockReturnValue(true); // session_required
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true);

      await releaseApprovedIntent(intent.id);

      expect(dbMock.transaction).not.toHaveBeenCalled();
    });

    it('an evidence-write failure KEEPS the completed terminal state — the ledger yields, not the outcome', async () => {
      // The failure this guards: the action already ran. If the insert threw
      // out of `releaseApprovedIntent`, BullMQ would redeliver, the claim CAS
      // would lose against `executing`, and the stale-executing reaper would
      // record a SUCCESSFUL action as failed:execution_lost forever.
      const intent = agentIntent();
      primeAgentThroughRevalidation(intent);
      aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> completed
      opEvidenceMock.insertOpEvidence.mockRejectedValueOnce(
        Object.assign(new Error('insert or update violates foreign key constraint'), { code: '23503' }),
      );

      await expect(releaseApprovedIntent(intent.id)).resolves.toBeUndefined();

      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
        intent.id, 'executing', 'completed', expect.objectContaining({ executedAt: expect.any(Date) }),
      );
      // The success audit still runs — the outcome is recorded as executed.
      expect(metricsMock.recordActionIntentEvent).toHaveBeenCalledWith(
        expect.objectContaining({ intentId: intent.id, outcome: 'executed' }),
      );
      // ...and the lost ledger row is loud, naming the intent and nothing else.
      const captured = sentryMock.captureException.mock.calls.map((c) => String((c[0] as Error).message));
      expect(captured.some((m) => m.includes('ai_agent_op_evidence write failed') && m.includes(intent.id))).toBe(true);
    });

    it('an evidence-write failure KEEPS the failed terminal state and its failure audit', async () => {
      const intent = agentIntent();
      primeAgentThroughRevalidation(intent);
      aiToolsMock.executeTool.mockResolvedValueOnce(
        JSON.stringify({ error: 'Device not found or access denied' }),
      );
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> failed
      opEvidenceMock.insertOpEvidence.mockRejectedValueOnce(new Error('evidence insert blew up'));

      await expect(releaseApprovedIntent(intent.id)).resolves.toBeUndefined();

      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
        intent.id, 'executing', 'failed',
        expect.objectContaining({ errorCode: 'tool_returned_error', executedAt: expect.any(Date) }),
      );
      expect(auditMock.writeAuditEvent).toHaveBeenCalled();
      expect(sentryMock.captureException).toHaveBeenCalled();
    });

    it('success: the evidence write shares the terminal CAS transaction, while the success audit stays outside it', async () => {
      const intent = agentIntent();
      primeAgentThroughRevalidation(intent);
      aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));

      let depth = 0;
      const seen = { cas: -1, evidence: -1, audit: -1 };
      const systemContext = mockedWithSystemContext as unknown as Mock;
      systemContext.mockImplementation(async (fn: () => Promise<unknown>) => {
        depth += 1;
        try {
          return await fn();
        } finally {
          depth -= 1;
        }
      });
      intentServiceMock.transitionIntent.mockImplementationOnce(async () => {
        seen.cas = depth;
        return true;
      });
      opEvidenceMock.insertOpEvidence.mockImplementationOnce(async () => {
        seen.evidence = depth;
        return 1;
      });
      metricsMock.recordActionIntentEvent.mockImplementationOnce(() => {
        seen.audit = depth;
      });

      try {
        await releaseApprovedIntent(intent.id);
      } finally {
        systemContext.mockImplementation(async (fn: () => Promise<unknown>) => fn());
      }

      expect(seen.cas).toBeGreaterThanOrEqual(1);
      expect(seen.evidence).toBe(seen.cas);
      expect(seen.audit).toBe(0);
    });

    it('failure: the evidence write shares the terminal CAS transaction, while the failure audit stays outside it', async () => {
      const intent = agentIntent();
      primeAgentThroughRevalidation(intent);
      aiToolsMock.executeTool.mockResolvedValueOnce(
        JSON.stringify({ error: 'Device not found or access denied' }),
      );

      let depth = 0;
      const seen = { cas: -1, evidence: -1, audit: -1 };
      const systemContext = mockedWithSystemContext as unknown as Mock;
      systemContext.mockImplementation(async (fn: () => Promise<unknown>) => {
        depth += 1;
        try {
          return await fn();
        } finally {
          depth -= 1;
        }
      });
      intentServiceMock.transitionIntent.mockImplementationOnce(async () => {
        seen.cas = depth;
        return true;
      });
      opEvidenceMock.insertOpEvidence.mockImplementationOnce(async () => {
        seen.evidence = depth;
        return 1;
      });
      auditMock.writeAuditEvent.mockImplementationOnce(() => {
        seen.audit = depth;
      });

      try {
        await releaseApprovedIntent(intent.id);
      } finally {
        systemContext.mockImplementation(async (fn: () => Promise<unknown>) => fn());
      }

      expect(seen.cas).toBeGreaterThanOrEqual(1);
      expect(seen.evidence).toBe(seen.cas);
      expect(seen.audit).toBe(0);
    });

    // -----------------------------------------------------------------------
    // P2-5 (#4192) Task 5 — the intent-anchored fix watch (closes #4206)
    //
    // A released intent is now its OWN verification episode: N intents from
    // one run get N watches instead of sharing the run-unique one. The watch
    // row commits with the terminal CAS; its BullMQ job is enqueued strictly
    // after that commit (the #1105 held-context tripwire throws on an
    // in-context `queue.add`), and a lost enqueue is recovered by
    // `recoverStrandedFixWatches` rather than by rolling anything back.
    // -----------------------------------------------------------------------
    describe('intent-anchored fix watch', () => {
      it('a successful release whose run has a triggering alert opens a watch and writes only `executed`', async () => {
        const intent = agentIntent();
        primeAgentThroughRevalidation(intent);
        aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
        intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> completed

        await releaseApprovedIntent(intent.id);

        expect(fixWatchMock.createIntentFixWatchRow).toHaveBeenCalledTimes(1);
        expect(fixWatchMock.createIntentFixWatchRow).toHaveBeenCalledWith(
          {
            intentId: intent.id,
            orgId: intent.orgId,
            runId: AGENT_RUN_ID,
            agentId: AGENT_ID,
            alertId: RUN_ALERT_ID,
            opKey: CANONICAL_OP_KEY,
          },
          // Its own SAVEPOINT executor, never the ambient db.
          dbMock.executor,
        );
        // A watch WILL verify this operation, so nothing is credited yet.
        expect(opEvidenceMock.insertOpEvidence).toHaveBeenCalledTimes(1);
        expect(opEvidenceMock.insertOpEvidence.mock.calls[0]![0]).toEqual([
          expect.objectContaining({ metric: 'executed' }),
        ]);
        expect(fixWatchMock.enqueueFixWatchPhase1).toHaveBeenCalledWith(WATCH_ID);
      });

      it('a run with NO triggering alert can never be watched, so the operation is credited `verified` on the same source id', async () => {
        const intent = agentIntent();
        primeAgentThroughRevalidation(intent, { runRow: [{ agentId: AGENT_ID, alertId: null }] });
        aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
        intentServiceMock.transitionIntent.mockResolvedValueOnce(true);

        await releaseApprovedIntent(intent.id);

        expect(fixWatchMock.createIntentFixWatchRow).not.toHaveBeenCalled();
        expect(opEvidenceMock.insertOpEvidence).toHaveBeenCalledTimes(2);
        expect(opEvidenceMock.insertOpEvidence.mock.calls[1]![0]).toEqual([
          expect.objectContaining({
            metric: 'verified',
            sourceKind: 'intent',
            sourceId: intent.id,
            opKey: CANONICAL_OP_KEY,
            agentId: AGENT_ID,
            runId: AGENT_RUN_ID,
          }),
        ]);
        // Its own SAVEPOINT executor, like every other write in this
        // transaction — the ambient proxy would put a failed insert on the
        // outer scope and abort the terminal CAS with it.
        expect(opEvidenceMock.insertOpEvidence.mock.calls[1]![1]).toBe(dbMock.executor);
        // A savepoint for the ledger row, a second for the verification
        // decision — never one shared with the `executed` row it must not be
        // able to roll back.
        expect(dbMock.transaction).toHaveBeenCalledTimes(2);
        expect(fixWatchMock.enqueueFixWatchPhase1).not.toHaveBeenCalled();
      });

      // ---------------------------------------------------------------------
      // #5751 W02 (#5753) — the SWEEP arm, inserted between the alert arm and
      // the unconditional credit. Before it existed, every sweep-minted
      // intent fell straight through to `verified`, which made P2-5's
      // graduation ladder a click-counter for the whole sweep lane.
      // ---------------------------------------------------------------------
      it('a sweep-minted intent opens a SUBJECT watch and writes NO verified row', async () => {
        const intent = agentIntent({
          triggerKind: 'sweep_finding',
          triggerKey: 'sweep:service_down:MSSQLSERVER',
          scopeKind: 'device',
          scopeDeviceId: SCOPE_DEVICE_ID,
        } as Partial<ActionIntent>);
        // A sweep RUN carries no alert — that is the premise of the whole wave.
        primeAgentThroughRevalidation(intent, { runRow: [{ agentId: AGENT_ID, alertId: null }] });
        aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
        intentServiceMock.transitionIntent.mockResolvedValueOnce(true);

        await releaseApprovedIntent(intent.id);

        expect(fixWatchMock.createIntentFixWatchRow).not.toHaveBeenCalled();
        expect(fixWatchMock.createSweepFixWatchRow).toHaveBeenCalledTimes(1);
        expect(fixWatchMock.createSweepFixWatchRow).toHaveBeenCalledWith(
          {
            intentId: intent.id,
            orgId: intent.orgId,
            runId: AGENT_RUN_ID,
            agentId: AGENT_ID,
            deviceId: SCOPE_DEVICE_ID,
            subjectKind: 'service_down',
            subjectKey: 'MSSQLSERVER',
            opKey: CANONICAL_OP_KEY,
          },
          dbMock.executor,
        );
        // Only the `executed` row. THE assertion of this wave.
        expect(opEvidenceMock.insertOpEvidence).toHaveBeenCalledTimes(1);
        expect(opEvidenceMock.insertOpEvidence.mock.calls[0]![0]).toEqual([
          expect.objectContaining({ metric: 'executed' }),
        ]);
        expect(fixWatchMock.enqueueFixWatchPhase1).toHaveBeenCalledWith(WATCH_ID);
      });

      it('a sweep-minted intent whose sweep watch could NOT be created credits NOTHING — not verified', async () => {
        // The failure mode that would otherwise reintroduce the bug through
        // the back door: falling through to the credit below would write the
        // very `verified` row this wave exists to prevent.
        const intent = agentIntent({
          triggerKind: 'sweep_finding',
          triggerKey: 'sweep:service_down:MSSQLSERVER',
          scopeKind: 'device',
          scopeDeviceId: SCOPE_DEVICE_ID,
        } as Partial<ActionIntent>);
        primeAgentThroughRevalidation(intent, { runRow: [{ agentId: AGENT_ID, alertId: null }] });
        fixWatchMock.createSweepFixWatchRow.mockResolvedValueOnce(null);
        aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
        intentServiceMock.transitionIntent.mockResolvedValueOnce(true);

        await releaseApprovedIntent(intent.id);

        expect(opEvidenceMock.insertOpEvidence).toHaveBeenCalledTimes(1);
        expect(opEvidenceMock.insertOpEvidence.mock.calls[0]![0]).toEqual([
          expect.objectContaining({ metric: 'executed' }),
        ]);
        expect(fixWatchMock.enqueueFixWatchPhase1).not.toHaveBeenCalled();
      });

      it('a sweep watch insert that THROWS credits nothing either — same as the alert sibling', async () => {
        // Review finding, PR #5889: the resolved-null case was covered but the
        // thrown case was only inferred from the shared outer try/catch. A
        // constraint violation must not become a `verified` row any more than
        // a null return does.
        const intent = agentIntent({
          triggerKind: 'sweep_finding',
          triggerKey: 'sweep:service_down:MSSQLSERVER',
          scopeKind: 'device',
          scopeDeviceId: SCOPE_DEVICE_ID,
        } as Partial<ActionIntent>);
        primeAgentThroughRevalidation(intent, { runRow: [{ agentId: AGENT_ID, alertId: null }] });
        fixWatchMock.createSweepFixWatchRow.mockRejectedValueOnce(
          Object.assign(new Error('insert or update violates foreign key constraint'), { code: '23503' }),
        );
        aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
        intentServiceMock.transitionIntent.mockResolvedValueOnce(true);

        await releaseApprovedIntent(intent.id);

        expect(opEvidenceMock.insertOpEvidence).toHaveBeenCalledTimes(1);
        expect(opEvidenceMock.insertOpEvidence.mock.calls[0]![0]).toEqual([
          expect.objectContaining({ metric: 'executed' }),
        ]);
        expect(fixWatchMock.enqueueFixWatchPhase1).not.toHaveBeenCalled();
      });

      it('a sweep intent whose kind has no probe is NOT act-eligible, so C4 still credits it verified', async () => {
        // `failed_backups` has no probe: nothing will ever grade it, which is
        // exactly the situation C4's fallback is for. Opening a watch that can
        // only ever return `unknown` would strand the operation instead.
        const intent = agentIntent({
          triggerKind: 'sweep_finding',
          triggerKey: 'sweep:failed_backups:nightly',
          scopeKind: 'device',
          scopeDeviceId: SCOPE_DEVICE_ID,
        } as Partial<ActionIntent>);
        primeAgentThroughRevalidation(intent, { runRow: [{ agentId: AGENT_ID, alertId: null }] });
        aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
        intentServiceMock.transitionIntent.mockResolvedValueOnce(true);

        await releaseApprovedIntent(intent.id);

        expect(fixWatchMock.createSweepFixWatchRow).not.toHaveBeenCalled();
        expect(opEvidenceMock.insertOpEvidence).toHaveBeenCalledTimes(2);
        expect(opEvidenceMock.insertOpEvidence.mock.calls[1]![0]).toEqual([
          expect.objectContaining({ metric: 'verified' }),
        ]);
      });

      it('a sweep intent whose scope device was tombstoned falls back to C4 rather than guessing a device', async () => {
        // `scope_device_id` tombstones to NULL when the device is deleted or
        // moved org. There is no subject device left to probe, and the run's
        // own device_id is null for a sweep — inventing one would probe the
        // wrong machine.
        const intent = agentIntent({
          triggerKind: 'sweep_finding',
          triggerKey: 'sweep:service_down:MSSQLSERVER',
          scopeKind: 'device',
          scopeDeviceId: null,
        } as Partial<ActionIntent>);
        primeAgentThroughRevalidation(intent, { runRow: [{ agentId: AGENT_ID, alertId: null }] });
        aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
        intentServiceMock.transitionIntent.mockResolvedValueOnce(true);

        await releaseApprovedIntent(intent.id);

        expect(fixWatchMock.createSweepFixWatchRow).not.toHaveBeenCalled();
        expect(opEvidenceMock.insertOpEvidence.mock.calls[1]![0]).toEqual([
          expect.objectContaining({ metric: 'verified' }),
        ]);
      });

      it('a sweep intent with a subject-less trigger key falls back to C4 — a half-record cannot be probed', async () => {
        const intent = agentIntent({
          triggerKind: 'sweep_finding',
          triggerKey: 'sweep:service_down',
          scopeKind: 'device',
          scopeDeviceId: SCOPE_DEVICE_ID,
        } as Partial<ActionIntent>);
        primeAgentThroughRevalidation(intent, { runRow: [{ agentId: AGENT_ID, alertId: null }] });
        aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
        intentServiceMock.transitionIntent.mockResolvedValueOnce(true);

        await releaseApprovedIntent(intent.id);

        expect(fixWatchMock.createSweepFixWatchRow).not.toHaveBeenCalled();
        expect(opEvidenceMock.insertOpEvidence.mock.calls[1]![0]).toEqual([
          expect.objectContaining({ metric: 'verified' }),
        ]);
      });

      // ---------------------------------------------------------------------
      // #12956 W01 — the WISP arm (wave map C1c; spec §4.5, §8 decision 7),
      // after the sweep arm and before the unconditional credit. A released
      // Wisp-origin intent earns no unverified evidence: until W02's watch
      // exists, it credits nothing. Every other origin keeps the fallback.
      // ---------------------------------------------------------------------
      it('a wisp_assessment intent with no watch credits nothing — only the `executed` row', async () => {
        const intent = agentIntent({ triggerKind: 'wisp_assessment' } as Partial<ActionIntent>);
        // An assessment run carries no triggering alert.
        primeAgentThroughRevalidation(intent, { runRow: [{ agentId: AGENT_ID, alertId: null }] });
        // A Wisp attempt of a device tool completes only on an agent's answer,
        // which the command path reports through the release's callback.
        aiToolsMock.executeTool.mockImplementationOnce(async (...args: unknown[]) => {
          const opts = args[3] as { reportDeviceCommand?: (r: unknown) => void } | undefined;
          opts?.reportDeviceCommand?.({ provenance: 'agent_result', status: 'completed', commandId: 'cmd-1' });
          return JSON.stringify({ ok: true });
        });
        intentServiceMock.transitionIntent.mockResolvedValueOnce(true);

        await releaseApprovedIntent(intent.id);

        expect(fixWatchMock.createIntentFixWatchRow).not.toHaveBeenCalled();
        expect(fixWatchMock.createSweepFixWatchRow).not.toHaveBeenCalled();
        expect(opEvidenceMock.insertOpEvidence).toHaveBeenCalledTimes(1);
        expect(opEvidenceMock.insertOpEvidence.mock.calls[0]![0]).toEqual([
          expect.objectContaining({ metric: 'executed' }),
        ]);
        expect(fixWatchMock.enqueueFixWatchPhase1).not.toHaveBeenCalled();
        // The release itself still completes.
        expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
          intent.id, 'executing', 'completed', expect.objectContaining({ executedAt: expect.any(Date) }),
        );
      });

      it('every other no-watch origin (trigger_kind NULL) still gets the fallback `verified` credit — unchanged', async () => {
        const intent = agentIntent({ triggerKind: null } as Partial<ActionIntent>);
        primeAgentThroughRevalidation(intent, { runRow: [{ agentId: AGENT_ID, alertId: null }] });
        aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
        intentServiceMock.transitionIntent.mockResolvedValueOnce(true);

        await releaseApprovedIntent(intent.id);

        expect(opEvidenceMock.insertOpEvidence).toHaveBeenCalledTimes(2);
        expect(opEvidenceMock.insertOpEvidence.mock.calls[1]![0]).toEqual([
          expect.objectContaining({ metric: 'verified', sourceId: intent.id }),
        ]);
        expect(opEvidenceMock.insertOpEvidence.mock.calls[1]![1]).toBe(dbMock.executor);
      });

      it('an ALERT-anchored intent that ALSO carries a sweep trigger still takes the alert arm — the alert is the better anchor', async () => {
        const intent = agentIntent({
          triggerKind: 'sweep_finding',
          triggerKey: 'sweep:service_down:MSSQLSERVER',
          scopeKind: 'device',
          scopeDeviceId: SCOPE_DEVICE_ID,
        } as Partial<ActionIntent>);
        // Run HAS an alert (the default runRow).
        primeAgentThroughRevalidation(intent);
        aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
        intentServiceMock.transitionIntent.mockResolvedValueOnce(true);

        await releaseApprovedIntent(intent.id);

        expect(fixWatchMock.createIntentFixWatchRow).toHaveBeenCalledTimes(1);
        expect(fixWatchMock.createSweepFixWatchRow).not.toHaveBeenCalled();
        expect(opEvidenceMock.insertOpEvidence).toHaveBeenCalledTimes(1);
      });

      it('an alert no longer readable in the org yields no watch — same `verified` credit', async () => {
        const intent = agentIntent();
        primeAgentThroughRevalidation(intent);
        fixWatchMock.createIntentFixWatchRow.mockResolvedValueOnce(null);
        aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
        intentServiceMock.transitionIntent.mockResolvedValueOnce(true);

        await releaseApprovedIntent(intent.id);

        expect(opEvidenceMock.insertOpEvidence).toHaveBeenCalledTimes(2);
        expect(opEvidenceMock.insertOpEvidence.mock.calls[1]![0]).toEqual([
          expect.objectContaining({ metric: 'verified' }),
        ]);
        expect(fixWatchMock.enqueueFixWatchPhase1).not.toHaveBeenCalled();
      });

      it('a watch-insert FAILURE credits nothing — an operation nobody can verify is never graded verified', async () => {
        const intent = agentIntent();
        primeAgentThroughRevalidation(intent);
        fixWatchMock.createIntentFixWatchRow.mockRejectedValueOnce(
          Object.assign(new Error('insert or update violates foreign key constraint'), { code: '23503' }),
        );
        aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
        intentServiceMock.transitionIntent.mockResolvedValueOnce(true);

        await expect(releaseApprovedIntent(intent.id)).resolves.toBeUndefined();

        // The `executed` row stands (its own savepoint committed); no
        // `verified` row is invented for an operation whose watch was lost.
        expect(opEvidenceMock.insertOpEvidence).toHaveBeenCalledTimes(1);
        expect(opEvidenceMock.insertOpEvidence.mock.calls[0]![0]).toEqual([
          expect.objectContaining({ metric: 'executed' }),
        ]);
        // ...and the completed terminal state — a real side effect — survives.
        expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
          intent.id, 'executing', 'completed', expect.objectContaining({ executedAt: expect.any(Date) }),
        );
        expect(metricsMock.recordActionIntentEvent).toHaveBeenCalledWith(
          expect.objectContaining({ intentId: intent.id, outcome: 'executed' }),
        );
        expect(sentryMock.captureException).toHaveBeenCalled();
        expect(fixWatchMock.enqueueFixWatchPhase1).not.toHaveBeenCalled();
      });

      it('enqueues the phase-1 job strictly AFTER the terminal transaction — an in-context `queue.add` trips #1105', async () => {
        const intent = agentIntent();
        primeAgentThroughRevalidation(intent);
        aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));

        let depth = 0;
        const seen = { cas: -1, watch: -1, enqueue: -1 };
        const systemContext = mockedWithSystemContext as unknown as Mock;
        systemContext.mockImplementation(async (fn: () => Promise<unknown>) => {
          depth += 1;
          try {
            return await fn();
          } finally {
            depth -= 1;
          }
        });
        intentServiceMock.transitionIntent.mockImplementationOnce(async () => {
          seen.cas = depth;
          return true;
        });
        fixWatchMock.createIntentFixWatchRow.mockImplementationOnce(async () => {
          seen.watch = depth;
          return WATCH_ID;
        });
        fixWatchMock.enqueueFixWatchPhase1.mockImplementationOnce(async () => {
          seen.enqueue = depth;
        });

        try {
          await releaseApprovedIntent(intent.id);
        } finally {
          systemContext.mockImplementation(async (fn: () => Promise<unknown>) => fn());
        }

        expect(seen.cas).toBeGreaterThanOrEqual(1);
        // The row shares the CAS's transaction...
        expect(seen.watch).toBe(seen.cas);
        // ...the enqueue does not.
        expect(seen.enqueue).toBe(0);
      });

      it('a failed enqueue is swallowed — the row is committed and the recovery sweep re-enqueues it', async () => {
        const intent = agentIntent();
        primeAgentThroughRevalidation(intent);
        fixWatchMock.enqueueFixWatchPhase1.mockRejectedValueOnce(new Error('redis down'));
        aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
        intentServiceMock.transitionIntent.mockResolvedValueOnce(true);

        await expect(releaseApprovedIntent(intent.id)).resolves.toBeUndefined();

        expect(metricsMock.recordActionIntentEvent).toHaveBeenCalledWith(
          expect.objectContaining({ intentId: intent.id, outcome: 'executed' }),
        );
        expect(sentryMock.captureException).toHaveBeenCalled();
      });

      it('a LOST terminal CAS opens no watch — the outcome belongs to whoever won it', async () => {
        const intent = agentIntent();
        primeAgentThroughRevalidation(intent);
        aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
        intentServiceMock.transitionIntent.mockResolvedValueOnce(false);

        await releaseApprovedIntent(intent.id);

        expect(fixWatchMock.createIntentFixWatchRow).not.toHaveBeenCalled();
        expect(fixWatchMock.enqueueFixWatchPhase1).not.toHaveBeenCalled();
      });

      it('an ATTEMPTED FAILURE opens no watch — there is no fix whose regression could be observed', async () => {
        const intent = agentIntent();
        primeAgentThroughRevalidation(intent);
        aiToolsMock.executeTool.mockResolvedValueOnce(
          JSON.stringify({ error: 'Device not found or access denied' }),
        );
        intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> failed

        await releaseApprovedIntent(intent.id);

        expect(opEvidenceMock.insertOpEvidence).toHaveBeenCalledTimes(1);
        expect(opEvidenceMock.insertOpEvidence.mock.calls[0]![0]).toEqual([
          expect.objectContaining({ metric: 'failed' }),
        ]);
        expect(fixWatchMock.createIntentFixWatchRow).not.toHaveBeenCalled();
      });

      it('a human/chat release opens no watch — there is no agent to grade', async () => {
        const intent = baseIntent();
        primeThroughRevalidation(intent);
        aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
        intentServiceMock.transitionIntent.mockResolvedValueOnce(true);

        await releaseApprovedIntent(intent.id);

        expect(fixWatchMock.createIntentFixWatchRow).not.toHaveBeenCalled();
        expect(fixWatchMock.enqueueFixWatchPhase1).not.toHaveBeenCalled();
      });
    });

    // -----------------------------------------------------------------------
    // P2-5 (#4192) Task 6 — auto-demote on an ATTEMPTED failure
    //
    // Same discriminator as the ledger row it rides with: attempted-ness is
    // "the terminal write stamped `executedAt`". The revoke is therefore
    // reachable from EVERY attempted-failure exit (`tool_returned_error`,
    // `execution_error`, `secret_seal_invariant_violated`) with no per-branch
    // list, and from no other exit at all. It is ALWAYS ON — no feature flag
    // is consulted — because leaving unattended authority on an agent whose
    // last attempt failed is the one outcome this wave exists to prevent.
    // -----------------------------------------------------------------------
    describe('auto-demote on attempted failure (P2-5, #4192)', () => {
      it('revokes the failing op key on the SAME canonical key the evidence row records', async () => {
        const intent = agentIntent();
        primeAgentThroughRevalidation(intent);
        aiToolsMock.executeTool.mockResolvedValueOnce(
          JSON.stringify({ error: 'Device not found or access denied' }),
        );
        intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> failed

        await releaseApprovedIntent(intent.id);

        expect(demoteMock.demoteSupervisedKey).toHaveBeenCalledTimes(1);
        expect(demoteMock.demoteSupervisedKey).toHaveBeenCalledWith(
          {
            orgId: intent.orgId,
            agentId: AGENT_ID,
            opKey: CANONICAL_OP_KEY,
            reason: 'attempted_failure',
            runId: AGENT_RUN_ID,
            watchId: null,
            intentId: intent.id,
          },
          dbMock.executor,
        );
      });

      it('an execution_error (the tool threw after the side effect) demotes too', async () => {
        const intent = agentIntent();
        primeAgentThroughRevalidation(intent);
        aiToolsMock.executeTool.mockRejectedValueOnce(new Error('provider 500'));
        intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> failed

        await releaseApprovedIntent(intent.id);

        expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
          intent.id, 'executing', 'failed',
          expect.objectContaining({ errorCode: 'execution_error', executedAt: expect.any(Date) }),
        );
        expect(demoteMock.demoteSupervisedKey).toHaveBeenCalledTimes(1);
      });

      it('a SUCCESSFUL release demotes nothing', async () => {
        const intent = agentIntent();
        primeAgentThroughRevalidation(intent);
        aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
        intentServiceMock.transitionIntent.mockResolvedValueOnce(true);

        await releaseApprovedIntent(intent.id);

        expect(demoteMock.demoteSupervisedKey).not.toHaveBeenCalled();
        expect(demoteMock.notifyDemotion).not.toHaveBeenCalled();
      });

      it('a NON-ATTEMPTED refusal (session_required) demotes nothing — the agent never got to try', async () => {
        const intent = agentIntent();
        primeAgentThroughRevalidation(intent);
        aiToolsMock.requiresLiveSession.mockReturnValue(true);
        intentServiceMock.transitionIntent.mockResolvedValueOnce(true);

        await releaseApprovedIntent(intent.id);

        expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
          intent.id, 'executing', 'failed',
          expect.not.objectContaining({ executedAt: expect.any(Date) }),
        );
        expect(demoteMock.demoteSupervisedKey).not.toHaveBeenCalled();
      });

      it('a LOST terminal CAS demotes nothing — the outcome belongs to whoever won it', async () => {
        const intent = agentIntent();
        primeAgentThroughRevalidation(intent);
        aiToolsMock.executeTool.mockResolvedValueOnce(
          JSON.stringify({ error: 'Device not found or access denied' }),
        );
        intentServiceMock.transitionIntent.mockResolvedValueOnce(false);

        await releaseApprovedIntent(intent.id);

        expect(demoteMock.demoteSupervisedKey).not.toHaveBeenCalled();
      });

      it('a human/chat failure demotes nothing — there is no agent grant to revoke', async () => {
        const intent = baseIntent();
        primeThroughRevalidation(intent);
        aiToolsMock.executeTool.mockResolvedValueOnce(
          JSON.stringify({ error: 'Device not found or access denied' }),
        );
        intentServiceMock.transitionIntent.mockResolvedValueOnce(true);

        await releaseApprovedIntent(intent.id);

        expect(demoteMock.demoteSupervisedKey).not.toHaveBeenCalled();
      });

      it('an evidence-write failure demotes nothing — the revoke rides the row that justifies it', async () => {
        const intent = agentIntent();
        primeAgentThroughRevalidation(intent);
        aiToolsMock.executeTool.mockResolvedValueOnce(
          JSON.stringify({ error: 'Device not found or access denied' }),
        );
        intentServiceMock.transitionIntent.mockResolvedValueOnce(true);
        opEvidenceMock.insertOpEvidence.mockRejectedValueOnce(new Error('evidence insert blew up'));

        await expect(releaseApprovedIntent(intent.id)).resolves.toBeUndefined();

        expect(demoteMock.notifyDemotion).not.toHaveBeenCalled();
      });

      it('the revoke shares the evidence savepoint, while its notification stays outside the transaction', async () => {
        const intent = agentIntent();
        primeAgentThroughRevalidation(intent);
        aiToolsMock.executeTool.mockResolvedValueOnce(
          JSON.stringify({ error: 'Device not found or access denied' }),
        );

        let depth = 0;
        const seen = { cas: -1, evidence: -1, demote: -1, notify: -1 };
        const systemContext = mockedWithSystemContext as unknown as Mock;
        systemContext.mockImplementation(async (fn: () => Promise<unknown>) => {
          depth += 1;
          try {
            return await fn();
          } finally {
            depth -= 1;
          }
        });
        intentServiceMock.transitionIntent.mockImplementationOnce(async () => {
          seen.cas = depth;
          return true;
        });
        opEvidenceMock.insertOpEvidence.mockImplementationOnce(async () => {
          seen.evidence = depth;
          return 1;
        });
        demoteMock.demoteSupervisedKey.mockImplementationOnce(async () => {
          seen.demote = depth;
          return { revoked: true, orgAgentId: 'org-agent-1' };
        });
        demoteMock.notifyDemotion.mockImplementationOnce(async () => {
          seen.notify = depth;
        });

        try {
          await releaseApprovedIntent(intent.id);
        } finally {
          systemContext.mockImplementation(async (fn: () => Promise<unknown>) => fn());
        }

        expect(seen.cas).toBeGreaterThanOrEqual(1);
        expect(seen.demote).toBe(seen.cas);
        expect(seen.evidence).toBe(seen.cas);
        expect(seen.notify).toBe(0);
      });

      it('notifies exactly once when a key was actually revoked, naming the agent, org row and key', async () => {
        const intent = agentIntent();
        primeAgentThroughRevalidation(intent);
        aiToolsMock.executeTool.mockResolvedValueOnce(
          JSON.stringify({ error: 'Device not found or access denied' }),
        );
        intentServiceMock.transitionIntent.mockResolvedValueOnce(true);
        demoteMock.demoteSupervisedKey.mockResolvedValueOnce({ revoked: true, orgAgentId: 'org-agent-1' });

        await releaseApprovedIntent(intent.id);

        expect(demoteMock.notifyDemotion).toHaveBeenCalledTimes(1);
        expect(demoteMock.notifyDemotion).toHaveBeenCalledWith({
          orgId: intent.orgId,
          agentId: AGENT_ID,
          orgAgentId: 'org-agent-1',
          opKey: CANONICAL_OP_KEY,
          reason: 'attempted_failure',
          runId: AGENT_RUN_ID,
          watchId: null,
        });
      });

      it('sends no notification when the key was only ever in the partner ceiling', async () => {
        const intent = agentIntent();
        primeAgentThroughRevalidation(intent);
        aiToolsMock.executeTool.mockResolvedValueOnce(
          JSON.stringify({ error: 'Device not found or access denied' }),
        );
        intentServiceMock.transitionIntent.mockResolvedValueOnce(true);
        demoteMock.demoteSupervisedKey.mockResolvedValueOnce({ revoked: false, orgAgentId: 'org-agent-1' });

        await releaseApprovedIntent(intent.id);

        expect(demoteMock.notifyDemotion).not.toHaveBeenCalled();
      });

      it('a revoke that throws KEEPS the failed terminal state and its failure audit', async () => {
        const intent = agentIntent();
        primeAgentThroughRevalidation(intent);
        aiToolsMock.executeTool.mockResolvedValueOnce(
          JSON.stringify({ error: 'Device not found or access denied' }),
        );
        intentServiceMock.transitionIntent.mockResolvedValueOnce(true);
        demoteMock.demoteSupervisedKey.mockRejectedValueOnce(new Error('lock timeout'));

        await expect(releaseApprovedIntent(intent.id)).resolves.toBeUndefined();

        expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
          intent.id, 'executing', 'failed',
          expect.objectContaining({ errorCode: 'tool_returned_error', executedAt: expect.any(Date) }),
        );
        expect(auditMock.writeAuditEvent).toHaveBeenCalled();
        expect(sentryMock.captureException).toHaveBeenCalled();
      });

      it('a notification failure is swallowed — the revoke is already committed', async () => {
        const intent = agentIntent();
        primeAgentThroughRevalidation(intent);
        aiToolsMock.executeTool.mockResolvedValueOnce(
          JSON.stringify({ error: 'Device not found or access denied' }),
        );
        intentServiceMock.transitionIntent.mockResolvedValueOnce(true);
        demoteMock.demoteSupervisedKey.mockResolvedValueOnce({ revoked: true, orgAgentId: 'org-agent-1' });
        demoteMock.notifyDemotion.mockRejectedValueOnce(new Error('notification service down'));

        await expect(releaseApprovedIntent(intent.id)).resolves.toBeUndefined();

        expect(sentryMock.captureException).toHaveBeenCalled();
      });
    });
  });

  // #5205 W04 (#5209): `baseIntent()`'s taskId/taskStepKey/operationKey are
  // all unset (undefined), so `isTaskLinkedIntent(intent)` was always false
  // and every branch below ran zero times until this block — neither the
  // task-linked dispatch claim (`dispatchClaim.ts`) nor the operation-row
  // writers (`operationService.ts`) were ever exercised through the worker.
  // `isTaskLinkedIntent` itself stays the REAL implementation (see the
  // `vi.mock('../services/aiOperator/operationService', ...)` factory
  // above) — it is the predicate every case here discriminates on.
  describe('task-linked intents (#5205 W04)', () => {
    const COMMAND_ID = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

    function taskIntent(overrides: Partial<ActionIntent> = {}): ActionIntent {
      return baseIntent({
        taskId: 'task-1',
        taskStepKey: 'plan.step-1',
        operationKey: 'op-1',
        ...overrides,
      } as Partial<ActionIntent>);
    }

    /** Task-linked equivalent of `primeThroughRevalidation`: primes a WON
     *  dispatch claim (instead of the legacy CAS) and the rest of the shared
     *  revalidation chain through to `executeTool`. */
    function primeTaskLinkedThroughClaim(intent: ActionIntent) {
      dbState.selectActionIntentsResults.push([intent]);
      dbState.selectApprovalRequestsResults.push([
        { id: 'approval-1', status: 'approved', boundArgumentDigest: intent.argumentDigest },
      ]);
      dispatchClaimMock.claimTaskLinkedIntentForDispatch.mockResolvedValueOnce({ won: true, leaseEpoch: 1 });
      aiToolsMock.getToolTier.mockReturnValue(intent.riskTier);
      actorContextMock.buildAuthContextForIntent.mockResolvedValueOnce(fakeAuth);
      tenantStatusMock.getActiveOrgTenant.mockResolvedValueOnce({ orgId: intent.orgId, partnerId: 'partner-1' });
      aiGuardrailsMock.checkToolPermission.mockResolvedValueOnce(null);
      toolTimeoutsMock.getToolTimeout.mockReturnValue(60_000);
    }

    it('claim branch taken: calls claimTaskLinkedIntentForDispatch with {id, orgId, taskId} and never the legacy transitionIntent CAS', async () => {
      const intent = taskIntent();
      primeTaskLinkedThroughClaim(intent);
      aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> completed

      await releaseApprovedIntent(intent.id);

      expect(dispatchClaimMock.claimTaskLinkedIntentForDispatch).toHaveBeenCalledWith({
        id: intent.id,
        orgId: intent.orgId,
        taskId: intent.taskId,
      });
      // Without the branch (isTaskLinkedIntent inverted or missing), the
      // worker would fall through to the legacy claim — assert it never runs.
      expect(intentServiceMock.transitionIntent).not.toHaveBeenCalledWith(
        intent.id, 'approved', 'executing', expect.anything(), expect.anything(),
      );
    });

    it('legacy branch preserved: a NON-task intent still uses transitionIntent for the claim, never the task-linked claim', async () => {
      const intent = baseIntent();
      primeThroughRevalidation(intent);
      aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> completed

      await releaseApprovedIntent(intent.id);

      expect(intentServiceMock.transitionIntent).toHaveBeenCalledWith(
        intent.id, 'approved', 'executing', expect.anything(), expect.anything(),
      );
      expect(dispatchClaimMock.claimTaskLinkedIntentForDispatch).not.toHaveBeenCalled();
    });

    it('refused claim (task_not_claimable): markOperationDispatchFailed records refusal+detail, executeTool never runs, no terminal transition', async () => {
      const intent = taskIntent();
      // Only the load is primed beyond the claim — a refused claim must not
      // reach anything downstream (same discipline as the legacy "release
      // lease" refused-claim tests above).
      dbState.selectActionIntentsResults.push([intent]);
      dbState.selectApprovalRequestsResults.push([]);
      dispatchClaimMock.claimTaskLinkedIntentForDispatch.mockResolvedValueOnce({
        won: false,
        refusal: 'task_not_claimable',
        detail: "task state 'stopping' cannot admit a new effect",
      });

      await releaseApprovedIntent(intent.id);

      expect(operationServiceMock.markOperationDispatchFailed).toHaveBeenCalledWith(
        intent.id,
        "task_not_claimable: task state 'stopping' cannot admit a new effect",
      );
      expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
      expect(intentServiceMock.transitionIntent).not.toHaveBeenCalled();
    });

    it("refusal 'operation_already_claimed' does NOT write — another claimant owns the row", async () => {
      const intent = taskIntent();
      dbState.selectActionIntentsResults.push([intent]);
      dbState.selectApprovalRequestsResults.push([]);
      dispatchClaimMock.claimTaskLinkedIntentForDispatch.mockResolvedValueOnce({
        won: false,
        refusal: 'operation_already_claimed',
        detail: 'operation op-1 is \'dispatched\', not \'reserved\'',
      });

      await releaseApprovedIntent(intent.id);

      // Writing here would clobber the WINNER's bookkeeping. This is a healthy
      // race, so it is also not raised to Sentry — contrast the case below.
      expect(operationServiceMock.markOperationDispatchFailed).not.toHaveBeenCalled();
      expect(sentryMock.captureException).not.toHaveBeenCalled();
      expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
      expect(intentServiceMock.transitionIntent).not.toHaveBeenCalled();
    });

    it("refusal 'operation_missing' IS raised to Sentry — a task-linked intent with no operation row is a broken invariant", async () => {
      // `reserveOperation` commits in the same transaction as the intent
      // insert, so this should be unreachable. If it ever happens there is no
      // operation row to record the reason ON, and the intent would otherwise
      // sit `approved` until an unrelated deadline reaper noticed — up to 24 h
      // later for an `mcp_api` source — with nothing naming what went wrong.
      const intent = taskIntent();
      dbState.selectActionIntentsResults.push([intent]);
      dbState.selectApprovalRequestsResults.push([]);
      dispatchClaimMock.claimTaskLinkedIntentForDispatch.mockResolvedValueOnce({
        won: false,
        refusal: 'operation_missing',
        detail: `no operation row reserved for intent ${intent.id}`,
      });

      await releaseApprovedIntent(intent.id);

      expect(sentryMock.captureException).toHaveBeenCalledTimes(1);
      expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
      expect(intentServiceMock.transitionIntent).not.toHaveBeenCalled();
    });

    it('kill switch: reverts the dispatch claim, never the legacy executing->approved transitionIntent', async () => {
      const intent = taskIntent({ requestingAgentRunId: 'run-1' } as Partial<ActionIntent>);
      dbState.selectActionIntentsResults.push([intent]);
      dbState.selectApprovalRequestsResults.push([
        { id: 'approval-1', status: 'approved', boundArgumentDigest: intent.argumentDigest },
      ]);
      dispatchClaimMock.claimTaskLinkedIntentForDispatch.mockResolvedValueOnce({ won: true, leaseEpoch: 1 });
      aiToolsMock.getToolTier.mockReturnValue(intent.riskTier);
      // (c)/(d) — actor + org active — must resolve truthy to reach the
      // agent-authority branch (e), same as the legacy kill-switch tests.
      actorContextMock.buildAuthContextForIntent.mockResolvedValueOnce(fakeAuth);
      tenantStatusMock.getActiveOrgTenant.mockResolvedValueOnce({ orgId: intent.orgId, partnerId: 'partner-1' });
      agentReleaseAuthorityMock.checkAgentReleaseAuthority.mockResolvedValueOnce({
        ok: false,
        errorCode: 'kill_switch_engaged',
        details: { policy: 'snapshot', epoch: 7, reason: 'kill-switched' },
      });
      dispatchClaimMock.revertTaskLinkedDispatchClaim.mockResolvedValueOnce(true);

      await releaseApprovedIntent(intent.id);

      expect(dispatchClaimMock.revertTaskLinkedDispatchClaim).toHaveBeenCalledWith(intent.id, 'kill_switch_engaged');
      expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
      expect(intentServiceMock.transitionIntent).not.toHaveBeenCalledWith(intent.id, 'executing', 'approved', expect.anything());
    });

    it('failIntent, NOT executed (digest_mismatch): markOperationDispatchFailed is called, recordOperationResult is not', async () => {
      const intent = taskIntent();
      dbState.selectActionIntentsResults.push([intent]);
      dbState.selectApprovalRequestsResults.push([]); // no winning approval -> digest_mismatch, before execution
      dispatchClaimMock.claimTaskLinkedIntentForDispatch.mockResolvedValueOnce({ won: true, leaseEpoch: 1 });
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> failed

      await releaseApprovedIntent(intent.id);

      expect(operationServiceMock.markOperationDispatchFailed).toHaveBeenCalledWith(intent.id, 'digest_mismatch');
      expect(operationServiceMock.recordOperationResult).not.toHaveBeenCalled();
      expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
    });

    it('failIntent, executed (execution_error): recordOperationResult gets resultState unknown; markOperationDispatchFailed is not called', async () => {
      const intent = taskIntent();
      primeTaskLinkedThroughClaim(intent);
      aiToolsMock.executeTool.mockRejectedValueOnce(new Error('boom'));
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> failed

      await releaseApprovedIntent(intent.id);

      expect(operationServiceMock.recordOperationResult).toHaveBeenCalledWith(
        expect.objectContaining({ intentId: intent.id, resultState: 'unknown' }),
      );
      expect(operationServiceMock.markOperationDispatchFailed).not.toHaveBeenCalled();
    });

    it('completed happy path: recordOperationExecutionRef gets the device_command ref, recordOperationResult gets succeeded + that same ref', async () => {
      const intent = taskIntent();
      primeTaskLinkedThroughClaim(intent);
      aiToolsMock.executeTool.mockResolvedValueOnce(
        JSON.stringify({ status: 'completed', commandId: COMMAND_ID }),
      );
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> completed

      await releaseApprovedIntent(intent.id);

      expect(operationServiceMock.recordOperationExecutionRef).toHaveBeenCalledWith(
        intent.id,
        { kind: 'device_command', id: COMMAND_ID },
      );
      expect(operationServiceMock.recordOperationResult).toHaveBeenCalledWith(
        expect.objectContaining({
          intentId: intent.id,
          resultState: 'succeeded',
          executionRef: { kind: 'device_command', id: COMMAND_ID },
        }),
      );
    });

    it("TIMEOUT MAPS TO 'unknown', NEVER 'failed' — the single most important mapping in the file", async () => {
      const intent = taskIntent();
      primeTaskLinkedThroughClaim(intent);
      aiToolsMock.executeTool.mockResolvedValueOnce(
        JSON.stringify({ status: 'timeout', commandId: COMMAND_ID }),
      );
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> completed

      await releaseApprovedIntent(intent.id);

      expect(operationServiceMock.recordOperationResult).toHaveBeenCalledWith(
        expect.objectContaining({ intentId: intent.id, resultState: 'unknown' }),
      );
      // Asserted as an explicit NOT-'failed' as well as the positive match
      // above: `timeout` silently becoming `failed` is the one mapping spec
      // §7.3 forbids getting backwards, so it gets its own negative assertion.
      const calls = operationServiceMock.recordOperationResult.mock.calls as unknown as Array<[{ resultState: string }]>;
      expect(calls[0]?.[0].resultState).not.toBe('failed');
    });

    it("status:'failed' maps to resultState 'failed'", async () => {
      const intent = taskIntent();
      primeTaskLinkedThroughClaim(intent);
      aiToolsMock.executeTool.mockResolvedValueOnce(
        JSON.stringify({ status: 'failed', commandId: COMMAND_ID }),
      );
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> completed

      await releaseApprovedIntent(intent.id);

      expect(operationServiceMock.recordOperationResult).toHaveBeenCalledWith(
        expect.objectContaining({ intentId: intent.id, resultState: 'failed' }),
      );
    });

    it('no commandId: recordOperationExecutionRef is never called (a refusal before the command row existed), but recordOperationResult still is', async () => {
      const intent = taskIntent();
      primeTaskLinkedThroughClaim(intent);
      aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ status: 'failed' }));
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> completed

      await releaseApprovedIntent(intent.id);

      expect(operationServiceMock.recordOperationExecutionRef).not.toHaveBeenCalled();
      expect(operationServiceMock.recordOperationResult).toHaveBeenCalledWith(
        expect.objectContaining({ intentId: intent.id, resultState: 'failed', executionRef: null }),
      );
    });

    it('a non-uuid commandId is ignored (the extractor is uuid-validated): recordOperationExecutionRef is never called', async () => {
      const intent = taskIntent();
      primeTaskLinkedThroughClaim(intent);
      aiToolsMock.executeTool.mockResolvedValueOnce(
        JSON.stringify({ status: 'failed', commandId: 'not-a-uuid' }),
      );
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> completed

      await releaseApprovedIntent(intent.id);

      expect(operationServiceMock.recordOperationExecutionRef).not.toHaveBeenCalled();
    });

    it('losing terminal CAS still records the outcome TWICE (baseline §4 — the hole this second write closes)', async () => {
      const intent = taskIntent();
      primeTaskLinkedThroughClaim(intent);
      aiToolsMock.executeTool.mockResolvedValueOnce(
        JSON.stringify({ status: 'completed', commandId: COMMAND_ID }),
      );
      intentServiceMock.transitionIntent.mockResolvedValueOnce(false); // lost executing -> completed CAS

      await releaseApprovedIntent(intent.id);

      const resultCalls = operationServiceMock.recordOperationResult.mock.calls as unknown as Array<[{ resultState: string }]>;
      const succeededCalls = resultCalls.filter(([input]) => input.resultState === 'succeeded');
      expect(succeededCalls.length).toBeGreaterThanOrEqual(2);
    });

    it('a NON-task intent writes NOTHING to the operation module on the completed path', async () => {
      const intent = baseIntent();
      primeThroughRevalidation(intent);
      aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> completed

      await releaseApprovedIntent(intent.id);

      expect(operationServiceMock.recordOperationResult).not.toHaveBeenCalled();
      expect(operationServiceMock.recordOperationExecutionRef).not.toHaveBeenCalled();
      expect(operationServiceMock.markOperationDispatchFailed).not.toHaveBeenCalled();
    });

    describe('AI Operator release ledger (#10129)', () => {
      const operatorIntent = (o: Partial<ActionIntent> = {}) => taskIntent({
        source: 'mcp_api', originPrincipalKind: 'user_session', ...o,
      } as Partial<ActionIntent>);

      beforeEach(() => {
        operatorLedgerMock.beginOperatorReleaseLedger.mockResolvedValue({
          sessionId: 'operator-session-1', executionId: 'operator-exec-1', finish: operatorLedgerMock.finish,
        });
      });

      it('an operator child opens the ledger before dispatch and closes it with a compact result', async () => {
        const intent = operatorIntent();
        primeTaskLinkedThroughClaim(intent);
        aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
        intentServiceMock.transitionIntent.mockResolvedValue(true);

        await releaseApprovedIntent(intent.id);

        expect(operatorLedgerMock.beginOperatorReleaseLedger).toHaveBeenCalledWith(expect.objectContaining({ id: intent.id, taskId: 'task-1' }));
        const beganAt = operatorLedgerMock.beginOperatorReleaseLedger.mock.invocationCallOrder[0]!;
        expect(beganAt).toBeLessThan(aiToolsMock.executeTool.mock.invocationCallOrder[0]!);
        expect(operatorLedgerMock.finish).toHaveBeenCalledTimes(1);
        expect(operatorLedgerMock.finish).toHaveBeenCalledWith({ status: 'success', ledgerResult: expect.any(String) });
        // Not MCP-origin: the MCP lifecycle never runs for it.
        expect(mcpReleaseMock.beginMcpReleaseLifecycle).not.toHaveBeenCalled();
        // The dispatched auth is untouched (no aiOrigin swap, unlike MCP).
        expect(aiToolsMock.executeTool.mock.calls[0]?.[2]).toBe(fakeAuth);
      });

      it('ledger unavailable → failed operator_ledger_unavailable, a clean dispatch failure, nothing dispatched', async () => {
        const intent = operatorIntent();
        primeTaskLinkedThroughClaim(intent);
        operatorLedgerMock.beginOperatorReleaseLedger.mockResolvedValueOnce(null);
        intentServiceMock.transitionIntent.mockResolvedValue(true);

        await releaseApprovedIntent(intent.id);

        expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
        expect(operationServiceMock.markOperationDispatchFailed).toHaveBeenCalledWith(intent.id, 'operator_ledger_unavailable');
        const failed = intentServiceMock.transitionIntent.mock.calls.find((c) => c[2] === 'failed');
        expect(failed?.[3]).toMatchObject({ errorCode: 'operator_ledger_unavailable' });
        expect(operatorLedgerMock.finish).not.toHaveBeenCalled();
      });

      it('a thrown dispatch closes the ledger as failure', async () => {
        const intent = operatorIntent();
        primeTaskLinkedThroughClaim(intent);
        aiToolsMock.executeTool.mockRejectedValueOnce(new Error('boom'));
        intentServiceMock.transitionIntent.mockResolvedValue(true);

        await releaseApprovedIntent(intent.id);

        expect(operatorLedgerMock.finish).toHaveBeenCalledWith(expect.objectContaining({ status: 'failure', error: expect.any(Error) }));
      });

      it('a returned tool error closes the ledger as failure', async () => {
        const intent = operatorIntent();
        primeTaskLinkedThroughClaim(intent);
        aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ error: 'nope' }));
        intentServiceMock.transitionIntent.mockResolvedValue(true);

        await releaseApprovedIntent(intent.id);

        expect(operatorLedgerMock.finish).toHaveBeenCalledWith(expect.objectContaining({ status: 'failure' }));
      });

      it('a secret-bearing child (m365_create_user) records no result body on the ledger', async () => {
        const intent = operatorIntent({ actionName: 'm365_create_user' });
        primeTaskLinkedThroughClaim(intent);
        m365HeadlessMock.isHeadlessM365Tool.mockReturnValue(true);
        m365HeadlessMock.executeM365ToolHeadless.mockResolvedValueOnce(
          JSON.stringify({ success: true, action: 'm365.user.create', userId: 'u1' }),
        );
        intentServiceMock.transitionIntent.mockResolvedValue(true);

        await releaseApprovedIntent(intent.id);

        expect(operatorLedgerMock.finish).toHaveBeenCalledWith({ status: 'success' });
      });

      it.each([
        ['a chat-source task intent', { source: 'chat', originPrincipalKind: 'user_session' }],
        ['a user_session mcp_api intent with no task', { source: 'mcp_api', originPrincipalKind: 'user_session', taskId: null, taskStepKey: null, operationKey: null }],
      ] as const)('%s is not wrapped', async (_label, o) => {
        const intent = operatorIntent(o as Partial<ActionIntent>);
        if (intent.taskId) primeTaskLinkedThroughClaim(intent);
        else primeThroughRevalidation(intent);
        aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
        intentServiceMock.transitionIntent.mockResolvedValue(true);

        await releaseApprovedIntent(intent.id);

        expect(aiToolsMock.executeTool).toHaveBeenCalledTimes(1);
        expect(operatorLedgerMock.beginOperatorReleaseLedger).not.toHaveBeenCalled();
      });
    });
  });
});

// AI-run helpdesk loop W07 (#4176, W00 C9): a held AI reply records its hold
// code as the intent's error_code; any other tool keeps tool_returned_error.
describe('ticket_ai_reply hold codes (W07 #4176)', () => {
  it('a ticket_ai_reply hold prefix becomes error_code', async () => {
    const intent = baseIntent({ actionName: 'ticket_ai_reply' });
    primeThroughRevalidation(intent);
    aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ error: 'reply_daily_cap: org cap 200' }));
    intentServiceMock.transitionIntent.mockResolvedValue(true);

    await releaseApprovedIntent(intent.id);

    expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
      intent.id, 'executing', 'failed',
      expect.objectContaining({ errorCode: 'reply_daily_cap', result: { error: 'reply_daily_cap: org cap 200' } }),
    );
  });

  it('a non-hold error from ticket_ai_reply, and the same prefix from another tool, stay tool_returned_error', async () => {
    for (const [actionName, error] of [['ticket_ai_reply', 'boom: nope'], ['manage_tickets', 'reply_daily_cap: x']] as const) {
      vi.clearAllMocks();
      const intent = baseIntent({ actionName });
      primeThroughRevalidation(intent);
      aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ error }));
      intentServiceMock.transitionIntent.mockResolvedValue(true);
      await releaseApprovedIntent(intent.id);
      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
        intent.id, 'executing', 'failed', expect.objectContaining({ errorCode: 'tool_returned_error' }),
      );
    }
  });
});

describe('MCP-origin release lifecycle (B-W04 #6158)', () => {
  const mcpIntent = (o: Partial<ActionIntent> = {}) => baseIntent({
    source: 'mcp_api', originPrincipalKind: 'api_key', originPrincipalId: 'key-1', ...o,
  } as Partial<ActionIntent>);
  const originAuth = { ...fakeAuth, principal: { kind: 'api_key', apiKeyId: 'key-1' } };

  function primeMcp(intent: ActionIntent) {
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // approved -> executing
    dbState.selectActionIntentsResults.push([intent]);
    dbState.selectApprovalRequestsResults.push([
      { id: 'approval-1', status: 'approved', boundArgumentDigest: intent.argumentDigest },
    ]);
    aiToolsMock.getToolTier.mockReturnValue(intent.riskTier);
    mcpReleaseMock.rebuildMcpOriginAuthContext.mockResolvedValueOnce({ auth: originAuth, credential: {} });
    tenantStatusMock.getActiveOrgTenant.mockResolvedValueOnce({ orgId: intent.orgId, partnerId: 'partner-1' });
    aiGuardrailsMock.checkToolPermission.mockResolvedValueOnce(null);
    toolTimeoutsMock.getToolTimeout.mockReturnValue(60_000);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    resetDbState();
    resetGoogleSecretActions();
    googleHeadlessMock.isHeadlessGoogleTool.mockReturnValue(false);
    m365HeadlessMock.isHeadlessM365Tool.mockReturnValue(false);
    effectDigestMock.computeEffectDigestForRelease.mockResolvedValue({ digest: null });
    mcpReleaseMock.beginMcpReleaseLifecycle.mockImplementation(async (_i: unknown, auth: object) => ({
      auth: { ...auth, aiOrigin: { kind: 'ai_assistant', sessionId: 'ledger-session-1' } },
      finish: mcpReleaseMock.finish,
    }));
  });

  it('mcp_api release opens the ledger, dispatches under its aiOrigin, then finishes success', async () => {
    const intent = mcpIntent();
    primeMcp(intent);
    aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> completed

    await releaseApprovedIntent(intent.id);

    expect(mcpReleaseMock.beginMcpReleaseLifecycle).toHaveBeenCalledWith(
      expect.objectContaining({ id: intent.id }), originAuth,
    );
    const dispatchedAuth = aiToolsMock.executeTool.mock.calls[0]?.[2] as { aiOrigin?: unknown; token?: unknown };
    expect(dispatchedAuth.aiOrigin).toEqual({ kind: 'ai_assistant', sessionId: 'ledger-session-1' });
    expect(dispatchedAuth.token).toEqual({});
    expect(mcpReleaseMock.finish).toHaveBeenCalledWith(expect.objectContaining({ status: 'success' }));
    expect(actorContextMock.buildAuthContextForIntent).not.toHaveBeenCalled();
  });

  it('ledger begin failure → failed mcp_ledger_unavailable and the tool is never dispatched', async () => {
    const intent = mcpIntent();
    primeMcp(intent);
    mcpReleaseMock.beginMcpReleaseLifecycle.mockResolvedValueOnce(null);
    intentServiceMock.transitionIntent.mockResolvedValue(true);

    await releaseApprovedIntent(intent.id);

    expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
    const failed = intentServiceMock.transitionIntent.mock.calls.find((c) => c[2] === 'failed');
    expect(failed?.[3]).toMatchObject({ errorCode: 'mcp_ledger_unavailable' });
    expect(mcpReleaseMock.writeMcpIntentOutcomeAudit).toHaveBeenCalledWith(
      expect.objectContaining({ id: intent.id }), 'release_refused', 'mcp_ledger_unavailable',
    );
  });

  it('a Google secret-aware branch is wrapped too', async () => {
    const intent = mcpIntent({ actionName: 'google_reset_password' });
    primeMcp(intent);
    mockHeadlessGoogleSecret('google_reset_password', {
      kind: 'success',
      llmText: 'Reset the password. The temporary credential is available for one-time reveal.',
      secrets: { temporaryPassword: 'Bz9!oVnL920blvsjqqMy' },
    });
    intentServiceMock.transitionIntent.mockResolvedValue(true);

    await releaseApprovedIntent(intent.id);

    expect(mcpReleaseMock.beginMcpReleaseLifecycle).toHaveBeenCalledTimes(1);
    expect(mcpReleaseMock.finish).toHaveBeenCalledTimes(1);
    // A secret-bearing result is never recorded on the ledger or audit.
    expect(mcpReleaseMock.finish).toHaveBeenCalledWith(expect.not.objectContaining({ ledgerResult: expect.anything() }));
  });

  it('a thrown dispatch finishes the lifecycle as failure', async () => {
    const intent = mcpIntent();
    primeMcp(intent);
    aiToolsMock.executeTool.mockRejectedValueOnce(new Error('boom'));
    intentServiceMock.transitionIntent.mockResolvedValue(true);

    await releaseApprovedIntent(intent.id);

    expect(mcpReleaseMock.finish).toHaveBeenCalledWith(expect.objectContaining({ status: 'failure' }));
    // Executed failure: the lifecycle already audited it; no second outcome audit.
    expect(mcpReleaseMock.writeMcpIntentOutcomeAudit).not.toHaveBeenCalled();
  });

  it('a returned tool error finishes the lifecycle as failure', async () => {
    const intent = mcpIntent();
    primeMcp(intent);
    aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ error: 'nope' }));
    intentServiceMock.transitionIntent.mockResolvedValue(true);

    await releaseApprovedIntent(intent.id);

    expect(mcpReleaseMock.finish).toHaveBeenCalledWith(expect.objectContaining({ status: 'failure' }));
  });

  it('release-refused mcp_api intent writes a failure outcome audit with its errorCode', async () => {
    const intent = mcpIntent();
    intentServiceMock.transitionIntent.mockResolvedValue(true);
    dbState.selectActionIntentsResults.push([intent]);
    dbState.selectApprovalRequestsResults.push([
      { id: 'approval-1', status: 'approved', boundArgumentDigest: intent.argumentDigest },
    ]);
    aiToolsMock.getToolTier.mockReturnValue(intent.riskTier);
    mcpReleaseMock.rebuildMcpOriginAuthContext.mockResolvedValueOnce({ error: 'mcp_origin_revoked' });

    await releaseApprovedIntent(intent.id);

    expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
    expect(mcpReleaseMock.beginMcpReleaseLifecycle).not.toHaveBeenCalled();
    expect(mcpReleaseMock.writeMcpIntentOutcomeAudit).toHaveBeenCalledWith(
      expect.objectContaining({ id: intent.id }), 'release_refused', 'mcp_origin_revoked',
    );
  });

  it('chat intents are not wrapped (no ledger, no outcome audit)', async () => {
    const intent = baseIntent();
    primeThroughRevalidation(intent);
    aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true);

    await releaseApprovedIntent(intent.id);

    expect(mcpReleaseMock.beginMcpReleaseLifecycle).not.toHaveBeenCalled();
    expect(mcpReleaseMock.finish).not.toHaveBeenCalled();
    expect(mcpReleaseMock.writeMcpIntentOutcomeAudit).not.toHaveBeenCalled();
  });

  it.each(['intent_rejected', 'intent_expired', 'intent_cancelled'] as const)(
    '%s of an mcp_api intent writes the terminal outcome audit (deduped inside the writer)',
    async (eventType) => {
      const status = eventType.replace('intent_', '');
      const row = { ...FOUR_EYES_INTENT, status, source: 'mcp_api', originPrincipalKind: 'api_key', originPrincipalId: 'key-1' };
      for (let delivery = 0; delivery < 2; delivery++) { // at-least-once: redelivered
        dbState.selectActionIntentsResults.push([row]); // the notifier's one read
        await processIntentReleaseJob({ intentId: 'intent-1', eventType });
      }
      expect(mcpReleaseMock.writeMcpIntentOutcomeAudit).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'intent-1' }), status,
      );
    },
  );
});

describe('secret-bearing release', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetDbState();
    resetGoogleSecretActions();
    googleHeadlessMock.isHeadlessGoogleTool.mockReturnValue(false);
    m365HeadlessMock.isHeadlessM365Tool.mockReturnValue(false);
    effectDigestMock.computeEffectDigestForRelease.mockResolvedValue({ digest: null });
  });

  it('seals a google_reset_password credential instead of storing prose', async () => {
    process.env.APP_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
    process.env.APP_ENCRYPTION_KEY_ID = 'test-key-1';

    const PW = 'Bz9!oVnL920blvsjqqMy';
    mockHeadlessGoogleSecret('google_reset_password', {
      kind: 'success',
      llmText: 'Reset the password for a@b.com. The temporary credential is available for one-time reveal.',
      secrets: { temporaryPassword: PW },
    });

    const stored = await runReleaseAndCaptureResult({
      actionName: 'google_reset_password',
      orgId: 'org-1',
    });

    expect(stored.temporaryPasswordEnc).toMatch(/^enc:v3:/);
    expect(JSON.stringify(stored)).not.toContain(PW);
    expect(stored.raw).toBeUndefined();
  });

  it('refuses to persist a plaintext credential if sealing is bypassed', async () => {
    await expect(
      persistResultForTest('google_reset_password', { raw: 'Temporary password: hunter2 (…)' }),
    ).rejects.toThrow(/plaintext credential/i);
  });

  // The two tests below pin the ACTUAL call sites inside releaseApprovedIntent
  // (the returned-error path and the completion path), not just the guard
  // function in isolation — `persistResultForTest` above calls the real
  // assertNoPlaintextSecret directly, so it would keep passing even if BOTH
  // in-worker call sites were deleted. These feed a carrier through the real
  // worker flow so a deleted guard call is caught by an actual regression
  // here, not just in secretBearingTools.test.ts.

  it('returned-error path: guard trips on a plaintext credential in an error carrier and fails secret_seal_invariant_violated, with no result body', async () => {
    // llmText is valid JSON with an {error, message} shape (errorString()'s
    // real output shape) so isReturnedToolError(rawResult) is true and this
    // routes through the FIRST guard call site (before the
    // tool_returned_error CAS), not the completion path.
    mockHeadlessGoogleSecret('google_reset_password', {
      kind: 'error',
      llmText: JSON.stringify({
        error: 'google_error',
        message: 'Reset partially failed. Temporary password: hunter2leaked (raw prose bypass)',
      }),
    });
    const intent = baseIntent({ actionName: 'google_reset_password', orgId: 'org-1' });
    primeThroughRevalidation(intent);
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> failed

    await expect(releaseApprovedIntent(intent.id)).resolves.toBeUndefined();

    // Exactly two transitionIntent calls: the claim CAS, then the guard's
    // fail CAS — no attempt to CAS to `completed`, and no `tool_returned_error`
    // fail-with-result either (that would be a THIRD distinct shape).
    expect(intentServiceMock.transitionIntent).toHaveBeenCalledTimes(2);
    expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
      intent.id,
      'executing',
      'failed',
      { errorCode: 'secret_seal_invariant_violated', executedAt: expect.any(Date) },
    );
    const lastPatch = intentServiceMock.transitionIntent.mock.lastCall![3] as Record<string, unknown>;
    expect(lastPatch).not.toHaveProperty('result');
    expect(sentryMock.captureException).toHaveBeenCalled();
    // The audit/log/error paths must never carry the plaintext either.
    expect(JSON.stringify(auditMock.writeAuditEvent.mock.calls)).not.toContain('hunter2leaked');
  });

  it('completion path: guard trips on a plaintext credential in a non-JSON error carrier and fails secret_seal_invariant_violated, with no result body', async () => {
    // llmText is plain prose (not valid JSON), so isReturnedToolError(rawResult)
    // is FALSE and this falls through to the completion path's guard call
    // site instead of the returned-error one.
    mockHeadlessGoogleSecret('google_reset_password', {
      kind: 'error',
      llmText: 'Reset partially failed. Temporary password: hunter2leaked (raw prose bypass)',
    });
    const intent = baseIntent({ actionName: 'google_reset_password', orgId: 'org-1' });
    primeThroughRevalidation(intent);
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> failed

    await expect(releaseApprovedIntent(intent.id)).resolves.toBeUndefined();

    expect(intentServiceMock.transitionIntent).toHaveBeenCalledTimes(2);
    expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
      intent.id,
      'executing',
      'failed',
      { errorCode: 'secret_seal_invariant_violated', executedAt: expect.any(Date) },
    );
    const lastPatch = intentServiceMock.transitionIntent.mock.lastCall![3] as Record<string, unknown>;
    expect(lastPatch).not.toHaveProperty('result');
    expect(sentryMock.captureException).toHaveBeenCalled();
    expect(JSON.stringify(auditMock.writeAuditEvent.mock.calls)).not.toContain('hunter2leaked');
  });
});

describe('processIntentReleaseJob', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetDbState();
  });

  it('ignores non intent_approved events without touching the intent', async () => {
    const result = await processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_created' });

    expect(result).toEqual({ released: false });
    expect(intentServiceMock.transitionIntent).not.toHaveBeenCalled();
  });

  // Wave 5 Part B (#3827) — the intent_created outbox recovery branch.
  //
  // Review fix (#3827): the call site is deliberately NOT flag-gated —
  // `attemptPolicyDecision` is the ONLY durable caller (the creation-time
  // trigger is fire-and-forget and does not survive a restart), so gating
  // here too would strand every intent left `unattempted` forever once an
  // operator flips the flag off. `attemptPolicyDecision` itself owns
  // flag-off behavior now (see policyDecide.test.ts).
  describe('intent_created — policy-decide recovery (#3827)', () => {
    const FLAG = 'BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED';
    const original = process.env[FLAG];
    afterEach(() => {
      if (original === undefined) delete process.env[FLAG];
      else process.env[FLAG] = original;
    });

    it('flag off: STILL calls attemptPolicyDecision — the call site is unconditional; flag-off inertness lives inside attemptPolicyDecision itself', async () => {
      delete process.env[FLAG];
      const result = await processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_created' });

      expect(result).toEqual({ released: false });
      expect(policyDecideMock.attemptPolicyDecision).toHaveBeenCalledWith('intent-1');
      expect(intentServiceMock.transitionIntent).not.toHaveBeenCalled();
    });

    it('flag on: calls attemptPolicyDecision with the intent id and still reports a no-op release', async () => {
      process.env[FLAG] = 'true';
      const result = await processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_created' });

      expect(result).toEqual({ released: false });
      expect(policyDecideMock.attemptPolicyDecision).toHaveBeenCalledWith('intent-1');
    });

    it('a non-discriminated thrown failure (not PolicyDecisionTransientError) is swallowed (logged to Sentry), never thrown to the caller — defensive fallback for a shape attemptPolicyDecision should never actually produce', async () => {
      policyDecideMock.attemptPolicyDecision.mockRejectedValueOnce(new Error('db blip'));

      await expect(
        processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_created' }),
      ).resolves.toEqual({ released: false });
      expect(sentryMock.captureException).toHaveBeenCalled();
    });

    it('review fix (#3827): a PolicyDecisionTransientError IS rethrown — real at-least-once relies on this so BullMQ redelivers the job', async () => {
      const transientErr = new PolicyDecisionTransientError('intent-1', new Error('connection terminated'));
      policyDecideMock.attemptPolicyDecision.mockRejectedValueOnce(transientErr);

      await expect(
        processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_created' }),
      ).rejects.toBe(transientErr);
    });

    it('a DETERMINISTIC outcome (attemptPolicyDecision resolves normally) still acks — released: false, no throw', async () => {
      policyDecideMock.attemptPolicyDecision.mockResolvedValueOnce(undefined);

      await expect(
        processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_created' }),
      ).resolves.toEqual({ released: false });
    });
  });

  // P2-4 Task A3 (#4191) — a ticket_autonomy-decided row's OWN recovery
  // branch: `intent_created` must route straight to release, never call
  // `attemptPolicyDecision` (that row's `policyDecisionState` is
  // 'human_required', not 'unattempted', so the call would just be a wasted
  // no-op transaction even if it were reached).
  // #12956 W03b (plan D2, D4; wave map C11): a Wisp proposal's unattended
  // decision is made here, from the committed row, before the generic
  // attempt; nothing else about the branch changes.
  describe('intent_created — the Wisp decision (#12956 W03b)', () => {
    it('a Wisp row: decideWispUnattended with the intent id, BEFORE attemptPolicyDecision; still a no-op release', async () => {
      dbState.selectActionIntentsResults.push([{ decidedVia: null, triggerKind: 'wisp_assessment' }]);

      const result = await processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_created' });

      expect(result).toEqual({ released: false });
      expect(wispDecisionMock.decideWispUnattended).toHaveBeenCalledTimes(1);
      expect(wispDecisionMock.decideWispUnattended).toHaveBeenCalledWith('intent-1');
      expect(policyDecideMock.attemptPolicyDecision).toHaveBeenCalledWith('intent-1');
      expect(wispDecisionMock.decideWispUnattended.mock.invocationCallOrder[0]!)
        .toBeLessThan(policyDecideMock.attemptPolicyDecision.mock.invocationCallOrder[0]!);
      expect(intentServiceMock.transitionIntent).not.toHaveBeenCalled();
    });

    it.each([
      ['a non-Wisp agent row', { decidedVia: null, triggerKind: 'alert' }],
      ['a policy-decided row', { decidedVia: 'policy', triggerKind: null }],
    ])('%s: no Wisp decision, the generic attempt as before', async (_label, row) => {
      dbState.selectActionIntentsResults.push([row]);

      await processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_created' });

      expect(wispDecisionMock.decideWispUnattended).not.toHaveBeenCalled();
      expect(policyDecideMock.attemptPolicyDecision).toHaveBeenCalledWith('intent-1');
    });

    it('a ticket_autonomy row routes to release: no Wisp decision', async () => {
      dbState.selectActionIntentsResults.push([{ decidedVia: 'ticket_autonomy', triggerKind: null }]);
      dbState.selectActionIntentsResults.push([{ decidedVia: 'ticket_autonomy' }]);
      intentServiceMock.transitionIntent.mockResolvedValueOnce(false);

      await processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_created' });

      expect(wispDecisionMock.decideWispUnattended).not.toHaveBeenCalled();
    });

    it('an unreadable routing row still reaches the Wisp decision (it re-reads the row itself)', async () => {
      dbState.selectActionIntentsNextError = new Error('connection terminated unexpectedly');

      await processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_created' });

      expect(wispDecisionMock.decideWispUnattended).toHaveBeenCalledWith('intent-1');
      expect(policyDecideMock.attemptPolicyDecision).toHaveBeenCalledWith('intent-1');
    });

    it('a PolicyDecisionTransientError from the decision is rethrown for a BullMQ retry; the generic attempt is not reached', async () => {
      dbState.selectActionIntentsResults.push([{ decidedVia: null, triggerKind: 'wisp_assessment' }]);
      const transientErr = new PolicyDecisionTransientError('intent-1', new Error('read fault'));
      wispDecisionMock.decideWispUnattended.mockRejectedValueOnce(transientErr);

      await expect(
        processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_created' }),
      ).rejects.toBe(transientErr);
      expect(policyDecideMock.attemptPolicyDecision).not.toHaveBeenCalled();
    });

    it('any other error from the decision is logged and captured; the job continues to the generic attempt', async () => {
      dbState.selectActionIntentsResults.push([{ decidedVia: null, triggerKind: 'wisp_assessment' }]);
      wispDecisionMock.decideWispUnattended.mockRejectedValueOnce(new Error('unexpected'));

      await expect(
        processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_created' }),
      ).resolves.toEqual({ released: false });
      expect(sentryMock.captureException).toHaveBeenCalledWith(expect.objectContaining({ message: 'unexpected' }));
      expect(policyDecideMock.attemptPolicyDecision).toHaveBeenCalledWith('intent-1');
    });
  });

  describe('intent_created — ticket_autonomy recovery (P2-4 Task A3, #4191)', () => {
    it('routes a ticket_autonomy-decided row straight to release, never attemptPolicyDecision', async () => {
      dbState.selectActionIntentsResults.push([{ decidedVia: 'ticket_autonomy' }]);
      // #5205 W04 (#5209): releaseApprovedIntent now does its OWN pre-claim
      // load (this row is separate from the `decidedVia` lookup above), so it
      // needs its own queued row or the claim below is never even attempted.
      dbState.selectActionIntentsResults.push([{ decidedVia: 'ticket_autonomy' }]);
      intentServiceMock.transitionIntent.mockResolvedValueOnce(false); // lost race / already claimed — release path exits early, which is fine, we're proving ROUTING here

      const result = await processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_created' });

      expect(result).toEqual({ released: true });
      expect(intentServiceMock.transitionIntent).toHaveBeenCalledWith(
        'intent-1', 'approved', 'executing',
        expect.objectContaining({ executedAt: null, executionStartedAt: expect.any(Date) }),
        { requireNotExpired: 'release' },
      );
      expect(policyDecideMock.attemptPolicyDecision).not.toHaveBeenCalled();
    });

    it('a policy-decided row (decidedVia: policy) still goes through attemptPolicyDecision, not a direct release', async () => {
      dbState.selectActionIntentsResults.push([{ decidedVia: 'policy' }]);

      const result = await processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_created' });

      expect(result).toEqual({ released: false });
      expect(policyDecideMock.attemptPolicyDecision).toHaveBeenCalledWith('intent-1');
      expect(intentServiceMock.transitionIntent).not.toHaveBeenCalled();
    });

    it('a missing/unreadable decidedVia falls through to attemptPolicyDecision (fail-open to the existing recovery path, not release)', async () => {
      // No row pushed — the lookup returns [] / null, mirroring every
      // pre-existing intent_created test above that never seeded this read.
      const result = await processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_created' });

      expect(result).toEqual({ released: false });
      expect(policyDecideMock.attemptPolicyDecision).toHaveBeenCalledWith('intent-1');
      expect(intentServiceMock.transitionIntent).not.toHaveBeenCalled();
    });

    // #4464 — loadIntentDecidedVia's SELECT previously had no try/catch, so
    // one failing read aborted the whole job (and, since intent_created jobs
    // are batched per BullMQ delivery, the rest of that batch never ran).
    it('#4464: a throwing SELECT is caught, logged to Sentry, and treated as a missing row — falls through to attemptPolicyDecision instead of aborting the job', async () => {
      dbState.selectActionIntentsNextError = new Error('connection terminated unexpectedly');

      const result = await processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_created' });

      expect(result).toEqual({ released: false });
      expect(policyDecideMock.attemptPolicyDecision).toHaveBeenCalledWith('intent-1');
      expect(intentServiceMock.transitionIntent).not.toHaveBeenCalled();
      expect(sentryMock.captureException).toHaveBeenCalledTimes(1);
      expect(sentryMock.captureException).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining('connection terminated unexpectedly') }),
      );
    });

    it('#4464: a throwing SELECT does not poison the next call — a later lookup on a different intent still succeeds normally', async () => {
      dbState.selectActionIntentsNextError = new Error('connection terminated unexpectedly');
      await processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_created' });
      sentryMock.captureException.mockClear();
      policyDecideMock.attemptPolicyDecision.mockClear();

      // decidedVia lookup, then the unrelated best-effort outcome-notification
      // lookup releaseAndNotify always performs afterward (notifyRequesterOfOutcome)
      // — both queue off the same actionIntents SELECT mock, in call order.
      dbState.selectActionIntentsResults.push([{ decidedVia: 'ticket_autonomy' }]);
      dbState.selectActionIntentsResults.push([{ ...FOUR_EYES_INTENT, id: 'intent-2' }]);
      intentServiceMock.transitionIntent.mockResolvedValueOnce(false);

      const result = await processIntentReleaseJob({ intentId: 'intent-2', eventType: 'intent_created' });

      expect(result).toEqual({ released: true });
      expect(policyDecideMock.attemptPolicyDecision).not.toHaveBeenCalled();
      // The earlier read fault must not leak into this unrelated, successful lookup.
      expect(sentryMock.captureException).not.toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining('connection terminated unexpectedly') }),
      );
    });
  });

  it('THE LIE GUARD: an intent that did NOT run is never reported as running', async () => {
    // releaseApprovedIntent returns void and has ~12 early-return paths that
    // mean it did not execute — revalidation stopped it, the release_by
    // deadline passed, it lost the approved->executing CAS, the tool threw.
    // Deriving the copy from the EVENT TYPE told the requester "was approved
    // and is now running" in every one of those cases, which for an intent
    // failed closed because the approver's permission was revoked is an
    // outright false statement about a privileged action.
    intentServiceMock.transitionIntent.mockResolvedValueOnce(false);
    // #5205 W04 (#5209): releaseApprovedIntent's own pre-claim load consumes
    // the FIRST queued row now, ahead of the outcome notifier's read below —
    // prime both, in that order, or the notifier's read comes back empty.
    dbState.selectActionIntentsResults.push([{ ...FOUR_EYES_INTENT, status: 'failed' }]);
    dbState.selectActionIntentsResults.push([{ ...FOUR_EYES_INTENT, status: 'failed' }]);

    await processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_approved' });

    const arg = notifyMock.createNotification.mock.calls[0]?.[0] as { message: string; title: string };
    expect(arg.message).not.toContain('is now running');
    expect(arg.title).toBe('Action failed');
  });

  it('scopes the dedupe key to the OUTCOME CLASS so a later truth can still land', async () => {
    // A per-intent key meant that once a premature "is now running" had been
    // written, the corrected notification deduped to null and the person was
    // never told. The class (not the raw status) is what draws that line —
    // see the truth table on outcomeNotificationClass, and the #4465 block at
    // the bottom of this file for the other half of the property.
    intentServiceMock.transitionIntent.mockResolvedValueOnce(false);
    // #5205 W04 (#5209): same ordering as THE LIE GUARD above — release's own
    // pre-claim load consumes the first row, the notifier's re-read the second.
    dbState.selectActionIntentsResults.push([{ ...FOUR_EYES_INTENT, status: 'expired' }]);
    dbState.selectActionIntentsResults.push([{ ...FOUR_EYES_INTENT, status: 'expired' }]);

    await processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_approved' });

    const arg = notifyMock.createNotification.mock.calls[0]?.[0] as { dedupeKey: string };
    expect(arg.dedupeKey).toBe('intent-outcome:intent-1:expired');
  });

  it('notifies the requester on intent_rejected without releasing anything', async () => {
    dbState.selectActionIntentsResults.push([{ ...FOUR_EYES_INTENT, status: 'rejected' }]);

    const result = await processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_rejected' });

    expect(result).toEqual({ released: false });
    expect(intentServiceMock.transitionIntent).not.toHaveBeenCalled();
    expect(notifyMock.createNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'requester-1',
        type: 'approval',
        link: '/approvals#intent-intent-1',
        dedupeKey: 'intent-outcome:intent-1:rejected',
      }),
    );
  });

  it('includes the approver\'s deny reason in the requester\'s denial notification (#9658)', async () => {
    dbState.selectActionIntentsResults.push([{ ...FOUR_EYES_INTENT, status: 'rejected' }]);
    dbState.selectApprovalRequestsResults.push([{ decisionReason: 'Wrong maintenance window' }]);

    await processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_rejected' });

    const arg = notifyMock.createNotification.mock.calls[0]?.[0] as { title: string; message: string };
    expect(arg.title).toBe('Approval denied');
    expect(arg.message).toBe(
      'run_script(deviceId=d-1) was denied and will not run. Reason: Wrong maintenance window',
    );
  });

  it('words the denial with the friendly action label, not the raw tool call', async () => {
    dbState.selectActionIntentsResults.push([
      {
        ...FOUR_EYES_INTENT,
        status: 'rejected',
        targetSummary: 'manage_services(deviceId=6eae0f70-1111-4222-8333-944455556666, action=restart, serviceName=Spooler)',
        actionName: 'manage_services',
        arguments: { deviceId: '6eae0f70-1111-4222-8333-944455556666', action: 'restart', serviceName: 'Spooler' },
      },
    ]);

    await processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_rejected' });

    const arg = notifyMock.createNotification.mock.calls[0]?.[0] as { message: string };
    expect(arg.message).toBe('Manage services: restart Spooler was denied and will not run.');
    expect(arg.message).not.toContain('manage_services(');
  });

  it('keeps the plain denial copy when the approver gave no reason', async () => {
    dbState.selectActionIntentsResults.push([{ ...FOUR_EYES_INTENT, status: 'rejected' }]);
    dbState.selectApprovalRequestsResults.push([{ decisionReason: '  ' }]);

    await processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_rejected' });

    const arg = notifyMock.createNotification.mock.calls[0]?.[0] as { message: string };
    expect(arg.message).toBe('run_script(deviceId=d-1) was denied and will not run.');
  });

  it('still sends the plain denial notification when the reason lookup fails', async () => {
    dbState.selectActionIntentsResults.push([{ ...FOUR_EYES_INTENT, status: 'rejected' }]);
    dbState.selectApprovalRequestsNextError = new Error('connection terminated unexpectedly');

    await processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_rejected' });

    const arg = notifyMock.createNotification.mock.calls[0]?.[0] as { message: string };
    expect(arg.message).toBe('run_script(deviceId=d-1) was denied and will not run.');
  });

  it('tells an expiry nobody decided apart from an approval that never started', async () => {
    dbState.selectActionIntentsResults.push([{ ...FOUR_EYES_INTENT, status: 'expired', decidedAt: null }]);
    await processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_expired' });
    const undecided = notifyMock.createNotification.mock.calls[0]?.[0] as { title: string; message: string };
    expect(undecided.title).toBe('Approval expired');
    expect(undecided.message).toContain('expired before it was decided');

    notifyMock.createNotification.mockClear();
    dbState.selectActionIntentsResults.push([{ ...FOUR_EYES_INTENT, status: 'expired', decidedAt: new Date() }]);
    await processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_expired' });
    const approved = notifyMock.createNotification.mock.calls[0]?.[0] as { title: string; message: string };
    expect(approved.title).toBe('Action did not start');
    expect(approved.message).toContain('was approved but did not start within its time limit');
    expect(approved.message).not.toContain('before it was decided');
  });

  it('does not say "running" for an approval that has not started', async () => {
    intentServiceMock.transitionIntent.mockResolvedValueOnce(false);
    dbState.selectActionIntentsResults.push([{ ...FOUR_EYES_INTENT, status: 'approved' }]);
    dbState.selectActionIntentsResults.push([{ ...FOUR_EYES_INTENT, status: 'approved' }]);
    await processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_approved' });
    const arg = notifyMock.createNotification.mock.calls[0]?.[0] as { message: string };
    expect(arg.message).toContain('is waiting to start');
    expect(arg.message).not.toContain('is now running');
  });

  it('notifies the requester on intent_expired without releasing anything', async () => {
    dbState.selectActionIntentsResults.push([{ ...FOUR_EYES_INTENT, status: 'expired' }]);

    const result = await processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_expired' });

    expect(result).toEqual({ released: false });
    expect(intentServiceMock.transitionIntent).not.toHaveBeenCalled();
    expect(notifyMock.createNotification).toHaveBeenCalled();
  });

  // #4798: cancelActionIntent now writes its own intent_cancelled outbox row
  // (mirrors intent_rejected/intent_expired — outcome-only, no release).
  it('notifies the requester on intent_cancelled without releasing anything', async () => {
    dbState.selectActionIntentsResults.push([{ ...FOUR_EYES_INTENT, status: 'cancelled' }]);

    const result = await processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_cancelled' });

    expect(result).toEqual({ released: false });
    expect(intentServiceMock.transitionIntent).not.toHaveBeenCalled();
    expect(notifyMock.createNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'requester-1',
        type: 'approval',
        link: '/approvals#intent-intent-1',
        dedupeKey: 'intent-outcome:intent-1:cancelled',
      }),
    );
  });

  it('stays silent for a SUPERVISED intent — the requester watched it in chat', async () => {
    // Otherwise every abandoned 5-minute chat intent rings the bell, which is
    // the highest-volume producer of this type and trains people to ignore it.
    dbState.selectActionIntentsResults.push([
      { ...FOUR_EYES_INTENT, status: 'expired', approvalScope: 'supervised' },
    ]);

    await processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_expired' });

    expect(notifyMock.createNotification).not.toHaveBeenCalled();
  });

  // B-W04 (#6158, D-B28): an MCP-origin intent has no inline channel and a
  // 24 h window, so its supervised requester is told the outcome.
  it('notifies the requester of a SUPERVISED mcp_api (MCP-origin) intent', async () => {
    dbState.selectActionIntentsResults.push([{
      ...FOUR_EYES_INTENT, status: 'expired', approvalScope: 'supervised',
      source: 'mcp_api', originPrincipalKind: 'api_key', originPrincipalId: 'key-1',
    }]);

    await processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_expired' });

    expect(notifyMock.createNotification).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'requester-1', dedupeKey: 'intent-outcome:intent-1:expired' }),
    );
  });

  it('stays silent for a SUPERVISED user-session mcp_api intent (agent graduation / AI operator)', async () => {
    dbState.selectActionIntentsResults.push([{
      ...FOUR_EYES_INTENT, status: 'expired', approvalScope: 'supervised',
      source: 'mcp_api', originPrincipalKind: 'user_session', originPrincipalId: null,
    }]);

    await processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_expired' });

    expect(notifyMock.createNotification).not.toHaveBeenCalled();
  });

  it('stays silent when there is no human requester (API-key sourced)', async () => {
    dbState.selectActionIntentsResults.push([
      { ...FOUR_EYES_INTENT, status: 'rejected', requestedByUserId: null },
    ]);

    await processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_rejected' });

    expect(notifyMock.createNotification).not.toHaveBeenCalled();
    expect(sentryMock.captureException).not.toHaveBeenCalled();
  });

  it('reports a MISSING intent to Sentry rather than returning silently', async () => {
    // Outboxed then deleted is an anomaly, not an expected case — it must not
    // share the silent path with the legitimate API-key one.
    dbState.selectActionIntentsResults.push([]);

    await processIntentReleaseJob({ intentId: 'intent-gone', eventType: 'intent_rejected' });

    expect(notifyMock.createNotification).not.toHaveBeenCalled();
    expect(sentryMock.captureException).toHaveBeenCalled();
  });

  it('a failed outcome notification never undoes a committed release', async () => {
    intentServiceMock.transitionIntent.mockResolvedValueOnce(false);
    // #5205 W04 (#5209): releaseApprovedIntent's own pre-claim load consumes
    // the first row; the outcome notifier's re-read (the one that actually
    // calls createNotification, below) needs its own second row, or the
    // queued rejection is never consumed here and leaks into a later test.
    dbState.selectActionIntentsResults.push([FOUR_EYES_INTENT]);
    dbState.selectActionIntentsResults.push([FOUR_EYES_INTENT]);
    notifyMock.createNotification.mockRejectedValueOnce(new Error('notify boom'));

    const result = await processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_approved' });

    // Still released: throwing here would retry the job and re-drive the
    // release, which has already committed.
    expect(result).toEqual({ released: true });
    expect(sentryMock.captureException).toHaveBeenCalled();
  });

  it('W2 #11085: a release hands the intent to the specialist step post-back, after the release', async () => {
    dbState.selectActionIntentsResults.push([FOUR_EYES_INTENT]);
    dbState.selectActionIntentsResults.push([FOUR_EYES_INTENT]);
    let releasedFirst = false;
    specialistResultMock.postSpecialistStepOutcome.mockImplementationOnce(async () => {
      releasedFirst = intentServiceMock.transitionIntent.mock.calls.length > 0;
      return { posted: true } as never;
    });
    intentServiceMock.transitionIntent.mockResolvedValueOnce(false);

    await expect(processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_approved' })).resolves.toEqual({ released: true });
    expect(specialistResultMock.postSpecialistStepOutcome).toHaveBeenCalledWith('intent-1');
    expect(releasedFirst).toBe(true);
  });

  it('W2 #11085: a failing step post-back never undoes the release', async () => {
    dbState.selectActionIntentsResults.push([FOUR_EYES_INTENT]);
    dbState.selectActionIntentsResults.push([FOUR_EYES_INTENT]);
    specialistResultMock.postSpecialistStepOutcome.mockRejectedValueOnce(new Error('post boom'));
    intentServiceMock.transitionIntent.mockResolvedValueOnce(false);

    await expect(processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_approved' })).resolves.toEqual({ released: true });
    expect(sentryMock.captureException).toHaveBeenCalled();
  });

  it('W2 #11085: a rejected / expired / cancelled intent posts no step outcome', async () => {
    dbState.selectActionIntentsResults.push([{ ...FOUR_EYES_INTENT, status: 'rejected' }]);
    await processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_rejected' });
    expect(specialistResultMock.postSpecialistStepOutcome).not.toHaveBeenCalled();
  });

  // #11965: every final step event may settle the parked run it belongs to.
  it.each(['intent_completed', 'intent_failed', 'intent_rejected', 'intent_expired', 'intent_cancelled'])(
    '#11965: %s hands the intent to the parked-run settlement',
    async (eventType) => {
      dbState.selectActionIntentsResults.push([{ ...FOUR_EYES_INTENT, status: 'rejected' }]);
      await processIntentReleaseJob({ intentId: 'intent-1', eventType });
      // Drop any unread row so it cannot leak into the next test.
      dbState.selectActionIntentsResults.length = 0;
      expect(settlementMock.settleApprovalParkedRunForIntent).toHaveBeenCalledWith('intent-1');
    },
  );

  it.each(['intent_created', 'intent_approved'])('#11965: %s (the step is not final) settles nothing', async (eventType) => {
    dbState.selectActionIntentsResults.push([FOUR_EYES_INTENT]);
    // intent_approved reaches the release claim; lose it so nothing executes.
    if (eventType === 'intent_approved') intentServiceMock.transitionIntent.mockResolvedValueOnce(false);
    await processIntentReleaseJob({ intentId: 'intent-1', eventType });
    dbState.selectActionIntentsResults.length = 0;
    expect(settlementMock.settleApprovalParkedRunForIntent).not.toHaveBeenCalled();
  });

  it.each(['intent_completed', 'intent_failed', 'intent_rejected', 'intent_expired', 'intent_cancelled'])(
    '#4176 W04: %s hands the intent to the ticket_work result note',
    async (eventType) => {
      dbState.selectActionIntentsResults.push([{ ...FOUR_EYES_INTENT, status: 'rejected' }]);
      await processIntentReleaseJob({ intentId: 'intent-1', eventType });
      dbState.selectActionIntentsResults.length = 0;
      expect(ticketWorkNotesMock.postTicketWorkResultNote).toHaveBeenCalledWith('intent-1');
    },
  );

  it('#4176 W04: a non-final event writes no result note', async () => {
    dbState.selectActionIntentsResults.push([FOUR_EYES_INTENT]);
    await processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_created' });
    dbState.selectActionIntentsResults.length = 0;
    expect(ticketWorkNotesMock.postTicketWorkResultNote).not.toHaveBeenCalled();
  });

  it('#4176 W04: a failing result note is reported and never fails the job', async () => {
    dbState.selectActionIntentsResults.push([{ ...FOUR_EYES_INTENT, status: 'rejected' }]);
    ticketWorkNotesMock.postTicketWorkResultNote.mockRejectedValueOnce(new Error('note boom'));
    await expect(processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_rejected' })).resolves.toEqual({ released: false });
    expect(sentryMock.captureException).toHaveBeenCalledWith(expect.objectContaining({ message: 'note boom' }), undefined,
      expect.objectContaining({ op: 'aiAgents.ticketWorkNotes.result', intentId: 'intent-1' }));
  });

  it('#11965: a failing settlement is reported and never fails the job or skips the requester notification', async () => {
    dbState.selectActionIntentsResults.push([{ ...FOUR_EYES_INTENT, status: 'rejected' }]);
    settlementMock.settleApprovalParkedRunForIntent.mockRejectedValueOnce(new Error('settle boom'));
    await expect(processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_rejected' })).resolves.toEqual({ released: false });
    expect(sentryMock.captureException).toHaveBeenCalledWith(expect.objectContaining({ message: 'settle boom' }), undefined,
      expect.objectContaining({ op: 'aiAgents.approvalSettlement.release', intentId: 'intent-1' }));
  });

  it('dispatches intent_approved to releaseApprovedIntent', async () => {
    // #5205 W04 (#5209): releaseApprovedIntent's own pre-claim load needs a
    // row before the claim it exercises below is even attempted.
    dbState.selectActionIntentsResults.push([FOUR_EYES_INTENT]);
    intentServiceMock.transitionIntent.mockResolvedValueOnce(false); // exits immediately via double-delivery guard

    const result = await processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_approved' });

    expect(result).toEqual({ released: true });
    expect(intentServiceMock.transitionIntent).toHaveBeenCalledWith(
      'intent-1', 'approved', 'executing',
      expect.objectContaining({ executedAt: null, executionStartedAt: expect.any(Date) }),
      { requireNotExpired: 'release' },
    );
  });
});


// ---------------------------------------------------------------------------
// Agent-originated outcome notifications (wave 3b, Task 8)
// ---------------------------------------------------------------------------

describe('agent-originated outcome notifications', () => {
  const AGENT_INTENT = {
    id: 'intent-1',
    orgId: 'org-1',
    // Headless proposal: "the requester is watching" is false — there is no
    // requester at all.
    requestedByUserId: null,
    requestingAgentRunId: 'run-1',
    requestingClientLabel: 'Patch triage',
    targetSummary: 'run_script(deviceId=d-1)',
    status: 'rejected',
    // SUPERVISED on purpose: both the four_eyes-only early-out and the
    // no-human-requester guard would swallow this row if the agent branch
    // did not run before them.
    approvalScope: 'supervised',
  };
  // The partner baseline row lists only user-a; org-1's override added user-b,
  // so the run's immutable snapshot carries the merged union. Notifying from
  // AGENT_ROW.recipients would silently drop the recipient the ORG configured.
  const RUN_ROW = {
    id: 'run-1',
    agentId: 'agent-1',
    policySnapshot: { effective: { recipients: { userIds: ['user-a', 'user-b'], roleIds: [] } } },
  };
  const AGENT_ROW = { id: 'agent-1', orgId: 'org-1', partnerId: null, recipients: { userIds: ['user-a'] } };

  beforeEach(() => {
    vi.clearAllMocks();
    resetDbState();
  });

  it('notifies every validated recipient of a supervised agent intent', async () => {
    dbState.selectActionIntentsResults.push([AGENT_INTENT]);
    dbState.selectAgentRunsResults.push([RUN_ROW]);
    dbState.selectAgentsResults.push([AGENT_ROW]);
    recipientsMock.resolveRecipientUserIds.mockResolvedValueOnce(['user-a', 'user-b']);

    const result = await processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_rejected' });

    expect(result).toEqual({ released: false });
    // Live membership resolution, keyed on the INTENT's org (the tenant whose
    // data the notification describes), never the raw stored ids.
    expect(recipientsMock.resolveRecipientUserIds).toHaveBeenCalledWith(
      {
        orgId: AGENT_ROW.orgId,
        partnerId: AGENT_ROW.partnerId,
        // MERGED, from the run snapshot — not AGENT_ROW.recipients.
        recipients: { userIds: ['user-a', 'user-b'], roleIds: [] },
      },
      'org-1',
    );
    expect(notifyMock.createNotification).toHaveBeenCalledTimes(2);
    expect(notifyMock.createNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-a',
        orgId: 'org-1',
        type: 'ai',
        link: '/ai-agents/runs/run-1',
        title: 'Agent proposal denied',
        message: 'Patch triage: run_script(deviceId=d-1) was denied and will not run.',
        metadata: { intentId: 'intent-1', agentId: 'agent-1', agentRunId: 'run-1', status: 'rejected' },
        // Outcome-CLASS scoped: a later, materially different outcome must
        // not be suppressed by the earlier notification's dedupe row (#4465).
        dedupeKey: 'agent-intent-outcome:intent-1:rejected',
      }),
    );
    expect(notifyMock.createNotification).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-b' }),
    );
    // The run/agent load AND each cross-user insert must escape any ambient
    // context first — a bare system wrapper inside one is a passthrough.
    expect(vi.mocked(mockedRunOutside).mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  // #4798 review finding: cancelActionIntent explicitly permits an
  // approvals:decide holder to dismiss an agent-originated proposal with no
  // human requester (owner decision 2026-08-23, wave 3b) — the agent-
  // recipient fanout branch above must fire for a cancel exactly as it does
  // for a reject, and this is the only test in the file that drives
  // eventType: 'intent_cancelled' through it.
  it('notifies agent recipients on a cancelled agent-originated intent', async () => {
    dbState.selectActionIntentsResults.push([{ ...AGENT_INTENT, status: 'cancelled' }]);
    dbState.selectAgentRunsResults.push([RUN_ROW]);
    dbState.selectAgentsResults.push([AGENT_ROW]);
    recipientsMock.resolveRecipientUserIds.mockResolvedValueOnce(['user-a', 'user-b']);

    const result = await processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_cancelled' });

    expect(result).toEqual({ released: false });
    expect(notifyMock.createNotification).toHaveBeenCalledTimes(2);
    expect(notifyMock.createNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-a',
        title: 'Agent proposal cancelled',
        message: 'Patch triage: run_script(deviceId=d-1) was cancelled and will not run.',
        dedupeKey: 'agent-intent-outcome:intent-1:cancelled',
      }),
    );
  });

  it('derives agent copy from the re-read status, never the event type', async () => {
    // intent_approved arrives but the release did not run (lost CAS) and the
    // row now says failed — recipients must hear the truth, at high priority.
    intentServiceMock.transitionIntent.mockResolvedValueOnce(false);
    // #5205 W04 (#5209): releaseApprovedIntent's own pre-claim load consumes
    // the first row now, ahead of the outcome notifier's re-read below.
    dbState.selectActionIntentsResults.push([{ ...AGENT_INTENT, status: 'failed' }]);
    dbState.selectActionIntentsResults.push([{ ...AGENT_INTENT, status: 'failed' }]);
    dbState.selectAgentRunsResults.push([RUN_ROW]);
    dbState.selectAgentsResults.push([AGENT_ROW]);
    recipientsMock.resolveRecipientUserIds.mockResolvedValueOnce(['user-a']);

    await processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_approved' });

    const arg = notifyMock.createNotification.mock.calls[0]?.[0] as {
      title: string; message: string; priority: string; dedupeKey: string;
    };
    expect(arg.title).toBe('Agent action failed');
    expect(arg.message).not.toContain('is now running');
    expect(arg.priority).toBe('high');
    expect(arg.dedupeKey).toBe('agent-intent-outcome:intent-1:failed');
  });

  it('stays silent when the run is gone', async () => {
    dbState.selectActionIntentsResults.push([AGENT_INTENT]);
    dbState.selectAgentRunsResults.push([]);

    await processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_rejected' });

    expect(recipientsMock.resolveRecipientUserIds).not.toHaveBeenCalled();
    expect(notifyMock.createNotification).not.toHaveBeenCalled();
  });

  it('stays silent when the agent row is gone', async () => {
    dbState.selectActionIntentsResults.push([AGENT_INTENT]);
    dbState.selectAgentRunsResults.push([RUN_ROW]);
    dbState.selectAgentsResults.push([]);

    await processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_rejected' });

    expect(recipientsMock.resolveRecipientUserIds).not.toHaveBeenCalled();
    expect(notifyMock.createNotification).not.toHaveBeenCalled();
  });

  it('notifies nobody when live membership resolution returns empty', async () => {
    dbState.selectActionIntentsResults.push([AGENT_INTENT]);
    dbState.selectAgentRunsResults.push([RUN_ROW]);
    dbState.selectAgentsResults.push([AGENT_ROW]);
    recipientsMock.resolveRecipientUserIds.mockResolvedValueOnce([]);

    await processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_rejected' });

    expect(notifyMock.createNotification).not.toHaveBeenCalled();
  });

  it('a requester-less NON-agent intent (API-key sourced) stays on the silent path', async () => {
    dbState.selectActionIntentsResults.push([
      { ...FOUR_EYES_INTENT, status: 'rejected', requestedByUserId: null, requestingAgentRunId: null },
    ]);

    await processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_rejected' });

    expect(recipientsMock.resolveRecipientUserIds).not.toHaveBeenCalled();
    expect(notifyMock.createNotification).not.toHaveBeenCalled();
  });
});


// ---------------------------------------------------------------------------
// Outcome-notification dedupe identity (#4465)
// ---------------------------------------------------------------------------

/**
 * The bug: an autonomy intent gets TWO outbox rows (`intent_created` and
 * `intent_approved`, both written by `createActionIntent`), so
 * `releaseAndNotify` runs twice for one intent by design — the second is a
 * backstop for the first. `releaseApprovedIntent` is CAS-guarded, so the
 * duplicate release is a safe no-op; the notification's dedupe key is the
 * only thing that makes the duplicate NOTIFICATION a no-op too. Keying it on
 * the raw `status` broke that: the loser of the CAS reads `approved` while
 * the winner is still executing and the winner then reads `completed`, so the
 * two sends carry different keys and the requester's bell rings twice for one
 * outcome.
 *
 * These tests assert the property the requester actually experiences — how
 * many notification ROWS survive — so they model the real partial unique
 * index (`user_notifications_user_dedupe_key_uq` on `(user_id, dedupe_key)`
 * WHERE `dedupe_key IS NOT NULL`) rather than counting mock calls.
 */
describe('outcome notification dedupe identity (#4465)', () => {
  type NotificationRow = { userId: string; dedupeKey: string | null; title: string };

  /** Stands in for the partial unique index: a second insert on the same
   *  (user_id, dedupe_key) hits ON CONFLICT DO NOTHING and returns null. */
  function installNotificationStore(): NotificationRow[] {
    const rows: NotificationRow[] = [];
    notifyMock.createNotification.mockImplementation(async (input: Record<string, unknown>) => {
      const row: NotificationRow = {
        userId: input.userId as string,
        dedupeKey: (input.dedupeKey as string | null) ?? null,
        title: input.title as string,
      };
      if (row.dedupeKey !== null
        && rows.some((r) => r.userId === row.userId && r.dedupeKey === row.dedupeKey)) {
        return null;
      }
      rows.push(row);
      return `notif-${rows.length}`;
    });
    return rows;
  }

  /** One `intent_approved` delivery whose release loses the CAS (the
   *  duplicate-delivery case), observing the intent at `status`. */
  async function deliverApprovedObserving(status: string): Promise<void> {
    intentServiceMock.transitionIntent.mockResolvedValueOnce(false);
    // #5205 W04 (#5209): releaseApprovedIntent's own pre-claim load now reads
    // the intent BEFORE the claim, ahead of the outcome notifier's re-read
    // below — both queue off the same actionIntents SELECT mock, in call
    // order, so this needs two rows where one used to do.
    dbState.selectActionIntentsResults.push([{ ...FOUR_EYES_INTENT, status }]);
    dbState.selectActionIntentsResults.push([{ ...FOUR_EYES_INTENT, status }]);
    await processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_approved' });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    resetDbState();
  });

  afterEach(() => {
    // clearAllMocks does NOT drop implementations — restore the file default.
    notifyMock.createNotification.mockImplementation(async () => 'notif-1');
  });

  describe('requester path (four_eyes)', () => {
    it.each(['executing', 'completed'])('an action that waited is reported again once it is %s', async (second) => {
      const rows = installNotificationStore();

      // Paused after its approval, and paused again on the next attempt.
      await deliverApprovedObserving('approved');
      await deliverApprovedObserving('approved');
      await deliverApprovedObserving(second);

      expect(rows.map((row) => row.dedupeKey)).toEqual(['intent-outcome:intent-1:waiting', 'intent-outcome:intent-1:granted']);
    });

    it('two deliveries that observe executing then completed notify the requester exactly once', async () => {
      const rows = installNotificationStore();

      await deliverApprovedObserving('executing');
      await deliverApprovedObserving('completed');

      // Same outcome ("approved, and it ran") seen at two moments — one bell.
      expect(rows).toHaveLength(1);
      expect(notifyMock.createNotification).toHaveBeenCalledTimes(2);
      const keys = notifyMock.createNotification.mock.calls.map(
        (c) => (c[0] as { dedupeKey: string }).dedupeKey,
      );
      expect(new Set(keys).size).toBe(1);
      expect(keys[0]).toBe('intent-outcome:intent-1:granted');
    });

    it('a genuinely different second outcome (approved -> failed) still notifies once each', async () => {
      const rows = installNotificationStore();

      await deliverApprovedObserving('approved');
      await deliverApprovedObserving('failed');

      expect(rows).toHaveLength(2);
      expect(rows[0]!.title).toBe('Approval granted');
      expect(rows[1]!.title).toBe('Action failed');
      expect(rows[1]!.dedupeKey).toBe('intent-outcome:intent-1:failed');
    });

    it('repeating the SAME terminal outcome notifies once', async () => {
      const rows = installNotificationStore();

      await deliverApprovedObserving('failed');
      await deliverApprovedObserving('failed');

      expect(rows).toHaveLength(1);
    });

    it.each([
      ['approved', 'intent-outcome:intent-1:waiting'],
      ['executing', 'intent-outcome:intent-1:granted'],
      ['completed', 'intent-outcome:intent-1:granted'],
      ['failed', 'intent-outcome:intent-1:failed'],
      ['rejected', 'intent-outcome:intent-1:rejected'],
      ['cancelled', 'intent-outcome:intent-1:cancelled'],
      ['expired', 'intent-outcome:intent-1:expired'],
      ['pending_approval', 'intent-outcome:intent-1:update'],
      // Runtime fallback for a value the DB holds that ActionIntentStatus does
      // not (drift, or a rollback across a status-adding deploy). The Record in
      // the worker is exhaustive, so a REAL new status is a compile error there
      // rather than a silent arrival here.
      ['some_status_added_later', 'intent-outcome:intent-1:update'],
    ])('status %s keys the notification as %s', async (status, expected) => {
      await deliverApprovedObserving(status);

      const arg = notifyMock.createNotification.mock.calls[0]?.[0] as { dedupeKey: string };
      expect(arg.dedupeKey).toBe(expected);
    });
  });

  // The literal shape reported in #4465: an autonomy intent carries BOTH
  // outbox rows, so these two deliveries are the pair that used to double-ring.
  describe('the ticket_autonomy delivery pair (the reported shape)', () => {
    /** `intent_created` on a ticket_autonomy row routes straight to
     *  releaseAndNotify — it first reads decidedVia, THEN the intent. */
    async function deliverCreatedObserving(status: string): Promise<void> {
      intentServiceMock.transitionIntent.mockResolvedValueOnce(false);
      dbState.selectActionIntentsResults.push([{ decidedVia: 'ticket_autonomy' }]);
      // #5205 W04 (#5209): releaseApprovedIntent's own pre-claim load is a
      // SECOND read, between the decidedVia lookup above and the outcome
      // notifier's re-read below — three rows off the same mock now, in call
      // order, where two used to do.
      dbState.selectActionIntentsResults.push([{ ...FOUR_EYES_INTENT, status }]);
      dbState.selectActionIntentsResults.push([{ ...FOUR_EYES_INTENT, status }]);
      await processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_created' });
    }

    it('intent_created then intent_approved across a status advance notifies once', async () => {
      const rows = installNotificationStore();

      // The created-row recovery wins the race and starts executing...
      await deliverCreatedObserving('executing');
      // ...and the sibling approved row lands after it settled.
      await deliverApprovedObserving('completed');

      expect(rows).toHaveLength(1);
      expect(rows[0]!.dedupeKey).toBe('intent-outcome:intent-1:granted');
    });

    it('the same pair still delivers the correction when the release actually failed', async () => {
      const rows = installNotificationStore();

      await deliverCreatedObserving('approved');
      await deliverApprovedObserving('failed');

      expect(rows).toHaveLength(2);
      expect(rows[1]!.title).toBe('Action failed');
    });
  });

  describe('across DIFFERENT event types', () => {
    it('an intent_approved and an intent_expired observing the same status notify once', async () => {
      const rows = installNotificationStore();

      await deliverApprovedObserving('expired');
      dbState.selectActionIntentsResults.push([{ ...FOUR_EYES_INTENT, status: 'expired' }]);
      await processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_expired' });

      // The key is keyed off the observed STATUS, never the event that
      // carried it, so two event types reporting one outcome stay one bell.
      expect(rows).toHaveLength(1);
      expect(rows[0]!.dedupeKey).toBe('intent-outcome:intent-1:expired');
    });

    it('a granted bell followed by an intent_rejected delivery still corrects the record', async () => {
      const rows = installNotificationStore();

      await deliverApprovedObserving('approved');
      dbState.selectActionIntentsResults.push([{ ...FOUR_EYES_INTENT, status: 'rejected' }]);
      await processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_rejected' });

      expect(rows).toHaveLength(2);
      expect(rows[1]!.dedupeKey).toBe('intent-outcome:intent-1:rejected');
    });

    // #4798 — the reported gap: a requester told "approved and is now
    // running" was never told a later cancel happened, because
    // cancelActionIntent wrote no outbox row at all. Now it does, and this is
    // exactly one "cancelled" notification landing after the "running" one.
    it('a granted bell followed by an intent_cancelled delivery still corrects the record', async () => {
      const rows = installNotificationStore();

      await deliverApprovedObserving('approved');
      dbState.selectActionIntentsResults.push([{ ...FOUR_EYES_INTENT, status: 'cancelled' }]);
      await processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_cancelled' });

      expect(rows).toHaveLength(2);
      expect(rows[0]!.dedupeKey).toBe('intent-outcome:intent-1:waiting');
      expect(rows[1]!.dedupeKey).toBe('intent-outcome:intent-1:cancelled');
      expect(rows[1]!.title).toBe('Request cancelled');
    });
  });

  it('collapses only the KEY — metadata still carries the raw status', async () => {
    // The class exists for dedupe identity. Anything reading the row (the
    // bell UI, support) must still see which status was actually observed.
    await deliverApprovedObserving('completed');

    const arg = notifyMock.createNotification.mock.calls[0]?.[0] as {
      dedupeKey: string; metadata: { status: string };
    };
    expect(arg.dedupeKey).toBe('intent-outcome:intent-1:granted');
    expect(arg.metadata.status).toBe('completed');
  });

  describe('agent-originated path', () => {
    const AGENT_INTENT_4465 = {
      id: 'intent-1',
      orgId: 'org-1',
      requestedByUserId: null,
      requestingAgentRunId: 'run-1',
      requestingClientLabel: 'Patch triage',
      targetSummary: 'run_script(deviceId=d-1)',
      status: 'approved',
      approvalScope: 'supervised',
    };
    const RUN_ROW_4465 = {
      id: 'run-1',
      agentId: 'agent-1',
      policySnapshot: { effective: { recipients: { userIds: ['user-a'], roleIds: [] } } },
    };
    const AGENT_ROW_4465 = { id: 'agent-1', orgId: 'org-1', partnerId: null, recipients: { userIds: ['user-a'] } };

    async function deliverAgentApprovedObserving(status: string): Promise<void> {
      intentServiceMock.transitionIntent.mockResolvedValueOnce(false);
      // #5205 W04 (#5209): releaseApprovedIntent's own pre-claim load is a
      // second read ahead of the outcome notifier's re-read (same reasoning
      // as deliverApprovedObserving above).
      dbState.selectActionIntentsResults.push([{ ...AGENT_INTENT_4465, status }]);
      dbState.selectActionIntentsResults.push([{ ...AGENT_INTENT_4465, status }]);
      dbState.selectAgentRunsResults.push([RUN_ROW_4465]);
      dbState.selectAgentsResults.push([AGENT_ROW_4465]);
      recipientsMock.resolveRecipientUserIds.mockResolvedValueOnce(['user-a']);
      await processIntentReleaseJob({ intentId: 'intent-1', eventType: 'intent_approved' });
    }

    it('two deliveries across a status advance notify each recipient exactly once', async () => {
      const rows = installNotificationStore();

      await deliverAgentApprovedObserving('executing');
      await deliverAgentApprovedObserving('completed');

      expect(rows).toHaveLength(1);
      expect(rows[0]!.dedupeKey).toBe('agent-intent-outcome:intent-1:granted');
    });

    it('a genuinely different second outcome (approved -> failed) still notifies once each', async () => {
      const rows = installNotificationStore();

      await deliverAgentApprovedObserving('approved');
      await deliverAgentApprovedObserving('failed');

      expect(rows).toHaveLength(2);
      expect(rows[1]!.dedupeKey).toBe('agent-intent-outcome:intent-1:failed');
      expect(rows[1]!.title).toBe('Agent action failed');
    });
  });
});

// AI script authoring W04 (#5612), spec §4.6 invariant 11: the restore
// checkpoint is a RELEASE precondition, taken after the digest recompute and
// before the effect.
describe('script lane checkpoint precondition (#5612 W04)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetDbState();
    resetGoogleSecretActions();
    googleHeadlessMock.isHeadlessGoogleTool.mockReturnValue(false);
    m365HeadlessMock.isHeadlessM365Tool.mockReturnValue(false);
    effectDigestMock.computeEffectDigestForRelease.mockResolvedValue({ digest: null });
  });

  it('runs the gate after revalidation and BEFORE executeTool, and proceeds when it holds', async () => {
    const intent = baseIntent({ decidedVia: 'script_reviewer' });
    primeThroughRevalidation(intent);
    laneCheckpointMock.ensureLaneCheckpointBeforeRelease.mockResolvedValueOnce({ ok: true, checkpointRef: '42' });
    aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> completed

    await releaseApprovedIntent(intent.id);

    expect(laneCheckpointMock.ensureLaneCheckpointBeforeRelease).toHaveBeenCalledWith(intent);
    expect(aiToolsMock.executeTool).toHaveBeenCalledTimes(1);
    // #5645: the release hands the handler the intent's DECISION RECORD so the
    // execution row's approval_method can be derived from it (§4.1 / §4.6) —
    // a reviewer-decided lane intent must read as unattended_reviewer_gated.
    const laneCall = aiToolsMock.executeTool.mock.calls[0]! as unknown as unknown[];
    expect((laneCall[3] as { context: ToolExecutionContext }).context.releaseDecision)
      .toEqual({ approvalScope: intent.approvalScope, decidedVia: 'script_reviewer' });
    const checkpointOrder = laneCheckpointMock.ensureLaneCheckpointBeforeRelease.mock.invocationCallOrder[0]!;
    const executeOrder = aiToolsMock.executeTool.mock.invocationCallOrder[0]!;
    expect(checkpointOrder).toBeLessThan(executeOrder);
  });

  it('fails the intent checkpoint_unavailable WITHOUT executing when the checkpoint cannot be taken', async () => {
    const intent = baseIntent({ decidedVia: 'script_reviewer' });
    primeThroughRevalidation(intent);
    laneCheckpointMock.ensureLaneCheckpointBeforeRelease.mockResolvedValueOnce({ ok: false, reason: 'checkpoint_failed' } as never);
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> failed

    await releaseApprovedIntent(intent.id);

    expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
    expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
      intent.id,
      'executing',
      'failed',
      expect.objectContaining({ errorCode: 'checkpoint_unavailable' }),
    );
    expect(auditMock.writeAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        result: 'failure',
        details: expect.objectContaining({ errorCode: 'checkpoint_unavailable', reason: 'checkpoint_failed' }),
      }),
    );
  });
});

// #4156 — action-intents jobs now carry attempts + exponential backoff, and
// BullMQ emits `failed` on EVERY attempt (worker.js handleFailed emits after
// each moveToFailed, retried or not). The expected, self-healing transient —
// PolicyDecisionTransientError, rethrown precisely so BullMQ redelivers — must
// reach Sentry once, when the job gives up, not once per attempt per listener.
describe('BullMQ retry failure reporting (#4156)', () => {
  type FailedHandler = (job: unknown, err: Error) => void;

  let failedHandlers: FailedHandler[];
  let processor: (job: unknown) => Promise<unknown>;

  const makeJob = (attemptsMade: number) => ({
    id: 'intent-intent_created-intent-1',
    name: 'intent_created',
    data: { intentId: 'intent-1', eventType: 'intent_created' },
    opts: { attempts: 5 },
    attemptsMade,
  });

  beforeEach(async () => {
    await shutdownIntentReleaseWorker();
    vi.clearAllMocks();
    await initializeIntentReleaseWorker();
    const WorkerMock = Worker as unknown as Mock;
    const instance = WorkerMock.mock.results.at(-1)!.value as { on: Mock };
    failedHandlers = instance.on.mock.calls
      .filter(([event]) => event === 'failed')
      .map(([, handler]) => handler as FailedHandler);
    processor = WorkerMock.mock.calls.at(-1)![1] as typeof processor;
  });

  afterEach(async () => {
    await shutdownIntentReleaseWorker();
  });

  const fireFailed = (job: unknown, err: Error) => {
    for (const handler of failedHandlers) handler(job, err);
  };

  it('classifies only PolicyDecisionTransientError as report-when-exhausted', () => {
    const transient = new PolicyDecisionTransientError('intent-1', new Error('connection terminated'));
    expect(classifyIntentReleaseFailure(undefined, transient)).toEqual(
      expect.objectContaining({ reportOnlyWhenExhausted: true, level: 'error' }),
    );
    // A genuine fault (e.g. a throw after the release claim, whose retry
    // no-ops) must keep the default every-attempt report or it would vanish.
    expect(classifyIntentReleaseFailure(undefined, new Error('boom'))).toBeNull();
  });

  it('an intermediate transient attempt reaches Sentry zero times; the exhausting attempt exactly once', () => {
    const transient = new PolicyDecisionTransientError('intent-1', new Error('connection terminated'));

    fireFailed(makeJob(1), transient); // attemptsMade is already incremented when `failed` fires
    expect(sentryMock.captureException).not.toHaveBeenCalled();

    fireFailed(makeJob(5), transient);
    expect(sentryMock.captureException).toHaveBeenCalledTimes(1);
  });

  it('a genuine (unclassified) failure is still reported on its attempt — exactly once, not once per listener', () => {
    fireFailed(makeJob(1), new Error('boom'));
    expect(sentryMock.captureException).toHaveBeenCalledTimes(1);
  });

  it("the processor rethrows without capturing — reporting is the failed listener's job", async () => {
    const transient = new PolicyDecisionTransientError('intent-1', new Error('connection terminated'));
    policyDecideMock.attemptPolicyDecision.mockRejectedValueOnce(transient);

    await expect(processor(makeJob(0))).rejects.toBe(transient);
    expect(sentryMock.captureException).not.toHaveBeenCalled();
  });
});

describe('releaseApprovedIntent — a Wisp restart claim whose refusal write loses (#12956 W02 review)', () => {
  const restartIntent = () => baseIntent({
    status: 'approved',
    actionName: 'manage_services',
    arguments: { deviceId: 'device-1', action: 'restart', serviceName: 'Spooler' },
    targetSummary: 'manage_services(deviceId=device-1, action=restart, serviceName=Spooler)',
    triggerKind: 'wisp_assessment',
    wispOpKey: 'manage_services:restart',
    scopeDeviceId: 'device-1',
  } as Partial<ActionIntent>);

  beforeEach(() => {
    vi.clearAllMocks();
    resetDbState();
    serviceChecksMock.readNewestServiceSample.mockResolvedValue(null);
  });

  it('throws, so the claim transaction rolls back, instead of committing a claim with nothing sent', async () => {
    const intent = restartIntent();
    dbState.selectActionIntentsResults.push([intent]);
    dbState.selectApprovalRequestsResults.push([
      { id: 'approval-1', status: 'approved', boundArgumentDigest: intent.argumentDigest },
    ]);
    intentServiceMock.transitionIntent
      .mockResolvedValueOnce(true) // approved -> executing (the claim)
      .mockResolvedValueOnce(false); // executing -> failed (the refusal) loses

    await expect(releaseApprovedIntent(intent.id)).rejects.toThrow(/refusal/);

    expect(intentServiceMock.transitionIntent).toHaveBeenNthCalledWith(
      1, intent.id, 'approved', 'executing', expect.anything(), { requireNotExpired: 'release' },
    );
    expect(intentServiceMock.transitionIntent).toHaveBeenNthCalledWith(
      2, intent.id, 'executing', 'failed', expect.objectContaining({ errorCode: 'wisp_service_unconfirmed', wispDispatch: 'not_dispatched' }),
    );
    expect(serviceChecksMock.readNewestServiceSample).toHaveBeenCalledTimes(1);
    expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
    expect(auditMock.writeAuditEvent).not.toHaveBeenCalled();
  });

  it('control: a refusal that wins reports the refusal and does not throw', async () => {
    const intent = restartIntent();
    dbState.selectActionIntentsResults.push([intent]);
    dbState.selectApprovalRequestsResults.push([
      { id: 'approval-1', status: 'approved', boundArgumentDigest: intent.argumentDigest },
    ]);
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true).mockResolvedValueOnce(true);

    await releaseApprovedIntent(intent.id);

    expect(intentServiceMock.transitionIntent).toHaveBeenCalledTimes(2);
    expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
  });
});

describe('releaseApprovedIntent — Wisp delegation ceiling at durable release (W04a)', () => {
  const SESSION = '55555555-5555-4555-8555-555555555555';
  const wispIntent = () => baseIntent({ aiOriginKind: 'ai_assistant', aiOriginSessionId: SESSION } as Partial<ActionIntent>);

  beforeEach(() => {
    vi.clearAllMocks();
    resetDbState();
    resetGoogleSecretActions();
    googleHeadlessMock.isHeadlessGoogleTool.mockReturnValue(false);
    m365HeadlessMock.isHeadlessM365Tool.mockReturnValue(false);
    effectDigestMock.computeEffectDigestForRelease.mockResolvedValue({ digest: null });
    wispReleaseMock.checkWispCeilingForRelease.mockImplementation(async (_intent: unknown, auth: unknown) => ({ ok: true as const, auth }));
  });

  it.each([
    ['wisp_ceiling_refused', 'permission'],
    ['wisp_grant_inactive', 'inactive'],
    ['wisp_gate_unavailable', 'unavailable'],
  ])('a %s refusal: the tool never runs and the intent is FAILED (never paused) with that code', async (errorCode, wispRefusal) => {
    const intent = wispIntent();
    primeThroughRevalidation(intent);
    wispReleaseMock.checkWispCeilingForRelease.mockResolvedValueOnce({ ok: false, errorCode, details: { wispRefusal } });
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> failed

    await releaseApprovedIntent(intent.id);

    expect(wispReleaseMock.checkWispCeilingForRelease).toHaveBeenCalledWith(intent, fakeAuth);
    expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
    expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
      intent.id, 'executing', 'failed', expect.objectContaining({ errorCode }),
    );
    expect(intentServiceMock.transitionIntent).not.toHaveBeenCalledWith(intent.id, 'executing', 'approved', expect.anything());
    expect(auditMock.writeAuditEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'action_intent.executed',
        result: 'failure',
        details: expect.objectContaining({ errorCode, wispRefusal }),
      }),
    );
  });

  it('a passing Wisp intent executes under the ceiling-narrowed auth the check returns, not the raw rebuilt one', async () => {
    const intent = wispIntent();
    primeThroughRevalidation(intent);
    const narrowed = { ...fakeAuth, accessibleOrgIds: ['org-1'], wispGrant: { grantId: 'g-1', grantRevisionId: 'r-1', sessionId: SESSION } };
    wispReleaseMock.checkWispCeilingForRelease.mockResolvedValueOnce({ ok: true, auth: narrowed });
    aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> completed

    await releaseApprovedIntent(intent.id);

    expect(aiToolsMock.executeTool).toHaveBeenCalledWith(intent.actionName, intent.arguments, narrowed, expect.anything());
    expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(intent.id, 'executing', 'completed', expect.anything());
  });

  it('an intent with no chat-session origin never consults the Wisp check', async () => {
    const intent = baseIntent();
    primeThroughRevalidation(intent);
    aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true);

    await releaseApprovedIntent(intent.id);

    expect(wispReleaseMock.checkWispCeilingForRelease).not.toHaveBeenCalled();
    expect(aiToolsMock.executeTool).toHaveBeenCalledWith(intent.actionName, intent.arguments, fakeAuth, expect.anything());
  });
});

// ============================================================================
// Tool catalog W04 (#5219), plan Task A5 — flow-origin releases.
//
// A flow intent takes the flow-aware dispatch claim (never the plain CAS),
// revalidates through the structural flow branch (real
// revalidateApprovedIntentForRelease; only its flow-authority collaborator is
// mocked), executes under the run's flow principal INSIDE the run's
// flowExecutionContext frame, and never notifies a requester — the run
// timeline is the outcome surface.
// ============================================================================
const { flowClaimMock, flowAuthorityMock } = vi.hoisted(() => ({
  flowClaimMock: { claimFlowLinkedIntentForDispatch: vi.fn() },
  flowAuthorityMock: { checkFlowReleaseAuthority: vi.fn() },
}));
vi.mock('../services/flows/intentClaim', () => flowClaimMock);
vi.mock('../services/flows/releaseAuthority', () => flowAuthorityMock);
const { flowBuiltinReleaseMock } = vi.hoisted(() => ({
  flowBuiltinReleaseMock: { executeReleasedFlowBuiltin: vi.fn() },
}));
vi.mock('../services/flows/builtins/release', () => ({
  executeReleasedFlowBuiltin: flowBuiltinReleaseMock.executeReleasedFlowBuiltin,
  FlowBuiltinNotRunError: class FlowBuiltinNotRunError extends Error {},
}));

describe('releaseApprovedIntent — flow-origin intents (#5219)', () => {
  const RUN_ID = '77777777-7777-4777-8777-777777777777';
  const FLOW_ID = '66666666-6666-4666-8666-666666666666';
  const flowAuth = {
    principal: { kind: 'flow', flowId: FLOW_ID, runId: RUN_ID },
    aiOrigin: { kind: 'flow', flowRunId: RUN_ID },
    user: { id: FLOW_ID, email: `flow+${FLOW_ID}@breeze.internal`, name: 'Disk cleanup', isPlatformAdmin: false },
    token: null,
    partnerId: 'partner-1',
    orgId: 'org-1',
    scope: 'organization' as const,
    accessibleOrgIds: ['org-1'],
    orgCondition: () => undefined,
    canAccessOrg: (id: string) => id === 'org-1',
  };

  function flowIntent(overrides: Partial<ActionIntent> = {}): ActionIntent {
    return baseIntent({
      requestedByUserId: null,
      requestingFlowRunId: RUN_ID,
      originPrincipalKind: 'flow',
      originPrincipalId: FLOW_ID,
      source: 'flow',
      approvalScope: 'supervised',
      ...overrides,
    } as Partial<ActionIntent>);
  }

  function primeFlow(intent: ActionIntent, claim: unknown = { claimed: true, runId: RUN_ID, chainDepth: 2 }) {
    dbState.selectActionIntentsResults.push([intent]);
    dbState.selectApprovalRequestsResults.push([
      { id: 'approval-1', status: 'approved', boundArgumentDigest: intent.argumentDigest },
    ]);
    flowClaimMock.claimFlowLinkedIntentForDispatch.mockResolvedValueOnce(claim);
    flowAuthorityMock.checkFlowReleaseAuthority.mockResolvedValue({ ok: true, auth: flowAuth });
    aiToolsMock.getToolTier.mockReturnValue(intent.riskTier);
    tenantStatusMock.getActiveOrgTenant.mockResolvedValueOnce({ orgId: intent.orgId, partnerId: 'partner-1' });
    toolTimeoutsMock.getToolTimeout.mockReturnValue(60_000);
  }

  beforeEach(() => {
    vi.clearAllMocks();
    resetDbState();
    resetGoogleSecretActions();
    googleHeadlessMock.isHeadlessGoogleTool.mockReturnValue(false);
    m365HeadlessMock.isHeadlessM365Tool.mockReturnValue(false);
    effectDigestMock.computeEffectDigestForRelease.mockResolvedValue({ digest: null });
    flowAuthorityMock.checkFlowReleaseAuthority.mockReset();
    flowClaimMock.claimFlowLinkedIntentForDispatch.mockReset();
    intentServiceMock.transitionIntent.mockReset();
    aiToolsMock.executeTool.mockReset();
  });

  it('goes through the flow claim, executes with the flow principal auth inside the run frame, and never checks user RBAC', async () => {
    const intent = flowIntent();
    primeFlow(intent);
    let frameDuringExecute: unknown;
    const { currentFlowExecutionFrame } = await import('../services/flows/flowExecutionContext');
    aiToolsMock.executeTool.mockImplementationOnce(async () => {
      frameDuringExecute = currentFlowExecutionFrame();
      return JSON.stringify({ ok: true });
    });
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> completed

    await releaseApprovedIntent(intent.id);

    expect(flowClaimMock.claimFlowLinkedIntentForDispatch).toHaveBeenCalledWith(intent.id);
    // The plain approved -> executing CAS is NOT taken for a flow intent.
    expect(intentServiceMock.transitionIntent).not.toHaveBeenCalledWith(
      intent.id, 'approved', 'executing', expect.anything(), expect.anything(),
    );
    expect(dispatchClaimMock.claimTaskLinkedIntentForDispatch).not.toHaveBeenCalled();
    expect(aiGuardrailsMock.checkToolPermission).not.toHaveBeenCalled();
    expect(actorContextMock.buildAuthContextForIntent).not.toHaveBeenCalled();
    expect(aiToolsMock.executeTool).toHaveBeenCalledWith(intent.actionName, intent.arguments, flowAuth, expect.anything());
    expect(frameDuringExecute).toEqual({ runId: RUN_ID, chainDepth: 2 });
    expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
      intent.id, 'executing', 'completed', expect.objectContaining({ executedAt: expect.any(Date) }),
    );
  });

  // aiDispatch.requireAiOrigin (the device-dispatch gate) reads exactly
  // `auth.aiOrigin` and throws MissingAiOriginError without it; the flow
  // principal passing it is pinned in flowAuthContext.test.ts. Here: the auth
  // the RELEASE hands the tool carries it.
  it('released flow run_script reaches aiDispatch with aiOrigin kind flow', async () => {
    const intent = flowIntent();
    primeFlow(intent);
    let origin: unknown;
    aiToolsMock.executeTool.mockImplementationOnce(async (_name: string, _args: unknown, auth: { aiOrigin?: unknown }) => {
      if (!auth.aiOrigin) throw new Error('MissingAiOriginError');
      origin = auth.aiOrigin;
      return JSON.stringify({ ok: true });
    });
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true);

    await releaseApprovedIntent(intent.id);

    expect(origin).toEqual({ kind: 'flow', flowRunId: RUN_ID });
  });

  it('a tenant-tool flow release passes actor { kind: flow, id: runId }', async () => {
    const TOOL_ID = 'aaaaaaaa-1111-4111-8111-111111111111';
    const descriptor = { id: TOOL_ID, qualifiedName: 'acme__restart' };
    const args = { name: 'svc' };
    const intent = flowIntent({
      actionName: 'acme__restart',
      arguments: args,
      argumentDigest: computeArgumentDigest(canonicalizeArguments(args)),
      toolSourceToolId: TOOL_ID,
      toolRevision: 'rev-7',
    } as Partial<ActionIntent>);
    primeFlow(intent);
    aiToolsMock.getToolTier.mockReturnValue(undefined);
    aiToolsMock.requiresLiveSession.mockReturnValue(false);
    toolSourcesMock.loadTenantToolBindingState.mockResolvedValue({
      tool: { id: TOOL_ID, enabled: true, removedAt: null, revision: 'rev-7', tier: 3 },
      source: { id: 'src-1', status: 'active' },
    });
    toolSourcesMock.loadTenantToolForExecution.mockResolvedValue({ descriptor, source: {} });
    toolSourcesMock.executeTenantToolDetailed.mockResolvedValueOnce({ isError: false, text: JSON.stringify({ ok: 1 }) });
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true);

    await releaseApprovedIntent(intent.id);

    expect(toolSourcesMock.executeTenantToolDetailed).toHaveBeenCalledWith(
      descriptor, args, flowAuth, { surface: 'flow', orgId: intent.orgId, actor: { kind: 'flow', id: RUN_ID } },
    );
    expect(aiGuardrailsMock.checkPermissionRequirements).not.toHaveBeenCalled();
  });

  it('a terminal transition publishes the terminal outbox once, carrying the run id (the run wake)', async () => {
    const intent = flowIntent();
    primeFlow(intent);
    aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true);
    const { publishIntentTerminalOutbox } = await import('../services/aiOperator/taskOutbox');

    await releaseApprovedIntent(intent.id);

    expect(publishIntentTerminalOutbox).toHaveBeenCalledTimes(1);
    expect(vi.mocked(publishIntentTerminalOutbox).mock.calls[0]![1]).toMatchObject({
      id: intent.id, orgId: intent.orgId, requestingFlowRunId: RUN_ID,
    });
  });

  it('lost_race returns without writing anything', async () => {
    const intent = flowIntent();
    primeFlow(intent, { claimed: false, reason: 'lost_race' });

    await releaseApprovedIntent(intent.id);

    expect(intentServiceMock.transitionIntent).not.toHaveBeenCalled();
    expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
    expect(flowAuthorityMock.checkFlowReleaseAuthority).not.toHaveBeenCalled();
  });

  it.each(['run_terminal', 'run_not_waiting', 'flow_not_enabled', 'publication_moved', 'tool_revision_changed', 'approval_scope_changed', 'delegator_inactive', 'run_cancel_requested'])(
    'a %s refusal (the claim already wrote its outcome) executes nothing and writes nothing more',
    async (reason) => {
      const intent = flowIntent();
      primeFlow(intent, { claimed: false, reason });
      await releaseApprovedIntent(intent.id);
      expect(intentServiceMock.transitionIntent).not.toHaveBeenCalled();
      expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
    },
  );

  it('run_leased throws a retryable error so BullMQ redelivers the release (nothing written)', async () => {
    const intent = flowIntent();
    primeFlow(intent, { claimed: false, reason: 'run_leased' });
    await expect(releaseApprovedIntent(intent.id)).rejects.toThrow(/flow run .* is leased/);
    expect(intentServiceMock.transitionIntent).not.toHaveBeenCalled();
    expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
  });

  it('notifyRequesterOfOutcome is a no-op for a flow intent (approve and every terminal event)', async () => {
    const intent = flowIntent();
    primeFlow(intent);
    aiToolsMock.executeTool.mockResolvedValueOnce(JSON.stringify({ ok: true }));
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true);
    // The notifier re-reads the intent.
    dbState.selectActionIntentsResults.push([{ ...intent, status: 'completed' }]);

    await processIntentReleaseJob({ intentId: intent.id, eventType: 'intent_approved' });

    for (const eventType of ['intent_rejected', 'intent_expired', 'intent_cancelled'] as const) {
      dbState.selectActionIntentsResults.push([{ ...intent, status: eventType.replace('intent_', '') }]);
      await processIntentReleaseJob({ intentId: intent.id, eventType });
    }

    expect(notifyMock.createNotification).not.toHaveBeenCalled();
    expect(recipientsMock.resolveRecipientUserIds).not.toHaveBeenCalled();
  });

  // W5 PR B (#5220, Decision 12): an approved Tier-3 built-in step (an
  // http_request write) is executed by the flow branch through
  // executeFlowBuiltin — built-ins are not registered tools.
  describe('built-in flow steps (#5220)', () => {
    const POST_ARGS = { method: 'POST', url: 'https://api.example.com/tickets', body: { title: 'x' } };
    const builtinIntent = () => flowIntent({
      actionName: 'http_request',
      arguments: POST_ARGS,
      argumentDigest: computeArgumentDigest(canonicalizeArguments(POST_ARGS)),
      riskTier: 3,
    } as Partial<ActionIntent>);

    beforeEach(() => {
      flowBuiltinReleaseMock.executeReleasedFlowBuiltin.mockReset();
    });

    it('tier-3 http_request releases through executeFlowBuiltin inside the run frame (executeTool is never called)', async () => {
      const intent = builtinIntent();
      primeFlow(intent);
      // A built-in is not in the core registry: the tier check must not need it.
      aiToolsMock.getToolTier.mockReturnValue(undefined);
      let frame: unknown;
      const { currentFlowExecutionFrame } = await import('../services/flows/flowExecutionContext');
      flowBuiltinReleaseMock.executeReleasedFlowBuiltin.mockImplementationOnce(async () => {
        frame = currentFlowExecutionFrame();
        return JSON.stringify({ status: 201, headers: {}, body: { id: 7 } });
      });
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true);

      await releaseApprovedIntent(intent.id);

      expect(flowBuiltinReleaseMock.executeReleasedFlowBuiltin).toHaveBeenCalledWith(intent, flowAuth, undefined);
      expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
      expect(frame).toEqual({ runId: RUN_ID, chainDepth: 2 });
      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
        intent.id, 'executing', 'completed', expect.objectContaining({ result: { status: 201, headers: {}, body: { id: 7 } } }),
      );
    });

    it('a built-in that answered with a failure is a failed release (tool_returned_error), result kept', async () => {
      const intent = builtinIntent();
      primeFlow(intent);
      aiToolsMock.getToolTier.mockReturnValue(undefined);
      flowBuiltinReleaseMock.executeReleasedFlowBuiltin.mockResolvedValueOnce(
        JSON.stringify({ error: 'The server answered 500.', flowStepError: { code: 'http_status', policy: false } }),
      );
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true);

      await releaseApprovedIntent(intent.id);

      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
        intent.id, 'executing', 'failed', expect.objectContaining({ errorCode: 'tool_returned_error' }),
      );
    });

    it('a built-in that may have taken effect (throws) fails execution_error with executedAt set', async () => {
      const intent = builtinIntent();
      primeFlow(intent);
      aiToolsMock.getToolTier.mockReturnValue(undefined);
      flowBuiltinReleaseMock.executeReleasedFlowBuiltin.mockRejectedValueOnce(new Error('request timed out after it was sent'));
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true);

      await releaseApprovedIntent(intent.id);

      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
        intent.id, 'executing', 'failed', expect.objectContaining({ errorCode: 'execution_error', executedAt: expect.any(Date) }),
      );
      expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
    });

    it('a built-in refused before it ran (step gone) is a clean failure, never executed', async () => {
      const intent = builtinIntent();
      primeFlow(intent);
      aiToolsMock.getToolTier.mockReturnValue(undefined);
      const { FlowBuiltinNotRunError } = await import('../services/flows/builtins/release');
      flowBuiltinReleaseMock.executeReleasedFlowBuiltin.mockRejectedValueOnce(new FlowBuiltinNotRunError('the parked built-in step no longer exists'));
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true);

      await releaseApprovedIntent(intent.id);

      const last = intentServiceMock.transitionIntent.mock.calls.at(-1)!;
      expect(last.slice(0, 3)).toEqual([intent.id, 'executing', 'failed']);
      expect(last[3]).toMatchObject({ errorCode: 'flow_builtin_not_run' });
      expect((last[3] as { executedAt?: unknown }).executedAt ?? null).toBeNull();
    });

    it('a built-in intent whose arguments now classify above its tier is tier_escalated and never executes', async () => {
      const intent = builtinIntent();
      primeFlow({ ...intent, riskTier: 2 } as ActionIntent);
      aiToolsMock.getToolTier.mockReturnValue(undefined);
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true);

      await releaseApprovedIntent(intent.id);

      expect(flowBuiltinReleaseMock.executeReleasedFlowBuiltin).not.toHaveBeenCalled();
      expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
        intent.id, 'executing', 'failed', expect.objectContaining({ errorCode: 'tier_escalated' }),
      );
    });

    // W6 (#5221, Decision 5): the worker's digest recompute read the script
    // for the FROZEN device list; that verified observation is what the
    // fleet built-in dispatches from (W05 dropped it at this call).
    it('parked release dispatches the frozen list: the verified snapshot reaches the built-in', async () => {
      const FROZEN = { scriptId: '33333333-3333-4333-8333-333333333333', whenOffline: 'queue', deviceIds: ['aaaaaaaa-0000-4000-8000-000000000001'] };
      const intent = flowIntent({
        actionName: 'run_script_on_targets',
        arguments: FROZEN,
        argumentDigest: computeArgumentDigest(canonicalizeArguments(FROZEN)),
        riskTier: 3,
        effectDigest: 'a'.repeat(64),
      } as Partial<ActionIntent>);
      primeFlow(intent);
      aiToolsMock.getToolTier.mockReturnValue(undefined);
      const context = { verifiedRunScript: { scriptRow: { id: FROZEN.scriptId }, snapshot: { script: { id: FROZEN.scriptId } }, scope: {} } };
      effectDigestMock.computeEffectDigestForRelease.mockResolvedValueOnce({ digest: 'a'.repeat(64), context });
      flowBuiltinReleaseMock.executeReleasedFlowBuiltin.mockResolvedValueOnce(JSON.stringify({ count: 1 }));
      intentServiceMock.transitionIntent.mockResolvedValueOnce(true);

      await releaseApprovedIntent(intent.id);

      expect(flowBuiltinReleaseMock.executeReleasedFlowBuiltin).toHaveBeenCalledWith(intent, flowAuth, context);
    });
  });
});

// ============================================================================
// W5 PR C (#5220) — flow-tool intents (invoked_flow_id). A chat Tier-3 flow
// call releases ONLY here (durableRelease.ts): the APPROVER becomes the run's
// triggerer through releaseFlowToolIntent; executeTool is never called (a flow
// tool is not a registered tool).
// ============================================================================
const { flowToolReleaseMock } = vi.hoisted(() => ({
  flowToolReleaseMock: { releaseFlowToolIntent: vi.fn() },
}));
vi.mock('../services/flows/flowToolRelease', () => flowToolReleaseMock);

describe('releaseApprovedIntent — flow-tool intents (#5220 C2)', () => {
  const FLOW_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const PUB_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
  const ARGS = { inputs: { count: 3 }, orgId: null, idempotencyKey: null };
  const DIGEST = computeArgumentDigest(canonicalizeArguments(ARGS));
  const approverAuth = { ...fakeAuth, user: { ...fakeAuth.user, id: 'approver-1' } };
  const flowIntent = (over: Partial<ActionIntent> = {}) => baseIntent({
    actionName: 'flow__disk',
    arguments: ARGS,
    argumentDigest: DIGEST,
    approvalScope: 'supervised',
    toolSourceToolId: null,
    invokedFlowId: FLOW_ID,
    toolRevision: `flowpub:${PUB_ID}`,
    decidedByUserId: 'approver-1',
    ...over,
  } as Partial<ActionIntent>);

  function primeFlow(intent: ActionIntent) {
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // approved -> executing
    dbState.selectActionIntentsResults.push([intent]);
    dbState.selectApprovalRequestsResults.push([{ id: 'approval-1', status: 'approved', boundArgumentDigest: intent.argumentDigest }]);
    actorContextMock.buildAuthContextForIntent.mockResolvedValueOnce(fakeAuth);
    tenantStatusMock.getActiveOrgTenant.mockResolvedValueOnce({ orgId: intent.orgId, partnerId: 'partner-1' });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    resetDbState();
    resetGoogleSecretActions();
    googleHeadlessMock.isHeadlessGoogleTool.mockReturnValue(false);
    m365HeadlessMock.isHeadlessM365Tool.mockReturnValue(false);
    effectDigestMock.computeEffectDigestForRelease.mockResolvedValue({ digest: null });
    intentServiceMock.transitionIntent.mockReset();
    aiToolsMock.executeTool.mockReset();
    actorContextMock.buildApproverAuthContextForIntent.mockReset();
    actorContextMock.buildFlowToolApproverAuthContext.mockReset();
    flowToolReleaseMock.releaseFlowToolIntent.mockReset();
    aiToolsMock.getToolTier.mockReturnValue(undefined);
  });

  it('flow tool intent takes the flow branch and never calls executeTool', async () => {
    const intent = flowIntent();
    primeFlow(intent);
    actorContextMock.buildFlowToolApproverAuthContext.mockResolvedValueOnce(approverAuth);
    flowToolReleaseMock.releaseFlowToolIntent.mockResolvedValueOnce({ ok: true, result: { runId: 'run-1', runPath: '/flows/runs/run-1', duplicate: false } });
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> completed

    await releaseApprovedIntent(intent.id);

    expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
    expect(aiGuardrailsMock.checkToolPermission).not.toHaveBeenCalled();
    // The flow-tool approver may be on the org axis: never the partner-axis-only builder.
    expect(actorContextMock.buildFlowToolApproverAuthContext).toHaveBeenCalledWith(expect.objectContaining({ id: intent.id }), 'approver-1');
    expect(actorContextMock.buildApproverAuthContextForIntent).not.toHaveBeenCalled();
    expect(flowToolReleaseMock.releaseFlowToolIntent).toHaveBeenCalledWith(expect.objectContaining({ id: intent.id }), approverAuth);
    expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
      intent.id, 'executing', 'completed',
      expect.objectContaining({ result: { runId: 'run-1', runPath: '/flows/runs/run-1', duplicate: false }, executedAt: expect.any(Date) }),
    );
  });

  it('a refused flow release fails the intent with its code and starts nothing', async () => {
    const intent = flowIntent();
    primeFlow(intent);
    actorContextMock.buildFlowToolApproverAuthContext.mockResolvedValueOnce(approverAuth);
    flowToolReleaseMock.releaseFlowToolIntent.mockResolvedValueOnce({ ok: false, code: 'flow_tool_changed' });
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true); // executing -> failed

    await releaseApprovedIntent(intent.id);

    expect(aiToolsMock.executeTool).not.toHaveBeenCalled();
    expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
      intent.id, 'executing', 'failed', expect.objectContaining({ errorCode: 'flow_tool_changed' }),
    );
  });

  it('no recorded approver is approver_required; an approver who lost the org is actor_invalid', async () => {
    const noApprover = flowIntent({ decidedByUserId: null });
    primeFlow(noApprover);
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true);
    await releaseApprovedIntent(noApprover.id);
    expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
      noApprover.id, 'executing', 'failed', expect.objectContaining({ errorCode: 'approver_required' }),
    );

    const intent = flowIntent();
    primeFlow(intent);
    actorContextMock.buildFlowToolApproverAuthContext.mockResolvedValueOnce(null);
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true);
    await releaseApprovedIntent(intent.id);
    expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
      intent.id, 'executing', 'failed', expect.objectContaining({ errorCode: 'actor_invalid' }),
    );
    expect(flowToolReleaseMock.releaseFlowToolIntent).not.toHaveBeenCalled();
  });

  it('a thrown approver rebuild fails execution_error, never stranding the claimed intent', async () => {
    const intent = flowIntent();
    primeFlow(intent);
    actorContextMock.buildFlowToolApproverAuthContext.mockRejectedValueOnce(new Error('db down'));
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true);
    await releaseApprovedIntent(intent.id);
    expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
      intent.id, 'executing', 'failed', expect.objectContaining({ errorCode: 'execution_error' }),
    );
    expect(flowToolReleaseMock.releaseFlowToolIntent).not.toHaveBeenCalled();
  });

  it('a thrown release fails execution_error, never stranding the claimed intent', async () => {
    const intent = flowIntent();
    primeFlow(intent);
    actorContextMock.buildFlowToolApproverAuthContext.mockResolvedValueOnce(approverAuth);
    flowToolReleaseMock.releaseFlowToolIntent.mockRejectedValueOnce(new Error('db down'));
    intentServiceMock.transitionIntent.mockResolvedValueOnce(true);
    await releaseApprovedIntent(intent.id);
    expect(intentServiceMock.transitionIntent).toHaveBeenLastCalledWith(
      intent.id, 'executing', 'failed', expect.objectContaining({ errorCode: 'execution_error' }),
    );
  });
});
