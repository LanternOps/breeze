// The patches list's filter: which filters the list takes, and how the API is
// asked for one. What it leaves is the server's to say.
import type { FilterCondition, FilterConditionGroup, FilterOperator } from '@breeze/shared';
import { conditionIsComplete } from '@/lib/filterConditionCompleteness';
import { isGroup } from '../shared/filter/filterGroup';
import type { FilterSupports } from '../shared/filter/types';
import type { Patch, PatchApprovalStatus, PatchSeverity } from './PatchList';

type Entry = FilterConditionGroup['conditions'][number];
type Translate = (key: string) => string;

export const PATCH_SEVERITIES: readonly PatchSeverity[] = ['critical', 'important', 'moderate', 'low', 'unrated'];
export const PATCH_STATUSES: readonly PatchApprovalStatus[] = ['pending', 'approved', 'declined', 'deferred'];
export const PATCH_OSES = ['windows', 'macos', 'linux', 'unknown'] as const;
/** `patch_source` in the API. */
export const PATCH_SOURCES = ['microsoft', 'apple', 'linux', 'third_party', 'custom'] as const;
export const PATCH_FILTER_OPERATORS: readonly FilterOperator[] = ['equals', 'notEquals', 'in', 'notIn'];

/**
 * The listed ring's own rules approve it. Not the same as an approval: Deploy
 * takes only patches a person approved, the ring's go with the scheduled run.
 */
export const isApprovedByRing = (patch: Pick<Patch, 'approvalStatus' | 'approvedByRing'>): boolean => patch.approvalStatus === 'pending' && patch.approvedByRing === true;
/** The status a row stands for in the filter and the sort. */
export const listedStatus = (patch: Pick<Patch, 'approvalStatus' | 'approvedByRing'>): PatchApprovalStatus => (isApprovedByRing(patch) ? 'approved' : patch.approvalStatus);

/** Each field the list can be filtered by, with the values it knows. */
const FIELDS = new Map<string, readonly string[]>([
  ['severity', PATCH_SEVERITIES],
  ['status', PATCH_STATUSES],
  ['os', PATCH_OSES],
  ['source', PATCH_SOURCES],
]);

function refusal(t: Translate, condition: FilterCondition): string | null {
  const values = FIELDS.get(condition.field);
  if (!values) return t('patches:patchFilters.refused.field');
  if (!PATCH_FILTER_OPERATORS.includes(condition.operator)) return t('patches:patchFilters.refused.operator');
  if (!conditionIsComplete(condition)) return t('common:filterBar.noValue');
  const list = condition.operator === 'in' || condition.operator === 'notIn';
  const known = (value: unknown) => typeof value === 'string' && values.includes(value);
  const valid = list ? Array.isArray(condition.value) && (condition.value as unknown[]).every(known) : known(condition.value);
  return valid ? null : t('patches:patchFilters.refused.value');
}

/** Whether the list can apply the whole filter; one rule for what the bar offers and what the list shows. */
export const patchListFilterSupports = (t: Translate): FilterSupports => (filter) => {
  const unsupported: Array<{ path: number[]; reason: string }> = [];
  const walk = (group: FilterConditionGroup, path: number[]) =>
    group.conditions.forEach((entry, i) => {
      if (isGroup(entry)) return walk(entry, [...path, i]);
      const reason = refusal(t, entry);
      if (reason) unsupported.push({ path: [...path, i], reason });
    });
  walk(filter, []);
  return unsupported.length === 0 ? { ok: true } : { ok: false, unsupported };
};

export const sourceIs = (source: string): FilterCondition => ({ field: 'source', operator: 'equals', value: source });

/** The API's own words, where they are not the page's. */
const API_FIELD: Partial<Record<string, string>> = { status: 'approvalStatus' };
const API_VALUE: Partial<Record<string, Partial<Record<string, string>>>> = { severity: { unrated: 'unknown' }, status: { declined: 'rejected' } };

/**
 * The filter as the patches routes take it, or null when it leaves every patch.
 * The API refuses a group without conditions, which here leaves everything: it
 * goes, and an "any of" that has one goes whole.
 */
export function patchFilterForApi(filter: FilterConditionGroup | null): FilterConditionGroup | null {
  if (filter === null) return null;
  const conditions: Entry[] = [];
  for (const entry of filter.conditions) {
    if (isGroup(entry)) {
      const inner = patchFilterForApi(entry);
      if (inner) conditions.push(inner);
      else if (filter.operator === 'OR') return null;
      continue;
    }
    const word = (value: unknown) => API_VALUE[entry.field]?.[String(value)] ?? value;
    conditions.push({
      field: API_FIELD[entry.field] ?? entry.field,
      operator: entry.operator,
      value: Array.isArray(entry.value) ? [...new Set(entry.value.map(word))] : word(entry.value),
    } as FilterCondition);
  }
  return conditions.length === 0 ? null : { operator: filter.operator, conditions };
}
