import { useId, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { usePermissions } from '../../lib/permissions';
import { cn } from '@/lib/utils';
import { useDeviceOptions } from '../../hooks/useDeviceOptions';
import { useOrgScope } from '../../hooks/useOrgScope';
import { deviceDisplayLabel } from '../../lib/deviceDisplayLabel';
import { DeviceOptionPicker } from '../filters/DeviceOptionPicker';
import { SearchBox } from '../shared/filter/SearchBox';
import type { RequestFilters } from './requestsHash';
import { FLOW_KEYS, STATUS_KEYS, type ElevationFlowType, type ElevationStatus } from './types';
import { selectClass } from './ui';

const STATUS_OPTIONS = ['', ...Object.keys(STATUS_KEYS)] as (ElevationStatus | '')[];
const FLOW_OPTIONS = ['', ...Object.keys(FLOW_KEYS)] as (ElevationFlowType | '')[];
const labelClass = 'flex min-w-0 max-w-full items-center gap-2 text-sm';

/** The filter bar of the Requests tab. `organizations` is empty when there is nothing to choose between. */
export default function PamRequestFilters({ filters, onChange, organizations, count }: {
  filters: RequestFilters;
  onChange: (next: Partial<RequestFilters>) => void;
  organizations: { id: string; name: string }[];
  count: ReactNode;
}) {
  const { t } = useTranslation('security');
  const { can } = usePermissions();
  const scope = useOrgScope();
  const panelId = useId();
  const toggle = useRef<HTMLButtonElement>(null);
  const [picking, setPicking] = useState(false);
  const [deviceSearch, setDeviceSearch] = useState('');
  const { deviceId } = filters;
  const chosen = deviceId ? [deviceId] : [];
  const devices = useDeviceOptions({
    search: deviceSearch,
    includeIds: chosen,
    orgId: scope.orgId ?? undefined,
    allOrgs: scope.scope === 'all',
    enabled: picking || deviceId !== '',
  });
  const device = devices.options.find((option) => option.id === deviceId);
  const deviceName = !deviceId
    ? t('pamPamRequestsTab.filters.allDevices')
    : device ? deviceDisplayLabel(device.displayName, device.hostname) : t('pamPamRequestsTab.filters.oneDevice');

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-3">
        <SearchBox
          framed
          className="sm:h-9 sm:w-72"
          value={filters.search}
          onChange={(search) => onChange({ search })}
          scope={t('pamPamRequestsTab.filters.search')}
          testId="pam-requests-search"
        />
        <label className={labelClass}>
          <span className="font-medium text-muted-foreground">{t('pamPamRequestsTab.filters.status', { defaultValue: 'Status' })}</span>
          <select
            value={filters.status}
            onChange={(e) => onChange({ status: e.target.value as ElevationStatus | '' })}
            data-testid="pam-filter-status"
            className={selectClass}
          >
            {STATUS_OPTIONS.map((s) => (
              <option key={s || 'all'} value={s}>
                {s ? t(/* i18n-dynamic */ STATUS_KEYS[s]) : t('pamPamRequestsTab.filters.allStatuses', { defaultValue: 'All statuses' })}
              </option>
            ))}
          </select>
        </label>
        <label className={labelClass}>
          <span className="font-medium text-muted-foreground">{t('pamPamRequestsTab.filters.flow', { defaultValue: 'Flow' })}</span>
          <select
            value={filters.flowType}
            onChange={(e) => onChange({ flowType: e.target.value as ElevationFlowType | '' })}
            data-testid="pam-filter-flow"
            className={selectClass}
          >
            {FLOW_OPTIONS.map((f) => (
              <option key={f || 'all'} value={f}>
                {f ? t(/* i18n-dynamic */ FLOW_KEYS[f]) : t('pamPamRequestsTab.filters.allFlows', { defaultValue: 'All flows' })}
              </option>
            ))}
          </select>
        </label>
        {organizations.length > 0 && (
          <label className={labelClass}>
            <span className="font-medium text-muted-foreground">{t('pamPamRequestsTab.filters.organization')}</span>
            <select
              value={filters.orgId}
              onChange={(e) => onChange({ orgId: e.target.value })}
              data-testid="pam-filter-org"
              className={`${selectClass} min-w-0 max-w-60`}
            >
              <option value="">{t('pamPamRequestsTab.filters.allOrganizations')}</option>
              {filters.orgId && !organizations.some((o) => o.id === filters.orgId) && (
                <option value={filters.orgId}>{filters.orgId}</option>
              )}
              {organizations.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}
            </select>
          </label>
        )}
        {(can('devices', 'read') || deviceId) && (
          <div className="flex min-w-0 max-w-full gap-1">
            <button
              type="button"
              ref={toggle}
              aria-expanded={picking}
              aria-controls={picking ? panelId : undefined}
              onClick={() => setPicking(!picking)}
              data-testid="pam-filter-device"
              className={`${selectClass} inline-flex min-w-0 max-w-80 items-center gap-2 hover:bg-muted`}
            >
              <span className="truncate">{t('pamPamRequestsTab.filters.device', { value: deviceName, interpolation: { escapeValue: false } })}</span>
              <ChevronDown className={cn('h-4 w-4 shrink-0 text-muted-foreground transition-transform', picking && 'rotate-180')} aria-hidden="true" />
            </button>
            {deviceId && (
              <button
                type="button"
                aria-label={t('pamPamRequestsTab.filters.clearDevice')}
                title={t('pamPamRequestsTab.filters.clearDevice')}
                // The button goes with the choice: the focus stays at the filter.
                onClick={() => { onChange({ deviceId: '' }); toggle.current?.focus(); }}
                data-testid="pam-filter-device-clear"
                className="inline-flex w-9 shrink-0 items-center justify-center rounded-md border bg-background hover:bg-muted"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            )}
          </div>
        )}
        {count}
      </div>
      {picking && (
        <div id={panelId} className="max-w-xl rounded-md border bg-card p-3" data-testid="pam-filter-device-panel">
          <DeviceOptionPicker
            result={devices}
            selectionMode="single"
            selectedIds={chosen}
            // An arrow key chooses at once, so the list stays open until the button closes it.
            onSelectedIdsChange={(ids) => onChange({ deviceId: ids[0] ?? '' })}
            search={deviceSearch}
            onSearchChange={setDeviceSearch}
          />
        </div>
      )}
    </div>
  );
}
