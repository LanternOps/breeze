import { extractApiError } from './apiError';
import { HttpError } from './httpError';
import { i18n } from './i18n';
import { friendlyFetchError } from './utils';

/** What the API answers for a fault it did not expect. It says nothing to a person. */
const FAULT_TEXT = /^internal server error$/i;

/** The server's own text, when it is meant for a person. */
export function textForPeople(text: string | undefined): string | undefined {
  return text && !FAULT_TEXT.test(text.trim()) ? text : undefined;
}

/** What to say about a refused or failed answer: the server's text, else a sentence of ours. Never the bare status. */
export function failedAnswerText(status: number, body?: unknown): string {
  const own = textForPeople(extractApiError(body, ''));
  if (own) return own;
  const known = status === 401 || status === 403 || status === 429 || status >= 500;
  return known ? friendlyFetchError(new HttpError(status)) : i18n.t('common:loadErrors.unexpected');
}

/** What to say about a 2xx that is not JSON, or not of the shape it should have. */
export function unreadableAnswerText(): string {
  return i18n.t('common:loadErrors.invalidResponse');
}
