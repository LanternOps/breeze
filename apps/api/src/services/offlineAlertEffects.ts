/** Offline-only durable alert admission. DB preparation and admission never await Redis. */
import { and, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import { DEFAULT_ALERT_COOLDOWN_MINUTES } from '@breeze/shared';
import { db, withSystemDbAccessContext } from '../db';
import { alerts, alertRules, alertTemplates, devices, offlineTransitionEffects as effects, type OfflineEffect } from '../db/schema';
import { alertRuleOwnershipConditionForOrg, getApplicableRules } from './alertService';
import { createLifecycleLoader, hasMalformedLegacyCooldownOverride } from './alertLifecycle/resolve';
import { interpolateTemplate } from './alertConditions';
import { resolveMaintenanceConfigForDevice, isInMaintenanceWindow } from './featureConfigResolver';
import { getRedisConnection } from './redis';
import { enqueueAlertCorrelation } from '../jobs/alertCorrelation';
import { finishOfflineEffect, insertOfflineEffect, liveLease, lockCurrentOfflineObservation, offlineEffectId, withOfflineEffectLease } from './offlineEffectsStore';
import type { OfflineObservation, OfflineRulePlan } from './offlineEffectsTypes';
import { applyOfflineAlertPostprocess, readOfflineAlertRedisSuppression } from './offlineAlertPostprocess';
import { noticesDueAfterInsert } from './alertNotices/marks';

function hasOfflineCondition(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasOfflineCondition);
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return v.type === 'offline' || (Array.isArray(v.conditions) && v.conditions.some(hasOfflineCondition));
}

function offlineMonitorDeadline(observation: OfflineObservation, rule: OfflineRulePlan): Date {
  const { durationMinutes } = rule.conditions as { durationMinutes: number };
  if (!Number.isFinite(durationMinutes) || durationMinutes <= 0) throw new Error('Invalid offline monitor duration');
  return new Date(new Date(observation.observedLastSeenAt).getTime() + durationMinutes * 60_000 + 1);
}

/**
 * Proof-of-presence for the conversion prerequisite check (W05c1). True only
 * because getApplicableRules resolves monitors for the offline device (#6342);
 * conversion/prerequisites.test.ts pins that call here and its delegation to
 * resolveMonitorsForDevice in alertService.
 */
export const OFFLINE_EFFECTS_RESOLVE_MONITORS = true;

export async function expandOfflineAlertPlan(effect: OfflineEffect): Promise<string[]> {
  const payload = effect.payload;
  if (payload.type !== 'alert-plan') throw new Error('Expected alert plan');
  const children: string[] = [];
  await withOfflineEffectLease(effect, async () => {
    const device = await lockCurrentOfflineObservation(payload.observation);
    if (!device) return finishOfflineEffect(effect);
    const ownership = await alertRuleOwnershipConditionForOrg(device.orgId);
    const rules = await db.select({ rule: alertRules, template: alertTemplates }).from(alertRules)
      .innerJoin(alertTemplates, eq(alertRules.templateId, alertTemplates.id))
      .where(and(ownership, eq(alertRules.isActive, true), isNull(alertRules.retiredAt), or(
        eq(alertRules.targetType, 'all'),
        and(eq(alertRules.targetType, 'org'), eq(alertRules.targetId, device.orgId)),
        and(eq(alertRules.targetType, 'site'), eq(alertRules.targetId, device.siteId)),
        and(eq(alertRules.targetType, 'device'), eq(alertRules.targetId, device.id)),
      )));
    const plans: OfflineRulePlan[] = [];
    const loadLifecycle = createLifecycleLoader();
    for (const { rule, template } of rules) {
      const overrides = rule.overrideSettings as Record<string, unknown> | null;
      const conditions = overrides?.conditions ?? template.conditions;
      if (!hasOfflineCondition(conditions)) continue;
      plans.push({
        ruleId: rule.id, name: rule.name, templateId: template.id,
        conditions, severity: (overrides?.severity as OfflineRulePlan['severity']) ?? template.severity,
        titleTemplate: template.titleTemplate, messageTemplate: template.messageTemplate,
        // Throwing here would fail the whole plan and starve this rule's siblings.
        cooldownMinutes: hasMalformedLegacyCooldownOverride(rule)
          ? null
          : (await loadLifecycle({ rule, template, deviceOrgId: device.orgId })).cooldownMinutes,
      });
    }
    // Reuse effective monitor resolution, including disabled attachments,
    // tenant ownership, and per-device duration/severity overrides.
    const applicable = await getApplicableRules(device.id);
    for (const { rule, template, monitor, effectiveConditions, effectiveSeverity, effectiveCooldownMinutes } of applicable) {
      if (rule.targetType !== 'monitor' || monitor?.kind !== 'offline') continue;
      plans.push({
        ruleId: rule.id, monitorId: monitor.id, name: rule.name, templateId: template.id,
        conditions: effectiveConditions, severity: effectiveSeverity, cooldownMinutes: effectiveCooldownMinutes,
        titleTemplate: template.titleTemplate, messageTemplate: template.messageTemplate,
      });
    }
    for (const rule of plans) {
      children.push(await insertOfflineEffect(effect, { type: 'alert-rule', observation: payload.observation, rule }, rule.ruleId));
    }
    await finishOfflineEffect(effect);
  });
  return children;
}

async function prepareRule(observation: OfflineObservation, rule: OfflineRulePlan) {
  return withSystemDbAccessContext(async () => {
    const [sourceDevice] = await db.select({ id: devices.id }).from(devices).where(and(eq(devices.id, observation.deviceId), eq(devices.orgId, observation.orgId)));
    if (!sourceDevice) return null;
    // Read current eligibility without holding a device lock across Redis work.
    const [exists] = await db.select({ id: alertRules.id }).from(alertRules).where(and(eq(alertRules.id, rule.ruleId), isNull(alertRules.retiredAt)));
    if (!exists) return null;
    if (rule.monitorId) {
      // A delayed effect must not fire a monitor that was detached or disabled.
      const applicable = await getApplicableRules(observation.deviceId);
      if (!applicable.some((entry) => entry.rule.id === rule.ruleId && entry.monitor?.id === rule.monitorId && entry.monitor?.kind === 'offline')) return null;
      // Maintenance may end before this monitor is due. Do not consume the
      // pending effect based on the maintenance state at the initial transition.
      if (Date.now() >= offlineMonitorDeadline(observation, rule).getTime()) {
        const maintenance = await resolveMaintenanceConfigForDevice(observation.deviceId);
        const status = maintenance ? isInMaintenanceWindow(maintenance) : null;
        if (status?.active && status.suppressAlerts) return null;
      }
      const { durationMinutes } = rule.conditions as { durationMinutes: number };
      return {
        triggered: true, conditionsMet: [`Device offline for ${durationMinutes}min`], conditionsNotMet: [],
        context: { durationMinutes },
      };
    }
    return { triggered: true, conditionsMet: ['Device offline'], conditionsNotMet: [], context: {} };
  }, 'offlineAlerts.prepare');
}

/** Durable receipts remain authoritative while postprocess is delayed or unavailable. */
async function durableSuppression(effect: OfflineEffect, rule: OfflineRulePlan) {
  const [summary] = await db.select({
    cooling: sql<boolean>`coalesce(bool_or(${effects.cooldownUntil} > clock_timestamp()), false)`,
    triggers: sql<number>`count(*) FILTER (WHERE ${effects.createdAt} > clock_timestamp() - interval '10 minutes' AND ${effects.payload}->>'recordTrigger' = 'true')::int`,
  }).from(effects).where(and(
    eq(effects.deviceId, effect.deviceId), eq(effects.orgId, effect.orgId),
    eq(effects.ruleId, rule.ruleId), eq(effects.kind, 'alert-postprocess'),
    or(sql`${effects.cooldownUntil} > clock_timestamp()`, sql`${effects.createdAt} > clock_timestamp() - interval '1 hour'`),
  ));
  const [latest] = await db.select({ payload: effects.payload }).from(effects).where(and(
    eq(effects.deviceId, effect.deviceId), eq(effects.orgId, effect.orgId),
    eq(effects.ruleId, rule.ruleId), eq(effects.kind, 'alert-postprocess'),
    sql`${effects.createdAt} > clock_timestamp() - interval '1 hour'`,
  )).orderBy(sql`${effects.createdAt} DESC`).limit(1);
  const [resolved] = await db.select({ count: sql<number>`count(*)::int` }).from(alerts).where(and(
    eq(alerts.deviceId, effect.deviceId), eq(alerts.orgId, effect.orgId),
    eq(alerts.ruleId, rule.ruleId),
    sql`${alerts.resolvedAt} > clock_timestamp() - interval '10 minutes'`,
  ));
  const multiplier = latest?.payload.type === 'alert-postprocess'
    ? Math.min(latest.payload.multiplier * 2, 4) : 1;
  return { cooling: summary?.cooling ?? false, flapping: (summary?.triggers ?? 0) + (resolved?.count ?? 0) >= 4, multiplier };
}

type CachedSuppression = Awaited<ReturnType<typeof readOfflineAlertRedisSuppression>>;
const NO_CACHED_SUPPRESSION = { cooling: false, flapping: false, multiplier: 1 } as const;

/**
 * The cache-held cooldown, flap and adaptive state can only add suppression,
 * so it counts only when PostgreSQL holds an alert for this device and rule
 * that triggered or resolved recently enough to have produced it: within the
 * longest adaptive cooldown for a cooldown, ten minutes for flapping, and an
 * hour for the adaptive multiplier. Cache state with no such alert is ignored.
 */
async function corroborateCachedSuppression(
  effect: OfflineEffect, rule: OfflineRulePlan, cached: CachedSuppression | null,
): Promise<CachedSuppression> {
  if (!cached || (!cached.cooling && !cached.flapping && cached.multiplier <= 1)) return NO_CACHED_SUPPRESSION;
  const cooldownMinutes = rule.cooldownMinutes ?? DEFAULT_ALERT_COOLDOWN_MINUTES;
  // Activity older than the longest window below cannot corroborate anything,
  // so both reads are bounded by it, each through an index the bound can use:
  // alerts triggered since then (device, triggered_at) and closed alerts
  // resolved since then (the closed-alert index on rule and device).
  const now = Date.now();
  const since = new Date(now - Math.max(cooldownMinutes * 4, 60) * 60_000);
  const [triggered] = await db.select({
    lastActivityAt: sql<Date | null>`max(${alerts.triggeredAt})`,
  }).from(alerts).where(and(
    eq(alerts.deviceId, effect.deviceId), eq(alerts.orgId, effect.orgId), eq(alerts.ruleId, rule.ruleId),
    gt(alerts.triggeredAt, since),
  ));
  const [resolved] = await db.select({
    lastActivityAt: sql<Date | null>`max(${alerts.resolvedAt})`,
  }).from(alerts).where(and(
    eq(alerts.ruleId, rule.ruleId), eq(alerts.deviceId, effect.deviceId), eq(alerts.orgId, effect.orgId),
    inArray(alerts.status, ['resolved', 'dismissed']), gt(alerts.resolvedAt, since),
  ));
  const times = [triggered?.lastActivityAt, resolved?.lastActivityAt]
    .map((value) => (value ? new Date(value).getTime() : Number.NaN))
    .filter((value) => !Number.isNaN(value));
  if (times.length === 0) return NO_CACHED_SUPPRESSION;
  const age = now - Math.max(...times);
  return {
    cooling: cached.cooling && age < cooldownMinutes * 4 * 60_000,
    flapping: cached.flapping && age < 10 * 60_000,
    multiplier: age < 60 * 60_000 ? cached.multiplier : 1,
  };
}

export async function admitOfflineAlertRule(effect: OfflineEffect): Promise<string[]> {
  const payload = effect.payload;
  if (payload.type !== 'alert-rule') throw new Error('Expected alert rule');
  const { observation, rule } = payload;
  const { cooldownMinutes } = rule;
  if (cooldownMinutes === null || !Number.isInteger(cooldownMinutes) || cooldownMinutes < 0 || cooldownMinutes > 10080) {
    throw new Error('Invalid offline alert cooldown');
  }
  const children: string[] = [];
  const prepared = await prepareRule(observation, rule);
  // Redis reads only; a timeout leaves the task pending. No fallback that could
  // acknowledge missing cooldown state as an intentional successful skip.
  const redis = prepared ? await readOfflineAlertRedisSuppression(getRedisConnection(), effect.deviceId, rule) : null;
  await withOfflineEffectLease(effect, async () => {
    const device = await lockCurrentOfflineObservation(observation);
    if (!device || !prepared) return finishOfflineEffect(effect);
    if (rule.monitorId) {
      // The handler uses a strict older-than comparison. Keep this effect
      // pending until that instant; the durable due-work sweep will reclaim it.
      const availableAt = offlineMonitorDeadline(observation, rule);
      if (Date.now() < availableAt.getTime()) {
        const updated = await db.update(effects).set({ availableAt, leaseToken: null, leaseUntil: null })
          .where(liveLease(effect)).returning({ id: effects.id });
        if (!updated.length) throw new Error('Offline effect lease expired before deferral');
        return;
      }
    }
    const [exists] = await db.select({ id: alertRules.id }).from(alertRules).where(eq(alertRules.id, rule.ruleId));
    if (!exists) return finishOfflineEffect(effect);
    const durable = await durableSuppression(effect, rule);
    const cached = await corroborateCachedSuppression(effect, rule, redis);
    if (durable.cooling || cached.cooling) return finishOfflineEffect(effect);
    const [open] = await db.select({ id: alerts.id }).from(alerts).where(and(
      eq(alerts.deviceId, device.id), eq(alerts.ruleId, rule.ruleId),
      inArray(alerts.status, ['active', 'acknowledged', 'suppressed']),
    )).limit(1);
    if (open) return finishOfflineEffect(effect);
    const flapping = durable.flapping || cached.flapping;
    const multiplier = Math.max(durable.multiplier, cached.multiplier);
    const occurredAt = new Date().toISOString();
    const cooldownUntil = new Date(new Date(occurredAt).getTime() + cooldownMinutes * multiplier * 60_000);
    const alertId = flapping ? null : offlineEffectId(effect.transitionId, 'alert', rule.ruleId);
    if (alertId) {
      const context = {
        deviceName: device.displayName || device.hostname, hostname: device.hostname,
        osType: device.osType, osVersion: device.osVersion, ruleName: rule.name, severity: rule.severity,
        lastSeenAt: observation.observedLastSeenAt, ...prepared.context,
      };
      const title = interpolateTemplate(rule.titleTemplate, context);
      const message = interpolateTemplate(rule.messageTemplate, context);
      const [inserted] = await db.insert(alerts).values({
        ownerKind: 'device',
        id: alertId, ruleId: rule.ruleId,
        ...(rule.monitorId ? { monitorId: rule.monitorId } : {}),
        configPolicyId: null, configItemName: null,
        deviceId: device.id, orgId: device.orgId, severity: rule.severity, title, message,
        status: 'active', triggeredAt: new Date(occurredAt), noticesDueAt: noticesDueAfterInsert(),
        context: { ...context, conditionsMet: prepared.conditionsMet, conditionsNotMet: prepared.conditionsNotMet,
          cooldownMinutes, templateId: rule.templateId },
      }).onConflictDoNothing().returning({ id: alerts.id });
      // Existing stable alert identity means this observation already admitted it,
      // even if it is now resolved; never reconstruct consequences from current config.
      if (!inserted) return finishOfflineEffect(effect);
      children.push(await insertOfflineEffect(effect, {
        type: 'alert-event', siteId: device.siteId, occurredAt,
        event: { alertId, deviceId: device.id, severity: rule.severity, title, message,
          ruleId: rule.ruleId },
      }, rule.ruleId));
    }
    children.push(await insertOfflineEffect(effect, {
      type: 'alert-postprocess', ruleId: rule.ruleId, alertId,
      occurredAt, multiplier, recordTrigger: !flapping,
    }, rule.ruleId, cooldownUntil));
    await finishOfflineEffect(effect);
  });
  return children;
}

export async function postprocessOfflineAlert(effect: OfflineEffect): Promise<void> {
  const payload = effect.payload;
  if (payload.type !== 'alert-postprocess') throw new Error('Expected alert postprocess');
  const owned = await withSystemDbAccessContext(() => db.select({ id: devices.id }).from(devices).where(and(eq(devices.id, effect.deviceId), eq(devices.orgId, effect.orgId))), 'offlineAlerts.postprocessOwner');
  if (!owned.length) return;
  await applyOfflineAlertPostprocess(getRedisConnection(), effect);
  if (payload.alertId) await enqueueAlertCorrelation({ orgId: effect.orgId, deviceId: effect.deviceId });
}
