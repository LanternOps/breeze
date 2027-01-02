import { useCallback, useEffect, useMemo, useState } from 'react';
import type { DashboardGroup, DeviceListQuery } from '@breeze/shared';
import { LayoutDashboard, Puzzle, RefreshCw } from 'lucide-react';
import { cn } from '@/lib/utils';
import { useAuthStore } from '../../stores/auth';
import { hasPermission } from '../../lib/permissions';
import { useOrgStore } from '../../stores/orgStore';
import { useAiStore } from '@/stores/aiStore';
import { DEFAULT_DASHBOARD_EXCLUDE_ACTIONS } from '@/lib/auditFormat';
import { useTranslation } from 'react-i18next';
// Initializes the shared i18next singleton. Islands hydrate independently, so
// an island that hydrates before whichever other island happens to pull i18n in
// would otherwise render raw keys (and mismatch the SSR markup).
import '../../lib/i18n';
import { useDashboardQuery, type DashboardQueryState } from '../../hooks/useDashboardQuery';
import { useNavViewer } from '../../lib/navVisibility';
import { isNavGateVisible, navItemHref } from '../../lib/navGates';
import { isNavEntryVisible } from '../../lib/paletteIndex';
import { useKnownAutopayEnabled } from '../../lib/autopayVisibility';
import { getPartnersMe } from '../../lib/api/partnersMe';
import { claimSamePageHashClick } from '../../lib/samePageHashClick';
import { useAiOperatorTasksGate, useFlowsGate } from '../../stores/featuresStore';
import { useExtensionNavigation } from '../extensions/useExtensionNavigation';
import { EXTENSION_NAV_FEATURE, footerNav, navSections, topLevelNav } from '../layout/Sidebar';
import { EmptyState } from '../shared/EmptyState';
import { PageHeader } from '../shared/PageHeader';
import KpiStrip from './KpiStrip';
import AlertsFeed from './AlertsFeed';
import FleetStatusCard from './FleetStatusCard';
import SecurityPostureCard from './SecurityPostureCard';
import PatchComplianceCard from './PatchComplianceCard';
import VulnerabilitiesCard from './VulnerabilitiesCard';
import RecentActivity from './RecentActivity';
import RecentlyViewedCard, { RECENTLY_VIEWED_LIMIT } from './RecentlyViewedCard';
import DashboardGroupsCard from './DashboardGroupsCard';
import { dashboardGroupCountsById, dashboardGroupCountsRequest, dashboardGroupsInScope } from './dashboardGroupCounts';
import { OPEN_ALERT_STATUSES } from './dashboardLinks';
import { useReadRights } from './useReadRights';
import { DASHBOARD_GROUPS_PATH } from '../../lib/dashboardGroups';
import { pollWhileVisible } from '../../lib/pollWhileVisible';
import { useRecentsStore, selectRecentEntries } from '../../stores/recentsStore';
import type {
  AlertsFeedData,
  AlertsSummary,
  AuditLogEntry,
  DeviceStats,
  OfflineDevice,
  PatchCompliance,
  SecurityOverview,
  TicketStats,
  VulnerabilityStats,
} from './types';

function getGreetingKey(): string {
  const hour = new Date().getHours();
  if (hour < 12) return 'dashboard.greeting.morning';
  if (hour < 17) return 'dashboard.greeting.afternoon';
  return 'dashboard.greeting.evening';
}

const ALERTS_PATH = `/alerts?status=${OPEN_ALERT_STATUSES.join(',')}&limit=6`;

const AUDIT_PATH = `/audit-logs/logs?limit=5&skipCount=true&excludeActions=${encodeURIComponent(
  DEFAULT_DASHBOARD_EXCLUDE_ACTIONS.join(',')
)}`;

/**
 * The dashboard island. Owns one refresh cycle for every widget: `tick`
 * bumps every 60s (and by 5 on manual refresh), the heavier posture
 * endpoints only re-poll every 5th tick, and every query re-fetches when
 * the global org scope changes.
 */
/** The offline devices seen last. The device list's query leaves out a device in maintenance, as the Offline count does. */
const offlineDevicesQuery = (orgId: string | null): DeviceListQuery => ({
  scope: orgId ? { orgIds: [orgId] } : {},
  class: 'agent',
  filter: { operator: 'AND', conditions: [{ field: 'status', operator: 'equals', value: 'offline' }] },
  sort: { key: 'lastSeen', dir: 'desc' },
  page: 1,
  pageSize: 25,
  includeTotal: false,
});

/** The pages of the left menu, in its order, without this page; Settings stands at its foot. */
const MENU_PAGES = [...topLevelNav, ...navSections.flatMap((section) => section.items)].filter((item) => item.href !== '/');

/** The permissions that the cards' routes ask for. Tickets have a tile, not a card. */
const CARD_PERMISSIONS = [['devices', 'read'], ['alerts', 'read'], ['audit', 'read']] as const;

/** The slots that are asked for only with the right to read them, beside the activity. */
const GATED_READS = ['alerts', 'tickets'] as const;

/** What a role without a card has of the figures that belong to the cards. */
const NOT_READ: DashboardQueryState<never> = { data: null, error: null, isLoading: false, isFetching: false, unavailable: true, staleScope: false };

/**
 * In place of the cards when the role may read none of them (Partner Billing, a
 * service desk): the pages of the left menu that this person can open.
 */
function NoCardsState({ besideOthers }: {
  /** The ticket tile or the recently viewed card stands above, so it is not "nothing". */
  besideOthers: boolean;
}) {
  const { t } = useTranslation('common');
  const viewer = useNavViewer();
  const { enabled: flowsEnabled } = useFlowsGate();
  const { enabled: aiOperatorTasksEnabled } = useAiOperatorTasksGate();
  const autopayEnabled = useKnownAutopayEnabled();
  const extensions = useExtensionNavigation();
  // What the partner has switched on; the route answers partner users only, as for the menu.
  const scope = viewer.getScope();
  const [partner, setPartner] = useState({ wispEnabled: false, aiForOfficeEnabled: false });
  useEffect(() => {
    if (scope !== 'partner') return;
    let live = true;
    getPartnersMe()
      .then(({ data }) => {
        const answer = data as { wispEnabled?: unknown; aiForOfficeEnabled?: unknown } | null;
        if (live) setPartner({ wispEnabled: answer?.wispEnabled === true, aiForOfficeEnabled: answer?.aiForOfficeEnabled === true });
      })
      .catch((err: unknown) => console.warn('[dashboard] reading what the partner has switched on failed', err));
    return () => { live = false; };
  }, [scope]);

  const context = { ...viewer, ...partner, flowsEnabled, aiOperatorTasksEnabled, autopayEnabled };
  const linkOf = (item: (typeof MENU_PAGES)[number]) => ({
    href: navItemHref(item, flowsEnabled),
    icon: item.icon,
    name: t(/* i18n-dynamic */ item.labelKey ?? '', { defaultValue: item.name }),
  });
  const visible = (item: (typeof MENU_PAGES)[number]) => isNavEntryVisible(item.href, context);
  const links = [
    ...MENU_PAGES.filter(visible).map(linkOf),
    ...extensions
      .filter(({ href }) => isNavGateVisible({ feature: EXTENSION_NAV_FEATURE[href.split('/')[2] ?? ''] }, context))
      .map((link) => ({ ...link, icon: Puzzle })),
    ...footerNav.filter(visible).map(linkOf),
  ];
  return (
    <EmptyState
      testId="dashboard-no-cards"
      headingLevel={2}
      icon={<LayoutDashboard className="h-7 w-7" />}
      title={besideOthers ? t('dashboard.noCards.titleBesideTickets') : t('dashboard.noCards.title')}
      description={besideOthers ? t('dashboard.noCards.descriptionBesideTickets') : t('dashboard.noCards.description')}
      action={
        <ul className="flex max-w-2xl flex-wrap justify-center gap-2">
          {links.map((link) => (
            <li key={link.href}>
              <a
                href={link.href}
                onClick={(event) => claimSamePageHashClick(event)}
                className="inline-flex min-h-10 items-center gap-2 rounded-md border px-4 py-2 text-sm font-medium transition-colors hover:bg-muted"
              >
                <link.icon className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
                {link.name}
              </a>
            </li>
          ))}
        </ul>
      }
    />
  );
}

export default function DashboardPage() {
  const { t } = useTranslation('common');
  const { user } = useAuthStore();
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  const [greeting, setGreeting] = useState(t('dashboard.greeting.welcome'));
  const [tick, setTick] = useState(0);
  const [updatedText, setUpdatedText] = useState('');

  // The recents store is filled client-side after hydration; render the card
  // only once mounted so the first client render matches the server HTML.
  const recentDevices = useRecentsStore((s) => s.devices);
  const recentPages = useRecentsStore((s) => s.pages);
  const [mounted, setMounted] = useState(false);
  useEffect(() => { setMounted(true); }, []);
  const recentEntries = useMemo(
    () =>
      mounted
        ? selectRecentEntries({ devices: recentDevices, pages: recentPages }, window.location.pathname, RECENTLY_VIEWED_LIMIT)
        : [],
    [mounted, recentDevices, recentPages],
  );
  const showRecentlyViewed = recentEntries.length > 0;

  // Heavy endpoints (security/patch/vuln aggregations) poll at 1/5th the
  // rate of the cheap counters. A manual refresh bumps tick by 5 so it
  // always crosses a boundary and refreshes these too.
  const heavyTick = Math.floor(tick / 5);

  const devices = useDashboardQuery<DeviceStats>('/devices/stats', tick, (j: any) => j.data);
  const rights = useReadRights(GATED_READS);
  const alertsSummary = rights.settled(
    'alerts',
    useDashboardQuery<AlertsSummary>('/alerts/summary', tick, (j: any) => j, { enabled: rights.enabled('alerts') }),
  );
  // No sort param: the alerts list always orders by triggeredAt desc.
  const alerts = rights.settled(
    'alerts',
    useDashboardQuery<AlertsFeedData>(
      ALERTS_PATH,
      tick,
      (j: any) => ({ rows: j.data ?? [], total: typeof j.pagination?.total === 'number' ? j.pagination.total : null }),
      { enabled: rights.enabled('alerts') },
    ),
  );
  const offlineBody = useMemo(() => JSON.stringify(offlineDevicesQuery(currentOrgId)), [currentOrgId]);
  const offline = useDashboardQuery<OfflineDevice[]>(
    '/devices/query',
    tick,
    (j: any) => j.data ?? [],
    { init: { method: 'POST', body: offlineBody, skipOrgIdInjection: true } },
  );
  const tickets = rights.settled(
    'tickets',
    useDashboardQuery<TicketStats>('/tickets/stats', tick, (j: any) => j.data, { enabled: rights.enabled('tickets') }),
  );
  // GET /audit-logs/logs requires audit:read, which read-only roles such as
  // Partner Viewer lack — skip the request rather than 403 every tick (#10295).
  // Permissions still loading (undefined) also skip; the slot fetches once they land.
  const activity = useDashboardQuery<AuditLogEntry[]>(
    AUDIT_PATH,
    tick,
    (j: any) => j.logs ?? j.auditLogs ?? j.data ?? [],
    { enabled: hasPermission(user?.permissions, 'audit', 'read') }
  );
  const patch = useDashboardQuery<PatchCompliance>('/patches/compliance', heavyTick, (j: any) => j.data);
  const security = useDashboardQuery<SecurityOverview>('/security/dashboard', heavyTick, (j: any) => j.data);
  const vulns = useDashboardQuery<VulnerabilityStats>('/vulnerabilities/stats', heavyTick, (j: any) => j);

  // Device groups card (#13139): the groups the user shows, then one counts
  // request for those in the switcher's scope. A remove (or a refused counts
  // read) re-reads the groups by bumping `groupEdits`; the sum of two
  // increasing counters changes whenever either does.
  const [groupEdits, setGroupEdits] = useState(0);
  const rereadGroups = useCallback(() => setGroupEdits((c) => c + 1), []);
  const dashboardGroups = useDashboardQuery<DashboardGroup[]>(DASHBOARD_GROUPS_PATH, tick + groupEdits, (j: any) => j.data ?? []);
  const countedGroupIds = useMemo(
    () => dashboardGroupsInScope(dashboardGroups.data ?? [], currentOrgId).shown.map((g) => g.id),
    [dashboardGroups.data, currentOrgId],
  );
  const countsBody = useMemo(
    () =>
      countedGroupIds.length === 0
        ? ''
        : JSON.stringify(
            dashboardGroupCountsRequest(currentOrgId ? { scope: 'org', orgId: currentOrgId } : { scope: 'all' }, countedGroupIds),
          ),
    [countedGroupIds, currentOrgId],
  );
  // The selector reads the ids of the request it answers: a body change
  // re-fetches and drops the older answer, so the two always match.
  const groupCounts = useDashboardQuery<Record<string, number>>(
    '/devices/query/counts',
    tick,
    (j) => dashboardGroupCountsById(j, countedGroupIds),
    { enabled: countedGroupIds.length > 0, init: { method: 'POST', body: countsBody, skipOrgIdInjection: true } },
  );

  useEffect(() => {
    setGreeting(t(/* i18n-dynamic */ getGreetingKey()));
  }, [t]);

  // Auto-refresh every 60 seconds. Missed ticks count, so the heavy cards catch up too.
  useEffect(() => pollWhileVisible((due) => setTick((c) => c + due), 60_000), []);

  const allQueries = [devices, alertsSummary, alerts, offline, tickets, activity, patch, security, vulns, dashboardGroups, groupCounts];
  // The page is as old as the oldest figures on it.
  const readTimes = allQueries.flatMap((q) => (q.data != null && q.updatedAt !== undefined ? [q.updatedAt] : []));
  const lastUpdated = readTimes.length > 0 ? Math.min(...readTimes) : null;

  // Update the "updated Xs ago" text every 10 seconds.
  useEffect(() => {
    if (lastUpdated === null) return;
    const tickText = () => {
      const diffMs = Date.now() - lastUpdated;
      const diffSecs = Math.floor(diffMs / 1000);
      const diffMins = Math.floor(diffMs / 60000);
      if (diffSecs < 10) setUpdatedText(t('dashboard.updated.justNow'));
      else if (diffMins < 1) setUpdatedText(t('dashboard.updated.secondsAgo', { count: diffSecs }));
      else if (diffMins < 60) setUpdatedText(t('dashboard.updated.minutesAgo', { count: diffMins }));
      else setUpdatedText(t('dashboard.updated.hoursAgo', { count: Math.floor(diffMs / 3600000) }));
    };
    tickText();
    const interval = setInterval(tickText, 10_000);
    return () => clearInterval(interval);
  }, [lastUpdated, t]);

  // Keep the AI sidebar's page context current.
  useEffect(() => {
    useAiStore.getState().setPageContext({
      type: 'dashboard',
      ...(devices.data ? { deviceCount: devices.data.total } : {}),
      ...(alertsSummary.data ? { alertCount: alertsSummary.data.byStatus.active } : {}),
    });
  }, [devices.data, alertsSummary.data]);

  const refresh = () => setTick((c) => c + 5);
  const firstName = user?.name?.split(' ')[0];
  const isRefreshing = allQueries.some((q) => q.isFetching);
  // Widgets keep stale data on a failed poll — that's deliberate — but the
  // failure itself must be visible somewhere, or a wall-mounted dashboard
  // ages silently during an outage.
  const refreshFailed = allQueries.some((q) => q.error != null && q.data != null);
  // When these two cards draw nothing: the other one then takes the whole row.
  const showAlertsFeed = !alerts.unavailable;
  const showFleetStatus = devices.data ? devices.data.total > 0 : !devices.unavailable;
  const showPosture = !(security.unavailable && patch.unavailable && vulns.unavailable);
  const showSideColumn = !dashboardGroups.unavailable || showRecentlyViewed;
  // The role decides, not the refusals: a 403 can have another cause (an address
  // that is not allowed), and a failed read is no card for a role without one.
  // The first answers are awaited, since the stored permissions may be out of date.
  const noCards =
    user?.permissions !== undefined &&
    !CARD_PERMISSIONS.some(([resource, action]) => hasPermission(user.permissions, resource, action)) &&
    [devices, alertsSummary, alerts, patch, security, vulns, dashboardGroups].every((q) => !q.isLoading && !q.data) &&
    !tickets.isLoading;
  const ticketTile = tickets.data !== null || (tickets.error != null && hasPermission(user?.permissions, 'tickets', 'read'));

  return (
    <div className="space-y-6">
      <PageHeader
        title={firstName ? `${greeting}, ${firstName}` : greeting}
        testId="dashboard-header"
        headingTestId="dashboard-heading"
        actions={
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            {refreshFailed && (
              <span className="rounded-full bg-warning/15 px-2 py-0.5 font-medium text-warning-strong" role="status">
                {t('dashboard.refreshFailed')}
              </span>
            )}
            {updatedText && (
              <span data-testid="dashboard-updated" title={t('dashboard.updated.oldest')}>{updatedText}</span>
            )}
            <button
              type="button"
              onClick={refresh}
              className="rounded-md p-1 transition-colors hover:bg-muted"
              title={t('dashboard.refresh')}
              aria-label={t('dashboard.refresh')}
            >
              <RefreshCw className={cn('h-3.5 w-3.5', isRefreshing && 'animate-spin')} />
            </button>
          </div>
        }
      />

      {noCards ? (
        <>
          {ticketTile && <KpiStrip devices={NOT_READ} alerts={NOT_READ} tickets={tickets} patch={NOT_READ} onRetry={refresh} />}
          {showRecentlyViewed && <RecentlyViewedCard entries={recentEntries} />}
          <NoCardsState besideOthers={ticketTile || showRecentlyViewed} />
        </>
      ) : (
        <>
          <KpiStrip devices={devices} alerts={alertsSummary} tickets={tickets} patch={patch} onRetry={refresh} />

          {/* `grid-cols-1` is minmax(0, 1fr): without it one long device name sets the width of the whole column. */}
          <div className={cn('grid grid-cols-1 items-start gap-6', showAlertsFeed && showFleetStatus && 'lg:grid-cols-3')}>
            {showAlertsFeed && (
              <div className={cn('min-w-0', showFleetStatus && 'lg:col-span-2')}>
                <AlertsFeed
                  alerts={alerts}
                  summary={alertsSummary}
                  devices={devices}
                  showOrg={currentOrgId === null}
                  onRetry={refresh}
                />
              </div>
            )}
            <FleetStatusCard
              devices={devices}
              offline={offline}
              alerts={alertsSummary}
              showOrg={currentOrgId === null}
              onChanged={refresh}
            />
          </div>

          {showPosture && (
            <div className="grid grid-cols-1 items-start gap-6 md:grid-cols-2 xl:grid-cols-3">
              <SecurityPostureCard security={security} />
              <PatchComplianceCard patch={patch} />
              <VulnerabilitiesCard vulns={vulns} devices={devices} />
            </div>
          )}

          <div className={cn('grid grid-cols-1 items-start gap-6', showSideColumn && 'lg:grid-cols-3')}>
            <div className={cn('min-w-0', showSideColumn && 'lg:col-span-2')}>
              <RecentActivity activity={activity} onRetry={refresh} />
            </div>
            {showSideColumn && (
              <div data-testid="dashboard-side-column" className="flex min-w-0 flex-col gap-6">
                <DashboardGroupsCard
                  groups={dashboardGroups}
                  counts={groupCounts}
                  currentOrgId={currentOrgId}
                  onGroupsChanged={rereadGroups}
                  onRetry={refresh}
                />
                {showRecentlyViewed && <RecentlyViewedCard entries={recentEntries} />}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}
