// The fields and one-click filters the patches list's filter bar offers.
import type { TFunction } from 'i18next';
import type { FilterFieldDefinition } from '@breeze/shared';
import type { FeatureKey } from '@breeze/shared';
import type { QuickFilter } from '../shared/filter/types';
import { PATCH_FILTER_OPERATORS, PATCH_OSES, PATCH_SEVERITIES, PATCH_SOURCES, PATCH_STATUSES, sourceIs } from './patchListFilterQuery';

type T = TFunction<'patches'>;

const choice = (values: readonly string[], label: (value: string) => string) => ({
  type: 'enum' as const,
  operators: [...PATCH_FILTER_OPERATORS],
  enumValues: [...values],
  enumLabels: Object.fromEntries(values.map((value) => [value, label(value)])),
});

/** A source in words; one this page has no word for is shown as it came. */
export const sourceLabel = (t: T, source: string): string =>
  (PATCH_SOURCES as readonly string[]).includes(source) ? t(/* i18n-dynamic */ `patches:patchFilters.sources.${source}`) : source;

/** What the patches list can be filtered by. */
export function patchListFilterFields(t: T): FilterFieldDefinition[] {
  const own = { category: 'patch', categoryLabel: t('patches:patchFilters.category') };
  return [
    { ...own, key: 'severity', label: t('patches:patchFilters.fields.severity'), ...choice(PATCH_SEVERITIES, (v) => t(/* i18n-dynamic */ `patches:patchList.severity.${v}`)) },
    { ...own, key: 'status', label: t('patches:patchFilters.fields.status'), ...choice(PATCH_STATUSES, (v) => t(/* i18n-dynamic */ `patches:patchList.approval.${v}`)) },
    { ...own, key: 'os', label: t('patches:patchFilters.fields.os'), ...choice(PATCH_OSES, (v) => t(/* i18n-dynamic */ `patches:patchFilters.os.${v}`)) },
    { ...own, key: 'source', label: t('patches:patchFilters.fields.source'), ...choice(PATCH_SOURCES, (v) => sourceLabel(t, v)) },
  ];
}

export const QUICK_SOURCES = ['microsoft', 'apple', 'linux', 'third_party'] as const;
/** Patching that is not finished for the platform. */
const SOURCE_FEATURE: Partial<Record<string, FeatureKey>> = { apple: 'patching_macos', linux: 'patching_linux' };

/**
 * The source chips. `counts` is null while the rows are not known: a chip then
 * shows its name alone. `inBeta` says whether the feature is to be marked as Beta.
 */
export const patchQuickFilters = (t: T, counts: Record<string, number> | null, inBeta: (feature: FeatureKey) => boolean): QuickFilter[] =>
  QUICK_SOURCES.map((source) => {
    const feature = SOURCE_FEATURE[source];
    const beta = feature !== undefined && inBeta(feature);
    return {
      id: source,
      label: beta ? `${sourceLabel(t, source)} · ${t('pages:maturity.beta')}` : sourceLabel(t, source),
      title: beta ? t('pages:maturity.betaDisclaimer') : undefined,
      count: counts?.[source],
      condition: sourceIs(source),
    };
  });
