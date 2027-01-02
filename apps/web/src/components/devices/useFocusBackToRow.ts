import { useEffect, useRef } from 'react';
import { borrow } from '../shared/states/StateRegion';
import { focusLost } from '../shared/overlayFocus';

/** The person goes on by themselves: the row would pull the page back to it. */
const PERSON = ['keydown', 'pointerdown', 'wheel'] as const;

/** What a row offers, the control that opens it first. */
const controlsOf = (row: HTMLElement): HTMLElement[] => [
  ...row.querySelectorAll<HTMLElement>('[data-focus-first], [data-name-cell] a[href], [data-name-cell] button'),
  ...row.querySelectorAll<HTMLElement>('a[href], button'),
];

const ancestorsOf = (el: Element): HTMLElement[] => {
  const all: HTMLElement[] = [];
  for (let node = el.parentElement; node && node !== document.body; node = node.parentElement) all.push(node);
  return all;
};

/**
 * Keyboard focus after a window whose save draws the list behind it anew: the
 * button that opened it is gone, and with the list went its own memory of the
 * place (`useListFocus`), so `Dialog` gives the focus back to nothing. Then it
 * goes to the nearest part around that button that is still there, named
 * `label`, and on to the button's row once that is drawn again. A row that left
 * the list, or a person who went on, leaves it there. Where the button is still
 * there, `Dialog` has done it and nothing happens here.
 */
export function useFocusBackToRow(isOpen: boolean, label: string): void {
  const labelRef = useRef(label);
  labelRef.current = label;
  const opener = useRef<{ row: string | undefined; around: HTMLElement[] } | null>(null);

  // Runs after the effect clean-up of `Dialog`, which tried first.
  useEffect(() => {
    if (isOpen) {
      const at = document.activeElement;
      opener.current = at && at !== document.body
        ? { row: at.closest<HTMLElement>('[data-focus-row]')?.dataset.focusRow, around: ancestorsOf(at) }
        : null;
      return;
    }
    const from = opener.current;
    opener.current = null;
    const home = from?.around.find((el) => el.isConnected);
    if (!from || !home || !focusLost()) return;
    borrow(home, { tabindex: '-1', role: 'group', 'aria-label': labelRef.current });
    // The person may have scrolled on since.
    home.focus({ preventScroll: true });
    if (from.row === undefined) return;

    const look = () => {
      const rows = [...home.querySelectorAll<HTMLElement>('[data-focus-row]')];
      if (rows.length === 0) return;
      stop();
      // A list for phones and for wide screens draws a row twice; the hidden one takes no focus.
      rows.filter((el) => el.dataset.focusRow === from.row).flatMap(controlsOf).some((el) => {
        el.focus();
        return document.activeElement === el;
      });
    };
    const observer = new MutationObserver(look);
    const stop = () => {
      observer.disconnect();
      home.removeEventListener('blur', stop);
      for (const type of PERSON) document.removeEventListener(type, stop, true);
    };
    home.addEventListener('blur', stop);
    for (const type of PERSON) document.addEventListener(type, stop, { capture: true, passive: true });
    observer.observe(home, { childList: true, subtree: true });
    look();
    return stop;
  }, [isOpen]);
}
