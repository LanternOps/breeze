vi.mock('../services/deviceGroupOwnership', async (importOriginal) => ({
  ...await importOriginal<typeof import('../services/deviceGroupOwnership')>(),
  findPartnerOwnedGroupIds: vi.fn().mockResolvedValue([]),
}));
import { findPartnerOwnedGroupIds } from '../services/deviceGroupOwnership';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import {
  AI_AGENT_GRADUATION_BY_ORG_LIMIT,
  AI_AGENT_IMPACT_REBUILD_DAYS,
  AI_AGENT_IMPACT_REBUILD_MAX_ORGS,
  AI_AGENT_LIMIT_DEFAULTS,
  AI_AGENT_RUN_CHAIN_MAX_STEPS,
  AI_AGENT_RUN_LEAK_TRIPWIRE_KEYS,
  AI_AGENT_RUN_SUMMARY_EXCERPT_MAX_CHARS,
  DEFAULT_IMPACT_WEIGHTS,
  type AgentToolCatalogDto,
  type AiAgentImpactDto,
} from '@breeze/shared';
// Real (unmocked) — pure UTC day math, no DB call. Task 8 tests compute the
// same expected from/through the route does rather than re-mocking date
// generation; see the '../jobs/aiAgentImpactRollup' mock comment below.
import { lastCompleteUtcDay, shiftUtcDay } from '../services/aiAgents/impactRollup';
import { PARTNER_WIDE_WRITE_DENIED_MESSAGE } from '../services/partnerWideAccess';
// Review round 1 (Task 18): the REAL closure-builder, not a hand-rolled
// stand-in — proves the byOrg org listing's tenancy pin is the same
// eq/inArray shape authMiddleware actually installs on `auth.orgCondition`.
import { buildOrgAccessClosures } from '../middleware/auth';
// Real schema column (no DB): the open-circuit test applies the passed org
// condition to it to prove the route forwarded the caller's own pin.
import { aiAgentCircuitState } from '../db/schema/aiAgentCircuitState';
// Real (unmocked): access.ts is the single source of truth for who may mutate
// an agent row, and POST /:id/enable calls it directly.
import { AgentAccessDeniedError } from '../services/aiAgents/access';
import { SITE_CEILING_WRITE_DENIED_MESSAGE } from '../services/siteCeilingAccess';
import { AgentModelNotAllowedError } from '../services/aiAgents/agentModelErrors';
// Resolves to the MOCKED class (vi.mock('../services/aiAgents/agentService')
// below) — needed so a PATCH test can construct the exact instance
// `updateAgentMock` rejects with.
import { ModeNotAllowedForKindError, UnknownAllowlistEntryError, UnknownToolCapabilityError } from '../services/aiAgents/agentService';
import { TroubleshootAgentEditError } from '../services/aiAgents/troubleshootAgentEdit';

const {
  selectMock,
  hasPermMock,
  loadMeasuredImpactMock,
  loadHelpdeskImpactMock,
  loadImpactSpendMock,
  authOkMock,
  mfaOkMock,
  getAgentMock,
  listAgentsMock,
  resolveEffectiveAgentMock,
  createAndEnqueueAgentRunMock,
  verifyDeviceAccessMock,
  writeRouteAuditMock,
  getCircuitStateMock,
  resetCircuitMock,
  listOpenCircuitsMock,
  loadAgentSpendTodayMock,
  recordVerdictFeedbackMock,
  loadImpactSummaryMock,
  enqueueImpactRollupForOrgsMock,
  saveImpactWeightsMock,
  resolveImpactPartnerIdMock,
  resolveEffectiveAgentSystemMock,
  loadGraduationRowsMock,
  loadActOpReliabilityMock,
  loadPartnerBaselineKindsMock,
  loadPartnerBaselineCeilingMock,
  buildAgentToolCatalogMock,
  readAiKillStateMock,
  readAgentRunSkipSummaryMock,
  listArtifactsForAuthMock,
  toArtifactDtoMock,
} = vi.hoisted(() => ({
  selectMock: vi.fn(),
  // Explicit generic: vitest infers a zero-arg tuple from a bare `() => true`
  // impl, and `tsc` (not vitest) then rejects both the two-arg call inside the
  // requirePermission mock and the two-arg assertion below.
  hasPermMock: vi.fn<(resource: string, action: string) => boolean>(() => true),
  // The router-level `aiAgentsRoutes.use('*', authMiddleware)` gate, made
  // refusable. Every handler here sits behind it, so a route registered
  // OUTSIDE that gate (or on a second, ungated router) is observable as a
  // request that reaches its handler while this returns false.
  authOkMock: vi.fn(() => true),
  mfaOkMock: vi.fn(() => true),
  getAgentMock: vi.fn(),
  listAgentsMock: vi.fn(),
  resolveEffectiveAgentMock: vi.fn(),
  createAndEnqueueAgentRunMock: vi.fn(),
  verifyDeviceAccessMock: vi.fn(),
  writeRouteAuditMock: vi.fn(),
  getCircuitStateMock: vi.fn(),
  resetCircuitMock: vi.fn(),
  // #12347 — the list route's batched open-circuit read. Defaults to "none
  // open" so every pre-existing GET / test keeps its old shape.
  listOpenCircuitsMock: vi.fn(async (..._args: unknown[]) => new Map<string, unknown[]>()),
  // #12950 — the list route's batched spend-today read. Defaults to "nothing
  // spent" so every pre-existing GET / test keeps its old shape.
  loadAgentSpendTodayMock: vi.fn(async (..._args: unknown[]) => new Map<string, unknown[]>()),
  // Carry-in B (PR-A review, feedback-route hardening) — `recordVerdictFeedback`
  // now returns a discriminated result, not a bare boolean; see
  // `RecordVerdictFeedbackResult` in services/aiAgents/alertVerdicts.ts.
  recordVerdictFeedbackMock: vi.fn<(auth: unknown, verdictId: string, feedback: string) => Promise<
    { status: 'ok'; orgId: string } | { status: 'not_found' } | { status: 'conflict'; orgId: string }
  >>(),
  // Task 8 (#4193 A8) — the impact routes. Service-layer functions mocked
  // here have their own full unit coverage (A5/A6/A7); these route tests
  // exercise only routing/auth/validation, the same convention as
  // createAndEnqueueAgentRun/getAgent/recordVerdictFeedback above.
  loadImpactSummaryMock: vi.fn(),
  // W04 (#5761) — GET /impact/measured. Same convention as loadImpactSummary:
  // the service has its own full unit coverage (impactMeasured.test.ts), so
  // these route tests exercise only routing/auth/validation.
  loadMeasuredImpactMock: vi.fn(),
  // W01 (#12384): GET /impact/helpdesk; impactHelpdesk.test.ts covers the service.
  loadHelpdeskImpactMock: vi.fn(),
  // #16113: GET /impact/spend; impactSpend.test.ts covers the service.
  loadImpactSpendMock: vi.fn(),
  enqueueImpactRollupForOrgsMock: vi.fn(),
  saveImpactWeightsMock: vi.fn(),
  resolveImpactPartnerIdMock: vi.fn(),
  // Task A2-8 (#4192) — the graduation read route. `resolveEffectiveAgentSystem`
  // and `graduationService`'s two loaders have their own full unit coverage
  // (Task 11/effectivePolicy.test.ts, Task 12/graduationService.test.ts);
  // these route tests exercise only routing/auth/validation, same convention
  // as loadImpactSummary above.
  resolveEffectiveAgentSystemMock: vi.fn(),
  loadGraduationRowsMock: vi.fn(),
  loadActOpReliabilityMock: vi.fn(),
  // #4170 — GET / 's per-row `hasPartnerBaseline` flag and top-level
  // `partnerBaselineKinds` set. Own unit coverage is
  // effectivePolicy.test.ts's `loadPartnerBaselineKinds` describe block;
  // these route tests exercise only how GET / consumes the result.
  loadPartnerBaselineKindsMock: vi.fn(),
  // Task 4 (#5049) — GET /ceiling's partner-baseline projection. Own unit
  // coverage is effectivePolicy.test.ts's `loadPartnerBaselineCeiling`
  // describe block; these route tests exercise only routing/auth/scope-gating.
  loadPartnerBaselineCeilingMock: vi.fn(),
  // Task 4 (#5049) — GET /tool-catalog. `buildAgentToolCatalog` derives the
  // catalog from the REAL tool registry (~45 domain modules) and has its own
  // full completeness/reachability/preset contract in
  // agentToolCatalog.contract.test.ts; mocked here (like every other
  // service-layer dependency in this file) so these route tests exercise only
  // routing/auth/the cache header, never the real registry closure.
  buildAgentToolCatalogMock: vi.fn(),
  // #5380 — GET / 's `system` block. Both have their own unit coverage
  // (aiKillState.test.ts / skipVisibility.test.ts); mocked here like every
  // other service-layer dependency so these route tests exercise only how
  // GET / composes them.
  readAiKillStateMock: vi.fn(),
  readAgentRunSkipSummaryMock: vi.fn(),
  // Task 10 (execution-plane W01, reconciliation R6) — GET
  // /runs/:runId/artifacts. Both functions have their own full unit coverage
  // in artifactService.test.ts (Task 5); mocked here (like every other
  // service-layer dependency in this file) so these route tests exercise only
  // routing/auth/validation/precedence, never the real DTO projection.
  listArtifactsForAuthMock: vi.fn(),
  toArtifactDtoMock: vi.fn(),
}));

vi.mock('../services/aiKillState', () => ({
  readAiKillState: readAiKillStateMock,
}));

// `services/aiAgents/subsystemState` is deliberately NOT mocked:
// `aiAgentsEnvFlagEnabled` reads BREEZE_AI_AGENTS_ENABLED at call time, and
// that read is the behaviour the `system` block's tests drive through
// process.env.
vi.mock('../services/aiAgents/skipVisibility', () => ({
  readAgentRunSkipSummary: readAgentRunSkipSummaryMock,
}));

// #7943 — models withAuthDbAccessContext as a short context that commits when
// its callback returns. `depth` is how many request-scoped contexts are open at
// the moment a service mock runs, so a test can prove admission ran with none
// held (the self-managed POST /:id/runs contract).
const authDbCtx = vi.hoisted(() => {
  const state = { depth: 0 };
  return {
    state,
    withAuthDbAccessContextMock: vi.fn(async (_auth: unknown, fn: () => Promise<unknown>) => {
      state.depth += 1;
      try {
        return await fn();
      } finally {
        state.depth -= 1;
      }
    }),
  };
});

vi.mock('../middleware/auth', async (importOriginal) => {
  // Review round 1 (Task 18): `buildOrgAccessClosures` is the REAL
  // implementation (via importOriginal), not a hand-rolled stand-in — a test
  // wiring `auth.orgCondition` through it exercises the exact eq/inArray
  // shape authMiddleware installs, not a test-only approximation of it.
  const actual = await importOriginal<typeof import('../middleware/auth')>();
  return {
    authMiddleware: async (
      c: { json: (body: unknown, status: number) => Response },
      next: () => Promise<void>,
    ) => (authOkMock() ? next() : c.json({ error: 'Unauthorized' }, 401)),
    requireScope: () => async (_c: unknown, next: () => Promise<void>) => next(),
    requireMfa: () => async (c: { json: (body: unknown, status: number) => Response }, next: () => Promise<void>) => (
      mfaOkMock() ? next() : c.json({ error: 'MFA required', code: 'MFA_REQUIRED' }, 403)
    ),
    requirePermission: (resource: string, action: string) => async (
      c: { json: (body: unknown, status: number) => Response },
      next: () => Promise<void>,
    ) => (
      hasPermMock(resource, action) ? next() : c.json({ error: 'Permission denied' }, 403)
    ),
    buildOrgAccessClosures: actual.buildOrgAccessClosures,
    siteAccessCheck: actual.siteAccessCheck,
    isPartnerServicePrincipal: actual.isPartnerServicePrincipal,
    isInteractiveUserSession: actual.isInteractiveUserSession,
    withAuthDbAccessContext: authDbCtx.withAuthDbAccessContextMock,
    // #12951 — REAL: the stop route must refuse every principal but an
    // interactive user session, whatever the MFA mock says.
    requireInteractiveSession: actual.requireInteractiveSession,
  };
});

// #12951 — the stop itself (CAS, events) is covered against real Postgres in
// aiAgentRunStop.integration.test.ts; here only routing, gates and audit.
const stopAgentRunMock = vi.hoisted(() => vi.fn());
vi.mock('../services/aiAgents/runStop', () => ({
  stopAgentRun: stopAgentRunMock,
  RUN_STOP_AUDIT_ACTION: 'ai_agent.run.stop',
}));

const { ActPrerequisitesNotMetError, InvalidSupervisedActionKeysError, SupervisedKeysGrantOnlyError } = vi.hoisted(() => ({
  ActPrerequisitesNotMetError: class ActPrerequisitesNotMetError extends Error {
    readonly code = 'act_prerequisites_not_met';
    constructor(public missing: string[]) {
      super(`act_prerequisites_not_met: ${missing.join(', ')}`);
    }
  },
  InvalidSupervisedActionKeysError: class InvalidSupervisedActionKeysError extends Error {
    readonly code = 'invalid_supervised_action_keys';
    constructor(public rejected: Array<{ key: string; reason: string }>) {
      super(`invalid_supervised_action_keys: ${rejected.map((r) => r.key).join(', ')}`);
    }
  },
  SupervisedKeysGrantOnlyError: class SupervisedKeysGrantOnlyError extends Error {
    readonly code = 'supervised_keys_grant_only';
    constructor(public rejected: Array<{ key: string; reason: 'grant_only' }>) {
      super(`supervised_keys_grant_only: ${rejected.map((r) => r.key).join(', ')}`);
    }
  },
}));

// W5 PR C (#5220): the save-time flow-tool warning reads flows; stubbed here.
vi.mock('../services/flows/agentFlowTools', () => ({ unknownFlowToolNames: vi.fn(async () => []), draftFlowCatalogTools: vi.fn(async () => []) }));

vi.mock('../services/aiAgents/agentService', () => ({
  AgentInvariantError: class AgentInvariantError extends Error {},
  // Faithful to the real class: `mapError` reads `.code` off it, so a stub
  // without one answers 409 with `code: undefined` and every caller's
  // `friendly()` lookup silently misses.
  AgentKindConflictError: class AgentKindConflictError extends Error {
    readonly code = 'agent_kind_exists';
    constructor(kind: string) {
      super(`agent_kind_exists: ${kind}`);
      this.name = 'AgentKindConflictError';
    }
  },
  UnsupportedAgentModeError: class UnsupportedAgentModeError extends Error {},
  // Fleet Designer (W01) — faithful to the real class: `mapError` reads
  // `.code` off it (see the `AgentKindConflictError` comment above for why
  // that matters).
  ModeNotAllowedForKindError: class ModeNotAllowedForKindError extends Error {
    readonly code = 'mode_not_allowed_for_kind';
    constructor(mode: string, kind: string) {
      super(`mode ${mode} is not available for a ${kind} agent`);
      this.name = 'ModeNotAllowedForKindError';
    }
  },
  ActPrerequisitesNotMetError,
  InvalidSupervisedActionKeysError,
  SupervisedKeysGrantOnlyError,
  // Agent tool grants W2 (#13236) — faithful: mapError reads `.code` and `.unknown`.
  UnknownAllowlistEntryError: class UnknownAllowlistEntryError extends Error {
    readonly code = 'unknown_tool_allowlist_entry';
    constructor(public unknown: string[]) {
      super(`These tools do not exist or need no permission: ${unknown.join(', ')}`);
      this.name = 'UnknownAllowlistEntryError';
    }
  },
  UnknownToolCapabilityError: class UnknownToolCapabilityError extends Error {
    readonly code = 'unknown_tool_capability';
    constructor(public unknown: string[]) {
      super(`unknown_tool_capability: ${unknown.join(', ')}`);
      this.name = 'UnknownToolCapabilityError';
    }
  },
  createAgent: vi.fn(),
  updateAgent: updateAgentMock,
  disableAgent: vi.fn(),
  listAgents: listAgentsMock,
  getAgent: getAgentMock,
  withAgentRowLocked: withAgentRowLockedMock,
  recordAgentMutation: recordAgentMutationMock,
}));

vi.mock('../services/aiAgents/runService', () => ({
  createAndEnqueueAgentRun: createAndEnqueueAgentRunMock,
}));

// Wave 6 PR 2 (#3828): agentCircuit.ts has its own full unit coverage in
// agentCircuit.test.ts (classification, threshold, notify/audit). Mocked
// here so these route tests exercise only routing/auth/orgId-resolution —
// consistent with how `createAndEnqueueAgentRun` above is mocked rather than
// re-driven through a real DB.
vi.mock('../services/aiAgents/agentCircuit', () => ({
  getCircuitState: getCircuitStateMock,
  resetCircuit: resetCircuitMock,
  listOpenCircuits: listOpenCircuitsMock,
}));

vi.mock('../services/aiAgents/dailyBudgetShare', () => ({
  loadAgentSpendToday: loadAgentSpendTodayMock,
}));

// Phase 2 wave P2-1 (alert verdicts), Task 8: `recordVerdictFeedback` has its
// own full unit coverage in alertVerdicts.test.ts — mocked here so this
// route test exercises only routing/auth/validation, matching how
// agentCircuit/runService above are mocked rather than re-driven through db.
// `projectAlertVerdict` is passed through to the REAL implementation
// (importOriginal) — `buildRunTrace` (runTrace.ts) calls it unconditionally
// on every `GET /runs/:runId`, and it has no db/service dependency of its
// own to mock away, so it stays the real safe-projection function here too.
vi.mock('../services/aiAgents/alertVerdicts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/aiAgents/alertVerdicts')>();
  return {
    ...actual,
    recordVerdictFeedback: recordVerdictFeedbackMock,
  };
});

vi.mock('../services/aiTools', () => ({
  verifyDeviceAccess: verifyDeviceAccessMock,
}));

// Task 10 (execution-plane W01, reconciliation R6) — GET /runs/:runId/artifacts
// reuses this module verbatim; own full unit coverage is artifactService.test.ts
// (Task 5), so this file exercises only routing/auth/precedence.
vi.mock('../services/artifacts/artifactService', () => ({
  listArtifactsForAuth: listArtifactsForAuthMock,
  toArtifactDto: toArtifactDtoMock,
}));

// Task 8 (#4193 A8): '../jobs/aiAgentImpactRollup' is mocked (the manual
// rebuild producer, A5); '../services/aiAgents/impactRollup' (lastCompleteUtcDay/
// shiftUtcDay, A4) is deliberately left REAL — those two functions are pure
// date math with no DB call, so these tests compute the same expected
// from/through the route does instead of re-mocking date generation.
vi.mock('../jobs/aiAgentImpactRollup', () => ({
  enqueueImpactRollupForOrgs: enqueueImpactRollupForOrgsMock,
}));

vi.mock('../services/aiAgents/impactQuery', () => ({
  loadImpactSummary: loadImpactSummaryMock,
}));

vi.mock('../services/aiAgents/impactMeasured', () => ({
  loadMeasuredImpact: loadMeasuredImpactMock,
}));

vi.mock('../services/aiAgents/impactHelpdesk', () => ({
  loadHelpdeskImpact: loadHelpdeskImpactMock,
}));

vi.mock('../services/aiAgents/impactSpend', () => ({
  loadImpactSpend: loadImpactSpendMock,
}));

const { ImpactPartnerUnresolvedError, ImpactPartnerNotFoundError } = vi.hoisted(() => ({
  ImpactPartnerUnresolvedError: class ImpactPartnerUnresolvedError extends Error {
    constructor(message = 'Unable to resolve a single partner for this impact request') {
      super(message);
      this.name = 'ImpactPartnerUnresolvedError';
    }
  },
  ImpactPartnerNotFoundError: class ImpactPartnerNotFoundError extends Error {
    constructor(message = 'Partner not found or not writable by this caller') {
      super(message);
      this.name = 'ImpactPartnerNotFoundError';
    }
  },
}));

vi.mock('../services/aiAgents/impactWeights', () => ({
  saveImpactWeights: saveImpactWeightsMock,
  resolveImpactPartnerId: resolveImpactPartnerIdMock,
  ImpactPartnerUnresolvedError,
  ImpactPartnerNotFoundError,
}));

vi.mock('../services/auditEvents', () => ({
  writeRouteAudit: writeRouteAuditMock,
}));

// P2-5 (#4192, Task A2-5): POST /graduation/promote RAISES a four-eyes intent
// and grants nothing. `createActionIntent` has its own extensive coverage
// (intentService.*.test.ts) and reaches the whole guardrail/approver-fanout
// graph, so it is mocked here — these tests exercise routing, the flag gate,
// RBAC and the argument the route hands it, same convention as
// createAndEnqueueAgentRun above.
const { createActionIntentMock, ActionIntentError } = vi.hoisted(() => ({
  createActionIntentMock: vi.fn(),
  ActionIntentError: class ActionIntentError extends Error {
    constructor(message: string, public code: string) {
      super(message);
      this.name = 'ActionIntentError';
    }
  },
}));

vi.mock('../services/actionIntents/intentService', () => ({
  createActionIntent: createActionIntentMock,
  ActionIntentError,
}));

// `withSystemDbAccessContext` is a countable pass-through spy, not a bare
// arrow: the byOrg fan-out's guarantee is that it opens a BOUNDED number of
// system contexts (one per batch), which is only observable by counting the
// calls. Pass-through semantics are unchanged for every other suite.
const dbCtxMock = vi.hoisted(() => ({
  withSystemDbAccessContext: vi.fn((fn: () => unknown) => fn()),
}));
// GET / 's batched last-run probe and POST /:id/enable 's UPDATE. Kept OUT of
// the shared `selectMock` so an enable test's UPDATE can never be satisfied by
// a stray SELECT chain queued by another test.
const { selectDistinctOnMock, updateMock, withAgentRowLockedMock, recordAgentMutationMock, updateAgentMock } = vi.hoisted(() => ({
  selectDistinctOnMock: vi.fn(),
  updateMock: vi.fn(),
  withAgentRowLockedMock: vi.fn(),
  // The audit + `ai.agent.policy_changed` publish pair every agent mutation
  // records. Its own coverage is agentService.test.ts; here it exists so
  // POST /:id/enable can be proven to record the SAME way disable does.
  recordAgentMutationMock: vi.fn(),
  // Fleet Designer (W01): PATCH /:id's own route test needs to control what
  // `updateAgent` throws — a bare inline `vi.fn()` in the factory below is
  // not referenceable from a test body.
  updateAgentMock: vi.fn(),
}));
vi.mock('../db', () => ({
  db: { select: selectMock, selectDistinctOn: selectDistinctOnMock, update: updateMock },
  runOutsideDbContext: (fn: () => unknown) => fn(),
  withDbTransaction: (fn: () => unknown) => fn(),
  withDbTransactionIfHeld: (fn: () => unknown) => fn(),
  withSystemDbAccessContext: dbCtxMock.withSystemDbAccessContext,
  getCurrentDbAccessContext: () => undefined,
}));

// The run read returns a pending step's approval row only to a caller who can
// still decide it; the rule itself has its own suites.
const isIntentRowLiveAuthorizedMock = vi.hoisted(() => vi.fn(async () => true));
vi.mock('../services/approvals/liveAuthorization', () => ({
  isIntentRowLiveAuthorized: isIntentRowLiveAuthorizedMock,
  makeOrgDecideAuthorizer: () => async () => true,
  makeAgentDecideAuthorizer: () => async () => true,
}));

const resolveOrgPartnerIdMock = vi.hoisted(() => vi.fn());
vi.mock('../services/aiAgents/effectivePolicy', () => ({
  resolveEffectiveAgent: resolveEffectiveAgentMock,
  resolveEffectiveAgentSystem: resolveEffectiveAgentSystemMock,
  loadPartnerBaselineKinds: loadPartnerBaselineKindsMock,
  loadPartnerBaselineCeiling: loadPartnerBaselineCeilingMock,
  resolveOrgPartnerId: resolveOrgPartnerIdMock,
}));

vi.mock('../services/aiAgents/agentToolCatalog', () => ({
  buildAgentToolCatalog: buildAgentToolCatalogMock,
}));

// Agent tool grants W2 (#13236): the badge count's semantics are pinned in
// toolGrantReview.test.ts (and on real Postgres in the integration suite);
// here only the route's plumbing of it.
const loadUngrantedOperationCountsMock = vi.hoisted(() =>
  vi.fn(async (_rows: unknown[]) => new Map<string, number | null>()));
vi.mock('../services/aiAgents/toolGrantReview', () => ({
  loadUngrantedOperationCounts: loadUngrantedOperationCountsMock,
}));

vi.mock('../services/aiAgents/graduationService', () => ({
  loadGraduationRows: loadGraduationRowsMock,
  loadActOpReliability: loadActOpReliabilityMock,
}));

// POST /graduation/revoke — `demoteSupervisedKey` is the SAME executor the
// intent-release worker and the fix-watch verdict path already drive, and it
// has full unit coverage of its own (supervisedKeyDemote.test.ts: the partner
// re-pin, the advisory lock, the org-row CAS, the graduation upsert). Mocked
// here so these tests exercise only routing, RBAC, the promoted-grant
// precondition and the argument the route hands it — the same convention as
// createActionIntent above.
const demoteSupervisedKeyMock = vi.hoisted(() => vi.fn());
vi.mock('../services/aiAgents/supervisedKeyDemote', () => ({
  demoteSupervisedKey: demoteSupervisedKeyMock,
}));

// AI patch agent W01 (#5747): the list route's next-occurrence column reads
// baseline cadences through the schedule service, which has its own full unit
// suite (scheduleService.test.ts) covering the two-branch tenancy posture.
// Mocked here so these tests exercise the projection, not that read.
const loadEnabledBaselineCadencesMock = vi.hoisted(() => vi.fn());
vi.mock('../services/aiAgents/scheduleService', () => ({
  loadEnabledBaselineCadences: loadEnabledBaselineCadencesMock,
}));

const envMock = vi.hoisted(() => ({
  policyDecideEnabled: vi.fn(() => true),
  sweepActEnabled: vi.fn(() => false),
  // #12956 W03a: the Wisp promotion lane's flag, default OFF.
  wispEvidenceEnabled: vi.fn(() => false),
}));
// #12956 W03a: the operator writer of a Wisp promotion revoke. Its SQL and the
// guard trigger are proven on a live database (wispPromotion.integration).
const revokeWispPromotionByOperatorMock = vi.hoisted(() => vi.fn());
vi.mock('../services/wisp/promotions', () => ({
  WISP_BASELINE_AGENT_KIND: 'triage',
  revokeWispPromotionByOperator: revokeWispPromotionByOperatorMock,
}));
vi.mock('../config/env', async (importOriginal) => ({
  // #5380: `envFlag` stays REAL — `aiAgentsEnvFlagEnabled` reads
  // BREEZE_AI_AGENTS_ENABLED through it at call time, and that read is the
  // behaviour the `system` block's tests drive through process.env.
  ...(await importOriginal<typeof import('../config/env')>()),
  policyDecideEnabled: envMock.policyDecideEnabled,
  // #4442 W04 sub-flag, default OFF (dark-ship).
  sweepActEnabled: envMock.sweepActEnabled,
  wispEvidenceEnabled: envMock.wispEvidenceEnabled,
}));

import {
  AI_AGENT_GRADUATION_BY_ORG_BATCH,
  aiAgentsRoutes,
  mapError,
  runSiteScopeCondition,
} from './aiAgents';
import { InvalidScriptIdsError } from '../services/aiAgents/scriptAuthorization';

const AGENT_ID = '11111111-1111-4111-8111-111111111111';
const DEVICE_ID = '22222222-2222-4222-8222-222222222222';
const ORG_ID = '33333333-3333-4333-8333-333333333333';
const OTHER_ORG_ID = '44444444-4444-4444-8444-444444444444';
const PARTNER_ID = '55555555-5555-4555-8555-555555555555';
const RUN_ID = '66666666-6666-4666-8666-666666666666';
const USER_ID = '77777777-7777-4777-8777-777777777777';
const INTENT_ID = '88888888-8888-4888-8888-888888888888';
const SITE_ID = '99999999-9999-4999-8999-999999999999';
const ART_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

function agent(overrides: Record<string, unknown> = {}) {
  return {
    id: AGENT_ID,
    kind: 'triage',
    name: 'Triage',
    orgId: ORG_ID,
    partnerId: null,
    ...overrides,
  };
}

const ZERO_COUNTERS = {
  alertsJudged: 0, noiseFlagged: 0, suppressionsApplied: 0, ticketsTriaged: 0, draftsSent: 0,
  fixesProposed: 0, fixesExecuted: 0, fixWatchesHeld: 0, fixWatchesRecurred: 0, narrativesDelivered: 0, fleetDesignsDelivered: 0,
};

/** Task 8 (#4193 A8): a structurally-valid AiAgentImpactDto for route tests — the DTO's own field-by-field correctness is A7's unit coverage, not this file's. */
function minimalImpactDto(overrides: Partial<AiAgentImpactDto> = {}): AiAgentImpactDto {
  return {
    schemaVersion: 1,
    window: 30,
    through: '2026-08-31',
    rebuiltAt: null,
    totals: { ...ZERO_COUNTERS, llmCents: 0, estSecondsSaved: 0 },
    series: [],
    byOrg: [],
    byOrgTruncated: false,
    positiveFeedback: { up: 0, down: 0, rate: null },
    promoteEligibleCount: 0,
    weights: { effective: { ...DEFAULT_IMPACT_WEIGHTS }, overrides: null },
    canEditWeights: false,
    ...overrides,
  };
}

/**
 * Task 4 (#5049): a structurally-valid AgentToolCatalogDto for route tests —
 * the catalog's own completeness/reachability/preset correctness is Task 3's
 * contract test (agentToolCatalog.contract.test.ts), not this file's. Only
 * `manage_services` is represented since these route tests exercise
 * routing/auth/the cache header, not the real ~45-domain-module registry.
 */
function minimalToolCatalogDto(overrides: Partial<AgentToolCatalogDto> = {}): AgentToolCatalogDto {
  return {
    capabilities: Array.from({ length: 12 }, (_, i) => ({ id: `capability_${i}`, tone: 'standard' as const })),
    tools: [
      {
        name: 'manage_services',
        capability: 'services_startup',
        tier: 3,
        readOnly: false,
        operations: [
          {
            key: 'manage_services:restart', action: 'restart', tier: 3, readOnly: false,
            policyDecidable: true, actEligible: true, actRequiresAuthorizedScripts: false,
          },
        ],
      },
    ],
    presets: { triage: ['manage_services:restart'], patch: [], helpdesk: [], designer: [], research: [], troubleshoot: [] },
    unreachableTools: [],
    ...overrides,
  };
}

function buildApp(
  withGlobalErrorHandler = false,
  authOverrides: Record<string, unknown> = {},
  granted?: Array<{ resource: string; action: string }>,
): Hono {
  const app = new Hono();
  app.use('*', async (c, next) => {
    if (granted) c.set('permissions' as never, { permissions: granted } as never);
    c.set('auth', {
      scope: 'organization',
      orgId: ORG_ID,
      partnerId: null,
      accessibleOrgIds: [ORG_ID],
      user: { id: USER_ID, email: 'tech@example.com', name: 'Tech' },
      // authMiddleware always sets this; `assertAgentWriteAllowed` (the real
      // one, used by POST /:id/enable) reads `principal.kind` first, so a
      // fixture without it fails as a 500 rather than as the denial under test.
      principal: { kind: 'user', id: USER_ID },
      canAccessOrg: () => true,
      orgCondition: () => undefined,
      ...authOverrides,
    } as never);
    await next();
  });
  if (withGlobalErrorHandler) {
    app.onError((err, c) => {
      if (err instanceof HTTPException) {
        return c.json({ error: err.message }, err.status);
      }
      return c.json({ error: 'Internal server error' }, 500);
    });
  }
  app.route('/ai-agents', aiAgentsRoutes);
  return app;
}

function trigger(app: Hono, body: unknown = { deviceId: DEVICE_ID }, id = AGENT_ID) {
  return app.request(`/ai-agents/${id}/runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.mocked(findPartnerOwnedGroupIds).mockReset().mockResolvedValue([]);
  vi.clearAllMocks();
  hasPermMock.mockReturnValue(true);
  loadMeasuredImpactMock.mockResolvedValue({ schemaVersion: 1, window: 30 });
  loadHelpdeskImpactMock.mockResolvedValue({ schemaVersion: 1, window: 30, omitted: null });
  loadImpactSpendMock.mockResolvedValue({ schemaVersion: 1, window: 30, omitted: null, rows: [] });
  authOkMock.mockReturnValue(true);
  mfaOkMock.mockReturnValue(true);
  getAgentMock.mockResolvedValue(agent());
  loadPartnerBaselineKindsMock.mockResolvedValue(new Set());
  buildAgentToolCatalogMock.mockReturnValue(minimalToolCatalogDto());
  // #5380 — GET / reads both on every request. `readAiKillState` fails CLOSED
  // in production (it can never resolve undefined), so the default here is a
  // clear switch, not a stand-in for "unset".
  readAiKillStateMock.mockResolvedValue({ killed: false, epoch: 1 });
  readAgentRunSkipSummaryMock.mockResolvedValue(null);
  verifyDeviceAccessMock.mockResolvedValue({
    device: { id: DEVICE_ID, orgId: ORG_ID, siteId: null },
  });
  createAndEnqueueAgentRunMock.mockResolvedValue({
    created: true,
    run: { id: RUN_ID, status: 'queued' },
  });
  envMock.policyDecideEnabled.mockReturnValue(true);
  envMock.wispEvidenceEnabled.mockReturnValue(false);
  createActionIntentMock.mockResolvedValue({ id: INTENT_ID });
  recordVerdictFeedbackMock.mockResolvedValue({ status: 'ok', orgId: ORG_ID });
  loadImpactSummaryMock.mockResolvedValue(minimalImpactDto());
  enqueueImpactRollupForOrgsMock.mockImplementation(async (orgIds: string[]) => orgIds.length);
  resolveImpactPartnerIdMock.mockResolvedValue(PARTNER_ID);
  saveImpactWeightsMock.mockResolvedValue({
    before: null,
    after: { fixExecuted: 1200 },
    effective: { ...DEFAULT_IMPACT_WEIGHTS, fixExecuted: 1200 },
  });
});

describe('POST /ai-agents/:id/runs', () => {
  it('refuses a designer agent outright — it has no device-bound lane (Fleet Designer W01)', async () => {
    getAgentMock.mockResolvedValue({ ...agent(), kind: 'designer', name: 'Fleet Designer' });

    const res = await trigger(buildApp());

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'kind_not_device_triggerable' });
    // Never admitted: a designer admitted here would default to the FULL
    // profile, where none of the read-only design machinery applies.
    expect(createAndEnqueueAgentRunMock).not.toHaveBeenCalled();
    expect(writeRouteAuditMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ result: 'failure', action: 'ai_agent.run.manual_trigger' }),
    );
  });

  it('queues a manual run and audits the accountable human actor', async () => {
    const res = await trigger(buildApp());

    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ data: { runId: RUN_ID, status: 'queued' } });
    expect(createAndEnqueueAgentRunMock).toHaveBeenCalledWith({
      orgId: ORG_ID,
      kind: 'triage',
      triggerKind: 'manual',
      deviceId: DEVICE_ID,
      dedupeKey: expect.stringMatching(/^manual:[0-9a-f-]{36}$/),
      triggerRef: { requestedByUserId: USER_ID, agentId: AGENT_ID },
    });
    expect(writeRouteAuditMock).toHaveBeenCalledTimes(1);
    expect(writeRouteAuditMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        orgId: ORG_ID,
        action: 'ai_agent.run.manual_trigger',
        resourceType: 'ai_agent',
        resourceId: AGENT_ID,
        resourceName: 'Triage',
        result: 'success',
        details: { deviceId: DEVICE_ID, runId: RUN_ID, triggerKind: 'manual' },
      }),
    );
  });

  it("uses the device's organization when the visible agent is partner-wide", async () => {
    getAgentMock.mockResolvedValue(agent({ orgId: null, partnerId: PARTNER_ID }));

    const res = await trigger(buildApp());

    expect(res.status).toBe(202);
    expect(createAndEnqueueAgentRunMock).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: ORG_ID, kind: 'triage' }),
    );
  });

  it('requires the ai_agents:write permission before admission', async () => {
    hasPermMock.mockImplementation((resource: string, action: string) => (
      resource !== 'ai_agents' || action !== 'write'
    ));

    const res = await trigger(buildApp());

    expect(res.status).toBe(403);
    // These literals are the public permission contract consumed by the route.
    expect(hasPermMock).toHaveBeenCalledTimes(1);
    expect(hasPermMock).toHaveBeenCalledWith('ai_agents', 'write');
    expect(createAndEnqueueAgentRunMock).not.toHaveBeenCalled();
  });

  it('requires MFA before admission', async () => {
    mfaOkMock.mockReturnValue(false);

    const res = await trigger(buildApp());

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'MFA required', code: 'MFA_REQUIRED' });
    expect(createAndEnqueueAgentRunMock).not.toHaveBeenCalled();
  });

  it('returns a uniform 404 for a foreign-tenant agent before probing the device', async () => {
    getAgentMock.mockResolvedValue(null);

    const res = await trigger(buildApp());

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Agent not found' });
    expect(verifyDeviceAccessMock).not.toHaveBeenCalled();
    expect(createAndEnqueueAgentRunMock).not.toHaveBeenCalled();
  });

  it('rejects a non-uuid agent id without touching the database', async () => {
    const res = await trigger(buildApp(), { deviceId: DEVICE_ID }, 'not-a-uuid');

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Agent not found' });
    expect(getAgentMock).not.toHaveBeenCalled();
    expect(selectMock).not.toHaveBeenCalled();
  });

  it("returns 404 when the device is outside the caller's scope", async () => {
    verifyDeviceAccessMock.mockResolvedValue({ error: 'Device not found or access denied' });

    const res = await trigger(buildApp());

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Device not found or access denied' });
    expect(createAndEnqueueAgentRunMock).not.toHaveBeenCalled();
  });

  it('surfaces a cooldown skip as a conflict and audits the failure', async () => {
    createAndEnqueueAgentRunMock.mockResolvedValue({ created: false, skipped: 'cooldown' });

    const res = await trigger(buildApp());

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'run_skipped', reason: 'cooldown' });
    expect(writeRouteAuditMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        result: 'failure',
        details: { deviceId: DEVICE_ID, reason: 'cooldown' },
      }),
    );
  });

  it('returns a deliberate conflict when the kill switch is off', async () => {
    createAndEnqueueAgentRunMock.mockResolvedValue({ created: false, skipped: 'kill_switch_off' });

    const res = await trigger(buildApp());

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'run_skipped', reason: 'kill_switch_off' });
  });

  it('reports a created terminal-failed row as an enqueue failure', async () => {
    createAndEnqueueAgentRunMock.mockResolvedValue({
      created: true,
      run: { id: RUN_ID, status: 'failed', errorCode: 'enqueue_failed' },
    });

    const res = await trigger(buildApp());

    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({
      error: 'run_enqueue_failed',
      code: 'enqueue_failed',
      runId: RUN_ID,
    });
    expect(writeRouteAuditMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        result: 'failure',
        details: { deviceId: DEVICE_ID, runId: RUN_ID, errorCode: 'enqueue_failed' },
      }),
    );
  });

  it('rejects missing, malformed, and non-strict request bodies before admission', async () => {
    const app = buildApp();

    const missing = await trigger(app, {});
    const malformed = await trigger(app, { deviceId: 'not-a-uuid' });
    const smuggled = await trigger(app, { deviceId: DEVICE_ID, orgId: OTHER_ORG_ID });

    expect(missing.status).toBe(400);
    expect(malformed.status).toBe(400);
    expect(smuggled.status).toBe(400);
    expect(createAndEnqueueAgentRunMock).not.toHaveBeenCalled();
  });

  // #7943 — admission opens its own system transaction(s) and enqueues the
  // BullMQ job after they commit. Under the ambient request transaction every
  // manual run pinned a second pooled connection for the length of admission
  // (#2417 / #6671 pool class). The route is self-managed: authorization reads
  // run in ONE short caller-scoped (RLS) context that commits, and admission
  // runs with no context held.
  it('authorizes in one short caller-scoped context, then admits with no DB context held (#7943)', async () => {
    const depths: Record<string, number> = {};
    getAgentMock.mockImplementation(async () => {
      depths.getAgent = authDbCtx.state.depth;
      return agent();
    });
    verifyDeviceAccessMock.mockImplementation(async () => {
      depths.verifyDeviceAccess = authDbCtx.state.depth;
      return { device: { id: DEVICE_ID, orgId: ORG_ID, siteId: null } };
    });
    createAndEnqueueAgentRunMock.mockImplementation(async () => {
      depths.admission = authDbCtx.state.depth;
      return { created: true, run: { id: RUN_ID, status: 'queued' } };
    });
    writeRouteAuditMock.mockImplementation(() => {
      depths.audit = authDbCtx.state.depth;
    });

    const res = await trigger(buildApp());

    expect(res.status).toBe(202);
    expect(depths).toEqual({ getAgent: 1, verifyDeviceAccess: 1, admission: 0, audit: 0 });
    // One context for both authorization reads, opened with the caller's own
    // auth (dbAccessContextFromAuth — the request transaction's tenant scope).
    expect(authDbCtx.withAuthDbAccessContextMock).toHaveBeenCalledTimes(1);
    expect(authDbCtx.withAuthDbAccessContextMock).toHaveBeenCalledWith(
      expect.objectContaining({ user: expect.objectContaining({ id: USER_ID }) }),
      expect.any(Function),
    );
  });

  it('opens no DB context at all for a non-uuid agent id (#7943)', async () => {
    const res = await trigger(buildApp(), { deviceId: DEVICE_ID }, 'not-a-uuid');

    expect(res.status).toBe(404);
    expect(authDbCtx.withAuthDbAccessContextMock).not.toHaveBeenCalled();
  });

  it('lets a missing-organization HTTPException reach the global error handler', async () => {
    createAndEnqueueAgentRunMock.mockRejectedValue(
      new HTTPException(404, { message: 'Organization not found' }),
    );

    const res = await trigger(buildApp(true));

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Organization not found' });
  });
});

// Review fix (#3828): the LEAK PROBE that found this — a bare `db.select()`
// on `ai_agent_runs` put the whole `outcome` jsonb on the wire, including
// `proposedActions[].args` (the verbatim raw tool input the model proposed),
// under the identical ai_agents:read gate the hardened routes below enforce.
// The route now projects through the same `mapRunListItem` mapper as the
// org-wide `GET /runs` list.
describe('GET /ai-agents/:id/runs (legacy per-agent list, review fix #3828)', () => {
  it('pushes the organization user site ceiling into SQL before limiting history', async () => {
    let where: unknown;
    selectMock.mockReturnValueOnce(selectChain([], (predicate) => { where = predicate; }));

    const res = await buildApp(false, { allowedSiteIds: [SITE_ID] })
      .request(`/ai-agents/${AGENT_ID}/runs?limit=1`);

    expect(res.status).toBe(200);
    expect(sqlParams(where)).toContain(SITE_ID);
  });

  it('is gated on ai_agents:read', async () => {
    hasPermMock.mockReturnValue(false);
    const res = await buildApp().request(`/ai-agents/${AGENT_ID}/runs`);
    expect(res.status).toBe(403);
    expect(selectMock).not.toHaveBeenCalled();
  });

  it('returns a uniform 404 for a foreign-tenant/missing agent', async () => {
    getAgentMock.mockResolvedValue(null);
    const res = await buildApp().request(`/ai-agents/${AGENT_ID}/runs`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Agent not found' });
    expect(selectMock).not.toHaveBeenCalled();
  });

  it('returns when a run started', async () => {
    selectMock.mockReturnValueOnce(selectChain([runRow({ startedAt: new Date('2026-08-28T10:04:00.000Z') })]));
    const res = await buildApp().request(`/ai-agents/${AGENT_ID}/runs`);
    expect((await res.json()).data[0].startedAt).toBe('2026-08-28T10:04:00.000Z');
    expect(Object.keys(selectMock.mock.calls[0]![0])).toContain('startedAt');
  });

  it('never carries the raw outcome payload — no args, proposedActions, session, or policy internals', async () => {
    selectMock.mockReturnValueOnce(selectChain([runRow({ orgName: 'Acme Corp' })]));

    const res = await buildApp().request(`/ai-agents/${AGENT_ID}/runs`);
    expect(res.status).toBe(200);
    const body = await res.json();

    expect(body.data).toHaveLength(1);
    expect(body.data[0]).toMatchObject({
      id: RUN_ID, agentId: AGENT_ID, agentName: 'Triage', orgId: ORG_ID, orgName: 'Acme Corp',
    });
    expect(body.data[0]).not.toHaveProperty('outcome');
    expect(body.data[0]).not.toHaveProperty('trace');
    expect(body.data[0]).not.toHaveProperty('sessionId');
    expect(body.data[0]).not.toHaveProperty('intentIds');
    expect(body.data[0]).not.toHaveProperty('policySnapshot');
    expect(body.data[0]).not.toHaveProperty('dedupeKey');

    const json = JSON.stringify(body);
    for (const forbidden of AI_AGENT_RUN_LEAK_TRIPWIRE_KEYS) {
      expect(json).not.toContain(`"${forbidden}"`);
    }
    expect(json).not.toContain('do-not-leak-me');
    expect(json).not.toContain('scriptId');
  });
});

describe('GET /ai-agents/policy-decidable-keys (Task 5, #3827)', () => {
  it('returns the POLICY_DECIDABLE_TIER3 registry, one entry per headless-compatible key', async () => {
    const res = await buildApp().request('/ai-agents/policy-decidable-keys');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Array<{ key: string; toolName: string; action: string | null }> };
    expect(body.data.length).toBeGreaterThan(0);
    // Every real registry entry, not a filtered/renamed subset — e.g. the
    // multiplexed manage_services actions must be present with their real
    // tool:action key, exactly what the client needs to group by tool and
    // POST back into actAssets.supervisedActionKeys unchanged.
    expect(body.data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ key: 'manage_services:restart', toolName: 'manage_services', action: 'restart' }),
        expect.objectContaining({ key: 'security_scan:quarantine', toolName: 'security_scan', action: 'quarantine' }),
      ]),
    );
    // No internal registry-review fields (maxTargetCardinality,
    // requiresEffectPin, headlessCompatible) leak onto the wire — those are
    // implementation notes for whoever edits policyDecidable.ts, not client
    // data.
    for (const entry of body.data) {
      expect(entry).not.toHaveProperty('maxTargetCardinality');
      expect(entry).not.toHaveProperty('requiresEffectPin');
      expect(entry).not.toHaveProperty('headlessCompatible');
    }
  });

  it('is gated on ai_agents:read like every other agent-config read', async () => {
    hasPermMock.mockReturnValue(false);
    const res = await buildApp().request('/ai-agents/policy-decidable-keys');
    expect(res.status).toBe(403);
  });
});

// ---------------------------------------------------------------------------
// Wave 6 PR 1 (#3828) — exposure budget readout
// ---------------------------------------------------------------------------

describe('GET /ai-agents/exposure-budget (recorded exposure readout, #3828)', () => {
  const exposureBudgetQuery = `orgId=${ORG_ID}&kind=patch`;

  function mockResolvedAgent(overrides: Record<string, unknown> = {}) {
    resolveEffectiveAgentMock.mockResolvedValue({
      schemaVersion: 4,
      agentId: AGENT_ID,
      kind: 'patch',
      effective: {
        limits: { maxFleetPercentPerDay: 5, maxPolicyDecisionsPerDay: 10 },
      },
      ...overrides,
    });
  }

  it('is gated on ai_agents:read', async () => {
    hasPermMock.mockReturnValue(false);
    const res = await buildApp().request(`/ai-agents/exposure-budget?${exposureBudgetQuery}`);
    expect(res.status).toBe(403);
    expect(selectMock).not.toHaveBeenCalled();
  });

  it('rejects a missing/invalid kind before touching the database', async () => {
    const res = await buildApp().request(`/ai-agents/exposure-budget?orgId=${ORG_ID}&kind=bogus`);
    expect(res.status).toBe(400);
    expect(selectMock).not.toHaveBeenCalled();
  });

  it('returns 404 when there is no active agent policy for the org/kind', async () => {
    resolveEffectiveAgentMock.mockResolvedValue(null);
    const res = await buildApp().request(`/ai-agents/exposure-budget?${exposureBudgetQuery}`);
    expect(res.status).toBe(404);
  });

  it('reuses computeExposureBudget and returns a schemaVersion-1, recordedOnly readout', async () => {
    mockResolvedAgent();
    selectMock
      .mockReturnValueOnce(selectChain([{ deviceId: 'd1' }, { deviceId: 'd2' }])) // exposedDeviceRows
      .mockReturnValueOnce(selectChain([{ n: 40 }])) // countContractDevices
      .mockReturnValueOnce(selectChain([{ n: 3 }])); // dayCountRow

    const res = await buildApp().request(`/ai-agents/exposure-budget?${exposureBudgetQuery}`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: Record<string, unknown> };

    expect(body.data).toEqual({
      schemaVersion: 1,
      orgId: ORG_ID,
      agentId: AGENT_ID,
      distinctDevices: 2,
      contractDeviceCount: 40,
      maxFleetPercentPerDay: 5,
      allowance: 2, // floor(40 * 5 / 100)
      policyDecisionsToday: 3,
      maxPolicyDecisionsPerDay: 10,
      windowHours: 24,
      recordedOnly: true,
      accountingMode: 'full',
    });
  });

  it('labels accountingMode "partial" while the policy-decide flag is dark', async () => {
    envMock.policyDecideEnabled.mockReturnValue(false);
    mockResolvedAgent();
    selectMock
      .mockReturnValueOnce(selectChain([]))
      .mockReturnValueOnce(selectChain([{ n: 10 }]))
      .mockReturnValueOnce(selectChain([{ n: 0 }]));

    const res = await buildApp().request(`/ai-agents/exposure-budget?${exposureBudgetQuery}`);
    const body = (await res.json()) as { data: { accountingMode: string } };
    expect(body.data.accountingMode).toBe('partial');
  });

  it('never leaks a raw tool-input-shaped key onto the wire', async () => {
    mockResolvedAgent();
    selectMock
      .mockReturnValueOnce(selectChain([]))
      .mockReturnValueOnce(selectChain([{ n: 10 }]))
      .mockReturnValueOnce(selectChain([{ n: 0 }]));

    const res = await buildApp().request(`/ai-agents/exposure-budget?${exposureBudgetQuery}`);
    const json = JSON.stringify(await res.json());
    for (const forbidden of AI_AGENT_RUN_LEAK_TRIPWIRE_KEYS) {
      expect(json).not.toContain(`"${forbidden}"`);
    }
  });
});

// ---------------------------------------------------------------------------
// Wave 6 PR 1 (#3828) — execution-trace runs list + detail
// ---------------------------------------------------------------------------

/**
 * A minimal chainable stand-in for a Drizzle `db.select(...)` call. Every
 * chain method returns the same object; `then` resolves it to `rows` so
 * `await db.select({...}).from(...).where(...).orderBy(...).limit(...)`
 * resolves exactly like the real query would. The route under test never
 * inspects the arguments passed to `.where`/`.orderBy`/etc in these unit
 * tests — those are exercised for real (no mocking) inside
 * runsListCursor.ts/runTrace.ts's own suites and by the RLS/integration
 * contract tests.
 */
function selectChain<T>(
  rows: T,
  onWhere?: (predicate: unknown) => void,
  onLimit?: (n: number) => void,
) {
  const chain = {
    from: () => chain,
    innerJoin: () => chain,
    leftJoin: () => chain,
    // `onWhere` (P2-2 Task A7, review round 1) lets a test compile the
    // predicate a route actually built and assert on its BOUND PARAMS — the
    // only way to prove a tenancy pin binds the right org id rather than
    // merely naming the `org_id` column.
    where: (predicate: unknown) => { onWhere?.(predicate); return chain; },
    orderBy: () => chain,
    // `onLimit` (final review, P2-5) is the same idea for a row cap: the mock
    // returns whatever rows it was handed regardless, so slicing in the route
    // would pass a length assertion even with NO `.limit()` in the SQL. Only
    // capturing the argument proves the bound reaches Postgres.
    limit: (n: number) => { onLimit?.(n); return chain; },
    offset: () => chain,
    then: (resolve: (v: T) => unknown, reject?: (e: unknown) => unknown) =>
      Promise.resolve(rows).then(resolve, reject),
  };
  return chain;
}

const dialect = new PgDialect();
/** Bound parameters of a compiled predicate — see `selectChain`'s `onWhere`. */
function sqlParams(predicate: unknown): unknown[] {
  return dialect.sqlToQuery(predicate as SQL).params;
}

describe('runSiteScopeCondition', () => {
  it('keeps unrestricted callers unchanged', () => {
    expect(runSiteScopeCondition({ allowedSiteIds: undefined })).toBeUndefined();
  });

  it('fails closed for an explicit empty ceiling', () => {
    const query = dialect.sqlToQuery(runSiteScopeCondition({ allowedSiteIds: [] })!);
    expect(query.sql).toContain('false');
    expect(query.params).toEqual([]);
  });

  it('requires a same-org current device in an allowed site', () => {
    const query = dialect.sqlToQuery(runSiteScopeCondition({ allowedSiteIds: [SITE_ID] })!);
    expect(query.sql).toContain('EXISTS');
    expect(query.sql).toContain('"run_scope_device"."id"');
    expect(query.sql).toContain('"run_scope_device"."org_id"');
    expect(query.sql).toContain('"run_scope_device"."site_id"');
    expect(query.params).toContain(SITE_ID);
  });
});

// Strict response-shape schemas (DTO rule, Global Constraints): a route that
// starts spreading a raw row again — pulling in dedupeKey, policySnapshot,
// the outcome column itself, sessionId, intentIds, or any tool-input field —
// fails `.strict().parse()` here even though the specific leaked field was
// never anticipated by name.
const traceEntryResponseSchema = z.union([
  z.object({
    kind: z.literal('executed'),
    tool: z.string(),
    action: z.string().optional(),
    result: z.enum(['ok', 'failed']),
    durationMs: z.number(),
    execution: z.enum(['succeeded', 'failed', 'timeout', 'unknown']).optional(),
    verification: z.enum(['passed', 'failed', 'inconclusive', 'skipped']).optional(),
    verifyDetail: z.string().optional(),
    actOpKey: z.string().optional(),
    actTargetName: z.string().optional(),
  }).strict(),
  z.object({
    kind: z.literal('proposed'),
    tool: z.string(),
    action: z.string().optional(),
    intentId: z.string().optional(),
    intentError: z.string().optional(),
    downgradeReason: z.string().optional(),
  }).strict(),
  z.object({
    kind: z.literal('denied'),
    tool: z.string(),
    reason: z.string(),
  }).strict(),
]);

const triggerRecordSchema = z.object({
  kind: z.enum(['alert', 'ticket']),
  id: z.string(),
  number: z.string().nullable(),
  title: z.string(),
}).strict();

const runDetailResponseSchema = z.object({
  data: z.object({
    schemaVersion: z.literal(1),
    id: z.string(),
    agentId: z.string(),
    agentName: z.string().nullable(),
    agentKind: z.string().nullable(),
    orgId: z.string(),
    deviceId: z.string().nullable(),
    deviceHostname: z.string().nullable(),
    alertId: z.string().nullable(),
    // W2 #11085: the run card shows Continue only for a device_troubleshooting run.
    profile: z.string(),
    wisp: z.object({
      grantId: z.string(),
      grantorUserId: z.string(),
      grantorName: z.string().nullable(),
      depth: z.union([z.literal(0), z.literal(1)]),
      requestedByRunId: z.string().nullable(),
    }).strict().nullable(),
    triggerKind: z.string(),
    triggerRecord: triggerRecordSchema.nullable(),
    modeAtStart: z.string(),
    status: z.string(),
    summary: z.string().nullable(),
    runVerdict: z.string().nullable(),
    // The server's own answer to the count the detail page derives itself —
    // carried here so the list and the detail cannot drift.
    findingsToReview: z.number(),
    turnCount: z.number(),
    costCents: z.number(),
    errorCode: z.string().nullable(),
    queuedAt: z.string(),
    startedAt: z.string().nullable(),
    finishedAt: z.string().nullable(),
    budgetExceeded: z.boolean(),
    wallClockExceeded: z.boolean(),
    maxTurnsExceeded: z.boolean(),
    trace: z.array(traceEntryResponseSchema),
    ledger: z.array(z.object({
      toolName: z.string(),
      status: z.string(),
      durationMs: z.number().nullable(),
      createdAt: z.string(),
      completedAt: z.string().nullable(),
      errorMessage: z.string().nullable(),
    }).strict()),
    intents: z.array(z.object({
      id: z.string(),
      status: z.string(),
      actionName: z.string(),
      approvalScope: z.string(),
      decidedVia: z.string().nullable(),
      // W2 #11085: the caller's own pending approval row (label + id) for inline approve,
      // and that row's impact text, which the run card shows before Approve.
      actionLabel: z.string().nullable(),
      approvalRequestId: z.string().nullable(),
      riskSummary: z.string().nullable(),
    }).strict()),
    // Wave 6 PR 3 (#3828, Task 4); reshaped in P2-4 (#4191) onto the
    // `TicketTriageProposal` outcome (@breeze/shared) — no args/toolInput/
    // toolOutput field exists on this shape either (see
    // AiAgentRunTicketProposalDto). `intentIds`/`draftsWritten` are the two
    // DTO-only fields Task A10 wires in — the run's own `intent_ids` column
    // and a live `ticket_drafts` read, respectively (see runTrace.ts).
    ticketProposal: z.object({
      version: z.literal(1),
      summary: z.string(),
      categoryName: z.string().optional(),
      fields: z.object({
        categoryId: z.object({
          value: z.string(),
          confidence: z.number(),
        }).strict().optional(),
        priority: z.object({
          value: z.string(),
          confidence: z.number(),
        }).strict().optional(),
      }).strict().optional(),
      device: z.object({
        hostname: z.string().optional(),
        serial: z.string().optional(),
      }).strict().optional(),
      draftReply: z.string().optional(),
      draftResolutionNote: z.string().optional(),
      notes: z.array(z.string()).optional(),
      intentIds: z.array(z.string()).optional(),
      draftsWritten: z.array(z.object({
        kind: z.enum(['reply', 'resolution_note']),
        draftId: z.string(),
      }).strict()).optional(),
    }).strict().nullable(),
    // Phase 2 wave P2-1 (alert verdicts): `null` for a full-profile run and
    // for a verdict run that hasn't produced one. `suggestedAction`'s
    // `disposition`/`reason` (review round 1, IMPORTANT 2) are the Tier-2
    // intent attempt's outcome, never the raw tool args/error message.
    alertVerdict: z.object({
      classification: z.string(),
      confidence: z.number(),
      rationale: z.string(),
      patternKind: z.string().nullable(),
      evidenceAlertIds: z.array(z.string()),
      suggestedAction: z.object({
        tool: z.literal('manage_alerts'),
        action: z.enum(['suppress', 'resolve']),
        disposition: z.enum(['intent_created', 'not_created']),
        reason: z.enum([
          'low_confidence', 'target_mismatch', 'alert_not_found', 'no_eligible_approvers', 'intent_error',
          'not_allowlisted', 'superseded_concurrently',
        ]).nullable(),
      }).strict().nullable(),
    }).strict().nullable(),
    // Phase 2 wave P2-2 (scheduled sweeps), Task A7: `null` for every
    // full/verdict-profile run. Strict all the way down — a finding carries
    // its bounded scalar `evidence` map and the DISPOSITION of its proposal,
    // never the raw `proposedAction` args the model wrote.
    sweep: z.object({
      scheduleId: z.string().nullable(),
      occurrenceKey: z.string().nullable(),
      // #4442 W05 — the act roll-up; null for a disarmed occurrence and for
      // every pre-act-mode run.
      actSummary: z.object({
        devicesActed: z.number(),
        devicesProposed: z.number(),
        stoppedBy: z.string().nullable(),
      }).strict().nullable(),
      kinds: z.array(z.string()),
      summary: z.string(),
      evidenceTruncated: z.boolean(),
      findings: z.array(z.object({
        kind: z.string(),
        severity: z.string(),
        deviceId: z.string().nullable(),
        deviceHostname: z.string().nullable(),
        deviceDisplayName: z.string().nullable(),
        title: z.string(),
        detail: z.string(),
        evidence: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
        proposal: z.object({
          tool: z.string(),
          action: z.string().nullable(),
          disposition: z.enum(['intent_created', 'refused', 'cap_reached', 'error']),
          reason: z.string().nullable(),
          intentId: z.string().nullable(),
          // #4442 W05 — the live per-intent outcome, cohort membership, and
          // the cap that stopped the cohort walk.
          outcome: z.enum([
            'pending', 'auto_executing', 'executed', 'failed', 'declined', 'expired',
          ]).nullable(),
          cohort: z.boolean().nullable(),
          stoppedBy: z.string().nullable(),
        }).strict().nullable(),
      }).strict()),
    }).strict().nullable(),
    // Phase 2 wave P2-3 (weekly org narrative), Task A7: `null` for every
    // non-narrative run. Strict all the way down — the STRUCTURED sections
    // reach the wire; the derived markdown and the weekly `NarrativeContext`
    // the run was built from never do.
    narrative: z.object({
      headline: z.string(),
      sections: z.array(z.object({
        key: z.string(),
        title: z.string(),
        bullets: z.array(z.string()),
      }).strict()),
      reportRunId: z.string().nullable(),
      reportId: z.string().nullable(),
      downloadPath: z.string().nullable(),
      periodStart: z.string().nullable(),
      periodEnd: z.string().nullable(),
      contextTruncated: z.boolean(),
    }).strict().nullable(),
    reportRunId: z.string().nullable(),
    // Execution plane W03 (spec §5.8) — live progress beats off the capped
    // Redis ring, always an array (never null): `[]` for a finished run
    // whose one-hour window has expired and for a mocked db path like this
    // suite's, which never calls the real `readRunProgress`.
    progress: z.array(z.object({
      step: z.string(),
      label: z.string(),
      ordinal: z.number(),
      at: z.string(),
    }).strict()),
    // Fleet Designer W01 (#5651), Task 9: `null` for every non-design run
    // and for a design run that produced nothing.
    fleetDesign: z.object({
      reportRunId: z.string().nullable(),
      reportId: z.string().nullable(),
      downloadPath: z.string().nullable(),
      generatedAt: z.string().nullable(),
      functionCount: z.number(),
      watchCount: z.number(),
      ruleCount: z.number(),
      evidenceTruncated: z.boolean(),
    }).strict().nullable(),
    // AI patch agent W01 (#5747): `null` for every non-patch run. No raw
    // patch-id / job-result-id lists — only a per-item count.
    patch: z.object({
      scheduleId: z.string().nullable(),
      occurrenceKey: z.string().nullable(),
      summary: z.string(),
      posture: z.object({
        compliancePct: z.number(), devicesAtRisk: z.number(), oldestOutstandingDays: z.number().nullable(),
      }).strict().nullable(),
      items: z.array(z.object({
        index: z.number(),
        class: z.string(),
        severity: z.string(),
        deviceId: z.string().nullable(),
        deviceHostname: z.string().nullable(),
        patchCount: z.number(),
        title: z.string(),
        detail: z.string(),
        disposition: z.enum(['recorded', 'intent_created', 'refused', 'suppressed', 'cap_reached', 'error']).nullable(),
        reason: z.string().nullable(),
        // W02 (#5748): the approval card an install item minted, and the
        // patch ids the eligibility resolver dropped from it — ids + a display
        // reason only, never a patch title or the raw `patchIds` list.
        intentId: z.string().nullable(),
        droppedPatchIds: z.array(z.object({ patchId: z.string(), reason: z.string() }).strict()),
        // W03 (#5749): the class/attempt count the item quoted from the evidence.
        failureClass: z.string().nullable(),
        attemptCount: z.number().nullable(),
        // W04 (#5750): a reboot_plan's resolved window (id + bounds) and the
        // device's redundancy group — display fields, never a time the model chose.
        windowId: z.string().nullable(),
        windowStartsAt: z.string().nullable(),
        windowEndsAt: z.string().nullable(),
        redundancyGroup: z.string().nullable(),
      }).strict()),
      recordedCount: z.number(),
      refusedCount: z.number(),
      intentCreatedCount: z.number(),
      suppressedCount: z.number(),
      escalationCount: z.number(),
      evidenceTruncated: z.boolean(),
    }).strict().nullable(),
    // #4248 W03 (OD-7 B): per-run narrative email delivery counts. `null`
    // for every run that produced no narrative artifact. COUNTS ONLY — never
    // a recipient id, name or address.
    narrativeDelivery: z.object({
      total: z.number(),
      sent: z.number(),
      refused: z.number(),
      pending: z.number(),
      unknown: z.number(),
      recipientsUnresolved: z.boolean(),
    }).strict().nullable(),
    // Execution plane W04 (#5715): `null` for every non-analysis run. Handles
    // only — the resolved artifact list and the workspace step transcript are
    // W05's surface, deliberately not here.
    analysis: z.object({
      summary: z.string(),
      findings: z.array(z.object({
        title: z.string(),
        severity: z.enum(['info', 'low', 'medium', 'high']),
        detail: z.string(),
        artifactHandles: z.array(z.string()),
      }).strict()),
      artifactHandles: z.array(z.string()),
      proposedActions: z.array(z.object({
        tool: z.string(),
        action: z.string().optional(),
        deviceId: z.string().optional(),
        args: z.record(z.string(), z.unknown()),
        rationale: z.string(),
      }).strict()),
    }).strict().nullable(),
    // Always present: 0 for every run that never built a sandbox.
    computeCents: z.number(),
    computeUsageEstimated: z.boolean(),
    // Execution plane W05 (#5716, spec §5.8) — the RESOLVED artifact list and
    // the workspace step transcript. `.strict()` on both is the leak tripwire:
    // `blobKey` and the sandbox's `provider_ref` must never reach the wire, and
    // an added projection line that shipped one would fail here rather than in
    // production.
    artifacts: z.array(z.object({
      id: z.string(),
      kind: z.string(),
      name: z.string(),
      contentType: z.string(),
      bytes: z.number(),
      sha256: z.string(),
      headPreview: z.string(),
      tailPreview: z.string(),
      sourceDeviceId: z.string().nullable(),
      createdByTool: z.string(),
      runId: z.string().nullable(),
      sessionId: z.string().nullable(),
      expiresAt: z.string(),
      createdAt: z.string(),
      downloadPath: z.string(),
    }).strict()),
    workspace: z.object({
      backend: z.string(),
      region: z.enum(['eu', 'us']),
      status: z.string(),
      bootstrapHash: z.string().nullable(),
      runtimeImage: z.string().nullable(),
      createdAt: z.string(),
      readyAt: z.string().nullable(),
      destroyedAt: z.string().nullable(),
      cpuMs: z.number().nullable(),
      wallMs: z.number().nullable(),
      memAllocatedMb: z.number().nullable(),
      stagedBytes: z.number(),
      artifactBytes: z.number(),
      stepCount: z.number(),
      steps: z.array(z.object({
        ordinal: z.number(),
        language: z.enum(['bash', 'python', 'node']),
        scriptArtifactHandle: z.string().nullable(),
        exitCode: z.number().nullable(),
        timedOut: z.boolean(),
        durationMs: z.number(),
        stdoutArtifactHandle: z.string().nullable(),
      }).strict()),
    }).strict().nullable(),
    // Wisp analysis sessions W06 — lineage, goal, frozen scope and the chain.
    // Always present; null/0 for every run that is not part of an analysis chain.
    continuedFromRunId: z.string().nullable(),
    chainRootRunId: z.string().nullable(),
    chainDepth: z.number().int().min(0),
    analysisGoal: z.string().nullable(),
    analysisScope: z.object({
      kind: z.enum(['devices', 'site', 'org']),
      siteId: z.string().nullable(),
      siteName: z.string().nullable(),
      deviceCount: z.number(),
    }).strict().nullable(),
    chain: z.array(z.object({
      id: z.string(),
      step: z.number(),
      continuedFromRunId: z.string().nullable(),
      goal: z.string().nullable(),
      status: z.string(),
      costCents: z.number(),
      queuedAt: z.string(),
    }).strict()).nullable(),
  }).strict(),
}).strict();

const runListResponseSchema = z.object({
  data: z.array(z.object({
    schemaVersion: z.literal(1),
    id: z.string(),
    agentId: z.string(),
    agentName: z.string().nullable(),
    orgId: z.string(),
    orgName: z.string().nullable(),
    deviceId: z.string().nullable(),
    status: z.string(),
    triggerKind: z.string(),
    triggerRecord: triggerRecordSchema.nullable(),
    // Phase 2 wave P2-2, Task A7 — the web list badge reads this; a
    // schedule-triggered SWEEP is not distinguishable from `triggerKind`.
    profile: z.enum(['full', 'verdict', 'sweep']),
    runVerdict: z.string().nullable(),
    // The verdict-understates-the-run override the DETAIL page already
    // renders, now answerable by the list too. Counted in Postgres from the
    // outcome column, which itself never reaches this wire shape — a
    // regression that started shipping the blob to feed the count would fail
    // `.strict()` here.
    findingsToReview: z.number(),
    summaryExcerpt: z.string().nullable(),
    queuedAt: z.string(),
    startedAt: z.string().nullable(),
    finishedAt: z.string().nullable(),
    costCents: z.number(),
  }).strict()),
  nextCursor: z.string().nullable(),
}).strict();

function runRow(overrides: Record<string, unknown> = {}) {
  return {
    id: RUN_ID,
    agentId: AGENT_ID,
    orgId: ORG_ID,
    deviceId: DEVICE_ID,
    alertId: null,
    sessionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    triggerKind: 'manual',
    modeAtStart: 'shadow',
    status: 'completed',
    summary: 'Restarted the print spooler.',
    // Phase 2 wave P2-3, Task A7 — the narrative artifact link; null for every
    // non-narrative run.
    reportRunId: null,
    outcome: {
      findings: [],
      executedActions: [{
        tool: 'manage_services', action: 'restart', executionId: 'exec-1',
        result: 'ok', durationMs: 340, execution: 'succeeded', verification: 'passed',
        verifyDetail: 'service running', actOpKey: 'manage_services.restart', actTargetName: 'Spooler',
      }],
      proposedActions: [{
        tool: 'run_script', action: 'invoke',
        args: { scriptId: 'abc', secretParam: 'do-not-leak-me' },
        intentId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      }],
      deniedActions: [{ tool: 'delete_registry_key', reason: 'protected resource' }],
      toolExecutionCount: 2,
      runVerdict: 'partial',
    },
    intentIds: ['bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'],
    turnCount: 3,
    costCents: 12,
    errorCode: null,
    queuedAt: new Date('2026-08-28T10:00:00.000Z'),
    startedAt: new Date('2026-08-28T10:00:01.000Z'),
    finishedAt: new Date('2026-08-28T10:00:30.000Z'),
    agentName: 'Triage',
    agentKind: 'triage',
    deviceHostname: 'WKS-042',
    ...overrides,
  };
}

describe('GET /ai-agents/runs/:runId (execution-trace detail, #3828)', () => {
  it('applies the site ceiling to the initial run lookup before any subsidiary trace read', async () => {
    let where: unknown;
    selectMock.mockReturnValueOnce(selectChain([], (predicate) => { where = predicate; }));

    const res = await buildApp(false, { allowedSiteIds: [SITE_ID] })
      .request(`/ai-agents/runs/${RUN_ID}`);

    expect(res.status).toBe(404);
    expect(sqlParams(where)).toContain(SITE_ID);
    expect(selectMock).toHaveBeenCalledTimes(1);
  });

  it('returns 404 for a run outside the caller\'s org (or that does not exist)', async () => {
    selectMock.mockReturnValueOnce(selectChain([]));
    const res = await buildApp().request(`/ai-agents/runs/${RUN_ID}`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Run not found' });
  });

  it('GET /runs/:id returns wisp provenance for a grant-bearing run and null otherwise', async () => {
    const GRANT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const GRANTOR_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const PARENT_RUN = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const app = buildApp();
    // Every select after the first (run) row — intents, workspace, artifacts — is empty.
    selectMock.mockReturnValue(selectChain([]));

    selectMock.mockReturnValueOnce(selectChain([runRow({
      sessionId: null, intentIds: [],
      grantId: GRANT_ID, grantorUserId: GRANTOR_ID, grantorName: 'Todd',
      depth: 1, requestedByRunId: PARENT_RUN,
    })]));
    const withGrant = await app.request(`/ai-agents/runs/${RUN_ID}`);
    expect(withGrant.status).toBe(200);
    const withBody = await withGrant.json() as { data: { wisp: unknown } };
    expect(withBody.data.wisp).toEqual({
      grantId: GRANT_ID, grantorUserId: GRANTOR_ID, grantorName: 'Todd',
      depth: 1, requestedByRunId: PARENT_RUN,
    });

    // Grant id set but the grant/user rows invisible (null join) -> grantorName
    // null when only the user is invisible.
    selectMock.mockReturnValueOnce(selectChain([runRow({
      sessionId: null, intentIds: [],
      grantId: GRANT_ID, grantorUserId: GRANTOR_ID, grantorName: null,
      depth: 0, requestedByRunId: null,
    })]));
    const noName = await app.request(`/ai-agents/runs/${RUN_ID}`);
    expect(((await noName.json()) as { data: { wisp: { grantorName: unknown; depth: unknown } } }).data.wisp)
      .toMatchObject({ grantorName: null, depth: 0 });

    selectMock.mockReturnValueOnce(selectChain([runRow({
      sessionId: null, intentIds: [], grantId: null, grantorUserId: null, grantorName: null,
      depth: 0, requestedByRunId: null,
    })]));
    const without = await app.request(`/ai-agents/runs/${RUN_ID}`);
    expect(((await without.json()) as { data: { wisp: unknown } }).data.wisp).toBeNull();

    // Grant row invisible under RLS (grantor id comes back null) -> null.
    selectMock.mockReturnValueOnce(selectChain([runRow({
      sessionId: null, intentIds: [], grantId: GRANT_ID, grantorUserId: null, grantorName: null,
      depth: 0, requestedByRunId: null,
    })]));
    const invisible = await app.request(`/ai-agents/runs/${RUN_ID}`);
    expect(((await invisible.json()) as { data: { wisp: unknown } }).data.wisp).toBeNull();
  });

  it('rejects a non-uuid run id without touching the database', async () => {
    const res = await buildApp().request('/ai-agents/runs/not-a-uuid');
    expect(res.status).toBe(404);
    expect(selectMock).not.toHaveBeenCalled();
  });

  it('is gated on ai_agents:read', async () => {
    hasPermMock.mockReturnValue(false);
    const res = await buildApp().request(`/ai-agents/runs/${RUN_ID}`);
    expect(res.status).toBe(403);
    expect(selectMock).not.toHaveBeenCalled();
  });

  it('stitches run + ledger + intents into the safe-projected trace DTO, matching the strict wire schema', async () => {
    selectMock
      .mockReturnValueOnce(selectChain([runRow()])) // run + agent + device join
      .mockReturnValueOnce(selectChain([{
        toolName: 'run_script', status: 'completed', durationMs: 210,
        createdAt: new Date('2026-08-28T10:00:05.000Z'),
        completedAt: new Date('2026-08-28T10:00:06.000Z'),
        errorMessage: null,
      }])) // ledger
      .mockReturnValueOnce(selectChain([{
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        status: 'pending_approval',
        actionName: 'run_script.invoke',
        approvalScope: 'four_eyes',
        decidedVia: null,
      }])); // intents

    const res = await buildApp().request(`/ai-agents/runs/${RUN_ID}`);
    expect(res.status).toBe(200);
    const body = await res.json();

    const parsed = runDetailResponseSchema.parse(body);
    expect(parsed.data.id).toBe(RUN_ID);
    expect(parsed.data.agentName).toBe('Triage');
    expect(parsed.data.deviceHostname).toBe('WKS-042');
    expect(parsed.data.runVerdict).toBe('partial');
    expect(parsed.data.trace).toHaveLength(3);
    expect(parsed.data.ledger).toHaveLength(1);
    expect(parsed.data.intents).toHaveLength(1);
    // The detail DTO now carries the server's OWN findings count, from the
    // same helper the list routes use. This fixture's outcome has one
    // proposed action, one executed and one denied — only the proposed one
    // is a finding to review, so the list and the detail agree on 1.
    expect(parsed.data.findingsToReview).toBe(1);

    // The leak tripwire: the raw tool input the model proposed
    // (`{ scriptId: 'abc', secretParam: 'do-not-leak-me' }`) must never reach
    // the wire, under any key name.
    const json = JSON.stringify(body);
    for (const forbidden of AI_AGENT_RUN_LEAK_TRIPWIRE_KEYS) {
      expect(json).not.toContain(`"${forbidden}"`);
    }
    expect(json).not.toContain('do-not-leak-me');
    expect(json).not.toContain('scriptId');
  });

  // Phase 2 wave P2-4 (#4191), Task A10 — intentIds is the run's own
  // intent_ids column (ground truth for a triage run, see
  // RunTraceRunInput.intentIds's docstring), draftsWritten is a LIVE
  // ticket_drafts query keyed on run_id, pinned to the run's own org.
  it('projects intentIds + draftsWritten for a ticket-triage run', async () => {
    const TRIAGE_INTENT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const DRAFT_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    let draftWhere: unknown;
    selectMock
      .mockReturnValueOnce(selectChain([runRow({
        triggerKind: 'ticket',
        sessionId: null,
        intentIds: [TRIAGE_INTENT_ID],
        outcome: {
          executedActions: [], proposedActions: [], deniedActions: [], toolExecutionCount: 0,
          ticketProposal: { version: 1, summary: 'Restart the spooler.', notes: [] },
        },
      })])) // run + agent + device join
      .mockReturnValueOnce(selectChain([{
        id: TRIAGE_INTENT_ID, status: 'approved', actionName: 'manage_tickets.comment',
        approvalScope: 'auto', decidedVia: 'ticket_autonomy',
      }])) // intents (sessionId is null, so the ledger read is skipped)
      .mockReturnValueOnce(selectChain(
        [{ id: DRAFT_ID, kind: 'reply', content: 'Hi — please try restarting your computer.', state: 'active' }],
        (predicate) => { draftWhere = predicate; },
      )); // draft rows

    const res = await buildApp().request(`/ai-agents/runs/${RUN_ID}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    const parsed = runDetailResponseSchema.parse(body);

    expect(parsed.data.ticketProposal?.intentIds).toEqual([TRIAGE_INTENT_ID]);
    expect(parsed.data.ticketProposal?.draftsWritten).toEqual([{ kind: 'reply', draftId: DRAFT_ID }]);
    // Issue #4467 — draftReply is sourced live off the same draft-rows read,
    // never disagreeing with the draftsWritten entry it corresponds to.
    expect(parsed.data.ticketProposal?.draftReply).toBe('Hi — please try restarting your computer.');

    // run row, intents, draft rows — no ledger (sessionId null), no sweep
    // hostname read, no narrative artifact read (reportRunId null).
    expect(selectMock).toHaveBeenCalledTimes(3);
    const draftParams = sqlParams(draftWhere);
    expect(draftParams).toContain(ORG_ID);
    expect(draftParams).toContain(RUN_ID);
  });

  // Phase 2 wave P2-4 (#4191), Task A10.
  it('skips the draft-rows read entirely for a non-ticket run', async () => {
    selectMock
      .mockReturnValueOnce(selectChain([runRow({ sessionId: null, intentIds: [] })])) // run + agent + device join
      .mockReturnValueOnce(selectChain([])) // intents (now unconditional; none minted)
    // No further selects expected — sessionId null skips ledger,
    // triggerKind !== 'ticket' skips draft rows.
    ;

    const res = await buildApp().request(`/ai-agents/runs/${RUN_ID}`);
    expect(res.status).toBe(200);
    expect(selectMock).toHaveBeenCalledTimes(2);
  });

  // Phase 2 wave P2-2 (scheduled sweeps), Task A7.
  it('resolves patch plan item hostnames through the same ONE batched, org-pinned read (AI patch agent W01)', async () => {
    let hostnameWhere: unknown;
    selectMock
      .mockReturnValueOnce(selectChain([runRow({
        sessionId: null, intentIds: [], deviceId: null, deviceHostname: null,
        triggerKind: 'schedule', profile: 'patch', scheduleId: null, triggerRef: {},
        outcome: {
          executedActions: [], proposedActions: [], deniedActions: [], toolExecutionCount: 0,
          patchPlan: {
            schemaVersion: 1, summary: 'One device behind.', posture: { compliancePct: 90, devicesAtRisk: 1, oldestOutstandingDays: 12 },
            items: [{ class: 'install', severity: 'high', deviceId: DEVICE_ID, patchIds: ['p1'], title: 'Install KB1', detail: 'why', evidenceRef: 'e' }],
            dispositions: [{ index: 0, class: 'install', deviceId: DEVICE_ID, disposition: 'recorded' }],
            evidenceTruncated: false, generatedAt: '2026-09-14T02:00:00.000Z',
          },
        },
      })]))
      .mockReturnValueOnce(selectChain([])) // intents (now unconditional; none minted)
      .mockReturnValueOnce(selectChain(
        [{ id: DEVICE_ID, hostname: 'WKS-042' }],
        (predicate) => { hostnameWhere = predicate; },
      ));

    const res = await buildApp().request(`/ai-agents/runs/${RUN_ID}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(selectMock).toHaveBeenCalledTimes(3);
    const params = sqlParams(hostnameWhere);
    expect(params).toContain(ORG_ID);
    expect(params).toContain(DEVICE_ID);
    expect(runDetailResponseSchema.parse(body).data.patch!.items[0]).toMatchObject({ deviceHostname: 'WKS-042', disposition: 'recorded', patchCount: 1 });
    expect(JSON.stringify(body)).not.toContain('"patchIds"');
  });


  it('W2 #11085: a pending intent carries the caller\'s own approval row (id, label, impact text); others carry nulls; profile is on the DTO', async () => {
    const PENDING = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const DONE = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    selectMock
      .mockReturnValueOnce(selectChain([runRow({ sessionId: null, profile: 'device_troubleshooting' })]))
      .mockReturnValueOnce(selectChain([
        { id: PENDING, status: 'pending_approval', actionName: 'manage_services', approvalScope: 'supervised', decidedVia: null,
          approvalRequestId: 'ffffffff-ffff-4fff-8fff-ffffffffffff', actionLabel: 'Restart the Print Spooler service on WS-01',
          riskSummary: 'Restarts the Print Spooler service on WS-01' },
        // A duplicate join row for the same intent never doubles it.
        { id: PENDING, status: 'pending_approval', actionName: 'manage_services', approvalScope: 'supervised', decidedVia: null,
          approvalRequestId: 'ffffffff-ffff-4fff-8fff-ffffffffffff', actionLabel: 'Restart the Print Spooler service on WS-01',
          riskSummary: 'Restarts the Print Spooler service on WS-01' },
        { id: DONE, status: 'completed', actionName: 'set_device_context', approvalScope: 'supervised', decidedVia: 'human',
          approvalRequestId: null, actionLabel: null, riskSummary: null },
      ]))
      // The pending intent as the decide check reads it.
      .mockReturnValueOnce(selectChain([{ id: PENDING, status: 'pending_approval', approvalScope: 'supervised' }]));
    const res = await buildApp().request(`/ai-agents/runs/${RUN_ID}`);
    expect(res.status).toBe(200);
    const parsed = runDetailResponseSchema.parse(await res.json());
    expect(parsed.data.profile).toBe('device_troubleshooting');
    expect(parsed.data.intents).toEqual([
      expect.objectContaining({ id: PENDING, approvalRequestId: 'ffffffff-ffff-4fff-8fff-ffffffffffff', actionLabel: 'Restart the Print Spooler service on WS-01',
        riskSummary: 'Restarts the Print Spooler service on WS-01' }),
      expect.objectContaining({ id: DONE, approvalRequestId: null, actionLabel: null, riskSummary: null }),
    ]);
  });

  it('a pending intent carries nulls for a caller who can no longer decide its approval row', async () => {
    const PENDING = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    isIntentRowLiveAuthorizedMock.mockResolvedValueOnce(false);
    selectMock
      .mockReturnValueOnce(selectChain([runRow({ sessionId: null, profile: 'device_troubleshooting' })]))
      .mockReturnValueOnce(selectChain([
        { id: PENDING, status: 'pending_approval', actionName: 'manage_services', approvalScope: 'supervised', decidedVia: null,
          approvalRequestId: 'ffffffff-ffff-4fff-8fff-ffffffffffff', actionLabel: 'Restart the Print Spooler service on WS-01',
          riskSummary: 'Restarts the Print Spooler service on WS-01' },
      ]))
      .mockReturnValueOnce(selectChain([{ id: PENDING, status: 'pending_approval', approvalScope: 'supervised' }]));
    const res = await buildApp().request(`/ai-agents/runs/${RUN_ID}`);
    expect(res.status).toBe(200);
    const parsed = runDetailResponseSchema.parse(await res.json());
    expect(parsed.data.intents).toEqual([
      expect.objectContaining({ id: PENDING, status: 'pending_approval', approvalRequestId: null, actionLabel: null, riskSummary: null }),
    ]);
  });

  it('reads intents by requesting_agent_run_id and reports a COMPLETED sweep intent that run.intentIds dropped', async () => {
    // #4442 W05 — the exact regression act mode introduces. `run.intent_ids`
    // is PENDING-only, so an intent that auto-executed and completed has
    // already fallen out of it; reading by that column would silently drop
    // the proposal this page most needs to report. The fixture therefore
    // keeps `intentIds: []` while the intents read returns a real row.
    const SWEEP_INTENT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    let intentWhere: unknown;
    selectMock
      .mockReturnValueOnce(selectChain([runRow({
        sessionId: null,
        intentIds: [],
        deviceId: null,
        deviceHostname: null,
        triggerKind: 'schedule',
        scheduleId: '88888888-8888-4888-8888-888888888888',
        triggerRef: {
          scheduleId: '88888888-8888-4888-8888-888888888888',
          occurrenceKey: '2026-08-29T06:00:00Z',
          sweepKinds: ['service_down'],
        },
        outcome: {
          executedActions: [], proposedActions: [], deniedActions: [], toolExecutionCount: 0,
          sweepFindings: {
            summary: 'One service is down.',
            findings: [{
              kind: 'service_down', severity: 'critical', deviceId: DEVICE_ID,
              title: 'Spooler is stopped', detail: 'Stopped for 3 days.',
              evidence: { state: 'stopped' },
              proposedAction: {
                tool: 'manage_services', action: 'restart',
                deviceId: DEVICE_ID, serviceName: 'Spooler',
              },
            }],
          },
          sweepProposals: [{
            findingIndex: 0, tool: 'manage_services', action: 'restart',
            deviceId: DEVICE_ID, disposition: 'intent_created',
            intentId: SWEEP_INTENT_ID, cohort: true, stoppedBy: null,
          }],
        },
      })]))
      // The intents read — captured so the PREDICATE is asserted, not just
      // the rows it happens to return.
      .mockReturnValueOnce(selectChain(
        [{
          id: SWEEP_INTENT_ID,
          status: 'completed',
          actionName: 'manage_services:restart',
          approvalScope: 'supervised',
          decidedVia: 'policy',
        }],
        (predicate) => { intentWhere = predicate; },
      ))
      .mockReturnValueOnce(selectChain([{ id: DEVICE_ID, hostname: 'WKS-042' }]));

    const res = await buildApp().request(`/ai-agents/runs/${RUN_ID}`);
    expect(res.status).toBe(200);
    const parsed = runDetailResponseSchema.parse(await res.json());

    // Binding the RUN id (not an intent-id list) is what makes this
    // non-vacuous: the old `inArray(id, run.intentIds)` read would bind
    // nothing at all for `intentIds: []`.
    const intentParams = sqlParams(intentWhere);
    expect(intentParams).toContain(RUN_ID);
    expect(intentParams).toContain(ORG_ID);
    expect(intentParams).not.toContain(SWEEP_INTENT_ID);

    // A policy-decided COMPLETED intent reports `executed`, and the cohort
    // verdict rides along.
    expect(parsed.data.sweep!.findings[0]!.proposal).toMatchObject({
      intentId: SWEEP_INTENT_ID,
      outcome: 'executed',
      cohort: true,
    });
    expect(parsed.data.sweep!.actSummary).toEqual({
      devicesActed: 1, devicesProposed: 1, stoppedBy: null,
    });
  });

  it('reports an auto-executing sweep intent as auto_executing, not as pending', async () => {
    const SWEEP_INTENT_ID = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc1';
    selectMock
      .mockReturnValueOnce(selectChain([runRow({
        sessionId: null,
        intentIds: [],
        deviceId: null,
        deviceHostname: null,
        triggerKind: 'schedule',
        scheduleId: '88888888-8888-4888-8888-888888888888',
        triggerRef: { sweepKinds: ['service_down'] },
        outcome: {
          executedActions: [], proposedActions: [], deniedActions: [], toolExecutionCount: 0,
          sweepFindings: {
            summary: 'One service is down.',
            findings: [{
              kind: 'service_down', severity: 'critical', deviceId: DEVICE_ID,
              title: 'Spooler is stopped', detail: 'Stopped for 3 days.',
              evidence: { state: 'stopped' },
              proposedAction: {
                tool: 'manage_services', action: 'restart',
                deviceId: DEVICE_ID, serviceName: 'Spooler',
              },
            }],
          },
          sweepProposals: [{
            findingIndex: 0, tool: 'manage_services', action: 'restart',
            deviceId: DEVICE_ID, disposition: 'intent_created',
            intentId: SWEEP_INTENT_ID, cohort: true, stoppedBy: null,
          }],
        },
      })]))
      .mockReturnValueOnce(selectChain([{
        id: SWEEP_INTENT_ID,
        status: 'approved',
        actionName: 'manage_services:restart',
        approvalScope: 'supervised',
        // POLICY, not a human — this is the act-mode case.
        decidedVia: 'policy',
      }]))
      .mockReturnValueOnce(selectChain([{ id: DEVICE_ID, hostname: 'WKS-042' }]));

    const res = await buildApp().request(`/ai-agents/runs/${RUN_ID}`);
    const parsed = runDetailResponseSchema.parse(await res.json());

    expect(parsed.data.sweep!.findings[0]!.proposal!.outcome).toBe('auto_executing');
  });

  it('resolves sweep finding hostnames with ONE batched org-pinned read and leaks no raw proposal args', async () => {
    const OTHER_DEVICE_ID = '99999999-9999-4999-8999-999999999999';
    let hostnameWhere: unknown;
    selectMock
      .mockReturnValueOnce(selectChain([runRow({
        sessionId: null,
        intentIds: [],
        deviceId: null,
        deviceHostname: null,
        triggerKind: 'schedule',
        scheduleId: '88888888-8888-4888-8888-888888888888',
        triggerRef: {
          scheduleId: '88888888-8888-4888-8888-888888888888',
          occurrenceKey: '2026-08-29T06:00:00Z',
          sweepKinds: ['service_down'],
        },
        outcome: {
          executedActions: [], proposedActions: [], deniedActions: [], toolExecutionCount: 0,
          sweepFindings: {
            summary: 'One service is down on two machines.',
            findings: [
              {
                kind: 'service_down', severity: 'critical', deviceId: DEVICE_ID,
                title: 'Spooler is stopped', detail: 'Stopped for 3 days.',
                evidence: { state: 'stopped' },
                proposedAction: {
                  tool: 'manage_services', action: 'restart',
                  deviceId: DEVICE_ID, serviceName: 'DoNotLeakSpooler',
                },
              },
              {
                kind: 'service_down', severity: 'high', deviceId: OTHER_DEVICE_ID,
                title: 'W32Time is stopped', detail: 'Stopped for 1 day.',
                evidence: { state: 'stopped' },
              },
            ],
          },
          sweepProposals: [{
            findingIndex: 0, tool: 'manage_services', action: 'restart',
            deviceId: DEVICE_ID, disposition: 'intent_created',
            intentId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          }],
          sweepEvidenceTruncated: true,
        },
      })]))
      // Intents (now unconditional) — this run minted no intent for the
      // second finding's disposition, so it comes back empty; the first
      // finding's proposal intentId is a distinct id that the intents read
      // does not have to resolve for the DTO's `proposal.outcome` to be null.
      .mockReturnValueOnce(selectChain([]))
      // The ONE batched hostname read (no session, so this is the only other
      // query the route makes).
      .mockReturnValueOnce(selectChain(
        [{ id: DEVICE_ID, hostname: 'WKS-042', displayName: 'Front desk' }],
        (predicate) => { hostnameWhere = predicate; },
      ));

    const res = await buildApp().request(`/ai-agents/runs/${RUN_ID}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    const parsed = runDetailResponseSchema.parse(body);

    // Three selects total: the run row, intents, and ONE batched device read
    // for BOTH findings — never a lookup per finding.
    expect(selectMock).toHaveBeenCalledTimes(3);
    // Review round 1, IMPORTANT 1: the hostname read is pinned to the RUN's
    // own org, not just the caller's accessible set — `sweepDeviceIds` come
    // out of MODEL-AUTHORED outcome jsonb, so a partner-scoped caller must
    // not be able to have a sibling org's hostname rendered inside this run.
    // Asserting the bound params (not the `org_id` column name) is what makes
    // this non-vacuous: binding some OTHER org's id would still print
    // `org_id` in the SQL text.
    const hostnameParams = sqlParams(hostnameWhere);
    expect(hostnameParams).toContain(ORG_ID);
    expect(hostnameParams).toContain(DEVICE_ID);
    expect(hostnameParams).toContain(OTHER_DEVICE_ID);
    expect(parsed.data.sweep).toEqual({
      scheduleId: '88888888-8888-4888-8888-888888888888',
      occurrenceKey: '2026-08-29T06:00:00Z',
      actSummary: null,
      kinds: ['service_down'],
      summary: 'One service is down on two machines.',
      evidenceTruncated: true,
      findings: [
        {
          kind: 'service_down', severity: 'critical', deviceId: DEVICE_ID,
          deviceHostname: 'WKS-042', deviceDisplayName: 'Front desk', title: 'Spooler is stopped', detail: 'Stopped for 3 days.',
          evidence: { state: 'stopped' },
          proposal: {
            tool: 'manage_services', action: 'restart', disposition: 'intent_created',
            reason: null, intentId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
            // No matching row came back from the (empty) intents read, so
            // the live outcome is unknown — never inferred from disposition.
            outcome: null, cohort: null, stoppedBy: null,
          },
        },
        {
          kind: 'service_down', severity: 'high', deviceId: OTHER_DEVICE_ID,
          // Not in the batched read's result (deleted, or RLS-invisible) —
          // the finding still projects, with a null hostname.
          deviceHostname: null, deviceDisplayName: null, title: 'W32Time is stopped', detail: 'Stopped for 1 day.',
          evidence: { state: 'stopped' }, proposal: null,
        },
      ],
    });

    const json = JSON.stringify(body);
    for (const forbidden of AI_AGENT_RUN_LEAK_TRIPWIRE_KEYS) {
      expect(json).not.toContain(`"${forbidden}"`);
    }
    expect(json).not.toContain('proposedAction');
    expect(json).not.toContain('DoNotLeakSpooler');
  });

  // #4189 bug fix: the model omitted `finding.deviceId` while
  // `proposedAction.deviceId` correctly named an evidence device — the
  // batched hostname read must resolve THAT device (via `sweepProposals`,
  // not just `sweepFindings`), or the finding renders a null hostname even
  // though `projectSweep` now falls back to the proposal's device.
  /**
   * Phase 2 wave P2-3 (weekly org narrative), Task A7 — the artifact read.
   *
   * `report_runs` has no `org_id` of its own, so the tenancy pin lives on the
   * join to `reports`. Asserting the BOUND params (not just that `org_id`
   * appears in the SQL) is what makes this non-vacuous: binding some other
   * org's id would still print the column name.
   */
  it('reads the linked narrative artifact through an org-pinned join and projects only its scalars', async () => {
    const NARRATIVE_SCHEDULE_ID = '88888888-8888-4888-8888-888888888888';
    const REPORT_ID = '77777777-7777-4777-8777-777777777777';
    const REPORT_RUN_ID = '66666666-6666-4666-8666-666666666666';
    let artifactWhere: unknown;
    selectMock
      .mockReturnValueOnce(selectChain([runRow({
        sessionId: null,
        intentIds: [],
        deviceId: null,
        deviceHostname: null,
        triggerKind: 'schedule',
        scheduleId: NARRATIVE_SCHEDULE_ID,
        triggerRef: { scheduleId: NARRATIVE_SCHEDULE_ID, occurrenceKey: '2026-08-31T07:00:00+02:00' },
        reportRunId: REPORT_RUN_ID,
        outcome: {
          executedActions: [], proposedActions: [], deniedActions: [], toolExecutionCount: 0,
          narrative: {
            version: 1,
            headline: 'A quiet week.',
            sections: [{ key: 'overview', title: 'Overview', bullets: ['Nothing needed a person.'] }],
            markdown: '# A quiet week.',
          },
          narrativeReport: { reportId: REPORT_ID, reportRunId: REPORT_RUN_ID },
        },
      })]))
      .mockReturnValueOnce(selectChain([])) // intents (now unconditional; none minted)
      .mockReturnValueOnce(selectChain(
        [{
          reportRunId: REPORT_RUN_ID,
          reportId: REPORT_ID,
          periodStart: '2026-08-24T07:00:00+02:00',
          periodEnd: '2026-08-31T07:00:00+02:00',
          contextTruncated: true,
        }],
        (predicate) => { artifactWhere = predicate; },
      ));

    const res = await buildApp().request(`/ai-agents/runs/${RUN_ID}`);
    expect(res.status).toBe(200);
    const parsed = runDetailResponseSchema.parse(await res.json());

    // Three selects: the run row, intents, and the artifact. No session and
    // no sweep findings, so nothing else is queried.
    expect(selectMock).toHaveBeenCalledTimes(3);
    const params = sqlParams(artifactWhere);
    expect(params).toContain(ORG_ID);
    expect(params).toContain(REPORT_RUN_ID);

    expect(parsed.data.reportRunId).toBe(REPORT_RUN_ID);
    expect(parsed.data.narrative).toEqual({
      headline: 'A quiet week.',
      sections: [{ key: 'overview', title: 'Overview', bullets: ['Nothing needed a person.'] }],
      reportRunId: REPORT_RUN_ID,
      reportId: REPORT_ID,
      downloadPath: `/api/reports/runs/${REPORT_RUN_ID}/download`,
      periodStart: '2026-08-24T07:00:00+02:00',
      periodEnd: '2026-08-31T07:00:00+02:00',
      contextTruncated: true,
    });
  });

  it('skips the artifact read entirely for a run that links none', async () => {
    selectMock
      .mockReturnValueOnce(selectChain([runRow({ sessionId: null, intentIds: [] })]))
      .mockReturnValueOnce(selectChain([])); // intents (now unconditional; none minted)

    const res = await buildApp().request(`/ai-agents/runs/${RUN_ID}`);

    expect(res.status).toBe(200);
    expect(selectMock).toHaveBeenCalledTimes(2);
    const parsed = runDetailResponseSchema.parse(await res.json());
    expect(parsed.data.narrative).toBeNull();
    expect(parsed.data.reportRunId).toBeNull();
    expect(parsed.data.narrativeDelivery).toBeNull();
  });

  // #4248 W03 (Task 10, OD-7 B) — the skipped count is a small authority
  // oracle, acceptable only because it is COUNTS to someone who already holds
  // ai_agents:read on the run, and because the alternative (a permanently
  // invisible failure) is worse. Never who.
  it('reports the narrative delivery outcome in separate buckets, as counts only', async () => {
    const REPORT_ID = '77777777-7777-4777-8777-777777777777';
    const REPORT_RUN_ID = '66666666-6666-4666-8666-666666666666';
    let summaryWhere: unknown;
    selectMock
      .mockReturnValueOnce(selectChain([runRow({
        sessionId: null,
        intentIds: [],
        deviceId: null,
        deviceHostname: null,
        triggerKind: 'schedule',
        profile: 'narrative',
        reportRunId: REPORT_RUN_ID,
        outcome: {
          executedActions: [], proposedActions: [], deniedActions: [], toolExecutionCount: 0,
          narrative: { version: 1, headline: 'A quiet week.', sections: [], markdown: '# A quiet week.' },
          narrativeReport: { reportId: REPORT_ID, reportRunId: REPORT_RUN_ID },
        },
      })]))
      .mockReturnValueOnce(selectChain([])) // intents (now unconditional; none minted)
      .mockReturnValueOnce(selectChain([{
        reportRunId: REPORT_RUN_ID, reportId: REPORT_ID, periodStart: null, periodEnd: null, contextTruncated: false,
      }]))
      // The delivery summary: 4 rows — sent, sent, failed, pending.
      .mockReturnValueOnce(selectChain(
        [{ total: 4, sent: 2, failed: 1, unknown: 0, pending: 1 }],
        (predicate) => { summaryWhere = predicate; },
      ));

    const res = await buildApp().request(`/ai-agents/runs/${RUN_ID}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    const parsed = runDetailResponseSchema.parse(body);

    expect(selectMock).toHaveBeenCalledTimes(4);
    expect(sqlParams(summaryWhere)).toContain(REPORT_RUN_ID);
    // Terminal `refused` and not-yet-delivered `pending` stay SEPARATE: they
    // have different causes and different remedies, and folding them under one
    // "skipped (insufficient authority)" label misdiagnoses both.
    expect(parsed.data.narrativeDelivery).toEqual({
      total: 4, sent: 2, refused: 1, pending: 1, unknown: 0, recipientsUnresolved: false,
    });
    expect(JSON.stringify(body)).not.toMatch(/recipient_user_id|recipientUserId|@/);
  });

  it('flags a failed recipient lookup, so zero delivery rows is not mistaken for zero recipients', async () => {
    const REPORT_ID = '77777777-7777-4777-8777-777777777777';
    const REPORT_RUN_ID = '66666666-6666-4666-8666-666666666666';
    selectMock
      .mockReturnValueOnce(selectChain([runRow({
        sessionId: null, intentIds: [], deviceId: null, deviceHostname: null,
        triggerKind: 'schedule', profile: 'narrative', reportRunId: REPORT_RUN_ID,
        outcome: {
          executedActions: [], proposedActions: [], deniedActions: [], toolExecutionCount: 0,
          narrative: { version: 1, headline: 'A quiet week.', sections: [], markdown: '# A quiet week.' },
          narrativeReport: { reportId: REPORT_ID, reportRunId: REPORT_RUN_ID },
          narrativeRecipientsUnresolved: true,
        },
      })]))
      .mockReturnValueOnce(selectChain([])) // intents (now unconditional; none minted)
      .mockReturnValueOnce(selectChain([{
        reportRunId: REPORT_RUN_ID, reportId: REPORT_ID, periodStart: null, periodEnd: null, contextTruncated: false,
      }]))
      .mockReturnValueOnce(selectChain([{ total: 0, sent: 0, failed: 0, unknown: 0, pending: 0 }]));

    const res = await buildApp().request(`/ai-agents/runs/${RUN_ID}`);
    expect(res.status).toBe(200);
    const parsed = runDetailResponseSchema.parse(await res.json());

    expect(parsed.data.narrativeDelivery).toEqual({
      total: 0, sent: 0, refused: 0, pending: 0, unknown: 0, recipientsUnresolved: true,
    });
  });

  it('is null for a narrative run whose artifact is not visible, without querying deliveries', async () => {
    const REPORT_RUN_ID = '66666666-6666-4666-8666-666666666666';
    selectMock
      .mockReturnValueOnce(selectChain([runRow({
        sessionId: null, intentIds: [], deviceId: null, deviceHostname: null,
        triggerKind: 'schedule', profile: 'narrative', reportRunId: REPORT_RUN_ID,
        outcome: { executedActions: [], proposedActions: [], deniedActions: [], toolExecutionCount: 0 },
      })]))
      .mockReturnValueOnce(selectChain([])) // intents (now unconditional; none minted)
      .mockReturnValueOnce(selectChain([])); // artifact read finds nothing

    const res = await buildApp().request(`/ai-agents/runs/${RUN_ID}`);
    expect(res.status).toBe(200);
    expect(selectMock).toHaveBeenCalledTimes(3);
    const parsed = runDetailResponseSchema.parse(await res.json());
    expect(parsed.data.narrativeDelivery).toBeNull();
  });

  /**
   * Fleet Designer W01 (#5651), Task 9 — the design artifact read. Direct
   * sibling of the narrative artifact test above: same org-pinned join
   * shape, different projection (`fleetDesignArtifactProjection`), and
   * gated on `run.profile === 'design'` rather than firing for every run
   * that merely links a `report_runs` row (a design run's linked artifact
   * carries `summary.fleetDesign`, not `summary.narrative`).
   */
  it('reads the linked fleet design artifact through an org-pinned join and projects downloadPath', async () => {
    const DESIGN_SCHEDULE_ID = '88888888-8888-4888-8888-888888888888';
    const REPORT_ID = '77777777-7777-4777-8777-777777777777';
    const REPORT_RUN_ID = '66666666-6666-4666-8666-666666666666';
    let artifactWhere: unknown;
    selectMock
      .mockReturnValueOnce(selectChain([runRow({
        sessionId: null,
        intentIds: [],
        deviceId: null,
        deviceHostname: null,
        triggerKind: 'schedule',
        profile: 'design',
        scheduleId: DESIGN_SCHEDULE_ID,
        triggerRef: { scheduleId: DESIGN_SCHEDULE_ID, occurrenceKey: '2026-09-12T07:00:00Z', kind: 'design' },
        reportRunId: REPORT_RUN_ID,
        outcome: {
          fleetDesign: {
            schemaVersion: 1,
            generatedAt: '2026-09-12T07:00:00.000Z',
            markdown: '# Fleet Design',
            thresholds: { confidence: 0.6, precursors: {} },
            sections: {
              found: { summary: [], findings: [] },
              functions: [{ functionKey: 'file_server', deviceIds: ['dev-1'], confidence: 0.9, evidence: [] }],
              monitoring: [],
              retired: [],
              automation: [],
              legacy: [],
              baseline: { notes: [], numbers: { alertsPer100EndpointsPerMonth: null, ticketsPerMonth: null, precursors: [] } },
              unsure: { lowConfidenceFunctions: [], unreachableDevices: [], needsHuman: [], roleCorrections: [] },
            },
          },
          fleetDesignReport: { reportId: REPORT_ID, reportRunId: REPORT_RUN_ID },
        },
      })]))
      .mockReturnValueOnce(selectChain([])) // intents (now unconditional; none minted)
      // The existing (narrative) artifact query still fires unconditionally
      // on `reportRunId` alone (see the sibling "skips" test below) — it
      // finds nothing for a design run's projection.
      .mockReturnValueOnce(selectChain([]))
      .mockReturnValueOnce(selectChain(
        [{
          reportRunId: REPORT_RUN_ID,
          reportId: REPORT_ID,
          generatedAt: '2026-09-12T07:00:00.000Z',
          evidenceTruncated: false,
        }],
        (predicate) => { artifactWhere = predicate; },
      ));

    const res = await buildApp().request(`/ai-agents/runs/${RUN_ID}`);
    expect(res.status).toBe(200);
    const parsed = runDetailResponseSchema.parse(await res.json());

    // Four selects: the run row, intents, the (empty) narrative-projection
    // query and the fleet design artifact. No session and no sweep findings,
    // so nothing else is queried.
    expect(selectMock).toHaveBeenCalledTimes(4);
    const params = sqlParams(artifactWhere);
    expect(params).toContain(ORG_ID);
    expect(params).toContain(REPORT_RUN_ID);

    expect(parsed.data.reportRunId).toBe(REPORT_RUN_ID);
    expect(parsed.data.fleetDesign).toMatchObject({
      reportRunId: REPORT_RUN_ID,
      reportId: REPORT_ID,
      downloadPath: `/api/reports/runs/${REPORT_RUN_ID}/download`,
      functionCount: 1,
      evidenceTruncated: false,
    });
  });

  it('skips the fleet design artifact read for a non-design run, even with a reportRunId set', async () => {
    const REPORT_RUN_ID = '66666666-6666-4666-8666-666666666666';
    selectMock
      .mockReturnValueOnce(selectChain([runRow({
        sessionId: null,
        intentIds: [],
        reportRunId: REPORT_RUN_ID,
        outcome: {
          executedActions: [], proposedActions: [], deniedActions: [], toolExecutionCount: 0,
        },
      })]))
      .mockReturnValueOnce(selectChain([])) // intents (now unconditional; none minted)
      // The existing (narrative) artifact query still fires — reportRunId
      // alone gates it — but it finds nothing for this row's projection.
      .mockReturnValueOnce(selectChain([]));

    const res = await buildApp().request(`/ai-agents/runs/${RUN_ID}`);
    expect(res.status).toBe(200);
    expect(selectMock).toHaveBeenCalledTimes(3);
    const parsed = runDetailResponseSchema.parse(await res.json());
    expect(parsed.data.fleetDesign).toBeNull();
  });

  it('resolves a finding\'s hostname from its proposal device when the finding omitted deviceId', async () => {
    let hostnameWhere: unknown;
    selectMock
      .mockReturnValueOnce(selectChain([runRow({
        sessionId: null,
        intentIds: [],
        deviceId: null,
        deviceHostname: null,
        triggerKind: 'schedule',
        scheduleId: '88888888-8888-4888-8888-888888888888',
        triggerRef: {
          scheduleId: '88888888-8888-4888-8888-888888888888',
          sweepKinds: ['service_down'],
        },
        outcome: {
          executedActions: [], proposedActions: [], deniedActions: [], toolExecutionCount: 0,
          sweepFindings: {
            summary: 'One service is down.',
            findings: [{
              kind: 'service_down', severity: 'critical',
              // deviceId intentionally omitted — only the proposal names it.
              title: 'Spooler is stopped', detail: 'Stopped for 3 days.',
              evidence: { state: 'stopped' },
              proposedAction: {
                tool: 'manage_services', action: 'restart',
                deviceId: DEVICE_ID, serviceName: 'Spooler',
              },
            }],
          },
          sweepProposals: [{
            findingIndex: 0, tool: 'manage_services', action: 'restart',
            deviceId: DEVICE_ID, disposition: 'intent_created',
            intentId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          }],
          sweepEvidenceTruncated: false,
        },
      })]))
      .mockReturnValueOnce(selectChain([])) // intents (now unconditional; none minted)
      .mockReturnValueOnce(selectChain(
        [{ id: DEVICE_ID, hostname: 'WKS-042' }],
        (predicate) => { hostnameWhere = predicate; },
      ));

    const res = await buildApp().request(`/ai-agents/runs/${RUN_ID}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    const parsed = runDetailResponseSchema.parse(body);

    const hostnameParams = sqlParams(hostnameWhere);
    expect(hostnameParams).toContain(DEVICE_ID);
    expect(parsed.data.sweep?.findings[0]).toMatchObject({
      deviceId: DEVICE_ID,
      deviceHostname: 'WKS-042',
    });
  });

  // #4442 W05 — the ledger read is still conditional on `run.sessionId`, but
  // the intents read is now UNCONDITIONAL (it reads by
  // `requesting_agent_run_id`, not the pending-only `run.intentIds`): even a
  // run that minted no intents still issues the query, it just comes back
  // empty. `run.intentIds` being empty no longer has any bearing on whether
  // that second query runs.
  it('skips the ledger query but still issues the (now unconditional) intents query when the run has no session', async () => {
    selectMock
      .mockReturnValueOnce(selectChain([runRow({ sessionId: null, intentIds: [] })]))
      .mockReturnValueOnce(selectChain([])); // intents — unconditional, comes back empty

    const res = await buildApp().request(`/ai-agents/runs/${RUN_ID}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.ledger).toEqual([]);
    expect(body.data.intents).toEqual([]);
    // Run row + intents — no third db.select for the ledger (sessionId null).
    expect(selectMock).toHaveBeenCalledTimes(2);
  });

  // Review fix (#3828): ai_agents is dual-ownership (#2135) — a partner-wide
  // agent's row is RLS-invisible to an org-scoped caller even though the run
  // it produced (plain org-scoped) stays visible. Before this fix the route
  // innerJoin'd ai_agents, so this case 404'd instead of returning the run.
  it('returns the run (not 404) when its agent row is RLS-invisible, with agentName/agentKind null', async () => {
    selectMock
      .mockReturnValueOnce(selectChain([
        runRow({ sessionId: null, intentIds: [], agentName: null, agentKind: null }),
      ]))
      .mockReturnValueOnce(selectChain([])); // intents (now unconditional; none minted)

    const res = await buildApp().request(`/ai-agents/runs/${RUN_ID}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    const parsed = runDetailResponseSchema.parse(body);
    expect(parsed.data.id).toBe(RUN_ID);
    expect(parsed.data.agentName).toBeNull();
    expect(parsed.data.agentKind).toBeNull();
  });

  // Review round 1, fix round 1 (IMPORTANT 1) — carry-in C's new
  // `superseded_concurrently` suggestionReason (alertVerdicts.ts's 23505
  // race handling) must round-trip through `GET /runs/:runId` without
  // tripping the strict wire schema. `projectAlertVerdict` is the REAL
  // implementation here (importOriginal, see this file's own mock comment
  // above `alertVerdicts`), so this exercises the actual projection, not a
  // stub — the schema parse below is the assertion that matters.
  // Execution plane W05 (#5716, spec §5.8).
  it('returns the run artifacts newest first and the workspace transcript for an analysis run', async () => {
    selectMock.mockReturnValueOnce(selectChain([
      runRow({ profile: 'analysis', sessionId: null, intentIds: [] }),
    ]));
    // #4442 W05 — the intents read is unconditional (keyed on
    // requesting_agent_run_id, not the pending-only run.intentIds); this run
    // minted none, so it comes back empty. It runs BEFORE the two
    // execution-plane reads below.
    selectMock.mockReturnValueOnce(selectChain([]));
    // Both new reads are gated on the `analysis` profile, and they run in this
    // order: artifacts, then the workspace row.
    const artifactRow = {
      id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', orgId: ORG_ID, runId: RUN_ID, sessionId: null,
      kind: 'output', name: 'failed-logons.csv', contentType: 'text/csv', bytes: 40_112,
      sha256: 'f'.repeat(64), headPreview: 'user,when\n', tailPreview: '\n',
      sourceDeviceId: null, createdByTool: 'workspace_collect',
      expiresAt: new Date('2026-10-13T00:00:00Z'), createdAt: new Date('2026-09-13T10:03:00Z'),
      // Present on the ROW and required to be absent from the RESPONSE —
      // `toArtifactDto` is what keeps it inside the API, and this suite mocks
      // that projection (its own coverage is artifactService.test.ts), so the
      // mock below is what enforces the omission here.
      blobKey: 'eu/2026/09/aaaa',
    };
    selectMock.mockReturnValueOnce(selectChain([artifactRow]));
    toArtifactDtoMock.mockImplementation((record: typeof artifactRow) => ({
      id: record.id,
      runId: record.runId,
      sessionId: record.sessionId,
      kind: record.kind,
      name: record.name,
      contentType: record.contentType,
      bytes: record.bytes,
      sha256: record.sha256,
      headPreview: record.headPreview,
      tailPreview: record.tailPreview,
      sourceDeviceId: record.sourceDeviceId,
      createdByTool: record.createdByTool,
      expiresAt: record.expiresAt.toISOString(),
      createdAt: record.createdAt.toISOString(),
      downloadPath: `/api/v1/ai/artifacts/${record.id}`,
    }));
    selectMock.mockReturnValueOnce(selectChain([
      {
        backend: 'vercel', region: 'eu', status: 'destroyed', bootstrapHash: 'sha256:abc', runtimeImage: 'analysis@sha256:abc',
        createdAt: new Date('2026-09-13T10:00:00Z'), readyAt: new Date('2026-09-13T10:00:04Z'),
        destroyedAt: new Date('2026-09-13T10:03:00Z'),
        cpuMs: 41_000, wallMs: 176_000, memAllocatedMb: 2048,
        stagedBytes: 1_048_576, artifactBytes: 40_112, stepCount: 1,
        steps: [{
          ordinal: 1, language: 'python', scriptArtifactHandle: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          exitCode: 0, timedOut: false, durationMs: 1820, stdoutArtifactHandle: null,
        }],
      },
    ]));
    // W06 — the chain read (analysis only). This run is in no chain.
    selectMock.mockReturnValueOnce(selectChain([]));

    const res = await buildApp().request(`/ai-agents/runs/${RUN_ID}`);
    expect(res.status).toBe(200);
    const raw = await res.text();
    const parsed = runDetailResponseSchema.parse(JSON.parse(raw));

    expect(parsed.data.artifacts).toHaveLength(1);
    expect(parsed.data.artifacts[0]!.name).toBe('failed-logons.csv');
    expect(parsed.data.artifacts[0]!.downloadPath)
      .toBe('/api/v1/ai/artifacts/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    expect(parsed.data.workspace?.steps[0]!.language).toBe('python');
    expect(parsed.data.workspace?.runtimeImage).toBe('analysis@sha256:abc');
    expect(parsed.data.computeCents).toBe(0);
    // The blob key never leaves the API — asserted on the RAW body, because the
    // strict schema above would have thrown on an extra key but says nothing
    // about a value smuggled into an existing string field.
    expect(raw).not.toContain('blobKey');
    expect(raw).not.toContain('blob_key');
    expect(raw).not.toContain('eu/2026/09/aaaa');
  });

  it('skips both execution-plane reads entirely for a non-analysis run', async () => {
    // Every run outside the `analysis` profile is guaranteed to have neither a
    // workspace nor artifacts, so the route must not spend two queries proving
    // it — and the DTO must still carry the empty answers, never `undefined`.
    selectMock
      .mockReturnValueOnce(selectChain([
        runRow({ profile: 'triage', sessionId: null, intentIds: [], triggerKind: 'manual' }),
      ]))
      .mockReturnValueOnce(selectChain([])); // intents (now unconditional, #4442 W05; none minted)

    const res = await buildApp().request(`/ai-agents/runs/${RUN_ID}`);
    expect(res.status).toBe(200);
    // Run row + the unconditional intents read — and NOTHING for artifacts or
    // the workspace (profile !== 'analysis'), ledger (sessionId null) or
    // drafts (triggerKind !== 'ticket').
    expect(selectMock).toHaveBeenCalledTimes(2);
    const parsed = runDetailResponseSchema.parse(await res.json());
    expect(parsed.data.artifacts).toEqual([]);
    expect(parsed.data.workspace).toBeNull();
  });

  // #4442 W05 × execution plane W05 (#5919) — the two waves' run-detail
  // reads compose: a sweep-profile act run reads its intents by
  // requesting_agent_run_id (surfacing an intent that auto-executed and so
  // fell out of the pending-only run.intentIds) AND skips both
  // execution-plane reads, because a sweep run can never own a workspace.
  it('reads decided intents for a sweep run while still skipping both execution-plane reads', async () => {
    const SWEEP_INTENT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    let intentWhere: unknown;
    selectMock
      .mockReturnValueOnce(selectChain([runRow({
        profile: 'sweep',
        sessionId: null,
        intentIds: [],
        deviceId: null,
        deviceHostname: null,
        triggerKind: 'schedule',
        scheduleId: '88888888-8888-4888-8888-888888888888',
        triggerRef: {
          scheduleId: '88888888-8888-4888-8888-888888888888',
          occurrenceKey: '2026-08-29T06:00:00Z',
          sweepKinds: ['service_down'],
        },
        outcome: {
          executedActions: [], proposedActions: [], deniedActions: [], toolExecutionCount: 0,
          sweepFindings: {
            summary: 'One service is down.',
            findings: [{
              kind: 'service_down', severity: 'critical', deviceId: DEVICE_ID,
              title: 'Spooler is stopped', detail: 'Stopped for 3 days.',
              evidence: { state: 'stopped' },
              proposedAction: {
                tool: 'manage_services', action: 'restart',
                deviceId: DEVICE_ID, serviceName: 'Spooler',
              },
            }],
          },
          sweepProposals: [{
            findingIndex: 0, tool: 'manage_services', action: 'restart',
            deviceId: DEVICE_ID, disposition: 'intent_created',
            intentId: SWEEP_INTENT_ID, cohort: true, stoppedBy: null,
          }],
        },
      })]))
      .mockReturnValueOnce(selectChain(
        [{
          id: SWEEP_INTENT_ID, status: 'completed', actionName: 'manage_services:restart',
          approvalScope: 'supervised', decidedVia: 'policy',
        }],
        (predicate) => { intentWhere = predicate; },
      )) // intents — by run id, so the completed one is still reported
      .mockReturnValueOnce(selectChain([{ id: DEVICE_ID, hostname: 'WKS-042' }])); // sweep hostnames

    const res = await buildApp().request(`/ai-agents/runs/${RUN_ID}`);
    expect(res.status).toBe(200);
    const parsed = runDetailResponseSchema.parse(await res.json());

    // Run row, intents, sweep hostnames — no artifacts, no workspace.
    expect(selectMock).toHaveBeenCalledTimes(3);
    expect(sqlParams(intentWhere)).toContain(RUN_ID);
    expect(parsed.data.intents).toEqual([{
      id: SWEEP_INTENT_ID, status: 'completed', actionName: 'manage_services:restart',
      approvalScope: 'supervised', decidedVia: 'policy', actionLabel: null, approvalRequestId: null, riskSummary: null,
    }]);
    expect(parsed.data.artifacts).toEqual([]);
    expect(parsed.data.workspace).toBeNull();
    expect(parsed.data.sweep!.actSummary).toEqual({
      devicesActed: 1, devicesProposed: 1, stoppedBy: null,
    });
  });

  it('round-trips alertVerdict.suggestedAction.reason: superseded_concurrently through the strict wire schema', async () => {
    selectMock
      .mockReturnValueOnce(selectChain([
        runRow({
          sessionId: null,
          intentIds: [],
          outcome: {
            findings: [],
            executedActions: [],
            proposedActions: [],
            deniedActions: [],
            toolExecutionCount: 0,
            runVerdict: 'partial',
            alertVerdict: {
              classification: 'actionable',
              confidence: 0.9,
              rationale: 'Another run already recorded a verdict for this alert.',
              suggestedAction: { tool: 'manage_alerts', action: 'resolve', alertId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc' },
            },
            alertVerdictIntent: { disposition: 'not_created', reason: 'superseded_concurrently' },
          },
        }),
      ]))
      .mockReturnValueOnce(selectChain([])); // intents (now unconditional; none minted)

    const res = await buildApp().request(`/ai-agents/runs/${RUN_ID}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    const parsed = runDetailResponseSchema.parse(body);
    expect(parsed.data.alertVerdict?.suggestedAction?.disposition).toBe('not_created');
    expect(parsed.data.alertVerdict?.suggestedAction?.reason).toBe('superseded_concurrently');
  });
});

// Wisp analysis sessions W06 — the run page and the chat run card read the
// chain and the frozen scope from this DTO.
describe('GET /ai-agents/runs/:runId — analysis chain (W06)', () => {
  const ROOT = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const chainRow = (o: Record<string, unknown>) => ({
    id: ROOT, continuedFromRunId: null, chainDepth: 0,
    status: 'completed', costCents: 30, computeCents: 5, goal: 'export inventory',
    queuedAt: new Date('2026-11-13T10:00:00Z'), ...o,
  });

  function mockAnalysisReads(
    run: Record<string, unknown>,
    chainRows: unknown[],
    onChainWhere?: (p: unknown) => void,
    onChainLimit?: (n: number) => void,
  ) {
    selectMock.mockReturnValueOnce(selectChain([runRow({ profile: 'analysis', sessionId: null, intentIds: [], ...run })]));
    selectMock.mockReturnValueOnce(selectChain([])); // intents
    selectMock.mockReturnValueOnce(selectChain([])); // artifacts
    selectMock.mockReturnValueOnce(selectChain([])); // workspace
    selectMock.mockReturnValueOnce(selectChain(chainRows, onChainWhere, onChainLimit)); // chain
  }

  it('keys the chain read on the root for a continuation and pins it to the run org', async () => {
    let where: unknown;
    let limit: number | undefined;
    mockAnalysisReads(
      { continuedFromRunId: ROOT, chainRootRunId: ROOT, chainDepth: 1, triggerRef: { goal: 'count by OS' } },
      [chainRow({}), chainRow({ id: RUN_ID, continuedFromRunId: ROOT, chainDepth: 1 })],
      (p) => { where = p; },
      (n) => { limit = n; },
    );
    const res = await buildApp().request(`/ai-agents/runs/${RUN_ID}`);
    expect(res.status).toBe(200);
    const body = runDetailResponseSchema.parse(await res.json());
    expect(sqlParams(where)).toEqual(expect.arrayContaining([ORG_ID, ROOT]));
    expect(sqlParams(where)).not.toContain(RUN_ID);
    expect(limit).toBe(AI_AGENT_RUN_CHAIN_MAX_STEPS);
    expect(body.data.chain!.map((s) => s.step)).toEqual([1, 2]);
    expect(body.data.chain![0]!.costCents).toBe(35);
    expect(body.data).toMatchObject({
      chainDepth: 1, chainRootRunId: ROOT, continuedFromRunId: ROOT, analysisGoal: 'count by OS',
    });
  });

  it('discovers the chain of a root run (no lineage of its own) by its own id', async () => {
    let where: unknown;
    mockAnalysisReads(
      { chainRootRunId: null, chainDepth: 0 },
      [chainRow({ id: RUN_ID }), chainRow({ id: ROOT, continuedFromRunId: RUN_ID, chainDepth: 1 })],
      (p) => { where = p; },
    );
    const body = runDetailResponseSchema.parse(await (await buildApp().request(`/ai-agents/runs/${RUN_ID}`)).json());
    expect(sqlParams(where)).toEqual(expect.arrayContaining([ORG_ID, RUN_ID]));
    expect(body.data.chain).toHaveLength(2);
    expect(body.data.chainDepth).toBe(0);
  });

  it('applies the caller site ceiling to the chain read', async () => {
    let where: unknown;
    mockAnalysisReads({}, [], (p) => { where = p; });
    const res = await buildApp(false, { allowedSiteIds: [SITE_ID] }).request(`/ai-agents/runs/${RUN_ID}`);
    expect(res.status).toBe(200);
    expect(sqlParams(where)).toContain(SITE_ID);
  });

  it('returns a null chain for an unchained analysis run', async () => {
    mockAnalysisReads({}, [chainRow({ id: RUN_ID })]);
    const body = runDetailResponseSchema.parse(await (await buildApp().request(`/ai-agents/runs/${RUN_ID}`)).json());
    expect(body.data.chain).toBeNull();
  });

  it('names the site for a site-scope run through an org-pinned sites read', async () => {
    let siteWhere: unknown;
    mockAnalysisReads({
      stagedInputs: {
        handles: [], deviceIds: ['d1'], region: 'us',
        scope: { kind: 'site', siteId: SITE_ID, deviceCount: 1 },
      },
    }, []);
    selectMock.mockReturnValueOnce(selectChain([{ name: 'Main office' }], (p) => { siteWhere = p; }));
    const body = runDetailResponseSchema.parse(await (await buildApp().request(`/ai-agents/runs/${RUN_ID}`)).json());
    expect(sqlParams(siteWhere)).toEqual(expect.arrayContaining([SITE_ID, ORG_ID]));
    expect(body.data.analysisScope).toEqual({ kind: 'site', siteId: SITE_ID, siteName: 'Main office', deviceCount: 1 });
  });

  it('makes no site read for an org-scope run and reports the frozen device count', async () => {
    mockAnalysisReads({
      stagedInputs: {
        handles: [], deviceIds: ['d1', 'd2'], region: 'us',
        scope: { kind: 'org', siteId: null, deviceCount: 412 },
      },
    }, []);
    const body = runDetailResponseSchema.parse(await (await buildApp().request(`/ai-agents/runs/${RUN_ID}`)).json());
    expect(selectMock).toHaveBeenCalledTimes(5);
    expect(body.data.analysisScope).toEqual({ kind: 'org', siteId: null, siteName: null, deviceCount: 412 });
  });
});

// Phase 2 wave P2-1 (alert verdicts), Task 8.
describe('POST /ai-agents/verdicts/:verdictId/feedback', () => {
  const VERDICT_ID = '88888888-8888-4888-8888-888888888888';

  it('records feedback, audits it, and returns { ok: true }', async () => {
    const res = await buildApp().request(`/ai-agents/verdicts/${VERDICT_ID}/feedback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ feedback: 'up' }),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(recordVerdictFeedbackMock).toHaveBeenCalledWith(
      expect.objectContaining({ user: expect.objectContaining({ id: USER_ID }) }),
      VERDICT_ID,
      'up',
    );
    // Carry-in B — every successful write is audited.
    expect(writeRouteAuditMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        orgId: ORG_ID,
        action: 'ai_agent.verdict_feedback',
        resourceType: 'ai_alert_verdict',
        resourceId: VERDICT_ID,
        details: { feedback: 'up' },
        result: 'success',
      }),
    );
  });

  it('is gated on ai_agents:read (not ai_agents:write)', async () => {
    hasPermMock.mockReturnValue(false);
    const res = await buildApp().request(`/ai-agents/verdicts/${VERDICT_ID}/feedback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ feedback: 'up' }),
    });
    expect(res.status).toBe(403);
    expect(recordVerdictFeedbackMock).not.toHaveBeenCalled();
  });

  it('rejects a non-uuid verdict id without touching the service', async () => {
    const res = await buildApp().request('/ai-agents/verdicts/not-a-uuid/feedback', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ feedback: 'up' }),
    });
    expect(res.status).toBe(404);
    expect(recordVerdictFeedbackMock).not.toHaveBeenCalled();
  });

  it('rejects an invalid feedback value', async () => {
    const res = await buildApp().request(`/ai-agents/verdicts/${VERDICT_ID}/feedback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ feedback: 'sideways' }),
    });
    expect(res.status).toBe(400);
    expect(recordVerdictFeedbackMock).not.toHaveBeenCalled();
  });

  it('returns 404 when no verdict row matched (not found, or RLS-denied cross-org)', async () => {
    recordVerdictFeedbackMock.mockResolvedValue({ status: 'not_found' });
    const res = await buildApp().request(`/ai-agents/verdicts/${VERDICT_ID}/feedback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ feedback: 'down' }),
    });
    expect(res.status).toBe(404);
    expect(writeRouteAuditMock).not.toHaveBeenCalled();
  });

  // Carry-in B (PR-A review) — a caller must not silently overwrite ANOTHER
  // user's already-recorded feedback.
  it('returns 409 (and does not audit) when the row already carries another user\'s feedback', async () => {
    recordVerdictFeedbackMock.mockResolvedValue({ status: 'conflict', orgId: ORG_ID });
    const res = await buildApp().request(`/ai-agents/verdicts/${VERDICT_ID}/feedback`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ feedback: 'down' }),
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Feedback already recorded by another user' });
    expect(writeRouteAuditMock).not.toHaveBeenCalled();
  });
});

describe('GET /ai-agents/runs (org-wide keyset list, #3828)', () => {
  it('pushes the site ceiling into the keyset query before limit and cursor selection', async () => {
    let where: unknown;
    let limit: number | undefined;
    selectMock.mockReturnValueOnce(selectChain([], (predicate) => { where = predicate; }, (value) => { limit = value; }));

    const res = await buildApp(false, { allowedSiteIds: [SITE_ID] })
      .request('/ai-agents/runs?limit=1');

    expect(res.status).toBe(200);
    expect(sqlParams(where)).toContain(SITE_ID);
    expect(limit).toBe(2);
    expect(await res.json()).toEqual({ data: [], nextCursor: null });
  });

  it('is gated on ai_agents:read', async () => {
    hasPermMock.mockReturnValue(false);
    const res = await buildApp().request('/ai-agents/runs');
    expect(res.status).toBe(403);
    expect(selectMock).not.toHaveBeenCalled();
  });

  it('returns a page with no nextCursor when fewer rows than the limit come back', async () => {
    selectMock.mockReturnValueOnce(selectChain([
      {
        id: RUN_ID, agentId: AGENT_ID, agentName: 'Triage', orgId: ORG_ID, orgName: 'Acme Corp',
        deviceId: DEVICE_ID,
        status: 'completed', triggerKind: 'manual', profile: 'full', runVerdict: 'remediated',
        queuedAt: new Date('2026-08-28T10:00:00.000Z'),
        queuedAtRaw: '2026-08-28T10:00:00.000000Z',
        finishedAt: new Date('2026-08-28T10:00:30.000Z'),
        costCents: 12,
      },
    ]));

    const res = await buildApp().request('/ai-agents/runs');
    expect(res.status).toBe(200);
    const body = await res.json();
    const parsed = runListResponseSchema.parse(body);
    expect(parsed.data).toHaveLength(1);
    expect(parsed.nextCursor).toBeNull();
    expect(parsed.data[0]).toMatchObject({
      id: RUN_ID, agentName: 'Triage', orgId: ORG_ID, orgName: 'Acme Corp', runVerdict: 'remediated',
    });
  });

  it('returns when a run started, and null for one still in the queue', async () => {
    const row = {
      agentId: AGENT_ID, agentName: 'Triage', orgId: ORG_ID, orgName: 'Acme Corp', deviceId: null,
      triggerKind: 'manual', profile: 'full', runVerdict: null, finishedAt: null, costCents: 0,
      queuedAt: new Date('2026-08-28T10:00:00.000Z'),
      queuedAtRaw: '2026-08-28T10:00:00.000000Z',
    };
    selectMock.mockReturnValueOnce(selectChain([
      { ...row, id: RUN_ID, status: 'running', startedAt: new Date('2026-08-28T10:04:00.000Z') },
      { ...row, id: 'cccccccc-cccc-4ccc-8ccc-000000000002', status: 'queued', startedAt: null },
    ]));

    const res = await buildApp().request('/ai-agents/runs');
    const parsed = runListResponseSchema.parse(await res.json());
    expect(parsed.data.map((run) => run.startedAt)).toEqual(['2026-08-28T10:04:00.000Z', null]);
    expect(Object.keys(selectMock.mock.calls[0]![0])).toContain('startedAt');
  });

  it('returns a nextCursor and trims the peeked row when a full extra page comes back', async () => {
    const makeRow = (i: number) => ({
      id: `cccccccc-cccc-4ccc-8ccc-${String(i).padStart(12, '0')}`,
      agentId: AGENT_ID, agentName: 'Triage', orgId: ORG_ID, orgName: 'Acme Corp', deviceId: null,
      status: 'completed', triggerKind: 'schedule', profile: 'full', runVerdict: null,
      queuedAt: new Date(Date.UTC(2026, 7, 28, 10, 0, i)),
      queuedAtRaw: `2026-08-28T10:00:${String(i).padStart(2, '0')}.000000Z`,
      finishedAt: null, costCents: 0,
    });
    // Default limit is 25 — return 26 rows to trigger the peek.
    const rows = Array.from({ length: 26 }, (_, i) => makeRow(i));
    selectMock.mockReturnValueOnce(selectChain(rows));

    const res = await buildApp().request('/ai-agents/runs');
    expect(res.status).toBe(200);
    const body = await res.json();
    const parsed = runListResponseSchema.parse(body);
    expect(parsed.data).toHaveLength(25);
    expect(parsed.nextCursor).not.toBeNull();
  });

  // Review fix (#3828): built from the row's `queuedAtRaw` microsecond text,
  // never `queuedAt.toISOString()` — a JS Date truncates to milliseconds,
  // which would silently drop same-millisecond siblings from the next page.
  it('seeds nextCursor from the peeked row\'s queuedAtRaw, not the millisecond-truncated queuedAt Date', async () => {
    const microPrecise = '2026-08-28T10:00:00.123456Z';
    const makeRow = (i: number) => ({
      id: `dddddddd-dddd-4ddd-8ddd-${String(i).padStart(12, '0')}`,
      agentId: AGENT_ID, agentName: 'Triage', orgId: ORG_ID, orgName: 'Acme Corp', deviceId: null,
      status: 'completed', triggerKind: 'schedule', profile: 'full', runVerdict: null,
      // Every row shares the same millisecond-truncated Date — the last
      // (limit+1-th, trimmed) row's true value differs only in microseconds.
      queuedAt: new Date('2026-08-28T10:00:00.123Z'),
      // limit is 25, so pageRows is indices 0..24 and index 24 is `last` —
      // the seed for nextCursor. Index 25 is the peeked/trimmed row.
      queuedAtRaw: i === 24 ? microPrecise : '2026-08-28T10:00:00.123999Z',
      finishedAt: null, costCents: 0,
    });
    const rows = Array.from({ length: 26 }, (_, i) => makeRow(i));
    selectMock.mockReturnValueOnce(selectChain(rows));

    const res = await buildApp().request('/ai-agents/runs');
    const body = await res.json();
    const parsed = runListResponseSchema.parse(body);
    expect(parsed.nextCursor).not.toBeNull();

    const decoded = JSON.parse(Buffer.from(parsed.nextCursor as string, 'base64url').toString('utf8'));
    expect(decoded.q).toBe(microPrecise);
  });

  // Review fix (#3828): ai_agents is dual-ownership (#2135) — a partner-wide
  // agent's row is RLS-invisible to an org-scoped caller even though the run
  // it produced (plain org-scoped) stays visible. The route left-joins
  // ai_agents so the run survives; agentName comes back null instead.
  it('includes a run whose agent row is RLS-invisible (partner-wide agent), with agentName null', async () => {
    selectMock.mockReturnValueOnce(selectChain([
      {
        id: RUN_ID, agentId: AGENT_ID, agentName: null, orgId: ORG_ID, orgName: 'Acme Corp',
        deviceId: DEVICE_ID,
        status: 'completed', triggerKind: 'schedule', profile: 'full', runVerdict: 'remediated',
        queuedAt: new Date('2026-08-28T10:00:00.000Z'),
        queuedAtRaw: '2026-08-28T10:00:00.000000Z',
        finishedAt: new Date('2026-08-28T10:00:30.000Z'),
        costCents: 12,
      },
    ]));

    const res = await buildApp().request('/ai-agents/runs');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toHaveLength(1);
    expect(body.data[0].id).toBe(RUN_ID);
    expect(body.data[0].agentName).toBeNull();
  });

  // Review fix (#3828): `?orgId=` is what `fetchWithAuth` auto-injects when
  // the org switcher has one org selected (apps/web/src/stores/auth.ts) —
  // before this fix the query schema silently stripped it and selecting an
  // org never narrowed the fleet-wide list.
  it('rejects an orgId the caller cannot access, before touching the database', async () => {
    const app = new Hono();
    app.use('*', async (c, next) => {
      c.set('auth', {
        scope: 'organization', orgId: ORG_ID, partnerId: null, accessibleOrgIds: [ORG_ID],
        user: { id: USER_ID, email: 'tech@example.com', name: 'Tech' },
        canAccessOrg: (id: string) => id === ORG_ID,
        orgCondition: () => undefined,
      } as never);
      await next();
    });
    app.route('/ai-agents', aiAgentsRoutes);

    const res = await app.request(`/ai-agents/runs?orgId=${OTHER_ORG_ID}`);
    expect(res.status).toBe(403);
    expect(selectMock).not.toHaveBeenCalled();
  });

  it('applies an accessible orgId filter and returns its rows', async () => {
    selectMock.mockReturnValueOnce(selectChain([
      {
        id: RUN_ID, agentId: AGENT_ID, agentName: 'Triage', orgId: ORG_ID, orgName: 'Acme Corp',
        deviceId: DEVICE_ID,
        status: 'completed', triggerKind: 'manual', profile: 'full', runVerdict: 'remediated',
        queuedAt: new Date('2026-08-28T10:00:00.000Z'),
        queuedAtRaw: '2026-08-28T10:00:00.000000Z',
        finishedAt: new Date('2026-08-28T10:00:30.000Z'),
        costCents: 12,
      },
    ]));

    const res = await buildApp().request(`/ai-agents/runs?orgId=${ORG_ID}`);
    expect(res.status).toBe(200);
    const body = await res.json();
    const parsed = runListResponseSchema.parse(body);
    expect(parsed.data).toHaveLength(1);
    expect(parsed.data[0]).toMatchObject({ id: RUN_ID, orgId: ORG_ID, orgName: 'Acme Corp' });
  });

  it('rejects a malformed orgId', async () => {
    const res = await buildApp().request('/ai-agents/runs?orgId=not-a-uuid');
    expect(res.status).toBe(400);
    expect(selectMock).not.toHaveBeenCalled();
  });

  it('rejects a malformed cursor with 400 before touching the database', async () => {
    const res = await buildApp().request('/ai-agents/runs?cursor=not-valid-base64url!!!');
    expect(res.status).toBe(400);
    expect(selectMock).not.toHaveBeenCalled();
  });

  it('rejects a limit above the 50 ceiling', async () => {
    const res = await buildApp().request('/ai-agents/runs?limit=51');
    expect(res.status).toBe(400);
    expect(selectMock).not.toHaveBeenCalled();
  });

  it('rejects an unrecognized status filter', async () => {
    const res = await buildApp().request('/ai-agents/runs?status=bogus_status');
    expect(res.status).toBe(400);
    expect(selectMock).not.toHaveBeenCalled();
  });

  describe('filters', () => {
    it.each([
      ['triggerKind=alert,carrier_pigeon', 'triggerKind'],
      ['triggerKind=', 'triggerKind'],
      ['verdict=great', 'verdict'],
      ['deviceId=not-a-uuid', 'deviceId'],
      ['queuedFrom=yesterday', 'queuedFrom'],
      // Postgres takes neither the year 0 nor an offset of 16 hours or more.
      ['queuedFrom=0000-01-01T00:00:00Z', 'queuedFrom'],
      ['queuedTo=2026-08-01T00:00:00%2B23:00', 'queuedTo'],
      ['queuedTo=2026-08-01', 'queuedTo'],
      ['queuedFrom=2026-08-02T00:00:00Z&queuedTo=2026-08-01T00:00:00Z', 'queuedTo'],
      ['counted=alertsJudged&fromDay=2026-08-01&toDay=2026-08-02', 'counted'],
      ['counted=ticketsTriaged', 'fromDay'],
      ['counted=ticketsTriaged&fromDay=2026-08-01', 'toDay'],
      ['counted=ticketsTriaged&fromDay=2026-02-30&toDay=2026-03-01', 'fromDay'],
      ['counted=ticketsTriaged&fromDay=2026-08-02&toDay=2026-08-01', 'toDay'],
      // 93 days, both ends included.
      ['counted=ticketsTriaged&fromDay=2026-01-01&toDay=2026-04-03', 'toDay'],
      ['fromDay=2026-08-01&toDay=2026-08-02', 'counted'],
    ])('refuses ?%s with a 400 that names %s', async (query, parameter) => {
      const res = await buildApp().request(`/ai-agents/runs?${query}`);
      expect(res.status).toBe(400);
      expect((await res.json() as { error: string }).error).toContain(parameter);
      expect(selectMock).not.toHaveBeenCalled();
    });

    it('takes 92 days for a counter', async () => {
      selectMock.mockReturnValueOnce(selectChain([]));
      const res = await buildApp().request(
        '/ai-agents/runs?counted=ticketsTriaged&fromDay=2026-01-01&toDay=2026-04-02',
      );
      expect(res.status).toBe(200);
    });

    it('adds every filter to the access conditions, never in their place', async () => {
      let where: unknown;
      selectMock.mockReturnValueOnce(selectChain([], (predicate) => { where = predicate; }));

      const res = await buildApp(false, {
        allowedSiteIds: [SITE_ID],
        ...buildOrgAccessClosures([ORG_ID]),
      }).request(
        `/ai-agents/runs?triggerKind=alert,ticket&verdict=partial,none&deviceId=${DEVICE_ID}`
        + '&queuedFrom=2026-08-01T00:00:00Z&queuedTo=2026-08-03T02:00:00%2B02:00'
        + '&counted=narrativesDelivered&fromDay=2026-07-01&toDay=2026-07-31',
      );

      expect(res.status).toBe(200);
      const query = dialect.sqlToQuery(where as SQL);
      expect(query.params).toEqual(expect.arrayContaining([
        ORG_ID, SITE_ID, 'alert', 'ticket', 'partial', DEVICE_ID,
        '2026-08-01T00:00:00Z', '2026-08-03T02:00:00+02:00', '2026-07-01', '2026-07-31',
      ]));
      // The first conditions are the ones of access.
      expect(query.params.indexOf(ORG_ID)).toBe(0);
      expect(query.params.indexOf(SITE_ID)).toBe(1);
      // Everything on the top level is joined by AND.
      expect(query.sql.replace(/\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)/g, '()')).not.toMatch(/\bor\b/i);
    });

    it('still refuses an organization the caller cannot open when a filter is given', async () => {
      const res = await buildApp(false, buildOrgAccessClosures([ORG_ID]))
        .request(`/ai-agents/runs?orgId=${OTHER_ORG_ID}&deviceId=${DEVICE_ID}&verdict=none`);
      expect(res.status).toBe(403);
      expect(selectMock).not.toHaveBeenCalled();
    });

    it('asks the same question as before when no filter is given', async () => {
      let where: unknown;
      selectMock.mockReturnValueOnce(selectChain([], (predicate) => { where = predicate; }));
      expect((await buildApp().request('/ai-agents/runs')).status).toBe(200);
      expect(where).toBeUndefined();
    });
  });

  it('never carries an outcome/trace payload on the list item, even though runVerdict is derived from the outcome column', async () => {
    selectMock.mockReturnValueOnce(selectChain([
      {
        id: RUN_ID, agentId: AGENT_ID, agentName: 'Triage', orgId: ORG_ID, orgName: 'Acme Corp',
        deviceId: DEVICE_ID,
        status: 'completed', triggerKind: 'manual', profile: 'full', runVerdict: 'remediated',
        queuedAt: new Date('2026-08-28T10:00:00.000Z'),
        finishedAt: new Date('2026-08-28T10:00:30.000Z'),
        costCents: 12,
      },
    ]));
    const res = await buildApp().request('/ai-agents/runs');
    const body = await res.json();
    expect(body.data[0]).not.toHaveProperty('trace');
    expect(body.data[0]).not.toHaveProperty('outcome');
    expect(body.data[0]).not.toHaveProperty('ledger');
  });

  // UI critique follow-up: `runVerdict` alone understates a run — a sweep
  // that found problems and was allowed to execute none of them still rolls
  // up `no_action`. The DETAIL page already overrides its verdict badge with
  // "N findings to review"; these two fields are what let the LIST do the
  // same. Both are derived by the shared helper (runFindings.ts), whose own
  // suite pins the rule (denied entries excluded) and the SQL that counts it.
  describe('findingsToReview + summaryExcerpt (verdict-understates-the-run)', () => {
    const listRow = (overrides: Record<string, unknown> = {}) => ({
      id: RUN_ID, agentId: AGENT_ID, agentName: 'Sweeper', orgId: ORG_ID, orgName: 'Acme Corp',
      deviceId: null,
      status: 'completed', triggerKind: 'schedule', profile: 'sweep', runVerdict: 'no_action',
      // What `findingsToReviewSql` computes IN POSTGRES for this row.
      findingsToReview: 6,
      summary: 'Six hosts are low on disk. Details follow.',
      queuedAt: new Date('2026-09-02T10:00:00.000Z'),
      queuedAtRaw: '2026-09-02T10:00:00.000000Z',
      finishedAt: new Date('2026-09-02T10:00:30.000Z'),
      costCents: 3,
      ...overrides,
    });

    it('carries the Postgres-computed findings count beside a no_action verdict', async () => {
      selectMock.mockReturnValueOnce(selectChain([listRow()]));

      const res = await buildApp().request('/ai-agents/runs');
      expect(res.status).toBe(200);
      const parsed = runListResponseSchema.parse(await res.json());
      expect(parsed.data[0]).toMatchObject({ runVerdict: 'no_action', findingsToReview: 6 });
    });

    it('counts the outcome inside Postgres — the SQL names both counted json paths and neither excluded one', async () => {
      let projection: Record<string, unknown> | undefined;
      selectMock.mockImplementationOnce((cols: Record<string, unknown>) => {
        projection = cols;
        return selectChain([listRow()]);
      });

      await buildApp().request('/ai-agents/runs');

      // The count must be a SQL expression, not a selected `outcome` column:
      // a list route shipping up to 50 model-authored findings per row to
      // count them in JS is exactly what this projection exists to prevent.
      expect(projection).toBeDefined();
      expect(projection).not.toHaveProperty('outcome');
      const compiled = dialect.sqlToQuery(
        (projection as Record<string, SQL>).findingsToReview!,
      ).sql;
      expect(compiled).toContain("->'sweepFindings'->'findings'");
      expect(compiled).toContain("->'proposedActions'");
      expect(compiled).not.toContain('deniedActions');
    });

    it('excerpts the first sentence of the summary with markdown emphasis stripped', async () => {
      selectMock.mockReturnValueOnce(selectChain([
        listRow({ summary: '**Six** hosts are low on disk. Details follow.' }),
      ]));

      const res = await buildApp().request('/ai-agents/runs');
      const parsed = runListResponseSchema.parse(await res.json());
      expect(parsed.data[0]!.summaryExcerpt).toBe('Six hosts are low on disk.');
    });

    it('truncates a long first sentence to the shared cap with an ellipsis', async () => {
      selectMock.mockReturnValueOnce(selectChain([
        listRow({ summary: `${'headroom '.repeat(40)}gone.` }),
      ]));

      const res = await buildApp().request('/ai-agents/runs');
      const parsed = runListResponseSchema.parse(await res.json());
      const excerpt = parsed.data[0]!.summaryExcerpt as string;
      expect(excerpt.length).toBeLessThanOrEqual(AI_AGENT_RUN_SUMMARY_EXCERPT_MAX_CHARS);
      expect(excerpt).toMatch(/…$/);
    });

    it('reports a null excerpt for a run with no summary yet', async () => {
      selectMock.mockReturnValueOnce(selectChain([listRow({ summary: null })]));

      const res = await buildApp().request('/ai-agents/runs');
      const parsed = runListResponseSchema.parse(await res.json());
      expect(parsed.data[0]!.summaryExcerpt).toBeNull();
    });

    it('never puts the full summary on the list item — only the excerpt', async () => {
      selectMock.mockReturnValueOnce(selectChain([listRow()]));

      const res = await buildApp().request('/ai-agents/runs');
      const body = await res.json();
      expect(body.data[0]).not.toHaveProperty('summary');
      expect(body.data[0].summaryExcerpt).toBe('Six hosts are low on disk.');
    });
  });
});

describe('mapError — act-mode activation prerequisites (Task 6, #3826)', () => {
  it('maps ActPrerequisitesNotMetError to a 422 naming exactly what is missing', async () => {
    const jsonMock = vi.fn((body: unknown, status: number) => ({ body, status }));
    const ctx = { json: jsonMock } as unknown as Parameters<typeof mapError>[0];

    mapError(ctx, new ActPrerequisitesNotMetError(['recipient', 'act_eligible_tool']));

    expect(jsonMock).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 'act_prerequisites_not_met',
        missing: ['recipient', 'act_eligible_tool'],
      }),
      422,
    );
  });
});

// ---------------------------------------------------------------------------
// Wave 6 PR 2 (#3828) — per-org circuit breaker read + MFA reset routes
// ---------------------------------------------------------------------------

function circuitSnapshot(overrides: Record<string, unknown> = {}) {
  return {
    orgId: ORG_ID,
    agentId: AGENT_ID,
    state: 'closed',
    consecutiveFailures: 0,
    openedAt: null,
    openedReason: null,
    lastRunId: null,
    lastTransitionAt: null,
    resetBy: null,
    resetAt: null,
    ...overrides,
  };
}

describe('GET /ai-agents/:id/circuit', () => {
  beforeEach(() => {
    getCircuitStateMock.mockResolvedValue(circuitSnapshot());
    resolveEffectiveAgentMock.mockResolvedValue({
      effective: { limits: { maxConsecutiveFailures: 4 } },
    });
  });

  it('is gated on ai_agents:read', async () => {
    hasPermMock.mockReturnValue(false);
    const res = await buildApp().request(`/ai-agents/${AGENT_ID}/circuit`);
    expect(res.status).toBe(403);
    expect(getCircuitStateMock).not.toHaveBeenCalled();
  });

  it('returns a uniform 404 for a foreign-tenant/unknown agent', async () => {
    getAgentMock.mockResolvedValue(null);
    const res = await buildApp().request(`/ai-agents/${AGENT_ID}/circuit`);
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Agent not found' });
    expect(getCircuitStateMock).not.toHaveBeenCalled();
  });

  it('returns the state merged with the currently-effective threshold', async () => {
    const res = await buildApp().request(`/ai-agents/${AGENT_ID}/circuit`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { ...circuitSnapshot(), maxConsecutiveFailures: 4 } });
    expect(getCircuitStateMock).toHaveBeenCalledWith(ORG_ID, AGENT_ID);
  });

  it('falls back to the shared default threshold when no effective policy resolves', async () => {
    resolveEffectiveAgentMock.mockResolvedValue(null);
    const res = await buildApp().request(`/ai-agents/${AGENT_ID}/circuit`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { maxConsecutiveFailures: number } };
    expect(body.data.maxConsecutiveFailures).toBe(AI_AGENT_LIMIT_DEFAULTS.maxConsecutiveFailures);
  });

  it("rejects an org-scoped caller's mismatched orgId query param", async () => {
    const res = await buildApp().request(`/ai-agents/${AGENT_ID}/circuit?orgId=${OTHER_ORG_ID}`);
    expect(res.status).toBe(403);
    expect(getCircuitStateMock).not.toHaveBeenCalled();
  });
});

describe('POST /ai-agents/:id/circuit/reset', () => {
  function resetReq(app: Hono, body: unknown = { reason: 'confirmed false positive' }) {
    return app.request(`/ai-agents/${AGENT_ID}/circuit/reset`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  beforeEach(() => {
    resetCircuitMock.mockResolvedValue(circuitSnapshot({
      resetBy: USER_ID, resetAt: '2026-08-28T00:00:00.000Z',
    }));
  });

  it('requires the ai_agents:write permission', async () => {
    hasPermMock.mockImplementation((resource: string, action: string) => (
      resource !== 'ai_agents' || action !== 'write'
    ));
    const res = await resetReq(buildApp());
    expect(res.status).toBe(403);
    expect(resetCircuitMock).not.toHaveBeenCalled();
  });

  it('requires MFA', async () => {
    mfaOkMock.mockReturnValue(false);
    const res = await resetReq(buildApp());
    expect(res.status).toBe(403);
    expect(resetCircuitMock).not.toHaveBeenCalled();
  });

  it('returns a uniform 404 for a foreign-tenant/unknown agent', async () => {
    getAgentMock.mockResolvedValue(null);
    const res = await resetReq(buildApp());
    expect(res.status).toBe(404);
    expect(resetCircuitMock).not.toHaveBeenCalled();
  });

  it('rejects a reason under 3 characters before touching the service', async () => {
    const res = await resetReq(buildApp(), { reason: 'no' });
    expect(res.status).toBe(400);
    expect(resetCircuitMock).not.toHaveBeenCalled();
  });

  // #12347 Strix round 2. A circuit is keyed (org, agent) and an open one
  // stops that agent on EVERY site in the org, so clearing it is an org-wide
  // governance write: a caller carrying a site or exact-device ceiling is
  // refused exactly as `assertAgentWriteAllowed` refuses every other agent
  // write (403 + the shared ceiling message), before any state changes.
  it.each([
    ['a site-restricted caller', { allowedSiteIds: [SITE_ID] }],
    ['a caller restricted to zero sites', { allowedSiteIds: [] }],
    ['an exact-device-restricted caller', { allowedDeviceIds: [DEVICE_ID] }],
  ])('refuses %s (403) without resetting or auditing', async (_label, overrides) => {
    const res = await resetReq(buildApp(false, overrides));

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: SITE_CEILING_WRITE_DENIED_MESSAGE });
    expect(resetCircuitMock).not.toHaveBeenCalled();
    expect(writeRouteAuditMock).not.toHaveBeenCalled();
  });

  it('refuses an automation principal (an agent cannot re-arm itself)', async () => {
    const res = await resetReq(buildApp(false, { principal: { kind: 'ai_agent', id: AGENT_ID } }));

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'AI agents cannot manage agents' });
    expect(resetCircuitMock).not.toHaveBeenCalled();
    expect(writeRouteAuditMock).not.toHaveBeenCalled();
  });

  // The "All organizations" path: a partner-scope caller resets the circuit's
  // own org. The org-owner shape (`partnerId: null`) is what keeps this a
  // plain org write — no partner-wide right, no one-owner refusal.
  it('lets a partner-scope caller reset the circuit of an org it reaches', async () => {
    const res = await resetReq(
      buildApp(false, {
        scope: 'partner',
        partnerId: PARTNER_ID,
        orgId: null,
        accessibleOrgIds: [ORG_ID],
        canAccessOrg: (orgId: string) => orgId === ORG_ID,
      }),
      { orgId: ORG_ID, reason: 'gateway is back' },
    );

    expect(res.status).toBe(200);
    expect(resetCircuitMock).toHaveBeenCalledWith(ORG_ID, AGENT_ID, USER_ID);
    expect(writeRouteAuditMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ orgId: ORG_ID, action: 'ai_agent.circuit_reset' }),
    );
  });

  // The write is authorized against the CIRCUIT's owner (the org), not the
  // agent row's: an unrestricted org admin may still reset their own org's
  // circuit on a partner-wide baseline agent without partner-wide rights —
  // the same org-owner shape scheduleService uses for an org override.
  it('lets an unrestricted org caller reset its org circuit on a partner-wide agent', async () => {
    getAgentMock.mockResolvedValue(agent({ orgId: null, partnerId: PARTNER_ID }));

    const res = await resetReq(buildApp());

    expect(res.status).toBe(200);
    expect(resetCircuitMock).toHaveBeenCalledWith(ORG_ID, AGENT_ID, USER_ID);
  });

  it('resets the circuit and audits the human actor + reason', async () => {
    const res = await resetReq(buildApp(), { reason: 'confirmed false positive, patch was unrelated' });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      data: circuitSnapshot({ resetBy: USER_ID, resetAt: '2026-08-28T00:00:00.000Z' }),
    });
    expect(resetCircuitMock).toHaveBeenCalledWith(ORG_ID, AGENT_ID, USER_ID);
    expect(writeRouteAuditMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        orgId: ORG_ID,
        action: 'ai_agent.circuit_reset',
        resourceType: 'ai_agent',
        resourceId: AGENT_ID,
        result: 'success',
        details: expect.objectContaining({ reason: 'confirmed false positive, patch was unrelated' }),
      }),
    );
  });
});

// Final-review fix (#4189, item 8). The 409 mapping used to read `err.code`
// off the TOP-LEVEL error, which every Drizzle-issued insert defeats:
// DrizzleQueryError's own `.code` is undefined and the real SQLSTATE lives on
// `.cause`. The create race therefore surfaced as an unactionable 500 in
// exactly the situation the mapping exists for. It is also now pinned to the
// two `ai_agents` kind indexes — an unrelated 23505 from some other statement
// in the same handler must not be reported as "an agent of this kind already
// exists".
describe('mapError — agent-kind unique violation (#4189)', () => {
  const pgErr = (constraint: string) =>
    Object.assign(new Error(`duplicate key value violates unique constraint "${constraint}"`), {
      code: '23505',
      constraint_name: constraint,
    });
  const drizzleWrap = (cause: unknown) =>
    Object.assign(new Error('Failed query: insert into "ai_agents" ...'), { cause });

  const ctxWith = (jsonMock: ReturnType<typeof vi.fn>) =>
    ({ json: jsonMock }) as unknown as Parameters<typeof mapError>[0];

  it('maps a DrizzleQueryError-WRAPPED 23505 on either kind index to 409', async () => {
    for (const constraint of ['ai_agents_partner_kind_uq', 'ai_agents_org_kind_uq']) {
      const jsonMock = vi.fn((body: unknown, status: number) => ({ body, status }));

      mapError(ctxWith(jsonMock), drizzleWrap(pgErr(constraint)));

      expect(jsonMock).toHaveBeenCalledWith(
        { error: 'An agent of this kind already exists', code: 'agent_kind_exists' },
        409,
      );
    }
  });

  it('still maps an UNWRAPPED 23505 (the pre-Drizzle shape) to 409', async () => {
    const jsonMock = vi.fn((body: unknown, status: number) => ({ body, status }));

    mapError(ctxWith(jsonMock), pgErr('ai_agents_org_kind_uq'));

    expect(jsonMock).toHaveBeenCalledWith(expect.objectContaining({ code: 'agent_kind_exists' }), 409);
  });

  it('rethrows a 23505 from an UNRELATED constraint rather than claiming a kind conflict', async () => {
    // Unwrapped on purpose: this is the shape the old top-level `err.code`
    // check DID catch, and mis-reported as an agent-kind conflict.
    for (const err of [
      pgErr('ai_agent_runs_org_dedupe_key_uq'),
      drizzleWrap(pgErr('ai_agent_runs_org_dedupe_key_uq')),
    ]) {
      const jsonMock = vi.fn((body: unknown, status: number) => ({ body, status }));

      expect(() => mapError(ctxWith(jsonMock), err)).toThrow();
      expect(jsonMock).not.toHaveBeenCalled();
    }
  });
});

describe('mapError — script authorization rejection (#5065, #5089 review)', () => {
  it('maps InvalidScriptIdsError to a 422 carrying code + rejected[] so agentErrors.ts can render each id', async () => {
    const jsonMock = vi.fn((body: unknown, status: number) => ({ body, status }));
    const ctx = { json: jsonMock } as unknown as Parameters<typeof mapError>[0];
    const rejected = [{ id: '3c1f5c8e-2b1d-4c5e-9a1b-2f3d4e5f6a7b', reason: 'not_in_partner_baseline' as const }];

    mapError(ctx, new InvalidScriptIdsError(rejected));

    expect(jsonMock).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'invalid_script_ids', rejected }),
      422,
    );
  });
});

describe('mapError — supervisedActionKeys write-time rejection (wave 5 Part B, #3827)', () => {
  it('maps InvalidSupervisedActionKeysError to a 422 naming exactly which keys were rejected and why', async () => {
    const jsonMock = vi.fn((body: unknown, status: number) => ({ body, status }));
    const ctx = { json: jsonMock } as unknown as Parameters<typeof mapError>[0];
    const rejected = [{ key: 'bogus_key', reason: 'not registered in POLICY_DECIDABLE_TIER3' }];

    mapError(ctx, new InvalidSupervisedActionKeysError(rejected));

    expect(jsonMock).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 'invalid_supervised_action_keys',
        rejected,
      }),
      422,
    );
  });
});

/**
 * Regression for #4020. The create race is settled by the partial unique index,
 * and the insert that loses it is issued through Drizzle — which catches the
 * postgres-js `PostgresError` and rethrows a `DrizzleQueryError` whose own
 * `.code` is undefined, with the SQLSTATE on `.cause`. A flat fixture passes
 * whether or not the handler unwraps, so the wrapped shape is the one that
 * actually discriminates.
 */
describe('mapError — create-race unique violation (#4020)', () => {
  const callMapError = (err: unknown) => {
    const jsonMock = vi.fn((body: unknown, status: number) => ({ body, status }));
    const ctx = { json: jsonMock } as unknown as Parameters<typeof mapError>[0];
    let threw: unknown;
    try {
      mapError(ctx, err);
    } catch (e) {
      threw = e;
    }
    return { jsonMock, threw };
  };

  const CONFLICT = { error: 'An agent of this kind already exists', code: 'agent_kind_exists' };

  it('maps a flat postgres.js 23505 to 409', () => {
    const { jsonMock } = callMapError(
      Object.assign(
        new Error('duplicate key value violates unique constraint "ai_agents_org_kind_uq"'),
        { code: '23505', constraint_name: 'ai_agents_org_kind_uq' },
      ),
    );

    expect(jsonMock).toHaveBeenCalledWith(CONFLICT, 409);
  });

  it('maps a 23505 WRAPPED in a DrizzleQueryError to 409, not a 500', () => {
    // Faithful to Drizzle: own `.code` undefined, SQLSTATE on `.cause`.
    const cause = Object.assign(
      new Error('duplicate key value violates unique constraint "ai_agents_org_kind_uq"'),
      { code: '23505', constraint_name: 'ai_agents_org_kind_uq' },
    );
    const wrapped = Object.assign(new Error('Failed query: insert into "ai_agents" ...'), { cause });
    wrapped.name = 'DrizzleQueryError';

    const { jsonMock, threw } = callMapError(wrapped);

    expect(threw).toBeUndefined();
    expect(jsonMock).toHaveBeenCalledWith(CONFLICT, 409);
  });

  /**
   * The constraint scoping is itself a discriminating property, and needs a
   * fixture that can tell the difference. A 23505 from some OTHER unique index
   * does not mean "this kind is taken", so answering `agent_kind_exists` would
   * be a wrong-but-plausible 409 that nothing logs — strictly worse than the
   * 500 it would otherwise get, which is loud and reaches Sentry.
   */
  it('does not mislabel a 23505 from an unrelated constraint as agent_kind_exists', () => {
    const cause = Object.assign(
      new Error('duplicate key value violates unique constraint "some_other_table_uq"'),
      { code: '23505', constraint_name: 'some_other_table_uq' },
    );
    const wrapped = Object.assign(new Error('Failed query: insert into "some_other_table" ...'), { cause });
    wrapped.name = 'DrizzleQueryError';

    const { jsonMock, threw } = callMapError(wrapped);

    expect(threw).toBe(wrapped);
    expect(jsonMock).not.toHaveBeenCalled();
  });

  it('maps a wrapped 23505 on the PARTNER-wide index to 409 too', () => {
    const cause = Object.assign(
      new Error('duplicate key value violates unique constraint "ai_agents_partner_kind_uq"'),
      { code: '23505', constraint_name: 'ai_agents_partner_kind_uq' },
    );
    const wrapped = Object.assign(new Error('Failed query: insert into "ai_agents" ...'), { cause });
    wrapped.name = 'DrizzleQueryError';

    const { jsonMock, threw } = callMapError(wrapped);

    expect(threw).toBeUndefined();
    expect(jsonMock).toHaveBeenCalledWith(CONFLICT, 409);
  });

  it('rethrows a wrapped SQLSTATE that is not a unique violation', () => {
    const cause = Object.assign(new Error('null value in column violates not-null constraint'), { code: '23502' });
    const wrapped = Object.assign(new Error('Failed query: insert into "ai_agents" ...'), { cause });
    wrapped.name = 'DrizzleQueryError';

    const { jsonMock, threw } = callMapError(wrapped);

    expect(threw).toBe(wrapped);
    expect(jsonMock).not.toHaveBeenCalled();
  });
});

// Task 8 (#4193 A8) — GET /impact, POST /impact/rebuild, PUT/DELETE
// /impact/weights. Registered ahead of GET /:id (line 716) for the same
// reason as /effective, /policy-decidable-keys and /runs/:runId above it —
// a literal path segment must not fall into the `:id` param route.
describe('AI agents impact routes — registration order (#4193 A8)', () => {
  it('GET /ai-agents/impact resolves the impact handler, not GET /:id', async () => {
    const app = buildApp();

    const res = await app.request('/ai-agents/impact');

    expect(res.status).toBe(200);
    expect(loadImpactSummaryMock).toHaveBeenCalledTimes(1);
    expect(getAgentMock).not.toHaveBeenCalled();
  });

  it('GET /ai-agents/:id still resolves the agent handler for a literal uuid', async () => {
    // A fuller fixture than the shared `agent()` helper — mapRow (the GET
    // /:id wire mapper) reads createdAt/updatedAt directly, which the other
    // fixtures never exercise since every other test on this file mocks
    // getAgent as an authorization/visibility handle, not a rendered row.
    getAgentMock.mockResolvedValue({
      ...agent(),
      enabled: true,
      mode: 'supervised',
      toolAllowlist: [],
      protectedResources: [],
      limits: AI_AGENT_LIMIT_DEFAULTS,
      triggers: [],
      recipients: [],
      actAssets: {},
      instructions: null,
      cooldownSeconds: 0,
      disabledAt: null,
      createdAt: new Date('2026-08-01T00:00:00.000Z'),
      updatedAt: new Date('2026-08-01T00:00:00.000Z'),
    });
    const app = buildApp();

    const res = await app.request(`/ai-agents/${AGENT_ID}`);

    expect(res.status).toBe(200);
    expect(getAgentMock).toHaveBeenCalledWith(expect.anything(), AGENT_ID);
    expect(loadImpactSummaryMock).not.toHaveBeenCalled();
  });
});

describe('GET /ai-agents/impact', () => {
  it('defaults the window to 30 and passes orgId through as undefined', async () => {
    const app = buildApp();

    const res = await app.request('/ai-agents/impact');

    expect(res.status).toBe(200);
    expect(loadImpactSummaryMock).toHaveBeenCalledWith(
      expect.anything(),
      { window: 30, orgId: undefined },
    );
  });

  it('passes ?window=90 through to loadImpactSummary', async () => {
    const app = buildApp();

    const res = await app.request('/ai-agents/impact?window=90');

    expect(res.status).toBe(200);
    expect(loadImpactSummaryMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ window: 90 }),
    );
  });

  it('rejects an unsupported window', async () => {
    const app = buildApp();

    const res = await app.request('/ai-agents/impact?window=1');

    expect(res.status).toBe(400);
    expect(loadImpactSummaryMock).not.toHaveBeenCalled();
  });

  it('requires an orgId for a system-scoped caller', async () => {
    const app = buildApp(false, { scope: 'system', partnerId: null });

    const res = await app.request('/ai-agents/impact');

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'org_id_required',
      message: 'A system-scoped impact query must name one organization — one weight set belongs to one partner.',
    });
    expect(loadImpactSummaryMock).not.toHaveBeenCalled();
  });

  it('answers 200 for a system-scoped caller that names an accessible org', async () => {
    const app = buildApp(false, { scope: 'system', partnerId: null, canAccessOrg: () => true });

    const res = await app.request(`/ai-agents/impact?orgId=${OTHER_ORG_ID}`);

    expect(res.status).toBe(200);
    expect(loadImpactSummaryMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ orgId: OTHER_ORG_ID }),
    );
  });

  it('rejects an inaccessible orgId with 403', async () => {
    const app = buildApp(false, { canAccessOrg: () => false });

    const res = await app.request(`/ai-agents/impact?orgId=${OTHER_ORG_ID}`);

    expect(res.status).toBe(403);
    expect(loadImpactSummaryMock).not.toHaveBeenCalled();
  });
});

// W04 (#5761, refs #4182) — the MEASURED band's own endpoint. Registered beside
// GET /impact and ahead of GET /:id for the same reason: a literal path segment
// must not fall into the `:id` param route.
describe('GET /ai-agents/impact/measured', () => {
  it('returns the measured DTO for a partner-scope caller', async () => {
    const app = buildApp(false, { scope: 'partner', partnerId: PARTNER_ID });

    const res = await app.request('/ai-agents/impact/measured?window=30');

    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({ schemaVersion: 1, window: 30 });
    // 2nd arg is the resolved permission set. The requirePermission mock in this
    // file does not populate `c.get('permissions')`, so it arrives undefined
    // here -- which the service treats as "no time-entry authority" and omits
    // that arm, the fail-closed behaviour asserted in impactMeasured.test.ts.
    expect(loadMeasuredImpactMock).toHaveBeenCalledWith(
      expect.anything(),
      undefined,
      { window: 30, orgId: undefined },
    );
  });

  it('resolves the measured handler, not GET /:id', async () => {
    const app = buildApp();

    await app.request('/ai-agents/impact/measured?window=7');

    expect(loadMeasuredImpactMock).toHaveBeenCalledTimes(1);
    expect(getAgentMock).not.toHaveBeenCalled();
  });

  it('rejects an unsupported window', async () => {
    const app = buildApp();

    const res = await app.request('/ai-agents/impact/measured?window=180');

    expect(res.status).toBe(400);
    expect(loadMeasuredImpactMock).not.toHaveBeenCalled();
  });

  it('rejects a client-supplied through -- the server owns the last complete UTC day', async () => {
    const app = buildApp();

    const res = await app.request('/ai-agents/impact/measured?window=30&through=2026-01-01');

    expect(res.status).toBe(400);
    expect(loadMeasuredImpactMock).not.toHaveBeenCalled();
  });

  it('requires an orgId for a system-scoped caller, like /impact does', async () => {
    const app = buildApp(false, { scope: 'system', partnerId: null });

    const res = await app.request('/ai-agents/impact/measured?window=30');

    expect(res.status).toBe(400);
    expect(loadMeasuredImpactMock).not.toHaveBeenCalled();
  });

  it('rejects an inaccessible orgId with 403', async () => {
    const app = buildApp(false, { canAccessOrg: () => false });

    const res = await app.request(`/ai-agents/impact/measured?window=30&orgId=${OTHER_ORG_ID}`);

    expect(res.status).toBe(403);
    expect(loadMeasuredImpactMock).not.toHaveBeenCalled();
  });

  it('403s a caller without ai_agents:read', async () => {
    hasPermMock.mockImplementation((resource: string, action: string) => (
      !(resource === 'ai_agents' && action === 'read')
    ));
    const app = buildApp();

    const res = await app.request('/ai-agents/impact/measured?window=30');

    expect(res.status).toBe(403);
    expect(loadMeasuredImpactMock).not.toHaveBeenCalled();
  });
});

describe('GET /ai-agents/impact/helpdesk (W01, #12384)', () => {
  it('returns the helpdesk DTO and resolves this handler, not GET /:id', async () => {
    const app = buildApp(false, { scope: 'partner', partnerId: PARTNER_ID });
    const res = await app.request('/ai-agents/impact/helpdesk?window=30');
    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({ schemaVersion: 1, window: 30 });
    expect(loadHelpdeskImpactMock).toHaveBeenCalledWith(expect.anything(), { window: 30, orgId: undefined });
    expect(getAgentMock).not.toHaveBeenCalled();
  });

  it('400s a system caller with no orgId and 403s an inaccessible orgId', async () => {
    const system = await buildApp(false, { scope: 'system', partnerId: null }).request('/ai-agents/impact/helpdesk?window=30');
    expect(system.status).toBe(400);
    const denied = await buildApp(false, { canAccessOrg: () => false }).request(`/ai-agents/impact/helpdesk?window=30&orgId=${OTHER_ORG_ID}`);
    expect(denied.status).toBe(403);
    expect(loadHelpdeskImpactMock).not.toHaveBeenCalled();
  });

  it('rejects an extra query key and an unsupported window (strict schema)', async () => {
    const extra = await buildApp().request('/ai-agents/impact/helpdesk?window=30&through=2026-01-01');
    expect(extra.status).toBe(400);
    const badWindow = await buildApp().request('/ai-agents/impact/helpdesk?window=180');
    expect(badWindow.status).toBe(400);
    expect(loadHelpdeskImpactMock).not.toHaveBeenCalled();
  });

  it('403s a caller without ai_agents:read', async () => {
    hasPermMock.mockImplementation((resource: string, action: string) => (
      !(resource === 'ai_agents' && action === 'read')
    ));
    const res = await buildApp().request('/ai-agents/impact/helpdesk?window=30');
    expect(res.status).toBe(403);
    expect(loadHelpdeskImpactMock).not.toHaveBeenCalled();
  });
});

describe('GET /ai-agents/impact/spend (#16113)', () => {
  it('returns the spend DTO and resolves this handler, not GET /:id', async () => {
    const app = buildApp(false, { scope: 'partner', partnerId: PARTNER_ID });
    const res = await app.request('/ai-agents/impact/spend?window=30');
    expect(res.status).toBe(200);
    expect((await res.json()).data).toMatchObject({ schemaVersion: 1, window: 30 });
    expect(loadImpactSpendMock).toHaveBeenCalledWith(expect.anything(), { window: 30, orgId: undefined });
    expect(getAgentMock).not.toHaveBeenCalled();
  });

  it('400s a system caller with no orgId and 403s an inaccessible orgId', async () => {
    const system = await buildApp(false, { scope: 'system', partnerId: null }).request('/ai-agents/impact/spend?window=30');
    expect(system.status).toBe(400);
    const denied = await buildApp(false, { canAccessOrg: () => false }).request(`/ai-agents/impact/spend?window=30&orgId=${OTHER_ORG_ID}`);
    expect(denied.status).toBe(403);
    expect(loadImpactSpendMock).not.toHaveBeenCalled();
  });

  it('rejects an extra query key and an unsupported window (strict schema)', async () => {
    const extra = await buildApp().request('/ai-agents/impact/spend?window=30&through=2026-01-01');
    expect(extra.status).toBe(400);
    const badWindow = await buildApp().request('/ai-agents/impact/spend?window=180');
    expect(badWindow.status).toBe(400);
    expect(loadImpactSpendMock).not.toHaveBeenCalled();
  });

  it('403s a caller without ai_agents:read', async () => {
    hasPermMock.mockImplementation((resource: string, action: string) => (
      !(resource === 'ai_agents' && action === 'read')
    ));
    const res = await buildApp().request('/ai-agents/impact/spend?window=30');
    expect(res.status).toBe(403);
    expect(loadImpactSpendMock).not.toHaveBeenCalled();
  });
});

describe('POST /ai-agents/impact/rebuild', () => {
  it('answers 409 too_many_orgs when the accessible set exceeds the cap', async () => {
    const orgIds = Array.from({ length: AI_AGENT_IMPACT_REBUILD_MAX_ORGS + 1 }, (_, i) => `org-${i}`);
    const app = buildApp(false, { accessibleOrgIds: orgIds });

    const res = await app.request('/ai-agents/impact/rebuild', { method: 'POST' });

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error: 'too_many_orgs',
      limit: AI_AGENT_IMPACT_REBUILD_MAX_ORGS,
      count: orgIds.length,
    });
    expect(enqueueImpactRollupForOrgsMock).not.toHaveBeenCalled();
  });

  it('enqueues a 90-day rebuild ending at the last complete UTC day and audits it', async () => {
    const orgIds = [ORG_ID, OTHER_ORG_ID, 'third-org-id'];
    const app = buildApp(false, { accessibleOrgIds: orgIds });

    const res = await app.request('/ai-agents/impact/rebuild', { method: 'POST' });

    const through = lastCompleteUtcDay();
    const from = shiftUtcDay(through, -(AI_AGENT_IMPACT_REBUILD_DAYS - 1));

    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({ queued: 3, from, through });
    expect(enqueueImpactRollupForOrgsMock).toHaveBeenCalledWith(orgIds, from, through);
    expect(writeRouteAuditMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'ai_agent_impact.rebuild_requested',
        details: { orgCount: 3, from, through },
      }),
    );
  });

  it('rejects a rebuild request for an inaccessible org', async () => {
    const app = buildApp(false, { canAccessOrg: () => false });

    const res = await app.request(`/ai-agents/impact/rebuild?orgId=${OTHER_ORG_ID}`, { method: 'POST' });

    expect(res.status).toBe(403);
    expect(enqueueImpactRollupForOrgsMock).not.toHaveBeenCalled();
  });

  it('requires an orgId for a system-scoped caller with no accessible-org list', async () => {
    const app = buildApp(false, { scope: 'system', partnerId: null, accessibleOrgIds: null });

    const res = await app.request('/ai-agents/impact/rebuild', { method: 'POST' });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(expect.objectContaining({ error: 'org_id_required' }));
    expect(enqueueImpactRollupForOrgsMock).not.toHaveBeenCalled();
  });
});

describe('PUT /ai-agents/impact/weights', () => {
  const validBody = { fixExecuted: 1200 };

  it('denies a selected-access partner member', async () => {
    const app = buildApp(false, { scope: 'partner', partnerId: PARTNER_ID, partnerOrgAccess: 'selected' });

    const res = await app.request('/ai-agents/impact/weights', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(validBody),
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE });
    expect(saveImpactWeightsMock).not.toHaveBeenCalled();
  });

  it('denies an organization-scoped caller', async () => {
    const app = buildApp();

    const res = await app.request('/ai-agents/impact/weights', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(validBody),
    });

    expect(res.status).toBe(403);
    expect(saveImpactWeightsMock).not.toHaveBeenCalled();
  });

  it('accepts a full-partner-admin write and audits before/after', async () => {
    const app = buildApp(false, { scope: 'partner', partnerId: PARTNER_ID, partnerOrgAccess: 'all' });

    const res = await app.request('/ai-agents/impact/weights', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(validBody),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      data: { effective: { ...DEFAULT_IMPACT_WEIGHTS, fixExecuted: 1200 }, overrides: { fixExecuted: 1200 } },
    });
    expect(saveImpactWeightsMock).toHaveBeenCalledWith(expect.anything(), PARTNER_ID, validBody);
    expect(writeRouteAuditMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        orgId: null,
        action: 'ai_agent_impact_weights.updated',
        details: { before: null, after: { fixExecuted: 1200 } },
      }),
    );
  });

  it('rejects an out-of-range weight value', async () => {
    const app = buildApp(false, { scope: 'partner', partnerId: PARTNER_ID, partnerOrgAccess: 'all' });

    const res = await app.request('/ai-agents/impact/weights', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fixExecuted: 86401 }),
    });

    expect(res.status).toBe(400);
    expect(saveImpactWeightsMock).not.toHaveBeenCalled();
  });

  it('rejects an unrecognized key (strict schema)', async () => {
    const app = buildApp(false, { scope: 'partner', partnerId: PARTNER_ID, partnerOrgAccess: 'all' });

    const res = await app.request('/ai-agents/impact/weights', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bogus: 1 }),
    });

    expect(res.status).toBe(400);
    expect(saveImpactWeightsMock).not.toHaveBeenCalled();
  });

  /**
   * Review round 1 finding: mapError's ImpactPartnerUnresolvedError branch
   * (aiAgents.ts) was previously untested despite being reachable — a
   * system-scoped caller that clears canManagePartnerWidePolicies still
   * calls resolveImpactPartnerId(auth) with no orgId, which throws this for
   * any auth.scope === 'system' caller (impactWeights.ts:71-79). A
   * partner-admin fixture exercises the same catch branch since the route
   * never passes an orgId on this path either way.
   */
  it('maps a resolveImpactPartnerId ImpactPartnerUnresolvedError to 400 org_id_required', async () => {
    resolveImpactPartnerIdMock.mockRejectedValue(new ImpactPartnerUnresolvedError());
    const app = buildApp(false, { scope: 'partner', partnerId: PARTNER_ID, partnerOrgAccess: 'all' });

    const res = await app.request('/ai-agents/impact/weights', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(validBody),
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(expect.objectContaining({ error: 'org_id_required' }));
    expect(saveImpactWeightsMock).not.toHaveBeenCalled();
  });

  /**
   * Review round 1 finding: the ImpactPartnerNotFoundError branch (zero-row
   * UPDATE / RLS-decline guard, impactWeights.ts:148-149) was untested. This
   * asserts the route's mapError call actually reaches it — not just that
   * mapError itself maps the class to 404 in isolation.
   */
  it('maps a saveImpactWeights ImpactPartnerNotFoundError to 404', async () => {
    saveImpactWeightsMock.mockRejectedValue(new ImpactPartnerNotFoundError());
    const app = buildApp(false, { scope: 'partner', partnerId: PARTNER_ID, partnerOrgAccess: 'all' });

    const res = await app.request('/ai-agents/impact/weights', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(validBody),
    });

    expect(res.status).toBe(404);
  });
});

describe('DELETE /ai-agents/impact/weights', () => {
  it('resets to defaults for a full-partner-admin', async () => {
    saveImpactWeightsMock.mockResolvedValue({
      before: { fixExecuted: 1200 },
      after: null,
      effective: { ...DEFAULT_IMPACT_WEIGHTS },
    });
    const app = buildApp(false, { scope: 'partner', partnerId: PARTNER_ID, partnerOrgAccess: 'all' });

    const res = await app.request('/ai-agents/impact/weights', { method: 'DELETE' });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { effective: DEFAULT_IMPACT_WEIGHTS, overrides: null } });
    expect(saveImpactWeightsMock).toHaveBeenCalledWith(expect.anything(), PARTNER_ID, null);
    expect(writeRouteAuditMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        action: 'ai_agent_impact_weights.updated',
        details: { before: { fixExecuted: 1200 }, after: null },
      }),
    );
  });

  it('denies a non-full-partner caller', async () => {
    const app = buildApp();

    const res = await app.request('/ai-agents/impact/weights', { method: 'DELETE' });

    expect(res.status).toBe(403);
    expect(saveImpactWeightsMock).not.toHaveBeenCalled();
  });
});

describe('POST /ai-agents/graduation/promote', () => {
  const body = { orgId: ORG_ID, kind: 'triage', opKey: 'manage_services:restart' };

  function promote(app: Hono, payload: unknown = body) {
    return app.request('/ai-agents/graduation/promote', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
  }

  it('raises the four-eyes intent and returns its id', async () => {
    const res = await promote(buildApp());

    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ intentId: INTENT_ID });
    expect(createActionIntentMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        toolName: 'manage_ai_agents',
        orgId: ORG_ID,
        source: 'mcp_api',
        // The orgId ARGUMENT is the authenticated org, never a caller-chosen
        // target: createActionIntent rejects any disagreement with the org it
        // resolves the intent to.
        input: {
          action: 'authorize_supervised_key',
          kind: 'triage',
          opKey: 'manage_services:restart',
          orgId: ORG_ID,
        },
      }),
    );
  });

  // Site ceiling (audit §1.1): this route raises the very same
  // `manage_ai_agents:authorize_supervised_key` grant the AI tool does, and
  // the tool's handler refuses a site-restricted raiser
  // (`canMutateOrgWideGovernance`, services/aiToolsAiAgentGovernance.ts). The
  // HTTP twin had only `canAccessOrg`, so the ceiling was bypassable by
  // calling the route directly. The grant is org-wide by construction — there
  // is no per-site slice of "this org may run this op unattended".
  it('denies a SITE-RESTRICTED caller (403) without raising anything', async () => {
    const res = await promote(buildApp(false, { allowedSiteIds: [SITE_ID] }));

    expect(res.status).toBe(403);
    expect(createActionIntentMock).not.toHaveBeenCalled();
  });

  it('denies an exact-device-restricted caller (403) without raising anything', async () => {
    const res = await promote(buildApp(false, { allowedDeviceIds: [DEVICE_ID] }));

    expect(res.status).toBe(403);
    expect(createActionIntentMock).not.toHaveBeenCalled();
  });

  it('409s while BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED is off, without raising anything', async () => {
    envMock.policyDecideEnabled.mockReturnValue(false);

    const res = await promote(buildApp());

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'policy_decide_disabled' });
    expect(createActionIntentMock).not.toHaveBeenCalled();
  });

  it('denies a caller without ai_agents:write', async () => {
    hasPermMock.mockImplementation((resource: string, action: string) => (
      !(resource === 'ai_agents' && action === 'write')
    ));

    const res = await promote(buildApp());

    expect(res.status).toBe(403);
    expect(createActionIntentMock).not.toHaveBeenCalled();
  });

  it('denies an org the caller cannot reach', async () => {
    const res = await promote(
      buildApp(false, { canAccessOrg: (id: string) => id === ORG_ID }),
      { ...body, orgId: OTHER_ORG_ID },
    );

    expect(res.status).toBe(403);
    expect(createActionIntentMock).not.toHaveBeenCalled();
  });

  it('rejects a dot-form act-op key (only colon keys are promotable)', async () => {
    const res = await promote(buildApp(), { ...body, opKey: 'manage_services.restart' });

    expect(res.status).toBe(400);
    expect(createActionIntentMock).not.toHaveBeenCalled();
  });

  it('answers an ActionIntentError with its code, not a 500', async () => {
    createActionIntentMock.mockRejectedValue(
      new ActionIntentError('must name the authorized organization', 'org_argument_mismatch'),
    );

    const res = await promote(buildApp());

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'org_argument_mismatch' });
  });
});

// ---------------------------------------------------------------------------
// #12956 W03a (plan D7, D8; A1, A17, A19) — the Wisp promotion lane of
// promote and revoke.
// ---------------------------------------------------------------------------
describe('POST /ai-agents/graduation/promote — Wisp lane', () => {
  const wispBody = { orgId: ORG_ID, kind: 'triage', opKey: 'manage_services:restart', lane: 'wisp' };
  /** authMiddleware's principal for a signed-in person (the only one the Wisp lane accepts). */
  const sessionApp = (authOverrides: Record<string, unknown> = {}) =>
    buildApp(false, { principal: { kind: 'user_session' }, ...authOverrides });

  function promote(app: Hono, payload: unknown = wispBody) {
    return app.request('/ai-agents/graduation/promote', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
  }

  it('409s while BREEZE_WISP_EVIDENCE_ENABLED is off, without raising anything (A1)', async () => {
    const res = await promote(sessionApp());

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'wisp_evidence_disabled' });
    expect(createActionIntentMock).not.toHaveBeenCalled();
  });

  it('raises the four-eyes intent with lane in its arguments while the policy-decide flag is off (A1)', async () => {
    envMock.wispEvidenceEnabled.mockReturnValue(true);
    envMock.policyDecideEnabled.mockReturnValue(false);

    const res = await promote(sessionApp());

    expect(res.status).toBe(201);
    expect(createActionIntentMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        toolName: 'manage_ai_agents',
        orgId: ORG_ID,
        source: 'mcp_api',
        input: {
          action: 'authorize_supervised_key',
          kind: 'triage',
          opKey: 'manage_services:restart',
          orgId: ORG_ID,
          lane: 'wisp',
        },
      }),
    );
  });

  it.each([
    ['another operation', { opKey: 'manage_services:stop' }],
    ['another agent kind', { kind: 'patch' }],
  ])('refuses %s (only the pilot can be promoted)', async (_label, overrides) => {
    envMock.wispEvidenceEnabled.mockReturnValue(true);

    const res = await promote(sessionApp(), { ...wispBody, ...overrides });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'not_pilot' });
    expect(createActionIntentMock).not.toHaveBeenCalled();
  });

  it.each(['no_eligible_approvers', 'no_eligible_approvers_site_ceiling'])(
    'answers 409 %s when the intent was cancelled because nobody else can approve it',
    async (errorCode) => {
      envMock.wispEvidenceEnabled.mockReturnValue(true);
      createActionIntentMock.mockResolvedValueOnce({ id: INTENT_ID, status: 'cancelled', errorCode });

      const res = await promote(sessionApp());

      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({ error: errorCode });
    },
  );

  it('the ordinary lane still answers 201 with the intent id whatever the intent status', async () => {
    envMock.wispEvidenceEnabled.mockReturnValue(true);
    createActionIntentMock.mockResolvedValueOnce({ id: INTENT_ID, status: 'cancelled', errorCode: 'no_eligible_approvers' });

    const res = await promote(sessionApp(), { orgId: ORG_ID, kind: 'triage', opKey: 'manage_services:restart' });

    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ intentId: INTENT_ID });
  });

  it('keeps the access and site-ceiling gates', async () => {
    envMock.wispEvidenceEnabled.mockReturnValue(true);

    expect((await promote(sessionApp({ canAccessOrg: () => false }))).status).toBe(403);
    expect((await promote(sessionApp({ allowedSiteIds: [SITE_ID] }))).status).toBe(403);
    expect(createActionIntentMock).not.toHaveBeenCalled();
  });

  it('a request without lane is the ordinary lane: no lane in its arguments, the ordinary flag gates it (A19)', async () => {
    envMock.wispEvidenceEnabled.mockReturnValue(true);
    const ordinary = { orgId: ORG_ID, kind: 'triage', opKey: 'manage_services:restart' };

    const res = await promote(sessionApp(), ordinary);
    expect(res.status).toBe(201);
    expect(createActionIntentMock.mock.calls[0]![1].input).toEqual({
      action: 'authorize_supervised_key', kind: 'triage', opKey: 'manage_services:restart', orgId: ORG_ID,
    });

    envMock.policyDecideEnabled.mockReturnValue(false);
    const refused = await promote(sessionApp(), { ...ordinary, lane: 'ordinary' });
    expect(refused.status).toBe(409);
    expect(await refused.json()).toEqual({ error: 'policy_decide_disabled' });
  });
  // #12956 W03a (review B-1): the Wisp lane is requested by a person, in a
  // session, through this route only — the same rule the acknowledgement
  // route applies (`requireInteractiveSession`).
  it.each([
    ['a personal API key', { kind: 'api_key', apiKeyId: USER_ID }],
    ['a delegated OAuth grant', { kind: 'oauth_grant', grantId: USER_ID }],
  ])('refuses %s on the Wisp lane before anything is raised', async (_label, principal) => {
    envMock.wispEvidenceEnabled.mockReturnValue(true);

    const res = await promote(sessionApp({ principal }));

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Interactive user session required' });
    expect(createActionIntentMock).not.toHaveBeenCalled();
  });

  it('marks its own Wisp-lane intent as the route\'s, and never an ordinary one', async () => {
    envMock.wispEvidenceEnabled.mockReturnValue(true);

    expect((await promote(sessionApp())).status).toBe(201);
    expect(createActionIntentMock.mock.calls[0]![1]).toMatchObject({ wispPromotionRoute: true });

    expect((await promote(sessionApp(), { orgId: ORG_ID, kind: 'triage', opKey: 'manage_services:restart' })).status).toBe(201);
    expect(createActionIntentMock.mock.calls[1]![1]).not.toHaveProperty('wispPromotionRoute');
  });

  it('the ordinary lane is unchanged for a principal that is not a session', async () => {
    const res = await promote(buildApp(false, { principal: { kind: 'api_key', apiKeyId: USER_ID } }), {
      orgId: ORG_ID, kind: 'triage', opKey: 'manage_services:restart',
    });

    expect(res.status).toBe(201);
    expect(createActionIntentMock).toHaveBeenCalledTimes(1);
  });
});

describe('POST /ai-agents/graduation/revoke — Wisp lane', () => {
  const PROMOTION_ID = '77777777-7777-4777-8777-777777777777';
  const wispBody = { orgId: ORG_ID, opKey: 'manage_services:restart', lane: 'wisp', promotionId: PROMOTION_ID };

  function revoke(app: Hono, payload: unknown = wispBody) {
    return app.request('/ai-agents/graduation/revoke', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
  }

  beforeEach(() => {
    revokeWispPromotionByOperatorMock.mockReset();
    revokeWispPromotionByOperatorMock.mockResolvedValue('revoked');
  });

  it('revokes by promotion id as the signed-in person and audits it, with both flags off (A17)', async () => {
    envMock.policyDecideEnabled.mockReturnValue(false);

    const res = await revoke(buildApp(), { ...wispBody, reason: 'Customer asked us to stop' });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ revoked: true, promotionId: PROMOTION_ID });
    expect(revokeWispPromotionByOperatorMock).toHaveBeenCalledWith(
      { orgId: ORG_ID, promotionId: PROMOTION_ID, reason: 'Customer asked us to stop' },
      { userId: USER_ID },
    );
    expect(demoteSupervisedKeyMock).not.toHaveBeenCalled();
    expect(writeRouteAuditMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        orgId: ORG_ID,
        action: 'ai_agent.wisp_promotion.revoke',
        resourceId: PROMOTION_ID,
        details: { promotionId: PROMOTION_ID, opKey: 'manage_services:restart', reason: 'Customer asked us to stop' },
        result: 'success',
      }),
    );
  });

  it('answers a stale id: 409 already revoked, 404 not this org\'s', async () => {
    revokeWispPromotionByOperatorMock.mockResolvedValueOnce('already_revoked');
    const stale = await revoke(buildApp());
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ error: 'already_revoked' });

    revokeWispPromotionByOperatorMock.mockResolvedValueOnce('not_found');
    const missing = await revoke(buildApp());
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: 'no_promotion' });
    expect(writeRouteAuditMock).not.toHaveBeenCalled();
  });

  it('requires a promotion id, and refuses one on the ordinary lane', async () => {
    expect((await revoke(buildApp(), { orgId: ORG_ID, opKey: 'manage_services:restart', lane: 'wisp' })).status).toBe(400);
    expect((await revoke(buildApp(), { orgId: ORG_ID, opKey: 'manage_services:restart', promotionId: PROMOTION_ID })).status).toBe(400);
    expect(revokeWispPromotionByOperatorMock).not.toHaveBeenCalled();
  });

  it('keeps ai_agents:write, org access, and the org-wide site ceiling', async () => {
    hasPermMock.mockImplementation((resource: string, action: string) => !(resource === 'ai_agents' && action === 'write'));
    expect((await revoke(buildApp())).status).toBe(403);
    hasPermMock.mockImplementation(() => true);

    expect((await revoke(buildApp(false, { canAccessOrg: () => false }))).status).toBe(403);
    expect((await revoke(buildApp(false, { allowedSiteIds: [SITE_ID] }))).status).toBe(403);
    expect(revokeWispPromotionByOperatorMock).not.toHaveBeenCalled();
  });

  it('refuses a machine credential, which has no person to record', async () => {
    const res = await revoke(buildApp(false, { principal: { kind: 'api_key', partnerServicePrincipalId: USER_ID } }));

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'person_required' });
    expect(revokeWispPromotionByOperatorMock).not.toHaveBeenCalled();
  });

  it('the ordinary lane is unchanged: it never calls the Wisp writer', async () => {
    selectMock.mockReturnValue(selectChain([{ agentId: AGENT_ID, state: 'promoted' }]));
    demoteSupervisedKeyMock.mockResolvedValue({ revoked: true, orgAgentId: AGENT_ID });

    const res = await revoke(buildApp(), { orgId: ORG_ID, opKey: 'manage_services:restart' });

    expect(res.status).toBe(200);
    expect(demoteSupervisedKeyMock).toHaveBeenCalledTimes(1);
    expect(revokeWispPromotionByOperatorMock).not.toHaveBeenCalled();
  });
});


// ---------------------------------------------------------------------------
// POST /graduation/revoke — the operator-facing mirror of promote.
// ---------------------------------------------------------------------------

describe('POST /ai-agents/graduation/revoke', () => {
  const OP_KEY = 'manage_services:restart';
  const ORG_AGENT_ID = '99999999-9999-4999-8999-999999999999';
  const OTHER_AGENT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const body = { orgId: ORG_ID, opKey: OP_KEY };

  /** One `ai_agent_graduation` row as the route's precondition read sees it. */
  function gradRow(overrides: Record<string, unknown> = {}) {
    return { agentId: AGENT_ID, state: 'promoted', ...overrides };
  }

  function revoke(app: Hono, payload: unknown = body) {
    return app.request('/ai-agents/graduation/revoke', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    });
  }

  beforeEach(() => {
    selectMock.mockReturnValue(selectChain([gradRow()]));
    demoteSupervisedKeyMock.mockResolvedValue({ revoked: true, orgAgentId: ORG_AGENT_ID });
  });

  it('is refused unauthenticated by the router-level auth gate', async () => {
    authOkMock.mockReturnValue(false);

    const res = await revoke(buildApp());

    expect(res.status).toBe(401);
    expect(selectMock).not.toHaveBeenCalled();
    expect(demoteSupervisedKeyMock).not.toHaveBeenCalled();
  });

  it('denies a read-only token (ai_agents:write is required)', async () => {
    hasPermMock.mockImplementation((resource: string, action: string) => (
      !(resource === 'ai_agents' && action === 'write')
    ));

    const res = await revoke(buildApp());

    expect(res.status).toBe(403);
    // The literal is the public permission contract: revoking must sit behind
    // the SAME write capability that promoting does, never ai_agents:read.
    expect(hasPermMock).toHaveBeenCalledWith('ai_agents', 'write');
    expect(demoteSupervisedKeyMock).not.toHaveBeenCalled();
  });

  it("denies another partner's org, the same way promote does", async () => {
    const app = buildApp(false, {
      scope: 'partner',
      orgId: null,
      partnerId: PARTNER_ID,
      canAccessOrg: (id: string) => id === ORG_ID,
    });

    const res = await revoke(app, { ...body, orgId: OTHER_ORG_ID });

    expect(res.status).toBe(403);
    expect(selectMock).not.toHaveBeenCalled();
    expect(demoteSupervisedKeyMock).not.toHaveBeenCalled();
  });

  it('is 404 when no graduation row exists for the key', async () => {
    selectMock.mockReturnValue(selectChain([]));

    const res = await revoke(buildApp());

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual(expect.objectContaining({ error: 'no_promoted_grant' }));
    expect(demoteSupervisedKeyMock).not.toHaveBeenCalled();
  });

  it('is 404 when the key is tracked but was never promoted', async () => {
    selectMock.mockReturnValue(selectChain([gradRow({ state: 'eligible' })]));

    const res = await revoke(buildApp());

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual(expect.objectContaining({ error: 'no_promoted_grant' }));
    expect(demoteSupervisedKeyMock).not.toHaveBeenCalled();
  });

  it('is 409 when the grant is already demoted', async () => {
    selectMock.mockReturnValue(selectChain([gradRow({ state: 'demoted' })]));

    const res = await revoke(buildApp());

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(expect.objectContaining({ error: 'already_demoted' }));
    expect(demoteSupervisedKeyMock).not.toHaveBeenCalled();
  });

  it('revokes the grant and audits the accountable human actor', async () => {
    const res = await revoke(buildApp(), { ...body, reason: 'Customer asked us to stop' });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      revoked: true,
      orgAgentId: ORG_AGENT_ID,
      state: 'demoted',
    });
    expect(demoteSupervisedKeyMock).toHaveBeenCalledWith({
      orgId: ORG_ID,
      agentId: AGENT_ID,
      opKey: OP_KEY,
      reason: 'operator',
      runId: null,
      watchId: null,
      intentId: null,
    });
    expect(writeRouteAuditMock).toHaveBeenCalledTimes(1);
    expect(writeRouteAuditMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        orgId: ORG_ID,
        action: 'ai_agent.graduation.revoke',
        resourceType: 'ai_agent',
        resourceId: ORG_AGENT_ID,
        result: 'success',
        details: {
          agentId: AGENT_ID,
          orgAgentId: ORG_AGENT_ID,
          opKey: OP_KEY,
          reason: 'Customer asked us to stop',
        },
      }),
    );
  });

  it('pins the precondition read to the named org and op key', async () => {
    const predicates: unknown[] = [];
    selectMock.mockReturnValue(selectChain([gradRow()], (p) => predicates.push(p)));

    // The REAL closure builder, not a stand-in: this proves the tenancy pin
    // the route stacks on top of RLS is the same eq/inArray shape
    // authMiddleware installs.
    const { orgCondition } = buildOrgAccessClosures([ORG_ID]);
    const res = await revoke(buildApp(false, { orgCondition }));

    expect(res.status).toBe(200);
    expect(predicates).toHaveLength(1);
    expect(sqlParams(predicates[0])).toEqual(expect.arrayContaining([ORG_ID, OP_KEY]));
  });

  it('records a null reason when the operator supplied none', async () => {
    const res = await revoke(buildApp());

    expect(res.status).toBe(200);
    expect(writeRouteAuditMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ details: expect.objectContaining({ reason: null }) }),
    );
  });

  it('revokes while BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED is off', async () => {
    // The mirror of promote's 409: turning the flag off must stop new grants,
    // never strand a live one. supervisedKeyDemote.ts is always-on for the
    // same reason, and this route must not re-introduce the gate.
    envMock.policyDecideEnabled.mockReturnValue(false);

    const res = await revoke(buildApp());

    expect(res.status).toBe(200);
    expect(demoteSupervisedKeyMock).toHaveBeenCalledTimes(1);
  });

  it('is 409, not a false success, when the key was already off the org row', async () => {
    demoteSupervisedKeyMock.mockResolvedValue({ revoked: false, orgAgentId: ORG_AGENT_ID });

    const res = await revoke(buildApp());

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(expect.objectContaining({ error: 'already_revoked' }));
    expect(writeRouteAuditMock).not.toHaveBeenCalled();
  });

  it('refuses to guess when two agents hold the same key', async () => {
    selectMock.mockReturnValue(selectChain([gradRow(), gradRow({ agentId: OTHER_AGENT_ID })]));

    const res = await revoke(buildApp());

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(expect.objectContaining({ error: 'ambiguous_op_key' }));
    expect(demoteSupervisedKeyMock).not.toHaveBeenCalled();
  });

  it('disambiguates two holders through the resolved agent for `kind`', async () => {
    selectMock.mockReturnValue(selectChain([gradRow(), gradRow({ agentId: OTHER_AGENT_ID })]));
    resolveEffectiveAgentSystemMock.mockResolvedValue({ agentId: OTHER_AGENT_ID, kind: 'patch' });

    const res = await revoke(buildApp(), { ...body, kind: 'patch' });

    expect(res.status).toBe(200);
    expect(resolveEffectiveAgentSystemMock).toHaveBeenCalledWith(ORG_ID, 'patch');
    expect(demoteSupervisedKeyMock).toHaveBeenCalledWith(
      expect.objectContaining({ agentId: OTHER_AGENT_ID }),
    );
  });

  it('is 404 when `kind` names no active agent policy', async () => {
    resolveEffectiveAgentSystemMock.mockResolvedValue(null);

    const res = await revoke(buildApp(), { ...body, kind: 'patch' });

    expect(res.status).toBe(404);
    expect(demoteSupervisedKeyMock).not.toHaveBeenCalled();
  });

  it('rejects a dot-form act-op key (only colon keys are ever granted)', async () => {
    const res = await revoke(buildApp(), { ...body, opKey: 'manage_services.restart' });

    expect(res.status).toBe(400);
    expect(demoteSupervisedKeyMock).not.toHaveBeenCalled();
  });

  it('rejects a reason longer than 500 characters', async () => {
    const res = await revoke(buildApp(), { ...body, reason: 'x'.repeat(501) });

    expect(res.status).toBe(400);
    expect(demoteSupervisedKeyMock).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// P2-5 (#4192, Task A2-8) — graduation read route
// ---------------------------------------------------------------------------

describe('GET /ai-agents/graduation', () => {
  const graduationQuery = `orgId=${ORG_ID}&kind=triage`;

  function mockResolvedAgent(overrides: Record<string, unknown> = {}) {
    resolveEffectiveAgentSystemMock.mockResolvedValue({
      schemaVersion: 9,
      agentId: AGENT_ID,
      kind: 'triage',
      effective: { limits: { promoteThreshold: 20 } },
      ...overrides,
    });
  }

  function graduationRow(overrides: Record<string, unknown> = {}) {
    return {
      opKey: 'manage_services:restart',
      namespace: 'policy_key',
      state: 'eligible',
      window: { executed: 25, verified: 25, failed: 0, recurred: 0, firstVerifiedAt: '2026-08-01T00:00:00.000Z' },
      blockedReason: null,
      promotedAt: null,
      demotedAt: null,
      demoteReason: null,
      ...overrides,
    };
  }

  const actOpReliability = [
    { opKey: 'restart_service', executed: 10, verified: 9, failed: 1, recurred: 0 },
  ];

  beforeEach(() => {
    mockResolvedAgent();
    loadGraduationRowsMock.mockResolvedValue([graduationRow()]);
    loadActOpReliabilityMock.mockResolvedValue(actOpReliability);
    // No org override by default — the ownerScope existence check
    // (`db.select` against `ai_agents`) comes back empty.
    selectMock.mockReturnValue(selectChain([]));
  });

  it('is gated on ai_agents:read', async () => {
    hasPermMock.mockReturnValue(false);

    const res = await buildApp().request(`/ai-agents/graduation?${graduationQuery}`);

    expect(res.status).toBe(403);
    expect(resolveEffectiveAgentSystemMock).not.toHaveBeenCalled();
  });

  it('returns version 1 with rows and actOpReliability for an org-scope call', async () => {
    const res = await buildApp().request(`/ai-agents/graduation?${graduationQuery}`);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      version: 1,
      agentId: AGENT_ID,
      ownerScope: 'partner',
      rows: [graduationRow()],
      actOpReliability,
      promoteThreshold: 20,
      policyDecideEnabled: true,
    });
    expect(resolveEffectiveAgentSystemMock).toHaveBeenCalledWith(ORG_ID, 'triage');
    expect(loadGraduationRowsMock).toHaveBeenCalledWith(ORG_ID, AGENT_ID);
    expect(loadActOpReliabilityMock).toHaveBeenCalledWith(ORG_ID, AGENT_ID);
  });

  it('reports ownerScope organization when an org override row exists', async () => {
    selectMock.mockReturnValueOnce(selectChain([{ id: AGENT_ID }]));

    const res = await buildApp().request(`/ai-agents/graduation?${graduationQuery}`);

    expect((await res.json() as { ownerScope: string }).ownerScope).toBe('organization');
  });

  it("ignores a caller-supplied agentId — the response agent id is the resolver's", async () => {
    const res = await buildApp().request(
      `/ai-agents/graduation?${graduationQuery}&agentId=99999999-9999-4999-8999-999999999999`,
    );

    expect(res.status).toBe(200);
    expect((await res.json() as { agentId: string }).agentId).toBe(AGENT_ID);
  });

  it('returns 404 when there is no active agent policy for the org/kind', async () => {
    resolveEffectiveAgentSystemMock.mockResolvedValue(null);

    const res = await buildApp().request(`/ai-agents/graduation?${graduationQuery}`);

    expect(res.status).toBe(404);
    expect(selectMock).not.toHaveBeenCalled();
    expect(loadGraduationRowsMock).not.toHaveBeenCalled();
  });

  it('denies a cross-org orgId', async () => {
    const app = buildApp(false, { canAccessOrg: (id: string) => id === ORG_ID });

    const res = await app.request(`/ai-agents/graduation?orgId=${OTHER_ORG_ID}&kind=triage`);

    expect(res.status).toBe(403);
    expect(resolveEffectiveAgentSystemMock).not.toHaveBeenCalled();
  });

  it('is 400 for an org-scope caller omitting orgId', async () => {
    const res = await buildApp().request('/ai-agents/graduation?kind=triage');

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(expect.objectContaining({ error: 'org_id_required' }));
    expect(resolveEffectiveAgentSystemMock).not.toHaveBeenCalled();
  });

  it('is 400 for a system-scoped caller with no orgId (no partner axis to fan out over)', async () => {
    const app = buildApp(false, { scope: 'system', partnerId: null });

    const res = await app.request('/ai-agents/graduation?kind=triage');

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual(expect.objectContaining({ error: 'org_id_required' }));
  });

  it('works with the policy-decide flag off — 200, policyDecideEnabled: false', async () => {
    envMock.policyDecideEnabled.mockReturnValue(false);

    const res = await buildApp().request(`/ai-agents/graduation?${graduationQuery}`);

    expect(res.status).toBe(200);
    expect((await res.json() as { policyDecideEnabled: boolean }).policyDecideEnabled).toBe(false);
  });

  it('returns byOrg for a partner-scope call with no orgId', async () => {
    const app = buildApp(false, { scope: 'partner', partnerId: PARTNER_ID });
    selectMock.mockReturnValueOnce(selectChain([{ id: ORG_ID, name: 'Acme Corp' }]));

    const res = await app.request('/ai-agents/graduation?kind=triage');

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      version: 1,
      promoteThreshold: 20,
      policyDecideEnabled: true,
      byOrgTruncated: false,
      byOrg: [
        {
          orgId: ORG_ID,
          orgName: 'Acme Corp',
          agentId: AGENT_ID,
          rows: [graduationRow()],
          actOpReliability,
        },
      ],
    });
  });

  // Review round 1 (Task 18, Important): buildApp's default auth stub
  // (`orgCondition: () => undefined`) and a bare `selectChain` with no
  // `onWhere` both let a dropped tenancy pin on the byOrg org listing pass
  // silently — this test wires a REAL orgCondition closure (the same shape
  // authMiddleware installs for a partner-scoped, `partnerOrgAccess:
  // 'selected'`-restricted token) and asserts the compiled `.where()`
  // predicate's bound params, so deleting `auth.orgCondition(organizations.id)`
  // from the route fails this test even though the DTO shape is unaffected.
  it('binds the byOrg org listing to the caller\'s accessible orgs, not every org under the partner', async () => {
    const { orgCondition } = buildOrgAccessClosures([ORG_ID, OTHER_ORG_ID]);
    const app = buildApp(false, { scope: 'partner', partnerId: PARTNER_ID, orgCondition });
    let orgListWhere: unknown;
    selectMock.mockReturnValueOnce(
      selectChain(
        [{ id: ORG_ID, name: 'Acme Corp' }, { id: OTHER_ORG_ID, name: 'Beta LLC' }],
        (predicate) => { orgListWhere = predicate; },
      ),
    );

    const res = await app.request('/ai-agents/graduation?kind=triage');

    expect(res.status).toBe(200);
    const params = sqlParams(orgListWhere);
    // The restricted set is bound in — proves the pin binds the RIGHT org
    // ids, not merely that some `org_id`/`id` column is named.
    expect(params).toContain(ORG_ID);
    expect(params).toContain(OTHER_ORG_ID);
    // Never the partner id itself: a pin that degraded to a partner-wide
    // filter (every org under the partner, ignoring `partnerOrgAccess:
    // 'selected'`) would still pass a same-column-name assertion but binds a
    // different value.
    expect(params).not.toContain(PARTNER_ID);
  });

  it('omits an org with no active agent for kind from byOrg', async () => {
    const app = buildApp(false, { scope: 'partner', partnerId: PARTNER_ID });
    selectMock.mockReturnValueOnce(
      selectChain([{ id: ORG_ID, name: 'Acme Corp' }, { id: OTHER_ORG_ID, name: 'Beta LLC' }]),
    );
    resolveEffectiveAgentSystemMock
      .mockResolvedValueOnce({
        schemaVersion: 9, agentId: AGENT_ID, kind: 'triage', effective: { limits: { promoteThreshold: 20 } },
      })
      .mockResolvedValueOnce(null);

    const res = await app.request('/ai-agents/graduation?kind=triage');

    const body = (await res.json()) as { byOrg: Array<{ orgId: string }> };
    expect(body.byOrg).toHaveLength(1);
    expect(body.byOrg[0]?.orgId).toBe(ORG_ID);
  });

  // ---------------------------------------------------------------------
  // Final review (Important): the byOrg fan-out was the ONLY unbounded
  // per-org workload on this router — no cap, no pagination, and every org's
  // resolve + two ledger reads run sequentially inside ONE long-lived system
  // transaction while the request's own auth transaction holds a second
  // pooled connection. A partner with a few hundred orgs opening the
  // graduation panel is then N x ~7 sequential round trips against two
  // pinned connections: the pool-starvation shape this codebase has already
  // hit in production. Both halves are pinned below — the cap AND the
  // bounded transaction lifetime — because either alone leaves the shape.
  // ---------------------------------------------------------------------

  /** `n` org listing rows, name-ordered the way the route's query returns them. */
  function orgListing(n: number) {
    return Array.from({ length: n }, (_, i) => ({
      id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
      name: `Org ${String(i).padStart(4, '0')}`,
    }));
  }

  it('bounds the org listing in SQL — limit is the cap plus one, not unbounded', async () => {
    const app = buildApp(false, { scope: 'partner', partnerId: PARTNER_ID });
    let orgListLimit: number | undefined;
    selectMock.mockReturnValueOnce(
      selectChain(orgListing(3), undefined, (n) => { orgListLimit = n; }),
    );

    const res = await app.request('/ai-agents/graduation?kind=triage');

    expect(res.status).toBe(200);
    // +1 is the probe row: it is how the route learns there IS more without
    // paying for a second COUNT query.
    expect(orgListLimit).toBe(AI_AGENT_GRADUATION_BY_ORG_LIMIT + 1);
  });

  it('caps byOrg at AI_AGENT_GRADUATION_BY_ORG_LIMIT and reports byOrgTruncated', async () => {
    const app = buildApp(false, { scope: 'partner', partnerId: PARTNER_ID });
    selectMock.mockReturnValueOnce(selectChain(orgListing(AI_AGENT_GRADUATION_BY_ORG_LIMIT + 1)));

    const res = await app.request('/ai-agents/graduation?kind=triage');

    expect(res.status).toBe(200);
    const body = (await res.json()) as { byOrg: unknown[]; byOrgTruncated: boolean };
    expect(body.byOrg).toHaveLength(AI_AGENT_GRADUATION_BY_ORG_LIMIT);
    expect(body.byOrgTruncated).toBe(true);
    // The probe row is DROPPED, never resolved: a cap that still did the work
    // for the overflow org would report a bound it does not honour.
    expect(resolveEffectiveAgentSystemMock).toHaveBeenCalledTimes(AI_AGENT_GRADUATION_BY_ORG_LIMIT);
  });

  it('holds no single transaction across the whole fan-out — one system context per batch', async () => {
    const orgCount = AI_AGENT_GRADUATION_BY_ORG_BATCH * 3 + 1;
    const app = buildApp(false, { scope: 'partner', partnerId: PARTNER_ID });
    selectMock.mockReturnValueOnce(selectChain(orgListing(orgCount)));

    const res = await app.request('/ai-agents/graduation?kind=triage');

    expect(res.status).toBe(200);
    expect(((await res.json()) as { byOrg: unknown[] }).byOrg).toHaveLength(orgCount);
    // Exactly ceil(N / batch): one held transaction for the whole loop (the
    // shape the finding flagged) would be 1, and a context per org (the shape
    // review round 1 collapsed) would be N.
    expect(dbCtxMock.withSystemDbAccessContext).toHaveBeenCalledTimes(
      Math.ceil(orgCount / AI_AGENT_GRADUATION_BY_ORG_BATCH),
    );
  });

  it('the single-org form is never capped or batched — one context, no truncation flag', async () => {
    const res = await buildApp().request(`/ai-agents/graduation?${graduationQuery}`);

    expect(res.status).toBe(200);
    expect(await res.json()).not.toHaveProperty('byOrgTruncated');
    expect(dbCtxMock.withSystemDbAccessContext).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// GET / — the settings list, plus its batched last-run projection.
// POST /:id/enable — the way back from DELETE /:id.
// ---------------------------------------------------------------------------

/** A full `ai_agents` row, as `withAgentRowLocked` hands one to its callback. */
function agentRow(overrides: Record<string, unknown> = {}) {
  return {
    id: AGENT_ID,
    kind: 'triage',
    name: 'Triage',
    enabled: false,
    mode: 'shadow',
    orgId: ORG_ID,
    partnerId: null,
    toolAllowlist: [],
    toolCapabilitiesChosen: [],
    protectedResources: {},
    limits: {},
    triggers: {},
    recipients: {},
    actAssets: {},
    instructions: null,
    cooldownSeconds: 900,
    disabledAt: new Date('2026-08-01T10:00:00.000Z'),
    createdAt: new Date('2026-07-01T00:00:00.000Z'),
    updatedAt: new Date('2026-08-01T10:00:00.000Z'),
    ...overrides,
  };
}

/** `db.update(...).set(...).where(...).returning()`. */
function updateChain<T>(rows: T[]) {
  const chain = {
    set: () => chain,
    where: () => chain,
    returning: () => Promise.resolve(rows),
  };
  return chain;
}

/** `db.selectDistinctOn(...).from(...).where(...).orderBy(...)`. */
function distinctChain<T>(rows: T[], onWhere?: (predicate: unknown) => void) {
  const chain = {
    from: () => chain,
    where: (predicate: unknown) => { onWhere?.(predicate); return chain; },
    orderBy: () => chain,
    then: (resolve: (v: T[]) => unknown, reject?: (e: unknown) => unknown) =>
      Promise.resolve(rows).then(resolve, reject),
  };
  return chain;
}

describe('GET /ai-agents', () => {
  const LAST_RUN_ID = '5b1f6c1e-3333-4444-8555-666677778888';
  const LAST_RUN_ORG_ID = '5b1f6c1e-4444-4444-8555-666677778888';

  beforeEach(() => {
    listAgentsMock.mockResolvedValue([agentRow({ disabledAt: null })]);
    selectDistinctOnMock.mockReturnValue(distinctChain([]));
    loadEnabledBaselineCadencesMock.mockResolvedValue([]);
  });

  it('selects the latest site-visible run rather than the latest org-visible run', async () => {
    let where: unknown;
    selectDistinctOnMock.mockReturnValueOnce(distinctChain([], (predicate) => { where = predicate; }));

    const res = await buildApp(false, { allowedSiteIds: [SITE_ID] }).request('/ai-agents');

    expect(res.status).toBe(200);
    expect(sqlParams(where)).toContain(SITE_ID);
  });

  it('projects the latest run per agent from ONE batched query', async () => {
    selectDistinctOnMock.mockReturnValueOnce(distinctChain([
      {
        id: LAST_RUN_ID, orgId: LAST_RUN_ORG_ID, agentId: AGENT_ID, status: 'failed', findingsToReview: 0,
        queuedAt: new Date('2026-08-30T12:00:00.000Z'),
      },
    ]));

    const res = await buildApp().request('/ai-agents');

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data[0]).toMatchObject({
      id: AGENT_ID,
      // So that a link opens this run, in the organization it belongs to.
      lastRunId: LAST_RUN_ID,
      lastRunOrgId: LAST_RUN_ORG_ID,
      lastRunAt: '2026-08-30T12:00:00.000Z',
      lastRunStatus: 'failed',
    });
    // One probe for the whole page, never one per row.
    expect(selectDistinctOnMock).toHaveBeenCalledTimes(1);
  });

  it('reports nulls for an agent that has never run', async () => {
    const res = await buildApp().request('/ai-agents');

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data[0].lastRunId).toBeNull();
    expect(body.data[0].lastRunOrgId).toBeNull();
    expect(body.data[0].lastRunAt).toBeNull();
    expect(body.data[0].lastRunStatus).toBeNull();
    expect(body.data[0].lastRunFindingsToReview).toBeNull();
  });

  // `lastRunStatus` alone understates the agent the same way `runVerdict`
  // understates a run: a sweep that found six problems and could execute none
  // of them reports `completed`. Counted on the SAME DISTINCT ON row — never
  // a second query — by the same helper the runs list and run detail use.
  it('projects lastRunFindingsToReview from the same DISTINCT ON row', async () => {
    selectDistinctOnMock.mockReturnValueOnce(distinctChain([
      {
        agentId: AGENT_ID, status: 'completed', findingsToReview: 6,
        queuedAt: new Date('2026-09-02T12:00:00.000Z'),
      },
    ]));

    const res = await buildApp().request('/ai-agents');

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data[0]).toMatchObject({
      lastRunStatus: 'completed',
      lastRunFindingsToReview: 6,
    });
    expect(selectDistinctOnMock).toHaveBeenCalledTimes(1);
  });

  // AI patch agent W01 (#5747), Task 10 — the next-occurrence column. The
  // cadence read is batched for the whole page, and the occurrence itself is
  // computed by the SAME shared helper the schedules drawer uses, so the card
  // and the drawer cannot disagree.
  it('returns nextOccurrenceAt for an agent with an enabled baseline, from ONE batched read', async () => {
    vi.setSystemTime(new Date('2026-09-14T12:00:00.000Z'));
    loadEnabledBaselineCadencesMock.mockResolvedValueOnce([
      { agentId: AGENT_ID, cron: '0 2 * * *', timezone: 'UTC' },
    ]);

    const res = await buildApp().request('/ai-agents');

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data[0].nextOccurrenceAt).toBe('2026-09-15T02:00:00.000Z');
    expect(loadEnabledBaselineCadencesMock).toHaveBeenCalledTimes(1);
    expect(loadEnabledBaselineCadencesMock.mock.calls[0]![1]).toEqual([AGENT_ID]);
    vi.useRealTimers();
  });

  it('reports the SOONEST occurrence when an agent has several enabled baselines', async () => {
    vi.setSystemTime(new Date('2026-09-14T12:00:00.000Z'));
    loadEnabledBaselineCadencesMock.mockResolvedValueOnce([
      { agentId: AGENT_ID, cron: '0 2 * * *', timezone: 'UTC' },
      { agentId: AGENT_ID, cron: '0 20 * * *', timezone: 'UTC' },
    ]);

    const body = await (await buildApp().request('/ai-agents')).json();

    expect(body.data[0].nextOccurrenceAt).toBe('2026-09-14T20:00:00.000Z');
    vi.useRealTimers();
  });

  it('returns null when the agent has no enabled baseline', async () => {
    const body = await (await buildApp().request('/ai-agents')).json();
    expect(body.data[0].nextOccurrenceAt).toBeNull();
  });

  it('returns null — never throws — when the stored cron cannot be evaluated', async () => {
    loadEnabledBaselineCadencesMock.mockResolvedValueOnce([
      { agentId: AGENT_ID, cron: 'every night', timezone: 'UTC' },
    ]);

    const res = await buildApp().request('/ai-agents');

    expect(res.status).toBe(200);
    expect((await res.json()).data[0].nextOccurrenceAt).toBeNull();
  });

  it('reports 0 — not null — for a last run that left nothing to review', async () => {
    selectDistinctOnMock.mockReturnValueOnce(distinctChain([
      {
        agentId: AGENT_ID, status: 'completed', findingsToReview: 0,
        queuedAt: new Date('2026-09-02T12:00:00.000Z'),
      },
    ]));

    const res = await buildApp().request('/ai-agents');

    const body = await res.json();
    // 0 and null mean different things here: "ran, nothing to review" vs
    // "no visible run at all".
    expect(body.data[0].lastRunFindingsToReview).toBe(0);
  });

  it('counts the last run inside Postgres — never by selecting the outcome column', async () => {
    let projection: Record<string, unknown> | undefined;
    selectDistinctOnMock.mockImplementationOnce((_on: unknown, cols: Record<string, unknown>) => {
      projection = cols;
      return distinctChain([]);
    });

    const res = await buildApp().request('/ai-agents');

    expect(res.status).toBe(200);
    expect(projection).toBeDefined();
    expect(projection).not.toHaveProperty('outcome');
    const compiled = dialect.sqlToQuery((projection as Record<string, SQL>).findingsToReview!).sql;
    expect(compiled).toContain("->'sweepFindings'->'findings'");
    expect(compiled).toContain("->'proposedActions'");
    expect(compiled).not.toContain('deniedActions');
  });

  it('never touches ai_agent_runs when the caller owns no agents', async () => {
    listAgentsMock.mockResolvedValue([]);

    const res = await buildApp().request('/ai-agents');

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      data: [],
      partnerBaselineKinds: [],
      // #5380 — the subsystem block is reported even with zero agents: "no
      // agents" and "agents can never run here" are different problems.
      system: {
        enabled: false,
        envFlagEnabled: false,
        envFlagName: 'BREEZE_AI_AGENTS_ENABLED',
        killSwitchEngaged: false,
        skips: null,
      },
    });
    expect(selectDistinctOnMock).not.toHaveBeenCalled();
  });

  it("pins the run probe to the caller's accessible orgs, not just to the agent ids", async () => {
    // A partner-wide agent's runs belong to many orgs. Without the org pin the
    // list would report the latest run in ANY org as this caller's last run.
    let where: unknown;
    selectDistinctOnMock.mockReturnValueOnce(distinctChain([], (p) => { where = p; }));
    const { orgCondition } = buildOrgAccessClosures([ORG_ID]);

    const res = await buildApp(false, { orgCondition }).request('/ai-agents');

    expect(res.status).toBe(200);
    expect(sqlParams(where)).toContain(ORG_ID);
  });

  // #12347 — nothing on the page said an agent's circuit was open, so a
  // tripped agent sat skipping every run for weeks. One batched read for the
  // whole page, pinned to the caller's org condition.
  it('reports each agent\'s open circuits from ONE batched read pinned to the caller orgs', async () => {
    const circuit = {
      orgId: ORG_ID, orgName: 'Org A', openedAt: '2026-11-17T07:03:02.000Z',
      openedReason: '3 consecutive terminal failures (threshold 3); last failure: llm_unavailable',
      consecutiveFailures: 3,
    };
    listOpenCircuitsMock.mockResolvedValueOnce(new Map([[AGENT_ID, [circuit]]]));
    const { orgCondition } = buildOrgAccessClosures([ORG_ID]);

    const res = await buildApp(false, { orgCondition }).request('/ai-agents');

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data[0].openCircuits).toEqual([circuit]);
    expect(listOpenCircuitsMock).toHaveBeenCalledTimes(1);
    const [passedCondition, passedIds] = listOpenCircuitsMock.mock.calls[0]! as [
      (column: unknown) => unknown, string[],
    ];
    expect(passedIds).toEqual([AGENT_ID]);
    // The caller's own org condition, not a widened one: applied to a column
    // it yields the same predicate the auth context would.
    expect(sqlParams(passedCondition(aiAgentCircuitState.orgId))).toContain(ORG_ID);
  });

  it('reports an empty openCircuits array — never omits it — when nothing is open', async () => {
    const body = await (await buildApp().request('/ai-agents')).json();
    expect(body.data[0].openCircuits).toEqual([]);
  });

  // #12950 — which run type used the day's budget, per org, from ONE batched
  // read pinned to the caller's org condition.
  it("reports each agent's spend today per org and share from one read pinned to the caller orgs", async () => {
    const spent = {
      orgId: ORG_ID, orgName: 'Org A', totalCents: 57,
      byShare: { verdict: 15, alert_triage: 25, assessment: 7, other: 10 },
    };
    loadAgentSpendTodayMock.mockResolvedValueOnce(new Map([[AGENT_ID, [spent]]]));
    const { orgCondition } = buildOrgAccessClosures([ORG_ID]);

    const res = await buildApp(false, { orgCondition }).request('/ai-agents');

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data[0].spendToday).toEqual([spent]);
    expect(loadAgentSpendTodayMock).toHaveBeenCalledTimes(1);
    const [passedCondition, passedIds] = loadAgentSpendTodayMock.mock.calls[0]! as [
      (column: unknown) => unknown, string[],
    ];
    expect(passedIds).toEqual([AGENT_ID]);
    expect(sqlParams(passedCondition(aiAgentCircuitState.orgId))).toContain(ORG_ID);
  });

  // Org-wide spend includes runs on other sites and device-less runs, which a
  // site-restricted caller may not see (aiAgentRunSiteScope.ts). Narrowing the
  // sum to their sites would disagree with what admission enforces, so the
  // field is not reported to them at all ("not reported", never "nothing").
  it('does not report spendToday to a site-restricted caller, and does not read it', async () => {
    const res = await buildApp(false, { allowedSiteIds: [SITE_ID] }).request('/ai-agents');

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data[0]).not.toHaveProperty('spendToday');
    expect(loadAgentSpendTodayMock).not.toHaveBeenCalled();
  });

  it('reports an empty spendToday array — never omits it — when nothing was spent', async () => {
    const body = await (await buildApp().request('/ai-agents')).json();
    expect(body.data[0].spendToday).toEqual([]);
  });

  it('forwards includeDisabled to the service', async () => {
    const res = await buildApp().request('/ai-agents?includeDisabled=1');

    expect(res.status).toBe(200);
    expect(listAgentsMock).toHaveBeenCalledWith(expect.anything(), { includeDisabled: true });
  });

  it('omits disabled rows by default', async () => {
    const res = await buildApp().request('/ai-agents');

    expect(res.status).toBe(200);
    expect(listAgentsMock).toHaveBeenCalledWith(expect.anything(), { includeDisabled: false });
  });
});

// #4170 — an org-only row is override-only by design
// (effectivePolicy.ts's `if (!partnerRow) return null`), but nothing told
// the list or the create form when a row is inert for exactly that reason.
describe('GET /ai-agents — hasPartnerBaseline (#4170)', () => {
  beforeEach(() => {
    selectDistinctOnMock.mockReturnValue(distinctChain([]));
  });

  it('reports false on an org row whose kind has no partner-wide baseline', async () => {
    listAgentsMock.mockResolvedValue([agentRow({ orgId: ORG_ID, partnerId: null, kind: 'triage' })]);
    loadPartnerBaselineKindsMock.mockResolvedValue(new Set());

    const res = await buildApp().request('/ai-agents');

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data[0].hasPartnerBaseline).toBe(false);
    expect(body.partnerBaselineKinds).toEqual([]);
  });

  it('reports true on an org row whose kind DOES have a partner-wide baseline', async () => {
    listAgentsMock.mockResolvedValue([agentRow({ orgId: ORG_ID, partnerId: null, kind: 'triage' })]);
    loadPartnerBaselineKindsMock.mockResolvedValue(new Set(['triage']));

    const res = await buildApp().request('/ai-agents');

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data[0].hasPartnerBaseline).toBe(true);
    expect(body.partnerBaselineKinds).toEqual(['triage']);
  });

  it('always reports true for a partner-wide row itself, regardless of the baseline set', async () => {
    listAgentsMock.mockResolvedValue([agentRow({ orgId: null, partnerId: PARTNER_ID, kind: 'patch' })]);
    loadPartnerBaselineKindsMock.mockResolvedValue(new Set());

    const res = await buildApp(false, { scope: 'partner', partnerId: PARTNER_ID }).request('/ai-agents');

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data[0].hasPartnerBaseline).toBe(true);
  });

  it("pins the baseline lookup to the caller's own partnerId", async () => {
    listAgentsMock.mockResolvedValue([agentRow({ orgId: ORG_ID, partnerId: null })]);

    await buildApp(false, { partnerId: PARTNER_ID }).request('/ai-agents');

    expect(loadPartnerBaselineKindsMock).toHaveBeenCalledWith(PARTNER_ID);
  });

  it('computes the baseline set in ONE call for the whole page, never per row', async () => {
    listAgentsMock.mockResolvedValue([
      agentRow({ id: AGENT_ID, orgId: ORG_ID, partnerId: null, kind: 'triage' }),
      agentRow({ id: OTHER_ORG_ID, orgId: ORG_ID, partnerId: null, kind: 'patch' }),
    ]);
    loadPartnerBaselineKindsMock.mockResolvedValue(new Set(['triage']));

    const res = await buildApp().request('/ai-agents');

    expect(res.status).toBe(200);
    expect(loadPartnerBaselineKindsMock).toHaveBeenCalledTimes(1);
    const body = await res.json();
    expect(body.data.find((row: { id: string }) => row.id === AGENT_ID).hasPartnerBaseline).toBe(true);
    expect(body.data.find((row: { id: string }) => row.id === OTHER_ORG_ID).hasPartnerBaseline).toBe(false);
  });
});

// Fleet Designer (W01) — `kind` cannot be patched, so `updateAgent`
// (agentService.ts) is the only place that can catch a mode not allowed for
// the row's EXISTING kind; this route test proves the service's rejection
// reaches the client as a 400 with the stable `mode_not_allowed_for_kind`
// code, distinct from the 422 `UnsupportedAgentModeError` case.
describe('PATCH /ai-agents/:id — mode vs kind (Fleet Designer W01)', () => {
  function patchAgent(app: Hono, body: unknown, id = AGENT_ID) {
    return app.request(`/ai-agents/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  it('400s mode_not_allowed_for_kind when the service rejects a shadow mode for a designer agent', async () => {
    updateAgentMock.mockRejectedValueOnce(new ModeNotAllowedForKindError('shadow', 'designer'));

    const res = await patchAgent(buildApp(), { mode: 'shadow' });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body).toEqual({ error: 'mode_not_allowed_for_kind' });
  });
});

describe('troubleshoot agent edit restrictions (#11084)', () => {
  it('PATCH maps TroubleshootAgentEditError to 400 troubleshoot_agent_edit_restricted with fields', async () => {
    updateAgentMock.mockRejectedValueOnce(new TroubleshootAgentEditError(['mode', 'toolAllowlist']));

    const res = await buildApp().request(`/ai-agents/${AGENT_ID}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'act' }),
    });

    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({
      code: 'troubleshoot_agent_edit_restricted',
      fields: ['mode', 'toolAllowlist'],
    });
  });

  it('mapError maps it directly', () => {
    const jsonMock = vi.fn((body: unknown, status: number) => ({ body, status }));
    const ctx = { json: jsonMock } as unknown as Parameters<typeof mapError>[0];
    mapError(ctx, new TroubleshootAgentEditError(['kind']));
    expect(jsonMock).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'troubleshoot_agent_edit_restricted', fields: ['kind'] }),
      400,
    );
  });

  it('POST with kind troubleshoot is refused at the zod layer (400) and never reaches createAgent', async () => {
    const { createAgent } = await import('../services/aiAgents/agentService');
    vi.mocked(createAgent).mockClear();
    const res = await buildApp().request('/ai-agents', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'T', kind: 'troubleshoot', mode: 'shadow' }),
    });
    expect(res.status).toBe(400);
    expect(vi.mocked(createAgent)).not.toHaveBeenCalled();
  });
});

// AI model registry W03 (Task 12 Step 7A): the policy model is bound to a
// registry offering at write time; a refusal is an actionable 400 (503 while
// the partner's registry cutover is pending).
describe('PATCH /ai-agents/:id — policy model binding (AI model registry W03)', () => {
  function patchAgent(app: Hono, body: unknown, id = AGENT_ID) {
    return app.request(`/ai-agents/${id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  it('400s with code not_permitted when the model is outside the ai_agents permitted set', async () => {
    updateAgentMock.mockRejectedValueOnce(new AgentModelNotAllowedError('This AI model is not permitted for AI agents here. Choose another model.', 'not_permitted'));

    const res = await patchAgent(buildApp(), { offeringId: '0b8f1f2e-6a1c-4c55-9a39-6a7f1e1c0a02' });

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: 'This AI model is not permitted for AI agents here. Choose another model.', code: 'not_permitted',
    });
  });

  it('503s with code registry_unavailable while the registry cutover is pending', async () => {
    updateAgentMock.mockRejectedValueOnce(new AgentModelNotAllowedError('AI configuration is being upgraded. Try again in a moment.', 'registry_unavailable'));

    const res = await patchAgent(buildApp(), { offeringId: '0b8f1f2e-6a1c-4c55-9a39-6a7f1e1c0a02' });

    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: 'registry_unavailable' });
  });

  // W05 (#7603): the picker's path binds by offering id, judged for the WRITER.
  const OFFERING_ID = '0b8f1f2e-6a1c-4c55-9a39-6a7f1e1c0a01';

  it('PATCH with an offering the writer may not use → 403 permission_required (W05)', async () => {
    updateAgentMock.mockRejectedValueOnce(new AgentModelNotAllowedError('Your role does not allow this AI model. Choose another model.', 'permission_required'));

    const res = await patchAgent(buildApp(), { offeringId: OFFERING_ID });

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'permission_required' });
  });

  it('PATCH forwards offeringId to the service; a non-uuid offeringId is a 400 before it (W05)', async () => {
    updateAgentMock.mockResolvedValueOnce({ ...agentRow(), offeringId: OFFERING_ID });
    const ok = await patchAgent(buildApp(), { offeringId: OFFERING_ID });
    expect(ok.status).toBe(200);
    expect(updateAgentMock).toHaveBeenCalledWith(expect.anything(), AGENT_ID, expect.objectContaining({ offeringId: OFFERING_ID }));
    expect((await ok.json()).data).toMatchObject({ offeringId: OFFERING_ID });

    updateAgentMock.mockClear();
    const bad = await patchAgent(buildApp(), { offeringId: 'opus' });
    expect(bad.status).toBe(400);
    expect(updateAgentMock).not.toHaveBeenCalled();
  });

  it('the agent DTO carries offeringId, null when unbound (W05)', async () => {
    getAgentMock.mockResolvedValueOnce(agentRow());
    const res = await buildApp().request(`/ai-agents/${AGENT_ID}`);
    expect(res.status).toBe(200);
    expect((await res.json()).data).toHaveProperty('offeringId', null);
  });

  // W08 (#7606): the policy model string is retired. Rejected, never stripped:
  // a 400 naming offeringId, and nothing in the request reaches the service.
  it('PATCH /ai/agents/:id with model (any value, including null) → 400 naming offeringId; nothing applied', async () => {
    for (const model of ['claude-opus-5-5', null]) {
      const res = await patchAgent(buildApp(), { name: 'Renamed', model });
      expect(res.status).toBe(400);
      expect(JSON.stringify(await res.json())).toContain('offeringId');
    }
    expect(updateAgentMock).not.toHaveBeenCalled();
  });

  it('the agent DTO no longer carries model, even from a row that still has the column (W08)', async () => {
    getAgentMock.mockResolvedValueOnce({ ...agentRow(), model: 'claude-legacy' });
    const res = await buildApp().request(`/ai-agents/${AGENT_ID}`);
    expect(res.status).toBe(200);
    expect((await res.json()).data).not.toHaveProperty('model');
  });
});

describe('POST /ai-agents/:id/enable', () => {
  const ENABLE = `/ai-agents/${AGENT_ID}/enable`;

  beforeEach(() => {
    withAgentRowLockedMock.mockImplementation(
      async (_auth: unknown, _id: string, fn: (row: unknown) => Promise<unknown>) => fn(agentRow()),
    );
    // No live agent of this kind — the unique-index pre-check finds nothing.
    selectMock.mockReturnValue(selectChain([]));
    updateMock.mockReturnValue(updateChain([agentRow({ disabledAt: null })]));
  });

  it('is behind authMiddleware', async () => {
    authOkMock.mockReturnValue(false);
    const res = await buildApp().request(ENABLE, { method: 'POST' });
    expect(res.status).toBe(401);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('is gated on ai_agents:write', async () => {
    hasPermMock.mockReturnValue(false);
    const res = await buildApp().request(ENABLE, { method: 'POST' });
    expect(res.status).toBe(403);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('requires MFA, exactly like DELETE /:id', async () => {
    mfaOkMock.mockReturnValue(false);
    const res = await buildApp().request(ENABLE, { method: 'POST' });
    expect(res.status).toBe(403);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('404s a non-uuid id without touching the database', async () => {
    const res = await buildApp().request('/ai-agents/not-a-uuid/enable', { method: 'POST' });
    expect(res.status).toBe(404);
    expect(withAgentRowLockedMock).not.toHaveBeenCalled();
  });

  it('404s a row this caller cannot see', async () => {
    withAgentRowLockedMock.mockRejectedValue(new AgentAccessDeniedError('Agent not found'));
    const res = await buildApp().request(ENABLE, { method: 'POST' });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Agent not found' });
  });

  it('409s an agent that is not disabled, rather than pretending it vanished', async () => {
    withAgentRowLockedMock.mockImplementation(
      async (_a: unknown, _i: string, fn: (row: unknown) => Promise<unknown>) => fn(agentRow({ disabledAt: null })),
    );
    const res = await buildApp().request(ENABLE, { method: 'POST' });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Agent is not disabled', code: 'agent_not_disabled' });
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('409s when a live agent of the same kind was created while this one was disabled', async () => {
    // The partial unique index would raise 23505 inside the request
    // transaction, which poisons it — the pre-check is what turns that into an
    // actionable answer.
    selectMock.mockReturnValue(selectChain([{ id: 'other' }]));
    const res = await buildApp().request(ENABLE, { method: 'POST' });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: 'agent_kind_exists' });
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('404s a partner-wide row owned by a DIFFERENT partner', async () => {
    withAgentRowLockedMock.mockImplementation(
      async (_a: unknown, _i: string, fn: (row: unknown) => Promise<unknown>) =>
        fn(agentRow({ orgId: null, partnerId: 'ffffffff-ffff-4fff-8fff-ffffffffffff' })),
    );
    const res = await buildApp(false, { scope: 'partner', partnerId: PARTNER_ID, orgId: null })
      .request(ENABLE, { method: 'POST' });
    expect(res.status).toBe(404);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('clears disabledAt, leaves the agent switched OFF, and audits ai.agent.enabled', async () => {
    const res = await buildApp().request(ENABLE, { method: 'POST' });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.disabledAt).toBeNull();
    // Restoring must not put an agent straight back to work — turning it on is
    // a separate, deliberate edit.
    expect(body.data.enabled).toBe(false);
    // Round 2 review finding 8b/8c: this used to be a fire-and-forget
    // `writeRouteAudit` and NO policy_changed publish at all, so the one agent
    // mutation in this file diverged from `disableAgent` on both counts. It now
    // goes through the same `recordAgentMutation` the service uses — one
    // awaited `createAuditLog` plus the event-bus broadcast, in the request
    // transaction.
    expect(recordAgentMutationMock).toHaveBeenCalledWith(
      expect.objectContaining({ id: AGENT_ID, disabledAt: null }),
      expect.objectContaining({ user: expect.objectContaining({ id: USER_ID }) }),
      'enabled',
      { enabled: false },
    );
    expect(writeRouteAuditMock).not.toHaveBeenCalled();
  });

  it('answers before the response is sent, so the audit cannot outlive the transaction', async () => {
    // Awaited, not fire-and-forget: `persistAuditLog` escapes the request
    // transaction, and a route that returns first can answer 200 on a mutation
    // whose audit row never lands.
    let settled = false;
    recordAgentMutationMock.mockImplementation(async () => { settled = true; });

    const res = await buildApp().request(ENABLE, { method: 'POST' });

    expect(res.status).toBe(200);
    expect(settled).toBe(true);
  });

  // Review finding 8e: the missing case. A partner-wide row is VISIBLE to
  // every partner-scoped user under that partner, so `withAgentRowLocked`
  // hands it over happily — `canManagePartnerWidePolicies` is the only thing
  // between a `selected` technician and un-archiving a policy that applies to
  // every org the partner owns.
  it('403s a partner-wide row when the caller lacks full partner org access', async () => {
    withAgentRowLockedMock.mockImplementation(
      async (_a: unknown, _i: string, fn: (row: unknown) => Promise<unknown>) =>
        fn(agentRow({ orgId: null, partnerId: PARTNER_ID })),
    );

    const res = await buildApp(false, {
      scope: 'partner',
      partnerId: PARTNER_ID,
      orgId: null,
      partnerOrgAccess: 'selected',
    }).request(ENABLE, { method: 'POST' });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE });
    expect(updateMock).not.toHaveBeenCalled();
  });

  // Review finding 8a: precedence. The not-disabled 409 used to run FIRST, so
  // an unauthorized caller probing a partner-wide agent learned its live/
  // archived state from the status code before authorization was ever checked.
  it('checks write authorization BEFORE the not-disabled conflict', async () => {
    withAgentRowLockedMock.mockImplementation(
      async (_a: unknown, _i: string, fn: (row: unknown) => Promise<unknown>) =>
        fn(agentRow({ orgId: null, partnerId: PARTNER_ID, disabledAt: null })),
    );

    const res = await buildApp(false, {
      scope: 'partner',
      partnerId: PARTNER_ID,
      orgId: null,
      partnerOrgAccess: 'selected',
    }).request(ENABLE, { method: 'POST' });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE });
  });

  // Review finding 9: `AiAgentDto` now declares lastRunAt/lastRunStatus, so
  // every route that answers a DTO has to answer them — a field the type
  // promises and the wire omits is the drift the shared type exists to stop.
  it('answers the last-run fields as null on a single-agent DTO', async () => {
    const res = await buildApp().request(ENABLE, { method: 'POST' });

    const body = await res.json();
    expect(body.data.lastRunAt).toBeNull();
    expect(body.data.lastRunStatus).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Task 4 (#5049) — the capability picker's catalog + ceiling projection
// ---------------------------------------------------------------------------

// `buildAgentToolCatalog` is mocked (see `vi.mock('../services/aiAgents/agentToolCatalog', ...)`
// above): it derives from the real ~45-domain-module tool registry, which
// this file's OTHER narrow module mocks (auditEvents, config/env, aiTools's
// verifyDeviceAccess-only replacement, etc.) are not shaped to survive
// transitively loading — the registry's own completeness/reachability/preset
// contract is Task 3's dedicated agentToolCatalog.contract.test.ts. These
// tests exercise only routing/auth/the cache header.
describe('GET /ai-agents/tool-catalog', () => {
  it('returns capabilities, reachable tools with operations, and kind presets', async () => {
    const res = await buildApp().request('/ai-agents/tool-catalog');

    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, max-age=300');
    const body = (await res.json()) as {
      data: { capabilities: unknown[]; tools: Array<{ name: string; operations: unknown[] }>; presets: Record<string, string[]> };
    };
    expect(body.data.capabilities.length).toBeGreaterThan(10);
    expect(body.data.tools.some((t) => t.name === 'manage_services')).toBe(true);
    expect(body.data.tools.some((t) => t.name === 'manage_ai_agents')).toBe(false);
    expect(body.data.presets.triage).toContain('manage_services:restart');
  });

  it('is gated on ai_agents:read', async () => {
    hasPermMock.mockReturnValue(false);
    const res = await buildApp().request('/ai-agents/tool-catalog');
    expect(res.status).toBe(403);
  });
});

describe('GET /ai-agents/ceiling', () => {
  it('projects the partner baseline allowlist for an org session', async () => {
    loadPartnerBaselineCeilingMock.mockResolvedValueOnce({ toolAllowlist: ['manage_services'], supervisedActionKeys: [], scriptIds: [] });

    const res = await buildApp(false, { partnerId: PARTNER_ID }).request('/ai-agents/ceiling?kind=triage');

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { toolAllowlist: ['manage_services'], supervisedActionKeys: [], scriptIds: [] } });
    expect(loadPartnerBaselineCeilingMock).toHaveBeenCalledWith(PARTNER_ID, 'triage');
  });

  it('projects the partner baseline allowlist for a partner-scope session too (a partner token can read its own partner rows)', async () => {
    loadPartnerBaselineCeilingMock.mockResolvedValueOnce({ toolAllowlist: ['manage_services'], supervisedActionKeys: [], scriptIds: [] });

    const res = await buildApp(false, { scope: 'partner', partnerId: PARTNER_ID, orgId: null })
      .request('/ai-agents/ceiling?kind=triage');

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { toolAllowlist: ['manage_services'], supervisedActionKeys: [], scriptIds: [] } });
    expect(loadPartnerBaselineCeilingMock).toHaveBeenCalledWith(PARTNER_ID, 'triage');
  });

  it('returns null for a system-scope session that names no org (nothing to project a ceiling onto)', async () => {
    const res = await buildApp(false, { scope: 'system', partnerId: PARTNER_ID, orgId: null })
      .request('/ai-agents/ceiling?kind=triage');

    expect(await res.json()).toEqual({ data: null });
    expect(loadPartnerBaselineCeilingMock).not.toHaveBeenCalled();
  });

  it('projects the ORG\'s partner baseline for a system-scope session that names the org — the same ceiling the create enforces (#5089 review)', async () => {
    resolveOrgPartnerIdMock.mockResolvedValueOnce(PARTNER_ID);
    loadPartnerBaselineCeilingMock.mockResolvedValueOnce({ toolAllowlist: ['run_script'], supervisedActionKeys: [], scriptIds: [] });

    const res = await buildApp(false, { scope: 'system', partnerId: null, orgId: null, canAccessOrg: () => true })
      .request(`/ai-agents/ceiling?kind=triage&orgId=${ORG_ID}`);

    expect(res.status).toBe(200);
    expect(resolveOrgPartnerIdMock).toHaveBeenCalledWith(ORG_ID);
    expect(loadPartnerBaselineCeilingMock).toHaveBeenCalledWith(PARTNER_ID, 'triage');
    expect(await res.json()).toEqual({ data: { toolAllowlist: ['run_script'], supervisedActionKeys: [], scriptIds: [] } });
  });

  it('returns null when the session carries no partnerId at all (self-hosted, no partner)', async () => {
    const res = await buildApp(false, { partnerId: null }).request('/ai-agents/ceiling?kind=triage');

    expect(await res.json()).toEqual({ data: null });
    expect(loadPartnerBaselineCeilingMock).not.toHaveBeenCalled();
  });

  it('rejects an unknown kind', async () => {
    const res = await buildApp().request('/ai-agents/ceiling?kind=nope');
    expect(res.status).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// Task 11 (#5051) — POST /preview. `buildAgentPreview` is the REAL
// implementation (not mocked, unlike `buildAgentToolCatalog`/
// `loadPartnerBaselineCeiling` above): it is a pure function over its two
// inputs, and its own full branch coverage (bare-entry expansion, ceiling
// narrowing, outcome/preauthorized rules) is agentPreview.test.ts. These
// route tests exercise only routing/auth/validation and which scope resolves
// a ceiling — the same convention as `/tool-catalog` and `/ceiling` above.
// ---------------------------------------------------------------------------
function previewRequest(app: Hono, body: Record<string, unknown>) {
  return app.request('/ai-agents/preview', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

// Fleet Designer (W01) — `createAiAgentSchema`'s `superRefine` runs
// `assertModeAllowedForKind` (packages/shared/validators/aiAgents.ts) BEFORE
// the route handler ever sees the body, so this is a pure zValidator 400 —
// `createAgent` is never called.
describe('POST /ai-agents (create)', () => {
  function createAgentRequest(app: Hono, body: Record<string, unknown>) {
    return app.request('/ai-agents', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  it('400s a designer agent created with mode shadow (mode not allowed for kind)', async () => {
    const res = await createAgentRequest(buildApp(), { kind: 'designer', mode: 'shadow', name: 'Fleet Designer' });

    expect(res.status).toBe(400);
    const body = (await res.json()) as { details: { fieldErrors: Record<string, string[]> } };
    expect(body.details.fieldErrors.mode?.[0]).toMatch(/not available for a designer agent/);
  });

  it('POST /ai/agents with model (any value, including null) → 400 naming offeringId; createAgent never runs (W08, #7606)', async () => {
    const { createAgent } = await import('../services/aiAgents/agentService');
    for (const model of ['claude-x', null]) {
      const res = await createAgentRequest(buildApp(), { kind: 'triage', name: 'Triage', model });
      expect(res.status).toBe(400);
      expect(JSON.stringify(await res.json())).toContain('offeringId');
    }
    expect(vi.mocked(createAgent)).not.toHaveBeenCalled();
  });

  // W5 PR C (#5220, Decision 9): an allowlisted `flow__<slug>` with no such
  // enabled manual flow for the agent's owner is saved (the TOOL_REF regex
  // admits it; the flow may be enabled later) but the response warns.
  it('agent save with an unknown flow__ name warns, not errors', async () => {
    const { createAgent } = await import('../services/aiAgents/agentService');
    const { unknownFlowToolNames } = await import('../services/flows/agentFlowTools');
    vi.mocked(createAgent).mockResolvedValueOnce(agentRow({ toolAllowlist: ['flow__nope', 'flow__report', 'query_devices'] }) as never);
    vi.mocked(unknownFlowToolNames).mockResolvedValueOnce(['flow__nope']);

    const res = await createAgentRequest(buildApp(), { kind: 'triage', name: 'Triage', toolAllowlist: ['flow__nope', 'flow__report', 'query_devices'] });

    expect(res.status).toBe(201);
    expect((await res.json()).warnings).toEqual([{ code: 'flow_tool_unknown', tools: ['flow__nope'] }]);
    expect(vi.mocked(unknownFlowToolNames)).toHaveBeenCalledWith({ orgId: ORG_ID, partnerId: null }, ['flow__nope', 'flow__report', 'query_devices']);
  });

  it('a save whose flow tools all exist carries no warnings key', async () => {
    const { createAgent } = await import('../services/aiAgents/agentService');
    const { unknownFlowToolNames } = await import('../services/flows/agentFlowTools');
    vi.mocked(createAgent).mockResolvedValueOnce(agentRow({ toolAllowlist: ['flow__report'] }) as never);
    vi.mocked(unknownFlowToolNames).mockResolvedValueOnce([]);
    const res = await createAgentRequest(buildApp(), { kind: 'triage', name: 'Triage', toolAllowlist: ['flow__report'] });
    expect(res.status).toBe(201);
    expect(await res.json()).not.toHaveProperty('warnings');
  });

  it('answers a site-restricted create refusal with 403 and the standard message, not a 404', async () => {
    const { createAgent } = await import('../services/aiAgents/agentService');
    const { AgentSiteCeilingDeniedError } = await import('../services/aiAgents/access');
    vi.mocked(createAgent).mockRejectedValueOnce(new AgentSiteCeilingDeniedError());

    const res = await createAgentRequest(buildApp(), { kind: 'triage', name: 'Triage' });

    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/Site-restricted users cannot modify/);
  });
});

describe('POST /ai-agents/preview', () => {
  it('400s a draft carrying the retired model string, naming offeringId (W08, #7606)', async () => {
    const res = await previewRequest(buildApp(), { kind: 'triage', model: 'claude-x' });
    expect(res.status).toBe(400);
    expect(JSON.stringify(await res.json())).toContain('offeringId');
  });

  it('evaluates a draft policy against the mocked catalog', async () => {
    loadPartnerBaselineCeilingMock.mockResolvedValueOnce(null);

    const res = await previewRequest(buildApp(), { kind: 'triage', mode: 'shadow', toolAllowlist: ['manage_services:restart'] });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { operations: unknown[]; readOnlyToolCount: number } };
    expect(body.data.operations).toEqual([{
      key: 'manage_services:restart',
      capability: 'services_startup',
      outcome: 'approval_request',
      preauthorized: false,
      withinCeiling: true, unattendedBlockedBy: null,
    }]);
    expect(body.data.readOnlyToolCount).toBe(0);
  });

  it('lists a ticked flow as a proposal by its name, and leaves one that does not resolve unrecognised (#13749)', async () => {
    const { draftFlowCatalogTools } = await import('../services/flows/agentFlowTools');
    vi.mocked(draftFlowCatalogTools).mockClear().mockResolvedValueOnce([{
      name: 'flow__report', label: 'Weekly report', capability: 'automations_reports', tier: 1, readOnly: false,
      operations: [{ key: 'flow__report', action: null, tier: 1, readOnly: false, policyDecidable: false, actEligible: false, actRequiresAuthorizedScripts: false }],
    }]);
    const toolAllowlist = ['manage_services:restart', 'flow__report', 'flow__gone'];
    const res = await previewRequest(buildApp(), { kind: 'triage', mode: 'shadow', toolAllowlist, ownerScope: 'organization' });

    const { data } = (await res.json()) as { data: { operations: Array<Record<string, unknown>>; unrecognised: string[] } };
    expect(data.operations.map((op) => [op.key, op.label, op.outcome])).toEqual([
      ['manage_services:restart', undefined, 'approval_request'],
      ['flow__report', 'Weekly report', 'logged_proposal'],
    ]);
    expect(data.unrecognised).toEqual(['flow__gone']);
    expect(draftFlowCatalogTools).toHaveBeenCalledWith(expect.anything(), { partnerWide: false, orgId: ORG_ID, toolAllowlist });
  });

  it('rejects a body missing the required kind field', async () => {
    const res = await previewRequest(buildApp(), { mode: 'shadow', toolAllowlist: [] });
    expect(res.status).toBe(400);
  });

  it('is gated on ai_agents:read', async () => {
    hasPermMock.mockReturnValue(false);
    const res = await previewRequest(buildApp(), { kind: 'triage', mode: 'shadow', toolAllowlist: [] });
    expect(res.status).toBe(403);
  });

  it('resolves the ceiling for an org-scoped caller previewing an org-owned draft', async () => {
    loadPartnerBaselineCeilingMock.mockResolvedValueOnce({ toolAllowlist: [], supervisedActionKeys: [], scriptIds: [] });

    const res = await previewRequest(
      buildApp(false, { partnerId: PARTNER_ID }),
      { kind: 'triage', mode: 'shadow', toolAllowlist: [], ownerScope: 'organization' },
    );

    expect(res.status).toBe(200);
    expect(loadPartnerBaselineCeilingMock).toHaveBeenCalledWith(PARTNER_ID, 'triage');
  });

  it('resolves the ceiling for a partner-scope caller previewing an org-owned draft (mirrors GET /ceiling\'s own scope gate)', async () => {
    loadPartnerBaselineCeilingMock.mockResolvedValueOnce({ toolAllowlist: [], supervisedActionKeys: [], scriptIds: [] });

    const res = await previewRequest(
      buildApp(false, { scope: 'partner', partnerId: PARTNER_ID, orgId: null }),
      { kind: 'triage', mode: 'shadow', toolAllowlist: ['manage_services:restart'], ownerScope: 'organization' },
    );

    expect(res.status).toBe(200);
    expect(loadPartnerBaselineCeilingMock).toHaveBeenCalledWith(PARTNER_ID, 'triage');
    const body = (await res.json()) as { data: { operations: Array<{ withinCeiling: boolean }> } };
    // ceiling's toolAllowlist is empty, so the draft's tool falls outside it.
    expect(body.data.operations[0]!.withinCeiling).toBe(false);
  });

  it('does not resolve a ceiling for a partner-scope caller previewing its own partner-wide draft (its own row IS the ceiling)', async () => {
    const res = await previewRequest(
      buildApp(false, { scope: 'partner', partnerId: PARTNER_ID, orgId: null }),
      { kind: 'triage', mode: 'shadow', toolAllowlist: ['manage_services:restart'], ownerScope: 'partner' },
    );

    expect(res.status).toBe(200);
    expect(loadPartnerBaselineCeilingMock).not.toHaveBeenCalled();
    const body = (await res.json()) as { data: { operations: Array<{ withinCeiling: boolean }> } };
    expect(body.data.operations[0]!.withinCeiling).toBe(true);
  });

  it('does not resolve a ceiling for an org-scoped caller previewing a partner-wide draft', async () => {
    const res = await previewRequest(
      buildApp(false, { partnerId: PARTNER_ID }),
      { kind: 'triage', mode: 'shadow', toolAllowlist: [], ownerScope: 'partner' },
    );

    expect(res.status).toBe(200);
    expect(loadPartnerBaselineCeilingMock).not.toHaveBeenCalled();
  });

  it('resolves the ceiling through the ORG\'s partner for a system-scope caller previewing an org-owned draft (#5089 review)', async () => {
    // A system session carries no partnerId of its own; POST / (createAgent
    // -> scriptAuthorization.ts) resolves the org's partner and enforces its
    // baseline, so the preview must read the same ceiling or the review card
    // promises an unattended run the create then 422s.
    resolveOrgPartnerIdMock.mockResolvedValueOnce(PARTNER_ID);
    loadPartnerBaselineCeilingMock.mockResolvedValueOnce({ toolAllowlist: [], supervisedActionKeys: [], scriptIds: [] });

    const res = await previewRequest(
      buildApp(false, { scope: 'system', partnerId: null, orgId: null, canAccessOrg: () => true }),
      { kind: 'triage', mode: 'shadow', toolAllowlist: ['manage_services:restart'], ownerScope: 'organization', orgId: ORG_ID },
    );

    expect(res.status).toBe(200);
    expect(resolveOrgPartnerIdMock).toHaveBeenCalledWith(ORG_ID);
    expect(loadPartnerBaselineCeilingMock).toHaveBeenCalledWith(PARTNER_ID, 'triage');
    const body = (await res.json()) as { data: { operations: Array<{ withinCeiling: boolean }> } };
    expect(body.data.operations[0]!.withinCeiling).toBe(false);
  });

  it('does not resolve a ceiling for a system-scope caller previewing an org draft whose org it cannot read (a preview never writes; the create fails closed instead)', async () => {
    resolveOrgPartnerIdMock.mockResolvedValueOnce(null);

    const res = await previewRequest(
      buildApp(false, { scope: 'system', partnerId: null, orgId: null, canAccessOrg: () => true }),
      { kind: 'triage', mode: 'shadow', toolAllowlist: [], ownerScope: 'organization', orgId: ORG_ID },
    );

    expect(res.status).toBe(200);
    expect(loadPartnerBaselineCeilingMock).not.toHaveBeenCalled();
  });

  it('surfaces resolveOrgId\'s error for a system-scope caller previewing an org draft without naming the org, like every other route here (#5089 review)', async () => {
    const res = await previewRequest(
      buildApp(false, { scope: 'system', partnerId: null, orgId: null, canAccessOrg: () => true }),
      { kind: 'triage', mode: 'shadow', toolAllowlist: [], ownerScope: 'organization' },
    );

    expect(res.status).toBe(400);
    expect(resolveOrgPartnerIdMock).not.toHaveBeenCalled();
    expect(loadPartnerBaselineCeilingMock).not.toHaveBeenCalled();
  });

  it('does not resolve a ceiling when the caller carries no partnerId at all (self-hosted)', async () => {
    const res = await previewRequest(
      buildApp(false, { partnerId: null }),
      { kind: 'triage', mode: 'shadow', toolAllowlist: [], ownerScope: 'organization' },
    );

    expect(res.status).toBe(200);
    expect(loadPartnerBaselineCeilingMock).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Task 5 route half (#5049) — org rows cannot add supervisedActionKeys
// outside the four-eyes grant executor. Mirrors the
// InvalidSupervisedActionKeysError 422 mapping test above; the guard's own
// unit coverage (assertOrgRowSupervisedKeysGrantOnly) lives in
// agentService.test.ts.
// ---------------------------------------------------------------------------

describe('mapError — org-row supervised keys are grant-only (spec §4.4, #5049)', () => {
  it('maps SupervisedKeysGrantOnlyError to a 422 naming exactly which keys were rejected and why', async () => {
    const jsonMock = vi.fn((body: unknown, status: number) => ({ body, status }));
    const ctx = { json: jsonMock } as unknown as Parameters<typeof mapError>[0];
    const rejected = [{ key: 'manage_services:restart', reason: 'grant_only' as const }];

    mapError(ctx, new SupervisedKeysGrantOnlyError(rejected));

    expect(jsonMock).toHaveBeenCalledWith(
      expect.objectContaining({
        code: 'supervised_keys_grant_only',
        rejected,
      }),
      422,
    );
  });
});

// #5380 — Settings → AI Agents showed a "Running" badge for every enabled
// agent while `BREEZE_AI_AGENTS_ENABLED` was unset on US prod, so every
// trigger was a silent no-op and the page said nothing. The list response is
// the page's only read, so the subsystem state rides along with it.
describe('GET /ai-agents — system block (#5380)', () => {
  beforeEach(() => {
    listAgentsMock.mockResolvedValue([agentRow({ disabledAt: null })]);
    selectDistinctOnMock.mockReturnValue(distinctChain([]));
    loadPartnerBaselineKindsMock.mockResolvedValue(new Set());
    readAiKillStateMock.mockResolvedValue({ killed: false, epoch: 1 });
    readAgentRunSkipSummaryMock.mockResolvedValue(null);
    delete process.env.BREEZE_AI_AGENTS_ENABLED;
  });

  it('reports the subsystem as disabled — and names the env var — when the flag is unset', async () => {
    const res = await buildApp().request('/ai-agents');

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.system).toMatchObject({
      enabled: false,
      envFlagEnabled: false,
      envFlagName: 'BREEZE_AI_AGENTS_ENABLED',
      killSwitchEngaged: false,
    });
  });

  it('reports the subsystem as enabled when the flag is set and the DB kill switch is clear', async () => {
    process.env.BREEZE_AI_AGENTS_ENABLED = 'true';

    const res = await buildApp().request('/ai-agents');

    const body = await res.json();
    expect(body.system).toMatchObject({ enabled: true, envFlagEnabled: true, killSwitchEngaged: false });
  });

  it('reports NOT enabled when the DB kill switch is engaged even with the env flag on', async () => {
    process.env.BREEZE_AI_AGENTS_ENABLED = 'true';
    readAiKillStateMock.mockResolvedValue({ killed: true, epoch: 4 });

    const res = await buildApp().request('/ai-agents');

    const body = await res.json();
    expect(body.system).toMatchObject({ enabled: false, envFlagEnabled: true, killSwitchEngaged: true });
  });

  it('passes the caller-visible orgs to the skip summary and returns it verbatim', async () => {
    readAgentRunSkipSummaryMock.mockResolvedValue({
      retentionHours: 48,
      total: 12,
      reasons: [{ reason: 'kill_switch_off', count: 12, firstAt: null, lastAt: null }],
    });

    const res = await buildApp().request('/ai-agents');

    expect(readAgentRunSkipSummaryMock).toHaveBeenCalledWith([ORG_ID]);
    const body = await res.json();
    expect(body.system.skips).toMatchObject({ total: 12 });
    expect(body.system.skips.reasons[0].reason).toBe('kill_switch_off');
  });

  it('scopes the skip summary to a partner caller\'s accessible orgs', async () => {
    await buildApp(false, {
      scope: 'partner', orgId: null, partnerId: PARTNER_ID, accessibleOrgIds: [ORG_ID, OTHER_ORG_ID],
    }).request('/ai-agents');

    expect(readAgentRunSkipSummaryMock).toHaveBeenCalledWith([ORG_ID, OTHER_ORG_ID]);
  });

  // Review finding (#5681): the route documents that a system-scoped caller
  // (accessibleOrgIds === null) must NOT fan the summary out across every
  // tenant on the platform. That contract had no test.
  it('never fans the skip summary out for a system-scoped caller', async () => {
    await buildApp(false, {
      scope: 'system', orgId: null, partnerId: null, accessibleOrgIds: null,
    }).request('/ai-agents');

    expect(readAgentRunSkipSummaryMock).toHaveBeenCalledWith([]);
  });

  it('reports skips as null (unknown) rather than zero when the counter store is unreachable', async () => {
    readAgentRunSkipSummaryMock.mockResolvedValue(null);

    const res = await buildApp().request('/ai-agents');

    const body = await res.json();
    expect(body.system.skips).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Task 10 (execution-plane W01, spec §5.2/§8, reconciliation R6): the per-run
// artifact list is registered INSIDE aiAgentsRoutes, immediately above
// GET /runs/:runId, rather than as a second router mounted at the same
// '/ai/agents' prefix in index.ts — see aiArtifacts.ts's header comment and
// the plan's R6 note for why (the #4189 shape: precedence hidden in mount
// order rather than local to the file that owns both paths).
// ---------------------------------------------------------------------------

function artifactDto(overrides: Record<string, unknown> = {}) {
  return {
    id: ART_ID,
    runId: RUN_ID,
    sessionId: null,
    kind: 'input_capture',
    name: 'search_logs.json',
    contentType: 'application/json',
    bytes: 7,
    sha256: 'a'.repeat(64),
    headPreview: '{"a":1}',
    tailPreview: '{"a":1}',
    sourceDeviceId: null,
    createdByTool: 'search_logs',
    expiresAt: '2026-11-15T00:00:00.000Z',
    createdAt: '2026-10-16T00:00:00.000Z',
    downloadPath: `/api/v1/ai/artifacts/${ART_ID}`,
    ...overrides,
  };
}

describe('GET /ai-agents/runs/:runId/artifacts (execution-plane W01, reconciliation R6)', () => {
  it('returns DTOs with no blobKey and a download path each', async () => {
    listArtifactsForAuthMock.mockResolvedValue([{ id: ART_ID }]);
    toArtifactDtoMock.mockReturnValue(artifactDto());

    const res = await buildApp().request(`/ai-agents/runs/${RUN_ID}/artifacts`);

    expect(res.status).toBe(200);
    const body = await res.json() as { data: Array<Record<string, unknown>> };
    expect(body.data).toHaveLength(1);
    expect(Object.keys(body.data[0]!)).not.toContain('blobKey');
    expect(body.data[0]!.downloadPath).toBe(`/api/v1/ai/artifacts/${ART_ID}`);
    expect(listArtifactsForAuthMock).toHaveBeenCalledWith(RUN_ID, expect.anything());
  });

  it("returns an empty list — not a 404 — for a run with no artifacts or another org's run", async () => {
    listArtifactsForAuthMock.mockResolvedValue([]);
    const res = await buildApp().request(`/ai-agents/runs/${RUN_ID}/artifacts`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: [] });
  });

  it('400s a non-uuid runId without querying', async () => {
    const res = await buildApp().request('/ai-agents/runs/not-a-uuid/artifacts');
    expect(res.status).toBe(400);
    expect(listArtifactsForAuthMock).not.toHaveBeenCalled();
  });

  it('is gated on ai_agents:read', async () => {
    hasPermMock.mockReturnValue(false);
    const res = await buildApp().request(`/ai-agents/runs/${RUN_ID}/artifacts`);
    expect(res.status).toBe(403);
    expect(listArtifactsForAuthMock).not.toHaveBeenCalled();
  });

  // THE PRECEDENCE ASSERTION. Both paths live in one router, so registration
  // order inside this file is the only thing that separates them — and that
  // order is what #4189 got wrong when a sibling path was owned by a
  // different app.
  //
  // Deviation from the plan's draft (genuine bug, fixed minimally, property
  // kept): the plan's version asserted the run-DETAIL body lacks a `data`
  // key. It doesn't — `GET /runs/:runId` also wraps its payload as
  // `{ data: <trace> }` (aiAgents.ts, the `buildRunTrace` return). The
  // discriminating property is the SHAPE of `data` (array of artifact DTOs
  // vs. a single run-trace object with no `downloadPath`), not the mere
  // presence of the envelope key — so that is what this asserts instead.
  it('routes /runs/<uuid>/artifacts to the LIST and /runs/<uuid> to the run DETAIL', async () => {
    listArtifactsForAuthMock.mockResolvedValue([]);
    const app = buildApp();

    const list = await app.request(`/ai-agents/runs/${RUN_ID}/artifacts`);
    expect(list.status).toBe(200);
    const listBody = await list.json() as { data: unknown };
    expect(Array.isArray(listBody.data)).toBe(true);
    expect(listArtifactsForAuthMock).toHaveBeenCalledTimes(1);

    selectMock.mockReturnValueOnce(selectChain([runRow({ sessionId: null, intentIds: [] })]));
    const detail = await app.request(`/ai-agents/runs/${RUN_ID}`);
    expect(detail.status).toBe(200);
    const detailBody = await detail.json() as { data: Record<string, unknown> };
    expect(Array.isArray(detailBody.data)).toBe(false);
    expect(detailBody.data).not.toHaveProperty('downloadPath');
    expect(listArtifactsForAuthMock).toHaveBeenCalledTimes(1);   // detail did not hit the list
  });
});

describe('partner-owned AI agent run scope', () => {
  it.each(['POST', 'PATCH'])('%s refuses partner group triggers with 400 before persisting', async (method) => {
    const { createAgent, updateAgent } = await import('../services/aiAgents/agentService');
    vi.mocked(findPartnerOwnedGroupIds).mockResolvedValueOnce([AGENT_ID]);
    const res = await buildApp().request(method === 'POST' ? '/ai-agents' : `/ai-agents/${AGENT_ID}`, {
      method,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...(method === 'POST' ? { kind: 'triage', name: 'Triage' } : {}), triggers: { deviceGroupIds: [AGENT_ID] } }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'PARTNER_GROUP_TARGET_UNSUPPORTED', groupIds: [AGENT_ID] });
    expect(createAgent).not.toHaveBeenCalled();
    expect(updateAgent).not.toHaveBeenCalled();
    expect(findPartnerOwnedGroupIds).toHaveBeenCalledWith([AGENT_ID]);
  });
});

// ---------------------------------------------------------------------------
// #12951 — POST /ai-agents/runs/:runId/cancel. Gated exactly like the manual
// trigger (ai_agents:write + MFA, the run's org and site), and only a person
// at an interactive session may stop a run.
// ---------------------------------------------------------------------------
describe('POST /ai-agents/runs/:runId/cancel (#12951)', () => {
  const PERSON = { principal: { kind: 'user_session' } };

  function stop(app: Hono, runId = RUN_ID) {
    return app.request(`/ai-agents/runs/${runId}/cancel`, { method: 'POST' });
  }

  function visibleRun(overrides: Record<string, unknown> = {}) {
    return { id: RUN_ID, orgId: ORG_ID, agentId: AGENT_ID, status: 'running', ...overrides };
  }

  it('stops a live run and audits the person, the run and the reason', async () => {
    selectMock.mockReturnValueOnce(selectChain([visibleRun()]));
    stopAgentRunMock.mockResolvedValueOnce({ kind: 'stopped', from: 'running', orgId: ORG_ID, agentId: AGENT_ID });

    const res = await stop(buildApp(false, PERSON));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { runId: RUN_ID, status: 'cancelled', previousStatus: 'running' } });
    expect(stopAgentRunMock).toHaveBeenCalledWith(RUN_ID, 'stopped_by_user');
    expect(writeRouteAuditMock).toHaveBeenCalledTimes(1);
    expect(writeRouteAuditMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      orgId: ORG_ID,
      action: 'ai_agent.run.stop',
      resourceType: 'ai_agent_run',
      resourceId: RUN_ID,
      result: 'success',
      details: { reason: 'stopped_by_user', previousStatus: 'running', agentId: AGENT_ID },
    }));
  });

  it('answers 409 run_not_live for a run that already ended, and audits nothing (stopping twice is harmless)', async () => {
    selectMock.mockReturnValueOnce(selectChain([visibleRun({ status: 'cancelled' })]));
    stopAgentRunMock.mockResolvedValueOnce({ kind: 'not_live', status: 'cancelled' });

    const res = await stop(buildApp(false, PERSON));

    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'Run is not live', code: 'run_not_live', status: 'cancelled' });
    expect(writeRouteAuditMock).not.toHaveBeenCalled();
  });

  it('applies the org and site ceiling to the run lookup and answers 404 for a run the caller cannot see', async () => {
    let where: unknown;
    selectMock.mockReturnValueOnce(selectChain([], (predicate) => { where = predicate; }));
    const { orgCondition } = buildOrgAccessClosures([ORG_ID]);

    const res = await stop(buildApp(false, { ...PERSON, allowedSiteIds: [SITE_ID], orgCondition }));

    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'Run not found' });
    expect(sqlParams(where)).toEqual(expect.arrayContaining([SITE_ID, ORG_ID]));
    expect(stopAgentRunMock).not.toHaveBeenCalled();
    expect(writeRouteAuditMock).not.toHaveBeenCalled();
  });

  it('requires ai_agents:write, the manual trigger\'s permission', async () => {
    hasPermMock.mockImplementation((resource: string, action: string) => resource !== 'ai_agents' || action !== 'write');

    const res = await stop(buildApp(false, PERSON));

    expect(res.status).toBe(403);
    expect(hasPermMock).toHaveBeenCalledWith('ai_agents', 'write');
    expect(stopAgentRunMock).not.toHaveBeenCalled();
  });

  it('requires MFA, as the manual trigger does', async () => {
    mfaOkMock.mockReturnValue(false);

    const res = await stop(buildApp(false, PERSON));

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'MFA required', code: 'MFA_REQUIRED' });
    expect(stopAgentRunMock).not.toHaveBeenCalled();
  });

  it.each([
    ['an AI agent', { kind: 'ai_agent', agentId: AGENT_ID, runId: RUN_ID }],
    ['an API key', { kind: 'api_key', apiKeyId: 'k1' }],
    ['an MCP OAuth grant', { kind: 'oauth_grant', grantId: 'g1' }],
  ])('refuses %s: only a person at an interactive session can stop a run', async (_label, principal) => {
    const res = await stop(buildApp(false, { principal }));

    expect(res.status).toBe(403);
    expect(selectMock).not.toHaveBeenCalled();
    expect(stopAgentRunMock).not.toHaveBeenCalled();
  });

  it('rejects a non-uuid run id without touching the database', async () => {
    const res = await stop(buildApp(false, PERSON), 'not-a-uuid');

    expect(res.status).toBe(404);
    expect(selectMock).not.toHaveBeenCalled();
  });
});

describe('toolCapabilitiesChosen and ungrantedOperationCount (agent tool grants W2, #13236)', () => {
  beforeEach(() => {
    selectDistinctOnMock.mockReturnValue(distinctChain([]));
    loadEnabledBaselineCadencesMock.mockResolvedValue([]);
  });

  it('GET /:id returns toolCapabilitiesChosen', async () => {
    getAgentMock.mockResolvedValueOnce(agentRow({ disabledAt: null, toolCapabilitiesChosen: ['alerts_monitoring', 'tickets'] }));
    const res = await buildApp().request(`/ai-agents/${AGENT_ID}`);
    expect(res.status).toBe(200);
    expect((await res.json()).data.toolCapabilitiesChosen).toEqual(['alerts_monitoring', 'tickets']);
  });

  it('GET / carries each row its own count from ONE loader call over the page rows, null preserved', async () => {
    const rows = [
      agentRow({ id: AGENT_ID, disabledAt: null, toolCapabilitiesChosen: ['tickets'] }),
      agentRow({ id: OTHER_ORG_ID, disabledAt: null, kind: 'patch', toolCapabilitiesChosen: ['tickets'] }),
      agentRow({ id: RUN_ID, disabledAt: null, kind: 'helpdesk' }),
    ];
    listAgentsMock.mockResolvedValueOnce(rows);
    loadUngrantedOperationCountsMock.mockResolvedValueOnce(new Map([[AGENT_ID, 1], [OTHER_ORG_ID, null], [RUN_ID, 0]]));

    const res = await buildApp().request('/ai-agents');

    expect(res.status).toBe(200);
    expect(loadUngrantedOperationCountsMock).toHaveBeenCalledTimes(1);
    expect(loadUngrantedOperationCountsMock).toHaveBeenCalledWith(rows);
    const body = await res.json();
    const byId = (id: string) => body.data.find((r: { id: string }) => r.id === id);
    expect(byId(AGENT_ID).ungrantedOperationCount).toBe(1);
    expect(byId(OTHER_ORG_ID).ungrantedOperationCount).toBeNull();
    expect(byId(RUN_ID).ungrantedOperationCount).toBe(0);
    expect(byId(AGENT_ID).toolCapabilitiesChosen).toEqual(['tickets']);
  });

  it('a row the loader did not answer reports null, never a guessed 0', async () => {
    listAgentsMock.mockResolvedValueOnce([agentRow({ disabledAt: null })]);
    loadUngrantedOperationCountsMock.mockResolvedValueOnce(new Map());
    const res = await buildApp().request('/ai-agents');
    expect((await res.json()).data[0].ungrantedOperationCount).toBeNull();
  });

  it("a system caller (no partner of its own) gets the same counts: the loader is keyed on the rows, not the caller", async () => {
    const rows = [agentRow({ id: AGENT_ID, disabledAt: null, toolCapabilitiesChosen: ['tickets'] })];
    listAgentsMock.mockResolvedValue(rows);
    loadUngrantedOperationCountsMock.mockResolvedValue(new Map([[AGENT_ID, 2]]));

    const asPartner = await (await buildApp(false, { scope: 'partner', partnerId: PARTNER_ID }).request('/ai-agents')).json();
    const asSystem = await (await buildApp(false, { scope: 'system', partnerId: null, orgId: null }).request('/ai-agents')).json();

    expect(asPartner.data[0].ungrantedOperationCount).toBe(2);
    expect(asSystem.data[0].ungrantedOperationCount).toBe(2);
    for (const call of loadUngrantedOperationCountsMock.mock.calls) expect(call).toEqual([rows]);
  });

  it('POST with an unknown capability id → 400 unknown_tool_capability naming the ids', async () => {
    const { createAgent } = await import('../services/aiAgents/agentService');
    vi.mocked(createAgent).mockRejectedValueOnce(new UnknownToolCapabilityError(['no_such_capability']));
    const res = await buildApp().request('/ai-agents', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'triage', name: 'Triage', toolCapabilitiesChosen: ['no_such_capability'] }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'unknown_tool_capability', unknown: ['no_such_capability'] });
  });

  it('a refused allowlist entry → 400 unknown_tool_allowlist_entry naming the entries (#13197)', async () => {
    updateAgentMock.mockRejectedValueOnce(new UnknownAllowlistEntryError(['restart_spooler']));
    const res = await buildApp().request(`/ai-agents/${AGENT_ID}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ toolAllowlist: ['restart_spooler'] }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'unknown_tool_allowlist_entry', unknown: ['restart_spooler'] });
  });

  it('PATCH with an unknown capability id → 400 unknown_tool_capability', async () => {
    updateAgentMock.mockRejectedValueOnce(new UnknownToolCapabilityError(['bogus']));
    const res = await buildApp().request(`/ai-agents/${AGENT_ID}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ toolCapabilitiesChosen: ['bogus'] }),
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'unknown_tool_capability', unknown: ['bogus'] });
  });

  it('POST passes the parsed list through to createAgent', async () => {
    const { createAgent } = await import('../services/aiAgents/agentService');
    vi.mocked(createAgent).mockResolvedValueOnce(agentRow({ toolCapabilitiesChosen: ['tickets'] }) as never);
    const res = await buildApp().request('/ai-agents', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'triage', name: 'Triage', toolCapabilitiesChosen: ['tickets'] }),
    });
    expect(res.status).toBe(201);
    expect(vi.mocked(createAgent).mock.calls[0]?.[2]).toMatchObject({ toolCapabilitiesChosen: ['tickets'] });
    expect((await res.json()).data.toolCapabilitiesChosen).toEqual(['tickets']);
  });
});

describe('the record a run started from', () => {
  const ALERT_ID = '12121212-1212-4121-8121-121212121212';
  const TICKET_ID = '34343434-3434-4343-8343-343434343434';
  const CATEGORY_ID = '56565656-5656-4565-8565-565656565656';
  const OTHER_ORG = '78787878-7878-4787-8787-787878787878';
  const ALERTS_READ = { resource: 'alerts', action: 'read' };
  const TICKETS_READ = { resource: 'tickets', action: 'read' };
  const listRow = (overrides: Record<string, unknown>) => ({
    id: RUN_ID, agentId: AGENT_ID, agentName: 'Triage', orgId: ORG_ID, orgName: 'Acme Corp', deviceId: null,
    status: 'completed', triggerKind: 'alert', profile: 'full', runVerdict: null, alertId: null, ticketId: null,
    queuedAt: new Date('2026-08-28T10:00:00.000Z'), queuedAtRaw: '2026-08-28T10:00:00.000000Z',
    startedAt: null, finishedAt: null, costCents: 0, ...overrides,
  });
  const alertRow = (overrides: Record<string, unknown> = {}) => ({
    id: ALERT_ID, orgId: ORG_ID, title: 'Disk almost full', deviceId: DEVICE_ID, topologySiteId: null, ...overrides,
  });
  const ticketRow = (overrides: Record<string, unknown> = {}) => ({
    id: TICKET_ID, orgId: ORG_ID, number: 'T-1042', subject: 'Printer is offline', deviceId: null, ...overrides,
  });
  const twoRuns = [
    listRow({ alertId: ALERT_ID }),
    listRow({ id: 'cccccccc-cccc-4ccc-8ccc-000000000002', triggerKind: 'ticket', ticketId: TICKET_ID }),
  ];

  it('names the alert and the ticket of the listed runs', async () => {
    selectMock
      .mockReturnValueOnce(selectChain(twoRuns))
      .mockReturnValueOnce(selectChain([alertRow()]))
      .mockReturnValueOnce(selectChain([ticketRow()]));
    const res = await buildApp(false, {}, [ALERTS_READ, TICKETS_READ]).request('/ai-agents/runs');
    const parsed = runListResponseSchema.parse(await res.json());
    expect(parsed.data.map((run) => run.triggerRecord)).toEqual([
      { kind: 'alert', id: ALERT_ID, number: null, title: 'Disk almost full' },
      { kind: 'ticket', id: TICKET_ID, number: 'T-1042', title: 'Printer is offline' },
    ]);
  });

  it('reads and names neither without the permission to read it', async () => {
    selectMock.mockReturnValueOnce(selectChain(twoRuns));
    const res = await buildApp(false, {}, []).request('/ai-agents/runs');
    const parsed = runListResponseSchema.parse(await res.json());
    expect(parsed.data.map((run) => run.triggerRecord)).toEqual([null, null]);
    expect(selectMock).toHaveBeenCalledTimes(1);
  });

  it('asks for tickets only when alerts may not be read', async () => {
    selectMock
      .mockReturnValueOnce(selectChain(twoRuns))
      .mockReturnValueOnce(selectChain([ticketRow()]));
    const res = await buildApp(false, {}, [TICKETS_READ]).request('/ai-agents/runs');
    const parsed = runListResponseSchema.parse(await res.json());
    expect(parsed.data.map((run) => run.triggerRecord?.kind ?? null)).toEqual([null, 'ticket']);
    expect(selectMock).toHaveBeenCalledTimes(2);
  });

  it('does not name a record of another organization than the run', async () => {
    selectMock
      .mockReturnValueOnce(selectChain(twoRuns))
      .mockReturnValueOnce(selectChain([alertRow({ orgId: OTHER_ORG })]))
      .mockReturnValueOnce(selectChain([ticketRow({ orgId: OTHER_ORG })]));
    const res = await buildApp(false, {}, [ALERTS_READ, TICKETS_READ]).request('/ai-agents/runs');
    const parsed = runListResponseSchema.parse(await res.json());
    expect(parsed.data.map((run) => run.triggerRecord)).toEqual([null, null]);
  });

  it('does not name an alert of a site the caller may not see, and narrows the tickets by site', async () => {
    let ticketWhere: unknown;
    const subquery = selectChain([]);
    selectMock
      .mockReturnValueOnce(selectChain(twoRuns))
      .mockReturnValueOnce(selectChain([alertRow({ deviceId: null, topologySiteId: OTHER_ORG })]))
      // the device subquery of the ticket site condition
      .mockReturnValueOnce(subquery)
      .mockReturnValueOnce(selectChain([], (predicate) => { ticketWhere = predicate; }));
    const res = await buildApp(false, { allowedSiteIds: [SITE_ID] }, [ALERTS_READ, TICKETS_READ]).request('/ai-agents/runs');
    const parsed = runListResponseSchema.parse(await res.json());
    expect(parsed.data.map((run) => run.triggerRecord)).toEqual([null, null]);
    expect(ticketWhere).toBeDefined();
  });

  it('names the ticket on the run record', async () => {
    selectMock.mockReturnValue(selectChain([]));
    selectMock.mockReturnValueOnce(selectChain([runRow({
      sessionId: null, intentIds: [], triggerKind: 'ticket', ticketId: TICKET_ID,
    })]));
    // intents, drafts, then the ticket itself
    selectMock.mockReturnValueOnce(selectChain([]));
    selectMock.mockReturnValueOnce(selectChain([]));
    selectMock.mockReturnValueOnce(selectChain([ticketRow()]));
    const res = await buildApp(false, {}, [TICKETS_READ]).request(`/ai-agents/runs/${RUN_ID}`);
    const parsed = runDetailResponseSchema.parse(await res.json());
    expect(parsed.data.triggerRecord).toEqual({
      kind: 'ticket', id: TICKET_ID, number: 'T-1042', title: 'Printer is offline',
    });
  });

  describe('the suggested category', () => {
    const triageRun = runRow({
      sessionId: null, intentIds: [], triggerKind: 'ticket', ticketId: null,
      outcome: {
        executedActions: [], proposedActions: [], deniedActions: [], toolExecutionCount: 0,
        ticketProposal: { version: 1, summary: 'Printer', fields: { categoryId: { value: CATEGORY_ID, confidence: 0.8 } } },
      },
    });
    const read = async (authOverrides: Record<string, unknown>, granted: Array<{ resource: string; action: string }>) => {
      let categoryWhere: unknown;
      // Reads left over from a case that asked for no category.
      selectMock.mockReset();
      selectMock.mockReturnValue(selectChain([]));
      selectMock.mockReturnValueOnce(selectChain([triageRun]));
      selectMock.mockReturnValueOnce(selectChain([])); // intents
      selectMock.mockReturnValueOnce(selectChain([])); // drafts
      selectMock.mockReturnValueOnce(selectChain([{ name: 'Hardware' }], (predicate) => { categoryWhere = predicate; }));
      resolveOrgPartnerIdMock.mockResolvedValue(PARTNER_ID);
      const res = await buildApp(false, authOverrides, granted).request(`/ai-agents/runs/${RUN_ID}`);
      const parsed = runDetailResponseSchema.parse(await res.json());
      return { name: parsed.data.ticketProposal?.categoryName, categoryWhere };
    };

    it('is named, from the categories of the partner of the run', async () => {
      const { name, categoryWhere } = await read({}, [TICKETS_READ]);
      expect(name).toBe('Hardware');
      expect(sqlParams(categoryWhere)).toEqual(expect.arrayContaining([CATEGORY_ID, PARTNER_ID]));
      // A user of the organization sees only the categories in use.
      expect(sqlParams(categoryWhere)).toContain(true);
    });

    it('is named for a partner user also when the category is retired', async () => {
      const { name, categoryWhere } = await read({ scope: 'partner', partnerId: PARTNER_ID, partnerOrgAccess: 'all' }, [TICKETS_READ]);
      expect(name).toBe('Hardware');
      expect(sqlParams(categoryWhere)).toEqual(expect.arrayContaining([CATEGORY_ID, PARTNER_ID]));
      expect(sqlParams(categoryWhere)).not.toContain(true);
    });

    it('is not named without the permission to read tickets', async () => {
      expect((await read({}, [])).name).toBeUndefined();
    });

    it('is not named for a partner user limited to some organizations', async () => {
      const { name } = await read({ scope: 'partner', partnerId: PARTNER_ID, partnerOrgAccess: 'selected' }, [TICKETS_READ]);
      expect(name).toBeUndefined();
    });
  });
});
