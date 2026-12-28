import { useEffect, useState } from 'react';
import { fetchWithAuth } from '../stores/auth';
import { preAssignmentPath } from './preAssignmentPath';
import { registerLogoutHook } from '../stores/logoutHooks';

/**
 * The caller's holding-area rights (#8318 §9, `GET /pre-assignment/access`).
 * `canTriage`: full partner admin, or a technician limited to selected orgs
 * while the partner's technician-triage switch is on. UX only: every
 * pre-assignment route re-checks.
 */
export interface HoldingAreaAccess {
  fullAdmin: boolean;
  technicianAccess: boolean;
  canTriage: boolean;
}

// One answer per partner for the page's lifetime: it survives soft
// navigations, is dropped when the switch changes (below) and at sign-out, so
// the next user never sees the last one's menu entry. The server re-checks
// every route, so a stale answer only shows or hides a menu entry.
const cache = new Map<string, Promise<HoldingAreaAccess | null>>();

function cacheKey(partnerId: string | null): string {
  return partnerId ?? '';
}

/** Null when the read fails or is refused: the caller treats it as no access. */
export function fetchHoldingAreaAccess(partnerId: string | null = null): Promise<HoldingAreaAccess | null> {
  const key = cacheKey(partnerId);
  const hit = cache.get(key);
  if (hit) return hit;
  const pending = fetchWithAuth(preAssignmentPath('/pre-assignment/access', partnerId))
    .then(async (response) => {
      if (!response.ok) return null;
      const body = await response.json().catch(() => null) as Partial<HoldingAreaAccess> | null;
      if (!body) return null;
      return {
        fullAdmin: body.fullAdmin === true,
        technicianAccess: body.technicianAccess === true,
        canTriage: body.canTriage === true,
      };
    })
    .catch(() => null);
  // A failed read is not kept: the next mount asks again.
  pending.then((value) => { if (value === null) cache.delete(key); });
  cache.set(key, pending);
  return pending;
}

/** Drop the cached answer, after the switch changes or on sign-out. */
export function invalidateHoldingAreaAccess(): void {
  cache.clear();
}

registerLogoutHook(invalidateHoldingAreaAccess);

/**
 * Whether a technician may open the holding area, for the nav entry. Asks
 * only when `enabled` (a partner-scope user who is not a full partner admin,
 * with `devices:write`, while the platform flag is on). `undefined` until the
 * answer arrives, which the nav reads as hidden.
 */
export function useHoldingAreaTriage(enabled: boolean): boolean | undefined {
  const [canTriage, setCanTriage] = useState<boolean | undefined>(undefined);
  useEffect(() => {
    if (!enabled) {
      setCanTriage(undefined);
      return;
    }
    let cancelled = false;
    void fetchHoldingAreaAccess().then((access) => {
      if (!cancelled) setCanTriage(access?.canTriage === true && access.fullAdmin === false);
    });
    return () => { cancelled = true; };
  }, [enabled]);
  return enabled ? canTriage : undefined;
}
