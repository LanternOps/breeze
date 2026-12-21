import { useTranslation } from 'react-i18next';
import type { FilterConditionGroup } from '@breeze/shared';
import { HostedDeviceList } from '../devices/DevicesPage';
import { DeviceListScopeGate } from '../devices/list/DeviceListScopeGate';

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
 * after an update, on the shared device list with a locked preset. Reinstall,
 * Re-check and Dismiss live on the device's Patches tab, where the record is.
 */
export default function MissingAppsTab() {
  const { t } = useTranslation('patches');
  const empty = <p className="px-6 py-8 text-center text-sm text-muted-foreground">{t('missingApps.empty')}</p>;
  return (
    <DeviceListScopeGate empty={empty}>
      {(context) => (
        <HostedDeviceList
          context={context}
          list={{
            listId: LIST_ID,
            hashPrefix: MISSING_APPS_LIST_HASH_PREFIX,
            label: t('missingApps.presetLabel'),
            preset: { filter: MISSING_APPS_FILTER, label: t('missingApps.presetLabel') },
            emptyState: empty,
            testId: LIST_TEST_ID,
          }}
        />
      )}
    </DeviceListScopeGate>
  );
}
