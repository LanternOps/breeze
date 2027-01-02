import { useState, useEffect, useCallback, useRef, useLayoutEffect, type KeyboardEvent, type RefObject } from 'react';
import { ChevronDown } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { FeatureKey } from '@breeze/shared';
import { useMediaQuery } from '@/hooks/useMediaQuery';
import MaturityBadge from './MaturityBadge';

export type OverflowTab = {
  /** Override the interactive test id without changing tab or panel IDs. */
  testId?: string;
  id: string;
  label: string;
  icon: React.ReactNode;
  dot?: boolean;
  /** Render a vertical separator before this tab */
  separator?: boolean;
  /** Tooltip text for non-obvious labels */
  title?: string;
  /** Always lives inside the "More" menu, regardless of available width.
   *  Primary (non-secondary) tabs still collapse into "More" width-first. */
  secondary?: boolean;
  /** Section header shown above this tab inside "More" (consecutive tabs
   *  sharing a group render under one header). */
  group?: string;
  /** "Needs attention" count rendered as a badge; 0/undefined renders nothing.
   *  Hidden tabs' counts are summed onto the "More" trigger. */
  count?: number;
  /** Feature maturity registry key: a beta feature shows the Beta tag after the
   *  label. Hiding a hidden feature's tab stays the caller's job. */
  feature?: FeatureKey;
};

function TabMaturityTag({ feature }: { feature?: FeatureKey }) {
  return feature ? <MaturityBadge feature={feature} variant="tag" /> : null;
}

// "Needs attention" count. Deliberately the warning token, not `primary`:
// primary is the selection colour on this strip (active underline, active
// menu item), and a count that shares it reads as "selected", not "look here".
function CountBadge({ count, testId }: { count?: number; testId?: string }) {
  if (!count || count <= 0) return null;
  return (
    <span
      data-testid={testId}
      className="ml-0.5 inline-flex min-w-5 items-center justify-center rounded-full bg-warning/15 px-1.5 py-0.5 text-xs font-semibold leading-none tabular-nums text-warning-strong"
    >
      {count > 99 ? '99+' : count}
    </span>
  );
}

// Dot on the "More" trigger: something hidden inside needs attention. A dot,
// not a number — a sum of tickets + failing monitors + compliance rules is
// not a quantity anyone can act on; the real counts sit on the items inside.
function HiddenDot({ show, testId }: { show: boolean; testId: string }) {
  if (!show) return null;
  return <span data-testid={testId} aria-hidden="true" className="ml-0.5 h-1.5 w-1.5 rounded-full bg-warning-strong" />;
}

// Stable id for a visible tab button, also used as the tab panel's
// `aria-labelledby` target by consumers that render `role="tabpanel"`
// sections (e.g. NetworkDeviceDetailPage). Matches the `data-testid` scheme
// below exactly so the two never drift apart; falls back to `tab-<id>` when
// the consumer doesn't pass a `testIdPrefix`.
export function overflowTabId(id: string, testIdPrefix?: string): string {
  return testIdPrefix ? `${testIdPrefix}${id}` : `tab-${id}`;
}

// Stable id for a tab's panel, mirroring `overflowTabId`'s scheme — used as
// the tab button's `aria-controls` target and the panel element's own `id`
// (see NetworkDeviceDetailPage's `role="tabpanel"` sections). Kept distinct
// from `overflowTabId` (rather than reusing the tab's own id) since a tab
// element and its panel are two different DOM nodes that both need an id.
export function overflowPanelId(id: string, testIdPrefix?: string): string {
  return testIdPrefix ? `${testIdPrefix}${id}-panel` : `tab-${id}-panel`;
}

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

/** How long the container's width must hold still before the strip reflows. */
const RESIZE_SETTLE_MS = 120;

export function OverflowTabs({ tabs, activeTab, onTabChange, testIdPrefix, mobileMode, ariaLabel, alwaysScroll, disabled }: {
  tabs: OverflowTab[];
  activeTab: string;
  onTabChange: (id: string) => void;
  ariaLabel?: string;
  /** Keep all primary tabs visible in a scroll strip even in a narrow desktop dock. */
  alwaysScroll?: boolean;
  /** Prevent a second selection during an async switch without losing focus. */
  disabled?: boolean;
  /** When set, each tab button (visible or inside "More") gets
   *  `data-testid={testIdPrefix + tab.id}`. Omitted by default so existing
   *  consumers are unaffected. */
  testIdPrefix?: string;
  /** `'scroll'`: below md, every primary tab stays in a horizontally
   *  scrolling, scroll-snapping strip (secondaries stay in "More") instead of
   *  collapsing by width — on a phone the width rule leaves one tab (#9028).
   *  md and up is unchanged. */
  mobileMode?: 'scroll';
}) {
  const { t } = useTranslation('common');
  const narrow = useMediaQuery('(max-width: 767px)');
  const scrollMode = alwaysScroll || (mobileMode === 'scroll' && narrow);
  const containerRef = useRef<HTMLDivElement>(null);
  const navRef = useRef<HTMLElement>(null);
  const tabWidths = useRef<number[]>([]);
  const tabButtonRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const primaryTabs = tabs.filter(t => !t.secondary);
  const secondaryTabs = tabs.filter(t => t.secondary);
  const [visibleCount, setVisibleCount] = useState(primaryTabs.length);
  const [measured, setMeasured] = useState(false);
  // True once the first pass has put a slice on screen. Every later pass
  // (webfonts settling, a count badge arriving) keeps that slice where it is
  // and measures the overflowed tabs as hidden ghosts instead, so a re-measure
  // can never flash a different tab set (#9024: 9 → 7 → 9 at 1366px).
  const [everMeasured, setEverMeasured] = useState(false);
  const ghostRef = useRef<HTMLDivElement>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);
  const moreButtonRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuItemRefs = useRef<HTMLButtonElement[]>([]);
  // Real width of the "More" trigger once it has rendered; the fallback is
  // only used on the very first measure before it exists. The old fixed
  // 120px reserve cost a whole tab of row width against a ~65px trigger.
  const moreWidthRef = useRef<number>(0);
  const [menuMaxHeight, setMenuMaxHeight] = useState<number | undefined>(undefined);

  // Re-measure whenever the primary set changes (a tab promoted out of
  // "More", a count badge appearing, the words of another language arriving) — the cached widths would otherwise be
  // stale and the visible slice could drop or duplicate a tab.
  const primaryKey = primaryTabs.map(t => `${t.id}:${t.count ?? 0}:${t.label}`).join('|');
  const lastPrimaryKey = useRef(primaryKey);
  useLayoutEffect(() => {
    if (lastPrimaryKey.current === primaryKey) return;
    lastPrimaryKey.current = primaryKey;
    setMeasured(false);
  }, [primaryKey]);

  useLayoutEffect(() => {
    const nav = navRef.current;
    if (!nav || measured) return;
    const tabButtons = (root: Element | null) =>
      root ? Array.from(root.querySelectorAll<HTMLButtonElement>(':scope > span > button, :scope > button')) : [];
    // Live tabs first, then the ghosts: together they are `primaryTabs` in order.
    const buttons = [...tabButtons(nav), ...tabButtons(ghostRef.current)];
    // Measure each tab's total width including any preceding separator
    tabWidths.current = buttons.map(b => {
      const wrapper = b.parentElement;
      if (wrapper && wrapper.tagName === 'SPAN') {
        // Wrapper with display:contents — measure the separator too if present
        const sep = wrapper.querySelector(':scope > span[aria-hidden]');
        return b.offsetWidth + (sep ? (sep as HTMLElement).offsetWidth + 8 : 0);
      }
      return b.offsetWidth;
    });
    setMeasured(true);
    setEverMeasured(true);
  }, [measured]);

  // Self-hosted webfonts (Plus Jakarta Sans, `font-display: swap`) paint the
  // very first measurement pass in the system fallback font, which reliably
  // renders each tab label a few px NARROWER than the real font. Nothing
  // else ever re-measures once `measured` flips true — the ResizeObserver
  // below only fires on the CONTAINER's own size changing, not on the
  // labels quietly growing wider once the webfont swaps in — so a cold-cache
  // load can compute "5 tabs fit" against fallback-font widths and never
  // revisit that once the swap makes them not fit, leaving the tablist to
  // overflow into horizontal scroll instead of collapsing one more tab into
  // "More" (sweep paper cut #7). Re-measuring once fonts have settled closes
  // that gap. `document.fonts` is undefined in some test/SSR environments —
  // optional-chained rather than assumed.
  useEffect(() => {
    let cancelled = false;
    document.fonts?.ready
      .then(() => {
        if (!cancelled) setMeasured(false);
      })
      .catch(() => {
        // Font loading failed outright — the fallback-font measurement
        // already taken is the best available; nothing more to do.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const computeVisible = useCallback(() => {
    const container = containerRef.current;
    if (!container || tabWidths.current.length === 0) return;
    // Widths are read in whole pixels, so each can be half a pixel more: every tab, "More" and the row.
    const ROUNDING = 0.5;
    const availableWidth = container.clientWidth - 2 * ROUNDING;
    const gap = 12;
    const moreButtonWidth = moreWidthRef.current || 80;

    let totalAll = 0;
    for (let i = 0; i < tabWidths.current.length; i++) {
      totalAll += tabWidths.current[i] + ROUNDING + (i > 0 ? gap : 0);
    }
    if (totalAll <= availableWidth && secondaryTabs.length === 0) {
      setVisibleCount(primaryTabs.length);
      return;
    }

    let total = 0;
    let fits = 0;
    for (let i = 0; i < tabWidths.current.length; i++) {
      total += tabWidths.current[i] + ROUNDING + (i > 0 ? gap : 0);
      if (total + gap + moreButtonWidth <= availableWidth) {
        fits = i + 1;
      } else {
        break;
      }
    }
    setVisibleCount(Math.max(1, fits));
  }, [primaryTabs.length, secondaryTabs.length]);

  useLayoutEffect(() => {
    if (!measured) return;
    computeVisible();
  }, [measured, computeVisible]);

  // Trailing debounce: a burst of container resizes (a scrollbar appearing
  // and vanishing while the page below loads, a sidebar animating) computes
  // ONCE on the settled width instead of stepping the strip through every
  // intermediate width (#9024). The visible count holds until then.
  useEffect(() => {
    if (!measured) return;
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === 'undefined') return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ro = new ResizeObserver(() => {
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        computeVisible();
      }, RESIZE_SETTLE_MS);
    });
    ro.observe(container);
    return () => {
      if (timer !== undefined) clearTimeout(timer);
      ro.disconnect();
    };
  }, [measured, computeVisible]);

  const edges = useScrollEdges(navRef, primaryKey, scrollMode);
  const showOpenTab = useCallback(() => {
    const nav = navRef.current;
    const open = tabButtonRefs.current[activeTab];
    if (nav && open) showInStrip(nav, open, [...nav.querySelectorAll('[role="tab"]')]);
  }, [activeTab]);

  // A deep link to #alerts, or a tab that a page opens.
  useEffect(() => {
    if (!scrollMode) return;
    showOpenTab();
  }, [scrollMode, activeTab, showOpenTab]);

  // The strip gets narrower (the "More" button comes, the phone is turned), or the tabs before the open one get wider.
  useEffect(() => { if (scrollMode) showOpenTab(); }, [scrollMode, primaryKey, showOpenTab]);
  useEffect(() => {
    const nav = navRef.current;
    if (!scrollMode || !nav || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(showOpenTab);
    ro.observe(nav);
    return () => ro.disconnect();
  }, [scrollMode, showOpenTab]);

  const closeMenu = useCallback((returnFocus: boolean) => {
    setMoreOpen(false);
    if (returnFocus) moreButtonRef.current?.focus();
  }, []);

  const openMenu = useCallback(() => {
    const trigger = moreButtonRef.current;
    if (trigger) {
      moreWidthRef.current = trigger.offsetWidth || moreWidthRef.current;
      // Constrain to the space actually below the trigger; `70vh` measured
      // from the viewport top left the panel's box hanging off the bottom.
      const bottom = trigger.getBoundingClientRect().bottom;
      setMenuMaxHeight(Math.max(160, window.innerHeight - bottom - 16));
    }
    setMoreOpen(true);
  }, []);

  useEffect(() => {
    if (!moreOpen) return;
    const handleClick = (e: MouseEvent) => {
      if (moreRef.current && !moreRef.current.contains(e.target as Node)) {
        closeMenu(false);
      }
    };
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [moreOpen, closeMenu]);

  // Secondary tabs are pinned into "More"; primaries spill in after them
  // when the row is too narrow. Before the FIRST measurement every primary is
  // rendered (invisibly) so its width can be read; later passes measure the
  // spilled ones as ghosts (`ghostTabs`) and leave the live slice alone. In
  // the phone scroll strip every primary is always rendered (no ghosts).
  const showAllPrimaries = scrollMode || !everMeasured;
  const visibleTabs = showAllPrimaries ? primaryTabs : primaryTabs.slice(0, visibleCount);
  const ghostTabs = !scrollMode && everMeasured && !measured ? primaryTabs.slice(visibleCount) : [];
  // Overflow is ordered group-first (groups in the order they first appear in
  // `tabs`, ungrouped first), so a primary that spilled for width lands in
  // its own section of "More" instead of forming a stray run at the top that
  // repeats the group headers below it.
  const overflowIds = new Set([...primaryTabs.slice(showAllPrimaries ? primaryTabs.length : visibleCount), ...secondaryTabs].map(t => t.id));
  const groupOrder = new Map<string, number>();
  for (const tab of tabs) {
    if (tab.group && !groupOrder.has(tab.group)) groupOrder.set(tab.group, groupOrder.size);
  }
  const overflowTabs = tabs
    .filter(t => overflowIds.has(t.id))
    .map((t, i) => ({ t, i }))
    .sort((a, b) => {
      const ga = a.t.group ? groupOrder.get(a.t.group)! : -1;
      const gb = b.t.group ? groupOrder.get(b.t.group)! : -1;
      return ga - gb || a.i - b.i;
    })
    .map(({ t }) => t);
  const hiddenNeedsAttention = overflowTabs.some(t => t.id !== activeTab && (t.count ?? 0) > 0);
  const activeInOverflow = overflowTabs.some(t => t.id === activeTab);
  const activeOverflowTab = overflowTabs.find(t => t.id === activeTab);
  // Roving tabindex normally lands on whichever visible tab is active. When
  // the active tab has been pushed into the "More" overflow instead, none of
  // the visible tabs would get tabIndex 0 — a keyboard user tabbing to the
  // tablist would land nowhere reachable. Fall back to the first visible tab
  // in that case so the tablist always has exactly one stop in the Tab order.
  const rovingTabId = visibleTabs.some(t => t.id === activeTab) ? activeTab : visibleTabs[0]?.id;

  // APG menu pattern: opening moves focus to the active item (or the first),
  // arrows wrap, Home/End jump, Escape closes and hands focus back.
  useEffect(() => {
    if (!moreOpen) return;
    const items = menuItemRefs.current.filter(Boolean);
    const activeIndex = overflowTabs.findIndex(t => t.id === activeTab);
    (items[activeIndex >= 0 ? activeIndex : 0] ?? items[0])?.focus();
  }, [moreOpen]); // run on open only — the item list is stable while open

  const handleMenuKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>) => {
      const items = menuItemRefs.current.filter(Boolean);
      if (items.length === 0) return;
      const current = items.indexOf(document.activeElement as HTMLButtonElement);
      let next: number | null = null;
      switch (event.key) {
        case 'ArrowDown': next = (current + 1) % items.length; break;
        case 'ArrowUp': next = (current - 1 + items.length) % items.length; break;
        case 'Home': next = 0; break;
        case 'End': next = items.length - 1; break;
        case 'Escape':
          event.preventDefault();
          // The menu takes this Escape: a dialog around the strip stays open.
          event.stopPropagation();
          closeMenu(true);
          return;
        case 'Tab':
          closeMenu(false);
          return;
        default:
          return;
      }
      event.preventDefault();
      items[next]?.focus();
    },
    [closeMenu],
  );

  // Measure the trigger whenever it is on screen so the next width pass uses
  // its real size rather than the bootstrap fallback.
  useLayoutEffect(() => {
    const w = moreButtonRef.current?.offsetWidth;
    if (w && w !== moreWidthRef.current) {
      moreWidthRef.current = w;
      computeVisible();
    }
  });

  // The host may refuse a change, or ask first (unsaved text): until it shows
  // another tab, the focus is on the open one. A question that opens notes that
  // tab as the place to return to.
  const focusOpenTab = useCallback(() => {
    tabButtonRefs.current[activeTab]?.focus({ preventScroll: true });
  }, [activeTab]);

  // Focus that is in the strip follows the open tab, whenever the host accepts.
  // Not a layout effect: a dialog that closes with the change gives the focus
  // back in the cleanup of its effect, which runs before this.
  useEffect(() => {
    if (navRef.current?.contains(document.activeElement)) tabButtonRefs.current[activeTab]?.focus();
  }, [activeTab]);

  // Roving tabindex across the VISIBLE tabs only (ARIA tabs pattern, "automatic
  // activation" variant): arrowing changes both focus and selection, matching
  // the click behavior the hash-driven pages already have. Overflow tabs sit
  // behind the "More" menu and aren't part of this roving sequence — they're
  // reached like any other menu, via Tab to the trigger then into its items.
  const handleTabKeyDown = useCallback(
    (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      // With a modifier the key is the browser's: Alt+Left is Back.
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      event.preventDefault();
      if (disabled) return;
      const count = visibleTabs.length;
      let nextIndex = index;
      if (event.key === 'ArrowRight') nextIndex = (index + 1) % count;
      else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + count) % count;
      else if (event.key === 'Home') nextIndex = 0;
      else if (event.key === 'End') nextIndex = count - 1;
      const nextTab = visibleTabs[nextIndex];
      if (!nextTab) return;
      focusOpenTab();
      onTabChange(nextTab.id);
    },
    [visibleTabs, onTabChange, disabled, focusOpenTab],
  );

  const tabClass = (isActive: boolean) =>
    `flex items-center gap-2 whitespace-nowrap border-b-2 px-1 py-3 text-sm font-medium transition ${
      isActive
        ? 'border-primary text-primary'
        : 'border-transparent text-muted-foreground hover:border-muted-foreground hover:text-foreground'
    }`;

  return (
    <div ref={containerRef} className="relative border-b">
      {/* The "More" trigger is a menu-disclosure button, not a tab, so it
          must sit as a sibling of the tablist rather than inside it — a
          role="tablist" is only allowed to contain role="tab" children
          (axe: aria-required-children). */}
      <div className={`-mb-px flex items-center gap-3 ${everMeasured || scrollMode ? '' : 'invisible'}`}>
        <nav
          ref={navRef as React.RefObject<HTMLElement>}
          role="tablist"
          aria-label={ariaLabel}
          className={
            scrollMode
              ? `flex min-w-0 flex-1 snap-x snap-mandatory items-center gap-3 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden ${edgeShade(edges)}`
              : 'flex items-center gap-3'
          }
        >
          {visibleTabs.map((tab, index) => {
            const isActive = activeTab === tab.id;
            const tabId = overflowTabId(tab.id, testIdPrefix);
            return (
              <span key={tab.id} className="contents">
                {tab.separator && <span className="mx-1 h-5 w-px bg-border" aria-hidden="true" />}
                <button
                  type="button"
                  id={tabId}
                  role="tab"
                  aria-selected={isActive}
                  aria-disabled={disabled || undefined}
                  // Consumers mount only the ACTIVE tab's panel (a hash-driven
                  // `activeTab === id && <div role="tabpanel" .../>` per tab,
                  // e.g. ConfigPolicyDetailPage / NetworkDeviceDetailPage) — an
                  // inactive tab's panel doesn't exist in the DOM at all, so
                  // pointing its aria-controls at that id would dangle (axe
                  // aria-valid-attr-value: #7179). Only the active tab's
                  // aria-controls can resolve to anything real.
                  aria-controls={isActive ? overflowPanelId(tab.id, testIdPrefix) : undefined}
                  tabIndex={tab.id === rovingTabId ? 0 : -1}
                  title={tab.title}
                  data-testid={tab.testId ?? (testIdPrefix ? `${testIdPrefix}${tab.id}` : undefined)}
                  ref={(el) => { tabButtonRefs.current[tab.id] = el; }}
                  onClick={(e) => {
                    if (disabled) return;
                    if (document.activeElement === e.currentTarget) focusOpenTab();
                    onTabChange(tab.id);
                  }}
                  onKeyDown={(e) => handleTabKeyDown(e, index)}
                  className={`${tabClass(isActive)} ${scrollMode ? 'shrink-0 snap-start focus-visible:ring-inset' : ''} focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring`}
                >
                  {tab.icon}
                  {tab.label}
                  <TabMaturityTag feature={tab.feature} />
                  <CountBadge count={tab.count} testId={testIdPrefix ? `${testIdPrefix}${tab.id}-count` : undefined} />
                  {tab.dot && <span className="h-2 w-2 rounded-full bg-green-500" />}
                </button>
              </span>
            );
          })}
        </nav>
        {overflowTabs.length > 0 && (
          <div ref={moreRef} className="relative">
            <button
              ref={moreButtonRef}
              type="button"
              // The closed menu unmounts its items. Its trigger displays the
              // active tab's label, so it owns that label id until reopened.
              id={!moreOpen && activeOverflowTab ? overflowTabId(activeOverflowTab.id, testIdPrefix) : undefined}
              data-testid={testIdPrefix ? `${testIdPrefix}more` : undefined}
              aria-haspopup="menu"
              aria-expanded={moreOpen}
              onClick={() => (moreOpen ? closeMenu(false) : openMenu())}
              onKeyDown={(e) => {
                if (e.key === 'ArrowDown' && !moreOpen) { e.preventDefault(); openMenu(); }
                if (e.key === 'Escape' && moreOpen) { e.preventDefault(); e.stopPropagation(); closeMenu(true); }
              }}
              className={`${tabClass(activeInOverflow)} focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring`}
            >
              {activeInOverflow && activeOverflowTab ? (
                <>{activeOverflowTab.icon} {activeOverflowTab.label}<TabMaturityTag feature={activeOverflowTab.feature} /><CountBadge count={activeOverflowTab.count} /></>
              ) : (
                <>{t('shared.more')}</>
              )}
              <HiddenDot show={hiddenNeedsAttention} testId={`${testIdPrefix ?? ''}overflow-tabs-hidden-dot`} />
              <ChevronDown aria-hidden="true" className={`h-3.5 w-3.5 transition ${moreOpen ? 'rotate-180' : ''}`} />
            </button>
            {moreOpen && (
              <div
                ref={menuRef}
                role="menu"
                aria-label={t('shared.more')}
                onKeyDown={handleMenuKeyDown}
                style={menuMaxHeight ? { maxHeight: `${menuMaxHeight}px` } : undefined}
                className="absolute right-0 top-full z-20 mt-1 min-w-[240px] overflow-y-auto rounded-md border bg-card py-1 shadow-lg"
              >
                {overflowTabs.map((tab, index) => (
                  <span key={tab.id} className="contents">
                  {tab.group && tab.group !== overflowTabs[index - 1]?.group && (
                    <div
                      data-overflow-group={tab.group}
                      className={`px-4 pb-1 pt-2 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground ${index > 0 ? 'mt-1 border-t' : ''}`}
                    >
                      {tab.group}
                    </div>
                  )}
                  <button
                    id={overflowTabId(tab.id, testIdPrefix)}
                    ref={(el) => { if (el) menuItemRefs.current[index] = el; else delete menuItemRefs.current[index]; }}
                    type="button"
                    role="menuitem"
                    aria-current={activeTab === tab.id ? 'true' : undefined}
                    aria-disabled={disabled || undefined}
                    tabIndex={-1}
                    title={tab.title}
                    data-testid={tab.testId ?? (testIdPrefix ? `${testIdPrefix}${tab.id}` : undefined)}
                    onClick={() => {
                      if (disabled) return;
                      onTabChange(tab.id);
                      closeMenu(true);
                    }}
                    className={`flex w-full items-center gap-2 px-4 py-2 text-left text-sm transition focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring ${
                      activeTab === tab.id
                        ? 'bg-primary/10 text-primary'
                        : 'text-muted-foreground hover:bg-muted hover:text-foreground'
                    }`}
                  >
                    {tab.icon}
                    {tab.label}
                    <TabMaturityTag feature={tab.feature} />
                    <CountBadge count={tab.count} testId={testIdPrefix ? `${testIdPrefix}${tab.id}-count` : undefined} />
                    {tab.dot && <span className="h-2 w-2 rounded-full bg-green-500" />}
                  </button>
                  </span>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
      {ghostTabs.length > 0 && (
        // Measurement-only copies of the spilled tabs (see `everMeasured`):
        // out of flow, invisible, hidden from AT and focus, and gone again in
        // the same layout pass that reads them.
        <div
          ref={ghostRef}
          aria-hidden="true"
          className="pointer-events-none invisible absolute left-0 top-0 flex items-center gap-3 whitespace-nowrap"
        >
          {ghostTabs.map((tab) => (
            <span key={tab.id} className="contents">
              {tab.separator && <span className="mx-1 h-5 w-px bg-border" aria-hidden="true" />}
              <button type="button" tabIndex={-1} className={tabClass(activeTab === tab.id)}>
                {tab.icon}
                {tab.label}
                <TabMaturityTag feature={tab.feature} />
                <CountBadge count={tab.count} />
                {tab.dot && <span className="h-2 w-2 rounded-full bg-green-500" />}
              </button>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
