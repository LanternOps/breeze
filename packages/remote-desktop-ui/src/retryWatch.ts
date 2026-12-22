import { classifyAnswerPoll } from './answerPoll';
import { apiFetch } from './api';
import type { AuthenticatedConnectionParams } from './webrtc';

const POLL_MS = 2_000;
const SLOW_AFTER_MS = 60_000;
const SLOW_POLL_MS = 10_000;

/** Added to the error card when the session it could retry has ended. */
const RETRY_OVER_TEXT = 'The session has ended. Start it again from the Breeze dashboard.';

/** The card keeps what went wrong and says what to do now. */
export function retryOverMessage(message: string | null): string {
  const text = message?.trim();
  if (!text) return RETRY_OVER_TEXT;
  return `${text}${/[.!?…]$/.test(text) ? '' : '.'} ${RETRY_OVER_TEXT}`;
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
