import { memo, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import SlaChip from './SlaChip';
import TicketRowSummary from './TicketRowSummary';
import { TicketOwner } from './ticketRowCells';
import { ActionMenu, type ActionMenuItem } from '../shared/ActionMenu';
import { ticketDisplayNumber, type TicketSummary } from './ticketConfig';
import { type TicketConfig } from '../../lib/ticketConfigApi';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { formatLastSeen } from '@/lib/formatTime';

interface Props {
  tickets: TicketSummary[];
  selectedId: string | null;
  onSelect: (t: TicketSummary) => void;
  /** A row took keyboard or pointer focus: the host's active row follows it. */
  onRowFocus?: (t: TicketSummary) => void;
  loading: boolean;
  /** Ticket config for custom-status names/colors and priority labels; null falls back to core config. */
  config?: TicketConfig | null;
  /** When set, the empty state offers a "Clear filters" action (UI brief: "View empty (filters)"). */
  onClearFilters?: () => void;
  onClearUnreadReplies?: () => void;
  /** Bulk selection (UI brief §6). Checkboxes render only when onToggleSelect is provided. */
  bulkSelectedIds?: Set<string>;
  onToggleSelect?: (id: string) => void;
  /** Why no row can be ticked now: the boxes are off and say it. */
  selectionOff?: string;
  /** Suppresses the per-row org name — for a host that already pins one org
   *  (the organization record's Tickets tab), where every row would otherwise
   *  repeat the same name the page's own header already shows. */
  hideOrg?: boolean;
  /** The host moves the selection with ArrowUp/ArrowDown itself (TicketsPage's
   *  window-level j/k hook). Otherwise the list moves focus between rows; Home
   *  and End are the list's in either case. */
  hostHandlesArrowKeys?: boolean;
  /** What a row offers without opening its ticket; without it the rows have no menu. */
  rowActions?: (t: TicketSummary) => ActionMenuItem[];
}

/** DOM id of a queue row, so the page can move focus to it on j/k. */
export function queueOptionId(ticketId: string): string {
  return `ticket-option-${ticketId}`;
}

const queueMenuId = (ticketId: string): string => `ticket-row-actions-${ticketId}`;

/** Whether the keyboard focus is on the row of a ticket or on its menu button. */
export const queueRowHasFocus = (ticketId: string): boolean =>
  [queueOptionId(ticketId), queueMenuId(ticketId)].some((id) => document.getElementById(id)?.contains(document.activeElement) ?? false);

function TicketQueueList({ tickets, selectedId, onSelect, onRowFocus, loading, config = null, onClearFilters, onClearUnreadReplies, bulkSelectedIds, onToggleSelect, selectionOff, hideOrg = false, hostHandlesArrowKeys = false, rowActions }: Props) {
  const { t } = useTranslation('tickets');
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const anyBulkSelected = (bulkSelectedIds?.size ?? 0) > 0;
  // Roving tabindex: the list is one tab stop, on the selected row, else the
  // last focused row, else the first. On TicketsPage j/k move DOM focus with
  // the selection (TicketsPage.move); elsewhere the arrows move focus.
  const inList = (id: string | null) => id !== null && tickets.some((tk) => tk.id === id);
  const tabStopId = inList(selectedId) ? selectedId : inList(focusedId) ? focusedId : tickets[0]?.id ?? null;

  const onRowArrowKey = (e: ReactKeyboardEvent<HTMLDivElement>, index: number) => {
    // The host has no keys of its own for Home and End.
    if (hostHandlesArrowKeys && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) return;
    const last = tickets.length - 1;
    const target =
      e.key === 'ArrowDown' ? Math.min(last, index + 1)
      : e.key === 'ArrowUp' ? Math.max(0, index - 1)
      : e.key === 'Home' ? 0
      : e.key === 'End' ? last
      : null;
    if (target === null) return;
    e.preventDefault();
    document.getElementById(queueOptionId(tickets[target].id))?.focus();
  };

  // Skeleton only on a cold load (no rows yet). A background reconcile after a
  // mutation keeps `loading` true briefly — blanking the populated list with the
  // skeleton on every action is the visible "flash" that made the queue feel slow.
  if (loading && tickets.length === 0) {
    return (
      <div className="divide-y" data-testid="tickets-queue-loading">
        {Array.from({ length: 8 }).map((_, i) => (
          <div key={i} className="px-3 py-3 animate-pulse">
            <div className="h-3.5 w-3/4 rounded bg-muted" />
            <div className="mt-2 h-3 w-1/2 rounded bg-muted/60" />
          </div>
        ))}
      </div>
    );
  }

  if (tickets.length === 0) {
    return (
      <div className="px-4 py-12 text-center text-sm text-muted-foreground" data-testid="tickets-queue-empty">
        <p>{onClearUnreadReplies ? t('ticketQueueList.emptyUnreadReplies') : t('ticketQueueList.empty')}</p>
        {onClearUnreadReplies && (
          <button
            type="button"
            onClick={onClearUnreadReplies}
            data-testid="ticket-empty-clear-unread-replies"
            className="mt-2 me-2 rounded-md border px-3 py-1.5 text-sm hover:bg-muted"
          >
            {t('ticketQueueList.clearUnreadReplies')}
          </button>
        )}
        {onClearFilters && (
          <button
            type="button"
            onClick={onClearFilters}
            data-testid="tickets-filters-clear"
            className="mt-2 rounded-md border px-3 py-1.5 text-sm hover:bg-muted"
          >
            {t('ticketQueueList.clearFilters')}
          </button>
        )}
      </div>
    );
  }

  const spanAll = { gridRow: `1 / span ${tickets.length}` };
  return (
    <div className="@container grid grid-cols-[minmax(0,1fr)_auto]">
      <ul className="col-start-1 grid grid-cols-1 grid-rows-subgrid divide-y" style={spanAll} role="listbox" aria-label={t('ticketQueueList.ariaLabel')} data-testid="tickets-queue">
        {tickets.map((ticket, index) => (
          // presentation: the listbox owns options only; the li is layout.
          <li key={ticket.id} role="presentation" className="group relative flex items-center">
            {/* Sibling of the row (not nested) so checkbox clicks never trigger
                row selection. Pointer-only: out of the tab order and hidden from
                assistive tech (a checkbox is not a valid listbox child). The row
                carries the same state as aria-checked and `x` toggles it.
                Hidden until row hover, keyboard focus on the row, or an active
                selection (brief §6). */}
            {onToggleSelect && (
              // With no pointer to hover with the box always shows, and the whole
              // gutter takes the tap: beside a 16px box it would open the ticket.
              <label className="print:hidden pointer-events-none absolute inset-y-0 left-0 z-10 flex w-9 items-center pl-3 [@media(hover:none)]:pointer-events-auto">
                <input
                  type="checkbox"
                  tabIndex={-1}
                  aria-hidden="true"
                  checked={bulkSelectedIds?.has(ticket.id) ?? false}
                  onChange={() => onToggleSelect(ticket.id)}
                  onClick={(e) => e.stopPropagation()}
                  disabled={selectionOff !== undefined}
                  title={selectionOff ?? t('ticketQueueList.selectTicket', { ticket: ticket.internalNumber ?? ticket.subject })}
                  data-testid={`ticket-select-${ticket.id}`}
                  className={cn(
                    'pointer-events-auto h-4 w-4 cursor-pointer accent-primary transition-opacity disabled:cursor-not-allowed',
                    anyBulkSelected || bulkSelectedIds?.has(ticket.id)
                      ? 'opacity-100'
                      : 'opacity-0 group-hover:opacity-100 group-has-[:focus-visible]:opacity-100 [@media(hover:none)]:opacity-100'
                  )}
                />
              </label>
            )}
            {/* role="option" + roving tabIndex + onKeyDown give the row a
                button's focus and Enter/Space activation. Keep it free of nested
                links: the whole row is the select target, and an anchor inside it
                (the org name used to be one) captures clicks in the middle of the
                row and navigates away instead of opening the ticket (#9564). The
                workbench header carries the org record link. */}
            <div
              id={queueOptionId(ticket.id)}
              role="option"
              tabIndex={ticket.id === tabStopId ? 0 : -1}
              aria-selected={ticket.id === selectedId}
              aria-checked={onToggleSelect ? (bulkSelectedIds?.has(ticket.id) ?? false) : undefined}
              onClick={() => onSelect(ticket)}
              onFocus={() => { setFocusedId(ticket.id); onRowFocus?.(ticket); }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  onSelect(ticket);
                  return;
                }
                onRowArrowKey(e, index);
              }}
              data-testid={`ticket-row-${ticket.id}`}
              className={cn(
                // Until the list is about 900px wide the owner / SLA / age cluster
                // stands under the two text lines, so the subject keeps the row's width.
                'flex min-w-0 flex-1 cursor-pointer flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 text-left hover:bg-muted/50 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary @4xl:flex-nowrap',
                onToggleSelect && 'pl-9', // reserve the checkbox gutter
                ticket.id === selectedId && 'bg-primary/10 hover:bg-primary/10' // active row; brand tint reserved for it
              )}
            >
              <div className="min-w-0 flex-1 basis-full @4xl:basis-0">
                <TicketRowSummary ticket={ticket} config={config} hideOrg={hideOrg} />
              </div>
              <div className="flex shrink-0 items-center gap-3 text-xs">
                <TicketOwner ticket={ticket} />
                <span className="flex min-w-[4.5rem] justify-end"><SlaChip ticket={ticket} /></span>
                <span
                  className="w-24 whitespace-nowrap text-right tabular-nums text-muted-foreground"
                  title={t('ticketQueueList.ageTitle', { created: formatDateTime(ticket.createdAt), updated: formatDateTime(ticket.updatedAt) })}
                  data-testid={`ticket-age-${ticket.id}`}
                >
                  {formatLastSeen(ticket.createdAt)}
                </span>
              </div>
            </div>
          </li>
        ))}
      </ul>
      {/* Beside the listbox, which may own options only; the shared rows of the
          grid keep each menu in line with its ticket. */}
      {rowActions && (
        <div className="col-start-2 grid grid-rows-subgrid divide-y" style={spanAll}>
          {tickets.map((ticket) => (
            <div key={ticket.id} id={queueMenuId(ticket.id)} className="flex items-center px-1">
              <ActionMenu
                label={t('common:list.row.menuLabel', { name: ticketDisplayNumber(ticket) })}
                items={rowActions(ticket)}
                testId={`ticket-row-menu-${ticket.id}`}
                triggerTabIndex={ticket.id === tabStopId ? 0 : -1}
                triggerClassName="inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground transition hover:bg-muted hover:text-foreground"
                // The keys of the page act on the active row: it is the one whose menu is open.
                onOpenChange={(open) => { if (open) { setFocusedId(ticket.id); onRowFocus?.(ticket); } }}
              />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// Memoized: the parent (TicketsPage) re-renders on unrelated state (search box,
// bulk menu, reconcile timers); without this the whole list (up to 100 rows)
// re-renders on every keystroke and every background refresh.
export default memo(TicketQueueList);
