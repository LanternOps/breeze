// The shared filter bar with what the findings list brings to it: the finding's
// own fields and the names of the person's organizations.
import '@/lib/i18n';
import { useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useOrgStore } from '@/stores/orgStore';
import { FilterBar } from '../shared/filter/FilterBar';
import type { FilterBarProps, FilterBarState, FilterSupports } from '../shared/filter/types';
import { FilterSelect } from '../shared/FilterSelect';
import { fleetFindingFilterFields, fleetFindingQuickFilters } from './findingFilterCatalog';

export interface FindingFilterBarProps {
  state: FilterBarState;
  /** The page's own rule for what the list can be asked for. */
  supports: FilterSupports;
  /** False while the organization switcher names one. */
  byOrganization: boolean;
}

const NO_FIELDS: readonly string[] = [];
const ORGANIZATION: readonly string[] = ['organization'];

export default function FindingFilterBar({ state, supports, byOrganization }: FindingFilterBarProps) {
  const { t } = useTranslation('common');
  // The header reads them all, by name; they may arrive after this bar is drawn.
  const organizations = useOrgStore((s) => s.organizations);
  const names = useMemo(() => new Map(organizations.map((o) => [o.id, o.name])), [organizations]);
  const fields = useMemo(() => fleetFindingFilterFields(t).map((field) =>
    field.key === 'organization' ? { ...field, enumLabels: { ...field.enumLabels, ...Object.fromEntries(names) } } : field,
  ), [t, names]);
  const quickFilters = useMemo(() => fleetFindingQuickFilters(t), [t]);

  const describe = useCallback<NonNullable<FilterBarProps['describe']>>(
    (field, { value }) => (field.key === 'organization' && !names.has(String(value)) ? t('fleetFindingFilters.organizationNotKnown') : undefined),
    [names, t],
  );
  const conditionEditor = useCallback<NonNullable<FilterBarProps['conditionEditor']>>(
    (field, condition, onChange) => {
      if (field.key !== 'organization') return undefined;
      const value = String(condition.value ?? '');
      return (
        <FilterSelect
          label={field.label}
          value={value}
          onChange={(e) => onChange({ ...condition, operator: 'equals', value: e.target.value })}
          data-testid="findings-filter-organization"
          className="w-full"
        >
          {/* What the condition holds is shown as it is, also when it is no choice. */}
          {!names.has(value) && (
            <option value={value} disabled>{value === '' ? t('filters.value.selectValue') : t('fleetFindingFilters.organizationNotKnown')}</option>
          )}
          {[...names].map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </FilterSelect>
      );
    },
    [names, t],
  );

  return (
    <FilterBar
      state={state}
      fields={fields}
      quickFilters={quickFilters}
      hiddenFields={byOrganization && names.size > 0 ? NO_FIELDS : ORGANIZATION}
      supports={supports}
      // The endpoint has no search and takes one flat list of conditions.
      search={false}
      advanced={false}
      describe={describe}
      conditionEditor={conditionEditor}
      testId="findings-filter-bar"
    />
  );
}
