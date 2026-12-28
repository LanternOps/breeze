// The Devices list state a device group cannot hold (#13184 W3b, spec §4.2).
// A group stores a rule; the VPN facet, sort, column choice and page size are
// list state outside the rule. Save as group names the ones that are active
// under "Not saved with the group". A search and a device class without agents
// are not named here: they block saving (DeviceFilterToolbar, #15696).
import type { FilterCondition, FilterConditionGroup } from '@breeze/shared';
import type { ListFilters } from './deviceListFilters';
import { readSortFromHash } from './deviceListSort';
import {
  COLUMN_IDS,
  DEFAULT_VISIBLE_COLUMNS,
  isColumnLocked,
  readColumnVisibility,
} from './columnVisibility';
import { DEFAULT_PAGE_SIZE, readPageSizePreference } from './pageSizePreference';

export type NotSavedListState = 'vpn' | 'sort' | 'columns' | 'pageSize';

/** A part of the rule that a group reads differently from the list. */
export type GroupReading = 'maintenance' | 'acknowledgedAlerts';

export interface ListStateInput {
  listFilters: ListFilters;
  /** The page's URL hash, where the list keeps its sort. */
  hash: string;
}

function columnsChanged(): boolean {
  const visible = readColumnVisibility();
  const defaults = new Set([...DEFAULT_VISIBLE_COLUMNS, ...COLUMN_IDS.filter(isColumnLocked)]);
  if (visible.size !== defaults.size) return true;
  for (const id of visible) if (!defaults.has(id)) return true;
  return false;
}

/** The active list state outside the rule, in display order. */
export function activeListStateNotSaved({ listFilters, hash }: ListStateInput): NotSavedListState[] {
  const active: NotSavedListState[] = [];
  if ((listFilters.vpn ?? 'all') !== 'all') active.push('vpn');
  if (readSortFromHash(hash) !== null) active.push('sort');
  if (columnsChanged()) active.push('columns');
  if (readPageSizePreference(DEFAULT_PAGE_SIZE) !== DEFAULT_PAGE_SIZE) active.push('pageSize');
  return active;
}

/** Statuses the list shows as maintenance while the device's maintenance lease runs. */
const SHOWN_AS_MAINTENANCE = ['online', 'offline', 'updating', 'pending'];

function acceptsStatus({ operator, value }: FilterCondition, status: string): boolean {
  const values: unknown[] = Array.isArray(value) ? value : [value];
  const named = values.includes(status);
  return operator === 'notEquals' || operator === 'notIn' ? !named : named;
}

function groupReadsWider(condition: FilterCondition): GroupReading | null {
  if (condition.field === 'status') {
    return !acceptsStatus(condition, 'maintenance') && SHOWN_AS_MAINTENANCE.some((status) => acceptsStatus(condition, status))
      ? 'maintenance'
      : null;
  }
  if (condition.field === 'alerts.critical') {
    const no = condition.value === false || condition.value === 'no' || condition.value === 'false';
    return (condition.operator === 'notEquals') !== no ? 'acknowledgedAlerts' : null;
  }
  return null;
}

/**
 * Where a group made from this rule can hold devices that the list left out,
 * because the list reads two catalog fields its own way (the API's
 * `deviceListQuery/listFields.ts`): a device whose maintenance lease runs is
 * listed as in maintenance, and an acknowledged alert is still open. A group
 * reads the stored status, and active alerts only. The dialogs name it.
 */
export function readDifferentlyByGroup(rule: FilterConditionGroup | null): GroupReading[] {
  const found = new Set<GroupReading>();
  const visit = (group: FilterConditionGroup) => {
    for (const condition of group.conditions) {
      if ('conditions' in condition) {
        visit(condition as FilterConditionGroup);
        continue;
      }
      const reading = groupReadsWider(condition as FilterCondition);
      if (reading) found.add(reading);
    }
  };
  if (rule) visit(rule);
  return [...found];
}

export function notSavedLabel(t: (key: string) => string, key: NotSavedListState | GroupReading): string {
  switch (key) {
    case 'maintenance':
      return t('devices:deviceGroupMenu.notSaved.maintenance');
    case 'acknowledgedAlerts':
      return t('devices:deviceGroupMenu.notSaved.acknowledgedAlerts');
    case 'vpn':
      return t('devices:deviceGroupMenu.notSaved.vpn');
    case 'sort':
      return t('devices:deviceGroupMenu.notSaved.sort');
    case 'columns':
      return t('devices:deviceGroupMenu.notSaved.columns');
    case 'pageSize':
      return t('devices:deviceGroupMenu.notSaved.pageSize');
  }
}
