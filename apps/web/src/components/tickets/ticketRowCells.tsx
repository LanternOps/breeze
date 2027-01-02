// The cells of a ticket row, the same in the queue, in the archive and on a device's Tickets tab.
import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { titleWhileCut } from '../shared/titleWhileCut';
import WantsPersonChip from './WantsPersonChip';
import TicketTypeChip from './TicketTypeChip';
import { NEUTRAL_CHIP_TEXT, TICKET_ROW_CHIP_CLASS, nameInitials, statusConfig, priorityConfig, type TicketPriority, type TicketStatus, type TicketSummary } from './ticketConfig';
import { type TicketConfig } from '../../lib/ticketConfigApi';

type TFunction = ReturnType<typeof useTranslation>['t'];

const chip = TICKET_ROW_CHIP_CLASS;
const WRAPS_ON_A_PHONE = 'max-w-full max-sm:whitespace-normal';

/**
 * The words of a priority or a status are the partner's own, so they can be longer than a phone is wide.
 * There they wrap: the tooltip of a name that is cut comes with a pointer, and a finger has none.
 */
function ChipName({ name }: { name: string }) {
  return <span className="max-sm:min-w-0 max-sm:[overflow-wrap:anywhere] sm:truncate" onPointerEnter={titleWhileCut}>{name}</span>;
}

function translatedPriorityLabel(config: TicketConfig | null, priority: TicketPriority, t: TFunction): string {
  return config?.priorities[priority]?.label ?? t(/* i18n-dynamic */ `ticketQueueList.priority.${priority}`);
}

function translatedStatusLabel(config: TicketConfig | null, status: TicketStatus, statusName: string | null | undefined, t: TFunction): string {
  if (statusName) return statusName;
  const systemRow = config?.statuses.find((s) => s.coreStatus === status && s.isSystem);
  return systemRow?.name ?? t(/* i18n-dynamic */ `ticketQueueList.status.${status}`);
}

interface ChipProps {
  ticket: TicketSummary;
  /** Custom-status names and priority labels; null falls back to the core names. */
  config: TicketConfig | null;
}

export function TicketPriorityChip({ ticket, config }: ChipProps) {
  const { t } = useTranslation('tickets');
  return (
    <span className={cn(chip, WRAPS_ON_A_PHONE, priorityConfig[ticket.priority].color)} data-testid={`ticket-priority-chip-${ticket.id}`}>
      <ChipName name={translatedPriorityLabel(config, ticket.priority, t)} />
    </span>
  );
}

export function TicketStatusChip({ ticket, config }: ChipProps) {
  const { t } = useTranslation('tickets');
  return (
    <span className={cn(chip, WRAPS_ON_A_PHONE, 'gap-1', statusConfig[ticket.status].color)} data-testid={`ticket-status-chip-${ticket.id}`}>
      {ticket.statusColor && (
        <span className="inline-block h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: ticket.statusColor }} aria-hidden="true" />
      )}
      <ChipName name={translatedStatusLabel(config, ticket.status, ticket.statusName, t)} />
    </span>
  );
}

/** What stands out on a ticket beside its status and priority: the type unless
 *  Incident, plus the wants-a-person, unread reply, merged, imported and checklist marks. */
export function TicketMarks({ ticket }: { ticket: TicketSummary }) {
  const { t } = useTranslation('tickets');
  const type = ticket.ticketType ?? 'incident';
  return (
    <>
      {type !== 'incident' && (
        <TicketTypeChip type={type} testId={`ticket-type-chip-${ticket.id}`} className="shrink-0 whitespace-nowrap" />
      )}
      {ticket.assist?.wantsPerson && <WantsPersonChip testId={`ticket-row-wants-person-${ticket.id}`} />}
      {ticket.unreadReplies != null && ticket.unreadReplies > 0 && (
        <span
          role="img"
          aria-label={t('ticketQueueList.unreadReplies', { count: ticket.unreadReplies })}
          className={cn(chip, 'rounded-full border-warning/30 bg-warning/15 text-warning-strong tabular-nums')}
          data-testid={`ticket-row-unread-${ticket.id}`}
        >
          {ticket.unreadReplies}
        </span>
      )}
      {ticket.mergedIntoTicketId && (
        // #8972: a merged tombstone, listed only under "Show merged".
        <span className={cn(chip, 'border-primary/30 bg-primary/10 text-primary-ink')} data-testid={`ticket-row-merged-${ticket.id}`}>
          {t('ticketQueueList.merged')}
        </span>
      )}
      {ticket.migrationWindowId && (
        // #8313: imported through a migration window (spec 2026-10-19 §5.11).
        <span className={cn(chip, 'border-border bg-muted text-muted-foreground')} data-testid={`ticket-row-imported-${ticket.id}`}>
          {t('ticketQueueList.imported')}
        </span>
      )}
      {ticket.checklist && ticket.checklist.total > 0 && (
        <span
          className={cn(chip, 'tabular-nums', ticket.checklist.done === ticket.checklist.total ? 'text-success-ink' : 'text-muted-foreground')}
          title={t('ticketQueueList.checklistTitle', { done: ticket.checklist.done, total: ticket.checklist.total })}
          data-testid={`ticket-checklist-chip-${ticket.id}`}
        >
          {t('ticketQueueList.checklistProgress', { done: ticket.checklist.done, total: ticket.checklist.total })}
        </span>
      )}
    </>
  );
}

/** Owner: initials plus name, or a dashed empty avatar for "Unassigned". The
 *  name folds to screen-reader text in a list under 36rem, where owner, SLA and age
 *  share one line under the subject, unless `alwaysNamed`. */
export function TicketOwner({ ticket, alwaysNamed = false }: { ticket: TicketSummary; alwaysNamed?: boolean }) {
  const { t } = useTranslation('tickets');
  const name = ticket.assignedTo ? (ticket.assigneeName ?? t('ticketWorkbench.mspStaff')) : null;
  return (
    <span
      className={cn('flex items-center gap-1.5', alwaysNamed ? 'min-w-0 max-w-40' : 'w-6 @xl:w-36')}
      title={name ?? t('ticketWorkbench.unassigned')}
      data-testid={`ticket-owner-${ticket.id}`}
      data-unassigned={name ? undefined : 'true'}
    >
      {name ? (
        <span aria-hidden="true" className={cn('inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-semibold', NEUTRAL_CHIP_TEXT)}>
          {nameInitials(name)}
        </span>
      ) : (
        <span aria-hidden="true" className="inline-flex h-6 w-6 shrink-0 rounded-full border border-dashed border-muted-foreground/60" />
      )}
      <span className={cn('truncate', !alwaysNamed && 'sr-only @xl:not-sr-only', name ? 'text-foreground' : 'italic text-muted-foreground')}>
        {name ?? t('ticketWorkbench.unassigned')}
      </span>
    </span>
  );
}
