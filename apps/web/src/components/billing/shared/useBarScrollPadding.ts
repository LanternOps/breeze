import { useEffect, type RefObject } from 'react';

/** The `bottom-2` of the bar, and room for the focus ring of what stands above it. */
const BELOW_BAR = 8;
const FOCUS_ROOM = 8;
/** See `useBarScrollPadding`. */
export const BAR_CONTROLS = '[&_*]:scroll-mb-[calc(var(--bar-room,0px)*-1)]';

/**
 * For a bar that sticks to the lower edge of the page (`sticky bottom-2`). The browser
 * brings a focused element into view, and behind this bar is not view: the page's
 * scroller leaves out as much as the bar covers. `RecordPage` does the same for its
 * pinned header above.
 *
 * Measured, because the bar wraps to a second row on a narrow screen and grows with the
 * actions for ticked lines. A height of 0 is a bar that is not drawn.
 *
 * The bar's own buttons would be out of view by that measure, and the page would jump
 * each time one gets the focus. A bar that has any takes the room back for them, with
 * `BAR_CONTROLS` as a class.
 */
export function useBarScrollPadding(ref: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const bar = ref.current;
    const scroller = bar?.closest('main');
    if (!bar || !scroller) return;
    const measure = () => {
      const height = bar.offsetHeight;
      // A sticky offset counts from inside the padding of the scroller.
      const inside = parseFloat(getComputedStyle(scroller).paddingBottom) || 0;
      const room = height > 0 ? `${inside + BELOW_BAR + height + FOCUS_ROOM}px` : '';
      scroller.style.scrollPaddingBottom = room;
      bar.style.setProperty('--bar-room', room || null);
    };
    measure();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(bar, { box: 'border-box' });
    return () => {
      observer?.disconnect();
      scroller.style.scrollPaddingBottom = '';
    };
  }, [ref]);
}
