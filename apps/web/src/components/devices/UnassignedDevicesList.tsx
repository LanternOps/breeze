import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { Inbox, RefreshCw } from 'lucide-react';
import { formatDateTime } from '../../lib/dateTimeFormat';
import { EmptyState } from '../shared/EmptyState';
import { ENTITY_LINK_CLASS } from '../shared/EntityLink';
import HashLink from '../shared/HashLink';
import { ObjectList, type ListColumn, type ListLoadError, type ObjectAction } from '../shared/list';
import { formatDeviceSummaryOs } from './osDisplay';
import type { ParkedDeviceRow } from './UnassignedDevicesPage';
import '../../lib/i18n';

/** The largest batch POST /pre-assignment/devices/assign-bulk accepts. */
export const MAX_BATCH = 50;

const LIST_ID = 'devices.unassigned';
const DEFAULT_COLUMNS = ['hostname', 'os', 'serial', 'mac', 'deployKey', 'parkedAt', 'lastSeen'];

const timeOf = (value: string | null): number | null => {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
};

export interface UnassignedDevicesListProps {
  /** Every device waiting in the holding area (GET /pre-assignment/devices). */
  devices: ParkedDeviceRow[];
  /** The deploy key the devices are narrowed to; null for all. */
  keyName?: string | null;
  loading: boolean;
  loadError: string | null;
  onRefresh(): void;
  /** Opens the assign dialog for one device. */
  onAssign(deviceId: string): void;
  /** Opens the assign dialog for a batch of 2 to `MAX_BATCH` devices. */
  onAssignBatch(deviceIds: string[]): void;
  /** The deploy keys, or those of one name; absent for a person who may not see them. */
  deployKeysHref?: (name?: string) => string;
}

/**
 * The holding area's devices on the shared list core (`ObjectList`), shown
 * on the Devices tab. The rows are the page's own read of
 * GET /pre-assignment/devices, never the device list's query: parked devices
 * are not in the device list, and the page keeps its own access rules. The
 * whole holding area is at most 50 devices, so the list sorts and pages it in
 * the browser.
 */
export function UnassignedDevicesList({ devices, keyName = null, loading, loadError, onRefresh, onAssign, onAssignBatch, deployKeysHref }: UnassignedDevicesListProps) {
  const { t } = useTranslation('devices');
  const never = t('unassignedDevices.never');

  const columns = useMemo<ListColumn<ParkedDeviceRow>[]>(() => {
    const text = (value: string | null) => value ?? '—';
    return [
      // Plain text: a parked device has no record page a technician can open yet.
      { id: 'hostname', label: t('unassignedDevices.columns.hostname'), cell: (d) => <span className="font-medium">{d.hostname}</span>, sortKey: 'hostname', exportValue: (d) => d.hostname, locked: true, card: 'title' },
      { id: 'os', label: t('unassignedDevices.columns.os'), cell: (d) => formatDeviceSummaryOs(d.osType, d.osVersion), sortKey: 'os', exportValue: (d) => formatDeviceSummaryOs(d.osType, d.osVersion), card: 'subtitle' },
      { id: 'serial', label: t('unassignedDevices.columns.serial'), cell: (d) => text(d.serialNumber), sortKey: 'serial', exportValue: (d) => d.serialNumber },
      { id: 'mac', label: t('unassignedDevices.columns.mac'), cell: (d) => text(d.primaryMacAddress), sortKey: 'mac', exportValue: (d) => d.primaryMacAddress },
      { id: 'deployKey', label: t('unassignedDevices.columns.deployKey'), cell: (d) => (d.deployKeyName && deployKeysHref ? <HashLink hash={deployKeysHref(d.deployKeyName)} className={ENTITY_LINK_CLASS}>{d.deployKeyName}</HashLink> : text(d.deployKeyName)), sortKey: 'deployKey', exportValue: (d) => d.deployKeyName },
      { id: 'parkedAt', label: t('unassignedDevices.columns.parkedAt'), cell: (d) => formatDateTime(d.parkedAt, { fallback: never }), sortKey: 'parkedAt', exportValue: (d) => timeOf(d.parkedAt) },
      { id: 'lastSeen', label: t('unassignedDevices.columns.lastSeen'), cell: (d) => formatDateTime(d.lastSeenAt, { fallback: never }), sortKey: 'lastSeen', exportValue: (d) => timeOf(d.lastSeenAt) },
    ];
  }, [t, never, deployKeysHref]);

  // No `permission` on either action: who may assign is the holding-area routes' rule
  // (the read above already answered 403 to anyone else), as on the page table.
  const actions = useMemo<ObjectAction<ParkedDeviceRow, unknown>[]>(() => [
    {
      id: 'assign',
      label: t('unassignedDevices.assign'),
      appliesTo: () => true,
      surfaces: ['row'],
      primary: true,
      run: async (targets) => {
        if (targets.mode === 'ids' && targets.ids.length === 1) onAssign(targets.ids[0]!);
      },
    },
    {
      id: 'assign-selected',
      label: t('unassignedDevices.assign'),
      appliesTo: () => true,
      surfaces: ['bulk'],
      // One device is assigned from its row, with the reattach choice.
      minTargets: 2,
      maxTargets: MAX_BATCH,
      matching: false,
      run: async (targets) => {
        if (targets.mode === 'ids') onAssignBatch(targets.ids);
      },
    },
  ], [t, onAssign, onAssignBatch]);

  const error = useMemo<ListLoadError | null>(() => (loadError ? { kind: 'network', message: loadError } : null), [loadError]);

  return (
    <ObjectList<ParkedDeviceRow, unknown>
      listId={LIST_ID}
      label={t('unassignedDevices.title')}
      object={t('common:stateParts.objects.devices')}
      columns={columns}
      defaultColumns={DEFAULT_COLUMNS}
      source={{ kind: 'static', rows: devices, loading, error, onRetry: onRefresh }}
      getRowId={(d) => d.id}
      getRowLabel={(d) => d.hostname}
      actions={actions}
      toolbar={(api) => (
        <>
          <button
            type="button"
            onClick={onRefresh}
            className="inline-flex h-9 items-center gap-2 rounded-md border px-3 text-sm hover:bg-muted"
            data-testid="parked-devices-refresh"
          >
            <RefreshCw className="h-4 w-4" aria-hidden="true" />
            {t('unassignedDevices.refresh')}
          </button>
          {api.selection.mode === 'ids' && api.selection.rowIds.length >= MAX_BATCH && (
            <p className="text-xs text-warning" data-testid="parked-devices-selection-cap">
              {t('unassignedDevices.selectionCap', { max: MAX_BATCH })}
            </p>
          )}
        </>
      )}
      states={{
        empty: keyName !== null ? (
          <EmptyState icon={<Inbox className="h-7 w-7" />} title={t('unassignedDevices.noneOfKey', { name: keyName })} testId="parked-devices-empty" />
        ) : (
          <EmptyState
            icon={<Inbox className="h-7 w-7" />}
            title={t('unassignedDevices.empty')}
            description={deployKeysHref ? t('unassignedDevices.emptyNext') : t('unassignedDevices.emptyNextTechnician')}
            action={deployKeysHref && (
              <HashLink hash={deployKeysHref()} className="rounded-md border px-3 py-2 text-sm font-medium hover:bg-muted" data-testid="parked-devices-empty-keys">
                {t('unassignedDevices.openDeployKeys')}
              </HashLink>
            )}
            testId="parked-devices-empty"
          />
        ),
      }}
      testId="parked-devices"
    />
  );
}
