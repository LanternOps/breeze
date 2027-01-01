/**
 * What to say when a write did not come back with a yes.
 *
 * "Check the connection and try again" was said for everything, including a
 * ticket the server had saved but answered too late, and the second try made a
 * second ticket. A refusal is a certain no; silence is not.
 */
export interface SaveFailure {
  /** The server may have saved it: look before trying again. */
  maybeSaved: boolean;
  text: string;
}

/** What services/api.ts says when a refusal carries no sentence of its own. */
const NO_SENTENCE = 'An error occurred';
/** A proxy gave up waiting; what it was waiting for may still have happened. */
export const NO_ANSWER_STATUSES: ReadonlySet<number> = new Set([408, 502, 504, 520, 522, 523, 524]);

export function saveFailure(
  error: unknown,
  copy: { maybeSaved: string; refused: string; offline: string; sessionEnded?: string },
  /** As it was when the request was sent, not when it failed. */
  connected: boolean
): SaveFailure {
  const { statusCode, message, code } = (error ?? {}) as {
    statusCode?: unknown; message?: unknown; code?: unknown;
  };
  if (code === 'session_superseded' && copy.sessionEnded !== undefined) {
    return { maybeSaved: false, text: copy.sessionEnded };
  }
  if (typeof statusCode === 'number' && !NO_ANSWER_STATUSES.has(statusCode)) {
    const sentence = typeof message === 'string' ? message.trim() : '';
    return { maybeSaved: false, text: sentence && sentence !== NO_SENTENCE ? sentence : copy.refused };
  }
  // Sent without a connection: it did not leave the phone. A time limit is never
  // that certain, because the connection may have come and gone while it ran.
  const timedOut = (error as { name?: unknown } | null)?.name === 'FetchTimeoutError';
  if (statusCode === undefined && !connected && !timedOut) return { maybeSaved: false, text: copy.offline };
  return { maybeSaved: true, text: copy.maybeSaved };
}

export const newTicketFailureCopy = {
  maybeSaved: 'It may already be saved. Check the list before you try again.',
  refused: 'The server did not accept the ticket.',
  sessionEnded: 'You were signed out before the server answered.',
  offline: 'No connection. Your text is kept on this phone.',
};

export const commentFailureCopy = {
  maybeSaved: 'It may already be saved. Check the conversation before you try again.',
  refused: 'The server did not accept the comment.',
  offline: 'No connection. Your text is kept on this phone.',
};

export const statusFailureCopy = {
  maybeSaved: 'It may already be changed. Check the status before you try again.',
  refused: 'The server did not change the status.',
  offline: 'No connection. The status was not changed.',
};
