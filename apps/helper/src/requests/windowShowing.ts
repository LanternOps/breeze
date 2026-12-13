/*
 * Is the Assist window showing to the person right now? (#13240 W05)
 *
 * A request is marked read only while its thread is on screen. The page's
 * own `visibilityState` is not enough everywhere: a window hidden to the tray
 * can keep reporting `visible`. So the native window is asked as well, at the
 * moment of acknowledging: visible and not minimized. Both getters are in
 * `core:window:default`, which the main window's capability already grants.
 *
 * Outside Tauri (dev and tests) the page's own state is the only signal.
 * A failed native check reads as "not showing": nothing is acknowledged that
 * the person may not have seen.
 */

const inTauri = () => typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

export async function windowShowing(): Promise<boolean> {
  if (!inTauri()) return true;
  try {
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    const win = getCurrentWindow();
    const [visible, minimized] = await Promise.all([win.isVisible(), win.isMinimized()]);
    return visible && !minimized;
  } catch {
    console.warn('[assist] requests: the window state could not be read');
    return false;
  }
}

/**
 * Is the Assist window in front of the person: showing and holding the
 * keyboard focus? An unread update marks the open thread read only then; a
 * thread the person has not brought forward is marked read when they do
 * (`onWindowShown` below). Outside Tauri the window counts as in front.
 * A failed native check reads as "not in front".
 */
export async function windowFocused(): Promise<boolean> {
  if (!inTauri()) return true;
  try {
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    return await getCurrentWindow().isFocused();
  } catch {
    console.warn('[assist] requests: the window focus could not be read');
    return false;
  }
}

/**
 * Calls `cb` when the native window gains focus (a tray click shows and
 * focuses it; a restore from minimized focuses it), so the on-screen check
 * runs again. Focus only triggers the check; it is never the condition.
 * Returns the stop function.
 */
export function onWindowShown(cb: () => void): () => void {
  if (!inTauri()) return () => {};
  let stop: (() => void) | null = null;
  let live = true;
  void import('@tauri-apps/api/window')
    .then(({ getCurrentWindow }) => getCurrentWindow().onFocusChanged(({ payload }) => payload && cb()))
    .then((unlisten) => (live ? (stop = unlisten) : unlisten()))
    .catch(() => console.warn('[assist] requests: window focus events are unavailable'));
  return () => {
    live = false;
    stop?.();
  };
}
