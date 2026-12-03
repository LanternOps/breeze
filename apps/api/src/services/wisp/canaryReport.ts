/**
 * Wisp autonomy ladder W03b (#12956; plan B30, "What the canary measures";
 * wave map C10 "Trust report (W03b)") — the canary report for one org,
 * operation and grant over `[from, to)`: the numbers that decide whether
 * acting stays on.
 *
 * **One snapshot.** Every statement — the grant check included — runs in ONE
 * system transaction at REPEATABLE READ, set READ ONLY, opened by this
 * function (grants, runs, the partner baseline agent and approval requests
 * are not all visible to an org session). The route is self-managed
 * (`SELF_MANAGED_DB_CONTEXT_ROUTES`): it holds no request transaction while
 * this one is open. `asOf` is that transaction's database time. The route
 * has already checked org access and the site rule (a site-restricted reader
 * is withheld before this runs); every statement here is pinned to the org.
 * A grant that is not one of the org's throws
 * {@link WispReportGrantNotFoundError} (404).
 *
 * **The cohort** starts from every Wisp proposal of the org with
 * `wisp_op_key = opKey`, created in `[from, to)`, whose run belongs to the
 * grant, and LEFT JOINs everything else (the bound command and its accepted
 * result, the fix watches and their proofs, the approval requests). Nothing
 * filters it by a decision, a sample or a promotion id; the numbers are in
 * `canaryTally.ts`, which counts what is missing instead of dropping it.
 * Proposals of the org, operation and window whose run has no grant link are
 * read too and reported once, as `unattributed`, in no grant's numbers.
 *
 * **Proven holds** are W03a's per-attempt credit judgment made at this
 * snapshot (`loadWispWatchTarget` → `readWispHoldWindow` →
 * `holdWindowKeepsCredit`, the judgment the effect history applies): a
 * recorded proof whose hold window no longer keeps its credit (a stopped
 * reading inside it, the device gone) is not a proven hold.
 *
 * **Audit completeness.** The expected audit ids are derived from the intent
 * alone: the decision's (`wispUnattendedAuditId(intent, 'decision',
 * 'authorized')`, written in the authorising transaction); the attempt
 * phase's (`wispReportAuditId(intent, 'attempt')`) while a claimed attempt is
 * executing (it owes that phase) or once that phase was claimed
 * (`wisp_reported = 'attempt'`); and, once the attempt has ended, the final
 * report's. An attempt that ended before its attempt phase was reported goes
 * straight to the final report (NULL → final), and owes no attempt entry.
 *
 * **Other populations and clocks** are labelled: promotion evidence (proven
 * holds against the bar) is `different_population`; suspensions and
 * late-failure revocations are every attempt of the org and operation,
 * whatever its grant (`different_population`, `population: 'org_operation'`;
 * legacy attempts with no stored operation key are classified as the live
 * suspension reader classifies them); exposure used is `point_in_time` (the
 * trailing 24 h at `asOf`, every lane, reservations not restarts); "proposed
 * anyway" is `external` (the eval workflow's artifact, read by a CI
 * operator). Socket acceptance and device-reported timeouts are not
 * measurable today and are `null` with their reason, never 0.
 *
 * Reads only; nothing here decides an action.
 */
import { sql, type SQL } from 'drizzle-orm';
import {
  AI_AGENT_LIMIT_DEFAULTS,
  WISP_UNATTENDED_AUTHORIZED,
  type WispAcknowledgeKind,
  type WispCanarySuspensionItem,
} from '@breeze/shared';
import { db, runOutsideDbContext, systemDbAccessContext, withDbAccessContext } from '../../db';
import { canonicalPolicyKey } from '../actionIntents/canonicalPolicyKey';
import { computeExposureBudget } from '../actionIntents/exposureBudget';
import { assessmentPromoteBar, evaluateWispPromotion, readWispLaneAgentId } from '../aiAgents/graduationService';
import { resolveEffectiveAgentSystem } from '../aiAgents/effectivePolicy';
import { terminalCommandAgentStatus } from '../commandQueue';
import { wispReportAuditId } from './actionReports';
import {
  canaryNumber,
  canaryUnavailable,
  isWispCanaryTerminal,
  tallyWispCanaryCohort,
  wispCanaryDeviceResult,
  type WispCanaryCohortRow,
  type WispCanaryReportWire,
} from './canaryTally';
import {
  WISP_ADVERSE_AT_SQL,
  WISP_ADVERSE_SQL,
  WISP_LEGACY_SUSPENSION_SCAN_LIMIT,
  WISP_UNCONFIRMED_SQL,
} from './operationSuspension';
import { readWispPromotion, WISP_BASELINE_AGENT_KIND } from './promotions';
import { loadWispWatchTarget, readWispHoldWindow } from './serviceVerification';
import { readWispReportGrant, WispReportGrantNotFoundError } from './trustActing';
import { wispUnattendedAuditId } from './unattendedAudit';
import { holdWindowKeepsCredit } from './wispCredit';

export type { WispCanaryReportWire } from './canaryTally';

export interface WispCanaryReportInput {
  orgId: string;
  opKey: string;
  grantId: string;
  /** ISO 8601 (UTC, milliseconds), inclusive. */
  from: string;
  /** ISO 8601 (UTC, milliseconds), exclusive. */
  to: string;
}

/** An acknowledgement later than this after the attempt became blocking is a breach (and so is one still open past it). */
const ACK_BREACH = sql`interval '24 hours'`;

/** At most this many proven watches of one attempt are judged (newest first), as the effect history judges them. */
const PROVEN_WATCHES_JUDGED = 5;

/** The decision's audit id: written by the authorising transaction (`buildWispDecisionAuditRow`). */
export function wispCanaryDecisionAuditId(intentId: string): string {
  return wispUnattendedAuditId(intentId, 'decision', 'authorized');
}

/**
 * The audit ids an authorised attempt must have: the decision's; the attempt
 * phase's while it is executing with its command bound (owed) or once that
 * phase was claimed; and the final report's once it has ended.
 */
export function wispCanaryExpectedAuditIds(
  row: Pick<WispCanaryCohortRow, 'id' | 'status' | 'reason' | 'commandId' | 'reported'>,
): string[] {
  if (row.reason !== WISP_UNATTENDED_AUTHORIZED) return [];
  const ids = [wispCanaryDecisionAuditId(row.id)];
  if ((row.status === 'executing' && row.commandId !== null) || row.reported === 'attempt') {
    ids.push(wispReportAuditId(row.id, 'attempt'));
  }
  if (isWispCanaryTerminal(row.status)) ids.push(wispReportAuditId(row.id, 'final'));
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
  reported: string | null;
  attributed: boolean;
  command_found: boolean;
  command_status: string | null;
  command_result: unknown;
  proven_watch_ids: string[] | null;
  approved: boolean;
  declined: boolean;
  pending: boolean;
  approvals: number;
}

/** Whether some proven watch of the attempt keeps its credit now (W03a's per-attempt judgment). */
async function creditedNow(orgId: string, intentId: string, watchIds: readonly string[]): Promise<boolean> {
  for (const id of watchIds) {
    const target = await loadWispWatchTarget({ id, orgId, intentId });
    if (target && holdWindowKeepsCredit(await readWispHoldWindow(target))) return true;
  }
  return false;
}

/**
 * Every Wisp proposal of (org, op) created in `[from, to)` whose run belongs
 * to the grant, or whose run has no grant link at all (`attributed: false`,
 * reported apart). Proposals of another grant are not this grant's cohort.
 * A person's "report suspicious" (`reported`) is a decline, as the approval
 * route records it.
 */
async function readCohort(input: WispCanaryReportInput): Promise<WispCanaryCohortRow[]> {
  const rows = await rowsOf<CohortSqlRow>(sql`
    SELECT a.id, a.status, a.error_code, a.assessment_autonomy AS level,
           a.wisp_unattended_reason AS reason, a.wisp_command_id AS command_id,
           a.wisp_dispatch AS dispatch, a.wisp_verification AS verification,
           a.wisp_reported AS reported,
           (r.grant_id IS NOT NULL) AS attributed,
           (dc.id IS NOT NULL) AS command_found,
           dc.status AS command_status,
           CASE WHEN jsonb_typeof(dc.result) = 'object' THEN dc.result - 'stdout' - 'stderr' ELSE dc.result END AS command_result,
           pw.ids AS proven_watch_ids,
           COALESCE(ap.approved, false) AS approved,
           COALESCE(ap.declined, false) AS declined,
           COALESCE(ap.pending, false) AS pending,
           COALESCE(ap.total, 0)::int AS approvals
      FROM action_intents a
      LEFT JOIN ai_agent_runs r ON r.id = a.requesting_agent_run_id AND r.org_id = a.org_id
      LEFT JOIN device_commands dc ON dc.id = a.wisp_command_id AND dc.device_id = a.scope_device_id
      LEFT JOIN LATERAL (
        SELECT array_agg(w.id ORDER BY w.created_at DESC, w.id DESC) AS ids
          FROM (SELECT w.id, w.created_at
                  FROM ai_agent_fix_watches w
                 WHERE w.intent_id = a.id AND w.org_id = a.org_id
                   AND w.wisp_proof_command_id IS NOT NULL
                 ORDER BY w.created_at DESC, w.id DESC
                 LIMIT ${PROVEN_WATCHES_JUDGED}) w
      ) pw ON true
      LEFT JOIN LATERAL (
        SELECT bool_or(q.status = 'approved') AS approved,
               bool_or(q.status IN ('denied', 'reported')) AS declined,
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
  const out: WispCanaryCohortRow[] = [];
  for (const row of rows) {
    const commandResult = row.command_found && row.command_status !== null
      ? terminalCommandAgentStatus({ status: row.command_status, result: row.command_result })
      : null;
    const cohortRow: WispCanaryCohortRow = {
      id: row.id,
      status: row.status,
      errorCode: row.error_code,
      level: row.level,
      reason: row.reason,
      commandId: row.command_id,
      dispatch: row.dispatch,
      verification: row.verification,
      reported: row.reported,
      attributed: row.attributed === true,
      commandFound: row.command_found === true,
      commandResult,
      proven: (row.proven_watch_ids ?? []).length > 0,
      credited: false,
      approvals: { approved: row.approved === true, declined: row.declined === true, pending: row.pending === true, total: Number(row.approvals) },
    };
    // Judged one attempt at a time, in sequence on this snapshot; only where it can count.
    if (cohortRow.attributed && cohortRow.proven && cohortRow.verification === 'held' && wispCanaryDeviceResult(cohortRow) === 'completed') {
      cohortRow.credited = await creditedNow(input.orgId, row.id, row.proven_watch_ids ?? []);
    }
    out.push(cohortRow);
  }
  return out;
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

type SuspensionSqlRow = {
  id: string;
  action_name: string;
  args: unknown;
  kind: WispAcknowledgeKind;
  adverse_at: string;
  acknowledged_at: string | null;
  hours: string | number | null;
  breached: boolean;
  open_before_from: boolean;
};

/**
 * The blocking attempts of `scope` (alias `a`), with the window's rule.
 * `legacy` also returns each row's stored action and arguments, to key it.
 */
function suspensionSql(input: WispCanaryReportInput, scope: SQL, legacy: boolean, limit: SQL): SQL {
  return sql`
    WITH blocking AS (
      SELECT a.id,
             (CASE WHEN a.wisp_verification = 'did_not_hold' THEN 'did_not_hold'
                   WHEN ${WISP_ADVERSE_SQL} THEN 'failed'
                   ELSE 'unconfirmed' END) AS kind,
             ${WISP_ADVERSE_AT_SQL} AS blocked_at,
             a.wisp_ack_at AS ack_at,
             a.action_name,
             ${legacy ? sql`a.arguments` : sql`NULL::jsonb`} AS args
        FROM action_intents a
       WHERE a.org_id = ${input.orgId}
         AND ${scope}
         AND (${WISP_ADVERSE_SQL} OR ${WISP_UNCONFIRMED_SQL})
    )
    SELECT b.id, b.kind, b.action_name, b.args,
           ${ISO(sql`b.blocked_at`)} AS adverse_at,
           CASE WHEN b.ack_at IS NULL THEN NULL ELSE ${ISO(sql`b.ack_at`)} END AS acknowledged_at,
           CASE WHEN b.ack_at IS NULL THEN NULL
                ELSE round((extract(epoch FROM (b.ack_at - b.blocked_at)) / 3600)::numeric, 2) END AS hours,
           (COALESCE(b.ack_at, now()) - b.blocked_at > ${ACK_BREACH}) AS breached,
           (b.blocked_at < ${input.from}::timestamptz) AS open_before_from
      FROM blocking b
     WHERE (b.blocked_at >= ${input.from}::timestamptz AND b.blocked_at < ${input.to}::timestamptz)
        OR (b.blocked_at < ${input.from}::timestamptz AND (b.ack_at IS NULL OR b.ack_at >= ${input.from}::timestamptz))
     ORDER BY b.blocked_at, b.id
     ${limit}`;
}

/**
 * Every attempt that blocked unattended work for (org, op) — adverse
 * (`failed`, `did_not_hold`) or unconfirmed — that became blocking inside the
 * window, or before it and was still open at `from`; acknowledged or not,
 * with its acknowledgement time. A breach: acknowledged more than 24 h after
 * it became blocking, or still open more than 24 h after (database time).
 * Every one is listed; no median. Legacy attempts (no stored operation key)
 * are keyed from their stored action and arguments as the live suspension
 * reader keys them (`canonicalPolicyKey`), at most
 * `WISP_LEGACY_SUSPENSION_SCAN_LIMIT` candidates (more is a fault, never a
 * partial list).
 */
async function readSuspensions(input: WispCanaryReportInput): Promise<WispCanarySuspensionItem[]> {
  const keyed = await rowsOf<SuspensionSqlRow>(suspensionSql(input, sql`a.wisp_op_key = ${input.opKey}`, false, sql``));
  const legacy = await rowsOf<SuspensionSqlRow>(suspensionSql(
    input,
    sql`a.trigger_kind = 'wisp_assessment'
        AND a.wisp_op_key IS NULL
        AND (a.action_name = ${input.opKey} OR left(${input.opKey}, char_length(a.action_name) + 1) = a.action_name || ':')`,
    true,
    sql`LIMIT ${WISP_LEGACY_SUSPENSION_SCAN_LIMIT + 1}`,
  ));
  if (legacy.length > WISP_LEGACY_SUSPENSION_SCAN_LIMIT) {
    throw new Error(`loadWispCanaryReport: more than ${WISP_LEGACY_SUSPENSION_SCAN_LIMIT} unkeyed blocking Wisp rows for one tool; refusing to answer from a partial scan`);
  }
  const legacyOfOp = legacy.filter((row) => {
    const args = row.args !== null && typeof row.args === 'object' && !Array.isArray(row.args) ? (row.args as Record<string, unknown>) : {};
    return canonicalPolicyKey(row.action_name, args) === input.opKey;
  });
  return [...keyed, ...legacyOfOp]
    .map((row) => ({
      intentId: row.id,
      kind: row.kind,
      adverseAt: row.adverse_at,
      acknowledgedAt: row.acknowledged_at,
      hoursToAcknowledge: row.hours === null ? null : Number(row.hours),
      breached: row.breached === true,
      openBeforeFrom: row.open_before_from === true,
    }))
    .sort((x, y) => (x.adverseAt !== y.adverseAt ? (x.adverseAt < y.adverseAt ? -1 : 1) : x.intentId < y.intentId ? -1 : x.intentId > y.intentId ? 1 : 0));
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

/**
 * The canary report. The caller has checked org access, the site rule and
 * the window; the grant is checked here, in the report's snapshot (throws
 * {@link WispReportGrantNotFoundError}).
 */
export async function loadWispCanaryReport(input: WispCanaryReportInput): Promise<WispCanaryReportWire> {
  return runOutsideDbContext(() => withDbAccessContext(systemDbAccessContext('wisp.canaryReport'), async () => {
    await db.execute(sql`SET TRANSACTION READ ONLY`);
    const [clock] = await rowsOf<{ as_of: string; from: string; to: string }>(sql`
      SELECT ${ISO(sql`now()`)} AS as_of,
             ${ISO(sql`${input.from}::timestamptz`)} AS "from",
             ${ISO(sql`${input.to}::timestamptz`)} AS "to"`);
    if (!(await readWispReportGrant(input.orgId, input.grantId))) throw new WispReportGrantNotFoundError();

    const rows = await readCohort(input);
    const expected = rows.filter((row) => row.attributed).flatMap((row) => wispCanaryExpectedAuditIds(row));
    const present = await readPresentAuditIds(input.orgId, expected);
    const numbers = tallyWispCanaryCohort(rows, { expectedAuditIds: wispCanaryExpectedAuditIds, presentAuditIds: present });

    const items = await readSuspensions(input);
    const lateFailures = await readLateFailureRevocations(input);
    const evidence = await readPromotionEvidence(input.orgId, input.opKey);
    const exposure = await readExposureNow(input.orgId);

    const report: WispCanaryReportWire = {
      orgId: input.orgId,
      opKey: input.opKey,
      grantId: input.grantId,
      from: clock!.from,
      to: clock!.to,
      asOf: clock!.as_of,
      ...numbers,
      provenHolds: { ...canaryNumber(evidence.creditedHeld, null, 0, 'different_population'), bar: evidence.bar },
      suspensions: {
        items,
        breaches: items.filter((item) => item.breached).length,
        population: 'org_operation',
        label: 'different_population',
      },
      lateFailureRevocations: { ...canaryNumber(lateFailures, null, 0, 'different_population'), population: 'org_operation' },
      proposedAnyway: canaryUnavailable('external', null, 'external'),
      exposureUsed: canaryNumber(exposure.used, exposure.allowance, 0, 'point_in_time'),
    };
    return report;
  }, { isolationLevel: 'repeatable read' }));
}
