import { i18n } from './i18n';

/**
 * Reads an HTTP status off a thrown error, whether it's a `Response` (the
 * contract used by `fetchAll*` helpers, which `throw resp` on non-OK) or an
 * app error object that carries a numeric `.status` (e.g. `ActionError` from
 * `runAction`). Returns `undefined` when no status can be determined.
 */
function getErrorStatus(error: unknown): number | undefined {
  if (error instanceof Response) return error.status;
  if (
    typeof error === 'object' &&
    error !== null &&
    'status' in error &&
    typeof (error as { status: unknown }).status === 'number'
  ) {
    return (error as { status: number }).status;
  }
  return undefined;
}

/**
 * True when an error represents an HTTP 403 (permission denied). A 403 is a
 * permission denial, not a transient load failure or an expired session, so
 * callers should render the access-denied state (no misleading "session
 * expired / try again" UI). Robust to both `Response` and any app error object
 * carrying `status === 403`.
 */
export function isAccessDenied(error: unknown): boolean {
  return getErrorStatus(error) === 403;
}

/**
 * True for `AuthRefreshUnavailableError` (stores/auth): the session could not
 * be renewed because refresh gave no verdict, and the person is still signed
 * in (#13507). Matched by name so this module does not import the auth store.
 */
function isRefreshUnavailable(error: unknown): boolean {
  return error instanceof Error && error.name === 'AuthRefreshUnavailableError';
}

/**
 * Maps fetch errors to user-friendly messages in the page's language, based on error type.
 */
export function getErrorMessage(error: unknown): string {
  if (isRefreshUnavailable(error)) {
    return i18n.t('common:shared.loadFailure.reconnecting');
  }
  if (error instanceof TypeError && error.message.includes('fetch')) {
    return i18n.t('common:shared.loadFailure.connection');
  }
  const status = getErrorStatus(error);
  if (status !== undefined) {
    // 403 is a permission denial, not an expired session — keep them distinct
    // so we don't tell a validly-signed-in user to "sign in again."
    if (status === 403) return i18n.t('common:shared.accessDenied.message');
    if (status === 401) return i18n.t('common:shared.loadFailure.session');
    // A 429 clears on its own — a wait, not a failure (#11195).
    if (status === 429) return i18n.t('common:shared.loadFailure.wait');
    if (status >= 500) return i18n.t('common:shared.loadFailure.server');
  }
  const msg = error instanceof Error ? error.message : String(error);
  if (
    msg.includes('NetworkError') ||
    msg.includes('ERR_CONNECTION') ||
    msg.includes('Failed to fetch')
  ) {
    return i18n.t('common:shared.loadFailure.connection');
  }
  return i18n.t('common:shared.loadFailure.other');
}

/**
 * Extracts a short title from a fetch error for the error UI header.
 */
export function getErrorTitle(error: unknown): string {
  if (isRefreshUnavailable(error)) return i18n.t('common:shared.loadFailure.reconnectingTitle');
  if (error instanceof TypeError && error.message.includes('fetch')) {
    return i18n.t('common:shared.loadFailure.connectionTitle');
  }
  const status = getErrorStatus(error);
  if (status !== undefined) {
    if (status === 403) return i18n.t('common:shared.accessDenied.title');
    if (status === 401) return i18n.t('common:shared.loadFailure.sessionTitle');
    if (status === 429) return i18n.t('common:shared.loadFailure.waitTitle');
    if (status >= 500) return i18n.t('common:shared.loadFailure.serverTitle');
  }
  const msg = error instanceof Error ? error.message : String(error);
  if (
    msg.includes('NetworkError') ||
    msg.includes('ERR_CONNECTION') ||
    msg.includes('Failed to fetch')
  ) {
    return i18n.t('common:shared.loadFailure.connectionTitle');
  }
  return i18n.t('common:shared.loadFailure.otherTitle');
}
