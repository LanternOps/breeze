import { useTranslation } from 'react-i18next';
import '../../../lib/i18n';
import { useJwtClaims } from '../../../lib/authScope';
import { formatDate } from '../../../lib/dateTimeFormat';
import { formatNumber } from '../../../lib/i18n/format';
import { usePermissions } from '../../../lib/permissions';
import { claimSamePageHashClick } from '../../../lib/samePageHashClick';
import { useAuthStore } from '../../../stores/auth';
import type { MissingRateEntry } from '../../tickets/ticketWorkbenchTypes';
import { timesheetWeekOf } from '../../time/timeEntryDay';

/** The entry on the timesheet of its technician; the timesheet alone when the answer did not say whose or when. */
function timesheetHref({ day, technicianId, timeEntryId }: MissingRateEntry): string {
  if (!day || !technicianId) return '/timesheet';
  return `/timesheet#week=${timesheetWeekOf(day)}&tech=${encodeURIComponent(technicianId)}&entry=${encodeURIComponent(timeEntryId)}`;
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

/** Billable time entries that an invoice left out because they have no hourly rate, each with the way to set one. */
export function MissingRateList({ entries, testIdPrefix }: {
  entries: readonly MissingRateEntry[];
  testIdPrefix: string;
}) {
  const { t } = useTranslation('billing');
  const { maySetRate, maySeeNames } = useTimeRights();
  // An entry without a day comes last; entries of one day keep their order.
  const byDay = [...entries].sort((a, b) => Number(!a.day) - Number(!b.day) || Number((a.day ?? '') > (b.day ?? '')) - Number((a.day ?? '') < (b.day ?? '')));
  return (
    <div className="space-y-2">
      <ul
        // It scrolls, so the keyboard has to reach it.
        tabIndex={0}
        aria-label={t('missingRate.listLabel')}
        className="max-h-48 space-y-2 overflow-y-auto rounded-md border bg-muted/30 p-2 text-sm"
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
                {maySeeNames && entry.technicianName && <> · {entry.technicianName}</>}
                {entry.day && <> · {formatDate(`${entry.day}T00:00:00Z`, { timeZone: 'UTC', year: 'numeric', month: 'short', day: 'numeric' })}</>}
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
