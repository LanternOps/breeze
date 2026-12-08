/**
 * #12956 W02 Task 2 (R8) — the Wisp lifecycle on `action_intents`, on a live
 * database (migrations 2027-02-02-130000/-130100/-130200).
 *
 * A Wisp attempt's row carries two immutable identity columns and six
 * write-once lifecycle columns. `action_intents_wisp_lifecycle_guard()`
 * (BEFORE INSERT OR UPDATE) lets each lifecycle group be written once, only
 * by its own writer, only at the moment that defines it:
 *   - the disposition, by system scope, as the row leaves `executing`;
 *   - the verdict, by system scope, on a completed row whose fix watch holds
 *     the matching state, timed by the database;
 *   - the acknowledgement, by the signed-in person (never system scope), on an
 *     adverse attempt, timed by the database;
 * and keeps `executed_at` / `execution_started_at` on a terminal Wisp row.
 * `action_intents_wisp_attempt_no_delete()` (BEFORE DELETE) lets only system
 * scope (tenant erasure) delete a Wisp row that may have run or an
 * unacknowledged adverse attempt.
 *
 * Writers run as `breeze_app` through the real context helpers: system scope
 * via `withSystemDbAccessContext`, a person via `withDbAccessContext` with an
 * org scope and the person's user id (which is what
 * `breeze_current_user_id()` reads). Every refusal is asserted OUTSIDE the
 * context helper (a refused statement aborts its transaction) and pinned to
 * its SQLSTATE and message, so a CHECK, an RLS miss or a fixture error cannot
 * pass as the guard; each accepted write is read back.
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
import { actionIntents, aiAgentFixWatches, aiAgentRuns, aiAgents } from '../../db/schema';
import type { NewActionIntent } from '../../db/schema/actionIntents';
import type { AiAgentFixWatchState } from '../../db/schema/aiAgentFixWatches';
import { splitSqlStatements } from '../../db/autoMigrate';
import { createDevice, createOrganization, createPartner, createSite, createUser } from './db-utils';
import { replayMigration } from './replayMigration';
import { cascadeDeleteOrg } from '../../services/tenantCascade';

const LIFECYCLE = '2027-02-02-130000-action-intents-wisp-lifecycle.sql';
const VALIDATE = '2027-02-02-130100-validate-action-intents-wisp-lifecycle-checks.sql';
const INDEXES = '2027-02-02-130200-action-intents-wisp-idx.sql';
const CHECKS = [
  'action_intents_wisp_columns_origin_chk',
  'action_intents_wisp_op_key_chk',
  'action_intents_wisp_effect_key_chk',
  'action_intents_wisp_dispatch_chk',
  'action_intents_wisp_verification_chk',
  'action_intents_wisp_ack_shape_chk',
  'action_intents_wisp_ack_adverse_chk',
] as const;
const OP_KEY = 'manage_services:restart';
const EFFECT_KEY = `sha256:${'a'.repeat(64)}`;
const LONG_AGO = '2000-01-01T00:00:00Z';

const NO_LIFECYCLE = /action_intents: a new wisp row has no lifecycle yet/;
const WRITE_ONCE = /action_intents: wisp lifecycle is write-once/;
const DISPOSITION_WRITER = /action_intents: a wisp disposition is written by system scope as the attempt leaves executing/;
const VERDICT_SCOPE = /action_intents: a wisp verdict is written by system scope/;
const VERDICT_WATCH = /action_intents: a wisp verdict must match the attempt's fix watch/;
const ACK_WRITER = /action_intents: a wisp acknowledgement is written by the signed-in person/;
const ACK_ADVERSE = /action_intents: only an adverse wisp attempt is acknowledged/;
const EXECUTION_TIMES = /action_intents: a terminal wisp attempt keeps its execution times/;
const RUN_BY_SYSTEM = /action_intents: only system scope runs, ends or re-times a wisp attempt/;
const NO_DELETE = /action_intents: a wisp attempt that may have run is deleted only with its tenant/;

interface World {
  orgId: string;
  partnerId: string;
  userId: string;
  otherUserId: string;
  agentId: string;
  deviceId: string;
}

interface Seeded {
  id: string;
  runId: string;
}

async function seedWorld(): Promise<World> {
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const user = await createUser({ partnerId: partner.id, orgId: org.id, email: `wisp-life-${randomUUID()}@example.com` });
  const other = await createUser({ partnerId: partner.id, orgId: org.id, email: `wisp-life-${randomUUID()}@example.com` });
  const site = await createSite({ orgId: org.id });
  const device = await createDevice({ orgId: org.id, siteId: site.id });
  const [agent] = await withSystemDbAccessContext(() =>
    db
      .insert(aiAgents)
      .values({ orgId: org.id, partnerId: null, kind: 'triage', name: 'Wisp lifecycle', createdBy: user.id })
      .returning({ id: aiAgents.id }),
  );
  return {
    orgId: org.id,
    partnerId: partner.id,
    userId: user.id,
    otherUserId: other.id,
    agentId: agent!.id,
    deviceId: device.id,
  };
}

/** One agent run and one intent row under it, inserted in system scope (a Wisp row unless `over` says otherwise). */
async function seedIntent(w: World, over: Partial<NewActionIntent> = {}): Promise<Seeded> {
  return withSystemDbAccessContext(async () => {
    const [run] = await db
      .insert(aiAgentRuns)
      .values({
        agentId: w.agentId,
        orgId: w.orgId,
        triggerKind: 'alert',
        dedupeKey: `wisp-lifecycle-${randomUUID()}`,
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
      reason: 'Wisp lifecycle fixture',
      riskTier: 3,
      idempotencyKey: `wisp-proposal:${run!.id}:0`,
      correlationId: randomUUID(),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      scopeKind: 'device',
      scopeDeviceId: w.deviceId,
      decidedByUserId: w.userId,
      triggerKind: 'wisp_assessment',
      assessmentAutonomy: 'ask',
      assessmentAutonomyReason: 'grant_live:ask',
      wispOpKey: OP_KEY,
      wispEffectKey: EFFECT_KEY,
      status: 'pending_approval',
      ...over,
    };
    const [row] = await db.insert(actionIntents).values(values).returning({ id: actionIntents.id });
    return { id: row!.id, runId: run!.id };
  });
}

/** A claimed Wisp attempt (`executing`, claim time set). */
function seedExecuting(w: World, over: Partial<NewActionIntent> = {}): Promise<Seeded> {
  return seedIntent(w, { status: 'executing', executionStartedAt: new Date(Date.now() - 60_000), ...over });
}

/** A claimed attempt taken out of `executing` the way the release worker does: system scope, one statement. */
async function seedTerminal(
  w: World,
  to: 'completed' | 'failed',
  dispatch: 'not_dispatched' | 'dispatched' | 'indeterminate',
  over: Partial<NewActionIntent> = {},
): Promise<Seeded> {
  const seeded = await seedExecuting(w, over);
  const n = await asSystem(() =>
    runSql(sql`UPDATE action_intents
                SET status = ${to}, executed_at = now(), wisp_dispatch = ${dispatch},
                    error_code = ${to === 'failed' ? 'tool_returned_error' : null}
              WHERE id = ${seeded.id}`),
  );
  expect(n).toBe(1);
  return seeded;
}

async function seedWatch(w: World, s: Seeded, state: AiAgentFixWatchState): Promise<string> {
  const [watch] = await withSystemDbAccessContext(() =>
    db
      .insert(aiAgentFixWatches)
      .values({
        orgId: w.orgId,
        partnerId: w.partnerId,
        agentId: w.agentId,
        runId: s.runId,
        deviceId: w.deviceId,
        state,
        sourceKind: 'intent',
        intentId: s.id,
        opKeys: [OP_KEY],
      })
      .returning({ id: aiAgentFixWatches.id }),
  );
  return watch!.id;
}

/** A completed, dispatched attempt whose watch says `did_not_hold`, with the verdict stamped. */
async function seedDidNotHold(w: World): Promise<Seeded> {
  const s = await seedTerminal(w, 'completed', 'dispatched');
  await seedWatch(w, s, 'recurred');
  expect(await asSystem(() => runSql(sql`UPDATE action_intents SET wisp_verification = 'did_not_hold' WHERE id = ${s.id}`))).toBe(1);
  return s;
}

function asSystem<T>(fn: () => Promise<T>): Promise<T> {
  return withSystemDbAccessContext(fn);
}

/** The signed-in person: org scope, with `breeze.user_id` set (what breeze_current_user_id() reads). */
function asPerson<T>(w: World, userId: string, fn: () => Promise<T>): Promise<T> {
  return withDbAccessContext(
    {
      scope: 'organization',
      orgId: w.orgId,
      accessibleOrgIds: [w.orgId],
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

async function readRow(id: string) {
  const [row] = await getTestDb()
    .select({
      status: actionIntents.status,
      errorCode: actionIntents.errorCode,
      result: actionIntents.result,
      scopeDeviceId: actionIntents.scopeDeviceId,
      decidedByUserId: actionIntents.decidedByUserId,
      executedAt: actionIntents.executedAt,
      executionStartedAt: actionIntents.executionStartedAt,
      wispDispatch: actionIntents.wispDispatch,
      wispVerification: actionIntents.wispVerification,
      wispVerifiedAt: actionIntents.wispVerifiedAt,
      wispAckAt: actionIntents.wispAckAt,
      wispAckByUserId: actionIntents.wispAckByUserId,
      wispAckReason: actionIntents.wispAckReason,
    })
    .from(actionIntents)
    .where(eq(actionIntents.id, id));
  return row;
}

/** Seconds between a stamp and the database's clock now (a JS clock never decides it). */
async function secondsAgo(id: string, column: 'wisp_verified_at' | 'wisp_ack_at'): Promise<number> {
  const [row] = (await getTestDb().execute(
    sql`SELECT extract(epoch from (clock_timestamp() - ${sql.identifier(column)}))::float8 AS age
          FROM action_intents WHERE id = ${id}`,
  )) as unknown as Array<{ age: number }>;
  return Number(row!.age);
}

async function watchCount(intentId: string): Promise<number> {
  const rows = await getTestDb()
    .select({ id: aiAgentFixWatches.id })
    .from(aiAgentFixWatches)
    .where(eq(aiAgentFixWatches.intentId, intentId));
  return rows.length;
}

describe('a new Wisp row has no lifecycle', () => {
  it('insert with a disposition → refused', async () => {
    const w = await seedWorld();
    await expectRefused(
      () => seedIntent(w, { status: 'failed', executedAt: new Date(), wispDispatch: 'dispatched' }),
      NO_LIFECYCLE,
    );
  });

  it('insert with a verdict → refused', async () => {
    const w = await seedWorld();
    // Verdict and its time together, so every CHECK accepts the row and only the guard refuses it.
    await expectRefused(
      () => seedIntent(w, { status: 'completed', wispVerification: 'held', wispVerifiedAt: new Date() }),
      NO_LIFECYCLE,
    );
  });

  it('insert with an acknowledgement → refused', async () => {
    const w = await seedWorld();
    await expectRefused(
      () =>
        seedIntent(w, {
          status: 'failed',
          executedAt: new Date(),
          wispAckAt: new Date(),
          wispAckByUserId: w.userId,
          wispAckReason: 'seen it',
        }),
      NO_LIFECYCLE,
    );
  });

  it('insert with only the identity is accepted, and the identity reads back', async () => {
    const w = await seedWorld();
    const { id } = await seedIntent(w);
    const [row] = await getTestDb()
      .select({ opKey: actionIntents.wispOpKey, effectKey: actionIntents.wispEffectKey })
      .from(actionIntents)
      .where(eq(actionIntents.id, id));
    expect(row).toEqual({ opKey: OP_KEY, effectKey: EFFECT_KEY });
  });
});

describe('the disposition', () => {
  it('disposition from org scope → refused', async () => {
    const w = await seedWorld();
    const { id } = await seedExecuting(w);
    await expectRefused(
      () => asPerson(w, w.userId, () => runSql(sql`UPDATE action_intents SET status = 'failed', wisp_dispatch = 'dispatched' WHERE id = ${id}`)),
      // Ending the attempt from org scope is refused first; the disposition's
      // own scope rule is pinned by the next case.
      RUN_BY_SYSTEM,
    );
    // The disposition's own scope rule, on a row that stays executing.
    await expectRefused(
      () => asPerson(w, w.userId, () => runSql(sql`UPDATE action_intents SET wisp_dispatch = 'dispatched' WHERE id = ${id}`)),
      DISPOSITION_WRITER,
    );
    expect(await readRow(id)).toMatchObject({ status: 'executing', wispDispatch: null });
  });

  it('disposition after the row is terminal → refused', async () => {
    const w = await seedWorld();
    const { id } = await seedExecuting(w);
    expect(await asSystem(() => runSql(sql`UPDATE action_intents SET status = 'failed', error_code = 'execution_lost' WHERE id = ${id}`))).toBe(1);
    await expectRefused(
      () => asSystem(() => runSql(sql`UPDATE action_intents SET wisp_dispatch = 'indeterminate' WHERE id = ${id}`)),
      DISPOSITION_WRITER,
    );
    expect(await readRow(id)).toMatchObject({ status: 'failed', wispDispatch: null });
  });

  it('disposition while the row stays executing → refused', async () => {
    const w = await seedWorld();
    const { id } = await seedExecuting(w);
    await expectRefused(
      () => asSystem(() => runSql(sql`UPDATE action_intents SET wisp_dispatch = 'dispatched' WHERE id = ${id}`)),
      DISPOSITION_WRITER,
    );
  });

  it('disposition with executing → failed in system scope → accepted, then write-once', async () => {
    const w = await seedWorld();
    const { id } = await seedExecuting(w);
    expect(
      await asSystem(() =>
        runSql(sql`UPDATE action_intents SET status = 'failed', error_code = 'tool_returned_error', executed_at = now(), wisp_dispatch = 'dispatched' WHERE id = ${id}`),
      ),
    ).toBe(1);
    expect(await readRow(id)).toMatchObject({ status: 'failed', wispDispatch: 'dispatched' });

    await expectRefused(
      () => asSystem(() => runSql(sql`UPDATE action_intents SET wisp_dispatch = 'indeterminate' WHERE id = ${id}`)),
      WRITE_ONCE,
    );
    await expectRefused(
      () => asSystem(() => runSql(sql`UPDATE action_intents SET wisp_dispatch = NULL WHERE id = ${id}`)),
      WRITE_ONCE,
    );
    expect((await readRow(id))?.wispDispatch).toBe('dispatched');
  });

  it('disposition with executing → completed in system scope → accepted', async () => {
    const w = await seedWorld();
    const { id } = await seedTerminal(w, 'completed', 'indeterminate');
    expect(await readRow(id)).toMatchObject({ status: 'completed', wispDispatch: 'indeterminate' });
  });
});

describe('the verdict', () => {
  it('verdict from org scope → refused', async () => {
    const w = await seedWorld();
    const s = await seedTerminal(w, 'completed', 'dispatched');
    await seedWatch(w, s, 'held_qualified');
    await expectRefused(
      () => asPerson(w, w.userId, () => runSql(sql`UPDATE action_intents SET wisp_verification = 'held' WHERE id = ${s.id}`)),
      VERDICT_SCOPE,
    );
    expect(await readRow(s.id)).toMatchObject({ wispVerification: null, wispVerifiedAt: null });
  });

  it('verdict without a watch → refused', async () => {
    const w = await seedWorld();
    const s = await seedTerminal(w, 'completed', 'dispatched');
    await expectRefused(
      () => asSystem(() => runSql(sql`UPDATE action_intents SET wisp_verification = 'held' WHERE id = ${s.id}`)),
      VERDICT_WATCH,
    );
    expect((await readRow(s.id))?.wispVerification).toBeNull();
  });

  it('verdict held while the watch is recurred → refused', async () => {
    const w = await seedWorld();
    const s = await seedTerminal(w, 'completed', 'dispatched');
    await seedWatch(w, s, 'recurred');
    await expectRefused(
      () => asSystem(() => runSql(sql`UPDATE action_intents SET wisp_verification = 'held' WHERE id = ${s.id}`)),
      VERDICT_WATCH,
    );
  });

  it('verdict while the watch is still watching → refused', async () => {
    const w = await seedWorld();
    const s = await seedTerminal(w, 'completed', 'dispatched');
    await seedWatch(w, s, 'watching');
    await expectRefused(
      () => asSystem(() => runSql(sql`UPDATE action_intents SET wisp_verification = 'unknown' WHERE id = ${s.id}`)),
      VERDICT_WATCH,
    );
  });

  it('verdict on a failed attempt whose watch matches → refused', async () => {
    const w = await seedWorld();
    const s = await seedTerminal(w, 'failed', 'dispatched');
    await seedWatch(w, s, 'held_qualified');
    await expectRefused(
      () => asSystem(() => runSql(sql`UPDATE action_intents SET wisp_verification = 'held' WHERE id = ${s.id}`)),
      VERDICT_WATCH,
    );
  });

  it.each([
    ['held', 'held_qualified'],
    ['did_not_hold', 'recurred'],
    ['unknown', 'inconclusive'],
    ['unknown', 'cancelled'],
  ] as const)('verdict matching the watch (%s ← %s) → accepted, time from the database', async (verdict, state) => {
    const w = await seedWorld();
    const s = await seedTerminal(w, 'completed', 'dispatched');
    await seedWatch(w, s, state);
    // A caller-supplied time is replaced by the database's.
    expect(
      await asSystem(() =>
        runSql(sql`UPDATE action_intents SET wisp_verification = ${verdict}, wisp_verified_at = ${LONG_AGO}::timestamptz WHERE id = ${s.id}`),
      ),
    ).toBe(1);
    const row = await readRow(s.id);
    expect(row?.wispVerification).toBe(verdict);
    expect(row?.wispVerifiedAt).toBeInstanceOf(Date);
    const age = await secondsAgo(s.id, 'wisp_verified_at');
    expect(age).toBeGreaterThanOrEqual(0);
    expect(age).toBeLessThan(60);

    // Write-once: neither the verdict nor its time moves again.
    const other = verdict === 'unknown' ? 'held' : 'unknown';
    await expectRefused(
      () => asSystem(() => runSql(sql`UPDATE action_intents SET wisp_verification = ${other} WHERE id = ${s.id}`)),
      WRITE_ONCE,
    );
    await expectRefused(
      () => asSystem(() => runSql(sql`UPDATE action_intents SET wisp_verification = NULL WHERE id = ${s.id}`)),
      WRITE_ONCE,
    );
    await expectRefused(
      () => asSystem(() => runSql(sql`UPDATE action_intents SET wisp_verified_at = now() WHERE id = ${s.id}`)),
      WRITE_ONCE,
    );
  });
});

describe('the acknowledgement', () => {
  it('acknowledgement in system scope → refused', async () => {
    const w = await seedWorld();
    const { id } = await seedTerminal(w, 'failed', 'dispatched');
    await expectRefused(
      () => asSystem(() => runSql(sql`UPDATE action_intents SET wisp_ack_by_user_id = ${w.userId}, wisp_ack_reason = 'seen' WHERE id = ${id}`)),
      ACK_WRITER,
    );
    expect((await readRow(id))?.wispAckAt).toBeNull();
  });

  it('acknowledgement for another user → refused', async () => {
    const w = await seedWorld();
    const { id } = await seedTerminal(w, 'failed', 'dispatched');
    await expectRefused(
      () =>
        asPerson(w, w.userId, () =>
          runSql(sql`UPDATE action_intents SET wisp_ack_by_user_id = ${w.otherUserId}, wisp_ack_reason = 'seen' WHERE id = ${id}`),
        ),
      ACK_WRITER,
    );
    expect((await readRow(id))?.wispAckAt).toBeNull();
  });

  it('acknowledgement on a non-adverse row → refused (a failure known not to have been sent)', async () => {
    const w = await seedWorld();
    // status 'failed' satisfies the coarse ack CHECK, so only the guard's adverse rule refuses this.
    const { id } = await seedTerminal(w, 'failed', 'not_dispatched');
    await expectRefused(
      () => asPerson(w, w.userId, () => runSql(sql`UPDATE action_intents SET wisp_ack_by_user_id = ${w.userId}, wisp_ack_reason = 'seen' WHERE id = ${id}`)),
      ACK_ADVERSE,
    );
  });

  it('acknowledgement on a non-adverse row → refused (a completed attempt)', async () => {
    const w = await seedWorld();
    const { id } = await seedTerminal(w, 'completed', 'dispatched');
    await expectRefused(
      () => asPerson(w, w.userId, () => runSql(sql`UPDATE action_intents SET wisp_ack_by_user_id = ${w.userId}, wisp_ack_reason = 'seen' WHERE id = ${id}`)),
      ACK_ADVERSE,
    );
  });

  it('acknowledgement by the session user → accepted, time from the database, then write-once', async () => {
    const w = await seedWorld();
    const { id } = await seedTerminal(w, 'failed', 'dispatched');
    expect(
      await asPerson(w, w.userId, () =>
        runSql(sql`UPDATE action_intents
                    SET wisp_ack_by_user_id = ${w.userId}, wisp_ack_reason = 'restarted by hand',
                        wisp_ack_at = ${LONG_AGO}::timestamptz
                  WHERE id = ${id}`),
      ),
    ).toBe(1);
    expect(await readRow(id)).toMatchObject({ wispAckByUserId: w.userId, wispAckReason: 'restarted by hand' });
    const age = await secondsAgo(id, 'wisp_ack_at');
    expect(age).toBeGreaterThanOrEqual(0);
    expect(age).toBeLessThan(60);

    await expectRefused(
      () => asPerson(w, w.userId, () => runSql(sql`UPDATE action_intents SET wisp_ack_reason = 'changed my mind' WHERE id = ${id}`)),
      WRITE_ONCE,
    );
    await expectRefused(
      () => asPerson(w, w.otherUserId, () => runSql(sql`UPDATE action_intents SET wisp_ack_by_user_id = ${w.otherUserId} WHERE id = ${id}`)),
      WRITE_ONCE,
    );
  });

  it('acknowledgement of a did_not_hold attempt by the session user → accepted', async () => {
    const w = await seedWorld();
    const s = await seedDidNotHold(w);
    expect(
      await asPerson(w, w.userId, () =>
        runSql(sql`UPDATE action_intents SET wisp_ack_by_user_id = ${w.userId}, wisp_ack_reason = 'seen' WHERE id = ${s.id}`),
      ),
    ).toBe(1);
    expect((await readRow(s.id))?.wispAckAt).toBeInstanceOf(Date);
  });

  it('a failure with no disposition is adverse when it ran and was not lost', async () => {
    const w = await seedWorld();
    // A row terminalized before W02 (no disposition) that ran: executed_at set, not execution_lost.
    const s = await seedExecuting(w);
    expect(
      await asSystem(() =>
        runSql(sql`UPDATE action_intents SET status = 'failed', error_code = 'tool_returned_error', executed_at = now() WHERE id = ${s.id}`),
      ),
    ).toBe(1);
    expect(
      await asPerson(w, w.userId, () =>
        runSql(sql`UPDATE action_intents SET wisp_ack_by_user_id = ${w.userId}, wisp_ack_reason = 'seen' WHERE id = ${s.id}`),
      ),
    ).toBe(1);

    // ...and an execution_lost one with no disposition is not.
    const lost = await seedExecuting(w);
    expect(
      await asSystem(() =>
        runSql(sql`UPDATE action_intents SET status = 'failed', error_code = 'execution_lost', executed_at = now() WHERE id = ${lost.id}`),
      ),
    ).toBe(1);
    await expectRefused(
      () => asPerson(w, w.userId, () => runSql(sql`UPDATE action_intents SET wisp_ack_by_user_id = ${w.userId}, wisp_ack_reason = 'seen' WHERE id = ${lost.id}`)),
      ACK_ADVERSE,
    );
  });
});

describe('a terminal Wisp row keeps its execution times', () => {
  it('clearing executed_at on a terminal Wisp row → refused', async () => {
    const w = await seedWorld();
    const { id } = await seedTerminal(w, 'completed', 'dispatched');
    await expectRefused(
      () => asSystem(() => runSql(sql`UPDATE action_intents SET executed_at = NULL WHERE id = ${id}`)),
      EXECUTION_TIMES,
    );
    expect((await readRow(id))?.executedAt).toBeInstanceOf(Date);
  });

  it('clearing execution_started_at on a terminal Wisp row → refused', async () => {
    const w = await seedWorld();
    const { id } = await seedTerminal(w, 'failed', 'dispatched');
    await expectRefused(
      () => asSystem(() => runSql(sql`UPDATE action_intents SET execution_started_at = NULL WHERE id = ${id}`)),
      EXECUTION_TIMES,
    );
    expect((await readRow(id))?.executionStartedAt).toBeInstanceOf(Date);
  });

  it('a live Wisp row may still move its claim time (a pause back to approved re-claims)', async () => {
    const w = await seedWorld();
    const { id } = await seedExecuting(w);
    expect(await asSystem(() => runSql(sql`UPDATE action_intents SET status = 'approved', execution_started_at = NULL WHERE id = ${id}`))).toBe(1);
    expect(await asSystem(() => runSql(sql`UPDATE action_intents SET status = 'executing', execution_started_at = now() WHERE id = ${id}`))).toBe(1);
  });
});

// Only the release worker and the reaper (both system scope) run, end or
// re-time an attempt. Without this an org-scope session could clear a live
// attempt's claim time, end it with no disposition, and then delete it as if
// it had never run.
describe('only system scope runs, ends or re-times a Wisp attempt', () => {
  it('ending an executing Wisp row from org scope → refused', async () => {
    const w = await seedWorld();
    const { id } = await seedExecuting(w);
    await expectRefused(
      () => asPerson(w, w.userId, () => runSql(sql`UPDATE action_intents SET status = 'failed', error_code = 'tool_returned_error' WHERE id = ${id}`)),
      RUN_BY_SYSTEM,
    );
    expect(await readRow(id)).toMatchObject({ status: 'executing' });
  });

  it('clearing a live attempt\'s claim time from org scope → refused', async () => {
    const w = await seedWorld();
    const { id } = await seedExecuting(w);
    await expectRefused(
      () => asPerson(w, w.userId, () => runSql(sql`UPDATE action_intents SET execution_started_at = NULL WHERE id = ${id}`)),
      RUN_BY_SYSTEM,
    );
    expect((await readRow(id))?.executionStartedAt).toBeInstanceOf(Date);
  });

  it('moving a pending Wisp row into executing from org scope → refused', async () => {
    const w = await seedWorld();
    const { id } = await seedExecuting(w);
    expect(await asSystem(() => runSql(sql`UPDATE action_intents SET status = 'approved', execution_started_at = NULL WHERE id = ${id}`))).toBe(1);
    await expectRefused(
      () => asPerson(w, w.userId, () => runSql(sql`UPDATE action_intents SET status = 'executing' WHERE id = ${id}`)),
      RUN_BY_SYSTEM,
    );
    expect(await readRow(id)).toMatchObject({ status: 'approved' });
  });

  it.each([
    ['failed', 'execution_lost'],
    ['completed', null],
  ] as const)('ending a never-run Wisp row as %s from org scope → refused (no fabricated outcome)', async (status, errorCode) => {
    const w = await seedWorld();
    const { id } = await seedExecuting(w);
    expect(await asSystem(() => runSql(sql`UPDATE action_intents SET status = 'approved', execution_started_at = NULL WHERE id = ${id}`))).toBe(1);
    await expectRefused(
      () => asPerson(w, w.userId, () => runSql(sql`UPDATE action_intents SET status = ${status}, error_code = ${errorCode} WHERE id = ${id}`)),
      RUN_BY_SYSTEM,
    );
    expect(await readRow(id)).toMatchObject({ status: 'approved' });
  });

  it.each(['executing', 'completed', 'failed'] as const)(
    'inserting a Wisp row already %s from org scope → refused (no fabricated attempt)',
    async (status) => {
      const w = await seedWorld();
      const { id } = await seedExecuting(w);
      // Copy a real Wisp row's content under a new id and idempotency key, as
      // an org-scope session would have to, in the run state under test.
      await expectRefused(
        () => asPerson(w, w.userId, () => runSql(sql`
          INSERT INTO action_intents
            SELECT (jsonb_populate_record(NULL::action_intents,
                      to_jsonb(ai) || jsonb_build_object(
                        'id', gen_random_uuid(),
                        'idempotency_key', 'fabricated:' || gen_random_uuid()::text,
                        'status', ${status}::text,
                        'execution_started_at', now(),
                        'executed_at', now(),
                        'error_code', CASE WHEN ${status}::text = 'failed' THEN 'tool_returned_error' END))).*
              FROM action_intents ai WHERE ai.id = ${id}`)),
        RUN_BY_SYSTEM,
      );
    },
  );

  it('stamping executed_at from org scope → refused', async () => {
    const w = await seedWorld();
    const { id } = await seedExecuting(w);
    await expectRefused(
      () => asPerson(w, w.userId, () => runSql(sql`UPDATE action_intents SET executed_at = now() WHERE id = ${id}`)),
      RUN_BY_SYSTEM,
    );
  });
});

describe('other writers of a terminal Wisp row still work', () => {

  it('result nulling, secret sealing and FK SET NULL still work on a terminal Wisp row', async () => {
    const w = await seedWorld();
    const s = await seedDidNotHold(w);
    expect(await asPerson(w, w.userId, () =>
      runSql(sql`UPDATE action_intents SET wisp_ack_by_user_id = ${w.userId}, wisp_ack_reason = 'seen' WHERE id = ${s.id}`),
    )).toBe(1);
    expect(await asSystem(() => runSql(sql`UPDATE action_intents SET result = '{"a":1}'::jsonb WHERE id = ${s.id}`))).toBe(1);

    // resultSecrets: the stored result is rewritten (sealed).
    expect(await asSystem(() => runSql(sql`UPDATE action_intents SET result = '{"sealed":true}'::jsonb WHERE id = ${s.id}`))).toBe(1);
    // aiToolOutputRetention: result nulled.
    expect(await asSystem(() => runSql(sql`UPDATE action_intents SET result = NULL WHERE id = ${s.id}`))).toBe(1);
    // devices FK ON DELETE SET NULL / device move: scope tombstone.
    expect(await asSystem(() => runSql(sql`UPDATE action_intents SET scope_device_id = NULL WHERE id = ${s.id}`))).toBe(1);
    // users FK ON DELETE SET NULL on decided_by_user_id.
    expect(await asSystem(() => runSql(sql`UPDATE action_intents SET decided_by_user_id = NULL WHERE id = ${s.id}`))).toBe(1);

    expect(await readRow(s.id)).toMatchObject({
      status: 'completed',
      result: null,
      scopeDeviceId: null,
      decidedByUserId: null,
      wispDispatch: 'dispatched',
      wispVerification: 'did_not_hold',
      wispAckByUserId: w.userId,
    });
  });

  it('the real FK action: deleting the deciding user nulls decided_by_user_id on a terminal Wisp row', async () => {
    const w = await seedWorld();
    const decider = await createUser({ partnerId: w.partnerId, orgId: w.orgId, email: `wisp-decider-${randomUUID()}@example.com` });
    const { id } = await seedTerminal(w, 'completed', 'dispatched', { decidedByUserId: decider.id });
    await getTestDb().execute(sql`DELETE FROM users WHERE id = ${decider.id}`);
    expect(await readRow(id)).toMatchObject({ decidedByUserId: null, status: 'completed', wispDispatch: 'dispatched' });
  });

  it('a non-Wisp terminal row is untouched by the guard (its execution times may still change)', async () => {
    const w = await seedWorld();
    const { id } = await seedIntent(w, {
      triggerKind: null,
      assessmentAutonomy: null,
      assessmentAutonomyReason: null,
      wispOpKey: null,
      wispEffectKey: null,
      status: 'completed',
      executionStartedAt: new Date(),
      executedAt: new Date(),
      idempotencyKey: `idem-non-wisp-${randomUUID()}`,
    });
    expect(await asSystem(() => runSql(sql`UPDATE action_intents SET executed_at = NULL WHERE id = ${id}`))).toBe(1);
  });
});

describe('deleting a Wisp attempt', () => {
  it('deleting a completed Wisp attempt as an org user → refused (its watch survives)', async () => {
    const w = await seedWorld();
    const s = await seedTerminal(w, 'completed', 'dispatched');
    await seedWatch(w, s, 'watching');
    await expectRefused(
      () => asPerson(w, w.userId, () => runSql(sql`DELETE FROM action_intents WHERE id = ${s.id}`)),
      NO_DELETE,
    );
    expect(await readRow(s.id)).toBeDefined();
    expect(await watchCount(s.id)).toBe(1);
  });

  it('deleting an unacknowledged failure as an org user → refused (no claim time on the row)', async () => {
    const w = await seedWorld();
    // No execution_started_at, so only the adverse rule protects it.
    const s = await seedTerminal(w, 'failed', 'dispatched', { executionStartedAt: null });
    expect((await readRow(s.id))?.executionStartedAt).toBeNull();
    await expectRefused(
      () => asPerson(w, w.userId, () => runSql(sql`DELETE FROM action_intents WHERE id = ${s.id}`)),
      NO_DELETE,
    );
    expect(await readRow(s.id)).toBeDefined();
  });

  it('an acknowledged dispatched failure with no claim time → refused (the acknowledgement does not make a sent attempt deletable)', async () => {
    const w = await seedWorld();
    const s = await seedTerminal(w, 'failed', 'dispatched', { executionStartedAt: null });
    expect(await asPerson(w, w.userId, () =>
      runSql(sql`UPDATE action_intents SET wisp_ack_by_user_id = ${w.userId}, wisp_ack_reason = 'seen' WHERE id = ${s.id}`),
    )).toBe(1);
    expect((await readRow(s.id))?.wispAckAt).not.toBeNull();
    await expectRefused(
      () => asPerson(w, w.userId, () => runSql(sql`DELETE FROM action_intents WHERE id = ${s.id}`)),
      NO_DELETE,
    );
    expect(await readRow(s.id)).toBeDefined();
  });

  it('an attempt lost while executing (indeterminate, no claim time) → refused as an org user', async () => {
    const w = await seedWorld();
    // The expiry reaper's write for a stale executing row that never stamped a claim time.
    const s = await seedExecuting(w, { executionStartedAt: null, decidedAt: new Date(Date.now() - 60_000) });
    expect(await asSystem(() =>
      runSql(sql`UPDATE action_intents
                    SET status = 'failed', error_code = 'execution_lost', wisp_dispatch = 'indeterminate'
                  WHERE id = ${s.id}`),
    )).toBe(1);
    const row = await readRow(s.id);
    expect(row).toMatchObject({ status: 'failed', errorCode: 'execution_lost', wispDispatch: 'indeterminate', executionStartedAt: null });
    await expectRefused(
      () => asPerson(w, w.userId, () => runSql(sql`DELETE FROM action_intents WHERE id = ${s.id}`)),
      NO_DELETE,
    );
    expect(await readRow(s.id)).toBeDefined();
    // Tenant erasure still removes it.
    expect(await asSystem(() => runSql(sql`DELETE FROM action_intents WHERE id = ${s.id}`))).toBe(1);
  });

  it('a failure known not to have been sent (no claim time) → deletable by policy', async () => {
    const w = await seedWorld();
    const s = await seedTerminal(w, 'failed', 'not_dispatched', { executionStartedAt: null });
    expect(await asPerson(w, w.userId, () => runSql(sql`DELETE FROM action_intents WHERE id = ${s.id}`))).toBe(1);
    expect(await readRow(s.id)).toBeUndefined();
  });

  it('system scope (tenant erasure) deletes a completed attempt, and its watch goes with it', async () => {
    const w = await seedWorld();
    const s = await seedTerminal(w, 'completed', 'dispatched');
    await seedWatch(w, s, 'watching');
    expect(await asSystem(() => runSql(sql`DELETE FROM action_intents WHERE id = ${s.id}`))).toBe(1);
    expect(await readRow(s.id)).toBeUndefined();
    expect(await watchCount(s.id)).toBe(0);
  });

  it('tenant erasure (cascadeDeleteOrg) removes every Wisp attempt an org user may not delete', async () => {
    const w = await seedWorld();
    const acked = await seedTerminal(w, 'failed', 'dispatched', { executionStartedAt: null });
    expect(await asPerson(w, w.userId, () =>
      runSql(sql`UPDATE action_intents SET wisp_ack_by_user_id = ${w.userId}, wisp_ack_reason = 'seen' WHERE id = ${acked.id}`),
    )).toBe(1);
    const lost = await seedExecuting(w, { executionStartedAt: null, decidedAt: new Date(Date.now() - 60_000) });
    expect(await asSystem(() =>
      runSql(sql`UPDATE action_intents
                    SET status = 'failed', error_code = 'execution_lost', wisp_dispatch = 'indeterminate'
                  WHERE id = ${lost.id}`),
    )).toBe(1);
    const completed = await seedTerminal(w, 'completed', 'dispatched');
    await seedWatch(w, completed, 'watching');

    await cascadeDeleteOrg(w.orgId, w.userId);

    for (const id of [acked.id, lost.id, completed.id]) expect(await readRow(id)).toBeUndefined();
    expect(await watchCount(completed.id)).toBe(0);
  });

  it('a never-claimed Wisp row → deletable by policy', async () => {
    const w = await seedWorld();
    const { id } = await seedIntent(w);
    expect(await asPerson(w, w.userId, () => runSql(sql`DELETE FROM action_intents WHERE id = ${id}`))).toBe(1);
    expect(await readRow(id)).toBeUndefined();
  });

  it('a non-Wisp attempt that ran → deletable by policy (the trigger skips it)', async () => {
    const w = await seedWorld();
    const { id } = await seedIntent(w, {
      triggerKind: null,
      assessmentAutonomy: null,
      assessmentAutonomyReason: null,
      wispOpKey: null,
      wispEffectKey: null,
      status: 'completed',
      executionStartedAt: new Date(),
      executedAt: new Date(),
      idempotencyKey: `idem-non-wisp-${randomUUID()}`,
    });
    expect(await asPerson(w, w.userId, () => runSql(sql`DELETE FROM action_intents WHERE id = ${id}`))).toBe(1);
  });
});

describe('the CHECKs, the indexes and re-running the files', () => {
  const NON_WISP = {
    assessmentAutonomy: null,
    assessmentAutonomyReason: null,
    wispOpKey: null,
    wispEffectKey: null,
  } satisfies Partial<NewActionIntent>;

  it.each([
    ['wisp_op_key', { wispOpKey: OP_KEY }],
    ['wisp_effect_key', { wispEffectKey: EFFECT_KEY }],
    ['wisp_dispatch', { status: 'failed', wispDispatch: 'dispatched' }],
    ['wisp_verification', { status: 'completed', wispVerification: 'held', wispVerifiedAt: new Date() }],
    ['the acknowledgement', { status: 'failed', wispAckAt: new Date(), wispAckByUserId: randomUUID(), wispAckReason: 'seen' }],
  ] as Array<[string, Partial<NewActionIntent>]>)(
    'origin CHECK with NULL trigger_kind → refused (%s)',
    async (_column, patch) => {
      const w = await seedWorld();
      await expectCheck(
        () => seedIntent(w, { ...NON_WISP, triggerKind: null, idempotencyKey: `idem-${randomUUID()}`, ...patch }),
        'action_intents_wisp_columns_origin_chk',
      );
      await expectCheck(
        () => seedIntent(w, { ...NON_WISP, triggerKind: 'alert', idempotencyKey: `idem-${randomUUID()}`, ...patch }),
        'action_intents_wisp_columns_origin_chk',
      );
    },
  );

  it('the value CHECKs refuse a malformed key, disposition or acknowledgement reason', async () => {
    const w = await seedWorld();
    await expectCheck(() => seedIntent(w, { wispOpKey: '' }), 'action_intents_wisp_op_key_chk');
    await expectCheck(() => seedIntent(w, { wispOpKey: 'x'.repeat(201) }), 'action_intents_wisp_op_key_chk');
    await expectCheck(() => seedIntent(w, { wispEffectKey: `sha256:${'A'.repeat(64)}` }), 'action_intents_wisp_effect_key_chk');
    await expectCheck(() => seedIntent(w, { wispEffectKey: 'a'.repeat(64) }), 'action_intents_wisp_effect_key_chk');
    await expect(seedIntent(w, { wispOpKey: 'x'.repeat(200) })).resolves.toBeDefined();

    const s = await seedExecuting(w);
    await expectCheck(
      () => asSystem(() => runSql(sql`UPDATE action_intents SET status = 'failed', wisp_dispatch = 'sent' WHERE id = ${s.id}`)),
      'action_intents_wisp_dispatch_chk',
    );
    const failed = await seedTerminal(w, 'failed', 'dispatched');
    await expectCheck(
      () => asPerson(w, w.userId, () => runSql(sql`UPDATE action_intents SET wisp_ack_by_user_id = ${w.userId}, wisp_ack_reason = '   ' WHERE id = ${failed.id}`)),
      'action_intents_wisp_ack_shape_chk',
    );
    await expectCheck(
      () => asPerson(w, w.userId, () => runSql(sql`UPDATE action_intents SET wisp_ack_by_user_id = ${w.userId}, wisp_ack_reason = ${'r'.repeat(501)} WHERE id = ${failed.id}`)),
      'action_intents_wisp_ack_shape_chk',
    );
  });

  it('all seven CHECKs are validated', async () => {
    const rows = (await getTestDb().execute(sql`
      SELECT conname, convalidated
        FROM pg_constraint
       WHERE conrelid = 'public.action_intents'::regclass
         AND conname LIKE 'action_intents_wisp\\_%'
         -- W03b's unattended CHECKs are proven by wispUnattendedColumns.integration.test.ts.
         AND conname NOT LIKE 'action_intents_wisp\\_unattended\\_%'
         AND contype = 'c'
       ORDER BY conname`)) as unknown as Array<{ conname: string; convalidated: boolean }>;
    expect(rows.map((r) => r.conname)).toEqual([...CHECKS].sort());
    expect(rows.every((r) => r.convalidated)).toBe(true);
  });

  it('both indexes are valid, with the C10 keys and predicates', async () => {
    const rows = (await getTestDb().execute(sql`
      SELECT c.relname, i.indisvalid, pg_get_indexdef(i.indexrelid) AS indexdef
        FROM pg_index i
        JOIN pg_class c ON c.oid = i.indexrelid
       WHERE i.indrelid = 'public.action_intents'::regclass
         AND c.relname IN ('action_intents_wisp_effect_idx', 'action_intents_wisp_adverse_idx')
       ORDER BY c.relname`)) as unknown as Array<{ relname: string; indisvalid: boolean; indexdef: string }>;
    expect(rows.map((r) => r.relname)).toEqual(['action_intents_wisp_adverse_idx', 'action_intents_wisp_effect_idx']);
    expect(rows.every((r) => r.indisvalid)).toBe(true);
    expect(rows[0]!.indexdef).toMatch(/\(org_id, wisp_op_key\) WHERE \(\(trigger_kind = 'wisp_assessment'::text\) AND \(wisp_ack_at IS NULL\) AND \(\(status = 'failed'::text\) OR \(wisp_verification = 'did_not_hold'::text\)\)\)$/);
    expect(rows[1]!.indexdef).toMatch(/\(org_id, scope_device_id, wisp_effect_key\) WHERE \(wisp_effect_key IS NOT NULL\)$/);
  });

  it('each file re-runs as a no-op', async () => {
    const w = await seedWorld();
    const s = await seedDidNotHold(w);
    const before = await readRow(s.id);

    await replayMigration(LIFECYCLE);
    await replayMigration(VALIDATE);
    // The @no-transaction file runs statement by statement, as autoMigrate runs it.
    const indexSql = await readFile(new URL(`../../../migrations/${INDEXES}`, import.meta.url), 'utf8');
    for (const statement of splitSqlStatements(indexSql)) {
      await getTestDb().execute(sql.raw(statement));
    }

    expect(await readRow(s.id)).toEqual(before);
    const triggers = (await getTestDb().execute(sql`
      SELECT tgname
        FROM pg_trigger
       WHERE tgrelid = 'public.action_intents'::regclass
         AND tgname IN ('action_intents_wisp_lifecycle_guard', 'action_intents_wisp_attempt_no_delete')
         AND NOT tgisinternal
       ORDER BY tgname`)) as unknown as Array<{ tgname: string }>;
    expect(triggers.map((t) => t.tgname)).toEqual(['action_intents_wisp_attempt_no_delete', 'action_intents_wisp_lifecycle_guard']);
    const checks = (await getTestDb().execute(sql`
      SELECT count(*)::int AS n, bool_and(convalidated) AS valid
        FROM pg_constraint
       WHERE conrelid = 'public.action_intents'::regclass AND conname LIKE 'action_intents_wisp\\_%'
         AND conname NOT LIKE 'action_intents_wisp\\_unattended\\_%' AND contype = 'c'`)) as unknown as Array<{ n: number; valid: boolean }>;
    expect(checks[0]).toEqual({ n: CHECKS.length, valid: true });
    const indexes = (await getTestDb().execute(sql`
      SELECT count(*)::int AS n, bool_and(i.indisvalid) AS valid
        FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
       WHERE i.indrelid = 'public.action_intents'::regclass
         AND c.relname IN ('action_intents_wisp_effect_idx', 'action_intents_wisp_adverse_idx')`)) as unknown as Array<{ n: number; valid: boolean }>;
    expect(indexes[0]).toEqual({ n: 2, valid: true });

    // The guards are still in force after the replay.
    await expectRefused(
      () => asSystem(() => runSql(sql`UPDATE action_intents SET wisp_verification = 'unknown' WHERE id = ${s.id}`)),
      WRITE_ONCE,
    );
    await expectRefused(
      () => asPerson(w, w.userId, () => runSql(sql`DELETE FROM action_intents WHERE id = ${s.id}`)),
      NO_DELETE,
    );
  });
});
