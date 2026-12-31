import type { TFunction } from 'i18next';
import type { FilterFieldDefinition } from '@breeze/shared';
import type { RestorePointBadgeOutcome } from '../restorePoints/RestorePointBadge';
import { PATCH_CHIP } from './patchChips';

export type PatchResult = {
  id?: string;
  installId?: string;
  name?: string;
  title?: string;
  kb?: string;
  externalId?: string;
  /** The only name of a download. */
  patchId?: string;
  /** `installed`, `skipped`, `failed` or `rolled_back`; a download has `success` in its place. */
  status?: string;
  success?: boolean;
  rebootRequired?: boolean;
  errorMessage?: string;
  /** Why the device left the update out (`UPDATE_SKIPS`), and the same in the device's own English words. */
  skipReason?: string;
  message?: string;
};

type HistoryResult = {
  /** The word the server or the device ended with: `timeout` stands here, while the operation itself is stored as failed. */
  status?: string;
  /** What the route does not lift out of the device's answer. */
  stdout?: { skippedCount?: number; downloadedCount?: number; warning?: string; thirdPartyScanFailure?: string } | string | null;
  installedCount?: number;
  failedCount?: number;
  scannedCount?: number;
  pendingCount?: number;
  rebootRequired?: boolean;
  // #4759 W08: the System Restore outcome the agent reported, stored verbatim on the command result.
  restorePoint?: RestorePointBadgeOutcome;
  results?: PatchResult[];
  errorMessage?: string;
  /** Why the server ended the operation: a cancel, or an operation that was never delivered. */
  reason?: string;
};

export type PatchHistoryEntry = {
  id: string;
  type: string;
  status: string;
  createdAt: string;
  completedAt?: string | null;
  result?: HistoryResult | null;
  createdBy?: string | null;
  createdByEmail?: string | null;
};

type T = TFunction<'patches'>;

/** The operation in words; one that this page does not know keeps its own name. */
export function operationName(t: T, type: string): string {
  switch (type.toLowerCase()) {
    case 'install_patches': case 'software_update': case 'install': return t('patches:patchInstallHistory.operationTypes.install');
    case 'patch_scan': case 'scan_patches': case 'scan': return t('patches:patchInstallHistory.operationTypes.scan');
    case 'rollback_patches': case 'rollback': return t('patches:patchInstallHistory.operationTypes.rollback');
    case 'download_patches': return t('patches:patchInstallHistory.operationTypes.download');
    default: return type;
  }
}

/**
 * What became of the operation. The server stores one that nobody answered as
 * `failed` and says what happened in the result.
 */
export function operationStatus({ status, result }: PatchHistoryEntry): string {
  if (status !== 'failed' || result?.status !== 'timeout') return status.toLowerCase();
  if (result.reason === 'operator_marked_failed') return 'markedFailed';
  return NEVER_DELIVERED.has(result.reason ?? '') ? 'notDelivered' : 'timeout';
}
const NEVER_DELIVERED: ReadonlySet<string> = new Set(['not_delivered_before_deadline', 'delivery_refused', 'delivery_deferred']);

const STATUS_CHIP: Readonly<Record<string, string>> = {
  completed: PATCH_CHIP.good,
  failed: PATCH_CHIP.bad,
  markedFailed: PATCH_CHIP.bad,
  timeout: PATCH_CHIP.warn,
  notDelivered: PATCH_CHIP.warn,
  sent: PATCH_CHIP.info,
  running: PATCH_CHIP.info,
};
export const operationChip = (entry: PatchHistoryEntry): string => STATUS_CHIP[operationStatus(entry)] ?? PATCH_CHIP.neutral;

export function operationStatusText(t: T, entry: PatchHistoryEntry): string {
  const labels: Record<string, string> = {
    completed: t('patches:patchInstallHistory.status.completed'),
    failed: t('patches:patchInstallHistory.status.failed'),
    markedFailed: t('patches:patchInstallHistory.status.markedFailed'),
    pending: t('patches:patchInstallHistory.status.pending'),
    sent: t('patches:patchInstallHistory.status.sent'),
    running: t('patches:patchInstallHistory.status.running'),
    timeout: t('patches:patchInstallHistory.status.timeout'),
    notDelivered: t('patches:patchInstallHistory.status.notDelivered'),
    cancelled: t('patches:patchInstallHistory.status.cancelled'),
  };
  return labels[operationStatus(entry)] ?? t('patches:patchInstallHistory.status.unknownNamed', { status: entry.status });
}

/**
 * What the server can filter the history by: the stored word. No operation is
 * stored as `timeout` any more, so it is not offered; `failed` finds those too.
 */
export const HISTORY_FILTER_VALUES = {
  type: ['install', 'scan', 'rollback'],
  status: ['completed', 'failed', 'pending'],
} as const;

/** What each value of the status filter finds. */
export const historyFilterStatusLabels = (t: T): Record<(typeof HISTORY_FILTER_VALUES)['status'][number], string> => ({
  completed: t('patches:patchInstallHistory.status.completed'),
  failed: t('patches:patchInstallHistory.filterFailed'),
  pending: t('patches:patchInstallHistory.status.pending'),
});

export function patchOperationFilterFields(t: T): FilterFieldDefinition[] {
  const base = { category: 'patchOperation', categoryLabel: t('patches:patchInstallHistory.object'), type: 'enum', operators: ['equals'] } as const;
  return [
    {
      ...base, operators: ['equals'], key: 'type', label: t('patches:patchInstallHistory.table.operation'), enumValues: [...HISTORY_FILTER_VALUES.type],
      enumLabels: Object.fromEntries(HISTORY_FILTER_VALUES.type.map((type) => [type, operationName(t, type)])),
    },
    {
      ...base, operators: ['equals'], key: 'status', label: t('patches:patchInstallHistory.table.status'), enumValues: [...HISTORY_FILTER_VALUES.status],
      enumLabels: historyFilterStatusLabels(t),
    },
  ];
}

export const isScan = (entry: PatchHistoryEntry): boolean => entry.type.toLowerCase().includes('scan');
export const isRollback = (entry: PatchHistoryEntry): boolean => entry.type.toLowerCase().includes('rollback');

export const isInProgress = (entry: PatchHistoryEntry): boolean => ['pending', 'sent', 'running'].includes(entry.status);

/** How long the operation took, or null while that is not known. */
export function durationText(t: T, { createdAt, completedAt }: PatchHistoryEntry): string | null {
  if (!createdAt || !completedAt) return null;
  const seconds = Math.max(0, Math.round((Date.parse(completedAt) - Date.parse(createdAt)) / 1000));
  if (Number.isNaN(seconds)) return null;
  if (seconds < 1) return t('patches:patchInstallHistory.duration.lessThanSecond');
  if (seconds < 60) return t('patches:patchInstallHistory.duration.seconds', { count: seconds });
  return t('patches:patchInstallHistory.duration.minutesSeconds', { minutes: Math.floor(seconds / 60), seconds: seconds % 60 });
}

/** How many updates the operation was about. For a scan: those it found missing, not those already installed. */
export function patchCount(entry: PatchHistoryEntry): number | null {
  const { result } = entry;
  if (!result) return null;
  if (isScan(entry)) return result.pendingCount ?? result.scannedCount ?? null;
  if (result.results && result.results.length > 0) return result.results.length;
  const total = (result.installedCount ?? 0) + (result.failedCount ?? 0);
  return total > 0 ? total : result.scannedCount ?? result.pendingCount ?? null;
}

const withKb = (kb: string): string => (kb.toUpperCase().startsWith('KB') ? kb.toUpperCase() : `KB${kb}`);

export function updateName(t: T, patch: PatchResult): string {
  return patch.name || patch.title || (patch.kb && withKb(patch.kb)) || patch.installId || patch.externalId || patch.patchId || t('patches:patchInstallHistory.unknownPatch');
}

export function updateKb(patch: PatchResult): string | null {
  const kb = (patch.kb ?? '').trim();
  return kb ? withKb(kb) : (patch.name || patch.title || '').match(/kb\d{4,8}/i)?.[0].toUpperCase() ?? null;
}

/** What the device said beside its lists; it is an object once the route has read it. */
export const deviceAnswer = ({ result }: PatchHistoryEntry) => (typeof result?.stdout === 'object' && result.stdout !== null ? result.stdout : {});

export const UPDATE_STATES = ['failed', 'other', 'skipped', 'downloaded', 'rolledBack', 'installed'] as const;
export type UpdateState = (typeof UPDATE_STATES)[number];

/** What became of one update of the operation. `other` keeps the word that the device sent. */
export function updateState(patch: PatchResult, entry: PatchHistoryEntry): UpdateState {
  const status = (patch.status ?? '').toLowerCase();
  if (status === '' && patch.success !== undefined) {
    if (!patch.success) return 'failed';
    return entry.type.toLowerCase().includes('download') ? 'downloaded' : isRollback(entry) ? 'rolledBack' : 'installed';
  }
  if (['failed', 'error'].includes(status)) return 'failed';
  if (status === 'skipped') return 'skipped';
  if (status === 'rolled_back') return 'rolledBack';
  if (['installed', 'success', 'completed'].includes(status)) return isRollback(entry) ? 'rolledBack' : 'installed';
  return 'other';
}

/** The reasons for which a device leaves an update out (agent/internal/patching/types.go). */
export const UPDATE_SKIPS: ReadonlySet<string> = new Set(['already_current', 'already_installed', 'not_offered', 'version_held', 'version_unreadable']);

/** Why the update failed or was left out; null when there is nothing to say. */
export function updateNote(t: T, patch: PatchResult, entry: PatchHistoryEntry): string | null {
  const state = updateState(patch, entry);
  if (state === 'failed') return patch.errorMessage || patch.message || null;
  if (state !== 'skipped') return patch.errorMessage || null;
  if (patch.skipReason && UPDATE_SKIPS.has(patch.skipReason)) return t(/* i18n-dynamic */ `patches:patchInstallHistory.updateSkips.${patch.skipReason}`);
  return patch.message || patch.skipReason || null;
}
