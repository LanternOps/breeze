import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Activity, AlertTriangle, ChevronDown, Cpu, RefreshCw, Settings, ShieldCheck, Sparkles, Wrench } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';

import type { AiPageContext } from '@breeze/shared';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { deviceEventLogHash } from '@/lib/deviceEventLogLink';
import { useRecordFetch, useRecordOrgId } from '@/hooks/useRecordOrg';
import { createCancellableRequest, type CancellableRequest } from '../../lib/cancellableRequest';
import { useMlFeatureFlags } from '../../hooks/useMlFeatureFlags';
import { useAiStore } from '../../stores/aiStore';
import { usePermissions } from '../../lib/permissions';
import HelpTooltip from '../shared/HelpTooltip';
import HashLink from '../shared/HashLink';
import ReliabilityBaselineSection, { type ReliabilityBaselineDetails } from './ReliabilityBaselineSection';
import { formatNumber, formatPercent } from '@/lib/i18n/format';
import { useStableT } from '@/lib/i18n/useStableT';
import { useDeviceTimezone } from './deviceTimezone';

type ReliabilityTopIssue = {
  type: 'crashes' | 'hangs' | 'services' | 'hardware' | 'uptime';
  count: number;
  severity: 'critical' | 'error' | 'warning' | 'info';
  lastOccurrence?: string;
};

type ReliabilityDriver = {
  factor: string;
  label: string;
  score: number;
  weight: number;
  lostPoints: number;
  evidence: Record<string, number>;
  // #10053: the span the API scored this factor over, and (crashes, hangs,
  // hardwareErrors) the event-log sources of every event it scored there.
  windowStart?: string;
  windowEnd?: string;
  eventLogSources?: string[];
};

type ReliabilitySnapshot = {
  deviceId: string;
  hostname?: string;
  osType?: 'windows' | 'macos' | 'linux';
  status?: string;
  reliabilityScore: number;
  trendDirection: 'improving' | 'stable' | 'degrading';
  trendConfidence: number;
  uptime30d: number;
  crashCount30d: number;
  hangCount30d: number;
  serviceFailureCount30d: number;
  hardwareErrorCount30d: number;
  mtbfHours: number | null;
  topIssues: ReliabilityTopIssue[];
  drivers?: ReliabilityDriver[];
  computedAt: string;
  enrolledAt?: string | null;
  // #5876: while the active baseline marker is provisional the API already
  // reports trend 'stable' and MTBF null; the panel renders both as a dash.
  provisional?: boolean;
  baseline?: ReliabilityBaselineDetails | null;
};

type ReliabilityOffender = {
  key: string;
  label: string;
  count: number;
  lastOccurrence: string | null;
  detail?: string;
};

type ReliabilityOffenders = {
  services: ReliabilityOffender[];
  hardware: ReliabilityOffender[];
  hangs: ReliabilityOffender[];
};

// The window the panel summarizes events over (matches the API offenders default).
const OFFENDER_WINDOW_DAYS = 30;
// Counts at or above this read as "machine on fire / number is broken" noise in a
// summary tile (issue #1907); cap the tile and keep the exact figure in the
// title + the per-offender drill-down.
const COUNT_CAP = 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

// Cap large summary counts so a tile shows "999+" instead of a 4-digit wall.
function formatCount(value: number): string {
  if (!Number.isFinite(value)) return '—';
  if (value >= COUNT_CAP) return `${COUNT_CAP - 1}+`;
  return formatNumber(value);
}

// Observed device age in whole days, or null when enrollment time is unknown.
// Used only to add a "windows span less than 30d" tooltip on young devices —
// labels always use the fixed window.
function deviceAgeDays(enrolledAt?: string | null): number | null {
  if (!enrolledAt) return null;
  const ms = Date.parse(enrolledAt);
  if (Number.isNaN(ms)) return null;
  return Math.max(0, Math.floor((Date.now() - ms) / DAY_MS));
}

type DeviceReliabilityPanelProps = {
  deviceId: string;
};

const issueLabels: Record<ReliabilityTopIssue['type'], string> = {
  crashes: 'crashes',
  hangs: 'hangs',
  services: 'services',
  hardware: 'hardware',
  uptime: 'uptime',
};

function scoreClass(score: number): string {
  if (score <= 50) return 'text-destructive';
  if (score <= 70) return 'text-warning';
  if (score <= 85) return 'text-info';
  return 'text-success';
}

function scoreBarClass(score: number): string {
  if (score <= 50) return 'bg-destructive';
  if (score <= 70) return 'bg-warning';
  if (score <= 85) return 'bg-info';
  return 'bg-success';
}

function scoreBandLabel(score: number): string {
  if (score <= 50) return 'critical';
  if (score <= 70) return 'poor';
  if (score <= 85) return 'fair';
  return 'good';
}

// 30-day raw count backing a fault factor, for the "Biggest drag" headline stat.
// Uptime has no count (it's a percentage) and unknown factors return null.
function factorCount30d(snapshot: ReliabilitySnapshot, factor: string): number | null {
  switch (factor) {
    case 'crashes': return snapshot.crashCount30d;
    case 'hangs': return snapshot.hangCount30d;
    case 'serviceFailures': return snapshot.serviceFailureCount30d;
    case 'hardwareErrors': return snapshot.hardwareErrorCount30d;
    default: return null;
  }
}

/** The factors with words of their own in every language. A new one shows the English label of the answer. */
const NAMED_FACTORS = new Set(['uptime', 'crashes', 'hangs', 'serviceFailures', 'hardwareErrors']);

/** Goes to the AI chat, so it stays English. */
function buildReliabilitySeedPrompt(snapshot: ReliabilitySnapshot, drivers: ReliabilityDriver[]): string {
  const mtbf = snapshot.mtbfHours === null ? 'unknown' : `${Math.round(snapshot.mtbfHours)}h`;
  const driverText = drivers.length > 0
    ? drivers.map((d) => `${d.label} (score ${d.score})`).join('; ')
    : 'none flagged';
  return [
    `Review this device's reliability and recommend what to do.`,
    `Score ${snapshot.reliabilityScore}/100 (${scoreBandLabel(snapshot.reliabilityScore)}), trend ${snapshot.trendDirection}.`,
    `30-day uptime ${formatPercent(snapshot.uptime30d / 100, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}, MTBF ${mtbf}.`,
    `Top factors dragging the score: ${driverText}.`,
    `Before diagnosing, call get_device_hardware_health with includeReliability=true to see the actual scored events (source, event ID, count) behind these factors — do not guess a cause that tool output doesn't support.`,
    `What are the likely root causes, and what remediation — scripts, checks, or a ticket — do you recommend?`,
  ].join(' ');
}

function formatDate(value: string, timeZone: string | undefined): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return formatDateTime(date, { timeZone, month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

// Points a factor currently contributes to the overall score (weight × health).
// Display rounds to whole points; exact value goes in the row's title attribute.
function earnedPoints(driver: ReliabilityDriver): number {
  return (driver.weight * driver.score) / 100;
}

const ONE_DECIMAL = { minimumFractionDigits: 1, maximumFractionDigits: 1 };

/** The facts of a factor row, each a text of its own ("24 in 30d · 11 in last 7d · 0 recovered").
 *  The snapshot's headline counts stand in for what an older payload does not have. */
function factorEvidenceText(
  driver: ReliabilityDriver,
  snapshot: ReliabilitySnapshot,
  t: TFunction<'devices'>,
): string | null {
  const evidence = driver.evidence;
  const pick = (...keys: string[]): number | null => {
    for (const key of keys) {
      const value = evidence[key];
      if (typeof value === 'number' && Number.isFinite(value)) return value;
    }
    return null;
  };
  // Below, `count` picks the plural and `shown` is what is read ("999+").
  const in30Days = (count: number) => t('deviceReliabilityPanel.evidence.inDays', { shown: formatCount(count), days: OFFENDER_WINDOW_DAYS });
  const in7Days = (count: number) => t('deviceReliabilityPanel.evidence.inLastDays', { shown: formatCount(count), days: 7 });

  const parts: string[] = [];
  switch (driver.factor) {
    case 'crashes': {
      const count7 = pick('crashCount7d');
      parts.push(in30Days(pick('crashCount30d') ?? snapshot.crashCount30d));
      if (count7 !== null) parts.push(in7Days(count7));
      break;
    }
    case 'hangs': {
      const unresolved = pick('unresolvedHangCount30d');
      parts.push(in30Days(pick('hangCount30d') ?? snapshot.hangCount30d));
      if (unresolved) parts.push(t('deviceReliabilityPanel.evidence.unresolved', { count: unresolved, shown: formatCount(unresolved) }));
      break;
    }
    case 'serviceFailures': {
      const count7 = pick('serviceFailureCount7d');
      const recovered = pick('recoveredServiceCount30d');
      const own = pick('selfServiceFailureCount30d');
      parts.push(in30Days(pick('serviceFailureCount30d', 'serviceFailure30d') ?? snapshot.serviceFailureCount30d));
      if (count7 !== null) parts.push(in7Days(count7));
      if (recovered !== null) parts.push(t('deviceReliabilityPanel.evidence.recovered', { count: recovered, shown: formatCount(recovered) }));
      if (own) parts.push(t('deviceReliabilityPanel.evidence.ownServices', { count: own, shown: formatCount(own) }));
      break;
    }
    case 'hardwareErrors': {
      const critical = pick('criticalHardwareCount30d');
      parts.push(in30Days(pick('hardwareErrorCount30d') ?? snapshot.hardwareErrorCount30d));
      if (critical) parts.push(t('deviceReliabilityPanel.evidence.critical', { count: critical, shown: formatCount(critical) }));
      break;
    }
    case 'uptime': {
      // The uptime factor is scored from 90-day availability, not the 30d
      // headline — lead with the scored figure so a 0-point row can't sit next
      // to "100.0% in 30d" with no explanation; keep 30d as context.
      const uptime90 = pick('uptime90d');
      const uptime30 = pick('uptime30d') ?? snapshot.uptime30d;
      if (uptime90 !== null) parts.push(t('deviceReliabilityPanel.evidence.scoredUptime', { percent: formatPercent(uptime90 / 100, ONE_DECIMAL), days: 90 }));
      if (uptime90 !== uptime30) parts.push(t('deviceReliabilityPanel.evidence.inDays', { shown: formatPercent(uptime30 / 100, ONE_DECIMAL), days: OFFENDER_WINDOW_DAYS }));
      break;
    }
    default:
      return null;
  }
  return parts.join(' · ');
}

// Factors whose raw events appear in the offenders drill-down.
const OFFENDER_FACTORS = new Set(['serviceFailures', 'hardwareErrors', 'hangs']);

// Fault factors that link to the event log (uptime is exempt, spec §3.7).
const LINKED_FACTORS = new Set(['crashes', 'hangs', 'serviceFailures', 'hardwareErrors']);

type OffenderGroupKey = keyof ReliabilityOffenders;

// The Windows SCM source every service-failure event is stored under. Service
// failures carry a parsed service name, not a source, so this is the only
// source a serviceFailures factor row can name (R2).
const WINDOWS_SCM_SOURCE = 'Service Control Manager';

// The factor whose scoring window an offender group's links carry.
const OFFENDER_GROUP_FACTOR: Record<OffenderGroupKey, string> = {
  services: 'serviceFailures',
  hardware: 'hardwareErrors',
  hangs: 'hangs',
};

type EventLogLink = { href: string; label: string; title: string; ariaLabel: string };
type EventLogRow = { factor: string } | { group: OffenderGroupKey; key: string };

// Which event-log sources a row's link carries, and whether that filter is
// exactly the row's subject. Only an exact filter may read "View in event
// log"; a link that merely narrows to a related source, or carries the window
// only, reads "Open event log" (R2: never claim a view it does not deliver).
// - factor rows: crashes/hangs/hardwareErrors name every source the API says
//   their scored events came from (#10053); Windows serviceFailures names SCM.
// - offenders: hardware/hang keys ARE the source; a service key is the source
//   on macOS/Linux, but on Windows it is a service name parsed from the SCM
//   message, so the link falls back to the SCM source (not exact).
function eventLogSources(
  osType: ReliabilitySnapshot['osType'],
  row: EventLogRow,
  driver: ReliabilityDriver | undefined,
): { sources?: string[]; exact: boolean } {
  if ('factor' in row) {
    if (row.factor === 'serviceFailures') {
      return osType === 'windows' ? { sources: [WINDOWS_SCM_SOURCE], exact: true } : { exact: false };
    }
    const scored = driver?.eventLogSources;
    return scored && scored.length > 0 ? { sources: scored, exact: true } : { exact: false };
  }
  if (row.group !== 'services') return { sources: [row.key], exact: true };
  if (osType === 'windows') return { sources: [WINDOWS_SCM_SOURCE], exact: false };
  return osType ? { sources: [row.key], exact: true } : { exact: false };
}

// The factor's scoring window as the API reported it, or null when it is
// missing or not a valid span — the caller then renders text, not a link.
function driverWindow(driver: ReliabilityDriver | undefined): { from: string; to: string } | null {
  if (!driver?.windowStart || !driver.windowEnd) return null;
  const from = Date.parse(driver.windowStart);
  const to = Date.parse(driver.windowEnd);
  if (Number.isNaN(from) || Number.isNaN(to) || from > to) return null;
  return { from: driver.windowStart, to: driver.windowEnd };
}

const EVENT_LOG_LINK_CLASS =
  'ml-2 underline decoration-muted-foreground/40 underline-offset-2 transition-colors hover:decoration-current hover:text-foreground ' +
  'rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1';

function formatOffenderWhen(value: string | null, timeZone: string | undefined): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return formatDateTime(date, { timeZone, month: 'short', day: 'numeric' });
}

function OffenderGroup({
  title,
  Icon,
  offenders,
  testId,
  linkFor,
}: {
  title: string;
  Icon: typeof Wrench;
  offenders: ReliabilityOffender[];
  testId: string;
  linkFor: (offender: ReliabilityOffender) => EventLogLink | null;
}) {
  const timezone = useDeviceTimezone();
  if (offenders.length === 0) return null;
  return (
    <div data-testid={testId}>
      <div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
        <Icon className="h-3.5 w-3.5" />
        {title}
      </div>
      <ul className="mt-2 space-y-1.5">
        {offenders.map((offender) => {
          const when = formatOffenderWhen(offender.lastOccurrence, timezone);
          const link = linkFor(offender);
          return (
            <li key={offender.key} className="flex items-center justify-between gap-3 text-sm">
              <span className="min-w-0 truncate">
                <span className="font-medium">{offender.label}</span>
                {offender.detail && (
                  <span className="ml-2 text-xs text-muted-foreground">{offender.detail}</span>
                )}
              </span>
              <span className="flex shrink-0 items-center gap-2 text-xs tabular-nums text-muted-foreground">
                {when && <span>{when}</span>}
                <span
                  className="rounded bg-muted px-1.5 py-0.5 font-semibold text-foreground"
                  title={formatNumber(offender.count)}
                >
                  {formatCount(offender.count)}×
                </span>
                {link && (
                  <HashLink
                    hash={link.href}
                    title={link.title}
                    aria-label={link.ariaLabel}
                    data-testid={`reliability-offender-link-${offender.key}`}
                    className={EVENT_LOG_LINK_CLASS}
                  >
                    {link.label}
                  </HashLink>
                )}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export default function DeviceReliabilityPanel({ deviceId }: DeviceReliabilityPanelProps) {
  const fetchWithAuth = useRecordFetch();
  const { t } = useTranslation('devices');
  const timezone = useDeviceTimezone();
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const mlFlags = useMlFeatureFlags(useRecordOrgId());
  const [snapshot, setSnapshot] = useState<ReliabilitySnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const reliabilityDisabled = mlFlags.isDisabled('ml.device_reliability.enabled');

  // The one in-flight snapshot request. A new load (device change, retry)
  // cancels the previous one and unmount cancels whatever is left, so a soft
  // navigation / org switch away from the device page does not leave this
  // fetch holding a connection, and a late response for a previous device
  // cannot overwrite the current one (#4513).
  const snapshotRequestRef = useRef<CancellableRequest | null>(null);

  // `silent` refreshes in place: the panel keeps rendering the current
  // snapshot instead of swapping to the spinner, so children holding their own
  // state (the baseline marker section's open history, its dialogs and their
  // focus-return targets) stay mounted across a refetch after a marker write.
  const fetchReliability = useCallback(async ({ silent = false }: { silent?: boolean } = {}) => {
    snapshotRequestRef.current?.cancel();
    const request = createCancellableRequest();
    snapshotRequestRef.current = request;
    if (!silent) setLoading(true);
    setError(undefined);
    try {
      // sweep D15: no snapshot yet is an expected empty state, so the API
      // answers 200 with snapshot: null (not 404) — a 404 here would now
      // also wrongly mask a genuine "device not found".
      const response = await fetchWithAuth(`/reliability/${deviceId}`, { signal: request.signal });
      if (!response.ok) throw new Error(stableT('deviceReliabilityPanel.errors.loadScore'));
      const json = await response.json();
      if (request.cancelled) return;
      setSnapshot(json?.snapshot ?? null);
    } catch (err) {
      if (request.cancelled) return;
      setError(err instanceof Error ? err.message : stableT('deviceReliabilityPanel.errors.loadScore'));
    } finally {
      request.settle();
      if (!request.cancelled) setLoading(false);
    }
  }, [deviceId, stableT]);

  useEffect(() => {
    if (!mlFlags.loaded) return;
    if (reliabilityDisabled) {
      snapshotRequestRef.current?.cancel();
      setSnapshot(null);
      setError(undefined);
      setLoading(false);
      return;
    }
    void fetchReliability();
    return () => snapshotRequestRef.current?.cancel();
  }, [fetchReliability, mlFlags.loaded, reliabilityDisabled]);

  const drivers = useMemo(() => (snapshot?.drivers ?? []).slice(0, 3), [snapshot?.drivers]);

  // Every factor, problems first (lost points desc, then weight desc so a
  // 0-weight uptime row lands last). The API pre-sorts by lost points; the
  // re-sort here is a defensive no-op for well-formed payloads.
  const factorRows = useMemo(() => {
    const list = [...(snapshot?.drivers ?? [])];
    list.sort((left, right) => (right.lostPoints - left.lostPoints) || (right.weight - left.weight));
    return list;
  }, [snapshot?.drivers]);
  const scoredFactors = useMemo(() => factorRows.filter((driver) => driver.weight > 0), [factorRows]);
  // The segmented bar only reads correctly when the segments account for
  // (essentially) the whole score; legacy snapshots with partial driver lists
  // keep the plain single-fill bar.
  const scoredWeightTotal = scoredFactors.reduce((sum, driver) => sum + driver.weight, 0);

  const startDeviceTask = useAiStore((s) => s.startDeviceTask);
  // #6396: the sidebar is unmounted without ai_sessions:use, so this button
  // would be a dead click (and a background 403) for roles without it.
  const permissions = usePermissions();
  const canUseAi = permissions.can('ai_sessions', 'use');
  const canWriteDevices = permissions.can('devices', 'write');

  const askAi = useCallback(() => {
    if (!snapshot) return;
    const ctx: AiPageContext = {
      type: 'device',
      id: deviceId,
      hostname: snapshot.hostname ?? deviceId,
      os: snapshot.osType,
      status: snapshot.status,
    };
    void startDeviceTask(deviceId, ctx, buildReliabilitySeedPrompt(snapshot, drivers));
  }, [snapshot, deviceId, drivers, startDeviceTask]);

  // Offenders drill-down (issue #1907): lazily fetched on first expand so the
  // initial panel render stays a single request and healthy devices pay nothing.
  const [offendersOpen, setOffendersOpen] = useState(false);
  const [offenders, setOffenders] = useState<ReliabilityOffenders | null>(null);
  const [offendersLoading, setOffendersLoading] = useState(false);
  const [offendersError, setOffendersError] = useState<string>();
  const offendersFetchedRef = useRef(false);
  const offendersRequestRef = useRef<CancellableRequest | null>(null);

  const loadOffenders = useCallback(async () => {
    offendersRequestRef.current?.cancel();
    const request = createCancellableRequest();
    offendersRequestRef.current = request;
    offendersFetchedRef.current = true;
    setOffendersLoading(true);
    setOffendersError(undefined);
    try {
      const response = await fetchWithAuth(`/reliability/${deviceId}/offenders`, { signal: request.signal });
      if (!response.ok) throw new Error(t('deviceReliabilityPanel.errors.loadDetail'));
      const json = await response.json();
      // A 200 with a missing/malformed body must not render a blank, retry-less
      // panel — treat it as a failure so the existing error+retry path handles it.
      if (request.cancelled) return;
      const data = json?.offenders;
      if (!data || typeof data !== 'object') {
        throw new Error(t('deviceReliabilityPanel.errors.malformedDetail'));
      }
      setOffenders({
        services: Array.isArray(data.services) ? data.services : [],
        hardware: Array.isArray(data.hardware) ? data.hardware : [],
        hangs: Array.isArray(data.hangs) ? data.hangs : [],
      });
    } catch (err) {
      if (request.cancelled) return;
      offendersFetchedRef.current = false; // allow a retry on next expand
      setOffendersError(err instanceof Error ? err.message : t('deviceReliabilityPanel.errors.loadDetail'));
    } finally {
      request.settle();
      if (!request.cancelled) setOffendersLoading(false);
    }
  }, [deviceId, t]);

  // Reset the drill-down when the panel is pointed at a different device, so a
  // stale offender list (and the fetched-once guard) can't bleed across devices.
  // The cleanup cancels an in-flight offenders fetch on device change and on
  // unmount (#4513).
  useEffect(() => {
    setOffendersOpen(false);
    setOffenders(null);
    setOffendersError(undefined);
    setOffendersLoading(false);
    offendersFetchedRef.current = false;
    return () => offendersRequestRef.current?.cancel();
  }, [deviceId]);

  const toggleOffenders = useCallback(() => {
    const next = !offendersOpen;
    setOffendersOpen(next);
    if (next && !offendersFetchedRef.current) void loadOffenders();
  }, [offendersOpen, loadOffenders]);

  // Open (never close) the drill-down — used by the per-factor "details" links.
  const expandOffenders = useCallback(() => {
    if (offendersOpen) return;
    setOffendersOpen(true);
    if (!offendersFetchedRef.current) void loadOffenders();
  }, [offendersOpen, loadOffenders]);

  // A marker write moves the scoring window, and /offenders only counts events
  // since the active marker: re-read the score in place and drop the cached
  // offender list (refetching it now if the drill-down is open).
  const handleBaselineChanged = useCallback(() => {
    void fetchReliability({ silent: true });
    offendersRequestRef.current?.cancel();
    setOffenders(null);
    setOffendersError(undefined);
    offendersFetchedRef.current = false;
    if (offendersOpen) {
      void loadOffenders();
    } else {
      setOffendersLoading(false);
    }
  }, [fetchReliability, offendersOpen, loadOffenders]);

  if (loading) {
    return (
      <div className="rounded-lg border bg-card p-5 shadow-xs">
        <div className="flex items-center justify-center py-6">
          <div className="h-6 w-6 animate-spin rounded-full border-4 border-primary border-t-transparent" />
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-5">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-sm text-destructive">{error}</p>
          <button
            type="button"
            onClick={() => void fetchReliability()}
            className="inline-flex items-center justify-center gap-2 rounded-md border px-3 py-2 text-sm font-medium hover:bg-muted"
          >
            <RefreshCw className="h-4 w-4" />
            {t('common:actions.retry')}
          </button>
        </div>
      </div>
    );
  }

  if (reliabilityDisabled) {
    return (
      <div className="rounded-lg border bg-card p-5 shadow-xs">
        <div className="flex items-center gap-3">
          <ShieldCheck className="h-5 w-5 text-muted-foreground" />
          <div>
            <h2 className="text-base font-semibold">{t('deviceReliabilityPanel.title')}</h2>
            <p className="text-sm text-muted-foreground">{t('deviceReliabilityPanel.disabled')}</p>
          </div>
        </div>
      </div>
    );
  }

  // #9029: no snapshot yet is one muted line, not an empty card body.
  if (!snapshot) {
    return (
      <p
        data-testid="device-reliability-empty"
        className="flex items-center gap-2 rounded-lg border bg-card px-5 py-3 text-sm text-muted-foreground"
      >
        <ShieldCheck className="h-4 w-4 shrink-0" aria-hidden="true" />
        {t('deviceReliabilityPanel.empty')}
      </p>
    );
  }

  const factorName = (driver: ReliabilityDriver): string =>
    NAMED_FACTORS.has(driver.factor) ? t(/* i18n-dynamic */ `deviceReliabilityPanel.factors.${driver.factor}`) : driver.label;
  const ageDays = deviceAgeDays(snapshot.enrolledAt);
  // Workstation-profile devices score uptime at 0% weight (they sleep/reboot by
  // design), so a perfect uptime% next to a low score reads as a contradiction —
  // "why is the score low when uptime is 100%?". When uptime carries no weight
  // AND some factor is actually losing points, give the headline slot to that
  // factor instead. drivers are already sorted by lost points (API-side).
  const uptimeDriver = (snapshot.drivers ?? []).find((driver) => driver.factor === 'uptime');
  const topDrag = (snapshot.drivers ?? [])[0];
  const topDragCount = topDrag ? factorCount30d(snapshot, topDrag.factor) : null;
  const atRiskDragLabel = topDrag ? factorName(topDrag) : (
    snapshot.topIssues[0]
      ? t(/* i18n-dynamic */ `deviceReliabilityPanel.issueLabels.${issueLabels[snapshot.topIssues[0].type]}`)
      : null
  );
  const showTopDragStat = uptimeDriver?.weight === 0 && topDrag !== undefined && topDrag.lostPoints > 0;

  // Each link carries its factor's scoring window as the API reported it
  // (#10053); offender rows use their group's factor.
  const buildEventLogLink = (row: EventLogRow, subject: string): EventLogLink | null => {
    const factor = 'factor' in row ? row.factor : OFFENDER_GROUP_FACTOR[row.group];
    const driver = (snapshot.drivers ?? []).find((candidate) => candidate.factor === factor);
    const scoringWindow = driverWindow(driver);
    if (!scoringWindow) return null;
    const { sources, exact } = eventLogSources(snapshot.osType, row, driver);
    const source = sources?.join(', ');
    const fmt = (iso: string) => formatDateTime(new Date(iso), { timeZone: timezone, month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    const range = { from: fmt(scoringWindow.from), to: fmt(scoringWindow.to) };
    const label = exact ? t('deviceReliabilityPanel.eventLogLinkExact') : t('deviceReliabilityPanel.eventLogLinkWindow');
    return {
      href: `#${deviceEventLogHash({ sources, ...scoringWindow })}`,
      label,
      // Starts with the visible text (WCAG 2.5.3) and names the row so the
      // identical per-row links are distinguishable in a link list.
      ariaLabel: `${label}: ${subject}`,
      title: source
        ? t('deviceReliabilityPanel.eventLogLinkTitleWithSource', { source, ...range })
        : t('deviceReliabilityPanel.eventLogLinkTitle', range),
    };
  };
  // Young devices haven't lived a full window yet; a tooltip carries that
  // context instead of relabeling every window (the old "since enroll · Nd").
  const youngDevice = ageDays !== null && ageDays < OFFENDER_WINDOW_DAYS;
  const offenderEventTotal =
    snapshot.serviceFailureCount30d + snapshot.hardwareErrorCount30d + snapshot.hangCount30d;
  const provisional = snapshot.provisional === true;

  return (
    <div className="rounded-lg border bg-card p-5 shadow-xs">
      <div className="flex flex-col gap-4 xl:flex-row xl:items-start xl:justify-between">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <ShieldCheck className="h-5 w-5 text-muted-foreground" />
            <h2 className="text-base font-semibold">{t('deviceReliabilityPanel.title')}</h2>
            {/* A provisional score is not evidence either way (the fleet
                finding excludes provisional devices too), so no at-risk pill. */}
            {!provisional && snapshot.reliabilityScore <= 70 && (
              <span className="inline-flex items-center gap-1" data-testid="reliability-atrisk-help">
                <span className="inline-flex items-center gap-1 rounded-full border border-warning/30 bg-warning/10 px-2 py-0.5 text-xs font-medium text-warning">
                  <AlertTriangle className="h-3.5 w-3.5" />
                  {t('deviceReliabilityPanel.atRisk')}
                </span>
                <HelpTooltip
                  text={
                    atRiskDragLabel
                      ? t('deviceReliabilityPanel.atRiskTooltipWithDrag', { drag: atRiskDragLabel })
                      : t('deviceReliabilityPanel.atRiskTooltip')
                  }
                />
              </span>
            )}
          </div>
          <div className="mt-3 flex flex-wrap items-end gap-x-5 gap-y-2">
            <div>
              <div className="flex items-center gap-1 text-xs text-muted-foreground">
                {t('deviceReliabilityPanel.score')}
                <HelpTooltip
                  text={t('deviceReliabilityPanel.scoreTooltip', {
                    score: snapshot.reliabilityScore,
                    band: t(/* i18n-dynamic */ `deviceReliabilityPanel.scoreBands.${scoreBandLabel(snapshot.reliabilityScore)}`),
                  })}
                />
              </div>
              <div className="flex items-center gap-2">
                <div
                  className={`text-3xl font-semibold tabular-nums ${provisional ? 'text-muted-foreground' : scoreClass(snapshot.reliabilityScore)}`}
                >
                  {snapshot.reliabilityScore}
                </div>
                {provisional && (
                  <span
                    data-testid="reliability-provisional-pill"
                    className="rounded-full border bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground"
                  >
                    {t('deviceReliabilityPanel.baseline.provisional')}
                  </span>
                )}
              </div>
            </div>
            <div>
              <div className="text-xs text-muted-foreground">{t('deviceReliabilityPanel.trend')}</div>
              <div className="text-sm font-medium capitalize" data-testid="reliability-trend-value">
                {provisional ? '—' : t(/* i18n-dynamic */ `deviceReliabilityPanel.trends.${snapshot.trendDirection}`)}
              </div>
            </div>
            {showTopDragStat && topDrag ? (
              <div>
                <div className="flex items-center gap-1 text-xs text-muted-foreground">
                  <span data-testid="reliability-top-drag">{t('deviceReliabilityPanel.biggestDrag')}</span>
                  <HelpTooltip
                    text={t('deviceReliabilityPanel.biggestDragTooltip', {
                      label: factorName(topDrag),
                      score: topDrag.score,
                      weight: topDrag.weight,
                    })}
                  />
                </div>
                <div className="text-sm font-medium">
                  {factorName(topDrag)}
                  {topDragCount !== null && (
                    <span className="text-muted-foreground"> · {t('deviceReliabilityPanel.evidence.inDays', { shown: formatCount(topDragCount), days: OFFENDER_WINDOW_DAYS })}</span>
                  )}
                </div>
              </div>
            ) : (
              <div>
                <div className="flex items-center gap-1 text-xs text-muted-foreground">
                  <span data-testid="reliability-uptime-window">{t('deviceReliabilityPanel.uptimeWindow', { days: OFFENDER_WINDOW_DAYS })}</span>
                  {youngDevice && (
                    <HelpTooltip
                      text={t('deviceReliabilityPanel.youngDeviceTooltip', { count: ageDays, days: OFFENDER_WINDOW_DAYS })}
                    />
                  )}
                </div>
                <div className="text-sm font-medium tabular-nums">{formatPercent(snapshot.uptime30d / 100, { minimumFractionDigits: 1, maximumFractionDigits: 1 })}</div>
              </div>
            )}
            <div>
              <div className="text-xs text-muted-foreground">{t('deviceReliabilityPanel.mtbf')}</div>
              <div className="text-sm font-medium tabular-nums" data-testid="reliability-mtbf-value">
                {provisional || snapshot.mtbfHours === null ? '—' : `${Math.round(snapshot.mtbfHours)}h`}
              </div>
            </div>
          </div>
          {scoredWeightTotal >= 99 ? (
            // Weight-segmented score bar: one segment per scored factor, segment
            // width = factor weight, fill = factor health — the filled area IS
            // the score, so the arithmetic is visible at a glance. Ordered to
            // match the factor rows below (problems first).
            <div
              data-testid="reliability-score-bar-segmented"
              role="img"
              aria-label={t('deviceReliabilityPanel.scoreBreakdownAria', {
                items: scoredFactors
                  .map((driver) => t('deviceReliabilityPanel.scoreBreakdownItem', {
                    label: factorName(driver),
                    earned: Math.round(earnedPoints(driver)),
                    weight: Math.round(driver.weight),
                  }))
                  .join(', '),
              })}
              className="mt-3 flex h-2 gap-px overflow-hidden rounded-full"
            >
              {scoredFactors.map((driver) => (
                <div
                  key={driver.factor}
                  className="h-2 bg-muted"
                  style={{ width: `${driver.weight}%` }}
                  title={t('deviceReliabilityPanel.factorTitle', {
                    label: factorName(driver),
                    earned: Math.round(earnedPoints(driver)),
                    weight: Math.round(driver.weight),
                    score: driver.score,
                  })}
                >
                  <div className={`h-2 ${scoreBarClass(driver.score)}`} style={{ width: `${driver.score}%` }} />
                </div>
              ))}
            </div>
          ) : (
            <div className="mt-3 h-2 rounded-full bg-muted">
              <div
                className={`h-2 rounded-full ${scoreBarClass(snapshot.reliabilityScore)}`}
                style={{ width: `${snapshot.reliabilityScore}%` }}
              />
            </div>
          )}
          <p className="mt-2 text-xs text-muted-foreground">{t('deviceReliabilityPanel.updated', { date: formatDate(snapshot.computedAt, timezone) })}</p>
        </div>

        <div className="flex flex-col items-start gap-2 xl:items-end">
          {canUseAi && <button
            type="button"
            data-testid="reliability-ask-ai"
            onClick={askAi}
            className="inline-flex items-center justify-center gap-2 rounded-md bg-primary px-3 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
          >
            <Sparkles className="h-4 w-4" />
            {t('deviceReliabilityPanel.askAi')}
          </button>}
          {/* Outcome-feedback UI removed for now: the labels only feed a
              precision evaluation endpoint no UI consumes, and there is no
              learning loop for them to train yet. The POST /reliability/:id/
              feedback route remains for when a real loop exists. */}
        </div>
      </div>

      <ReliabilityBaselineSection
        deviceId={deviceId}
        snapshot={{
          reliabilityScore: snapshot.reliabilityScore,
          crashCount30d: snapshot.crashCount30d,
          hangCount30d: snapshot.hangCount30d,
          serviceFailureCount30d: snapshot.serviceFailureCount30d,
          hardwareErrorCount30d: snapshot.hardwareErrorCount30d,
          provisional,
          baseline: snapshot.baseline ?? null,
        }}
        canWrite={canWriteDevices}
        onChanged={handleBaselineChanged}
      />

      {factorRows.length > 0 ? (
        <div className="mt-5" data-testid="reliability-factors">
          <div className="flex items-center gap-1 text-xs font-medium text-muted-foreground">
            {t('deviceReliabilityPanel.scoreFactors')}
            <HelpTooltip
              text={t('deviceReliabilityPanel.scoreFactorsTooltip', { score: snapshot.reliabilityScore })}
            />
          </div>
          <div className="mt-1 divide-y divide-border/60">
            {factorRows.map((driver) => {
              const unweighted = driver.weight === 0;
              const problem = !unweighted && driver.lostPoints > 0;
              const evidenceText = factorEvidenceText(driver, snapshot, t);
              // Unweighted (workstation) fault rows still link when there is evidence.
              const factorLink =
                LINKED_FACTORS.has(driver.factor) &&
                (problem || (unweighted && (factorCount30d(snapshot, driver.factor) ?? 0) > 0))
                  ? buildEventLogLink({ factor: driver.factor }, factorName(driver))
                  : null;
              const eventLogLinkEl = factorLink ? (
                <HashLink
                  hash={factorLink.href}
                  title={factorLink.title}
                  aria-label={factorLink.ariaLabel}
                  data-testid={`reliability-factor-link-${driver.factor}`}
                  className={EVENT_LOG_LINK_CLASS}
                >
                  {factorLink.label}
                </HashLink>
              ) : null;
              const showDetailsLink =
                problem && OFFENDER_FACTORS.has(driver.factor) && offenderEventTotal > 0 && !offendersOpen;
              return (
                <div
                  key={driver.factor}
                  data-testid={`reliability-factor-${driver.factor}`}
                  className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 py-2"
                  title={
                    unweighted
                      ? t('deviceReliabilityPanel.notScoredTitle', { label: factorName(driver) })
                      : t('deviceReliabilityPanel.scoredTitle', {
                          label: factorName(driver),
                          score: driver.score,
                          earned: formatNumber(earnedPoints(driver), { minimumFractionDigits: 1, maximumFractionDigits: 1 }),
                          weight: driver.weight,
                        })
                  }
                >
                  <span className={`w-36 shrink-0 text-sm font-medium ${problem ? '' : 'text-muted-foreground'}`}>
                    {factorName(driver)}
                  </span>
                  <span className="min-w-0 flex-1 text-xs text-muted-foreground">
                    {unweighted ? (
                      <>{t('deviceReliabilityPanel.notScoredForType')}{evidenceText ? ` — ${evidenceText}` : ''}{eventLogLinkEl}</>
                    ) : problem ? (
                      <>
                        {evidenceText}
                        {eventLogLinkEl}
                        {showDetailsLink && (
                          <button
                            type="button"
                            data-testid={`reliability-factor-details-${driver.factor}`}
                            onClick={expandOffenders}
                            className="ml-2 underline decoration-dotted underline-offset-2 hover:text-foreground"
                          >
                            {t('deviceReliabilityPanel.details')}
                          </button>
                        )}
                      </>
                    ) : driver.factor === 'uptime' ? (
                      evidenceText
                    ) : (
                      t('deviceReliabilityPanel.noneInWindow', { days: OFFENDER_WINDOW_DAYS })
                    )}
                  </span>
                  <span
                    className={`shrink-0 text-sm font-semibold tabular-nums ${
                      unweighted ? 'text-muted-foreground/70' : problem ? scoreClass(driver.score) : 'text-muted-foreground'
                    }`}
                  >
                    {unweighted
                      ? '—'
                      : t('deviceReliabilityPanel.points', {
                          earned: Math.round(earnedPoints(driver)),
                          weight: Math.round(driver.weight),
                        })}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="mt-5 grid gap-3 lg:grid-cols-3">
          {snapshot.topIssues.slice(0, 3).map((issue) => (
            <div key={issue.type} className="rounded-md border p-3">
              <p className="text-sm font-medium">{t(/* i18n-dynamic */ `deviceReliabilityPanel.issueLabels.${issueLabels[issue.type]}`)}</p>
              <p className="mt-1 text-xs capitalize text-muted-foreground">{t(/* i18n-dynamic */ `deviceReliabilityPanel.severity.${issue.severity}`)}</p>
              <p className="mt-3 text-lg font-semibold tabular-nums" title={formatNumber(issue.count)}>
                {formatCount(issue.count)}
              </p>
            </div>
          ))}
        </div>
      )}

      {offenderEventTotal > 0 && (
        <div className="mt-4 border-t pt-3">
          <button
            type="button"
            data-testid="reliability-offenders-toggle"
            aria-expanded={offendersOpen}
            onClick={toggleOffenders}
            className="inline-flex items-center gap-1.5 text-sm font-medium text-muted-foreground hover:text-foreground"
          >
            <ChevronDown className={`h-4 w-4 transition-transform ${offendersOpen ? 'rotate-180' : ''}`} />
            {offendersOpen
              ? t('deviceReliabilityPanel.hideOffenders')
              : t('deviceReliabilityPanel.showOffenders')}
          </button>

          {offendersOpen && (
            <div data-testid="reliability-offenders" className="mt-3 space-y-4">
              {offendersLoading && (
                <div className="flex items-center gap-2 text-sm text-muted-foreground">
                  <div className="h-4 w-4 animate-spin rounded-full border-2 border-primary border-t-transparent" />
                  {t('deviceReliabilityPanel.loadingDetail')}
                </div>
              )}
              {offendersError && (
                <div className="flex flex-col gap-2 text-sm sm:flex-row sm:items-center sm:justify-between">
                  <span className="text-destructive">{offendersError}</span>
                  <button
                    type="button"
                    onClick={() => void loadOffenders()}
                    className="inline-flex items-center gap-1.5 self-start rounded-md border px-2.5 py-1.5 text-xs font-medium hover:bg-muted"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    {t('common:actions.retry')}
                  </button>
                </div>
              )}
              {!offendersLoading && !offendersError && offenders && (
                offenders.services.length + offenders.hardware.length + offenders.hangs.length > 0 ? (
                  <>
                    <OffenderGroup
                      testId="reliability-offenders-services"
                      title={t('deviceReliabilityPanel.offenders.topServices')}
                      Icon={Settings}
                      offenders={offenders.services}
                      linkFor={(offender) => buildEventLogLink({ group: 'services', key: offender.key }, offender.label)}
                    />
                    <OffenderGroup
                      testId="reliability-offenders-hardware"
                      title={t('deviceReliabilityPanel.offenders.topHardware')}
                      Icon={Cpu}
                      offenders={offenders.hardware}
                      linkFor={(offender) => buildEventLogLink({ group: 'hardware', key: offender.key }, offender.label)}
                    />
                    <OffenderGroup
                      testId="reliability-offenders-hangs"
                      title={t('deviceReliabilityPanel.offenders.topProcesses')}
                      Icon={Activity}
                      offenders={offenders.hangs}
                      linkFor={(offender) => buildEventLogLink({ group: 'hangs', key: offender.key }, offender.label)}
                    />
                    <p className="text-xs text-muted-foreground">
                      {t('deviceReliabilityPanel.distinctEvents', { days: OFFENDER_WINDOW_DAYS })}
                    </p>
                  </>
                ) : (
                  <p className="text-sm text-muted-foreground">
                    {t('deviceReliabilityPanel.noOffenders', { days: OFFENDER_WINDOW_DAYS })}
                  </p>
                )
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
