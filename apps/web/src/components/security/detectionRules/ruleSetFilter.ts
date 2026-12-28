// What the filter of the rule-set list means. The page holds every rule set, so
// the filter and the search are applied here, in the browser.
import type { TFunction } from 'i18next';
import type { FilterCondition, FilterConditionGroup, FilterFieldDefinition, FilterOperator } from '@breeze/shared';
import { isOrgIdForHash } from '../../devices/orgIdShape';
import { completeConditionsOnly } from '../../shared/filter/completeConditionsOnly';
import { isGroup } from '../../shared/filter/filterGroup';
import type { FilterSupports, QuickFilter } from '../../shared/filter/types';
import type { ListQueryState } from '../../shared/list/types';
import { ownerKind, type YaraRuleSetSummary } from './ruleSetsApi';

type T = TFunction<'security'>;
type Entry = FilterConditionGroup['conditions'][number];

export const RULE_SET_STATUSES = ['errors', 'checkerUnavailable', 'unpublished', 'disabled'] as const;
export type RuleSetStatus = (typeof RULE_SET_STATUSES)[number];
/** The owners that are no organization; any other owner is an organization's id. */
export const SHARED_OWNERS = ['builtin', 'partner'] as const;

/** What is wrong or off with a set, as its badges say it: a set can have several, or none. */
export function ruleSetStatuses(
  set: Pick<YaraRuleSetSummary, 'stale' | 'staleReason' | 'publishedVersion' | 'enabled'>,
): RuleSetStatus[] {
  return [
    // A missing compiler is not an error in the user's rules (#10306).
    ...(set.stale ? [set.staleReason === 'checker_unavailable' ? ('checkerUnavailable' as const) : ('errors' as const)] : []),
    ...(set.publishedVersion === 0 ? ['unpublished' as const] : []),
    ...(set.enabled ? [] : ['disabled' as const]),
  ];
}

// A list first: a new filter then waits for a choice.
const OPERATORS: FilterOperator[] = ['in', 'notIn', 'equals', 'notEquals'];
const TAKES: Readonly<Record<string, (value: unknown) => boolean>> = {
  status: (v) => (RULE_SET_STATUSES as readonly unknown[]).includes(v),
  owner: (v) => (SHARED_OWNERS as readonly unknown[]).includes(v) || (typeof v === 'string' && isOrgIdForHash(v)),
};

function isKnown({ field, operator, value }: FilterCondition): boolean {
  if (!Object.hasOwn(TAKES, field) || !OPERATORS.includes(operator)) return false;
  const takes = TAKES[field]!;
  return operator === 'in' || operator === 'notIn' ? Array.isArray(value) && value.every(takes) : takes(value);
}

/** Whether the list can apply the whole filter; one rule for what the bar offers and what a link may hold. */
export function ruleSetFilterSupports(t: T): FilterSupports {
  const complete = completeConditionsOnly(t('common:filterBar.noValue'));
  return (filter) => {
    const answer = complete(filter);
    const unsupported = answer.ok ? [] : [...answer.unsupported];
    const blank = new Set(unsupported.map(({ path }) => path.join('.')));
    const walk = (entry: Entry, path: number[]): void => {
      if (isGroup(entry)) entry.conditions.forEach((c, i) => walk(c, [...path, i]));
      else if (!blank.has(path.join('.')) && !isKnown(entry)) unsupported.push({ path, reason: t('security:detectionRules.filters.notHere') });
    };
    walk(filter, []);
    return unsupported.length === 0 ? { ok: true } : { ok: false, unsupported };
  };
}

function meets(set: YaraRuleSetSummary, entry: Entry): boolean {
  if (isGroup(entry)) {
    return entry.operator === 'OR' ? entry.conditions.some((c) => meets(set, c)) : entry.conditions.every((c) => meets(set, c));
  }
  const kind = ownerKind(set);
  const held: string[] = entry.field === 'status' ? ruleSetStatuses(set) : [kind === 'organization' ? set.orgId!.toLowerCase() : kind];
  const chosen = [entry.value].flat().some((v) => held.includes(entry.field === 'owner' ? String(v).toLowerCase() : String(v)));
  return entry.operator === 'notEquals' || entry.operator === 'notIn' ? !chosen : chosen;
}

/** Whether the list shows the set. Only for a filter that `ruleSetFilterSupports` takes. */
export function matchesRuleSet(set: YaraRuleSetSummary, { filter, search }: Pick<ListQueryState, 'filter' | 'search'>): boolean {
  const needle = search.trim().toLowerCase();
  if (needle !== '' && ![set.name, set.description ?? ''].some((text) => text.toLowerCase().includes(needle))) return false;
  return filter === null || meets(set, filter);
}

/** The organizations that the filter names, as they are written there. */
export const ownersIn = (group: FilterConditionGroup | null): string[] =>
  (group?.conditions ?? []).flatMap((entry) => {
    if (isGroup(entry)) return ownersIn(entry);
    return entry.field === 'owner'
      ? [entry.value].flat().map(String).filter((v) => v !== '' && !(SHARED_OWNERS as readonly string[]).includes(v))
      : [];
  });

const statusLabel = (status: RuleSetStatus, t: T): string => t(/* i18n-dynamic */ `security:detectionRules.badges.${status}`);

/** What a rule set can be filtered by. The list adds the organizations to the owner (`RuleSetList`). */
export function ruleSetFilterFields(t: T): FilterFieldDefinition[] {
  const own = { category: 'ruleSet', categoryLabel: t('security:detectionRules.ruleSet'), type: 'enum' as const, operators: [...OPERATORS] };
  return [
    {
      ...own,
      key: 'status',
      label: t('common:labels.status'),
      enumValues: [...RULE_SET_STATUSES],
      enumLabels: Object.fromEntries(RULE_SET_STATUSES.map((s) => [s, statusLabel(s, t)])),
    },
    {
      ...own,
      key: 'owner',
      label: t('security:detectionRules.columns.owner'),
      enumValues: [...SHARED_OWNERS],
      enumLabels: { builtin: t('security:detectionRules.owner.builtin'), partner: t('security:detectionRules.owner.allOrgs') },
    },
  ];
}

export const ruleSetQuickFilters = (t: T): QuickFilter[] =>
  (['errors', 'unpublished', 'disabled'] as const).map((status) => ({
    id: status,
    label: statusLabel(status, t),
    condition: { field: 'status', operator: 'equals', value: status },
  }));
