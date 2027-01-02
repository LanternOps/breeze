import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Loader2,
  Save,
  XCircle
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { fetchWithAuth } from '../../stores/auth';
import { formatNumber } from '@/lib/i18n/format';
import { secondsText } from './durationUnits';
import { formatBytes, laterPartLabel, type LaterPartFields } from './backupDashboardHelpers';
import BackupJobDataSummary from './BackupJobDataSummary';
import { useTranslation } from 'react-i18next';
import { i18n } from '@/lib/i18n';
import { asList, hasList } from '@/lib/asList';
import ReparseSkipNotice from './ReparseSkipNotice';
import UnfinishedBackupNotice, { type UnfinishedBackupFields } from './UnfinishedBackupNotice';
import BackupFailureCategoryBadge from './BackupFailureCategoryBadge';
import { formatSkipReason, INTERRUPTED_STATUS_CLASS, isInterruptedBackup, isSkippedBackupMessage, stripInternalTagPrefix, truncateErrorSummary } from './backupErrorText';
import type { TFunction } from 'i18next';
import { checkPassBytes, derivePendingPhase, type JobPhaseFields, phaseWithWait, translateSeedLog, estimateRemainingMs, formatEta, nextSpeedSample, stallState, writerWaitRemainingMs } from './backupJobProgress';
import { splitReparseSkipNotice, stripInlineIndexDropNote, type BackupFailureCategory, type BackupFailureCause, type BackupJobDataAccounting } from '@breeze/shared';
import { DeviceCell, ObjectList, type ListColumn } from '../shared/list';
import { Drawer } from '../shared/Drawer';
import { markHistoryEntry, replaceUrl, URL_CHANGE_EVENT } from '../../lib/replaceUrl';
import { writeHashKeys } from '../../lib/hashParams';
import { LoadErrorState } from '../shared/states/LoadErrorState';
import { MissingValue } from '../shared/states/MissingValue';
import { loadErrorFromStatus, type LoadError } from '../shared/states/loadError';
import HashLink from '../shared/HashLink';
import { useOrgScope } from '@/hooks/useOrgScope';
import { usePermissions } from '@/lib/permissions';
import { useStableT } from '@/lib/i18n/useStableT';
import { EntityLink } from '../shared/EntityLink';
import { buildRestoreHash } from './restoreHash';
import { buildSnapshotHash } from './snapshotAddress';
import { mayReadTab } from './backupTabAccess';
import { useHashState } from '../../lib/useHashState';
import BackupJobFilterBar from './BackupJobFilterBar';
import { BACKUP_JOBS_LEGACY_KEYS, backupJobFilterSupports, jobOfHash, keepListOnJobLink, matchesBackupJob } from './backupJobFilter';
import { jobStatusLabels, type JobStatus } from './backupJobFilterCatalog';
import { useBackupJobActions } from './backupJobListActions';

type BackupJobRaw = JobPhaseFields & LaterPartFields & UnfinishedBackupFields & {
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
  /** The policy behind that link. Null for one the person may not open; absent on an older API. */
  configurationPolicy?: { id: string; name: string } | null;
  snapshotId?: string | null;
  updatedAt?: string | null;
};

type BackupJob = JobPhaseFields & LaterPartFields & UnfinishedBackupFields & {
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
/** A stopped or unfinished part keeps a snapshot, too, but none that the restore tab lists. */
const RESTORABLE_STATUSES: readonly JobStatus[] = ['completed', 'partial', 'completed_with_errors'];
const TERMINAL_STATUSES: readonly JobStatus[] = ['checkpointed', 'completed', 'failed', 'cancelled', 'partial', 'completed_with_errors'];

type BackupJobDetails = BackupJobRaw & {
  deviceName?: string | null;
  configName?: string | null;
};

// `partial` is a terminal outcome of its own: a restorable snapshot exists, but
// a large share of the scanned data never made it. It is neither a success nor
// a hard failure, so it renders amber — never green, never red.
// `completed_with_errors` (#5396) is also its own outcome: a restorable
// snapshot with SOME file failures, under the `partial` threshold. It renders
// amber too, but is a distinct, more-successful outcome than `partial` and
// must never be laundered into the green `completed` bucket.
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

  return secondsText(Math.max(0, end - start) / 1000);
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
    startedOver: raw.startedOver,
    finishForecast: raw.finishForecast,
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
    errorSeverity: skipped || isInterruptedBackup({ status, failureCause: raw.failureCause }) ? 'neutral' : raw.warning || status === 'completed' ? 'warning'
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

/** Another `readAgain` reads the list again. `onFirstRead` is called once, when the first read has ended and the list has its height. */
export default function BackupJobList({ readAgain, onFirstRead }: { readAgain?: number; onFirstRead?: () => void }) {
  const { t } = useTranslation('backup');
  const stableT = useStableT(t);
  // The restore tab works for one organization, and only for a role that may read backups.
  const { permissions, can } = usePermissions();
  const mayOpenRestore = useOrgScope().scope === 'org' && (!permissions || mayReadTab('restore', can));
  // What the page of a configuration policy asks for.
  const mayOpenPolicy = can('devices', 'read');
  // Labels live here rather than on the module-scope `statusConfig` so they
  // resolve against the active locale on every render instead of freezing
  // whatever language happened to be loaded at import time.
  const statusLabels = jobStatusLabels(t);
  const supports = useMemo(() => backupJobFilterSupports(t('backupJobFilters.notHere')), [t]);
  const [jobs, setJobs] = useState<BackupJob[]>([]);
  const [loading, setLoading] = useState(true);
  // Why the last read of the list failed; a refusal stays until a read succeeds.
  const [loadError, setLoadError] = useState<LoadError | null>(null);
  const [detailsError, setDetailsError] = useState<string>();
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

  const firstReadToldRef = useRef(false);
  useEffect(() => {
    if (loading || firstReadToldRef.current) return;
    firstReadToldRef.current = true;
    onFirstRead?.();
  }, [loading, onFirstRead]);

  const linkedJob = useLinkedJob();
  // The job that the link named when the list was asked for last, and once that list was here.
  const askedForRef = useRef<string | null>(null);
  const [lookedFor, setLookedFor] = useState<string | null>(null);

  // Reads are numbered: an answer older than the one on screen is dropped. A slow
  // one still counts while a newer read is on its way, or slow polls would never show.
  const readsRef = useRef({ asked: 0, shown: 0 });

  const fetchJobs = useCallback(async () => {
    const linked = jobOfHash(window.location.hash);
    askedForRef.current = linked;
    const mine = ++readsRef.current.asked;
    const isOld = () => mine < readsRef.current.shown;
    let failure: LoadError = { kind: 'error', message: stableT('backupJobList.listFailed'), retryable: true };
    try {
      setLoading(true);
      setLoadError((prev) => (prev?.kind === 'forbidden' ? prev : null));
      const response = await fetchWithAuth('/backup/jobs');
      if (!response.ok) {
        const read = loadErrorFromStatus(response.status, await response.json().catch(() => null));
        // The filter runs here and is not part of the request, so the advice of the
        // time-out state, to narrow the filter, would not help: a plain failure.
        if (read) failure = { ...read, kind: read.kind === 'timeout' ? 'error' : read.kind, message: read.kind === 'forbidden' ? undefined : read.message ?? stableT('backupJobList.listFailed') };
        throw new Error('The answer has no list of backup jobs');
      }
      const payload = await response.json();
      if (!hasList(payload)) throw new Error('The answer has no list of backup jobs');
      if (isOld()) return;
      readsRef.current.shown = mine;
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

      setLoadError(null);
      setDetailsError(undefined);
      setSpeeds(nextSpeeds);
      setJobs(nextJobs);
      if (linked) setLookedFor(linked);
    } catch (err) {
      if (isOld()) return;
      console.error('[BackupJobList] fetchJobs:', err);
      readsRef.current.shown = mine;
      setLoadError((prev) => (prev?.kind === 'forbidden' ? prev : failure));
    } finally {
      if (!isOld()) setLoading(false);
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

  // Only the newest request for details speaks for the page: an older one neither ends the wait nor reports a failure.
  const detailsAskedRef = useRef(0);
  const jobDetailsRef = useRef(jobDetails);
  jobDetailsRef.current = jobDetails;
  const openDetails = useCallback(async (jobId: string) => {
    writeOwnHashKeys({ job: [jobId] });
    if (jobDetails[jobId]) return;
    const mine = ++detailsAskedRef.current;
    try {
      setLoadingDetailsId(jobId);
      setDetailsError(undefined);
      const response = await fetchWithAuth(`/backup/jobs/${jobId}`);
      if (!response.ok) {
        const body = await response.json().catch(() => null);
        throw new Error(body?.error ?? stableT('backupJobList.detailsFailed'));
      }

      const payload = await response.json();
      setJobDetails((prev) => ({
        ...prev,
        [jobId]: payload,
      }));
    } catch (err) {
      // The panel was closed or shows another job, or an earlier request brought these details.
      if (mine !== detailsAskedRef.current || jobOfHash(window.location.hash) !== jobId || jobDetailsRef.current[jobId]) return;
      writeOwnHashKeys({ job: null });
      setDetailsError(err instanceof Error ? err.message : stableT('backupJobList.detailsFailed'));
    } finally {
      if (mine === detailsAskedRef.current) setLoadingDetailsId(null);
    }
  }, [jobDetails]);

  // A job linked from the hash loads its details when the page opens.
  useEffect(() => {
    if (linkedJob && !jobDetails[linkedJob] && loadingDetailsId !== linkedJob && jobs.some((j) => j.id === linkedJob)) {
      void openDetails(linkedJob);
    }
  }, [linkedJob, jobs, jobDetails, loadingDetailsId, openDetails]);

  const [bulkStops, setBulkStops] = useState(0);
  // The link can name a job that is newer than the list on screen: read once more before it is called missing.
  const linkedJobMissing = linkedJob !== null && !jobs.some((j) => j.id === linkedJob);
  const linkedJobNotFound = linkedJobMissing && lookedFor === linkedJob;
  useEffect(() => {
    if (linkedJobMissing && askedForRef.current !== linkedJob) void fetchJobs();
  }, [linkedJobMissing, linkedJob, fetchJobs]);

  const forbidden = loadError?.kind === 'forbidden';
  const { actions, question } = useBackupJobActions<BackupJob>({
    rows: forbidden ? [] : jobs,
    isShown: matchesBackupJob,
    onBulkStopped: () => setBulkStops((n) => n + 1),
    onStopped,
    onStopFailed,
    onBeginStop,
    onViewDetails: (jobId) => void openDetails(jobId),
  });

  const availableConfigs = useMemo(() => {
    const unique = new Set(jobs.map((job) => job.configName).filter((c) => c && c !== '--'));
    return Array.from(unique).sort((a, b) => a.localeCompare(b));
  }, [jobs]);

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
        ? <div className="sm:max-w-48"><DeviceCell device={{ id: job.deviceId, name: job.deviceName, hostname: job.deviceHostname }} showOrg={false} /></div>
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
        const interrupted = isInterruptedBackup(job);
        const statusLabel = (job.status === 'checkpointed' && laterPartLabel(job, t))
          || (interrupted && t('backupJobList.interrupted'))
          || (statusLabels[job.status] ?? statusLabels.queued);
        const StatusIcon = status.icon;
        const { isStalled, stalledMinutes, waitLabel } = liveOf(job);
        return (
          <div className="flex flex-wrap items-center gap-1.5">
            <span
              data-testid="backup-job-status"
              className={cn(
                'inline-flex items-center gap-1 rounded-full px-2 py-1 text-xs font-medium',
                interrupted ? INTERRUPTED_STATUS_CLASS : status.className,
              )}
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
            <UnfinishedBackupNotice job={job} variant="label" className="basis-full" />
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
                  <span>{t('backupJobList.filesProgress', { done: formatNumber(job.fileCount ?? 0), total: formatNumber(job.totalFiles ?? 0) })}</span>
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

  const openJob = linkedJob && !forbidden ? jobs.find((j) => j.id === linkedJob) ?? null : null;
  const details = openJob ? jobDetails[openJob.id] : undefined;

  // With rows on screen a failed read is a line above them; a refusal hides them.
  const listError = forbidden || jobs.length === 0 ? loadError : null;
  const banners = [listError ? undefined : loadError?.message, detailsError].filter((message) => message !== undefined);

  return (
    <div className="space-y-5">
      <div>
        <h2 className="text-lg font-semibold text-foreground">{t('backupJobList.backupJobs')}</h2>
        <p className="text-sm text-muted-foreground">{t('backupJobList.trackJobExecutionStatusAndTroubleshootErrors')}</p>
      </div>

      {banners.map((message, index) => (
        <div key={index} className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive-ink">
          {message}
        </div>
      ))}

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

      {/* Before the list: hash states are read in the order they were mounted. */}
      <KeepListOnJobLink />
      <ObjectList<BackupJob, unknown>
        listId="backup-jobs"
        label={t('backupJobList.backupJobs')}
        object={t('common:stateParts.objects.backupJobs')}
        columns={columns}
        defaultColumns={['device', 'config', 'type', 'status', 'started', 'duration', 'size', 'errors']}
        // `GET /backup/jobs` has no paging, so every job is held here and the
        // list filters, sorts and pages them in the browser.
        source={{
          kind: 'static',
          rows: jobs,
          matches: matchesBackupJob,
          supports,
          // A poll refresh must not blank or dim the rows already drawn.
          loading: loading && jobs.length === 0,
          error: listError,
          onRetry: () => void fetchJobs(),
        }}
        getRowId={(job) => job.id}
        getRowLabel={(job) => job.deviceName}
        actions={actions}
        bulkEmptyHint={t('backupJobList.notStoppable')}
        legacyFilterKeys={BACKUP_JOBS_LEGACY_KEYS}
        selectionKey={String(bulkStops)}
        toolbar={(api) => (
          <>
            <BackupJobFilterBar state={api} supports={supports} jobs={listError || (loading && jobs.length === 0) ? null : jobs} configs={availableConfigs} />
            {/* The list says only that it is held then, not that the read behind it failed. */}
            {api.held && listError && (
              <div className="order-last w-full">
                <LoadErrorState
                  error={listError}
                  onRetry={() => void fetchJobs()}
                  title={t('common:list.states.errorTitle')}
                  size="sm"
                  testId="backup-jobs-held-error"
                />
              </div>
            )}
            {question(api)}
          </>
        )}
        testId="backup-jobs"
      />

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
            // The id is then for support only; without the link it is all there is to show.
            const opensSnapshot = !!details.snapshotId && mayOpenRestore && RESTORABLE_STATUSES.includes(job.status);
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
                    <p className="mt-1 text-foreground">
                      {details.fileCount == null ? <MissingValue reason="notReported" /> : formatNumber(details.fileCount)}
                    </p>
                  </div>
                  <div>
                    <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{t('snapshotBrowser.snapshot')}</p>
                    {opensSnapshot ? (
                      <div className="mt-1 flex flex-col items-start gap-1">
                        {/* Both tabs know a snapshot by the job that made it, too. */}
                        <HashLink data-testid="backup-job-snapshot-link" hash={buildSnapshotHash(job.id)} className="font-medium text-primary hover:underline">
                          {t('backupJobList.openSnapshot')}
                        </HashLink>
                        {/* That tab restores files: a database or a virtual machine has its own way. */}
                        {job.kind !== 'mssql' && job.kind !== 'hyperv' && (
                          <HashLink data-testid="backup-job-restore-link" hash={buildRestoreHash(job.id, [])} className="font-medium text-primary hover:underline">
                            {t('backupJobList.restoreFromSnapshot')}
                          </HashLink>
                        )}
                      </div>
                    ) : (
                      <p className="mt-1 break-all text-foreground">{details.snapshotId ?? '--'}</p>
                    )}
                  </div>
                  <div>
                    <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{t('backupJobList.configurationPolicy')}</p>
                    <div className="mt-1 break-all text-foreground" data-testid="backup-job-policy">
                      {details.configurationPolicy ? (
                        mayOpenPolicy
                          ? <EntityLink kind="policy" id={details.configurationPolicy.id} name={details.configurationPolicy.name} />
                          : details.configurationPolicy.name
                      ) : details.policyId ?? (details.featureLinkId ? t('backupJobList.policyNotShown') : '--')}
                    </div>
                  </div>
                </div>
                {(opensSnapshot || details.featureLinkId) && (
                  <details className="mt-4 text-xs text-muted-foreground" data-testid="backup-job-ids">
                    <summary className="cursor-pointer font-medium">{t('backupJobList.showDetails')}</summary>
                    <dl className="mt-2 space-y-1">
                      {opensSnapshot && (
                        <div><dt className="inline">{t('backupJobList.snapshotId')}: </dt><dd className="inline break-all font-mono">{details.snapshotId}</dd></div>
                      )}
                      {details.featureLinkId && (
                        <div><dt className="inline">{t('backupJobList.featureLinkId')}: </dt><dd className="inline break-all font-mono">{details.featureLinkId}</dd></div>
                      )}
                    </dl>
                  </details>
                )}
                {phase && !waitLabel && <p className="mt-4 text-sm text-muted-foreground">{phase}</p>}
                {waitLabel && (
                  <p data-testid="backup-job-writer-wait-detail" className="mt-4 text-sm text-muted-foreground">
                    <span className="font-medium text-foreground">{waitLabel}.</span>{' '}
                    {t('backupJobList.writerWaitExplain')}
                  </p>
                )}
                <UnfinishedBackupNotice job={details} className="mt-4" />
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
                      {detailNotes.diagnostic ?? t('backupJobList.noErrorLog')}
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
                      {detailText ?? t('backupJobList.noErrorLog')}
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

/** On a history entry that this list has shown: Back to it opens the list as it was there. */
const SHOWN_MARK = 'backupJobListShown';
const wasShown = (): boolean => (window.history.state as Record<string, unknown> | null)?.[SHOWN_MARK] === true;

/**
 * A link to a job over the open list keeps what the list shows. The list reads
 * the hash through `useHashState`, whose readers all run in one listener, in the
 * order they were mounted. This one is mounted before the list, so the list
 * finds its filter already back in the hash. A listener of its own could not
 * promise that: Chromium runs those of `window` in the order they were added,
 * capture or not.
 */
function KeepListOnJobLink(): null {
  const shown = useRef<string | null>(null);
  useHashState(null, () => {
    if (shown.current !== null && !wasShown()) {
      const next = keepListOnJobLink(window.location.hash, shown.current);
      if (next !== window.location.hash) replaceUrl(`${window.location.pathname}${window.location.search}${next}`);
    }
    shown.current = window.location.hash;
    if (!wasShown()) markHistoryEntry({ [SHOWN_MARK]: true });
    return null;
  });
  // What the list writes itself is what it shows.
  useEffect(() => {
    const note = () => {
      shown.current = window.location.hash;
    };
    note();
    window.addEventListener(URL_CHANGE_EVENT, note);
    return () => window.removeEventListener(URL_CHANGE_EVENT, note);
  }, []);
  return null;
}

/** The job the address names. `replaceUrl` announces its rewrites with URL_CHANGE_EVENT, not `hashchange`. */
function useLinkedJob(): string | null {
  const [job, setJob] = useState<string | null>(null);
  useEffect(() => {
    const apply = () => setJob(jobOfHash(window.location.hash));
    apply();
    window.addEventListener('hashchange', apply);
    window.addEventListener(URL_CHANGE_EVENT, apply);
    return () => {
      window.removeEventListener('hashchange', apply);
      window.removeEventListener(URL_CHANGE_EVENT, apply);
    };
  }, []);
  return job;
}

/** Rewrites only this page's own hash keys (null removes one); the list's keys stay. */
function writeOwnHashKeys(owned: Record<string, string[] | null>): void {
  replaceUrl(`${window.location.pathname}${window.location.search}${writeHashKeys(window.location.hash, owned, [])}`);
}
