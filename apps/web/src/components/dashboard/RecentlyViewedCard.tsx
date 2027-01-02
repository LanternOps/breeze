import { useTranslation } from 'react-i18next';
import { formatRelativeTime } from '@/lib/dateTimeFormat';
import { useOpensRecords } from '../../hooks/useOpensRecords';
import { useOrgStore } from '../../stores/orgStore';
import { EntityLink } from '../shared/EntityLink';
import type { RecentEntry, RecentEntryKind } from '../../stores/recentsStore';
import { RECENT_ENTRY_ICONS } from '../layout/recentEntryIcons';

export const RECENTLY_VIEWED_LIMIT = 8;

export const RECENT_ENTRY_KIND_LABEL_KEYS: Record<RecentEntryKind, string> = {
  device: 'dashboard.recentlyViewed.kind.device',
  org: 'dashboard.recentlyViewed.kind.org',
  ticket: 'dashboard.recentlyViewed.kind.ticket',
  alert: 'dashboard.recentlyViewed.kind.alert',
  site: 'dashboard.recentlyViewed.kind.site',
  page: 'dashboard.recentlyViewed.kind.page',
};

/**
 * "Pick up where you left off": the same recency list as the sidebar's Recent
 * group. Presentational — DashboardPage owns the data and the mounted gate.
 */
export default function RecentlyViewedCard({ entries }: { entries: RecentEntry[] }) {
  const { t } = useTranslation('common');
  const organizations = useOrgStore((s) => s.organizations);
  const allOrgs = useOrgStore((s) => s.currentOrgId) === null;
  const opens = useOpensRecords();
  if (entries.length === 0) return null;
  return (
    <section data-testid="dashboard-recently-viewed" className="rounded-lg border bg-card p-5 shadow-xs">
      <h3 data-testid="dashboard-recently-viewed-heading" className="text-sm font-semibold">
        {t('dashboard.recentlyViewed.title')}
      </h3>
      <ul className="mt-3 space-y-0.5">
        {entries.map((entry) => {
          const orgName = allOrgs && entry.orgId ? organizations?.find((org) => org.id === entry.orgId)?.name : undefined;
          const Icon = RECENT_ENTRY_ICONS[entry.kind];
          return (
            <li key={entry.href} data-kind={entry.kind} className="rounded-md hover:bg-muted">
              <a
                data-testid="dashboard-recently-viewed-link"
                href={entry.href}
                title={entry.label}
                className="flex items-center gap-2 rounded-md px-2 py-1.5 text-sm"
              >
                <Icon className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                <span className="min-w-0 flex-1 truncate">{entry.label}</span>
                <span className="shrink-0 text-xs text-muted-foreground">
                  {t(/* i18n-dynamic */ RECENT_ENTRY_KIND_LABEL_KEYS[entry.kind])}
                </span>
                <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                  {formatRelativeTime(entry.at)}
                </span>
              </a>
              {orgName && (
                // Under the link, in line with the name: a link cannot stand inside another.
                <div className="-mt-1 truncate pb-1 pl-8 pr-2 text-xs">
                  <EntityLink kind="org" id={opens.org ? entry.orgId! : ''} name={orgName} tone="muted" />
                </div>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
