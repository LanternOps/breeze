import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import type { AiAgentRunStatus } from '@breeze/shared';
import {
  AI_AGENT_LIMIT_DEFAULTS,
  type AiAgentLimits,
  type AiAgentPolicy,
  type AiAgentPolicySnapshot,
  type AiAgentRunProfile,
  type AiAgentTriggerKind,
} from '@breeze/shared';

const ORG_ID = '00000000-0000-4000-8000-0000000000c1';
const PARTNER_ID = '00000000-0000-4000-8000-0000000000c2';
const AGENT_ID = '00000000-0000-4000-8000-0000000000c3';
const DEVICE_ID = '00000000-0000-4000-8000-0000000000c4';
const ALERT_ID = '00000000-0000-4000-8000-0000000000c5';
const RUN_ID = '00000000-0000-4000-8000-0000000000c6';
const SITE_ID = '00000000-0000-4000-8000-0000000000c7';
const USER_A = '00000000-0000-4000-8000-0000000000c8';
const USER_B = '00000000-0000-4000-8000-0000000000c9';
const INTENT_ID = '00000000-0000-4000-8000-0000000000d1';
const SCHEDULE_ID = '00000000-0000-4000-8000-0000000000d2';
// Distinct from the `TICKET_ID` scoped locally inside the ticket-context
// describe block further down — this one is used by the top-level
// "stamps the run cause" it.each (act mode), which needs a ticket id
// without pulling in that block's `ticket`/`ticketComments` fixtures.
const ACT_TRIGGER_TICKET_ID = '00000000-0000-4000-8000-0000000000d3';

interface Hooks {
  getAuth?: () => unknown;
  pre?: (
    tool: string, input: Record<string, unknown>, mcpToolName?: string, toolUseId?: string,
  ) => Promise<{ allowed: boolean; error?: string }>;
  post?: (
    tool: string, input: Record<string, unknown>, output: string, isError: boolean, durationMs: number,
    sealed?: unknown, handoff?: unknown, toolUseId?: string,
  ) => Promise<void>;
}
// ---------------------------------------------------------------------------
// db mock (same harness shape as runService.test.ts)
// ---------------------------------------------------------------------------
const dbMockState = vi.hoisted(() => ({
  rowQueues: {} as Record<string, unknown[][]>,
  // The most recently shifted row for a table, keyed by table name — lets
  // `nextRows` synthesize a SECOND read below (wave 4a Task 6, #3826:
  // `deliverRunFinishedNotifications` re-reads `ai_agent_runs`/`ai_agents`
  // from `finishRun`, after `seedRows()`'s one queued row-set for each has
  // already been consumed by the loop's own initial `loadRunContext`).
  lastRow: {} as Record<string, unknown>,
  selects: [] as Array<{ table: string; where?: SQL }>,
  systemContextDepth: 0,
  ambientContext: undefined as { scope: string } | undefined,
}));

/**
 * `ai_agent_runs`/`ai_agents` are read TWICE per completed run under real
 * code: once by `loadRunContext` at the top of `executeAgentRun`, and again
 * by `deliverRunFinishedNotifications` inside `finishRun` (Task 6). Only the
 * first read is ever explicitly queued (`seedRows()`); rather than force
 * every existing test to queue an identical second copy, a table that runs
 * dry synthesizes its second read from what it already knows:
 *  - `ai_agents`: the agent row never changes mid-run — reuse the last one.
 *  - `ai_agent_runs`: overlay the LAST `transitionRunStatus` call's
 *    `to`/`patch` (status, summary, outcome, intentIds) onto the seeded row,
 *    since `transitionRunStatus` is mocked and never actually mutates it —
 *    this is what makes the synthesized re-read reflect the run's real
 *    terminal outcome instead of the stale pre-run seed.
 * Every OTHER table still throws on a second, un-queued read (unchanged
 * strictness) — only these two are ever legitimately read twice.
 */
function nextRows(table: string): unknown[] {
  const queue = dbMockState.rowQueues[table];
  if (queue && queue.length > 0) {
    const rows = queue.shift() as unknown[];
    if (rows.length > 0) dbMockState.lastRow[table] = rows[0];
    return rows;
  }
  if (table === 'ai_agent_runs' && dbMockState.lastRow.ai_agent_runs) {
    const base = dbMockState.lastRow.ai_agent_runs as Record<string, unknown>;
    const calls = transitionRunStatus.mock.calls;
    const last = calls[calls.length - 1];
    if (!last) return [base];
    const patch = (last[3] ?? {}) as Record<string, unknown>;
    return [{
      ...base,
      status: last[2],
      summary: (patch.summary as string | null | undefined) ?? null,
      outcome: patch.outcome ?? {},
      intentIds: patch.intentIds ?? [],
    }];
  }
  if (table === 'ai_agents' && dbMockState.lastRow.ai_agents) {
    return [dbMockState.lastRow.ai_agents];
  }
  throw new Error(`No queued rows for table ${table}`);
}

// AI Suggested Fixes W3 — loadRunContext's proven-fix lookup. Mocked so it never
// consumes this file's queued db rows; returns null (no memory) by default.
const loadProvenFixesForRun = vi.hoisted(() => vi.fn(async (): Promise<unknown> => null));
vi.mock('../fixMemory/runMemory', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../fixMemory/runMemory')>()),
  loadProvenFixesForRun,
}));

vi.mock('../../db', () => {
  const makeSelect = () => ({
    from: vi.fn((table: unknown) => {
      const tableName = String((table as Record<symbol, unknown>)[Symbol.for('drizzle:Name')]);
      const captured: { table: string; where?: SQL } = { table: tableName };
      dbMockState.selects.push(captured);
      const builder: Record<string, unknown> = {
        innerJoin: vi.fn(() => builder),
        where: vi.fn((cond: SQL) => { captured.where = cond; return builder; }),
        orderBy: vi.fn(() => builder),
        limit: vi.fn(() => builder),
        then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
          Promise.resolve().then(() => nextRows(tableName)).then(resolve, reject),
      };
      return builder;
    }),
  });

  return {
    db: { select: vi.fn(() => makeSelect()) },
    getCurrentDbAccessContext: vi.fn(() => dbMockState.ambientContext),
    runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
    withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => {
      const previous = dbMockState.ambientContext;
      dbMockState.ambientContext = { scope: 'system' };
      dbMockState.systemContextDepth += 1;
      try {
        return await fn();
      } finally {
        dbMockState.systemContextDepth -= 1;
        dbMockState.ambientContext = previous;
      }
    }),
  };
});

const transitionRunStatus = vi.hoisted(() =>
  vi.fn<(
    runId: string,
    from: unknown,
    to: string,
    patch?: Record<string, unknown>,
  ) => Promise<boolean>>());
vi.mock('./runService', () => ({ transitionRunStatus }));

// #12951 — the run's own status row is the stop signal. The loop reads it
// through `readRunStatusForStop`; default `running` (no stop) keeps every
// other test in this file unaffected. `createRunStopSignal` stays REAL, so the
// stop tests below exercise the loop's actual wiring, not a stand-in.
const readRunStatusForStop = vi.hoisted(() =>
  vi.fn<(runId: string) => Promise<AiAgentRunStatus | null>>(async () => 'running'));
const recordStoppedRunSpend = vi.hoisted(() =>
  vi.fn<(runId: string, spend: Record<string, unknown>) => Promise<boolean>>(async () => true));
vi.mock('./runStop', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./runStop')>();
  return {
    ...actual,
    readRunStatusForStop,
    recordStoppedRunSpend,
    createRunStopSignal: (runId: string, onStop: () => void) =>
      actual.createRunStopSignal(runId, onStop, readRunStatusForStop),
  };
});

const createAgentRunSession = vi.hoisted(() =>
  vi.fn<(args: Record<string, unknown>) => Promise<string>>());
const startToolExecution = vi.hoisted(() =>
  vi.fn<(args: Record<string, unknown>) => Promise<string>>());
const completeToolExecution = vi.hoisted(() =>
  vi.fn<(args: Record<string, unknown>) => Promise<void>>());
const reconcileHungExecutions = vi.hoisted(() =>
  vi.fn<(sessionId: string) => Promise<number>>());
const closeAgentRunSession = vi.hoisted(() =>
  vi.fn<(sessionId: string, status: 'completed' | 'failed') => Promise<void>>());
const recordRunTaskPrompt = vi.hoisted(() =>
  vi.fn<(sessionId: string, prompt: string) => Promise<void>>(async () => undefined));
const recordRunAssistantTurn = vi.hoisted(() =>
  vi.fn<(sessionId: string, message: unknown) => Promise<void>>(async () => undefined));
vi.mock('./executionLedger', () => ({
  createAgentRunSession,
  startToolExecution,
  completeToolExecution,
  reconcileHungExecutions,
  closeAgentRunSession,
  recordRunTaskPrompt,
  recordRunAssistantTurn,
}));

const resolveEffectiveAgentSystem = vi.hoisted(() =>
  vi.fn<(orgId: string, kind: string) => Promise<AiAgentPolicySnapshot | null>>());
vi.mock('./effectivePolicy', () => ({ resolveEffectiveAgentSystem }));

// Wave 5A Task 2 (#3827): `aiKillState.ts` is an I/O-heavy leaf module —
// mocked here at the module boundary, same precedent as
// `resolveEffectiveAgentSystem`/`revalidateActExecution` below, so this file
// keeps exercising the run-loop's WIRING contract rather than the shared
// table-queue db mock's coverage of a table it never otherwise touches.
// Default: not killed, always — this file's own dedicated kill-switch
// coverage lives in `aiGuardrails.agentPrincipal.contract.test.ts` and
// `actRevalidation.test.ts`; here it only has to stay inert EXCEPT for the
// dedicated "verdict pre-hook kill-switch" tests below, which override it
// per-case (review fix, wave P2-1 fix round 1 — the outcome-tool branch of
// `createAgentRunPreToolUse` now reads this directly). Both exports matter:
// `readAiKillState` is what `isStoppedBeforeStart` calls directly,
// `getCachedAiKillStateSnapshot` is what the REAL (unmocked)
// `checkAgentGuardrails` — and now the outcome-tool branch too — reads on
// every dispatch in this file.
const readAiKillState = vi.hoisted(() =>
  vi.fn<() => Promise<{ killed: boolean; epoch: number }>>(async () => ({ killed: false, epoch: 0 })));
const getCachedAiKillStateSnapshot = vi.hoisted(() =>
  vi.fn<() => { killed: boolean; epoch: number }>(() => ({ killed: false, epoch: 0 })));
vi.mock('../aiKillState', () => ({
  readAiKillState,
  getCachedAiKillStateSnapshot,
}));

// `revalidateActExecution` and `verifyActExecution`/`recordActVerifyFailureAlert`
// are I/O-heavy leaf modules with their own dedicated unit suites
// (actRevalidation.test.ts, actVerify.test.ts) — mocked here at the module
// boundary, same precedent as `resolveEffectiveAgentSystem` above, so this
// file only exercises the run-loop's WIRING contract (deny/downgrade/ok
// mapping, ledger writes, pin passthrough, verdict rollup) rather than
// re-driving disk-cleanup preview rows / command-queue reads through this
// harness's already-strict table-queue mock.
const revalidateActExecution = vi.hoisted(() =>
  vi.fn<(args: Record<string, unknown>) => Promise<
    | { ok: true; pin: Record<string, unknown> }
    | { ok: false; downgrade: 'propose'; reason?: string }
    | { ok: false; deny: string }
  >>());
vi.mock('./actRevalidation', () => ({ revalidateActExecution }));

const verifyActExecution = vi.hoisted(() =>
  vi.fn<(args: Record<string, unknown>) => Promise<
    { execution: string; verification: string; verifyDetail?: string }
  >>());
const recordActVerifyFailureAlert = vi.hoisted(() =>
  vi.fn<(args: Record<string, unknown>) => Promise<void>>(async () => undefined));
vi.mock('./actVerify', async (importOriginal) => {
  // `actTargetSummary` is pure — keep the real implementation so the
  // notification/outcome fields it feeds are exercised for real.
  const actual = await importOriginal<typeof import('./actVerify')>();
  return { ...actual, verifyActExecution, recordActVerifyFailureAlert };
});

// `playbookActExecutor.ts` has its own dedicated, deep unit suite
// (playbookActExecutor.test.ts) — mocked here at the module boundary, same
// precedent as `revalidateActExecution`/`verifyActExecution` above, so this
// file only exercises the run-loop's WIRING contract for `execute_playbook`
// (args passed through, outcome entry shape, no SDK-stub dispatch, alert on
// verify-failure) rather than re-driving the real step loop.
const executeBuiltInPlaybookForRun = vi.hoisted(() =>
  vi.fn<(args: Record<string, unknown>) => Promise<{
    execution: string;
    verification: string;
    verifyDetail?: string;
    playbookExecutionId: string | null;
    playbookName: string;
    summary: string;
  }>>());
vi.mock('./playbookActExecutor', () => ({ executeBuiltInPlaybookForRun }));

const publishEvent = vi.hoisted(() =>
  vi.fn<(type: string, orgId: string, payload: unknown, source: string) => Promise<string>>(
    async () => 'event-1'));
vi.mock('../eventBus', () => ({ publishEvent }));

const queryMock = vi.hoisted(() =>
  vi.fn<(params: { prompt: unknown; options: Record<string, unknown> }) => unknown>());
// Partial mock (not a full replacement): `outcomeTools.ts`'s `buildOutcomeSdkTools`
// calls the REAL `tool()` to build the `submit_alert_verdict` SDK tool for a
// verdict-profile run (Phase 2 wave P2-1) — only `query` needs faking here.
vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@anthropic-ai/claude-agent-sdk')>();
  return { ...actual, query: queryMock };
});

const createBreezeMcpServer = vi.hoisted(() =>
  vi.fn<(
    getAuth: () => unknown,
    pre?: Hooks['pre'],
    post?: Hooks['post'],
    getActiveSession?: () => unknown,
    extraTools?: unknown[],
    options?: { onlyTools?: ReadonlySet<string> },
  ) => unknown>());
// #7427: the names the REAL SDK server declares. Default (set in the
// top-level beforeEach) is the whole `aiTools` registry, i.e. "every exposure
// name is declared"; a test narrows it to model the real
// gap of registry tools with no `tool()` declaration (historically #3300's
// KNOWN_MISSING_TOOL_TIERS, emptied in full-control W04 #6758).
const listChatSurfaceToolNames = vi.hoisted(() => vi.fn<() => string[]>());
vi.mock('../aiAgentSdkTools', () => ({
  createBreezeMcpServer,
  listChatSurfaceToolNames,
  // #11395: read only under a constrained tool profile (a `custom` allow-list's domains).
  chatToolDomain: () => undefined,
  BREEZE_MCP_TOOL_NAMES: ['mcp__breeze__query_devices'],
  // Mirrors BREEZE_MCP_TOOL_NAMES above (one tool, bare name) — runLoop.ts's
  // full-profile exposure (WQ3, #6755) derives from Object.keys(TOOL_TIERS)
  // now, not from BREEZE_MCP_TOOL_NAMES directly, so both mocks must agree.
  TOOL_TIERS: { query_devices: 1 },
  // The REAL value (aiAgentSdkTools.ts) — kept in sync here so the timeout-
  // budget invariant test below asserts against the actual cap, not a
  // hardcoded guess. See that test for why.
  POST_TOOL_USE_TIMEOUT_MS: 10_000,
}));

const createActionIntent = vi.hoisted(() =>
  vi.fn<(auth: unknown, input: Record<string, unknown>) =>
    Promise<{ id: string; status: string; errorCode?: string | null }>>());
vi.mock('../actionIntents/intentService', () => ({ createActionIntent }));

// Phase 2 wave P2-1 (alert verdicts), Task 8: `finalizeVerdict`'s own wiring
// into `persistAlertVerdict` — the persistence logic itself has full unit
// coverage in `alertVerdicts.test.ts` (real db mock, real `createActionIntent`
// interplay). Mocked here so THIS suite exercises only the run-loop-level
// call/errorCode/intentIds/status wiring, not persistence internals — same
// division of labor as `agentCircuit`/`recipients`/`fixWatchWorker` above.
// `importOriginal` (review round 1 minor fix) keeps every OTHER export of
// `./alertVerdicts` (`projectAlertVerdict`, `AlertVerdictIntentInfo`'s
// runtime shape, …) real, so this mock can't silently drift out of sync
// with the module's actual export surface the way a hand-written object
// literal would.
const persistAlertVerdict = vi.hoisted(() =>
  vi.fn<(
    run: unknown, verdict: unknown, agentAuth: unknown,
  ) => Promise<{
    verdictId: string;
    intentId: string | null;
    suggestionDisposition: 'intent_created' | 'not_created';
    suggestionReason?: string;
  }>>());
vi.mock('./alertVerdicts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./alertVerdicts')>();
  return { ...actual, persistAlertVerdict };
});

const resolveRecipientUserIds = vi.hoisted(() =>
  vi.fn<(agent: unknown, orgId: string) => Promise<string[]>>(async () => []));
vi.mock('./recipients', () => ({ resolveRecipientUserIds }));

const createNotification = vi.hoisted(() =>
  vi.fn<(input: Record<string, unknown>) => Promise<string | null>>(async () => 'notification-1'));
vi.mock('../userNotifications', () => ({ createNotification }));

// `deliverRunFinishedNotifications` (Task 6) lives in `./runFinishedNotify`,
// NOT this file — it resolves `./recipients`/`../userNotifications` from the
// SAME directory as runLoop.ts, so the two mocks above still intercept its
// calls even though it's a different module making them (Vitest mocks by
// resolved module path, not by importer). Only the retry-enqueue side needs
// its own mock here.
const enqueueAgentNotifyRetry = vi.hoisted(() =>
  vi.fn<(runId: string) => Promise<void>>(async () => undefined));
vi.mock('../../jobs/agentNotifyRetryWorker', () => ({ enqueueAgentNotifyRetry }));

// Fix-held watch scheduling (Task 3, #3828) — same reasoning as the
// notify-retry mock above: unmocked, this pulls in `jobs/fixWatchWorker.ts`'s
// REAL bullmq/redis module graph, exactly what this suite's guardrail-hook
// tests must stay free of (runLoop.ts's own header comment). P2-5 (#4192,
// Task 5) widened the real return type to `Promise<string | null>` — default
// resolves `null` ("no watch will ever verify this run") since most tests
// here don't care; a test that DOES care overrides with
// `mockResolvedValueOnce`.
const scheduleFixWatch = vi.hoisted(() =>
  vi.fn<(...args: unknown[]) => Promise<string | null>>(async () => null));
vi.mock('../../jobs/fixWatchWorker', () => ({ scheduleFixWatch }));

// Act-op evidence (P2-5, #4192, Task 6) — mocked at the module boundary for
// the same reason as `scheduleFixWatch` above: this suite's `../../db` mock
// (below) only stubs `select`, not `insert`, and pulling in the real
// `opEvidence.ts` would need a real `db.insert(...).onConflictDoNothing(...)`
// chain this file never builds. `actEvidenceSourceId` is kept REAL (pure,
// deterministic) so assertions can compute the expected id the same way the
// source does, rather than duplicating its format as a string literal.
const insertOpEvidence = vi.hoisted(() =>
  vi.fn<(rows: unknown[]) => Promise<number>>(async (rows) => rows.length));
vi.mock('./opEvidence', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./opEvidence')>();
  return { ...actual, insertOpEvidence };
});

// AI model registry W03 (Task 12): the run loop resolves `ai_agents` through
// the registry, settles through the single billing path, and takes its catalog
// egress grant from the connection factory. `priceUsage`/`sumCostCents` stay
// REAL so the per-run budget guard is asserted on the registry price.
const resolveModel = vi.hoisted(() => vi.fn());
vi.mock('../aiModels/resolveModel', () => ({ resolveModel }));
// Gap 3: a keyless deployment raises the shared hourly platform-key alert, like the one-shot surfaces.
const reportPlatformKeyMissing = vi.hoisted(() => vi.fn());
vi.mock('../llm/platformKeyAlert', () => ({
  reportPlatformKeyMissing,
  PLATFORM_KEY_MISSING_MESSAGE: 'AI is not configured on this deployment.',
}));

const captureException = vi.hoisted(() => vi.fn());
const captureMessage = vi.hoisted(() => vi.fn());
vi.mock('../sentry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../sentry')>()),
  captureException,
  captureMessage,
}));

const settleInvocation = vi.hoisted(() =>
  vi.fn<(input: Record<string, unknown>) => Promise<{ costCents: number; invocationIds: string[]; deferred: boolean; unrecorded?: boolean }>>(
    async () => ({ costCents: 0, invocationIds: [], deferred: false })));
vi.mock('../aiModels/settleInvocation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../aiModels/settleInvocation')>()),
  settleInvocation,
}));
// W11: an active ai_agents/claude-small variant; the fixture's default profile
// (claude-standard) has none, so every other test sends the base agent prompt.
vi.mock('../aiModels/promptVariants', async (orig) => ({
  ...(await orig<typeof import('../aiModels/promptVariants')>()),
  PROMPT_VARIANTS: [
    { id: 'ai_agents/claude-small@1', surface: 'ai_agents', profile: 'claude-small', version: 1, state: 'active', canaryPercent: 0, guidance: 'Agent guidance.', hypothesis: 'h' },
  ],
}));
// W06: the run loop's SDK child env + grants come from the one seam,
// connectionFactory.prepareSdkChild (its own behaviour: prepareSdkChild.test.ts).
const prepareSdkChild = vi.hoisted(() =>
  vi.fn<(...args: unknown[]) => Promise<{ env: Record<string, string>; cwd?: string; queryOptions?: Record<string, unknown>; revoke: () => void }>>());
vi.mock('../aiModels/connectionFactory', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../aiModels/connectionFactory')>()),
  prepareSdkChild,
}));
const notifyModelBlocked = vi.hoisted(() => vi.fn<(input: Record<string, unknown>) => Promise<void>>(async () => undefined));
vi.mock('./modelBlocked', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./modelBlocked')>()),
  notifyModelBlocked,
}));


const checkBudgetDetailed = vi.hoisted(() => vi.fn<(orgId: string, funding: string) => Promise<{ message: string } | null>>(async () => null));
vi.mock('../aiCostTracker', () => ({ checkBudgetDetailed }));

// AI model registry W09 (#7607): the run's failover hop. `startHopFor` stays
// REAL (the resume rule is what the re-drive cases pin); the DB-writing and
// resolving helpers are scripted per test.
const nextAgentHop = vi.hoisted(() => vi.fn());
const probeAgentHop = vi.hoisted(() => vi.fn());
const recordServedHop = vi.hoisted(() => vi.fn(async () => undefined));
const markStaleHopReservations = vi.hoisted(() => vi.fn(async () => 0));
const hopReservationSessionId = vi.hoisted(() =>
  vi.fn<(input: { orgId: string; idempotencyKey: string }) => Promise<string | null | undefined>>(async () => undefined));
vi.mock('./agentRunFailover', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./agentRunFailover')>()),
  nextAgentHop,
  probeAgentHop,
  recordServedHop,
  markStaleHopReservations,
  hopReservationSessionId,
}));
const noteProviderFailure = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock('../aiModels/offeringHealth', () => ({ noteProviderFailure }));

const reserveAiBudget = vi.hoisted(() => vi.fn());
const markAiBudgetReservationIndeterminate = vi.hoisted(() => vi.fn());
const releaseUnusedAiBudgetReservation = vi.hoisted(() => vi.fn(async () => ({ kind: 'released' })));
vi.mock('../aiBudgetReservations', () => ({
  reserveAiBudget,
  markAiBudgetReservationIndeterminate,
  releaseUnusedAiBudgetReservation,
}));

// checkToolPermission must NEVER be reachable from an agent run. Spying through
// the real module would require mocking it; instead the contract is asserted by
// the red-team suite (Task 5). Here we assert the loop never imports it by
// asserting on the guardrail path it DOES take.
import {
  computeRunVerdict, createAgentRunCallPairing, createAgentRunPostToolUse, createAgentRunPreToolUse, executeAgentRun,
  fullRunToolExposure, PROPOSAL_RECORDED_TEXT, __setResourceScopeRecheckClockForTests,
  __setRunStopPollMsForTests,
  __setStopDeferralBoundMsForTests,
} from './runLoop';
import type { AgentRunOutcome } from './runLoop';
import { FIXTURE_STD_RATES, makeResolvedModel } from '../aiModels/__fixtures__/resolvedModel';
const realSettle = await vi.importActual<typeof import('../aiModels/settleInvocation')>('../aiModels/settleInvocation');
import { VERIFY_READ_TIMEOUT_MS } from './actVerify';
import { BREEZE_MCP_TOOL_NAMES, POST_TOOL_USE_TIMEOUT_MS } from '../aiAgentSdkTools';
import { aiTools } from '../aiToolNames';
import { SDK_PERMISSION_MODE } from '../llm/sdkChildEnvGuards';

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------
function policy(overrides: Partial<AiAgentPolicy> = {}): AiAgentPolicy {
  return {
    enabled: true,
    mode: 'shadow',
    toolAllowlist: [],
    protectedResources: { services: [], paths: [], registryKeys: [], deviceTags: [] },
    limits: { ...AI_AGENT_LIMIT_DEFAULTS },
    triggers: { alertSeverities: ['critical', 'high'], respectMaintenanceWindows: true },
    recipients: { userIds: [], roleIds: [] },
    actAssets: { scriptIds: [] },
    instructions: null,
    cooldownSeconds: 900,
    ...overrides,
  };
}

function snapshot(effective: AiAgentPolicy): AiAgentPolicySnapshot {
  return {
    schemaVersion: 1,
    agentId: AGENT_ID,
    kind: 'triage',
    effective,
    provenance: {} as AiAgentPolicySnapshot['provenance'],
    resolvedAt: new Date('2026-08-24T00:00:00Z').toISOString(),
  };
}

function seedRows(options: {
  effective?: AiAgentPolicy;
  deviceId?: string | null;
  alertId?: string | null;
  /** What the partner-baseline agent ROW carries (never the merged set). */
  recipients?: { userIds: string[]; roleIds: string[] };
  agentOrgId?: string | null;
  /**
   * `checkAgentGuardrails` reasons about `run.modeAtStart`, NOT
   * `effective.mode` (runLoop.ts pins the guardrail policy to the mode the
   * run itself started under). Defaults to 'shadow' to match `policy()`'s
   * default; pass this whenever a test's `effective.mode` diverges (e.g.
   * 'act') so the guardrail check actually sees it.
   */
  modeAtStart?: AiAgentPolicy['mode'];
  /** Wave 6 PR 3 (#3828, Task 4) — undefined (default) means no ticket, i.e.
   *  every existing test is unaffected. Pass a ticket id AND `ticket`/
   *  `ticketComments` to exercise a ticket-triggered run's bounded context. */
  triggerKind?: AiAgentTriggerKind;
  ticketId?: string | null;
  ticket?: Record<string, unknown>;
  ticketComments?: Array<Record<string, unknown>>;
  /** Wave 6 PR 4 (#3828, Task 4) — undefined (default) means no anomaly, i.e.
   *  every existing test is unaffected. Pass an incident id AND
   *  `anomalyIncident`/`anomalySiblings` to exercise an anomaly-triggered
   *  run's bounded context. */
  anomalyIncidentId?: string | null;
  anomalyIncident?: Record<string, unknown>;
  anomalySiblings?: Array<Record<string, unknown>>;
  /** Phase 2 wave P2-1 (alert verdicts). Defaults to 'full', matching the
   *  DB column default. */
  profile?: AiAgentRunProfile;
  correlationGroupId?: string | null;
  /** Review fix (PR #5780) — undefined (default) means no schedule, i.e.
   *  every existing test is unaffected. Pass a schedule id to exercise a
   *  schedule-triggered run's `triggerRefId` stamping. */
  scheduleId?: string | null;
  /** AI model registry W03 — what admission resolved; undefined = a pre-W03 run (both NULL). */
  admittedOfferingId?: string | null;
  fundingSource?: 'platform' | 'partner_key' | null;
  /** AI model registry W09 — the hop a re-driven run last recorded; undefined = none (all NULL). */
  servedOfferingId?: string | null;
  servedFundingSource?: 'platform' | 'partner_key' | null;
  servedFailoverHop?: number | null;
  servedFailoverCause?: string | null;
  servedFailoverFromOfferingId?: string | null;
} = {}) {
  const effective = options.effective ?? policy();
  const deviceId = options.deviceId === undefined ? DEVICE_ID : options.deviceId;
  const alertId = options.alertId === undefined ? ALERT_ID : options.alertId;
  const ticketId = options.ticketId === undefined ? null : options.ticketId;
  const anomalyIncidentId = options.anomalyIncidentId === undefined ? null : options.anomalyIncidentId;

  dbMockState.rowQueues.ai_agent_runs = [[{
    id: RUN_ID,
    agentId: AGENT_ID,
    orgId: ORG_ID,
    deviceId,
    alertId,
    ticketId,
    anomalyIncidentId,
    scheduleId: options.scheduleId === undefined ? null : options.scheduleId,
    status: 'queued',
    modeAtStart: options.modeAtStart ?? 'shadow',
    triggerKind: options.triggerKind ?? 'alert',
    policySnapshot: snapshot(effective),
    profile: options.profile ?? 'full',
    correlationGroupId: options.correlationGroupId === undefined ? null : options.correlationGroupId,
    admittedOfferingId: options.admittedOfferingId ?? null,
    fundingSource: options.fundingSource ?? null,
    servedOfferingId: options.servedOfferingId ?? null,
    servedFundingSource: options.servedFundingSource ?? null,
    servedFailoverHop: options.servedFailoverHop ?? null,
    servedFailoverCause: options.servedFailoverCause ?? null,
    servedFailoverFromOfferingId: options.servedFailoverFromOfferingId ?? null,
  }]];
  dbMockState.rowQueues.ai_agents = [[{
    id: AGENT_ID,
    orgId: options.agentOrgId === undefined ? null : options.agentOrgId,
    partnerId: options.agentOrgId === undefined ? PARTNER_ID : null,
    name: 'Front Desk Triage',
    kind: 'triage',
    recipients: options.recipients ?? { userIds: [], roleIds: [] },
  }]];
  dbMockState.rowQueues.organizations = [[{ id: ORG_ID, partnerId: PARTNER_ID }]];
  if (deviceId) {
    dbMockState.rowQueues.devices = [[{ id: deviceId, siteId: SITE_ID, hostname: 'WS-ACCT-04', osType: 'windows' }]];
  }
  if (alertId) {
    dbMockState.rowQueues.alerts = [[{ id: alertId, title: 'Disk almost full', severity: 'high', message: 'C: at 96%' }]];
  }
  if (ticketId) {
    dbMockState.rowQueues.tickets = [[options.ticket ?? {
      id: ticketId, subject: 'Printer not working', description: 'The printer will not print.',
      status: 'open', priority: 'high', category: 'hardware', tags: ['printer'], dueDate: null,
    }]];
    dbMockState.rowQueues.ticket_comments = [options.ticketComments ?? []];
  }
  if (anomalyIncidentId) {
    dbMockState.rowQueues.metric_anomaly_incidents = [[options.anomalyIncident ?? {
      id: anomalyIncidentId, deviceId: deviceId ?? DEVICE_ID, anomalyType: 'sustained_high',
      bucketSeconds: 300, windowStart: new Date('2026-08-28T10:00:00Z'),
      firstSeenAt: new Date('2026-08-28T10:00:00Z'), lastSeenAt: new Date('2026-08-28T10:20:00Z'),
      peakScore: 7.5, rowCount: 1, metricNames: ['cpu_percent'],
    }]];
    dbMockState.rowQueues.metric_anomalies = [options.anomalySiblings ?? [{
      metricName: 'cpu_percent', score: 7.5, observedValue: 98.2, baselineValue: 41.0,
      baselineMin: 30.0, baselineMax: 55.0,
      evidence: { kind: 'baseline_deviation', observedValue: 98.2, baselineValue: 41.0 },
      baselineSummary: { baselineStddev: 4.2, baselineBuckets: 120 },
    }]];
  }
  resolveEffectiveAgentSystem.mockResolvedValue(snapshot(effective));
  return effective;
}

const hooks: Hooks = {};

interface QueryScript {
  /** `result`: what an ALLOWED call's tool returned (default `{"ok":true}`, not an error). */
  toolCalls?: Array<{ tool: string; input: Record<string, unknown>; result?: { output: string; isError: boolean } }>;
  assistantText?: string;
  results?: Array<Record<string, unknown>>;
  hangUntilAbort?: boolean;
}

const dialect = new PgDialect();
function compiled(cond: SQL | undefined): string {
  return cond ? dialect.sqlToQuery(cond).sql : '';
}
function compiledParams(cond: SQL | undefined): unknown[] {
  return cond ? dialect.sqlToQuery(cond).params : [];
}

const yielded: unknown[] = [];
const preVerdicts: Array<{
  allowed: boolean;
  error?: string;
  context?: { runTargets?: readonly string[]; stagedBytesRemaining?: number };
}> = [];
const closeMock = vi.fn();
let lastQueryOptions: Record<string, unknown> | undefined;

/** The wire model `makeResolvedModel('platform')` binds; SDK `modelUsage` is keyed by it. */
const AGENT_WIRE_MODEL = 'claude-sonnet-5-5';

/**
 * A scripted SDK result. `modelUsage` (what billing reads, W03) is derived
 * from `usage` under the bound wire model unless a test passes its own.
 */
function resultMessage(overrides: Record<string, unknown> = {}) {
  const usage = (overrides.usage ?? { input_tokens: 25_000, output_tokens: 20_000 }) as Record<string, number | undefined>;
  return {
    type: 'result',
    subtype: 'success',
    is_error: false,
    num_turns: 3,
    result: '',
    total_cost_usd: 0.25,
    usage,
    modelUsage: {
      [AGENT_WIRE_MODEL]: {
        inputTokens: usage.input_tokens ?? 0,
        outputTokens: usage.output_tokens ?? 0,
        cacheReadInputTokens: usage.cache_read_input_tokens ?? 0,
        cacheCreationInputTokens: usage.cache_creation_input_tokens ?? 0,
        webSearchRequests: 0,
        costUSD: 0,
      },
    },
    ...overrides,
  };
}

/** Registry cents for `usage` at the fixture's standard rates (input 200, output 1000, cache read 20, cache write 250 ¢/M). */
function registryCents(usage: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }): number {
  const r = FIXTURE_STD_RATES;
  return ((usage.input ?? 0) * r.inputCentsPerM + (usage.output ?? 0) * r.outputCentsPerM
    + (usage.cacheRead ?? 0) * r.cacheReadCentsPerM + (usage.cacheWrite ?? 0) * r.cacheWriteCentsPerM) / 1_000_000;
}

function scriptQuery(script: QueryScript) {
  queryMock.mockImplementation((params: { prompt: unknown; options: Record<string, unknown> }) => {
    lastQueryOptions = params.options;
    const generator = (async function* () {
      for (const call of script.toolCalls ?? []) {
        const verdict = await hooks.pre!(call.tool, call.input);
        preVerdicts.push(verdict);
        if (verdict.allowed) {
          await hooks.post!(call.tool, call.input, call.result?.output ?? '{"ok":true}', call.result?.isError ?? false, 5);
        } else {
          await hooks.post!(call.tool, call.input, JSON.stringify({ error: verdict.error }), true, 0);
        }
      }
      if (script.hangUntilAbort) {
        const signal = (params.options.abortController as AbortController).signal;
        await new Promise((_resolve, reject) => {
          if (signal.aborted) { reject(new Error('AbortError')); return; }
          signal.addEventListener('abort', () => reject(new Error('AbortError')));
        });
      }
      if (script.assistantText !== undefined) {
        const message = {
          type: 'assistant',
          message: { content: [{ type: 'text', text: script.assistantText }] },
        };
        yielded.push(message);
        yield message;
      }
      for (const result of script.results ?? [resultMessage()]) {
        yielded.push(result);
        yield result;
      }
    })();
    return Object.assign(generator, { close: closeMock, interrupt: vi.fn() });
  });
}

function finalTransition(): { from: unknown; to: string; patch: Record<string, unknown> } | undefined {
  const calls = transitionRunStatus.mock.calls;
  const last = calls[calls.length - 1];
  if (!last) return undefined;
  return { from: last[1], to: last[2] as string, patch: (last[3] ?? {}) as Record<string, unknown> };
}

// The run loop resolves its agent's CURRENT policy at most once per
// RESOURCE_SCOPE_RECHECK_TTL_MS, so "how many times did a run re-resolve" is a
// function of wall-clock time. Freezing it makes every test in this file
// deterministic (no expiry unless a test asks for one) and lets the narrowing
// tests below step over the TTL boundary without global fake timers, which the
// SDK-generator harness does not survive.
let scopeRecheckNow = 0;

/**
 * Advance the scope-recheck clock past the TTL exactly once, at the moment the
 * SDK is asked for its turn — i.e. AFTER the start gate and BEFORE the first
 * tool call. Call it after `scriptQuery`, which it wraps.
 */
function expireScopeRecheckTtlBeforeFirstToolCall(): void {
  const scripted = queryMock.getMockImplementation()!;
  queryMock.mockImplementation((params) => {
    scopeRecheckNow += 10_000;
    return scripted(params);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  listChatSurfaceToolNames.mockImplementation(() => [...aiTools.keys()]);
  scopeRecheckNow = 0;
  __setResourceScopeRecheckClockForTests(() => scopeRecheckNow);
  vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'true');
  dbMockState.rowQueues = {};
  dbMockState.lastRow = {};
  dbMockState.selects.length = 0;
  dbMockState.systemContextDepth = 0;
  dbMockState.ambientContext = undefined;
  yielded.length = 0;
  preVerdicts.length = 0;
  lastQueryOptions = undefined;
  transitionRunStatus.mockResolvedValue(true);
  reserveAiBudget.mockResolvedValue({
    kind: 'unlimited',
    reservationId: '00000000-0000-4000-8000-0000000000e1',
    dailyPeriodKey: '2026-09-06',
    monthlyPeriodKey: '2026-09-01',
    status: 'active',
  });
  markAiBudgetReservationIndeterminate.mockResolvedValue({
    kind: 'indeterminate', reservationId: '00000000-0000-4000-8000-0000000000e1',
  });
  let execCounter = 0;
  createAgentRunSession.mockResolvedValue('session-1');
  startToolExecution.mockImplementation(async () => `exec-${++execCounter}`);
  completeToolExecution.mockResolvedValue(undefined);
  reconcileHungExecutions.mockResolvedValue(0);
  closeAgentRunSession.mockResolvedValue(undefined);
  recordRunTaskPrompt.mockReset().mockResolvedValue(undefined);
  recordRunAssistantTurn.mockReset().mockResolvedValue(undefined);
  hopReservationSessionId.mockReset().mockResolvedValue(undefined);
  resolveModel.mockResolvedValue(makeResolvedModel('platform', { surface: 'ai_agents' }));
  prepareSdkChild.mockImplementation(async () => ({ env: { CI: 'true' }, revoke: vi.fn() }));
  // The billed number the real settlement returns: the registry price.
  settleInvocation.mockImplementation(async (input) => ({
    costCents: realSettle.sumCostCents(realSettle.priceUsage(
      input.binding as Parameters<typeof realSettle.priceUsage>[0],
      input.usage as Parameters<typeof realSettle.priceUsage>[1],
    )),
    invocationIds: [],
    deferred: false,
  }));
  resolveRecipientUserIds.mockResolvedValue([]);
  enqueueAgentNotifyRetry.mockResolvedValue(undefined);
  createActionIntent.mockResolvedValue({ id: INTENT_ID, status: 'pending_approval' });
  persistAlertVerdict.mockResolvedValue({ verdictId: 'verdict-1', intentId: null, suggestionDisposition: 'not_created' });
  // Never reached unless a test's script drives a manifest-matched call
  // under a live `mode: 'act'` guardrail policy — a mismatched default here
  // would only ever surface as "Cannot use 'in' operator on undefined" in a
  // test that forgot to configure it, which is exactly what should happen.
  getCachedAiKillStateSnapshot.mockReset().mockReturnValue({ killed: false, epoch: 0 });
  revalidateActExecution.mockReset();
  verifyActExecution.mockReset().mockResolvedValue({ execution: 'succeeded', verification: 'passed' });
  recordActVerifyFailureAlert.mockReset().mockResolvedValue(undefined);
  executeBuiltInPlaybookForRun.mockReset();
  readRunStatusForStop.mockReset().mockResolvedValue('running');
  recordStoppedRunSpend.mockReset().mockResolvedValue(true);
  createBreezeMcpServer.mockImplementation((getAuth: () => unknown, pre: Hooks['pre'], post: Hooks['post']) => {
    hooks.getAuth = getAuth;
    hooks.pre = pre;
    hooks.post = post;
    return { type: 'sdk', name: 'breeze', instance: {} };
  });
  scriptQuery({ assistantText: 'All good.' });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

afterAll(() => {
  __setResourceScopeRecheckClockForTests(null);
});

// ---------------------------------------------------------------------------

describe('executeAgentRun', () => {
  describe('fix memory (AI Suggested Fixes W3)', () => {
    const memory = {
      broad: false,
      proven: [{ scriptName: 'Restart spooler', builtinAction: null, fixKind: 'partner_script', scope: 'all_clients', verified: 7, attempts: 8, lastVerifiedAt: '2026-11-01T00:00:00.000Z' }],
      similarCount: 0,
    };

    it('a full alert run gets proven fixes in its task prompt, ahead of the investigate instruction', async () => {
      loadProvenFixesForRun.mockResolvedValueOnce(memory);
      seedRows();
      scriptQuery({ assistantText: 'All good.' });
      await executeAgentRun(RUN_ID);
      expect(loadProvenFixesForRun).toHaveBeenCalledTimes(1);
      expect(loadProvenFixesForRun).toHaveBeenCalledWith({ orgId: ORG_ID, partnerId: PARTNER_ID, alertId: ALERT_ID, correlationGroupId: null });
      const prompt = String((queryMock.mock.calls[0]![0] as { prompt: unknown }).prompt);
      expect(prompt).toContain('"Restart spooler" — worked 7 of 8 times');
      expect(prompt.indexOf('Restart spooler')).toBeLessThan(prompt.indexOf('Investigate this alert'));
    });

    it('verdict run keeps maxTurns 4 and gets memory in the prompt (Review Focus 3)', async () => {
      loadProvenFixesForRun.mockResolvedValueOnce(memory);
      seedRows({ profile: 'verdict' });
      scriptQuery({ toolCalls: [{ tool: 'submit_alert_verdict', input: { classification: 'actionable', confidence: 0.9, rationale: 'Known, fixable.' } }] });
      await executeAgentRun(RUN_ID);
      expect(loadProvenFixesForRun).toHaveBeenCalledTimes(1);
      expect(lastQueryOptions?.maxTurns).toBe(4);
      expect(String((queryMock.mock.calls[0]![0] as { prompt: unknown }).prompt)).toContain('Restart spooler');
    });

    it('a full run with no memory hit renders no memory section', async () => {
      seedRows();
      scriptQuery({ assistantText: 'All good.' });
      await executeAgentRun(RUN_ID);
      expect(loadProvenFixesForRun).toHaveBeenCalledTimes(1);
      expect(String((queryMock.mock.calls[0]![0] as { prompt: unknown }).prompt)).not.toContain('Proven fixes');
    });

    it('a device-less, alert-less run never looks memory up (Review Focus 5)', async () => {
      seedRows({ alertId: null, deviceId: null, triggerKind: 'manual' });
      scriptQuery({ assistantText: 'All good.' });
      await executeAgentRun(RUN_ID);
      expect(loadProvenFixesForRun).not.toHaveBeenCalled();
    });

    const GROUP_ID = '00000000-0000-4000-8000-0000000000c9';
    const groupRow = { id: GROUP_ID, memberCount: 3, noiseReductionPercent: 66, rootAlertId: ALERT_ID, metadata: { correlationTypes: ['device'] } };

    it('a group-bound verdict run looks memory up by its correlation group', async () => {
      seedRows({ profile: 'verdict', correlationGroupId: GROUP_ID });
      dbMockState.rowQueues.alert_correlation_groups = [[groupRow]];
      scriptQuery({ toolCalls: [{ tool: 'submit_alert_verdict', input: { classification: 'actionable', confidence: 0.9, rationale: 'Known, fixable.' } }] });
      await executeAgentRun(RUN_ID);
      expect(loadProvenFixesForRun).toHaveBeenCalledWith({ orgId: ORG_ID, partnerId: PARTNER_ID, alertId: ALERT_ID, correlationGroupId: GROUP_ID });
    });

    it('a correlation group that left the run org is never signatured — the run falls back to its org-pinned alert', async () => {
      seedRows({ profile: 'verdict', correlationGroupId: GROUP_ID });
      dbMockState.rowQueues.alert_correlation_groups = [[]];
      scriptQuery({ toolCalls: [{ tool: 'submit_alert_verdict', input: { classification: 'actionable', confidence: 0.9, rationale: 'Known, fixable.' } }] });
      await executeAgentRun(RUN_ID);
      expect(loadProvenFixesForRun).toHaveBeenCalledWith({ orgId: ORG_ID, partnerId: PARTNER_ID, alertId: ALERT_ID, correlationGroupId: null });
    });

    it('neither the alert nor the group is in the run org → no lookup at all', async () => {
      seedRows({ profile: 'verdict', correlationGroupId: GROUP_ID });
      dbMockState.rowQueues.alerts = [[]];
      dbMockState.rowQueues.alert_correlation_groups = [[]];
      scriptQuery({ toolCalls: [{ tool: 'submit_alert_verdict', input: { classification: 'actionable', confidence: 0.9, rationale: 'Known, fixable.' } }] });
      await executeAgentRun(RUN_ID);
      expect(loadProvenFixesForRun).not.toHaveBeenCalled();
    });

    it('an alert that is no longer in the run org is never signatured for this run', async () => {
      seedRows();
      dbMockState.rowQueues.alerts = [[]];
      scriptQuery({ assistantText: 'All good.' });
      await executeAgentRun(RUN_ID);
      expect(loadProvenFixesForRun).not.toHaveBeenCalled();
    });
  });

  it('caps provider dispatch to the durable org reservation', async () => {
    seedRows();
    reserveAiBudget.mockResolvedValueOnce({
      kind: 'reserved',
      reservationId: '00000000-0000-4000-8000-0000000000e1',
      reservedCostCents: 5,
      dailyPeriodKey: '2026-09-06',
      monthlyPeriodKey: '2026-09-01',
      status: 'active',
    });

    await executeAgentRun(RUN_ID);

    expect(lastQueryOptions?.maxBudgetUsd).toBe(0.05);
    expect(settleInvocation).toHaveBeenCalledWith(expect.objectContaining({
      orgId: ORG_ID, agentRunId: RUN_ID, userId: null, sessionId: 'session-1', sourceRef: null,
      reservationId: '00000000-0000-4000-8000-0000000000e1',
    }));
  });

  it('W11: an agent run on a claude-small model sends the ai_agents variant and settles with it', async () => {
    seedRows();
    resolveModel.mockResolvedValue(makeResolvedModel('platform', { surface: 'ai_agents', promptProfile: 'claude-small' }));
    await executeAgentRun(RUN_ID);
    expect(String(lastQueryOptions!.systemPrompt)).toMatch(/\n\n## Model Guidance\nAgent guidance\.$/);
    expect(settleInvocation).toHaveBeenCalledWith(expect.objectContaining({
      agentRunId: RUN_ID, prompt: { profile: 'claude-small', variant: 'ai_agents/claude-small@1' },
    }));
  });

  it('W11: the default profile sends the unchanged agent prompt', async () => {
    seedRows();
    await executeAgentRun(RUN_ID);
    expect(String(lastQueryOptions!.systemPrompt)).not.toContain('## Model Guidance');
    expect(settleInvocation).toHaveBeenCalledWith(expect.objectContaining({ prompt: { profile: 'claude-standard', variant: null } }));
  });

  // -------------------------------------------------------------------------
  // AI model registry W03 (Task 12): resolve, translate, fund, settle
  // -------------------------------------------------------------------------

  it('catalog agent runs send the TRANSLATED wire model through the prepareSdkChild env (legacy sent the logical id)', async () => {
    seedRows();
    const catalog = makeResolvedModel('catalog', { surface: 'ai_agents' });
    resolveModel.mockResolvedValue(catalog);
    const revoke = vi.fn();
    prepareSdkChild.mockResolvedValue({ env: { HTTPS_PROXY: 'http://127.0.0.1:9999' }, revoke });

    await executeAgentRun(RUN_ID);

    expect(lastQueryOptions!.model).toBe('anthropic/claude-sonnet-5.5');
    expect(prepareSdkChild).toHaveBeenCalledWith(catalog, {
      key: `agent-run:${RUN_ID}`, orgId: ORG_ID, aiSessionId: 'session-1',
    });
    expect(lastQueryOptions!.env).toEqual({ HTTPS_PROXY: 'http://127.0.0.1:9999' });
    // The grant never outlives the run.
    expect(revoke).toHaveBeenCalledTimes(1);
  });

  it('#11395: a gateway run under a constrained tool profile asks prepareSdkChild for compacted schemas', async () => {
    seedRows();
    const gateway = makeResolvedModel('openai_compatible', {
      surface: 'ai_agents',
      toolProfileFacts: { toolProfile: 'minimal', toolAllowlist: null, effectiveWindow: null, transport: 'gateway' },
    });
    resolveModel.mockResolvedValue(gateway);
    await executeAgentRun(RUN_ID);
    expect(prepareSdkChild).toHaveBeenCalledWith(gateway, {
      key: `agent-run:${RUN_ID}`, orgId: ORG_ID, aiSessionId: 'session-1', compactSchemas: true,
    });
    // The server advertises under the same exposure (compact descriptions; no session to read it from).
    expect(createBreezeMcpServer.mock.calls[0]?.[5]).toMatchObject({ toolExposure: { profile: 'minimal', promptMode: 'constrained' } });
    // And the ledger records it.
    expect(settleInvocation).toHaveBeenCalledWith(expect.objectContaining({
      agentRunId: RUN_ID, toolExposure: { profile: 'minimal', fingerprint: expect.stringMatching(/^[0-9a-f]{16}$/) },
    }));
  });

  it('#11395: the identity tool profile passes no toolExposure to the server (registration unchanged)', async () => {
    seedRows();
    await executeAgentRun(RUN_ID);
    expect(createBreezeMcpServer.mock.calls[0]?.[5] ?? {}).not.toHaveProperty('toolExposure');
    expect(settleInvocation).toHaveBeenCalledWith(expect.objectContaining({
      agentRunId: RUN_ID, toolExposure: { profile: 'full', fingerprint: 'full' },
    }));
  });

  it('a non-catalog run takes its child env from prepareSdkChild for the resolved connection', async () => {
    seedRows();
    await executeAgentRun(RUN_ID);
    expect(prepareSdkChild).toHaveBeenCalledWith(
      expect.objectContaining({ connection: expect.objectContaining({ kind: 'platform' }) }),
      { key: `agent-run:${RUN_ID}`, orgId: ORG_ID, aiSessionId: 'session-1' },
    );
    expect(lastQueryOptions!.env).toEqual({ CI: 'true' });
    // No working-directory override outside gateway connections.
    expect(lastQueryOptions).not.toHaveProperty('cwd');
  });

  it('W06: a gateway (openai_compatible) run spawns on the prepareSdkChild env and revokes its grants when the run ends', async () => {
    seedRows();
    const gateway = makeResolvedModel('openai_compatible', { surface: 'ai_agents' });
    resolveModel.mockResolvedValue(gateway);
    const revoke = vi.fn();
    const env = { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1/g/tok', ANTHROPIC_API_KEY: 'breeze-gateway' };
    prepareSdkChild.mockResolvedValue({ env, cwd: '/tmp/breeze-sdk-run', revoke });

    await executeAgentRun(RUN_ID);

    expect(prepareSdkChild).toHaveBeenCalledWith(gateway, {
      key: `agent-run:${RUN_ID}`, orgId: ORG_ID, aiSessionId: 'session-1',
    });
    expect(lastQueryOptions!.model).toBe('qwen2.5-coder:7b');
    expect(lastQueryOptions!.env).toEqual(env);
    // The child runs in the isolated working directory the seam handed out.
    expect(lastQueryOptions!.cwd).toBe('/tmp/breeze-sdk-run');
    expect(JSON.stringify(lastQueryOptions!.env)).not.toContain('sk-fixture-upstream');
    expect(revoke).toHaveBeenCalledTimes(1);
  });

  it('W06: a gateway child\'s query options (registry pricing for the SDK budget cap) reach query()', async () => {
    seedRows();
    resolveModel.mockResolvedValue(makeResolvedModel('openai_compatible', { surface: 'ai_agents' }));
    const managedSettings = { modelPricing: { overrides: { 'qwen2.5-coder:7b': { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } } };
    prepareSdkChild.mockResolvedValue({ env: { CI: 'true' }, cwd: '/tmp/breeze-sdk-run', queryOptions: { managedSettings }, revoke: vi.fn() });

    await executeAgentRun(RUN_ID);

    expect(lastQueryOptions!.managedSettings).toEqual(managedSettings);
    // The SDK cap stays on: it now prices the run at the offering's rates.
    expect(typeof lastQueryOptions!.maxBudgetUsd).toBe('number');
  });

  it('W06: a gateway child that cannot express its price to the SDK spawns without the SDK budget cap', async () => {
    seedRows();
    resolveModel.mockResolvedValue(makeResolvedModel('openai_compatible', { surface: 'ai_agents' }));
    prepareSdkChild.mockResolvedValue({ env: { CI: 'true' }, queryOptions: { maxBudgetUsd: undefined }, revoke: vi.fn() });

    await executeAgentRun(RUN_ID);

    expect(lastQueryOptions!.maxBudgetUsd).toBeUndefined();
  });

  it('the child grants are revoked when the SDK query throws', async () => {
    seedRows();
    const revoke = vi.fn();
    prepareSdkChild.mockResolvedValue({ env: { CI: 'true' }, revoke });
    queryMock.mockImplementation(() => { throw new Error('spawn failed'); });

    await executeAgentRun(RUN_ID);

    expect(revoke).toHaveBeenCalledTimes(1);
  });

  it('a prepareSdkChild failure dispatches nothing, releases the unused reservation and fails llm_unavailable', async () => {
    seedRows();
    resolveModel.mockResolvedValue(makeResolvedModel('openai_compatible', { surface: 'ai_agents' }));
    prepareSdkChild.mockRejectedValue(new Error('gateway could not start'));

    await executeAgentRun(RUN_ID);

    expect(queryMock).not.toHaveBeenCalled();
    expect(releaseUnusedAiBudgetReservation).toHaveBeenCalledWith({
      orgId: ORG_ID, reservationId: '00000000-0000-4000-8000-0000000000e1',
    });
    expect(finalTransition()?.patch).toMatchObject({ errorCode: 'llm_unavailable' });
  });

  it('dispatches with the resolver\'s wire params (thinking/effort) and its refusal fallback', async () => {
    seedRows();
    resolveModel.mockResolvedValue(makeResolvedModel('platform', {
      surface: 'ai_agents',
      refusalFallback: {
        offeringId: 'off-fb', displayName: 'Haiku', wireModel: 'claude-haiku-4-5',
        wireParams: { thinking: { type: 'disabled' }, betas: [], applied: {} },
        options: {}, rateSnapshot: { source: 'platform', standard: FIXTURE_STD_RATES },
      },
    }));

    await executeAgentRun(RUN_ID);

    expect(lastQueryOptions!.model).toBe('claude-sonnet-5-5');
    expect(lastQueryOptions!.fallbackModel).toBe('claude-haiku-4-5');
    expect(lastQueryOptions!.thinking).toEqual({ type: 'adaptive' });
    expect(lastQueryOptions!.effort).toBe('medium');
  });

  it('the policy offering is requested with origin policy', async () => {
    seedRows({ effective: policy({ offeringId: 'off-77' }) });

    await executeAgentRun(RUN_ID);

    expect(resolveModel).toHaveBeenCalledWith({
      partnerId: PARTNER_ID, orgId: ORG_ID, surface: 'ai_agents', role: 'analysis',
      requested: { offeringId: 'off-77', origin: 'policy' },
    });
  });

  it('reserves with the turn binding and the resolved funding', async () => {
    seedRows();
    resolveModel.mockResolvedValue(makeResolvedModel('anthropic_byok', { surface: 'ai_agents' }));

    await executeAgentRun(RUN_ID);

    expect(reserveAiBudget).toHaveBeenCalledWith(expect.objectContaining({
      orgId: ORG_ID, idempotencyKey: `ai-agent-run:${RUN_ID}`, billingSource: 'partner_key',
      binding: expect.objectContaining({ funding: 'partner_key', offeringId: 'off-1', wireModel: 'claude-sonnet-5-5' }),
    }));
  });

  it('an inflated SDK cost does not trip the per-run budget guard; the registry price does', async () => {
    seedRows({ effective: policy({ limits: { ...AI_AGENT_LIMIT_DEFAULTS, maxBudgetCentsPerRun: 10 } as AiAgentLimits }) });
    scriptQuery({
      assistantText: 'done',
      results: [resultMessage({ total_cost_usd: 500, num_turns: 1, usage: { input_tokens: 1000, output_tokens: 100 } })],
    });

    await executeAgentRun(RUN_ID);

    const final = finalTransition()!;
    expect(final.to).toBe('completed');
    expect((final.patch.outcome as AgentRunOutcome).budgetExceeded).toBeFalsy();
    // 1000 input + 100 output at the bound rate: 0.3 cents, never $500.
    expect(final.patch.costCents).toBe(Math.round(registryCents({ input: 1000, output: 100 })));
    expect(settleInvocation).toHaveBeenCalledWith(expect.objectContaining({ agentRunId: RUN_ID, userId: null, sessionId: 'session-1' }));
    const settled = settleInvocation.mock.calls[0]![0] as { usage: Array<{ model: string; tokens: Record<string, number> }> };
    expect(settled.usage).toEqual([expect.objectContaining({
      model: 'claude-sonnet-5-5', tokens: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0 },
    })]);
  });

  it('re-resolves the ADMITTED offering, and never dispatches on a funding source admission did not check (finding 6)', async () => {
    seedRows({ effective: policy({ offeringId: 'off-policy-now' }), admittedOfferingId: 'off-admitted', fundingSource: 'partner_key' });
    resolveModel.mockResolvedValue(makeResolvedModel('platform', { surface: 'ai_agents' }));

    await executeAgentRun(RUN_ID);

    expect(resolveModel).toHaveBeenCalledWith(expect.objectContaining({
      requested: { offeringId: 'off-admitted', origin: 'policy' },
    }));
    expect(queryMock).not.toHaveBeenCalled();
    expect(reserveAiBudget).not.toHaveBeenCalled();
    expect(transitionRunStatus).toHaveBeenCalledWith(RUN_ID, 'running', 'blocked', expect.objectContaining({
      errorCode: 'model_unavailable',
    }));
  });

  it('an unavailable model ends the run blocked/model_unavailable and notifies', async () => {
    seedRows();
    resolveModel.mockResolvedValue({
      ok: false, reason: 'model_unavailable', recoverable: true, offeringId: 'o',
      message: 'Model X is no longer available — choose another.',
    });

    await executeAgentRun(RUN_ID);

    expect(queryMock).not.toHaveBeenCalled();
    expect(reserveAiBudget).not.toHaveBeenCalled();
    expect(transitionRunStatus).toHaveBeenCalledWith(RUN_ID, 'running', 'blocked', expect.objectContaining({
      errorCode: 'model_unavailable',
      outcome: expect.objectContaining({ blockedReason: 'model_unavailable', message: 'Model X is no longer available — choose another.' }),
    }));
    expect(notifyModelBlocked).toHaveBeenCalledWith(expect.objectContaining({
      orgId: ORG_ID, agentId: AGENT_ID, agentName: 'Front Desk Triage', reason: 'model_unavailable',
      agent: { orgId: null, partnerId: PARTNER_ID, recipients: { userIds: [], roleIds: [] } },
    }));
    // Automations waiting on this run still hear that it ended.
    expect(publishEvent.mock.calls.map((c) => c[0])).toContain('ai.agent.run.failed');
  });

  it('connection_unavailable on a deployment with NO platform key raises the platform-key alert (same as the one-shot surfaces)', async () => {
    seedRows();
    resolveModel.mockResolvedValue({ ok: false, reason: 'connection_unavailable', recoverable: true, offeringId: null, message: 'm' });
    const savedEnv = { ...process.env };
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    delete process.env.ANTHROPIC_AUTH_TOKEN;
    try {
      await executeAgentRun(RUN_ID);
    } finally {
      process.env = savedEnv;
    }

    expect(reportPlatformKeyMissing).toHaveBeenCalledTimes(1);
    expect(transitionRunStatus).toHaveBeenCalledWith(RUN_ID, 'running', 'blocked', expect.objectContaining({ errorCode: 'model_unavailable' }));
  });

  it('connection_unavailable with a platform key configured (a broken BYOK key) raises no platform-key alert', async () => {
    seedRows();
    resolveModel.mockResolvedValue({ ok: false, reason: 'connection_unavailable', recoverable: true, offeringId: null, message: 'm' });
    const savedKey = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'sk-test';
    try {
      await executeAgentRun(RUN_ID);
    } finally {
      if (savedKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = savedKey;
    }
    expect(reportPlatformKeyMissing).not.toHaveBeenCalled();
  });

  it('registry_unavailable at dispatch blocks the run WITHOUT telling an admin the model is gone', async () => {
    seedRows();
    resolveModel.mockResolvedValue({ ok: false, reason: 'registry_unavailable', recoverable: true, offeringId: null, message: 'm' });

    await executeAgentRun(RUN_ID);

    expect(transitionRunStatus).toHaveBeenCalledWith(RUN_ID, 'running', 'blocked', expect.objectContaining({ errorCode: 'model_unavailable' }));
    expect(notifyModelBlocked).not.toHaveBeenCalled();
  });

  it('a refusal ends the run blocked/model_refused with the category in its outcome, and records what it cost', async () => {
    seedRows();
    scriptQuery({
      results: [
        { type: 'system', subtype: 'model_refusal_no_fallback', api_refusal_category: 'cyber' },
        resultMessage({ stop_reason: 'refusal', total_cost_usd: 0, num_turns: 1, usage: { input_tokens: 10_000, output_tokens: 0 } }),
      ],
    });

    await executeAgentRun(RUN_ID);

    expect(transitionRunStatus).toHaveBeenCalledWith(RUN_ID, 'running', 'blocked', expect.objectContaining({
      errorCode: 'model_refused',
      outcome: expect.objectContaining({
        blockedReason: 'model_refused', refusalCategory: 'cyber', offeringId: 'off-1', requestedModel: 'claude-sonnet-5-5',
      }),
      costCents: Math.round(registryCents({ input: 10_000 })),
      turnCount: 1,
    }));
    expect((settleInvocation.mock.calls[0]![0] as { outcome: unknown }).outcome)
      .toMatchObject({ refused: true, refusalCategory: 'cyber' });
    expect(notifyModelBlocked).toHaveBeenCalledWith(expect.objectContaining({ reason: 'model_refused' }));
  });

  it('does not create an SDK query when durable org admission denies the run', async () => {
    seedRows();
    reserveAiBudget.mockResolvedValueOnce({
      kind: 'denied', reason: 'daily_budget', message: 'Daily AI budget exhausted ($1.00)',
    });

    await executeAgentRun(RUN_ID);

    expect(queryMock).not.toHaveBeenCalled();
    expect(finalTransition()?.to).toBe('failed');
    expect(finalTransition()?.patch.errorCode).toBe('org_budget_exceeded');
  });

  it('CAS queued->running, executes a read tool, completes with cost and summary', async () => {
    seedRows();
    scriptQuery({
      toolCalls: [{ tool: 'query_devices', input: { status: 'online' } }],
      assistantText: 'Disk is at 96% because of Windows update caches.',
    });

    await executeAgentRun(RUN_ID);

    expect(transitionRunStatus.mock.calls[0]!.slice(0, 3)).toEqual([RUN_ID, 'queued', 'running']);
    expect(preVerdicts[0]).toMatchObject({ allowed: true });
    // The REAL wiring (runLoop.ts's `runTargets: run.deviceId ? [run.deviceId]
    // : []` call-site expression, not just the type) — this run seeds
    // deviceId: DEVICE_ID (seedRows' default), so export_dataset's
    // device-outside-run-targets refusal has something real to refuse
    // against. A regression here (e.g. the line reverted to always `[]`)
    // would silently widen every device-scoped run's export to the whole
    // org and nothing else in this suite would catch it.
    expect(preVerdicts[0]!.context).toMatchObject({
      runTargets: [DEVICE_ID],
      stagedBytesRemaining: expect.any(Number),
    });

    const final = finalTransition()!;
    expect(final.from).toBe('running');
    expect(final.to).toBe('completed');
    expect(final.patch.summary).toBe('Disk is at 96% because of Windows update caches.');
    expect(final.patch.costCents).toBe(25);
    expect(final.patch.turnCount).toBe(3);
    expect(final.patch.intentIds).toEqual([]);

    const outcome = final.patch.outcome as Record<string, unknown>;
    expect(outcome.executedActions).toEqual([
      expect.objectContaining({ tool: 'query_devices', result: 'ok' }),
    ]);
    expect(outcome.proposedActions).toEqual([]);

    const events = publishEvent.mock.calls.map((call) => call[0]);
    expect(events).toContain('ai.agent.run.started');
    expect(events).toContain('ai.agent.run.completed');
  });

  it('shadow: a tier-3 mutating tool becomes an intent + proposedActions entry, status awaiting_approval', async () => {
    seedRows({ effective: policy({ toolAllowlist: ['manage_services'] }) });
    scriptQuery({
      toolCalls: [{ tool: 'manage_services', input: { action: 'restart', deviceId: DEVICE_ID, serviceName: 'Spooler' } }],
      assistantText: 'Proposed a print spooler restart.',
    });

    await executeAgentRun(RUN_ID);

    expect(createActionIntent).toHaveBeenCalledTimes(1);
    const [auth, intentInput] = createActionIntent.mock.calls[0]!;
    expect((auth as { principal: { kind: string; runId: string } }).principal)
      .toMatchObject({ kind: 'ai_agent', agentId: AGENT_ID, runId: RUN_ID });
    expect(intentInput).toMatchObject({ toolName: 'manage_services', source: 'ai_agent', orgId: ORG_ID });

    // The model is told the proposal is success, not an error to route around.
    expect(preVerdicts[0]!.allowed).toBe(false);
    expect(preVerdicts[0]!.error).toMatch(/proposal/i);

    const final = finalTransition()!;
    expect(final.to).toBe('awaiting_approval');
    expect(final.patch.intentIds).toEqual([INTENT_ID]);
    const outcome = final.patch.outcome as { proposedActions: Array<Record<string, unknown>> };
    expect(outcome.proposedActions).toEqual([
      expect.objectContaining({ tool: 'manage_services', action: 'restart', intentId: INTENT_ID }),
    ]);
    expect(publishEvent.mock.calls.map((c) => c[0])).toContain('ai.agent.run.awaiting_approval');
  });

  it('shadow: a tier-2 mutating tool becomes a proposal WITHOUT an intent', async () => {
    seedRows({ effective: policy({ toolAllowlist: ['manage_alerts'] }) });
    scriptQuery({
      toolCalls: [{ tool: 'manage_alerts', input: { action: 'acknowledge', alertId: ALERT_ID } }],
      assistantText: 'Would acknowledge the alert.',
    });

    await executeAgentRun(RUN_ID);

    // Tier 2 has no action-intent path at all (createActionIntent throws
    // tier_not_tier3), so the runner must not even try.
    expect(createActionIntent).not.toHaveBeenCalled();

    const final = finalTransition()!;
    expect(final.to).toBe('completed');
    expect(final.patch.intentIds).toEqual([]);
    const outcome = final.patch.outcome as { proposedActions: Array<Record<string, unknown>> };
    expect(outcome.proposedActions).toHaveLength(1);
    expect(outcome.proposedActions[0]!.tool).toBe('manage_alerts');
    expect(outcome.proposedActions[0]!.intentId).toBeUndefined();
  });

  it('records the proposal even when the intent cannot be submitted', async () => {
    seedRows({ effective: policy({ toolAllowlist: ['manage_services'] }) });
    createActionIntent.mockRejectedValue(new Error('no_eligible_approvers'));
    scriptQuery({
      toolCalls: [{ tool: 'manage_services', input: { action: 'restart', deviceId: DEVICE_ID, serviceName: 'Spooler' } }],
      assistantText: 'done',
    });

    await executeAgentRun(RUN_ID);

    const final = finalTransition()!;
    expect(final.to).toBe('completed');
    const outcome = final.patch.outcome as { proposedActions: Array<Record<string, unknown>> };
    expect(outcome.proposedActions).toHaveLength(1);
    expect(outcome.proposedActions[0]!.intentId).toBeUndefined();
    expect(String(outcome.proposedActions[0]!.intentError)).toContain('no_eligible_approvers');
    expect(preVerdicts[0]!.error).toContain('no_eligible_approvers');
  });

  // #14490: a proposal is checked against the tool's full input schema before
  // an approval is filed, as interactive chat does (#9854). A category-only
  // disk_cleanup execute can never run, so it reaches no technician.
  it('shadow: a proposal that fails the tool input schema files no approval and returns the refusal to the model', async () => {
    seedRows({ effective: policy({ toolAllowlist: ['disk_cleanup'] }) });
    scriptQuery({
      toolCalls: [{
        tool: 'disk_cleanup',
        input: { action: 'execute', deviceId: DEVICE_ID, categories: ['trash'], maxCandidates: 20 },
      }],
      assistantText: 'Could not propose a cleanup.',
    });

    await executeAgentRun(RUN_ID);

    expect(createActionIntent).not.toHaveBeenCalled();
    expect(preVerdicts[0]!.allowed).toBe(false);
    expect(preVerdicts[0]!.error).toContain('paths are required for execute action');

    const final = finalTransition()!;
    expect(final.to).toBe('completed');
    expect(final.patch.intentIds).toEqual([]);
    const outcome = final.patch.outcome as {
      proposedActions: Array<Record<string, unknown>>;
      deniedActions: Array<{ tool: string; reason: string }>;
    };
    expect(outcome.proposedActions).toEqual([]);
    expect(outcome.deniedActions).toEqual([
      expect.objectContaining({ tool: 'disk_cleanup', reason: expect.stringContaining('paths are required for execute action') }),
    ]);
    expect(publishEvent.mock.calls.map((c) => c[0])).not.toContain('ai.agent.run.awaiting_approval');
  });

  it('shadow: a disk_cleanup execute with explicit paths from a preview still files an approval', async () => {
    seedRows({ effective: policy({ toolAllowlist: ['disk_cleanup'] }) });
    const input = {
      action: 'execute',
      deviceId: DEVICE_ID,
      cleanupRunId: '00000000-0000-4000-8000-0000000000d1',
      paths: ['C:\\Users\\Public\\AppData\\Local\\Temp\\setup.log'],
    };
    scriptQuery({
      toolCalls: [{ tool: 'disk_cleanup', input }],
      assistantText: 'Proposed a cleanup of the previewed temp file.',
    });

    await executeAgentRun(RUN_ID);

    expect(createActionIntent).toHaveBeenCalledTimes(1);
    expect(createActionIntent.mock.calls[0]![1]).toMatchObject({ toolName: 'disk_cleanup', input, source: 'ai_agent' });
    expect(preVerdicts[0]!.error).toMatch(/proposal/i);
    const final = finalTransition()!;
    expect(final.to).toBe('awaiting_approval');
    expect(final.patch.intentIds).toEqual([INTENT_ID]);
  });

  it('deny verdict surfaces as a tool error the model can read, and the run still completes', async () => {
    seedRows({ effective: policy({ toolAllowlist: [] }) });
    scriptQuery({
      toolCalls: [{ tool: 'manage_services', input: { action: 'restart', deviceId: DEVICE_ID, serviceName: 'Spooler' } }],
      assistantText: 'Could not restart; recorded the finding.',
    });

    await executeAgentRun(RUN_ID);

    expect(createActionIntent).not.toHaveBeenCalled();
    expect(preVerdicts[0]!.allowed).toBe(false);
    expect(preVerdicts[0]!.error).toMatch(/allowlist/i);

    const final = finalTransition()!;
    expect(final.to).toBe('completed');
    const outcome = final.patch.outcome as {
      deniedActions: Array<Record<string, unknown>>;
      executedActions: unknown[];
      proposedActions: unknown[];
    };
    expect(outcome.deniedActions).toHaveLength(1);
    // A denial is neither an execution nor a proposal.
    expect(outcome.executedActions).toEqual([]);
    expect(outcome.proposedActions).toEqual([]);
  });

  // #6909 review fix — the distinguishing case for the exposure/authority
  // separation `fullRunToolExposure`'s docstring calls out: `manage_patches`
  // is a MIXED tool (its `list`/`compliance` actions are read-only, so the
  // new exposure floor exposes the bare tool even with an empty allowlist)
  // but its `install` action is Tier 3 and NOT in this allowlist. If
  // `guardrailPolicy.toolAllowlist` were ever accidentally built from the
  // exposure floor instead of `effective.toolAllowlist` (the bug this test
  // guards against — `isToolAllowlisted` treats a bare-tool floor entry as
  // "every action admitted"), this call would be wrongly ALLOWED. It must
  // still be denied.
  it('a mixed tool exposed for its read-only actions still denies a non-allowlisted mutating action', async () => {
    seedRows({ effective: policy({ toolAllowlist: [] }) });
    scriptQuery({
      toolCalls: [{ tool: 'manage_patches', input: { action: 'install', deviceId: DEVICE_ID, updateIds: ['kb1'] } }],
      assistantText: 'Could not install; recorded the finding.',
    });

    await executeAgentRun(RUN_ID);

    expect(createActionIntent).not.toHaveBeenCalled();
    expect(preVerdicts[0]!.allowed).toBe(false);
    expect(preVerdicts[0]!.error).toMatch(/allowlist/i);
    const outcome = finalTransition()!.patch.outcome as { deniedActions: unknown[] };
    expect(outcome.deniedActions).toHaveLength(1);
  });

  describe('act disposition (Task 3 revalidation + Task 4 verification)', () => {
    function seedActRun() {
      return seedRows({
        effective: policy({ mode: 'act', toolAllowlist: ['manage_services'] }),
        modeAtStart: 'act',
      });
    }

    const ACT_CALL = {
      tool: 'manage_services',
      input: { action: 'restart', deviceId: DEVICE_ID, serviceName: 'Spooler' },
    };

    it('ok revalidation dispatches through the NORMAL tool path — ledger write, no action-intent — and verifies to remediated', async () => {
      seedActRun();
      revalidateActExecution.mockImplementation(async (args: Record<string, unknown>) => ({
        ok: true,
        pin: { op: args.op, target: { kind: 'service', serviceName: 'Spooler' } },
      }));
      verifyActExecution.mockResolvedValue({ execution: 'succeeded', verification: 'passed' });
      scriptQuery({ toolCalls: [ACT_CALL], assistantText: 'Restarted the spooler service.' });

      await executeAgentRun(RUN_ID);

      expect(revalidateActExecution).toHaveBeenCalledTimes(1);
      const revalidateArgs = revalidateActExecution.mock.calls[0]![0] as Record<string, unknown>;
      expect(revalidateArgs.toolName).toBe('manage_services');
      expect((revalidateArgs.run as Record<string, unknown>).deviceId).toBe(DEVICE_ID);
      // This is the ONLY execution path — through the same
      // startToolExecution/call-pairing machinery a plain 'allow' uses.
      expect(startToolExecution).toHaveBeenCalledTimes(1);
      expect(createActionIntent).not.toHaveBeenCalled();
      expect(preVerdicts[0]).toMatchObject({ allowed: true });
      expect(verifyActExecution).toHaveBeenCalledTimes(1);

      const final = finalTransition()!;
      expect(final.to).toBe('completed');
      const outcome = final.patch.outcome as AgentRunOutcome;
      expect(outcome.deniedActions).toEqual([]);
      expect(outcome.proposedActions).toEqual([]);
      expect(outcome.executedActions).toHaveLength(1);
      expect(outcome.executedActions[0]).toMatchObject({
        tool: 'manage_services',
        execution: 'succeeded',
        verification: 'passed',
        actOpKey: 'manage_services.restart',
        actTargetName: 'Spooler',
      });
      expect(outcome.runVerdict).toBe('remediated');
      expect(recordActVerifyFailureAlert).not.toHaveBeenCalled();

      // Fix-held watch scheduling (Task 3, #3828): a clean, alert-triggered,
      // act-lane, verified-passed completion is exactly the eligible shape.
      expect(scheduleFixWatch).toHaveBeenCalledTimes(1);
      const [watchRun, watchOutcome] = scheduleFixWatch.mock.calls[0]!;
      expect(watchRun).toMatchObject({ id: RUN_ID, orgId: ORG_ID, agentId: AGENT_ID, alertId: ALERT_ID, modeAtStart: 'act' });
      expect((watchOutcome as AgentRunOutcome).executedActions).toHaveLength(1);
    });

    // Review fix (PR #5780) — extended from `['alert', 'manual']` to also
    // cover `schedule` (refId = `run.scheduleId`) and `ticket` (refId =
    // `run.ticketId`), matching `stampRunCause`'s full branch set
    // (runLoop.ts:2446-2448).
    it.each([
      ['alert', ALERT_ID],
      ['manual', undefined],
      ['schedule', SCHEDULE_ID],
      ['ticket', ACT_TRIGGER_TICKET_ID],
    ] as const)('stamps the run cause on %s act executions', async (triggerKind, expectedRefId) => {
      seedRows({
        effective: policy({ mode: 'act', toolAllowlist: ['manage_services'] }),
        modeAtStart: 'act',
        triggerKind,
        alertId: triggerKind === 'alert' ? ALERT_ID : null,
        scheduleId: triggerKind === 'schedule' ? SCHEDULE_ID : null,
        ticketId: triggerKind === 'ticket' ? ACT_TRIGGER_TICKET_ID : null,
      });
      revalidateActExecution.mockImplementation(async (args: Record<string, unknown>) => ({ ok: true, pin: { op: args.op, target: { kind: 'service', serviceName: 'Spooler' } } }));
      verifyActExecution.mockResolvedValue({ execution: 'succeeded', verification: 'passed' });
      scriptQuery({ toolCalls: [ACT_CALL], assistantText: 'Restarted.' });
      await executeAgentRun(RUN_ID);
      const action = (finalTransition()!.patch.outcome as AgentRunOutcome).executedActions[0];
      expect(action?.triggerKind).toBe(triggerKind);
      expect(action?.triggerRefId).toBe(expectedRefId);
    });

    it('deny revalidation NEVER dispatches — no ledger write, no proposal, recorded as a denial', async () => {
      seedActRun();
      revalidateActExecution.mockResolvedValue({ ok: false, deny: 'Agent is disabled' });
      scriptQuery({ toolCalls: [ACT_CALL], assistantText: 'Could not restart; recorded the finding.' });

      await executeAgentRun(RUN_ID);

      expect(startToolExecution).not.toHaveBeenCalled();
      expect(createActionIntent).not.toHaveBeenCalled();
      expect(preVerdicts[0]).toEqual({ allowed: false, error: 'Agent is disabled' });

      const final = finalTransition()!;
      expect(final.to).toBe('completed');
      const outcome = final.patch.outcome as AgentRunOutcome;
      expect(outcome.deniedActions).toEqual([{ tool: 'manage_services', reason: 'Agent is disabled' }]);
      expect(outcome.executedActions).toEqual([]);
      expect(outcome.proposedActions).toEqual([]);
      expect(outcome.runVerdict).toBe('no_action');
    });

    it('downgrade (drift act→shadow, or cap exhaustion) records a PROPOSAL — never executes', async () => {
      seedActRun();
      revalidateActExecution.mockResolvedValue({ ok: false, downgrade: 'propose' });
      scriptQuery({ toolCalls: [ACT_CALL], assistantText: 'Proposed a restart for review.' });

      await executeAgentRun(RUN_ID);

      expect(startToolExecution).not.toHaveBeenCalled();
      // manage_services:restart is Tier 3 — same intent path an ordinary
      // shadow-mode proposal takes.
      expect(createActionIntent).toHaveBeenCalledTimes(1);
      expect(preVerdicts[0]).toEqual({ allowed: false, error: PROPOSAL_RECORDED_TEXT });

      const final = finalTransition()!;
      // A pending action-intent leaves the run 'awaiting_approval' — same
      // terminal status an ordinary shadow-mode Tier-3 proposal produces.
      expect(final.to).toBe('awaiting_approval');
      const outcome = final.patch.outcome as AgentRunOutcome;
      expect(outcome.proposedActions).toHaveLength(1);
      expect(outcome.proposedActions[0]!.tool).toBe('manage_services');
      expect(outcome.proposedActions[0]!.intentId).toBe(INTENT_ID);
      expect(outcome.executedActions).toEqual([]);
      expect(outcome.deniedActions).toEqual([]);
      expect(outcome.runVerdict).toBe('no_action');

      // Fix-held watch scheduling only ever runs off a 'completed' finish —
      // `awaiting_approval` never schedules one (Task 3, #3828).
      expect(scheduleFixWatch).not.toHaveBeenCalled();
    });

    it('#3826 cheap nonblocking fix: a downgrade carrying a normalizeTarget reason threads it onto the recorded proposal', async () => {
      seedActRun();
      revalidateActExecution.mockResolvedValue({
        ok: false, downgrade: 'propose', reason: 'serviceName is required',
      });
      scriptQuery({ toolCalls: [ACT_CALL], assistantText: 'Proposed a restart for review.' });

      await executeAgentRun(RUN_ID);

      const final = finalTransition()!;
      const outcome = final.patch.outcome as AgentRunOutcome;
      expect(outcome.proposedActions).toHaveLength(1);
      expect((outcome.proposedActions[0] as { downgradeReason?: string }).downgradeReason)
        .toBe('serviceName is required');
    });

    it('verification failure raises the rule-less alert and rolls up to needs_attention', async () => {
      seedActRun();
      revalidateActExecution.mockImplementation(async (args: Record<string, unknown>) => ({
        ok: true,
        pin: { op: args.op, target: { kind: 'service', serviceName: 'Spooler' } },
      }));
      verifyActExecution.mockResolvedValue({
        execution: 'succeeded', verification: 'failed', verifyDetail: 'service status is "stopped"',
      });
      scriptQuery({ toolCalls: [ACT_CALL], assistantText: 'Restarted the spooler service.' });

      await executeAgentRun(RUN_ID);

      expect(recordActVerifyFailureAlert).toHaveBeenCalledTimes(1);
      const alertArgs = recordActVerifyFailureAlert.mock.calls[0]![0] as Record<string, unknown>;
      expect((alertArgs.run as Record<string, unknown>).deviceId).toBe(DEVICE_ID);
      expect((alertArgs.op as Record<string, unknown>).key).toBe('manage_services.restart');
      expect(alertArgs.detail).toBe('service status is "stopped"');

      const final = finalTransition()!;
      const outcome = final.patch.outcome as AgentRunOutcome;
      expect(outcome.executedActions[0]).toMatchObject({ execution: 'succeeded', verification: 'failed' });
      expect(outcome.runVerdict).toBe('needs_attention');
    });

    // Review fix: `safePostToolUse` (aiAgentSdkTools.ts) caps the WHOLE
    // post-hook at POST_TOOL_USE_TIMEOUT_MS (10s), but the pre-fix code only
    // pushed the executed-action entry into `outcome.executedActions` AFTER
    // `await verifyActExecution(...)` resolved. A verify read slow enough to
    // trip that outer cap (its OWN budget is a separate, longer 30s) would
    // then lose the entire execution record — the action really ran, but
    // `outcome` never learns about it. This test drives
    // `createAgentRunPostToolUse` directly (bypassing the full SDK-mocked
    // harness, which currently calls the hook with no timeout wrapper at
    // all — see the file-level comment) and proves the entry lands
    // synchronously, before verification has any chance to resolve.
    it('records the executed-action entry BEFORE awaiting verification, so a slow verify read can never lose it', async () => {
      let resolveVerify!: (v: { execution: string; verification: string }) => void;
      verifyActExecution.mockReset().mockImplementation(
        () => new Promise((resolve) => { resolveVerify = resolve; }),
      );

      const outcome: AgentRunOutcome = {
        proposedActions: [], executedActions: [], deniedActions: [], toolExecutionCount: 0,
      };
      const actPin = {
        op: { key: 'manage_services.restart' },
        target: { kind: 'service' as const, serviceName: 'Spooler' },
      };
      const pairing = createAgentRunCallPairing();
      pairing.byToolUseId.set('toolu_1', { executionId: 'exec-1', actPin: actPin as never });

      const post = createAgentRunPostToolUse({
        outcome, pairing,
        run: { id: RUN_ID, orgId: ORG_ID, agentId: AGENT_ID, deviceId: DEVICE_ID },
        agentUserId: USER_A,
      } as never);

      const pending = post('manage_services', { action: 'restart' }, '{"ok":true}', false, 5, undefined, undefined, 'toolu_1');
      // Flush pending microtasks WITHOUT resolving verifyActExecution's
      // promise — this is the moment a real 10s post-hook timeout would fire.
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();

      expect(outcome.executedActions).toHaveLength(1);
      expect(outcome.executedActions[0]).toMatchObject({
        tool: 'manage_services', executionId: 'exec-1', result: 'ok',
      });
      expect(outcome.executedActions[0]!.verification).toBeUndefined();
      expect(outcome.toolExecutionCount).toBe(1);

      resolveVerify({ execution: 'succeeded', verification: 'passed' });
      await pending;

      // Same object, mutated in place — never a second entry.
      expect(outcome.executedActions).toHaveLength(1);
      expect(outcome.executedActions[0]).toMatchObject({ execution: 'succeeded', verification: 'passed' });
    });

    it('an unmatched mutation under act mode still proposes exactly like shadow (no revalidation call)', async () => {
      // execute_command has NO manifest entry — resolveActOperation returns
      // null, so checkAgentGuardrails itself returns 'propose', and the
      // pre-hook must never call revalidateActExecution for it.
      seedRows({
        effective: policy({ mode: 'act', toolAllowlist: ['execute_command'] }),
        modeAtStart: 'act',
      });
      scriptQuery({
        toolCalls: [{ tool: 'execute_command', input: { deviceId: DEVICE_ID, commandType: 'restart_service', payload: {} } }],
        assistantText: 'Proposed a restart for review.',
      });

      await executeAgentRun(RUN_ID);

      expect(revalidateActExecution).not.toHaveBeenCalled();
      expect(createActionIntent).toHaveBeenCalledTimes(1);
      expect(preVerdicts[0]).toEqual({ allowed: false, error: PROPOSAL_RECORDED_TEXT });
    });

    // #8163: the SDK runs MCP tool calls concurrently, so two calls of the
    // SAME tool in one turn can finish in the opposite order they started.
    // The post hook must pair each result with ITS OWN pre-call state (ledger
    // row + act pin) by the SDK tool_use id, not by per-name FIFO position.
    describe('pairs each result with its own pre-call state by SDK tool_use id (#8163)', () => {
      const CALL_A = { tool: 'manage_services', input: { action: 'restart', deviceId: DEVICE_ID, serviceName: 'Spooler' } };
      const CALL_B = { tool: 'manage_services', input: { action: 'restart', deviceId: DEVICE_ID, serviceName: 'W32Time' } };

      function pinFromInput() {
        revalidateActExecution.mockImplementation(async (args: Record<string, unknown>) => {
          const serviceName = (args.input as { serviceName: string }).serviceName;
          if (serviceName === 'Forbidden') return { ok: false, deny: 'Forbidden service' };
          return { ok: true, pin: { op: args.op, target: { kind: 'service', serviceName } } };
        });
        // Verification passes only when the output being verified is the
        // output of the call the pin was taken for — a swapped pairing shows
        // up as a failed verification (and a false alert).
        verifyActExecution.mockImplementation(async (args: Record<string, unknown>) => {
          const pinned = (args.pin as { target: { serviceName: string } }).target.serviceName;
          const restarted = (JSON.parse(args.toolOutput as string) as { restarted?: string }).restarted;
          return pinned === restarted
            ? { execution: 'succeeded', verification: 'passed' }
            : { execution: 'succeeded', verification: 'failed', verifyDetail: `pin ${pinned} != output ${restarted}` };
        });
      }

      /** Replaces the scripted SDK turn with `body`, then a success result. */
      function scriptTurn(body: () => Promise<void>) {
        queryMock.mockImplementation((params: { prompt: unknown; options: Record<string, unknown> }) => {
          lastQueryOptions = params.options;
          const generator = (async function* () {
            await body();
            const result = resultMessage();
            yielded.push(result);
            yield result;
          })();
          return Object.assign(generator, { close: closeMock, interrupt: vi.fn() });
        });
      }

      /** pre(A), pre(B), then post(B) BEFORE post(A) — the out-of-order race. */
      function scriptOutOfOrder(ids: { a?: string; b?: string }) {
        scriptTurn(async () => {
          preVerdicts.push(await hooks.pre!(CALL_A.tool, CALL_A.input, undefined, ids.a));
          preVerdicts.push(await hooks.pre!(CALL_B.tool, CALL_B.input, undefined, ids.b));
          await hooks.post!(CALL_B.tool, CALL_B.input, '{"restarted":"W32Time"}', false, 7, undefined, undefined, ids.b);
          await hooks.post!(CALL_A.tool, CALL_A.input, '{"restarted":"Spooler"}', false, 50, undefined, undefined, ids.a);
        });
      }

      function completedRows() {
        return completeToolExecution.mock.calls.map(([c]) => c);
      }

      function missingIdReports() {
        return captureMessage.mock.calls.filter(
          ([, opts]) => (opts as { eventCode?: string } | undefined)?.eventCode === 'ai_tool_use_id_missing');
      }

      it('second call finishing first: each ledger row, pin and verification stays with its own call', async () => {
        seedActRun();
        pinFromInput();
        scriptOutOfOrder({ a: 'toolu_A', b: 'toolu_B' });

        await executeAgentRun(RUN_ID);

        expect(preVerdicts).toMatchObject([{ allowed: true }, { allowed: true }]);
        // startToolExecution ran A then B, so A owns exec-1 and B owns exec-2.
        expect(completedRows()).toEqual([
          { executionId: 'exec-2', isError: false, durationMs: 7 },
          { executionId: 'exec-1', isError: false, durationMs: 50 },
        ]);
        const verifiedPairs = verifyActExecution.mock.calls.map(([c]) => [
          (c as { pin: { target: { serviceName: string } } }).pin.target.serviceName,
          (c as { toolOutput: string }).toolOutput,
        ]);
        expect(verifiedPairs).toEqual([
          ['W32Time', '{"restarted":"W32Time"}'],
          ['Spooler', '{"restarted":"Spooler"}'],
        ]);
        expect(recordActVerifyFailureAlert).not.toHaveBeenCalled();

        const outcome = finalTransition()!.patch.outcome as AgentRunOutcome;
        expect(outcome.executedActions).toMatchObject([
          { executionId: 'exec-2', durationMs: 7, verification: 'passed', actTargetName: 'W32Time' },
          { executionId: 'exec-1', durationMs: 50, verification: 'passed', actTargetName: 'Spooler' },
        ]);
        expect(outcome.runVerdict).toBe('remediated');
        expect(missingIdReports()).toEqual([]);
      });

      it('a denied same-name call\'s result echo never consumes the allowed call\'s ledger row or pin', async () => {
        seedActRun();
        pinFromInput();
        const DENIED = { tool: 'manage_services', input: { action: 'restart', deviceId: DEVICE_ID, serviceName: 'Forbidden' } };
        scriptTurn(async () => {
          preVerdicts.push(await hooks.pre!(CALL_A.tool, CALL_A.input, undefined, 'toolu_A'));
          const denied = await hooks.pre!(DENIED.tool, DENIED.input, undefined, 'toolu_D');
          preVerdicts.push(denied);
          // makeToolHandler publishes a denial through postToolUse at once,
          // while the allowed sibling is still running.
          await hooks.post!(DENIED.tool, DENIED.input, JSON.stringify({ error: denied.error }), true, 0, undefined, undefined, 'toolu_D');
          await hooks.post!(CALL_A.tool, CALL_A.input, '{"restarted":"Spooler"}', false, 50, undefined, undefined, 'toolu_A');
        });

        await executeAgentRun(RUN_ID);

        expect(preVerdicts).toMatchObject([{ allowed: true }, { allowed: false }]);
        expect(completedRows()).toEqual([{ executionId: 'exec-1', isError: false, durationMs: 50 }]);
        expect(verifyActExecution).toHaveBeenCalledTimes(1);
        expect((verifyActExecution.mock.calls[0]![0] as { toolOutput: string }).toolOutput).toBe('{"restarted":"Spooler"}');
        expect(recordActVerifyFailureAlert).not.toHaveBeenCalled();
        const outcome = finalTransition()!.patch.outcome as AgentRunOutcome;
        expect(outcome.executedActions).toMatchObject([{ executionId: 'exec-1', result: 'ok', actTargetName: 'Spooler' }]);
      });

      it('a successful result whose tool_use id has no pre-call state is logged, not silently dropped', async () => {
        const outcome: AgentRunOutcome = {
          proposedActions: [], executedActions: [], deniedActions: [], toolExecutionCount: 0,
        };
        const post = createAgentRunPostToolUse({
          outcome, pairing: createAgentRunCallPairing(),
          run: { id: RUN_ID, orgId: ORG_ID, agentId: AGENT_ID, deviceId: DEVICE_ID },
          agentUserId: USER_A,
        } as never);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
          // A denial/proposal echo (isError) with an unknown id is expected and quiet…
          await post('manage_services', {}, '{"error":"denied"}', true, 0, undefined, undefined, 'toolu_denied');
          expect(warn).not.toHaveBeenCalled();
          // …but a SUCCESS with an unknown id means a real execution lost its state.
          await post('manage_services', {}, '{"ok":true}', false, 5, undefined, undefined, 'toolu_orphan');
          expect(warn).toHaveBeenCalledTimes(1);
          expect(String(warn.mock.calls[0]![0])).toMatch(/no pre-call state/);
        } finally {
          warn.mockRestore();
        }
        expect(outcome.executedActions).toEqual([]);
        expect(completeToolExecution).not.toHaveBeenCalled();
      });

      it('keeps the null ledger-write sentinel per call: a failed write never borrows a sibling\'s row', async () => {
        seedActRun();
        pinFromInput();
        // A's ledger write fails (null sentinel); B's succeeds.
        startToolExecution.mockReset()
          .mockRejectedValueOnce(new Error('ledger down'))
          .mockResolvedValueOnce('exec-B');
        const err = vi.spyOn(console, 'error').mockImplementation(() => {});
        scriptOutOfOrder({ a: 'toolu_A', b: 'toolu_B' });

        try {
          await executeAgentRun(RUN_ID);
        } finally {
          err.mockRestore();
        }

        expect(completedRows()).toEqual([{ executionId: 'exec-B', isError: false, durationMs: 7 }]);
        const outcome = finalTransition()!.patch.outcome as AgentRunOutcome;
        expect(outcome.executedActions).toMatchObject([
          { executionId: 'exec-B', actTargetName: 'W32Time', verification: 'passed' },
          { executionId: '(inline)', actTargetName: 'Spooler', verification: 'passed' },
        ]);
        expect(recordActVerifyFailureAlert).not.toHaveBeenCalled();
      });

      it('without the SDK id falls back to per-name FIFO and warns + reports once per run', async () => {
        seedActRun();
        pinFromInput();
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        // In-order completion: the FIFO fallback pairs these correctly.
        scriptTurn(async () => {
          preVerdicts.push(await hooks.pre!(CALL_A.tool, CALL_A.input));
          preVerdicts.push(await hooks.pre!(CALL_B.tool, CALL_B.input));
          await hooks.post!(CALL_A.tool, CALL_A.input, '{"restarted":"Spooler"}', false, 50);
          await hooks.post!(CALL_B.tool, CALL_B.input, '{"restarted":"W32Time"}', false, 7);
        });

        let missingIdWarnings: unknown[][];
        try {
          await executeAgentRun(RUN_ID);
          missingIdWarnings = warn.mock.calls.filter(([msg]) => /without the SDK tool_use id/.test(String(msg)));
        } finally {
          warn.mockRestore();
        }

        expect(completedRows()).toEqual([
          { executionId: 'exec-1', isError: false, durationMs: 50 },
          { executionId: 'exec-2', isError: false, durationMs: 7 },
        ]);
        expect(recordActVerifyFailureAlert).not.toHaveBeenCalled();
        expect(missingIdReports()).toHaveLength(1);
        expect(missingIdWarnings).toHaveLength(1);
        expect(String(missingIdWarnings[0]![0])).toMatch(/agent run/);
      });
    });
  });

  describe('execute_playbook (built-in) routes to the deterministic executor (Task 5, #3826)', () => {
    function seedActRun() {
      return seedRows({
        effective: policy({ mode: 'act', toolAllowlist: ['execute_playbook'] }),
        modeAtStart: 'act',
      });
    }

    const PLAYBOOK_ID = '00000000-0000-4000-8000-0000000000e1';
    const PLAYBOOK_CALL = {
      tool: 'execute_playbook',
      input: { playbookId: PLAYBOOK_ID, deviceId: DEVICE_ID, variables: { serviceName: 'Spooler' } },
    };

    it('ok revalidation routes to the executor instead of the SDK stub — no ledger write, no allow', async () => {
      seedActRun();
      revalidateActExecution.mockImplementation(async (args: Record<string, unknown>) => ({
        ok: true,
        pin: {
          op: args.op, target: { kind: 'playbook', playbookId: PLAYBOOK_ID }, playbookDigest: 'digest-abc',
        },
      }));
      executeBuiltInPlaybookForRun.mockResolvedValue({
        execution: 'succeeded', verification: 'passed', playbookExecutionId: 'pbexec-1',
        playbookName: 'Service Restart with Health Check', summary: 'Built-in playbook ran and verified.',
      });
      scriptQuery({ toolCalls: [PLAYBOOK_CALL], assistantText: 'Ran the built-in service restart playbook.' });

      await executeAgentRun(RUN_ID);

      expect(executeBuiltInPlaybookForRun).toHaveBeenCalledTimes(1);
      const execArgs = executeBuiltInPlaybookForRun.mock.calls[0]![0] as Record<string, unknown>;
      expect(execArgs.playbookId).toBe(PLAYBOOK_ID);
      expect(execArgs.expectedDigest).toBe('digest-abc');
      expect(execArgs.variables).toEqual({ serviceName: 'Spooler' });
      expect(typeof execArgs.deadlineMs).toBe('number');
      expect((execArgs.reserved as { count: number }).count).toBeDefined();
      expect((execArgs.run as Record<string, unknown>).deviceId).toBe(DEVICE_ID);

      // The SDK stub never dispatches for this op — no ledger write, and the
      // pre-hook returns allowed:false (the model reads the executor's own
      // success-shaped summary as the tool result).
      expect(startToolExecution).not.toHaveBeenCalled();
      expect(preVerdicts[0]).toEqual({ allowed: false, error: 'Built-in playbook ran and verified.' });

      const final = finalTransition()!;
      expect(final.to).toBe('completed');
      const outcome = final.patch.outcome as AgentRunOutcome;
      expect(outcome.deniedActions).toEqual([]);
      expect(outcome.proposedActions).toEqual([]);
      expect(outcome.executedActions).toHaveLength(1);
      expect(outcome.executedActions[0]).toMatchObject({
        tool: 'execute_playbook',
        executionId: '(inline)',
        result: 'ok',
        execution: 'succeeded',
        verification: 'passed',
        actOpKey: 'execute_playbook',
        actTargetName: PLAYBOOK_ID,
      });
      expect(outcome.toolExecutionCount).toBe(1);
      expect(outcome.runVerdict).toBe('remediated');
      expect(recordActVerifyFailureAlert).not.toHaveBeenCalled();
    });

    it('verification failure from the executor raises the rule-less alert and rolls up to needs_attention', async () => {
      seedActRun();
      revalidateActExecution.mockImplementation(async (args: Record<string, unknown>) => ({
        ok: true,
        pin: {
          op: args.op, target: { kind: 'playbook', playbookId: PLAYBOOK_ID }, playbookDigest: 'digest-abc',
        },
      }));
      executeBuiltInPlaybookForRun.mockResolvedValue({
        execution: 'succeeded', verification: 'failed', verifyDetail: 'service status is "stopped"',
        playbookExecutionId: 'pbexec-2', playbookName: 'Service Restart with Health Check',
        summary: 'Built-in playbook ran but did not verify.',
      });
      scriptQuery({ toolCalls: [PLAYBOOK_CALL], assistantText: 'Ran the built-in service restart playbook.' });

      await executeAgentRun(RUN_ID);

      expect(recordActVerifyFailureAlert).toHaveBeenCalledTimes(1);
      const alertArgs = recordActVerifyFailureAlert.mock.calls[0]![0] as Record<string, unknown>;
      expect((alertArgs.run as Record<string, unknown>).deviceId).toBe(DEVICE_ID);
      expect((alertArgs.op as Record<string, unknown>).key).toBe('execute_playbook');
      expect(alertArgs.detail).toBe('service status is "stopped"');

      const final = finalTransition()!;
      const outcome = final.patch.outcome as AgentRunOutcome;
      expect(outcome.executedActions[0]).toMatchObject({ execution: 'succeeded', verification: 'failed' });
      expect(outcome.runVerdict).toBe('needs_attention');
    });

    it('a custom (non-built-in) playbook downgrades to a proposal — the executor is never called', async () => {
      seedActRun();
      revalidateActExecution.mockResolvedValue({ ok: false, downgrade: 'propose' });
      scriptQuery({ toolCalls: [PLAYBOOK_CALL], assistantText: 'Proposed the playbook for review.' });

      await executeAgentRun(RUN_ID);

      expect(executeBuiltInPlaybookForRun).not.toHaveBeenCalled();
      expect(startToolExecution).not.toHaveBeenCalled();
      expect(preVerdicts[0]).toEqual({ allowed: false, error: PROPOSAL_RECORDED_TEXT });

      const final = finalTransition()!;
      const outcome = final.patch.outcome as AgentRunOutcome;
      expect(outcome.proposedActions).toHaveLength(1);
      expect(outcome.proposedActions[0]!.tool).toBe('execute_playbook');
      expect(outcome.executedActions).toEqual([]);
    });
  });

  describe('finishRun — P2-5 act-execution op evidence (#4192, Task 6)', () => {
    const ACT_CALL = {
      tool: 'manage_services',
      input: { action: 'restart', deviceId: DEVICE_ID, serviceName: 'Spooler' },
    };

    function seedActRun() {
      return seedRows({
        effective: policy({ mode: 'act', toolAllowlist: ['manage_services', 'disk_cleanup'] }),
        modeAtStart: 'act',
      });
    }

    it('an executed, verified action gets one "executed" row keyed by its index — no extra "verified" row when a watch was scheduled', async () => {
      seedActRun();
      scheduleFixWatch.mockResolvedValueOnce('watch-1');
      revalidateActExecution.mockImplementation(async (args: Record<string, unknown>) => ({
        ok: true, pin: { op: args.op, target: { kind: 'service', serviceName: 'Spooler' } },
      }));
      verifyActExecution.mockResolvedValue({ execution: 'succeeded', verification: 'passed' });
      scriptQuery({ toolCalls: [ACT_CALL], assistantText: 'Restarted the spooler service.' });

      await executeAgentRun(RUN_ID);

      expect(insertOpEvidence).toHaveBeenCalledTimes(1);
      const rows = insertOpEvidence.mock.calls[0]![0] as Array<Record<string, unknown>>;
      expect(rows).toEqual([
        expect.objectContaining({
          orgId: ORG_ID, agentId: AGENT_ID, namespace: 'act_op', opKey: 'manage_services.restart',
          ruleId: null, sourceKind: 'act_execution', sourceId: `${RUN_ID}:0`, metric: 'executed', runId: RUN_ID,
        }),
      ]);
    });

    it('when scheduleFixWatch returns null (no watch will ever verify this run), an executed action ALSO gets a "verified" row on the SAME source id', async () => {
      seedActRun();
      scheduleFixWatch.mockResolvedValueOnce(null);
      revalidateActExecution.mockImplementation(async (args: Record<string, unknown>) => ({
        ok: true, pin: { op: args.op, target: { kind: 'service', serviceName: 'Spooler' } },
      }));
      verifyActExecution.mockResolvedValue({ execution: 'succeeded', verification: 'passed' });
      scriptQuery({ toolCalls: [ACT_CALL], assistantText: 'Restarted the spooler service.' });

      await executeAgentRun(RUN_ID);

      const rows = insertOpEvidence.mock.calls[0]![0] as Array<Record<string, unknown>>;
      expect(rows).toEqual([
        expect.objectContaining({ metric: 'executed', sourceId: `${RUN_ID}:0`, opKey: 'manage_services.restart' }),
        expect.objectContaining({ metric: 'verified', sourceId: `${RUN_ID}:0`, opKey: 'manage_services.restart' }),
      ]);
    });

    it('two executed actions with distinct actOpKeys get the metric for THEIR OWN index — a wrong-index bug would surface here', async () => {
      seedActRun();
      scheduleFixWatch.mockResolvedValueOnce('watch-1');
      revalidateActExecution.mockImplementation(async (args: Record<string, unknown>) => {
        const op = args.op as { key: string };
        const target = op.key === 'manage_services.restart'
          ? { kind: 'service' as const, serviceName: 'Spooler' }
          : { kind: 'disk_cleanup' as const, cleanupRunId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', paths: ['C:\\Temp'] };
        return { ok: true, pin: { op, target } };
      });
      verifyActExecution.mockImplementation(async (args: Record<string, unknown>) => {
        const pin = args.pin as { op: { key: string } };
        return pin.op.key === 'manage_services.restart'
          ? { execution: 'succeeded', verification: 'passed' }
          : { execution: 'succeeded', verification: 'failed', verifyDetail: 'disk usage did not improve' };
      });
      scriptQuery({
        toolCalls: [
          ACT_CALL,
          { tool: 'disk_cleanup', input: { action: 'execute', deviceId: DEVICE_ID, paths: ['C:\\Temp'] } },
        ],
        assistantText: 'Restarted the spooler service and cleaned up disk space.',
      });

      await executeAgentRun(RUN_ID);

      const rows = insertOpEvidence.mock.calls[0]![0] as Array<Record<string, unknown>>;
      // `disk_cleanup.execute` dispatched successfully (`execution: 'succeeded'`)
      // but its own verification failed — per plan line 84 (C4 amendment)
      // `executed` and `failed` are independent rules, so it earns BOTH rows
      // on the SAME sourceId, not `failed` alone.
      expect(rows).toEqual([
        expect.objectContaining({ opKey: 'manage_services.restart', metric: 'executed', sourceId: `${RUN_ID}:0` }),
        expect.objectContaining({ opKey: 'disk_cleanup.execute', metric: 'executed', sourceId: `${RUN_ID}:1` }),
        expect.objectContaining({ opKey: 'disk_cleanup.execute', metric: 'failed', sourceId: `${RUN_ID}:1` }),
      ]);
    });

    it('a dispatch that succeeded but whose own verification failed gets BOTH "executed" and "failed" rows — never "executed" alone', async () => {
      seedActRun();
      scheduleFixWatch.mockResolvedValueOnce('watch-1');
      revalidateActExecution.mockImplementation(async (args: Record<string, unknown>) => ({
        ok: true, pin: { op: args.op, target: { kind: 'disk_cleanup' as const, cleanupRunId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', paths: ['C:\\Temp'] } },
      }));
      verifyActExecution.mockResolvedValue({
        execution: 'succeeded', verification: 'failed', verifyDetail: 'disk usage did not improve',
      });
      scriptQuery({
        toolCalls: [{ tool: 'disk_cleanup', input: { action: 'execute', deviceId: DEVICE_ID, paths: ['C:\\Temp'] } }],
        assistantText: 'Attempted disk cleanup.',
      });

      await executeAgentRun(RUN_ID);

      const rows = insertOpEvidence.mock.calls[0]![0] as Array<Record<string, unknown>>;
      expect(rows).toEqual([
        expect.objectContaining({ opKey: 'disk_cleanup.execute', metric: 'executed', sourceId: `${RUN_ID}:0` }),
        expect.objectContaining({ opKey: 'disk_cleanup.execute', metric: 'failed', sourceId: `${RUN_ID}:0` }),
      ]);
    });

    it('when scheduleFixWatch returns null, a dispatch whose own verification failed is credited "failed" but NEVER "verified" even though it earns "executed"', async () => {
      seedActRun();
      scheduleFixWatch.mockResolvedValueOnce(null);
      revalidateActExecution.mockImplementation(async (args: Record<string, unknown>) => ({
        ok: true, pin: { op: args.op, target: { kind: 'service', serviceName: 'Spooler' } },
      }));
      verifyActExecution.mockResolvedValue({
        execution: 'succeeded', verification: 'failed', verifyDetail: 'service did not stay up',
      });
      scriptQuery({ toolCalls: [ACT_CALL], assistantText: 'Restarted the spooler service.' });

      await executeAgentRun(RUN_ID);

      const rows = insertOpEvidence.mock.calls[0]![0] as Array<Record<string, unknown>>;
      const metrics = rows.map((r) => r.metric).sort();
      expect(metrics).toEqual(['executed', 'failed']);
      expect(rows.every((r) => r.sourceId === `${RUN_ID}:0`)).toBe(true);
    });

    it.each(['timeout', 'unknown'] as const)(
      'an execution that %s gets a "failed" row — attempted but never resolved cleanly, per isFixWatchEligible\'s "not clean" rule',
      async (executionState) => {
        seedActRun();
        revalidateActExecution.mockImplementation(async (args: Record<string, unknown>) => ({
          ok: true, pin: { op: args.op, target: { kind: 'service', serviceName: 'Spooler' } },
        }));
        verifyActExecution.mockResolvedValue({ execution: executionState, verification: 'inconclusive' });
        scriptQuery({ toolCalls: [ACT_CALL], assistantText: 'Attempted a restart.' });

        await executeAgentRun(RUN_ID);

        const rows = insertOpEvidence.mock.calls[0]![0] as Array<Record<string, unknown>>;
        expect(rows).toEqual([
          expect.objectContaining({ metric: 'failed', opKey: 'manage_services.restart', sourceId: `${RUN_ID}:0` }),
        ]);
      },
    );

    it('a failed execution gets a "failed" row, never "executed"', async () => {
      seedActRun();
      revalidateActExecution.mockImplementation(async (args: Record<string, unknown>) => ({
        ok: true, pin: { op: args.op, target: { kind: 'service', serviceName: 'Spooler' } },
      }));
      verifyActExecution.mockResolvedValue({ execution: 'failed', verification: 'inconclusive' });
      scriptQuery({ toolCalls: [ACT_CALL], assistantText: 'Attempted a restart.' });

      await executeAgentRun(RUN_ID);

      const rows = insertOpEvidence.mock.calls[0]![0] as Array<Record<string, unknown>>;
      expect(rows).toEqual([
        expect.objectContaining({ metric: 'failed', opKey: 'manage_services.restart', sourceId: `${RUN_ID}:0` }),
      ]);
    });

    it('an inconclusive/skipped verification writes nothing extra beyond the base metric', async () => {
      seedActRun();
      revalidateActExecution.mockImplementation(async (args: Record<string, unknown>) => ({
        ok: true, pin: { op: args.op, target: { kind: 'service', serviceName: 'Spooler' } },
      }));
      verifyActExecution.mockResolvedValue({ execution: 'succeeded', verification: 'inconclusive' });
      scheduleFixWatch.mockResolvedValueOnce('watch-1');
      scriptQuery({ toolCalls: [ACT_CALL], assistantText: 'Restarted the spooler service.' });

      await executeAgentRun(RUN_ID);

      const rows = insertOpEvidence.mock.calls[0]![0] as Array<Record<string, unknown>>;
      expect(rows).toEqual([
        expect.objectContaining({ metric: 'executed', sourceId: `${RUN_ID}:0` }),
      ]);
    });

    it('a run with no act-lane executions never calls insertOpEvidence', async () => {
      seedRows();
      scriptQuery({
        toolCalls: [{ tool: 'query_devices', input: { status: 'online' } }],
        assistantText: 'Queried devices.',
      });

      await executeAgentRun(RUN_ID);

      expect(insertOpEvidence).not.toHaveBeenCalled();
    });

    it('!moved (finishRun loses the terminal CAS) writes no op evidence', async () => {
      seedActRun();
      // First call is the queued->running CAS (must succeed so a session gets
      // created); the second is finishRun's running->completed CAS, which
      // loses to a competing executor here — same shape as the existing
      // "still reconciles ... when finishRun loses the CAS" test above.
      transitionRunStatus.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
      revalidateActExecution.mockImplementation(async (args: Record<string, unknown>) => ({
        ok: true, pin: { op: args.op, target: { kind: 'service', serviceName: 'Spooler' } },
      }));
      verifyActExecution.mockResolvedValue({ execution: 'succeeded', verification: 'passed' });
      scriptQuery({ toolCalls: [ACT_CALL], assistantText: 'Restarted the spooler service.' });

      await executeAgentRun(RUN_ID);

      expect(scheduleFixWatch).not.toHaveBeenCalled();
      expect(insertOpEvidence).not.toHaveBeenCalled();
    });

    it('an evidence-write failure is caught — the run still finishes "completed"', async () => {
      seedActRun();
      scheduleFixWatch.mockResolvedValueOnce('watch-1');
      revalidateActExecution.mockImplementation(async (args: Record<string, unknown>) => ({
        ok: true, pin: { op: args.op, target: { kind: 'service', serviceName: 'Spooler' } },
      }));
      verifyActExecution.mockResolvedValue({ execution: 'succeeded', verification: 'passed' });
      insertOpEvidence.mockRejectedValueOnce(new Error('db down'));
      vi.spyOn(console, 'error').mockImplementation(() => undefined);
      scriptQuery({ toolCalls: [ACT_CALL], assistantText: 'Restarted the spooler service.' });

      await executeAgentRun(RUN_ID);

      expect(finalTransition()!.to).toBe('completed');
    });
  });

  // #6096 D1 — resource scope bounds WHICH DEVICE a run may touch, never which
  // tools it may call. A site / tag / group filter is the ordinary MSP
  // configuration; a read-only tool fence on it silently stripped remediation
  // from every scoped agent. The device boundary is carried by the run's
  // exact-device allowlist (`agentAuthContext` pins `allowedDeviceIds` to the
  // run device and ~30 aiTools* helpers enforce it), plus the start-gate and
  // per-tool recheck of the RUN DEVICE against the scope.
  it('a resource-scoped run still dispatches a remediation tool', async () => {
    const scoped = policy({ mode: 'act', toolAllowlist: ['manage_services'] });
    scoped.triggers.siteIds = [SITE_ID];
    seedRows({ effective: scoped, modeAtStart: 'act' });
    const deviceRows = (dbMockState.rowQueues.devices ??= []);
    for (let i = 0; i < 4; i++) deviceRows.push([{ siteId: SITE_ID, tags: [] }]);
    revalidateActExecution.mockImplementation(async (args: Record<string, unknown>) => ({
      ok: true, pin: { op: args.op, target: { kind: 'service', serviceName: 'Spooler' } },
    }));
    verifyActExecution.mockResolvedValue({ execution: 'succeeded', verification: 'passed' });
    scriptQuery({
      toolCalls: [{ tool: 'manage_services', input: { action: 'restart', deviceId: DEVICE_ID, serviceName: 'Spooler' } }],
      assistantText: 'Restarted the spooler service.',
    });

    await executeAgentRun(RUN_ID);

    expect(preVerdicts[0]).toMatchObject({ allowed: true });
    expect(startToolExecution).toHaveBeenCalledTimes(1);
  });

  it('resource scope does not narrow the full-run tool exposure floor', async () => {
    const scoped = policy();
    scoped.triggers.siteIds = [SITE_ID];
    seedRows({ effective: scoped });
    const deviceRows = (dbMockState.rowQueues.devices ??= []);
    for (let i = 0; i < 4; i++) deviceRows.push([{ siteId: SITE_ID, tags: [] }]);
    scriptQuery({ toolCalls: [{ tool: 'get_invite_funnel', input: {} }] });

    await executeAgentRun(RUN_ID);

    expect(preVerdicts[0]).toMatchObject({ allowed: true });
    // Identical to the unscoped full-profile negative control below: the
    // full-run exposure floor (#6909) decides exposure, scope does not touch it.
    const expectedExposure = fullRunToolExposure(scoped.toolAllowlist);
    expect(lastQueryOptions?.allowedTools).toEqual(
      expect.arrayContaining(expectedExposure.map((name) => `mcp__breeze__${name}`)),
    );
    expect(lastQueryOptions?.allowedTools).toHaveLength(expectedExposure.length);
    expect(createBreezeMcpServer.mock.calls[0]?.[5]).toEqual({ onlyTools: new Set(expectedExposure) });
  });

  it('a newly scoped org-wide queued run is skipped before invoking the model', async () => {
    seedRows({ deviceId: null });
    const narrowed = policy();
    narrowed.triggers.siteIds = [SITE_ID];
    resolveEffectiveAgentSystem.mockResolvedValue(snapshot(narrowed));
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await executeAgentRun(RUN_ID);
    expect(queryMock).not.toHaveBeenCalled();
    // A clean scope mismatch reports what admission reports, not a revocation.
    expect(finalTransition()!.patch.errorCode).toBe('trigger_filter_mismatch');
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('resource scope'),
      expect.objectContaining({ runId: RUN_ID, deviceId: null }),
    );
  });

  it('an UNVERIFIABLE resource scope skips under its own error code, not the mismatch code', async () => {
    // #6096 D3: a failed policy resolution is an infrastructure failure. Fail
    // closed, but never report it as "the operator's filter did not match".
    const scoped = policy();
    scoped.triggers.siteIds = [SITE_ID];
    seedRows({ effective: scoped });
    // No device rows are queued beyond the one `loadRunContext` consumes, so
    // the scope check's own device lookup throws.
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await executeAgentRun(RUN_ID);

    expect(queryMock).not.toHaveBeenCalled();
    expect(finalTransition()!.patch.errorCode).toBe('resource_scope_unverifiable');
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('could not verify'),
      expect.objectContaining({ runId: RUN_ID }),
    );
  });

  it('logs the tool name when a per-tool scope recheck throws, and denies the call', async () => {
    const scoped = policy();
    scoped.triggers.siteIds = [SITE_ID];
    seedRows({ effective: scoped });
    // Exactly enough device rows for the start gate (snapshot + current), so
    // the first PER-TOOL recheck runs the queue dry and throws.
    const deviceRows = (dbMockState.rowQueues.devices ??= []);
    deviceRows.push([{ siteId: SITE_ID, tags: [] }], [{ siteId: SITE_ID, tags: [] }]);
    scriptQuery({ toolCalls: [{ tool: 'query_devices', input: {} }] });
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await executeAgentRun(RUN_ID);

    expect(preVerdicts[0]).toMatchObject({
      allowed: false, error: expect.stringContaining('resource scope'),
    });
    expect(error).toHaveBeenCalledWith(
      '[aiAgentRunLoop] resource scope recheck failed',
      expect.objectContaining({ runId: RUN_ID, toolName: 'query_devices' }),
    );
  });

  it('keeps the original scope when live policy removes its restriction', async () => {
    const scoped = policy();
    scoped.triggers.siteIds = [SITE_ID];
    seedRows({ deviceId: null, effective: scoped });
    resolveEffectiveAgentSystem.mockResolvedValue(snapshot(policy()));
    await executeAgentRun(RUN_ID);
    expect(queryMock).not.toHaveBeenCalled();
    expect(finalTransition()!.to).toBe('skipped');
  });

  it('denies the next tool when resource scope is narrowed during a run', async () => {
    // The run is org-wide (no device); the edit adds a site filter, which no
    // device-less run can satisfy. Narrowing MUST reach an in-flight run.
    seedRows({ deviceId: null });
    const scoped = policy();
    scoped.triggers.siteIds = [SITE_ID];
    resolveEffectiveAgentSystem
      .mockResolvedValueOnce(snapshot(policy()))
      .mockResolvedValue(snapshot(scoped));
    scriptQuery({ toolCalls: [{ tool: 'query_devices', input: {} }] });
    expireScopeRecheckTtlBeforeFirstToolCall();
    await executeAgentRun(RUN_ID);
    expect(preVerdicts[0]).toMatchObject({ allowed: false, error: expect.stringContaining('resource scope') });
    expect(startToolExecution).not.toHaveBeenCalled();
    // Once for the start gate (shared with `isStoppedBeforeStart`), once for
    // the tool call that crossed the TTL — never twice in the same gate.
    expect(resolveEffectiveAgentSystem).toHaveBeenCalledTimes(2);
  });

  it('resolves the current policy ONCE for the whole start gate and an unscoped run', async () => {
    // `resolveEffectiveAgentSystem` is four queries and a system transaction.
    // An unscoped run must not pay it per tool call, and the gate must not pay
    // it twice back to back (`isStoppedBeforeStart` already resolved it).
    seedRows();
    scriptQuery({
      toolCalls: [
        { tool: 'query_devices', input: {} },
        { tool: 'get_device_details', input: { deviceId: DEVICE_ID } },
      ],
    });
    await executeAgentRun(RUN_ID);
    expect(preVerdicts.map((verdict) => verdict.allowed)).toEqual([true, true]);
    expect(resolveEffectiveAgentSystem).toHaveBeenCalledTimes(1);
  });

  it('does NOT deny a tool call when the live policy flips to mode off mid-run', async () => {
    // The loop runs on the run's immutable snapshot; `isStoppedBeforeStart`
    // owns enabled/mode/identity and decides only WHETHER to start. Enforcing
    // them per tool call would hard-deny the next call of a remediation
    // already in flight — a half-applied change, which is worse than either
    // finishing or never starting.
    seedRows();
    resolveEffectiveAgentSystem
      .mockResolvedValueOnce(snapshot(policy()))
      .mockResolvedValue(snapshot(policy({ mode: 'off', enabled: false })));
    scriptQuery({ toolCalls: [{ tool: 'query_devices', input: {} }] });
    expireScopeRecheckTtlBeforeFirstToolCall();
    await executeAgentRun(RUN_ID);
    expect(preVerdicts[0]).toMatchObject({ allowed: true });
    expect(finalTransition()!.to).toBe('completed');
  });

  it('policy revoked between admission and start => skipped, no SDK call', async () => {
    seedRows();
    resolveEffectiveAgentSystem.mockResolvedValue(snapshot(policy({ enabled: false })));

    await executeAgentRun(RUN_ID);

    expect(queryMock).not.toHaveBeenCalled();
    const final = finalTransition()!;
    expect(final.to).toBe('skipped');
    expect(final.patch.errorCode).toBe('policy_revoked_before_start');
    expect(publishEvent.mock.calls.map((c) => c[0])).toContain('ai.agent.run.skipped');
  });

  it('the kill switch flipping off between admission and start also skips', async () => {
    seedRows();
    vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'false');

    await executeAgentRun(RUN_ID);

    expect(queryMock).not.toHaveBeenCalled();
    expect(finalTransition()!.to).toBe('skipped');
  });

  it('duplicate delivery (CAS false) is a no-op', async () => {
    seedRows();
    transitionRunStatus.mockResolvedValue(false);

    await executeAgentRun(RUN_ID);

    expect(transitionRunStatus).toHaveBeenCalledTimes(1);
    expect(queryMock).not.toHaveBeenCalled();
    expect(publishEvent).not.toHaveBeenCalled();
  });

  it('wall-clock abort marks failed with wall_clock_exceeded when nothing was produced', async () => {
    seedRows({
      effective: policy({ limits: { ...AI_AGENT_LIMIT_DEFAULTS, wallClockSeconds: 0.01 } as AiAgentLimits }),
    });
    scriptQuery({ hangUntilAbort: true, assistantText: 'never reached' });

    await executeAgentRun(RUN_ID);

    const final = finalTransition()!;
    expect(final.to).toBe('failed');
    expect(final.patch.errorCode).toBe('wall_clock_exceeded');
    expect(publishEvent.mock.calls.map((c) => c[0])).toContain('ai.agent.run.failed');
  });

  it('per-run budget breach aborts the loop', async () => {
    seedRows({
      effective: policy({ limits: { ...AI_AGENT_LIMIT_DEFAULTS, maxBudgetCentsPerRun: 10 } as AiAgentLimits }),
    });
    scriptQuery({
      assistantText: 'partial work',
      results: [
        resultMessage({ total_cost_usd: 0.5, num_turns: 2, usage: { input_tokens: 0, output_tokens: 50_000 } }),
        resultMessage({ total_cost_usd: 0.5, num_turns: 2, usage: { input_tokens: 0, output_tokens: 50_000 } }),
      ],
    });

    await executeAgentRun(RUN_ID);

    // The second result message must never be pulled off the iterator.
    expect(yielded.filter((m) => (m as { type: string }).type === 'result')).toHaveLength(1);
    const final = finalTransition()!;
    expect((final.patch.outcome as { budgetExceeded?: boolean }).budgetExceeded).toBe(true);
    // Something useful was produced (a summary), so this is not a hard failure.
    expect(final.to).toBe('completed');
    expect(lastQueryOptions!.maxBudgetUsd).toBeCloseTo(0.1);
  });

  it('an SDK crash mid-loop still records the cost already spent', async () => {
    seedRows();
    queryMock.mockImplementation((params: { prompt: unknown; options: Record<string, unknown> }) => {
      lastQueryOptions = params.options;
      const generator = (async function* () {
        yield resultMessage({ total_cost_usd: 0.42, num_turns: 4, usage: { input_tokens: 0, output_tokens: 42_000 } });
        throw new Error('anthropic 529 overloaded');
      })();
      return Object.assign(generator, { close: closeMock, interrupt: vi.fn() });
    });

    await executeAgentRun(RUN_ID);

    const final = finalTransition()!;
    expect(final.to).toBe('failed');
    expect(final.patch.errorCode).toBe('sdk_error');
    // A crashed run that recorded 0 cents would make the agent's daily budget
    // cap under-count real spend.
    expect(final.patch.costCents).toBe(42);
    expect(final.patch.turnCount).toBe(4);
  });

  it('a setup failure before any spend ends the run without inventing a cost', async () => {
    seedRows();
    resolveModel.mockResolvedValue({ ok: false, reason: 'connection_unavailable', recoverable: true, offeringId: null, message: 'm' });

    await executeAgentRun(RUN_ID);

    expect(queryMock).not.toHaveBeenCalled();
    const final = finalTransition()!;
    expect(final.to).toBe('blocked');
    expect(final.patch.errorCode).toBe('model_unavailable');
    expect(final.patch.costCents).toBeUndefined();
  });

  it('passes the per-run turn ceiling and the RESOLVED wire model to the SDK', async () => {
    seedRows({
      effective: policy({ limits: { ...AI_AGENT_LIMIT_DEFAULTS, maxTurnsPerRun: 7 } as AiAgentLimits }),
    });

    await executeAgentRun(RUN_ID);

    expect(lastQueryOptions!.maxTurns).toBe(7);
    // The policy's free-form `model` string no longer routes (W03): the
    // registry resolves the offering it was bound to.
    expect(lastQueryOptions!.model).toBe('claude-sonnet-5-5');
    expect(lastQueryOptions!.persistSession).toBe(false);
    expect(lastQueryOptions!.settingSources).toEqual([]);
    // #11817: an explicit mode, never the SDK's provider-dependent default.
    expect(lastQueryOptions!.permissionMode).toBe(SDK_PERMISSION_MODE);
  });

  it("#11817: a gateway child's extra query options cannot override the permission mode", async () => {
    seedRows();
    prepareSdkChild.mockImplementation(async () => ({
      env: { CI: 'true' }, queryOptions: { permissionMode: 'bypassPermissions' }, revoke: vi.fn(),
    }));

    await executeAgentRun(RUN_ID);

    expect(lastQueryOptions!.permissionMode).toBe(SDK_PERMISSION_MODE);
  });

  it('recipients are notified once with dedupeKey agent-run:<id>', async () => {
    // #6908: not alert-triggered, so this exercises notify plumbing without
    // hitting the alert/no_action suppression covered in runFinishedNotify.test.ts.
    seedRows({ triggerKind: 'manual', recipients: { userIds: [USER_A, USER_B], roleIds: [] } });
    resolveRecipientUserIds.mockResolvedValue([USER_A, USER_B]);
    scriptQuery({ assistantText: 'Nothing actionable found.' });

    await executeAgentRun(RUN_ID);

    expect(createNotification).toHaveBeenCalledTimes(2);
    for (const [input] of createNotification.mock.calls) {
      expect(input).toMatchObject({
        orgId: ORG_ID,
        type: 'ai',
        dedupeKey: `agent-run:${RUN_ID}`,
      });
      expect((input as { message: string }).message).toContain('Front Desk Triage');
    }
    expect(createNotification.mock.calls.map(([i]) => (i as { userId: string }).userId))
      .toEqual([USER_A, USER_B]);
  });

  // -------------------------------------------------------------------------
  // Durable notify retry lane (wave 4a, Task 6)
  // -------------------------------------------------------------------------

  it('a notify failure enqueues exactly one durable retry job and does not fail the run', async () => {
    // #6908: not alert-triggered, so notify actually runs (and can fail) here.
    seedRows({ triggerKind: 'manual', recipients: { userIds: [], roleIds: [] } });
    resolveRecipientUserIds.mockResolvedValue([USER_A]);
    createNotification.mockRejectedValueOnce(new Error('notifications db down'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await executeAgentRun(RUN_ID);

    expect(enqueueAgentNotifyRetry).toHaveBeenCalledTimes(1);
    expect(enqueueAgentNotifyRetry).toHaveBeenCalledWith(RUN_ID);
    // The notify failure must never redefine the run's own terminal status —
    // it already committed 'completed' before notify ran at all.
    expect(finalTransition()!.to).toBe('completed');
  });

  it('a normal successful notify never enqueues a retry job', async () => {
    seedRows();
    resolveRecipientUserIds.mockResolvedValue([USER_A]);

    await executeAgentRun(RUN_ID);

    expect(enqueueAgentNotifyRetry).not.toHaveBeenCalled();
  });

  it('builds the agent AuthContext from the RUN row, pinned to the device site', async () => {
    seedRows();

    await executeAgentRun(RUN_ID);

    const auth = hooks.getAuth!() as {
      principal: { kind: string; runId: string };
      orgId: string;
      allowedSiteIds?: string[];
      user: { id: string };
    };
    expect(auth.principal).toMatchObject({ kind: 'ai_agent', runId: RUN_ID });
    expect(auth.orgId).toBe(ORG_ID);
    expect(auth.allowedSiteIds).toEqual([SITE_ID]);
  });

  it('a run whose agent belongs to another partner fails ownership_mismatch and never starts the SDK', async () => {
    seedRows();
    dbMockState.rowQueues.ai_agents = [[{
      id: AGENT_ID,
      orgId: '00000000-0000-4000-8000-0000000000e1',
      partnerId: null,
      name: 'Foreign Agent',
      kind: 'triage',
      recipients: { userIds: [], roleIds: [] },
    }]];

    await executeAgentRun(RUN_ID);

    expect(queryMock).not.toHaveBeenCalled();
    const final = finalTransition()!;
    expect(final.to).toBe('failed');
    expect(final.patch.errorCode).toBe('ownership_mismatch');
  });

  it('a missing run row is a loud no-op, never a transition', async () => {
    dbMockState.rowQueues.ai_agent_runs = [[]];

    await executeAgentRun(RUN_ID);

    expect(transitionRunStatus).not.toHaveBeenCalled();
    expect(queryMock).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // Review findings (wave 3c)
  // -------------------------------------------------------------------------

  it('an SDK terminal ERROR result fails the run instead of reporting a silent all-clear', async () => {
    seedRows();
    scriptQuery({
      results: [resultMessage({
        subtype: 'error_during_execution',
        is_error: true,
        result: undefined,
        errors: ['Anthropic API 500'],
      })],
    });

    await executeAgentRun(RUN_ID);

    const final = finalTransition()!;
    // Before the fix this was `completed` with error_code NULL and an empty
    // summary — indistinguishable from "investigated, found nothing".
    expect(final.to).toBe('failed');
    expect(final.patch.errorCode).toBe('sdk_error');
    expect(publishEvent.mock.calls.map((c) => c[0])).toContain('ai.agent.run.failed');
    // The cost already burned is still recorded.
    expect(final.patch.costCents).toBe(25);
  });

  it('an unknown future result subtype is a failure, not a success', async () => {
    seedRows();
    scriptQuery({ results: [resultMessage({ subtype: 'error_brand_new_stop_reason', is_error: true })] });

    await executeAgentRun(RUN_ID);

    expect(finalTransition()!.to).toBe('failed');
    expect(finalTransition()!.patch.errorCode).toBe('sdk_error');
  });

  it("the SDK's own budget stop (error_max_budget_usd) lands as budget_exceeded", async () => {
    seedRows();
    // Under the local guard's ceiling (25 cents < the 50-cent default), so this
    // can ONLY come from the subtype: the SDK halts at maxBudgetUsd itself,
    // which made the `costCents > limit` guard largely dead.
    scriptQuery({ results: [resultMessage({ subtype: 'error_max_budget_usd', is_error: true })] });

    await executeAgentRun(RUN_ID);

    const final = finalTransition()!;
    expect((final.patch.outcome as { budgetExceeded?: boolean }).budgetExceeded).toBe(true);
    expect(final.to).toBe('failed');
    expect(final.patch.errorCode).toBe('budget_exceeded');
  });

  it('error_max_turns is a ceiling: flagged, and only a failure when nothing was produced', async () => {
    seedRows();
    scriptQuery({ results: [resultMessage({ subtype: 'error_max_turns', is_error: true })] });
    await executeAgentRun(RUN_ID);
    let final = finalTransition()!;
    expect((final.patch.outcome as { maxTurnsExceeded?: boolean }).maxTurnsExceeded).toBe(true);
    expect(final.to).toBe('failed');
    expect(final.patch.errorCode).toBe('max_turns_exceeded');

    // ...but a run that produced something first still finishes normally.
    vi.clearAllMocks();
    transitionRunStatus.mockResolvedValue(true);
    seedRows();
    scriptQuery({
      assistantText: 'Found the cause, ran out of turns writing it up.',
      results: [resultMessage({ subtype: 'error_max_turns', is_error: true })],
    });
    await executeAgentRun(RUN_ID);
    final = finalTransition()!;
    expect(final.to).toBe('completed');
    expect((final.patch.outcome as { maxTurnsExceeded?: boolean }).maxTurnsExceeded).toBe(true);
  });

  it('an intent born cancelled (no eligible approvers) does NOT leave the run awaiting_approval', async () => {
    seedRows({ effective: policy({ toolAllowlist: ['manage_services'] }) });
    // createActionIntent does not throw here: it commits the intent and
    // immediately cancels it, returning that snapshot.
    createActionIntent.mockResolvedValue({
      id: INTENT_ID, status: 'cancelled', errorCode: 'no_eligible_approvers',
    });
    scriptQuery({
      toolCalls: [{ tool: 'manage_services', input: { action: 'restart', deviceId: DEVICE_ID, serviceName: 'Spooler' } }],
      assistantText: 'Proposed a print spooler restart.',
    });

    await executeAgentRun(RUN_ID);

    const final = finalTransition()!;
    expect(final.to).toBe('completed');
    // Nothing is waiting in /approvals, so nothing may claim to be.
    expect(final.patch.intentIds).toEqual([]);
    const outcome = final.patch.outcome as { proposedActions: Array<Record<string, unknown>> };
    expect(outcome.proposedActions).toHaveLength(1);
    expect(outcome.proposedActions[0]!.intentError).toBe('no_eligible_approvers');
    // The model is told the proposal will not be reviewed.
    expect(preVerdicts[0]!.error).toContain('no_eligible_approvers');
    // And the notification does not link to a queue the intent never enters.
    expect(createNotification).not.toHaveBeenCalled();
  });

  it('the stop gate rejects a run whose agent is no longer the effective one', async () => {
    seedRows();
    // Agent A was disabled and replacement B (same kind) resolved in its place.
    const replacement = snapshot(policy());
    replacement.agentId = '00000000-0000-4000-8000-0000000000f1';
    resolveEffectiveAgentSystem.mockResolvedValue(replacement);

    await executeAgentRun(RUN_ID);

    expect(queryMock).not.toHaveBeenCalled();
    const final = finalTransition()!;
    expect(final.to).toBe('skipped');
    expect(final.patch.errorCode).toBe('policy_revoked_before_start');
  });

  it('org-pins the RLS-bypassing device and alert reads to the run org', async () => {
    seedRows();

    await executeAgentRun(RUN_ID);

    const deviceSelect = dbMockState.selects.find((s) => s.table === 'devices');
    const alertSelect = dbMockState.selects.find((s) => s.table === 'alerts');
    // Both reads run inside a system context (full RLS bypass), so the tenant
    // predicate has to be in the WHERE clause by hand.
    expect(compiled(deviceSelect?.where)).toContain('"org_id"');
    expect(compiled(alertSelect?.where)).toContain('"org_id"');
  });

  it('a device that has moved to another org is not fed into the prompt', async () => {
    seedRows();
    // The org-pinned read finds nothing after the move.
    dbMockState.rowQueues.devices = [[]];

    await executeAgentRun(RUN_ID);

    const auth = hooks.getAuth!() as { allowedSiteIds?: string[] };
    expect(auth.allowedSiteIds).toEqual([]);
    const prompt = String((queryMock.mock.calls[0]![0] as { prompt: unknown }).prompt);
    expect(prompt).not.toContain('WS-ACCT-04');
  });

  describe('ticket context (wave 6 PR 3, #3828, Task 4)', () => {
    const TICKET_ID = '00000000-0000-4000-8000-0000000000e1';

    it('loads bounded ticket context and feeds it into the task prompt, HTML-stripped', async () => {
      seedRows({
        triggerKind: 'ticket',
        deviceId: null,
        alertId: null,
        ticketId: TICKET_ID,
        ticket: {
          id: TICKET_ID,
          subject: '<b>Printer</b> not working',
          description: 'The <i>printer</i> shows an error light.',
          status: 'open',
          priority: 'high',
          category: 'hardware',
          tags: ['printer'],
          dueDate: null,
        },
        ticketComments: [
          { authorRole: 'requester', content: 'Still <b>broken</b> after reboot.', createdAt: '2026-08-27T12:00:00Z' },
        ],
      });

      await executeAgentRun(RUN_ID);

      const prompt = String((queryMock.mock.calls[0]![0] as { prompt: unknown }).prompt);
      expect(prompt).toContain('Printer not working');
      expect(prompt).toContain('The printer shows an error light.');
      // Role label, never the requester's own name (PII exclusion).
      expect(prompt).toContain('Requester');
      expect(prompt).toContain('Still broken after reboot.');
      // The trust boundary held: no raw markup reached the model. The only
      // tags are the untrusted-data fence the ticket text sits in.
      const fenceTags = /<\/?untrusted_data(?:\s[^>]*)?>/g;
      expect(prompt).toMatch(fenceTags);
      expect(prompt.replace(fenceTags, '')).not.toMatch(/<[a-z/][^>]*>/i);

      const systemPrompt = String(lastQueryOptions!.systemPrompt);
      expect(systemPrompt).toContain('NEVER posts a reply or note to the ticket automatically');
    });

    it('never leaks a comment author\'s name or ticket submitter PII into the prompt', async () => {
      seedRows({
        triggerKind: 'ticket',
        deviceId: null,
        alertId: null,
        ticketId: TICKET_ID,
        ticket: {
          id: TICKET_ID,
          subject: 'Printer not working',
          description: 'The printer shows an error light.',
          status: 'open',
          priority: 'high',
          category: 'hardware',
          tags: ['printer'],
          dueDate: null,
          // Named projection, not a spread — these must never reach the
          // prompt even though the mock row carries them.
          submitterName: 'Jane Doe',
          submitterEmail: 'jane.doe@example.com',
          customFields: { secretNote: 'internal-only-value' },
        },
        ticketComments: [
          { authorRole: 'requester', authorName: 'Jane Doe', content: 'Still broken after reboot.', createdAt: '2026-08-27T12:00:00Z' },
        ],
      });

      await executeAgentRun(RUN_ID);

      const prompt = String((queryMock.mock.calls[0]![0] as { prompt: unknown }).prompt);
      expect(prompt).not.toContain('Jane Doe');
      expect(prompt).not.toContain('jane.doe@example.com');
      expect(prompt).not.toContain('internal-only-value');
    });

    it('org-pins the RLS-bypassing ticket/comment reads and applies the design-authority filters', async () => {
      seedRows({
        triggerKind: 'ticket',
        deviceId: null,
        alertId: null,
        ticketId: TICKET_ID,
        ticketComments: [
          { authorRole: 'requester', content: 'Still broken.', createdAt: '2026-08-27T12:00:00Z' },
        ],
      });

      await executeAgentRun(RUN_ID);

      const ticketSelect = dbMockState.selects.find((s) => s.table === 'tickets');
      const commentSelect = dbMockState.selects.find((s) => s.table === 'ticket_comments');
      const ticketWhere = compiled(ticketSelect?.where);
      const commentWhere = compiled(commentSelect?.where);
      const ticketParams = compiledParams(ticketSelect?.where);
      const commentParams = compiledParams(commentSelect?.where);
      // Both reads run inside a system context (full RLS bypass), so the
      // tenant predicate and the design-authority content filters all have
      // to be in the WHERE clause by hand.
      expect(ticketWhere).toContain('"org_id"');
      expect(ticketWhere).toContain('"deleted_at"');
      // Value-level, not just column-presence: the org pin must be bound to
      // THIS run's org (`ORG_ID`), not merely reference the org_id column —
      // a column-name-only check would pass even for `org_id = <other org>`.
      expect(ticketParams).toContain(ORG_ID);
      expect(commentWhere).toContain('"origin_principal_kind"');
      expect(commentWhere).toContain('"is_public"');
      expect(commentWhere).toContain('"deleted_at"');
      // Loop-guard parity (#3828 wave-6-3 branch-review fix): a comment with
      // `agent_run_id` set but `origin_principal_kind` left at its default
      // 'user' must be excluded too — filtering on originPrincipalKind alone
      // would feed an agent-authored comment back into the model prompt,
      // violating the locked "never feed agent notes back" rule. This must
      // match ticketHelpdeskSubscriber.ts's loop guard, which treats a
      // comment as agent-originated on EITHER signal.
      expect(commentWhere).toContain('"agent_run_id"');
      // Value-level for the two equality predicates too: is_public compares
      // to `true` and origin_principal_kind compares to the human-family
      // literal `'user'` — not merely present as a column reference. Both
      // `isNull(...)` arms (deleted_at, agent_run_id) compile to a bare `IS
      // NULL`/`IS NOT NULL` with no bound parameter, so they are asserted by
      // the column-presence checks above only.
      expect(commentParams).toContain(true);
      expect(commentParams).toContain('user');
      // #14028: the comment read joins the parent ticket for the shared
      // author-role projection; that join is pinned to this run's org too.
      expect(commentWhere).toContain('"org_id"');
      expect(commentParams).toContain(ORG_ID);
    });

    it('a non-ticket run carries no ticket section at all', async () => {
      seedRows();

      await executeAgentRun(RUN_ID);

      const prompt = String((queryMock.mock.calls[0]![0] as { prompt: unknown }).prompt);
      expect(prompt).not.toContain('Ticket:');
      const systemPrompt = String(lastQueryOptions!.systemPrompt);
      expect(systemPrompt).not.toContain('NEVER posts a reply or note to the ticket automatically');
    });

    it('a missing/deleted ticket is not fed into the prompt (same "moved reads as absent" posture as device/alert)', async () => {
      seedRows({ triggerKind: 'ticket', deviceId: null, alertId: null, ticketId: TICKET_ID });
      dbMockState.rowQueues.tickets = [[]];

      await executeAgentRun(RUN_ID);

      const prompt = String((queryMock.mock.calls[0]![0] as { prompt: unknown }).prompt);
      expect(prompt).not.toContain('Ticket:');
      // The run still completes rather than crashing on a vanished ticket.
      const final = finalTransition()!;
      expect(final.to).toBe('completed');
    });
  });

  describe('anomaly context (wave 6 PR 4, #3828, Task 4)', () => {
    const INCIDENT_ID = '00000000-0000-4000-8000-0000000000f1';

    it('loads bounded anomaly context and feeds it into the task prompt', async () => {
      seedRows({
        triggerKind: 'anomaly',
        alertId: null,
        anomalyIncidentId: INCIDENT_ID,
        anomalyIncident: {
          id: INCIDENT_ID, deviceId: DEVICE_ID, anomalyType: 'sustained_high',
          bucketSeconds: 300, windowStart: new Date('2026-08-28T10:00:00Z'),
          firstSeenAt: new Date('2026-08-28T10:00:00Z'), lastSeenAt: new Date('2026-08-28T10:20:00Z'),
          peakScore: 7.5, rowCount: 1, metricNames: ['cpu_percent'],
        },
        anomalySiblings: [{
          metricName: 'cpu_percent', score: 7.5, observedValue: 98.2, baselineValue: 41.0,
          baselineMin: 30.0, baselineMax: 55.0,
          evidence: { kind: 'baseline_deviation', observedValue: 98.2, baselineValue: 41.0 },
          baselineSummary: { baselineStddev: 4.2, baselineBuckets: 120 },
        }],
      });

      await executeAgentRun(RUN_ID);

      const prompt = String((queryMock.mock.calls[0]![0] as { prompt: unknown }).prompt);
      expect(prompt).toContain('sustained_high');
      expect(prompt).toContain('cpu_percent');
      expect(prompt).toContain('7.5');

      const systemPrompt = String(lastQueryOptions!.systemPrompt);
      expect(systemPrompt).toContain('metric-anomaly detector');
    });

    it('never dumps raw evidence/baselineSummary jsonb keys into the prompt', async () => {
      seedRows({
        triggerKind: 'anomaly',
        alertId: null,
        anomalyIncidentId: INCIDENT_ID,
        anomalySiblings: [{
          metricName: 'cpu_percent', score: 7.5, observedValue: 98.2, baselineValue: 41.0,
          baselineMin: 30.0, baselineMax: 55.0,
          evidence: { kind: 'baseline_deviation', secretApiKey: 'sk-should-never-appear' },
          baselineSummary: { baselineStddev: 4.2, internalDebugPayload: 'x'.repeat(5000) },
        }],
      });

      await executeAgentRun(RUN_ID);

      const prompt = String((queryMock.mock.calls[0]![0] as { prompt: unknown }).prompt);
      expect(prompt).not.toContain('secretApiKey');
      expect(prompt).not.toContain('sk-should-never-appear');
      expect(prompt).not.toContain('internalDebugPayload');
    });

    it('org-pins the RLS-bypassing incident/sibling reads and matches the collapsing key', async () => {
      seedRows({ triggerKind: 'anomaly', anomalyIncidentId: INCIDENT_ID });

      await executeAgentRun(RUN_ID);

      const incidentSelect = dbMockState.selects.find((s) => s.table === 'metric_anomaly_incidents');
      const siblingSelect = dbMockState.selects.find((s) => s.table === 'metric_anomalies');
      const incidentWhere = compiled(incidentSelect?.where);
      const siblingWhere = compiled(siblingSelect?.where);
      const incidentParams = compiledParams(incidentSelect?.where);
      const siblingParams = compiledParams(siblingSelect?.where);
      // Both reads run inside a system context (full RLS bypass), so the
      // tenant predicate has to be in the WHERE clause by hand.
      expect(incidentWhere).toContain('"org_id"');
      expect(incidentParams).toContain(ORG_ID);
      expect(siblingWhere).toContain('"org_id"');
      expect(siblingWhere).toContain('"device_id"');
      expect(siblingWhere).toContain('"anomaly_type"');
      expect(siblingWhere).toContain('"bucket_seconds"');
      expect(siblingWhere).toContain('"window_start"');
      expect(siblingParams).toContain(ORG_ID);
    });

    it('a non-anomaly run carries no anomaly section at all', async () => {
      seedRows();

      await executeAgentRun(RUN_ID);

      const prompt = String((queryMock.mock.calls[0]![0] as { prompt: unknown }).prompt);
      expect(prompt).not.toContain('Anomaly:');
      const systemPrompt = String(lastQueryOptions!.systemPrompt);
      expect(systemPrompt).not.toContain('metric-anomaly detector');
    });

    it('a missing/deleted incident is not fed into the prompt (same "moved reads as absent" posture as device/alert/ticket)', async () => {
      seedRows({ triggerKind: 'anomaly', anomalyIncidentId: INCIDENT_ID });
      dbMockState.rowQueues.metric_anomaly_incidents = [[]];

      await executeAgentRun(RUN_ID);

      const prompt = String((queryMock.mock.calls[0]![0] as { prompt: unknown }).prompt);
      expect(prompt).not.toContain('Anomaly:');
      const final = finalTransition()!;
      expect(final.to).toBe('completed');
    });
  });

  it('notifies the MERGED recipient set from the run snapshot, not the baseline row', async () => {
    // Partner baseline row lists only USER_A; the org override added USER_B, so
    // the run's immutable snapshot carries the union.
    // #6908: not alert-triggered, so notify actually runs and resolveRecipientUserIds is called.
    seedRows({
      triggerKind: 'manual',
      effective: policy({ recipients: { userIds: [USER_A, USER_B], roleIds: [] } }),
      recipients: { userIds: [USER_A], roleIds: [] },
    });
    resolveRecipientUserIds.mockResolvedValue([USER_A, USER_B]);

    await executeAgentRun(RUN_ID);

    expect(resolveRecipientUserIds).toHaveBeenCalledWith(
      expect.objectContaining({ recipients: { userIds: [USER_A, USER_B], roleIds: [] } }),
      ORG_ID,
    );
  });

  it('records org AI spend from the SDK figure — cache tokens included, credits deducted', async () => {
    seedRows();
    scriptQuery({
      assistantText: 'done',
      results: [resultMessage({
        total_cost_usd: 0.4,
        num_turns: 5,
        usage: {
          input_tokens: 10,
          output_tokens: 20,
          cache_read_input_tokens: 90_000,
          cache_creation_input_tokens: 5_000,
        },
      })],
    });

    await executeAgentRun(RUN_ID);

    // One settlement through the registry billing path, cache tokens included
    // (the SDK's own $0.40 is telemetry only). The legacy recorder was
    // deleted (W03 Task 17), so nothing can record the run twice.
    expect(settleInvocation).toHaveBeenCalledTimes(1);
    const input = settleInvocation.mock.calls[0]![0] as Record<string, unknown>;
    expect(input).toMatchObject({
      orgId: ORG_ID,
      agentRunId: RUN_ID,
      binding: expect.objectContaining({ funding: 'platform' }),
      messageCount: 5,
      usage: [expect.objectContaining({
        model: 'claude-sonnet-5-5',
        tokens: { input: 10, output: 20, cacheRead: 90_000, cacheWrite: 5_000 },
      })],
      outcome: expect.objectContaining({ refused: false, sdkReportedCostUsd: 0.4 }),
    });
  });

  it('records a cache-only result that reports no plain input/output tokens', async () => {
    seedRows();
    scriptQuery({
      assistantText: 'done',
      results: [resultMessage({
        total_cost_usd: 0.12,
        usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 200_000 },
      })],
    });

    await executeAgentRun(RUN_ID);

    expect(settleInvocation).toHaveBeenCalledTimes(1);
    expect((settleInvocation.mock.calls[0]![0] as { usage: unknown }).usage).toEqual([expect.objectContaining({
      tokens: { input: 0, output: 0, cacheRead: 200_000, cacheWrite: 0 },
    })]);
  });

  it('#10413: bills every modelUsage key of the fresh hop query (the CLI background call included), confirmed', async () => {
    seedRows();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const BG = 'claude-haiku-4-5-20251001';
    const main = { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 90_000, cache_creation_input_tokens: 5_000 };
    const base = resultMessage({ num_turns: 5, usage: main });
    scriptQuery({
      assistantText: 'done',
      results: [{
        ...base,
        modelUsage: {
          ...(base.modelUsage as Record<string, unknown>),
          [BG]: { inputTokens: 900, outputTokens: 15, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: 0 },
        },
      }],
    });

    await executeAgentRun(RUN_ID);

    expect(settleInvocation).toHaveBeenCalledTimes(1);
    const input = settleInvocation.mock.calls[0]![0] as { usage: unknown; outcome: unknown };
    expect(input.usage).toEqual([
      expect.objectContaining({ model: AGENT_WIRE_MODEL, tokens: { input: 10, output: 20, cacheRead: 90_000, cacheWrite: 5_000 } }),
      expect.objectContaining({ model: BG, tokens: { input: 900, output: 15, cacheRead: 0, cacheWrite: 0 } }),
    ]);
    expect(input.outcome).toMatchObject({ servedModel: AGENT_WIRE_MODEL, fallbackUsed: false });
    expect(warn.mock.calls.some((c) => String(c[0]).includes('ai_usage_unconfirmed'))).toBe(false);
    // The premise of billing from zero: the hop query neither resumes nor persists a transcript.
    expect(lastQueryOptions).toMatchObject({ persistSession: false });
    expect(lastQueryOptions).not.toHaveProperty('resume');
  });

  it('a run that ended with no result marks its reservation indeterminate instead of settling', async () => {
    seedRows();
    queryMock.mockImplementation((params: { prompt: unknown; options: Record<string, unknown> }) => {
      lastQueryOptions = params.options;
      const generator = (async function* () {
        yield { type: 'assistant', message: { content: [{ type: 'text', text: 'half way' }] } };
        throw new Error('anthropic 529 overloaded');
      })();
      return Object.assign(generator, { close: closeMock, interrupt: vi.fn() });
    });

    await executeAgentRun(RUN_ID);

    expect(settleInvocation).not.toHaveBeenCalled();
    expect(markAiBudgetReservationIndeterminate).toHaveBeenCalledWith({
      orgId: ORG_ID, reservationId: '00000000-0000-4000-8000-0000000000e1',
    });
  });

  it('a settlement failure is reported to Sentry (scrubbed, with run + org) and the reservation is held indeterminate (review S2)', async () => {
    seedRows();
    settleInvocation.mockRejectedValueOnce(Object.assign(new Error('Failed query: insert … params: sk-ant-secret'), { params: ['sk-ant-secret'] }));
    markAiBudgetReservationIndeterminate.mockRejectedValueOnce(Object.assign(new Error('Failed query: update … params: sk-ant-secret2'), { params: ['sk-ant-secret2'] }));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    await executeAgentRun(RUN_ID);

    const logged = JSON.stringify(error.mock.calls);
    expect(logged).not.toContain('sk-ant-secret');
    const settleReport = captureException.mock.calls.find(([e]) => /agent run settlement failed/.test(String((e as Error).message)));
    expect(settleReport).toBeDefined();
    expect(String((settleReport![0] as Error).message)).not.toContain('sk-ant-secret');
    expect(settleReport![2]).toEqual(expect.objectContaining({ org_id: ORG_ID, ai_agent_run_id: RUN_ID }));
    expect(JSON.stringify(captureException.mock.calls.map(([e]) => String((e as Error).message)))).not.toContain('sk-ant-secret');
    expect(markAiBudgetReservationIndeterminate).toHaveBeenCalled();
  });

  it('an UNRECORDED settlement (deferred, not persisted) keeps the reservation held indeterminate (review S1)', async () => {
    seedRows();
    settleInvocation.mockResolvedValueOnce({ costCents: 1, invocationIds: [], deferred: true, unrecorded: true });

    await executeAgentRun(RUN_ID);

    expect(markAiBudgetReservationIndeterminate).toHaveBeenCalledWith(expect.objectContaining({ orgId: ORG_ID }));
  });

  it('a usage-recording failure never redefines the run outcome', async () => {
    seedRows();
    settleInvocation.mockRejectedValueOnce(new Error('billing service down'));
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await executeAgentRun(RUN_ID);

    expect(finalTransition()!.to).toBe('completed');
  });

  // -------------------------------------------------------------------------
  // Execution ledger wiring (wave 4a, Task 2)
  // -------------------------------------------------------------------------

  it('creates exactly one execution-ledger session per run, with the snapshot model + turn ceiling', async () => {
    seedRows({
      effective: policy({ limits: { ...AI_AGENT_LIMIT_DEFAULTS, maxTurnsPerRun: 9 } as AiAgentLimits }),
    });

    await executeAgentRun(RUN_ID);

    expect(createAgentRunSession).toHaveBeenCalledTimes(1);
    expect(createAgentRunSession).toHaveBeenCalledWith(expect.objectContaining({
      runId: RUN_ID,
      agentId: AGENT_ID,
      orgId: ORG_ID,
      deviceId: DEVICE_ID,
      // The resolved logical model, not the policy's free-form string.
      model: 'claude-sonnet-5-5',
      maxTurns: 9,
    }));
  });

  it('the run loop resolves the same role admission did (act-mode full -> remediation)', async () => {
    seedRows({ effective: policy({ mode: 'act' }), modeAtStart: 'act' });

    await executeAgentRun(RUN_ID);

    expect(resolveModel).toHaveBeenCalledWith(expect.objectContaining({ surface: 'ai_agents', role: 'remediation' }));
  });

  it('a policy with no bound offering follows the ai_agents assignment default', async () => {
    seedRows({ effective: policy() });
    resolveModel.mockResolvedValue(makeResolvedModel('platform', { surface: 'ai_agents', logicalModel: 'claude-default-x' }));

    await executeAgentRun(RUN_ID);

    expect(resolveModel).toHaveBeenCalledWith({ partnerId: PARTNER_ID, orgId: ORG_ID, surface: 'ai_agents', role: 'analysis' });
    expect(createAgentRunSession).toHaveBeenCalledWith(
      expect.objectContaining({ model: 'claude-default-x' }),
    );
  });

  it('an allowed tool call gets a real ledger execution id, threaded onto the outcome', async () => {
    seedRows();
    scriptQuery({
      toolCalls: [{ tool: 'query_devices', input: { status: 'online' } }],
      assistantText: 'done',
    });

    await executeAgentRun(RUN_ID);

    expect(startToolExecution).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'session-1',
      toolName: 'query_devices',
      toolInput: { status: 'online' },
    }));
    expect(completeToolExecution).toHaveBeenCalledWith(expect.objectContaining({
      executionId: 'exec-1',
      isError: false,
      durationMs: 5,
    }));

    const final = finalTransition()!;
    const outcome = final.patch.outcome as { executedActions: Array<{ executionId: string }> };
    expect(outcome.executedActions[0]!.executionId).toBe('exec-1');
  });

  // #10411: a failed run tool call kept only status 'failed' — the reason
  // survived only in the model's prose.
  it('a failed allowed tool call hands its result to the ledger row for the error text', async () => {
    seedRows();
    scriptQuery({
      toolCalls: [{
        tool: 'query_devices',
        input: { status: 'online' },
        result: { output: JSON.stringify({ error: 'Device is offline' }), isError: true },
      }],
      assistantText: 'done',
    });

    await executeAgentRun(RUN_ID);

    expect(completeToolExecution).toHaveBeenCalledWith(expect.objectContaining({
      executionId: 'exec-1',
      isError: true,
      output: JSON.stringify({ error: 'Device is offline' }),
    }));
  });

  it('a ledger write failure never blocks the tool call — falls back to (inline)', async () => {
    seedRows();
    startToolExecution.mockRejectedValueOnce(new Error('db unavailable'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    scriptQuery({
      toolCalls: [{ tool: 'query_devices', input: { status: 'online' } }],
      assistantText: 'done',
    });

    await executeAgentRun(RUN_ID);

    // The gate still allowed the call — the ledger write is observability
    // only, never authorization.
    expect(preVerdicts[0]).toMatchObject({ allowed: true });
    expect(completeToolExecution).not.toHaveBeenCalled();

    const final = finalTransition()!;
    expect(final.to).toBe('completed');
    const outcome = final.patch.outcome as { executedActions: Array<{ executionId: string; result: string }> };
    expect(outcome.executedActions[0]).toMatchObject({ executionId: '(inline)', result: 'ok' });
  });

  it('reconciles hung executions and closes the session on finish', async () => {
    seedRows();

    await executeAgentRun(RUN_ID);

    expect(reconcileHungExecutions).toHaveBeenCalledWith('session-1');
    expect(closeAgentRunSession).toHaveBeenCalledWith('session-1', 'completed');
  });

  it('closes the session as failed when the run itself fails', async () => {
    seedRows();
    scriptQuery({
      results: [resultMessage({ subtype: 'error_during_execution', is_error: true, result: undefined, errors: ['boom'] })],
    });

    await executeAgentRun(RUN_ID);

    expect(finalTransition()!.to).toBe('failed');
    expect(closeAgentRunSession).toHaveBeenCalledWith('session-1', 'failed');
  });

  it('still reconciles and closes the session when finishRun loses the CAS (!moved)', async () => {
    seedRows();
    // First call is the queued->running CAS (must succeed so a session gets
    // created); the second is finishRun's running->completed CAS, which loses
    // to a competing executor (or reapStalledAgentRuns) here.
    transitionRunStatus.mockResolvedValueOnce(true).mockResolvedValueOnce(false);

    await executeAgentRun(RUN_ID);

    expect(transitionRunStatus).toHaveBeenCalledTimes(2);
    expect(reconcileHungExecutions).toHaveBeenCalledWith('session-1');
    expect(closeAgentRunSession).toHaveBeenCalledWith('session-1', 'completed');
  });

  it('still reconciles and closes the session when something throws after session creation', async () => {
    seedRows();
    createBreezeMcpServer.mockImplementationOnce(() => {
      throw new Error('boom — mcp server construction failed');
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await executeAgentRun(RUN_ID);

    // The run still ends up `failed` via executeAgentRun's outer catch, and
    // the session created just before the throw is still cleaned up.
    expect(finalTransition()!.to).toBe('failed');
    expect(reconcileHungExecutions).toHaveBeenCalledWith('session-1');
    expect(closeAgentRunSession).toHaveBeenCalledWith('session-1', 'failed');
  });

  it('a denied call never reaches the ledger — no execution row is started', async () => {
    seedRows({ effective: policy({ toolAllowlist: [] }) });
    scriptQuery({
      toolCalls: [{ tool: 'manage_services', input: { action: 'restart', deviceId: DEVICE_ID, serviceName: 'Spooler' } }],
      assistantText: 'denied',
    });

    await executeAgentRun(RUN_ID);

    expect(startToolExecution).not.toHaveBeenCalled();
  });

  it('a proposed (shadow) call never reaches the ledger — no execution row is started', async () => {
    seedRows({ effective: policy({ toolAllowlist: ['manage_services'] }) });
    scriptQuery({
      toolCalls: [{ tool: 'manage_services', input: { action: 'restart', deviceId: DEVICE_ID, serviceName: 'Spooler' } }],
      assistantText: 'proposed',
    });

    await executeAgentRun(RUN_ID);

    expect(startToolExecution).not.toHaveBeenCalled();
  });
});

describe('act verification timeout budget (review fix)', () => {
  it('the verification read leaves headroom under the post-hook timeout for the failed-verification alert insert', () => {
    // safePostToolUse (aiAgentSdkTools.ts) caps the WHOLE postToolUse hook
    // at POST_TOOL_USE_TIMEOUT_MS. The verification read that runs inside
    // it (actVerify.ts's VERIFY_READ_TIMEOUT_MS) — plus the alert insert
    // that can follow it — must never be allowed to exceed that outer cap,
    // or a read well within its OWN budget still gets abandoned mid-flight.
    const ALERT_INSERT_BUDGET_MS = 1_000;
    expect(VERIFY_READ_TIMEOUT_MS + ALERT_INSERT_BUDGET_MS).toBeLessThan(POST_TOOL_USE_TIMEOUT_MS);
  });
});

describe('computeRunVerdict', () => {
  function executed(overrides: Partial<AgentRunOutcome['executedActions'][number]> = {}) {
    return { tool: 'manage_services', executionId: 'exec-1', result: 'ok' as const, durationMs: 5, ...overrides };
  }

  it('no_action when nothing acted (no executedActions carry a verification field)', () => {
    expect(computeRunVerdict({ executedActions: [], proposedActions: [] })).toBe('no_action');
    expect(computeRunVerdict({ executedActions: [executed()], proposedActions: [] })).toBe('no_action');
  });

  it('remediated when every acted op verified passed, with no proposals', () => {
    const outcome = {
      executedActions: [executed({ verification: 'passed', execution: 'succeeded' })],
      proposedActions: [],
    };
    expect(computeRunVerdict(outcome)).toBe('remediated');
  });

  it('needs_attention when ANY acted op verified failed or inconclusive', () => {
    expect(computeRunVerdict({
      executedActions: [
        executed({ verification: 'passed', execution: 'succeeded' }),
        executed({ verification: 'failed', execution: 'succeeded' }),
      ],
      proposedActions: [],
    })).toBe('needs_attention');
    expect(computeRunVerdict({
      executedActions: [executed({ verification: 'inconclusive', execution: 'unknown' })],
      proposedActions: [],
    })).toBe('needs_attention');
  });

  it('partial when every acted op passed but the run ALSO left proposals', () => {
    const outcome = {
      executedActions: [executed({ verification: 'passed', execution: 'succeeded' })],
      proposedActions: [{ tool: 'run_script', args: {} }],
    };
    expect(computeRunVerdict(outcome)).toBe('partial');
  });

  it('needs_attention takes priority over partial when both conditions hold', () => {
    const outcome = {
      executedActions: [executed({ verification: 'failed', execution: 'succeeded' })],
      proposedActions: [{ tool: 'run_script', args: {} }],
    };
    expect(computeRunVerdict(outcome)).toBe('needs_attention');
  });

  // Review fix: the (execution, verification) rollup is a PAIR — a clean
  // verdict requires BOTH halves, not verification alone. Otherwise a
  // dispatch failure whose read-back never ran ('skipped') rolls up as a
  // success.
  it('needs_attention when verification is skipped, even with no failure/inconclusive present', () => {
    const outcome = {
      executedActions: [executed({ verification: 'skipped', execution: 'failed' })],
      proposedActions: [],
    };
    expect(computeRunVerdict(outcome)).toBe('needs_attention');
  });

  it('needs_attention when verification passed but execution itself did not succeed', () => {
    for (const execution of ['failed', 'timeout', 'unknown'] as const) {
      expect(computeRunVerdict({
        executedActions: [executed({ verification: 'passed', execution })],
        proposedActions: [],
      })).toBe('needs_attention');
    }
  });
});

describe('verdict profile in the run loop (P2-1)', () => {
  function emptyOutcome(): AgentRunOutcome {
    return { proposedActions: [], executedActions: [], deniedActions: [], toolExecutionCount: 0 };
  }

  const validVerdict = {
    classification: 'transient_self_healed' as const,
    confidence: 0.9,
    rationale: 'Disk usage returned to normal on its own; no action needed.',
  };

  /** Every field the outcome-tool branch bypasses (guardrailPolicy, sessionId,
   *  act plumbing…) is dead weight for these tests — the branch returns
   *  before touching any of it — so the whole object is cast `as never` at
   *  the call site, same precedent as the direct post-hook test above. */
  function preArgs(profile: AiAgentRunProfile) {
    return {
      run: { id: RUN_ID, orgId: ORG_ID, agentId: AGENT_ID, profile },
      agentName: 'Front Desk Triage',
      agentAuth: {},
      agentKind: 'triage',
      guardrailPolicy: {
        enabled: true,
        mode: 'shadow',
        toolAllowlist: [],
        protectedResources: { services: [], paths: [], registryKeys: [], deviceTags: [] },
        deviceId: null,
        deviceSiteId: null,
      },
      outcome: emptyOutcome(),
      intentIds: [],
      sessionId: null,
      pairing: createAgentRunCallPairing(),
      actReservation: { count: 0 },
      deadlineMs: Date.now() + 60_000,
    };
  }

  it('pre-hook allows submit_alert_verdict on a verdict run and denies it on a full run', async () => {
    const pre = createAgentRunPreToolUse(preArgs('verdict') as never);
    expect(await pre('submit_alert_verdict', validVerdict)).toMatchObject({ allowed: true });

    const preFull = createAgentRunPreToolUse(preArgs('full') as never);
    expect((await preFull('submit_alert_verdict', validVerdict)).allowed).toBe(false);
  });

  it('post-hook captures the validated verdict into outcome.alertVerdict and counts no execution', async () => {
    const outcome = emptyOutcome();
    const post = createAgentRunPostToolUse({
      outcome,
      pairing: createAgentRunCallPairing(),
      run: { id: RUN_ID, orgId: ORG_ID, agentId: AGENT_ID, deviceId: null, profile: 'verdict' },
      agentUserId: USER_A,
    } as never);

    await post('submit_alert_verdict', validVerdict, '{"status":"recorded"}', false, 5);

    expect(outcome.alertVerdict).toEqual(validVerdict);
    expect(outcome.toolExecutionCount).toBe(0);
  });

  // Review fix (fix round 1, IMPORTANT 4): the outcome-tool branch sits AHEAD
  // of `checkAgentGuardrails`, which is where the env-flag + DB kill switch
  // are normally enforced — closing that gap so a kill-switched run cannot
  // record a verdict either.
  it('outcome tool is denied when the env-level kill switch is off, even on a verdict run', async () => {
    vi.stubEnv('BREEZE_AI_AGENTS_ENABLED', 'false');
    const outcome = emptyOutcome();
    const pre = createAgentRunPreToolUse({ ...preArgs('verdict'), outcome } as never);

    const result = await pre('submit_alert_verdict', validVerdict);

    expect(result).toEqual({ allowed: false, error: 'Autonomous AI agents are disabled' });
    expect(outcome.alertVerdict).toBeUndefined();
  });

  it('outcome tool is denied when the DB kill switch is engaged, even on a verdict run', async () => {
    getCachedAiKillStateSnapshot.mockReturnValue({ killed: true, epoch: 7 });
    const outcome = emptyOutcome();
    const pre = createAgentRunPreToolUse({ ...preArgs('verdict'), outcome } as never);

    const result = await pre('submit_alert_verdict', validVerdict);

    expect(result).toEqual({ allowed: false, error: 'Autonomous AI agents are kill-switched (epoch 7)' });
    expect(outcome.alertVerdict).toBeUndefined();
  });

  // Review fix (fix round 1, IMPORTANT 2, PLAN CHANGE): a bare `manage_alerts`
  // in the guardrail's toolAllowlist (which on a FULL run also grants
  // acknowledge/resolve/suppress) must never let this mutation reach
  // 'propose' on a verdict run — denied outright instead, defense-in-depth
  // on top of `driveSdkLoop` no longer building that allowlist from the
  // agent's raw `full`-profile list in the first place.
  it('verdict run denies any non-allow disposition outright (propose/act), even with a broad allowlist', async () => {
    const outcome = emptyOutcome();
    const pre = createAgentRunPreToolUse({
      run: { id: RUN_ID, orgId: ORG_ID, agentId: AGENT_ID, profile: 'verdict' },
      agentName: 'Front Desk Triage',
      agentAuth: {},
      agentKind: 'triage',
      guardrailPolicy: {
        enabled: true,
        mode: 'shadow',
        toolAllowlist: ['manage_alerts'],
        protectedResources: { services: [], paths: [], registryKeys: [], deviceTags: [] },
        deviceId: DEVICE_ID,
        deviceSiteId: SITE_ID,
      },
      outcome,
      intentIds: [],
      sessionId: null,
      pairing: createAgentRunCallPairing(),
      actReservation: { count: 0 },
      deadlineMs: Date.now() + 60_000,
    } as never);

    const result = await pre('manage_alerts', { action: 'suppress', alertId: ALERT_ID, suppressDuration: 24 });

    expect(result).toEqual({ allowed: false, error: 'verdict runs are read-only' });
    expect(outcome.deniedActions).toContainEqual({ tool: 'manage_alerts', reason: 'verdict runs are read-only' });
    expect(outcome.proposedActions).toEqual([]);
  });

  // Review round 2 (Minor 2): a REAL guardrail deny (here, the device-less-
  // mutation deny — `policy.deviceId === null`) must keep its own specific
  // reason on a verdict run, not get overwritten by the generic "verdict
  // runs are read-only". This is exactly why the verdict-profile branch was
  // moved BELOW `check.disposition === 'deny'` in runLoop.ts — before the
  // fix, this deny reason was clobbered.
  it('a real guardrail deny on a verdict run keeps its own specific reason, not the generic "verdict runs are read-only"', async () => {
    const outcome = emptyOutcome();
    const pre = createAgentRunPreToolUse({
      run: { id: RUN_ID, orgId: ORG_ID, agentId: AGENT_ID, profile: 'verdict' },
      agentName: 'Front Desk Triage',
      agentAuth: {},
      agentKind: 'triage',
      guardrailPolicy: {
        enabled: true,
        mode: 'shadow',
        toolAllowlist: ['manage_alerts'],
        protectedResources: { services: [], paths: [], registryKeys: [], deviceTags: [] },
        deviceId: null, // device-less run — checkAgentGuardrails denies mutations outright
        deviceSiteId: null,
      },
      outcome,
      intentIds: [],
      sessionId: null,
      pairing: createAgentRunCallPairing(),
      actReservation: { count: 0 },
      deadlineMs: Date.now() + 60_000,
    } as never);

    const result = await pre('manage_alerts', { action: 'suppress', alertId: ALERT_ID, suppressDuration: 24 });

    const expectedReason = 'Tool "manage_alerts" mutates and the run is not device-bound';
    expect(result).toEqual({ allowed: false, error: expectedReason });
    expect(outcome.deniedActions).toContainEqual({ tool: 'manage_alerts', reason: expectedReason });
    expect(outcome.deniedActions).not.toContainEqual({ tool: 'manage_alerts', reason: 'verdict runs are read-only' });
  });

  // Review fix (fix round 1, IMPORTANT 2 + 5, PLAN CHANGE — supersedes the
  // original "intersects the agent's allowlist" design): the floor is served
  // regardless of what the agent's OWN allowlist grants.
  it('always exposes the pinned floor + outcome tool to the SDK, regardless of the agent allowlist, with the verdict limits', async () => {
    seedRows({
      // Deliberately mismatched agent allowlist — proves the floor is served
      // regardless, not intersected.
      effective: policy({ toolAllowlist: ['manage_services'] }),
      profile: 'verdict',
    });
    scriptQuery({ assistantText: 'Verdict recorded.' });

    await executeAgentRun(RUN_ID);

    expect(lastQueryOptions?.allowedTools).toEqual([
      'mcp__breeze__manage_alerts',
      'mcp__breeze__get_device_details',
      'mcp__breeze__get_device_hardware_health',
      'mcp__breeze__get_device_time_status',
      'mcp__breeze__list_time_sync_issues',
      'mcp__breeze__analyze_metrics',
      'mcp__breeze__query_monitors',
      'mcp__breeze__submit_alert_verdict',
    ]);
    expect(lastQueryOptions?.maxTurns).toBe(4);
    expect(lastQueryOptions?.maxBudgetUsd).toBe(0.05);

    const extraTools = createBreezeMcpServer.mock.calls[0]?.[4] as unknown[] | undefined;
    expect(extraTools).toBeDefined();
    expect(extraTools!.length).toBeGreaterThan(0);

    // F2 fix (Task 16c): createBreezeMcpServer's 6th param (options.onlyTools)
    // must narrow the REGISTRY, not just allowedTools — same five bare names
    // as the allowedTools assertion above, minus the mcp__breeze__ prefix and
    // the outcome tool (which is never in the registry — it rides on
    // extraTools instead, asserted separately above).
    const mcpServerOptions = createBreezeMcpServer.mock.calls[0]?.[5] as
      | { onlyTools?: ReadonlySet<string> }
      | undefined;
    expect(mcpServerOptions?.onlyTools).toEqual(
      new Set(['manage_alerts', 'get_device_details', 'get_device_hardware_health', 'get_device_time_status', 'list_time_sync_issues', 'analyze_metrics', 'query_monitors']),
    );
  });

  // Task 16e — live-check follow-up. `outcome.budgetExceeded` must reflect
  // THIS run's effective budget (`runLimits.maxBudgetCentsPerRun`, 5 cents
  // for the default verdict profile — asserted via `maxBudgetUsd` above),
  // not the agent's top-level `limits.maxBudgetCentsPerRun` (50 cents by
  // default). A run costing 3 cents against a 5-cent verdict budget is
  // under both the SDK's own `maxBudgetUsd` ceiling and the local
  // `costCents > runLimits.maxBudgetCentsPerRun` backstop, so neither one
  // should ever flip `budgetExceeded` true.
  it('a verdict run costing 3 cents against the 5-cent verdict budget does NOT flag budgetExceeded', async () => {
    seedRows({ effective: policy({ toolAllowlist: [] }), profile: 'verdict' });
    scriptQuery({
      assistantText: 'Verdict recorded.',
      results: [resultMessage({ total_cost_usd: 0.03, usage: { input_tokens: 0, output_tokens: 3_000 } })],
    });

    await executeAgentRun(RUN_ID);

    expect(lastQueryOptions?.maxBudgetUsd).toBe(0.05);
    const final = finalTransition()!;
    expect(final.to).toBe('completed');
    expect(final.patch.costCents).toBe(3);
    const outcome = final.patch.outcome as AgentRunOutcome;
    expect(outcome.budgetExceeded).toBeFalsy();
  });

  // #6909 Task A — supersedes the old "unrestricted registry tool set"
  // negative control: a full run no longer gets the whole catalog. It gets
  // every read-only tool plus whatever the agent's OWN toolAllowlist admits
  // (`fullRunToolExposure`), and passes that as `onlyTools` too. `extraTools`
  // (the outcome-tool slot) stays empty — `full` has no outcome tool.
  it('a full-profile run is exposed read-only tools plus its own allowlisted tools, not the whole registry', async () => {
    const allowlist = ['manage_services'];
    seedRows({ effective: policy({ toolAllowlist: allowlist }) }); // profile defaults to 'full'
    scriptQuery({ assistantText: 'All good.' });

    await executeAgentRun(RUN_ID);

    const expectedExposure = fullRunToolExposure(allowlist);
    // Read-only tools are always in the floor; an allowlisted mutating tool
    // (manage_services) is too; a non-allowlisted mutating tool is not.
    expect(expectedExposure).toEqual(expect.arrayContaining(['manage_services']));
    expect(expectedExposure).not.toContain('run_script');
    expect(expectedExposure).not.toContain('manage_startup_items');
    expect(lastQueryOptions?.allowedTools).toEqual(
      expect.arrayContaining(expectedExposure.map((name) => `mcp__breeze__${name}`)),
    );
    expect(lastQueryOptions?.allowedTools).toHaveLength(expectedExposure.length);
    expect(lastQueryOptions?.allowedTools).not.toEqual(BREEZE_MCP_TOOL_NAMES);
    const extraTools = createBreezeMcpServer.mock.calls[0]?.[4] as unknown[] | undefined;
    expect(extraTools ?? []).toEqual([]);

    // A full run now DOES pass onlyTools — the exposure floor above, not
    // undefined/the whole registry.
    const mcpServerOptions = createBreezeMcpServer.mock.calls[0]?.[5];
    expect(mcpServerOptions).toEqual({ onlyTools: new Set(expectedExposure) });
  });

  it('a full-profile run with an empty allowlist still exposes the read-only floor', async () => {
    seedRows({ effective: policy({ toolAllowlist: [] }) });
    scriptQuery({ assistantText: 'All good.' });

    await executeAgentRun(RUN_ID);

    const expectedExposure = fullRunToolExposure([]);
    expect(expectedExposure.length).toBeGreaterThan(0);
    expect(lastQueryOptions?.allowedTools).toEqual(
      expect.arrayContaining(expectedExposure.map((name) => `mcp__breeze__${name}`)),
    );
    expect(lastQueryOptions?.allowedTools).toHaveLength(expectedExposure.length);
  });

  // #7427: `fullRunToolExposure` walks the `aiTools` registry, which carries
  // tools the SDK server may not declare (historically #3300's
  // KNOWN_MISSING_TOOL_TIERS, emptied in W04 #6758). Passing one as `onlyTools` makes
  // `createBreezeMcpServer` throw outside production and log an error on
  // every full run in production. Exposure — `onlyTools` AND `allowedTools` —
  // must be the floor intersected with what the server actually declares.
  it('a full-profile run never passes an undeclared tool name as onlyTools or allowedTools', async () => {
    const floor = fullRunToolExposure(['manage_services']);
    // Two genuinely exposed names the "server" does not declare.
    const undeclared = ['query_devices', 'manage_services'];
    expect(floor).toEqual(expect.arrayContaining(undeclared));
    const declared = [...aiTools.keys()].filter((name) => !undeclared.includes(name));
    listChatSurfaceToolNames.mockImplementation(() => declared);
    seedRows({ effective: policy({ toolAllowlist: ['manage_services'] }) }); // profile defaults to 'full'
    scriptQuery({ assistantText: 'All good.' });

    await executeAgentRun(RUN_ID);

    const onlyTools = (createBreezeMcpServer.mock.calls[0]?.[5] as { onlyTools?: ReadonlySet<string> } | undefined)
      ?.onlyTools;
    expect(onlyTools).toBeDefined();
    const declaredSet = new Set(declared);
    expect([...onlyTools!].filter((name) => !declaredSet.has(name))).toEqual([]);
    // Nothing else is lost: every declared floor name is still registered…
    const expected = floor.filter((name) => declaredSet.has(name));
    expect(onlyTools).toEqual(new Set(expected));
    // …and `allowedTools` agrees with `onlyTools` (one source of truth).
    expect(lastQueryOptions?.allowedTools).toEqual(
      expect.arrayContaining(expected.map((name) => `mcp__breeze__${name}`)),
    );
    expect(lastQueryOptions?.allowedTools).toHaveLength(expected.length);
    for (const name of undeclared) {
      expect(lastQueryOptions?.allowedTools).not.toContain(`mcp__breeze__${name}`);
    }
  });

  // Review fix (fix round 1, IMPORTANT 3): a verdict run that submitted its
  // verdict but then hit `error_max_turns` before any further assistant text
  // must NOT be marked a ceiling failure — `outcome.alertVerdict` alone is
  // "produced something", same as an executed action or a proposal.
  it('a verdict run that submitted its verdict then hit max_turns finishes normally, not failed', async () => {
    seedRows({ effective: policy({ toolAllowlist: [] }), profile: 'verdict' });
    scriptQuery({
      toolCalls: [{ tool: 'submit_alert_verdict', input: validVerdict }],
      // No assistantText: `result.summary` stays empty, so alertVerdict is
      // the ONLY thing that can save this run from `!producedSomething`.
      results: [resultMessage({ subtype: 'error_max_turns', is_error: true })],
    });

    await executeAgentRun(RUN_ID);

    const final = finalTransition()!;
    expect(final.to).toBe('completed');
    expect(final.patch.errorCode).toBeUndefined();
    const outcome = final.patch.outcome as AgentRunOutcome;
    expect(outcome.alertVerdict).toEqual(validVerdict);
    expect(outcome.maxTurnsExceeded).toBe(true);
  });

  // Review fix (fix round 1, MINOR 10): the badge is the surface for a
  // verdict run, and fix-watches are act-lane only — neither applies.
  it('finishRun skips run-finished notifications and fix-watch scheduling for a verdict-profile run', async () => {
    seedRows({ effective: policy({ toolAllowlist: [] }), profile: 'verdict' });
    scriptQuery({ assistantText: 'Verdict recorded.' });

    await executeAgentRun(RUN_ID);

    expect(finalTransition()?.to).toBe('completed');
    expect(resolveRecipientUserIds).not.toHaveBeenCalled();
    expect(scheduleFixWatch).not.toHaveBeenCalled();
  });

  it('finishRun still notifies and schedules fix-watch for a full-profile run (contrast)', async () => {
    // #6908: not alert-triggered here — this test is about the verdict-profile
    // contrast, not the (separate) alert/no_action suppression covered in
    // runFinishedNotify.test.ts, so keep it off that narrower path.
    seedRows({ triggerKind: 'manual', effective: policy({ toolAllowlist: [] }) }); // profile defaults to 'full'
    scriptQuery({ assistantText: 'All good.' });

    await executeAgentRun(RUN_ID);

    expect(finalTransition()?.to).toBe('completed');
    expect(resolveRecipientUserIds).toHaveBeenCalled();
    expect(scheduleFixWatch).toHaveBeenCalled();
  });
});

// #6909 Task A — `fullRunToolExposure` unit coverage, independent of the
// run-loop plumbing above. Pure function: given an agent's OWN
// `toolAllowlist`, it must expose every read-only tool plus any mutating
// tool/action that allowlist admits, and nothing else.
describe('fullRunToolExposure (#6909)', () => {
  it('exposes an allowlisted mutating tool, the read-only floor, and NOT an un-allowlisted mutating tool', () => {
    const exposure = fullRunToolExposure(['disk_cleanup:execute', 'manage_alerts:resolve']);

    // The two allowlisted tools (bare names — SDK exposure is tool-level only).
    expect(exposure).toEqual(expect.arrayContaining(['disk_cleanup', 'manage_alerts']));
    // A read-only tool with no allowlist entry at all is still exposed.
    expect(exposure).toEqual(expect.arrayContaining(['query_devices', 'get_device_details']));
    // A mutating tool the allowlist never names is NOT exposed.
    expect(exposure).not.toContain('run_script');
    expect(exposure).not.toContain('manage_startup_items');
  });

  it('exposes only the read-only floor for an empty allowlist', () => {
    const exposure = fullRunToolExposure([]);
    expect(exposure.length).toBeGreaterThan(0);
    expect(exposure).toContain('query_devices');
    // Wholly-mutating tools (no read-only action at all) stay unexposed.
    expect(exposure).not.toContain('run_script');
    expect(exposure).not.toContain('manage_startup_items');
  });

  it('keeps a mixed-action tool exposed for its read-only actions even when its mutating actions are not allowlisted', () => {
    // manage_patches: list/compliance are read-only; install/approve/scan are
    // not — none of those mutating actions are in this allowlist.
    const exposure = fullRunToolExposure(['manage_alerts:acknowledge']);
    expect(exposure).toContain('manage_patches');
  });
});

// Phase 2 wave P2-1 (alert verdicts), Task 8, review round 1: `finalizeVerdict`'s
// wiring into `persistAlertVerdict` — call args, intentId propagation
// (BEFORE the awaiting_approval/completed decision, IMPORTANT 3), the
// IMPORTANT-4 stale-status skip, and the verdict_missing /
// verdict_persist_failed error codes. Persistence internals (insert/
// supersede/createActionIntent) are covered in alertVerdicts.test.ts;
// `persistAlertVerdict` is mocked here (see its `vi.mock` above) so these
// tests exercise only the run-loop-level wiring.
describe('finalizeVerdict → persistAlertVerdict wiring (P2-1, Task 8, review round 1)', () => {
  const validVerdict = {
    classification: 'transient_self_healed' as const,
    confidence: 0.9,
    rationale: 'Disk usage returned to normal on its own; no action needed.',
  };

  const verdictWithSuggestion = {
    classification: 'actionable' as const,
    confidence: 0.9,
    rationale: 'Disk at 96%; safe to suppress while capacity is added.',
    suggestedAction: {
      tool: 'manage_alerts' as const, action: 'suppress' as const, alertId: ALERT_ID, suppressDuration: 24,
    },
  };

  it('calls persistAlertVerdict with the run (no agentId field) + the loop\'s agentAuth, pushes a returned intentId onto intentIds BEFORE the status decision, and records alertVerdictIntent', async () => {
    seedRows({ effective: policy({ toolAllowlist: [] }), profile: 'verdict' });
    scriptQuery({ toolCalls: [{ tool: 'submit_alert_verdict', input: verdictWithSuggestion }] });
    persistAlertVerdict.mockResolvedValue({
      verdictId: 'verdict-99', intentId: 'intent-xyz', suggestionDisposition: 'intent_created',
    });

    await executeAgentRun(RUN_ID);

    expect(persistAlertVerdict).toHaveBeenCalledTimes(1);
    const [runArg, verdictArg, agentAuthArg] = persistAlertVerdict.mock.calls[0]!;
    // `agentId` was dropped (review round 1 minor fix — unused). `toolAllowlist`
    // (review round 2, IMPORTANT 1) is the run's own effective allowlist off
    // its stored policySnapshot — `policy({ toolAllowlist: [] })` above.
    expect(runArg).toEqual({
      id: RUN_ID, orgId: ORG_ID, alertId: ALERT_ID, correlationGroupId: null, deviceId: DEVICE_ID,
      toolAllowlist: [],
    });
    expect(verdictArg).toEqual(verdictWithSuggestion);
    expect(agentAuthArg).toBeTruthy();

    const final = finalTransition()!;
    // IMPORTANT 3: a pending intent linked by persistAlertVerdict must be
    // counted BEFORE the awaiting_approval/completed decision — this run
    // must NOT finish `completed` despite creating a live approval.
    expect(final.to).toBe('awaiting_approval');
    expect(final.patch.errorCode).toBeUndefined();
    expect(final.patch.intentIds).toContain('intent-xyz');
    const outcome = final.patch.outcome as AgentRunOutcome;
    expect(outcome.alertVerdictIntent).toEqual({ disposition: 'intent_created' });
  });

  it('records alertVerdictIntent with a reason when the suggestion was not turned into an intent', async () => {
    seedRows({ effective: policy({ toolAllowlist: [] }), profile: 'verdict' });
    scriptQuery({ toolCalls: [{ tool: 'submit_alert_verdict', input: verdictWithSuggestion }] });
    persistAlertVerdict.mockResolvedValue({
      verdictId: 'verdict-99', intentId: null, suggestionDisposition: 'not_created', suggestionReason: 'no_eligible_approvers',
    });

    await executeAgentRun(RUN_ID);

    const final = finalTransition()!;
    expect(final.to).toBe('completed'); // no intent id was linked — stays completed
    const outcome = final.patch.outcome as AgentRunOutcome;
    expect(outcome.alertVerdictIntent).toEqual({ disposition: 'not_created', reason: 'no_eligible_approvers' });
  });

  it('does not record alertVerdictIntent when the verdict carried no suggestedAction at all', async () => {
    seedRows({ effective: policy({ toolAllowlist: [] }), profile: 'verdict' });
    scriptQuery({ toolCalls: [{ tool: 'submit_alert_verdict', input: validVerdict }] });
    // Default beforeEach mock: intentId null, suggestionDisposition 'not_created'.

    await executeAgentRun(RUN_ID);

    const final = finalTransition()!;
    const outcome = final.patch.outcome as AgentRunOutcome;
    expect(outcome.alertVerdictIntent).toBeUndefined();
  });

  it('sets errorCode verdict_missing and runVerdict needs_attention when a verdict run finishes without ever calling submit_alert_verdict', async () => {
    seedRows({ effective: policy({ toolAllowlist: [] }), profile: 'verdict' });
    scriptQuery({ assistantText: 'Looked into it.' }); // no submit_alert_verdict call

    await executeAgentRun(RUN_ID);

    expect(persistAlertVerdict).not.toHaveBeenCalled();
    const final = finalTransition()!;
    // Status stays whatever the loop chose — 'completed' — NOT converted to 'failed'.
    expect(final.to).toBe('completed');
    expect(final.patch.errorCode).toBe('verdict_missing');
    const outcome = final.patch.outcome as AgentRunOutcome;
    expect(outcome.runVerdict).toBe('needs_attention');
  });

  it('sets errorCode verdict_persist_failed (without converting the run to failed) when persistAlertVerdict throws', async () => {
    seedRows({ effective: policy({ toolAllowlist: [] }), profile: 'verdict' });
    scriptQuery({ toolCalls: [{ tool: 'submit_alert_verdict', input: validVerdict }] });
    persistAlertVerdict.mockRejectedValue(new Error('db unavailable'));

    await executeAgentRun(RUN_ID);

    const final = finalTransition()!;
    expect(final.to).toBe('completed');
    expect(final.patch.errorCode).toBe('verdict_persist_failed');
  });

  // IMPORTANT 4: the stall reaper (or a second executor) may have already
  // moved this run out of `running` while the SDK loop was in flight —
  // persistence must be skipped rather than orphan a live verdict row + a
  // live approval request under a run nobody owns anymore.
  it('skips persistAlertVerdict and warns when the run has left `running` before persistence could run', async () => {
    seedRows({ effective: policy({ toolAllowlist: [] }), profile: 'verdict' });
    scriptQuery({ toolCalls: [{ tool: 'submit_alert_verdict', input: validVerdict }] });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    // `finalizeVerdict`'s IMPORTANT-4 re-read of `ai_agent_runs.status` is
    // the SECOND read of that table (the first is `loadRunContext`'s seeded
    // one) — queue it explicitly rather than let the default synthesis
    // (which would report 'running') answer it.
    dbMockState.rowQueues.ai_agent_runs!.push([{ status: 'cancelled' }]);

    await executeAgentRun(RUN_ID);

    expect(persistAlertVerdict).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalled();
    const final = finalTransition()!;
    expect(final.to).toBe('completed');
    expect(final.patch.errorCode).toBeUndefined(); // not verdict_missing — the verdict WAS produced, just not persisted
  });

  it('does not touch persistAlertVerdict or the errorCode for a full-profile run (negative control)', async () => {
    seedRows({ effective: policy({ toolAllowlist: [] }) }); // profile defaults to 'full'
    scriptQuery({ assistantText: 'All good.' });

    await executeAgentRun(RUN_ID);

    expect(persistAlertVerdict).not.toHaveBeenCalled();
    const final = finalTransition()!;
    expect(final.to).toBe('completed');
    expect(final.patch.errorCode).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// AI model registry W09 (#7607, Task 11): an agent run fails over between
// hops only on a classified PRE-OUTPUT provider failure, each hop on its own
// reservation key, binding, funding and SDK child grants.
// ---------------------------------------------------------------------------
describe('W09 run failover', () => {
  const USAGE = { input_tokens: 1000, output_tokens: 400 };
  const primary = () => makeResolvedModel('platform', {
    surface: 'ai_agents', role: 'analysis', offering: { id: 'p', displayName: 'P' }, failoverRemaining: ['k'],
  });
  const backup = (over: Partial<ReturnType<typeof makeResolvedModel>> = {}) => makeResolvedModel('anthropic_byok', {
    surface: 'ai_agents', role: 'analysis', offering: { id: 'k', displayName: 'K' },
    failover: { fromOfferingId: 'p', hop: 1, cause: 'overloaded' }, failoverRemaining: [], ...over,
  });
  const retry = (attempt: number) => ({
    type: 'system', subtype: 'api_retry', attempt, max_retries: 10, retry_delay_ms: 0, error_status: 529, error: 'overloaded',
  });
  const successResult = () => resultMessage({ usage: USAGE });
  const errorResult = () => resultMessage({
    subtype: 'error_during_execution', is_error: true, usage: { input_tokens: 0, output_tokens: 0 },
  });
  /** A pre-output provider error that still reports billed tokens (Codex review 1). */
  const errorResultWithUsage = (o: { status: number; usage: Record<string, number> }) => resultMessage({
    subtype: 'success', is_error: true, api_error_status: o.status, result: `API Error: ${o.status}`, usage: o.usage,
  });
  /**
   * A tool the model ran: drives the MCP pre/post hooks exactly like
   * `scriptQuery` does. Deliberately yields NO assistant `tool_use` frame, so
   * `sawOutput` stays false and only the "a tool executed in this hop" guard
   * can stop the failover.
   */
  const toolUseThenExecute = (tool: string) => ({ __tool: tool });
  type Step = Record<string, unknown>;
  const queryOptions: Array<Record<string, unknown>> = [];

  /** The n-th `query()` call gets the n-th script. A step after an abort throws, as the real iterator does. */
  function scriptQueries(scripts: Step[][]) {
    let n = 0;
    queryMock.mockImplementation((params: { prompt: unknown; options: Record<string, unknown> }) => {
      lastQueryOptions = params.options;
      queryOptions.push(params.options);
      const script = scripts[n++] ?? [];
      const signal = (params.options.abortController as AbortController).signal;
      const generator = (async function* () {
        for (const step of script) {
          if (signal.aborted) throw new Error('AbortError');
          if (typeof step.__throw === 'string') throw new Error(step.__throw);
          if (typeof step.__tool === 'string') {
            const verdict = await hooks.pre!(step.__tool, {});
            preVerdicts.push(verdict);
            await hooks.post!(step.__tool, {}, verdict.allowed ? '{"ok":true}' : JSON.stringify({ error: verdict.error }), !verdict.allowed, 5);
            continue;
          }
          yielded.push(step);
          yield step;
        }
      })();
      return Object.assign(generator, { close: closeMock, interrupt: vi.fn() });
    });
  }

  const reserveKeys = () => reserveAiBudget.mock.calls.map((c) => {
    const input = c[0] as { idempotencyKey: string; billingSource: string };
    return [input.idempotencyKey, input.billingSource];
  });
  const settles = () => settleInvocation.mock.calls.map((c) => c[0] as {
    binding: { offeringId: string | null; failover?: { hop: number; cause: string } }; usage: unknown[]; reservationId: string;
  });

  beforeEach(() => {
    queryOptions.length = 0;
    nextAgentHop.mockReset();
    // Default: a usable backup exists, so the CLI may be aborted for it.
    probeAgentHop.mockReset().mockResolvedValue({ ok: true, resolved: backup() });
    recordServedHop.mockReset().mockResolvedValue(undefined);
    markStaleHopReservations.mockReset().mockResolvedValue(0);
    noteProviderFailure.mockReset().mockResolvedValue(undefined);
    checkBudgetDetailed.mockReset().mockResolvedValue(null);
    let reservation = 0;
    reserveAiBudget.mockImplementation(async () => ({
      kind: 'unlimited', reservationId: `res-${reservation++}`, dailyPeriodKey: '2026-09-06',
      monthlyPeriodKey: '2026-09-01', status: 'active',
    }));
  });

  it('fails over after the CLI\'s retry budget; each hop reserves and settles on its own key', async () => {
    seedRows({ admittedOfferingId: 'p', fundingSource: 'platform' });
    resolveModel.mockResolvedValueOnce(primary());
    nextAgentHop.mockResolvedValueOnce({ ok: true, resolved: backup() });
    scriptQueries([
      [retry(1), retry(2)],     // hop 0: aborted by shouldFailOverNow
      [successResult()],        // hop 1 serves
    ]);
    await executeAgentRun(RUN_ID);

    expect(reserveKeys()).toEqual([
      [`ai-agent-run:${RUN_ID}`, 'platform'],
      [`ai-agent-run:${RUN_ID}:hop:1`, 'partner_key'],
    ]);
    expect(settles().map((s) => [s.binding.offeringId, s.usage.length, s.reservationId])).toEqual([
      ['p', 0, 'res-0'], ['k', 1, 'res-1'],
    ]);
    expect(noteProviderFailure).toHaveBeenCalledWith(expect.objectContaining({ offering: { id: 'p', displayName: 'P' } }), 'overloaded');
    expect(nextAgentHop).toHaveBeenCalledWith(expect.objectContaining({
      runId: RUN_ID, orgId: ORG_ID, partnerId: PARTNER_ID, tried: ['p'], cause: 'overloaded', hop: 1,
      origin: { offeringId: 'p', funding: 'platform', connectionId: null },
    }));
    // Each hop has its own SDK controller and child grant key; hop 0's was aborted.
    expect(queryOptions).toHaveLength(2);
    expect((queryOptions[0]!.abortController as AbortController).signal.aborted).toBe(true);
    expect(queryOptions[1]!.abortController).not.toBe(queryOptions[0]!.abortController);
    expect(prepareSdkChild.mock.calls.map((c) => (c[1] as { key: string }).key)).toEqual([
      `agent-run:${RUN_ID}`, `agent-run:${RUN_ID}:1`,
    ]);
    expect(markAiBudgetReservationIndeterminate).not.toHaveBeenCalled();
    expect(finalTransition()!.to).toBe('completed');
  });

  it('#11971: each hop reserves and settles on the run\'s session with that hop\'s own turns', async () => {
    seedRows({ admittedOfferingId: 'p', fundingSource: 'platform' });
    resolveModel.mockResolvedValueOnce(primary());
    nextAgentHop.mockResolvedValueOnce({ ok: true, resolved: backup() });
    scriptQueries([
      [retry(1), retry(2)],     // hop 0: aborted before any result
      [successResult()],        // hop 1 serves
    ]);
    await executeAgentRun(RUN_ID);

    expect(reserveAiBudget.mock.calls.map((c) => (c[0] as { sessionId?: unknown }).sessionId)).toEqual(['session-1', 'session-1']);
    const settled = settleInvocation.mock.calls.map((c) => c[0] as { sessionId: unknown; turnCount: unknown; reservationId: string });
    expect(settled.map((s) => [s.reservationId, s.sessionId, s.turnCount])).toEqual([
      ['res-0', 'session-1', 0],
      ['res-1', 'session-1', (successResult() as { num_turns: number }).num_turns],
    ]);
  });

  it('#11971: each hop looks up its OWN key\'s claim; the transcript records the prompt each hop was sent', async () => {
    seedRows({ admittedOfferingId: 'p', fundingSource: 'platform' });
    resolveModel.mockResolvedValueOnce(primary());
    nextAgentHop.mockResolvedValueOnce({ ok: true, resolved: backup() });
    // Hop 0 was claimed sessionless before #11971; hop 1 is a fresh claim.
    hopReservationSessionId.mockImplementation(async ({ idempotencyKey }) =>
      (idempotencyKey === `ai-agent-run:${RUN_ID}` ? null : undefined));
    scriptQueries([
      [retry(1), retry(2)],
      [successResult()],
    ]);
    await executeAgentRun(RUN_ID);

    expect(hopReservationSessionId.mock.calls.map((c) => c[0].idempotencyKey)).toEqual([
      `ai-agent-run:${RUN_ID}`, `ai-agent-run:${RUN_ID}:hop:1`,
    ]);
    expect(reserveAiBudget.mock.calls.map((c) => (c[0] as { sessionId?: unknown }).sessionId)).toEqual([null, 'session-1']);
    expect(settleInvocation.mock.calls.map((c) => (c[0] as { sessionId: unknown }).sessionId)).toEqual([null, 'session-1']);
    // A fresh query per hop is sent the task prompt again, so the transcript holds it once per hop.
    expect(recordRunTaskPrompt).toHaveBeenCalledTimes(2);
    expect(finalTransition()!.to).toBe('completed');
  });

  it('each hop prepares its OWN SDK child for its own model, and a hop\'s grants are revoked before the next hop\'s are opened', async () => {
    seedRows({ admittedOfferingId: 'p', fundingSource: 'platform' });
    const first = primary();
    resolveModel.mockResolvedValueOnce(first);
    // The backup is a gateway connection: the failover crosses into it.
    const gatewayBackup = makeResolvedModel('openai_compatible', {
      surface: 'ai_agents', role: 'analysis', offering: { id: 'k', displayName: 'K' },
      failover: { fromOfferingId: 'p', hop: 1, cause: 'overloaded' }, failoverRemaining: [],
    });
    nextAgentHop.mockResolvedValueOnce({ ok: true, resolved: gatewayBackup });
    const events: string[] = [];
    const revoke0 = vi.fn(() => { events.push('revoke-0'); });
    const revoke1 = vi.fn(() => { events.push('revoke-1'); });
    const managedSettings = { modelPricing: { overrides: { 'qwen2.5-coder:7b': { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } } };
    prepareSdkChild
      .mockImplementationOnce(async () => { events.push('prepare-0'); return { env: { HOP: '0' }, revoke: revoke0 }; })
      .mockImplementationOnce(async () => {
        events.push('prepare-1');
        return { env: { HOP: '1' }, cwd: '/tmp/breeze-sdk-hop1', queryOptions: { managedSettings }, revoke: revoke1 };
      });
    scriptQueries([
      [retry(1), retry(2)],     // hop 0: aborted by shouldFailOverNow
      [successResult()],        // hop 1 (gateway) serves
    ]);
    await executeAgentRun(RUN_ID);

    expect(prepareSdkChild).toHaveBeenCalledTimes(2);
    expect(prepareSdkChild).toHaveBeenNthCalledWith(1, first, { key: `agent-run:${RUN_ID}`, orgId: ORG_ID, aiSessionId: 'session-1' });
    expect(prepareSdkChild).toHaveBeenNthCalledWith(2, gatewayBackup, { key: `agent-run:${RUN_ID}:1`, orgId: ORG_ID, aiSessionId: 'session-1' });
    // Hop 0's grants are gone before hop 1's are opened; each revoked exactly once.
    expect(events).toEqual(['prepare-0', 'revoke-0', 'prepare-1', 'revoke-1']);
    expect(revoke0).toHaveBeenCalledTimes(1);
    expect(revoke1).toHaveBeenCalledTimes(1);
    // Each query spawned on its own hop's child.
    expect(queryOptions[0]!.env).toEqual({ HOP: '0' });
    expect(queryOptions[0]).not.toHaveProperty('cwd');
    expect(queryOptions[0]).not.toHaveProperty('managedSettings');
    expect(queryOptions[1]!.env).toEqual({ HOP: '1' });
    expect(queryOptions[1]!.cwd).toBe('/tmp/breeze-sdk-hop1');
    expect(queryOptions[1]!.managedSettings).toEqual(managedSettings);
    expect(queryOptions[1]!.model).toBe('qwen2.5-coder:7b');
    expect(finalTransition()!.to).toBe('completed');
  });

  it('a failover hop whose SDK child cannot be prepared releases ITS reservation (not the settled hop\'s) and fails llm_unavailable', async () => {
    seedRows({ admittedOfferingId: 'p', fundingSource: 'platform' });
    resolveModel.mockResolvedValueOnce(primary());
    nextAgentHop.mockResolvedValueOnce({ ok: true, resolved: backup() });
    const revoke0 = vi.fn();
    prepareSdkChild
      .mockImplementationOnce(async () => ({ env: { HOP: '0' }, revoke: revoke0 }))
      .mockImplementationOnce(async () => { throw new Error('gateway could not start'); });
    scriptQueries([[retry(1), retry(2)]]);
    await executeAgentRun(RUN_ID);

    expect(queryMock).toHaveBeenCalledTimes(1);
    expect(revoke0).toHaveBeenCalledTimes(1);
    // Hop 0 was settled on its own reservation; hop 1's was never used.
    expect(settles().map((s) => s.reservationId)).toEqual(['res-0']);
    expect(releaseUnusedAiBudgetReservation).toHaveBeenCalledTimes(1);
    expect(releaseUnusedAiBudgetReservation).toHaveBeenCalledWith({ orgId: ORG_ID, reservationId: 'res-1' });
    expect(finalTransition()?.patch).toMatchObject({ errorCode: 'llm_unavailable' });
  });

  it('a tool executed before the failure → no failover, the hop settles normally', async () => {
    seedRows({ admittedOfferingId: 'p', fundingSource: 'platform' });
    resolveModel.mockResolvedValueOnce(primary());
    scriptQueries([[toolUseThenExecute('query_devices'), retry(5), errorResult()]]);
    await executeAgentRun(RUN_ID);
    expect(preVerdicts[0]).toMatchObject({ allowed: true });
    expect(nextAgentHop).not.toHaveBeenCalled();
    expect(noteProviderFailure).not.toHaveBeenCalled();
    expect(reserveAiBudget).toHaveBeenCalledTimes(1);
    expect(settles().map((s) => s.binding.offeringId)).toEqual(['p']);
  });

  it('nothing configured → W03 behaviour: no abort on retries, one reservation on the W03 key', async () => {
    seedRows({ admittedOfferingId: 'p', fundingSource: 'platform' });
    resolveModel.mockResolvedValueOnce({ ...primary(), failoverRemaining: [] });
    scriptQueries([[retry(1), retry(2), retry(3), errorResult()]]);
    await executeAgentRun(RUN_ID);
    expect(nextAgentHop).not.toHaveBeenCalled();
    expect(reserveKeys()).toEqual([[`ai-agent-run:${RUN_ID}`, 'platform']]);
    expect(yielded).toHaveLength(4); // every retry reached the loop: nothing aborted the CLI's own retries
    expect(prepareSdkChild.mock.calls.map((c) => (c[1] as { key: string }).key)).toEqual([`agent-run:${RUN_ID}`]);
  });

  it('a re-driven run resumes on its persisted hop key and offering', async () => {
    seedRows({
      admittedOfferingId: 'p', fundingSource: 'platform',
      servedOfferingId: 'k', servedFundingSource: 'partner_key', servedFailoverHop: 1, servedFailoverCause: 'overloaded',
    });
    resolveModel.mockResolvedValueOnce(backup());
    scriptQueries([[successResult()]]);
    await executeAgentRun(RUN_ID);
    expect(resolveModel).toHaveBeenCalledWith(expect.objectContaining({
      requested: { offeringId: 'k', origin: 'policy' },
      failoverOrigin: { offeringId: 'p', funding: 'platform', connectionId: null },
      failoverCause: 'overloaded',
    }));
    expect(reserveKeys()).toEqual([[`ai-agent-run:${RUN_ID}:hop:1`, 'partner_key']]);
    expect(prepareSdkChild.mock.calls.map((c) => (c[1] as { key: string }).key)).toEqual([`agent-run:${RUN_ID}:1`]);
    expect(recordServedHop).not.toHaveBeenCalled();
  });

  it('#7787: a run admitted on the fallback (primary cooling) keeps hop 0\'s key and its ledger row carries the admission\'s failover provenance', async () => {
    // Admission resolved the platform fallback 'h' because primary 'p' was cooling,
    // and stamped that provenance on the run (served = admitted).
    seedRows({
      admittedOfferingId: 'h', fundingSource: 'platform',
      servedOfferingId: 'h', servedFundingSource: 'platform', servedFailoverHop: 2, servedFailoverCause: 'cooldown',
      servedFailoverFromOfferingId: 'p',
    });
    // The run loop re-resolves exactly the admitted offering: the resolver reports no failover of its own.
    resolveModel.mockResolvedValueOnce(makeResolvedModel('platform', {
      surface: 'ai_agents', role: 'analysis', offering: { id: 'h', displayName: 'H' }, failover: null, failoverRemaining: [],
    }));
    scriptQueries([[successResult()]]);
    await executeAgentRun(RUN_ID);

    expect(resolveModel).toHaveBeenCalledWith(expect.objectContaining({ requested: { offeringId: 'h', origin: 'policy' } }));
    expect(resolveModel.mock.calls[0]![0]).not.toHaveProperty('failoverOrigin');
    // Provenance only: the reservation stays on hop 0's key (amounts untouched), no stale-hop sweep, no new hop recorded.
    expect(reserveKeys()).toEqual([[`ai-agent-run:${RUN_ID}`, 'platform']]);
    expect(markStaleHopReservations).not.toHaveBeenCalled();
    expect(recordServedHop).not.toHaveBeenCalled();
    // The ledger row records what chat records for the same situation.
    expect(settles().map((s) => s.binding.failover)).toEqual([{ fromOfferingId: 'p', hop: 2, cause: 'cooldown' }]);
    expect(finalTransition()!.to).toBe('completed');
  });

  it('#7787: a run-start re-resolution that moves again records ITS provenance, not admission\'s', async () => {
    seedRows({
      admittedOfferingId: 'h', fundingSource: 'platform',
      servedOfferingId: 'h', servedFundingSource: 'platform', servedFailoverHop: 2, servedFailoverCause: 'cooldown',
      servedFailoverFromOfferingId: 'p',
    });
    // 'h' went ineligible while queued: the resolver walked to 'g' on the same funding.
    resolveModel.mockResolvedValueOnce(makeResolvedModel('platform', {
      surface: 'ai_agents', role: 'analysis', offering: { id: 'g', displayName: 'G' },
      failover: { fromOfferingId: 'h', hop: 1, cause: 'ineligible' }, failoverRemaining: [],
    }));
    scriptQueries([[successResult()]]);
    await executeAgentRun(RUN_ID);
    expect(reserveKeys()).toEqual([[`ai-agent-run:${RUN_ID}`, 'platform']]);
    expect(settles().map((s) => s.binding.failover)).toEqual([{ fromOfferingId: 'h', hop: 1, cause: 'ineligible' }]);
  });

  it('#7787: a run admitted on the fallback that then fails over opens hop 1 on its own key; hop 1 carries its own provenance', async () => {
    seedRows({
      admittedOfferingId: 'h', fundingSource: 'platform',
      servedOfferingId: 'h', servedFundingSource: 'platform', servedFailoverHop: 2, servedFailoverCause: 'cooldown',
      servedFailoverFromOfferingId: 'p',
    });
    resolveModel.mockResolvedValueOnce(makeResolvedModel('platform', {
      surface: 'ai_agents', role: 'analysis', offering: { id: 'h', displayName: 'H' }, failover: null, failoverRemaining: ['k'],
    }));
    nextAgentHop.mockResolvedValueOnce({ ok: true, resolved: backup({ failover: { fromOfferingId: 'h', hop: 1, cause: 'overloaded' } }) });
    scriptQueries([
      [retry(1), retry(2)],     // hop 0 on 'h': aborted
      [successResult()],        // hop 1 on 'k' serves
    ]);
    await executeAgentRun(RUN_ID);
    expect(nextAgentHop).toHaveBeenCalledWith(expect.objectContaining({
      tried: ['h'], hop: 1, origin: { offeringId: 'h', funding: 'platform', connectionId: null },
    }));
    expect(reserveKeys()).toEqual([
      [`ai-agent-run:${RUN_ID}`, 'platform'],
      [`ai-agent-run:${RUN_ID}:hop:1`, 'partner_key'],
    ]);
    expect(settles().map((s) => [s.binding.offeringId, s.binding.failover])).toEqual([
      ['h', { fromOfferingId: 'p', hop: 2, cause: 'cooldown' }],
      ['k', { fromOfferingId: 'h', hop: 1, cause: 'overloaded' }],
    ]);
  });

  it('#7787: a run admitted on its primary records no failover on its ledger row', async () => {
    seedRows({ admittedOfferingId: 'p', fundingSource: 'platform' });
    resolveModel.mockResolvedValueOnce({ ...primary(), failoverRemaining: [] });
    scriptQueries([[successResult()]]);
    await executeAgentRun(RUN_ID);
    expect(settles().map((s) => s.binding.failover ?? null)).toEqual([null]);
  });

  it('a queued run whose admitted offering went ineligible may cross funding only via a configured failover that is admitted', async () => {
    // Not a configured walk (failover null): W03's blocked run, nothing reserved.
    seedRows({ admittedOfferingId: 'p', fundingSource: 'platform' });
    resolveModel.mockResolvedValueOnce(makeResolvedModel('anthropic_byok', {
      surface: 'ai_agents', offering: { id: 'k', displayName: 'K' }, failover: null,
    }));
    await executeAgentRun(RUN_ID);
    expect(finalTransition()!.to).toBe('blocked');
    expect(checkBudgetDetailed).not.toHaveBeenCalled();
    expect(reserveAiBudget).not.toHaveBeenCalled();
    expect(recordServedHop).not.toHaveBeenCalled();

    // A configured walk whose funding is NOT admitted: blocked too, nothing recorded.
    vi.clearAllMocks();
    transitionRunStatus.mockResolvedValue(true);
    seedRows({ admittedOfferingId: 'p', fundingSource: 'platform' });
    resolveModel.mockResolvedValueOnce(backup());
    checkBudgetDetailed.mockResolvedValueOnce({ message: 'AI budget exhausted' });
    await executeAgentRun(RUN_ID);
    expect(checkBudgetDetailed).toHaveBeenCalledWith(ORG_ID, 'partner_key');
    expect(finalTransition()!.to).toBe('blocked');
    expect(reserveAiBudget).not.toHaveBeenCalled();
    expect(recordServedHop).not.toHaveBeenCalled();

    // A configured, admitted walk: recorded as hop 1 BEFORE its reservation.
    vi.clearAllMocks();
    transitionRunStatus.mockResolvedValue(true);
    seedRows({ admittedOfferingId: 'p', fundingSource: 'platform' });
    resolveModel.mockResolvedValueOnce(backup());
    scriptQueries([[successResult()]]);
    await executeAgentRun(RUN_ID);
    expect(recordServedHop).toHaveBeenCalledWith(RUN_ID, { offeringId: 'k', funding: 'partner_key', hop: 1, cause: 'overloaded' });
    expect(recordServedHop.mock.invocationCallOrder[0]!).toBeLessThan(reserveAiBudget.mock.invocationCallOrder[0]!);
    expect(reserveKeys()).toEqual([[`ai-agent-run:${RUN_ID}:hop:1`, 'partner_key']]);
  });

  it('an error RESULT with usage is billed on its hop before failing over (Codex 1)', async () => {
    seedRows({ admittedOfferingId: 'p', fundingSource: 'platform' });
    resolveModel.mockResolvedValueOnce(primary());
    nextAgentHop.mockResolvedValueOnce({ ok: true, resolved: backup() });
    scriptQueries([
      [errorResultWithUsage({ status: 401, usage: USAGE })],   // pre-output, but tokens were billed
      [successResult()],
    ]);
    await executeAgentRun(RUN_ID);
    expect(nextAgentHop).toHaveBeenCalledWith(expect.objectContaining({ cause: 'auth_failed' }));
    expect(settles()[0]).toMatchObject({ binding: { offeringId: 'p' }, reservationId: 'res-0' });
    expect(settles()[0]!.usage.length).toBeGreaterThan(0);
    expect(settles()[1]).toMatchObject({ binding: { offeringId: 'k' }, reservationId: 'res-1' });
    // The run's cost is both hops' billed spend.
    const perHop = registryCents({ input: USAGE.input_tokens, output: USAGE.output_tokens });
    expect(finalTransition()!.patch.costCents).toBe(Math.round(perHop * 2));
  });

  it('a hop transition after the deadline dispatches nothing more, and records no hop that never ran (Codex 7, PR #7775 review)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      seedRows({ admittedOfferingId: 'p', fundingSource: 'platform' });
      resolveModel.mockResolvedValueOnce(primary());
      // The deadline passes during the transition, BEFORE the next hop is resolved and recorded.
      noteProviderFailure.mockImplementationOnce(async () => {
        vi.setSystemTime(Date.now() + 10 * 60 * 60 * 1000);
      });
      nextAgentHop.mockResolvedValueOnce({ ok: true, resolved: backup() });
      scriptQueries([[retry(1), retry(2)]]);
      await executeAgentRun(RUN_ID);
      // The run row never names a hop that was not dispatched.
      expect(nextAgentHop).not.toHaveBeenCalled();
      expect(recordServedHop).not.toHaveBeenCalled();
      expect(reserveAiBudget).toHaveBeenCalledTimes(1);
      expect(queryMock).toHaveBeenCalledTimes(1);
      // The failed hop was settled on its own reservation; nothing is left held.
      expect(settles().map((s) => s.reservationId)).toEqual(['res-0']);
      expect(markAiBudgetReservationIndeterminate).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('a hop whose spend already reaches the run budget records no next hop (PR #7775 review)', async () => {
    seedRows({
      admittedOfferingId: 'p', fundingSource: 'platform',
      effective: policy({ limits: { ...AI_AGENT_LIMIT_DEFAULTS, maxBudgetCentsPerRun: 10 } as AiAgentLimits }),
    });
    resolveModel.mockResolvedValueOnce(primary());
    nextAgentHop.mockResolvedValueOnce({ ok: true, resolved: backup() });
    scriptQueries([[errorResultWithUsage({ status: 401, usage: { input_tokens: 0, output_tokens: 50_000 } })]]);
    await executeAgentRun(RUN_ID);
    expect(nextAgentHop).not.toHaveBeenCalled();
    expect(recordServedHop).not.toHaveBeenCalled();
    expect(reserveAiBudget).toHaveBeenCalledTimes(1);
    expect(settles().map((s) => s.reservationId)).toEqual(['res-0']);
    expect((finalTransition()!.patch.outcome as AgentRunOutcome).budgetExceeded).toBe(true);
  });

  // PR #7775 review (D8): only a hop that ENDED on a classified provider
  // status may fail over after the fact. A timeout / reset / exception is an
  // unknown outcome: W03's no-result path, never a $0 in-loop settlement.
  it('a retry then an SDK exception → no failover; the reservation is kept indeterminate, not settled at zero', async () => {
    seedRows({ admittedOfferingId: 'p', fundingSource: 'platform' });
    resolveModel.mockResolvedValueOnce(primary());
    nextAgentHop.mockResolvedValueOnce({ ok: true, resolved: backup() });
    scriptQueries([[retry(1), { __throw: 'socket hang up' }]]);
    await executeAgentRun(RUN_ID);
    expect(nextAgentHop).not.toHaveBeenCalled();
    expect(reserveAiBudget).toHaveBeenCalledTimes(1);
    expect(settleInvocation).not.toHaveBeenCalled();
    expect(markAiBudgetReservationIndeterminate).toHaveBeenCalledWith({ orgId: ORG_ID, reservationId: 'res-0' });
  });

  it('a retry then an UNCLASSIFIED error result → no failover (the stale retry cause does not count)', async () => {
    seedRows({ admittedOfferingId: 'p', fundingSource: 'platform' });
    resolveModel.mockResolvedValueOnce(primary());
    nextAgentHop.mockResolvedValueOnce({ ok: true, resolved: backup() });
    scriptQueries([[retry(1), errorResult()]]);
    await executeAgentRun(RUN_ID);
    expect(nextAgentHop).not.toHaveBeenCalled();
    expect(reserveAiBudget).toHaveBeenCalledTimes(1);
    expect(settles().map((s) => s.reservationId)).toEqual(['res-0']);
  });

  it('a classified 401 error result with no output and no tool → fails over', async () => {
    seedRows({ admittedOfferingId: 'p', fundingSource: 'platform' });
    resolveModel.mockResolvedValueOnce(primary());
    nextAgentHop.mockResolvedValueOnce({ ok: true, resolved: backup() });
    scriptQueries([
      [errorResultWithUsage({ status: 401, usage: { input_tokens: 0, output_tokens: 0 } })],
      [successResult()],
    ]);
    await executeAgentRun(RUN_ID);
    expect(nextAgentHop).toHaveBeenCalledWith(expect.objectContaining({ cause: 'auth_failed', hop: 1 }));
    expect(reserveKeys().map(([k]) => k)).toEqual([`ai-agent-run:${RUN_ID}`, `ai-agent-run:${RUN_ID}:hop:1`]);
    expect(finalTransition()!.to).toBe('completed');
  });

  it('the CLI\'s own final classified api-error message, then an error result → fails over', async () => {
    seedRows({ admittedOfferingId: 'p', fundingSource: 'platform' });
    resolveModel.mockResolvedValueOnce(primary());
    nextAgentHop.mockResolvedValueOnce({ ok: true, resolved: backup() });
    scriptQueries([
      [{ type: 'assistant', error: 'authentication_failed', message: { content: [] } }, errorResult()],
      [successResult()],
    ]);
    await executeAgentRun(RUN_ID);
    expect(nextAgentHop).toHaveBeenCalledWith(expect.objectContaining({ cause: 'auth_failed' }));
  });

  it('a classified 401 error result after a tool executed → no failover', async () => {
    seedRows({ admittedOfferingId: 'p', fundingSource: 'platform' });
    resolveModel.mockResolvedValueOnce(primary());
    nextAgentHop.mockResolvedValueOnce({ ok: true, resolved: backup() });
    scriptQueries([[toolUseThenExecute('query_devices'), errorResultWithUsage({ status: 401, usage: { input_tokens: 0, output_tokens: 0 } })]]);
    await executeAgentRun(RUN_ID);
    expect(nextAgentHop).not.toHaveBeenCalled();
    expect(reserveAiBudget).toHaveBeenCalledTimes(1);
  });

  it('output before the failure → no failover, one reservation (pins the sawOutput wiring)', async () => {
    seedRows({ admittedOfferingId: 'p', fundingSource: 'platform' });
    resolveModel.mockResolvedValueOnce(primary());
    nextAgentHop.mockResolvedValueOnce({ ok: true, resolved: backup() });
    scriptQueries([[
      { type: 'assistant', message: { content: [{ type: 'text', text: 'Looking at the device.' }] } },
      retry(5), errorResult(),
    ]]);
    await executeAgentRun(RUN_ID);
    expect(nextAgentHop).not.toHaveBeenCalled();
    expect(reserveAiBudget).toHaveBeenCalledTimes(1);
    expect(yielded).toHaveLength(3);
  });

  it('a reply the provider cut off mid-text (SDK 0.3.339+ emits the partial text first) → failover', async () => {
    seedRows({ admittedOfferingId: 'p', fundingSource: 'platform' });
    resolveModel.mockResolvedValueOnce(primary());
    nextAgentHop.mockResolvedValueOnce({ ok: true, resolved: backup() });
    scriptQueries([
      [
        { type: 'assistant', aborted: true, message: { content: [{ type: 'text', text: 'Looking at the dev' }] } },
        { type: 'assistant', error: 'server_error', message: { content: [{ type: 'text', text: 'API Error: Connection to the API was lost' }] } },
        errorResult(),
      ],
      [successResult()],
    ]);
    await executeAgentRun(RUN_ID);
    expect(nextAgentHop).toHaveBeenCalledWith(expect.objectContaining({ cause: 'server_error' }));
    expect(reserveAiBudget).toHaveBeenCalledTimes(2);
  });

  // PR #7775 review: the CLI is only aborted for a backup that can actually serve.
  it('a fallback list but no usable backup → no abort; the CLI\'s retries run out, W03 behaviour', async () => {
    seedRows({ admittedOfferingId: 'p', fundingSource: 'platform' });
    resolveModel.mockResolvedValueOnce(primary());
    probeAgentHop.mockReset().mockResolvedValue({ ok: false, reason: 'no_next_hop', message: 'No other AI model is available for this agent.' });
    scriptQueries([[retry(1), retry(2), retry(3), retry(4), errorResult()]]);
    await executeAgentRun(RUN_ID);
    expect(yielded).toHaveLength(5); // nothing aborted the CLI's own retries
    expect(probeAgentHop).toHaveBeenCalledTimes(1); // once per hop, cached
    expect(probeAgentHop).toHaveBeenCalledWith(expect.objectContaining({ tried: ['p'], hop: 1, cause: 'overloaded' }));
    expect(nextAgentHop).not.toHaveBeenCalled();
    expect(recordServedHop).not.toHaveBeenCalled();
    expect(reserveKeys()).toEqual([[`ai-agent-run:${RUN_ID}`, 'platform']]);
    expect(settles().map((s) => s.reservationId)).toEqual(['res-0']);
  });

  it('a failed-over hop whose settlement AND indeterminate mark both fail is reported, never silent', async () => {
    seedRows({ admittedOfferingId: 'p', fundingSource: 'platform' });
    resolveModel.mockResolvedValueOnce(primary());
    nextAgentHop.mockResolvedValueOnce({ ok: true, resolved: backup() });
    settleInvocation.mockRejectedValueOnce(new Error('settle down'));
    markAiBudgetReservationIndeterminate.mockRejectedValueOnce(new Error('mark down'));
    scriptQueries([[retry(1), retry(2)], [successResult()]]);
    await executeAgentRun(RUN_ID);
    expect(markAiBudgetReservationIndeterminate).toHaveBeenCalledWith({ orgId: ORG_ID, reservationId: 'res-0' });
    const ids = { org_id: ORG_ID, ai_agent_run_id: RUN_ID, ai_reservation_id: 'res-0' };
    const report = (re: RegExp) => captureException.mock.calls.find(([e]) => re.test(String((e as Error).message)));
    expect(report(/hop settlement failed/)?.[2]).toEqual(ids);
    expect(report(/not retained as indeterminate/)?.[2]).toEqual(ids);
  });

  it('a backup lookup that throws is reported and distinguishable from "no backup configured"', async () => {
    seedRows({ admittedOfferingId: 'p', fundingSource: 'platform' });
    resolveModel.mockResolvedValueOnce(primary());
    nextAgentHop.mockRejectedValueOnce(new Error('connection terminated'));
    scriptQueries([[retry(1), retry(2)]]);
    await executeAgentRun(RUN_ID);
    const report = captureException.mock.calls.find(([e]) => /backup model lookup failed/.test(String((e as Error).message)));
    expect(report?.[2]).toEqual({ org_id: ORG_ID, ai_agent_run_id: RUN_ID });
    // Only the error code is persisted; the Sentry report above is what tells a DB error from "no backup".
    expect(finalTransition()!.patch.errorCode).toBe('llm_unavailable');
  });

  it('no next hop → the failed hop is settled once and the run fails; nothing is left for the post-loop settlement', async () => {
    seedRows({ admittedOfferingId: 'p', fundingSource: 'platform' });
    resolveModel.mockResolvedValueOnce(primary());
    nextAgentHop.mockResolvedValueOnce({ ok: false, reason: 'no_next_hop', message: 'No other AI model is available for this agent.' });
    scriptQueries([[retry(1), retry(2)]]);
    await executeAgentRun(RUN_ID);
    expect(settles().map((s) => s.reservationId)).toEqual(['res-0']);
    expect(markAiBudgetReservationIndeterminate).not.toHaveBeenCalled();
    expect(finalTransition()!.patch.errorCode).toBe('llm_unavailable');
  });

  it('a re-drive marks earlier hops\' stale reservations before reserving its own, keeping the row\'s provenance', async () => {
    seedRows({
      admittedOfferingId: 'p', fundingSource: 'platform',
      servedOfferingId: 'k', servedFundingSource: 'partner_key', servedFailoverHop: 1, servedFailoverCause: 'overloaded',
    });
    // The resolver's own provenance for the resumed hop differs; the run row's wins.
    resolveModel.mockResolvedValueOnce(backup({ failover: { fromOfferingId: 'p', hop: 2, cause: 'server_error' } }));
    scriptQueries([[successResult()]]);
    await executeAgentRun(RUN_ID);
    expect(markStaleHopReservations).toHaveBeenCalledWith({ runId: RUN_ID, orgId: ORG_ID, uptoHop: 1 });
    expect(markStaleHopReservations.mock.invocationCallOrder[0]!).toBeLessThan(reserveAiBudget.mock.invocationCallOrder[0]!);
    expect(settles()[0]!.binding.failover).toEqual({ fromOfferingId: 'p', hop: 1, cause: 'overloaded' });
  });
});

describe('#11971 the run\'s session carries its usage and transcript', () => {
  it('reserves and settles on the run\'s session, with the run\'s turns', async () => {
    seedRows();
    scriptQuery({ assistantText: 'done', results: [resultMessage({ num_turns: 6 })] });

    await executeAgentRun(RUN_ID);

    expect(finalTransition()!.to).toBe('completed');
    expect(reserveAiBudget).toHaveBeenCalledWith(expect.objectContaining({
      idempotencyKey: `ai-agent-run:${RUN_ID}`, sessionId: 'session-1',
    }));
    expect(settleInvocation).toHaveBeenCalledTimes(1);
    expect(settleInvocation).toHaveBeenCalledWith(expect.objectContaining({
      agentRunId: RUN_ID, sessionId: 'session-1', turnCount: 6,
    }));
  });

  it('a run whose session could not be created stays sessionless end to end', async () => {
    seedRows();
    createAgentRunSession.mockRejectedValueOnce(new Error('db down'));

    await executeAgentRun(RUN_ID);

    expect(finalTransition()!.to).toBe('completed');
    expect(reserveAiBudget).toHaveBeenCalledWith(expect.objectContaining({ sessionId: null }));
    expect(settleInvocation).toHaveBeenCalledWith(expect.objectContaining({ sessionId: null }));
    expect(recordRunTaskPrompt).not.toHaveBeenCalled();
    expect(recordRunAssistantTurn).not.toHaveBeenCalled();
  });

  it('a re-driven hop keeps the session binding its reservation was first claimed with', async () => {
    seedRows();
    // Claimed before #11971 shipped: sessionless. Re-reserving it on a session
    // would be refused as a conflicting dispatch, and settling it on one too.
    hopReservationSessionId.mockResolvedValueOnce(null);

    await executeAgentRun(RUN_ID);

    expect(hopReservationSessionId).toHaveBeenCalledWith({ orgId: ORG_ID, idempotencyKey: `ai-agent-run:${RUN_ID}` });
    expect(finalTransition()!.to).toBe('completed');
    expect(reserveAiBudget).toHaveBeenCalledWith(expect.objectContaining({ sessionId: null }));
    expect(settleInvocation).toHaveBeenCalledWith(expect.objectContaining({ sessionId: null }));
  });

  it('a re-driven hop claimed on another session settles on THAT session, not the run\'s current one', async () => {
    seedRows();
    hopReservationSessionId.mockResolvedValueOnce('session-claimed');

    await executeAgentRun(RUN_ID);

    expect(reserveAiBudget).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'session-claimed' }));
    expect(settleInvocation).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'session-claimed' }));
  });

  it('a run stopped at a ceiling settles its last hop on the session its reservation was claimed with', async () => {
    seedRows();
    hopReservationSessionId.mockResolvedValueOnce(null);
    scriptQuery({ results: [resultMessage({ subtype: 'error_max_budget_usd', is_error: true, num_turns: 4 })] });

    await executeAgentRun(RUN_ID);

    expect((finalTransition()!.patch.outcome as AgentRunOutcome).budgetExceeded).toBe(true);
    expect(settleInvocation).toHaveBeenCalledTimes(1);
    expect(settleInvocation).toHaveBeenCalledWith(expect.objectContaining({ sessionId: null, turnCount: 4 }));
  });

  it('a failed claim lookup fails the hop before anything is reserved, rather than guessing a binding', async () => {
    seedRows();
    hopReservationSessionId.mockRejectedValueOnce(new Error('connection reset'));

    await executeAgentRun(RUN_ID);

    expect(reserveAiBudget).not.toHaveBeenCalled();
    expect(queryMock).not.toHaveBeenCalled();
    expect(finalTransition()!.to).toBe('failed');
  });

  it('a transcript write failure is reported, not only logged', async () => {
    seedRows();
    recordRunAssistantTurn.mockRejectedValueOnce(new Error('value too long'));

    await executeAgentRun(RUN_ID);

    const report = captureException.mock.calls.find(([e]) => /transcript/.test(String((e as Error).message)));
    expect(report).toBeDefined();
    expect(report![2]).toMatchObject({ org_id: ORG_ID, ai_agent_run_id: RUN_ID });
  });

  it('records the task prompt the SDK was sent and every assistant message on the session', async () => {
    seedRows();
    scriptQuery({ assistantText: 'Looked at it; all good.' });

    await executeAgentRun(RUN_ID);

    expect(recordRunTaskPrompt).toHaveBeenCalledTimes(1);
    const sentPrompt = (queryMock.mock.calls[0]![0] as { prompt: unknown }).prompt;
    expect(recordRunTaskPrompt).toHaveBeenCalledWith('session-1', sentPrompt);
    expect(recordRunAssistantTurn).toHaveBeenCalledTimes(1);
    expect(recordRunAssistantTurn).toHaveBeenCalledWith('session-1', expect.objectContaining({
      type: 'assistant', message: { content: [{ type: 'text', text: 'Looked at it; all good.' }] },
    }));
    expect(recordRunTaskPrompt.mock.invocationCallOrder[0]!).toBeLessThan(recordRunAssistantTurn.mock.invocationCallOrder[0]!);
  });

  it('a transcript write failure never changes the run\'s outcome', async () => {
    seedRows();
    recordRunTaskPrompt.mockRejectedValueOnce(new Error('insert failed'));
    recordRunAssistantTurn.mockRejectedValueOnce(new Error('insert failed'));
    scriptQuery({ assistantText: 'All good.' });

    await executeAgentRun(RUN_ID);

    expect(finalTransition()!.to).toBe('completed');
    expect(settleInvocation).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'session-1' }));
  });
});

// ---------------------------------------------------------------------------
// #12951 — a person stops a run. The REAL loop runs against a scripted SDK;
// the stop is committed at a barrier inside the script (the run row's status
// flips to `cancelled`, as `stopAgentRun`'s compare-and-set leaves it).
// ---------------------------------------------------------------------------
describe('executeAgentRun — stopped by a person (#12951)', () => {
  afterEach(() => {
    __setRunStopPollMsForTests(null);
  });

  function stopCommitted(): void {
    readRunStatusForStop.mockResolvedValue('cancelled');
  }

  function terminalTransitionsWrittenByTheLoop(): string[] {
    return transitionRunStatus.mock.calls.map((c) => c[2]).filter((to) => to !== 'running');
  }

  it('a stop committed while a tool runs: no further model request, no transition, the spend is recorded on the cancelled row', async () => {
    seedRows();
    let secondModelRequest = false;
    queryMock.mockImplementation((params: { prompt: unknown; options: Record<string, unknown> }) => {
      lastQueryOptions = params.options;
      const generator = (async function* () {
        yield { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'mcp__breeze__query_devices', input: {} }] } };
        preVerdicts.push(await hooks.pre!('query_devices', {}));
        // Barrier: the person's stop commits while the tool is running.
        stopCommitted();
        await hooks.post!('query_devices', {}, '{"ok":true}', false, 5);
        // The SDK hands the tool result back to the model.
        yield { type: 'user', message: { content: [{ type: 'tool_result', content: '{"ok":true}' }] } };
        // Anything past here is a NEW model request the stop must prevent.
        secondModelRequest = true;
        preVerdicts.push(await hooks.pre!('query_devices', {}));
        yield { type: 'assistant', message: { content: [{ type: 'text', text: 'done' }] } };
        yield resultMessage();
      })();
      return Object.assign(generator, { close: closeMock, interrupt: vi.fn() });
    });

    await executeAgentRun(RUN_ID);

    expect(queryMock).toHaveBeenCalledTimes(1);
    expect(secondModelRequest).toBe(false);
    expect(preVerdicts).toHaveLength(1);
    expect(startToolExecution).toHaveBeenCalledTimes(1);
    expect((lastQueryOptions!.abortController as AbortController).signal.aborted).toBe(true);
    // The loop never writes a terminal status over the stop.
    expect(terminalTransitionsWrittenByTheLoop()).toEqual([]);
    expect(recordStoppedRunSpend).toHaveBeenCalledTimes(1);
    expect(recordStoppedRunSpend.mock.calls[0]![0]).toBe(RUN_ID);
    // No result arrived for the aborted turn: its reservation is held, never settled at $0.
    expect(settleInvocation).not.toHaveBeenCalled();
    expect(markAiBudgetReservationIndeterminate).toHaveBeenCalledTimes(1);
    // A stop is not graduation evidence (nothing executed, nothing failed).
    expect(insertOpEvidence).not.toHaveBeenCalled();
    // Session closed; no finished notification, no completion event.
    expect(closeAgentRunSession).toHaveBeenCalledWith('session-1', 'failed');
    expect(publishEvent.mock.calls.map((c) => c[0])).not.toContain('ai.agent.run.completed');
    expect(publishEvent.mock.calls.map((c) => c[0])).not.toContain('ai.agent.run.failed');
  });

  it('a stop committed between two tool calls of one turn refuses the second call in the pre-tool hook', async () => {
    seedRows();
    queryMock.mockImplementation((params: { prompt: unknown; options: Record<string, unknown> }) => {
      lastQueryOptions = params.options;
      const generator = (async function* () {
        // Two parallel tool calls in one model turn: no message between them.
        preVerdicts.push(await hooks.pre!('query_devices', { limit: 1 }));
        stopCommitted();
        preVerdicts.push(await hooks.pre!('query_devices', { limit: 2 }));
        yield resultMessage();
      })();
      return Object.assign(generator, { close: closeMock, interrupt: vi.fn() });
    });

    await executeAgentRun(RUN_ID);

    expect(preVerdicts[0]).toMatchObject({ allowed: true });
    expect(preVerdicts[1]).toMatchObject({ allowed: false });
    expect(preVerdicts[1]!.error).toMatch(/stopped/i);
    expect(startToolExecution).toHaveBeenCalledTimes(1);
    expect(terminalTransitionsWrittenByTheLoop()).toEqual([]);
  });

  it('a stop while the model is still thinking is noticed by the poll and aborts the SDK', async () => {
    seedRows();
    __setRunStopPollMsForTests(20);
    scriptQuery({ hangUntilAbort: true, assistantText: 'never reached' });
    const scripted = queryMock.getMockImplementation()!;
    queryMock.mockImplementation((params) => {
      // The stop commits once the model request is in flight; no message ever arrives.
      setTimeout(stopCommitted, 30);
      return scripted(params);
    });

    const started = Date.now();
    await executeAgentRun(RUN_ID);

    expect(Date.now() - started).toBeLessThan(2_000);
    expect(terminalTransitionsWrittenByTheLoop()).toEqual([]);
    expect(recordStoppedRunSpend).toHaveBeenCalledTimes(1);
    const spend = recordStoppedRunSpend.mock.calls[0]![1] as { outcome: AgentRunOutcome };
    // A stop is not the wall-clock ceiling.
    expect(spend.outcome.wallClockExceeded).toBeUndefined();
  }, 5_000);

  it('a run stopped before its first model request reserves nothing and never calls the model', async () => {
    seedRows();
    // Committed after the loop took the run (queued → running) and before its first hop.
    createAgentRunSession.mockImplementation(async () => { stopCommitted(); return 'session-1'; });

    await executeAgentRun(RUN_ID);

    expect(queryMock).not.toHaveBeenCalled();
    expect(reserveAiBudget).not.toHaveBeenCalled();
    expect(terminalTransitionsWrittenByTheLoop()).toEqual([]);
    expect(recordStoppedRunSpend).toHaveBeenCalledWith(RUN_ID, expect.objectContaining({ costCents: 0, turnCount: 0 }));
  });

  it('a natural completion that loses the race to a stop records its billed spend on the cancelled row, once', async () => {
    seedRows();
    let status: AiAgentRunStatus = 'running';
    readRunStatusForStop.mockImplementation(async () => status);
    transitionRunStatus.mockImplementation(async (_id, _from, to) => {
      if (to === 'running') return true;
      // The stop's compare-and-set committed first: the loop's own CAS loses.
      status = 'cancelled';
      return false;
    });
    scriptQuery({ assistantText: 'All good.' });

    await executeAgentRun(RUN_ID);

    expect(settleInvocation).toHaveBeenCalledTimes(1);
    const billed = await settleInvocation.mock.results[0]!.value as { costCents: number };
    expect(billed.costCents).toBeGreaterThan(0);
    expect(recordStoppedRunSpend).toHaveBeenCalledTimes(1);
    expect(recordStoppedRunSpend.mock.calls[0]![1]).toMatchObject({ costCents: Math.round(billed.costCents), turnCount: 3 });
    expect(publishEvent.mock.calls.map((c) => c[0])).not.toContain('ai.agent.run.completed');
  });

  it('a natural completion that wins the race finishes normally and records nothing as stopped', async () => {
    seedRows();
    scriptQuery({ assistantText: 'All good.' });

    await executeAgentRun(RUN_ID);

    expect(finalTransition()!.to).toBe('completed');
    expect(recordStoppedRunSpend).not.toHaveBeenCalled();
  });

  it('a status read that fails in the pre-tool hook refuses that one call (fail closed) without stopping the run', async () => {
    seedRows();
    readRunStatusForStop
      .mockResolvedValueOnce('running') // the hop's own check
      .mockRejectedValueOnce(new Error('connection reset')); // the pre-tool hook's check
    scriptQuery({ toolCalls: [{ tool: 'query_devices', input: {} }], assistantText: 'All good.' });

    await executeAgentRun(RUN_ID);

    expect(preVerdicts[0]).toMatchObject({ allowed: false });
    expect(startToolExecution).not.toHaveBeenCalled();
    expect(finalTransition()!.to).toBe('completed');
    expect(recordStoppedRunSpend).not.toHaveBeenCalled();
  });
});

describe('executeAgentRun — stop review fixes (#12951)', () => {
  afterEach(() => {
    __setRunStopPollMsForTests(null);
  });

  function terminalTransitionsWrittenByTheLoop(): string[] {
    return transitionRunStatus.mock.calls.map((c) => c[2]).filter((to) => to !== 'running');
  }

  it('a stop the poll sees while a tool runs lets that call finish and be recorded, then aborts before the model gets its result', async () => {
    seedRows();
    __setRunStopPollMsForTests(10);
    let abortedWhileToolRan: boolean | null = null;
    let abortedAfterRecorded: boolean | null = null;
    queryMock.mockImplementation((params: { prompt: unknown; options: Record<string, unknown> }) => {
      lastQueryOptions = params.options;
      const signal = (params.options.abortController as AbortController).signal;
      const generator = (async function* () {
        preVerdicts.push(await hooks.pre!('query_devices', {}));
        // The person stops the run while the tool is still running, and the poll reads it.
        readRunStatusForStop.mockResolvedValue('cancelled');
        await new Promise((resolve) => setTimeout(resolve, 60));
        abortedWhileToolRan = signal.aborted;
        await hooks.post!('query_devices', {}, '{"ok":true}', false, 5);
        abortedAfterRecorded = signal.aborted;
        yield { type: 'user', message: { content: [{ type: 'tool_result', content: '{"ok":true}' }] } };
        yield resultMessage();
      })();
      return Object.assign(generator, { close: closeMock, interrupt: vi.fn() });
    });

    await executeAgentRun(RUN_ID);

    expect(preVerdicts[0]).toMatchObject({ allowed: true });
    expect(abortedWhileToolRan).toBe(false);
    expect(abortedAfterRecorded).toBe(true);
    // The call that really ran is recorded, not abandoned to the ledger reconcile.
    expect(completeToolExecution).toHaveBeenCalledTimes(1);
    expect(terminalTransitionsWrittenByTheLoop()).toEqual([]);
    const spend = recordStoppedRunSpend.mock.calls[0]![1] as { outcome: AgentRunOutcome };
    expect(spend.outcome.toolExecutionCount).toBe(1);
  }, 5_000);

  it('a stop that commits while the final result is billed runs no finalizer and writes no terminal status', async () => {
    seedRows();
    scriptQuery({ assistantText: 'all done' });
    // The stop lands after the loop's last message check, while its result is settled.
    settleInvocation.mockImplementationOnce(async () => {
      readRunStatusForStop.mockResolvedValue('cancelled');
      return { costCents: 12, unrecorded: false } as never;
    });

    await executeAgentRun(RUN_ID);

    expect(terminalTransitionsWrittenByTheLoop()).toEqual([]);
    expect(recordStoppedRunSpend).toHaveBeenCalledTimes(1);
    expect(recordStoppedRunSpend).toHaveBeenCalledWith(RUN_ID, expect.objectContaining({ costCents: 12 }));
  });

  it('the pre-tool hook reads the status itself instead of joining a poll read that began before the stop', async () => {
    seedRows();
    __setRunStopPollMsForTests(5);
    let status: 'running' | 'cancelled' = 'running';
    let holdNextRead = false;
    let releaseHeldRead!: () => void;
    const heldRead = new Promise<void>((resolve) => { releaseHeldRead = resolve; });
    readRunStatusForStop.mockImplementation(async () => {
      if (holdNextRead) {
        holdNextRead = false;
        // A poll read that started before the stop committed and answers late.
        await heldRead;
        return 'running';
      }
      return status;
    });
    queryMock.mockImplementation((params: { prompt: unknown; options: Record<string, unknown> }) => {
      lastQueryOptions = params.options;
      const generator = (async function* () {
        holdNextRead = true;
        await new Promise((resolve) => setTimeout(resolve, 30));
        status = 'cancelled';
        setTimeout(releaseHeldRead, 100);
        preVerdicts.push(await hooks.pre!('query_devices', {}));
        yield resultMessage();
      })();
      return Object.assign(generator, { close: closeMock, interrupt: vi.fn() });
    });

    await executeAgentRun(RUN_ID);

    expect(preVerdicts[0]).toMatchObject({ allowed: false });
    expect(startToolExecution).not.toHaveBeenCalled();
  }, 5_000);
});

describe('executeAgentRun — a stop never waits forever on an unrecorded call (#12951)', () => {
  afterEach(() => {
    __setRunStopPollMsForTests(null);
    __setStopDeferralBoundMsForTests(null);
  });

  it('aborts the hop once the deferral bound passes when an allowed call is never recorded', async () => {
    seedRows();
    __setRunStopPollMsForTests(10);
    __setStopDeferralBoundMsForTests(80);
    let abortedBeforeBound: boolean | null = null;
    queryMock.mockImplementation((params: { prompt: unknown; options: Record<string, unknown> }) => {
      lastQueryOptions = params.options;
      const signal = (params.options.abortController as AbortController).signal;
      const generator = (async function* () {
        // Allowed, and its post-hook never runs (a handler path that skipped it).
        preVerdicts.push(await hooks.pre!('query_devices', {}));
        readRunStatusForStop.mockResolvedValue('cancelled');
        await new Promise((resolve) => setTimeout(resolve, 40));
        abortedBeforeBound = signal.aborted;
        // The model keeps thinking and sends nothing until aborted.
        await new Promise((_resolve, reject) => {
          if (signal.aborted) { reject(new Error('AbortError')); return; }
          signal.addEventListener('abort', () => reject(new Error('AbortError')));
        });
        yield resultMessage();
      })();
      return Object.assign(generator, { close: closeMock, interrupt: vi.fn() });
    });

    const started = Date.now();
    await executeAgentRun(RUN_ID);

    expect(abortedBeforeBound).toBe(false);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect((lastQueryOptions!.abortController as AbortController).signal.aborted).toBe(true);
    expect(transitionRunStatus.mock.calls.map((c) => c[2]).filter((to) => to !== 'running')).toEqual([]);
    expect(recordStoppedRunSpend).toHaveBeenCalledTimes(1);
  }, 5_000);
});
