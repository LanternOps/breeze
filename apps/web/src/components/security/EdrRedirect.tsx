import { useEffect } from 'react';
import { THREATS_PATH } from './threats/findingLinks';
import { threatsHrefFromOld } from './threats/oldThreatLinks';

const OLD_PATH = '/security/edr';

/**
 * The EDR page is part of the threat list (#15677), and each of its tabs is a
 * filter there. The tab is in the hash, which a server never sees, so the
 * browser moves on: once, and with `replace`, so that Back does not return here.
 *
 * This page navigates without a click, so it must start no token refresh (#9476,
 * see RedirectLayout.astro): nothing here may import `stores/auth` or anything
 * built on it (EdrRedirect.imports.test.ts).
 */
export default function EdrRedirect() {
  useEffect(() => {
    // A hash that is not read opens what the page without one does.
    window.location.replace(threatsHrefFromOld(OLD_PATH, window.location.hash) ?? threatsHrefFromOld(OLD_PATH, '') ?? THREATS_PATH);
  }, []);

  return null;
}
