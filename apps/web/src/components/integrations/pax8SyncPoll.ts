export interface SyncSnapshot {
  lastSyncAt: string | null;
  lastSyncStatus?: string | null;
  updatedAt?: string | null;
}

export const SYNC_POLL_INTERVAL_MS = 3000;
export const SYNC_POLL_MAX_ATTEMPTS = 40;

/** A sync finished when lastSyncAt moved, or it failed and updatedAt moved. */
export function syncFinished(before: SyncSnapshot, now: SyncSnapshot): boolean {
  if ((now.lastSyncAt ?? null) !== (before.lastSyncAt ?? null)) return true;
  // Pax8 and UniFi write "failed", SentinelOne writes "error".
  const failed = now.lastSyncStatus === "failed" || now.lastSyncStatus === "error";
  return failed && (now.updatedAt ?? null) !== (before.updatedAt ?? null);
}

/**
 * Poll `read` every `intervalMs` (at most `maxAttempts` times) until the sync
 * snapshot changes. Resolves true when it finished, false on timeout or abort.
 * Read errors count as an attempt; they never reject.
 *
 * `failureReads`: how many reads in a row must show the same failure before it
 * counts. A worker that tries a failed job again records each attempt.
 */
export async function waitForSyncCompletion(opts: {
  before: SyncSnapshot;
  read: () => Promise<SyncSnapshot | null>;
  signal: AbortSignal;
  intervalMs?: number;
  maxAttempts?: number;
  failureReads?: number;
}): Promise<boolean> {
  const { before, read, signal, intervalMs = SYNC_POLL_INTERVAL_MS, maxAttempts = SYNC_POLL_MAX_ATTEMPTS, failureReads = 1 } = opts;
  let failure = { updatedAt: null as string | null, reads: 0 };
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, intervalMs);
      signal.addEventListener("abort", done);
    });
    if (signal.aborted) return false;
    let now: SyncSnapshot | null = null;
    try {
      now = await read();
    } catch {
      now = null;
    }
    if (signal.aborted) return false;
    if (!now || !syncFinished(before, now)) continue;
    if ((now.lastSyncAt ?? null) !== (before.lastSyncAt ?? null)) return true;
    const updatedAt = now.updatedAt ?? null;
    failure = { updatedAt, reads: failure.updatedAt === updatedAt ? failure.reads + 1 : 1 };
    if (failure.reads >= failureReads) return true;
  }
  return false;
}
