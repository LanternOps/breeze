import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const {
  createSavedLogSearchQueryMock,
  deleteSavedLogSearchQueryMock,
  detectPatternCorrelationMock,
  getLogAggregationMock,
  getLogTrendsMock,
  getSavedLogSearchQueryByIdMock,
  getSavedLogSearchQueryMock,
  listSavedLogSearchQueriesMock,
  runCorrelationRulesMock,
  searchFleetLogsMock,
  updateSavedSearchRunStatsMock,
} = vi.hoisted(() => ({
  createSavedLogSearchQueryMock: vi.fn(),
  deleteSavedLogSearchQueryMock: vi.fn(),
  detectPatternCorrelationMock: vi.fn(),
  getLogAggregationMock: vi.fn(),
  getLogTrendsMock: vi.fn(),
  getSavedLogSearchQueryByIdMock: vi.fn(),
  getSavedLogSearchQueryMock: vi.fn(),
  listSavedLogSearchQueriesMock: vi.fn(),
  runCorrelationRulesMock: vi.fn(),
  searchFleetLogsMock: vi.fn(),
  updateSavedSearchRunStatsMock: vi.fn(),
}));

const { enqueueAdHocPatternCorrelationDetectionMock } = vi.hoisted(() => ({
  enqueueAdHocPatternCorrelationDetectionMock: vi.fn(),
}));

const { getLogCorrelationDetectionJobMock } = vi.hoisted(() => ({
  getLogCorrelationDetectionJobMock: vi.fn(),
}));

const {
  captureLogReadAuthorityMock,
  correlationResultWithinCurrentDeviceCeilingMock,
  isLogReadAuthorityCurrentMock,
  resolveCurrentLogReadDeviceIdsMock,
  revalidateLogReadAuthorityMock,
} = vi.hoisted(() => ({
  captureLogReadAuthorityMock: vi.fn(),
  correlationResultWithinCurrentDeviceCeilingMock: vi.fn(),
  isLogReadAuthorityCurrentMock: vi.fn(),
  resolveCurrentLogReadDeviceIdsMock: vi.fn(),
  revalidateLogReadAuthorityMock: vi.fn(),
}));

vi.mock('../db', () => ({
  runOutsideDbContext: vi.fn((fn) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: {
    select: vi.fn(),
  },
}));

vi.mock('../db/schema', () => ({
  devices: { id: 'deviceId', orgId: 'deviceOrgId', siteId: 'deviceSiteId' },
  logCorrelations: {
    id: 'id',
    orgId: 'orgId',
    ruleId: 'ruleId',
    pattern: 'pattern',
    firstSeen: 'firstSeen',
    lastSeen: 'lastSeen',
    occurrences: 'occurrences',
    affectedDevices: 'affectedDevices',
    sampleLogs: 'sampleLogs',
    status: 'status',
    alertId: 'alertId',
    createdAt: 'createdAt',
  },
  logCorrelationRules: {
    id: 'id',
    name: 'name',
  },
}));

vi.mock('../jobs/logCorrelation', () => ({
  enqueueAdHocPatternCorrelationDetection: enqueueAdHocPatternCorrelationDetectionMock,
  getLogCorrelationDetectionJob: getLogCorrelationDetectionJobMock,
}));

const { LogReadAuthorityDeniedErrorStub } = vi.hoisted(() => ({
  LogReadAuthorityDeniedErrorStub: class LogReadAuthorityDeniedError extends Error {},
}));

vi.mock('../services/logReadAuthority', () => ({
  LogReadAuthorityDeniedError: LogReadAuthorityDeniedErrorStub,
  captureLogReadAuthority: captureLogReadAuthorityMock,
  correlationResultWithinCurrentDeviceCeiling: correlationResultWithinCurrentDeviceCeilingMock,
  currentLogReadSiteCeiling: vi.fn((auth, orgId) => auth.canAccessOrg(orgId)
    ? (auth.allowedSiteIds ?? null)
    : []),
  intersectLogReadSiteCeilings: vi.fn((left, right) => {
    if (left === null) return right;
    if (right === null) return left;
    const rightSet = new Set(right);
    return left.filter((id: string) => rightSet.has(id));
  }),
  isLogReadAuthorityCurrent: isLogReadAuthorityCurrentMock,
  resolveCurrentLogReadDeviceIds: resolveCurrentLogReadDeviceIdsMock,
  revalidateLogReadAuthority: revalidateLogReadAuthorityMock,
}));

vi.mock('../services/logSearch', () => ({
  createSavedLogSearchQuery: createSavedLogSearchQueryMock,
  deleteSavedLogSearchQuery: deleteSavedLogSearchQueryMock,
  detectPatternCorrelation: detectPatternCorrelationMock,
  getLogAggregation: getLogAggregationMock,
  getLogTrends: getLogTrendsMock,
  getSavedLogSearchQueryById: getSavedLogSearchQueryByIdMock,
  getSavedLogSearchQuery: getSavedLogSearchQueryMock,
  listSavedLogSearchQueries: listSavedLogSearchQueriesMock,
  mergeSavedLogSearchFilters: (savedFilters: Record<string, unknown>, requestFilters: Record<string, unknown>) => ({
    ...savedFilters,
    ...requestFilters,
    query: requestFilters.query ?? savedFilters.query ?? savedFilters.search,
  }),
  resolveSavedTimeRange: ({ lastHours }: { lastHours: number }, now: Date) => ({
    start: new Date(now.getTime() - lastHours * 3_600_000).toISOString(),
    end: now.toISOString(),
  }),
  resolveSingleOrgId: (auth: any, requestedOrgId?: string) => {
    if (requestedOrgId) {
      return auth.canAccessOrg(requestedOrgId) ? requestedOrgId : null;
    }
    if (auth.orgId) return auth.orgId;
    if (Array.isArray(auth.accessibleOrgIds) && auth.accessibleOrgIds.length === 1) {
      return auth.accessibleOrgIds[0] ?? null;
    }
    return null;
  },
  runCorrelationRules: runCorrelationRulesMock,
  searchFleetLogs: searchFleetLogsMock,
  updateSavedSearchRunStats: updateSavedSearchRunStatsMock,
}));

// Not under test here (see logs.eventLogSensitivity.test.ts / logSearch.eventLogSensitivity.test.ts):
// stub to devices:execute so the pre-existing search/aggregation/trends tests
// exercise the same unrestricted path they did before the sensitivity gate.
vi.mock('../services/eventLogSensitivity', async () => {
  const actual = await vi.importActual<typeof import('../services/eventLogSensitivity')>(
    '../services/eventLogSensitivity'
  );
  return { ...actual, canReadSensitiveEventLogCategory: vi.fn(async () => true) };
});

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', {
      scope: 'organization',
      orgId: '11111111-1111-1111-1111-111111111111',
      accessibleOrgIds: ['11111111-1111-1111-1111-111111111111'],
      user: { id: 'user-1' },
      canAccessOrg: (orgId: string) => orgId === '11111111-1111-1111-1111-111111111111',
      orgCondition: () => undefined,
    });
    return next();
  }),
  requireMfa: vi.fn(() => async (_c: unknown, next: () => Promise<unknown>) => next()),
  requirePermission: vi.fn(() => async (_c: unknown, next: () => Promise<unknown>) => next()),
  requireScope: vi.fn(() => async (_c: unknown, next: () => Promise<unknown>) => next()),
}));

import { logsRoutes } from './logs';
import { authMiddleware } from '../middleware/auth';
import { db } from '../db';

/**
 * Walk a Drizzle SQL tree and concatenate every string it contains. The schema
 * is module-mocked with plain strings here, so PgDialect cannot compile the
 * condition — this asserts on the raw fragments instead.
 */
function collectSqlText(node: unknown, seen = new WeakSet<object>()): string {
  if (typeof node === 'string') return node;
  if (!node || typeof node !== 'object') return '';
  if (seen.has(node)) return '';
  seen.add(node);
  const values = Array.isArray(node) ? node : Object.values(node as Record<string, unknown>);
  return values.map((value) => collectSqlText(value, seen)).join(' ');
}

describe('logs routes', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    app = new Hono();
    app.route('/logs', logsRoutes);

    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      c.set('auth', {
        scope: 'organization',
        orgId: '11111111-1111-1111-1111-111111111111',
        accessibleOrgIds: ['11111111-1111-1111-1111-111111111111'],
        user: { id: 'user-1' },
        canAccessOrg: (orgId: string) => orgId === '11111111-1111-1111-1111-111111111111',
        orgCondition: () => undefined,
      });
      return next();
    });

    searchFleetLogsMock.mockResolvedValue({
      results: [],
      total: 0,
      totalMode: 'exact',
      limit: 100,
      offset: 0,
      hasMore: false,
      nextCursor: null,
    });
    updateSavedSearchRunStatsMock.mockResolvedValue(undefined);
    getSavedLogSearchQueryMock.mockResolvedValue(null);
    getSavedLogSearchQueryByIdMock.mockResolvedValue(null);
    deleteSavedLogSearchQueryMock.mockResolvedValue(false);
    detectPatternCorrelationMock.mockResolvedValue(null);
    enqueueAdHocPatternCorrelationDetectionMock.mockResolvedValue('job-1');
    getLogCorrelationDetectionJobMock.mockResolvedValue(null);
    runCorrelationRulesMock.mockResolvedValue([]);
    listSavedLogSearchQueriesMock.mockResolvedValue([]);
    createSavedLogSearchQueryMock.mockResolvedValue({ id: 'query-1' });
    resolveCurrentLogReadDeviceIdsMock.mockResolvedValue(null);
    captureLogReadAuthorityMock.mockReturnValue({ requesterId: 'user-1', orgId: '11111111-1111-1111-1111-111111111111' });
    revalidateLogReadAuthorityMock.mockResolvedValue({
      authority: { requesterId: 'user-1', orgId: '11111111-1111-1111-1111-111111111111' },
      allowedDeviceIds: null,
      allowedSiteIds: null,
    });
    correlationResultWithinCurrentDeviceCeilingMock.mockResolvedValue(true);
    isLogReadAuthorityCurrentMock.mockReturnValue(true);
  });

  it('applies saved query filters and request overrides in POST /logs/search', async () => {
    getSavedLogSearchQueryMock.mockResolvedValue({
      id: '22222222-2222-2222-2222-222222222222',
      filters: {
        query: 'saved query',
        level: ['error'],
        source: 'kernel',
      },
    });

    const res = await app.request('/logs/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        savedQueryId: '22222222-2222-2222-2222-222222222222',
        query: 'override query',
        limit: 50,
      }),
    });

    expect(res.status).toBe(200);
    expect(searchFleetLogsMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        query: 'override query',
        level: ['error'],
        source: 'kernel',
        limit: 50,
      }),
    );
    expect(updateSavedSearchRunStatsMock).toHaveBeenCalledWith('22222222-2222-2222-2222-222222222222');
  });

  it('applies a deny-all current site ceiling after saved filters are merged', async () => {
    resolveCurrentLogReadDeviceIdsMock.mockResolvedValue([]);
    getSavedLogSearchQueryMock.mockResolvedValue({
      filters: { deviceIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'] },
    });
    const res = await app.request('/logs/search', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ savedQueryId: '22222222-2222-4222-8222-222222222222' }),
    });
    expect(res.status).toBe(200);
    expect(searchFleetLogsMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      deviceIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
      allowedDeviceIds: [],
    }));
  });

  it('emits the correlation device-existence filter only for a site-restricted caller', async () => {
    // JSONB affected/sample device ids carry no FK, so a deleted device leaves
    // them dangling. For an unrestricted caller the filter would permanently
    // hide those historical correlations — data loss, not tenancy enforcement.
    const captureCorrelationWhere = async (allowedSiteIds: string[] | undefined) => {
      const wheres: unknown[] = [];
      const chain: Record<string, unknown> = {};
      for (const method of ['from', 'leftJoin', 'orderBy', 'limit', 'offset']) {
        chain[method] = vi.fn(() => chain);
      }
      chain.where = vi.fn((condition: unknown) => { wheres.push(condition); return chain; });
      chain.then = (resolve: (rows: unknown[]) => unknown) => Promise.resolve([]).then(resolve);
      vi.mocked(db.select).mockReturnValue(chain as never);

      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          scope: 'organization',
          orgId: '11111111-1111-1111-1111-111111111111',
          accessibleOrgIds: ['11111111-1111-1111-1111-111111111111'],
          user: { id: 'user-1' },
          allowedSiteIds,
          canAccessOrg: (orgId: string) => orgId === '11111111-1111-1111-1111-111111111111',
          orgCondition: () => undefined,
        });
        return next();
      });

      const res = await app.request('/logs/correlation');
      expect(res.status).toBe(200);
      expect(wheres.length).toBeGreaterThan(0);
      return collectSqlText(wheres);
    };

    expect(await captureCorrelationWhere(undefined)).not.toContain('jsonb_array_elements');
    const restricted = await captureCorrelationWhere(['44444444-4444-4444-8444-444444444444']);
    expect(restricted).toContain('jsonb_array_elements');
    expect(restricted).toContain('current_correlation_device');
    // An empty affected/sample list trivially names no out-of-ceiling device.
    expect(restricted).not.toContain('jsonb_array_length');
  });

  it('applies the same current ceiling to aggregation and trends', async () => {
    resolveCurrentLogReadDeviceIdsMock
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(['visible-device']);
    getLogAggregationMock.mockResolvedValue({ data: [] });
    getLogTrendsMock.mockResolvedValue({ data: [] });
    expect((await app.request('/logs/aggregation')).status).toBe(200);
    expect(getLogAggregationMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      allowedDeviceIds: [],
    }));
    expect((await app.request('/logs/trends')).status).toBe(200);
    expect(getLogTrendsMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      allowedDeviceIds: ['visible-device'],
    }));
  });

  describe('one organization of the caller', () => {
    const OWN = '11111111-1111-1111-1111-111111111111';
    const OTHER = '22222222-2222-2222-2222-222222222222';
    const search = (body: object) => app.request('/logs/search', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });

    it('reaches search, aggregation and trends', async () => {
      expect((await search({ orgId: OWN })).status).toBe(200);
      expect(searchFleetLogsMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ orgId: OWN }));
      getLogAggregationMock.mockResolvedValue({});
      expect((await app.request(`/logs/aggregation?orgId=${OWN}`)).status).toBe(200);
      expect(getLogAggregationMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ orgId: OWN }));
      getLogTrendsMock.mockResolvedValue({});
      expect((await app.request(`/logs/trends?orgId=${OWN}`)).status).toBe(200);
      expect(getLogTrendsMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ orgId: OWN }));
      expect(resolveCurrentLogReadDeviceIdsMock.mock.calls.map(([, orgId]) => orgId)).toEqual([OWN, OWN, OWN]);
    });

    it('also narrows a saved search', async () => {
      getSavedLogSearchQueryMock.mockResolvedValue({ id: OTHER, filters: { source: 'ntfs' } });
      expect((await search({ savedQueryId: OTHER, orgId: OWN })).status).toBe(200);
      expect(searchFleetLogsMock).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ orgId: OWN }));
    });

    it('is refused with 403 when the caller may not use it', async () => {
      expect((await search({ orgId: OTHER })).status).toBe(403);
      expect((await app.request(`/logs/aggregation?orgId=${OTHER}`)).status).toBe(403);
      expect((await app.request(`/logs/trends?orgId=${OTHER}`)).status).toBe(403);
      expect(searchFleetLogsMock).not.toHaveBeenCalled();
      expect(getLogAggregationMock).not.toHaveBeenCalled();
      expect(getLogTrendsMock).not.toHaveBeenCalled();
    });
  });

  it('queues ad-hoc correlation detection jobs and returns 202', async () => {
    const res = await app.request('/logs/correlation/detect', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        pattern: 'connection reset by peer',
        isRegex: false,
        timeWindow: 600,
      }),
    });

    expect(res.status).toBe(202);
    const body = await res.json();
    expect(body.queued).toBe(true);
    expect(body.jobId).toBe('job-1');
    expect(detectPatternCorrelationMock).not.toHaveBeenCalled();
  });

  it('falls back inline when queueing ad-hoc detection fails', async () => {
    enqueueAdHocPatternCorrelationDetectionMock.mockRejectedValue(new Error('Redis unavailable'));
    detectPatternCorrelationMock.mockResolvedValue({
      orgId: '11111111-1111-1111-1111-111111111111',
      pattern: 'panic',
      firstSeen: new Date('2026-02-21T00:00:00.000Z'),
      lastSeen: new Date('2026-02-21T00:10:00.000Z'),
      occurrences: 12,
      affectedDevices: [],
      sampleLogs: [],
      timeWindowSeconds: 300,
      minDevices: 2,
      minOccurrences: 3,
    });

    const res = await app.request('/logs/correlation/detect', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        pattern: 'panic',
      }),
    });

    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.queued).toBe(false);
    expect(body.fallback).toBe('inline');
    expect(body.detected).toBe(true);
    expect(detectPatternCorrelationMock).toHaveBeenCalled();
  });

  it('returns ad-hoc detection job status and result', async () => {
    getLogCorrelationDetectionJobMock.mockResolvedValue({
      id: 'job-1',
      name: 'pattern-detect',
      state: 'completed',
      data: {
        type: 'pattern',
        orgId: '11111111-1111-1111-1111-111111111111',
        pattern: 'panic',
        isRegex: false,
        queuedAt: '2026-02-21T19:00:00.000Z',
        authority: { requesterId: 'user-1' },
      },
      result: { mode: 'pattern', detected: true },
      failedReason: null,
      attemptsMade: 1,
      processedOn: Date.parse('2026-02-21T19:00:02.000Z'),
      finishedOn: Date.parse('2026-02-21T19:00:03.000Z'),
    });

    const res = await app.request('/logs/correlation/detect/job-1');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe('completed');
    expect(body.result.detected).toBe(true);
  });

  it('returns an opaque 404 when a completed job contains a newly hidden device', async () => {
    getLogCorrelationDetectionJobMock.mockResolvedValue({
      id: 'job-hidden', name: 'pattern-detect', state: 'completed',
      data: {
        type: 'pattern', orgId: '11111111-1111-1111-1111-111111111111',
        pattern: 'panic', isRegex: false, queuedAt: '2026-02-21T19:00:00.000Z',
        authority: { requesterId: 'user-1' },
      },
      result: { mode: 'pattern', detected: true }, failedReason: null,
      attemptsMade: 1, processedOn: null, finishedOn: null,
    });
    correlationResultWithinCurrentDeviceCeilingMock.mockResolvedValue(false);
    expect((await app.request('/logs/correlation/detect/job-hidden')).status).toBe(404);
  });

  it('returns an opaque 404 for a detection job not bound to the requester', async () => {
    getLogCorrelationDetectionJobMock.mockResolvedValue({
      id: 'job-2',
      name: 'pattern-detect',
      state: 'active',
      data: {
        type: 'pattern',
        orgId: '99999999-9999-9999-9999-999999999999',
        pattern: 'panic',
        isRegex: false,
        queuedAt: '2026-02-21T19:00:00.000Z',
        authority: { requesterId: 'other-user' },
      },
      result: null,
      failedReason: null,
      attemptsMade: 1,
      processedOn: null,
      finishedOn: null,
    });

    const res = await app.request('/logs/correlation/detect/job-2');
    expect(res.status).toBe(404);
  });

  it('allows system scope to delete a non-shared saved query', async () => {
    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      c.set('auth', {
        scope: 'system',
        orgId: null,
        accessibleOrgIds: [],
        user: { id: 'system-user' },
        canAccessOrg: () => true,
        orgCondition: () => undefined,
      });
      return next();
    });

    getSavedLogSearchQueryByIdMock.mockResolvedValue({
      id: '33333333-3333-3333-3333-333333333333',
      createdBy: 'someone-else',
      isShared: false,
    });
    deleteSavedLogSearchQueryMock.mockResolvedValue(true);

    const res = await app.request('/logs/queries/33333333-3333-3333-3333-333333333333', {
      method: 'DELETE',
    });

    expect(res.status).toBe(204);
    expect(deleteSavedLogSearchQueryMock).toHaveBeenCalledWith(
      expect.objectContaining({ scope: 'system' }),
      '33333333-3333-3333-3333-333333333333',
    );
  });

  it('returns 404 when savedQueryId does not exist', async () => {
    getSavedLogSearchQueryMock.mockResolvedValue(null);

    const res = await app.request('/logs/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ savedQueryId: '22222222-2222-2222-2222-222222222222' }),
    });

    expect(res.status).toBe(404);
    const body = await res.json();
    expect(body.error).toMatch(/not found/i);
  });

  it('returns 400 when search service throws a time range error', async () => {
    searchFleetLogsMock.mockRejectedValue(new Error('Invalid time range. start must be before end.'));

    const res = await app.request('/logs/search', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'test' }),
    });

    expect(res.status).toBe(400);
  });

  it('returns 400 for rules-based correlation detect when orgId cannot be resolved', async () => {
    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      c.set('auth', {
        scope: 'partner',
        orgId: null,
        accessibleOrgIds: ['org-a', 'org-b'],
        user: { id: 'partner-user' },
        canAccessOrg: () => true,
        orgCondition: () => undefined,
      });
      return next();
    });

    const res = await app.request('/logs/correlation/detect', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toMatch(/orgId/i);
    expect(runCorrelationRulesMock).not.toHaveBeenCalled();
  });

  it('runs correlation rules scoped to resolved orgId', async () => {
    runCorrelationRulesMock.mockResolvedValue([]);

    const res = await app.request('/logs/correlation/detect', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    });

    expect(res.status).toBe(200);
    expect(runCorrelationRulesMock).toHaveBeenCalledWith(
      expect.objectContaining({ orgId: '11111111-1111-1111-1111-111111111111' }),
    );
  });

  it.each([
    {
      label: 'partner',
      auth: {
        scope: 'partner',
        orgId: null,
        accessibleOrgIds: ['11111111-1111-1111-1111-111111111111'],
        partnerId: '33333333-3333-4333-8333-333333333333',
        user: { id: 'partner-user' },
      },
      body: {},
    },
    {
      label: 'system',
      auth: {
        scope: 'system',
        orgId: null,
        accessibleOrgIds: null,
        user: { id: 'system-user', isPlatformAdmin: true },
      },
      body: { orgId: '11111111-1111-1111-1111-111111111111' },
    },
  ])('preserves unrestricted $label rules execution', async ({ auth, body }) => {
    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      c.set('auth', {
        ...auth,
        canAccessOrg: () => true,
        orgCondition: () => undefined,
      });
      return next();
    });

    const res = await app.request('/logs/correlation/detect', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

    expect(res.status).toBe(200);
    expect(runCorrelationRulesMock).toHaveBeenCalledOnce();
    expect(runCorrelationRulesMock).toHaveBeenCalledWith({
      orgId: '11111111-1111-1111-1111-111111111111',
      ruleIds: undefined,
    });
  });

  it.each([
    { label: 'selected-site', allowedSiteIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'] },
    { label: 'empty-site', allowedSiteIds: [] },
  ])('denies $label callers before persistent rules execution', async ({ allowedSiteIds }) => {
    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      c.set('auth', {
        scope: 'organization',
        orgId: '11111111-1111-1111-1111-111111111111',
        accessibleOrgIds: ['11111111-1111-1111-1111-111111111111'],
        allowedSiteIds,
        user: { id: 'user-1' },
        canAccessOrg: (orgId: string) => orgId === '11111111-1111-1111-1111-111111111111',
        orgCondition: () => undefined,
      });
      return next();
    });

    const res = await app.request('/logs/correlation/detect', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        ruleIds: ['22222222-2222-4222-8222-222222222222'],
      }),
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({ error: 'Access denied' });
    expect(runCorrelationRulesMock).not.toHaveBeenCalled();
    expect(detectPatternCorrelationMock).not.toHaveBeenCalled();
    expect(enqueueAdHocPatternCorrelationDetectionMock).not.toHaveBeenCalled();
    expect(vi.mocked(db.select)).not.toHaveBeenCalled();
  });

  it('keeps selected-site ad-hoc pattern detection on the separately scoped path', async () => {
    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      c.set('auth', {
        scope: 'organization',
        orgId: '11111111-1111-1111-1111-111111111111',
        accessibleOrgIds: ['11111111-1111-1111-1111-111111111111'],
        allowedSiteIds: ['aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
        user: { id: 'user-1' },
        canAccessOrg: (orgId: string) => orgId === '11111111-1111-1111-1111-111111111111',
        orgCondition: () => undefined,
      });
      return next();
    });

    const res = await app.request('/logs/correlation/detect', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ pattern: 'connection reset by peer' }),
    });

    expect(res.status).toBe(202);
    expect(enqueueAdHocPatternCorrelationDetectionMock).toHaveBeenCalledOnce();
    expect(runCorrelationRulesMock).not.toHaveBeenCalled();
  });

  it('GET /logs/queries returns list of saved queries', async () => {
    listSavedLogSearchQueriesMock.mockResolvedValue([
      { id: 'q-1', name: 'My Query' },
    ]);

    const res = await app.request('/logs/queries');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data).toHaveLength(1);
    expect(body.data[0].id).toBe('q-1');
  });

  it('removes hidden saved-query scope metadata for a restricted reader', async () => {
    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      c.set('auth', {
        scope: 'organization', orgId: '11111111-1111-1111-1111-111111111111',
        allowedSiteIds: ['22222222-2222-4222-8222-222222222222'],
        user: { id: 'user-1' }, canAccessOrg: () => true, orgCondition: () => undefined,
      });
      return next();
    });
    resolveCurrentLogReadDeviceIdsMock.mockResolvedValue(['visible-device']);
    listSavedLogSearchQueriesMock.mockResolvedValue([{
      id: 'query-1', filters: {
        deviceIds: ['visible-device', 'hidden-device'],
        siteIds: ['22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333'],
      },
    }]);
    const res = await app.request('/logs/queries');
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ data: [{ filters: {
      deviceIds: ['visible-device'], siteIds: ['22222222-2222-4222-8222-222222222222'],
    } }] });
  });

  it('preserves an explicit deny-all array when every saved target is hidden', async () => {
    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      c.set('auth', {
        scope: 'organization', orgId: '11111111-1111-1111-1111-111111111111',
        allowedSiteIds: ['22222222-2222-4222-8222-222222222222'],
        user: { id: 'user-1' }, canAccessOrg: () => true, orgCondition: () => undefined,
      });
      return next();
    });
    resolveCurrentLogReadDeviceIdsMock.mockResolvedValue(['visible-device']);
    listSavedLogSearchQueriesMock.mockResolvedValue([{
      id: 'query-hidden', filters: {
        deviceIds: ['hidden-device'], siteIds: ['33333333-3333-4333-8333-333333333333'],
      },
    }]);
    const res = await app.request('/logs/queries');
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toMatchObject({ data: [{ filters: {
      deviceIds: [], siteIds: [],
    } }] });
  });

  it('POST /logs/queries creates a saved query and returns 201', async () => {
    createSavedLogSearchQueryMock.mockResolvedValue({ id: 'new-query-id', name: 'My Search' });

    const res = await app.request('/logs/queries', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'My Search', filters: {} }),
    });

    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.data.id).toBe('new-query-id');
  });

  const saveFilters = (filters: unknown) => app.request('/logs/queries', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'My Search', filters }),
  });

  it.each([
    ['the last hours', { lastHours: 24 }],
    ['a start without an end', { timeRange: { start: '2026-06-01T00:00:00.000Z' } }],
  ])('POST /logs/queries keeps %s as such', async (_name, filters) => {
    createSavedLogSearchQueryMock.mockResolvedValue({ id: 'new-query-id' });
    expect((await saveFilters(filters)).status).toBe(201);
    expect(createSavedLogSearchQueryMock).toHaveBeenLastCalledWith(
      expect.anything(), expect.objectContaining({ filters: expect.objectContaining(filters) }),
    );
  });

  it.each([
    ['both kinds of range', { lastHours: 24, timeRange: { start: '2026-06-01T00:00:00.000Z', end: '2026-06-02T00:00:00.000Z' } }],
    ['no hours', { lastHours: 0 }],
    ['more than a year', { lastHours: 8_761 }],
  ])('POST /logs/queries refuses %s', async (_name, filters) => {
    createSavedLogSearchQueryMock.mockClear();
    expect((await saveFilters(filters)).status).toBe(400);
    expect(createSavedLogSearchQueryMock).not.toHaveBeenCalled();
  });

  it('POST /logs/search returns the time a saved search covered, and only for one', async () => {
    const savedQueryId = '22222222-2222-4222-8222-222222222222';
    const timeRange = { start: '2026-06-09T12:00:00.000Z', end: '2026-06-10T12:00:00.000Z' };
    const later = { start: '2026-06-10T12:00:00.000Z', end: '2026-06-11T12:00:00.000Z' };
    const search = async (body: unknown) => (await app.request('/logs/search', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    })).json();

    getSavedLogSearchQueryMock.mockResolvedValue({ filters: { timeRange } });
    expect((await search({ savedQueryId })).timeRange).toEqual(timeRange);

    // The next page sends the first page's range back, and that one is used.
    getSavedLogSearchQueryMock.mockResolvedValue({ filters: { timeRange: later } });
    expect((await search({ savedQueryId, offset: 100, timeRange })).timeRange).toEqual(timeRange);
    expect(searchFleetLogsMock).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ timeRange, offset: 100 }));

    expect(await search({ timeRange })).not.toHaveProperty('timeRange');
  });

  describe('POST /logs/search with lastHours', () => {
    const post = (body: unknown) => app.request('/logs/search', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    });

    it('searches that many hours up to now, and gives the range for the next page', async () => {
      const before = Date.now();
      const res = await post({ lastHours: 48 });
      expect(res.status).toBe(200);
      const { timeRange } = await res.json();
      const sent = searchFleetLogsMock.mock.calls.at(-1)![1];
      expect(sent.timeRange).toEqual(timeRange);
      expect(sent).not.toHaveProperty('lastHours');
      expect(Date.parse(timeRange.end) - Date.parse(timeRange.start)).toBe(48 * 3_600_000);
      expect(Date.parse(timeRange.end)).toBeGreaterThanOrEqual(before);
    });

    it('goes before the range of a saved search', async () => {
      getSavedLogSearchQueryMock.mockResolvedValue({
        filters: { timeRange: { start: '2026-01-01T00:00:00.000Z', end: '2026-01-02T00:00:00.000Z' } },
      });
      const { timeRange } = await (await post({ savedQueryId: '22222222-2222-4222-8222-222222222222', lastHours: 1 })).json();
      expect(Date.parse(timeRange.end) - Date.parse(timeRange.start)).toBe(3_600_000);
    });

    it.each([
      ['together with timeRange', { lastHours: 24, timeRange: { start: '2026-01-01T00:00:00.000Z', end: '2026-01-02T00:00:00.000Z' } }],
      ['of no hours', { lastHours: 0 }],
      ['over a year', { lastHours: 8_761 }],
      ['inside "filters", as a saved search holds it', { filters: { lastHours: 24 } }],
    ])('refuses one %s', async (_name, body) => {
      searchFleetLogsMock.mockClear();
      expect((await post(body)).status).toBe(400);
      expect(searchFleetLogsMock).not.toHaveBeenCalled();
    });
  });

  it('GET /logs/queries/:id returns 404 when query not found', async () => {
    getSavedLogSearchQueryMock.mockResolvedValue(null);

    const res = await app.request('/logs/queries/44444444-4444-4444-4444-444444444444');
    expect(res.status).toBe(404);
  });

  it('returns 403 when non-owner org-scoped user tries to delete a saved query', async () => {
    getSavedLogSearchQueryByIdMock.mockResolvedValue({
      id: '33333333-3333-3333-3333-333333333333',
      createdBy: 'someone-else',
      isShared: false,
    });
    deleteSavedLogSearchQueryMock.mockResolvedValue(false);

    const res = await app.request('/logs/queries/33333333-3333-3333-3333-333333333333', {
      method: 'DELETE',
    });

    expect(res.status).toBe(403);
  });

  it('returns 404 when detection job is not found', async () => {
    getLogCorrelationDetectionJobMock.mockResolvedValue(null);

    const res = await app.request('/logs/correlation/detect/nonexistent-job');
    expect(res.status).toBe(404);
  });
  describe('a detection job whose authority this server cannot verify', () => {
    function job(requesterId: string, state = 'completed') {
      return {
        id: 'job-earlier', name: 'pattern-detect', state,
        data: {
          type: 'pattern', orgId: '11111111-1111-1111-1111-111111111111',
          pattern: 'panic', isRegex: false, queuedAt: '2026-02-21T19:00:00.000Z',
          authority: { requesterId, fingerprint: 'e'.repeat(64) },
        },
        result: { mode: 'pattern', detected: true, result: { sampleLogs: [{ deviceId: 'd', message: 'line' }], affectedDevices: [] } },
        failedReason: state === 'failed' ? 'Log detection authority is no longer valid' : null,
        attemptsMade: 1, processedOn: null, finishedOn: null,
      };
    }

    it.each(['completed', 'failed', 'waiting'])('answers its requester 410 "run it again" and returns nothing of a %s job', async (state) => {
      getLogCorrelationDetectionJobMock.mockResolvedValue(job('user-1', state));
      isLogReadAuthorityCurrentMock.mockReturnValue(false);

      const res = await app.request('/logs/correlation/detect/job-earlier');
      expect(res.status).toBe(410);
      const body = await res.json();
      expect(body).toEqual({
        error: 'This detection job has expired. Run the detection again.',
        code: 'detection_job_expired',
      });
      expect(isLogReadAuthorityCurrentMock).toHaveBeenCalledWith(job('user-1').data.authority);
      expect(revalidateLogReadAuthorityMock).not.toHaveBeenCalled();
    });

    it('still answers anyone else 404', async () => {
      getLogCorrelationDetectionJobMock.mockResolvedValue(job('other-user'));
      isLogReadAuthorityCurrentMock.mockReturnValue(false);
      expect((await app.request('/logs/correlation/detect/job-earlier')).status).toBe(404);
    });

    it('a job whose authority verifies but is no longer held by its requester stays 404', async () => {
      getLogCorrelationDetectionJobMock.mockResolvedValue(job('user-1'));
      revalidateLogReadAuthorityMock.mockResolvedValue(null);
      expect((await app.request('/logs/correlation/detect/job-earlier')).status).toBe(404);
    });
  });
});
