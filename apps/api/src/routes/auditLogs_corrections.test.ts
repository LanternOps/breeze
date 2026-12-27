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
import { auditPartnerRowCondition } from '../services/auditReadScope';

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

  it('leaves the reports as they were', async () => {
    const body = await (await app.request('/audit-logs/reports/user-activity')).json() as { recentActivity: Array<Record<string, unknown>> };
    expect(body.recentActivity).toHaveLength(3);
    for (const entry of body.recentActivity) {
      expect(entry).not.toHaveProperty('correction');
      expect(entry).not.toHaveProperty('corrects');
    }
  });
});

describe('exports', () => {
  const post = (body: Record<string, unknown>) =>
    app.request('/audit-logs/export', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const lastCells = (csv: string) => csv.split('\n').map((line) => line.split(',').at(-1));

  it.each([
    ['GET', () => app.request('/audit-logs/export')],
    ['POST', () => post({ format: 'csv' })],
  ])('%s csv has a last column `correction`', async (_name, request) => {
    const csv = await (await request()).text();
    expect(csv.split('\n')[0]!.endsWith('"details","correction"')).toBe(true);
    expect(lastCells(csv)).toEqual(['"correction"', `"corrects ${FIRST}"`, '"not_saved"', '""']);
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

  it('gives a partner caller the correction of a partner entry exactly when they get the entry', async () => {
    const partner = {
      ...state.auth, scope: 'partner', partnerId: PARTNER, orgId: null, partnerOrgAccess: 'selected', principal: { kind: 'user_session' },
    };
    state.auth = partner;
    const pattern = render(auditPartnerRowCondition(partner as never)!).params[0];
    await app.request('/audit-logs');
    await app.request('/audit-logs/logs?limit=5&skipCount=true');
    await app.request(`/audit-logs/logs/${FIRST}`);
    await app.request('/audit-logs/export');
    expect(state.rowWheres).toHaveLength(3);
    for (const query of [...state.rowWheres, state.executed[0]].map(render)) {
      expect(query.sql).toMatch(/"audit_logs"\."details"->>'correctsAction' !~ \$\d+ OR "audit_logs"\."actor_id"::text = \$\d+/);
      expect(query.params.filter((param) => param === pattern)).toHaveLength(2); // the entry, and what a correction corrects
    }
    state.auth = { ...partner, partnerOrgAccess: 'all' };
    state.rowWheres = [];
    await app.request('/audit-logs');
    expect(render(state.rowWheres[0]).sql).not.toContain('correctsAction');
  });
});
