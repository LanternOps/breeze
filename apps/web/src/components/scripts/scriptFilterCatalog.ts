// The fields and one-click filters the scripts list's filter bar offers.
import type { TFunction } from 'i18next';
import type { FilterFieldDefinition } from '@breeze/shared';
import type { QuickFilter } from '../shared/filter/types';
import { LANGUAGES, ORIGINS, OS_TYPES } from './scriptFilterQuery';

type T = TFunction<'scripts'>;

const ORIGIN_KEYS: Record<(typeof ORIGINS)[number], string> = { human: 'originHuman', ai_proposal: 'originAiProposal', imported: 'originImported' };
const osLabel = (t: T, os: string): string => t(/* i18n-dynamic */ `scripts:scriptList.os.${os}`);
const originLabel = (t: T, origin: (typeof ORIGINS)[number]): string => t(/* i18n-dynamic */ `scripts:provenance.${ORIGIN_KEYS[origin]}`);

const labelled = <V extends string>(values: readonly V[], label: (value: V) => string) => ({
  enumValues: [...values],
  enumLabels: Object.fromEntries(values.map((v) => [v, label(v)])),
});

/**
 * What a script can be filtered by. The page gives the categories and the
 * organizations of its rows (`ScriptFilterBar`). `in` comes first where adding
 * the field should wait for a choice instead of taking the first value.
 */
export function scriptFilterFields(t: T): FilterFieldDefinition[] {
  const own = { category: 'script', categoryLabel: t('scripts:scriptFilters.category') };
  return [
    { ...own, key: 'category', label: t('scripts:scriptList.headers.category'), type: 'enum', operators: ['in', 'equals'] },
    { ...own, key: 'language', label: t('scripts:scriptList.headers.language'), type: 'enum', operators: ['equals', 'in'], ...labelled(LANGUAGES, (v) => t(/* i18n-dynamic */ `scripts:scriptList.languages.${v}`)) },
    { ...own, key: 'osTypes', label: t('scripts:scriptList.headers.os'), type: 'enum', operators: ['in', 'equals'], severalValues: true, ...labelled(OS_TYPES, (v) => osLabel(t, v)) },
    { ...own, key: 'origin', label: t('scripts:provenance.origin'), type: 'enum', operators: ['equals', 'in'], ...labelled(ORIGINS, (v) => originLabel(t, v)) },
    { ...own, key: 'orgId', label: t('common:labels.organization'), type: 'enum', operators: ['in', 'equals'] },
    { ...own, key: 'lastRunAt', label: t('scripts:scriptList.headers.lastRun'), type: 'datetime', operators: ['withinLast', 'notWithinLast'] },
  ];
}

export const scriptQuickFilters = (t: T): QuickFilter[] => [
  ...OS_TYPES.map((value): QuickFilter => ({ id: value, label: osLabel(t, value), condition: { field: 'osTypes', operator: 'equals', value } })),
  { id: 'ai-proposal', label: originLabel(t, 'ai_proposal'), condition: { field: 'origin', operator: 'equals', value: 'ai_proposal' } },
];
