/**
 * What one periodic check means for an OPEN relay socket (terminal, relayed
 * desktop, VNC, web tunnel).
 *
 * A negative answer ends the session at once. No answer is not a negative: while
 * Postgres cannot be asked, nobody can sign out or lose a right either, so a
 * technician in the middle of work keeps the session for a bounded time. The
 * first check that gets an answer decides.
 *
 * This is for sockets that were already admitted. Admission, tickets, codes and
 * proxied requests keep refusing when the answer is missing.
 */
import type { RevocationLookup } from './tokenRevocation';

/**
 * How long an open relay session goes on without a check that got an answer.
 * Counted from the last answer (or from the admission), so repeated failures do
 * not add up.
 */
export const REMOTE_LIVE_CHECK_GRACE_MS = 5 * 60 * 1000;

/** Refusals that mean "could not be verified", not "not allowed". */
const UNVERIFIED_REASONS: ReadonlySet<string> = new Set([
  'authorization_unavailable',
  'prompt_policy_unavailable',
]);

export type LiveCheckVerdict =
  /** The database answered: still allowed. */
  | 'confirmed'
  /** No answer, still inside the grace. */
  | 'unverified'
  /** The answer was no. */
  | 'end'
  /** No answer for the whole grace. Not a withdrawal of access, and not reported as one. */
  | 'end_unverified';

/** WebSocket close reason for `end_unverified`. */
export const UNVERIFIED_CLOSE_REASON = 'Access could not be verified';

export function judgeLiveCheck(input: {
  /**
   * The teardown flag in Redis. A teardown also ends the database row, so when
   * Redis cannot be asked `authority` still sees the end.
   */
  teardownFlag: RevocationLookup;
  authority: { ok: true } | { ok: false; reason: string };
  /** When a check last answered `confirmed`, or when the socket was admitted. */
  lastConfirmedAt: number;
  now: number;
}): LiveCheckVerdict {
  if (input.teardownFlag === 'revoked') return 'end';
  if (input.authority.ok) return 'confirmed';
  if (!UNVERIFIED_REASONS.has(input.authority.reason)) return 'end';
  return input.now - input.lastConfirmedAt < REMOTE_LIVE_CHECK_GRACE_MS ? 'unverified' : 'end_unverified';
}

const WARN_EVERY_MS = 30_000;
const lastWarning = new Map<string, { at: number; held: number }>();

/**
 * A warning about a check that got no answer, at most one line per kind every
 * 30 seconds: an outage reaches every open session at once.
 */
export function warnUnanswered(kind: string, message: string, now = Date.now()): void {
  const previous = lastWarning.get(kind);
  if (previous && now >= previous.at && now - previous.at < WARN_EVERY_MS) {
    previous.held += 1;
    return;
  }
  lastWarning.set(kind, { at: now, held: 0 });
  console.warn(`[RemoteLiveCheck] ${message}${previous?.held ? ` (${previous.held} more since the last line)` : ''}`);
}

/** `check`, or `timedOut` when it takes longer than `timeoutMs`. A rejection still rejects. */
export async function withLiveCheckTimeout<T>(
  check: Promise<T>,
  timedOut: T,
  timeoutMs: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      check,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(timedOut), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
