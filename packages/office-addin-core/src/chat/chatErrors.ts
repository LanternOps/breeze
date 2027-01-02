/**
 * What the chat says when Breeze refuses something. Breeze sends either a whole
 * sentence or a code, sometimes both; the person only ever sees a sentence.
 */
import { ApiError } from '../api/client';
import { AuthBlockedError, InvalidEntraTokenError } from '../auth/session';

const CANNOT_ANSWER = 'The assistant cannot answer right now. Try again in a few minutes.';

export const CHAT_ENDED = 'This chat has ended. Start a new chat to go on.';

/** What to do when the sign-in ended; the question stays and has "Try again". */
export const SIGN_IN_AGAIN = 'Sign in again, then press Try again.';
const SIGN_IN_ENDED = `Your sign-in has ended. ${SIGN_IN_AGAIN}`;
const NO_ACCESS = 'You cannot use the assistant with this account. Contact your IT provider.';

/** The longest question that Breeze takes (sendClientMessageSchema). */
export const MAX_QUESTION_LENGTH = 20_000;
export const TOO_LONG =
  'Your question is too long and was not sent. It has to be shorter: put it back into the text field and cut it.';

const SENTENCES: Record<string, string> = {
  budget_exceeded:
    "Your organization's AI budget for this period has been reached. Contact your IT provider.",
  rate_limited: 'You are sending messages too quickly. Wait a moment and try again.',
  no_session: SIGN_IN_ENDED,
  unauthorized: SIGN_IN_ENDED,
  dlp_blocked: "Your message was blocked by your organization's data protection policy.",
  disabled: 'AI for Office is turned off for your organization. Contact your IT provider.',
  user_not_permitted: 'Your organization has not given you access to AI for Office. Contact your IT provider.',
  ai_unavailable: CANNOT_ANSWER,
  ai_budget_lock_timeout: 'Breeze is busy. Try again in a moment.',
  unsupported_host: 'The assistant is not available in this Office program.',
};

/** Signing in again does not help here. */
const NO_ACCESS_KINDS = new Set(['not_provisioned', 'disabled', 'user_not_permitted', 'account_inactive', 'access_revoked']);

const NO_CONNECTION = 'Breeze could not be reached. Check your connection.';

const ISO_DATE = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?Z/g;

/** Replaces raw dates in a sentence by the local time (with the day when it is not today). */
export function withLocalTimes(sentence: string): string {
  return sentence.replace(ISO_DATE, (raw) => {
    const at = new Date(raw);
    if (Number.isNaN(at.getTime())) return raw;
    const time = at.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    return at.toDateString() === new Date().toDateString()
      ? time
      : `${at.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}, ${time}`;
  });
}

/**
 * The server's own sentence, when the error carries one: beside its code, or in its place. An
 * internal error has words of its own in that place ("Internal Server Error"), so from 500 on only
 * a sentence beside a code of Breeze counts.
 */
function serverSentence(err: ApiError): string | null {
  const code = err.code.trim();
  if (err.status >= 500 && (/\s/.test(code) || code.startsWith('http_'))) return null;
  return [err.sentence?.trim() ?? '', code].find(isSentence) ?? null;
}

/** Not a code, and not the words of a check on the input ("content: Too big: expected …"). */
function isSentence(text: string): boolean {
  return /^[A-Z].*\s/.test(text) && !/^(Too (big|small)|Unrecognized key|Invalid (input|option|string))\b/.test(text);
}

/** Breeze's own check found the question too long. Sending it again cannot help. */
export function isTooLong(err: unknown): boolean {
  return err instanceof ApiError && err.status === 400 && /\bcontent: Too big\b/.test(err.code);
}

/** Breeze did not take the request at all, because the sign-in ended or the access is gone. */
export function isSignInError(err: unknown): err is AuthBlockedError | InvalidEntraTokenError {
  return err instanceof AuthBlockedError || err instanceof InvalidEntraTokenError;
}

/** There was no connection to renew the sign-in: nothing was sent, and no sign-in screen comes. */
export function isReconnecting(err: unknown): boolean {
  return err instanceof ApiError && err.code === 'reconnecting';
}

/** The sign-in or the access is gone: a screen lies over the pane and says so. */
export function isSignInLost(err: unknown): boolean {
  return isSignInError(err) || (err instanceof ApiError && err.status === 401 && !isReconnecting(err));
}

/** Whether the error names its reason only by a code, with no sentence from the server. */
export function isBareCode(err: unknown, code: string): boolean {
  return err instanceof ApiError && err.code === code && serverSentence(err) === null;
}

/** Breeze does not keep the chat any more: nothing sent to it can work again. */
export function isChatEnded(err: unknown): boolean {
  return err instanceof ApiError && (err.status === 410 || (err.status === 404 && err.code === 'Session not found'));
}

export function errorSentence(err: unknown): string {
  if (!(err instanceof ApiError)) {
    // fetch reports every lost connection as a TypeError, in the browser's own words.
    if (err instanceof TypeError) return NO_CONNECTION;
    if (err instanceof AuthBlockedError)
      return SENTENCES[err.errorCode] ?? (NO_ACCESS_KINDS.has(err.kind) ? NO_ACCESS : SIGN_IN_ENDED);
    if (isSignInError(err)) return SIGN_IN_ENDED;
    // The words of any other error are for developers.
    return 'Something went wrong. Try again.';
  }
  if (isTooLong(err)) return TOO_LONG;
  if (isChatEnded(err)) return CHAT_ENDED;
  const sentence = serverSentence(err);
  if (sentence) return withLocalTimes(sentence);
  return SENTENCES[err.code] ?? (err.status >= 500 ? CANNOT_ANSWER : 'Breeze refused this. Contact your IT provider.');
}
