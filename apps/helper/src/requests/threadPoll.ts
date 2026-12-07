import { useEffect } from 'react';

import { setPolledThread, useRequestsStore } from './requestsStore';
import { onWindowShown, windowShowing } from './windowShowing';

/*
 * Keeping the open thread fresh (#13240 W08, Task 36: a technician is here
 * live).
 *
 * While a thread is on screen and the window is showing, the thread is
 * fetched with its cursor every 3 s while a technician is here (`live`) and
 * every 20 s otherwise. One request at a time, on a setTimeout chain: a slow
 * answer delays the next tick. Nothing is fetched while the page or the
 * window is hidden or minimized; when it is shown again the thread is
 * fetched once at once and the chain resumes.
 *
 * Budget: the list, thread, unread and download GETs share 120 views a
 * minute. The live cadence uses 20 of them, so the unread update leaves this
 * thread to the poll (`syncFromUnread`). A `429` waits for `Retry-After`
 * (at most 60 s) and shows nothing; transport failures keep what is shown
 * and, after three in a row, wait 20 s between tries until one succeeds. A
 * gone request or requests turned off end the poll.
 */

export const LIVE_POLL_MS = 3_000;
export const IDLE_POLL_MS = 20_000;
export const MAX_RETRY_AFTER_MS = 60_000;
const FAILURES_BEFORE_SLOWING = 3;

const pageVisible = () => typeof document === 'undefined' || document.visibilityState !== 'hidden';

/** Start polling thread `id`. Returns the stop function, which clears every timer. */
export function startThreadPoll(id: string): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight = false;
  let parked = false;
  let stopped = false;
  let failures = 0;
  /** No request before this time (a `429`'s `Retry-After`). */
  let holdUntil = 0;

  const isLive = () => {
    const thread = useRequestsStore.getState().thread;
    return !!thread && thread.request.id === id && !!thread.live;
  };
  const cadence = () => (failures >= FAILURES_BEFORE_SLOWING || !isLive() ? IDLE_POLL_MS : LIVE_POLL_MS);
  const publish = () => setPolledThread(id, !stopped && !parked);
  const clear = () => {
    if (timer) clearTimeout(timer);
    timer = null;
  };
  const schedule = (ms: number) => {
    clear();
    if (!stopped) timer = setTimeout(() => void tick(), ms);
  };
  const park = () => {
    clear();
    parked = true;
    publish();
  };

  const tick = async () => {
    timer = null;
    if (stopped || inFlight) return;
    inFlight = true;
    try {
      if (!pageVisible() || !(await windowShowing())) {
        park();
        return;
      }
      if (stopped) return;
      parked = false;
      publish();
      const outcome = await useRequestsStore.getState().pollThread(id);
      if (stopped) return;
      switch (outcome.kind) {
        case 'ok':
          failures = 0;
          schedule(cadence());
          break;
        case 'rate_limited': {
          const wait = Math.min(Math.max(outcome.retryAfterMs ?? IDLE_POLL_MS, cadence()), MAX_RETRY_AFTER_MS);
          holdUntil = Date.now() + wait;
          schedule(wait);
          break;
        }
        case 'failed':
          failures += 1;
          schedule(cadence());
          break;
        case 'stop':
          stopped = true;
          publish();
          break;
      }
    } finally {
      inFlight = false;
    }
  };

  /** Shown again: fetch once at once, unless a request is out or a `429` still holds. */
  const wake = () => {
    if (stopped || inFlight || !parked) return;
    const hold = holdUntil - Date.now();
    if (hold > 0) {
      parked = false;
      schedule(hold);
      return;
    }
    clear();
    void tick();
  };

  const onVisibility = () => (pageVisible() ? wake() : park());
  document.addEventListener('visibilitychange', onVisibility);
  const stopShown = onWindowShown(wake);

  // When `live` changes by any route (this poll, a reply's refresh, an
  // unread update), the waiting tick moves to the new cadence at once.
  let wasLive = isLive();
  const unsubscribe = useRequestsStore.subscribe(() => {
    const live = isLive();
    if (live === wasLive) return;
    wasLive = live;
    if (timer && Date.now() >= holdUntil) schedule(cadence());
  });

  publish();
  schedule(cadence());

  return () => {
    stopped = true;
    clear();
    unsubscribe();
    stopShown();
    document.removeEventListener('visibilitychange', onVisibility);
    setPolledThread(id, false);
  };
}

/** Poll thread `id` while the calling view is mounted. */
export function useThreadPoll(id: string): void {
  useEffect(() => startThreadPoll(id), [id]);
}
