import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useDeviceOptions } from '../../hooks/useDeviceOptions';

export interface DeviceConditionPickerProps {
  /** The chosen device's id, '' for none yet. */
  value: string;
  onChange(deviceId: string): void;
  /** Where the list's rows are from; its devices are offered. */
  orgId?: string;
  siteId?: string;
  /** The organization to name beside a device, by its site; undefined names none. */
  orgNameOf?(siteId: string | null): string | undefined;
}

/** Chooses the one device of an "of this device" condition of a list's filter by name. */
export function DeviceConditionPicker({ value, onChange, orgId, siteId, orgNameOf }: DeviceConditionPickerProps) {
  const { t } = useTranslation('common');
  const name = useId();
  const [search, setSearch] = useState('');
  const { options, state, retry } = useDeviceOptions({ search, orgId, siteId, includeIds: value ? [value] : undefined });
  const loading = state === 'loading' || state === 'stale';
  return (
    <div className="space-y-2" data-testid="device-condition-picker">
      <input
        type="search"
        value={search}
        onChange={(event) => setSearch(event.target.value)}
        placeholder={t('deviceConditionPicker.search')}
        aria-label={t('deviceConditionPicker.search')}
        data-testid="device-condition-picker-search"
        className="h-8 w-full rounded-md border bg-background px-2 text-sm max-sm:h-10"
      />
      {state === 'error' ? (
        <div role="alert" className="flex items-center justify-between gap-2 text-xs">
          <span>{t('deviceConditionPicker.failed')}</span>
          <button type="button" onClick={retry} className="rounded-md border px-2 py-1 font-medium hover:bg-muted">
            {t('actions.retry')}
          </button>
        </div>
      ) : (
        <div role="radiogroup" aria-label={t('deviceConditionPicker.label')} aria-busy={loading} className="max-h-44 overflow-y-auto rounded border">
          {options.length === 0 && (
            <p className="px-2 py-1 text-xs text-muted-foreground">
              {loading ? t('states.loading') : t('deviceConditionPicker.none')}
            </p>
          )}
          {options.map((device) => {
            const org = orgNameOf?.(device.siteId);
            return (
            <label key={device.id} className="flex cursor-pointer items-center gap-2 px-2 py-1 text-xs hover:bg-muted max-sm:min-h-10">
              <input
                type="radio"
                name={name}
                checked={device.id === value}
                onChange={() => onChange(device.id)}
                data-testid={`device-condition-picker-option-${device.id}`}
              />
              <span className="truncate" title={device.hostname}>{device.displayName || device.hostname}</span>
              {org && <span className="ml-auto shrink-0 text-muted-foreground">{org}</span>}
            </label>
            );
          })}
        </div>
      )}
    </div>
  );
}
