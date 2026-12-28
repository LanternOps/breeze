import { memo } from 'react';
import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import TicketRowSummary from './TicketRowSummary';
import { type TicketSummary } from './ticketConfig';
import { type TicketConfig } from '../../lib/ticketConfigApi';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { formatLastSeen } from '@/lib/formatTime';
import { EmptyState } from '../shared/EmptyState';
import { NoMatchState } from '../shared/states/NoMatchState';

interface Props {
  tickets: TicketSummary[];
  loading: boolean;
  /** Ticket config for custom-status names/colors and priority labels; null falls back to core config. */
  config?: TicketConfig | null;
  /** Restore a soft-deleted ticket (POST /tickets/:id/restore, wrapped in runAction by the host). */
  onRestore: (t: TicketSummary) => void;
  /** Ids with an in-flight restore — disables their button so a double-click can't double-POST. */
  restoringIds?: Set<string>;
  /** Set while a filter or a search is on: no row then means that nothing matches, not that nothing is archived. */
  onClearFilters?: () => void;
}

function TicketArchivedList({ tickets, loading, config = null, onRestore, restoringIds, onClearFilters }: Props) {
  const { t } = useTranslation('tickets');
  if (loading && tickets.length === 0) {
    return (
      <div className="divide-y" data-state-loading="" data-testid="tickets-archived-loading">
        {Array.from({ length: 6 }).map((_, i) => (
          <div key={i} className="px-3 py-3 animate-pulse">
            <div className="h-3.5 w-3/4 rounded bg-muted" />
            <div className="mt-2 h-3 w-1/2 rounded bg-muted/60" />
          </div>
        ))}
      </div>
    );
  }

  if (tickets.length === 0) {
    return onClearFilters ? (
      <NoMatchState object={t('common:stateParts.objects.tickets')} variant="plain" onClearFilters={onClearFilters} testId="tickets-archived-no-match" />
    ) : (
      <EmptyState
        variant="plain"
        title={t('ticketArchivedList.emptyTitle')}
        description={t('ticketArchivedList.emptyDescription')}
        testId="tickets-archived-empty"
      />
    );
  }

  return (
    <ul className="@container divide-y" aria-label={t('ticketArchivedList.ariaLabel')} data-testid="tickets-archived-list">
      {tickets.map((ticket) => (
        <li key={ticket.id} className="flex items-start gap-3 px-3 py-2.5" data-testid={`ticket-archived-row-${ticket.id}`}>
          <div className="min-w-0 flex-1">
            <TicketRowSummary ticket={ticket} config={config} />
            {/* A line of its own: beside the names it would leave no room for them on a phone. */}
            {ticket.deletedAt && (
              <p className="mt-0.5 text-xs text-muted-foreground" title={formatDateTime(ticket.deletedAt)}>{t('ticketArchivedList.deleted', { relative: formatLastSeen(ticket.deletedAt) })}</p>
            )}
          </div>
          <button
            type="button"
            onClick={() => onRestore(ticket)}
            disabled={restoringIds?.has(ticket.id)}
            data-testid={`ticket-restore-${ticket.id}`}
            className="shrink-0 rounded-md border px-2.5 py-1 text-xs font-medium hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50"
          >
            {restoringIds?.has(ticket.id) ? t('ticketArchivedList.restoring') : t('ticketArchivedList.restore')}
          </button>
        </li>
      ))}
    </ul>
  );
}

// Memoized for parity with TicketQueueList: the host re-renders on unrelated
// state (search box, reconcile timers) and the archived list can carry 100 rows.
export default memo(TicketArchivedList);
