/**
 * POST /scripts/bulk (#7947 W5a): request-level gates, then one outcome per
 * script from the same guards the row routes use (services/scriptWrite.ts).
 *
 * The guards run for real against a small in-memory `scripts` table: the db
 * mock reads the id and the `deleted_at IS NULL` filter out of the drizzle
 * conditions (drizzle's eq/and/isNull/inArray are swapped for inspectable
 * objects below), so a refusal here is the guard's decision, not a stub's.
 * Tenancy on real Postgres: __tests__/integration/scriptsBulk.integration.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';

type Row = {
  id: string;
  orgId: string | null;
  partnerId: string | null;
  isSystem: boolean;
  name: string;
  category: string | null;
  deletedAt: Date | null;
};

const h = vi.hoisted(() => ({
  granted: new Set<string>(),
  permissionChecks: [] as string[],
  mfa: true,
  mfaChecks: 0,
  auth: {} as Record<string, unknown>,
  scripts: new Map<string, Row>(),
  active: new Map<string, number>(),
  updates: [] as Array<{ id: string; set: Record<string, unknown> }>,
  failUpdateFor: new Set<string>(),
  // Soft-deleted by someone else between the guard's read and the UPDATE.
  deleteBeforeUpdate: new Set<string>(),
  activeStatuses: [] as unknown[],
  // Audits already written when a failing item's write throws.
  auditsAtFailure: null as string[] | null,
}));

vi.mock('../middleware/auth', () => ({
  requireScope: vi.fn(() => async (_c: any, next: any) => next()),
  requirePermission: vi.fn((resource: string, action: string) => async (c: any, next: any) => {
    h.permissionChecks.push(`${resource}.${action}`);
    return h.granted.has(`${resource}.${action}`) ? next() : c.json({ error: 'Permission denied' }, 403);
  }),
  requireMfa: vi.fn(() => async (c: any, next: any) => {
    h.mfaChecks += 1;
    return h.mfa ? next() : c.json({ error: 'MFA required' }, 403);
  }),
  dbAccessContextFromAuth: vi.fn(() => ({ scope: 'organization' })),
}));

vi.mock('../services/auditEvents', () => ({ writeRouteAuditAsync: vi.fn() }));
vi.mock('../services/scriptVersions', () => ({ cutScriptVersion: vi.fn() }));

vi.mock('../db/schema', () => ({
  scripts: { id: 'scripts.id', deletedAt: 'scripts.deletedAt' },
  scriptExecutions: { scriptId: 'se.scriptId', status: 'se.status' },
}));

vi.mock('drizzle-orm', async (importOriginal) => {
  const actual = await importOriginal<typeof import('drizzle-orm')>();
  return {
    ...actual,
    eq: (col: unknown, val: unknown) => ({ op: 'eq', col, val }),
    and: (...xs: unknown[]) => ({ op: 'and', xs }),
    isNull: (col: unknown) => ({ op: 'isNull', col }),
    inArray: (col: unknown, val: unknown) => ({ op: 'inArray', col, val }),
    sql: () => ({ op: 'sql' }),
  };
});

vi.mock('../db', () => {
  type Cond = { op: string; col?: unknown; val?: unknown; xs?: Cond[] };
  const flat = (c: Cond | undefined): Cond[] => (!c ? [] : c.op === 'and' ? (c.xs ?? []).flatMap(flat) : [c]);
  const idOf = (c: Cond, col: string) => flat(c).find((x) => x.op === 'eq' && x.col === col)?.val as string;
  const liveOnly = (c: Cond) => flat(c).some((x) => x.op === 'isNull' && x.col === 'scripts.deletedAt');
  const readScript = (c: Cond) => {
    const row = h.scripts.get(idOf(c, 'scripts.id'));
    if (!row || (liveOnly(c) && row.deletedAt)) return [];
    return [{ ...row }];
  };
  const db: any = {
    select: () => ({
      from: (table: { id?: string; scriptId?: string }) => ({
        where: (c: Cond) => {
          if (table.scriptId) {
            h.activeStatuses.push(flat(c).find((x) => x.op === 'inArray')?.val);
            return Promise.resolve([{ count: h.active.get(idOf(c, 'se.scriptId')) ?? 0 }]);
          }
          return { limit: () => Promise.resolve(readScript(c)) };
        },
      }),
    }),
    update: () => ({
      set: (set: Record<string, unknown>) => ({
        where: (c: Cond) => ({
          returning: async () => {
            const id = idOf(c, 'scripts.id');
            if (h.failUpdateFor.has(id)) {
              h.auditsAtFailure = auditedIds();
              throw new Error('simulated database failure');
            }
            const row = h.scripts.get(id);
            if (row && h.deleteBeforeUpdate.has(id)) row.deletedAt = new Date();
            if (!row || (liveOnly(c) && row.deletedAt)) return [];
            Object.assign(row, set);
            h.updates.push({ id, set });
            return [{ ...row, version: 1 }];
          },
        }),
      }),
    }),
    transaction: (fn: (tx: unknown) => unknown) => fn(db),
  };
  return {
    db,
    runOutsideDbContext: (fn: () => unknown) => fn(),
    withDbAccessContext: (_ctx: unknown, fn: () => unknown) => fn(),
  };
});

import { writeRouteAuditAsync } from '../services/auditEvents';

function auditedIds(): string[] {
  return vi.mocked(writeRouteAuditAsync).mock.calls.map(([, event]) => (event as { resourceId: string }).resourceId);
}
import { scriptsBulkRoutes } from './scriptsBulk';

const ORG = '11111111-1111-4111-8111-111111111111';
const ORG_B = '22222222-2222-4222-8222-222222222222';
const PARTNER = '33333333-3333-4333-8333-333333333333';
const OTHER_PARTNER = '44444444-4444-4444-8444-444444444444';
const USER = '55555555-5555-4555-8555-555555555555';

const S1 = 'a0000000-0000-4000-8000-000000000001';
const S2 = 'a0000000-0000-4000-8000-000000000002';
const S3 = 'a0000000-0000-4000-8000-000000000003';
const SYSTEM = 'a0000000-0000-4000-8000-0000000000aa';
const PARTNER_WIDE = 'a0000000-0000-4000-8000-0000000000bb';
const FOREIGN_PARTNER_WIDE = 'a0000000-0000-4000-8000-0000000000cc';
const OTHER_ORG = 'a0000000-0000-4000-8000-0000000000dd';
const MISSING = 'a0000000-0000-4000-8000-0000000000ee';

function orgAuth(): Record<string, unknown> {
  return {
    user: { id: USER, email: 'tech@example.com' },
    scope: 'organization',
    partnerId: PARTNER,
    orgId: ORG,
    accessibleOrgIds: [ORG],
    canAccessOrg: (id: string) => id === ORG,
  };
}

function partnerAuth(partnerOrgAccess: 'all' | 'selected'): Record<string, unknown> {
  return {
    user: { id: USER, email: 'tech@example.com' },
    scope: 'partner',
    partnerId: PARTNER,
    orgId: null,
    partnerOrgAccess,
    accessibleOrgIds: [ORG],
    canAccessOrg: (id: string) => id === ORG,
  };
}

function seed(row: Partial<Row> & { id: string }) {
  h.scripts.set(row.id, {
    orgId: ORG, partnerId: PARTNER, isSystem: false, name: `script-${row.id.slice(-2)}`, category: 'Maintenance', deletedAt: null,
    ...row,
  });
}

function post(body: unknown) {
  const app = new Hono();
  app.use('*', async (c, next) => { c.set('auth' as never, h.auth as never); await next(); });
  app.route('/scripts/bulk', scriptsBulkRoutes);
  return app.request('/scripts/bulk', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

async function ok(body: unknown) {
  const res = await post(body);
  expect(res.status, await res.clone().text()).toBe(200);
  return res.json() as Promise<{
    batchId: string; total: number; succeeded: number; unchanged: number; skipped: number; failed: number;
    skippedReasons: Record<string, number>; results: Array<{ id: string; outcome: string; code?: string }>;
  }>;
}

const audits = () => vi.mocked(writeRouteAuditAsync).mock.calls.map(([, event]) => event as { action: string; resourceId: string; details?: Record<string, unknown> });

beforeEach(() => {
  vi.clearAllMocks();
  h.granted = new Set(['scripts.delete', 'scripts.write']);
  h.permissionChecks = [];
  h.mfa = true;
  h.mfaChecks = 0;
  h.auth = orgAuth();
  h.scripts.clear();
  h.active.clear();
  h.updates = [];
  h.failUpdateFor.clear();
  h.deleteBeforeUpdate.clear();
  h.activeStatuses = [];
  h.auditsAtFailure = null;
  for (const id of [S1, S2, S3]) seed({ id });
  seed({ id: SYSTEM, orgId: null, partnerId: null, isSystem: true });
  seed({ id: PARTNER_WIDE, orgId: null, partnerId: PARTNER });
  seed({ id: FOREIGN_PARTNER_WIDE, orgId: null, partnerId: OTHER_PARTNER });
  seed({ id: OTHER_ORG, orgId: ORG_B });
});

describe('POST /scripts/bulk request-level checks', () => {
  it('delete asks for scripts.delete, and without it nothing is written', async () => {
    h.granted = new Set(['scripts.write']);
    const res = await post({ action: 'delete', ids: [S1] });
    expect(res.status).toBe(403);
    expect(h.permissionChecks).toEqual(['scripts.delete']);
    expect(h.updates).toEqual([]);
  });

  it('set_category asks for scripts.write, and without it nothing is written', async () => {
    h.granted = new Set(['scripts.delete']);
    const res = await post({ action: 'set_category', ids: [S1], category: 'Cleanup' });
    expect(res.status).toBe(403);
    expect(h.permissionChecks).toEqual(['scripts.write']);
    expect(h.updates).toEqual([]);
  });

  it('a body with no known action is checked against scripts.write before it is refused', async () => {
    h.granted = new Set(['scripts.delete']);
    expect((await post({ action: 'run', ids: [S1] })).status).toBe(403);
    expect(h.permissionChecks).toEqual(['scripts.write']);
  });

  it('MFA is asked once for the batch, and a session without it writes nothing', async () => {
    await ok({ action: 'delete', ids: [S1, S2, S3] });
    expect(h.mfaChecks).toBe(1);

    h.mfa = false;
    seed({ id: S1 });
    const res = await post({ action: 'delete', ids: [S1] });
    expect(res.status).toBe(403);
    expect(h.scripts.get(S1)!.deletedAt).toBeNull();
  });

  it('refuses a bad body with 400 and writes nothing', async () => {
    const tooMany = Array.from({ length: 201 }, (_, i) => `b0000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    for (const body of [
      { action: 'run', ids: [S1] },
      { action: 'delete', ids: [] },
      { action: 'delete', ids: tooMany },
      { action: 'delete', ids: ['not-a-uuid'] },
      { action: 'delete', ids: [S1], category: 'x' },
      { action: 'set_category', ids: [S1] },
      { action: 'set_category', ids: [S1], category: 'x'.repeat(101) },
      'not json',
    ]) {
      const res = await post(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
    expect(h.updates).toEqual([]);
  });

  it('accepts exactly SCRIPT_BULK_MAX ids', async () => {
    const max = Array.from({ length: 200 }, (_, i) => `b0000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    const body = await ok({ action: 'delete', ids: max });
    expect(body).toMatchObject({ total: 200, skipped: 200, skippedReasons: { NOT_FOUND: 200 } });
  });
});

describe('POST /scripts/bulk delete', () => {
  it('deletes each script and writes one script.delete audit per script with one batchId', async () => {
    const body = await ok({ action: 'delete', ids: [S1, S2, S3] });
    expect(body).toMatchObject({ total: 3, succeeded: 3, unchanged: 0, skipped: 0, failed: 0, skippedReasons: {} });
    expect(body.results).toEqual([S1, S2, S3].map((id) => ({ id, outcome: 'succeeded' })));
    for (const id of [S1, S2, S3]) expect(h.scripts.get(id)!.deletedAt).toBeInstanceOf(Date);

    const rows = audits();
    expect(rows.map((a) => a.action)).toEqual(['script.delete', 'script.delete', 'script.delete']);
    expect(rows.map((a) => a.resourceId)).toEqual([S1, S2, S3]);
    expect(new Set(rows.map((a) => a.details?.batchId))).toEqual(new Set([body.batchId]));
    expect(body.batchId).toEqual(expect.any(String));
  });

  it('a system script is skipped SYSTEM_SCRIPT_READ_ONLY', async () => {
    const body = await ok({ action: 'delete', ids: [SYSTEM, S1] });
    expect(body.results).toEqual([
      { id: SYSTEM, outcome: 'skipped', code: 'SYSTEM_SCRIPT_READ_ONLY' },
      { id: S1, outcome: 'succeeded' },
    ]);
    expect(h.scripts.get(SYSTEM)!.deletedAt).toBeNull();
  });

  it('a script with active executions is skipped ACTIVE_EXECUTIONS', async () => {
    h.active.set(S2, 2);
    const body = await ok({ action: 'delete', ids: [S1, S2] });
    expect(body).toMatchObject({ succeeded: 1, skipped: 1, skippedReasons: { ACTIVE_EXECUTIONS: 1 } });
    expect(body.results[1]).toEqual({ id: S2, outcome: 'skipped', code: 'ACTIVE_EXECUTIONS' });
    expect(h.scripts.get(S2)!.deletedAt).toBeNull();
    expect(audits().map((a) => a.resourceId)).toEqual([S1]);    // Every live state blocks a delete, not only `running`.
    expect(h.activeStatuses).toEqual([
      ['pending', 'queued', 'running'],
      ['pending', 'queued', 'running'],
    ]);
  });

  it('a system-scope caller may delete a system script', async () => {
    h.auth = { ...orgAuth(), scope: 'system', orgId: null, partnerId: null, canAccessOrg: () => true };
    const body = await ok({ action: 'delete', ids: [SYSTEM] });
    expect(body.results).toEqual([{ id: SYSTEM, outcome: 'succeeded' }]);
    expect(audits()).toEqual([expect.objectContaining({ action: 'script.delete', resourceId: SYSTEM, orgId: null })]);
  });

  it('a script deleted by someone else between the read and the write is unchanged, with no audit', async () => {
    h.deleteBeforeUpdate.add(S1);
    const body = await ok({ action: 'delete', ids: [S1, S2] });
    expect(body.results).toEqual([{ id: S1, outcome: 'unchanged' }, { id: S2, outcome: 'succeeded' }]);
    expect(audits().map((a) => a.resourceId)).toEqual([S2]);
  });

  it('a partner-wide script without partner-wide rights is skipped PARTNER_WIDE_FORBIDDEN', async () => {
    // An organization user sees the partner's shared script read-only.
    let body = await ok({ action: 'delete', ids: [PARTNER_WIDE] });
    expect(body.results).toEqual([{ id: PARTNER_WIDE, outcome: 'skipped', code: 'PARTNER_WIDE_FORBIDDEN' }]);

    // A partner user with selected organization access may not write it either.
    h.auth = partnerAuth('selected');
    body = await ok({ action: 'delete', ids: [PARTNER_WIDE] });
    expect(body.results).toEqual([{ id: PARTNER_WIDE, outcome: 'skipped', code: 'PARTNER_WIDE_FORBIDDEN' }]);
    expect(h.scripts.get(PARTNER_WIDE)!.deletedAt).toBeNull();

    // A full-access partner user may.
    h.auth = partnerAuth('all');
    body = await ok({ action: 'delete', ids: [PARTNER_WIDE] });
    expect(body.results).toEqual([{ id: PARTNER_WIDE, outcome: 'succeeded' }]);
  });

  it('an id of another organization is NOT_FOUND, as are a missing id and another partner\'s shared script', async () => {
    h.auth = partnerAuth('all');
    const body = await ok({ action: 'delete', ids: [OTHER_ORG, MISSING, FOREIGN_PARTNER_WIDE] });
    expect(body).toMatchObject({ total: 3, skipped: 3, skippedReasons: { NOT_FOUND: 3 } });
    expect(body.results.map((r) => r.code)).toEqual(['NOT_FOUND', 'NOT_FOUND', 'NOT_FOUND']);
    expect(h.scripts.get(OTHER_ORG)!.deletedAt).toBeNull();
    expect(h.scripts.get(FOREIGN_PARTNER_WIDE)!.deletedAt).toBeNull();
    expect(audits()).toEqual([]);
  });

  it('a re-run is unchanged for already-deleted scripts and writes no audit', async () => {
    await ok({ action: 'delete', ids: [S1, S2] });
    vi.mocked(writeRouteAuditAsync).mockClear();
    const again = await ok({ action: 'delete', ids: [S1, S2] });
    expect(again).toMatchObject({ total: 2, succeeded: 0, unchanged: 2, skipped: 0, failed: 0 });
    expect(again.results).toEqual([{ id: S1, outcome: 'unchanged' }, { id: S2, outcome: 'unchanged' }]);
    expect(audits()).toEqual([]);
  });

  it('a deleted script of another organization stays NOT_FOUND, not unchanged', async () => {
    h.scripts.get(OTHER_ORG)!.deletedAt = new Date();
    const body = await ok({ action: 'delete', ids: [OTHER_ORG] });
    expect(body.results).toEqual([{ id: OTHER_ORG, outcome: 'skipped', code: 'NOT_FOUND' }]);
  });

  it('one failing item is failed and does not stop the others', async () => {
    h.failUpdateFor.add(S2);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const body = await ok({ action: 'delete', ids: [S1, S2, S3] });
    errors.mockRestore();
    expect(body).toMatchObject({ total: 3, succeeded: 2, failed: 1 });
    expect(body.results[1]).toEqual({ id: S2, outcome: 'failed' });
    expect(audits().map((a) => a.resourceId)).toEqual([S1, S3]);
  });

  it('writes each script\'s audit as soon as that script is done, before a later item fails', async () => {
    h.failUpdateFor.add(S2);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const body = await ok({ action: 'delete', ids: [S1, S2, S3] });
    errors.mockRestore();
    // When item 2 threw, item 1's audit was already written.
    expect(h.auditsAtFailure).toEqual([S1]);
    expect(body.results.map((r) => r.outcome)).toEqual(['succeeded', 'failed', 'succeeded']);
    expect(auditedIds()).toEqual([S1, S3]);
  });

  it('#14729: waits for each script\'s audit write to finish before the next script starts', async () => {
    const landed: string[] = [];
    vi.mocked(writeRouteAuditAsync).mockImplementation(async (_c, event) => {
      // A slow insert: the next script must still wait for it.
      await new Promise((resolve) => setTimeout(resolve, 20));
      landed.push(event.resourceId as string);
    });
    h.failUpdateFor.add(S2);
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    await ok({ action: 'delete', ids: [S1, S2] });
    errors.mockRestore();
    expect(h.auditsAtFailure).toEqual([S1]);
    expect(landed).toEqual([S1]);
  });

  it('#14729: an audit write that throws is logged and the script stays succeeded; the next one is still deleted and audited', async () => {
    vi.mocked(writeRouteAuditAsync).mockImplementation(async (_c, event) => {
      if (event.resourceId === S1) throw new Error('audit insert failed');
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
    const body = await ok({ action: 'delete', ids: [S1, S2] });
    expect(errors).toHaveBeenCalledWith('[runBulkItems] onItemCommitted failed:', expect.objectContaining({ batchId: body.batchId, item: S1 }));
    errors.mockRestore();
    expect(body).toMatchObject({ succeeded: 2, failed: 0 });
    expect(auditedIds()).toEqual([S1, S2]);
  });

  it('folds duplicate ids, whatever their case', async () => {
    const body = await ok({ action: 'delete', ids: [S1, S1.toUpperCase(), S1] });
    expect(body.total).toBe(1);
    expect(body.results).toEqual([{ id: S1, outcome: 'succeeded' }]);
  });
});

describe('POST /scripts/bulk set_category', () => {
  it('sets the category, writes one script.update audit per changed script, and leaves the version alone', async () => {
    seed({ id: S3, category: 'Cleanup' });
    const body = await ok({ action: 'set_category', ids: [S1, S2, S3], category: 'Cleanup' });
    expect(body).toMatchObject({ total: 3, succeeded: 2, unchanged: 1, skipped: 0, failed: 0 });
    expect(body.results).toEqual([
      { id: S1, outcome: 'succeeded' },
      { id: S2, outcome: 'succeeded' },
      { id: S3, outcome: 'unchanged' },
    ]);
    expect(h.scripts.get(S1)!.category).toBe('Cleanup');
    expect(h.updates.map((u) => u.id)).toEqual([S1, S2]);
    for (const u of h.updates) expect(Object.keys(u.set).sort()).toEqual(['category', 'updatedAt']);

    const rows = audits();
    expect(rows.map((a) => a.action)).toEqual(['script.update', 'script.update']);
    for (const row of rows) {
      expect(row.details).toMatchObject({ changedFields: ['category'], batchId: body.batchId });
    }
    const { cutScriptVersion } = await import('../services/scriptVersions');
    expect(cutScriptVersion).not.toHaveBeenCalled();
  });

  it('applies the same refusals as the row edit', async () => {
    const body = await ok({ action: 'set_category', ids: [SYSTEM, PARTNER_WIDE, OTHER_ORG, S1], category: 'Cleanup' });
    expect(body.results).toEqual([
      { id: SYSTEM, outcome: 'skipped', code: 'SYSTEM_SCRIPT_READ_ONLY' },
      { id: PARTNER_WIDE, outcome: 'skipped', code: 'PARTNER_WIDE_FORBIDDEN' },
      { id: OTHER_ORG, outcome: 'skipped', code: 'NOT_FOUND' },
      { id: S1, outcome: 'succeeded' },
    ]);
    expect(h.updates.map((u) => u.id)).toEqual([S1]);
  });

  it('a deleted script is NOT_FOUND for set_category', async () => {
    h.scripts.get(S1)!.deletedAt = new Date();
    const body = await ok({ action: 'set_category', ids: [S1], category: 'Cleanup' });
    expect(body.results).toEqual([{ id: S1, outcome: 'skipped', code: 'NOT_FOUND' }]);
  });

  it('active executions do not block a category change', async () => {
    h.active.set(S1, 1);
    const body = await ok({ action: 'set_category', ids: [S1], category: 'Cleanup' });
    expect(body.results).toEqual([{ id: S1, outcome: 'succeeded' }]);
  });
});
