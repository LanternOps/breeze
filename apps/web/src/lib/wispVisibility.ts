import { useEffect, useState } from 'react';
import { fetchWithAuth } from '../stores/auth';
import { useJwtClaims } from './authScope';

/**
 * `loading` until GET /orgs/partners/me answers. `off` = the server answered
 * and Wisp is not on; `error` = no usable answer (non-OK, network, bad body).
 */
export type WispServerState = 'loading' | 'on' | 'off' | 'error';

/**
 * Whether the server has Wisp on (`wispEnabled` on GET /orgs/partners/me),
 * tri-state for callers that must not act before the answer (the /wisp home
 * falls back to the chat page only on a real `off`, never on `error`). A
 * missing field on a good answer is `off`.
 *
 * Wisp is partner-scope only: the /wisp routes and /orgs/partners/me both
 * refuse an organization or a system token. Such a token reads `off` from its
 * own scope and asks nothing (#13578), so its pages say Wisp is not available
 * instead of making a request that always answers 403. Until the access token
 * has landed the scope is unknown, so the state stays `loading` and nothing is
 * asked; an undecodable token asks and lets the server decide.
 *
 * `enabled: false` asks nothing and reads as `off` — for callers that already
 * know Wisp cannot apply. Flipping back to true starts at `loading`.
 */
export function useWispServerState(opts: { enabled?: boolean } = {}): WispServerState {
  const enabled = opts.enabled ?? true;
  const jwt = useJwtClaims();
  const scope = jwt.status === 'resolved' ? jwt.claims.scope : undefined;
  const notPartnerScope = scope === 'organization' || scope === 'system';
  const ask = enabled && jwt.status === 'resolved' && !notPartnerScope;
  const [state, setState] = useState<WispServerState>('loading');
  useEffect(() => {
    if (!ask) {
      setState('loading');
      return;
    }
    let live = true;
    try {
      void Promise.resolve(fetchWithAuth('/orgs/partners/me'))
        .then(async (response) => {
          if (!response?.ok) throw new Error(`/orgs/partners/me failed: ${response?.status ?? 'no response'}`);
          const data = (await response.json()) as { wispEnabled?: unknown } | null;
          if (live) setState(data?.wispEnabled === true ? 'on' : 'off');
        })
        .catch((err: unknown) => {
          console.warn('[wispVisibility] reading wispEnabled failed', err);
          if (live) setState('error');
        });
    } catch (err) {
      console.warn('[wispVisibility] reading wispEnabled failed', err);
      if (live) setState('error');
    }
    return () => {
      live = false;
    };
  }, [ask]);
  if (!enabled || notPartnerScope) return 'off';
  return ask ? state : 'loading';
}

/**
 * Whether the server has Wisp on, for nav surfaces other than the Sidebar
 * (which reads the same response itself). `loading` and `error` read as off:
 * an affordance stays hidden rather than offering what may 404.
 */
export function useWispEnabled(opts: { enabled?: boolean } = {}): boolean {
  return useWispServerState(opts) === 'on';
}
