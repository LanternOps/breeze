import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { Hono } from 'hono';
import { filterRoutes } from './filters';

const FILTER_ID_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const FILTER_ID_2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ORG_ID = '11111111-1111-1111-1111-111111111111';
const ORG_ID_2 = '22222222-2222-2222-2222-222222222222';
const PARTNER_ID = '33333333-3333-3333-3333-333333333333';

vi.mock('../services', () => ({}));

vi.mock('../services/auditEvents', () => ({
  writeRouteAudit: vi.fn()
}));

const { captureMessageMock } = vi.hoisted(() => ({ captureMessageMock: vi.fn() }));
vi.mock('../services/sentry', () => ({ captureMessage: captureMessageMock }));

vi.mock('../services/filterEngine', () => ({
  // Read by the request-rule check (requestRule.ts): no column kind here, so
  // every value is kept as sent.
  columnValueKind: vi.fn(() => null),
  COLUMN_VALUE_PATTERNS: {},
  // Same class identity the route imports, so its `instanceof` check is real.
  FilterQueryTimeoutError: class FilterQueryTimeoutError extends Error {
    readonly code = 'filter_query_timeout';
  },
  FilterValueError: class FilterValueError extends Error {},
  // /preview now validates conditions up front (#1044); default to valid.
  validateFilter: vi.fn(() => ({ valid: true, errors: [] })),
  ALL_ORGS_PREVIEW_TIMEOUT_MS: 2000,
  evaluateFilterInOrgs: vi.fn(),
  evaluateFilterWithPreviewInOrgs: vi.fn(),
  // idsOnly path — returns the complete uncapped id set.
  evaluateFilter: vi.fn().mockResolvedValue({
    deviceIds: Array.from({ length: 250 }, (_, i) => `dev-${i}`),
    totalCount: 250,
    evaluatedAt: new Date('2026-01-01')
  }),
  evaluateFilterWithPreview: vi.fn().mockResolvedValue({
    totalCount: 2,
    devices: [
      { id: 'dev-1', hostname: 'host-1', displayName: 'Host 1', osType: 'linux', status: 'online', lastSeenAt: new Date('2026-01-01') },
      { id: 'dev-2', hostname: 'host-2', displayName: 'Host 2', osType: 'windows', status: 'offline', lastSeenAt: null }
    ],
    evaluatedAt: new Date('2026-01-01')
  })
}));

vi.mock('../db', () => ({
  db: {
    select: vi.fn(),
    insert: vi.fn(),
    update: vi.fn(),
    delete: vi.fn()
  }
,
  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../db/schema', () => ({
  savedFilters: {
    id: 'id',
    orgId: 'orgId',
    name: 'name',
    description: 'description',
    conditions: 'conditions',
    createdBy: 'createdBy',
    createdAt: 'createdAt',
    updatedAt: 'updatedAt'
  }
}));

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', {
      user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
      scope: 'organization',
      orgId: '11111111-1111-1111-1111-111111111111',
      partnerId: null,
      accessibleOrgIds: ['11111111-1111-1111-1111-111111111111'],
      canAccessOrg: (orgId: string) => orgId === '11111111-1111-1111-1111-111111111111'
    });
    return next();
  }),
  requireMfa: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => async (_c: any, next: any) => next()),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requireInteractiveSession: vi.fn(() => async (_c: any, next: any) => next()),
  isInteractiveUserSession: vi.fn(() => true)
}));

import { db } from '../db';
import { authMiddleware } from '../middleware/auth';
import { evaluateFilter, evaluateFilterInOrgs, evaluateFilterWithPreview, evaluateFilterWithPreviewInOrgs, FilterQueryTimeoutError, FilterValueError, validateFilter } from '../services/filterEngine';
import { writeRouteAudit } from '../services/auditEvents';

function makeFilter(overrides: Record<string, unknown> = {}) {
  return {
    id: FILTER_ID_1,
    orgId: ORG_ID,
    name: 'Online Windows',
    description: 'All online Windows devices',
    conditions: { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] },
    createdBy: 'user-123',
    createdAt: new Date('2026-01-01'),
    updatedAt: new Date('2026-01-01'),
    ...overrides
  };
}


describe('filter routes', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
      c.set('auth', {
        user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
        scope: 'organization',
        orgId: ORG_ID,
        partnerId: null,
        accessibleOrgIds: [ORG_ID],
        canAccessOrg: (orgId: string) => orgId === ORG_ID
      });
      return next();
    });
    app = new Hono();
    app.route('/filters', filterRoutes);
  });

  // ----------------------------------------------------------------
  // PATCH /:id - Update saved filter
  // ----------------------------------------------------------------
  describe('PATCH /filters/:id', () => {
    it('should update a saved filter', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([makeFilter()])
          })
        })
      } as any);
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            returning: vi.fn().mockResolvedValue([makeFilter({ name: 'Updated Filter' })])
          })
        })
      } as any);

      const res = await app.request(`/filters/${FILTER_ID_1}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Updated Filter' })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.name).toBe('Updated Filter');
    });

    it('should return 404 for non-existent filter', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([])
          })
        })
      } as any);

      const res = await app.request(`/filters/${FILTER_ID_1}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Updated' })
      });

      expect(res.status).toBe(404);
    });

    it('should reject update for filter in different org', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([makeFilter({ orgId: ORG_ID_2 })])
          })
        })
      } as any);

      const res = await app.request(`/filters/${FILTER_ID_1}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Hack' })
      });

      expect(res.status).toBe(404);
    });
  });

  describe('PATCH /filters/:id with the stored rule sent back (#14387)', () => {
    const STORED = { operator: 'AND', conditions: [
      { field: 'lastSeenAt', operator: 'between', value: { from: '2026-01-01', to: '2026-02-01' }, id: 'row-1' },
      { field: 'siteId', operator: 'equals', value: '' },
    ] };
    const patchWith = async (conditions: unknown) => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([makeFilter({ conditions: STORED })]) }) }),
      } as any);
      vi.mocked(db.update).mockReturnValueOnce({
        set: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([makeFilter({ name: 'Renamed', conditions: STORED })]) }) }),
      } as any);
      vi.mocked(validateFilter).mockClear();
      return app.request(`/filters/${FILTER_ID_1}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ name: 'Renamed', conditions }),
      });
    };

    it('reads the unchanged rule as it was accepted, compared after the body is parsed', async () => {
      const res = await patchWith(STORED);
      expect(res.status).toBe(200);
      expect(vi.mocked(validateFilter)).toHaveBeenCalledWith(expect.anything(), { storedRule: true });
    });

    it('checks a changed rule in full', async () => {
      const res = await patchWith({ ...STORED, conditions: [STORED.conditions[1]] });
      expect(res.status).toBe(200);
      expect(vi.mocked(validateFilter)).toHaveBeenCalled();
      expect(vi.mocked(validateFilter).mock.calls.every(([, options]) => !options?.storedRule)).toBe(true);
    });

    const patchStored = async (stored: unknown, conditions: unknown, saves: boolean) => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ limit: vi.fn().mockResolvedValue([makeFilter({ conditions: stored })]) }) }),
      } as any);
      if (saves) {
        vi.mocked(db.update).mockReturnValueOnce({
          set: vi.fn().mockReturnValue({ where: vi.fn().mockReturnValue({ returning: vi.fn().mockResolvedValue([makeFilter({ conditions })]) }) }),
        } as any);
      }
      vi.mocked(validateFilter).mockClear();
      return app.request(`/filters/${FILTER_ID_1}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ conditions }),
      });
    };

    it('refuses with 400 a range edited to a date the calendar does not have, and writes nothing', async () => {
      // As a save stores it: 2 March to 1 April 2026. 30 February is a
      // different text that a date parser rolls forward to 2 March.
      const valid = { operator: 'AND', conditions: [
        { field: 'lastSeenAt', operator: 'between', value: { from: '2026-03-02T00:00:00.000Z', to: '2026-04-01T00:00:00.000Z' } },
      ] };
      // Stands in for the column check (the integration suite runs the real
      // one): it refuses the text 2026-02-30 wherever the rule holds it, so it
      // refuses only if the text sent, not a date parsed from it, is checked.
      vi.mocked(validateFilter).mockImplementationOnce((filter) => (JSON.stringify(filter).includes('2026-02-30')
        ? { valid: false, errors: ['lastSeenAt between takes dates; "2026-02-30" is not one'] }
        : { valid: true, errors: [] }));
      const edited = { operator: 'AND', conditions: [
        { field: 'lastSeenAt', operator: 'between', value: { from: '2026-02-30', to: '2026-04-01T00:00:00.000Z' } },
      ] };
      const res = await patchStored(valid, edited, false);
      expect(res.status).toBe(400);
      const body = await res.json();
      expect(body.error).toBe('Invalid filter conditions');
      expect(JSON.stringify(body.details)).toContain('2026-02-30');
      expect(vi.mocked(db.update)).not.toHaveBeenCalled();
    });

    it('saves a valid replacement for a stored rule nested deeper than a rule may be, checked in full', async () => {
      let deep: unknown = { field: 'hostname', operator: 'equals', value: 'x' };
      for (let i = 0; i < 20_000; i++) deep = { operator: 'AND', conditions: [deep] };
      const replacement = { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] };
      const res = await patchStored(deep, replacement, true);
      expect(res.status).toBe(200);
      expect(vi.mocked(validateFilter)).toHaveBeenCalledWith(replacement);
      expect(vi.mocked(validateFilter).mock.calls.every(([, options]) => !options?.storedRule)).toBe(true);
      expect(vi.mocked(db.update)).toHaveBeenCalledTimes(1);
    });
  });

  // ----------------------------------------------------------------
  // DELETE /:id - Delete saved filter
  // ----------------------------------------------------------------
  describe('DELETE /filters/:id', () => {
    it('should delete a saved filter', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([makeFilter()])
          })
        })
      } as any);
      vi.mocked(db.delete).mockReturnValueOnce({
        where: vi.fn().mockReturnValue({
          returning: vi.fn().mockResolvedValue([{ id: FILTER_ID_1 }])
        })
      } as any);

      const res = await app.request(`/filters/${FILTER_ID_1}`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.id).toBe(FILTER_ID_1);
    });

    it('should return 404 when deleting non-existent filter', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([])
          })
        })
      } as any);

      const res = await app.request(`/filters/${FILTER_ID_1}`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(404);
    });

    it('should reject deleting filter from different org', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([makeFilter({ orgId: ORG_ID_2 })])
          })
        })
      } as any);

      const res = await app.request(`/filters/${FILTER_ID_1}`, {
        method: 'DELETE',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(404);
    });
  });

  // ----------------------------------------------------------------
  // POST /:id/preview - Preview saved filter
  // ----------------------------------------------------------------
  describe('POST /filters/:id/preview', () => {
    it('should preview matching devices for a saved filter', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([makeFilter()])
          })
        })
      } as any);

      const res = await app.request(`/filters/${FILTER_ID_1}/preview`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.totalCount).toBe(2);
      expect(body.data.devices).toHaveLength(2);
      expect(body.data.evaluatedAt).toBeDefined();
      expect(vi.mocked(evaluateFilterWithPreview)).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ orgId: ORG_ID })
      );
    });

    it('answers 400 naming the field when the stored rule holds a value its column cannot read (#14387)', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([makeFilter()])
          })
        })
      } as any);
      const message = 'siteId equals takes an id; "" is not one';
      vi.mocked(evaluateFilterWithPreview).mockRejectedValueOnce(new FilterValueError(message));

      const res = await app.request(`/filters/${FILTER_ID_1}/preview`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Invalid filter conditions', details: [message] });
    });

    it('refuses with 400 a stored rule nested deeper than a rule may be, without evaluating it (#13435)', async () => {
      let deep: unknown = { field: 'hostname', operator: 'equals', value: 'x' };
      for (let i = 0; i < 20_000; i++) deep = { operator: 'AND', conditions: [deep] };
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([makeFilter({ conditions: deep })])
          })
        })
      } as any);

      const res = await app.request(`/filters/${FILTER_ID_1}/preview`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Invalid filter conditions', details: ['The rule is nested more than 200 levels deep'] });
      expect(vi.mocked(evaluateFilterWithPreview)).not.toHaveBeenCalled();
    });

    it('should return 404 for preview of non-existent filter', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([])
          })
        })
      } as any);

      const res = await app.request(`/filters/${FILTER_ID_1}/preview`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token' }
      });

      expect(res.status).toBe(404);
    });
  });

  // ----------------------------------------------------------------
  // POST /preview - Ad-hoc filter preview
  // ----------------------------------------------------------------
  describe('POST /filters/preview', () => {
    // #14387: a value its column cannot read (a "Site is" chip with no site
    // picked) is a 400 that names the field, never a 500.
    describe('a value its column cannot read', () => {
      const MESSAGE = 'siteId equals takes an id; "" is not one';
      const CONDITIONS = {
        operator: 'AND',
        conditions: [
          { field: 'status', operator: 'equals', value: 'online' },
          { field: 'siteId', operator: 'equals', value: '' },
        ],
      };
      const preview = (body: Record<string, unknown>) => app.request('/filters/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ conditions: CONDITIONS, ...body }),
      });

      it('answers 400 naming the field when validateFilter refuses it', async () => {
        vi.mocked(validateFilter).mockReturnValueOnce({ valid: false, errors: [MESSAGE] });
        const res = await preview({});
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: 'Invalid filter', details: [MESSAGE] });
        expect(evaluateFilterWithPreview).not.toHaveBeenCalled();
      });

      it('answers 400 naming the field when the engine refuses it on the enriched preview', async () => {
        vi.mocked(evaluateFilterWithPreview).mockRejectedValueOnce(new FilterValueError(MESSAGE));
        const res = await preview({});
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: 'Invalid filter', details: [MESSAGE] });
      });

      it('answers 400 naming the field when the engine refuses it on the idsOnly preview', async () => {
        vi.mocked(evaluateFilter).mockRejectedValueOnce(new FilterValueError(MESSAGE));
        const res = await preview({ idsOnly: true });
        expect(res.status).toBe(400);
        expect(await res.json()).toEqual({ error: 'Invalid filter', details: [MESSAGE] });
      });
    });

    it('should evaluate ad-hoc filter conditions', async () => {
      const res = await app.request('/filters/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          conditions: { operator: 'AND', conditions: [{ field: 'status', operator: 'equals', value: 'online' }] }
        })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.totalCount).toBe(2);
      expect(body.data.devices).toHaveLength(2);
      expect(body.data.evaluatedAt).toBeDefined();
    });

    it('scopes the count to a pinned ?orgId= instead of spanning all accessible orgs', async () => {
      // Partner user who can see two orgs. Without a pinned orgId the preview
      // sums both (2 + 2 = 4); with ?orgId= it must evaluate only that org.
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
          scope: 'partner',
          orgId: null,
          partnerId: PARTNER_ID,
          accessibleOrgIds: [ORG_ID, ORG_ID_2],
          canAccessOrg: (orgId: string) => orgId === ORG_ID || orgId === ORG_ID_2
        });
        return next();
      });

      const res = await app.request(`/filters/preview?orgId=${ORG_ID}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          conditions: { operator: 'AND', conditions: [{ field: 'status', operator: 'equals', value: 'offline' }] }
        })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.totalCount).toBe(2); // one org, not both
      expect(evaluateFilterWithPreview).toHaveBeenCalledTimes(1);
      expect(evaluateFilterWithPreview).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ orgId: ORG_ID })
      );
    });

    // #9933: the dynamic-group builder previews through this endpoint and asks
    // for removed devices to be left out; every other caller (device list
    // "show removed", targeting pickers) keeps today's population.
    it('passes excludeDecommissioned through to the engine only when the body asks for it', async () => {
      const conditions = { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] };
      const post = (body: Record<string, unknown>) => app.request(`/filters/preview?orgId=${ORG_ID}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({ conditions, ...body })
      });

      expect((await post({ excludeDecommissioned: true })).status).toBe(200);
      expect(evaluateFilterWithPreview).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ orgId: ORG_ID, excludeDecommissioned: true })
      );

      expect((await post({})).status).toBe(200);
      expect(vi.mocked(evaluateFilterWithPreview).mock.lastCall?.[1]?.excludeDecommissioned).toBeFalsy();

      expect((await post({ excludeDecommissioned: true, idsOnly: true })).status).toBe(200);
      expect(evaluateFilter).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ orgId: ORG_ID, excludeDecommissioned: true })
      );
    });

    it('rejects a pinned ?orgId= the caller cannot access with 403', async () => {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
          scope: 'partner',
          orgId: null,
          partnerId: PARTNER_ID,
          accessibleOrgIds: [ORG_ID],
          canAccessOrg: (orgId: string) => orgId === ORG_ID
        });
        return next();
      });

      const res = await app.request(`/filters/preview?orgId=${ORG_ID_2}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          conditions: { operator: 'AND', conditions: [{ field: 'status', operator: 'equals', value: 'offline' }] }
        })
      });

      expect(res.status).toBe(403);
      expect(evaluateFilterWithPreview).not.toHaveBeenCalled();
    });

    it('idsOnly returns ALL matching device ids uncapped (>100) and skips the preview path', async () => {
      const res = await app.request('/filters/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          conditions: { operator: 'AND', conditions: [{ field: 'status', operator: 'equals', value: 'online' }] },
          idsOnly: true
        })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      // 250 matches — well past the 100-row preview cap (the bug this guards).
      expect(body.data.totalCount).toBe(250);
      expect(body.data.deviceIds).toHaveLength(250);
      expect(body.data.deviceIds[0]).toBe('dev-0');
      expect(body.data.deviceIds[249]).toBe('dev-249');
      // ids only — no per-device enrichment payload.
      expect(body.data.devices).toBeUndefined();
      expect(evaluateFilter).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ orgId: ORG_ID })
      );
      expect(evaluateFilterWithPreview).not.toHaveBeenCalled();
    });

    it('idsOnly aggregates ids across all accessible orgs for partner scope', async () => {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
          scope: 'partner',
          orgId: null,
          partnerId: PARTNER_ID,
          accessibleOrgIds: [ORG_ID, ORG_ID_2],
          canAccessOrg: (orgId: string) => orgId === ORG_ID || orgId === ORG_ID_2
        });
        return next();
      });

      // One query for both orgs ran out of time, so each org is asked in turn.
      vi.mocked(evaluateFilterInOrgs).mockRejectedValueOnce(new FilterQueryTimeoutError());
      const res = await app.request('/filters/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          conditions: { operator: 'AND', conditions: [{ field: 'status', operator: 'equals', value: 'online' }] },
          idsOnly: true
        })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.totalCount).toBe(500); // 250 per org, both orgs, uncapped
      expect(body.data.deviceIds).toHaveLength(500);
      expect(evaluateFilter).toHaveBeenCalledTimes(2);
    });

    it('keeps the existing capped preview behavior when idsOnly is not set', async () => {
      // Engine reports 150 matches and (hypothetically) returns 150 rows; the
      // route must still trim the payload to the requested limit.
      vi.mocked(evaluateFilterWithPreview).mockResolvedValueOnce({
        totalCount: 150,
        devices: Array.from({ length: 150 }, (_, i) => ({
          id: `dev-${i}`, hostname: `host-${i}`, displayName: null, osType: 'linux', status: 'online', lastSeenAt: null
        })),
        evaluatedAt: new Date('2026-01-01')
      } as any);

      const res = await app.request('/filters/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          conditions: { operator: 'AND', conditions: [{ field: 'status', operator: 'equals', value: 'online' }] },
          limit: 100
        })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.totalCount).toBe(150); // true count still reported
      expect(body.data.devices).toHaveLength(100); // payload capped
      expect(evaluateFilterWithPreview).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ orgId: ORG_ID, previewLimit: 100 })
      );
      expect(evaluateFilter).not.toHaveBeenCalled();
    });

    it('still rejects a non-idsOnly limit above 100', async () => {
      const res = await app.request('/filters/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          conditions: { operator: 'AND', conditions: [{ field: 'status', operator: 'equals', value: 'online' }] },
          limit: 500
        })
      });

      expect(res.status).toBe(400);
    });

    it('idsOnly returns an empty id set when user has no org access', async () => {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
          scope: 'organization',
          orgId: null,
          partnerId: null,
          accessibleOrgIds: [],
          canAccessOrg: () => false
        });
        return next();
      });

      const res = await app.request('/filters/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          conditions: { operator: 'AND', conditions: [{ field: 'status', operator: 'equals', value: 'online' }] },
          idsOnly: true
        })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.totalCount).toBe(0);
      expect(body.data.deviceIds).toEqual([]);
    });

    it('should return empty when user has no org access', async () => {
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
          scope: 'organization',
          orgId: null,
          partnerId: null,
          accessibleOrgIds: [],
          canAccessOrg: () => false
        });
        return next();
      });

      const res = await app.request('/filters/preview', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
        body: JSON.stringify({
          conditions: { operator: 'AND', conditions: [{ field: 'status', operator: 'equals', value: 'online' }] }
        })
      });

      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data.totalCount).toBe(0);
    });
  });

  /**
   * #5181 / BREEZE-2C. `withFilterStatementTimeout`'s 500ms bound is the
   * protection against a pathological filter, but it surfaced as a 500 plus an
   * anonymous error-level Sentry event — so the intended guard was
   * indistinguishable from a fault, and the user got no usable advice.
   */
  describe('filter preview statement_timeout (#5181)', () => {
    const CONDITIONS = { operator: 'AND', conditions: [{ field: 'status', operator: 'equals', value: 'online' }] };

    // The Sentry report is throttled to one event per minute PER PROCESS, and
    // that throttle is module-level state shared by every test in this file.
    // Without a monotonic clock only the first test here would see a
    // captureMessage and the rest would fail for the wrong reason, so step the
    // clock past the window before each one. This is also the only thing
    // proving the throttle is keyed on elapsed time rather than being a
    // fire-once latch.
    let clock = new Date('2026-09-07T12:00:00.000Z').getTime();
    beforeEach(() => {
      clock += 10 * 60_000;
      vi.useFakeTimers();
      vi.setSystemTime(clock);
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    const preview = (body: Record<string, unknown>, path = '/filters/preview') => app.request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
      body: JSON.stringify(body)
    });

    const expectTimeoutResponse = async (res: Response) => {
      expect(res.status).toBe(422);
      expect(await res.json()).toEqual({
        error: 'Filter preview took too long to run. Narrow the filter and try again.',
        code: 'filter_query_timeout'
      });
      expect(captureMessageMock).toHaveBeenCalledTimes(1);
      expect(captureMessageMock).toHaveBeenCalledWith(expect.any(String), {
        eventCode: 'filter_preview_statement_timeout',
        level: 'warning',
        tags: { pg_code: '57014' }
      });
    };

    it('answers 422 and reports a warning when the enriched preview times out', async () => {
      vi.mocked(evaluateFilterWithPreview).mockRejectedValueOnce(new FilterQueryTimeoutError());

      await expectTimeoutResponse(await preview({ conditions: CONDITIONS }));
    });

    it('answers 422 and reports a warning when the idsOnly preview times out', async () => {
      vi.mocked(evaluateFilter).mockRejectedValueOnce(new FilterQueryTimeoutError());

      await expectTimeoutResponse(await preview({ conditions: CONDITIONS, idsOnly: true }));
    });

    it('answers 422 and reports a warning when a saved-filter preview times out', async () => {
      vi.mocked(db.select).mockReturnValueOnce({
        from: vi.fn().mockReturnValue({
          where: vi.fn().mockReturnValue({
            limit: vi.fn().mockResolvedValue([makeFilter()])
          })
        })
      } as any);
      vi.mocked(evaluateFilterWithPreview).mockRejectedValueOnce(new FilterQueryTimeoutError());

      await expectTimeoutResponse(await preview({}, `/filters/${FILTER_ID_1}/preview`));
    });

    it('abandons the whole multi-org preview when a LATER org times out, never returning org 1 as a complete result', async () => {
      // The loop is all-or-nothing by design: a partial device list rendered as
      // a 200 would silently under-report the fleet, which is worse than a 422.
      // Guards against a well-meaning `continue` past the failing org.
      vi.mocked(authMiddleware).mockImplementation((c: any, next: any) => {
        c.set('auth', {
          user: { id: 'user-123', email: 'test@example.com', name: 'Test User' },
          scope: 'partner',
          orgId: null,
          partnerId: PARTNER_ID,
          accessibleOrgIds: [ORG_ID, ORG_ID_2],
          canAccessOrg: (orgId: string) => orgId === ORG_ID || orgId === ORG_ID_2
        });
        return next();
      });
      vi.mocked(evaluateFilterInOrgs).mockRejectedValueOnce(new FilterQueryTimeoutError());
      vi.mocked(evaluateFilter)
        .mockResolvedValueOnce({ deviceIds: ['dev-a'], totalCount: 1, evaluatedAt: new Date('2026-01-01') } as any)
        .mockRejectedValueOnce(new FilterQueryTimeoutError());

      const res = await preview({ conditions: CONDITIONS, idsOnly: true });

      expect(evaluateFilter).toHaveBeenCalledTimes(2);
      await expectTimeoutResponse(res);
      // Nothing partial leaked, and the abandoned preview writes no audit row.
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });

    it('lets any other engine failure keep its existing 500 path, unreported as a warning', async () => {
      const boom = new Error('relation does not exist');
      vi.mocked(evaluateFilterWithPreview).mockRejectedValueOnce(boom);

      // Hono's default onError turns it into a 500 — the pre-existing path,
      // and specifically NOT the 422 the timeout branch produces.
      expect((await preview({ conditions: CONDITIONS })).status).toBe(500);
      expect(captureMessageMock).not.toHaveBeenCalled();
    });
  });

});
