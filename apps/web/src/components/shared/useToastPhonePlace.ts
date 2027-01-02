import { useEffect, useState, type RefObject } from 'react';

/** Below Tailwind's `sm`: there a window takes the width, and the bulk bar docks to the lower edge. */
const PHONE_BELOW = 640;
const GAP = 8;
/** The row of buttons at the foot of a window, with its margin. */
const FOOT = 80;
/** An iPhone keeps a row free for its own bar at the lower edge: a docked bar can end above it. */
const HOME_ROW = 40;

export type ToastPlace = { top: string; bottom: string };

/** Where the stack covers neither the head nor the buttons of an open window, nor a docked bar. Null: where it always stands. */
function findPlace(stack: HTMLElement): ToastPlace | null {
  if (window.innerWidth >= PHONE_BELOW) return null;
  const screen = window.innerHeight;
  // The shared Dialog and Drawer; the last one lies on top.
  const panel = [...document.querySelectorAll('.dialog-panel, .drawer-panel')].at(-1);
  if (panel) {
    const rect = panel.getBoundingClientRect();
    const top = Math.max(0, rect.top);
    // The keyboard on the screen covers the lower part and leaves `innerHeight` as it is.
    const seen = Math.min(screen, window.visualViewport?.height ?? screen);
    const bottom = Math.min(seen, rect.bottom);
    const height = stack.offsetHeight;
    const room = height + 2 * GAP;
    if (top >= room) return { top: `${GAP}px`, bottom: 'auto' };
    if (seen - bottom >= room) return { top: `${Math.round(bottom + GAP)}px`, bottom: 'auto' };
    const middle = Math.min((top + bottom - height) / 2, bottom - FOOT - GAP - height);
    return { top: `${Math.round(Math.max(GAP, middle))}px`, bottom: 'auto' };
  }
  // An open dock lies over the bar and has its own rule (globals.css).
  if (document.documentElement.hasAttribute('data-toast-dock')) return null;
  for (const bar of document.querySelectorAll('[role="toolbar"], [data-selection-bar]')) {
    if (getComputedStyle(bar).position !== 'fixed') continue;
    const rect = bar.getBoundingClientRect();
    if (rect.height > 0 && rect.bottom >= screen - HOME_ROW) return { top: 'auto', bottom: `${Math.round(screen - rect.top + GAP)}px` };
  }
  return null;
}

/**
 * The place of the messages on a phone, measured: a window stands in the middle and
 * is as tall as its content, and the bar wraps to several lines. Only while a
 * message is shown.
 */
export function useToastPhonePlace(stack: RefObject<HTMLElement | null>, shown: boolean): ToastPlace | null {
  const [place, setPlace] = useState<ToastPlace | null>(null);
  useEffect(() => {
    if (!shown) return;
    let frame = 0;
    const resized = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => soon());
    const measure = () => {
      frame = 0;
      if (!stack.current) return;
      const next = findPlace(stack.current);
      setPlace((was) => (was?.top === next?.top && was?.bottom === next?.bottom ? was : next));
      // Observing what is observed already does nothing.
      for (const el of document.querySelectorAll('.dialog-panel, .drawer-panel, [role="toolbar"], [data-selection-bar]')) resized?.observe(el);
    };
    const soon = () => { frame ||= requestAnimationFrame(measure); };
    measure();
    resized?.observe(stack.current!);
    // A window or the bar comes and goes; a window taller than the screen scrolls with its layer.
    const changed = new MutationObserver(soon);
    // Not the body: a page change puts a new one in place, and the messages stay.
    changed.observe(document.documentElement, { childList: true, subtree: true });
    window.addEventListener('resize', soon);
    window.visualViewport?.addEventListener('resize', soon);
    // A window is measured smaller than it is while it comes in.
    document.addEventListener('animationend', soon);
    document.addEventListener('scroll', soon, { capture: true, passive: true });
    return () => {
      cancelAnimationFrame(frame);
      resized?.disconnect();
      changed.disconnect();
      window.removeEventListener('resize', soon);
      window.visualViewport?.removeEventListener('resize', soon);
      document.removeEventListener('animationend', soon);
      document.removeEventListener('scroll', soon, { capture: true });
      setPlace(null);
    };
  }, [stack, shown]);
  return place;
}
