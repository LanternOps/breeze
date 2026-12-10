/**
 * AI Alert Tools
 *
 * Tools for managing alerts and notification channels.
 * - manage_alerts (Tier 1 base): Query, view, acknowledge, resolve, or suppress alerts
 * - manage_notification_channels (Tier 1 base): List, test, create, update, or delete notification channels
 */

import { keysetEnvelope, keysetParamSchema, keysetWhereCondition, readKeysetArgs } from './aiToolPagination';
import { orgNameOf, readReachSpansOrgs, splitOrgLegend } from './aiToolOrgLegend';
import { db } from '../db';
import { canManagePartnerWidePolicies } from './partnerWideAccess';
import { alerts, devices, notificationChannels } from '../db/schema';
import { selectNotificationChannelsWithConfig, writeNotificationChannelConfig } from './notificationChannelConfig';
import { removeChannelFromWritableRoutingRules } from './delivery/routingRuleWrites';
import { auditToolWrite } from './aiToolsSecurityPolicyShared';
import { eq, and, desc, sql, inArray, ne, SQL } from 'drizzle-orm';
import type { AuthContext } from '../middleware/auth';
import type { AiTool } from './aiTools';
import type { ToolExecutionContext } from './toolExecutionContext';
import { canMutateOrgWideGovernance, SITE_CEILING_WRITE_DENIED_MESSAGE } from './siteCeilingAccess';
import { publishEvent } from './eventBus';
import {
  ALERT_ACKNOWLEDGE_CAS_LOST_MESSAGE,
  ALERT_CAS_LOST_MESSAGE,
  ALERT_SUPPRESS_CAS_LOST_MESSAGE,
  buildAcknowledgeAlertCas,
  buildResolveAlertCas,
  buildSuppressAlertCas,
  publishAlertSuppressed,
} from './alertService';
import { deviceIdSiteDenied, resolveSiteAllowedDeviceIds, siteAllowlistOf } from './aiToolsSiteScope';
import { emitAlertStateFeedback } from './mlFeedbackEmitters';
import {
  encryptNotificationChannelConfig,
  decryptNotificationChannelConfig,
  isMaskedIntegrationSecret,
} from './notificationChannelSecrets';
import { webhookOriginChangeWouldRetainAuthorization } from './credentialOriginBinding';
import { alertSiteScopeByDeviceIds, validateNotificationChannelConfig } from '../routes/alerts/helpers';
import { sanitizeThrownToolError } from './aiToolErrors';
import { resolveWritableToolOrgId } from './aiToolWriteOrg';
import { managedOrgRefusal } from './unassignedPool/protectedOrg';
import { presentEndpointTarget, scrubUrlsInText, scrubUrlsInValue } from '../utils/endpointDisplay';

// Network-monitor alerts embed the check target in their message and context,
// and rows created before the monitor worker reduced it still hold the full
// HTTP check URL (which can carry credentials). Show those as scheme + host.
const NETWORK_MONITOR_ALERT_SOURCE = 'network_monitor';

function presentNetworkMonitorAlert<T extends { message?: string | null; context?: unknown }>(alert: T): T {
  const context = alert.context as Record<string, unknown> | null | undefined;
  if (!context || context.source !== NETWORK_MONITOR_ALERT_SOURCE) return alert;
  const scrubbed = scrubUrlsInValue(context) as Record<string, unknown>;
  if (typeof context.target === 'string') scrubbed.target = presentEndpointTarget(context.target).target;
  return { ...alert, message: scrubUrlsInText(alert.message), context: scrubbed };
}

type AiToolTier = 1 | 2 | 3 | 4;

/**
 * #6907: `manage_alerts:{acknowledge,resolve,suppress}` are user-owned on
 * release (`USER_OWNED_RELEASE_ACTIONS` in `jobs/intentReleaseWorker.ts`).
 * Each writes `auth.user.id` into a `users` FK — `alerts.acknowledged_by` /
 * `alerts.resolved_by`, and `ml_feedback_events.actor_user_id` through
 * `emitAlertStateFeedback` — so an agent-originated intent is released as its
 * APPROVER, never the agent. When the worker names that approver, the auth
 * this handler runs under must be them: refuse rather than write a row whose
 * owner the two disagree about. Mirrors `aiToolsFleet.ts`'s
 * `approverReleaseMismatch` and `aiToolsTicketing.ts`'s `log_time_entry`
 * guard.
 */
function approverReleaseMismatch(auth: AuthContext, context: ToolExecutionContext | undefined): boolean {
  return !!context?.approverRelease && context.approverRelease.approverUserId !== auth.user.id;
}

function getOrgId(auth: AuthContext): string | null {
  return auth.orgId ?? auth.accessibleOrgIds?.[0] ?? null;
}

// Resolve an alert within org scope AND enforce the site axis (app-layer only;
// RLS does NOT enforce site): the alert's device must be in a site the caller
// can access. Returns null when not found or site-denied.
//
// EXPORTED as the single implementation of alert-by-id access for AI tools:
// aiToolsTicketing.ts kept a hand-copied twin that drifted (#6096 I6 — its
// `alert.deviceId &&` short-circuit admitted org-wide alerts for a
// device-bound run). One body, one contract. `services/aiTools.ts` carried a
// third copy and now RE-EXPORTS this one (that direction already exists at
// runtime — aiTools imports registerAlertTools from here — so the reverse
// would close an import cycle). Identity is pinned by
// `aiTools.findAlertWithAccess.test.ts`; do not reintroduce a local copy in
// either module.
export async function findAlertWithAccess(alertId: string, auth: AuthContext) {
  const [alert] = await db.select().from(alerts).where(alertByIdInOrgScope(alertId, auth)).limit(1);
  if (!alert) return null;
  return (await alertAccessDenied(alert, auth)) ? null : alert;
}

/**
 * The same lookup and access axes as `findAlertWithAccess`, returning only the
 * columns those axes read. For a tool that checks an alert is reachable and
 * never shows it (create_operator_task): `alerts.message`/`context` can hold
 * credentials under names the output chokepoint cannot mask, so a caller that
 * does not need them must not load them (aiToolOutput.encryptedColumns.test.ts).
 */
export async function findAlertRefWithAccess(alertId: string, auth: AuthContext) {
  const [alert] = await db
    .select({ id: alerts.id, orgId: alerts.orgId, deviceId: alerts.deviceId, topologySiteId: alerts.topologySiteId })
    .from(alerts)
    .where(alertByIdInOrgScope(alertId, auth))
    .limit(1);
  if (!alert) return null;
  return (await alertAccessDenied(alert, auth)) ? null : alert;
}

function alertByIdInOrgScope(alertId: string, auth: AuthContext): SQL | undefined {
  const conditions: SQL[] = [eq(alerts.id, alertId)];
  const orgCond = auth.orgCondition(alerts.orgId);
  if (orgCond) conditions.push(orgCond);
  return and(...conditions);
}

/** The access axes beyond org scope, shared by both alert lookups above. */
async function alertAccessDenied(
  alert: { deviceId: string | null; topologySiteId: string | null },
  auth: AuthContext,
): Promise<boolean> {
  // Exact-device axis (#6096), independent of the site axis. A device-bound
  // run (`allowedDeviceIds`) may only touch alerts attributable to a device in
  // its allowlist — a device-LESS org-wide alert is attributable to none of
  // them, so it is denied rather than admitted by the `alert.deviceId &&`
  // short-circuit below. A device-LESS ANALYSIS run carries no site axis at
  // all, so this check cannot be folded into the site one.
  if (auth.allowedDeviceIds
    && (!alert.deviceId || !auth.allowedDeviceIds.includes(alert.deviceId))) return true;
  // Helper device axis: a Helper-authenticated caller (routes/helper/*, the
  // tray app) is pinned to its OWN device the same way an exact-device AI run
  // is pinned to `allowedDeviceIds` above. The site-axis check below is not
  // enough on its own — a Helper session carries no `allowedSiteIds`
  // restriction, so without this it could read (Tier 1 `get`) any org-wide or
  // sibling-device alert by UUID.
  if (auth.helperDeviceId
    && (!alert.deviceId || alert.deviceId !== auth.helperDeviceId)) return true;
  // A topology policy alert is owned by its topology site (M3-D6): the site
  // axis follows that site, never the origin device's current one.
  if (alert.topologySiteId) {
    const allowedSites = siteAllowlistOf(auth);
    return allowedSites !== undefined && !allowedSites.includes(alert.topologySiteId);
  }
  if (!alert.deviceId && siteAllowlistOf(auth) !== undefined) return true;
  if (alert.deviceId && (await deviceIdSiteDenied(auth, alert.deviceId))) return true;
  return false;
}

export function registerAlertTools(aiTools: Map<string, AiTool>): void {
  function registerTool(tool: AiTool): void {
    aiTools.set(tool.definition.name, tool);
  }

  // ============================================
  // manage_alerts - Tier 1 (list/get), Tier 2 (acknowledge/resolve/suppress)
  // ============================================

  registerTool({
    tier: 1 as AiToolTier, // Base tier; acknowledge/resolve/suppress checked at runtime in guardrails
    deviceArgs: ['deviceId'],
    domain: 'monitoring',
    searchHint: 'alerts: list, get, acknowledge, resolve, suppress',
    alwaysLoad: true,
    definition: {
      name: 'manage_alerts',
      description: 'Query, view, acknowledge, resolve, or suppress alerts. Use action "list" to search alerts, "get" for details, "acknowledge" to mark as seen, "resolve" to close, or "suppress" to temporarily silence an alert.',
      input_schema: {
        type: 'object' as const,
        properties: {
          action: { type: 'string', enum: ['list', 'get', 'acknowledge', 'resolve', 'suppress'], description: 'The action to perform' },
          alertId: { type: 'string', description: 'Alert UUID (required for get/acknowledge/resolve/suppress)' },
          status: { type: 'string', enum: ['active', 'acknowledged', 'resolved', 'suppressed', 'dismissed'], description: 'Filter by status (for list)' },
          severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low', 'info'], description: 'Filter by severity (for list)' },
          deviceId: { type: 'string', description: 'Filter by device UUID (for list)' },
          // Default 12 (was 15): leaves room in the chat budget for the org
          // fields a multi-org caller gets (#10408).
          ...keysetParamSchema(12, 100),
          resolutionNote: { type: 'string', description: 'Note when resolving or suppressing an alert' },
          suppressDuration: { type: 'number', description: 'Hours to suppress the alert (default: 24, max: 720). Use 0 to suppress forever (indefinitely).' }
        },
        required: ['action']
      }
    },
    handler: async (input, auth, context?: ToolExecutionContext) => {
      const action = input.action as string;

      if (action === 'list') {
        const page = readKeysetArgs('manage_alerts', input, { defaultLimit: 12, maxLimit: 100 });
        if (!page.ok) return JSON.stringify({ error: page.error, code: page.code });
        const { limit, after, fingerprint } = page;
        const emptyKeysetPage = (extra: Record<string, unknown> = {}) =>
          JSON.stringify({
            ...keysetEnvelope<{ triggeredAtText: string; id: string }>({
              key: 'alerts', items: [], limit, fingerprint, after, total: 0,
              keyOf: (r) => ({ t: r.triggeredAtText, i: r.id }),
            }),
            ...extra,
          });

        const conditions: SQL[] = [];
        const orgCondition = auth.orgCondition(alerts.orgId);
        if (orgCondition) conditions.push(orgCondition);
        if (input.status) {
          conditions.push(eq(alerts.status, input.status as typeof alerts.status.enumValues[number]));
        } else {
          // Dismissed alerts are permanently closed — hidden unless asked for by name.
          conditions.push(ne(alerts.status, 'dismissed'));
        }
        if (input.severity) conditions.push(eq(alerts.severity, input.severity as typeof alerts.severity.enumValues[number]));
        if (input.deviceId) conditions.push(eq(alerts.deviceId, input.deviceId as string));

        // Both app-layer axes (RLS enforces neither): a site-restricted caller
        // may only see alerts for devices in their allowed sites, and a
        // device-bound run only for the devices in its allowlist.
        // `resolveSiteAllowedDeviceIds` intersects the two, so the gate must
        // fire when EITHER is set — a device-LESS analysis run carries
        // `allowedDeviceIds` and no site axis at all (#6096).
        const listOrgId = getOrgId(auth);
        if ((auth.allowedSiteIds || auth.allowedDeviceIds) && listOrgId) {
          const allowed = (await resolveSiteAllowedDeviceIds(listOrgId, auth)) ?? [];
          const allowedSites = siteAllowlistOf(auth);
          // Empty only when NOTHING is in scope: a site with no devices can
          // still own topology policy alerts (M3-D6).
          if (allowed.length === 0 && (auth.allowedDeviceIds || !allowedSites || allowedSites.length === 0)) {
            return emptyKeysetPage();
          }
          if (input.deviceId && !allowed.includes(input.deviceId as string)) {
            return emptyKeysetPage();
          }
          // A topology policy alert follows its owning topology site (M3-D6),
          // not the origin device's current site; the device axis still binds a
          // device-bound run.
          conditions.push(alertSiteScopeByDeviceIds({
            allowedSiteIds: allowedSites, allowedDeviceIds: allowed, deviceAxis: auth.allowedDeviceIds !== undefined,
          })!);
        }

        // `total` reflects the whole filtered set, so it must be computed
        // BEFORE the keyset predicate (which narrows to "rows after the
        // cursor") is added to `conditions` below.
        const countResult = await db
          .select({ count: sql<number>`count(*)` })
          .from(alerts)
          .where(conditions.length > 0 ? and(...conditions) : undefined);
        const total = Number(countResult[0]?.count ?? 0);

        if (after) {
          conditions.push(keysetWhereCondition(alerts.triggeredAt, alerts.id, after)!);
        }

        // #10408: a caller reaching several orgs gets each row's org, or a
        // partner-wide triage cannot group alerts by customer.
        const spansOrgs = readReachSpansOrgs(auth);
        const rows = await db
          .select({
            ...(spansOrgs ? { orgId: alerts.orgId, orgName: orgNameOf(alerts.orgId) } : {}),
            id: alerts.id,
            status: alerts.status,
            severity: alerts.severity,
            title: alerts.title,
            message: alerts.message,
            contextSource: sql<string | null>`${alerts.context}->>'source'`,
            deviceId: alerts.deviceId,
            triggeredAt: alerts.triggeredAt,
            // Q1: full microsecond-precision text for the keyset cursor —
            // NEVER derive the cursor key from the Date-typed `triggeredAt`
            // above (JS Date rounds to milliseconds).
            triggeredAtText: sql<string>`${alerts.triggeredAt}::text`,
            acknowledgedAt: alerts.acknowledgedAt,
            resolvedAt: alerts.resolvedAt,
            suppressedUntil: alerts.suppressedUntil
          })
          .from(alerts)
          .where(conditions.length > 0 ? and(...conditions) : undefined)
          .orderBy(desc(alerts.triggeredAt), desc(alerts.id))
          .limit(limit + 1);

        const items = rows.map((rawRow) => {
          const { contextSource, ...row } = rawRow;
          if (contextSource === NETWORK_MONITOR_ALERT_SOURCE) row.message = scrubUrlsInText(row.message);
          const truncated = !!row.message && row.message.length > 500;
          return {
            id: row.id,
            status: row.status,
            severity: row.severity,
            title: row.title,
            message: truncated ? row.message!.slice(0, 500) : row.message,
            messageTruncated: truncated,
            deviceId: row.deviceId,
            ...(spansOrgs ? { orgId: row.orgId!, orgName: row.orgName ?? null } : {}),
            triggeredAt: row.triggeredAt instanceof Date ? row.triggeredAt.toISOString() : row.triggeredAt ?? null,
            triggeredAtText: row.triggeredAtText,
            acknowledgedAt: row.acknowledgedAt instanceof Date ? row.acknowledgedAt.toISOString() : row.acknowledgedAt ?? null,
            resolvedAt: row.resolvedAt instanceof Date ? row.resolvedAt.toISOString() : row.resolvedAt ?? null,
            suppressedUntil: row.suppressedUntil instanceof Date ? row.suppressedUntil.toISOString() : row.suppressedUntil ?? null,
          };
        });

        const envelope = keysetEnvelope({
          key: 'alerts', items, limit, fingerprint, after, total,
          keyOf: (r) => ({ t: r.triggeredAtText, i: r.id }),
        });
        const outAlerts = (envelope.alerts as Array<Record<string, unknown>>).map(
          ({ triggeredAtText: _triggeredAtText, ...rest }) => rest
        );
        if (!spansOrgs) return JSON.stringify({ ...envelope, alerts: outAlerts });
        const legend = splitOrgLegend(outAlerts as Array<Record<string, unknown> & { orgId: string; orgName: string | null }>);
        return JSON.stringify({ ...envelope, alerts: legend.rows, organizations: legend.organizations });
      }

      if (action === 'get') {
        if (!input.alertId) return JSON.stringify({ error: 'alertId is required for get action' });

        const alert = await findAlertWithAccess(input.alertId as string, auth);
        if (!alert) return JSON.stringify({ error: 'Alert not found or access denied' });

        // Get device info
        const [device] = alert.deviceId === null ? [] : await db
          .select({ hostname: devices.hostname, osType: devices.osType, status: devices.status })
          .from(devices)
          .where(eq(devices.id, alert.deviceId))
          .limit(1);

        return JSON.stringify({ alert: presentNetworkMonitorAlert(alert), device: device ?? null });
      }

      if (action === 'acknowledge') {
        // #6907: user-owned on release — see approverReleaseMismatch.
        if (approverReleaseMismatch(auth, context)) {
          return JSON.stringify({ error: 'approver_auth_mismatch', action });
        }
        if (!input.alertId) return JSON.stringify({ error: 'alertId is required' });

        const alert = await findAlertWithAccess(input.alertId as string, auth);
        if (!alert) return JSON.stringify({ error: 'Alert not found or access denied' });

        // Mirror POST /alerts/:id/acknowledge: only an active alert can be acked
        // (in particular, never pull a resolved/dismissed alert back to acknowledged).
        if (alert.status !== 'active') {
          return JSON.stringify({ error: `Cannot acknowledge alert with status: ${alert.status}` });
        }

        const acknowledgedAt = new Date();
        // Winner-takes-all (#4101), same shape as the `resolve` branch below and as
        // both HTTP acknowledge routes. Without the status predicate an agent step
        // racing a technician's resolve — or racing a retried/duplicated copy of
        // its own tool call — stamped `acknowledged` over the resolution and
        // reported `success: true`. There was no `RETURNING` at all, so a write
        // that matched zero rows (a lost race, or a row invisible to this tenant
        // context, which raises no error under breeze_app RLS) was indistinguishable
        // from a real acknowledgement.
        const acknowledgeWrite = await db
          .update(alerts)
          .set({
            status: 'acknowledged',
            acknowledgedAt,
            acknowledgedBy: auth.user.id
          })
          .where(buildAcknowledgeAlertCas(input.alertId as string))
          .returning({ id: alerts.id });

        if (acknowledgeWrite.length === 0) {
          return JSON.stringify({ error: ALERT_ACKNOWLEDGE_CAS_LOST_MESSAGE });
        }

        let eventWarning: string | undefined;
        try {
          await publishEvent(
            'alert.acknowledged',
            alert.orgId,
            {
              alertId: alert.id,
              ruleId: alert.ruleId,
              deviceId: alert.deviceId,
              acknowledgedBy: auth.user.id
            },
            'ai-tools',
            { userId: auth.user.id }
          );
        } catch (error) {
          console.error('[AiTools] Failed to publish alert.acknowledged event:', error);
          eventWarning = 'Alert was acknowledged but event notification may be delayed';
        }

        await emitAlertStateFeedback({
          orgId: alert.orgId,
          alertId: alert.id,
          eventType: 'alert.acknowledged',
          outcome: 'acknowledged',
          actorUserId: auth.user.id,
          occurredAt: acknowledgedAt,
          metadata: {
            source: 'ai_tools.manage_alerts',
            previousStatus: alert.status,
          },
        });

        return JSON.stringify({ success: true, message: `Alert "${alert.title}" acknowledged`, warning: eventWarning });
      }

      if (action === 'resolve') {
        // #6907: user-owned on release — see approverReleaseMismatch.
        if (approverReleaseMismatch(auth, context)) {
          return JSON.stringify({ error: 'approver_auth_mismatch', action });
        }
        if (!input.alertId) return JSON.stringify({ error: 'alertId is required' });

        const alert = await findAlertWithAccess(input.alertId as string, auth);
        if (!alert) return JSON.stringify({ error: 'Alert not found or access denied' });

        // Mirror POST /alerts/:id/resolve: already-resolved is a no-op error and
        // dismissed is terminal (resolving it would let synthetic evaluators
        // re-create the alert the user permanently dismissed). Like the route's,
        // this read is a fast path with a specific message, NOT the concurrency
        // control — the compare-and-swap below is.
        if (alert.status === 'resolved') {
          return JSON.stringify({ error: 'Alert is already resolved' });
        }
        if (alert.status === 'dismissed') {
          return JSON.stringify({ error: 'Cannot resolve a dismissed alert' });
        }

        const resolvedAt = new Date();
        const resolutionNote = (input.resolutionNote as string) ?? 'Resolved via AI assistant';
        // Winner-takes-all (#4094), same predicate as `resolveAlert` and the two
        // HTTP resolve routes. An agent racing a technician — or racing a retried
        // or duplicated tool call of its own — must not republish `alert.resolved`
        // for a transition it did not perform. (At-least-once event delivery,
        // tracked for wave 3.5c in #4085, is not shipped yet; it will raise the
        // odds further when it lands, but the race is already reachable today.)
        const resolveWrite = await db
          .update(alerts)
          .set({
            status: 'resolved',
            resolvedAt,
            resolvedBy: auth.user.id,
            resolutionReason: 'manual',
            resolutionNote
          })
          .where(buildResolveAlertCas(input.alertId as string))
          .returning({ id: alerts.id });

        if (resolveWrite.length === 0) {
          return JSON.stringify({ error: ALERT_CAS_LOST_MESSAGE });
        }

        let resolveEventWarning: string | undefined;
        try {
          await publishEvent(
            'alert.resolved',
            alert.orgId,
            {
              alertId: alert.id,
              ruleId: alert.ruleId,
              deviceId: alert.deviceId,
              resolvedBy: auth.user.id,
              resolutionNote,
              resolvedAt: resolvedAt.toISOString(),
              triggeredAt: alert.triggeredAt.toISOString(),
            },
            'ai-tools',
            { userId: auth.user.id }
          );
        } catch (error) {
          console.error('[AiTools] Failed to publish alert.resolved event:', error);
          resolveEventWarning = 'Alert was resolved but event notification may be delayed';
        }

        await emitAlertStateFeedback({
          orgId: alert.orgId,
          alertId: alert.id,
          eventType: 'alert.resolved',
          outcome: 'resolved',
          actorUserId: auth.user.id,
          occurredAt: resolvedAt,
          metadata: {
            source: 'ai_tools.manage_alerts',
            previousStatus: alert.status,
            hasResolutionNote: Boolean(input.resolutionNote),
          },
        });

        return JSON.stringify({ success: true, message: `Alert "${alert.title}" resolved`, warning: resolveEventWarning });
      }

      if (action === 'suppress') {
        // #6907: user-owned on release — see approverReleaseMismatch.
        if (approverReleaseMismatch(auth, context)) {
          return JSON.stringify({ error: 'approver_auth_mismatch', action });
        }
        if (!input.alertId) return JSON.stringify({ error: 'alertId is required' });

        const alert = await findAlertWithAccess(input.alertId as string, auth);
        if (!alert) return JSON.stringify({ error: 'Alert not found or access denied' });

        // Mirror the REST endpoints (POST /alerts/:id/suppress): a resolved or
        // dismissed alert has nothing to silence, so refuse rather than silently
        // re-open it (dismissed is terminal).
        if (alert.status === 'resolved' || alert.status === 'dismissed') {
          return JSON.stringify({ error: `Cannot suppress a ${alert.status} alert` });
        }

        // suppressDuration: 0 => indefinite ("Forever") suppression, leaving
        // suppressedUntil null (mirrors POST /alerts/:id/suppress with no `until`).
        const forever = Number(input.suppressDuration) === 0;
        const durationHours = forever
          ? null
          : Math.min(Math.max(1, Number(input.suppressDuration) || 24), 720);
        const suppressedUntil = durationHours === null
          ? null
          : new Date(Date.now() + durationHours * 60 * 60 * 1000);
        const occurredAt = new Date();
        const resolutionNote = (input.resolutionNote as string)
          ?? (forever ? 'Suppressed indefinitely via AI assistant' : `Suppressed for ${durationHours}h via AI assistant`);

        // Winner-takes-all (#4101) — same shape as the acknowledge branch above. A
        // stale suppress landing on a just-resolved alert would un-resolve it.
        const suppressWrite = await db
          .update(alerts)
          .set({
            status: 'suppressed',
            suppressedUntil,
            resolutionNote
          })
          .where(buildSuppressAlertCas(input.alertId as string))
          .returning({ id: alerts.id });

        if (suppressWrite.length === 0) {
          return JSON.stringify({ error: ALERT_SUPPRESS_CAS_LOST_MESSAGE });
        }

        const suppressEventPublished = await publishAlertSuppressed({
          alert, suppressedBy: auth.user.id, suppressedUntil, durationHours, source: 'ai-tools',
        });
        const suppressEventWarning = suppressEventPublished
          ? undefined
          : 'Alert was suppressed but event notification may be delayed';

        await emitAlertStateFeedback({
          orgId: alert.orgId,
          alertId: alert.id,
          eventType: 'alert.suppressed',
          dedupeKey: `suppress:${suppressedUntil ? suppressedUntil.toISOString() : 'forever'}`,
          outcome: 'suppressed',
          actorUserId: auth.user.id,
          occurredAt,
          metadata: {
            source: 'ai_tools.manage_alerts',
            previousStatus: alert.status,
            suppressedUntil: suppressedUntil ? suppressedUntil.toISOString() : null,
            durationHours,
          },
        });

        return JSON.stringify({
          success: true,
          message: suppressedUntil
            ? `Alert "${alert.title}" suppressed until ${suppressedUntil.toISOString()}`
            : `Alert "${alert.title}" suppressed indefinitely (Forever)`,
          suppressedUntil: suppressedUntil ? suppressedUntil.toISOString() : null,
          durationHours,
          warning: suppressEventWarning
        });
      }

      return JSON.stringify({ error: `Unknown action: ${action}` });
    }
  });

  // ============================================
  // manage_notification_channels - Tier 1 base with action escalation
  // ============================================

  registerTool({
    tier: 1 as AiToolTier,
    domain: 'integrations',
    searchHint: 'alert delivery channels: list, test, create, update, delete; email, Slack, Teams, webhook, PagerDuty, SMS',
    definition: {
      name: 'manage_notification_channels',
      description: "Manage alert notification channels: email, slack, teams, webhook, pagerduty, sms. Actions: list, test, create, update, delete.",
      input_schema: {
        type: 'object' as const,
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'test', 'create', 'update', 'delete'],
            description: 'The action to perform',
          },
          channelId: {
            type: 'string',
            description: 'Channel UUID (required for test/update/delete)',
          },
          name: {
            type: 'string',
            description: 'Channel name (required for create)',
          },
          type: {
            type: 'string',
            enum: ['email', 'slack', 'teams', 'webhook', 'pagerduty', 'sms'],
            description: 'Channel type (required for create, filter for list)',
          },
          config: {
            type: 'object',
            description: 'Config by type: email recipients[]; slack/teams webhookUrl; webhook url and optional headers; pagerduty routingKey; sms phoneNumbers[].',
          },
          enabled: {
            type: 'boolean',
            description: 'Whether channel is active (default: true)',
          },
          orgId: {
            type: 'string',
            description: 'Organization UUID that will own the new channel (create only). Required unless you can access exactly one organization.',
          },
          limit: {
            type: 'number',
            description: 'Max results (default 25, max 50)',
          },
        },
        required: ['action'],
      },
    },
    handler: async (input, auth) => {
      const action = input.action as string;
      // Reads (list) are not gated by the site-ceiling — test/create/update/delete are.
      if (action !== 'list' && !canMutateOrgWideGovernance(auth)) {
        return JSON.stringify({ error: SITE_CEILING_WRITE_DENIED_MESSAGE });
      }

      if (action === 'list') {
        const limit = Math.min(Math.max(1, Number(input.limit) || 25), 50);

        const conditions: SQL[] = [];
        // Dual-axis (#2130): org-owned channels the caller can reach OR
        // partner-wide channels (org_id NULL) owned by the caller's partner.
        const orgCond = auth.orgCondition(notificationChannels.orgId);
        if (orgCond) {
          conditions.push(
            auth.scope === 'partner' && auth.partnerId
              ? sql`(${orgCond} OR (${notificationChannels.orgId} IS NULL AND ${notificationChannels.partnerId} = ${auth.partnerId}))`
              : orgCond
          );
        }

        if (input.type) {
          conditions.push(eq(notificationChannels.type, input.type as typeof notificationChannels.type.enumValues[number]));
        }

        const channels = await db
          .select({
            id: notificationChannels.id,
            name: notificationChannels.name,
            type: notificationChannels.type,
            enabled: notificationChannels.enabled,
            createdAt: notificationChannels.createdAt,
          })
          .from(notificationChannels)
          .where(conditions.length > 0 ? and(...conditions) : undefined)
          .orderBy(desc(notificationChannels.createdAt))
          .limit(limit);

        return JSON.stringify({ channels, total: channels.length });
      }

      if (action === 'test') {
        if (!input.channelId) {
          return JSON.stringify({ error: 'channelId is required for test action' });
        }

        const channelId = input.channelId as string;

        // Verify channel exists and belongs to org
        const conditions: SQL[] = [eq(notificationChannels.id, channelId)];
        const orgCond = auth.orgCondition(notificationChannels.orgId);
        if (orgCond) conditions.push(orgCond);

        const [channel] = await db
          .select({
            id: notificationChannels.id,
            name: notificationChannels.name,
            type: notificationChannels.type,
            enabled: notificationChannels.enabled,
          })
          .from(notificationChannels)
          .where(and(...conditions))
          .limit(1);

        if (!channel) {
          return JSON.stringify({ error: 'Notification channel not found or access denied' });
        }

        // Return channel details for testing (actual delivery is handled by the notification service)
        return JSON.stringify({
          success: true,
          message: `Channel "${channel.name}" (${channel.type}) verified — use the notification API to send a test message`,
          channel: {
            id: channel.id,
            name: channel.name,
            type: channel.type,
            enabled: channel.enabled,
          },
        });
      }

      if (action === 'create') {
        const resolvedOrg = resolveWritableToolOrgId(auth, typeof input.orgId === 'string' && input.orgId ? input.orgId : undefined);
        if (!resolvedOrg.orgId) return JSON.stringify({ error: resolvedOrg.error ?? 'Organization context required' });
        const orgId = resolvedOrg.orgId;
        // Neither Breeze-managed org (holding, Quick Support) takes configuration.
        const managedOrg = await managedOrgRefusal(orgId);
        if (managedOrg) return JSON.stringify({ error: managedOrg.error, code: managedOrg.code });
        if (!input.name) return JSON.stringify({ error: 'name is required' });
        if (!input.type) return JSON.stringify({ error: 'type is required (email, slack, teams, webhook, pagerduty, sms)' });
        if (!input.config) return JSON.stringify({ error: 'config is required (channel-specific settings)' });

        const channelType = input.type as typeof notificationChannels.type.enumValues[number];
        const configErrors = validateNotificationChannelConfig(channelType, input.config);
        if (configErrors.length > 0) {
          return JSON.stringify({ error: `Invalid ${channelType} channel configuration`, details: configErrors });
        }

        try {
          // Channel row and its config row (#6379) commit together.
          const channel = await db.transaction(async (tx) => {
            const [row] = await tx.insert(notificationChannels).values({
              orgId,
              name: input.name as string,
              type: channelType,
              enabled: input.enabled !== false,
            }).returning();
            if (!row) return null;
            await writeNotificationChannelConfig(row.id, encryptNotificationChannelConfig(channelType, input.config), tx);
            return row;
          });
          if (!channel) return JSON.stringify({ error: 'Failed to create notification channel' });

          return JSON.stringify({ success: true, channelId: channel.id, name: channel.name, type: channel.type });
        } catch (err: unknown) {
          const message = sanitizeThrownToolError('alerts', err);
          return JSON.stringify({ error: `Failed to create channel: ${message}` });
        }
      }

      if (action === 'update') {
        if (!input.channelId) return JSON.stringify({ error: 'channelId is required for update' });

        const conditions: SQL[] = [eq(notificationChannels.id, input.channelId as string)];
        // Dual-axis (#2130) — see the list action.
        const orgCond = auth.orgCondition(notificationChannels.orgId);
        if (orgCond) {
          conditions.push(
            auth.scope === 'partner' && auth.partnerId
              ? sql`(${orgCond} OR (${notificationChannels.orgId} IS NULL AND ${notificationChannels.partnerId} = ${auth.partnerId}))`
              : orgCond
          );
        }

        const [existing] = await selectNotificationChannelsWithConfig(and(...conditions), { limit: 1 });
        if (!existing) return JSON.stringify({ error: 'Notification channel not found or access denied' });
        // Neither Breeze-managed org takes configuration, on update as on
        // create (same refusal as the HTTP route).
        if (existing.orgId) {
          const managedOrg = await managedOrgRefusal(existing.orgId);
          if (managedOrg) return JSON.stringify({ error: managedOrg.error, code: managedOrg.code });
        }

        // Partner-wide channels are administrable only with the partner-wide
        // capability (same gate as the HTTP route, #2130).
        if (existing.orgId === null && !canManagePartnerWidePolicies(auth)) {
          return JSON.stringify({ error: 'Modifying a partner-wide notification channel requires full partner org access (orgAccess must be "all")' });
        }

        // Channel type is immutable after creation: the config crypto + validation
        // below all run under `existing.type`, so allowing a type change here would
        // encrypt/validate the config for the OLD type and persist it under the NEW
        // type — a wrong-key/wrong-schema row. Mirror the HTTP route, which does not
        // allow type changes: reject rather than silently corrupt.
        if (typeof input.type === 'string' && input.type !== existing.type) {
          return JSON.stringify({ error: 'Channel type cannot be changed after creation; create a new channel instead' });
        }

        const updates: Record<string, unknown> = { updatedAt: new Date() };
        let nextConfig: unknown;
        if (typeof input.name === 'string') updates.name = input.name;
        if (input.config !== undefined && input.config !== null) {
          // Merging needs the stored config (masked secrets resolve against
          // it); a missing notification_channel_configs row (#6379) would
          // silently drop them.
          if (existing.config === null || existing.config === undefined) {
            console.error(`[aiToolsAlerts] Channel ${existing.id} has no config row (notification_channel_configs) — config update refused`);
            return JSON.stringify({ error: 'Notification channel has no stored configuration' });
          }
          if (
            existing.type === 'webhook'
            && webhookOriginChangeWouldRetainAuthorization(
              decryptNotificationChannelConfig(existing.type, existing.config),
              input.config,
              isMaskedIntegrationSecret,
            )
          ) {
            return JSON.stringify({
              error: 'Webhook authorization and custom headers must be re-entered or explicitly cleared when changing the endpoint origin',
            });
          }
          // Mirror the HTTP PUT route: merge incoming config with the existing
          // encrypted config (preserving masked/preserved secret fields), then
          // decrypt to validate the resolved config, then re-encrypt for storage.
          const mergedEncrypted = encryptNotificationChannelConfig(existing.type, input.config, existing.config);
          const configForValidation = decryptNotificationChannelConfig(existing.type, mergedEncrypted);
          const configErrors = validateNotificationChannelConfig(existing.type, configForValidation);
          if (configErrors.length > 0) {
            return JSON.stringify({ error: `Invalid ${existing.type} channel configuration`, details: configErrors });
          }
          nextConfig = mergedEncrypted;
        }
        if (typeof input.enabled === 'boolean') updates.enabled = input.enabled;

        await db.transaction(async (tx) => {
          await tx.update(notificationChannels).set(updates).where(eq(notificationChannels.id, existing.id));
          if (nextConfig !== undefined) await writeNotificationChannelConfig(existing.id, nextConfig, tx);
        });
        return JSON.stringify({ success: true, message: `Channel "${existing.name}" updated` });
      }

      if (action === 'delete') {
        if (!input.channelId) return JSON.stringify({ error: 'channelId is required for delete' });

        const conditions: SQL[] = [eq(notificationChannels.id, input.channelId as string)];
        // Dual-axis (#2130) — see the list action.
        const orgCond = auth.orgCondition(notificationChannels.orgId);
        if (orgCond) {
          conditions.push(
            auth.scope === 'partner' && auth.partnerId
              ? sql`(${orgCond} OR (${notificationChannels.orgId} IS NULL AND ${notificationChannels.partnerId} = ${auth.partnerId}))`
              : orgCond
          );
        }

        const [existing] = await db.select({ id: notificationChannels.id, name: notificationChannels.name, orgId: notificationChannels.orgId, partnerId: notificationChannels.partnerId }).from(notificationChannels).where(and(...conditions)).limit(1);
        if (!existing) return JSON.stringify({ error: 'Notification channel not found or access denied' });

        // Partner-wide channels are administrable only with the partner-wide
        // capability (same gate as the HTTP route, #2130).
        if (existing.orgId === null && !canManagePartnerWidePolicies(auth)) {
          return JSON.stringify({ error: 'Modifying a partner-wide notification channel requires full partner org access (orgAccess must be "all")' });
        }

        const routingRuleIds = await db.transaction(async (tx) => {
          const ruleIds = await removeChannelFromWritableRoutingRules(tx, existing.id, auth);
          await tx.delete(notificationChannels).where(eq(notificationChannels.id, existing.id));
          return ruleIds;
        });
        auditToolWrite(auth, {
          orgId: existing.orgId,
          partnerId: existing.partnerId,
          action: 'notification_channel.delete',
          resourceType: 'notification_channel',
          resourceId: existing.id,
          resourceName: existing.name,
          details: { routingRuleIds },
        });
        return JSON.stringify({ success: true, message: `Channel "${existing.name}" deleted` });
      }

      return JSON.stringify({ error: `Unknown action: ${action}` });
    },
  });
}
