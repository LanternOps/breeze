/**
 * AI Device Management Tools
 *
 * Tools for querying, inspecting, and managing individual devices.
 * - query_devices (Tier 1): Search and filter devices
 * - get_device_details (Tier 1): Comprehensive device info with hardware/memory modules/network/metrics
 * - get_device_context (Tier 1): Retrieve AI memory about a device
 * - set_device_context (Tier 2): Record context/memory about a device
 * - resolve_device_context (Tier 2): Mark context entry as resolved
 * - manage_tags (Tier 2): List/add/remove device tags
 * - query_custom_fields (Tier 1): Get custom field definitions or device values
 * - get_fleet_device_stats (Tier 1): Exact fleet-wide device counts by status, typed filter, group-by, device sample
 */

import {
  WORKLOAD_RUNTIMES,
  WORKLOAD_STATES,
  TIME_SYNC_DOMAIN_ROLES,
  TIME_SYNC_FINDING_CODES,
  TIME_SYNC_HEALTH,
} from '@breeze/shared';
import { RUN_SCRIPT_AI_MAX_DEVICES } from './actionIntents/runScriptLimits';
import { MAX_OFFSET, pageEnvelope, pageParamSchema, readPageArgs } from './aiToolPagination';
import { FilterQueryTimeoutError, withFilterStatementTimeout } from './filterEngine';
import { reportFilterPreviewTimeout } from './filterPreviewTimeout';
import {
  FLEET_SAMPLE_PAGE,
  fleetFilterExecutionRefusedFields,
  fleetFilterFieldsUsed,
  fleetFilterParamSchema,
  fleetFilterZodShape,
  fleetGroupByParamSchema,
} from './fleetFilter';
import { orgNameOf, readReachSpansOrgs, splitOrgLegend } from './aiToolOrgLegend';
import { db } from '../db';
import {
  devices,
  deviceHardware,
  deviceNetwork,
  deviceDisks,
  deviceMemoryModules,
  deviceVolumes,
  sites,
  customFieldDefinitions,
} from '../db/schema';
import { eq, and, asc, sql, inArray, isNotNull, SQL } from 'drizzle-orm';
import { escapeLike } from '../utils/sql';
import { z } from 'zod';
import { sqlTextArray } from '../db/sqlValues';
import type { AuthContext } from '../middleware/auth';
import { mfaGatedToolError } from './aiToolMfaGate';
import type { AiTool } from './aiTools';
import { verifyDeviceAccess } from './aiTools';
import { requestDeviceGroupReevaluationAfterCommit } from '../jobs/deviceGroupJobs';
import { deviceListReachConditions, resolveSiteAllowedDeviceIds, runFrozenDeviceIds, siteScopeCondition, deviceScopeCondition } from './aiToolsSiteScope';
import { pageFleetDevices, queryDeviceStats, queryFleetDeviceStats } from './deviceStats';
import { getDeviceHardwareHealthView } from './hardwareHealth/view';
import { getDeviceTimeStatusView } from './timeSync/view';
import { getDeviceWorkloadsView } from './workloads/view';
import { projectWorkloadsForAi } from './workloads/aiProjection';
import { fleetTimeFiltersSchema, listFleetTimeStatus } from './timeSync/fleet';
import { getDeviceReliability, getDeviceReliabilityOffenders } from './reliabilityScoring';
import { projectPublicDeviceForCaller } from '../routes/devices/helpers';
import { readPlacement } from './assetPlacement';
import { MAX_CATALOG_VOLUMES_PER_DEVICE } from './deviceVolumeHistory';
import { lookback, recentSamples } from './metricsStore';
import {
  sanitizeUntrustedText,
  wrapUntrustedData,
  UNTRUSTED_FIELD_MAX_LENGTH,
} from './aiInputSanitizer';
import {
  getActiveDeviceContext,
  getAllDeviceContext,
  createDeviceContext,
  resolveDeviceContext,
} from './brainDeviceContext';
import { olderDeviceNotesLine, unattendedNoteContentError, unattendedNoteExpiryDays } from './deviceNoteBounds';
import { noteWriteCardFreeExpiryDays } from './aiNoteWrites';
import { notParkedDeviceCondition } from './unassignedPool/selectorPredicate';
import { DEVICE_HARDWARE_READ_COLUMNS } from './deviceHardwareColumns';

type AiToolTier = 1 | 2 | 3 | 4;

/**
 * Custom-field definitions are a DUAL-AXIS (org XOR partner) config table: a
 * partner-wide definition has `org_id IS NULL`, and an org-owned one has
 * `partner_id IS NULL`. An `eq(orgId, auth.orgId)` filter silently drops every
 * partner-wide field — which for an MSP is most of them. Exported so
 * `export_dataset`'s `custom_fields` adapter runs this exact predicate list
 * instead of a second, narrower one.
 */
export function customFieldDefinitionConditions(auth: AuthContext): SQL[] {
  const conditions: SQL[] = [];
  if (auth.orgId) {
    conditions.push(
      sql`(${customFieldDefinitions.orgId} = ${auth.orgId} OR ${customFieldDefinitions.orgId} IS NULL)`
    );
    if (auth.partnerId) {
      conditions.push(
        sql`(${customFieldDefinitions.partnerId} = ${auth.partnerId} OR ${customFieldDefinitions.partnerId} IS NULL)`
      );
    }
    return conditions;
  }
  if (auth.partnerId) {
    // Partner-scope caller with no direct org: mirror
    // routes/customFields.ts:238-249 (`partnerId = P OR orgId IN
    // accessibleOrgIds`). `partnerId = P OR partnerId IS NULL` matches every
    // org-owned definition system-wide, leaving RLS as the only gate.
    const accessibleOrgIds = (auth.accessibleOrgIds ?? []).filter((id): id is string => Boolean(id));
    conditions.push(
      accessibleOrgIds.length > 0
        ? sql`(${customFieldDefinitions.partnerId} = ${auth.partnerId} OR ${customFieldDefinitions.orgId} IN ${accessibleOrgIds})`
        : eq(customFieldDefinitions.partnerId, auth.partnerId)
    );
  }
  return conditions;
}

// Ordered by name, then id: names are not unique (an org and a partner-wide
// definition may share one) and query_custom_fields pages this list.
export async function readCustomFieldDefinitions(auth: AuthContext) {
  const conditions = customFieldDefinitionConditions(auth);
  return db
    .select({
      id: customFieldDefinitions.id,
      name: customFieldDefinitions.name,
      fieldKey: customFieldDefinitions.fieldKey,
      type: customFieldDefinitions.type,
      required: customFieldDefinitions.required,
      options: customFieldDefinitions.options,
      deviceTypes: customFieldDefinitions.deviceTypes,
      defaultValue: customFieldDefinitions.defaultValue,
    })
    .from(customFieldDefinitions)
    .where(conditions.length > 0 ? and(...conditions) : undefined)
    .orderBy(asc(customFieldDefinitions.name), asc(customFieldDefinitions.id));
}

// #5351 — per-slot memory inventory for get_device_details. A 4-socket
// server can report 48+ slots; the list is capped like disks/NICs, while the
// summary is computed from every slot first so free-slot counts stay exact.
const MEMORY_MODULES_TOOL_LIMIT = 32;

// #13096 — stored volume forecasts in get_device_details, capped like disks
// (soonest to fill first) with the real count beside them.
const VOLUME_FORECASTS_TOOL_LIMIT = 16;

/** How far back get_device_details looks for its recent samples. */
const RECENT_METRICS_MS = 7 * 24 * 60 * 60 * 1000;

// get_fleet_device_stats (#12418 W01). Read only inside the handler: this
// module and ./aiTools import each other, and registerDeviceTools can run
// before this module's top-level bindings initialise, so the registration
// itself must not read a module-level const.
const fleetStatsArgsSchema = z.object(fleetFilterZodShape());

type MemoryModuleRow = typeof deviceMemoryModules.$inferSelect;

function projectMemoryModule(row: MemoryModuleRow) {
  return {
    locator: row.locator, bankLabel: row.bankLabel, populated: row.populated, capacityMb: row.capacityMb,
    memoryType: row.memoryType, formFactor: row.formFactor, speedMts: row.speedMts,
    configuredSpeedMts: row.configuredSpeedMts, manufacturer: row.manufacturer, partNumber: row.partNumber,
    serialNumber: row.serialNumber,
  };
}

function summarizeMemory(hardware: Omit<typeof deviceHardware.$inferSelect, 'tpmEkPubSha256' | 'tpmEkMismatchSha256'> | null, modules: MemoryModuleRow[]) {
  // No module rows and no applied memory block = the agent never reported
  // slot inventory (needs an agent update) — not "zero slots".
  if (modules.length === 0 && !hardware?.memoryObservedAt) return { reported: false as const };
  const populated = modules.filter((row) => row.populated);
  return {
    reported: true as const,
    slotsTotal: hardware?.memorySlotsTotal ?? modules.length,
    slotsPopulated: populated.length,
    slotsFree: modules.length - populated.length,
    installedMb: populated.reduce((total, row) => total + (row.capacityMb ?? 0), 0),
    maxCapacityMb: hardware?.memoryMaxCapacityMb ?? null,
    soldered: hardware?.memorySoldered ?? null,
    observedAt: hardware?.memoryObservedAt ?? null,
  };
}

/**
 * `get_fleet_device_stats` result when the filter engine's statement bound
 * cancelled the filtered or grouped query (#12655). Fixed copy: no SQL, no
 * tenant values. Same `code` as the filter preview endpoints' 422 body.
 */
const FLEET_STATS_GROUP_NOTE =
  'This count uses the group\'s last evaluated members. A flow step resolves the group from its current rules, so the devices it selects can differ; its approval names the exact count.';

const FLEET_STATS_TIMEOUT_RESULT = {
  error: 'This filter took too long to evaluate. Narrow the filter (for example add orgId, siteId or osType, or drop a software term) and try again; the same call will time out again.',
  code: 'filter_query_timeout',
} as const;

export function registerDeviceTools(aiTools: Map<string, AiTool>): void {
  function registerTool(tool: AiTool): void {
    aiTools.set(tool.definition.name, tool);
  }

  // ============================================
  // query_devices - Tier 1 (auto-execute)
  // ============================================

  registerTool({
    tier: 1,
    domain: 'core',
    searchHint: 'devices, endpoints, hostname, OS, IP address, online or offline status',
    alwaysLoad: true,
    definition: {
      name: 'query_devices',
      description: 'Search and filter devices in the organization. Returns a summary list of matching devices including hostname, OS, status, IP, and last seen time, sorted by hostname for stable pagination.',
      input_schema: {
        type: 'object' as const,
        properties: {
          status: { type: 'string', enum: ['online', 'offline', 'maintenance', 'decommissioned'], description: 'Filter by device status' },
          osType: { type: 'string', enum: ['windows', 'macos', 'linux'], description: 'Filter by operating system type' },
          siteId: { type: 'string', description: 'Filter by site UUID' },
          search: { type: 'string', description: 'Search by hostname or display name (partial match)' },
          tags: { type: 'array', items: { type: 'string' }, description: 'Filter by tags (devices must have all specified tags)' },
          // Default 20 (was 25): the 25-row budget-fixture page (DEVICE_ROW in
          // aiToolsDevice.outputShape.test.ts) sat within ~100 chars of
          // MAX_TOOL_RESULT_CHARS, leaving no room for the org fields a
          // multi-org caller gets (#10408).
          ...pageParamSchema(20, 100),
        }
      }
    },
    handler: async (input, auth) => {
      const page = readPageArgs('query_devices', input, { defaultLimit: 20, maxLimit: 100 });
      if (!page.ok) return JSON.stringify({ error: page.error, code: page.code });
      const { limit, offset, fingerprint } = page;

      // The tool's reach (deviceListReachConditions, shared with Wisp's standing
      // state, #11677): the org axis; never a Quick Support device (its hidden
      // 'quick_support' org stays inside accessibleOrgIds so RLS lets techs read
      // their own sessions) or one parked in a holding org; and the site and
      // exact-device axes (app-layer only; RLS does NOT enforce them). A
      // site-restricted caller is narrowed to the real allowed device set, not
      // to the optional, attacker-controlled `siteId` input below; a device-LESS
      // analysis run (W04, #5715) to the device set frozen at admission. Null =
      // nothing in reach: an empty page, no query.
      const reach = await deviceListReachConditions(auth);
      if (!reach) {
        return JSON.stringify(pageEnvelope({ key: 'devices', items: [], limit, offset, fingerprint, total: 0 }));
      }
      const conditions: SQL[] = [...reach];

      if (input.status) conditions.push(eq(devices.status, input.status as typeof devices.status.enumValues[number]));
      if (input.osType) conditions.push(eq(devices.osType, input.osType as typeof devices.osType.enumValues[number]));
      if (input.siteId) {
        conditions.push(eq(devices.siteId, input.siteId as string));
      }
      if (input.search) {
        const searchPattern = '%' + escapeLike(input.search as string) + '%';
        conditions.push(
          sql`(${devices.hostname} ILIKE ${searchPattern} OR ${devices.displayName} ILIKE ${searchPattern})`
        );
      }
      // `tags` is documented as "devices must have ALL specified tags" → array
      // containment (@>), not overlap (&&). (#9122)
      if (Array.isArray(input.tags)) {
        const tagFilter = input.tags.filter((t): t is string => typeof t === 'string' && t.length > 0);
        if (tagFilter.length > 0) conditions.push(sql`${devices.tags} @> ${sqlTextArray(tagFilter)}`);
      }

      // #10408: a caller reaching several orgs gets each row's org, or it mixes
      // customers (wrong-org narration, cross-org proposals the write path refuses).
      const spansOrgs = readReachSpansOrgs(auth);
      const results = await db
        .select({
          id: devices.id,
          hostname: devices.hostname,
          displayName: devices.displayName,
          osType: devices.osType,
          osVersion: devices.osVersion,
          status: devices.status,
          agentVersion: devices.agentVersion,
          lastSeenAt: devices.lastSeenAt,
          tags: devices.tags,
          siteName: sites.name,
          ...(spansOrgs ? { orgId: devices.orgId, orgName: orgNameOf(devices.orgId) } : {}),
        })
        .from(devices)
        .leftJoin(sites, eq(devices.siteId, sites.id))
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        // Fix 2: `desc(lastSeenAt)` alone has no tiebreaker, so agent
        // heartbeat churn between page requests can shift a device across
        // the offset boundary — an offset page then skips or duplicates
        // rows. `(hostname, id)` is stable and unique, so offset pagination
        // is deterministic across calls.
        .orderBy(asc(devices.hostname), asc(devices.id))
        .limit(limit)
        .offset(offset);

      // Get count
      const countResult = await db
        .select({ count: sql<number>`count(*)` })
        .from(devices)
        .where(conditions.length > 0 ? and(...conditions) : undefined);

      const total = Number(countResult[0]?.count ?? 0);

      if (!spansOrgs) {
        return JSON.stringify(pageEnvelope({ key: 'devices', items: results, limit, offset, fingerprint, total }));
      }
      const legend = splitOrgLegend(results as Array<(typeof results)[number] & { orgId: string; orgName: string | null }>);
      return JSON.stringify({
        ...pageEnvelope({ key: 'devices', items: legend.rows, limit, offset, fingerprint, total }),
        organizations: legend.organizations,
      });
    }
  });

  // ============================================
  // get_device_details - Tier 1 (auto-execute)
  // ============================================

  registerTool({
    tier: 1,
    domain: 'devices',
    searchHint: 'device hardware, RAM slots and memory modules, network interfaces, disk usage and recent metrics',
    alwaysLoad: true,
    deviceArgs: ['deviceId'],
    definition: {
      name: 'get_device_details',
      description: 'Get comprehensive details about a specific device including hardware specs, installed memory modules per RAM slot (capacity, type, speed, manufacturer, part/serial number, free slots), network interfaces, disk usage, physical placement (room, rack, rack unit), and recent metrics.',
      input_schema: {
        type: 'object' as const,
        properties: {
          deviceId: { type: 'string', description: 'The device UUID' }
        },
        required: ['deviceId']
      }
    },
    handler: async (input, auth) => {
      const deviceId = input.deviceId as string;

      const access = await verifyDeviceAccess(deviceId, auth);
      if ('error' in access) return JSON.stringify({ error: access.error });
      const { device } = access;

      // Fetch related data in parallel
      const [hardware, network, disks, recentMetrics, memoryModules, placement, volumeForecasts] = await Promise.all([
        db.select(DEVICE_HARDWARE_READ_COLUMNS).from(deviceHardware).where(eq(deviceHardware.deviceId, deviceId)).limit(1),
        db.select().from(deviceNetwork).where(eq(deviceNetwork.deviceId, deviceId)),
        db.select().from(deviceDisks).where(eq(deviceDisks.deviceId, deviceId)),
        recentSamples({ deviceId, orgId: device.orgId }, lookback(RECENT_METRICS_MS), { limit: 5 }),
        db.select().from(deviceMemoryModules)
          .where(eq(deviceMemoryModules.deviceId, deviceId))
          .orderBy(asc(deviceMemoryModules.slotIndex), asc(deviceMemoryModules.id)),
        // #8134: room / rack / rack unit / height U, or null when not recorded.
        readPlacement('device', deviceId, device.orgId),
        // #13096: each volume's stored forecast, as the nightly job left it
        // (a null state means not eligible or not computed yet: left out).
        // Soonest to fill first, so the cap below drops the least urgent; the
        // catalog holds at most MAX_CATALOG_VOLUMES_PER_DEVICE volumes.
        db.select({
          mountPoint: deviceVolumes.mountPoint,
          state: deviceVolumes.forecastState,
          paceBytesPerDay: deviceVolumes.paceBytesPerDay,
          projectedFullOn: deviceVolumes.projectedFullOn,
          earliestFullOn: deviceVolumes.earliestFullOn,
          basisDays: deviceVolumes.forecastBasisDays,
          usesEstimatedHistory: deviceVolumes.forecastUsesEstimated,
          computedFor: deviceVolumes.forecastComputedFor,
          totalBytes: deviceVolumes.forecastTotalBytes,
          freeBytes: deviceVolumes.forecastFreeBytes,
        })
          .from(deviceVolumes)
          .where(and(
            eq(deviceVolumes.deviceId, deviceId),
            eq(deviceVolumes.orgId, device.orgId),
            isNotNull(deviceVolumes.forecastState),
          ))
          .orderBy(sql`${deviceVolumes.projectedFullOn} asc nulls last`, asc(deviceVolumes.mountPoint))
          .limit(MAX_CATALOG_VOLUMES_PER_DEVICE),
      ]);

      // Get site name
      const [site] = await db
        .select({ name: sites.name })
        .from(sites)
        .where(eq(sites.id, device.siteId))
        .limit(1);

      // A-W05 (5c): cap the sub-arrays so a NIC-heavy or disk-heavy device
      // can't blow the page budget; every column here is already a scalar
      // (no jsonb on device_hardware/device_network/device_disks).
      return JSON.stringify({
        device: {
          ...(await projectPublicDeviceForCaller(device, auth)),
          siteName: site?.name
        },
        hardware: hardware[0] ?? null,
        networkInterfaces: network.slice(0, 16),
        networkInterfaceCount: network.length,
        disks: disks.slice(0, 16),
        diskCount: disks.length,
        // #5351: summary first, from EVERY slot, then the bounded list.
        memorySummary: summarizeMemory(hardware[0] ?? null, memoryModules),
        memoryModules: memoryModules.slice(0, MEMORY_MODULES_TOOL_LIMIT).map(projectMemoryModule),
        memoryModuleCount: memoryModules.length,
        placement,
        volumeForecasts: volumeForecasts.slice(0, VOLUME_FORECASTS_TOOL_LIMIT),
        volumeForecastCount: volumeForecasts.length,
        recentMetrics
      }, (_, v) => typeof v === 'bigint' ? Number(v) : v);
    }
  });

  // ============================================
  registerTool({
    tier: 1,
    domain: 'devices',
    deviceArgs: ['deviceId'],
    searchHint:
      'time synchronization, NTP source, domain PDC, time service findings, timezone mismatch',
    definition: {
      name: 'list_time_sync_issues',
      description:
        'List observed time synchronization status in the accessible Windows fleet. Filter by finding, role, domain, health, organization or site; paged. PDC domain context respects caller access. Optional deviceId restricts the whole result, including domain context, to one device.',
      input_schema: {
        type: 'object' as const,
        properties: {
          health: { type: 'string', enum: [...TIME_SYNC_HEALTH] },
          finding: { type: 'string', enum: [...TIME_SYNC_FINDING_CODES] },
          role: { type: 'string', enum: [...TIME_SYNC_DOMAIN_ROLES] },
          orgId: { type: 'string', format: 'uuid' },
          siteId: { type: 'string', format: 'uuid' },
          deviceId: { type: 'string', format: 'uuid' },
          domain: { type: 'string', minLength: 1, maxLength: 255 },
          page: { type: 'integer', minimum: 1, default: 1 },
          limit: { type: 'integer', minimum: 1, maximum: 100, default: 50, description: 'Max devices per page (default 50, max 100)' },
        },
      },
    },
    handler: async (input, auth) =>
      JSON.stringify(
        await listFleetTimeStatus(fleetTimeFiltersSchema.parse(input), auth),
      ),
  });

  // get_fleet_device_stats - Tier 1 (auto-execute). #6797; typed filter,
  // groupBy and a paged device sample #12418 W01.
  registerTool({
    tier: 1,
    domain: 'devices',
    searchHint: 'how many devices, device count, online offline totals, fleet size, devices by status',
    definition: {
      name: 'get_fleet_device_stats',
      description:
        'Exact live fleet device counts (total, online, offline, byStatus, migration and log-shipping counts), optionally narrowed by a typed filter, grouped by one dimension, with a paged device sample. Use instead of paging query_devices to count. Excludes decommissioned, parked and Quick Support devices.',
      input_schema: {
        type: 'object' as const,
        properties: {
          orgId: { type: 'string', format: 'uuid', description: 'Narrow to one organization' },
          filter: fleetFilterParamSchema(),
          groupBy: fleetGroupByParamSchema(),
          ...pageParamSchema(FLEET_SAMPLE_PAGE.defaultLimit, FLEET_SAMPLE_PAGE.maxLimit),
        },
      },
    },
    handler: async (input, auth) => {
      const orgId = typeof input.orgId === 'string' ? input.orgId : undefined;
      // Same tenant narrowing as GET /devices/stats (routes/devices/scope.ts):
      // org axis + optional orgId (denied when inaccessible), plus the site and
      // exact-device axes that only the AI surface carries.
      if (orgId && !auth.canAccessOrg(orgId)) {
        return JSON.stringify({ error: 'Access to this organization denied' });
      }
      const scope = and(
        auth.orgCondition(devices.orgId),
        siteScopeCondition(auth, devices.siteId),
        deviceScopeCondition(auth, devices.id),
        orgId ? eq(devices.orgId, orgId) : undefined,
      );
      if (input.filter === undefined && input.groupBy === undefined) {
        // No filter or groupBy: the original path and response shape.
        return JSON.stringify(await queryDeviceStats(scope));
      }

      // validateToolInput already applied this shape; parse again so a direct
      // handler call can never hand the SQL builder an unchecked value.
      const parsed = fleetStatsArgsSchema.safeParse({ filter: input.filter, groupBy: input.groupBy });
      if (!parsed.success) {
        return JSON.stringify({ error: `Invalid filter or groupBy: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ')}` });
      }
      const { filter, groupBy } = parsed.data;

      // The filter and group-by SQL is model-supplied, so every statement on
      // these paths runs serially inside ONE filter-engine statement bound
      // (#12655); a cancellation becomes a bounded "narrow it" result, caught
      // here, outside the bounded transaction. Not retried: the same query
      // over the same fleet hits the same bound.
      const timedOut = (error: unknown): string => {
        if (!(error instanceof FilterQueryTimeoutError)) throw error;
        reportFilterPreviewTimeout(orgId ?? auth.orgId ?? null);
        return JSON.stringify(FLEET_STATS_TIMEOUT_RESULT);
      };

      if (!filter) {
        // Paging belongs to the filtered device sample; refuse it here rather
        // than ignore it (#12656).
        if ([input.limit, input.offset, input.cursor].some((v) => v !== undefined && v !== null && v !== '')) {
          return JSON.stringify({ error: 'limit, offset and cursor page the filtered device sample. Add a filter to use them, or drop them for groupBy counts.' });
        }
        try {
          return JSON.stringify(await withFilterStatementTimeout((tx) => queryFleetDeviceStats(tx, { scope, groupBy })));
        } catch (error) {
          return timedOut(error);
        }
      }
      const page = readPageArgs('get_fleet_device_stats', input, FLEET_SAMPLE_PAGE);
      if (!page.ok) return JSON.stringify({ error: page.error, code: page.code });
      const { limit, offset, fingerprint } = page;

      let stats: Awaited<ReturnType<typeof queryFleetDeviceStats>>;
      let rows: Awaited<ReturnType<typeof pageFleetDevices>>;
      try {
        ({ stats, rows } = await withFilterStatementTimeout(async (tx) => {
          const counted = await queryFleetDeviceStats(tx, { scope, filter, groupBy });
          const paged = await pageFleetDevices(tx, { scope, filter, limit, offset });
          return { stats: counted, rows: paged };
        }));
      } catch (error) {
        return timedOut(error);
      }
      return JSON.stringify({
        ...stats,
        filter: {
          fieldsUsed: fleetFilterFieldsUsed(filter),
          executionRefusedFields: fleetFilterExecutionRefusedFields(filter),
          // #12418 W02: the one field this count and a flow step read differently.
          ...(filter.groupId === undefined ? {} : { groupNote: FLEET_STATS_GROUP_NOTE }),
        },
        // #12418 W02: the most devices an AI-initiated action may cover; a larger set is refused, not truncated.
        aiActionLimit: RUN_SCRIPT_AI_MAX_DEVICES,
        ...pageEnvelope({
          key: 'devices',
          items: rows,
          limit,
          offset,
          fingerprint,
          total: stats.total,
          totalMode: 'exact',
          maxOffset: MAX_OFFSET,
        }),
      });
    },
  });

  // get_device_hardware_health - Tier 1 (auto-execute)
  // ============================================

  registerTool({
    tier: 1,
    domain: 'devices',
    deviceArgs: ['deviceId'],
    searchHint: 'RAID arrays, physical disks, cache batteries, hardware collector health and reliability score inputs',
    definition: {
      name: 'get_device_hardware_health',
      description: 'Get current hardware health, components, collectors, optional recent events, and (with includeReliability) the reliability score\'s factor breakdown and top hardware offenders — the real inputs behind the score, so an explanation is grounded in actual events, not guessed causes.',
      input_schema: {
        type: 'object' as const,
        properties: {
          deviceId: { type: 'string', description: 'The device UUID' },
          includeEvents: { type: 'boolean', default: false },
          includeReliability: {
            type: 'boolean',
            default: false,
            description: 'Include the reliability score\'s per-factor drivers and top 30-day hardware offenders. Use before explaining or diagnosing reliability.'
          }
        },
        required: ['deviceId']
      }
    },
    handler: async (input, auth) => {
      const deviceId = input.deviceId as string;
      const access = await verifyDeviceAccess(deviceId, auth);
      if ('error' in access) return JSON.stringify({ error: access.error });
      const view = await getDeviceHardwareHealthView(deviceId, { eventLimit: input.includeEvents === true ? 50 : 0 });
      const result: Record<string, unknown> = { ...(view ?? { error: 'no_hardware_health' }) };
      if (input.includeReliability === true) {
        const [reliability, offenders] = await Promise.all([
          getDeviceReliability(deviceId),
          getDeviceReliabilityOffenders(deviceId, 30, 5),
        ]);
        result.reliability = reliability
          ? {
              score: reliability.reliabilityScore,
              trendDirection: reliability.trendDirection,
              // The scored inputs behind the number: per-factor score/weight/lostPoints/evidence.
              drivers: reliability.drivers ?? [],
              // #5876: a fresh score after a fix/reimage is not long-term health.
              baseline: reliability.baseline
                ? {
                    reason: reliability.baseline.reason,
                    baselineAt: reliability.baseline.baselineAt,
                    provisional: reliability.baseline.provisional,
                    reportedDaysSinceBaseline: reliability.baseline.reportedDaysSinceBaseline,
                  }
                : null,
            }
          : null;
        // Top hardware offenders (source + distinct event count) for the same
        // 30-day window the hardware driver's evidence covers — lets the model
        // name the actual source instead of guessing (#7132).
        result.hardwareOffenders30d = offenders.hardware;
      }
      return JSON.stringify(result);
    }
  });

  registerTool({
    tier: 1,
    domain: 'devices',
    deviceArgs: ['deviceId'],
    searchHint:
      'Windows time synchronization, timezone, NTP source and time findings',
    definition: {
      name: 'get_device_time_status',
      description:
        'Get current Windows time synchronization, expected timezone provenance, findings and recent time events.',
      input_schema: {
        type: 'object' as const,
        properties: {
          deviceId: { type: 'string', description: 'The device UUID' },
        },
        required: ['deviceId'],
      },
    },
    handler: async (input, auth) => {
      const deviceId = input.deviceId as string;
      const access = await verifyDeviceAccess(deviceId, auth);
      if ('error' in access) return JSON.stringify({ error: access.error });
      return JSON.stringify(await getDeviceTimeStatusView(deviceId));
    },
  });

  // query_device_workloads - Tier 1 (auto-execute, read-only)
  registerTool({
    tier: 1,
    domain: 'devices',
    deviceArgs: ['deviceId'],
    searchHint:
      'containers, virtual machines, Docker, Podman, Hyper-V, Proxmox, workload inventory, compose projects',
    definition: {
      name: 'query_device_workloads',
      description:
        'List containers and VMs (Docker, Podman, Hyper-V, Proxmox) on a device with per-runtime status and counts; workloads are capped (see truncated). containerd is detect-only (no counts). Collection is off by default until a configuration policy enables "Workload inventory".',
      input_schema: {
        type: 'object' as const,
        properties: {
          deviceId: { type: 'string', description: 'The device UUID' },
          runtime: { type: 'string', enum: [...WORKLOAD_RUNTIMES], description: 'Only workloads of this runtime' },
          state: { type: 'string', enum: [...WORKLOAD_STATES], description: 'Only workloads in this state' },
          limit: { type: 'integer', minimum: 1, maximum: 200, default: 200, description: 'Max workloads returned (default 200, max 200)' },
        },
        required: ['deviceId'],
      },
    },
    handler: async (input, auth) => {
      const deviceId = input.deviceId as string;
      const access = await verifyDeviceAccess(deviceId, auth);
      if ('error' in access) return JSON.stringify({ error: access.error });
      const view = await getDeviceWorkloadsView(deviceId);
      if (!view) return JSON.stringify({ error: 'Device not found or access denied' });
      return JSON.stringify(
        projectWorkloadsForAi(deviceId, access.device?.hostname, view, {
          runtime: input.runtime as (typeof WORKLOAD_RUNTIMES)[number] | undefined,
          state: input.state as (typeof WORKLOAD_STATES)[number] | undefined,
          limit: typeof input.limit === 'number' ? input.limit : undefined,
        }),
      );
    },
  });

  // ============================================
  // get_device_context - Tier 1 (auto-execute)
  // ============================================

  registerTool({
    tier: 1,
    domain: 'devices',
    searchHint: 'device memory, known issues, quirks, follow-ups and preferences from past conversations',
    deviceArgs: ['deviceId'],
    definition: {
      name: 'get_device_context',
      description: 'Retrieve past AI memory/context about a device. Returns known issues, quirks, follow-ups, and preferences from previous interactions. Use this AUTOMATICALLY when asked about a device to recall past conversations and context.',
      input_schema: {
        type: 'object' as const,
        properties: {
          deviceId: {
            type: 'string',
            description: 'UUID of the device to get context for',
          },
          includeResolved: {
            type: 'boolean',
            description: 'Include resolved/completed context entries (default: false)',
            default: false,
          },
        },
        required: ['deviceId'],
      },
    },
    handler: async (input, auth) => {
      const deviceId = input.deviceId as string;
      const includeResolved = Boolean(input.includeResolved);

      // Verify device exists and user has access
      const access = await verifyDeviceAccess(deviceId, auth);
      if ('error' in access) return JSON.stringify({ error: access.error });

      const { entries: results, olderCount } = includeResolved
        ? await getAllDeviceContext(deviceId, auth)
        : await getActiveDeviceContext(deviceId, auth);

      if (results.length === 0) {
        return 'No context found for this device. This is a fresh start with no previous memory.';
      }

      // Device memory is free text and is replayed straight into model context.
      // Sanitize every untrusted field, then render the whole set inside a
      // delimited untrusted-data block so it reads as data, not instructions.
      // Collect sanitizer detections across every entry so a neutralized
      // instruction/fence/truncation is recorded rather than silently dropped
      // (mirrors the page-context path in aiAgent.ts / aiAgentSdk.ts).
      const memoryFlags: string[] = [];
      const formatted = results.map(r => {
        const status = r.resolvedAt
          ? 'RESOLVED'
          : r.expiresAt && r.expiresAt < new Date()
          ? 'EXPIRED'
          : 'ACTIVE';

        let output = `[${status}] ${sanitizeUntrustedText(r.contextType, 40, memoryFlags).toUpperCase()}: ${sanitizeUntrustedText(r.summary, UNTRUSTED_FIELD_MAX_LENGTH, memoryFlags)}`;
        if (r.details) {
          output += `\nDetails: ${sanitizeUntrustedText(JSON.stringify(r.details, null, 2), UNTRUSTED_FIELD_MAX_LENGTH, memoryFlags)}`;
        }
        output += `\nRecorded: ${r.createdAt.toISOString()} | ID: ${r.id}`;
        if (r.resolvedAt) {
          output += `\nResolved: ${r.resolvedAt.toISOString()}`;
        }
        return output;
      });

      // The reader returns the newest notes; say how many older ones it left
      // out (#11986). A number computed here, never note text. First, so the
      // block's size cap cuts the oldest notes, never this line.
      const olderLine = olderDeviceNotesLine(olderCount);
      if (olderLine) formatted.unshift(olderLine);
      const block = wrapUntrustedData('device_memory', formatted.join('\n\n---\n\n'), memoryFlags);
      if (memoryFlags.length > 0) {
        console.warn(
          '[AI] Device-memory sanitization flags:',
          memoryFlags,
          'device:',
          deviceId,
          'entries:',
          results.length
        );
      }
      return `Found ${results.length} context entries:\n\n${block}`;
    },
  });

  // ============================================
  // set_device_context - Tier 2 (audit)
  // ============================================

  registerTool({
    tier: 2,
    domain: 'devices',
    searchHint: 'device memory: record issues, quirks, follow-ups and preferences',
    deviceArgs: ['deviceId'],
    definition: {
      name: 'set_device_context',
      description: 'Record new context/memory about a device for future reference. Use this to remember issues, quirks, follow-ups, or preferences discovered during troubleshooting. This helps maintain continuity across conversations.',
      input_schema: {
        type: 'object' as const,
        properties: {
          deviceId: {
            type: 'string',
            description: 'UUID of the device',
          },
          contextType: {
            type: 'string',
            enum: ['issue', 'quirk', 'followup', 'preference'],
            description: 'Type of context: issue (known problem), quirk (device behavior), followup (action item), preference (user config)',
          },
          summary: {
            type: 'string',
            description: 'Brief summary (max 255 chars)',
          },
          details: {
            type: 'object',
            description: 'Optional structured details as JSON object',
          },
          expiresInDays: {
            type: 'number',
            description: 'Optional expiration in days (1-365). Use for temporary notes or time-bound follow-ups.',
          },
        },
        required: ['deviceId', 'contextType', 'summary'],
      },
    },
    handler: async (input, auth, context) => {
      const deviceId = input.deviceId as string;
      const contextType = input.contextType as 'issue' | 'quirk' | 'followup' | 'preference';
      const summary = input.summary as string;
      const details = (input.details as Record<string, unknown>) ?? null;
      // #12140 / #11986: a note no person approves is bounded in size and expiry
      // here and in active notes per device by the service (one locked path,
      // brainDeviceContext.ts). Both signals are pinned by server code, never
      // by the model: the MCP / flow-step dispatch flag / a Wisp unattended-reads
      // classification (unattended), and the chat gate's card-free flag.
      const unattended = context?.unattendedNoteWrite === true
        || context?.pinnedWispUnattendedRead?.kind === 'device_context';
      const cardFree = context?.noteWriteCardFree === true;
      if (unattended) {
        const contentError = unattendedNoteContentError(input);
        if (contentError) return JSON.stringify({ error: contentError });
      }
      const expiresInDays = unattended
        ? unattendedNoteExpiryDays(input)
        : cardFree
          ? noteWriteCardFreeExpiryDays(input)
          : input.expiresInDays as number | undefined;

      const expiresAt = expiresInDays
        ? new Date(Date.now() + expiresInDays * 24 * 60 * 60 * 1000)
        : undefined;

      // Site axis (app-layer only; RLS does NOT enforce it). Gate the write the
      // same way get_device_context gates the read — verifyDeviceAccess enforces
      // both org and site. Without this a site-restricted caller could record
      // context against an out-of-site device.
      const access = await verifyDeviceAccess(deviceId, auth);
      if ('error' in access) return JSON.stringify({ error: access.error });

      const result = await createDeviceContext(
        deviceId,
        contextType,
        summary,
        details,
        auth,
        expiresAt,
        unattended || cardFree
          ? { ...(unattended && { unattended: true }), ...(cardFree && { cardFree: true }) }
          : undefined
      );

      if ('error' in result) {
        return JSON.stringify({ error: result.error });
      }

      const expiry = unattended || cardFree ? ` It expires in ${expiresInDays} days.` : '';
      return `Context recorded successfully (ID: ${result.id}). This will be remembered in future conversations about this device.${expiry}`;
    },
  });

  // ============================================
  // resolve_device_context - Tier 2 (audit)
  // ============================================

  registerTool({
    tier: 2,
    domain: 'core',
    searchHint: 'device memory: mark an issue or follow-up resolved while preserving its history',
    alwaysLoad: true,
    definition: {
      name: 'resolve_device_context',
      description: 'Mark a context entry as resolved/completed. Use this when an issue is fixed or a follow-up is completed. Resolved items are hidden from active context but preserved in history.',
      input_schema: {
        type: 'object' as const,
        properties: {
          contextId: {
            type: 'string',
            description: 'UUID of the context entry to resolve',
          },
        },
        required: ['contextId'],
      },
    },
    handler: async (input, auth) => {
      const contextId = input.contextId as string;
      const { updated } = await resolveDeviceContext(contextId, auth);
      if (!updated) {
        return JSON.stringify({ error: 'Context entry not found or access denied' });
      }
      return 'Context entry marked as resolved.';
    },
  });

  // ============================================
  // manage_tags - Tier 2 (auto-execute + audit)
  // ============================================

  registerTool({
    tier: 2,
    domain: 'devices',
    searchHint: 'device tags: list, add, remove',
    deviceArgs: ['deviceId'],
    definition: {
      name: 'manage_tags',
      description: 'List all tags used across devices, or add/remove tags on a specific device. Actions: list, add, remove.',
      input_schema: {
        type: 'object' as const,
        properties: {
          action: {
            type: 'string',
            enum: ['list', 'add', 'remove'],
            description: 'Action to perform: list all tags, add tags to a device, or remove tags from a device'
          },
          deviceId: { type: 'string', description: 'Device UUID (required for add/remove)' },
          tags: {
            type: 'array',
            items: { type: 'string' },
            description: 'Tags to add or remove (required for add/remove)'
          },
          search: { type: 'string', description: 'Filter tag list by partial match (only for list action)' }
        },
        required: ['action']
      }
    },
    handler: async (input, auth) => {
      const action = input.action as string;
      const mfaError = mfaGatedToolError('manage_tags', action, auth);
      if (mfaError) return mfaError;

      if (action === 'list') {
        const conditions: SQL[] = [];
        const orgCond = auth.orgCondition(devices.orgId);
        if (orgCond) conditions.push(orgCond);

        // Ephemeral Quick Support devices live in an org the tech can still read,
        // so exclude them explicitly or their tags leak into the tag vocabulary.
        conditions.push(eq(devices.isEphemeral, false));
        conditions.push(notParkedDeviceCondition());

        // Site axis: a site-restricted caller may only enumerate tags from
        // devices in their allowed sites (RLS does NOT enforce site).
        const tagsOrgId = auth.orgId ?? auth.accessibleOrgIds?.[0] ?? null;
        if (auth.allowedSiteIds && tagsOrgId) {
          const allowed = await resolveSiteAllowedDeviceIds(tagsOrgId, auth);
          if (!allowed || allowed.length === 0) {
            return JSON.stringify({ tags: [], total: 0 });
          }
          conditions.push(inArray(devices.id, allowed));
        }
        // Exact-device axis, independent of the site axis: a device-LESS
        // analysis run has `allowedDeviceIds` and no `allowedSiteIds`, so the
        // branch above no-ops for it and the whole org's tag vocabulary leaks.
        // Same narrowing `query_devices` above already applies (#6086).
        const frozenDeviceIds = runFrozenDeviceIds(auth);
        if (frozenDeviceIds) conditions.push(inArray(devices.id, frozenDeviceIds));

        const search = input.search as string | undefined;
        const whereClause = conditions.length > 0 ? and(...conditions) : sql`true`;

        const tagRows = await db.execute<{ tag: string }>(
          search
            ? sql`SELECT DISTINCT tag FROM (SELECT unnest(tags) AS tag FROM devices WHERE ${whereClause}) t WHERE tag ILIKE ${'%' + escapeLike(search) + '%'} ORDER BY tag`
            : sql`SELECT DISTINCT unnest(tags) AS tag FROM devices WHERE ${whereClause} ORDER BY tag`
        );

        const tags = (tagRows as unknown as { tag: string }[]).map((r) => r.tag);
        return JSON.stringify({ tags, total: tags.length });
      }

      if (action === 'add' || action === 'remove') {
        const deviceId = input.deviceId as string;
        const tagsInput = input.tags as string[];

        if (!deviceId) return JSON.stringify({ error: 'deviceId is required for add/remove' });
        if (!tagsInput || tagsInput.length === 0) return JSON.stringify({ error: 'tags array is required for add/remove' });

        const access = await verifyDeviceAccess(deviceId, auth);
        if ('error' in access) return JSON.stringify({ error: access.error });

        if (action === 'add') {
          // ARRAY[$1, $2, ...]::text[], one bound parameter per tag. A bare
          // `${tagsInput}::text[]` is spread by Drizzle into `($1, $2)::text[]`,
          // which Postgres rejects for every list length (#8297).
          const tagsArray = sql`ARRAY[${sql.join(tagsInput.map((tag) => sql`${tag}`), sql`, `)}]::text[]`;
          // own-device-row-allowlisted: ai-tool-device-tags
          await db.execute(
            sql`UPDATE devices SET tags = (SELECT array_agg(DISTINCT t) FROM unnest(array_cat(tags, ${tagsArray})) t), updated_at = now() WHERE id = ${deviceId}`
          );
        } else {
          for (const tag of tagsInput) {
            // own-device-row-allowlisted: ai-tool-device-tags
            await db.execute(
              sql`UPDATE devices SET tags = array_remove(tags, ${tag}), updated_at = now() WHERE id = ${deviceId}`
            );
          }
        }

        // Dynamic groups store membership; a tag rule is stale until this
        // device is re-evaluated (#8832), same as PATCH /devices/:id.
        requestDeviceGroupReevaluationAfterCommit({
          deviceId,
          orgId: access.device.orgId,
          eventType: 'device.updated',
          changedFields: ['tags'],
          reason: 'ai_manage_tags',
        });

        const [updated] = await db
          .select({ tags: devices.tags })
          .from(devices)
          .where(eq(devices.id, deviceId))
          .limit(1);

        return JSON.stringify({
          success: true,
          action,
          deviceId,
          tags: updated?.tags ?? []
        });
      }

      return JSON.stringify({ error: `Unknown action: ${action}` });
    }
  });

  // ============================================
  // query_custom_fields - Tier 1 (read-only)
  // ============================================

  registerTool({
    tier: 1,
    domain: 'devices',
    searchHint: 'custom fields: list organization definitions, get device values',
    deviceArgs: ['deviceId'],
    definition: {
      name: 'query_custom_fields',
      description: 'Get custom field definitions for the organization, or get custom field values for a specific device. Actions: list_definitions, get_device_values (values for the definitions on the returned page). Paged by definition: follow nextCursor while hasMore.',
      input_schema: {
        type: 'object' as const,
        properties: {
          action: {
            type: 'string',
            enum: ['list_definitions', 'get_device_values'],
            description: 'Action: list_definitions to see available fields, get_device_values to see a device\'s field values'
          },
          deviceId: { type: 'string', description: 'Device UUID (required for get_device_values)' },
          // Literals, not a module const: aiTools.ts calls registerDeviceTools inside
          // an import cycle, before this module's top-level consts are initialised.
          ...pageParamSchema(15, 100),
        },
        required: ['action']
      }
    },
    handler: async (input, auth) => {
      const action = input.action as string;
      const page = readPageArgs('query_custom_fields', input, { defaultLimit: 15, maxLimit: 100 });
      if (!page.ok) return JSON.stringify({ error: page.error, code: page.code });
      // Definitions are a small, name-ordered config list, read whole and paged here.
      const definitionPage = <T>(all: T[]) => pageEnvelope({
        key: 'definitions', items: all.slice(page.offset, page.offset + page.limit),
        limit: page.limit, offset: page.offset, fingerprint: page.fingerprint, total: all.length,
      });

      if (action === 'list_definitions') {
        const definitions = await readCustomFieldDefinitions(auth);

        return JSON.stringify(definitionPage(definitions));
      }

      if (action === 'get_device_values') {
        const deviceId = input.deviceId as string;
        if (!deviceId) return JSON.stringify({ error: 'deviceId is required for get_device_values' });

        const access = await verifyDeviceAccess(deviceId, auth);
        if ('error' in access) return JSON.stringify({ error: access.error });
        const { device } = access;

        const conditions = customFieldDefinitionConditions(auth);

        const definitions = await db
          .select({
            id: customFieldDefinitions.id,
            name: customFieldDefinitions.name,
            fieldKey: customFieldDefinitions.fieldKey,
            type: customFieldDefinitions.type,
            required: customFieldDefinitions.required,
            options: customFieldDefinitions.options,
            defaultValue: customFieldDefinitions.defaultValue,
          })
          .from(customFieldDefinitions)
          .where(conditions.length > 0 ? and(...conditions) : undefined)
          .orderBy(asc(customFieldDefinitions.name), asc(customFieldDefinitions.id));

        // Values only for the definitions on this page — the value map is keyed
        // by fieldKey and is as large as the definition list.
        const envelope = definitionPage(definitions);
        const values = (device.customFields ?? {}) as Record<string, unknown>;
        const customFields: Record<string, unknown> = {};
        for (const d of envelope.definitions as Array<{ fieldKey: string }>) {
          if (Object.prototype.hasOwnProperty.call(values, d.fieldKey)) customFields[d.fieldKey] = values[d.fieldKey];
        }
        return JSON.stringify({
          deviceId,
          hostname: device.hostname,
          customFields,
          ...envelope,
        });
      }

      return JSON.stringify({ error: `Unknown action: ${action}` });
    }
  });
}
