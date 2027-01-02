import { MAIN_ID } from './mainFocus';
import { URL_CHANGE_EVENT } from './replaceUrl';

/** The places of the last pages, for this tab and until it is loaded as a whole. */
const MAX_PLACES = 50;
/** How long after the page is there its rows may still come. */
const WAIT_MS = 3000;
/** What a person does to go on by themselves: the page is theirs from then. */
const PERSON = ['wheel', 'touchstart', 'keydown', 'pointerdown', 'click'] as const;

type Change = Event & { navigationType?: string; from?: URL; to?: URL };

const main = () => document.getElementById(MAIN_ID);
const pageOf = (url: URL | Location) => url.pathname + url.search;
/** The router's index alone is not enough: an entry made by a plain `#` gets 0 (`seedRouterHistoryState`). */
const entry = () => `${window.history.state?.index ?? 0} ${pageOf(window.location)}${window.location.hash}`;

/**
 * Scrolls `<main>` down to `top` as soon as the page is long enough, and keeps
 * it there while its rows come. It ends when the person does anything, when
 * another part of the page scrolls `<main>` (a list that goes back to a row, a
 * field with an error: that place wins), and WAIT_MS after `loaded`. A page
 * that is shorter now stays at its end.
 */
function returnTo(top: number): { end(): void; loaded(): void; running(): boolean } {
  let until = Infinity;
  let frame = 0;
  let last = main()?.scrollTop ?? 0;
  const anchored = main();
  let running = true;
  const end = () => {
    running = false;
    cancelAnimationFrame(frame);
    if (anchored) anchored.style.overflowAnchor = '';
    for (const type of PERSON) window.removeEventListener(type, end, true);
  };
  const put = () => {
    const el = main();
    if (!el || Date.now() > until) return end();
    // Less than before at the very end of the page: it only became shorter.
    const atItsEnd = el.scrollTop < last && el.scrollTop >= el.scrollHeight - el.clientHeight - 1;
    if (Math.abs(el.scrollTop - last) > 1 && !atItsEnd) return end();
    if (Math.abs(el.scrollTop - top) > 1) el.scrollTop = top;
    last = el.scrollTop;
    frame = requestAnimationFrame(put);
  };
  // Else a notice that comes above the list moves the page, as if somebody had scrolled it.
  if (anchored) anchored.style.overflowAnchor = 'none';
  for (const type of PERSON) window.addEventListener(type, end, { capture: true, passive: true });
  put();
  return { end, loaded: () => { until = Date.now() + WAIT_MS; }, running: () => running };
}

/**
 * Back and Forward bring a page back to where it stood; a page opened anew
 * starts at its top. The router does this for the window, but in the frame it
 * is `<main>` that scrolls. A step within a page (its `#`) is the page's own.
 */
export function keepMainPlace(): () => void {
  const places = new Map<string, number>();
  let here = entry();
  let change: Change | null = null;
  let back: ReturnType<typeof returnTo> | null = null;
  const stop = () => {
    back?.end();
    back = null;
  };

  // While Back loads its page the address is that page's already, and this one is still on screen.
  const learn = () => { if (!change) here = entry(); };
  const onChange = (event: Event) => {
    if ((event as Change).navigationType !== 'traverse') learn();
    change = event as Change;
  };
  const onBeforeSwap = () => {
    const el = main();
    // Gone again before its rows came: the place is still the one it had.
    if (el && !back?.running()) {
      places.delete(here);
      places.set(here, el.scrollTop);
      if (places.size > MAX_PLACES) places.delete(places.keys().next().value!);
    }
    stop();
  };
  const onSwap = () => {
    const { navigationType, from, to } = change ?? {};
    change = null;
    learn();
    const top = places.get(here);
    if (navigationType !== 'traverse' || !top || (from && to && pageOf(from) === pageOf(to))) return;
    back = returnTo(top);
  };
  const onLoad = () => back?.loaded();

  const listeners = [
    [document, 'astro:before-preparation', onChange],
    [document, 'astro:before-swap', onBeforeSwap],
    [document, 'astro:after-swap', onSwap],
    [document, 'astro:page-load', onLoad],
    [window, 'hashchange', learn],
    [window, URL_CHANGE_EVENT, learn],
  ] as const;
  for (const [target, type, listener] of listeners) target.addEventListener(type, listener);
  return () => {
    stop();
    for (const [target, type, listener] of listeners) target.removeEventListener(type, listener);
  };
}
