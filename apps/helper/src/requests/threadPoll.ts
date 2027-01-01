import { useEffect } from 'react';

import { parseRetryAfter } from './attachments';
import { cancelLiveListReload, isLive as liveNow, setPolledThread, useRequestsStore } from './requestsStore';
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
 * (at most 60 s) and shows nothing; the wait holds every thread poll in this
 * window, including one started for another request meanwhile; transport failures keep what is shown
 * (the store marks it stale, and the thread says so) and, after three in a row, wait 20 s between tries until one succeeds. A
 * gone request or requests turned off end the poll.
 */

export const LIVE_POLL_MS = 3_000;
export const IDLE_POLL_MS = 20_000;
/** The longest a `Retry-After` holds the thread poll. */
export const MAX_POLL_HOLD_MS = 60_000;
const FAILURES_BEFORE_SLOWING = 3;

/** No thread poll before this time (a `429`'s `Retry-After`; the budget is per person, not per request). */
let holdUntil = 0;

/** Test seam: forget the shared hold. */
export function resetThreadPollForTests(): void {
  holdUntil = 0;
}

const pageVisible = () => typeof document === 'undefined' || document.visibilityState !== 'hidden';

/** Start polling thread `id`. Returns the stop function, which clears every timer. */
export function startThreadPoll(id: string): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let inFlight = false;
  let parked = false;
  let stopped = false;
  let failures = 0;
  /** A show event arrived while a tick was checking the window. */
  let shownDuringTick = false;

  const isLive = () => {
    const thread = useRequestsStore.getState().thread;
    return !!thread && thread.request.id === id && liveNow(thread.live);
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
    const hold = holdUntil - Date.now();
    if (hold > 0) {
      schedule(hold);
      return;
    }
    inFlight = true;
    shownDuringTick = false;
    let parkedNow = false;
    try {
      if (!pageVisible() || !(await windowShowing())) {
        park();
        parkedNow = true;
        return;
      }
      if (stopped) return;
      parked = false;
      publish();
      const outcome = await useRequestsStore.getState().pollThread(id);
      if (outcome.kind === 'rate_limited') {
        // The one Retry-After reader (attachments.ts), held to the poll's own 60 s cap.
        const now = Date.now();
        const asked = parseRetryAfter(outcome.retryAfter, now, IDLE_POLL_MS / 1000) - now;
        const wait = Math.min(Math.max(asked, cadence()), MAX_POLL_HOLD_MS);
        holdUntil = Math.max(holdUntil, now + wait);
      }
      if (stopped) return;
      switch (outcome.kind) {
        case 'ok':
          failures = 0;
          schedule(cadence());
          break;
        case 'rate_limited':
          schedule(holdUntil - Date.now());
          break;
        case 'failed':
          failures += 1;
          schedule(cadence());
          break;
        case 'stop':
          stopped = true;
          publish();
          cancelLiveListReload();
          break;
      }
    } finally {
      inFlight = false;
      // The window check answered before a show event that came during it:
      // check again now rather than wait for the next show.
      if (parkedNow && shownDuringTick && !stopped) {
        shownDuringTick = false;
        wake();
      }
    }
  };

  /** Shown again: fetch once at once, unless a request is out or a `429` still holds. */
  const wake = () => {
    if (stopped) return;
    if (inFlight) {
      shownDuringTick = true;
      return;
    }
    if (!parked) return;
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
    cancelLiveListReload();
  };
}

/** Poll thread `id` while the calling view is mounted and the thread has not ended (`threadEnded`). */
export function useThreadPoll(id: string, ended: boolean): void {
  useEffect(() => (ended ? undefined : startThreadPoll(id)), [id, ended]);
}
