import { useCallback, useEffect, useRef, type MouseEvent, type RefObject } from 'react';
import { focusLost } from '../components/shared/overlayFocus';

const HEADINGS = 'h1, h2, h3, h4';

/** The heading of the card, table or page that holds `control`. */
function headingOf(control: HTMLElement): HTMLElement | null {
  for (let node = control.parentElement; node; node = node.parentElement) {
    const heading = node.querySelector<HTMLElement>(HEADINGS);
    if (heading) return heading;
  }
  return null;
}

/**
 * Keyboard focus after a question closes, where `Dialog` cannot give it back by
 * itself: the button that opened it was disabled while its request ran (and a
 * second question opened from the answer), its row is gone, or the browser does
 * not focus a pressed button. The focus goes to that button; if it is gone or
 * disabled, to `home` (a heading or a panel that is there afterwards), and
 * without one to the heading of its table, or to the page part that
 * held the buttons when that went too. A focus the person moved stays.
 *
 * `asking` is true while the FIRST question, the one a button opens, is open;
 * `open` while any of the questions is. Put the result on the element that
 * holds the buttons, as `onClickCapture`.
 */
export function useDialogReturnFocus(
  asking: boolean,
  open: boolean,
  home?: RefObject<HTMLElement | null>,
): (e: MouseEvent<HTMLElement>) => void {
  const pressed = useRef<HTMLElement | null>(null);
  const opener = useRef<{ button: HTMLElement; heading: HTMLElement | null } | null>(null);
  const holder = useRef<HTMLElement | null>(null);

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
    const { button } = opener.current;
    const own = opener.current.heading;
    const heading = home?.current
      ?? (own?.isConnected ? own : holder.current?.querySelector<HTMLElement>(HEADINGS) ?? holder.current);
    if (!focusLost() && document.activeElement !== heading) return;
    if (button.isConnected && !button.matches(':disabled')) {
      button.focus();
    } else if (heading?.isConnected) {
      heading.tabIndex = -1;
      // The person may have scrolled on since.
      heading.focus({ preventScroll: true });
    }
  }, [open, home]);

  return useCallback((e: MouseEvent<HTMLElement>) => {
    const button = e.target instanceof Element ? e.target.closest('button') : null;
    // React also reports clicks in a dialog drawn by a child; those are not in the page.
    if (button && e.currentTarget.contains(button)) {
      pressed.current = button;
      holder.current = e.currentTarget;
    }
  }, []);
}
