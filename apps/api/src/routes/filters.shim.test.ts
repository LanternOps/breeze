/**
 * The `/filters` compatibility shim (#13184, contract C8): converted saved
 * filters are served from their device group (same id), writes to a
 * converted row answer 410 (404 when its group is gone or hidden, as GET),
 * a write that loses a race with the conversion answers 410 instead of
 * landing on the old rule, POST and PATCH validate the rule,
 * and every CRUD route carries `Deprecation: true` (ad-hoc POST /preview
 * does not). Real Postgres coverage: savedFilterShim.integration.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import { ERROR_CODES } from '@breeze/shared';
import { filterRoutes, SAVED_FILTER_SHIM_SUNSET } from './filters';

// The W6b release that removes the shim (#13194 W6a; date not yet ruled by the owner).
const SUNSET = 'Sun, 31 Jan 2027 23:59:59 GMT';

const FILTER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const FILTER_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ORG_ID = '11111111-1111-1111-1111-111111111111';
const SITE_ID = '44444444-4444-4444-8444-444444444444';

vi.mock('../services', () => ({}));

vi.mock('../services/auditEvents', () => ({
  writeRouteAudit: vi.fn()
}));

vi.mock('../services/filterEngine', () => ({
  // Read by the request-rule check (requestRule.ts): no column kind here, so
  // every value is kept as sent.
  columnValueKind: vi.fn(() => null),
  COLUMN_VALUE_PATTERNS: {},
  FilterQueryTimeoutError: class FilterQueryTimeoutError extends Error {},
  validateFilter: vi.fn(() => ({ valid: true, errors: [] })),
  evaluateFilter: vi.fn().mockResolvedValue({ deviceIds: [], totalCount: 0, evaluatedAt: new Date('2026-01-01') }),
  evaluateFilterWithPreview: vi.fn().mockResolvedValue({
    totalCount: 1,
    devices: [{ id: 'dev-1', hostname: 'host-1', displayName: null, osType: 'linux', status: 'online', lastSeenAt: null }],
    evaluatedAt: new Date('2026-01-01')
  })
}));

vi.mock('../db', () => ({
  db: { select: vi.fn(), insert: vi.fn(), update: vi.fn(), delete: vi.fn() },
  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../db/schema', () => ({
  savedFilters: {
    id: 'id', orgId: 'orgId', name: 'name', description: 'description', conditions: 'conditions',
    createdBy: 'createdBy', createdAt: 'createdAt', updatedAt: 'updatedAt', convertedAt: 'convertedAt'
  },
  deviceGroups: {
    id: 'group.id', orgId: 'group.orgId', siteId: 'group.siteId', name: 'group.name', description: 'group.description',
    filterConditions: 'group.filterConditions', createdBy: 'group.createdBy', createdAt: 'group.createdAt', updatedAt: 'group.updatedAt'
  }
}));

// Same semantics as the real export: a site-restricted caller sees only
// groups bound to an allowed site, never an org-wide (siteId null) group.
vi.mock('./groups', () => ({
  groupSiteAllowed: (group: { siteId: string | null }, perms: { allowedSiteIds?: string[] } | undefined) =>
    !perms?.allowedSiteIds || (typeof group.siteId === 'string' && perms.allowedSiteIds.includes(group.siteId))
}));

let permissions: { allowedSiteIds?: string[] } | undefined;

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
    c.set('permissions', permissions);
    return next();
  }),
  requireMfa: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => async (_c: any, next: any) => next()),
  requireScope: vi.fn(() => async (_c: any, next: any) => next())
}));

import { db } from '../db';
import { evaluateFilterWithPreview, validateFilter } from '../services/filterEngine';
import { writeRouteAudit } from '../services/auditEvents';

const RULE = { operator: 'AND', conditions: [{ field: 'osType', operator: 'equals', value: 'windows' }] };
const GROUP_RULE = { operator: 'AND', conditions: [{ field: 'hostname', operator: 'startsWith', value: 'web-' }] };

function savedRow(overrides: Record<string, unknown> = {}) {
  return {
    id: FILTER_A, orgId: ORG_ID, name: 'Windows', description: 'All Windows', conditions: RULE,
    createdBy: 'user-123', createdAt: new Date('2026-01-01'), updatedAt: new Date('2026-01-01'), convertedAt: null,
    ...overrides
  };
}

function groupRow(overrides: Record<string, unknown> = {}) {
  return {
    id: FILTER_B, orgId: ORG_ID, siteId: null, name: 'Renamed group', description: 'Now a group', filterConditions: GROUP_RULE,
    createdBy: 'user-9', createdAt: new Date('2026-01-05'), updatedAt: new Date('2026-02-01'),
    ...overrides
  };
}

/** One `db.select()` whose `where` resolves to `rows`, directly or through `.limit` / `.orderBy`. */
function selectOnce(rows: unknown[]) {
  const where = vi.fn(() => Object.assign(Promise.resolve(rows), {
    limit: vi.fn(async () => rows),
    orderBy: vi.fn(async () => rows)
  }));
  vi.mocked(db.select).mockReturnValueOnce({ from: vi.fn(() => ({ where })) } as any);
  return where;
}

function updateOnce(rows: unknown[]) {
  const where = vi.fn(() => ({ returning: vi.fn(async () => rows) }));
  vi.mocked(db.update).mockReturnValueOnce({ set: vi.fn(() => ({ where })) } as any);
  return where;
}

function deleteOnce(rows: unknown[]) {
  const where = vi.fn(() => ({ returning: vi.fn(async () => rows) }));
  vi.mocked(db.delete).mockReturnValueOnce({ where } as any);
  return where;
}

/**
 * The text that follows `column` in the drizzle predicate on it (` is null`,
 * ` is not null`, ` = `), or null when no predicate names the column.
 */
function predicateOn(node: unknown, column: string, seen = new Set<unknown>()): string | null {
  if (!node || typeof node !== 'object' || seen.has(node)) return null;
  seen.add(node);
  const chunks = (node as { queryChunks?: unknown[] }).queryChunks;
  if (Array.isArray(chunks)) {
    const at = chunks.indexOf(column);
    if (at >= 0) {
      const next = chunks[at + 1] as { value?: unknown } | undefined;
      return Array.isArray(next?.value) ? next.value.join('') : null;
    }
  }
  for (const value of Object.values(node as Record<string, unknown>)) {
    const found = predicateOn(value, column, seen);
    if (found !== null) return found;
  }
  return null;
}

const json = (body: unknown) => ({
  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
  body: JSON.stringify(body)
});

describe('/filters compatibility shim', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    // Drop any queued once-results a previous test left unconsumed.
    for (const fn of [db.select, db.insert, db.update, db.delete]) vi.mocked(fn).mockReset();
    vi.mocked(validateFilter).mockReturnValue({ valid: true, errors: [] });
    permissions = undefined;
    app = new Hono();
    app.route('/filters', filterRoutes);
  });

  describe('GET /filters', () => {
    it('merges converted rows from their group, flags every row, and orders by createdAt desc', async () => {
      selectOnce([savedRow(), savedRow({ id: FILTER_B, name: 'Old name', conditions: RULE, convertedAt: new Date('2026-01-06') })]);
      selectOnce([groupRow()]);

      const res = await app.request('/filters', { headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(200);
      expect(res.headers.get('Deprecation')).toBe('true');
      expect(res.headers.get('Sunset')).toBe(SUNSET);
      const body = await res.json();
      expect(body.total).toBe(2);
      expect(body.data[0]).toMatchObject({
        id: FILTER_B, orgId: ORG_ID, name: 'Renamed group', description: 'Now a group', conditions: GROUP_RULE,
        createdBy: 'user-9', createdAt: '2026-01-05T00:00:00.000Z', updatedAt: '2026-02-01T00:00:00.000Z', converted: true
      });
      expect(body.data[1]).toMatchObject({ id: FILTER_A, name: 'Windows', conditions: RULE, converted: false });
    });

    it('omits a converted row whose group is gone', async () => {
      selectOnce([savedRow(), savedRow({ id: FILTER_B, convertedAt: new Date('2026-01-06') })]);
      selectOnce([]);

      const body = await (await app.request('/filters', { headers: { Authorization: 'Bearer token' } })).json();

      expect(body.data.map((row: { id: string }) => row.id)).toEqual([FILTER_A]);
      expect(body.total).toBe(1);
    });

    it('omits a converted (org-wide) group from a site-restricted caller', async () => {
      permissions = { allowedSiteIds: [SITE_ID] };
      selectOnce([savedRow(), savedRow({ id: FILTER_B, convertedAt: new Date('2026-01-06') })]);
      selectOnce([groupRow()]);

      const body = await (await app.request('/filters', { headers: { Authorization: 'Bearer token' } })).json();

      expect(body.data.map((row: { id: string }) => row.id)).toEqual([FILTER_A]);
    });

    it('applies search to the group\'s current name', async () => {
      selectOnce([savedRow(), savedRow({ id: FILTER_B, name: 'Old name', convertedAt: new Date('2026-01-06') })]);
      selectOnce([groupRow()]);

      const body = await (await app.request('/filters?search=renamed', { headers: { Authorization: 'Bearer token' } })).json();

      expect(body.data.map((row: { id: string }) => row.id)).toEqual([FILTER_B]);
    });
  });

  describe('GET /filters/:id', () => {
    it('serves a converted row from its group', async () => {
      selectOnce([savedRow({ id: FILTER_B, convertedAt: new Date('2026-01-06') })]);
      selectOnce([groupRow()]);

      const res = await app.request(`/filters/${FILTER_B}`, { headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(200);
      expect(res.headers.get('Deprecation')).toBe('true');
      expect(res.headers.get('Sunset')).toBe(SUNSET);
      expect((await res.json()).data).toMatchObject({ id: FILTER_B, name: 'Renamed group', conditions: GROUP_RULE, converted: true });
    });

    it('answers 404 when the converted row\'s group is gone', async () => {
      selectOnce([savedRow({ id: FILTER_B, convertedAt: new Date('2026-01-06') })]);
      selectOnce([]);

      const res = await app.request(`/filters/${FILTER_B}`, { headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'Saved filter not found' });
    });
  });

  describe('POST /filters', () => {
    it('refuses invalid conditions with 400 and writes nothing', async () => {
      vi.mocked(validateFilter).mockReturnValue({ valid: false, errors: ['Unknown field: nope'] });

      const res = await app.request('/filters', { method: 'POST', ...json({ name: 'Bad', conditions: RULE }) });

      expect(res.status).toBe(400);
      expect(res.headers.get('Deprecation')).toBe('true');
      expect(res.headers.get('Sunset')).toBe(SUNSET);
      expect(await res.json()).toEqual({ error: 'Invalid filter conditions', details: ['Unknown field: nope'] });
      expect(db.insert).not.toHaveBeenCalled();
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });

    it('creates a valid filter as before, flagged unconverted', async () => {
      vi.mocked(db.insert).mockReturnValueOnce({
        values: vi.fn(() => ({ returning: vi.fn(async () => [savedRow()]) }))
      } as any);

      const res = await app.request('/filters', { method: 'POST', ...json({ name: 'Windows', conditions: RULE }) });

      expect(res.status).toBe(201);
      expect((await res.json()).data).toMatchObject({ id: FILTER_A, converted: false });
    });
  });

  describe('PATCH /filters/:id', () => {
    it('answers 410 with SAVED_FILTER_CONVERTED for a converted row and writes nothing', async () => {
      selectOnce([savedRow({ id: FILTER_B, convertedAt: new Date('2026-01-06') })]);
      selectOnce([groupRow()]);

      const res = await app.request(`/filters/${FILTER_B}`, { method: 'PATCH', ...json({ name: 'x' }) });

      expect(res.status).toBe(410);
      expect(res.headers.get('Deprecation')).toBe('true');
      expect(res.headers.get('Sunset')).toBe(SUNSET);
      expect(await res.json()).toEqual({
        error: 'This saved filter is now a device group. Edit or delete it under /groups.',
        code: ERROR_CODES.SAVED_FILTER_CONVERTED,
        groupId: FILTER_B
      });
      expect(db.update).not.toHaveBeenCalled();
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });

    it('answers 404, as GET does, for a converted row whose group is gone or hidden, and writes nothing', async () => {
      selectOnce([savedRow({ id: FILTER_B, convertedAt: new Date('2026-01-06') })]);
      selectOnce([]);

      const res = await app.request(`/filters/${FILTER_B}`, { method: 'PATCH', ...json({ name: 'x' }) });

      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: 'Saved filter not found' });
      expect(db.update).not.toHaveBeenCalled();
    });

    it('refuses invalid conditions with 400, as POST does, and writes nothing', async () => {
      selectOnce([savedRow()]);
      vi.mocked(validateFilter).mockReturnValue({ valid: false, errors: ['Unknown field: nope'] });

      const res = await app.request(`/filters/${FILTER_A}`, { method: 'PATCH', ...json({ conditions: RULE }) });

      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'Invalid filter conditions', details: ['Unknown field: nope'] });
      expect(db.update).not.toHaveBeenCalled();
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });

    it('does not validate when the PATCH carries no conditions', async () => {
      selectOnce([savedRow()]);
      updateOnce([savedRow({ name: 'New' })]);
      vi.mocked(validateFilter).mockReturnValue({ valid: false, errors: ['would refuse'] });

      const res = await app.request(`/filters/${FILTER_A}`, { method: 'PATCH', ...json({ name: 'New' }) });

      expect(res.status).toBe(200);
      expect(validateFilter).not.toHaveBeenCalled();
    });

    it('updates only a row that is still unconverted', async () => {
      selectOnce([savedRow()]);
      const where = updateOnce([savedRow({ name: 'New' })]);

      const res = await app.request(`/filters/${FILTER_A}`, { method: 'PATCH', ...json({ name: 'New' }) });

      expect(res.status).toBe(200);
      expect((await res.json()).data).toMatchObject({ name: 'New', converted: false });
      expect(predicateOn((where.mock.calls as unknown[][])[0]?.[0], 'convertedAt')).toBe(' is null');
    });

    it('answers 410 when the row converted between the read and the write', async () => {
      selectOnce([savedRow()]);
      updateOnce([]);
      selectOnce([{ id: FILTER_A, convertedAt: new Date('2026-01-06') }]);
      selectOnce([groupRow({ id: FILTER_A })]);

      const res = await app.request(`/filters/${FILTER_A}`, { method: 'PATCH', ...json({ name: 'New' }) });

      expect(res.status).toBe(410);
      expect((await res.json()).code).toBe(ERROR_CODES.SAVED_FILTER_CONVERTED);
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });

    it('answers 404 when the row converted between the read and the write and its group is not visible', async () => {
      permissions = { allowedSiteIds: [SITE_ID] };
      selectOnce([savedRow()]);
      updateOnce([]);
      selectOnce([{ id: FILTER_A, convertedAt: new Date('2026-01-06') }]);
      selectOnce([groupRow({ id: FILTER_A })]);

      const res = await app.request(`/filters/${FILTER_A}`, { method: 'PATCH', ...json({ name: 'New' }) });

      expect(res.status).toBe(404);
    });

    it('answers 404 when the row is gone by the write', async () => {
      selectOnce([savedRow()]);
      updateOnce([]);
      selectOnce([]);

      const res = await app.request(`/filters/${FILTER_A}`, { method: 'PATCH', ...json({ name: 'New' }) });

      expect(res.status).toBe(404);
    });
  });

  describe('DELETE /filters/:id', () => {
    it('answers 410 with SAVED_FILTER_CONVERTED for a converted row and deletes nothing', async () => {
      selectOnce([savedRow({ id: FILTER_B, convertedAt: new Date('2026-01-06') })]);
      selectOnce([groupRow()]);

      const res = await app.request(`/filters/${FILTER_B}`, { method: 'DELETE', headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(410);
      expect(await res.json()).toMatchObject({ code: ERROR_CODES.SAVED_FILTER_CONVERTED, groupId: FILTER_B });
      expect(db.delete).not.toHaveBeenCalled();
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });

    it('deletes only a row that is still unconverted', async () => {
      selectOnce([savedRow()]);
      const where = deleteOnce([{ id: FILTER_A }]);

      const res = await app.request(`/filters/${FILTER_A}`, { method: 'DELETE', headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(200);
      expect(res.headers.get('Deprecation')).toBe('true');
      expect(res.headers.get('Sunset')).toBe(SUNSET);
      expect(predicateOn((where.mock.calls as unknown[][])[0]?.[0], 'convertedAt')).toBe(' is null');
    });

    it('answers 404 for a converted row whose group is gone and deletes nothing', async () => {
      selectOnce([savedRow({ id: FILTER_B, convertedAt: new Date('2026-01-06') })]);
      selectOnce([]);

      const res = await app.request(`/filters/${FILTER_B}`, { method: 'DELETE', headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(404);
      expect(db.delete).not.toHaveBeenCalled();
    });

    it('answers 410 when the row converted between the read and the delete', async () => {
      selectOnce([savedRow()]);
      deleteOnce([]);
      selectOnce([{ id: FILTER_A, convertedAt: new Date('2026-01-06') }]);
      selectOnce([groupRow({ id: FILTER_A })]);

      const res = await app.request(`/filters/${FILTER_A}`, { method: 'DELETE', headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(410);
      expect(writeRouteAudit).not.toHaveBeenCalled();
    });

    it('answers 404 when the row converted between the read and the delete and its group is gone', async () => {
      selectOnce([savedRow()]);
      deleteOnce([]);
      selectOnce([{ id: FILTER_A, convertedAt: new Date('2026-01-06') }]);
      selectOnce([]);

      const res = await app.request(`/filters/${FILTER_A}`, { method: 'DELETE', headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(404);
    });
  });

  describe('POST /filters/:id/preview', () => {
    it('previews the group\'s rule for a converted row', async () => {
      selectOnce([savedRow({ id: FILTER_B, convertedAt: new Date('2026-01-06') })]);
      selectOnce([groupRow()]);

      const res = await app.request(`/filters/${FILTER_B}/preview`, { method: 'POST', headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(200);
      expect(res.headers.get('Deprecation')).toBe('true');
      expect(res.headers.get('Sunset')).toBe(SUNSET);
      expect(vi.mocked(evaluateFilterWithPreview).mock.calls[0]?.[0]).toEqual(GROUP_RULE);
      expect(vi.mocked(evaluateFilterWithPreview).mock.calls[0]?.[1]).toMatchObject({ orgId: ORG_ID });
    });

    it('answers 404 for a converted row whose group the caller may not see', async () => {
      permissions = { allowedSiteIds: [SITE_ID] };
      selectOnce([savedRow({ id: FILTER_B, convertedAt: new Date('2026-01-06') })]);
      selectOnce([groupRow()]);

      const res = await app.request(`/filters/${FILTER_B}/preview`, { method: 'POST', headers: { Authorization: 'Bearer token' } });

      expect(res.status).toBe(404);
      expect(evaluateFilterWithPreview).not.toHaveBeenCalled();
    });
  });

  describe('filter request limits', () => {
    const leaf = { field: 'osType', operator: 'equals', value: 'windows' };
    const tooMany = { operator: 'AND', conditions: Array.from({ length: 501 }, () => leaf) };
    // Written as text: JSON.stringify itself overflows the stack at this depth.
    const tooDeepText =
      '{"operator":"OR","conditions":['.repeat(10_000) + JSON.stringify({ operator: 'AND', conditions: [leaf] }) + ']}'.repeat(10_000);

    it.each([['501 conditions', JSON.stringify(tooMany)], ['10,000 nested groups', tooDeepText]])(
      'POST /filters/preview answers 400 FILTER_TOO_LARGE for %s, before validating or evaluating',
      async (_label, conditionsText) => {
        const res = await app.request('/filters/preview', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
          body: `{"conditions":${conditionsText},"idsOnly":true}`,
        });

        expect(res.status).toBe(400);
        expect((await res.json()).code).toBe('FILTER_TOO_LARGE');
        expect(validateFilter).not.toHaveBeenCalled();
        expect(evaluateFilterWithPreview).not.toHaveBeenCalled();
      },
    );

    it('POST /filters/preview still takes 500 conditions', async () => {
      const conditions = { operator: 'AND', conditions: Array.from({ length: 500 }, () => leaf) };
      const res = await app.request('/filters/preview', { method: 'POST', ...json({ conditions }) });
      expect(res.status).toBe(200);
    });

    it('POST /filters answers 400 FILTER_TOO_LARGE for 501 conditions', async () => {
      const res = await app.request('/filters', { method: 'POST', ...json({ name: 'Too many', conditions: tooMany }) });

      expect(res.status).toBe(400);
      expect((await res.json()).code).toBe('FILTER_TOO_LARGE');
      expect(db.insert).not.toHaveBeenCalled();
    });
  });

  it('ad-hoc POST /filters/preview carries no Deprecation header', async () => {
    const res = await app.request('/filters/preview', { method: 'POST', ...json({ conditions: RULE }) });

    expect(res.status).toBe(200);
    expect(res.headers.get('Deprecation')).toBeNull();
    expect(res.headers.get('Sunset')).toBeNull();
  });

  it('the Sunset date is one HTTP-date constant, 2027-01-31 (#13194 W6a)', () => {
    expect(SAVED_FILTER_SHIM_SUNSET).toBe(SUNSET);
    expect(new Date(SAVED_FILTER_SHIM_SUNSET).toISOString()).toBe('2027-01-31T23:59:59.000Z');
    expect(new Date(SAVED_FILTER_SHIM_SUNSET).toUTCString()).toBe(SAVED_FILTER_SHIM_SUNSET);
  });
});
