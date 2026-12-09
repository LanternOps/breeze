import { useEffect, useMemo, useState } from 'react';
import { fetchWithAuth, useAuthStore } from '../stores/auth';
import { getJwtClaims } from './authScope';
export function useAutopayEnabled(): boolean {
  const [enabled, setEnabled] = useState(false);
  // GET /partner/billing/payment-settings is partner-scope only. Ask only once
  // the token is known, and never for an organization or system token: they
  // are always refused, which logged a 403 on every page (#13578). The token
  // is the re-render trigger; getJwtClaims decodes it (same as the Sidebar).
  const accessToken = useAuthStore((s) => s.tokens?.accessToken ?? null);
  const shouldRead = useMemo(() => {
    if (accessToken === null) return false;
    const { scope } = getJwtClaims();
    return scope !== 'organization' && scope !== 'system';
  }, [accessToken]);
  useEffect(() => {
    if (!shouldRead) { setEnabled(false); return; }
    let live = true;
    void fetchWithAuth('/partner/billing/payment-settings').then(async response => {
      const data = response.ok ? await response.json() : null;
      if (live) setEnabled(data?.autopayEnabled === true);
    }).catch(() => { if (live) setEnabled(false); });
    return () => { live = false; };
  }, [shouldRead]);
  return enabled;
}
