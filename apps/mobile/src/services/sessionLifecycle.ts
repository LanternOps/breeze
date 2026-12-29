import type { RevalidationState } from './sessionRevalidation';

/**
 * RootNavigator's wiring for the reconnect banner (#13507), free of React
 * Native so it can be tested on its own.
 */
export interface RevalidatorLifecycleDeps {
  revalidator: { onAppActive(): void; noteRefreshed(): void };
  /** `AppState.addEventListener('change', …)`. */
  addAppStateListener: (handler: (state: string) => void) => { remove(): void };
  /** `subscribeRefreshed` from tokenRefresh. */
  subscribeRefreshed: (handler: () => void) => () => void;
}

/**
 * The banner follows reality: the app returning to the foreground tries again
 * at once, and any refresh that mints a token clears it. Returns the cleanup.
 */
export function wireRevalidatorLifecycle(deps: RevalidatorLifecycleDeps): () => void {
  const appState = deps.addAppStateListener((state) => {
    if (state === 'active') deps.revalidator.onAppActive();
  });
  const unsubscribe = deps.subscribeRefreshed(() => deps.revalidator.noteRefreshed());
  return () => {
    appState.remove();
    unsubscribe();
  };
}

export function isReconnectBannerVisible(state: RevalidationState | null): boolean {
  return state?.status === 'retrying' || state?.status === 'paused';
}

/**
 * Screen readers hear the banner once when it appears, not on every retry.
 * A `checking` step between retries keeps the banner up, so it does not count
 * as the banner going away; `ok` and `stopped` do.
 */
export function createBannerAnnouncer(
  announce: (message: string) => void,
  message: string,
): (state: RevalidationState) => void {
  let shown = false;
  return (state) => {
    if (isReconnectBannerVisible(state)) {
      if (!shown) announce(message);
      shown = true;
    } else if (state.status !== 'checking') {
      shown = false;
    }
  };
}
