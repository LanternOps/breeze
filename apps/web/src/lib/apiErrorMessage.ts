import { extractApiError } from './apiError';
import { i18n } from './i18n';

/**
 * What an answer that refuses says, in the language of the user: the
 * translation of its `code` when there is one, else the server's own text.
 */
export function apiErrorMessage(body: unknown, fallback: string): string {
  const code = body && typeof body === 'object' ? (body as Record<string, unknown>).code : undefined;
  if (typeof code === 'string' && code !== '' && i18n.exists(`errors:${code}`)) {
    return i18n.t(/* i18n-dynamic */ `errors:${code}`);
  }
  return extractApiError(body, fallback);
}
