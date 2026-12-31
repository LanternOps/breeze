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
  const calls = { lock: vi.fn(), where: vi.fn(), set: vi.fn(), insert: vi.fn() };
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
      insert: () => ({
        values: (values: Record<string, unknown>) => {
          calls.insert(values);
          return { returning: async () => [{ id: 'new-row', ...values }] };
        },
      }),
      update: () => ({
        set: (values: Record<string, unknown>) => {
          calls.set(values);
          return { where: () => Object.assign(Promise.resolve(), { returning: async () => [{ ...row, ...values }] }) };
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
  ['/evidence', { evidenceType: 'log', storagePath: 's3://evidence/a.log', hash: 'a'.repeat(64) }],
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

  it.skipIf(path === '/evidence')('answers with the incident as the caller may see it', async () => {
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

  it.each([['empty', ''], ['only spaces', '   \n '], ['too long', 'x'.repeat(4_001)]])('refuses a note that is %s', async (_name, text) => {
    expect((await post('/notes', { text })).status).toBe(400);
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it('takes 500 notes and refuses the next one with a reason; what the system writes does not count', async () => {
    const entries = (type: string, n: number) => Array.from({ length: n }, (_, i) => ({ at: '2026-12-01T00:00:00.000Z', type, actor: 'user', summary: `${type} ${i}` }));
    const last = transaction(stored({ timeline: [...entries('evidence_collected', 700), ...entries('note', 499)] }));
    expect((await post('/notes', { text: 'Number 500' })).status).toBe(200);
    expect(last.set).toHaveBeenCalledTimes(1);

    const full = transaction(stored({ timeline: entries('note', 500) }));
    const res = await post('/notes', { text: 'Number 501' });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: expect.stringContaining('500 notes'), code: 'INCIDENT_NOTE_LIMIT' });
    expect(full.set).not.toHaveBeenCalled();
    expect(writeRouteAudit).toHaveBeenCalledTimes(1);

    const system = transaction(stored({ timeline: entries('note', 500) }));
    expect((await post('/status', { status: 'analyzing' })).status).toBe(200);
    expect(system.set).toHaveBeenCalledTimes(1);
  });

  it('says when the incident was last changed', async () => {
    const tx = transaction(stored());
    await post('/notes', { text: 'Called the customer' });
    expect(tx.set.mock.calls[0]![0].updatedAt).toBeInstanceOf(Date);
  });

  it('counts the length after the spaces around it are gone', async () => {
    transaction(stored());
    expect((await post('/notes', { text: ` ${'x'.repeat(4_000)} ` })).status).toBe(200);
  });
});

describe('the answer to a step and to a note', () => {
  it.each([['/status', { status: 'analyzing' }], ['/notes', { text: 'Called the customer' }]])('%s does not carry the timeline', async (path, body) => {
    transaction(stored());
    const answer = await (await post(path, body)).json();
    expect(answer).toMatchObject({ id: ID, title: 'War room' });
    expect(answer).not.toHaveProperty('timeline');
  });
});

describe('texts the database cannot hold', () => {
  const RAW = 'Called\u0000 the \ud83d customer \ud83d\ude00';
  const STORED = 'Called the  customer \ud83d\ude00';

  it('a note loses the characters, and keeps whole emoji', async () => {
    const tx = transaction(stored());
    expect((await post('/notes', { text: RAW })).status).toBe(200);
    expect(tx.set.mock.calls[0]![0].timeline[1].summary).toBe(STORED);
  });

  it('so do both texts of a close', async () => {
    const tx = transaction(stored({ status: 'contained' }));
    expect((await post('/close', { summary: RAW, lessonsLearned: RAW })).status).toBe(200);
    expect(tx.set.mock.calls[0]![0].summary).toBe(STORED);
    expect(tx.set.mock.calls[0]![0].timeline[1]).toMatchObject({ summary: STORED, metadata: { lessonsLearned: STORED } });
  });

  it('a text of nothing else is refused', async () => {
    expect((await post('/notes', { text: '\u0000\ud83d' })).status).toBe(400);
    expect((await post('/close', { summary: '\u0000\u0000\u0000' })).status).toBe(400);
    expect(db.transaction).not.toHaveBeenCalled();
  });
});

describe('POST /incidents/:id/evidence', () => {
  const evidence = { evidenceType: 'log', storagePath: 's3://evidence/a.log', hash: 'a'.repeat(64) };

  it('looks at the status of the locked row, and stores nothing on a closed incident', async () => {
    const tx = transaction(stored({ status: 'closed' }));
    const res = await post('/evidence', evidence);
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('Cannot attach evidence to a closed incident');
    expect(tx.lock).toHaveBeenCalledWith('update');
    expect(tx.insert).not.toHaveBeenCalled();
    expect(tx.set).not.toHaveBeenCalled();
    expect(writeRouteAudit).not.toHaveBeenCalled();
  });

  it('adds its entry to the timeline of the locked row', async () => {
    const tx = transaction(stored());
    expect((await post('/evidence', evidence)).status).toBe(201);
    expect(tx.insert).toHaveBeenCalledWith(expect.objectContaining({ incidentId: ID, orgId: ORG, hash: evidence.hash }));
    expect(tx.set.mock.calls[0]![0].timeline.map((e: { type: string }) => e.type)).toEqual(['incident_created', 'evidence_collected']);
  });
});

describe('the events of a close and a containment', () => {
  it.each([
    ['/close', { summary: 'All machines rebuilt' }, 'incident.closed'],
    ['/contain', { actionType: 'block_ip', description: 'Blocked at the firewall' }, 'incident.contained'],
  ])('%s publishes only once the change is committed', async (path, body, event) => {
    let commit = (): unknown => undefined;
    vi.mocked(runAfterDbContextCommit).mockImplementationOnce((_label, work) => { commit = work; });
    transaction(stored({ status: 'contained' }));
    expect((await post(path, body)).status).toBe(200);
    expect(publishEvent).not.toHaveBeenCalled();
    await commit();
    expect(publishEvent).toHaveBeenCalledWith(event, ORG, expect.objectContaining({ incidentId: ID }), 'incidents-route', { userId: USER });
  });
});

describe('POST /incidents/:id/close', () => {
  it('refuses a summary of spaces only', async () => {
    expect((await post('/close', { summary: '      ' })).status).toBe(400);
    expect(db.transaction).not.toHaveBeenCalled();
  });

  it('refuses a time of resolution that is still to come, and takes one that has passed', async () => {
    const resolvedAt = (ms: number) => new Date(Date.now() + ms).toISOString();
    expect((await post('/close', { summary: 'Rebuilt', resolvedAt: resolvedAt(6 * 60_000) })).status).toBe(400);
    expect(db.transaction).not.toHaveBeenCalled();
    transaction(stored({ status: 'contained' }));
    expect((await post('/close', { summary: 'Rebuilt', resolvedAt: resolvedAt(-60_000) })).status).toBe(200);
  });

  it('takes "now" from a clock that is a little ahead, and stores the time of the server', async () => {
    const before = Date.now();
    const tx = transaction(stored({ status: 'contained' }));
    expect((await post('/close', { summary: 'Rebuilt', resolvedAt: new Date(before + 4 * 60_000).toISOString() })).status).toBe(200);
    const set = tx.set.mock.calls[0]![0];
    expect(set.resolvedAt).toEqual(set.closedAt);
    expect(set.resolvedAt.getTime()).toBeLessThanOrEqual(Date.now());
    expect(set.resolvedAt.getTime()).toBeGreaterThanOrEqual(before);
  });

  it('stores a time of resolution that has passed as it is', async () => {
    const at = new Date(Date.now() - 60 * 60_000);
    const tx = transaction(stored({ status: 'contained' }));
    await post('/close', { summary: 'Rebuilt', resolvedAt: at.toISOString() });
    expect(tx.set.mock.calls[0]![0].resolvedAt).toEqual(at);
  });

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
