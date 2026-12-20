import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronRight,
  Clock,
  Filter,
  Loader2,
  PauseCircle,
  Save,
  Search,
  XCircle
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { fetchWithAuth } from '../../stores/auth';
import { runAction, handleActionError } from '../../lib/runAction';
import { showToast } from '../shared/Toast';
import { navigateTo } from '@/lib/navigation';
import { loginPathWithNext } from '../../lib/authScope';
import { formatNumber } from '@/lib/i18n/format';
import { formatBytes } from './backupDashboardHelpers';
import BackupJobDataSummary from './BackupJobDataSummary';
import { useTranslation } from 'react-i18next';
import { i18n } from '@/lib/i18n';
import { asList } from '@/lib/asList';
import ReparseSkipNotice from './ReparseSkipNotice';
import BackupFailureCategoryBadge from './BackupFailureCategoryBadge';
import { formatSkipReason, isSkippedBackupMessage, stripInternalTagPrefix, truncateErrorSummary } from './backupErrorText';
import type { TFunction } from 'i18next';
import { type JobPhaseFields, phaseWithWait, translateSeedLog, estimateRemainingMs, formatEta, nextSpeedSample, stallState, writerWaitRemainingMs } from './backupJobProgress';
import { splitReparseSkipNotice, stripInlineIndexDropNote, type BackupFailureCategory, type BackupFailureCause, type BackupJobDataAccounting } from '@breeze/shared';
import { DeviceCell } from '../shared/list';

const UNAUTHORIZED = () => void navigateTo(loginPathWithNext(), { replace: true });

// `partial` is a terminal outcome of its own: a restorable snapshot exists, but
// a large share of the scanned data never made it. It is neither a success nor
// a hard failure, so it renders amber — never green, never red.
// `completed_with_errors` (#5396) is also its own outcome: a restorable
// snapshot with SOME file failures, under the `partial` threshold. It renders
// amber too, but is a distinct, more-successful outcome than `partial` and
// must never be laundered into the green `completed` bucket.
type JobStatus = 'checkpointed' | 'completed' | 'running' | 'failed' | 'queued' | 'cancelled' | 'partial' | 'completed_with_errors';

type BackupJobRaw = JobPhaseFields & {
  seedSeriesId?: string | null;
  id: string;
  type: string;
  deviceId: string;
  configId: string;
  deviceName?: string | null;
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

type BackupJob = JobPhaseFields & {
  seeding: boolean;
  id: string;
  deviceId?: string | null;
  deviceName: string;
  configName: string;
  type: string;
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
  totalSizeBytes: number | null;
  fileCount: number | null;
  totalFiles: number | null;
  lastProgressAt: string | null;
  lastKeepaliveAt: string | null;
  // #12693: when a run held back by an interrupted earlier run may start.
  writerPhase?: 'waiting_for_previous_writer';
};

// Poll the jobs list while any job is running so progress/speed stay live.
const POLL_MS = 5000;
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
    className: 'text-success bg-success/10'
  },
  running: {
    icon: Loader2,
    className: 'text-primary bg-primary/10'
  },
  failed: {
    icon: XCircle,
    className: 'text-destructive bg-destructive/10'
  },
  partial: {
    icon: AlertTriangle,
    className: 'text-warning bg-warning/10'
  },
  completed_with_errors: {
    icon: AlertTriangle,
    className: 'text-warning bg-warning/10'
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
  const cleanedErrorLog = skipped && rawErrorLog ? formatSkipReason(rawErrorLog, formatTime) : translateSeedLog(rawErrorLog, t);
  return {
    id: raw.id,
    seeding: !!raw.seedSeriesId,
    deviceId: raw.deviceId,
    deviceName: raw.deviceName ?? raw.deviceId?.slice(0, 8) ?? '--',
    configName: raw.configName ?? '--',
    type: raw.type ?? '--',
    status,
    startedAt: raw.startedAt ?? null,
    completedAt: raw.completedAt ?? null,
    duration: formatDuration(raw.startedAt, raw.completedAt),
    size: raw.totalSize ? formatBytes(raw.totalSize) : '--',
    bytesProcessed: raw.bytesProcessed,
    transferredSize: raw.transferredSize ?? null,
    verifiedSize: raw.verifiedSize ?? null,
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

export default function BackupJobList() {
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
  const [error, setError] = useState<string>();
  const [query, setQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState<JobStatus | 'all'>('all');
  const [configFilter, setConfigFilter] = useState('all');
  const [cancellingId, setCancellingId] = useState<string | null>(null);
  const [expandedJobId, setExpandedJobId] = useState<string | null>(null);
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

  const fetchJobs = useCallback(async () => {
    try {
      setLoading(true);
      setError(undefined);
      const response = await fetchWithAuth('/backup/jobs');
      if (!response.ok) {
        throw new Error('Failed to fetch backup jobs');
      }
      const payload = await response.json();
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
    } catch (err) {
      setError(err instanceof Error ? err.message : 'An error occurred');
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    fetchJobs();
  }, [fetchJobs]);

  // Poll while any job is running so live progress and speed keep updating.
  const hasRunning = useMemo(() => jobs.some((job) => job.status === 'running'), [jobs]);
  useEffect(() => {
    if (hasRunning && !pollRef.current) {
      pollRef.current = setInterval(() => {
        void fetchJobs();
      }, POLL_MS);
    } else if (!hasRunning && pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
    return () => {
      if (pollRef.current) {
        clearInterval(pollRef.current);
        pollRef.current = null;
      }
    };
  }, [hasRunning, fetchJobs]);

  const handleCancel = useCallback(async (jobId: string) => {
    // Mark as recently-cancelled up front so even a poll GET that was already in
    // flight when this POST resolves gets reconciled to the terminal status.
    recentlyCancelledRef.current.set(jobId, Date.now());
    setCancellingId(jobId);
    try {
      // runAction surfaces every failure (including HTTP-200 {success:false})
      // and returns the parsed success body. The cancel route additionally
      // returns HTTP 200 with a `warning` field when the job was marked
      // cancelled but the stop signal could NOT be delivered to the agent — a
      // partial success runAction treats as success, so we inspect the body and
      // surface the warning ourselves. Without this the user sees a clean
      // "Cancelled" row while the device may still be uploading.
      const result = await runAction<{ warning?: string } | null>({
        request: () => fetchWithAuth(`/backup/jobs/${jobId}/cancel`, { method: 'POST' }),
        errorFallback: 'Failed to cancel job',
        onUnauthorized: UNAUTHORIZED,
      });
      setJobs((prev) =>
        prev.map((job) =>
          job.id === jobId ? { ...job, status: 'cancelled' as JobStatus } : job
        )
      );
      const warning = result && typeof result === 'object' ? result.warning : undefined;
      if (typeof warning === 'string' && warning.length > 0) {
        showToast({ message: warning, type: 'warning' });
      }
    } catch (err) {
      // The cancel failed — stop overriding the server's view of this job.
      // runAction already toasted non-401 ActionErrors; handleActionError toasts
      // network failures and lets the auth redirect handle 401s.
      recentlyCancelledRef.current.delete(jobId);
      handleActionError(err, 'Failed to cancel job');
    } finally {
      setCancellingId(null);
    }
  }, []);

  const handleToggleDetails = useCallback(async (jobId: string) => {
    if (expandedJobId === jobId) {
      setExpandedJobId(null);
      return;
    }

    if (jobDetails[jobId]) {
      setExpandedJobId(jobId);
      return;
    }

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
      setExpandedJobId(jobId);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to fetch backup job details');
    } finally {
      setLoadingDetailsId(null);
    }
  }, [expandedJobId, jobDetails]);

  const availableConfigs = useMemo(() => {
    const unique = new Set(jobs.map((job) => job.configName).filter((c) => c && c !== '--'));
    return Array.from(unique);
  }, [jobs]);

  const filteredJobs = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();
    return jobs.filter((job) => {
      const matchesQuery = normalizedQuery
        ? job.deviceName.toLowerCase().includes(normalizedQuery) ||
          job.configName.toLowerCase().includes(normalizedQuery)
        : true;
      const matchesStatus = statusFilter === 'all' ? true : job.status === statusFilter;
      const matchesConfig = configFilter === 'all' ? true : job.configName === configFilter;
      return matchesQuery && matchesStatus && matchesConfig;
    });
  }, [configFilter, jobs, query, statusFilter]);

  // Only take over the whole view on the initial load. Poll-triggered refreshes
  // set `loading` too, but must not blank an already-rendered table.
  if (loading && jobs.length === 0) {
    return (
      <div className="flex items-center justify-center py-16">
        <div className="text-center">
          <div className="mx-auto h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
          <p className="mt-4 text-sm text-muted-foreground">{t('backupJobList.loadingBackupJobs')}</p>
        </div>
      </div>
    );
  }

  if (error && jobs.length === 0) {
    return (
      <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-6 text-center">
        <p className="text-sm text-destructive">{error}</p>
        <button
          type="button"
          onClick={fetchJobs}
          className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
        >
          {t('backupJobList.tryAgain')} </button>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      <div>
        <h2 className="text-xl font-semibold text-foreground">{t('backupJobList.backupJobs')}</h2>
        <p className="text-sm text-muted-foreground">{t('backupJobList.trackJobExecutionStatusAndTroubleshootErrors')}</p>
      </div>

      <div className="grid gap-3 rounded-lg border bg-card p-4 shadow-xs md:grid-cols-3">
        <div className="flex items-center gap-2 rounded-md border bg-background px-3 py-2 text-sm">
          <Search className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
          <label htmlFor="job-search" className="sr-only">{t('backupJobList.searchDevice')}</label>
          <input
            id="job-search"
            className="w-full bg-transparent text-sm outline-hidden"
            placeholder={t('backupJobList.searchDevice2')}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>
        <div className="flex items-center gap-2 rounded-md border bg-background px-3 py-2 text-sm">
          <Filter className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
          <label htmlFor="job-status-filter" className="sr-only">{t('backupJobList.filterByStatus')}</label>
          <select
            id="job-status-filter"
            className="w-full appearance-none bg-transparent text-sm outline-hidden"
            value={statusFilter}
            onChange={(event) => setStatusFilter(event.target.value as JobStatus | 'all')}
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
            className="w-full appearance-none bg-transparent text-sm outline-hidden"
            value={configFilter}
            onChange={(event) => setConfigFilter(event.target.value)}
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

      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </div>
      )}

      <div className="overflow-x-auto rounded-lg border bg-card shadow-xs">
        <table className="w-full min-w-[700px]">
          <thead className="bg-muted/40 text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
            <tr>
              <th className="px-4 py-3">{t('backupJobList.device')}</th>
              <th className="px-4 py-3">{t('backupJobList.config')}</th>
              <th className="px-4 py-3">{t('backupJobList.type')}</th>
              <th className="px-4 py-3">{t('backupJobList.status')}</th>
              <th className="px-4 py-3">{t('backupJobList.started')}</th>
              <th className="px-4 py-3">{t('backupJobList.duration')}</th>
              <th className="px-4 py-3">{t('backupJobList.size')}</th>
              <th className="px-4 py-3">{t('backupJobList.errors')}</th>
              <th className="px-4 py-3 text-right">{t('backupJobList.actions')}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border">
            {filteredJobs.length === 0 ? (
              <tr>
                <td colSpan={9} className="px-4 py-8 text-center text-sm text-muted-foreground">
                  {t('backupJobList.noBackupJobsMatchYourFilters')} </td>
              </tr>
            ) : (
              filteredJobs.map((job) => {
                const status = statusConfig[job.status] ?? statusConfig.queued;
                const statusLabel = statusLabels[job.status] ?? statusLabels.queued;
                const StatusIcon = status.icon;
                const isCancellable = job.status === 'running' || job.status === 'queued';
                const isRunning = job.status === 'running';
                // Percent only when totals are known; otherwise indeterminate.
                const hasTotal = isRunning && job.phaseFiles == null && !job.seeding && (job.totalSizeBytes ?? 0) > 0;
                const percent = hasTotal
                  ? Math.min(100, ((job.bytesProcessed ?? job.transferredSize ?? 0) / (job.totalSizeBytes as number)) * 100)
                  : null;
                const speedBps = isRunning ? speeds[job.id] : undefined;
                const showFiles = isRunning && job.fileCount != null && job.totalFiles != null;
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
                const details = jobDetails[job.id];
                const detailNotes = splitReparseSkipNotice(translateSeedLog(cleanedJobLog(details?.errorLog ?? details?.warning), t));
                const detailSkipped = isSkippedBackupMessage(job.status, detailNotes.diagnostic);
                const detailText = detailSkipped && detailNotes.diagnostic
                  ? formatSkipReason(detailNotes.diagnostic, formatTime)
                  : detailNotes.diagnostic;
                const isExpanded = expandedJobId === job.id;
                const isLoadingDetails = loadingDetailsId === job.id;
                return (
                  <Fragment key={job.id}>
                    <tr key={job.id} className="text-sm text-foreground">
                      <td className="px-4 py-3 font-medium">
                        {job.deviceId ? (
                          <DeviceCell device={{ id: job.deviceId, name: job.deviceName }} showOrg={false} />
                        ) : job.deviceName}
                      </td>
                      <td className="px-4 py-3 text-muted-foreground">{job.configName}</td>
                      <td className="px-4 py-3 capitalize text-muted-foreground">{job.type}</td>
                      <td className="px-4 py-3">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            className={cn(
                              'inline-flex items-center gap-1 rounded-full px-2 py-1 text-xs font-medium',
                              status.className
                            )}
                          >
                            <StatusIcon
                              className={cn('h-3.5 w-3.5', job.status === 'running' && 'animate-spin')}
                            />
                            {job.status === 'checkpointed' ? <span data-testid="backup-job-checkpointed">{statusLabel}</span> : statusLabel}
                          </span>
                          {job.errorCount > 0 && (
                            // Issue #3000: the failed-file count was only visible
                            // after expanding the row, so a run that lost most of
                            // its files read as a clean job in the list.
                            <span
                              data-testid="backup-job-failed-count"
                              title={t('backupJobList.failedFilesTooltip')}
                              className="inline-flex items-center gap-1 rounded-full border border-warning/30 bg-warning/10 px-2 py-1 text-xs font-medium text-warning"
                            >
                              <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
                              {t('backupJobList.failedCount', { count: job.errorCount })}
                            </span>
                          )}
                          {waitLabel && (
                            <span
                              data-testid="backup-job-writer-wait"
                              title={t('backupJobList.writerWaitExplain')}
                              className="inline-flex items-center gap-1 rounded-full border border-primary/30 bg-primary/10 px-2 py-1 text-xs font-medium text-primary"
                            >
                              <Clock className="h-3.5 w-3.5" aria-hidden="true" />
                              {waitLabel}
                            </span>
                          )}
                          {isStalled && (
                            <span
                              data-testid="backup-job-stalled"
                              title={t('backupJobList.stalledTooltip', { minutes: stalledMinutes })}
                              className="inline-flex items-center gap-1 rounded-full border border-warning/30 bg-warning/10 px-2 py-1 text-xs font-medium text-warning"
                            >
                              <AlertTriangle className="h-3.5 w-3.5" />
                              {t('backupJobList.stalled')}
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-muted-foreground">{formatTime(job.startedAt)}</td>
                      <td className="px-4 py-3 text-muted-foreground">{job.duration}</td>
                      <td className="px-4 py-3 text-muted-foreground">
                        {isRunning ? (
                          <div className="min-w-[140px] space-y-1">
                            <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                              <div
                                className={cn(
                                  'h-full rounded-full bg-primary',
                                  percent == null && 'w-1/3 animate-pulse'
                                )}
                                style={percent == null ? undefined : { width: `${percent}%` }}
                              />
                            </div>
                            <div className="flex flex-wrap gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                              {phase && !waitLabel && <span>{phase}</span>}
                              {job.seeding && !phase && !waitLabel && (
                                <span data-testid="backup-job-uploading">{t('seedJobs.uploading')}</span>
                              )}
                              {percent != null && (
                                <span>{`${formatNumber(percent, { maximumFractionDigits: 0 })}%`}</span>
                              )}
                              {showFiles && (
                                <span>
                                  {t('backupJobList.filesProgress', {
                                    done: job.fileCount,
                                    total: job.totalFiles,
                                  })}
                                </span>
                              )}
                              {speedBps != null && (
                                <span>{t('backupJobList.speedValue', { value: formatBytes(speedBps) })}</span>
                              )}
                              {etaMs != null && (
                                <span data-testid="backup-job-eta">
                                  {t('backupJobList.etaValue', { value: formatEta(etaMs) })}
                                </span>
                              )}
                            </div>
                          </div>
                        ) : job.dataAccounting && job.status !== 'queued' ? (
                          <BackupJobDataSummary accounting={job.dataAccounting} variant="cell" checkpoint={job.status === 'checkpointed'} />
                        ) : (
                          job.size
                        )}
                      </td>
                      <td className="px-4 py-3">
                        {job.failureCategory || job.errorSummary !== '-' ? (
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
                                  job.errorSeverity === 'warning' && 'text-warning',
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
                        )}
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex items-center justify-end gap-2">
                          {isCancellable && (
                            <button
                              type="button"
                              onClick={() => handleCancel(job.id)}
                              disabled={cancellingId === job.id}
                              aria-label={`Stop backup for ${job.deviceName}`}
                              className="inline-flex items-center gap-1 rounded-md border px-2.5 py-1.5 text-xs font-medium text-muted-foreground hover:bg-accent disabled:opacity-50"
                            >
                              {cancellingId === job.id ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <PauseCircle className="h-3.5 w-3.5" />
                              )}
                              {t('backupJobList.stop')} </button>
                          )}
                          <button
                            type="button"
                            onClick={() => void handleToggleDetails(job.id)}
                            disabled={isLoadingDetails}
                            aria-label={`${isExpanded ? 'Hide' : 'View'} details for ${job.deviceName} backup`}
                            className="inline-flex items-center gap-1 rounded-md border px-2.5 py-1.5 text-xs font-medium text-primary hover:bg-primary/10 disabled:opacity-50"
                          >
                            {isLoadingDetails ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <ChevronRight className={cn('h-3.5 w-3.5 transition-transform', isExpanded && 'rotate-90')} />
                            )}
                            {isExpanded ? 'Hide details' : 'View details'}
                          </button>
                        </div>
                      </td>
                    </tr>
                    {isExpanded && details && (
                      <tr className="bg-muted/20 text-sm">
                        <td colSpan={9} className="px-4 py-4">
                          <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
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
                              <span className="font-medium text-foreground">
                                {waitLabel}.
                              </span>{' '}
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
                              <p className="flex items-center gap-1 text-xs font-semibold uppercase tracking-wide text-warning">
                                <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
                                {t('backupJobList.filesNotBackedUp', { count: job.errorCount })}
                              </p>
                              {job.failureCategory && (
                                <div className="mt-2">
                                  <BackupFailureCategoryBadge category={job.failureCategory} cause={job.failureCause} showHint />
                                </div>
                              )}
                              <pre className="mt-2 whitespace-pre-wrap text-xs text-foreground">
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
                                  'mt-1 whitespace-pre-wrap rounded-md border bg-background px-3 py-2 text-xs',
                                  job.errorSeverity === 'warning' && detailText ? 'border-warning/40 text-warning' : 'text-foreground'
                                )}
                              >
                                {detailText ?? 'No error log recorded.'}
                              </pre>
                            </div>
                          )}
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
