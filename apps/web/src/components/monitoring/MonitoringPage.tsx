import { useCallback, useEffect, useRef, useState } from 'react';
import { usePageHistory } from '@/lib/usePageHistory';
import { useTranslation } from 'react-i18next';
import { Plus } from 'lucide-react';
import { useHashState } from '@/lib/useHashState';
import { navigateTo } from '@/lib/navigation';
import { useSiteFromHash, type SiteFromHashOptions } from '@/hooks/useSiteFromHash';
import { useOrgStore } from '@/stores/orgStore';
import SiteScopeChip from '../shared/SiteScopeChip';
import {
  MONITORING_TABS,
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

const parseTab = (hash: string): MonitoringTab => parseMonitoringHash(hash).tab;

// The site key in `#assets&site=<id>`, resolved before the Assets and Results
// tabs read (#14512). Both APIs take `siteId` and check the caller's sites.
const SITE_FROM_HASH: SiteFromHashOptions = {
  parse: parseMonitoringSite,
  withoutSite: monitoringWithoutSite,
  keepAcrossOrgSwitch: (hash) => hash,
};

/** Open a view of the page and keep the rest of the hash (the site). */
function openView(view: MonitoringView): void {
  window.location.hash = writeMonitoringHash(window.location.hash, { view });
}

export default function MonitoringPage() {
  usePageHistory();
  const { t } = useTranslation('common');
  // SSR-safe hash tab (#2421): starts at the default, adopts the hash post-mount.
  const [activeTab, setActiveTab] = useHashState<MonitoringTab>('assets', parseTab);
  const currentOrgId = useOrgStore((state) => state.currentOrgId);
  const [selectedTemplateId, setSelectedTemplateId] = useState<string | undefined>(undefined);
  const [templateRefreshToken, setTemplateRefreshToken] = useState(0);
  const [initialAssetId, setInitialAssetId] = useState<string | null>(null);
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

  useEffect(() => {
    if (typeof window === 'undefined') return;
    if (assetTab.current === null) {
      // Wait for initial hash adoption before associating the deep-link asset
      // with its tab. Later tab changes, including back/forward, clear it.
      const initialTab = parseTab(window.location.hash);
      if (activeTab !== initialTab) return;
      setInitialAssetId(new URLSearchParams(window.location.search).get('assetId'));
    } else if (assetTab.current !== activeTab) {
      setInitialAssetId(null);
    }
    assetTab.current = activeTab;
  }, [activeTab]);

  const tabLabels: Record<MonitoringTab, string> = {
    assets: t('longTail.monitoring.MonitoringPage.tabs.assets'),
    results: t('longTail.monitoring.MonitoringPage.tabs.results'),
    templates: t('longTail.monitoring.MonitoringPage.tabs.templates')
  };
  const tabButtons = MONITORING_TABS.map((id) => ({ id, label: tabLabels[id] }));

  const navigateToTab = useCallback((tab: MonitoringTab) => {
    openView(tab);
    setInitialAssetId(null);
    setActiveTab(tab);
  }, [setActiveTab]);

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">{t('longTail.monitoring.MonitoringPage.title')}</h1>
          <p className="text-muted-foreground">
            {t('longTail.monitoring.MonitoringPage.description')}
          </p>
        </div>
        {/* Second entry point for the manual-network-asset modal (#5213 W02),
            alongside the Devices page one. Assets-tab only — Results and
            Templates aren't asset-creation surfaces. */}
        {activeTab === 'assets' && (
          <button
            type="button"
            data-testid="monitoring-page-add-network-asset"
            onClick={() => {
              openView('add-network-asset');
              setShowAddNetworkAsset(true);
            }}
            className="flex shrink-0 items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition hover:opacity-90"
          >
            <Plus className="h-4 w-4" />
            {t('devices:devicesPage.addMenu.addNetworkAsset')}
          </button>
        )}
        {activeTab === 'results' && (
          <button
            type="button"
            data-testid="monitoring-page-new-check"
            onClick={() => void navigateTo(`/alerts/monitors/new#kind=network_check${initialAssetId ? `&assetId=${encodeURIComponent(initialAssetId)}` : ''}`)}
            className="flex shrink-0 items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition hover:opacity-90"
          >
            <Plus className="h-4 w-4" />
            {t('longTail.monitoring.MonitoringPage.newCheck')}
          </button>
        )}
      </div>

      <div className="flex flex-wrap gap-2">
        {tabButtons.map(tab => (
          <button
            key={tab.id}
            type="button"
            onClick={() => navigateToTab(tab.id)}
            className={`rounded-full border px-4 py-2 text-sm font-medium transition ${
              activeTab === tab.id ? 'bg-muted text-foreground' : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* Templates are never filtered by site: there the chip shows only while the site is unsettled. */}
      {(activeTab !== 'templates' || !canRead) && (
        <SiteScopeChip scope={siteScope} onRemove={removeSite} onRetry={retrySite} holdsRows={activeTab !== 'templates'} />
      )}

      {activeTab === 'assets' && canRead && (
        <MonitoringAssetsDashboard
          key={createdAssetId ?? 'initial'}
          showAllInitially={createdAssetId !== null}
          initialAssetId={initialAssetId}
          siteId={siteId}
          onClearSite={removeSite}
          onOpenChecks={() => navigateToTab('results')}
        />
      )}

      {activeTab === 'results' && canRead && (
        <NetworkMonitorList assetId={initialAssetId} siteId={siteId} onClearSite={removeSite} />
      )}

      {activeTab === 'templates' && orgSettled && (
        // Keyed: both read on mount, and the editor's form belongs to one organization.
        <div key={currentOrgId ?? 'none'} className="grid gap-6 xl:grid-cols-[2fr_1fr]">
          <SNMPTemplateList
            selectedTemplateId={selectedTemplateId}
            refreshToken={templateRefreshToken}
            onSelectTemplate={setSelectedTemplateId}
            onCreateTemplate={() => setSelectedTemplateId('')}
          />
          <SNMPTemplateEditor
            selectedTemplateId={selectedTemplateId}
            refreshToken={templateRefreshToken}
            onTemplateSaved={(templateId) => {
              setSelectedTemplateId(templateId);
              setTemplateRefreshToken((value) => value + 1);
            }}
          />
        </div>
      )}

      <AddNetworkAssetModal
        // Keyed: a site chosen under one organization or filter never carries over to another.
        key={`${currentOrgId ?? ''}:${siteId ?? ''}`}
        isOpen={showAddNetworkAsset && orgSettled}
        defaultSiteId={siteId}
        onCreated={setCreatedAssetId}
        onClose={() => {
          openView('assets');
          setShowAddNetworkAsset(false);
        }}
      />
    </div>
  );
}
