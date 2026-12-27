// What the titles list can be asked for, and how its filter says it. One rule
// for the bar (what it offers) and the source (what it loads).
import type { FilterConditionGroup } from '@breeze/shared';
import { i18n } from '../../../lib/i18n';
import { isGroup } from '../../shared/filter/filterGroup';
import type { FilterSupports } from '../../shared/filter/types';
import type { PolicyStatus } from './types';

export const POLICY_STATUS_FIELD = 'policyStatus';
export const POLICY_STATUSES: readonly PolicyStatus[] = ['no_policy', 'allowed', 'blocked', 'audit'];

/** The statuses a filter the list takes selects, in a stable order. */
export function policyStatusesFromFilter(filter: FilterConditionGroup | null): PolicyStatus[] {
  const chosen = new Set(
    (filter?.conditions ?? []).flatMap((c) =>
      !isGroup(c) && c.field === POLICY_STATUS_FIELD && Array.isArray(c.value) ? c.value.map(String) : [],
    ),
  );
  return POLICY_STATUSES.filter((s) => chosen.has(s));
}

/** The list filter for chosen statuses; none chosen is no filter. */
export function filterForPolicyStatuses(statuses: readonly PolicyStatus[]): FilterConditionGroup | null {
  const ordered = POLICY_STATUSES.filter((s) => statuses.includes(s));
  if (ordered.length === 0) return null;
  return { operator: 'AND', conditions: [{ field: POLICY_STATUS_FIELD, operator: 'in', value: ordered }] };
}

const isStatusChoice = (value: unknown): boolean =>
  Array.isArray(value) && value.length > 0 && value.every((v) => (POLICY_STATUSES as readonly unknown[]).includes(v));

/** The request says one choice of known statuses, or several of them joined with OR. Anything else holds the list. */
export const supportsSoftwareTitleFilter: FilterSupports = (group) => {
  const unsupported: Array<{ path: number[]; reason: string }> = [];
  let choices = 0;
  group.conditions.forEach((entry, i) => {
    const refuse = (reason: string) => unsupported.push({ path: [i], reason });
    if (isGroup(entry) || entry.field !== POLICY_STATUS_FIELD) refuse(i18n.t('policies:inventoryFilters.refused.notHere'));
    else if (entry.operator !== 'in' || !isStatusChoice(entry.value)) refuse(i18n.t('policies:inventoryFilters.refused.value'));
    else if (++choices > 1 && group.operator !== 'OR') refuse(i18n.t('policies:inventoryFilters.refused.twice'));
  });
  return unsupported.length === 0 ? { ok: true } : { ok: false, unsupported };
};

/** Choices joined with OR as the one choice they are, so the bar shows and edits them as one. Any other filter as it is. */
export function asOneChoice(filter: FilterConditionGroup | null): FilterConditionGroup | null {
  if (!filter || filter.conditions.length < 2 || !supportsSoftwareTitleFilter(filter).ok) return filter;
  return filterForPolicyStatuses(policyStatusesFromFilter(filter));
}
