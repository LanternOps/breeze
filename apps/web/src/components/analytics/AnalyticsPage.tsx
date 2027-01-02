import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { usePageHistory } from '@/lib/usePageHistory';
import { useHashState } from '@/lib/useHashState';
import MaturityBadge from '@/components/shared/MaturityBadge';
import { OverflowTabs, overflowPanelId, overflowTabId } from '../shared/OverflowTabs';
import { PageHeader } from '../shared/PageHeader';
import {
  Activity,
  AlertTriangle,
  Cast,
  ChevronRight,
  HardDrive,
  Loader2,
  RefreshCw,
  ShieldCheck,
  TrendingDown,
  TrendingUp,
  WifiOff,
  type LucideIcon
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import {
  analyticsHashWith,
  DEFAULT_ANALYTICS_VIEW,
  isCompleteCustomRange,
  keepInAddress,
  parseAnalyticsHash,
  type AnalyticsRange,
  type AnalyticsTab,
  type AnalyticsView,
  type CustomRange
} from './analyticsHash';
import ChartWidget from './ChartWidget';
import GaugeWidget from './GaugeWidget';
import QueryBuilder, { metricLabelKey, type QueryResult } from './QueryBuilder';
import StorageRunway from './StorageRunway';
import SLAComplianceCard, { type SlaExclusions } from './SLAComplianceCard';
import SlaAgreementPicker, { type SlaAgreement } from './SlaAgreementPicker';
import SLAEmptyState from './SLAEmptyState';
import Sparkline from '../dashboard/Sparkline';
import { METRIC_LINK_CLASS } from '../dashboard/metricLinkClass';
import { visibleMetricHref, type DashboardData, type MetricKey } from '../dashboard/dashboardLinks';
import { utcWeekStart } from './weekBucket';
import { AccessDenied, ErrorState, loadErrorFromThrown, LoadErrorState, MissingValue, type LoadError } from '../shared/states';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { HttpError, throwIfNotOk } from '@/lib/httpError';
import { FilterSelect } from '../shared/FilterSelect';
import { cn, formatNumber } from '@/lib/utils';
import { formatDate, formatTime } from '@/lib/dateTimeFormat';
import { utcDateOnly } from '@/lib/dateOnly';
import { useNavViewer } from '@/lib/navVisibility';
import { formatPercent } from '@/lib/i18n/format';
import { useStableT } from '@/lib/i18n/useStableT';

const dashboardOptions: Array<{ value: AnalyticsTab; labelKey: string; icon: ReactNode }> = [
  { value: 'operations', labelKey: 'analytics.analyticsPage.dashboardOptions.operations', icon: <Activity className="h-4 w-4" aria-hidden="true" /> },
  { value: 'capacity', labelKey: 'analytics.analyticsPage.dashboardOptions.capacity', icon: <HardDrive className="h-4 w-4" aria-hidden="true" /> },
  { value: 'sla', labelKey: 'analytics.analyticsPage.dashboardOptions.sla', icon: <ShieldCheck className="h-4 w-4" aria-hidden="true" /> }
];

/** Online devices the Query Builder covers at most. */
const QUERY_DEVICE_LIMIT = 100;

/** Agreements the SLA tab lists (the API's own page limit); it says when there are more. */
const SLA_AGREEMENT_LIMIT = 100;

/** Floors of the compliance gauge, the ones the dashboard's patch compliance tile uses. */
const COMPLIANCE_FLOORS = { warning: 90, critical: 70 };

/** The reads of this page; its error line names them by `analyticsPage.sources`. */
const READ_SOURCES = ['metrics', 'analytics', 'performance', 'os', 'alerts', 'compliance', 'sla', 'devices'] as const;
type ReadSource = (typeof READ_SOURCES)[number];

const UNREAD: LoadError = { kind: 'error', retryable: true };

const TAB_PREFIX = 'analytics-tab-';

const dateRanges: Array<{ value: AnalyticsRange; labelKey: string }> = [
  { value: '24h', labelKey: 'analytics.analyticsPage.dateRanges.last24Hours' },
  { value: '7d', labelKey: 'analytics.analyticsPage.dateRanges.last7Days' },
  { value: '30d', labelKey: 'analytics.analyticsPage.dateRanges.last30Days' },
  { value: 'custom', labelKey: 'analytics.analyticsPage.dateRanges.customRange' }
];

type PerformancePoint = {
  timestamp: string;
  /** Null: nothing was measured at this time. */
  cpu: number | null;
  memory: number | null;
};

type OsDistributionPoint = {
  name: string;
  value: number;
  /** Absent when the answer names no type and version: such a row opens no list. */
  osType?: string;
  osVersion?: string;
};

type AlertSeverityKey = 'critical' | 'high' | 'medium' | 'low';

type AlertRow = {
  severity: AlertSeverityKey;
  count: number;
};

/** A figure that is absent was not read: it is drawn as missing, never as 0. */
type SummaryMetrics = {
  uptime?: number;
  /** No enrolled device, so there is no uptime. The API answers 0 for that. */
  nothingToMeasure?: boolean;
  uptimeChange?: number;
  uptimeChangeLabel?: string;
  sessions?: number;
  sessionsChange?: number;
  sessionsChangeLabel?: string;
};

type ComplianceStats = {
  /** Null when no rate was read. */
  complianceRate: number | null;
  /** False when the response proves there is nothing to evaluate (zero checks). */
  hasChecks?: boolean;
  totalPolicies?: number;
  enabledPolicies?: number;
};

type SlaSummary = {
  /** Null when the definition targets no measurable device yet. */
  uptime: number | null;
  target?: number;
  /** Name of the SLA definition the figures belong to. */
  name?: string;
  /** Whose definition it is. */
  orgId?: string;
  exclusions?: SlaExclusions;
};

const isRecord = (value: unknown): value is Record<string, unknown> => (
  Boolean(value) && typeof value === 'object' && !Array.isArray(value)
);

const getRecord = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});

const parseNumber = (value: unknown): number | undefined => {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
};

const pickOptionalNumber = (...values: unknown[]): number | undefined => {
  for (const value of values) {
    const parsed = parseNumber(value);
    if (parsed !== undefined) return parsed;
  }
  return undefined;
};

const pickNumber = (...values: unknown[]): number => pickOptionalNumber(...values) ?? 0;

const normalizeTrendData = (raw: unknown): Array<{ timestamp: string; value: number }> => {
  if (!Array.isArray(raw)) return [];

  return raw
    .map((item, index) => {
      const record = getRecord(item);
      const label = record.timestamp ?? record.label ?? record.period ?? record.date;
      const timestamp = label ? String(label) : String(index + 1);
      const value = pickOptionalNumber(record.value, record.count, record.metric, record.total, record.average);
      if (value === undefined) return null;
      return { timestamp, value };
    })
    .filter((item): item is { timestamp: string; value: number } => Boolean(item));
};

const UTC_MIDNIGHT_RE = /^\d{4}-\d{2}-\d{2}T00:00:00(?:\.0+)?Z$/;

/**
 * `/metrics/trends` day buckets arrive as UTC-midnight instants but mean a
 * calendar date; reduce them to `YYYY-MM-DD` so the axis does not label them a
 * day early west of UTC (#10937). Any other label passes through unchanged.
 */
const dayBucketLabel = (label: string): string =>
  UTC_MIDNIGHT_RE.test(label) ? utcDateOnly(label) : label;

export const normalizePerformanceData = (raw: unknown): PerformancePoint[] => {
  const record = getRecord(raw);
  const seriesRecord = isRecord(record.series) ? record.series : record;
  const cpuSeries = Array.isArray(seriesRecord.cpu) ? seriesRecord.cpu : null;
  const memorySeries = Array.isArray(seriesRecord.memory)
    ? seriesRecord.memory
    : Array.isArray(seriesRecord.ram)
      ? seriesRecord.ram
      : null;

  if (cpuSeries || memorySeries) {
    const merged = new Map<string, PerformancePoint>();
    const addSeries = (series: unknown[], key: 'cpu' | 'memory') => {
      series.forEach((entry, index) => {
        const item = getRecord(entry);
        const label = item.timestamp ?? item.time ?? item.label ?? item.bucket;
        const timestamp = label ? dayBucketLabel(String(label)) : String(index + 1);
        const value = pickOptionalNumber(item.value, item.percent, item.usage, item[key]) ?? null;
        const existing = merged.get(timestamp) ?? { timestamp, cpu: null, memory: null };
        existing[key] = value;
        merged.set(timestamp, existing);
      });
    };

    if (cpuSeries) addSeries(cpuSeries, 'cpu');
    if (memorySeries) addSeries(memorySeries, 'memory');
    return Array.from(merged.values());
  }

  const data = Array.isArray(raw)
    ? raw
    : Array.isArray(record.data)
      ? record.data
      : Array.isArray(record.series)
        ? record.series
        : [];

  if (!Array.isArray(data)) return [];

  return data.map((entry, index) => {
    const item = getRecord(entry);
    const label = item.timestamp ?? item.time ?? item.label ?? item.bucket;
    const timestamp = label ? dayBucketLabel(String(label)) : String(index + 1);
    const metrics = getRecord(item.metrics);
    const value = getRecord(item.value);
    const cpu = pickOptionalNumber(
      item.cpu,
      item.cpuPercent,
      item.cpuUsage,
      metrics.cpu,
      metrics.cpuPercent,
      value.cpu
    ) ?? null;
    const memory = pickOptionalNumber(
      item.memory,
      item.memoryPercent,
      item.ram,
      item.mem,
      metrics.memory,
      metrics.ram,
      value.memory
    ) ?? null;
    return { timestamp, cpu, memory };
  });
};

const normalizeOsDistribution = (raw: unknown): OsDistributionPoint[] => {
  const record = getRecord(raw);
  const data = Array.isArray(raw)
    ? raw
    : Array.isArray(record.data)
      ? record.data
      : Array.isArray(record.distribution)
        ? record.distribution
        : null;

  if (data && Array.isArray(data)) {
    return data
      .map((entry) => {
        const item = getRecord(entry);
        const label = item.name ?? item.os ?? item.label ?? item.key;
        if (!label) return null;
        const value = pickNumber(item.value, item.count, item.total, item.percentage);
        const { osType, osVersion } = item;
        return {
          name: String(label),
          value,
          ...(typeof osType === 'string' && typeof osVersion === 'string' ? { osType, osVersion } : {})
        };
      })
      .filter((item): item is OsDistributionPoint => item !== null);
  }

  const distribution = isRecord(record.distribution)
    ? record.distribution
    : isRecord(record.os)
      ? record.os
      : record;

  return Object.entries(distribution)
    .map(([key, value]) => ({ name: key, value: pickNumber(value) }))
    .filter(item => item.name);
};

/**
 * Open alerts (active and acknowledged) by severity: the set the dashboard
 * counts under the same words. Null when the answer does not carry it.
 */
const readOpenAlertRows = (raw: unknown): AlertRow[] | null => {
  const record = getRecord(raw);
  const source = isRecord(record.data) ? record.data : record;
  if (!isRecord(source.openBySeverity)) return null;
  const open = source.openBySeverity;
  return (['critical', 'high', 'medium', 'low'] as const).map(severity => ({
    severity,
    count: pickNumber(open[severity])
  }));
};

const normalizeComplianceStats = (raw: unknown): ComplianceStats => {
  const record = getRecord(raw);
  const source = isRecord(record.data) ? record.data : record;
  const overview = getRecord(source.complianceOverview);
  let complianceRate = pickOptionalNumber(
    source.complianceRate,
    source.complianceScore,
    source.compliance_score
  );

  if (complianceRate === undefined) {
    const compliant = pickNumber(overview.compliant);
    const nonCompliant = pickNumber(overview.non_compliant, overview.nonCompliant);
    const pending = pickNumber(overview.pending);
    const error = pickNumber(overview.error);
    const total = compliant + nonCompliant + pending + error;
    if (total > 0) {
      complianceRate = Math.round((compliant / total) * 100);
    }
  }

  const overviewTotal = ['compliant', 'non_compliant', 'nonCompliant', 'pending', 'error']
    .reduce((sum, key) => sum + pickNumber(overview[key]), 0);
  const hasOverview = Object.keys(overview).length > 0;

  return {
    hasChecks: hasOverview ? overviewTotal > 0 : undefined,
    complianceRate: complianceRate ?? null,
    totalPolicies: pickOptionalNumber(source.totalPolicies, source.total, source.policyCount),
    enabledPolicies: pickOptionalNumber(source.enabledPolicies, source.enabled)
  };
};

/**
 * Null when the payload carries no compliance figure at all (e.g. no SLA
 * definitions exist yet) — rendering that as 0% would read as a breach.
 */
const normalizeSla = (raw: unknown): SlaSummary | null => {
  const record = getRecord(raw);
  const source = Array.isArray(record.data) && record.data.length > 0 ? record.data[0] : record;
  const sourceRecord = getRecord(source);

  const uptime = pickOptionalNumber(
    sourceRecord.uptime,
    sourceRecord.compliancePercentage,
    sourceRecord.compliance
  );
  if (uptime === undefined) return null;

  return {
    uptime,
    target: pickOptionalNumber(sourceRecord.targetPercentage, sourceRecord.target, sourceRecord.slaTarget)
  };
};

/**
 * Exclusions as the compliance route applied them (`exclusions`). Undefined
 * when the route did not report them: the definition's own flags say what was
 * requested, not what was applied, so they are not shown as fact.
 */
const normalizeSlaExclusions = (complianceExclusions: unknown): SlaExclusions | undefined => {
  if (!isRecord(complianceExclusions)) return undefined;
  const maintenance = complianceExclusions.maintenanceWindows;
  return {
    weekends: complianceExclusions.weekends === true,
    maintenance: maintenance === 'applied'
      ? 'applied'
      : maintenance === 'skipped_too_many_devices'
        ? 'skipped'
        : maintenance === 'unavailable'
          ? 'unavailable'
          : 'off'
  };
};

const fetchJson = async (url: string) => {
  const response = throwIfNotOk(await fetchWithAuth(url));
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    // A 200 with an unparseable body (proxy error page, truncated response)
    // is a failure, not data — surface it through the per-source catch
    // instead of letting the normalizers render it as zeros.
    throw new Error('Unparseable response body');
  }
};

/**
 * Code `GET /metrics/trends` returns when the caller is site-restricted.
 * `metric_rollups` is pre-aggregated per organization and carries no site axis,
 * so the API denies the whole aggregate rather than serving org-wide numbers to
 * a user who may only see some sites.
 */
const SITE_SCOPED_TRENDS_CODE = 'SITE_SCOPED_TRENDS_UNAVAILABLE';

type TrendsResult =
  | { unavailable: true }
  | { unavailable: false; data: unknown };

/**
 * Reads `/metrics/trends`, inspecting the response before generic parsing so the
 * documented site-scope denial can be told apart from an ordinary failure. The
 * denial is an expected state for restricted users — every other failure still
 * throws and is reported through the page's normal error handling.
 */
const fetchTrends = async (url: string): Promise<TrendsResult> => {
  const response = await fetchWithAuth(url);
  const text = await response.text();
  let payload: unknown = null;
  let parseFailed = false;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      parseFailed = true;
    }
  }

  if (!response.ok) {
    if (response.status === 403 && getRecord(payload).code === SITE_SCOPED_TRENDS_CODE) {
      return { unavailable: true };
    }
    throw new HttpError(response.status, response.statusText);
  }

  if (parseFailed) {
    // Same rule as fetchJson: an ok-but-unparseable body is a failure, not an
    // empty chart.
    throw new Error('Unparseable response body');
  }

  return { unavailable: false, data: payload };
};

interface AnalyticsPageProps {
  timezone?: string;
}

/** Fleet-wide roll-up shown in the KPI strip and the trend card. Null: not read. */
type FleetSummary = {
  totalDevices: number | null;
  onlineDevices: number | null;
  offlineDevices: number | null;
  trendData: Array<{ timestamp: string; value: number }>;
  trendLabel: string;
};

/** The one series the API names, in English (`GET /analytics/executive-summary`); any other name is shown as sent. */
const WEEKLY_ENROLLMENTS = 'Weekly enrollments';

const SEVERITY_TONES: Record<AlertSeverityKey, string> = {
  critical: 'bg-destructive',
  high: 'bg-warning-strong',
  medium: 'bg-warning',
  low: 'bg-info'
};

/** The registry's name of each severity's open alerts. */
const SEVERITY_METRICS: Record<AlertSeverityKey, MetricKey> = {
  critical: 'kpi.critical',
  high: 'kpi.high',
  medium: 'kpi.medium',
  low: 'analytics.lowAlerts'
};

type KpiTile = {
  key: string;
  label: string;
  value: ReactNode;
  icon: LucideIcon;
  iconTone: string;
  href?: string | null;
  change?: number;
  changeLabel?: string;
  sub?: string;
  /** The list `sub` counts; a link beside the tile's own, never inside it. */
  subHref?: string | null;
  subTone?: 'success' | 'warning' | 'destructive' | 'muted';
};

/**
 * One figure of the strip. The tile is no link itself: the link on its value
 * stretches over the whole tile, and the one on `sub` lies above it, so both
 * open by mouse and by keyboard without one being inside the other.
 */
function KpiTileCard({ tile }: { tile: KpiTile }) {
  const id = useId();
  const testId = `analytics-tile-${tile.key}`;
  const valueClass = 'text-2xl font-semibold tracking-tight';
  const subClass = cn(
    'truncate text-xs font-medium',
    tile.subTone === 'success' && 'text-success',
    tile.subTone === 'warning' && 'text-warning-strong',
    tile.subTone === 'destructive' && 'text-destructive',
    (!tile.subTone || tile.subTone === 'muted') && 'text-muted-foreground'
  );
  return (
    <div
      data-testid={testId}
      className={cn(
        'relative rounded-lg border bg-card px-4 py-3',
        tile.href && 'transition-colors hover:border-primary/40 hover:bg-muted/30'
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <span id={`${id}-label`} className="min-w-0 wrap-break-word text-xs font-medium text-muted-foreground">{tile.label}</span>
        <tile.icon className={cn('h-4 w-4 shrink-0', tile.iconTone)} aria-hidden="true" />
      </div>
      <div className="mt-1 flex items-baseline gap-1.5">
        {tile.href ? (
          <a
            id={`${id}-value`}
            href={tile.href}
            aria-labelledby={`${id}-label ${id}-value`}
            data-testid={`${testId}-link`}
            className={cn(
              valueClass,
              'after:absolute after:inset-0 after:rounded-lg focus-visible:outline-none focus-visible:after:ring-2 focus-visible:after:ring-ring'
            )}
          >
            {tile.value}
          </a>
        ) : (
          <span className={valueClass}>{tile.value}</span>
        )}
        {tile.change !== undefined && (
          <span
            className={cn(
              'inline-flex items-center gap-0.5 truncate text-xs font-medium',
              tile.change >= 0 ? 'text-success' : 'text-destructive'
            )}
            title={tile.changeLabel}
          >
            {tile.change >= 0 ? <TrendingUp className="h-3 w-3" /> : <TrendingDown className="h-3 w-3" />}
            {formatPercent(Math.abs(tile.change) / 100, { maximumFractionDigits: 1 })}
            {tile.changeLabel && <span className="text-muted-foreground">{tile.changeLabel}</span>}
          </span>
        )}
        {tile.sub && (tile.subHref ? (
          <a href={tile.subHref} data-testid={`${testId}-sub-link`} className={cn(METRIC_LINK_CLASS, subClass, 'relative z-10')}>
            {tile.sub}
          </a>
        ) : (
          <span className={subClass}>{tile.sub}</span>
        ))}
      </div>
    </div>
  );
}

/** Slices beyond the top five collapse into one neutral "Other" segment. */
const OS_PIE_SLICE_LIMIT = 5;

/** `YYYY-MM-DD` for a local calendar day — the value shape `<input type="date">` uses. */
const toDateInputValue = (date: Date) => {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
};

export default function AnalyticsPage({ timezone }: AnalyticsPageProps) {
  usePageHistory();
  const { t } = useTranslation(['reports', 'common']);
  const viewer = useNavViewer();
  /** The list a number counts, or null when there is none or the viewer cannot open it. */
  const linkTo = useCallback(
    (key: MetricKey, data?: DashboardData) => visibleMetricHref(key, viewer, data),
    [viewer]
  );
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  // Null until the address was read, so its range is the first one asked for.
  const [view, setView] = useHashState<AnalyticsView | null>(null, parseAnalyticsHash);
  const { tab: selectedDashboard, range: dateRange } = view ?? DEFAULT_ANALYTICS_VIEW;
  const viewRead = view !== null;
  // The date inputs edit a draft; only an applied range is requested (#9942),
  // so typing a date no longer reloads every card per keystroke.
  const [customStartDate, setCustomStartDate] = useState('');
  const [customEndDate, setCustomEndDate] = useState('');
  /** The custom range applied last; it outlives a change to a fixed range. */
  const [appliedCustomRange, setAppliedCustomRange] = useState<CustomRange | null>(null);
  const [summaryMetrics, setSummaryMetrics] = useState<SummaryMetrics>({});
  const [performanceData, setPerformanceData] = useState<PerformancePoint[]>([]);
  // True only for the documented site-scope denial: the performance card is
  // hidden instead of rendered empty, and the denial is not counted as a page
  // error. (The weekly-trend sparkline card is unrelated and stays visible.)
  const [performanceUnavailable, setPerformanceUnavailable] = useState(false);
  const [osDistribution, setOsDistribution] = useState<OsDistributionPoint[]>([]);
  const [alertRows, setAlertRows] = useState<AlertRow[]>([]);
  const [complianceStats, setComplianceStats] = useState<ComplianceStats>({ complianceRate: null });
  // Bumped by the Refresh and Retry buttons so the Storage runway list reloads
  // with the page; it does not follow the date range (it is not a range read).
  const [runwayRefreshToken, setRunwayRefreshToken] = useState(0);
  const [slaSummary, setSlaSummary] = useState<SlaSummary | null>(null);
  // The SLA listing loaded and holds no definition (#9940) — distinct from a
  // load failure, which the error banner reports instead.
  const [slaEmpty, setSlaEmpty] = useState(false);
  const organizations = useOrgStore(state => state.organizations);
  const allOrgs = useOrgStore(state => state.allOrgs);
  const [slaAgreements, setSlaAgreements] = useState<SlaAgreement[]>([]);
  const [slaTotal, setSlaTotal] = useState(0);
  const [selectedSlaId, setSelectedSlaId] = useState<string | null>(null);
  // The choice outlives a refresh, so the loader reads it without depending on it.
  const selectedSlaRef = useRef<string | null>(null);
  const loadSeq = useRef(0);
  // Only the newest read of an agreement's figure may draw.
  const slaSeq = useRef(0);
  const [slaLoading, setSlaLoading] = useState(false);
  /** Why the chosen agreement has no figure; a listing that failed is in `readErrors`. */
  const [slaFailure, setSlaFailure] = useState<LoadError | null>(null);
  const [fleetSummary, setFleetSummary] = useState<FleetSummary>({
    totalDevices: null,
    onlineDevices: null,
    offlineDevices: null,
    trendData: [],
    trendLabel: t('analytics.analyticsPage.trend.operationalHealth')
  });
  const [deviceIds, setDeviceIds] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [readErrors, setReadErrors] = useState<Partial<Record<ReadSource, LoadError>>>({});
  const [lastUpdated, setLastUpdated] = useState<Date | null>(null);
  const [exploreOpen, setExploreOpen] = useState(false);
  const [queryResult, setQueryResult] = useState<{ metric: string; data: Array<{ timestamp: string; value: number | null }> } | null>(null);

  // The tab, the range and the storage list's window and page live in the URL
  // hash, so a view survives a reload and can be linked directly.
  const changeView = useCallback((change: Partial<AnalyticsView>) => {
    keepInAddress(change);
    setView(parseAnalyticsHash(window.location.hash));
  }, [setView]);

  const selectDashboard = useCallback((tab: string) => {
    // Unlike a filter, a tab is a step of Back.
    window.location.hash = analyticsHashWith({ tab: tab as AnalyticsTab });
    setView(parseAnalyticsHash(window.location.hash));
  }, [setView]);

  // The dates of the range on screen; from the address, so also on load and with Back.
  const customStart = view?.custom?.start;
  const customEnd = view?.custom?.end;
  if (customStart && customEnd && (appliedCustomRange?.start !== customStart || appliedCustomRange.end !== customEnd)) {
    setAppliedCustomRange({ start: customStart, end: customEnd });
    setCustomStartDate(customStart);
    setCustomEndDate(customEnd);
  }

  const customDraftComplete = isCompleteCustomRange(customStartDate, customEndDate);
  const customDraftApplied = appliedCustomRange !== null
    && appliedCustomRange.start === customStartDate
    && appliedCustomRange.end === customEndDate;
  const canApplyCustomRange = customDraftComplete && !customDraftApplied;

  const changeDateRange = useCallback((range: AnalyticsRange) => {
    if (range !== 'custom') {
      changeView({ range, custom: null });
      return;
    }
    if (appliedCustomRange) {
      // Coming back to a range applied earlier: show it again, drop any
      // unapplied edits, so the inputs match what the cards show.
      setCustomStartDate(appliedCustomRange.start);
      setCustomEndDate(appliedCustomRange.end);
      changeView({ range, custom: appliedCustomRange });
      return;
    }
    // First switch: seed the last 30 days and apply it at once, so the
    // "Custom range" label sits over a real, visible window instead of an
    // implicit default (#9649). That is the one load this switch costs.
    const today = new Date();
    const start = new Date(today);
    start.setDate(start.getDate() - 30);
    changeView({ range, custom: { start: toDateInputValue(start), end: toDateInputValue(today) } });
  }, [appliedCustomRange, changeView]);

  /** Apply button and Enter in a date input (form submit) — the only way an edited range loads. */
  const applyCustomRange = useCallback((event?: React.FormEvent) => {
    event?.preventDefault();
    if (!canApplyCustomRange) return;
    changeView({ range: 'custom', custom: { start: customStartDate, end: customEndDate } });
  }, [canApplyCustomRange, changeView, customStartDate, customEndDate]);

  /** Reads one agreement's live figure; false when there is none to show. */
  const loadSlaFigure = useCallback(async (agreement: SlaAgreement): Promise<boolean> => {
    const seq = ++slaSeq.current;
    selectedSlaRef.current = agreement.id;
    setSelectedSlaId(agreement.id);
    setSlaLoading(true);
    // What the listing itself carried, kept when the live read fails.
    let summary: SlaSummary | null = agreement.listed;
    let failure = UNREAD;
    try {
      const compliance = getRecord(await fetchJson(`/analytics/sla/${agreement.id}/compliance`));
      const uptime = pickOptionalNumber(compliance.liveUptime);
      // `liveUptime: null` = the definition targets no device yet;
      // still show its card rather than nothing (#9940).
      if (uptime !== undefined || compliance.liveUptime === null) {
        summary = {
          uptime: uptime ?? null,
          target: pickOptionalNumber(compliance.uptimeTarget, agreement.uptimeTarget) ?? summary?.target,
          name: agreement.name,
          exclusions: normalizeSlaExclusions(compliance.exclusions)
        };
      }
    } catch (err) {
      console.error('[analytics] the live figure of an agreement could not be read', err);
      failure = loadErrorFromThrown(err) ?? UNREAD;
    }
    if (seq !== slaSeq.current) return true;
    setSlaSummary(summary && { ...summary, orgId: agreement.orgId });
    setSlaFailure(summary === null ? failure : null);
    setSlaLoading(false);
    return summary !== null;
  }, []);

  const fetchAnalyticsData = useCallback(async () => {
    if (!viewRead) return;
    // Only the newest load may draw: an answer for the range before never settles.
    const seq = ++loadSeq.current;
    const newest = async <T,>(read: Promise<T>): Promise<T> => {
      try {
        return await read;
      } finally {
        if (seq !== loadSeq.current) await new Promise<never>(() => {});
      }
    };
    const readJson = (url: string) => newest(fetchJson(url));
    setError(undefined);
    setLoading(true);
    setAlertRows([]);

    const errors: ReadSource[] = [];
    const readFailed = (source: ReadSource, err: unknown) => {
      errors.push(source);
      const failure = loadErrorFromThrown(err) ?? UNREAD;
      setReadErrors((prev) => ({ ...prev, [source]: failure }));
    };
    const readDone = (source: ReadSource) => setReadErrors((prev) => ({ ...prev, [source]: undefined }));
    const params = new URLSearchParams();

    if (customStart && customEnd) {
      params.set('startDate', customStart);
      params.set('endDate', customEnd);
    } else {
      params.set('range', dateRange);
    }

    const queryString = params.toString();
    const withQuery = (url: string) => (queryString ? `${url}?${queryString}` : url);

    let metricsRecord: Record<string, unknown> = {};
    let analyticsRecord: Record<string, unknown> = {};

    try {
      await Promise.all([
        (async () => {
          try {
            let metricsData = await readJson(withQuery('/metrics'));
            if (!metricsData) {
              metricsData = await readJson(withQuery('/metrics/json'));
            }
            const metricsPayload = getRecord(metricsData);
            const dataPayload = isRecord(metricsPayload.data) ? metricsPayload.data : metricsPayload;
            metricsRecord = getRecord(dataPayload);
            const metrics = getRecord(metricsRecord.metrics);

            const counted = getRecord(metricsRecord.devices);
            const deviceTotal = pickOptionalNumber(counted.total);
            const nothingToMeasure = deviceTotal !== undefined
              && deviceTotal - (pickOptionalNumber(counted.pending) ?? 0) <= 0;

            setSummaryMetrics({
              nothingToMeasure,
              uptime: nothingToMeasure ? undefined : pickOptionalNumber(metricsRecord.uptime, metrics.uptime),
              uptimeChange: pickOptionalNumber(metricsRecord.uptimeChange, metrics.uptimeChange),
              uptimeChangeLabel: typeof metricsRecord.uptimeChangeLabel === 'string'
                ? metricsRecord.uptimeChangeLabel
                : undefined,
              sessions: pickOptionalNumber(
                // `sessions` is the in-range count; `remoteSessions` is the live
                // active count and only a fallback when `sessions` is absent.
                metricsRecord.sessions,
                metricsRecord.remoteSessions,
                metrics.sessions,
                metrics.remoteSessions
              ),
              sessionsChange: pickOptionalNumber(metricsRecord.sessionsChange, metrics.sessionsChange),
              sessionsChangeLabel: typeof metricsRecord.sessionsChangeLabel === 'string'
                ? metricsRecord.sessionsChangeLabel
                : undefined
            });
            readDone('metrics');
          } catch (err) {
            readFailed('metrics', err);
            setSummaryMetrics({});
          }
        })(),
        (async () => {
          try {
            const analyticsData = await readJson(withQuery('/analytics/executive-summary'));
            const analyticsPayload = getRecord(analyticsData);
            const dataPayload = isRecord(analyticsPayload.data) ? analyticsPayload.data : analyticsPayload;
            analyticsRecord = getRecord(dataPayload);
            readDone('analytics');
          } catch (err) {
            readFailed('analytics', err);
            analyticsRecord = {};
          }
        })(),
        (async () => {
          try {
            const trends = await newest(fetchTrends(withQuery('/metrics/trends')));
            readDone('performance');
            if (trends.unavailable) {
              setPerformanceUnavailable(true);
              setPerformanceData([]);
              return;
            }
            setPerformanceUnavailable(false);
            setPerformanceData(normalizePerformanceData(trends.data));
          } catch (err) {
            readFailed('performance', err);
            setPerformanceUnavailable(false);
            setPerformanceData([]);
          }
        })(),
        (async () => {
          try {
            const osData = await readJson(withQuery('/analytics/os-distribution'));
            const fallback = osData ?? await readJson(withQuery('/devices/stats'));
            setOsDistribution(normalizeOsDistribution(fallback));
            readDone('os');
          } catch (err) {
            readFailed('os', err);
            setOsDistribution([]);
          }
        })(),
        (async () => {
          try {
            const alertData = await readJson(withQuery('/alerts/summary'));
            const rows = readOpenAlertRows(alertData);
            if (rows === null) throw new Error('No open alert counts in the response');
            setAlertRows(rows);
            readDone('alerts');
          } catch (err) {
            readFailed('alerts', err);
            setAlertRows([]);
          }
        })(),
        (async () => {
          try {
            let complianceData = await readJson(withQuery('/policies/compliance/stats'));
            if (!complianceData) {
              complianceData = await readJson(withQuery('/policies/compliance/summary'));
            }
            setComplianceStats(normalizeComplianceStats(complianceData));
            readDone('compliance');
          } catch (err) {
            readFailed('compliance', err);
            setComplianceStats({ complianceRate: null });
          }
        })(),
        (async () => {
          try {
            const slaParams = new URLSearchParams(params);
            slaParams.set('limit', String(SLA_AGREEMENT_LIMIT));
            const slaData = await readJson(`/analytics/sla?${slaParams}`);
            readDone('sla');

            // `/analytics/sla` lists SLA *definitions*; the measured numbers
            // live one call deeper, for the one agreement on screen.
            const definitions = getRecord(slaData).data;
            const agreements = (Array.isArray(definitions) ? definitions : [])
              .map(getRecord)
              .filter((definition): definition is Record<string, unknown> & { id: string } => typeof definition.id === 'string')
              .map((definition): SlaAgreement => ({
                id: definition.id,
                name: typeof definition.name === 'string' ? definition.name : undefined,
                orgId: typeof definition.orgId === 'string' ? definition.orgId : undefined,
                uptimeTarget: pickOptionalNumber(definition.uptimeTarget),
                listed: normalizeSla(definition)
              }));
            setSlaAgreements(agreements);
            setSlaTotal(Math.max(
              pickOptionalNumber(getRecord(getRecord(slaData).pagination).total) ?? 0,
              agreements.length
            ));

            const chosen = agreements.find(agreement => agreement.id === selectedSlaRef.current) ?? agreements[0];
            setSlaEmpty(Array.isArray(definitions) && definitions.length === 0);
            if (chosen) {
              // A definition with no figure to show is a load failure, not the
              // "no SLA configured" empty state: never render nothing silently.
              if (!(await loadSlaFigure(chosen))) errors.push('sla');
            } else {
              slaSeq.current += 1;
              setSlaSummary(normalizeSla(slaData));
              setSlaLoading(false);
              setSlaFailure(null);
            }
          } catch (err) {
            readFailed('sla', err);
            // A figure still being read is dropped, and with it its loading state.
            slaSeq.current += 1;
            setSlaLoading(false);
            setSlaAgreements([]);
            setSlaTotal(0);
            setSlaSummary(null);
            setSlaFailure(null);
            setSlaEmpty(false);
          }
        })(),
        (async () => {
          try {
            const devicesData = await readJson(`/devices?limit=${QUERY_DEVICE_LIMIT}&status=online`);
            const payload = getRecord(devicesData);
            const data = Array.isArray(payload.data) ? payload.data : [];
            setDeviceIds(
              data
                .map((device) => {
                  const record = getRecord(device);
                  return typeof record.id === 'string' ? record.id : '';
                })
                .filter(Boolean)
            );
            readDone('devices');
          } catch (err) {
            // QueryBuilder treats an empty deviceIds as "no devices selected",
            // so a swallowed failure here would misdiagnose a live fleet.
            readFailed('devices', err);
            setDeviceIds([]);
          }
        })()
      ]);

      if (seq !== loadSeq.current) return;

      const businessMetrics = getRecord(metricsRecord.business_metrics);
      const analyticsDevices = getRecord(analyticsRecord.devices);
      const metricsDevices = getRecord(metricsRecord.devices);

      const totalDevices = pickOptionalNumber(
        analyticsDevices.total,
        metricsDevices.total,
        analyticsRecord.totalDevices,
        metricsRecord.totalDevices,
        businessMetrics.devices_total,
        businessMetrics.devices_active
      ) ?? null;
      const onlineDevices = pickOptionalNumber(
        analyticsDevices.online,
        metricsDevices.online,
        analyticsRecord.onlineDevices,
        metricsRecord.onlineDevices,
        businessMetrics.devices_active
      ) ?? null;
      // Status "offline" and nothing else, as the dashboard counts it. The
      // summaries' own `offline` also counts devices in maintenance, and the
      // rest after the online ones would count every other status.
      const deviceStatuses = [analyticsDevices.byStatus, metricsDevices.byStatus].find(isRecord);
      const offlineDevices = deviceStatuses ? pickNumber(deviceStatuses.offline) : null;

      const trendData = normalizeTrendData(
        analyticsRecord.trendData ??
        analyticsRecord.trends ??
        analyticsRecord.series ??
        analyticsRecord.metrics ??
        analyticsRecord.data
      );

      setFleetSummary({
        totalDevices,
        onlineDevices,
        offlineDevices,
        trendData,
        trendLabel: typeof analyticsRecord.trendLabel === 'string'
          ? analyticsRecord.trendLabel
          : stableT('analytics.analyticsPage.trend.operationalHealth')
      });

      if (errors.length > 0) {
        setError(stableT('analytics.analyticsPage.errors.unableToLoad', { sources: errors.map((source) => stableT(/* i18n-dynamic */ `analytics.analyticsPage.sources.${source}`)).join(', ') }));
      }

      setLastUpdated(new Date());
    } catch (err) {
      console.error('[analytics] the page could not be read', err);
      setError(stableT('analytics.analyticsPage.errors.failedToLoadAnalytics'));
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [viewRead, dateRange, customStart, customEnd, stableT, loadSlaFigure]);

  useEffect(() => {
    fetchAnalyticsData();
  }, [fetchAnalyticsData]);

  const openCritical = alertRows.find(row => row.severity === 'critical')?.count;
  const openHigh = alertRows.find(row => row.severity === 'high')?.count;

  const kpiTiles = useMemo<KpiTile[]>(() => {
    const missing = <MissingValue reason="notReported" hint={t('analytics.analyticsPage.valueNotLoaded')} />;
    const figure = (value: number | null | undefined): ReactNode => (value == null ? missing : formatNumber(value));
    const { uptime } = summaryMetrics;
    const { totalDevices, onlineDevices, offlineDevices } = fleetSummary;
    return [
      {
        key: 'uptime',
        label: t('analytics.analyticsPage.widgets.uptime.label'),
        value: uptime === undefined
          ? summaryMetrics.nothingToMeasure
            ? <MissingValue reason="notApplicable" hint={t('analytics.analyticsPage.nothingToMeasure')} />
            : missing
          : formatPercent(uptime / 100, { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
        icon: Activity,
        iconTone: uptime === undefined
          ? 'text-muted-foreground'
          : uptime >= 99 ? 'text-success' : uptime >= 95 ? 'text-warning-strong' : 'text-destructive',
        change: summaryMetrics.uptimeChange,
        changeLabel: summaryMetrics.uptimeChangeLabel
      },
      {
        key: 'sessions',
        label: t('analytics.analyticsPage.widgets.remoteSessions.label'),
        value: figure(summaryMetrics.sessions),
        icon: Cast,
        iconTone: 'text-muted-foreground',
        href: summaryMetrics.sessions === undefined ? null : '/remote',
        change: summaryMetrics.sessionsChange,
        changeLabel: summaryMetrics.sessionsChangeLabel
      },
      {
        key: 'devices',
        label: t('analytics.executiveSummary.totalDevices'),
        value: figure(totalDevices),
        icon: HardDrive,
        iconTone: 'text-muted-foreground',
        href: totalDevices === null ? null : linkTo('kpi.totalDevices'),
        sub: onlineDevices === null ? undefined : `${formatNumber(onlineDevices)} ${t('analytics.executiveSummary.online')}`,
        subHref: onlineDevices === null ? null : linkTo('kpi.online'),
        subTone: 'success'
      },
      {
        key: 'offline',
        label: t('analytics.executiveSummary.offline'),
        value: figure(offlineDevices),
        icon: WifiOff,
        iconTone: offlineDevices ? 'text-warning-strong' : 'text-muted-foreground',
        href: offlineDevices === null ? null : linkTo('fleet.legend.offline')
      },
      {
        key: 'critical',
        label: t('analytics.executiveSummary.critical'),
        value: figure(openCritical),
        icon: AlertTriangle,
        iconTone: openCritical ? 'text-destructive' : 'text-muted-foreground',
        href: openCritical === undefined ? null : linkTo('kpi.critical'),
        sub: openHigh === undefined
          ? undefined
          : `${formatNumber(openHigh)} ${t('analytics.analyticsPage.alertSeverity.high')}`,
        subHref: openHigh === undefined ? null : linkTo('kpi.high'),
        subTone: openHigh ? 'warning' : 'muted'
      }
    ];
  }, [fleetSummary, summaryMetrics, openCritical, openHigh, linkTo, t]);

  // Top slices by share; the rest collapse into "Other" so the palette never
  // has to repeat a color to cover a long tail of OS builds.
  const osChartData = useMemo<OsDistributionPoint[]>(() => {
    if (osDistribution.length <= OS_PIE_SLICE_LIMIT) return osDistribution;
    const sorted = [...osDistribution].sort((a, b) => b.value - a.value);
    const top = sorted.slice(0, OS_PIE_SLICE_LIMIT);
    const rest = sorted.slice(OS_PIE_SLICE_LIMIT).reduce((sum, item) => sum + item.value, 0);
    return [...top, { name: t('common:dashboard.fleetStatus.other'), value: rest }];
  }, [osDistribution, t]);

  const alertTotal = useMemo(
    () => alertRows.reduce((sum, row) => sum + row.count, 0),
    [alertRows]
  );

  const handleQueryResult = useCallback((result: QueryResult) => {
    const series = getRecord(result.series?.[0]);
    const data = Array.isArray(series.data) ? series.data : [];
    setQueryResult({
      metric: result.query.metricName,
      data: data.map((point, index) => {
        const entry = getRecord(point);
        const timestamp = entry.timestamp ?? entry.time ?? entry.label ?? String(index + 1);
        return { timestamp: String(timestamp), value: pickOptionalNumber(entry.value) ?? null };
      })
    });
  }, []);

  const isInitialLoading = loading && !lastUpdated;
  const showPerformance = !performanceUnavailable;

  const refreshAll = () => {
    setRunwayRefreshToken((n) => n + 1);
    void fetchAnalyticsData();
  };

  const failureOf = (source: ReadSource, title = t('analytics.chartWidget.readFailed')) => {
    const failure = readErrors[source];
    return failure && (
      <LoadErrorState error={failure} title={title} onRetry={refreshAll} size="sm" testId={`analytics-${source}-error`} />
    );
  };

  const performanceCard = (
    <ChartWidget
      title={t('analytics.analyticsPage.widgets.performance.title')}
      subtitle={t('analytics.analyticsPage.widgets.performance.subtitle')}
      type="line"
      data={performanceData}
      xKey="timestamp"
      series={[
        { key: 'cpu', label: t('analytics.analyticsPage.widgets.performance.cpu'), color: 'hsl(var(--primary))' },
        { key: 'memory', label: t('analytics.analyticsPage.widgets.performance.memory'), color: 'hsl(var(--success))' }
      ]}
      height={240}
      failure={failureOf('performance')}
    />
  );

  const osCard = (
    <ChartWidget
      title={t('analytics.analyticsPage.widgets.osBreakdown.title')}
      titleHref="/devices"
      subtitle={t('analytics.analyticsPage.widgets.osBreakdown.subtitle')}
      type="pie"
      data={osChartData}
      nameKey="name"
      valueKey="value"
      hrefOf={({ osType, osVersion }) => (typeof osType === 'string' && typeof osVersion === 'string'
        ? linkTo('analytics.osVersion', { os: { osType, osVersion } })
        : null)}
      linkTestId="analytics-os-link"
      height={180}
      failure={failureOf('os')}
    />
  );

  const alertsCard = (
    <div className="flex h-full flex-col rounded-lg border bg-card p-5 shadow-xs">
      <div className="mb-4 flex flex-col gap-0.5">
        <h3 className="text-sm font-semibold">
          <a href="/alerts" className="transition-colors hover:text-primary">
            {t('analytics.analyticsPage.widgets.alertTable.title')}
          </a>
        </h3>
        <p className="text-xs text-muted-foreground" data-testid="analytics-alerts-now">
          {t('analytics.analyticsPage.widgets.alertTable.asOfNow')}
        </p>
      </div>
      {failureOf('alerts') ?? (alertRows.length === 0 ? (
        <div className="flex flex-1 items-center justify-center rounded-md border border-dashed py-10 text-xs text-muted-foreground">
          {t('analytics.chartWidget.noData')}
        </div>
      ) : (
        <>
          {alertTotal > 0 && (
            <div className="mb-4 flex h-2 gap-px overflow-hidden rounded-full bg-muted" aria-hidden="true">
              {alertRows.filter(row => row.count > 0).map(row => {
                const href = linkTo(SEVERITY_METRICS[row.severity]);
                const segment = {
                  className: SEVERITY_TONES[row.severity],
                  style: { width: `${(row.count / alertTotal) * 100}%` }
                };
                // For the mouse only: the rows below are the links.
                return href ? (
                  <a key={row.severity} href={href} tabIndex={-1} data-testid={`analytics-severity-${row.severity}-segment`} {...segment} />
                ) : (
                  <div key={row.severity} {...segment} />
                );
              })}
            </div>
          )}
          <ul className="space-y-2.5 text-sm">
            {alertRows.map(row => {
              const href = linkTo(SEVERITY_METRICS[row.severity]);
              const figure = (
                <>
                  <span className="min-w-0 flex-1 truncate text-muted-foreground">
                    {t(/* i18n-dynamic */ `analytics.analyticsPage.alertSeverity.${row.severity}`)}
                  </span>{' '}
                  <span className="font-medium tabular-nums">{formatNumber(row.count)}</span>
                </>
              );
              return (
                <li key={row.severity} className="flex items-center gap-2">
                  <span className={cn('h-2 w-2 shrink-0 rounded-full', SEVERITY_TONES[row.severity])} aria-hidden="true" />
                  {href ? (
                    <a
                      href={href}
                      data-testid={`analytics-severity-${row.severity}-link`}
                      className={cn(METRIC_LINK_CLASS, 'flex min-w-0 flex-1 items-center gap-2')}
                    >
                      {figure}
                    </a>
                  ) : figure}
                </li>
              );
            })}
          </ul>
        </>
      ))}
    </div>
  );

  const trendWeeks = fleetSummary.trendData.map(({ timestamp, value }) => {
    const week = utcWeekStart(timestamp);
    return {
      value,
      label: week
        // In UTC, as the week is, so the day does not slip in another zone.
        ? t('analytics.analyticsPage.trend.weekOf', { date: formatDate(week, { timeZone: 'UTC', month: 'short', day: 'numeric' }) })
        : timestamp,
      href: linkTo('analytics.weekEnrollments', { week })
    };
  });
  const onlyWeek = trendWeeks.length === 1 ? trendWeeks[0]! : null;
  const onlyWeekFigure = onlyWeek && (
    <>
      <span className="text-2xl font-semibold tabular-nums">{formatNumber(onlyWeek.value)}</span>{' '}
      <span className="text-xs text-muted-foreground">{onlyWeek.label}</span>
    </>
  );

  const trendCard = (
    <div className="flex h-full flex-col rounded-lg border bg-card p-5 shadow-xs" data-testid="analytics-trend-card">
      <div className="mb-4 flex flex-col gap-0.5">
        <h3 className="text-sm font-semibold">
          {fleetSummary.trendLabel === WEEKLY_ENROLLMENTS
            ? t('analytics.analyticsPage.trend.weeklyEnrollments')
            : fleetSummary.trendLabel}
        </h3>
        <p className="text-xs text-muted-foreground">{t('analytics.executiveSummary.weeklyTrend')}</p>
      </div>
      {failureOf('analytics') ?? (trendWeeks.length === 0 ? (
        <div className="flex flex-1 items-center justify-center rounded-md border border-dashed py-10 text-xs text-muted-foreground">
          {t('analytics.chartWidget.noData')}
        </div>
      ) : onlyWeek ? (
        // A line needs two points; one week of data is still data (#9942).
        <div className="flex flex-1 flex-col justify-end gap-1" data-testid="analytics-trend-single-week">
          {onlyWeek.href ? (
            <a href={onlyWeek.href} data-testid="analytics-week-link" className={cn(METRIC_LINK_CLASS, 'flex flex-col gap-1')}>
              {onlyWeekFigure}
            </a>
          ) : onlyWeekFigure}
        </div>
      ) : (
        <div className="flex flex-1 flex-col justify-end">
          <Sparkline
            points={trendWeeks}
            color="hsl(var(--primary))"
            min={0}
            max={Math.max(...trendWeeks.map(point => point.value), 1)}
            linkTestId="analytics-week-link"
          />
        </div>
      ))}
    </div>
  );

  const complianceCard = (
    <GaugeWidget
      title={t('analytics.analyticsPage.widgets.complianceGauge.title')}
      value={complianceStats.complianceRate ?? 0}
      failed={complianceStats.complianceRate === null && complianceStats.hasChecks !== false}
      failure={failureOf('compliance', t('analytics.gaugeWidget.loadFailed'))}
      empty={complianceStats.hasChecks === false}
      thresholds={COMPLIANCE_FLOORS}
      lowerIsWorse
      description={complianceStats.totalPolicies !== undefined
        ? t('analytics.analyticsPage.widgets.complianceGauge.policiesEvaluated', {
          count: complianceStats.enabledPolicies ?? complianceStats.totalPolicies
        })
        : undefined}
    />
  );

  const chooseAgreement = (id: string) => {
    const agreement = slaAgreements.find(entry => entry.id === id);
    if (agreement) void loadSlaFigure(agreement);
  };

  const slaOrg = allOrgs ? organizations.find(entry => entry.id === slaSummary?.orgId) : undefined;

  const slaFigure = slaSummary ? (
    <SLAComplianceCard
      uptime={slaSummary.uptime}
      target={slaSummary.target}
      definitionName={slaSummary.name}
      organization={slaOrg}
      exclusions={slaSummary.exclusions}
    />
  ) : slaFailure?.kind === 'forbidden' ? (
    <AccessDenied testId="analytics-sla-error" />
  ) : slaFailure && selectedSlaId ? (
    <ErrorState
      title={t('analytics.slaAgreements.loadFailed')}
      onRetry={() => chooseAgreement(selectedSlaId)}
      busy={slaLoading}
      testId="analytics-sla-error"
    />
  ) : null;

  const slaCard = slaEmpty ? (
    <SLAEmptyState onCreated={() => void fetchAnalyticsData()} />
  ) : (
    <div className="space-y-3">
      {slaTotal > 1 && (
        <SlaAgreementPicker
          agreements={slaAgreements}
          total={slaTotal}
          selectedId={selectedSlaId}
          onSelect={chooseAgreement}
        />
      )}
      <div aria-busy={slaLoading} className={cn(slaLoading && 'opacity-60')}>{failureOf('sla') ?? slaFigure}</div>
    </div>
  );

  const refused = READ_SOURCES.every((source) =>
    readErrors[source]?.kind === 'forbidden' || (source === 'performance' && performanceUnavailable));
  if (refused) return <AccessDenied testId="analytics-no-access" />;

  const failures = [...Object.values(readErrors), slaFailure].filter((failure) => failure != null);
  const canRetry = failures.length === 0 || failures.some((failure) => failure.retryable);

  return (
    <div className="space-y-6">
      <PageHeader
        title={t('analytics.analyticsPage.title')}
        badge={<MaturityBadge feature="analytics" />}
        description={t('analytics.analyticsPage.subtitle')}
        actions={<>
          {lastUpdated && (
            <span className="text-xs text-muted-foreground">
              {t('analytics.analyticsPage.lastUpdated', { time: formatTime(lastUpdated, { timeZone: timezone }) })}
            </span>
          )}
          <FilterSelect
            label={t('analytics.analyticsPage.dateRangeSelectLabel')}
            value={dateRange}
            onChange={event => changeDateRange(event.target.value as AnalyticsRange)}
            className="h-9"
          >
            {dateRanges.map(option => (
              <option key={option.value} value={option.value}>
                {t(/* i18n-dynamic */ option.labelKey)}
              </option>
            ))}
          </FilterSelect>
          <button
            type="button"
            onClick={refreshAll}
            className="inline-flex h-9 items-center gap-2 rounded-md border bg-background px-3 text-sm transition-colors hover:bg-muted"
            disabled={loading}
          >
            {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
            {t('analytics.analyticsPage.actions.refresh')}
          </button>
        </>}
      />

      {dateRange === 'custom' && (
        <form
          className="flex flex-wrap items-center gap-3"
          onSubmit={applyCustomRange}
          data-testid="analytics-custom-range-form"
        >
          <input
            type="date"
            aria-label={t('analytics.queryBuilder.labels.startDate')}
            data-testid="analytics-custom-range-start"
            value={customStartDate}
            max={customEndDate || undefined}
            onChange={event => setCustomStartDate(event.target.value)}
            className="h-9 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
          />
          <input
            type="date"
            aria-label={t('analytics.queryBuilder.labels.endDate')}
            data-testid="analytics-custom-range-end"
            value={customEndDate}
            min={customStartDate || undefined}
            onChange={event => setCustomEndDate(event.target.value)}
            className="h-9 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
          />
          <button
            type="submit"
            data-testid="analytics-custom-range-apply"
            disabled={!canApplyCustomRange}
            className="inline-flex h-9 items-center rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground transition-colors hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {t('common:actions.apply')}
          </button>
          {!customDraftComplete && (
            <p className="text-xs text-muted-foreground" role="status">
              {t('analytics.analyticsPage.customRangeIncomplete')}
            </p>
          )}
        </form>
      )}

      <OverflowTabs
        tabs={dashboardOptions.map(option => ({ id: option.value, icon: option.icon, label: t(/* i18n-dynamic */ option.labelKey) }))}
        activeTab={selectedDashboard}
        onTabChange={selectDashboard}
        testIdPrefix={TAB_PREFIX}
        ariaLabel={t('analytics.analyticsPage.title')}
        mobileMode="scroll"
      />

      {error && (
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-4 text-center">
          <p className="text-sm text-destructive">{error}</p>
          {canRetry && (
            <button
              type="button"
              onClick={refreshAll}
              className="mt-2 inline-flex items-center gap-1 text-sm text-primary hover:underline"
            >
              <RefreshCw className="h-3 w-3" />
              {t('analytics.analyticsPage.actions.retry')}
            </button>
          )}
        </div>
      )}

      {isInitialLoading ? (
        <>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-5">
            {kpiTiles.map(tile => (
              <div key={tile.key} className="rounded-lg border bg-card px-4 py-3">
                <div className="skeleton h-3 w-20" />
                <div className="skeleton mt-2 h-7 w-14" />
              </div>
            ))}
          </div>
          <div className="grid items-start gap-6 lg:grid-cols-3">
            <div className="rounded-lg border bg-card p-5 lg:col-span-2">
              <div className="skeleton h-3 w-32" />
              <div className="skeleton mt-4 h-56 w-full" />
            </div>
            <div className="rounded-lg border bg-card p-5">
              <div className="skeleton h-3 w-24" />
              <div className="skeleton mt-4 h-56 w-full" />
            </div>
          </div>
        </>
      ) : (
        <>
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 xl:grid-cols-5">
            {kpiTiles.map(tile => <KpiTileCard key={tile.key} tile={tile} />)}
          </div>
          <p className="text-xs text-muted-foreground" data-testid="analytics-tiles-now">
            {t('analytics.analyticsPage.tilesAsOfNow')}
          </p>

          {selectedDashboard === 'operations' && (
            <div
              id={overflowPanelId('operations', TAB_PREFIX)}
              role="tabpanel"
              aria-labelledby={overflowTabId('operations', TAB_PREFIX)}
              tabIndex={0}
              className="grid items-start gap-6 lg:grid-cols-3"
            >
              {showPerformance && <div className="lg:col-span-2">{performanceCard}</div>}
              {osCard}
              {alertsCard}
              {trendCard}
              {complianceCard}
            </div>
          )}

          {selectedDashboard === 'capacity' && (
            <div
              id={overflowPanelId('capacity', TAB_PREFIX)}
              role="tabpanel"
              aria-labelledby={overflowTabId('capacity', TAB_PREFIX)}
              tabIndex={0}
              className="grid grid-cols-1 items-start gap-6 lg:grid-cols-3"
            >
              <div className="lg:col-span-3">
                <StorageRunway refreshToken={runwayRefreshToken} />
              </div>
              {complianceCard}
              {showPerformance && <div className="lg:col-span-2">{performanceCard}</div>}
              {osCard}
            </div>
          )}

          {selectedDashboard === 'sla' && (
            <div
              id={overflowPanelId('sla', TAB_PREFIX)}
              role="tabpanel"
              aria-labelledby={overflowTabId('sla', TAB_PREFIX)}
              tabIndex={0}
              className="grid items-start gap-6 lg:grid-cols-3"
            >
              {slaCard}
              {complianceCard}
              {alertsCard}
              {showPerformance && <div className="lg:col-span-2">{performanceCard}</div>}
              {trendCard}
            </div>
          )}

          <section className="space-y-4">
            <button
              type="button"
              onClick={() => setExploreOpen(open => !open)}
              aria-expanded={exploreOpen}
              className="inline-flex items-center gap-1.5 text-sm font-semibold transition-colors hover:text-primary"
            >
              <ChevronRight className={cn('h-4 w-4 transition-transform', exploreOpen && 'rotate-90')} aria-hidden="true" />
              {t('analytics.queryBuilder.title')}
            </button>
            {exploreOpen && (
              <>
                {!readErrors.devices && (
                  <p className="text-xs text-muted-foreground" data-testid="analytics-query-coverage">
                    {deviceIds.length >= QUERY_DEVICE_LIMIT
                      ? t('analytics.queryBuilder.coverageNote', { count: QUERY_DEVICE_LIMIT })
                      : deviceIds.length === 0
                        ? t('analytics.queryBuilder.coverageNone')
                        : t('analytics.queryBuilder.coverageOnline', { count: deviceIds.length })}
                  </p>
                )}
                <QueryBuilder deviceIds={deviceIds} onQueryResult={handleQueryResult} />
                {queryResult && (
                  <ChartWidget
                    title={t(/* i18n-dynamic */ metricLabelKey(queryResult.metric))}
                    type="line"
                    data={queryResult.data}
                    xKey="timestamp"
                    series={[{ key: 'value', label: t(/* i18n-dynamic */ metricLabelKey(queryResult.metric)), color: 'hsl(var(--primary))' }]}
                    height={240}
                  />
                )}
              </>
            )}
          </section>
        </>
      )}
    </div>
  );
}
