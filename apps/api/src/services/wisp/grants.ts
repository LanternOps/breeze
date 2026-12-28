/**
 * Wisp W02 — delegation grants (Wisp design §4.2, §4.4; w00 "Grants (W02)").
 *
 * A grant is created ONLY by its grantor, for themselves, in an interactive
 * partner-scoped `user_session`, with a consumed `wisp_grant` step-up grant
 * bound to the grantor + scope + the server-computed ceiling hash. It pins an
 * immutable `wisp_grant_revisions` row; refresh appends revision n+1 and never
 * mutates an old one, so work stays pinned to the revision it was admitted
 * under.
 *
 * Context discipline:
 *   - caller-facing create / refresh / revoke / settings / user pause+resume /
 *     list run in the caller's REQUEST DB context — RLS (self-only INSERT) and
 *     the wisp_grants_update_guard trigger are part of the contract. Refresh and
 *     settings write in a transaction of their own under that same context,
 *     with their audit row (changeGrantWithAudit, #12956 W03b);
 *   - pauseGrant / resumeGrant / getActiveGrantForUser / wideningAvailable run
 *     in SYSTEM context: their callers are workers and the reconciler, and
 *     every read is equality-keyed on the ids the caller already holds.
 */
import { and, desc, eq, getTableColumns, inArray, isNull, max, sql } from 'drizzle-orm';
import {
  ASSESSMENT_AUTONOMY_RANK,
  ASSESSMENT_AUTONOMY_SELECTABLE_LEVELS,
  isBuiltAssessmentAutonomyLevel,
  isSelectableAssessmentAutonomyLevel,
  toAssessmentAutonomyLevel,
  type AssessmentAutonomyLevel,
  type BuiltAssessmentAutonomyLevel,
  type SelectableAssessmentAutonomyLevel,
} from '@breeze/shared';
import { isPgUniqueViolation } from '@breeze/shared/pgErrors';
import { wispActingAvailable } from '../../config/env';
import { db, getCurrentDbAccessContext, runOutsideDbContext, withDbAccessContext } from '../../db';
import { auditLogs } from '../../db/schema/audit';
import { wispGrantRevisions, wispGrants } from '../../db/schema/wisp';
import type { WispCeilingSnapshot, WispGrantPauseReason, WispGrantRow, WispGrantStatus } from '../../db/schema/wisp';
import { hasSatisfiedMfa, type AuthContext } from '../../middleware/auth';
import { ENABLE_2FA } from '../../routes/auth/schemas';
import { createAuditLogAsync, markRequestAuditWritten } from '../auditService';
import { ANONYMOUS_ACTOR_ID, buildAuditLogParams, requestLikeFromSnapshot } from '../auditEvents';
import { getUserEpochs } from '../authEpochs';
import { consumeStepUpGrant, wispGrantResourceDigest } from '../mfaStepUpGrant';
import { canManagePartnerWidePolicies } from '../partnerWideAccess';
import { permissionGrantMatches } from '../permissionMatching';
import {
  agentDeniedToolNames,
  ceilingSnapshotHash,
  computeLiveHumanTerm,
  inSystemContext,
  intersectSnapshotWithLive,
  wispCeilingSnapshotSchema,
  type LiveHumanTerm,
} from './grantAuthority';
import { EntitlementResolutionError, getEntitlements } from '../entitlements';
import { loadWispEntitlement } from './wispEntitlementLimits';
// budget.ts imports only types from this module, so this is not a runtime cycle.
import { WISP_BUDGET_DEFAULT_BY_PLAN } from './budget';
import { incWispGrantPause } from '../wispMetrics';
// partnerSettings.ts imports pauseGrant/resumeGrant from here; both sides use
// the other only inside function bodies, so the cycle is harmless at load time.
import { getPartnerSettings } from './partnerSettings';

export type { WispGrantStatus } from '../../db/schema/wisp';

export type WispGrantScope = { partnerId: string; orgId: string | null };

export type WispGrant = {
  id: string;
  partnerId: string;
  orgId: string | null;
  grantorUserId: string;
  grantee: 'wisp';
  currentRevisionId: string | null;
  status: WispGrantStatus;
  pausedReason: string | null;
  expiresAt: Date;
  budgetCentsPerDay: number;
  floorTickMinutes: number;
  /** #10973: effective on the current revision (the live switch AND the pin). */
  unattendedReads: boolean;
  /** #10973: the current revision pins the switch, whether or not it is on now. */
  unattendedReadsPinned: boolean;
  /** The second consent on that switch, the named event logs: effective on the current revision (the switch AND both pins). */
  unattendedEventLogs: boolean;
  /** #10390: a closed session's summary is also written by the model, charged to this grant's budget. */
  summaryRefine: boolean;
  /** #12956: the LIVE assessment autonomy level (how far Wisp may act on what its assessments find). */
  assessmentAutonomy: AssessmentAutonomyLevel;
  createdAt: Date;
};

export type WispGrantErrorCode =
  | 'not_user_session'
  | 'partner_mismatch'
  | 'org_out_of_reach'
  | 'mfa_required'
  | 'step_up_required'
  | 'grantor_access_lost'
  | 'grantor_suspended'
  | 'not_found'
  | 'forbidden'
  | 'already_active'
  | 'not_active'
  | 'settings_out_of_bounds'
  | 'not_user_paused'
  /** The partner's `wisp` entitlement is disabled (plan default, row, or expired past grace). */
  | 'entitlement_required'
  /** Entitlements could not be resolved (resolver past its stale ceiling); transient. */
  | 'entitlement_check_failed'
  /** W08 (w00 A35): a partner administrator turned Wisp off for the partner. */
  | 'partner_disabled'
  /** W03b (#12956, B11): Act within policy is not available for any organization the grant reaches. */
  | 'level_not_available'
  /** W03b (#12956, B27): pinning a level above Ask needs a real second factor, and this deployment has 2FA off. */
  | 'step_up_unavailable'
  /** W03b (#12956, B27): the grant's status, unattended reads, revision or level changed while refreshing. */
  | 'grant_changed'
  /** W03b (#12956, B11/B27): a refresh preview named an organization other than the grant's own scope. */
  | 'scope_mismatch';

export class WispGrantError extends Error {
  constructor(public readonly code: WispGrantErrorCode, message: string) {
    super(message);
    this.name = 'WispGrantError';
  }
}

/** W01 `WispLimits.maxGrants` reached (w00 A21); the route answers 409 GRANT_LIMIT_REACHED. */
export class GrantLimitReachedError extends Error {
  readonly code = 'grant_limit_reached' as const;
  constructor(public readonly partnerId: string, public readonly maxGrants: number, public readonly active: number) {
    super(`Partner ${partnerId} already has ${active} active Wisp grants (plan limit ${maxGrants}).`);
    this.name = 'GrantLimitReachedError';
  }
}

/** W05 derives plan bounds from W01 entitlements; W02 alone uses DEFAULT_SETTINGS_BOUNDS. */
export type GrantSettingsBounds = { budgetCentsPerDayMax: number; minFloorTickMinutes: number };

const DEFAULT_SETTINGS_BOUNDS: GrantSettingsBounds = { budgetCentsPerDayMax: 5000, minFloorTickMinutes: 15 };
const MAX_FLOOR_TICK_MINUTES = 240;
const GRANT_LIFETIME_MS = 90 * 24 * 60 * 60 * 1000;
const DEFAULT_FLOOR_TICK_MINUTES = 30;
const ONE_LIVE_PER_SCOPE_INDEX = 'wisp_grants_one_live_per_scope_uq';

/** Pause reasons owned by W02's own lifecycle; the others belong to W01/W05. */
export const SYSTEM_PAUSE_REASONS = [
  'grantor_access_lost',
  'grantor_suspended',
  'factor_expired',
  'entitlement_lost',
  'budget_exhausted',
  'partner_disabled',
] as const satisfies readonly Exclude<WispGrantPauseReason, 'user_paused'>[];

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function toGrant(row: WispGrantRow, pins: { unattendedReads?: boolean; unattendedEventLogs?: boolean } = {}): WispGrant {
  const unattendedReadsPinned = pins.unattendedReads === true;
  const unattendedReads = row.unattendedReads === true && unattendedReadsPinned;
  return {
    id: row.id,
    partnerId: row.partnerId,
    orgId: row.orgId ?? null,
    grantorUserId: row.grantorUserId,
    grantee: 'wisp',
    currentRevisionId: row.currentRevisionId ?? null,
    status: row.status,
    pausedReason: row.pausedReason ?? null,
    expiresAt: row.expiresAt,
    budgetCentsPerDay: row.budgetCentsPerDay,
    floorTickMinutes: row.floorTickMinutes,
    unattendedReads,
    unattendedReadsPinned,
    unattendedEventLogs: unattendedReads && pins.unattendedEventLogs === true,
    summaryRefine: row.summaryRefine === true,
    assessmentAutonomy: liveAssessmentAutonomy(row.assessmentAutonomy),
    createdAt: row.createdAt,
  };
}

/**
 * The CHECK constraint names the four levels; anything else reads as the
 * lowest, never higher (the same rule as resolveGrantCeiling's live level).
 */
function liveAssessmentAutonomy(value: unknown): AssessmentAutonomyLevel {
  return toAssessmentAutonomyLevel(value);
}

/** Grants as a caller sees them: each row with its current revision's pin looked up. */
async function toGrantsWithPin(rows: WispGrantRow[]): Promise<WispGrant[]> {
  const revisionIds = rows.flatMap((row) => (row.currentRevisionId ? [row.currentRevisionId] : []));
  if (revisionIds.length === 0) return rows.map((row) => toGrant(row));
  const pinned = await db
    .select({
      id: wispGrantRevisions.id,
      eventLogs: sql<boolean>`coalesce(${wispGrantRevisions.ceilingSnapshot}->>'unattendedEventLogs' = 'true', false)`,
    })
    .from(wispGrantRevisions)
    .where(and(inArray(wispGrantRevisions.id, revisionIds), sql`${wispGrantRevisions.ceilingSnapshot}->>'unattendedReads' = 'true'`));
  const pinnedById = new Map(pinned.map((r) => [r.id, r]));
  return rows.map((row) => {
    const pins = row.currentRevisionId === null ? undefined : pinnedById.get(row.currentRevisionId);
    return toGrant(row, { unattendedReads: pins !== undefined, unattendedEventLogs: pins?.eventLogs === true });
  });
}

async function toGrantWithPin(row: WispGrantRow): Promise<WispGrant> {
  const [grant] = await toGrantsWithPin([row]);
  return grant!;
}

// ---------------------------------------------------------------------------
// W03b (#12956, plan D10, B11): which levels a grant offers
// ---------------------------------------------------------------------------

/**
 * The levels a grant whose reach is `reachOrgIds` offers: Record only and Ask
 * always; Act within policy only while `wispActingAvailable` holds for one of
 * those orgs. That predicate is the ONLY availability check (B11), read at
 * call time; nothing here re-reads its inputs. Both grant serialisers, the
 * preview and the refresh use this one function.
 */
export function assessmentAutonomySelectableForReach(reachOrgIds: Iterable<string>): BuiltAssessmentAutonomyLevel[] {
  const levels: BuiltAssessmentAutonomyLevel[] = [...ASSESSMENT_AUTONOMY_SELECTABLE_LEVELS];
  for (const orgId of reachOrgIds) {
    if (wispActingAvailable(orgId)) {
      levels.push('act_within_policy');
      break;
    }
  }
  return levels;
}

/** The orgs a grant reaches: an org-scoped grant its org; a partner-wide grant its pinned revision's `orgIds`. */
function reachOf(orgId: string | null, pinnedOrgIds: readonly string[]): readonly string[] {
  return orgId !== null ? [orgId] : pinnedOrgIds;
}

/**
 * `assessmentAutonomySelectable` for each grant, keyed by grant id: the
 * serialisers' answer, from the grant's CURRENT reach (B11, B30): its current
 * revision's pinned orgs intersected with the grantor's LIVE reach
 * (`intersectSnapshotWithLive`, the intersection `resolveGrantCeiling` uses),
 * clamped to the scope org for an org-scoped grant. An org the grantor no
 * longer reaches never offers Act, however the revision pinned it.
 *
 * The revisions are read in ONE statement in the caller's context (so a
 * revision the caller's own request just wrote is seen). The live term is
 * computed only for a grant whose pinned reach could offer Act at all, once
 * per grantor; a grant with no readable revision, or whose grantor's live term
 * fails, offers Record only and Ask.
 */
export async function assessmentAutonomySelectable(
  grants: ReadonlyArray<{ id: string; partnerId: string; grantorUserId: string; orgId: string | null; currentRevisionId: string | null }>,
): Promise<Map<string, BuiltAssessmentAutonomyLevel[]>> {
  const revisionIds = [...new Set(grants.flatMap((g) => (g.currentRevisionId ? [g.currentRevisionId] : [])))];
  const snapshots = new Map<string, WispCeilingSnapshot>();
  if (revisionIds.length > 0) {
    const rows = await db
      .select({ id: wispGrantRevisions.id, grantId: wispGrantRevisions.grantId, ceilingSnapshot: wispGrantRevisions.ceilingSnapshot })
      .from(wispGrantRevisions)
      .where(inArray(wispGrantRevisions.id, revisionIds));
    for (const row of rows) {
      const parsed = wispCeilingSnapshotSchema.safeParse(row.ceilingSnapshot);
      if (parsed.success) snapshots.set(`${row.grantId}:${row.id}`, parsed.data as WispCeilingSnapshot);
    }
  }
  const liveTerms = new Map<string, LiveHumanTerm>();
  const out = new Map<string, BuiltAssessmentAutonomyLevel[]>();
  for (const g of grants) {
    const snapshot = g.currentRevisionId ? snapshots.get(`${g.id}:${g.currentRevisionId}`) : undefined;
    const pinnedReach = snapshot ? reachOf(g.orgId, snapshot.orgIds) : [];
    // Nothing pinned is available: the live reach, a subset, cannot offer more.
    if (!snapshot || !assessmentAutonomySelectableForReach(pinnedReach).includes('act_within_policy')) {
      out.set(g.id, [...ASSESSMENT_AUTONOMY_SELECTABLE_LEVELS]);
      continue;
    }
    const key = `${g.grantorUserId}:${g.partnerId}`;
    let live = liveTerms.get(key);
    if (!live) {
      live = await computeLiveHumanTerm(g.grantorUserId, g.partnerId);
      liveTerms.set(key, live);
    }
    out.set(g.id, assessmentAutonomySelectableForReach(live.ok ? currentReachOrgIds(g.orgId, snapshot, live) : []));
  }
  return out;
}

/** The pinned orgs the grantor still reaches, clamped to the scope org for an org-scoped grant (as resolveGrantCeiling does). */
function currentReachOrgIds(scopeOrgId: string | null, snapshot: WispCeilingSnapshot, live: Extract<LiveHumanTerm, { ok: true }>): string[] {
  const { orgIds } = intersectSnapshotWithLive(snapshot, live);
  return [...orgIds].filter((id) => scopeOrgId === null || id === scopeOrgId);
}

/** A named level for a new revision: Act within policy is pinned; Ask and below leave the default pin (absent = Ask). */
function pinForLevel(level: BuiltAssessmentAutonomyLevel): AssessmentAutonomyLevel | undefined {
  return ASSESSMENT_AUTONOMY_RANK[level] > ASSESSMENT_AUTONOMY_RANK.ask ? level : undefined;
}

/**
 * The current revision's pin, copied into a refresh that names no level, so an
 * unrelated refresh keeps an Act grant at Act. Absent, Ask or an unreadable
 * value copies nothing.
 */
function copiedPin(raw: unknown): AssessmentAutonomyLevel | undefined {
  return isBuiltAssessmentAutonomyLevel(raw) && raw !== 'ask' ? raw : undefined;
}

function assertLevelAvailable(level: BuiltAssessmentAutonomyLevel | undefined, scope: WispGrantScope, snapshot: WispCeilingSnapshot): void {
  if (level !== 'act_within_policy') return;
  if (!assessmentAutonomySelectableForReach(reachOf(scope.orgId, snapshot.orgIds)).includes(level)) {
    throw new WispGrantError('level_not_available', 'Letting Wisp act within your policy is not available for the organizations this grant covers.');
  }
}

function pinsAboveAsk(snapshot: WispCeilingSnapshot): boolean {
  const pin = snapshot.assessmentAutonomy;
  return pin !== undefined && ASSESSMENT_AUTONOMY_RANK[pin] > ASSESSMENT_AUTONOMY_RANK.ask;
}

/**
 * TEST-ONLY controls inside a refresh and a settings change. Production never
 * sets them: `__setWispGrantRefreshTestHooks` refuses outside the test runner.
 */
export interface WispGrantRefreshTestHooks {
  /** After the grant was read and the step-up consumed, before the revision and the compare-and-set. */
  beforeUpdate?: (grantId: string) => Promise<void> | void;
  /**
   * Refresh and settings: throw right after the audit row, before the
   * transaction commits. A flag, not a callback: that point is in system
   * scope, where no caller-supplied code may run.
   */
  failAfterAudit?: boolean;
}

let refreshTestHooks: WispGrantRefreshTestHooks = {};

export function __setWispGrantRefreshTestHooks(hooks: WispGrantRefreshTestHooks): void {
  if (process.env.VITEST !== 'true') {
    throw new Error('__setWispGrantRefreshTestHooks is for the test runner only');
  }
  refreshTestHooks = hooks;
}

function systemContext<T>(fn: () => Promise<T>): Promise<T> {
  return inSystemContext(fn);
}

type GrantAuditInput = {
  grant: Pick<WispGrant, 'id' | 'partnerId' | 'orgId'>;
  action: string;
  actor: { type: 'user'; id: string; email?: string } | { type: 'system' };
  details?: Record<string, unknown>;
};

/**
 * #12956 W03b (B26, B27): a caller-facing change to a grant and its audit row
 * commit or roll back TOGETHER, in one transaction of their own.
 *
 * - The transaction is opened outside the request's transaction, under the
 *   caller's OWN access context, so the self-only RLS and
 *   `wisp_grants_update_guard` still judge the change. Being its own
 *   transaction, nothing the request does afterwards (building the response)
 *   can roll the change back underneath an audit row that says it happened.
 * - The audit row is its LAST statement. It is written in system scope, as
 *   every audit row is (`createAuditLogAsync`): a partner-wide grant's row has
 *   no org, and both the audit_logs insert policy and the chain seal that runs
 *   at commit admit an org-less row only there. Nothing but the commit follows
 *   it, so no grant statement ever runs in that scope: the grant's deferred
 *   revision foreign key is checked before the switch, and the only
 *   commit-time work left is the audit-chain seal.
 */
async function changeGrantWithAudit<T>(work: () => Promise<{ value: T; audit: GrantAuditInput }>): Promise<T> {
  const context = getCurrentDbAccessContext();
  if (!context) throw new Error('A Wisp grant change runs in the caller’s database context');
  const value = await runOutsideDbContext(() => withDbAccessContext(context, async () => {
    const { value, audit } = await work();
    // The (current_revision_id, id) pair is INITIALLY DEFERRED (a new grant
    // links its first revision later in its transaction), so a refresh's pair
    // would otherwise be judged at COMMIT, after the switch below. Judge it
    // now, in the caller's scope. Only this constraint: the audit-chain seal
    // stays deferred and runs at commit.
    await db.execute(sql`SET CONSTRAINTS wisp_grants_current_revision_fk IMMEDIATE`);
    if (context.scope !== 'system') await db.execute(sql`select set_config('breeze.scope', 'system', true)`);
    await db.insert(auditLogs).values(grantAuditRow(audit));
    if (refreshTestHooks.failAfterAudit === true) throw new Error('injected failure after the grant audit row');
    return value;
  }));
  markRequestAuditWritten();
  return value;
}

/** The audit row of a grant event, as `createAuditLogAsync` would write it. */
function grantAuditRow(input: GrantAuditInput): typeof auditLogs.$inferInsert {
  const { actorType = 'user', partnerId, trigger: _trigger, ...row } = buildAuditLogParams(requestLikeFromSnapshot({}), {
    orgId: input.grant.orgId,
    partnerId: input.grant.partnerId,
    actorType: input.actor.type,
    actorId: input.actor.type === 'user' ? input.actor.id : ANONYMOUS_ACTOR_ID,
    actorEmail: input.actor.type === 'user' ? input.actor.email : undefined,
    action: input.action,
    resourceType: 'wisp_grant',
    resourceId: input.grant.id,
    details: input.details,
    result: 'success',
  });
  return { ...row, actorType, partnerId: row.orgId ? null : (partnerId ?? null) };
}

async function audit(input: GrantAuditInput): Promise<void> {
  await createAuditLogAsync({
    partnerId: input.grant.partnerId,
    orgId: input.grant.orgId,
    actorType: input.actor.type,
    actorId: input.actor.type === 'user' ? input.actor.id : ANONYMOUS_ACTOR_ID,
    actorEmail: input.actor.type === 'user' ? input.actor.email : undefined,
    action: input.action,
    resourceType: 'wisp_grant',
    resourceId: input.grant.id,
    details: input.details,
    result: 'success',
  });
}

/**
 * The interactive-grantor gate shared by create / preview / refresh: a human
 * in a partner-scoped session, inside `scope.partnerId`, who can reach the
 * scope org. MFA is checked separately (preview does not need it).
 */
function assertInteractivePartnerCaller(auth: AuthContext, scope: WispGrantScope): void {
  if (auth.principal?.kind !== 'user_session') {
    throw new WispGrantError('not_user_session', 'A Wisp grant can only be managed from an interactive session.');
  }
  if (auth.scope !== 'partner' || !auth.partnerId || auth.partnerId !== scope.partnerId) {
    throw new WispGrantError('partner_mismatch', 'A Wisp grant lives inside your own partner.');
  }
  if (scope.orgId !== null && !auth.canAccessOrg(scope.orgId)) {
    throw new WispGrantError('org_out_of_reach', 'Organization not found.');
  }
}

function assertMfa(auth: AuthContext): void {
  if (!hasSatisfiedMfa(auth)) throw new WispGrantError('mfa_required', 'MFA is required to manage a Wisp grant.');
}

function liveOrThrow(live: LiveHumanTerm): Extract<LiveHumanTerm, { ok: true }> {
  if (!live.ok) throw new WispGrantError(live.reason, `Your current access does not allow a Wisp grant (${live.reason}).`);
  return live;
}

/** The ceiling the create / refresh path pins: the grantor's live reach, clamped to the scope. */
export function buildGrantSnapshot(
  live: Extract<LiveHumanTerm, { ok: true }>,
  scope: WispGrantScope,
  opts: { unattendedReads?: boolean; unattendedEventLogs?: boolean; assessmentAutonomy?: AssessmentAutonomyLevel } = {},
): WispCeilingSnapshot {
  const orgIds = scope.orgId === null ? [...live.orgIds] : live.orgIds.filter((id) => id === scope.orgId);
  if (orgIds.length === 0) throw new WispGrantError('org_out_of_reach', 'Organization not found.');
  return {
    version: 1,
    permissionKeys: [...new Set(live.permissionKeys)].sort(),
    orgIds: [...new Set(orgIds)].sort(),
    siteIds: live.siteIds === null ? null : [...new Set(live.siteIds)].sort(),
    toolAllowlist: null,
    deniedTools: [...new Set(agentDeniedToolNames())].sort(),
    // Pinned so a later widening to org_access 'all' needs a refresh (§4.4).
    partnerWide: scope.orgId === null && live.partnerOrgAccess === 'all',
    // #10973: bound into the ceiling hash, so the step-up proves this exact widening.
    ...(opts.unattendedReads === true ? { unattendedReads: true } : {}),
    // The second consent is nothing without the first, so it is never pinned alone.
    ...(opts.unattendedReads === true && opts.unattendedEventLogs === true ? { unattendedEventLogs: true } : {}),
    // #12956 W03b: the level pin, bound into the ceiling hash like the switch.
    // 'ask' is the default pin and is never written.
    ...(opts.assessmentAutonomy !== undefined && opts.assessmentAutonomy !== 'ask' ? { assessmentAutonomy: opts.assessmentAutonomy } : {}),
  };
}

/**
 * Consume the `wisp_grant` step-up bound to (caller, scope, ceiling hash).
 * Under ENABLE_2FA=false no step-up can be minted at all (the mint route is
 * off), exactly like every other step-up gate (partnerAiScriptPolicy.ts);
 * config/validate.ts refuses BREEZE_WISP_ENABLED in production in that state.
 *
 * #12956 W03b: a ceiling that pins a level above Ask lets Wisp act without a
 * person, so it needs an actual factor: with 2FA off it is refused
 * (`step_up_unavailable`), never passed through.
 */
async function consumeWispStepUp(
  auth: AuthContext,
  scope: WispGrantScope,
  ceilingHash: string,
  stepUpGrantId: string,
  opts: { requireFactor?: boolean } = {},
): Promise<string> {
  if (!ENABLE_2FA) {
    if (opts.requireFactor === true) {
      throw new WispGrantError('step_up_unavailable', 'Letting Wisp act without asking needs two-factor verification, which is turned off on this server.');
    }
    return 'mfa_disabled';
  }
  const epochs = await getUserEpochs(auth.user.id);
  const sid = auth.token?.sid;
  if (!stepUpGrantId || !epochs || !sid) {
    throw new WispGrantError('step_up_required', 'A fresh step-up verification is required.');
  }
  const ok = await consumeStepUpGrant(stepUpGrantId, {
    userId: auth.user.id,
    operation: 'wisp_grant',
    authEpoch: epochs.authEpoch,
    mfaEpoch: epochs.mfaEpoch,
    sid,
    resourceDigest: wispGrantResourceDigest({
      grantorUserId: auth.user.id,
      partnerId: scope.partnerId,
      orgId: scope.orgId,
      requestedCeilingHash: ceilingHash,
    }),
  });
  if (!ok) throw new WispGrantError('step_up_required', 'A fresh step-up verification is required.');
  return 'step_up';
}

/**
 * W08 (w00 A35): the partner enable switch is governance — while it is off no
 * grant is created, resumed or refreshed (the wake tick pauses the live ones
 * with 'partner_disabled' and resumes them when it is back on). Read in system
 * context so the answer never depends on the caller's RLS reach.
 */
async function assertPartnerEnabled(partnerId: string): Promise<void> {
  const settings = await systemContext(() => getPartnerSettings(partnerId));
  if (!settings.enabled) {
    throw new WispGrantError('partner_disabled', 'Wisp is turned off for your organization by a partner administrator.');
  }
}

async function loadGrantInContext(grantId: string): Promise<WispGrantRow> {
  const [row] = await db.select().from(wispGrants).where(eq(wispGrants.id, grantId)).limit(1);
  if (!row) throw new WispGrantError('not_found', 'Wisp grant not found.');
  return row;
}

/** The grant covers the named event logs now, so a refresh for another reason keeps them. Off with the switch. */
const keepsEventLogs = (row: { unattendedReads: boolean; pinnedUnattendedEventLogs?: string | null }): boolean =>
  row.unattendedReads === true && row.pinnedUnattendedEventLogs === 'true';

/** The second consent rides on the switch. Named while the switch is off, it is refused rather than dropped. */
function assertEventLogsHaveSwitch(asked: boolean, unattendedReads: boolean): void {
  if (asked && !unattendedReads) {
    throw new WispGrantError('grant_changed', 'Unattended reads is off for this Wisp grant; turn it on first.');
  }
}

/** The grant with its current revision's level pin (raw jsonb text; null when absent), in one read. */
async function loadGrantWithPin(
  grantId: string,
): Promise<WispGrantRow & { pinnedAssessmentAutonomy?: string | null; pinnedUnattendedEventLogs?: string | null }> {
  const [row] = await db
    .select({
      ...getTableColumns(wispGrants),
      // Outer columns spelled with their table: drizzle renders a one-table
      // select's columns unqualified, and a bare "id" here would bind to r.id.
      pinnedAssessmentAutonomy: sql<string | null>`(SELECT r.ceiling_snapshot->>'assessmentAutonomy' FROM wisp_grant_revisions r WHERE r.id = wisp_grants.current_revision_id AND r.grant_id = wisp_grants.id)`,
      pinnedUnattendedEventLogs: sql<string | null>`(SELECT r.ceiling_snapshot->>'unattendedEventLogs' FROM wisp_grant_revisions r WHERE r.id = wisp_grants.current_revision_id AND r.grant_id = wisp_grants.id)`,
    })
    .from(wispGrants)
    .where(eq(wispGrants.id, grantId))
    .limit(1);
  if (!row) throw new WispGrantError('not_found', 'Wisp grant not found.');
  return row;
}

/**
 * W01 `WispLimits.maxGrants` for the partner, or null for no cap (the
 * entitlement is enabled with no limits, w00 A21).
 *
 * Fails closed: a disabled `wisp` entitlement throws `entitlement_required`,
 * an unresolvable one `entitlement_check_failed`. Any other error is a bug and
 * propagates as itself; none is ever read as "no cap". Only `createGrant`
 * calls this, so existing grants are unaffected by an entitlement change.
 */
export async function resolveMaxGrants(partnerId: string): Promise<number | null> {
  let entitlement;
  try {
    entitlement = await loadWispEntitlement(partnerId);
  } catch (err) {
    if (err instanceof EntitlementResolutionError) {
      throw new WispGrantError('entitlement_check_failed', 'Entitlement check temporarily unavailable.');
    }
    throw err;
  }
  if (!entitlement.enabled) {
    throw new WispGrantError('entitlement_required', 'Wisp is not enabled for this partner.');
  }
  return entitlement.limits?.maxGrants ?? null;
}

/**
 * Spec §16 plan default for a new grant's `budget_cents_per_day` (W05). Same
 * failure mapping as resolveMaxGrants: unresolvable → entitlement_check_failed,
 * any other error propagates. Called right after resolveMaxGrants, so the
 * resolver's 60 s cache answers it without a second DB read.
 */
async function resolvePlanBudgetDefault(partnerId: string): Promise<number> {
  try {
    return WISP_BUDGET_DEFAULT_BY_PLAN[(await getEntitlements(partnerId)).plan];
  } catch (err) {
    if (err instanceof EntitlementResolutionError) {
      throw new WispGrantError('entitlement_check_failed', 'Entitlement check temporarily unavailable.');
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// caller-facing
// ---------------------------------------------------------------------------

/**
 * What createGrant / refreshGrant would pin, and the hash the client mints its
 * step-up against (w00 A4). A refresh names its grant in `refreshGrantId`: a
 * grant whose switch is on keeps it, so the server reports that hash rather than
 * trusting the client's possibly stale idea of the switch. `unattendedReads`
 * asks for the ceiling that turns it on, `unattendedEventLogs` for the one that
 * also covers the named event logs.
 *
 * #12956 W03b: `assessmentAutonomy` names the level a refresh will set; Act
 * within policy is pinned in the snapshot (and so its hash), and refused with
 * `level_not_available` while it is not available for the grant's reach. A
 * refresh preview naming no level copies the current revision's pin, exactly
 * as that refresh will.
 *
 * #12956 W03b (B11, B27): a refresh preview evaluates the NAMED grant's own
 * scope, the one its refresh will hash and its step-up must bind: an
 * org-scoped grant previewed by id alone is that org, never the caller's
 * partner-wide reach. `scope.orgId` left undefined names no org; an org (or
 * `null`, partner-wide) that differs from the grant's own is refused with
 * `scope_mismatch`.
 */
export async function previewGrantCeiling(input: {
  auth: AuthContext;
  /** A create's scope. With `refreshGrantId`, `orgId` is optional and must match the grant's own when given. */
  scope: { partnerId: string; orgId?: string | null };
  unattendedReads?: true;
  unattendedEventLogs?: true;
  refreshGrantId?: string;
  assessmentAutonomy?: BuiltAssessmentAutonomyLevel;
}): Promise<{
  scope: WispGrantScope;
  ceilingSnapshot: WispCeilingSnapshot;
  ceilingHash: string;
}> {
  let scope: WispGrantScope = { partnerId: input.scope.partnerId, orgId: input.scope.orgId ?? null };
  assertInteractivePartnerCaller(input.auth, scope);
  let unattendedReads = input.unattendedReads === true;
  let unattendedEventLogs = input.unattendedEventLogs === true;
  let pin = input.assessmentAutonomy !== undefined ? pinForLevel(input.assessmentAutonomy) : undefined;
  if (input.refreshGrantId) {
    const row = await loadGrantWithPin(input.refreshGrantId);
    if (row.grantorUserId !== input.auth.user.id) throw new WispGrantError('forbidden', 'Only the grantor can refresh a Wisp grant.');
    const grantScope: WispGrantScope = { partnerId: row.partnerId, orgId: row.orgId ?? null };
    if (input.scope.orgId !== undefined && input.scope.orgId !== grantScope.orgId) {
      throw new WispGrantError('scope_mismatch', 'This preview names a different organization from the one this Wisp grant covers.');
    }
    scope = grantScope;
    assertInteractivePartnerCaller(input.auth, scope);
    unattendedReads ||= row.unattendedReads === true;
    unattendedEventLogs ||= keepsEventLogs(row);
    if (input.assessmentAutonomy === undefined) pin = copiedPin(row.pinnedAssessmentAutonomy);
  }
  assertEventLogsHaveSwitch(input.unattendedEventLogs === true, unattendedReads);
  const live = liveOrThrow(await computeLiveHumanTerm(input.auth.user.id, scope.partnerId));
  const ceilingSnapshot = buildGrantSnapshot(live, scope, { unattendedReads, unattendedEventLogs, assessmentAutonomy: pin });
  assertLevelAvailable(input.assessmentAutonomy, scope, ceilingSnapshot);
  return { scope, ceilingSnapshot, ceilingHash: ceilingSnapshotHash(ceilingSnapshot) };
}

export async function createGrant(input: { auth: AuthContext; scope: WispGrantScope; stepUpGrantId: string }): Promise<WispGrant> {
  const { auth, scope } = input;
  assertInteractivePartnerCaller(auth, scope);
  assertMfa(auth);

  // Entitlement gate + commercial cap (spec §10 limits.maxGrants) — checked
  // before the step-up is consumed so a refused attempt does not burn the proof. Two concurrent
  // creates at max−1 can both pass: the cap is a commercial limit, not an
  // authority term, so a transient +1 is accepted and the next create refuses.
  const maxGrants = await resolveMaxGrants(scope.partnerId);
  // W08 governance switch: after the entitlement (commercial) gate, before the
  // cap count and before the step-up is consumed.
  await assertPartnerEnabled(scope.partnerId);
  if (maxGrants !== null) {
    const [row] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(wispGrants)
      .where(and(eq(wispGrants.partnerId, scope.partnerId), eq(wispGrants.status, 'active')));
    const active = Number(row?.count ?? 0);
    if (active >= maxGrants) throw new GrantLimitReachedError(scope.partnerId, maxGrants, active);
  }
  const budgetCentsPerDay = await resolvePlanBudgetDefault(scope.partnerId);

  const live = liveOrThrow(await computeLiveHumanTerm(auth.user.id, scope.partnerId));
  const snapshot = buildGrantSnapshot(live, scope);
  const method = await consumeWispStepUp(auth, scope, ceilingSnapshotHash(snapshot), input.stepUpGrantId);

  let created: WispGrantRow;
  try {
    created = await db.transaction(async (tx) => {
      const [grant] = await tx
        .insert(wispGrants)
        .values({
          partnerId: scope.partnerId,
          orgId: scope.orgId,
          grantorUserId: auth.user.id,
          grantee: 'wisp',
          currentRevisionId: null,
          status: 'active',
          expiresAt: new Date(Date.now() + GRANT_LIFETIME_MS),
          budgetCentsPerDay,
          floorTickMinutes: DEFAULT_FLOOR_TICK_MINUTES,
        })
        .returning();
      if (!grant) throw new Error('wisp grant insert returned no row');
      const [revision] = await tx
        .insert(wispGrantRevisions)
        .values({
          grantId: grant.id,
          partnerId: scope.partnerId,
          revision: 1,
          ceilingSnapshot: snapshot,
          factorProof: { method, verifiedAt: new Date().toISOString() },
        })
        .returning({ id: wispGrantRevisions.id });
      if (!revision) throw new Error('wisp grant revision insert returned no row');
      const [linked] = await tx
        .update(wispGrants)
        .set({ currentRevisionId: revision.id })
        .where(eq(wispGrants.id, grant.id))
        .returning();
      if (!linked) throw new Error('wisp grant revision link returned no row');
      return linked;
    });
  } catch (err) {
    if (isPgUniqueViolation(err, ONE_LIVE_PER_SCOPE_INDEX)) {
      throw new WispGrantError('already_active', 'You already have Wisp turned on for this scope.');
    }
    throw err;
  }

  const grant = toGrant(created);
  await audit({
    grant,
    action: 'wisp.grant.created',
    actor: { type: 'user', id: auth.user.id, email: auth.user.email },
    details: { revisionId: grant.currentRevisionId, revision: 1 },
  });
  return grant;
}

/**
 * Re-snapshot the grantor's live reach as revision n+1 (the §4.4 widening path)
 * and renew the expiry.
 *
 * #10973: this is the only way to turn unattended reads ON. `unattendedReads:
 * true` writes the flagged revision and sets the live column in one transaction,
 * under a step-up whose digest covers the flag. Without it, a grant whose switch
 * is on keeps it: a refresh that widens reach must not silently stop the reads.
 *
 * `unattendedEventLogs: true` is the second consent on that switch and only ever
 * comes from the caller naming it: turning the switch on without it, and any
 * refresh of a grant that never confirmed it, leave the named event logs asking.
 *
 * #12956 W03b (plan D10, B27): this is also the only way to RAISE the
 * assessment autonomy level. A named level is pinned on the new revision (Act
 * within policy only while available: `level_not_available` before the proof
 * is consumed) and set live in the same compare-and-set. A refresh naming no
 * level copies the current pin and leaves the live level alone. A ceiling that
 * pins a level above Ask needs an actual factor (`step_up_unavailable` with 2FA
 * off). The compare-and-set checks the CURRENT values of status, unattended
 * reads, revision and level read before the step-up (`grant_changed`), so a
 * refresh racing a lowering never undoes it. Known limit (plan D15): an edit
 * that is undone before the compare-and-set (Ask → Record only → Ask) is not
 * detected.
 */
export async function refreshGrant(input: {
  auth: AuthContext;
  grantId: string;
  stepUpGrantId: string;
  unattendedReads?: true;
  unattendedEventLogs?: true;
  assessmentAutonomy?: BuiltAssessmentAutonomyLevel;
}): Promise<WispGrant> {
  const { auth } = input;
  const row = await loadGrantWithPin(input.grantId);
  if (row.grantorUserId !== auth.user.id) throw new WispGrantError('forbidden', 'Only the grantor can refresh a Wisp grant.');
  if (row.status !== 'active' && row.status !== 'paused') throw new WispGrantError('not_active', 'This Wisp grant has ended; turn Wisp on again.');
  const scope: WispGrantScope = { partnerId: row.partnerId, orgId: row.orgId ?? null };
  assertInteractivePartnerCaller(auth, scope);
  assertMfa(auth);
  // A refresh never changes the status, but it renews and re-pins: refused
  // while the partner switch is off, before the step-up is consumed.
  await assertPartnerEnabled(scope.partnerId);

  const live = liveOrThrow(await computeLiveHumanTerm(auth.user.id, scope.partnerId));
  const enabling = input.unattendedReads === true && row.unattendedReads !== true;
  const pinsUnattendedReads = input.unattendedReads === true || row.unattendedReads === true;
  assertEventLogsHaveSwitch(input.unattendedEventLogs === true, pinsUnattendedReads);
  const pinsEventLogs = input.unattendedEventLogs === true || keepsEventLogs(row);
  const level = input.assessmentAutonomy;
  const snapshot = buildGrantSnapshot(live, scope, {
    unattendedReads: pinsUnattendedReads,
    unattendedEventLogs: pinsEventLogs,
    assessmentAutonomy: level !== undefined ? pinForLevel(level) : copiedPin(row.pinnedAssessmentAutonomy),
  });
  assertLevelAvailable(level, scope, snapshot);
  const method = await consumeWispStepUp(auth, scope, ceilingSnapshotHash(snapshot), input.stepUpGrantId, {
    requireFactor: pinsAboveAsk(snapshot),
  });
  await refreshTestHooks.beforeUpdate?.(row.id);

  // The revision, the compare-and-set and the audit row commit together
  // (changeGrantWithAudit): a refresh is never audited unless it happened.
  let updated: WispGrantRow;
  try {
    updated = await changeGrantWithAudit(async () => {
    const [agg] = await db
      .select({ maxRevision: max(wispGrantRevisions.revision) })
      .from(wispGrantRevisions)
      .where(eq(wispGrantRevisions.grantId, row.id));
    const nextRevision = Number(agg?.maxRevision ?? 0) + 1;
    const [revision] = await db
      .insert(wispGrantRevisions)
      .values({
        grantId: row.id,
        partnerId: row.partnerId,
        revision: nextRevision,
        ceilingSnapshot: snapshot,
        factorProof: { method, verifiedAt: new Date().toISOString() },
      })
      .returning({ id: wispGrantRevisions.id });
    if (!revision) throw new Error('wisp grant revision insert returned no row');
    // A paused grant stays paused: refresh widens the pin, never the status.
    // The switch, the revision and the level are compared too: changed by
    // another tab since the row was read, this revision no longer matches what
    // the step-up proved, and a lowering made meanwhile must stand.
    const [next] = await db
      .update(wispGrants)
      .set({
        currentRevisionId: revision.id,
        expiresAt: new Date(Date.now() + GRANT_LIFETIME_MS),
        ...(input.unattendedReads === true ? { unattendedReads: true } : {}),
        ...(level !== undefined ? { assessmentAutonomy: level } : {}),
      })
      .where(and(
        eq(wispGrants.id, row.id),
        eq(wispGrants.status, row.status),
        eq(wispGrants.unattendedReads, row.unattendedReads === true),
        row.currentRevisionId === null ? isNull(wispGrants.currentRevisionId) : eq(wispGrants.currentRevisionId, row.currentRevisionId),
        eq(wispGrants.assessmentAutonomy, row.assessmentAutonomy),
      ))
      .returning();
    if (!next) throw new WispGrantError('grant_changed', 'This Wisp grant changed while refreshing; try again.');
    return {
      value: next,
      audit: {
        grant: next,
        action: 'wisp.grant.refreshed',
        actor: { type: 'user', id: auth.user.id, email: auth.user.email },
        details: {
          revisionId: next.currentRevisionId,
          revision: nextRevision,
          ...(enabling ? { unattendedReads: 'enabled' } : {}),
          ...(pinsEventLogs && !keepsEventLogs(row) ? { unattendedEventLogs: 'enabled' } : {}),
          ...(next.assessmentAutonomy !== row.assessmentAutonomy
            ? { assessmentAutonomy: { from: row.assessmentAutonomy, to: next.assessmentAutonomy } }
            : {}),
        },
      },
    };
    });
  } catch (err) {
    // Two concurrent refreshes compute the same revision n+1; the loser trips
    // wisp_grant_revisions_grant_rev_uq. Not a server error: tell it to retry.
    if (isPgUniqueViolation(err, 'wisp_grant_revisions_grant_rev_uq')) {
      throw new WispGrantError('grant_changed', 'This Wisp grant changed while refreshing; try again.');
    }
    throw err;
  }
  return toGrant(updated, { unattendedReads: pinsUnattendedReads, unattendedEventLogs: pinsEventLogs });
}

/** Grantor or partner admin (canManagePartnerWidePolicies). Revoking a revoked/expired grant is a no-op. */
export async function revokeGrant(input: { auth: AuthContext; grantId: string }): Promise<void> {
  const { auth } = input;
  const row = await loadGrantInContext(input.grantId);
  if (row.grantorUserId !== auth.user.id && !canManagePartnerWidePolicies(auth)) {
    throw new WispGrantError('forbidden', 'Only the grantor or a partner admin can revoke a Wisp grant.');
  }
  if (row.status === 'revoked' || row.status === 'expired') return;
  const [updated] = await db
    .update(wispGrants)
    .set({ status: 'revoked', revokedAt: new Date(), revokedByUserId: auth.user.id, pausedReason: null })
    .where(and(eq(wispGrants.id, row.id), eq(wispGrants.status, row.status)))
    .returning();
  if (!updated) throw new WispGrantError('not_active', 'This Wisp grant changed while revoking; try again.');
  await audit({
    grant: toGrant(updated),
    action: 'wisp.grant.revoked',
    actor: { type: 'user', id: auth.user.id, email: auth.user.email },
    details: { revisionId: updated.currentRevisionId, byGrantor: row.grantorUserId === auth.user.id },
  });
}

/**
 * Budget and floor tick are operational settings, not authority (w00 A6): the
 * grantor or a partner admin may change them; the revision is never touched.
 *
 * #10973: `unattendedReads: false` is the grantor's own off switch and takes
 * effect on the next call. Turning it on widens authority, so it is refused here
 * and only `refreshGrant` can do it. A partner admin's brake is pause / revoke.
 *
 * #10390: `summaryRefine` is spend, not authority, so it follows budget: either
 * direction, the grantor or a partner admin, no step-up.
 *
 * #12956: `assessmentAutonomy` is the grantor's own choice, in either
 * direction (wave map C3); a partner admin's brakes are pause and revoke. The
 * selectable levels are at or below the default pin 'ask', so no step-up. The
 * wisp_grants_update_guard trigger refuses a non-grantor change as well.
 */
export async function updateGrantSettings(input: {
  auth: AuthContext;
  grantId: string;
  patch: {
    budgetCentsPerDay?: number;
    floorTickMinutes?: number;
    unattendedReads?: boolean;
    summaryRefine?: boolean;
    assessmentAutonomy?: SelectableAssessmentAutonomyLevel;
  };
  bounds?: GrantSettingsBounds;
}): Promise<WispGrant> {
  if (input.patch.unattendedReads === true) {
    throw new WispGrantError('step_up_required', 'Turning on unattended reads needs a fresh step-up verification.');
  }
  // The DB CHECK floor is 15 minutes; caller bounds can only tighten it.
  const requested = input.bounds ?? DEFAULT_SETTINGS_BOUNDS;
  const bounds: GrantSettingsBounds = {
    budgetCentsPerDayMax: requested.budgetCentsPerDayMax,
    minFloorTickMinutes: Math.max(DEFAULT_SETTINGS_BOUNDS.minFloorTickMinutes, requested.minFloorTickMinutes),
  };
  const { budgetCentsPerDay, floorTickMinutes, unattendedReads, summaryRefine, assessmentAutonomy } = input.patch;
  const outOfBounds = () => new WispGrantError(
    'settings_out_of_bounds',
    `Budget must be 0–${bounds.budgetCentsPerDayMax} cents/day and the floor tick ${bounds.minFloorTickMinutes}–${MAX_FLOOR_TICK_MINUTES} minutes.`,
  );
  if (budgetCentsPerDay === undefined && floorTickMinutes === undefined && unattendedReads === undefined
    && summaryRefine === undefined && assessmentAutonomy === undefined) throw outOfBounds();
  if (budgetCentsPerDay !== undefined
    && (!Number.isInteger(budgetCentsPerDay) || budgetCentsPerDay < 0 || budgetCentsPerDay > bounds.budgetCentsPerDayMax)) {
    throw outOfBounds();
  }
  if (floorTickMinutes !== undefined
    && (!Number.isInteger(floorTickMinutes) || floorTickMinutes < bounds.minFloorTickMinutes || floorTickMinutes > MAX_FLOOR_TICK_MINUTES)) {
    throw outOfBounds();
  }
  // The route's schema already narrows this; a level this wave does not build never reaches the write.
  if (assessmentAutonomy !== undefined && !isSelectableAssessmentAutonomyLevel(assessmentAutonomy)) {
    throw new WispGrantError('settings_out_of_bounds', `The assessment autonomy level must be one of: ${ASSESSMENT_AUTONOMY_SELECTABLE_LEVELS.join(', ')}.`);
  }

  const { auth } = input;
  const row = await loadGrantInContext(input.grantId);
  if (row.grantorUserId !== auth.user.id && !canManagePartnerWidePolicies(auth)) {
    throw new WispGrantError('forbidden', 'Only the grantor or a partner admin can change these settings.');
  }
  if (unattendedReads !== undefined && row.grantorUserId !== auth.user.id) {
    throw new WispGrantError('forbidden', 'Only the grantor can change unattended reads.');
  }
  if (assessmentAutonomy !== undefined && row.grantorUserId !== auth.user.id) {
    throw new WispGrantError('forbidden', 'Only the grantor can change what Wisp may do with what it finds.');
  }
  const set: {
    budgetCentsPerDay?: number;
    floorTickMinutes?: number;
    unattendedReads?: boolean;
    summaryRefine?: boolean;
    assessmentAutonomy?: AssessmentAutonomyLevel;
  } = {};
  if (budgetCentsPerDay !== undefined) set.budgetCentsPerDay = budgetCentsPerDay;
  if (floorTickMinutes !== undefined) set.floorTickMinutes = floorTickMinutes;
  if (unattendedReads !== undefined) set.unattendedReads = unattendedReads;
  if (summaryRefine !== undefined) set.summaryRefine = summaryRefine;
  if (assessmentAutonomy !== undefined) set.assessmentAutonomy = assessmentAutonomy;
  // The change and its audit row commit together (changeGrantWithAudit): a
  // lowering is never audited unless it happened, and never undone by a later
  // failure while the response is built.
  const updated = await changeGrantWithAudit(async () => {
    const [next] = await db.update(wispGrants).set(set).where(eq(wispGrants.id, row.id)).returning();
    if (!next) throw new WispGrantError('not_found', 'Wisp grant not found.');
    return {
      value: next,
      audit: {
        grant: next,
        action: 'wisp.grant.settings_changed',
        actor: { type: 'user', id: auth.user.id, email: auth.user.email },
        details: {
          from: {
            budgetCentsPerDay: row.budgetCentsPerDay,
            floorTickMinutes: row.floorTickMinutes,
            ...(unattendedReads !== undefined ? { unattendedReads: row.unattendedReads } : {}),
            ...(summaryRefine !== undefined ? { summaryRefine: row.summaryRefine } : {}),
            ...(assessmentAutonomy !== undefined ? { assessmentAutonomy: row.assessmentAutonomy } : {}),
          },
          to: {
            budgetCentsPerDay: next.budgetCentsPerDay,
            floorTickMinutes: next.floorTickMinutes,
            ...(unattendedReads !== undefined ? { unattendedReads: next.unattendedReads } : {}),
            ...(summaryRefine !== undefined ? { summaryRefine: next.summaryRefine } : {}),
            ...(assessmentAutonomy !== undefined ? { assessmentAutonomy: next.assessmentAutonomy } : {}),
          },
        },
      },
    };
  });
  return toGrantWithPin(updated);
}

/** w00 A29: the grantor's own off-switch. No step-up — pausing never widens. */
export async function userPauseGrant(input: { auth: AuthContext; grantId: string }): Promise<WispGrant> {
  const { auth } = input;
  const row = await loadGrantInContext(input.grantId);
  if (row.grantorUserId !== auth.user.id) throw new WispGrantError('forbidden', 'Only the grantor can pause their Wisp.');
  if (row.status !== 'active') throw new WispGrantError('not_active', 'Wisp is not running under this grant.');
  const [updated] = await db
    .update(wispGrants)
    .set({ status: 'paused', pausedReason: 'user_paused', pausedAt: new Date() })
    .where(and(eq(wispGrants.id, row.id), eq(wispGrants.status, 'active')))
    .returning();
  if (!updated) throw new WispGrantError('not_active', 'Wisp is not running under this grant.');
  const grant = await toGrantWithPin(updated);
  await audit({ grant, action: 'wisp.grant.paused', actor: { type: 'user', id: auth.user.id, email: auth.user.email }, details: { reason: 'user_paused', revisionId: grant.currentRevisionId } });
  return grant;
}

/**
 * w00 A29: resume a USER pause only — system pauses resume through their own
 * reconcilers (`not_user_paused`, 409). Keeps the current revision; no
 * step-up. Fails closed when the grantor lost standing while paused.
 */
export async function userResumeGrant(input: { auth: AuthContext; grantId: string }): Promise<WispGrant> {
  const { auth } = input;
  const row = await loadGrantInContext(input.grantId);
  if (row.grantorUserId !== auth.user.id) throw new WispGrantError('forbidden', 'Only the grantor can resume their Wisp.');
  if (row.status !== 'paused' || row.pausedReason !== 'user_paused') {
    throw new WispGrantError('not_user_paused', 'This Wisp grant is not paused by you, so it cannot be resumed here.');
  }
  if (row.expiresAt.getTime() <= Date.now()) throw new WispGrantError('not_active', 'This Wisp grant has expired; turn Wisp on again.');
  await assertPartnerEnabled(row.partnerId);
  liveOrThrow(await computeLiveHumanTerm(row.grantorUserId, row.partnerId));

  const [updated] = await db
    .update(wispGrants)
    .set({ status: 'active', pausedReason: null, pausedAt: null })
    .where(and(eq(wispGrants.id, row.id), eq(wispGrants.status, 'paused'), eq(wispGrants.pausedReason, 'user_paused')))
    .returning();
  if (!updated) throw new WispGrantError('not_user_paused', 'This Wisp grant is not paused by you, so it cannot be resumed here.');

  // Restart the watches the pause stopped (w00 A29). wisp_watches is W05's
  // table; until it exists this is skipped. W05: keep this UPDATE admitted for
  // the grantor's own request context.
  const present = (await db.execute(sql`SELECT to_regclass('public.wisp_watches') IS NOT NULL AS present`)) as unknown as Array<{ present?: boolean }>;
  if (present[0]?.present) {
    await db.execute(sql`
      UPDATE wisp_watches SET status = 'active', stopped_reason = NULL, next_due_at = now()
       WHERE grant_id = ${row.id} AND stopped_reason = 'paused'`);
  }

  const grant = await toGrantWithPin(updated);
  await audit({ grant, action: 'wisp.grant.resumed', actor: { type: 'user', id: auth.user.id, email: auth.user.email }, details: { revisionId: grant.currentRevisionId, reason: 'user_paused' } });
  return grant;
}

export async function listGrants(input: { auth: AuthContext; view: 'mine' | 'partner' }): Promise<WispGrant[]> {
  const { auth } = input;
  if (!auth.partnerId) return [];
  if (input.view === 'partner' && !canManagePartnerWidePolicies(auth)) {
    throw new WispGrantError('forbidden', 'Listing every Wisp grant in the partner requires full partner access.');
  }
  const where = input.view === 'mine'
    ? and(eq(wispGrants.partnerId, auth.partnerId), eq(wispGrants.grantorUserId, auth.user.id))
    : eq(wispGrants.partnerId, auth.partnerId);
  const rows = await db.select().from(wispGrants).where(where).orderBy(desc(wispGrants.createdAt)).limit(500);
  return toGrantsWithPin(rows);
}

// ---------------------------------------------------------------------------
// system paths (workers, reconciler, later waves)
// ---------------------------------------------------------------------------

/**
 * Tighten: active → paused. On an already-paused grant the earlier reason
 * stands, except that a system reason replaces 'user_paused' (so the grantor's
 * resume is refused with not_user_paused and the system owner resumes it). A
 * revoked / expired grant is never touched.
 */
export async function pauseGrant(
  grantId: string,
  reason: WispGrantPauseReason,
  opts: {
    /**
     * Pause only an ACTIVE grant; never touch one already paused. The W02
     * reconciler passes this: its standing was judged against an active row,
     * and a pause the grantor made meanwhile must stay theirs (w00 A29).
     */
    onlyFromActive?: boolean;
  } = {},
): Promise<void> {
  const changed = await systemContext(async () => {
    const [row] = await db.select().from(wispGrants).where(eq(wispGrants.id, grantId)).limit(1);
    if (!row) return null;
    if (row.status === 'active') {
      const [updated] = await db
        .update(wispGrants)
        .set({ status: 'paused', pausedReason: reason, pausedAt: new Date() })
        .where(and(eq(wispGrants.id, grantId), eq(wispGrants.status, 'active')))
        .returning();
      return updated ?? null;
    }
    if (!opts.onlyFromActive && row.status === 'paused' && row.pausedReason === 'user_paused' && reason !== 'user_paused') {
      const [updated] = await db
        .update(wispGrants)
        .set({ pausedReason: reason })
        .where(and(eq(wispGrants.id, grantId), eq(wispGrants.status, 'paused'), eq(wispGrants.pausedReason, 'user_paused')))
        .returning();
      return updated ?? null;
    }
    return null;
  });
  if (changed) {
    incWispGrantPause(reason);
    await audit({ grant: toGrant(changed), action: 'wisp.grant.paused', actor: { type: 'system' }, details: { reason, revisionId: changed.currentRevisionId } });
  }
}

/**
 * paused → active for a SYSTEM pause whose cause has cleared. Never resumes a
 * 'user_paused' grant (w00 A29), an expired one, or a non-paused one.
 * Callers own the "has the cause cleared" judgement for their reason, so they
 * pass `expectedReason`: the resume is a compare-and-set on exactly the pause
 * they judged, and a different pause set meanwhile (another wave's budget or
 * entitlement pause) is left alone.
 */
export async function resumeGrant(grantId: string, expectedReason?: WispGrantPauseReason): Promise<void> {
  const changed = await systemContext(async () => {
    const [row] = await db.select().from(wispGrants).where(eq(wispGrants.id, grantId)).limit(1);
    if (!row || row.status !== 'paused' || row.pausedReason === 'user_paused') return null;
    if (expectedReason !== undefined && row.pausedReason !== expectedReason) return null;
    if (row.expiresAt.getTime() <= Date.now()) return null;
    const [updated] = await db
      .update(wispGrants)
      .set({ status: 'active', pausedReason: null, pausedAt: null })
      .where(and(eq(wispGrants.id, grantId), eq(wispGrants.status, 'paused'), eq(wispGrants.pausedReason, row.pausedReason!)))
      .returning();
    return updated ? { updated, from: row.pausedReason } : null;
  });
  if (changed) {
    await audit({ grant: toGrant(changed.updated), action: 'wisp.grant.resumed', actor: { type: 'system' }, details: { reason: changed.from, revisionId: changed.updated.currentRevisionId } });
  }
}

/** The user's live (active, unexpired) grant for exactly this scope, or null. */
export async function getActiveGrantForUser(userId: string, scope: WispGrantScope): Promise<WispGrant | null> {
  return systemContext(async () => {
    const [row] = await db
      .select()
      .from(wispGrants)
      .where(and(
        eq(wispGrants.grantorUserId, userId),
        eq(wispGrants.partnerId, scope.partnerId),
        scope.orgId === null ? isNull(wispGrants.orgId) : eq(wispGrants.orgId, scope.orgId),
        eq(wispGrants.status, 'active'),
        sql`${wispGrants.expiresAt} > now()`,
      ))
      .limit(1);
    return row ? toGrantWithPin(row) : null;
  });
}

function covers(keys: readonly string[], key: string): boolean {
  const i = key.indexOf(':');
  if (i <= 0) return false;
  const resource = key.slice(0, i);
  const action = key.slice(i + 1);
  return keys.some((k) => {
    const j = k.indexOf(':');
    return j > 0 && permissionGrantMatches({ resource: k.slice(0, j), action: k.slice(j + 1) }, resource, action);
  });
}

/**
 * Spec §4.4 widening offer: true when the grantor's LIVE reach exceeds the
 * current revision's snapshot (an org or a permission key the snapshot does
 * not cover); false when equal, narrower, or the live term is not ok.
 */
export async function wideningAvailable(grantId: string): Promise<boolean> {
  const [row] = await systemContext(() =>
    db
      .select({
        id: wispGrants.id,
        partnerId: wispGrants.partnerId,
        orgId: wispGrants.orgId,
        grantorUserId: wispGrants.grantorUserId,
        ceilingSnapshot: wispGrantRevisions.ceilingSnapshot,
      })
      .from(wispGrants)
      .innerJoin(wispGrantRevisions, and(eq(wispGrantRevisions.id, wispGrants.currentRevisionId), eq(wispGrantRevisions.grantId, wispGrants.id)))
      .where(eq(wispGrants.id, grantId))
      .limit(1),
  );
  if (!row) return false;
  const parsed = wispCeilingSnapshotSchema.safeParse(row.ceilingSnapshot);
  if (!parsed.success) return false;
  const live = await computeLiveHumanTerm(row.grantorUserId, row.partnerId);
  if (!live.ok) return false;

  const snapshotOrgs = new Set(parsed.data.orgIds);
  const liveOrgs = row.orgId === null ? live.orgIds : live.orgIds.filter((id) => id === row.orgId);
  if (liveOrgs.some((id) => !snapshotOrgs.has(id))) return true;
  // A partner-wide grant whose grantor gained org_access 'all' since the pin.
  if (row.orgId === null && live.partnerOrgAccess === 'all' && parsed.data.partnerWide !== true) return true;
  return live.permissionKeys.some((k) => !covers(parsed.data.permissionKeys, k));
}
