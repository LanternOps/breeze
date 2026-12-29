import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';

const ORG_ID = '11111111-1111-1111-1111-111111111111';
const USER_ID = '11111111-1111-1111-1111-111111111112';

// Site-scope test fixtures. allowedSiteIds restricts the caller to SITE_ALLOWED.
const SITE_ALLOWED = '22222222-2222-2222-2222-222222222221';
const SITE_DENIED = '22222222-2222-2222-2222-222222222222';
const DEVICE_IN_SCOPE = '33333333-3333-3333-3333-333333333331';
const DEVICE_OUT_OF_SCOPE = '33333333-3333-3333-3333-333333333332';

// Mutable holder so individual tests can flip the caller's site restriction.
// The authMiddleware mock reads this when setting c.get('permissions').
let currentPermissions: { allowedSiteIds?: string[] } | undefined;

vi.mock('drizzle-orm', () => {
  const sql = (strings: TemplateStringsArray, ...values: unknown[]) => ({
    strings,
    values,
    as: (alias: string) => ({ strings, values, alias })
  });
  sql.raw = (raw: string) => ({ strings: [raw], values: [] });

  return {
    and: (...conditions: unknown[]) => ({ type: 'and', conditions }),
    eq: (left: unknown, right: unknown) => ({ type: 'eq', left, right }),
    gte: (left: unknown, right: unknown) => ({ type: 'gte', left, right }),
    lte: (left: unknown, right: unknown) => ({ type: 'lte', left, right }),
    lt: (left: unknown, right: unknown) => ({ type: 'lt', left, right }),
    ne: (left: unknown, right: unknown) => ({ type: 'ne', left, right }),
    inArray: (left: unknown, right: unknown[]) => ({ type: 'inArray', left, right }),
    isNull: (column: unknown) => ({ type: 'isNull', column }),
    or: (...conditions: unknown[]) => ({ type: 'or', conditions }),
    desc: (column: unknown) => ({ type: 'desc', column }),
    sql
  };
});

const isDeviceInMaintenanceMock = vi.hoisted(() => vi.fn());
vi.mock('../services/maintenanceService', () => ({
  isDeviceInMaintenance: isDeviceInMaintenanceMock
}));

vi.mock('../services/auditEvents', () => ({
  writeRouteAudit: vi.fn()
}));

vi.mock('../services/permissions', () => ({
  PERMISSIONS: {
    DEVICES_READ: { resource: 'devices', action: 'read' },
    ORGS_WRITE: { resource: 'orgs', action: 'write' }
  },
  // Faithful to the real implementation: unrestricted callers (no
  // allowedSiteIds) always pass; restricted callers pass only for listed sites.
  canAccessSite: (perms: any, siteId: string) =>
    !perms?.allowedSiteIds || perms.allowedSiteIds.includes(siteId)
}));

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', {
      scope: 'organization',
      orgId: ORG_ID,
      accessibleOrgIds: [ORG_ID],
      canAccessOrg: (id: string) => id === ORG_ID,
      orgCondition: () => undefined,
      user: { id: USER_ID, email: 'test@example.com', name: 'Test User' },
    });
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => async (_c: any, next: any) => next()),
  requireMfa: vi.fn(() => async (_c: any, next: any) => next()),
}));

vi.mock('../db', () => {
  const createChain = (result: unknown = []) => {
    const chain: Record<string, any> = {};
    const methods = [
      'from',
      'where',
      'leftJoin',
      'innerJoin',
      'groupBy',
      'orderBy',
      'limit',
      'offset',
      'values',
      'set',
      'returning'
    ];

    for (const method of methods) {
      chain[method] = vi.fn(() => chain);
    }

    chain.then = (onFulfilled?: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
      Promise.resolve(result).then(onFulfilled, onRejected);

    return chain;
  };

  return {
    db: {
      select: vi.fn(() => createChain([])),
      insert: vi.fn(() => createChain([])),
      update: vi.fn(() => createChain([])),
      delete: vi.fn(() => createChain([]))
    },
    runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
    withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
    withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  };
});

vi.mock('../db/schema', () => ({
  analyticsDashboards: {
    id: 'analyticsDashboards.id',
    orgId: 'analyticsDashboards.orgId',
    name: 'analyticsDashboards.name',
    description: 'analyticsDashboards.description',
    isDefault: 'analyticsDashboards.isDefault',
    isSystem: 'analyticsDashboards.isSystem',
    layout: 'analyticsDashboards.layout',
    createdBy: 'analyticsDashboards.createdBy',
    createdAt: 'analyticsDashboards.createdAt',
    updatedAt: 'analyticsDashboards.updatedAt'
  },
  dashboardWidgets: {
    id: 'dashboardWidgets.id',
    dashboardId: 'dashboardWidgets.dashboardId',
    widgetType: 'dashboardWidgets.widgetType',
    title: 'dashboardWidgets.title',
    dataSource: 'dashboardWidgets.dataSource',
    chartType: 'dashboardWidgets.chartType',
    visualization: 'dashboardWidgets.visualization',
    position: 'dashboardWidgets.position',
    refreshInterval: 'dashboardWidgets.refreshInterval',
    createdAt: 'dashboardWidgets.createdAt',
    updatedAt: 'dashboardWidgets.updatedAt'
  },
  capacityPredictions: {
    orgId: 'capacityPredictions.orgId',
    deviceId: 'capacityPredictions.deviceId',
    metricType: 'capacityPredictions.metricType',
    metricName: 'capacityPredictions.metricName',
    currentValue: 'capacityPredictions.currentValue',
    predictedValue: 'capacityPredictions.predictedValue',
    predictionDate: 'capacityPredictions.predictionDate',
    growthRate: 'capacityPredictions.growthRate'
  },
  capacityThresholds: {
    orgId: 'capacityThresholds.orgId',
    metricType: 'capacityThresholds.metricType',
    metricName: 'capacityThresholds.metricName',
    warningThreshold: 'capacityThresholds.warningThreshold',
    criticalThreshold: 'capacityThresholds.criticalThreshold'
  },
  deviceMetrics: {
    timestamp: 'deviceMetrics.timestamp',
    deviceId: 'deviceMetrics.deviceId',
    cpuPercent: 'deviceMetrics.cpuPercent',
    ramPercent: 'deviceMetrics.ramPercent',
    diskPercent: 'deviceMetrics.diskPercent',
    networkInBytes: 'deviceMetrics.networkInBytes',
    networkOutBytes: 'deviceMetrics.networkOutBytes',
    bandwidthInBps: 'deviceMetrics.bandwidthInBps',
    processCount: 'deviceMetrics.processCount'
  },
  metricRollups: {
    orgId: 'metricRollups.orgId',
    sourceTable: 'metricRollups.sourceTable',
    deviceId: 'metricRollups.deviceId',
    metricName: 'metricRollups.metricName',
    bucketStart: 'metricRollups.bucketStart',
    bucketSeconds: 'metricRollups.bucketSeconds',
    avgValue: 'metricRollups.avgValue',
    minValue: 'metricRollups.minValue',
    maxValue: 'metricRollups.maxValue',
    sampleCount: 'metricRollups.sampleCount'
  },
  metricAnomalies: {
    id: 'metricAnomalies.id',
    orgId: 'metricAnomalies.orgId',
    deviceId: 'metricAnomalies.deviceId',
    sourceTable: 'metricAnomalies.sourceTable',
    metricName: 'metricAnomalies.metricName',
    anomalyType: 'metricAnomalies.anomalyType',
    bucketSeconds: 'metricAnomalies.bucketSeconds',
    windowStart: 'metricAnomalies.windowStart',
    status: 'metricAnomalies.status',
    detectedAt: 'metricAnomalies.detectedAt'
  },
  metricAnomalyCandidates: {
    id: 'metricAnomalyCandidates.id',
    orgId: 'metricAnomalyCandidates.orgId',
    deviceId: 'metricAnomalyCandidates.deviceId',
    sourceTable: 'metricAnomalyCandidates.sourceTable',
    metricName: 'metricAnomalyCandidates.metricName',
    anomalyType: 'metricAnomalyCandidates.anomalyType',
    bucketSeconds: 'metricAnomalyCandidates.bucketSeconds',
    windowStart: 'metricAnomalyCandidates.windowStart',
    detectedAt: 'metricAnomalyCandidates.detectedAt',
    modelVersion: 'metricAnomalyCandidates.modelVersion'
  },
  mlFeedbackEvents: {
    orgId: 'mlFeedbackEvents.orgId',
    sourceType: 'mlFeedbackEvents.sourceType',
    sourceId: 'mlFeedbackEvents.sourceId',
    eventType: 'mlFeedbackEvents.eventType',
    occurredAt: 'mlFeedbackEvents.occurredAt'
  },
  metricAnomalyEpisodes: {
    id: 'metricAnomalyEpisodes.id',
    orgId: 'metricAnomalyEpisodes.orgId',
    deviceId: 'metricAnomalyEpisodes.deviceId',
    status: 'metricAnomalyEpisodes.status',
    closeReason: 'metricAnomalyEpisodes.closeReason',
    firstSeenAt: 'metricAnomalyEpisodes.firstSeenAt',
    resolvedAt: 'metricAnomalyEpisodes.resolvedAt',
    recurrenceCount: 'metricAnomalyEpisodes.recurrenceCount',
    linkedAlertId: 'metricAnomalyEpisodes.linkedAlertId'
  },
  devices: {
    id: 'devices.id',
    orgId: 'devices.orgId',
    siteId: 'devices.siteId',
    status: 'devices.status',
    enrolledAt: 'devices.enrolledAt',
    lastSeenAt: 'devices.lastSeenAt',
    osType: 'devices.osType',
    osVersion: 'devices.osVersion',
    isEphemeral: 'devices.isEphemeral'
  },
  deviceGroupMemberships: {
    deviceId: 'deviceGroupMemberships.deviceId',
    groupId: 'deviceGroupMemberships.groupId'
  },
  slaDefinitions: {
    id: 'slaDefinitions.id',
    orgId: 'slaDefinitions.orgId',
    name: 'slaDefinitions.name',
    uptimeTarget: 'slaDefinitions.uptimeTarget',
    updatedAt: 'slaDefinitions.updatedAt'
  },
  slaCompliance: {
    slaId: 'slaCompliance.slaId',
    orgId: 'slaCompliance.orgId',
    periodEnd: 'slaCompliance.periodEnd'
  }
}));

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', {
      scope: 'organization',
      orgId: '11111111-1111-1111-1111-111111111111',
      partnerId: null,
      user: { id: '11111111-1111-1111-1111-111111111112', email: 'test@example.com' },
      accessibleOrgIds: ['11111111-1111-1111-1111-111111111111'],
      canAccessOrg: (orgId: string) => orgId === '11111111-1111-1111-1111-111111111111',
      orgCondition: vi.fn((column: unknown) => ({ column, orgId: '11111111-1111-1111-1111-111111111111' }))
    });

    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => async (_c: any, next: any) => next()),
  requireMfa: vi.fn(() => async (_c: any, next: any) => next()),
}));

import { db } from '../db';
import { analyticsDashboards, dashboardWidgets } from '../db/schema';
import { authMiddleware } from '../middleware/auth';
import { analyticsRoutes, metricColumnMap } from './analytics';
import { withHostTimeZone } from '../testUtils/hostTimeZone';

function createChain(result: unknown = []) {
  const chain: Record<string, any> = {};
  const methods = [
    'from',
    'where',
    'leftJoin',
    'innerJoin',
    'groupBy',
    'orderBy',
    'limit',
    'offset',
    'values',
    'set',
    'returning'
  ];

  for (const method of methods) {
    chain[method] = vi.fn(() => chain);
  }

  chain.then = (onFulfilled?: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) =>
    Promise.resolve(result).then(onFulfilled, onRejected);

  return chain;
}

function mockSelectOnce(result: unknown) {
  return vi.mocked(db.select).mockImplementationOnce(() => createChain(result) as any);
}

function mockInsertOnce(result: unknown) {
  const chain = createChain(result);
  vi.mocked(db.insert).mockImplementationOnce(() => chain as any);
  return chain;
}

function mockUpdateOnce(result: unknown) {
  const chain = createChain(result);
  vi.mocked(db.update).mockImplementationOnce(() => chain as any);
  return chain;
}

function mockDeleteOnce(result: unknown) {
  const chain = createChain(result);
  vi.mocked(db.delete).mockImplementationOnce(() => chain as any);
  return chain;
}

describe('analytics routes', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();

    currentPermissions = undefined;

    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      c.set('auth', {
        scope: 'organization',
        orgId: ORG_ID,
        partnerId: null,
        user: { id: USER_ID, email: 'test@example.com' },
        accessibleOrgIds: [ORG_ID],
        canAccessOrg: (orgId: string) => orgId === ORG_ID,
        orgCondition: vi.fn((column: unknown) => ({ column, orgId: ORG_ID }))
      });
      c.set('permissions', currentPermissions);

      return next();
    });

    app = new Hono();
    app.route('/analytics', analyticsRoutes);
  });

  describe('POST /analytics/query', () => {
    it('should return metric series with requested aggregation', async () => {
      const res = await app.request('/analytics/query', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceIds: [ORG_ID],
          metricTypes: ['cpu_usage'],
          startTime: '2024-01-01T00:00:00Z',
          endTime: '2024-01-02T00:00:00Z',
          aggregation: 'p95',
          interval: 'hour'
        })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.query.aggregation).toBe('p95');
      expect(body.series).toHaveLength(1);
      expect(body.series[0].metricType).toBe('cpu_usage');
      expect(body.series[0].data).toEqual([]);
    });

    it('uses metric rollups for hourly averages when available', async () => {
      mockSelectOnce([
        { bucket: new Date('2026-06-18T12:00:00.000Z'), value: 42.5 },
      ]);

      const res = await app.request('/analytics/query', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceIds: [DEVICE_IN_SCOPE],
          metricTypes: ['cpu_usage'],
          startTime: '2026-06-18T00:00:00Z',
          endTime: '2026-06-19T00:00:00Z',
          aggregation: 'avg',
          interval: 'hour'
        })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.series[0].data).toEqual([
        { timestamp: '2026-06-18T12:00:00.000Z', value: 42.5 },
      ]);
      expect(vi.mocked(db.select)).toHaveBeenCalledTimes(1);
    });

    it('falls back to raw metrics when hourly rollups are empty', async () => {
      mockSelectOnce([]); // metric_rollups
      mockSelectOnce([
        { bucket: new Date('2026-06-18T12:00:00.000Z'), value: 37 },
      ]); // raw device_metrics

      const res = await app.request('/analytics/query', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceIds: [DEVICE_IN_SCOPE],
          metricTypes: ['cpu_usage'],
          startTime: '2026-06-18T00:00:00Z',
          endTime: '2026-06-19T00:00:00Z',
          aggregation: 'avg',
          interval: 'hour'
        })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.series[0].data).toEqual([
        { timestamp: '2026-06-18T12:00:00.000Z', value: 37 },
      ]);
      expect(vi.mocked(db.select)).toHaveBeenCalledTimes(2);
    });

    it.each(['America/Denver', 'Asia/Tokyo'] as const)(
      'reads raw device_metrics bucket text as UTC on a %s host',
      async (zone) => {
        await withHostTimeZone(zone, async () => {
          mockSelectOnce([]); // metric_rollups
          mockSelectOnce([{ bucket: '2026-06-18 12:00:00', value: 37 }]); // raw, offsetless text

          const res = await app.request('/analytics/query', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              deviceIds: [DEVICE_IN_SCOPE],
              metricTypes: ['cpu_usage'],
              startTime: '2026-06-18T00:00:00Z',
              endTime: '2026-06-19T00:00:00Z',
              aggregation: 'avg',
              interval: 'hour'
            })
          });

          expect(res.status).toBe(200);
          const body = await res.json();
          expect(body.series[0].data).toEqual([
            { timestamp: '2026-06-18T12:00:00.000Z', value: 37 },
          ]);
        });
      }
    );

    it('uses metric rollup sample counts for daily count aggregation', async () => {
      mockSelectOnce([
        { bucket: new Date('2026-06-18T00:00:00.000Z'), value: 15 },
      ]);

      const res = await app.request('/analytics/query', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceIds: [DEVICE_IN_SCOPE],
          metricTypes: ['memory_usage'],
          startTime: '2026-06-18T00:00:00Z',
          endTime: '2026-06-19T00:00:00Z',
          aggregation: 'count',
          interval: 'day'
        })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.series[0].data).toEqual([
        { timestamp: '2026-06-18T00:00:00.000Z', value: 15 },
      ]);
      expect(vi.mocked(db.select)).toHaveBeenCalledTimes(1);
    });

    it('does not bind the date_trunc unit as a parameter and groups by the same expression', async () => {
      const chain = createChain([]);
      vi.mocked(db.select).mockImplementationOnce(() => chain as any);

      const res = await app.request('/analytics/query', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceIds: [DEVICE_IN_SCOPE],
          metricTypes: ['cpu_usage'],
          startTime: '2026-06-18T00:00:00Z',
          endTime: '2026-06-18T01:00:00Z',
          aggregation: 'avg',
          interval: 'minute'
        })
      });

      expect(res.status).toBe(200);
      const selected = vi.mocked(db.select).mock.calls.at(-1)![0] as unknown as { bucket: { values: unknown[] } };
      // A bound "minute" param in SELECT and GROUP BY are distinct $n for Postgres -> 500.
      expect(selected.bucket.values).not.toContain('minute');
      expect(JSON.stringify(selected.bucket.values[0])).toContain("'minute'");
      expect(chain.groupBy).toHaveBeenCalledWith(selected.bucket);
      expect(chain.orderBy).toHaveBeenCalledWith(selected.bucket);
    });

    it('rejects an interval outside the date_trunc allowlist with 400', async () => {
      const res = await app.request('/analytics/query', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceIds: [DEVICE_IN_SCOPE],
          metricTypes: ['cpu_usage'],
          startTime: '2026-06-18T00:00:00Z',
          endTime: '2026-06-18T01:00:00Z',
          aggregation: 'avg',
          interval: "minute'); DROP TABLE devices;--"
        })
      });
      expect(res.status).toBe(400);
    });

    it('should validate required fields', async () => {
      const res = await app.request('/analytics/query', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceIds: [],
          metricTypes: ['cpu_usage'],
          startTime: '2024-01-01T00:00:00Z',
          endTime: '2024-01-02T00:00:00Z',
          aggregation: 'avg',
          interval: 'hour'
        })
      });

      expect(res.status).toBe(400);
    });
  });

  describe('GET /analytics/capacity', () => {
    it('should return stored predictions when available', async () => {
      mockSelectOnce([
        {
          metricName: 'disk_used_percent',
          currentValue: 72,
          predictedValue: 76,
          predictionDate: new Date('2026-02-01T00:00:00.000Z'),
          growthRate: 1.5
        }
      ]);
      mockSelectOnce([
        {
          warningThreshold: 80,
          criticalThreshold: 90
        }
      ]);

      const res = await app.request(
        `/analytics/capacity?deviceId=${ORG_ID}&metricType=disk`,
        { method: 'GET', headers: { Authorization: 'Bearer token' } }
      );

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.currentValue).toBe(72);
      expect(body.predictions).toHaveLength(1);
      expect(body.predictions[0].value).toBe(76);
      expect(body.thresholds).toEqual({ warning: 80, critical: 90 });
    });

    it('uses daily metric rollups before falling back to raw device metrics', async () => {
      mockSelectOnce([]); // stored predictions empty
      mockSelectOnce([
        { timestamp: new Date('2026-06-17T00:00:00.000Z'), value: 10 },
        { timestamp: new Date('2026-06-18T00:00:00.000Z'), value: 20 },
      ]); // metric_rollups aggregate

      const res = await app.request('/analytics/capacity?metricType=disk', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.currentValue).toBe(20);
      expect(body.predictions[0]).toMatchObject({
        timestamp: '2026-06-17T00:00:00.000Z',
        value: 10,
      });
      expect(vi.mocked(db.select)).toHaveBeenCalledTimes(2);
    });
    it.each(['America/Denver', 'Asia/Tokyo'] as const)(
      'anchors the forecast on raw daily bucket text read as UTC on a %s host',
      async (zone) => {
        await withHostTimeZone(zone, async () => {
          mockSelectOnce([]); // stored predictions empty
          mockSelectOnce([]); // metric_rollups empty
          mockSelectOnce([
            { timestamp: '2026-06-17 00:00:00', value: 10 },
            { timestamp: '2026-06-18 00:00:00', value: 20 },
          ]); // raw daily date_trunc, offsetless text

          const res = await app.request('/analytics/capacity?metricType=disk', {
            method: 'GET',
            headers: { Authorization: 'Bearer token' }
          });

          expect(res.status).toBe(200);
          const body = await res.json();
          expect(body.predictions[2].timestamp).toBe('2026-06-19T00:00:00.000Z');
          expect(body.predictions[15].timestamp).toBe('2026-07-02T00:00:00.000Z');
        });
      }
    );
  });

  describe('GET /analytics/anomalies/evaluation', () => {
    // This file's `drizzle-orm` mock (top of file) makes `sql` a plain tag
    // function returning `{ strings, values }` (the raw template pieces), not a
    // real drizzle SQL/queryChunks object. Interleave them back into one string.
    // Mocked schema columns are plain strings (e.g. 'metricAnomalyEpisodes.closeReason'),
    // so this asserts the semantic SQL text (which columns, which operators),
    // not exact DB identifier spelling.
    function sqlText(fragment: unknown): string {
      const { strings, values } = (fragment ?? {}) as { strings?: string[]; values?: unknown[] };
      if (!strings) return '';
      let out = strings[0] ?? '';
      (values ?? []).forEach((value, i) => {
        out += String(value) + (strings[i + 1] ?? '');
      });
      return out;
    }

    it('returns anomaly status rates and lifecycle feedback counts', async () => {
      mockSelectOnce([
        { status: 'open', count: 4 },
        { status: 'dismissed', count: 3 },
        { status: 'promoted', count: 2 },
        { status: 'resolved', count: 1 },
        { status: 'cleared', count: 5 },
      ]);
      mockSelectOnce([
        { eventType: 'anomaly.dismissed', count: 2 },
        { eventType: 'anomaly.promoted', count: 1 },
        { eventType: 'anomaly.resolved', count: 1 },
      ]);
      mockSelectOnce([
        { status: 'open', closeReason: null, count: 3 },
        { status: 'resolved', closeReason: 'cleared', count: 2 },
        { status: 'dismissed', closeReason: 'user', count: 1 },
      ]);
      mockSelectOnce([
        { total: 6, recurring: 2, labelEligibleClosed: 3, humanLabelled: 1, medianDurationSeconds: 900 },
      ]);

      const res = await app.request('/analytics/anomalies/evaluation?range=30d', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      // cleared is excluded from the human-label denominator (total) and rates,
      // but still reported as its own count.
      expect(body.total).toBe(10);
      expect(body.status).toEqual({ open: 4, dismissed: 3, promoted: 2, resolved: 1, cleared: 5 });
      expect(body.rates).toEqual({ dismissRate: 0.3, promoteRate: 0.2, resolveRate: 0.1 });
      expect(body.feedback).toEqual({ total: 4, dismissed: 2, promoted: 1, resolved: 1 });
      expect(body.window.range).toBe('30d');
      expect(body.orgId).toBe(ORG_ID);
      expect(body.episodes).toEqual({
        total: 6,
        byStatus: { open: 3, resolved: 2, dismissed: 1 },
        byCloseReason: { cleared: 2, expired_offline: 0, expired_no_data: 0, detection_off: 0, user: 1, snoozed: 0 },
        medianDurationSeconds: 900,
        recurrenceShare: 2 / 6,
        humanLabelledShare: 1 / 3,
      });
    });

    it('humanLabelledShare counts promoted episodes and excludes snoozed successors (second quorum A8)', async () => {
      mockSelectOnce([]);
      mockSelectOnce([]);
      mockSelectOnce([]);
      mockSelectOnce([{ total: 0, recurring: 0, labelEligibleClosed: 0, humanLabelled: 0, medianDurationSeconds: null }]);

      await app.request('/analytics/anomalies/evaluation?range=7d', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      const agg = vi.mocked(db.select).mock.calls[3]![0] as Record<string, unknown>;
      expect(sqlText(agg.labelEligibleClosed)).toContain(
        "status <> 'open' and metricAnomalyEpisodes.closeReason is distinct from 'snoozed'",
      );
      expect(sqlText(agg.humanLabelled)).toContain(
        "(metricAnomalyEpisodes.closeReason = 'user' or metricAnomalyEpisodes.linkedAlertId is not null)",
      );
      expect(sqlText(agg.humanLabelled)).toContain(
        "metricAnomalyEpisodes.closeReason is distinct from 'snoozed'",
      );
    });

    it('returns zero rates when no anomalies match', async () => {
      mockSelectOnce([]);
      mockSelectOnce([]);
      mockSelectOnce([]);
      mockSelectOnce([{ total: 0, recurring: 0, labelEligibleClosed: 0, humanLabelled: 0, medianDurationSeconds: null }]);

      const res = await app.request('/analytics/anomalies/evaluation?range=7d', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.total).toBe(0);
      expect(body.rates).toEqual({ dismissRate: 0, promoteRate: 0, resolveRate: 0 });
      expect(body.feedback.total).toBe(0);
      expect(body.episodes).toEqual({
        total: 0,
        byStatus: { open: 0, resolved: 0, dismissed: 0 },
        byCloseReason: { cleared: 0, expired_offline: 0, expired_no_data: 0, detection_off: 0, user: 0, snoozed: 0 },
        medianDurationSeconds: null,
        recurrenceShare: 0,
        humanLabelledShare: 0,
      });
    });

    it('includes v1 shadow comparison only when requested', async () => {
      mockSelectOnce([
        { status: 'open', count: 4 },
        { status: 'dismissed', count: 1 },
      ]);
      mockSelectOnce([
        { eventType: 'anomaly.dismissed', count: 1 },
      ]);
      mockSelectOnce([]); // episode group rows
      mockSelectOnce([{ total: 0, recurring: 0, labelEligibleClosed: 0, humanLabelled: 0, medianDurationSeconds: null }]); // episode agg
      mockSelectOnce([{ totalCandidates: 6 }]);
      mockSelectOnce([{ overlapWithV0: 3 }]);
      mockSelectOnce([
        { eventType: 'anomaly.dismissed', count: 2 },
        { eventType: 'anomaly.promoted', count: 1 },
      ]);

      const res = await app.request('/analytics/anomalies/evaluation?range=30d&includeV1=true', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.total).toBe(5);
      expect(body.v1Shadow).toMatchObject({
        modelVersion: 'metric-anomaly-v1-seasonal-robust',
        totalCandidates: 6,
        overlapWithV0: 3,
        v1Only: 3,
        v0Only: 2,
        labeledOutcomes: { total: 3, dismissed: 2, promoted: 1, resolved: 0 },
      });
      expect(body.v1Shadow.rates.overlapRate).toBe(0.5);
      expect(body.v1Shadow.rates.v0OnlyRate).toBe(0.4);
      expect(vi.mocked(db.select)).toHaveBeenCalledTimes(7);
    });

    it('omits v1 shadow and issues no candidate queries by default', async () => {
      mockSelectOnce([
        { status: 'open', count: 4 },
        { status: 'dismissed', count: 1 },
      ]);
      mockSelectOnce([
        { eventType: 'anomaly.dismissed', count: 1 },
      ]);
      mockSelectOnce([]); // episode group rows
      mockSelectOnce([{ total: 0, recurring: 0, labelEligibleClosed: 0, humanLabelled: 0, medianDurationSeconds: null }]); // episode agg

      const res = await app.request('/analytics/anomalies/evaluation?range=30d', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.total).toBe(5);
      expect(body.v1Shadow).toBeUndefined();
      // Only the status + feedback + episode selects run — the 3 candidate queries must stay dark.
      expect(vi.mocked(db.select)).toHaveBeenCalledTimes(4);
    });

    it('reports an all-zero v1 shadow block when there are no candidates', async () => {
      mockSelectOnce([
        { status: 'open', count: 2 },
      ]);
      mockSelectOnce([]);
      mockSelectOnce([]); // episode group rows
      mockSelectOnce([{ total: 0, recurring: 0, labelEligibleClosed: 0, humanLabelled: 0, medianDurationSeconds: null }]); // episode agg
      mockSelectOnce([{ totalCandidates: 0 }]);
      mockSelectOnce([{ overlapWithV0: 0 }]);
      mockSelectOnce([]);

      const res = await app.request('/analytics/anomalies/evaluation?range=30d&includeV1=true', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.total).toBe(2);
      expect(body.v1Shadow).toMatchObject({
        totalCandidates: 0,
        overlapWithV0: 0,
        v1Only: 0,
        v0Only: 2,
        labeledOutcomes: { total: 0, dismissed: 0, promoted: 0, resolved: 0 },
      });
      // With no candidates but live v0 anomalies, every v0 row is v0-only.
      expect(body.v1Shadow.rates.v0OnlyRate).toBe(1);
      expect(body.v1Shadow.rates.overlapRate).toBe(0);
      expect(body.v1Shadow.rates.v1OnlyRate).toBe(0);
    });
  });

  describe('GET /analytics/executive-summary', () => {
    it('should return summary data for the requested period', async () => {
      mockSelectOnce([
        { status: 'online', count: 2 },
        { status: 'offline', count: 1 }
      ]);
      mockSelectOnce([
        { week: '2026-02-01T00:00:00.000Z', count: 3 }
      ]);

      const res = await app.request('/analytics/executive-summary?periodType=monthly', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.periodType).toBe('monthly');
      expect(body.data.devices).toEqual({ total: 3, online: 2, offline: 1, pending: 0, byStatus: { online: 2, offline: 1 } });
      expect(body.data.highlights).toEqual([]);
    });

    it('returns 500 (not a zeroed 200) when the query fails (issue #1608)', async () => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.mocked(db.select).mockImplementationOnce(() => {
        throw new Error('too many clients already');
      });

      const res = await app.request('/analytics/executive-summary?periodType=monthly', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(500);
      const body = await res.json();
      expect(body).toEqual({ error: 'Failed to load executive summary' });
      // The old behavior returned a fully-zeroed success body; assert we no longer do.
      expect(body.data).toBeUndefined();
      errSpy.mockRestore();
    });
  });

  describe('GET /analytics/os-distribution', () => {
    it('returns the OS distribution on success', async () => {
      mockSelectOnce([
        { osType: 'Windows', osVersion: '11', count: 4 },
        { osType: 'Linux', osVersion: 'Ubuntu 24.04', count: 1 }
      ]);

      const res = await app.request('/analytics/os-distribution', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual([
        { name: 'Windows 11', value: 4, osType: 'Windows', osVersion: '11' },
        { name: 'Linux Ubuntu 24.04', value: 1, osType: 'Linux', osVersion: 'Ubuntu 24.04' }
      ]);
    });

    it('gives the version as stored, blanks included, while the name is trimmed', async () => {
      mockSelectOnce([{ osType: 'linux', osVersion: '', count: 2 }]);

      const res = await app.request('/analytics/os-distribution', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(await res.json()).toEqual([{ name: 'linux', value: 2, osType: 'linux', osVersion: '' }]);
    });

    it('returns 500 (not an empty 200) when the query fails (issue #1608)', async () => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.mocked(db.select).mockImplementationOnce(() => {
        throw new Error('query timeout');
      });

      const res = await app.request('/analytics/os-distribution', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: 'Failed to load OS distribution' });
      errSpy.mockRestore();
    });
  });

  describe('dashboards and widgets', () => {
    it('should create a dashboard, attach widgets, and fetch with joined widgets', async () => {
      const dashboardRow = {
        id: 'dashboard-1',
        orgId: ORG_ID,
        name: 'Ops Overview',
        description: 'Ops dashboard',
        isDefault: false,
        isSystem: false,
        layout: { columns: 2 },
        createdBy: USER_ID,
        createdAt: new Date('2026-02-01T00:00:00.000Z'),
        updatedAt: new Date('2026-02-01T00:00:00.000Z')
      };

      const createDashboardInsert = mockInsertOnce([dashboardRow]);

      const createRes = await app.request('/analytics/dashboards', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Ops Overview',
          description: 'Ops dashboard',
          layout: { columns: 2 }
        })
      });

      expect(createRes.status).toBe(201);
      const created = await createRes.json();
      expect(created.orgId).toBe(ORG_ID);
      expect(created.widgetIds).toEqual([]);
      expect(db.insert).toHaveBeenCalledWith(analyticsDashboards);
      expect(createDashboardInsert.values).toHaveBeenCalledWith(
        expect.objectContaining({
          orgId: ORG_ID,
          name: 'Ops Overview',
          description: 'Ops dashboard',
          createdBy: USER_ID
        })
      );

      mockSelectOnce([dashboardRow]);
      const createWidgetInsert = mockInsertOnce([
        {
          id: 'widget-1',
          dashboardId: 'dashboard-1',
          widgetType: 'chart',
          title: 'CPU Avg',
          dataSource: { metric: 'cpu_usage' },
          chartType: null,
          visualization: {},
          position: { x: 0, y: 0, w: 4, h: 3 },
          refreshInterval: null,
          createdAt: new Date('2026-02-01T00:00:00.000Z'),
          updatedAt: new Date('2026-02-01T00:00:00.000Z')
        }
      ]);
      mockUpdateOnce([]);

      const widgetRes = await app.request('/analytics/dashboards/dashboard-1/widgets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'CPU Avg',
          type: 'chart',
          config: { metric: 'cpu_usage' },
          layout: { x: 0, y: 0, w: 4, h: 3 }
        })
      });

      expect(widgetRes.status).toBe(201);
      const widget = await widgetRes.json();
      expect(widget.dashboardId).toBe('dashboard-1');
      expect(widget.name).toBe('CPU Avg');
      expect(widget.type).toBe('chart');
      expect(widget.config).toEqual({ metric: 'cpu_usage' });
      expect(createWidgetInsert.values).toHaveBeenCalledWith(
        expect.objectContaining({
          dashboardId: 'dashboard-1',
          title: 'CPU Avg',
          widgetType: 'chart',
          dataSource: { metric: 'cpu_usage' },
          position: { x: 0, y: 0, w: 4, h: 3 }
        })
      );

      mockSelectOnce([
        {
          dashboardId: 'dashboard-1',
          orgId: ORG_ID,
          name: 'Ops Overview',
          description: 'Ops dashboard',
          isDefault: false,
          isSystem: false,
          layout: { columns: 2 },
          createdBy: USER_ID,
          createdAt: new Date('2026-02-01T00:00:00.000Z'),
          updatedAt: new Date('2026-02-01T00:00:00.000Z'),
          widgetId: 'widget-1',
          widgetDashboardId: 'dashboard-1',
          widgetType: 'chart',
          widgetTitle: 'CPU Avg',
          widgetDataSource: { metric: 'cpu_usage' },
          widgetChartType: null,
          widgetVisualization: {},
          widgetPosition: { x: 0, y: 0, w: 4, h: 3 },
          widgetRefreshInterval: null,
          widgetCreatedAt: new Date('2026-02-01T00:00:00.000Z'),
          widgetUpdatedAt: new Date('2026-02-01T00:00:00.000Z')
        }
      ]);

      const getRes = await app.request('/analytics/dashboards/dashboard-1', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(getRes.status).toBe(200);
      const dashboard = await getRes.json();
      expect(dashboard.widgetIds).toEqual(['widget-1']);
      expect(dashboard.widgets).toHaveLength(1);
      expect(dashboard.widgets[0].name).toBe('CPU Avg');
    });

    it('should list dashboards with pagination and widget IDs', async () => {
      mockSelectOnce([{ count: 1 }]);
      mockSelectOnce([
        {
          id: 'dashboard-1',
          orgId: ORG_ID,
          name: 'Security Overview',
          description: 'Security dashboard',
          isDefault: false,
          isSystem: false,
          layout: {},
          createdBy: USER_ID,
          createdAt: new Date('2026-02-01T00:00:00.000Z'),
          updatedAt: new Date('2026-02-01T00:00:00.000Z')
        }
      ]);
      mockSelectOnce([{ id: 'widget-1', dashboardId: 'dashboard-1' }]);

      const res = await app.request('/analytics/dashboards?page=1&limit=5', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.pagination).toEqual({ page: 1, limit: 5, total: 1 });
      expect(body.data[0].id).toBe('dashboard-1');
      expect(body.data[0].widgetIds).toEqual(['widget-1']);
    });

    it('should update and delete widgets through dashboard lookup', async () => {
      mockSelectOnce([
        {
          id: 'widget-1',
          dashboardId: 'dashboard-1',
          title: 'CPU Avg',
          orgId: ORG_ID
        }
      ]);
      const widgetUpdate = mockUpdateOnce([
        {
          id: 'widget-1',
          dashboardId: 'dashboard-1',
          widgetType: 'chart',
          title: 'CPU P95',
          dataSource: { metric: 'cpu_p95' },
          chartType: null,
          visualization: {},
          position: { x: 1, y: 0 },
          refreshInterval: null,
          createdAt: new Date('2026-02-01T00:00:00.000Z'),
          updatedAt: new Date('2026-02-02T00:00:00.000Z')
        }
      ]);

      const patchRes = await app.request('/analytics/widgets/widget-1', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'CPU P95',
          config: { metric: 'cpu_p95' },
          layout: { x: 1, y: 0 }
        })
      });

      expect(patchRes.status).toBe(200);
      const patchedWidget = await patchRes.json();
      expect(patchedWidget.name).toBe('CPU P95');
      expect(patchedWidget.config).toEqual({ metric: 'cpu_p95' });
      expect(widgetUpdate.set).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'CPU P95',
          dataSource: { metric: 'cpu_p95' },
          position: { x: 1, y: 0 }
        })
      );

      mockSelectOnce([
        {
          id: 'widget-1',
          dashboardId: 'dashboard-1',
          title: 'CPU P95',
          orgId: ORG_ID
        }
      ]);
      mockDeleteOnce([]);
      mockUpdateOnce([]);

      const deleteRes = await app.request('/analytics/widgets/widget-1', {
        method: 'DELETE',
        headers: { Authorization: 'Bearer token' }
      });

      expect(deleteRes.status).toBe(200);
      const deleteBody = await deleteRes.json();
      expect(deleteBody).toEqual({ success: true });
      expect(db.delete).toHaveBeenCalledWith(dashboardWidgets);
    });
  });

  describe('SLA definitions', () => {
    it('should create and list SLA definitions', async () => {
      const createdSla = {
        id: 'sla-1',
        orgId: ORG_ID,
        name: 'Availability',
        description: 'Uptime SLA',
        uptimeTarget: 99.5,
        measurementWindow: 'weekly',
        enabled: true,
        createdAt: new Date('2026-02-01T00:00:00.000Z'),
        updatedAt: new Date('2026-02-01T00:00:00.000Z')
      };

      mockInsertOnce([createdSla]);

      const createRes = await app.request('/analytics/sla', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: 'Availability',
          description: 'Uptime SLA',
          uptimeTarget: 99.5,
          measurementWindow: 'weekly',
          targetType: 'organization'
        })
      });

      expect(createRes.status).toBe(201);
      const created = await createRes.json();
      expect(created.id).toBe('sla-1');

      mockSelectOnce([{ count: 1 }]);
      mockSelectOnce([createdSla]);

      const listRes = await app.request('/analytics/sla?page=1&limit=10', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(listRes.status).toBe(200);
      const listBody = await listRes.json();
      expect(listBody.data[0].id).toBe('sla-1');
      expect(listBody.pagination.total).toBe(1);
    });

    describe('GET /analytics/sla/:id/compliance (definition-aware, #9371)', () => {
      const SITE_A = '44444444-4444-4444-4444-444444444441';
      const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000);
      const online = (id: string, seen = hoursAgo(1)) => ({ id, status: 'online', lastSeenAt: seen });
      const offline = (id: string) => ({ id, status: 'offline', lastSeenAt: hoursAgo(1) });
      const getCompliance = () =>
        app.request('/analytics/sla/sla-1/compliance', {
          method: 'GET',
          headers: { Authorization: 'Bearer token' }
        });

      beforeEach(() => {
        isDeviceInMaintenanceMock.mockReset();
        isDeviceInMaintenanceMock.mockResolvedValue({ active: false });
      });
      afterEach(() => {
        vi.useRealTimers();
      });

      it('returns uptimeTarget, meetsTarget and an honest empty history', async () => {
        mockSelectOnce([{ id: 'sla-1', orgId: ORG_ID, name: 'Uptime', uptimeTarget: 40, measurementWindow: 'monthly' }]);
        mockSelectOnce([online('d1'), offline('d2')]);

        const res = await getCompliance();

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.slaId).toBe('sla-1');
        expect(body.history).toEqual([]);
        expect(body.liveUptime).toBe(50);
        expect(body.uptimeTarget).toBe(40);
        expect(body.meetsTarget).toBe(true);
      });

      it('scopes a site-targeted definition to its sites and flags a missed target', async () => {
        mockSelectOnce([{
          id: 'sla-1', orgId: ORG_ID, name: 'Site SLA', uptimeTarget: 99,
          measurementWindow: 'monthly', targetType: 'site', targetIds: [SITE_A]
        }]);
        const deviceChain = createChain([online('d1'), offline('d2')]);
        vi.mocked(db.select).mockImplementationOnce(() => deviceChain as any);

        const res = await getCompliance();

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.liveUptime).toBe(50);
        expect(body.meetsTarget).toBe(false);
        const where = JSON.stringify(deviceChain.where.mock.calls[0][0]);
        expect(where).toContain('devices.siteId');
        expect(where).toContain(SITE_A);
      });

      it('excludeWeekends widens the window by the weekend days it skips', async () => {
        // Wed 2026-10-21. Weekly window = 7 days; skipping weekends reaches back to Mon 10-12.
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date('2026-10-21T12:00:00Z'));
        const eightDaysAgo = new Date('2026-10-13T12:00:00Z'); // inside only the weekday-adjusted window
        const sla = { id: 'sla-1', orgId: ORG_ID, name: 'W', uptimeTarget: 90, measurementWindow: 'weekly' };

        mockSelectOnce([{ ...sla, excludeWeekends: false }]);
        mockSelectOnce([online('d1', eightDaysAgo)]);
        expect((await (await getCompliance()).json()).liveUptime).toBe(0);

        mockSelectOnce([{ ...sla, excludeWeekends: true }]);
        mockSelectOnce([online('d1', eightDaysAgo)]);
        const body = await (await getCompliance()).json();
        expect(body.liveUptime).toBe(100);
        expect(body.exclusions.weekends).toBe(true);
      });

      it('excludeMaintenanceWindows drops devices currently in a window from the denominator', async () => {
        mockSelectOnce([{
          id: 'sla-1', orgId: ORG_ID, name: 'M', uptimeTarget: 90,
          measurementWindow: 'monthly', excludeMaintenanceWindows: true
        }]);
        mockSelectOnce([online('d1'), offline('d2')]);
        isDeviceInMaintenanceMock.mockImplementation(async (id: string) => ({ active: id === 'd2', source: 'config_policy' }));

        const body = await (await getCompliance()).json();
        expect(body.liveUptime).toBe(100);
        expect(body.exclusions.maintenanceWindows).toBe('applied');
        expect(body.exclusions.excludedDevices).toBe(1);
      });

      it('does not exclude a device that is only in a standalone window (#15483)', async () => {
        mockSelectOnce([
          { id: 'sla-1', orgId: ORG_ID, name: 'Uptime', uptimeTarget: 40, measurementWindow: 'monthly', excludeMaintenanceWindows: true }
        ]);
        mockSelectOnce([online('d1'), offline('d2'), offline('d3')]);
        isDeviceInMaintenanceMock.mockImplementation(async (id: string) => (
          id === 'd1' ? { active: false, source: 'none' } : { active: true, source: id === 'd2' ? 'standalone' : 'config_policy' }
        ));

        const body = await (await getCompliance()).json();
        expect(body.exclusions).toMatchObject({ maintenanceWindows: 'applied', excludedDevices: 1 });
        expect(body.liveUptime).toBe(50); // d1 online of d1 + d2
      });

      it('checks every device against one group-check scan for the request, and a fresh one per request', async () => {
        const definition = {
          id: 'sla-1', orgId: ORG_ID, name: 'M', uptimeTarget: 90,
          measurementWindow: 'monthly', excludeMaintenanceWindows: true
        };
        const devices = Array.from({ length: 23 }, (_, i) => online(`d${i}`));
        mockSelectOnce([definition]);
        mockSelectOnce(devices);
        await getCompliance();
        mockSelectOnce([definition]);
        mockSelectOnce(devices.slice(0, 2));
        await getCompliance();

        const calls = isDeviceInMaintenanceMock.mock.calls as Array<[string, { scan?: unknown }?]>;
        expect(calls.map(([id]) => id)).toEqual([...devices, ...devices.slice(0, 2)].map((d) => d.id));
        const first = calls[0]![1]?.scan;
        expect(first).toEqual({ rows: expect.any(Map), notFound: expect.any(Set), pending: expect.any(Map), admitted: expect.any(Map) });
        expect(calls.slice(0, 23).every(([, opts]) => opts?.scan === first)).toBe(true);
        const second = calls[23]![1]?.scan;
        expect(second).toEqual({ rows: expect.any(Map), notFound: expect.any(Set), pending: expect.any(Map), admitted: expect.any(Map) });
        expect(second).not.toBe(first);
        expect(calls[24]![1]?.scan).toBe(second);
      });

      it('reports maintenance exclusion as unavailable when the lookup throws', async () => {
        mockSelectOnce([{
          id: 'sla-1', orgId: ORG_ID, name: 'M', uptimeTarget: 90,
          measurementWindow: 'monthly', excludeMaintenanceWindows: true
        }]);
        mockSelectOnce([online('d1'), offline('d2')]);
        isDeviceInMaintenanceMock.mockRejectedValue(new Error('boom'));

        const res = await getCompliance();
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.liveUptime).toBe(50);
        expect(body.exclusions.maintenanceWindows).toBe('unavailable');
        expect(body.exclusions.excludedDevices).toBe(0);
      });

      it('denies a group-targeted definition to a site-narrowed caller', async () => {
        currentPermissions = { allowedSiteIds: [SITE_A] };
        mockSelectOnce([{
          id: 'sla-1', orgId: ORG_ID, name: 'G', uptimeTarget: 90,
          measurementWindow: 'monthly', targetType: 'group', targetIds: ['g-1']
        }]);
        const res = await getCompliance();
        expect(res.status).toBe(403);
        currentPermissions = undefined;
      });

      it('a scoped definition with no targets measures nothing', async () => {
        mockSelectOnce([{
          id: 'sla-1', orgId: ORG_ID, name: 'E', uptimeTarget: 90,
          measurementWindow: 'monthly', targetType: 'site', targetIds: []
        }]);
        mockSelectOnce([]);
        const body = await (await getCompliance()).json();
        expect(body.liveUptime).toBeNull();
        expect(body.meetsTarget).toBeNull();
      });
    });
  });

  // #9648: a partner caller with a client selected in the switcher sends
  // `?orgId=`. Every fleet aggregate on the Analytics page must narrow to it
  // (never widen past the token's reach), matching /alerts/summary and
  // /policies/compliance/stats.
  describe('selected org scope (#9648)', () => {
    const ORG_A = '44444444-4444-4444-4444-444444444441';
    const ORG_B = '44444444-4444-4444-4444-444444444442';
    const ORG_FOREIGN = '44444444-4444-4444-4444-444444444449';
    const whereOf = (callIndex: number) =>
      JSON.stringify(
        (vi.mocked(db.select).mock.results[callIndex]!.value as any).where.mock.calls[0]?.[0]
      );
    const selectedOrg = (orgId: string, column: string) =>
      JSON.stringify({ type: 'eq', left: column, right: orgId });

    beforeEach(() => {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          scope: 'partner',
          orgId: null,
          partnerId: '55555555-5555-5555-5555-555555555555',
          user: { id: USER_ID, email: 'test@example.com' },
          accessibleOrgIds: [ORG_A, ORG_B],
          canAccessOrg: (orgId: string) => orgId === ORG_A || orgId === ORG_B,
          orgCondition: vi.fn((column: unknown) => ({ type: 'inArray', left: column, right: [ORG_A, ORG_B] }))
        });
        c.set('permissions', currentPermissions);
        return next();
      });
    });

    const tokenReach = (column: string) =>
      JSON.stringify({ type: 'inArray', left: column, right: [ORG_A, ORG_B] });

    it('narrows the executive summary to the selected org without dropping the token reach', async () => {
      mockSelectOnce([{ status: 'online', count: 1 }]);
      mockSelectOnce([]);

      const res = await app.request(`/analytics/executive-summary?orgId=${ORG_A}`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      expect(db.select).toHaveBeenCalledTimes(2);
      for (const index of [0, 1]) {
        expect(whereOf(index)).toContain(selectedOrg(ORG_A, 'devices.orgId'));
        // The selection is ANDed onto the token condition, never substituted
        // for it — that is what keeps it from ever widening.
        expect(whereOf(index)).toContain(tokenReach('devices.orgId'));
      }
    });

    it('lets a system caller narrow to any org', async () => {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          scope: 'system',
          orgId: null,
          partnerId: null,
          user: { id: USER_ID, email: 'test@example.com' },
          accessibleOrgIds: null,
          canAccessOrg: () => true,
          orgCondition: vi.fn(() => undefined)
        });
        c.set('permissions', undefined);
        return next();
      });
      mockSelectOnce([{ osType: 'windows', osVersion: '11', count: 1 }]);

      const res = await app.request(`/analytics/os-distribution?orgId=${ORG_FOREIGN}`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      expect(whereOf(0)).toContain(selectedOrg(ORG_FOREIGN, 'devices.orgId'));
    });

    describe('site-restricted partner caller with a selected org', () => {
      const ORG_A_DEVICES = [
        { id: DEVICE_IN_SCOPE, siteId: SITE_ALLOWED },
        { id: DEVICE_OUT_OF_SCOPE, siteId: SITE_DENIED }
      ];

      it('resolves the site allowlist in the selected org and denies an out-of-site device', async () => {
        currentPermissions = { allowedSiteIds: [SITE_ALLOWED] };
        mockSelectOnce(ORG_A_DEVICES); // site device resolution

        const res = await app.request(
          `/analytics/capacity?metricType=disk&orgId=${ORG_A}&deviceId=${DEVICE_OUT_OF_SCOPE}`,
          { method: 'GET', headers: { Authorization: 'Bearer token' } }
        );

        expect(res.status).toBe(403);
        expect(whereOf(0)).toContain(selectedOrg(ORG_A, 'devices.orgId'));
      });

      it('constrains the fleet rollups to the in-site devices', async () => {
        currentPermissions = { allowedSiteIds: [SITE_ALLOWED] };
        mockSelectOnce(ORG_A_DEVICES); // site device resolution
        mockSelectOnce([]); // no stored predictions
        mockSelectOnce([{ timestamp: new Date('2026-06-18T00:00:00.000Z'), value: 20 }]); // rollups

        const res = await app.request(`/analytics/capacity?metricType=disk&orgId=${ORG_A}`, {
          method: 'GET',
          headers: { Authorization: 'Bearer token' }
        });

        expect(res.status).toBe(200);
        expect(whereOf(2)).toContain(
          JSON.stringify({ type: 'inArray', left: 'metricRollups.deviceId', right: [DEVICE_IN_SCOPE] })
        );
        expect(whereOf(2)).toContain(selectedOrg(ORG_A, 'metricRollups.orgId'));
      });
    });

    it('narrows the OS distribution to the selected org', async () => {
      mockSelectOnce([{ osType: 'windows', osVersion: '11', count: 1 }]);

      const res = await app.request(`/analytics/os-distribution?orgId=${ORG_A}`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      expect(whereOf(0)).toContain(selectedOrg(ORG_A, 'devices.orgId'));
    });

    it('narrows capacity predictions, thresholds and rollups to the selected org', async () => {
      mockSelectOnce([
        {
          metricName: 'disk_used_percent',
          currentValue: 50,
          predictedValue: 55,
          predictionDate: new Date('2026-02-01T00:00:00.000Z'),
          growthRate: 1
        }
      ]);
      mockSelectOnce([{ warningThreshold: 80, criticalThreshold: 90 }]);

      const stored = await app.request(`/analytics/capacity?metricType=disk&orgId=${ORG_A}`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });
      expect(stored.status).toBe(200);
      expect(whereOf(0)).toContain(selectedOrg(ORG_A, 'capacityPredictions.orgId'));
      expect(whereOf(1)).toContain(selectedOrg(ORG_A, 'capacityThresholds.orgId'));

      vi.mocked(db.select).mockClear();
      mockSelectOnce([]); // no stored predictions
      mockSelectOnce([{ timestamp: new Date('2026-06-18T00:00:00.000Z'), value: 20 }]); // rollups

      const live = await app.request(`/analytics/capacity?metricType=disk&orgId=${ORG_A}`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });
      expect(live.status).toBe(200);
      // metricsStore takes resolved org ids (#14216): the selection intersected
      // with the token's reach, so only the selected org, and never the rest.
      expect(whereOf(1)).toContain(selectedOrg(ORG_A, 'metricRollups.orgId'));
      expect(whereOf(1)).not.toContain(tokenReach('metricRollups.orgId'));

      vi.mocked(db.select).mockClear();
      mockSelectOnce([]); // no stored predictions
      mockSelectOnce([]); // no rollups
      mockSelectOnce([]); // raw device_metrics fallback

      const raw = await app.request(`/analytics/capacity?metricType=disk&orgId=${ORG_A}`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });
      expect(raw.status).toBe(200);
      expect(whereOf(2)).toContain(selectedOrg(ORG_A, 'devices.orgId'));
    });

    it('keeps the whole accessible book when no org is selected', async () => {
      mockSelectOnce([{ osType: 'windows', osVersion: '11', count: 1 }]);

      const res = await app.request('/analytics/os-distribution', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      expect(whereOf(0)).toContain(JSON.stringify({ type: 'inArray', left: 'devices.orgId', right: [ORG_A, ORG_B] }));
      expect(whereOf(0)).not.toContain('"type":"eq","left":"devices.orgId"');
    });

    it.each([
      ['/analytics/executive-summary'],
      ['/analytics/os-distribution'],
      ['/analytics/capacity?metricType=disk']
    ])('denies an org outside the caller\'s reach on %s without querying', async (path) => {
      const sep = path.includes('?') ? '&' : '?';
      const res = await app.request(`${path}${sep}orgId=${ORG_FOREIGN}`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'Access to this organization denied' });
      expect(db.select).not.toHaveBeenCalled();
    });

    it('rejects a malformed orgId with 400', async () => {
      const res = await app.request('/analytics/os-distribution?orgId=not-a-uuid', {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(400);
      expect(db.select).not.toHaveBeenCalled();
    });
  });

  // #9649: the page's "Custom range" sends startDate/endDate and no range.
  describe('GET /analytics/capacity custom range (#9649)', () => {
    const whereOf = (callIndex: number) =>
      (vi.mocked(db.select).mock.results[callIndex]!.value as any).where.mock.calls[0]?.[0];

    it('bounds the rollup query by startDate/endDate (end date inclusive)', async () => {
      mockSelectOnce([]); // no stored predictions
      mockSelectOnce([{ timestamp: new Date('2026-01-10T00:00:00.000Z'), value: 20 }]);

      const res = await app.request(
        '/analytics/capacity?metricType=disk&startDate=2026-01-01&endDate=2026-01-31',
        { method: 'GET', headers: { Authorization: 'Bearer token' } }
      );

      expect(res.status).toBe(200);
      const conditions = whereOf(1).conditions as unknown[];
      expect(conditions).toContainEqual({
        type: 'gte',
        left: 'metricRollups.bucketStart',
        right: new Date('2026-01-01T00:00:00.000Z')
      });
      expect(conditions).toContainEqual({
        type: 'lt',
        left: 'metricRollups.bucketStart',
        right: new Date('2026-02-01T00:00:00.000Z')
      });
    });

    it('bounds the raw device-metrics fallback the same way', async () => {
      mockSelectOnce([]); // no stored predictions
      mockSelectOnce([]); // no rollups
      mockSelectOnce([]); // raw fallback

      const res = await app.request(
        '/analytics/capacity?metricType=disk&startDate=2026-01-01&endDate=2026-01-31',
        { method: 'GET', headers: { Authorization: 'Bearer token' } }
      );

      expect(res.status).toBe(200);
      const conditions = whereOf(2).conditions as unknown[];
      expect(conditions).toContainEqual({
        type: 'gte',
        left: 'deviceMetrics.timestamp',
        right: new Date('2026-01-01T00:00:00.000Z')
      });
      expect(conditions).toContainEqual({
        type: 'lt',
        left: 'deviceMetrics.timestamp',
        right: new Date('2026-02-01T00:00:00.000Z')
      });
    });

    it('does not bound stored (forward-looking) predictions by the history window', async () => {
      mockSelectOnce([
        {
          metricName: 'disk_used_percent',
          currentValue: 50,
          predictedValue: 55,
          predictionDate: new Date('2026-12-01T00:00:00.000Z'),
          growthRate: 1
        }
      ]);
      mockSelectOnce([]); // thresholds

      const res = await app.request(
        '/analytics/capacity?metricType=disk&startDate=2026-01-01&endDate=2026-01-31',
        { method: 'GET', headers: { Authorization: 'Bearer token' } }
      );

      expect(res.status).toBe(200);
      expect((await res.json()).predictions).toHaveLength(1);
      expect(JSON.stringify(whereOf(0))).not.toContain('capacityPredictions.predictionDate');
    });

    it.each([
      ['an end before the start', 'startDate=2026-02-01&endDate=2026-01-01'],
      ['only a start date', 'startDate=2026-01-01'],
      ['an unparseable date', 'startDate=yesterday&endDate=2026-01-31'],
      ['a span over a year', 'startDate=2024-01-01&endDate=2026-01-31']
    ])('rejects %s with 400 instead of silently using 30 days', async (_label, qs) => {
      const res = await app.request(`/analytics/capacity?metricType=disk&${qs}`, {
        method: 'GET',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(400);
      expect(db.select).not.toHaveBeenCalled();
    });
  });

  describe('site-scope authorization', () => {
    // Org devices used to resolve the site allowlist into device IDs.
    const ORG_DEVICE_ROWS = [
      { id: DEVICE_IN_SCOPE, siteId: SITE_ALLOWED },
      { id: DEVICE_OUT_OF_SCOPE, siteId: SITE_DENIED }
    ];

    describe('GET /analytics/capacity', () => {
      it('returns 403 when a site-restricted caller drills into an out-of-scope deviceId', async () => {
        currentPermissions = { allowedSiteIds: [SITE_ALLOWED] };
        // Device-resolution select runs first when restricted.
        mockSelectOnce(ORG_DEVICE_ROWS);

        const res = await app.request(
          `/analytics/capacity?deviceId=${DEVICE_OUT_OF_SCOPE}&metricType=disk`,
          { method: 'GET', headers: { Authorization: 'Bearer token' } }
        );

        expect(res.status).toBe(403);
        const body = await res.json();
        expect(body.error).toBe('Device not found or access denied');
      });

      it('allows a site-restricted caller to drill into an in-scope deviceId', async () => {
        currentPermissions = { allowedSiteIds: [SITE_ALLOWED] };
        mockSelectOnce(ORG_DEVICE_ROWS); // device resolution
        mockSelectOnce([
          {
            metricName: 'disk_used_percent',
            currentValue: 50,
            predictedValue: 55,
            predictionDate: new Date('2026-02-01T00:00:00.000Z'),
            growthRate: 1
          }
        ]); // predictions
        mockSelectOnce([{ warningThreshold: 80, criticalThreshold: 90 }]); // thresholds

        const res = await app.request(
          `/analytics/capacity?deviceId=${DEVICE_IN_SCOPE}&metricType=disk`,
          { method: 'GET', headers: { Authorization: 'Bearer token' } }
        );

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.currentValue).toBe(50);
      });

      it('leaves the org-wide capacity aggregate (no deviceId) unchanged for a restricted caller', async () => {
        currentPermissions = { allowedSiteIds: [SITE_ALLOWED] };
        mockSelectOnce(ORG_DEVICE_ROWS); // device resolution
        mockSelectOnce([]); // predictions empty -> fall through to live metrics
        mockSelectOnce([]); // metric_rollups aggregate empty
        mockSelectOnce([]); // live device_metrics aggregate

        const res = await app.request('/analytics/capacity?metricType=disk', {
          method: 'GET',
          headers: { Authorization: 'Bearer token' }
        });

        expect(res.status).toBe(200);
        const body = await res.json();
        // Aggregate still returns a forecast envelope (no 403, not narrowed away).
        expect(Array.isArray(body.predictions)).toBe(true);
      });

      it('does not narrow capacity for an unrestricted caller (no extra resolution query)', async () => {
        currentPermissions = undefined; // unrestricted
        mockSelectOnce([
          {
            metricName: 'disk_used_percent',
            currentValue: 72,
            predictedValue: 76,
            predictionDate: new Date('2026-02-01T00:00:00.000Z'),
            growthRate: 1.5
          }
        ]); // predictions (first select — no resolution select)
        mockSelectOnce([{ warningThreshold: 80, criticalThreshold: 90 }]);

        const res = await app.request(
          `/analytics/capacity?deviceId=${DEVICE_OUT_OF_SCOPE}&metricType=disk`,
          { method: 'GET', headers: { Authorization: 'Bearer token' } }
        );

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.currentValue).toBe(72);
      });
    });

    describe('GET /analytics/anomalies/evaluation', () => {
      it('returns 403 when a site-restricted caller drills into an out-of-scope deviceId', async () => {
        currentPermissions = { allowedSiteIds: [SITE_ALLOWED] };
        mockSelectOnce(ORG_DEVICE_ROWS); // device resolution

        const res = await app.request(
          `/analytics/anomalies/evaluation?deviceId=${DEVICE_OUT_OF_SCOPE}`,
          { method: 'GET', headers: { Authorization: 'Bearer token' } }
        );

        expect(res.status).toBe(403);
        const body = await res.json();
        expect(body.error).toBe('Device not found or access denied');
      });

      it('narrows org-wide anomaly evaluation to in-scope devices for a site-restricted caller', async () => {
        currentPermissions = { allowedSiteIds: [SITE_ALLOWED] };
        mockSelectOnce(ORG_DEVICE_ROWS); // device resolution
        mockSelectOnce([
          { status: 'open', count: 1 },
          { status: 'dismissed', count: 1 },
        ]); // anomaly status counts
        mockSelectOnce([
          { eventType: 'anomaly.dismissed', count: 1 },
        ]); // feedback counts
        mockSelectOnce([]); // episode group rows
        mockSelectOnce([{ total: 0, recurring: 0, labelEligibleClosed: 0, humanLabelled: 0, medianDurationSeconds: null }]); // episode agg

        const res = await app.request('/analytics/anomalies/evaluation?range=90d', {
          method: 'GET',
          headers: { Authorization: 'Bearer token' }
        });

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.total).toBe(2);
        expect(body.status.dismissed).toBe(1);
        expect(body.rates.dismissRate).toBe(0.5);
        expect(body.feedback.dismissed).toBe(1);
        expect(vi.mocked(db.select)).toHaveBeenCalledTimes(5);
      });

      it('short-circuits anomaly evaluation when a site-restricted caller has no in-scope devices', async () => {
        currentPermissions = { allowedSiteIds: [SITE_ALLOWED] };
        mockSelectOnce([{ id: DEVICE_OUT_OF_SCOPE, siteId: SITE_DENIED }]); // device resolution

        const res = await app.request('/analytics/anomalies/evaluation', {
          method: 'GET',
          headers: { Authorization: 'Bearer token' }
        });

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.total).toBe(0);
        expect(body.status).toEqual({ open: 0, dismissed: 0, promoted: 0, resolved: 0, cleared: 0 });
        expect(body.episodes).toEqual({
          total: 0,
          byStatus: { open: 0, resolved: 0, dismissed: 0 },
          byCloseReason: { cleared: 0, expired_offline: 0, expired_no_data: 0, detection_off: 0, user: 0, snoozed: 0 },
          medianDurationSeconds: null,
          recurrenceShare: 0,
          humanLabelledShare: 0,
        });
        expect(vi.mocked(db.select)).toHaveBeenCalledTimes(1);
      });
    });

    describe('POST /analytics/query (timeseries)', () => {
      it('returns 403 when any requested deviceId is out of the site allowlist', async () => {
        currentPermissions = { allowedSiteIds: [SITE_ALLOWED] };
        mockSelectOnce(ORG_DEVICE_ROWS); // device resolution

        const res = await app.request('/analytics/query', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            deviceIds: [DEVICE_IN_SCOPE, DEVICE_OUT_OF_SCOPE],
            metricTypes: ['cpu_usage'],
            startTime: '2024-01-01T00:00:00Z',
            endTime: '2024-01-02T00:00:00Z',
            aggregation: 'avg',
            interval: 'hour'
          })
        });

        expect(res.status).toBe(403);
        const body = await res.json();
        expect(body.error).toBe('Access to one or more device sites denied');
      });

      it('allows a site-restricted caller when all requested deviceIds are in scope', async () => {
        currentPermissions = { allowedSiteIds: [SITE_ALLOWED] };
        mockSelectOnce(ORG_DEVICE_ROWS); // device resolution
        mockSelectOnce([]); // metric_rollups
        mockSelectOnce([]); // raw metric series query

        const res = await app.request('/analytics/query', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            deviceIds: [DEVICE_IN_SCOPE],
            metricTypes: ['cpu_usage'],
            startTime: '2024-01-01T00:00:00Z',
            endTime: '2024-01-02T00:00:00Z',
            aggregation: 'avg',
            interval: 'hour'
          })
        });

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.series).toHaveLength(1);
      });

      it('does not narrow timeseries for an unrestricted caller', async () => {
        currentPermissions = undefined; // unrestricted — no resolution query
        mockSelectOnce([]); // metric_rollups query is the first select
        mockSelectOnce([]); // raw metric series query

        const res = await app.request('/analytics/query', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            deviceIds: [DEVICE_OUT_OF_SCOPE],
            metricTypes: ['cpu_usage'],
            startTime: '2024-01-01T00:00:00Z',
            endTime: '2024-01-02T00:00:00Z',
            aggregation: 'avg',
            interval: 'hour'
          })
        });

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.series).toHaveLength(1);
      });
    });

    describe('SLA site scoping (audit §1.1 / §4)', () => {
      const ORG_WIDE = { id: 'sla-org', orgId: ORG_ID, name: 'Org SLA', targetType: 'organization', targetIds: null };
      const SITE_IN = { id: 'sla-in', orgId: ORG_ID, name: 'In', targetType: 'site', targetIds: [SITE_ALLOWED] };
      const SITE_OUT = { id: 'sla-out', orgId: ORG_ID, name: 'Out', targetType: 'site', targetIds: [SITE_DENIED] };
      const DEVICE_OUT = { id: 'sla-dev', orgId: ORG_ID, name: 'Dev', targetType: 'device', targetIds: [DEVICE_OUT_OF_SCOPE] };

      it('GET /analytics/sla hides definitions targeting sites/devices outside the caller scope', async () => {
        currentPermissions = { allowedSiteIds: [SITE_ALLOWED] };
        mockSelectOnce([ORG_WIDE, SITE_IN, SITE_OUT, DEVICE_OUT]); // definitions
        mockSelectOnce(ORG_DEVICE_ROWS); // device resolution (device-targeted def present)

        const res = await app.request('/analytics/sla?page=1&limit=10', {
          method: 'GET',
          headers: { Authorization: 'Bearer token' }
        });

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.data.map((d: any) => d.id)).toEqual(['sla-org', 'sla-in']);
        expect(body.pagination.total).toBe(2);
        expect(JSON.stringify(body)).not.toContain(SITE_DENIED);
      });

      it('GET /analytics/sla is unchanged for an unrestricted caller', async () => {
        currentPermissions = undefined;
        mockSelectOnce([{ count: 4 }]);
        mockSelectOnce([ORG_WIDE, SITE_IN, SITE_OUT, DEVICE_OUT]);

        const res = await app.request('/analytics/sla?page=1&limit=10', {
          method: 'GET',
          headers: { Authorization: 'Bearer token' }
        });

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.data).toHaveLength(4);
        expect(body.pagination.total).toBe(4);
      });

      it('GET /analytics/sla paginates the FILTERED set — page 2 holds the next visible rows', async () => {
        // The narrowed branch paginates in memory after filtering. Asserting
        // only `total` would pass even if the slice were taken from the
        // unfiltered list, so page 2's contents are the real control.
        currentPermissions = { allowedSiteIds: [SITE_ALLOWED] };
        const visible = Array.from({ length: 5 }, (_, i) => ({
          id: `sla-in-${i}`, orgId: ORG_ID, name: `In ${i}`, targetType: 'site', targetIds: [SITE_ALLOWED],
        }));
        // Interleave out-of-scope rows so an unfiltered slice would differ.
        const interleaved = visible.flatMap((row, i) => [
          { id: `sla-out-${i}`, orgId: ORG_ID, name: `Out ${i}`, targetType: 'site', targetIds: [SITE_DENIED] },
          row,
        ]);
        mockSelectOnce(interleaved); // definitions (no device-targeted row -> no resolution query)

        const res = await app.request('/analytics/sla?page=2&limit=2', {
          method: 'GET',
          headers: { Authorization: 'Bearer token' }
        });

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.data.map((d: any) => d.id)).toEqual(['sla-in-2', 'sla-in-3']);
        expect(body.pagination).toEqual({ page: 2, limit: 2, total: 5 });
        expect(JSON.stringify(body)).not.toContain(SITE_DENIED);
      });

      it('GET /analytics/sla denies a device-targeted definition when the resolved device set is empty', async () => {
        // The `[]` (resolved to nothing) arm of the null-vs-[] pair. The `null`
        // arm — a narrowed caller with no orgId — is covered directly in
        // services/slaSiteScope.test.ts, which this route now shares.
        currentPermissions = { allowedSiteIds: [SITE_ALLOWED] };
        mockSelectOnce([DEVICE_OUT]); // definitions
        mockSelectOnce([]); // device resolution resolves nothing

        const res = await app.request('/analytics/sla?page=1&limit=10', {
          method: 'GET',
          headers: { Authorization: 'Bearer token' }
        });

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.data).toEqual([]);
        expect(JSON.stringify(body)).not.toContain(DEVICE_OUT_OF_SCOPE);
      });

      it('GET /analytics/sla/:id/compliance denies an out-of-scope definition', async () => {
        currentPermissions = { allowedSiteIds: [SITE_ALLOWED] };
        mockSelectOnce([SITE_OUT]); // the definition

        const res = await app.request('/analytics/sla/sla-out/compliance', {
          method: 'GET',
          headers: { Authorization: 'Bearer token' }
        });

        expect(res.status).toBe(403);
        expect((await res.json()).error).toBe('Access denied');
      });

      it('GET /analytics/sla/:id/compliance still serves an in-scope definition', async () => {
        currentPermissions = { allowedSiteIds: [SITE_ALLOWED] };
        mockSelectOnce([SITE_IN]); // the definition
        mockSelectOnce([]); // target devices

        const res = await app.request('/analytics/sla/sla-in/compliance', {
          method: 'GET',
          headers: { Authorization: 'Bearer token' }
        });

        expect(res.status).toBe(200);
        expect((await res.json()).slaId).toBe('sla-in');
      });
    });

    describe('POST /analytics/sla: new targets follow the caller site access', () => {
      const createSla = (target: { targetType?: string; targetIds?: string[]; orgId?: string }) =>
        app.request('/analytics/sla', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Availability', uptimeTarget: 99, ...target })
        });

      describe('caller limited to one site', () => {
        beforeEach(() => {
          currentPermissions = { allowedSiteIds: [SITE_ALLOWED] };
        });

        it.each([
          { label: 'own site', target: { targetType: 'site', targetIds: [SITE_ALLOWED] }, selects: 0 },
          { label: 'own device', target: { targetType: 'device', targetIds: [DEVICE_IN_SCOPE] }, selects: 1 },
          { label: 'organization-wide', target: { targetType: 'organization' }, selects: 0 },
          { label: 'no target type (organization-wide default)', target: {}, selects: 0 }
        ])('creates the definition: $label', async ({ target, selects }) => {
          if (selects > 0) mockSelectOnce(ORG_DEVICE_ROWS); // device resolution
          const insert = mockInsertOnce([{ id: 'sla-new', orgId: ORG_ID, name: 'Availability' }]);

          const res = await createSla(target);

          expect(res.status).toBe(201);
          expect(insert.values).toHaveBeenCalledWith(
            expect.objectContaining({ orgId: ORG_ID, targetType: 'organization', ...target })
          );
          expect(vi.mocked(db.select)).toHaveBeenCalledTimes(selects);
        });

        it.each([
          { label: 'other site', target: { targetType: 'site', targetIds: [SITE_DENIED] }, selects: 0 },
          { label: 'own and other site', target: { targetType: 'site', targetIds: [SITE_ALLOWED, SITE_DENIED] }, selects: 0 },
          { label: 'site type without ids', target: { targetType: 'site' }, selects: 0 },
          { label: 'site type with an empty id list', target: { targetType: 'site', targetIds: [] }, selects: 0 },
          { label: 'other device', target: { targetType: 'device', targetIds: [DEVICE_OUT_OF_SCOPE] }, selects: 1 },
          { label: 'device type without ids', target: { targetType: 'device' }, selects: 1 },
          { label: 'own and other device', target: { targetType: 'device', targetIds: [DEVICE_IN_SCOPE, DEVICE_OUT_OF_SCOPE] }, selects: 1 }
        ])('answers 403 and inserts nothing: $label', async ({ target, selects }) => {
          if (selects > 0) mockSelectOnce(ORG_DEVICE_ROWS); // device resolution

          const res = await createSla(target);

          expect(res.status).toBe(403);
          expect(await res.json()).toEqual({ error: 'Access denied' });
          expect(vi.mocked(db.insert)).not.toHaveBeenCalled();
          expect(vi.mocked(db.select)).toHaveBeenCalledTimes(selects);
        });

        it('resolves devices in the requested organization for a partner caller', async () => {
          vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
            c.set('auth', {
              scope: 'partner',
              orgId: null,
              partnerId: 'partner-1',
              user: { id: USER_ID, email: 'test@example.com' },
              accessibleOrgIds: [ORG_ID],
              canAccessOrg: (id: string) => id === ORG_ID,
              orgCondition: vi.fn()
            });
            c.set('permissions', currentPermissions);
            return next();
          });
          mockSelectOnce(ORG_DEVICE_ROWS); // device resolution
          mockInsertOnce([{ id: 'sla-new', orgId: ORG_ID, name: 'Availability' }]);

          const res = await createSla({ orgId: ORG_ID, targetType: 'device', targetIds: [DEVICE_IN_SCOPE] });

          expect(res.status).toBe(201);
          const where = (vi.mocked(db.select).mock.results[0]!.value as any).where.mock.calls[0]?.[0];
          expect(where.conditions).toContainEqual({ type: 'eq', left: 'devices.orgId', right: ORG_ID });
        });
      });

      it('keeps a caller with an empty site list to organization-wide targets', async () => {
        currentPermissions = { allowedSiteIds: [] };

        const siteRes = await createSla({ targetType: 'site', targetIds: [SITE_ALLOWED] });
        expect(siteRes.status).toBe(403);
        expect(vi.mocked(db.insert)).not.toHaveBeenCalled();

        mockInsertOnce([{ id: 'sla-new', orgId: ORG_ID, name: 'Availability' }]);
        const orgRes = await createSla({ targetType: 'organization' });
        expect(orgRes.status).toBe(201);
      });

      it.each([
        { label: 'limited to one site', permissions: { allowedSiteIds: [SITE_ALLOWED] } },
        { label: 'without a site limit', permissions: undefined }
      ])('does not accept a group target from a caller $label', async ({ permissions }) => {
        // `group` is not a target type this route creates, so the body schema
        // answers before the handler runs.
        currentPermissions = permissions;

        const res = await createSla({ targetType: 'group', targetIds: [SITE_ALLOWED] });

        expect(res.status).toBe(400);
        expect(vi.mocked(db.insert)).not.toHaveBeenCalled();
      });

      it.each([
        { label: 'any site', target: { targetType: 'site', targetIds: [SITE_ALLOWED, SITE_DENIED] } },
        { label: 'site type without ids', target: { targetType: 'site' } },
        { label: 'any device', target: { targetType: 'device', targetIds: [DEVICE_OUT_OF_SCOPE] } },
        { label: 'organization-wide', target: { targetType: 'organization' } }
      ])('creates the definition without a lookup for a caller without a site limit: $label', async ({ target }) => {
        currentPermissions = {};
        const insert = mockInsertOnce([{ id: 'sla-new', orgId: ORG_ID, name: 'Availability' }]);

        const res = await createSla(target);

        expect(res.status).toBe(201);
        expect(insert.values).toHaveBeenCalledWith(expect.objectContaining({ orgId: ORG_ID, ...target }));
        expect(vi.mocked(db.select)).not.toHaveBeenCalled();
      });
    });

    describe('device aggregates (executive summary, OS distribution)', () => {
      const SITE_PREDICATE = JSON.stringify({
        type: 'inArray',
        left: 'devices.siteId',
        right: [SITE_ALLOWED]
      });
      const whereOf = (callIndex: number) =>
        JSON.stringify(
          (vi.mocked(db.select).mock.results[callIndex]!.value as any).where.mock.calls[0]?.[0]
        );

      it('narrows the status counts and the enrollment trend to the caller\'s sites', async () => {
        currentPermissions = { allowedSiteIds: [SITE_ALLOWED] };
        mockSelectOnce([{ status: 'online', count: 1 }]);
        mockSelectOnce([{ week: '2026-02-01T00:00:00.000Z', count: 1 }]);

        const res = await app.request('/analytics/executive-summary', {
          method: 'GET',
          headers: { Authorization: 'Bearer token' }
        });

        expect(res.status).toBe(200);
        expect((await res.json()).data.devices).toEqual({ total: 1, online: 1, offline: 0, pending: 0, byStatus: { online: 1 } });
        expect(db.select).toHaveBeenCalledTimes(2);
        expect(whereOf(0)).toContain(SITE_PREDICATE);
        expect(whereOf(1)).toContain(SITE_PREDICATE);
        // Enrollment history still counts devices that were later
        // decommissioned; only the site (and org) narrowing is added.
        expect(whereOf(1)).not.toContain('decommissioned');
      });

      it('narrows the OS distribution to the caller\'s sites', async () => {
        currentPermissions = { allowedSiteIds: [SITE_ALLOWED] };
        mockSelectOnce([{ osType: 'windows', osVersion: '11', count: 1 }]);

        const res = await app.request('/analytics/os-distribution', {
          method: 'GET',
          headers: { Authorization: 'Bearer token' }
        });

        expect(res.status).toBe(200);
        expect(await res.json()).toEqual([{ name: 'windows 11', value: 1, osType: 'windows', osVersion: '11' }]);
        expect(db.select).toHaveBeenCalledTimes(1);
        expect(whereOf(0)).toContain(SITE_PREDICATE);
      });

      it.each([
        ['an empty site list', []],
        ['a malformed (null) site list', null]
      ])('returns zeroed aggregates without querying for %s', async (_label, allowedSiteIds) => {
        currentPermissions = { allowedSiteIds } as unknown as { allowedSiteIds?: string[] };

        const summary = await app.request('/analytics/executive-summary?periodType=weekly', {
          method: 'GET',
          headers: { Authorization: 'Bearer token' }
        });
        expect(summary.status).toBe(200);
        expect((await summary.json()).data).toEqual({
          periodType: 'weekly',
          devices: { total: 0, online: 0, offline: 0, pending: 0, byStatus: {} },
          totalDevices: 0,
          onlineDevices: 0,
          offlineDevices: 0,
          pendingDevices: 0,
          trendData: [],
          trendLabel: 'Weekly enrollments',
          highlights: [],
          metrics: []
        });

        const os = await app.request('/analytics/os-distribution', {
          method: 'GET',
          headers: { Authorization: 'Bearer token' }
        });
        expect(os.status).toBe(200);
        expect(await os.json()).toEqual([]);

        expect(db.select).not.toHaveBeenCalled();
      });

      it('adds no site predicate for an unrestricted caller', async () => {
        currentPermissions = undefined;
        mockSelectOnce([{ status: 'online', count: 2 }]);
        mockSelectOnce([]);
        mockSelectOnce([{ osType: 'linux', osVersion: 'Ubuntu', count: 2 }]);

        const summary = await app.request('/analytics/executive-summary', {
          method: 'GET',
          headers: { Authorization: 'Bearer token' }
        });
        expect(summary.status).toBe(200);
        expect((await summary.json()).data.totalDevices).toBe(2);

        const os = await app.request('/analytics/os-distribution', {
          method: 'GET',
          headers: { Authorization: 'Bearer token' }
        });
        expect(os.status).toBe(200);
        expect(await os.json()).toEqual([{ name: 'linux Ubuntu', value: 2, osType: 'linux', osVersion: 'Ubuntu' }]);

        expect(db.select).toHaveBeenCalledTimes(3);
        for (const index of [0, 1, 2]) {
          expect(whereOf(index)).not.toContain('devices.siteId');
        }
      });
    });
  });
});

// Issue #6832: the web report QueryBuilder metric picker
// (apps/web/src/components/analytics/QueryBuilder.tsx `metricNamesByType`)
// must never offer a metric name with no `metricColumnMap` entry here —
// selecting one silently returns a series with no data (see the `warning`
// branch in the `/analytics/query` handler above).
//
// `apps/web` must not import `@breeze/api` (apps/web/src/lib/
// packageIdValidation.ts), so this test can't import QueryBuilder.tsx's
// metric list directly either. Rather than hand-duplicating that list as a
// literal here (which would go stale silently — a future edit to
// QueryBuilder.tsx's `metricNamesByType` with no matching edit to this file
// would leave this test green), it reads QueryBuilder.tsx's source text and
// extracts the `value: '...'` entries itself, so the check stays live
// against whatever the picker actually offers.
describe('QueryBuilder metric picker vs metricColumnMap (#6832)', () => {
  it('every metric the web picker offers has a metricColumnMap entry', async () => {
    const { readFileSync } = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const queryBuilderPath = fileURLToPath(
      new URL('../../../web/src/components/analytics/QueryBuilder.tsx', import.meta.url)
    );
    const source = readFileSync(queryBuilderPath, 'utf8');

    const metricNamesByTypeMatch = source.match(
      /const metricNamesByType[^=]*=\s*{([\s\S]*?)\n};/
    );
    expect(metricNamesByTypeMatch, 'metricNamesByType block not found in QueryBuilder.tsx — update the extraction regex').toBeTruthy();
    const metricNamesByTypeBlock = metricNamesByTypeMatch?.[1] ?? '';

    const offeredMetrics = Array.from(
      metricNamesByTypeBlock.matchAll(/value:\s*'([^']+)'/g)
    ).map((m) => m[1] ?? '');
    // Sanity check the extraction itself found something — an empty result
    // would make the assertion below vacuously pass.
    expect(offeredMetrics.length).toBeGreaterThan(0);

    const missing = offeredMetrics.filter((metric) => !(metric in metricColumnMap));
    expect(missing).toEqual([]);
  });
});
