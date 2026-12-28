import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type { DeviceListQuery } from '@breeze/shared';
import { ENABLE_ENDPOINT_MESSAGING } from '@/lib/featureFlags';
import type { CategoryKey } from '../../lib/postureCategories';
import type { DeviceListContext } from '../../lib/deviceList/deviceListClient';
import { DeviceListView } from './list/DeviceListView';
import {
  FLEET_POSTURE_HASH_PREFIX,
  FLEET_POSTURE_SCAN_DEFAULT_COLUMNS,
  FLEET_POSTURE_SCAN_LIST_ID,
  postureColumns,
  postureFilterFields,
  postureScanPreset,
  type PostureScanSet,
} from './fleetPostureList';
import { useListDeviceActions } from './useListDeviceActions';

export interface FleetPostureScanListProps {
  set: PostureScanSet;
  category: CategoryKey;
  /** The freshness window the open report counts with. */
  stalenessDays: number;
  /** The organization in the header; null when the report counts all of them. */
  orgId: string | null;
}

/**
 * The devices behind the report's "Never scanned" and "Stale scans" counts, on
 * the shared device list, over the organizations the counts cover.
 */
export function FleetPostureScanList({ set, category, stalenessDays, orgId }: FleetPostureScanListProps) {
  const { t } = useTranslation('devices');
  const context = useMemo<DeviceListContext>(() => (orgId ? { scope: 'org', orgId } : { scope: 'all' }), [orgId]);
  const include = useMemo<NonNullable<DeviceListQuery['include']>>(
    () => [{ name: 'managementPosture', args: { category } }],
    [category],
  );
  const preset = useMemo(() => postureScanPreset(t, set, stalenessDays), [t, set, stalenessDays]);
  const columns = useMemo(() => postureColumns(t).filter((column) => column.id === 'postureScannedAt'), [t]);
  const filterFields = useMemo(
    () => postureFilterFields(t).filter((field) => field.key === 'managementPosture.scannedAt'),
    [t],
  );
  const actions = useListDeviceActions({ context, scopeKey: JSON.stringify([set, category, stalenessDays, orgId]) });

  return (
    <div className="rounded-md border border-border bg-muted/30 p-3" data-testid={`posture-scan-list-${set}`}>
      <DeviceListView
        listId={FLEET_POSTURE_SCAN_LIST_ID}
        hashPrefix={FLEET_POSTURE_HASH_PREFIX}
        label={preset.label}
        context={context}
        preset={preset}
        include={include}
        extraColumns={columns}
        defaultColumns={FLEET_POSTURE_SCAN_DEFAULT_COLUMNS}
        filterFields={filterFields}
        handlers={actions.handlers}
        onMatchingTargets={actions.onMatchingTargets}
        messagingEnabled={ENABLE_ENDPOINT_MESSAGING}
        emptyState={<p className="px-6 py-8 text-center text-sm text-muted-foreground">{t('fleetPosture.scanListEmpty')}</p>}
        testId="posture-scan-list"
      />
      {actions.dialogs}
    </div>
  );
}
