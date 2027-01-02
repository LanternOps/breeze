import { useEffect, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { ActionMenu, type ActionMenuItem } from '../shared/ActionMenu';
import { bulkFieldLabel, bulkFields, bulkValues, chosenBulkChange, type BulkChoice, type BulkField, type BulkLists } from './ticketBulkChange';

/** The most tickets the API changes in one request. */
export const MAX_BULK_TICKETS = 100;

interface Props {
  count: number;
  /** Selected tickets that the page shown does not hold. */
  offPage: number;
  /** Tickets on the page shown: what Select all covers. */
  shown: number;
  /** A bulk request runs. */
  running: boolean;
  /** The rows are not yet those of the page and filters chosen. */
  loading: boolean;
  /** What the values of a field are read from. */
  lists: BulkLists;
  /** One field and its new value: one press of Apply changes one field. */
  choice: BulkChoice;
  onChoice: (choice: BulkChoice) => void;
  onSelectAll: () => void;
  onApply: () => void;
  onDelete?: () => void;
  onClear: () => void;
}

const SELECT = 'h-8 max-w-[150px] rounded-md border bg-background px-2 py-1 text-sm leading-tight max-sm:h-9 max-sm:min-w-0 max-sm:max-w-none max-sm:flex-1';

/**
 * Room at the end of the page, as high as the bar while that covers the lower edge
 * of the window: what stands there can be scrolled out from under it. None where the
 * bar stands in the list, and none while an open ticket hides the list and the bar.
 */
function RoomUnderBar({ bar }: { bar: RefObject<HTMLElement | null> }) {
  const [room, setRoom] = useState<{ main: Element; height: number } | null>(null);
  useEffect(() => {
    const el = bar.current;
    const main = el?.closest('main');
    if (!el || !main) return;
    // In a low window the list is taller than the page that holds it, and ends below it.
    const page = el.closest('[data-testid="tickets-page"]');
    const measure = () => {
      const covers = getComputedStyle(el).position === 'fixed' ? el.offsetHeight : 0;
      setRoom({ main, height: covers && covers + (page ? Math.max(0, page.scrollHeight - page.clientHeight) : 0) });
    };
    measure();
    const sizes = typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
    for (const box of [el, page]) if (box) sizes?.observe(box);
    return () => sizes?.disconnect();
  }, [bar]);
  return room && room.height > 0
    ? createPortal(<div aria-hidden="true" style={{ height: room.height }} data-testid="tickets-bulk-room" />, room.main)
    : null;
}

/**
 * Slide-up bar at the bottom of the queue while rows are selected (brief §6).
 * On a phone it stands at the lower edge of the window, like `BulkBar`, in two lines:
 * the number and the menu with the rarer actions, then the change and Apply.
 */
export default function TicketBulkBar({ count, offPage, shown, running, loading, lists, choice, onChoice, onSelectAll, onApply, onDelete, onClear }: Props) {
  const { t } = useTranslation('tickets');
  const tooMany = count > MAX_BULK_TICKETS ? t('ticketsPage.bulk.tooMany', { max: MAX_BULK_TICKETS }) : undefined;
  const blocked = running ? t('ticketsPage.bulk.running') : loading ? t('ticketsPage.bulk.loading') : tooMany;
  const applyProblem = blocked ?? (chosenBulkChange(choice, lists, t) ? undefined : t('ticketsPage.bulk.chooseFirst'));
  const bar = useRef<HTMLDivElement>(null);
  const rest: ActionMenuItem[] = [
    { id: 'select-all', label: t('ticketsPage.selectAll', { count: shown }), description: loading ? blocked : undefined, disabled: loading, onSelect: onSelectAll, testId: 'tickets-bulk-menu-select-all' },
    { id: 'clear', label: t('common:list.selection.clear'), onSelect: onClear, testId: 'tickets-bulk-menu-clear' },
    ...(onDelete ? [{ id: 'delete', label: t('common:actions.delete'), description: blocked, disabled: blocked !== undefined, tone: 'destructive' as const, separatorBefore: true, onSelect: onDelete, testId: 'tickets-bulk-menu-delete' }] : []),
  ];
  return (
    // z-20: under the editor of a filter, which docks to the same edge on a phone (z-30).
    // Reuses the global fade-up keyframes (translate-y + fade) at 180ms ease-out.
    <div
      ref={bar}
      data-selection-bar=""
      className="absolute inset-x-0 bottom-0 z-10 border-t bg-background px-3 py-2 shadow-[0_-4px_12px_-6px_rgba(0,0,0,0.15)] max-sm:fixed max-sm:z-20 max-sm:px-4 animate-[fade-up_0.18s_ease-out_both]"
      data-testid="tickets-bulk-bar"
    >
      <div className="flex flex-wrap items-center gap-2">
        {/* One line of its own with the menu on a phone; on a wide screen the parts stand in the row. */}
        <div className="flex min-w-0 items-center gap-2 max-sm:basis-full">
          <span className="text-sm font-medium tabular-nums">{t('ticketsPage.selectedCount', { count })}</span>
          {offPage > 0 && (
            <span className="min-w-0 text-sm tabular-nums text-muted-foreground max-sm:text-xs" data-testid="tickets-bulk-off-page">{t('ticketsPage.notOnThisPage', { count: offPage })}</span>
          )}
          <div className="ml-auto sm:hidden">
            <ActionMenu label={t('common:list.bulk.more')} items={rest} testId="tickets-bulk-more" />
          </div>
        </div>
        <button
          type="button"
          // Union, not replace: selections on other pages and tabs must survive.
          onClick={onSelectAll}
          disabled={loading}
          title={loading ? t('ticketsPage.bulk.loading') : undefined}
          data-testid="tickets-bulk-select-all"
          className="text-sm text-primary-ink hover:underline max-sm:hidden disabled:cursor-not-allowed disabled:opacity-50"
        >
          {t('ticketsPage.selectAll', { count: shown })}
        </button>
        <select
          value={choice.field}
          onChange={(e) => onChoice({ field: e.target.value as BulkField | '', value: '' })}
          aria-label={t('ticketsPage.bulk.fieldAria')}
          data-testid="tickets-bulk-field"
          className={SELECT}
        >
          <option value="">{t('ticketsPage.bulk.field')}</option>
          {bulkFields(lists).map((field) => (
            <option key={field} value={field}>{bulkFieldLabel(field, t)}</option>
          ))}
        </select>
        {choice.field && (
          <select
            // Another field is another control: nothing of the last list stays in it.
            key={choice.field}
            value={choice.value}
            onChange={(e) => onChoice({ ...choice, value: e.target.value })}
            aria-label={t('ticketsPage.bulk.valueAria', { field: bulkFieldLabel(choice.field, t) })}
            data-testid="tickets-bulk-value"
            className={SELECT}
          >
            <option value="">{t('ticketsPage.bulk.value')}</option>
            {bulkValues(choice.field, lists, t).map(({ value, label }) => (
              <option key={value} value={value}>{label}</option>
            ))}
          </select>
        )}
        <button
          type="button"
          onClick={onApply}
          disabled={applyProblem !== undefined}
          title={applyProblem}
          data-testid="tickets-bulk-apply"
          className="rounded-md bg-primary px-3 py-1.5 max-sm:h-9 text-sm font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
        >
          {t('common:actions.apply')}
        </button>
        {onDelete && (
          <button
            type="button"
            onClick={onDelete}
            disabled={blocked !== undefined}
            title={blocked}
            data-testid="tickets-bulk-delete"
            className="rounded-md border border-destructive/40 max-sm:hidden px-3 py-1.5 text-sm font-medium text-destructive-ink hover:bg-destructive/10 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t('common:actions.delete')}
          </button>
        )}
        <button
          type="button"
          onClick={onClear}
          data-testid="tickets-bulk-clear"
          className="ml-auto rounded-md border max-sm:hidden px-2.5 py-1.5 text-sm hover:bg-muted"
        >
          {t('ticketsPage.clearSelection')}
        </button>
      </div>
      <RoomUnderBar bar={bar} />
    </div>
  );
}
