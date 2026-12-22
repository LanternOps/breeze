// Whether the Hyper-V checkpoint backup method may be chosen for one
// organization (#13125 W07b). Asks the authenticated route per org because a
// canary rollout answers differently per org, which the public /config cannot
// express.
//
// Status is tri-state plus error so callers can tell "the server says no"
// from "we could not ask": only `available` shows the select; only
// `unavailable` may claim the method is turned off. Any error, non-2xx or
// malformed body is `error` (fail closed, logged). Successful answers are
// cached per org until sign-out; failures are not, so a transient error does
// not hide the field until reload.
import { useEffect, useState } from 'react';
import { fetchWithAuth } from '../stores/auth';
import { registerLogoutHook } from '../stores/logoutHooks';

export type HypervCheckpointStatus = 'loading' | 'available' | 'unavailable' | 'error';

const ROUTE = '/backup/hyperv/checkpoint-availability';
const PARTNER_KEY = '__partner__';

const cache = new Map<string, Promise<boolean>>();

export function resetHypervCheckpointAvailabilityCache(): void {
  cache.clear();
}

// Sign-out does not reload the page: the next user must not inherit answers.
registerLogoutHook(resetHypervCheckpointAvailabilityCache);

function load(orgId: string | null): Promise<boolean> {
  const key = orgId ?? PARTNER_KEY;
  const hit = cache.get(key);
  if (hit) return hit;
  const url = orgId ? `${ROUTE}?orgId=${encodeURIComponent(orgId)}` : ROUTE;
  const pending = (async () => {
    const res = await fetchWithAuth(url);
    if (!res.ok) throw new Error(`availability ${res.status}`);
    const body = (await res.json()) as { data?: { available?: unknown } };
    if (typeof body?.data?.available !== 'boolean') throw new Error('malformed availability');
    return body.data.available;
  })();
  cache.set(key, pending);
  pending.catch(() => {
    if (cache.get(key) === pending) cache.delete(key);
  });
  return pending;
}

export function useHypervCheckpointAvailability(orgId: string | null): HypervCheckpointStatus {
  const [state, setState] = useState<{ orgId: string | null; status: HypervCheckpointStatus } | null>(null);

  useEffect(() => {
    let cancelled = false;
    load(orgId).then(
      (available) => {
        if (!cancelled) setState({ orgId, status: available ? 'available' : 'unavailable' });
      },
      (err) => {
        console.error('[hyperv] checkpoint availability check failed', err);
        if (!cancelled) setState({ orgId, status: 'error' });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [orgId]);

  return state !== null && state.orgId === orgId ? state.status : 'loading';
}
