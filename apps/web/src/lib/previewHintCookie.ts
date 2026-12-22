// The preview hint cookie (#13604). After the features store reads the signed-in partner's
// preview features (GET /config/preview-features), the web app lists the partner-granted keys in
// this cookie so the Astro server, which sees no access token on a page request, can serve a
// preview page's shell instead of the 404 page.
//
// A hint, not an authority: the page's island (FeatureGate) and every API call still decide
// against the server, so a hand-edited value shows the "page not found" panel and no data.
// It lists only keys granted to the partner, never the server-wide ones (the web server reads
// those from its own environment). On `/`, SameSite=Lax, Secure on https. It lives 30 days so a
// direct link still works in a browser restored with its sign-in; it is rewritten on every read,
// and cleared on every reset of the signed-in identity (sign-out, sign-in, user change) and by a
// read that answers no grants.
//
// No browser globals at import: lib/featureMaturity.server.ts imports the parser.
import {
  HIDDEN_FEATURE_KEYS,
  PARTNER_PREVIEWABLE_FEATURE_KEYS,
  isHiddenFeatureKey,
  type HiddenFeatureKey,
} from '@breeze/shared';

export const PREVIEW_HINT_COOKIE = 'breeze_preview_hint';

/** 30 days. Longer than a sign-in normally lasts; every reset and every read replaces it. */
export const PREVIEW_HINT_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;

/** Longer than any honest value (every key, joined); anything longer is ignored. */
const MAX_HINT_LENGTH = 1024;

/** Shared attributes. Secure only on https: an http document (a local stack) would never store a Secure cookie. */
function cookieAttributes(maxAgeSeconds: number): string {
  const secure = typeof location !== 'undefined' && location.protocol === 'https:' ? '; Secure' : '';
  return `Path=/; Max-Age=${maxAgeSeconds}; SameSite=Lax${secure}`;
}

/** Hidden and in this build's previewable list. Reads the list binding at call time. */
function isPreviewable(key: unknown): key is HiddenFeatureKey {
  return isHiddenFeatureKey(key) && PARTNER_PREVIEWABLE_FEATURE_KEYS.includes(key);
}

/** Partner-previewable keys, deduped, in registry order. */
function previewableKeys(keys: Iterable<unknown>): HiddenFeatureKey[] {
  const on = new Set<unknown>(keys);
  return HIDDEN_FEATURE_KEYS.filter((key) => on.has(key) && isPreviewable(key));
}

/** The partner-previewable keys a hint lists, deduped, in registry order. Anything else is ignored. */
export function parsePreviewHint(raw: string | undefined): HiddenFeatureKey[] {
  if (!raw || raw.length > MAX_HINT_LENGTH) return [];
  return previewableKeys(raw.split(/[^a-z0-9_]+/));
}

/** Write the partner-granted keys as the hint. Keys that are not partner-previewable are dropped; [] clears it. */
export function writePreviewHintCookie(keys: readonly HiddenFeatureKey[]): void {
  const listed = previewableKeys(keys);
  if (listed.length === 0) {
    clearPreviewHintCookie();
    return;
  }
  if (typeof document === 'undefined') return;
  try {
    document.cookie = `${PREVIEW_HINT_COOKIE}=${listed.join('.')}; ${cookieAttributes(PREVIEW_HINT_MAX_AGE_SECONDS)}`;
  } catch {
    // A failed write only costs the page shell; the island still decides.
  }
}

export function clearPreviewHintCookie(): void {
  if (typeof document === 'undefined') return;
  try {
    document.cookie = `${PREVIEW_HINT_COOKIE}=; ${cookieAttributes(0)}`;
  } catch {
    // Nothing to do: a stale hint opens only the page shell.
  }
}
