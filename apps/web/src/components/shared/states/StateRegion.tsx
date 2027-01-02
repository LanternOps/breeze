import { createContext, useCallback, useContext, useEffect, useMemo, useRef, type JSX, type ReactNode } from 'react';

interface StateRegionApi {
  /** Retry was pressed; `button` is what had it. */
  retryStarted(button: HTMLElement): void;
  /** A Retry is running: its loading state does not wait. */
  isRetrying(): boolean;
}

const StateRegionContext = createContext<StateRegionApi | null>(null);

/** The region a state part is drawn in, or null without one. */
export const useStateRegion = (): StateRegionApi | null => useContext(StateRegionContext);

const RETRY = '[data-state-retry]';
const LOADING = '[data-state-loading]';
// Not a heading that only stands in for a record's title.
const HEADING = 'h1:not([data-stand-in-heading]), h2, h3, h4, h5, h6, [data-state-title]';

/**
 * Sets what `el` lacks until it loses focus: a click beside a control never
 * lands on it, and the region is no extra group around the content.
 */
export function borrow(el: HTMLElement, attributes: Record<string, string>): void {
  const added = Object.keys(attributes).filter((name) => !el.hasAttribute(name));
  if (added.length === 0) return;
  for (const name of added) el.setAttribute(name, attributes[name]!);
  el.addEventListener('blur', () => added.forEach((name) => el.removeAttribute(name)), { once: true });
}

/** The dialog or drawer that `region` is in: it takes back a lost focus before the region can. */
const isWindowAround = (node: Node, region: HTMLElement): boolean =>
  node instanceof Element && node.matches('[role="dialog"][aria-modal="true"]') && node.contains(region);

/** In a window over the region, such as the question whether to discard: the person comes back from it. */
const isQuestion = (node: Node, region: HTMLElement): boolean => {
  const over = node instanceof Element ? node.closest('[role="dialog"][aria-modal="true"]') : null;
  return over !== null && !over.contains(region);
};

export interface StateRegionProps {
  /** What the region holds ("Alerts"), for screen readers: it takes focus while a retry has no heading to show. */
  label: string;
  children: ReactNode;
  className?: string;
}

/**
 * The place a read's states and its content take turns in. Keep it mounted
 * around all of them: after Retry it shows the loading state at once and keeps
 * keyboard focus, which would be lost with the button. Focus goes to a Retry
 * that is drawn again, else the region's first heading, else the region.
 */
export function StateRegion({ label, children, className }: StateRegionProps): JSX.Element {
  const ref = useRef<HTMLDivElement>(null);
  const labelRef = useRef(label);
  labelRef.current = label;
  const stopRef = useRef<(() => void) | null>(null);

  const retryStarted = useCallback((button: HTMLElement) => {
    stopRef.current?.();
    const region = ref.current;
    if (!region) return;

    const follow = () => {
      const active = document.activeElement;
      // Focus is ours to place only while nothing else has it.
      if (!active || active === document.body || active === region || isWindowAround(active, region)) {
        const target = region.querySelector<HTMLElement>(RETRY) ?? region.querySelector<HTMLElement>(HEADING) ?? region;
        if (target === region) borrow(region, { tabindex: '-1', role: 'group', 'aria-label': labelRef.current });
        else if (!target.matches(RETRY)) borrow(target, { tabindex: '-1' });
        target.focus();
      }
      if (!button.isConnected && !region.querySelector(LOADING)) stop();
    };
    // An observer, not an effect: the state may change in a child without this region rendering.
    const observer = new MutationObserver(follow);
    const movedOn = (event: Event) => {
      const to = event.target as Node;
      if (event.type === 'focusin' && isWindowAround(to, region)) follow();
      else if (!region.contains(to) && !isQuestion(to, region)) stop();
    };
    const stop = () => {
      observer.disconnect();
      document.removeEventListener('focusin', movedOn);
      document.removeEventListener('pointerdown', movedOn);
      stopRef.current = null;
    };
    observer.observe(region, { childList: true, subtree: true });
    document.addEventListener('focusin', movedOn);
    document.addEventListener('pointerdown', movedOn);
    stopRef.current = stop;
  }, []);

  useEffect(() => () => stopRef.current?.(), []);

  const api = useMemo<StateRegionApi>(
    () => ({ retryStarted, isRetrying: () => stopRef.current !== null }),
    [retryStarted],
  );
  return (
    <StateRegionContext.Provider value={api}>
      <div ref={ref} className={`focus:outline-none ${className ?? ''}`.trim()}>
        {children}
      </div>
    </StateRegionContext.Provider>
  );
}
