/**
 * What the chat says when Breeze refuses something. Breeze sends either a whole
 * sentence or a code, sometimes both; the person only ever sees a sentence.
 */
import { ApiError } from '../api/client';

const CANNOT_ANSWER = 'The assistant cannot answer right now. Try again in a few minutes.';

const SENTENCES: Record<string, string> = {
  budget_exceeded:
    "Your organization's AI budget for this period has been reached. Contact your IT provider.",
  rate_limited: 'You are sending messages too quickly. Wait a moment and try again.',
  no_session: 'Not signed in. Reload the task pane.',
  unauthorized: 'Your sign-in has expired. Reload the task pane.',
  dlp_blocked: "Your message was blocked by your organization's data protection policy.",
  disabled: 'AI for Office is turned off for your organization. Contact your IT provider.',
  user_not_permitted: 'Your organization has not given you access to AI for Office. Contact your IT provider.',
  ai_unavailable: CANNOT_ANSWER,
  ai_budget_lock_timeout: 'Breeze is busy. Try again in a moment.',
  unsupported_host: 'The assistant is not available in this Office program.',
};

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

/** The server's own sentence, when the error carries one: beside its code, or in its place. */
function serverSentence(err: ApiError): string | null {
  const { sentence } = err as { sentence?: unknown };
  if (typeof sentence === 'string' && sentence.trim()) return sentence.trim();
  return /\s/.test(err.code.trim()) ? err.code.trim() : null;
}

/** Whether the error names its reason only by a code, with no sentence from the server. */
export function isBareCode(err: unknown, code: string): boolean {
  return err instanceof ApiError && err.code === code && serverSentence(err) === null;
}

export function errorSentence(err: unknown): string {
  if (!(err instanceof ApiError)) {
    // fetch reports every lost connection as a TypeError, in the browser's own words.
    if (err instanceof TypeError) return NO_CONNECTION;
    return err instanceof Error && err.message ? err.message : 'Something went wrong. Try again.';
  }
  const sentence = serverSentence(err);
  if (sentence) return withLocalTimes(sentence);
  return SENTENCES[err.code] ?? (err.status >= 500 ? CANNOT_ANSWER : 'Breeze refused this. Contact your IT provider.');
}
