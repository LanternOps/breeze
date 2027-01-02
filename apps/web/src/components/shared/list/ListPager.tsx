import { useEffect, useId } from 'react';
import type { JSX } from 'react';
import { ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { LIST_PAGE_SIZES, type ListPageSize } from '@breeze/shared';
import { formatNumber } from '@/lib/i18n/format';

/** Page numbers to show: first, last, current ±1; a gap of 2+ pages becomes an ellipsis. */
export function pageItems(current: number, last: number): Array<number | 'ellipsis'> {
  const wanted = new Set<number>([1, last]);
  for (let p = current - 1; p <= current + 1; p += 1) {
    if (p >= 1 && p <= last) wanted.add(p);
  }
  const sorted = [...wanted].sort((a, b) => a - b);
  const items: Array<number | 'ellipsis'> = [];
  sorted.forEach((p, i) => {
    if (i > 0) {
      const gap = p - sorted[i - 1] - 1;
      if (gap === 1) items.push(p - 1);
      else if (gap >= 2) items.push('ellipsis');
    }
    items.push(p);
  });
  return items;
}

export function lastPage(total: number, pageSize: number): number {
  return Math.max(1, Math.ceil(total / pageSize));
}

export interface ListPagerProps {
  page: number;
  pageSize: ListPageSize;
  /** null = the source did not count. */
  total: number | null;
  pageRowCount: number;
  /** False when the page could not be read: the pager names the page, and no range of rows. Absent: true. */
  rowsShown?: boolean;
  onPageChange(page: number): void;
  onPageSizeChange(size: ListPageSize): void;
  /** With one size there is nothing to choose, and no choice is drawn. */
  pageSizes?: readonly ListPageSize[];
  /** True while a page is read: the pager stays and does nothing. */
  busy?: boolean;
  /** False where the list around it says the range itself: a screen reader hears it once. Absent: true. */
  announces?: boolean;
  testId: string;
}

const NAV_BUTTON =
  'inline-flex h-9 min-w-9 items-center justify-center rounded-md border bg-background px-2 text-sm font-medium hover:bg-muted aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-disabled:hover:bg-background';
const CURRENT_BUTTON =
  'inline-flex h-9 min-w-9 items-center justify-center rounded-md border border-primary bg-primary px-2 text-sm font-medium text-primary-foreground hover:bg-primary/90 aria-disabled:cursor-not-allowed aria-disabled:opacity-50';

export function ListPager({
  page,
  pageSize,
  total,
  pageRowCount,
  rowsShown = true,
  onPageChange,
  onPageSizeChange,
  pageSizes = LIST_PAGE_SIZES,
  busy,
  announces = true,
  testId,
}: ListPagerProps): JSX.Element {
  const { t } = useTranslation('common');
  const sizeId = useId();
  const known = total !== null;
  const last = known ? lastPage(total, pageSize) : null;
  const pastEnd = known && last !== null && page > last;

  useEffect(() => {
    if (pastEnd && last !== null) onPageChange(last);
    // `onPageChange` is left out on purpose: only the transition into "past the
    // end" matters, and a parent may pass a new handler on every render.
  }, [pastEnd, last]);

  const empty = known && total === 0;
  const atStart = page <= 1 || empty;
  const atEnd = empty || (known ? page >= (last as number) : pageRowCount < pageSize);

  // Never `disabled`: the pressed button keeps the focus when it leads nowhere any more.
  const button = (off: boolean, press: () => void) => ({
    'aria-disabled': off || busy || undefined,
    onClick: () => { if (!off && !busy) press(); },
  });

  let rangeText: string | null = null;
  if (known && total > 0 && rowsShown) {
    const from = Math.min((page - 1) * pageSize + 1, total);
    const to = Math.min(page * pageSize, total);
    rangeText = t('list.pager.range', {
      from: formatNumber(from),
      to: formatNumber(to),
      total: formatNumber(total),
    });
  } else if (!known || !rowsShown) {
    rangeText = t('list.pager.pageOnly', { page: formatNumber(page) });
  }

  return (
    <nav
      aria-label={t('list.pager.label')}
      className="flex flex-wrap items-center justify-between gap-2 border-t px-3 py-2 text-sm"
    >
      {/* Always there: a region that comes together with its words is not read out, a change in it is. */}
      <span role={announces ? 'status' : undefined}>
        {rangeText !== null && (
          <span className="text-muted-foreground tabular-nums" data-testid={`${testId}-range`}>
            {rangeText}
          </span>
        )}
      </span>
      <div className="flex flex-wrap items-center gap-2 print:hidden">
        <div className="flex flex-wrap items-center gap-1">
          <button
            type="button"
            className={NAV_BUTTON}
            aria-label={t('list.pager.first')}
            {...button(atStart, () => onPageChange(1))}
            data-testid={`${testId}-first`}
          >
            <ChevronsLeft className="h-4 w-4" aria-hidden="true" />
          </button>
          <button
            type="button"
            className={NAV_BUTTON}
            aria-label={t('list.pager.previous')}
            {...button(atStart, () => onPageChange(page - 1))}
            data-testid={`${testId}-prev`}
          >
            <ChevronLeft className="h-4 w-4" aria-hidden="true" />
          </button>
          {known &&
            !empty &&
            pageItems(page, last as number).map((item, i) =>
              item === 'ellipsis' ? (
                <span key={`e${i}`} aria-hidden="true" className="px-1 text-muted-foreground">
                  …
                </span>
              ) : (
                <button
                  key={item}
                  type="button"
                  className={item === page ? CURRENT_BUTTON : NAV_BUTTON}
                  aria-label={t('list.pager.goTo', { page: formatNumber(item) })}
                  aria-current={item === page ? 'page' : undefined}
                  {...button(false, () => onPageChange(item))}
                  data-testid={`${testId}-page-${item}`}
                >
                  {formatNumber(item)}
                </button>
              ),
            )}
          <button
            type="button"
            className={NAV_BUTTON}
            aria-label={t('list.pager.next')}
            {...button(atEnd, () => onPageChange(page + 1))}
            data-testid={`${testId}-next`}
          >
            <ChevronRight className="h-4 w-4" aria-hidden="true" />
          </button>
          {known && (
            <button
              type="button"
              className={NAV_BUTTON}
              aria-label={t('list.pager.last')}
              {...button(atEnd, () => onPageChange(last as number))}
              data-testid={`${testId}-last`}
            >
              <ChevronsRight className="h-4 w-4" aria-hidden="true" />
            </button>
          )}
        </div>
        {pageSizes.length > 1 && (
        <label htmlFor={sizeId} className="flex items-center gap-2 text-muted-foreground">
          <span>{t('list.pager.pageSize')}</span>
          <select
            id={sizeId}
            className="h-9 rounded-md border bg-background px-2 text-sm text-foreground"
            value={pageSize}
            aria-disabled={busy || undefined}
            onChange={(e) => { if (!busy) onPageSizeChange(Number(e.target.value) as ListPageSize); }}
            data-testid={`${testId}-size`}
          >
            {pageSizes.map((size) => (
              <option key={size} value={size}>
                {size}
              </option>
            ))}
          </select>
        </label>
        )}
      </div>
    </nav>
  );
}
