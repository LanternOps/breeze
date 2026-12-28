/**
 * #12956 W03a Task 2 (D2, A13, A14, A17, A18) — `wisp_operation_promotions` on
 * a live database (migration 2027-02-02-140000-wisp-operation-promotions.sql).
 *
 * A promotion is one org's two-person record that Wisp may be trusted with one
 * operation. The table carries it; `wisp_operation_promotions_guard()`
 * (BEFORE INSERT OR UPDATE OR DELETE) keeps its writers to three:
 *   - the promotion executor inserts, in system scope, an unrevoked row;
 *   - a revoke writes the four revoke columns once, from NULL: outside system
 *     scope only as an operator naming the signed-in person, in system scope
 *     as an operator with a person or as an org merge;
 *   - only system scope (tenant erasure) deletes.
 * Nothing else about a row ever changes.
 *
 * Writers run as `breeze_app` through the real context helpers: system scope
 * via `withSystemDbAccessContext`, a person via `withDbAccessContext` with an
 * org scope and the person's user id (what `breeze_current_user_id()` reads).
 * Every refusal is asserted OUTSIDE the context helper (a refused statement
 * aborts its transaction) and pinned to its SQLSTATE and message or constraint,
 * so a CHECK, an RLS miss or a fixture error cannot pass as the guard; every
 * accepted write is read back.
 *
 * Fixtures are per-test (`./setup` truncates the tenant tables before each).
 */
import './setup';
import { getTestDb } from './setup';

import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { sql, type SQL } from 'drizzle-orm';
import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import { predicateCallsOrgAccessOn } from '../../db/rlsPolicyShape';
import { createOrganization, createPartner, createUser } from './db-utils';
import { replayMigration } from './replayMigration';
import { cascadeDeleteOrg } from '../../services/tenantCascade';
import { executeOrgMerge } from '../../services/orgMerge';

const MIGRATION = '2027-02-02-140000-wisp-operation-promotions.sql';
const OP_KEY = 'manage_services:restart';

const INSERT_SCOPE = /wisp_operation_promotions: only system scope grants a promotion/;
const INSERT_REVOKED = /wisp_operation_promotions: a new promotion is not revoked/;
const ONLY_REVOKE = /wisp_operation_promotions: a promotion changes only by being revoked/;
const REVOKE_ONCE = /wisp_operation_promotions: a promotion is revoked once/;
const OPERATOR_REVOKE = /wisp_operation_promotions: outside system scope only the signed-in person revokes, as an operator/;
const SYSTEM_REVOKE = /wisp_operation_promotions: a system revoke is an operator revoke with its person or an org merge/;
const DELETE_SCOPE = /wisp_operation_promotions: a promotion is deleted only with its tenant/;

interface World {
  partnerId: string;
  orgId: string;
  otherOrgId: string;
  requesterId: string;
  approverId: string;
  thirdUserId: string;
  otherOrgUserId: string;
  agentId: string;
}

async function seedWorld(): Promise<World> {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const otherOrg = await createOrganization({ partnerId: partner.id });
  const mk = (orgId: string) =>
    createUser({ partnerId: partner.id, orgId, email: `wisp-promo-${randomUUID()}@example.com` });
  const requester = await mk(org.id);
  const approver = await mk(org.id);
  const third = await mk(org.id);
  const otherOrgUser = await mk(otherOrg.id);
  return {
    partnerId: partner.id,
    orgId: org.id,
    otherOrgId: otherOrg.id,
    requesterId: requester.id,
    approverId: approver.id,
    thirdUserId: third.id,
    otherOrgUserId: otherOrgUser.id,
    agentId: randomUUID(),
  };
}

function asSystem<T>(fn: () => Promise<T>): Promise<T> {
  return withSystemDbAccessContext(fn);
}

/** The signed-in person: org scope, with `breeze.user_id` set (what breeze_current_user_id() reads). */
function asPerson<T>(w: World, orgId: string, userId: string, fn: () => Promise<T>): Promise<T> {
  return withDbAccessContext(
    {
      scope: 'organization',
      orgId,
      accessibleOrgIds: [orgId],
      accessiblePartnerIds: [],
      userId,
      currentPartnerId: w.partnerId,
    },
    fn,
  );
}

/** One statement on the ambient context's `breeze_app` connection; returns the affected row count. */
async function runSql(statement: SQL): Promise<number> {
  const res = (await db.execute(statement)) as unknown as { count?: number; rowCount?: number };
  return res.count ?? res.rowCount ?? -1;
}

async function caught(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
  } catch (err) {
    return err;
  }
  return undefined;
}

/** SQLSTATE and message sit on `.cause` (DrizzleQueryError wraps the pg error). */
async function expectRefused(fn: () => Promise<unknown>, message: RegExp, code = '23000'): Promise<void> {
  const raised = await caught(fn);
  expect(raised, `expected a refusal matching ${message}, but the statement succeeded`).toBeDefined();
  const cause = (raised as { cause?: { code?: string; message?: string } })?.cause;
  expect(cause?.code ?? (raised as { code?: string })?.code).toBe(code);
  expect(cause?.message ?? (raised as Error)?.message).toMatch(message);
}

async function expectConstraint(fn: () => Promise<unknown>, code: '23505' | '23514', constraint: string): Promise<void> {
  const raised = await caught(fn);
  expect(raised, `expected ${constraint} to refuse, but the statement succeeded`).toBeDefined();
  expect(raised).toMatchObject({ cause: { code, constraint_name: constraint } });
}

interface PromotionInput {
  orgId?: string;
  opKey?: string;
  promotingIntentId?: string;
  requestedBy?: string;
  approvedBy?: string;
}

function insertSql(w: World, over: PromotionInput = {}): SQL {
  return sql`
    INSERT INTO wisp_operation_promotions
      (org_id, agent_id, op_key, promoting_intent_id, requested_by_user_id, approved_by_user_id, promoted_at)
    VALUES (${over.orgId ?? w.orgId}, ${w.agentId}, ${over.opKey ?? OP_KEY},
            ${over.promotingIntentId ?? randomUUID()}, ${over.requestedBy ?? w.requesterId},
            ${over.approvedBy ?? w.approverId}, clock_timestamp())`;
}

/** The executor's write: system scope, unrevoked. */
async function seedPromotion(w: World, over: PromotionInput = {}): Promise<string> {
  const rows = await asSystem(() =>
    db.execute(sql`${insertSql(w, over)} RETURNING id`),
  ) as unknown as Array<{ id: string }>;
  return rows[0]!.id;
}

function operatorRevokeSql(id: string, userId: string, reason = 'no longer trusted'): SQL {
  return sql`
    UPDATE wisp_operation_promotions
       SET revoked_at = clock_timestamp(), revoked_via = 'operator',
           revoked_by_user_id = ${userId}, revoked_reason = ${reason}
     WHERE id = ${id}`;
}

function mergeRevokeSql(id: string): SQL {
  return sql`
    UPDATE wisp_operation_promotions
       SET revoked_at = clock_timestamp(), revoked_via = 'org_merge', revoked_reason = 'organization merge'
     WHERE id = ${id}`;
}

interface Row {
  id: string;
  org_id: string;
  agent_id: string;
  op_key: string;
  promoting_intent_id: string;
  requested_by_user_id: string;
  approved_by_user_id: string;
  promoted_at: string;
  revoked_at: string | null;
  revoked_by_user_id: string | null;
  revoked_via: string | null;
  revoked_reason: string | null;
  created_at: string;
}

/** A raw timestamptz comes back as text: set, and a real time. */
function expectTimestamp(value: string | null | undefined): void {
  expect(value).toEqual(expect.any(String));
  expect(Number.isNaN(Date.parse(value!))).toBe(false);
}

/** Owner connection: sees every row regardless of scope. */
async function readRow(id: string): Promise<Row | undefined> {
  const rows = (await getTestDb().execute(
    sql`SELECT * FROM wisp_operation_promotions WHERE id = ${id}`,
  )) as unknown as Row[];
  return rows[0];
}

async function countRows(orgId: string): Promise<number> {
  const rows = (await getTestDb().execute(
    sql`SELECT count(*)::int AS n FROM wisp_operation_promotions WHERE org_id = ${orgId}`,
  )) as unknown as Array<{ n: number }>;
  return rows[0]!.n;
}

describe('granting a promotion', () => {
  it('insert from org scope refused', async () => {
    const w = await seedWorld();
    await expectRefused(
      () => asPerson(w, w.orgId, w.requesterId, () => runSql(insertSql(w))),
      INSERT_SCOPE,
    );
    expect(await countRows(w.orgId)).toBe(0);
  });

  it('insert in system scope accepted', async () => {
    const w = await seedWorld();
    const intentId = randomUUID();
    const id = await seedPromotion(w, { promotingIntentId: intentId });
    const row = await readRow(id);
    expect(row).toMatchObject({
      org_id: w.orgId,
      agent_id: w.agentId,
      op_key: OP_KEY,
      promoting_intent_id: intentId,
      requested_by_user_id: w.requesterId,
      approved_by_user_id: w.approverId,
      revoked_at: null,
      revoked_by_user_id: null,
      revoked_via: null,
      revoked_reason: null,
    });
    expectTimestamp(row!.promoted_at);
    expectTimestamp(row!.created_at);
  });

  it('an insert that is already revoked refused, even in system scope', async () => {
    const w = await seedWorld();
    await expectRefused(
      () => asSystem(() => runSql(sql`
        INSERT INTO wisp_operation_promotions
          (org_id, agent_id, op_key, promoting_intent_id, requested_by_user_id, approved_by_user_id,
           promoted_at, revoked_at, revoked_via, revoked_reason)
        VALUES (${w.orgId}, ${w.agentId}, ${OP_KEY}, ${randomUUID()}, ${w.requesterId}, ${w.approverId},
                clock_timestamp(), clock_timestamp(), 'org_merge', 'born revoked')`)),
      INSERT_REVOKED,
    );
    expect(await countRows(w.orgId)).toBe(0);
  });

  it('requester = approver refused by CHECK', async () => {
    const w = await seedWorld();
    await expectConstraint(
      () => asSystem(() => runSql(insertSql(w, { approvedBy: w.requesterId }))),
      '23514',
      'wisp_operation_promotions_distinct_people_chk',
    );
    expect(await countRows(w.orgId)).toBe(0);
  });

  it('an operation other than the pilot refused by CHECK', async () => {
    const w = await seedWorld();
    await expectConstraint(
      () => asSystem(() => runSql(insertSql(w, { opKey: 'manage_services:stop' }))),
      '23514',
      'wisp_operation_promotions_op_key_chk',
    );
  });

  it('a second unrevoked row for the op refused; after a revoke a new row is accepted', async () => {
    const w = await seedWorld();
    const first = await seedPromotion(w);
    await expectConstraint(
      () => asSystem(() => runSql(insertSql(w))),
      '23505',
      'wisp_operation_promotions_one_active_uq',
    );
    // The same op in another org is its own promotion.
    await seedPromotion(w, { orgId: w.otherOrgId });

    expect(await asSystem(() => runSql(mergeRevokeSql(first)))).toBe(1);
    const second = await seedPromotion(w);
    expect(second).not.toBe(first);
    expect(await countRows(w.orgId)).toBe(2);
  });

  it('the same promoting intent twice refused', async () => {
    const w = await seedWorld();
    const intentId = randomUUID();
    const first = await seedPromotion(w, { promotingIntentId: intentId });
    // Revoke first, so only the intent's uniqueness can refuse the second row.
    expect(await asSystem(() => runSql(mergeRevokeSql(first)))).toBe(1);
    await expectConstraint(
      () => asSystem(() => runSql(insertSql(w, { promotingIntentId: intentId }))),
      '23505',
      'wisp_operation_promotions_promoting_intent_id_key',
    );
    expect(await countRows(w.orgId)).toBe(1);
  });
});

describe('revoking a promotion', () => {
  it('operator revoke by the session user accepted, by another user refused', async () => {
    const w = await seedWorld();
    const id = await seedPromotion(w);

    // A session that names someone else as the revoker.
    await expectRefused(
      () => asPerson(w, w.orgId, w.thirdUserId, () => runSql(operatorRevokeSql(id, w.approverId))),
      OPERATOR_REVOKE,
    );
    expect((await readRow(id))!.revoked_at).toBeNull();

    expect(await asPerson(w, w.orgId, w.thirdUserId, () => runSql(operatorRevokeSql(id, w.thirdUserId)))).toBe(1);
    const row = await readRow(id);
    expect(row).toMatchObject({ revoked_via: 'operator', revoked_by_user_id: w.thirdUserId, revoked_reason: 'no longer trusted' });
    expectTimestamp(row!.revoked_at);
  });

  it('a session cannot revoke as an org merge, nor as an operator with no person', async () => {
    const w = await seedWorld();
    const id = await seedPromotion(w);
    await expectRefused(
      () => asPerson(w, w.orgId, w.thirdUserId, () => runSql(mergeRevokeSql(id))),
      OPERATOR_REVOKE,
    );
    await expectRefused(
      () => asPerson(w, w.orgId, w.thirdUserId, () => runSql(sql`
        UPDATE wisp_operation_promotions
           SET revoked_at = clock_timestamp(), revoked_via = 'operator', revoked_reason = 'x'
         WHERE id = ${id}`)),
      OPERATOR_REVOKE,
    );
    expect((await readRow(id))!.revoked_at).toBeNull();
  });

  it('system scope revokes as an org merge or as an operator with a person, and nothing else', async () => {
    const w = await seedWorld();
    const id = await seedPromotion(w);
    await expectRefused(
      () => asSystem(() => runSql(sql`
        UPDATE wisp_operation_promotions
           SET revoked_at = clock_timestamp(), revoked_via = 'operator', revoked_reason = 'x'
         WHERE id = ${id}`)),
      SYSTEM_REVOKE,
    );
    expect(await asSystem(() => runSql(operatorRevokeSql(id, w.thirdUserId)))).toBe(1);
    expect(await readRow(id)).toMatchObject({ revoked_via: 'operator', revoked_by_user_id: w.thirdUserId });

    const merged = await seedPromotion(w);
    expect(await asSystem(() => runSql(mergeRevokeSql(merged)))).toBe(1);
    expect(await readRow(merged)).toMatchObject({ revoked_via: 'org_merge', revoked_by_user_id: null, revoked_reason: 'organization merge' });
  });

  it('a revoke without its time, path and reason refused', async () => {
    const w = await seedWorld();
    const id = await seedPromotion(w);
    // Setting a revoke column without revoked_at is not a revoke.
    await expectRefused(
      () => asSystem(() => runSql(sql`UPDATE wisp_operation_promotions SET revoked_reason = 'x' WHERE id = ${id}`)),
      ONLY_REVOKE,
    );
    // revoked_at alone fails the shape CHECK.
    await expectConstraint(
      () => asSystem(() => runSql(sql`UPDATE wisp_operation_promotions SET revoked_at = clock_timestamp(), revoked_via = 'org_merge' WHERE id = ${id}`)),
      '23514',
      'wisp_operation_promotions_revoke_shape_chk',
    );
    expect((await readRow(id))!.revoked_at).toBeNull();
  });

  it('revoke twice refused', async () => {
    const w = await seedWorld();
    const id = await seedPromotion(w);
    expect(await asPerson(w, w.orgId, w.thirdUserId, () => runSql(operatorRevokeSql(id, w.thirdUserId)))).toBe(1);
    const once = await readRow(id);

    await expectRefused(
      () => asPerson(w, w.orgId, w.thirdUserId, () => runSql(operatorRevokeSql(id, w.thirdUserId, 'again'))),
      REVOKE_ONCE,
    );
    await expectRefused(() => asSystem(() => runSql(mergeRevokeSql(id))), REVOKE_ONCE);
    // Not even a rewrite of the reason alone.
    await expectRefused(
      () => asSystem(() => runSql(sql`UPDATE wisp_operation_promotions SET revoked_reason = 'edited' WHERE id = ${id}`)),
      REVOKE_ONCE,
    );
    expect(await readRow(id)).toEqual(once);
  });

  it.each([
    ['id', sql`id = gen_random_uuid()`],
    ['org_id', sql`org_id = NULL`],
    ['agent_id', sql`agent_id = gen_random_uuid()`],
    ['op_key', sql`op_key = 'manage_services:restart '`],
    ['promoting_intent_id', sql`promoting_intent_id = gen_random_uuid()`],
    ['requested_by_user_id', sql`requested_by_user_id = gen_random_uuid()`],
    ['approved_by_user_id', sql`approved_by_user_id = gen_random_uuid()`],
    ['promoted_at', sql`promoted_at = promoted_at - interval '1 day'`],
    ['created_at', sql`created_at = created_at - interval '1 day'`],
  ] as const)('any other column change refused: %s, in system scope and alongside a revoke', async (column, assignment) => {
    const w = await seedWorld();
    const id = await seedPromotion(w);
    const before = await readRow(id);
    const target = column === 'org_id' ? sql`org_id = ${w.otherOrgId}` : assignment;

    await expectRefused(
      () => asSystem(() => runSql(sql`UPDATE wisp_operation_promotions SET ${target} WHERE id = ${id}`)),
      ONLY_REVOKE,
    );
    await expectRefused(
      () => asPerson(w, w.orgId, w.thirdUserId, () => runSql(sql`
        UPDATE wisp_operation_promotions
           SET ${target}, revoked_at = clock_timestamp(), revoked_via = 'operator',
               revoked_by_user_id = ${w.thirdUserId}, revoked_reason = 'x'
         WHERE id = ${id}`)),
      ONLY_REVOKE,
    );
    expect(await readRow(id)).toEqual(before);
  });
});

describe('deleting a promotion', () => {
  it('delete from org scope refused, in system scope accepted', async () => {
    const w = await seedWorld();
    const id = await seedPromotion(w);
    await expectRefused(
      () => asPerson(w, w.orgId, w.thirdUserId, () => runSql(sql`DELETE FROM wisp_operation_promotions WHERE id = ${id}`)),
      DELETE_SCOPE,
    );
    expect(await readRow(id)).toBeDefined();

    expect(await asSystem(() => runSql(sql`DELETE FROM wisp_operation_promotions WHERE id = ${id}`))).toBe(1);
    expect(await readRow(id)).toBeUndefined();
  });

  it('org erasure removes the org\'s promotions, revoked or not', async () => {
    const w = await seedWorld();
    const live = await seedPromotion(w);
    const revoked = await seedPromotion(w, { orgId: w.otherOrgId });
    expect(await asSystem(() => runSql(mergeRevokeSql(revoked)))).toBe(1);
    const second = await seedPromotion(w, { orgId: w.otherOrgId });

    const stats = await cascadeDeleteOrg(w.otherOrgId, w.requesterId);
    expect(stats.tablesDeleted.wisp_operation_promotions).toBe(2);
    expect(await readRow(revoked)).toBeUndefined();
    expect(await readRow(second)).toBeUndefined();
    expect(await readRow(live)).toBeDefined();
  });
});

describe('tenancy', () => {
  it('RLS is enabled and forced, with one policy covering every command', async () => {
    const [rel] = (await getTestDb().execute(sql`
      SELECT relrowsecurity, relforcerowsecurity
        FROM pg_class WHERE oid = 'public.wisp_operation_promotions'::regclass`)) as unknown as Array<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>;
    expect(rel).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    const policies = (await getTestDb().execute(sql`
      SELECT policyname, cmd, qual, with_check FROM pg_policies
       WHERE schemaname = 'public' AND tablename = 'wisp_operation_promotions'`)) as unknown as Array<{ policyname: string; cmd: string; qual: string; with_check: string }>;
    expect(policies).toHaveLength(1);
    expect(policies[0]!.cmd).toBe('ALL');
    expect(predicateCallsOrgAccessOn(policies[0]!.qual, 'org_id')).toBe(true);
    expect(predicateCallsOrgAccessOn(policies[0]!.with_check, 'org_id')).toBe(true);
  });

  it('cross-tenant read returns nothing and cross-tenant write is refused', async () => {
    const w = await seedWorld();
    const id = await seedPromotion(w);
    const before = await readRow(id);

    // The owning org's member sees it; another org's member does not.
    const own = (await asPerson(w, w.orgId, w.thirdUserId, () =>
      db.execute(sql`SELECT id FROM wisp_operation_promotions`))) as unknown as Array<{ id: string }>;
    expect(own.map((r) => r.id)).toEqual([id]);
    const foreign = (await asPerson(w, w.otherOrgId, w.otherOrgUserId, () =>
      db.execute(sql`SELECT id FROM wisp_operation_promotions`))) as unknown as Array<{ id: string }>;
    expect(foreign).toEqual([]);

    // RLS hides the row from UPDATE and DELETE: zero rows, and the guard never runs.
    expect(await asPerson(w, w.otherOrgId, w.otherOrgUserId, () => runSql(operatorRevokeSql(id, w.otherOrgUserId)))).toBe(0);
    expect(await asPerson(w, w.otherOrgId, w.otherOrgUserId, () =>
      runSql(sql`DELETE FROM wisp_operation_promotions WHERE id = ${id}`))).toBe(0);
    expect(await readRow(id)).toEqual(before);

    // An insert outside system scope never reaches the RLS check: the guard refuses first.
    await expectRefused(
      () => asPerson(w, w.otherOrgId, w.otherOrgUserId, () => runSql(insertSql(w, { orgId: w.orgId }))),
      INSERT_SCOPE,
    );
    expect(await countRows(w.orgId)).toBe(1);
  });
});

describe('org merge', () => {
  let priorDrain: string | undefined;
  beforeEach(() => {
    priorDrain = process.env.ORG_MERGE_FENCE_DRAIN_MS;
    process.env.ORG_MERGE_FENCE_DRAIN_MS = '0';
  });
  afterEach(() => {
    if (priorDrain === undefined) delete process.env.ORG_MERGE_FENCE_DRAIN_MS;
    else process.env.ORG_MERGE_FENCE_DRAIN_MS = priorDrain;
  });

  it('revokes the survivor\'s unrevoked promotion in the merge; the loser\'s stays with the loser', async () => {
    const w = await seedWorld();
    const survivorId = w.orgId;
    const loserId = w.otherOrgId;
    const survivorRevoked = await seedPromotion(w, { orgId: survivorId });
    expect(await asSystem(() => runSql(operatorRevokeSql(survivorRevoked, w.thirdUserId)))).toBe(1);
    const survivorRevokedBefore = await readRow(survivorRevoked);
    const survivorLive = await seedPromotion(w, { orgId: survivorId });
    const loserLive = await seedPromotion(w, { orgId: loserId });
    const loserBefore = await readRow(loserLive);
    const actor = await createUser({ partnerId: w.partnerId, orgId: null, email: `wisp-promo-merge-${randomUUID()}@example.com` });

    await executeOrgMerge({
      loserOrgId: loserId,
      survivorOrgId: survivorId,
      partnerId: w.partnerId,
      performedBy: actor.id,
      performedByEmail: actor.email,
    });

    const live = await readRow(survivorLive);
    expect(live).toMatchObject({ org_id: survivorId, revoked_via: 'org_merge', revoked_by_user_id: null });
    expectTimestamp(live!.revoked_at);
    expect(live!.revoked_reason).toMatch(/organization merge/i);
    // An already revoked survivor row keeps its own revocation.
    expect(await readRow(survivorRevoked)).toEqual(survivorRevokedBefore);
    // The loser's row is neither moved nor revoked: it is erased with the loser.
    expect(await readRow(loserLive)).toEqual(loserBefore);
  });
});

describe('the migration', () => {
  it('the migration file re-runs as a no-op', async () => {
    const w = await seedWorld();
    const live = await seedPromotion(w);
    const revoked = await seedPromotion(w, { orgId: w.otherOrgId });
    expect(await asSystem(() => runSql(mergeRevokeSql(revoked)))).toBe(1);
    const before = [await readRow(live), await readRow(revoked)];

    await replayMigration(MIGRATION);

    expect([await readRow(live), await readRow(revoked)]).toEqual(before);
    const triggers = (await getTestDb().execute(sql`
      SELECT tgname FROM pg_trigger
       WHERE tgrelid = 'public.wisp_operation_promotions'::regclass AND NOT tgisinternal`)) as unknown as Array<{ tgname: string }>;
    expect(triggers.map((t) => t.tgname)).toEqual(['wisp_operation_promotions_guard']);
    const policies = (await getTestDb().execute(sql`
      SELECT count(*)::int AS n FROM pg_policies
       WHERE schemaname = 'public' AND tablename = 'wisp_operation_promotions'`)) as unknown as Array<{ n: number }>;
    expect(policies[0]!.n).toBe(1);
    const checks = (await getTestDb().execute(sql`
      SELECT conname FROM pg_constraint
       WHERE conrelid = 'public.wisp_operation_promotions'::regclass AND contype = 'c'
       ORDER BY conname`)) as unknown as Array<{ conname: string }>;
    expect(checks.map((c) => c.conname)).toEqual([
      'wisp_operation_promotions_distinct_people_chk',
      'wisp_operation_promotions_op_key_chk',
      'wisp_operation_promotions_revoke_shape_chk',
      'wisp_operation_promotions_revoked_reason_chk',
      'wisp_operation_promotions_revoked_via_chk',
    ]);
    const indexes = (await getTestDb().execute(sql`
      SELECT c.relname FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
       WHERE i.indrelid = 'public.wisp_operation_promotions'::regclass
       ORDER BY c.relname`)) as unknown as Array<{ relname: string }>;
    expect(indexes.map((i) => i.relname)).toEqual([
      'wisp_operation_promotions_one_active_uq',
      'wisp_operation_promotions_org_op_promoted_idx',
      'wisp_operation_promotions_pkey',
      'wisp_operation_promotions_promoting_intent_id_key',
    ]);

    // The guard is still in force after the replay.
    await expectRefused(
      () => asPerson(w, w.orgId, w.requesterId, () => runSql(insertSql(w, { orgId: w.orgId }))),
      INSERT_SCOPE,
    );
  });
});
