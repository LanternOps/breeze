/**
 * #14783: the audit page and its exports show a corrected entry and its
 * correction together. `routeAuditCorrection.integration.test.ts` proves the
 * same against real rows; here: every read path, the exact column, the SQL.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { PgDialect } from 'drizzle-orm/pg-core';
import { sql, type SQL } from 'drizzle-orm';

const ORG = '11111111-1111-4111-8111-111111111111';
const PARTNER = '99999999-9999-4999-8999-999999999999';
const FIRST = '3f0c1b52-7a7e-4c5e-9a53-0d7f7a1f2b11';
const CORRECTION = '3f0c1b52-7a7e-8c5e-9a53-0d7f7a1f2b11';
const PLAIN = '6a1f0b0e-1111-4222-8333-444455556666';

const state = vi.hoisted(() => ({
  rows: [] as unknown[],
  corrections: [] as unknown[],
  rowWheres: [] as unknown[],
  lookupWheres: [] as unknown[],
  executed: [] as unknown[],
  auth: {} as Record<string, unknown>,
}));

vi.mock('../services', () => ({}));
vi.mock('../services/auditEvents', () => ({ writeAuditEvent: vi.fn(), writeRouteAudit: vi.fn() }));
vi.mock('../db', () => ({
  db: {
    // The page reads `{ log, userName, ... }`; the correction lookup reads `{ id, details }`.
    select: vi.fn((fields: Record<string, unknown>) => {
      const chain: any = {
        from: () => chain,
        leftJoin: () => chain,
        where: (where: unknown) => {
          if (!('log' in fields)) {
            if ('count' in fields) return Promise.resolve([{ count: state.rows.length }]);
            if ('name' in fields) return Promise.resolve([]); // the organizations of an export
            state.lookupWheres.push(where);
            return Promise.resolve(state.corrections);
          }
          state.rowWheres.push(where);
          return Object.assign(Promise.resolve(state.rows.slice(0, 1)), {
            orderBy: () => ({ limit: () => ({ offset: async () => state.rows }) }),
          });
        },
      };
      return chain;
    }),
    execute: vi.fn(async (query: unknown) => {
      state.executed.push(query);
      return (state.rows as Array<{ log: Record<string, any> }>).map(({ log }) => ({
        id: log.id, org_id: log.orgId, partner_id: null, timestamp: log.timestamp, actor_type: log.actorType, actor_id: log.actorId,
        actor_email: log.actorEmail, action: log.action, resource_type: log.resourceType, resource_id: null, resource_name: null,
        details: log.details, ip_address: null, user_agent: null, result: log.result, error_message: log.errorMessage,
        checksum: null, initiated_by: null, user_name: 'Tech', device_hostname: null, device_display_name: null,
      }));
    }),
  },
  withDbTransaction: vi.fn(async (fn: () => unknown) => fn()),
  withDbAccessContext: vi.fn(async (_c: unknown, fn: () => unknown) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => unknown) => fn()),
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
}));
vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => { c.set('auth', state.auth); return next(); }),
  requirePermission: vi.fn(() => async (_c: any, next: any) => next()),
  requireMfa: vi.fn(() => async (_c: any, next: any) => next()),
}));

import { auditLogRoutes } from './auditLogs';
import { auditPartnerReadCondition } from '../services/auditReadScope';

const app = new Hono().route('/audit-logs', auditLogRoutes);
const render = (where: unknown) => new PgDialect().sqlToQuery(sql`${where as SQL}`);

function row(id: string, action: string, over: Record<string, unknown> = {}) {
  return {
    log: {
      id, orgId: ORG, partnerId: null, timestamp: new Date('2026-12-27T10:00:00Z'), actorType: 'user', actorId: 'actor',
      actorEmail: 'tech@example.test', action, resourceType: 'device', resourceId: null, resourceName: null, details: {},
      ipAddress: null, userAgent: null, result: 'success', errorMessage: 'not for the client', initiatedBy: null, ...over,
    },
    userName: 'Tech', deviceHostname: null, deviceDisplayName: null, deviceSiteId: null,
  };
}
const correctionDetails = { correctsEntryId: FIRST, correctsAction: 'device.update', outcome: 'not_saved', part: 'request', firstEntry: 'stored' };
const SENTENCE = `Corrects device.update (${FIRST}): the request that recorded this did not save its database changes.`;
const correctionRow = row(CORRECTION, 'audit.entry.corrected', { result: 'failure', errorMessage: SENTENCE, details: correctionDetails });

beforeEach(() => {
  vi.clearAllMocks();
  state.rows = [correctionRow, row(FIRST, 'device.update'), row(PLAIN, 'device.create')];
  state.corrections = [{ id: CORRECTION, details: correctionDetails }];
  state.rowWheres = [];
  state.lookupWheres = [];
  state.executed = [];
  state.auth = {
    user: { id: 'user-123', email: 'test@example.test' }, scope: 'organization', partnerId: null, orgId: ORG,
    accessibleOrgIds: [ORG], canAccessOrg: () => true, orgCondition: () => sql`true`,
  };
});

const correction = { id: CORRECTION, outcome: 'not_saved', part: 'request' };
const corrects = { id: FIRST, action: 'device.update', outcome: 'not_saved' };

describe('entries carry both directions', () => {
  it.each([
    ['the list', '/audit-logs', 'entries'],
    ['/logs', '/audit-logs/logs', 'data'],
    ['the fast path of the dashboard', '/audit-logs/logs?limit=5&skipCount=true', 'data'],
    ['search', '/audit-logs/search?q=device', 'data'],
  ])('%s', async (_name, path, key) => {
    const res = await app.request(path);
    expect(res.status).toBe(200);
    const entries = (await res.json() as Record<string, any>)[key] as Array<Record<string, any>>;
    expect(entries.map((entry) => [entry.id, entry.correction, entry.corrects, entry.errorMessage])).toEqual([
      [CORRECTION, null, corrects, SENTENCE],
      [FIRST, correction, null, undefined],
      [PLAIN, null, null, undefined],
    ]);
  });

  it('a single entry, in both directions', async () => {
    const correcting = await (await app.request(`/audit-logs/logs/${CORRECTION}`)).json() as Record<string, unknown>;
    expect(correcting).toMatchObject({ correction: null, corrects, errorMessage: SENTENCE });
    state.rows = [row(FIRST, 'device.update')];
    const first = await (await app.request(`/audit-logs/logs/${FIRST}`)).json() as Record<string, unknown>;
    expect(first).toMatchObject({ correction, corrects: null });
    expect(first).not.toHaveProperty('errorMessage');
  });

  it('marks a corrected entry although the action filter leaves its correction out', async () => {
    state.rows = [row(FIRST, 'device.update')];
    const body = await (await app.request('/audit-logs?action=device')).json() as { entries: Array<Record<string, unknown>> };
    expect(body.entries[0]!.correction).toEqual(correction);
    const lookup = render(state.lookupWheres[0]);
    expect(lookup.sql).toContain('"audit_logs"."id" in');
    expect(lookup.params).toEqual([CORRECTION, 'audit.entry.corrected']);
  });
});

describe('reports and stats show the number of corrected entries beside each count', () => {
  const report = async (path: string) => await (await app.request(`/audit-logs${path}`)).json() as Record<string, any>;
  const LOGIN = '7b2f0b0e-1111-4222-8333-444455556666';
  const loginCorrection = `${LOGIN.slice(0, 14)}8${LOGIN.slice(15)}`;

  beforeEach(() => {
    // The query leaves the correcting entries out (next test), so the rows hold none.
    state.rows = [
      row(FIRST, 'device.create'), row(PLAIN, 'device.create'), row(LOGIN, 'user.login'),
      row(crypto.randomUUID(), 'data.access', { actorId: 'other', actorEmail: 'other@example.test' }),
    ];
    state.corrections = [
      { id: CORRECTION, details: { ...correctionDetails, correctsAction: 'device.create' } },
      { id: loginCorrection, details: { ...correctionDetails, correctsEntryId: LOGIN, correctsAction: 'user.login', outcome: 'unknown' } },
    ];
  });

  it.each(['/reports/user-activity', '/reports/security-events', '/reports/compliance', '/stats'])(
    '%s does not read a correcting entry as an action', async (path) => {
      await report(path);
      const where = render(state.rowWheres[0]);
      expect(where.sql).toMatch(/"audit_logs"\."action" <> \$\d+/);
      expect(where.params).toContain('audit.entry.corrected');
    });

  it('user activity: per person and in total', async () => {
    const body = await report('/reports/user-activity');
    expect(body).toMatchObject({ totalUsers: 2, totalEvents: 4, corrected: 2 });
    const perUser = body.actionsPerUser.map((user: any) => [user.userId, user.actionCount, user.corrected]);
    expect(perUser).toEqual([['actor', 3, 2], ['other', 1, 0]]);
    expect(body.topUsers).toEqual(body.actionsPerUser);
    expect(body.recentActivity.map((entry: any) => [entry.id, entry.correction?.outcome ?? null, entry.corrects]).slice(0, 3))
      .toEqual([[FIRST, 'not_saved', null], [PLAIN, null, null], [LOGIN, 'unknown', null]]);
  });

  it('security events: every named count and each action', async () => {
    const body = await report('/reports/security-events');
    expect(body).toMatchObject({
      totalEvents: 1, corrected: 1, loginAttempts: 1, loginAttemptsCorrected: 1,
      failedLogins: 0, failedLoginsCorrected: 0, permissionChanges: 0, permissionChangesCorrected: 0,
      byAction: [{ action: 'user.login', count: 1, corrected: 1 }],
    });
    expect(body.recentEvents[0]).toMatchObject({ id: LOGIN, correction: { id: loginCorrection, outcome: 'unknown' }, corrects: null });
  });

  it('compliance: every named count and each action', async () => {
    const body = await report('/reports/compliance');
    expect(body).toMatchObject({
      totalEvents: 3, corrected: 1, dataAccess: 1, dataAccessCorrected: 0,
      dataChanges: 2, dataChangesCorrected: 1, exports: 0, exportsCorrected: 0,
      byAction: [{ action: 'device.create', count: 2, corrected: 1 }, { action: 'data.access', count: 1, corrected: 0 }],
    });
    expect(body.recentEvents.map((entry: any) => entry.correction?.outcome ?? null)).toEqual(['not_saved', null, null]);
  });

  it('stats: per category and per person', async () => {
    const body = await report('/stats');
    expect(body).toMatchObject({
      totalEvents: 4, corrected: 2,
      byCategory: [
        { category: 'device', count: 2, corrected: 1 },
        { category: 'authentication', count: 1, corrected: 1 },
        { category: 'compliance', count: 1, corrected: 0 },
      ],
    });
    expect(body.byUser).toEqual([
      { userId: 'actor', userName: 'Tech', actionCount: 3, corrected: 2 },
      { userId: 'other', userName: 'Tech', actionCount: 1, corrected: 0 },
    ]);
  });
});

describe('exports', () => {
  const post = (body: Record<string, unknown>) =>
    app.request('/audit-logs/export', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  /** The two cells of the organization stand after it. */
  const correctionCells = (csv: string) => csv.split('\n').map((line) => line.split(',').at(-3));

  it.each([
    ['GET', () => app.request('/audit-logs/export')],
    ['POST', () => post({ format: 'csv' })],
  ])('%s csv has a column `correction` after the details', async (_name, request) => {
    const csv = await (await request()).text();
    expect(csv.split('\n')[0]!.endsWith('"details","correction","orgId","orgName"')).toBe(true);
    expect(correctionCells(csv)).toEqual(['"correction"', `"corrects ${FIRST}"`, '"not_saved"', '""']);
  });

  it.each([
    ['id,action', ['id', 'action', 'correction']],
    ['result,id', ['result', 'id', 'correction']],
    ['correction,action,id', ['action', 'id', 'correction']],
    ['id,correction', ['id', 'correction']],
    ['id,timestamp', ['id', 'timestamp']],
  ])('chosen columns %s give %j', async (columns, expected) => {
    const csv = await (await app.request(`/audit-logs/export?columns=${columns}`)).text();
    expect(csv.split('\n')[0]).toBe(expected.map((name) => `"${name}"`).join(','));
    const json = await (await post({ format: 'json', columns: columns.split(',') })).json() as { data: Array<Record<string, string>> };
    expect(Object.keys(json.data[0]!)).toEqual(expected);
    if (expected.includes('correction')) {
      expect(json.data.map((entry) => entry.correction)).toEqual([`corrects ${FIRST}`, 'not_saved', '']);
    } else {
      expect(state.lookupWheres).toEqual([]); // no lookup for a column nobody gets
    }
  });

  it('json without chosen columns carries the fields of the list', async () => {
    const json = await (await post({ format: 'json' })).json() as { data: Array<Record<string, unknown>> };
    expect(json.data.map((entry) => [entry.correction, entry.corrects])).toEqual([[null, corrects], [correction, null], [null, null]]);
  });

  it('looks corrections up in groups of 1,000', async () => {
    state.rows = Array.from({ length: 2_001 }, () => row(crypto.randomUUID(), 'device.update'));
    state.corrections = [];
    await (await app.request('/audit-logs/export')).text();
    expect(state.lookupWheres.map((where) => render(where).params.length - 1)).toEqual([1_000, 1_000, 1]);
  });
});

describe('which corrections are left out', () => {
  const HIDDEN = /NOT \([^)]*"audit_logs"\."action" = \$\d+ AND coalesce\("audit_logs"\."details"->>'correctsAction', ''\) IN \(\$\d+, \$\d+\)\)/;

  it('excludeActions also hides the corrections of the excluded actions, in both query paths', async () => {
    await app.request('/audit-logs?excludeActions=agent.a,agent.b');
    expect(render(state.rowWheres[0]).sql).toMatch(HIDDEN);
    await app.request('/audit-logs/logs?limit=5&skipCount=true&excludeActions=agent.a,agent.b');
    const fast = render(state.executed[0]);
    expect(fast.sql).toMatch(HIDDEN);
    expect(fast.params).toContain('audit.entry.corrected');
    state.rowWheres = [];
    await app.request('/audit-logs');
    expect(render(state.rowWheres[0]).params).not.toContain('audit.entry.corrected');
  });

  it('reads every path, the fast one too, with the shared rule for partner entries', async () => {
    const partner = {
      ...state.auth, scope: 'partner', partnerId: PARTNER, orgId: null, partnerOrgAccess: 'selected', principal: { kind: 'user_session' },
    };
    state.auth = partner;
    const shared = render(auditPartnerReadCondition(partner as never)!);
    const text = (query: { sql: string }) => query.sql.replace(/\$\d+/g, '$');
    await app.request('/audit-logs');
    await app.request('/audit-logs/logs?limit=5&skipCount=true');
    await app.request(`/audit-logs/logs/${FIRST}`);
    await app.request('/audit-logs/export');
    expect(state.rowWheres).toHaveLength(6); // the list: three time windows, then all entries; one entry; the export
    for (const query of [...state.rowWheres, state.executed[0]].map(render)) {
      expect(text(query).split(text(shared))).toHaveLength(2); // the shared rule, once
    }
    state.auth = { ...partner, partnerOrgAccess: 'all' };
    state.rowWheres = [];
    await app.request('/audit-logs');
    expect(render(state.rowWheres[0]).sql).not.toContain('correctsAction');
  });
});
