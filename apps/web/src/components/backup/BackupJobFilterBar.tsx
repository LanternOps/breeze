// The shared filter bar with what the backup job list brings to it: the job's
// own fields, with the devices and configurations of the jobs that were read.
import '@/lib/i18n';
import { useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { FilterBar } from '../shared/filter/FilterBar';
import { conditionText } from '../shared/filter/conditionText';
import type { FilterBarProps, FilterBarState, FilterSupports } from '../shared/filter/types';
import { FilterSelect } from '../shared/FilterSelect';
import { devicesOfJobs, type FilteredJob } from './backupJobFilter';
import { backupJobFilterFields, backupJobQuickFilters } from './backupJobFilterCatalog';

export interface BackupJobFilterBarProps {
  state: FilterBarState;
  /** The list's own rule for what it can apply. */
  supports: FilterSupports;
  /** The jobs whose devices can be chosen; null while none could be read, when nothing is known about a device. */
  jobs: readonly FilteredJob[] | null;
  /** The names of the configurations the jobs ran with. */
  configs: readonly string[];
}

export default function BackupJobFilterBar({ state, supports, jobs, configs }: BackupJobFilterBarProps) {
  const { t } = useTranslation('backup');
  const fields = useMemo(() => backupJobFilterFields(t), [t]);
  const quickFilters = useMemo(() => backupJobQuickFilters(t), [t]);

  const devices = useMemo(() => devicesOfJobs(jobs ?? []), [jobs]);
  const hiddenFields = useMemo(
    () => [...(devices.length === 0 ? ['device'] : []), ...(configs.length === 0 ? ['config'] : [])],
    [devices, configs],
  );
  const nameOf = useCallback(
    (id: string) => (jobs === null ? '…' : devices.find((device) => device.id === id)?.name ?? t('backupJobFilters.unknownDevice')),
    [jobs, devices, t],
  );
  const describe = useCallback<NonNullable<FilterBarProps['describe']>>(
    (field, condition) => (field.key === 'device' ? conditionText(field, { ...condition, value: nameOf(String(condition.value ?? '')) }) : undefined),
    [nameOf],
  );

  const conditionEditor = useCallback<NonNullable<FilterBarProps['conditionEditor']>>(
    (field, condition, onChange) => {
      if (field.key !== 'config' && field.key !== 'device') return undefined;
      const value = String(condition.value ?? '');
      const options = field.key === 'device'
        ? devices.map(({ id }) => ({ value: id, label: nameOf(id) }))
        : configs.map((name) => ({ value: name, label: name }));
      return (
        <FilterSelect
          label={field.label}
          value={value}
          onChange={(e) => onChange({ ...condition, operator: 'equals', value: e.target.value })}
          data-testid={`backup-job-${field.key}-filter`}
          className="w-full"
        >
          {value === '' && <option value="" disabled>{t('common:filters.value.selectValue')}</option>}
          {/* A linked device or configuration with no jobs now is still the choice. */}
          {value !== '' && !options.some((option) => option.value === value) && (
            <option value={value}>{field.key === 'device' ? nameOf(value) : value}</option>
          )}
          {options.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </FilterSelect>
      );
    },
    [devices, configs, nameOf, t],
  );

  return (
    <FilterBar
      state={state}
      fields={fields}
      quickFilters={quickFilters}
      hiddenFields={hiddenFields}
      supports={supports}
      // Every job is here already: each key narrows the list at once.
      search={{ scope: t('backupJobFilters.search'), wait: false }}
      conditionEditor={conditionEditor}
      describe={describe}
      testId="backup-job-filter"
      testIds={(part) => (part === 'search' ? 'backup-job-search' : undefined)}
    />
  );
}
