import { useCallback, useEffect, useId, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react';
import { FileText, HardDrive, ListChecks, Network, Package, Printer, Radar } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { resolveAlertTitle } from '@breeze/shared';
import { formatDateOnly, utcDateOnly } from '@/lib/dateOnly';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { formatNumber } from '@/lib/i18n/format';
import { useAuditActionFormatter } from '@/lib/auditFormat';
import type { AlertRow, AlertsFeedData, AuditLogEntry } from '@/components/dashboard/types';
import { auditResourceLink } from '@/components/audit/auditResourceLink';
import {
  AuditCorrectionMark,
  AuditCorrectsNote,
  useAuditCorrectionText,
  type AuditCorrectionFields,
} from '@/components/audit/AuditCorrectionMark';
import { AuditResultChip } from '../../audit/AuditResultChip';
import { amountsByCode, formatByCurrency } from '@/components/billing/shared/format';
import { UserLink } from '@/components/remote/UserLink';
import { EntityLink } from '@/components/shared/EntityLink';
import { encodeAlertsHash, type AlertsLink } from '@/components/alerts/alertsHash';
import { severityOrder, type AlertSeverity } from '@/components/alerts/alertConfig';
import AlertSubjectChip, { isDeviceAlert } from '@/components/alerts/AlertSubjectChip';
import HashLink from '@/components/shared/HashLink';
import { useListFocus } from '@/components/shared/list/useListFocus';
import ReadFailed from '@/components/shared/ReadFailed';
import { StateRegion } from '@/components/shared/states';
import RecordJumpOffs, { type JumpOff } from '@/components/shared/RecordJumpOffs';
import {
  activeContractsHash,
  awaitingCustomerTicketsHash,
  devicesInStateHash,
  openAlertsHash,
  orgBackups,
  orgConfigPolicies,
  orgCustomFields,
  orgNetworkAssets,
  orgNetworkMap,
  orgPrinters,
  orgSoftwareInventory,
  overdueInvoicesHash,
} from '@/lib/orgLinks';
import { usePermissions } from '@/lib/permissions';
import { cn } from '@/lib/utils';
import { useOrgStore } from '@/stores/orgStore';
import OrgKeyDatesCard from './OrgKeyDatesCard';
import { useLatest, type OrgFetch, type OrgSummary } from './orgRecordFetch';
import { ORG_RECORD_TABS, type OrgRecordTab, type ServiceManagementMode } from './orgRecordTabs';
import { useSwitchToOrgFirst } from './useSwitchToOrgFirst';

export interface OrgOverviewTabProps {
  orgId: string;
  orgFetch: OrgFetch;
  summary: OrgSummary | null;
  summaryFailed: boolean;
  /** Reads the summary again: its counts and the list below belong together. */
  onReadSummaryAgain?: () => unknown;
  /**
   * The partner's Service Management mode (#5075 W04). Anything but `native`
   * withdraws the three stats the module owns.
   *
   * Deliberately COARSER than the tab gate in `orgRecordTabs.ts`, which keeps
   * the Tickets tab under `external` because it lists the shadow rows Breeze
   * still writes. A summary COUNT is the part that misleads under `external`:
   * it would read as the customer's ticket position while the real numbers live
   * in the PSA. The tab, which links out to those rows, does not have that
   * problem. `off` hides all three for the plainer reason that none of them
   * exist.
   *
   * Defaults to `native` so a caller that has not wired the store yet (and any
   * existing test) keeps today's behaviour.
   */
  mode?: ServiceManagementMode;
  /**
   * The record tabs this user can open (`visibleTabs`). A stat links to its
   * tab only when the tab is in this list: a link to a hidden tab would bounce
   * straight back to Overview, which reads as a broken link. Defaults to every
   * tab for callers that do not gate.
   */
  tabs?: readonly OrgRecordTab[];
  /**
   * An archived org's summary, alerts and activity reads all 404 by design
   * (sweep B3): the API scopes those endpoints to accessible orgs, and
   * archived is deliberately outside that set. Rendering the stats and the
   * two feeds anyway produced a wall of "Couldn't load…" error panels
   * instead of the read-only state the banner above already announces. When
   * true, skip the fetches entirely and show one quiet notice instead.
   */
  archived?: boolean;
}

/** Stats owned by the Service Management module; hidden unless mode is `native`. */
const SERVICE_MANAGEMENT_STAT_KEYS: ReadonlySet<string> = new Set(['tickets', 'contracts', 'invoices']);

/**
 * Where a stat leads: a record tab, with `hash` for some of its rows only, or a
 * page outside the record.
 */
type StatTarget =
  | { tab: OrgRecordTab; hash?: string }
  | { href: string; onClick?: (event: MouseEvent<HTMLAnchorElement>) => void };

/** One number inside a fleet stat. Zero-valued metrics are never built. */
interface Metric {
  key: string;
  value: number;
  label: string;
  /** Exactly the rows that `value` counts. */
  target: StatTarget;
  /** Colour only for a non-zero severe count. */
  tone?: 'critical' | 'high';
}

interface FleetStat {
  key: 'devices' | 'alerts' | 'tickets';
  label: string;
  /** All the rows that the metrics count. */
  target: StatTarget;
  metrics: Metric[];
  /** Muted copy shown in place of (or after) the numbers: "All online". */
  note?: string;
}

interface AccountStat {
  key: 'contracts' | 'invoices' | 'contacts' | 'portalUsers';
  label: string;
  target: StatTarget;
  value: string;
  sub?: string;
  /** The sub-line counts rows of its own: a link beside the stat's, in the critical tone. */
  subTarget?: StatTarget;
}

const TONE_CLASS: Record<NonNullable<Metric['tone']>, string> = {
  critical: 'text-destructive',
  // The bright --warning is ~2.3:1 on a light card; --warning-strong is the
  // amber that passes AA (~4.5:1) as text there.
  high: 'text-warning-strong',
};

/** The alerts that the summary counts as critical: the list and its link ask for the same ones. */
const CRITICAL_ALERTS = { status: ['active', 'acknowledged'], severity: ['critical'] } satisfies AlertsLink;
const CRITICAL_ALERTS_PATH = `/alerts?status=${CRITICAL_ALERTS.status.join(',')}&severity=${CRITICAL_ALERTS.severity.join(',')}&limit=10`;
/** Every device state but removed, in the order the strip shows them. */
const DEVICE_STATES = ['online', 'offline', 'maintenance', 'quarantined', 'updating', 'pending'] as const;
/** What the strip calls "other": neither critical nor high. */
const OTHER_SEVERITIES: AlertSeverity[] = severityOrder.filter((severity) => severity !== 'critical' && severity !== 'high');
/** The figures of the Invoices tab: the summary has one sum over every currency, which is no amount. */
const INVOICE_TOTALS_PATH = '/invoices/totals';
type ActivityRow = AuditLogEntry & AuditCorrectionFields;

const RECENT_ACTIVITY_PATH = '/audit-logs/logs?limit=20&skipCount=true';

/** Feed timestamps: date plus minute-precision time (no seconds). */
const FEED_TIME_FORMAT = { dateStyle: 'medium', timeStyle: 'short' } as const;

interface OutstandingInvoices {
  byCurrency: Array<{ code: string; amount: number }>;
  fallbackCurrencyCode: string | null;
}

/** Throws for an answer without amounts, so that the feed reads as failed. */
function outstandingFrom(body: Record<string, unknown>): OutstandingInvoices {
  const data = body.data as { outstanding?: unknown; fallbackCurrencyCode?: unknown } | undefined;
  if (!Array.isArray(data?.outstanding)) throw new Error('Malformed invoice totals');
  const byCurrency = amountsByCode(data.outstanding);
  if (byCurrency.some(({ amount }) => !Number.isFinite(amount))) throw new Error('Malformed invoice amount');
  return { byCurrency, fallbackCurrencyCode: typeof data.fallbackCurrencyCode === 'string' ? data.fallbackCurrencyCode : null };
}

/** `null` = still loading; `'failed'` = we could not find out; otherwise rows. */
type FeedState<T> = T | 'failed' | null;

/**
 * One feed load, with "we could not find out" kept distinct from "there is
 * nothing".
 *
 * A non-2xx is a FAILURE, not an empty list. Collapsing a 403 (no
 * `alerts:read`) or a 500 into `[]` renders "No open critical alerts" — a
 * confident false negative in a monitoring tool, which a tech triaging a
 * customer could reasonably act on by not escalating. It is the same lie the
 * summary stats deliberately avoid by omitting a section rather than showing a
 * zero; the feeds have to hold the same line.
 */
async function loadFeed<T>(
  request: Promise<Response>,
  pick: (body: Record<string, unknown>) => T,
  label: string,
): Promise<T | 'failed'> {
  try {
    const res = await request;
    if (!res.ok) {
      console.warn(`[OrgRecord] ${label} feed failed: HTTP ${res.status}`);
      return 'failed';
    }
    return pick((await res.json()) as Record<string, unknown>);
  } catch (err) {
    console.warn(`[OrgRecord] ${label} feed failed`, err);
    return 'failed';
  }
}

/** One number of the strip, or its heading: a target of its own that stays in line with the text around it. */
const METRIC_CLASS = '-mx-1 rounded px-1 py-1';

const STAT_LINK_CLASS =
  'transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring';

/**
 * A stat's container: a link when it has somewhere the user can go, a plain
 * block otherwise. The test id stays on whichever element renders, so callers
 * can assert "linked" vs "not linked" on the same id.
 */
function StatContainer({
  target,
  testId,
  className,
  children,
  as: Plain = 'div',
}: {
  target: StatTarget | null;
  testId: string;
  className: string;
  children: ReactNode;
  /** The plain element. */
  as?: 'div' | 'span';
}) {
  if (!target) {
    return (
      <Plain data-testid={testId} className={className}>
        {children}
      </Plain>
    );
  }
  if ('tab' in target) {
    return (
      <HashLink hash={target.hash ?? target.tab} data-testid={testId} className={`${className} ${STAT_LINK_CLASS}`}>
        {children}
      </HashLink>
    );
  }
  return (
    <a href={target.href} onClick={target.onClick} data-testid={testId} className={`${className} ${STAT_LINK_CLASS}`}>
      {children}
    </a>
  );
}

/**
 * Whether the actor has a row in Settings, Users. An agent or a key has an id
 * without one, and so has a customer of the portal or of AI for Office, whom
 * the log calls a user as well. The details name such a customer, under one of
 * two keys; the `portal.` actions do not, and only a customer writes them.
 */
const isStaffAction = (row: AuditLogEntry): boolean =>
  row.user?.role === 'user' &&
  !row.action.startsWith('portal.') &&
  row.details?.principal !== 'portal_user' &&
  row.details?.principalType !== 'portal_user';

/**
 * The record's landing tab, in two tiers.
 *
 * Tier 1, the fleet strip, answers "is this customer OK": devices online and
 * offline, open alerts by severity, open tickets. Tier 2, the account row, is
 * the money-and-people context (contracts, outstanding invoices, contacts,
 * portal users) beside the key dates card. A stat links to where its detail
 * lives when this user can open it, and each number of the strip to exactly the
 * rows it counts.
 *
 * A stat whose summary section is ABSENT is not rendered at all — the API omits
 * sections the caller cannot read, and a "0" there would be a confident lie
 * about a customer's fleet. Within a present FLEET section a zero reads as
 * muted words ("All online", "No open alerts"), never as a big 0; the account
 * row shows its counts as plain small numbers.
 * The two feeds below hold the same line: a failed load says so, rather than
 * rendering the empty state.
 */
export default function OrgOverviewTab({
  orgId,
  orgFetch,
  summary,
  summaryFailed,
  onReadSummaryAgain,
  mode = 'native',
  tabs = ORG_RECORD_TABS,
  archived = false,
}: OrgOverviewTabProps) {
  const { t } = useTranslation(['organizations', 'common', 'discovery', 'devices', 'alerts']);
  const { can } = usePermissions();
  // What each part is read with. Without it the part is neither asked for nor shown.
  const mayReadActivity = can('audit', 'read');
  const mayReadAlerts = can('alerts', 'read');
  const mayReadKeyDates = can('contracts', 'read');
  const orgName = useOrgStore((s) => s.organizations.find((o) => o.id === orgId)?.name);
  const formatAuditAction = useAuditActionFormatter();
  const correctionText = useAuditCorrectionText();
  const fleetHeadingId = useId();
  const accountHeadingId = useId();
  const [activity, setActivity] = useState<FeedState<ActivityRow[]>>(null);
  const [alerts, setAlerts] = useState<FeedState<AlertsFeedData>>(null);
  const activityLatest = useLatest<ActivityRow[] | 'failed'>();
  const alertsLatest = useLatest<AlertsFeedData | 'failed'>();
  const [outstanding, setOutstanding] = useState<FeedState<OutstandingInvoices>>(null);
  const outstandingLatest = useLatest<OutstandingInvoices | 'failed'>();

  const loadFeeds = useCallback(async () => {
    // The two feeds are independent: one failing must leave the other, and the stats, intact.
    const activityRun = mayReadActivity && activityLatest
      .run(
        loadFeed<ActivityRow[]>(
          orgFetch(RECENT_ACTIVITY_PATH),
          (j) => (j.logs ?? j.auditLogs ?? j.data ?? []) as ActivityRow[],
          'activity',
        ),
      )
      .then((result) => result !== undefined && setActivity(result));

    const alertsRun = mayReadAlerts && alertsLatest
      .run(
        loadFeed<AlertsFeedData>(
          orgFetch(CRITICAL_ALERTS_PATH),
          (j) => {
            const total = (j.pagination as { total?: unknown } | undefined)?.total;
            return { rows: (j.data ?? []) as AlertRow[], total: typeof total === 'number' ? total : null };
          },
          'critical alerts',
        ),
      )
      .then((result) => result !== undefined && setAlerts(result));

    await Promise.all([activityRun, alertsRun]);
  }, [orgFetch, activityLatest, alertsLatest, mayReadActivity, mayReadAlerts]);

  useEffect(() => {
    if (archived) return;
    void loadFeeds();
  }, [loadFeeds, orgId, archived]);

  const accountRef = useRef<HTMLElement>(null);
  useListFocus(accountRef, t('orgRecord.overview.account.title'));
  const showsInvoices = !archived && mode === 'native' && summary?.invoices !== undefined;
  const loadOutstanding = useCallback(async () => {
    if (!showsInvoices) return;
    const result = await outstandingLatest.run(loadFeed(orgFetch(INVOICE_TOTALS_PATH), outstandingFrom, 'invoice totals'));
    if (result !== undefined) setOutstanding(result);
  }, [showsInvoices, orgFetch, outstandingLatest]);
  useEffect(() => {
    setOutstanding(null);
    void loadOutstanding();
  }, [loadOutstanding, orgId]);

  /** Every Retry on the tab. An amount that is there stays until the new one is. */
  const retry = () => {
    setOutstanding((prev) => (prev === 'failed' ? null : prev));
    void loadFeeds();
    void loadOutstanding();
  };

  /** A tab target survives only if this user can open that tab. */
  const resolveTarget = (target: StatTarget | null): StatTarget | null =>
    target && 'tab' in target && !tabs.includes(target.tab) ? null : target;

  // Software inventory, network assets and the map read the header's organization;
  // policies carry theirs in their hash and just go.
  const switchToOrgFirst = useSwitchToOrgFirst(orgId, orgName);

  /** The click switches first; in a new tab `/alerts?orgId=` switches by itself. Both keep the filter. */
  const criticalAlertsHash = encodeAlertsHash(CRITICAL_ALERTS);
  const openCriticalAlerts = (event: MouseEvent<HTMLAnchorElement>) => switchToOrgFirst(event, `/alerts${criticalAlertsHash}`);

  const jumpOffs = useMemo<JumpOff[]>(
    () => [
      {
        id: 'policies',
        label: t('common:nav.configPolicies'),
        href: orgConfigPolicies(orgId),
        icon: <FileText className="h-4 w-4" aria-hidden="true" />,
        permission: { resource: 'devices', action: 'read' },
      },
      {
        id: 'software',
        label: t('common:nav.softwareInventory'),
        href: orgSoftwareInventory(orgId),
        icon: <Package className="h-4 w-4" aria-hidden="true" />,
        onClick: switchToOrgFirst,
        permission: { resource: 'devices', action: 'read' },
      },
      {
        id: 'networkAssets',
        label: t('discovery:discoveryPage.siteJumpOffs.networkAssets'),
        href: orgNetworkAssets(orgId),
        icon: <Radar className="h-4 w-4" aria-hidden="true" />,
        onClick: switchToOrgFirst,
        permission: { resource: 'devices', action: 'read' },
      },
      {
        id: 'networkMap',
        label: t('discovery:discoveryPage.siteJumpOffs.networkMap'),
        // The map needs both grants; an entry carries one, so the other gates the href.
        href: can('topology', 'read') ? orgNetworkMap(orgId) : null,
        icon: <Network className="h-4 w-4" aria-hidden="true" />,
        onClick: switchToOrgFirst,
        permission: { resource: 'devices', action: 'read' },
      },
      {
        id: 'printers',
        label: t('common:nav.printers'),
        href: orgPrinters(orgId),
        icon: <Printer className="h-4 w-4" aria-hidden="true" />,
        onClick: switchToOrgFirst,
        permission: { resource: 'devices', action: 'read' },
      },
      {
        id: 'backups',
        label: t('common:nav.deviceBackup'),
        href: orgBackups(orgId),
        icon: <HardDrive className="h-4 w-4" aria-hidden="true" />,
        onClick: switchToOrgFirst,
        permission: { resource: 'backup', action: 'read' },
      },
      {
        id: 'customFields',
        label: t('common:nav.customFields'),
        href: orgCustomFields(orgId),
        icon: <ListChecks className="h-4 w-4" aria-hidden="true" />,
        onClick: switchToOrgFirst,
        permission: { resource: 'devices', action: 'read' },
      },
    ],
    [orgId, can, t, switchToOrgFirst],
  );

  const alertsHref = `/alerts?orgId=${encodeURIComponent(orgId)}`;
  // The record has no alerts tab. As with the critical alerts, `/alerts?orgId=`
  // switches by itself in a new tab (#9108), and the click switches first.
  const alertsTarget = (severity?: AlertSeverity[]): StatTarget => {
    const hash = openAlertsHash(severity);
    return { href: `${alertsHref}${hash}`, onClick: (event) => switchToOrgFirst(event, `/alerts${hash}`) };
  };
  const countedCritical = summary?.alerts?.critical ?? 0;
  const criticalTotal = alerts && alerts !== 'failed' ? (alerts.total ?? countedCritical) : 0;
  const fleet: FleetStat[] = [];
  if (summary?.devices) {
    const { total, online } = summary.devices;
    const metrics: Metric[] = [];
    let note: string | undefined;
    if (total === 0) {
      note = t('orgRecord.overview.fleet.noDevices');
    } else if (online === total) {
      metrics.push({ key: 'total', value: total, label: t('orgRecord.overview.fleet.total'), target: { tab: 'devices' } });
      note = t('orgRecord.overview.fleet.allOnline');
    } else {
      for (const state of DEVICE_STATES) {
        const value = summary.devices[state] ?? 0;
        // The words of the Devices tab.
        if (value > 0) {
          metrics.push({
            key: state,
            value,
            label: t(/* i18n-dynamic */ `devices:deviceList.statuses.full.${state}`),
            target: { tab: 'devices', hash: devicesInStateHash(state) },
          });
        }
      }
      metrics.push({ key: 'total', value: total, label: t('orgRecord.overview.fleet.total'), target: { tab: 'devices' } });
    }
    fleet.push({ key: 'devices', label: t('orgRecord.overview.tiles.devices'), target: { tab: 'devices' }, metrics, note });
  }
  if (summary?.alerts) {
    const { open, critical, high } = summary.alerts;
    const other = Math.max(0, open - critical - high);
    const metrics: Metric[] = [];
    if (critical > 0) {
      metrics.push({ key: 'critical', value: critical, label: t('orgRecord.overview.fleet.critical'), target: alertsTarget(['critical']), tone: 'critical' });
    }
    if (high > 0) metrics.push({ key: 'high', value: high, label: t('orgRecord.overview.fleet.high'), target: alertsTarget(['high']), tone: 'high' });
    if (other > 0) metrics.push({ key: 'other', value: other, label: t('orgRecord.overview.fleet.otherAlerts'), target: alertsTarget(OTHER_SEVERITIES) });
    fleet.push({
      key: 'alerts',
      label: t('orgRecord.overview.tiles.alerts'),
      target: alertsTarget(),
      metrics,
      note: metrics.length === 0 ? t('orgRecord.overview.fleet.noAlerts') : undefined,
    });
  }
  if (summary?.tickets) {
    const { open, awaitingCustomer } = summary.tickets;
    const metrics: Metric[] = [];
    if (open > 0) metrics.push({ key: 'open', value: open, label: t('orgRecord.tickets.tabs.open'), target: { tab: 'tickets' } });
    if (awaitingCustomer > 0) {
      metrics.push({
        key: 'awaiting',
        value: awaitingCustomer,
        label: t('orgRecord.overview.fleet.awaitingCustomer'),
        target: { tab: 'tickets', hash: awaitingCustomerTicketsHash() },
      });
    }
    fleet.push({
      key: 'tickets',
      label: t('orgRecord.overview.tiles.tickets'),
      target: { tab: 'tickets' },
      metrics,
      note: metrics.length === 0 ? t('orgRecord.overview.fleet.noTickets') : undefined,
    });
  }

  const account: AccountStat[] = [];
  if (summary?.contracts) {
    account.push({
      key: 'contracts',
      label: t('orgRecord.overview.tiles.contracts'),
      target: { tab: 'billing', hash: activeContractsHash() },
      value: formatNumber(summary.contracts.active),
      sub: summary.contracts.nextRenewalAt
        ? t('orgRecord.overview.tiles.contractsSub', { date: formatDateOnly(utcDateOnly(summary.contracts.nextRenewalAt)) })
        : t('orgRecord.overview.tiles.contractsNoRenewal'),
    });
  }
  if (summary?.invoices) {
    const overdue = summary.invoices.overdueCount > 0;
    account.push({
      key: 'invoices',
      label: t('orgRecord.overview.account.invoices'),
      // The amount is of invoices in several statuses, and the list's filter takes one: all of them.
      target: { tab: 'billing' },
      // One amount for each currency; never the summary's sum over all of them.
      value: outstanding === null
        ? '…'
        : outstanding === 'failed'
          ? t('orgRecord.overview.account.invoicesFailed')
          : formatByCurrency(outstanding.byCurrency, outstanding.fallbackCurrencyCode ?? summary.invoices.currencyCode),
      sub: overdue
        ? t('orgRecord.overview.tiles.invoicesOverdue', { count: summary.invoices.overdueCount })
        : summary.invoices.nextDueAt
          ? t('orgRecord.overview.tiles.invoicesSub', { date: formatDateOnly(utcDateOnly(summary.invoices.nextDueAt)) })
          : t('orgRecord.overview.tiles.invoicesNothingDue'),
      subTarget: overdue ? { tab: 'billing', hash: overdueInvoicesHash() } : undefined,
    });
  }
  if (summary?.contacts) {
    account.push({
      key: 'contacts',
      label: t('orgRecord.overview.tiles.contacts'),
      target: { tab: 'contacts' },
      value: formatNumber(summary.contacts.count),
    });
  }
  if (summary?.portalUsers) {
    account.push({
      key: 'portalUsers',
      label: t('orgRecord.overview.tiles.portalUsers'),
      // Portal users are managed on the org's settings page, not a record tab.
      target: { href: `/settings/organizations/${encodeURIComponent(orgId)}#portal` },
      value: formatNumber(summary.portalUsers.count),
    });
  }

  // Filtered once, after every push, rather than guarding each push: a stat
  // added later cannot slip past the module gate by forgetting the condition —
  // it only has to be named in SERVICE_MANAGEMENT_STAT_KEYS to be covered.
  const moduleGate = <T extends { key: string }>(stats: T[]): T[] =>
    mode === 'native' ? stats : stats.filter((stat) => !SERVICE_MANAGEMENT_STAT_KEYS.has(stat.key));
  const visibleFleet = moduleGate(fleet);
  const visibleAccount = moduleGate(account);

  if (archived) {
    return (
      <div data-testid="org-overview-tab" className="space-y-6">
        <p data-testid="org-overview-archived-notice" className="text-sm text-muted-foreground">
          {t('orgRecord.overview.archivedNotice')}
        </p>
      </div>
    );
  }

  return (
    <div data-testid="org-overview-tab" className="space-y-6">
      <StateRegion label={t('orgRecord.tabs.overview')} className="space-y-6">
      {summaryFailed && (
        onReadSummaryAgain
          ? <ReadFailed message={t('orgRecord.overview.noSummary')} onRetry={onReadSummaryAgain} variant="warning" testId="org-overview-summary-error" />
          : <p data-testid="org-overview-summary-error" className="text-sm text-muted-foreground">{t('orgRecord.overview.noSummary')}</p>
      )}

      <RecordJumpOffs entries={jumpOffs} couldNotLoadLabel={t('orgRecord.overview.noSummary')} />
      </StateRegion>

      {visibleFleet.length > 0 && (
        <section data-testid="org-overview-fleet" aria-labelledby={fleetHeadingId} className="space-y-2">
          <h2 id={fleetHeadingId} className="text-sm font-semibold">
            {t('orgRecord.overview.fleet.title')}
          </h2>
          <div className="flex flex-col divide-y overflow-hidden rounded-lg border bg-card md:flex-row md:divide-x md:divide-y-0">
            {visibleFleet.map((stat) => (
              <div
                key={stat.key}
                role="group"
                aria-labelledby={`${fleetHeadingId}-${stat.key}`}
                data-testid={`org-overview-stat-${stat.key}`}
                className="min-w-0 flex-1 px-4 py-2"
              >
                <StatContainer
                  as="span"
                  target={resolveTarget(stat.target)}
                  testId={`org-overview-stat-${stat.key}-link`}
                  className={`${METRIC_CLASS} inline-block text-xs font-medium text-muted-foreground`}
                >
                  <span id={`${fleetHeadingId}-${stat.key}`}>{stat.label}</span>
                </StatContainer>
                <div className="flex flex-wrap items-end gap-x-5">
                  {stat.metrics.map((metric) => (
                    <StatContainer
                      key={metric.key}
                      as="span"
                      target={resolveTarget(metric.target)}
                      testId={`org-overview-stat-${stat.key}-${metric.key}`}
                      className={`${METRIC_CLASS} flex flex-col`}
                    >
                      <span
                        className={`text-lg font-semibold leading-tight tabular-nums ${metric.tone ? TONE_CLASS[metric.tone] : ''}`}
                      >
                        {formatNumber(metric.value)}
                      </span>{' '}
                      <span className="text-xs text-muted-foreground">{metric.label}</span>
                    </StatContainer>
                  ))}
                  {stat.note && <span className="pb-1 text-sm text-muted-foreground">{stat.note}</span>}
                </div>
              </div>
            ))}
          </div>
        </section>
      )}

      <div data-testid="org-overview-account-tier" className="grid grid-cols-1 items-start gap-4 empty:hidden lg:grid-cols-3">
        {visibleAccount.length > 0 && (
          <section
            ref={accountRef}
            data-testid="org-overview-account"
            aria-labelledby={accountHeadingId}
            className={cn('space-y-2', mayReadKeyDates ? 'lg:col-span-2' : 'lg:col-span-3')}
          >
            <h2 id={accountHeadingId} className="text-sm font-semibold">
              {t('orgRecord.overview.account.title')}
            </h2>
            <div className="grid grid-cols-1 gap-1 rounded-lg border bg-card p-1 sm:grid-cols-2 2xl:grid-cols-4">
              {visibleAccount.map((stat) => (
                <div key={stat.key} className="flex flex-col">
                  <StatContainer
                    target={resolveTarget(stat.target)}
                    testId={`org-overview-stat-${stat.key}`}
                    className="block grow rounded-md px-3 py-2"
                  >
                    <span className="block text-xs text-muted-foreground">{stat.label}</span>
                    <span className="block text-sm font-semibold tabular-nums">{stat.value}</span>
                    {stat.sub && !stat.subTarget && (
                      <span className="block text-xs text-muted-foreground">{stat.sub}</span>
                    )}
                  </StatContainer>
                  {/* Beside the link, not in it. */}
                  {stat.sub && stat.subTarget && (
                    <StatContainer
                      as="span"
                      target={resolveTarget(stat.subTarget)}
                      testId={`org-overview-stat-${stat.key}-overdue`}
                      className={`mx-2 mb-1 self-start rounded px-1 py-1 text-xs ${TONE_CLASS.critical}`}
                    >
                      {stat.sub}
                    </StatContainer>
                  )}
                  {stat.key === 'invoices' && outstanding === 'failed' && (
                    <button
                      type="button"
                      data-testid="org-overview-invoices-retry"
                      onClick={() => void loadOutstanding()}
                      className="self-start px-3 pb-2 text-xs text-primary hover:underline"
                    >
                      {t('orgRecord.actions.retry')}
                    </button>
                  )}
                </div>
              ))}
            </div>
          </section>
        )}
        {mayReadKeyDates && (
          <div className={visibleAccount.length > 0 ? undefined : 'lg:col-span-3'}>
            <OrgKeyDatesCard orgId={orgId} orgFetch={orgFetch} />
          </div>
        )}
      </div>

      <div className={cn('grid grid-cols-1 gap-4 empty:hidden', mayReadAlerts && mayReadActivity && 'lg:grid-cols-2')}>
        {mayReadAlerts && <section data-testid="org-overview-critical-alerts" className="rounded-lg border bg-card">
          <header className="flex items-center justify-between border-b px-4 py-2.5">
            <h2 className="text-sm font-semibold">{t('orgRecord.overview.criticalAlerts.title')}</h2>
            <a
              className="text-xs text-primary hover:underline"
              href={`${alertsHref}${criticalAlertsHash}`}
              onClick={openCriticalAlerts}
            >
              {t('orgRecord.overview.criticalAlerts.viewAll')}
            </a>
          </header>
          {alerts === null ? (
            <div className="space-y-2 px-4 py-3">
              <div className="h-3 w-3/4 animate-pulse rounded bg-muted" />
              <div className="h-3 w-1/2 animate-pulse rounded bg-muted" />
            </div>
          ) : alerts === 'failed' ? (
            <div data-testid="org-overview-critical-alerts-failed" className="px-4 py-4 text-sm">
              <p className="text-muted-foreground">{t('orgRecord.overview.criticalAlerts.failed')}</p>
              <button type="button" onClick={retry} className="mt-2 text-xs text-primary hover:underline">
                {t('orgRecord.actions.retry')}
              </button>
            </div>
          ) : alerts.rows.length === 0 && countedCritical > 0 ? (
            <div data-testid="org-overview-critical-alerts-mismatch" className="px-4 py-4 text-sm">
              <p className="text-muted-foreground">
                {t('orgRecord.overview.criticalAlerts.mismatch', { count: countedCritical })}
              </p>
              <button
                type="button"
                onClick={() => {
                  onReadSummaryAgain?.();
                  retry();
                }}
                className="mt-2 text-xs text-primary hover:underline"
              >
                {t('orgRecord.actions.retry')}
              </button>
            </div>
          ) : alerts.rows.length === 0 ? (
            <p className="px-4 py-4 text-sm text-muted-foreground">{t('orgRecord.overview.criticalAlerts.empty')}</p>
          ) : (
            <>
            <ul className="divide-y">
              {alerts.rows.map((alert) => (
                <li key={alert.id} data-testid={`org-overview-critical-alert-${alert.id}`} className="px-4 py-2.5 text-sm [overflow-wrap:anywhere]">
                  <a className="font-medium hover:underline" href={`/alerts/${alert.id}`}>
                    {resolveAlertTitle(alert.title ?? alert.message, alert.subjectName || alert.deviceHostname, alert.id)}
                  </a>
                  <p className="mt-0.5 text-xs text-muted-foreground">
                    {alert.ownerKind && alert.ownerKind !== 'device' ? (
                      <>
                        <AlertSubjectChip {...alert} />
                        {' · '}
                      </>
                    ) : alert.deviceHostname && (
                      <>
                        <EntityLink kind="device" id={isDeviceAlert(alert) ? alert.deviceId ?? '' : ''} name={alert.deviceHostname} tone="muted" />
                        {' · '}
                      </>
                    )}
                    {t(/* i18n-dynamic */ `alerts:alertList.statusLabel.${alert.status}`, { defaultValue: alert.status })}
                    {' · '}
                    {formatDateTime(alert.triggeredAt ?? alert.createdAt, FEED_TIME_FORMAT)}
                  </p>
                </li>
              ))}
            </ul>
            {criticalTotal > alerts.rows.length && (
              <p
                data-testid="org-overview-critical-alerts-more"
                className="border-t px-4 py-2 text-xs text-muted-foreground"
              >
                {t('orgRecord.overview.criticalAlerts.more', { shown: alerts.rows.length, count: criticalTotal })}
              </p>
            )}
            </>
          )}
        </section>}

        {mayReadActivity && <section data-testid="org-overview-activity" className="rounded-lg border bg-card">
          <header className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 border-b px-4 py-2.5">
            <h2 className="text-sm font-semibold">{t('orgRecord.overview.activity.title')}</h2>
            <div className="flex items-center gap-3">
              {summary?.lastActivityAt && (
                <span className="text-xs text-muted-foreground">
                  {t('orgRecord.overview.lastActivity', {
                    date: formatDateTime(summary.lastActivityAt, FEED_TIME_FORMAT),
                  })}
                </span>
              )}
              {tabs.includes('activity') && (
                <HashLink
                  hash="activity"
                  data-testid="org-overview-activity-view-all"
                  className="text-xs text-primary hover:underline"
                >
                  {t('orgRecord.overview.activity.viewAll')}
                </HashLink>
              )}
            </div>
          </header>
          {activity === null ? (
            <div className="space-y-2 px-4 py-3">
              <div className="h-3 w-2/3 animate-pulse rounded bg-muted" />
              <div className="h-3 w-1/2 animate-pulse rounded bg-muted" />
            </div>
          ) : activity === 'failed' ? (
            <div data-testid="org-overview-activity-failed" className="px-4 py-4 text-sm">
              <p className="text-muted-foreground">{t('orgRecord.overview.activity.failed')}</p>
              <button type="button" onClick={retry} className="mt-2 text-xs text-primary hover:underline">
                {t('orgRecord.actions.retry')}
              </button>
            </div>
          ) : activity.length === 0 ? (
            <p className="px-4 py-4 text-sm text-muted-foreground">{t('orgRecord.overview.activity.empty')}</p>
          ) : (
            <ul className="max-h-80 divide-y overflow-y-auto">
              {activity.map((row) => {
                const actor = row.userName ?? row.user?.name;
                const resourceName = row.resource?.name;
                const resourceLink = auditResourceLink(
                  {
                    action: row.action,
                    resourceType: row.resource?.type ?? '',
                    resourceId: row.resource?.id,
                    details: JSON.stringify(row.details ?? {}),
                  },
                  can,
                );
                return (
                  <li key={row.id} className="px-4 py-2 text-sm [overflow-wrap:anywhere]">
                    <span className="font-medium">{formatAuditAction(row.action)}</span>
                    {/* The stored failure of a correcting entry is about the entry it corrects. */}
                    {row.result && row.result !== 'success' && !row.corrects && (
                      <>{' '}<AuditResultChip result={row.result} /></>
                    )}
                    {row.correction && (
                      <AuditCorrectionMark
                        outcome={row.correction.outcome}
                        sentence={correctionText.sentence(row.correction)}
                        className="ml-2 max-w-full whitespace-normal px-2 py-0.5"
                      />
                    )}
                    {row.corrects && <AuditCorrectsNote corrects={row.corrects} className="mt-0.5" />}
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      {actor && (
                        <>
                          <UserLink id={isStaffAction(row) ? row.user?.id ?? null : null} name={actor} />
                          {' · '}
                        </>
                      )}
                      {resourceName && (
                        <>
                          {resourceLink ? <EntityLink {...resourceLink} name={resourceName} tone="muted" /> : <span>{resourceName}</span>}
                          {' · '}
                        </>
                      )}
                      {formatDateTime(row.timestamp ?? row.createdAt ?? '', FEED_TIME_FORMAT)}
                    </p>
                  </li>
                );
              })}
            </ul>
          )}
        </section>}
      </div>
    </div>
  );
}
