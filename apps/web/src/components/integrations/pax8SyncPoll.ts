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
  return now.lastSyncStatus === "failed" && (now.updatedAt ?? null) !== (before.updatedAt ?? null);
}

/**
 * Resolves with the visible milliseconds that passed: after `ms`, or sooner
 * when the page went into the background, and then only once it is back.
 */
function waitVisible(ms: number, signal: AbortSignal): Promise<number> {
  return new Promise((resolve) => {
    let spent = 0;
    let since = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (visibleMs: number) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      document.removeEventListener("visibilitychange", onVisibility);
      resolve(visibleMs);
    };
    const onAbort = () => finish(spent);
    const start = () => {
      since = Date.now();
      timer = setTimeout(() => finish(ms), ms);
    };
    const onVisibility = () => {
      if (document.visibilityState !== "hidden") return finish(spent);
      clearTimeout(timer);
      spent = Math.min(ms, Math.max(0, Date.now() - since));
    };
    signal.addEventListener("abort", onAbort);
    document.addEventListener("visibilitychange", onVisibility);
    if (document.visibilityState !== "hidden") start();
  });
}

/**
 * Run `check` every `intervalMs` until it answers true. Resolves true then, and
 * false on abort or when the page was visible for `maxAttempts` intervals. A
 * page in the background does not read; it reads once when it comes back.
 * A check that throws counts as "not yet"; it never rejects.
 */
export async function pollUntil(opts: {
  check: () => Promise<boolean>;
  signal: AbortSignal;
  intervalMs?: number;
  maxAttempts?: number;
}): Promise<boolean> {
  const { check, signal, intervalMs = SYNC_POLL_INTERVAL_MS, maxAttempts = SYNC_POLL_MAX_ATTEMPTS } = opts;
  let left = intervalMs * maxAttempts;
  while (left > 0 && !signal.aborted) {
    left -= await waitVisible(Math.min(intervalMs, left), signal);
    if (signal.aborted) return false;
    const done = await check().catch(() => false);
    if (signal.aborted) return false;
    if (done) return true;
  }
  return false;
}

/** `pollUntil` for a caller that only needs to know that the snapshot moved. */
export function waitForSyncCompletion(opts: {
  before: SyncSnapshot;
  read: () => Promise<SyncSnapshot | null>;
  signal: AbortSignal;
  intervalMs?: number;
  maxAttempts?: number;
}): Promise<boolean> {
  const { before, read, ...poll } = opts;
  return pollUntil({
    ...poll,
    check: async () => {
      const now = await read();
      return now !== null && syncFinished(before, now);
    },
  });
}
