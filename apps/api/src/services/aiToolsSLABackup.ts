/**
 * AI Backup SLA Tools
 *
 * 4 backup SLA tools for listing configured SLA policies, reviewing breach
 * events, generating compliance summaries, and creating or updating configs.
 * Each tool wraps existing DB schema with org-scoped isolation.
 */

import { db } from '../db';
import { findPartnerOwnedGroupIds, partnerGroupTargetRefusal } from './deviceGroupOwnership';
import {
  backupSlaConfigs,
  backupSlaEvents,
  devices,
  recoveryReadiness,
} from '../db/schema';
import {
  eq,
  and,
  desc,
  gte,
  inArray,
  isNull,
  lte,
  sql,
  SQL,
} from 'drizzle-orm';
import type { AuthContext } from '../middleware/auth';
import { mfaGatedToolError } from './aiToolMfaGate';
import { hasSlaTarget, slaScopeChanged, summarizeSlaCompliance, SLA_EMPTY_SCOPE_MESSAGE } from './backupSlaSummary';
import type { AiTool } from './aiTools';
import { resolveSiteAllowedDeviceIds, runFrozenDeviceIds, SITE_SCOPE_EMPTY_NOTE } from './aiToolsSiteScope';
import { canMutateOrgWideGovernance, SITE_CEILING_WRITE_DENIED_MESSAGE } from './siteCeilingAccess';
import { resolveWritableToolOrgId } from './aiToolWriteOrg';
import { managedOrgRefusal } from './unassignedPool/protectedOrg';

type SlaHandler = (input: Record<string, unknown>, auth: AuthContext) => Promise<string>;

// ============================================
// Helpers
// ============================================

function getOrgId(auth: AuthContext): string | null {
  return auth.orgId ?? auth.accessibleOrgIds?.[0] ?? null;
}

function orgWhere(auth: AuthContext, orgIdCol: ReturnType<typeof eq> | any): SQL | undefined {
  return auth.orgCondition(orgIdCol) ?? undefined;
}

/** Wrap handler in try-catch so DB/runtime errors return JSON instead of crashing */
function safeHandler(toolName: string, fn: SlaHandler): SlaHandler {
  return async (input, auth) => {
    try {
      return await fn(input, auth);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Internal error';
      console.error(`[sla:${toolName}] ${err?.constructor?.name ?? 'Error'}:`, message, err);
      return JSON.stringify({ error: 'Operation failed. Check server logs for details.' });
    }
  };
}

function clampLimit(value: unknown, fallback = 25, max = 100): number {
  return Math.min(Math.max(1, Number(value) || fallback), max);
}

/**
 * Resolve the device-id set a site-restricted caller may read. Returns `null`
 * for unrestricted callers (no narrowing) and `[]` for a site-restricted caller
 * with zero in-scope devices (callers short-circuit to empty results). The site
 * axis is app-layer authz — Postgres RLS does NOT enforce it.
 */
async function resolveSiteScopedDeviceIds(auth: AuthContext): Promise<string[] | null> {
  // Null ONLY when neither axis is set. A device-LESS analysis run has the
  // exact-device axis and no site axis; returning `null` for it would report
  // org-wide SLA state to a single-device run (#6096 RC3).
  if (!auth.allowedSiteIds || !auth.canAccessSite) return runFrozenDeviceIds(auth);
  const orgId = getOrgId(auth);
  if (!orgId) return []; // restricted caller without an org context — fail closed
  return resolveSiteAllowedDeviceIds(orgId, auth);
}

// ============================================
// Register all SLA tools into the aiTools Map
// ============================================

export function registerSLABackupTools(aiTools: Map<string, AiTool>): void {
  function registerTool(tool: AiTool): void {
    aiTools.set(tool.definition.name, tool);
  }

  // ============================================
  // 1. query_backup_sla — List SLA configs
  // ============================================

  registerTool({
    tier: 1,
    domain: 'backup',
    searchHint: 'backup SLA configurations, active breaches and compliance state',
    definition: {
      name: 'query_backup_sla',
      description: 'List backup SLA configurations with active breach counts and compliance state.',
      input_schema: {
        type: 'object' as const,
        properties: {
          isActive: { type: 'boolean', description: 'Filter active or inactive SLA configs' },
          limit: { type: 'number', description: 'Max results (default 25, max 100)' },
        },
        required: [],
      },
    },
    handler: safeHandler('query_backup_sla', async (input, auth) => {
      const conditions: SQL[] = [];
      const oc = orgWhere(auth, backupSlaConfigs.orgId);
      if (oc) conditions.push(oc);
      if (typeof input.isActive === 'boolean') conditions.push(eq(backupSlaConfigs.isActive, input.isActive));

      const limit = clampLimit(input.limit);
      const configs = await db
        .select()
        .from(backupSlaConfigs)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(backupSlaConfigs.createdAt))
        .limit(limit);

      if (configs.length === 0) {
        return JSON.stringify({ configs: [], showing: 0 });
      }

      const breachConditions: SQL[] = [isNull(backupSlaEvents.resolvedAt), inArray(backupSlaEvents.slaConfigId, configs.map((config) => config.id))];
      const bc = orgWhere(auth, backupSlaEvents.orgId);
      if (bc) breachConditions.push(bc);

      // Site axis (app-layer only; RLS does NOT enforce it): a site-restricted
      // caller's breach counts must only reflect its in-scope devices.
      const allowedDeviceIds = await resolveSiteScopedDeviceIds(auth);
      if (allowedDeviceIds != null) {
        if (allowedDeviceIds.length === 0) {
          // No in-scope devices: the caller cannot observe any breach events, so
          // compliance is indeterminate — never fabricate a healthy 'compliant'.
          return JSON.stringify({
            configs: configs.map(({ targetDevices, targetGroups, ...config }) => ({
              ...config,
              complianceStatus: 'unknown',
              activeBreaches: null,
              // Counts only — the raw rosters are device/group UUID lists, and
              // this is the branch whose whole point is that the caller can see
              // NOTHING about the devices in question (#6096 I5).
              targetDeviceCount: Array.isArray(targetDevices) ? targetDevices.length : 0,
              targetGroupCount: Array.isArray(targetGroups) ? targetGroups.length : 0,
            })),
            showing: configs.length,
            scopeNote: SITE_SCOPE_EMPTY_NOTE,
          });
        }
        breachConditions.push(inArray(backupSlaEvents.deviceId, allowedDeviceIds));
      }

      const breachCounts = await db
        .select({
          slaConfigId: backupSlaEvents.slaConfigId,
          count: sql<number>`count(*)::int`,
        })
        .from(backupSlaEvents)
        .where(and(...breachConditions))
        .groupBy(backupSlaEvents.slaConfigId);

      const breachMap = new Map(breachCounts.map((entry) => [entry.slaConfigId, entry.count]));
      const rows = configs.map(({ targetDevices, targetGroups, ...config }) => {
        const activeBreaches = breachMap.get(config.id) ?? 0;
        return {
          ...config,
          // A config that targets nothing measures nothing: never 'compliant' (#12335).
          complianceStatus: activeBreaches > 0 ? 'breach' : hasSlaTarget(targetDevices, targetGroups) ? 'compliant' : 'unmeasured',
          activeBreaches,
          // Same as above: this tool reports SLA COMPLIANCE, and the counts are
          // what it promises. The rosters would hand a device-bound run the ids
          // of every sibling the SLA covers.
          targetDeviceCount: Array.isArray(targetDevices) ? targetDevices.length : 0,
          targetGroupCount: Array.isArray(targetGroups) ? targetGroups.length : 0,
        };
      });

      return JSON.stringify({ configs: rows, showing: rows.length });
    }),
  });

  // ============================================
  // 2. get_sla_breaches — List breach events
  // ============================================

  registerTool({
    tier: 1,
    domain: 'backup',
    searchHint: 'backup SLA breach events by device, configuration, event type or time range',
    deviceArgs: ['deviceId'],
    definition: {
      name: 'get_sla_breaches',
      description: 'List backup SLA breach events with optional filters for config, device, event type, and timeframe.',
      input_schema: {
        type: 'object' as const,
        properties: {
          configId: { type: 'string', description: 'Filter to a specific SLA config UUID' },
          deviceId: { type: 'string', description: 'Filter to a specific device UUID' },
          eventType: { type: 'string', description: 'Filter by breach event type' },
          unresolvedOnly: { type: 'boolean', description: 'Only show unresolved breach events' },
          from: { type: 'string', description: 'Filter events detected at or after this ISO datetime' },
          to: { type: 'string', description: 'Filter events detected at or before this ISO datetime' },
          limit: { type: 'number', description: 'Max results (default 25, max 100)' },
        },
        required: [],
      },
    },
    handler: safeHandler('get_sla_breaches', async (input, auth) => {
      const conditions: SQL[] = [];
      const oc = orgWhere(auth, backupSlaEvents.orgId);
      if (oc) conditions.push(oc);
      if (typeof input.configId === 'string') conditions.push(eq(backupSlaEvents.slaConfigId, input.configId));
      if (typeof input.deviceId === 'string') conditions.push(eq(backupSlaEvents.deviceId, input.deviceId));
      if (typeof input.eventType === 'string') conditions.push(eq(backupSlaEvents.eventType, input.eventType));
      if (input.unresolvedOnly === true) conditions.push(isNull(backupSlaEvents.resolvedAt));

      // Site axis (app-layer only; RLS does NOT enforce it). backupSlaEvents has
      // no site_id column, so narrow by the in-scope device-id set (this also
      // scopes the hostname join). A restricted caller with zero in-scope
      // devices short-circuits to empty results. Intersects with the optional
      // deviceId filter above (most-restrictive wins). Breach events not tied
      // to a device (deviceId null) are excluded for a restricted caller
      // (fail closed).
      const allowedDeviceIds = await resolveSiteScopedDeviceIds(auth);
      if (allowedDeviceIds != null) {
        if (allowedDeviceIds.length === 0) {
          return JSON.stringify({ breaches: [], showing: 0, scopeNote: SITE_SCOPE_EMPTY_NOTE });
        }
        conditions.push(inArray(backupSlaEvents.deviceId, allowedDeviceIds));
      }

      if (typeof input.from === 'string') {
        const from = new Date(input.from);
        if (!Number.isNaN(from.getTime())) conditions.push(gte(backupSlaEvents.detectedAt, from));
      }
      if (typeof input.to === 'string') {
        const to = new Date(input.to);
        if (!Number.isNaN(to.getTime())) conditions.push(lte(backupSlaEvents.detectedAt, to));
      }

      const limit = clampLimit(input.limit);
      const breaches = await db
        .select({
          id: backupSlaEvents.id,
          slaConfigId: backupSlaEvents.slaConfigId,
          slaName: backupSlaConfigs.name,
          deviceId: backupSlaEvents.deviceId,
          hostname: devices.hostname,
          eventType: backupSlaEvents.eventType,
          details: backupSlaEvents.details,
          detectedAt: backupSlaEvents.detectedAt,
          resolvedAt: backupSlaEvents.resolvedAt,
        })
        .from(backupSlaEvents)
        .leftJoin(backupSlaConfigs, eq(backupSlaEvents.slaConfigId, backupSlaConfigs.id))
        .leftJoin(devices, eq(backupSlaEvents.deviceId, devices.id))
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(desc(backupSlaEvents.detectedAt))
        .limit(limit);

      return JSON.stringify({ breaches, showing: breaches.length });
    }),
  });

  // ============================================
  // 3. get_sla_compliance_report — Compliance summary
  // ============================================

  registerTool({
    tier: 1,
    domain: 'backup',
    searchHint: 'backup SLA compliance summary and historical breach reporting for an organization',
    definition: {
      name: 'get_sla_compliance_report',
      description: 'Get a backup SLA compliance summary for the accessible organization scope.',
      input_schema: {
        type: 'object' as const,
        properties: {
          daysBack: { type: 'number', description: 'Reporting window in days for historical events (default 30)' },
        },
        required: [],
      },
    },
    handler: safeHandler('get_sla_compliance_report', async (input, auth) => {
      const daysBack = Math.min(Math.max(1, Number(input.daysBack) || 30), 365);
      const windowStart = new Date(Date.now() - daysBack * 24 * 60 * 60 * 1000);

      const configConditions: SQL[] = [eq(backupSlaConfigs.isActive, true)];
      const cc = orgWhere(auth, backupSlaConfigs.orgId);
      if (cc) configConditions.push(cc);

      const activeEventConditions: SQL[] = [isNull(backupSlaEvents.resolvedAt)];
      const aec = orgWhere(auth, backupSlaEvents.orgId);
      if (aec) activeEventConditions.push(aec);

      const historyConditions: SQL[] = [gte(backupSlaEvents.detectedAt, windowStart)];
      const hc = orgWhere(auth, backupSlaEvents.orgId);
      if (hc) historyConditions.push(hc);

      const readinessConditions: SQL[] = [];
      const rc = orgWhere(auth, recoveryReadiness.orgId);
      if (rc) readinessConditions.push(rc);

      // Site axis (app-layer only; RLS does NOT enforce it). The report's
      // device linkage is backupSlaEvents.deviceId / recoveryReadiness.deviceId,
      // so narrow every device-linked aggregate to the in-scope device-id set.
      // backupSlaConfigs is org-level config metadata (not device-linked) and
      // stays org-scoped. A restricted caller with zero in-scope devices
      // short-circuits before any scan (fail closed; events with deviceId null
      // are excluded for a restricted caller).
      const allowedDeviceIds = await resolveSiteScopedDeviceIds(auth);
      if (allowedDeviceIds != null) {
        if (allowedDeviceIds.length === 0) {
          // No in-scope devices: device-derived metrics are indeterminate — never
          // fabricate a healthy 100%. Configs are org-level metadata the caller
          // may legitimately see, so still report the real org-scoped count.
          const visibleActiveConfigs = await db
            .select({ count: sql<number>`count(*)::int` })
            .from(backupSlaConfigs)
            .where(and(...configConditions))
            .then((rows) => rows[0]?.count ?? 0);
          return JSON.stringify({
            reportWindowDays: daysBack,
            activeConfigs: visibleActiveConfigs,
            compliantConfigs: null,
            activeBreaches: 0,
            configsWithBreaches: null,
            compliancePercent: null,
            totalEventsInWindow: 0,
            avgEstimatedRpoMinutes: null,
            avgEstimatedRtoMinutes: null,
            scopeNote: SITE_SCOPE_EMPTY_NOTE,
          });
        }
        activeEventConditions.push(inArray(backupSlaEvents.deviceId, allowedDeviceIds));
        historyConditions.push(inArray(backupSlaEvents.deviceId, allowedDeviceIds));
        readinessConditions.push(inArray(recoveryReadiness.deviceId, allowedDeviceIds));
      }

      const [activeConfigRows, activeBreaches, totalEvents, readiness, breachedConfigRows] = await Promise.all([
        db
          .select({
            id: backupSlaConfigs.id,
            targetDevices: backupSlaConfigs.targetDevices,
            targetGroups: backupSlaConfigs.targetGroups,
            lastEvaluatedAt: backupSlaConfigs.lastEvaluatedAt,
          })
          .from(backupSlaConfigs)
          .where(and(...configConditions)),
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(backupSlaEvents)
          .where(and(...activeEventConditions))
          .then((rows) => rows[0]?.count ?? 0),
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(backupSlaEvents)
          .where(and(...historyConditions))
          .then((rows) => rows[0]?.count ?? 0),
        db
          .select({
            avgRpo: sql<number | null>`round(avg(${recoveryReadiness.estimatedRpoMinutes}))::int`,
            avgRto: sql<number | null>`round(avg(${recoveryReadiness.estimatedRtoMinutes}))::int`,
          })
          .from(recoveryReadiness)
          .where(readinessConditions.length > 0 ? and(...readinessConditions) : undefined)
          .then((rows) => rows[0] ?? { avgRpo: null, avgRto: null }),
        db
          .selectDistinct({ slaConfigId: backupSlaEvents.slaConfigId })
          .from(backupSlaEvents)
          .where(and(...activeEventConditions)),
      ]);

      const summary = summarizeSlaCompliance(
        activeConfigRows,
        breachedConfigRows.map((r) => r.slaConfigId).filter((id): id is string => typeof id === 'string'),
      );
      const hasMeasurement = summary.measuredConfigs > 0;

      return JSON.stringify({
        reportWindowDays: daysBack,
        activeConfigs: summary.activeConfigs,
        measuredConfigs: summary.measuredConfigs,
        unscopedConfigs: summary.unscopedConfigs,
        unevaluatedConfigs: summary.unevaluatedConfigs,
        compliantConfigs: summary.compliantConfigs,
        activeBreaches,
        configsWithBreaches: breachedConfigRows.length,
        // null = nothing measured (no config, or none targets a device). Never 100 for "no data".
        compliancePercent: summary.compliancePercent,
        totalEventsInWindow: totalEvents,
        avgEstimatedRpoMinutes: hasMeasurement ? (readiness.avgRpo ?? null) : null,
        avgEstimatedRtoMinutes: hasMeasurement ? (readiness.avgRto ?? null) : null,
      });
    }),
  });

  // ============================================
  // 4. configure_backup_sla — Create or update SLA config
  // ============================================

  registerTool({
    tier: 2,
    domain: 'backup',
    searchHint: 'backup SLA configurations: create, update recovery targets, device scope and breach alerts',
    deviceArgs: ['targetDevices'],
    definition: {
      name: 'configure_backup_sla',
      description: 'Create or update a backup SLA configuration. Actions: create, update.',
      input_schema: {
        type: 'object' as const,
        properties: {
          action: {
            type: 'string',
            enum: ['create', 'update'],
            description: 'The SLA configuration action to perform',
          },
          configId: { type: 'string', description: 'SLA config UUID for updates' },
          name: { type: 'string', description: 'SLA config name' },
          rpoTargetMinutes: { type: 'number', description: 'Recovery point objective target in minutes' },
          rtoTargetMinutes: { type: 'number', description: 'Recovery time objective target in minutes' },
          targetDevices: {
            type: 'array',
            items: { type: 'string' },
            description: 'Device UUIDs in scope for the SLA. A create needs at least one device or group; an SLA that targets nothing measures nothing.',
          },
          targetGroups: {
            type: 'array',
            items: { type: 'string' },
            description: 'Group UUIDs in scope for the SLA',
          },
          alertOnBreach: { type: 'boolean', description: 'Whether to alert when a breach is detected' },
          isActive: { type: 'boolean', description: 'Whether the SLA config is active' },
          orgId: {
            type: 'string',
            description: 'Organization UUID that will own the new SLA config (create only). Required unless you can access exactly one organization.',
          },
        },
        required: ['action'],
      },
    },
    handler: safeHandler('configure_backup_sla', async (input, auth) => {
      const mfaError = mfaGatedToolError('configure_backup_sla', typeof input.action === 'string' ? input.action : undefined, auth);
      if (mfaError) return mfaError;
      const action = input.action as string;

      // A backup SLA config is an ORG-WIDE governance object: it is created and
      // edited without necessarily naming any device, and the worker fans it out
      // over `targetDevices`/`targetGroups`. `deviceArgs: ['targetDevices']`
      // above only guards the argument when it is PRESENT, so it no-ops on a
      // create/update that omits it (#6096 I3) — hence a ceiling check on the
      // caller itself, covering the site axis AND the exact-device axis.
      if (!canMutateOrgWideGovernance(auth)) {
        return JSON.stringify({ error: SITE_CEILING_WRITE_DENIED_MESSAGE });
      }

      if (action === 'create' || action === 'update') {
        const partnerGroupIds = await findPartnerOwnedGroupIds(Array.isArray(input.targetGroups) ? input.targetGroups as string[] : []);
        if (partnerGroupIds.length > 0) return JSON.stringify(partnerGroupTargetRefusal(partnerGroupIds));
      }

      if (action === 'create') {
        const resolvedSlaOrg = resolveWritableToolOrgId(auth, typeof input.orgId === 'string' && input.orgId ? input.orgId : undefined);
        if (!resolvedSlaOrg.orgId) return JSON.stringify({ error: resolvedSlaOrg.error ?? 'Organization context required' });
        const orgId = resolvedSlaOrg.orgId;
        // Neither Breeze-managed org (holding, Quick Support) takes configuration.
        const managedOrg = await managedOrgRefusal(orgId);
        if (managedOrg) return JSON.stringify({ error: managedOrg.error, code: managedOrg.code });
        if (typeof input.name !== 'string' || input.name.trim().length === 0) {
          return JSON.stringify({ error: 'name is required for create' });
        }
        if (input.rpoTargetMinutes === undefined || input.rtoTargetMinutes === undefined) {
          return JSON.stringify({ error: 'rpoTargetMinutes and rtoTargetMinutes are required for create' });
        }

        if (!hasSlaTarget(input.targetDevices, input.targetGroups)) {
          return JSON.stringify({ error: SLA_EMPTY_SCOPE_MESSAGE });
        }

        const now = new Date();
        const [config] = await db
          .insert(backupSlaConfigs)
          .values({
            orgId,
            name: input.name.trim(),
            rpoTargetMinutes: Number(input.rpoTargetMinutes),
            rtoTargetMinutes: Number(input.rtoTargetMinutes),
            targetDevices: Array.isArray(input.targetDevices) ? input.targetDevices : [],
            targetGroups: Array.isArray(input.targetGroups) ? input.targetGroups : [],
            alertOnBreach: typeof input.alertOnBreach === 'boolean' ? input.alertOnBreach : true,
            isActive: typeof input.isActive === 'boolean' ? input.isActive : true,
            createdAt: now,
            updatedAt: now,
          })
          .returning();

        return JSON.stringify({ success: true, config });
      }

      if (action === 'update') {
        const configId = input.configId as string;
        if (!configId) return JSON.stringify({ error: 'configId is required for update' });

        const configConditions: SQL[] = [eq(backupSlaConfigs.id, configId)];
        const cc = orgWhere(auth, backupSlaConfigs.orgId);
        if (cc) configConditions.push(cc);
        const [existing] = await db
          .select({
            id: backupSlaConfigs.id,
            orgId: backupSlaConfigs.orgId,
            targetDevices: backupSlaConfigs.targetDevices,
            targetGroups: backupSlaConfigs.targetGroups,
          })
          .from(backupSlaConfigs)
          .where(and(...configConditions))
          .limit(1);

        if (!existing) return JSON.stringify({ error: 'SLA config not found or access denied' });
        // Neither Breeze-managed org takes configuration, on update as on
        // create (same refusal as the HTTP route).
        const managedOrg = await managedOrgRefusal(existing.orgId);
        if (managedOrg) return JSON.stringify({ error: managedOrg.error, code: managedOrg.code });

        // Judge the scope the row would end up with; legacy empty-scope rows stay
        // editable as long as the update does not touch targets.
        if (Array.isArray(input.targetDevices) || Array.isArray(input.targetGroups)) {
          const nextDevices = Array.isArray(input.targetDevices) ? input.targetDevices : existing.targetDevices;
          const nextGroups = Array.isArray(input.targetGroups) ? input.targetGroups : existing.targetGroups;
          if (!hasSlaTarget(nextDevices, nextGroups)) return JSON.stringify({ error: SLA_EMPTY_SCOPE_MESSAGE });
        }

        const updateData: Record<string, unknown> = { updatedAt: new Date() };
        if (typeof input.name === 'string') updateData.name = input.name.trim();
        if (input.rpoTargetMinutes !== undefined) updateData.rpoTargetMinutes = Number(input.rpoTargetMinutes);
        if (input.rtoTargetMinutes !== undefined) updateData.rtoTargetMinutes = Number(input.rtoTargetMinutes);
        if (Array.isArray(input.targetDevices)) updateData.targetDevices = input.targetDevices;
        if (Array.isArray(input.targetGroups)) updateData.targetGroups = input.targetGroups;
        // A changed scope has not been evaluated yet: not measured until the worker re-checks it.
        if (slaScopeChanged(
          existing,
          Array.isArray(input.targetDevices) ? input.targetDevices : existing.targetDevices,
          Array.isArray(input.targetGroups) ? input.targetGroups : existing.targetGroups,
        )) updateData.lastEvaluatedAt = null;
        if (typeof input.alertOnBreach === 'boolean') updateData.alertOnBreach = input.alertOnBreach;
        if (typeof input.isActive === 'boolean') updateData.isActive = input.isActive;

        const [config] = await db
          .update(backupSlaConfigs)
          .set(updateData)
          .where(eq(backupSlaConfigs.id, configId))
          .returning();

        return JSON.stringify({ success: true, config });
      }

      return JSON.stringify({ error: `Unknown action: ${action}` });
    }),
  });
}
