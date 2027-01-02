import { useLayoutEffect, useRef, type RefObject } from 'react';

/** The dock's 400px beside the padding that `<main>` has (`md:p-6`). */
const ROOM_FOR_DOCK = 'lg:pr-[424px]';
/** The room comes and goes as the dock slides. */
const ROOM_SLIDES = ['transition-[padding]', 'duration-300'];

/**
 * For a page that fills the frame: the right dock (Breeze AI, Help, Ticket reply) is
 * `fixed right-0 w-[400px]` with no backdrop on lg+, so while it is open it covers the
 * right end of the page and of the notices of the frame above it. This reserves its width
 * in `<main>`, which holds both, and gives it back when the page goes. Below lg the dock
 * is an overlay with a backdrop and nothing shifts.
 *
 * Put the ref on the root of the page. `drawn` is false while the page draws something
 * else in its place.
 */
export function useRoomForDock<T extends HTMLElement = HTMLDivElement>(dockOpen: boolean, drawn = true): RefObject<T | null> {
  const rootRef = useRef<T>(null);
  useLayoutEffect(() => {
    const main = rootRef.current?.closest('main');
    main?.classList.add(...ROOM_SLIDES);
    return () => main?.classList.remove(...ROOM_SLIDES, ROOM_FOR_DOCK);
  }, [drawn]);
  useLayoutEffect(() => {
    rootRef.current?.closest('main')?.classList.toggle(ROOM_FOR_DOCK, dockOpen);
  }, [dockOpen, drawn]);
  return rootRef;
}
