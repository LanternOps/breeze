/**
 * Wisp autonomy ladder W03b (#12956; plan D12, D15, B26; spec §4.7): the
 * report and audit of an unattended (policy-authorised) Wisp restart.
 *
 * `reportWispUnattendedAttempt(intentId)` owes at most two phases per attempt:
 *  - `attempt`: the restart was claimed and its command bound (`executing`
 *    with `wisp_command_id`). Audit row only; nothing is posted.
 *  - `final`: the attempt ended. Audit row plus ONE after-action post on the
 *    assessment's thread, in words (D11).
 * Each phase is claimed by the forward-only `wisp_reported` column (NULL →
 * attempt → final, or NULL → final; the lifecycle guard refuses anything
 * else) in ONE system transaction with its audit row and its post, so the
 * three commit together or not at all. The intent row is locked `FOR UPDATE`
 * first and the phase is chosen from the locked row: a second reporter waits,
 * then finds the phase already claimed and writes nothing. The audit row's id
 * is derived (`wispUnattendedAuditId(intent, phase, action)`), so even a
 * writer that skipped the claim could not audit a phase twice.
 *
 * The post goes only to the assessment's own thread (intent → run → grant →
 * the grant's thread), only while that grant is active and its live ceiling
 * still lets the thread show the intent's org (the timeline's own rule,
 * `isOrgReadableOnThread`) and covers the device's site. Otherwise the phase is
 * claimed with the audit row alone, which records why nothing was posted. A
 * person-approved attempt is never reported here (D15).
 *
 * Person-facing text (title, body, section lines) is words only; ids and the
 * policy digest stay in the audit row.
 *
 * `reconcileWispActionReports` runs on the fix-watch worker's `recover` tick:
 * a bounded batch of policy-authorised attempts that still owe a phase (a
 * reporter that never ran, or crashed before its first write), each reported
 * on its own; one failure is logged and the rest continue.
 */
import { and, eq, sql } from 'drizzle-orm';
import { db, runOutsideDbContext, withDbTransaction, withSystemDbAccessContext } from '../../db';
import { actionIntents, type ActionIntent } from '../../db/schema/actionIntents';
import { auditLogs } from '../../db/schema/audit';
import { wispConcerns } from '../../db/schema/wispConcerns';
import { buildAuditLogParams, requestLikeFromSnapshot } from '../auditEvents';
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
import { recordThreadPost } from './threadPosts';
import { wispUnattendedAuditId } from './unattendedAudit';

export type WispReportPhase = 'attempt' | 'final';

/** Why a final phase was audited without a post. */
export type WispReportSuppression = 'no_grant' | 'grant_inactive' | 'org_out_of_reach' | 'site_out_of_reach' | 'no_thread';

export type WispReportResult =
  /** Not a policy-authorised Wisp attempt (or no such intent): never reported. */
  | { outcome: 'not_applicable' }
  /** Nothing owed now: not yet claimed, or the phase it is in was already reported. */
  | { outcome: 'nothing_owed' }
  | {
    outcome: 'reported';
    phase: WispReportPhase;
    auditId: string;
    /** The post written by this call; null for the attempt phase and for an audit-only final phase. */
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

/** The audit-log `action` column of each phase. */
const AUDIT_ACTION: Readonly<Record<WispReportPhase, string>> = Object.freeze({
  attempt: 'action_intent.wisp_attempt',
  final: 'action_intent.wisp_outcome',
});

export function wispReportAuditId(intentId: string, phase: WispReportPhase): string {
  return wispUnattendedAuditId(intentId, phase, WISP_REPORT_AUDIT_ACTIONS[phase]);
}

/** The post's dedupe key: one per attempt (only the final phase posts). */
export function wispReportDedupeKey(intentId: string): string {
  return `wisp.action_report:${intentId}:final`;
}

/** TEST-ONLY fault points; `__setWispActionReportTestHooks` refuses outside the test runner. */
export interface WispActionReportTestHooks {
  /** After the post insert, before the audit insert (a throw here rolls back both and the claim). */
  afterPost?: (intentId: string) => Promise<void> | void;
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

/** Everything the report names, read in one statement on the report's transaction. */
type ReportContext = {
  run_id: string | null;
  grant_id: string | null;
  grant_revision_id: string | null;
  current_revision_id: string | null;
  agent_id: string | null;
  agent_name: string | null;
  grantor_user_id: string | null;
  grantor_name: string | null;
  device_display_name: string | null;
  device_hostname: string | null;
  device_site_id: string | null;
  org_name: string | null;
  thread_id: string | null;
  thread_partner_id: string | null;
};

async function readContext(intent: ActionIntent): Promise<ReportContext> {
  const rows = Array.from((await db.execute(sql`
    SELECT r.id AS run_id, r.grant_id, r.grant_revision_id, g.current_revision_id,
           r.agent_id, ag.name AS agent_name,
           g.grantor_user_id, u.name AS grantor_name,
           d.display_name AS device_display_name, d.hostname AS device_hostname, d.site_id AS device_site_id,
           o.name AS org_name,
           t.id AS thread_id, t.partner_id AS thread_partner_id
      FROM action_intents a
      LEFT JOIN ai_agent_runs r ON r.id = a.requesting_agent_run_id AND r.org_id = a.org_id
      LEFT JOIN ai_agents ag ON ag.id = r.agent_id
      LEFT JOIN wisp_grants g ON g.id = r.grant_id
      LEFT JOIN users u ON u.id = g.grantor_user_id
      LEFT JOIN devices d ON d.id = a.scope_device_id AND d.org_id = a.org_id
      LEFT JOIN organizations o ON o.id = a.org_id
      LEFT JOIN wisp_threads t ON t.grant_id = r.grant_id
     WHERE a.id = ${intent.id}`)) as unknown as Iterable<ReportContext>);
  return rows[0] ?? {
    run_id: null, grant_id: null, grant_revision_id: null, current_revision_id: null, agent_id: null, agent_name: null,
    grantor_user_id: null, grantor_name: null, device_display_name: null, device_hostname: null, device_site_id: null,
    org_name: null, thread_id: null, thread_partner_id: null,
  };
}

/** Whether the ceiling covers the device's site (an unrestricted ceiling covers every site). */
function siteCovered(ceiling: GrantCeiling, orgId: string, siteId: string | null): boolean {
  const sets = [ceiling.siteIds, ceiling.orgTerms.get(orgId)?.siteIds ?? null];
  return sets.every((set) => set === null || (siteId !== null && set.has(siteId)));
}

/**
 * Can the post go to the assessment's thread now? Read on the report's own
 * transaction (`resolveGrantCeiling` joins it). An inactive grant (paused,
 * revoked, expired, its grantor's access lost) is an expected answer, not a
 * fault: wrapped in a savepoint with the catch outside it, so its reads never
 * poison the transaction.
 */
async function postReach(intent: ActionIntent, ctx: ReportContext): Promise<WispReportSuppression | null> {
  if (!ctx.grant_id || !ctx.current_revision_id) return ctx.grant_id ? 'grant_inactive' : 'no_grant';
  const grantId = ctx.grant_id;
  const revisionId = ctx.current_revision_id;
  let ceiling: GrantCeiling;
  try {
    ceiling = await withDbTransaction(() => resolveGrantCeiling(grantId, revisionId));
  } catch (err) {
    if (err instanceof GrantInactiveError) return 'grant_inactive';
    throw err;
  }
  if (!isOrgReadableOnThread(ceiling, intent.orgId)) return 'org_out_of_reach';
  if (!siteCovered(ceiling, intent.orgId, ctx.device_site_id)) return 'site_out_of_reach';
  if (!ctx.thread_id || !ctx.thread_partner_id) return 'no_thread';
  return null;
}

const CONCERN_TRIGGER_KEY_RE = /^wisp_assessment:concern:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/** The concern the proposal came from, when it is still there in the intent's org and the thread's partner. */
async function linkedConcernId(intent: ActionIntent, partnerId: string): Promise<string | null> {
  const id = intent.triggerKey ? CONCERN_TRIGGER_KEY_RE.exec(intent.triggerKey)?.[1] ?? null : null;
  if (!id) return null;
  const [row] = await db
    .select({ id: wispConcerns.id })
    .from(wispConcerns)
    .where(and(eq(wispConcerns.id, id), eq(wispConcerns.orgId, intent.orgId), eq(wispConcerns.partnerId, partnerId)))
    .limit(1);
  return row?.id ?? null;
}

const LEVEL_WORDS: Readonly<Record<string, string>> = Object.freeze({
  act_within_policy: 'Act within policy',
  ask: 'Ask',
  record_only: 'Record only',
  full_auto: 'Full auto',
});

/** The after-action post's sections: §4.7 provenance in words (ids stay in the audit row). */
function postSections(intent: ActionIntent, ctx: ReportContext, names: WispRestartNames, sentence: string) {
  const agent = ctx.agent_name?.trim() || 'The AI agent';
  const grantor = ctx.grantor_name?.trim() || 'the person who set up Wisp';
  const org = ctx.org_name?.trim() || 'this organization';
  const level = (intent.assessmentAutonomy && LEVEL_WORDS[intent.assessmentAutonomy]) || 'Act within policy';
  return [
    { heading: 'What happened', lines: [sentence] },
    {
      heading: 'Why Wisp did not ask first',
      lines: [
        'Initiated by your policy, not by a person.',
        `${agent} acted for Wisp under the delegation from ${grantor}.`,
        `Level: ${level}.`,
        `This restart was approved to run on its own after Wisp's earlier restarts here were confirmed to hold.`,
        'It counted against the limit for unattended restarts.',
      ],
    },
    { heading: 'Subject', lines: [`${names.service} on ${names.device} at ${org}.`] },
  ];
}

type Claimed = {
  phase: WispReportPhase;
  auditId: string;
  postId: string | null;
  suppressed: WispReportSuppression | null;
};

/** One phase, on the ambient system transaction. */
async function reportOnTransaction(intentId: string): Promise<WispReportResult> {
  const [intent] = await db.select().from(actionIntents).where(eq(actionIntents.id, intentId)).for('update');
  if (!intent || !isPolicyAuthorizedWispAttempt(intent)) return { outcome: 'not_applicable' };
  const phase = owedPhase(intent);
  if (phase === null) return { outcome: 'nothing_owed' };

  // The claim: forward only, from exactly what the locked row holds.
  const claimed = Array.from((await db.execute(sql`
    UPDATE action_intents SET wisp_reported = ${phase}
     WHERE id = ${intentId} AND wisp_reported IS NOT DISTINCT FROM ${intent.wispReported}
    RETURNING id`)) as unknown as Iterable<{ id: string }>);
  if (claimed.length !== 1) throw new Error(`reportWispUnattendedAttempt: the ${phase} claim of ${intentId} matched nothing under its lock`);

  const ctx = await readContext(intent);
  const names = wispRestartNames(intent.arguments, { displayName: ctx.device_display_name, hostname: ctx.device_hostname });
  const outcome: WispAttemptOutcome = phase === 'attempt' ? 'in_progress' : wispAttemptOutcome(intent);
  const { wispWithdrawalReasonInWords } = await import('./unattendedDelivery');
  const sentence = wispAttemptSentence(intent, names, wispWithdrawalReasonInWords);

  const result: Claimed = { phase, auditId: wispReportAuditId(intentId, phase), postId: null, suppressed: null };
  if (phase === 'final') {
    result.suppressed = await postReach(intent, ctx);
    if (result.suppressed === null) {
      const threadId = ctx.thread_id!;
      const partnerId = ctx.thread_partner_id!;
      const concernId = await linkedConcernId(intent, partnerId);
      const post = await recordThreadPost({
        threadId,
        partnerId,
        grantId: ctx.grant_id!,
        orgId: intent.orgId,
        kind: 'action_report',
        title: wispAttemptTitle(intent),
        body: sentence,
        link: webDeepLink(threadId, concernId),
        sections: postSections(intent, ctx, names, sentence),
        concernId,
        notificationId: null,
        dedupeKey: wispReportDedupeKey(intentId),
      });
      result.postId = post.id;
      await testHooks.afterPost?.(intentId);
    }
  }

  const adverse = outcome === 'failed' || outcome === 'unconfirmed' || outcome === 'not_sent' || outcome === 'withdrawn' || outcome === 'ended';
  const { actorType = 'ai_agent', partnerId: _partnerId, trigger: _trigger, ...row } = buildAuditLogParams(
    requestLikeFromSnapshot({}),
    {
      orgId: intent.orgId,
      action: AUDIT_ACTION[phase],
      resourceType: 'action_intent',
      resourceId: intentId,
      actorType: 'ai_agent',
      initiatedBy: 'policy',
      result: phase === 'final' && adverse ? 'failure' : 'success',
      details: {
        phase,
        decidedVia: 'policy',
        initiatedBy: 'policy',
        outcome,
        status: intent.status,
        dispatch: intent.wispDispatch,
        actionName: intent.actionName,
        argumentDigest: intent.argumentDigest,
        agentId: ctx.agent_id,
        grantorUserId: ctx.grantor_user_id,
        grantId: ctx.grant_id,
        grantRevisionId: ctx.grant_revision_id,
        runId: ctx.run_id,
        level: intent.assessmentAutonomy,
        levelReason: intent.assessmentAutonomyReason,
        qualification: { kind: 'wisp_promotion', promotionId: intent.wispDecisionPromotionId },
        subject: { deviceId: intent.scopeDeviceId, serviceName: names.service },
        promotionId: intent.wispDecisionPromotionId,
        reservationId: intent.policyReservationId,
        authorizedOperation: intent.policyAuthorizationKey,
        policySnapshotDigest: intent.policySnapshotDigest,
        policyKillEpoch: intent.policyKillEpoch,
        commandId: intent.wispCommandId,
        verification: intent.wispVerification,
        posted: result.postId !== null,
        suppressed: result.suppressed,
      },
    },
  );
  await db.insert(auditLogs).values({
    ...row,
    id: result.auditId,
    actorType,
    orgId: intent.orgId,
    partnerId: null,
  }).onConflictDoNothing({ target: auditLogs.id });

  return { outcome: 'reported', ...result };
}

/**
 * Reports the phase a policy-authorised Wisp attempt owes (see the module
 * header). Idempotent and safe to call from any number of places at once.
 * Opens its own system transaction (`runOutsideDbContext` first, so it never
 * joins a caller's transaction).
 */
export async function reportWispUnattendedAttempt(intentId: string): Promise<WispReportResult> {
  return runOutsideDbContext(() => withSystemDbAccessContext(() => reportOnTransaction(intentId)));
}

/** Rows one `recover` tick reports at most. */
export const WISP_REPORT_RECONCILE_BATCH = 50;

/**
 * The reconciler's batch: policy-authorised Wisp attempts that owe a phase.
 * Today it reads through a partial index over every Wisp row
 * (`action_intents_wisp_proposal_uq` / `_trigger_kind_idx`) and filters. The
 * top-level `wisp_reported IS DISTINCT FROM 'final'` is written out so that a
 * partial index carrying exactly this predicate (rows leave it once reported)
 * is usable as soon as it exists.
 */
async function owingIntentIds(limit: number): Promise<string[]> {
  const rows = await runOutsideDbContext(() => withSystemDbAccessContext(async () => Array.from((await db.execute(sql`
    SELECT id
      FROM action_intents
     WHERE trigger_kind = 'wisp_assessment'
       AND decided_via = 'policy'
       AND wisp_unattended_reason = 'authorized'
       AND wisp_reported IS DISTINCT FROM 'final'
       AND (
         (status = 'executing' AND wisp_command_id IS NOT NULL AND wisp_reported IS NULL)
         OR (status IN ('completed', 'failed', 'cancelled', 'expired', 'rejected')
             AND wisp_reported IS DISTINCT FROM 'final')
       )
     ORDER BY status_changed_at ASC NULLS FIRST, id ASC
     LIMIT ${limit}`)) as unknown as Iterable<{ id: string }>)));
  return rows.map((r) => r.id);
}

/**
 * The fix-watch `recover` tick's pass: reports every attempt in one bounded
 * batch, each in its own transaction. A failure is logged and reported to
 * Sentry, and the rest continue; the next tick retries it.
 */
export async function reconcileWispActionReports(
  limit: number = WISP_REPORT_RECONCILE_BATCH,
): Promise<{ scanned: number; reported: number; failed: number }> {
  const ids = await owingIntentIds(limit);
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
