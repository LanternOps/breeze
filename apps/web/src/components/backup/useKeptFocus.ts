import { useCallback, useEffect, useMemo, useRef } from 'react';

const MODAL = '[role="dialog"][aria-modal="true"]';
const inModal = (target: EventTarget | null) => target instanceof Element && target.closest(MODAL) !== null;

/**
 * For a button whose work takes the button itself away, or switches it off
 * because nothing is left to do: `hold` it when it is pressed, and `land` names
 * the next useful place when the work has ended. `land` moves nothing when the
 * button can still be pressed, or when the person went on: focus on another
 * control, or a press on any other place outside a dialog.
 *
 * `useListFocus` does this for the controls of a list, and `useFocusAfterAction`
 * for a record with an `h1`; both need the control to leave the page.
 */
export function useKeptFocus() {
  const held = useRef<HTMLElement | null>(null);
  const letGo = useRef<(() => void) | null>(null);
  useEffect(() => () => letGo.current?.(), []);

  const hold = useCallback((button: HTMLElement) => {
    letGo.current?.();
    // Not every browser focuses a button that is pressed with the mouse: then there is no focus to lose.
    if (document.activeElement !== button) return;
    const onMove = ({ target }: Event) => {
      if (target !== button && !(target instanceof Node && button.contains(target)) && !inModal(target)) letGo.current?.();
    };
    held.current = button;
    letGo.current = () => {
      held.current = null;
      letGo.current = null;
      document.removeEventListener('focusin', onMove);
      document.removeEventListener('pointerdown', onMove, true);
    };
    document.addEventListener('focusin', onMove);
    document.addEventListener('pointerdown', onMove, true);
  }, []);

  const land = useCallback((place: () => HTMLElement | null | undefined) => {
    const button = held.current;
    letGo.current?.();
    if (!button || (button.isConnected && !button.matches(':disabled'))) return;
    const active = document.activeElement;
    if (active && active !== button && active !== document.body) return;
    place()?.focus({ preventScroll: true });
  }, []);

  return useMemo(() => ({ hold, land }), [hold, land]);
}
