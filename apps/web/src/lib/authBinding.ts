// The browser auth binding (`breeze_auth_binding`, an HttpOnly cookie) that the
// API's auth issuer routes (/auth/login, /auth/accept-invite,
// /auth/verify-email, ...) require before they mint a session. A browser
// without one gets a 428 `auth_binding_rotation_required` carrying a fresh
// binding, and `fetchAuthIssuerWithBindingRetry` (stores/auth.ts) re-sends the
// request once. That works, but the API's per-route limiters count both
// requests, so a normal first sign-in from a fresh browser cost two login
// slots (#13084).
//
// POST /auth/browser-binding/bootstrap installs (or validates and re-issues) a
// binding without granting any account authority. The SSO and Cloudflare
// Access redirects call it before they navigate; the sign-in, invite-acceptance
// and email-verification forms call it before their first issuer POST, so that
// POST is answered on the first try.
//
// Import-free on purpose (like lib/entitlementsCache.ts): stores/auth.ts and
// components/auth/LoginPage.tsx both import it, and auth.ts resets it from its
// logout path.

export const AUTH_BINDING_BOOTSTRAP_PATH = '/auth/browser-binding/bootstrap';

/**
 * How long a form waits for the bootstrap before it posts anyway. The 428 retry
 * stays as the fallback, so a slow bootstrap only costs what it cost before.
 */
export const AUTH_BINDING_BOOTSTRAP_TIMEOUT_MS = 3000;

export class AuthBindingBootstrapError extends Error {
  /** The API's HTTP status (403 origin refused, 409 logout pending, 429, ...). */
  readonly status: number;

  constructor(status: number) {
    // The message is shown as-is on the SSO path; the status is for logs.
    super('Authentication bootstrap failed');
    this.name = 'AuthBindingBootstrapError';
    this.status = status;
  }
}

export interface BootstrapBrowserAuthBindingOptions {
  signal?: AbortSignal;
  /**
   * Send no Referer. Set by the issuer forms: the invite and email-verification
   * pages carry their token in the URL. The SSO and Cloudflare Access redirects
   * leave it unset so their request stays exactly as it was before #13084: they
   * stop on a failed bootstrap, so a header-level change there is a sign-in
   * risk.
   */
  noReferrer?: boolean;
}

/**
 * Install or validate the browser auth binding. Throws an
 * AuthBindingBootstrapError when the API refuses (non-2xx), or the fetch error
 * when the request fails. `url` is the caller's absolute bootstrap URL:
 * the binding cookie is host-only, so it must be resolved the same way as the
 * requests that rely on it.
 */
export async function bootstrapBrowserAuthBinding(
  url: string,
  { signal, noReferrer = false }: BootstrapBrowserAuthBindingOptions = {},
): Promise<void> {
  const request: RequestInit = {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
  };
  if (noReferrer) request.referrerPolicy = 'no-referrer';
  if (signal) request.signal = signal;
  const response = await fetch(url, request);
  if (!response.ok) throw new AuthBindingBootstrapError(response.status);
}

// One attempt per page load (and per sign-out on the same document, see
// resetBrowserAuthBindingBootstrap). Holds the attempt whether it succeeded or
// not: a failed bootstrap is not repeated on every submit, the 428 retry covers
// it.
let attempt: Promise<void> | null = null;

/**
 * Make sure this page has tried to set up a binding before its first issuer
 * POST. Never rejects and never waits longer than `timeoutMs`: a failed or slow
 * bootstrap must not block sign-in.
 */
export function ensureBrowserAuthBinding(
  url: string,
  timeoutMs: number = AUTH_BINDING_BOOTSTRAP_TIMEOUT_MS,
): Promise<void> {
  if (attempt) return attempt;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<void>((resolve) => {
    timer = setTimeout(() => {
      controller.abort();
      console.warn('[auth] Browser binding bootstrap timed out; the sign-in request will set it up instead');
      resolve();
    }, timeoutMs);
  });
  const settled = bootstrapBrowserAuthBinding(url, { signal: controller.signal, noReferrer: true }).catch((err) => {
    if (controller.signal.aborted) return;
    console.warn('[auth] Browser binding bootstrap failed; the sign-in request will set it up instead', err);
  });
  attempt = Promise.race([settled, timedOut]).finally(() => clearTimeout(timer));
  return attempt;
}

/**
 * Forget this page's bootstrap attempt. Called on sign-out: the web app signs
 * out without a page load, and sign-out may replace the binding this page set up.
 */
export function resetBrowserAuthBindingBootstrap(): void {
  attempt = null;
}
