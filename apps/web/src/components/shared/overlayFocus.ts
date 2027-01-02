import { useEffect, useRef, type RefObject } from 'react';
import { tabbableNodes } from './tabbable';

/**
 * Keyboard focus for a modal overlay panel: the Tab trap, and recovery when
 * focus falls out of the panel without the person moving it. Shared by the
 * `Drawer` and the fleet run-progress panel.
 */

/**
 * Another modal dialog is layered above `panel`: one later in the document
 * (portaled after it, so painted over it), or with `anyOther`, any other.
 */
export function modalAbove(panel: HTMLElement, anyOther: boolean): boolean {
  return Array.from(document.querySelectorAll('[role="dialog"][aria-modal="true"]')).some(
    (el) =>
      el !== panel &&
      (anyOther || Boolean(panel.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)),
  );
}

/**
 * Focus is nowhere: on the page body, as when the focused control unmounted, or
 * still named on a control that was just disabled. That one gets no key any
 * more; a browser moves the focus to the body only at its next rendering step.
 */
export function focusLost(): boolean {
  const active = document.activeElement;
  return !active || active === document.body || active === document.documentElement || active.matches(':disabled');
}

/**
 * Wraps Tab at the panel's edges. The panel itself (`tabIndex=-1`, where focus
 * lands when nothing in it is focusable or after a recovery) is an edge both
 * ways: Shift+Tab from it goes to the last control, Tab to the first.
 */
export function trapTab(
  e: { key: string; shiftKey: boolean; preventDefault(): void },
  panel: HTMLElement,
): void {
  if (e.key !== 'Tab') return;
  const nodes = tabbableNodes(panel);
  const active = document.activeElement;
  if (nodes.length === 0) {
    e.preventDefault();
    panel.focus();
    return;
  }
  const first = nodes[0]!;
  const last = nodes[nodes.length - 1]!;
  if (e.shiftKey && (active === first || active === panel)) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && (active === last || active === panel)) {
    e.preventDefault();
    first.focus();
  }
}

export interface OverlayFocusRecoveryOptions {
  /** Armed while true (the overlay is open). */
  active: boolean;
  /** Whether the panel is the top layer now; nothing happens otherwise. */
  isTopLayer: () => boolean;
  /** Escape pressed with focus lost. Omit when the overlay already hears Escape everywhere. */
  onEscape?: () => void;
}

/**
 * Focus can leave a panel without the person moving it: the control they
 * pressed is disabled while busy, or unmounts on success, and focus falls to
 * the page body, where the panel's own key handler hears nothing. While the
 * panel is the top layer:
 *  - focus that was in the panel and fell to the body is put back on it;
 *  - Tab and Shift+Tab pressed with focus on the body land on its first and
 *    last control, and Escape calls `onEscape`.
 * Only with focus on the body: focus in any other element (a command palette,
 * a menu) is somewhere the person put it, and its keys are left alone.
 */
export function useOverlayFocusRecovery(
  ref: RefObject<HTMLElement | null>,
  { active, isTopLayer, onEscape }: OverlayFocusRecoveryOptions,
): void {
  const latest = useRef({ isTopLayer, onEscape });
  latest.current = { isTopLayer, onEscape };

  useEffect(() => {
    if (!active) return;
    const panel = ref.current;
    if (!panel) return;

    const onDocumentKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || (e.key !== 'Escape' && e.key !== 'Tab')) return;
      if (!panel.isConnected || !focusLost() || !latest.current.isTopLayer()) return;
      if (e.key === 'Escape') {
        latest.current.onEscape?.();
        return;
      }
      e.preventDefault();
      const nodes = tabbableNodes(panel);
      ((e.shiftKey ? nodes[nodes.length - 1] : nodes[0]) ?? panel).focus();
    };

    let hadFocus = panel.contains(document.activeElement);
    const onFocusIn = () => { hadFocus = true; };
    const recover = () => {
      if (!hadFocus || !panel.isConnected || !focusLost() || !latest.current.isTopLayer()) return;
      panel.focus();
    };
    const observer = new MutationObserver(recover);
    observer.observe(panel, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['disabled', 'hidden', 'inert'],
    });
    panel.addEventListener('focusin', onFocusIn);
    document.addEventListener('keydown', onDocumentKeyDown);
    return () => {
      observer.disconnect();
      panel.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('keydown', onDocumentKeyDown);
    };
  }, [active, ref]);
}
