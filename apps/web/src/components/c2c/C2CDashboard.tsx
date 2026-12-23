import { useCallback, useEffect, useState } from 'react';
import { Cloud, Link2, Settings2, History, Search, Plus, CheckCircle2, AlertTriangle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useOrgScope } from '@/hooks/useOrgScope';
import { OrgRequiredGate } from '../shared/OrgRequiredGate';
import { OverflowTabs, type OverflowTab } from '../shared/OverflowTabs';
import { fetchWithAuth } from '../../stores/auth';
import C2CConnectionWizard from './C2CConnectionWizard';
import { C2CConfigsTab } from './C2CConfigsTab';
import { C2CConnectionsTab } from './C2CConnectionsTab';
import { C2CItemsTab } from './C2CItemsTab';
import { C2CJobsTab } from './C2CJobsTab';
import C2CRestoreDialog from './C2CRestoreDialog';
import type { C2CConfig, C2CConnection, C2CJob } from './c2cTypes';
import { useC2cItems } from './useC2cItems';
import { useConnectionTests } from './useConnectionTests';
import { useKeptList } from './useKeptList';
import FeatureGate from '../shared/FeatureGate';
import MaturityBadge from '../shared/MaturityBadge';
import { usePermissions } from '@/lib/permissions';
import { useStableT } from '@/lib/i18n/useStableT';
import { replaceUrl } from '../../lib/replaceUrl';

type C2CTab = 'connections' | 'configs' | 'jobs' | 'items';

/** Mounted once per organization (keyed by it), so every read and every open form belongs to `orgId`. */
function C2CDashboardInner({ orgId }: { orgId: string }) {
  const { t } = useTranslation('common');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const [activeTab, setActiveTab] = useState<C2CTab>('connections');
  const connections = useKeptList<C2CConnection>('connections', (signal) =>
    fetchWithAuth('/c2c/connections', { orgIdOverride: orgId, signal }));
  const configs = useKeptList<C2CConfig>('configs', (signal) =>
    fetchWithAuth('/c2c/configs', { orgIdOverride: orgId, signal }));
  const jobs = useKeptList<C2CJob>('jobs', (signal) =>
    fetchWithAuth('/c2c/jobs', { orgIdOverride: orgId, signal }));
  const items = useC2cItems((query, signal) =>
    fetchWithAuth(`/c2c/items?${query}`, { orgIdOverride: orgId, signal }));
  const tests = useConnectionTests(
    (id) => fetchWithAuth(`/c2c/connections/${id}/test`, { method: 'POST', orgIdOverride: orgId }),
    connections.reload,
  );
  const canWrite = usePermissions().can('organizations', 'write');
  const [showWizard, setShowWizard] = useState(false);
  const [showRestore, setShowRestore] = useState(false);
  const [consentSuccess, setConsentSuccess] = useState<string>();
  const [consentError, setConsentError] = useState<string>();

  // Handle callback params from M365 admin consent redirect
  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.get('c2c_connected') === 'true') {
      setConsentSuccess(stableT('longTail.c2c.C2CDashboard.consentSuccess'));
      // Clean URL params
      const url = new URL(window.location.href);
      url.searchParams.delete('c2c_connected');
      url.searchParams.delete('connectionId');
      replaceUrl(url.pathname);
    }
    const c2cError = params.get('c2c_error');
    if (c2cError) {
      setConsentError(decodeURIComponent(c2cError));
      const url = new URL(window.location.href);
      url.searchParams.delete('c2c_error');
      replaceUrl(url.pathname);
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
    <div className="space-y-6">
      <MaturityBadge feature="c2c_backup" variant="banner" disclaimer={t('longTail.c2c.C2CDashboard.alphaDisclaimer')} />

      {consentSuccess && (
        <div className="flex items-center gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-800 dark:border-emerald-800 dark:bg-emerald-950/30 dark:text-emerald-300">
          <CheckCircle2 className="h-4 w-4 shrink-0" />
          {consentSuccess}
          <button type="button" onClick={() => setConsentSuccess(undefined)} className="ml-auto text-emerald-600 hover:text-emerald-800 dark:text-emerald-400">
            &times;
          </button>
        </div>
      )}

      {consentError && (
        <div className="flex items-center gap-2 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800 dark:border-red-800 dark:bg-red-950/30 dark:text-red-300">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          {t('longTail.c2c.C2CDashboard.consentFailed', { error: consentError })}
          <button type="button" onClick={() => setConsentError(undefined)} className="ml-auto text-red-600 hover:text-red-800 dark:text-red-400">
            &times;
          </button>
        </div>
      )}

      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight">{t('longTail.c2c.C2CDashboard.title')}</h1>
          <p className="text-sm text-muted-foreground">
            {t('longTail.c2c.C2CDashboard.description')}
          </p>
        </div>
        {canWrite && (
          <button
            type="button"
            onClick={() => setShowWizard(true)}
            className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
          >
            <Plus className="h-4 w-4" /> {t('longTail.c2c.C2CDashboard.addConnection')}
          </button>
        )}
      </div>

      <OverflowTabs
        tabs={tabs.map((tab): OverflowTab => ({
          id: tab.id,
          label: tab.label,
          icon: <tab.icon className="h-4 w-4" />,
        }))}
        activeTab={activeTab}
        onTabChange={(id) => setActiveTab(id as C2CTab)}
        testIdPrefix="c2c-tab-"
      />

      {activeTab === 'connections' && <C2CConnectionsTab orgId={orgId} connections={connections} configs={configs} tests={tests} />}
      {activeTab === 'configs' && <C2CConfigsTab orgId={orgId} connections={connections} configs={configs} />}
      {activeTab === 'jobs' && <C2CJobsTab jobs={jobs} configs={configs} connections={connections} />}
      {activeTab === 'items' && <C2CItemsTab items={items} onBrowse={() => setShowRestore(true)} />}

      {showWizard && (
        <C2CConnectionWizard
          orgId={orgId}
          onClose={() => setShowWizard(false)}
          onComplete={handleWizardComplete}
          onUnknown={reloadConnections}
        />
      )}

      {showRestore && <C2CRestoreDialog orgId={orgId} onClose={() => setShowRestore(false)} />}
    </div>
  );
}

function C2CDashboardForOrg() {
  const { orgId } = useOrgScope();
  // `OrgRequiredGate` mounts this only with an organization.
  return orgId ? <C2CDashboardInner key={orgId} orgId={orgId} /> : null;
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
