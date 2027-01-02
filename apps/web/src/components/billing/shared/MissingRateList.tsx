import { useTranslation } from 'react-i18next';
import '../../../lib/i18n';
import { useJwtClaims } from '../../../lib/authScope';
import { formatDate } from '../../../lib/dateTimeFormat';
import { formatNumber } from '../../../lib/i18n/format';
import { usePermissions } from '../../../lib/permissions';
import { claimSamePageHashClick } from '../../../lib/samePageHashClick';
import { timesheetEntryHref } from '../../../lib/timesheetEntryHref';
import { useAuthStore } from '../../../stores/auth';
import type { MissingRateEntry } from '../../tickets/ticketWorkbenchTypes';
import type { LeftOutEntry, LeftOutGroup, LeftOutWork } from '../../../lib/api/invoices';
import { entityHref } from '../../shared/EntityLink';

/** The entry on the timesheet of its technician; the timesheet alone when the answer did not say whose or when. */
function timesheetHref({ day, technicianId, timeEntryId }: Pick<MissingRateEntry, 'day' | 'technicianId' | 'timeEntryId'>): string {
  return day && technicianId ? timesheetEntryHref(timeEntryId, day, technicianId) : '/timesheet';
}

/**
 * Whose rate this person may set, by the rules of `PATCH /time-entries/:id`: it
 * is not open to an organization's own users, billing terms need their own
 * right, and the entry of a colleague needs an administrator. So does an approved
 * entry; an older API does not say whether an entry is approved.
 *
 * `maySeeNames` is the rule of the time list: the time of others is for an administrator.
 */
function useTimeRights(): { maySetRate: (entry: MissingRateEntry) => boolean; maySeeNames: boolean } {
  const { can } = usePermissions();
  const claims = useJwtClaims();
  const myId = useAuthStore((s) => s.user?.id);
  const isPlatformAdmin = useAuthStore((s) => s.user?.isPlatformAdmin === true);
  const isOrgUser = claims.status === 'resolved' && claims.claims.scope === 'organization';
  const mayPrice = can('time_entries', 'write') && can('time_entries', 'manage_billing') && !isOrgUser;
  const mayEditAll = isPlatformAdmin || can('*', '*');
  return {
    maySetRate: ({ technicianId, isApproved }) => mayPrice && (mayEditAll || (!isApproved && (!technicianId || technicianId === myId))),
    maySeeNames: mayEditAll && !isOrgUser,
  };
}

const dayText = (day: string) => formatDate(`${day}T00:00:00Z`, { timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric' });

/** One kind of left-out time: how much there is, and each entry that this person may open. */
function LeftOutEntries({ group: { count, entries }, heading, testId, onTicketId }: {
  group: LeftOutGroup;
  heading: string;
  testId: string;
  onTicketId?: string;
}) {
  const { t } = useTranslation('billing');
  const hrefOf = (entry: LeftOutEntry) => (entry.technicianId ? timesheetHref(entry)
    : entry.ticketId && entry.ticketId !== onTicketId ? entityHref('ticket', entry.ticketId) : null);
  const notListed = count - entries.length;
  if (count === 0) return null;
  return (
    <section className="space-y-2" data-testid={testId}>
      <p className="font-medium">{heading}</p>
      {entries.length > 0 && (
        <ul
          // It scrolls, so the keyboard has to reach it.
          tabIndex={0}
          aria-label={heading}
          className="max-h-48 space-y-2 overflow-y-auto rounded-md border bg-muted/30 p-2 text-sm"
        >
          {entries.map((entry) => {
            const href = hrefOf(entry);
            return (
              <li key={entry.timeEntryId} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1" data-testid={`${testId}-${entry.timeEntryId}`}>
                <span className="min-w-0 break-words">
                  <span className="font-medium">{entry.description}</span>
                  <span className="text-foreground/70">
                    {entry.technicianName && <> · {entry.technicianName}</>}
                    {' · '}{dayText(entry.day)}
                    {entry.hours !== undefined && <> · {t('missingRate.hours', { hours: formatNumber(Number(entry.hours)) })}</>}
                  </span>
                </span>
                {href && (
                  <a
                    href={href}
                    // A tab of its own: this list exists only here.
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={(event) => claimSamePageHashClick(event)}
                    aria-label={t('leftOutWork.openFor', { description: entry.description })}
                    className="shrink-0 font-medium text-primary-ink underline"
                    data-testid={`${testId}-open-${entry.timeEntryId}`}
                  >
                    {t('leftOutWork.open')}
                  </a>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {notListed > 0 && <p className="text-muted-foreground">{t('leftOutWork.notListed', { count: notListed })}</p>}
    </section>
  );
}

/** Time that an invoice did not take for another reason than its rate: older than the period, held for the customer, still running. */
export function LeftOutWorkList({ work, testIdPrefix, onTicketId }: {
  work: LeftOutWork;
  testIdPrefix: string;
  /** The ticket on screen: no link leads to where the person is. */
  onTicketId?: string;
}) {
  const { t } = useTranslation('billing');
  const { older, waiting, running } = work;
  return (
    <>
      <LeftOutEntries group={older} heading={t('leftOutWork.older', { count: older.count })} testId={`${testIdPrefix}-older`} onTicketId={onTicketId} />
      <LeftOutEntries group={waiting} heading={t('leftOutWork.waiting', { count: waiting.count })} testId={`${testIdPrefix}-waiting`} onTicketId={onTicketId} />
      <LeftOutEntries group={running} heading={t('leftOutWork.running', { count: running.count })} testId={`${testIdPrefix}-running`} onTicketId={onTicketId} />
    </>
  );
}

/** Billable time entries that an invoice left out because they have no hourly rate, each with the way to set one. */
export function MissingRateList({ entries, testIdPrefix, onTicketId }: {
  /** An older API does not name the number of the ticket. */
  entries: readonly (MissingRateEntry & { ticketNumber?: string | null })[];
  testIdPrefix: string;
  /** The ticket on screen: no link leads to where the person is. */
  onTicketId?: string;
}) {
  const { t } = useTranslation('billing');
  const { maySetRate, maySeeNames } = useTimeRights();
  // An entry without a day comes last; entries of one day keep their order.
  const byDay = [...entries].sort((a, b) => Number(!a.day) - Number(!b.day) || Number((a.day ?? '') > (b.day ?? '')) - Number((a.day ?? '') < (b.day ?? '')));
  const heading = t('missingRate.count', { count: entries.length });
  return (
    <div className="space-y-2">
      <p className="font-medium" data-testid={`${testIdPrefix}-missing-rate-count`}>{heading}</p>
      <ul
        // It scrolls, so the keyboard has to reach it.
        tabIndex={0}
        aria-label={heading}
        className="max-h-[50vh] space-y-2 overflow-y-auto rounded-md border bg-muted/30 p-2 text-sm"
        data-testid={`${testIdPrefix}-missing-rate`}
      >
        {byDay.map((entry) => (
          <li
            key={entry.timeEntryId}
            className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1"
            data-testid={`${testIdPrefix}-missing-rate-${entry.timeEntryId}`}
          >
            <span className="min-w-0 break-words">
              <span className="font-medium">{entry.description}</span>
              <span className="text-foreground/70">
                {entry.ticketNumber && entry.ticketId && entry.ticketId !== onTicketId && (
                  <>
                    {' · '}
                    <a
                      href={entityHref('ticket', entry.ticketId)}
                      // A tab of its own, as the rate below.
                      target="_blank"
                      rel="noopener noreferrer"
                      aria-label={t('missingRate.openTicket', { number: entry.ticketNumber })}
                      className="font-medium text-primary-ink underline"
                      data-testid={`${testIdPrefix}-ticket-${entry.timeEntryId}`}
                    >
                      {entry.ticketNumber}
                    </a>
                  </>
                )}
                {maySeeNames && entry.technicianName && <> · {entry.technicianName}</>}
                {entry.day && <> · {dayText(entry.day)}</>}
                {' · '}{t('missingRate.hours', { hours: formatNumber(Number(entry.hours)) })}
              </span>
            </span>
            {maySetRate(entry) && (
              <a
                href={timesheetHref(entry)}
                // A tab of its own: several entries need a rate, and this list exists only here.
                target="_blank"
                rel="noopener noreferrer"
                onClick={(event) => claimSamePageHashClick(event)}
                aria-label={t('missingRate.setRateFor', { description: entry.description })}
                className="shrink-0 font-medium text-primary-ink underline"
                data-testid={`${testIdPrefix}-set-rate-${entry.timeEntryId}`}
              >
                {t('missingRate.setRate')}
              </a>
            )}
          </li>
        ))}
      </ul>
      {!entries.every(maySetRate) && (
        <p className="text-sm text-muted-foreground" data-testid={`${testIdPrefix}-rate-rights`}>{t('missingRate.whoCan')}</p>
      )}
    </div>
  );
}
