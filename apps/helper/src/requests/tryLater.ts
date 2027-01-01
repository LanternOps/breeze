import { windowShowing } from './windowShowing';

/** At least this long between two tries made without the person. */
const TRY_AGAIN_MS = 30_000;
/** Up to this much more, so that computers cut off together do not come back together. */
const SPREAD_MS = 10_000;

/** Is the page visible and the window showing? */
export async function showingNow(): Promise<boolean> {
  return document.visibilityState !== 'hidden' && (await windowShowing());
}

/**
 * Calls `attempt` once, in 30 to 40 seconds, if the window is showing then;
 * otherwise `hidden`, and the caller tries when it is shown. Returns the stop
 * function.
 */
export function tryLater(attempt: () => void, hidden?: () => void): () => void {
  let live = true;
  const timer = setTimeout(() => {
    void showingNow().then((showing) => {
      if (live) (showing ? attempt : hidden)?.();
    });
  }, TRY_AGAIN_MS + Math.random() * SPREAD_MS);
  return () => {
    live = false;
    clearTimeout(timer);
  };
}
