/**
 * Wisp autonomy ladder W01 (#12956) — `wisp_grants.assessment_autonomy` and its
 * guard, against real Postgres
 * (migrations/2027-02-02-120100-wisp-grants-assessment-autonomy.sql).
 *
 * The live level is grantor-only and, above `'ask'`, bounded by the current
 * revision's `ceiling_snapshot.assessmentAutonomy` pin. Both rules live in
 * `wisp_grants_update_guard()` / `wisp_grants_insert_guard()`, so this file
 * writes through `breeze_app` with raw SQL and watches Postgres refuse.
 * Every expected failure runs in its own transaction (one
 * `withDbAccessContext` call each).
 *
 * Placement is load-bearing: `src/__tests__/integration/**` +
 * `.integration.test.ts` puts it in the blocking Integration Tests job.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';

import { db, withDbAccessContext, type DbAccessContext } from '../../db';
import { wispGrantRevisions, wispGrants } from '../../db/schema';
import type { WispCeilingSnapshot } from '../../db/schema/wisp';
import {
  assignUserToPartner,
  createOrganization,
  createPartner,
  createRole,
  createUser,
  grantRolePermissions,
} from './db-utils';
import { replayMigration } from './replayMigration';

const MIGRATION = '2027-02-02-120100-wisp-grants-assessment-autonomy.sql';

const SYSTEM_CTX: DbAccessContext = {
  scope: 'system', orgId: null, accessibleOrgIds: null, accessiblePartnerIds: null, userId: null,
};

function partnerContext(partnerId: string, orgIds: string[], userId: string | null): DbAccessContext {
  return {
    scope: 'partner', orgId: null, accessibleOrgIds: orgIds, accessiblePartnerIds: [partnerId],
    userId, currentPartnerId: partnerId,
  };
}

/** Runs `fn`, expects it to throw, and returns the Postgres error (code + message). */
async function pgError(fn: () => Promise<unknown>): Promise<{ code?: string; message: string }> {
  let raised: unknown;
  try {
    await fn();
  } catch (err) {
    raised = err;
  }
  expect(raised, 'expected the statement to fail, but it succeeded').toBeDefined();
  const cause = (raised as { cause?: { code?: string; message?: string } }).cause;
  const top = raised as { code?: string; message?: string };
  return {
    code: cause?.code ?? top.code,
    message: `${cause?.message ?? ''} ${top.message ?? ''}`,
  };
}

interface Tenant {
  partnerId: string;
  orgId: string;
  grantorId: string;
  adminId: string;
}

/** A partner with one org, a grantor and a `*:*` partner admin. */
async function seedTenant(): Promise<Tenant> {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const grantor = await createUser({ partnerId: partner.id, email: `wisp-ladder-grantor-${randomUUID()}@wisp.test` });
  const role = await createRole({ scope: 'partner', partnerId: partner.id });
  await grantRolePermissions(role.id, [
    { resource: 'ai_sessions', action: 'use' },
    { resource: 'devices', action: 'read' },
  ]);
  await assignUserToPartner(grantor.id, partner.id, role.id, 'all');
  const admin = await createUser({ partnerId: partner.id, email: `wisp-ladder-admin-${randomUUID()}@wisp.test` });
  const adminRole = await createRole({ scope: 'partner', partnerId: partner.id });
  await grantRolePermissions(adminRole.id, [{ resource: '*', action: '*' }]);
  await assignUserToPartner(admin.id, partner.id, adminRole.id, 'all');
  return { partnerId: partner.id, orgId: org.id, grantorId: grantor.id, adminId: admin.id };
}

const asSystem = <T>(fn: () => Promise<T>) => withDbAccessContext(SYSTEM_CTX, fn);
const asGrantor = <T>(t: Tenant, fn: () => Promise<T>) =>
  withDbAccessContext(partnerContext(t.partnerId, [t.orgId], t.grantorId), fn);
const asAdmin = <T>(t: Tenant, fn: () => Promise<T>) =>
  withDbAccessContext(partnerContext(t.partnerId, [t.orgId], t.adminId), fn);

const snapshot = (orgIds: string[], pin?: string): WispCeilingSnapshot => ({
  version: 1, permissionKeys: ['ai_sessions:use', 'devices:read'], orgIds, siteIds: null,
  toolAllowlist: null, deniedTools: [],
  ...(pin ? { assessmentAutonomy: pin } : {}),
} as WispCeilingSnapshot);

/** Appends a revision (system scope, the fixture path) and optionally points the grant at it. */
async function addRevision(t: Tenant, grantId: string, opts: { revision: number; pin?: string; link?: boolean }): Promise<string> {
  return asSystem(async () => {
    const [revision] = await db.insert(wispGrantRevisions).values({
      grantId, partnerId: t.partnerId, revision: opts.revision,
      ceilingSnapshot: snapshot([t.orgId], opts.pin),
      factorProof: { method: 'step_up', verifiedAt: new Date().toISOString() },
    }).returning({ id: wispGrantRevisions.id });
    if (opts.link !== false) {
      await db.update(wispGrants).set({ currentRevisionId: revision!.id }).where(eq(wispGrants.id, grantId));
    }
    return revision!.id;
  });
}

/** A grant + revision 1 (no pin) + pointer, written in system scope. */
async function seedGrant(t: Tenant, orgId: string | null = null): Promise<{ grantId: string; revisionId: string }> {
  const grantId = await asSystem(async () => {
    const [grant] = await db.insert(wispGrants).values({
      partnerId: t.partnerId, orgId, grantorUserId: t.grantorId,
      expiresAt: new Date(Date.now() + 30 * 86_400_000),
    }).returning({ id: wispGrants.id });
    return grant!.id;
  });
  const revisionId = await addRevision(t, grantId, { revision: 1 });
  return { grantId, revisionId };
}

/** Raw SQL on purpose: the column is the subject, and Drizzle drops unknown keys from `.set()`. */
const setLevel = (grantId: string, level: string) =>
  db.execute(sql`UPDATE wisp_grants SET assessment_autonomy = ${level} WHERE id = ${grantId}`);

async function readGrant(grantId: string): Promise<{ assessment_autonomy: string; current_revision_id: string | null }> {
  const rows = await asSystem(() => db.execute(sql`
    SELECT assessment_autonomy, current_revision_id FROM wisp_grants WHERE id = ${grantId}`));
  return (rows as unknown as Array<{ assessment_autonomy: string; current_revision_id: string | null }>)[0]!;
}

/** A grant at `act_within_policy`, with a current revision that pins it. */
async function seedPinnedAbove(t: Tenant): Promise<{ grantId: string; pinnedRevisionId: string }> {
  const { grantId } = await seedGrant(t);
  const pinnedRevisionId = await addRevision(t, grantId, { revision: 2, pin: 'act_within_policy' });
  await asSystem(() => setLevel(grantId, 'act_within_policy'));
  expect((await readGrant(grantId)).assessment_autonomy).toBe('act_within_policy');
  return { grantId, pinnedRevisionId };
}

describe('wisp_grants.assessment_autonomy (#12956; 2027-02-02-120100)', () => {
  it('defaults to ask', async () => {
    const t = await seedTenant();
    const { grantId } = await seedGrant(t);
    expect((await readGrant(grantId)).assessment_autonomy).toBe('ask');
  });

  it('refuses a value outside the four (the CHECK names itself)', async () => {
    const t = await seedTenant();
    const { grantId } = await seedGrant(t);
    const err = await pgError(() => asGrantor(t, () => setLevel(grantId, 'bogus')));
    expect(err.code).toBe('23514');
    expect(err.message).toMatch(/wisp_grants_assessment_autonomy_chk/);
    expect((await readGrant(grantId)).assessment_autonomy).toBe('ask');
  });

  it('lets the grantor lower to record_only and raise back to ask', async () => {
    const t = await seedTenant();
    const { grantId } = await seedGrant(t);
    await asGrantor(t, () => setLevel(grantId, 'record_only'));
    expect((await readGrant(grantId)).assessment_autonomy).toBe('record_only');
    await asGrantor(t, () => setLevel(grantId, 'ask'));
    expect((await readGrant(grantId)).assessment_autonomy).toBe('ask');
  });

  it('refuses a non-grantor (partner admin) in either direction → 42501', async () => {
    const t = await seedTenant();
    const { grantId } = await seedGrant(t);
    const down = await pgError(() => asAdmin(t, () => setLevel(grantId, 'record_only')));
    expect(down.code).toBe('42501');
    expect(down.message).toMatch(/only the grantor can change assessment_autonomy/);
    expect((await readGrant(grantId)).assessment_autonomy).toBe('ask');

    await asGrantor(t, () => setLevel(grantId, 'record_only'));
    const up = await pgError(() => asAdmin(t, () => setLevel(grantId, 'ask')));
    expect(up.code).toBe('42501');
    expect((await readGrant(grantId)).assessment_autonomy).toBe('record_only');
  });

  it('a partner admin may still change budget on a grant whose level the grantor lowered', async () => {
    const t = await seedTenant();
    const { grantId } = await seedGrant(t);
    await asGrantor(t, () => setLevel(grantId, 'record_only'));
    await asAdmin(t, () => db.update(wispGrants).set({ budgetCentsPerDay: 500 }).where(eq(wispGrants.id, grantId)));
    expect((await readGrant(grantId)).assessment_autonomy).toBe('record_only');
  });

  it('refuses the grantor act_within_policy without a revision that pins it', async () => {
    const t = await seedTenant();
    const { grantId } = await seedGrant(t);
    const err = await pgError(() => asGrantor(t, () => setLevel(grantId, 'act_within_policy')));
    expect(err.code).toBe('42501');
    expect(err.message).toMatch(/requires a current revision that pins it/);
    expect((await readGrant(grantId)).assessment_autonomy).toBe('ask');
  });

  it('refuses a value above the pin: a revision pinning act_within_policy does not allow full_auto', async () => {
    const t = await seedTenant();
    const { grantId } = await seedGrant(t);
    await addRevision(t, grantId, { revision: 2, pin: 'act_within_policy' });
    const err = await pgError(() => asSystem(() => setLevel(grantId, 'full_auto')));
    expect(err.code).toBe('42501');
    expect(err.message).toMatch(/requires a current revision that pins it/);
  });

  it('system scope is held to the same pin: nothing raises above ask without one', async () => {
    const t = await seedTenant();
    const { grantId } = await seedGrant(t);
    const err = await pgError(() => asSystem(() => setLevel(grantId, 'act_within_policy')));
    expect(err.code).toBe('42501');
    expect(err.message).toMatch(/requires a current revision that pins it/);
  });

  it('a pinning revision of ANOTHER grant does not satisfy the check', async () => {
    const t = await seedTenant();
    const { grantId } = await seedGrant(t);
    const other = await seedGrant(t, t.orgId);
    const foreign = await addRevision(t, other.grantId, { revision: 2, pin: 'full_auto', link: false });
    const err = await pgError(() => asSystem(() => db.execute(sql`
      UPDATE wisp_grants SET assessment_autonomy = 'act_within_policy', current_revision_id = ${foreign}
       WHERE id = ${grantId}`)));
    expect(err.code).toBe('42501');
  });

  it('accepts act_within_policy when the current revision pins it (system path, for W03), and the grantor within the pin', async () => {
    const t = await seedTenant();
    const { grantId } = await seedPinnedAbove(t);
    await asGrantor(t, () => setLevel(grantId, 'ask'));
    await asGrantor(t, () => setLevel(grantId, 'act_within_policy'));
    expect((await readGrant(grantId)).assessment_autonomy).toBe('act_within_policy');
  });

  it('refuses moving the pointer to a revision with a lower pin while the level is above ask', async () => {
    const t = await seedTenant();
    const { grantId, pinnedRevisionId } = await seedPinnedAbove(t);
    const plain = await addRevision(t, grantId, { revision: 3, link: false });
    const err = await pgError(() => asGrantor(t, () => db.execute(sql`
      UPDATE wisp_grants SET current_revision_id = ${plain} WHERE id = ${grantId}`)));
    expect(err.code).toBe('42501');
    expect(err.message).toMatch(/requires a current revision that pins it/);
    expect((await readGrant(grantId)).current_revision_id).toBe(pinnedRevisionId);
    // Lowering the level in the same statement makes the move legal.
    await asGrantor(t, () => db.execute(sql`
      UPDATE wisp_grants SET current_revision_id = ${plain}, assessment_autonomy = 'ask' WHERE id = ${grantId}`));
    expect(await readGrant(grantId)).toMatchObject({ current_revision_id: plain, assessment_autonomy: 'ask' });
  });

  it('falls back to ask when the current revision is erased underneath (FK SET NULL), without blocking the erasure', async () => {
    const t = await seedTenant();
    const { grantId, pinnedRevisionId } = await seedPinnedAbove(t);
    await asSystem(() => db.delete(wispGrantRevisions).where(eq(wispGrantRevisions.id, pinnedRevisionId)));
    expect(await readGrant(grantId)).toMatchObject({ current_revision_id: null, assessment_autonomy: 'ask' });
  });

  it('record_only survives the revision being erased (only a level above ask falls)', async () => {
    const t = await seedTenant();
    const { grantId, revisionId } = await seedGrant(t);
    await asGrantor(t, () => setLevel(grantId, 'record_only'));
    await asSystem(() => db.delete(wispGrantRevisions).where(eq(wispGrantRevisions.id, revisionId)));
    expect(await readGrant(grantId)).toMatchObject({ current_revision_id: null, assessment_autonomy: 'record_only' });
  });

  it('a new grant cannot start above ask outside system scope → 42501; record_only and ask are allowed', async () => {
    const t = await seedTenant();
    const insert = (level: string, orgId: string | null) => db.execute(sql`
      INSERT INTO wisp_grants (partner_id, org_id, grantor_user_id, expires_at, assessment_autonomy)
      VALUES (${t.partnerId}, ${orgId}, ${t.grantorId}, now() + interval '30 days', ${level})
      RETURNING id`);
    for (const level of ['full_auto', 'act_within_policy']) {
      const err = await pgError(() => asGrantor(t, () => insert(level, null)));
      expect(err.code).toBe('42501');
      expect(err.message).toMatch(/a new grant starts at ask or record_only/);
    }
    await asGrantor(t, () => insert('record_only', null));
    await asGrantor(t, () => insert('ask', t.orgId));
  });

  it('the existing guard rules still hold after the functions were replaced', async () => {
    const t = await seedTenant();
    const { grantId } = await seedGrant(t);
    const owner = await pgError(() => asSystem(() =>
      db.update(wispGrants).set({ grantorUserId: t.adminId }).where(eq(wispGrants.id, grantId))));
    expect(owner).toMatchObject({ code: '42501' });
    expect(owner.message).toMatch(/ownership columns are immutable/);
    const widen = await pgError(() => asAdmin(t, () =>
      db.update(wispGrants).set({ expiresAt: new Date(Date.now() + 1e10) }).where(eq(wispGrants.id, grantId))));
    expect(widen.message).toMatch(/a partner admin may only pause, revoke, or change budget\/tick/);
    const unattended = await pgError(() => asGrantor(t, () =>
      db.update(wispGrants).set({ unattendedReads: true }).where(eq(wispGrants.id, grantId))));
    expect(unattended.message).toMatch(/unattended_reads requires a current revision that pins it/);
  });

  it('the migration re-runs cleanly and the guard still holds afterwards', async () => {
    await replayMigration(MIGRATION);
    await replayMigration(MIGRATION);
    const t = await seedTenant();
    const { grantId } = await seedGrant(t);
    expect((await readGrant(grantId)).assessment_autonomy).toBe('ask');
    const err = await pgError(() => asAdmin(t, () => setLevel(grantId, 'record_only')));
    expect(err.code).toBe('42501');
    const constraints = await asSystem(() => db.execute(sql`
      SELECT count(*)::int AS n FROM pg_constraint
       WHERE conrelid = 'public.wisp_grants'::regclass AND conname = 'wisp_grants_assessment_autonomy_chk'`));
    expect((constraints as unknown as Array<{ n: number }>)[0]!.n).toBe(1);
  });
});
