import { extractApiError } from './apiError';
import { i18n } from './i18n';
import { isUserFacingSentence } from './userFacingSentence';

/**
 * What an answer that refuses says, in the language of the user: the
 * translation of its `code` when there is one, else the server's own text.
 *
 * CONFLICT is one code for many unrelated refusals: its translation cannot say
 * which one, so a server text written for people is shown instead.
 */
export function apiErrorMessage(body: unknown, fallback: string): string {
  const code = body && typeof body === 'object' ? (body as Record<string, unknown>).code : undefined;
  const text = extractApiError(body, fallback);
  if (code === 'CONFLICT' && text !== fallback && isUserFacingSentence(text)) return text;
  if (typeof code === 'string' && code !== '' && i18n.exists(`errors:${code}`)) {
    return i18n.t(/* i18n-dynamic */ `errors:${code}`);
  }
  return text;
}
