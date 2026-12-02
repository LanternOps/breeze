// #12956 (wave map C10): the web reader of the Wisp trust report wire. The
// routes' bodies are cast, so this is the one place they are checked. Each
// function takes the unwrapped payload and returns only the contract's fields.
// A malformed report is null (the page shows its error state, never zeros).
// What a parser drops it counts, so the page can say something is not shown
// instead of reading as complete.
import {
  AI_AGENT_IMPACT_WINDOWS,
  WISP_ASSESSMENT_BLOCKED_REASONS,
  WISP_TRUST_MAX_OPERATIONS,
  type AiAgentImpactWindow,
  type WispAcknowledgeResponse,
  type WispAdverseAttemptDto,
  type WispAssessmentBlockedReason,
  type WispSuspensionPageDto,
  type WispTrustCounts,
  type WispTrustOperationRow,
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
/** One page, plus how many attempts were malformed and dropped. */
export type ParsedWispSuspensionPage = (WispSuspensionPageDto & { dropped: number }) | { withheld: 'site_restricted' };

/**
 * Counts added after the first release of the report. An older API sends none
 * of them, so a missing one reads as 0; a present but malformed one still
 * refuses the counts.
 */
const COUNTS_ABSENT_FROM_OLDER_APIS: ReadonlySet<string> = new Set(['notRunOther']);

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

function parseRow(raw: unknown): WispTrustOperationRow | null {
  if (!isRecord(raw)) return null;
  const { opKey, adverseCount } = raw;
  const counts = parseWispTrustCounts(raw.counts);
  if (!isOpKey(opKey) || !counts || !isCount(adverseCount)) return null;
  return { opKey, counts, graduation: parseGraduation(raw.graduation), adverseCount, promotion: null };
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

function parseAttempt(raw: unknown): WispAdverseAttemptDto | null {
  if (!isRecord(raw)) return null;
  const { intentId, opKey, kind, adverseAt, deviceName } = raw;
  if (!isUuid(intentId) || !isOpKey(opKey)) return null;
  if (kind !== 'failed' && kind !== 'did_not_hold') return null;
  // Kept as received: a person acknowledges exactly the adverse time the
  // server sent, and the server compares it.
  if (!isTimestamp(adverseAt)) return null;
  return { intentId, opKey, kind, adverseAt, deviceName: typeof deviceName === 'string' ? deviceName : null };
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
  const items: WispAdverseAttemptDto[] = [];
  let dropped = 0;
  for (const candidate of raw.items) {
    const parsed = parseAttempt(candidate);
    if (parsed) items.push(parsed);
    else dropped += 1;
  }
  return { items, next, dropped };
}

export function parseWispAcknowledgeResponse(raw: unknown): WispAcknowledgeResponse | null {
  if (!isRecord(raw)) return null;
  const { acknowledged, alreadyAcknowledged, stillSuspended } = raw;
  if (!Array.isArray(acknowledged) || !Array.isArray(alreadyAcknowledged) || typeof stillSuspended !== 'boolean') return null;
  const strings = (a: unknown[]) => a.filter((x): x is string => typeof x === 'string');
  return { acknowledged: strings(acknowledged), alreadyAcknowledged: strings(alreadyAcknowledged), stillSuspended };
}
