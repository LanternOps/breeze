/**
 * Every REST door that returns incident content hands it through the one
 * shared narrowing (services/incidentAccess.ts `scopeIncidentsForCaller`):
 * the list, the detail, the report, and the incident contain and close
 * return. The narrowing itself is covered on real Postgres
 * (incidentContentScope.integration.test.ts); here each door must return
 * what the narrowing returned and nothing it dropped.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

vi.mock('../db', () => ({
  db: { select: vi.fn(), insert: vi.fn(), update: vi.fn(), transaction: vi.fn() },
  runAfterDbContextCommit: vi.fn((_label: string, work: () => unknown) => { void work(); }),
  runOutsideDbContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  withDbAccessContext: vi.fn(async (_ctx: unknown, fn: () => Promise<unknown>) => fn()),
  withSystemDbAccessContext: vi.fn(async (fn: () => Promise<unknown>) => fn()),
}));

vi.mock('../middleware/auth', () => ({
  authMiddleware: vi.fn((c: any, next: any) => {
    c.set('auth', {
      user: { id: '11111111-1111-4111-8111-111111111111', email: 'ops@example.com', name: 'Ops' },
      scope: 'organization',
      orgId: '22222222-2222-4222-8222-222222222222',
      accessibleOrgIds: ['22222222-2222-4222-8222-222222222222'],
      allowedSiteIds: ['site-1'],
      orgCondition: () => undefined,
      canAccessOrg: () => true,
    });
    return next();
  }),
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn(() => async (_c: any, next: any) => next()),
  requireMfa: vi.fn(() => async (_c: any, next: any) => next()),
}));
vi.mock('../services/eventBus', () => ({ publishEvent: vi.fn().mockResolvedValue('event-id') }));
vi.mock('../services/auditEvents', () => ({ writeRouteAudit: vi.fn() }));

const NARROWED_LINE = { at: '2026-11-01T00:01:00.000Z', type: 'containment_failed', actor: 'brain', summary: 'narrowed' };
const scope = vi.hoisted(() => ({ scopeIncidentsForCaller: vi.fn() }));
vi.mock('../services/incidentAccess', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/incidentAccess')>()),
  scopeIncidentsForCaller: scope.scopeIncidentsForCaller,
}));

import { db } from '../db';
import { incidentRoutes } from './incidents';

const ID = '33333333-3333-4333-8333-333333333333';
const ORG = '22222222-2222-4222-8222-222222222222';
const OUT_OF_SITE = '99999999-9999-4999-8999-999999999999';
const stored = (status = 'detected') => ({
  id: ID, orgId: ORG, title: 'M', status, severity: 'p2', classification: 'malware',
  affectedDevices: [OUT_OF_SITE, 'in-reach'],
  timeline: [{ at: '2026-11-01T00:01:00.000Z', type: 'containment_failed', actor: 'brain', summary: `on ${OUT_OF_SITE}` }],
});

function selectReturning(rows: unknown[]) {
  const chain: any = {};
  chain.from = vi.fn(() => chain);
  chain.where = vi.fn(() => chain);
  chain.orderBy = vi.fn(() => chain);
  chain.limit = vi.fn(() => chain);
  chain.for = vi.fn(() => chain);
  chain.offset = vi.fn(() => Promise.resolve(rows));
  chain.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => Promise.resolve(rows).then(resolve, reject);
  return chain;
}

function txWith(incident: unknown, updated: unknown) {
  vi.mocked(db.transaction).mockImplementationOnce(async (callback: any) => callback({
    select: vi.fn(() => selectReturning([incident])),
    insert: vi.fn(() => ({ values: vi.fn(() => ({ returning: vi.fn().mockResolvedValue([{ id: 'act-1', status: 'failed', actionType: 'note' }]) })) })),
    update: vi.fn(() => ({ set: vi.fn(() => ({ where: vi.fn(() => ({ returning: vi.fn().mockResolvedValue([updated]) })) })) })),
  }));
}

const app = new Hono();
app.route('/incidents', incidentRoutes);
const request = (path: string, init?: RequestInit) => app.request(`/incidents${path}`, {
  ...init, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer t' },
});

/** `timeline: false` for an answer that does not carry it. */
function expectNarrowed(incident: any, { timeline = true } = {}) {
  expect(incident.affectedDevices).toEqual(['in-reach']);
  if (timeline) expect(incident.timeline).toEqual([NARROWED_LINE]);
  else expect(incident).not.toHaveProperty('timeline');
  expect(JSON.stringify(incident)).not.toContain(OUT_OF_SITE);
}

describe('REST incident doors use the shared narrowing', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    scope.scopeIncidentsForCaller.mockImplementation(async (_auth: unknown, rows: any[]) =>
      rows.map((r) => ({ ...r, affectedDevices: ['in-reach'], ...('timeline' in r ? { timeline: [NARROWED_LINE] } : {}) })));
  });

  it('GET / returns each row as narrowed, and does not read the timeline', async () => {
    const { timeline: _timeline, ...listed } = stored() as any;
    vi.mocked(db.select)
      .mockReturnValueOnce(selectReturning([{ count: 1 }]) as any)
      .mockReturnValueOnce(selectReturning([listed]) as any);
    const body = await (await request('?limit=10')).json();
    expect(body.data).toHaveLength(1);
    expectNarrowed(body.data[0], { timeline: false });
    const columns = vi.mocked(db.select).mock.calls[1]![0] as unknown as Record<string, unknown>;
    expect(columns).toHaveProperty('affectedDevices');
    expect(columns).not.toHaveProperty('timeline');
  });

  it('GET /:id returns the incident and its timeline as narrowed', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(selectReturning([stored()]) as any)
      .mockReturnValueOnce(selectReturning([]) as any)
      .mockReturnValueOnce(selectReturning([]) as any);
    const body = await (await request(`/${ID}`)).json();
    expectNarrowed(body.incident, { timeline: false });
    expect(body.timeline).toEqual([NARROWED_LINE]);
    expect(JSON.stringify(body)).not.toContain(OUT_OF_SITE);
  });

  it('GET /:id/report returns the narrowed timeline', async () => {
    vi.mocked(db.select)
      .mockReturnValueOnce(selectReturning([stored()]) as any)
      .mockReturnValueOnce(selectReturning([]) as any)
      .mockReturnValueOnce(selectReturning([]) as any);
    const body = await (await request(`/${ID}/report`)).json();
    expect(body.report.timeline).toEqual([NARROWED_LINE]);
    expect(JSON.stringify(body)).not.toContain(OUT_OF_SITE);
  });

  it('POST /:id/contain returns the updated incident as narrowed', async () => {
    txWith(stored(), stored());
    const res = await request(`/${ID}/contain`, {
      method: 'POST', body: JSON.stringify({ actionType: 'note', description: 'by hand', status: 'failed' }),
    });
    expect(res.status).toBe(200);
    expectNarrowed((await res.json()).incident);
  });

  it.each([['/status', { status: 'contained' }], ['/notes', { text: 'Called the customer' }]])('POST /:id%s returns the incident as narrowed', async (path, body) => {
    txWith(stored(), stored());
    const res = await request(`/${ID}${path}`, { method: 'POST', body: JSON.stringify(body) });
    expect(res.status).toBe(200);
    expectNarrowed(await res.json(), { timeline: false });
  });

  it('POST /:id/close returns the closed incident as narrowed', async () => {
    txWith(stored('contained'), { ...stored('closed') });
    const res = await request(`/${ID}/close`, { method: 'POST', body: JSON.stringify({ summary: 'done' }) });
    expect(res.status).toBe(200);
    expectNarrowed(await res.json());
  });
});
