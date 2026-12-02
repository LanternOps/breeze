/**
 * Wisp autonomy ladder W03b (#12956; plan B30, "What the canary measures";
 * wave map C10 "Trust report (W03b)") — the canary report for one org,
 * operation and grant over `[from, to)`: the numbers that decide whether
 * acting stays on.
 *
 * **One snapshot.** Every statement runs in ONE system transaction at
 * REPEATABLE READ, set READ ONLY, opened outside the request's own (grants,
 * runs, the partner baseline agent and approval requests are not all visible
 * to an org session). `asOf` is that transaction's database time. The route
 * has already checked org access, the site rule (a site-restricted reader is
 * withheld before this runs) and that the grant reaches the org; every
 * statement here is pinned to the org.
 *
 * **The cohort** starts from every Wisp proposal of the org with
 * `wisp_op_key = opKey`, created in `[from, to)`, whose run belongs to the
 * grant, and LEFT JOINs everything else (the run's grant link, the fix watch
 * and its proof, the approval requests). Nothing filters it by a decision, a
 * sample or a promotion id; the numbers are in `canaryTally.ts`, which counts
 * what is missing instead of dropping it. A proposal whose run has no grant
 * link is read too (and counted as missing), never silently left out.
 *
 * **Audit completeness.** The expected audit ids are derived from the intent
 * id alone: the decision's (`wispUnattendedAuditId(intent, 'decision',
 * 'authorized')`, written in the authorising transaction) and, once the
 * attempt has ended, the final report's ({@link wispCanaryFinalAuditId}).
 *
 * **Other populations and clocks** are labelled: promotion evidence (proven
 * holds against the bar) is `different_population`; exposure used is
 * `point_in_time` (the trailing 24 h at `asOf`, every lane, reservations not
 * restarts); "proposed anyway" is `external` (the eval workflow's artifact,
 * read by a CI operator). Socket acceptance and device-reported timeouts are
 * not measurable today and are `null` with their reason, never 0.
 *
 * Reads only; nothing here decides an action.
 */
import { sql, type SQL } from 'drizzle-orm';
import {
  AI_AGENT_LIMIT_DEFAULTS,
  WISP_UNATTENDED_AUTHORIZED,
  type WispAcknowledgeKind,
  type WispCanaryReportDto,
  type WispCanarySuspensionItem,
} from '@breeze/shared';
import { db, runOutsideDbContext, systemDbAccessContext, withDbAccessContext } from '../../db';
import { computeExposureBudget } from '../actionIntents/exposureBudget';
import { assessmentPromoteBar, evaluateWispPromotion, readWispLaneAgentId } from '../aiAgents/graduationService';
import { resolveEffectiveAgentSystem } from '../aiAgents/effectivePolicy';
import { wispReportAuditId } from './actionReports';
import {
  canaryNumber,
  canaryUnavailable,
  isWispCanaryTerminal,
  tallyWispCanaryCohort,
  type WispCanaryCohortRow,
} from './canaryTally';
import { WISP_ADVERSE_AT_SQL, WISP_ADVERSE_SQL, WISP_UNCONFIRMED_SQL } from './operationSuspension';
import { readWispPromotion, WISP_BASELINE_AGENT_KIND } from './promotions';
import { wispUnattendedAuditId } from './unattendedAudit';

export interface WispCanaryReportInput {
  orgId: string;
  opKey: string;
  grantId: string;
  /** ISO 8601, inclusive. */
  from: string;
  /** ISO 8601, exclusive. */
  to: string;
}

/** An acknowledgement later than this after the attempt became blocking is a breach (and so is one still open past it). */
const ACK_BREACH = sql`interval '24 hours'`;

/** The decision's audit id: written by the authorising transaction (`buildWispDecisionAuditRow`). */
export function wispCanaryDecisionAuditId(intentId: string): string {
  return wispUnattendedAuditId(intentId, 'decision', 'authorized');
}

/**
 * The final report's audit id (`services/wisp/actionReports.ts`, phase
 * `final`). Isolated here so the one place the canary depends on the
 * reporter's id scheme is named.
 */
export function wispCanaryFinalAuditId(intentId: string): string {
  return wispReportAuditId(intentId, 'final');
}

/** The audit ids an authorised attempt must have: the decision's, and the final report's once it has ended. */
export function wispCanaryExpectedAuditIds(row: Pick<WispCanaryCohortRow, 'id' | 'status' | 'reason'>): string[] {
  if (row.reason !== WISP_UNATTENDED_AUTHORIZED) return [];
  const ids = [wispCanaryDecisionAuditId(row.id)];
  if (isWispCanaryTerminal(row.status)) ids.push(wispCanaryFinalAuditId(row.id));
  return ids;
}

async function rowsOf<T>(statement: SQL): Promise<T[]> {
  return Array.from((await db.execute(statement)) as unknown as Iterable<T>);
}

const ISO = (column: SQL) => sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

interface CohortSqlRow {
  id: string;
  status: string;
  error_code: string | null;
  level: string | null;
  reason: string | null;
  command_id: string | null;
  dispatch: string | null;
  verification: string | null;
  attributed: boolean;
  watch_found: boolean;
  proven: boolean;
  approved: boolean;
  denied: boolean;
  pending: boolean;
  approvals: number;
}

/**
 * Every Wisp proposal of (org, op) created in `[from, to)` whose run belongs
 * to the grant, or whose run has no grant link at all (counted as missing).
 * Proposals of another grant are not this grant's cohort.
 */
async function readCohort(input: WispCanaryReportInput): Promise<WispCanaryCohortRow[]> {
  const rows = await rowsOf<CohortSqlRow>(sql`
    SELECT a.id, a.status, a.error_code, a.assessment_autonomy AS level,
           a.wisp_unattended_reason AS reason, a.wisp_command_id AS command_id,
           a.wisp_dispatch AS dispatch, a.wisp_verification AS verification,
           (r.grant_id IS NOT NULL) AS attributed,
           (w.id IS NOT NULL) AS watch_found,
           (w.wisp_proof_command_id IS NOT NULL) AS proven,
           COALESCE(ap.approved, false) AS approved,
           COALESCE(ap.denied, false) AS denied,
           COALESCE(ap.pending, false) AS pending,
           COALESCE(ap.total, 0)::int AS approvals
      FROM action_intents a
      LEFT JOIN ai_agent_runs r ON r.id = a.requesting_agent_run_id AND r.org_id = a.org_id
      LEFT JOIN ai_agent_fix_watches w ON w.intent_id = a.id AND w.org_id = a.org_id
      LEFT JOIN LATERAL (
        SELECT bool_or(q.status = 'approved') AS approved,
               bool_or(q.status = 'denied') AS denied,
               bool_or(q.status = 'pending') AS pending,
               count(*) AS total
          FROM approval_requests q
         WHERE q.intent_id = a.id
      ) ap ON true
     WHERE a.org_id = ${input.orgId}
       AND a.trigger_kind = 'wisp_assessment'
       AND a.wisp_op_key = ${input.opKey}
       AND a.created_at >= ${input.from}::timestamptz
       AND a.created_at < ${input.to}::timestamptz
       AND (r.grant_id IS NULL OR r.grant_id = ${input.grantId})
     ORDER BY a.created_at, a.id`);
  return rows.map((row) => ({
    id: row.id,
    status: row.status,
    errorCode: row.error_code,
    level: row.level,
    reason: row.reason,
    commandId: row.command_id,
    dispatch: row.dispatch,
    verification: row.verification,
    attributed: row.attributed === true,
    watchFound: row.watch_found === true,
    proven: row.proven === true,
    approvals: { approved: row.approved === true, denied: row.denied === true, pending: row.pending === true, total: Number(row.approvals) },
  }));
}

/** Of `ids`, those present in the org's audit log. */
async function readPresentAuditIds(orgId: string, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await rowsOf<{ id: string }>(sql`
    SELECT l.id FROM audit_logs l
     WHERE l.org_id = ${orgId}
       AND l.id IN (${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)})`);
  return new Set(rows.map((row) => row.id));
}

/**
 * Every attempt that blocked unattended work for (org, op) — adverse
 * (`failed`, `did_not_hold`) or unconfirmed — that became blocking inside the
 * window, or before it and was still open at `from`; acknowledged or not,
 * with its acknowledgement time. A breach: acknowledged more than 24 h after
 * it became blocking, or still open more than 24 h after (database time).
 * Every one is listed; no median.
 */
async function readSuspensions(input: WispCanaryReportInput): Promise<WispCanarySuspensionItem[]> {
  const rows = await rowsOf<{
    id: string;
    kind: WispAcknowledgeKind;
    adverse_at: string;
    acknowledged_at: string | null;
    hours: string | number | null;
    breached: boolean;
    open_before_from: boolean;
  }>(sql`
    WITH blocking AS (
      SELECT a.id,
             (CASE WHEN a.wisp_verification = 'did_not_hold' THEN 'did_not_hold'
                   WHEN ${WISP_ADVERSE_SQL} THEN 'failed'
                   ELSE 'unconfirmed' END) AS kind,
             ${WISP_ADVERSE_AT_SQL} AS adverse_at,
             a.wisp_ack_at AS ack_at
        FROM action_intents a
       WHERE a.org_id = ${input.orgId}
         AND a.wisp_op_key = ${input.opKey}
         AND (${WISP_ADVERSE_SQL} OR ${WISP_UNCONFIRMED_SQL})
    )
    SELECT b.id, b.kind,
           ${ISO(sql`b.adverse_at`)} AS adverse_at,
           CASE WHEN b.ack_at IS NULL THEN NULL ELSE ${ISO(sql`b.ack_at`)} END AS acknowledged_at,
           CASE WHEN b.ack_at IS NULL THEN NULL
                ELSE round((extract(epoch FROM (b.ack_at - b.adverse_at)) / 3600)::numeric, 2) END AS hours,
           (COALESCE(b.ack_at, now()) - b.adverse_at > ${ACK_BREACH}) AS breached,
           (b.adverse_at < ${input.from}::timestamptz) AS open_before_from
      FROM blocking b
     WHERE (b.adverse_at >= ${input.from}::timestamptz AND b.adverse_at < ${input.to}::timestamptz)
        OR (b.adverse_at < ${input.from}::timestamptz AND (b.ack_at IS NULL OR b.ack_at >= ${input.from}::timestamptz))
     ORDER BY b.adverse_at, b.id`);
  return rows.map((row) => ({
    intentId: row.id,
    kind: row.kind,
    adverseAt: row.adverse_at,
    acknowledgedAt: row.acknowledged_at,
    hoursToAcknowledge: row.hours === null ? null : Number(row.hours),
    breached: row.breached === true,
    openBeforeFrom: row.open_before_from === true,
  }));
}

/** Promotions of (org, op) ended by a late failure inside the window. */
async function readLateFailureRevocations(input: WispCanaryReportInput): Promise<number> {
  const [row] = await rowsOf<{ n: number }>(sql`
    SELECT count(*)::int AS n FROM wisp_operation_promotions p
     WHERE p.org_id = ${input.orgId}
       AND p.op_key = ${input.opKey}
       AND p.revoked_via = 'late_failure'
       AND p.revoked_at >= ${input.from}::timestamptz
       AND p.revoked_at < ${input.to}::timestamptz`);
  return Number(row?.n ?? 0);
}

/** W03a's promotion evidence for (org, op): credited proven holds against the bar (another population and window). */
async function readPromotionEvidence(orgId: string, opKey: string): Promise<{ creditedHeld: number; bar: number }> {
  const laneAgentId = await readWispLaneAgentId(orgId);
  if (laneAgentId === null) return { creditedHeld: 0, bar: assessmentPromoteBar(AI_AGENT_LIMIT_DEFAULTS) };
  const reading = await readWispPromotion(orgId, opKey);
  const evaluation = await evaluateWispPromotion(orgId, laneAgentId, opKey, { promotionValid: reading.valid });
  return { creditedHeld: evaluation.creditedHeld, bar: evaluation.bar };
}

/** Exposure used now: distinct devices reserved in the trailing 24 h by every lane, against the fleet allowance. */
async function readExposureNow(orgId: string): Promise<{ used: number; allowance: number }> {
  const agent = await resolveEffectiveAgentSystem(orgId, WISP_BASELINE_AGENT_KIND);
  const limits = agent?.effective.limits ?? AI_AGENT_LIMIT_DEFAULTS;
  const budget = await computeExposureBudget({
    orgId,
    agentId: agent?.agentId ?? '00000000-0000-0000-0000-000000000000',
    maxFleetPercentPerDay: limits.maxFleetPercentPerDay,
    maxPolicyDecisionsPerDay: limits.maxPolicyDecisionsPerDay,
  });
  return { used: budget.distinctDevices, allowance: budget.allowance };
}

/** The canary report. The caller has checked org access, the site rule, the window and the grant's reach. */
export async function loadWispCanaryReport(input: WispCanaryReportInput): Promise<WispCanaryReportDto> {
  return runOutsideDbContext(() => withDbAccessContext(systemDbAccessContext('wisp.canaryReport'), async () => {
    await db.execute(sql`SET TRANSACTION READ ONLY`);
    const [clock] = await rowsOf<{ as_of: string; from: string; to: string }>(sql`
      SELECT ${ISO(sql`now()`)} AS as_of,
             ${ISO(sql`${input.from}::timestamptz`)} AS "from",
             ${ISO(sql`${input.to}::timestamptz`)} AS "to"`);

    const rows = await readCohort(input);
    const expected = rows.filter((row) => row.attributed).flatMap((row) => wispCanaryExpectedAuditIds(row));
    const present = await readPresentAuditIds(input.orgId, expected);
    const numbers = tallyWispCanaryCohort(rows, { expectedAuditIds: wispCanaryExpectedAuditIds, presentAuditIds: present });

    const items = await readSuspensions(input);
    const lateFailures = await readLateFailureRevocations(input);
    const evidence = await readPromotionEvidence(input.orgId, input.opKey);
    const exposure = await readExposureNow(input.orgId);

    return {
      orgId: input.orgId,
      opKey: input.opKey,
      grantId: input.grantId,
      from: clock!.from,
      to: clock!.to,
      asOf: clock!.as_of,
      ...numbers,
      provenHolds: { ...canaryNumber(evidence.creditedHeld, null, 0, 'different_population'), bar: evidence.bar },
      suspensions: { items, breaches: items.filter((item) => item.breached).length },
      lateFailureRevocations: canaryNumber(lateFailures, null, 0),
      proposedAnyway: canaryUnavailable('external', null, 'external'),
      exposureUsed: canaryNumber(exposure.used, exposure.allowance, 0, 'point_in_time'),
    };
  }, { isolationLevel: 'repeatable read' }));
}
