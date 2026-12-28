/**
 * #12956 W02 Task 9 (R9, plan D8, wave map C7 "Suspension (derived)") — derived
 * suspension and the acknowledgement, on a live database.
 *
 * An adverse attempt is a Wisp row that failed after it was (or, with no
 * recorded disposition, may have been) sent — `status = 'failed'` with
 * `wisp_dispatch = 'dispatched'`, or no disposition with `executed_at` set and
 * not `execution_lost` — or whose fix did not hold
 * (`wisp_verification = 'did_not_hold'`). An `(org, op key)` is suspended while
 * it has an unacknowledged adverse attempt. Nothing is stored about the
 * suspension itself: it is read from the attempts, so a failure that commits
 * after an acknowledgement suspends the operation again.
 *
 * The suspension is org-wide: `readWispOperationSuspension` takes no grant,
 * so every grant of the org sees the same answer. `unknown`, `indeterminate`
 * and `not_dispatched` never suspend.
 *
 * The acknowledgement acknowledges exactly the attempts the person was shown
 * (id, kind, adverse time). One that differs — including one that became
 * adverse after the page rendered — refuses the whole request with nothing
 * written. One someone else acknowledged meanwhile is skipped and reported.
 *
 * Writers run as `breeze_app` through the real context helpers: system scope
 * via `withSystemDbAccessContext` (seeding — the lifecycle trigger lets only
 * system scope end an attempt), a person via `withDbAccessContext` with an org
 * scope and the person's user id (what `breeze_current_user_id()` reads).
 * Refusals that surface as a statement error are asserted OUTSIDE the context
 * helper. Fixtures are per-test (`./setup` truncates before each).
 */
import './setup';
import { getTestDb } from './setup';

import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { eq, inArray, sql, type SQL } from 'drizzle-orm';
import { db, withDbAccessContext, withSystemDbAccessContext, type Database } from '../../db';
import { actionIntents, aiAgentFixWatches, aiAgentRuns, aiAgents } from '../../db/schema';
import type { NewActionIntent } from '../../db/schema/actionIntents';
import type { AiAgentFixWatchState } from '../../db/schema/aiAgentFixWatches';
import { Hono } from 'hono';
import {
  assignUserToOrganization,
  createDevice,
  createOrganization,
  createPartner,
  createRole,
  createSite,
  createUser,
  grantRolePermissions,
} from './db-utils';
import { createAccessToken } from '../../services/jwt';
import { indexMounts, loadMountedRouter } from '../helpers/indexMounts';
import {
  acknowledgeWispAttempts,
  pageWispSuspensions,
  readWispOperationSuspension,
  WISP_ACK_REASON_MAX_LENGTH,
  WISP_ADVERSE_AT_PATTERN,
  type AdverseAttempt,
} from '../../services/wisp/operationSuspension';
import { wispAcknowledgeFailuresStepUpResource } from '../../routes/auth/schemas';
import { wispAcknowledgeResourceDigest } from '../../services/mfaStepUpGrant';

const OP_KEY = 'manage_services:restart';
const OTHER_OP_KEY = 'manage_services:stop';
const EFFECT_KEY = `sha256:${'a'.repeat(64)}`;
const ACK_WRITER = /action_intents: a wisp acknowledgement is written by the signed-in person/;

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
  const user = await createUser({ partnerId: partner.id, orgId: org.id, email: `wisp-susp-${randomUUID()}@example.com` });
  const other = await createUser({ partnerId: partner.id, orgId: org.id, email: `wisp-susp-${randomUUID()}@example.com` });
  const site = await createSite({ orgId: org.id });
  const device = await createDevice({ orgId: org.id, siteId: site.id });
  const [agent] = await withSystemDbAccessContext(() =>
    db
      .insert(aiAgents)
      .values({ orgId: org.id, partnerId: null, kind: 'triage', name: 'Wisp suspension', createdBy: user.id })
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

/** One agent run and one Wisp intent under it, inserted in system scope. */
async function seedIntent(w: World, over: Partial<NewActionIntent> = {}): Promise<Seeded> {
  return withSystemDbAccessContext(async () => {
    const [run] = await db
      .insert(aiAgentRuns)
      .values({
        agentId: w.agentId,
        orgId: w.orgId,
        triggerKind: 'alert',
        dedupeKey: `wisp-susp-${randomUUID()}`,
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
      reason: 'Wisp suspension fixture',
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

/**
 * Take a claimed attempt out of `executing` the way the release worker does:
 * system scope, one statement (the lifecycle trigger refuses it elsewhere).
 * `dispatch = null` is a row written before dispositions existed.
 */
async function terminalize(
  id: string,
  to: 'completed' | 'failed',
  dispatch: 'not_dispatched' | 'dispatched' | 'indeterminate' | null,
  opts: { executed?: boolean; errorCode?: string | null } = {},
): Promise<void> {
  const executed = opts.executed ?? true;
  const errorCode = opts.errorCode !== undefined ? opts.errorCode : to === 'failed' ? 'tool_returned_error' : null;
  const n = await asSystem(() =>
    runSql(sql`UPDATE action_intents
                SET status = ${to},
                    executed_at = ${executed ? sql`now()` : sql`NULL`},
                    wisp_dispatch = ${dispatch},
                    error_code = ${errorCode}
              WHERE id = ${id}`),
  );
  expect(n).toBe(1);
}

async function seedTerminal(
  w: World,
  to: 'completed' | 'failed',
  dispatch: 'not_dispatched' | 'dispatched' | 'indeterminate' | null,
  over: Partial<NewActionIntent> = {},
  opts: { executed?: boolean; errorCode?: string | null } = {},
): Promise<Seeded> {
  const seeded = await seedExecuting(w, over);
  await terminalize(seeded.id, to, dispatch, opts);
  return seeded;
}

async function seedWatch(w: World, s: Seeded, state: AiAgentFixWatchState): Promise<void> {
  await withSystemDbAccessContext(() =>
    db.insert(aiAgentFixWatches).values({
      orgId: w.orgId,
      partnerId: w.partnerId,
      agentId: w.agentId,
      runId: s.runId,
      deviceId: w.deviceId,
      state,
      sourceKind: 'intent',
      intentId: s.id,
      opKeys: [OP_KEY],
    }),
  );
}

/** A completed, dispatched attempt with a verdict stamped (system scope, matching watch). */
async function seedVerdict(w: World, verdict: 'held' | 'did_not_hold' | 'unknown', over: Partial<NewActionIntent> = {}): Promise<Seeded> {
  const s = await seedTerminal(w, 'completed', 'dispatched', over);
  const state: AiAgentFixWatchState = verdict === 'held' ? 'held_qualified' : verdict === 'did_not_hold' ? 'recurred' : 'inconclusive';
  await seedWatch(w, s, state);
  expect(await asSystem(() => runSql(sql`UPDATE action_intents SET wisp_verification = ${verdict} WHERE id = ${s.id}`))).toBe(1);
  return s;
}

/** A dispatched failure: adverse. */
function seedDispatchedFailure(w: World, over: Partial<NewActionIntent> = {}): Promise<Seeded> {
  return seedTerminal(w, 'failed', 'dispatched', over);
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

async function ackColumns(ids: string[]) {
  return getTestDb()
    .select({
      id: actionIntents.id,
      wispAckAt: actionIntents.wispAckAt,
      wispAckByUserId: actionIntents.wispAckByUserId,
      wispAckReason: actionIntents.wispAckReason,
    })
    .from(actionIntents)
    .where(inArray(actionIntents.id, ids));
}

async function expectUnacknowledged(ids: string[]): Promise<void> {
  const rows = await ackColumns(ids);
  expect(rows).toHaveLength(ids.length);
  for (const row of rows) {
    expect(row, `intent ${row.id} must be unacknowledged`).toMatchObject({ wispAckAt: null, wispAckByUserId: null, wispAckReason: null });
  }
}

/**
 * The adverse time on the wire must name the database value exactly
 * (microseconds): the database itself compares the text to the column.
 */
async function isExactDbTime(id: string, column: 'status_changed_at' | 'wisp_verified_at', text: string): Promise<boolean> {
  const [row] = (await getTestDb().execute(
    sql`SELECT (${text}::timestamptz = ${sql.identifier(column)}) AS same FROM action_intents WHERE id = ${id}`,
  )) as unknown as Array<{ same: boolean }>;
  return row!.same === true;
}

function shown(items: AdverseAttempt[]) {
  return items.map(({ intentId, kind, adverseAt }) => ({ intentId, kind, adverseAt }));
}

/** A database time `seconds` ago, in the wire format (the shape a fabricated time would have). */
async function fabricatedTime(seconds: number): Promise<string> {
  const [row] = (await getTestDb().execute(
    sql`SELECT to_char((clock_timestamp() - make_interval(secs => ${seconds})) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS t`,
  )) as unknown as Array<{ t: string }>;
  return row!.t;
}

describe('derived suspension', () => {
  it('a dispatched failure suspends the operation for the whole org, and only that org', async () => {
    const w = await seedWorld();
    const elsewhere = await seedWorld();
    const s = await seedDispatchedFailure(w);
    // The other org runs the same operation without trouble.
    await seedVerdict(elsewhere, 'held');

    const items = await asSystem(() => readWispOperationSuspension(w.orgId, OP_KEY));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ intentId: s.id, kind: 'failed', deviceId: w.deviceId });
    expect(items[0]!.adverseAt).toMatch(WISP_ADVERSE_AT_PATTERN);
    expect(await isExactDbTime(s.id, 'status_changed_at', items[0]!.adverseAt)).toBe(true);

    // The person sees the same through RLS.
    expect(await asPerson(w, w.userId, () => readWispOperationSuspension(w.orgId, OP_KEY))).toEqual(items);
    // Another org, and another operation of this org, are not suspended.
    expect(await asSystem(() => readWispOperationSuspension(elsewhere.orgId, OP_KEY))).toEqual([]);
    expect(await asSystem(() => readWispOperationSuspension(w.orgId, OTHER_OP_KEY))).toEqual([]);
  });

  it('a fix that did not hold suspends, adverse at its verdict time', async () => {
    const w = await seedWorld();
    const s = await seedVerdict(w, 'did_not_hold');
    const items = await asSystem(() => readWispOperationSuspension(w.orgId, OP_KEY));
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ intentId: s.id, kind: 'did_not_hold' });
    expect(await isExactDbTime(s.id, 'wisp_verified_at', items[0]!.adverseAt)).toBe(true);
  });

  it('what the page shows is exactly what the step-up grant binds', async () => {
    const w = await seedWorld();
    await seedDispatchedFailure(w);
    await seedVerdict(w, 'did_not_hold');
    const items = await asSystem(() => readWispOperationSuspension(w.orgId, OP_KEY));
    const resource = { orgId: w.orgId, opKey: OP_KEY, attempts: shown(items), reason: 'Restarted it by hand' };
    // The mint schema accepts the attempts as read (UTC, microseconds), unchanged.
    const parsed = wispAcknowledgeFailuresStepUpResource.parse(resource);
    expect(parsed).toEqual(resource);
    expect(wispAcknowledgeResourceDigest(parsed)).toBe(wispAcknowledgeResourceDigest(resource));
    // The schema's reason bound is the service's (and the DB CHECK's).
    expect(wispAcknowledgeFailuresStepUpResource.safeParse({ ...resource, reason: 'r'.repeat(WISP_ACK_REASON_MAX_LENGTH) }).success).toBe(true);
    expect(wispAcknowledgeFailuresStepUpResource.safeParse({ ...resource, reason: 'r'.repeat(WISP_ACK_REASON_MAX_LENGTH + 1) }).success).toBe(false);
  });

  it('unknown, indeterminate, not_dispatched, held and execution_lost do not suspend', async () => {
    const w = await seedWorld();
    await seedVerdict(w, 'unknown');
    await seedVerdict(w, 'held');
    await seedTerminal(w, 'failed', 'indeterminate');
    await seedTerminal(w, 'failed', 'not_dispatched');
    // The reaper's lost attempt: failed, no disposition, never executed.
    await seedTerminal(w, 'failed', null, { wispOpKey: null, wispEffectKey: null }, { executed: false, errorCode: 'execution_lost' });
    // A live attempt.
    await seedExecuting(w);
    expect(await asSystem(() => readWispOperationSuspension(w.orgId, OP_KEY))).toEqual([]);
    expect((await asSystem(() => pageWispSuspensions(w.orgId, null))).items).toEqual([]);
  });

  it('a legacy failed row with executed_at and no disposition suspends, keyed from its stored arguments', async () => {
    const w = await seedWorld();
    const legacy = await seedTerminal(w, 'failed', null, { wispOpKey: null, wispEffectKey: null });
    // A legacy row of another operation is not this operation's.
    await seedTerminal(w, 'failed', null, {
      wispOpKey: null,
      wispEffectKey: null,
      arguments: { action: 'stop', serviceName: 'Spooler' },
    });

    const items = await asSystem(() => readWispOperationSuspension(w.orgId, OP_KEY));
    expect(items.map((i) => i.intentId)).toEqual([legacy.id]);
    expect(items[0]!.kind).toBe('failed');

    const page = await asPerson(w, w.userId, () => pageWispSuspensions(w.orgId, null));
    expect(page.items.map((i) => `${i.opKey}/${i.kind}`).sort()).toEqual([`${OP_KEY}/failed`, `${OTHER_OP_KEY}/failed`].sort());

    // ...and it is acknowledged like any other.
    const ack = await asPerson(w, w.userId, () =>
      acknowledgeWispAttempts({ orgId: w.orgId, opKey: OP_KEY, attempts: shown(items), userId: w.userId, reason: 'seen it' }, db),
    );
    expect(ack).toEqual({ acknowledged: [legacy.id], alreadyAcknowledged: [], stillSuspended: false });
  });

  it('a failure committed after an acknowledgement suspends again', async () => {
    const w = await seedWorld();
    await seedDispatchedFailure(w);
    const before = await asPerson(w, w.userId, () => readWispOperationSuspension(w.orgId, OP_KEY));
    const ack = await asPerson(w, w.userId, () =>
      acknowledgeWispAttempts({ orgId: w.orgId, opKey: OP_KEY, attempts: shown(before), userId: w.userId, reason: 'restarted by hand' }, db),
    );
    expect(ack).toMatchObject({ stillSuspended: false });
    expect(await asSystem(() => readWispOperationSuspension(w.orgId, OP_KEY))).toEqual([]);

    const later = await seedDispatchedFailure(w);
    const after = await asSystem(() => readWispOperationSuspension(w.orgId, OP_KEY));
    expect(after.map((i) => i.intentId)).toEqual([later.id]);
  });
});

describe('paging the suspensions', () => {
  it('pages 50 at a time by (adverse time, intent id), every operation, no overlap', async () => {
    const w = await seedWorld();
    const ids: string[] = [];
    for (let i = 0; i < 51; i++) ids.push((await seedDispatchedFailure(w)).id);
    ids.push((await seedVerdict(w, 'did_not_hold')).id);
    ids.push((await seedDispatchedFailure(w, { arguments: { action: 'stop', serviceName: 'Spooler' }, wispOpKey: OTHER_OP_KEY })).id);

    const first = await asPerson(w, w.userId, () => pageWispSuspensions(w.orgId, null));
    expect(first.items).toHaveLength(50);
    expect(first.next).toEqual({ adverseAt: first.items[49]!.adverseAt, intentId: first.items[49]!.intentId });
    const second = await asPerson(w, w.userId, () => pageWispSuspensions(w.orgId, first.next));
    expect(second.items).toHaveLength(3);
    expect(second.next).toBeNull();

    const all = [...first.items, ...second.items];
    expect(new Set(all.map((i) => i.intentId))).toEqual(new Set(ids));
    const keys = all.map((i) => `${i.adverseAt}|${i.intentId}`);
    expect(keys).toEqual([...keys].sort());
    expect(all.find((i) => i.kind === 'did_not_hold')).toBeDefined();
    expect(all.filter((i) => i.opKey === OTHER_OP_KEY)).toHaveLength(1);
  });
});

describe('the acknowledgement', () => {
  it('acknowledging the shown attempts clears the suspension', async () => {
    const w = await seedWorld();
    const a = await seedDispatchedFailure(w);
    const b = await seedVerdict(w, 'did_not_hold');
    const page = await asPerson(w, w.userId, () => readWispOperationSuspension(w.orgId, OP_KEY));
    expect(page).toHaveLength(2);

    const ack = await asPerson(w, w.userId, () =>
      acknowledgeWispAttempts({ orgId: w.orgId, opKey: OP_KEY, attempts: shown(page), userId: w.userId, reason: '  restarted by hand  ' }, db),
    );
    expect(ack).toEqual({ acknowledged: [a.id, b.id].sort(), alreadyAcknowledged: [], stillSuspended: false });
    expect(await asSystem(() => readWispOperationSuspension(w.orgId, OP_KEY))).toEqual([]);
    for (const row of await ackColumns([a.id, b.id])) {
      expect(row.wispAckByUserId).toBe(w.userId);
      expect(row.wispAckReason).toBe('restarted by hand');
      expect(row.wispAckAt).toBeInstanceOf(Date);
    }
  });

  it('attempt that became adverse after render is not acknowledged', async () => {
    const w = await seedWorld();
    const a = await seedDispatchedFailure(w);
    // B is live (executing) when the page renders: it is not shown as adverse.
    const b = await seedExecuting(w);
    const page = await asPerson(w, w.userId, () => readWispOperationSuspension(w.orgId, OP_KEY));
    expect(page.map((i) => i.intentId)).toEqual([a.id]);
    // A time the page could have shown for B, had it been adverse then.
    const fabricated = await fabricatedTime(1);

    // B fails after the page rendered.
    await terminalize(b.id, 'failed', 'dispatched');

    // The request carries A as shown and B with a time nobody was shown.
    const ack = await asPerson(w, w.userId, () =>
      acknowledgeWispAttempts(
        {
          orgId: w.orgId,
          opKey: OP_KEY,
          attempts: [...shown(page), { intentId: b.id, kind: 'failed', adverseAt: fabricated }],
          userId: w.userId,
          reason: 'seen it',
        },
        db,
      ),
    );
    expect(ack).toEqual({ refused: 'not_as_shown' });
    // Nothing written: not B, and not A either.
    await expectUnacknowledged([a.id, b.id]);
    expect((await asSystem(() => readWispOperationSuspension(w.orgId, OP_KEY))).map((i) => i.intentId).sort()).toEqual([a.id, b.id].sort());
  });

  it('an attempt shown with the wrong kind, or one that is not adverse, refuses the whole request', async () => {
    const w = await seedWorld();
    const a = await seedDispatchedFailure(w);
    const pending = await seedIntent(w);
    const [shownA] = shown(await asPerson(w, w.userId, () => readWispOperationSuspension(w.orgId, OP_KEY)));

    const wrongKind = await asPerson(w, w.userId, () =>
      acknowledgeWispAttempts(
        { orgId: w.orgId, opKey: OP_KEY, attempts: [{ ...shownA!, kind: 'did_not_hold' }], userId: w.userId, reason: 'seen it' },
        db,
      ),
    );
    expect(wrongKind).toEqual({ refused: 'not_as_shown' });

    const notAdverse = await asPerson(w, w.userId, () =>
      acknowledgeWispAttempts(
        {
          orgId: w.orgId,
          opKey: OP_KEY,
          attempts: [shownA!, { intentId: pending.id, kind: 'failed', adverseAt: shownA!.adverseAt }],
          userId: w.userId,
          reason: 'seen it',
        },
        db,
      ),
    );
    expect(notAdverse).toEqual({ refused: 'not_as_shown' });
    await expectUnacknowledged([a.id, pending.id]);
  });

  it('an attempt acknowledged by someone else meanwhile is skipped and reported', async () => {
    const w = await seedWorld();
    const a = await seedDispatchedFailure(w);
    const b = await seedDispatchedFailure(w);
    const page = await asPerson(w, w.userId, () => readWispOperationSuspension(w.orgId, OP_KEY));
    expect(page).toHaveLength(2);

    // Another person acknowledges A first.
    const theirs = await asPerson(w, w.otherUserId, () =>
      acknowledgeWispAttempts(
        { orgId: w.orgId, opKey: OP_KEY, attempts: shown(page).filter((i) => i.intentId === a.id), userId: w.otherUserId, reason: 'mine' },
        db,
      ),
    );
    expect(theirs).toEqual({ acknowledged: [a.id], alreadyAcknowledged: [], stillSuspended: true });

    const ours = await asPerson(w, w.userId, () =>
      acknowledgeWispAttempts({ orgId: w.orgId, opKey: OP_KEY, attempts: shown(page), userId: w.userId, reason: 'ours' }, db),
    );
    expect(ours).toEqual({ acknowledged: [b.id], alreadyAcknowledged: [a.id], stillSuspended: false });
    const rows = Object.fromEntries((await ackColumns([a.id, b.id])).map((r) => [r.id, r]));
    expect(rows[a.id]).toMatchObject({ wispAckByUserId: w.otherUserId, wispAckReason: 'mine' });
    expect(rows[b.id]).toMatchObject({ wispAckByUserId: w.userId, wispAckReason: 'ours' });
  });

  it('a failure the page never showed keeps the operation suspended', async () => {
    const w = await seedWorld();
    await seedDispatchedFailure(w);
    const page = await asPerson(w, w.userId, () => readWispOperationSuspension(w.orgId, OP_KEY));
    const unseen = await seedDispatchedFailure(w);
    const ack = await asPerson(w, w.userId, () =>
      acknowledgeWispAttempts({ orgId: w.orgId, opKey: OP_KEY, attempts: shown(page), userId: w.userId, reason: 'seen it' }, db),
    );
    expect(ack).toEqual({ acknowledged: [page[0]!.intentId], alreadyAcknowledged: [], stillSuspended: true });
    expect((await asSystem(() => readWispOperationSuspension(w.orgId, OP_KEY))).map((i) => i.intentId)).toEqual([unseen.id]);
  });

  it('an attempt of another operation, another org or a non-Wisp row → wrong_operation, nothing written', async () => {
    const w = await seedWorld();
    const elsewhere = await seedWorld();
    const a = await seedDispatchedFailure(w);
    const otherOp = await seedDispatchedFailure(w, { arguments: { action: 'stop', serviceName: 'Spooler' }, wispOpKey: OTHER_OP_KEY });
    const otherOrg = await seedDispatchedFailure(elsewhere);
    const nonWisp = await seedIntent(w, {
      assessmentAutonomy: null,
      assessmentAutonomyReason: null,
      wispOpKey: null,
      wispEffectKey: null,
      triggerKind: 'alert',
      idempotencyKey: `idem-${randomUUID()}`,
      status: 'failed',
      executedAt: new Date(),
    });
    const [shownA] = shown(await asPerson(w, w.userId, () => readWispOperationSuspension(w.orgId, OP_KEY)));
    const [shownOtherOp] = shown(await asPerson(w, w.userId, () => readWispOperationSuspension(w.orgId, OTHER_OP_KEY)));
    const [shownOtherOrg] = shown(await asSystem(() => readWispOperationSuspension(elsewhere.orgId, OP_KEY)));

    for (const intruder of [
      shownOtherOp!,
      shownOtherOrg!,
      { intentId: nonWisp.id, kind: 'failed' as const, adverseAt: shownA!.adverseAt },
      { intentId: randomUUID(), kind: 'failed' as const, adverseAt: shownA!.adverseAt },
    ]) {
      const ack = await asPerson(w, w.userId, () =>
        acknowledgeWispAttempts({ orgId: w.orgId, opKey: OP_KEY, attempts: [shownA!, intruder], userId: w.userId, reason: 'seen it' }, db),
      );
      expect(ack).toEqual({ refused: 'wrong_operation' });
    }
    await expectUnacknowledged([a.id, otherOp.id, otherOrg.id, nonWisp.id]);
  });

  it('51 attempts → too_many, before any read', async () => {
    const attempts = Array.from({ length: 51 }, () => ({ intentId: randomUUID(), kind: 'failed' as const, adverseAt: '2026-12-01T00:00:00.000000Z' }));
    // An executor that fails on any use: the refusal comes before the database.
    const untouchable = new Proxy({}, {
      get() {
        throw new Error('the database was touched');
      },
    }) as unknown as Database;
    const result = await acknowledgeWispAttempts(
      { orgId: randomUUID(), opKey: OP_KEY, attempts, userId: randomUUID(), reason: 'seen it' },
      untouchable,
    );
    expect(result).toEqual({ refused: 'too_many' });
  });

  it('direct SQL acknowledgement for another user → refused at commit', async () => {
    const w = await seedWorld();
    const a = await seedDispatchedFailure(w);
    await expectRefused(
      () =>
        asPerson(w, w.userId, () =>
          runSql(sql`UPDATE action_intents SET wisp_ack_by_user_id = ${w.otherUserId}, wisp_ack_reason = 'forged' WHERE id = ${a.id}`),
        ),
      ACK_WRITER,
    );
    await expectUnacknowledged([a.id]);
    expect((await asSystem(() => readWispOperationSuspension(w.orgId, OP_KEY))).map((i) => i.intentId)).toEqual([a.id]);
  });

  it('the acknowledgement as another user than the session refuses and writes nothing', async () => {
    const w = await seedWorld();
    const a = await seedDispatchedFailure(w);
    const page = await asPerson(w, w.userId, () => readWispOperationSuspension(w.orgId, OP_KEY));
    // The session is the user; the service is asked to stamp someone else.
    await expectRefused(
      () =>
        asPerson(w, w.userId, () =>
          acknowledgeWispAttempts({ orgId: w.orgId, opKey: OP_KEY, attempts: shown(page), userId: w.otherUserId, reason: 'forged' }, db),
        ),
      ACK_WRITER,
    );
    await expectUnacknowledged([a.id]);
  });

  it('the acknowledgement refuses to run in system scope', async () => {
    const w = await seedWorld();
    const a = await seedDispatchedFailure(w);
    const page = await asSystem(() => readWispOperationSuspension(w.orgId, OP_KEY));
    await expect(
      asSystem(() =>
        acknowledgeWispAttempts({ orgId: w.orgId, opKey: OP_KEY, attempts: shown(page), userId: w.userId, reason: 'seen it' }, db),
      ),
    ).rejects.toThrow(/signed-in person/);
    await expectUnacknowledged([a.id]);
    const [row] = await getTestDb().select({ status: actionIntents.status }).from(actionIntents).where(eq(actionIntents.id, a.id));
    expect(row!.status).toBe('failed');
  });
});

/**
 * The 50-attempt cap at the route. The app is composed from index.ts's own
 * `/ai/agents*` mounts, in its order, with no injected auth: the router's
 * `authMiddleware` reads a real JWT. A grant can never be minted for more than
 * 50 attempts, so a step-up answer to 51 would send the person to prove a
 * factor for nothing: the cap is answered first.
 */
describe('the acknowledgement route', () => {
  async function buildApp(): Promise<Hono> {
    const mounts = indexMounts.filter((m) => m.owner === 'api' && (m.path === '/ai/agents' || m.path.startsWith('/ai/agents/')));
    expect(mounts.map((m) => m.path)).toContain('/ai/agents/wisp-trust');
    const api = new Hono();
    for (const mount of mounts) api.route(mount.path, await loadMountedRouter(mount.expression));
    const app = new Hono();
    app.route('/api/v1', api);
    return app;
  }

  /** An organization user with every permission, signed in with MFA satisfied (not a step-up). */
  async function signIn(w: World): Promise<string> {
    const user = await createUser({ partnerId: w.partnerId, orgId: w.orgId, email: `wisp-susp-route-${randomUUID()}@example.com` });
    const role = await createRole({ scope: 'organization', orgId: w.orgId });
    await grantRolePermissions(role.id, [{ resource: '*', action: '*' }]);
    await assignUserToOrganization(user.id, w.orgId, role.id);
    return createAccessToken({
      sub: user.id,
      email: user.email,
      roleId: role.id,
      orgId: w.orgId,
      partnerId: w.partnerId,
      scope: 'organization',
      mfa: true,
      aep: 1,
      mep: 1,
      sid: randomUUID(),
    });
  }

  function acknowledge(app: Hono, token: string, body: unknown): Promise<Response> {
    return Promise.resolve(app.request('/api/v1/ai/agents/wisp-trust/acknowledge', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }));
  }

  it('51 attempts with no step-up grant → 400 too_many, not the step-up demand; nothing acknowledged', async () => {
    const w = await seedWorld();
    const ids: string[] = [];
    for (let i = 0; i < 51; i += 1) ids.push((await seedDispatchedFailure(w)).id);
    const page = shown(await asSystem(() => readWispOperationSuspension(w.orgId, OP_KEY)));
    expect(page).toHaveLength(51);
    const app = await buildApp();
    const token = await signIn(w);

    // No stepUpGrantId at all: had the step-up check come first, this would be 403 STEP_UP_REQUIRED.
    const res = await acknowledge(app, token, { orgId: w.orgId, opKey: OP_KEY, attempts: page, reason: 'seen it' });
    expect({ status: res.status, body: await res.json() }).toEqual({
      status: 400,
      body: { error: 'At most 50 attempts per acknowledgement', code: 'too_many' },
    });
    await expectUnacknowledged(ids);

    // Control: the same request with 50 attempts reaches the step-up check.
    const fifty = await acknowledge(app, token, { orgId: w.orgId, opKey: OP_KEY, attempts: page.slice(0, 50), reason: 'seen it' });
    expect({ status: fifty.status, body: await fifty.json() }).toEqual({
      status: 403,
      body: { error: 'Step-up required', code: 'STEP_UP_REQUIRED' },
    });
    await expectUnacknowledged(ids);
  }, 60_000);
});
