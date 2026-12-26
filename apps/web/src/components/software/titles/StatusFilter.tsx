import type { FilterConditionGroup } from '@breeze/shared';
import { useTranslation } from 'react-i18next';
import { FilterToggle } from '../../shared/FilterToggle';
import type { ListToolbarApi } from '../../shared/list/ObjectList';
import type { PolicyStatus } from './types';

const STATUS_ORDER: readonly PolicyStatus[] = ['no_policy', 'allowed', 'blocked', 'audit'];
const FILTER_FIELD = 'policyStatus';

/** The statuses a list filter selects: only `policyStatus` conditions count, in a stable order, unknown values dropped. */
export function policyStatusesFromFilter(filter: FilterConditionGroup | null): PolicyStatus[] {
  if (!filter) return [];
  const chosen = new Set<string>();
  for (const c of filter.conditions) {
    if (!('field' in c) || c.field !== FILTER_FIELD || !Array.isArray(c.value)) continue;
    for (const v of c.value) chosen.add(String(v));
  }
  return STATUS_ORDER.filter((s) => chosen.has(s));
}

/** Whether the request can say the whole filter: one choice of known statuses, or several of them joined with OR. */
export function isPolicyStatusFilter(filter: FilterConditionGroup): boolean {
  if (filter.conditions.length > 1 && filter.operator !== 'OR') return false;
  return filter.conditions.every(
    (c) =>
      'field' in c && c.field === FILTER_FIELD && c.operator === 'in' && Array.isArray(c.value) && c.value.length > 0 &&
      c.value.every((v) => (STATUS_ORDER as readonly unknown[]).includes(v)),
  );
}

/** The list filter for chosen statuses; none chosen is no filter. */
export function filterForPolicyStatuses(statuses: readonly PolicyStatus[]): FilterConditionGroup | null {
  const ordered = STATUS_ORDER.filter((s) => statuses.includes(s));
  if (ordered.length === 0) return null;
  return { operator: 'AND', conditions: [{ field: FILTER_FIELD, operator: 'in', value: ordered }] };
}

export function StatusFilter({ api }: { api: ListToolbarApi }) {
  const { t } = useTranslation('policies');
  const selected = policyStatusesFromFilter(api.filter);
  const labels: Record<PolicyStatus, string> = {
    no_policy: t('software.softwareInventory.noPolicy'),
    allowed: t('software.softwareInventory.allowed'),
    blocked: t('software.softwareInventory.blocked'),
    audit: t('software.softwareInventory.audit'),
  };
  const toggle = (status: PolicyStatus, on: boolean) =>
    api.setFilter(filterForPolicyStatuses(on ? [...selected, status] : selected.filter((s) => s !== status)));
  return (
    <div
      role="group"
      aria-label={t('software.softwareInventory.policyStatus')}
      className="flex flex-wrap items-center gap-2"
      data-testid="software-titles-status-filter"
    >
      {STATUS_ORDER.map((status) => (
        <FilterToggle
          key={status}
          label={labels[status]}
          checked={selected.includes(status)}
          onChange={(on) => toggle(status, on)}
          data-testid={`software-titles-status-filter-${status}`}
        />
      ))}
    </div>
  );
}
