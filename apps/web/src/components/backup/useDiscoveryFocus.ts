import { useEffect, type RefObject } from 'react';
import { borrow } from '../shared/states/StateRegion';
import { useKeptFocus } from './useKeptFocus';

/**
 * Where the focus is after a host or device was asked. It is on the button that
 * was pressed, unless the first result replaced the page, the question is
 * answered, or the device went offline and the button is off: then it goes to
 * the heading inside `root`, which stays mounted around all states of the page.
 * Rows and drawers have their own rule.
 */
export function useDiscoveryFocus(root: RefObject<HTMLElement | null>, asking: boolean): void {
  const { hold, land } = useKeptFocus();
  useEffect(() => {
    if (asking) {
      const button = document.activeElement;
      if (button instanceof HTMLElement && root.current?.contains(button) && !button.closest('[data-focus-row]')) hold(button);
      return;
    }
    land(() => {
      const heading = root.current?.querySelector<HTMLElement>('h2,h3');
      if (heading) borrow(heading, { tabindex: '-1' });
      // A failed read of an empty page has no heading, only "Try again".
      return heading ?? root.current?.querySelector<HTMLElement>('button');
    });
  }, [asking, hold, land, root]);
}
