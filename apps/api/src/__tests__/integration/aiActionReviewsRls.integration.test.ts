/**
 * AI auto mode, wave 1 (#11990): `ai_action_reviews` against real Postgres
 * (migrations/2027-02-27-100000-ai-action-reviews.sql).
 *
 * `rls-coverage` proves the table is registered; this is the functional proof:
 * a cross-org forge is refused, another org reads nothing, one review per
 * execution, the CHECKs mirror the TypeScript unions, the row goes with its
 * session or its execution, and it follows its session to another org.
 */
import './setup';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { db, withDbAccessContext, type DbAccessContext } from '../../db';
import { aiActionReviews, aiSessions, aiToolExecutions } from '../../db/schema';
import {
  ACTION_ASK_RULES, ACTION_AUTHORIZATIONS, ACTION_REVIEW_FAILURES, ACTION_RISKS, HUMAN_DECISIONS,
} from '../../db/schema/aiActionReviews';
import { pgErrorCode, pgErrorConstraint } from '../../utils/pgErrors';
import { createOrganization, createPartner, createUser } from './db-utils';
import { getTestDb } from './setup';

const orgContext = (orgId: string, partnerId: string): DbAccessContext => ({
  scope: 'organization', orgId, accessibleOrgIds: [orgId], accessiblePartnerIds: [],
  userId: null, currentPartnerId: partnerId,
});

async function expectSqlState(fn: () => Promise<unknown>, code: string, constraint?: string): Promise<void> {
  let raised: unknown;
  try { await fn(); } catch (err) { raised = err; }
  expect(raised, `expected SQLSTATE ${code}, but the statement succeeded`).toBeDefined();
  expect(pgErrorCode(raised), String(raised)).toBe(code);
  if (constraint) expect(pgErrorConstraint(raised)).toBe(constraint);
}

async function seedCall(partnerId: string, orgId: string) {
  const user = await createUser({ partnerId, email: `action-review-${randomUUID()}@example.test` });
  const [session] = await getTestDb().insert(aiSessions)
    .values({ orgId, userId: user.id, model: 'claude-test', type: 'general' })
    .returning({ id: aiSessions.id });
  const [execution] = await getTestDb().insert(aiToolExecutions)
    .values({ sessionId: session!.id, toolName: 'manage_services', toolInput: { action: 'restart' } })
    .returning({ id: aiToolExecutions.id });
  return { orgId, sessionId: session!.id, executionId: execution!.id };
}

async function seed() {
  const partnerA = await createPartner();
  const partnerB = await createPartner();
  const orgA = await createOrganization({ partnerId: partnerA.id });
  const orgA2 = await createOrganization({ partnerId: partnerA.id });
  const orgB = await createOrganization({ partnerId: partnerB.id });
  return {
    partnerA: partnerA.id, partnerB: partnerB.id, orgA: orgA.id, orgA2: orgA2.id, orgB: orgB.id,
    call: await seedCall(partnerA.id, orgA.id),
  };
}

type Row = typeof aiActionReviews.$inferInsert;
const reviewed = (call: { orgId: string; sessionId: string; executionId: string }, extra: Partial<Row> = {}): Row => ({
  ...call, toolName: 'manage_services', action: 'restart',
  eligible: false, riskFloor: 'medium', modelRisk: 'low', finalRisk: 'medium',
  authorizationLevel: 'explicit', wouldClear: false, askRule: 'no_effect_entry', reason: 'Named one device.',
  model: 'claude-test', promptVersion: 'v1', latencyMs: 900,
  humanDecision: 'approved', decidedAt: new Date(), ...extra,
});
const failed = (call: { orgId: string; sessionId: string; executionId: string }, extra: Partial<Row> = {}): Row => ({
  ...call, toolName: 'manage_services', failedCause: 'timeout', latencyMs: 8000,
  humanDecision: 'expired', decidedAt: new Date(), ...extra,
});
const rowsFor = (executionId: string) =>
  getTestDb().select().from(aiActionReviews).where(eq(aiActionReviews.executionId, executionId));

describe('ai_action_reviews tenancy', () => {
  it('another partner cannot forge a review into this org (42501), nor read, change or delete one', async () => {
    const f = await seed();
    await expectSqlState(
      () => withDbAccessContext(orgContext(f.orgB, f.partnerB), () => db.insert(aiActionReviews).values(reviewed(f.call))),
      '42501',
    );
    await getTestDb().insert(aiActionReviews).values(reviewed(f.call));
    const seen = await withDbAccessContext(orgContext(f.orgB, f.partnerB), async () => ({
      read: await db.select().from(aiActionReviews),
      updated: await db.update(aiActionReviews).set({ reason: 'x' }).returning({ id: aiActionReviews.id }),
      deleted: await db.delete(aiActionReviews).returning({ id: aiActionReviews.id }),
    }));
    expect(seen).toEqual({ read: [], updated: [], deleted: [] });
    expect(await rowsFor(f.call.executionId)).toMatchObject([{ reason: 'Named one device.' }]);
  });

  it('an org reads its own reviews; a caller with no org reads none', async () => {
    const f = await seed();
    await getTestDb().insert(aiActionReviews).values(reviewed(f.call));
    const own = await withDbAccessContext(orgContext(f.orgA, f.partnerA), () => db.select().from(aiActionReviews));
    expect(own).toHaveLength(1);
    const none = await withDbAccessContext(
      { scope: 'organization', orgId: null, accessibleOrgIds: [], accessiblePartnerIds: [], userId: null },
      () => db.select().from(aiActionReviews),
    );
    expect(none).toEqual([]);
  });

  it('cannot name a session of another org, even in system scope', async () => {
    const f = await seed();
    await expectSqlState(
      () => getTestDb().insert(aiActionReviews).values(reviewed({ ...f.call, orgId: f.orgB })),
      '23503', 'ai_action_reviews_session_org_fk',
    );
  });

  it('forces RLS and keeps the composite FK DEFERRABLE INITIALLY IMMEDIATE', async () => {
    const [cls] = await getTestDb().execute<{ on: boolean; forced: boolean }>(sql`
      SELECT relrowsecurity AS on, relforcerowsecurity AS forced FROM pg_class WHERE oid = 'public.ai_action_reviews'::regclass`);
    expect(cls).toEqual({ on: true, forced: true });
    const [fk] = await getTestDb().execute<{ condeferrable: boolean; condeferred: boolean }>(sql`
      SELECT condeferrable, condeferred FROM pg_constraint WHERE conname = 'ai_action_reviews_session_org_fk'`);
    expect(fk).toEqual({ condeferrable: true, condeferred: false });
  });

  it('has no device_id: it is not a device-owned record', async () => {
    const cols = await getTestDb().execute<{ column_name: string }>(sql`
      SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'ai_action_reviews'`);
    expect(cols.length).toBeGreaterThan(0);
    expect(cols.map((c) => c.column_name)).not.toContain('device_id');
  });
});

describe('ai_action_reviews lifetime', () => {
  it('takes one review per execution', async () => {
    const f = await seed();
    await getTestDb().insert(aiActionReviews).values(reviewed(f.call));
    await expectSqlState(() => getTestDb().insert(aiActionReviews).values(failed(f.call)), '23505', 'ai_action_reviews_execution_uq');
  });

  it('goes with its execution, and with its session', async () => {
    const f = await seed();
    await getTestDb().insert(aiActionReviews).values(reviewed(f.call));
    await getTestDb().delete(aiToolExecutions).where(eq(aiToolExecutions.id, f.call.executionId));
    expect(await rowsFor(f.call.executionId)).toEqual([]);

    const second = await seedCall(f.partnerA, f.orgA);
    await getTestDb().insert(aiActionReviews).values(reviewed(second));
    await getTestDb().delete(aiSessions).where(eq(aiSessions.id, second.sessionId));
    expect(await rowsFor(second.executionId)).toEqual([]);
  });

  it('follows its session when the session is re-stamped to another org (device move)', async () => {
    const f = await seed();
    await getTestDb().insert(aiActionReviews).values(reviewed(f.call));
    await getTestDb().update(aiSessions).set({ orgId: f.orgA2 }).where(eq(aiSessions.id, f.call.sessionId));
    expect(await rowsFor(f.call.executionId)).toMatchObject([{ orgId: f.orgA2 }]);
  });

  it('org merge order: the review can be re-pointed before its session when constraints are deferred', async () => {
    const f = await seed();
    await getTestDb().insert(aiActionReviews).values(reviewed(f.call));
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SET CONSTRAINTS ALL DEFERRED`);
      await tx.update(aiActionReviews).set({ orgId: f.orgA2 }).where(eq(aiActionReviews.orgId, f.orgA));
      await tx.update(aiSessions).set({ orgId: f.orgA2 }).where(eq(aiSessions.orgId, f.orgA));
    });
    expect(await rowsFor(f.call.executionId)).toMatchObject([{ orgId: f.orgA2 }]);
  });
});

describe('ai_action_reviews CHECKs mirror the TypeScript unions', () => {
  const accepts = async (rows: Array<(c: Awaited<ReturnType<typeof seedCall>>) => Row>) => {
    const f = await seed();
    for (const row of rows) {
      const call = await seedCall(f.partnerA, f.orgA);
      await getTestDb().insert(aiActionReviews).values(row(call));
    }
  };

  it('accepts every value of every union', async () => {
    await accepts([
      ...ACTION_RISKS.map((r) => (c: Parameters<typeof reviewed>[0]) => reviewed(c, { riskFloor: r, modelRisk: r, finalRisk: r })),
      ...ACTION_AUTHORIZATIONS.map((a) => (c: Parameters<typeof reviewed>[0]) => reviewed(c, { authorizationLevel: a })),
      ...ACTION_ASK_RULES.map((a) => (c: Parameters<typeof reviewed>[0]) => reviewed(c, { askRule: a })),
      ...ACTION_REVIEW_FAILURES.map((x) => (c: Parameters<typeof reviewed>[0]) => failed(c, { failedCause: x })),
      ...HUMAN_DECISIONS.map((h) => (c: Parameters<typeof reviewed>[0]) => reviewed(c, { humanDecision: h })),
      (c) => reviewed(c, { reason: 'x'.repeat(300), askRule: null, wouldClear: true }),
      (c) => reviewed(c, { reason: null }), // cleared by transcript retention
      (c) => failed(c, { model: 'claude-test', promptVersion: 'v1' }), // which model did not answer
      (c) => reviewed(c, { attempts: 2, earlierLatenciesMs: [20_000] }),
    ]);
  });

  it.each([
    ['risk_floor', { riskFloor: 'severe' }, 'ai_action_reviews_risk_chk'],
    ['model_risk', { modelRisk: 'severe' }, 'ai_action_reviews_risk_chk'],
    ['final_risk', { finalRisk: 'severe' }, 'ai_action_reviews_risk_chk'],
    ['authorization_level', { authorizationLevel: 'maybe' }, 'ai_action_reviews_authorization_chk'],
    ['ask_rule', { askRule: 'other' }, 'ai_action_reviews_ask_rule_chk'],
    ['human_decision', { humanDecision: 'policy' }, 'ai_action_reviews_human_decision_chk'],
    ['a reason over 300 characters', { reason: 'x'.repeat(301) }, 'ai_action_reviews_reason_chk'],
    ['a negative latency', { latencyMs: -1 }, 'ai_action_reviews_latency_chk'],
    ['a verdict beside a failure', { failedCause: 'timeout' }, 'ai_action_reviews_outcome_chk'],
    ['no attempt at all', { attempts: 0 }, 'ai_action_reviews_attempts_chk'],
    ['half a verdict', { wouldClear: null }, 'ai_action_reviews_outcome_chk'],
  ])('refuses %s', async (_name, extra, constraint) => {
    const f = await seed();
    await expectSqlState(
      () => getTestDb().insert(aiActionReviews).values(reviewed(f.call, extra as unknown as Partial<Row>)), '23514', constraint);
  });

  it('refuses an unknown failure cause', async () => {
    const f = await seed();
    await expectSqlState(
      () => getTestDb().insert(aiActionReviews).values(failed(f.call, { failedCause: 'other' as never })),
      '23514', 'ai_action_reviews_failed_cause_chk');
  });
});
