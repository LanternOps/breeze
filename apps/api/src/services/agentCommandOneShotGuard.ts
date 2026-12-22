/**
 * The two reads that precede a one-shot guarded write (#12956 W03b, D6, B20,
 * B29), on whichever process holds the bound socket: the one-shot producer's
 * local path (services/agentCommandRelay.ts) and the one-shot relay consumer
 * (jobs/agentCommandRelayWorker.ts). It names no one-shot primitive, so it
 * stays outside oneShotDelivery.contract.test.ts's allowlist.
 *
 *   - {@link readOneShotDatabaseClock}: one reading of PostgreSQL's clock.
 *     The binding's deadline is database time; the write is refused unless
 *     `databaseTimeUpperBound(reading)` is still before it at the synchronous
 *     check, so a writer whose wall clock is behind the database cannot write
 *     late, and one whose clock is ahead does not refuse early.
 *   - {@link verifyOneShotLease}: the agent's CURRENT presence lease must still
 *     name the bound instance and connection token. A reconnect on another
 *     instance replaces the lease but closes nothing here, so the local token
 *     check alone cannot see it. The lease is read to refuse, never to re-bind.
 *
 * Both reads are bounded; a read that fails or does not answer in time is a
 * refusal. The socket's own synchronous checks (connection, token, parked,
 * trust, deadline) still run after them, at the write.
 */
import { sql } from 'drizzle-orm';
import { db, withSystemDbAccessContext } from '../db';
import { readAgentPresenceLease } from './agentPresence';
import type { DatabaseClockReading, OneShotBinding, OneShotGuardRefusal } from './agentCommandOneShot';

/** How long either read may take before it counts as a refusal. */
export const ONE_SHOT_GUARD_READ_TIMEOUT_MS = 2_000;

const TIMED_OUT = Symbol('one-shot guard read timed out');

/**
 * `work`, or {@link TIMED_OUT} when it took longer than the bound. `startedAt`
 * is the monotonic time taken before the read was issued. The timer ends a
 * read that never answers; the elapsed check refuses one that answered late
 * but won the race anyway (after an event-loop stall the answer can be
 * processed before the overdue timer).
 */
async function bounded<T>(work: Promise<T>, startedAt: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(() => resolve(TIMED_OUT), ONE_SHOT_GUARD_READ_TIMEOUT_MS);
  });
  try {
    const settled = await Promise.race([work, timeout]);
    return performance.now() - startedAt > ONE_SHOT_GUARD_READ_TIMEOUT_MS ? TIMED_OUT : settled;
  } finally {
    clearTimeout(timer);
    work.catch(() => {}); // a late rejection must not surface as unhandled
  }
}

/**
 * PostgreSQL's `clock_timestamp()` (epoch ms, rounded up) with the local
 * monotonic time taken before the read was issued, or `null` when the read
 * failed or took longer than {@link ONE_SHOT_GUARD_READ_TIMEOUT_MS} (by monotonic time,
 * even when it settled first). Must run
 * with no DB context held (it opens its own system context).
 */
export async function readOneShotDatabaseClock(): Promise<DatabaseClockReading | null> {
  const readStartedAt = performance.now();
  try {
    const read = withSystemDbAccessContext(async () => {
      const rows = Array.from((await db.execute(sql`
        SELECT ceil(extract(epoch FROM clock_timestamp()) * 1000)::bigint::text AS now_ms`)) as unknown as Iterable<{ now_ms: string }>);
      return Number(rows[0]?.now_ms);
    }, 'one-shot-db-clock');
    const dbNowMs = await bounded(read, readStartedAt);
    if (dbNowMs === TIMED_OUT || !Number.isFinite(dbNowMs)) return null;
    return { dbNowMs, readStartedAt };
  } catch {
    return null;
  }
}

/**
 * Whether the agent's current presence lease still names the binding's
 * instance and connection token. `holds`, or the refusal reason.
 */
export async function verifyOneShotLease(
  binding: Pick<OneShotBinding, 'agentId' | 'instanceId' | 'connectionToken'>,
): Promise<'holds' | OneShotGuardRefusal> {
  const startedAt = performance.now();
  const read = await bounded(readAgentPresenceLease(binding.agentId).catch(() => ({ unavailable: true as const })), startedAt);
  if (read === TIMED_OUT || 'unavailable' in read) return 'lease_unavailable';
  const { lease } = read;
  if (!lease || lease.instanceId !== binding.instanceId || lease.connectionToken !== binding.connectionToken) {
    return 'lease_changed';
  }
  return 'holds';
}
