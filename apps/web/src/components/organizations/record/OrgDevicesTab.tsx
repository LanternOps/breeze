import { useTranslation } from 'react-i18next';
import { PinnedDeviceList } from '@/components/devices/DevicesPage';
import { ORG_DEVICES_LIST_ID } from '@/components/devices/list/legacyStorage';
import { ORG_TAB_COLUMN_PRESET } from '@/components/devices/columnVisibility';
import { navigateTo } from '@/lib/navigation';
import { applyOrgSwitch } from '@/lib/orgSwitch';
import { usePermissions } from '@/lib/permissions';
import { useOrgStore } from '@/stores/orgStore';

export interface OrgDevicesTabProps {
  orgId: string;
  orgName: string;
}

/**
 * Leaving the record for the fleet page works in the ambient org, so switch to
 * this one first — or, when the workspace already is this org, just go.
 */
function useSwitchToOrg(orgId: string, orgName: string) {
  const { t } = useTranslation('organizations');
  return (destination: string) => {
    if (useOrgStore.getState().currentOrgId === orgId) {
      void navigateTo(destination);
      return;
    }
    void applyOrgSwitch(orgId, t('orgRecord.actions.workHereToast', { orgName }), destination);
  };
}

/**
 * The organization record's Devices tab: the shared device list, pinned to
 * this org (`scope.orgIds`), whatever the org switcher points at. Its settings
 * live under their own list id; the Organization column is not offered. The
 * Devices page supplies its row and bulk actions, dialogs and filter value
 * pickers, read for this org (#14310).
 */
export default function OrgDevicesTab({ orgId, orgName }: OrgDevicesTabProps) {
  const { t } = useTranslation('organizations');
  const { can } = usePermissions();
  const canAddDevice = can('organizations', 'write');
  const switchTo = useSwitchToOrg(orgId, orgName);
  return (
    <div data-testid="org-devices-tab" className="space-y-4">
      <PinnedDeviceList
        orgId={orgId}
        orgName={orgName}
        list={{
          listId: ORG_DEVICES_LIST_ID,
          hashPrefix: 'devices',
          defaultColumns: ORG_TAB_COLUMN_PRESET.defaultVisible,
          testId: 'org-devices-list-v2',
          emptyState: (
            <div
              data-testid="org-devices-empty"
              className="flex flex-col items-start gap-3 p-6 text-sm"
            >
              <p className="text-muted-foreground">{t('orgRecord.devices.noneEnrolled', { orgName })}</p>
              {canAddDevice && (
                <button
                  type="button"
                  data-testid="org-devices-add"
                  onClick={() => switchTo('/devices#add-device')}
                  className="inline-flex h-9 items-center rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:bg-primary/90"
                >
                  {t('orgRecord.devices.addDevice')}
                </button>
              )}
            </div>
          ),
        }}
      />
    </div>
  );
}
