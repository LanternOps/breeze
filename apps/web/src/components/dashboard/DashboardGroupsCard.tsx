import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';
import type { DashboardGroup } from '@breeze/shared';
import { formatRelativeTime } from '@/lib/dateTimeFormat';
import { getErrorMessage } from '@/lib/errorMessages';
import { EmptyState } from '../shared/EmptyState';
import { EntityLink } from '../shared/EntityLink';
import { AllOrgsBadge } from '../devices/AllOrgsBadge';
import { DashboardMetric } from './DashboardMetric';
import { dashboardGroupsInScope } from './dashboardGroupCounts';
import { removeFromDashboard } from '../../lib/dashboardGroups';
import { ActionError } from '../../lib/runAction';
import { showToast } from '../shared/Toast';
import { useOpensRecords } from '../../hooks/useOpensRecords';
import { useOrgStore } from '../../stores/orgStore';
import type { DashboardQueryState } from '../../hooks/useDashboardQuery';
import { formatNumber } from '@/lib/i18n/format';

export interface DashboardGroupsCardProps {
  /** `GET /users/me/preferences/dashboard-groups`: the groups the user shows, readable ones only. */
  groups: DashboardQueryState<DashboardGroup[]>;
  /** Each shown group's count, by group id (`POST /devices/query/counts`). */
  counts: DashboardQueryState<Record<string, number>>;
  /** The switcher's organization; null with all organizations selected. */
  currentOrgId: string | null;
  /** Re-reads the groups: after a remove, and once after a refused counts read. */
  onGroupsChanged: () => void;
  /** The page's refresh. */
  onRetry: () => void;
}

const FRAME = 'rounded-lg border bg-card p-5 shadow-xs';

/**
 * The device groups a user shows on the dashboard (#13139), each with its
 * device count as a link to the Devices list for that group. The count is the
 * list's own total for the link's state, so the two agree. With one
 * organization selected, groups of other organizations are not drawn; a line
 * counts them. The card only removes; groups are added on the Device groups
 * page and in the Devices list Groups menu.
 */
export default function DashboardGroupsCard({ groups, counts, currentOrgId, onGroupsChanged, onRetry }: DashboardGroupsCardProps) {
  const { t } = useTranslation('common');
  const organizations = useOrgStore((s) => s.organizations);
  const opens = useOpensRecords();
  const [removed, setRemoved] = useState<ReadonlySet<string>>(() => new Set());
  const [removing, setRemoving] = useState<string | null>(null);
  const [reReadAsked, setReReadAsked] = useState(false);

  // A fresh read of the groups supersedes the rows hidden by a remove.
  useEffect(() => setRemoved(new Set()), [groups.data]);

  const { shown, hidden } = dashboardGroupsInScope(groups.data ?? [], currentOrgId);
  const rows = shown.filter((g) => !removed.has(g.id));

  // A counts 404 (a group became unreadable after the groups were read)
  // re-reads the groups once; a second refusal, or a 403, is an error.
  const countsRefused = shown.length > 0 && counts.unavailable && counts.refusedStatus !== undefined;
  useEffect(() => {
    if (countsRefused && counts.refusedStatus === 404 && !reReadAsked) {
      setReReadAsked(true);
      onGroupsChanged();
    } else if (!countsRefused && counts.data) {
      setReReadAsked(false);
    }
  }, [countsRefused, counts.refusedStatus, reReadAsked, counts.data, onGroupsChanged]);

  if (groups.unavailable) return null;

  const title = (
    <h3 data-testid="dashboard-groups-heading" className="text-sm font-semibold">
      {t('dashboard.groups.title')}
    </h3>
  );

  if (groups.isLoading) {
    return (
      <section data-testid="dashboard-groups-card" className={FRAME}>
        {title}
        <div data-testid="dashboard-groups-skeleton" className="mt-3 space-y-2" aria-hidden="true">
          <div className="skeleton h-4 w-full rounded" />
          <div className="skeleton h-4 w-3/4 rounded" />
        </div>
      </section>
    );
  }

  // A failed counts read with a row it cannot number (the previous scope's
  // counts, or none for a newly shown group) is an error: the row would
  // otherwise wait on a skeleton until the next successful poll.
  const countsUnusable =
    counts.error != null &&
    !counts.isFetching &&
    (!counts.data || counts.staleScope || rows.some((g) => counts.data?.[g.id] === undefined));
  const countsFailedAfterReRead =
    countsRefused && (counts.refusedStatus === 403 || reReadAsked) && !groups.isFetching && !counts.isFetching;
  const failure =
    groups.error && !groups.data
      ? getErrorMessage(groups.error)
      : rows.length > 0 && countsUnusable
        ? getErrorMessage(counts.error)
        : countsFailedAfterReRead
          ? t('dashboard.groups.loadFailed')
          : null;

  if (failure) {
    return (
      <section data-testid="dashboard-groups-card" className={FRAME}>
        {title}
        <p className="mt-3 text-xs text-muted-foreground">{failure}</p>
        <button
          type="button"
          data-testid="dashboard-groups-retry"
          onClick={onRetry}
          className="mt-2 text-xs font-medium text-primary hover:underline"
        >
          {t('actions.retry')}
        </button>
      </section>
    );
  }

  const countsCurrent = !counts.staleScope;
  const orgName = (orgId: string) => organizations?.find((o) => o.id === orgId)?.name ?? '';

  const remove = async (group: DashboardGroup) => {
    setRemoving(group.id);
    try {
      await removeFromDashboard(group.id);
      setRemoved((prev) => new Set(prev).add(group.id));
      onGroupsChanged();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('dashboard.groups.saveFailed') });
    } finally {
      setRemoving(null);
    }
  };

  const otherOrgs =
    hidden > 0 ? (
      <p className="mt-3 text-xs text-muted-foreground">
        <DashboardMetric metric="dashboardGroups.otherOrgs" testId="dashboard-groups-other-orgs">
          {t('dashboard.groups.otherOrgs', { count: hidden })}
        </DashboardMetric>
      </p>
    ) : null;

  if (rows.length === 0) {
    return (
      <section data-testid="dashboard-groups-card" className={FRAME}>
        {title}
        <EmptyState
          size="sm"
          variant="plain"
          title={t('dashboard.groups.empty')}
          action={
            <a
              href="/devices/groups"
              data-testid="dashboard-groups-open-groups"
              className="text-sm font-medium text-primary hover:underline"
            >
              {t('dashboard.groups.emptyAction')}
            </a>
          }
        />
        {otherOrgs}
      </section>
    );
  }

  return (
    <section data-testid="dashboard-groups-card" className={FRAME}>
      {title}
      <ul className="mt-3 space-y-2">
        {rows.map((group) => {
          const count = countsCurrent ? counts.data?.[group.id] : undefined;
          const evaluatedAt = group.evaluation?.evaluatedAt ?? null;
          return (
            <li
              key={group.id}
              data-testid={`dashboard-group-row-${group.id}`}
              className="flex items-start gap-2 rounded-md px-2 py-1.5 hover:bg-muted"
            >
              <div className="min-w-0 flex-1 [overflow-wrap:anywhere]">
                <DashboardMetric
                  metric="dashboardGroups.count"
                  label={group.name}
                  data={{ groupId: group.id }}
                  testId={`dashboard-group-count-${group.id}`}
                  className="text-sm"
                  valueClassName="font-semibold tabular-nums"
                >
                  {count !== undefined ? formatNumber(count) : <span className="skeleton inline-block h-3 w-6 rounded align-middle" aria-hidden="true" />}
                </DashboardMetric>
                <div className="mt-0.5 flex flex-col gap-1 text-xs text-muted-foreground sm:flex-row sm:flex-wrap sm:items-center sm:gap-x-2">
                  {group.ownerScope === 'partner' && <AllOrgsBadge groupId={group.id} />}
                  {currentOrgId === null && group.orgId && (
                    <EntityLink kind="org" id={opens.org ? group.orgId : ''} name={orgName(group.orgId)} tone="muted" />
                  )}
                  {evaluatedAt && <span>{t('dashboard.groups.evaluated', { time: formatRelativeTime(evaluatedAt) })}</span>}
                </div>
              </div>
              <button
                type="button"
                data-testid={`dashboard-group-remove-${group.id}`}
                onClick={() => void remove(group)}
                disabled={removing === group.id}
                title={t('dashboard.groups.remove')}
                aria-label={t('dashboard.groups.remove')}
                className="shrink-0 rounded-md p-1 text-muted-foreground transition-colors hover:bg-background hover:text-foreground disabled:opacity-50"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </li>
          );
        })}
      </ul>
      {otherOrgs}
    </section>
  );
}
