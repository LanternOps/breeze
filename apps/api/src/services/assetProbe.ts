/**
 * Manual "Check now" probe persistence and correlation (spec §5, decision D2).
 *
 * Two jobs:
 *
 *  1. CORRELATE. An agent's ping result carries no probe id of its own — the
 *     network_ping handler echoes `monitorId` (empty for a probe) and nothing
 *     else we control. So the command id IS the correlation key: it encodes the
 *     asset, it is stored on the asset at dispatch as `last_probe_ref`, and
 *     applyProbeResult compare-and-swaps against it. A result that names a
 *     different command, an asset that is no longer pending, or an asset whose
 *     ip/site changed since dispatch updates zero rows and is dropped.
 *
 *  2. WAIT, briefly. The route wants to answer inline when the agent is fast.
 *     The result lands on whichever API process holds the agent socket. When
 *     the waiter is on that process it gets the agent's outcome directly, in
 *     the same call, with no Redis command. Otherwise (#13656 W2d) the owner
 *     announces the command id after its write commits, and the waiter re-reads
 *     the asset row under its own DB context: only the id crosses Redis, and
 *     the waiter learns only what its caller may read. The row holds no error
 *     text, so a remote answer carries `error: null`. A missed announcement
 *     leaves the route to time out and the page to pick the answer up by
 *     re-fetching the asset (spec §5.4). The DURABLE write does not depend on
 *     the wait.
 */

import { randomBytes } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { db, withDbTransactionIfHeld } from '../db';
import { discoveredAssets } from '../db/schema';
import { createClusterWaiters, type ClusterWaitOutcome } from './clusterWaiters';

export const PROBE_WAIT_MS = 8_000;
/** One in-flight probe per asset; a `pending` older than this is not in flight. */
export const PROBE_IN_FLIGHT_MS = 120_000;

const PROBE_ID_PREFIX = 'probe-';
/** `probe-<uuid>-<epochMillis>[-<nonce>]`; ids minted before the nonce have none. */
const PROBE_ID = /^probe-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-\d+(?:-[0-9a-f]{16})?$/i;

/** Runs `fn` in one short transaction with the caller's own access. */
export type ProbeDbPhase = <T>(fn: () => Promise<T>) => Promise<T>;

export type ProbeOutcome = { status: 'ok' | 'failed'; responseMs: number | null; error: string | null };

/**
 * `probe-<uuid>-<epochMillis>-<nonce>`: unique per dispatch, so a late answer
 * for one probe never settles a later probe of the same asset, even within one
 * millisecond (at most 73 characters; `last_probe_ref` is varchar(80)).
 */
export function buildProbeCommandId(assetId: string): string {
  return `${PROBE_ID_PREFIX}${assetId}-${Date.now()}-${randomBytes(8).toString('hex')}`;
}

/**
 * A probe command id → its asset uuid. Anything else → null. The uuid check
 * is what keeps this from claiming `probe-something-else`, and the trailing
 * digits requirement keeps it from claiming a bare `probe-<uuid>`. An id
 * without the nonce (minted before it) still parses.
 */
export function parseProbeCommandId(commandId: string): string | null {
  return PROBE_ID.exec(commandId)?.[1] ?? null;
}

/** The owner writes the result to `discovered_assets`, so another process can read it: remote resolve. */
const waiters = createClusterWaiters<ProbeOutcome>('asset-probe', { remoteResolve: true });

/**
 * Wait for the probe `commandId`. Registers synchronously, so call it before
 * the dispatch. Answers the outcome, or null at the timeout. `inDb` opens the
 * caller's DB context for the re-read after a remote answer; without it the
 * re-read uses the context the caller holds.
 */
export function awaitProbeResult(
  commandId: string,
  timeoutMs: number,
  inDb: ProbeDbPhase = (fn) => fn(),
): Promise<ProbeOutcome | null> {
  // The `then` runs in the caller's async context, so a re-read after a remote
  // answer uses the caller's DB context, never the subscriber's.
  return new Promise<ClusterWaitOutcome<ProbeOutcome>>((resolve) => {
    waiters.register(commandId, timeoutMs, resolve);
  }).then((outcome) => {
    if (outcome.kind === 'local') return outcome.value;
    if (outcome.kind === 'remote') return readAppliedProbeOutcome(commandId, inDb);
    return null;
  });
}

/**
 * The outcome another process wrote for `commandId`, read under the caller's
 * DB context: null when the caller cannot see the asset, or the row does not
 * hold this probe's answer (still pending, or superseded). A failed read is
 * null too (the route answers 202 and the page re-fetches); with a context
 * held it runs in a nested transaction, so the caller's transaction lives on.
 */
async function readAppliedProbeOutcome(commandId: string, inDb: ProbeDbPhase): Promise<ProbeOutcome | null> {
  const assetId = parseProbeCommandId(commandId);
  if (!assetId) return null;
  try {
    const [row] = await inDb(() => withDbTransactionIfHeld(() => db
      .select({ status: discoveredAssets.lastProbeStatus, responseMs: discoveredAssets.lastProbeResponseMs })
      .from(discoveredAssets)
      .where(and(eq(discoveredAssets.id, assetId), eq(discoveredAssets.lastProbeRef, commandId)))
      .limit(1)));
    if (!row || (row.status !== 'ok' && row.status !== 'failed')) return null;
    return { status: row.status, responseMs: row.responseMs, error: null };
  } catch (err) {
    console.warn(`[AssetProbe] Re-reading probe ${commandId} after another process applied it failed:`, err);
    return null;
  }
}

/**
 * Persist an agent ping result against the asset that asked for it.
 *
 * Returns true when a row changed. Every predicate is load-bearing:
 *   last_probe_ref     — this result answers THIS dispatch, not a superseded one
 *   last_probe_status  — 'pending' only, so a duplicate delivery is a no-op
 *   ip_address/site_id — the asset has not moved or been re-addressed since
 *                        dispatch, so the reachability claim is about the host
 *                        we actually probed
 */
export async function applyProbeResult(input: {
  commandId: string;
  assetId: string;
  expectedIp: string;
  expectedSiteId: string;
  status: 'ok' | 'failed';
  responseMs: number | null;
  error: string | null;
}): Promise<boolean> {
  const updated = await db
    .update(discoveredAssets)
    .set({
      lastProbeStatus: input.status,
      lastProbeResponseMs: input.responseMs,
      updatedAt: new Date(),
    })
    .where(and(
      eq(discoveredAssets.id, input.assetId),
      eq(discoveredAssets.lastProbeRef, input.commandId),
      eq(discoveredAssets.lastProbeStatus, 'pending'),
      sql`host(${discoveredAssets.ipAddress}) = ${input.expectedIp}`,
      eq(discoveredAssets.siteId, input.expectedSiteId),
    ))
    .returning({ id: discoveredAssets.id });

  if (updated.length === 0) return false;

  const outcome: ProbeOutcome = { status: input.status, responseMs: input.responseMs, error: input.error };
  // A waiter here gets the agent's outcome at once (no Redis). Otherwise the
  // waiter may be on another process: send it the id, after this write commits.
  if (!waiters.resolveLocal(input.commandId, outcome)) waiters.announceResolved(input.commandId);
  return true;
}
