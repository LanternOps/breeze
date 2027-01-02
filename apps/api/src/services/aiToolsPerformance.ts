/**
 * AI Performance Tools
 *
 * Tools for analyzing device performance metrics, user sessions, and boot performance.
 * - analyze_metrics (Tier 1): Query and analyze time-series metrics
 * - analyze_fleet_metrics (Tier 1): Aggregate a metric across the fleet from rollups
 * - get_active_users (Tier 1): Query active user sessions
 * - get_user_experience_metrics (Tier 1): Summarize login performance and session trends
 * - analyze_boot_performance (Tier 1): Analyze boot performance and startup items
 * - manage_startup_items (Tier 3): Disable or enable startup items
 */

import { db } from '../db';
import { devices, deviceSessions, deviceBootMetrics } from '../db/schema';
import { eq, and, desc, gte, inArray, SQL } from 'drizzle-orm';
import type { AuthContext } from '../middleware/auth';
import type { AiTool } from './aiTools';
import { SITE_SCOPE_EMPTY_NOTE , runFrozenDeviceIds, deviceScopeCondition } from './aiToolsSiteScope';
import {
  mergeBootRecords,
  parseCollectorBootMetricsFromCommandResult,
} from './bootPerformance';
import {
  normalizeStartupItems,
} from './startupItems';
import { resolveStartupItemForAi, startupItemErrorForAi, startupItemForAi } from './startupItemsForAi';
import { aiExecuteCommand } from './aiDispatch';
import { requestsLiveDeviceRead } from './aiLiveDeviceReads';
import { notParkedDeviceCondition } from './unassignedPool/selectorPredicate';
import {
  analysisRollups,
  fleetRollupsByDevice,
  METRIC_READ_SOURCE,
  openEndedTo,
  recentRawSamples,
  scopeOrgIds,
  type RawDeviceMetricRow,
  type TenantScope,
} from './metricsStore';

type AiToolTier = 1 | 2 | 3 | 4;
type MetricPoint = {
  timestamp: Date;
  cpuPercent: number;
  ramPercent: number;
  diskPercent: number;
  ramUsedMb: number;
  diskUsedGb: number;
  sampleCount?: number;
};

// Real rollup metric names written by services/metricRollups.ts's
// DERIVED_METRIC_DEFS for `device_metrics` (see analytics.ts's metricRollups
// table). Note: the task brief's `memory_percent` does not exist as a rollup
// name — the actual column is `ram_percent`. Using the real names here
// avoids a tool that would silently return zero rows for every "memory"
// query.
const FLEET_METRIC_NAME_VALUES = ['cpu_percent', 'ram_percent', 'disk_percent'] as const;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/**
 * SQL aggregates come back as strings for the 64-bit types (`SUM(integer)` and
 * `COUNT(*)` are `bigint`, `AVG(double precision)` is `numeric`), so arithmetic
 * on them silently concatenates instead of adding. Normalizes to a number, or
 * `null` for SQL NULL / anything unparseable.
 */
function toNumber(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

async function verifyDeviceAccess(
  deviceId: string,
  auth: AuthContext,
  requireOnline = false
): Promise<{ device: typeof devices.$inferSelect } | { error: string }> {
  if (auth.allowedDeviceIds && !auth.allowedDeviceIds.includes(deviceId)) {
    return { error: 'Device not found or access denied' };
  }
  const conditions: SQL[] = [eq(devices.id, deviceId), notParkedDeviceCondition()];
  const orgCond = auth.orgCondition(devices.orgId);
  if (orgCond) conditions.push(orgCond);
  const [device] = await db.select().from(devices).where(and(...conditions)).limit(1);
  if (!device) return { error: 'Device not found or access denied' };
  // Site axis: deny devices outside the caller's site allowlist (no-op when unrestricted).
  if (auth.canAccessSite && !auth.canAccessSite(device.siteId)) {
    return { error: 'Device not found or access denied' };
  }
  if (requireOnline && device.status !== 'online')
    return {
      error: `Device ${device.hostname} is not online (status: ${device.status}). This tool needs a live connection; to run when the device reconnects use the Run Script / deployment tools instead.`,
    };
  return { device };
}

function computeStats(values: number[]): { min: number; max: number; avg: number; current: number } {
  if (values.length === 0) return { min: 0, max: 0, avg: 0, current: 0 };
  const min = values.reduce((a, b) => Math.min(a, b), Infinity);
  const max = values.reduce((a, b) => Math.max(a, b), -Infinity);
  const avg = Math.round((values.reduce((a, b) => a + b, 0) / values.length) * 100) / 100;
  return { min, max, avg, current: values[0] ?? 0 };
}

function aggregateMetrics(
  metrics: MetricPoint[],
  level: 'hourly' | 'daily'
): Array<{ period: string; cpu: number; ram: number; disk: number; count: number }> {
  const bucketMap = new Map<string, { cpu: number[]; ram: number[]; disk: number[]; count: number }>();

  for (const m of metrics) {
    const d = new Date(m.timestamp);
    const key = level === 'hourly'
      ? `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}T${String(d.getUTCHours()).padStart(2, '0')}:00`
      : `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;

    if (!bucketMap.has(key)) {
      bucketMap.set(key, { cpu: [], ram: [], disk: [], count: 0 });
    }
    const bucket = bucketMap.get(key)!;
    bucket.cpu.push(m.cpuPercent);
    bucket.ram.push(m.ramPercent);
    bucket.disk.push(m.diskPercent);
    bucket.count++;
  }

  return Array.from(bucketMap.entries()).map(([period, b]) => ({
    period,
    cpu: Math.round((b.cpu.reduce((a, v) => a + v, 0) / b.cpu.length) * 100) / 100,
    ram: Math.round((b.ram.reduce((a, v) => a + v, 0) / b.ram.length) * 100) / 100,
    disk: Math.round((b.disk.reduce((a, v) => a + v, 0) / b.disk.length) * 100) / 100,
    count: b.count
  }));
}

function periodForTimestamp(timestamp: Date, level: 'hourly' | 'daily'): string {
  const d = new Date(timestamp);
  return level === 'hourly'
    ? `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}T${String(d.getUTCHours()).padStart(2, '0')}:00`
    : `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

function summarizeMetrics(metrics: MetricPoint[]) {
  return {
    dataPoints: metrics.reduce((sum, metric) => sum + (metric.sampleCount ?? 1), 0),
    timeRange: { from: metrics[metrics.length - 1]!.timestamp, to: metrics[0]!.timestamp },
    cpu: computeStats(metrics.map(m => m.cpuPercent)),
    ram: computeStats(metrics.map(m => m.ramPercent)),
    disk: computeStats(metrics.map(m => m.diskPercent)),
    ramUsedMb: computeStats(metrics.map(m => m.ramUsedMb)),
    diskUsedGb: computeStats(metrics.map(m => m.diskUsedGb))
  };
}

function rollupBucketSeconds(aggregation: 'hourly' | 'daily'): 3600 | 86400 {
  return aggregation === 'hourly' ? 3600 : 86400;
}

// #6745: analyze_metrics point paging + projection. The summary is computed
// over every row fetched for the window (up to METRIC_WINDOW_ROW_CAP); only the
// returned point list is paged. The default is the largest page of full raw
// points (metric=all) that fits the chat budget uncompacted — measured in
// aiToolsPerformance.outputShape.test.ts, not asserted.
const METRIC_POINTS_DEFAULT_LIMIT = 40;
const METRIC_POINTS_MAX_LIMIT = 500;
const METRIC_WINDOW_ROW_CAP = 500;

type MetricSelector = 'cpu' | 'ram' | 'disk' | 'network' | 'all';
type RawMetricRow = RawDeviceMetricRow;
// Per-metric raw columns. `all` keeps the headline percentages + bandwidth and
// leaves the absolute ramUsedMb/diskUsedGb to the summary; the jsonb
// interfaceStats/customMetrics columns and the cumulative byte/op counters are
// never echoed (they were the bulk of the old raw rows).
const RAW_POINT_FIELDS: Record<MetricSelector, ReadonlyArray<keyof RawMetricRow>> = {
  cpu: ['cpuPercent'],
  ram: ['ramPercent', 'ramUsedMb'],
  disk: ['diskPercent', 'diskUsedGb', 'diskReadBps', 'diskWriteBps'],
  network: ['bandwidthInBps', 'bandwidthOutBps'],
  all: ['cpuPercent', 'ramPercent', 'diskPercent', 'bandwidthInBps', 'bandwidthOutBps'],
};

function clampPointLimit(raw: unknown): number {
  const n = Math.trunc(Number(raw));
  const base = Number.isFinite(n) && n > 0 ? n : METRIC_POINTS_DEFAULT_LIMIT;
  return Math.min(base, METRIC_POINTS_MAX_LIMIT);
}

function projectRawPoint(row: RawMetricRow, metric: MetricSelector): Record<string, unknown> {
  const point: Record<string, unknown> = { timestamp: row.timestamp };
  for (const field of RAW_POINT_FIELDS[metric]) {
    const value = row[field];
    point[field] = typeof value === 'bigint' ? Number(value) : value ?? null;
  }
  return point;
}

/**
 * Honest paging for a time series: `pointsInWindow` is how many points the
 * window holds (capped at the row fetch cap), `hasMore` whether older points
 * were left out. There is no cursor — new samples arrive at the head, so an
 * offset would drift — and the note names only the parameters this tool takes.
 */
function pointPageMeta(available: number, limit: number): Record<string, unknown> {
  const showing = Math.min(available, limit);
  const hasMore = available > limit;
  return {
    showing,
    limit,
    pointsInWindow: available,
    ...(available >= METRIC_WINDOW_ROW_CAP ? { pointsInWindowCapped: true } : {}),
    hasMore,
    ...(hasMore
      ? { note: `Showing the newest ${showing} of ${available} points. Narrow hoursBack, pass a larger limit, or use aggregation=hourly|daily for the older range.` }
      : {}),
  };
}

export function registerPerformanceTools(aiTools: Map<string, AiTool>): void {
  function registerTool(tool: AiTool): void {
    aiTools.set(tool.definition.name, tool);
  }

  // ============================================
  // analyze_metrics - Tier 1 (auto-execute)
  // ============================================

  registerTool({
    tier: 1 as AiToolTier,
    domain: 'devices',
    searchHint: 'device CPU, RAM, disk and network metrics over time, time ranges and aggregation',
    alwaysLoad: true,
    deviceArgs: ['deviceId'],
    definition: {
      name: 'analyze_metrics',
      description: 'Query and analyze time-series metrics (CPU, RAM, disk, network) for a device. Supports time range filtering and aggregation. The summary covers the whole window; the point list is the newest `limit` points. Every `*Bps` value is BYTES per second.',
      input_schema: {
        type: 'object' as const,
        properties: {
          deviceId: { type: 'string', description: 'The device UUID' },
          metric: { type: 'string', enum: ['cpu', 'ram', 'disk', 'network', 'all'], description: 'Which metric to analyze (default: all)' },
          hoursBack: { type: 'number', description: 'How many hours back to look (default: 24, max: 168)' },
          aggregation: { type: 'string', enum: ['raw', 'hourly', 'daily'], description: 'Aggregation level (default: raw for <=24h, hourly for >24h)' },
          limit: { type: 'number', description: `Max data points, newest first (default ${METRIC_POINTS_DEFAULT_LIMIT}, max ${METRIC_POINTS_MAX_LIMIT})` },
        },
        required: ['deviceId']
      }
    },
    handler: async (input, auth) => {
      const deviceId = input.deviceId as string;

      // Verify device access
      const access = await verifyDeviceAccess(deviceId, auth);
      if ('error' in access) return JSON.stringify({ error: access.error });

      const hoursBack = Math.min(Math.max(1, Number(input.hoursBack) || 24), 168);
      const since = new Date(Date.now() - hoursBack * 60 * 60 * 1000);
      const aggregation = input.aggregation || (hoursBack <= 24 ? 'raw' : 'hourly');
      const limit = clampPointLimit(input.limit);
      const metric = typeof input.metric === 'string' && input.metric in RAW_POINT_FIELDS
        ? input.metric as MetricSelector
        : 'all';

      // The access check above resolved the device's org and site.
      const deviceScope: TenantScope = { orgIds: [access.device.orgId], deviceIds: [deviceId] };
      const window = { from: since, to: openEndedTo() };
      if (aggregation === 'hourly' || aggregation === 'daily') {
        const rollupMetrics = await analysisRollups(deviceScope, window, {
          bucketSeconds: rollupBucketSeconds(aggregation),
          limit: METRIC_WINDOW_ROW_CAP,
        });
        if (rollupMetrics.length > 0) {
          const summary = summarizeMetrics(rollupMetrics);
          const buckets = rollupMetrics.map((metric) => ({
            period: periodForTimestamp(metric.timestamp, aggregation),
            cpu: Math.round(metric.cpuPercent * 100) / 100,
            ram: Math.round(metric.ramPercent * 100) / 100,
            disk: Math.round(metric.diskPercent * 100) / 100,
            count: metric.sampleCount ?? 0,
          }));

          return JSON.stringify({
            summary,
            aggregation,
            source: METRIC_READ_SOURCE.rollups,
            buckets: buckets.slice(0, limit),
            ...pointPageMeta(buckets.length, limit),
          }, (_, v) => typeof v === 'bigint' ? Number(v) : v);
        }
      }

      const metrics = await recentRawSamples(deviceScope, window, METRIC_WINDOW_ROW_CAP);

      if (metrics.length === 0) {
        return JSON.stringify({ message: 'No metrics found for the specified time range', deviceId, hoursBack });
      }

      // Compute summary statistics
      const summary = summarizeMetrics(metrics);

      // For raw mode, return recent data points (limited to prevent huge responses)
      if (aggregation === 'raw') {
        return JSON.stringify({
          summary,
          metrics: metrics.slice(0, limit).map((row) => projectRawPoint(row, metric)),
          ...pointPageMeta(metrics.length, limit),
        }, (_, v) => typeof v === 'bigint' ? Number(v) : v);
      }

      // Hourly/daily aggregation
      const buckets = aggregateMetrics(metrics, aggregation as 'hourly' | 'daily');

      return JSON.stringify({
        summary,
        aggregation,
        source: METRIC_READ_SOURCE.raw,
        buckets: buckets.slice(0, limit),
        ...pointPageMeta(buckets.length, limit),
      }, (_, v) => typeof v === 'bigint' ? Number(v) : v);
    }
  });

  // ============================================
  // analyze_fleet_metrics - Tier 1 (auto-execute)
  // ============================================
  //
  // Fleet-wide device metric aggregation for hygiene review (Task 8). Reads
  // metric_rollups directly (never raw per-second samples), so a fleet-wide
  // window is bounded by (org devices) x (buckets in window), not raw sample
  // volume.
  //
  // Percentile aggregation caveat: metric_rollups stores one p95 PER BUCKET,
  // not the underlying raw sample list, so there is no way to recompute a
  // true percentile across multiple buckets from these rows. `p95` below is
  // each device's PEAK per-bucket p95 across the window (a MAX, not a
  // re-aggregated percentile) — the right choice for an offender-hunting
  // tool (surfaces worst-case pressure moments) but not a statistically
  // valid fleet-wide percentile. `avg` IS mathematically valid: a
  // sample-count-weighted mean across buckets.

  registerTool({
    tier: 1 as AiToolTier,
    domain: 'devices',
    searchHint: 'fleet CPU, RAM and disk trends, per-device averages, peaks and ranked resource usage',
    definition: {
      name: 'analyze_fleet_metrics',
      description: "Return fleet CPU/RAM/disk rollup averages, peak-p95 and maxima, ranked by device peak p95. Fleet p95ApproxAvgOfDevicePeaks is an approximation averaging device peak bucket p95s, not a true fleet percentile. Read-only.",
      input_schema: {
        type: 'object' as const,
        properties: {
          metricName: { type: 'string', enum: [...FLEET_METRIC_NAME_VALUES], description: 'Which rollup metric to analyze' },
          windowHours: { type: 'number', description: 'How many hours back to look (default 24, max 168)' },
          topN: { type: 'number', description: 'Max devices to return, ranked by peak p95 descending (default 10, max 50)' },
          orgId: { type: 'string', description: 'Organization UUID to scope to (must be accessible to the caller). Omit to use the caller\'s own org/partner scope.' },
        },
        required: ['metricName']
      }
    },
    handler: async (input, auth) => {
      const metricName = input.metricName as string;
      if (!(FLEET_METRIC_NAME_VALUES as readonly string[]).includes(metricName)) {
        return JSON.stringify({ error: `Invalid metricName. Allowed values: ${FLEET_METRIC_NAME_VALUES.join(', ')}` });
      }

      const orgId = typeof input.orgId === 'string' ? input.orgId : undefined;
      if (orgId && !auth.canAccessOrg(orgId)) {
        return JSON.stringify({ error: 'Access to this organization denied' });
      }

      const windowHours = Math.min(Math.max(1, Number(input.windowHours) || 24), 168);
      const topN = Math.min(Math.max(1, Number(input.topN) || 10), 50);
      // <=24h windows use the 5-minute rollup tier; longer windows use the
      // hourly tier (services/metricRollups.ts's METRIC_ROLLUP_BUCKETS: 300 /
      // 3600 / 86400 seconds) to keep the row count bounded at 168h.
      const bucketSeconds = windowHours <= 24 ? 300 : 3600;
      const since = new Date(Date.now() - windowHours * 60 * 60 * 1000);

      // Zero-site restricted caller: nothing is visible — short-circuit
      // without querying (mirrors resolveSiteAllowedDeviceIds callers
      // elsewhere in the AI tools). Both `allowedSiteIds` and `canAccessSite`
      // are always set together by buildOrgAccessClosures — checking both
      // matches the aiToolsSiteScope.ts helper convention.
      const isSiteRestricted = Boolean(auth.allowedSiteIds && auth.canAccessSite);
      if (isSiteRestricted && auth.allowedSiteIds!.length === 0) {
        return JSON.stringify({
          metricName,
          windowHours,
          bucketSeconds,
          topN,
          deviceCount: 0,
          fleetSummary: { avg: null, p95ApproxAvgOfDevicePeaks: null, max: null, sampleCount: 0 },
          topDevices: [],
          note: SITE_SCOPE_EMPTY_NOTE,
        });
      }

      // Site is an app-layer authz axis only (RLS does not cover it): the
      // module narrows by the joined device's site. W04 (#5715): the
      // device-LESS analysis run's frozen set has no site axis, so it is
      // applied as a device restriction of its own.
      const fleetOrgIds = await scopeOrgIds(auth, orgId);
      const frozenDeviceIds = runFrozenDeviceIds(auth);
      const { topRows, fleetRow } = fleetOrgIds.length === 0
        ? { topRows: [], fleetRow: undefined }
        : await fleetRollupsByDevice(
            {
              orgIds: fleetOrgIds,
              ...(isSiteRestricted ? { siteIds: auth.allowedSiteIds! } : {}),
              ...(frozenDeviceIds ? { deviceIds: frozenDeviceIds } : {}),
            },
            { from: since, to: openEndedTo() },
            { metricName, bucketSeconds, topN },
          );

      const perDevice = topRows.map((row) => {
        const totalSamples = toNumber(row.totalSamples) ?? 0;
        const weightedAvgSum = toNumber(row.weightedAvgSum);
        const peakP95 = toNumber(row.peakP95);
        const maxValue = toNumber(row.maxValue);
        return {
          deviceId: row.deviceId,
          hostname: row.hostname,
          avg: totalSamples > 0 && weightedAvgSum !== null ? round2(weightedAvgSum / totalSamples) : null,
          p95: peakP95 !== null ? round2(peakP95) : null,
          max: maxValue !== null ? round2(maxValue) : null,
          sampleCount: totalSamples,
        };
      });

      const fleetTotalSamples = toNumber(fleetRow?.totalSamples) ?? 0;
      const fleetWeightedAvgSum = toNumber(fleetRow?.weightedAvgSum);
      const fleetAvgPeakP95 = toNumber(fleetRow?.avgPeakP95);
      const fleetMax = toNumber(fleetRow?.maxValue);

      return JSON.stringify({
        metricName,
        windowHours,
        bucketSeconds,
        topN,
        deviceCount: toNumber(fleetRow?.deviceCount) ?? 0,
        fleetSummary: {
          avg: fleetTotalSamples > 0 && fleetWeightedAvgSum !== null
            ? round2(fleetWeightedAvgSum / fleetTotalSamples)
            : null,
          // Self-describing key (not a bare `p95`): this is the AVERAGE of
          // each device's peak per-bucket p95, not a true recomputed
          // fleet-wide percentile — see the aggregation-caveat comment above
          // and the tool description. A bare `p95` name would silently read
          // as a real percentile to a model consuming this output.
          p95ApproxAvgOfDevicePeaks: fleetAvgPeakP95 !== null ? round2(fleetAvgPeakP95) : null,
          max: fleetMax !== null ? round2(fleetMax) : null,
          sampleCount: fleetTotalSamples,
        },
        topDevices: perDevice,
      });
    }
  });

  // ============================================
  // get_active_users - Tier 1 (auto-execute)
  // ============================================

  registerTool({
    tier: 1 as AiToolTier,
    domain: 'devices',
    searchHint: 'active user sessions, logged-in users and reboot safety on a device or across the fleet',
    deviceArgs: ['deviceId'],
    definition: {
      name: 'get_active_users',
      description: 'Query active user sessions for one device or across the fleet. Returns session state and a reboot safety signal.',
      input_schema: {
        type: 'object' as const,
        properties: {
          deviceId: { type: 'string', description: 'Optional device UUID. If omitted, returns active sessions across accessible devices.' },
          limit: { type: 'number', description: 'Max devices (default 12, max 200)' },
          maxSessionsPerDevice: { type: 'number', description: 'Max sessions listed per device (default 10, max 50)' },
          idleThresholdMinutes: { type: 'number', description: 'Threshold used for reboot-safety checks (default 15)' }
        }
      }
    },
    handler: async (input, auth) => {
      const deviceId = input.deviceId as string | undefined;
      const idleThresholdMinutes = Math.min(Math.max(1, Number(input.idleThresholdMinutes) || 15), 1440);
      // A-W05 (5c): `limit` now caps DEVICES, not raw session rows — a device
      // with hundreds of logged-in sessions used to crowd every other device
      // out of the page. `maxSessionsPerDevice` caps the per-device list.
      // Default lowered from the plan's 50 to 12: 15 devices at one realistic
      // session each measured 8 501 raw chars (over budget); 12 measured 6 827.
      const limit = Math.min(Math.max(1, Number(input.limit) || 12), 200);
      const maxSessionsPerDevice = Math.min(Math.max(1, Number(input.maxSessionsPerDevice) || 10), 50);
      // Site authority is app-layer only. A defined ceiling constrains even
      // the fleet form (no deviceId); a defined-empty one denies everything.
      const allowedSiteIds = auth.allowedSiteIds;
      if (allowedSiteIds?.length === 0) {
        return JSON.stringify({
          idleThresholdMinutes,
          totalActiveSessions: 0,
          totalDevicesWithSessions: 0,
          deviceCount: 0,
          showing: 0,
          limit,
          hasMore: false,
          devices: [],
          note: SITE_SCOPE_EMPTY_NOTE,
        });
      }

      if (deviceId) {
        const access = await verifyDeviceAccess(deviceId, auth);
        if ('error' in access) return JSON.stringify({ error: access.error });
      }

      const conditions: SQL[] = [eq(deviceSessions.isActive, true)];
      const orgCondition = auth.orgCondition(deviceSessions.orgId);
      if (orgCondition) conditions.push(orgCondition);
      if (deviceId) conditions.push(eq(deviceSessions.deviceId, deviceId));
      if (allowedSiteIds) conditions.push(inArray(devices.siteId, allowedSiteIds));
      // Exact-device axis (#6086): the fleet form (no deviceId) is otherwise
      // org-wide, so a device-bound run reads sibling devices' sessions. It is
      // independent of the site ceiling above — a device-less analysis run has
      // `allowedDeviceIds` and no `allowedSiteIds` at all.
      const deviceScope = deviceScopeCondition(auth, deviceSessions.deviceId);
      if (deviceScope) conditions.push(deviceScope);

      // Rows are grouped into devices in JS, so the SQL row cap has to be
      // generous enough to see (limit + 1) distinct devices' worth of
      // sessions, not just `limit` rows. Bounded by a safety ceiling so one
      // session-heavy fleet can't force an unbounded scan.
      const sessionRowCap = Math.min((limit + 1) * maxSessionsPerDevice, 5000);
      const rows = await db
        .select({
          sessionId: deviceSessions.id,
          deviceId: deviceSessions.deviceId,
          hostname: devices.hostname,
          deviceStatus: devices.status,
          username: deviceSessions.username,
          sessionType: deviceSessions.sessionType,
          osSessionId: deviceSessions.osSessionId,
          loginAt: deviceSessions.loginAt,
          idleMinutes: deviceSessions.idleMinutes,
          activityState: deviceSessions.activityState,
          loginPerformanceSeconds: deviceSessions.loginPerformanceSeconds,
          lastActivityAt: deviceSessions.lastActivityAt,
        })
        .from(deviceSessions)
        .innerJoin(devices, eq(deviceSessions.deviceId, devices.id))
        .where(and(...conditions))
        .orderBy(desc(deviceSessions.loginAt))
        .limit(sessionRowCap);

      const byDevice = new Map<string, {
        deviceId: string;
        hostname: string;
        deviceStatus: string;
        sessions: typeof rows;
      }>();

      for (const row of rows) {
        const existing = byDevice.get(row.deviceId);
        if (!existing) {
          byDevice.set(row.deviceId, {
            deviceId: row.deviceId,
            hostname: row.hostname,
            deviceStatus: row.deviceStatus,
            sessions: [row],
          });
        } else {
          existing.sessions.push(row);
        }
      }

      // Device insertion order follows the loginAt-desc row order above, so
      // the devices with the most recently active sessions are kept first
      // when the page is capped.
      const allDeviceEntries = Array.from(byDevice.values());
      const hasMoreDevices = allDeviceEntries.length > limit;
      const deviceEntries = hasMoreDevices ? allDeviceEntries.slice(0, limit) : allDeviceEntries;

      // The SQL row cap (`sessionRowCap`) can be hit before we've seen every
      // session of the LAST device the query returned rows for — its
      // session list (and therefore its blocking-session count) may be
      // partial, so `safeToReboot` must not report a false positive/negative
      // for it. `hasMore`/`rowsTruncated` must say so too, even when the
      // device count itself didn't exceed `limit`.
      const rowsTruncated = rows.length === sessionRowCap;
      const partiallyCapturedDeviceId = rowsTruncated
        ? allDeviceEntries[allDeviceEntries.length - 1]?.deviceId
        : undefined;
      const hasMore = hasMoreDevices || rowsTruncated;

      const devicesWithSessions = deviceEntries.map((entry) => {
        const blockingSessions = entry.sessions.filter((session) => {
          const state = session.activityState ?? 'active';
          if (state === 'locked' || state === 'away' || state === 'disconnected') {
            return false;
          }
          const idle = session.idleMinutes ?? 0;
          return idle < idleThresholdMinutes;
        });
        const isPossiblyPartial = entry.deviceId === partiallyCapturedDeviceId;

        return {
          deviceId: entry.deviceId,
          hostname: entry.hostname,
          deviceStatus: entry.deviceStatus,
          activeSessionCount: entry.sessions.length,
          blockingSessionCount: blockingSessions.length,
          safeToReboot: isPossiblyPartial ? null : blockingSessions.length === 0,
          sessions: entry.sessions.slice(0, maxSessionsPerDevice),
          sessionCount: entry.sessions.length,
        };
      });

      return JSON.stringify({
        idleThresholdMinutes,
        totalActiveSessions: rows.length,
        totalDevicesWithSessions: allDeviceEntries.length,
        deviceCount: allDeviceEntries.length,
        showing: devicesWithSessions.length,
        limit,
        hasMore,
        ...(rowsTruncated ? { rowsTruncated: true } : {}),
        devices: devicesWithSessions,
      });
    }
  });

  // ============================================
  // get_user_experience_metrics - Tier 1 (auto-execute)
  // ============================================

  registerTool({
    tier: 1 as AiToolTier,
    domain: 'devices',
    searchHint: 'user experience, login performance and session behavior trends by device or user',
    deviceArgs: ['deviceId'],
    definition: {
      name: 'get_user_experience_metrics',
      description: 'Summarize login performance and session behavior trends for a device or user over time.',
      input_schema: {
        type: 'object' as const,
        properties: {
          deviceId: { type: 'string', description: 'Optional device UUID to scope metrics' },
          username: { type: 'string', description: 'Optional username filter' },
          daysBack: { type: 'number', description: 'How far back to analyze (default 30, max 365)' },
          limit: { type: 'number', description: 'Max session rows to include in trend output (default 200, max 500)' }
        }
      }
    },
    handler: async (input, auth) => {
      const deviceId = input.deviceId as string | undefined;
      const username = input.username as string | undefined;
      const daysBack = Math.min(Math.max(1, Number(input.daysBack) || 30), 365);
      const limit = Math.min(Math.max(1, Number(input.limit) || 200), 500);
      // Apply the current device's site before ordering/LIMIT so a hidden
      // newest session cannot starve an older visible result.
      const allowedSiteIds = auth.allowedSiteIds;
      if (allowedSiteIds?.length === 0) {
        return JSON.stringify({
          daysBack,
          totalSessions: 0,
          message: 'No session data found for the selected filters.',
          note: SITE_SCOPE_EMPTY_NOTE,
        });
      }

      if (deviceId) {
        const access = await verifyDeviceAccess(deviceId, auth);
        if ('error' in access) return JSON.stringify({ error: access.error });
      }

      const since = new Date(Date.now() - daysBack * 24 * 60 * 60 * 1000);
      const conditions: SQL[] = [gte(deviceSessions.loginAt, since)];
      const orgCondition = auth.orgCondition(deviceSessions.orgId);
      if (orgCondition) conditions.push(orgCondition);
      if (deviceId) conditions.push(eq(deviceSessions.deviceId, deviceId));
      if (username) conditions.push(eq(deviceSessions.username, username));
      if (allowedSiteIds) conditions.push(inArray(devices.siteId, allowedSiteIds));
      // Exact-device axis (#6086) — see get_active_users above; the site axis
      // alone does not constrain a device-less analysis run.
      const deviceScope = deviceScopeCondition(auth, deviceSessions.deviceId);
      if (deviceScope) conditions.push(deviceScope);

      const rows = await db
        .select({
          deviceId: deviceSessions.deviceId,
          hostname: devices.hostname,
          username: deviceSessions.username,
          loginAt: deviceSessions.loginAt,
          logoutAt: deviceSessions.logoutAt,
          durationSeconds: deviceSessions.durationSeconds,
          idleMinutes: deviceSessions.idleMinutes,
          loginPerformanceSeconds: deviceSessions.loginPerformanceSeconds,
          activityState: deviceSessions.activityState,
          isActive: deviceSessions.isActive,
        })
        .from(deviceSessions)
        .innerJoin(devices, eq(deviceSessions.deviceId, devices.id))
        .where(and(...conditions))
        .orderBy(desc(deviceSessions.loginAt))
        .limit(limit);

      if (rows.length === 0) {
        return JSON.stringify({
          daysBack,
          totalSessions: 0,
          message: 'No session data found for the selected filters.',
        });
      }

      const numericValues = (values: Array<number | null>) =>
        values.filter((value): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0);
      const avg = (values: number[]) => (values.length > 0 ? Number((values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(2)) : null);

      const durationValues = numericValues(rows.map((row) => row.durationSeconds));
      const loginPerfValues = numericValues(rows.map((row) => row.loginPerformanceSeconds));
      const idleValues = numericValues(rows.map((row) => row.idleMinutes));

      const perUserMap = new Map<string, { sessions: number; avgLoginPerf: number[]; avgDuration: number[] }>();
      for (const row of rows) {
        const current = perUserMap.get(row.username) ?? { sessions: 0, avgLoginPerf: [], avgDuration: [] };
        current.sessions += 1;
        if (typeof row.loginPerformanceSeconds === 'number' && row.loginPerformanceSeconds >= 0) {
          current.avgLoginPerf.push(row.loginPerformanceSeconds);
        }
        if (typeof row.durationSeconds === 'number' && row.durationSeconds >= 0) {
          current.avgDuration.push(row.durationSeconds);
        }
        perUserMap.set(row.username, current);
      }

      const perUser = Array.from(perUserMap.entries())
        .map(([user, data]) => ({
          username: user,
          sessionCount: data.sessions,
          avgLoginPerformanceSeconds: avg(data.avgLoginPerf),
          avgSessionDurationSeconds: avg(data.avgDuration),
        }))
        .sort((a, b) => b.sessionCount - a.sessionCount);

      return JSON.stringify({
        daysBack,
        totalSessions: rows.length,
        activeSessions: rows.filter((row) => row.isActive).length,
        averages: {
          loginPerformanceSeconds: avg(loginPerfValues),
          sessionDurationSeconds: avg(durationValues),
          idleMinutes: avg(idleValues),
        },
        perUser,
        trend: rows.slice(0, 100).map((row) => ({
          deviceId: row.deviceId,
          hostname: row.hostname,
          username: row.username,
          loginAt: row.loginAt,
          loginPerformanceSeconds: row.loginPerformanceSeconds,
          durationSeconds: row.durationSeconds,
          idleMinutes: row.idleMinutes,
          activityState: row.activityState,
        })),
      });
    }
  });

  // ============================================
  // analyze_boot_performance - Tier 1 stored boot history; `triggerCollection:
  // true` collects live from the device (Tier 2 read-only, devices:execute —
  // aiLiveDeviceReads.ts)
  // ============================================

  registerTool({
    tier: 1 as AiToolTier,
    domain: 'devices',
    searchHint: 'slow boot, startup impact, boot time history and optimization recommendations',
    deviceArgs: ['deviceId'],
    definition: {
      name: 'analyze_boot_performance',
      description: 'Analyze boot performance and startup items for a device. Returns boot time history, slowest startup items by impact score, and optimization recommendations.',
      input_schema: {
        type: 'object' as const,
        properties: {
          deviceId: { type: 'string', description: 'The device UUID' },
          bootsBack: { type: 'number', description: 'Number of recent boots to analyze (default: 10, max: 30)' },
          triggerCollection: { type: 'boolean', description: 'If true and device is online, trigger fresh collection before analysis (default: false)' },
          includePaths: { type: 'boolean', description: 'Include each top startup item\'s program path, without arguments (default: false; manage_startup_items needs it when two items share a name)' },
        },
        required: ['deviceId']
      }
    },
    handler: async (input, auth) => {
      const deviceId = input.deviceId as string;
      const bootsBack = Math.min(Number(input.bootsBack) || 10, 30);
      // The same predicate the guardrails classify on (permission + tier).
      const triggerCollection = requestsLiveDeviceRead('analyze_boot_performance', input);
      const includePaths = input.includePaths === true;

      const access = await verifyDeviceAccess(deviceId, auth, false);
      if ('error' in access) return JSON.stringify({ error: access.error });
      const { device } = access;

      // Optionally trigger fresh collection
      let collectionFailed = false;
      let freshBootRecord: ReturnType<typeof parseCollectorBootMetricsFromCommandResult> = null;
      if (triggerCollection && device.status === 'online') {
        try {
          const commandResult = await aiExecuteCommand(auth, 'analyze_boot_performance', deviceId, 'collect_boot_performance', {}, {
            userId: auth.user.id,
            timeoutMs: 15000,
          });
          freshBootRecord = parseCollectorBootMetricsFromCommandResult(commandResult);
          if (!freshBootRecord) {
            collectionFailed = true;
          }
        } catch (err) {
          collectionFailed = true;
          console.warn(`[AI] Boot performance collection trigger failed for device ${deviceId}:`, err);
          // Non-fatal: proceed with existing data
        }
      }

      const bootRecords = await db
        .select()
        .from(deviceBootMetrics)
        .where(eq(deviceBootMetrics.deviceId, deviceId))
        .orderBy(desc(deviceBootMetrics.bootTimestamp))
        .limit(bootsBack);

      const mergedBootRecords = mergeBootRecords(bootRecords, freshBootRecord, bootsBack);

      if (mergedBootRecords.length === 0) {
        return JSON.stringify({
          error: collectionFailed
            ? 'Boot performance data collection failed and no cached data exists. The device may not support this feature or may be experiencing issues.'
            : 'No boot performance data available. Try triggerCollection: true if device is online.'
        });
      }

      // Summary statistics
      const totalBootTimes = mergedBootRecords
        .map(b => b.totalBootSeconds)
        .filter((t): t is number => t !== null);
      const avgBootTime = totalBootTimes.length > 0
        ? totalBootTimes.reduce((a, b) => a + b, 0) / totalBootTimes.length
        : 0;
      const latestBoot = mergedBootRecords[0]!;

      // Top impact startup items from latest boot
      const allStartupItems = normalizeStartupItems(
        Array.isArray(latestBoot.startupItems) ? latestBoot.startupItems : []
      );
      const topImpactItems = [...allStartupItems]
        .sort((a, b) => b.impactScore - a.impactScore)
        .slice(0, 10);

      // Recommendations
      const recommendations: string[] = [];
      if (avgBootTime > 120) {
        recommendations.push('Average boot time is slow (>2 minutes). Review high-impact startup items.');
      }
      if (topImpactItems.some(item => item.impactScore > 60)) {
        recommendations.push('Several startup items have high resource usage. Consider disabling non-essential items.');
      }
      const latestBootStartupItemCount = Number(latestBoot.startupItemCount ?? allStartupItems.length);
      if (latestBootStartupItemCount > 50) {
        recommendations.push(`High startup item count (${latestBootStartupItemCount}). Disable unused services.`);
      }
      if (totalBootTimes.length >= 3) {
        const recent = totalBootTimes.slice(0, 3);
        const older = totalBootTimes.slice(3);
        if (older.length > 0) {
          const recentAvg = recent.reduce((a, b) => a + b, 0) / recent.length;
          const olderAvg = older.reduce((a, b) => a + b, 0) / older.length;
          if (recentAvg > olderAvg * 1.2) {
            recommendations.push('Boot times are trending slower. New startup items may have been added recently.');
          }
        }
      }

      return JSON.stringify({
        device: { id: device.id, hostname: device.hostname, osType: device.osType },
        bootHistory: {
          totalBoots: mergedBootRecords.length,
          avgBootTimeSeconds: Number(avgBootTime.toFixed(2)),
          fastestBootSeconds: totalBootTimes.length > 0 ? Number(Math.min(...totalBootTimes).toFixed(2)) : null,
          slowestBootSeconds: totalBootTimes.length > 0 ? Number(Math.max(...totalBootTimes).toFixed(2)) : null,
          recentBoots: mergedBootRecords.slice(0, 5).map(b => ({
            timestamp: b.bootTimestamp,
            totalSeconds: b.totalBootSeconds,
            biosSeconds: b.biosSeconds,
            osLoaderSeconds: b.osLoaderSeconds,
            desktopReadySeconds: b.desktopReadySeconds,
          })),
        },
        latestBoot: {
          timestamp: latestBoot.bootTimestamp,
          totalSeconds: latestBoot.totalBootSeconds,
          startupItemCount: latestBootStartupItemCount,
          // #6745: only the top 10 by impact are listed; say how many were not.
          startupItemsNotShown: Math.max(0, allStartupItems.length - topImpactItems.length),
          // #6745: command paths are the bulk of each row and manage_startup_items
          // resolves by itemId, so they are opt-in.
          topImpactItems: topImpactItems.map(item => {
            const { path, ...shown } = startupItemForAi(device.orgId, item);
            return {
              ...shown,
              ...(includePaths ? { path } : {}),
              impactScore: Number(item.impactScore.toFixed(1)),
              cpuTimeMs: item.cpuTimeMs,
              diskIoMB: Number((item.diskIoBytes / 1048576).toFixed(2)),
            };
          }),
        },
        recommendations,
        ...(collectionFailed ? { collectionWarning: 'Fresh data collection was requested but failed. The data shown may be stale.' } : {}),
      });
    }
  });

  // ============================================
  // manage_startup_items - Tier 3 (requires approval)
  // ============================================

  registerTool({
    tier: 3 as AiToolTier,
    domain: 'devices',
    searchHint: 'device startup items: disable, enable',
    deviceArgs: ['deviceId'],
    definition: {
      name: 'manage_startup_items',
      description: 'Disable or enable startup items on a device. Device must be online. Item must exist in the most recent boot performance record. Requires user approval. Use analyze_boot_performance first to identify high-impact items. Actions: disable, enable.',
      input_schema: {
        type: 'object' as const,
        properties: {
          deviceId: { type: 'string', description: 'The device UUID' },
          itemName: { type: 'string', description: 'The exact name of the startup item to manage' },
          itemId: { type: 'string', description: 'The item\'s itemId from analyze_boot_performance. Checked against itemName, itemType and itemPath.' },
          itemType: { type: 'string', description: 'Startup item type. Needed when two items share a name.' },
          itemPath: { type: 'string', description: 'Program path as shown. Needed when two items share a name and type; empty, with the itemId, for one shown without a path.' },
          action: { type: 'string', enum: ['disable', 'enable'], description: 'Action to perform' },
          reason: { type: 'string', description: 'Justification for this change' }
        },
        required: ['deviceId', 'itemName', 'action']
      }
    },
    handler: async (input, auth) => {
      const deviceId = input.deviceId as string;
      const itemName = input.itemName as string;
      const itemId = input.itemId as string | undefined;
      const itemType = input.itemType as string | undefined;
      const itemPath = input.itemPath as string | undefined;
      const action = input.action as 'disable' | 'enable';
      const reason = (input.reason as string) || 'No reason provided';

      const access = await verifyDeviceAccess(deviceId, auth, true);
      if ('error' in access) return JSON.stringify({ error: access.error });
      const { device } = access;

      // Verify item exists in latest boot record
      const [latestBoot] = await db
        .select()
        .from(deviceBootMetrics)
        .where(eq(deviceBootMetrics.deviceId, deviceId))
        .orderBy(desc(deviceBootMetrics.bootTimestamp))
        .limit(1);

      if (!latestBoot) {
        return JSON.stringify({ message: 'No boot performance data available for this device.' });
      }

      const allItems = normalizeStartupItems(Array.isArray(latestBoot.startupItems) ? latestBoot.startupItems : []);
      const match = resolveStartupItemForAi(device.orgId, allItems, { itemId, itemName, itemType, itemPath });
      if (!match.item) {
        if (match.candidates && match.candidates.length > 1) {
          return JSON.stringify({
            error: `"${itemName}": ${match.error}`,
            candidates: match.candidates.slice(0, 20).map(i => startupItemForAi(device.orgId, i)),
          });
        }
        return JSON.stringify({
          error: match.error === 'Startup item not found.' ? `Startup item "${itemName}" not found.` : match.error,
          availableItems: allItems.slice(0, 20).map(i => startupItemForAi(device.orgId, i)),
        });
      }
      const item = match.item;
      const shown = startupItemForAi(device.orgId, item);

      if (action === 'disable' && !item.enabled) {
        return JSON.stringify({ error: `Startup item "${itemName}" is already disabled.` });
      }
      if (action === 'enable' && item.enabled) {
        return JSON.stringify({ error: `Startup item "${itemName}" is already enabled.` });
      }

      // Note: On macOS, re-enabling login items is not supported by the agent
      // (requires the application path which is not stored). The agent will return
      // an error in this case.

      // Send command to agent
      const result = await aiExecuteCommand(
        auth,
        'manage_startup_items',
        deviceId,
        'manage_startup_item',
        { itemName: item.name, itemType: item.type, itemPath: item.path, itemId: item.itemId, action, reason },
        { userId: auth.user.id, timeoutMs: 30000 }
      );

      if (result.status !== 'completed') {
        const reported = startupItemErrorForAi(item, result.error || 'unknown error');
        return JSON.stringify({
          error: reported === null
            ? `Failed to ${action} startup item "${itemName}". The device's message repeats the item's command, so it is left out.`
            : `Failed to ${action} startup item "${itemName}": ${reported}`,
          device: { hostname: device.hostname, osType: device.osType },
        });
      }

      return JSON.stringify({
        success: true,
        message: `Startup item "${itemName}" ${action}d successfully.`,
        device: { hostname: device.hostname, osType: device.osType },
        item: {
          itemId: shown.itemId,
          name: shown.name,
          type: shown.type,
          path: shown.path,
          previouslyEnabled: item.enabled,
          newState: action === 'enable',
        },
      });
    }
  });
}
