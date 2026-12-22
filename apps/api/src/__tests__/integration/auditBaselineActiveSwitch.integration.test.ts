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
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { eq } from 'drizzle-orm';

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
import { auditBaselineRoutes } from '../../routes/auditBaselines';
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
  return { ids: ids.map((row) => row.id), asA: () => as(userA.id), asB: () => as(userB.id) };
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

  it('a rename that leaves the active state out keeps an active baseline active', async () => {
    const s = await seed([{ isActive: true }]);
    s.asA();
    expect((await post({ id: s.ids[0], name: 'Renamed' })).status).toBe(200);
    expect(await read(s.ids[0]!)).toMatchObject({
      name: 'Renamed', isActive: true, settings: { 'auditpol:Logon': 'Success' },
    });
  });
});
