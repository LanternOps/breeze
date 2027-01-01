import type { AlertSubject } from '@breeze/shared';
import { enrichAlertSubjects } from '../../services/alertSubject';
import { isDeviceOwned } from '../../services/alertOwner';
import { Hono, type Context } from 'hono';
import { zValidator } from '../../lib/validation';
import { z } from 'zod';
import { and, desc, eq, gte, inArray, or, sql, type AnyColumn, type SQL } from 'drizzle-orm';

import { db, withDbTransaction } from '../../db';
import { alertCorrelationGroups, alertCorrelationMembers, alertCorrelations, alerts, devices, mlFeedbackEvents } from '../../db/schema';
import { requirePermission, requireScope, type AuthContext as FullAuthContext } from '../../middleware/auth';
import { writeRouteAudit } from '../../services/auditEvents';
import { latestVerdictForGroup, projectAlertAiVerdictSummary } from '../../services/aiAgents/alertVerdicts';
import { RESOLVABLE_ALERT_STATUSES } from '../../services/alertService';
import { buildAlertCorrelationRca } from '../../services/alertCorrelationRca';
import { canReadSensitiveEventLogCategory } from '../../services/eventLogSensitivity';
import { publishEvent } from '../../services/eventBus';
import { captureException } from '../../services/sentry';
import { emitAlertStateFeedback, emitCorrelationFeedback, emitRcaFeedback } from '../../services/mlFeedbackEmitters';
import { shouldProduceMlOutput } from '../../services/mlFeatureFlags';
import { PERMISSIONS } from '../../services/permissions';
import { alertInSiteScope, filterAlertsBySiteScope } from '../tickets/siteScope';
import { normalizeSiteAllowlist } from '../../services/siteAllowlist';
import { resolveSiteAllowedDeviceIds } from '../../services/aiToolsSiteScope';

export const alertCorrelationRoutes = new Hono();

const alertIdParamSchema = z.object({ alertId: z.string().uuid() });
export const groupIdParamSchema = z.object({ groupId: z.string().uuid() });
export const evaluationQuerySchema = z.object({
  labelWindowDays: z.coerce.number().int().min(1).max(365).default(90),
});
export const explainGroupSchema = z.object({
  windowHours: z.number().int().min(1).max(24).optional(),
  maxEvidenceItems: z.number().int().min(5).max(100).optional(),
}).optional().default({});
export const rcaFeedbackSchema = z.object({
  eventType: z.enum(['rca.helpful', 'rca.not_helpful', 'rca.edited', 'rca.used_in_ticket']),
  outcome: z.enum(['helpful', 'not_helpful', 'edited', 'used_in_ticket']),
  metadata: z.record(z.string(), z.unknown()).optional().default({}),
}).superRefine((value, ctx) => {
  const expectedOutcome = value.eventType.replace('rca.', '') as typeof value.outcome;
  if (value.outcome !== expectedOutcome) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'outcome must match eventType',
      path: ['outcome'],
    });
  }
});
export const correlationFeedbackSchema = z.object({
  eventType: z.enum(['correlation.split', 'correlation.merged', 'correlation.dismissed']),
  outcome: z.enum(['split', 'merged', 'dismissed']),
  alertIds: z.array(z.string().uuid()).max(100).optional().default([]),
  targetGroupId: z.string().uuid().optional(),
  note: z.string().trim().max(1000).optional(),
  metadata: z.record(z.string(), z.unknown()).optional().default({}),
}).superRefine((value, ctx) => {
  const expectedOutcome = value.eventType.replace('correlation.', '') as typeof value.outcome;
  if (value.outcome !== expectedOutcome) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'outcome must match eventType',
      path: ['outcome'],
    });
  }
  if (value.eventType === 'correlation.merged' && !value.targetGroupId) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'targetGroupId is required for merge feedback',
      path: ['targetGroupId'],
    });
  }
});

async function parseOptionalExplainBody(c: Context) {
  const contentType = c.req.header('content-type') ?? '';
  if (!contentType.toLowerCase().includes('application/json')) {
    return {};
  }

  try {
    return await c.req.json();
  } catch {
    return {};
  }
}

const requireAlertRead = requirePermission(PERMISSIONS.ALERTS_READ.resource, PERMISSIONS.ALERTS_READ.action);
const requireAlertWrite = requirePermission(PERMISSIONS.ALERTS_WRITE.resource, PERMISSIONS.ALERTS_WRITE.action);
const requireAlertAcknowledge = requirePermission(PERMISSIONS.ALERTS_ACKNOWLEDGE.resource, PERMISSIONS.ALERTS_ACKNOWLEDGE.action);

export type AuthContext = {
  scope: 'organization' | 'partner' | 'system';
  orgId?: string | null;
  accessibleOrgIds?: string[] | null;
  user: { id: string };
  canAccessOrg: (orgId: string) => boolean;
  // Site-axis allowlist (sub-org restriction). Undefined = unrestricted. RLS
  // does NOT enforce this axis, so every alert read/mutation below narrows by it.
  allowedSiteIds?: string[];
};

export type AlertRow = typeof alerts.$inferSelect;
export type AlertWithDeviceHostname = AlertRow & { deviceHostname: string | null } & Partial<AlertSubject>;
export type CorrelationRow = typeof alertCorrelations.$inferSelect;
export type CorrelationGroupRow = typeof alertCorrelationGroups.$inferSelect;

function orgConditionsForAuth(auth: AuthContext): SQL[] | null {
  if (auth.scope === 'organization') {
    return auth.orgId ? [eq(alerts.orgId, auth.orgId)] : null;
  }

  if (auth.scope === 'partner') {
    const orgIds = auth.accessibleOrgIds ?? [];
    return orgIds.length > 0 ? [inArray(alerts.orgId, orgIds)] : null;
  }

  return [];
}

function groupOrgConditionsForAuth(auth: AuthContext): SQL[] | null {
  if (auth.scope === 'organization') {
    return auth.orgId ? [eq(alertCorrelationGroups.orgId, auth.orgId)] : null;
  }

  if (auth.scope === 'partner') {
    const orgIds = auth.accessibleOrgIds ?? [];
    return orgIds.length > 0 ? [inArray(alertCorrelationGroups.orgId, orgIds)] : null;
  }

  return [];
}

function feedbackOrgConditionsForAuth(auth: AuthContext): SQL[] | null {
  if (auth.scope === 'organization') {
    return auth.orgId ? [eq(mlFeedbackEvents.orgId, auth.orgId)] : null;
  }

  if (auth.scope === 'partner') {
    const orgIds = auth.accessibleOrgIds ?? [];
    return orgIds.length > 0 ? [inArray(mlFeedbackEvents.orgId, orgIds)] : null;
  }

  return [];
}

export async function getAccessibleAlert(alertId: string, auth: AuthContext): Promise<AlertRow | null> {
  const [alert] = await db
    .select()
    .from(alerts)
    .where(eq(alerts.id, alertId))
    .limit(1);

  if (!alert || !auth.canAccessOrg(alert.orgId)) {
    return null;
  }

  // Site axis: a site-restricted caller must not see/act on an alert outside
  // their allowed sites. Out-of-site → not found (no oracle), matching the
  // alerts.ts by-id paths. A site-owned topology alert follows its topology
  // site (M3-D6); org-level alerts require unrestricted access.
  if (!(await alertInSiteScope(auth, alert))) {
    return null;
  }

  return alert;
}

/** Binds the whole list as one parameter; `inArray` binds one per id and the driver allows 65,533. */
const idIn = (column: AnyColumn, ids: string[]): SQL => sql`${column} = ANY(${sql.param(ids)}::uuid[])`;

/** The caller's alerts that take part in a correlation link; an alert without one cannot form a group. */
async function listAccessibleLinkedAlerts(auth: AuthContext): Promise<AlertRow[]> {
  const orgConditions = orgConditionsForAuth(auth);
  if (orgConditions === null) {
    return [];
  }
  const links = await db
    .select({ parentAlertId: alertCorrelations.parentAlertId, childAlertId: alertCorrelations.childAlertId })
    .from(alertCorrelations)
    .innerJoin(alerts, eq(alerts.id, alertCorrelations.parentAlertId))
    .where(and(...orgConditions));
  const linkedIds = [...new Set(links.flatMap((link) => [link.parentAlertId, link.childAlertId]))];
  if (linkedIds.length === 0) {
    return [];
  }
  // The org condition is repeated: a link's child is not covered by the join above.
  const rows = await db.select().from(alerts).where(and(...orgConditions, idIn(alerts.id, linkedIds)));
  // Site axis (RLS does NOT enforce it): drop alerts on out-of-site devices so
  // correlation grouping/listing/evaluation never expose another site's alerts.
  return filterAlertsBySiteScope(auth, rows);
}

function alertDisplayDevice(alert: AlertRow & { deviceHostname?: string | null }) {
  return alert.deviceHostname ?? alert.deviceId;
}

function toGroupAlert(alert: AlertWithDeviceHostname) {
  return {
    id: alert.id,
    title: alert.title,
    severity: alert.severity,
    status: alert.status,
    device: alertDisplayDevice(alert),
    deviceId: alert.deviceId,
    ownerKind: alert.ownerKind,
    ownerRef: alert.ownerRef,
    topologySiteId: alert.topologySiteId,
    owner: alert.owner,
    ownerLabel: alert.ownerLabel,
    subjectName: alert.subjectName,
    triggeredAt: alert.triggeredAt,
  };
}

export type GroupAlert = ReturnType<typeof toGroupAlert>;

export interface CorrelationGroupForUi {
  id: string;
  // Phase 2 wave P2-1 (alert verdicts), Task 14 — needed by the `:groupId`
  // detail handler to call `latestVerdictForGroup(orgId, id)`. Additive on
  // the shared list mapping (also reaches `GET /correlations`'s per-group
  // rows, harmlessly — no extra query, `orgId` was already loaded off the
  // raw `alert_correlation_groups` row this maps from).
  orgId: string;
  rootCause: GroupAlert | null;
  relatedCount: number;
  alerts: GroupAlert[];
  correlationScore: number;
  correlationLinks: CorrelationRow[];
  createdAt: Date;
  noiseReductionPercent?: number;
  status?: string;
  memberCount?: number;
  firstSeenAt?: Date;
  lastSeenAt?: Date;
  metadata?: unknown;
}

function correlationTypeForUi(link: CorrelationRow): 'causal' | 'symptom' | 'duplicate' {
  if (link.correlationType.includes('duplicate')) return 'duplicate';
  if (link.correlationType.includes('causal')) return 'causal';
  return 'symptom';
}

export async function buildCorrelationGroups(auth: AuthContext): Promise<CorrelationGroupForUi[]> {
  const orgAlerts = await listAccessibleLinkedAlerts(auth);
  const orgAlertIds = orgAlerts.map((alert) => alert.id);
  if (orgAlertIds.length === 0) {
    return [];
  }

  const deviceRows = await db
    .select({ id: devices.id, hostname: devices.hostname })
    .from(devices)
    .where(and(
      inArray(devices.id, [...new Set(orgAlerts.flatMap((alert) => isDeviceOwned(alert) ? [alert.deviceId] : []))]),
      inArray(devices.orgId, [...new Set(orgAlerts.map(alert => alert.orgId))]),
    ));
  const deviceNames = new Map(deviceRows.map((device) => [device.id, device.hostname]));
  const alertsWithSubjects: AlertWithDeviceHostname[] = await enrichAlertSubjects(orgAlerts.map((alert) => ({
    ...alert, deviceHostname: isDeviceOwned(alert) ? deviceNames.get(alert.deviceId) ?? null : null,
  })));
  const alertMap = new Map(alertsWithSubjects.map(alert => [alert.id, alert]));

  const scopedCorrelations = await db
    .select()
    .from(alertCorrelations)
    .where(
      and(
        idIn(alertCorrelations.parentAlertId, orgAlertIds),
        idIn(alertCorrelations.childAlertId, orgAlertIds)
      )
    )
    .orderBy(desc(alertCorrelations.createdAt));

  const parent = new Map<string, string>();
  const find = (id: string): string => {
    if (!parent.has(id)) parent.set(id, id);
    if (parent.get(id) !== id) parent.set(id, find(parent.get(id)!));
    return parent.get(id)!;
  };
  const union = (a: string, b: string) => {
    parent.set(find(a), find(b));
  };

  for (const correlation of scopedCorrelations) {
    union(correlation.parentAlertId, correlation.childAlertId);
  }

  const groupMap = new Map<string, string[]>();
  for (const correlation of scopedCorrelations) {
    const root = find(correlation.parentAlertId);
    const alertIds = groupMap.get(root) ?? [];
    if (!alertIds.includes(correlation.parentAlertId)) alertIds.push(correlation.parentAlertId);
    if (!alertIds.includes(correlation.childAlertId)) alertIds.push(correlation.childAlertId);
    groupMap.set(root, alertIds);
  }

  return [...groupMap.entries()].map(([rootId, alertIds]): CorrelationGroupForUi | null => {
    const groupAlerts = alertIds
      .map((id) => alertMap.get(id))
      .filter((alert): alert is AlertWithDeviceHostname => Boolean(alert))
      .sort((a, b) => b.triggeredAt.getTime() - a.triggeredAt.getTime());
    const groupCorrelations = scopedCorrelations.filter(
      (correlation) => alertIds.includes(correlation.parentAlertId) || alertIds.includes(correlation.childAlertId)
    );
    const rootCause = groupAlerts[0] ?? alertMap.get(rootId);
    // #4448 — fail closed rather than fill `orgId` with a placeholder. This
    // builder's output is serialised verbatim by `GET /correlations` and
    // matched on by the ack/resolve fallbacks below, so an `orgId: ''` group
    // would publish an empty string in a tenancy-bearing field where every
    // consumer reads it as "org unknown". It used to be filled with exactly
    // that and kept out of the response only by the `rootCause !== null`
    // filter that followed the map — a guard coupled to a DIFFERENT field and
    // pinned to nothing. A group whose root cause cannot be resolved has no
    // tenant to report, so it is dropped here, where the org is decided.
    if (!rootCause) return null;
    const avgConfidence = groupCorrelations.length > 0
      ? groupCorrelations.reduce((sum, correlation) => sum + Number(correlation.confidence ?? 0), 0) / groupCorrelations.length
      : 0;

    return {
      id: rootId,
      orgId: rootCause.orgId,
      rootCause: toGroupAlert(rootCause),
      relatedCount: Math.max(groupAlerts.length - 1, 0),
      alerts: groupAlerts.map(toGroupAlert),
      correlationScore: Math.round(avgConfidence * 100) / 100,
      correlationLinks: groupCorrelations,
      createdAt: groupCorrelations[0]?.createdAt ?? new Date(),
    };
  }).filter((group): group is CorrelationGroupForUi => group !== null);
}

export async function getAccessiblePersistedGroup(groupId: string, auth: AuthContext): Promise<CorrelationGroupRow | null> {
  const groupOrgConditions = groupOrgConditionsForAuth(auth);
  if (groupOrgConditions === null) {
    return null;
  }

  const where = and(
    eq(alertCorrelationGroups.id, groupId),
    ...(groupOrgConditions.length > 0 ? groupOrgConditions : [])
  );

  const [group] = await db
    .select()
    .from(alertCorrelationGroups)
    .where(where)
    .limit(1);

  return group ?? null;
}

export async function buildPersistedCorrelationGroups(auth: AuthContext, groupId?: string): Promise<CorrelationGroupForUi[]> {
  const groupOrgConditions = groupOrgConditionsForAuth(auth);
  if (groupOrgConditions === null) {
    return [];
  }

  const groupsWhere = and(
    ...(groupId ? [eq(alertCorrelationGroups.id, groupId)] : []),
    ...(groupOrgConditions.length > 0 ? groupOrgConditions : [])
  );

  const persistedGroups = await db
    .select()
    .from(alertCorrelationGroups)
    .where(groupsWhere)
    .orderBy(desc(alertCorrelationGroups.lastSeenAt))
    .limit(groupId ? 1 : 50);

  if (persistedGroups.length === 0) {
    return [];
  }

  const groupIds = persistedGroups.map((group) => group.id);
  const members = await db
    .select()
    .from(alertCorrelationMembers)
    .where(inArray(alertCorrelationMembers.groupId, groupIds));

  const alertIds = [...new Set(members.map((member) => member.alertId))];
  const memberAlertsRaw = alertIds.length > 0
    ? await db.select().from(alerts).where(inArray(alerts.id, alertIds))
    : [];
  // Site axis: hide member alerts on out-of-site devices from a restricted caller.
  const memberAlerts = await filterAlertsBySiteScope(auth, memberAlertsRaw);

  const deviceIds = [...new Set(memberAlerts.flatMap((alert) => isDeviceOwned(alert) ? [alert.deviceId] : []))];
  const deviceRows = deviceIds.length > 0
    ? await db.select({ id: devices.id, hostname: devices.hostname }).from(devices).where(inArray(devices.id, deviceIds))
    : [];
  const deviceNames = new Map(deviceRows.map((device) => [device.id, device.hostname]));
  const alertsWithSubjects: AlertWithDeviceHostname[] = await enrichAlertSubjects(memberAlerts.map(alert => ({
    ...alert, deviceHostname: isDeviceOwned(alert) ? deviceNames.get(alert.deviceId) ?? null : null,
  })));
  const alertById = new Map(alertsWithSubjects.map(alert => [alert.id, alert]));

  return persistedGroups.map((group) => {
    const groupMembers = members
      .filter((member) => member.groupId === group.id)
      .sort((a, b) => {
        if (a.role === b.role) return a.createdAt.getTime() - b.createdAt.getTime();
        return a.role === 'root' ? -1 : 1;
      });
    const groupAlerts = groupMembers
      .map((member) => alertById.get(member.alertId))
      .filter((alert): alert is AlertWithDeviceHostname => Boolean(alert))
      .sort((a, b) => b.triggeredAt.getTime() - a.triggeredAt.getTime());
    const rootCause =
      (group.rootAlertId ? groupAlerts.find((alert) => alert.id === group.rootAlertId) : undefined) ??
      groupAlerts[0] ??
      null;

    return {
      id: group.id,
      orgId: group.orgId,
      rootCause: rootCause ? toGroupAlert(rootCause) : null,
      relatedCount: Math.max(groupAlerts.length - 1, 0),
      alerts: groupAlerts.map(toGroupAlert),
      correlationScore: Number(group.score ?? 0),
      noiseReductionPercent: group.noiseReductionPercent,
      status: group.status,
      memberCount: group.memberCount,
      firstSeenAt: group.firstSeenAt,
      lastSeenAt: group.lastSeenAt,
      metadata: group.metadata ?? {},
      correlationLinks: [],
      createdAt: group.createdAt,
    };
  }).filter((group) => group.rootCause !== null);
}

function roundMetric(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(value * 1000) / 1000;
}

export function rcaFeedbackDedupeKey(
  eventType: z.infer<typeof rcaFeedbackSchema>['eventType'],
  metadata: Record<string, unknown>,
): string | undefined {
  if (eventType !== 'rca.edited') return eventType;
  return typeof metadata.editId === 'string' ? `edit:${metadata.editId}` : undefined;
}

export function correlationFeedbackDedupeKey(body: z.infer<typeof correlationFeedbackSchema>): string {
  if (body.eventType === 'correlation.dismissed') return 'correction:dismissed';
  if (body.eventType === 'correlation.merged') return `merge:${body.targetGroupId}`;
  const alertIds = [...body.alertIds].sort();
  return alertIds.length > 0 ? `split:${alertIds.join(',')}` : 'split';
}

async function getCorrelationFeedbackCounts(auth: AuthContext, since: Date) {
  const feedbackOrgConditions = feedbackOrgConditionsForAuth(auth);
  if (feedbackOrgConditions === null) {
    return {
      accepted: 0,
      split: 0,
      merged: 0,
      dismissed: 0,
      totalCorrections: 0,
    };
  }

  const rows = await db
    .select({ eventType: mlFeedbackEvents.eventType })
    .from(mlFeedbackEvents)
    .where(and(
      eq(mlFeedbackEvents.sourceType, 'correlation'),
      gte(mlFeedbackEvents.occurredAt, since),
      ...(feedbackOrgConditions.length > 0 ? feedbackOrgConditions : [])
    ));

  const counts = {
    accepted: 0,
    split: 0,
    merged: 0,
    dismissed: 0,
  };
  for (const row of rows) {
    if (row.eventType === 'correlation.accepted') counts.accepted += 1;
    else if (row.eventType === 'correlation.split') counts.split += 1;
    else if (row.eventType === 'correlation.merged') counts.merged += 1;
    else if (row.eventType === 'correlation.dismissed') counts.dismissed += 1;
  }

  return {
    ...counts,
    totalCorrections: counts.split + counts.merged + counts.dismissed,
  };
}

async function getRcaFeedbackCounts(auth: AuthContext, since: Date) {
  const feedbackOrgConditions = feedbackOrgConditionsForAuth(auth);
  if (feedbackOrgConditions === null) {
    return {
      helpful: 0,
      notHelpful: 0,
      edited: 0,
      usedInTicket: 0,
      total: 0,
    };
  }

  const rows = await db
    .select({ eventType: mlFeedbackEvents.eventType })
    .from(mlFeedbackEvents)
    .where(and(
      eq(mlFeedbackEvents.sourceType, 'rca'),
      gte(mlFeedbackEvents.occurredAt, since),
      ...(feedbackOrgConditions.length > 0 ? feedbackOrgConditions : [])
    ));

  const counts = {
    helpful: 0,
    notHelpful: 0,
    edited: 0,
    usedInTicket: 0,
  };
  for (const row of rows) {
    if (row.eventType === 'rca.helpful') counts.helpful += 1;
    else if (row.eventType === 'rca.not_helpful') counts.notHelpful += 1;
    else if (row.eventType === 'rca.edited') counts.edited += 1;
    else if (row.eventType === 'rca.used_in_ticket') counts.usedInTicket += 1;
  }

  return {
    ...counts,
    total: counts.helpful + counts.notHelpful + counts.edited + counts.usedInTicket,
  };
}

export async function buildCorrelationEvaluation(auth: AuthContext, labelWindowDays: number) {
  const persistedGroups = await buildPersistedCorrelationGroups(auth);
  const groups = persistedGroups.length > 0 ? persistedGroups : await buildCorrelationGroups(auth);
  const groupedAlertIds = new Set<string>();
  let estimatedSuppressedAlerts = 0;
  let scoreTotal = 0;
  let scoredGroups = 0;
  let noiseReductionTotal = 0;
  let noiseReductionGroups = 0;

  for (const group of groups) {
    for (const alert of group.alerts) {
      groupedAlertIds.add(alert.id);
    }
    estimatedSuppressedAlerts += Math.max(group.alerts.length - 1, 0);
    if (Number.isFinite(group.correlationScore)) {
      scoreTotal += group.correlationScore;
      scoredGroups += 1;
    }
    const noiseReduction = typeof group.noiseReductionPercent === 'number'
      ? group.noiseReductionPercent
      : group.alerts.length > 0
        ? (Math.max(group.alerts.length - 1, 0) / group.alerts.length) * 100
        : 0;
    noiseReductionTotal += noiseReduction;
    noiseReductionGroups += 1;
  }

  const totalGroupedAlerts = groupedAlertIds.size;
  const labelWindowStart = new Date(Date.now() - labelWindowDays * 24 * 60 * 60 * 1000);
  const [feedback, rcaFeedback] = await Promise.all([
    getCorrelationFeedbackCounts(auth, labelWindowStart),
    getRcaFeedbackCounts(auth, labelWindowStart),
  ]);

  return {
    labelWindowDays,
    labelWindowStart: labelWindowStart.toISOString(),
    groupsCreated: groups.length,
    totalGroupedAlerts,
    estimatedSuppressedAlerts,
    compressionRatio: totalGroupedAlerts > 0 ? roundMetric(estimatedSuppressedAlerts / totalGroupedAlerts) : 0,
    averageCorrelationScore: scoredGroups > 0 ? roundMetric(scoreTotal / scoredGroups) : 0,
    averageNoiseReductionPercent: noiseReductionGroups > 0 ? roundMetric(noiseReductionTotal / noiseReductionGroups) : 0,
    feedback,
    rcaFeedback,
  };
}

export async function getPersistedGroupAlerts(groupId: string, auth: AuthContext): Promise<AlertRow[] | null> {
  const group = await getAccessiblePersistedGroup(groupId, auth);
  if (!group) return null;

  const members = await db
    .select()
    .from(alertCorrelationMembers)
    .where(and(eq(alertCorrelationMembers.orgId, group.orgId), eq(alertCorrelationMembers.groupId, group.id)));
  if (members.length === 0) return [];

  const alertIds = members.map((member) => member.alertId);
  const groupAlerts = await db
    .select()
    .from(alerts)
    .where(and(eq(alerts.orgId, group.orgId), inArray(alerts.id, alertIds)));
  // Site axis: a restricted caller acking/resolving a group must not mutate
  // members on out-of-site devices.
  return filterAlertsBySiteScope(auth, groupAlerts);
}

async function updatePersistedGroupStatus(
  groupId: string,
  orgId: string,
  status: 'acknowledged' | 'resolved',
): Promise<void> {
  const updated = await db
    .update(alertCorrelationGroups)
    .set({ status, updatedAt: new Date() })
    .where(and(eq(alertCorrelationGroups.id, groupId), eq(alertCorrelationGroups.orgId, orgId)))
    .returning({ id: alertCorrelationGroups.id });

  if (updated.length === 0) {
    console.warn(
      `[AlertCorrelationRoute] updatePersistedGroupStatus matched 0 rows for group ${groupId} in org ${orgId} (status=${status}); possible RLS scope mismatch or stale group.`
    );
  }
}

/**
 * Explain a shortfall between the pre-read `eligible` set and what the UPDATE
 * actually wrote — and page only for the half that is a bug.
 *
 * Before #4094 the UPDATE matched on id alone, so a shortfall had exactly one
 * plausible cause and this reported it as an RLS scope mismatch with confidence.
 * Adding the status predicate introduced a SECOND, entirely benign cause: a
 * technician or the auto-resolve sweep transitioned a member between the read and
 * the write. That is expected under load on precisely the alerts MSPs act on in
 * groups, so reporting both as one exception would have turned a high-signal
 * tenancy alarm into routine noise — the failure mode where an on-call engineer
 * dismisses the issue on sight and buries the one occurrence that is a real
 * cross-tenant write.
 *
 * So re-read the unwritten rows in the SAME request context and split them:
 *   - visible + terminal  → the CAS legitimately lost. Debug log, no exception.
 *   - not visible at all  → the row exists (we just read it) but this context
 *                           cannot see it on re-read: a tenancy bug. Page.
 *   - visible + still open→ neither explanation fits. Page; something is wrong
 *                           with the predicate itself.
 */
async function reportUnwrittenAlerts(action: 'acknowledge' | 'resolve', unwrittenIds: string[]) {
  if (unwrittenIds.length === 0) return;

  let visible: Array<{ id: string; status: string }> = [];
  try {
    // Savepoint so a failed re-read rolls back and the request transaction survives (#11203).
    visible = await withDbTransaction(async () => db
      .select({ id: alerts.id, status: alerts.status })
      .from(alerts)
      .where(inArray(alerts.id, unwrittenIds)));
  } catch (error) {
    captureException(error instanceof Error ? error : new Error(String(error)));
    return;
  }

  const statusById = new Map(visible.map((row) => [row.id, row.status]));
  const raced: string[] = [];
  const unexplained: string[] = [];

  for (const id of unwrittenIds) {
    const status = statusById.get(id);
    if (status === undefined) {
      // Invisible on re-read despite having been selected moments ago.
      unexplained.push(id);
      continue;
    }
    const terminal = action === 'acknowledge' ? status !== 'active' : status === 'resolved' || status === 'dismissed';
    (terminal ? raced : unexplained).push(id);
  }

  if (raced.length > 0) {
    console.debug(
      `[AlertCorrelationRoute] mutateAlerts ${action}: ${raced.length} member(s) lost the ` +
      `compare-and-swap to a concurrent transition; feedback suppressed for them (expected).`
    );
  }

  if (unexplained.length > 0) {
    captureException(new Error(
      `[AlertCorrelationRoute] mutateAlerts ${action} skipped ${unexplained.length} alert(s) ` +
      `that a concurrent status change does NOT explain — they are either invisible to this ` +
      `tenant context on re-read (RLS scope mismatch) or still in a mutable status. ` +
      `Suppressing feedback for them.`
    ));
  }
}

export async function mutateAlerts(alertRows: AlertRow[], action: 'acknowledge' | 'resolve', userId: string) {
  const now = new Date();
  const eligible = action === 'acknowledge'
    ? alertRows.filter((alert) => alert.status === 'active')
    : alertRows.filter((alert) => alert.status !== 'resolved' && alert.status !== 'dismissed');

  if (eligible.length === 0) {
    return { updated: 0, skipped: alertRows.length };
  }

  const alertIds = eligible.map((alert) => alert.id);
  // The `eligible` filter above reads a snapshot; the status predicate here is what
  // actually decides who transitioned each row (#4094). Filtering by id alone let a
  // group resolve re-stamp — and republish `alert.resolved` for — alerts a
  // technician or the auto-resolve sweep had already finished in between.
  const returned = await db
    .update(alerts)
    .set(action === 'acknowledge'
      ? { status: 'acknowledged', acknowledgedAt: now, acknowledgedBy: userId }
      : { status: 'resolved', resolvedAt: now, resolvedBy: userId, resolutionReason: 'manual' as const })
    .where(and(
      inArray(alerts.id, alertIds),
      action === 'acknowledge'
        ? eq(alerts.status, 'active')
        : inArray(alerts.status, [...RESOLVABLE_ALERT_STATUSES])
    ))
    .returning({ id: alerts.id });

  // Under breeze_app RLS a write that matches 0 rows throws no error. Emitting ML feedback
  // for the pre-read `eligible` set would poison correlation-acceptance training with phantom
  // acknowledgements. Only emit for alerts the UPDATE actually wrote.
  const writtenIds = new Set(returned.map((row) => row.id));
  if (writtenIds.size !== eligible.length) {
    await reportUnwrittenAlerts(
      action,
      eligible.filter((alert) => !writtenIds.has(alert.id)).map((alert) => alert.id)
    );
  }

  for (const alert of eligible) {
    if (!writtenIds.has(alert.id)) continue;

    void publishEvent(
      action === 'acknowledge' ? 'alert.acknowledged' : 'alert.resolved',
      alert.orgId,
      {
        alertId: alert.id,
        ruleId: alert.ruleId,
        deviceId: alert.deviceId,
        ...(action === 'acknowledge'
          ? { acknowledgedBy: userId }
          : { resolvedBy: userId, resolvedAt: now.toISOString(), triggeredAt: alert.triggeredAt.toISOString() }),
      },
      'alerts-correlation-route',
      { userId }
    ).catch((error) => {
      console.error(`[AlertCorrelationRoute] Failed to publish alert.${action}d event:`, error);
    });

    // Emit sequentially inside the request transaction; each emitter uses a savepoint.
    await emitAlertStateFeedback({
      orgId: alert.orgId,
      alertId: alert.id,
      eventType: action === 'acknowledge' ? 'alert.acknowledged' : 'alert.resolved',
      outcome: action === 'acknowledge' ? 'acknowledged' : 'resolved',
      actorUserId: userId,
      occurredAt: now,
      metadata: {
        source: 'alert_correlation',
        previousStatus: alert.status,
      },
    });
  }

  return { updated: writtenIds.size, skipped: alertRows.length - writtenIds.size };
}

// ── Shared operations ────────────────────────────────────────────────────
// One implementation for the REST routes below AND the AI tools
// (`get_alert_correlations`, `manage_alert_correlations`, full-control W07
// #6777). A tool that re-derived any of this would drift from the route's site
// axis, its compare-and-swap, or its feedback dedupe keys.

/** Group-or-alert ack/resolve fan-out result, as the routes return it. */
export type CorrelationMutationResult = { updated: number; skipped: number };

export type CorrelationGroupMutation = {
  result: CorrelationMutationResult;
  groupAlerts: AlertRow[];
  groupAlertIds: string[];
};

/**
 * Acknowledge or resolve every (site-visible) member of a correlation group.
 * Returns null when the group does not exist for this caller (no oracle for
 * other orgs' or out-of-site groups).
 */
export async function mutateCorrelationGroup(
  auth: AuthContext,
  groupId: string,
  action: 'acknowledge' | 'resolve',
): Promise<CorrelationGroupMutation | null> {
  const persistedGroupAlerts = await getPersistedGroupAlerts(groupId, auth);
  // A restricted caller who can see none of a persisted group's members gets the same answer as for a
  // group that does not exist, not a quiet 0/0 success (no existence oracle).
  if (persistedGroupAlerts !== null && persistedGroupAlerts.length === 0 && isSiteRestricted(auth)) return null;
  const groups = persistedGroupAlerts === null ? await buildCorrelationGroups(auth) : [];
  const group = groups.find((candidate) => candidate.id === groupId);
  if (persistedGroupAlerts === null && !group) return null;

  const groupAlertIds = persistedGroupAlerts !== null ? persistedGroupAlerts.map((alert) => alert.id) : group!.alerts.map((alert) => alert.id);
  // Defense-in-depth: persistedGroupAlerts is already site-filtered, but the
  // in-memory fallback re-fetches by id unfiltered, so re-apply the site axis
  // (RLS does NOT enforce it). No-op for in-scope ids / unrestricted callers.
  const groupAlerts = persistedGroupAlerts ?? await filterAlertsBySiteScope(auth, await db.select().from(alerts).where(inArray(alerts.id, groupAlertIds)));
  const result = await mutateAlerts(groupAlerts, action, auth.user.id);
  if (persistedGroupAlerts !== null && groupAlerts[0]) {
    await updatePersistedGroupStatus(groupId, groupAlerts[0].orgId, action === 'acknowledge' ? 'acknowledged' : 'resolved');
  }
  return { result, groupAlerts, groupAlertIds };
}

/** Best-effort group label; callers await its write attempt before returning. */
export async function emitGroupAcceptedFeedback(
  auth: Pick<AuthContext, 'user'>,
  groupId: string,
  action: 'acknowledge' | 'resolve',
  mutation: CorrelationGroupMutation,
): Promise<void> {
  const first = mutation.groupAlerts[0];
  if (!first) return;
  await emitCorrelationFeedback({
    orgId: first.orgId,
    correlationId: groupId,
    eventType: 'correlation.accepted',
    dedupeKey: action === 'acknowledge' ? 'group:acknowledge' : 'group:resolve',
    outcome: 'accepted',
    actorUserId: auth.user.id,
    metadata: {
      action: action === 'acknowledge' ? 'acknowledge_group' : 'resolve_group',
      alertIds: mutation.groupAlertIds,
      updated: mutation.result.updated,
      skipped: mutation.result.skipped,
    },
  });
}

export type RelatedAlertsMutation = { alert: AlertRow; relatedAlerts: AlertRow[]; result: CorrelationMutationResult };

/** Acknowledge an alert plus every site-visible alert correlated with it. Null when the alert is not visible. */
export async function acknowledgeAlertWithRelated(auth: AuthContext, alertId: string): Promise<RelatedAlertsMutation | null> {
  const alert = await getAccessibleAlert(alertId, auth);
  if (!alert) return null;

  const links = await db
    .select()
    .from(alertCorrelations)
    .where(or(eq(alertCorrelations.parentAlertId, alertId), eq(alertCorrelations.childAlertId, alertId)));
  const relatedIdsForMutation = links.map((link) => link.parentAlertId === alertId ? link.childAlertId : link.parentAlertId);
  const relatedAlertsRaw = relatedIdsForMutation.length > 0
    ? await db.select().from(alerts).where(and(eq(alerts.orgId, alert.orgId), inArray(alerts.id, relatedIdsForMutation)))
    : [];
  // Site axis: a restricted caller must not acknowledge related alerts on
  // out-of-site devices via the correlation fan-out.
  const relatedAlerts = await filterAlertsBySiteScope(auth, relatedAlertsRaw);
  const result = await mutateAlerts([alert, ...relatedAlerts], 'acknowledge', auth.user.id);

  await emitCorrelationFeedback({
    orgId: alert.orgId,
    correlationId: alert.id,
    eventType: 'correlation.accepted',
    dedupeKey: 'alert:acknowledge_related',
    outcome: 'accepted',
    actorUserId: auth.user.id,
    metadata: {
      action: 'acknowledge_related',
      relatedAlertIds: relatedAlerts.map((relatedAlert) => relatedAlert.id),
      updated: result.updated,
      skipped: result.skipped,
    },
  });
  return { alert, relatedAlerts, result };
}

/** A site-restricted caller (RLS does NOT enforce the site axis). */
function isSiteRestricted(auth: AuthContext): boolean {
  return normalizeSiteAllowlist(auth.allowedSiteIds) !== undefined;
}

/**
 * A group is visible to a site-restricted caller only when at least one member
 * alert is on a site they can reach. The org-only group lookup alone let a
 * site-A caller label (or probe) a site-B group by UUID (quorum QW4).
 */
async function groupHasVisibleMember(auth: AuthContext, group: CorrelationGroupRow): Promise<boolean> {
  if (!isSiteRestricted(auth)) return true;
  const visible = await getPersistedGroupAlerts(group.id, auth);
  return !!visible && visible.length > 0;
}

/** True when every id is an alert of `orgId` the (restricted) caller can see. */
async function allAlertIdsAreVisible(auth: AuthContext, orgId: string, alertIds: readonly string[]): Promise<boolean> {
  const unique = [...new Set(alertIds)];
  if (unique.length === 0) return true;
  const rows = await db.select().from(alerts).where(and(eq(alerts.orgId, orgId), inArray(alerts.id, unique)));
  const visible = await filterAlertsBySiteScope(auth, rows);
  return visible.length === unique.length;
}

/** Record a correlation-quality label. Null when the group (or a referenced alert / target group) is not visible to the caller. */
export async function recordCorrelationFeedback(
  auth: AuthContext,
  groupId: string,
  body: z.infer<typeof correlationFeedbackSchema>,
): Promise<CorrelationGroupRow | null> {
  const group = await getAccessiblePersistedGroup(groupId, auth);
  if (!group || !(await groupHasVisibleMember(auth, group))) return null;
  // Every caller may only cite alerts of THIS group's org that they can see, and merge into a visible
  // group of the same org (a label must not reference another tenant's rows).
  if (!(await allAlertIdsAreVisible(auth, group.orgId, body.alertIds))) return null;
  if (body.targetGroupId) {
    const target = await getAccessiblePersistedGroup(body.targetGroupId, auth);
    if (!target || target.orgId !== group.orgId || !(await groupHasVisibleMember(auth, target))) return null;
  }
  await emitCorrelationFeedback({
    orgId: group.orgId,
    correlationId: group.id,
    eventType: body.eventType,
    dedupeKey: correlationFeedbackDedupeKey(body),
    outcome: body.outcome,
    actorUserId: auth.user.id,
    metadata: {
      ...body.metadata,
      groupId: group.id,
      rootAlertId: group.rootAlertId,
      alertIds: body.alertIds,
      targetGroupId: body.targetGroupId ?? null,
      note: body.note ?? null,
    },
  });
  return group;
}

/** Record a root-cause-analysis label. Null when the group is not visible to the caller. */
export async function recordRcaFeedback(
  auth: AuthContext,
  groupId: string,
  body: z.infer<typeof rcaFeedbackSchema>,
): Promise<CorrelationGroupRow | null> {
  const group = await getAccessiblePersistedGroup(groupId, auth);
  if (!group || !(await groupHasVisibleMember(auth, group))) return null;
  await emitRcaFeedback({
    orgId: group.orgId,
    rcaId: group.id,
    eventType: body.eventType,
    dedupeKey: rcaFeedbackDedupeKey(body.eventType, body.metadata),
    outcome: body.outcome,
    actorUserId: auth.user.id,
    metadata: {
      ...body.metadata,
      groupId: group.id,
      rootAlertId: group.rootAlertId,
    },
  });
  return group;
}

export type ExplainGroupOutcome =
  | { status: 'not_found' }
  | { status: 'disabled' }
  | { status: 'ok'; group: CorrelationGroupRow; rca: Awaited<ReturnType<typeof buildAlertCorrelationRca>> };

/** Deterministic root-cause evidence for a group (no model call; reads alerts + event logs the caller may see). */
export async function explainCorrelationGroup(
  auth: FullAuthContext,
  groupId: string,
  body: z.infer<typeof explainGroupSchema>,
): Promise<ExplainGroupOutcome> {
  const group = await getAccessiblePersistedGroup(groupId, auth);
  // Visibility first: a feature-flag answer for a group the caller cannot see would be an existence oracle.
  if (!group || !(await groupHasVisibleMember(auth, group))) return { status: 'not_found' };
  if (!(await shouldProduceMlOutput(group.orgId, 'ml.rca.enabled'))) return { status: 'disabled' };

  const memberAlerts = await getPersistedGroupAlerts(groupId, auth);
  if (memberAlerts === null) return { status: 'not_found' };

  // Site axis (quorum QW6): an alert's visibility can follow its owning TOPOLOGY site while its device
  // has since moved elsewhere, and the evidence queries below read that device's logs. A restricted caller
  // therefore gets evidence only for alerts whose device is on a site they can reach NOW; a group with
  // nothing left is not found (no existence oracle).
  let groupAlerts = memberAlerts;
  if (isSiteRestricted(auth)) {
    const allowedDevices = await resolveSiteAllowedDeviceIds(group.orgId, auth);
    if (allowedDevices) {
      const allowed = new Set(allowedDevices);
      groupAlerts = memberAlerts.filter((alert) => isDeviceOwned(alert) && allowed.has(alert.deviceId));
    }
    if (groupAlerts.length === 0) return { status: 'not_found' };
  }

  const canReadSensitiveCategory = await canReadSensitiveEventLogCategory(auth);
  const rca = await buildAlertCorrelationRca({
    orgId: group.orgId,
    groupId: group.id,
    groupScore: group.score === null ? null : Number(group.score),
    alerts: groupAlerts,
    windowHours: body.windowHours,
    maxEvidenceItems: body.maxEvidenceItems,
    canReadSensitiveCategory,
  });
  return { status: 'ok', group, rca };
}

/** `GET /:alertId/correlations` body: the alert, its visible links, related alerts and a timeline. Null = not found. */
export async function buildAlertCorrelationView(auth: AuthContext, alertId: string) {
  const alert = await getAccessibleAlert(alertId, auth);
  if (!alert) return null;

  const links = await db
    .select()
    .from(alertCorrelations)
    .where(
      or(
        eq(alertCorrelations.parentAlertId, alertId),
        eq(alertCorrelations.childAlertId, alertId)
      )
    )
    .orderBy(desc(alertCorrelations.createdAt));

  const relatedIds = [...new Set(links.map((link) =>
    link.parentAlertId === alertId ? link.childAlertId : link.parentAlertId
  ))];
  const relatedAlertsRaw = relatedIds.length > 0
    ? await db.select().from(alerts).where(and(eq(alerts.orgId, alert.orgId), inArray(alerts.id, relatedIds)))
    : [];
  // Site axis: drop related alerts on out-of-site devices from a restricted caller.
  const relatedAlerts = await filterAlertsBySiteScope(auth, relatedAlertsRaw);
  const relatedById = new Map(relatedAlerts.map((relatedAlert) => [relatedAlert.id, relatedAlert]));

  const visibleLinks: CorrelationRow[] = [];
  const correlations = links
    .map((link) => {
      const relatedId = link.parentAlertId === alertId ? link.childAlertId : link.parentAlertId;
      const relatedAlert = relatedById.get(relatedId);
      if (!relatedAlert) return null;
      visibleLinks.push(link);
      return {
        id: link.id,
        title: relatedAlert.title,
        type: correlationTypeForUi(link),
        confidence: Number(link.confidence ?? 0),
      };
    })
    .filter((item): item is { id: string; title: string; type: 'causal' | 'symptom' | 'duplicate'; confidence: number } => Boolean(item));

  const timelineAlerts = [alert, ...relatedAlerts].sort((a, b) => a.triggeredAt.getTime() - b.triggeredAt.getTime());
  const timeline = timelineAlerts.map((timelineAlert) => ({
    id: timelineAlert.id,
    label: timelineAlert.title,
    time: timelineAlert.triggeredAt.toISOString(),
    severity: timelineAlert.severity,
  }));
  const maxConfidence = correlations.reduce((max, correlation) => Math.max(max, correlation.confidence), 0);

  return {
    alert,
    correlations,
    correlationLinks: visibleLinks,
    relatedAlerts,
    timeline,
    summary: {
      relatedCount: relatedAlerts.length,
      rootCauseConfidence: maxConfidence,
      lastUpdate: (visibleLinks[0]?.createdAt ?? alert.createdAt).toISOString(),
    },
    data: { alert, correlations: visibleLinks, relatedAlerts },
  };
}

/** `GET /correlations` body: persisted groups, else groups derived from the alert links. */
export async function listCorrelationGroups(auth: AuthContext): Promise<CorrelationGroupForUi[]> {
  const persistedGroups = await buildPersistedCorrelationGroups(auth);
  return persistedGroups.length > 0 ? persistedGroups : await buildCorrelationGroups(auth);
}

/** `GET /correlations/:groupId` body (group + latest AI verdict). Null = not found. */
export async function getCorrelationGroupDetail(auth: AuthContext, groupId: string) {
  const [group] = await buildPersistedCorrelationGroups(auth, groupId);
  if (!group) return null;
  // Detail-only: NOT added to the list mapping, which would N+1 a
  // `latestVerdictForGroup` call per row of `GET /correlations`.
  // The verdict was reasoned over the WHOLE group. A site-restricted caller who sees only part of it
  // does not get the rationale (quorum QW5): it can name alerts and devices on sites they cannot reach.
  const partialView = isSiteRestricted(auth) && group.memberCount !== undefined && group.alerts.length < group.memberCount;
  if (partialView) return { ...group, aiVerdict: null, aiVerdictWithheld: true };
  const verdict = await latestVerdictForGroup(group.orgId, group.id);
  return { ...group, aiVerdict: verdict ? projectAlertAiVerdictSummary(verdict) : null };
}

alertCorrelationRoutes.get(
  '/correlations',
  requireScope('organization', 'partner', 'system'),
  requireAlertRead,
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const groups = await listCorrelationGroups(auth);
    return c.json({ groups, data: groups });
  }
);

alertCorrelationRoutes.get(
  '/correlations/evaluation',
  requireScope('organization', 'partner', 'system'),
  requireAlertRead,
  zValidator('query', evaluationQuerySchema),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const { labelWindowDays } = c.req.valid('query');
    const evaluation = await buildCorrelationEvaluation(auth, labelWindowDays);
    return c.json({ evaluation, data: evaluation });
  }
);

alertCorrelationRoutes.get(
  '/correlations/:groupId',
  requireScope('organization', 'partner', 'system'),
  requireAlertRead,
  zValidator('param', groupIdParamSchema),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const { groupId } = c.req.valid('param');
    const groupWithVerdict = await getCorrelationGroupDetail(auth, groupId);
    if (!groupWithVerdict) {
      return c.json({ error: 'Correlation group not found' }, 404);
    }

    return c.json({ group: groupWithVerdict, data: groupWithVerdict });
  }
);

alertCorrelationRoutes.post(
  '/correlations/:groupId/explain',
  requireScope('organization', 'partner', 'system'),
  requireAlertRead,
  zValidator('param', groupIdParamSchema),
  async (c) => {
    const auth = c.get('auth') as FullAuthContext;
    const { groupId } = c.req.valid('param');
    const parsedBody = explainGroupSchema.safeParse(await parseOptionalExplainBody(c));
    if (!parsedBody.success) {
      return c.json({ error: 'Invalid RCA options', details: parsedBody.error.flatten() }, 400);
    }
    const outcome = await explainCorrelationGroup(auth, groupId, parsedBody.data);
    if (outcome.status === 'not_found') {
      return c.json({ error: 'Correlation group not found' }, 404);
    }
    if (outcome.status === 'disabled') {
      return c.json({ error: 'RCA is disabled for this organization' }, 403);
    }
    const { group, rca } = outcome;

    writeRouteAudit(c, {
      orgId: group.orgId,
      action: 'alert_correlation.explain_group',
      resourceType: 'alert_correlation',
      resourceId: group.id,
      details: {
        alertIds: rca.scope.alertIds,
        deviceIds: rca.scope.deviceIds,
        evidenceCount: rca.timeline.length,
        candidateCount: rca.rootCauseCandidates.length,
      },
    });

    return c.json({ rca, data: rca });
  }
);

alertCorrelationRoutes.post(
  '/correlations/:groupId/feedback',
  requireScope('organization', 'partner', 'system'),
  requireAlertRead,
  zValidator('param', groupIdParamSchema),
  zValidator('json', correlationFeedbackSchema),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const { groupId } = c.req.valid('param');
    const body = c.req.valid('json');
    const group = await recordCorrelationFeedback(auth, groupId, body);
    if (!group) {
      return c.json({ error: 'Correlation group not found' }, 404);
    }

    writeRouteAudit(c, {
      orgId: group.orgId,
      action: 'alert_correlation.feedback',
      resourceType: 'alert_correlation',
      resourceId: group.id,
      details: {
        eventType: body.eventType,
        outcome: body.outcome,
        alertIds: body.alertIds,
        targetGroupId: body.targetGroupId ?? null,
      },
    });

    return c.json({ success: true });
  }
);

alertCorrelationRoutes.post(
  '/correlations/:groupId/rca-feedback',
  requireScope('organization', 'partner', 'system'),
  requireAlertRead,
  zValidator('param', groupIdParamSchema),
  zValidator('json', rcaFeedbackSchema),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const { groupId } = c.req.valid('param');
    const body = c.req.valid('json');
    const group = await recordRcaFeedback(auth, groupId, body);
    if (!group) {
      return c.json({ error: 'Correlation group not found' }, 404);
    }

    writeRouteAudit(c, {
      orgId: group.orgId,
      action: 'alert_correlation.rca_feedback',
      resourceType: 'alert_correlation',
      resourceId: group.id,
      details: {
        eventType: body.eventType,
        outcome: body.outcome,
      },
    });

    return c.json({ success: true });
  }
);

alertCorrelationRoutes.post(
  '/correlations/:groupId/acknowledge',
  requireScope('organization', 'partner', 'system'),
  requireAlertAcknowledge,
  zValidator('param', groupIdParamSchema),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const { groupId } = c.req.valid('param');
    const mutation = await mutateCorrelationGroup(auth, groupId, 'acknowledge');
    if (!mutation) {
      return c.json({ error: 'Correlation group not found' }, 404);
    }

    writeRouteAudit(c, {
      orgId: mutation.groupAlerts[0]?.orgId,
      action: 'alert_correlation.acknowledge_group',
      resourceType: 'alert_correlation',
      resourceId: groupId,
      details: { alertIds: mutation.groupAlertIds, ...mutation.result },
    });

    await emitGroupAcceptedFeedback(auth, groupId, 'acknowledge', mutation);

    return c.json(mutation.result);
  }
);

alertCorrelationRoutes.post(
  '/correlations/:groupId/resolve',
  requireScope('organization', 'partner', 'system'),
  requireAlertWrite,
  zValidator('param', groupIdParamSchema),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const { groupId } = c.req.valid('param');
    const mutation = await mutateCorrelationGroup(auth, groupId, 'resolve');
    if (!mutation) {
      return c.json({ error: 'Correlation group not found' }, 404);
    }

    writeRouteAudit(c, {
      orgId: mutation.groupAlerts[0]?.orgId,
      action: 'alert_correlation.resolve_group',
      resourceType: 'alert_correlation',
      resourceId: groupId,
      details: { alertIds: mutation.groupAlertIds, ...mutation.result },
    });

    await emitGroupAcceptedFeedback(auth, groupId, 'resolve', mutation);

    return c.json(mutation.result);
  }
);

alertCorrelationRoutes.get(
  '/:alertId/correlations',
  requireScope('organization', 'partner', 'system'),
  requireAlertRead,
  zValidator('param', alertIdParamSchema),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const { alertId } = c.req.valid('param');

    const view = await buildAlertCorrelationView(auth, alertId);
    if (!view) {
      return c.json({ error: 'Alert not found' }, 404);
    }

    return c.json(view);
  }
);

alertCorrelationRoutes.post(
  '/:alertId/correlations/acknowledge',
  requireScope('organization', 'partner', 'system'),
  requireAlertAcknowledge,
  zValidator('param', alertIdParamSchema),
  async (c) => {
    const auth = c.get('auth') as AuthContext;
    const { alertId } = c.req.valid('param');
    const outcome = await acknowledgeAlertWithRelated(auth, alertId);
    if (!outcome) {
      return c.json({ error: 'Alert not found' }, 404);
    }
    const { alert, relatedAlerts, result } = outcome;

    writeRouteAudit(c, {
      orgId: alert.orgId,
      action: 'alert_correlation.acknowledge_related',
      resourceType: 'alert',
      resourceId: alert.id,
      resourceName: alert.title,
      details: { relatedAlertIds: relatedAlerts.map((relatedAlert) => relatedAlert.id), ...result },
    });

    return c.json(result);
  }
);
