import { useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { FileText, LayoutDashboard, MapPin, Monitor } from 'lucide-react';
import { usePageItem } from '@/components/layout/usePageItemName';
import { RecordPage, useRecordSource, type RecordTab } from '@/components/shared/record';
import { loadErrorFromStatus } from '@/components/shared/states';
import SendMessageDialog from '@/components/endpointMessages/SendMessageDialog';
import { useUnsavedGuard } from '@/components/settings/partnerSettings/useUnsavedGuard';
import { isOrgIdForHash } from '@/components/devices/orgIdShape';
import { useJwtClaims } from '@/lib/authScope';
import { navigateTo } from '@/lib/navigation';
import { runAction } from '@/lib/runAction';
import { fetchWithAuth } from '@/stores/auth';
import SiteDetailsTab from './SiteDetailsTab';
import SiteDevicesTab, { type SiteRecordSite } from './SiteDevicesTab';
import SiteOverviewTab from './SiteOverviewTab';
import SitePoliciesTab from './SitePoliciesTab';
import { SITES_HREF, siteBreadcrumbs, siteHeader } from './SiteRecordHeader';
import { useSiteDraft } from './useSiteDraft';
import { SITE_RECORD_TABS, TAB_PERMISSION, type SiteRecordTab } from './siteRecordTabs';

const TAB_ICONS: Record<SiteRecordTab, ReactNode> = {
  overview: <LayoutDashboard className="h-4 w-4" />,
  devices: <Monitor className="h-4 w-4" />,
  policies: <FileText className="h-4 w-4" />,
  details: <MapPin className="h-4 w-4" />,
};

const TAB_LABEL_KEYS: Record<SiteRecordTab, string> = {
  overview: 'siteRecord.tabs.overview',
  devices: 'siteDetailPage.tabs.devices',
  policies: 'siteDetailPage.tabs.policies',
  details: 'siteDetailPage.tabs.details',
};

/**
 * Read by its id, never through the header's organization, so a record opened
 * from a link renders whatever the switcher says. A malformed id names no site.
 */
async function loadSite(siteId: string): Promise<SiteRecordSite> {
  if (!isOrgIdForHash(siteId)) throw { kind: 'notFound', retryable: false };
  const res = await fetchWithAuth(`/orgs/sites/${siteId}`);
  if (!res.ok) throw loadErrorFromStatus(res.status, await res.json().catch(() => undefined));
  return (await res.json()) as SiteRecordSite;
}

/** The site record (#14515) on the shared record layout. */
export default function SiteRecordPage({ siteId }: { siteId: string }) {
  const { t } = useTranslation('settings');
  const claims = useJwtClaims();
  const isPartnerScope = claims.status === 'resolved' && claims.claims.scope !== 'organization';
  const [sendMessageOpen, setSendMessageOpen] = useState(false);

  // The Details draft lives here, not in the tab, so it survives a tab switch (rule 14).
  const source = useRecordSource(siteId, loadSite);
  usePageItem(source.record?.name, source.record?.orgId);
  const siteDraft = useSiteDraft(source.record);
  // A site that is gone has nothing left to save, so leaving its page does not ask.
  const [deleted, setDeleted] = useState(false);
  useUnsavedGuard(siteDraft.hasUnsavedChanges && !deleted, t('partnerSettingsPage.unsavedConfirm'));
  useEffect(() => {
    if (deleted) void navigateTo(SITES_HREF);
  }, [deleted]);

  const deleteSite = async (site: SiteRecordSite) => {
    try {
      await runAction({
        request: () => fetchWithAuth(`/orgs/sites/${site.id}`, { method: 'DELETE', orgIdOverride: site.orgId }),
        errorFallback: t('organizationsPage.errors.deleteSite'),
        successMessage: t('sites.toasts.deleted', { name: site.name }),
      });
      setDeleted(true);
    } catch (err) {
      // Refused: a device may have arrived meanwhile. The header reports the error itself.
      void source.reload({ silent: true });
      throw err;
    }
  };

  return (
    <>
      <RecordPage<SiteRecordSite>
        {...source}
        kind="site"
        id={siteId}
        object={t('common:recordPage.siteObject')}
        home={{ href: SITES_HREF, label: t('siteDetailPage.backToSites') }}
        copy={{ forbidden: t('siteRecord.states.forbiddenTitle'), errorTitle: t('siteRecord.states.errorTitle') }}
        className="mx-auto max-w-6xl"
        testId="site-record"
        context={(site) => ({ orgId: site.orgId, label: site.name })}
        breadcrumbs={(site) => siteBreadcrumbs(t, site)}
        header={(site, ctx) =>
          siteHeader(t, site, {
            onEdit: () => ctx.openTab('details'),
            onOpenDetails: () => ctx.openTab('details'),
            onSendMessage: () => setSendMessageOpen(true),
            onDelete: () => deleteSite(site),
            // A pending edit shows on every tab; "Saved at" only while Details is selected.
            saveStatus: siteDraft.hasUnsavedChanges
              ? { unsaved: true, label: t('siteDetailPage.saveStatus.unsaved') }
              : ctx.activeTab === 'details' && siteDraft.lastSavedAt
                ? { unsaved: false, label: t('siteDetailPage.saveStatus.savedAt', { time: siteDraft.lastSavedAt }) }
                : null,
          })
        }
        tabs={() =>
          SITE_RECORD_TABS.map(
            (id): RecordTab<SiteRecordSite> => ({
              id,
              label: t(/* i18n-dynamic */ TAB_LABEL_KEYS[id]),
              icon: TAB_ICONS[id],
              permission: TAB_PERMISSION[id],
              render: (site, ctx) => {
                switch (id) {
                  case 'overview':
                    return <SiteOverviewTab site={site} />;
                  case 'devices':
                    return <SiteDevicesTab site={site} />;
                  case 'policies':
                    return <SitePoliciesTab site={site} />;
                  case 'details':
                    return (
                      <SiteDetailsTab
                        site={site}
                        canWrite={ctx.can('sites', 'write')}
                        isPartnerScope={isPartnerScope}
                        draft={siteDraft.draft}
                        onFieldChange={siteDraft.setField}
                        onSaved={(next, savedAt) => {
                          ctx.setRecord(next);
                          siteDraft.markSaved(next, savedAt);
                        }}
                      />
                    );
                }
              },
            }),
          )
        }
      />
      {source.record && (
        <SendMessageDialog open={sendMessageOpen} closesOnHash={false} onClose={() => setSendMessageOpen(false)} targets={{ siteIds: [source.record.id] }} />
      )}
    </>
  );
}
