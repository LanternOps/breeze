// The shared filter bar with what the Monitors list brings to it: the monitor's
// own fields, with the organizations its rows belong to.
import '@/lib/i18n';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type { FilterConditionGroup } from '@breeze/shared';
import { FilterBar } from '../shared/filter/FilterBar';
import { isGroup } from '../shared/filter/filterGroup';
import type { FilterBarState, FilterSupports } from '../shared/filter/types';
import { monitorFilterFields, monitorQuickFilters } from './monitorFilterCatalog';
import { PARTNER_OWNER } from './monitorFilterQuery';

export interface MonitorFilterBarProps {
  state: FilterBarState;
  /** The page's own rule for what the list can apply. */
  supports: FilterSupports;
  /** The organizations that own a row of the list, by name. */
  owners: ReadonlyArray<{ id: string; name: string }>;
}

/** The organizations the filter names. */
const ownersIn = (group: FilterConditionGroup | null): string[] =>
  (group?.conditions ?? []).flatMap((entry) => {
    if (isGroup(entry)) return ownersIn(entry);
    return entry.field === 'owner' ? [entry.value].flat().map(String).filter((v) => v !== '' && v !== PARTNER_OWNER) : [];
  });

export default function MonitorFilterBar({ state, supports, owners }: MonitorFilterBarProps) {
  const { t } = useTranslation(['monitoring', 'common']);
  const fields = useMemo(() => monitorFilterFields(t).map((field) => {
    if (field.key !== 'owner') return field;
    const named = Object.fromEntries(owners.map(({ id, name }) => [id, name]));
    // An organization that only the filter names stays in the choice, so that it can be taken out.
    const others = [...new Set(ownersIn(state.filter))].filter((id) => !Object.hasOwn(named, id));
    const unknown = Object.fromEntries(others.map((id) => [id, t('monitoring:monitorFilters.ownerNotKnown')]));
    return {
      ...field,
      enumValues: [...field.enumValues!, ...owners.map(({ id }) => id), ...others],
      enumLabels: { ...field.enumLabels, ...named, ...unknown },
    };
  }), [t, owners, state.filter]);
  const quickFilters = useMemo(() => monitorQuickFilters(t), [t]);

  return (
    <FilterBar
      state={state}
      fields={fields}
      quickFilters={quickFilters}
      supports={supports}
      // The rows are here already: the list follows each key.
      search={{ scope: t('monitoring:monitorFilters.searchScope'), wait: false }}
      testId="monitors-filter"
    />
  );
}
