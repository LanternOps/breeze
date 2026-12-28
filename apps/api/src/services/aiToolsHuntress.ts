/**
 * AI Huntress Tools
 *
 * Tools for querying Huntress integration health, incidents, and triggering manual syncs.
 * - get_huntress_status (Tier 1): Integration health, agent coverage, incident summary
 * - get_huntress_incidents (Tier 1): Query incidents with filters, or read one in full by id
 * - get_huntress_agents (Tier 1): Huntress agents with their Breeze device mapping
 * - sync_huntress_data (Tier 2): Trigger manual Huntress sync
 */

import { db } from '../db';
import {
  devices,
  huntressIntegrations,
  huntressAgents,
  huntressIncidents,
} from '../db/schema';
import { eq, and, asc, desc, sql, ilike, inArray, isNull, isNotNull, SQL } from 'drizzle-orm';
import type { AuthContext } from '../middleware/auth';
import { mfaGatedToolError } from './aiToolMfaGate';
import { escapeLike } from '../utils/sql';
import type { AiTool } from './aiTools';
import {
  deviceScopeCondition,
  resolveSiteAllowedDeviceIds,
  SITE_SCOPE_EMPTY_NOTE,
} from './aiToolsSiteScope';
import { scheduleHuntressSync } from '../jobs/huntressSync';
import { resolveReadableToolOrgScope } from './aiToolWriteOrg';
import { offlineStatusSqlList, resolvedStatusSqlList } from './huntressConstants';
import { activeIntegrationIds } from './securityIntegrationDisconnect';

type AiToolTier = 1 | 2 | 3 | 4;

/**
 * List rows carry a short description preview; the full text, the
 * recommendation and the raw vendor `details` jsonb come back only from a
 * single-incident read (`incidentId`). Full rows made a 42-incident page too
 * large for the chat budget, so the whole result was replaced by a row-less
 * digest (#10393).
 */
const INCIDENT_DESCRIPTION_PREVIEW_CHARS = 200;

function previewText(text: string | null): { text: string | null; truncated: boolean } {
  if (typeof text !== 'string') return { text, truncated: false };
  const codePoints = Array.from(text);
  if (codePoints.length <= INCIDENT_DESCRIPTION_PREVIEW_CHARS) return { text, truncated: false };
  return { text: `${codePoints.slice(0, INCIDENT_DESCRIPTION_PREVIEW_CHARS).join('').trimEnd()}…`, truncated: true };
}

/**
 * An incident keeps the device id it was reported against. The device is
 * joined only while it is still in the incident's organization: after a move
 * the stored id would otherwise pick up another organization's device.
 */
const incidentDeviceJoin = and(
  eq(huntressIncidents.deviceId, devices.id),
  eq(devices.orgId, huntressIncidents.orgId),
)!;

export function registerHuntressTools(aiTools: Map<string, AiTool>): void {
  function registerTool(tool: AiTool): void {
    aiTools.set(tool.definition.name, tool);
  }

  // ============================================
  // get_huntress_status - Tier 1 (read-only)
  // ============================================

  registerTool({
    tier: 1,
    domain: 'integrations',
    searchHint: 'Huntress integration health, agent coverage and incident summary',
    definition: {
      name: 'get_huntress_status',
      description: 'Get Huntress integration health, agent coverage, and open-incident counts (total and by severity). Use get_huntress_agents to list unmapped or offline agents.',
      input_schema: {
        type: 'object' as const,
        properties: {
          orgId: { type: 'string', description: 'Optional organization UUID filter' },
          integrationId: { type: 'string', description: 'Optional Huntress integration UUID filter' },
        }
      }
    },
    handler: async (input, auth) => {
      const RESULT_LIMIT = 50;
      const requestedOrgId = typeof input.orgId === 'string' ? input.orgId : undefined;
      if (requestedOrgId && !auth.canAccessOrg(requestedOrgId)) {
        return JSON.stringify({ error: 'Access denied to this organization' });
      }

      const conditions: SQL[] = [];
      if (auth.partnerId) conditions.push(eq(huntressIntegrations.partnerId, auth.partnerId));
      if (typeof input.integrationId === 'string') conditions.push(eq(huntressIntegrations.id, input.integrationId));
      const where = conditions.length > 0 ? and(...conditions) : undefined;

      const integrations = await db
        .select({
          id: huntressIntegrations.id,
          partnerId: huntressIntegrations.partnerId,
          name: huntressIntegrations.name,
          isActive: huntressIntegrations.isActive,
          lastSyncAt: huntressIntegrations.lastSyncAt,
          lastSyncStatus: huntressIntegrations.lastSyncStatus,
          lastSyncError: huntressIntegrations.lastSyncError,
        })
        .from(huntressIntegrations)
        .where(where)
        .orderBy(desc(huntressIntegrations.createdAt))
        .limit(RESULT_LIMIT);

      if (integrations.length === 0) {
        return JSON.stringify({
          integrations: [],
          summary: {
            totalIntegrations: 0,
            totalAgents: 0,
            mappedAgents: 0,
            unmappedAgents: 0,
            offlineAgents: 0,
            openIncidents: 0,
          },
          pagination: {
            limit: RESULT_LIMIT,
            returned: 0,
            total: 0,
            truncated: false,
          },
        });
      }

      const integrationIds = integrations.map((integration) => integration.id);
      const agentScopedConditions: SQL[] = [inArray(huntressAgents.integrationId, integrationIds)];
      const incidentScopedConditions: SQL[] = [inArray(huntressIncidents.integrationId, integrationIds)];
      const agentOrgCondition = auth.orgCondition(huntressAgents.orgId);
      const incidentOrgCondition = auth.orgCondition(huntressIncidents.orgId);
      if (agentOrgCondition) agentScopedConditions.push(agentOrgCondition);
      if (incidentOrgCondition) incidentScopedConditions.push(incidentOrgCondition);
      if (requestedOrgId) {
        agentScopedConditions.push(eq(huntressAgents.orgId, requestedOrgId));
        incidentScopedConditions.push(eq(huntressIncidents.orgId, requestedOrgId));
      }

      // Site axis (SR5-19; app-layer only, RLS does NOT enforce it). Neither
      // huntress_agents nor huntress_incidents carries a site_id, so — like the
      // get_huntress_incidents sibling below — narrow every aggregate (summary +
      // per-integration agent/incident/severity counts) to the caller's in-scope
      // device set. A restricted caller with zero in-scope devices short-circuits
      // to an empty summary (fail closed). Agents/incidents not mapped to a device
      // (device_id NULL) are excluded for a restricted caller. No-op otherwise.
      if (auth.allowedSiteIds && auth.canAccessSite) {
        const queryOrgId = requestedOrgId ?? auth.orgId ?? auth.accessibleOrgIds?.[0] ?? null;
        const allowed = queryOrgId ? await resolveSiteAllowedDeviceIds(queryOrgId, auth) : [];
        if (!allowed || allowed.length === 0) {
          return JSON.stringify({
            integrations: [],
            summary: {
              totalIntegrations: 0,
              totalAgents: 0,
              mappedAgents: 0,
              unmappedAgents: 0,
              offlineAgents: 0,
              openIncidents: 0,
            },
            pagination: { limit: RESULT_LIMIT, returned: 0, total: 0, truncated: false },
            scopeNote: SITE_SCOPE_EMPTY_NOTE,
          });
        }
        agentScopedConditions.push(inArray(huntressAgents.deviceId, allowed));
        incidentScopedConditions.push(inArray(huntressIncidents.deviceId, allowed));
      }

      // Exact-device axis, applied independently of the site axis: a device-LESS
      // analysis run carries `allowedDeviceIds` with NO `allowedSiteIds`, so the
      // branch above no-ops for it and every aggregate covered the whole org (#6086).
      const agentDeviceCondition = deviceScopeCondition(auth, huntressAgents.deviceId);
      if (agentDeviceCondition) agentScopedConditions.push(agentDeviceCondition);
      const incidentDeviceCondition = deviceScopeCondition(auth, huntressIncidents.deviceId);
      if (incidentDeviceCondition) incidentScopedConditions.push(incidentDeviceCondition);
      const [[integrationCount], [summaryAgentCounts], [summaryIncidentCounts], agentCounts, incidentCounts, severityCounts] = await Promise.all([
        db
          .select({
            count: sql<number>`count(*)::int`,
          })
          .from(huntressIntegrations)
          .where(where),
        db
          .select({
            totalAgents: sql<number>`count(*)::int`,
            mappedAgents: sql<number>`coalesce(sum(case when ${huntressAgents.deviceId} is not null then 1 else 0 end), 0)::int`,
            offlineAgents: sql<number>`coalesce(sum(case when coalesce(lower(${huntressAgents.status}), '') in (${sql.raw(offlineStatusSqlList())}) then 1 else 0 end), 0)::int`,
          })
          .from(huntressAgents)
          .innerJoin(huntressIntegrations, eq(huntressAgents.integrationId, huntressIntegrations.id))
          // #12726: the summary is the current state, so a disconnected
          // integration's agents and open incidents are left out of it. The
          // integration's own entry in `integrations` still reports them,
          // labelled by isActive.
          .where(and(
            ...agentScopedConditions,
            ...(conditions.length > 0 ? conditions : []),
            eq(huntressIntegrations.isActive, true),
          )),
        db
          .select({
            openIncidents: sql<number>`coalesce(sum(case when coalesce(lower(${huntressIncidents.status}), '') not in (${sql.raw(resolvedStatusSqlList())}) then 1 else 0 end), 0)::int`,
          })
          .from(huntressIncidents)
          .innerJoin(huntressIntegrations, eq(huntressIncidents.integrationId, huntressIntegrations.id))
          .where(and(
            ...incidentScopedConditions,
            ...(conditions.length > 0 ? conditions : []),
            eq(huntressIntegrations.isActive, true),
          )),
        db
          .select({
            integrationId: huntressAgents.integrationId,
            totalAgents: sql<number>`count(*)::int`,
            mappedAgents: sql<number>`coalesce(sum(case when ${huntressAgents.deviceId} is not null then 1 else 0 end), 0)::int`,
            offlineAgents: sql<number>`coalesce(sum(case when coalesce(lower(${huntressAgents.status}), '') in (${sql.raw(offlineStatusSqlList())}) then 1 else 0 end), 0)::int`,
          })
          .from(huntressAgents)
          .where(and(...agentScopedConditions))
          .groupBy(huntressAgents.integrationId),
        db
          .select({
            integrationId: huntressIncidents.integrationId,
            openIncidents: sql<number>`coalesce(sum(case when coalesce(lower(${huntressIncidents.status}), '') not in (${sql.raw(resolvedStatusSqlList())}) then 1 else 0 end), 0)::int`,
          })
          .from(huntressIncidents)
          .where(and(...incidentScopedConditions))
          .groupBy(huntressIncidents.integrationId),
        // Same population as openIncidents: before #10393 this counted resolved
        // incidents too, so "13 critical" sat next to "42 open" and read as open.
        db
          .select({
            integrationId: huntressIncidents.integrationId,
            severity: huntressIncidents.severity,
            count: sql<number>`count(*)::int`,
          })
          .from(huntressIncidents)
          .where(and(
            ...incidentScopedConditions,
            sql`coalesce(lower(${huntressIncidents.status}), '') not in (${sql.raw(resolvedStatusSqlList())})`,
          ))
          .groupBy(huntressIncidents.integrationId, huntressIncidents.severity),
      ]);

      const agentCountByIntegration = new Map(agentCounts.map((row) => [row.integrationId, row]));
      const incidentCountByIntegration = new Map(incidentCounts.map((row) => [row.integrationId, row]));
      const severityByIntegration = new Map<string, Array<{ severity: string | null; count: number }>>();
      for (const row of severityCounts) {
        const existing = severityByIntegration.get(row.integrationId) ?? [];
        existing.push({ severity: row.severity, count: Number(row.count ?? 0) });
        severityByIntegration.set(row.integrationId, existing);
      }

      const totalIntegrations = Number(integrationCount?.count ?? 0);
      const totalAgents = Number(summaryAgentCounts?.totalAgents ?? 0);
      const mappedAgents = Number(summaryAgentCounts?.mappedAgents ?? 0);
      const offlineAgents = Number(summaryAgentCounts?.offlineAgents ?? 0);
      const openIncidents = Number(summaryIncidentCounts?.openIncidents ?? 0);

      const data = integrations.map((integration) => {
        const agentMetrics = agentCountByIntegration.get(integration.id);
        const incidentMetrics = incidentCountByIntegration.get(integration.id);
        const totalAgents = Number(agentMetrics?.totalAgents ?? 0);
        const mappedAgents = Number(agentMetrics?.mappedAgents ?? 0);
        const offlineAgents = Number(agentMetrics?.offlineAgents ?? 0);
        const openIncidents = Number(incidentMetrics?.openIncidents ?? 0);

        return {
          ...integration,
          metrics: {
            totalAgents,
            mappedAgents,
            unmappedAgents: Math.max(totalAgents - mappedAgents, 0),
            offlineAgents,
            openIncidents,
            openBySeverity: severityByIntegration.get(integration.id) ?? [],
          },
        };
      });

      return JSON.stringify({
        integrations: data,
        summary: {
          totalIntegrations,
          totalAgents,
          mappedAgents,
          unmappedAgents: Math.max(totalAgents - mappedAgents, 0),
          offlineAgents,
          openIncidents,
        },
        pagination: {
          limit: RESULT_LIMIT,
          returned: data.length,
          total: totalIntegrations,
          truncated: totalIntegrations > data.length,
        },
      });
    }
  });

  // ============================================
  // get_huntress_incidents - Tier 1 (read-only)
  // ============================================

  registerTool({
    tier: 1,
    domain: 'integrations',
    searchHint: 'Huntress incidents by severity, status, device or integration',
    deviceArgs: ['deviceId'],
    definition: {
      name: 'get_huntress_incidents',
      description: 'Query Huntress incidents with filtering by status, severity, device, or integration. List rows carry a short description preview; pass incidentId to read one incident in full (description, recommendation, vendor details).',
      input_schema: {
        type: 'object' as const,
        properties: {
          incidentId: { type: 'string', description: 'Optional incident UUID: return this one incident in full instead of a list (other filters are ignored)' },
          orgId: { type: 'string', description: 'Optional organization UUID filter' },
          integrationId: { type: 'string', description: 'Optional Huntress integration UUID filter' },
          status: { type: 'string', description: 'Optional normalized status filter' },
          severity: { type: 'string', description: 'Optional severity filter' },
          deviceId: { type: 'string', description: 'Optional device UUID filter' },
          search: { type: 'string', description: 'Optional title substring filter' },
          includeResolved: { type: 'boolean', description: 'Include resolved/closed incidents (default false)' },
          limit: { type: 'number', description: 'Maximum results (default 100, max 500)' },
          offset: { type: 'number', description: 'Offset for pagination (default 0)' },
        }
      }
    },
    handler: async (input, auth) => {
      const requestedOrgId = typeof input.orgId === 'string' ? input.orgId : undefined;
      if (requestedOrgId && !auth.canAccessOrg(requestedOrgId)) {
        return JSON.stringify({ error: 'Access denied to this organization' });
      }

      const incidentId = typeof input.incidentId === 'string' ? input.incidentId : undefined;
      const includeResolved = input.includeResolved === true;
      const limit = Math.min(Math.max(1, Number(input.limit) || 100), 500);
      const offset = Math.max(0, Number(input.offset) || 0);

      // Caller scope — applied to the list AND the single-incident read.
      const scopeConditions: SQL[] = [];
      const orgCondition = auth.orgCondition(huntressIncidents.orgId);
      if (orgCondition) scopeConditions.push(orgCondition);
      if (requestedOrgId) scopeConditions.push(eq(huntressIncidents.orgId, requestedOrgId));

      // Site axis (app-layer only; RLS does NOT enforce it). huntressIncidents
      // has no site_id column, so narrow by the in-scope device-id set (this
      // also scopes the deviceHostname join). A restricted caller with zero
      // in-scope devices short-circuits to empty results. Intersects with the
      // optional deviceId filter below (most-restrictive wins). Incidents not
      // mapped to a device (deviceId null) are excluded for a restricted
      // caller (fail closed).
      if (auth.allowedSiteIds && auth.canAccessSite) {
        const queryOrgId = requestedOrgId ?? auth.orgId ?? auth.accessibleOrgIds?.[0] ?? null;
        const allowed = queryOrgId ? await resolveSiteAllowedDeviceIds(queryOrgId, auth) : [];
        if (!allowed || allowed.length === 0) {
          if (incidentId) {
            return JSON.stringify({ error: 'Huntress incident not found or access denied', scopeNote: SITE_SCOPE_EMPTY_NOTE });
          }
          return JSON.stringify({ incidents: [], total: 0, limit, offset, includeResolved, scopeNote: SITE_SCOPE_EMPTY_NOTE });
        }
        scopeConditions.push(inArray(huntressIncidents.deviceId, allowed));
      }

      // Exact-device axis, applied independently of the site axis (#6086).
      const incidentDeviceCondition = deviceScopeCondition(auth, huntressIncidents.deviceId);
      if (incidentDeviceCondition) scopeConditions.push(incidentDeviceCondition);

      if (incidentId) {
        // Single-incident read: resolved incidents are readable by id, and the
        // full vendor text is returned (fenced as raw text by aiToolOutput).
        const [incident] = await db
          .select({
            id: huntressIncidents.id,
            orgId: huntressIncidents.orgId,
            integrationId: huntressIncidents.integrationId,
            // The joined device: a link to a device that has left the
            // incident's organization reads as none.
            deviceId: devices.id,
            huntressIncidentId: huntressIncidents.huntressIncidentId,
            severity: huntressIncidents.severity,
            category: huntressIncidents.category,
            title: huntressIncidents.title,
            description: huntressIncidents.description,
            recommendation: huntressIncidents.recommendation,
            status: huntressIncidents.status,
            reportedAt: huntressIncidents.reportedAt,
            resolvedAt: huntressIncidents.resolvedAt,
            details: huntressIncidents.details,
            createdAt: huntressIncidents.createdAt,
            updatedAt: huntressIncidents.updatedAt,
            deviceHostname: devices.hostname,
          })
          .from(huntressIncidents)
          .leftJoin(devices, incidentDeviceJoin)
          .where(and(...scopeConditions, eq(huntressIncidents.id, incidentId)))
          .limit(1);
        if (!incident) {
          return JSON.stringify({ error: 'Huntress incident not found or access denied' });
        }
        return JSON.stringify({ incident });
      }

      const conditions: SQL[] = [...scopeConditions];
      if (typeof input.integrationId === 'string') conditions.push(eq(huntressIncidents.integrationId, input.integrationId));
      if (typeof input.status === 'string') conditions.push(eq(huntressIncidents.status, input.status));
      if (typeof input.severity === 'string') conditions.push(eq(huntressIncidents.severity, input.severity));
      if (typeof input.deviceId === 'string') {
        // Only a device still in the incident's organization matches.
        conditions.push(eq(huntressIncidents.deviceId, input.deviceId));
        conditions.push(sql`exists (select 1 from ${devices} where ${devices.id} = ${huntressIncidents.deviceId} and ${devices.orgId} = ${huntressIncidents.orgId})`);
      }
      if (typeof input.search === 'string' && input.search.trim()) {
        const searchPattern = '%' + escapeLike(input.search.trim()) + '%';
        conditions.push(ilike(huntressIncidents.title, searchPattern));
      }
      if (!includeResolved) {
        conditions.push(sql`coalesce(lower(${huntressIncidents.status}), '') not in (${sql.raw(resolvedStatusSqlList())})`);
      }

      const where = conditions.length > 0 ? and(...conditions) : undefined;
      const [rows, [countRow]] = await Promise.all([
        db
          .select({
            id: huntressIncidents.id,
            orgId: huntressIncidents.orgId,
            deviceId: devices.id,
            deviceHostname: devices.hostname,
            severity: huntressIncidents.severity,
            category: huntressIncidents.category,
            status: huntressIncidents.status,
            title: huntressIncidents.title,
            description: huntressIncidents.description,
            reportedAt: huntressIncidents.reportedAt,
            resolvedAt: huntressIncidents.resolvedAt,
          })
          .from(huntressIncidents)
          .leftJoin(devices, incidentDeviceJoin)
          .where(where)
          .orderBy(desc(huntressIncidents.reportedAt), desc(huntressIncidents.createdAt), desc(huntressIncidents.id))
          .limit(limit)
          .offset(offset),
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(huntressIncidents)
          .where(where),
      ]);

      const incidents = rows.map((row) => {
        const preview = previewText(row.description);
        return preview.truncated
          ? { ...row, description: preview.text, descriptionTruncated: true }
          : row;
      });

      return JSON.stringify({
        incidents,
        total: Number(countRow?.count ?? 0),
        limit,
        offset,
        includeResolved,
      });
    }
  });

  // ============================================
  // get_huntress_agents - Tier 1 (read-only)
  // ============================================

  registerTool({
    tier: 1,
    domain: 'integrations',
    searchHint: 'Huntress agents: mapped or unmapped to Breeze devices, status, last seen',
    deviceArgs: ['deviceId'],
    definition: {
      name: 'get_huntress_agents',
      description: 'List Huntress agents with their Breeze device mapping (mapped/unmapped), agent status and last-seen time.',
      input_schema: {
        type: 'object' as const,
        properties: {
          orgId: { type: 'string', description: 'Optional organization UUID filter' },
          integrationId: { type: 'string', description: 'Optional Huntress integration UUID filter' },
          mapping: { type: 'string', enum: ['mapped', 'unmapped', 'all'], description: 'mapped = linked to a Breeze device, unmapped = not linked (default all)' },
          offlineOnly: { type: 'boolean', description: 'Only agents whose Huntress status is offline/inactive (default false)' },
          deviceId: { type: 'string', description: 'Optional Breeze device UUID filter' },
          search: { type: 'string', description: 'Optional hostname substring filter' },
          limit: { type: 'number', description: 'Maximum results (default 50, max 200)' },
          offset: { type: 'number', description: 'Offset for pagination (default 0)' },
        }
      }
    },
    handler: async (input, auth) => {
      const requestedOrgId = typeof input.orgId === 'string' ? input.orgId : undefined;
      if (requestedOrgId && !auth.canAccessOrg(requestedOrgId)) {
        return JSON.stringify({ error: 'Access denied to this organization' });
      }

      const mapping = input.mapping === 'mapped' || input.mapping === 'unmapped' ? input.mapping : 'all';
      const limit = Math.min(Math.max(1, Number(input.limit) || 50), 200);
      const offset = Math.max(0, Number(input.offset) || 0);

      const conditions: SQL[] = [];
      const orgCondition = auth.orgCondition(huntressAgents.orgId);
      if (orgCondition) conditions.push(orgCondition);
      if (requestedOrgId) conditions.push(eq(huntressAgents.orgId, requestedOrgId));
      if (typeof input.integrationId === 'string') conditions.push(eq(huntressAgents.integrationId, input.integrationId));
      if (typeof input.deviceId === 'string') conditions.push(eq(huntressAgents.deviceId, input.deviceId));
      if (mapping === 'mapped') conditions.push(isNotNull(huntressAgents.deviceId));
      if (mapping === 'unmapped') conditions.push(isNull(huntressAgents.deviceId));
      if (input.offlineOnly === true) {
        conditions.push(sql`coalesce(lower(${huntressAgents.status}), '') in (${sql.raw(offlineStatusSqlList())})`);
      }
      if (typeof input.search === 'string' && input.search.trim()) {
        conditions.push(ilike(huntressAgents.hostname, '%' + escapeLike(input.search.trim()) + '%'));
      }

      // Site axis (app-layer only; RLS does NOT enforce it). huntress_agents
      // has no site_id, so narrow by the in-scope device-id set, exactly like
      // get_huntress_incidents. Unmapped agents (device_id NULL) belong to no
      // site and are excluded for a restricted caller (fail closed).
      // #10396: the device set spans every org the caller reaches, never an
      // arbitrary `accessibleOrgIds[0]` pick.
      if (auth.allowedSiteIds && auth.canAccessSite) {
        const orgScope = resolveReadableToolOrgScope(auth, requestedOrgId);
        if (!orgScope.ok) {
          return JSON.stringify({ error: orgScope.error });
        }
        const allowed = await resolveSiteAllowedDeviceIds(orgScope.orgIds, auth);
        if (!allowed || allowed.length === 0) {
          return JSON.stringify({ agents: [], total: 0, limit, offset, mapping, scopeNote: SITE_SCOPE_EMPTY_NOTE });
        }
        conditions.push(inArray(huntressAgents.deviceId, allowed));
      }

      // Exact-device axis, applied independently of the site axis (#6086).
      const agentDeviceCondition = deviceScopeCondition(auth, huntressAgents.deviceId);
      if (agentDeviceCondition) conditions.push(agentDeviceCondition);

      const where = conditions.length > 0 ? and(...conditions) : undefined;
      const [rows, [countRow]] = await Promise.all([
        db
          .select({
            orgId: huntressAgents.orgId,
            huntressAgentId: huntressAgents.huntressAgentId,
            hostname: huntressAgents.hostname,
            platform: huntressAgents.platform,
            status: huntressAgents.status,
            lastSeenAt: huntressAgents.lastSeenAt,
            deviceId: huntressAgents.deviceId,
            deviceHostname: devices.hostname,
            integrationId: huntressAgents.integrationId,
          })
          .from(huntressAgents)
          .leftJoin(devices, eq(huntressAgents.deviceId, devices.id))
          .where(where)
          .orderBy(asc(huntressAgents.hostname), asc(huntressAgents.id))
          .limit(limit)
          .offset(offset),
        db
          .select({ count: sql<number>`count(*)::int` })
          .from(huntressAgents)
          .where(where),
      ]);

      // #12726: an agent synced from a disconnected integration is history,
      // not current coverage. The lookup answers only for the integration ids
      // on the rows just read (an org-scope caller cannot read that table).
      const active = await activeIntegrationIds('huntress', rows.map((row) => row.integrationId));
      return JSON.stringify({
        agents: rows.map(({ integrationId, ...row }) => ({
          ...row,
          mapped: row.deviceId !== null,
          integrationDisconnected: !active.has(integrationId),
        })),
        total: Number(countRow?.count ?? 0),
        limit,
        offset,
        mapping,
      });
    }
  });

  // ============================================
  // sync_huntress_data - Tier 2 (admin utility)
  // ============================================

  registerTool({
    tier: 2,
    domain: 'integrations',
    searchHint: 'Huntress integration data: trigger a manual sync',
    definition: {
      name: 'sync_huntress_data',
      description: 'Trigger a manual Huntress sync for a partner-level integration.',
      input_schema: {
        type: 'object' as const,
        properties: {
          integrationId: { type: 'string', description: 'Optional integration UUID. If omitted, the active partner integration is used.' },
        }
      }
    },
    handler: async (input, auth) => {
      const mfaError = mfaGatedToolError('sync_huntress_data', undefined, auth);
      if (mfaError) return mfaError;
      const requestedIntegrationId = typeof input.integrationId === 'string' ? input.integrationId : undefined;
      if (auth.scope === 'organization') {
        return JSON.stringify({ error: 'Huntress sync is managed at partner scope' });
      }

      const conditions: SQL[] = [];
      if (auth.partnerId) conditions.push(eq(huntressIntegrations.partnerId, auth.partnerId));
      conditions.push(eq(huntressIntegrations.isActive, true));
      if (requestedIntegrationId) conditions.push(eq(huntressIntegrations.id, requestedIntegrationId));

      const [integration] = await db
        .select({
          id: huntressIntegrations.id,
          partnerId: huntressIntegrations.partnerId,
          name: huntressIntegrations.name,
          isActive: huntressIntegrations.isActive,
        })
        .from(huntressIntegrations)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .limit(1);

      if (!integration) {
        return JSON.stringify({ error: 'Huntress integration not found or access denied' });
      }
      if (!integration.isActive) {
        return JSON.stringify({ error: 'Huntress integration is inactive' });
      }

      const jobId = await scheduleHuntressSync(integration.id);
      return JSON.stringify({
        queued: true,
        jobId,
        integrationId: integration.id,
        partnerId: integration.partnerId,
        name: integration.name,
      });
    }
  });
}
