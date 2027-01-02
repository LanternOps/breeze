import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Cloud, Link2, Settings2, History, Search, Plus, CheckCircle2, AlertTriangle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useOrgScope } from '@/hooks/useOrgScope';
import { OrgRequiredGate } from '../shared/OrgRequiredGate';
import { PageHeader } from '../shared/PageHeader';
import { OverflowTabs, type OverflowTab } from '../shared/OverflowTabs';
import { fetchWithAuth } from '../../stores/auth';
import C2CConnectionWizard from './C2CConnectionWizard';
import { C2CConfigsTab } from './C2CConfigsTab';
import { C2CConnectionsTab } from './C2CConnectionsTab';
import { C2CItemsTab } from './C2CItemsTab';
import { C2CJobsTab } from './C2CJobsTab';
import C2CRestoreDialog from './C2CRestoreDialog';
import type { C2CConfig, C2CConnection, C2CJob } from './c2cTypes';
import { C2C_TABS, hashAcrossOrgSwitch, hashWithTab, tabOf, useItemsViewInAddress, viewKey, viewOf, type C2CTab } from './c2cAddress';
import { useC2cItems } from './useC2cItems';
import { useConnectionTests } from './useConnectionTests';
import { useKeptList } from './useKeptList';
import { UnsavedFormsContext, useUnsavedForms } from '../settings/unsavedForms';
import FeatureGate from '../shared/FeatureGate';
import MaturityBadge from '../shared/MaturityBadge';
import { usePermissions } from '@/lib/permissions';
import { useStableT } from '@/lib/i18n/useStableT';
import { keepHashAcrossOrgSwitch } from '../../lib/orgSwitch';
import { replaceUrl } from '../../lib/replaceUrl';
import { useHashParams } from '../../lib/useHashParams';
import { useHashState } from '../../lib/useHashState';
import { usePageHistory } from '../../lib/usePageHistory';

const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

/** Mounted once per organization (keyed by it), so every read and every open form belongs to `orgId`. */
function C2CDashboardInner({ orgId, switched }: {
  orgId: string;
  /** The page showed another organization before: the address still has that one's filters. */
  switched: boolean;
}) {
  const { t } = useTranslation('common');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  usePageHistory();
  // Before the hooks below read the address.
  useIsomorphicLayoutEffect(() => {
    if (!switched) return;
    const kept = hashAcrossOrgSwitch(window.location.hash);
    replaceUrl(`${window.location.pathname}${window.location.search}${kept ? `#${kept}` : ''}`);
  }, []);
  useEffect(() => keepHashAcrossOrgSwitch(() => hashAcrossOrgSwitch(window.location.hash)), []);
  const [activeTab, setActiveTab] = useHashState<C2CTab>('connections', tabOf);
  const [params, writeParams] = useHashParams(C2C_TABS);
  const linkedConfigId = params?.config?.[0];
  const itemsView = useItemsViewInAddress();
  const connections = useKeptList<C2CConnection>('connections', (signal) =>
    fetchWithAuth('/c2c/connections', { orgIdOverride: orgId, signal }));
  const configs = useKeptList<C2CConfig>('configs', (signal) =>
    fetchWithAuth('/c2c/configs', { orgIdOverride: orgId, signal }));
  const jobs = useKeptList<C2CJob>('jobs', (signal) =>
    fetchWithAuth('/c2c/jobs', { orgIdOverride: orgId, signal }));
  const items = useC2cItems((query, signal) =>
    fetchWithAuth(`/c2c/items?${query}`, { orgIdOverride: orgId, signal }), itemsView);
  const tests = useConnectionTests(
    orgId,
    (id) => fetchWithAuth(`/c2c/connections/${id}/test`, { method: 'POST', orgIdOverride: orgId }),
    connections.reload,
  );
  const canWrite = usePermissions().can('organizations', 'write');
  const [showWizard, setShowWizard] = useState(false);
  const [showRestore, setShowRestore] = useState(false);
  const [consentSuccess, setConsentSuccess] = useState<string>();
  const [consentError, setConsentError] = useState<string>();

  // A form with typed text asks before another tab, another configuration, Back or another page drops it.
  const { register, leaveView, leaveViewDialog } = useUnsavedForms({ view: viewKey(activeTab, linkedConfigId), viewOf });
  const openTab = (tab: C2CTab) => {
    if (tab === activeTab) return;
    leaveView(() => {
      window.location.hash = hashWithTab(window.location.hash, tab);
      setActiveTab(tab);
    });
  };
  // Back to another tab closes what stands over this one.
  useEffect(() => {
    setShowWizard(false);
    setShowRestore(false);
  }, [activeTab]);

  // Handle callback params from M365 admin consent redirect
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('c2c_connected') === 'true') {
      setConsentSuccess(stableT('longTail.c2c.C2CDashboard.consentSuccess'));
      // Clean URL params
      const url = new URL(window.location.href);
      url.searchParams.delete('c2c_connected');
      url.searchParams.delete('connectionId');
      replaceUrl(`${url.pathname}${url.search}${url.hash}`);
    }
    const c2cError = params.get('c2c_error');
    if (c2cError) {
      setConsentError(c2cError);
      const url = new URL(window.location.href);
      url.searchParams.delete('c2c_error');
      replaceUrl(`${url.pathname}${url.search}${url.hash}`);
    }
  }, [stableT]);

  const { reload: reloadConnections } = connections;
  const { reload: reloadConfigs } = configs;
  const handleWizardComplete = useCallback(() => {
    setShowWizard(false);
    reloadConnections();
    reloadConfigs();
  }, [reloadConnections, reloadConfigs]);

  const tabs: { id: C2CTab; label: string; icon: typeof Cloud }[] = [
    { id: 'connections', label: t('longTail.c2c.C2CDashboard.tabs.connections'), icon: Link2 },
    { id: 'configs', label: t('longTail.c2c.C2CDashboard.tabs.configs'), icon: Settings2 },
    { id: 'jobs', label: t('longTail.c2c.C2CDashboard.tabs.jobs'), icon: History },
    { id: 'items', label: t('longTail.c2c.C2CDashboard.tabs.items'), icon: Search },
  ];

  return (
    <UnsavedFormsContext.Provider value={register}>
    <div className="space-y-6">
      <MaturityBadge feature="c2c_backup" variant="banner" disclaimer={t('longTail.c2c.C2CDashboard.alphaDisclaimer')} />

      {consentSuccess && (
        <div role="status" className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950/30 dark:text-emerald-300">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          {consentSuccess}
          <button type="button" aria-label={t('common:actions.close')} onClick={() => setConsentSuccess(undefined)} className="ml-auto text-emerald-600 hover:text-emerald-800 dark:text-emerald-400">
            &times;
          </button>
        </div>
      )}

      {consentError && (
        <div role="alert" className="flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-800 dark:bg-red-950/30 dark:text-red-300">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          {t('longTail.c2c.C2CDashboard.consentFailed', { error: consentError })}
          <button type="button" aria-label={t('common:actions.close')} onClick={() => setConsentError(undefined)} className="ml-auto text-red-600 hover:text-red-800 dark:text-red-400">
            &times;
          </button>
        </div>
      )}

      <PageHeader
        icon={<Cloud className="h-5 w-5" />}
        title={t('longTail.c2c.C2CDashboard.title')}
        description={t('longTail.c2c.C2CDashboard.description')}
        testId="c2c-header"
        actions={canWrite && (
          <button
            type="button"
            onClick={() => setShowWizard(true)}
            className="inline-flex h-10 items-center gap-2 whitespace-nowrap rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:bg-primary/90"
          >
            <Plus className="h-4 w-4" aria-hidden="true" /> {t('longTail.c2c.C2CDashboard.addConnection')}
          </button>
        )}
      />

      <OverflowTabs
        tabs={tabs.map((tab): OverflowTab => ({
          id: tab.id,
          label: tab.label,
          icon: <tab.icon className="h-4 w-4" />,
        }))}
        activeTab={activeTab}
        onTabChange={(id) => openTab(id as C2CTab)}
        testIdPrefix="c2c-tab-"
      />

      {activeTab === 'connections' && <C2CConnectionsTab orgId={orgId} connections={connections} configs={configs} tests={tests} />}
      {activeTab === 'configs' && (
        <C2CConfigsTab
          orgId={orgId}
          connections={connections}
          configs={configs}
          linkedId={linkedConfigId}
          setLinkedId={(config) => writeParams({ config })}
        />
      )}
      {activeTab === 'jobs' && <C2CJobsTab jobs={jobs} configs={configs} connections={connections} />}
      {activeTab === 'items' && <C2CItemsTab items={items} onBrowse={() => setShowRestore(true)} />}

      {showWizard && (
        <C2CConnectionWizard
          orgId={orgId}
          onClose={() => setShowWizard(false)}
          onComplete={handleWizardComplete}
          onReload={reloadConnections}
        />
      )}

      {showRestore && <C2CRestoreDialog orgId={orgId} onClose={() => setShowRestore(false)} />}
    </div>
    {leaveViewDialog}
    </UnsavedFormsContext.Provider>
  );
}

function C2CDashboardForOrg() {
  const { orgId } = useOrgScope();
  const shownBefore = useRef(orgId);
  const switched = shownBefore.current !== orgId;
  useEffect(() => {
    shownBefore.current = orgId;
  }, [orgId]);
  // `OrgRequiredGate` mounts this only with an organization.
  return orgId ? <C2CDashboardInner key={orgId} orgId={orgId} switched={switched} /> : null;
}

// Cloud Backup is a hidden feature in the feature maturity registry: the page
// renders the not-found panel unless the server previews it, and nothing below
// mounts (so no c2c request fires) while it is unavailable.
// The c2c APIs are per-organization (they 400 on an org-less request), so the
// org gate resolves loading/error/empty/fleet before the data component — with
// all its fetch effects — ever mounts without an org.
export default function C2CDashboard() {
  return (
    <FeatureGate feature="c2c_backup" mode="page">
      <OrgRequiredGate>
        <C2CDashboardForOrg />
      </OrgRequiredGate>
    </FeatureGate>
  );
}
