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
import { auditLogRoutes } from './auditLogs';

const app = new Hono().route('/audit-logs', auditLogRoutes);

function row(id: string, orgId: string | null, action = 'user.login') {
  return {
    log: {
      id, orgId, partnerId: orgId ? null : PARTNER, timestamp: new Date('2026-12-27T10:00:00Z'), actorType: 'user', actorId: 'actor',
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
  state.rows = [row('of-org', ORG), row('of-partner', null)];
  state.organizations = [{ id: ORG, name: 'Acme Dental' }];
  state.nameWheres = [];
});

describe('an entry says whose it is', () => {
  const whose = (entries: Array<Record<string, unknown>>) => entries.map((entry) => [entry.id, entry.orgId]);
  const expected = [['of-org', ORG], ['of-partner', null]];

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
    state.rows = [row('of-org', ORG, 'data.access'), row('of-partner', null, 'data.access')];
    const body = await (await app.request('/audit-logs/reports/compliance')).json() as { recentEvents: Array<Record<string, unknown>> };
    expect(whose(body.recentEvents)).toEqual(expected);
  });

  it.each([['of-org', ORG], ['of-partner', null]])('one entry: %s', async (id, orgId) => {
    state.rows = [row(id, orgId)];
    expect(await (await app.request(`/audit-logs/logs/${id}`)).json()).toMatchObject({ id, orgId });
  });

  it('the JSON export, with no read of names', async () => {
    const body = await (await post({ format: 'json' })).json() as { data: Array<Record<string, unknown>> };
    expect(whose(body.data)).toEqual(expected);
    expect(state.nameWheres).toEqual([]);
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
    state.rows = [row('of-org', ORG), row('of-partner', null), row('of-deleted', GONE)];
    const csv = await (await request()).text();
    expect(header(csv)).toEqual(COLUMNS);
    expect(lastCells(csv)).toEqual([`"${ORG}","Acme Dental"`, '"",""', `"${GONE}",""`]);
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

  it('writes a name that a spreadsheet would run as text', async () => {
    state.organizations = [{ id: ORG, name: '=1+1' }];
    expect(lastCells(await (await app.request('/audit-logs/export')).text())[0]).toBe(`"${ORG}","'=1+1"`);
  });
});
