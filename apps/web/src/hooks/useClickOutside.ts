import { useEffect, useRef, type RefObject } from 'react';

/** The element that is pressed beside the panel; for a press into a framed page, its frame. */
type OutsidePress = (pressed: Node) => void;

/**
 * Calls `onOutside` when a press lands outside the referenced element, or outside all
 * of several. Mirrors useEscapeClose: the listener is only attached while `isActive`.
 * Standardizes the click-outside pattern that FieldSelector, the filter bar,
 * and the chip popover each hand-rolled.
 *
 * A press into another page in a frame (Help) never reaches this document. The window
 * loses the focus to the frame, which is the one sign of it here.
 *
 * `press: 'pointerdown'` is for a panel that has to hear of a press of which no
 * `mousedown` arrives here: iOS sends none for a tap on plain text, and a part of the
 * page that takes its presses itself, such as a map, can keep it. It listens in the
 * capture phase, so a touch that begins a scroll beside the panel closes it, too.
 */
export function useClickOutside<T extends HTMLElement>(
  isActive: boolean,
  inside: RefObject<T | null> | readonly RefObject<HTMLElement | null>[],
  onOutside: OutsidePress,
  { press = 'mousedown' }: { press?: 'mousedown' | 'pointerdown' } = {},
) {
  // Held in refs: a list written in the call, or a new function, is no reason to listen anew.
  const now = useRef({ inside, onOutside });
  now.current = { inside, onOutside };

  useEffect(() => {
    if (!isActive) return;

    const pressed = (target: Node) => {
      const refs: readonly RefObject<HTMLElement | null>[] = 'current' in now.current.inside ? [now.current.inside] : now.current.inside;
      // Nothing is drawn: there is no panel to be outside of.
      if (refs.every((ref) => !ref.current) || refs.some((ref) => ref.current?.contains(target))) return;
      now.current.onOutside(target);
    };
    const handlePress = (event: MouseEvent) => pressed(event.target as Node);
    let soon: ReturnType<typeof setTimeout> | undefined;
    // A moment later: not every browser names the frame as the active element yet.
    const handleBlur = () => {
      clearTimeout(soon);
      soon = setTimeout(() => {
        const active = document.activeElement;
        if (active instanceof HTMLIFrameElement) pressed(active);
      }, 0);
    };

    const capture = press === 'pointerdown';
    document.addEventListener(press, handlePress, capture);
    window.addEventListener('blur', handleBlur);
    return () => {
      clearTimeout(soon);
      document.removeEventListener(press, handlePress, capture);
      window.removeEventListener('blur', handleBlur);
    };
  }, [isActive, press]);
}
