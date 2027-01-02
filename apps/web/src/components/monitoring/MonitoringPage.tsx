import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { usePageHistory } from '@/lib/usePageHistory';
import { useTranslation } from 'react-i18next';
import { Activity, FileText, Network, Plus } from 'lucide-react';
import { useHashState } from '@/lib/useHashState';
import { navigateTo } from '@/lib/navigation';
import { usePermissions } from '@/lib/permissions';
import { useOrgScope } from '@/hooks/useOrgScope';
import { useSiteFromHash, type SiteFromHashOptions } from '@/hooks/useSiteFromHash';
import { useOrgStore } from '@/stores/orgStore';
import { useMayChange } from '../settings/PermissionFieldset';
import { replaceUrl } from '@/lib/replaceUrl';
import { OverflowTabs, overflowPanelId, overflowTabId } from '../shared/OverflowTabs';
import { PageHeader } from '../shared/PageHeader';
import SiteScopeChip from '../shared/SiteScopeChip';
import {
  MONITORING_TABS,
  monitoringShowingNewAsset,
  monitoringWithoutSite,
  parseMonitoringHash,
  parseMonitoringSite,
  writeMonitoringHash,
  type MonitoringTab,
  type MonitoringView,
} from './monitoringHash';
import MonitoringAssetsDashboard from './MonitoringAssetsDashboard';
import NetworkMonitorList from '../monitors/NetworkMonitorList';
import SNMPTemplateList from '../snmp/SNMPTemplateList';
import SNMPTemplateEditor from '../snmp/SNMPTemplateEditor';
import AddNetworkAssetModal from '../devices/AddNetworkAssetModal';
// Initializes the shared i18next singleton. Islands hydrate independently, so
// an island that hydrates before whichever other island happens to pull i18n in
// would otherwise render raw keys (and mismatch the SSR markup).
import '../../lib/i18n';

const TAB_PREFIX = 'monitoring-tab-';
const TAB_ICONS: Record<MonitoringTab, typeof Network> = { assets: Network, templates: FileText, results: Activity };

const parseTab = (hash: string): MonitoringTab => parseMonitoringHash(hash).tab;

// The site key in `#assets&site=<id>`, resolved before the Assets and Results
// tabs read (#14512). Both APIs take `siteId` and check the caller's sites.
const SITE_FROM_HASH: SiteFromHashOptions = {
  parse: parseMonitoringSite,
  withoutSite: monitoringWithoutSite,
  // Without a site only the view: a prompt that asks for an organization leads back to its own tab.
  // The filters stay behind, since they can name what another organization does not have.
  keepAcrossOrgSwitch: (hash) => {
    if (parseMonitoringSite(hash) !== null) return hash;
    const { tab, addingAsset } = parseMonitoringHash(hash);
    return addingAsset ? 'add-network-asset' : tab;
  },
  keepWithoutSite: true,
};

/** Takes `?assetId=` off the address, so that a switch or a reload does not bring the asset back. */
function dropAssetFromAddress(): void {
  const { pathname, search, hash } = window.location;
  const params = new URLSearchParams(search);
  if (!params.has('assetId')) return;
  params.delete('assetId');
  replaceUrl(`${pathname}${params.size > 0 ? `?${params}` : ''}${hash}`);
}

/** Open a view of the page and keep the rest of the hash (the site). */
function openView(view: MonitoringView): void {
  window.location.hash = writeMonitoringHash(window.location.hash, { view });
}

export default function MonitoringPage() {
  usePageHistory();
  const { t } = useTranslation(['common', 'networkAssets']);
  // SSR-safe hash tab (#2421): starts at the default, adopts the hash post-mount.
  const [activeTab, setActiveTab] = useHashState<MonitoringTab>('assets', parseTab);
  const currentOrgId = useOrgStore((state) => state.currentOrgId);
  const { can } = usePermissions();
  const mayCreateCheck = can('alerts', 'write');
  // POST /devices/network
  const mayAdd = can('devices', 'write');
  const addForbidden = !useMayChange('devices', 'write');
  const orgScope = useOrgScope();
  // An asset is added to one organization: with none chosen the button says so.
  const addNeedsOrg = orgScope.scope === 'all' || orgScope.status === 'empty';
  // The permission first: choosing an organization would not help without it.
  const addReason = addForbidden ? t('networkAssets:pages.addNeedsPermission')
    : addNeedsOrg ? t('networkAssets:pages.chooseOrgToAdd') : undefined;
  const addReasonId = useId();
  const [selectedTemplateId, setSelectedTemplateId] = useState<string | undefined>(undefined);
  // A template with unsaved changes stays mounted, hidden, while another tab is open.
  const [templateDirty, setTemplateDirty] = useState(false);
  const [templateRefreshToken, setTemplateRefreshToken] = useState(0);
  const [initialAssetId, setInitialAssetId] = useState<string | null>(null);
  // Without it the checks of every asset would be read first, and the page of a link be lost with the change.
  const [assetRead, setAssetRead] = useState(false);
  // A just-added asset is unmonitored, so the default list would hide it:
  // remount the list (a fresh read) showing all assets (#11824).
  const [createdAssetId, setCreatedAssetId] = useState<string | null>(null);
  const assetTab = useRef<MonitoringTab | null>(null);
  // Manual network asset (#5213 W02) — second entry point, mirroring the one
  // on the Devices page. Own hash entry, same modal.
  const [showAddNetworkAsset, setShowAddNetworkAsset] = useHashState<boolean>(false, (h) => parseMonitoringHash(h).addingAsset);
  // Only `none` and `resolved` let the Assets and Results tabs mount and read.
  const { scope: siteScope, canRead, siteId, remove: removeSite, retry: retrySite } = useSiteFromHash(SITE_FROM_HASH);
  // SNMP templates and the add dialog are not filtered by site, but they belong
  // to the header's organization: they wait until the site has settled which one.
  const orgSettled = siteScope.status !== 'reading' && siteScope.status !== 'pending';
  // Open templates stay while the site is looked up again (Retry, another site):
  // they belong to the organization that the header still shows.
  const templatesOrg = currentOrgId ?? 'none';
  const templatesShownFor = useRef<string | null>(null);
  const showTemplates = (activeTab === 'templates' || templateDirty) && (orgSettled || templatesShownFor.current === templatesOrg);
  useEffect(() => {
    templatesShownFor.current = showTemplates ? templatesOrg : null;
  }, [showTemplates, templatesOrg]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (assetTab.current === null) {
      // Wait for initial hash adoption before associating the deep-link asset
      // with its tab. Later tab changes, including back/forward, clear it.
      const initialTab = parseTab(window.location.hash);
      if (activeTab !== initialTab) return;
      setInitialAssetId(new URLSearchParams(window.location.search).get('assetId'));
      setAssetRead(true);
    } else if (assetTab.current !== activeTab) {
      setInitialAssetId(null);
    }
    assetTab.current = activeTab;
  }, [activeTab]);

  const clearAsset = useCallback(() => {
    setInitialAssetId(null);
    dropAssetFromAddress();
  }, []);
  // Another organization chosen by hand: the asset is not one of its own. The first choice of the header,
  // and that of a site in the hash, are not such a change. In the store's own turn, before the switch reads the address.
  useEffect(() => useOrgStore.subscribe((now, before) => {
    if (now.currentOrgId === before.currentOrgId || (before.currentOrgId === null && !before.allOrgs)) return;
    if (parseMonitoringSite(window.location.hash) === null) clearAsset();
  }), [clearAsset]);

  const tabLabels: Record<MonitoringTab, string> = {
    assets: t('longTail.monitoring.MonitoringPage.tabs.assets'),
    results: t('longTail.monitoring.MonitoringPage.tabs.results'),
    templates: t('longTail.monitoring.MonitoringPage.tabs.templates')
  };

  const navigateToTab = useCallback((tab: MonitoringTab) => {
    openView(tab);
    setInitialAssetId(null);
    setActiveTab(tab);
  }, [setActiveTab]);

  const panel = (id: MonitoringTab) => ({ role: 'tabpanel', id: overflowPanelId(id, TAB_PREFIX), 'aria-labelledby': overflowTabId(id, TAB_PREFIX) });

  return (
    <div className="space-y-6">
      <PageHeader
        icon={<Network className="h-5 w-5" />}
        title={t('longTail.monitoring.MonitoringPage.title')}
        description={t('longTail.monitoring.MonitoringPage.description')}
        actions={(
          <>
            {/* Second entry point for the manual-network-asset modal (#5213 W02),
                alongside the Devices page one. Assets-tab only — Results and
                Templates aren't asset-creation surfaces. */}
            {activeTab === 'assets' && (
              <button
                type="button"
                data-testid="monitoring-page-add-network-asset"
                // Not `disabled`: the reason must be found with the keyboard too.
                aria-disabled={addReason !== undefined || undefined}
                aria-describedby={addReason ? addReasonId : undefined}
                title={addReason}
                onClick={() => {
                  if (addReason) return;
                  openView('add-network-asset');
                  setShowAddNetworkAsset(true);
                }}
                className="flex shrink-0 items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition hover:bg-primary/90 aria-disabled:cursor-not-allowed aria-disabled:opacity-50 aria-disabled:hover:bg-primary"
              >
                <Plus className="h-4 w-4" />
                {t('devices:devicesPage.addMenu.addNetworkAsset')}
                {addReason && <span id={addReasonId} hidden>{addReason}</span>}
              </button>
            )}
            {/* With one asset shown, the list's own button takes the asset with it. */}
            {activeTab === 'results' && mayCreateCheck && !initialAssetId && (
              <button
                type="button"
                data-testid="monitoring-page-new-check"
                onClick={() => void navigateTo('/alerts/monitors/new#kind=network_check')}
                className="flex shrink-0 items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition hover:bg-primary/90"
              >
                <Plus className="h-4 w-4" />
                {t('longTail.monitoring.MonitoringPage.newCheck')}
              </button>
            )}
          </>
        )}
      />

      <OverflowTabs
        tabs={MONITORING_TABS.map((id) => {
          const Icon = TAB_ICONS[id];
          return { id, label: tabLabels[id], icon: <Icon className="h-4 w-4" /> };
        })}
        activeTab={activeTab}
        onTabChange={(id) => navigateToTab(id as MonitoringTab)}
        testIdPrefix={TAB_PREFIX}
        ariaLabel={t('longTail.monitoring.MonitoringPage.title')}
        mobileMode="scroll"
      />

      {/* Templates are never filtered by site: there the chip shows only while the site is unsettled. */}
      {(activeTab !== 'templates' || !canRead) && (
        <SiteScopeChip scope={siteScope} onRemove={removeSite} onRetry={retrySite} holdsRows={activeTab !== 'templates'} />
      )}

      {activeTab === 'assets' && canRead && (
        <div {...panel('assets')}>
          {/* The address of the add form, without the right or an organization to add to. */}
          {showAddNetworkAsset && (addForbidden || orgScope.scope === 'all') && (
            <p role="status" data-testid={addForbidden ? 'monitoring-add-needs-permission' : 'monitoring-add-needs-org'} className="mb-4 rounded-md border bg-muted/20 px-4 py-2 text-sm text-muted-foreground">
              {addReason}
            </p>
          )}
          <MonitoringAssetsDashboard
            key={createdAssetId ?? 'initial'}
            initialAssetId={initialAssetId}
            siteId={siteId}
            onClearSite={removeSite}
            onOpenChecks={() => navigateToTab('results')}
          />
        </div>
      )}

      {activeTab === 'results' && canRead && assetRead && (
        <div {...panel('results')}>
          <NetworkMonitorList assetId={initialAssetId} onClearAsset={clearAsset} siteId={siteId} onClearSite={removeSite} />
        </div>
      )}

      {showTemplates && (
        <div {...panel('templates')} hidden={activeTab !== 'templates'}>
          {/* Keyed: both read on mount, and the editor's form belongs to one organization. */}
          <div key={templatesOrg} className="grid gap-6 *:min-w-0 2xl:grid-cols-[2fr_1fr]">
            {/* Only the editor holds something unsaved. Hidden, the list would write its keys into the address of the other tab. */}
            {activeTab === 'templates' && (
              <SNMPTemplateList
                selectedTemplateId={selectedTemplateId}
                refreshToken={templateRefreshToken}
                onSelectTemplate={setSelectedTemplateId}
                onCreateTemplate={() => setSelectedTemplateId('')}
                onTemplateDeleted={() => setTemplateRefreshToken((value) => value + 1)}
              />
            )}
            <SNMPTemplateEditor
              selectedTemplateId={selectedTemplateId}
              refreshToken={templateRefreshToken}
              onSelectTemplate={setSelectedTemplateId}
              onDirtyChange={setTemplateDirty}
              onTemplateSaved={(templateId) => {
                setSelectedTemplateId(templateId);
                setTemplateRefreshToken((value) => value + 1);
              }}
            />
          </div>
        </div>
      )}

      <AddNetworkAssetModal
        // Keyed: a site chosen under one organization or filter never carries over to another.
        key={`${currentOrgId ?? ''}:${siteId ?? ''}`}
        isOpen={showAddNetworkAsset && mayAdd && orgSettled && currentOrgId !== null}
        defaultSiteId={siteId}
        onCreated={(id) => {
          const { pathname, search, hash } = window.location;
          replaceUrl(`${pathname}${search}${monitoringShowingNewAsset(hash)}`);
          setCreatedAssetId(id);
        }}
        onClose={() => {
          openView('assets');
          setShowAddNetworkAsset(false);
        }}
      />
    </div>
  );
}
