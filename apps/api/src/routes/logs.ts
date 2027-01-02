import { Hono } from 'hono';
import { zValidator } from '../lib/validation';
import { z } from 'zod';
import { and, desc, eq, sql, type SQL } from 'drizzle-orm';

import { db } from '../db';
import { devices, logCorrelations, logCorrelationRules } from '../db/schema';
import { enqueueAdHocPatternCorrelationDetection, getLogCorrelationDetectionJob } from '../jobs/logCorrelation';
import { authMiddleware, requireMfa, requirePermission, requireScope } from '../middleware/auth';
import { PERMISSIONS } from '../services/permissions';
import {
  createSavedLogSearchQuery,
  deleteSavedLogSearchQuery,
  detectPatternCorrelation,
  getSavedLogSearchQueryById,
  getLogAggregation,
  getLogTrends,
  getSavedLogSearchQuery,
  listSavedLogSearchQueries,
  mergeSavedLogSearchFilters,
  resolveSavedTimeRange,
  resolveSingleOrgId,
  runCorrelationRules,
  searchFleetLogs,
  type LogSearchInput,
  updateSavedSearchRunStats,
} from '../services/logSearch';
import {
  captureLogReadAuthority,
  correlationResultWithinCurrentDeviceCeiling,
  currentLogReadSiteCeiling,
  intersectLogReadSiteCeilings,
  isLogReadAuthorityCurrent,
  LogReadAuthorityDeniedError,
  resolveCurrentLogReadDeviceIds,
  revalidateLogReadAuthority,
} from '../services/logReadAuthority';
import { canReadSensitiveEventLogCategory, SensitiveEventLogAccessError } from '../services/eventLogSensitivity';

const levelSchema = z.enum(['info', 'warning', 'error', 'critical']);
const categorySchema = z.enum(['security', 'hardware', 'application', 'system']);

const timeRangeSchema = z.object({
  start: z.string().min(1),
  end: z.string().min(1),
});

const logSearchFieldsSchema = z.object({
  query: z.string().min(1).max(500).optional(),
  timeRange: timeRangeSchema.optional(),
  level: z.array(levelSchema).max(4).optional(),
  category: z.array(categorySchema).max(4).optional(),
  source: z.string().max(255).optional(),
  deviceIds: z.array(z.string().guid()).max(500).optional(),
  siteIds: z.array(z.string().guid()).max(500).optional(),
  limit: z.number().int().min(1).max(1000).optional(),
  offset: z.number().int().min(0).optional(),
  cursor: z.string().max(1024).optional(),
  countMode: z.enum(['exact', 'estimated', 'none']).optional(),
  sortBy: z.enum(['timestamp', 'level', 'device']).optional(),
  sortOrder: z.enum(['asc', 'desc']).optional(),
  savedQueryId: z.string().guid().optional(),
});

/** "The last N hours", up to a year. */
const lastHoursSchema = z.number().int().min(1).max(8_760);
const oneTimeChoice = (filters: { lastHours?: unknown; timeRange?: unknown }) =>
  filters.lastHours === undefined || filters.timeRange === undefined;
const ONE_TIME_CHOICE_ERROR = { message: 'Use either lastHours or timeRange', path: ['lastHours'] };

const logSearchSchema = logSearchFieldsSchema.extend({
  orgId: z.string().guid().optional(),
  lastHours: lastHoursSchema.optional(),
  // A saved search holds its fields under `filters`. Here they stand at the top
  // level, and a range left in there must not be dropped in silence.
  filters: z.unknown().refine(
    (value) => typeof value !== 'object' || value === null || !('lastHours' in value),
    { message: 'Send lastHours at the top level, not inside filters' },
  ).optional(),
}).refine(oneTimeChoice, ONE_TIME_CHOICE_ERROR);

const aggregationQuerySchema = z.object({
  orgId: z.string().guid().optional(),
  start: z.string().optional(),
  end: z.string().optional(),
  bucket: z.enum(['hour', 'day']).optional(),
  groupBy: z.enum(['level', 'category', 'source', 'device']).optional(),
  level: z.string().optional(),
  category: z.string().optional(),
  source: z.string().optional(),
  deviceIds: z.string().optional(),
  siteIds: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(5000).optional(),
});

const trendsQuerySchema = z.object({
  orgId: z.string().guid().optional(),
  start: z.string().optional(),
  end: z.string().optional(),
  minLevel: levelSchema.optional(),
  source: z.string().optional(),
  deviceIds: z.string().optional(),
  siteIds: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

const correlationDetectSchema = z.object({
  orgId: z.string().guid().optional(),
  ruleIds: z.array(z.string().guid()).max(200).optional(),
  pattern: z.string().min(1).max(1000).optional(),
  isRegex: z.boolean().optional(),
  timeWindow: z.number().int().min(30).max(86_400).optional(),
  minDevices: z.number().int().min(1).max(200).optional(),
  minOccurrences: z.number().int().min(1).max(50_000).optional(),
});

const correlationListQuerySchema = z.object({
  orgId: z.string().guid().optional(),
  status: z.enum(['active', 'resolved', 'ignored']).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

const savedSearchCreateSchema = z.object({
  orgId: z.string().guid().optional(),
  name: z.string().min(1).max(200),
  description: z.string().max(2000).optional(),
  isShared: z.boolean().optional(),
  filters: logSearchFieldsSchema.omit({ savedQueryId: true, cursor: true }).extend({
    // Without an end the search runs up to the moment it is used.
    timeRange: timeRangeSchema.partial({ end: true }).optional(),
    lastHours: lastHoursSchema.optional(),
  }).refine(oneTimeChoice, ONE_TIME_CHOICE_ERROR),
});

const ALLOWED_LEVELS = new Set(levelSchema.options);
const ALLOWED_CATEGORIES = new Set(categorySchema.options);
const uuidParser = z.string().guid();

function parseCsv<T extends string>(value: string | undefined, parser?: (item: string) => T): T[] | undefined {
  if (!value) return undefined;
  const items = value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (items.length === 0) return undefined;
  return parser ? items.map(parser) : (items as T[]);
}

function parseLevelCsv(value: string | undefined): Array<'info' | 'warning' | 'error' | 'critical'> | undefined {
  const items = parseCsv(value);
  if (!items) return undefined;

  for (const item of items) {
    if (!ALLOWED_LEVELS.has(item as 'info' | 'warning' | 'error' | 'critical')) {
      throw new Error(`Invalid level value: ${item}`);
    }
  }

  return items as Array<'info' | 'warning' | 'error' | 'critical'>;
}

function parseCategoryCsv(value: string | undefined): Array<'security' | 'hardware' | 'application' | 'system'> | undefined {
  const items = parseCsv(value);
  if (!items) return undefined;

  for (const item of items) {
    if (!ALLOWED_CATEGORIES.has(item as 'security' | 'hardware' | 'application' | 'system')) {
      throw new Error(`Invalid category value: ${item}`);
    }
  }

  return items as Array<'security' | 'hardware' | 'application' | 'system'>;
}

function parseUuidCsv(value: string | undefined): string[] | undefined {
  const items = parseCsv(value);
  if (!items) return undefined;

  for (const item of items) {
    const parsed = uuidParser.safeParse(item);
    if (!parsed.success) {
      throw new Error(`Invalid UUID value: ${item}`);
    }
  }

  return items;
}

function mapCorrelationJobState(state: string): 'queued' | 'running' | 'completed' | 'failed' {
  if (state === 'completed') return 'completed';
  if (state === 'failed') return 'failed';
  if (state === 'active') return 'running';
  return 'queued';
}

function sanitizeSavedQueryScope<T extends { filters: LogSearchInput }>(
  query: T,
  allowedDeviceIds: string[] | null,
  allowedSiteIds: string[] | undefined,
): T {
  if (allowedDeviceIds === null && allowedSiteIds === undefined) return query;
  const allowedDevices = new Set(allowedDeviceIds ?? []);
  const allowedSites = new Set(allowedSiteIds ?? []);
  return {
    ...query,
    filters: {
      ...query.filters,
      deviceIds: query.filters.deviceIds?.filter((id) => allowedDevices.has(id)),
      siteIds: query.filters.siteIds?.filter((id) => allowedSites.has(id)),
      allowedDeviceIds: undefined,
    },
  };
}

export const logsRoutes = new Hono();
const requireLogRead = requirePermission(PERMISSIONS.DEVICES_READ.resource, PERMISSIONS.DEVICES_READ.action);
const requireLogWrite = requirePermission(PERMISSIONS.DEVICES_WRITE.resource, PERMISSIONS.DEVICES_WRITE.action);
const requireLogExecute = requirePermission(PERMISSIONS.DEVICES_EXECUTE.resource, PERMISSIONS.DEVICES_EXECUTE.action);

logsRoutes.use('*', authMiddleware);

logsRoutes.post(
  '/search',
  requireScope('organization', 'partner', 'system'),
  requireLogRead,
  zValidator('json', logSearchSchema),
  async (c) => {
    const auth = c.get('auth');
    const payload = c.req.valid('json');
    const { orgId, savedQueryId, lastHours, filters: _savedShape, ...fields } = payload;
    if (orgId && !auth.canAccessOrg(orgId)) {
      return c.json({ error: 'Access denied for requested org' }, 403);
    }
    const inlineFilters: LogSearchInput = lastHours === undefined
      ? fields
      : { ...fields, timeRange: resolveSavedTimeRange({ lastHours }, new Date()) };
    let filters: LogSearchInput = inlineFilters;

    try {
      if (savedQueryId) {
        const saved = await getSavedLogSearchQuery(auth, savedQueryId);
        if (!saved) {
          return c.json({ error: 'Saved query not found' }, 404);
        }
        filters = mergeSavedLogSearchFilters(saved.filters, inlineFilters);
      }

      // Apply the live authorization ceiling last: neither an inline filter nor
      // saved JSON may widen it. [] deliberately reaches logSearch as deny-all.
      filters.orgId = orgId;
      filters.allowedDeviceIds = await resolveCurrentLogReadDeviceIds(auth, orgId);
      filters.allowedSiteIds = auth.allowedSiteIds === undefined
        ? null
        : Array.from(new Set(auth.allowedSiteIds)).sort();
      filters.canReadSensitiveCategory = await canReadSensitiveEventLogCategory(auth);

      const result = await searchFleetLogs(auth, filters);

      if (savedQueryId) {
        await updateSavedSearchRunStats(savedQueryId);
      }

      // The caller sends the range back for the next page, so that the pages of a
      // search that moves with the clock all cover the same time.
      return c.json(savedQueryId || lastHours !== undefined ? { ...result, timeRange: filters.timeRange } : result);
    } catch (error) {
      if (error instanceof SensitiveEventLogAccessError) {
        return c.json({ error: error.message }, 403);
      }
      const message = error instanceof Error ? error.message : 'Failed to search logs';
      const normalized = message.toLowerCase();
      const status = normalized.includes('time range') || normalized.includes('invalid') || normalized.includes('cursor') ? 400 : 500;
      return c.json({ error: message }, status);
    }
  }
);

logsRoutes.get(
  '/correlation/detect/:jobId',
  requireScope('organization', 'partner', 'system'),
  requireLogRead,
  async (c) => {
    const auth = c.get('auth');
    const jobId = c.req.param('jobId')!;
    if (!jobId || jobId.trim().length === 0) {
      return c.json({ error: 'jobId is required' }, 400);
    }

    try {
      const job = await getLogCorrelationDetectionJob(jobId.trim());
      if (!job || job.data.type !== 'pattern') {
        return c.json({ error: 'Detection job not found' }, 404);
      }

      if (job.data.authority?.requesterId !== auth.user.id || !auth.canAccessOrg(job.data.orgId)) {
        return c.json({ error: 'Detection job not found' }, 404);
      }
      // A job queued under an envelope this server cannot verify (the format
      // issued before keyed fingerprints, or a key since removed from the
      // keyring) cannot be read back: tell its requester to run it again.
      // Nothing of the job is returned.
      if (!isLogReadAuthorityCurrent(job.data.authority)) {
        return c.json({
          error: 'This detection job has expired. Run the detection again.',
          code: 'detection_job_expired',
        }, 410);
      }
      const live = await revalidateLogReadAuthority(job.data.authority);
      const requestSiteIds = currentLogReadSiteCeiling(auth, job.data.orgId);
      const disclosureSiteIds = live
        ? intersectLogReadSiteCeilings(live.allowedSiteIds, requestSiteIds)
        : [];
      if (!live || live.authority.orgId !== job.data.orgId
        || disclosureSiteIds?.length === 0
        || !await correlationResultWithinCurrentDeviceCeiling(
          job.result, job.data.orgId, disclosureSiteIds,
        )) {
        return c.json({ error: 'Detection job not found' }, 404);
      }

      const status = mapCorrelationJobState(job.state);
      return c.json({
        jobId: job.id,
        mode: 'adhoc',
        status,
        state: job.state,
        queuedAt: job.data.queuedAt,
        processedAt: job.processedOn ? new Date(job.processedOn).toISOString() : null,
        finishedAt: job.finishedOn ? new Date(job.finishedOn).toISOString() : null,
        attemptsMade: job.attemptsMade,
        result: status === 'completed' ? job.result : undefined,
        error: status === 'failed' ? (job.failedReason ?? 'Detection job failed') : undefined,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to fetch detection job';
      const normalized = message.toLowerCase();
      const status = normalized.includes('redis') ? 503 : 500;
      return c.json({ error: message }, status);
    }
  }
);

logsRoutes.get(
  '/aggregation',
  requireScope('organization', 'partner', 'system'),
  requireLogRead,
  zValidator('query', aggregationQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');
    if (query.orgId && !auth.canAccessOrg(query.orgId)) {
      return c.json({ error: 'Access denied for requested org' }, 403);
    }

    try {
      const allowedDeviceIds = await resolveCurrentLogReadDeviceIds(auth, query.orgId);
      const allowedSiteIds = auth.allowedSiteIds === undefined
        ? null
        : Array.from(new Set(auth.allowedSiteIds)).sort();
      const canReadSensitiveCategory = await canReadSensitiveEventLogCategory(auth);
      const payload = await getLogAggregation(auth, {
        orgId: query.orgId,
        start: query.start,
        end: query.end,
        bucket: query.bucket,
        groupBy: query.groupBy,
        level: parseLevelCsv(query.level),
        category: parseCategoryCsv(query.category),
        source: query.source,
        deviceIds: parseUuidCsv(query.deviceIds),
        siteIds: parseUuidCsv(query.siteIds),
        limit: query.limit,
        allowedDeviceIds,
        allowedSiteIds,
        canReadSensitiveCategory,
      });

      return c.json(payload);
    } catch (error) {
      if (error instanceof SensitiveEventLogAccessError) {
        return c.json({ error: error.message }, 403);
      }
      const message = error instanceof Error ? error.message : 'Failed to aggregate logs';
      const normalized = message.toLowerCase();
      const status = normalized.includes('time range') || normalized.startsWith('invalid') ? 400 : 500;
      return c.json({ error: message }, status);
    }
  }
);

logsRoutes.get(
  '/trends',
  requireScope('organization', 'partner', 'system'),
  requireLogRead,
  zValidator('query', trendsQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');
    if (query.orgId && !auth.canAccessOrg(query.orgId)) {
      return c.json({ error: 'Access denied for requested org' }, 403);
    }

    try {
      const allowedDeviceIds = await resolveCurrentLogReadDeviceIds(auth, query.orgId);
      const allowedSiteIds = auth.allowedSiteIds === undefined
        ? null
        : Array.from(new Set(auth.allowedSiteIds)).sort();
      const canReadSensitiveCategory = await canReadSensitiveEventLogCategory(auth);
      const payload = await getLogTrends(auth, {
        orgId: query.orgId,
        start: query.start,
        end: query.end,
        minLevel: query.minLevel,
        source: query.source,
        deviceIds: parseUuidCsv(query.deviceIds),
        siteIds: parseUuidCsv(query.siteIds),
        limit: query.limit,
        allowedDeviceIds,
        allowedSiteIds,
        canReadSensitiveCategory,
      });

      return c.json(payload);
    } catch (error) {
      if (error instanceof SensitiveEventLogAccessError) {
        return c.json({ error: error.message }, 403);
      }
      const message = error instanceof Error ? error.message : 'Failed to fetch trends';
      const normalized = message.toLowerCase();
      const status = normalized.includes('time range') || normalized.startsWith('invalid') ? 400 : 500;
      return c.json({ error: message }, status);
    }
  }
);

logsRoutes.post(
  '/correlation/detect',
  requireScope('organization', 'partner', 'system'),
  requireLogExecute,
  requireMfa(),
  zValidator('json', correlationDetectSchema),
  async (c) => {
    const auth = c.get('auth');
    const body = c.req.valid('json');

    try {
      if (body.pattern) {
        const orgId = resolveSingleOrgId(auth, body.orgId);
        if (!orgId) {
          return c.json({ error: 'orgId is required for this scope' }, 400);
        }

        let authority;
        try {
          authority = captureLogReadAuthority(auth, orgId);
        } catch (authorityError) {
          if (authorityError instanceof LogReadAuthorityDeniedError) {
            return c.json({ error: 'Access denied' }, 403);
          }
          throw authorityError;
        }
        try {
          const jobId = await enqueueAdHocPatternCorrelationDetection({
            orgId,
            pattern: body.pattern,
            isRegex: body.isRegex,
            timeWindowSeconds: body.timeWindow,
            minDevices: body.minDevices,
            minOccurrences: body.minOccurrences,
            authority,
          });

          return c.json({
            mode: 'adhoc',
            queued: true,
            jobId,
            status: 'queued',
          }, 202);
        } catch (queueError) {
          console.warn('[logs/correlation/detect] Queue unavailable, running inline fallback:', queueError);
          const live = await revalidateLogReadAuthority(authority);
          if (!live) {
            return c.json({ error: 'Detection authority is no longer valid' }, 403);
          }
          const result = await detectPatternCorrelation({
            orgId,
            pattern: body.pattern,
            isRegex: body.isRegex,
            timeWindowSeconds: body.timeWindow,
            minDevices: body.minDevices,
            minOccurrences: body.minOccurrences,
            allowedDeviceIds: live.allowedDeviceIds,
            allowedSiteIds: live.allowedSiteIds,
          });

          return c.json({
            mode: 'adhoc',
            queued: false,
            fallback: 'inline',
            detected: Boolean(result),
            result,
          });
        }
      }

      // Rules-based path: orgId is required (no pattern provided means broad rule run)
      // Correlation-rule results are persisted as one org-wide snapshot per rule
      // and can create alerts. A site-scoped result cannot safely share that state
      // with the scheduled global runner, so only an unrestricted caller may
      // initiate this persistent path. A defined empty allowlist is restricted too.
      if (auth.allowedSiteIds !== undefined) {
        return c.json({ error: 'Access denied' }, 403);
      }

      const orgId = resolveSingleOrgId(auth, body.orgId);
      if (!orgId) {
        return c.json({ error: 'orgId is required for this scope' }, 400);
      }

      const detections = await runCorrelationRules({
        orgId,
        ruleIds: body.ruleIds,
      });

      return c.json({
        mode: 'rules',
        count: detections.length,
        detections,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to detect correlations';
      const normalized = message.toLowerCase();
      const status = normalized.includes('invalid') || normalized.includes('pattern') || normalized.includes('orgid') ? 400 : 500;
      return c.json({ error: message }, status);
    }
  }
);

logsRoutes.get(
  '/correlation',
  requireScope('organization', 'partner', 'system'),
  requireLogRead,
  zValidator('query', correlationListQuerySchema),
  async (c) => {
    const auth = c.get('auth');
    const query = c.req.valid('query');

    if (query.orgId && !auth.canAccessOrg(query.orgId)) {
      return c.json({ error: 'Access denied for requested org' }, 403);
    }

    const conditions: SQL[] = [];
    const orgCondition = auth.orgCondition(logCorrelations.orgId);
    if (orgCondition) {
      conditions.push(orgCondition);
    }
    if (query.orgId) {
      conditions.push(eq(logCorrelations.orgId, query.orgId));
    }
    if (query.status) {
      conditions.push(eq(logCorrelations.status, query.status));
    }

    const correlationSiteIds = auth.scope === 'organization'
      ? currentLogReadSiteCeiling(auth, query.orgId ?? auth.orgId ?? '')
      : null;
    if (correlationSiteIds?.length === 0) {
      return c.json({ data: [], limit: query.limit ?? 100, offset: query.offset ?? 0, total: 0 });
    }
    // Correlations are indivisible historical resources: validate every
    // affected/sample device against its current row inside the list/count
    // statement, before pagination. Text comparison makes malformed UUIDs a
    // clean non-match rather than a cast error, and avoids a fleet-sized bind
    // list or a stale pre-query device snapshot.
    //
    // Emitted ONLY for a site-restricted caller. The affected/sample device ids
    // live in JSONB with no FK, so a device delete leaves them dangling — for an
    // unrestricted caller this filter would permanently hide every historical
    // correlation that names a since-deleted device, which is silent data loss,
    // not tenancy enforcement. Org isolation on this list is RLS's job.
    if (correlationSiteIds !== null) {
      const currentDeviceExists = (element: SQL) => sql`EXISTS (
        SELECT 1 FROM ${devices} AS current_correlation_device
        WHERE current_correlation_device.id::text = ${element}->>'deviceId'
          AND current_correlation_device.org_id = ${logCorrelations.orgId}
          AND current_correlation_device.site_id IN (${sql.join(correlationSiteIds.map((id) => sql`${id}`), sql`, `)})
      )`;
      // No jsonb_array_length floor: an empty affected/sample list trivially
      // satisfies "names no device outside my ceiling" and must stay visible.
      conditions.push(sql`
        jsonb_typeof(${logCorrelations.affectedDevices}) = 'array'
        AND jsonb_typeof(${logCorrelations.sampleLogs}) = 'array'
        AND NOT EXISTS (
          SELECT 1
          FROM jsonb_array_elements(${logCorrelations.affectedDevices}) AS affected(device)
          WHERE NOT (${currentDeviceExists(sql`affected.device`)})
        )
        AND NOT EXISTS (
          SELECT 1
          FROM jsonb_array_elements(${logCorrelations.sampleLogs}) AS sample(log)
          WHERE NOT (${currentDeviceExists(sql`sample.log`)})
        )
      `);
    }

    const limit = query.limit ?? 100;
    const offset = query.offset ?? 0;

    const whereCondition = and(...conditions);

    const [rows, totalRows] = await Promise.all([
      db
        .select({
          id: logCorrelations.id,
          orgId: logCorrelations.orgId,
          ruleId: logCorrelations.ruleId,
          ruleName: logCorrelationRules.name,
          pattern: logCorrelations.pattern,
          firstSeen: logCorrelations.firstSeen,
          lastSeen: logCorrelations.lastSeen,
          occurrences: logCorrelations.occurrences,
          affectedDevices: logCorrelations.affectedDevices,
          sampleLogs: logCorrelations.sampleLogs,
          status: logCorrelations.status,
          alertId: logCorrelations.alertId,
          createdAt: logCorrelations.createdAt,
        })
        .from(logCorrelations)
        .leftJoin(logCorrelationRules, eq(logCorrelations.ruleId, logCorrelationRules.id))
        .where(whereCondition)
        .orderBy(desc(logCorrelations.lastSeen), desc(logCorrelations.id))
        .limit(limit)
        .offset(offset),
      db
        .select({ count: sql<number>`count(*)` })
        .from(logCorrelations)
        .where(whereCondition),
    ]);

    return c.json({
      data: rows,
      limit,
      offset,
      total: Number(totalRows[0]?.count ?? 0),
    });
  }
);

logsRoutes.get(
  '/queries',
  requireScope('organization', 'partner', 'system'),
  requireLogRead,
  async (c) => {
    const auth = c.get('auth');
    const data = await listSavedLogSearchQueries(auth);
    const allowedDeviceIds = await resolveCurrentLogReadDeviceIds(auth);
    return c.json({ data: data.map((query) => sanitizeSavedQueryScope(query, allowedDeviceIds, auth.allowedSiteIds)) });
  }
);

logsRoutes.post(
  '/queries',
  requireScope('organization', 'partner', 'system'),
  requireLogWrite,
  requireMfa(),
  zValidator('json', savedSearchCreateSchema),
  async (c) => {
    const auth = c.get('auth');
    const body = c.req.valid('json');

    try {
      const allowedDeviceIds = await resolveCurrentLogReadDeviceIds(auth, body.orgId);
      const sanitized = sanitizeSavedQueryScope({ filters: body.filters }, allowedDeviceIds, auth.allowedSiteIds);
      const created = await createSavedLogSearchQuery(auth, { ...body, filters: sanitized.filters });
      return c.json({ data: created }, 201);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Failed to save query';
      const status = message.toLowerCase().includes('orgid') ? 400 : 500;
      return c.json({ error: message }, status);
    }
  }
);

logsRoutes.get(
  '/queries/:id',
  requireScope('organization', 'partner', 'system'),
  requireLogRead,
  async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id')!;

    const query = await getSavedLogSearchQuery(auth, id);
    if (!query) {
      return c.json({ error: 'Saved query not found' }, 404);
    }

    const allowedDeviceIds = await resolveCurrentLogReadDeviceIds(auth, query.orgId);
    return c.json({ data: sanitizeSavedQueryScope(query, allowedDeviceIds, auth.allowedSiteIds) });
  }
);

logsRoutes.delete(
  '/queries/:id',
  requireScope('organization', 'partner', 'system'),
  requireLogWrite,
  requireMfa(),
  async (c) => {
    const auth = c.get('auth');
    const id = c.req.param('id')!;

    const existing = await getSavedLogSearchQueryById(auth, id);
    if (!existing) {
      return c.json({ error: 'Saved query not found' }, 404);
    }

    const deleted = await deleteSavedLogSearchQuery(auth, id);
    if (!deleted) {
      return c.json({ error: 'Only the owner can delete this saved query' }, 403);
    }

    return c.body(null, 204);
  }
);
