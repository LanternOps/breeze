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

/** GA and beta: true. Hidden: true only when this web server's BREEZE_PREVIEW_FEATURES lists it. */
export function isFeatureVisibleOnServer(key: FeatureKey): boolean {
  return isFeatureAvailable(key, parsePreviewFeatures(process.env[PREVIEW_FEATURES_ENV]).keys);
}
