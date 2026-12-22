/**
 * Which devices get a scheduled test restore, and when (#13262).
 *
 * The rule is per organization, so coverage grows with the fleet instead of
 * being one platform-wide sample:
 *
 * - A device is DUE when its last non-simulated test restore is older than
 *   `TEST_RESTORE_DUE_AFTER_DAYS` (21), or older than
 *   `TEST_RESTORE_CRITICAL_INTERVAL_DAYS` (7) for a critical device, or it has
 *   never had one.
 * - The pass runs daily. Every due critical device is taken. Standard devices
 *   are taken least-recently-tested first, at most `standardDailyQuota(n)` =
 *   ceil(n / 28) per organization per day, where n is the organization's
 *   devices with a restorable backup. That drains a whole organization within
 *   `TEST_RESTORE_COVERAGE_DAYS` (28), inside the 30-day target.
 * - A device whose dispatch could not start stays due, but is ordered by the
 *   later of its last test restore and that failed attempt
 *   (`testRestoreAttempts.ts`), so it moves behind the other due devices
 *   instead of taking its organization's slot every day.
 *
 * Load bound: a standard device is tested at most once per 21 days and a
 * critical one at most once per 7, so the platform runs on average at most
 * critical/7 + standard/21 test restores a day, and on any one day at most
 * the due critical devices plus sum(ceil(n_org / 28)). The worker spreads each
 * day's dispatches over `TEST_RESTORE_DISPATCH_WINDOW_MS` instead of sending
 * them at once.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** Every device with a restorable backup is test-restored within this many days. */
export const TEST_RESTORE_COVERAGE_DAYS = 28;
/** A standard device is not tested again until its last test restore is this old. */
export const TEST_RESTORE_DUE_AFTER_DAYS = 21;
/** A critical device is tested about weekly. */
export const TEST_RESTORE_CRITICAL_INTERVAL_DAYS = 7;
/**
 * A day's dispatches are spread over this window. Kept under a day so one
 * pass never overlaps the next, and long enough that a device which is only
 * online at certain hours is reached on some day (the offset moves daily).
 */
export const TEST_RESTORE_DISPATCH_WINDOW_MS = 20 * 60 * 60 * 1000;

export interface TestRestoreCandidate {
  orgId: string;
  deviceId: string;
  /** The device's latest restorable backup job: the one the test restore uses. */
  backupJobId: string;
  /** Epoch ms of the last non-simulated test restore, any outcome; null if never. */
  lastTestRestoreAt: number | null;
  /**
   * Epoch ms of the last scheduled dispatch that could not start, if recent.
   * Orders the device behind the other due devices; never decides due-ness.
   */
  lastFailedAttemptAt?: number | null;
  critical: boolean;
}

function ageMs(lastTestRestoreAt: number | null, now: number): number {
  return lastTestRestoreAt === null ? Number.POSITIVE_INFINITY : now - lastTestRestoreAt;
}

export function isTestRestoreDue(candidate: TestRestoreCandidate, now: number): boolean {
  const intervalDays = candidate.critical ? TEST_RESTORE_CRITICAL_INTERVAL_DAYS : TEST_RESTORE_DUE_AFTER_DAYS;
  return ageMs(candidate.lastTestRestoreAt, now) >= intervalDays * DAY_MS;
}

/**
 * A device tested inside the critical interval is due under neither rule, so
 * its criticality (a tag read plus a config resolution) need not be looked up.
 */
export function needsCriticalityCheck(lastTestRestoreAt: number | null, now: number): boolean {
  return ageMs(lastTestRestoreAt, now) >= TEST_RESTORE_CRITICAL_INTERVAL_DAYS * DAY_MS;
}

/** Standard devices one organization may test in one daily pass. */
export function standardDailyQuota(orgDeviceCount: number): number {
  return orgDeviceCount <= 0 ? 0 : Math.ceil(orgDeviceCount / TEST_RESTORE_COVERAGE_DAYS);
}

function orderingAt(candidate: TestRestoreCandidate): number {
  return Math.max(
    candidate.lastTestRestoreAt ?? Number.NEGATIVE_INFINITY,
    candidate.lastFailedAttemptAt ?? Number.NEGATIVE_INFINITY,
  );
}

function stalestFirst(a: TestRestoreCandidate, b: TestRestoreCandidate): number {
  const aAt = orderingAt(a);
  const bAt = orderingAt(b);
  if (aAt !== bAt) return aAt < bAt ? -1 : 1;
  return a.deviceId.localeCompare(b.deviceId);
}

/**
 * One daily pass: per organization, every due critical device, then up to the
 * standard quota of due standard devices, stalest first. Orgs come out in a
 * stable order; the result is deterministic for a given input and `now`.
 */
export function selectTestRestoreTargets(
  candidates: readonly TestRestoreCandidate[],
  now: number,
): TestRestoreCandidate[] {
  const byOrg = new Map<string, TestRestoreCandidate[]>();
  for (const candidate of candidates) {
    const list = byOrg.get(candidate.orgId);
    if (list) list.push(candidate);
    else byOrg.set(candidate.orgId, [candidate]);
  }

  const selected: TestRestoreCandidate[] = [];
  for (const orgId of [...byOrg.keys()].sort((a, b) => a.localeCompare(b))) {
    const orgCandidates = byOrg.get(orgId)!;
    const due = orgCandidates.filter((candidate) => isTestRestoreDue(candidate, now));
    selected.push(...due.filter((candidate) => candidate.critical).sort(stalestFirst));
    selected.push(
      ...due
        .filter((candidate) => !candidate.critical)
        .sort(stalestFirst)
        .slice(0, standardDailyQuota(orgCandidates.length)),
    );
  }
  return selected;
}

/** FNV-1a, 32-bit: a cheap, stable spread; not a security primitive. */
function fnv1a(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * Delay before a selected device's test restore is dispatched: stable for a
 * device and day (a retried planner enqueues the same schedule), different
 * across days, and inside the dispatch window.
 */
export function testRestoreDispatchDelayMs(
  deviceId: string,
  dayKey: string,
  windowMs: number = TEST_RESTORE_DISPATCH_WINDOW_MS,
): number {
  return fnv1a(`${deviceId}:${dayKey}`) % windowMs;
}
