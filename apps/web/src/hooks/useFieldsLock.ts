import { useCallback, useLayoutEffect, useRef, type RefObject } from 'react';

/**
 * For fields in a `<fieldset disabled={locked}>` that wait for an answer. A
 * field that is switched off loses the focus, and the keyboard starts again at
 * the top of the page. Call `hold()` at the press: the focus waits on the
 * button, and goes back to the field when the fields can be used again.
 */
export function useFieldsLock(locked: boolean, button: RefObject<HTMLElement | null>) {
  const fields = useRef<HTMLFieldSetElement>(null);
  const from = useRef<HTMLElement | null>(null);
  const hold = useCallback(() => {
    const active = document.activeElement;
    if (!(active instanceof HTMLElement) || !fields.current?.contains(active)) return;
    from.current = active;
    button.current?.focus();
  }, [button]);
  useLayoutEffect(() => {
    if (locked) return;
    const back = from.current;
    from.current = null;
    // Not from somebody who has gone on to another place.
    if (back?.isConnected && document.activeElement === button.current) back.focus();
  }, [locked, button]);
  return { fields, hold };
}
