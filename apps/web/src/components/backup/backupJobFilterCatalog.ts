// The fields and one-click filters the backup job list's filter bar offers.
import type { TFunction } from 'i18next';
import type { FilterFieldDefinition } from '@breeze/shared';
import type { QuickFilter } from '../shared/filter/types';

type T = TFunction<'backup'>;

/** In the order the filter offers them. */
export const JOB_STATUSES = ['running', 'failed', 'checkpointed', 'completed', 'completed_with_errors', 'partial', 'queued', 'cancelled'] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];

export const jobStatusLabels = (t: T): Record<JobStatus, string> => ({
  running: t('backup:backupJobList.running'),
  failed: t('backup:backupJobList.failed'),
  checkpointed: t('backup:seedJobs.checkpointed'),
  completed: t('backup:backupJobList.completed'),
  completed_with_errors: t('backup:backupJobList.completedWithErrors'),
  partial: t('backup:backupJobList.partial'),
  queued: t('backup:backupJobList.queued'),
  cancelled: t('backup:backupJobList.cancelled'),
});

/** What a backup job can be filtered by. `BackupJobFilterBar` gives the devices and configurations to choose from. */
export function backupJobFilterFields(t: T): FilterFieldDefinition[] {
  const own = { category: 'backupJob', categoryLabel: t('backup:backupJobFilters.category') };
  return [
    {
      ...own, key: 'status', label: t('backup:backupJobList.status'), type: 'enum', operators: ['equals', 'in'],
      enumValues: [...JOB_STATUSES], enumLabels: jobStatusLabels(t),
    },
    // Text fields, so that adding one waits for a choice instead of taking the first. The value of a device is its id, that of a configuration its name.
    { ...own, key: 'device', label: t('backup:backupJobList.device'), type: 'string', operators: ['equals'] },
    { ...own, key: 'config', label: t('backup:backupJobList.config'), type: 'string', operators: ['equals'] },
  ];
}

/** What needs a look comes first. */
const QUICK: readonly JobStatus[] = ['failed', 'partial', 'running'];

export function backupJobQuickFilters(t: T): QuickFilter[] {
  const labels = jobStatusLabels(t);
  return QUICK.map((value) => ({ id: value, label: labels[value], condition: { field: 'status', operator: 'equals', value } }));
}
