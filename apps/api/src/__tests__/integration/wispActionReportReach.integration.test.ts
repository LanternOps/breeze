/**
 * #12956 W03b (B26, B25; plan D11, D12; spec §4.7) — what an unattended Wisp
 * restart's report may say, to whom, and when it must say more, on a live
 * database.
 *
 *  - Reach: the post is written only while the grant's CURRENT revision (read
 *    under a lock that a refresh must wait on), the device's membership in the
 *    intent's org and the grant's expiry by DATABASE time all still allow it;
 *    otherwise the audit row alone, with the reason.
 *  - Later facts reach the person: a verdict that lands after the final post,
 *    or a failure learned late, gets one follow-up post (its own dedupe key
 *    and audit id) under a fresh reach check; a verdict already known at
 *    report time is in the final post itself.
 *  - Provenance: the thread timeline returns, for an after-action post, the
 *    structured provenance of the audit row the post was written with.
 *  - The reconciler cannot be starved by rows that keep failing.
 *  - The morning brief counts only restarts the device ran, by outcome time,
 *    once across consecutive briefs.
 *
 * Attempts are created by the REAL `createActionIntent` and decided by the
 * REAL unattended decision (`proposeAndDecide`); the brief's population is
 * seeded with the fixtures' system-scope writes the lifecycle guard accepts.
 *
 * Run (per-worktree test stack up):
 *   cd apps/api && npx vitest run --config vitest.integration.config.ts \
 *     src/__tests__/integration/wispActionReportReach.integration.test.ts
 */
import './setup';
import { getTestDb } from './setup';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';

vi.mock('../../jobs/workerObservability', () => ({ attachWorkerObservability: vi.fn() }));

import { db } from '../../db';
import { actionIntents, aiAgentFixWatches, deviceCommands, wispGrantRevisions, wispGrants } from '../../db/schema';
import { reapStaleExecutingWispIntents } from '../../jobs/intentExpiryReaper';
import { moveDeviceOrgInTransaction } from '../../services/deviceOrgMove/moveDeviceOrgInTransaction';
import { buildBrief } from '../../services/wisp/brief';
import { resolveGrantCeiling } from '../../services/wisp/grantAuthority';
import { listThreadTimeline } from '../../services/wisp/threadTimeline';
import { getOrCreateThread } from '../../services/wisp/threads';
import { wispUnattendedAuditId } from '../../services/wisp/unattendedAudit';
import {
  __setWispActionReportTestHooks,
  reconcileWispActionReports,
  reportWispUnattendedAttempt,
  wispReportAuditId,
} from '../../services/wisp/actionReports';
import { createOrganization, createSite } from './db-utils';
import {
  GRANTOR_PERMISSIONS,
  OP_KEY,
  armActing,
  asSystem,
  authorize,
  claim,
  endAttempt,
  proposeAndDecide,
  runSql,
  seedApprover,
  seedBaseWorld,
  seedIntent,
  seedRun,
  setKill,
  withTriggersOff,
  type UnattendedBaseWorld,
} from './wispUnattendedFixtures';

type World = UnattendedBaseWorld & { threadId: string };

const LATE_FAILURE_SENTENCE =
  'A restart Wisp could not confirm later turned out to have failed, so its permission to act here has ended.';
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

beforeEach(async () => {
  await setKill(false);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  __setWispActionReportTestHooks({});
});

afterAll(async () => {
  const relay = await import('../../services/agentCommandRelay');
  await relay.shutdownAgentCommandRelayQueue();
});

async function q<T>(statement: ReturnType<typeof sql>): Promise<T[]> {
  return (await getTestDb().execute(statement)) as unknown as T[];
}

async function world(): Promise<World> {
  const w = await seedBaseWorld();
  armActing(w.orgId);
  await seedApprover(w);
  const thread = await getOrCreateThread(w.grantId);
  return { ...w, threadId: thread.id };
}

async function readIntent(id: string) {
  const [row] = await asSystem(() => db.select().from(actionIntents).where(eq(actionIntents.id, id)).limit(1));
  return row!;
}

/** A real proposal decided by the real decision, claimed and ended as the release's terminal tail ends it. */
async function ended(w: World, dispatch: 'dispatched' | 'indeterminate' | 'not_dispatched', to: 'completed' | 'failed'): Promise<string> {
  const intentId = await proposeAndDecide(w);
  expect((await readIntent(intentId)).wispUnattendedReason).toBe('authorized');
  await claim(intentId);
  await endAttempt(intentId, dispatch, to);
  return intentId;
}

type PostRow = { id: string; title: string; body: string | null; dedupe_key: string; sections: Array<{ heading: string; lines: string[] }> | null };
const posts = (intentId: string) => q<PostRow>(sql`
  SELECT id, title, body, dedupe_key, sections FROM wisp_thread_posts
   WHERE kind = 'action_report' AND dedupe_key LIKE ${`%${intentId}%`} ORDER BY created_at, id`);

type AuditRow = { id: string; action: string; details: Record<string, unknown> };
const reportAudits = (intentId: string) => q<AuditRow>(sql`
  SELECT id, action, details FROM audit_logs
   WHERE resource_id = ${intentId} AND action LIKE 'action_intent.wisp_%' ORDER BY "timestamp", action`);

async function deviceName(w: World): Promise<string> {
  const [d] = await q<{ display_name: string | null; hostname: string }>(sql`SELECT display_name, hostname FROM devices WHERE id = ${w.deviceId}`);
  return d!.display_name || d!.hostname;
}

/** A grant revision's ceiling snapshot that covers only `orgIds`. */
function snapshotFor(orgIds: string[]) {
  return {
    version: 1,
    permissionKeys: GRANTOR_PERMISSIONS.map((p) => `${p.resource}:${p.action}`),
    orgIds,
    siteIds: null,
    toolAllowlist: null,
    deniedTools: [],
    partnerWide: false,
    assessmentAutonomy: 'act_within_policy',
  };
}

/** A new current revision of the world's grant whose ceiling no longer covers the world's org. */
async function narrowGrant(w: World, revision = 2): Promise<void> {
  const other = await createOrganization({ partnerId: w.partnerId });
  const snapshot = snapshotFor([other.id]);
  await asSystem(async () => {
    const [r] = await db.insert(wispGrantRevisions).values({
      grantId: w.grantId, partnerId: w.partnerId, revision, ceilingSnapshot: snapshot as never,
      factorProof: { method: 'step_up', verifiedAt: new Date().toISOString() },
    }).returning({ id: wispGrantRevisions.id });
    await db.update(wispGrants).set({ currentRevisionId: r!.id }).where(eq(wispGrants.id, w.grantId));
  });
}

/** The verdict as the fix watch's terminal transaction stamps it (the trigger needs the matching watch state). */
async function stampVerdict(w: World, intentId: string, verdict: 'held' | 'did_not_hold' | 'unknown'): Promise<void> {
  const state = { held: 'held_qualified', did_not_hold: 'recurred', unknown: 'inconclusive' }[verdict];
  const intent = await readIntent(intentId);
  await asSystem(() => db.insert(aiAgentFixWatches).values({
    orgId: w.orgId, partnerId: w.partnerId, agentId: w.agentId, runId: intent.requestingAgentRunId!, deviceId: w.deviceId,
    state, sourceKind: 'intent', intentId, opKeys: [OP_KEY],
    recoveryObservedAt: sql`now() - interval '2 hours'` as unknown as Date,
    dueAt: sql`now() - interval '1 hour'` as unknown as Date,
  } as never));
  expect(await asSystem(() => runSql(sql`UPDATE action_intents SET wisp_verification = ${verdict} WHERE id = ${intentId}`))).toBe(1);
}

/** An accepted `failed` result on the attempt's bound command, then the reaper's real late-failure pass. */
async function lateFailure(w: World, intentId: string): Promise<void> {
  const intent = await readIntent(intentId);
  await asSystem(() => db.insert(deviceCommands).values({
    id: intent.wispCommandId!, deviceId: w.deviceId, type: 'restart_service', payload: { name: w.serviceName },
    status: 'failed', result: { status: 'failed', exitCode: 1, stderr: 'service failed to start' },
  } as never));
  await reapStaleExecutingWispIntents();
  const [promotion] = await q<{ revoked_via: string | null }>(sql`
    SELECT revoked_via FROM wisp_operation_promotions WHERE id = ${intent.wispDecisionPromotionId}`);
  expect(promotion?.revoked_via, 'the late failure revoked the promotion').toBe('late_failure');
}

function expectWordsOnly(texts: string[]): void {
  for (const text of texts) {
    expect(text, text).not.toMatch(UUID_RE);
    for (const code of ['manage_services', 'wisp_withdrawn:', 'wisp_not_delivered', 'held_qualified', 'did_not_hold', 'late_failure']) {
      expect(text, text).not.toContain(code);
    }
  }
}

const postText = (p: PostRow) => [p.title, p.body ?? '', ...(p.sections ?? []).flatMap((s) => [s.heading, ...s.lines])];

describe('B26: the post only while the grant, its current revision, the device and the expiry allow it (database time, through the post write)', () => {
  it('a refresh that narrows the grant while the report runs: either it waits for the report, or the report sees it and posts nothing', async () => {
    const w = await world();
    const intentId = await ended(w, 'dispatched', 'completed');
    const other = await createOrganization({ partnerId: w.partnerId });
    const snapshot = snapshotFor([other.id]);
    let narrowed: 'committed' | 'waited' | null = null;
    __setWispActionReportTestHooks({
      // After the report established the grant's current revision, before its reach check and post.
      afterScope: async () => {
        try {
          await getTestDb().transaction(async (tx) => {
            await tx.execute(sql`SET LOCAL lock_timeout = '1s'`);
            await tx.execute(sql`SELECT set_config('breeze.scope', 'system', true)`);
            const [r] = await tx.insert(wispGrantRevisions).values({
              grantId: w.grantId, partnerId: w.partnerId, revision: 2, ceilingSnapshot: snapshot as never,
              factorProof: { method: 'step_up', verifiedAt: new Date().toISOString() },
            }).returning({ id: wispGrantRevisions.id });
            await tx.update(wispGrants).set({ currentRevisionId: r!.id }).where(eq(wispGrants.id, w.grantId));
          });
          narrowed = 'committed';
        } catch (err) {
          const cause = (err as { cause?: { message?: string } }).cause?.message ?? String(err);
          expect(cause).toMatch(/lock timeout/i);
          narrowed = 'waited';
        }
      },
    });
    const result = await reportWispUnattendedAttempt(intentId);
    expect(narrowed).not.toBeNull();
    // A narrowing that committed before the post must suppress it; one that
    // had to wait for the report finds the post written under the old reach.
    expect({ narrowed, suppressed: result.outcome === 'reported' ? result.suppressed : 'not reported' })
      .toEqual({ narrowed: 'waited', suppressed: null });
    expect(await posts(intentId)).toHaveLength(1);
  });

  it('a device moved out of the intent\'s org before the report: audit only, the device never named', async () => {
    const w = await world();
    const intentId = await ended(w, 'dispatched', 'completed');
    const target = await createOrganization({ partnerId: w.partnerId });
    const targetSite = await createSite({ orgId: target.id });
    await asSystem(() => db.transaction((tx) => moveDeviceOrgInTransaction(tx, {
      deviceId: w.deviceId, sourceOrgId: w.orgId, targetOrgId: target.id, targetSiteId: targetSite!.id,
      targetOrgName: 'Target', deviceLinkGroupId: null, acceptCurrencyMismatch: false,
      actor: { userId: w.userId, allowedSiteIds: undefined }, stepUp: null, via: 'generic_move',
    })));
    expect(await reportWispUnattendedAttempt(intentId)).toMatchObject({
      outcome: 'reported', phase: 'final', postId: null, suppressed: 'device_out_of_reach',
    });
    expect(await posts(intentId)).toEqual([]);
    const [audit] = await reportAudits(intentId);
    expect(audit!.details).toMatchObject({ posted: false, suppressed: 'device_out_of_reach' });
  });

  it('a grant that has expired by the database clock posts nothing, whatever the worker clock says', async () => {
    const w = await world();
    const intentId = await ended(w, 'dispatched', 'completed');
    await asSystem(() => runSql(sql`UPDATE wisp_grants SET expires_at = clock_timestamp() - interval '1 second' WHERE id = ${w.grantId}`));
    // The worker's clock runs a minute behind the database's.
    const behind = Date.now() - 60_000;
    vi.spyOn(Date, 'now').mockReturnValue(behind);
    const result = await reportWispUnattendedAttempt(intentId);
    vi.restoreAllMocks();
    expect(result).toMatchObject({ outcome: 'reported', phase: 'final', postId: null, suppressed: 'grant_inactive' });
    expect(await posts(intentId)).toEqual([]);
  });
});

describe('B25/B26: a verdict or a failure learned after the final post reaches the person', () => {
  it('a verdict already known at report time is in the final post, and nothing more is owed', async () => {
    const w = await world();
    const intentId = await ended(w, 'dispatched', 'completed');
    await stampVerdict(w, intentId, 'held');
    expect(await reportWispUnattendedAttempt(intentId)).toMatchObject({ outcome: 'reported', phase: 'final' });
    const [post, ...more] = await posts(intentId);
    expect(more).toEqual([]);
    expect(post!.body).toBe(`Wisp restarted ${w.serviceName} on ${await deviceName(w)}. It stayed running.`);
    expect(post!.body).not.toMatch(/Checking/);
    expect(await reconcileWispActionReports()).toMatchObject({ reported: 0 });
    expect(await posts(intentId)).toHaveLength(1);
  });

  it('a verdict after the final post: one follow-up post with its own key and audit id, under a fresh reach check; a second pass writes nothing', async () => {
    const w = await world();
    const intentId = await ended(w, 'dispatched', 'completed');
    await reportWispUnattendedAttempt(intentId);
    const [first] = await posts(intentId);
    expect(first!.body).toMatch(/Checking that it stays running\.$/);

    await stampVerdict(w, intentId, 'did_not_hold');
    expect(await reportWispUnattendedAttempt(intentId)).toMatchObject({ outcome: 'reported', phase: 'follow_up', suppressed: null });
    const all = await posts(intentId);
    expect(all).toHaveLength(2);
    const followUp = all.find((p) => p.id !== first!.id)!;
    expect(followUp.dedupe_key).toBe(`wisp.action_report:${intentId}:follow_up`);
    expect(followUp.body).toBe(`Wisp restarted ${w.serviceName} on ${await deviceName(w)}, but it did not stay running.`);
    expectWordsOnly(postText(followUp));
    const audits = await reportAudits(intentId);
    expect(audits.map((a) => a.id)).toEqual([
      wispReportAuditId(intentId, 'final'),
      wispUnattendedAuditId(intentId, 'follow_up', 'reported'),
    ]);
    expect(audits[1]!.details).toMatchObject({ phase: 'follow_up', verification: 'did_not_hold', posted: true, initiatedBy: 'policy' });

    expect(await reconcileWispActionReports()).toMatchObject({ reported: 0 });
    expect(await posts(intentId)).toHaveLength(2);
    expect(await reportAudits(intentId)).toHaveLength(2);
  });

  it('the reconciler finds a verdict owed after the final post', async () => {
    const w = await world();
    const intentId = await ended(w, 'dispatched', 'completed');
    await reportWispUnattendedAttempt(intentId);
    await stampVerdict(w, intentId, 'unknown');
    expect(await reconcileWispActionReports()).toMatchObject({ reported: 1, failed: 0 });
    const followUp = (await posts(intentId)).find((p) => p.dedupe_key.endsWith(':follow_up'));
    expect(followUp?.body).toBe(`Wisp restarted ${w.serviceName} on ${await deviceName(w)}. Wisp could not tell whether it stayed running.`);
  });

  it('a verdict after the grant stopped reaching the org: the follow-up is audited, not posted', async () => {
    const w = await world();
    const intentId = await ended(w, 'dispatched', 'completed');
    await reportWispUnattendedAttempt(intentId);
    await narrowGrant(w);
    await stampVerdict(w, intentId, 'held');
    expect(await reconcileWispActionReports()).toMatchObject({ reported: 1 });
    expect((await posts(intentId)).map((p) => p.dedupe_key)).toEqual([`wisp.action_report:${intentId}:final`]);
    const followUpAudit = (await reportAudits(intentId)).find((a) => a.id === wispUnattendedAuditId(intentId, 'follow_up', 'reported'));
    expect(followUpAudit?.details).toMatchObject({ posted: false, suppressed: 'org_out_of_reach', verification: 'held' });
  });

  it('could not confirm, then the failure is learned late: the late-failure pass writes a follow-up saying the permission has ended (D11); the reconciler finds nothing more', async () => {
    const w = await world();
    const intentId = await ended(w, 'indeterminate', 'failed');
    await reportWispUnattendedAttempt(intentId);
    const [first] = await posts(intentId);
    expect(first!.body).toMatch(/could not confirm/);

    await lateFailure(w, intentId);
    // D12: the pass that learned the failure reports it (the reconciler is the retry).
    expect(await reconcileWispActionReports()).toMatchObject({ reported: 0, failed: 0 });
    const followUp = (await posts(intentId)).find((p) => p.dedupe_key === `wisp.action_report:${intentId}:follow_up`);
    expect(followUp?.body).toBe(LATE_FAILURE_SENTENCE);
    expectWordsOnly(postText(followUp!));
    const audit = (await reportAudits(intentId)).find((a) => a.id === wispUnattendedAuditId(intentId, 'follow_up', 'reported'));
    expect(audit?.details).toMatchObject({ lateFailure: true, posted: true });
    expect(await reconcileWispActionReports()).toMatchObject({ reported: 0 });
  });

  it('a failure learned before the final report is the final post\'s sentence', async () => {
    const w = await world();
    const intentId = await ended(w, 'indeterminate', 'failed');
    await lateFailure(w, intentId);
    await reportWispUnattendedAttempt(intentId);
    const [post, ...more] = await posts(intentId);
    expect(more).toEqual([]);
    expect(post!.body).toBe(LATE_FAILURE_SENTENCE);
    expect(await reconcileWispActionReports()).toMatchObject({ reported: 0 });
  });
});

describe('B26: the post is associated with its outcome audit; the timeline exposes the provenance', () => {
  it('the timeline returns, for an after-action post, the structured provenance of its audit row', async () => {
    const w = await world();
    const intentId = await ended(w, 'dispatched', 'completed');
    await reportWispUnattendedAttempt(intentId);
    const intent = await readIntent(intentId);
    const ceiling = await resolveGrantCeiling(w.grantId, w.revisionId);
    const { items } = await listThreadTimeline(ceiling, w.threadId, { limit: 50 });
    const post = items.find((i) => i.source === 'post' && i.kind === 'action_report') as Record<string, unknown> | undefined;
    expect(post, 'the after-action post is on the timeline').toBeDefined();
    expect(post!.provenance).toEqual({
      auditId: wispReportAuditId(intentId, 'final'),
      initiatedBy: 'policy',
      agentId: w.agentId,
      grantId: w.grantId,
      grantRevisionId: w.revisionId,
      runId: intent.requestingAgentRunId,
      promotionId: intent.wispDecisionPromotionId,
      reservationId: intent.policyReservationId,
      policySnapshotDigest: intent.policySnapshotDigest,
    });
    expect(intent.policySnapshotDigest).toBeTruthy();
    expect(intent.policyReservationId).toBeTruthy();
    // Any other post carries no provenance field.
    expect(items.filter((i) => i.source === 'post' && i.kind !== 'action_report').every((i) => !('provenance' in i))).toBe(true);
  });
});

describe('B26: the reconciler advances past rows that keep failing', () => {
  it('more failing owed rows than one batch, plus a healthy newer row: the healthy row is reported within a bounded number of ticks', async () => {
    const failing = [
      await ended(await world(), 'dispatched', 'completed'),
      await ended(await world(), 'dispatched', 'completed'),
      await ended(await world(), 'dispatched', 'completed'),
    ];
    const healthy = await ended(await world(), 'dispatched', 'completed');
    // The failing rows are the oldest owed rows.
    await withTriggersOff(failing.map((id, i) => sql`
      UPDATE action_intents SET status_changed_at = now() - make_interval(hours => ${3 - i}) WHERE id = ${id}`));
    __setWispActionReportTestHooks({ afterPost: (id) => { if (failing.includes(id)) throw new Error('this row keeps failing'); } });

    const batch = 2;
    // N owed rows in batches of B: every row is reached within ceil(N / B) + 1 ticks, from any cursor.
    const bound = Math.ceil((failing.length + 1) / batch) + 1;
    let ticks = 0;
    while (ticks < bound && (await readIntent(healthy)).wispReported !== 'final') {
      await reconcileWispActionReports(batch);
      ticks += 1;
    }
    expect((await readIntent(healthy)).wispReported, `reported within ${bound} ticks`).toBe('final');
    for (const id of failing) expect((await readIntent(id)).wispReported).toBeNull();
  });
});

describe('B26: the morning brief counts confirmed restarts by outcome time, [previous watermark, current watermark)', () => {
  /** The "Wisp acted …" count a brief shows; 0 when it has no such line. */
  function actedCount(sections: Array<{ heading: string; lines: string[] }>): number {
    const line = sections.flatMap((s) => s.lines).find((l) => l.startsWith('Wisp acted'));
    if (!line) return 0;
    const m = /^Wisp acted (once|(\d+) times) without asking/.exec(line);
    expect(m, line).not.toBeNull();
    return m![1] === 'once' ? 1 : Number(m![2]);
  }

  it('a withdrawn and a not-sent attempt are not counted; a restart at exactly the watermark is counted once across two briefs', async () => {
    const w = await world();
    const attempt = async () => {
      const runId = await seedRun(w);
      const id = await seedIntent({ ...w, runId }, w.serviceName);
      await authorize(id);
      return id;
    };
    const ran = await attempt();
    await claim(ran);
    await endAttempt(ran, 'dispatched', 'completed');
    const withdrawn = await attempt();
    expect(await asSystem(() => runSql(sql`
      UPDATE action_intents SET status = 'cancelled', error_code = 'wisp_withdrawn:kill:engaged' WHERE id = ${withdrawn}`))).toBe(1);
    const notSent = await attempt();
    await claim(notSent);
    expect(await asSystem(() => runSql(sql`
      UPDATE action_intents SET status = 'failed', executed_at = now(), wisp_dispatch = 'not_dispatched', error_code = 'wisp_not_delivered'
       WHERE id = ${notSent}`))).toBe(1);

    // The watermark, on the database clock, after every decision above.
    const [clock] = await q<{ at: string }>(sql`
      SELECT to_char(date_trunc('milliseconds', clock_timestamp()) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS at`);
    const watermark = new Date(clock!.at);
    await withTriggersOff([
      sql`UPDATE action_intents SET status_changed_at = ${watermark.toISOString()}::timestamptz WHERE id = ${ran}`,
      sql`UPDATE action_intents SET status_changed_at = ${watermark.toISOString()}::timestamptz - interval '10 minutes' WHERE id IN (${withdrawn}, ${notSent})`,
    ]);

    const hour = 60 * 60 * 1000;
    const before = await buildBrief(w.grantId, watermark, { since: new Date(watermark.getTime() - hour) });
    const after = await buildBrief(w.grantId, new Date(watermark.getTime() + hour), { since: watermark });
    expect({ before: actedCount(before.sections), after: actedCount(after.sections) }).toEqual({ before: 0, after: 1 });
  });
});
