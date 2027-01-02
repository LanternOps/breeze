import { useEffect, useLayoutEffect, useRef } from 'react';
import { isFormDirtyBlocking, isPrintableKey, isTypingContext, shouldHandleBareKey } from '@/lib/keyboard/bareKeyGuard';
import { QUEUE_SHORTCUTS, type QueueAction } from './queueShortcuts';

export interface QueueKeyboardHandlers {
  onMove: (delta: 1 | -1) => void;
  onOpen: () => void;
  onAssignMe: () => void;
  onFocusReply: () => void;
  onFocusInternal: () => void;
  onResolve: () => void;
  /** `x`: add/remove the active ticket from the bulk selection. */
  onToggleBulk?: () => void;
  /** Escape fires even from inputs (the host decides: blur, or back to the queue). */
  onEscape: (e: KeyboardEvent) => void;
}

const ACTION_BY_KEY = new Map<string, QueueAction>(
  QUEUE_SHORTCUTS.flatMap((s) => s.keys.map((key) => [key, s.action] as const))
);

/** Elements whose own activation key is Enter. Queue rows (role=option) are
 *  not here: Enter on a row opens the ticket (the row handles it itself and
 *  marks the event handled, see the defaultPrevented check). */
const ENTER_OWNERS =
  'a[href],button,summary,[role="button"],[role="link"],[role="tab"],[role="menuitem"],' +
  '[role="menuitemcheckbox"],[role="menuitemradio"],[role="checkbox"],[role="radio"],[role="switch"]';
/** Composite widgets that move their own focus with the arrow keys. */
const ARROW_OWNERS =
  '[role="radiogroup"],[role="tablist"],[role="menu"],[role="menubar"],[role="grid"],' +
  '[role="tree"],[role="treegrid"],[role="slider"]';

function ownedByFocus(e: KeyboardEvent): boolean {
  const el = e.target instanceof Element ? e.target : document.activeElement;
  if (!el || el === document.body) return false;
  // An open menu keeps every key: a letter would act on the page behind it.
  if (el.closest('[role="menu"]')) return true;
  if (e.key === 'Enter') return el.closest(ENTER_OWNERS) !== null;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') return el.closest(ARROW_OWNERS) !== null;
  return false;
}

export function useQueueKeyboard(handlers: QueueKeyboardHandlers): void {
  // One window listener for the hook's lifetime, reading the latest handlers
  // from a ref. The ref is refreshed in a layout effect, which runs inside the
  // commit, so a key pressed once a render is in the DOM always acts on that
  // render. Re-subscribing from useEffect left a gap: passive effects can run in
  // a later task than the commit, and a key pressed in between reached the
  // previous render's handlers.
  const latest = useRef(handlers);
  useLayoutEffect(() => { latest.current = handlers; });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const h = latest.current;
      // j/k only move the selection and must keep working when held down, so
      // they skip the typing-cadence check (they still feed the clock).
      // The "Character-key shortcuts" setting is for letters, digits and signs:
      // with it off, the arrows and Enter are the only way through the queue.
      const bare = isPrintableKey(e)
        ? shouldHandleBareKey(e, { ignoreCadence: e.key === 'j' || e.key === 'k' })
        : !isTypingContext(e);
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (e.key === 'Escape') { h.onEscape(e); return; } // Escape works even from inputs (blur + back)
      // A widget already handled this key (a queue row's own Enter, a menu):
      // the page shortcut stands aside rather than acting twice.
      if (e.defaultPrevented) return;
      if (!bare || isFormDirtyBlocking()) return;
      const action = ACTION_BY_KEY.get(e.key);
      if (!action || ownedByFocus(e)) return;
      if (action === 'toggleBulk' && !h.onToggleBulk) return;
      e.preventDefault();
      switch (action) {
        case 'next': h.onMove(1); break;
        case 'previous': h.onMove(-1); break;
        case 'open': h.onOpen(); break;
        case 'assignMe': h.onAssignMe(); break;
        case 'reply': h.onFocusReply(); break;
        case 'internal': h.onFocusInternal(); break;
        case 'resolve': h.onResolve(); break;
        case 'toggleBulk': h.onToggleBulk?.(); break;
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
}
