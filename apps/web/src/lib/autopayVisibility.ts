import { useEffect } from 'react';
import { create } from 'zustand';
import { fetchWithAuth, useAuthStore } from '../stores/auth';
import { getJwtClaims } from './authScope';
import { usePermissions } from './permissions';

// One answer per page: the sidebar asks, the header search only reads it.
const useAutopayAnswer = create<{ enabled: boolean }>(() => ({ enabled: false }));
const setEnabled = (enabled: boolean) => useAutopayAnswer.setState({ enabled });

/** The answer `useAutopayEnabled` got elsewhere on the page; asks nothing itself. False until known. */
export const useKnownAutopayEnabled = (): boolean => useAutopayAnswer((s) => s.enabled);

/**
 * Whether the partner's autopay kill switch is on, for the nav items it unlocks.
 * Those items (Billing → Autopay) are partner-scope and need `billing:manage`,
 * and the payment settings read needs a billing grant under partner scope, so
 * the hook only asks a session that can use the answer; every other session
 * gets `false` without a request (and without a 403 on every page load).
 * The scope is read when the effect runs and re-read when the token changes.
 */
export function useAutopayEnabled(): boolean {
  const enabled = useKnownAutopayEnabled();
  const { can } = usePermissions();
  const canManageBilling = can('billing', 'manage');
  const accessToken = useAuthStore((s) => s.tokens?.accessToken ?? null);
  useEffect(() => {
    if (!canManageBilling || getJwtClaims().scope !== 'partner') { setEnabled(false); return; }
    let live = true;
    void fetchWithAuth('/partner/billing/payment-settings').then(async response => {
      const data = response.ok ? await response.json() : null;
      if (live) setEnabled(data?.autopayEnabled === true);
    }).catch(() => { if (live) setEnabled(false); });
    return () => { live = false; };
  }, [canManageBilling, accessToken]);
  return enabled;
}
