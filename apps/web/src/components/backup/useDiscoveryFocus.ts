import { useEffect, useRef, type RefObject } from 'react';
import { useListFocus } from '../shared/list/useListFocus';
import { borrow } from '../shared/states/StateRegion';

/**
 * Where the focus is after a discovery. It is on the button that was pressed,
 * unless the first result replaced the page, or the device went offline and the
 * button is off: then it goes to the heading inside `root`, which stays mounted
 * around all states of the page.
 */
export function useDiscoveryFocus(root: RefObject<HTMLElement | null>, label: string, running: boolean): void {
  useListFocus(root, label);
  const pressed = useRef<Element | null>(null);
  useEffect(() => {
    if (running) {
      pressed.current = document.activeElement;
      return;
    }
    const button = pressed.current;
    pressed.current = null;
    if (!button?.matches('button:disabled') || !root.current?.contains(button)) return;
    // A person who went on to another control stays there.
    if (document.activeElement !== button && document.activeElement !== document.body) return;
    const heading = root.current.querySelector<HTMLElement>('h2,h3');
    if (!heading) return;
    borrow(heading, { tabindex: '-1' });
    heading.focus({ preventScroll: true });
  }, [root, running]);
}
