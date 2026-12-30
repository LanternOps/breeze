import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { ENABLE_ENDPOINT_MESSAGING } from '@/lib/featureFlags';
import type { CategoryKey } from '../../lib/postureCategories';
import type { DeviceListContext } from '../../lib/deviceList/deviceListClient';
import { DeviceListView } from './list/DeviceListView';
import {
  FLEET_POSTURE_DEFAULT_COLUMNS,
  FLEET_POSTURE_HASH_PREFIX,
  FLEET_POSTURE_LIST_ID,
  isPostureStatus,
  postureColumns,
  postureFilterFields,
  postureInclude,
  posturePreset,
} from './fleetPostureList';
import { useListDeviceActions } from './useListDeviceActions';

export interface FleetPostureDrillDownProps {
  category: CategoryKey;
  product: string;
  /** The summary row's detection status. */
  status: string;
  /** The organization whose count this drill-down explains. */
  orgId: string;
}

const LIST_TEST_ID = 'posture-drilldown-list';

/**
 * The devices behind one product count of the report, on the shared device
 * list: the `managementPosture` projection for the row's category, product and
 * status, locked to devices that report it, in the row's organization.
 */
export function FleetPostureDrillDown({ category, product, status, orgId }: FleetPostureDrillDownProps) {
  const { t } = useTranslation('devices');
  // The count is one organization's, also in "All organizations" mode.
  const context = useMemo<DeviceListContext>(() => ({ scope: 'org', orgId }), [orgId]);
  const knownStatus = isPostureStatus(status) ? status : null;
  const include = useMemo(
    () => (knownStatus ? postureInclude(category, product, knownStatus) : undefined),
    [category, product, knownStatus],
  );
  const preset = useMemo(() => posturePreset(t, product, status), [t, product, status]);
  const columns = useMemo(() => postureColumns(t), [t]);
  const filterFields = useMemo(() => postureFilterFields(t), [t]);
  const actions = useListDeviceActions({ context, scopeKey: JSON.stringify([category, product, status, orgId]) });

  // The scan defines three statuses and the projection takes no other; a
  // summary row with another one cannot be listed exactly, so it is not listed.
  if (!include) {
    return (
      <p className="border-t border-border bg-muted/30 p-3 text-sm text-muted-foreground" data-testid="posture-drilldown-unavailable">
        {t('fleetPosture.drilldownUnavailable')}
      </p>
    );
  }

  return (
    <div className="border-t border-border bg-muted/30 p-3">
      <DeviceListView
        listId={FLEET_POSTURE_LIST_ID}
        hashPrefix={FLEET_POSTURE_HASH_PREFIX}
        label={preset.label}
        context={context}
        preset={preset}
        include={include}
        extraColumns={columns}
        defaultColumns={FLEET_POSTURE_DEFAULT_COLUMNS}
        filterFields={filterFields}
        handlers={actions.handlers}
        onMatchingTargets={actions.onMatchingTargets}
        messagingEnabled={ENABLE_ENDPOINT_MESSAGING}
        emptyState={<p className="px-6 py-8 text-center text-sm text-muted-foreground">{t('fleetPosture.drilldownEmpty')}</p>}
        testId={LIST_TEST_ID}
      />
      {actions.dialogs}
    </div>
  );
}
