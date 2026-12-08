/**
 * Wisp autonomy ladder W03b (#12956; plan D11, D12, D15, B25, B26; spec §4.7):
 * the report and audit of an unattended (policy-authorised) Wisp restart.
 *
 * `reportWispUnattendedAttempt(intentId)` owes at most three writes per attempt:
 *  - `attempt`: the restart was claimed and its command bound (`executing`
 *    with `wisp_command_id`). Audit row only; nothing is posted.
 *  - `final`: the attempt ended. Audit row plus ONE after-action post on the
 *    assessment's thread, in words (D11). A verdict the fix watch already
 *    gave, or a failure already learned late, is in that post.
 *  - `follow_up`: after the final report, a fact the person must still hear:
 *    the fix watch's verdict on a completed restart, or the late failure of a
 *    restart Wisp could not confirm (which ended its permission, D11). Audit
 *    row plus at most one more post (its own dedupe key and audit id), under a
 *    FRESH reach check. Owed while the final audit row does not carry the fact
 *    and no follow-up audit row exists, so it needs no column of its own.
 * The attempt and final phases are claimed by the forward-only
 * `wisp_reported` column (NULL → attempt → final, or NULL → final) in ONE
 * system transaction with the audit row and the post, so they commit together
 * or not at all. The intent row is locked `FOR UPDATE` first and the write is
 * chosen from the locked row: a second reporter waits, then finds nothing
 * owed. Every audit id is derived from the intent (`wispUnattendedAuditId`),
 * so even a writer that skipped the claim could not audit a phase twice.
 *
 * Reach, before any identifying detail is read, on the report's transaction
 * and held through the post write: the grant row is locked `FOR SHARE` (a
 * refresh, pause or revoke waits for the report, or the report sees what it
 * committed) and its CURRENT revision, status and expiry by database time
 * (`clock_timestamp()`) are read under that lock; the grant's live ceiling
 * must still let the thread show the intent's org (`isOrgReadableOnThread`,
 * the timeline's own rule); the device row is locked `FOR SHARE` and must
 * still be in the intent's org, on a site the ceiling covers. Only then are
 * names (agent, grantor, device, org) read. Otherwise the write is the audit
 * row alone, which records why nothing was posted. A person-approved attempt
 * is never reported here (D15).
 *
 * Person-facing text (title, body, section lines) is words only; ids and the
 * policy digest stay in the audit row, which the thread timeline exposes as
 * the post's structured `provenance` (`threadTimeline.ts`).
 *
 * Reports are written immediately after each transition commits: by the
 * claim and the delivery in `unattendedDelivery.ts`, by
 * `completeBoundWispAttempt`, and by the reaper's stale, overdue-withdrawal
 * and late-failure passes. The reconciler below is the backstop that retries
 * anything those missed.
 *
 * `reconcileWispActionReports` runs on the fix-watch worker's `recover` tick:
 * a bounded batch of policy-authorised attempts that still owe a write, read
 * oldest first by a keyset cursor that wraps at the end, so rows that
 * keep failing cannot starve the rest; each is reported on its own and one
 * failure is logged while the rest continue.
 */
import { eq, sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withDbTransaction, withSystemDbAccessContext } from '../../db';
import { actionIntents, type ActionIntent } from '../../db/schema/actionIntents';
import { auditLogs } from '../../db/schema/audit';
import { wispConcerns } from '../../db/schema/wispConcerns';
import { buildAuditLogParams, requestLikeFromSnapshot } from '../auditEvents';
import { markRequestAuditWritten } from '../auditRequestTracking';
import { captureException } from '../sentry';
import {
  isPolicyAuthorizedWispAttempt,
  wispAttemptOutcome,
  wispAttemptSentence,
  wispAttemptTitle,
  wispRestartNames,
  type WispAttemptOutcome,
  type WispRestartNames,
} from './actionReportCopy';
import { GrantInactiveError, resolveGrantCeiling, type GrantCeiling } from './grantAuthority';
import { isOrgReadableOnThread } from './notifyUser';
import { webDeepLink } from './nudgeLinks';
import { WISP_LATE_FAILURE_REVOKE_AUDIT_ACTION } from './promotions';
import { recordThreadPost, wispActionReportAuditId, wispActionReportDedupeKey } from './threadPosts';
import { wispUnattendedAuditId } from './unattendedAudit';

export type WispReportPhase = 'attempt' | 'final';
/** A write the reporter makes: a claimed phase, or the follow-up after the final report. */
export type WispReportWrite = WispReportPhase | 'follow_up';

/** Why a final or follow-up write was audited without a post. */
export type WispReportSuppression =
  | 'no_grant'
  | 'grant_inactive'
  | 'org_out_of_reach'
  | 'device_out_of_reach'
  | 'site_out_of_reach'
  | 'no_thread';

export type WispReportResult =
  /** Not a policy-authorised Wisp attempt (or no such intent): never reported. */
  | { outcome: 'not_applicable' }
  /** Nothing owed now: not yet claimed, or everything it owes was already written. */
  | { outcome: 'nothing_owed' }
  | {
    outcome: 'reported';
    phase: WispReportWrite;
    auditId: string;
    /** The post written by this call; null for the attempt phase and for an audit-only write. */
    postId: string | null;
    suppressed: WispReportSuppression | null;
  };

/**
 * The `action` word of each phase's audit id (`wispUnattendedAuditId(intent,
 * phase, action)`). Fixed per phase, so a reader (the canary's audit
 * completeness) can derive the expected id from the intent alone.
 */
export const WISP_REPORT_AUDIT_ACTIONS: Readonly<Record<WispReportPhase, string>> = Object.freeze({
  attempt: 'sent',
  final: 'reported',
});

/** The audit-log `action` column of each write. */
const AUDIT_ACTION: Readonly<Record<WispReportWrite, string>> = Object.freeze({
  attempt: 'action_intent.wisp_attempt',
  final: 'action_intent.wisp_outcome',
  follow_up: 'action_intent.wisp_follow_up',
});

export function wispReportAuditId(intentId: string, phase: WispReportPhase): string {
  return wispUnattendedAuditId(intentId, phase, WISP_REPORT_AUDIT_ACTIONS[phase]);
}

/** The follow-up's audit id (the same derivation as the final report's, part `follow_up`). */
export function wispFollowUpAuditId(intentId: string): string {
  return wispActionReportAuditId(intentId, 'follow_up');
}

/** The final post's dedupe key: one per attempt. */
export function wispReportDedupeKey(intentId: string): string {
  return wispActionReportDedupeKey(intentId, 'final');
}

/** TEST-ONLY fault points; `__setWispActionReportTestHooks` refuses outside the test runner. */
export interface WispActionReportTestHooks {
  /** After the post insert, before the audit insert (a throw here rolls back both and the claim). */
  afterPost?: (intentId: string) => Promise<void> | void;
  /** After the report locked the grant and read its current revision, before its reach check. */
  afterScope?: (intentId: string) => Promise<void> | void;
  /** After the audit insert, before the transaction commits (a throw here rolls back the whole report). */
  afterAudit?: (intentId: string) => Promise<void> | void;
}

let testHooks: WispActionReportTestHooks = {};

export function __setWispActionReportTestHooks(hooks: WispActionReportTestHooks): void {
  if (process.env.VITEST !== 'true') throw new Error('__setWispActionReportTestHooks is for the test runner only');
  testHooks = hooks;
}

const TERMINAL: ReadonlySet<string> = new Set(['completed', 'failed', 'cancelled', 'expired', 'rejected']);

/** The phase the locked row owes, or null. */
function owedPhase(intent: Pick<ActionIntent, 'status' | 'wispCommandId' | 'wispReported'>): WispReportPhase | null {
  if (intent.status === 'executing' && intent.wispCommandId !== null && intent.wispReported === null) return 'attempt';
  if (TERMINAL.has(intent.status) && intent.wispReported !== 'final') return 'final';
  return null;
}

async function rowsOf<T>(statement: ReturnType<typeof sql>): Promise<T[]> {
  return Array.from((await db.execute(statement)) as unknown as Iterable<T>);
}

/**
 * A late-failure revocation (`revokeWispPromotionForLateFailure`) that names
 * the attempt `a`: the promotion of its operation revoked `late_failure`, and
 * the revocation's audit row naming the intent.
 */
const lateFailureOf = (since: ReturnType<typeof sql> | null) => sql`EXISTS (
  SELECT 1
    FROM wisp_operation_promotions p
    JOIN audit_logs l ON l.resource_type = 'wisp_operation_promotion' AND l.resource_id = p.id
   WHERE p.org_id = a.org_id
     AND p.op_key = a.wisp_op_key
     AND p.revoked_via = 'late_failure'
     ${since === null ? sql`` : sql`AND p.revoked_at > ${since}`}
     AND l.action = ${WISP_LATE_FAILURE_REVOKE_AUDIT_ACTION}
     AND l.details ->> 'intentId' = a.id::text)`;

async function lateFailureLearned(intentId: string): Promise<boolean> {
  const [row] = await rowsOf<{ learned: boolean }>(sql`
    SELECT ${lateFailureOf(null)} AS learned FROM action_intents a WHERE a.id = ${intentId}`);
  return row?.learned === true;
}

/**
 * Whether the locked, finally reported row owes its follow-up, and with which
 * fact. Owed when no follow-up audit row exists and the final audit row does
 * not already carry what is now known: a verdict, or a late failure.
 */
async function owedFollowUp(intent: ActionIntent): Promise<{ lateFailure: boolean } | null> {
  const [row] = await rowsOf<{
    done: boolean; final_audited: boolean; reported_verification: string | null; reported_late_failure: string | null; late_failure: boolean;
  }>(sql`
    SELECT EXISTS (SELECT 1 FROM audit_logs u WHERE u.id = ${wispFollowUpAuditId(intent.id)}) AS done,
           EXISTS (SELECT 1 FROM audit_logs f WHERE f.id = ${wispReportAuditId(intent.id, 'final')}) AS final_audited,
           (SELECT f.details ->> 'verification' FROM audit_logs f WHERE f.id = ${wispReportAuditId(intent.id, 'final')}) AS reported_verification,
           (SELECT f.details ->> 'lateFailure' FROM audit_logs f WHERE f.id = ${wispReportAuditId(intent.id, 'final')}) AS reported_late_failure,
           ${lateFailureOf(null)} AS late_failure
      FROM action_intents a
     WHERE a.id = ${intent.id}`);
  if (!row || row.done || !row.final_audited) return null;
  if (row.late_failure && row.reported_late_failure !== 'true') return { lateFailure: true };
  if (intent.wispVerification !== null && row.reported_verification === null) return { lateFailure: false };
  return null;
}

/** The ids a report needs before deciding whether it may post: no names. */
type ReportScope = {
  run_id: string | null;
  grant_id: string | null;
  /** The revision the run was pinned to (what authorised the attempt). */
  grant_revision_id: string | null;
  agent_id: string | null;
  grantor_user_id: string | null;
  /** Read under the grant lock (posting writes only). */
  current_revision_id: string | null;
  grant_status: string | null;
  grant_unexpired: boolean | null;
};

async function readScope(intent: ActionIntent, lockGrant: boolean): Promise<ReportScope> {
  const [run] = await rowsOf<{ run_id: string; grant_id: string | null; grant_revision_id: string | null; agent_id: string | null }>(sql`
    SELECT r.id AS run_id, r.grant_id, r.grant_revision_id, r.agent_id
      FROM ai_agent_runs r
     WHERE r.id = ${intent.requestingAgentRunId} AND r.org_id = ${intent.orgId}`);
  const scope: ReportScope = {
    run_id: run?.run_id ?? null, grant_id: run?.grant_id ?? null, grant_revision_id: run?.grant_revision_id ?? null,
    agent_id: run?.agent_id ?? null, grantor_user_id: null, current_revision_id: null, grant_status: null, grant_unexpired: null,
  };
  if (!scope.grant_id) return scope;
  // FOR SHARE: a refresh, pause or revoke (an UPDATE of this row) waits until
  // the report commits; one that committed first is what this read returns.
  const [grant] = await rowsOf<{ grantor_user_id: string; current_revision_id: string | null; status: string; unexpired: boolean }>(sql`
    SELECT g.grantor_user_id, g.current_revision_id, g.status, (g.expires_at > clock_timestamp()) AS unexpired
      FROM wisp_grants g
     WHERE g.id = ${scope.grant_id}
     ${lockGrant ? sql`FOR SHARE` : sql``}`);
  if (!grant) return { ...scope, grant_id: null };
  return {
    ...scope,
    grantor_user_id: grant.grantor_user_id,
    current_revision_id: grant.current_revision_id,
    grant_status: grant.status,
    grant_unexpired: grant.unexpired === true,
  };
}

/** Whether the ceiling covers the device's site (an unrestricted ceiling covers every site). */
function siteCovered(ceiling: GrantCeiling, orgId: string, siteId: string): boolean {
  const sets = [ceiling.siteIds, ceiling.orgTerms.get(orgId)?.siteIds ?? null];
  return sets.every((set) => set === null || set.has(siteId));
}

type Reach =
  | { ok: false; suppressed: WispReportSuppression }
  | { ok: true; threadId: string; threadPartnerId: string };

/**
 * May the post go to the assessment's thread now? On the report's own
 * transaction, after `readScope` locked the grant. An inactive grant is an
 * expected answer, not a fault: `resolveGrantCeiling` runs in a savepoint
 * with the catch outside it, so its reads never poison the transaction.
 */
async function postReach(intent: ActionIntent, scope: ReportScope): Promise<Reach> {
  if (!scope.grant_id) return { ok: false, suppressed: 'no_grant' };
  if (scope.grant_status !== 'active' || scope.grant_unexpired !== true || !scope.current_revision_id) {
    return { ok: false, suppressed: 'grant_inactive' };
  }
  const grantId = scope.grant_id;
  const revisionId = scope.current_revision_id;
  let ceiling: GrantCeiling;
  try {
    ceiling = await withDbTransaction(() => resolveGrantCeiling(grantId, revisionId));
  } catch (err) {
    if (err instanceof GrantInactiveError) return { ok: false, suppressed: 'grant_inactive' };
    throw err;
  }
  if (!isOrgReadableOnThread(ceiling, intent.orgId)) return { ok: false, suppressed: 'org_out_of_reach' };
  // FOR SHARE: a move of the device out of the org waits until the report commits.
  const [device] = intent.scopeDeviceId === null ? [] : await rowsOf<{ org_id: string; site_id: string }>(sql`
    SELECT d.org_id, d.site_id FROM devices d WHERE d.id = ${intent.scopeDeviceId} FOR SHARE`);
  if (!device || device.org_id !== intent.orgId) return { ok: false, suppressed: 'device_out_of_reach' };
  if (!siteCovered(ceiling, intent.orgId, device.site_id)) return { ok: false, suppressed: 'site_out_of_reach' };
  const [thread] = await rowsOf<{ id: string; partner_id: string }>(sql`
    SELECT t.id, t.partner_id FROM wisp_threads t WHERE t.grant_id = ${grantId} AND t.partner_id = ${ceiling.partnerId}`);
  if (!thread) return { ok: false, suppressed: 'no_thread' };
  return { ok: true, threadId: thread.id, threadPartnerId: thread.partner_id };
}

/** The names a post uses, read only once reach is established. */
type ReportNames = { agent: string | null; grantor: string | null; org: string | null; device: { displayName: string | null; hostname: string | null } | null };

async function readNames(intent: ActionIntent, scope: ReportScope): Promise<ReportNames> {
  const [row] = await rowsOf<{
    agent_name: string | null; grantor_name: string | null; org_name: string | null; display_name: string | null; hostname: string | null;
  }>(sql`
    SELECT (SELECT ag.name FROM ai_agents ag WHERE ag.id = ${scope.agent_id}) AS agent_name,
           (SELECT u.name FROM users u WHERE u.id = ${scope.grantor_user_id}) AS grantor_name,
           (SELECT o.name FROM organizations o WHERE o.id = ${intent.orgId}) AS org_name,
           d.display_name, d.hostname
      FROM (SELECT 1) one
      LEFT JOIN devices d ON d.id = ${intent.scopeDeviceId} AND d.org_id = ${intent.orgId}`);
  return {
    agent: row?.agent_name ?? null,
    grantor: row?.grantor_name ?? null,
    org: row?.org_name ?? null,
    device: row ? { displayName: row.display_name, hostname: row.hostname } : null,
  };
}

const CONCERN_TRIGGER_KEY_RE = /^wisp_assessment:concern:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/** The concern the proposal came from, when it is still there in the intent's org and the thread's partner. */
async function linkedConcernId(intent: ActionIntent, partnerId: string): Promise<string | null> {
  const id = intent.triggerKey ? CONCERN_TRIGGER_KEY_RE.exec(intent.triggerKey)?.[1] ?? null : null;
  if (!id) return null;
  const [row] = await rowsOf<{ id: string }>(sql`
    SELECT c.id FROM ${wispConcerns} c WHERE c.id = ${id} AND c.org_id = ${intent.orgId} AND c.partner_id = ${partnerId} LIMIT 1`);
  return row?.id ?? null;
}

const LEVEL_WORDS: Readonly<Record<string, string>> = Object.freeze({
  act_within_policy: 'Act within policy',
  ask: 'Ask',
  record_only: 'Record only',
  full_auto: 'Full auto',
});

/** The after-action post's sections: §4.7 provenance in words (ids stay in the audit row). */
function postSections(intent: ActionIntent, names: ReportNames, restart: WispRestartNames, sentence: string) {
  const agent = names.agent?.trim() || 'The AI agent';
  const grantor = names.grantor?.trim() || 'the person who set up Wisp';
  const org = names.org?.trim() || 'this organization';
  const level = (intent.assessmentAutonomy && LEVEL_WORDS[intent.assessmentAutonomy]) || 'Act within policy';
  return [
    { heading: 'What happened', lines: [sentence] },
    {
      heading: 'Why Wisp did not ask first',
      lines: [
        'Initiated by your policy, not by a person.',
        `${agent} decided for Wisp under the delegation from ${grantor}.`,
        `Level: ${level}.`,
        `This restart was approved to run on its own after Wisp's earlier restarts here were confirmed to hold.`,
        'It counted against the limit for unattended restarts.',
      ],
    },
    { heading: 'Subject', lines: [`${restart.service} on ${restart.device} at ${org}.`] },
  ];
}

/** The audit, the reach check and (when it may) the post of one write, on the locked row's transaction. */
/** A report and whether this call inserted its audit row (an existing deterministic id inserts nothing). */
type ReportOnTransaction = { report: WispReportResult; auditInserted: boolean };

async function writeReport(intent: ActionIntent, write: WispReportWrite, lateFailure: boolean): Promise<ReportOnTransaction> {
  const posting = write !== 'attempt';
  const scope = await readScope(intent, posting);
  const outcome: WispAttemptOutcome = write === 'attempt' ? 'in_progress' : wispAttemptOutcome(intent);
  const facts = { lateFailure };
  const auditId = write === 'follow_up' ? wispFollowUpAuditId(intent.id) : wispReportAuditId(intent.id, write);
  let postId: string | null = null;
  let suppressed: WispReportSuppression | null = null;

  if (posting) {
    await testHooks.afterScope?.(intent.id);
    const reach = await postReach(intent, scope);
    if (!reach.ok) {
      suppressed = reach.suppressed;
    } else {
      const names = await readNames(intent, scope);
      const restart = wispRestartNames(intent.arguments, names.device);
      const { wispWithdrawalReasonInWords } = await import('./unattendedDelivery');
      const sentence = wispAttemptSentence(intent, restart, wispWithdrawalReasonInWords, facts);
      const concernId = await linkedConcernId(intent, reach.threadPartnerId);
      const post = await recordThreadPost({
        threadId: reach.threadId,
        partnerId: reach.threadPartnerId,
        grantId: scope.grant_id!,
        orgId: intent.orgId,
        kind: 'action_report',
        title: wispAttemptTitle(intent, facts),
        body: sentence,
        link: webDeepLink(reach.threadId, concernId),
        sections: postSections(intent, names, restart, sentence),
        concernId,
        notificationId: null,
        dedupeKey: wispActionReportDedupeKey(intent.id, write === 'follow_up' ? 'follow_up' : 'final'),
      });
      postId = post.id;
      await testHooks.afterPost?.(intent.id);
    }
  }

  const adverse = lateFailure || intent.wispVerification === 'did_not_hold'
    || outcome === 'failed' || outcome === 'unconfirmed' || outcome === 'not_sent' || outcome === 'withdrawn' || outcome === 'ended';
  const { actorType = 'ai_agent', partnerId: _partnerId, trigger: _trigger, ...row } = buildAuditLogParams(
    requestLikeFromSnapshot({}),
    {
      orgId: intent.orgId,
      action: AUDIT_ACTION[write],
      resourceType: 'action_intent',
      resourceId: intent.id,
      actorType: 'ai_agent',
      initiatedBy: 'policy',
      result: posting && adverse ? 'failure' : 'success',
      details: {
        phase: write,
        decidedVia: 'policy',
        initiatedBy: 'policy',
        outcome,
        status: intent.status,
        dispatch: intent.wispDispatch,
        actionName: intent.actionName,
        argumentDigest: intent.argumentDigest,
        agentId: scope.agent_id,
        grantorUserId: scope.grantor_user_id,
        grantId: scope.grant_id,
        grantRevisionId: scope.grant_revision_id,
        reachRevisionId: scope.current_revision_id,
        runId: scope.run_id,
        level: intent.assessmentAutonomy,
        levelReason: intent.assessmentAutonomyReason,
        qualification: { kind: 'wisp_promotion', promotionId: intent.wispDecisionPromotionId },
        subject: { deviceId: intent.scopeDeviceId, serviceName: wispRestartNames(intent.arguments, null).service },
        promotionId: intent.wispDecisionPromotionId,
        reservationId: intent.policyReservationId,
        authorizedOperation: intent.policyAuthorizationKey,
        policySnapshotDigest: intent.policySnapshotDigest,
        policyKillEpoch: intent.policyKillEpoch,
        commandId: intent.wispCommandId,
        verification: intent.wispVerification,
        lateFailure,
        posted: postId !== null,
        suppressed,
      },
    },
  );
  const inserted = await db.insert(auditLogs).values({
    ...row,
    id: auditId,
    actorType,
    orgId: intent.orgId,
    partnerId: null,
  }).onConflictDoNothing({ target: auditLogs.id }).returning({ id: auditLogs.id });
  await testHooks.afterAudit?.(intent.id);

  return { report: { outcome: 'reported', phase: write, auditId, postId, suppressed }, auditInserted: inserted.length === 1 };
}

/** Whatever the locked row owes, on the ambient system transaction. */
async function reportOnTransaction(intentId: string): Promise<ReportOnTransaction> {
  const [intent] = await db.select().from(actionIntents).where(eq(actionIntents.id, intentId)).for('update');
  if (!intent || !isPolicyAuthorizedWispAttempt(intent)) return { report: { outcome: 'not_applicable' }, auditInserted: false };
  const phase = owedPhase(intent);
  if (phase === null) {
    if (intent.wispReported !== 'final') return { report: { outcome: 'nothing_owed' }, auditInserted: false };
    const followUp = await owedFollowUp(intent);
    return followUp ? writeReport(intent, 'follow_up', followUp.lateFailure) : { report: { outcome: 'nothing_owed' }, auditInserted: false };
  }

  // The claim: forward only, from exactly what the locked row holds.
  const claimed = await rowsOf<{ id: string }>(sql`
    UPDATE action_intents SET wisp_reported = ${phase}
     WHERE id = ${intentId} AND wisp_reported IS NOT DISTINCT FROM ${intent.wispReported}
    RETURNING id`);
  if (claimed.length !== 1) throw new Error(`reportWispUnattendedAttempt: the ${phase} claim of ${intentId} matched nothing under its lock`);
  const lateFailure = phase === 'final' && wispAttemptOutcome(intent) === 'unconfirmed' && await lateFailureLearned(intentId);
  return writeReport(intent, phase, lateFailure);
}

/**
 * Reports what a policy-authorised Wisp attempt owes (see the module header).
 * Idempotent and safe to call from any number of places at once. Opens its
 * own system transaction (`runOutsideDbContext` first, so it never joins a
 * caller's transaction).
 */
export async function reportWispUnattendedAttempt(intentId: string): Promise<WispReportResult> {
  const { report, auditInserted } = await runOutsideDbContext(() => withSystemDbAccessContext(() => reportOnTransaction(intentId)));
  // Only now, after the commit, and only for a row this call inserted: a
  // conflict or a rolled-back report leaves a tracked request's fallback
  // audit in place.
  if (auditInserted) markRequestAuditWritten();
  return report;
}

/** Rows one `recover` tick reports at most. */
export const WISP_REPORT_RECONCILE_BATCH = 50;

/** How long after its verdict or late failure a follow-up is still looked for. */
const FOLLOW_UP_WINDOW = sql`clock_timestamp() - interval '30 days'`;

/** The reconciler's keyset: oldest outcome first; `at` is Postgres's own text of the timestamp (no precision lost). */
type ReconcileCursor = { id: string; at: string };
const ORDER_AT = sql`COALESCE(a.status_changed_at, a.created_at)`;

/**
 * The reconciler's page: policy-authorised Wisp attempts that owe a write,
 * after `after` in (status time, id) order. A row whose status time moves
 * behind the cursor is reached after the wrap. A follow-up is owed while the final
 * audit row lacks a verdict or late failure the attempt now has and no
 * follow-up audit row exists (both read through the audit log's
 * `(resource_type, resource_id)` index).
 */
async function owingIntentPage(limit: number, after: ReconcileCursor | null): Promise<Array<ReconcileCursor>> {
  return runOutsideDbContext(() => withSystemDbAccessContext(() => rowsOf<ReconcileCursor>(sql`
    SELECT a.id, ${ORDER_AT}::text AS at
      FROM action_intents a
     WHERE a.trigger_kind = 'wisp_assessment'
       AND a.decided_via = 'policy'
       AND a.wisp_unattended_reason = 'authorized'
       ${after === null ? sql`` : sql`AND (${ORDER_AT}, a.id) > (${after.at}::timestamptz, ${after.id}::uuid)`}
       AND (
         (a.status = 'executing' AND a.wisp_command_id IS NOT NULL AND a.wisp_reported IS NULL)
         OR (a.status IN ('completed', 'failed', 'cancelled', 'expired', 'rejected')
             AND a.wisp_reported IS DISTINCT FROM 'final')
         OR (a.wisp_reported = 'final'
             AND NOT EXISTS (
               SELECT 1 FROM audit_logs u
                WHERE u.resource_type = 'action_intent' AND u.resource_id = a.id AND u.action = ${AUDIT_ACTION.follow_up})
             AND (
               (a.wisp_verification IS NOT NULL
                AND a.wisp_verified_at > ${FOLLOW_UP_WINDOW}
                AND EXISTS (
                  SELECT 1 FROM audit_logs f
                   WHERE f.resource_type = 'action_intent' AND f.resource_id = a.id AND f.action = ${AUDIT_ACTION.final}
                     AND f.details ->> 'verification' IS NULL))
               OR (a.wisp_dispatch = 'indeterminate'
                   AND ${lateFailureOf(FOLLOW_UP_WINDOW)}
                   AND EXISTS (
                     SELECT 1 FROM audit_logs f
                      WHERE f.resource_type = 'action_intent' AND f.resource_id = a.id AND f.action = ${AUDIT_ACTION.final}
                        AND (f.details ->> 'lateFailure') IS DISTINCT FROM 'true'))
             ))
       )
     ORDER BY ${ORDER_AT} ASC, a.id ASC
     LIMIT ${limit}`)));
}

/** Where the next `recover` tick resumes; null = from the start. Per process, like the fix-watch sweeps' cursors. */
let reconcileCursor: ReconcileCursor | null = null;

/**
 * The fix-watch `recover` tick's pass: one page of owing attempts from the
 * cursor, each reported in its own transaction. A failure is logged and
 * reported to Sentry, and the rest continue. The cursor advances past the
 * page whatever happened to its rows, and wraps to the start after a short
 * page, so N owing rows are all reached within ceil(N / limit) + 1 ticks.
 */
export async function reconcileWispActionReports(
  limit: number = WISP_REPORT_RECONCILE_BATCH,
): Promise<{ scanned: number; reported: number; failed: number }> {
  const page = await owingIntentPage(limit, reconcileCursor);
  reconcileCursor = page.length < limit ? null : page[page.length - 1] ?? null;
  const ids = page.map((r) => r.id);
  let reported = 0;
  let failed = 0;
  for (const id of ids) {
    try {
      const result = await reportWispUnattendedAttempt(id);
      if (result.outcome === 'reported') reported += 1;
    } catch (error) {
      failed += 1;
      console.error('[wisp/actionReports] reporting an unattended attempt failed; retried on a later tick', { intentId: id, error });
      captureException(error instanceof Error ? error : new Error(String(error)));
    }
  }
  return { scanned: ids.length, reported, failed };
}
