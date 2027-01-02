// apps/api/src/routes/backup/health.test.ts
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const SITE_A = '11111111-1111-4111-8111-111111111111';

const listMock = vi.fn();
const summarizeMock = vi.fn();
const orderedMock = vi.fn();
const selectMock = vi.fn();

vi.mock('../../services/backupHealthReadModel', () => ({
  listBackupHealthRows: (...a: unknown[]) => listMock(...(a as [])),
  listOrderedBackupHealth: (...a: unknown[]) => orderedMock(...(a as [])),
  summarizeBackupHealth: (...a: unknown[]) => summarizeMock(...(a as [])),
}));
vi.mock('../../middleware/auth', () => ({ requirePermission: vi.fn(() => (c: any, next: any) => next()) }));
vi.mock('../../db', () => ({ db: { select: (...a: unknown[]) => selectMock(...(a as [])) } }));
vi.mock('../../db/schema', () => ({
  backupProviderConnections: { provider: 'bpn.provider', partnerId: 'bpn.partner_id', isActive: 'bpn.is_active', lastSyncUnmappedDevices: 'bpn.last_sync_unmapped_devices', lastSyncAt: 'bpn.last_sync_at', syncIntervalMinutes: 'bpn.sync_interval_minutes' },
}));
vi.mock('drizzle-orm', () => ({
  and: (...c: unknown[]) => ({ op: 'and', conditions: c.filter(Boolean) }),
  eq: (column: unknown, value: unknown) => ({ op: 'eq', column, value }),
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({ op: 'sql', strings, values }),
}));

import { backupHealthRoutes } from './health';
import { encodeOrderedCursor } from '../../services/backupHealthOrder';
import { encodeBackupHealthCursor } from '../../services/backupHealthCursor';

const emptySummary = {
  endpoints: { total: 0, covered: 0, uncovered: 0 },
  providerOnly: 0, m365Accounts: 0,
  byStatus: {}, byHealth: {}, byRecency: {},
};

let authState: any;
let permissionsState: any;

function chain(rows: unknown[]) {
  const c: Record<string, any> = {};
  for (const m of ['from', 'where', 'limit']) c[m] = vi.fn(() => Object.assign(Promise.resolve(rows), c));
  c.then = (ok: any, err: any) => Promise.resolve(rows).then(ok, err);
  return c;
}

describe('GET /backup/health/devices', () => {
  let app: Hono;

  beforeEach(() => {
    vi.clearAllMocks();
    listMock.mockResolvedValue({ rows: [], nextCursor: null });
    summarizeMock.mockResolvedValue(emptySummary);
    orderedMock.mockResolvedValue({ complete: true, rows: [], nextCursor: null, summary: emptySummary });
    selectMock.mockImplementation(() => chain([]));
    authState = {
      scope: 'partner', orgId: null, partnerId: 'p1',
      accessibleOrgIds: [ORG_A, ORG_B],
      canAccessOrg: (id: string) => [ORG_A, ORG_B].includes(id),
      allowedSiteIds: undefined,
      user: { id: 'u1' },
    };
    permissionsState = undefined;
    app = new Hono();
    app.use('*', async (c: any, next) => {
      c.set('auth', authState);
      if (permissionsState) c.set('permissions', permissionsState);
      await next();
    });
    app.route('/backup', backupHealthRoutes);
  });

  it('defaults to every accessible org when no orgId is given', async () => {
    const res = await app.request('/backup/health/devices');
    expect(res.status).toBe(200);
    expect(listMock.mock.calls[0]![0]).toEqual({ orgIds: [ORG_A, ORG_B], siteIds: undefined });
  });

  it('narrows to one org when orgId is given and accessible', async () => {
    await app.request(`/backup/health/devices?orgId=${ORG_A}`);
    expect(listMock.mock.calls[0]![0]).toMatchObject({ orgIds: [ORG_A] });
  });

  it('403s for an inaccessible orgId rather than silently narrowing to nothing', async () => {
    const res = await app.request('/backup/health/devices?orgId=99999999-9999-4999-8999-999999999999');
    expect(res.status).toBe(403);
    expect(listMock).not.toHaveBeenCalled();
  });

  it('400s for a system-scope caller with no orgId (accessibleOrgIds is null = all orgs)', async () => {
    authState.scope = 'system';
    authState.accessibleOrgIds = null;
    const res = await app.request('/backup/health/devices');
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'orgId is required for this scope' });
  });

  it('passes the site ceiling from auth into the scope', async () => {
    authState.allowedSiteIds = [SITE_A];
    await app.request('/backup/health/devices');
    expect(listMock.mock.calls[0]![0]).toEqual({ orgIds: [ORG_A, ORG_B], siteIds: [SITE_A] });
  });

  it('falls back to the permissions context when auth carries no site ceiling', async () => {
    permissionsState = { allowedSiteIds: [SITE_A] };
    await app.request('/backup/health/devices');
    expect(listMock.mock.calls[0]![0]).toMatchObject({ siteIds: [SITE_A] });
  });

  it('parses the filter query into read-model options', async () => {
    await app.request(
      `/backup/health/devices?source=provider&health=critical,warning&status=failed&withBackup=false&search=srv&limit=25&cursor=abc`,
    );
    expect(listMock.mock.calls[0]![1]).toMatchObject({
      sources: ['provider'],
      onlyWithBackup: false,
      filter: { health: ['critical', 'warning'], status: ['failed'], search: 'srv' },
      page: { limit: 25, cursor: 'abc' },
    });
  });

  it('defaults withBackup to true, matching the Cove-email view', async () => {
    await app.request('/backup/health/devices');
    expect(listMock.mock.calls[0]![1]).toMatchObject({ onlyWithBackup: true });
  });

  it('caps limit at BACKUP_HEALTH_MAX_LIMIT', async () => {
    const res = await app.request('/backup/health/devices?limit=5000');
    expect(res.status).toBe(400); // zod max
  });

  it('422s on an unknown health value instead of silently ignoring it', async () => {
    const res = await app.request('/backup/health/devices?health=green');
    expect(res.status).toBe(400);
  });

  it('returns rows, summary and nextCursor under data', async () => {
    listMock.mockResolvedValue({ rows: [{ key: 'breeze:1', stale: false }], nextCursor: 'next' });
    const res = await app.request('/backup/health/devices');
    expect(await res.json()).toMatchObject({
      data: { rows: [{ key: 'breeze:1' }], summary: emptySummary, nextCursor: 'next', stale: false, unmappedDevices: 0 },
    });
  });

  it('reports stale:true when any returned row is stale', async () => {
    listMock.mockResolvedValue({ rows: [{ key: 'provider:1', stale: true }], nextCursor: null });
    const body = await (await app.request('/backup/health/devices')).json();
    expect(body.data.stale).toBe(true);
  });

  it('rolls up unmappedDevices across the partner active connections for a partner caller', async () => {
    selectMock.mockImplementation(() => chain([{ provider: 'cove', unmapped: 4, isActive: true, lastSyncAt: null, syncIntervalMinutes: 30 }, { provider: 'cove', unmapped: 3, isActive: true, lastSyncAt: null, syncIntervalMinutes: 30 }]));
    const body = await (await app.request('/backup/health/devices')).json();
    expect(body.data.unmappedDevices).toBe(7);
  });

  it('excludes SaaS connection workload counters from unmapped devices', async () => {
    selectMock.mockImplementation(() => chain([
      { provider: 'cove', unmapped: 4 },
      { provider: 'dropsuite', unmapped: 30 },
    ]));
    const body = await (await app.request('/backup/health/devices')).json();
    expect(body.data.unmappedDevices).toBe(4);
  });

  it('reports unmappedDevices 0 for an org-scope caller, which cannot read connections', async () => {
    authState.scope = 'organization';
    authState.orgId = ORG_A;
    authState.accessibleOrgIds = [ORG_A];
    const body = await (await app.request('/backup/health/devices')).json();
    expect(body.data.unmappedDevices).toBe(0);
    expect(selectMock).not.toHaveBeenCalled();
  });

  it('returns an empty payload without querying when the site ceiling is empty', async () => {
    authState.allowedSiteIds = [];
    const body = await (await app.request('/backup/health/devices')).json();
    expect(body.data.rows).toEqual([]);
    expect(listMock).not.toHaveBeenCalled();
  });

  describe('the filters of the bars (lastStatus, recency)', () => {
    const KEY = 'breeze:dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const overdue = { lastStatus: ['completed' as const], recency: ['over_48h' as const, 'never' as const] };
    const OVERDUE = 'lastStatus=completed&recency=over_48h,never';

    it('hands several values of each to the list and to the summary', async () => {
      expect((await app.request(`/backup/health/devices?${OVERDUE}&orgId=${ORG_A}`)).status).toBe(200);
      for (const mock of [listMock, summarizeMock]) {
        expect(mock.mock.calls[0]![0]).toMatchObject({ orgIds: [ORG_A] });
        expect(mock.mock.calls[0]![1].filter).toMatchObject(overdue);
      }
    });

    it.each(['lastStatus=overdue', 'lastStatus=', 'recency=old', 'recency=under_24h,old'])('refuses %s', async (query) => {
      expect((await app.request(`/backup/health/devices?${query}`)).status).toBe(400);
      expect(listMock).not.toHaveBeenCalled();
    });

    it('keeps the organizations and the site of the caller', async () => {
      authState.allowedSiteIds = [SITE_A];
      await app.request(`/backup/health/devices?${OVERDUE}`);
      expect(listMock.mock.calls[0]![0]).toEqual({ orgIds: [ORG_A, ORG_B], siteIds: [SITE_A] });
      expect((await app.request(`/backup/health/devices?${OVERDUE}&orgId=99999999-9999-4999-8999-999999999999`)).status).toBe(403);
    });

    const by = { sort: 'device' as const, order: 'asc' as const };
    const plain = (filter?: object) => encodeBackupHealthCursor({ v: 1, n: 'srv01', k: KEY }, filter);
    const ordered = (filter?: object) => encodeOrderedCursor({ v: 2, s: 'device', o: 'asc', x: 'srv01', n: 'srv01', k: KEY }, filter);

    it('goes on after a cursor of the same filter, in whatever order its values are named', async () => {
      const query = 'recency=never,over_48h&lastStatus=completed';
      expect((await app.request(`/backup/health/devices?${query}&cursor=${plain(overdue)}`)).status).toBe(200);
      orderedMock.mockResolvedValue({ complete: true, rows: [], nextCursor: null, summary: emptySummary });
      expect((await app.request(`/backup/health/devices?${query}&sort=device&cursor=${ordered(overdue)}`)).status).toBe(200);
      expect(orderedMock.mock.calls[0]![2]).toMatchObject({ by, after: { k: KEY } });
    });

    it.each([
      ['the list without the filter', OVERDUE, undefined],
      ['another filter', OVERDUE, { lastStatus: ['failed'] }],
      ['a filter that the request no longer has', '', overdue],
    ])('refuses the cursor of %s with a code', async (_of, query, filter) => {
      for (const path of [`${query}&cursor=${plain(filter)}`, `${query}&sort=device&cursor=${ordered(filter)}`]) {
        const res = await app.request(`/backup/health/devices?${path}`);
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ code: 'cursor_order_mismatch' });
      }
      expect(listMock).not.toHaveBeenCalled();
      expect(orderedMock).not.toHaveBeenCalled();
    });
  });

  describe('with a sort', () => {
    const KEY = 'breeze:cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const cursor = (o: Record<string, unknown> = {}) =>
      encodeOrderedCursor({ v: 2, s: 'errors', o: 'asc', x: 1, n: 'SRV01', k: KEY, ...o } as never);

    it('answers as before without one: the same fields, the same read, no order named', async () => {
      const plain = encodeBackupHealthCursor({ v: 1, n: 'srv01', k: KEY });
      listMock.mockResolvedValue({ rows: [{ key: KEY, stale: false }], nextCursor: plain });
      const res = await app.request(`/backup/health/devices?cursor=${plain}`);
      expect(await res.text()).toBe(JSON.stringify({
        data: { rows: [{ key: KEY, stale: false }], summary: emptySummary, nextCursor: plain, stale: false, unmappedDevices: 0 },
      }));
      expect(listMock.mock.calls[0]![1].page).toEqual({ limit: 50, cursor: plain });
      expect(orderedMock).not.toHaveBeenCalled();
    });

    it('reads the rows once, in the order asked for, and names that order', async () => {
      orderedMock.mockResolvedValue({ complete: true, rows: [{ key: KEY, stale: true }], nextCursor: 'next', summary: emptySummary });
      const res = await app.request('/backup/health/devices?sort=status&order=desc&health=critical&limit=25');
      expect(await res.json()).toEqual({
        data: {
          rows: [{ key: KEY, stale: true }], summary: emptySummary, nextCursor: 'next', stale: true, unmappedDevices: 0,
          orderedBy: { sort: 'status', order: 'desc' },
          barFilters: true,
        },
      });
      expect(orderedMock).toHaveBeenCalledWith(
        { orgIds: [ORG_A, ORG_B], siteIds: undefined },
        expect.objectContaining({ onlyWithBackup: true, filter: expect.objectContaining({ health: ['critical'] }) }),
        { by: { sort: 'status', order: 'desc' }, after: null, limit: 25 },
      );
      expect(listMock).not.toHaveBeenCalled();
      expect(summarizeMock).not.toHaveBeenCalled();
    });

    it('sorts upwards when no direction is named', async () => {
      const body = await (await app.request('/backup/health/devices?sort=device')).json();
      expect(body.data.orderedBy).toEqual({ sort: 'device', order: 'asc' });
    });

    it.each([['sort=colour', 'sort'], ['sort=status&order=up', 'order'], ['order=up', 'order']])(
      'names the parameter it does not know: %s', async (query, field) => {
        const res = await app.request(`/backup/health/devices?${query}`);
        expect(res.status).toBe(400);
        expect(Object.keys((await res.json()).details.fieldErrors)).toEqual([field]);
        expect(orderedMock).not.toHaveBeenCalled();
      });

    it('goes on after the cursor of the same order', async () => {
      await app.request(`/backup/health/devices?sort=errors&cursor=${cursor()}`);
      expect(orderedMock.mock.calls[0]![2]).toMatchObject({ after: { x: 1, n: 'SRV01', k: KEY } });
    });

    it.each([
      ['another sort', `sort=used&cursor=${cursor()}`],
      ['the other direction', `sort=errors&order=desc&cursor=${cursor()}`],
      ['a sort, asked for without one', `cursor=${cursor()}`],
    ])('refuses the cursor of %s with a code', async (_of, query) => {
      const res = await app.request(`/backup/health/devices?${query}`);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'cursor_order_mismatch' });
      expect(orderedMock).not.toHaveBeenCalled();
      expect(listMock).not.toHaveBeenCalled();
    });

    it.each([
      ['the list without a sort', encodeBackupHealthCursor({ v: 1, n: 'srv01', k: KEY })],
      ['nothing', 'garbage'],
    ])('refuses the cursor of %s with a code where the server sorts', async (_of, token) => {
      const res = await app.request(`/backup/health/devices?sort=device&cursor=${token}`);
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code: 'cursor_order_mismatch' });
      expect(listMock).not.toHaveBeenCalled();
      authState.allowedSiteIds = [];
      expect((await app.request(`/backup/health/devices?sort=device&cursor=${token}`)).status).toBe(400);
    });

    describe('of a list with more rows than one read takes', () => {
      const plain = encodeBackupHealthCursor({ v: 1, n: 'srv01', k: KEY });
      const further = encodeBackupHealthCursor({ v: 1, n: 'srv02', k: KEY });
      const ask = (query: string) => app.request(`/backup/health/devices?health=critical&limit=25&${query}`);
      beforeEach(() => {
        authState.allowedSiteIds = [SITE_A];
        orderedMock.mockResolvedValue({ complete: false, summary: { ...emptySummary, incomplete: true } });
        listMock.mockResolvedValue({ rows: [{ key: KEY, stale: false }], nextCursor: further });
      });

      it.each([['the first page', ''], ['the page after the cursor of that list', `&cursor=${plain}`]])('answers as without a sort: %s', async (_, cursorOf) => {
        const unsorted = await (await ask(cursorOf)).text();
        const call = listMock.mock.calls[0];
        listMock.mockClear();
        const res = await ask(`sort=errors&order=desc${cursorOf}`);
        expect(res.status).toBe(200);
        // The same answer, the sign that this server knows the filters of the bars, and the one that the numbers are too small.
        const plain = JSON.parse(unsorted);
        expect(await res.json()).toEqual({ ...plain, data: { ...plain.data, summary: { ...emptySummary, incomplete: true }, barFilters: true } });
        expect(unsorted).not.toContain('orderedBy');
        expect(listMock.mock.calls).toEqual([call]);
      });

      it('refuses the cursor of the ordered list, so that the page starts again', async () => {
        const res = await ask(`sort=errors&cursor=${cursor()}`);
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({ code: 'cursor_order_mismatch' });
        expect(listMock).not.toHaveBeenCalled();
      });
    });

    it('checks the organization before the cursor, and keeps the site limit', async () => {
      const denied = await app.request('/backup/health/devices?orgId=99999999-9999-4999-8999-999999999999&sort=errors&cursor=garbage');
      expect(denied.status).toBe(403);
      authState.allowedSiteIds = [SITE_A];
      await app.request('/backup/health/devices?sort=errors');
      expect(orderedMock.mock.calls[0]![0]).toEqual({ orgIds: [ORG_A, ORG_B], siteIds: [SITE_A] });
    });

    it('says that it knows the filters of the bars, also to a caller without a site', async () => {
      expect((await (await app.request('/backup/health/devices?sort=device')).json()).data.barFilters).toBe(true);
      authState.allowedSiteIds = [];
      expect((await (await app.request('/backup/health/devices?sort=device')).json()).data.barFilters).toBe(true);
    });

    it('reads nothing for a caller without a site, and still names the order', async () => {
      authState.allowedSiteIds = [];
      const body = await (await app.request('/backup/health/devices?sort=errors')).json();
      expect(body.data).toMatchObject({ rows: [], orderedBy: { sort: 'errors', order: 'asc' } });
      expect(orderedMock).not.toHaveBeenCalled();
    });
  });
});
