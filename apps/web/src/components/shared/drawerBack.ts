import { useEffect, useRef } from 'react';
import { URL_CHANGE_EVENT, seedRouterHistoryState } from '@/lib/replaceUrl';
import { claimSamePageHistory } from '@/lib/samePageHistory';

/**
 * Below Tailwind's `sm` a drawer covers the whole page, and a person presses
 * Back to leave it. Each drawer that is opened there adds one entry to the
 * history with the address of the page, and Back from it closes the drawer the
 * way its close button does.
 *
 * An entry names in its state the address under each drawer that was open on it
 * (`MARK`), and so says how many there were. So the
 * entries never have to be matched with the drawers: whenever one opens, closes
 * or refuses to close, `settle` adds or takes away what is too few or too many.
 * It also takes away an entry that a reload, or Back from another page, came
 * upon without its drawer.
 */
const MARK = 'breezeDrawers';
const PHONE = '(max-width: 639.98px)';

const open: { close: () => void }[] = [];
const addressesUnder = (): string[] => ((history.state as Record<string, unknown> | null)?.[MARK] as string[] | undefined) ?? [];
const onEntry = (): number => addressesUnder().length;

/** A step of our own is under way: what happens at its end. */
let stepping: (() => void) | null = null;
/** A browser that lost the entry goes nowhere and says nothing. Then the next Back is the person's again. */
const STEP_MS = 1000;
/** The next page loads; the entries are gone already and stay so. */
let leaving = false;
/** What `location.hash = …` leaves behind. */
const noState = (): boolean => history.state === null || history.state === undefined;
const address = () => location.pathname + location.search;
/** The entry as everyone has heard of it. `location.hash = …` adds another one at once, and its `hashchange` comes later. */
let known = { page: '', href: '', under: [] as string[] };
const learnEntry = () => { known = { page: address(), href: location.href, under: addressesUnder() }; };

function stepBack(steps: number, then: () => void, lost = () => {}): void {
  const arrived = () => { clearTimeout(timer); then(); };
  const timer = setTimeout(() => {
    if (stepping !== arrived) return;
    stepping = null;
    lost();
  }, STEP_MS);
  stepping = arrived;
  history.go(-steps);
}

/**
 * Some lists keep their open row in the address and add an entry for it, with a mark `…Opened` (useEdrList,
 * useDeviceDetails). Back closes that drawer already, and closing it steps back: a second entry would be one too many.
 */
const pageHasItsOwn = (): boolean => Object.entries((history.state ?? {}) as Record<string, unknown>)
  .some(([mark, id]) => /Opened$/.test(mark) && (id === true || (typeof id === 'string' && location.hash.includes(id))));
let onItsOwn = false;

/**
 * `written`: the closing drawer may have written an address, which belongs to the page under it. `added`: it wrote
 * it as an entry of its own (`location.hash = …`). Left there, Back would open the drawer again, and again.
 */
function settle(written?: string, added = 0): void {
  if (stepping || leaving) return;
  const entries = added ? known.under : addressesUnder();
  const tooFew = open.length - entries.length;
  if (tooFew < 0 || added) {
    const under = entries[open.length] ?? known.href;
    stepBack(Math.max(0, -tooFew) + added, () => {
      if (written && written !== under && location.href === under) history.replaceState(history.state, '', written);
      settle(written);
    });
    return;
  }
  if (tooFew <= 0) return;
  seedRouterHistoryState();
  for (let i = 0; i < tooFew; i += 1) history.pushState({ ...history.state, [MARK]: [...addressesUnder(), location.href] }, '');
  window.dispatchEvent(new CustomEvent(URL_CHANGE_EVENT));
}

/**
 * Back or Forward. A hash that the page writes comes here as well, without a state; an entry under a drawer has one.
 * True: it was a step between the page and its drawers, and no one else hears of it.
 */
function onStep({ state }: PopStateEvent): boolean {
  if (!state) return false;
  if (stepping) {
    const then = stepping;
    stepping = null;
    then();
  } else if (address() !== known.page || onEntry() === open.length) {
    return false;
  } else if (onEntry() > open.length) {
    // Forward to a drawer that is closed, or Back to one from an entry that the page added.
    settle();
  } else {
    // Before it closes: what it writes then is not known yet.
    window.dispatchEvent(new CustomEvent(URL_CHANGE_EVENT));
    open.at(-1)?.close();
    // Still open when a question is asked or it may not close now: it gets its entry back.
    setTimeout(() => settle());
    return true;
  }
  window.dispatchEvent(new CustomEvent(URL_CHANGE_EVENT));
  return true;
}

/** A link in a drawer: the next page takes the place of the drawer in the history. */
function onLeave(event: Event): void {
  const next = event as Event & { navigationType?: string; loader?: () => Promise<void>; signal?: AbortSignal };
  if (next.navigationType === 'traverse' || onEntry() === 0 || !next.loader) return;
  const load = next.loader;
  next.loader = async () => {
    leaving = true;
    next.signal?.addEventListener('abort', () => { leaving = false; settle(); }, { once: true });
    await new Promise<void>((done) => stepBack(onEntry(), done, done));
    await load();
  };
}

if (typeof window !== 'undefined') {
  learnEntry();
  claimSamePageHistory(onStep, { first: true });
  window.addEventListener(URL_CHANGE_EVENT, learnEntry);
  window.addEventListener('hashchange', learnEntry);
  document.addEventListener('astro:before-preparation', onLeave);
  document.addEventListener('astro:after-swap', () => { leaving = false; learnEntry(); });
  document.addEventListener('astro:page-load', () => settle());
  // After the effects of the first render: a drawer that the address opens keeps the entry it had.
  setTimeout(() => settle());
}

/** Back closes the drawer on a phone. `close` is what its close button does. */
export function useBackCloses(isOpen: boolean, close: () => void): void {
  const latest = useRef(close);
  latest.current = close;
  useEffect(() => {
    if (!isOpen || !window.matchMedia?.(PHONE).matches) return;
    if (!onItsOwn && pageHasItsOwn()) {
      onItsOwn = true;
      return () => { onItsOwn = false; };
    }
    const drawer = { close: () => latest.current() };
    open.push(drawer);
    queueMicrotask(() => settle());
    return () => {
      open.splice(open.indexOf(drawer), 1);
      // One drawer may take the place of another in the same render.
      const added = noState() && location.href !== known.href ? 1 : 0;
      queueMicrotask(() => settle(location.href, added));
    };
  }, [isOpen]);
}
