/**
 * The Active switch of an audit baseline changes the active state and nothing
 * else, against real Postgres as breeze_app (RLS enforced).
 *
 * Two people work on one baseline: the second saves new settings, then the
 * first uses the switch on a list loaded before that. The second person's name
 * and settings must survive. Drives the real POST /audit-baselines.
 *
 * Run:
 *   pnpm test-stack up   # worktree root
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/auditBaselineActiveSwitch.integration.test.ts
 */
import './setup';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { and, eq, sql } from 'drizzle-orm';

type ActiveAuth = { orgId: string; partnerId: string; userId: string };
let activeAuth: ActiveAuth | null = null;

vi.mock('../../middleware/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../middleware/auth')>();
  const { withDbAccessContext } = await import('../../db');
  return {
    ...actual,
    authMiddleware: (c: any, next: any) => {
      if (!activeAuth) return c.json({ error: 'Unauthorized' }, 401);
      const a = activeAuth;
      c.set('auth', {
        principal: { kind: 'user_session' },
        scope: 'organization',
        partnerId: a.partnerId,
        orgId: a.orgId,
        accessibleOrgIds: [a.orgId],
        canAccessOrg: (orgId: string) => orgId === a.orgId,
        orgCondition: () => undefined,
        user: { id: a.userId, email: 'integration@test', name: 'Tech' },
        token: { mfa: true },
      });
      c.set('permissions', { permissions: [{ resource: '*', action: '*' }] });
      return withDbAccessContext(
        { scope: 'organization', orgId: a.orgId, accessibleOrgIds: [a.orgId], userId: a.userId },
        () => next(),
      );
    },
    requireScope: () => (_c: any, next: any) => next(),
    requirePermission: () => (_c: any, next: any) => next(),
  };
});
vi.mock('../../services/auditEvents', () => ({
  requestLikeFromSnapshot: vi.fn(() => ({ req: { header: () => undefined } })),
  writeRouteAudit: vi.fn(),
  writeAuditEvent: vi.fn(),
}));
vi.mock('../../jobs/auditBaselineJobs', () => ({ enqueueAuditDriftEvaluation: vi.fn(async () => undefined) }));

import { db, withSystemDbAccessContext } from '../../db';
import { auditBaselines } from '../../db/schema';
import { enqueueAuditDriftEvaluation } from '../../jobs/auditBaselineJobs';
import { auditBaselineRoutes } from '../../routes/auditBaselines';
import { writeRouteAudit } from '../../services/auditEvents';
import { getTestDb } from './setup';
import { createOrganization, createPartner, createUser } from './db-utils';

const app = new Hono().route('/audit-baselines', auditBaselineRoutes);
const post = (body: unknown) => app.request('/audit-baselines', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});
const read = (id: string) => withSystemDbAccessContext(async () => {
  const [row] = await db.select().from(auditBaselines).where(eq(auditBaselines.id, id));
  return row!;
});

async function seed(rows: Array<Partial<typeof auditBaselines.$inferInsert>>) {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const userA = await createUser({ partnerId: partner.id, orgId: org.id });
  const userB = await createUser({ partnerId: partner.id, orgId: org.id });
  const ids = await withSystemDbAccessContext(() => db.insert(auditBaselines).values(rows.map((row) => ({
    orgId: org.id, name: 'Windows audit', osType: 'windows', profile: 'cis_l1', settings: { 'auditpol:Logon': 'Success' }, ...row,
  }))).returning({ id: auditBaselines.id }));
  const as = (userId: string) => { activeAuth = { orgId: org.id, partnerId: partner.id, userId }; };
  return { orgId: org.id, ids: ids.map((row) => row.id), asA: () => as(userA.id), asB: () => as(userB.id) };
}

describe('audit baseline Active switch (real Postgres)', () => {
  afterEach(() => { activeAuth = null; });

  it.each(['cis_l1', 'custom'])("keeps the second person's name and settings (%s)", async (profile) => {
    const s = await seed([{ profile, isActive: false }]);
    const id = s.ids[0]!;
    const newer = { 'auditpol:Logon': 'Success and Failure', 'auditpol:Logoff': 'Success' };

    s.asB();
    expect((await post({ id, name: 'Renamed by B', osType: 'windows', profile, settings: newer })).status).toBe(200);
    s.asA();
    const res = await post({ id, isActive: true });

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ name: 'Renamed by B', profile, settings: newer, isActive: true });
    expect(await read(id)).toMatchObject({ name: 'Renamed by B', profile, settings: newer, isActive: true });
  });

  it('switching on turns off only the other active baseline of the same system', async () => {
    const s = await seed([
      { name: 'Target', isActive: false },
      { name: 'Same system', isActive: true },
      { name: 'Other system', osType: 'linux', isActive: true },
    ]);
    s.asA();
    expect((await post({ id: s.ids[0], isActive: true })).status).toBe(200);

    expect((await read(s.ids[0]!)).isActive).toBe(true);
    expect(await read(s.ids[1]!)).toMatchObject({ isActive: false, settings: { 'auditpol:Logon': 'Success' } });
    expect((await read(s.ids[2]!)).isActive).toBe(true);
  });

  it('the audit entry of an activation names the baseline that was switched off', async () => {
    const s = await seed([
      { name: 'Target', isActive: false },
      { name: 'Previous', isActive: true },
      { name: 'Other system', osType: 'linux', isActive: true },
    ]);
    s.asA();
    const details = () => vi.mocked(writeRouteAudit).mock.calls.at(-1)![1].details as Record<string, unknown>;

    await post({ id: s.ids[0], isActive: true });
    expect(details().switchedOff).toEqual([{ id: s.ids[1], name: 'Previous' }]);

    const created = await (await post({ name: 'New', osType: 'windows', profile: 'cis_l2' })).json();
    expect(created.isActive).toBe(true);
    expect(details().switchedOff).toEqual([{ id: s.ids[0], name: 'Target' }]);

    // Nothing was switched off.
    await post({ id: created.id, isActive: false });
    expect(details()).not.toHaveProperty('switchedOff');
  });

  it('a rename that leaves the active state out keeps an active baseline active', async () => {
    const s = await seed([{ isActive: true }]);
    s.asA();
    expect((await post({ id: s.ids[0], name: 'Renamed' })).status).toBe(200);
    expect(await read(s.ids[0]!)).toMatchObject({
      name: 'Renamed', isActive: true, settings: { 'auditpol:Logon': 'Success' },
    });
  });
});

const ONE_ACTIVE_INDEX = 'audit_baselines_one_active_per_org_os';
/** As migration 0047 creates it. */
const CREATE_ONE_ACTIVE_INDEX =
  `CREATE UNIQUE INDEX ${ONE_ACTIVE_INDEX} ON public.audit_baselines(org_id, os_type) WHERE is_active = true`;

// The first request stops before it commits, the second one starts, then the
// first goes on. Run with the partial unique index and without it, because not
// every database has it: one built from the baseline file does not. Each case
// creates or drops it as it needs, and leaves the database as it found it, for
// the test files that run after this one.
describe.each([['with', true], ['without', false]])('two activations at once, %s the unique index', { timeout: 60_000 }, (_label, withIndex) => {
  /** The statement that creates the index as it is now, or null when there is none. */
  const indexDefinition = async () => {
    const [row] = await getTestDb().execute<{ definition: string | null }>(sql`
      select pg_get_indexdef(to_regclass(${`public.${ONE_ACTIVE_INDEX}`})) as definition`);
    return row!.definition;
  };
  const setIndex = async (definition: string | null) => {
    if ((await indexDefinition()) === definition) return;
    await getTestDb().execute(sql.raw(`DROP INDEX IF EXISTS public.${ONE_ACTIVE_INDEX}`));
    if (definition) await getTestDb().execute(sql.raw(definition));
  };
  let found: string | null = null;

  beforeEach(async () => {
    found = await indexDefinition();
    await setIndex(withIndex ? found ?? CREATE_ONE_ACTIVE_INDEX : null);
  });
  afterEach(async () => {
    activeAuth = null;
    vi.mocked(enqueueAuditDriftEvaluation).mockReset();
    await getTestDb().delete(auditBaselines);
    await setIndex(found);
    expect(await indexDefinition()).toBe(found);
  });

  async function interleave(first: unknown, second: unknown) {
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let reached!: () => void;
    const firstWrote = new Promise<void>((resolve) => { reached = resolve; });
    // The route awaits this after its writes, inside the request transaction.
    vi.mocked(enqueueAuditDriftEvaluation).mockImplementationOnce(async () => { reached(); await held; return undefined as never; });

    const a = post(first);
    await firstWrote;
    const b = post(second);
    const both = Promise.all([a, b]);
    // Let the second request get as far as it can: waiting for the first one's
    // transaction, or finished.
    try {
      await Promise.race([b, vi.waitFor(async () => {
        const [row] = await getTestDb().execute<{ waiting: number }>(sql`
          select count(*)::int as waiting from pg_stat_activity
          where datname = current_database() and wait_event_type = 'Lock'`);
        expect(row!.waiting).toBeGreaterThan(0);
      }, { timeout: 30_000, interval: 25 })]);
    } finally {
      release();
      // Neither may still run when the next case changes the index.
      await both;
    }
    return (await both).map((res) => res.status);
  }
  const activeNames = async (orgId: string) => (await getTestDb().select().from(auditBaselines)
    .where(and(eq(auditBaselines.orgId, orgId), eq(auditBaselines.isActive, true)))).map((row) => row.name);

  it('the later of two switches wins', async () => {
    const s = await seed([
      { name: 'First', isActive: false }, { name: 'Second', isActive: false }, { name: 'Previous', isActive: true },
    ]);
    s.asA();
    expect(await interleave({ id: s.ids[0], isActive: true }, { id: s.ids[1], isActive: true })).toEqual([200, 200]);

    expect(await activeNames(s.orgId)).toEqual(['Second']);
    // Its audit entry names the one it really replaced.
    expect(vi.mocked(writeRouteAudit).mock.calls.at(-1)![1].details).toMatchObject({
      switchedOff: [{ id: s.ids[0], name: 'First' }],
    });
  });

  it('a switch waits for a create, and the later one wins', async () => {
    const s = await seed([{ name: 'Existing', isActive: false }]);
    s.asA();
    expect(await interleave(
      { name: 'Created', osType: 'windows', profile: 'cis_l2' }, { id: s.ids[0], isActive: true },
    )).toEqual([201, 200]);
    expect(await activeNames(s.orgId)).toEqual(['Existing']);
  });

  it('an edit that waited keeps the state the first request left', async () => {
    const s = await seed([{ name: 'Moving', isActive: true }, { name: 'Linux', osType: 'linux', isActive: true }]);
    s.asA();
    // Read before the wait it was active, and would take the place of "Linux".
    vi.mocked(enqueueAuditDriftEvaluation).mockReset();
    expect(await interleave(
      { name: 'Created', osType: 'windows', profile: 'cis_l2' }, { id: s.ids[0], osType: 'linux' },
    )).toEqual([201, 200]);
    expect((await activeNames(s.orgId)).sort()).toEqual(['Created', 'Linux']);
    expect(await read(s.ids[0]!)).toMatchObject({ osType: 'linux', isActive: false });
  });
});
