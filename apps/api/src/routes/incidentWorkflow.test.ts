/**
 * POST /incidents/:id/status and POST /incidents/:id/notes, behind the real
 * scope, permission and MFA gates (only the token check and the role lookup are
 * replaced). What the row lock and the access conditions do on a database is in
 * __tests__/integration/incidentWorkflow.integration.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

const ORG = '22222222-2222-4222-8222-222222222222';
const ID = '33333333-3333-4333-8333-333333333333';
const USER = '11111111-1111-4111-8111-111111111111';

const state = vi.hoisted(() => ({
  auth: {} as Record<string, unknown>,
  grants: [] as { resource: string; action: string }[],
}));

vi.mock('../db', () => ({
  db: { select: vi.fn(), insert: vi.fn(), update: vi.fn(), transaction: vi.fn() },
  runAfterDbContextCommit: vi.fn((_label: string, work: () => unknown) => { void work(); }),
  runOutsideDbContext: vi.fn((fn: () => unknown) => fn()),
  withDbAccessContext: vi.fn((_ctx: unknown, fn: () => unknown) => fn()),
  withSystemDbAccessContext: vi.fn((fn: () => unknown) => fn()),
}));
vi.mock('../middleware/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../middleware/auth')>()),
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', state.auth);
    return next();
  }),
}));
vi.mock('../services/permissions', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/permissions')>()),
  getUserPermissions: vi.fn(async () => ({
    permissions: state.grants, partnerId: null, orgId: null, roleId: 'r', scope: 'organization',
  })),
}));
vi.mock('../services/eventBus', () => ({ publishEvent: vi.fn().mockResolvedValue('event-id') }));
vi.mock('../services/auditEvents', () => ({ writeRouteAudit: vi.fn() }));
const scope = vi.hoisted(() => ({ scopeIncidentsForCaller: vi.fn() }));
vi.mock('../services/incidentAccess', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/incidentAccess')>()),
  scopeIncidentsForCaller: scope.scopeIncidentsForCaller,
}));

import { db, runAfterDbContextCommit } from '../db';
import { incidentRoutes } from './incidents';
import { publishEvent } from '../services/eventBus';
import { writeRouteAudit } from '../services/auditEvents';

const app = new Hono();
app.route('/incidents', incidentRoutes);

const stored = (over: Record<string, unknown> = {}) => ({
  id: ID, orgId: ORG, title: 'War room', status: 'detected', containedAt: null, affectedDevices: [],
  timeline: [{ at: '2026-12-01T00:00:00.000Z', type: 'incident_created', actor: 'user', summary: 'Incident created' }],
  ...over,
});

/** One transaction: its row read (with the lock it asked for) and its write. */
function transaction(row: Record<string, unknown> | null) {
  const calls = { lock: vi.fn(), where: vi.fn(), set: vi.fn() };
  vi.mocked(db.transaction).mockImplementationOnce(async (callback: any) =>
    callback({
      select: () => ({
        from: () => ({
          where: (where: unknown) => {
            calls.where(where);
            return { limit: () => ({ for: async (mode: unknown) => { calls.lock(mode); return row ? [row] : []; } }) };
          },
        }),
      }),
      update: () => ({
        set: (values: Record<string, unknown>) => {
          calls.set(values);
          return { where: () => ({ returning: async () => [{ ...row, ...values }] }) };
        },
      }),
    }));
  return calls;
}

const post = (path: string, body: unknown) =>
  app.request(`/incidents/${ID}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t' },
    body: JSON.stringify(body),
  });

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(db.transaction).mockReset();
  scope.scopeIncidentsForCaller.mockImplementation(async (_auth: unknown, rows: unknown[]) => rows);
  state.grants = [{ resource: 'alerts', action: 'read' }, { resource: 'alerts', action: 'write' }];
  state.auth = {
    user: { id: USER, email: 'ops@example.com', name: 'Ops User', isPlatformAdmin: false },
    token: { mfa: true },
    scope: 'organization',
    orgId: ORG,
    partnerId: null,
    accessibleOrgIds: [ORG],
    orgCondition: () => undefined,
    canAccessOrg: () => true,
  };
});

describe.each([
  ['/status', { status: 'analyzing' }],
  ['/notes', { text: 'Called the customer' }],
  ['/close', { summary: 'All machines rebuilt' }],
])('POST /incidents/:id%s gates', (path, body) => {
  it('refuses a caller with read access only', async () => {
    state.grants = [{ resource: 'alerts', action: 'read' }];
    expect((await post(path, body)).status).toBe(403);
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it('refuses a session without a second factor', async () => {
    state.auth = { ...state.auth, token: { mfa: false } };
    const res = await post(path, body);
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('MFA_REQUIRED');
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it('answers 404 for an incident the access conditions do not give, and reads it with a row lock', async () => {
    state.auth = { ...state.auth, allowedSiteIds: ['55555555-5555-4555-8555-555555555555'] };
    const tx = transaction(null);
    expect((await post(path, body)).status).toBe(404);
    expect(tx.lock).toHaveBeenCalledWith('update');
    const query = new PgDialect().sqlToQuery(tx.where.mock.calls[0]![0] as SQL);
    expect(query.sql).toContain('"devices"."site_id" in');
    expect(tx.set).not.toHaveBeenCalled();
    expect(publishEvent).not.toHaveBeenCalled();
    expect(writeRouteAudit).not.toHaveBeenCalled();
  });

  it('answers with the incident as the caller may see it', async () => {
    transaction(stored({ status: path === '/close' ? 'contained' : 'detected' }));
    scope.scopeIncidentsForCaller.mockResolvedValue([{ id: ID, narrowed: true }]);
    const res = await post(path, body);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ id: ID, narrowed: true });
  });
});

describe('POST /incidents/:id/status', () => {
  it.each([
    ['detected', 'analyzing'], ['detected', 'contained'], ['analyzing', 'contained'],
    ['analyzing', 'recovering'], ['contained', 'recovering'], ['recovering', 'contained'],
  ])('moves %s to %s with a timeline entry, an event and an audit entry', async (from, to) => {
    const tx = transaction(stored({ status: from }));
    const res = await post('/status', { status: to });
    expect(res.status).toBe(200);
    expect((await res.json()).status).toBe(to);
    const written = tx.set.mock.calls[0]![0];
    expect(written.status).toBe(to);
    expect(written.timeline).toHaveLength(2);
    expect(written.timeline[1]).toMatchObject({
      type: 'status_changed',
      actor: 'user',
      metadata: { previousStatus: from, status: to, userId: USER, userName: 'Ops User' },
    });
    expect(publishEvent).toHaveBeenCalledTimes(1);
    expect(publishEvent).toHaveBeenCalledWith(
      to === 'contained' ? 'incident.contained' : 'incident.status_changed',
      ORG,
      { incidentId: ID, previousStatus: from, status: to },
      'incidents-route',
      { userId: USER },
    );
    expect(writeRouteAudit).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      orgId: ORG, action: 'incident.status', resourceId: ID, details: { previousStatus: from, nextStatus: to },
    }));
  });

  it.each([
    ['detected', 'recovering'], ['contained', 'analyzing'],
    ['recovering', 'analyzing'], ['closed', 'analyzing'], ['closed', 'contained'], ['closed', 'recovering'],
  ])('refuses %s to %s', async (from, to) => {
    const tx = transaction(stored({ status: from }));
    expect((await post('/status', { status: to })).status).toBe(400);
    expect(tx.set).not.toHaveBeenCalled();
    expect(publishEvent).not.toHaveBeenCalled();
  });

  it('refuses a status that does not exist, and detected', async () => {
    for (const status of ['analysing', 'detected']) expect((await post('/status', { status })).status).toBe(400);
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it('refuses closed and names the close route', async () => {
    const res = await post('/status', { status: 'closed' });
    expect(res.status).toBe(400);
    expect((await res.json()).error).toContain(`/incidents/${ID}/close`);
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it('answers the same status again with 200 and writes nothing', async () => {
    const tx = transaction(stored({ status: 'analyzing' }));
    const res = await post('/status', { status: 'analyzing' });
    expect(res.status).toBe(200);
    expect((await res.json()).status).toBe('analyzing');
    expect(tx.set).not.toHaveBeenCalled();
    expect(publishEvent).not.toHaveBeenCalled();
    expect(writeRouteAudit).not.toHaveBeenCalled();
  });

  it('sets the containment time when it is empty, and keeps one that is there', async () => {
    const first = transaction(stored({ status: 'analyzing' }));
    await post('/status', { status: 'contained' });
    expect(first.set.mock.calls[0]![0].containedAt).toBeInstanceOf(Date);

    const earlier = new Date('2026-12-02T00:00:00.000Z');
    const again = transaction(stored({ status: 'recovering', containedAt: earlier }));
    await post('/status', { status: 'contained' });
    expect(again.set.mock.calls[0]![0].containedAt ?? earlier).toBe(earlier);
  });

  it('publishes only once the change is committed', async () => {
    vi.mocked(runAfterDbContextCommit).mockImplementationOnce(() => undefined); // the commit did not come
    transaction(stored());
    expect((await post('/status', { status: 'analyzing' })).status).toBe(200);
    expect(runAfterDbContextCommit).toHaveBeenCalledTimes(1);
    expect(publishEvent).not.toHaveBeenCalled();
  });

  it('answers 200 when the event cannot be published', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.mocked(publishEvent).mockRejectedValueOnce(new Error('redis down'));
    transaction(stored());
    expect((await post('/status', { status: 'analyzing' })).status).toBe(200);
    expect(log).toHaveBeenCalled();
    log.mockRestore();
  });
});

describe('POST /incidents/:id/notes', () => {
  it('adds one entry with who wrote it and leaves the status alone', async () => {
    const tx = transaction(stored());
    const res = await post('/notes', { text: '  Called the customer\nNo answer  ' });
    expect(res.status).toBe(200);
    const written = tx.set.mock.calls[0]![0];
    expect(written).not.toHaveProperty('status');
    expect(written.timeline).toHaveLength(2);
    expect(written.timeline[1]).toMatchObject({
      type: 'note', actor: 'user', summary: 'Called the customer\nNo answer', metadata: { userId: USER, userName: 'Ops User' },
    });
    // The audit entry says that a note was added, not what it says.
    const audit = vi.mocked(writeRouteAudit).mock.calls[0]![1];
    expect(audit).toMatchObject({ orgId: ORG, action: 'incident.note.add', resourceId: ID });
    expect(JSON.stringify(audit)).not.toContain('Called the customer');
  });

  it('takes a note on a closed incident', async () => {
    const tx = transaction(stored({ status: 'closed' }));
    expect((await post('/notes', { text: 'Insurer informed' })).status).toBe(200);
    expect(tx.set).toHaveBeenCalledTimes(1);
  });

  it.each([['empty', ''], ['only spaces', '   \n '], ['too long', 'x'.repeat(10_001)]])('refuses a note that is %s', async (_name, text) => {
    expect((await post('/notes', { text })).status).toBe(400);
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it('counts the length after the spaces around it are gone', async () => {
    transaction(stored());
    expect((await post('/notes', { text: ` ${'x'.repeat(10_000)} ` })).status).toBe(200);
  });
});

describe('POST /incidents/:id/close', () => {
  it('records who closed it', async () => {
    const tx = transaction(stored({ status: 'contained' }));
    await post('/close', { summary: 'All machines rebuilt', lessonsLearned: 'Patch sooner' });
    expect(tx.set.mock.calls[0]![0].timeline[1]).toMatchObject({
      type: 'incident_closed', metadata: { lessonsLearned: 'Patch sooner', userId: USER, userName: 'Ops User' },
    });
  });

  it('refuses an incident that is closed already, so the first summary stays', async () => {
    const tx = transaction(stored({ status: 'closed' }));
    expect((await post('/close', { summary: 'Second summary' })).status).toBe(400);
    expect(tx.set).not.toHaveBeenCalled();
  });
});
