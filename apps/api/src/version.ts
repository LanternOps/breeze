export const API_VERSION = process.env.APP_VERSION || '0.2.0';

if (!process.env.APP_VERSION) {
  console.warn('[version] APP_VERSION not set, using fallback:', API_VERSION);
}

/**
 * Build stamp baked from the BUILD_STAMP build-arg (see the web's
 * PUBLIC_BUILD_STAMP): `DT-YYYYMMDDHHMM-<short sha>` (UTC build time + the
 * commit the image was built from). Empty when unset or malformed.
 */
export const BUILD_STAMP = (() => {
  const stamp = process.env.BUILD_STAMP || '';
  return /^DT-\d{12}-[0-9a-f]{7,40}$/.test(stamp) ? stamp : '';
})();
