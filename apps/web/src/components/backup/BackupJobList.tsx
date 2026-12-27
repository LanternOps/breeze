import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Filter,
  Loader2,
  Save,
  Search,
  XCircle
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { fetchWithAuth } from '../../stores/auth';
import { formatNumber } from '@/lib/i18n/format';
import { formatBytes, laterPartLabel, type LaterPartFields } from './backupDashboardHelpers';
import BackupJobDataSummary from './BackupJobDataSummary';
import { useTranslation } from 'react-i18next';
import { i18n } from '@/lib/i18n';
import { asList, hasList } from '@/lib/asList';
import ReparseSkipNotice from './ReparseSkipNotice';
import BackupFailureCategoryBadge from './BackupFailureCategoryBadge';
import { formatSkipReason, isSkippedBackupMessage, stripInternalTagPrefix, truncateErrorSummary } from './backupErrorText';
import type { TFunction } from 'i18next';
import { checkPassBytes, derivePendingPhase, type JobPhaseFields, phaseWithWait, translateSeedLog, estimateRemainingMs, formatEta, nextSpeedSample, stallState, writerWaitRemainingMs } from './backupJobProgress';
import { splitReparseSkipNotice, stripInlineIndexDropNote, type BackupFailureCategory, type BackupFailureCause, type BackupJobDataAccounting } from '@breeze/shared';
import { DeviceCell, ObjectList, type ListColumn } from '../shared/list';
import { Drawer } from '../shared/Drawer';
import { replaceUrl, URL_CHANGE_EVENT } from '../../lib/replaceUrl';
import { parseHashGrammar, writeHashKeys } from '../../lib/hashParams';
import { parseListHash } from '../shared/list/useListHashState';
import { useBackupJobActions } from './backupJobListActions';

// `partial` is a terminal outcome of its own: a restorable snapshot exists, but
// a large share of the scanned data never made it. It is neither a success nor
// a hard failure, so it renders amber — never green, never red.
// `completed_with_errors` (#5396) is also its own outcome: a restorable
// snapshot with SOME file failures, under the `partial` threshold. It renders
// amber too, but is a distinct, more-successful outcome than `partial` and
// must never be laundered into the green `completed` bucket.
type JobStatus = 'checkpointed' | 'completed' | 'running' | 'failed' | 'queued' | 'cancelled' | 'partial' | 'completed_with_errors';

type BackupJobRaw = JobPhaseFields & LaterPartFields & {
  autoRefusal?: string | null;
  /** Absent on an older API during a rolling deploy, like `waitingForDevice`. */
  kind?: string | null;
  waitingForDevice?: boolean;
  seedSeriesId?: string | null;
  id: string;
  type: string;
  deviceId: string;
  configId: string;
  deviceName?: string | null;
  deviceHostname?: string | null;
  configName?: string | null;
  status: string;
  startedAt?: string | null;
  completedAt?: string | null;
  createdAt: string;
  totalSize?: number | null;
  transferredSize?: number | null;
  referencedSize?: number | null;
  referencedFiles?: number | null;
  fileCount?: number | null;
  totalFiles?: number | null;
  lastProgressAt?: string | null;
  lastKeepaliveAt?: string | null;
  writerPhase?: 'waiting_for_previous_writer';
  errorCount?: number | null;
  errorLog?: string | null;
  failureSummary?: string | null;
  warning?: string | null;
  failureCategory?: BackupFailureCategory | null;
  failureCause?: BackupFailureCause | null;
  // Absent on an older API during a rolling deploy.
  dataAccounting?: BackupJobDataAccounting | null;
  // GET /jobs/:id only.
  resumedAt?: string | null;
  policyId?: string | null;
  featureLinkId?: string | null;
  snapshotId?: string | null;
  updatedAt?: string | null;
};

type BackupJob = JobPhaseFields & LaterPartFields & {
  seeding: boolean;
  id: string;
  deviceId?: string | null;
  deviceName: string;
  deviceHostname?: string | null;
  configName: string;
  type: string;
  kind: JobKind | null;
  waitingForDevice?: boolean;
  status: JobStatus;
  startedAt: string | null;
  completedAt: string | null;
  duration: string;
  size: string;
  errorCount: number;
  errorSummary: string;
  // Full cleaned error text for the Errors cell tooltip; errorSummary is cut
  // to 60 characters for the table, so the whole reason has to live here.
  errorDetail: string | null;
  // A scheduled run skipped because the previous one was still running: shown
  // neutral as "Skipped", not as a cancelled or failed run.
  skipped: boolean;
  // How the Errors-cell text reads: a completed job's text is a warning.
  errorSeverity: 'error' | 'warning' | 'neutral';
  failureCategory: BackupFailureCategory | null;
  failureCause: BackupFailureCause | null;
  dataAccounting: BackupJobDataAccounting | null;
  // Live-progress fields (running rows). null when the agent never reported
  // progress (legacy agent) — the UI falls back to an indeterminate bar.
  transferredSize: number | null;
  verifiedSize: number | null;
  verifiedFiles: number | null;
  totalSizeBytes: number | null;
  fileCount: number | null;
  totalFiles: number | null;
  lastProgressAt: string | null;
  lastKeepaliveAt: string | null;
  // #12693: when a run held back by an interrupted earlier run may start.
  writerPhase?: 'waiting_for_previous_writer';
};

type JobKind = 'file' | 'system_image' | 'system_state' | 'mssql' | 'hyperv';
const KINDS: readonly string[] = ['file', 'system_image', 'system_state', 'mssql', 'hyperv'] satisfies JobKind[];
const TRIGGERS: readonly string[] = ['scheduled', 'manual', 'incremental'];

// Poll the jobs list while any job is running so progress/speed stay live.
const POLL_MS = 5000;
// A queued job can wait for hours, so a list with nothing running polls slower.
const QUEUED_POLL_MS = 15_000;
// Statuses a job can no longer leave — used to reconcile optimistic cancels
// against a possibly-stale poll response.
const TERMINAL_STATUSES: readonly JobStatus[] = ['checkpointed', 'completed', 'failed', 'cancelled', 'partial', 'completed_with_errors'];

type BackupJobDetails = BackupJobRaw & {
  deviceName?: string | null;
  configName?: string | null;
};

const statusConfig: Record<JobStatus, { icon: typeof CheckCircle2; className: string }> = {
  checkpointed: { icon: Save, className: 'text-primary-ink bg-primary/10' },
  completed: {
    icon: CheckCircle2,
    className: 'text-success-ink bg-success/10'
  },
  running: {
    icon: Loader2,
    className: 'text-primary-ink bg-primary/10'
  },
  failed: {
    icon: XCircle,
    className: 'text-destructive-ink bg-destructive/10'
  },
  partial: {
    icon: AlertTriangle,
    className: 'text-warning-ink bg-warning/10'
  },
  completed_with_errors: {
    icon: AlertTriangle,
    className: 'text-warning-ink bg-warning/10'
  },
  queued: {
    icon: Clock,
    className: 'text-muted-foreground bg-muted'
  },
  cancelled: {
    icon: XCircle,
    className: 'text-muted-foreground bg-muted'
  }
};

function normalizeStatus(status?: string): JobStatus {
  if (!status) return 'queued';
  const s = status.toLowerCase();
  if (s === 'checkpointed') return 'checkpointed';
  if (s === 'running' || s.includes('progress')) return 'running';
  // `partial` must be tested before the completed/failed substring checks so a
  // future value like "partial_complete" can't be laundered into a clean green.
  if (s === 'partial' || s.includes('partial')) return 'partial';
  // Exact check ahead of the includes('complete') branch below: raw
  // "completed_with_errors" contains "complete" and would otherwise be
  // laundered into a clean green `completed` (#5396).
  if (s === 'completed_with_errors') return 'completed_with_errors';
  if (s === 'completed' || s.includes('success') || s.includes('complete')) return 'completed';
  if (s === 'failed' || s.includes('fail') || s.includes('error')) return 'failed';
  if (s === 'cancelled' || s === 'canceled') return 'cancelled';
  if (s === 'pending' || s.includes('queue')) return 'queued';
  return 'queued';
}


function formatDuration(startedAt?: string | null, completedAt?: string | null): string {
  if (!startedAt) return '--';
  const start = new Date(startedAt).getTime();
  if (Number.isNaN(start)) return '--';

  const end = completedAt ? new Date(completedAt).getTime() : Date.now();
  if (Number.isNaN(end)) return '--';

  const diffMs = Math.max(0, end - start);
  const seconds = Math.floor(diffMs / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  if (minutes < 60) return `${minutes}m ${remainingSeconds}s`;
  const hours = Math.floor(minutes / 60);
  const remainingMinutes = minutes % 60;
  return `${hours}h ${remainingMinutes}m`;
}

function formatTime(iso?: string | null): string {
  return formatDateTime(iso, {
    fallback: '--',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  });
}

// #11026: rows persisted before the server stopped storing it can still carry
// the note that a snapshot's file list did not fit in the result. The list was
// not lost, so it is not a job problem.
function cleanedJobLog(errorLog: string | null | undefined): string | null {
  return stripInlineIndexDropNote(errorLog ? stripInternalTagPrefix(errorLog) : null).warning;
}

function mapJob(raw: BackupJobRaw, t: TFunction<'backup'>): BackupJob {
  // #9543: skipped reparse points are informational, not errors — keep them
  // out of the Errors column so the real failure text is what shows there.
  const status = normalizeStatus(raw.status);
  const rawErrorLog = splitReparseSkipNotice(cleanedJobLog(raw.errorLog ?? raw.warning)).diagnostic;
  const skipped = isSkippedBackupMessage(status, rawErrorLog);
  const cleanedErrorLog = skipped && rawErrorLog ? formatSkipReason(rawErrorLog, formatTime) : translateSeedLog(rawErrorLog, t, raw.autoRefusal);
  return {
    id: raw.id,
    laterSeries: raw.laterSeries,
    partUnused: raw.partUnused,
    seeding: !!raw.seedSeriesId,
    deviceId: raw.deviceId,
    deviceName: raw.deviceName ?? raw.deviceId?.slice(0, 8) ?? '--',
    deviceHostname: raw.deviceHostname,
    configName: raw.configName ?? '--',
    type: raw.type ?? '--',
    kind: KINDS.includes(raw.kind ?? '') ? raw.kind as JobKind : null,
    waitingForDevice: raw.waitingForDevice,
    status,
    startedAt: raw.startedAt ?? null,
    completedAt: raw.completedAt ?? null,
    duration: formatDuration(raw.startedAt, raw.completedAt),
    size: raw.totalSize ? formatBytes(raw.totalSize) : '--',
    bytesProcessed: raw.bytesProcessed,
    transferredSize: raw.transferredSize ?? null,
    verifiedSize: raw.verifiedSize ?? null,
    verifiedFiles: raw.verifiedFiles ?? null,
    totalSizeBytes: raw.totalSize ?? null,
    fileCount: raw.fileCount ?? null,
    totalFiles: raw.totalFiles ?? null,
    lastProgressAt: raw.lastProgressAt ?? null,
    lastKeepaliveAt: raw.lastKeepaliveAt ?? null,
    phase: raw.phase,
    phaseFiles: raw.phaseFiles,
    writerPhase: raw.writerPhase,
    writerWaitUntil: raw.writerWaitUntil ?? null,
    errorCount: raw.errorCount ?? 0,
    errorDetail: cleanedErrorLog,
    skipped,
    errorSeverity: skipped ? 'neutral' : raw.warning || status === 'completed' ? 'warning'
      : status === 'checkpointed' ? 'neutral' : 'error',
    failureCategory: raw.failureCategory ?? null,
    failureCause: raw.failureCause ?? null,
    dataAccounting: raw.dataAccounting ?? null,
    errorSummary: raw.failureCause === 'helper_stopped' && raw.failureSummary
      ? raw.failureSummary
      : cleanedErrorLog
        ? truncateErrorSummary(cleanedErrorLog)
        : raw.errorCount
          ? i18n.t('backup:backupJobList.errorCount', { count: raw.errorCount })
          : '-'
  };
}

/** Another `readAgain` reads the list again. */
export default function BackupJobList({ readAgain }: { readAgain?: number }) {
  const { t } = useTranslation('backup');
  // Labels live here rather than on the module-scope `statusConfig` so they
  // resolve against the active locale on every render instead of freezing
  // whatever language happened to be loaded at import time.
  const statusLabels: Record<JobStatus, string> = {
    checkpointed: t('seedJobs.checkpointed'),
    completed: t('backupJobList.completed'),
    running: t('backupJobList.running'),
    failed: t('backupJobList.failed'),
    partial: t('backupJobList.partial'),
    completed_with_errors: t('backupJobList.completedWithErrors'),
    queued: t('backupJobList.queued'),
    cancelled: t('backupJobList.cancelled')
  };
  const [jobs, setJobs] = useState<BackupJob[]>([]);
  const [loading, setLoading] = useState(true);
  const [denied, setDenied] = useState(false);
  const [error, setError] = useState<string>();
  const [loadingDetailsId, setLoadingDetailsId] = useState<string | null>(null);
  const [jobDetails, setJobDetails] = useState<Record<string, BackupJobDetails>>({});
  // Transfer speed (bytes/sec) per running job, derived from consecutive poll
  // samples. Samples persist across renders in a ref; the derived speed lives in
  // state so the row re-renders when it changes.
  const [speeds, setSpeeds] = useState<Record<string, number>>({});
  const speedSamplesRef = useRef<Map<string, { bytes: number; at: number }>>(new Map());
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // Jobs the user just cancelled (id -> timestamp). A poll GET already in flight
  // when the cancel POST lands would otherwise revert the row to running; we keep
  // the local terminal status until the server confirms a terminal status too.
  // Entries expire after ~2 poll intervals as a safety net.
  const recentlyCancelledRef = useRef<Map<string, number>>(new Map());

  const view = useJobsHashView();
  // The job that the link named when the list was asked for last, and once that list was here.
  const askedForRef = useRef<string | null>(null);
  const [lookedFor, setLookedFor] = useState<string | null>(null);

  const fetchJobs = useCallback(async () => {
    const linked = readJobsHashView().job;
    askedForRef.current = linked;
    try {
      setLoading(true);
      setError(undefined);
      const response = await fetchWithAuth('/backup/jobs');
      setDenied(response.status === 403);
      if (!response.ok) {
        throw new Error('Failed to fetch backup jobs');
      }
      const payload = await response.json();
      if (!hasList(payload)) throw new Error('Failed to fetch backup jobs');
      const data = asList(payload);
      const now = Date.now();

      // Reconcile against recently-cancelled jobs before anything else so a stale
      // poll can't resurrect a job the user just stopped, and expire old entries.
      const cancelled = recentlyCancelledRef.current;
      for (const [id, at] of cancelled) {
        if (now - at > POLL_MS * 2) cancelled.delete(id);
      }
      const nextJobs = (Array.isArray(data) ? data : []).map(raw => mapJob(raw, t)).map((job) => {
        if (!cancelled.has(job.id)) return job;
        if (TERMINAL_STATUSES.includes(job.status)) {
          // Server agrees the job has ended — accept its truth and stop overriding.
          cancelled.delete(job.id);
          return job;
        }
        return { ...job, status: 'cancelled' as JobStatus };
      });

      // Derive transfer speed from the delta since the previous sample. The
      // running-average fallback fires ONLY when there is no prior sample; once a
      // sample exists, a zero/negative delta (a stalled job) yields no speed at
      // all rather than a misleading average. A fresh nextSpeeds map each refresh
      // means a stalled job's previously shown speed is cleared automatically.
      const nextSpeeds: Record<string, number> = {};
      const samples = speedSamplesRef.current;
      const seen = new Set<string>();
      for (const job of nextJobs) {
        if (job.status !== 'running') continue;
        const { bps, sample } = nextSpeedSample(samples.get(job.id), job, now);
        if (!sample) continue;
        seen.add(job.id);
        if (bps != null) nextSpeeds[job.id] = bps;
        samples.set(job.id, sample);
      }
      // Drop samples for jobs no longer running so the map can't grow unbounded.
      for (const id of samples.keys()) {
        if (!seen.has(id)) samples.delete(id);
      }

      setSpeeds(nextSpeeds);
      setJobs(nextJobs);
      if (linked) setLookedFor(linked);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'An error occurred');
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    fetchJobs();
  }, [fetchJobs, readAgain]);

  // Poll while any job is running or queued: progress and speed keep updating,
  // and a queued job that starts shows it without a reload.
  const pollMs = useMemo(
    () => (jobs.some((job) => job.status === 'running') ? POLL_MS : jobs.some((job) => job.status === 'queued') ? QUEUED_POLL_MS : null),
    [jobs],
  );
  useEffect(() => {
    if (pollMs !== null && !pollRef.current) {
      pollRef.current = setInterval(() => {
        void fetchJobs();
      }, pollMs);
    } else if (pollMs === null && pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
    return () => {
      if (pollRef.current) {
        clearInterval(pollRef.current);
        pollRef.current = null;
      }
    };
  }, [pollMs, fetchJobs]);


  const onBeginStop = useCallback((jobId: string) => {
    // Mark as recently-cancelled up front so even a poll GET that was already in
    // flight when the stop resolves gets reconciled to the terminal status.
    recentlyCancelledRef.current.set(jobId, Date.now());
  }, []);

  const onStopped = useCallback((ids: string[]) => {
    const now = Date.now();
    for (const id of ids) recentlyCancelledRef.current.set(id, now);
    const stopped = new Set(ids);
    setJobs((prev) => prev.map((job) => (stopped.has(job.id) ? { ...job, status: 'cancelled' as JobStatus } : job)));
  }, []);

  const onStopFailed = useCallback((jobId: string) => {
    // The stop failed: stop overriding the server's view of this job.
    recentlyCancelledRef.current.delete(jobId);
  }, []);

  const openDetails = useCallback(async (jobId: string) => {
    writeOwnHashKeys({ job: [jobId] });
    if (jobDetails[jobId]) return;
    try {
      setLoadingDetailsId(jobId);
      setError(undefined);
      const response = await fetchWithAuth(`/backup/jobs/${jobId}`);
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        throw new Error(body?.error ?? 'Failed to fetch backup job details');
      }

      const payload = await response.json();
      setJobDetails((prev) => ({
        ...prev,
        [jobId]: payload,
      }));
    } catch (err) {
      writeOwnHashKeys({ job: null });
      setError(err instanceof Error ? err.message : 'Failed to fetch backup job details');
    } finally {
      setLoadingDetailsId((current) => (current === jobId ? null : current));
    }
  }, [jobDetails]);

  // A job linked from the hash loads its details when the page opens.
  useEffect(() => {
    if (view.job && !jobDetails[view.job] && loadingDetailsId !== view.job && jobs.some((j) => j.id === view.job)) {
      void openDetails(view.job);
    }
  }, [view.job, jobs, jobDetails, loadingDetailsId, openDetails]);

  const [bulkStops, setBulkStops] = useState(0);
  // The link can name a job that is newer than the list on screen: read once more before it is called missing.
  const linkedJobMissing = view.job !== null && !jobs.some((j) => j.id === view.job);
  const linkedJobNotFound = linkedJobMissing && lookedFor === view.job;
  useEffect(() => {
    if (linkedJobMissing && askedForRef.current !== view.job) void fetchJobs();
  }, [linkedJobMissing, view.job, fetchJobs]);

  const { actions, element: actionsElement } = useBackupJobActions({
    rows: jobs,
    onBulkStopped: () => setBulkStops((n) => n + 1),
    onStopped,
    onStopFailed,
    onBeginStop,
    onViewDetails: (jobId) => void openDetails(jobId),
  });

  const availableConfigs = useMemo(() => {
    const unique = new Set(jobs.map((job) => job.configName).filter((c) => c && c !== '--'));
    // A linked config with no jobs now still shows as the active choice.
    if (view.config) unique.add(view.config);
    return Array.from(unique);
  }, [jobs, view.config]);

  const filteredJobs = useMemo(() => {
    const normalizedQuery = view.search.trim().toLowerCase();
    return jobs.filter((job) => {
      const matchesQuery = normalizedQuery
        ? job.deviceName.toLowerCase().includes(normalizedQuery) ||
          (job.deviceHostname ?? '').toLowerCase().includes(normalizedQuery) ||
          job.configName.toLowerCase().includes(normalizedQuery)
        : true;
      const matchesStatus = view.cls ? job.status === view.cls : true;
      const matchesConfig = view.config ? job.configName === view.config : true;
      return matchesQuery && matchesStatus && matchesConfig;
    });
  }, [jobs, view.cls, view.config, view.search]);

  // What a row shows live: progress, speed, ETA, stall and writer-wait notes.
  const liveOf = (job: BackupJob) => {
    const isRunning = job.status === 'running';
    // Nothing is processed yet while the run checks earlier uploads.
    const checkingUploads = checkPassBytes(job) != null;
    // Percent only when totals are known; otherwise indeterminate.
    const hasTotal = isRunning && !checkingUploads && job.phaseFiles == null && !job.seeding && (job.totalSizeBytes ?? 0) > 0;
    const percent = hasTotal
      ? Math.min(100, ((job.bytesProcessed ?? job.transferredSize ?? 0) / (job.totalSizeBytes as number)) * 100)
      : null;
    const speedBps = isRunning ? speeds[job.id] : undefined;
    const showFiles = isRunning && !checkingUploads && job.fileCount != null && job.totalFiles != null;
    const { stalled: isStalled, minutes: stalledMinutes } = stallState(job, Date.now());
    const etaMs = isRunning && !job.seeding && !isStalled
      ? estimateRemainingMs({ bytesProcessed: job.bytesProcessed, transferredSize: job.transferredSize, totalSize: job.totalSizeBytes }, speedBps)
      : null;
    // Details are cached. Keep the expanded phase in sync with the polled row.
    const phase = isRunning ? phaseWithWait({ ...job, phase: job.phase ?? job.writerPhase }, t) : null;
    const writerWaiting = job.phase === 'waiting_for_previous_writer' || !!job.writerPhase;
    const writerWaitMs = writerWaitRemainingMs(job);
    const waitLabel = writerWaiting ? phase : writerWaitMs != null
      ? `${t('backupJobList.writerWaitLabel')} · ${t('backupJobList.writerWaitRemaining', { value: formatEta(writerWaitMs) })}`
      : null;
    return { isRunning, percent, speedBps, showFiles, isStalled, stalledMinutes, etaMs, phase, waitLabel };
  };

  const kindLabel = (job: BackupJob) => (job.kind ? t(/* i18n-dynamic */ `backupJobList.kind.${job.kind}`) : null);

  const columns: ListColumn<BackupJob>[] = [
    {
      id: 'device',
      label: t('backupJobList.device'),
      sortKey: 'device',
      exportValue: (job) => job.deviceName,
      locked: true,
      card: 'title',
      cell: (job) => (job.deviceId
        ? <DeviceCell device={{ id: job.deviceId, name: job.deviceName, hostname: job.deviceHostname }} showOrg={false} />
        : job.deviceName),
    },
    {
      id: 'config',
      label: t('backupJobList.config'),
      sortKey: 'config',
      exportValue: (job) => job.configName,
      card: 'subtitle',
      cell: (job) => <span className="text-muted-foreground">{job.configName}</span>,
    },
    {
      id: 'type',
      label: t('backupJobList.type'),
      sortKey: 'type',
      exportValue: (job) => kindLabel(job) ?? job.type,
      card: 'field',
      cell: (job) => {
        const kind = kindLabel(job);
        const trigger = TRIGGERS.includes(job.type) ? t(/* i18n-dynamic */ `backupJobList.trigger.${job.type}`) : job.type;
        return (
          <div>
            {kind && <p data-testid="backup-job-kind">{kind}</p>}
            <p className={cn('text-muted-foreground', kind && 'text-xs')}>{trigger}</p>
          </div>
        );
      },
    },
    {
      id: 'status',
      label: t('backupJobList.status'),
      sortKey: 'status',
      exportValue: (job) => job.status,
      card: 'field',
      cell: (job) => {
        const status = statusConfig[job.status] ?? statusConfig.queued;
        const statusLabel = (job.status === 'checkpointed' && laterPartLabel(job, t))
          || (statusLabels[job.status] ?? statusLabels.queued);
        const StatusIcon = status.icon;
        const { isStalled, stalledMinutes, waitLabel } = liveOf(job);
        return (
          <div className="flex flex-wrap items-center gap-1.5">
            <span
              className={cn('inline-flex items-center gap-1 rounded-full px-2 py-1 text-xs font-medium', status.className)}
            >
              <StatusIcon className={cn('h-3.5 w-3.5', job.status === 'running' && 'animate-spin')} />
              {job.status === 'checkpointed' ? <span data-testid="backup-job-checkpointed">{statusLabel}</span> : statusLabel}
            </span>
            {job.errorCount > 0 && (
              // Issue #3000: the failed-file count was only visible
              // after expanding the row, so a run that lost most of
              // its files read as a clean job in the list.
              <span
                data-testid="backup-job-failed-count"
                title={t('backupJobList.failedFilesTooltip')}
                className="inline-flex items-center gap-1 rounded-full border border-warning/30 bg-warning/10 px-2 py-1 text-xs font-medium text-warning-ink"
              >
                <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
                {t('backupJobList.failedCount', { count: job.errorCount })}
              </span>
            )}
            {job.status === 'queued' && (
              <span data-testid="backup-job-queued-wait" className="text-xs text-muted-foreground">
                {t(/* i18n-dynamic */ `deviceBackupTab.activePhase.${derivePendingPhase(job)}`)}
              </span>
            )}
            {waitLabel && (
              <span
                data-testid="backup-job-writer-wait"
                title={t('backupJobList.writerWaitExplain')}
                className="inline-flex items-center gap-1 rounded-full border border-primary/30 bg-primary/10 px-2 py-1 text-xs font-medium text-primary-ink"
              >
                <Clock className="h-3.5 w-3.5" aria-hidden="true" />
                {waitLabel}
              </span>
            )}
            {isStalled && (
              <span
                data-testid="backup-job-stalled"
                title={t('backupJobList.stalledTooltip', { minutes: stalledMinutes })}
                className="inline-flex items-center gap-1 rounded-full border border-warning/30 bg-warning/10 px-2 py-1 text-xs font-medium text-warning-ink"
              >
                <AlertTriangle className="h-3.5 w-3.5" />
                {t('backupJobList.stalled')}
              </span>
            )}
          </div>
        );
      },
    },
    {
      id: 'started',
      label: t('backupJobList.started'),
      sortKey: 'started',
      exportValue: (job) => job.startedAt,
      card: 'field',
      cell: (job) => <span className="text-muted-foreground">{formatTime(job.startedAt)}</span>,
    },
    {
      id: 'duration',
      label: t('backupJobList.duration'),
      exportValue: (job) => job.duration,
      card: 'field',
      cell: (job) => <span className="text-muted-foreground">{job.duration}</span>,
    },
    {
      id: 'size',
      label: t('backupJobList.size'),
      exportValue: (job) => job.size,
      card: 'field',
      cell: (job) => {
        const { isRunning, percent, speedBps, showFiles, etaMs, phase, waitLabel } = liveOf(job);
        if (isRunning) {
          return (
            <div className="min-w-[140px] space-y-1 text-muted-foreground">
              <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                <div
                  className={cn('h-full rounded-full bg-primary', percent == null && 'w-1/3 animate-pulse')}
                  style={percent == null ? undefined : { width: `${percent}%` }}
                />
              </div>
              <div className="flex flex-wrap gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                {phase && !waitLabel && <span>{phase}</span>}
                {job.seeding && !phase && !waitLabel && (
                  <span data-testid="backup-job-uploading">{t('seedJobs.uploading')}</span>
                )}
                {percent != null && <span>{`${formatNumber(percent, { maximumFractionDigits: 0 })}%`}</span>}
                {showFiles && (
                  <span>{t('backupJobList.filesProgress', { done: job.fileCount, total: job.totalFiles })}</span>
                )}
                {speedBps != null && <span>{t('backupJobList.speedValue', { value: formatBytes(speedBps) })}</span>}
                {etaMs != null && (
                  <span data-testid="backup-job-eta">{t('backupJobList.etaValue', { value: formatEta(etaMs) })}</span>
                )}
              </div>
            </div>
          );
        }
        if (job.dataAccounting && job.status !== 'queued') {
          return <BackupJobDataSummary accounting={job.dataAccounting} variant="cell" checkpoint={job.status === 'checkpointed'} />;
        }
        return <span className="text-muted-foreground">{job.size}</span>;
      },
    },
    {
      id: 'errors',
      label: t('backupJobList.errors'),
      exportValue: (job) => (job.errorSummary === '-' ? null : job.errorSummary),
      card: 'field',
      cell: (job) =>
        job.failureCategory || job.errorSummary !== '-' ? (
          <div className="flex flex-wrap items-center gap-1.5">
            <BackupFailureCategoryBadge category={job.failureCategory} cause={job.failureCause} skipped={job.skipped} />
            {job.errorSummary !== '-' && (
              <span
                data-testid="backup-job-error-summary"
                data-severity={job.errorSeverity}
                title={job.errorDetail ?? job.errorSummary}
                className={cn(
                  'inline-flex items-center gap-1 text-xs font-medium',
                  job.errorSeverity === 'error' && 'text-destructive',
                  job.errorSeverity === 'warning' && 'text-warning-ink',
                  job.errorSeverity === 'neutral' && 'text-muted-foreground'
                )}
              >
                <AlertTriangle className="h-3.5 w-3.5" />
                {job.errorSeverity === 'warning' && (
                  <span data-testid="backup-job-warning-label" className="font-semibold">
                    {t('backupJobList.warningLabel')}:
                  </span>
                )}
                {job.errorSummary}
              </span>
            )}
          </div>
        ) : (
          <span className="text-xs text-muted-foreground">-</span>
        ),
    },
  ];

  const openJob = view.job ? jobs.find((j) => j.id === view.job) ?? null : null;
  const details = openJob ? jobDetails[openJob.id] : undefined;

  return (
    <div className="space-y-5">
      <div>
        <h2 className="text-xl font-semibold text-foreground">{t('backupJobList.backupJobs')}</h2>
        <p className="text-sm text-muted-foreground">{t('backupJobList.trackJobExecutionStatusAndTroubleshootErrors')}</p>
      </div>

      {error && jobs.length > 0 && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive-ink">
          {error}
        </div>
      )}

      {linkedJobNotFound && (
        <div
          role="status"
          data-testid="backup-linked-job-not-found"
          className="flex items-start justify-between gap-3 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-foreground"
        >
          <span>{t('backupJobList.linkedJobNotFound')}</span>
          <button
            type="button"
            onClick={() => writeOwnHashKeys({ job: null })}
            className="shrink-0 font-medium text-primary hover:text-primary/80"
          >
            {t('common:actions.close')}
          </button>
        </div>
      )}

      <ObjectList<BackupJob, unknown>
        listId="backup-jobs"
        label={t('backupJobList.backupJobs')}
        columns={columns}
        defaultColumns={['device', 'config', 'type', 'status', 'started', 'duration', 'size', 'errors']}
        // `GET /backup/jobs` has no paging, so every job is held here and the
        // list sorts and pages them in the browser. The page filters them.
        source={{
          kind: 'static',
          rows: filteredJobs,
          // A poll refresh must not blank or dim the rows already drawn.
          loading: loading && jobs.length === 0,
          error: denied ? { kind: 'forbidden', message: '' } : error && jobs.length === 0 ? { kind: 'network', message: error } : null,
          onRetry: () => void fetchJobs(),
        }}
        getRowId={(job) => job.id}
        getRowLabel={(job) => job.deviceName}
        actions={actions}
        bulkEmptyHint={t('backupJobList.notStoppable')}
        narrowKey={JSON.stringify([view.config])}
        selectionKey={String(bulkStops)}
        toolbar={(api) => (
          <div className="grid w-full gap-3 md:grid-cols-3">
            <div className="flex items-center gap-2 rounded-md border bg-background px-3 py-2 text-sm">
              <Search className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
              <label htmlFor="job-search" className="sr-only">{t('backupJobList.searchDevice')}</label>
              <input
                id="job-search"
                data-testid="backup-job-search"
                className="w-full bg-transparent text-sm outline-hidden"
                placeholder={t('backupJobList.searchDevice2')}
                value={api.search}
                onChange={(event) => api.setSearch(event.target.value)}
              />
            </div>
            <div className="flex items-center gap-2 rounded-md border bg-background px-3 py-2 text-sm">
              <Filter className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
              <label htmlFor="job-status-filter" className="sr-only">{t('backupJobList.filterByStatus')}</label>
              <select
                id="job-status-filter"
                data-testid="backup-job-status-filter"
                className="w-full appearance-none bg-transparent text-sm outline-hidden"
                value={api.cls ?? 'all'}
                onChange={(event) => api.setClass(event.target.value === 'all' ? null : event.target.value)}
              >
                <option value="all">{t('backupJobList.allStatus')}</option>
                <option value="running">{t('backupJobList.running')}</option>
                <option value="failed">{t('backupJobList.failed')}</option>
                <option value="checkpointed" data-testid="backup-job-filter-checkpointed">{t('seedJobs.checkpointed')}</option>
                <option value="completed">{t('backupJobList.completed')}</option>
                <option value="completed_with_errors">{t('backupJobList.completedWithErrors')}</option>
                <option value="partial">{t('backupJobList.partial')}</option>
                <option value="queued">{t('backupJobList.queued')}</option>
                <option value="cancelled">{t('backupJobList.cancelled')}</option>
              </select>
            </div>
            <div className="rounded-md border bg-background px-3 py-2 text-sm">
              <label htmlFor="job-config-filter" className="sr-only">{t('backupJobList.filterByConfig')}</label>
              <select
                id="job-config-filter"
                data-testid="backup-job-config-filter"
                className="w-full appearance-none bg-transparent text-sm outline-hidden"
                value={view.config || 'all'}
                onChange={(event) => writeOwnHashKeys({ config: event.target.value === 'all' ? null : [event.target.value], page: null })}
              >
                <option value="all">{t('backupJobList.allConfigs')}</option>
                {availableConfigs.map((config) => (
                  <option key={config} value={config}>
                    {config}
                  </option>
                ))}
              </select>
            </div>
          </div>
        )}
        states={{
          empty: (
            <p className="py-8 text-center text-sm text-muted-foreground">{t('backupJobList.noBackupJobsMatchYourFilters')}</p>
          ),
        }}
        testId="backup-jobs"
      />
      {actionsElement}

      <Drawer
        open={!!openJob}
        onClose={() => writeOwnHashKeys({ job: null })}
        title={openJob ? t('backupJobList.jobDetailsTitle', { device: openJob.deviceName }) : ''}
        width="max-w-2xl"
        dataTestId="backup-job-details"
      >
        <div className="flex-1 overflow-y-auto px-5 py-4">
          {openJob && loadingDetailsId === openJob.id && !details && (
            <div className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              {t('backupJobList.loadingBackupJobs')}
            </div>
          )}
          {openJob && details && (() => {
            const job = openJob;
            const { isRunning, phase, waitLabel } = liveOf(job);
            const detailNotes = splitReparseSkipNotice(translateSeedLog(cleanedJobLog(details.errorLog ?? details.warning), t, details.autoRefusal));
            const detailSkipped = isSkippedBackupMessage(job.status, detailNotes.diagnostic);
            const detailText = detailSkipped && detailNotes.diagnostic
              ? formatSkipReason(detailNotes.diagnostic, formatTime)
              : detailNotes.diagnostic;
            return (
              <div className="text-sm">
                <div className="grid gap-3 md:grid-cols-2">
                  <div>
                    <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{t('backupJobList.created')}</p>
                    <p className="mt-1 text-foreground">{formatTime(details.createdAt)}</p>
                  </div>
                  <div>
                    <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{t('backupJobList.updated')}</p>
                    <p className="mt-1 text-foreground">{formatTime(details.updatedAt)}</p>
                  </div>
                  <div>
                    <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{t('backupJobList.files')}</p>
                    <p className="mt-1 text-foreground">{details.fileCount ?? 0}</p>
                  </div>
                  <div>
                    <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{t('backupJobList.snapshotId')}</p>
                    <p className="mt-1 break-all text-foreground">{details.snapshotId ?? '--'}</p>
                  </div>
                  <div>
                    <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{t('backupJobList.policyId')}</p>
                    <p className="mt-1 break-all text-foreground">{details.policyId ?? '--'}</p>
                  </div>
                  <div>
                    <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{t('backupJobList.featureLinkId')}</p>
                    <p className="mt-1 break-all text-foreground">{details.featureLinkId ?? '--'}</p>
                  </div>
                </div>
                {phase && !waitLabel && <p className="mt-4 text-sm text-muted-foreground">{phase}</p>}
                {waitLabel && (
                  <p data-testid="backup-job-writer-wait-detail" className="mt-4 text-sm text-muted-foreground">
                    <span className="font-medium text-foreground">{waitLabel}.</span>{' '}
                    {t('backupJobList.writerWaitExplain')}
                  </p>
                )}
                {details.dataAccounting && (
                  <BackupJobDataSummary
                    accounting={details.dataAccounting}
                    variant="detail"
                    resumedAt={details.resumedAt}
                    inFlight={isRunning || job.status === 'queued' || job.status === 'checkpointed'}
                  />
                )}
                {detailNotes.reparseSkipped && (
                  <ReparseSkipNotice summary={detailNotes.reparseSkipped} className="mt-4" />
                )}
                {(job.status === 'partial' || job.status === 'completed_with_errors') &&
                (job.errorCount > 0 || detailNotes.diagnostic) ? (
                  // #5396: the failed-file information used to be
                  // indistinguishable from a generic "Error Log" label,
                  // which buried the one piece of data that actually
                  // matters for a restorable-but-degraded run.
                  <div
                    data-testid="backup-job-files-not-backed-up"
                    className="mt-4 rounded-md border border-warning/40 bg-warning/10 p-3"
                  >
                    <p className="flex items-center gap-1 text-xs font-semibold uppercase tracking-wide text-warning-ink">
                      <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
                      {t('backupJobList.filesNotBackedUp', { count: job.errorCount })}
                    </p>
                    {job.failureCategory && (
                      <div className="mt-2">
                        <BackupFailureCategoryBadge category={job.failureCategory} cause={job.failureCause} showHint />
                      </div>
                    )}
                    <pre className="mt-2 whitespace-pre-wrap break-words text-xs text-foreground">
                      {detailNotes.diagnostic ?? 'No error log recorded.'}
                    </pre>
                  </div>
                ) : (
                  <div className="mt-4">
                    <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                      {detailSkipped
                        ? t('failureCategory.skipped.label')
                        : job.errorSeverity === 'warning' && detailText
                          ? t('backupJobList.warningLabel')
                          : t('backupJobList.errorLog')}
                    </p>
                    {job.failureCategory && (
                      <div className="mt-1">
                        <BackupFailureCategoryBadge category={job.failureCategory} cause={job.failureCause} skipped={detailSkipped} showHint />
                      </div>
                    )}
                    <pre
                      className={cn(
                        'mt-1 whitespace-pre-wrap break-words rounded-md border bg-background px-3 py-2 text-xs',
                        job.errorSeverity === 'warning' && detailText ? 'border-warning/40 text-warning-ink' : 'text-foreground'
                      )}
                    >
                      {detailText ?? 'No error log recorded.'}
                    </pre>
                  </div>
                )}
              </div>
            );
          })()}
        </div>
      </Drawer>
    </div>
  );
}

interface JobsHashView {
  search: string;
  cls: string | null;
  config: string;
  job: string | null;
}

const EMPTY_VIEW: JobsHashView = { search: '', cls: null, config: '', job: null };

function readJobsHashView(): JobsHashView {
  const hash = window.location.hash;
  const list = parseListHash(hash);
  const { params } = parseHashGrammar(hash, []);
  return {
    search: list.search,
    cls: list.cls,
    config: params['config']?.join(',') ?? '',
    job: params['job']?.[0] ?? null,
  };
}

/**
 * The page's own reading of the list's URL state (search and status are the
 * list's keys; `config` and the open `job` are this page's). `replaceUrl`
 * announces its rewrites with URL_CHANGE_EVENT, not `hashchange`.
 */
function useJobsHashView(): JobsHashView {
  const [view, setView] = useState<JobsHashView>(EMPTY_VIEW);
  useEffect(() => {
    const apply = () => {
      const next = readJobsHashView();
      setView((prev) =>
        prev.search === next.search && prev.cls === next.cls && prev.config === next.config && prev.job === next.job
          ? prev
          : next,
      );
    };
    apply();
    window.addEventListener('hashchange', apply);
    window.addEventListener(URL_CHANGE_EVENT, apply);
    return () => {
      window.removeEventListener('hashchange', apply);
      window.removeEventListener(URL_CHANGE_EVENT, apply);
    };
  }, []);
  return view;
}

/** Rewrites only this page's own hash keys (null removes one); the list's keys stay. */
function writeOwnHashKeys(owned: Record<string, string[] | null>): void {
  replaceUrl(`${window.location.pathname}${window.location.search}${writeHashKeys(window.location.hash, owned, [])}`);
}
