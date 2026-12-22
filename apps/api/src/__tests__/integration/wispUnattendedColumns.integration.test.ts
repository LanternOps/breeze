/**
 * #12956 W03b Task 2 (D7, D12, D14; wave map C7, C12, C13): the unattended
 * columns on `action_intents`, the `action_report` thread post kind and the
 * `late_failure` promotion revoke, on a live database (migrations
 * 2027-02-02-160000 … -160400).
 *
 * `action_intents_wisp_lifecycle_guard()` lets each unattended column be
 * written only by system scope, only at the moment that defines it:
 *   - `wisp_unattended_reason`: once, while the attempt awaits a decision.
 *     `authorized` moves the row to `approved` by policy, with its promotion,
 *     in the same statement; `person:` / `sample:` leave it awaiting a person;
 *   - `wisp_decision_promotion_id`: once, only with `authorized`;
 *   - `wisp_command_id`: once, only as a policy-authorized attempt is claimed
 *     (`approved` → `executing`);
 *   - `wisp_reported`: NULL → attempt → final, or NULL → final, at any status.
 * It also admits a person's acknowledgement of a policy-authorized attempt
 * that ended `indeterminate` ("could not confirm").
 *
 * Writers run as `breeze_app` through the real context helpers: system scope
 * via `withSystemDbAccessContext`, a person via `withDbAccessContext` with an
 * org scope and the person's user id. Every refusal is asserted OUTSIDE the
 * context helper (a refused statement aborts its transaction) and pinned to its
 * SQLSTATE and message or constraint; each accepted write is read back.
 *
 * Fixtures are per-test (`./setup` truncates the tenant tables before each).
 */
import './setup';
import { getTestDb } from './setup';

import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { eq, sql, type SQL } from 'drizzle-orm';
import { db, withDbAccessContext, withSystemDbAccessContext } from '../../db';
import {
  actionIntents,
  aiAgentRuns,
  aiAgents,
  wispGrantRevisions,
  wispGrants,
  wispThreadPosts,
  wispThreads,
} from '../../db/schema';
import type { NewActionIntent } from '../../db/schema/actionIntents';
import { createDevice, createOrganization, createPartner, createSite, createUser } from './db-utils';
import { replayMigration } from './replayMigration';

const UNATTENDED = '2027-02-02-160000-action-intents-wisp-unattended.sql';
const UNATTENDED_VALIDATE = '2027-02-02-160100-validate-action-intents-wisp-unattended-checks.sql';
const POST_KIND = '2027-02-02-160200-wisp-thread-posts-action-report.sql';
const POST_KIND_VALIDATE = '2027-02-02-160300-validate-wisp-thread-posts-kind.sql';
const LATE_FAILURE = '2027-02-02-160400-wisp-operation-promotions-late-failure.sql';

const UNATTENDED_CHECKS = [
  'action_intents_wisp_unattended_command_chk',
  'action_intents_wisp_unattended_origin_chk',
  'action_intents_wisp_unattended_promotion_chk',
  'action_intents_wisp_unattended_reason_chk',
  'action_intents_wisp_unattended_reported_chk',
] as const;

const OP_KEY = 'manage_services:restart';
const EFFECT_KEY = `sha256:${'a'.repeat(64)}`;

const NO_LIFECYCLE = /action_intents: a new wisp row has no lifecycle yet/;
const WRITE_ONCE = /action_intents: wisp lifecycle is write-once/;
const UNATTENDED_WRITER = /action_intents: wisp unattended columns are written by system scope/;
const REASON_STATUS = /action_intents: a wisp unattended reason is written while the attempt awaits a decision/;
const AUTHORIZED_SHAPE = /action_intents: an authorized wisp attempt is approved by policy, by no person, with its promotion in the same statement/;
const REFUSAL_KEEPS_STATUS = /action_intents: a wisp refusal or sample leaves the attempt awaiting a person/;
const PROMOTION_WITH_AUTH = /action_intents: a wisp decision promotion is written only with its authorization/;
const COMMAND_BINDING = /action_intents: a wisp command is bound only as a policy-authorized attempt is claimed/;
const REPORT_FORWARD = /action_intents: a wisp report phase only moves forward/;
const ACK_ADVERSE = /action_intents: only an adverse wisp attempt is acknowledged/;

const PROMO_OPERATOR_REVOKE = /wisp_operation_promotions: outside system scope only the signed-in person revokes, as an operator/;
const PROMO_LATE_FAILURE = /wisp_operation_promotions: a late-failure revoke names no person/;
const PROMO_REVOKE_ONCE = /wisp_operation_promotions: a promotion is revoked once/;

interface World {
  orgId: string;
  partnerId: string;
  userId: string;
  agentId: string;
  deviceId: string;
}

async function seedWorld(): Promise<World> {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const user = await createUser({ partnerId: partner.id, orgId: org.id, email: `wisp-unattended-${randomUUID()}@example.com` });
  const site = await createSite({ orgId: org.id });
  const device = await createDevice({ orgId: org.id, siteId: site.id });
  const [agent] = await withSystemDbAccessContext(() =>
    db
      .insert(aiAgents)
      .values({ orgId: org.id, partnerId: null, kind: 'triage', name: 'Wisp unattended', createdBy: user.id })
      .returning({ id: aiAgents.id }),
  );
  return { orgId: org.id, partnerId: partner.id, userId: user.id, agentId: agent!.id, deviceId: device.id };
}

/** One agent run and one Wisp intent under it (`pending_approval`, nobody decided), inserted in system scope. */
async function seedIntent(w: World, over: Partial<NewActionIntent> = {}): Promise<string> {
  return withSystemDbAccessContext(async () => {
    const [run] = await db
      .insert(aiAgentRuns)
      .values({
        agentId: w.agentId,
        orgId: w.orgId,
        triggerKind: 'alert',
        dedupeKey: `wisp-unattended-${randomUUID()}`,
        modeAtStart: 'shadow',
        policySnapshot: { schemaVersion: 1 } as never,
      })
      .returning({ id: aiAgentRuns.id });
    const values: NewActionIntent = {
      orgId: w.orgId,
      partnerId: w.partnerId,
      requestedByUserId: null,
      requestingApiKeyId: null,
      requestingAgentRunId: run!.id,
      source: 'ai_agent',
      originPrincipalKind: 'ai_agent',
      originPrincipalId: w.agentId,
      actionName: 'manage_services',
      actionVersion: 1,
      arguments: { action: 'restart', serviceName: 'Spooler' },
      argumentDigest: 'a'.repeat(64),
      targetSummary: 'Restart Spooler',
      impactSummary: 'The service restarts',
      reason: 'Wisp unattended fixture',
      riskTier: 3,
      idempotencyKey: `wisp-proposal:${run!.id}:0`,
      correlationId: randomUUID(),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      scopeKind: 'device',
      scopeDeviceId: w.deviceId,
      triggerKind: 'wisp_assessment',
      assessmentAutonomy: 'act_within_policy',
      assessmentAutonomyReason: 'grant_live:act_within_policy',
      wispOpKey: OP_KEY,
      wispEffectKey: EFFECT_KEY,
      status: 'pending_approval',
      ...over,
    };
    const [row] = await db.insert(actionIntents).values(values).returning({ id: actionIntents.id });
    return row!.id;
  });
}

function asSystem<T>(fn: () => Promise<T>): Promise<T> {
  return withSystemDbAccessContext(fn);
}

/** The signed-in person: org scope, with `breeze.user_id` set (what breeze_current_user_id() reads). */
function asPerson<T>(w: World, fn: () => Promise<T>): Promise<T> {
  return withDbAccessContext(
    {
      scope: 'organization',
      orgId: w.orgId,
      accessibleOrgIds: [w.orgId],
      accessiblePartnerIds: [],
      userId: w.userId,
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

/** SQLSTATE and message sit on `.cause` (DrizzleQueryError wraps the pg error). */
async function expectRefused(fn: () => Promise<unknown>, message: RegExp, code = '23000'): Promise<void> {
  let raised: unknown;
  try {
    await fn();
  } catch (err) {
    raised = err;
  }
  expect(raised, `expected a refusal matching ${message}, but the statement succeeded`).toBeDefined();
  const cause = (raised as { cause?: { code?: string; message?: string } })?.cause;
  expect(cause?.code ?? (raised as { code?: string })?.code).toBe(code);
  expect(cause?.message ?? (raised as Error)?.message).toMatch(message);
}

async function expectCheck(fn: () => Promise<unknown>, constraint: string): Promise<void> {
  let raised: unknown;
  try {
    await fn();
  } catch (err) {
    raised = err;
  }
  expect(raised, `expected ${constraint} to refuse, but the statement succeeded`).toBeDefined();
  expect(raised).toMatchObject({ cause: { code: '23514', constraint_name: constraint } });
}

interface Row {
  status: string;
  decided_via: string | null;
  wisp_dispatch: string | null;
  wisp_ack_at: string | null;
  wisp_unattended_reason: string | null;
  wisp_decision_promotion_id: string | null;
  wisp_command_id: string | null;
  wisp_reported: string | null;
}

/** Owner connection, raw columns, so the suite does not depend on the Drizzle mapping it also checks. */
async function readRow(id: string): Promise<Row | undefined> {
  const rows = (await getTestDb().execute(sql`
    SELECT status, decided_via, wisp_dispatch, wisp_ack_at::text AS wisp_ack_at,
           wisp_unattended_reason, wisp_decision_promotion_id, wisp_command_id, wisp_reported
      FROM action_intents WHERE id = ${id}`)) as unknown as Row[];
  return rows[0];
}

/** D4's authorising statement, in system scope. */
function authorizeSql(id: string, promotionId: string): SQL {
  return sql`
    UPDATE action_intents
       SET status = 'approved', policy_decision_state = 'authorized', decided_via = 'policy',
           decided_at = clock_timestamp(), release_by = clock_timestamp() + interval '120 seconds',
           wisp_unattended_reason = 'authorized', wisp_decision_promotion_id = ${promotionId}
     WHERE id = ${id} AND status = 'pending_approval' AND wisp_unattended_reason IS NULL`;
}

/** D5's binding statement, in system scope. */
function claimSql(id: string, commandId: string): SQL {
  return sql`
    UPDATE action_intents
       SET status = 'executing', execution_started_at = clock_timestamp(), wisp_command_id = ${commandId}
     WHERE id = ${id} AND status = 'approved'`;
}

/** A Wisp attempt authorized by policy (not yet claimed). */
async function seedAuthorized(w: World): Promise<{ id: string; promotionId: string }> {
  const id = await seedIntent(w);
  const promotionId = randomUUID();
  expect(await asSystem(() => runSql(authorizeSql(id, promotionId)))).toBe(1);
  return { id, promotionId };
}

/** A policy-authorized attempt, claimed with its command. */
async function seedClaimed(w: World): Promise<{ id: string; commandId: string }> {
  const { id } = await seedAuthorized(w);
  const commandId = randomUUID();
  expect(await asSystem(() => runSql(claimSql(id, commandId)))).toBe(1);
  return { id, commandId };
}

/** A claimed attempt ended the way the release worker ends it: system scope, one statement. */
async function endAttempt(id: string, dispatch: 'not_dispatched' | 'dispatched' | 'indeterminate', to: 'completed' | 'failed' = 'failed'): Promise<void> {
  expect(
    await asSystem(() =>
      runSql(sql`UPDATE action_intents
                    SET status = ${to}, executed_at = now(), wisp_dispatch = ${dispatch},
                        error_code = ${to === 'failed' ? 'execution_error' : null}
                  WHERE id = ${id}`),
    ),
  ).toBe(1);
}

describe('a new Wisp row carries no unattended columns', () => {
  it.each([
    ['wisp_unattended_reason', { wispUnattendedReason: 'sample:level:recorded' }],
    ['wisp_decision_promotion_id', { wispDecisionPromotionId: randomUUID() }],
    ['wisp_command_id', { wispCommandId: randomUUID() }],
    ['wisp_reported', { wispReported: 'attempt' }],
  ] as Array<[string, Partial<NewActionIntent>]>)('insert with %s → refused', async (_column, patch) => {
    const w = await seedWorld();
    await expectRefused(() => seedIntent(w, patch), NO_LIFECYCLE);
  });

  it('a non-Wisp row carrying any of them is refused by the origin CHECK', async () => {
    const w = await seedWorld();
    for (const patch of [
      { wispUnattendedReason: 'authorized' },
      { wispDecisionPromotionId: randomUUID() },
      { wispCommandId: randomUUID() },
      { wispReported: 'final' },
    ] as Array<Partial<NewActionIntent>>) {
      await expectCheck(
        () =>
          seedIntent(w, {
            triggerKind: null,
            assessmentAutonomy: null,
            assessmentAutonomyReason: null,
            wispOpKey: null,
            wispEffectKey: null,
            idempotencyKey: `idem-${randomUUID()}`,
            ...patch,
          }),
        'action_intents_wisp_unattended_origin_chk',
      );
    }
  });
});

describe('wisp_unattended_reason', () => {
  it('a refusal (person:) from system scope → accepted; the row stays with the person', async () => {
    const w = await seedWorld();
    const id = await seedIntent(w);
    expect(
      await asSystem(() =>
        runSql(sql`UPDATE action_intents SET wisp_unattended_reason = 'person:history:pending'
                    WHERE id = ${id} AND status = 'pending_approval' AND wisp_unattended_reason IS NULL`),
      ),
    ).toBe(1);
    expect(await readRow(id)).toMatchObject({ status: 'pending_approval', wisp_unattended_reason: 'person:history:pending', decided_via: null });
  });

  it('a sample (sample:) from system scope → accepted', async () => {
    const w = await seedWorld();
    const id = await seedIntent(w, { assessmentAutonomy: 'ask', assessmentAutonomyReason: 'grant_live:ask' });
    expect(await asSystem(() => runSql(sql`UPDATE action_intents SET wisp_unattended_reason = 'sample:level:recorded' WHERE id = ${id}`))).toBe(1);
    expect((await readRow(id))?.wisp_unattended_reason).toBe('sample:level:recorded');
  });

  it('from org scope → refused', async () => {
    const w = await seedWorld();
    const id = await seedIntent(w);
    await expectRefused(
      () => asPerson(w, () => runSql(sql`UPDATE action_intents SET wisp_unattended_reason = 'person:blocked' WHERE id = ${id}`)),
      UNATTENDED_WRITER,
    );
    expect((await readRow(id))?.wisp_unattended_reason).toBeNull();
  });

  it('twice → refused; and it cannot be cleared', async () => {
    const w = await seedWorld();
    const id = await seedIntent(w);
    expect(await asSystem(() => runSql(sql`UPDATE action_intents SET wisp_unattended_reason = 'person:blocked' WHERE id = ${id}`))).toBe(1);
    await expectRefused(
      () => asSystem(() => runSql(sql`UPDATE action_intents SET wisp_unattended_reason = 'person:cap:day' WHERE id = ${id}`)),
      WRITE_ONCE,
    );
    await expectRefused(
      () => asSystem(() => runSql(sql`UPDATE action_intents SET wisp_unattended_reason = NULL WHERE id = ${id}`)),
      WRITE_ONCE,
    );
    const { id: authorized } = await seedAuthorized(w);
    await expectRefused(
      () => asSystem(() => runSql(sql`UPDATE action_intents SET wisp_unattended_reason = NULL WHERE id = ${authorized}`)),
      WRITE_ONCE,
    );
    expect((await readRow(id))?.wisp_unattended_reason).toBe('person:blocked');
  });

  it('after a person decided (status no longer pending_approval) → refused', async () => {
    const w = await seedWorld();
    const id = await seedIntent(w);
    expect(
      await asPerson(w, () =>
        runSql(sql`UPDATE action_intents SET status = 'approved', decided_via = 'session', decided_assurance_level = 2,
                          decided_by_user_id = ${w.userId}, decided_at = now()
                    WHERE id = ${id}`),
      ),
    ).toBe(1);
    await expectRefused(
      () => asSystem(() => runSql(sql`UPDATE action_intents SET wisp_unattended_reason = 'person:blocked' WHERE id = ${id}`)),
      REASON_STATUS,
    );
    // D4's statement matches nothing once a person won; without its WHERE guard the trigger refuses it.
    expect(await asSystem(() => runSql(authorizeSql(id, randomUUID())))).toBe(0);
    await expectRefused(
      () =>
        asSystem(() =>
          runSql(sql`UPDATE action_intents
                        SET decided_via = 'policy', decided_assurance_level = NULL,
                            wisp_unattended_reason = 'authorized', wisp_decision_promotion_id = ${randomUUID()}
                      WHERE id = ${id}`),
        ),
      REASON_STATUS,
    );
    expect((await readRow(id))?.wisp_unattended_reason).toBeNull();
  });

  it('authorized without the move to approved, without policy, or without a promotion → refused', async () => {
    const w = await seedWorld();
    const id = await seedIntent(w);
    const promotionId = randomUUID();
    await expectRefused(
      () =>
        asSystem(() =>
          runSql(sql`UPDATE action_intents
                        SET wisp_unattended_reason = 'authorized', wisp_decision_promotion_id = ${promotionId}
                      WHERE id = ${id}`),
        ),
      AUTHORIZED_SHAPE,
    );
    await expectRefused(
      () =>
        asSystem(() =>
          runSql(sql`UPDATE action_intents
                        SET status = 'approved', decided_via = 'session', decided_assurance_level = 2,
                            wisp_unattended_reason = 'authorized', wisp_decision_promotion_id = ${promotionId}
                      WHERE id = ${id}`),
        ),
      AUTHORIZED_SHAPE,
    );
    await expectRefused(
      () =>
        asSystem(() =>
          runSql(sql`UPDATE action_intents
                        SET status = 'approved', decided_via = 'policy', wisp_unattended_reason = 'authorized'
                      WHERE id = ${id}`),
        ),
      AUTHORIZED_SHAPE,
    );
    // A policy decision is never attributed to a person, and is recorded as one.
    await expectRefused(
      () =>
        asSystem(() =>
          runSql(sql`UPDATE action_intents
                        SET status = 'approved', policy_decision_state = 'authorized', decided_via = 'policy',
                            decided_by_user_id = ${w.userId},
                            wisp_unattended_reason = 'authorized', wisp_decision_promotion_id = ${promotionId}
                      WHERE id = ${id}`),
        ),
      AUTHORIZED_SHAPE,
    );
    await expectRefused(
      () =>
        asSystem(() =>
          runSql(sql`UPDATE action_intents
                        SET status = 'approved', decided_via = 'policy',
                            wisp_unattended_reason = 'authorized', wisp_decision_promotion_id = ${promotionId}
                      WHERE id = ${id}`),
        ),
      AUTHORIZED_SHAPE,
    );
    expect(await readRow(id)).toMatchObject({ status: 'pending_approval', wisp_unattended_reason: null });
  });

  it('authorized, approved by policy, with its promotion → accepted', async () => {
    const w = await seedWorld();
    const { id, promotionId } = await seedAuthorized(w);
    expect(await readRow(id)).toMatchObject({
      status: 'approved',
      decided_via: 'policy',
      wisp_unattended_reason: 'authorized',
      wisp_decision_promotion_id: promotionId,
    });
  });

  it('a refusal or sample that also moves the status → refused', async () => {
    const w = await seedWorld();
    const id = await seedIntent(w);
    await expectRefused(
      () =>
        asSystem(() =>
          runSql(sql`UPDATE action_intents SET status = 'approved', decided_via = 'policy', wisp_unattended_reason = 'person:blocked' WHERE id = ${id}`),
        ),
      REFUSAL_KEEPS_STATUS,
    );
    await expectRefused(
      () => asSystem(() => runSql(sql`UPDATE action_intents SET status = 'cancelled', wisp_unattended_reason = 'sample:cap:day' WHERE id = ${id}`)),
      REFUSAL_KEEPS_STATUS,
    );
  });

  it('the value CHECK refuses an unknown form, an empty reason and one over 200 characters', async () => {
    const w = await seedWorld();
    const id = await seedIntent(w);
    for (const bad of ['approved', 'person:', 'sample:', `person:${'x'.repeat(194)}`]) {
      await expectCheck(
        () => asSystem(() => runSql(sql`UPDATE action_intents SET wisp_unattended_reason = ${bad} WHERE id = ${id}`)),
        'action_intents_wisp_unattended_reason_chk',
      );
    }
    // Exactly 200 is accepted.
    expect(await asSystem(() => runSql(sql`UPDATE action_intents SET wisp_unattended_reason = ${`person:${'x'.repeat(193)}`} WHERE id = ${id}`))).toBe(1);
  });
});

describe('wisp_decision_promotion_id', () => {
  it('without the authorization → refused; with a refusal → refused', async () => {
    const w = await seedWorld();
    const id = await seedIntent(w);
    await expectRefused(
      () => asSystem(() => runSql(sql`UPDATE action_intents SET wisp_decision_promotion_id = ${randomUUID()} WHERE id = ${id}`)),
      PROMOTION_WITH_AUTH,
    );
    await expectRefused(
      () =>
        asSystem(() =>
          runSql(sql`UPDATE action_intents
                        SET wisp_unattended_reason = 'person:blocked', wisp_decision_promotion_id = ${randomUUID()}
                      WHERE id = ${id}`),
        ),
      PROMOTION_WITH_AUTH,
    );
    expect(await readRow(id)).toMatchObject({ wisp_unattended_reason: null, wisp_decision_promotion_id: null });
  });

  it('after the authorization → write-once (no change, no clearing)', async () => {
    const w = await seedWorld();
    const { id, promotionId } = await seedAuthorized(w);
    await expectRefused(
      () => asSystem(() => runSql(sql`UPDATE action_intents SET wisp_decision_promotion_id = ${randomUUID()} WHERE id = ${id}`)),
      WRITE_ONCE,
    );
    await expectRefused(
      () => asSystem(() => runSql(sql`UPDATE action_intents SET wisp_decision_promotion_id = NULL WHERE id = ${id}`)),
      WRITE_ONCE,
    );
    expect((await readRow(id))?.wisp_decision_promotion_id).toBe(promotionId);
  });
});

describe('wisp_command_id', () => {
  it('bound as a policy-authorized attempt is claimed → accepted, then write-once', async () => {
    const w = await seedWorld();
    const { id, commandId } = await seedClaimed(w);
    expect(await readRow(id)).toMatchObject({ status: 'executing', wisp_command_id: commandId });
    await expectRefused(
      () => asSystem(() => runSql(sql`UPDATE action_intents SET wisp_command_id = ${randomUUID()} WHERE id = ${id}`)),
      WRITE_ONCE,
    );
    await expectRefused(
      () => asSystem(() => runSql(sql`UPDATE action_intents SET wisp_command_id = NULL WHERE id = ${id}`)),
      WRITE_ONCE,
    );
  });

  it('from org scope → refused', async () => {
    const w = await seedWorld();
    const { id } = await seedAuthorized(w);
    // Move to executing in system scope without a command, then try to bind one from a session.
    expect(await asSystem(() => runSql(sql`UPDATE action_intents SET status = 'executing', execution_started_at = now() WHERE id = ${id}`))).toBe(1);
    await expectRefused(
      () => asPerson(w, () => runSql(sql`UPDATE action_intents SET wisp_command_id = ${randomUUID()} WHERE id = ${id}`)),
      UNATTENDED_WRITER,
    );
    expect((await readRow(id))?.wisp_command_id).toBeNull();
  });

  it('outside the approved → executing transition → refused', async () => {
    const w = await seedWorld();
    // Still approved (no status change).
    const { id: approved } = await seedAuthorized(w);
    await expectRefused(
      () => asSystem(() => runSql(sql`UPDATE action_intents SET wisp_command_id = ${randomUUID()} WHERE id = ${approved}`)),
      COMMAND_BINDING,
    );
    // Already executing.
    const { id: executing } = await seedAuthorized(w);
    expect(await asSystem(() => runSql(sql`UPDATE action_intents SET status = 'executing', execution_started_at = now() WHERE id = ${executing}`))).toBe(1);
    await expectRefused(
      () => asSystem(() => runSql(sql`UPDATE action_intents SET wisp_command_id = ${randomUUID()} WHERE id = ${executing}`)),
      COMMAND_BINDING,
    );
    // approved → cancelled (a withdrawal) is not a claim.
    const { id: withdrawn } = await seedAuthorized(w);
    await expectRefused(
      () =>
        asSystem(() =>
          runSql(sql`UPDATE action_intents SET status = 'cancelled', error_code = 'wisp_withdrawn:other', wisp_command_id = ${randomUUID()} WHERE id = ${withdrawn}`),
        ),
      COMMAND_BINDING,
    );
  });

  it('on an attempt a person approved → refused (the claim itself still works without a command)', async () => {
    const w = await seedWorld();
    const id = await seedIntent(w);
    expect(
      await asPerson(w, () =>
        runSql(sql`UPDATE action_intents SET status = 'approved', decided_via = 'session', decided_assurance_level = 2,
                          decided_by_user_id = ${w.userId}, decided_at = now()
                    WHERE id = ${id}`),
      ),
    ).toBe(1);
    await expectRefused(() => asSystem(() => runSql(claimSql(id, randomUUID()))), COMMAND_BINDING);
    expect(await asSystem(() => runSql(sql`UPDATE action_intents SET status = 'executing', execution_started_at = now() WHERE id = ${id}`))).toBe(1);
    expect((await readRow(id))?.wisp_command_id).toBeNull();
  });
});

describe('wisp_reported', () => {
  it('NULL → attempt → final in system scope, on a terminal row → accepted', async () => {
    const w = await seedWorld();
    const { id } = await seedClaimed(w);
    expect(await asSystem(() => runSql(sql`UPDATE action_intents SET wisp_reported = 'attempt' WHERE id = ${id}`))).toBe(1);
    await endAttempt(id, 'dispatched', 'completed');
    expect(await asSystem(() => runSql(sql`UPDATE action_intents SET wisp_reported = 'final' WHERE id = ${id}`))).toBe(1);
    expect(await readRow(id)).toMatchObject({ status: 'completed', wisp_reported: 'final' });
  });

  it('NULL → final on a withdrawn (cancelled) row → accepted', async () => {
    const w = await seedWorld();
    const { id } = await seedAuthorized(w);
    expect(await asSystem(() => runSql(sql`UPDATE action_intents SET status = 'cancelled', error_code = 'wisp_withdrawn:other' WHERE id = ${id}`))).toBe(1);
    expect(await asSystem(() => runSql(sql`UPDATE action_intents SET wisp_reported = 'final' WHERE id = ${id}`))).toBe(1);
    expect(await readRow(id)).toMatchObject({ status: 'cancelled', wisp_reported: 'final' });
  });

  it('backwards or cleared → refused', async () => {
    const w = await seedWorld();
    const { id: attempt } = await seedClaimed(w);
    expect(await asSystem(() => runSql(sql`UPDATE action_intents SET wisp_reported = 'attempt' WHERE id = ${attempt}`))).toBe(1);
    await expectRefused(
      () => asSystem(() => runSql(sql`UPDATE action_intents SET wisp_reported = NULL WHERE id = ${attempt}`)),
      REPORT_FORWARD,
    );
    const { id: final } = await seedClaimed(w);
    expect(await asSystem(() => runSql(sql`UPDATE action_intents SET wisp_reported = 'final' WHERE id = ${final}`))).toBe(1);
    await expectRefused(
      () => asSystem(() => runSql(sql`UPDATE action_intents SET wisp_reported = 'attempt' WHERE id = ${final}`)),
      REPORT_FORWARD,
    );
    await expectRefused(
      () => asSystem(() => runSql(sql`UPDATE action_intents SET wisp_reported = NULL WHERE id = ${final}`)),
      REPORT_FORWARD,
    );
    await expectRefused(
      () => asSystem(() => runSql(sql`UPDATE action_intents SET wisp_reported = 'started' WHERE id = ${attempt}`)),
      REPORT_FORWARD,
    );
    expect((await readRow(final))?.wisp_reported).toBe('final');
  });

  it('from org scope → refused', async () => {
    const w = await seedWorld();
    const { id } = await seedClaimed(w);
    await expectRefused(
      () => asPerson(w, () => runSql(sql`UPDATE action_intents SET wisp_reported = 'attempt' WHERE id = ${id}`)),
      UNATTENDED_WRITER,
    );
    expect((await readRow(id))?.wisp_reported).toBeNull();
  });
});

describe('acknowledging an unconfirmed attempt', () => {
  it('a policy-authorized attempt that ended indeterminate → the signed-in person may acknowledge it', async () => {
    const w = await seedWorld();
    const { id } = await seedClaimed(w);
    await endAttempt(id, 'indeterminate');
    expect(
      await asPerson(w, () =>
        runSql(sql`UPDATE action_intents SET wisp_ack_by_user_id = ${w.userId}, wisp_ack_reason = 'checked the service by hand' WHERE id = ${id}`),
      ),
    ).toBe(1);
    const row = await readRow(id);
    expect(row).toMatchObject({ status: 'failed', wisp_dispatch: 'indeterminate', decided_via: 'policy' });
    expect(row?.wisp_ack_at).not.toBeNull();
  });

  it('a person-approved attempt that ended indeterminate → refused (unconfirmed never suspends it)', async () => {
    const w = await seedWorld();
    const id = await seedIntent(w);
    expect(
      await asPerson(w, () =>
        runSql(sql`UPDATE action_intents SET status = 'approved', decided_via = 'session', decided_assurance_level = 2,
                          decided_by_user_id = ${w.userId}, decided_at = now()
                    WHERE id = ${id}`),
      ),
    ).toBe(1);
    expect(await asSystem(() => runSql(sql`UPDATE action_intents SET status = 'executing', execution_started_at = now() WHERE id = ${id}`))).toBe(1);
    await endAttempt(id, 'indeterminate');
    await expectRefused(
      () => asPerson(w, () => runSql(sql`UPDATE action_intents SET wisp_ack_by_user_id = ${w.userId}, wisp_ack_reason = 'seen' WHERE id = ${id}`)),
      ACK_ADVERSE,
    );
    expect((await readRow(id))?.wisp_ack_at).toBeNull();
  });

  it('a policy-authorized attempt known not to have been sent → refused', async () => {
    const w = await seedWorld();
    const { id } = await seedClaimed(w);
    await endAttempt(id, 'not_dispatched');
    await expectRefused(
      () => asPerson(w, () => runSql(sql`UPDATE action_intents SET wisp_ack_by_user_id = ${w.userId}, wisp_ack_reason = 'seen' WHERE id = ${id}`)),
      ACK_ADVERSE,
    );
  });
});

// ---------------------------------------------------------------------------
// wisp_operation_promotions: late_failure
// ---------------------------------------------------------------------------

async function seedPromotion(w: World): Promise<{ id: string; approverId: string }> {
  const approver = await createUser({ partnerId: w.partnerId, orgId: w.orgId, email: `wisp-unattended-${randomUUID()}@example.com` });
  const rows = (await asSystem(() =>
    db.execute(sql`
      INSERT INTO wisp_operation_promotions
        (org_id, agent_id, op_key, promoting_intent_id, requested_by_user_id, approved_by_user_id, promoted_at)
      VALUES (${w.orgId}, ${w.agentId}, ${OP_KEY}, ${randomUUID()}, ${w.userId}, ${approver.id}, clock_timestamp())
      RETURNING id`),
  )) as unknown as Array<{ id: string }>;
  return { id: rows[0]!.id, approverId: approver.id };
}

const LATE_REASON = 'A restart Wisp could not confirm later turned out to have failed.';

function lateFailureSql(id: string, byUserId: string | null = null): SQL {
  return sql`
    UPDATE wisp_operation_promotions
       SET revoked_at = clock_timestamp(), revoked_via = 'late_failure',
           revoked_by_user_id = ${byUserId}, revoked_reason = ${LATE_REASON}
     WHERE id = ${id}`;
}

async function readPromotion(id: string) {
  const rows = (await getTestDb().execute(
    sql`SELECT revoked_at::text AS revoked_at, revoked_via, revoked_by_user_id, revoked_reason
          FROM wisp_operation_promotions WHERE id = ${id}`,
  )) as unknown as Array<{ revoked_at: string | null; revoked_via: string | null; revoked_by_user_id: string | null; revoked_reason: string | null }>;
  return rows[0];
}

describe('a late failure revokes a promotion', () => {
  it('in system scope, with no person → accepted', async () => {
    const w = await seedWorld();
    const { id } = await seedPromotion(w);
    expect(await asSystem(() => runSql(lateFailureSql(id)))).toBe(1);
    const row = await readPromotion(id);
    expect(row).toMatchObject({ revoked_via: 'late_failure', revoked_by_user_id: null, revoked_reason: LATE_REASON });
    expect(row?.revoked_at).not.toBeNull();
  });

  it('from a session (request scope) → refused', async () => {
    const w = await seedWorld();
    const { id } = await seedPromotion(w);
    await expectRefused(() => asPerson(w, () => runSql(lateFailureSql(id))), PROMO_OPERATOR_REVOKE);
    await expectRefused(() => asPerson(w, () => runSql(lateFailureSql(id, w.userId))), PROMO_OPERATOR_REVOKE);
    expect((await readPromotion(id))?.revoked_at).toBeNull();
  });

  it('naming a person, even in system scope → refused', async () => {
    const w = await seedWorld();
    const { id } = await seedPromotion(w);
    await expectRefused(() => asSystem(() => runSql(lateFailureSql(id, w.userId))), PROMO_LATE_FAILURE);
    expect((await readPromotion(id))?.revoked_at).toBeNull();
  });

  it('of an already revoked promotion → refused', async () => {
    const w = await seedWorld();
    const { id } = await seedPromotion(w);
    expect(await asSystem(() => runSql(lateFailureSql(id)))).toBe(1);
    await expectRefused(() => asSystem(() => runSql(lateFailureSql(id))), PROMO_REVOKE_ONCE);
  });

  it('the shape CHECK refuses a late failure that names a person (the guard aside)', async () => {
    // Owner connection: the table owner is subject to FORCE RLS but triggers still fire, so
    // disable only the guard for this statement to reach the CHECK directly.
    const w = await seedWorld();
    const { id } = await seedPromotion(w);
    await expectCheck(
      () =>
        getTestDb().transaction(async (tx) => {
          await tx.execute(sql`SELECT set_config('breeze.scope', 'system', true)`);
          await tx.execute(sql`ALTER TABLE wisp_operation_promotions DISABLE TRIGGER wisp_operation_promotions_guard`);
          await tx.execute(lateFailureSql(id, w.userId));
        }),
      'wisp_operation_promotions_revoke_shape_chk',
    );
    expect((await readPromotion(id))?.revoked_at).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// wisp_thread_posts: action_report
// ---------------------------------------------------------------------------

describe('the action_report thread post kind', () => {
  it('is insertable', async () => {
    const w = await seedWorld();
    const postId = await asSystem(async () => {
      const [grant] = await db
        .insert(wispGrants)
        .values({ partnerId: w.partnerId, orgId: null, grantorUserId: w.userId, status: 'active', expiresAt: new Date(Date.now() + 86_400_000) })
        .returning({ id: wispGrants.id });
      const [revision] = await db
        .insert(wispGrantRevisions)
        .values({
          grantId: grant!.id,
          partnerId: w.partnerId,
          revision: 1,
          ceilingSnapshot: { version: 1, permissionKeys: ['ai_sessions:use'], orgIds: [w.orgId], siteIds: null, toolAllowlist: null, deniedTools: [] },
          factorProof: { method: 'step_up', verifiedAt: new Date().toISOString() },
        })
        .returning({ id: wispGrantRevisions.id });
      await db.update(wispGrants).set({ currentRevisionId: revision!.id }).where(eq(wispGrants.id, grant!.id));
      const [thread] = await db.insert(wispThreads).values({ grantId: grant!.id, partnerId: w.partnerId }).returning({ id: wispThreads.id });
      const [post] = await db
        .insert(wispThreadPosts)
        .values({
          threadId: thread!.id,
          partnerId: w.partnerId,
          grantId: grant!.id,
          orgId: w.orgId,
          kind: 'action_report' as never,
          title: 'Wisp restarted a service',
          body: 'Checking that it stays running.',
          link: `/ai/wisp/thread/${thread!.id}`,
          dedupeKey: `wisp.action_report:${randomUUID()}:attempt`,
        })
        .returning({ id: wispThreadPosts.id });
      return post!.id;
    });
    const rows = (await getTestDb().execute(sql`SELECT kind FROM wisp_thread_posts WHERE id = ${postId}`)) as unknown as Array<{ kind: string }>;
    expect(rows[0]?.kind).toBe('action_report');
  });
});

// ---------------------------------------------------------------------------
// The constraints, and re-running the five files
// ---------------------------------------------------------------------------

interface ConstraintState {
  conname: string;
  convalidated: boolean;
  def: string;
}

async function constraintStates(): Promise<ConstraintState[]> {
  return (await getTestDb().execute(sql`
    SELECT conname, convalidated, pg_get_constraintdef(oid) AS def
      FROM pg_constraint
     WHERE contype = 'c'
       AND ((conrelid = 'public.action_intents'::regclass AND conname LIKE 'action_intents_wisp\\_unattended\\_%')
            OR (conrelid = 'public.wisp_thread_posts'::regclass AND conname = 'wisp_thread_posts_kind_chk')
            OR (conrelid = 'public.wisp_operation_promotions'::regclass
                AND conname IN ('wisp_operation_promotions_revoked_via_chk', 'wisp_operation_promotions_revoke_shape_chk')))
     ORDER BY conname`)) as unknown as ConstraintState[];
}

const EXPECTED_CONSTRAINTS = [
  ...UNATTENDED_CHECKS,
  'wisp_operation_promotions_revoke_shape_chk',
  'wisp_operation_promotions_revoked_via_chk',
  'wisp_thread_posts_kind_chk',
].sort();

async function expectAllValidated(after: string): Promise<void> {
  const states = await constraintStates();
  expect(states.map((s) => s.conname), after).toEqual(EXPECTED_CONSTRAINTS);
  for (const s of states) expect(s.convalidated, `${s.conname} validated ${after}`).toBe(true);
  expect(states.find((s) => s.conname === 'wisp_thread_posts_kind_chk')!.def).toContain("'action_report'");
  expect(states.find((s) => s.conname === 'wisp_operation_promotions_revoked_via_chk')!.def).toContain("'late_failure'");
}

/** Runs one file raw, as a manual re-run would: nothing re-validates after it. */
async function runFileRaw(fileName: string): Promise<void> {
  const content = await readFile(new URL(`../../../migrations/${fileName}`, import.meta.url), 'utf8');
  await getTestDb().execute(sql.raw(content));
}

describe('the migrations', () => {
  it('every new constraint is present and validated after migrating', async () => {
    await expectAllValidated('after migrate');
  });

  it('each of the five files re-runs without un-validating anything, and the guards stay in force', async () => {
    const w = await seedWorld();
    const { id } = await seedClaimed(w);

    for (const file of [UNATTENDED, UNATTENDED_VALIDATE, POST_KIND, POST_KIND_VALIDATE, LATE_FAILURE]) {
      // Raw first: a replay alone must leave every constraint validated (no
      // follower re-validates it here). Then through replayMigration, so any
      // later definer is restored for the rest of this process.
      await runFileRaw(file);
      await expectAllValidated(`after re-running ${file}`);
      await replayMigration(file);
      await expectAllValidated(`after replayMigration(${file})`);
    }

    await expectRefused(
      () => asSystem(() => runSql(sql`UPDATE action_intents SET wisp_command_id = ${randomUUID()} WHERE id = ${id}`)),
      WRITE_ONCE,
    );
    const { id: promotionId } = await seedPromotion(w);
    await expectRefused(() => asPerson(w, () => runSql(lateFailureSql(promotionId))), PROMO_OPERATOR_REVOKE);
  });

  it('the report reconciler has its own valid partial index, keyed on its ORDER BY expression', async () => {
    const rows = await getTestDb().execute(sql`
      SELECT i.indisvalid AS valid, pg_get_indexdef(i.indexrelid) AS def
        FROM pg_index i
        JOIN pg_class c ON c.oid = i.indexrelid
       WHERE i.indrelid = 'public.action_intents'::regclass
         AND c.relname = 'action_intents_wisp_report_owed_idx'`);
    const list = rows as unknown as Array<{ valid: boolean; def: string }>;
    expect(list).toHaveLength(1);
    expect(list[0]!.valid).toBe(true);
    const def = list[0]!.def.replace(/\s+/g, ' ');
    expect(def).toMatch(/btree \(COALESCE\(status_changed_at, created_at\), id\)/);
    expect(def).toMatch(/trigger_kind = 'wisp_assessment'/);
    expect(def).toMatch(/decided_via = 'policy'/);
    expect(def).toMatch(/wisp_unattended_reason = 'authorized'/);
  });

  it('the Drizzle schema maps the four columns', async () => {
    const w = await seedWorld();
    const { id } = await seedClaimed(w);
    const [row] = await getTestDb()
      .select({
        wispUnattendedReason: actionIntents.wispUnattendedReason,
        wispDecisionPromotionId: actionIntents.wispDecisionPromotionId,
        wispCommandId: actionIntents.wispCommandId,
        wispReported: actionIntents.wispReported,
      })
      .from(actionIntents)
      .where(eq(actionIntents.id, id));
    expect(row).toMatchObject({ wispUnattendedReason: 'authorized', wispReported: null });
    expect(row?.wispDecisionPromotionId).toEqual(expect.any(String));
    expect(row?.wispCommandId).toEqual(expect.any(String));
  });
});
