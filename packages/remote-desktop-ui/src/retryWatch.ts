import { classifyAnswerPoll } from './answerPoll';
import { apiFetch } from './api';
import { formatViewerString, type ViewerStrings } from './strings/types';
import type { AuthenticatedConnectionParams } from './webrtc';

const POLL_MS = 2_000;
const SLOW_AFTER_MS = 60_000;
const SLOW_POLL_MS = 10_000;

/**
 * The card keeps what went wrong and says what to do now. A message without a
 * full stop has its own text, which adds one.
 */
const isUnfinished = (message: string) => !/[.!?…]$/.test(message);

/** For the error card when the session it could retry has ended. */
export function retryOverMessage(shown: string | null, strings: ViewerStrings): string {
  const message = shown?.trim();
  if (!message) return strings.retryOver;
  return formatViewerString(isUnfinished(message) ? strings.retryOverAfterUnfinished : strings.retryOverAfter, { message });
}

/** For a card without Retry whose session did not end by itself. */
export function startAgainMessage(shown: string | null, strings: ViewerStrings): string {
  const message = shown?.trim();
  if (!message) return strings.startAgain;
  return formatViewerString(isUnfinished(message) ? strings.startAgainAfterUnfinished : strings.startAgainAfter, { message });
}

/**
 * #15057: Retry on the error card reconnects the same session, so it can work
 * only while the API still has that session. This asks while the card is up and
 * calls `onEnded` once when the session is over.
 *
 * It only reads: a session is never kept alive by it. An answer that says
 * nothing about the session (no network, 5xx, 429) leaves Retry in place.
 */
export function watchRetry(auth: AuthenticatedConnectionParams, onEnded: () => void): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const startedAt = Date.now();

  const isOver = async (): Promise<boolean> => {
    try {
      const res = await apiFetch(auth.apiUrl, `/api/v1/desktop-ws/${auth.sessionId}/viewer/session`, auth.accessToken);
      if (res.status === 401 || res.status === 403 || res.status === 404) return true;
      if (!res.ok) return false;
      const { kind } = classifyAnswerPoll(await res.json());
      return kind === 'failed' || kind === 'denied' || kind === 'ended';
    } catch {
      return false;
    }
  };

  const poll = async () => {
    const over = await isOver();
    if (stopped) return;
    if (over) {
      stopped = true;
      onEnded();
      return;
    }
    timer = setTimeout(poll, Date.now() - startedAt < SLOW_AFTER_MS ? POLL_MS : SLOW_POLL_MS);
  };
  void poll();

  return () => {
    stopped = true;
    clearTimeout(timer);
  };
}
