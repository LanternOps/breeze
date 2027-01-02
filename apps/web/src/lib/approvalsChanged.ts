/** Fired on `window` when the number of requests that wait for the person's
 *  decision can be another one. The menu's badge listens. The detail is the
 *  number when the sender has just read it; without one the badge reads it. */
const APPROVALS_CHANGED_EVENT = 'breeze:approvals-changed';

export function announceApprovalsChanged(count?: number): void {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent<number | undefined>(APPROVALS_CHANGED_EVENT, { detail: count }));
}

/** Listens for {@link announceApprovalsChanged}; returns the unsubscribe. */
export function onApprovalsChanged(handler: (count: number | undefined) => void): () => void {
  const listener = (event: Event) => {
    const { detail } = event as CustomEvent<unknown>;
    handler(typeof detail === 'number' ? detail : undefined);
  };
  window.addEventListener(APPROVALS_CHANGED_EVENT, listener);
  return () => window.removeEventListener(APPROVALS_CHANGED_EVENT, listener);
}

/** Around the request that decides: announces once the server has answered. Also
 *  for a refusal: it can say that the request was decided elsewhere. */
export async function announcingDecision<T>(decision: Promise<T>): Promise<T> {
  try {
    const result = await decision;
    announceApprovalsChanged();
    return result;
  } catch (err) {
    // A request that never reached the server has no status, or 0.
    const status = (err as { status?: unknown } | null)?.status;
    if (typeof status === 'number' && status > 0) announceApprovalsChanged();
    throw err;
  }
}
