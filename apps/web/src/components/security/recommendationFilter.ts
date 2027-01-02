// What the recommendations can be filtered by, and what `GET /security/recommendations`
// can be asked for: one value each of priority, category and status, joined with AND.
import type { TFunction } from 'i18next';
import type { FilterCondition, FilterConditionGroup, FilterFieldDefinition } from '@breeze/shared';
import { isAnyOf, isGroup } from '../shared/filter/filterGroup';
import type { LegacyFilterKey } from '../shared/filter/legacyFilterKeys';
import type { FilterSupports, QuickFilter } from '../shared/filter/types';
import type { ListHashOptions } from '../shared/list/useListHashState';
import { recommendationStatusLabel, securityFactorLabel, severityLabel } from './securityLabels';

type T = TFunction<'security'>;

export const RECOMMENDATION_VALUES = {
  priority: ['critical', 'high', 'medium', 'low'],
  category: ['antivirus', 'firewall', 'encryption', 'password_policy', 'admin_accounts', 'patch_compliance', 'vulnerability_management'],
  status: ['open', 'completed', 'dismissed'],
} as const;
type Field = keyof typeof RECOMMENDATION_VALUES;
const FIELDS = Object.keys(RECOMMENDATION_VALUES) as Field[];

const knows = (field: string, value: unknown): boolean =>
  Object.hasOwn(RECOMMENDATION_VALUES, field) && (RECOMMENDATION_VALUES[field as Field] as readonly unknown[]).includes(value);

/** A link from before the shared bar held each filter in a key of its own. A value nobody knows holds the list. */
const former = (field: Field): LegacyFilterKey => (values) => {
  if (values.length === 0) return undefined;
  return values.length === 1 && knows(field, values[0]) ? { field, operator: 'equals', value: values[0]! } : null;
};
export const RECOMMENDATIONS_LINK: ListHashOptions = {
  legacyKeys: { priority: former('priority'), category: former('category'), status: former('status') },
};

export function recommendationFilterFields(t: T): FilterFieldDefinition[] {
  const field = (key: Field, label: string, labelOf: (value: string) => string): FilterFieldDefinition => ({
    key,
    label,
    category: 'recommendation',
    categoryLabel: t('security:securityRecommendationsPage.recommendation'),
    type: 'enum',
    operators: ['equals'],
    enumValues: [...RECOMMENDATION_VALUES[key]],
    enumLabels: Object.fromEntries(RECOMMENDATION_VALUES[key].map((value) => [value, labelOf(value)])),
  });
  return [
    field('priority', t('security:securityRecommendationsPage.priorityFilterLabel'), (value) => severityLabel(value, t)),
    field('category', t('security:securityRecommendationsPage.categoryFilterLabel'), (value) => securityFactorLabel(value, t)),
    field('status', t('security:securityRecommendationsPage.statusFilterLabel'), (value) => recommendationStatusLabel(value, t)),
  ];
}

export function recommendationQuickFilters(t: T): QuickFilter[] {
  const chip = (field: Field, value: string, label: string): QuickFilter => ({ id: value, label, condition: { field, operator: 'equals', value } });
  return [
    ...RECOMMENDATION_VALUES.status.map((value) => chip('status', value, recommendationStatusLabel(value, t))),
    chip('priority', 'critical', severityLabel('critical', t)),
    chip('priority', 'high', severityLabel('high', t)),
  ];
}

export function recommendationFilterSupports(t: T): FilterSupports {
  return (filter) => {
    const seen = new Set<string>();
    const unsupported = filter.conditions.flatMap((entry, i) => {
      const refuse = (reason: string) => [{ path: [i], reason }];
      if (isGroup(entry) || isAnyOf(filter)) return refuse(t('security:recommendationFilters.refused.nested'));
      if (seen.has(entry.field)) return refuse(t('security:threatFilters.refused.twice'));
      seen.add(entry.field);
      return entry.operator === 'equals' && knows(entry.field, entry.value) ? [] : refuse(t('security:recommendationFilters.refused.notHere'));
    });
    return unsupported.length === 0 ? { ok: true } : { ok: false, unsupported };
  };
}

/** The request parameters of a filter that `recommendationFilterSupports` takes. */
export function recommendationParams(filter: FilterConditionGroup | null): URLSearchParams {
  const conditions = (filter?.conditions ?? []).filter((entry): entry is FilterCondition => !isGroup(entry));
  const params = new URLSearchParams();
  for (const field of FIELDS) {
    const value = conditions.find((entry) => entry.field === field)?.value;
    if (value !== undefined) params.set(field, String(value));
  }
  return params;
}
