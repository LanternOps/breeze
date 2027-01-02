// The shared filter bar of the three EDR tabs, with the names of the person's organizations.
import '@/lib/i18n';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { useOrgStore, type Organization } from '@/stores/orgStore';
import { FilterBar } from '../../shared/filter/FilterBar';
import type { FilterBarProps, FilterBarState, FilterSupports } from '../../shared/filter/types';
import { OrgChoice } from '../../shared/OrgChoice';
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

function OrganizationEditor({ label, organizations, value, onChange, testId }: {
  label: string; organizations: readonly Organization[]; value: string; onChange: (id: string) => void; testId: string;
}) {
  const { t } = useTranslation('common');
  const field = useRef<HTMLElement>(null);
  // The chip puts the focus on a box or a <select>; the choice with a search is a button.
  useEffect(() => field.current?.focus(), []);
  return (
    <OrgChoice
      fieldRef={field}
      testId={testId}
      label={label}
      labelClassName="sr-only"
      options={organizations}
      unchosen={t('filters.value.selectValue')}
      value={value}
      chosenName={t('fleetFindingFilters.organizationNotKnown')}
      onChange={onChange}
    />
  );
}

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
      return (
        <OrganizationEditor
          label={field.label}
          organizations={organizations}
          value={String(condition.value ?? '')}
          onChange={(id) => onChange({ ...condition, operator: 'equals', value: id })}
          testId={`${testId}-organization`}
        />
      );
    },
    [organizations, testId],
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
