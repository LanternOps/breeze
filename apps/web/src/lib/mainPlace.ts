import { MAIN_ID } from './mainFocus';
import { URL_CHANGE_EVENT } from './replaceUrl';

/** The places of the last pages, for this tab and until it is loaded as a whole. */
const MAX_PLACES = 50;
/** How long after the page is there its rows may still come. */
const WAIT_MS = 3000;
/** What a person does to go on by themselves: the page is theirs from then. */
const PERSON = ['wheel', 'touchstart', 'keydown', 'pointerdown', 'click'] as const;

type Change = Event & { navigationType?: string; signal?: AbortSignal };

const main = () => document.getElementById(MAIN_ID);
/** What a page marks with `data-main-place`: the box in it that scrolls in place of `<main>`, or beside it on a phone. */
const box = () => main()?.querySelector<HTMLElement>('[data-main-place]') ?? null;
/** Everything whose place is kept, in the order of `Place`. */
const PARTS = [main, box];
type Place = number[];
const placeNow = (): Place => PARTS.map((part) => part()?.scrollTop ?? 0);
const pageOf = (url: Location) => url.pathname + url.search;
/** The router's index alone is not enough: an entry made by a plain `#` gets 0 (`seedRouterHistoryState`). */
const entry = () => `${window.history.state?.index ?? 0} ${pageOf(window.location)}${window.location.hash}`;

/**
 * Scrolls `<main>` and the marked box down to their `place` as soon as they are
 * long enough, and keeps them there while the rows come. It ends when the
 * person does anything, and WAIT_MS after `loaded`; for one of the two also when
 * another part of the page scrolls it (a list that goes back to a row, a field
 * with an error: that place wins). A page that is shorter now stays at its end.
 */
function returnTo(place: Place): { end(): void; loaded(): void; running(): boolean } {
  let until = Infinity;
  let frame = 0;
  // A page can draw its box late, or another one in its place: each starts anew.
  let parts = PARTS.map((find, n) => ({ find, top: place[n] ?? 0, el: null as HTMLElement | null, last: 0 })).filter(({ top }) => top > 0);
  let running = true;
  const end = () => {
    running = false;
    cancelAnimationFrame(frame);
    for (const { el } of parts) if (el) el.style.overflowAnchor = '';
    for (const type of PERSON) window.removeEventListener(type, end, true);
  };
  const put = () => {
    if (!main() || Date.now() > until) return end();
    parts = parts.filter((part) => {
      const el = part.find();
      if (el !== part.el) {
        if (part.el) part.el.style.overflowAnchor = '';
        // Else a notice that comes above the list moves the page, as if somebody had scrolled it.
        if (el) el.style.overflowAnchor = 'none';
        part.el = el;
        part.last = el?.scrollTop ?? 0;
      }
      if (!el) return true;
      // Less than before at the very end of the page: it only became shorter.
      const atItsEnd = el.scrollTop < part.last && el.scrollTop >= el.scrollHeight - el.clientHeight - 1;
      if (Math.abs(el.scrollTop - part.last) > 1 && !atItsEnd) {
        el.style.overflowAnchor = '';
        return false;
      }
      if (Math.abs(el.scrollTop - part.top) > 1) el.scrollTop = part.top;
      part.last = el.scrollTop;
      return true;
    });
    if (parts.length === 0) return end();
    frame = requestAnimationFrame(put);
  };
  for (const type of PERSON) window.addEventListener(type, end, { capture: true, passive: true });
  put();
  return { end, loaded: () => { until = Date.now() + WAIT_MS; }, running: () => running };
}

let stopKeeping: (() => void) | null = null;

/**
 * Back and Forward bring a page back to where it stood; a page opened anew
 * starts at its top. The router does this for the window, but in the frame it
 * is `<main>` that scrolls, or a box that the page marks with `data-main-place`.
 * A step within a page (its `#`) is the page's own.
 *
 * It goes on once started, also over a page without the frame (the terminal),
 * where the part that started it is gone. What it returns ends it.
 */
export function keepMainPlace(): () => void {
  stopKeeping ??= start();
  return stopKeeping;
}

function start(): () => void {
  const places = new Map<string, Place>();
  /** The entry and the page on screen. */
  let here = entry();
  let page = pageOf(window.location);
  let left = here;
  let change: Change | null = null;
  let back: ReturnType<typeof returnTo> | null = null;
  const stop = () => {
    back?.end();
    back = null;
  };

  const learn = () => {
    // While Back loads its page the address is that page's already, and this one is still on screen.
    // A load that was given up leaves the address there, until the person comes back or goes elsewhere.
    if (change && (pageOf(window.location) !== page || !(change.signal?.aborted || change.defaultPrevented))) return;
    change = null;
    here = entry();
    page = pageOf(window.location);
  };
  const onChange = (event: Event) => {
    if ((event as Change).navigationType !== 'traverse') learn();
    change = event as Change;
  };
  const onBeforeSwap = () => {
    left = here;
    // Gone again before its rows came: the place is still the one it had.
    if (main() && !back?.running()) {
      places.delete(here);
      places.set(here, placeNow());
      if (places.size > MAX_PLACES) places.delete(places.keys().next().value!);
    }
    stop();
  };
  const onSwap = () => {
    const traversed = change?.navigationType === 'traverse';
    const pageLeft = page;
    change = null;
    learn();
    const place = places.get(here);
    // Another entry of the same page: the router drew it again for a step of its `#`.
    if (!traversed || !place?.some(Boolean) || (page === pageLeft && here !== left)) return;
    back = returnTo(place);
  };
  const onLoad = () => back?.loaded();

  const listeners = [
    [document, 'astro:before-preparation', onChange],
    [document, 'astro:before-swap', onBeforeSwap],
    [document, 'astro:after-swap', onSwap],
    [document, 'astro:page-load', onLoad],
    [window, 'hashchange', learn],
    [window, URL_CHANGE_EVENT, learn],
    // A page can rewrite its address without a word.
    [document, 'scroll', learn],
  ] as const;
  for (const [target, type, listener] of listeners) target.addEventListener(type, listener, true);
  return () => {
    stop();
    for (const [target, type, listener] of listeners) target.removeEventListener(type, listener, true);
    stopKeeping = null;
  };
}
