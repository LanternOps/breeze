import { useEffect, useMemo } from 'react';
import { Search } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { formatOsLabel } from '../devices/formatOsLabel';
import type { UseDeviceOptionsResult } from '../../hooks/useDeviceOptions';
import { deviceOrgName, useDeviceOrgNamer } from './deviceOrganization';

export type DeviceOptionPickerProps = {
  result: UseDeviceOptionsResult;
  selectedIds: string[];
  onSelectedIdsChange: (ids: string[]) => void;
  /** Select all, when the caller tells it from a single tick (it drops the ticks of `outsideIds`). Default: `onSelectedIdsChange`. */
  onSelectAll?: (ids: string[]) => void;
  search: string;
  onSearchChange: (search: string) => void;
  selectionMode?: 'single' | 'multiple';
  showSelectAll?: boolean;
  /** Selected devices shown beside the offered list, not part of it: marked with `outsideLabel`, and left out of Select all. */
  outsideIds?: ReadonlySet<string>;
  outsideLabel?: string;
  /** Why the list failed, when the caller can say it to the person. Default: that the devices could not be loaded. */
  errorText?: string;
  /** The most devices the page takes: with that many ticked no other can be, and `limitText` stands beside each. */
  maxSelected?: number;
  limitText?: string;
  /** Names the site beside the system, where devices of several sites are told apart. With devices of several organizations it always stands there, behind the organization. */
  showSite?: boolean;
  /** Off where the page reads each chosen device itself and names those it cannot read. Default: on. */
  showUnresolved?: boolean;
  onCanSubmitChange?: (canSubmit: boolean) => void;
  disabled?: boolean;
  className?: string;
};

const knownOs = (os: string | null | undefined): boolean => !!os && os !== 'unknown';

export function DeviceOptionPicker({
  result,
  selectedIds,
  onSelectedIdsChange,
  onSelectAll = onSelectedIdsChange,
  search,
  onSearchChange,
  selectionMode = 'multiple',
  showSelectAll = false,
  outsideIds,
  outsideLabel,
  errorText,
  maxSelected = Infinity,
  limitText,
  showSite = false,
  showUnresolved = true,
  onCanSubmitChange,
  disabled = false,
  className = '',
}: DeviceOptionPickerProps) {
  const { t } = useTranslation('devices');
  const orgName = useDeviceOrgNamer(result.options);
  const optionIds = useMemo(
    () => new Set(result.options.map((option) => option.id)),
    [result.options],
  );
  const unresolvedIds = selectedIds.filter((id) => !optionIds.has(id));
  const canSubmit = result.canSubmit && unresolvedIds.length === 0 && !disabled;

  useEffect(() => {
    onCanSubmitChange?.(canSubmit);
  }, [canSubmit, onCanSubmitChange]);

  const toggle = (id: string, checked: boolean) => {
    if (selectionMode === 'single') {
      onSelectedIdsChange(checked ? [id] : []);
      return;
    }
    const next = new Set(selectedIds);
    if (checked) next.add(id);
    else next.delete(id);
    onSelectedIdsChange([...next]);
  };

  // `truncated` also covers a chosen device the answer lacks: unmentioned, an empty list is just empty.
  const nothingFound = result.state === 'empty'
    || (!showUnresolved && result.state === 'truncated' && result.options.length === 0);
  const choicesDisabled = disabled
    || result.state === 'loading'
    || result.state === 'stale'
    || result.state === 'error';
  const complete = !!result.page && !result.page.hasMore;
  const selectAllIds = result.options.map((option) => option.id).filter((id) => !outsideIds?.has(id));

  return (
    <div className={`space-y-3 ${className}`}>
      <div className="relative">
        <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
        <input
          type="search"
          aria-label={t('deviceOptionPicker.search')}
          value={search}
          onChange={(event) => onSearchChange(event.target.value)}
          placeholder={t('deviceOptionPicker.search')}
          // Open while devices load: the person may be typing, or was just brought here.
          disabled={disabled}
          className="h-9 w-full rounded-md border bg-background pl-9 pr-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring disabled:cursor-not-allowed disabled:opacity-60"
        />
      </div>

      {result.state === 'loading' && (
        <p role="status" className="py-3 text-center text-sm text-muted-foreground">
          {t('deviceOptionPicker.loading')}
        </p>
      )}
      {result.state === 'stale' && (
        <p role="status" className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-200">
          {t('deviceOptionPicker.stale')}
        </p>
      )}
      {result.state === 'error' && (
        <div role="alert" className="flex items-center justify-between gap-3 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          <span>{errorText ?? t('deviceOptionPicker.failed')}</span>
          <button type="button" onClick={result.retry} className="font-medium underline underline-offset-2">
            {t('common:actions.retry')}
          </button>
        </div>
      )}
      {showUnresolved && unresolvedIds.length > 0 && result.state !== 'loading' && result.state !== 'error' && (
        <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {t('deviceOptionPicker.unresolved', { count: unresolvedIds.length })}
        </p>
      )}
      {result.state === 'truncated' && unresolvedIds.length === 0 && (
        <p role="alert" className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-200">
          {t('deviceOptionPicker.truncated')}
        </p>
      )}

      {nothingFound && (
        <p className="py-4 text-center text-sm text-muted-foreground">{t('deviceOptionPicker.empty')}</p>
      )}

      {result.options.length > 0 && (
        <div className="max-h-64 space-y-1 overflow-y-auto" aria-label={t('deviceOptionPicker.choices')}>
          {result.options.map((device) => {
            const checked = selectedIds.includes(device.id);
            const blocked = !checked && selectedIds.length >= maxSelected;
            const label = device.displayName?.trim() || device.hostname;
            const system = knownOs(device.osType) && formatOsLabel(device.osType, null);
            const facts = orgName ? [deviceOrgName(device, orgName), device.siteName, system] : showSite ? [system, device.siteName] : [];
            return (
              <label
                key={device.id}
                className="flex cursor-pointer items-center gap-3 rounded-md border bg-background px-3 py-2 text-sm transition hover:bg-muted/40 has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-60"
              >
                <input
                  type={selectionMode === 'single' ? 'radio' : 'checkbox'}
                  name={selectionMode === 'single' ? 'device-option' : undefined}
                  checked={checked}
                  disabled={choicesDisabled || blocked}
                  onChange={(event) => toggle(device.id, event.target.checked)}
                  className="h-4 w-4 border-muted text-primary focus:ring-primary"
                />
                <div className="min-w-0 flex-1">
                  <span className="block wrap-anywhere font-medium">{label}</span>
                  {label !== device.hostname && (
                    <span className="block wrap-anywhere text-xs text-muted-foreground">{device.hostname}</span>
                  )}
                  {/* OS and status read as the Devices list reads them (#14388). */}
                  <span className="block wrap-anywhere text-xs text-muted-foreground">
                    {orgName || showSite ? facts.filter(Boolean).join(' · ') : formatOsLabel(device.osType, null)}
                  </span>
                </div>
                {outsideIds?.has(device.id) && (
                  <span className="rounded-full bg-warning/10 px-2 py-0.5 text-[10px] font-medium text-warning-ink">{outsideLabel}</span>
                )}
                {blocked && limitText && <span className="text-xs text-muted-foreground">{limitText}</span>}
                <span className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                  device.status === 'online'
                    ? 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400'
                    : 'bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-400'
                }`}>
                  {t(/* i18n-dynamic */ `deviceList.statuses.full.${device.status}`, { defaultValue: device.status })}
                </span>
              </label>
            );
          })}
        </div>
      )}

      <div className="flex items-center justify-between gap-2">
        {result.page?.hasMore && (
          <button
            type="button"
            onClick={() => void result.loadMore()}
            disabled={disabled || result.state === 'loading' || result.state === 'stale'}
            className="text-sm font-medium text-primary hover:underline disabled:cursor-not-allowed disabled:opacity-60"
          >
            {t('deviceOptionPicker.loadMore')}
          </button>
        )}
        {showSelectAll && complete && canSubmit && selectAllIds.length > 0 && selectionMode === 'multiple' && (
          <button
            type="button"
            onClick={() => onSelectAll(selectAllIds)}
            className="ml-auto text-sm font-medium text-primary hover:underline"
          >
            {t('deviceOptionPicker.selectAll')}
          </button>
        )}
      </div>
    </div>
  );
}
