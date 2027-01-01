import type { TFunction } from 'i18next';
import type { JobPhaseFields } from './backupJobProgress';
import {
  Activity,
  AlertTriangle,
  Ban,
  CheckCircle2,
  Clock,
  Database,
  HardDrive,
  ShieldAlert,
  XCircle
} from 'lucide-react';
import { formatNumber } from '@/lib/i18n/format';
import type { BackupFailureCategory, BackupFailureCause } from '@breeze/shared';

// ── Types ──────────────────────────────────────────────────────────

export type StatChangeType = 'positive' | 'negative' | 'neutral';

export type BackupStat = {
  id?: string;
  name?: string;
  value?: string | number;
  change?: string;
  changeType?: StatChangeType;
};

/** A saved part of a later backup. `partUnused`: the series ended without this
 *  final part, so nothing continues it. */
export type LaterPartFields = { laterSeries?: boolean; partUnused?: boolean };

/** Label of a saved part, or null when the job is not part of a later backup. */
export function laterPartLabel(job: LaterPartFields | null | undefined, t: TFunction<'backup'>): string | null {
  if (!job?.laterSeries) return null;
  return job.partUnused ? t('backup:parts.partUnused') : t('backup:parts.partSaved');
}

export type BackupJob = JobPhaseFields & LaterPartFields & {
  autoRefusal?: string | null;
  id: string;
  deviceId?: string;
  deviceName?: string | null;
  configId?: string;
  configName?: string | null;
  status: string;
  startedAt?: string | null;
  completedAt?: string | null;
  totalSize?: number | null;
  errorCount?: number | null;
  errorLog?: string | null;
  errorDetail?: string | null;
  warning?: string | null;
  failureCategory?: BackupFailureCategory | null;
  failureCause?: BackupFailureCause | null;
  // Legacy fields for compatibility
  device?: string;
  config?: string;
  started?: string;
  duration?: string;
  size?: string;
};

export type OverdueDevice = {
  id?: string;
  name: string;
  lastBackup?: string;
  siteName?: string | null;
  online?: boolean;
  /** A backup of it is pending or running. */
  running?: boolean;
  /** A run would start a backup on it now. */
  canStart?: boolean;
};

export type StorageProvider = {
  id?: string;
  name: string;
  used?: string | number;
  total?: string | number;
  percent?: number;
  // What /backup/dashboard sends (#2562): raw usage, no capacity — object
  // storage has no meaningful total, so the panel shows usage alone.
  usedBytes?: number;
  snapshots?: number;
  configs?: number;
};

export type AttentionItem = {
  id?: string;
  title: string;
  description?: string;
  severity?: 'warning' | 'critical' | 'info' | 'success';
  // #11768: a destination failing for several devices. The structured fields
  // let the web localize the item instead of showing the server's fallback text.
  // #14633: a later backup in parts whose own last complete backup is old.
  // A device whose latest runs gave no whole backup: `problem` says what they gave.
  kind?: 'destination_failing' | 'large_backup_in_parts' | 'backup_failing';
  problem?: 'failed' | 'partial' | 'file_errors' | 'failures' | 'unsuccessful';
  /** How many runs in a row, for `failures` and `unsuccessful`. */
  failures?: number;
  reason?: string | null;
  at?: string;
  deviceName?: string;
  stalled?: boolean;
  configId?: string;
  destinationName?: string;
  failureCategory?: BackupFailureCategory;
  failureCause?: BackupFailureCause | null;
  /** #11781: no single cause, but every device was refused or told the bucket is missing. */
  destinationRefusing?: boolean;
  failingDevices?: number;
  totalDevices?: number;
};

export type UsageHistoryProvider = {
  provider: string;
  bytes: number;
};

export type UsageHistoryPoint = {
  timestamp: string;
  totalBytes?: number;
  providers: UsageHistoryProvider[];
};

// ── Static config maps ─────────────────────────────────────────────

export const statusConfig = {
  success: {
    icon: CheckCircle2,
    labelKey: 'backupOverviewContent.success',
    className: 'text-success-ink bg-success/10'
  },
  running: {
    icon: Activity,
    labelKey: 'backupJobList.running',
    className: 'text-primary-ink bg-primary/10'
  },
  failed: {
    icon: XCircle,
    labelKey: 'backupJobList.failed',
    className: 'text-destructive-ink bg-destructive/10'
  },
  // A partial run is a warning-severity outcome in its own right: restorable,
  // but a large share of the data is missing. Kept distinct from the generic
  // `warning` bucket so the dashboard can name what actually happened.
  partial: {
    icon: AlertTriangle,
    labelKey: 'backupJobList.partial',
    className: 'text-warning-ink bg-warning/10'
  },
  // completed_with_errors (#5396) is a milder, distinct degraded outcome from
  // `partial`: a restorable snapshot with some (under-threshold) file
  // failures. Warning severity, never green, and never the same label as
  // `partial` or the generic `warning` bucket.
  completed_with_errors: {
    icon: AlertTriangle,
    labelKey: 'backupJobList.completedWithErrors',
    className: 'text-warning-ink bg-warning/10'
  },
  // Neutral outcomes: a queued run (pending, e.g. a catch-up waiting for its
  // device) and a cancelled run are neither healthy nor a problem.
  pending: {
    icon: Clock,
    labelKey: 'backupJobList.queued',
    className: 'text-muted-foreground bg-muted'
  },
  cancelled: {
    icon: Ban,
    labelKey: 'backupJobList.cancelled',
    className: 'text-muted-foreground bg-muted'
  },
  warning: {
    icon: AlertTriangle,
    labelKey: 'backupJobList.warningLabel',
    className: 'text-warning-ink bg-warning/10'
  }
} as const;

export type StatusConfigKey = keyof typeof statusConfig;

export const statIconMap: Record<string, typeof Database> = {
  total_backups: Database,
  backups: Database,
  success_rate: CheckCircle2,
  success: CheckCircle2,
  storage_used: HardDrive,
  storage: HardDrive,
  devices_covered: ShieldAlert,
  devices: ShieldAlert
};

export const providerColorMap: Record<string, string> = {
  'aws s3': 'bg-success',
  's3': 'bg-success',
  'azure blob': 'bg-primary',
  'azure': 'bg-primary',
  'local vault': 'bg-warning',
  'local': 'bg-warning',
  wasabi: 'bg-[hsl(var(--chart-4,262_80%_50%))]'
};

export const providerStrokeMap: Record<string, string> = {
  'aws s3': 'hsl(var(--success))',
  's3': 'hsl(var(--success))',
  'azure blob': 'hsl(var(--primary))',
  'azure': 'hsl(var(--primary))',
  'local vault': 'hsl(var(--warning))',
  'local': 'hsl(var(--warning))',
  wasabi: 'hsl(var(--chart-4,262 80% 50%))'
};

export const attentionIconMap: Record<string, typeof AlertTriangle> = {
  warning: AlertTriangle,
  critical: XCircle,
  info: HardDrive,
  success: CheckCircle2
};

// ── Helper functions ───────────────────────────────────────────────

export function resolveProviderColor(name: string): string {
  const key = name.toLowerCase();
  return providerColorMap[key] ?? 'bg-primary';
}

export function resolveProviderStroke(name: string): string {
  const key = name.toLowerCase();
  return providerStrokeMap[key] ?? 'hsl(var(--primary))';
}

export function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : null;
}

export function parseUsageHistory(payload: unknown): UsageHistoryPoint[] {
  const root = asRecord(payload);
  const data = asRecord(root?.data);
  const rawPoints = Array.isArray(data?.points)
    ? data.points
    : Array.isArray(root?.points)
      ? root.points
      : [];

  const parsed: UsageHistoryPoint[] = [];

  for (const rawPoint of rawPoints) {
    const point = asRecord(rawPoint);
    if (!point) continue;

    const rawProviders = Array.isArray(point.providers) ? point.providers : [];
    const providers: UsageHistoryProvider[] = [];

    for (const rawProvider of rawProviders) {
      const provider = asRecord(rawProvider);
      if (!provider) continue;

      const providerName = String(provider.provider ?? provider.name ?? '').trim();
      const providerBytes = Number(provider.bytes ?? provider.usedBytes ?? provider.value ?? 0);
      if (!providerName || !Number.isFinite(providerBytes)) continue;

      providers.push({
        provider: providerName,
        bytes: Math.max(0, providerBytes)
      });
    }

    const timestamp = String(point.timestamp ?? point.date ?? '');
    if (!timestamp) continue;

    const totalBytesRaw = Number(point.totalBytes);
    const totalBytes = Number.isFinite(totalBytesRaw)
      ? totalBytesRaw
      : providers.reduce((sum, p) => sum + p.bytes, 0);

    parsed.push({
      timestamp,
      totalBytes: Math.max(0, totalBytes),
      providers
    });
  }

  return parsed;
}

export function formatSeedFiles(point: {
  filesCoveredOnly?: number | null;
  filesCovered?: number | null;
  filesInventoried?: number | null;
  inventoryComplete?: boolean;
}) {
  const covered = point.filesCoveredOnly ?? point.filesCovered ?? 0;
  const total = point.filesInventoried;
  if (!point.inventoryComplete || total == null) return formatNumber(covered);
  return `${formatNumber(Math.min(covered, total))} / ${formatNumber(total)}`;
}

/**
 * The one byte formatter for every backup surface (#9931): binary units
 * (1 KB = 1024 B) and three significant digits, so one snapshot reads the
 * same on the health table, the snapshot browser, the device Restore Points
 * list and the restore wizard. Do not add per-component copies.
 *
 * `missing` is what a null/undefined/non-finite/negative size renders as;
 * each surface keeps its own empty-cell placeholder. Zero is "0 B".
 */
export function formatBytes(bytes: number | null | undefined, missing = '0 B'): string {
  if (bytes == null || !Number.isFinite(bytes) || bytes < 0) return missing;
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unitIndex = 0;

  // Compare against 1023.5 so a value that would round up to "1024 <unit>"
  // is shown as "1.00 <next unit>" instead.
  while (value >= 1023.5 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }

  if (unitIndex === 0) return `${formatNumber(Math.round(value))} B`;
  const precision = value >= 99.95 ? 0 : value >= 9.995 ? 1 : 2;
  return `${formatNumber(value, { minimumFractionDigits: precision, maximumFractionDigits: precision })} ${units[unitIndex]}`;
}

export function formatTime(iso?: string | null): string {
  return formatDateTime(iso, { fallback: '--', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function formatDuration(startedAt?: string | null, completedAt?: string | null): string {
  if (!startedAt) return '--';
  const start = new Date(startedAt).getTime();
  if (Number.isNaN(start)) return '--';
  const end = completedAt ? new Date(completedAt).getTime() : Date.now();
  if (Number.isNaN(end)) return '--';
  const seconds = Math.max(0, Math.floor((end - start) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export function resolveJobDevice(job: BackupJob): string {
  return job.deviceName ?? job.device ?? job.deviceId?.slice(0, 8) ?? '--';
}

export function resolveJobConfig(job: BackupJob): string {
  return job.configName ?? job.config ?? '--';
}

export function resolveJobStarted(job: BackupJob): string {
  return formatTime(job.startedAt) || job.started || '--';
}

export function resolveJobDuration(job: BackupJob): string {
  if (job.startedAt) return formatDuration(job.startedAt, job.completedAt);
  return job.duration ?? '--';
}

export function resolveJobSize(job: BackupJob): string {
  if (typeof job.totalSize === 'number' && job.totalSize > 0) return formatBytes(job.totalSize);
  return job.size ?? '--';
}

export function buildLinePath(values: number[], maxValue: number): string {
  if (values.length === 0) return '';

  return values
    .map((value, index) => {
      const x = values.length === 1 ? 50 : (index / (values.length - 1)) * 100;
      const y = 100 - (value / maxValue) * 100;
      return `${x},${Math.max(0, Math.min(100, y))}`;
    })
    .join(' ');
}
import { formatDateTime } from '@/lib/dateTimeFormat';

const ISO_TIMESTAMP_RE = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/g;

/** Attention-item text is composed server-side with raw ISO timestamps; show them in the user's format (#7213). */
export function localizeIsoTimestamps(text: string): string {
  return text.replace(ISO_TIMESTAMP_RE, (iso) => formatDateTime(iso, { fallback: iso }));
}
