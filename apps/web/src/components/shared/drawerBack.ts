import { useEffect, useRef } from 'react';
import { URL_CHANGE_EVENT, markHistoryEntry, seedRouterHistoryState } from '@/lib/replaceUrl';
import { claimSamePageHistory } from '@/lib/samePageHistory';
import { ownStepEnds, ownStepStarts } from '@/lib/unsavedWork';

/**
 * Below Tailwind's `sm` a drawer covers the whole page, and a person presses
 * Back to leave it. Each drawer that is opened there has one entry in the
 * history, and Back from it presses the close button of the drawer.
 *
 * An entry names in its state the address under each drawer that was open on it
 * (`MARK`), and so says how many there were. So the entries never have to be
 * matched with the drawers: whenever one opens or closes, `settle` adds or takes
 * away what is too few or too many. It also takes away an entry that a reload,
 * or Back from another page, came upon without its drawer: see `settleAtLoad`.
 *
 * Back gives the entry back first and then closes the drawer, so that there is
 * one way to close it: whether it asks about typed text, may not close now, or
 * writes an address, nothing has to be told apart.
 */
const MARK = 'breezeDrawers';
const PHONE = '(max-width: 639.98px)';
/** A browser that lost the entry goes nowhere and says nothing. Then the next Back is the person's again. */
const STEP_MS = 1000;
/** How long after a page wrote its address a drawer counts as opened by that. */
const OPENS_MS = 200;

const open: { close: () => void }[] = [];
const address = () => location.pathname + location.search;
const addressesUnder = (): string[] => ((history.state as Record<string, unknown> | null)?.[MARK] as string[] | undefined) ?? [];
const onEntry = (): number => addressesUnder().length;
const announce = () => { window.dispatchEvent(new CustomEvent(URL_CHANGE_EVENT)); };

/** The entry as everyone has heard of it. `location.hash = …` adds another one at once, and its `hashchange` comes later. */
let known = { page: '', href: '', under: [] as string[] };
const learnEntry = () => { known = { page: address(), href: location.href, under: addressesUnder() }; };

/** An entry that the page has just added, as a list does that writes its open row into the hash: it is that of the drawer. */
let added: { under: string[] } | null = null;
let adding = false;
function noteAdded(event: Event): void {
  const { navigationType, from } = event as Event & { navigationType?: string; from?: { url: string | null } };
  const before = from?.url;
  if (adding || navigationType !== 'push' || !before) return;
  const { pathname, search } = new URL(before);
  if (pathname + search !== address()) return;
  const mine = { under: [...known.under, before] };
  added = mine;
  setTimeout(() => { if (added === mine) added = null; }, OPENS_MS);
}

function addEntry(under: string[], href = location.href): void {
  adding = true;
  seedRouterHistoryState();
  history.pushState({ ...history.state, [MARK]: under }, '', href);
  adding = false;
  announce();
}

/** A step of our own is under way: what happens at its end. */
let stepping: (() => void) | null = null;
/** Where it began, if that entry has no state: a hash that the page has just written plainly. */
let plainFrom: string | null = null;
let arrival = Promise.resolve();
/** The next page loads; the entries are gone already and stay so. */
let leaving = false;

function stepBack(steps: number, then = () => {}): void {
  arrival = new Promise((done) => {
    const arrived = () => { clearTimeout(timer); ownStepEnds(); then(); done(); };
    const timer = setTimeout(() => {
      if (stepping === arrived) {
        stepping = null;
        ownStepEnds();
      }
      done();
    }, STEP_MS);
    stepping = arrived;
    plainFrom = history.state ? null : location.href;
    ownStepStarts();
    history.go(-steps);
  });
}

/**
 * `written`: the closing drawer may have written an address, which belongs to the page under it. `asEntry`: it wrote
 * it as an entry of its own (`location.hash = …`). Left there, Back would open the drawer again, and again.
 */
function settle(written?: string, asEntry = false): void {
  if (stepping || leaving) return;
  const entries = asEntry ? known.under : addressesUnder();
  const tooMany = entries.length - open.length;
  if (tooMany > 0) {
    const under = entries[open.length];
    stepBack(tooMany + (asEntry ? 1 : 0), () => {
      if (written && written !== under && location.href === under) history.replaceState(history.state, '', written);
      settle(written);
    });
    return;
  }
  if (tooMany < 0 && added && added.under.length === open.length) {
    markHistoryEntry({ [MARK]: added.under });
    added = null;
    announce();
  }
  while (onEntry() < open.length) addEntry([...addressesUnder(), location.href]);
}

/**
 * The page came upon its entry by a load. A drawer that the address names may still wait for its request, so an entry
 * with another address than the one under it stays, and is there when the drawer opens. The others have lost theirs.
 */
function settleAtLoad(): void {
  if (stepping || leaving) return;
  const addresses = [...addressesUnder(), location.href];
  let keep = onEntry();
  while (keep > open.length && addresses[keep] === addresses[keep - 1]) keep -= 1;
  if (keep < onEntry()) stepBack(onEntry() - keep, settleAtLoad);
  else if (keep <= open.length) settle();
}

/**
 * Back or Forward. A hash that the page writes comes here as well, without a state; an entry under a drawer has one.
 * True: it was a step between the page and its drawers, and no one else hears of it.
 */
function onStep({ state }: PopStateEvent): boolean {
  // The entry under the drawer may have no state either, if a plain link made it. What is told of the hash that the page
  // wrote before the step is no arrival: that entry has got its state by now, or is the one that the step began on.
  if (stepping && (state || (!history.state && location.href !== plainFrom))) {
    const arrived = stepping;
    stepping = null;
    arrived();
    announce();
  } else if (!state || address() !== known.page || onEntry() === open.length) {
    return false;
  } else if (onEntry() > open.length) {
    // Forward to a drawer that is closed, or Back to one from an entry that the page added.
    settle();
    announce();
  } else {
    const back = known.under.length === open.length;
    if (back) addEntry(known.under, known.href);
    else settle();
    open.at(-1)?.close();
  }
  return true;
}

/** A link in a drawer: the next page takes the place of the drawer in the history. */
function onLeave(event: Event): void {
  const next = event as Event & { navigationType?: string; loader?: () => Promise<void>; signal?: AbortSignal };
  if (next.navigationType === 'traverse' || onEntry() === 0 || !next.loader) return;
  const load = next.loader;
  const stay = () => {
    leaving = false;
    // Stopped by Back to another page: its address is there already, and the drawer goes with this one.
    if (address() === known.page) settle();
  };
  next.loader = async () => {
    leaving = true;
    next.signal?.addEventListener('abort', stay, { once: true });
    // The press may have closed the drawer, too: that step comes first.
    await arrival;
    if (onEntry() > 0) {
      stepBack(onEntry());
      await arrival;
    }
    await load();
    // The browser loads the page instead. It may turn out to be a file, or the person stays.
    if (next.defaultPrevented) setTimeout(stay, STEP_MS);
  };
}

if (typeof window !== 'undefined') {
  learnEntry();
  claimSamePageHistory(onStep, { first: true });
  window.addEventListener(URL_CHANGE_EVENT, learnEntry);
  window.addEventListener('hashchange', learnEntry);
  (window as { navigation?: EventTarget }).navigation?.addEventListener('currententrychange', noteAdded);
  document.addEventListener('astro:before-preparation', onLeave);
  document.addEventListener('astro:after-swap', () => { leaving = false; learnEntry(); });
  document.addEventListener('astro:page-load', settleAtLoad);
  // The browser put the page back as it was.
  window.addEventListener('pageshow', (event) => { if (event.persisted) { leaving = false; settle(); } });
  // After the effects of the first render: a drawer that the address opens keeps the entry it had.
  setTimeout(settleAtLoad);
}

/**
 * Some lists keep their open row in the address and add an entry for it, with a mark `…Opened` (useEdrList,
 * useDeviceDetails). Back closes that drawer already, and closing it steps back: a second entry would be one too many.
 * Asked when all effects of the render have run: a list may set the mark in one, and its own come after the drawer's.
 */
const pageHasItsOwn = (): boolean => Object.entries((history.state ?? {}) as Record<string, unknown>)
  .some(([mark, id]) => /Opened$/.test(mark) && (id === true || (typeof id === 'string' && location.hash.includes(id))));
let onItsOwn = false;

/** Back closes the drawer on a phone. `close` is what its close button does. */
export function useBackCloses(isOpen: boolean, close: () => void): void {
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => {
    if (!isOpen || !window.matchMedia?.(PHONE).matches) return;
    const drawer = { close: () => latest.current() };
    let own = false;
    open.push(drawer);
    queueMicrotask(() => {
      if (!onItsOwn && open.includes(drawer) && pageHasItsOwn()) {
        own = onItsOwn = true;
        open.splice(open.indexOf(drawer), 1);
      }
      settle();
    });
    return () => {
      if (own) {
        onItsOwn = false;
        return;
      }
      open.splice(open.indexOf(drawer), 1);
      // The entry of the drawer was there, and another one is now: see `settle`.
      const asEntry = known.under.length > 0 && onEntry() === 0 && location.href !== known.href;
      // One drawer may take the place of another in the same render.
      queueMicrotask(() => settle(location.href, asEntry));
    };
  }, [isOpen]);
}
