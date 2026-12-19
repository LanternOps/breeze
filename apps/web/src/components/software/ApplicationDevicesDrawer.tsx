import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { ENABLE_ENDPOINT_MESSAGING } from '@/lib/featureFlags';
import { useOrgStore } from '@/stores/orgStore';
import type { DeviceListContext } from '@/lib/deviceList/deviceListClient';
import { Drawer } from '../shared/Drawer';
import { DeviceListView, type DeviceRowsHandler } from '../devices/list/DeviceListView';
import {
  SOFTWARE_APP_DEVICES_DEFAULT_COLUMNS,
  SOFTWARE_APP_DEVICES_LIST_ID,
  SOFTWARE_APP_DEVICES_PAGE_ACTIONS,
  softwareInclude,
  softwareInstalledPreset,
  softwareVersionColumn,
} from './softwareDeviceList';

type Props = {
  softwareName: string;
  vendor?: string | null;
  /** One site's devices only (#14521): the inventory's resolved site filter. */
  siteId?: string;
  onClose: () => void;
};

// Deploy software hands the selection to the deploy wizard through the
// registry; the handler only has to exist.
const HANDLERS: Record<string, DeviceRowsHandler> = { 'deploy-software': () => undefined };

/**
 * The Software Inventory application drawer on the shared device list (#13115):
 * the devices that have the application, with the list's selection, bulk bar,
 * row menu, sorts, columns and "Open in Devices". "Select all matching" hands
 * its query to the deploy wizard, which confirms it (and says the software
 * filter is what devices report about themselves). The list's keys use the
 * `devices.` hash prefix, so they do not collide with the inventory's.
 */
export default function ApplicationDevicesDrawer({ softwareName, vendor, siteId, onClose }: Props) {
  const { t } = useTranslation('policies');
  const include = useMemo(() => softwareInclude(softwareName, vendor), [softwareName, vendor]);
  const preset = useMemo(
    () => softwareInstalledPreset(softwareName, vendor, siteId),
    [softwareName, vendor, siteId],
  );
  const extraColumns = useMemo(() => [softwareVersionColumn()], []);
  // The inventory row counts the header's organization; the drawer lists the same
  // organization's devices, so the number clicked is the number shown (#14312).
  const currentOrgId = useOrgStore((state) => state.currentOrgId);
  const context = useMemo<DeviceListContext>(
    () => (currentOrgId ? { scope: 'org', orgId: currentOrgId } : { scope: 'all' }),
    [currentOrgId],
  );

  return (
    <Drawer
      open
      onClose={onClose}
      width="max-w-5xl"
      dataTestId="software-app-devices-drawer"
      title={
        <span className="block min-w-0">
          <span className="block truncate">{t('software.deviceDrawer.devicesWith', { name: softwareName })}</span>
          {vendor && (
            <span className="block truncate text-sm font-normal text-muted-foreground">
              {t('software.deviceDrawer.by', { vendor })}
            </span>
          )}
        </span>
      }
    >
      <DeviceListView
        listId={SOFTWARE_APP_DEVICES_LIST_ID}
        hashPrefix="devices"
        context={context}
        preset={preset}
        include={include}
        extraColumns={extraColumns}
        defaultColumns={SOFTWARE_APP_DEVICES_DEFAULT_COLUMNS}
        handlers={HANDLERS}
        pageActions={SOFTWARE_APP_DEVICES_PAGE_ACTIONS}
        messagingEnabled={ENABLE_ENDPOINT_MESSAGING}
        emptyState={
          <p className="px-6 py-8 text-center text-sm text-muted-foreground">
            {t('software.deviceDrawer.noDevicesFoundWithThisSoftware')}
          </p>
        }
        testId="software-app-devices-list"
      />
    </Drawer>
  );
}
