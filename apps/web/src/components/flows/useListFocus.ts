import { useCallback, useEffect, useRef, type RefObject } from 'react';

/** What the person does that ends the watch: from then on the focus is theirs. */
const ENDS = ['pointerdown', 'keydown', 'wheel', 'touchmove'] as const;

/**
 * Keeps keyboard focus in the list after an action that takes away what had
 * it: the bulk bar goes with the selection, a row leaves the filtered list.
 * `keep` watches from then until the person presses a key or the mouse, or
 * scrolls; focus that fell to the page goes to `ref`. Others come first: a
 * closing dialog gives focus back to its button, a row that leaves hands it to
 * the next one (`useRovingRows`), and an open question keeps it.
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
    let frame = 0;
    const look = () => {
      frame = 0;
      const active = document.activeElement;
      if ((active && active !== document.body) || !list.isConnected) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      // Only while it has focus, so that a click beside a control does not land on it.
      const borrowed = { tabindex: '-1', role: 'group', 'aria-label': labelRef.current };
      for (const [name, value] of Object.entries(borrowed)) list.setAttribute(name, value);
      list.addEventListener('blur', () => Object.keys(borrowed).forEach((name) => list.removeAttribute(name)), { once: true });
      list.focus({ preventScroll: true });
    };
    // The frame after the next one: a dialog gives focus back in an effect, which can run after the first.
    const follow = () => {
      if (frame === 0) frame = requestAnimationFrame(() => { frame = requestAnimationFrame(look); });
    };
    const observer = new MutationObserver(follow);
    observer.observe(list, { childList: true, subtree: true });
    // The action's own dialog is a child of the body.
    observer.observe(document.body, { childList: true });
    const stop = () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      for (const type of ENDS) document.removeEventListener(type, stop, true);
      stopRef.current = null;
    };
    // Passive: a touch or wheel listener that is not would hold up scrolling.
    for (const type of ENDS) document.addEventListener(type, stop, { capture: true, passive: true });
    stopRef.current = stop;
  }, []);

  useEffect(() => () => stopRef.current?.(), []);
  return { ref, keep };
}
