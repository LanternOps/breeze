export const UNDO_MS = 5000;

/**
 * Sends a request once its time for Undo is over, or at once when the page goes
 * away before that: the person confirmed it, so a reload must not drop it.
 * Returns what Undo calls; false = too late, the request is on its way.
 */
export function sendAfterUndo(send: (leaving: boolean) => unknown): () => boolean {
  let settled = false;
  const settle = () => {
    if (settled) return false;
    settled = true;
    clearTimeout(timer);
    window.removeEventListener('pagehide', onLeave);
    return true;
  };
  const start = (leaving: boolean) => { if (settle()) void send(leaving); };
  const onLeave = () => start(true);
  const timer = setTimeout(() => start(false), UNDO_MS);
  window.addEventListener('pagehide', onLeave);
  return settle;
}
