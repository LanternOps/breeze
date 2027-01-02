import { useCallback, useEffect, useLayoutEffect, type RefObject } from 'react';
import { scrollWithinNearest } from '../../lib/scrollWithin';
import { useStickyScrollPadding } from './useStickyScrollPadding';

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

/** In a lower window the head of a ticket scrolls away with the page. */
const STAYS_FROM = 800;

/**
 * `useStickyScrollPadding`, and the head of the ticket above the tab bar: it stays in
 * view too (`data-stays` on it) where the window is high enough and the bars together
 * leave the larger half of the workbench to what scrolls. Measured, because its height
 * depends on the ticket and on the width. Returns the measuring, as that hook does.
 */
export function useTicketHead(
  root: RefObject<HTMLElement | null>,
  head: RefObject<HTMLElement | null>,
  tabs: RefObject<HTMLElement | null>,
  zone: RefObject<HTMLElement | null>,
  deps: readonly unknown[],
): () => void {
  const measureBars = useStickyScrollPadding(root, tabs, zone, deps);
  const measure = useCallback(() => {
    measureBars();
    const el = root.current;
    if (!el || !head.current) return;
    const height = head.current.offsetHeight;
    const tabsHeight = tabs.current?.offsetHeight ?? 0;
    // With a form open the answer box is not pinned, so it covers nothing.
    const answerBox = zone.current?.dataset.pinned === 'false' ? 0 : zone.current?.offsetHeight ?? 0;
    const stays = window.innerHeight >= STAYS_FROM && height + tabsHeight + answerBox <= el.clientHeight / 2;
    head.current.dataset.stays = String(stays);
    if (tabs.current) tabs.current.style.top = stays ? `${height}px` : '';
    if (stays) el.style.scrollPaddingTop = `${height + tabsHeight}px`;
  }, [measureBars, root, head, tabs, zone]);
  useIsomorphicLayoutEffect(() => {
    if (!root.current) return;
    measure();
    if (typeof ResizeObserver !== 'function') return;
    // After the observer of the bars, which writes the padding without the head.
    const observer = new ResizeObserver(() => {
      measure();
      if (root.current && head.current?.dataset.stays === 'true') uncoverForm(root.current, zone.current);
    });
    for (const node of [root.current, head.current, tabs.current, zone.current]) if (node) observer.observe(node);
    return () => observer.disconnect();
    // As for the bars: the caller names when they may have mounted or changed.
  }, deps);
  return measure;
}

/** A form that has just opened grows when its lists arrive, and the browser then pushes its start under the head. */
function uncoverForm(root: HTMLElement, zone: HTMLElement | null): void {
  const field = document.activeElement;
  if (zone?.dataset.pinned !== 'false' || !field || !zone.contains(field)) return;
  const form = zone.querySelector<HTMLElement>('[data-testid="ticket-composer-panels"]')?.lastElementChild;
  if (!(form instanceof HTMLElement) || form.querySelector('input, select, textarea') !== field) return;
  const covered = root.getBoundingClientRect().top + (parseFloat(root.style.scrollPaddingTop) || 0);
  if (form.getBoundingClientRect().top < covered - 1) scrollWithinNearest(form);
}
