import { useCallback, useSyncExternalStore } from 'react';

/** Full screen of the program's window, for a host whose page cannot have its own. */
export interface WindowFullscreen {
  /** The real state of the window, also when the window manager changed it. */
  isFullscreen(): Promise<boolean>;
  setFullscreen(on: boolean): Promise<void>;
  /**
   * Calls `handler` whenever the state may have changed. Never throws.
   * Returns the unsubscribe, which is safe to call before the subscription is up.
   */
  onChange(handler: () => void): () => void;
}

/** The one place that knows about full screen (#15168). */
export interface Fullscreen {
  readonly form: 'page' | 'window';
  active(): boolean;
  /** Rejects when it could not; the caller logs it. */
  toggle(): Promise<void>;
  /** Calls `changed` after `active()` changed. Returns the unsubscribe. */
  subscribe(changed: () => void): () => void;
  /** The viewer goes away: leaves no window in full screen without a way out. */
  leave(): void;
}

/** The page's own full screen. The browser shows how to leave it, and Esc does. */
const pageFullscreen: Fullscreen = {
  form: 'page',
  active: () => !!document.fullscreenElement,
  // Not async: the browser wants the request within the click or key press.
  toggle: () => (document.fullscreenElement
    ? document.exitFullscreen()
    : document.documentElement.requestFullscreen()),
  subscribe(changed) {
    document.addEventListener('fullscreenchange', changed);
    return () => document.removeEventListener('fullscreenchange', changed);
  },
  leave() {},
};

function createWindowFullscreen(win: WindowFullscreen): Fullscreen {
  let on = false;
  let lastRead = 0;
  let stop: (() => void) | undefined;
  const subscribers = new Set<() => void>();

  const read = async () => {
    const thisRead = ++lastRead;
    let now: boolean;
    try {
      now = await win.isFullscreen();
    } catch (err) {
      console.warn('Could not read whether the window is in full screen:', err);
      return;
    }
    if (thisRead !== lastRead || now === on) return;
    on = now;
    for (const changed of [...subscribers]) changed();
  };

  return {
    form: 'window',
    active: () => on,
    async toggle() {
      await win.setFullscreen(!(await win.isFullscreen()));
    },
    subscribe(changed) {
      subscribers.add(changed);
      if (!stop) {
        stop = win.onChange(() => { void read(); });
        void read(); // the window may already be in full screen
      }
      return () => {
        subscribers.delete(changed);
        if (subscribers.size > 0) return;
        stop?.();
        stop = undefined;
      };
    },
    // Always: a change that was asked for may not have been reported yet.
    leave() {
      win.setFullscreen(false).catch((err) => console.warn('Could not take the window out of full screen:', err));
    },
  };
}

/** Full screen of the window when the host gives it, else of the page. */
export function createFullscreen(win: WindowFullscreen | undefined): Fullscreen {
  return win ? createWindowFullscreen(win) : pageFullscreen;
}

/** Whether full screen is on, kept up to date. */
export function useFullscreen(fullscreen: Fullscreen): boolean {
  return useSyncExternalStore(
    useCallback((changed) => fullscreen.subscribe(changed), [fullscreen]),
    fullscreen.active,
  );
}
