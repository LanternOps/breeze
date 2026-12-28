export { createPolicySchema, updatePolicySchema } from '../../services/delivery/railContracts';
import { z } from 'zod';
export { escalationStepSchema, escalationStepsSchema, type EscalationStep } from '../../services/delivery/escalationSteps';
import { NOTIFICATION_CHANNEL_TYPES } from '@breeze/shared';
import { filterConditionGroupSchema } from '@breeze/shared/validators';

// Alert Rules schemas
export const listAlertRulesSchema = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  orgId: z.string().guid().optional(),
  isActive: z.enum(['true', 'false']).optional(),
  enabled: z.enum(['true', 'false']).optional(),
  includeRetired: z.enum(['true', 'false']).optional(),
  // #7206: the Monitors "Needs conversion" list. Excludes monitor-managed rules
  // and built-in system anchor rules (see services/monitors/systemManagedRules.ts).
  needsConversion: z.enum(['true', 'false']).optional(),
  // #7626: only built-in system anchor rules — the Monitors "Built-in alerts"
  // list, where each can be switched on or off.
  systemManaged: z.enum(['true', 'false']).optional()
});

// #7626: the one write left on legacy alert_rules. Strict: on/off is all a
// built-in rule exposes; everything else about it is owned by Breeze.
export const setBuiltInRuleActiveSchema = z.object({
  isActive: z.boolean()
}).strict();

export const bulkAlertActionSchema = z.object({
  action: z.enum(['acknowledge', 'resolve', 'suppress', 'dismiss']),
  alertIds: z.array(z.string().guid()).min(1).max(100),
  // Absolute deadline the alerts stay muted until (ISO date string), mirroring
  // POST /alerts/:id/suppress. Optional even for `suppress`: omit for indefinite
  // ("Forever") suppression.
  until: z.string().optional(),
  // #13532 — resolve only: skip an alert that is no longer stale when the write
  // runs (its device came back since the caller listed it).
  onlyIfStale: z.boolean().optional()
}).refine((v) => !v.onlyIfStale || v.action === 'resolve', {
  message: 'onlyIfStale applies to the resolve action only',
  path: ['onlyIfStale']
});

// Alerts schemas
export const ALERT_STATUS_VALUES = ['active', 'acknowledged', 'resolved', 'suppressed', 'dismissed'] as const;
export type AlertStatusValue = (typeof ALERT_STATUS_VALUES)[number];
export const ALERT_SEVERITY_VALUES = ['critical', 'high', 'medium', 'low', 'info'] as const;
export type AlertSeverityValue = (typeof ALERT_SEVERITY_VALUES)[number];

export const listAlertsSchema = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  orgId: z.string().guid().optional(),
  // Single status or comma-separated list (e.g. 'active,acknowledged' for the
  // dashboard's open-alerts view). Omitted => every status EXCEPT 'dismissed'.
  status: z
    .string()
    .refine(
      (v) => v.split(',').every((s) => (ALERT_STATUS_VALUES as readonly string[]).includes(s)),
      { message: `status must be a comma-separated list of: ${ALERT_STATUS_VALUES.join(', ')}` }
    )
    .optional(),
  // Single severity or comma-separated list (the Alerts page's `#severity=a,b`).
  severity: z
    .string()
    .refine(
      (v) => v.split(',').every((s) => (ALERT_SEVERITY_VALUES as readonly string[]).includes(s)),
      { message: `severity must be a comma-separated list of: ${ALERT_SEVERITY_VALUES.join(', ')}` }
    )
    .optional(),
  deviceId: z.string().guid().optional(),
  // #14520 — only alerts owned by this site (topology site, else the device's
  // site). Checked against the caller's site allowlist and read in the
  // request's DB context before it filters.
  siteId: z.string().guid().optional(),
  // #13532 — `true`: only open alerts not re-evaluated because their device is
  // offline; `false`: every other alert.
  stale: z.enum(['true', 'false']).optional(),
  // #12324 — the Alerts page's advanced device filter, as URL-encoded JSON
  // (the same condition tree `POST /filters/preview` takes). Sent as
  // conditions, not resolved device ids: an id list for a large fleet does not
  // fit in a query string. Resolved in the route under the caller's org and
  // site scope, then applied before the page limit.
  deviceFilter: z
    .string()
    .max(8000)
    .transform((raw, ctx) => {
      try {
        return JSON.parse(raw) as unknown;
      } catch {
        ctx.addIssue({ code: 'custom', message: 'deviceFilter must be JSON' });
        return z.NEVER;
      }
    })
    .pipe(filterConditionGroupSchema)
    .optional(),
  // #12324 — case-insensitive substring over title, message and the device's
  // hostname/display name. Applied in the query so it pages and counts with
  // every other filter.
  search: z.string().trim().min(1).max(200).optional(),
  startDate: z.string().optional(),
  endDate: z.string().optional(),
  // Phase 2 wave P2-1 (alert verdicts), Task 14 — exclude alerts whose
  // LATEST AI verdict classified them as noise (transient_self_healed /
  // recurring_pattern / duplicate_of_group). Applied as a WHERE-clause
  // NOT EXISTS in the route (see hideAiNoiseCondition in alerts.ts), not a
  // post-fetch filter, so pagination stays correct.
  hideAiNoise: z.enum(['true', 'false']).optional()
});

// GET /alerts/summary. `orgId` stays an unchecked string as before; `siteId`
// narrows every count to one site's alerts, as on the list (#14520).
export const alertSummaryQuerySchema = z.object({
  orgId: z.string().optional(),
  siteId: z.string().guid().optional()
});

export const resolveAlertSchema = z.object({
  note: z.string().optional()
});

export const suppressAlertSchema = z.object({
  // Absolute ISO deadline the alert stays muted until. Omit for indefinite
  // ("Forever") suppression — the row's suppressedUntil is then left null.
  until: z.string().optional()
});

export const unsuppressAlertSchema = z.object({
  // The status the alert had before it was muted (the caller knows; the server
  // cannot reliably infer it). Omitted => fall back to acknowledgedAt.
  restoreStatus: z.enum(['active', 'acknowledged']).optional()
});

// Notification Channels schemas

// Per-channel message templates (#14411). Only these two keys exist; strict so
// a typo is a 400 instead of a silently dropped template. An empty object
// clears both.
export const MAX_CHANNEL_TEMPLATE_LENGTH = 5000;
export const channelTemplatesSchema = z.object({
  alert_triggered: z.string().max(MAX_CHANNEL_TEMPLATE_LENGTH).optional(),
  alert_resolved: z.string().max(MAX_CHANNEL_TEMPLATE_LENGTH).optional()
}).strict();

export const listChannelsSchema = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  orgId: z.string().guid().optional(),
  type: z.enum(NOTIFICATION_CHANNEL_TYPES).optional(),
  enabled: z.enum(['true', 'false']).optional()
});

export const createChannelSchema = z.object({
  orgId: z.string().guid().optional(),
  // 'partner' creates a partner-wide ("all orgs") channel: orgId NULL,
  // partnerId = caller's partner (#2130). Create-only.
  ownerScope: z.enum(['organization', 'partner']).optional(),
  name: z.string().min(1).max(255),
  type: z.enum(NOTIFICATION_CHANNEL_TYPES),
  config: z.record(z.string(), z.unknown()), // JSONB for type-specific config
  templates: channelTemplatesSchema.optional(),
  enabled: z.boolean().default(true),
  // Feature #4: per-channel notification throttle. null/omitted = unlimited.
  throttleMaxPerWindow: z.number().int().min(1).max(10000).nullable().optional(),
  throttleWindowSeconds: z.number().int().min(60).max(86400).optional()
});

export const updateChannelSchema = z.object({
  name: z.string().min(1).max(255).optional(),
  config: z.record(z.string(), z.unknown()).optional(),
  templates: channelTemplatesSchema.optional(),
  enabled: z.boolean().optional(),
  throttleMaxPerWindow: z.number().int().min(1).max(10000).nullable().optional(),
  throttleWindowSeconds: z.number().int().min(60).max(86400).optional()
});

// Escalation Policies schemas
export const listPoliciesSchema = z.object({
  page: z.string().optional(),
  limit: z.string().optional(),
  orgId: z.string().guid().optional()
});
