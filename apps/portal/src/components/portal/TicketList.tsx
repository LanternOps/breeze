import { withBase } from '@/lib/basePath';
import React from 'react';
import { Ticket, Plus } from 'lucide-react';
import { portalApi, type TicketSummary } from '@/lib/api';
import { formatCalendarDate } from '@/lib/calendarDate';
import { formatRelativeTime } from '@/lib/utils';
import { cn } from '@/lib/utils';
import { ROW, CELL, TH, BTN_PRIMARY, PageHeader, StatusMark, EmptyState, LoadFailed, Pager } from './ui';
import { PAGE_SIZE, PAST_CACHE, useMounted, usePagedList, type FirstPage } from './usePagedList';
import {
  isTicketOpen,
  ticketSlaLabel,
  ticketSlaTextClass,
  ticketStatusLabel,
  ticketStatusTone,
  ticketTypeLabel,
} from './ticketMarks';

interface TicketListProps extends FirstPage {
  tickets: TicketSummary[];
  enableSupportUsage?: boolean;
}

/**
 * The SLA state on a row that already carries a StatusMark. Quiet 12px text,
 * never a second dot — the one-mark-per-row diet — and tinted only when the
 * target is actually breached. Shared with TicketDetails so the ticket's SLA
 * reads the same in the list and on its own page.
 */
export function TicketSlaBadge({
  sla,
  testId,
  className,
}: {
  sla: TicketSummary['sla'];
  testId: string;
  className?: string;
}) {
  const label = ticketSlaLabel(sla.status);
  if (!label) return null;
  return (
    <span
      data-testid={testId}
      className={cn('text-xs font-medium', ticketSlaTextClass(sla.status), className)}
    >
      {label}
    </span>
  );
}

const LEDE = "Tell us what you need — we'll take it from there.";

export function TicketList({
  tickets: firstRows,
  total,
  error,
  enableSupportUsage = false,
}: TicketListProps) {
  const list = usePagedList('Support', { rows: firstRows, total, error }, (page) =>
    portalApi.getTickets({ page, limit: PAGE_SIZE }, PAST_CACHE),
  );
  const { rows: tickets } = list;
  const mounted = useMounted();

  const openCount = tickets.filter((t) => isTicketOpen(t.status)).length;
  const openLine =
    openCount === 0
      ? 'No open requests'
      : openCount === 1
        ? '1 open request'
        : `${openCount} open requests`;

  return (
    <div>
      {/* No page-level "New ticket" here: the header quick action is on every
          page, and two identical primary buttons on one screen read as noise. */}
      <PageHeader title="Support" lede={LEDE} />

      <div {...list.regionProps}>
      {list.failed ? (
        <LoadFailed what="your requests" data-testid="portal-tickets-error" {...list.retryProps} />
      ) : tickets.length === 0 ? (
        <EmptyState icon={<Ticket className="h-10 w-10" strokeWidth={1.5} />} title="No tickets">
          <p className="mt-1 text-sm text-muted-foreground">
            Nothing here yet. When you need a hand, this is where it starts.
          </p>
          <a href={withBase('/tickets/new')} className={cn(BTN_PRIMARY, 'mt-5')}>
            <Plus className="h-4 w-4" />
            Create your first ticket
          </a>
        </EmptyState>
      ) : (
        <div className={cn('overflow-x-auto', list.busy && 'opacity-60')}>
          <table className="block w-full sm:table sm:min-w-[36rem]">
            <thead className="hidden border-b border-border sm:table-header-group">
              <tr>
                <th scope="col" className={cn(TH, 'text-left')}>
                  Title
                </th>
                <th scope="col" className={cn(TH, 'text-left')}>
                  Status
                </th>
                <th scope="col" className={cn(TH, 'text-left')}>
                  Priority
                </th>
                <th scope="col" className={cn(TH, 'text-left')}>
                  Updated
                </th>
              </tr>
            </thead>
            <tbody className="block divide-y divide-border/70 sm:table-row-group">
              {tickets.map((ticket) => {
                const tone = ticketStatusTone(ticket.status);
                return (
                  <tr key={ticket.id} className={ROW}>
                    {/* order-* reorders the card: subject and status share the
                        first line, priority and the update time trail below. */}
                    <td className={cn(CELL, 'order-1 min-w-0 grow basis-0 sm:basis-auto')}>
                      <div>
                        <a className="font-semibold text-foreground underline-offset-4 hover:underline" href={withBase(`/tickets/${ticket.id}`)}>
                          {ticket.subject}
                        </a>
                        <p className="text-figures text-sm text-muted-foreground">
                          #{ticket.ticketNumber}
                          {ticketTypeLabel(ticket.ticketType) && (
                            <>
                              {' · '}
                              <span data-testid={`portal-ticket-type-${ticket.id}`}>
                                {ticketTypeLabel(ticket.ticketType)}
                              </span>
                            </>
                          )}
                        </p>
                      </div>
                    </td>
                    <td className={cn(CELL, 'order-2 shrink-0')}>
                      <StatusMark tone={tone}>
                        {ticketStatusLabel(ticket.status)}
                      </StatusMark>
                      {/* Secondary line inside the SAME cell: the row still
                          reads as one mark with a quiet note under it. */}
                      {enableSupportUsage && ticket.sla && (
                        <TicketSlaBadge
                          sla={ticket.sla}
                          testId={`portal-ticket-sla-${ticket.id}`}
                          className="mt-1 block"
                        />
                      )}
                    </td>
                    <td className={cn(CELL, 'order-3 basis-full sm:basis-auto')}>
                      {/* Priority is context, not state: plain text so the row
                          keeps ONE mark (status). Urgent and high keep their
                          tinted text; routine priorities stay muted. */}
                      <span
                        className={cn(
                          'text-xs font-medium',
                          ticket.priority === 'urgent'
                            ? 'text-destructive-on-tint'
                            : ticket.priority === 'high'
                              ? 'text-warning-on-tint'
                              : 'text-muted-foreground'
                        )}
                      >
                        {ticket.priority.charAt(0).toUpperCase() + ticket.priority.slice(1)} priority
                      </span>
                    </td>
                    <td className={cn(CELL, 'order-4 basis-full text-xs text-muted-foreground sm:basis-auto sm:text-sm')}>
                      <span className="sm:hidden">Updated </span>
                      {mounted
                        ? formatRelativeTime(ticket.updatedAt)
                        : formatCalendarDate(ticket.updatedAt, 'UTC')}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <div
            className="border-t border-border px-4 pt-3.5 text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground"
            data-testid="ticket-ledger-foot"
          >
            {list.complete ? openLine : `${openLine} on this page`}
          </div>
        </div>
      )}
      <Pager {...list.pagerProps} />
      </div>
    </div>
  );
}

export default TicketList;
