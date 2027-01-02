export const FETCH_BACKOFF_FIRST_MS = 15_000;
export const FETCH_BACKOFF_MAX_MS = 120_000;

/**
 * Remembers that a shared fetch failed, so that the requests after it fail at
 * once with the same error instead of each paying for another attempt (#13959).
 * The pause starts at 15 s and doubles with every further failure, up to two
 * minutes. A success ends it. One per process and per fetched file.
 */
export class FetchBackoff {
  private failures = 0;
  private until = 0;
  private error: unknown = null;

  /** Throws the last failure while its pause lasts. */
  assertMayFetch(): void {
    if (Date.now() < this.until) throw this.error;
  }

  failed(error: unknown): void {
    const pause = Math.min(FETCH_BACKOFF_FIRST_MS * 2 ** this.failures, FETCH_BACKOFF_MAX_MS);
    this.failures += 1;
    this.until = Date.now() + pause;
    this.error = error;
  }

  succeeded(): void {
    this.failures = 0;
    this.until = 0;
    this.error = null;
  }
}
