const SCROLLS = new Set(['auto', 'scroll', 'overlay']);

/** The nearest ancestor that both may scroll vertically and has content to scroll. */
function nearestScroller(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
    if (SCROLLS.has(getComputedStyle(p).overflowY) && p.scrollHeight > p.clientHeight) return p;
  }
  return null;
}

/**
 * Brings `el` into view inside its nearest scrolling ancestor, and moves
 * nothing else. Centers it, or puts its top at the top when it is taller than
 * the visible area so its first line shows.
 *
 * Use this instead of `Element.scrollIntoView` for anything inside the app
 * shell: scrollIntoView scrolls every scrollable ancestor, `overflow: hidden`
 * ones included, and DashboardLayout's `h-screen overflow-hidden` root then
 * stays shifted with no scrollbar to undo it (#14036). Only an ancestor whose
 * computed `overflow-y` is auto/scroll/overlay is ever touched.
 *
 * Returns false when nothing moved: the element is not laid out (inside a
 * `display: none` panel its rect is all zeros and would send an ancestor to an
 * arbitrary spot), or no ancestor scrolls.
 */
export function scrollWithinNearest(el: HTMLElement): boolean {
  if (el.getClientRects().length === 0) return false;
  const scroller = nearestScroller(el);
  if (!scroller) return false;
  const viewport = scroller.clientHeight;
  const height = el.getBoundingClientRect().height;
  // Where the element starts inside the scroller's content, from where both are now.
  const offset = el.getBoundingClientRect().top - scroller.getBoundingClientRect().top - scroller.clientTop + scroller.scrollTop;
  const wanted = height > viewport ? offset : offset - (viewport - height) / 2;
  const max = scroller.scrollHeight - viewport;
  scroller.scrollTop = Math.round(Math.min(max, Math.max(0, wanted)));
  return true;
}
