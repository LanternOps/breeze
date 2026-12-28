// Server side of the feature maturity registry for the web app (Astro frontmatter and
// middleware only; never import it from a React island).
//
// The web server reads BREEZE_PREVIEW_FEATURES from its own runtime environment, parsed by the
// same shared parser the API uses, so a hidden feature's page can answer exactly like an unknown
// URL (status, page and title) before any HTML is sent. Read at call time: never through
// import.meta.env, which Vite would inline at build time into a prebuilt image.
//
// Unset or empty: every hidden feature is hidden (fail closed), even when the API previews it.
// Compose passes the variable to the web service next to the API's.
import { PREVIEW_FEATURES_ENV, isFeatureAvailable, parsePreviewFeatures, type FeatureKey } from '@breeze/shared';
import { PREVIEW_HINT_COOKIE, parsePreviewHint } from './previewHintCookie';

/** GA and beta: true. Hidden: true only when this web server's BREEZE_PREVIEW_FEATURES lists it. */
export function isFeatureVisibleOnServer(key: FeatureKey): boolean {
  return isFeatureAvailable(key, parsePreviewFeatures(process.env[PREVIEW_FEATURES_ENV]).keys);
}

/** The part of `Astro.cookies` this module reads. */
interface PageCookies {
  get(name: string): { value: string } | undefined;
}

/**
 * For the page of a partner-previewable feature: true when this web server previews the key, or
 * when the preview hint cookie lists it (lib/previewHintCookie). The hint only lets the page shell
 * render; the island's FeatureGate and the API still decide, so a hand-edited hint shows the
 * "page not found" panel and no data. A key that is not partner-previewable ignores the hint.
 */
export function isFeatureVisibleForPage(key: FeatureKey, cookies: PageCookies): boolean {
  if (isFeatureVisibleOnServer(key)) return true;
  return (parsePreviewHint(cookies.get(PREVIEW_HINT_COOKIE)?.value) as readonly string[]).includes(key);
}
