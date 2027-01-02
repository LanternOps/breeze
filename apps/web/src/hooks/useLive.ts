import { useEffect, useRef, type RefObject } from 'react';

/**
 * True while the component is on screen. A read that follows an action asks it
 * first: a switch of the organization draws the page anew, and what the old one
 * still had to read would name, or lack, the organization that is chosen now.
 */
export function useLive(): Readonly<RefObject<boolean>> {
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => { live.current = false; };
  }, []);
  return live;
}
