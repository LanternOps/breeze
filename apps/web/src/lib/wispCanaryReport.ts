// #12956 W03b: the web reader of the canary report (`GET /ai/agents/wisp-trust/canary`,
// plan "What the canary measures"). The route's body is cast, so this is the one
// place it is checked. Any malformed number, section or suspension refuses the
// whole report (null: the page says it could not be read), never a smaller
// report that looks complete. A number the API marks unavailable has no value,
// whatever else it sent: it is never read as zero.
import {
  WISP_ACKNOWLEDGE_KINDS,
  WISP_CANARY_LABELS,
  WISP_CANARY_UNAVAILABLE_REASONS,
  WISP_UNATTENDED_REFUSAL_REASONS,
  WISP_WITHDRAWAL_REASONS,
  type WispCanaryLabel,
  type WispCanaryNumber,
  type WispCanaryReportDto,
  type WispCanarySuspensionItem,
  type WispCanaryUnavailableReason,
  type WispUnattendedRefusalReason,
  type WispWithdrawalReason,
} from '@breeze/shared';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_OP_KEY = 200;
const UNAVAILABLE_REASONS: ReadonlySet<unknown> = new Set(WISP_CANARY_UNAVAILABLE_REASONS);
const CANARY_LABELS: ReadonlySet<unknown> = new Set(WISP_CANARY_LABELS);
const ACK_KINDS: ReadonlySet<unknown> = new Set(WISP_ACKNOWLEDGE_KINDS);
const WITHDRAWAL_REASONS: ReadonlySet<string> = new Set(WISP_WITHDRAWAL_REASONS);
const REFUSAL_REASONS: ReadonlySet<string> = new Set(WISP_UNATTENDED_REFUSAL_REASONS);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isNullableCount = (v: unknown): v is number | null => v === null || isCount(v);
const isUuid = (v: unknown): v is string => typeof v === 'string' && UUID.test(v);
const isOpKey = (v: unknown): v is string => typeof v === 'string' && v.length >= 1 && v.length <= MAX_OP_KEY;
const isTimestamp = (v: unknown): v is string => typeof v === 'string' && Number.isFinite(Date.parse(v));

/**
 * One canary number. Unavailable (with a reason this build knows) → no value.
 * A number with neither a value nor a reason is malformed (`undefined`), so a
 * gap never reads as "nothing happened".
 */
function parseCanaryNumber(raw: unknown): WispCanaryNumber | undefined {
  if (!isRecord(raw)) return undefined;
  const { value, denominator, missing, unavailable, label } = raw;
  if (!isNullableCount(value) || !isNullableCount(denominator) || !isCount(missing)) return undefined;
  const lab = CANARY_LABELS.has(label) ? (label as WispCanaryLabel) : null;
  if (unavailable !== null && unavailable !== undefined) {
    if (!UNAVAILABLE_REASONS.has(unavailable)) return undefined;
    return { value: null, denominator: null, missing, unavailable: unavailable as WispCanaryUnavailableReason, label: lab };
  }
  if (value === null) return undefined;
  return { value, denominator, missing, unavailable: null, label: lab };
}

/** Counts by a known reason; a reason this build does not know is folded into `fallback` (`other`), so the sum holds. */
function parseReasonCounts<R extends string>(raw: unknown, known: ReadonlySet<string>, fallback: R): Partial<Record<R, number>> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: Partial<Record<R, number>> = {};
  for (const [reason, count] of Object.entries(raw)) {
    if (!isCount(count)) return undefined;
    const key = (known.has(reason) ? reason : fallback) as R;
    out[key] = (out[key] ?? 0) + count;
  }
  return out;
}

function parseSuspension(raw: unknown): WispCanarySuspensionItem | null {
  if (!isRecord(raw)) return null;
  const { intentId, kind, adverseAt, acknowledgedAt, hoursToAcknowledge, breached, openBeforeFrom } = raw;
  if (!isUuid(intentId) || !ACK_KINDS.has(kind) || !isTimestamp(adverseAt)) return null;
  if (acknowledgedAt !== null && !isTimestamp(acknowledgedAt)) return null;
  if (hoursToAcknowledge !== null && !(typeof hoursToAcknowledge === 'number' && Number.isFinite(hoursToAcknowledge) && hoursToAcknowledge >= 0)) return null;
  if (typeof breached !== 'boolean' || typeof openBeforeFrom !== 'boolean') return null;
  return {
    intentId,
    kind: kind as WispCanarySuspensionItem['kind'],
    adverseAt,
    acknowledgedAt,
    hoursToAcknowledge: acknowledgedAt === null ? null : hoursToAcknowledge,
    breached,
    openBeforeFrom,
  };
}

export type ParsedWispCanaryReport = WispCanaryReportDto | { withheld: 'site_restricted' };

const NUMBER_KEYS = [
  'authorized', 'claimed', 'deviceResult', 'provenHold', 'socketAccepted', 'notSent', 'couldNotConfirm', 'withdrawn',
  'deviceTimeouts', 'handedToPerson', 'proposedAnyway', 'exposureUsed', 'auditComplete', 'failedResults', 'didNotHold',
] as const;
const ASK_COUNT_KEYS = ['approved', 'declined', 'expired', 'pending', 'noApprover', 'notSampled'] as const;

export function parseWispCanaryReport(raw: unknown): ParsedWispCanaryReport | null {
  if (!isRecord(raw)) return null;
  if ('withheld' in raw) return raw.withheld === 'site_restricted' ? { withheld: 'site_restricted' } : null;
  const { orgId, opKey, grantId, from, to, asOf, cohort } = raw;
  if (!isUuid(orgId) || !isOpKey(opKey) || !isUuid(grantId)) return null;
  if (!isTimestamp(from) || !isTimestamp(to) || !isTimestamp(asOf) || !isCount(cohort)) return null;

  const provenRaw = raw.provenHolds;
  const proven = parseCanaryNumber(provenRaw);
  if (!proven || !isRecord(provenRaw) || !isCount(provenRaw.bar)) return null;

  const numbers: Record<string, WispCanaryNumber> = {};
  for (const key of NUMBER_KEYS) {
    const parsed = parseCanaryNumber(raw[key]);
    if (!parsed) return null;
    numbers[key] = parsed;
  }

  const ask = raw.askSample;
  if (!isRecord(ask)) return null;
  const sampled = parseCanaryNumber(ask.sampled);
  if (!sampled) return null;
  const askCounts: Record<string, number> = {};
  for (const key of ASK_COUNT_KEYS) {
    const v = ask[key];
    if (!isCount(v)) return null;
    askCounts[key] = v;
  }

  const withdrawnByReason = parseReasonCounts<WispWithdrawalReason>(raw.withdrawnByReason, WITHDRAWAL_REASONS, 'other');
  const handedToPersonByReason = parseReasonCounts<WispUnattendedRefusalReason>(raw.handedToPersonByReason, REFUSAL_REASONS, 'other' as WispUnattendedRefusalReason);
  if (!withdrawnByReason || !handedToPersonByReason) return null;

  const late = parseCanaryNumber(raw.lateFailureRevocations);
  const lateRaw = raw.lateFailureRevocations;
  if (!late || !isRecord(lateRaw) || lateRaw.population !== 'org_operation') return null;

  const unattributed = raw.unattributed;
  if (!isRecord(unattributed) || unattributed.population !== 'org_operation_window') return null;
  if (!isCount(unattributed.proposals) || !isCount(unattributed.candidates) || !isCount(unattributed.askRows)) return null;

  const susp = raw.suspensions;
  if (!isRecord(susp) || !Array.isArray(susp.items) || !isCount(susp.breaches) || susp.population !== 'org_operation' || susp.label !== 'different_population') return null;
  const items: WispCanarySuspensionItem[] = [];
  for (const candidate of susp.items) {
    const parsed = parseSuspension(candidate);
    if (!parsed) return null;
    items.push(parsed);
  }

  return {
    orgId,
    opKey,
    grantId,
    from,
    to,
    asOf,
    cohort,
    provenHolds: { ...proven, bar: provenRaw.bar },
    ...(numbers as Pick<WispCanaryReportDto, (typeof NUMBER_KEYS)[number]>),
    withdrawnByReason,
    askSample: { sampled, ...(askCounts as Record<(typeof ASK_COUNT_KEYS)[number], number>) },
    handedToPersonByReason,
    suspensions: {
      items,
      breaches: susp.breaches,
      population: 'org_operation',
      label: 'different_population',
    },
    lateFailureRevocations: { ...late, population: 'org_operation' },
    unattributed: {
      population: 'org_operation_window',
      proposals: unattributed.proposals,
      candidates: unattributed.candidates,
      askRows: unattributed.askRows,
    },
  };
}
