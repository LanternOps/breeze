// Baked at build time from the PUBLIC_APP_VERSION build-arg (driven by
// BREEZE_VERSION). When unset (local dev / an un-versioned build), fall back to
// the non-semver sentinel 'dev' so the sidebar footer renders a neutral label
// rather than a misleading fake-old '0.1.0' that the staleness check would flag
// red as "update available". Mirrors the API fallback (API_VERSION -> 'dev').
export const WEB_VERSION = import.meta.env.PUBLIC_APP_VERSION || 'dev';

/**
 * Build stamp baked from the PUBLIC_BUILD_STAMP build-arg:
 * `DT-YYYYMMDDHHMM-<short sha>` (UTC build time + the commit the image was
 * built from). Empty when unset or malformed — the footer then falls back to
 * the API's stamp from /system/version, and shows no line when neither is
 * baked, rather than inventing one.
 */
export const BUILD_STAMP = (() => {
  const stamp = import.meta.env.PUBLIC_BUILD_STAMP || '';
  return /^DT-\d{12}-[0-9a-f]{7,40}$/.test(stamp) ? stamp : '';
})();
