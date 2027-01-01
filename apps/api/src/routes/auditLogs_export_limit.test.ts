import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { AUDIT_EXPORT_MAX_ROWS } from '@breeze/shared';

// An export writes at most AUDIT_EXPORT_MAX_ROWS lines. A cut file says so in
// its last line, and a complete file carries no such line.

const state = vi.hoisted(() => ({
  stored: 0,
  counted: 0,
  countFails: false,
  // Every statement around the count, in order.
  steps: [] as string[],
  limits: [] as number[],
  countWheres: [] as unknown[],
  rowWheres: [] as unknown[],
}));

vi.mock('../services', () => ({}));
vi.mock('../services/auditEvents', () => ({ writeAuditEvent: vi.fn(), writeRouteAudit: vi.fn() }));

vi.mock('../db', () => {
  const row = (i: number) => ({
    log: {
      id: `audit-${i}`, orgId: 'org', partnerId: null, timestamp: new Date('2026-05-02T12:00:00Z'),
      actorType: 'user', actorId: 'actor', actorEmail: 'tech@example.com', action: 'user.login',
      resourceType: 'user', resourceId: null, resourceName: null, details: {}, ipAddress: null,
      userAgent: null, result: i === 0 ? 'denied' : 'success', initiatedBy: null,
    },
    userName: 'Tech', deviceHostname: null, deviceDisplayName: null,
  });
  const chain: any = {
    leftJoin: vi.fn(() => chain),
    where: vi.fn((where: unknown) => ({
      then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => {
        state.counted += 1;
        state.steps.push('count');
        state.countWheres.push(where);
        if (state.countFails) return Promise.reject(new Error('canceling statement')).then(resolve, reject);
        return Promise.resolve([{ count: state.stored }]).then(resolve, reject);
      },
      orderBy: vi.fn(() => ({
        limit: vi.fn((limit: number) => ({
          offset: vi.fn(async () => {
            state.limits.push(limit);
            state.rowWheres.push(where);
            return Array.from({ length: Math.min(limit, state.stored) }, (_, i) => row(i));
          }),
        })),
      })),
    })),
  };
  return {
    db: {
      select: vi.fn(() => ({ from: vi.fn(() => chain) })),
      execute: vi.fn(async (query: unknown) => {
        const text = JSON.stringify(query);
        state.steps.push(text.includes('prior_ms') ? `limit ${/5000/.test(text) ? 5000 : 'other'}` : `restore ${/60000ms/.test(text) ? 60000 : 'other'}`);
        return [{ prior_ms: 60_000 }];
      }),
    },
    withDbTransaction: vi.fn(async (fn: () => unknown) => {
      state.steps.push('savepoint');
      return fn();
    }),
    withDbAccessContext: vi.fn(async (_c: unknown, fn: () => unknown) => fn()),
    withSystemDbAccessContext: vi.fn(async (fn: () => unknown) => fn()),
    runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
    SYSTEM_DB_ACCESS_CONTEXT: { scope: 'system', orgId: null, accessibleOrgIds: null },
  };
});

vi.mock('../db/schema', () => ({
  auditLogs: {
    orgId: 'orgId', actorId: 'actorId', timestamp: 'timestamp', id: 'id', partnerId: 'partnerId',
    action: 'action', actorEmail: 'actorEmail', resourceType: 'resourceType',
    resourceName: 'resourceName', details: 'details',
  },
  users: { id: 'id', name: 'name', email: 'email' },
  organizations: { id: 'id', name: 'name', type: 'type' },
  devices: { agentId: 'agentId', hostname: 'hostname', displayName: 'displayName', siteId: 'siteId' },
}));

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', {
      user: { id: 'user-123', email: 'test@example.com' }, scope: 'organization', partnerId: null,
      orgId: '11111111-1111-4111-8111-111111111111',
      accessibleOrgIds: ['11111111-1111-4111-8111-111111111111'],
      canAccessOrg: () => true, orgCondition: () => undefined,
    });
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => async (_c: any, next: any) => next()),
  requireMfa: vi.fn(() => async (_c: any, next: any) => next()),
}));

const get = (app: Hono) => app.request('/audit-logs/export?columns=id,action&action=user');
const post = (app: Hono, format: string) => app.request('/audit-logs/export', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ format, columns: ['id', 'action'] }),
});

describe('audit export line limit', () => {
  let app: Hono;

  beforeEach(async () => {
    vi.clearAllMocks();
    Object.assign(state, { stored: 0, counted: 0, countFails: false, steps: [], limits: [], countWheres: [], rowWheres: [] });
    const { auditLogRoutes } = await import('./auditLogs');
    app = new Hono();
    app.route('/audit-logs', auditLogRoutes);
  }, 60_000);

  it.each([
    ['GET', get],
    ['POST csv', (a: Hono) => post(a, 'csv')],
  ])('%s: a cut file ends with how many of how many lines it holds', async (_name, request) => {
    state.stored = AUDIT_EXPORT_MAX_ROWS + 2_345;
    const res = await request(app);
    expect(res.status).toBe(200);
    const lines = (await res.text()).split('\n');
    expect(lines[0]).toBe('"id","action","correction"');
    // Header, the rows, the note.
    expect(lines).toHaveLength(1 + AUDIT_EXPORT_MAX_ROWS + 1);
    expect(lines.at(-2)).toBe(`"audit-${AUDIT_EXPORT_MAX_ROWS - 1}","user.login",""`);
    expect(lines.at(-1)).toContain('newest 10000 of 12345 matching lines');
    // The total covers exactly the lines the export reads.
    expect(state.countWheres[0]).toBe(state.rowWheres[0]);
  });

  it('a file of exactly the limit is complete: no note and no count', async () => {
    state.stored = AUDIT_EXPORT_MAX_ROWS;
    const lines = (await (await get(app)).text()).split('\n');
    expect(lines).toHaveLength(1 + AUDIT_EXPORT_MAX_ROWS);
    expect(lines.at(-1)).toContain('user.login');
    expect(state.counted).toBe(0);
  });

  it('JSON says whether it is cut and out of how many lines', async () => {
    state.stored = AUDIT_EXPORT_MAX_ROWS + 1;
    const cut = await (await post(app, 'json')).json();
    expect(cut).toMatchObject({ total: AUDIT_EXPORT_MAX_ROWS, matched: AUDIT_EXPORT_MAX_ROWS + 1, truncated: true });
    expect(cut.data).toHaveLength(AUDIT_EXPORT_MAX_ROWS);
    state.stored = 2;
    expect(await (await post(app, 'json')).json()).toMatchObject({ total: 2, matched: 2, truncated: false });
  });

  it('still gives the file when the matching lines cannot be counted, and says that there are more', async () => {
    const { withDbTransaction } = await import('../db');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    state.stored = AUDIT_EXPORT_MAX_ROWS + 5;
    state.countFails = true;
    const res = await get(app);
    expect(res.status).toBe(200);
    const lines = (await res.text()).split('\n');
    expect(lines).toHaveLength(1 + AUDIT_EXPORT_MAX_ROWS + 1);
    expect(lines.at(-1)).toContain('newest 10000 matching lines, and more match');
    expect(withDbTransaction).toHaveBeenCalledTimes(1);
    expect(await (await post(app, 'json')).json()).toMatchObject({ matched: null, truncated: true });
  });

  it('counts under its own limit of 5 seconds, inside a savepoint, and puts the limit back', async () => {
    state.stored = AUDIT_EXPORT_MAX_ROWS + 5;
    expect((await get(app)).status).toBe(200);
    expect(state.steps).toEqual(['savepoint', 'limit 5000', 'count', 'restore 60000']);
  });

  it.each([
    ['the default columns', undefined, true, 17],
    ['no details', undefined, false, 16],
    ['three columns, and the correction that follows a result', ['id', 'result', 'details'], true, 4],
    ['a column that is left out', ['id', 'action', 'details'], false, 3],
    ['one column', ['id'], true, 1],
  ])('the note has as many cells as the header: %s', async (_name, columns, includeDetails, width) => {
    state.stored = AUDIT_EXPORT_MAX_ROWS + 1;
    const res = await app.request('/audit-logs/export', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ format: 'csv', columns, includeDetails }),
    });
    const lines = (await res.text()).split('\n');
    // No cell of these two lines holds a quoted comma of the form `","`.
    const cells = (line: string) => line.split('","').length;
    expect(cells(lines[0]!)).toBe(width);
    expect(cells(lines.at(-1)!)).toBe(width);
    expect(lines.at(-1)).toMatch(/^"INCOMPLETE: /);
  });

  it('the audit entry of a cut export names both numbers', async () => {
    const { writeRouteAudit } = await import('../services/auditEvents');
    state.stored = AUDIT_EXPORT_MAX_ROWS + 5;
    await get(app);
    expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      details: expect.objectContaining({ rowCount: AUDIT_EXPORT_MAX_ROWS, matchedCount: AUDIT_EXPORT_MAX_ROWS + 5 }),
    }));
  });

  it('the list gives the result of every action', async () => {
    state.stored = 2;
    const body = await (await app.request('/audit-logs?limit=5')).json();
    expect(body.entries.map((entry: { result: string }) => entry.result)).toEqual(['denied', 'success']);
  });
});
