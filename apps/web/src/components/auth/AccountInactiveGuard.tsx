import { useEffect } from 'react';
import { useAuthStore } from '../../stores/auth';
import { getPartnerMe } from '../../lib/api/sharedRead';

export default function AccountInactiveGuard() {
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const tokens = useAuthStore((s) => s.tokens);

  useEffect(() => {
    if (!isAuthenticated || !tokens?.accessToken) return;

    const path = window.location.pathname;
    if (path.startsWith('/account/') || path.startsWith('/login') || path.startsWith('/register')) {
      return;
    }

    let cancelled = false;

    getPartnerMe()
      .then(({ data }) => {
        const status = (data as { status?: string } | null)?.status;
        if (!cancelled && status && status !== 'active') {
          window.location.href = '/account/inactive';
        }
      })
      .catch(() => {
        // Best-effort check — server-side guard is the real enforcement.
      });

    return () => { cancelled = true; };
  }, [isAuthenticated, tokens?.accessToken]);

  return null;
}
