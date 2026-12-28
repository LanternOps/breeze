import { describe, expect, it, vi } from 'vitest';
import { createBannerAnnouncer, wireRevalidatorLifecycle } from './sessionLifecycle';
import type { RevalidationState } from './sessionRevalidation';

// #13507: the reconnect banner follows reality. These are the RootNavigator
// entry points, kept free of React Native so they run under vitest.
function fakes() {
  const revalidator = { onAppActive: vi.fn(), noteRefreshed: vi.fn() };
  let appStateHandler: ((s: string) => void) | null = null;
  const removeAppState = vi.fn();
  const addAppStateListener = vi.fn((handler: (s: string) => void) => {
    appStateHandler = handler;
    return { remove: removeAppState };
  });
  let refreshedHandler: (() => void) | null = null;
  const unsubscribeRefreshed = vi.fn();
  const subscribeRefreshed = vi.fn((handler: () => void) => {
    refreshedHandler = handler;
    return unsubscribeRefreshed;
  });
  return {
    revalidator, addAppStateListener, subscribeRefreshed, removeAppState, unsubscribeRefreshed,
    appState: (s: string) => appStateHandler?.(s),
    refreshed: () => refreshedHandler?.(),
  };
}

describe('wireRevalidatorLifecycle', () => {
  it('the app becoming active asks the revalidator to try again; other states do not', () => {
    const f = fakes();
    wireRevalidatorLifecycle(f);
    f.appState('background');
    f.appState('inactive');
    expect(f.revalidator.onAppActive).not.toHaveBeenCalled();
    f.appState('active');
    expect(f.revalidator.onAppActive).toHaveBeenCalledTimes(1);
  });

  it('any refreshed token tells the revalidator the session is alive', () => {
    const f = fakes();
    wireRevalidatorLifecycle(f);
    f.refreshed();
    expect(f.revalidator.noteRefreshed).toHaveBeenCalledTimes(1);
  });

  it('cleanup removes both listeners', () => {
    const f = fakes();
    const cleanup = wireRevalidatorLifecycle(f);
    cleanup();
    expect(f.removeAppState).toHaveBeenCalledTimes(1);
    expect(f.unsubscribeRefreshed).toHaveBeenCalledTimes(1);
  });
});

describe('createBannerAnnouncer', () => {
  const retrying = (attempt: number): RevalidationState => ({ status: 'retrying', attempt, nextAttemptAt: attempt * 1000 });

  it('announces once when the banner first appears, not on every retry', () => {
    const announce = vi.fn();
    const onState = createBannerAnnouncer(announce, 'Reconnecting');
    onState({ status: 'checking' });
    expect(announce).not.toHaveBeenCalled();
    onState(retrying(1));
    onState(retrying(2));
    onState({ status: 'checking' });
    onState(retrying(3));
    onState({ status: 'paused' });
    expect(announce).toHaveBeenCalledTimes(1);
    expect(announce).toHaveBeenCalledWith('Reconnecting');
  });

  it('announces again if the banner comes back after it cleared', () => {
    const announce = vi.fn();
    const onState = createBannerAnnouncer(announce, 'Reconnecting');
    onState(retrying(1));
    onState({ status: 'ok' });
    onState(retrying(1));
    expect(announce).toHaveBeenCalledTimes(2);
  });
});
