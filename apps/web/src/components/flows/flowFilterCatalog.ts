// What the Flows list can be filtered by. GET /flows takes one `status` and no
// search, so a filter is one condition: the status is one of the four.
import type { TFunction } from 'i18next';
import type { FilterConditionGroup, FilterFieldDefinition } from '@breeze/shared';
import { isGroup } from '../shared/filter/filterGroup';
import type { FilterSupports, QuickFilter } from '../shared/filter/types';
import { EMPTY_LIST_HASH_STATE, parseListHash, writeListHash } from '../shared/list/useListHashState';
import type { FlowStatus } from './api';

type T = TFunction<'flows'>;
type Entry = FilterConditionGroup['conditions'][number];

const STATUS = 'status';
const FLOW_STATUSES = ['draft', 'enabled', 'paused', 'disabled'] as const satisfies readonly FlowStatus[];

const statusLabel = (t: T, status: FlowStatus): string => t(/* i18n-dynamic */ `flows:status.${status}`);

export function flowFilterFields(t: T): FilterFieldDefinition[] {
  return [
    {
      key: STATUS,
      label: t('flows:list.status'),
      category: 'flow',
      categoryLabel: t('flows:title'),
      type: 'enum',
      operators: ['equals'],
      enumValues: [...FLOW_STATUSES],
      enumLabels: Object.fromEntries(FLOW_STATUSES.map((s) => [s, statusLabel(t, s)])),
    },
  ];
}

export const flowQuickFilters = (t: T): QuickFilter[] =>
  FLOW_STATUSES.map((s) => ({ id: s, label: statusLabel(t, s), condition: { field: STATUS, operator: 'equals', value: s } }));

/** The status a condition asks for, or null when the endpoint cannot be asked for it. */
function statusOf(entry: Entry | undefined): FlowStatus | null {
  if (!entry || isGroup(entry) || entry.field !== STATUS || entry.operator !== 'equals') return null;
  return FLOW_STATUSES.find((s) => s === entry.value) ?? null;
}

const severalStatuses = (entry: Entry): boolean =>
  !isGroup(entry) && entry.field === STATUS && entry.operator === 'in' && Array.isArray(entry.value) && entry.value.length > 1;

/** One rule for what the bar offers and what the list accepts. */
export function flowFilterSupports(t: T): FilterSupports {
  return (filter) => {
    const unsupported: Array<{ path: number[]; reason: string }> = [];
    let taken = false;
    const walk = (entry: Entry, path: number[]): void => {
      if (isGroup(entry)) entry.conditions.forEach((c, i) => walk(c, [...path, i]));
      else if (severalStatuses(entry)) unsupported.push({ path, reason: t('flows:flowFilters.refused.oneStatus') });
      else if (path.length > 1 || statusOf(entry) === null) unsupported.push({ path, reason: t('flows:flowFilters.refused.notHere') });
      else if (taken) unsupported.push({ path, reason: t('flows:flowFilters.refused.oneStatus') });
      else taken = true;
    };
    filter.conditions.forEach((entry, i) => walk(entry, [i]));
    return unsupported.length === 0 ? { ok: true } : { ok: false, unsupported };
  };
}

/** The `status` of the request, for a filter that `flowFilterSupports` takes. */
export const flowStatusOf = (filter: FilterConditionGroup | null): FlowStatus | undefined =>
  statusOf(filter?.conditions[0]) ?? undefined;

/**
 * What stays of the hash when the header switches the organization: a status,
 * the order and the page size mean the same everywhere. The page number counts
 * the rows of the organization before, so it goes.
 */
export function orgAgnosticFlowsHash(hash: string): string {
  const { filter, unreadableFilter, sort, pageSize } = parseListHash(hash);
  return writeListHash('', { ...EMPTY_LIST_HASH_STATE, filter, unreadableFilter, sort, pageSize });
}
