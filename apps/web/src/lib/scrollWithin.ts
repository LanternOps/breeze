const SCROLLS = new Set(['auto', 'scroll', 'overlay']);

/** The nearest ancestor that both may scroll vertically and has content to scroll. */
function nearestScroller(el: HTMLElement): HTMLElement | null {
  for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
    if (SCROLLS.has(getComputedStyle(p).overflowY) && p.scrollHeight > p.clientHeight) return p;
  }
  // A page outside the app frame scrolls the document itself.
  const root = document.scrollingElement as HTMLElement | null;
  return root && root.scrollHeight > root.clientHeight ? root : null;
}

function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export interface ScrollWithinOptions {
  /**
   * `center` (default): center the element, or put its top at the top when it
   * is taller than the visible area so its first line shows. `start`: put its
   * top at the top, less its own `scroll-margin-top`.
   */
  block?: 'center' | 'start';
  /** `smooth` animates, except under prefers-reduced-motion. Default `auto`. */
  behavior?: 'auto' | 'smooth';
}

/**
 * Brings `el` into view inside its nearest scrolling ancestor, and moves
 * nothing else. The visible area leaves out the scroller's `scroll-padding`,
 * where sticky bars cover it.
 *
 * Use this instead of `Element.scrollIntoView` (guarded by
 * lib/__tests__/no-direct-scroll-into-view.test.ts): scrollIntoView scrolls
 * every scrollable ancestor, `overflow: hidden` ones included, and one of
 * them (the app frame, a card that hides its overflow) then stays shifted
 * with no scrollbar to undo it (#14036, #14038). Only an ancestor whose
 * computed `overflow-y` is auto/scroll/overlay is ever touched, or the
 * document when no element ancestor scrolls.
 *
 * Returns false when nothing moved: the element is not laid out (inside a
 * `display: none` panel its rect is all zeros and would send an ancestor to an
 * arbitrary spot), or no ancestor scrolls.
 */
export function scrollWithinNearest(el: HTMLElement, options: ScrollWithinOptions = {}): boolean {
  if (el.getClientRects().length === 0) return false;
  const scroller = nearestScroller(el);
  if (!scroller) return false;
  const isRoot = scroller === document.scrollingElement;
  // The scroller's scroll-padding marks what its sticky edges cover (the
  // narrow ticket page's tab bar and composer, #14081): aim inside the rest.
  const style = getComputedStyle(scroller);
  const padTop = parseFloat(style.scrollPaddingTop) || 0;
  const padBottom = parseFloat(style.scrollPaddingBottom) || 0;
  const band = Math.max(0, scroller.clientHeight - padTop - padBottom);
  const rect = el.getBoundingClientRect();
  // Where the element starts inside the scroller's content, from where both
  // are now. The document's own rect already moves with its scroll position.
  const scrollerTop = isRoot ? 0 : scroller.getBoundingClientRect().top + scroller.clientTop;
  const offset = rect.top - scrollerTop + scroller.scrollTop;
  const wanted = options.block === 'start'
    ? offset - padTop - (parseFloat(getComputedStyle(el).scrollMarginTop) || 0)
    : (rect.height > band ? offset : offset - (band - rect.height) / 2) - padTop;
  const max = scroller.scrollHeight - scroller.clientHeight;
  const top = Math.round(Math.min(max, Math.max(0, wanted)));
  if (options.behavior === 'smooth' && typeof scroller.scrollTo === 'function') {
    scroller.scrollTo({ top, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
  } else {
    scroller.scrollTop = top;
  }
  return true;
}
