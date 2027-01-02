import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { eq, type SQL } from 'drizzle-orm';
import { PgDialect, type PgColumn } from 'drizzle-orm/pg-core';
import type { DeviceSummary } from '@breeze/shared';

const ORG_A = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';

vi.mock('../../db', () => ({
  runOutsideDbContext: vi.fn((fn) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  db: {},
}));

const gates = vi.hoisted(() => ({ scopes: [] as string[][], permissions: [] as string[][], denyPermission: false }));

vi.mock('../../middleware/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../middleware/auth')>();
  return {
    ...actual,
    authMiddleware: vi.fn((c: any, next: any) => {
      c.set('auth', {
        scope: 'organization',
        orgId: ORG_A,
        partnerId: null,
        accessibleOrgIds: [ORG_A],
        canAccessOrg: (orgId: string) => orgId === ORG_A,
        orgCondition: (column: PgColumn): SQL | undefined => eq(column, ORG_A),
      });
      return next();
    }),
    requireScope: vi.fn((...scopes: string[]) => {
      gates.scopes.push(scopes);
      return async (_c: any, next: any) => next();
    }),
    requirePermission: vi.fn((...permission: string[]) => {
      gates.permissions.push(permission);
      return async (c: any, next: any) => {
        if (gates.denyPermission) return c.json({ error: 'Permission denied' }, 403);
        c.set('permissions', { permissions: [], orgId: ORG_A, scope: 'organization', allowedSiteIds: undefined });
        return next();
      };
    }),
  };
});

/** Every statement the fake read transaction receives, rendered. */
const tx = vi.hoisted(() => ({ statements: [] as Array<{ sql: string; params: unknown[] }>, rows: [] as unknown[] }));

vi.mock('../../services/filterEngine', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/filterEngine')>();
  return {
    ...actual,
    withFilterStatementTimeout: vi.fn(async (run: (t: unknown) => Promise<unknown>) => run({
      execute: async (query: SQL) => {
        const rendered = new PgDialect().sqlToQuery(query);
        tx.statements.push({ sql: rendered.sql, params: rendered.params });
        return rendered.sql.includes('set_config') ? [] : tx.rows;
      },
    })),
  };
});

/** `impl` null = the real read (through the fake transaction above). */
const read = vi.hoisted(() => ({ impl: null as null | ((...args: unknown[]) => Promise<unknown>) }));
vi.mock('../../services/deviceListQuery/run', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/deviceListQuery/run')>();
  return {
    ...actual,
    readDeviceListRows: vi.fn((...args: unknown[]) => (read.impl
      ? read.impl(...args)
      : actual.readDeviceListRows(...(args as Parameters<typeof actual.readDeviceListRows>)))),
  };
});

const attention = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock('../../services/deviceAttentionCounts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/deviceAttentionCounts')>();
  return { ...actual, readDeviceAttentionCounts: attention.read };
});

import { deviceQueryExportRoutes } from './queryExport';
import { readDeviceListRows, type CompiledDeviceListQuery } from '../../services/deviceListQuery/run';
import { listQueryTimeout } from '../../services/deviceListQuery/errors';
import { withFilterStatementTimeout } from '../../services/filterEngine';

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

function summary(n: number, overrides: Partial<DeviceSummary> = {}): DeviceSummary {
  const id = uuid(n);
  return {
    rowId: `agent:${id}`,
    id,
    class: 'agent',
    orgId: ORG_A,
    orgName: 'Org A',
    siteId: null,
    siteName: 'Main',
    agentId: `agent-${n}`,
    hostname: `host-${n}`,
    displayName: null,
    status: 'online',
    os: 'windows',
    osVersion: '11',
    osBuild: null,
    architecture: 'x64',
    deviceRole: 'workstation',
    isHeadless: false,
    pendingReboot: null,
    cpuPercent: 12.5,
    ramPercent: null,
    batteryStatus: null,
    cpuModel: null,
    cpuCores: 8,
    ramTotalMb: 16384,
    diskTotalGb: null,
    serialNumber: null,
    productSku: null,
    hardwareModel: null,
    lastSeenAt: '2026-12-01T10:00:00.000Z',
    enrolledAt: '2026-01-02T03:04:05.000Z',
    agentVersion: null,
    watchdogVersion: null,
    helperVersion: null,
    agentServerUrl: null,
    wanIp: null,
    lanIp: null,
    tags: [],
    lastUser: null,
    uptimeSeconds: null,
    desktopAccess: null,
    activeVpns: null,
    reliabilityScore: null,
    hardwareHealth: null,
    linkGroupId: null,
    linkGroupRole: null,
    ...overrides,
  };
}

const QUERY = { scope: {}, class: 'agent', page: 1, pageSize: 50 };

function post(body: unknown, raw = false) {
  const app = new Hono();
  app.route('/devices', deviceQueryExportRoutes);
  return app.request('/devices/query/export', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: raw ? (body as string) : JSON.stringify(body),
  });
}

function stubRows(rows: DeviceSummary[]) {
  read.impl = async () => rows;
}

const render = (where: SQL) => new PgDialect().sqlToQuery(where);

beforeEach(() => {
  vi.mocked(readDeviceListRows).mockClear();
  tx.statements.length = 0;
  vi.mocked(withFilterStatementTimeout).mockClear();
  tx.rows = [];
  gates.denyPermission = false;
  stubRows([]);
});

describe('POST /devices/query/export', () => {
  it('returns header and rows for 120 devices', async () => {
    stubRows(Array.from({ length: 120 }, (_, i) => summary(i)));
    const res = await post({ query: QUERY, columns: ['hostname', 'organization', 'cores'] });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(res.headers.get('content-disposition')).toMatch(/^attachment; filename="devices-\d{4}-\d{2}-\d{2}\.csv"$/);
    const lines = (await res.text()).split('\n');
    expect(lines).toHaveLength(121);
    expect(lines[0]).toBe('"Device","Hostname","Organization","Cores"');
    expect(lines[1]).toBe('"host-0","host-0","Org A","8"');
    expect(lines[120]).toBe('"host-119","host-119","Org A","8"');
  });

  it('10,001 matching is 422 EXPORT_TOO_LARGE before any header', async () => {
    stubRows(Array.from({ length: 10_001 }, (_, i) => summary(i)));
    const res = await post({ query: QUERY, columns: ['hostname'] });
    expect(res.status).toBe(422);
    expect(res.headers.get('content-type')).toMatch(/application\/json/);
    const text = await res.text();
    expect(text).not.toContain('hostname');
    expect(JSON.parse(text)).toMatchObject({ code: 'EXPORT_TOO_LARGE' });
  });

  it('exactly 10,000 rows is exported', async () => {
    stubRows(Array.from({ length: 10_000 }, (_, i) => summary(i)));
    const res = await post({ query: QUERY, columns: ['hostname'] });
    expect(res.status).toBe(200);
    expect((await res.text()).split('\n')).toHaveLength(10_001);
  });

  it('reads at most 10,001 rows, once, from the start, whatever the page asked for', async () => {
    const res = await post({ query: { ...QUERY, page: 3, pageSize: 25, sort: { key: 'hostname', dir: 'desc' } }, columns: ['hostname'] });
    expect(res.status).toBe(200);
    expect(readDeviceListRows).toHaveBeenCalledTimes(1);
    const [compiled, fields, window] = vi.mocked(readDeviceListRows).mock.calls[0]!;
    expect(window).toEqual({ limit: 10_001, offset: 0 });
    expect(vi.mocked(readDeviceListRows).mock.calls[0]![5]).toBe(10_000);
    expect(fields).toEqual({ fields: [] });
    // The list's order: the compiled sort of the query.
    expect((compiled as CompiledDeviceListQuery).order.kind).toBe('agent');
  });

  it('the real read runs one bounded statement limited to 10,001 rows', async () => {
    read.impl = null;
    const res = await post({ query: QUERY, columns: ['hostname'] });
    expect(res.status).toBe(200);
    const reads = tx.statements.filter((s) => !s.sql.includes('set_config'));
    expect(reads).toHaveLength(1);
    expect(reads[0]!.sql).toMatch(/LIMIT \$\d+ OFFSET \$\d+/);
    expect(reads[0]!.params).toContain(10_001);
    expect(await res.text()).toBe('"Device","Hostname"');
    // The export's own statement budget, and JIT off, as every list read.
    expect(vi.mocked(withFilterStatementTimeout).mock.calls.map((call) => call[1])).toEqual([{ timeoutMs: 10_000 }]);
    expect(tx.statements.some((s) => /set_config\('jit'/i.test(s.sql))).toBe(true);
  });

  it.each(['agent', 'all'] as const)(
    "class %s: a projection in include filters and orders the file, but its value is never read or written",
    async (cls) => {
      read.impl = null;
      const res = await post({
        query: {
          ...QUERY,
          class: cls,
          include: [{ name: 'software', args: { name: 'App' } }],
          filter: { operator: 'AND', conditions: [{ field: 'software.app.installed', operator: 'equals', value: true }] },
          sort: { key: 'software.app.version', dir: 'desc' },
        },
        columns: ['hostname'],
      });
      expect(res.status).toBe(200);
      const reads = tx.statements.filter((s) => !s.sql.includes('set_config'));
      expect(reads).toHaveLength(1);
      const statement = reads[0]!.sql;
      // The filter's self-contained condition and the sort's lateral are there ...
      expect(statement).toContain('"software_inventory" si');
      expect(statement).toContain('list_proj_software.version_key');
      expect(statement.match(/LEFT JOIN LATERAL \(\s*SELECT count\(\*\) > 0 AS installed/g)).toHaveLength(1);
      // ... but no projection column: the export reads no value it does not write.
      expect(statement).not.toContain('proj_software"');
      expect(await res.text()).toBe('"Device","Hostname"');
      expect(vi.mocked(withFilterStatementTimeout).mock.calls.map((call) => call[1])).toEqual([{ timeoutMs: 10_000 }]);
    },
  );

  it.each(['agent', 'all'] as const)("class %s: the statement does not count a VM host's guests, with or without page columns (#14585)", async (cls) => {
    read.impl = null;
    const query = { ...QUERY, class: cls, include: [{ name: 'software', args: { name: 'App' } }] };
    for (const projectionColumns of [undefined, [{ header: 'Version', projection: 'software', field: 'versions' }]]) {
      tx.statements.length = 0;
      const res = await post({ query, columns: ['hostname'], projectionColumns });
      expect(res.status).toBe(200);
      const reads = tx.statements.filter((s) => !s.sql.includes('set_config'));
      expect(reads).toHaveLength(1);
      expect(reads[0]!.sql).toContain('AS link_group_role');
      expect(reads[0]!.sql).not.toContain('vm_guest');
    }
  });

  it('a projection field is not an export column: 400', async () => {
    const res = await post({
      query: { ...QUERY, include: [{ name: 'software', args: { name: 'App' } }] },
      columns: ['hostname', 'software.app.version'],
    });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'INVALID_LIST_QUERY', details: { path: ['columns', 1] } });
    expect(readDeviceListRows).not.toHaveBeenCalled();
  });

  it('asks for the warranty field only when the warranty column is exported', async () => {
    stubRows([summary(1, { warrantyEndDate: '2027-03-31' })]);
    const res = await post({ query: QUERY, columns: ['hostname', 'warranty'] });
    expect(vi.mocked(readDeviceListRows).mock.calls[0]![1]).toEqual({ fields: ['warranty'] });
    expect((await res.text()).split('\n')[1]).toBe('"host-1","host-1","2027-03-31"');
  });

  it("rowIds outside the query's scope are dropped", async () => {
    const a1 = uuid(1);
    const a2 = uuid(2);
    const n1 = uuid(3);
    const res = await post({
      query: { ...QUERY, class: 'all' },
      columns: ['hostname'],
      rowIds: [`agent:${a1}`, `agent:${a2.toUpperCase()}`, `network:${n1}`],
    });
    expect(res.status).toBe(200);
    const compiled = vi.mocked(readDeviceListRows).mock.calls[0]![0] as CompiledDeviceListQuery;
    const agent = render(compiled.where.agent);
    // The id condition is ANDed into the scope: the organization condition is still there.
    expect(agent.sql).toMatch(/"devices"\."org_id" = \$\d+/);
    expect(agent.sql).toMatch(/"devices"\."id" in \(\$\d+, \$\d+\)/);
    expect(agent.params).toEqual(expect.arrayContaining([ORG_A, a1, a2]));
    expect(agent.params).not.toContain(n1);
    const network = render(compiled.where.network);
    expect(network.sql).toMatch(/"discovered_assets"\."id" in \(\$\d+\)/);
    expect(network.params).toContain(n1);
    expect(network.params).not.toContain(a1);
    // A class with no ids in rowIds matches nothing.
    expect(render(compiled.where.manual).sql).toMatch(/false/);
  });

  it('without rowIds the compiled WHERE carries no id condition', async () => {
    await post({ query: QUERY, columns: ['hostname'] });
    const compiled = vi.mocked(readDeviceListRows).mock.calls[0]![0] as CompiledDeviceListQuery;
    expect(render(compiled.where.agent).sql).not.toMatch(/"devices"\."id" in/);
  });

  it('unknown column is 400', async () => {
    const res = await post({ query: QUERY, columns: ['hostname', 'nope'] });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'INVALID_LIST_QUERY', details: { path: ['columns', 1] } });
    expect(readDeviceListRows).not.toHaveBeenCalled();
  });

  it('writes the Attention column for agent rows, in the old export format, read once under the export budget (#14049)', async () => {
    const empty = { critical: 0, high: 0, medium: 0, low: 0, info: 0 };
    attention.read.mockReset().mockResolvedValue({
      [uuid(1)]: { alerts: { ...empty, critical: 2, low: 1 }, tickets: 3 },
      [uuid(3)]: { alerts: empty, tickets: 1 },
    });
    stubRows([
      summary(1),
      summary(2),
      summary(3),
      summary(4, { class: 'network', rowId: `network:${uuid(4)}`, hostname: 'printer-4' }),
    ]);
    const res = await post({ query: QUERY, columns: ['hostname', 'attention'] });
    expect(res.status).toBe(200);
    expect((await res.text()).split('\n')).toEqual([
      '"Device","Hostname","Attention"',
      '"host-1","host-1","alerts: critical 2, low 1; tickets: 3"',
      '"host-2","host-2",""',
      '"host-3","host-3","tickets: 1"',
      '"printer-4","printer-4",""',
    ]);
    expect(attention.read).toHaveBeenCalledTimes(1);
    // The request's own auth and permissions narrow the read (org condition, site allowlist, alert site gate).
    const [, auth, permissions, ids] = attention.read.mock.calls[0]!;
    expect(auth).toMatchObject({ orgId: ORG_A, canAccessOrg: expect.any(Function), orgCondition: expect.any(Function) });
    expect(permissions).toMatchObject({ orgId: ORG_A, scope: 'organization' });
    expect(ids).toEqual([uuid(1), uuid(2), uuid(3)]);
    expect(vi.mocked(withFilterStatementTimeout).mock.calls.map((call) => call[1])).toEqual([{ timeoutMs: 10_000 }]);
  });

  it('reads no attention counts when the Attention column is not exported', async () => {
    attention.read.mockReset();
    stubRows([summary(1)]);
    const res = await post({ query: QUERY, columns: ['hostname', 'os'] });
    expect(res.status).toBe(200);
    expect(attention.read).not.toHaveBeenCalled();
  });

  it.each([['diskUsage', 2]] as const)('%s is 400 (not exportable)', async (column, index) => {
    const columns = ['hostname', 'os', 'cpu'];
    columns[index] = column;
    const res = await post({ query: QUERY, columns });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'INVALID_LIST_QUERY', details: { path: ['columns', index] } });
    expect(readDeviceListRows).not.toHaveBeenCalled();
  });

  it.each([
    ['no columns', { query: QUERY, columns: [] }, ['columns']],
    ['a duplicate column', { query: QUERY, columns: ['hostname', 'os', 'hostname'] }, ['columns', 2]],
    ['a malformed row id', { query: QUERY, columns: ['hostname'], rowIds: ['agent:not-a-uuid'] }, ['rowIds', 0]],
    ['an unknown class in a row id', { query: QUERY, columns: ['hostname'], rowIds: [`printer:${uuid(1)}`] }, ['rowIds', 0]],
    ['more than 10,000 row ids', { query: QUERY, columns: ['hostname'], rowIds: Array.from({ length: 10_001 }, (_, i) => `agent:${uuid(i)}`) }, ['rowIds']],
    ['an unknown key', { query: QUERY, columns: ['hostname'], format: 'xlsx' }, []],
    ['a bad query', { query: { ...QUERY, pageSize: 500 }, columns: ['hostname'] }, ['query', 'pageSize']],
  ])('schema: %s is 400 INVALID_LIST_QUERY with details.path', async (_label, body, path) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'INVALID_LIST_QUERY', details: { path } });
    expect(readDeviceListRows).not.toHaveBeenCalled();
  });

  it('a body that is not JSON is 400', async () => {
    const res = await post('{not json', true);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'INVALID_LIST_QUERY' });
  });

  it("writes today's Devices export format: ISO timestamps, list percents, Yes/No, and the Device column first", async () => {
    stubRows([
      summary(1, { status: 'online', lastSeenAt: '2026-12-01T10:00:00.000Z', enrolledAt: null, cpuPercent: 12.46, ramPercent: null, isHeadless: true }),
      summary(2, { status: 'offline', cpuPercent: 50, ramPercent: 50, isHeadless: false }),
    ]);
    const res = await post({ query: QUERY, columns: ['lastSeen', 'enrolled', 'cpu', 'ram', 'isHeadless'] });
    const [header, ...rows] = (await res.text()).split('\n');
    expect(header).toBe('"Device","Hostname","Last Seen","Enrolled","CPU %","RAM %","Headless"');
    expect(rows).toEqual([
      '"host-1","host-1","2026-12-01T10:00:00.000Z","","12.5","","Yes"',
      '"host-2","host-2","2026-12-01T10:00:00.000Z","2026-01-02T03:04:05.000Z","","","No"',
    ]);
  });

  it('formula-leading cells (= + - @) are neutralized', async () => {
    stubRows(['=cmd|calc', '+1+1', '-2+1', '@SUM(A1)', '\tTAB'].map((hostname, i) => summary(i, { hostname })));
    const res = await post({ query: QUERY, columns: ['hostname'] });
    expect((await res.text()).split('\n').slice(1)).toEqual([`"'=cmd|calc"`, `"'+1+1"`, `"'-2+1"`, `"'@SUM(A1)"`, `"'\tTAB"`].map((cell) => `${cell},${cell}`));
  });

  it('a cell with a comma, quote or newline is quoted', async () => {
    stubRows([summary(1, { hostname: 'a,b', siteName: 'say "hi"', lastUser: 'line1\r\nline2' })]);
    const res = await post({ query: QUERY, columns: ['hostname', 'site', 'lastUser'] });
    expect(await res.text()).toBe('"Device","Hostname","Site","Last User"\n"a,b","a,b","say ""hi""","line1\r\nline2"');
  });

  it('maps every class to the value the list shows', async () => {
    const vpns = [
      { provider: 'wireguard', active: true, interfaceName: 'wg0' },
      { provider: 'tailscale', active: true, interfaceName: 'utun3' },
      { provider: 'zerotier', active: false, interfaceName: '' },
      { provider: 'wireguard', active: true, interfaceName: 'wg1' },
    ];
    stubRows([
      summary(1, {
        displayName: 'Front desk',
        tags: ['a', 'b'],
        desktopAccess: { mode: 'user_session' },
        batteryStatus: { present: true, percent: 81 },
        activeVpns: vpns,
        hardwareModel: 'OptiPlex 7060',
      }),
      summary(2, {
        rowId: `network:${uuid(2)}`,
        class: 'network',
        assetType: 'printer',
        model: 'LaserJet',
        source: 'scan',
        batteryStatus: { present: false, percent: 0 },
      }),
      summary(3, { rowId: `manual:${uuid(3)}`, class: 'manual', assetType: 'ups', assetTag: 'T-9', location: 'Closet' }),
    ]);
    const res = await post({
      query: { ...QUERY, class: 'all' },
      columns: ['hostname', 'class', 'type', 'tags', 'desktopAccess', 'power', 'vpn', 'hardwareModel', 'source', 'assetTag', 'location'],
    });
    expect((await res.text()).split('\n').slice(1)).toEqual([
      '"Front desk","host-1","Agent","","a, b","user_session","81","Tailscale, WireGuard, WireGuard, ZeroTier","OptiPlex 7060","","",""',
      '"host-2","host-2","Network","Printer","","","","","","scan","",""',
      '"host-3","host-3","Manual","ups","","","","","","","T-9","Closet"',
    ]);
  });

  it('requires DEVICES_READ in organization, partner or system scope', () => {
    expect(gates.permissions).toContainEqual(['devices', 'read']);
    expect(gates.scopes).toContainEqual(['organization', 'partner', 'system']);
  });

  it('DEVICES_READ is required: a caller without it never reaches the read', async () => {
    gates.denyPermission = true;
    const res = await post({ query: QUERY, columns: ['hostname'] });
    expect(res.status).toBe(403);
    expect(readDeviceListRows).not.toHaveBeenCalled();
  });

  it('an organization outside the caller is 403 ACCESS_DENIED (real compile)', async () => {
    const res = await post({ query: { ...QUERY, scope: { orgIds: [ORG_B] } }, columns: ['hostname'] });
    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({ code: 'ACCESS_DENIED' });
    expect(readDeviceListRows).not.toHaveBeenCalled();
  });

  it("class 'all' with a sort key outside the common projection is 400 (real compile)", async () => {
    const res = await post({ query: { ...QUERY, class: 'all', sort: { key: 'cpu', dir: 'asc' } }, columns: ['hostname'] });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'INVALID_LIST_QUERY', details: { path: ['sort', 'key'] } });
  });

  it('a read over its time budget is 503 LIST_QUERY_TIMEOUT, never a partial file', async () => {
    read.impl = async () => { throw listQueryTimeout(); };
    const res = await post({ query: QUERY, columns: ['hostname'] });
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ code: 'LIST_QUERY_TIMEOUT' });
  });

  it('an unexpected error stays a 500', async () => {
    read.impl = async () => { throw new Error('connection lost'); };
    const res = await post({ query: QUERY, columns: ['hostname'] });
    expect(res.status).toBe(500);
  });

  it('a scalar operand for in is 400 at its value, before any read', async () => {
    const res = await post({ query: { ...QUERY, filter: { operator: 'AND', conditions: [{ field: 'hostname', operator: 'in', value: 'x' }] } }, columns: ['hostname'] });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ code: 'INVALID_LIST_QUERY', details: { path: ['filter', 'conditions', 0, 'value'] } });
  });
});
