import { useTranslation } from 'react-i18next';
import { PinnedDeviceList } from '@/components/devices/DevicesPage';
import { ORG_TAB_COLUMN_PRESET } from '@/components/devices/columnVisibility';
import { navigateTo } from '@/lib/navigation';
import { applyOrgSwitch } from '@/lib/orgSwitch';
import { usePermissions } from '@/lib/permissions';
import { siteAddDevice } from '@/lib/siteLinks';
import { useOrgStore } from '@/stores/orgStore';

export interface SiteRecordSite {
  id: string;
  name: string;
  orgId: string;
  timezone: string;
  status?: string;
  address?: { line1?: string; line2?: string; city?: string; state?: string; postalCode?: string; country?: string } | null;
  contact?: { name?: string; email?: string; phone?: string } | null;
  deviceCount?: number;
  /** Removed devices that still belong to the site; the server refuses to delete it while there are any. */
  removedDeviceCount?: number;
}

/** This list keeps its own column and page-size settings, apart from the Devices page and an organization's tab. */
const SITE_DEVICES_LIST_ID = 'site.devices';

/**
 * The site record's Devices tab: the shared device list, pinned to the site's
 * organization with a locked `siteId equals` preset and every device class (the
 * site filter applies to agent, network and manual rows alike). Selection, bulk
 * actions, row actions, paging and states are the list's own.
 */
export default function SiteDevicesTab({ site }: { site: SiteRecordSite }) {
  const { t } = useTranslation('devices');
  const { t: tOrg } = useTranslation('organizations');
  const { can } = usePermissions();
  const orgName = useOrgStore((s) => s.organizations.find((o) => o.id === site.orgId)?.name ?? '');
  const addDeviceHref = can('organizations', 'write') ? siteAddDevice(site.id) : null;

  // The Devices page works in the header's organization: switch to the site's first.
  const addDevice = (href: string) => {
    if (useOrgStore.getState().currentOrgId === site.orgId) {
      void navigateTo(href);
      return;
    }
    void applyOrgSwitch(site.orgId, tOrg('orgRecord.actions.workHereToast', { orgName }), href);
  };

  return (
    <div data-testid="site-devices-tab" className="space-y-4">
      <PinnedDeviceList
        orgId={site.orgId}
        orgName={orgName}
        list={{
          listId: SITE_DEVICES_LIST_ID,
          hashPrefix: 'devices',
          defaultColumns: ORG_TAB_COLUMN_PRESET.defaultVisible,
          testId: 'site-devices-list',
          // The Overview's Devices tile counts every class and links here: the tab opens on all of them.
          defaultClass: 'all',
          preset: {
            filter: { operator: 'AND', conditions: [{ field: 'siteId', operator: 'equals', value: site.id }] },
            label: t('siteDevicesTab.presetLabel', { name: site.name }),
            // "Open in Devices" would open the header's organization, not this site's: offer none.
            openInDevicesFilter: null,
          },
          emptyState: (
            <div data-testid="site-devices-empty" className="flex flex-col items-start gap-3 p-6 text-sm">
              <p className="text-muted-foreground">{t('siteDevicesTab.empty', { name: site.name })}</p>
              {addDeviceHref && (
                <button
                  type="button"
                  data-testid="site-devices-add"
                  onClick={() => addDevice(addDeviceHref)}
                  className="inline-flex h-9 items-center rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:bg-primary/90"
                >
                  {t('siteDevicesTab.addDevice')}
                </button>
              )}
            </div>
          ),
        }}
      />
    </div>
  );
}
