// Whether the Hyper-V checkpoint backup method may be chosen for one
// organization (#13125 W07b). Asks the authenticated route per org because a
// canary rollout answers differently per org, which the public /config cannot
// express. Fails closed: any error, non-2xx or malformed body is `false`.
// Successful answers are cached per org for the page's life; failures are not,
// so a transient error does not hide the field until reload.
import { useEffect, useState } from 'react';
import { fetchWithAuth } from '../stores/auth';

const ROUTE = '/backup/hyperv/checkpoint-availability';
const PARTNER_KEY = '__partner__';

const cache = new Map<string, Promise<boolean>>();

export function resetHypervCheckpointAvailabilityCache(): void {
  cache.clear();
}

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

export function useHypervCheckpointAvailability(orgId: string | null): boolean {
  const [state, setState] = useState<{ orgId: string | null; available: boolean } | null>(null);

  useEffect(() => {
    let cancelled = false;
    load(orgId).then(
      (available) => {
        if (!cancelled) setState({ orgId, available });
      },
      () => {
        if (!cancelled) setState({ orgId, available: false });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [orgId]);

  return state !== null && state.orgId === orgId && state.available;
}
