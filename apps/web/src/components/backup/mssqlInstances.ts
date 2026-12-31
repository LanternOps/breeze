// The SQL Server instances of the SQL Server tab: their types, their names, and
// what the list can be filtered by. Every instance of the organization is in the browser.
import type { TFunction } from 'i18next';
import type { FilterFieldDefinition } from '@breeze/shared';
import type { FilterSupports, QuickFilter } from '../shared/filter/types';
import type { ListQueryState } from '../shared/list/types';
import { asksForKnownValues, meetsValueFilter, valueFilterSupports } from './valueFilter';

type T = TFunction<['backup', 'common']>;

export type MssqlDatabase = {
  name: string;
  recoveryModel: string;
  sizeMb?: number | null;
  tdeEnabled?: boolean;
};

export type MssqlInstance = {
  id: string;
  deviceId: string;
  /** Display name of the device, else its hostname. Absent on an older API. */
  deviceName?: string | null;
  instanceName: string;
  version?: string | null;
  edition?: string | null;
  port?: number | null;
  status: string;
  databases: MssqlDatabase[];
};

export type MssqlNotice = {
  tone: 'success' | 'info' | 'warning' | 'error';
  text: string;
  /** The outcome is not known here; the backup jobs say what became of it. `id` when the server named the job. */
  jobs?: { id: string | null };
};

export const nameOfDevice = (instance: MssqlInstance, t: T): string =>
  instance.deviceName || t('backup:bareMetalRecovery.subject.unnamedDevice', { id: instance.deviceId.slice(0, 8) });

/** One database of one instance, as the running backups and their outcomes are kept. */
export const backupKeyOf = (instanceId: string, database: string) => `${instanceId}:${database}`;
export const isBackupOf = (instanceId: string) => (key: string): boolean => key.startsWith(`${instanceId}:`);

const INSTANCE_STATUSES = ['online', 'offline', 'unknown'] as const;
export type InstanceStatus = (typeof INSTANCE_STATUSES)[number];

export function instanceStatusOf({ status }: Pick<MssqlInstance, 'status'>): InstanceStatus {
  const value = status?.toLowerCase();
  if (value === 'online' || value === 'running') return 'online';
  return value === 'offline' || value === 'stopped' ? 'offline' : 'unknown';
}

export const instanceStatusLabels = (t: T): Record<InstanceStatus, string> => ({
  online: t('common:states.online'),
  offline: t('common:states.offline'),
  unknown: t('common:states.unknown'),
});

export const instanceFilterFields = (t: T): FilterFieldDefinition[] => [{
  key: 'status', label: t('backup:mssqlDashboard.status'), category: 'mssqlInstance', categoryLabel: t('backup:mssqlDashboard.partInstances'),
  type: 'enum', operators: ['equals', 'in'], enumValues: [...INSTANCE_STATUSES], enumLabels: instanceStatusLabels(t),
}];

export function instanceQuickFilters(t: T): QuickFilter[] {
  const labels = instanceStatusLabels(t);
  return (['online', 'offline'] as const).map((value) => ({ id: value, label: labels[value], condition: { field: 'status', operator: 'equals', value } }));
}

const isStatus = (value: unknown): boolean => (INSTANCE_STATUSES as readonly unknown[]).includes(value);
export const instanceFilterSupports = (reason: string): FilterSupports =>
  valueFilterSupports((condition) => condition.field === 'status' && asksForKnownValues(condition, isStatus), reason);

/** Whether the instance is in the list. The search looks in its name, version and edition. */
export function matchesInstance(instance: MssqlInstance, { filter, search }: Pick<ListQueryState, 'filter' | 'search'>): boolean {
  const query = search.trim().toLowerCase();
  const texts = [instance.instanceName, instance.version, instance.edition];
  if (query !== '' && !texts.some((text) => text?.toLowerCase().includes(query))) return false;
  return filter === null || meetsValueFilter(filter, () => instanceStatusOf(instance));
}
