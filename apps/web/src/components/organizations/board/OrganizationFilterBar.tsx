// The shared filter bar with what the organizations list brings to it.
import '@/lib/i18n';
import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type { FilterCondition, FilterFieldDefinition } from '@breeze/shared';
import type { BoardRow, ReadinessCapabilities } from '@/lib/orgReadiness';
import { statusLabelKeys } from '@/lib/orgStatus';
import { FilterBar } from '../../shared/filter/FilterBar';
import { quickFilterOn, toggleQuickFilter } from '../../shared/filter/filterGroup';
import type { FilterBarState, FilterSupports, QuickFilter } from '../../shared/filter/types';
import { boardVerdict, CHECKED_FIELDS, hasFigures, STATUS_OPERATORS, STATUS_VALUES, type CheckedField } from './boardFilterQuery';

export const isYes = (field: CheckedField): FilterCondition => ({ field, operator: 'equals', value: true });
const isStatus = (value: string): FilterCondition => ({ field: 'status', operator: 'equals', value });
/** Every field of this list holds one value per organization. */
const holdsOne = () => true;

export interface OrganizationFilterBarProps {
  state: FilterBarState;
  supports: FilterSupports;
  capabilities: ReadinessCapabilities | null;
  /** The live organizations, which the counts are of. */
  rows: BoardRow[];
  /** Every archived organization, or null while not all of them are here: then there is no count. */
  archivedRows: BoardRow[] | null;
  /** Every organization has its check. */
  allChecked: boolean;
}

export function OrganizationFilterBar({ state, supports, capabilities, rows, archivedRows, allChecked }: OrganizationFilterBarProps) {
  const { t } = useTranslation(['organizations', 'settings', 'common']);
  const { filter, search } = state;
  const checked = useMemo(() => CHECKED_FIELDS.filter((field) => hasFigures(field, capabilities)), [capabilities]);

  const fields = useMemo((): FilterFieldDefinition[] => {
    const own = { category: 'organization', categoryLabel: t('organizations:orgBoard.title') };
    return [
      // Also one that `supports` refuses: a link can name it, and the bar then says it by its name.
      ...CHECKED_FIELDS.map((key): FilterFieldDefinition => ({
        ...own, key, label: t(/* i18n-dynamic */ `organizations:orgBoard.band.${key}`), type: 'boolean', operators: ['equals'],
      })),
      {
        ...own,
        key: 'status',
        label: t('organizations:orgBoard.columns.status'),
        type: 'enum',
        operators: [...STATUS_OPERATORS],
        enumValues: [...STATUS_VALUES],
        enumLabels: Object.fromEntries(STATUS_VALUES.map((v) => [v, t(/* i18n-dynamic */ `settings:${statusLabelKeys[v]}`)])),
      },
    ];
  }, [t]);

  const quickFilters = useMemo((): QuickFilter[] => {
    const label = (key: string) => t(/* i18n-dynamic */ `organizations:orgBoard.filters.${key}`);
    const chips: QuickFilter[] = [
      ...checked.map((field) => ({ id: field, label: label(field), condition: isYes(field) })),
      { id: 'trial', label: label('trial'), condition: isStatus('trial') },
      { id: 'archived', label: label('archived'), condition: isStatus('archived') },
    ];
    // The rows a chip would leave beside what is chosen; none is said while a row is still unknown.
    return chips.map((chip) => {
      const next = quickFilterOn(filter, chip, holdsOne) ? filter : toggleQuickFilter(filter, chip, chips, holdsOne);
      const counted = chip.id === 'archived' ? archivedRows : rows;
      if (counted === null || (filter !== null && !supports(filter).ok)) return chip;
      const verdicts = counted.map((row) => boardVerdict(row, { filter: next, search }));
      if (verdicts.includes(null) || (!allChecked && chip.id !== 'archived' && chip.id !== 'trial')) return chip;
      return { ...chip, count: verdicts.filter(Boolean).length };
    });
  }, [t, checked, filter, search, supports, rows, archivedRows, allChecked]);

  return (
    <FilterBar
      state={state}
      fields={fields}
      quickFilters={quickFilters}
      supports={supports}
      // The rows are here already: the list follows each key.
      search={{ scope: t('organizations:orgBoard.search.label'), wait: false }}
      testId="org-board-filter"
      testIds={(part) => {
        if (part === 'search') return 'org-board-search';
        const chip = quickFilters.find(({ id }) => part === `quick-${id}`);
        return chip && `org-board-filter-${chip.id}`;
      }}
    />
  );
}
