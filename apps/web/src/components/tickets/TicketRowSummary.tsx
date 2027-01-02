// The two text lines of a ticket in a list, the same in the queue and in the archive.
import { Fragment, createContext, useContext } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { formatDate } from '@/lib/dateTimeFormat';
import { cn } from '@/lib/utils';
import { TicketMarks, TicketPriorityChip, TicketStatusChip } from './ticketRowCells';
import { type TicketSummary } from './ticketConfig';
import { type TicketConfig } from '../../lib/ticketConfigApi';

/**
 * True while the list is sorted by the due date: each row then says it, so that
 * the order can be followed. Set by the page, which has the sort; the lists
 * between do not use it.
 */
export const SortedByDueDate = createContext(false);

type MetaPart = { kind: 'org' | 'requester' | 'device'; text: string; className: string };

/** Line 2 parts in reading order. Flex-shrink weights decide who gives way:
 *  the device first, then the requester; the org (the client) keeps a floor. */
function metaParts(ticket: TicketSummary, hideOrg: boolean): MetaPart[] {
  const parts: MetaPart[] = [];
  if (!hideOrg && ticket.orgName) parts.push({ kind: 'org', text: ticket.orgName, className: 'min-w-[6rem] max-w-[45%] shrink' });
  if (ticket.submitterName) parts.push({ kind: 'requester', text: ticket.submitterName, className: 'min-w-0 shrink-[3]' });
  if (ticket.deviceHostname) parts.push({ kind: 'device', text: ticket.deviceHostname, className: 'min-w-0 shrink-[6]' });
  return parts;
}

interface Props {
  ticket: TicketSummary;
  config: TicketConfig | null;
  /** For a host that already pins one organization. */
  hideOrg?: boolean;
}

/** Draw it inside an `@container`: in a wide list the chips follow the subject. */
export default function TicketRowSummary({ ticket, config, hideOrg = false }: Props) {
  const { t } = useTranslation('tickets');
  const sortedByDue = useContext(SortedByDueDate);
  const meta = metaParts(ticket, hideOrg);
  return (
    <>
      {/* Line 1: number, subject (gives way first, down to 10rem), then only
          the chips whose value is not the default. At every width they wrap
          under the subject instead of crushing it or running under what
          stands beside this cell. In a wide list they follow the subject. */}
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
        <span className="shrink-0 font-mono text-xs text-muted-foreground">{ticket.internalNumber ?? '·'}</span>
        <span className="min-w-0 flex-1 basis-40 truncate text-sm font-medium @4xl:max-w-max">{ticket.subject}</span>
        {/* Defaults carry no information on a board of mostly-default rows. */}
        {ticket.priority !== 'normal' && <TicketPriorityChip ticket={ticket} config={config} />}
        {ticket.status !== 'open' && <TicketStatusChip ticket={ticket} config={config} />}
        <TicketMarks ticket={ticket} />
      </div>
      {/* Line 2: client, requester, device. Device and requester
          give way before the org, which keeps a readable minimum. */}
      <div className="mt-0.5 flex min-w-0 items-center gap-1.5 overflow-hidden text-xs text-muted-foreground" data-testid={`ticket-row-meta-${ticket.id}`}>
        {sortedByDue && (
          // First, and never cut: it is what the order goes by. A day, as the ticket shows it.
          <span className="shrink-0 whitespace-nowrap tabular-nums" data-testid={`ticket-due-${ticket.id}`}>
            {ticket.dueDate ? t('ticketQueueList.due', { date: formatDate(ticket.dueDate, { timeZone: 'UTC' }) }) : t('ticketQueueList.noDueDate')}
          </span>
        )}
        {meta.map((part, i) => (
          <Fragment key={part.kind}>
            {(i > 0 || sortedByDue) && <span aria-hidden="true" className="shrink-0">·</span>}
            <span className={cn('truncate', part.className)} data-testid={`ticket-${part.kind}-${ticket.id}`}>{part.text}</span>
          </Fragment>
        ))}
      </div>
    </>
  );
}
