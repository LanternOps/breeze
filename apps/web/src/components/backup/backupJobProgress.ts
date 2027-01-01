/**
 * Live progress math for in-flight backup jobs, shared by the org job list
 * (BackupJobList) and the device Backup tab (DeviceBackupActiveJobs) so the two
 * compute speed, ETA and stall state the same way (#11027).
 */
import { formatNumber } from '@/lib/i18n/format';
import { hoursText, unit } from './durationUnits';
import type { TFunction } from 'i18next';
import type { ActiveBackupJob } from '@breeze/shared';

/**
 * A running job whose agent has been silent for this long is flagged as
 * stalled. Keyed on liveness (lastKeepaliveAt), not lastProgressAt: since #2798
 * lastProgressAt moves only when bytes/files advance, and a single large file
 * legitimately holds it still for its whole upload.
 */
export const STALL_MS = 120_000;

export type { ActiveBackupJob };

export type ProgressSample = { bytes: number; at: number };

/**
 * Transfer speed (bytes/sec) from consecutive poll samples. The running-average
 * fallback fires ONLY when there is no prior sample; once a sample exists, a
 * zero/negative delta (a stalled job) yields no speed at all rather than a
 * misleading average. Returns no sample when the job reports no transferred
 * size, so the caller drops any sample it held.
 */
export function nextSpeedSample(
  prev: ProgressSample | undefined,
  job: { transferredSize: number | null; bytesProcessed?: number | null; startedAt: string | null },
  now: number,
): { bps: number | undefined; sample: ProgressSample | undefined } {
  // The estimate divides remaining processed bytes by this speed, so measure
  // the same thing: bytes worked through, not only bytes uploaded.
  const done = job.bytesProcessed ?? job.transferredSize;
  if (done == null) return { bps: undefined, sample: undefined };
  let bps: number | undefined;
  if (prev) {
    if (now > prev.at && done > prev.bytes) {
      bps = (done - prev.bytes) / ((now - prev.at) / 1000);
    }
  } else if (job.startedAt) {
    const elapsedSec = (now - new Date(job.startedAt).getTime()) / 1000;
    if (elapsedSec > 0) bps = done / elapsedSec;
  }
  if (bps == null || !Number.isFinite(bps) || bps <= 0) bps = undefined;
  return { bps, sample: { bytes: done, at: now } };
}

export function stallState(
  job: { status: string; lastKeepaliveAt: string | null; lastProgressAt: string | null },
  now: number,
): { stalled: boolean; minutes: number } {
  // Rows from a server predating #2798 carry no lastKeepaliveAt; their
  // lastProgressAt was liveness then.
  const livenessAt = job.lastKeepaliveAt ?? job.lastProgressAt;
  if (job.status !== 'running' || !livenessAt) return { stalled: false, minutes: 0 };
  const silentMs = now - new Date(livenessAt).getTime();
  return {
    stalled: silentMs > STALL_MS,
    minutes: Math.max(1, Math.floor(silentMs / 60_000)),
  };
}

/** Null unless there is a positive total, a positive speed and bytes still to go. */
export function estimateRemainingMs(
  job: { transferredSize: number | null; bytesProcessed?: number | null; totalSize: number | null },
  bps: number | undefined,
): number | null {
  const total = job.totalSize ?? 0;
  const done = job.bytesProcessed ?? job.transferredSize ?? 0;
  if (total <= 0 || bps == null || !(bps > 0) || done >= total) return null;
  return ((total - done) / bps) * 1000;
}

/**
 * Milliseconds until a running job held back by an interrupted earlier run
 * may start uploading (#12693), or null when it is not waiting. The API sends
 * the instant (`writerWaitUntil`); once it has passed the wait is over, so a
 * stale poll never keeps the message up.
 */
export function writerWaitRemainingMs(
  job: { status: string; writerWaitUntil?: string | null },
  now = Date.now(),
): number | null {
  if (job.status !== 'running' || !job.writerWaitUntil) return null;
  const until = Date.parse(job.writerWaitUntil);
  if (!Number.isFinite(until) || until <= now) return null;
  return until - now;
}

type CheckPassFields = {
  bytesProcessed?: number | null;
  status?: string;
  transferredSize?: number | null;
  verifiedSize?: number | null;
  verifiedFiles?: number | null;
};

export type JobPhaseFields = CheckPassFields & {
  phase?: string | null;
  phaseFiles?: number | null;
  writerWaitUntil?: string | null;
};

// Only a generic upload report can overlap a check pass. Without a report,
// keep the legacy phase inference and labels on each surface.
export function reportedPhase(job: JobPhaseFields) {
  if (job.phase === 'uploading' && checkPassBytes(job) != null) {
    return 'checking';
  }
  return job.phase;
}

export function reportedPhaseLabel(phase: string | null | undefined, t: TFunction<'backup'>): string | null {
  switch (phase) {
    case 'waiting_for_previous_writer': return t('backup:seedSeries.waiting_for_previous_writer');
    case 'preparing': return t('backup:seedSeries.preparing');
    case 'inventorying': return t('backup:seedSeries.inventorying');
    case 'scanning': return t('backup:deviceBackupTab.activePhase.scanning');
    case 'checking': return t('backup:seedSeries.checking');
    case 'recovering': return t('backup:deviceBackupTab.activePhase.checking');
    case 'uploading': return t('backup:seedJobs.uploading');
    case 'publishing': return t('backup:seedSeries.publishing');
    default: return null;
  }
}

export function writerWaitLabel(ms: number, t: TFunction<'backup'>): string {
  return t('backup:seedSeries.waitRemaining', { minutes: Math.ceil(ms / MINUTE_MS) });
}

export function phaseFileLabel(job: JobPhaseFields, t: TFunction<'backup'>): string | null {
  if (job.phaseFiles == null) return null;
  // The check against the previous backup counts from 1, after the files an
  // interrupted run uploaded were counted apart. Never show it going back.
  const uploaded = job.phase === 'checking' && checkPassBytes(job) != null ? job.verifiedFiles ?? 0 : 0;
  const files = formatNumber(Math.max(job.phaseFiles, uploaded));
  if (job.phase === 'scanning') return t('backup:deviceBackupTab.filesScanned', { files });
  if (job.phase === 'checking') return t('backup:deviceBackupTab.filesChecked', { files });
  return null;
}

export function phaseWithWait(job: JobPhaseFields, t: TFunction<'backup'>): string | null {
  // Agents up to v0.133.0 check earlier uploads without reporting a phase.
  const phase = reportedPhase(job) ?? (checkPassBytes(job) != null ? 'recovering' : null);
  const label = reportedPhaseLabel(phase, t);
  const count = phaseFileLabel(job, t);
  if (count) return count;
  // A resumed run checks what an earlier one uploaded, for hours on a large
  // selection. The device counts those files apart from the phase.
  if ((phase === 'recovering' || phase === 'checking') && job.verifiedFiles && checkPassBytes(job) != null) {
    return `${label} · ${t('backup:deviceBackupTab.filesChecked', { files: formatNumber(job.verifiedFiles) })}`;
  }
  if (job.phase !== 'waiting_for_previous_writer') return label;
  const wait = writerWaitRemainingMs({ status: 'running', writerWaitUntil: job.writerWaitUntil });
  return wait == null ? label : `${label} · ${writerWaitLabel(wait, t)}`;
}

export type PendingPhase = 'waiting_for_device' | 'waiting_for_turn' | 'queued_on_device';

/** What a queued job waits for, in the same words on every page. */
export function derivePendingPhase(job: { lastKeepaliveAt?: string | null; waitingForDevice?: boolean }): PendingPhase {
  // A keepalive on a pending job means the device has it and is running
  // another backup first (one mode at a time per device, #11012).
  if (job.lastKeepaliveAt) return 'queued_on_device';
  return job.waitingForDevice ? 'waiting_for_device' : 'waiting_for_turn';
}

export type ActivePhase =
  | PendingPhase
  | 'sent'
  | 'waiting_for_previous_writer'
  | 'waiting_for_previous_run'
  | 'checking'
  | 'resuming'
  | 'scanning'
  | 'backing_up';

/**
 * The phase worth showing, derived from columns that already exist (plan
 * Design 4): the writer wait is reported directly when available.
 */
/**
 * Bytes a running job has checked of the data it already uploaded, while it
 * has transferred nothing (#13805), or null when it is not in that pass. A
 * resumed snapshot (or one continued from another job) re-reads every
 * uploaded file before its first upload; transferredSize stays 0 for those
 * hours, so a "0 B processed" reading would say the run is doing nothing.
 */
export function checkPassBytes(job: CheckPassFields): number | null {
  if (job.status !== 'running' || job.transferredSize || job.bytesProcessed) return null;
  const checked = job.verifiedSize ?? 0;
  return checked > 0 ? checked : null;
}

export function deriveActivePhase(
  job: Pick<
    ActiveBackupJob,
    'status' | 'lastKeepaliveAt' | 'lastProgressAt' | 'waitingForDevice' | 'resumedAt' | 'transferredSize' | 'totalSize' | 'writerWaitUntil' | 'writerPhase' | 'verifiedSize' | 'bytesProcessed'
  >,
  now: number = Date.now(),
): ActivePhase {
  if (job.status === 'pending') return derivePendingPhase(job);
  if (job.writerPhase === 'waiting_for_previous_writer') return job.writerPhase;
  if (writerWaitRemainingMs(job, now) != null) return 'waiting_for_previous_run';
  if (checkPassBytes(job) != null) return 'checking';
  if (job.resumedAt && !(job.bytesProcessed ?? job.transferredSize)) return 'resuming';
  // Dispatch marks a job running once it is sent; until the device answers
  // there is no liveness, progress or size to report.
  if (!job.lastKeepaliveAt && !job.lastProgressAt && !job.transferredSize && !job.totalSize) return 'sent';
  if (!((job.totalSize ?? 0) > 0)) return 'scanning';
  return 'backing_up';
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** Compact duration for an ETA: "<1m", "45m", "3h 10m", "2d 4h". */
export function formatEta(ms: number): string {
  if (!(ms >= MINUTE_MS)) return `<${unit(1, 'minute')}`;
  if (ms < HOUR_MS) return unit(Math.floor(ms / MINUTE_MS), 'minute');
  if (ms < DAY_MS) return hoursText(Math.floor(ms / MINUTE_MS));
  return `${unit(Math.floor(ms / DAY_MS), 'day')} ${unit(Math.floor((ms % DAY_MS) / HOUR_MS), 'hour')}`;
}

// Only translate whole diagnostic lines. An arbitrary file name or message
// containing a code must survive unchanged.
const seedCodes = new Set([
  'seeding_disabled',
  'seed_checkpoint_mismatch',
  'seed_epoch_conflict',
  'seed_snapshot_dropped',
  'seed_not_due',
  'seed_window_closed',
  'helper_downgraded',
  'seed_result_missing',
  'seed_result_mismatch',
  'base_unavailable',
  'seed_empty_slice',
  'deferred_for_update',
  'deferred_for_reboot',
]);

const autoRefusals = new Set([
  'dispatch_unconfirmed', 'stamp_mismatch', 'echo_mismatch', 'parent_mismatch', 'unexpected_coverage',
  'incomplete_result', 'reservation_mismatch', 'device_changed', 'attestation_mismatch', 'base_unavailable',
  'newer_backup', 'series_changed', 'entry_mismatch',
]);

export function translateSeedLog(log: string | null | undefined, t: TFunction<'backup'>, autoRefusal?: string | null): string | null {
  // The server sends the reason on the last line. Keep any earlier scan warnings.
  if (autoRefusal) {
    if (!autoRefusals.has(autoRefusal)) return log ?? null;
    const prefix = log?.trimEnd() ?? '';
    return prefix.slice(0, prefix.lastIndexOf('\n') + 1) + t(/* i18n-dynamic */ `backup:autoRefusal.${autoRefusal}`);
  }
  return log?.replace(/^[a-z_]+$/gm, code =>
    seedCodes.has(code) ? t(/* i18n-dynamic */ `backup:seedJobs.${code}`)
      : autoRefusals.has(code) ? t(/* i18n-dynamic */ `backup:autoRefusal.${code}`) : code
  ) ?? null;
}
