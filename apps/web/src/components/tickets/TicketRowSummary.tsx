// The two text lines of a ticket in a list, the same in the queue and in the archive.
import { Fragment } from 'react';
import '@/lib/i18n';
import { useTranslation } from 'react-i18next';
import { cn } from '@/lib/utils';
import { EntityLink } from '../shared/EntityLink';
import WantsPersonChip from './WantsPersonChip';
import TicketTypeChip from './TicketTypeChip';
import { TICKET_ROW_CHIP_CLASS, statusConfig, priorityConfig, type TicketPriority, type TicketStatus, type TicketSummary } from './ticketConfig';
import { type TicketConfig } from '../../lib/ticketConfigApi';

type TFunction = ReturnType<typeof useTranslation>['t'];

function translatedPriorityLabel(config: TicketConfig | null, priority: TicketPriority, t: TFunction): string {
  return config?.priorities[priority]?.label ?? t(/* i18n-dynamic */ `ticketQueueList.priority.${priority}`);
}

function translatedStatusLabel(config: TicketConfig | null, status: TicketStatus, statusName: string | null | undefined, t: TFunction): string {
  if (statusName) return statusName;
  const systemRow = config?.statuses.find((s) => s.coreStatus === status && s.isSystem);
  return systemRow?.name ?? t(/* i18n-dynamic */ `ticketQueueList.status.${status}`);
}

/** A row's "deviates from the default" chips: priority unless Normal, type
 *  unless Incident, status unless Open, plus the wants-a-person, unread reply, merged, imported
 *  and checklist marks.
 *  Defaults carry no information on a board of mostly-default rows. */
function RowChips({ ticket, config, t }: { ticket: TicketSummary; config: TicketConfig | null; t: TFunction }) {
  const chip = TICKET_ROW_CHIP_CLASS;
  const type = ticket.ticketType ?? 'incident';
  return (
    <>
      {ticket.priority !== 'normal' && (
        <span className={cn(chip, priorityConfig[ticket.priority].color)} data-testid={`ticket-priority-chip-${ticket.id}`}>
          {translatedPriorityLabel(config, ticket.priority, t)}
        </span>
      )}
      {ticket.status !== 'open' && (
        <span className={cn(chip, 'gap-1', statusConfig[ticket.status].color)} data-testid={`ticket-status-chip-${ticket.id}`}>
          {ticket.statusColor && (
            <span className="inline-block h-2 w-2 rounded-full" style={{ backgroundColor: ticket.statusColor }} aria-hidden="true" />
          )}
          {translatedStatusLabel(config, ticket.status, ticket.statusName, t)}
        </span>
      )}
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

type MetaPart = { kind: 'org' | 'requester' | 'device'; text: string; className: string };

/** Line 2 parts in reading order. Flex-shrink weights decide who gives way:
 *  the device first, then the requester; the org (the client) keeps a floor. */
function metaParts(ticket: TicketSummary, hideOrg: boolean, hideDevice: boolean): MetaPart[] {
  const parts: MetaPart[] = [];
  if (!hideOrg && ticket.orgName) parts.push({ kind: 'org', text: ticket.orgName, className: 'min-w-[6rem] max-w-[45%] shrink' });
  if (ticket.submitterName) parts.push({ kind: 'requester', text: ticket.submitterName, className: 'min-w-0 shrink-[3]' });
  if (!hideDevice && ticket.deviceHostname) parts.push({ kind: 'device', text: ticket.deviceHostname, className: 'min-w-0 shrink-[6]' });
  return parts;
}

interface Props {
  ticket: TicketSummary;
  config: TicketConfig | null;
  /** For a host that already pins one organization. */
  hideOrg?: boolean;
  /** For a host that already pins one device. */
  hideDevice?: boolean;
  /** The subject links to the ticket; the row around it is the tab stop. */
  linkSubject?: boolean;
}

/** Draw it inside an `@container`: a narrow list wraps the chips. */
export default function TicketRowSummary({ ticket, config, hideOrg = false, hideDevice = false, linkSubject = false }: Props) {
  const { t } = useTranslation('tickets');
  return (
    <>
      {/* Line 1: number, subject (gives way first), then only the
          chips whose value is not the default; narrow, the chips
          wrap under the subject instead of crushing it. */}
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 @xl:flex-nowrap">
        <span className="shrink-0 font-mono text-xs text-muted-foreground">{ticket.internalNumber ?? '·'}</span>
        {linkSubject ? (
          <span className="flex min-w-0 flex-1 basis-40 text-sm font-medium @xl:flex-initial @xl:basis-auto">
            <EntityLink kind="ticket" id={ticket.id} name={ticket.subject} tabIndex={-1} testId={`ticket-subject-link-${ticket.id}`} />
          </span>
        ) : (
          <span className="min-w-0 flex-1 basis-40 truncate text-sm font-medium @xl:flex-initial @xl:basis-auto">{ticket.subject}</span>
        )}
        <RowChips ticket={ticket} config={config} t={t} />
      </div>
      {/* Line 2: client, requester, device. Device and requester
          give way before the org, which keeps a readable minimum. */}
      <div className="mt-0.5 flex min-w-0 items-center gap-1.5 overflow-hidden text-xs text-muted-foreground" data-testid={`ticket-row-meta-${ticket.id}`}>
        {metaParts(ticket, hideOrg, hideDevice).map((part, i) => (
          <Fragment key={part.kind}>
            {i > 0 && <span aria-hidden="true" className="shrink-0">·</span>}
            <span className={cn('truncate', part.className)} data-testid={`ticket-${part.kind}-${ticket.id}`}>{part.text}</span>
          </Fragment>
        ))}
      </div>
    </>
  );
}
