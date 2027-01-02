import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, ChevronLeft, ChevronRight } from 'lucide-react';
import type { FilterConditionGroup } from '@breeze/shared';
import { formatNumber } from '../../../lib/i18n/format';
import { useScrollEdges } from '../OverflowTabs';
import { quickFilterOn, type HoldsOne } from './filterGroup';
import type { PartId } from './partId';
import type { QuickFilter } from './types';

const SCROLL_BUTTON = 'absolute flex h-6 w-6 items-center justify-center rounded-full border bg-background shadow-sm hover:bg-muted';
/** The fade at an end, with the button in it: `w-10`. */
const FADE_PX = 40;
/** What the strip asks for at most, in pixels. */
const MOST_ASKED = 320;
/** The line between the search and the chips, and the space after it: `w-px mr-2`. */
const DIVIDER_PX = 9;
/** A smooth scroll is over by then, and so is a double click. */
const SCROLL_MS = 500;

type Ends = { left: number; right: number };

/** How far the strip has to move for a chip to stand beside the fade at one end, or in the middle if it is too wide for that. */
function shiftTo(strip: Ends, chip: Ends, end: 'left' | 'right'): number {
  const width = chip.right - chip.left, shown = strip.right - strip.left;
  if (width > shown - 2 * FADE_PX && width <= shown) return (chip.left + chip.right - strip.left - strip.right) / 2;
  return end === 'left' ? chip.left - strip.left - FADE_PX : chip.right - strip.right + FADE_PX;
}

/** The one-click filters: one line that scrolls, with a fade and a button at an end that is cut off. */
export function ChipStrip({
  chips,
  filter,
  holdsOne,
  onToggle,
  asked,
  onAsk,
  divided,
  idOf,
}: {
  chips: readonly QuickFilter[];
  filter: FilterConditionGroup | null;
  holdsOne: HoldsOne;
  onToggle(chip: QuickFilter): void;
  /** The most that this bar has asked for so far, 0 before it was measured: with less, it would get lower and higher while a person types. */
  asked: number;
  onAsk(width: number): void;
  /** The search stands before the chips. */
  divided: boolean;
  idOf: PartId;
}) {
  const { t } = useTranslation('common');
  const ref = useRef<HTMLDivElement>(null);
  const roomRef = useRef<HTMLDivElement>(null);
  // Chips that arrive, change their counts or get their mark change the width scrolled over.
  const content = chips.map((c) => `${c.label}${c.count ?? ''}${quickFilterOn(filter, c, holdsOne)}`).join('\u0000');
  const edges = useScrollEdges(ref, content);
  // Beside the search the strip asks for room for the longest chip between its two buttons, or for all chips when they
  // are short; with less, what follows it takes a line of its own.
  const [all, setAll] = useState<number>();
  // Under the search the chips need no line before them. Its room stays theirs, so taking it out never brings them back up.
  const [under, setUnder] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current, room = roomRef.current;
    if (!el || !room) return undefined;
    // From chip to chip, never the strip: no chip shrinks, so the strip may take this width and it stays the same.
    const measure = () => {
      const first = el.firstElementChild, last = el.lastElementChild;
      const width = first && last ? Math.ceil(last.getBoundingClientRect().right - first.getBoundingClientRect().left) : 0;
      // A page that is hidden has no widths. It is measured when it is shown.
      if (!width) return;
      setAll(width);
      // Looked up each time: Clear draws another search box.
      const before = room.previousElementSibling;
      setUnder(before !== null && before.getBoundingClientRect().right > room.getBoundingClientRect().left);
      onAsk(Math.min(width, MOST_ASKED));
    };
    measure();
    // As the edges are: shown again, another window, another zoom.
    window.addEventListener('resize', measure);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(el);
    // The chips can change their line with the width of the row and keep their own.
    if (room.parentElement) observer?.observe(room.parentElement);
    // The web font makes the words wider.
    document.fonts?.ready.then(measure, () => {});
    return () => {
      window.removeEventListener('resize', measure);
      observer?.disconnect();
    };
    // With another room asked for they can stand on another line.
  }, [content, onAsk, asked, all]);
  // Where the strip is on its way to, for a second press before it is there.
  const way = useRef<{ to: number; timer: ReturnType<typeof setTimeout> } | null>(null);
  const afterPress = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => {
    clearTimeout(way.current?.timer);
    clearTimeout(afterPress.current);
  }, []);
  /** Whoever moves on after a press, or moves the strip, is not taken back to the chip. */
  const stayHere = () => clearTimeout(afterPress.current);
  const scroll = (direction: -1 | 1) => {
    stayHere();
    const el = ref.current;
    if (!el) return;
    const ahead = way.current ? way.current.to - el.scrollLeft : 0;
    const strip = el.getBoundingClientRect();
    const boxes = [...el.children].map((chip) => chip.getBoundingClientRect()).map(({ left, right }) => ({ left: left - ahead, right: right - ahead }));
    // The first chip that this edge cuts comes to stand beside the button at the other one.
    const cut = direction === 1 ? boxes.find((box) => box.right > strip.right - FADE_PX) : boxes.findLast((box) => box.left < strip.left + FADE_PX);
    const wanted = cut ? shiftTo(strip, cut, direction === 1 ? 'left' : 'right') : 0;
    // One that is wider than the strip stands there already, and the strip goes on by its own width.
    const left = wanted * direction > 1 ? wanted : direction * Math.max(80, el.clientWidth * 0.8);
    clearTimeout(way.current?.timer);
    const to = Math.min(Math.max(0, el.scrollLeft + ahead + left), el.scrollWidth - el.clientWidth);
    way.current = { to, timer: setTimeout(() => { way.current = null; }, SCROLL_MS) };
    el.scrollBy({ left: ahead + left, behavior: 'smooth' });
  };
  /** A browser leaves the strip where it is when the focus goes to a chip that is half in view. */
  const showWhole = (chip: Element) => {
    const el = ref.current;
    if (!el) return;
    const strip = el.getBoundingClientRect(), box = chip.getBoundingClientRect();
    if (box.left < strip.left + FADE_PX) el.scrollLeft += shiftTo(strip, box, 'left');
    else if (box.right > strip.right - FADE_PX) el.scrollLeft += shiftTo(strip, box, 'right');
  };

  const none = chips.length === 0;
  const divider = divided ? DIVIDER_PX : 0;
  const wanted = none ? asked : Math.max(asked, Math.min(all ?? MOST_ASKED, MOST_ASKED));
  const most = none ? asked : all && Math.max(asked, all);
  const room = {
    '--chips': `${wanted + divider}px`,
    '--all-chips': most ? `${most + divider}px` : 'none',
  } as CSSProperties;
  // All the room goes to the chips until each can be seen, then to the search and to the space before what follows.
  return (
    <>
    {/* Their room stays when no chip is left, also where it is a line of its own. */}
    {none ? <div className="hidden h-6 min-w-0 flex-[9999_999_auto] sm:block sm:max-w-(--all-chips) sm:basis-(--chips)" style={room} aria-hidden="true" data-testid={idOf('quick-room')} /> : (
    <div ref={roomRef} className="flex min-w-0 flex-[9999_999_auto] items-center sm:max-w-(--all-chips) sm:basis-(--chips)" style={room} onFocus={stayHere} onPointerDown={stayHere} onTouchStart={stayHere} onWheel={stayHere}>
      {divided && !under && <div className="mr-2 hidden h-5 w-px shrink-0 bg-border sm:block" aria-hidden="true" data-testid={idOf('quick-divider')} />}
      <div className="relative flex min-w-0 flex-1 items-center">
      <div
        ref={ref}
        role="group"
        aria-label={t('filterBar.quickFilters')}
        className="no-scrollbar flex w-full items-center gap-1.5 overflow-x-auto"
        data-testid={idOf('quick')}
      >
        {chips.map((chip) => {
          const on = quickFilterOn(filter, chip, holdsOne);
          return (
            <button
              key={chip.id}
              type="button"
              aria-pressed={on}
              // Not for a press: the chip would leave the finger before the click.
              onFocus={(event) => { if (event.currentTarget.matches(':focus-visible')) showWhole(event.currentTarget); }}
              onClick={(event) => {
                onToggle(chip);
                // Once the mark is drawn, and a second click can no longer meet the chip beside it.
                const pressed = event.currentTarget;
                stayHere();
                afterPress.current = setTimeout(() => { if (pressed.isConnected) showWhole(pressed); }, SCROLL_MS);
              }}
              title={chip.title}
              data-testid={idOf(`quick-${chip.id}`)}
              className={`inline-flex min-h-6 shrink-0 items-center gap-1 rounded-full border px-2.5 text-xs transition-colors max-sm:min-h-10 ${
                on ? 'border-primary bg-primary text-primary-foreground hover:bg-primary/90' : 'hover:bg-muted'
              }`}
            >
              {on && <Check className="h-3 w-3" aria-hidden="true" />}
              {chip.count === undefined ? chip.label : `${chip.label} (${formatNumber(chip.count)})`}
            </button>
          );
        })}
      </div>
      {edges.left && (
        <>
          <div className="pointer-events-none absolute inset-y-0 left-0 w-10 bg-linear-to-r from-background to-transparent" aria-hidden="true" />
          <button type="button" onClick={() => scroll(-1)} aria-label={t('filterBar.scrollLeft')} data-testid={idOf('quick-left')} className={`${SCROLL_BUTTON} left-0`}>
            <ChevronLeft className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </>
      )}
      {edges.right && (
        <>
          <div className="pointer-events-none absolute inset-y-0 right-0 w-10 bg-linear-to-l from-background to-transparent" aria-hidden="true" />
          <button type="button" onClick={() => scroll(1)} aria-label={t('filterBar.scrollRight')} data-testid={idOf('quick-right')} className={`${SCROLL_BUTTON} right-0`}>
            <ChevronRight className="h-3.5 w-3.5" aria-hidden="true" />
          </button>
        </>
      )}
      </div>
    </div>
    )}
    <div className="-ml-2 hidden flex-1 sm:block" aria-hidden="true" />
    </>
  );
}
