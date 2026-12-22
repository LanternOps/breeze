import { useCallback, useEffect, useRef, type RefObject } from 'react';

const MODAL = '[role="dialog"][aria-modal="true"]';
/** `Dialog` gives focus back in an effect that can run some frames after it went. */
const GIVE_BACK_MS = 50;
const inModal = (target: EventTarget | null): boolean => target instanceof Element && target.closest(MODAL) !== null;

/** Focus for a heading that nothing else can focus: what it lacks goes again when focus leaves. */
function lendFocus(heading: HTMLElement): void {
  if (!heading.hasAttribute('tabindex')) {
    heading.setAttribute('tabindex', '-1');
    heading.addEventListener('blur', () => heading.removeAttribute('tabindex'), { once: true });
  }
  // The viewer may have scrolled on since.
  heading.focus({ preventScroll: true });
}

/**
 * Call what it returns when an action starts, with focus on the control that
 * started it. When that control, or the dialog the action opened, is gone and
 * took focus with it, focus goes to the `h1` inside `root` and not to the body.
 *
 * It watches past the end of the action: a page's own dialog closes later, and a
 * menu goes when the record has been read again. It ends when the viewer moves
 * on: focus on another control, or a press anywhere outside a dialog.
 */
export function useFocusAfterAction(root: RefObject<HTMLElement | null>): () => void {
  const stopRef = useRef<(() => void) | null>(null);
  useEffect(() => () => stopRef.current?.(), []);

  return useCallback(() => {
    stopRef.current?.();
    const origin = document.activeElement;
    let last = origin;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const check = () => {
      timer = undefined;
      const active = document.activeElement;
      if ((active && active !== document.body) || !last || last.isConnected || document.querySelector(MODAL)) return;
      const heading = root.current?.querySelector('h1');
      stop();
      if (heading) lendFocus(heading);
    };
    // Not at once: a dialog that closes gives focus back itself when it can.
    const observer = new MutationObserver(() => {
      timer ??= setTimeout(check, GIVE_BACK_MS);
    });
    const onFocusIn = ({ target }: FocusEvent) => {
      if (target !== origin && !inModal(target)) stop();
      else last = target as Element;
    };
    const onPointerDown = () => {
      if (!document.querySelector(MODAL)) stop();
    };
    const stop = () => {
      clearTimeout(timer);
      observer.disconnect();
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('pointerdown', onPointerDown);
      stopRef.current = null;
    };
    observer.observe(document.body, { childList: true, subtree: true });
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('pointerdown', onPointerDown);
    stopRef.current = stop;
  }, [root]);
}
