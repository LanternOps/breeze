import { useAuthStore } from '@/stores/auth';

// Every tab of the browser records its activity here, so an untouched tab
// cannot idle-log-out the tab being used (#13022). mousemove and scroll fire
// constantly, and a clock measured in minutes needs at most one write a second.
export const SHARED_ACTIVITY_KEY = 'breeze.session.lastActivityAt';
export const SHARED_ACTIVITY_WRITE_INTERVAL_MS = 1000;

/** Records the time of an activity for all tabs, at most once per interval. */
export function createSharedActivityWriter(): (now: number) => void {
  let lastWriteAt = 0;
  return (now) => {
    if (now - lastWriteAt < SHARED_ACTIVITY_WRITE_INTERVAL_MS) return;
    lastWriteAt = now;
    try {
      localStorage.setItem(SHARED_ACTIVITY_KEY, String(now));
    } catch {
      // Blocked or full storage: this tab keeps its own clock.
    }
  };
}

/** What AdminSessionManager calls deliberate. A pointerdown handler can suppress the mousedown after it. */
const DELIBERATE_INPUT = ['mousedown', 'pointerdown', 'keydown', 'touchstart'] as const;

/**
 * For a page without AdminSessionManager: the person's deliberate input there
 * counts for the idle sign-out that the dashboard tabs run. Mouse movement,
 * scrolling and focus do not: they count only outside the warning window, which
 * depends on a budget that only AdminSessionManager knows. Returns the stop.
 */
export function recordDeliberateActivity(): () => void {
  const write = createSharedActivityWriter();
  const onInput = (event: Event) => {
    if (event.isTrusted && useAuthStore.getState().isAuthenticated) write(Date.now());
  };
  // Capture: a component may stop an event from reaching the window.
  const options = { capture: true, passive: true };
  for (const type of DELIBERATE_INPUT) window.addEventListener(type, onInput, options);
  return () => {
    for (const type of DELIBERATE_INPUT) window.removeEventListener(type, onInput, options);
  };
}
