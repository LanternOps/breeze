/**
 * Every answer of the audit trail says whose an entry is (#14905): `orgId` is the
 * organization's id, and null on an entry of the whole partner. A CSV file ends with
 * the id and the name. `auditLogsPartnerScope.integration.test.ts` proves the same
 * against real rows and real row security.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { PgDialect } from 'drizzle-orm/pg-core';
import { sql, type SQL } from 'drizzle-orm';

const ORG = '11111111-1111-4111-8111-111111111111';
const GONE = '22222222-2222-4222-8222-222222222222';
const PARTNER = '99999999-9999-4999-8999-999999999999';

const state = vi.hoisted(() => ({
  rows: [] as Array<{ log: Record<string, any> }>,
  organizations: [] as Array<{ id: string; name: string }>,
  nameWheres: [] as unknown[],
}));

vi.mock('../services', () => ({}));
vi.mock('../services/auditEvents', () => ({ writeAuditEvent: vi.fn(), writeRouteAudit: vi.fn() }));
vi.mock('../db', () => ({
  db: {
    // The page reads `{ log, ... }`, the names of the file `{ id, name }`, the corrections `{ id, details }`.
    select: vi.fn((fields: Record<string, unknown>) => {
      const chain: any = {
        from: () => chain,
        leftJoin: () => chain,
        where: (where: unknown) => {
          if ('count' in fields) return Promise.resolve([{ count: state.rows.length }]);
          if ('log' in fields) {
            return Object.assign(Promise.resolve(state.rows.slice(0, 1)), {
              orderBy: () => ({ limit: () => ({ offset: async () => state.rows }) }),
            });
          }
          if ('name' in fields) {
            state.nameWheres.push(where);
            return Promise.resolve(state.organizations);
          }
          return Promise.resolve([]);
        },
      };
      return chain;
    }),
    execute: vi.fn(async () => state.rows.map(({ log }) => ({
      id: log.id, org_id: log.orgId, partner_id: log.partnerId, timestamp: log.timestamp, actor_type: log.actorType,
      actor_id: log.actorId, actor_email: log.actorEmail, action: log.action, resource_type: log.resourceType,
      resource_id: null, resource_name: null, details: log.details, ip_address: null, user_agent: null, result: log.result,
      error_message: null, checksum: null, initiated_by: null, user_name: 'Tech',
    }))),
  },
  withDbTransaction: vi.fn(async (fn: () => unknown) => fn()),
  withDbAccessContext: vi.fn(async (_c: unknown, fn: () => unknown) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => unknown) => fn()),
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
}));
vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', {
      user: { id: 'user-123', email: 'test@example.test' }, scope: 'partner', partnerId: PARTNER, orgId: null, partnerOrgAccess: 'all',
      principal: { kind: 'user_session' }, accessibleOrgIds: [ORG], canAccessOrg: () => true, orgCondition: () => sql`true`,
    });
    return next();
  }),
  requirePermission: vi.fn(() => async (_c: any, next: any) => next()),
  requireMfa: vi.fn(() => async (_c: any, next: any) => next()),
}));

import { runOutsideDbContext, withSystemDbAccessContext } from '../db';
import { writeRouteAudit } from '../services/auditEvents';
import { auditLogRoutes } from './auditLogs';

const app = new Hono().route('/audit-logs', auditLogRoutes);

function row(id: string, orgId: string | null, action = 'user.login', partnerId: string | null = orgId ? null : PARTNER) {
  return {
    log: {
      id, orgId, partnerId, timestamp: new Date('2026-12-27T10:00:00Z'), actorType: 'user', actorId: 'actor',
      actorEmail: 'tech@example.test', action, resourceType: 'user', resourceId: null, resourceName: null, details: {},
      ipAddress: null, userAgent: null, result: 'success', errorMessage: null, initiatedBy: null,
    },
    userName: 'Tech', deviceHostname: null, deviceDisplayName: null, deviceSiteId: null,
  };
}

const post = (body: Record<string, unknown>) =>
  app.request('/audit-logs/export', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

beforeEach(() => {
  vi.clearAllMocks();
  state.rows = [row('of-org', ORG), row('of-partner', null), row('of-platform', null, 'user.login', null)];
  state.organizations = [{ id: ORG, name: 'Acme Dental' }];
  state.nameWheres = [];
});

describe('an entry says whose it is', () => {
  // `scope` tells the two without an organization apart. It is absent beside an organization, and no id of a partner is given.
  const whose = (entries: Array<Record<string, unknown>>) => entries.map((entry) => {
    expect(JSON.stringify(entry)).not.toContain(PARTNER);
    return [entry.id, entry.orgId, 'scope' in entry ? entry.scope : 'absent'];
  });
  const expected = [['of-org', ORG, 'absent'], ['of-partner', null, 'partner'], ['of-platform', null, 'platform']];

  it.each([
    ['the list', '/audit-logs', 'entries'],
    ['/logs', '/audit-logs/logs', 'data'],
    ['the fast path of the dashboard', '/audit-logs/logs?limit=5&skipCount=true', 'data'],
    ['search', '/audit-logs/search?q=login', 'data'],
    ['the report of user activity', '/audit-logs/reports/user-activity', 'recentActivity'],
    ['the report of security events', '/audit-logs/reports/security-events', 'recentEvents'],
  ])('%s', async (_name, path, key) => {
    const res = await app.request(path);
    expect(res.status).toBe(200);
    expect(whose((await res.json() as Record<string, any>)[key])).toEqual(expected);
  });

  it('the report of compliance', async () => {
    state.rows = [row('of-org', ORG, 'data.access'), row('of-partner', null, 'data.access'), row('of-platform', null, 'data.access', null)];
    const body = await (await app.request('/audit-logs/reports/compliance')).json() as { recentEvents: Array<Record<string, unknown>> };
    expect(whose(body.recentEvents)).toEqual(expected);
  });

  it.each([0, 1, 2])('one entry: %i', async (index) => {
    state.rows = [state.rows[index]!];
    const { id } = state.rows[0]!.log;
    expect(whose([await (await app.request(`/audit-logs/logs/${id}`)).json() as Record<string, unknown>])).toEqual([expected[index]]);
  });

  it('the JSON export, with no read of names', async () => {
    const body = await (await post({ format: 'json' })).json() as { data: Array<Record<string, unknown>> };
    expect(whose(body.data)).toEqual(expected);
    expect(state.nameWheres).toEqual([]);
  });
});

describe('the list and the search name the person and the object alike', () => {
  const USER = '33333333-3333-4333-8333-333333333333';
  const DEVICE = '44444444-4444-4444-8444-444444444444';
  const withIds = (id: string, over: Record<string, unknown>) => {
    const entry = row(id, ORG, 'device.update');
    return { ...entry, log: { ...entry.log, actorId: USER, resourceType: 'device', resourceId: DEVICE, resourceName: 'edge-01', ...over } };
  };
  const read = async (path: string, key: string) =>
    (await (await app.request(path)).json() as Record<string, Array<Record<string, unknown>>>)[key]!
      .map(({ id, user, resource }) => ({ id, user, resource }));

  it('with the ids of both, in the same two fields', async () => {
    state.rows = [
      withIds('complete', {}),
      withIds('of-an-agent', { actorType: 'agent', actorEmail: null }),
      withIds('without-object', { resourceId: null, resourceName: null }),
    ];
    const listed = await read('/audit-logs', 'entries');
    expect(listed).toEqual(await read('/audit-logs/search?q=edge', 'data'));
    expect(listed[0]).toEqual({
      id: 'complete',
      user: { id: USER, name: 'Tech', email: 'tech@example.test', role: 'user' },
      resource: { type: 'device', id: DEVICE, name: 'edge-01' },
    });
    expect(listed[1]!.user).toMatchObject({ id: USER, role: 'agent' });
    expect(listed[2]!.resource).toEqual({ type: 'device', id: '', name: '' });
  });
});

describe('the exported file names the organization', () => {
  const COLUMNS = [
    'id', 'timestamp', 'actorId', 'actorName', 'actorEmail', 'action', 'resourceType', 'resourceId', 'resourceName',
    'category', 'result', 'ipAddress', 'userAgent', 'details', 'correction', 'orgId', 'orgName',
  ];
  const header = (csv: string) => JSON.parse(`[${csv.split('\n')[0]}]`) as string[];
  const lastCells = (csv: string) => csv.split('\n').slice(1).map((line) => line.split(',').slice(-2).join(','));

  it.each([
    ['GET', () => app.request('/audit-logs/export')],
    ['POST', () => post({ format: 'csv' })],
  ])('%s: id and name after the columns there were', async (_name, request) => {
    state.rows = [row('of-org', ORG), row('of-partner', null), row('of-platform', null, 'user.login', null), row('of-deleted', GONE)];
    const csv = await (await request()).text();
    expect(header(csv)).toEqual(COLUMNS);
    expect(lastCells(csv)).toEqual([`"${ORG}","Acme Dental"`, '"",""', '"",""', `"${GONE}",""`]);
  });

  it('reads the names of all lines in one query, each organization once, in the context of the caller', async () => {
    state.rows = [row('1', ORG), row('2', ORG), row('3', null), row('4', GONE)];
    await (await app.request('/audit-logs/export')).text();
    expect(state.nameWheres).toHaveLength(1);
    const query = new PgDialect().sqlToQuery(sql`${state.nameWheres[0] as SQL}`);
    expect(query.sql).toContain('"organizations"."id" in');
    // Those that are never shown to people have no name in the file either.
    expect(query.sql).toContain('"organizations"."type" not in');
    expect(query.params).toEqual([ORG, GONE, 'quick_support', 'unassigned_pool']);
    expect(runOutsideDbContext).not.toHaveBeenCalled();
    expect(withSystemDbAccessContext).not.toHaveBeenCalled();
  });

  it('does not ask for names when no line has an organization', async () => {
    state.rows = [row('of-partner', null)];
    expect(lastCells(await (await app.request('/audit-logs/export')).text())).toEqual(['"",""']);
    expect(state.nameWheres).toEqual([]);
  });

  it.each([
    ['id,timestamp', ['id', 'timestamp'], 0],
    ['id,action', ['id', 'action', 'correction'], 0],
    ['orgId,id', ['id', 'orgId'], 0],
    ['orgName,orgId,action', ['action', 'correction', 'orgId', 'orgName'], 1],
  ])('chosen columns %s give %j', async (columns, expected, reads) => {
    const csv = await (await app.request(`/audit-logs/export?columns=${columns}`)).text();
    expect(header(csv)).toEqual(expected);
    const json = await (await post({ format: 'json', columns: columns.split(',') })).json() as { data: Array<Record<string, string>> };
    expect(Object.keys(json.data[0]!)).toEqual(expected);
    expect(state.nameWheres).toHaveLength(reads * 2); // none for a column nobody gets
  });

  it('keeps a name with a comma, a quote and a line break in one cell', async () => {
    state.organizations = [{ id: ORG, name: 'Acme, "North"\nDental' }];
    state.rows = [row('of-org', ORG), row('of-partner', null)];
    const lines = (await (await app.request('/audit-logs/export?columns=id,orgId,orgName')).text());
    expect(lines).toBe(`"id","orgId","orgName"\n"of-org","${ORG}","Acme, ""North""\nDental"\n"of-partner","",""`);
  });

  it('JSON with chosen columns gives null for no organization, as a whole entry does, and the other columns as text', async () => {
    const { data } = await (await post({ format: 'json', columns: ['id', 'resourceId', 'orgId', 'orgName'] })).json() as { data: unknown[] };
    expect(data).toEqual([
      { id: 'of-org', resourceId: '', orgId: ORG, orgName: 'Acme Dental' },
      { id: 'of-partner', resourceId: '', orgId: null, orgName: '' },
      { id: 'of-platform', resourceId: '', orgId: null, orgName: '' },
    ]);
  });

  it('writes a name that a spreadsheet would run as text', async () => {
    state.organizations = [{ id: ORG, name: '=1+1' }];
    expect(lastCells(await (await app.request('/audit-logs/export')).text())[0]).toBe(`"${ORG}","'=1+1"`);
  });
});

describe('the audit entry of an export names the columns that were sent', () => {
  const recorded = () => (vi.mocked(writeRouteAudit).mock.calls[0]![1].details as { columns: string[] }).columns;

  it('without the name of the organization for whole JSON entries, which have its id alone', async () => {
    await post({ format: 'json' });
    expect(recorded()).toContain('orgId');
    expect(recorded()).not.toContain('orgName');
  });

  it('without the details that were left out', async () => {
    await post({ format: 'json', includeDetails: false });
    expect(recorded()).not.toContain('details');
  });

  it.each([
    ['CSV', { format: 'csv' }],
    ['JSON with that column chosen', { format: 'json', columns: ['id', 'orgName'] }],
  ])('with it for %s', async (_name, body) => {
    await post(body);
    expect(recorded().at(-1)).toBe('orgName');
  });
});
