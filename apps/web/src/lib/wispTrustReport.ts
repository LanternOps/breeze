// #12956 (wave map C10): the web reader of the Wisp trust report wire. The
// routes' bodies are cast, so this is the one place they are checked. Each
// function takes the unwrapped payload and returns only the contract's fields.
// A malformed report is null (the page shows its error state, never zeros).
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
  type WispTrustReportResponse,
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

export function parseWispTrustCounts(raw: unknown): WispTrustCounts | null {
  if (!isRecord(raw)) return null;
  const out: Record<string, number> = {};
  for (const key of WISP_TRUST_COUNT_KEYS) {
    const v = raw[key];
    if (!isCount(v)) return null;
    out[key] = v;
  }
  return out as unknown as WispTrustCounts;
}

function parseGraduation(raw: unknown): WispTrustOperationRow['graduation'] {
  if (!isRecord(raw)) return null;
  const { assessmentVerified, bar, blockedReason, promoted } = raw;
  if (!isCount(assessmentVerified) || !isCount(bar) || typeof promoted !== 'boolean') return null;
  if (blockedReason !== null && !BLOCKED_REASONS.has(blockedReason)) return null;
  return { assessmentVerified, bar, blockedReason: blockedReason as WispAssessmentBlockedReason | null, promoted };
}

function parseRow(raw: unknown): WispTrustOperationRow | null {
  if (!isRecord(raw)) return null;
  const { opKey, adverseCount } = raw;
  const counts = parseWispTrustCounts(raw.counts);
  if (!isOpKey(opKey) || !counts || !isCount(adverseCount)) return null;
  return { opKey, counts, graduation: parseGraduation(raw.graduation), adverseCount };
}

export function parseWispTrustReport(raw: unknown): WispTrustReportResponse | null {
  if (!isRecord(raw)) return null;
  if ('withheld' in raw) return isSiteRestricted(raw) ? { withheld: 'site_restricted' } : null;
  const { orgId, windowDays, generatedAt, operations, unclassified, legacyRowsOmitted } = raw;
  const totals = parseWispTrustCounts(raw.totals);
  if (!isUuid(orgId) || !WINDOWS.has(windowDays)) return null;
  if (typeof generatedAt !== 'string' || generatedAt === '') return null;
  if (!totals || !Array.isArray(operations)) return null;
  if (!isCount(unclassified) || !isCount(legacyRowsOmitted)) return null;
  const rows: WispTrustOperationRow[] = [];
  for (const candidate of operations) {
    if (rows.length >= WISP_TRUST_MAX_OPERATIONS) break;
    const parsed = parseRow(candidate);
    if (parsed) rows.push(parsed);
  }
  return { orgId, windowDays: windowDays as AiAgentImpactWindow, generatedAt, totals, operations: rows, unclassified, legacyRowsOmitted };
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

function parseCursor(raw: unknown): WispSuspensionPageDto['next'] {
  if (!isRecord(raw)) return null;
  const { adverseAt, intentId } = raw;
  return isTimestamp(adverseAt) && isUuid(intentId) ? { adverseAt, intentId } : null;
}

export function parseWispSuspensionPage(raw: unknown): WispSuspensionPageDto | { withheld: 'site_restricted' } | null {
  if (!isRecord(raw)) return null;
  if ('withheld' in raw) return isSiteRestricted(raw) ? { withheld: 'site_restricted' } : null;
  if (!Array.isArray(raw.items)) return null;
  const items: WispAdverseAttemptDto[] = [];
  for (const candidate of raw.items) {
    if (items.length >= MAX_SUSPENSION_ITEMS) break;
    const parsed = parseAttempt(candidate);
    if (parsed) items.push(parsed);
  }
  // A malformed cursor stops paging; none is invented.
  return { items, next: parseCursor(raw.next) };
}

export function parseWispAcknowledgeResponse(raw: unknown): WispAcknowledgeResponse | null {
  if (!isRecord(raw)) return null;
  const { acknowledged, alreadyAcknowledged, stillSuspended } = raw;
  if (!Array.isArray(acknowledged) || !Array.isArray(alreadyAcknowledged) || typeof stillSuspended !== 'boolean') return null;
  const strings = (a: unknown[]) => a.filter((x): x is string => typeof x === 'string');
  return { acknowledged: strings(acknowledged), alreadyAcknowledged: strings(alreadyAcknowledged), stillSuspended };
}
