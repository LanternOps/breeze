// #12956 (wave map C10): the web reader of the Wisp trust report wire. The
// routes' bodies are cast, so this is the one place they are checked. Each
// function takes the unwrapped payload and returns only the contract's fields.
// A malformed report is null (the page shows its error state, never zeros).
// What a parser drops it counts, so the page can say something is not shown
// instead of reading as complete.
import {
  AI_AGENT_IMPACT_WINDOWS,
  ASSESSMENT_AUTONOMY_LEVELS,
  ASSESSMENT_AUTONOMY_TERMS,
  WISP_ACKNOWLEDGE_KINDS,
  WISP_ASSESSMENT_BLOCKED_REASONS,
  WISP_PROMOTION_BLOCKED_REASONS,
  WISP_PILOT_OP_KEY,
  WISP_PROMOTION_INVALID_BY,
  WISP_PROMOTION_REQUEST_REFUSALS,
  WISP_TRUST_MAX_OPERATIONS,
  type AiAgentImpactWindow,
  type WispAcknowledgeResponse,
  type WispAdverseAttemptDto,
  type WispActingLineDto,
  type WispAssessmentBlockedReason,
  type WispPromotionBlockedReason,
  type WispPromotionCurrentDto,
  type WispPromotionInvalidBy,
  type WispPromotionPendingDto,
  type WispPromotionRequestRefusal,
  type WispSuspensionPageDto,
  type WispTrustCounts,
  type WispTrustOperationRow,
  type WispTrustPromotionDto,
  type WispTrustReportDto,
} from '@breeze/shared';

/** Every key of `WispTrustCounts`; a missing or extra key fails `tsc`. */
export const WISP_TRUST_COUNT_KEYS = [
  'proposed',
  'notSent',
  'awaitingApproval',
  'acceptedByPerson',
  'acceptedByPolicy',
  'declined',
  'expiredOrWithdrawn',
  'notRunRunning',
  'notRunUnconfirmed',
  'notRunOther',
  'notRunWithdrawn',
  'notRunNotDelivered',
  'done',
  'failed',
  'indeterminate',
  'held',
  'didNotHold',
  'unknown',
  'checking',
  'notChecked',
] as const satisfies readonly (keyof WispTrustCounts)[];
type _CountKeysComplete = keyof WispTrustCounts extends (typeof WISP_TRUST_COUNT_KEYS)[number] ? true : never;
const _countKeysComplete: _CountKeysComplete = true;
void _countKeysComplete;

const WINDOWS: ReadonlySet<unknown> = new Set(AI_AGENT_IMPACT_WINDOWS);
const BLOCKED_REASONS: ReadonlySet<unknown> = new Set(WISP_ASSESSMENT_BLOCKED_REASONS);
const PROMOTION_BLOCKED_REASONS: ReadonlySet<unknown> = new Set(WISP_PROMOTION_BLOCKED_REASONS);
const PROMOTION_INVALID_BY: ReadonlySet<unknown> = new Set(WISP_PROMOTION_INVALID_BY);
const PROMOTION_REQUEST_REFUSALS: ReadonlySet<unknown> = new Set(WISP_PROMOTION_REQUEST_REFUSALS);
/** The server sends a canonical lowercase uuid. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_SUSPENSION_ITEMS = 50;
const MAX_OP_KEY = 200;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);
const isOpKey = (v: unknown): v is string => typeof v === 'string' && v.length >= 1 && v.length <= MAX_OP_KEY;
const isTimestamp = (v: unknown): v is string => typeof v === 'string' && Number.isFinite(Date.parse(v));
const isSiteRestricted = (v: Record<string, unknown>) => v.withheld === 'site_restricted';

/** The report, plus how many operation rows were malformed and dropped. */
export type ParsedWispTrustReport = (WispTrustReportDto & { droppedOperations: number }) | { withheld: 'site_restricted' };
/**
 * One unacknowledged attempt. `lateResult` (W03b) is a device result that
 * arrived after "could not confirm": only on an unconfirmed attempt, and only
 * a value this build knows; otherwise null.
 */
export type ParsedWispAttempt = WispAdverseAttemptDto & { lateResult: 'completed' | 'failed' | null };
/** One page, plus how many attempts were malformed and dropped. */
export type ParsedWispSuspensionPage =
  | (Omit<WispSuspensionPageDto, 'items'> & { items: ParsedWispAttempt[]; dropped: number })
  | { withheld: 'site_restricted' };

/**
 * Counts added after the first release of the report. An older API sends none
 * of them, so a missing one reads as 0; a present but malformed one still
 * refuses the counts.
 */
const COUNTS_ABSENT_FROM_OLDER_APIS: ReadonlySet<string> = new Set(['notRunOther', 'notRunWithdrawn', 'notRunNotDelivered']);

export function parseWispTrustCounts(raw: unknown): WispTrustCounts | null {
  if (!isRecord(raw)) return null;
  const out: Record<string, number> = {};
  for (const key of WISP_TRUST_COUNT_KEYS) {
    const v = raw[key];
    if (v === undefined && COUNTS_ABSENT_FROM_OLDER_APIS.has(key)) {
      out[key] = 0;
      continue;
    }
    if (!isCount(v)) return null;
    out[key] = v;
  }
  return out as unknown as WispTrustCounts;
}

function parseGraduation(raw: unknown): WispTrustOperationRow['graduation'] {
  if (!isRecord(raw)) return null;
  const { assessmentVerified, bar, blockedReason, promoted } = raw;
  if (!isCount(assessmentVerified) || !isCount(bar) || typeof promoted !== 'boolean') return null;
  if (blockedReason !== null && typeof blockedReason !== 'string') return null;
  // A reason this build does not know keeps the bar and loses only the reason.
  const reason = BLOCKED_REASONS.has(blockedReason) ? (blockedReason as WispAssessmentBlockedReason) : null;
  return { assessmentVerified, bar, blockedReason: reason, promoted };
}

/** `undefined` is malformed; `null` is "no promotion has been granted". */
function parsePromotionCurrent(raw: unknown): WispPromotionCurrentDto | null | undefined {
  if (raw === null) return null;
  if (!isRecord(raw)) return undefined;
  const { id, promotedAt, requestedBy, approvedBy, valid, invalidBy } = raw;
  if (!isUuid(id) || !isTimestamp(promotedAt)) return undefined;
  if (typeof requestedBy !== 'string' || requestedBy === '' || typeof approvedBy !== 'string' || approvedBy === '') return undefined;
  if (typeof valid !== 'boolean') return undefined;
  // A reason this build does not know still ends the promotion, without a
  // reason; a promotion that names any reason it ended is not valid, whatever
  // `valid` says.
  const reason = PROMOTION_INVALID_BY.has(invalidBy) ? (invalidBy as WispPromotionInvalidBy) : null;
  const stillValid = valid && (invalidBy === null || invalidBy === undefined);
  return { id, promotedAt, requestedBy, approvedBy, valid: stillValid, invalidBy: stillValid ? null : reason };
}

/** `undefined` is malformed; `null` is "nothing is waiting". Only the name and the time are kept. */
function parsePendingRequest(raw: unknown): WispPromotionPendingDto | null | undefined {
  if (raw === null) return null;
  if (!isRecord(raw)) return undefined;
  const { requestedBy, requestedAt } = raw;
  if (typeof requestedBy !== 'string' || requestedBy === '' || !isTimestamp(requestedAt)) return undefined;
  return { requestedBy, requestedAt };
}

const LEVELS: ReadonlySet<unknown> = new Set(ASSESSMENT_AUTONOMY_LEVELS);
const TERMS: ReadonlySet<unknown> = new Set(ASSESSMENT_AUTONOMY_TERMS);

/**
 * W03b: why acting is or is not on for the pilot operation. Absent (an older
 * API) or malformed reads as none: the page then says nothing about acting
 * rather than a half-read line.
 */
function parseActingLine(raw: unknown): WispActingLineDto | null {
  if (!isRecord(raw)) return null;
  const { available, policyOptIn, promotionValid, blocked, grantId, grantLevel, limitedBy } = raw;
  if (typeof available !== 'boolean' || typeof policyOptIn !== 'boolean' || typeof promotionValid !== 'boolean' || typeof blocked !== 'boolean') return null;
  if (grantId !== null && !isUuid(grantId)) return null;
  if (grantLevel !== null && !LEVELS.has(grantLevel)) return null;
  if (limitedBy !== null && !TERMS.has(limitedBy)) return null;
  return {
    available, policyOptIn, promotionValid, blocked,
    grantId, grantLevel: grantLevel as WispActingLineDto['grantLevel'], limitedBy: limitedBy as WispActingLineDto['limitedBy'],
  };
}

/**
 * The pilot operation's promotion standing (W03a). Missing (an older API) or
 * malformed reads as null, and the page then shows no promotion at all: a
 * half-read promotion could offer a request the server blocks or hide a
 * promotion's removal. A blocked reason, or a reason a request cannot be
 * made, that this build does not know is malformed for the same reason, and
 * so is a promotion without `pendingRequest` and `requestRefusal`: the page
 * offers a request only on the server's word, read on every load.
 */
function parsePromotion(raw: unknown): WispTrustPromotionDto | null {
  if (!isRecord(raw)) return null;
  const { creditedHeld, bar, earliestCreditedAt, blockedReason, actingAvailable } = raw;
  // An older API sends none: acting is not available there. Anything but a boolean is malformed.
  if (actingAvailable !== undefined && typeof actingAvailable !== 'boolean') return null;
  if (!isCount(creditedHeld) || !isCount(bar)) return null;
  if (earliestCreditedAt !== null && !isTimestamp(earliestCreditedAt)) return null;
  if (blockedReason !== null && !PROMOTION_BLOCKED_REASONS.has(blockedReason)) return null;
  const { requestRefusal } = raw;
  if (requestRefusal !== null && !PROMOTION_REQUEST_REFUSALS.has(requestRefusal)) return null;
  const current = parsePromotionCurrent(raw.current);
  if (current === undefined) return null;
  const pendingRequest = parsePendingRequest(raw.pendingRequest);
  if (pendingRequest === undefined) return null;
  return {
    creditedHeld,
    bar,
    earliestCreditedAt,
    blockedReason: blockedReason as WispPromotionBlockedReason | null,
    current,
    pendingRequest,
    requestRefusal: requestRefusal as WispPromotionRequestRefusal | null,
    actingAvailable: actingAvailable === true,
    acting: parseActingLine(raw.acting),
  };
}

function parseRow(raw: unknown): WispTrustOperationRow | null {
  if (!isRecord(raw)) return null;
  const { opKey, adverseCount } = raw;
  const counts = parseWispTrustCounts(raw.counts);
  if (!isOpKey(opKey) || !counts || !isCount(adverseCount)) return null;
  const promotion = parsePromotion(raw.promotion);
  // An older API sends no promotion; one this build cannot read is shown as
  // none, so the page says nothing about it. Said once per report read.
  if (promotion === null && opKey === WISP_PILOT_OP_KEY && raw.promotion !== undefined && raw.promotion !== null) {
    console.warn('[wisp-trust] the pilot operation\'s promotion could not be read; it is not shown');
  }
  return { opKey, counts, graduation: parseGraduation(raw.graduation), adverseCount, promotion };
}

export function parseWispTrustReport(raw: unknown): ParsedWispTrustReport | null {
  if (!isRecord(raw)) return null;
  if ('withheld' in raw) return isSiteRestricted(raw) ? { withheld: 'site_restricted' } : null;
  const { orgId, windowDays, generatedAt, operations, unclassified, legacyRowsOmitted } = raw;
  const totals = parseWispTrustCounts(raw.totals);
  if (!isUuid(orgId) || !WINDOWS.has(windowDays)) return null;
  if (typeof generatedAt !== 'string' || generatedAt === '') return null;
  if (!totals || !Array.isArray(operations)) return null;
  if (!isCount(unclassified) || !isCount(legacyRowsOmitted)) return null;
  const rows: WispTrustOperationRow[] = [];
  let droppedOperations = 0;
  for (const candidate of operations) {
    if (rows.length >= WISP_TRUST_MAX_OPERATIONS) break;
    const parsed = parseRow(candidate);
    if (parsed) rows.push(parsed);
    else droppedOperations += 1;
  }
  return {
    orgId, windowDays: windowDays as AiAgentImpactWindow, generatedAt, totals, operations: rows, unclassified, legacyRowsOmitted,
    droppedOperations,
  };
}

const ACK_KINDS: ReadonlySet<unknown> = new Set(WISP_ACKNOWLEDGE_KINDS);

function parseAttempt(raw: unknown): ParsedWispAttempt | null {
  if (!isRecord(raw)) return null;
  const { intentId, opKey, kind, adverseAt, deviceName, lateResult } = raw;
  if (!isUuid(intentId) || !isOpKey(opKey)) return null;
  if (!ACK_KINDS.has(kind)) return null;
  // Kept as received: a person acknowledges exactly the adverse time the
  // server sent, and the server compares it.
  if (!isTimestamp(adverseAt)) return null;
  return {
    intentId,
    opKey,
    kind: kind as WispAdverseAttemptDto['kind'],
    adverseAt,
    deviceName: typeof deviceName === 'string' ? deviceName : null,
    lateResult: kind === 'unconfirmed' && (lateResult === 'completed' || lateResult === 'failed') ? lateResult : null,
  };
}

/** `null` is the last page; a malformed cursor is `undefined` and refuses the page. */
function parseCursor(raw: unknown): WispSuspensionPageDto['next'] | undefined {
  if (raw === null) return null;
  if (!isRecord(raw)) return undefined;
  const { adverseAt, intentId } = raw;
  return isTimestamp(adverseAt) && isUuid(intentId) ? { adverseAt, intentId } : undefined;
}

export function parseWispSuspensionPage(raw: unknown): ParsedWispSuspensionPage | null {
  if (!isRecord(raw)) return null;
  if ('withheld' in raw) return isSiteRestricted(raw) ? { withheld: 'site_restricted' } : null;
  // More than a page, or a cursor that cannot be followed, would leave attempts
  // unseen while the list looks complete: the page is refused instead.
  if (!Array.isArray(raw.items) || raw.items.length > MAX_SUSPENSION_ITEMS) return null;
  const next = parseCursor(raw.next);
  if (next === undefined) return null;
  const items: ParsedWispAttempt[] = [];
  let dropped = 0;
  for (const candidate of raw.items) {
    const parsed = parseAttempt(candidate);
    if (parsed) items.push(parsed);
    else dropped += 1;
  }
  return { items, next, dropped };
}

// W03b: the canary report (its own file; re-exported here with the other readers).
export { parseWispCanaryReport, type ParsedWispCanaryReport } from './wispCanaryReport';

export function parseWispAcknowledgeResponse(raw: unknown): WispAcknowledgeResponse | null {
  if (!isRecord(raw)) return null;
  const { acknowledged, alreadyAcknowledged, stillSuspended } = raw;
  if (!Array.isArray(acknowledged) || !Array.isArray(alreadyAcknowledged) || typeof stillSuspended !== 'boolean') return null;
  const strings = (a: unknown[]) => a.filter((x): x is string => typeof x === 'string');
  return { acknowledged: strings(acknowledged), alreadyAcknowledged: strings(alreadyAcknowledged), stillSuspended };
}
