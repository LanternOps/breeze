/**
 * Alert Service
 *
 * Core alert lifecycle management:
 * - Create alerts with deduplication and cooldown
 * - Find applicable rules for devices
 * - Auto-resolve alerts when conditions clear
 * - Interpolate template strings
 */

import { randomUUID } from 'node:crypto';
import { BUILTIN_ALERT_LIFECYCLE } from '@breeze/shared';
import type { MonitorKind, AlertResolutionReason, ResolvedAlertLifecycle } from '@breeze/shared';
import { db, hasDbAccessContext, withDbTransaction, withSystemDbAccessContext, withSystemDbAccessContextIsolated } from '../db';
import { builtInRuleTwin, deviceOrgNow, followMergedOrg, keptAlertRuleOf, MERGE_CHAIN_LIMIT, wasMergedInto } from './foldedAlertRules';
import {
  alerts,
  alertRules,
  alertTemplates,
  devices,
  deviceGroups,
  deviceGroupMemberships,
  organizations,
  sites,
  monitorDefinitions,
  monitorDeviceState
} from '../db/schema';
import { eq, and, inArray, isNull, or, sql, type SQL } from 'drizzle-orm';
import {
  evaluateConditions, evaluateAutoResolveConditions, evidenceLeafPaths, interpolateTemplate,
  withMetConditionDescriptions, type EvaluateOptions,
} from './alertConditions';
import { isCooldownActive, setCooldown, recordStateTransition, isFlapping } from './alertCooldown';
import { noticesDueAfterInsert } from './alertNotices/marks';
import { publishEvent } from './eventBus';
import { alertOwnerKey, isDeviceOwned } from './alertOwner';
import { resolveDeviceSiteId } from './deviceSiteResolver';
import { captureException } from './sentry';
import { scheduleStagedAlertDispatch } from './subjectAlertOutbox';
import { noteAlertOutboxStaged } from './alertOutboxStaging';
import { alertRuleOwnedBy, openMonitorEpisodeCondition } from './alertSweepScope';
import { stageRetiredSubjectResolution } from './hardwareHealth/retirementOutbox';
import { stagedTriggerDispatch, type SubjectAlertDispatch } from './alertDispatchEnvelope';
import { resolveMonitorsForDevice } from './monitors/monitorResolver';
import { applyOverrides, getMonitorKindSpec } from './monitors/kinds';
import {
  recordMonitorEvaluation,
  recordRecoveryObservation,
  detachMonitorFromDevice,
  linkEpisodeAlert,
  type MonitorObservation,
} from './monitors/episodeService';
import { fireEscalationLatch } from './monitors/escalationLatch';
import { hasOwnEvaluationPass, OFFLINE_BACKUP_CHECK } from './monitors/monitorEvaluationPass';
import { isSubjectMonitorKind } from './monitors/subjectMonitorKinds';
import { evaluateSubjectAlerts } from './alertSubjects';
import { isDeviceEligibleForAlertEvaluation } from './alertSweepEligibility';
import { runWithDiskRunwayDay } from './alertConditions/handlers/diskRunway';
import { refreshOpenDiskRunwayAlertMessages } from './monitors/diskRunway/messageRefresh';
import { resolveMaintenanceConfigForDevice, isInMaintenanceWindow } from './featureConfigResolver';
import { loadAlertEvaluationPolicies, type AlertEvaluationPolicies } from './alertEvaluationPolicySet';
import { hierarchyFor } from './deviceHierarchy';
import {
  readClosedCursors, readOpenCursors, advanceOpenCursors, advanceOpenRuleCursors,
  mergeCursors, freezeRecoveryCursor, resolveSideCursors, contextWithCursorSql,
  type LeafCursors, type ClosedCursorEntry,
} from './alertLifecycle/cursor';
import {
  createLifecycleLoader, lifecycleForAlert, lifecycleSnapshot, loadAlertLifecycle, rearmDelayElapsed,
} from './alertLifecycle/resolve';

// Types for alert creation
export interface CreateAlertParams {
  ruleId: string;
  deviceId: string;
  orgId: string;
  severity: 'critical' | 'high' | 'medium' | 'low' | 'info';
  title: string;
  message: string;
  context?: Record<string, unknown>;
  lifecycle?: { cursor: LeafCursors };
  /**
   * The rule's effective lifecycle, when the caller already resolved it (the
   * sweep does, once per device). Omitted: createAlert resolves it itself.
   */
  resolvedLifecycle?: ResolvedAlertLifecycle;
  /** Recorded in the snapshot: which monitor definition opened this episode (OD11). */
  monitorCompiledHash?: string | null;
  /**
   * #5289 — set when the firing rule was COMPILED from a monitor definition,
   * so the alert can link back to the monitor a technician actually authored
   * (the compiled rule is an implementation detail they never see).
   */
  monitorId?: string | null;
  kind?: MonitorKind | null;
  /** #5290 — the breach episode this alert belongs to. */
  episodeId?: string | null;
  /**
   * #5290 — recurrence escalation. A requires-human alert is NEVER
   * auto-resolved and never auto-suppressed by an AI verdict.
   */
  requiresHuman?: boolean;
  /**
   * W03 — component (subject) identity within the rule/device pair. A subject
   * alert is inserted atomically with `ON CONFLICT ... DO NOTHING`, staged for
   * outbox dispatch rather than published synchronously, and never runs the
   * device-level noise controls (cooldown/flapping) — those are subject-scoped
   * via Task 6's helpers, called above before the insert. Empty string is
   * invalid: it would collide with the NULL (legacy) identity under the
   * `COALESCE(subject_key, '')` uniqueness predicate.
   */
  subjectKey?: string;
  /**
   * W03 — lazily allocates (or adopts) the subject's episode. Called only
   * AFTER the subject wins its insert, never before — an episode must never
   * be opened for a subject that was suppressed or deduped.
   */
  allocateSubjectEpisode?: () => Promise<string>;
}

// Rule with template info for evaluation
export interface RuleWithTemplate {
  rule: typeof alertRules.$inferSelect;
  template: typeof alertTemplates.$inferSelect;
  effectiveConditions: unknown;
  effectiveSeverity: 'critical' | 'high' | 'medium' | 'low' | 'info';
  /** `lifecycle.cooldownMinutes`, kept for the callers that only need the cooldown. */
  effectiveCooldownMinutes: number;
  /**
   * W2 (#10765) — the rule's effective lifecycle for THIS device: monitor →
   * device org → partner for a managed rule, rule/template for a legacy one.
   */
  lifecycle: ResolvedAlertLifecycle;
  notificationChannelIds: string[];
  escalationPolicyId?: string;
  /**
   * #5290 — the monitor definition behind a compiled rule, carried through from
   * the batched read above so the episode seam needs no extra query per rule.
   * Null for an ordinary standalone rule.
   */
  monitor: typeof monitorDefinitions.$inferSelect | null;
}

async function monitorEventFields(monitorId: string | null | undefined, kind?: MonitorKind | null): Promise<{ monitorId: string | null; kind: MonitorKind | null }> {
  if (!monitorId) return { monitorId: null, kind: null };
  if (kind) return { monitorId, kind };
  const [definition] = await db.select({ kind: monitorDefinitions.kind })
    .from(monitorDefinitions).where(eq(monitorDefinitions.id, monitorId)).limit(1);
  return { monitorId, kind: definition?.kind ?? null };
}

/** A merge combined the rule, or gave the device's organization its own: write the alert under this one instead. */
type OtherRule = { ruleId: string; orgId: string };

/**
 * {@link raiseAlert}, again under the rule that holds now when an organization
 * merge combined the named one on the way, however many merges that were.
 */
export async function createAlert(params: CreateAlertParams): Promise<string | null> {
  let next = params;
  for (let hop = 0; hop <= MERGE_CHAIN_LIMIT; hop += 1) {
    const raised = await raiseAlert(next);
    if (raised === null || typeof raised === 'string') return raised;
    next = { ...next, ...raised, resolvedLifecycle: undefined };
  }
  console.error(`[AlertService] Rule ${params.ruleId} was combined more than ${MERGE_CHAIN_LIMIT} times; not raising alert for device=${params.deviceId}`);
  return null;
}

/**
 * Create a new alert
 * - Checks cooldown to prevent duplicates
 * - Deduplicates against existing active alerts
 * - Publishes alert.triggered event
 *
 * @returns Created alert ID, or null if blocked by cooldown/dedupe
 */
async function raiseAlert(params: CreateAlertParams): Promise<string | null | OtherRule> {
  const {
    ruleId, deviceId, orgId, severity, title, message, context, monitorId,
    episodeId, requiresHuman, subjectKey, allocateSubjectEpisode, lifecycle,
  } = params;

  if (subjectKey === '') {
    throw new Error('subjectKey must not be empty');
  }

  // Get the rule to check cooldown settings
  const [rule] = await db
    .select()
    .from(alertRules)
    .where(eq(alertRules.id, ruleId))
    .limit(1);

  if (!rule) {
    const kept = await keptAlertRuleOf(ruleId);
    if (kept) return { ruleId: kept, orgId };
    console.warn(`[AlertService] Rule ${ruleId} not found`);
    return null;
  }

  // A deactivated rule raises nothing (#7626). The evaluator already filters
  // `is_active` when it loads rules, but server-side producers (patch alerts,
  // policy / config-compliance bridges) resolve their built-in rule by name
  // and call straight in — this is the one gate every producer passes, so the
  // Active switch means the same thing on every path. Compared strictly so a
  // row read without the column never reads as inactive.
  if (rule.isActive === false) {
    console.log(`[AlertService] Rule ${ruleId} is inactive; not raising alert for device=${deviceId}`);
    return null;
  }

  // Get template for cooldown setting
  const [template] = await db
    .select()
    .from(alertTemplates)
    .where(eq(alertTemplates.id, rule.templateId))
    .limit(1);

  // The effective lifecycle (monitor → device org → partner, or the legacy
  // rule/template values). The sweep resolves it once per device and passes it.
  const effectiveLifecycle = params.resolvedLifecycle
    ?? await loadAlertLifecycle({ rule, template: template ?? null, deviceOrgId: orgId });
  const cooldownMinutes = effectiveLifecycle.cooldownMinutes;

  // Check cooldown
  const cooldownActive = await isCooldownActive(ruleId, deviceId, subjectKey);
  if (cooldownActive) {
    console.log(`[AlertService] Cooldown active for rule=${ruleId} device=${deviceId} subject=${subjectKey ?? 'null'}`);
    return null;
  }

  // Check for existing open alert (dedupe). Skip if there's any non-resolved
  // alert for the SAME identity — active, acknowledged, or suppressed all mean
  // the user is already aware of / managing this condition. `IS NOT DISTINCT
  // FROM` treats NULL subjectKey (legacy) as its own identity, matching the
  // `COALESCE(subject_key, '')` uniqueness predicate the insert below uses.
  const [existingAlert] = await db
    .select()
    .from(alerts)
    .where(
      and(
        eq(alerts.ruleId, ruleId),
        eq(alerts.deviceId, deviceId),
        sql`${alerts.subjectKey} IS NOT DISTINCT FROM ${subjectKey ?? null}`,
        inArray(alerts.status, ['active', 'acknowledged', 'suppressed'])
      )
    )
    .limit(1);

  if (existingAlert) {
    console.log(`[AlertService] Open alert (${existingAlert.status}) already exists for rule=${ruleId} device=${deviceId} subject=${subjectKey ?? 'null'}`);
    return null;
  }

  // Phase 6a: Flapping detection — suppress if rapid state changes detected
  const flapping = await isFlapping(ruleId, deviceId, undefined, undefined, subjectKey);
  if (flapping) {
    console.log(`[AlertService] Flapping detected for rule=${ruleId} device=${deviceId} subject=${subjectKey ?? 'null'}, suppressing alert`);
    // Still set cooldown to prevent immediate re-evaluation — only for the
    // legacy (NULL-subject) path. A subject path burns no Redis writes at all
    // (see the module doc on SubjectAlertDispatch): its own noise controls
    // already ran above, and every effect from here belongs to the winning
    // insert's committed transaction, not to a suppressed evaluation.
    if (subjectKey === undefined) {
      await setCooldown(ruleId, deviceId, cooldownMinutes);
    }
    return null;
  }

  const monitorFields = await monitorEventFields(monitorId ?? rule.managedByMonitorId, params.kind);

  // Settings rule 6: the episode keeps the lifecycle it opened with. A subject
  // alert has no evidence cursor, only the snapshot.
  const insertContext = {
    ...context,
    lifecycle: {
      ...(context?.lifecycle as Record<string, unknown> | undefined),
      ...lifecycleSnapshot(effectiveLifecycle, params.monitorCompiledHash ?? null),
      ...(subjectKey === undefined && lifecycle ? { cursor: lifecycle.cursor } : {}),
    },
  };

  // Allocated here so the legacy path can stage its outbox envelope (which
  // names the alert) in the same INSERT as the row.
  const alertId = randomUUID();
  // The caller's organization is written; the device's is only read back, after
  // waiting for a move that is under way. The rule is read after that wait: a
  // merge may have deleted it, and then no row is written, where the foreign key
  // would fail the caller's transaction. (Only system scope sees every rule.)
  const insert = async (dispatch?: SubjectAlertDispatch): Promise<{ id: string } | undefined | OtherRule> => {
    const rowContext = dispatch ? { ...insertContext, _subjectDispatch: dispatch } : insertContext;
    const [row] = await db.execute<{ id: string; device_org: string | null }>(sql`
      INSERT INTO alerts (owner_kind, rule_id, device_id, org_id, severity, title, message, context,
        monitor_id, episode_id, requires_human, subject_key, status, triggered_at, notices_due_at, id)
      SELECT 'device', ${ruleId}::uuid, ${deviceId}::uuid, ${orgId}::uuid, ${severity}::alert_severity, ${title}, ${message},
        ${JSON.stringify(rowContext)}::jsonb, ${monitorFields.monitorId}::uuid, ${episodeId ?? null}::uuid,
        ${requiresHuman ?? false}::boolean, ${subjectKey ?? null}::text, 'active'::alert_status, now(), ${noticesDueAfterInsert()}, ${alertId}::uuid
        FROM (SELECT ${deviceOrgNow(deviceId)} AS org_id OFFSET 0) device
       WHERE current_setting('breeze.scope', true) IS DISTINCT FROM 'system'
          OR EXISTS (SELECT 1 FROM alert_rules r
                      WHERE r.id = ${ruleId} AND device.org_id IS NOT DISTINCT FROM device.org_id FOR KEY SHARE)
      ON CONFLICT (rule_id, device_id, COALESCE(subject_key, ''))
        WHERE rule_id IS NOT NULL AND status IN ('active', 'acknowledged', 'suppressed')
      DO NOTHING RETURNING id, ${deviceOrgNow(deviceId)} AS device_org`);
    if (!row) {
      const kept = await keptAlertRuleOf(ruleId);
      return kept ? { ruleId: kept, orgId } : undefined;
    }
    if (await wasMergedInto(orgId, row.device_org)) {
      const own = await builtInRuleTwin(ruleId, row.device_org!);
      if (own) {
        await db.delete(alerts).where(eq(alerts.id, row.id));
        return { ruleId: own, orgId: row.device_org! };
      }
      await followMergedOrg(row.id, orgId, row.device_org);
    }
    return row;
  };

  if (subjectKey !== undefined) {
    // All three writes share a savepoint AND the caller's outer commit. No
    // event or Redis write may escape before that outer transaction commits —
    // Task 10 drains `_subjectDispatch` only after the outer commit lands.
    return withDbTransaction(async () => {
      const newAlert = await insert();
      if (!newAlert) return null;
      if ('ruleId' in newAlert) return newAlert;
      const subjectEpisodeId = episodeId ?? (allocateSubjectEpisode ? await allocateSubjectEpisode() : null);
      const responsesOwner = subjectEpisodeId ? (await linkEpisodeAlert(subjectEpisodeId, newAlert.id)).owner : false;
      const pending: SubjectAlertDispatch = {
        eventId: newAlert.id,
        eventType: 'alert.triggered',
        siteId: await resolveDeviceSiteId(deviceId),
        cooldownMinutes,
        payload: {
          alertId: newAlert.id, ruleId, deviceId, severity, title, message,
          owner: null, ownerKey: `device:${deviceId}`,
          ...monitorFields, episodeId: subjectEpisodeId, subjectKey, responsesOwner,
        },
      };
      await db.update(alerts)
        .set({ episodeId: subjectEpisodeId, context: { ...insertContext, _subjectDispatch: pending } })
        .where(eq(alerts.id, newAlert.id));
      // #13616 — no after-commit hand-off on this path: only a drain publishes it.
      noteAlertOutboxStaged();
      return newAlert.id;
    });
  }

  // #10926 — stage `alert.triggered` in the same INSERT and announce it only
  // after the caller's outermost transaction commits. The site rides on the
  // event so site-restricted users see it. The flap transition, cooldown and
  // correlation job run in the outbox after a successful publish: between
  // COMMIT and that publish the open row itself dedupes a re-evaluation.
  const siteId = await resolveDeviceSiteId(deviceId);
  const newAlert = await insert(stagedTriggerDispatch({
    alertId,
    publisher: 'alert-service',
    siteId,
    cooldownMinutes,
    payload: {
      alertId,
      ruleId,
      deviceId,
      severity,
      title,
      message,
      ...monitorFields,
      subjectKey: null,
      responsesOwner: true,
      owner: null, ownerKey: `device:${deviceId}`,
    },
  }));
  if (!newAlert) {
    console.error('[AlertService] Failed to create alert');
    return null;
  }
  if ('ruleId' in newAlert) return newAlert;
  // `newAlert.id` is the `alertId` written above, read back from RETURNING.
  scheduleStagedAlertDispatch(newAlert.id);

  console.log(`[AlertService] Created alert ${newAlert.id} for rule=${ruleId} device=${deviceId}; alert.triggered follows the commit`);

  return newAlert.id;
}

/**
 * Org-level owner accepted by {@link createSourcedAlert}.
 */
export type SourcedAlertOwner = { kind: 'backup_workload'; ref: string };

export type CreateSourcedAlertParams = (
  | { deviceId: string; owner?: undefined }
  | { deviceId: null; owner: SourcedAlertOwner }
) & {
  orgId: string;
  severity: 'critical' | 'high' | 'medium' | 'low' | 'info';
  title: string;
  message: string;
  /**
   * Persisted to `alerts.context`. `source` names the producing subsystem and
   * is also what the caller's own dedupe query keys on.
   */
  context: Record<string, unknown> & { source: string };
  /** Event-bus publisher label, e.g. `'monitor-worker'`. */
  publisher: string;
  /** Extra fields merged into the `alert.triggered` payload. */
  eventPayload?: Record<string, unknown>;
  triggeredAt?: Date;
  /** Human label for the producing config item, e.g. `'warranty_expiry'`. */
  configItemName?: string | null;
  /**
   * Site to scope the published event to. Omit to resolve it from the device;
   * pass it explicitly (including `null`) when the caller already knows it.
   * Workload owners always publish with a null site.
   */
  siteId?: string | null;
  /**
   * #5289 — the monitor definition behind this alert, when there is one. A
   * rule-less monitor alert (the recurrence escalation) sources its delivery
   * channels and escalation policy from the monitor via this id.
   */
  monitorId?: string | null;
  kind?: MonitorKind | null;
  /** #5290 — the breach episode this alert belongs to. */
  episodeId?: string | null;
  /**
   * #5290 — recurrence escalation. NEVER auto-resolved, never auto-suppressed
   * by an AI verdict, always its own correlation root.
   */
  requiresHuman?: boolean;
};

/**
 * Create an alert that has no `alert_rules` row behind it and publish
 * `alert.triggered` for it.
 *
 * Rule-less producers (network monitors, warranty, network baseline, …) cannot
 * use {@link createAlert}: that path looks up `alertRules`/`alertTemplates` by
 * `ruleId` for its cooldown + dedupe settings and bails when the rule does not
 * exist. Inserting into `alerts` directly instead — which is what
 * `monitorWorker` did before #5241 — makes the alert visible in the inbox but
 * invisible to every `alert.triggered` consumer: no notifications, no
 * escalation, no automations, no AI verdict.
 *
 * This helper is the shared insert + publish tail. Workload owners dedupe
 * atomically on their open-owner index. Device cooldown, dedupe and
 * flap-suppression stay with the caller, whose keys are source-specific
 * (a monitor rule id, a warranty end date, …) rather than an `alertRules` id.
 *
 * #10926 — `alert.triggered` is staged in the same INSERT and published only
 * after the caller's outermost transaction commits (see
 * {@link stagedTriggerDispatch}). The returned id is usable at once inside
 * that transaction (episode links, escalation pointers, notified stamps); a
 * failed publish is retried with the row kept, never rolled back.
 *
 * @returns the new alert id, or null if the insert produced no row (an open
 *          workload alert already exists, or the insert was refused), in
 *          which case nothing will be published and the caller should not
 *          burn its cooldown.
 */
export async function createSourcedAlert(params: CreateSourcedAlertParams): Promise<string | null> {
  const { deviceId, orgId, severity, title, message, context, publisher, eventPayload, triggeredAt } = params;
  const monitorFields = await monitorEventFields(params.monitorId, params.kind);

  const ownerKind = params.owner?.kind ?? 'device';
  const ownerRef = params.owner?.ref ?? null;
  const ownerKey = alertOwnerKey({
    ownerKind, ownerRef, deviceId, topologySiteId: null, topologySourceKey: null,
  });
  const alertId = randomUUID();
  // Attach the device's site so site-restricted users see it, same as createAlert.
  const siteId = deviceId === null ? null
    : params.siteId !== undefined ? params.siteId : await resolveDeviceSiteId(deviceId);
  const dispatch = stagedTriggerDispatch({
    alertId,
    publisher,
    siteId,
    // A sourced alert's cooldown belongs to its caller; the outbox sets none.
    cooldownMinutes: 0,
    payload: {
      alertId,
      ruleId: null,
      severity,
      title,
      message,
      // Persisted source and owner identity override caller-supplied fields.
      ...eventPayload,
      ...monitorFields,
      source: context.source,
      deviceId,
      owner: params.owner ?? null,
      ownerKey,
    },
  });
  const insert = db
    .insert(alerts)
    .values({
      id: alertId,
      ruleId: null,
      ownerKind,
      ownerRef,
      deviceId,
      orgId,
      configItemName: params.configItemName ?? null,
      severity,
      title,
      message,
      context: { ...context, _subjectDispatch: dispatch },
      monitorId: params.monitorId ?? null,
      episodeId: params.episodeId ?? null,
      requiresHuman: params.requiresHuman ?? false,
      status: 'active',
      triggeredAt: triggeredAt ?? new Date(),
      noticesDueAt: noticesDueAfterInsert(),
    });
  let newAlert: { id: string; deviceOrg: string | null } | undefined;
  try {
    [newAlert] = await (params.owner
      ? insert.onConflictDoNothing({
        target: [alerts.orgId, alerts.ownerKind, alerts.ownerRef],
        where: sql`owner_kind NOT IN ('device', 'topology_site') AND status IN ('active', 'acknowledged', 'suppressed')`,
      })
      : insert).returning({ id: alerts.id, deviceOrg: deviceId === null ? sql<string | null>`NULL` : deviceOrgNow(deviceId) });
    if (newAlert) await followMergedOrg(newAlert.id, orgId, newAlert.deviceOrg);
  } catch (error) {
    captureException(error, undefined, {
      alertSource: context.source, orgId, ownerKind, ownerRef: ownerRef ?? 'null',
      ...(deviceId === null ? {} : { deviceId }),
    });
    throw error;
  }

  if (!newAlert) {
    // The partial unique index arbitrates concurrent writes for an org owner.
    if (params.owner) {
      console.info('[AlertService] Deduplicated open sourced alert', { orgId, ownerKind, ownerRef });
      return null;
    }
    const err = new Error(
      `[AlertService] Insert returned no row for ${context.source} alert (org=${orgId} device=${deviceId}); nothing published`
    );
    console.error(err.message);
    captureException(err, undefined, { alertSource: context.source, orgId, ownerKind, ownerRef: ownerRef ?? 'null', ...(deviceId === null ? {} : { deviceId }) });
    return null;
  }

  // Published after COMMIT; the outbox then enqueues device correlation (a
  // workload owner has no device to correlate). `newAlert.id` is the
  // `alertId` written above, read back from RETURNING.
  scheduleStagedAlertDispatch(newAlert.id);

  return newAlert.id;
}

/**
 * The trigger's evaluation options against the most recently closed episode.
 * `after_delay` drops the cursor (and the legacy ingestion fence) once the delay
 * has passed since that close, so consumed evidence may re-open; the rolling
 * window alone then decides, as it did before W1.
 */
function triggerEvaluateOptions(
  entry: ClosedCursorEntry | undefined,
  lifecycle: Pick<ResolvedAlertLifecycle, 'rearmMode' | 'rearmDelayMinutes'>,
): EvaluateOptions {
  if (entry && rearmDelayElapsed(entry.closedAt, lifecycle)) return { side: 'trigger' };
  return {
    side: 'trigger',
    cursors: entry?.cursors ?? undefined,
    legacyIngestedBefore: entry?.closedAt, // per-leaf fallback when the closed cursor lacks that leaf
  };
}

async function anchoredTriggerOpts(
  ruleId: string,
  deviceId: string,
  triggerConditions: unknown,
  lifecycle: Pick<ResolvedAlertLifecycle, 'rearmMode' | 'rearmDelayMinutes'>,
) {
  const paths = evidenceLeafPaths(triggerConditions);
  if (paths.length === 0) return { paths, opts: undefined };
  const entry = (await readClosedCursors(deviceId, [ruleId])).get(ruleId);
  return { paths, opts: triggerEvaluateOptions(entry, lifecycle) };
}

/**
 * Check if an alert should be auto-resolved
 * Evaluates auto-resolve conditions and resolves if met
 *
 * @returns true if alert was auto-resolved
 */
export async function checkAutoResolve(alertId: string): Promise<boolean> {
  // Get the alert
  const [alert] = await db
    .select()
    .from(alerts)
    .where(eq(alerts.id, alertId))
    .limit(1);

  if (!alert || !RESOLVABLE_ALERT_STATUSES.some(status => status === alert.status)) {
    return false;
  }

  // W03 — a subject (component) alert reconciles through evaluateSubjectAlerts
  // under the sweep's own lock, never through this device-level path.
  if (alert.subjectKey) {
    return false;
  }

  // #5290 — a recurrence escalation is closed by a human, never by the machine.
  // Checked BEFORE any condition evaluation so the machine never even asks.
  if (alert.requiresHuman) {
    return false;
  }

  // History-only policy alerts have no rule and remain open for human review.
  if (!alert.ruleId) {
    return false;
  }

  if (!isDeviceOwned(alert)) throw new Error('alert_has_no_device');

  // Get rule and template
  const [rule] = await db
    .select()
    .from(alertRules)
    .where(eq(alertRules.id, alert.ruleId))
    .limit(1);

  if (!rule) {
    return false;
  }

  const [template] = await db
    .select()
    .from(alertTemplates)
    .where(eq(alertTemplates.id, rule.templateId))
    .limit(1);

  if (!template) {
    return false;
  }

  // Check if auto-resolve is enabled
  const lifecycle = await lifecycleForAlert(alert, { rule, template });
  if (!lifecycle?.autoResolve) {
    return false;
  }

  const overrides = rule.overrideSettings as Record<string, unknown> | null;

  // Get auto-resolve conditions (inverse conditions)
  const autoResolveConditions = (overrides?.autoResolveConditions as unknown) ??
    template.autoResolveConditions;

  const triggerConditions = (overrides?.conditions as unknown) ?? template.conditions;

  if (!autoResolveConditions) {
    // If no specific auto-resolve conditions, use inverse of trigger conditions
    const { paths, opts } = await anchoredTriggerOpts(rule.id, alert.deviceId, triggerConditions, lifecycle);
    const result = paths.length
      ? await evaluateConditions(triggerConditions, alert.deviceId, opts)
      : await evaluateConditions(triggerConditions, alert.deviceId);

    // Auto-resolve if trigger conditions are NO LONGER met.
    // Report what resolveAlert's compare-and-swap actually did: returning a bare
    // `true` here made every caller that LOST the race look like a resolver, which
    // is what inflates `checkAllAutoResolve`'s count (#4094).
    if (!result.triggered && result.dataState !== 'unknown') {
      return await resolveAlert(alertId, 'Auto-resolved: conditions cleared', undefined, false, 'condition_cleared');
    }
  } else {
    let current = await readOpenCursors(alert.id);
    let triggerPaths: string[];
    try {
      const { paths, opts } = await anchoredTriggerOpts(rule.id, alert.deviceId, triggerConditions, lifecycle);
      triggerPaths = paths;
      if (paths.length) {
        const trigger = await evaluateConditions(triggerConditions, alert.deviceId, opts);
        if (trigger.triggered) {
          await advanceOpenCursors(alert.id, trigger.evidenceWatermarks);
          current = mergeCursors(current, trigger.evidenceWatermarks).merged;
        }
      }
    } catch (error) {
      console.error(`[AlertService] Failed to refresh trigger cursor for alert ${alertId}:`, error);
      captureException(error, undefined, { errorId: 'alert-rearm-refresh-failed', alertId });
      return false;
    }
    const recoveryPaths = evidenceLeafPaths(autoResolveConditions);
    // A recovery leaf with no stored cursor (episode opened before cursors existed, or a
    // trigger with no evidence leaf) is anchored to this alert's trigger instant, so evidence
    // already in the log when the alert fired cannot close it.
    const result = await evaluateAutoResolveConditions(autoResolveConditions, alert.deviceId,
      recoveryPaths.length
        ? { side: 'resolve', cursors: resolveSideCursors(current, recoveryPaths), legacyIngestedBefore: alert.triggeredAt }
        : undefined);

    if (result.shouldResolve && result.dataState !== 'unknown') {
      const recoveryCursor = (triggerPaths.length || Object.keys(current).length || Object.keys(result.evidenceWatermarks).length)
        ? freezeRecoveryCursor(current, triggerPaths, result.evidenceWatermarks)
        : undefined;
      const resolved = await resolveAlert(alertId, `Auto-resolved: ${result.reason}`, undefined, false,
        'condition_cleared', undefined, recoveryCursor);
      if (resolved && rule.managedByMonitorId) {
        try {
          await recordRecoveryObservation(rule.managedByMonitorId, alert.deviceId, alert.orgId);
        } catch (error) {
          console.error(`[AlertService] Failed to record recovery for alert ${alertId}:`, error);
          captureException(error, undefined, { area: 'monitors', issue: 'recovery_observation_failed' });
        }
      }
      return resolved;
    }
  }

  return false;
}

/**
 * Resolve an alert
 */
/**
 * The two terminal statuses are `resolved` and `dismissed`; everything else is
 * still resolvable. Exported with the predicate builder below so tests can
 * assert the COMPILED SQL — a mocked-drizzle assertion that only checks column
 * names appear cannot tell `and` from `or`, nor catch this list gaining a
 * terminal status, and both mutations turn the CAS into a no-op or a
 * fleet-wide overwrite.
 */
export const RESOLVABLE_ALERT_STATUSES = ['active', 'acknowledged', 'suppressed'] as const;

/** The `alert_status` enum, as the column itself types it. */
type AlertStatus = (typeof alerts.$inferSelect)['status'];

/**
 * What a resolve path reports when it LOSES the compare-and-swap.
 *
 * Deliberately states only what the code can verify — that the row is no longer in
 * a resolvable status. It does NOT claim "another request resolved it": an empty
 * `RETURNING` is also what an RLS-invisible write produces, and naming the benign
 * cause in user-visible text forecloses the one hypothesis worth chasing when the
 * cause is not benign.
 */
export const ALERT_CAS_LOST_MESSAGE =
  'Alert is no longer resolvable — it already reached a terminal status (resolved or dismissed).';

/**
 * The compare-and-swap predicate for resolving ONE alert by id. See the note above.
 *
 * This is the single definition of "this alert is still resolvable" for every
 * single-alert resolve path (#4094): `resolveAlert`, both HTTP resolve routes, the
 * `manage_alerts` AI tool, and the warranty auto-resolve sweep. Building a second
 * copy inline is how the predicate and its compiled-SQL test drifted apart once
 * already.
 *
 * Two paths deliberately do NOT use this builder because they write many rows at
 * once and need `inArray(alerts.id, ...)` rather than an id equality — they compose
 * `RESOLVABLE_ALERT_STATUSES` directly instead:
 *   - the correlation-group resolve (`routes/alerts/correlations.ts`);
 *   - the bulk alert action (`routes/alerts/alerts.ts`), which is stricter still —
 *     it pins each row to the exact status its snapshot saw.
 */
export function buildResolveAlertCas(alertId: string) {
  return buildAlertStatusCas(alertId, RESOLVABLE_ALERT_STATUSES);
}

/**
 * The one status an alert can be acknowledged FROM.
 *
 * Deliberately narrower than the resolvable set and not derivable from it: every
 * acknowledge call site already refuses a non-active alert at its pre-read, and
 * re-acknowledging an acknowledged alert is not a workflow anybody asked for. What
 * the pre-read could never do is stop the write, which is the #4101 bug — see
 * `buildAcknowledgeAlertCas`.
 */
export const ACKNOWLEDGEABLE_ALERT_STATUSES = ['active'] as const;

/**
 * The statuses an alert can be suppressed FROM: everything except the two terminal
 * ones. `suppressed` is in the set on purpose — re-timing an existing mute
 * (extending or shortening it) is a legitimate operation, unlike re-acknowledging.
 *
 * Textually identical to `RESOLVABLE_ALERT_STATUSES` today, and kept a separate
 * constant anyway: the two express different invariants ("still silenceable" vs
 * "still resolvable") and must be free to diverge when a status is added. Aliasing
 * them would make a future non-terminal status silently inherit both answers.
 * `alertService.ackCasSql.test.ts` derives both from the `alert_status` enum so a
 * new value forces the classification instead of defaulting to one.
 */
export const SUPPRESSIBLE_ALERT_STATUSES = ['active', 'acknowledged', 'suppressed'] as const;

/**
 * What an acknowledge path reports when it LOSES the compare-and-swap.
 *
 * Same discipline as `ALERT_CAS_LOST_MESSAGE`: state only what the code can verify
 * (the row is no longer active), never "another request acknowledged it" — an empty
 * `RETURNING` is also what an RLS-invisible write produces, and naming the benign
 * cause in user-visible text forecloses the hypothesis worth chasing when the cause
 * is not benign.
 */
export const ALERT_ACKNOWLEDGE_CAS_LOST_MESSAGE =
  'Alert is no longer acknowledgeable — its status is no longer active.';

/** What a suppress path reports when it LOSES the compare-and-swap. */
export const ALERT_SUPPRESS_CAS_LOST_MESSAGE =
  'Alert is no longer suppressible — it already reached a terminal status (resolved or dismissed).';

/**
 * The statuses an alert can be dismissed FROM: every one except `dismissed` itself.
 *
 * The widest of the four sets, and deliberately the only one containing a TERMINAL
 * status. Dismiss is the "make this go away for good" action and is documented as
 * legal from any other status — clearing an already-`resolved` alert off the list is
 * the workflow it exists for, so excluding `resolved` here would break a supported
 * operation rather than close a race.
 *
 * `dismissed` is excluded for the opposite reason, and that exclusion is the entire
 * guard: with it in the set the predicate would match an already-dismissed row, the
 * losing caller's UPDATE would succeed, and `dismissedAt`/`dismissedBy` would be
 * re-stamped over the winner's — a CAS present in the code and absent in effect.
 */
export const DISMISSIBLE_ALERT_STATUSES = [
  'active',
  'acknowledged',
  'suppressed',
  'resolved',
] as const;

/**
 * What a dismiss path reports when it LOSES the compare-and-swap.
 *
 * Same discipline as the three above: state only what the code can verify. An empty
 * `RETURNING` here means the row is no longer dismissible, which is also what an
 * RLS-invisible or deleted row produces — so this does not claim "another request
 * dismissed it", however likely that is.
 *
 * Phrased "already reached the dismissed status" rather than "has already been
 * dismissed" for exactly that reason: the first states the eligibility fact the CAS
 * establishes, in the same shape `ALERT_CAS_LOST_MESSAGE` uses, while the second
 * reads as a claim about an actor and would quietly foreclose the RLS/deleted-row
 * hypothesis — the one worth chasing when the cause is not benign.
 */
export const ALERT_DISMISS_CAS_LOST_MESSAGE =
  'Alert is no longer dismissible — it already reached the dismissed status.';

/**
 * The compare-and-swap predicate for acknowledging ONE alert by id (#4101).
 *
 * The acknowledge handlers had the identical check-then-act shape the resolve paths
 * carried before #4094/#4099: read the status, then UPDATE by id unconditionally.
 * The damage is worse than a double-acknowledge. Tech A resolves — the resolve CAS
 * wins, `alert.resolved` publishes, the escalation is cancelled. Tech B's stale list
 * still shows the alert active and B clicks Acknowledge; B's id-only UPDATE stamps
 * `status='acknowledged'` over the resolution, leaving a reopened alert that still
 * carries `resolvedAt`/`resolvedBy` and whose escalation is already gone.
 *
 * Single definition for every single-alert acknowledge path: both HTTP routes
 * (`routes/alerts/alerts.ts`, `routes/mobile.ts`) and the `manage_alerts` AI tool.
 * The two multi-row acknowledge paths compose the status predicate directly because
 * they need `inArray(alerts.id, ...)` rather than an id equality:
 *   - the correlation-group acknowledge (`routes/alerts/correlations.ts`);
 *   - the bulk alert action (`routes/alerts/alerts.ts`), stricter still — it pins
 *     each row to the exact status its snapshot saw.
 */
export function buildAcknowledgeAlertCas(alertId: string) {
  return buildAlertStatusCas(alertId, ACKNOWLEDGEABLE_ALERT_STATUSES);
}

/**
 * The compare-and-swap predicate for suppressing ONE alert by id (#4101). Same
 * check-then-act defect and the same fix shape as `buildAcknowledgeAlertCas`; a
 * stale suppress landing on a just-resolved alert un-resolves it.
 */
export function buildSuppressAlertCas(alertId: string) {
  return buildAlertStatusCas(alertId, SUPPRESSIBLE_ALERT_STATUSES);
}

/**
 * The one producer of `alert.suppressed` (#10573). Every suppress path — the
 * `manage_alerts` AI tool, `POST /alerts/:id/suppress` and the bulk action —
 * calls this AFTER its suppress CAS (`buildSuppressAlertCas` or the bulk
 * snapshot CAS) returned a row, so a lost race never publishes, and so every
 * producer emits the same v1 payload.
 *
 * `durationHours` is the requested mute length: the AI tool passes the duration
 * it was given; an end-time suppress derives it from `suppressedUntil`
 * (2 decimals). It is null exactly when the suppression is indefinite.
 *
 * Never throws: the suppression is already written, so a publish failure is
 * logged and reported as `false` for callers that surface a warning.
 */
export async function publishAlertSuppressed(input: {
  alert: { id: string; orgId: string; ruleId: string | null; deviceId: string | null };
  suppressedBy: string;
  suppressedUntil: Date | null;
  durationHours?: number | null;
  source: string;
  now?: Date;
}): Promise<boolean> {
  const { alert, suppressedBy, suppressedUntil, source } = input;
  const durationHours = suppressedUntil === null
    ? null
    : input.durationHours
      ?? Math.round(((suppressedUntil.getTime() - (input.now ?? new Date()).getTime()) / 3_600_000) * 100) / 100;
  try {
    await publishEvent(
      'alert.suppressed',
      alert.orgId,
      {
        alertId: alert.id,
        ruleId: alert.ruleId,
        deviceId: alert.deviceId,
        suppressedBy,
        suppressedUntil: suppressedUntil ? suppressedUntil.toISOString() : null,
        durationHours,
      },
      source,
      { userId: suppressedBy }
    );
    return true;
  } catch (error) {
    console.error(
      `[AlertService] Failed to publish alert.suppressed for alert ${alert.id} (org ${alert.orgId}, source ${source}) — `
      + 'the suppression is saved; the event is not retried:',
      error
    );
    return false;
  }
}

/** The only status an alert can be un-suppressed (restored) FROM (#8966). */
export const UNSUPPRESSIBLE_ALERT_STATUSES = ['suppressed'] as const;

/** What the unsuppress path reports when it LOSES the compare-and-swap. */
export const ALERT_UNSUPPRESS_CAS_LOST_MESSAGE =
  'Alert is no longer suppressed — it was already restored, resolved or dismissed.';

/**
 * Compare-and-swap predicate for restoring ONE suppressed alert by id (#8966) —
 * the server half of the Mute toast "Undo". A stale undo landing on an alert that
 * was since resolved/dismissed must not reopen it.
 */
export function buildUnsuppressAlertCas(alertId: string) {
  return buildAlertStatusCas(alertId, UNSUPPRESSIBLE_ALERT_STATUSES);
}

/**
 * The compare-and-swap predicate for dismissing ONE alert by id (#4293) — the last
 * single-alert transition to get one.
 *
 * What a lost race costs here is narrower than #4101 and is NOT a reopened alert:
 * because dismiss is legal from every other status, a dismiss landing on a
 * just-resolved alert is the intended outcome. The casualty is PROVENANCE. Two techs
 * dismiss the same alert; both id-only UPDATEs matched, so `dismissedAt`/`dismissedBy`
 * described whichever write landed second while BOTH callers got a 200, an ML feedback
 * emit and an audit row claiming the transition. For the terminal action, "who
 * dismissed this and when" is the field most likely to be asked about later.
 *
 * Unlike the other three transitions, dismiss has exactly ONE other write path, not
 * two: the bulk alert action. There is no correlation-group dismiss — `mutateAlerts`
 * in `routes/alerts/correlations.ts` takes only `'acknowledge' | 'resolve'`. Bulk
 * composes its predicate directly because it needs `inArray(alerts.id, ...)`, and it
 * pins each row to the exact status its snapshot saw, which is stricter than this set
 * but correct there — bulk reports a `skipped` count rather than an error, so a
 * concurrent change costs the caller a retry hint, not a refused operation.
 */
export function buildDismissAlertCas(alertId: string) {
  return buildAlertStatusCas(alertId, DISMISSIBLE_ALERT_STATUSES);
}

/**
 * The one place the CAS SHAPE lives. The four builders above differ only in which
 * statuses they admit; funnelling them through here means a change to the shape
 * (`and` → `or`, dropping the id equality) cannot land on one transition and miss
 * the other three — which is exactly how a predicate and its compiled-SQL test have
 * drifted apart in this file before.
 */
function buildAlertStatusCas(alertId: string, statuses: readonly AlertStatus[]) {
  return and(
    eq(alerts.id, alertId),
    inArray(alerts.status, [...statuses]),
  );
}

export async function resolveAlert(
  alertId: string,
  resolutionNote?: string,
  resolvedBy?: string,
  deferSubjectEffects = false,
  // AI Suggested Fixes W1: WHY it resolved. A human resolve is 'manual'; a
  // system caller that does not say is NULL, which the outcome watcher treats
  // as NOT a recovery (fail closed). See ALERT_RESOLUTION_REASONS.
  resolutionReason?: AlertResolutionReason,
  resolvedByPrincipalId?: string,
  recoveryCursor?: LeafCursors,
): Promise<boolean> {
  const reason: AlertResolutionReason | null = resolutionReason ?? ((resolvedBy || resolvedByPrincipalId) ? 'manual' : null);
  // Winner-takes-all. The status predicate IS the concurrency control: reading
  // the row first and then updating by id unconditionally lets two callers
  // both "resolve" the same alert and both run the fan-out below — the state
  // transition, the cooldown write, and an `alert.resolved` publish that
  // cancels escalations and feeds the AI triage loop guard.
  //
  // Two callers is not hypothetical: policy.compliant redelivery, the
  // auto-resolve sweep and monitorWorker can all reach the same alert, and
  // wave 3.5c makes event delivery at-least-once.
  //
  // RETURNING replaces the previous SELECT. Note it returns the POST-update
  // row: safe only because nothing below reads a column this SET writes
  // (status / resolvedAt / resolvedBy / resolvedByPrincipalId / resolutionNote /
  // resolutionReason, plus context when a recovery cursor is passed). Adding such a read
  // later would silently observe the new value.
  const [alert] = await db
    .update(alerts)
    .set({
      status: 'resolved',
      resolvedAt: new Date(),
      resolvedBy: resolvedBy ?? null,
      resolvedByPrincipalId: resolvedByPrincipalId ?? null,
      resolutionNote: resolutionNote ?? null,
      resolutionReason: reason,
      ...(recoveryCursor !== undefined ? { context: contextWithCursorSql(recoveryCursor) } : {}),
    })
    .where(buildResolveAlertCas(alertId))
    .returning();

  // Already resolved by someone else (or gone). Not an error — just not ours.
  if (!alert) return false;
  if (alert.ruleId && !isDeviceOwned(alert)) {
    console.warn('[AlertService] Skipping device cooldown on resolve', {
      alertId: alert.id, orgId: alert.orgId, ownerKind: alert.ownerKind, reason: 'alert_has_no_device',
    });
  }

  // W03 — a subject recovery under the locked sweep commits its resolution and
  // pending `alert.resolved` event TOGETHER (in the SAME outer transaction as
  // the caller's other subject writes) and does no Redis write or publication
  // here. `deferSubjectEffects` defaults to false so every OTHER caller —
  // manual resolution, checkAutoResolve, the config-policy sweep — keeps
  // today's synchronous behaviour unchanged; only Tasks 9 and 12 opt in.
  if (deferSubjectEffects && alert.subjectKey && isDeviceOwned(alert)) {
    const lifecycle = await lifecycleForAlert(alert);
    const pending: SubjectAlertDispatch = {
      eventId: randomUUID(),
      eventType: 'alert.resolved',
      siteId: await resolveDeviceSiteId(alert.deviceId),
      cooldownMinutes: lifecycle?.cooldownMinutes ?? BUILTIN_ALERT_LIFECYCLE.cooldownMinutes,
      payload: {
        alertId, ruleId: alert.ruleId, deviceId: alert.deviceId, subjectKey: alert.subjectKey, resolutionNote,
        resolvedAt: alert.resolvedAt!.toISOString(), resolvedBy: alert.resolvedBy,
        ...(alert.resolvedByPrincipalId != null ? { resolvedByPrincipalId: alert.resolvedByPrincipalId } : {}),
        resolutionReason: alert.resolutionReason ?? null,
        triggeredAt: alert.triggeredAt.toISOString(),
      },
    };
    await db.update(alerts).set({
      context: sql`jsonb_set(
    COALESCE(${alerts.context}, '{}'::jsonb) - '_subjectDispatch', '{_subjectResolutionDispatch}', ${JSON.stringify(pending)}::jsonb)`,
    }).where(eq(alerts.id, alertId));
    // #13616 — published only by a drain: tell the evaluate-device job to run one.
    noteAlertOutboxStaged();
    return true;
  }

  // Phase 6a: Record resolution state transition for flapping detection
  try {
    if (alert.ruleId && isDeviceOwned(alert)) {
      await recordStateTransition(alert.ruleId, alert.deviceId, 'resolved', alert.subjectKey ?? undefined);

    }
  } catch (error) {
    console.error(`[AlertService] Failed to record state transition for resolved alert:`, error instanceof Error ? error.message : error);
  }

  // Set a cooldown after resolution to prevent immediate re-trigger.
  // Uses the rule's configured cooldown so the condition must persist
  // beyond the cooldown window before a new alert is created.
  // Retired policy alerts are history-only and need no cooldown.
  if (alert.ruleId && isDeviceOwned(alert)) {
    const lifecycle = await lifecycleForAlert(alert);
    if (lifecycle) {
      await setCooldown(alert.ruleId, alert.deviceId, lifecycle.cooldownMinutes, alert.subjectKey ?? undefined);
    }
  }

  // Publish event — attach the device's site so site-restricted users see it.
  //
  // C2 fix: resolvedAt/resolvedBy/triggeredAt ride on the payload so a
  // subscriber never has to re-read this row to learn the resolve state —
  // a re-read on a fresh connection can observe this transaction's write
  // before it commits (the auto-resolve sweep and monitorWorker both call
  // this function from inside one `withSystemDbAccessContext` transaction
  // spanning the whole sweep). See `alertVerdictSubscriber.ts`'s contract
  // comment. Values come from `alert`, the RETURNING row this same UPDATE
  // just produced — never a second read.
  const siteId = alert.deviceId === null ? null : await resolveDeviceSiteId(alert.deviceId);
  await publishEvent(
    'alert.resolved',
    alert.orgId,
    {
      alertId,
      ruleId: alert.ruleId,
      deviceId: alert.deviceId,
      resolutionNote,
      resolvedAt: alert.resolvedAt!.toISOString(),
      resolvedBy: alert.resolvedBy,
      ...(alert.resolvedByPrincipalId != null ? { resolvedByPrincipalId: alert.resolvedByPrincipalId } : {}),
      resolutionReason: alert.resolutionReason ?? null,
      triggeredAt: alert.triggeredAt.toISOString(),
    },
    'alert-service',
    { siteId }
  );

  console.log(`[AlertService] Resolved alert ${alertId}`);
  return true;
}

/**
 * Rule-ownership condition for EVALUATION (#2128): a device is governed by the
 * standalone rules owned by its OWN org, plus the partner-wide rules (org_id
 * NULL) owned by that org's partner. Exported for the offline detector, which
 * runs the same standalone-rule sweep.
 */
export async function alertRuleOwnershipConditionForOrg(orgId: string): Promise<SQL> {
  const [ownerOrg] = await db
    .select({ partnerId: organizations.partnerId })
    .from(organizations)
    .where(eq(organizations.id, orgId))
    .limit(1);
  return alertRuleOwnershipCondition(orgId, ownerOrg?.partnerId ?? null);
}

/** {@link alertRuleOwnershipConditionForOrg} for a caller that already read the org's partner. */
function alertRuleOwnershipCondition(orgId: string, partnerId: string | null): SQL {
  if (!partnerId) {
    // Orphaned org (no partner): only its own rules apply.
    return eq(alertRules.orgId, orgId) as unknown as SQL;
  }
  // Shared with the sweep's chunk read (#13616), which must never be narrower.
  return alertRuleOwnedBy(orgId, partnerId);
}

/**
 * The rules that apply to a device, each with its template and effective
 * settings. The alert evaluation passes the policies it loaded
 * (`loadAlertEvaluationPolicies`, #14571); every other caller reads here.
 */
export async function getApplicableRules(deviceId: string, policies?: AlertEvaluationPolicies): Promise<RuleWithTemplate[]> {
  const hierarchy = hierarchyFor(deviceId, policies);
  // Get device info
  const [device] = hierarchy
    ? [hierarchy]
    : await db
      .select()
      .from(devices)
      .where(eq(devices.id, deviceId))
      .limit(1);

  if (!device) {
    return [];
  }

  // Get device's group memberships (stored ones: `hierarchy.groupIds` is every membership row)
  //
  // Execution-target field-provenance tiering — NOT gated by field provenance,
  // deliberately. An alert rule only decides what gets REPORTED about this
  // device (thresholds, severity, notification channel) — alertRules carries
  // no script/automation action, so it grants no execution capability. A
  // device that self-selects into a group via an agent-reported filter field
  // can at most pick which alert rule evaluates it (self-evasion — quieter
  // alerting for itself), never a lateral effect on another device or a code
  // execution path. Accepted risk, tracked, not gated.
  const groupIds = hierarchy
    ? [...hierarchy.groupIds]
    : (await db
      .select({ groupId: deviceGroupMemberships.groupId })
      .from(deviceGroupMemberships)
      .where(eq(deviceGroupMemberships.deviceId, deviceId))).map(g => g.groupId);

  // Build conditions for rule matching
  const targetConditions = [
    eq(alertRules.targetType, 'all'),
    and(eq(alertRules.targetType, 'org'), eq(alertRules.targetId, device.orgId)),
    and(eq(alertRules.targetType, 'site'), eq(alertRules.targetId, device.siteId)),
    and(eq(alertRules.targetType, 'device'), eq(alertRules.targetId, deviceId))
  ];

  // Add group conditions if device is in any groups
  if (groupIds.length > 0) {
    targetConditions.push(
      and(eq(alertRules.targetType, 'group'), inArray(alertRules.targetId, groupIds))
    );
  }

  // #5289 — the 'monitor' target type. A compiled monitor rule reaches a device
  // only through configuration-policy attachment, never by org/site/group
  // targeting, so the resolver is the authority on which ones apply. A monitor
  // the resolution says is DISABLED for this device contributes no rule at all.
  // `device_missing` (the device raced a delete between the check above and
  // here) contributes no monitor-target rules either — same as a genuine zero,
  // since this function already returned [] earlier if the device never
  // existed for the `device` lookup above (#5677).
  const monitorResolution = policies?.monitorResolution ?? await resolveMonitorsForDevice(deviceId, db, policies);
  const effectiveMonitors = monitorResolution.kind === 'resolved' ? monitorResolution.monitors : [];
  const enabledMonitorIds = effectiveMonitors.filter((m) => m.enabled).map((m) => m.monitorId);
  if (enabledMonitorIds.length > 0) {
    targetConditions.push(
      and(eq(alertRules.targetType, 'monitor'), inArray(alertRules.targetId, enabledMonitorIds))
    );
  }

  // Get all active rules that apply to this device: the device org's own
  // rules plus its partner's partner-wide rules (#2128).
  const ownershipCondition = hierarchy
    ? alertRuleOwnershipCondition(hierarchy.orgId, hierarchy.org?.partnerId ?? null)
    : await alertRuleOwnershipConditionForOrg(device.orgId);
  const rules = await db
    .select()
    .from(alertRules)
    .where(
      and(
        ownershipCondition,
        // The sweep's chunk read (#13616, `liveAlertRuleConditions`) uses the
        // same two conditions; it may have fewer, never more.
        eq(alertRules.isActive, true),
        isNull(alertRules.retiredAt),
        or(...targetConditions)
      )
    );

  if (rules.length === 0) {
    return [];
  }

  // Get templates for all rules
  const templateIds = [...new Set(rules.map(r => r.templateId))];
  const templates = await db
    .select()
    .from(alertTemplates)
    .where(inArray(alertTemplates.id, templateIds));

  const templateMap = new Map(templates.map(t => [t.id, t]));

  // Per-device monitor overrides (threshold tweaks, severity) come from the
  // winning ATTACHMENT, so two devices can run the same monitor at different
  // thresholds. One batched read for the managed rules in this call.
  const managedMonitorIds = [...new Set(rules.map(r => r.managedByMonitorId).filter((id): id is string => !!id))];
  const monitorDefinitionsById = new Map<string, typeof monitorDefinitions.$inferSelect>();
  if (managedMonitorIds.length > 0) {
    const defs = await db
      .select()
      .from(monitorDefinitions)
      .where(inArray(monitorDefinitions.id, managedMonitorIds));
    for (const def of defs) monitorDefinitionsById.set(def.id, def);
  }

  // Build rule-with-template objects
  const result: RuleWithTemplate[] = [];
  // One loader per device evaluation: the org and partner rows are read once
  // for all of this device's rules.
  const loadLifecycle = createLifecycleLoader();

  for (const rule of rules) {
    const template = templateMap.get(rule.templateId);
    if (!template) continue;

    const overrides = rule.overrideSettings as Record<string, unknown> | null;

    let effectiveConditions: unknown = (overrides?.conditions as unknown) ?? template.conditions;
    let effectiveSeverity =
      (overrides?.severity as 'critical' | 'high' | 'medium' | 'low' | 'info') ?? template.severity;

    if (rule.managedByMonitorId) {
      const effective = effectiveMonitors.find((m) => m.monitorId === rule.managedByMonitorId);
      const def = monitorDefinitionsById.get(rule.managedByMonitorId);
      if (effective?.overrides && def) {
        try {
          const spec = getMonitorKindSpec(def.kind);
          const base = spec.conditionSchema.parse(def.condition);
          effectiveConditions = spec.toAlertCondition(applyOverrides(spec, base, effective.overrides), { monitorId: def.id });
          effectiveSeverity =
            (effective.overrides.severity as typeof effectiveSeverity | undefined) ?? effectiveSeverity;
        } catch (error) {
          // A per-attachment override that no longer validates (the monitor's
          // kind changed under it) must NOT silently disable the monitor —
          // fall back to the compiled, un-overridden condition and say so.
          //
          // Reported to Sentry as well as the log: this is invisible to the
          // technician who set the override (it still saves fine; only
          // evaluation rejects it), so a console line nobody reads would leave
          // a device evaluating a different threshold than the UI shows,
          // indefinitely.
          console.error(
            `[AlertService] Ignoring invalid monitor override for monitor=${rule.managedByMonitorId} device=${deviceId}:`,
            error
          );
          captureException(error, undefined, {
            area: 'monitors',
            issue: 'invalid_monitor_override',
            monitorId: rule.managedByMonitorId,
            deviceId,
          });
        }
      }
    }

    const monitor = rule.managedByMonitorId
      ? monitorDefinitionsById.get(rule.managedByMonitorId) ?? null
      : null;
    // ALWAYS the device's org: a partner-wide monitor's compiled template is
    // shared by every org, so its lifecycle cannot be resolved at compile time.
    const lifecycle = await loadLifecycle({ rule, template, monitor, deviceOrgId: device.orgId });

    result.push({
      rule,
      template,
      effectiveConditions,
      effectiveSeverity,
      effectiveCooldownMinutes: lifecycle.cooldownMinutes,
      lifecycle,
      notificationChannelIds: (overrides?.notificationChannelIds as string[]) ?? [],
      escalationPolicyId: overrides?.escalationPolicyId as string | undefined,
      monitor,
    });
  }

  return result;
}

/**
 * Which rules one `evaluateDeviceAlerts` pass is responsible for (#6353).
 *
 * `device_sweep` is the per-device alert worker job: every rule EXCEPT
 * `network_check` monitors, which have no per-device verdict (one probe per
 * org, read back off `network_monitor_results`) and would otherwise raise one
 * alert per online device the policy reaches, and `disk_runway` monitors
 * (#13090), whose evidence changes once a day and which must also be
 * evaluated for offline devices.
 *
 * `network_check` is the device-independent sweep
 * (`services/monitors/networkCheckAlertSweep.ts`): ONLY the `network_check`
 * monitors in `monitorIds` — the checks this device is the resolved alert
 * device for — evaluated whether or not the device is online.
 *
 * `disk_runway` is the nightly pass after each org's stored volume forecasts
 * (`services/monitors/diskRunway/orgSweep.ts`): ONLY `disk_runway` monitors,
 * evaluated whether or not the device is online.
 */
type DeviceEvaluationMode =
  | { kind: 'device_sweep' }
  | {
    kind: 'network_check'; monitorIds: ReadonlySet<string>; policies?: AlertEvaluationPolicies;
    /** Filled with the checks whose rule failed (each already reported). */
    failedMonitorIds: Set<string>;
  }
  | { kind: 'disk_runway' }
  | { kind: 'offline_backup' };

/**
 * What one pass does with one applicable rule. `count_only` skips the
 * evaluation but still counts the monitor as evaluated: the per-device sweep
 * does that for the kinds another pass owns, or its detach scan would close
 * their open episode as `monitor_detached` every minute. Which kinds those are
 * comes from `monitorEvaluationPass.ts`, shared with the stale-alert marker
 * (#13532). Exported for the test that checks both for every kind.
 */
type RuleDisposition = 'evaluate' | 'count_only' | 'skip';

export function ruleDisposition(
  mode: DeviceEvaluationMode,
  rule: Pick<RuleWithTemplate['rule'], 'managedByMonitorId'>,
  monitor: (Pick<NonNullable<RuleWithTemplate['monitor']>, 'kind'> & { condition?: unknown }) | null,
): RuleDisposition {
  const kind = monitor?.kind;
  switch (mode.kind) {
    case 'device_sweep':
      return hasOwnEvaluationPass(kind) ? 'count_only' : 'evaluate';
    case 'network_check':
      return kind === 'network_check' && !!rule.managedByMonitorId && mode.monitorIds.has(rule.managedByMonitorId)
        ? 'evaluate'
        : 'skip';
    case 'disk_runway':
      return kind === 'disk_runway' ? 'evaluate' : 'skip';
    case 'offline_backup':
      // The other checks of the kind are counted, so that the detach scan leaves them alone.
      if (kind !== 'backup_continuity') return 'skip';
      return (monitor?.condition as { check?: unknown } | null | undefined)?.check === OFFLINE_BACKUP_CHECK ? 'evaluate' : 'count_only';
  }
}

/** The passes that see every monitor of the kinds they look at, and so can tell which no longer apply. */
const scansForDetached = (mode: DeviceEvaluationMode) => mode.kind === 'device_sweep' || mode.kind === 'offline_backup';

/**
 * Evaluate all rules for a device and create alerts as needed
 * Returns list of created alert IDs
 */
export async function evaluateDeviceAlerts(deviceId: string): Promise<string[]> {
  return evaluateDeviceAlertsInMode(deviceId, { kind: 'device_sweep' });
}

/**
 * #13899 — evaluate only the age check of the `backup_continuity` monitors, for
 * a device the per-device sweep leaves out because it is not online. Same
 * pipeline; the detach scan looks at the episodes of that kind only, because no
 * other rule was looked at.
 */
export async function evaluateOfflineBackupAlertsForDevice(deviceId: string): Promise<string[]> {
  return evaluateDeviceAlertsInMode(deviceId, { kind: 'offline_backup' });
}

/**
 * #6353 — evaluate the `network_check` monitors in `monitorIds` for the device
 * the sweep resolved as their alert device. Same pipeline as the per-device
 * sweep (episode seam, cooldown, flapping, dedupe per rule+device) so the alert
 * is indistinguishable from any other monitor alert; only the rule selection
 * and the detach scan differ. The device may be OFFLINE — that is the point.
 *
 * `policies` is what the sweep read to choose this device (#14572); the
 * evaluation acts on it instead of reading the device's policy again.
 *
 * The sweep holds one transaction for the whole organization, so each check
 * runs in its own savepoint (#14949): one that fails is reported, rolled back
 * alone and named in `failedMonitorIds`, because it was NOT evaluated.
 */
export async function evaluateNetworkCheckAlertsForDevice(
  deviceId: string,
  monitorIds: ReadonlySet<string>,
  policies?: AlertEvaluationPolicies,
): Promise<{ alertIds: string[]; failedMonitorIds: ReadonlySet<string> }> {
  const failedMonitorIds = new Set<string>();
  if (monitorIds.size === 0) return { alertIds: [], failedMonitorIds };
  const alertIds = await evaluateDeviceAlertsInMode(deviceId, { kind: 'network_check', monitorIds, policies, failedMonitorIds });
  return { alertIds, failedMonitorIds };
}

/**
 * #13090 — evaluate the `disk_runway` monitors for one device after the
 * nightly forecast for `today` (the UTC day the scan ran for, which the
 * handler counts days from). Same pipeline as the per-device sweep (subject
 * path, cooldown, dedupe per rule+device+volume); only the rule selection and
 * the detach scan differ. The device may be OFFLINE: only this pass can close
 * its alert. Must run with no DB context held, so each rule's transaction is
 * top-level and the caller can drain the subject outbox after it returns.
 */
export async function evaluateDiskRunwayAlertsForDevice(deviceId: string, today: string): Promise<string[]> {
  if (hasDbAccessContext()) {
    throw new Error('evaluateDiskRunwayAlertsForDevice must run with no DB context held');
  }
  return runWithDiskRunwayDay(today, () => evaluateDeviceAlertsInMode(deviceId, { kind: 'disk_runway' }));
}

/**
 * #10859 — DB context scoping.
 *
 * This evaluator opens its OWN short system contexts, one per unit of work:
 * the rule lookup and open-episode read (`alertEvaluation.prelude`), and each rule
 * (`alertEvaluation.rule`); each detach runs in its own isolated call.
 * The alert worker calls it with no ambient context. It used to wrap the whole
 * call in one, which kept a pooled connection in an open transaction across
 * all of a device's ~13 managed rules: 2–6 s per device, enough to pin the
 * request pool. Now a connection is held for one rule at a time and released
 * between rules.
 *
 * Called INSIDE a context (the network_check sweep, integration tests), every
 * `withSystemDbAccessContext` below joins the caller's transaction, so those
 * callers keep their single-transaction behaviour. The network_check sweep's
 * rules are the exception: each is a savepoint in it (#14949).
 *
 * What depends on a transaction boundary, and where it now falls:
 *   - The subject branch's savepoint and `pg_advisory_xact_lock` sit inside the
 *     rule's own context, so the lock is held until that rule commits. It used
 *     to be held until the whole device committed.
 *   - The subject outbox (`subjectAlertOutbox`) is drained by the worker after
 *     this function returns, which is after every rule context has committed,
 *     when the evaluation staged something (#13616, `alertOutboxStaging.ts`).
 *     Drain-after-commit still holds.
 *   - The legacy path's episode latch and `createAlert` share one rule
 *     context, so their relative ordering is unchanged.
 *   - Rules do not read each other's uncommitted writes. Each rule's writes are
 *     keyed by its own rule and monitor ids.
 *
 * A SQL error in one rule now rolls back only that rule. Inside the old outer
 * transaction it aborted the transaction, so every later rule and the detach
 * scan failed too.
 */
async function evaluateDeviceAlertsInMode(deviceId: string, mode: DeviceEvaluationMode): Promise<string[]> {
  const prelude = await withSystemDbAccessContext(async () => {
    // Re-check the sweep's eligibility filter at run time (live org, not Quick
    // Support, not the holding org, device not ephemeral): a queued job may
    // outlive the state it was queued under.
    if (!(await isDeviceEligibleForAlertEvaluation(deviceId))) {
      return null;
    }

    // #14571 — the device's groups and policy assignments, read once and used
    // by the maintenance check, the rule lookup and the monitor resolution.
    // For this evaluation only: a change made after this read counts from the
    // next one.
    const policies = (mode.kind === 'network_check' ? mode.policies : undefined)
      ?? await loadAlertEvaluationPolicies(deviceId);

    // Match policy maintenance semantics before any monitor evaluation can
    // create an alert, subject alert, episode or escalation. Component recovery
    // shares this evaluator, so it must still run without admitting new breaches.
    const maintenance = await resolveMaintenanceConfigForDevice(deviceId, policies);
    let suppressAlerts = false;
    if (maintenance) {
      const status = isInMaintenanceWindow(maintenance);
      suppressAlerts = status.active && status.suppressAlerts;
    }

    const applicableRules = await getApplicableRules(deviceId, policies);

    // #13610 — the detach scan's open-episode read rides in this context, so a
    // device with no rules and no open episode costs one transaction per sweep.
    // `null` = not read (suppressed, or another mode) or the read failed.
    const openEpisodes = scansForDetached(mode) && !suppressAlerts
      ? await readOpenMonitorEpisodes(deviceId, mode.kind === 'offline_backup' ? 'backup_continuity' : undefined)
      : null;

    if (applicableRules.length === 0) {
      return { suppressAlerts, applicableRules, device: null, openEpisodes };
    }

    // Get device info for template interpolation
    const [device] = await db
      .select()
      .from(devices)
      .where(eq(devices.id, deviceId))
      .limit(1);

    if (!device) {
      return null;
    }

    return { suppressAlerts, applicableRules, device, openEpisodes };
  }, 'alertEvaluation.prelude');

  if (!prelude) {
    return [];
  }
  if (!prelude.device) {
    // #13081 — no rule applies any more (the device's last monitor was
    // detached, or its only policy was unassigned or deactivated). Every open
    // episode left on it belongs to a monitor that stopped applying, so the
    // detach scan still runs and resolves their alerts; returning before it
    // left them open forever. A failed monitor resolution throws above, so an
    // empty list here is a real zero.
    // #13610 — only when the prelude found an open episode.
    if (prelude.openEpisodes && prelude.openEpisodes.length > 0) {
      await detachUnresolvedMonitors(deviceId, new Set(), prelude.openEpisodes);
    }
    return [];
  }
  const { suppressAlerts, applicableRules, device, openEpisodes } = prelude;

  const createdAlerts: string[] = [];
  // #5290 — every monitor the sweep actually evaluated for this device. Any
  // monitor_device_state row NOT in this set has stopped resolving to the
  // device (attachment removed, policy unassigned, attachment disabled), which
  // closes its open episode as `monitor_detached` after the loop.
  const evaluatedMonitorIds = new Set<string>();
  let ruleFailures = 0;
  let firstRuleError: unknown;

  const evidenceRuleIds = new Set(applicableRules.filter(({ rule, monitor, effectiveConditions }) => {
    if (suppressAlerts || isSubjectMonitorKind(monitor?.kind)) return false;
    if (ruleDisposition(mode, rule, monitor) !== 'evaluate') return false;
    return evidenceLeafPaths(effectiveConditions).length > 0;
  }).map(({ rule }) => rule.id));
  let closedCursors = new Map<string, ClosedCursorEntry>();
  let cursorReadFailed = false;
  if (evidenceRuleIds.size > 0) {
    try {
      closedCursors = await withSystemDbAccessContext(
        () => readClosedCursors(deviceId, [...evidenceRuleIds]),
        'alertEvaluation.cursors',
      );
    } catch (error) {
      cursorReadFailed = true;
      console.error(`[AlertService] Failed to read re-arm cursors for device=${deviceId}:`, error);
      captureException(error, undefined, { errorId: 'alert-rearm-cursor-read-failed', deviceId });
    }
  }

  for (const applicable of applicableRules) {
    const { rule, monitor } = applicable;
    // Subject monitors still evaluate recovery during maintenance; new breaches remain suppressed.
    if (suppressAlerts && !isSubjectMonitorKind(monitor?.kind)) continue;
    // #6353 — a network_check has ONE verdict per org, evaluated by the
    // device-independent sweep on the check's alert device; #13090 — a
    // disk_runway monitor is evaluated by the nightly pass after each
    // forecast. The per-device sweep skips both (but still counts them as
    // evaluated, or the detach scan below would close their open episode
    // every minute); each of those passes evaluates nothing else.
    const disposition = ruleDisposition(mode, rule, monitor);
    if (disposition === 'count_only') {
      if (rule.managedByMonitorId) evaluatedMonitorIds.add(rule.managedByMonitorId);
      continue;
    }
    if (disposition === 'skip') continue;

    // #10859 — counted BEFORE the evaluation. The monitor resolves to this
    // device whether or not its evaluation succeeds. Counting it only on
    // success let a failed rule's open episode be closed as
    // `monitor_detached` by the detach scan, which now commits in its own
    // context instead of rolling back with the failed rule.
    if (rule.managedByMonitorId && monitor) evaluatedMonitorIds.add(rule.managedByMonitorId);

    const isEvidenceRule = evidenceRuleIds.has(rule.id);
    if (isEvidenceRule && cursorReadFailed) {
      // A failed lookup is not a monitor detachment or an unanchored evaluation.
      if (rule.managedByMonitorId) evaluatedMonitorIds.add(rule.managedByMonitorId);
      continue;
    }

    // The catch sits OUTSIDE the rule's context so that a failure the context
    // itself raises (a SQL error poisons the transaction, so its COMMIT
    // throws) costs only this rule, never the rest of the device's rules.
    try {
      const evaluateRule = () => evaluateRuleForDevice({
        applicable, deviceId, device, suppressAlerts, evaluatedMonitorIds,
        closedCursor: isEvidenceRule ? { entry: closedCursors.get(rule.id) } : undefined,
      });
      const ruleAlertIds = mode.kind === 'network_check' && hasDbAccessContext()
        ? await withDbTransaction(evaluateRule)
        : await withSystemDbAccessContext(evaluateRule, 'alertEvaluation.rule');
      createdAlerts.push(...ruleAlertIds);
    } catch (error) {
      ruleFailures++;
      firstRuleError ??= error;
      if (mode.kind === 'network_check' && rule.managedByMonitorId) mode.failedMonitorIds.add(rule.managedByMonitorId);
      console.error(`[AlertService] Error evaluating rule ${rule.id} for device ${deviceId}:`, error);
      // Also the only guard around the hardware subject transaction (W03):
      // report it, or a recurring failure silently stops hardware alerts.
      captureException(error, undefined, {
        errorId: 'alert-rule-evaluation-failed',
        ruleId: rule.id,
        deviceId,
      });
    }
  }

  // Only the per-device sweep saw every monitor that resolves to this device.
  // The offline_backup pass saw every backup monitor, and its open episodes are
  // those of that kind; the network_check and disk_runway passes saw a subset
  // and must not detach the rest.
  // The open episodes come from the prelude's snapshot (#13610): a monitor
  // evaluated above is skipped whatever its episode did meanwhile, and
  // detachMonitorFromDevice is a no-op on an episode closed since.
  if (scansForDetached(mode) && !suppressAlerts && openEpisodes) {
    await detachUnresolvedMonitors(deviceId, evaluatedMonitorIds, openEpisodes);
  }

  // #13090 — the nightly pass counts a device whose disk_runway rule failed
  // (each failure is already reported above), so the device is not read as
  // evaluated. Thrown after every rule ran: one bad rule still costs only itself.
  if (mode.kind === 'disk_runway' && ruleFailures > 0) {
    throw new Error(
      `disk_runway evaluation failed for device ${deviceId} (${ruleFailures} rule(s))`,
      { cause: firstRuleError },
    );
  }

  return createdAlerts;
}

/**
 * One rule's whole evaluation for one device: one unit of work, run inside its
 * own system context by {@link evaluateDeviceAlertsInMode}. Returns the alert
 * ids it created. They are reported only once the context has committed, so an
 * id from a rolled-back rule never reaches the caller.
 */
async function evaluateRuleForDevice(input: {
  applicable: RuleWithTemplate;
  deviceId: string;
  device: typeof devices.$inferSelect;
  suppressAlerts: boolean;
  evaluatedMonitorIds: Set<string>;
  /**
   * Set for an evidence rule (one with an evidence leaf): the rule's most
   * recently closed episode cursor, if any. The trigger then only counts
   * evidence ingested after that episode closed.
   */
  closedCursor?: { entry: ClosedCursorEntry | undefined };
}): Promise<string[]> {
  const { applicable, deviceId, device, suppressAlerts, evaluatedMonitorIds, closedCursor } = input;
  const { rule, template, effectiveConditions, effectiveSeverity, effectiveCooldownMinutes, lifecycle, monitor } = applicable;
  const isEvidenceRule = closedCursor !== undefined;

  // Evaluate conditions. The re-arm gate decides whether the NEXT episode may
  // open, so it reads the current lifecycle, not the closed alert's snapshot:
  // "a later settings change affects the next episode".
  const result = isEvidenceRule
    ? await evaluateConditions(effectiveConditions, deviceId, triggerEvaluateOptions(closedCursor?.entry, lifecycle))
    : await evaluateConditions(effectiveConditions, deviceId);

  // W03 Task 10 — a hardware/RAID leaf reports per-COMPONENT evidence
  // instead of one device-level verdict. Its whole reconciliation
  // (create/recover, episode allocation/adoption, the final observation)
  // runs inside one savepoint under an advisory lock so concurrent sweeps
  // cannot close an episode between another sweep's creation and its
  // ownership claim — and, critically, so nothing it does (publish,
  // Redis write, correlation enqueue) can escape before the CALLER's
  // transaction commits. Since #10859 that is this rule's own context, which
  // also releases the advisory lock when it commits. Task 10's outbox drains
  // the staged envelope only after that commit. This branch never falls
  // through to the legacy NULL-subject block below.
  if (result.subjects !== undefined) {
    if (rule.managedByMonitorId) evaluatedMonitorIds.add(rule.managedByMonitorId);
    const subjectAlertIds: string[] = [];
    await withDbTransaction(async () => {
      await db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`hardware-subject:${rule.id}:${deviceId}`}, 0))`);
      const evidence = await evaluateConditions(effectiveConditions, deviceId);
      if (evidence.subjects === undefined) {
        throw new Error('Subject evidence disappeared during evaluation');
      }
      const observation = await evaluateSubjectAlerts({
        rule: {
          ...rule,
          overrideSettings: {
            ...(rule.overrideSettings as Record<string, unknown> | null),
            severity: effectiveSeverity,
            cooldownMinutes: effectiveCooldownMinutes,
          },
        },
        template, device, monitor, lifecycle, evidence: {
          ...evidence,
          subjects: suppressAlerts
            ? evidence.subjects.filter(subject => subject.status !== 'breaching')
            : evidence.subjects,
          createdAlertIds: subjectAlertIds,
        },
      });
      if (monitor && !suppressAlerts) {
        await recordMonitorEvaluation({ monitor, deviceId, orgId: device.orgId, observation });
      }
      // #13177 — an open disk_runway alert's dated message follows the stored
      // forecast. Text only, nothing outbound; from the unfiltered evidence, so
      // a maintenance window does not block it (it opens nothing). Inside the
      // rule's transaction on purpose: a failure fails this rule (rolling back
      // its opens and recoveries with it), so the nightly job counts the
      // device and its retry repeats the whole rule.
      if (monitor?.kind === 'disk_runway') {
        await refreshOpenDiskRunwayAlertMessages({
          ruleId: rule.id, deviceId, messageTemplate: template.messageTemplate, subjects: evidence.subjects,
        });
      }
    });
    return subjectAlertIds;
  }

  if (suppressAlerts) return [];

  // #5290 — the episode seam sits HERE, after the evaluation and BEFORE
  // createAlert, on purpose:
  //   * cooldown and flapping (both inside createAlert) gate the ALERT but
  //     never the episode — noise controls cannot hide a loop;
  //   * the escalation latch and its pause are durable before createAlert
  //     publishes `alert.triggered`, so the compiled response automation
  //     can never be queued between the latch and the pause;
  //   * a non-triggering evaluation, which today does nothing at all, now
  //     closes the open episode.
  let episodeId: string | null = null;
  if (rule.managedByMonitorId && monitor) {
    try {
      const observation: MonitorObservation = result.triggered
        ? 'breach'
        : result.dataState === 'unknown'
          ? 'unknown'
          : 'ok';
      const outcome = await recordMonitorEvaluation({
        monitor,
        deviceId,
        // ALWAYS the DEVICE's org (#5290): a partner-wide monitor has no
        // org of its own and its episodes are org-scoped.
        orgId: device.orgId,
        observation,
      });
      episodeId = outcome.episodeId;
      // `needsEscalationAlert` retries an alert that the latch failed to
      // raise earlier — the pause is already durable, so without the retry
      // the device's responses stay held with nothing telling a human why.
      if ((outcome.latched || outcome.needsEscalationAlert) && outcome.episodeId) {
        await fireEscalationLatch({
          monitor,
          deviceId,
          orgId: device.orgId,
          episodeId: outcome.episodeId,
          episodesInWindow: outcome.episodesInWindow,
        });
      }
    } catch (error) {
      // Episode bookkeeping must never cost the device its alert.
      console.error(
        `[AlertService] Episode bookkeeping failed for monitor=${rule.managedByMonitorId} device=${deviceId}:`,
        error
      );
      captureException(error, undefined, {
        area: 'monitors',
        issue: 'episode_record_failed',
        monitorId: rule.managedByMonitorId,
        deviceId,
      });
    }
  }

  if (!result.triggered) return [];

  if (isEvidenceRule) {
    try {
      // In a savepoint, with the catch outside: a SQL error caught in this
      // transaction would take the alert below with it (#14965).
      await withDbTransaction(() => advanceOpenRuleCursors(rule.id, deviceId, result.evidenceWatermarks!));
    } catch (error) {
      console.error(`[AlertService] Failed to advance re-arm cursor for rule=${rule.id} device=${deviceId}:`, error);
      captureException(error, undefined, {
        errorId: 'alert-rearm-cursor-advance-failed', ruleId: rule.id, deviceId,
      });
    }
  }

  // Build template context. #10740 — met-handler text is not on
  // result.context; attach it before interpolation so {{description}}
  // and {{conditionsMet}} render. The alert row below still stores
  // conditionsMet as the array.
  const templateContext = withMetConditionDescriptions(
    {
      deviceName: device.displayName || device.hostname,
      hostname: device.hostname,
      osType: device.osType,
      osVersion: device.osVersion,
      ruleName: rule.name,
      severity: effectiveSeverity,
      ...result.context,
    },
    result.conditionsMet,
  );

  // Interpolate title and message
  const title = interpolateTemplate(template.titleTemplate, templateContext);
  const message = interpolateTemplate(template.messageTemplate, templateContext);

  // Create alert — ALWAYS in the DEVICE's org (alerts.org_id NOT NULL):
  // a partner-wide rule (#2128) has no org of its own, and for org-owned
  // rules device.orgId is identical to rule.orgId by the ownership match
  // above. Notifications then route via the firing org's own channels.
  const alertId = await createAlert({
    ruleId: rule.id,
    deviceId,
    orgId: device.orgId,
    severity: effectiveSeverity,
    title,
    message,
    // #5289 — provenance, so the alert links to the authored monitor
    // rather than to the compiled rule the technician never sees.
    monitorId: rule.managedByMonitorId ?? null,
    kind: monitor?.kind ?? null,
    episodeId,
    resolvedLifecycle: lifecycle,
    monitorCompiledHash: monitor?.compiledHash ?? null,
    ...(isEvidenceRule ? { lifecycle: { cursor: result.evidenceWatermarks } } : {}),
    context: {
      ...result.context,
      conditionsMet: result.conditionsMet,
      conditionsNotMet: result.conditionsNotMet,
      templateId: template.id,
      cooldownMinutes: effectiveCooldownMinutes
    }
  });

  if (!alertId) return [];

  if (episodeId) {
    // In a savepoint: a SQL error caught without one would roll back the alert
    // stored above (#14965). recordMonitorEvaluation repairs the link on the
    // next breaching run.
    const linkedEpisodeId = episodeId;
    await withDbTransaction(() => linkEpisodeAlert(linkedEpisodeId, alertId)).catch((error) => {
      console.error(
        `[AlertService] Failed to link alert ${alertId} to episode ${episodeId}:`,
        error
      );
      // Reported as well as logged: a run of these silently degrades the
      // episode → alert traceability the Activity tab is built on, and
      // nothing else would ever notice the pattern.
      captureException(error, undefined, {
        area: 'monitors',
        issue: 'episode_alert_link_failed',
        episodeId,
        alertId,
      });
    });
  }
  return [alertId];
}

/**
 * #13610 — the detach scan's read: the monitors with an open episode on this
 * device (`monitor_device_state_device_idx`). Runs inside the caller's held
 * context (the prelude). Returns `null` when the read fails, reported and
 * not thrown, so the sweep goes on without a detach scan as before. The
 * catch sits outside `withDbTransaction` so a SQL error stops at its
 * savepoint instead of poisoning the prelude.
 */
async function readOpenMonitorEpisodes(deviceId: string, kind?: MonitorKind): Promise<Array<{ monitorId: string }> | null> {
  try {
    return await withDbTransaction(
      () => db
        .select({ monitorId: monitorDeviceState.monitorId })
        .from(monitorDeviceState)
        // Shared with the sweep's chunk read (#13616).
        .where(and(
          openMonitorEpisodeCondition(deviceId),
          kind ? inArray(monitorDeviceState.monitorId, db.select({ id: monitorDefinitions.id }).from(monitorDefinitions).where(eq(monitorDefinitions.kind, kind))) : undefined,
        )),
    );
  } catch (error) {
    console.error(`[AlertService] Failed to read open monitor episodes for device ${deviceId}:`, error);
    captureException(error, undefined, {
      area: 'monitors',
      issue: 'episode_detach_failed',
      deviceId,
    });
    return null;
  }
}

/**
 * #5290 — close the open episode of every monitor that still has state for this
 * device but no longer resolves to it. One indexed read per sweep
 * (`monitor_device_state_device_idx`).
 *
 * #13610 — the open episodes are read by the prelude
 * (`readOpenMonitorEpisodes`) and passed in; this only detaches.
 *
 * #13081 — each monitor is detached on its own, caught outside its isolated
 * call: `detachMonitorAndRetireAlerts` publishes `alert.resolved` and writes
 * cooldown state as it goes, so one failing monitor must neither roll back
 * the others after their events went out nor stop the rest of the device's
 * clean-up. The failed pair keeps its episode open and is retried next sweep.
 */
async function detachUnresolvedMonitors(
  deviceId: string,
  evaluatedMonitorIds: Set<string>,
  open: Array<{ monitorId: string }>,
): Promise<void> {
  for (const row of open) {
    if (evaluatedMonitorIds.has(row.monitorId)) continue;
    try {
      await detachMonitorAndRetireAlerts(row.monitorId, deviceId);
    } catch (error) {
      console.error(
        `[AlertService] Failed to detach monitor ${row.monitorId} from device ${deviceId}:`,
        error,
      );
      captureException(error, undefined, {
        area: 'monitors',
        issue: 'episode_detach_failed',
        deviceId,
        monitorId: row.monitorId,
      });
    }
  }
}

export const MONITOR_DETACHED_RESOLUTION_NOTE =
  'Resolved automatically: the monitor no longer applies to this device (removed from its policy, or the policy was unassigned or deactivated).';

/**
 * #13081 — the monitor no longer resolves to this device: close its open
 * episode AND resolve its open alerts on the device, `source_retired`, in one
 * transaction. Without the second half the alert stayed open forever: nothing
 * evaluates a detached monitor again, so auto-resolve never fires.
 *
 * Same contract as hardware retirement (`hardwareHealth/retire.ts`): every
 * open alert of the pair is resolved whatever its lifecycle (requires-human
 * included: the source is gone, there is nothing left to recover), and a
 * subject alert's recovery envelope is staged in the retirement outbox in the
 * same transaction, published only after commit by `drainRetirementOutbox`.
 * A device-level alert takes resolveAlert's synchronous path, as the
 * auto-resolve sweep does inside its own transaction. If anything here fails,
 * the episode stays open too, so the next sweep retries the pair.
 *
 * Caller: the per-device sweep's detach scan (`detachUnresolvedMonitors`),
 * which catches each call on its own. Not the network-check sweep: a check's
 * alert device can move between sweeps while the check is still failing
 * (`monitors/networkCheckAlertDevice.ts`), and the monitor has not stopped
 * applying then, so that sweep only closes the old device's episode.
 */
export async function detachMonitorAndRetireAlerts(
  monitorId: string,
  deviceId: string,
  now: Date = new Date(),
): Promise<{ resolved: number }> {
  return withSystemDbAccessContextIsolated(async () => {
    await detachMonitorFromDevice(monitorId, deviceId, now);
    const open = await db
      .select({ id: alerts.id, subjectKey: alerts.subjectKey })
      .from(alerts)
      .where(and(
        eq(alerts.monitorId, monitorId),
        eq(alerts.deviceId, deviceId),
        inArray(alerts.status, [...RESOLVABLE_ALERT_STATUSES]),
      ));
    let resolved = 0;
    for (const alert of open) {
      if (!await resolveAlert(alert.id, MONITOR_DETACHED_RESOLUTION_NOTE, undefined, true, 'source_retired')) continue;
      if (alert.subjectKey) await stageRetiredSubjectResolution(alert.id);
      resolved++;
    }
    return { resolved };
  });
}

/**
 * Check all open alerts for auto-resolution
 * Returns count of resolved alerts
 */
export async function checkAllAutoResolve(orgId?: string): Promise<number> {
  // Get open alerts (optionally filtered by org)
  // #5290 — a requires-human alert is never auto-resolved, so it is excluded in
  // the SELECT rather than skipped per-row: the sweep must not even load it.
  const conditions = [inArray(alerts.status, [...RESOLVABLE_ALERT_STATUSES]), eq(alerts.requiresHuman, false)];
  if (orgId) {
    conditions.push(eq(alerts.orgId, orgId));
  }

  const activeAlerts = await db
    .select({ id: alerts.id })
    .from(alerts)
    .where(and(...conditions));

  let resolvedCount = 0;

  for (const alert of activeAlerts) {
    try {
      const resolved = await checkAutoResolve(alert.id);
      if (resolved) {
        resolvedCount++;
      }
    } catch (error) {
      console.error(`[AlertService] Error checking auto-resolve for alert ${alert.id}:`, error);
    }
  }

  return resolvedCount;
}

/**
 * Get alert statistics for an organization
 */
export async function getAlertStats(orgId: string): Promise<{
  active: number;
  acknowledged: number;
  resolved: number;
  suppressed: number;
  bySeverity: Record<string, number>;
}> {
  const allAlerts = await db
    .select({
      status: alerts.status,
      severity: alerts.severity
    })
    .from(alerts)
    .where(eq(alerts.orgId, orgId));

  const stats = {
    active: 0,
    acknowledged: 0,
    resolved: 0,
    suppressed: 0,
    bySeverity: {} as Record<string, number>
  };

  for (const alert of allAlerts) {
    // Count by status
    if (alert.status === 'active') stats.active++;
    else if (alert.status === 'acknowledged') stats.acknowledged++;
    else if (alert.status === 'resolved') stats.resolved++;
    else if (alert.status === 'suppressed') stats.suppressed++;

    // Count by severity (only for active/acknowledged)
    if (alert.status === 'active' || alert.status === 'acknowledged') {
      stats.bySeverity[alert.severity] = (stats.bySeverity[alert.severity] || 0) + 1;
    }
  }

  return stats;
}
