import { useCallback, useEffect, useRef, type MouseEvent } from 'react';
import { focusLost } from '../components/shared/overlayFocus';

/** The heading of the card or table that holds `control`. */
function headingOf(control: HTMLElement): HTMLElement | null {
  for (let node = control.parentElement; node; node = node.parentElement) {
    const heading = node.querySelector<HTMLElement>('h2, h3, h4');
    if (heading) return heading;
  }
  return null;
}

/**
 * Keyboard focus after a question closes, where `Dialog` cannot give it back by
 * itself: the button that opened it was disabled while its request ran (and a
 * second question opened from the answer), its row is gone, or the browser does
 * not focus a pressed button. The focus goes to that button; if it is gone or
 * disabled, to the heading of its table. A focus the person moved stays.
 *
 * `asking` is true while the FIRST question, the one a button opens, is open;
 * `open` while any of the questions is. Put the result on the element that
 * holds the buttons, as `onClickCapture`.
 */
export function useDialogReturnFocus(asking: boolean, open: boolean): (e: MouseEvent<HTMLElement>) => void {
  const pressed = useRef<HTMLElement | null>(null);
  const opener = useRef<{ button: HTMLElement; heading: HTMLElement | null } | null>(null);

  useEffect(() => {
    const button = pressed.current;
    if (asking && button) opener.current = { button, heading: headingOf(button) };
  }, [asking]);

  // Runs after the effect clean-up of `Dialog`, which tried first.
  const wasOpen = useRef(false);
  useEffect(() => {
    const closed = wasOpen.current && !open;
    wasOpen.current = open;
    if (!closed || !opener.current) return;
    const { button, heading } = opener.current;
    if (!focusLost() && document.activeElement !== heading) return;
    if (button.isConnected && !button.matches(':disabled')) {
      button.focus();
    } else if (heading?.isConnected) {
      heading.tabIndex = -1;
      heading.focus();
    }
  }, [open]);

  return useCallback((e: MouseEvent<HTMLElement>) => {
    const button = e.target instanceof Element ? e.target.closest('button') : null;
    // React also reports clicks in a dialog drawn by a child; those are not in the page.
    if (button && e.currentTarget.contains(button)) pressed.current = button;
  }, []);
}
