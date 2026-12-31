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
  status?: string;
  rebootRequired?: boolean;
  errorMessage?: string;
};

type HistoryResult = {
  installedCount?: number;
  failedCount?: number;
  scannedCount?: number;
  pendingCount?: number;
  rebootRequired?: boolean;
  // #4759 W08: the System Restore outcome the agent reported, stored verbatim on the command result.
  restorePoint?: RestorePointBadgeOutcome;
  results?: PatchResult[];
  errorMessage?: string;
  /** Why the server cancelled the operation before it was sent. */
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

const STATUS_CHIP: Readonly<Record<string, string>> = {
  completed: PATCH_CHIP.good,
  failed: PATCH_CHIP.bad,
  timeout: PATCH_CHIP.warn,
  sent: PATCH_CHIP.info,
  running: PATCH_CHIP.info,
};
export const operationChip = (status: string): string => STATUS_CHIP[status.toLowerCase()] ?? PATCH_CHIP.neutral;

export const operationStatusLabels = (t: T): Record<string, string> => ({
  completed: t('patches:patchInstallHistory.status.completed'),
  failed: t('patches:patchInstallHistory.status.failed'),
  pending: t('patches:patchInstallHistory.status.pending'),
  sent: t('patches:patchInstallHistory.status.sent'),
  running: t('patches:patchInstallHistory.status.running'),
  timeout: t('patches:patchInstallHistory.status.timeout'),
  cancelled: t('patches:patchInstallHistory.status.cancelled'),
});

export const operationStatusText = (t: T, status: string): string =>
  operationStatusLabels(t)[status.toLowerCase()] ?? t('patches:patchInstallHistory.status.unknownNamed', { status });

/** What the server can filter the history by. */
export const HISTORY_FILTER_VALUES = {
  type: ['install', 'scan', 'rollback'],
  status: ['completed', 'failed', 'pending', 'timeout'],
} as const;

export function patchOperationFilterFields(t: T): FilterFieldDefinition[] {
  const field = (key: 'type' | 'status', label: string, labelOf: (value: string) => string): FilterFieldDefinition => ({
    key, label, category: 'patchOperation', categoryLabel: t('patches:patchInstallHistory.object'), type: 'enum', operators: ['equals'],
    enumValues: [...HISTORY_FILTER_VALUES[key]], enumLabels: Object.fromEntries(HISTORY_FILTER_VALUES[key].map((value) => [value, labelOf(value)])),
  });
  return [
    field('type', t('patches:patchInstallHistory.table.operation'), (type) => operationName(t, type)),
    field('status', t('patches:patchInstallHistory.table.status'), (status) => operationStatusText(t, status)),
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
  return patch.name || patch.title || (patch.kb && withKb(patch.kb)) || patch.installId || t('patches:patchInstallHistory.unknownPatch');
}

export function updateKb(patch: PatchResult): string | null {
  const kb = (patch.kb ?? '').trim();
  return kb ? withKb(kb) : (patch.name || patch.title || '').match(/kb\d{4,8}/i)?.[0].toUpperCase() ?? null;
}

/** What became of one update. `other` keeps the word that the device sent. */
export function updateState(patch: PatchResult): 'failed' | 'other' | 'installed' {
  const status = (patch.status ?? '').toLowerCase();
  if (['failed', 'error'].includes(status)) return 'failed';
  return ['installed', 'success', 'completed'].includes(status) ? 'installed' : 'other';
}
