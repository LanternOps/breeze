import { useEffect, useState } from 'react';
import type { SupportedLocale } from '@breeze/shared';
import { detectAccessLocale } from './accessCopy';

export interface FragmentState {
  /** False until the client effect has run (SSR and first hydration render), so markup matches the server. */
  ready: boolean;
  token: string | null;
  locale: SupportedLocale;
  /** Goes up with each link opened in this tab. The key of the view, so that nothing of the last link stays. */
  visit: number;
}

/**
 * Reads the access token from the URL fragment and IMMEDIATELY clears it (before any request), so it never
 * lingers in history, referrers or screenshots. The token lives only in component state, so a reload has none;
 * the link in the email still works then. Opened again in this tab it changes only the fragment, which does not
 * reload the page, so a later token is read the same way.
 */
export function useFragmentToken(): FragmentState {
  const [state, setState] = useState<FragmentState>({ ready: false, token: null, locale: 'en', visit: 0 });
  useEffect(() => {
    function takeToken() {
      const raw = window.location.hash.replace(/^#/, '');
      if (window.location.hash) {
        window.history.replaceState(null, '', window.location.pathname + window.location.search);
      }
      return raw || null;
    }
    setState({ ready: true, token: takeToken(), locale: detectAccessLocale(), visit: 1 });
    function onHashChange() {
      const token = takeToken();
      if (token) setState((s) => ({ ...s, token, visit: s.visit + 1 }));
    }
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);
  return state;
}
