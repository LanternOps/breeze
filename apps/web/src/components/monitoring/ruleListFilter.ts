// The filter of the two lists of alert rules: every rule is here, so severity and state are applied in the browser.
import type { TFunction } from 'i18next';
import type { FilterFieldDefinition } from '@breeze/shared';
import { oneValuePerField, valueOfField } from '../patches/oneValueFilter';
import type { FilterSupports } from '../shared/filter/types';
import type { ListColumn, ListQueryState } from '../shared/list';
import { MONITOR_SEVERITIES } from './monitorFilterQuery';

const STATES = ['active', 'inactive'] as const;

export interface FilteredRule { severity?: string; isActive: boolean }

/** One severity and one state at a time; one rule for what the bar offers and what the list takes. */
export const ruleFilterSupports = (t: TFunction): FilterSupports =>
  oneValuePerField({ severity: MONITOR_SEVERITIES, state: STATES }, t('monitoring:ruleLists.filterNotHere'));

export const severityLabel = (t: TFunction, severity: string | undefined): string =>
  ((MONITOR_SEVERITIES as readonly string[]).includes(severity ?? '') ? t(/* i18n-dynamic */ `monitoring:severities.${severity}`) : severity ?? '');
/** Least severe first, as the Monitors list sorts it. */
export const severityRank = (severity: string | undefined): number | null => {
  const at = (MONITOR_SEVERITIES as readonly string[]).indexOf(severity ?? '');
  return at < 0 ? null : MONITOR_SEVERITIES.length - at;
};
export const stateLabel = (t: TFunction, isActive: boolean): string => (isActive ? t('common:states.active') : t('common:states.inactive'));

export function ruleFilterFields(t: TFunction): FilterFieldDefinition[] {
  const shared = { category: 'alertRule', categoryLabel: t('monitoring:legacy.title'), type: 'enum', operators: ['equals'] } as const;
  return [
    {
      ...shared, operators: [...shared.operators], key: 'severity', label: t('monitoring:list.columns.severity'), enumValues: [...MONITOR_SEVERITIES],
      enumLabels: Object.fromEntries(MONITOR_SEVERITIES.map((severity) => [severity, severityLabel(t, severity)])),
    },
    {
      ...shared, operators: [...shared.operators], key: 'state', label: t('common:labels.status'), enumValues: [...STATES],
      enumLabels: { active: stateLabel(t, true), inactive: stateLabel(t, false) },
    },
  ];
}

/** `texts`: what the row reads as; the search looks in each on its own. Only for a filter that `ruleFilterSupports` takes. */
export function matchesRule(rule: FilteredRule, { filter, search }: Pick<ListQueryState, 'filter' | 'search'>, texts: readonly (string | null | undefined)[]): boolean {
  const severity = valueOfField(filter, 'severity');
  const state = valueOfField(filter, 'state');
  if (severity !== null && rule.severity !== severity) return false;
  if (state !== null && rule.isActive !== (state === 'active')) return false;
  const needle = search.trim().toLowerCase();
  return needle === '' || texts.some((text) => text?.toLowerCase().includes(needle));
}

/** The columns of a list that does not hold every rule: an order of these would look like one of all. */
export const withoutSort = <Row>(columns: readonly ListColumn<Row>[], sortDisabledReason: string): ListColumn<Row>[] =>
  columns.map(({ sortKey, ...column }) => (sortKey ? { ...column, sortDisabledReason } : column));
