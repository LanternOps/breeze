/**
 * Wisp autonomy ladder W02 (#12956, R9; plan D10; wave map C10) — the trust
 * report: what Wisp proposed in one org over a window, what became of each
 * proposal, and which operations are suspended.
 *
 * The report reads in ONE snapshot of its own ({@link loadWispTrustReport}), in
 * the reader's own access context, with every query filtered by `orgId`; the
 * suspensions page reads on the caller's request context. The route checks
 * org access and the site rule (a
 * site-restricted caller gets `{ withheld: 'site_restricted' }`, before
 * anything here runs) — nothing in this file reads a device name for a caller
 * who has not passed it.
 *
 * **The counts** (`WispTrustCounts`), over every Wisp row
 * (`trigger_kind = 'wisp_assessment'`) created inside the window, by
 * operation key. Each row counts once in `proposed` and once in exactly one of
 * the outcome counts, read with the card's own derivation
 * (`deriveConcernProposalState`, `@breeze/shared`):
 *  - `notSent`: never sent to a person — Record only (`wisp_record_only`) or
 *    refused (`wisp_refused:*`). Ruling 1 (wave map "Open rulings") changes
 *    only this count.
 *  - `awaitingApproval`: `pending_approval`.
 *  - `acceptedByPolicy` / `acceptedByPerson`: every row a decision let through
 *    (`approved`, `executing`, `completed`, `failed`, and `not_run`). By policy
 *    only when `decided_via` is one of Breeze's automated channels (the set
 *    concerns.ts reads `decidedBy: 'policy'` from); any other accepted row —
 *    including one with no recorded channel — is a person's, so policy is
 *    never credited with an acceptance it did not make.
 *  - `declined`: `rejected`.
 *  - `expiredOrWithdrawn`: `expired`, a `cancelled` row that is not a closed
 *    proposal, and any status this build does not know.
 * Then, for accepted rows only, what happened after the acceptance:
 *  - `notRunRunning` / `notRunUnconfirmed`: refused at release because
 *    monitoring did not show the service stopped (`wisp_service_running` /
 *    `wisp_service_unconfirmed`); nothing was sent.
 *  - `notRunWithdrawn` (W03b): an authorised attempt withdrawn before
 *    sending (`cancelled`, `wisp_withdrawn:<reason>`); `notRunNotDelivered`
 *    (W03b): one that could not be delivered (`failed`, `wisp_not_delivered`).
 *    A not-run reason this build does not know is `notRunOther`.
 *  - `done`: `completed`.
 *  - A `failed` attempt is counted by its dispatch disposition
 *    (`failureDisposition`: the written `wisp_dispatch`, else C7's reading of
 *    a row with none): `indeterminate` (may have acted, no proof either way)
 *    in `indeterminate` only; `dispatched` in `failed` (failed after it was
 *    sent); `not_dispatched` — a command refused before send, no command row,
 *    a stop before the tool ran, or a legacy row never claimed — in
 *    `notRunOther` (approved, never sent for another reason).
 *  - A `done` attempt whose disposition is `indeterminate` is also counted in
 *    `indeterminate`, beside `done`.
 *  - `held` / `didNotHold` / `unknown` / `checking` / `notChecked`: for a
 *    `done` row only, `deriveProposalVerification` over the written verdict
 *    (`wisp_verification`), the attempt's fix watch (`ai_agent_fix_watches`
 *    joined on `intent_id` within the org) and whether Wisp watches the
 *    operation (`isWispWatchableOpKey`). They partition `done`.
 *
 * **Legacy rows** (written before W02, no `wisp_op_key`) are keyed from their
 * stored `action_name` + `arguments` with `canonicalPolicyKey`, at most
 * {@link WISP_TRUST_LEGACY_ROW_LIMIT} of them (newest first); the rest are
 * reported in `legacyRowsOmitted` and in no count. A refused row stores only
 * `{ action }`, so a legacy refusal of a multiplexer whose sub-operation key is
 * not `action` (`TOOL_ACTION_INPUT_KEYS`, e.g. `execute_command`'s
 * `commandType`) cannot be keyed: it is counted in `unclassified` and in the
 * totals, never under a guessed operation.
 *
 * **Operations** are ordered by `proposed` descending (then key), at most
 * `WISP_TRUST_MAX_OPERATIONS`; `totals` cover every operation. The pilot
 * operation (`WISP_PILOT_OP_KEY`) is always listed (W03a, wave map C10 "Trust
 * row"), with zero counts when the window has none of its rows; any other
 * operation is listed only when the window has a row of it. Each listed
 * operation carries Wisp's graduation lane (`loadWispAssessmentGraduations`;
 * `null` when the org has no triage agent; its `promoted` is the Wisp
 * promotion read below, never the ordinary grant), `adverseCount`, the number
 * of its unacknowledged adverse attempts (`readWispOperationSuspension`, any
 * age: a suspension does not expire with the window), and, for the pilot
 * operation only, `promotion` ({@link loadWispPilotPromotion}). The pilot's
 * `adverseCount` is read in the promotion's own snapshot, so the row's
 * validity and its suspension always agree. From W03b the pilot's
 * `adverseCount` counts exactly what blocks unattended work
 * (`readWispOperationBlocked`: the unacknowledged adverse attempts plus the
 * unacknowledged policy-authorised attempts that ended "could not confirm"),
 * the same attempts the suspensions page lists for it, so "> 0 = suspended"
 * holds for both kinds. The promotion also says whether
 * a request is waiting and whether the person reading can request one now
 * (`requestRefusal`); the web keeps no memory of a request of its own.
 *
 * **Nothing acts.** The promotion is shown, never used: this file reads the
 * promotion record to display it and passes no reading to anything that
 * decides an action (`wispPromotionReaders.contract.test.ts` lists it as a
 * display reader).
 */
import { sql, type SQL } from 'drizzle-orm';
import {
  AI_AGENT_LIMIT_DEFAULTS,
  deriveConcernProposalState,
  deriveProposalVerification,
  isWispWatchableOpKey,
  parseWispClosedErrorCode,
  wispNotRunReason,
  WISP_PILOT_OP_KEY,
  WISP_TRUST_MAX_OPERATIONS,
  type AiAgentImpactWindow,
  type WispAdverseAttemptDto,
  type WispPromotionCurrentDto,
  type WispPromotionPendingDto,
  type WispPromotionRequestRefusal,
  type WispSuspensionPageDto,
  type WispTrustCounts,
  type WispTrustOperationRow,
  type WispTrustPromotionDto,
  type WispTrustReportDto,
} from '@breeze/shared';
import { wispActingAvailable, wispEvidenceEnabled } from '../../config/env';
import {
  db as ambientDb,
  runOutsideDbContext,
  systemDbAccessContext,
  withDbAccessContext,
  withSystemReadInReadOnlyTransaction,
  type Database,
  type DbAccessContext,
} from '../../db';
import { canonicalPolicyKey } from '../actionIntents/canonicalPolicyKey';
import {
  assessmentPromoteBar,
  evaluateWispPromotion,
  firstWispPromotionBlockedReason,
  loadWispAssessmentGraduations,
  readWispLaneAgentId,
  type WispPromotionEvaluation,
} from '../aiAgents/graduationService';
import { TOOL_ACTION_INPUT_KEYS } from '../aiToolActionKey';
import {
  pageWispSuspensions,
  readWispOperationBlocked,
  readWispOperationSuspension,
  WISP_ADVERSE_AT_PATTERN,
  type WispSuspensionCursor,
} from './operationSuspension';
import { readWispBaselineAgentId, readWispPromotion, WISP_BASELINE_AGENT_KIND } from './promotions';
import { readWispActingLine, readWispReportGrant, WispReportGrantNotFoundError } from './trustActing';

/** At most this many legacy (unkeyed) rows are keyed per report. */
export const WISP_TRUST_LEGACY_ROW_LIMIT = 10_000;

/**
 * `decided_via` values written by Breeze's automation, never by a person.
 * The same set `services/wisp/concerns.ts` reads `decidedBy: 'policy'` from.
 */
const AUTOMATED_DECIDED_VIA: ReadonlySet<string> = new Set(['policy', 'ticket_autonomy', 'script_reviewer']);

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** One stored attempt (or `n` identical ones) as the counts read it. */
export interface WispTrustTallyRow {
  status: string;
  errorCode: string | null;
  decidedVia: string | null;
  wispDispatch: string | null;
  wispVerification: string | null;
  /** The attempt's fix watch state, or null with no watch. */
  watchState: string | null;
  /** `isWispWatchableOpKey(opKey)`. */
  watchable: boolean;
  /** `execution_started_at` is set (the attempt was claimed for release). Read only when there is no disposition. */
  claimed?: boolean;
  /** `executed_at` is set. Read only when there is no disposition. */
  executed?: boolean;
  n: number;
}

/** A keyed group: rows with a stored `wisp_op_key`. `watchable` is derived from the key. */
export type WispTrustKeyedRow = Omit<WispTrustTallyRow, 'watchable'> & { opKey: string; watchable?: boolean };

/** A legacy row: no stored key; keyed from `actionName` + `args`. `watchable` is derived from that key. */
export type WispTrustLegacyRow = Omit<WispTrustTallyRow, 'watchable'> & { actionName: string; args: unknown; watchable?: boolean };

export function emptyWispTrustCounts(): WispTrustCounts {
  return {
    proposed: 0,
    notSent: 0,
    awaitingApproval: 0,
    acceptedByPerson: 0,
    acceptedByPolicy: 0,
    declined: 0,
    expiredOrWithdrawn: 0,
    notRunRunning: 0,
    notRunUnconfirmed: 0,
    notRunOther: 0,
    notRunWithdrawn: 0,
    notRunNotDelivered: 0,
    done: 0,
    failed: 0,
    indeterminate: 0,
    held: 0,
    didNotHold: 0,
    unknown: 0,
    checking: 0,
    notChecked: 0,
  };
}

/**
 * The disposition of a `failed` attempt: the written one, else C7's reading of
 * a row with none — the suspension's adverse rule (`executed_at` set and not
 * `execution_lost`) is a sent failure; any other claimed or reaped row may
 * have run and reads as `indeterminate`; a row never claimed ran nothing and
 * reads as `not_dispatched`.
 */
function failureDisposition(row: WispTrustTallyRow): string {
  if (row.wispDispatch !== null) return row.wispDispatch;
  if (row.errorCode === 'execution_lost') return 'indeterminate';
  if (row.executed) return 'dispatched';
  return row.claimed ? 'indeterminate' : 'not_dispatched';
}

/** Adds one row (`n` attempts) to `counts`, as the header defines each count. */
export function addWispTrustRow(counts: WispTrustCounts, row: WispTrustTallyRow): void {
  const { n } = row;
  counts.proposed += n;
  const state = deriveConcernProposalState({ status: row.status, errorCode: row.errorCode });
  switch (state) {
    case 'would_do':
    case 'refused':
      counts.notSent += n;
      return;
    case 'awaiting_approval':
      counts.awaitingApproval += n;
      return;
    case 'declined':
      counts.declined += n;
      return;
    case 'expired':
    case 'withdrawn':
      counts.expiredOrWithdrawn += n;
      return;
    case 'accepted':
    case 'done':
    case 'failed':
    case 'not_run':
      break;
  }

  if (row.decidedVia !== null && AUTOMATED_DECIDED_VIA.has(row.decidedVia)) counts.acceptedByPolicy += n;
  else counts.acceptedByPerson += n;

  if (state === 'not_run') {
    // Each not-run row by its own reason (W03b); a reason this build does not
    // know is "not run for another reason", never folded into another bucket.
    switch (wispNotRunReason(row.errorCode)) {
      case 'service_running': counts.notRunRunning += n; break;
      case 'unconfirmed': counts.notRunUnconfirmed += n; break;
      case 'withdrawn': counts.notRunWithdrawn += n; break;
      case 'not_sent': counts.notRunNotDelivered += n; break;
      default: counts.notRunOther += n; break;
    }
    return;
  }
  if (state === 'failed') {
    switch (failureDisposition(row)) {
      case 'indeterminate': counts.indeterminate += n; break;
      case 'not_dispatched': counts.notRunOther += n; break;
      // `dispatched`, and any value this build does not know: never read as "not sent".
      default: counts.failed += n; break;
    }
    return;
  }
  if (state !== 'done') return;

  if (row.wispDispatch === 'indeterminate') counts.indeterminate += n;
  counts.done += n;
  const verification = deriveProposalVerification({
    state,
    verdict: row.wispVerification,
    watchState: row.watchState,
    watchable: row.watchable,
  });
  switch (verification) {
    case 'held': counts.held += n; break;
    case 'did_not_hold': counts.didNotHold += n; break;
    case 'checking': counts.checking += n; break;
    case 'not_checked': counts.notChecked += n; break;
    default: counts.unknown += n; break;
  }
}

/**
 * True for a legacy refusal whose operation cannot be recovered: a refused
 * row keeps only `{ action }`, so a multiplexer keyed on anything else lost
 * its sub-operation.
 */
function isUnclassifiedLegacyRow(row: Pick<WispTrustLegacyRow, 'status' | 'errorCode' | 'actionName'>): boolean {
  return row.status === 'cancelled'
    && parseWispClosedErrorCode(row.errorCode)?.kind === 'refused'
    && Object.prototype.hasOwnProperty.call(TOOL_ACTION_INPUT_KEYS, row.actionName);
}

function storedArguments(args: unknown): Record<string, unknown> {
  return args !== null && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
}

export interface WispTrustSummary {
  totals: WispTrustCounts;
  /** Sorted and capped; without graduation or adverse counts yet. */
  operations: Array<{ opKey: string; counts: WispTrustCounts }>;
  unclassified: number;
  legacyRowsOmitted: number;
}

function byProposedThenKey(a: { opKey: string; counts: WispTrustCounts }, b: { opKey: string; counts: WispTrustCounts }): number {
  return b.counts.proposed - a.counts.proposed || (a.opKey < b.opKey ? -1 : a.opKey > b.opKey ? 1 : 0);
}

/** The counts of one report from its grouped keyed rows and its legacy rows. */
export function summarizeWispTrust(input: {
  keyed: readonly WispTrustKeyedRow[];
  legacy: readonly WispTrustLegacyRow[];
  /** Every legacy row in the window, including those past the scan. */
  legacyTotal: number;
  /**
   * Operations listed whether or not the window has a row of theirs (zero
   * counts then), and never cut by the cap: they take their slots first and
   * the busiest other operations fill the rest. Sorted like every other row.
   */
  alwaysListed?: readonly string[];
}): WispTrustSummary {
  const totals = emptyWispTrustCounts();
  const byKey = new Map<string, WispTrustCounts>();
  const add = (opKey: string, row: Omit<WispTrustTallyRow, 'watchable'>) => {
    const tallied: WispTrustTallyRow = { ...row, watchable: isWispWatchableOpKey(opKey) };
    let counts = byKey.get(opKey);
    if (!counts) {
      counts = emptyWispTrustCounts();
      byKey.set(opKey, counts);
    }
    addWispTrustRow(counts, tallied);
    addWispTrustRow(totals, tallied);
  };

  for (const row of input.keyed) add(row.opKey, row);

  let unclassified = 0;
  for (const row of input.legacy) {
    if (isUnclassifiedLegacyRow(row)) {
      unclassified += row.n;
      // Still the org's proposal: counted in the totals, under no operation.
      addWispTrustRow(totals, { ...row, watchable: false });
      continue;
    }
    add(canonicalPolicyKey(row.actionName, storedArguments(row.args)), row);
  }

  const pinned = new Set((input.alwaysListed ?? []).slice(0, WISP_TRUST_MAX_OPERATIONS));
  for (const opKey of pinned) if (!byKey.has(opKey)) byKey.set(opKey, emptyWispTrustCounts());
  const all = [...byKey.entries()].map(([opKey, counts]) => ({ opKey, counts })).sort(byProposedThenKey);
  const operations = [
    ...all.filter((o) => pinned.has(o.opKey)),
    ...all.filter((o) => !pinned.has(o.opKey)).slice(0, WISP_TRUST_MAX_OPERATIONS - pinned.size),
  ].sort(byProposedThenKey);

  return {
    totals,
    operations,
    unclassified,
    legacyRowsOmitted: Math.max(0, input.legacyTotal - input.legacy.length),
  };
}

// --- Reads --------------------------------------------------------------------

async function rowsOf<T>(executor: Database, statement: SQL): Promise<T[]> {
  return Array.from((await executor.execute(statement)) as unknown as Iterable<T>);
}

/** Wisp rows of the org created inside the window (database time). */
function inWindow(orgId: string, windowDays: AiAgentImpactWindow): SQL {
  return sql`a.org_id = ${orgId}
    AND a.trigger_kind = 'wisp_assessment'
    AND a.created_at >= now() - make_interval(days => ${windowDays})`;
}

/** The attempt's fix watch, pinned to its org (at most one per intent: the partial unique index on intent_id). */
const WATCH_JOIN = sql`LEFT JOIN ai_agent_fix_watches w ON w.intent_id = a.id AND w.org_id = a.org_id`;

interface TallyColumns {
  status: string;
  claimed: boolean;
  executed: boolean;
  error_code: string | null;
  decided_via: string | null;
  wisp_dispatch: string | null;
  wisp_verification: string | null;
  watch_state: string | null;
}

function tallyOf(row: TallyColumns): Omit<WispTrustTallyRow, 'watchable' | 'n'> {
  return {
    status: row.status,
    errorCode: row.error_code,
    decidedVia: row.decided_via,
    wispDispatch: row.wisp_dispatch,
    wispVerification: row.wisp_verification,
    watchState: row.watch_state,
    claimed: row.claimed,
    executed: row.executed,
  };
}

/** What a person reads for a user who no longer exists (never their id). */
export const WISP_TRUST_UNKNOWN_USER = 'Unknown user';

/** The pilot operation's promotion standing, and the two facts the report must give from the same snapshot. */
export interface WispPilotPromotion {
  dto: WispTrustPromotionDto;
  /** Whether its newest promotion is valid now. */
  valid: boolean;
  /**
   * What blocks unattended work for the pilot operation (its unacknowledged
   * adverse attempts plus, W03b, its unacknowledged unconfirmed ones), read in
   * the same snapshot as `valid`.
   */
  adverseCount: number;
}

/** The person reading the report: whether they can request a promotion is said for them. */
export interface WispTrustReader {
  userId: string;
}

/** The tool and arguments the promote route files a Wisp-lane request of the pilot with (`routes/aiAgents.ts`). */
const WISP_PROMOTION_TOOL = 'manage_ai_agents';
function wispPromotionRequestArguments(orgId: string): Record<string, unknown> {
  return { action: 'authorize_supervised_key', kind: WISP_BASELINE_AGENT_KIND, opKey: WISP_PILOT_OP_KEY, orgId, lane: 'wisp' };
}

/**
 * The newest Wisp-lane request of the pilot for `orgId` still waiting for its
 * second person (`pending_approval`, its approval deadline not passed, in
 * database time), with the asker's name. Runs in the pilot's transaction.
 */
async function readPendingWispPromotionRequest(orgId: string): Promise<WispPromotionPendingDto | null> {
  const [row] = await rowsOf<{ requested_at: string; name: string | null }>(ambientDb, sql`
    SELECT to_char(a.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS requested_at,
           NULLIF(btrim(u.name), '') AS name
      FROM action_intents a
      LEFT JOIN users u ON u.id = a.requested_by_user_id
     WHERE a.org_id = ${orgId}
       AND a.status = 'pending_approval'
       AND a.action_name = ${WISP_PROMOTION_TOOL}
       AND a.arguments->>'action' = 'authorize_supervised_key'
       AND a.arguments->>'lane' = 'wisp'
       AND a.arguments->>'opKey' = ${WISP_PILOT_OP_KEY}
       AND COALESCE(a.approval_expires_at, a.expires_at) > now()
     ORDER BY a.created_at DESC, a.id DESC
     LIMIT 1`);
  if (!row) return null;
  return { requestedBy: row.name ?? WISP_TRUST_UNKNOWN_USER, requestedAt: row.requested_at };
}

/**
 * Whether someone other than `readerUserId` could approve a Wisp-lane request
 * of the pilot in `orgId`: the pool `createActionIntent` fans a four-eyes
 * request out to (`resolveIntentApprovers` with the same org-wide-governance
 * and partner-axis flags it derives from the same arguments), less the
 * requester. The Wisp lane has no sole-operator fallback, so an empty pool is
 * the promote route's `no_eligible_approvers` (or its site-ceiling variant).
 * Opens its own system reads, outside the request's context, as the route's
 * call does.
 */
async function someoneElseCanApprove(orgId: string, readerUserId: string | null): Promise<boolean> {
  const args = wispPromotionRequestArguments(orgId);
  const [{ resolveIntentApprovers }, { intentRequiresPartnerAxisApprover }, { isOrgWideGovernanceIntent }] = await Promise.all([
    import('../actionIntents/intentApprovers'),
    import('../actionIntents/partnerAxisApprover'),
    import('../actionIntents/orgWideGovernanceTools'),
  ]);
  return runOutsideDbContext(async () => {
    const requirePartnerAxis = await intentRequiresPartnerAxisApprover({ actionName: WISP_PROMOTION_TOOL, arguments: args, orgId });
    const approvers = await resolveIntentApprovers(orgId, {
      requireOrgWideGovernance: isOrgWideGovernanceIntent(WISP_PROMOTION_TOOL, args),
      ...(requirePartnerAxis ? { requirePartnerAxis } : {}),
    });
    return approvers.some((userId) => userId !== readerUserId);
  });
}

/**
 * The promotion standing of the pilot operation (wave map C10 "Trust row",
 * C12; plan D3, D6) for an org the caller has ALREADY authorized (org access
 * and the site rule, in the route). Reads only.
 *
 * One system transaction at REPEATABLE READ, opened outside the request's own
 * (the partner baseline agent is invisible to an org session, and either
 * person may be a partner-level user): every read below sees ONE snapshot, so
 * the promotion's validity, its progress, the operation's suspension and a
 * waiting request always agree with each other (a failure committed part-way
 * through is in all of them or in none). Every read in it is pinned to
 * `orgId`, or to the user ids on this org's own rows, and only their names
 * leave it.
 *
 *  - `current`: the newest promotion row with its validity derived now
 *    (`readWispPromotion`): valid, or why it no longer counts.
 *  - `creditedHeld`, `bar`, `earliestCreditedAt`, `blockedReason`:
 *    `evaluateWispPromotion` over the org's partner baseline triage agent,
 *    switched on or not (`readWispLaneAgentId`, the agent Wisp's evidence is
 *    keyed by and the graduation block reads, so the two blocks give one
 *    record's numbers and reason; the executor records a promotion only while
 *    that baseline is switched on). With no such agent there is no evidence
 *    of Wisp's own: zero credited restarts against the default bar.
 *  - `requestedBy` / `approvedBy`: the people's names; a user who no longer
 *    exists (or has no name) reads as {@link WISP_TRUST_UNKNOWN_USER}.
 *  - `pendingRequest`: the newest Wisp-lane request still waiting for its
 *    second person (who asked, by name, and when), or null.
 *  - `requestRefusal`: null when `reader` can request a promotion now, else
 *    the first of `WISP_PROMOTION_REQUEST_REFUSALS` that applies:
 *    `evidence_off` (the lane's flag, read now), `promotion_not_removed`,
 *    `request_pending`, `blocked` (`blockedReason`), `baseline_off` (the
 *    partner baseline triage agent is switched off, or is not the agent this
 *    org's evidence is keyed by, so the executor would refuse), and last
 *    `no_second_person` ({@link someoneElseCanApprove}, read after the
 *    transaction and only when nothing earlier applies). The server decides
 *    again when a request is made; this is what the page offers.
 *  - `actingAvailable` (W03b): `wispActingAvailable(orgId)`, THE one
 *    availability predicate, read once here.
 *  - `acting` (W03b): the acting line ({@link readWispActingLine}) for the
 *    grant the reader selected (`options.grantId`, already checked by the
 *    route to reach the org), read inside this snapshot after the promotion
 *    and the block, and told the same validity and block it reports.
 *  - `adverseCount` (W03b): `readWispOperationBlocked`'s adverse plus
 *    unconfirmed attempts, so it equals what the suspensions page lists for
 *    the pilot and "> 0 = suspended" stays true for unattended work.
 *
 * This file still decides nothing: the eligibility function re-reads every
 * term at the decision and at the claim.
 *
 * A read fault throws, and the report fails with it: a fault never reads as
 * a valid promotion, and never as "no promotion".
 */
export async function loadWispPilotPromotion(
  orgId: string,
  reader: WispTrustReader | null = null,
  options: { grantId?: string | null } = {},
): Promise<WispPilotPromotion> {
  const actingAvailable = wispActingAvailable(orgId);
  const standing = await runOutsideDbContext(() => withDbAccessContext(
    systemDbAccessContext('wisp.trustReport.promotion'),
    async () => readPilotStanding(
      orgId,
      actingAvailable,
      options.grantId ?? null,
      await readWispOperationBlocked(orgId, WISP_PILOT_OP_KEY),
    ),
    { isolationLevel: 'repeatable read' },
  ));
  return finishPilotPromotion(orgId, reader, actingAvailable, standing);
}

/** What {@link readPilotStanding} reads inside the snapshot. */
interface PilotStanding {
  reading: Awaited<ReturnType<typeof readWispPromotion>>;
  evaluation: WispPromotionEvaluation;
  adverseCount: number;
  pendingRequest: WispPromotionPendingDto | null;
  current: WispPromotionCurrentDto | null;
  /** The first refusal the snapshot decides; `no_second_person` is read after it. */
  refusal: WispPromotionRequestRefusal | null;
  acting: WispTrustPromotionDto['acting'];
}

/**
 * The pilot's promotion standing, read with system visibility in the caller's
 * snapshot (see {@link loadWispPilotPromotion}). `block` is what blocks
 * unattended work for the pilot (`readWispOperationBlocked`), read by the
 * caller in the same snapshot.
 */
async function readPilotStanding(
  orgId: string,
  actingAvailable: boolean,
  grantId: string | null,
  block: Awaited<ReturnType<typeof readWispOperationBlocked>>,
): Promise<PilotStanding> {
  const opKey = WISP_PILOT_OP_KEY;
  const evidenceOn = wispEvidenceEnabled();
  const reading = await readWispPromotion(orgId, opKey);
  // The agent the graduation block reads (B-5): both blocks give one record's numbers.
  const laneAgentId = await readWispLaneAgentId(orgId);
  const evaluation: WispPromotionEvaluation = laneAgentId !== null
    ? await evaluateWispPromotion(orgId, laneAgentId, opKey, { promotionValid: reading.valid })
    : noEvidenceEvaluation(opKey, reading.valid);
  const pendingRequest = await readPendingWispPromotionRequest(orgId);
  // The agent the executor records a promotion for: the partner baseline,
  // switched on, and the one this org's Wisp evidence is keyed by.
  const executorAgentId = await readWispBaselineAgentId(orgId);

  let current: WispPromotionCurrentDto | null = null;
  if (reading.row !== null) {
    const { requestedByUserId, approvedByUserId } = reading.row;
    const names = new Map<string, string>();
    const rows = await rowsOf<{ id: string; name: string | null }>(ambientDb, sql`
      SELECT u.id, NULLIF(btrim(u.name), '') AS name
        FROM users u
       WHERE u.id IN (${requestedByUserId}::uuid, ${approvedByUserId}::uuid)`);
    for (const row of rows) if (row.name !== null) names.set(row.id, row.name);
    current = {
      id: reading.row.id,
      promotedAt: reading.row.promotedAt.toISOString(),
      requestedBy: names.get(requestedByUserId) ?? WISP_TRUST_UNKNOWN_USER,
      approvedBy: names.get(approvedByUserId) ?? WISP_TRUST_UNKNOWN_USER,
      valid: reading.valid,
      invalidBy: reading.invalidBy,
    };
  }

  const refusal: WispPromotionRequestRefusal | null =
    !evidenceOn ? 'evidence_off'
      : reading.row !== null && reading.row.revokedAt === null ? 'promotion_not_removed'
        : pendingRequest !== null ? 'request_pending'
          : evaluation.blockedReason !== null ? 'blocked'
            : executorAgentId === null || executorAgentId !== laneAgentId ? 'baseline_off'
              : null;
  // W03b: the acting line, in this snapshot, from the same validity and block.
  const acting = await readWispActingLine(orgId, {
    available: actingAvailable,
    promotionValid: reading.valid,
    blocked: block.blocked,
    grantId,
  });
  const adverseCount = block.adverse.length + block.unconfirmed.length;
  return { reading, evaluation, adverseCount, pendingRequest, current, refusal, acting };
}

/**
 * The pilot promotion from its standing, after the snapshot has closed:
 * `no_second_person` opens its own reads ({@link someoneElseCanApprove}), so
 * it never runs while a report transaction holds a connection.
 */
async function finishPilotPromotion(
  orgId: string,
  reader: WispTrustReader | null,
  actingAvailable: boolean,
  standing: PilotStanding,
): Promise<WispPilotPromotion> {
  const requestRefusal: WispPromotionRequestRefusal | null = standing.refusal
    ?? ((await someoneElseCanApprove(orgId, reader?.userId ?? null)) ? null : 'no_second_person');

  return {
    valid: standing.reading.valid,
    adverseCount: standing.adverseCount,
    dto: {
      creditedHeld: standing.evaluation.creditedHeld,
      bar: standing.evaluation.bar,
      earliestCreditedAt: standing.evaluation.earliestCreditedAt,
      blockedReason: standing.evaluation.blockedReason,
      current: standing.current,
      pendingRequest: standing.pendingRequest,
      requestRefusal,
      actingAvailable,
      acting: standing.acting,
    },
  };
}

/** No baseline triage agent: nothing of Wisp's own was ever credited; the default bar. */
function noEvidenceEvaluation(opKey: string, promotionValid: boolean): WispPromotionEvaluation {
  const bar = assessmentPromoteBar(AI_AGENT_LIMIT_DEFAULTS);
  return {
    creditedHeld: 0,
    bar,
    earliestCreditedAt: null,
    blockedReason: firstWispPromotionBlockedReason({
      opKey,
      window: {
        assessmentExecuted: 0,
        assessmentVerified: 0,
        failed: 0,
        recurred: 0,
        assessmentFirstVerifiedAt: null,
        earliestCreditedOldEnough: false,
      },
      bar,
      promotionValid,
    }),
  };
}

/**
 * The trust report of one org. The caller has checked org access and the
 * site rule. `options.reader` is the person reading: whether a promotion can
 * be requested is said for them (none: for nobody in particular).
 *
 * **One snapshot** (W03b fix round). Every read — the selected grant's check,
 * the counts, the pilot's promotion standing, the graduation lanes and each
 * operation's suspension — runs in ONE transaction at REPEATABLE READ, set
 * READ ONLY, that this function opens outside any caller context (the route is
 * self-managed: it holds no request transaction while this one is open). So
 * the graduation lane's credited holds and the promotion's always come from
 * the same committed state, and a credited hold committed part-way through
 * is in both or in neither. Every statement is pinned to `orgId` (or to the
 * user ids on this org's own rows). Reads run one after another on
 * `executor` (the report's own transaction by default), never beside each
 * other. Only `no_second_person` is read after the snapshot closes (it opens
 * reads of its own, as in W03a). A selected grant that is not one of the
 * org's throws {@link WispReportGrantNotFoundError}.
 *
 * **In the reader's own context** (`options.access`, the route's
 * `dbAccessContextFromAuth`): the counts and every suspension read run under
 * the reader's row policies. Two reads have system visibility, on the same
 * snapshot (`withSystemReadInReadOnlyTransaction`), each pinned to `orgId`:
 *  - the selected grant's check: grants are partner rows, invisible to an
 *    organization reader, who would get 404 for their own partner's grant;
 *  - the pilot's promotion standing with the graduation lanes, system scope
 *    since W03a: the graduation and promotion readers are system readers by
 *    contract (`readWispLane` refuses any other context) and open their own
 *    transaction otherwise; the two people's names and the waiting request's
 *    asker may be partner users an organization reader cannot see; and the
 *    acting line describes the selected grant (a partner row) and its
 *    grantor's live reach.
 *
 * The pilot operation (`WISP_PILOT_OP_KEY`) is always listed, with zero
 * counts when the window has none of its rows, so a quiet promoted org still
 * shows its promotion and the way to remove it. Every other operation is
 * listed only when the window has a row of it.
 */
export async function loadWispTrustReport(
  orgId: string,
  windowDays: AiAgentImpactWindow,
  executor: Database = ambientDb,
  options: { access: DbAccessContext; reader?: WispTrustReader | null; grantId?: string | null },
): Promise<WispTrustReportDto> {
  const actingAvailable = wispActingAvailable(orgId);
  const { report, standing } = await runOutsideDbContext(() => withDbAccessContext(
    options.access,
    async () => {
      await ambientDb.execute(sql`SET TRANSACTION READ ONLY`);
      return readTrustReport(orgId, windowDays, executor, actingAvailable, options.grantId ?? null);
    },
    { isolationLevel: 'repeatable read' },
  ));
  const pilot = await finishPilotPromotion(orgId, options.reader ?? null, actingAvailable, standing);
  return {
    ...report,
    operations: report.operations.map((row) => (row.opKey === WISP_PILOT_OP_KEY ? { ...row, promotion: pilot.dto } : row)),
  };
}

/** The report's reads, in the snapshot {@link loadWispTrustReport} opened; the pilot's `promotion` is filled after it. */
async function readTrustReport(
  orgId: string,
  windowDays: AiAgentImpactWindow,
  executor: Database,
  actingAvailable: boolean,
  grantId: string | null,
): Promise<{ report: WispTrustReportDto; standing: PilotStanding }> {
  // System visibility: grants are partner rows an organization reader cannot see.
  if (grantId !== null && !(await withSystemReadInReadOnlyTransaction(
    'wisp.trustReport.grant',
    () => readWispReportGrant(orgId, grantId),
  ))) {
    throw new WispReportGrantNotFoundError();
  }

  const [clock] = await rowsOf<{ generated_at: string }>(executor, sql`
    SELECT to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS generated_at`);

  const keyed = await rowsOf<TallyColumns & { op_key: string; n: number }>(executor, sql`
    SELECT a.wisp_op_key AS op_key, a.status, a.error_code, a.decided_via,
           a.wisp_dispatch, a.wisp_verification, w.state AS watch_state,
           (a.execution_started_at IS NOT NULL) AS claimed,
           (a.executed_at IS NOT NULL) AS executed,
           count(*)::int AS n
      FROM action_intents a
      ${WATCH_JOIN}
     WHERE ${inWindow(orgId, windowDays)}
       AND a.wisp_op_key IS NOT NULL
     GROUP BY a.wisp_op_key, a.status, a.error_code, a.decided_via,
              a.wisp_dispatch, a.wisp_verification, w.state,
              (a.execution_started_at IS NOT NULL), (a.executed_at IS NOT NULL)`);

  // `total` is computed over the whole window before LIMIT applies.
  const legacy = await rowsOf<TallyColumns & { action_name: string; args: unknown; total: number }>(executor, sql`
    SELECT a.action_name, a.arguments AS args, a.status, a.error_code, a.decided_via,
           a.wisp_dispatch, a.wisp_verification, w.state AS watch_state,
           (a.execution_started_at IS NOT NULL) AS claimed,
           (a.executed_at IS NOT NULL) AS executed,
           count(*) OVER ()::int AS total
      FROM action_intents a
      ${WATCH_JOIN}
     WHERE ${inWindow(orgId, windowDays)}
       AND a.wisp_op_key IS NULL
     ORDER BY a.created_at DESC, a.id
     LIMIT ${WISP_TRUST_LEGACY_ROW_LIMIT}`);

  const summary = summarizeWispTrust({
    keyed: keyed.map((row) => ({ ...tallyOf(row), opKey: row.op_key, n: Number(row.n) })),
    legacy: legacy.map((row) => ({ ...tallyOf(row), actionName: row.action_name, args: row.args, n: 1 })),
    legacyTotal: legacy.length > 0 ? Number(legacy[0]!.total) : 0,
    alwaysListed: [WISP_PILOT_OP_KEY],
  });

  // W03b: what blocks unattended work for the pilot (adverse + unconfirmed),
  // the count its row shows, in the reader's context.
  const block = await readWispOperationBlocked(orgId, WISP_PILOT_OP_KEY, executor);
  // Before graduation: Wisp's `promoted` is this reading (C12), never the
  // ordinary grant. A promotion row can name only the pilot operation (the
  // table's CHECK), so no other operation reads as promoted. The graduation
  // lanes in the SAME snapshot as the promotion (the graduation service
  // joins this raised context), so the lane's credited holds and the
  // promotion's never disagree. System visibility: see this function's doc.
  const opKeys = summary.operations.map((o) => o.opKey);
  const { standing, graduations } = await withSystemReadInReadOnlyTransaction('wisp.trustReport.promotion', async () => {
    const pilot = await readPilotStanding(orgId, actingAvailable, grantId, block);
    const lanes = opKeys.length > 0
      ? await loadWispAssessmentGraduations(orgId, opKeys, {
        validPromotionKeys: new Set(pilot.reading.valid ? [WISP_PILOT_OP_KEY] : []),
      })
      : null;
    return { standing: pilot, graduations: lanes };
  });

  // One suspension read per listed operation, in sequence on this snapshot
  // (never beside each other in a Promise.all). A read that throws (too many
  // legacy rows to key) fails the report: it never shows "not suspended"
  // from a partial scan. The pilot operation's count is the promotion
  // standing's, so the row never shows a promotion valid beside the failure
  // that ended it.
  const operations: WispTrustOperationRow[] = [];
  for (const { opKey, counts } of summary.operations) {
    const adverseCount = opKey === WISP_PILOT_OP_KEY
      ? standing.adverseCount
      : (await readWispOperationSuspension(orgId, opKey, executor)).length;
    operations.push({
      opKey,
      counts,
      graduation: graduations?.get(opKey) ?? null,
      adverseCount,
      promotion: null,
    });
  }

  return {
    standing,
    report: {
      orgId,
      windowDays,
      generatedAt: clock!.generated_at,
      totals: summary.totals,
      operations,
      unclassified: summary.unclassified,
      legacyRowsOmitted: summary.legacyRowsOmitted,
    },
  };
}

/** True when the `YYYY-MM-DDTHH:MM:SS` part of a wire time names a real instant (UTC). */
function isRealUtcInstant(adverseAt: string): boolean {
  const [year, month, day, hour, minute, second] = [
    adverseAt.slice(0, 4), adverseAt.slice(5, 7), adverseAt.slice(8, 10),
    adverseAt.slice(11, 13), adverseAt.slice(14, 16), adverseAt.slice(17, 19),
  ].map(Number) as [number, number, number, number, number, number];
  const instant = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
  return instant.getUTCFullYear() === year
    && instant.getUTCMonth() === month - 1
    && instant.getUTCDate() === day
    && instant.getUTCHours() === hour
    && instant.getUTCMinutes() === minute
    && instant.getUTCSeconds() === second;
}

/**
 * The suspensions cursor on the wire: `<adverseAt>|<intentId>` (the page's
 * `next` joined with `|`), split on the LAST `|`. Null when malformed,
 * including a time of the right shape that names no instant (month 99,
 * 30 February, hour 24), which the database would refuse to cast.
 */
export function parseWispSuspensionCursor(raw: string): WispSuspensionCursor | null {
  const at = raw.lastIndexOf('|');
  if (at <= 0) return null;
  const adverseAt = raw.slice(0, at);
  const intentId = raw.slice(at + 1).toLowerCase();
  if (!WISP_ADVERSE_AT_PATTERN.test(adverseAt) || !UUID_PATTERN.test(intentId)) return null;
  if (!isRealUtcInstant(adverseAt)) return null;
  return { adverseAt, intentId };
}

/**
 * One page of the org's unacknowledged adverse attempts with each device's
 * name (display name, else hostname), read only from the org's own devices.
 * The caller has checked org access and the site rule.
 */
export async function loadWispSuspensionPage(
  orgId: string,
  cursor: WispSuspensionCursor | null,
  executor: Database = ambientDb,
): Promise<WispSuspensionPageDto> {
  const page = await pageWispSuspensions(orgId, cursor, executor);
  const deviceIds = [...new Set(page.items.map((item) => item.deviceId).filter((id): id is string => id !== null))];
  const names = new Map<string, string>();
  if (deviceIds.length > 0) {
    const rows = await rowsOf<{ id: string; name: string }>(executor, sql`
      SELECT d.id, COALESCE(NULLIF(d.display_name, ''), d.hostname) AS name
        FROM devices d
       WHERE d.org_id = ${orgId}
         AND d.id IN (${sql.join(deviceIds.map((id) => sql`${id}::uuid`), sql`, `)})`);
    for (const row of rows) names.set(row.id, row.name);
  }
  const items: WispAdverseAttemptDto[] = page.items.map((item) => ({
    intentId: item.intentId,
    opKey: item.opKey,
    kind: item.kind,
    adverseAt: item.adverseAt,
    deviceName: item.deviceId !== null ? names.get(item.deviceId) ?? null : null,
  }));
  return { items, next: page.next };
}
