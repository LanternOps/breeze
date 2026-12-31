// The shared filter bar with what the alert groups bring to it: their status,
// severity and organization.
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { FilterBar } from '../shared/filter/FilterBar';
import type { FilterBarState, FilterSupports } from '../shared/filter/types';
import { alertGroupFilterFields, alertGroupQuickFilters, orgsInFilter } from './alertGroupFilter';
import type { AlertGroup } from './correlatedRca';

export interface AlertGroupFilterBarProps {
  state: FilterBarState;
  /** The page's own rule for what the list can apply. */
  supports: FilterSupports;
  groups: readonly AlertGroup[];
  /** Every organization that is known by name. */
  orgNames: ReadonlyMap<string, string>;
}

export default function AlertGroupFilterBar({ state, supports, groups, orgNames }: AlertGroupFilterBarProps) {
  const { t } = useTranslation('alerts');
  const fields = useMemo(() => alertGroupFilterFields(t).map((field) => {
    if (field.key !== 'orgId') return field;
    // The organizations of the groups, and what the filter names, as it is written there, so that it can be taken out.
    const held = orgsInFilter(state.filter);
    const heldIds = held.map((id) => id.toLowerCase());
    const owners = [...new Set(groups.flatMap((group) => (group.orgId ? [group.orgId] : [])))].filter((id) => !heldIds.includes(id.toLowerCase()));
    const nameOf = (id: string) => orgNames.get(id) ?? orgNames.get(id.toLowerCase()) ?? t('correlatedAlertGroups.unknownOrganization');
    const ids = [...owners, ...held];
    return { ...field, enumValues: ids, enumLabels: Object.fromEntries(ids.map((id) => [id, nameOf(id)])) };
  }), [t, groups, orgNames, state.filter]);
  const quickFilters = useMemo(() => alertGroupQuickFilters(t), [t]);

  return (
    <FilterBar
      state={state}
      fields={fields}
      quickFilters={quickFilters}
      supports={supports}
      // The groups are here already: the list follows each key.
      search={{ scope: t('correlatedAlertGroups.filters.search'), wait: false }}
      testId="alert-groups-filter"
    />
  );
}
