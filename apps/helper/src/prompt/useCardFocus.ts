import { useEffect, type RefObject } from 'react';

/**
 * Moves the focus to the card that fills this window, so a screen reader says
 * its name and description. The card itself takes it, never a button: a key
 * pressed while the window opens must not answer anything.
 *
 * Only when the person is not busy elsewhere: while another window has the
 * focus it waits until they come to this one, and it never takes the focus
 * from something they already chose or type in.
 */
export function useCardFocus(card: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const take = (): boolean => {
      if (!document.hasFocus()) return false;
      const at = document.activeElement;
      if (!at || at === document.body) card.current?.focus({ preventScroll: true });
      return true;
    };
    if (take()) return;
    const onFocus = () => {
      if (take()) window.removeEventListener('focus', onFocus);
    };
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [card]);
}
