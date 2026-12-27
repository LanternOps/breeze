// What the patches list's filter and search mean. The page has the whole
// catalog, so both are applied to the loaded patches here, not by the API.
import type { FilterCondition, FilterConditionGroup, FilterOperator } from '@breeze/shared';
import { conditionIsComplete } from '@/lib/filterConditionCompleteness';
import { isGroup, withCondition, type HoldsOne } from '../shared/filter/filterGroup';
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
export const isApprovedByRing = (patch: Patch): boolean => patch.approvalStatus === 'pending' && patch.approvedByRing === true;
/** The status a row stands for in the filter and the sort. */
export const listedStatus = (patch: Patch): PatchApprovalStatus => (isApprovedByRing(patch) ? 'approved' : patch.approvalStatus);

/** Each field the list can be filtered by: the values it knows, and the one a patch has. */
const FIELDS = new Map<string, { values: readonly string[]; of(patch: Patch): string }>([
  ['severity', { values: PATCH_SEVERITIES, of: (patch) => patch.severity }],
  ['status', { values: PATCH_STATUSES, of: listedStatus }],
  // A row holds the name it shows ("macOS").
  ['os', { values: PATCH_OSES, of: (patch) => patch.os.toLowerCase() }],
  ['source', { values: PATCH_SOURCES, of: (patch) => patch.source }],
]);

function refusal(t: Translate, condition: FilterCondition): string | null {
  const field = FIELDS.get(condition.field);
  if (!field) return t('patches:patchFilters.refused.field');
  if (!PATCH_FILTER_OPERATORS.includes(condition.operator)) return t('patches:patchFilters.refused.operator');
  if (!conditionIsComplete(condition)) return t('common:filterBar.noValue');
  const list = condition.operator === 'in' || condition.operator === 'notIn';
  const known = (value: unknown) => typeof value === 'string' && field.values.includes(value);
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

function meets(patch: Patch, entry: Entry): boolean {
  if (isGroup(entry)) {
    if (entry.conditions.length === 0) return true;
    return entry.operator === 'OR' ? entry.conditions.some((c) => meets(patch, c)) : entry.conditions.every((c) => meets(patch, c));
  }
  const value = FIELDS.get(entry.field)?.of(patch);
  switch (entry.operator) {
    case 'equals': return value === entry.value;
    case 'notEquals': return value !== entry.value;
    case 'in': return (entry.value as string[]).includes(value!);
    case 'notIn': return !(entry.value as string[]).includes(value!);
    // `patchListFilterSupports` refuses the filter before it comes here.
    default: return false;
  }
}

/** Whether the patch is among the rows of `filter`, one that `patchListFilterSupports` takes. */
export const matchesPatchFilter = (patch: Patch, filter: FilterConditionGroup | null): boolean => filter === null || meets(patch, filter);

/** What the search looks in. A Windows patch has its KB number as its package id or its external id. */
const searchText = (patch: Patch): string =>
  [patch.title, patch.packageId, patch.externalId, ...(patch.cveIds ?? []), patch.description].filter(Boolean).join('\n').toLowerCase();

/** The patches a search finds. The text of each is made once per catalog, so that a search only compares. */
export function patchSearch(patches: readonly Patch[]): (search: string) => readonly Patch[] {
  let texts: string[] | null = null;
  return (search) => {
    const wanted = search.trim().toLowerCase();
    if (wanted === '') return patches;
    texts ??= patches.map(searchText);
    const made = texts;
    return patches.filter((_, i) => made[i]!.includes(wanted));
  };
}

export const sourceIs = (source: string): FilterCondition => ({ field: 'source', operator: 'equals', value: source });

/** How many of `found` each source leaves beside the rest of the filter: the rows a press on its chip shows. */
export const countSources = (
  found: readonly Patch[],
  filter: FilterConditionGroup | null,
  sources: readonly string[],
  holdsOne: HoldsOne,
): Record<string, number> =>
  Object.fromEntries(sources.map((source) => {
    const chosen = withCondition(filter, sourceIs(source), holdsOne);
    return [source, found.filter((patch) => matchesPatchFilter(patch, chosen)).length];
  }));
