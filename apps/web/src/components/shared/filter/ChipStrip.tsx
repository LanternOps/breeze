import { useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, ChevronLeft, ChevronRight } from 'lucide-react';
import type { FilterConditionGroup } from '@breeze/shared';
import { formatNumber } from '../../../lib/i18n/format';
import { useScrollEdges } from '../OverflowTabs';
import { quickFilterOn, type HoldsOne } from './filterGroup';
import type { PartId } from './partId';
import type { QuickFilter } from './types';

const SCROLL_BUTTON = 'absolute flex h-6 w-6 items-center justify-center rounded-full border bg-background shadow-sm hover:bg-muted';

/** The one-click filters: one line that scrolls, with a fade and a button at an end that is cut off. */
export function ChipStrip({
  chips,
  filter,
  holdsOne,
  onToggle,
  idOf,
}: {
  chips: readonly QuickFilter[];
  filter: FilterConditionGroup | null;
  holdsOne: HoldsOne;
  onToggle(chip: QuickFilter): void;
  idOf: PartId;
}) {
  const { t } = useTranslation('common');
  const ref = useRef<HTMLDivElement>(null);
  // Chips that arrive, change their counts or get their mark change the width scrolled over.
  const content = chips.map((c) => `${c.label}${c.count ?? ''}${quickFilterOn(filter, c, holdsOne)}`).join('\u0000');
  const edges = useScrollEdges(ref, content);
  const scroll = (direction: -1 | 1) => {
    const el = ref.current;
    el?.scrollBy({ left: direction * Math.max(80, el.clientWidth * 0.8), behavior: 'smooth' });
  };

  return (
    <div className="relative flex min-w-0 flex-[1_999_auto] items-center">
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
              onClick={() => onToggle(chip)}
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
  );
}
