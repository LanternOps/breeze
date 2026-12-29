import { useEffect, useState } from 'react';
import AuthOverlay from './AuthOverlay';
import { navigateTo } from '../../lib/navigation';
import { useAuthStore } from '../../stores/auth';
import { waitForPartnerPreviews } from '../../stores/featuresStore';

const hasSignInHandoff = () =>
  window.location.hash.startsWith('#ssoCode=') || new URLSearchParams(window.location.search).get('cf-access-login') === 'success';

/**
 * #13663: an SSO or Cloudflare Access sign-in aimed at a partner's preview page lands on the
 * "page not found" page when this browser has no preview hint yet. Complete the handoff, let the
 * previews read write the hint, then reopen the requested page.
 */
export default function NotFoundSignIn() {
  const [handoff, setHandoff] = useState(false);
  useEffect(() => setHandoff(hasSignInHandoff()), []);
  const signedIn = useAuthStore((s) => s.isAuthenticated && !!s.tokens?.accessToken);

  useEffect(() => {
    if (!handoff || !signedIn) return;
    void waitForPartnerPreviews().then(() => {
      // AuthOverlay leaves the Cloudflare Access param in place for a live session; drop it so the reopen cannot repeat.
      const url = new URL(window.location.href);
      if (url.searchParams.has('cf-access-login')) url.searchParams.delete('cf-access-login');
      return navigateTo(url.pathname + url.search, { replace: true });
    });
  }, [handoff, signedIn]);

  return handoff ? <AuthOverlay /> : null;
}
