import {
  and,
  desc,
  eq,
  gte,
  ilike,
  inArray,
  isNotNull,
  lte,
  ne,
  or,
  sql,
  type SQL,
  type SQLWrapper
} from 'drizzle-orm';

import { db } from '../db';
import {
  auditLogs,
  deviceSessions,
  devices,
  mlFeedbackEvents,
  organizationUsers,
  securityPostureSnapshots,
  securityThreats,
  sessions,
  softwareComplianceStatus,
  userRiskEvents,
  userRiskPolicies,
  userRiskScores,
  users,
  type UserRiskFactorBreakdown,
  type UserRiskPolicyInterventions,
  type UserRiskPolicyThresholds,
  type UserRiskPolicyWeights
} from '../db/schema';
import { AUDIT_CORRECTION_ACTION } from './auditCorrections';
import { publishEvent } from './eventBus';
import { emitSystemMlFeedbackEvent } from './mlFeedback';
import { captureException } from './sentry';

const DAY_MS = 24 * 60 * 60 * 1000;
/**
 * How far back the risk score reads auth `sessions` (by `created_at`). The
 * history retention job's auth-session window floors at this value
 * (`jobs/historyRetention/accessHistory.ts`), so it never deletes rows this
 * read still counts.
 */
export const USER_RISK_SESSION_LOOKBACK_DAYS = 30;
const HIGH_EVENT_TYPE = 'user.risk_score_high';
const SPIKE_EVENT_TYPE = 'user.risk_score_spike';
const TRAINING_ASSIGNED_EVENT_TYPE = 'user.training_assigned';

const DEFAULT_USER_RISK_WEIGHTS: UserRiskPolicyWeights = {
  mfaRisk: 0.14,
  authFailureRisk: 0.2,
  sessionAnomalyRisk: 0.1,
  threatExposureRisk: 0.2,
  softwareViolationRisk: 0.15,
  deviceSecurityRisk: 0.1,
  staleAccessRisk: 0.06,
  recentImpactRisk: 0.05
};

const DEFAULT_USER_RISK_THRESHOLDS: UserRiskPolicyThresholds = {
  medium: 50,
  high: 70,
  critical: 85,
  spikeDelta: 15,
  autoAssignTrainingAtOrAbove: 80
};

const DEFAULT_USER_RISK_INTERVENTIONS: UserRiskPolicyInterventions = {
  autoAssignTraining: false,
  trainingModuleId: 'security-awareness-baseline',
  notifyOnHighRisk: true,
  notifyOnRiskSpike: true
};

const USER_RISK_FACTOR_KEYS = Object.keys(DEFAULT_USER_RISK_WEIGHTS);
const TRAINING_REASSIGN_COOLDOWN_DAYS = 30;
const TRAINING_DEDUP_HOURS = Math.max(1, parseInt(process.env.USER_RISK_TRAINING_DEDUP_HOURS || '24', 10));

function clampScore(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function readFiniteNumber(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  return fallback;
}

function round2(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 100) / 100;
}

function normalizeFactorMap(value: unknown): UserRiskFactorBreakdown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }
  const out: UserRiskFactorBreakdown = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (typeof raw !== 'number' || !Number.isFinite(raw)) continue;
    out[key] = clampScore(raw);
  }
  return out;
}

export function normalizeUserRiskWeights(value: unknown): UserRiskPolicyWeights {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ...DEFAULT_USER_RISK_WEIGHTS };
  }

  const raw = value as Record<string, unknown>;
  const merged: UserRiskPolicyWeights = { ...DEFAULT_USER_RISK_WEIGHTS };
  for (const key of USER_RISK_FACTOR_KEYS) {
    const input = raw[key];
    if (typeof input === 'number' && Number.isFinite(input) && input >= 0) {
      merged[key] = input;
    }
  }

  const total = Object.values(merged).reduce((sum, weight) => sum + weight, 0);
  if (total <= 0) {
    return { ...DEFAULT_USER_RISK_WEIGHTS };
  }

  for (const key of USER_RISK_FACTOR_KEYS) {
    merged[key] = round2((merged[key] ?? 0) / total);
  }
  return merged;
}

export function normalizeUserRiskThresholds(value: unknown): UserRiskPolicyThresholds {
  const raw = value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

  const medium = clampScore(readFiniteNumber(raw.medium, DEFAULT_USER_RISK_THRESHOLDS.medium ?? 50));
  const high = Math.max(medium, clampScore(readFiniteNumber(raw.high, DEFAULT_USER_RISK_THRESHOLDS.high ?? 70)));
  const critical = Math.max(high, clampScore(readFiniteNumber(raw.critical, DEFAULT_USER_RISK_THRESHOLDS.critical ?? 85)));
  const spikeDelta = Math.max(
    1,
    Math.min(100, Math.round(readFiniteNumber(raw.spikeDelta, DEFAULT_USER_RISK_THRESHOLDS.spikeDelta ?? 15)))
  );
  const autoAssignTrainingAtOrAbove = Math.max(
    high,
    clampScore(readFiniteNumber(raw.autoAssignTrainingAtOrAbove, DEFAULT_USER_RISK_THRESHOLDS.autoAssignTrainingAtOrAbove ?? 80))
  );

  return {
    medium,
    high,
    critical,
    spikeDelta,
    autoAssignTrainingAtOrAbove
  };
}

export function normalizeUserRiskInterventions(value: unknown): UserRiskPolicyInterventions {
  const raw = value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};

  const moduleIdRaw = typeof raw.trainingModuleId === 'string' ? raw.trainingModuleId.trim() : '';
  return {
    autoAssignTraining: raw.autoAssignTraining === true,
    trainingModuleId: moduleIdRaw || DEFAULT_USER_RISK_INTERVENTIONS.trainingModuleId,
    notifyOnHighRisk: raw.notifyOnHighRisk !== false,
    notifyOnRiskSpike: raw.notifyOnRiskSpike !== false
  };
}

function aliasesForUser(user: { email: string; name: string }): Set<string> {
  const aliases = new Set<string>();

  const email = user.email.trim().toLowerCase();
  aliases.add(email);
  const localPart = email.split('@')[0] ?? '';
  if (localPart) {
    aliases.add(localPart);
  }

  const normalizedName = user.name.trim().toLowerCase();
  if (normalizedName) {
    aliases.add(normalizedName);
    aliases.add(normalizedName.replace(/\s+/g, '.'));
    aliases.add(normalizedName.replace(/\s+/g, '_'));
  }

  return aliases;
}

function normalizeIdentityValue(value: string | null | undefined): Set<string> {
  const out = new Set<string>();
  if (!value) return out;

  const base = value.trim().toLowerCase();
  if (!base) return out;
  out.add(base);

  const slashIdx = Math.max(base.lastIndexOf('\\'), base.lastIndexOf('/'));
  if (slashIdx >= 0 && slashIdx < base.length - 1) {
    out.add(base.slice(slashIdx + 1));
  }

  if (base.includes('@')) {
    const localPart = base.split('@')[0];
    if (localPart) {
      out.add(localPart);
    }
  }

  return out;
}

function daysSince(now: Date, value: Date | null | undefined): number {
  if (!value) return 365;
  return Math.max(0, Math.floor((now.getTime() - value.getTime()) / DAY_MS));
}

function scoreFromStaleAccess(days: number): number {
  if (days <= 7) return 10;
  if (days <= 30) return 30;
  if (days <= 90) return 60;
  return 85;
}

export function deriveUserRiskTrendDirection(previousScore: number | null, currentScore: number): 'up' | 'down' | 'stable' {
  if (previousScore === null) return 'stable';
  const delta = currentScore - previousScore;
  if (delta >= 3) return 'up';
  if (delta <= -3) return 'down';
  return 'stable';
}

export function classifyUserRiskSeverity(
  score: number,
  thresholds: UserRiskPolicyThresholds
): 'low' | 'medium' | 'high' | 'critical' {
  const critical = thresholds.critical ?? DEFAULT_USER_RISK_THRESHOLDS.critical ?? 85;
  const high = thresholds.high ?? DEFAULT_USER_RISK_THRESHOLDS.high ?? 70;
  const medium = thresholds.medium ?? DEFAULT_USER_RISK_THRESHOLDS.medium ?? 50;

  if (score >= critical) return 'critical';
  if (score >= high) return 'high';
  if (score >= medium) return 'medium';
  return 'low';
}

export function computeUserRiskScoreFromFactors(
  factors: UserRiskFactorBreakdown,
  weights: UserRiskPolicyWeights
): number {
  const normalized = normalizeUserRiskWeights(weights);
  const weighted = USER_RISK_FACTOR_KEYS.reduce((sum, key) => {
    const factorScore = clampScore(factors[key] ?? 0);
    return sum + factorScore * (normalized[key] ?? 0);
  }, 0);
  return clampScore(weighted);
}

export type UserRiskPolicy = {
  orgId: string;
  weights: UserRiskPolicyWeights;
  thresholds: UserRiskPolicyThresholds;
  interventions: UserRiskPolicyInterventions;
  updatedAt: string;
  updatedBy: string | null;
};

export type UserRiskScoreListFilter = {
  orgIds?: string[];
  orgId?: string;
  siteId?: string;
  siteIds?: string[];
  minScore?: number;
  maxScore?: number;
  trendDirection?: 'up' | 'down' | 'stable';
  search?: string;
  limit?: number;
  offset?: number;
};

export type UserRiskEventFilter = {
  orgIds?: string[];
  orgId?: string;
  userId?: string;
  eventType?: string;
  severity?: 'low' | 'medium' | 'high' | 'critical';
  from?: Date;
  to?: Date;
  siteIds?: string[];
  limit?: number;
  offset?: number;
};

export type UserRiskEvaluationFilter = {
  orgIds?: string[];
  orgId?: string;
  days?: number;
  siteIds?: string[];
};

/**
 * Current membership-site visibility for user-risk rows. Site scope is an
 * application-layer axis: org RLS cannot express it. The EXISTS form avoids
 * multiplying rows when historical data contains duplicate org memberships.
 * Undefined is unrestricted (but still requires current membership), [] is
 * denied, and a non-empty list uses the canonical any-overlap rule. NULL target
 * site_ids therefore fails closed for every restricted caller.
 */
function userRiskMembershipVisible(
  orgIdColumn: SQLWrapper,
  userIdColumn: SQLWrapper,
  siteIds?: string[],
  requestedSiteId?: string,
): SQL {
  if (siteIds !== undefined && siteIds.length === 0) return sql`false`;
  const conditions: SQL[] = [
    sql`"risk_site_membership"."org_id" = ${orgIdColumn}`,
    sql`"risk_site_membership"."user_id"::text = (${userIdColumn})::text`,
  ];
  if (requestedSiteId) {
    conditions.push(sql`"risk_site_membership"."site_ids" @> ARRAY[${requestedSiteId}::uuid]`);
  }
  if (siteIds !== undefined) {
    const allowed = sql.join(siteIds.map((siteId) => sql`${siteId}::uuid`), sql`, `);
    conditions.push(sql`"risk_site_membership"."site_ids" && ARRAY[${allowed}]::uuid[]`);
  }
  return sql`exists (
    select 1 from "organization_users" as "risk_site_membership"
    where ${and(...conditions)}
  )`;
}

/**
 * Site-ceiling predicate for readers whose base table is NOT already constrained
 * to a current `organization_users` row — the user-risk event log and the ML
 * feedback ledger. An unrestricted caller (`siteIds === undefined`) gets `true`:
 * these projections are org-scoped history, so requiring a *current* membership
 * would silently drop events of departed members from an unrestricted reader's
 * history and from the evaluation denominators, and would add a correlated
 * subquery per row for no authorization gain. A defined ceiling (including the
 * empty one) still gets the full membership + overlap proof.
 *
 * Readers that already select FROM / INNER JOIN `organization_users`
 * (`listUserRiskScores`, `getUserRiskDetail`, `getUserRiskOrgMembership`) keep
 * calling {@link userRiskMembershipVisible} directly — main required a current
 * membership there before this change and must keep doing so.
 */
function userRiskSiteCeiling(
  orgIdColumn: SQLWrapper,
  userIdColumn: SQLWrapper,
  siteIds?: string[],
): SQL {
  if (siteIds === undefined) return sql`true`;
  return userRiskMembershipVisible(orgIdColumn, userIdColumn, siteIds);
}

export type UserRiskEvaluation = {
  windowDays: number;
  totalLabels: number;
  truePositives: number;
  falsePositives: number;
  precision: number | null;
  trainingAssigned: number;
  trainingCompleted: number;
  trainingCompletionRate: number | null;
  riskSignals: number;
  usersWithRiskSignals: number;
  repeatSignalUsers: number;
  repeatSignalRate: number | null;
};

type ComputedUserRisk = {
  orgId: string;
  userId: string;
  score: number;
  factors: UserRiskFactorBreakdown;
  previousScore: number | null;
  delta: number;
  trendDirection: 'up' | 'down' | 'stable';
};

export type UserRiskRecomputeResult = {
  orgId: string;
  calculatedAt: string;
  usersProcessed: number;
  changedUsers: Array<{
    userId: string;
    score: number;
    previousScore: number | null;
    delta: number;
    trendDirection: 'up' | 'down' | 'stable';
    crossedHighThreshold: boolean;
    spiked: boolean;
  }>;
  autoTrainingAssigned: number;
  policy: UserRiskPolicy;
};

export async function getOrCreateUserRiskPolicy(orgId: string): Promise<UserRiskPolicy> {
  const [existing] = await db
    .select()
    .from(userRiskPolicies)
    .where(eq(userRiskPolicies.orgId, orgId))
    .limit(1);

  if (existing) {
    return {
      orgId: existing.orgId,
      weights: normalizeUserRiskWeights(existing.weights),
      thresholds: normalizeUserRiskThresholds(existing.thresholds),
      interventions: normalizeUserRiskInterventions(existing.interventions),
      updatedAt: existing.updatedAt.toISOString(),
      updatedBy: existing.updatedBy ?? null
    };
  }

  await db
    .insert(userRiskPolicies)
    .values({
      orgId,
      weights: DEFAULT_USER_RISK_WEIGHTS,
      thresholds: DEFAULT_USER_RISK_THRESHOLDS,
      interventions: DEFAULT_USER_RISK_INTERVENTIONS
    })
    .onConflictDoNothing({ target: userRiskPolicies.orgId });

  const [created] = await db
    .select()
    .from(userRiskPolicies)
    .where(eq(userRiskPolicies.orgId, orgId))
    .limit(1);

  if (!created) {
    throw new Error(`Failed to initialize user risk policy for org ${orgId}`);
  }

  return {
    orgId: created.orgId,
    weights: normalizeUserRiskWeights(created.weights),
    thresholds: normalizeUserRiskThresholds(created.thresholds),
    interventions: normalizeUserRiskInterventions(created.interventions),
    updatedAt: created.updatedAt.toISOString(),
    updatedBy: created.updatedBy ?? null
  };
}

/**
 * Read-only counterpart to getOrCreateUserRiskPolicy (#6755): a GET
 * must never insert a default policy row. Returns the existing row, or the
 * normalized defaults with no row created, for callers on a read path
 * (getUserRiskDetail). Write paths (updateUserRiskPolicy, recompute) keep
 * using getOrCreateUserRiskPolicy so a policy row always exists once anything
 * writes against it.
 */
export async function readUserRiskPolicy(orgId: string): Promise<UserRiskPolicy> {
  const [existing] = await db
    .select()
    .from(userRiskPolicies)
    .where(eq(userRiskPolicies.orgId, orgId))
    .limit(1);

  if (existing) {
    return {
      orgId: existing.orgId,
      weights: normalizeUserRiskWeights(existing.weights),
      thresholds: normalizeUserRiskThresholds(existing.thresholds),
      interventions: normalizeUserRiskInterventions(existing.interventions),
      updatedAt: existing.updatedAt.toISOString(),
      updatedBy: existing.updatedBy ?? null
    };
  }

  return {
    orgId,
    weights: normalizeUserRiskWeights(DEFAULT_USER_RISK_WEIGHTS),
    thresholds: normalizeUserRiskThresholds(DEFAULT_USER_RISK_THRESHOLDS),
    interventions: normalizeUserRiskInterventions(DEFAULT_USER_RISK_INTERVENTIONS),
    updatedAt: new Date().toISOString(),
    updatedBy: null
  };
}

export async function updateUserRiskPolicy(input: {
  orgId: string;
  updatedBy: string;
  weights?: unknown;
  thresholds?: unknown;
  interventions?: unknown;
}): Promise<UserRiskPolicy> {
  const current = await getOrCreateUserRiskPolicy(input.orgId);

  const nextWeights = input.weights !== undefined
    ? normalizeUserRiskWeights({ ...current.weights, ...(input.weights as Record<string, unknown>) })
    : current.weights;
  const nextThresholds = input.thresholds !== undefined
    ? normalizeUserRiskThresholds({ ...current.thresholds, ...(input.thresholds as Record<string, unknown>) })
    : current.thresholds;
  const nextInterventions = input.interventions !== undefined
    ? normalizeUserRiskInterventions({ ...current.interventions, ...(input.interventions as Record<string, unknown>) })
    : current.interventions;

  const [updated] = await db
    .update(userRiskPolicies)
    .set({
      weights: nextWeights,
      thresholds: nextThresholds,
      interventions: nextInterventions,
      updatedBy: input.updatedBy,
      updatedAt: new Date()
    })
    .where(eq(userRiskPolicies.orgId, input.orgId))
    .returning();

  if (!updated) {
    throw new Error(`Failed to update user risk policy for org ${input.orgId}`);
  }

  return {
    orgId: updated.orgId,
    weights: normalizeUserRiskWeights(updated.weights),
    thresholds: normalizeUserRiskThresholds(updated.thresholds),
    interventions: normalizeUserRiskInterventions(updated.interventions),
    updatedAt: updated.updatedAt.toISOString(),
    updatedBy: updated.updatedBy ?? null
  };
}

async function fetchPreviousScores(orgId: string): Promise<Map<string, number>> {
  const rows = await db
    .select({
      userId: userRiskScores.userId,
      score: userRiskScores.score
    })
    .from(userRiskScores)
    .where(eq(userRiskScores.orgId, orgId))
    .orderBy(desc(userRiskScores.calculatedAt));

  const latestByUser = new Map<string, number>();
  for (const row of rows) {
    if (!latestByUser.has(row.userId)) {
      latestByUser.set(row.userId, row.score);
    }
  }
  return latestByUser;
}

async function fetchRecentTrainingAssignments(orgId: string): Promise<Map<string, Date>> {
  const since = new Date(Date.now() - TRAINING_REASSIGN_COOLDOWN_DAYS * DAY_MS);
  const rows = await db
    .select({
      userId: userRiskEvents.userId,
      occurredAt: userRiskEvents.occurredAt
    })
    .from(userRiskEvents)
    .where(
      and(
        eq(userRiskEvents.orgId, orgId),
        eq(userRiskEvents.eventType, 'training_assigned'),
        gte(userRiskEvents.occurredAt, since)
      )
    )
    .orderBy(desc(userRiskEvents.occurredAt));

  const latestByUser = new Map<string, Date>();
  for (const row of rows) {
    if (!latestByUser.has(row.userId)) {
      latestByUser.set(row.userId, row.occurredAt);
    }
  }
  return latestByUser;
}

type UserMembership = {
  userId: string;
  email: string;
  name: string;
  mfaEnabled: boolean;
  lastLoginAt: Date | null;
};

async function fetchOrgUsers(orgId: string, targetUserIds?: string[]): Promise<UserMembership[]> {
  if (Array.isArray(targetUserIds) && targetUserIds.length === 0) {
    return [];
  }

  const conditions: SQL[] = [
    eq(organizationUsers.orgId, orgId),
    eq(users.status, 'active')
  ];
  if (targetUserIds && targetUserIds.length > 0) {
    conditions.push(inArray(users.id, targetUserIds));
  }

  const rows = await db
    .select({
      userId: users.id,
      email: users.email,
      name: users.name,
      mfaEnabled: users.mfaEnabled,
      lastLoginAt: users.lastLoginAt
    })
    .from(organizationUsers)
    .innerJoin(users, eq(organizationUsers.userId, users.id))
    .where(and(...conditions));

  return rows.map((row) => ({
    userId: row.userId,
    email: row.email,
    name: row.name,
    mfaEnabled: row.mfaEnabled,
    lastLoginAt: row.lastLoginAt ?? null
  }));
}

async function computeOrgUserRiskRows(
  orgId: string,
  policy: UserRiskPolicy,
  targetUserIds?: string[]
): Promise<ComputedUserRisk[]> {
  const now = new Date();
  const since30d = new Date(now.getTime() - 30 * DAY_MS);
  const sinceSessionLookback = new Date(now.getTime() - USER_RISK_SESSION_LOOKBACK_DAYS * DAY_MS);
  const since14d = new Date(now.getTime() - 14 * DAY_MS);

  const memberships = await fetchOrgUsers(orgId, targetUserIds);
  if (memberships.length === 0) {
    return [];
  }

  const userIds = memberships.map((entry) => entry.userId);
  const usersByAlias = new Map<string, Set<string>>();
  for (const user of memberships) {
    const aliases = aliasesForUser({ email: user.email, name: user.name });
    for (const alias of aliases) {
      const bucket = usersByAlias.get(alias) ?? new Set<string>();
      bucket.add(user.userId);
      usersByAlias.set(alias, bucket);
    }
  }

  // Tie org_id to the device, not to the constant: with stale statistics the
  // constant can make Postgres walk the org's whole history for each device.
  const latestSnapshot = db
    .select({ overallScore: securityPostureSnapshots.overallScore })
    .from(securityPostureSnapshots)
    .where(
      and(
        eq(securityPostureSnapshots.orgId, devices.orgId),
        eq(securityPostureSnapshots.deviceId, devices.id),
        gte(securityPostureSnapshots.capturedAt, since30d)
      )
    )
    .orderBy(desc(securityPostureSnapshots.capturedAt))
    .limit(1)
    .as('latest_posture_snapshot');

  const [orgDevices, recentSessions, authFailures, activeThreats, policyViolations, recentSnapshots, recentRiskEvents, previousScores] = await Promise.all([
    db
      .select({
        deviceId: devices.id,
        lastUser: devices.lastUser
      })
      .from(devices)
      .where(
        and(
          eq(devices.orgId, orgId),
          isNotNull(devices.lastUser),
          or(eq(devices.status, 'online'), eq(devices.status, 'offline'), eq(devices.status, 'maintenance'), eq(devices.status, 'quarantined'))
        )
      ),
    db
      .select({
        userId: sessions.userId,
        ipAddress: sessions.ipAddress
      })
      .from(sessions)
      .where(
        and(
          inArray(sessions.userId, userIds),
          gte(sessions.createdAt, sinceSessionLookback)
        )
      ),
    db
      .select({
        actorId: auditLogs.actorId,
        result: auditLogs.result
      })
      .from(auditLogs)
      .where(
        and(
          eq(auditLogs.orgId, orgId),
          inArray(auditLogs.actorId, userIds),
          gte(auditLogs.timestamp, since30d),
          inArray(auditLogs.result, ['failure', 'denied']),
          // A transaction that did not save its changes is not the person's failure (#14783).
          ne(auditLogs.action, AUDIT_CORRECTION_ACTION)
        )
      ),
    db
      .select({
        deviceId: securityThreats.deviceId,
        severity: securityThreats.severity
      })
      .from(securityThreats)
      .innerJoin(devices, eq(securityThreats.deviceId, devices.id))
      .where(
        and(
          eq(devices.orgId, orgId),
          gte(securityThreats.detectedAt, since30d),
          inArray(securityThreats.status, ['detected', 'failed', 'quarantined'])
        )
      ),
    db
      .select({
        deviceId: softwareComplianceStatus.deviceId,
        status: softwareComplianceStatus.status
      })
      .from(softwareComplianceStatus)
      .innerJoin(devices, eq(softwareComplianceStatus.deviceId, devices.id))
      .where(
        and(
          eq(devices.orgId, orgId),
          gte(softwareComplianceStatus.lastChecked, since30d),
          eq(softwareComplianceStatus.status, 'violation')
        )
      ),
    db
      .select({
        deviceId: devices.id,
        overallScore: latestSnapshot.overallScore
      })
      .from(devices)
      .innerJoinLateral(latestSnapshot, sql`true`)
      .where(eq(devices.orgId, orgId)),
    db
      .select({
        userId: userRiskEvents.userId,
        scoreImpact: userRiskEvents.scoreImpact
      })
      .from(userRiskEvents)
      .where(
        and(
          eq(userRiskEvents.orgId, orgId),
          inArray(userRiskEvents.userId, userIds),
          gte(userRiskEvents.occurredAt, since14d)
        )
      ),
    fetchPreviousScores(orgId)
  ]);

  const deviceIdsByUser = new Map<string, Set<string>>();
  for (const user of memberships) {
    deviceIdsByUser.set(user.userId, new Set());
  }

  for (const row of orgDevices) {
    const normalized = normalizeIdentityValue(row.lastUser ?? null);
    if (normalized.size === 0) continue;
    const matchedUserIds = new Set<string>();
    for (const candidate of normalized) {
      const matched = usersByAlias.get(candidate);
      if (!matched) continue;
      for (const userId of matched) {
        matchedUserIds.add(userId);
      }
    }
    for (const userId of matchedUserIds) {
      deviceIdsByUser.get(userId)?.add(row.deviceId);
    }
  }

  const sessionsByUser = new Map<string, Array<{ ipAddress: string | null }>>();
  for (const row of recentSessions) {
    const bucket = sessionsByUser.get(row.userId) ?? [];
    bucket.push({ ipAddress: row.ipAddress ?? null });
    sessionsByUser.set(row.userId, bucket);
  }

  const authFailureCountByUser = new Map<string, number>();
  for (const row of authFailures) {
    authFailureCountByUser.set(row.actorId, (authFailureCountByUser.get(row.actorId) ?? 0) + 1);
  }

  const threatByDevice = new Map<string, Array<'low' | 'medium' | 'high' | 'critical'>>();
  for (const row of activeThreats) {
    const bucket = threatByDevice.get(row.deviceId) ?? [];
    bucket.push(row.severity);
    threatByDevice.set(row.deviceId, bucket);
  }

  const violationByDevice = new Set(
    policyViolations
      .filter((row) => row.status === 'violation')
      .map((row) => row.deviceId)
  );

  const latestSnapshotByDevice = new Map(recentSnapshots.map((row) => [row.deviceId, row.overallScore]));

  const recentEventImpactByUser = new Map<string, number>();
  for (const row of recentRiskEvents) {
    recentEventImpactByUser.set(row.userId, (recentEventImpactByUser.get(row.userId) ?? 0) + row.scoreImpact);
  }

  const results: ComputedUserRisk[] = [];
  for (const user of memberships) {
    const userDeviceIds = Array.from(deviceIdsByUser.get(user.userId) ?? []);
    const mfaRisk = user.mfaEnabled ? 10 : 90;
    const failedAuthCount = authFailureCountByUser.get(user.userId) ?? 0;
    const authFailureRisk = clampScore(failedAuthCount * 18);

    const sessionRows = sessionsByUser.get(user.userId) ?? [];
    const uniqueIps = new Set(
      sessionRows
        .map((row) => row.ipAddress?.trim())
        .filter((value): value is string => !!value)
    );
    const sessionAnomalyRisk = clampScore(
      Math.max(0, (uniqueIps.size - 2) * 18)
      + Math.max(0, sessionRows.length - 40) * 2
    );

    let lowThreats = 0;
    let mediumThreats = 0;
    let highThreats = 0;
    let criticalThreats = 0;
    for (const deviceId of userDeviceIds) {
      const severities = threatByDevice.get(deviceId) ?? [];
      for (const severity of severities) {
        if (severity === 'critical') criticalThreats++;
        else if (severity === 'high') highThreats++;
        else if (severity === 'medium') mediumThreats++;
        else lowThreats++;
      }
    }
    const threatExposureRisk = clampScore(
      criticalThreats * 35
      + highThreats * 22
      + mediumThreats * 12
      + lowThreats * 5
    );

    const violationCount = userDeviceIds.filter((id) => violationByDevice.has(id)).length;
    const violationRatio = userDeviceIds.length > 0 ? (violationCount / userDeviceIds.length) : 0;
    const softwareViolationRisk = clampScore((violationCount * 18) + (violationRatio * 50));

    const associatedSnapshotScores = userDeviceIds
      .map((deviceId) => latestSnapshotByDevice.get(deviceId))
      .filter((value): value is number => typeof value === 'number');
    const avgDeviceScore = associatedSnapshotScores.length > 0
      ? associatedSnapshotScores.reduce((sum, score) => sum + score, 0) / associatedSnapshotScores.length
      : 80;
    const deviceSecurityRisk = clampScore(100 - avgDeviceScore);

    const staleAccessRisk = scoreFromStaleAccess(daysSince(now, user.lastLoginAt));
    const recentImpactRisk = clampScore((recentEventImpactByUser.get(user.userId) ?? 0) * 4);

    const factors: UserRiskFactorBreakdown = {
      mfaRisk,
      authFailureRisk,
      sessionAnomalyRisk,
      threatExposureRisk,
      softwareViolationRisk,
      deviceSecurityRisk,
      staleAccessRisk,
      recentImpactRisk
    };

    const score = computeUserRiskScoreFromFactors(factors, policy.weights);
    const previousScore = previousScores.get(user.userId) ?? null;
    const delta = previousScore === null ? 0 : score - previousScore;
    const trendDirection = deriveUserRiskTrendDirection(previousScore, score);

    results.push({
      orgId,
      userId: user.userId,
      score,
      factors,
      previousScore,
      delta,
      trendDirection
    });
  }

  return results;
}

async function autoAssignTrainingIfNeeded(input: {
  computedRows: ComputedUserRisk[];
  policy: UserRiskPolicy;
  orgId: string;
  actorSource: string;
}): Promise<number> {
  if (!input.policy.interventions.autoAssignTraining) {
    return 0;
  }

  const threshold = input.policy.thresholds.autoAssignTrainingAtOrAbove
    ?? input.policy.thresholds.high
    ?? DEFAULT_USER_RISK_THRESHOLDS.high
    ?? 70;

  const recentAssignments = await fetchRecentTrainingAssignments(input.orgId);
  let assigned = 0;

  for (const row of input.computedRows) {
    if (row.score < threshold) continue;
    if (recentAssignments.has(row.userId)) continue;

    const moduleId = input.policy.interventions.trainingModuleId
      ?? DEFAULT_USER_RISK_INTERVENTIONS.trainingModuleId
      ?? 'security-awareness-baseline';

    const assignment = await recordTrainingAssignment({
      orgId: input.orgId,
      userId: row.userId,
      moduleId,
      assignedBy: null,
      source: input.actorSource,
      reason: `Auto-assigned for user risk score ${row.score}`
    });

    if (!assignment.deduplicated) {
      assigned += 1;
    }
  }

  return assigned;
}

function buildChangedUsers(
  computedRows: ComputedUserRisk[],
  thresholds: UserRiskPolicyThresholds
): UserRiskRecomputeResult['changedUsers'] {
  const highThreshold = thresholds.high ?? DEFAULT_USER_RISK_THRESHOLDS.high ?? 70;
  const spikeDelta = thresholds.spikeDelta ?? DEFAULT_USER_RISK_THRESHOLDS.spikeDelta ?? 15;

  return computedRows
    .map((row) => ({
      userId: row.userId,
      score: row.score,
      previousScore: row.previousScore,
      delta: row.delta,
      trendDirection: row.trendDirection,
      crossedHighThreshold: row.score >= highThreshold && (row.previousScore ?? 0) < highThreshold,
      spiked: row.delta >= spikeDelta
    }))
    .filter((row) => row.crossedHighThreshold || row.spiked || Math.abs(row.delta) >= 5);
}

async function persistUserRiskSnapshots(computedRows: ComputedUserRisk[], calculatedAt: Date): Promise<void> {
  if (computedRows.length === 0) return;
  // Verify the write actually landed. Under forced RLS a context/policy gap
  // makes an INSERT match 0 rows with NO error (#1375 silent-write class), so
  // we must compare returned rows to what we intended to persist rather than
  // trust the call succeeded.
  const inserted = await db
    .insert(userRiskScores)
    .values(
      computedRows.map((row) => ({
        orgId: row.orgId,
        userId: row.userId,
        score: row.score,
        factors: row.factors,
        trendDirection: row.trendDirection,
        calculatedAt
      }))
    )
    .returning({ userId: userRiskScores.userId });

  if (inserted.length !== computedRows.length) {
    const orgId = computedRows[0]?.orgId;
    const error = new Error(
      `[UserRiskScoring] persistUserRiskSnapshots persisted ${inserted.length} of ${computedRows.length} ` +
        `user risk snapshots for org ${orgId ?? 'unknown'} — possible RLS context/policy gap (#1375)`
    );
    captureException(error);
    throw error;
  }
}

export async function computeAndPersistOrgUserRisk(orgId: string): Promise<UserRiskRecomputeResult> {
  const policy = await getOrCreateUserRiskPolicy(orgId);
  const calculatedAt = new Date();
  const computedRows = await computeOrgUserRiskRows(orgId, policy);
  await persistUserRiskSnapshots(computedRows, calculatedAt);

  const changedUsers = buildChangedUsers(computedRows, policy.thresholds);

  const autoTrainingAssigned = await autoAssignTrainingIfNeeded({
    computedRows,
    policy,
    orgId,
    actorSource: 'user-risk-intervention-evaluator'
  });

  return {
    orgId,
    calculatedAt: calculatedAt.toISOString(),
    usersProcessed: computedRows.length,
    changedUsers,
    autoTrainingAssigned,
    policy
  };
}

export async function computeAndPersistUserRiskForUser(orgId: string, userId: string): Promise<UserRiskRecomputeResult> {
  const policy = await getOrCreateUserRiskPolicy(orgId);
  const calculatedAt = new Date();
  const computedRows = await computeOrgUserRiskRows(orgId, policy, [userId]);
  await persistUserRiskSnapshots(computedRows, calculatedAt);

  const changedUsers = buildChangedUsers(computedRows, policy.thresholds);
  const autoTrainingAssigned = await autoAssignTrainingIfNeeded({
    computedRows,
    policy,
    orgId,
    actorSource: 'user-risk-intervention-evaluator'
  });

  return {
    orgId,
    calculatedAt: calculatedAt.toISOString(),
    usersProcessed: computedRows.length,
    changedUsers,
    autoTrainingAssigned,
    policy
  };
}

export async function listUserRiskScores(filter: UserRiskScoreListFilter): Promise<{
  total: number;
  rows: Array<{
    orgId: string;
    userId: string;
    userName: string;
    userEmail: string;
    score: number;
    trendDirection: 'up' | 'down' | 'stable' | null;
    calculatedAt: string;
    factors: UserRiskFactorBreakdown;
  }>;
}> {
  const scopeConditions: SQL[] = [];
  if (filter.orgId) {
    scopeConditions.push(eq(userRiskScores.orgId, filter.orgId));
  } else if (filter.orgIds && filter.orgIds.length > 0) {
    scopeConditions.push(inArray(userRiskScores.orgId, filter.orgIds));
  }

  const latestByUser = db
    .select({
      orgId: userRiskScores.orgId,
      userId: userRiskScores.userId,
      calculatedAt: sql<Date>`max(${userRiskScores.calculatedAt})`.as('latest_calculated_at')
    })
    .from(userRiskScores)
    .where(scopeConditions.length > 0 ? and(...scopeConditions) : undefined)
    .groupBy(userRiskScores.orgId, userRiskScores.userId)
    .as('latest_user_risk_scores');

  const conditions: SQL[] = [userRiskMembershipVisible(
    userRiskScores.orgId,
    userRiskScores.userId,
    filter.siteIds,
    filter.siteId,
  )];
  if (filter.minScore !== undefined) conditions.push(gte(userRiskScores.score, clampScore(filter.minScore)));
  if (filter.maxScore !== undefined) conditions.push(lte(userRiskScores.score, clampScore(filter.maxScore)));
  if (filter.trendDirection) conditions.push(eq(userRiskScores.trendDirection, filter.trendDirection));
  if (filter.search) {
    const pattern = `%${filter.search}%`;
    conditions.push(
      or(
        ilike(users.name, pattern),
        ilike(users.email, pattern)
      )!
    );
  }
  const whereClause = and(...conditions);
  const limit = Math.min(Math.max(1, filter.limit ?? 25), 200);
  const offset = Math.max(0, filter.offset ?? 0);

  const [countRow, rows] = await Promise.all([
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(userRiskScores)
      .innerJoin(latestByUser, and(
        eq(userRiskScores.orgId, latestByUser.orgId),
        eq(userRiskScores.userId, latestByUser.userId),
        eq(userRiskScores.calculatedAt, latestByUser.calculatedAt)
      ))
      .innerJoin(users, eq(userRiskScores.userId, users.id))
      .where(whereClause)
      .then((result) => result[0]?.count ?? 0),
    db
      .select({
        orgId: userRiskScores.orgId,
        userId: userRiskScores.userId,
        userName: users.name,
        userEmail: users.email,
        score: userRiskScores.score,
        trendDirection: userRiskScores.trendDirection,
        calculatedAt: userRiskScores.calculatedAt,
        factors: userRiskScores.factors
      })
      .from(userRiskScores)
      .innerJoin(latestByUser, and(
        eq(userRiskScores.orgId, latestByUser.orgId),
        eq(userRiskScores.userId, latestByUser.userId),
        eq(userRiskScores.calculatedAt, latestByUser.calculatedAt)
      ))
      .innerJoin(users, eq(userRiskScores.userId, users.id))
      .where(whereClause)
      .orderBy(desc(userRiskScores.score), desc(userRiskScores.calculatedAt), desc(userRiskScores.id))
      .limit(limit)
      .offset(offset)
  ]);

  return {
    total: Number(countRow),
    rows: rows.map((row) => ({
      orgId: row.orgId,
      userId: row.userId,
      userName: row.userName,
      userEmail: row.userEmail,
      score: row.score,
      trendDirection: (row.trendDirection as 'up' | 'down' | 'stable' | null) ?? null,
      calculatedAt: row.calculatedAt.toISOString(),
      factors: normalizeFactorMap(row.factors)
    }))
  };
}

export async function getUserRiskDetail(orgId: string, userId: string, siteIds?: string[]): Promise<{
  user: { id: string; name: string; email: string; mfaEnabled: boolean; lastLoginAt: string | null };
  latestScore: {
    score: number;
    factors: UserRiskFactorBreakdown;
    trendDirection: 'up' | 'down' | 'stable' | null;
    calculatedAt: string;
    deltaFromPrevious: number;
    severity: 'low' | 'medium' | 'high' | 'critical';
  };
  recentEvents: Array<{
    id: string;
    eventType: string;
    severity: string | null;
    scoreImpact: number;
    description: string;
    occurredAt: string;
    details: Record<string, unknown> | null;
  }>;
  history: Array<{
    score: number;
    trendDirection: 'up' | 'down' | 'stable' | null;
    calculatedAt: string;
  }>;
  policy: UserRiskPolicy;
} | null> {
  // No row lock here on purpose: requests run inside one
  // `withDbAccessContext` transaction, so a FOR SHARE would pin these `users`
  // and `organization_users` rows for the whole request — blocking concurrent
  // membership writes on hot rows and being blocked by org erasure or bulk site
  // moves. Every subsidiary read below re-evaluates the same visibility
  // predicate under its own snapshot, so the ceiling still holds.
  const [membership] = await db
    .select({
      userId: users.id,
      name: users.name,
      email: users.email,
      mfaEnabled: users.mfaEnabled,
      lastLoginAt: users.lastLoginAt
    })
    .from(organizationUsers)
    .innerJoin(users, eq(organizationUsers.userId, users.id))
    .where(
      and(
        eq(organizationUsers.orgId, orgId),
        eq(organizationUsers.userId, userId),
        userRiskMembershipVisible(organizationUsers.orgId, organizationUsers.userId, siteIds)
      )
    )
    .limit(1);

  if (!membership) return null;

  const [history, events] = await Promise.all([
    db
      .select({
        score: userRiskScores.score,
        trendDirection: userRiskScores.trendDirection,
        calculatedAt: userRiskScores.calculatedAt,
        factors: userRiskScores.factors
      })
      .from(userRiskScores)
      .where(
        and(
          eq(userRiskScores.orgId, orgId),
          eq(userRiskScores.userId, userId),
          userRiskMembershipVisible(userRiskScores.orgId, userRiskScores.userId, siteIds)
        )
      )
      .orderBy(desc(userRiskScores.calculatedAt))
      .limit(30),
    db
      .select({
        id: userRiskEvents.id,
        eventType: userRiskEvents.eventType,
        severity: userRiskEvents.severity,
        scoreImpact: userRiskEvents.scoreImpact,
        description: userRiskEvents.description,
        occurredAt: userRiskEvents.occurredAt,
        details: userRiskEvents.details
      })
      .from(userRiskEvents)
      .where(
        and(
          eq(userRiskEvents.orgId, orgId),
          eq(userRiskEvents.userId, userId),
          userRiskMembershipVisible(userRiskEvents.orgId, userRiskEvents.userId, siteIds)
        )
      )
      .orderBy(desc(userRiskEvents.occurredAt))
      .limit(100)
  ]);

  if (history.length === 0) return null;
  const policy = await readUserRiskPolicy(orgId);

  const latest = history[0]!;
  const previous = history[1] ?? null;
  const deltaFromPrevious = previous ? latest.score - previous.score : 0;

  return {
    user: {
      id: membership.userId,
      name: membership.name,
      email: membership.email,
      mfaEnabled: membership.mfaEnabled,
      lastLoginAt: membership.lastLoginAt?.toISOString() ?? null
    },
    latestScore: {
      score: latest.score,
      factors: normalizeFactorMap(latest.factors),
      trendDirection: (latest.trendDirection as 'up' | 'down' | 'stable' | null) ?? null,
      calculatedAt: latest.calculatedAt.toISOString(),
      deltaFromPrevious,
      severity: classifyUserRiskSeverity(latest.score, policy.thresholds)
    },
    recentEvents: events.map((event) => ({
      id: event.id,
      eventType: event.eventType,
      severity: event.severity,
      scoreImpact: event.scoreImpact,
      description: event.description,
      occurredAt: event.occurredAt.toISOString(),
      details: (event.details as Record<string, unknown> | null) ?? null
    })),
    history: history.map((row) => ({
      score: row.score,
      trendDirection: (row.trendDirection as 'up' | 'down' | 'stable' | null) ?? null,
      calculatedAt: row.calculatedAt.toISOString()
    })),
    policy
  };
}

export type UserRiskJudgement = {
  outcome: 'true_positive' | 'false_positive';
  /** The score it was given for; null when the caller sent none. */
  score: number | null;
  judgedAt: string;
  /** Null when the reader may not see that account, or when none is recorded. */
  judgedBy: string | null;
  /** The score has another level now than the one it was given for. */
  outdated: boolean;
};

const USER_RISK_JUDGEMENT_TYPES = ['user_risk.true_positive', 'user_risk.false_positive'] as const;

/** Which of several judgements is the newest: when it happened, when it was stored, the id. */
const newestJudgementFirst = () => [
  desc(mlFeedbackEvents.occurredAt),
  desc(mlFeedbackEvents.createdAt),
  desc(mlFeedbackEvents.id)
];

/** The score a judgement was given for; null when the caller sent none. */
function judgedScore(metadata: Record<string, unknown> | null): number | null {
  const given = metadata?.score;
  return typeof given === 'number' && Number.isFinite(given) ? clampScore(given) : null;
}

export const userRiskPersonKey = (person: { orgId: string; userId: string }): string =>
  `${person.orgId}:${person.userId}`;

/**
 * The newest judgement about each of these persons, by `userRiskPersonKey`, in
 * one query. `people` are rows the caller was already shown, with the score of
 * now. The labels are the append-only rows the feedback route writes. RLS on
 * `users` decides whose name the reader sees; a site ceiling narrows that to
 * members of those sites, as it does for the persons of the list.
 */
export async function readLatestUserRiskJudgements(
  people: ReadonlyArray<{ orgId: string; userId: string; score: number }>,
  siteIds?: string[],
): Promise<Map<string, UserRiskJudgement>> {
  const judgements = new Map<string, UserRiskJudgement>();
  if (people.length === 0) return judgements;

  const asked = sql.join(people.map(({ orgId, userId }) => sql`(${orgId}::uuid, ${userId}::text)`), sql`, `);
  const rows = await db
    .selectDistinctOn([mlFeedbackEvents.orgId, mlFeedbackEvents.sourceId], {
      orgId: mlFeedbackEvents.orgId,
      userId: mlFeedbackEvents.sourceId,
      eventType: mlFeedbackEvents.eventType,
      metadata: mlFeedbackEvents.metadata,
      occurredAt: mlFeedbackEvents.occurredAt,
      judgedBy: users.name,
      thresholds: userRiskPolicies.thresholds
    })
    .from(mlFeedbackEvents)
    .leftJoin(users, and(
      eq(users.id, mlFeedbackEvents.actorUserId),
      userRiskSiteCeiling(mlFeedbackEvents.orgId, users.id, siteIds)
    ))
    .leftJoin(userRiskPolicies, eq(userRiskPolicies.orgId, mlFeedbackEvents.orgId))
    .where(and(
      eq(mlFeedbackEvents.sourceType, 'user_risk'),
      inArray(mlFeedbackEvents.eventType, USER_RISK_JUDGEMENT_TYPES),
      sql`(${mlFeedbackEvents.orgId}, ${mlFeedbackEvents.sourceId}) in (${asked})`,
      userRiskSiteCeiling(mlFeedbackEvents.orgId, mlFeedbackEvents.sourceId, siteIds)
    ))
    .orderBy(
      mlFeedbackEvents.orgId,
      mlFeedbackEvents.sourceId,
      ...newestJudgementFirst()
    );

  const scoreNow = new Map(people.map((person) => [userRiskPersonKey(person), person.score]));
  for (const row of rows) {
    const key = userRiskPersonKey(row);
    const now = scoreNow.get(key);
    if (now === undefined) continue;
    const score = judgedScore(row.metadata);
    const thresholds = normalizeUserRiskThresholds(row.thresholds);
    judgements.set(key, {
      outcome: row.eventType === 'user_risk.true_positive' ? 'true_positive' : 'false_positive',
      score,
      judgedAt: row.occurredAt.toISOString(),
      judgedBy: row.judgedBy ?? null,
      outdated: score !== null
        && classifyUserRiskSeverity(score, thresholds) !== classifyUserRiskSeverity(now, thresholds)
    });
  }
  return judgements;
}

export async function listUserRiskEvents(filter: UserRiskEventFilter): Promise<{
  total: number;
  rows: Array<{
    id: string;
    orgId: string;
    userId: string;
    userName: string;
    userEmail: string;
    eventType: string;
    severity: string | null;
    scoreImpact: number;
    description: string;
    details: Record<string, unknown> | null;
    occurredAt: string;
  }>;
}> {
  const conditions: SQL[] = [];
  if (filter.orgId) {
    conditions.push(eq(userRiskEvents.orgId, filter.orgId));
  } else if (filter.orgIds && filter.orgIds.length > 0) {
    conditions.push(inArray(userRiskEvents.orgId, filter.orgIds));
  }
  if (filter.userId) conditions.push(eq(userRiskEvents.userId, filter.userId));
  if (filter.eventType) conditions.push(eq(userRiskEvents.eventType, filter.eventType));
  if (filter.severity) conditions.push(eq(userRiskEvents.severity, filter.severity));
  if (filter.from) conditions.push(gte(userRiskEvents.occurredAt, filter.from));
  if (filter.to) conditions.push(lte(userRiskEvents.occurredAt, filter.to));
  conditions.push(userRiskSiteCeiling(
    userRiskEvents.orgId,
    userRiskEvents.userId,
    filter.siteIds,
  ));

  const whereClause = conditions.length > 0 ? and(...conditions) : undefined;
  const limit = Math.min(Math.max(1, filter.limit ?? 50), 500);
  const offset = Math.max(0, filter.offset ?? 0);

  const [count, rows] = await Promise.all([
    db
      .select({ count: sql<number>`count(*)::int` })
      .from(userRiskEvents)
      .where(whereClause)
      .then((result) => result[0]?.count ?? 0),
    db
      .select({
        id: userRiskEvents.id,
        orgId: userRiskEvents.orgId,
        userId: userRiskEvents.userId,
        userName: users.name,
        userEmail: users.email,
        eventType: userRiskEvents.eventType,
        severity: userRiskEvents.severity,
        scoreImpact: userRiskEvents.scoreImpact,
        description: userRiskEvents.description,
        details: userRiskEvents.details,
        occurredAt: userRiskEvents.occurredAt
      })
      .from(userRiskEvents)
      .innerJoin(users, eq(userRiskEvents.userId, users.id))
      .where(whereClause)
      .orderBy(desc(userRiskEvents.occurredAt), desc(userRiskEvents.id))
      .limit(limit)
      .offset(offset)
  ]);

  return {
    total: Number(count),
    rows: rows.map((row) => ({
      id: row.id,
      orgId: row.orgId,
      userId: row.userId,
      userName: row.userName,
      userEmail: row.userEmail,
      eventType: row.eventType,
      severity: row.severity,
      scoreImpact: row.scoreImpact,
      description: row.description,
      details: (row.details as Record<string, unknown> | null) ?? null,
      occurredAt: row.occurredAt.toISOString()
    }))
  };
}

function roundMetric(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 1000) / 1000;
}

/**
 * Judgements by outcome, one for each organization, person and level of the
 * judged score: a changed judgement counts by its newest answer. The levels are
 * those of the organization's thresholds of now, as in
 * {@link readLatestUserRiskJudgements}. Judgements without a score have no level
 * and count together as one for a person.
 */
async function countNewestUserRiskJudgements(conditions: SQL[]): Promise<{ truePositives: number; falsePositives: number }> {
  const rows = await db
    .select({
      orgId: mlFeedbackEvents.orgId,
      userId: mlFeedbackEvents.sourceId,
      eventType: mlFeedbackEvents.eventType,
      metadata: mlFeedbackEvents.metadata,
      thresholds: userRiskPolicies.thresholds
    })
    .from(mlFeedbackEvents)
    .leftJoin(userRiskPolicies, eq(userRiskPolicies.orgId, mlFeedbackEvents.orgId))
    .where(and(...conditions, inArray(mlFeedbackEvents.eventType, USER_RISK_JUDGEMENT_TYPES)))
    .orderBy(...newestJudgementFirst());

  const counted = new Set<string>();
  let truePositives = 0;
  for (const row of rows) {
    const score = judgedScore(row.metadata);
    const level = score === null ? 'none' : classifyUserRiskSeverity(score, normalizeUserRiskThresholds(row.thresholds));
    const key = `${userRiskPersonKey(row)}:${level}`;
    if (counted.has(key)) continue;
    counted.add(key);
    if (row.eventType === 'user_risk.true_positive') truePositives += 1;
  }
  return { truePositives, falsePositives: counted.size - truePositives };
}

export async function getUserRiskEvaluation(filter: UserRiskEvaluationFilter): Promise<UserRiskEvaluation> {
  const days = Math.min(Math.max(1, filter.days ?? 30), 365);
  const since = new Date(Date.now() - days * DAY_MS);

  const feedbackConditions: SQL[] = [
    eq(mlFeedbackEvents.sourceType, 'user_risk'),
    gte(mlFeedbackEvents.occurredAt, since)
  ];
  const riskEventConditions: SQL[] = [
    gte(userRiskEvents.occurredAt, since)
  ];

  if (filter.orgId) {
    feedbackConditions.push(eq(mlFeedbackEvents.orgId, filter.orgId));
    riskEventConditions.push(eq(userRiskEvents.orgId, filter.orgId));
  } else if (filter.orgIds && filter.orgIds.length > 0) {
    feedbackConditions.push(inArray(mlFeedbackEvents.orgId, filter.orgIds));
    riskEventConditions.push(inArray(userRiskEvents.orgId, filter.orgIds));
  }
  feedbackConditions.push(userRiskSiteCeiling(
    mlFeedbackEvents.orgId,
    sql`${mlFeedbackEvents.sourceId}`,
    filter.siteIds,
  ));
  riskEventConditions.push(userRiskSiteCeiling(
    userRiskEvents.orgId,
    userRiskEvents.userId,
    filter.siteIds,
  ));

  const [{ truePositives, falsePositives }, trainingRows, signalRows] = await Promise.all([
    countNewestUserRiskJudgements(feedbackConditions),
    db
      .select({
        eventType: mlFeedbackEvents.eventType,
        count: sql<number>`count(*)::int`
      })
      .from(mlFeedbackEvents)
      .where(and(...feedbackConditions, inArray(mlFeedbackEvents.eventType, ['training.assigned', 'training.completed'])))
      .groupBy(mlFeedbackEvents.eventType),
    db
      .select({
        userId: userRiskEvents.userId,
        count: sql<number>`count(*)::int`
      })
      .from(userRiskEvents)
      .where(and(...riskEventConditions))
      .groupBy(userRiskEvents.userId)
  ]);

  const countByEventType = new Map(trainingRows.map((row) => [row.eventType, Number(row.count) || 0]));
  const trainingAssigned = countByEventType.get('training.assigned') ?? 0;
  const trainingCompleted = countByEventType.get('training.completed') ?? 0;
  const totalLabels = truePositives + falsePositives;
  const riskSignals = signalRows.reduce((sum, row) => sum + (Number(row.count) || 0), 0);
  const usersWithRiskSignals = signalRows.length;
  const repeatSignalUsers = signalRows.filter((row) => (Number(row.count) || 0) > 1).length;

  return {
    windowDays: days,
    totalLabels,
    truePositives,
    falsePositives,
    precision: totalLabels > 0 ? roundMetric(truePositives / totalLabels) : null,
    trainingAssigned,
    trainingCompleted,
    trainingCompletionRate: trainingAssigned > 0 ? roundMetric(trainingCompleted / trainingAssigned) : null,
    riskSignals,
    usersWithRiskSignals,
    repeatSignalUsers,
    repeatSignalRate: usersWithRiskSignals > 0 ? roundMetric(repeatSignalUsers / usersWithRiskSignals) : null
  };
}

type RecordTrainingInput = {
  orgId: string;
  userId: string;
  moduleId: string;
  assignedBy: string | null;
  source: string;
  reason?: string;
};

type RecordTrainingResult = {
  id: string;
  deduplicated: boolean;
  eventPublished: boolean;
};

async function recordTrainingAssignment(input: RecordTrainingInput): Promise<RecordTrainingResult> {
  const dedupCutoff = new Date(Date.now() - TRAINING_DEDUP_HOURS * 60 * 60 * 1000);
  const [existing] = await db
    .select({ id: userRiskEvents.id })
    .from(userRiskEvents)
    .where(
      and(
        eq(userRiskEvents.orgId, input.orgId),
        eq(userRiskEvents.userId, input.userId),
        eq(userRiskEvents.eventType, 'training_assigned'),
        gte(userRiskEvents.occurredAt, dedupCutoff),
        sql`${userRiskEvents.details}->>'moduleId' = ${input.moduleId}`
      )
    )
    .orderBy(desc(userRiskEvents.occurredAt))
    .limit(1);

  if (existing) {
    return {
      id: existing.id,
      deduplicated: true,
      eventPublished: false
    };
  }

  const now = new Date();
  const description = input.reason
    ? `Security training assigned: ${input.reason}`
    : 'Security training assigned';

  const [eventRow] = await db
    .insert(userRiskEvents)
    .values({
      orgId: input.orgId,
      userId: input.userId,
      eventType: 'training_assigned',
      severity: 'low',
      scoreImpact: -5,
      description,
      details: {
        moduleId: input.moduleId,
        source: input.source,
        assignedBy: input.assignedBy
      },
      occurredAt: now
    })
    .returning({ id: userRiskEvents.id });

  let eventPublished = false;
  try {
    await publishEvent(
      TRAINING_ASSIGNED_EVENT_TYPE,
      input.orgId,
      {
        userId: input.userId,
        moduleId: input.moduleId,
        assignedBy: input.assignedBy,
        assignedAt: now.toISOString(),
        source: input.source
      },
      input.source
    );
    eventPublished = true;
  } catch (error) {
    console.error(`[UserRisk] Failed to publish ${TRAINING_ASSIGNED_EVENT_TYPE} for user ${input.userId}:`, error);
  }

  if (input.assignedBy === null) {
    try {
      await emitSystemMlFeedbackEvent({
        orgId: input.orgId,
        sourceType: 'user_risk',
        sourceId: input.userId,
        eventType: 'training.assigned',
        outcome: 'assigned',
        actorUserId: null,
        occurredAt: now,
        metadata: {
          source: input.source,
          assignmentEventId: eventRow?.id ?? null,
          moduleId: input.moduleId,
          reason: input.reason ?? null,
          autoAssigned: true
        }
      });
    } catch (error) {
      console.error(`[UserRisk] Failed to emit training.assigned feedback for user ${input.userId}:`, error);
    }
  }

  return {
    id: eventRow?.id ?? '',
    deduplicated: false,
    eventPublished
  };
}

/** The user is not an active member of the org, so no user-risk record may name them. */
export class UserRiskSubjectNotMemberError extends Error {
  constructor() {
    super('User is not part of this organization');
    this.name = 'UserRiskSubjectNotMemberError';
  }
}

export async function assignSecurityTraining(input: {
  orgId: string;
  userId: string;
  moduleId?: string;
  reason?: string;
  assignedBy: string;
}): Promise<{ assignmentEventId: string; moduleId: string; deduplicated: boolean; eventPublished: boolean }> {
  // The same membership rule as scoring: an active member of the org.
  const [membership] = await fetchOrgUsers(input.orgId, [input.userId]);

  if (!membership) {
    throw new UserRiskSubjectNotMemberError();
  }

  const moduleId = input.moduleId?.trim() || DEFAULT_USER_RISK_INTERVENTIONS.trainingModuleId || 'security-awareness-baseline';
  const assignment = await recordTrainingAssignment({
    orgId: input.orgId,
    userId: input.userId,
    moduleId,
    assignedBy: input.assignedBy,
    source: 'user-risk-api',
    reason: input.reason
  });

  return {
    assignmentEventId: assignment.id,
    moduleId,
    deduplicated: assignment.deduplicated,
    eventPublished: assignment.eventPublished
  };
}

export async function publishUserRiskScoreEvents(input: {
  orgId: string;
  changedUsers: UserRiskRecomputeResult['changedUsers'];
  thresholds: UserRiskPolicyThresholds;
  interventions: UserRiskPolicyInterventions;
}): Promise<{ publishedHigh: number; publishedSpikes: number; failed: number }> {
  let publishedHigh = 0;
  let publishedSpikes = 0;
  let failed = 0;

  for (const user of input.changedUsers) {
    if (user.crossedHighThreshold && input.interventions.notifyOnHighRisk !== false) {
      try {
        await publishEvent(
          HIGH_EVENT_TYPE,
          input.orgId,
          {
            userId: user.userId,
            score: user.score,
            previousScore: user.previousScore,
            delta: user.delta,
            threshold: input.thresholds.high ?? DEFAULT_USER_RISK_THRESHOLDS.high
          },
          'user-risk-jobs'
        );
        publishedHigh++;
      } catch (error) {
        failed++;
        console.error(`[UserRiskJobs] Failed to publish ${HIGH_EVENT_TYPE} for user ${user.userId}:`, error);
      }
    }

    if (user.spiked && input.interventions.notifyOnRiskSpike !== false) {
      try {
        await publishEvent(
          SPIKE_EVENT_TYPE,
          input.orgId,
          {
            userId: user.userId,
            score: user.score,
            previousScore: user.previousScore,
            delta: user.delta,
            threshold: input.thresholds.spikeDelta ?? DEFAULT_USER_RISK_THRESHOLDS.spikeDelta
          },
          'user-risk-jobs'
        );
        publishedSpikes++;
      } catch (error) {
        failed++;
        console.error(`[UserRiskJobs] Failed to publish ${SPIKE_EVENT_TYPE} for user ${user.userId}:`, error);
      }
    }
  }

  return {
    publishedHigh,
    publishedSpikes,
    failed
  };
}

/**
 * Record one user-risk signal event, but only for a user the risk score is
 * computed for: an active member of the event's org, read through
 * `fetchOrgUsers`, the helper scoring uses, so the two cannot disagree. Any
 * other user (partner staff who are not org members included: their events
 * would be stored and never scored) is refused and nothing is written:
 * returns null.
 *
 * The check and the insert are two statements. A membership removed between
 * them records one event, which scoring then ignores for the same reason.
 */
export async function appendUserRiskSignalEvent(input: {
  orgId: string;
  userId: string;
  eventType: string;
  severity?: 'low' | 'medium' | 'high' | 'critical';
  scoreImpact?: number;
  description: string;
  details?: Record<string, unknown>;
  occurredAt?: Date;
}): Promise<string | null> {
  const [member] = await fetchOrgUsers(input.orgId, [input.userId]);
  if (!member) return null;

  const [row] = await db
    .insert(userRiskEvents)
    .values({
      orgId: input.orgId,
      userId: input.userId,
      eventType: input.eventType,
      severity: input.severity ?? null,
      scoreImpact: input.scoreImpact ?? 0,
      description: input.description,
      details: input.details ?? null,
      occurredAt: input.occurredAt ?? new Date()
    })
    .returning({ id: userRiskEvents.id });

  return row?.id ?? null;
}

export async function getUserRiskOrgMembership(userId: string, orgId: string, siteIds?: string[]): Promise<boolean> {
  const [membership] = await db
    .select({ id: organizationUsers.id })
    .from(organizationUsers)
    .where(
      and(
        eq(organizationUsers.userId, userId),
        eq(organizationUsers.orgId, orgId),
        userRiskMembershipVisible(organizationUsers.orgId, organizationUsers.userId, siteIds)
      )
    )
    .limit(1);
  return !!membership;
}

export async function listActiveDeviceSessionsForUserInOrg(input: {
  orgId: string;
  userEmail: string;
}): Promise<{ activeSessions: number; idleSessions: number }> {
  const usernameCandidates = Array.from(normalizeIdentityValue(input.userEmail));
  if (usernameCandidates.length === 0) {
    return { activeSessions: 0, idleSessions: 0 };
  }

  const rows = await db
    .select({
      activityState: deviceSessions.activityState
    })
    .from(deviceSessions)
    .where(
      and(
        eq(deviceSessions.orgId, input.orgId),
        eq(deviceSessions.isActive, true),
        inArray(deviceSessions.username, usernameCandidates)
      )
    );

  return {
    activeSessions: rows.length,
    idleSessions: rows.filter((row) => row.activityState === 'idle' || row.activityState === 'away').length
  };
}

export const userRiskScoringInternals = {
  recordTrainingAssignment,
  userRiskMembershipVisible,
  userRiskSiteCeiling
};
