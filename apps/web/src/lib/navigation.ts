import { getSafeNext } from './authNext';
import { seedRouterHistoryState } from './replaceUrl';
import { confirmLeave, letLeaveExpire } from './unsavedWork';

interface NavigateOptions {
  replace?: boolean;
}

/**
 * `'soft'` when Astro's view-transition router swapped the document in place
 * (`transition:persist` islands survived and the page is still alive);
 * `'hard'` when a full page load is happening instead — our own fallback, or
 * Astro's: `navigate()` RESOLVES rather than throws on its internal hard-load
 * paths (fetch failure, non-HTML response, missing view-transitions meta,
 * cross-origin), so "did not throw" is not evidence of a swap. The witness is
 * the `astro:after-swap` event. Outside a browser nothing navigates at all and
 * the result is `'hard'`. Callers that need to act AFTER a navigation (e.g.
 * show a toast from a persisted island) can only do so on the soft path.
 * `'stayed'` when the page holds unsaved work and the person chose to stay.
 */
export type NavigationMode = 'soft' | 'hard' | 'stayed';

const MICROSOFT_LOGIN_ORIGIN = 'https://login.microsoftonline.com';

/**
 * Performs the full-page hand-off to Microsoft's login service.
 *
 * `navigateTo` intentionally accepts only same-origin paths, so external
 * identity-provider redirects must use this narrower, origin-pinned helper.
 */
export function navigateToMicrosoftLogin(url: string): void {
  if (typeof window === 'undefined') return;

  let target: URL;
  try {
    target = new URL(url);
  } catch {
    throw new Error('Invalid Microsoft login URL');
  }
  if (
    target.origin !== MICROSOFT_LOGIN_ORIGIN
    || target.username
    || target.password
  ) {
    throw new Error('Invalid Microsoft login URL');
  }

  window.location.assign(target.toString());
}

/** True when `path` differs from the current URL only by its (non-identical) fragment. */
function isFragmentOnlyChange(path: string): boolean {
  try {
    const target = new URL(path, window.location.href);
    return (
      target.origin === window.location.origin
      && target.pathname === window.location.pathname
      && target.search === window.location.search
      && target.hash !== window.location.hash
    );
  } catch {
    return false;
  }
}

export async function navigateTo(path: string, options: NavigateOptions = {}): Promise<NavigationMode> {
  if (typeof window === 'undefined') {
    return 'hard';
  }

  // Guard against open-redirect: callers may pass server-supplied values
  // (e.g. notification/command `href`). Only allow same-origin relative paths;
  // anything else falls back to '/'.
  const safePath = getSafeNext(path, '/');

  // Same path + query, different fragment: the router's fragment-only shortcut
  // would `pushState` without firing `hashchange`, leaving every `useHashState`
  // subscriber on the old value (#12476; mechanism on shared/HashLink.tsx).
  // Assign the hash ourselves so a real `hashchange` fires. The page stays
  // alive, so this is the 'soft' outcome.
  const hashIndex = safePath.indexOf('#');
  if (hashIndex >= 0 && isFragmentOnlyChange(safePath)) {
    if (options.replace) {
      // Assigning location.hash always pushes; honour `replace` by rewriting the
      // entry and emitting the hashchange that replaceState does not.
      const oldURL = window.location.href;
      window.history.replaceState(window.history.state, '', safePath);
      window.dispatchEvent(new HashChangeEvent('hashchange', { oldURL, newURL: window.location.href }));
      return 'soft';
    }
    window.location.hash = safePath.slice(hashIndex + 1);
    try {
      // Hash assignment pushes null `history.state`; seed it for the router (#8331).
      seedRouterHistoryState();
    } catch {
      // Best-effort, as below.
    }
    return 'soft';
  }

  // Asked here, not in the router: it answers a refusal with a full page load,
  // and that raises the browser's own prompt as a second question.
  if (!confirmLeave({ hold: true })) return 'stayed';

  let swapped = false;
  const onSwap = () => { swapped = true; };
  document.addEventListener('astro:after-swap', onSwap, { once: true });
  try {
    // A hash assignment elsewhere may have left history.state null, which makes
    // the router throw on `history: 'replace'` (#8331).
    try {
      seedRouterHistoryState();
    } catch {
      // Best-effort: if history is unwritable the router's own navigate decides.
    }
    const { navigate } = await import('astro:transitions/client');
    await navigate(safePath, {
      history: options.replace ? 'replace' : 'auto'
    });
    return swapped ? 'soft' : 'hard';
  } catch {
    if (options.replace) {
      window.location.replace(safePath);
    } else {
      window.location.assign(safePath);
    }
    return 'hard';
  } finally {
    document.removeEventListener('astro:after-swap', onSwap);
    letLeaveExpire();
  }
}
