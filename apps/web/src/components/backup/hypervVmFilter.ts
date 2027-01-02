// What the list of Hyper-V machines can be filtered by. Every machine of the
// organization is in the browser, so the list applies the filter itself.
import type { TFunction } from 'i18next';
import type { FilterCondition, FilterFieldDefinition } from '@breeze/shared';
import type { FilterSupports, QuickFilter } from '../shared/filter/types';
import type { ListQueryState } from '../shared/list/types';
import { asksForKnownValues, meetsValueFilter, valueFilterSupports } from './valueFilter';

type T = TFunction<'backup'>;

export const VM_STATES = ['Running', 'Off', 'Saved', 'Paused', 'Starting', 'Stopping', 'Unknown'] as const;
export type VmState = (typeof VM_STATES)[number];

export function normalizeVmState(state?: string): VmState {
  const wanted = state?.toLowerCase();
  return VM_STATES.find((known) => known.toLowerCase() === wanted) ?? 'Unknown';
}

export const vmStateLabels = (t: T): Record<VmState, string> => ({
  Running: t('backup:hypervDashboard.running'),
  Off: t('backup:hypervDashboard.off'),
  Saved: t('backup:hypervDashboard.saved'),
  Paused: t('backup:hypervDashboard.paused'),
  Starting: t('backup:hypervDashboard.vmState.starting'),
  Stopping: t('backup:hypervDashboard.vmState.stopping'),
  Unknown: t('common:states.unknown'),
});

/** The page adds the hosts to choose from: they are only known once the machines are read. */
export function hypervVmFilterFields(t: T): FilterFieldDefinition[] {
  const own = { category: 'hypervVm', categoryLabel: t('common:stateParts.objects.virtualMachines'), type: 'enum' as const, operators: ['equals' as const, 'in' as const] };
  return [
    { ...own, key: 'state', label: t('backup:hypervDashboard.state'), enumValues: [...VM_STATES], enumLabels: vmStateLabels(t) },
    { ...own, key: 'host', label: t('backup:hypervDashboard.host'), enumValues: [], enumLabels: {} },
  ];
}

export function hypervVmQuickFilters(t: T): QuickFilter[] {
  const labels = vmStateLabels(t);
  return (['Running', 'Off'] as const).map((value) => ({ id: value, label: labels[value], condition: { field: 'state', operator: 'equals', value } }));
}

const isState = (value: unknown): boolean => (VM_STATES as readonly unknown[]).includes(value);
const isId = (value: unknown): boolean => typeof value === 'string' && value !== '';

const isApplicable = (condition: FilterCondition): boolean =>
  (condition.field === 'state' && asksForKnownValues(condition, isState)) || (condition.field === 'host' && asksForKnownValues(condition, isId));

export const hypervVmFilterSupports = (reason: string): FilterSupports => valueFilterSupports(isApplicable, reason);

export interface FilteredVm {
  name: string;
  hostName: string;
  deviceId: string;
  state: string;
}

/** Whether the machine is in the list. The search looks in its name and in its host's. */
export function matchesHypervVm(vm: FilteredVm, { filter, search }: Pick<ListQueryState, 'filter' | 'search'>): boolean {
  const query = search.trim().toLowerCase();
  if (query !== '' && ![vm.name, vm.hostName].some((text) => text.toLowerCase().includes(query))) return false;
  return filter === null || meetsValueFilter(filter, (field) => (field === 'state' ? normalizeVmState(vm.state) : vm.deviceId));
}
