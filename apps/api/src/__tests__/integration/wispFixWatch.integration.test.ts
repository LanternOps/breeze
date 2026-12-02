/**
 * #12956 W02 Task 8 (R4, R5, R6) — a released Wisp restart is verified from
 * service checks, on a live database.
 *
 * The watch is the one the release worker opens from the claimed row
 * (`createSweepFixWatchRow`, `subject_kind 'service_down'`, `subject_key` =
 * the first 200 characters of the name). What makes it a WISP watch is its
 * intent's `trigger_kind = 'wisp_assessment'`; a sweep watch with the same
 * shape keeps today's probe (last case).
 *
 * Time. `service_process_check_results."timestamp"` is the server's ingestion
 * time, `timestamp without time zone`, UTC. Every row here is inserted with a
 * timestamp computed IN SQL from the attempt's own anchors:
 *   claim = action_intents.execution_started_at,
 *   done  = action_intents.status_changed_at of the terminal transition (C),
 *   rec   = ai_agent_fix_watches.recovery_observed_at,
 *   due   = ai_agent_fix_watches.due_at,
 * so no boundary passes through a JavaScript Date. An attempt is seeded the
 * way the release worker leaves it (executing → completed with its
 * disposition, in system scope, which stamps `status_changed_at`), and then
 * every timestamp of that attempt is moved back by a fixed interval with
 * triggers off (`session_replication_role = replica`, superuser, one
 * transaction) — the plan's own "test-only update with triggers off" — so the
 * hold window is already over when phase 2 runs.
 *
 * Several attempts share one device; each uses its own service name, so their
 * rows never mix.
 *
 * Lives under `src/__tests__/integration/` (the integration runner's include;
 * `./setup` truncates the tenant tables before each test).
 */
import './setup';
import { getTestDb } from './setup';

import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { sql, type SQL } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../../db';
import { actionIntents, aiAgentRuns, aiAgents } from '../../db/schema';
import type { NewActionIntent } from '../../db/schema/actionIntents';
import {
  checkFixWatchPhase1,
  checkFixWatchPhase2,
  createSweepFixWatchRow,
} from '../../services/aiAgents/fixWatch';
import { decideWispRestartRelease, readNewestServiceSample } from '../../services/wisp/serviceChecks';
import {
  decideWispPhase1,
  decideWispPhase2,
  loadWispWatchTarget,
  readWispPhase1Evidence,
  readWispPhase2Evidence,
  WISP_VERDICT_SETTLE_SECONDS,
} from '../../services/wisp/serviceVerification';
import { recoverStrandedFixWatches } from '../../jobs/fixWatchWorker';
import { createOrganization, createPartner, createSite, createUser } from './db-utils';

const OP_KEY = 'manage_services:restart';
const EFFECT_KEY = `sha256:${'b'.repeat(64)}`;
/** Every seeded attempt is moved this far into the past (see the header). */
const DEFAULT_BACKDATE = '4 hours';

interface World {
  orgId: string;
  partnerId: string;
  userId: string;
  agentId: string;
  deviceId: string;
}

interface Attempt {
  intentId: string;
  runId: string;
  watchId: string;
  name: string;
  world: World;
}

type Anchor = 'claim' | 'done' | 'rec' | 'due';
type Status = 'running' | 'stopped' | 'error' | 'not_found';

async function seedWorld(osType: 'windows' | 'linux' = 'windows'): Promise<World> {
  const adminDb = getTestDb();
  const partner = await createPartner();
  const org = await createOrganization({ partnerId: partner.id });
  const site = await createSite({ orgId: org.id });
  const user = await createUser({ partnerId: partner.id, orgId: org.id, email: `wisp-watch-${randomUUID()}@example.com` });
  const id8 = randomUUID().slice(0, 8);
  const [device] = (await adminDb.execute(sql`
    INSERT INTO devices (org_id, site_id, agent_id, hostname, os_type, os_version, architecture, agent_version)
    VALUES (${org.id}, ${site.id}, ${`agent-${randomUUID()}`}, ${`wisp-watch-${id8}`}, ${osType}, '1', 'amd64', '2.0.0')
    RETURNING id
  `)) as unknown as Array<{ id: string }>;
  const [agent] = await withSystemDbAccessContext(() =>
    db
      .insert(aiAgents)
      .values({ orgId: org.id, partnerId: null, kind: 'triage', name: 'Wisp watch', createdBy: user.id })
      .returning({ id: aiAgents.id }),
  );
  return { orgId: org.id, partnerId: partner.id, userId: user.id, agentId: agent!.id, deviceId: device!.id };
}

/** One run and one intent row under it, inserted in system scope. */
async function seedIntentRow(w: World, name: string, over: Partial<NewActionIntent>): Promise<{ intentId: string; runId: string }> {
  return withSystemDbAccessContext(async () => {
    const [run] = await db
      .insert(aiAgentRuns)
      .values({
        agentId: w.agentId,
        orgId: w.orgId,
        triggerKind: 'alert',
        dedupeKey: `wisp-watch-${randomUUID()}`,
        modeAtStart: 'shadow',
        // Recipients resolve to nobody: the recurrence notice runs and sends nothing.
        policySnapshot: { schemaVersion: 1, effective: { recipients: { userIds: [], roleIds: [] } } } as never,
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
      arguments: { deviceId: w.deviceId, action: 'restart', serviceName: name },
      argumentDigest: 'b'.repeat(64),
      targetSummary: 'Restart a service',
      impactSummary: 'The service restarts',
      reason: 'Wisp fix-watch fixture',
      riskTier: 3,
      idempotencyKey: `wisp-proposal:${run!.id}:0`,
      correlationId: randomUUID(),
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
      scopeKind: 'device',
      scopeDeviceId: w.deviceId,
      decidedByUserId: w.userId,
      ...over,
    };
    const [row] = await db.insert(actionIntents).values(values).returning({ id: actionIntents.id });
    return { intentId: row!.id, runId: run!.id };
  });
}

/** The watch exactly as the release worker opens it from the claimed row. */
async function openWatch(w: World, intentId: string, runId: string, name: string): Promise<string> {
  const watchId = await withSystemDbAccessContext(() =>
    createSweepFixWatchRow({
      intentId,
      orgId: w.orgId,
      runId,
      agentId: w.agentId,
      deviceId: w.deviceId,
      subjectKind: 'service_down',
      subjectKey: name.slice(0, 200),
      opKey: OP_KEY,
    }),
  );
  expect(watchId).toBeTruthy();
  return watchId!;
}

/** Moves every timestamp of one attempt (intent and watch) back by `by`, triggers off. */
async function backdate(intentId: string, watchId: string, by: string): Promise<void> {
  await getTestDb().transaction(async (tx) => {
    await tx.execute(sql`SET LOCAL session_replication_role = replica`);
    await tx.execute(sql`
      UPDATE action_intents
         SET execution_started_at = execution_started_at - ${by}::interval,
             executed_at = executed_at - ${by}::interval,
             status_changed_at = status_changed_at - ${by}::interval,
             created_at = created_at - ${by}::interval
       WHERE id = ${intentId}`);
    await tx.execute(sql`
      UPDATE ai_agent_fix_watches
         SET created_at = created_at - ${by}::interval
       WHERE id = ${watchId}`);
  });
}

/**
 * A completed, dispatched Wisp restart of `name`, claimed two minutes before
 * it completed, with its watch, all moved `backdate` into the past.
 */
async function seedAttempt(
  w: World,
  opts: { name?: string; backdate?: string | null } = {},
): Promise<Attempt> {
  const name = opts.name ?? `Svc-${randomUUID().slice(0, 8)}`;
  const { intentId, runId } = await seedIntentRow(w, name, {
    status: 'executing',
    executionStartedAt: sql`now() - interval '2 minutes'` as unknown as Date,
    triggerKind: 'wisp_assessment',
    assessmentAutonomy: 'ask',
    assessmentAutonomyReason: 'grant_live:ask',
    wispOpKey: OP_KEY,
    wispEffectKey: EFFECT_KEY,
  });
  // The release worker's terminal transition: system scope, one statement,
  // disposition with the status change (the lifecycle trigger requires it).
  await withSystemDbAccessContext(() =>
    db.execute(sql`UPDATE action_intents
                      SET status = 'completed', executed_at = now(), wisp_dispatch = 'dispatched'
                    WHERE id = ${intentId}`),
  );
  const watchId = await openWatch(w, intentId, runId, name);
  const by = opts.backdate === undefined ? DEFAULT_BACKDATE : opts.backdate;
  if (by) await backdate(intentId, watchId, by);
  return { intentId, runId, watchId, name, world: w };
}

function anchorSql(a: Attempt, anchor: Anchor): SQL {
  switch (anchor) {
    case 'claim':
      return sql`(SELECT execution_started_at FROM action_intents WHERE id = ${a.intentId})`;
    case 'done':
      return sql`(SELECT status_changed_at FROM action_intents WHERE id = ${a.intentId})`;
    case 'rec':
      return sql`(SELECT recovery_observed_at FROM ai_agent_fix_watches WHERE id = ${a.watchId})`;
    case 'due':
      return sql`(SELECT due_at FROM ai_agent_fix_watches WHERE id = ${a.watchId})`;
  }
}

/**
 * One check row, ingested `offsetSec` seconds from an anchor, computed in SQL
 * and stored the way the heartbeat's `DEFAULT now()` stores it: the writing
 * session's wall-clock time. `zone` runs the writer in that session time zone
 * (default: the test connection's, UTC).
 */
async function row(
  a: Attempt,
  status: Status,
  anchor: Anchor,
  offsetSec: number,
  opts: { name?: string; watchType?: 'service' | 'process'; zone?: string; autoRestartSucceeded?: boolean } = {},
): Promise<void> {
  const insert = sql`
    INSERT INTO service_process_check_results
      (org_id, device_id, watch_type, name, status, auto_restart_attempted, auto_restart_succeeded, "timestamp")
    VALUES (
      ${a.world.orgId}, ${a.world.deviceId},
      ${opts.watchType ?? 'service'}::monitoring_watch_type,
      ${opts.name ?? a.name},
      ${status}::check_result_status,
      ${opts.autoRestartSucceeded !== undefined},
      ${opts.autoRestartSucceeded ?? null}::boolean,
      CAST((${anchorSql(a, anchor)}) + make_interval(secs => ${offsetSec}::double precision) AS timestamp)
    )`;
  await getTestDb().transaction(async (tx) => {
    if (opts.zone) await tx.execute(sql.raw(`SET LOCAL TIME ZONE '${opts.zone}'`));
    await tx.execute(insert);
  });
}

/** `fn` in a system transaction whose session time zone is `zone` (the reader's frame). */
function inZone<T>(zone: string, fn: () => Promise<T>): Promise<T> {
  return withSystemDbAccessContext(async () => {
    await db.execute(sql.raw(`SET LOCAL TIME ZONE '${zone}'`));
    return fn();
  });
}

/** The stopped row that admitted the release: ingested before the claim. */
async function proof(a: Attempt, name?: string): Promise<void> {
  await row(a, 'stopped', 'claim', -300, { name });
}

/** Proof, then the pre-command sample and a later pass's running row → phase 1 records recovery at done + 60 s. */
async function recover(a: Attempt, name?: string): Promise<void> {
  await proof(a, name);
  await row(a, 'running', 'done', 1, { name });
  await row(a, 'running', 'done', 60, { name });
  await expect(checkFixWatchPhase1(a.watchId)).resolves.toEqual({ action: 'recovered' });
}

async function watchOf(a: Attempt): Promise<{ state: string; recAtDonePlus: number | null; holdMinutes: number | null }> {
  const [r] = (await getTestDb().execute(sql`
    SELECT w.state,
           extract(epoch from (w.recovery_observed_at - i.status_changed_at))::float8 AS rec_at_done_plus,
           (extract(epoch from (w.due_at - w.recovery_observed_at)) / 60)::float8 AS hold_minutes
      FROM ai_agent_fix_watches w
      JOIN action_intents i ON i.id = w.intent_id
     WHERE w.id = ${a.watchId}`)) as unknown as Array<{ state: string; rec_at_done_plus: number | null; hold_minutes: number | null }>;
  return {
    state: r!.state,
    recAtDonePlus: r!.rec_at_done_plus === null ? null : Number(r!.rec_at_done_plus),
    holdMinutes: r!.hold_minutes === null ? null : Number(r!.hold_minutes),
  };
}

async function verdictOf(a: Attempt): Promise<{ verification: string | null; stamped: boolean }> {
  const [r] = (await getTestDb().execute(sql`
    SELECT wisp_verification, wisp_verified_at IS NOT NULL AS stamped FROM action_intents WHERE id = ${a.intentId}`,
  )) as unknown as Array<{ wisp_verification: string | null; stamped: boolean }>;
  return { verification: r!.wisp_verification, stamped: r!.stamped };
}

async function evidenceOf(a: Attempt): Promise<string[]> {
  const rows = (await getTestDb().execute(sql`
    SELECT metric FROM ai_agent_op_evidence
     WHERE org_id = ${a.world.orgId} AND source_kind = 'watch' AND source_id LIKE ${`${a.watchId}%`}
     ORDER BY metric`)) as unknown as Array<{ metric: string }>;
  return rows.map((r) => r.metric);
}

async function expectVerdict(a: Attempt, state: string, verification: string, evidence: string[]): Promise<void> {
  expect((await watchOf(a)).state).toBe(state);
  expect(await verdictOf(a)).toEqual({ verification, stamped: true });
  expect(await evidenceOf(a)).toEqual(evidence);
}

async function targetOf(a: Attempt) {
  const t = await withSystemDbAccessContext(() =>
    loadWispWatchTarget({ id: a.watchId, orgId: a.world.orgId, intentId: a.intentId }));
  return t!;
}

/** Deletes this attempt's rows older than the claim, as an age-based retention purge would. */
async function purgeBeforeClaim(a: Attempt): Promise<void> {
  await getTestDb().execute(sql`
    DELETE FROM service_process_check_results
     WHERE device_id = ${a.world.deviceId} AND name = ${a.name}
       AND "timestamp" < CAST(${anchorSql(a, 'claim')} AS timestamp)`);
}

describe('recovery needs a running observation provably after the command (R4)', () => {
  it('pre-command running sample ingested late', async () => {
    const w = await seedWorld();
    const a = await seedAttempt(w);
    await proof(a);
    // The pass that observed this may have started before the command
    // completed; it is ingested 1 s after C. Not recovery.
    await row(a, 'running', 'done', 1);
    await expect(checkFixWatchPhase1(a.watchId)).resolves.toEqual({ action: 'still_pending' });
    expect((await watchOf(a)).state).toBe('pending');

    // A row from a later pass: ingested more than 30 s after the first one.
    await row(a, 'running', 'done', 45);
    await expect(checkFixWatchPhase1(a.watchId)).resolves.toEqual({ action: 'recovered' });
    const watch = await watchOf(a);
    expect(watch.state).toBe('watching');
    // recovery_observed_at is that row's ingestion time, due_at 60 min later, both from SQL.
    expect(watch.recAtDonePlus).toBe(45);
    expect(watch.holdMinutes).toBe(60);
  });

  it('a retried duplicate of a pre-command sample is not recovery', async () => {
    const w = await seedWorld();
    const a = await seedAttempt(w);
    await proof(a);
    // The agent's send retried after the server had committed the batch: the
    // same observation, ingested twice inside the 15-second send window.
    await row(a, 'running', 'done', 1);
    await row(a, 'running', 'done', 6);
    await expect(checkFixWatchPhase1(a.watchId)).resolves.toEqual({ action: 'still_pending' });
    expect((await watchOf(a)).state).toBe('pending');
    expect(await verdictOf(a)).toEqual({ verification: null, stamped: false });
  });

  it('recovery is the second running row after C, more than 30 s after the first', async () => {
    const w = await seedWorld();

    // An inspection error, then one running row more than 30 s later: one
    // running observation, which may predate the command. Not recovery.
    const errorThenRunning = await seedAttempt(w);
    await proof(errorThenRunning);
    await row(errorThenRunning, 'error', 'done', 1);
    await row(errorThenRunning, 'running', 'done', 32);
    await expect(checkFixWatchPhase1(errorThenRunning.watchId)).resolves.toEqual({ action: 'still_pending' });
    expect((await watchOf(errorThenRunning)).state).toBe('pending');

    // One running row alone.
    const one = await seedAttempt(w);
    await proof(one);
    await row(one, 'running', 'done', 1);
    await expect(checkFixWatchPhase1(one.watchId)).resolves.toEqual({ action: 'still_pending' });

    // Two running rows 5 s apart (one observation, re-sent).
    const fiveApart = await seedAttempt(w);
    await proof(fiveApart);
    await row(fiveApart, 'running', 'done', 1);
    await row(fiveApart, 'running', 'done', 6);
    await expect(checkFixWatchPhase1(fiveApart.watchId)).resolves.toEqual({ action: 'still_pending' });

    // Two running rows more than 30 s apart: recovery at the second.
    const twoPasses = await seedAttempt(w);
    await proof(twoPasses);
    await row(twoPasses, 'error', 'done', 1);
    await row(twoPasses, 'running', 'done', 32);
    await row(twoPasses, 'running', 'done', 70);
    await expect(checkFixWatchPhase1(twoPasses.watchId)).resolves.toEqual({ action: 'recovered' });
    expect((await watchOf(twoPasses)).recAtDonePlus).toBe(70);
  });

  it('self-recovery', async () => {
    const w = await seedWorld();
    const a = await seedAttempt(w);
    await proof(a);
    // Running between the claim and C: the service may have come back on its own.
    await row(a, 'running', 'claim', 10);
    await row(a, 'running', 'done', 1);
    await row(a, 'running', 'done', 60);
    await expect(checkFixWatchPhase1(a.watchId)).resolves.toEqual({ action: 'inconclusive' });
    await expectVerdict(a, 'inconclusive', 'unknown', []);
  });

  it('a stopped row the monitor restarted itself, between the claim and C, is self-recovery', async () => {
    const w = await seedWorld();
    const a = await seedAttempt(w);
    await proof(a);
    // The agent's monitor saw the service stopped and restarted it on its own
    // while the command was in flight: the service came back without it.
    await row(a, 'stopped', 'claim', 10, { autoRestartSucceeded: true });
    await row(a, 'running', 'done', 1);
    await row(a, 'running', 'done', 60);
    await expect(checkFixWatchPhase1(a.watchId)).resolves.toEqual({ action: 'inconclusive' });
    await expectVerdict(a, 'inconclusive', 'unknown', []);

    // Control: a failed local restart between the claim and C is not self-recovery.
    const failed = await seedAttempt(w);
    await proof(failed);
    await row(failed, 'stopped', 'claim', 10, { autoRestartSucceeded: false });
    await row(failed, 'running', 'done', 1);
    await row(failed, 'running', 'done', 60);
    await expect(checkFixWatchPhase1(failed.watchId)).resolves.toEqual({ action: 'recovered' });
  });

  it('inspection error is not evidence', async () => {
    const w = await seedWorld();

    // Only `error` rows after C: no recovery, and at the phase-1 deadline → unknown.
    const onlyErrors = await seedAttempt(w, { backdate: '26 hours' });
    await proof(onlyErrors);
    await row(onlyErrors, 'error', 'done', 1);
    await row(onlyErrors, 'error', 'done', 60);
    await row(onlyErrors, 'error', 'done', 120);
    await expect(checkFixWatchPhase1(onlyErrors.watchId)).resolves.toEqual({ action: 'timed_out' });
    await expectVerdict(onlyErrors, 'inconclusive', 'unknown', []);

    // An `error` row inside the hold window is not a recurrence.
    const errorInWindow = await seedAttempt(w);
    await recover(errorInWindow);
    await row(errorInWindow, 'error', 'rec', 600);
    await row(errorInWindow, 'not_found', 'rec', 900);
    await row(errorInWindow, 'running', 'due', -300);
    await expect(checkFixWatchPhase2(errorInWindow.watchId)).resolves.toEqual({ action: 'held_qualified' });
    await expectVerdict(errorInWindow, 'held_qualified', 'held', ['verified']);
  });

  it('a process watch named like the service is ignored', async () => {
    const w = await seedWorld();
    const a = await seedAttempt(w);
    await proof(a);
    await row(a, 'running', 'done', 1, { watchType: 'process' });
    await row(a, 'running', 'done', 60, { watchType: 'process' });
    await expect(checkFixWatchPhase1(a.watchId)).resolves.toEqual({ action: 'still_pending' });

    await row(a, 'running', 'done', 61);
    await row(a, 'running', 'done', 120);
    await expect(checkFixWatchPhase1(a.watchId)).resolves.toEqual({ action: 'recovered' });
    await row(a, 'stopped', 'rec', 600, { watchType: 'process' });
    await row(a, 'running', 'due', -300);
    await expect(checkFixWatchPhase2(a.watchId)).resolves.toEqual({ action: 'held_qualified' });
    await expectVerdict(a, 'held_qualified', 'held', ['verified']);
  });
});

describe('the hold window (recovery, due_at]', () => {
  it('a stopped row inside the window → did_not_hold', async () => {
    const w = await seedWorld();
    const inside = await seedAttempt(w);
    await recover(inside);
    await row(inside, 'stopped', 'rec', 1200);
    await row(inside, 'running', 'due', -300);
    await expect(checkFixWatchPhase2(inside.watchId)).resolves.toEqual({ action: 'recurred' });
    await expectVerdict(inside, 'recurred', 'did_not_hold', ['recurred']);

    // The window's upper bound is inclusive.
    const atDue = await seedAttempt(w);
    await recover(atDue);
    await row(atDue, 'running', 'due', -300);
    await row(atDue, 'stopped', 'due', 0);
    await expect(checkFixWatchPhase2(atDue.watchId)).resolves.toEqual({ action: 'recurred' });
    await expectVerdict(atDue, 'recurred', 'did_not_hold', ['recurred']);
  });

  it('a stopped row inside the window that the monitor restarted itself is still a recurrence', async () => {
    const w = await seedWorld();
    const a = await seedAttempt(w);
    await recover(a);
    // The service went down after recovery; the local restart does not undo that.
    await row(a, 'stopped', 'rec', 1200, { autoRestartSucceeded: true });
    await row(a, 'running', 'due', -300);
    await expect(checkFixWatchPhase2(a.watchId)).resolves.toEqual({ action: 'recurred' });
    await expectVerdict(a, 'recurred', 'did_not_hold', ['recurred']);
  });

  it('a stopped row only after due_at → held', async () => {
    const w = await seedWorld();
    const a = await seedAttempt(w);
    await recover(a);
    await row(a, 'running', 'due', -300);
    // Rows after due_at are never read: the service stopping later is a new outage.
    await row(a, 'stopped', 'due', 1);
    await row(a, 'stopped', 'due', 1800);
    await expect(checkFixWatchPhase2(a.watchId)).resolves.toEqual({ action: 'held_qualified' });
    await expectVerdict(a, 'held_qualified', 'held', ['verified']);
  });

  it('no row within freshness of due_at → unknown', async () => {
    const w = await seedWorld();
    const stale = await seedAttempt(w);
    await recover(stale);
    // 55 minutes before due_at: older than SWEEP_PROBE_FRESHNESS_MS (30 min).
    await row(stale, 'running', 'rec', 300);
    await expect(checkFixWatchPhase2(stale.watchId)).resolves.toEqual({ action: 'inconclusive' });
    await expectVerdict(stale, 'inconclusive', 'unknown', []);

    // Exactly SWEEP_PROBE_FRESHNESS_MS before due_at is still fresh.
    const edge = await seedAttempt(w);
    await recover(edge);
    await row(edge, 'running', 'due', -1800);
    await expect(checkFixWatchPhase2(edge.watchId)).resolves.toEqual({ action: 'held_qualified' });
    await expectVerdict(edge, 'held_qualified', 'held', ['verified']);
  });

  it('a phase-2 job three hours late gives the same verdict', async () => {
    const w = await seedWorld();
    // due_at is about three hours ago (the attempt is moved four hours back).
    const a = await seedAttempt(w);
    await recover(a);
    await row(a, 'stopped', 'rec', 1200);
    await row(a, 'running', 'due', -300);
    // Everything ingested since due_at says running; a late job that read the
    // newest sample would call this held.
    await row(a, 'running', 'due', 60);
    await row(a, 'running', 'due', 7200);
    await expect(checkFixWatchPhase2(a.watchId)).resolves.toEqual({ action: 'recurred' });
    await expectVerdict(a, 'recurred', 'did_not_hold', ['recurred']);
  });
});

describe('the clock is the writing session\'s time zone (a non-UTC database)', () => {
  // A database whose default time zone is not UTC stores the heartbeat's
  // `DEFAULT now()` as local wall-clock time. Writer and reader here run in
  // the same non-UTC zone (the API's sessions all take the database default).
  // Fixed-offset zones, so the result never depends on a DST change.
  const ZONES = ['Asia/Tokyo', 'Etc/GMT+5'];

  /** Phase 1 read and decided in `zone`, then stored the way fixWatch stores a recovery. */
  async function recoverInZone(a: Attempt, zone: string): Promise<void> {
    await row(a, 'stopped', 'claim', -300, { zone });
    await row(a, 'running', 'done', 1, { zone });
    await row(a, 'running', 'done', 60, { zone });
    const target = await targetOf(a);
    const decision = decideWispPhase1(await inZone(zone, () => readWispPhase1Evidence(target, 24)));
    expect(decision.kind, `phase 1 in ${zone}`).toBe('recovered');
    const recoveryAt = (decision as { recoveryAt: string }).recoveryAt;
    await withSystemDbAccessContext(() => db.execute(sql`
      UPDATE ai_agent_fix_watches
         SET state = 'watching',
             recovery_observed_at = ${recoveryAt}::timestamptz,
             due_at = ${recoveryAt}::timestamptz + interval '60 minutes'
       WHERE id = ${a.watchId}`));
    expect((await watchOf(a)).recAtDonePlus, `recovery is the second running row in ${zone}`).toBe(60);
  }

  for (const zone of ZONES) {
    it(`${zone}: phase 1 places every row on the right side of the claim and C`, async () => {
      const w = await seedWorld();
      await recoverInZone(await seedAttempt(w), zone);

      // A running row between the claim and C is still self-recovery.
      const self = await seedAttempt(w);
      await row(self, 'stopped', 'claim', -300, { zone });
      await row(self, 'running', 'claim', 10, { zone });
      await row(self, 'running', 'done', 1, { zone });
      await row(self, 'running', 'done', 60, { zone });
      expect(decideWispPhase1(await inZone(zone, async () => readWispPhase1Evidence(await targetOf(self), 24))))
        .toEqual({ kind: 'unknown', reason: 'self_recovered' });
    });

    it(`${zone}: phase 2 grades the hold window`, async () => {
      const w = await seedWorld();

      const held = await seedAttempt(w);
      await recoverInZone(held, zone);
      await row(held, 'running', 'due', -300, { zone });
      await row(held, 'stopped', 'due', 60, { zone });
      expect(decideWispPhase2(await inZone(zone, async () => readWispPhase2Evidence(await targetOf(held)))))
        .toEqual({ kind: 'held' });

      const recurred = await seedAttempt(w);
      await recoverInZone(recurred, zone);
      await row(recurred, 'stopped', 'rec', 1200, { zone });
      await row(recurred, 'running', 'due', -300, { zone });
      expect(decideWispPhase2(await inZone(zone, async () => readWispPhase2Evidence(await targetOf(recurred)))))
        .toEqual({ kind: 'did_not_hold' });
    });
  }
});

describe('a window across which the database zone\'s UTC offset changes is not graded', () => {
  // America/New_York falls back at 2026-11-01 06:00 UTC (02:00 EDT → 01:00
  // EST): every local time from 01:00 to 02:00 happens twice, so the column
  // (local wall clock, no offset) cannot order rows from the two hours.
  // Writer and reader both run in that zone. The control is the same instants
  // and rows in Etc/GMT+5 (EST all year, no offset change): graded as usual,
  // whatever the real clock reads when the suite runs.
  const ZONE = 'America/New_York';
  const STEADY = 'Etc/GMT+5';

  /**
   * Pins one attempt to absolute instants, triggers off: claimed at `claim`,
   * completed (C) two minutes later; with `rec`, the watch is `watching` with
   * recovery at `rec` and due_at = rec + 60 min.
   */
  async function pin(a: Attempt, at: { claim: string; rec?: string }): Promise<void> {
    await getTestDb().transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL session_replication_role = replica`);
      await tx.execute(sql`
        UPDATE action_intents
           SET created_at = ${at.claim}::timestamptz - interval '1 minute',
               execution_started_at = ${at.claim}::timestamptz,
               executed_at = ${at.claim}::timestamptz + interval '2 minutes',
               status_changed_at = ${at.claim}::timestamptz + interval '2 minutes'
         WHERE id = ${a.intentId}`);
      await tx.execute(sql`
        UPDATE ai_agent_fix_watches
           SET created_at = ${at.claim}::timestamptz + interval '2 minutes'
         WHERE id = ${a.watchId}`);
      if (at.rec) {
        await tx.execute(sql`
          UPDATE ai_agent_fix_watches
             SET state = 'watching',
                 recovery_observed_at = ${at.rec}::timestamptz,
                 due_at = ${at.rec}::timestamptz + interval '60 minutes'
           WHERE id = ${a.watchId}`);
      }
    });
  }

  /**
   * The admitting stop before the claim; recovery; the service stopping ten
   * minutes after recovery (inside the true hold window); a running row five
   * minutes before due_at.
   */
  async function holdWindowRows(a: Attempt, zone: string): Promise<void> {
    await row(a, 'stopped', 'claim', -300, { zone });
    await row(a, 'running', 'rec', 0, { zone });
    await row(a, 'stopped', 'rec', 600, { zone });
    await row(a, 'running', 'due', -300, { zone });
  }

  it('phase 2: a hold window across the fall-back is unknown, never held', async () => {
    const w = await seedWorld();
    const at = { claim: '2026-11-01 04:00:00+00', rec: '2026-11-01 05:45:00+00' };

    const control = await seedAttempt(w);
    await pin(control, at);
    await holdWindowRows(control, STEADY);
    expect(decideWispPhase2(await inZone(STEADY, async () => readWispPhase2Evidence(await targetOf(control)))))
      .toEqual({ kind: 'did_not_hold' });

    // Recovery 05:45 UTC = 01:45 EDT and due_at 06:45 UTC = 01:45 EST: the
    // same local time, so (recovery, due_at] is empty on the column's scale
    // and the stop at 01:55 EDT is never seen.
    const shifted = await seedAttempt(w);
    await pin(shifted, at);
    await holdWindowRows(shifted, ZONE);
    expect(decideWispPhase2(await inZone(ZONE, async () => readWispPhase2Evidence(await targetOf(shifted)))))
      .toEqual({ kind: 'unknown', reason: 'zone_offset_changed' });
  });

  it('phase 1: running rows from the first 01:xx hour, before the claim, are not recovery', async () => {
    const w = await seedWorld();
    const at = { claim: '2026-11-01 06:05:00+00' };
    // Running at 01:40 and 01:50 EDT, then the stop that admitted the release
    // at 01:00 EST; claimed at 01:05 EST. No running row follows the command.
    async function rows(a: Attempt, zone: string): Promise<void> {
      await row(a, 'running', 'claim', -1500, { zone });
      await row(a, 'running', 'claim', -900, { zone });
      await row(a, 'stopped', 'claim', -300, { zone });
    }

    const control = await seedAttempt(w);
    await pin(control, at);
    await rows(control, STEADY);
    expect(decideWispPhase1(await inZone(STEADY, async () => readWispPhase1Evidence(await targetOf(control), 24))))
      .toEqual({ kind: 'timed_out' });

    // Stored as 01:40 and 01:50: after C (01:07 EST) on the column's scale.
    // Claim and C are both EST, so only a window reaching back before the
    // claim sees the offset change.
    const shifted = await seedAttempt(w);
    await pin(shifted, at);
    await rows(shifted, ZONE);
    expect(decideWispPhase1(await inZone(ZONE, async () => readWispPhase1Evidence(await targetOf(shifted), 24))))
      .toEqual({ kind: 'unknown', reason: 'zone_offset_changed' });
  });
});

describe('retention (R5)', () => {
  it('retention reaching into the window yields unknown, never held', async () => {
    const w = await seedWorld();

    // The running endpoint survives; the proof row older than the window does not.
    const purged = await seedAttempt(w);
    await recover(purged);
    await row(purged, 'running', 'due', -300);
    await purgeBeforeClaim(purged);
    await expect(checkFixWatchPhase2(purged.watchId)).resolves.toEqual({ action: 'inconclusive' });
    await expectVerdict(purged, 'inconclusive', 'unknown', []);

    // The same rows with the proof present → the real verdict.
    const intact = await seedAttempt(w);
    await recover(intact);
    await row(intact, 'running', 'due', -300);
    await expect(checkFixWatchPhase2(intact.watchId)).resolves.toEqual({ action: 'held_qualified' });
    await expectVerdict(intact, 'held_qualified', 'held', ['verified']);

    // Phase 1 reads the proof too: no row before the claim → no recovery.
    const noProof = await seedAttempt(w);
    await row(noProof, 'running', 'done', 1);
    await row(noProof, 'running', 'done', 60);
    await expect(checkFixWatchPhase1(noProof.watchId)).resolves.toEqual({ action: 'inconclusive' });
    await expectVerdict(noProof, 'inconclusive', 'unknown', []);

    // A stamped did_not_hold survives a later purge of every row.
    const recurred = await seedAttempt(w);
    await recover(recurred);
    await row(recurred, 'stopped', 'rec', 1200);
    await expect(checkFixWatchPhase2(recurred.watchId)).resolves.toEqual({ action: 'recurred' });
    await getTestDb().execute(sql`DELETE FROM service_process_check_results WHERE device_id = ${w.deviceId} AND name = ${recurred.name}`);
    await expect(checkFixWatchPhase2(recurred.watchId)).resolves.toEqual({ action: 'not_found' });
    await expectVerdict(recurred, 'recurred', 'did_not_hold', ['recurred']);
  });
});

describe('a lost job', () => {
  it('a lost watching job is evaluated by recover', async () => {
    const w = await seedWorld();
    // Phase 1 recorded recovery and the phase-2 job was lost: due_at is ~3 h ago.
    const lost = await seedAttempt(w);
    await recover(lost);
    await row(lost, 'running', 'due', -300);

    // A watch still inside its hold window: due_at is in the future.
    const current = await seedAttempt(w, { backdate: null });
    await proof(current);
    await row(current, 'running', 'done', 1);
    await row(current, 'running', 'done', 60);
    await expect(checkFixWatchPhase1(current.watchId)).resolves.toEqual({ action: 'recovered' });
    // A phase-2 job that runs before due_at evaluates nothing and leaves the watch for recover.
    await expect(checkFixWatchPhase2(current.watchId)).resolves.toEqual({ action: 'not_due' });

    await recoverStrandedFixWatches();

    await expectVerdict(lost, 'held_qualified', 'held', ['verified']);
    expect((await watchOf(current)).state).toBe('watching');
    expect(await verdictOf(current)).toEqual({ verification: null, stamped: false });
  });
});

describe('phase 2 waits for heartbeats still committing at due_at', () => {
  // A check row's "timestamp" is its inserting transaction's START, so a row
  // stamped at or before due_at may commit after due_at. Phase 2 decides only
  // once due_at + WISP_VERDICT_SETTLE_SECONDS has passed.
  // recover() records recovery at done + 60 s, so due_at = done + 61 min; the
  // attempt is moved back by 61 min + X, which puts due_at X ago (a little
  // more by the time phase 2 runs).
  it('due + 30 s → not_due, the watch stays watching; due + 121 s → verdict', async () => {
    expect(WISP_VERDICT_SETTLE_SECONDS).toBe(120);
    const w = await seedWorld();

    const early = await seedAttempt(w, { backdate: '61 minutes 30 seconds' });
    await recover(early);
    await row(early, 'running', 'due', -300);
    await expect(checkFixWatchPhase2(early.watchId)).resolves.toEqual({ action: 'not_due' });
    expect((await watchOf(early)).state).toBe('watching');
    expect(await verdictOf(early)).toEqual({ verification: null, stamped: false });
    expect(await evidenceOf(early)).toEqual([]);

    const settled = await seedAttempt(w, { backdate: '63 minutes 1 second' });
    await recover(settled);
    await row(settled, 'running', 'due', -300);
    await expect(checkFixWatchPhase2(settled.watchId)).resolves.toEqual({ action: 'held_qualified' });
    await expectVerdict(settled, 'held_qualified', 'held', ['verified']);
  });
});

describe('service-check reads stay on the (device_id, name, "timestamp") index', () => {
  /**
   * What this transaction has read from the check table so far: heap tuples
   * (sequential + index fetches) and blocks requested from the table and all
   * of its indexes. The per-transaction counters make the cost of one read
   * measurable without a plan. A read that cannot use the
   * (device_id, name, "timestamp") index walks every index entry (or heap
   * row) the device keeps: ~200k entries, over a thousand blocks.
   */
  async function readCost(): Promise<{ tuples: number; blocks: number }> {
    const [r] = (await db.execute(sql`
      SELECT (pg_stat_get_xact_tuples_returned(t.oid) + pg_stat_get_xact_tuples_fetched(t.oid))::bigint AS tuples,
             (pg_stat_get_xact_blocks_fetched(t.oid)
               + (SELECT coalesce(sum(pg_stat_get_xact_blocks_fetched(x.indexrelid)), 0)
                    FROM pg_index x WHERE x.indrelid = t.oid))::bigint AS blocks
        FROM (SELECT 'service_process_check_results'::regclass::oid AS oid) t`)) as unknown as Array<{
      tuples: string | number;
      blocks: string | number;
    }>;
    return { tuples: Number(r!.tuples), blocks: Number(r!.blocks) };
  }

  /** `fn` in its own system transaction (the callers' precondition), with its cost. */
  async function measured<T>(fn: () => Promise<T>): Promise<{ value: T; tuples: number; blocks: number; ms: number }> {
    return withSystemDbAccessContext(async () => {
      // A parallel scan's worker reads are not in this backend's counters;
      // serial plans keep the count whole.
      await db.execute(sql`SET LOCAL max_parallel_workers_per_gather = 0`);
      const before = await readCost();
      const started = performance.now();
      const value = await fn();
      const ms = performance.now() - started;
      const after = await readCost();
      return { value, tuples: after.tuples - before.tuples, blocks: after.blocks - before.blocks, ms };
    });
  }

  it('a busy Windows device: the release read and the verification reads touch a handful of rows', async () => {
    const w = await seedWorld('windows');
    const a = await seedAttempt(w);
    await recover(a);
    await row(a, 'running', 'due', -300);

    // ~14 days of one row a minute for 10 names on this device (201,600 rows):
    // the attempt's service under ANOTHER casing (matched on Windows), ending
    // well before the claim so it does not change the attempt's evidence, and
    // nine other services up to now.
    await getTestDb().execute(sql`
      INSERT INTO service_process_check_results (org_id, device_id, watch_type, name, status, "timestamp")
      SELECT ${w.orgId}, ${w.deviceId}, 'service',
             CASE WHEN s = 0 THEN upper(${a.name}) ELSE 'Other-' || s END,
             CASE WHEN m % 7 = 0 THEN 'stopped' ELSE 'running' END::check_result_status,
             (now() AT TIME ZONE 'UTC') - make_interval(mins => m + CASE WHEN s = 0 THEN 300 ELSE 0 END)
        FROM generate_series(0, 9) s, generate_series(0, 20159) m`);
    // One fresh heartbeat batch reporting the service under two casings at
    // the same ingestion time: on a tie 'stopped' never wins the release read.
    await getTestDb().execute(sql`
      INSERT INTO service_process_check_results (org_id, device_id, watch_type, name, status, "timestamp")
      VALUES (${w.orgId}, ${w.deviceId}, 'service', lower(${a.name}), 'stopped',
              date_trunc('second', now() AT TIME ZONE 'UTC') - interval '1 minute'),
             (${w.orgId}, ${w.deviceId}, 'service', upper(${a.name}), 'running',
              date_trunc('second', now() AT TIME ZONE 'UTC') - interval '1 minute')`);
    await getTestDb().execute(sql`ANALYZE service_process_check_results`);

    const release = await measured(() =>
      readNewestServiceSample({ orgId: w.orgId, deviceId: w.deviceId, serviceName: a.name }));
    expect(release.value).toEqual({ status: 'running', fresh: true, autoRestarted: false, nameRule: 'case_insensitive' });
    expect(decideWispRestartRelease(release.value)).toEqual({ admit: false, errorCode: 'wisp_service_running' });
    expect(release.tuples).toBeLessThan(1_000);
    expect(release.blocks).toBeLessThan(500);
    expect(release.ms).toBeLessThan(1_000);

    const target = await withSystemDbAccessContext(() =>
      loadWispWatchTarget({ id: a.watchId, orgId: w.orgId, intentId: a.intentId }));
    expect(target?.rule).toBe('case_insensitive');

    const phase1 = await measured(() => readWispPhase1Evidence(target!, 24));
    expect(phase1.value).toMatchObject({ windowIntact: true, zoneSteady: true, selfRecovered: false });
    expect(phase1.value?.recoveryAt).not.toBeNull();
    expect(phase1.tuples).toBeLessThan(1_000);
    expect(phase1.blocks).toBeLessThan(500);
    expect(phase1.ms).toBeLessThan(1_000);

    const phase2 = await measured(() => readWispPhase2Evidence(target!));
    expect(phase2.value).toEqual({
      dueReached: true, windowIntact: true, zoneSteady: true, stoppedInWindow: false, freshRunningEndpoint: true,
    });
    expect(phase2.tuples).toBeLessThan(1_000);
    expect(phase2.blocks).toBeLessThan(500);
    expect(phase2.ms).toBeLessThan(1_000);

    // The verdict over the same rows.
    await expect(checkFixWatchPhase2(a.watchId)).resolves.toEqual({ action: 'held_qualified' });
  });
});

describe('the service name (R6)', () => {
  // 255 characters, mixed case: subject_key keeps only the first 200.
  const LONG_NAME = `Svc${'a'.repeat(252)}`;

  it('a 255-character name is graded', async () => {
    expect(LONG_NAME).toHaveLength(255);
    const win = await seedWorld('windows');

    const exact = await seedAttempt(win, { name: LONG_NAME });
    await recover(exact);
    await row(exact, 'running', 'due', -300);
    await expect(checkFixWatchPhase2(exact.watchId)).resolves.toEqual({ action: 'held_qualified' });
    await expectVerdict(exact, 'held_qualified', 'held', ['verified']);

    // Windows service names are case-insensitive.
    const winVariant = await seedAttempt(await seedWorld('windows'), { name: LONG_NAME });
    await recover(winVariant, LONG_NAME.toUpperCase());
    expect((await watchOf(winVariant)).state).toBe('watching');

    // Linux unit names are not: the proof is the exact name, the later rows are a different unit.
    const linux = await seedAttempt(await seedWorld('linux'), { name: LONG_NAME });
    await proof(linux);
    await row(linux, 'running', 'done', 1, { name: LONG_NAME.toUpperCase() });
    await row(linux, 'running', 'done', 60, { name: LONG_NAME.toUpperCase() });
    await expect(checkFixWatchPhase1(linux.watchId)).resolves.toEqual({ action: 'still_pending' });
  });
});

describe('the verdict is stamped with the watch transition', () => {
  it('a forced stamp failure rolls back the watch CAS', async () => {
    const w = await seedWorld();
    const a = await seedAttempt(w);
    await recover(a);
    await row(a, 'running', 'due', -300);

    const fn = `wisp_watch_test_fail_${randomUUID().replace(/-/g, '')}`;
    await getTestDb().execute(sql.raw(`
      CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.id = '${a.intentId}'::uuid AND NEW.wisp_verification IS NOT NULL THEN
          RAISE EXCEPTION 'forced stamp failure';
        END IF;
        RETURN NEW;
      END $$`));
    await getTestDb().execute(sql.raw(
      `CREATE TRIGGER ${fn} BEFORE UPDATE ON action_intents FOR EACH ROW EXECUTE FUNCTION ${fn}()`));
    try {
      await expect(checkFixWatchPhase2(a.watchId)).rejects.toThrow();
      expect((await watchOf(a)).state).toBe('watching');
      expect(await verdictOf(a)).toEqual({ verification: null, stamped: false });
      expect(await evidenceOf(a)).toEqual([]);
    } finally {
      await getTestDb().execute(sql.raw(`DROP TRIGGER IF EXISTS ${fn} ON action_intents`));
      await getTestDb().execute(sql.raw(`DROP FUNCTION IF EXISTS ${fn}()`));
    }

    await expect(checkFixWatchPhase2(a.watchId)).resolves.toEqual({ action: 'held_qualified' });
    await expectVerdict(a, 'held_qualified', 'held', ['verified']);
  });
});

describe('sweep watches are unchanged', () => {
  it('a sweep watch over the same rows behaves as today', async () => {
    const w = await seedWorld();
    const name = `Svc-${randomUUID().slice(0, 8)}`;
    // A completed, non-Wisp intent with the same watch shape on the same device and name.
    const { intentId, runId } = await seedIntentRow(w, name, { status: 'completed', executedAt: new Date() });
    const sweepWatchId = await openWatch(w, intentId, runId, name);
    const wisp = await seedAttempt(w, { name, backdate: null });
    await proof(wisp);

    // One fresh running row: the sweep probe calls that cleared; the Wisp watch needs a later pass.
    await getTestDb().execute(sql`
      INSERT INTO service_process_check_results (org_id, device_id, watch_type, name, status)
      VALUES (${w.orgId}, ${w.deviceId}, 'service', ${name}, 'running')`);
    await expect(checkFixWatchPhase1(sweepWatchId)).resolves.toEqual({ action: 'recovered' });
    await expect(checkFixWatchPhase1(wisp.watchId)).resolves.toEqual({ action: 'still_pending' });

    // Phase 2 of the sweep watch reads the newest fresh sample, at once.
    await expect(checkFixWatchPhase2(sweepWatchId)).resolves.toEqual({ action: 'held_qualified' });
    const [sweepIntent] = (await getTestDb().execute(sql`
      SELECT wisp_verification FROM action_intents WHERE id = ${intentId}`)) as unknown as Array<{ wisp_verification: string | null }>;
    expect(sweepIntent!.wisp_verification).toBeNull();
  });
});
