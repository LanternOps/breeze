// The shared filter bar of the three EDR tabs, with the names of the person's organizations.
import '@/lib/i18n';
import { useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useOrgStore } from '@/stores/orgStore';
import { FilterBar } from '../../shared/filter/FilterBar';
import type { FilterBarProps, FilterBarState, FilterSupports } from '../../shared/filter/types';
import { FilterSelect } from '../../shared/FilterSelect';
import { edrFilterFields, edrQuickFilters, fieldOfTab, type EdrTab } from './edrFilter';

export interface EdrFilterBarProps {
  tab: EdrTab;
  state: FilterBarState;
  supports: FilterSupports;
  /** The placeholder of the search; without it the tab has none. */
  search?: string;
  /** The providers of the tab that holds several: name by key. */
  providers?: ReadonlyMap<string, string>;
  /** False while the top of the page names one organization. */
  byOrganization: boolean;
  testId: string;
}

const NO_PROVIDERS: ReadonlyMap<string, string> = new Map();
const ORGANIZATION: readonly string[] = ['organization'];
/** What the routes take. */
const SEARCH_MAX = 200;

export default function EdrFilterBar({ tab, state, supports, search, providers = NO_PROVIDERS, byOrganization, testId }: EdrFilterBarProps) {
  const { t } = useTranslation(['security', 'common']);
  const organizations = useOrgStore((s) => s.organizations);
  const names = useMemo(() => new Map(organizations.map((o) => [o.id, o.name])), [organizations]);
  const fields = useMemo(() => edrFilterFields(t).flatMap((field) => fieldOfTab(t, tab, field, { providers, organizations: names })), [t, tab, providers, names]);
  const quickFilters = useMemo(() => edrQuickFilters(t, tab), [t, tab]);

  const describe = useCallback<NonNullable<FilterBarProps['describe']>>(
    (field, { value }) => (field.key === 'organization' && !names.has(String(value)) ? t('common:fleetFindingFilters.organizationNotKnown') : undefined),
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
          data-testid={`${testId}-organization`}
          className="w-full"
        >
          {!names.has(value) && (
            <option value={value} disabled>{value === '' ? t('common:filters.value.selectValue') : t('common:fleetFindingFilters.organizationNotKnown')}</option>
          )}
          {[...names].map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </FilterSelect>
      );
    },
    [names, t, testId],
  );

  return (
    <FilterBar
      state={state}
      fields={fields}
      quickFilters={quickFilters}
      hiddenFields={byOrganization && names.size > 0 ? undefined : ORGANIZATION}
      supports={supports}
      search={search ? { scope: search, maxLength: SEARCH_MAX } : false}
      // The routes take one flat list of conditions.
      advanced={false}
      describe={describe}
      conditionEditor={conditionEditor}
      testId={testId}
    />
  );
}
