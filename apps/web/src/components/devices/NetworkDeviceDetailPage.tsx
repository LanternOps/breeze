// Network device detail page (route `/devices/network/:id`): owns page-level
// state (tabs and settings) and composes the presentational/data
// modules in `./networkDevice/` — kept thin so each concern stays reviewable
// on its own.

import { scrollWithinNearest } from '@/lib/scrollWithin';
import { usePageHistory } from '@/lib/usePageHistory';
import { useCallback, useEffect, useRef, useState } from 'react';
import TopologyEntry from '../topology/TopologyEntry';
import { usePermissions } from '@/lib/permissions';
import { ActionError } from '@/lib/runAction';
import { showToast } from '../shared/Toast';
import { ApprovalBanner } from './networkDevice/ApprovalBanner';
import { resolveAssetTimezone } from './networkDevice/reachabilityCopy';
import { useNetworkAssetMutations } from './networkDevice/settings/useNetworkAssetMutations';
import { useHashState } from '@/lib/useHashState';
import { URL_CHANGE_EVENT } from '@/lib/replaceUrl';
import { Activity, LayoutGrid, Network } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { findWebPages } from '@breeze/shared';
import { sortPorts } from '../discovery/portCatalog';
import type { NetworkDeviceDetailPageProps, Tab } from './networkDevice/types';
import { latestSighting } from './networkDevice/lastSeen';
import { useNetworkAsset } from './networkDevice/useNetworkAsset';
import { IdentityCard } from './networkDevice/IdentityCard';
import PhysicalPlacementCard from './PhysicalPlacementCard';
import AssetCircuitCard from './AssetCircuitCard';
import type { DiscoveredAsset } from '../networkAssets/assetTypes';
import { RecordPage, type RecordTab } from '../shared/record';
import { networkAssetHeader, networkAssetName } from './networkDevice/networkAssetHeader';
import { ReachabilityCard } from './networkDevice/ReachabilityCard';
import { resolveHealthCard } from './networkDevice/health';
import { Section } from './networkDevice/primitives';
import { LoadErrorState, LoadingState, StateRegion } from '../shared/states';
import { MonitoringTab } from './networkDevice/MonitoringTab';
import { useAssetMonitoring } from './networkDevice/useAssetMonitoring';
import { useAssetProbe } from './networkDevice/useAssetProbe';
import { NetworkDeviceStats } from './networkDevice/NetworkDeviceStats';
import { OpenPortsSection } from './networkDevice/OpenPortsSection';
import { SnmpSection } from './networkDevice/SnmpSection';

import { NetworkAssetSettingsModal } from './networkDevice/settings/NetworkAssetSettingsModal';
import { buildDetailHash, detailHashParams, parseDetailHash, type SettingsSection } from './networkDevice/settings/settingsHash';

const NOT_CHECKED = findWebPages(null);

/** Another id is another page: nothing typed, open or still under way passes to it. */
export default function NetworkDeviceDetailPage({ assetId }: NetworkDeviceDetailPageProps) {
  return <NetworkAssetPage key={assetId} assetId={assetId} />;
}

function NetworkAssetPage({ assetId }: NetworkDeviceDetailPageProps) {
  usePageHistory();
  const { t } = useTranslation('devices');
  const mutations = useNetworkAssetMutations();
  // As every route behind the settings asks. "Settings" itself is there for everybody, to read.
  const { can } = usePermissions();
  const mayChange = can('devices', 'write');
  const [approvalBusy, setApprovalBusy] = useState(false);
  const {
    asset,
    extras,
    status,
    refreshFailed,
    liveMessage,
    announce,
    fetchAsset,
    devices,
    devicesError,
    moreAgents,
    fetchDevices,
  } = useNetworkAsset(assetId);

  const monitoring = useAssetMonitoring(assetId);
  const {
    collection, snmpDevice, loaded: monitoringLoaded, loadError: monitoringError, reload: reloadMonitoring,
  } = monitoring;
  const probeState = useAssetProbe({
    assetId,
    probe: extras.probe,
    onRefresh: () => fetchAsset({ background: true }),
  });

  // --- hash state -----------------------------------------------------------
  // Both halves of `#<tab>[/settings/<section>]` are hash-derived and adopted
  // post-mount (#2421). `parse` returning null is honoured by useHashState —
  // only `undefined` falls back to the default — so a tab-only hash is what
  // CLOSES the modal, which is what makes browser Back close it too.
  const [hashTab, setActiveTab] = useHashState<Tab>('overview', (h) => parseDetailHash(h).tab);
  const [settingsSection, setSettingsSection] = useHashState<SettingsSection | null>(
    null,
    (h) => parseDetailHash(h).settings,
  );
  // The tab that the record shows: an address of the map, without the right to it, shows the overview.
  const activeTab: Tab = hashTab === 'topology' && !can('topology', 'read') ? 'overview' : hashTab;

  // What the history charts keep behind `&` goes along to every address of this
  // page. The map's tab has an address form of its own, so there it waits here.
  const hashParams = useRef('');
  useEffect(() => {
    const keep = () => {
      const { hash } = window.location;
      if (parseDetailHash(hash).tab !== 'topology') hashParams.current = detailHashParams(hash);
    };
    keep();
    // The charts write in place, which is no `hashchange`; Back and Forward are one.
    window.addEventListener(URL_CHANGE_EVENT, keep);
    window.addEventListener('hashchange', keep);
    return () => {
      window.removeEventListener(URL_CHANGE_EVENT, keep);
      window.removeEventListener('hashchange', keep);
    };
  }, []);
  const goTo = useCallback((tab: Tab, section: SettingsSection | null) => {
    window.location.hash = buildDetailHash(tab, section) + (tab === 'topology' ? '' : hashParams.current);
    setActiveTab(tab);
    setSettingsSection(section);
  }, [setActiveTab, setSettingsSection]);

  const switchTab = useCallback((tab: Tab) => {
    // The tab opens on what is collected now, not on what was when the page opened.
    if (tab === 'monitoring' && activeTab !== 'monitoring') void reloadMonitoring();
    goTo(tab, null);
  }, [goTo, activeTab, reloadMonitoring]);
  const openSettings = useCallback((section: SettingsSection) => goTo(activeTab, section), [goTo, activeTab]);
  const closeSettings = useCallback(() => goTo(activeTab, null), [goTo, activeTab]);

  // The "Open ports" stat is a shortcut to the ports section, not just a
  // second place that repeats its count — this flag survives the tab-switch
  // render so the scroll only fires once the overview panel (and the ports
  // section inside it) is actually back in the DOM, and never on an
  // unrelated tab change (URL back/forward, clicking a tab directly).
  const monitoringPanelRef = useRef<HTMLDivElement>(null);
  const portsSectionRef = useRef<HTMLDivElement>(null);
  const [pendingPortsScroll, setPendingPortsScroll] = useState(false);
  const handleViewPorts = useCallback(() => {
    setPendingPortsScroll(true);
    switchTab('overview');
  }, [switchTab]);
  useEffect(() => {
    if (!pendingPortsScroll || activeTab !== 'overview') return;
    if (portsSectionRef.current) scrollWithinNearest(portsSectionRef.current, { block: 'start' });
    portsSectionRef.current?.focus();
    setPendingPortsScroll(false);
  }, [pendingPortsScroll, activeTab]);

  // Shortcuts move keyboard focus along with the viewport.
  const [pendingMonitoringFocus, setPendingMonitoringFocus] = useState(false);
  const handleViewMonitoring = useCallback(() => {
    setPendingMonitoringFocus(true);
    switchTab('monitoring');
  }, [switchTab]);
  useEffect(() => {
    if (!pendingMonitoringFocus || activeTab !== 'monitoring') return;
    (monitoringPanelRef.current?.closest('[role="tabpanel"]') as HTMLElement | null)?.focus();
    setPendingMonitoringFocus(false);
  }, [pendingMonitoringFocus, activeTab]);

  // Lifted here (rather than local to OpenPortsSection) because that section
  // unmounts whenever the Monitoring tab is active — local state would reset
  // "Show all" on every tab round-trip.
  const [portsExpanded, setPortsExpanded] = useState(false);

  /** Approve and dismiss: the request, the page read again, and what became of it in words. */
  const decide = async (send: () => Promise<unknown>, done: string) => {
    setApprovalBusy(true);
    try {
      await send();
      if (!await fetchAsset({ background: true })) {
        showToast({ type: 'error', message: t('networkDeviceDetailPage.settings.refreshFailed') });
      }
      announce(done);
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) {
        showToast({ type: 'error', message: t('networkDeviceDetailPage.errors.unexpected') });
      }
    } finally {
      setApprovalBusy(false);
    }
  };

  const timezone = resolveAssetTimezone(extras.siteTimezone);

  const overview = (asset: DiscoveredAsset) => {
    const openPorts = sortPorts(asset.openPorts ?? []);
    const webPages = asset.webPages ?? NOT_CHECKED;
    const lastSeenAt = latestSighting(asset.lastSeen, extras.reachability ?? null);
    const snmpData = asset.snmpData ?? {};
    const HealthCard = resolveHealthCard({ assetType: asset.type, collection, snmpEnabled: !!extras.snmpMonitoringEnabled });
    const bridgeDeviceId = extras.suggestedBridgeDeviceId ?? null;
    const bridgeDeviceName = devices.find((device) => device.id === bridgeDeviceId)?.name ?? null;
    return (
        <div className="space-y-5" data-testid="network-detail-overview">
          <div className="grid gap-5 lg:grid-cols-3">
            <div className="min-w-0 lg:col-span-2">
              <StateRegion label={t('networkDeviceDetailPage.sections.deviceHealth')}>
                {monitoringLoaded ? (
                  <HealthCard
                    assetId={asset.id}
                    assetType={asset.type}
                    collection={collection}
                    snmpEnabled={!!extras.snmpMonitoringEnabled}
                    hasNetworkCheck={!!extras.reachability?.detail.networkCheck}
                    timezone={timezone}
                    onSetUpMonitoring={mayChange ? () => openSettings('monitoring') : undefined}
                    onViewMonitoring={handleViewMonitoring}
                  />
                ) : (
                  <Section title={t('networkDeviceDetailPage.sections.deviceHealth')} testId="network-detail-health">
                    {monitoringError ? (
                      <LoadErrorState
                        error={monitoringError}
                        onRetry={() => void reloadMonitoring()}
                        title={t('networkDeviceDetailPage.health.loadFailed')}
                        size="sm"
                        testId="network-detail-health-error"
                      />
                    ) : (
                      <LoadingState
                        layout="block"
                        label={t('networkDeviceDetailPage.loadingMonitoring')}
                        testId="network-detail-health-loading"
                      />
                    )}
                  </Section>
                )}
              </StateRegion>
            </div>
            <div className="min-w-0">
              <ReachabilityCard
                reachability={extras.reachability ?? null}
                collection={!snmpDevice && collection?.oids.length === 0 ? null : collection}
                timezone={timezone}
                bridgeDeviceId={bridgeDeviceId}
                bridgeDeviceName={bridgeDeviceName}
                probeState={probeState}
                onViewMonitoring={handleViewMonitoring}
              />
            </div>
          </div>
          <div className="space-y-5">
            <IdentityCard
              asset={asset}
              extras={extras}
              timezone={timezone}
              onAnnounce={announce}
              onEditIdentity={mayChange ? () => openSettings('identity') : undefined}
            />

            <PhysicalPlacementCard
              subject="discovered"
              id={asset.id}
              linkedDeviceName={asset.linkedDeviceName}
            />

            <AssetCircuitCard subject="discovered" id={asset.id} />

            {!asset.linkedDeviceId && extras.autoLinkSuppressedAt && (
              <p className="text-xs text-muted-foreground" data-testid="network-detail-suppressed">
                {mayChange ? t('networkDeviceDetailPage.autoLinkSuppressed') : t('networkDeviceDetailPage.autoLinkSuppressedRead')}
              </p>
            )}
            {mayChange && <button
              type="button"
              data-testid="network-detail-edit-link"
              onClick={() => openSettings('link')}
              className="text-xs text-primary hover:underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
            >
              {t('networkDeviceDetailPage.settings.openLinkSettings')}
            </button>}
            <SnmpSection snmpData={snmpData} />
          </div>

          <div className="space-y-5">
            <OpenPortsSection
              sectionRef={portsSectionRef}
              openPorts={openPorts}
              webPages={webPages.pages}
              lastSeenAt={lastSeenAt}
              timezone={timezone}
              assetId={asset.id}
              assetIp={asset.ip}
              suggestedBridgeDeviceId={extras.suggestedBridgeDeviceId ?? null}
              devices={devices}
              devicesError={devicesError}
              onRetryDevices={fetchDevices}
              moreAgents={moreAgents}
              onAnnounce={announce}
              expanded={portsExpanded}
              onToggle={() => setPortsExpanded((expanded) => !expanded)}
            />
          </div>
        </div>
    );
  };

  const tabs = (asset: DiscoveredAsset): RecordTab<DiscoveredAsset>[] => [
    {
      id: 'overview',
      label: t('networkDeviceDetailPage.tabs.overview'),
      icon: <LayoutGrid aria-hidden="true" className="h-4 w-4" />,
      render: () => overview(asset),
    },
    {
      id: 'monitoring',
      label: t('networkDeviceDetailPage.tabs.monitoring'),
      icon: <Activity aria-hidden="true" className="h-4 w-4" />,
      render: () => (
        <div className="space-y-5" data-testid="network-detail-monitoring" ref={monitoringPanelRef}>
          <MonitoringTab
            assetId={asset.id}
            monitoring={monitoring}
            timezone={timezone}
            onOpenMonitoringSettings={mayChange ? () => openSettings('monitoring') : undefined}
          />
        </div>
      ),
    },
    // The map is site-scoped; an asset without a site has nothing to anchor it.
    ...(extras.siteId
      ? [{
          id: 'topology',
          label: t('topology:title'),
          icon: <Network aria-hidden="true" className="h-4 w-4" />,
          permission: [{ resource: 'topology', action: 'read' }],
          render: () => (
            <div data-testid="network-detail-topology">
              <TopologyEntry siteId={extras.siteId!} assetId={asset.id} />
            </div>
          ),
        } satisfies RecordTab<DiscoveredAsset>]
      : []),
  ];

  return (
    <div data-testid={status === 'ready' ? 'network-device-detail' : undefined}>
      {/* Screen-reader-only outcome announcements — see the `announce`
          callback in useNetworkAsset for what posts here and why. */}
      <div aria-live="polite" aria-atomic="true" className="sr-only" data-testid="network-detail-live">
        {liveMessage}
      </div>
      <RecordPage<DiscoveredAsset>
        kind="networkDevice"
        id={assetId}
        object={t('networkDeviceDetailPage.object')}
        home={{ href: '/devices#class=network', label: t('networkDeviceDetailPage.backToAssets') }}
        copy={{ errorTitle: t('networkDeviceDetailPage.errors.load') }}
        testId="network-device-detail"
        record={asset}
        status={status}
        refreshFailed={refreshFailed}
        reload={async (opts) => void (await fetchAsset({ background: opts?.silent }))}
        breadcrumbs={(asset) => [
          { label: t('devicesPage.title'), href: '/devices#class=network' },
          { label: networkAssetName(asset) || t('networkDeviceDetailPage.networkDevice') },
        ]}
        header={(asset) =>
          networkAssetHeader({
            t,
            asset,
            extras,
            timezone,
            lastError: snmpDevice?.lastError ?? null,
            webPages: asset.webPages ?? NOT_CHECKED,
            agents: { devices, devicesError, onRetryDevices: fetchDevices, moreAgents },
            onAnnounce: announce,
            onOpenSettings: () => openSettings('identity'),
            banners: [
              <ApprovalBanner
                approvalStatus={asset.approvalStatus}
                busy={approvalBusy}
                onApprove={() => decide(() => mutations.approve(asset.id), t('networkDeviceDetailPage.approval.approvedAnnouncement'))}
                onDismiss={() => decide(() => mutations.dismiss(asset.id), t('networkDeviceDetailPage.approval.dismissedAnnouncement'))}
              />,
              // The key figures, above every tab.
              <NetworkDeviceStats
                asset={asset}
                reachability={extras.reachability ?? null}
                collection={collection}
                timezone={timezone}
                onViewPorts={handleViewPorts}
              />,
            ],
          })
        }
        activeTab={activeTab}
        onTabChange={(id) => switchTab(id as Tab)}
        tabIdPrefix="network-detail-tab-"
        tabs={tabs}
      />

      {asset && status === 'ready' && (
      <NetworkAssetSettingsModal
        open={settingsSection !== null}
        section={settingsSection}
        assetId={asset.id}
        asset={asset}
        extras={extras}
        onSectionChange={(section) => openSettings(section)}
        onClose={closeSettings}
        // `background: true`: a save must not flip `loading` and swap the whole
        // page for the skeleton under an open modal.
        onSaved={(change) => {
          // The health card, the top figures and the Monitoring tab show what was just saved.
          if (change?.monitoring) void reloadMonitoring();
          return fetchAsset({ background: true });
        }}
        onAnnounce={announce}
      />
      )}
    </div>
  );
}
