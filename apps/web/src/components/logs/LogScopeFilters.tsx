import { useId, useRef, useState } from 'react';
import { ChevronDown, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import '../../lib/i18n';
import { usePermissions } from '@/lib/permissions';
import { cn } from '@/lib/utils';
import { formatNumber } from '@/lib/i18n/format';
import { useDeviceOptions } from '../../hooks/useDeviceOptions';
import { useOrgScope } from '../../hooks/useOrgScope';
import { deviceDisplayLabel } from '../../lib/deviceDisplayLabel';
import { useAlertSites } from '../alerts/useAlertSites';
import { DeviceOptionPicker } from '../filters/DeviceOptionPicker';
import { ErrorState } from '../shared/states/ErrorState';

type Which = 'device' | 'site';

/** Narrows a log search to devices and sites. Undefined ids are all of them, an empty list is none. */
export function LogScopeFilters({ deviceIds, siteIds, onDevices, onSites }: {
  deviceIds: string[] | undefined;
  siteIds: string[] | undefined;
  onDevices: (ids: string[] | undefined) => void;
  onSites: (ids: string[] | undefined) => void;
}) {
  const { t } = useTranslation('common');
  const { can } = usePermissions();
  const scope = useOrgScope();
  const panelId = useId();
  const toggles = useRef<Partial<Record<Which, HTMLButtonElement | null>>>({});
  const [open, setOpen] = useState<Which | null>(null);
  const [deviceSearch, setDeviceSearch] = useState('');
  const [siteSearch, setSiteSearch] = useState('');
  const chosenDevices = deviceIds ?? [];
  const chosenSites = siteIds ?? [];
  const devices = useDeviceOptions({
    search: deviceSearch,
    includeIds: chosenDevices,
    orgId: scope.orgId ?? undefined,
    allOrgs: scope.scope === 'all',
    enabled: open === 'device' || chosenDevices.length > 0,
  });
  const { sites, failed, retry } = useAlertSites(open === 'site' || chosenSites.length > 0);
  // The list needs its own permission. A site that is chosen already can still be taken off.
  const offerSites = can('sites', 'read') || siteIds !== undefined;

  const valueText = (ids: string[] | undefined, nameOf: (id: string) => string | undefined) => {
    if (!ids) return t('longTail.logs.LogSearch.scope.all');
    if (ids.length === 0) return t('longTail.logs.LogSearch.scope.noneAvailable');
    return (ids.length === 1 && nameOf(ids[0]!))
      || t('longTail.logs.LogSearch.scope.chosen', { count: ids.length, formattedCount: formatNumber(ids.length) });
  };
  const deviceName = (id: string) => {
    const device = devices.options.find((option) => option.id === id);
    return device && deviceDisplayLabel(device.displayName, device.hostname);
  };
  // Only what a whole answer does not hold is said to be missing.
  const missingDevices = devices.state === 'ready' || devices.state === 'empty' || devices.state === 'truncated'
    ? chosenDevices.filter((id) => !devices.options.some((option) => option.id === id)).length
    : 0;
  const missingSites = sites ? chosenSites.filter((id) => !sites.some((site) => site.id === id)).length : 0;
  const missingText = (which: 'devices' | 'sites', count: number) =>
    t(/* i18n-dynamic */ `longTail.logs.LogSearch.scope.missing.${which}.${scope.scope === 'all' ? 'all' : 'org'}`, { formattedCount: formatNumber(count) });
  const orAll = (ids: string[]) => (ids.length > 0 ? ids : undefined);
  const needle = siteSearch.trim().toLowerCase();
  const offeredSites = (sites ?? []).filter((site) => site.name.toLowerCase().includes(needle));

  const button = (which: Which, label: string, chosen: boolean, clearLabel: string, clear: () => void) => (
    <div className="flex min-w-0 max-w-full gap-1">
      <button
        type="button"
        ref={(node) => { toggles.current[which] = node; }}
        aria-expanded={open === which}
        aria-controls={open === which ? panelId : undefined}
        onClick={() => setOpen(open === which ? null : which)}
        data-testid={`log-search-${which}`}
        className="inline-flex min-w-0 max-w-80 items-center gap-2 rounded-md border bg-background px-3 py-1.5 text-sm hover:bg-muted"
      >
        <span className="truncate">{label}</span>
        <ChevronDown className={cn('h-4 w-4 shrink-0 text-muted-foreground transition-transform', open === which && 'rotate-180')} aria-hidden="true" />
      </button>
      {chosen && (
        <button
          type="button"
          aria-label={clearLabel}
          title={clearLabel}
          // The button goes with the choice: the focus stays at the filter.
          onClick={() => { clear(); toggles.current[which]?.focus(); }}
          data-testid={`log-search-${which}-clear`}
          className="inline-flex w-8 shrink-0 items-center justify-center rounded-md border bg-background hover:bg-muted"
        >
          <X className="h-4 w-4" aria-hidden="true" />
        </button>
      )}
    </div>
  );

  return (
    <div className="mt-3">
      <div className="flex flex-wrap gap-2">
        {button(
          'device',
          t('longTail.logs.LogSearch.scope.device', { value: valueText(deviceIds, deviceName) }),
          deviceIds !== undefined,
          t('longTail.logs.LogSearch.scope.clearDevices'),
          () => onDevices(undefined),
        )}
        {offerSites && button(
          'site',
          t('longTail.logs.LogSearch.scope.site', { value: valueText(siteIds, (id) => sites?.find((site) => site.id === id)?.name) }),
          siteIds !== undefined,
          t('longTail.logs.LogSearch.scope.clearSites'),
          () => onSites(undefined),
        )}
      </div>
      {(missingDevices > 0 || missingSites > 0) && (
        <div role="status" className="mt-2 space-y-1 text-sm text-warning-ink">
          {missingDevices > 0 && <p>{missingText('devices', missingDevices)}</p>}
          {missingSites > 0 && <p>{missingText('sites', missingSites)}</p>}
        </div>
      )}
      {open && (
        <div id={panelId} className="mt-2 max-w-xl rounded-md border bg-card p-3" data-testid={`log-search-${open}-panel`}>
          {open === 'device' ? (
            <DeviceOptionPicker
              result={devices}
              selectedIds={chosenDevices}
              onSelectedIdsChange={(ids) => onDevices(orAll(ids))}
              search={deviceSearch}
              onSearchChange={setDeviceSearch}
            />
          ) : failed ? (
            <ErrorState message={t('longTail.logs.LogSearch.scope.sitesFailed')} onRetry={retry} testId="log-search-sites-error" />
          ) : !sites ? (
            <p role="status" className="text-sm text-muted-foreground">{t('states.loading')}</p>
          ) : (
            <div className="space-y-3">
              <input
                type="search"
                aria-label={t('longTail.logs.LogSearch.scope.searchSites')}
                placeholder={t('longTail.logs.LogSearch.scope.searchSites')}
                value={siteSearch}
                onChange={(event) => setSiteSearch(event.target.value)}
                className="h-9 w-full rounded-md border bg-background px-3 text-sm"
              />
              <div className="max-h-64 space-y-1 overflow-y-auto">
                {offeredSites.map((site) => (
                  <label key={site.id} className="flex cursor-pointer items-center gap-3 rounded-md border bg-background px-3 py-2 text-sm hover:bg-muted/40">
                    <input
                      type="checkbox"
                      checked={chosenSites.includes(site.id)}
                      onChange={(event) => onSites(orAll(event.target.checked
                        ? [...chosenSites, site.id]
                        : chosenSites.filter((id) => id !== site.id)))}
                    />
                    <span className="min-w-0 truncate">{site.name}</span>
                  </label>
                ))}
                {offeredSites.length === 0 && (
                  <p className="py-3 text-center text-sm text-muted-foreground">{t('longTail.logs.LogSearch.scope.noSites')}</p>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
