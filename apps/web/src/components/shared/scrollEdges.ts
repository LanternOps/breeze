import { useEffect, useRef, useState, type RefObject } from 'react';

type Edges = { left: boolean; right: boolean };
const NO_EDGES: Edges = { left: false, right: false };
/** How wide the shade of `edgeShade` is (1.5rem). */
const SHADE_PX = 24;

/**
 * Which edges of a row that scrolls sideways have more behind them. `content` changes with whatever
 * changes the width scrolled over; `scrolls` is false while the row is laid out without scrolling.
 */
export function useScrollEdges(row: RefObject<HTMLElement | null>, content: string, scrolls = true): Edges {
  const [edges, setEdges] = useState(NO_EDGES);
  useEffect(() => {
    const el = row.current;
    if (!scrolls || !el) return undefined;
    const measure = () => {
      const left = el.scrollLeft > 1;
      const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
      setEdges((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
    };
    measure();
    el.addEventListener('scroll', measure, { passive: true });
    window.addEventListener('resize', measure);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(el);
    // The web font makes the words wider, and the row itself keeps its width.
    document.fonts?.ready.then(measure, () => {});
    return () => {
      el.removeEventListener('scroll', measure);
      window.removeEventListener('resize', measure);
      observer?.disconnect();
    };
  }, [row, content, scrolls]);
  return scrolls ? edges : NO_EDGES;
}

/**
 * The classes of such a strip of tabs: a shade at each edge that has more behind it. A fade of the words alone says
 * nothing when the edge falls between two tabs. It is the strip's own background, so it lies under the tabs and takes
 * no press. What the keyboard brings into view stops before it.
 */
export function edgeShade({ left, right }: Edges): string {
  const shade = left && right
    ? 'bg-[linear-gradient(to_right,hsl(var(--foreground)/0.16),transparent_1.5rem,transparent_calc(100%-1.5rem),hsl(var(--foreground)/0.16))]'
    : left ? 'bg-[linear-gradient(to_right,hsl(var(--foreground)/0.16),transparent_1.5rem)]'
    : right ? 'bg-[linear-gradient(to_left,hsl(var(--foreground)/0.16),transparent_1.5rem)]' : '';
  return `scroll-px-6 ${shade}`;
}

/**
 * Shows the whole of `open` in a strip, clear of the shade. The strip can snap to the start of a tab, so it is moved to
 * such a start: a position in between would snap back and cut the open tab off. It moves the strip only, never the page.
 */
export function showInStrip(strip: HTMLElement, open: Element, tabs: readonly Element[]): void {
  const origin = strip.getBoundingClientRect().left - strip.scrollLeft;
  const startOf = (el: Element) => Math.max(0, el.getBoundingClientRect().left - origin - SHADE_PX);
  const start = startOf(open);
  // Nothing follows the last tab, so no shade does either.
  const needed = open.getBoundingClientRect().right - origin - strip.clientWidth + (open === tabs.at(-1) ? 0 : SHADE_PX);
  if (start >= strip.scrollLeft && needed <= strip.scrollLeft) return;
  const snaps = tabs.map(startOf).filter((at) => at >= needed && at <= start);
  strip.scrollLeft = start < strip.scrollLeft ? start : Math.min(start, ...snaps);
}

/**
 * For a strip of links or buttons that marks its open entry with `aria-current`: the entry is shown whole when it or
 * `content` changes, and `shade` goes into the classes of the strip.
 */
export function useEdgeStrip(content: string, open: string): { ref: RefObject<HTMLElement | null>; shade: string } {
  const ref = useRef<HTMLElement>(null);
  const edges = useScrollEdges(ref, content);
  useEffect(() => {
    const strip = ref.current;
    const entry = strip?.querySelector('[aria-current]');
    if (strip && entry) showInStrip(strip, entry, [...strip.children]);
  }, [content, open]);
  return { ref, shade: edgeShade(edges) };
}
