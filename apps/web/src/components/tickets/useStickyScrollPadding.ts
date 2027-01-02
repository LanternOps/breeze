import { useEffect, useLayoutEffect, type RefObject } from 'react';

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

/**
 * Below 640px the whole ticket workbench scrolls, with the tab bar pinned to
 * its top and the composer zone pinned to its bottom. Mirrors their heights
 * into the workbench's `scroll-padding`, so a message brought into view (a
 * `&comment=` link, scrollWithinNearest) or a focused control lands in the
 * band between them instead of under the composer (#14081). Where the
 * workbench does not scroll, the padding has no effect.
 *
 * Written straight to the element in a layout effect: the feed's scroll to a
 * linked message runs in a passive effect of the same commit, after this.
 */
export function useStickyScrollPadding(
  root: RefObject<HTMLElement | null>,
  top: RefObject<HTMLElement | null>,
  bottom: RefObject<HTMLElement | null>,
  deps: readonly unknown[],
): void {
  useIsomorphicLayoutEffect(() => {
    const el = root.current;
    if (!el) return;
    const apply = () => {
      el.style.scrollPaddingTop = `${top.current?.offsetHeight ?? 0}px`;
      el.style.scrollPaddingBottom = `${bottom.current?.offsetHeight ?? 0}px`;
    };
    apply();
    const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(apply) : null;
    for (const node of [top.current, bottom.current]) if (node) ro?.observe(node);
    return () => ro?.disconnect();
    // The caller names when the bars may have mounted or changed.
  }, deps);
}
