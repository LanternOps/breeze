/**
 * How strict one peripheral rule is against another (#13824 A3d). The
 * peripheral rule of a reviewed group applies to a member that is not
 * admitted to it, and that of a refused group to every member, only where it
 * is at least as strict as the rule the device gets without the group.
 *
 * What the agent does with one effective rule per device class
 * (`agent/internal/peripheral/v2.go` `evaluateEffectiveV2`, `evaluate.go`
 * `matchesException`): a connected peripheral of that class gets the rule's
 * action, unless one of the rule's exceptions matches it, in which case it is
 * allowed. An exception counts only when `allow` is true, at least one of
 * vendor, product and serial number is set, and it has not expired; an empty
 * field matches any value, a set one matches case-insensitively, and an
 * `expiresAt` the agent cannot read as RFC 3339 never expires. A class with no
 * rule is allowed.
 *
 * The ordering, strictest first: block, read_only, alert, allow (the same
 * order `comparePeripheralCandidates` breaks ties with). `alert` lets the
 * peripheral through but reports it, so it is stricter than `allow`. No rule
 * is `allow` with no exceptions.
 *
 * Rule A is at least as strict as rule B when, for every peripheral, A's
 * outcome is at least as strict as B's. Checked conservatively:
 *   1. A's action is at least as strict as B's, and
 *   2. B's action is `allow` (B lets everything through, so no exception of
 *      A can be looser), or every exception of A that counts is covered by an
 *      exception of B: B's matches every peripheral A's matches (each field B
 *      sets, A sets to the same value) for at least as long (B never expires,
 *      or both carry an RFC 3339 expiry and B's is not earlier). An expiry this
 *      check cannot read on A counts as never expiring; one it cannot read on
 *      B cannot cover anything that A's might outlast.
 * When neither condition holds for a pair (for example A blocks with an
 * exception B does not have), A does not count as at least as strict, and B
 * stands for that class.
 *
 * Leaf module: types only.
 */
import type { PeripheralExceptionRule, PeripheralPolicyAction } from '../db/schema';

/**
 * The configuration-policy feature whose `device_group` rows follow this
 * module (A3d): to a stored member that does not execute in the group (a
 * member waiting for admission or dismissed, every member of a refused group)
 * the row applies per device class only where it is at least as strict as the
 * rule the device has without the group. The effective-configuration and
 * precedence views (#14069) show such a row as a restriction, not as a winner.
 */
export function isRestrictOnlyFromNonExecutionGroup(featureType: string): boolean {
  return featureType === 'peripheral_control';
}

/** Higher is stricter. */
export const PERIPHERAL_ACTION_STRICTNESS: Readonly<Record<PeripheralPolicyAction, number>> = {
  allow: 0,
  alert: 1,
  read_only: 2,
  block: 3,
};

/** One effective rule for a device class; `null` is no rule (the class is allowed). */
export type PeripheralRuleForStrictness = {
  action: PeripheralPolicyAction;
  exceptions: readonly PeripheralExceptionRule[] | null | undefined;
} | null;

const MATCH_FIELDS = ['vendor', 'product', 'serialNumber'] as const;

/** The exceptions the agent applies: `allow` set and at least one field to match on. */
function countingExceptions(rule: Exclude<PeripheralRuleForStrictness, null>): PeripheralExceptionRule[] {
  return (rule.exceptions ?? []).filter((exception) =>
    exception?.allow === true && MATCH_FIELDS.some((field) => typeof exception[field] === 'string' && exception[field] !== ''));
}

// RFC 3339 as the agent's `time.Parse(time.RFC3339, …)` reads it: date, `T`,
// time, optional fraction, `Z` or a numeric offset.
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * Milliseconds, or null when this check cannot be sure how the agent reads
 * it: the shape must match, and the date and time fields must be in range (a
 * real calendar day, hour 0-23, minute and second 0-59), as Go requires.
 */
function readableExpiry(value: string): number | null {
  const parts = RFC3339.exec(value);
  if (!parts) return null;
  const [year, month, day, hour, minute, second] = value.slice(0, 19).split(/[-T:]/).map(Number) as [number, number, number, number, number, number];
  if (hour > 23 || minute > 59 || second > 59 || month < 1 || month > 12 || day < 1) return null;
  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

/** When A's exception stops counting: never, unless it carries an expiry this check can read. */
function candidateExpiry(exception: PeripheralExceptionRule): number {
  if (typeof exception.expiresAt !== 'string' || exception.expiresAt === '') return Number.POSITIVE_INFINITY;
  return readableExpiry(exception.expiresAt) ?? Number.POSITIVE_INFINITY;
}

/** When B's exception stops counting at the latest this check can rely on. */
function coveringExpiry(exception: PeripheralExceptionRule): number {
  if (typeof exception.expiresAt !== 'string' || exception.expiresAt === '') return Number.POSITIVE_INFINITY;
  return readableExpiry(exception.expiresAt) ?? Number.NEGATIVE_INFINITY;
}

/** Equal for certain: the same text, or the same ASCII text in another case. */
function sameMatchValue(a: string, b: string): boolean {
  if (a === b) return true;
  // eslint-disable-next-line no-control-regex
  const ascii = /^[\x00-\x7f]*$/;
  return ascii.test(a) && ascii.test(b) && a.toLowerCase() === b.toLowerCase();
}

/** B's exception lets through every peripheral A's does, for at least as long. */
function exceptionCovers(broader: PeripheralExceptionRule, candidate: PeripheralExceptionRule): boolean {
  for (const field of MATCH_FIELDS) {
    const wanted = broader[field];
    if (typeof wanted !== 'string' || wanted === '') continue;
    const have = candidate[field];
    if (typeof have !== 'string' || have === '' || !sameMatchValue(wanted, have)) return false;
  }
  return coveringExpiry(broader) >= candidateExpiry(candidate);
}

/**
 * Whether `candidate` is at least as strict as `broader` for every peripheral
 * of one device class (see the module comment).
 */
export function peripheralRuleAtLeastAsStrict(
  candidate: PeripheralRuleForStrictness,
  broader: PeripheralRuleForStrictness,
): boolean {
  if (broader === null) return true;
  const candidateRank = candidate === null ? PERIPHERAL_ACTION_STRICTNESS.allow : PERIPHERAL_ACTION_STRICTNESS[candidate.action];
  if (candidateRank < PERIPHERAL_ACTION_STRICTNESS[broader.action]) return false;
  if (broader.action === 'allow' || candidate === null) return true;
  const covering = countingExceptions(broader);
  return countingExceptions(candidate).every((exception) => covering.some((other) => exceptionCovers(other, exception)));
}

/** The fields of an effective winner this module reads. */
export interface PeripheralClassWinner {
  effectiveClass: string;
  action: PeripheralPolicyAction;
  exceptions: PeripheralExceptionRule[];
}

/**
 * Per device class, the winner `withGroups` gives (the device's stored groups,
 * the restrict-only ones included) where it is at least as strict as the
 * winner `withoutGroups` gives (the restrict-only groups left out); otherwise
 * the latter. A tie goes to `withGroups`. The result is never looser than
 * `withoutGroups` for any class.
 * Sorted as the resolver sorts its winners (`effectiveClass`, then id).
 */
export function restrictOnlyPeripheralWinners<T extends PeripheralClassWinner & { policyId: string }>(
  withGroups: readonly T[],
  withoutGroups: readonly T[],
): T[] {
  const full = new Map(withGroups.map((winner) => [winner.effectiveClass, winner]));
  const trusted = new Map(withoutGroups.map((winner) => [winner.effectiveClass, winner]));
  const out: T[] = [];
  for (const effectiveClass of new Set([...full.keys(), ...trusted.keys()])) {
    const a = full.get(effectiveClass) ?? null;
    const b = trusted.get(effectiveClass) ?? null;
    // No winner with the groups is never stricter than one without them (at
    // most as strict, when that one allows), so the latter is kept.
    const chosen = a !== null && peripheralRuleAtLeastAsStrict(a, b) ? a : b;
    if (chosen) out.push(chosen);
  }
  const text = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);
  return out.sort((x, y) => text(x.effectiveClass, y.effectiveClass) || text(x.policyId, y.policyId));
}
