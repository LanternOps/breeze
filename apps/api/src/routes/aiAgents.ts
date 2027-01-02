import { findPartnerOwnedGroupIds, partnerGroupTargetRefusal } from '../services/deviceGroupOwnership';
import { runVerdictSql } from '../services/aiAgents/runVerdict';
import { checkRunListFilters, runListFilterConditions, runListFilterShape } from '../services/aiAgents/runListFilters';
import { randomUUID } from 'node:crypto';
import { Hono, type Context } from 'hono';
import { z } from 'zod';
import { and, asc, desc, eq, inArray, isNotNull, isNull, or, sql, type SQL } from 'drizzle-orm';
import {
  AI_AGENT_GRADUATION_BY_ORG_LIMIT,
  AI_AGENT_IMPACT_REBUILD_DAYS,
  AI_AGENT_IMPACT_REBUILD_MAX_ORGS,
  AI_AGENT_KINDS,
  AI_AGENT_LIMIT_DEFAULTS,
  AI_AGENT_RUN_CHAIN_MAX_STEPS,
  AI_AGENT_RUN_DTO_SCHEMA_VERSION,
  AI_AGENT_RUN_STATUSES,
  type AgentRunVerdict,
  type AiAgentDto,
  type AiAgentGraduationByOrgDto,
  type AiAgentGraduationDto,
  type AiAgentRunListItemDto,
  type AiAgentRunStatus,
  type AiAgentsSystemStatusDto,
  type ExposureBudgetDto,
  createAiAgentSchema,
  impactMeasuredQuerySchema,
  impactQuerySchema,
  impactRebuildQuerySchema,
  impactWeightsSchema,
  nextCronOccurrenceAt,
  previewAiAgentSchema,
  promoteSupervisedKeyRequestSchema,
  revokeSupervisedKeyRequestSchema,
  triggerAgentRunSchema,
  WISP_PILOT_OP_KEY,
  updateAiAgentSchema,
  type AgentCeilingDto,
} from '@breeze/shared';
import { zValidator } from '../lib/validation';
import { selectRunIntentsForCaller } from '../services/aiAgents/runIntentsForCaller';
import { db, runOutsideDbContext, withDbTransaction, withSystemDbAccessContext } from '../db';
import {
  actionIntents, aiAgentGraduation, aiAgentRuns, aiAgents, aiToolExecutions, devices, organizations,
  reportRuns, reports, sites, ticketDrafts, users, wispGrants, type AiAgentRow,
} from '../db/schema';
import { authMiddleware, isInteractiveUserSession, isPartnerServicePrincipal, requireInteractiveSession, requireMfa, requirePermission, requireScope, withAuthDbAccessContext, type AuthContext } from '../middleware/auth';
import { policyDecideEnabled, wispEvidenceEnabled } from '../config/env';
import { runSiteScopeCondition } from '../services/aiAgentRunSiteScope';
import { loadRunTriggerRecords, loadSuggestedCategoryName } from './aiAgentsRecordNames';
import {
  canManagePartnerWidePolicies,
  PARTNER_WIDE_WRITE_DENIED_MESSAGE,
  PartnerWideWriteDeniedError,
} from '../services/partnerWideAccess';
import { AgentAccessDeniedError, AgentSiteCeilingDeniedError, assertAgentWriteAllowed } from '../services/aiAgents/access';
import { AgentModelNotAllowedError } from '../services/aiAgents/agentModelErrors';
import { ResearchAgentEditError } from '../services/aiAgents/researchAgentEdit';
import { TroubleshootAgentEditError } from '../services/aiAgents/troubleshootAgentEdit';
import { canMutateOrgWideGovernance, SITE_CEILING_WRITE_DENIED_MESSAGE } from '../services/siteCeilingAccess';
import { getCircuitState, listOpenCircuits, resetCircuit } from '../services/aiAgents/agentCircuit';
import { loadAgentSpendToday } from '../services/aiAgents/dailyBudgetShare';
import { normalizeSiteAllowlist } from '../services/siteAllowlist';
import { readAiKillState } from '../services/aiKillState';
import { readAgentRunSkipSummary } from '../services/aiAgents/skipVisibility';
import { AI_AGENTS_ENV_FLAG_NAME, aiAgentsEnvFlagEnabled } from '../services/aiAgents/subsystemState';
import { enqueueImpactRollupForOrgs } from '../jobs/aiAgentImpactRollup';
import { loadImpactSummary } from '../services/aiAgents/impactQuery';
import { loadMeasuredImpact } from '../services/aiAgents/impactMeasured';
import { loadHelpdeskImpact } from '../services/aiAgents/impactHelpdesk';
import { loadImpactSpend } from '../services/aiAgents/impactSpend';
import { lastCompleteUtcDay, shiftUtcDay } from '../services/aiAgents/impactRollup';
import {
  ImpactPartnerNotFoundError,
  ImpactPartnerUnresolvedError,
  resolveImpactPartnerId,
  saveImpactWeights,
} from '../services/aiAgents/impactWeights';
import {
  createAgent, disableAgent, getAgent, listAgents, recordAgentMutation, updateAgent, withAgentRowLocked,
  ActPrerequisitesNotMetError, AgentInvariantError, AgentKindConflictError,
  InvalidSupervisedActionKeysError, SupervisedKeysGrantOnlyError, ModeNotAllowedForKindError,
  UnknownAllowlistEntryError, UnknownToolCapabilityError, UnsupportedAgentModeError,
} from '../services/aiAgents/agentService';
import { loadUngrantedOperationCounts } from '../services/aiAgents/toolGrantReview';
import { InvalidScriptIdsError } from '../services/aiAgents/scriptAuthorization';
import { buildAgentToolCatalog } from '../services/aiAgents/agentToolCatalog';
import { buildAgentPreview } from '../services/aiAgents/agentPreview';
import {
  loadPartnerBaselineCeiling,
  loadPartnerBaselineKinds,
  resolveEffectiveAgent,
  resolveEffectiveAgentSystem,
  resolveOrgPartnerId,
} from '../services/aiAgents/effectivePolicy';
import { loadActOpReliability, loadGraduationRows } from '../services/aiAgents/graduationService';
import { demoteSupervisedKey } from '../services/aiAgents/supervisedKeyDemote';
import { revokeWispPromotionByOperator, WISP_BASELINE_AGENT_KIND } from '../services/wisp/promotions';
import { listPolicyDecidableKeyEntries } from '../services/actionIntents/policyDecidable';
import { ActionIntentError, createActionIntent } from '../services/actionIntents/intentService';
import { computeExposureBudget } from '../services/actionIntents/exposureBudget';
import { createAndEnqueueAgentRun } from '../services/aiAgents/runService';
import { RUN_STOP_AUDIT_ACTION, stopAgentRun } from '../services/aiAgents/runStop';
import { InvalidAgentRecipientsError } from '../services/aiAgents/recipients';
import { SUPPORTED_AGENT_MODES } from '../services/aiAgents/constants';
import { findingsToReviewSql, summaryExcerpt } from '../services/aiAgents/runFindings';
import { buildRunTrace } from '../services/aiAgents/runTrace';
import { recordVerdictFeedback } from '../services/aiAgents/alertVerdicts';
import { sweepFindingDeviceIds } from '../services/aiAgents/sweepFindings';
import { patchPlanDeviceIds } from '../services/aiAgents/patchPlan';
import { loadEnabledBaselineCadences } from '../services/aiAgents/scheduleService';
import { narrativeArtifactProjection } from '../services/aiAgents/narrativeReport';
import { summarizeDeliveries } from '../services/reportRunDelivery';
import { fleetDesignArtifactProjection } from '../services/aiAgents/fleetDesignReport';
import { readRunProgress } from '../services/aiAgents/runProgress';
import {
  buildRunsKeysetPredicate, decodeRunsCursor, encodeRunsCursor, runsCursorFromRow,
} from '../services/aiAgents/runsListCursor';
import { verifyDeviceAccess } from '../services/aiTools';
import { listArtifactsForAuth, toArtifactDto } from '../services/artifacts/artifactService';
// Execution plane W05 (spec §5.8) — the run-detail DTO's artifact list and
// workspace step transcript.
import { aiRunArtifacts, aiRunWorkspaces } from '../db/schema/aiWorkspace';
import { writeRouteAudit } from '../services/auditEvents';
import { PERMISSIONS, type UserPermissions } from '../services/permissions';
import { isPgUniqueViolation } from '../utils/pgErrors';
import { resolveOrgId } from './networkShared';

export const aiAgentsRoutes = new Hono();
aiAgentsRoutes.use('*', authMiddleware);

// Dedicated capabilities, NOT organizations:read/write. Authoring an agent
// policy is what will eventually authorize autonomous action on customer
// machines, and organizations:write is held by every org admin — sharing it
// would hand agent-authoring authority to all of them the day wave 4 enables
// `act` mode, with nobody having decided to. Partner Admin keeps access via *:*.
const requireAiRead = requirePermission(PERMISSIONS.AI_AGENTS_READ.resource, PERMISSIONS.AI_AGENTS_READ.action);
const requireAiWrite = requirePermission(PERMISSIONS.AI_AGENTS_WRITE.resource, PERMISSIONS.AI_AGENTS_WRITE.action);
const scopes = requireScope('organization', 'partner', 'system');

// NOTE (deviation from the plan, deliberate): the agent-MUTATION handlers do
// not call writeRouteAudit. agentService.recordAgentMutation already writes the
// ai.agent.created/updated/disabled/enabled audit row through createAuditLog —
// awaited, paired with the ai.agent.policy_changed publish — and both paths land
// in the same audit_logs table, so auditing here too would double every agent
// mutation. The service is the single audit point precisely because wave 3
// mutates agents from schedulers that have no Hono context. POST /:id/enable
// writes its row in this file but still records through that helper rather than
// writeRouteAudit: the fire-and-forget variant could lose the row after the 200,
// and a hand-rolled second audit path is how the enable handler ended up
// publishing no policy_changed event at all. POST /:id/runs is different:
// createAndEnqueueAgentRun emits console/event-bus observability but writes no
// audit row, so the route must record the human actor who initiated it.

const UUID = z.string().guid();

// Re-exported so `routes/aiAgents.test.ts` and any future run reader can reach
// the predicate through the route module that first applied it.
export { runSiteScopeCondition };

/**
 * A path id that is not a uuid must never reach a query. Postgres raises
 * 22P02 on the cast, and because the request normally runs inside one
 * withDbAccessContext transaction (self-managed routes such as POST /:id/runs
 * hold none) that error poisons it — the COMMIT then 500s on what is really a
 * 404.
 */
function uuidParam(c: Context, name: string): string | null {
  const parsed = UUID.safeParse(c.req.param(name));
  return parsed.success ? parsed.data : null;
}

/**
 * The wire shape, field by field. Deliberately not `{ ...row }`: spreading
 * would publish createdBy / lastUpdatedBy / disabledBy, and would make every
 * column added to ai_agents in a later wave part of the public API of the table
 * that governs agent authority. Naming AiAgentDto (from @breeze/shared, which
 * the web client also imports) is what keeps the two ends from drifting.
 */
/**
 * W5 PR C (#5220, Decision 9): an allowlisted `flow__<slug>` with no enabled
 * manual flow for the agent's owner is saved (the flow may be enabled later;
 * every agent call is gated live) but the response says so. Best-effort: a
 * failed read never fails the save.
 */
async function flowToolSaveWarnings(row: AiAgentRow): Promise<{ warnings?: Array<{ code: 'flow_tool_unknown'; tools: string[] }> }> {
  const allowlist = Array.isArray(row.toolAllowlist) ? row.toolAllowlist : [];
  if (!allowlist.some((t) => typeof t === 'string' && t.startsWith('flow__'))) return {};
  try {
    const { unknownFlowToolNames } = await import('../services/flows/agentFlowTools');
    const unknown = await unknownFlowToolNames({ orgId: row.orgId ?? null, partnerId: row.partnerId ?? null }, allowlist);
    return unknown.length > 0 ? { warnings: [{ code: 'flow_tool_unknown', tools: unknown }] } : {};
  } catch (err) {
    console.error('[aiAgents] flow tool save warning could not be computed', err);
    return {};
  }
}

function mapRow(row: AiAgentRow): AiAgentDto {
  return {
    id: row.id,
    kind: row.kind,
    name: row.name,
    enabled: row.enabled,
    mode: row.mode,
    // AI model registry W05: the offering the policy is bound to (null = follows the assignment).
    offeringId: row.offeringId ?? null,
    orgId: row.orgId,
    partnerId: row.partnerId,
    ownerScope: row.partnerId ? 'partner' : 'organization',
    allOrgs: row.partnerId !== null,
    supportedModes: SUPPORTED_AGENT_MODES,
    toolAllowlist: row.toolAllowlist,
    // Agent tool grants W2 (#13236): a picker record, no effect on authority.
    toolCapabilitiesChosen: row.toolCapabilitiesChosen,
    protectedResources: row.protectedResources,
    limits: row.limits,
    triggers: row.triggers,
    recipients: row.recipients,
    actAssets: row.actAssets,
    instructions: row.instructions,
    cooldownSeconds: row.cooldownSeconds,
    // Explicit, rather than relying on JSON.stringify to coerce a Date: the
    // DTO promises a string, and a caller that ever serializes this by another
    // route would otherwise get an object.
    disabledAt: row.disabledAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    // Declared on the DTO, so answered on every route that returns one. Only
    // the LIST route computes them (it overwrites these from `loadLastRuns`);
    // everywhere else the honest answer is "not computed here", and `null` is
    // what the type promises rather than a silently missing field.
    lastRunId: null,
    lastRunOrgId: null,
    lastRunAt: null,
    lastRunStatus: null,
    lastRunFindingsToReview: null,
  };
}

/**
 * The two partial unique indexes that enforce "one live agent per kind per
 * owner" (`2026-09-02-ai-agents.sql`): one per owner axis, because the table
 * is dual-owned (`ai_agents_one_owner_chk`). Both have to be listed — a
 * partner-wide create races `ai_agents_partner_kind_uq`, an org-owned one
 * races `ai_agents_org_kind_uq`, and the handler cannot know which shape it
 * just lost.
 */
const AGENT_KIND_UNIQUE_INDEXES = ['ai_agents_partner_kind_uq', 'ai_agents_org_kind_uq'] as const;

/**
 * Postgres unique-violation, for the create race the pre-check cannot win.
 *
 * `isPgUniqueViolation`, not a top-level `err.code` read (review fix, #4189):
 * postgres.js raises a PostgresError with `.code === '23505'`, but Drizzle
 * wraps it in a DrizzleQueryError whose own `.code` is undefined — the real
 * SQLSTATE is on `.cause`. A top-level check therefore missed EVERY
 * Drizzle-issued insert, i.e. every real occurrence of the race this mapping
 * exists for, and returned an unactionable 500 instead of the 409.
 *
 * Pinned to the two kind indexes rather than accepting any 23505: an
 * unrelated unique violation raised anywhere else in the same handler would
 * otherwise be reported to the client as "an agent of this kind already
 * exists", which is a false statement about what went wrong.
 */
function isAgentKindConflict(err: unknown): boolean {
  return AGENT_KIND_UNIQUE_INDEXES.some((constraint) => isPgUniqueViolation(err, constraint));
}

export function mapError(c: Context, err: unknown) {
  if (err instanceof ResearchAgentEditError || err instanceof TroubleshootAgentEditError) {
    return c.json({ error: err.message, code: err.code, fields: err.fields }, 400);
  }
  if (err instanceof UnsupportedAgentModeError) {
    // err.code, not a repeated literal — the class types it as a literal, so
    // this cannot drift from the value the client branches on.
    return c.json({ error: err.message, code: err.code, supportedModes: SUPPORTED_AGENT_MODES }, 422);
  }
  // Fleet Designer (W01): the mode IS generally supported (`shadow` passes
  // isSupportedAgentMode), it just is not available for THIS agent's kind
  // (`allowedModesForKind`) — a 400 `mode_not_allowed_for_kind`, distinct
  // from the 422 above, matching the create route's zod issue shape.
  if (err instanceof ModeNotAllowedForKindError) {
    return c.json({ error: err.code }, 400);
  }
  // Agent tool grants W2 (#13236): a toolCapabilitiesChosen id that is not a
  // capability. `unknown` names the refused ids. #13197: the same answer for a
  // newly added toolAllowlist entry that would grant nothing.
  if (err instanceof UnknownToolCapabilityError || err instanceof UnknownAllowlistEntryError) {
    return c.json({ error: err.message, code: err.code, unknown: err.unknown }, 400);
  }
  // Task 6 (#3826): the write is mode-legal ('act' is now a supported mode)
  // but would leave the row unable to actually act — no one to notify, or no
  // surface the manifest can ever reach. `missing` names exactly which so the
  // client (Task 8's form) can render an actionable message.
  if (err instanceof ActPrerequisitesNotMetError) {
    return c.json({ error: err.message, code: err.code, missing: err.missing }, 422);
  }
  // Wave 5 Part B (#3827): actAssets.supervisedActionKeys failed write-time
  // registry validation (validateAuthorizationKeys, policyDecidable.ts) —
  // OR (Spec §4.4, Task 5, #5049) an org row tried to add a pre-authorized
  // key outside the four-eyes grant executor. Both name exactly which keys
  // and why via the same `rejected` shape, so the client (Task 5's editor)
  // can render an actionable message either way.
  if (err instanceof InvalidSupervisedActionKeysError || err instanceof SupervisedKeysGrantOnlyError) {
    return c.json({ error: err.message, code: err.code, rejected: err.rejected }, 422);
  }
  // #5065: actAssets.scriptIds names a script the owner cannot see, one the
  // partner baseline does not list, or the row does not allow run_script —
  // same `rejected` shape, one entry per id with its reason.
  if (err instanceof InvalidScriptIdsError) {
    return c.json({ error: err.message, code: err.code, rejected: err.rejected }, 422);
  }
  if (err instanceof AgentKindConflictError) {
    return c.json({ error: err.message, code: err.code }, 409);
  }
  // AI model registry W03 (Step 7A): the policy model could not be bound to a
  // registry offering — 400 invalid_model / not_permitted / model_unavailable,
  // 403 permission_required (W05: the WRITER lacks the offering's permission),
  // or 503 registry_unavailable while the partner's one-time cutover is pending.
  if (err instanceof AgentModelNotAllowedError) {
    return c.json({ error: err.message, code: err.code }, err.status);
  }
  // Membership-validation failure on recipients (services/aiAgents/recipients.ts):
  // actionable client error — the body names exactly which ids were refused.
  if (err instanceof InvalidAgentRecipientsError) {
    return c.json({
      error: 'invalid_recipients',
      invalidUserIds: err.invalidUserIds,
      invalidRoleIds: err.invalidRoleIds,
    }, 400);
  }
  // The pre-check in createAgent cannot win a concurrent create; the partial
  // unique index settles that race. Answer it the same way rather than letting
  // it become an unactionable 500.
  if (isAgentKindConflict(err)) {
    return c.json({ error: 'An agent of this kind already exists', code: 'agent_kind_exists' }, 409);
  }
  if (err instanceof PartnerWideWriteDeniedError) {
    return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
  }
  // Task 8 (#4193 A8): resolveImpactPartnerId throws this when neither
  // auth.partnerId nor an orgId yield a single partner — practically only a
  // system-scoped caller reaching PUT/DELETE /impact/weights, which takes no
  // orgId. Answered the same "name a target" shape as GET /impact's own
  // system-scope-without-orgId 400, not a 500.
  if (err instanceof ImpactPartnerUnresolvedError) {
    return c.json({ error: 'org_id_required', message: err.message }, 400);
  }
  // saveImpactWeights: the UPDATE matched zero rows (unknown or RLS-declined
  // partnerId) after the caller already passed canManagePartnerWidePolicies —
  // see the class's own docstring. Not "not found" in the everyday sense (the
  // caller can't specify a partnerId at all on this route), but 404 is the
  // honest answer for "nothing to update".
  if (err instanceof ImpactPartnerNotFoundError) {
    return c.json({ error: err.message }, 404);
  }
  // AgentInvariantError is deliberately NOT caught: returning a response here
  // would let the request transaction COMMIT, so a create whose RETURNING read
  // came back empty would insert the row, answer "not created", and keep it.
  // Letting it propagate rolls the transaction back and puts it in front of the
  // global onError handler, which logs it and reports it to Sentry.
  if (err instanceof AgentInvariantError) throw err;
  if (err instanceof AgentSiteCeilingDeniedError) {
    return c.json({ error: err.message }, 403);
  }
  if (err instanceof AgentAccessDeniedError) {
    return c.json({ error: err.message }, 404);
  }
  throw err;
}

/**
 * The settings list's "when did this last do anything" column, for the whole
 * page in ONE query rather than one per row.
 *
 * `DISTINCT ON (agent_id) … ORDER BY agent_id, queued_at DESC` rides
 * `ai_agent_runs_agent_queued_idx` (agent_id, queued_at DESC), so the cost is
 * one index probe per agent id, not a scan of the agent's whole run history.
 *
 * Predicated on `auth.orgCondition` as well as RLS, the same "defended twice"
 * posture `listAgents` documents: `ai_agent_runs.org_id` is NOT NULL, so a
 * partner-wide agent's runs belong to many orgs and what comes back here is
 * the latest run the CALLER may see, never the latest run that exists. Both
 * conditions are those of `GET /runs` and `GET /runs/:runId`, so the run named
 * here (`lastRunId`) is always one that the caller may open.
 */
async function loadLastRuns(
  auth: AuthContextForRuns,
  agentIds: string[],
): Promise<Map<string, LastRunProjection>> {
  if (agentIds.length === 0) return new Map();
  const rows = await db
    .selectDistinctOn([aiAgentRuns.agentId], {
      agentId: aiAgentRuns.agentId,
      id: aiAgentRuns.id,
      orgId: aiAgentRuns.orgId,
      status: aiAgentRuns.status,
      // `lastRunStatus` alone understates the agent the same way `runVerdict`
      // understates a run: a sweep that found six problems and was allowed to
      // execute none of them reports `completed`, and the settings list read
      // as a healthy agent sitting on unread findings. Counted inside
      // Postgres on the SAME DISTINCT ON row — no extra query, and the
      // outcome blob still never leaves the database on a list path. Same
      // rule as the runs list and the run detail (runFindings.ts).
      findingsToReview: findingsToReviewSql(aiAgentRuns.outcome),
      queuedAt: aiAgentRuns.queuedAt,
    })
    .from(aiAgentRuns)
    .where(and(
      inArray(aiAgentRuns.agentId, agentIds),
      auth.orgCondition(aiAgentRuns.orgId),
      runSiteScopeCondition(auth),
    ))
    .orderBy(aiAgentRuns.agentId, desc(aiAgentRuns.queuedAt));
  return new Map(
    rows.map((row) => [
      row.agentId,
      {
        lastRunId: row.id,
        lastRunOrgId: row.orgId,
        lastRunAt: row.queuedAt.toISOString(),
        lastRunStatus: row.status,
        // `?? 0` for the same reason as `mapRunListItem`'s: a last run that
        // left nothing to review is 0. `null` on the DTO is reserved for
        // "this agent has no visible last run at all", which is decided by
        // the absence of a map entry, not by this value.
        lastRunFindingsToReview: row.findingsToReview ?? 0,
      },
    ]),
  );
}

/** What `loadLastRuns` projects per agent — the `lastRun*` fields
 *  `AiAgentDto` declares, kept together so the list mapper cannot answer one
 *  of them and forget another. */
type LastRunProjection = {
  lastRunId: string;
  lastRunOrgId: string;
  lastRunAt: string;
  lastRunStatus: AiAgentRunStatus;
  lastRunFindingsToReview: number;
};

/**
 * AI patch agent W01 (#5747) — each agent's next scheduled occurrence, for the
 * whole page in ONE cadence read (never one per row, same rule as
 * `loadLastRuns` above).
 *
 * The occurrence itself is computed by `nextCronOccurrenceAt` from
 * `@breeze/shared` — the SAME evaluator the schedules drawer renders its
 * next-run hint with, so the card and the drawer can never disagree about when
 * an agent fires. An agent with several enabled baselines reports the SOONEST;
 * an unparseable or never-firing cron contributes nothing rather than throwing,
 * because one bad stored pattern must not blank the whole settings page.
 */
async function loadNextOccurrences(
  auth: AuthContext,
  agentIds: string[],
): Promise<Map<string, string>> {
  const cadences = await loadEnabledBaselineCadences(auth, agentIds);
  const soonest = new Map<string, string>();
  for (const cadence of cadences) {
    const at = nextCronOccurrenceAt(cadence.cron, cadence.timezone);
    if (!at) continue;
    const current = soonest.get(cadence.agentId);
    if (current === undefined || at < current) soonest.set(cadence.agentId, at);
  }
  return soonest;
}

/** Only the piece of the auth context `loadLastRuns` needs. */
type AuthContextForRuns = Pick<AuthContext, 'allowedSiteIds'> & {
  orgCondition: (column: typeof aiAgentRuns.orgId) => SQL | undefined;
};

/**
 * #5380 — what the settings page needs to stop calling a kill-switched agent
 * "Running".
 *
 * `enabled` is the AND of BOTH kill switches, because that is what admission
 * actually requires: the env flag is checked first in
 * `runService.createAndEnqueueAgentRun` and the DB row gates every tool
 * dispatch in `checkAgentGuardrails`. They are reported separately as well,
 * since the remedy differs — one is an operator env var (named here so a
 * self-hoster is not left guessing), the other an admin kill-switch flip.
 *
 * `skips` is deliberately nullable: `null` means "unknown" (no Redis, no orgs
 * in scope), never "nothing was dropped".
 */
async function loadAiAgentsSystemStatus(
  auth: Pick<AuthContext, 'orgId' | 'accessibleOrgIds'>,
): Promise<AiAgentsSystemStatusDto> {
  const envFlagEnabled = aiAgentsEnvFlagEnabled();
  // An org-scoped caller sees exactly its own org; a partner-scoped one its
  // accessible set. A system-scoped caller (accessibleOrgIds === null) has no
  // bounded set to aggregate, so the summary stays unknown rather than
  // fanning out across every tenant on the platform.
  const orgIds = auth.orgId ? [auth.orgId] : (auth.accessibleOrgIds ?? []);
  const [killState, skips] = await Promise.all([
    readAiKillState(),
    readAgentRunSkipSummary(orgIds),
  ]);
  return {
    enabled: envFlagEnabled && !killState.killed,
    envFlagEnabled,
    envFlagName: AI_AGENTS_ENV_FLAG_NAME,
    killSwitchEngaged: killState.killed,
    skips,
  };
}

aiAgentsRoutes.get(
  '/',
  scopes,
  requireAiRead,
  zValidator('query', z.object({
    includeDisabled: z.enum(['1', 'true']).optional(),
  })),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');
    const rows = await listAgents(auth, {
      includeDisabled: query.includeDisabled !== undefined,
    });
    // Batched, never per row: the settings page renders every agent this
    // caller owns, and a per-row query would be one round trip per agent.
    const agentIds = rows.map((row) => row.id);
    const lastRuns = await loadLastRuns(auth, agentIds);
    // AI patch agent W01 (#5747): the card's "next occurrence", batched the
    // same way — one cadence read for the page.
    const nextOccurrences = await loadNextOccurrences(auth, agentIds);
    // #12347: every OPEN circuit for these agents in orgs this caller can
    // reach, batched the same way — one read for the page. Nothing on the page
    // used to say a circuit was open, so a tripped agent skipped every run
    // until someone found the reset route by hand.
    const openCircuits = await listOpenCircuits(auth.orgCondition, agentIds);
    // #12950: each agent's spend today per org, split by daily-budget share,
    // so a run refused `agent_profile_daily_budget_exceeded` (or the total)
    // can be traced to the run type that used the day's budget. One grouped
    // read for the page, scoped by the same org condition. NOT reported to a
    // site-restricted caller: the org-wide sum includes runs on other sites
    // and device-less runs they may not see (aiAgentRunSiteScope.ts), and a
    // sum narrowed to their sites would disagree with what admission enforces.
    const siteRestricted = normalizeSiteAllowlist(auth.allowedSiteIds) !== undefined;
    const spendToday = siteRestricted ? null : await loadAgentSpendToday(auth.orgCondition, agentIds);
    // #4170: one query for the whole page, same convention as loadLastRuns
    // above — never one per row. Reported both per-row (`hasPartnerBaseline`,
    // so the list can flag an org row the resolver would treat as inert) and
    // as its own top-level set (`partnerBaselineKinds`, so the create form can
    // warn before a kind's org row exists at all to read the per-row flag
    // off of).
    const partnerBaselineKinds = await loadPartnerBaselineKinds(auth.partnerId);
    // #5380 — the page's ONLY read, so the subsystem's own state rides along
    // with it rather than costing a second request. Without this the badge
    // below reported `agent.enabled` as "Running" on a server where the
    // platform kill switch made every trigger a no-op.
    const system = await loadAiAgentsSystemStatus(auth);
    // Agent tool grants W2 (#13236): the "N ungranted operations to review"
    // badge. Each organization row is counted against its OWN partner's live
    // baseline (never `auth.partnerId`), in at most two reads for the page.
    const ungrantedCounts = await loadUngrantedOperationCounts(rows);
    return c.json({
      data: rows.map((row) => {
        const last = lastRuns.get(row.id);
        return {
          ...mapRow(row),
          // A partner-wide row IS the baseline, so it is always effective by
          // definition; an org row is effective only if its own kind has one.
          hasPartnerBaseline: row.partnerId !== null || partnerBaselineKinds.has(row.kind),
          lastRunId: last?.lastRunId ?? null,
          lastRunOrgId: last?.lastRunOrgId ?? null,
          lastRunAt: last?.lastRunAt ?? null,
          lastRunStatus: last?.lastRunStatus ?? null,
          lastRunFindingsToReview: last?.lastRunFindingsToReview ?? null,
          nextOccurrenceAt: nextOccurrences.get(row.id) ?? null,
          ungrantedOperationCount: ungrantedCounts.get(row.id) ?? null,
          openCircuits: openCircuits.get(row.id) ?? [],
          ...(spendToday ? { spendToday: spendToday.get(row.id) ?? [] } : {}),
        };
      }),
      partnerBaselineKinds: Array.from(partnerBaselineKinds),
      system,
    });
  },
);

aiAgentsRoutes.get(
  '/effective',
  scopes,
  requireAiRead,
  zValidator('query', z.object({
    orgId: z.string().guid(),
    kind: z.enum(AI_AGENT_KINDS),
  })),
  async (c) => {
    const auth = c.get('auth');
    const { orgId, kind } = c.req.valid('query');
    const resolved = await resolveEffectiveAgent(auth, orgId, kind);
    return c.json({ data: resolved });
  },
);

/**
 * Wave 5 Part B (#3827) — the read-only, static POLICY_DECIDABLE_TIER3
 * registry, for the web `supervisedActionKeys` editor (Task 5) to render a
 * multi-select grouped by tool. Registered ahead of GET /:id, same reason as
 * /effective and /runs/:runId above — a literal path segment must not fall
 * into the `:id` param route. Only the wire-relevant fields are projected:
 * `maxTargetCardinality`/`requiresEffectPin` are policyDecidable.ts's own
 * review notes, not client data, and `headlessCompatible` is filtered on
 * (never surfaced) — v1 happens to be all-true, but a future non-headless
 * entry must never be offered as a selectable key here (it structurally can
 * never be policy-decided; see registryCheck in policyDecide.ts).
 */
aiAgentsRoutes.get('/policy-decidable-keys', scopes, requireAiRead, async (c) => {
  return c.json({ data: listPolicyDecidableKeyEntries() });
});

/**
 * Task 4 (#5049): the capability picker's catalog — every agent-reachable
 * tool, its capability grouping, and the per-kind presets. Derived once from
 * the registry/TOOL_TIERS/checkGuardrails (agentToolCatalog.ts), not stored,
 * so it never drifts from what an agent can actually reach. Cached briefly on
 * the client — it changes only when a code deploy changes the registry.
 */
aiAgentsRoutes.get('/tool-catalog', scopes, requireAiRead, async (c) => {
  c.header('Cache-Control', 'private, max-age=300');
  return c.json({ data: buildAgentToolCatalog() });
});

/**
 * Task 4 (#5049): the partner-wide baseline's tool ceiling for one `kind`,
 * projected for the create/edit form so an org-scoped caller can see what a
 * new org row would be capped to. The org token reads its own partner's
 * baseline in its own DB context through the SELECT-only
 * `ai_agents_partner_wide_select` branch (#5199); only the two allowlists and
 * the authorized script ids leave `loadPartnerBaselineCeiling`, never the rest
 * of the partner row. A partner-scope caller gets the
 * same projection when editing/creating an ORG-owned row for its own
 * partner — a partner token CAN read its own partner rows directly, so this
 * exposes nothing new; `loadPartnerBaselineCeiling` just saves it a second
 * round trip. A system-scope session has no partner of its own, so it gets
 * the ceiling of the org the query names (`orgId`, the org the draft is
 * for — the same partner the create enforces, #5089 review) and `null` when
 * it names none. `null` also when the caller carries no `partnerId` at all
 * (self-hosted), or when no live baseline exists for that kind yet.
 */
aiAgentsRoutes.get(
  '/ceiling',
  scopes,
  requireAiRead,
  zValidator('query', z.object({ kind: z.enum(AI_AGENT_KINDS), orgId: z.string().uuid().optional() })),
  async (c) => {
    const auth = c.get('auth');
    const { kind, orgId } = c.req.valid('query');
    if (auth.scope === 'system' && !orgId) return c.json({ data: null });
    const partner = await orgDraftCeilingPartnerId(auth, orgId);
    if ('error' in partner) return c.json({ error: partner.error }, partner.status);
    if (!partner.partnerId) return c.json({ data: null });
    return c.json({ data: await loadPartnerBaselineCeiling(partner.partnerId, kind) });
  },
);

/**
 * Task 11 (#5051), spec §4.6 step 4 — the guided create flow's review step
 * evaluates a DRAFT policy server-side, through the same catalog/ceiling
 * helpers `/tool-catalog` and `/ceiling` already expose, so the review card
 * can never drift from what `POST /` would actually enforce. `body` is
 * `previewAiAgentSchema` — `createAiAgentSchema` with `name` optional, since
 * the review step can run before Step 1's name is finalised. No row is
 * created or read; this never touches the database beyond the SAME
 * partner-axis ceiling projection `/ceiling` performs, and only when the
 * draft being previewed is ORG-owned (`ownerScope !== 'partner'`) — a
 * partner-wide draft's own row IS the ceiling, so there is nothing to
 * project onto it. This mirrors `/ceiling`'s own scope gate exactly: any
 * non-system caller with a `partnerId` qualifies, including a partner-scope
 * caller previewing an org-owned draft (e.g. creating a new org-scoped
 * agent for one of its orgs) — that caller can read its own partner row
 * directly, so projecting the ceiling exposes nothing new and just saves it
 * a round trip, same rationale as `/ceiling`'s own docstring above. A
 * system-scope session carries no partnerId of its own, so its ceiling comes
 * from the ORG the draft names (`resolveOrgPartnerId`, #5089 review) — the
 * same partner `POST /` resolves when it validates the draft's script ids,
 * so preview and create can never disagree on the baseline. `null` for a
 * caller with no `partnerId` at all (self-hosted) or an org without one.
 */
aiAgentsRoutes.post(
  '/preview',
  scopes,
  requireAiRead,
  zValidator('json', previewAiAgentSchema),
  async (c) => {
    const auth = c.get('auth');
    const body = c.req.valid('json');
    let ceiling: AgentCeilingDto | null = null;
    if (body.ownerScope !== 'partner') {
      const partner = await orgDraftCeilingPartnerId(auth, body.orgId);
      if ('error' in partner) return c.json({ error: partner.error }, partner.status);
      ceiling = partner.partnerId ? await loadPartnerBaselineCeiling(partner.partnerId, body.kind) : null;
    }
    const catalog = buildAgentToolCatalog();
    if (body.toolAllowlist.some((entry) => entry.startsWith('flow__'))) {
      const { draftFlowCatalogTools } = await import('../services/flows/agentFlowTools');
      const flowTools = await draftFlowCatalogTools(auth, {
        partnerWide: body.ownerScope === 'partner',
        orgId: body.orgId ?? auth.orgId ?? null,
        toolAllowlist: body.toolAllowlist,
      });
      return c.json({ data: buildAgentPreview(body, ceiling, { ...catalog, tools: [...catalog.tools, ...flowTools] }) });
    }
    return c.json({ data: buildAgentPreview(body, ceiling, catalog) });
  },
);

/**
 * The partner whose baseline narrows an ORG-owned draft for this caller —
 * shared by GET /ceiling and POST /preview (see their docstrings). A
 * partner/org caller's own partnerId; a system-scope caller's comes from the
 * org the request names, through the same `resolveOrgId` gate every write
 * route applies, so a bad or missing orgId answers 400/403 here exactly as
 * it would on POST / rather than degrading to a ceiling-less 200 (#5089
 * review). `partnerId: null` when there is nothing to project onto: no
 * partnerId at all (self-hosted), or an org row this context cannot read —
 * a read never writes, so that one is left to the create to fail closed.
 */
async function orgDraftCeilingPartnerId(
  auth: Parameters<typeof resolveOrgId>[0],
  requestedOrgId: string | undefined,
): Promise<{ partnerId: string | null } | { error: string; status: 400 | 403 }> {
  if (auth.scope !== 'system') return { partnerId: auth.partnerId ?? null };
  const orgResult = resolveOrgId(auth, requestedOrgId, true);
  if ('error' in orgResult) return orgResult;
  if (!orgResult.orgId) return { error: 'orgId is required', status: 400 };
  return { partnerId: await resolveOrgPartnerId(orgResult.orgId) };
}

/**
 * Orgs per system-context transaction in the `byOrg` fan-out of
 * `GET /graduation` below. Exported for the route test, which pins the bound
 * (one context per batch) rather than the incidental call count. 25 x ~7
 * round trips is a short-lived snapshot; the cap on the SIZE of that fan-out
 * is `AI_AGENT_GRADUATION_BY_ORG_LIMIT`.
 */
export const AI_AGENT_GRADUATION_BY_ORG_BATCH = 25;

/**
 * P2-5 (#4192, Task A2-8) — the graduation READ route: the panel (web Task
 * 20) and the partner-wide agent page both read through here. Registered
 * beside GET /policy-decidable-keys, ahead of GET /:id, for the same reason
 * every other literal segment on this router is: it must not fall into the
 * `:id` param route.
 *
 * This route is deliberately NOT gated on `policyDecideEnabled()` — a read is
 * an observation about evidence, never a write (only POST
 * /graduation/promote 409s while the flag is dark; see that route's own
 * docstring). `policyDecideEnabled` is still reported on the DTO so the panel
 * can explain why Promote is disabled.
 *
 * With `orgId`: the effective agent is resolved SERVER-SIDE via
 * `resolveEffectiveAgentSystem` after the `canAccessOrg` gate — never an id
 * supplied on the query string. `ownerScope` reports `'organization'` only when THIS
 * org has its own active `ai_agents` row for `kind` (an override); every
 * other org rides the partner baseline and reports `'partner'`.
 *
 * Without `orgId` (partner scope only — an org-scoped caller has no partner
 * axis to fan out over, so it 400s the same way `GET /impact` does for a
 * system-scoped caller with no orgId): the first
 * `AI_AGENT_GRADUATION_BY_ORG_LIMIT` orgs this caller can access, in name
 * order, are resolved the same way and grouped into `byOrg`, in batches of
 * `AI_AGENT_GRADUATION_BY_ORG_BATCH` (see the loop's comment for why BOTH
 * bounds exist). A partner over the cap gets `byOrgTruncated: true`. An org
 * with no active agent for `kind` is omitted rather than reported empty. The
 * top-level `promoteThreshold` is informational only (the per-row `state`/
 * `blockedReason` already apply each org's own merged threshold) — it is the
 * first resolved org's merged value, or the shared default when no org under
 * this partner has an active agent for `kind` yet.
 */

aiAgentsRoutes.get(
  '/graduation',
  scopes,
  requireAiRead,
  zValidator('query', z.object({
    orgId: z.string().guid().optional(),
    kind: z.enum(AI_AGENT_KINDS),
  })),
  async (c) => {
    const auth = c.get('auth');
    const { orgId, kind } = c.req.valid('query');
    const flagEnabled = policyDecideEnabled();

    if (orgId !== undefined) {
      if (!auth.canAccessOrg(orgId)) {
        return c.json({ error: 'Organization not accessible' }, 403);
      }

      const resolved = await resolveEffectiveAgentSystem(orgId, kind);
      if (!resolved) {
        return c.json({ error: 'No active agent policy for this organization/kind' }, 404);
      }

      const [orgOverride] = await db
        .select({ id: aiAgents.id })
        .from(aiAgents)
        .where(and(eq(aiAgents.orgId, orgId), eq(aiAgents.kind, kind), isNull(aiAgents.disabledAt)))
        .limit(1);

      const [rows, actOpReliability] = await Promise.all([
        loadGraduationRows(orgId, resolved.agentId),
        loadActOpReliability(orgId, resolved.agentId),
      ]);

      const dto: AiAgentGraduationDto = {
        version: 1,
        agentId: resolved.agentId,
        ownerScope: orgOverride ? 'organization' : 'partner',
        rows,
        actOpReliability,
        promoteThreshold: resolved.effective.limits.promoteThreshold,
        policyDecideEnabled: flagEnabled,
      };
      return c.json(dto);
    }

    if (auth.scope !== 'partner') {
      return c.json({ error: 'org_id_required', message: 'orgId is required for this scope' }, 400);
    }

    // `+ 1` is a probe row, not slack: it tells the route there IS more
    // without a second COUNT, and is dropped before any work is done for it.
    const orgRows = await db
      .select({ id: organizations.id, name: organizations.name })
      .from(organizations)
      .where(and(auth.orgCondition(organizations.id), isNull(organizations.deletedAt)))
      .orderBy(asc(organizations.name))
      .limit(AI_AGENT_GRADUATION_BY_ORG_LIMIT + 1);

    const byOrgTruncated = orgRows.length > AI_AGENT_GRADUATION_BY_ORG_LIMIT;
    const fanoutOrgs = byOrgTruncated
      ? orgRows.slice(0, AI_AGENT_GRADUATION_BY_ORG_LIMIT)
      : orgRows;

    const byOrg: AiAgentGraduationByOrgDto['byOrg'] = [];
    let promoteThreshold: number | null = null;
    // Two separate bounds, because either alone leaves the pool-starvation
    // shape this router has already been bitten by.
    //
    // COUNT (`AI_AGENT_GRADUATION_BY_ORG_LIMIT`, above): every org here costs
    // a policy resolve plus two ledger reads, so an uncapped partner-wide
    // read is an unbounded per-request workload — the same reason `GET
    // /impact` refuses a fan-out outright and `POST /impact/rebuild` carries
    // `AI_AGENT_IMPACT_REBUILD_MAX_ORGS`. Over the cap the panel reports
    // `byOrgTruncated` and reaches the rest through `?orgId=`, which is never
    // capped.
    //
    // TRANSACTION LIFETIME (`AI_AGENT_GRADUATION_BY_ORG_BATCH`, below):
    // review round 1 collapsed 3N pooled transactions into one by opening a
    // single system context around the loop — resolveEffectiveAgentSystem and
    // graduationService's inSystemDbContext both skip re-opening when
    // getCurrentDbAccessContext() already reads 'system'. That fixed the
    // transaction COUNT and created a new problem: one snapshot held open for
    // N x ~7 sequential round trips, on a second pooled connection, while the
    // request's own auth transaction holds the first. Batching keeps the
    // collapse (one context per 25 orgs, not per org) while bounding how long
    // any single connection is pinned. Batches are independent read-only
    // snapshots, which is correct here — the listing itself is already read
    // outside them.
    //
    // The org listing above deliberately stays in the REQUEST's own context
    // so `auth.orgCondition`'s tenancy pin binds.
    for (let i = 0; i < fanoutOrgs.length; i += AI_AGENT_GRADUATION_BY_ORG_BATCH) {
      const batch = fanoutOrgs.slice(i, i + AI_AGENT_GRADUATION_BY_ORG_BATCH);
      await runOutsideDbContext(() => withSystemDbAccessContext(async () => {
        for (const org of batch) {
          const resolved = await resolveEffectiveAgentSystem(org.id, kind);
          if (!resolved) continue;
          if (promoteThreshold === null) promoteThreshold = resolved.effective.limits.promoteThreshold;
          const [rows, actOpReliability] = await Promise.all([
            loadGraduationRows(org.id, resolved.agentId),
            loadActOpReliability(org.id, resolved.agentId),
          ]);
          byOrg.push({ orgId: org.id, orgName: org.name, agentId: resolved.agentId, rows, actOpReliability });
        }
      }, 'aiAgents.graduation.byOrg'));
    }

    const dto: AiAgentGraduationByOrgDto = {
      version: 1,
      promoteThreshold: promoteThreshold ?? AI_AGENT_LIMIT_DEFAULTS.promoteThreshold,
      policyDecideEnabled: flagEnabled,
      byOrgTruncated,
      byOrg,
    };
    return c.json(dto);
  },
);

/**
 * P2-5 (#4192, Task A2-5) — RAISE a promotion. This route grants nothing: it
 * creates the Tier-3 FOUR-EYES action intent
 * (`manage_ai_agents:authorize_supervised_key`) whose eventual release runs
 * the grant (`services/aiAgents/supervisedKeyGrant.ts`).
 *
 * Four-eyes AS BUILT is requester + one DIFFERENT approver, first eligible
 * approval wins (`decideApprovalRequest.ts`); the sole-operator WebAuthn
 * self-approval exception (`intentService.ts`) applies here UNCHANGED — a
 * partner whose only eligible approver is the requester can still approve
 * their own request with a hardware credential, exactly as for every other
 * four-eyes tool. This wave adds no new state machine.
 *
 * 409 when `BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED` is off: the whole point
 * of a supervised key is to let `attemptPolicyDecision` release without human
 * fanout, so raising an approval for one while that lane is dark would queue
 * an authority change nobody can use — and the executor would refuse it at
 * release anyway (`policy_decide_disabled`). The graduation READ route is
 * deliberately not gated the same way (Task 18): eligibility is an
 * observation, not a write.
 *
 * `source: 'mcp_api'` is deliberate and is about the DEADLINE, not the
 * caller: `computeExpiresAt` keys the approval window off source first, and
 * only the non-chat branch (24h) is long enough for a second human to reach
 * their inbox. The chat branch would expire the request in 60 minutes.
 *
 * No `requireMfa()` — this raises a request that a second human must still
 * approve; the MFA/assurance bar belongs to that approval (riskTier 'high'
 * floors it at L3), not to asking for it.
 *
 * #12956 W03a (plan D7, D8) — `lane: 'wisp'` raises a WISP promotion instead:
 * the same four-eyes intent, whose arguments carry `lane: 'wisp'` (and so
 * does its argument digest), and whose release records a row in
 * `wisp_operation_promotions` and arms nothing. It is gated by
 * `BREEZE_WISP_EVIDENCE_ENABLED` (409 `wisp_evidence_disabled`), NOT by the
 * policy-decide flag, and only the pilot — `manage_services:restart` on the
 * triage agent Wisp's assessments run as — can be raised (400 `not_pilot`).
 * The sole-operator self-approval exception does NOT apply to it
 * (`selfApprovalPolicy.ts`): it needs two different people. A request without
 * `lane` is the ordinary lane and its intent arguments are exactly what they
 * were before the lane existed.
 *
 * This route is the ONLY way to file a Wisp promotion (review B-1). Its Wisp
 * lane needs an interactive user session (a personal API key or an MCP/OAuth
 * bearer gets 403 `Interactive user session required`, the acknowledgement
 * route's rule), and it marks its own intent `wispPromotionRoute: true`;
 * createActionIntent refuses a Wisp-lane `manage_ai_agents` call from every
 * other carrier (`wisp_promotion_route_only`), and the tool does not advertise
 * `lane` to models or MCP clients.
 *
 * A key the org ALREADY holds is not rejected here: eligibility is
 * re-established at RELEASE time, not at request time, and a pre-check would
 * be TOCTOU comfort rather than a guarantee. A duplicate therefore surfaces
 * as the intent terminalizing `failed` with reason `already_granted` — the
 * "nothing to do, the key is already live" signal, deliberately not a false
 * success (`services/aiAgents/supervisedKeyGrant.ts` gives the full
 * reasoning, including why the provenance columns are not re-stamped).
 */
aiAgentsRoutes.post(
  '/graduation/promote',
  scopes,
  requireAiWrite,
  zValidator('json', promoteSupervisedKeyRequestSchema),
  async (c) => {
    const auth = c.get('auth');
    const { orgId, kind, opKey, lane } = c.req.valid('json');

    if (lane === 'wisp') {
      // A person requests a promotion, in a session (same rule and answer as
      // `requireInteractiveSession`, applied to this lane only so the
      // ordinary lane is unchanged).
      if (!isInteractiveUserSession(auth)) {
        return c.json({ error: 'Interactive user session required' }, 403);
      }
      if (!wispEvidenceEnabled()) {
        return c.json({ error: 'wisp_evidence_disabled' }, 409);
      }
      if (opKey !== WISP_PILOT_OP_KEY || kind !== WISP_BASELINE_AGENT_KIND) {
        return c.json({ error: 'not_pilot' }, 400);
      }
    } else if (!policyDecideEnabled()) {
      return c.json({ error: 'policy_decide_disabled' }, 409);
    }
    if (!auth.canAccessOrg(orgId)) {
      return c.json({ error: 'Organization not accessible' }, 403);
    }
    // SITE CEILING (audit §1.1). This route raises the identical
    // `manage_ai_agents:authorize_supervised_key` grant the AI tool does, and
    // the tool's handler already refuses a site- or exact-device-restricted
    // raiser (services/aiToolsAiAgentGovernance.ts). Without the same gate
    // here the ceiling was simply bypassable by calling the HTTP route
    // instead of the tool. The grant converts "ask a human" into "run
    // unattended for this ORG" and fans out across every site, so there is
    // nothing to narrow for a caller who holds only part of the org — it
    // fails closed exactly as every other org-wide governance write does.
    if (!canMutateOrgWideGovernance(auth)) {
      return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
    }

    try {
      // `runOutsideDbContext` is LOAD-BEARING, not tidiness — found by
      // `aiAgentGraduation.integration.test.ts` (Task A2-9) against real
      // Postgres, where this route 500'd on every promotion.
      // `createActionIntent` opens its transaction with a bare
      // `withSystemDbAccessContext`, and that is a NO-OP passthrough when a
      // context is already held (`db/index.ts`). This route is not in
      // `SELF_MANAGED_DB_CONTEXT_ROUTES`, so `authMiddleware` runs the whole
      // handler inside the REQUESTER's org-scoped request transaction; the
      // four-eyes fan-out then inserts an `approval_requests` row owned by a
      // DIFFERENT user, and that table's Shape-6 policy is
      // `user_id = breeze_current_user_id() OR breeze_current_scope() = 'system'`
      // — so the insert dies 42501 and the request 500s. Every OTHER caller
      // of `createActionIntent` (the chat SDK, the agent run loop, the
      // verdict/triage/sweep proposers) reaches it from a contextless stack,
      // which is why this is the first route to meet it. Exiting the request
      // context makes the system wrapper actually elevate.
      //
      // No atomicity is lost: nothing else in this handler writes, and
      // `createActionIntent`'s own transaction still commits the intent, its
      // fan-out and its outbox row together.
      const intent = await runOutsideDbContext(() => createActionIntent(auth, {
        toolName: 'manage_ai_agents',
        // `orgId` is carried in the ARGUMENTS as well as on the intent: the
        // effect-digest resolver receives only `(args, database)` and pins
        // this org's authorized-key list from it. createActionIntent rejects
        // an `orgId` argument that disagrees with the intent's own resolved
        // org, so it can only ever name the org this caller is authorized for.
        //
        // `lane` is added for the Wisp lane ONLY: an ordinary request's
        // arguments, and so its argument digest, are byte-identical to what
        // they were before the lane existed.
        input: lane === 'wisp'
          ? { action: 'authorize_supervised_key', kind, opKey, orgId, lane: 'wisp' }
          : { action: 'authorize_supervised_key', kind, opKey, orgId },
        source: 'mcp_api',
        orgId,
        requestingClientLabel: 'Breeze',
        // The server-side mark that this Wisp-lane intent came from this
        // route; createActionIntent refuses a Wisp lane without it.
        ...(lane === 'wisp' ? { wispPromotionRoute: true as const } : {}),
      }));
      // A Wisp promotion needs a second person: the lane has no sole-operator
      // fallback, so an org where nobody else can approve gets an intent that
      // is already cancelled (`no_eligible_approvers`, or its site-ceiling
      // variant). That is "not requested", never "requested, waiting", so the
      // caller is told so instead of being handed an id that will never move.
      if (lane === 'wisp' && intent.status === 'cancelled') {
        return c.json({ error: intent.errorCode ?? 'cancelled' }, 409);
      }
      return c.json({ intentId: intent.id }, 201);
    } catch (err) {
      // Every ActionIntentError is a caller-fixable refusal (tool blocked or
      // reclassified, org unresolvable, argument mismatch) — answered as a
      // 400 with its code rather than allowed to reach the global handler as
      // a 500.
      if (err instanceof ActionIntentError) {
        return c.json({ error: err.code, message: err.message }, 400);
      }
      throw err;
    }
  },
);

/**
 * Body of `POST /graduation/revoke`: the shared
 * `revokeSupervisedKeyRequestSchema` (`@breeze/shared`), so the web client and
 * this route validate one shape. `opKey` carries promote's colon-form
 * restriction verbatim: a dot-form act-op key is outcome evidence and was
 * never grantable, so it can never be revocable either. `kind` is OPTIONAL and
 * exists only to disambiguate: one org CAN hold the same key under two agents
 * of different kinds. `lane: 'wisp'` (#12956 W03a) names a Wisp promotion by
 * its `promotionId`; the ordinary lane takes no `promotionId`.
 */

/**
 * How many graduation rows the precondition read pulls for one
 * `(org_id, op_key)`. Only "one, or more than one" is ever asked — the extra
 * rows exist so the ambiguity branch below can fire instead of the route
 * silently revoking whichever holder Postgres returned first.
 */
const GRADUATION_REVOKE_CANDIDATE_LIMIT = 5;

/**
 * The operator-facing mirror of `POST /graduation/promote`: hand a promoted
 * key back to the approval queue.
 *
 * NO FOUR-EYES, and that is the whole point of it being a route rather than
 * a second `manage_ai_agents` action. Promote's four-eyes ceremony exists
 * because granting unattended authority is irreversible-in-effect once an
 * action runs; revoking strictly REDUCES privilege, so requiring a second
 * human would mean an operator who has just watched an agent misbehave
 * cannot stop it without finding a colleague. Same `scopes` and the same
 * `requireAiWrite` capability as promote; no `requireMfa()`, matching what
 * promote asks of its FIRST approver.
 *
 * NOT GATED ON `BREEZE_AI_AGENTS_POLICY_DECIDE_ENABLED`, deliberately, and
 * for the exact reason promote IS: the flag going dark must stop new grants
 * without stranding a live one on an agent an operator wants stopped.
 * `supervisedKeyDemote.ts` is always-on for the same reason.
 *
 * TENANCY. The precondition read runs in the CALLER's own request context —
 * `ai_agent_graduation` is Shape 1 (`breeze_has_org_access(org_id)`), so RLS
 * is a real gate here and elevating would throw it away (the same reasoning
 * `countEligibleGraduations` records). `auth.orgCondition` is stacked on top
 * because partner scope means ACCESSIBLE orgs, not every org under the
 * partner. Only the EXECUTOR elevates, and it does so itself: unlike
 * promote's `createActionIntent` (a bare system wrapper, which is a no-op
 * inside a request context — hence promote's `runOutsideDbContext`),
 * `demoteSupervisedKey`'s own `inSystemDbContext` already exits the request
 * context before establishing system visibility, so this handler must NOT
 * wrap it.
 *
 * Refusals are all "nothing was revoked", never a false success:
 *   404 `no_promoted_grant`  — no row, or none that ever reached `promoted`
 *   409 `already_demoted`    — this key is already back in the queue
 *   409 `ambiguous_op_key`   — two agents hold it; re-send with `kind`
 *   409 `already_revoked`    — the key had already left the org row (a manual
 *                              PATCH, or a partner-ceiling-only grant), so
 *                              the executor wrote nothing and the stored
 *                              state is stale-promoted. Reporting 200 here
 *                              would claim a `demoted` row that does not
 *                              exist.
 *
 * WISP LANE (#12956 W03a, plan D2, A17): `lane: 'wisp'` with `promotionId`
 * removes ONE Wisp promotion, named by its id — never "whatever is current
 * for (org, op)", so a revoke aimed at an older promotion cannot touch a newer
 * one. It runs in the caller's own request context, so the table's guard
 * checks `revoked_by_user_id` against the signed-in person
 * (`breeze_current_user_id()`). Same `requireAiWrite` and org access as the
 * ordinary lane, plus the org-wide-governance site ceiling promote applies (a
 * promotion is org-wide). Not gated by either flag: removing a record must
 * always be possible.
 *   403 `person_required`    — a machine credential has no person to record;
 *   404 `no_promotion`       — no promotion with that id in this org;
 *   409 `already_revoked`    — that promotion was already revoked.
 */
aiAgentsRoutes.post(
  '/graduation/revoke',
  scopes,
  requireAiWrite,
  zValidator('json', revokeSupervisedKeyRequestSchema),
  async (c) => {
    const auth = c.get('auth');
    const { orgId, opKey, kind, reason, lane, promotionId } = c.req.valid('json');

    if (!auth.canAccessOrg(orgId)) {
      return c.json({ error: 'Organization not accessible' }, 403);
    }

    if (lane === 'wisp') {
      if (!canMutateOrgWideGovernance(auth)) {
        return c.json({ error: SITE_CEILING_WRITE_DENIED_MESSAGE }, 403);
      }
      const userId = auth.user?.id;
      if (isPartnerServicePrincipal(auth) || !userId) {
        return c.json({ error: 'person_required' }, 403);
      }
      if (opKey !== WISP_PILOT_OP_KEY) {
        return c.json({ error: 'no_promotion' }, 404);
      }
      const outcome = await revokeWispPromotionByOperator(
        { orgId, promotionId: promotionId!, reason: reason ?? null },
        { userId },
      );
      if (outcome === 'not_found') return c.json({ error: 'no_promotion' }, 404);
      if (outcome === 'already_revoked') return c.json({ error: 'already_revoked' }, 409);

      writeRouteAudit(c, {
        orgId,
        action: 'ai_agent.wisp_promotion.revoke',
        resourceType: 'wisp_operation_promotion',
        resourceId: promotionId!,
        // The operator's own note, as on the ordinary revoke's audit row.
        details: { promotionId: promotionId!, opKey, reason: reason ?? null },
        result: 'success',
      });
      return c.json({ revoked: true, promotionId: promotionId! });
    }

    const rows = await db
      .select({ agentId: aiAgentGraduation.agentId, state: aiAgentGraduation.state })
      .from(aiAgentGraduation)
      .where(and(
        auth.orgCondition(aiAgentGraduation.orgId),
        eq(aiAgentGraduation.orgId, orgId),
        eq(aiAgentGraduation.opKey, opKey),
      ))
      .limit(GRADUATION_REVOKE_CANDIDATE_LIMIT);

    let candidates = rows;
    if (kind !== undefined) {
      // Server-side resolution, never a caller-supplied agent id — the same
      // rule GET /graduation states.
      const resolved = await resolveEffectiveAgentSystem(orgId, kind);
      if (!resolved) {
        return c.json({ error: 'No active agent policy for this organization/kind' }, 404);
      }
      candidates = rows.filter((row) => row.agentId === resolved.agentId);
    }

    const promoted = candidates.filter((row) => row.state === 'promoted');
    if (promoted.length === 0) {
      if (candidates.some((row) => row.state === 'demoted')) {
        return c.json({ error: 'already_demoted' }, 409);
      }
      return c.json({ error: 'no_promoted_grant' }, 404);
    }
    if (promoted.length > 1) {
      return c.json({
        error: 'ambiguous_op_key',
        message: 'More than one agent holds this key for the organization — re-send with `kind`',
      }, 409);
    }

    const { agentId } = promoted[0]!;
    const { revoked, orgAgentId } = await demoteSupervisedKey({
      orgId,
      agentId,
      opKey,
      reason: 'operator',
      // No disqualifying evidence produced this — a human decided it. The
      // accountable human is on the audit row below, which is also why the
      // executor is left to write its own `ai.agent.supervised_key.revoked`
      // row unchanged: that one records the AUTHORITY CHANGE (and is the same
      // row the two automatic callers produce), this one records WHO.
      runId: null,
      watchId: null,
      intentId: null,
    });
    if (!revoked) {
      return c.json({ error: 'already_revoked', orgAgentId }, 409);
    }

    writeRouteAudit(c, {
      orgId,
      action: 'ai_agent.graduation.revoke',
      resourceType: 'ai_agent',
      resourceId: orgAgentId,
      // The operator's own note is the one piece of free text on this row.
      // It is a HUMAN's words, not a tool result, an alert message or any
      // model-authored rationale — the class `supervisedKeyDemote.ts`'s leak
      // rule excludes from operator-facing surfaces.
      details: { agentId, orgAgentId, opKey, reason: reason ?? null },
      result: 'success',
    });

    return c.json({ revoked: true, orgAgentId, state: 'demoted' as const });
  },
);

/**
 * Wave 6 PR 1 (#3828) — the org+kind unattended-exposure budget readout:
 * "recorded exposure", reusing the EXACT same enforcement calculation
 * `policyDecide.ts`'s authorize transaction gates a policy decision with
 * (`computeExposureBudget`, services/actionIntents/exposureBudget.ts),
 * called here read-only with no `deviceId` (no live decision to project —
 * see that param's docstring). Query shape mirrors `GET /effective` above
 * (`orgId` + `kind`, resolved through the same authorized loader) rather
 * than taking a raw `agentId`, since the org+kind pair — not a specific
 * agent id the caller may not have handy — is the natural key an operator
 * reasons about ("what's my patch agent's unattended budget").
 *
 * `accountingMode` is derived from the live `policyDecideEnabled()` flag,
 * not cached — see `ExposureBudgetDto`'s docstring for why a 'partial' vs
 * 'full' distinction matters while the flag is dark.
 */
aiAgentsRoutes.get(
  '/exposure-budget',
  scopes,
  requireAiRead,
  zValidator('query', z.object({
    orgId: z.string().guid(),
    kind: z.enum(AI_AGENT_KINDS),
  })),
  async (c) => {
    const auth = c.get('auth');
    const { orgId, kind } = c.req.valid('query');

    const resolved = await resolveEffectiveAgent(auth, orgId, kind);
    if (!resolved) {
      return c.json({ error: 'No active agent policy for this organization/kind' }, 404);
    }

    const { maxFleetPercentPerDay, maxPolicyDecisionsPerDay } = resolved.effective.limits;
    const budget = await computeExposureBudget({
      orgId,
      agentId: resolved.agentId,
      maxFleetPercentPerDay,
      maxPolicyDecisionsPerDay,
      // No deviceId: this is a readout, not a live decision — see
      // computeExposureBudget's param docstring.
    });

    const dto: ExposureBudgetDto = {
      schemaVersion: AI_AGENT_RUN_DTO_SCHEMA_VERSION,
      orgId,
      agentId: resolved.agentId,
      distinctDevices: budget.distinctDevices,
      contractDeviceCount: budget.contractDeviceCount,
      maxFleetPercentPerDay: budget.maxFleetPercentPerDay,
      allowance: budget.allowance,
      // Non-null: this call site never sets shortCircuitOnFleetCapExceeded,
      // so the day-count query always ran.
      policyDecisionsToday: budget.policyDecisionsToday as number,
      maxPolicyDecisionsPerDay: budget.maxPolicyDecisionsPerDay,
      windowHours: 24,
      recordedOnly: true,
      accountingMode: policyDecideEnabled() ? 'full' : 'partial',
    };
    return c.json({ data: dto });
  },
);

/**
 * The wire shape of one `GET /runs` row. Deliberately NOT `{ ...row }` for
 * the same reason `mapRow` (above) isn't: this is a list-item projection, no
 * outcome payload at all — the detail route below is where a caller goes for
 * the trace, ledger, and intents.
 */
function mapRunListItem(row: {
  id: string;
  agentId: string;
  agentName: string | null;
  orgId: string;
  orgName: string | null;
  deviceId: string | null;
  status: AiAgentRunListItemDto['status'];
  triggerKind: AiAgentRunListItemDto['triggerKind'];
  triggerRecord?: AiAgentRunListItemDto['triggerRecord'];
  profile: AiAgentRunListItemDto['profile'];
  runVerdict: string | null;
  // Counted BY POSTGRES (`findingsToReviewSql`), not derived from an outcome
  // payload this projection deliberately never receives — see below.
  findingsToReview: number | null;
  summary: string | null;
  queuedAt: Date;
  startedAt: Date | null;
  finishedAt: Date | null;
  costCents: number;
}): AiAgentRunListItemDto {
  return {
    schemaVersion: AI_AGENT_RUN_DTO_SCHEMA_VERSION,
    id: row.id,
    agentId: row.agentId,
    agentName: row.agentName,
    orgId: row.orgId,
    orgName: row.orgName,
    deviceId: row.deviceId,
    status: row.status,
    triggerKind: row.triggerKind,
    triggerRecord: row.triggerRecord ?? null,
    // Phase 2 wave P2-2, Task A7 — the web list badges sweep/verdict rows off
    // this; `triggerKind: 'schedule'` alone cannot identify a sweep.
    profile: row.profile,
    runVerdict: (row.runVerdict as AgentRunVerdict | null) ?? null,
    // `?? 0`, not `!`: the count is a SQL expression, and the DTO promises a
    // number. A run with nothing to review is 0 — the honest answer — and a
    // null here would make "nothing to review" indistinguishable from "not
    // computed" for a client that only has to render a badge.
    findingsToReview: row.findingsToReview ?? 0,
    // Derived here rather than in SQL so the list and any future consumer of
    // the same rule share ONE implementation (runFindings.ts). `summary` is
    // already display-safe narrative text (never a tool payload) — unlike the
    // outcome column, which is why THAT one is still counted in Postgres and
    // never selected.
    summaryExcerpt: summaryExcerpt(row.summary),
    queuedAt: row.queuedAt.toISOString(),
    startedAt: row.startedAt ? row.startedAt.toISOString() : null,
    finishedAt: row.finishedAt ? row.finishedAt.toISOString() : null,
    costCents: row.costCents,
  };
}

/**
 * Org-wide keyset-paginated runs list (Wave 6 PR 1, #3828) — every run this
 * caller's accessible orgs produced, across every agent, newest first.
 * Distinct from `GET /:id/runs` (agent-scoped, offset-limited) below: that
 * route answers "what has THIS agent done", this one answers "what has
 * happened across the fleet", which is what the runs list page (Task 4)
 * needs. Registered ahead of `GET /:id` — a literal `runs` path segment must
 * never fall into the `:id` param route.
 */
aiAgentsRoutes.get(
  '/runs',
  scopes,
  requireAiRead,
  zValidator('query', z.object({
    cursor: z.string().optional(),
    limit: z.coerce.number().int().min(1).max(50).default(25),
    agentId: z.string().guid().optional(),
    status: z.enum(AI_AGENT_RUN_STATUSES).optional(),
    orgId: z.string().guid().optional(),
    // Comma list: these runs only, as they are now. Lets the list page read
    // the rows it shows again. Every access condition below still applies.
    ids: z.string().transform((value) => value.split(',')).pipe(z.array(z.string().guid()).min(1).max(50)).optional(),
    ...runListFilterShape,
  }).superRefine(checkRunListFilters)),
  async (c) => {
    const auth = c.get('auth');
    const { cursor: cursorToken, agentId, status, orgId, ids } = c.req.valid('query');
    const limit = ids ? ids.length : c.req.valid('query').limit;

    const cursor = decodeRunsCursor(cursorToken);
    if (cursorToken && !cursor) {
      return c.json({ error: 'Invalid or malformed cursor' }, 400);
    }

    // Optional single-org filter (must be accessible) — mirrors
    // routes/devices/core.ts's fleet-list pattern. `fetchWithAuth` auto-injects
    // `?orgId=<selected>` whenever the org switcher has one org selected
    // (apps/web/src/stores/auth.ts); without this the query schema silently
    // stripped it and the org switcher never narrowed the list (review fix,
    // #3828 — this route is registered `org-or-all` in routeScope.ts).
    if (orgId && !auth.canAccessOrg(orgId)) {
      return c.json({ error: 'Access to this organization denied' }, 403);
    }

    const conditions: (SQL | undefined)[] = [
      auth.orgCondition(aiAgentRuns.orgId),
      runSiteScopeCondition(auth),
    ];
    if (agentId) conditions.push(eq(aiAgentRuns.agentId, agentId));
    if (status) conditions.push(eq(aiAgentRuns.status, status));
    if (orgId) conditions.push(eq(aiAgentRuns.orgId, orgId));
    if (ids) conditions.push(inArray(aiAgentRuns.id, ids));
    conditions.push(...runListFilterConditions(auth, c.req.valid('query')));
    if (cursor) conditions.push(buildRunsKeysetPredicate(cursor));

    // Peek one extra row past `limit` to detect "is there a next page" —
    // mirrors routes/devices/core.ts's cursor-mode convention. The
    // (limit+1)th row becomes the nextCursor seed and is trimmed from data.
    const rows = await db
      .select({
        id: aiAgentRuns.id,
        agentId: aiAgentRuns.agentId,
        agentName: aiAgents.name,
        orgId: aiAgentRuns.orgId,
        // Org name for the fleet (All-organizations) view, where the web list
        // shows an Organization column so cross-org rows stay legible —
        // mirrors routes/alerts/alerts.ts's `orgName` join (review fix, #3828).
        orgName: organizations.name,
        deviceId: aiAgentRuns.deviceId,
        status: aiAgentRuns.status,
        triggerKind: aiAgentRuns.triggerKind,
        // Not on the DTO: they only look up `triggerRecord` below.
        alertId: aiAgentRuns.alertId,
        ticketId: aiAgentRuns.ticketId,
        profile: aiAgentRuns.profile,
        // Pulled straight out of the outcome jsonb by key rather than
        // selecting the whole column — this is a list endpoint, and the
        // full outcome (which is where the SAFE-projection risk lives) has
        // no business leaving Postgres for a row that isn't the one the
        // caller asked to see in detail.
        runVerdict: runVerdictSql(aiAgentRuns.outcome, aiAgentRuns.status),
        // Same posture, one step further: `runVerdict` alone UNDERSTATES the
        // run (a sweep that found six problems and was allowed to execute
        // none of them still rolls up `no_action`), so the list needs the
        // findings count too — but the counting happens INSIDE Postgres,
        // which returns two bounded integers per row instead of up to 50
        // model-authored findings. Same rule the detail route counts with;
        // see services/aiAgents/runFindings.ts.
        findingsToReview: findingsToReviewSql(aiAgentRuns.outcome),
        // The typed narrative column — display-safe (never a tool payload),
        // unlike `outcome`. `mapRunListItem` reduces it to a first-sentence
        // excerpt; the full text stays detail-only.
        summary: aiAgentRuns.summary,
        queuedAt: aiAgentRuns.queuedAt,
        // Full microsecond-precision text of the same column, for the
        // cursor only — never put on the DTO. See runsListCursor.ts's
        // AiAgentRunsCursor.q docstring for why `queuedAt.toISOString()`
        // (millisecond-truncating) must never be what seeds the cursor.
        queuedAtRaw: sql<string>`to_char(${aiAgentRuns.queuedAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
        startedAt: aiAgentRuns.startedAt,
        finishedAt: aiAgentRuns.finishedAt,
        costCents: aiAgentRuns.costCents,
      })
      .from(aiAgentRuns)
      // LEFT, not INNER. ai_agents is a dual-ownership table (#2135), and until
      // 2026-10-11-150000-ai-partner-wide-select.sql its RLS denied partner-wide
      // rows to an org-scoped caller outright (breeze_has_partner_access is
      // false — org tokens carry no accessible partner ids), so every run
      // produced by a partner-wide agent would have been dropped by an inner
      // join. That branch now makes the OWNING partner's partner-wide rows
      // readable from an org context, so agentName resolves in the common case.
      // The LEFT stays because the gap is narrowed, not closed: the branch keys
      // on the CALLER's own partner, so a run whose org has since been moved to
      // a different partner (org move/merge) still sees an invisible agent row,
      // and agentName comes back null for it (see
      // AiAgentRunListItemDto.agentName) rather than the run vanishing.
      .leftJoin(aiAgents, eq(aiAgentRuns.agentId, aiAgents.id))
      .leftJoin(organizations, eq(aiAgentRuns.orgId, organizations.id))
      .where(and(...conditions))
      .orderBy(desc(aiAgentRuns.queuedAt), desc(aiAgentRuns.id))
      .limit(limit + 1);

    let nextCursor: string | null = null;
    let pageRows = rows;
    if (rows.length > limit) {
      pageRows = rows.slice(0, limit);
      const last = pageRows[pageRows.length - 1];
      if (last) nextCursor = encodeRunsCursor(runsCursorFromRow(last));
    }

    const records = await loadRunTriggerRecords(
      auth, c.get('permissions') as UserPermissions | undefined, pageRows,
    );
    return c.json({
      data: pageRows.map((row) => mapRunListItem({ ...row, triggerRecord: records.get(row.id) ?? null })),
      nextCursor,
    });
  },
);

/**
 * The run's artifacts (execution-plane spec §5.2/§8, W01). Registered HERE, in
 * the router that already owns `/runs/:runId`, rather than in its own app
 * mounted at the same `/ai/agents` prefix: two routers behind one prefix put
 * their precedence in index.ts's mount order, invisible from either file, which
 * is the shape of #4189. Keep this ABOVE `/runs/:runId`.
 *
 * An empty list rather than a 404 for another org's run: the run-detail route
 * below already owns the exists/not-exists answer, and duplicating it here
 * would add a second, independently-driftable disclosure surface. `blobKey`
 * never leaves the API — `toArtifactDto` projects fields explicitly.
 */
aiAgentsRoutes.get('/runs/:runId/artifacts', scopes, requireAiRead, async (c) => {
  const runId = uuidParam(c, 'runId');
  if (!runId) return c.json({ error: 'Invalid run id', code: 'INVALID_RUN_ID' }, 400);

  const auth = c.get('auth');
  const records = await listArtifactsForAuth(runId, auth);
  return c.json({ data: records.map(toArtifactDto) });
});

/**
 * The stitched execution-trace detail (Wave 6 PR 1, #3828): the run row's
 * display-safe fields plus the SAFE outcome projection, execution ledger,
 * and linked-intent summary — see `buildRunTrace` (services/aiAgents/runTrace.ts)
 * for the safety property this route depends on. Replaces the prior raw-row
 * response; org scoping and 404 semantics are unchanged.
 */
aiAgentsRoutes.get('/runs/:runId', scopes, requireAiRead, async (c) => {
  const runId = uuidParam(c, 'runId');
  if (!runId) return c.json({ error: 'Run not found' }, 404);

  const auth = c.get('auth');
  // Defence-in-depth beside RLS, matching listAgents. RLS is the boundary and
  // it already denies a contextless read — breeze_current_scope() defaults to
  // 'none', not 'system' (migrations/0012-tenant-rls-deny-default.sql), so the
  // policy's every branch is false and the read returns nothing. The predicate
  // stays because the unit-test path mocks the db and has no RLS at all.
  const [run] = await db
    .select({
      id: aiAgentRuns.id,
      agentId: aiAgentRuns.agentId,
      orgId: aiAgentRuns.orgId,
      deviceId: aiAgentRuns.deviceId,
      alertId: aiAgentRuns.alertId,
      ticketId: aiAgentRuns.ticketId,
      anomalyIncidentId: aiAgentRuns.anomalyIncidentId,
      sessionId: aiAgentRuns.sessionId,
      triggerKind: aiAgentRuns.triggerKind,
      modeAtStart: aiAgentRuns.modeAtStart,
      status: aiAgentRuns.status,
      summary: aiAgentRuns.summary,
      // Phase 2 wave P2-2, Task A7 — the sweep projection's occurrence/kinds
      // provenance; `null`/`{}` for every non-sweep run.
      scheduleId: aiAgentRuns.scheduleId,
      triggerRef: aiAgentRuns.triggerRef,
      // Phase 2 wave P2-3 (weekly org narrative), Task A7 — the report_runs
      // artifact a narrative run was materialised into. The TYPED column, not
      // `outcome.narrativeReport`: the FK is `ON DELETE SET NULL`, so this is
      // the only representation that goes back to null when the artifact is
      // deleted.
      reportRunId: aiAgentRuns.reportRunId,
      // Execution plane W04 (#5715) — the settled sandbox charge the
      // run-detail DTO surfaces beside the analysis outcome.
      computeCents: aiAgentRuns.computeCents,
      // Wisp analysis sessions W06 — lineage and the frozen scope, for the
      // chain list and scope line below. All null/0 on an unchained run.
      continuedFromRunId: aiAgentRuns.continuedFromRunId,
      chainRootRunId: aiAgentRuns.chainRootRunId,
      chainDepth: aiAgentRuns.chainDepth,
      stagedInputs: aiAgentRuns.stagedInputs,
      // Fleet Designer W01 (#5651), Task 9 — gates the fleet design artifact
      // read below; `undefined`/absent for a row read back through an older
      // mock/fixture simply never matches `'design'`.
      profile: aiAgentRuns.profile,
      outcome: aiAgentRuns.outcome,
      intentIds: aiAgentRuns.intentIds,
      turnCount: aiAgentRuns.turnCount,
      costCents: aiAgentRuns.costCents,
      errorCode: aiAgentRuns.errorCode,
      queuedAt: aiAgentRuns.queuedAt,
      startedAt: aiAgentRuns.startedAt,
      finishedAt: aiAgentRuns.finishedAt,
      agentName: aiAgents.name,
      agentKind: aiAgents.kind,
      deviceHostname: devices.hostname,
      // W07 "Wisp for <user>" provenance. Joined under the REQUEST db context:
      // if RLS hides the grant row, grantorUserId is null and the DTO's `wisp`
      // is null (we cannot name a grantor we cannot see). The partner SELECT
      // branch on wisp_grants admits the partner's own users.
      grantId: aiAgentRuns.grantId,
      requestedByRunId: aiAgentRuns.requestedByRunId,
      depth: aiAgentRuns.depth,
      grantorUserId: wispGrants.grantorUserId,
      grantorName: users.name,
    })
    .from(aiAgentRuns)
    // LEFT, not INNER — same residual RLS-visibility gap as `GET /runs` above.
    // Since 2026-10-11-150000-ai-partner-wide-select.sql an org-scoped caller
    // CAN see its own partner's partner-wide agent rows, so this usually
    // resolves; it still does not for a run whose org has since moved to
    // another partner. In that case the run must still be returned rather than
    // 404ing (see buildRunTrace's `agent: RunTraceAgentInput | null` param).
    .leftJoin(aiAgents, eq(aiAgentRuns.agentId, aiAgents.id))
    .leftJoin(devices, eq(aiAgentRuns.deviceId, devices.id))
    .leftJoin(wispGrants, eq(aiAgentRuns.grantId, wispGrants.id))
    .leftJoin(users, eq(wispGrants.grantorUserId, users.id))
    .where(and(
      eq(aiAgentRuns.id, runId),
      auth.orgCondition(aiAgentRuns.orgId),
      runSiteScopeCondition(auth),
    ))
    .limit(1);
  if (!run) return c.json({ error: 'Run not found' }, 404);

  // Live progress (spec §5.8). Read from the short-lived ring, never the DB:
  // this page polls every 5s and a per-poll table read for telemetry would be
  // a query per viewer per five seconds for a value that is worth a spinner.
  const progress = await readRunProgress(run.id);

  // The execution ledger is keyed by session, not run — `run.session_id` is
  // set once, inside `driveSdkLoop`, right after the model resolves
  // (runLoop.ts), and stays null for the lifetime of the run if that
  // best-effort write itself failed.
  const ledgerRows = run.sessionId
    ? await db
      .select({
        toolName: aiToolExecutions.toolName,
        status: aiToolExecutions.status,
        durationMs: aiToolExecutions.durationMs,
        createdAt: aiToolExecutions.createdAt,
        completedAt: aiToolExecutions.completedAt,
        errorMessage: aiToolExecutions.errorMessage,
      })
      .from(aiToolExecutions)
      .where(eq(aiToolExecutions.sessionId, run.sessionId))
      .orderBy(asc(aiToolExecutions.createdAt))
    : [];

  // #4442 W05 — read by `requesting_agent_run_id`, NOT by `run.intent_ids`.
  // That column only ever lists PENDING intents (see its docstring in
  // schema/aiAgents.ts and OutcomeProposedAction.intentId's in runLoop.ts): an
  // intent that was decided, auto-executed or expired drops out of the array.
  // Act mode makes exactly those the interesting outcomes, so a pending-only
  // read would silently drop the proposals this page most needs to report.
  // `run.intent_ids` is left populated as-is for every other consumer
  // (ticketProposal below still reads it); this route just stops depending on
  // it. TWO org predicates: the run's OWN org pins the read, and the caller's
  // condition stays as defence-in-depth beside RLS — same posture as the
  // batched hostname read below.
  //
  // W2 #11085: plus the caller's own pending approval row per intent
  // (selectRunIntentsForCaller's header).
  const intentRows = await selectRunIntentsForCaller({
    runId: run.id,
    runOrgId: run.orgId,
    userId: auth.user.id,
    orgCondition: auth.orgCondition(actionIntents.orgId),
  });

  // Phase 2 wave P2-2 (scheduled sweeps), Task A7 — a sweep run is
  // device-less but its findings each name one device, so the detail needs
  // hostnames for ids that are NOT `run.device_id`. ONE batched read for the
  // whole findings list (never a lookup per finding); empty for every
  // non-sweep run, which skips the query entirely.
  //
  // TWO org predicates, and both are load-bearing (review round 1,
  // IMPORTANT 1). `sweepDeviceIds` are read out of `outcome.sweepFindings`,
  // which is MODEL-AUTHORED text: nothing in the jsonb guarantees those ids
  // belong to this run's org. `auth.orgCondition` alone only bounds them to
  // the CALLER's accessible set — which, for a partner-scoped caller, spans
  // every sibling org — so a finding naming a device in org B would render
  // org B's hostname inside org A's run detail. `eq(devices.orgId,
  // run.orgId)` pins the read to the run's OWN org, and the auth condition
  // stays as defence-in-depth beside RLS (matching the two reads above). A
  // device that fails either simply projects a null hostname.
  // AI patch agent W01 (#5747): a patch plan's item devices ride the SAME
  // batched, run-org-pinned read — model-authored ids, same threat model.
  const sweepDeviceIds = [...new Set([
    ...sweepFindingDeviceIds(run.outcome),
    ...patchPlanDeviceIds(run.outcome),
  ])];
  const hostnameRows = sweepDeviceIds.length > 0
    ? await db
      .select({ id: devices.id, hostname: devices.hostname, displayName: devices.displayName })
      .from(devices)
      .where(and(
        inArray(devices.id, sweepDeviceIds),
        eq(devices.orgId, run.orgId),
        auth.orgCondition(devices.orgId),
      ))
    : [];
  const deviceHostnames = new Map(hostnameRows.map((row) => [row.id, row.hostname]));
  // Same row, same org pin: the display name rides along, never a second read.
  const deviceDisplayNames = new Map(
    hostnameRows.flatMap((row) => (row.displayName ? [[row.id, row.displayName] as const] : [])),
  );

  // Phase 2 wave P2-3 (weekly org narrative), Task A7 — the linked narrative
  // artifact's provenance scalars (period + context-truncation), projected out
  // of `report_runs.result` BY POSTGRES rather than pulled whole: that jsonb
  // carries the full rendered markdown, which the run-detail DTO deliberately
  // does not ship. Skipped entirely for every run that links no artifact.
  //
  // The join to `reports` pins the org on the parent definition (report_runs
  // also carries the same owner since #4247, enforced by composite FKs). Both
  // predicates are load-bearing for the same reason the hostname read's two
  // are — `eq(reports.orgId, run.orgId)` pins the artifact to the RUN's org
  // (a partner-scoped caller's accessible set spans siblings), and
  // `auth.orgCondition` stays as defence-in-depth beside RLS.
  const [narrativeArtifactRow] = run.reportRunId
    ? await db
      .select(narrativeArtifactProjection)
      .from(reportRuns)
      .innerJoin(reports, eq(reportRuns.reportId, reports.id))
      .where(and(
        eq(reportRuns.id, run.reportRunId),
        eq(reports.orgId, run.orgId),
        auth.orgCondition(reports.orgId),
      ))
      .limit(1)
    : [];
  const narrativeArtifact = narrativeArtifactRow
    ? {
      reportId: narrativeArtifactRow.reportId ?? null,
      periodStart: narrativeArtifactRow.periodStart ?? null,
      periodEnd: narrativeArtifactRow.periodEnd ?? null,
      contextTruncated: narrativeArtifactRow.contextTruncated === true,
    }
    : null;

  // #4248 W03 (Task 10, OD-7 B) — the narrative's EMAIL delivery counts.
  // Gated on the artifact read above having found the run's artifact under
  // the caller's own org pin + RLS: `report_run_deliveries` carries no
  // org_id (its tenancy is the grandparent `reports` row), so that read is
  // the tenancy check for this one. Read under the request's own context —
  // the parent-FK-join policy admits it.
  //
  // COUNTS ONLY, and each bucket keeps its own meaning: `refused` is
  // terminal (authority, no address, or a provider refusal — three causes, so
  // the copy must not name one), `pending` is not-yet-delivered, `unknown` is
  // ambiguous. `recipientsUnresolved` comes off the outcome and is the reason
  // this object is returned even when there are ZERO delivery rows: otherwise
  // a failed recipient lookup renders exactly like an org with no recipients.
  const recipientsUnresolved = run.outcome?.narrativeRecipientsUnresolved === true;
  const narrativeDelivery = run.profile === 'narrative' && narrativeArtifact && run.reportRunId
    ? await summarizeDeliveries(run.reportRunId).then((s) => ({
      total: s.total,
      sent: s.sent,
      refused: s.failed,
      pending: s.pending,
      unknown: s.unknown,
      recipientsUnresolved,
    }))
    : null;

  // Fleet Designer W01 (#5651), Task 9 — the linked fleet design artifact's
  // provenance scalars, projected out of `report_runs.result` BY POSTGRES
  // for the same reason the narrative read above is: that jsonb carries the
  // full rendered markdown and every legacy-script/automation section,
  // which the run-detail DTO deliberately does not ship. Gated on
  // `run.profile === 'design'` (unlike the narrative read above, which fires
  // on `reportRunId` alone) because a design run's linked artifact carries
  // `summary.fleetDesign`, not `summary.narrative` — querying the wrong
  // projection would just read back nulls, so the profile gate is what
  // keeps this from being a wasted round trip on every other profile.
  //
  // Same tenancy shape as the narrative read: the join to `reports` carries
  // the org pin (`report_runs` has no `org_id` of its own), and
  // `auth.orgCondition` stays as defence-in-depth beside RLS.
  const [fleetDesignArtifactRow] = run.profile === 'design' && run.reportRunId
    ? await db
      .select(fleetDesignArtifactProjection)
      .from(reportRuns)
      .innerJoin(reports, eq(reportRuns.reportId, reports.id))
      .where(and(
        eq(reportRuns.id, run.reportRunId),
        eq(reports.orgId, run.orgId),
        auth.orgCondition(reports.orgId),
      ))
      .limit(1)
    : [];
  const fleetDesignArtifact = fleetDesignArtifactRow
    ? {
      reportId: fleetDesignArtifactRow.reportId ?? null,
      generatedAt: fleetDesignArtifactRow.generatedAt ?? null,
      evidenceTruncated: fleetDesignArtifactRow.evidenceTruncated === true,
    }
    : null;

  // Phase 2 wave P2-4 (#4191), Task A10 — the ticket_drafts rows THIS RUN
  // produced, for ticketProposal.draftsWritten. A LIVE query, not something
  // read off the persisted outcome jsonb: a draft intent left
  // `pending_approval` has not written its `ticket_drafts` row yet (that only
  // happens later, when a human approves and the intent releases through
  // Task 5's `draft` executor) — see `RunTraceDraftRowInput`'s docstring.
  // Skipped entirely for every non-ticket run. `eq(ticketDrafts.orgId,
  // run.orgId)` pins the read to the RUN's own org for the same reason the
  // sweep-hostname and narrative-artifact reads above do (a partner-scoped
  // caller's `auth.orgCondition` alone spans every sibling org); that stays
  // as defence-in-depth beside RLS.
  //
  // Issue #4467 — also selects `content` and `state`, and orders newest
  // first: `buildRunTrace`/`mapTicketProposal` now derive
  // `ticketProposal.draftReply`/`draftResolutionNote` off this SAME live row
  // (when one exists for the kind) instead of always echoing the persisted
  // proposal text, so the two representations of a written draft can't
  // disagree. `content` never reaches `draftsWritten` on the wire itself —
  // it only feeds that derivation (see the docstrings on
  // `RunTraceDraftRowInput` and `mapTicketProposal`/`pickDraftText`).
  //
  // More than one row of the SAME kind can be linked to this run_id — the
  // `draft` tool executor (aiToolsTicketing.ts, action 'draft') supersedes
  // the ticket's previously-active draft of that kind and inserts a new row
  // on every call, including its own unique-violation retry path, and this
  // query has no per-run uniqueness to lean on (`ticket_drafts_active_uq` is
  // scoped to `(ticket_id, kind)`, not `(run_id, kind)`). `state` +
  // `ORDER BY created_at DESC` let `pickDraftText` deterministically prefer
  // the row that is actually still `active` (falling back to the most
  // recently written row of that kind if none is), rather than an arbitrary
  // one — see that function's docstring.
  const draftRows = run.triggerKind === 'ticket'
    ? await db
      .select({
        id: ticketDrafts.id,
        kind: ticketDrafts.kind,
        content: ticketDrafts.content,
        state: ticketDrafts.state,
      })
      .from(ticketDrafts)
      .where(and(
        eq(ticketDrafts.runId, run.id),
        eq(ticketDrafts.orgId, run.orgId),
        auth.orgCondition(ticketDrafts.orgId),
      ))
      .orderBy(desc(ticketDrafts.createdAt))
    : [];

  // Execution plane W05 (spec §5.8, §7 step 7). Both reads carry the run's OWN
  // org id as well as `auth.orgCondition`, for the same reason the hostname and
  // narrative reads above do: a partner-scoped caller's accessible set spans
  // every sibling org, and these rows are keyed by run id alone.
  //
  // Both are gated on the `analysis` profile, the same way `draftRows` above is
  // gated on a ticket trigger: only an `analysis` run can create a workspace or
  // produce artifacts, so for every other profile — which is the overwhelming
  // majority of runs on this endpoint — these two queries would be guaranteed
  // to return nothing.
  const isAnalysisRun = run.profile === 'analysis';

  const artifactRows = isAnalysisRun
    ? await db
      .select()
      .from(aiRunArtifacts)
      .where(and(
        eq(aiRunArtifacts.runId, run.id),
        eq(aiRunArtifacts.orgId, run.orgId),
        auth.orgCondition(aiRunArtifacts.orgId),
      ))
      .orderBy(desc(aiRunArtifacts.createdAt))
    : [];

  const [workspaceRow] = isAnalysisRun
    ? await db
      .select({
        backend: aiRunWorkspaces.backend,
        region: aiRunWorkspaces.region,
        status: aiRunWorkspaces.status,
        bootstrapHash: aiRunWorkspaces.bootstrapHash,
        runtimeImage: aiRunWorkspaces.runtimeImage,
        createdAt: aiRunWorkspaces.createdAt,
        readyAt: aiRunWorkspaces.readyAt,
        destroyedAt: aiRunWorkspaces.destroyedAt,
        cpuMs: aiRunWorkspaces.cpuMs,
        wallMs: aiRunWorkspaces.wallMs,
        memAllocatedMb: aiRunWorkspaces.memAllocatedMb,
        stagedBytes: aiRunWorkspaces.stagedBytes,
        artifactBytes: aiRunWorkspaces.artifactBytes,
        stepCount: aiRunWorkspaces.stepCount,
        steps: aiRunWorkspaces.steps,
      })
      .from(aiRunWorkspaces)
      .where(and(
        eq(aiRunWorkspaces.runId, run.id),
        eq(aiRunWorkspaces.orgId, run.orgId),
        auth.orgCondition(aiRunWorkspaces.orgId),
      ))
      .limit(1)
    : [];

  // Wisp analysis sessions W06 — the analysis chain this run belongs to.
  // Keyed on `chainRootRunId ?? id`: a root run has no lineage of its own
  // (`chain_root_run_id` is null on it even after it was continued), so its
  // own id is the key that finds its continuations. Pinned to `run.orgId` as
  // well as `auth.orgCondition` for the same reason as the reads above (a
  // partner-scoped caller's accessible set spans sibling orgs); the site
  // ceiling applies as it does to the run lookup, so a site-restricted caller
  // never sees a step it could not open. `goal` is projected in SQL rather
  // than reading `trigger_ref` whole: a continuation stores a seed of up to
  // 4 KB there. Ordered and capped in SQL; `projectRunChain` re-sorts anyway.
  const chainRootId = run.chainRootRunId ?? run.id;
  const chainRows = isAnalysisRun
    ? await db
      .select({
        id: aiAgentRuns.id,
        continuedFromRunId: aiAgentRuns.continuedFromRunId,
        chainDepth: aiAgentRuns.chainDepth,
        status: aiAgentRuns.status,
        costCents: aiAgentRuns.costCents,
        computeCents: aiAgentRuns.computeCents,
        goal: sql<string | null>`${aiAgentRuns.triggerRef}->>'goal'`,
        queuedAt: aiAgentRuns.queuedAt,
      })
      .from(aiAgentRuns)
      .where(and(
        eq(aiAgentRuns.orgId, run.orgId),
        auth.orgCondition(aiAgentRuns.orgId),
        runSiteScopeCondition(auth),
        eq(aiAgentRuns.profile, 'analysis'),
        or(eq(aiAgentRuns.id, chainRootId), eq(aiAgentRuns.chainRootRunId, chainRootId)),
      ))
      .orderBy(asc(aiAgentRuns.chainDepth), asc(aiAgentRuns.queuedAt), asc(aiAgentRuns.id))
      .limit(AI_AGENT_RUN_CHAIN_MAX_STEPS)
    : [];

  // The site a `site`-scope run was frozen to, by name. Org-pinned like every
  // read above; a missing or invisible site reads as an unnamed site.
  const frozenScope = isAnalysisRun ? run.stagedInputs?.scope : undefined;
  const [siteRow] = frozenScope?.kind === 'site' && frozenScope.siteId
    ? await db
      .select({ name: sites.name })
      .from(sites)
      .where(and(
        eq(sites.id, frozenScope.siteId),
        eq(sites.orgId, run.orgId),
        auth.orgCondition(sites.orgId),
      ))
      .limit(1)
    : [];

  // Both fields come from the same left-joined ai_agents row, so they are
  // either both present or both null together.
  const agent = run.agentName !== null && run.agentKind !== null
    ? { name: run.agentName, kind: run.agentKind }
    : null;
  const detail = buildRunTrace(
    run,
    agent,
    run.deviceHostname ? { hostname: run.deviceHostname } : null,
    ledgerRows,
    intentRows,
    deviceHostnames,
    narrativeArtifact,
    draftRows,
    fleetDesignArtifact,
    narrativeDelivery,
    // `toArtifactDto` is what keeps `blobKey` inside the API (W01).
    artifactRows.map(toArtifactDto),
    workspaceRow ?? null,
    isAnalysisRun ? { chainRows, siteName: siteRow?.name ?? null } : null,
    deviceDisplayNames,
  );
  const permissions = c.get('permissions') as UserPermissions | undefined;
  const triggerRecord = (await loadRunTriggerRecords(auth, permissions, [run])).get(run.id) ?? null;
  const categoryName = await loadSuggestedCategoryName(
    auth, permissions, run, detail.ticketProposal?.fields?.categoryId?.value,
  );
  return c.json({
    data: {
      ...detail,
      ...(categoryName && detail.ticketProposal
        ? { ticketProposal: { ...detail.ticketProposal, categoryName } }
        : {}),
      triggerRecord,
      progress,
    },
  });
});

/**
 * Phase 2 wave P2-1 (alert verdicts), Task 8. Thumbs up/down on a verdict a
 * `verdict`-profile run produced — NOT a mutation of customer data (it never
 * touches `alerts` or anything an org admin would consider "theirs"), so
 * this is gated on the same read permission as `GET /runs`/`GET
 * /runs/:runId` above, not `requireAiWrite`. `recordVerdictFeedback` updates
 * by `verdictId` alone and relies on the request's ambient RLS context (see
 * its own docstring) — a verdict outside the caller's org 404s the same way
 * an out-of-org run id does on the routes above.
 *
 * Task 14 carry-in B (PR-A review): a caller must not silently overwrite
 * ANOTHER user's already-recorded feedback (their own changed mind is fine)
 * — `recordVerdictFeedback`'s `'conflict'` result answers 409 here. A
 * successful write is audited (`ai_agent.verdict_feedback`), same as the
 * other two write paths that answer through this file directly (manual
 * trigger, circuit reset) — see the file-level NOTE for why the AGENT
 * mutation handlers above are the exception, not this one.
 */
aiAgentsRoutes.post(
  '/verdicts/:verdictId/feedback',
  scopes,
  requireAiRead,
  zValidator('json', z.object({ feedback: z.enum(['up', 'down']) })),
  async (c) => {
    const auth = c.get('auth');
    const verdictId = uuidParam(c, 'verdictId');
    if (!verdictId) return c.json({ error: 'Verdict not found' }, 404);

    const { feedback } = c.req.valid('json');
    const result = await recordVerdictFeedback(auth, verdictId, feedback);
    if (result.status === 'not_found') return c.json({ error: 'Verdict not found' }, 404);
    if (result.status === 'conflict') {
      return c.json({ error: 'Feedback already recorded by another user' }, 409);
    }

    writeRouteAudit(c, {
      orgId: result.orgId,
      action: 'ai_agent.verdict_feedback',
      resourceType: 'ai_alert_verdict',
      resourceId: verdictId,
      details: { feedback },
      result: 'success',
    });
    return c.json({ ok: true });
  },
);

/**
 * Phase 2 wave P2-6 (#4193), Task A8 — the "AI operations impact" reporting
 * surface: an estimated-time-saved dashboard over `ai_agent_impact_daily`.
 * All four routes are registered here, immediately after the verdict-feedback
 * block and BEFORE `GET /:id` below — same reason as `/effective`,
 * `/policy-decidable-keys` and `/runs/:runId` above them: a literal path
 * segment ("impact") must not fall into the `:id` param route.
 */

/**
 * `GET /ai/agents/impact?window=7|30|90[&orgId]` — no MFA (a read). A
 * system-scoped caller MUST name one org (one weight set belongs to one
 * partner); `orgId` present but outside the caller's accessible set is a
 * 403. `loadImpactSummary` (A7) carries its own defensive copy of both
 * checks — this is the primary gate.
 */
aiAgentsRoutes.get(
  '/impact',
  scopes,
  requireAiRead,
  zValidator('query', impactQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');

    if (query.orgId !== undefined) {
      if (!auth.canAccessOrg(query.orgId)) {
        return c.json({ error: 'Access to this organization denied' }, 403);
      }
    } else if (auth.scope === 'system') {
      return c.json({
        error: 'org_id_required',
        message: 'A system-scoped impact query must name one organization — one weight set belongs to one partner.',
      }, 400);
    }

    const data = await loadImpactSummary(auth, query);
    return c.json({ data });
  },
);

/**
 * AI Scorecard W04 (#5761, refs #4182) —
 * `GET /ai/agents/impact/measured?window=7|30|90[&orgId]`.
 *
 * A SEPARATE endpoint rather than a widening of `/impact`: the measured queries
 * are heavier and have different authorization outcomes *per signal*, so folding
 * them in would make the estimate band's latency hostage to the measured band's
 * and force the estimate DTO to grow an `omitted` vocabulary it does not need.
 *
 * Same `scopes` + `requireAiRead` gate as `/impact` — the measured band's EXTRA
 * requirements (unrestricted site scope; the time-entry permission for the
 * technician-minutes arm) are enforced inside `loadMeasuredImpact` as
 * **omissions, not 403s**: a partner admin should see two of three signals, not
 * an error page. A system-scope caller must name one org, exactly as above.
 *
 * `impactMeasuredQuerySchema` is `.strict()`, so a client-supplied `through` is
 * a 400 rather than a silently-ignored key — `through` is always the last
 * complete UTC day, computed server-side.
 */
aiAgentsRoutes.get(
  '/impact/measured',
  scopes,
  requireAiRead,
  zValidator('query', impactMeasuredQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');

    if (query.orgId !== undefined) {
      if (!auth.canAccessOrg(query.orgId)) {
        return c.json({ error: 'Access to this organization denied' }, 403);
      }
    } else if (auth.scope === 'system') {
      return c.json({
        error: 'org_id_required',
        message: 'A system-scoped impact query must name one organization — one weight set belongs to one partner.',
      }, 400);
    }

    // Fails CLOSED when the middleware did not resolve a permission set: the
    // technician-minutes arm omits itself rather than being published to a
    // caller whose authority we could not establish.
    const permissions = c.get('permissions') as UserPermissions | undefined;
    const data = await loadMeasuredImpact(auth, permissions, query);
    return c.json({ data });
  },
);

/**
 * AI-run helpdesk loop W01 (#4176, #12384) —
 * `GET /ai/agents/impact/helpdesk?window=7|30|90[&orgId]`.
 *
 * How AI reply drafts ended and how many approval cards ticket-linked runs
 * raised. Same gate and org rules as `/impact/measured`; a site-restricted
 * caller gets the band omitted (not a 403) inside `loadHelpdeskImpact`.
 */
aiAgentsRoutes.get(
  '/impact/helpdesk',
  scopes,
  requireAiRead,
  zValidator('query', impactMeasuredQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');

    if (query.orgId !== undefined) {
      if (!auth.canAccessOrg(query.orgId)) {
        return c.json({ error: 'Access to this organization denied' }, 403);
      }
    } else if (auth.scope === 'system') {
      return c.json({
        error: 'org_id_required',
        message: 'A system-scoped impact query must name one organization.',
      }, 400);
    }

    const data = await loadHelpdeskImpact(auth, query);
    return c.json({ data });
  },
);

/**
 * `GET /ai/agents/impact/spend?window=7|30|90[&orgId]` (#16113) — agent spend
 * by kind of work, and what that work produced. Same gate and org rules as
 * `/impact/helpdesk`; a site-restricted caller gets it omitted (not a 403)
 * inside `loadImpactSpend`.
 */
aiAgentsRoutes.get(
  '/impact/spend',
  scopes,
  requireAiRead,
  zValidator('query', impactMeasuredQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');

    if (query.orgId !== undefined) {
      if (!auth.canAccessOrg(query.orgId)) {
        return c.json({ error: 'Access to this organization denied' }, 403);
      }
    } else if (auth.scope === 'system') {
      return c.json({
        error: 'org_id_required',
        message: 'A system-scoped impact query must name one organization.',
      }, 400);
    }

    const data = await loadImpactSpend(auth, query);
    return c.json({ data });
  },
);

/**
 * `POST /ai/agents/impact/rebuild[?orgId]` — manual refresh. Targets one org
 * (`orgId`, 403 if inaccessible) or every org the caller can reach
 * (`auth.accessibleOrgIds`; `null` means unrestricted system scope, which
 * must then name one org the same way `GET /impact` does). Deterministic
 * job ids (`enqueueImpactRollupForOrgs` → `buildImpactRollupJobId`) make a
 * repeated press a natural no-op, so this is safe to call repeatedly.
 */
aiAgentsRoutes.post(
  '/impact/rebuild',
  scopes,
  requireAiWrite,
  zValidator('query', impactRebuildQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const { orgId } = c.req.valid('query');

    let orgIds: string[];
    if (orgId !== undefined) {
      if (!auth.canAccessOrg(orgId)) {
        return c.json({ error: 'Access to this organization denied' }, 403);
      }
      orgIds = [orgId];
    } else if (auth.accessibleOrgIds === null) {
      return c.json({
        error: 'org_id_required',
        message: 'A system-scoped impact rebuild must name one organization.',
      }, 400);
    } else {
      orgIds = auth.accessibleOrgIds;
    }

    if (orgIds.length > AI_AGENT_IMPACT_REBUILD_MAX_ORGS) {
      return c.json({
        error: 'too_many_orgs',
        limit: AI_AGENT_IMPACT_REBUILD_MAX_ORGS,
        count: orgIds.length,
      }, 409);
    }

    const through = lastCompleteUtcDay();
    const from = shiftUtcDay(through, -(AI_AGENT_IMPACT_REBUILD_DAYS - 1));
    const queued = await enqueueImpactRollupForOrgs(orgIds, from, through);

    writeRouteAudit(c, {
      orgId: orgId ?? null,
      action: 'ai_agent_impact.rebuild_requested',
      resourceType: 'ai_agent_impact',
      details: { orgCount: orgIds.length, from, through },
      result: 'success',
    });

    return c.json({ queued, from, through }, 202);
  },
);

/**
 * `PUT /ai/agents/impact/weights` — an estimate-model preference, not a
 * credential or a destructive act, so deliberately NO `requireMfa()` (unlike
 * `DELETE /:id` below, which removes an agent policy — plan Deviation 5).
 * Gated on `canManagePartnerWidePolicies`, checked here BEFORE resolving a
 * partnerId so an organization-scoped or selected-access caller 403s without
 * ever needing one; `saveImpactWeights` (A6) re-checks the same capability
 * as a second gate for any future non-route caller.
 */
aiAgentsRoutes.put(
  '/impact/weights',
  scopes,
  requireAiWrite,
  zValidator('json', impactWeightsSchema),
  async (c) => {
    const auth = c.get('auth');
    if (!canManagePartnerWidePolicies(auth)) {
      return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
    }

    const overrides = c.req.valid('json');
    try {
      const partnerId = await resolveImpactPartnerId(auth);
      const { before, after, effective } = await saveImpactWeights(auth, partnerId, overrides);
      writeRouteAudit(c, {
        orgId: null,
        action: 'ai_agent_impact_weights.updated',
        resourceType: 'ai_agent_impact_weights',
        resourceId: partnerId,
        details: { before, after },
        result: 'success',
      });
      return c.json({ data: { effective, overrides: after } });
    } catch (err) {
      return mapError(c, err);
    }
  },
);

/** `DELETE /ai/agents/impact/weights` — resets to defaults. Same gate as the PUT above. */
aiAgentsRoutes.delete('/impact/weights', scopes, requireAiWrite, async (c) => {
  const auth = c.get('auth');
  if (!canManagePartnerWidePolicies(auth)) {
    return c.json({ error: PARTNER_WIDE_WRITE_DENIED_MESSAGE }, 403);
  }

  try {
    const partnerId = await resolveImpactPartnerId(auth);
    const { before, after, effective } = await saveImpactWeights(auth, partnerId, null);
    writeRouteAudit(c, {
      orgId: null,
      action: 'ai_agent_impact_weights.updated',
      resourceType: 'ai_agent_impact_weights',
      resourceId: partnerId,
      details: { before, after },
      result: 'success',
    });
    return c.json({ data: { effective, overrides: after } });
  } catch (err) {
    return mapError(c, err);
  }
});

aiAgentsRoutes.get('/:id', scopes, requireAiRead, async (c) => {
  const auth = c.get('auth');
  const id = uuidParam(c, 'id');
  const row = id ? await getAgent(auth, id) : null;
  if (!row) return c.json({ error: 'Agent not found' }, 404);
  return c.json({ data: mapRow(row) });
});

aiAgentsRoutes.get(
  '/:id/runs',
  scopes,
  requireAiRead,
  zValidator('query', z.object({
    limit: z.coerce.number().int().min(1).max(100).default(25),
  })),
  async (c) => {
    const auth = c.get('auth');
    const id = uuidParam(c, 'id');
    const row = id ? await getAgent(auth, id) : null;
    if (!row) return c.json({ error: 'Agent not found' }, 404);

    const { limit } = c.req.valid('query');
    // Same org predicate as GET /runs/:runId. A partner-wide agent's runs are
    // owned by the DEVICE's org, not the agent's, so filtering by the agent
    // alone would show a partner admin every org's runs for that baseline
    // regardless of which orgs they can actually reach.
    //
    // Review fix (#3828): projected through the same list-item mapper as the
    // org-wide `GET /runs` above. The prior `db.select()` (no projection)
    // put the whole `outcome` jsonb on the wire under the identical
    // ai_agents:read gate the hardened routes enforce — including
    // proposedActions[].args, the verbatim raw tool input the model
    // proposed. No in-repo consumer of the raw shape exists (apps/web,
    // apps/portal, apps/mobile, e2e-tests grepped clean), so there is no
    // legacy wire shape to preserve.
    const runs = await db
      .select({
        id: aiAgentRuns.id,
        agentId: aiAgentRuns.agentId,
        orgId: aiAgentRuns.orgId,
        orgName: organizations.name,
        deviceId: aiAgentRuns.deviceId,
        status: aiAgentRuns.status,
        triggerKind: aiAgentRuns.triggerKind,
        profile: aiAgentRuns.profile,
        runVerdict: runVerdictSql(aiAgentRuns.outcome, aiAgentRuns.status),
        // Shares `mapRunListItem` with the org-wide list above, so it shares
        // its wire shape too — including the findings count and the summary
        // excerpt. Counted in Postgres for the same reason: never select the
        // outcome blob on a list route.
        findingsToReview: findingsToReviewSql(aiAgentRuns.outcome),
        summary: aiAgentRuns.summary,
        queuedAt: aiAgentRuns.queuedAt,
        startedAt: aiAgentRuns.startedAt,
        finishedAt: aiAgentRuns.finishedAt,
        costCents: aiAgentRuns.costCents,
      })
      .from(aiAgentRuns)
      .leftJoin(organizations, eq(aiAgentRuns.orgId, organizations.id))
      .where(and(
        eq(aiAgentRuns.agentId, row.id),
        auth.orgCondition(aiAgentRuns.orgId),
        runSiteScopeCondition(auth),
      ))
      .orderBy(desc(aiAgentRuns.queuedAt))
      .limit(limit);
    // agentName comes from the already-loaded, RLS-visible `row` (this route
    // is scoped to one agent), not a join — every run here shares it.
    return c.json({ data: runs.map((r) => mapRunListItem({ ...r, agentName: row.name })) });
  },
);

/**
 * #12951 — a person stops a run that is queued, running or parked
 * `awaiting_approval`.
 *
 * Gated like the manual trigger below (`ai_agents:write` and MFA; the run's
 * org via `auth.orgCondition`, its device's site via `runSiteScopeCondition`,
 * the same predicates `GET /runs/:runId` reads it through), and only by a
 * person: `requireInteractiveSession` refuses an AI agent, an API key and an
 * MCP OAuth grant before any lookup, whatever the MFA configuration.
 *
 * The stop is a compare-and-set on the run row (`stopAgentRun`); a running
 * loop notices it on its next message, tool call or poll and aborts. An
 * `awaiting_approval` run's pending steps are left to their own decision or
 * expiry. A run that already ended answers 409 `run_not_live` with its status,
 * and nothing is audited for it, so stopping twice is harmless.
 */
aiAgentsRoutes.post(
  '/runs/:runId/cancel',
  scopes,
  requireInteractiveSession(),
  requireAiWrite,
  requireMfa(),
  async (c) => {
    const runId = uuidParam(c, 'runId');
    if (!runId) return c.json({ error: 'Run not found' }, 404);
    const auth = c.get('auth');

    const [run] = await db
      .select({ id: aiAgentRuns.id, orgId: aiAgentRuns.orgId, agentId: aiAgentRuns.agentId })
      .from(aiAgentRuns)
      .where(and(
        eq(aiAgentRuns.id, runId),
        auth.orgCondition(aiAgentRuns.orgId),
        runSiteScopeCondition(auth),
      ))
      .limit(1);
    if (!run) return c.json({ error: 'Run not found' }, 404);

    const result = await stopAgentRun(run.id, 'stopped_by_user');
    if (result.kind === 'not_found') return c.json({ error: 'Run not found' }, 404);
    if (result.kind === 'not_live') {
      return c.json({ error: 'Run is not live', code: 'run_not_live', status: result.status }, 409);
    }

    writeRouteAudit(c, {
      orgId: run.orgId,
      action: RUN_STOP_AUDIT_ACTION,
      resourceType: 'ai_agent_run',
      resourceId: run.id,
      details: { reason: 'stopped_by_user', previousStatus: result.from, agentId: run.agentId },
      result: 'success',
    });
    return c.json({ data: { runId: run.id, status: 'cancelled', previousStatus: result.from } });
  },
);

// Triggering autonomous work on a customer machine is at least as consequential
// as editing the policy, so it carries the same write-permission and MFA gates as
// every mutating route in this file.
aiAgentsRoutes.post(
  '/:id/runs',
  scopes,
  requireAiWrite,
  requireMfa(),
  zValidator('json', triggerAgentRunSchema),
  async (c) => {
    const auth = c.get('auth');
    const id = uuidParam(c, 'id');
    if (!id) return c.json({ error: 'Agent not found' }, 404);

    const { deviceId } = c.req.valid('json');

    // #7943 — self-managed DB context (SELF_MANAGED_DB_CONTEXT_ROUTES): no
    // request transaction is held. `createAndEnqueueAgentRun` opens its own
    // system transaction(s) and enqueues after they commit; under the ambient
    // request transaction every manual run pinned a second pooled connection
    // for the whole admission (#2417 / #6671). So the phases are sequential,
    // never nested: both authorization reads run in ONE short caller-scoped
    // context (dbAccessContextFromAuth: the same tenant scope the request
    // transaction carried — a foreign agent or device is simply not found;
    // only the user id is withheld for ai_agent / service-principal callers),
    // it commits, and only then does admission run with nothing held.
    const authz = await withAuthDbAccessContext(auth, async () => {
      const agent = await getAgent(auth, id);
      if (!agent) return { error: 'Agent not found' } as const;
      const access = await verifyDeviceAccess(deviceId, auth);
      if ('error' in access) return { error: access.error } as const;
      return { agent, device: access.device } as const;
    });
    if ('error' in authz) return c.json({ error: authz.error }, 404);
    const { agent, device } = authz;

    // Every outcome below is audited: `createAndEnqueueAgentRun` writes no audit
    // row of its own, so this closure is the only record of which human asked
    // for autonomous work on this device — including when the answer was "no".
    const auditTrigger = (result: 'success' | 'failure', details: Record<string, unknown>) => {
      writeRouteAudit(c, {
        orgId: device.orgId,
        action: 'ai_agent.run.manual_trigger',
        resourceType: 'ai_agent',
        resourceId: agent.id,
        resourceName: agent.name,
        details,
        result,
      });
    };

    // Fleet Designer (W01): this route is the DEVICE lane. A designer run is
    // device-less and belongs on POST /ai/fleet-design/runs; admitted here it
    // would carry a deviceId and — because this call omits `profile`, which
    // defaults to 'full' — would run without the design profile's read-only
    // tool floor and zero action budget. Admission refuses the pairing too
    // (ownership_mismatch); this is the honest 400 that says why, and it is
    // checked before the run is attempted so nothing is queued.
    if (agent.kind === 'designer') {
      auditTrigger('failure', { deviceId, reason: 'kind_not_device_triggerable' });
      return c.json({ error: 'kind_not_device_triggerable' }, 400);
    }

    // The loaded row is an authorization/visibility handle and supplies the
    // requested kind. Admission deliberately re-resolves the effective agent,
    // which may be an org override or partner baseline different from this row.
    // Runs belong to the device's organization, never the agent's: a visible
    // partner-wide agent has no orgId of its own.
    const result = await createAndEnqueueAgentRun({
      orgId: device.orgId,
      kind: agent.kind,
      triggerKind: 'manual',
      deviceId,
      // A human pressing "run now" twice means twice. Dedupe keys collapse
      // repeated event-driven delivery, not distinct explicit instructions.
      dedupeKey: `manual:${randomUUID()}`,
      triggerRef: { requestedByUserId: auth.user.id, agentId: agent.id },
    });

    if (!result.created) {
      auditTrigger('failure', { deviceId, reason: result.skipped });
      // Admission declined, so no run row exists. An honest conflict — including
      // for `kill_switch_off` — beats reporting success for work nobody queued.
      return c.json({ error: 'run_skipped', reason: result.skipped }, 409);
    }

    if (result.run.status === 'failed') {
      auditTrigger('failure', { deviceId, runId: result.run.id, errorCode: result.run.errorCode });
      // Admission inserted the row and then marked it terminal-failed because the
      // BullMQ enqueue did not land; 202 would promise processing that cannot happen.
      return c.json({
        error: 'run_enqueue_failed',
        code: result.run.errorCode ?? 'enqueue_failed',
        runId: result.run.id,
      }, 503);
    }

    auditTrigger('success', { deviceId, runId: result.run.id, triggerKind: 'manual' });
    return c.json({ data: { runId: result.run.id, status: result.run.status } }, 202);
  },
);

aiAgentsRoutes.post(
  '/',
  scopes,
  requireAiWrite,
  requireMfa(),
  zValidator('json', createAiAgentSchema),
  async (c) => {
    const auth = c.get('auth');
    const body = c.req.valid('json');
    const partnerGroupIds = await findPartnerOwnedGroupIds(body.triggers?.deviceGroupIds ?? []);
    if (partnerGroupIds.length > 0) return c.json(partnerGroupTargetRefusal(partnerGroupIds), 400);
    let owner: { orgId: string | null; partnerId: string | null };

    if (body.ownerScope === 'partner') {
      if (!auth.partnerId) {
        return c.json({ error: 'Partner-wide agents require partner scope' }, 403);
      }
      owner = { orgId: null, partnerId: auth.partnerId };
    } else {
      const orgResult = resolveOrgId(auth, body.orgId, true);
      if ('error' in orgResult) {
        return c.json({ error: orgResult.error }, orgResult.status);
      }
      if (!orgResult.orgId) {
        return c.json({ error: 'orgId is required' }, 400);
      }
      owner = { orgId: orgResult.orgId, partnerId: null };
    }

    try {
      const row = await createAgent(auth, owner, body);
      return c.json({ data: mapRow(row), ...(await flowToolSaveWarnings(row)) }, 201);
    } catch (err) {
      return mapError(c, err);
    }
  },
);

aiAgentsRoutes.patch(
  '/:id',
  scopes,
  requireAiWrite,
  requireMfa(),
  zValidator('json', updateAiAgentSchema),
  async (c) => {
    const auth = c.get('auth');
    const body = c.req.valid('json');
    const id = uuidParam(c, 'id');
    if (!id) return c.json({ error: 'Agent not found' }, 404);
    try {
      const partnerGroupIds = await findPartnerOwnedGroupIds(body.triggers?.deviceGroupIds ?? []);
      if (partnerGroupIds.length > 0) return c.json(partnerGroupTargetRefusal(partnerGroupIds), 400);
      const row = await updateAgent(auth, id, body);
      return c.json({ data: mapRow(row), ...(await flowToolSaveWarnings(row)) });
    } catch (err) {
      return mapError(c, err);
    }
  },
);

aiAgentsRoutes.delete('/:id', scopes, requireAiWrite, requireMfa(), async (c) => {
  const auth = c.get('auth');
  const id = uuidParam(c, 'id');
  if (!id) return c.json({ error: 'Agent not found' }, 404);
  try {
    const row = await disableAgent(auth, id);
    return c.json({ data: mapRow(row) });
  } catch (err) {
    return mapError(c, err);
  }
});

/** `POST /:id/enable` against a row that is not disabled. Not an error the
 *  operator can act on beyond "it is already live", so it is a 409 rather
 *  than the 404 a missing row gets — conflating them would tell an operator
 *  their agent had vanished. */
class AgentNotDisabledError extends Error {
  readonly code = 'agent_not_disabled';

  constructor() {
    super('agent_not_disabled');
    this.name = 'AgentNotDisabledError';
  }
}

/**
 * The way back from `DELETE /:id`.
 *
 * Disable is a soft delete (`disabled_at`), so the row, its run history and
 * its evidence all survive — but until this route existed there was no way to
 * bring one back, and the settings page reported a tenant whose only agent had
 * been disabled as a tenant with no agents at all.
 *
 * Same gates as DELETE: `scopes`, `requireAiWrite`, `requireMfa()`, plus
 * `assertAgentWriteAllowed` (the partner-wide branch of which is
 * `canManagePartnerWidePolicies`). Deliberately NOT a `PATCH /:id` field:
 * `updateAgent` refuses a disabled row outright, and re-enabling is a
 * different authorization question from editing a policy.
 *
 * `enabled` stays FALSE. Disable set it false on the way out, and restoring an
 * agent straight back into service — possibly in `act` mode, possibly with a
 * partner-wide schedule still attached — is a second decision the operator
 * makes deliberately on the form, not a side effect of un-archiving. The
 * managed automation stays disabled with it; `updateAgent`'s
 * `syncManagedAutomation` re-enables it when the operator turns the agent on.
 *
 * COUNTERINTUITIVE CONSEQUENCE, for an ORG-owned row under a live partner-wide
 * baseline of the same kind: re-enabling can turn that org's coverage OFF.
 * `mergePolicies` (effectivePolicy.ts) resolves `enabled` as
 * `partner.enabled && org.enabled`, and a disabled org row is not merged at
 * all — so the org was running on the partner baseline, and un-archiving its
 * override re-introduces an `enabled: false` row that AND-merges the baseline
 * to false. The operator has to switch the restored agent on for the org to
 * get back to where it was. Restoring it enabled instead is NOT the fix: that
 * would silently re-arm whatever mode the row was archived in.
 *
 * Implemented here rather than in `agentService` only because this change was
 * scoped to the route layer; the lock, the tenancy predicate, the conflict
 * pre-check and `recordAgentMutation` are all the service's own, reused.
 */
aiAgentsRoutes.post('/:id/enable', scopes, requireAiWrite, requireMfa(), async (c) => {
  const auth = c.get('auth');
  const id = uuidParam(c, 'id');
  if (!id) return c.json({ error: 'Agent not found' }, 404);
  try {
    const row = await withAgentRowLocked(auth, id, async (existing) => {
      // `withAgentRowLocked` reports only a predicate miss (404); everything
      // else is this callback's job, read off the LOCKED row.
      //
      // Authorization FIRST, conflict second (review finding 8a). The other
      // order let a partner-scoped technician without full org access probe a
      // partner-wide agent and read its archived/live state off the status
      // code — 409 vs 403 — before the write gate had run at all.
      assertAgentWriteAllowed(auth, existing);
      if (existing.disabledAt === null) throw new AgentNotDisabledError();

      // Pre-check the two partial unique indexes on (partner_id, kind) and
      // (org_id, kind) WHERE disabled_at IS NULL — a live agent of this kind
      // may well have been created while this one was disabled. One created
      // between this read and the UPDATE trips the index, in a savepoint so
      // mapError can answer it.
      const [conflict] = await db
        .select({ id: aiAgents.id })
        .from(aiAgents)
        .where(and(
          existing.partnerId === null
            ? eq(aiAgents.orgId, existing.orgId as string)
            : and(eq(aiAgents.partnerId, existing.partnerId), isNull(aiAgents.orgId)),
          eq(aiAgents.kind, existing.kind),
          isNull(aiAgents.disabledAt),
        ))
        .limit(1);
      if (conflict) throw new AgentKindConflictError(existing.kind);

      const [updated] = await withDbTransaction(() => db
        .update(aiAgents)
        .set({
          disabledAt: null,
          disabledBy: null,
          lastUpdatedBy: auth.user.id,
          updatedAt: new Date(),
        })
        .where(and(eq(aiAgents.id, id), isNotNull(aiAgents.disabledAt)))
        .returning());
      if (!updated) throw new AgentAccessDeniedError('Agent not found');
      return updated;
    });

    // The exact pair `disableAgent` records, through the same service helper
    // (review findings 8b/8c). This used to be a fire-and-forget
    // `writeRouteAudit` and NO `ai.agent.policy_changed` publish at all, which
    // made un-archiving the one agent mutation in the product whose policy
    // change never reached the event bus — and whose audit row could be lost
    // after the response had already claimed success. Awaited, so the audit is
    // written before the 200 goes out; `publishPolicyChanged` swallows a bus
    // outage by design (see its docstring) rather than rolling the restore back.
    await recordAgentMutation(row, auth, 'enabled', {
      // The restore leaves the agent switched off on purpose — recorded so the
      // audit row cannot be read as "this agent started running again".
      enabled: row.enabled,
    });
    return c.json({ data: mapRow(row) });
  } catch (err) {
    if (err instanceof AgentNotDisabledError) {
      return c.json({ error: 'Agent is not disabled', code: err.code }, 409);
    }
    return mapError(c, err);
  }
});

/**
 * Wave 6 PR 2 (#3828) — the per-org circuit breaker's read surface. Circuit
 * state is keyed `(org_id, agent_id)`, not just `agent_id` (a partner-wide
 * agent runs against many orgs and a failure streak in one must not read as
 * open for every other), so — same shape as `GET /effective` /
 * `GET /exposure-budget` above — the caller must resolve which org's view of
 * this agent it wants. `resolveOrgId` auto-resolves it for an
 * organization-scoped caller and a single-org partner; anyone else must pass
 * it explicitly.
 */
aiAgentsRoutes.get(
  '/:id/circuit',
  scopes,
  requireAiRead,
  zValidator('query', z.object({ orgId: z.string().guid().optional() })),
  async (c) => {
    const auth = c.get('auth');
    const id = uuidParam(c, 'id');
    if (!id) return c.json({ error: 'Agent not found' }, 404);
    const agent = await getAgent(auth, id);
    if (!agent) return c.json({ error: 'Agent not found' }, 404);

    const { orgId: requestedOrgId } = c.req.valid('query');
    const orgResult = resolveOrgId(auth, requestedOrgId, true);
    if ('error' in orgResult) return c.json({ error: orgResult.error }, orgResult.status);
    if (!orgResult.orgId) return c.json({ error: 'orgId is required' }, 400);

    // Authorized resolution (checks `auth.canAccessOrg`), NOT
    // `resolveEffectiveAgentSystem` — that variant is reserved for run
    // admission and release tooling (see its own docstring). Only used here
    // to surface the CURRENT threshold alongside the counter; a missing
    // effective policy (e.g. the agent was disabled since it last ran) falls
    // back to the shared default rather than failing the read.
    const resolved = await resolveEffectiveAgent(auth, orgResult.orgId, agent.kind);
    const maxConsecutiveFailures =
      resolved?.effective.limits.maxConsecutiveFailures ?? AI_AGENT_LIMIT_DEFAULTS.maxConsecutiveFailures;

    const snapshot = await getCircuitState(orgResult.orgId, id);
    return c.json({ data: { ...snapshot, maxConsecutiveFailures } });
  },
);

/**
 * The ONLY way an open circuit closes (wave-6 quorum: "manual MFA reset
 * only" — never automatic, and a config edit on the agent must never touch
 * this row, see `agentService.test.ts`'s coverage). Same write-permission +
 * MFA gate as every other mutating route in this file, plus
 * `assertAgentWriteAllowed` (site/device ceiling, automation principals).
 */
aiAgentsRoutes.post(
  '/:id/circuit/reset',
  scopes,
  requireAiWrite,
  requireMfa(),
  zValidator('json', z.object({
    orgId: z.string().guid().optional(),
    reason: z.string().trim().min(3).max(1000),
  })),
  async (c) => {
    const auth = c.get('auth');
    const id = uuidParam(c, 'id');
    if (!id) return c.json({ error: 'Agent not found' }, 404);
    const agent = await getAgent(auth, id);
    if (!agent) return c.json({ error: 'Agent not found' }, 404);

    const body = c.req.valid('json');
    const orgResult = resolveOrgId(auth, body.orgId, true);
    if ('error' in orgResult) return c.json({ error: orgResult.error }, orgResult.status);
    if (!orgResult.orgId) return c.json({ error: 'orgId is required' }, 400);

    // #12347 (Strix round 2): an open circuit stops this agent on EVERY site
    // in the org, so clearing it is an org-wide governance write and gets the
    // same gate as every other agent write — a caller with a site or
    // exact-device ceiling is refused (403), an automation principal cannot
    // re-arm an agent, and the org must be reachable. Authorized against the
    // CIRCUIT's owner (the resolved org), not the agent row: a circuit is
    // per-(org, agent), so an unrestricted org admin may reset their own org's
    // circuit on a partner-wide baseline agent without partner-wide rights —
    // the same org-owner shape `scheduleService` uses for an org override.
    // Only the synchronous assert sits in the try; `resetCircuit` stays
    // outside it (a catch around a query would mask a rethrow at COMMIT).
    try {
      assertAgentWriteAllowed(auth, { orgId: orgResult.orgId, partnerId: null });
    } catch (err) {
      return mapError(c, err);
    }

    const snapshot = await resetCircuit(orgResult.orgId, id, auth.user.id);
    writeRouteAudit(c, {
      orgId: orgResult.orgId,
      action: 'ai_agent.circuit_reset',
      resourceType: 'ai_agent',
      resourceId: id,
      resourceName: agent.name,
      details: { reason: body.reason, agentId: id, orgId: orgResult.orgId },
      result: 'success',
    });
    return c.json({ data: snapshot });
  },
);
