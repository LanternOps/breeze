/**
 * Ticket list for the tech pane: the ticket this email is on and the
 * thread-matched ticket pinned on top, then open tickets, then recent ones.
 * Rows are de-duplicated by id, so a ticket already shown never repeats lower
 * in the list. The list only reports the pick; the pane holds the choice.
 */
import { useId, type ReactNode } from 'react';
import type { AddinTicketSummary, MatchedTicket } from './api';
import { ticketName, ticketStatusLabel } from './messages';

type ListedTicket = AddinTicketSummary | MatchedTicket;

export interface TicketListProps {
  threadMatchedTicket: MatchedTicket | null;
  openTickets: AddinTicketSummary[];
  recentTickets: AddinTicketSummary[];
  onSelect: (ticket: ListedTicket) => void;
  selectedTicketId?: string | null;
  /** The ticket this email is known to be on. */
  linkedTicket?: ListedTicket | null;
  /**
   * Whether the server was asked for the tickets of the organization on the
   * card. Only `looked-up` may say that there are none.
   */
  lookup?: 'looked-up' | 'not-looked-up' | 'no-organization';
  /** The list could not be read again; the rows are the ones from before. */
  stale?: boolean;
  onRetry?: () => void;
}

function Row({
  ticket,
  label,
  selected,
  onSelect,
}: {
  ticket: ListedTicket;
  label?: string;
  selected: boolean;
  onSelect: (ticket: ListedTicket) => void;
}) {
  const summary = 'subject' in ticket ? ticket : null;
  return (
    <button
      type="button"
      data-testid={`ticket-row-${ticket.id}`}
      aria-pressed={selected}
      onClick={() => onSelect(ticket)}
      className={`flex w-full flex-col items-start gap-0.5 rounded-md border p-2 text-left text-sm ${
        selected ? 'border-blue-600 bg-blue-50' : 'border-gray-200 hover:bg-gray-50'
      }`}
    >
      {label && <span className="text-xs font-semibold text-blue-700">{label}</span>}
      <span className="font-medium text-gray-900">
        {ticketName(ticket)}
        {selected && <span className="text-xs font-semibold text-blue-700"> ✓ Chosen</span>}
      </span>
      {summary && <span className="max-w-full truncate text-xs text-gray-600">{summary.subject}</span>}
      <span className="text-xs text-gray-600">
        {ticketStatusLabel(ticket.status)}
        {summary?.matchesSubmitter && ' · From this sender'}
      </span>
    </button>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <section aria-labelledby={id} className="flex flex-col gap-2">
      <h2 id={id} className="text-xs font-medium text-gray-600">
        {title}
      </h2>
      {children}
    </section>
  );
}

export function TicketList({
  threadMatchedTicket,
  openTickets,
  recentTickets,
  onSelect,
  selectedTicketId = null,
  linkedTicket = null,
  lookup = 'looked-up',
  stale = false,
  onRetry,
}: TicketListProps) {
  // The lists carry the subject and the newest status, which a thread match
  // and a ticket kept from an earlier answer lack.
  const newest = (ticket: ListedTicket): ListedTicket =>
    openTickets.find((t) => t.id === ticket.id) ?? recentTickets.find((t) => t.id === ticket.id) ?? ticket;

  const shownIds = new Set<string>();
  const take = <T extends ListedTicket>(tickets: T[]): T[] => {
    const rows = tickets.filter((t) => !shownIds.has(t.id));
    for (const t of rows) shownIds.add(t.id);
    return rows;
  };
  const pinned = [
    ...take(linkedTicket ? [linkedTicket] : []).map((t) => ({ ticket: newest(t), label: 'Linked to this email' })),
    ...take(threadMatchedTicket ? [threadMatchedTicket] : []).map((t) => ({
      ticket: newest(t),
      label: 'Matched to this thread',
    })),
  ];
  const openRows = take(openTickets);
  const recentRows = take(recentTickets);

  const row = (ticket: ListedTicket, label?: string) => (
    <Row
      key={ticket.id}
      ticket={ticket}
      label={label}
      selected={ticket.id === selectedTicketId}
      onSelect={onSelect}
    />
  );

  return (
    <div data-testid="ticket-list" className="flex flex-col gap-2">
      {stale && (
        <div
          role="alert"
          data-testid="ticket-list-stale"
          className="flex flex-col items-start gap-1 rounded-md border border-amber-300 bg-amber-50 p-2 text-xs text-amber-800"
        >
          <span>The ticket list could not be read again. It may be out of date.</span>
          {onRetry && (
            <button
              type="button"
              data-testid="ticket-list-retry"
              onClick={onRetry}
              className="rounded-md border border-amber-400 bg-amber-100 px-2 py-1 hover:bg-amber-200"
            >
              Try again
            </button>
          )}
        </div>
      )}
      {pinned.map(({ ticket, label }) => row(ticket, label))}
      {openRows.length > 0 && <Section title="Open">{openRows.map((t) => row(t))}</Section>}
      {recentRows.length > 0 && <Section title="Recent">{recentRows.map((t) => row(t))}</Section>}
      {lookup === 'not-looked-up' && (
        <div data-testid="ticket-list-not-looked-up" className="text-xs text-amber-800">
          Tickets of this organization were not looked up. Look in Breeze before you create a new one.
        </div>
      )}
      {lookup === 'no-organization' && (
        <div data-testid="ticket-list-no-organization" className="text-xs text-gray-600">
          No tickets were looked up, because the organization is not known yet.
        </div>
      )}
      {lookup === 'looked-up' && shownIds.size === 0 && (
        <div data-testid="ticket-list-empty" className="text-sm text-gray-600">
          No tickets yet for this organization.
        </div>
      )}
    </div>
  );
}
