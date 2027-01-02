// The shared filter bar with what the backup job list brings to it: the job's
// own fields, with the configurations of the jobs that were read.
import '@/lib/i18n';
import { useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { FilterBar } from '../shared/filter/FilterBar';
import type { FilterBarProps, FilterBarState, FilterSupports } from '../shared/filter/types';
import { FilterSelect } from '../shared/FilterSelect';
import { backupJobFilterFields, backupJobQuickFilters } from './backupJobFilterCatalog';

const NO_CONFIG_YET = ['config'];

export interface BackupJobFilterBarProps {
  state: FilterBarState;
  /** The list's own rule for what it can apply. */
  supports: FilterSupports;
  /** The names of the configurations the jobs ran with. */
  configs: readonly string[];
}

export default function BackupJobFilterBar({ state, supports, configs }: BackupJobFilterBarProps) {
  const { t } = useTranslation('backup');
  const fields = useMemo(() => backupJobFilterFields(t), [t]);
  const quickFilters = useMemo(() => backupJobQuickFilters(t), [t]);

  const conditionEditor = useCallback<NonNullable<FilterBarProps['conditionEditor']>>(
    (field, condition, onChange) => {
      if (field.key !== 'config') return undefined;
      const value = String(condition.value ?? '');
      return (
        <FilterSelect
          label={field.label}
          value={value}
          onChange={(e) => onChange({ ...condition, operator: 'equals', value: e.target.value })}
          data-testid="backup-job-config-filter"
          className="w-full"
        >
          {value === '' && <option value="" disabled>{t('common:filters.value.selectValue')}</option>}
          {/* A linked configuration with no jobs now is still the choice. */}
          {value !== '' && !configs.includes(value) && <option value={value}>{value}</option>}
          {configs.map((name) => <option key={name} value={name}>{name}</option>)}
        </FilterSelect>
      );
    },
    [configs, t],
  );

  return (
    <FilterBar
      state={state}
      fields={fields}
      quickFilters={quickFilters}
      hiddenFields={configs.length === 0 ? NO_CONFIG_YET : undefined}
      supports={supports}
      // Every job is here already: each key narrows the list at once.
      search={{ scope: t('backupJobFilters.search'), wait: false }}
      conditionEditor={conditionEditor}
      testId="backup-job-filter"
      testIds={(part) => (part === 'search' ? 'backup-job-search' : undefined)}
    />
  );
}
