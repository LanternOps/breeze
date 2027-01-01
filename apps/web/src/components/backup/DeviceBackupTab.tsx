import { ProtectedRestorePoint } from './ProtectedRestorePoint';
import { BackupErrorDetail } from './BackupErrorDetail';
import { useCallback, useEffect, useRef, useState, type JSX } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Database,
  Loader2,
  Play,
  RefreshCw,
  ShieldCheck,
  XCircle,
} from 'lucide-react';
import { useOnWindowReturn } from '@/hooks/useOnWindowReturn';
import { cn } from '@/lib/utils';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { useRecordFetch, type RecordFetch } from '@/hooks/useRecordOrg';
import SnapshotIntegrityBadge from './SnapshotIntegrityBadge';
import ReadFailed from '../shared/ReadFailed';
import AccessDenied from '../shared/AccessDenied';
import { ErrorState } from '../shared/states/ErrorState';
import { MissingValue } from '../shared/states/MissingValue';
import { StateRegion } from '../shared/states/StateRegion';
import { loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../shared/states/loadError';
import { useScrollToError } from '../../lib/scrollToError';
import BackupVerificationTab from './BackupVerificationTab';
import ExternalBackupCard from './ExternalBackupCard';
import { formatBytes, laterPartLabel, type LaterPartFields } from './backupDashboardHelpers';
import BackupJobDataSummary from './BackupJobDataSummary';
import DeviceVaultStatus from './DeviceVaultStatus';
import ReparseSkipNotice from './ReparseSkipNotice';
import UnfinishedBackupNotice, { hasUnfinishedNotice, type UnfinishedBackupFields } from './UnfinishedBackupNotice';
import {
  splitReparseSkipNotice,
  stripInlineIndexDropNote,
  type ActiveBackupJob,
  type BackupFailureCategory,
  type BackupFailureCause,
  type BackupJobDataAccounting,
} from '@breeze/shared';
import DeviceBackupActiveJobs from './DeviceBackupActiveJobs';
import { usePermissions } from '@/lib/permissions';
import { SeedSeriesRow, type SeedSeries } from './SeedSeriesRow';
import { type JobPhaseFields, phaseWithWait, checkPassBytes, translateSeedLog } from './backupJobProgress';
import { deviceStartBlock } from './deviceAgentConnection';
import { runAction, handleActionError } from '../../lib/runAction';
import { showToast } from '../shared/Toast';
import { navigateTo } from '@/lib/navigation';
import { loginPathWithNext } from '../../lib/authScope';
import BackupFailureCategoryBadge, { BackupFailureCategoryHint } from './BackupFailureCategoryBadge';
import { formatSkipReason, INTERRUPTED_STATUS_CLASS, isInterruptedBackup, isSkippedBackupMessage, stripInternalTagPrefix, truncateErrorSummary } from './backupErrorText';
import AlphaBadge from '../shared/AlphaBadge';
import { isIncomplete } from './snapshotCoverage';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { retentionBlockedMessageKey, showsRetentionBlockedReason, type RetentionBlockedReason } from './retentionBlockedReason';
import '../../lib/i18n';

// `partial` is terminal but degraded: a restorable snapshot exists while a large
// share of the data did not make it. Warning severity — never green, never red.
// `completed_with_errors` (#5396) is a milder, distinct degraded outcome: a
// restorable snapshot with SOME (under-threshold) file failures. Also warning
// severity, but must never collapse into `completed` or the "pending" fallback.
type BackupJobStatus = 'checkpointed' | 'completed' | 'running' | 'failed' | 'pending' | 'cancelled' | 'partial' | 'completed_with_errors';
type VssWriterState = 'stable' | 'failed' | 'waiting' | string;

type VssWriter = {
  name?: string | null;
  writerName?: string | null;
  state?: VssWriterState | null;
};

/** The space Windows gives the shadow copies of one drive. No `limitBytes` is no limit. */
type ShadowStorage = {
  volume: string;
  storageVolume: string;
  limitBytes?: number;
  usedBytes: number;
  highestUsedBytes: number;
};

type VssMetadata = {
  writers?: VssWriter[] | null;
  // Requested volumes that got NO shadow copy and were therefore read live —
  // in-use files on them may have been skipped or captured torn. A non-empty
  // value means the run is NOT a clean snapshot even when it reports success.
  unprotectedVolumes?: string[] | null;
  warnings?: string[] | null;
  shadowStorage?: ShadowStorage[] | string | null;
} | VssWriter[];

type BackupJob = JobPhaseFields & LaterPartFields & UnfinishedBackupFields & {
  autoRefusal?: string | null;
  id: string;
  deviceId: string;
  type: string;
  status: BackupJobStatus;
  startedAt: string;
  completedAt?: string | null;
  totalSize?: number | null;
  /** Bytes processed so far; live on a running job. */
  transferredSize?: number | null;
  /** What a resumed run has checked of data it already uploaded (#13805). Absent on an older API. */
  verifiedSize?: number | null;
  verifiedFiles?: number | null;
  errorCount?: number | null;
  vssMetadata?: VssMetadata | null;
  // Despite the name this is the run's DIAGNOSTIC channel, not strictly errors:
  // older servers put warnings from successful runs here (e.g. VSS could not
  // be created, so paths were read live). Rendered accordingly below — labelled
  // by the job's own status rather than always as an error.
  errorLog?: string | null;
  errorDetail?: string | null;
  warning?: string | null;
  failureCategory?: BackupFailureCategory | null;
  failureCause?: BackupFailureCause | null;
  /**
   * The line of errorLog that says why the run failed — its last one, the
   * same line the AI tools report (#13805). Scan warnings come before it.
   * Absent on an older API.
   */
  failureSummary?: string | null;
  // Absent on an older API during a rolling deploy.
  dataAccounting?: BackupJobDataAccounting | null;
};

/** The newest job that ended, whatever its outcome (#13805). */
type FinishedBackupJob = LaterPartFields & {
  id: string;
  status: BackupJobStatus;
  startedAt?: string | null;
  completedAt?: string | null;
};

const IN_FLIGHT_STATUSES: readonly string[] = ['pending', 'running'];

type Snapshot = {
  coverageKind?: string | null;
  id: string;
  deviceId: string;
  label: string | null;
  /** From GET /backup/snapshots; absent on an older API. */
  integrityStatus?: string | null;
  createdAt: string;
  sizeBytes?: number | null;
  fileCount?: number | null;
  location?: string | null;
  seedProtectedSince?: string | null;
  expiresAt?: string | null;
  legalHold: boolean;
  legalHoldReason?: string | null;
  legalHoldSource?: 'policy' | 'manual' | null;
  isImmutable: boolean;
  immutableUntil?: string | null;
  immutabilityEnforcement?: 'application' | 'provider' | null;
  requestedImmutabilityEnforcement?: 'application' | 'provider' | null;
  immutabilityFallbackReason?: string | null;
  /** What keeps retention from removing it; a value this build does not know reads as a generic message. */
  retentionBlockedReason?: RetentionBlockedReason | (string & {}) | null;
};

type BackupStatus = {
  protected?: boolean;
  lastJob?: BackupJob | null;
  lastFailureDetail?: string | null;
  /** Newest finished job (#13805); null when none has finished. Absent on an older API. */
  lastFinishedJob?: FinishedBackupJob | null;
  lastSuccessAt?: string | null;
  nextScheduledAt?: string | null;
  timezone?: string | null;
  /** In-flight jobs, running first (#11027). Absent on an older API. */
  activeJobs?: ActiveBackupJob[];
};

// While a backup is in flight the tab re-fetches so its progress stays live.
const ACTIVE_POLL_MS = 5000;
const IDLE_SERIES_POLL_MS = 60_000;
const UNAUTHORIZED = () => void navigateTo(loginPathWithNext(), { replace: true });

const jobStatusConfig: Record<BackupJobStatus, { icon: typeof CheckCircle2; className: string }> = {
  checkpointed: { icon: Database, className: 'text-primary-ink bg-primary/10' },
  completed: { icon: CheckCircle2, className: 'text-success-ink bg-success/10' },
  running: { icon: Clock, className: 'text-primary-ink bg-primary/10' },
  failed: { icon: XCircle, className: 'text-destructive-ink bg-destructive/10' },
  partial: { icon: AlertTriangle, className: 'text-warning-ink bg-warning/10' },
  completed_with_errors: { icon: AlertTriangle, className: 'text-warning-ink bg-warning/10' },
  pending: { icon: Clock, className: 'text-muted-foreground bg-muted' },
  cancelled: { icon: XCircle, className: 'text-muted-foreground bg-muted' },
};

const vssStateConfig: Record<string, { className: string }> = {
  stable: { className: 'text-success-ink bg-success/10' },
  failed: { className: 'text-destructive-ink bg-destructive/10' },
  waiting: { className: 'text-warning-ink bg-warning/10' },
  unknown: { className: 'text-muted-foreground bg-muted' },
};


function formatTime(iso: string | null | undefined, timezone?: string | null): string {
  return formatDateTime(iso, {
    fallback: '-',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    ...(timezone ? { timeZone: timezone, timeZoneName: 'short' as const } : {}),
  });
}

function formatDuration(startedAt: string | null | undefined, endedAt: string | number | null | undefined): string {
  if (!startedAt || endedAt == null) return '-';
  const ms = new Date(endedAt).getTime() - new Date(startedAt).getTime();
  if (isNaN(ms) || ms < 0) return '-';
  const totalSeconds = Math.floor(ms / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes < 60) return `${minutes}m ${seconds}s`;
  const hours = Math.floor(minutes / 60);
  const remainMinutes = minutes % 60;
  return `${hours}h ${remainMinutes}m`;
}

/**
 * A running job's duration: the time since it started, moving while the tab
 * is open, between polls as well (#13805). Its own timer, so the tick
 * re-renders this cell and not the whole tab.
 */
function ElapsedDuration({ startedAt }: { startedAt: string | null | undefined }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!startedAt) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [startedAt]);
  // A browser clock a little behind the server would make it negative: 0s.
  const startMs = startedAt ? new Date(startedAt).getTime() : NaN;
  return <>{formatDuration(startedAt, Number.isFinite(startMs) ? Math.max(now, startMs) : now)}</>;
}

function protectionSummary(snapshot: Snapshot, t: TFunction): string {
  if (snapshot.legalHold && snapshot.isImmutable) {
    return snapshot.immutabilityEnforcement === 'provider'
      ? t('deviceBackupTab.protectionWords.legalHoldProvider')
      : t('deviceBackupTab.protectionWords.legalHoldApp');
  }
  if (snapshot.legalHold) return t('deviceBackupTab.legalHold');
  if (snapshot.isImmutable) {
    return snapshot.immutabilityEnforcement === 'provider'
      ? t('deviceBackupTab.protectionWords.provider')
      : t('deviceBackupTab.protectionWords.app');
  }
  return t('deviceBackupTab.protectionWords.standard');
}

function getVssWriters(vssMetadata: VssMetadata | null | undefined): VssWriter[] {
  if (!vssMetadata) return [];
  if (Array.isArray(vssMetadata)) return vssMetadata;
  return Array.isArray(vssMetadata.writers) ? vssMetadata.writers : [];
}

function getVssStringList(
  vssMetadata: VssMetadata | null | undefined,
  key: 'unprotectedVolumes' | 'warnings'
): string[] {
  if (!vssMetadata || Array.isArray(vssMetadata)) return [];
  const value = vssMetadata[key];
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

function getShadowStorage(vssMetadata: VssMetadata | null | undefined): ShadowStorage[] {
  if (!vssMetadata || Array.isArray(vssMetadata) || !Array.isArray(vssMetadata.shadowStorage)) return [];
  // The server checks these entries. A row of an older one can hold anything.
  return vssMetadata.shadowStorage.filter((entry) =>
    typeof entry?.volume === 'string' && typeof entry.usedBytes === 'number' && typeof entry.highestUsedBytes === 'number');
}

function normalizeVssState(state: string | null | undefined): keyof typeof vssStateConfig {
  const normalized = state?.toLowerCase?.() ?? 'unknown';
  if (normalized === 'stable' || normalized === 'failed' || normalized === 'waiting') {
    return normalized;
  }
  return 'unknown';
}

type BackupRead = 'status' | 'jobs' | 'snapshots' | 'series';
const ALL_READS: readonly BackupRead[] = ['status', 'jobs', 'snapshots', 'series'];
/** How many of the device's newest jobs the Job History table reads and draws. */
const JOB_HISTORY_ROWS = 20;
const readUrl = (name: BackupRead, deviceId: string): string => ({
  status: `/backup/status/${deviceId}`,
  jobs: `/backup/jobs?deviceId=${deviceId}&limit=${JOB_HISTORY_ROWS}`,
  snapshots: `/backup/snapshots?deviceId=${deviceId}`,
  series: `/backup/seed-series?deviceId=${deviceId}`,
})[name];

/** A read's body, or why there is none. `error: null` is an ended session, which the auth redirect handles. */
type ReadOutcome = { body: unknown } | { error: LoadError | null };

async function readOne(name: BackupRead, deviceId: string, request: RecordFetch): Promise<ReadOutcome> {
  try {
    const res = await request(readUrl(name, deviceId));
    // Own-org readers may lack backup:read. Older servers have no series route.
    if (name === 'series' && (res.status === 403 || res.status === 404)) return { body: null };
    if (!res.ok) return { error: loadErrorFromStatus(res.status, await res.json().catch(() => null)) };
    const body: unknown = await res.json();
    if ((name === 'jobs' || name === 'snapshots') && !Array.isArray((body as { data?: unknown } | null)?.data)) {
      throw new Error(`The answer for ${name} has no list`);
    }
    return { body };
  } catch (err) {
    console.error('[DeviceBackupTab] read failed:', name, err);
    return { error: loadErrorFromThrown(err) };
  }
}

type DeviceBackupTabProps = {
  deviceId: string;
  deviceStatus?: 'online' | 'offline' | 'maintenance' | 'decommissioned' | 'quarantined' | 'updating' | 'pending';
  timezone?: string;
};

/** One tab per device: what was read for another device never stays on screen. */
export default function DeviceBackupTab(props: DeviceBackupTabProps) {
  return <DeviceBackup key={props.deviceId} {...props} />;
}

function DeviceBackup({ deviceId, deviceStatus, timezone }: DeviceBackupTabProps) {
  const fetchWithAuth = useRecordFetch();
  const { t } = useTranslation('backup');
  const { can } = usePermissions();
  const [openSeries, setOpenSeries] = useState<SeedSeries[]>([]);
  const series = openSeries.filter(row => row.deviceId === deviceId);
  const [status, setStatus] = useState<BackupStatus | null>(null);
  const [jobs, setJobs] = useState<BackupJob[]>([]);
  const [snapshots, setSnapshots] = useState<Snapshot[]>([]);
  const [selectedSnapshotId, setSelectedSnapshotId] = useState('');
  const [loading, setLoading] = useState(true);
  const [failures, setFailures] = useState<Partial<Record<BackupRead, LoadError>>>({});
  const [retrying, setRetrying] = useState<ReadonlySet<BackupRead>>(new Set());
  const [refreshing, setRefreshing] = useState(false);
  const [reason, setReason] = useState('');
  const [immutableDays, setImmutableDays] = useState(30);
  const [immutabilityMode, setImmutabilityMode] = useState<'application' | 'provider'>('application');
  const [actionLoading, setActionLoading] = useState(false);
  const [actionError, setActionError] = useState<string>();
  const errorBannerRef = useScrollToError<HTMLDivElement>(failures.status || failures.series ? 'read' : actionError);
  const [actionMessage, setActionMessage] = useState<string>();
  const [actionInfo, setActionInfo] = useState<string>();
  const [runningBackup, setRunningBackup] = useState(false);
  // Reported by ExternalBackupCard so the empty state below can be accurate
  // without a second fetch. `null` = not answered yet.
  const [hasExternalBackup, setHasExternalBackup] = useState<boolean | null>(null);

  // The tab re-fetches on a timer while a backup is in flight, so requests can
  // overlap with a refresh or a stop. Only the newest request of each read may
  // write state.
  const latestFetchRef = useRef<Record<BackupRead, number>>({ status: 0, jobs: 0, snapshots: 0, series: 0 });
  const fetchData = useCallback(async (names: readonly BackupRead[] = ALL_READS) => {
    const latest = latestFetchRef.current;
    const started = names.map((name) => ({ name, id: ++latest[name] }));
    const outcomes = await Promise.all(names.map((name) => readOne(name, deviceId, fetchWithAuth)));
    const settled = started
      .map(({ name, id }, i) => ({ name, id, outcome: outcomes[i]! }))
      .filter(({ name, id }) => id === latest[name]);
    if (settled.length === 0 || settled.some(({ outcome }) => 'error' in outcome && !outcome.error)) return;

    for (const { name, outcome } of settled) {
      // What was read before stays while a later read fails; the notice says so.
      // A refusal takes it away.
      if ('error' in outcome && outcome.error?.kind !== 'forbidden') continue;
      const body = 'body' in outcome ? (outcome.body as { data?: unknown } | null) : null;
      const rows = Array.isArray(body?.data) ? body.data : [];
      if (name === 'status') setStatus((body?.data ?? body ?? null) as BackupStatus | null);
      if (name === 'jobs') setJobs(rows as BackupJob[]);
      if (name === 'snapshots') setSnapshots(rows as Snapshot[]);
      if (name === 'series') setOpenSeries(rows as SeedSeries[]);
    }
    // Set from the outcome instead of clearing up front: a banner cleared at
    // the start of every 5 s poll would blink, and useScrollToError would
    // pull the page back to it each time it reappeared.
    setFailures((prev) => {
      const next = { ...prev };
      for (const { name, outcome } of settled) {
        if ('error' in outcome && outcome.error) next[name] = outcome.error;
        else delete next[name];
      }
      return next;
    });
    setLoading(false);
  }, [deviceId]);

  const retry = async (name: BackupRead) => {
    setRetrying((prev) => new Set(prev).add(name));
    await fetchData([name]);
    setRetrying((prev) => new Set([...prev].filter((other) => other !== name)));
  };

  /** The failed read in place of its content. */
  const drawFailed = (name: BackupRead, title: string): JSX.Element | null => {
    const failure = failures[name];
    if (!failure) return null;
    if (failure.kind === 'forbidden') return <AccessDenied testId={`device-backup-${name}-denied`} />;
    return (
      <ErrorState
        size="sm"
        kind={failure.kind === 'timeout' ? 'timeout' : 'error'}
        title={title}
        message={failure.message}
        busy={retrying.has(name)}
        onRetry={failure.retryable ? () => void retry(name) : undefined}
        testId={`device-backup-${name}-failed`}
      />
    );
  };

  /** The failed read said above content that stays. */
  const drawFailedAbove = (name: BackupRead, message: string): JSX.Element | null => {
    const failure = failures[name];
    if (!failure) return null;
    if (!failure.retryable) return drawFailed(name, message);
    return (
      <ReadFailed
        variant="warning"
        message={message}
        retrying={retrying.has(name)}
        onRetry={() => retry(name)}
        testId={`device-backup-${name}-failed`}
        retryTestId={`device-backup-${name}-failed-retry`}
      />
    );
  };

  const handleRefresh = useCallback(async () => {
    setRefreshing(true);
    await fetchData();
    setRefreshing(false);
  }, [fetchData]);

  const handleRunBackupNow = useCallback(async () => {
    setRunningBackup(true);
    setActionError(undefined);
    setActionMessage(undefined);
    setActionInfo(undefined);
    try {
      const response = await fetchWithAuth(`/backup/jobs/run/${deviceId}`, { method: 'POST' });

      if (response.status === 409) {
        // Informational, not a success — render in the neutral banner. The
        // API also answers 409 "Device is <status>, cannot execute backup"
        // when the device is not online (#13805); that is not a running
        // backup, so show its own words.
        const conflict = (await response.json().catch(() => ({}))) as { error?: unknown; code?: string; jobIds?: string[] };
        if (conflict.code === 'seed_not_due') {
          const message = t('seedJobs.seed_not_due');
          setActionInfo(conflict.jobIds?.length ? `${message} ${t('seedJobs.otherStarted')}` : message);
          if (conflict.jobIds?.length) await handleRefresh();
          return;
        }
        const notOnline = typeof conflict.error === 'string' && conflict.error.startsWith('Device is ');
        setActionInfo(notOnline ? (conflict.error as string) : t('deviceBackupTab.aBackupIsAlreadyRunningForThisDevice'));
        return;
      }

      if (!response.ok) {
        const errData = await response.json().catch(() => ({}));
        throw new Error((errData as { error?: string })?.error || `${response.status} ${response.statusText}`);
      }

      setActionMessage(t('deviceBackupTab.backupStartedForThisDevice'));
      await handleRefresh();
    } catch (err) {
      console.error('[DeviceBackupTab] handleRunBackupNow:', err);
      setActionError(err instanceof Error ? err.message : 'Failed to start backup');
    } finally {
      setRunningBackup(false);
    }
  }, [deviceId, handleRefresh, t]);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  const activeJobs = status?.activeJobs ?? [];
  const hasActiveJobs = activeJobs.length > 0;
  const idleSeries = !hasActiveJobs && series.length > 0;
  const pollInFlight = useRef(false);
  const poll = useCallback(() => {
    // Skip a tick while the previous poll is unanswered, so a slow API cannot
    // stack requests.
    if (pollInFlight.current || (idleSeries && document.visibilityState === 'hidden')) return;
    pollInFlight.current = true;
    void fetchData().finally(() => { pollInFlight.current = false; });
  }, [fetchData, idleSeries]);

  useOnWindowReturn(() => {
    if (idleSeries) poll();
  });

  useEffect(() => {
    if (!hasActiveJobs && !idleSeries) return;
    // Refresh status too so a new job switches the tab back to fast polling.
    const timer = setInterval(poll, hasActiveJobs ? ACTIVE_POLL_MS : IDLE_SERIES_POLL_MS);
    return () => clearInterval(timer);
  }, [hasActiveJobs, idleSeries, poll]);

  // Same cancel route and runAction handling as BackupJobList.handleCancel.
  const [stoppingId, setStoppingId] = useState<string | null>(null);
  const stoppingRef = useRef(false);
  const handleStopJob = useCallback(async (jobId: string) => {
    if (stoppingRef.current) return;
    stoppingRef.current = true;
    setStoppingId(jobId);
    try {
      // The cancel route answers HTTP 200 with a `warning` when the job was
      // marked cancelled but the stop signal could not reach the agent — a
      // partial success runAction treats as success, so surface it here.
      const result = await runAction<{ warning?: string } | null>({
        request: () => fetchWithAuth(`/backup/jobs/${jobId}/cancel`, { method: 'POST' }),
        errorFallback: t('deviceBackupTab.cancelJobFailed'),
        onUnauthorized: UNAUTHORIZED,
      });
      const warning = result && typeof result === 'object' ? result.warning : undefined;
      if (typeof warning === 'string' && warning.length > 0) {
        showToast({ message: warning, type: 'warning' });
      }
      await fetchData();
    } catch (err) {
      handleActionError(err, t('deviceBackupTab.cancelJobFailed'));
    } finally {
      stoppingRef.current = false;
      setStoppingId(null);
    }
  }, [fetchData]);

  useEffect(() => {
    if (!selectedSnapshotId && snapshots.length > 0) {
      setSelectedSnapshotId(snapshots[0].id);
      return;
    }

    if (selectedSnapshotId && !snapshots.some((snapshot) => snapshot.id === selectedSnapshotId)) {
      setSelectedSnapshotId(snapshots[0]?.id ?? '');
    }
  }, [selectedSnapshotId, snapshots]);

  const handleProtectionAction = useCallback(async (
    action: 'apply-hold' | 'release-hold' | 'apply-immutability' | 'release-immutability',
  ) => {
    if (!selectedSnapshotId) return;

    const trimmedReason = reason.trim();
    if (!trimmedReason) {
      setActionError('A reason is required for snapshot protection changes.');
      return;
    }

    if (action === 'apply-immutability' && immutableDays < 1) {
      setActionError('Immutable days must be at least 1.');
      return;
    }

    const path = (() => {
      switch (action) {
        case 'apply-hold':
          return `/backup/snapshots/${selectedSnapshotId}/legal-hold`;
        case 'release-hold':
          return `/backup/snapshots/${selectedSnapshotId}/legal-hold`;
        case 'apply-immutability':
          return `/backup/snapshots/${selectedSnapshotId}/immutability`;
        case 'release-immutability':
          return `/backup/snapshots/${selectedSnapshotId}/immutability/release`;
      }
    })();

    const selectedSnapshot = snapshots.find((snapshot) => snapshot.id === selectedSnapshotId) ?? null;
    const body = action === 'apply-immutability'
      ? (
        selectedSnapshot?.isImmutable && selectedSnapshot.immutableUntil
          ? {
              reason: trimmedReason,
              extendUntil: new Date(new Date(selectedSnapshot.immutableUntil).getTime() + immutableDays * 24 * 60 * 60 * 1000).toISOString(),
              enforcement: immutabilityMode,
            }
          : { reason: trimmedReason, immutableDays, enforcement: immutabilityMode }
      )
      : { reason: trimmedReason };
    const method = action === 'release-hold' ? 'DELETE' : 'POST';

    try {
      setActionLoading(true);
      setActionError(undefined);
      setActionMessage(undefined);
      setActionInfo(undefined);

      const response = await fetchWithAuth(path, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(payload?.error ?? t('deviceBackupTab.protectionWords.updateFailed'));
      }

      const updated = payload?.data ?? payload;
      setSnapshots((prev) => prev.map((snapshot) => (
        snapshot.id === selectedSnapshotId
          ? { ...snapshot, ...updated }
          : snapshot
      )));
      setActionMessage(
        action === 'apply-hold'
          ? t('deviceBackupTab.protectionWords.holdApplied')
          : action === 'release-hold'
            ? t('deviceBackupTab.protectionWords.holdReleased')
            : action === 'apply-immutability'
              ? t(/* i18n-dynamic */ selectedSnapshot?.isImmutable ? 'deviceBackupTab.protectionWords.immutabilityExtended' : 'deviceBackupTab.protectionWords.immutabilityApplied', {
                  kind: immutabilityMode === 'provider' ? t('deviceBackupTab.protectionWords.provider') : t('deviceBackupTab.protectionWords.application'),
                })
              : t('deviceBackupTab.protectionWords.immutabilityReleased')
      );
      setReason('');
    } catch (err) {
      setActionError(err instanceof Error ? err.message : t('deviceBackupTab.protectionWords.updateFailed'));
    } finally {
      setActionLoading(false);
    }
  }, [immutableDays, immutabilityMode, reason, selectedSnapshotId, snapshots]);

  if (loading) {
    return (
      <div className="flex items-center justify-center py-16">
        <div className="text-center">
          <div className="mx-auto h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
          <p className="mt-4 text-sm text-muted-foreground">{t('deviceBackupTab.loadingBackupData')}</p>
        </div>
      </div>
    );
  }

  const anyFailure = ALL_READS.some((name) => failures[name]);

  // The whole tab is refused: say it once.
  if (failures.status?.kind === 'forbidden' && failures.jobs?.kind === 'forbidden' && failures.snapshots?.kind === 'forbidden') {
    return (
      <div className="space-y-6">
        <ExternalBackupCard deviceId={deviceId} onPresenceChange={setHasExternalBackup} />
        <AccessDenied testId="device-backup-denied" />
      </div>
    );
  }

  // Empty state
  if (!anyFailure && !status?.protected && !status?.lastJob && jobs.length === 0 && series.length === 0 && hasExternalBackup !== true) {
    return (
      <div className="flex flex-col items-center justify-center py-20 text-center">
        <Database className="h-12 w-12 text-muted-foreground/40" />
        <h3 className="mt-4 text-base font-semibold text-foreground">{t('deviceBackupTab.noBackupConfigured')}</h3>
        <p className="mt-1 text-sm text-muted-foreground">
          {t('deviceBackupTab.assignABackupPolicyToProtectThisDevice')} </p>
        <p data-testid="device-backup-empty-external-hint" className="mt-1 text-sm text-muted-foreground">
          {t('backupHealth.external.alsoCheck')} </p>
        {/* Still mounted: it is what answers hasExternalBackup, and if it finds
            a row this branch stops rendering on the next commit. */}
        <ExternalBackupCard deviceId={deviceId} onPresenceChange={setHasExternalBackup} />
      </div>
    );
  }

  const recentJobs = jobs.slice(0, JOB_HISTORY_ROWS);
  const lastJob = status?.lastJob ?? recentJobs[0] ?? null;
  const lastJobStatus = lastJob?.status as BackupJobStatus | undefined;
  const runningPhase = status?.lastJob?.status === 'running' ? phaseWithWait(status.lastJob, t) : null;
  const latestVssWriters = getVssWriters(status?.lastJob?.vssMetadata);
  const showVssStatus = status?.lastJob?.vssMetadata != null;
  const hasVssWarnings = latestVssWriters.some((writer) => normalizeVssState(writer.state) !== 'stable');
  const unprotectedVolumes = getVssStringList(status?.lastJob?.vssMetadata, 'unprotectedVolumes');
  const vssWarnings = getVssStringList(status?.lastJob?.vssMetadata, 'warnings');
  const shadowStorage = getShadowStorage(status?.lastJob?.vssMetadata);
  // The run's diagnostic text. On a job that did NOT fail this is a degradation
  // note, not an error — and it is the only channel a total VSS failure has,
  // since that outcome produces no vssMetadata at all. This tab used to ignore
  // errorLog entirely, so such a run displayed as a clean green backup.
  // #9543: deliberately skipped reparse points are informational — shown on
  // their own muted line, so a run whose only note is the skip is not framed
  // as "completed with warnings" and a failed run's banner keeps its reason.
  // #11026: nor is a historic note that a file list did not fit in the result:
  // the list was not lost.
  const { diagnostic: lastJobDiagnostic, reparseSkipped: lastJobReparseSkipped } =
    splitReparseSkipNotice(stripInlineIndexDropNote(translateSeedLog(lastJob?.errorLog ?? lastJob?.warning, t, lastJob?.autoRefusal)).warning);
  const lastJobFailed = lastJobStatus === 'failed';
  const lastJobInterrupted = isInterruptedBackup(lastJob);
  const lastJobCancelled = lastJobStatus === 'cancelled';
  const lastJobSkipped = isSkippedBackupMessage(lastJobStatus ?? '', lastJobDiagnostic);
  const lastFailureCategory = lastJobFailed ? (lastJob?.failureCategory ?? null) : null;
  const lastFailureCause = lastJobFailed ? (lastJob?.failureCause ?? null) : null;
  // #5396: distinct from the generic "completed with warnings" framing — this
  // run has a concrete, agent-reported count of files that failed to read or
  // upload (still under the `partial` threshold), which the banner should name.
  const lastJobCompletedWithErrors = lastJobStatus === 'completed_with_errors';
  const selectedSnapshot = snapshots.find((snapshot) => snapshot.id === selectedSnapshotId) ?? snapshots[0] ?? null;
  // Prefer the API-reported device zone; fall back to the already-validated
  // zone passed by the parent (never an invalid IANA id). formatDateTime
  // tolerates a bad zone regardless, so a Windows OS zone id won't crash the tab.
  const effectiveZone = status?.timezone ?? timezone;
  // #13805: "offline" only when the agent is not connected. Any other status
  // that is not online (updating, maintenance, ...) still keeps the API from
  // starting a backup, so it disables the button with its own reason.
  const startBlock = deviceStartBlock(deviceStatus);
  // The API refuses a second backup while one is queued or running (409). An
  // older API sends no activeJobs, so fall back to the job list.
  const backupInFlight = status?.activeJobs
    ? hasActiveJobs
    : jobs.some((job) => IN_FLIGHT_STATUSES.includes(job.status));
  // A status that was never read is not "no policy".
  const statusUnknown = status === null && failures.status !== undefined;
  const runBackupDisabledReason = statusUnknown
    ? t('deviceBackupTab.statusUnknownRunBackup')
    : !status?.protected
    ? t('deviceBackupTab.assignABackupPolicyToProtectThisDevice')
    : startBlock === 'offline'
      ? t('deviceBackupTab.deviceIsOfflineBackupsRequireAConnectedAgent')
      : backupInFlight
        ? t('deviceBackupTab.aBackupIsAlreadyQueuedOrRunningForThisDevice')
        : startBlock === 'not_online'
          ? t('deviceBackupTab.backupsStartOnlyWhenOnline')
          : undefined;
  // #13805: the chip reports the newest run that ENDED. lastJob can be the
  // running one. An older API sends no lastFinishedJob; then a finished
  // lastJob, or else the newest finished job in the history, stands in — and
  // finding none there is "unknown", not "none finished" (the list may not
  // have loaded). A skipped scheduled occurrence never ran, so it is not a
  // finished run; the API applies the same shared rule.
  const isFinished = (job: { status: string; errorLog?: string | null } | null | undefined) =>
    !!job && !IN_FLIGHT_STATUSES.includes(job.status) && !isSkippedBackupMessage(job.status, job.errorLog);
  const apiSentLastFinished = status?.lastFinishedJob !== undefined;
  const lastFinishedJob: FinishedBackupJob | null = apiSentLastFinished
    ? (status?.lastFinishedJob ?? null)
    : isFinished(status?.lastJob)
      ? (status?.lastJob ?? null)
      : (jobs.find(isFinished) ?? null);
  const hasLaterBackup = series.some(row => row.laterSeries);
  const statusLabel = (status: BackupJobStatus, job?: LaterPartFields | null) => status === 'checkpointed'
    ? laterPartLabel(job, t) ?? t('seedJobs.checkpointed')
    : t(/* i18n-dynamic */ `recordStatus.${jobStatusConfig[status] ? status : 'pending'}`);
  const lastFinishedCfg = lastFinishedJob
    ? (jobStatusConfig[lastFinishedJob.status] ?? jobStatusConfig.pending)
    : null;
  const noneFinished = (apiSentLastFinished || jobs.length > 0) && (lastJob != null || hasActiveJobs);

  return (
    <div className="space-y-6">
      {/* Above the first-party sections: a technician opening this tab for a
          Cove-protected machine must not scroll past "no backup" to find it. */}
      <ExternalBackupCard
        deviceId={deviceId}
        onPresenceChange={setHasExternalBackup}
        onUnlinked={() => void fetchData()}
      />
      <StateRegion label={t('deviceBackupTab.status')} className="space-y-6">
      {(failures.status || failures.series || actionError) && (
        <div ref={errorBannerRef} className="space-y-6">
          {drawFailedAbove('status', t('deviceBackupTab.statusLoadFailed'))}
          {drawFailedAbove('series', t('deviceBackupTab.seedingLoadFailed'))}
          {actionError && (
            <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive-ink">
              {actionError}
            </div>
          )}
        </div>
      )}
      {actionMessage && (
        <div className="rounded-lg border border-success/40 bg-success/10 p-3 text-sm text-success-ink">
          {actionMessage}
        </div>
      )}
      {actionInfo && (
        <div role="status" data-testid="device-backup-info" className="rounded-lg border border-border bg-muted p-3 text-sm text-foreground">
          {actionInfo}
        </div>
      )}

      {/* Status Header */}
      <div className="rounded-lg border bg-card p-4 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex flex-wrap items-center gap-4">
            {lastFinishedJob && lastFinishedCfg ? (
              <div data-testid="device-backup-last-backup" className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-medium text-muted-foreground">{t('deviceBackupTab.lastBackup')}</span>
                <span
                  data-testid="device-backup-last-status"
                  className={cn(
                    'inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-medium',
                    lastFinishedCfg.className
                  )}
                >
                  <lastFinishedCfg.icon className="h-3.5 w-3.5" />
                  {statusLabel(lastFinishedJob.status, lastFinishedJob)}
                </span>
                {lastFinishedJob.completedAt && (
                  <span data-testid="device-backup-last-backup-ended" className="text-xs text-muted-foreground">
                    {t('deviceBackupTab.lastBackupEnded', { time: formatTime(lastFinishedJob.completedAt, effectiveZone) })}
                  </span>
                )}
              </div>
            ) : statusUnknown ? (
              <div data-testid="device-backup-last-backup" className="flex items-center gap-2 text-xs">
                <span className="font-medium text-muted-foreground">{t('deviceBackupTab.lastBackup')}</span>
                <MissingValue reason="unknown" />
              </div>
            ) : noneFinished ? (
              <div data-testid="device-backup-last-backup" className="flex items-center gap-2">
                <span className="text-xs font-medium text-muted-foreground">{t('deviceBackupTab.lastBackup')}</span>
                <span className="text-xs text-muted-foreground">{t('deviceBackupTab.lastBackupNoneFinished')}</span>
              </div>
            ) : status?.protected && !hasLaterBackup ? (
              <div className="flex items-center gap-2">
                <span className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2.5 py-0.5 text-xs font-medium text-primary-ink">
                  <ShieldCheck className="h-3.5 w-3.5" />
                  {t('deviceBackupTab.policyAssigned')} </span>
                <span className="text-xs text-muted-foreground">{t('deviceBackupTab.awaitingFirstBackupRun')}</span>
              </div>
            ) : null}
            {runningPhase && <span className="text-xs font-medium">{runningPhase}</span>}
            {status?.lastSuccessAt && (
              <div className="flex items-center gap-1 text-xs text-muted-foreground">
                <CheckCircle2 className="h-3.5 w-3.5 text-success" />
                <span>{t('deviceBackupTab.lastSuccess')} {formatTime(status.lastSuccessAt, effectiveZone)}</span>
              </div>
            )}
            {status?.nextScheduledAt && (
              <div className="flex items-center gap-1 text-xs text-muted-foreground">
                <Clock className="h-3.5 w-3.5" />
                <span>{t('deviceBackupTab.next')} {formatTime(status.nextScheduledAt, effectiveZone)}</span>
              </div>
            )}
          </div>
          <div className="flex items-center gap-2">
            {runBackupDisabledReason ? (
              <p className="text-xs text-muted-foreground">{runBackupDisabledReason}</p>
            ) : null}
            <button
              type="button"
              onClick={() => void handleRunBackupNow()}
              disabled={runningBackup || runBackupDisabledReason !== undefined}
              title={runBackupDisabledReason}
              className="inline-flex items-center gap-2 rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              {runningBackup ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
              {runningBackup ? t('deviceBackupTab.starting') : t('deviceBackupTab.runBackupNow')}
            </button>
            <button
              type="button"
              onClick={handleRefresh}
              disabled={refreshing}
              className="inline-flex items-center gap-2 rounded-md border bg-background px-3 py-1.5 text-xs font-medium hover:bg-muted disabled:opacity-60"
            >
              {refreshing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
              {t('deviceBackupTab.refresh')} </button>
          </div>
        </div>
      </div>
      </StateRegion>

      {series.map(row => (
        <SeedSeriesRow
          key={row.id}
          series={row}
          timezone={effectiveZone}
          canExecute={can('devices', 'execute')}
          onRefresh={() => fetchData()}
        />
      ))}

      <DeviceBackupActiveJobs
        jobs={activeJobs}
        onStop={(jobId) => void handleStopJob(jobId)}
        stoppingId={stoppingId}
      />

      {/* Job History */}
      <div className="rounded-lg border bg-card p-5 shadow-xs">
        <h3 className="mb-4 font-semibold">{t('deviceBackupTab.jobHistory')}</h3>
        <StateRegion label={t('deviceBackupTab.jobHistory')} className="space-y-3">
        {recentJobs.length > 0 && drawFailedAbove('jobs', t('deviceBackupTab.jobsLoadFailed'))}
        {recentJobs.length === 0 && failures.jobs ? (
          drawFailed('jobs', t('deviceBackupTab.jobsLoadFailed'))
        ) : recentJobs.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {status?.protected && !hasLaterBackup
              ? t('deviceBackupTab.noJobsYet')
              : t('deviceBackupTab.noJobs')}
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b text-left text-xs text-muted-foreground">
                  <th className="pb-2 pr-4 font-medium">{t('deviceBackupTab.type')}</th>
                  <th className="pb-2 pr-4 font-medium">{t('deviceBackupTab.status')}</th>
                  <th className="pb-2 pr-4 font-medium">{t('deviceBackupTab.started')}</th>
                  <th className="pb-2 pr-4 font-medium">{t('deviceBackupTab.duration')}</th>
                  <th className="pb-2 pr-4 font-medium">{t('deviceBackupTab.size')}</th>
                  <th className="pb-2 font-medium">{t('deviceBackupTab.errors')}</th>
                </tr>
              </thead>
              <tbody>
                {recentJobs.map((job) => {
                  const jStatus = job.status as BackupJobStatus;
                  const cfg = jobStatusConfig[jStatus] ?? jobStatusConfig.pending;
                  const Icon = cfg.icon;
                  const interrupted = isInterruptedBackup(job);
                  const errorCount = job.errorCount ?? 0;
                  const diagnostic = job.errorLog ?? job.warning;
                  const rawJobDiagnostic = splitReparseSkipNotice(
                    stripInlineIndexDropNote(diagnostic ? stripInternalTagPrefix(diagnostic) : null).warning
                  ).diagnostic;
                  const jobSkipped = isSkippedBackupMessage(jStatus, rawJobDiagnostic);
                  const jobDiagnostic = jobSkipped && rawJobDiagnostic
                    ? formatSkipReason(rawJobDiagnostic, (iso) => formatTime(iso, effectiveZone))
                    : translateSeedLog(rawJobDiagnostic, t, job.autoRefusal);
                  // A completed job's text is a degradation note, not an error.
                  const jobDiagnosticSeverity = jobSkipped || interrupted ? 'neutral' : job.warning || jStatus === 'completed' ? 'warning'
                    : jStatus === 'checkpointed' ? 'neutral' : 'error';
                  // #13805: the row names why the run failed — the log's last
                  // line, from the API — not its first characters, which are
                  // usually scan warnings. The whole log stays one click away.
                  const jobFailureSummary = !jobSkipped && job.failureSummary
                    ? translateSeedLog(stripInternalTagPrefix(job.failureSummary), t, job.autoRefusal)
                    : null;
                  const jobRowText = jobFailureSummary ?? jobDiagnostic;
                  const jobDetail = job.errorDetail ?? jobDiagnostic;
                  const jobHasMoreDetail = !!jobDetail && (job.errorDetail || jobFailureSummary != null) && jobDetail.trim() !== jobRowText;
                  const phase = jStatus === 'running' ? phaseWithWait(job, t) : null;
                  const jobChecked = checkPassBytes(job);
                  return (
                    <tr key={job.id} data-job-id={job.id} className="border-b last:border-0">
                      <td className="py-2 pr-4 text-foreground">
                        {t(/* i18n-dynamic */ `backupJobList.trigger.${job.type}`, { defaultValue: job.type })}
                      </td>
                      <td className="py-2 pr-4">
                        <span
                          data-testid="device-backup-job-status"
                          className={cn(
                            'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium',
                            interrupted ? INTERRUPTED_STATUS_CLASS : cfg.className
                          )}
                        >
                          <Icon className="h-3 w-3" />
                          {interrupted ? t('backupJobList.interrupted') : statusLabel(jStatus, job)}
                        </span>
                        {phase && <p className="mt-1 text-xs text-muted-foreground">{phase}</p>}
                      </td>
                      <td className="py-2 pr-4 text-muted-foreground">
                        {formatTime(job.startedAt, effectiveZone)}
                      </td>
                      <td data-testid="backup-job-duration" className="py-2 pr-4 text-muted-foreground">
                        {jStatus === 'running' && !job.completedAt
                          ? <ElapsedDuration startedAt={job.startedAt} />
                          : formatDuration(job.startedAt, job.completedAt)}
                      </td>
                      <td data-testid="backup-job-size" className="py-2 pr-4 text-muted-foreground">
                        {jStatus === 'running' ? (
                          // Never the job total: that is the whole selection's
                          // size. What it has done so far (#13805).
                          jobChecked != null
                            ? t('deviceBackupTab.activeJobs.checked', { done: formatBytes(jobChecked) })
                            : job.transferredSize
                              ? formatBytes(job.transferredSize)
                              : '-'
                        ) : jStatus === 'pending' ? (
                          '-'
                        ) : job.dataAccounting ? (
                          <BackupJobDataSummary accounting={job.dataAccounting} variant="cell" checkpoint={job.status === 'checkpointed'} />
                        ) : (
                          formatBytes(job.totalSize, '-')
                        )}
                      </td>
                      <td className="py-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <BackupFailureCategoryBadge category={job.failureCategory} cause={job.failureCause} skipped={jobSkipped} />
                          {errorCount > 0 ? (
                            <span
                              data-testid="backup-job-error-count"
                              className="inline-flex items-center gap-1 text-destructive"
                            >
                              <AlertTriangle className="h-3.5 w-3.5" />
                              {errorCount}
                            </span>
                          ) : (
                            !job.failureCategory && !jobRowText && !hasUnfinishedNotice(job) && <span className="text-muted-foreground">0</span>
                          )}
                          {jobRowText && (
                            <>
                              {jobDiagnosticSeverity === 'warning' && (
                                <span data-testid="backup-job-warning-label" className="text-xs font-semibold text-warning-ink">
                                  {t('deviceBackupTab.warningLabel')}:
                                </span>
                              )}
                              <span
                                data-testid="backup-job-error-summary"
                                data-severity={jobDiagnosticSeverity}
                                title={jobRowText}
                                className={cn(
                                  'text-xs',
                                  jobDiagnosticSeverity === 'warning' ? 'text-warning-ink' : 'text-muted-foreground',
                                  // The API's reason line (capped at 200 characters
                                  // there) is shown as sent; only legacy raw log
                                  // text is cut to a cell's width.
                                  jobFailureSummary != null && 'max-w-md break-words',
                                )}
                              >
                                {jobFailureSummary ?? truncateErrorSummary(jobRowText)}
                              </span>
                            </>
                          )}
                          {jobHasMoreDetail && (
                            <details data-testid="backup-job-error-details" className="basis-full text-xs text-muted-foreground">
                              <summary className="cursor-pointer select-none hover:text-foreground">
                                {t('deviceBackupTab.fullLog')}
                              </summary>
                              <p className="mt-1 max-w-xl whitespace-pre-line break-words">{jobDetail}</p>
                            </details>
                          )}
                          <UnfinishedBackupNotice job={job} variant="disclosure" className="basis-full" />
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        </StateRegion>
      </div>

      {/* Latest-run diagnostic. Rendered whether or not there is VSS metadata:
          a run whose shadow copy could not be created reports its degradation
          ONLY here, and that is precisely the run that would otherwise look
          clean. Styled by the job's real status — a completed-but-degraded run
          is a warning, not an error (the job list's blanket "error log" framing
          is what made these easy to dismiss). */}
      {lastJobDiagnostic && (
        <div
          className={cn(
            'flex items-start gap-2 rounded-lg border p-4 text-sm',
            lastJobFailed && !lastJobInterrupted
              ? 'border-destructive/40 bg-destructive/10 text-destructive-ink'
              : lastJobCancelled || lastJobInterrupted
                ? 'border-border bg-muted text-foreground'
                : 'border-warning/40 bg-warning/10 text-warning-ink'
          )}
          data-testid="backup-last-job-diagnostic"
        >
          {lastJobCancelled || lastJobInterrupted
            ? <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
            : <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />}
          <div className="min-w-0">
            <p className="font-medium">
              {lastJobInterrupted
                ? t('failureCause.agent_restarted.label')
                : lastJobFailed
                ? lastFailureCategory
                  ? t('deviceBackupTab.lastBackupFailedWithCategory', {
                      category: t(/* i18n-dynamic */ `failureCategory.${lastFailureCategory}.label`),
                    })
                  : t('deviceBackupTab.lastBackupFailed')
                : lastJobCancelled
                  ? (lastJobSkipped ? t('deviceBackupTab.lastBackupSkipped') : t('deviceBackupTab.lastBackupCancelled'))
                  : lastJobStatus === 'checkpointed'
                  ? statusLabel(lastJobStatus, lastJob)
                  : lastJobCompletedWithErrors
                    ? t('deviceBackupTab.lastBackupCompletedWithErrors')
                    : t('deviceBackupTab.lastBackupCompletedWithWarnings')}
            </p>
            <p className="mt-1 whitespace-pre-line break-words opacity-90">
              {lastJobSkipped ? formatSkipReason(lastJobDiagnostic, (iso) => formatTime(iso, effectiveZone)) : lastJobDiagnostic}
            </p>
            {lastJobFailed && <BackupErrorDetail detail={lastJob?.errorDetail ?? status?.lastFailureDetail} />}
            {lastFailureCategory && <BackupFailureCategoryHint category={lastFailureCategory} cause={lastFailureCause} className="mt-2" />}
          </div>
        </div>
      )}
      {/* A running job says it on its own card above. */}
      {lastJob && !IN_FLIGHT_STATUSES.includes(lastJob.status) && <UnfinishedBackupNotice job={lastJob} />}
      {lastJobReparseSkipped && <ReparseSkipNotice summary={lastJobReparseSkipped} />}

      {/* VSS Status */}
      {showVssStatus && (
        <div className="rounded-lg border bg-card p-5 shadow-xs">
          <div className="flex items-center justify-between gap-3">
            <h3 className="font-semibold">{t('deviceBackupTab.vssStatus')} <AlphaBadge /></h3>
            <span className="text-xs text-muted-foreground">{t('deviceBackupTab.latestBackupJob')}</span>
          </div>

          {/* Unprotected volumes outrank the writer states: a writer in a
              non-stable state MAY have degraded the snapshot, but a volume with
              no shadow copy definitely was read live. Show it first and loudest. */}
          {unprotectedVolumes.length > 0 && (
            <div
              className="mt-4 flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive-ink"
              data-testid="backup-vss-unprotected-volumes"
            >
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>
                {t('deviceBackupTab.vssUnprotectedVolumes', { volumes: unprotectedVolumes.join(', ') })}
              </span>
            </div>
          )}

          {hasVssWarnings && (
            <div className="mt-4 flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive-ink">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span>{t('deviceBackupTab.oneOrMoreVssWritersAreNotStable')}</span>
            </div>
          )}

          {vssWarnings.length > 0 && (
            <ul
              className="mt-4 space-y-1 text-sm text-warning-ink"
              data-testid="backup-vss-warnings"
            >
              {vssWarnings.map((warning, index) => (
                <li key={`${warning}-${index}`} className="flex items-start gap-2">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                  <span>{warning}</span>
                </li>
              ))}
            </ul>
          )}

          {shadowStorage.length > 0 && (
            <div className="mt-4 text-sm">
              <p className="text-xs font-medium text-muted-foreground">{t('deviceBackupTab.shadowSpace')}</p>
              <ul className="mt-1 space-y-1" data-testid="backup-vss-shadow-space">
                {shadowStorage.map((space) => {
                  const drive = space.storageVolume && space.storageVolume !== space.volume
                    ? t('deviceBackupTab.shadowSpaceDrive', { drive: space.volume, storage: space.storageVolume })
                    : space.volume;
                  const sizes = { drive, used: formatBytes(space.usedBytes), highest: formatBytes(space.highestUsedBytes) };
                  return (
                    <li key={space.volume} className="break-words">
                      {typeof space.limitBytes === 'number'
                        ? t('deviceBackupTab.shadowSpaceLine', { ...sizes, limit: formatBytes(space.limitBytes) })
                        : t('deviceBackupTab.shadowSpaceLineNoLimit', sizes)}
                    </li>
                  );
                })}
              </ul>
            </div>
          )}

          {latestVssWriters.length > 0 ? (
            <div className="mt-4 overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b text-left text-xs text-muted-foreground">
                    <th className="pb-2 pr-4 font-medium">{t('deviceBackupTab.writer')}</th>
                    <th className="pb-2 font-medium">{t('deviceBackupTab.state')}</th>
                  </tr>
                </thead>
                <tbody>
                  {latestVssWriters.map((writer, index) => {
                    const normalizedState = normalizeVssState(writer.state);
                    const writerState = vssStateConfig[normalizedState] ?? vssStateConfig.unknown;
                    const writerName = writer.writerName ?? writer.name ?? `Writer ${index + 1}`;
                    return (
                      <tr key={`${writerName}-${index}`} className="border-b last:border-0">
                        <td className="py-2 pr-4 text-foreground">{writerName}</td>
                        <td className="py-2">
                          <span
                            className={cn(
                              'inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium',
                              writerState.className
                            )}
                          >
                            {t(/* i18n-dynamic */ `recordStatus.${vssStateConfig[normalizedState] ? normalizedState : 'unknown'}`)}
                          </span>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="mt-4 text-sm text-muted-foreground">{t('deviceBackupTab.noVssWriterDetailsWereReportedForThe')}</p>
          )}
        </div>
      )}

      {/* Vault Status */}
      <DeviceVaultStatus deviceId={deviceId} />

      {/* Snapshots */}
      <StateRegion label={t('deviceBackupTab.restorePoints')} className="space-y-3 empty:!mt-0">
      {snapshots.length === 0 && failures.snapshots && (
        <div className="rounded-lg border bg-card p-5 shadow-xs">
          <h3 className="mb-4 font-semibold">{t('deviceBackupTab.restorePoints')}</h3>
          {drawFailed('snapshots', t('deviceBackupTab.restorePointsLoadFailed'))}
        </div>
      )}
      {snapshots.length > 0 && drawFailedAbove('snapshots', t('deviceBackupTab.restorePointsLoadFailed'))}
      {snapshots.length > 0 && (
        <div className="rounded-lg border bg-card p-5 shadow-xs">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h3 className="font-semibold">{t('deviceBackupTab.restorePoints')}</h3>
              <p className="mt-1 text-sm text-muted-foreground">
                {t('deviceBackupTab.manageSnapshotProtectionForThisDeviceWithoutLeaving')} </p>
            </div>
            <span className="text-xs text-muted-foreground">
              {t('deviceBackupTab.restorePointCount', { count: snapshots.length })}
            </span>
          </div>

          {selectedSnapshot && (
            <div className="mt-4 grid gap-4 rounded-lg border bg-muted/15 p-4 lg:grid-cols-[1.15fr_0.85fr]">
              <div className="space-y-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold text-foreground">
                    {selectedSnapshot.label ?? selectedSnapshot.id}
                  </span>
                  {selectedSnapshot.legalHold && (
                    <span className="rounded-full border border-warning/40 bg-warning/10 px-2 py-0.5 text-xs font-medium text-warning-ink">
                      {t('deviceBackupTab.legalHold')} </span>
                  )}
                  {selectedSnapshot.isImmutable && (
                    <span className="rounded-full border border-primary/40 bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary-ink">
                      {selectedSnapshot.immutabilityEnforcement === 'provider'
                        ? t('deviceBackupTab.protectionWords.provider')
                        : t('deviceBackupTab.protectionWords.application')}
                    </span>
                  )}
                </div>

                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="rounded-md border bg-background p-3 text-sm">
                    <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                      {t('deviceBackupTab.timing')} </div>
                    <div className="mt-2 space-y-1 text-foreground">
                      <div>{t('deviceBackupTab.created')} {formatTime(selectedSnapshot.createdAt, effectiveZone)}</div>
                      {selectedSnapshot.seedProtectedSince
                        ? <ProtectedRestorePoint since={selectedSnapshot.seedProtectedSince} timezone={effectiveZone} />
                        : <div>{t('deviceBackupTab.expires')} {formatTime(selectedSnapshot.expiresAt, effectiveZone)}</div>}
                      <div>{t('deviceBackupTab.immutableUntil')} {formatTime(selectedSnapshot.immutableUntil, effectiveZone)}</div>
                    </div>
                  </div>
                  <div className="rounded-md border bg-background p-3 text-sm">
                    <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                      {t('deviceBackupTab.snapshotDetails')} </div>
                    <div className="mt-2 space-y-1 text-foreground">
                      <div>{t('deviceBackupTab.size2')} {formatBytes(selectedSnapshot.sizeBytes, '-')}</div>
                      <div>{t('deviceBackupTab.files')} {selectedSnapshot.fileCount ?? '-'}</div>
                      <div>{t('deviceBackupTab.protection')} {protectionSummary(selectedSnapshot, t)}</div>
                    </div>
                  </div>
                </div>

                {(selectedSnapshot.legalHoldReason || selectedSnapshot.immutabilityEnforcement || selectedSnapshot.location) && (
                  <div className="rounded-md border bg-background p-3 text-sm">
                    {selectedSnapshot.legalHoldReason && (
                      <div>
                        <span className="font-medium text-foreground">{t('deviceBackupTab.holdReason')}</span>{' '}
                        <span className="text-muted-foreground">{selectedSnapshot.legalHoldReason}</span>
                      </div>
                    )}
                    {selectedSnapshot.legalHoldSource && (
                      <div>
                        <span className="font-medium text-foreground">{t('deviceBackupTab.holdSource')}</span>{' '}
                        <span className="text-muted-foreground">
                          {selectedSnapshot.legalHoldSource === 'policy' ? t('deviceBackupTab.protectionWords.fromPolicy') : t('deviceBackupTab.protectionWords.manually')}
                        </span>
                      </div>
                    )}
                    {selectedSnapshot.immutabilityEnforcement && (
                      <div>
                        <span className="font-medium text-foreground">{t('deviceBackupTab.enforcement')}</span>{' '}
                        <span className="text-muted-foreground">
                          {selectedSnapshot.immutabilityEnforcement === 'provider'
                            ? t('deviceBackupTab.protectionWords.worm')
                            : t('deviceBackupTab.protectionWords.appCleanup')}
                        </span>
                      </div>
                    )}
                    {selectedSnapshot.location && (
                      <div className="break-all">
                        <span className="font-medium text-foreground">{t('deviceBackupTab.location')}</span>{' '}
                        <span className="text-muted-foreground">{selectedSnapshot.location}</span>
                      </div>
                    )}
                  </div>
                )}

                {selectedSnapshot.requestedImmutabilityEnforcement === 'provider' &&
                  selectedSnapshot.immutabilityEnforcement === 'application' && (
                    <div className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm text-warning-ink">
                      {t('deviceBackupTab.providerImmutabilityWasRequestedByPolicyButBreeze')} {selectedSnapshot.immutabilityFallbackReason && (
                        <div className="mt-1 text-xs text-warning-ink">
                          {t('deviceBackupTab.reason')} {selectedSnapshot.immutabilityFallbackReason}
                        </div>
                      )}
                    </div>
                  )}
              </div>

              <div className="space-y-3 rounded-md border bg-background p-4">
                <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
                  <ShieldCheck className="h-4 w-4 text-primary" />
                  {t('deviceBackupTab.protectionControls')} </div>
                <p className="text-xs text-muted-foreground">
                  {t('deviceBackupTab.theseActionsApplyOnlyToTheSelectedRestore')} </p>
                {selectedSnapshot.retentionBlockedReason && showsRetentionBlockedReason(selectedSnapshot) && (
                  <p className="text-xs text-muted-foreground">
                    {t(/* i18n-dynamic */ retentionBlockedMessageKey(selectedSnapshot.retentionBlockedReason))}</p>
                )}
                <div>
                  <label className="text-xs font-medium text-muted-foreground">{t('deviceBackupTab.reason2')}</label>
                  <input
                    value={reason}
                    onChange={(event) => setReason(event.target.value)}
                    placeholder={t('deviceBackupTab.reasonForApplyingOrReleasingProtection')}
                    className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm"
                  />
                </div>
                <div>
                  <label className="text-xs font-medium text-muted-foreground">{t('deviceBackupTab.immutableForDays')}</label>
                  <input
                    type="number"
                    min={1}
                    max={3650}
                    value={immutableDays}
                    onChange={(event) => setImmutableDays(Number(event.target.value) || 30)}
                    className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm"
                  />
                </div>
                <div>
                  <label className="text-xs font-medium text-muted-foreground">{t('deviceBackupTab.immutabilityEnforcement')}</label>
                  <select
                    value={immutabilityMode}
                    onChange={(event) => setImmutabilityMode(event.target.value as 'application' | 'provider')}
                    className="mt-1 h-10 w-full rounded-md border bg-background px-3 text-sm"
                  >
                    <option value="application">{t('deviceBackupTab.applicationLevel')}</option>
                    <option value="provider">{t('deviceBackupTab.providerEnforced')}</option>
                  </select>
                </div>
                <div className="grid gap-2 sm:grid-cols-2">
                  <button
                    type="button"
                    disabled={actionLoading || selectedSnapshot.legalHold}
                    onClick={() => void handleProtectionAction('apply-hold')}
                    className="rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm font-medium text-warning-ink disabled:opacity-50"
                  >
                    {actionLoading ? t('deviceBackupTab.protectionWords.working') : t('deviceBackupTab.protectionWords.applyHold')}
                  </button>
                  <button
                    type="button"
                    disabled={actionLoading || !selectedSnapshot.legalHold}
                    onClick={() => void handleProtectionAction('release-hold')}
                    className="rounded-md border px-3 py-2 text-sm font-medium text-foreground disabled:opacity-50"
                  >
                    {t('deviceBackupTab.releaseLegalHold')} </button>
                  <button
                    type="button"
                    disabled={actionLoading}
                    onClick={() => void handleProtectionAction('apply-immutability')}
                    className="rounded-md border border-primary/40 bg-primary/10 px-3 py-2 text-sm font-medium text-primary-ink disabled:opacity-50"
                  >
                    {selectedSnapshot.isImmutable ? t('deviceBackupTab.protectionWords.extend') : t('deviceBackupTab.protectionWords.apply')}
                  </button>
                  <button
                    type="button"
                    disabled={
                      actionLoading ||
                      !selectedSnapshot.isImmutable ||
                      selectedSnapshot.immutabilityEnforcement === 'provider'
                    }
                    onClick={() => void handleProtectionAction('release-immutability')}
                    className="rounded-md border px-3 py-2 text-sm font-medium text-foreground disabled:opacity-50"
                  >
                    {t('deviceBackupTab.releaseAppImmutability')} </button>
                </div>
                {selectedSnapshot.immutabilityEnforcement === 'provider' && selectedSnapshot.isImmutable && (
                  <p className="text-xs text-muted-foreground">
                    {t('deviceBackupTab.providerEnforcedImmutabilityMustBeReleasedAtThe')} </p>
                )}
              </div>
            </div>
          )}

          <div className="overflow-x-auto">
            <table className="mt-4 w-full text-sm">
              <thead>
                <tr className="border-b text-left text-xs text-muted-foreground">
                  <th className="pb-2 pr-4 font-medium">{t('deviceBackupTab.label')}</th>
                  <th className="pb-2 pr-4 font-medium">{t('deviceBackupTab.created2')}</th>
                  <th className="pb-2 pr-4 font-medium">{t('deviceBackupTab.expires2')}</th>
                  <th className="pb-2 pr-4 font-medium">{t('deviceBackupTab.size')}</th>
                  <th className="pb-2 pr-4 font-medium">{t('deviceBackupTab.integrity')}</th>
                  <th className="pb-2 font-medium">{t('deviceBackupTab.protection2')}</th>
                </tr>
              </thead>
              <tbody>
                {snapshots.map((snap) => (
                  <tr
                    key={snap.id}
                    className={cn(
                      'cursor-pointer border-b last:border-0',
                      selectedSnapshotId === snap.id ? 'bg-primary/5' : undefined
                    )}
                    onClick={() => setSelectedSnapshotId(snap.id)}
                  >
                    <td className="py-2 pr-4 text-foreground">
                      {snap.label ?? snap.id}
                      {isIncomplete(snap) && (
                        <div data-testid="restore-point-incomplete" className="text-xs text-warning-ink">
                          {t('seedRestore.partial')}
                        </div>
                      )}
                    </td>
                    <td className="py-2 pr-4 text-muted-foreground">
                      {formatTime(snap.createdAt, effectiveZone)}
                    </td>
                    <td className="py-2 pr-4 text-muted-foreground">
                      {snap.seedProtectedSince
                        ? <ProtectedRestorePoint since={snap.seedProtectedSince} timezone={effectiveZone} />
                        : formatTime(snap.expiresAt, effectiveZone)}
                    </td>
                    <td className="py-2 pr-4 text-muted-foreground">
                      {formatBytes(snap.sizeBytes, '-')}
                    </td>
                    <td className="py-2 pr-4">
                      <SnapshotIntegrityBadge status={snap.integrityStatus} />
                    </td>
                    <td className="py-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {snap.legalHold && (
                          <span className="inline-flex items-center rounded-full bg-warning/10 px-2 py-0.5 text-xs font-medium text-warning-ink">
                            {t('deviceBackupTab.hold')} </span>
                        )}
                        {snap.isImmutable && (
                          <span className="inline-flex items-center rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary-ink">
                            {snap.immutabilityEnforcement === 'provider' ? t('deviceBackupTab.protectionWords.providerLock') : t('deviceBackupTab.protectionWords.appLock')}
                          </span>
                        )}
                        {!snap.legalHold && !snap.isImmutable && (
                          <span className="text-muted-foreground">{t('deviceBackupTab.standard')}</span>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      </StateRegion>

      {/* Verification & Readiness */}
      <BackupVerificationTab deviceId={deviceId} deviceStatus={deviceStatus} />
    </div>
  );
}
