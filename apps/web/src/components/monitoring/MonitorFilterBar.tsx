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
  /** The organizations that own a row of the list and are known by name. */
  owners: readonly string[];
  /** Every organization that is known by name. */
  orgNames: ReadonlyMap<string, string>;
}

/** The organizations the filter names. */
const ownersIn = (group: FilterConditionGroup | null): string[] =>
  (group?.conditions ?? []).flatMap((entry) => {
    if (isGroup(entry)) return ownersIn(entry);
    return entry.field === 'owner' ? [entry.value].flat().map(String).filter((v) => v !== '' && v !== PARTNER_OWNER) : [];
  });

export default function MonitorFilterBar({ state, supports, owners, orgNames }: MonitorFilterBarProps) {
  const { t } = useTranslation(['monitoring', 'common']);
  const fields = useMemo(() => monitorFilterFields(t).map((field) => {
    if (field.key !== 'owner') return field;
    // What the filter names stays in the choice as it is written there, so that it can be taken out,
    // also an organization that owns no row (yet).
    const held = [...new Set(ownersIn(state.filter))];
    const heldIds = new Set(held.map((id) => id.toLowerCase()));
    const ids = [...owners.filter((id) => !heldIds.has(id)), ...held];
    const nameOf = (id: string) => orgNames.get(id.toLowerCase()) ?? t('monitoring:monitorFilters.ownerNotKnown');
    return {
      ...field,
      enumValues: [...field.enumValues!, ...ids],
      enumLabels: { ...field.enumLabels, ...Object.fromEntries(ids.map((id) => [id, nameOf(id)])) },
    };
  }), [t, owners, orgNames, state.filter]);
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
