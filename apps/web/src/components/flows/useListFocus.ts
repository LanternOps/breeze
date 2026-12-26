import { useCallback, useEffect, useRef, type RefObject } from 'react';

/**
 * Keeps keyboard focus in the list after an action that takes away what had
 * it: the bulk bar goes with the selection, a row leaves the filtered list.
 * `keep` watches from then until the person presses a key or the mouse; focus
 * that fell to the page goes to `ref`. The table's own rows come first: a row
 * that leaves hands focus to the next one (`useRovingRows`).
 */
export function useListFocus(label: string): { ref: RefObject<HTMLDivElement | null>; keep(): void } {
  const ref = useRef<HTMLDivElement | null>(null);
  const labelRef = useRef(label);
  labelRef.current = label;
  const stopRef = useRef<(() => void) | null>(null);

  const keep = useCallback(() => {
    stopRef.current?.();
    const list = ref.current;
    if (!list) return;
    const follow = () => {
      const active = document.activeElement;
      if ((active && active !== document.body) || !list.isConnected) return;
      // Only while it has focus, so that a click beside a control does not land on it.
      const borrowed = { tabindex: '-1', role: 'group', 'aria-label': labelRef.current };
      for (const [name, value] of Object.entries(borrowed)) list.setAttribute(name, value);
      list.addEventListener('blur', () => Object.keys(borrowed).forEach((name) => list.removeAttribute(name)), { once: true });
      list.focus();
    };
    const observer = new MutationObserver(follow);
    observer.observe(list, { childList: true, subtree: true });
    // The action's own dialog is a child of the body.
    observer.observe(document.body, { childList: true });
    const stop = () => {
      observer.disconnect();
      document.removeEventListener('pointerdown', stop, true);
      document.removeEventListener('keydown', stop, true);
      stopRef.current = null;
    };
    document.addEventListener('pointerdown', stop, true);
    document.addEventListener('keydown', stop, true);
    stopRef.current = stop;
  }, []);

  useEffect(() => () => stopRef.current?.(), []);
  return { ref, keep };
}
