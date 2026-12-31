import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import type { FilterConditionGroup } from '@breeze/shared';
import { HostedDeviceList } from '../devices/DevicesPage';
import { EmptyState } from '../shared/EmptyState';
import { DeviceListScopeGate } from '../devices/list/DeviceListScopeGate';
import { MISSING_APPS_DEFAULT_COLUMNS, MISSING_APPS_INCLUDE, missingAppsColumns } from './missingAppsList';
import { useMissingAppsActions } from './useMissingAppsActions';

const LIST_ID = 'patches-missing-apps';
/** Prefix of this list's hash keys: its own, so the tabs never share a filter. */
export const MISSING_APPS_LIST_HASH_PREFIX = 'missing';
const LIST_TEST_ID = 'missing-apps-list';

/** Devices with an open broken install (an app a winget update left missing). */
const MISSING_APPS_FILTER: FilterConditionGroup = {
  operator: 'AND',
  conditions: [{ field: 'hasBrokenInstall', operator: 'equals', value: true }],
};

/**
 * The Missing apps tab (#14129): the fleet view of devices with an app missing
 * after an update, on the shared device list with a locked preset, and the
 * Missing app column naming the app and versions (#14618). Reinstall,
 * Re-check and Dismiss run here on a row or on ticked rows, as on the device's
 * Patches tab.
 */
export default function MissingAppsTab() {
  const { t } = useTranslation('patches');
  const columns = useMemo(() => missingAppsColumns(t), [t]);
  const { pageActions, onRowsLoaded, refreshKey, dialog, result } = useMissingAppsActions(MISSING_APPS_LIST_HASH_PREFIX);
  const empty = <EmptyState size="sm" variant="plain" title={t('missingApps.empty')} testId="missing-apps-empty" />;
  return (
    <div className="space-y-4">
    {result}
    <DeviceListScopeGate empty={empty}>
      {(context) => (
        <HostedDeviceList
          context={context}
          list={{
            listId: LIST_ID,
            hashPrefix: MISSING_APPS_LIST_HASH_PREFIX,
            label: t('missingApps.presetLabel'),
            preset: { filter: MISSING_APPS_FILTER, label: t('missingApps.presetLabel') },
            include: MISSING_APPS_INCLUDE,
            extraColumns: columns,
            defaultColumns: MISSING_APPS_DEFAULT_COLUMNS,
            pageActions,
            onRowsLoaded,
            refreshKey,
            emptyState: empty,
            testId: LIST_TEST_ID,
          }}
        />
      )}
    </DeviceListScopeGate>
    {dialog}
    </div>
  );
}
