// The shared filter bar with what the two threat lists bring to it: the fields
// of a threat, and the device one is on by its name.
import '@/lib/i18n';
import { useCallback, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { DeviceConditionPicker } from '../shared/DeviceConditionPicker';
import { FilterBar } from '../shared/filter/FilterBar';
import type { FilterBarProps, FilterBarState, FilterSupports } from '../shared/filter/types';
import { threatFilterFields, threatQuickFilters } from './threatFilterCatalog';
import { chosenDevice } from './threatFilterQuery';

export interface ThreatFilterBarProps {
  state: FilterBarState;
  /** The lists' own rule for what they can be asked for. */
  supports: FilterSupports;
  /** The name of the chosen device, once it is known. */
  deviceName: string | undefined;
}

export default function ThreatFilterBar({ state, supports, deviceName }: ThreatFilterBarProps) {
  const { t } = useTranslation('security');
  const fields = useMemo(() => threatFilterFields(t), [t]);
  const quickFilters = useMemo(() => threatQuickFilters(t), [t]);
  const deviceId = chosenDevice(state.filter);

  const describe = useCallback<NonNullable<FilterBarProps['describe']>>(
    (field, { value }) => {
      if (field.key !== 'deviceId') return undefined;
      return deviceName !== undefined && value === deviceId
        ? t('threatFilters.deviceIs', { name: deviceName })
        : t('securitySecurityScanManager.oneDevice');
    },
    [t, deviceId, deviceName],
  );
  const conditionEditor = useCallback<NonNullable<FilterBarProps['conditionEditor']>>(
    (field, condition, onChange) =>
      field.key === 'deviceId' ? (
        <DeviceConditionPicker value={String(condition.value ?? '')} onChange={(value) => onChange({ ...condition, operator: 'equals', value })} />
      ) : undefined,
    [],
  );

  return (
    <FilterBar
      state={state}
      fields={fields}
      quickFilters={quickFilters}
      supports={supports}
      search={{ scope: t('threatFilters.search') }}
      // The endpoint takes one flat list of conditions.
      advanced={false}
      describe={describe}
      conditionEditor={conditionEditor}
      testId="threats-filter"
    />
  );
}
