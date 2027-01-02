import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, Database, HardDrive, ShieldAlert } from 'lucide-react';
import { cn } from '@/lib/utils';
import { parseHashGrammar, writeHashKeys } from '@/lib/hashParams';
import { replaceUrl } from '@/lib/replaceUrl';
import { scrollWithinNearest } from '@/lib/scrollWithin';
import { useHashParam } from '@/lib/useHashParam';
import { useHashState } from '@/lib/useHashState';
import { useOrgScope } from '@/hooks/useOrgScope';
import { fetchWithAuth } from '../../stores/auth';
import BackupHealthOverview from './BackupHealthOverview';
import BackupOverviewContent from './BackupOverviewContent';
import { useStableT } from '@/lib/i18n/useStableT';
import { JOB_LIST_KEYS } from './backupJobFilter';
import { type BackupRunOutcome, parseRunAllOutcome, type RunAllPreview } from './BackupRunResult';
import { handleActionError, runAction } from '../../lib/runAction';
import { ALL_TABS, BackupTabPanel, BackupTabStrip, ENCRYPTION_TAB, tabLabel, useBackupTab, type BackupTab } from './BackupTabStrip';
import { useOverdueRun } from './useOverdueRun';
import BackupVerificationOverview from './BackupVerificationOverview';
import {
  type AttentionItem,
  type BackupJob,
  type BackupStat,
  type OverdueDevice,
  type StatChangeType,
  type StorageProvider,
  type UsageHistoryPoint,
  formatBytes,
  parseUsageHistory,
  statIconMap
} from './backupDashboardHelpers';
import { UnsavedFormsContext, useUnsavedForms } from '../settings/unsavedForms';
import { parseRestoreHash, type RestoreHashParams } from './restoreHash';
import { useTranslation } from 'react-i18next';
import { usePermissions } from '@/lib/permissions';
import { mayReadTab } from './backupTabAccess';
import { useJwtClaims } from '@/lib/authScope';
import AccessDenied from '../shared/AccessDenied';
import { OrgRequiredGate } from '../shared/OrgRequiredGate';
import { PageHeader } from '../shared/PageHeader';
import { OrgRequiredState } from '../shared/OrgRequiredState';
import FeatureGate from '../shared/FeatureGate';
import { useFeatureAvailable } from '../../lib/featureMaturity';
import { keepHashAcrossOrgSwitch } from '../../lib/orgSwitch';
import '../../lib/i18n';

const MssqlDashboard = lazy(() => import('./MssqlDashboard'));
const HypervDashboard = lazy(() => import('./HypervDashboard'));
const VMRestoreWizard = lazy(() => import('./VMRestoreWizard'));
const InstantBootStatus = lazy(() => import('./InstantBootStatus'));
const VaultDashboard = lazy(() => import('./VaultDashboard'));
const SLADashboard = lazy(() => import('./SLADashboard'));
const EncryptionKeyList = lazy(() => import('./EncryptionKeyList'));
const RecoveryBootstrapTab = lazy(() => import('./RecoveryBootstrapTab'));
const SnapshotBrowser = lazy(() => import('./SnapshotBrowser'));
const RestoreWizard = lazy(() => import('./RestoreWizard'));
const BackupProfilesTab = lazy(() => import('./BackupProfilesTab'));

function TabFallback() {
  const { t } = useTranslation('backup');
  return (
    <div className="flex items-center justify-center py-16">
      <div className="text-center">
        <div className="mx-auto h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
        <p className="mt-4 text-sm text-muted-foreground">{t('backupDashboard.loading')}</p>
      </div>
    </div>
  );
}

// The Encryption tab body, gated on its own so the key list (and its requests)
// never mounts while the feature is hidden.
function EncryptionTab() {
  return (
    <FeatureGate feature="backup_client_encryption">
      <Suspense fallback={<TabFallback />}>
        <EncryptionKeyList />
      </Suspense>
    </FeatureGate>
  );
}

// The Hyper-V restore row: the VM restore wizard, plus the Active instant boots
// card while instant boot (a hidden feature) is previewed.
function HypervRestorePanel({ orgId }: { orgId: string }) {
  const { t } = useTranslation('backup');
  const { available: instantBootAvailable } = useFeatureAvailable('backup_instant_boot');
  return (
    <div className={cn('grid gap-6', instantBootAvailable && '2xl:grid-cols-[1.2fr_0.8fr]')}>
      <VMRestoreWizard orgId={orgId} />

      <FeatureGate feature="backup_instant_boot">
        <div className="space-y-3 rounded-lg border bg-card p-5 shadow-xs">
          <div>
            <h3 className="text-base font-semibold text-foreground">{t('backupDashboard.activeInstantBoots')}</h3>
            <p className="text-sm text-muted-foreground">
              {t('backupDashboard.monitorInstantBootSessionsThatAreStillPending')} </p>
          </div>
          <InstantBootStatus />
        </div>
      </FeatureGate>
    </div>
  );
}

/** That part of the overview's address as one text; undefined when it holds none of it. */
function jobListOfHash(hash: string): string | undefined {
  const { tab, params } = parseHashGrammar(hash, ALL_TABS);
  if (tab !== null && tab !== 'overview') return undefined;
  const kept = JOB_LIST_KEYS.filter((key) => params[key]).map((key) => `${key}=${params[key]!.join(',')}`);
  return kept.length > 0 ? kept.join('&') : undefined;
}

/** Unknown permissions and an unknown scope (still loading) refuse nothing: the server's answer decides. */
function useMayReadTab(): (tab: BackupTab) => boolean {
  const { permissions, can } = usePermissions();
  const jwt = useJwtClaims();
  const ownOrganization = jwt.status !== 'resolved' || jwt.claims.scope === 'organization';
  return (tab) => !permissions || mayReadTab(tab, can, ownOrganization);
}

/** The tab that a hash opens; the same reading as the tab strip's. */
const tabOfHash = (hash: string): string => {
  const base = hash.split(/[?&]/)[0]!;
  return (ALL_TABS as readonly string[]).includes(base) ? base : 'overview';
};
/** The tab, and on Profiles the open profile: another one drops an open editor. */
const viewKey = (tab: string, profile = '', template = ''): string =>
  tab === 'profiles' && profile ? `${tab} ${profile} ${template}` : tab;
const viewOfHash = (hash: string): string => {
  const { profile, template } = parseHashGrammar(hash, ALL_TABS).params;
  return viewKey(tabOfHash(hash), profile?.[0], template?.[0]);
};

/** The tabs' one question about unsaved text, before another tab, Back or a reload drops it. */
function useFormsOfTabs(activeTab: BackupTab, selectTab: (tab: BackupTab) => void) {
  const [profile] = useHashParam('profile');
  const [template] = useHashParam('template');
  const { register, leaveView, leaveViewDialog } = useUnsavedForms({
    view: viewKey(activeTab, profile, template),
    viewOf: viewOfHash,
  });
  const guardedSelect = (tab: BackupTab) => {
    if (tab === activeTab) selectTab(tab);
    else leaveView(() => selectTab(tab));
  };
  return { register, guardedSelect, leaveViewDialog };
}

/** The usage of 14 days for the chart; null when it could not be read. */
async function readUsageHistory(): Promise<UsageHistoryPoint[] | null> {
  try {
    const response = await fetchWithAuth('/backup/usage-history?days=14');
    if (!response.ok) throw new Error(`Backup usage history: ${response.status}`);
    return parseUsageHistory(await response.json());
  } catch (err) {
    console.error('[BackupDashboard] usage history:', err);
    return null;
  }
}
/** A day without a provider: the chart says that there is no timeline yet, not that nothing was ever backed up. */
const USAGE_NOT_READ: UsageHistoryPoint[] = [{ timestamp: '', totalBytes: 0, providers: [] }];

function BackupDashboardInner() {
  const { t } = useTranslation('backup');
  const stableT = useStableT(t);
  const orgScope = useOrgScope();
  const orgId = orgScope.scope === 'org' ? orgScope.orgId : null;
  const { activeTab, selectTab, visibleTabs } = useBackupTab();
  const { register, guardedSelect, leaveViewDialog } = useFormsOfTabs(activeTab, selectTab);
  const tabs = { visibleTabs, selectTab: guardedSelect };
  const [restoreHashParams] = useHashState<RestoreHashParams | null>(
    null,
    (h) => parseRestoreHash(h)
  );
  const [stats, setStats] = useState<BackupStat[]>([]);
  const [recentJobs, setRecentJobs] = useState<BackupJob[]>([]);
  const [overdueDevices, setOverdueDevices] = useState<OverdueDevice[]>([]);
  const [storageProviders, setStorageProviders] = useState<StorageProvider[]>([]);
  const [usageHistory, setUsageHistory] = useState<UsageHistoryPoint[]>([]);
  const [usageHistoryError, setUsageHistoryError] = useState<string>();
  // False until the usage was read: an empty history then says nothing.
  const [usageKnown, setUsageKnown] = useState(false);
  const [attentionItems, setAttentionItems] = useState<AttentionItem[]>([]);
  // A list that could not be worked out is unknown, never "all is well".
  const [overdueUnknown, setOverdueUnknown] = useState(false);
  const [attentionUnknown, setAttentionUnknown] = useState(false);
  const [showAllJobs, setShowAllJobs] = useState(false);
  // A job, a filter or a page of the full list in the address (`#overview&class=failed`) opens that list.
  const [linkedList, setLinkedList] = useHashState<string | null>(null, jobListOfHash);
  useEffect(() => {
    if (linkedList) setShowAllJobs(true);
  }, [linkedList]);
  // Opened by its button instead, the list is where the person is already. It closes with its tab.
  const openedByButton = useRef(false);
  useEffect(() => {
    if (activeTab !== 'overview') openedByButton.current = false;
  }, [activeTab]);
  // The link whose list was brought into view: Back to it leaves the page where it is.
  const broughtIntoView = useRef<string | null>(null);
  const bringJobsIntoView = (card: HTMLElement) => {
    if (linkedList === null || openedByButton.current || broughtIntoView.current === linkedList) return;
    broughtIntoView.current = linkedList;
    scrollWithinNearest(card, { block: 'start' });
  };
  const mayRead = useMayReadTab();
  const { can } = usePermissions();
  // The overview was refused: reading it again would be refused again.
  const [denied, setDenied] = useState(false);
  const [nothingBackedUp, setNothingBackedUp] = useState<'nothing' | 'firstUnfinished' | null>(null);
  const changeShowAllJobs = (show: boolean) => {
    setShowAllJobs(show);
    openedByButton.current = show;
    if (show) return;
    // The address keeps nothing of a list that is closed, so a reload does not open it again.
    setLinkedList(null);
    replaceUrl(`${window.location.pathname}${window.location.search}${writeHashKeys(window.location.hash, Object.fromEntries(JOB_LIST_KEYS.map((key) => [key, null])), ALL_TABS)}`);
  };
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  // The API cuts both lists; these say how many there are in all.
  const [overdueTotal, setOverdueTotal] = useState(0);
  const [attentionTotal, setAttentionTotal] = useState<{ count: number; atLeast: boolean }>({ count: 0, atLeast: false });
  const [runAllPreview, setRunAllPreview] = useState<RunAllPreview | null>(null);
  const [runAllLoading, setRunAllLoading] = useState(false);
  const [runAllResult, setRunAllResult] = useState<BackupRunOutcome>();

  // Once there is something to show, the overview is read again behind it.
  const shown = useRef(false);
  const [reads, setReads] = useState(0);
  const latest = useRef(0);
  const fetchOverview = useCallback(async () => {
    const mine = ++latest.current;
    // Both are asked for at once, and the overview does not wait for the chart in it.
    const overviewRead = fetchWithAuth('/backup/dashboard');
    const usageRead = readUsageHistory();
    try {
      if (!shown.current) setLoading(true);
      setError(undefined);
      setUsageHistoryError(undefined);
      const response = await overviewRead;
      if (mine === latest.current) setDenied(response.status === 403);
      if (!response.ok) {
        throw new Error(`Backup overview: ${response.status}`);
      }
      const payload = await response.json();
      if (mine !== latest.current) return; // a newer read answers for this one
      const overview = payload?.data ?? payload ?? {};

      const attentionFailed = overview.attentionError === true;
      // An API without `overdueError` reports both lists under one flag.
      const overdueFailed = typeof overview.overdueError === 'boolean' ? overview.overdueError : attentionFailed;
      // A read that stopped before it found anything does not say that all is well either.
      setAttentionUnknown(attentionFailed || (overview.attentionTotalIsMinimum === true && overview.attentionTotal === 0));
      setOverdueUnknown(overdueFailed);
      const nothing = overview.coverage?.nothingBackedUp === true && !overdueFailed;
      setNothingBackedUp(!nothing ? null : overview.coverage.firstBackupUnfinished === true ? 'firstUnfinished' : 'nothing');

      // Build stats from structured API response or accept pre-built stats array
      if (Array.isArray(overview.stats)) {
        setStats(overview.stats);
      } else if (overview.jobsLast24h || overview.totals) {
        const builtStats: BackupStat[] = [];
        if (overview.totals) {
          builtStats.push({ id: 'total_backups', value: overview.totals.jobs ?? 0 });
          builtStats.push({ id: 'snapshots', value: overview.totals.snapshots ?? 0 });
        }
        if (overview.jobsLast24h) {
          const j = overview.jobsLast24h;
          // Partial runs count as attempts (denominator) but never as successes:
          // excluding them entirely made a device whose every run is partial
          // read as having no runs at all.
          // completed_with_errors (#5396) IS a successful restore point (unlike
          // partial), so it counts in both the denominator and the numerator.
          const completedWithErrors24h = j.completedWithErrors ?? 0;
          const total24h = (j.completed ?? 0) + completedWithErrors24h + (j.failed ?? 0) + (j.partial ?? 0);
          const rate = total24h > 0 ? Math.round((((j.completed ?? 0) + completedWithErrors24h) / total24h) * 100) : null;
          // Nothing finished: there is no rate, which is not a rate of 0%.
          builtStats.push(rate === null
            ? { id: 'success_rate', value: '--', changeType: 'neutral' }
            : { id: 'success_rate', value: `${rate}%`, changeType: rate >= 90 ? 'positive' : rate >= 70 ? 'neutral' : 'negative' });
        }
        if (overview.coverage) {
          builtStats.push({ id: 'devices_covered', value: overdueFailed ? '--' : overview.coverage.protectedDevices ?? 0 });
        }
        if (overview.storage) {
          builtStats.push({ id: 'storage_used', value: formatBytes(overview.storage.totalBytes ?? 0) });
        }
        setStats(builtStats);
      } else {
        setStats([]);
      }
      setRecentJobs(
        Array.isArray(overview.recentJobs)
          ? overview.recentJobs
          : Array.isArray(overview.latestJobs)
            ? overview.latestJobs
            : []
      );
      setOverdueDevices(
        Array.isArray(overview.overdueDevices)
          ? overview.overdueDevices
          : Array.isArray(overview.devicesOverdue)
            ? overview.devicesOverdue
            : []
      );
      setOverdueTotal(typeof overview.overdueTotal === 'number' ? overview.overdueTotal : 0);
      setStorageProviders(
        Array.isArray(overview.storageProviders)
          ? overview.storageProviders
          : Array.isArray(overview.providers)
            ? overview.providers
            : []
      );
      setAttentionItems(
        Array.isArray(overview.attentionItems)
          ? overview.attentionItems
          : Array.isArray(overview.alerts)
            ? overview.alerts
            : []
      );
      setAttentionTotal({
        count: typeof overview.attentionTotal === 'number' ? overview.attentionTotal : 0,
        atLeast: overview.attentionTotalIsMinimum === true,
      });

      shown.current = true;
    } catch (err) {
      console.error('[BackupDashboard] fetchOverview:', err);
      if (mine !== latest.current) return;
      // What an earlier read found no longer says that all is well now.
      setAttentionUnknown(true);
      setOverdueUnknown(true);
      setError(stableT('backupDashboard.overviewFailed'));
    } finally {
      if (mine === latest.current) {
        setLoading(false);
        setReads((n) => n + 1);
      }
    }
    const usage = await usageRead;
    // Without an overview there is no chart: the page shows that failure alone.
    if (mine !== latest.current || !shown.current) return;
    setUsageHistory(usage ?? []);
    setUsageKnown(usage !== null);
    setUsageHistoryError(usage ? undefined : stableT('backupDashboard.usageFailed'));
  }, [stableT]);

  useEffect(() => {
    fetchOverview();
  }, [fetchOverview]);

  // The overview was read when the page opened, so a job begun since is not in it.
  // The full list reads the jobs itself.
  const seeJobs = useCallback(() => {
    setShowAllJobs(true);
    void fetchOverview();
  }, [fetchOverview]);

  // The question belongs to the press on this tab: leaving the tab drops it, asked or still on its way.
  const runAllAsked = useRef(0);
  useEffect(() => {
    if (activeTab === 'overview') return;
    runAllAsked.current += 1;
    setRunAllPreview(null);
  }, [activeTab]);

  const handleRunAllClick = useCallback(async () => {
    const asked = ++runAllAsked.current;
    try {
      setRunAllLoading(true);
      setRunAllResult(undefined);
      const response = await fetchWithAuth('/backup/jobs/run-all/preview');
      if (!response.ok) throw new Error(`Backup readiness: ${response.status}`);
      const payload = await response.json();
      const preview = payload?.data ?? payload;
      if (runAllAsked.current === asked) setRunAllPreview(preview);
    } catch (err) {
      console.error('[BackupDashboard] handleRunAllClick:', err);
      setError(stableT('backupDashboard.readinessFailed'));
    } finally {
      setRunAllLoading(false);
    }
  }, [stableT]);

  const handleRunAllConfirm = useCallback(async () => {
    try {
      setRunAllLoading(true);
      setRunAllPreview(null);
      setRunAllResult(undefined);
      const payload = await runAction<{ data?: Record<string, unknown> } & Record<string, unknown>>({
        request: () => fetchWithAuth('/backup/jobs/run-all', { method: 'POST' }),
        errorFallback: t('backupOverviewContent.run.startFailed'),
      });
      setRunAllResult(parseRunAllOutcome(payload?.data ?? payload ?? {}));
      fetchOverview();
    } catch (err) {
      handleActionError(err, t('backupOverviewContent.run.startFailed'));
    } finally {
      setRunAllLoading(false);
      setRunAllPreview(null);
    }
  }, [fetchOverview, t]);

  const handleRunAllCancel = useCallback(() => {
    setRunAllPreview(null);
  }, []);

  const overdueRun = useOverdueRun(fetchOverview, orgId, activeTab === 'overview');

  const hasData = useMemo(
    () =>
      stats.length > 0 ||
      recentJobs.length > 0 ||
      overdueDevices.length > 0 ||
      storageProviders.length > 0 ||
      usageHistory.length > 0 ||
      attentionItems.length > 0,
    [
      attentionItems.length,
      overdueDevices.length,
      recentJobs.length,
      stats.length,
      storageProviders.length,
      usageHistory.length
    ]
  );

  const resolveChangeType = (stat: BackupStat): StatChangeType => {
    if (stat.changeType) return stat.changeType;
    if (stat.change?.startsWith('-')) return 'negative';
    if (stat.change?.startsWith('+')) return 'positive';
    return 'neutral';
  };

  const resolveStatIcon = (stat: BackupStat) => {
    const rawKey = `${stat.id ?? stat.name ?? ''}`.toLowerCase().replace(/\s+/g, '_');
    return (
      statIconMap[rawKey] ||
      (rawKey.includes('success') ? CheckCircle2 : undefined) ||
      (rawKey.includes('storage') ? HardDrive : undefined) ||
      (rawKey.includes('device') ? ShieldAlert : undefined) ||
      Database
    );
  };

  const resolveJobStatus = (status?: string) => {
    if (!status) return 'warning';
    const normalized = status.toLowerCase();
    // Checked before completed/failed so a partial run is never laundered into
    // a green "success" nor collapsed into the unnamed generic warning bucket.
    if (normalized.includes('partial')) return 'partial';
    // #5396: exact/substring check for completed_with_errors ahead of the
    // completed/success check below, which would otherwise match on
    // "complete" and launder it into a clean green "success".
    if (normalized.includes('completed_with_errors')) return 'completed_with_errors';
    if (normalized.includes('success') || normalized.includes('complete')) return 'success';
    if (normalized.includes('run') || normalized.includes('progress')) return 'running';
    if (normalized.includes('fail') || normalized.includes('error')) return 'failed';
    // A pending job is a queued run (e.g. a catch-up waiting for its device),
    // the same row BackupJobList labels "Queued" (#11036).
    if (normalized.includes('pending') || normalized.includes('queue')) return 'pending';
    if (normalized.includes('cancel')) return 'cancelled';
    return 'warning';
  };

  const resolveProviderPercent = (provider: StorageProvider) => {
    if (typeof provider.percent === 'number') return provider.percent;
    const usedValue = typeof provider.used === 'number' ? provider.used : parseFloat(`${provider.used ?? ''}`);
    const totalValue = typeof provider.total === 'number' ? provider.total : parseFloat(`${provider.total ?? ''}`);
    if (!Number.isFinite(usedValue) || !Number.isFinite(totalValue) || totalValue <= 0) return 0;
    return Math.round((usedValue / totalValue) * 100);
  };

  if (!mayRead(activeTab) || (!loading && denied && activeTab === 'overview')) {
    return (
      <div className="space-y-6">
        <BackupTabStrip activeTab={activeTab} {...tabs} />
        <BackupTabPanel activeTab={activeTab} visibleTabs={visibleTabs}><AccessDenied testId="backup-access-denied" /></BackupTabPanel>
      </div>
    );
  }

  return (
    <UnsavedFormsContext.Provider value={register}>
    <div className="space-y-6">
      <BackupTabStrip activeTab={activeTab} {...tabs} />

      <BackupTabPanel activeTab={activeTab} visibleTabs={visibleTabs}>
      {activeTab === 'overview' && loading && (
        <div className="flex items-center justify-center py-16">
          <div className="text-center">
            <div className="mx-auto h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
            <p className="mt-4 text-sm text-muted-foreground">{t('backupDashboard.loadingBackupOverview')}</p>
          </div>
        </div>
      )}

      {activeTab === 'overview' && !loading && error && !hasData && (
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-6 text-center">
          <p className="text-sm text-destructive">{error}</p>
          <button
            type="button"
            onClick={fetchOverview}
            className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90"
          >
            {t('backupDashboard.tryAgain')} </button>
        </div>
      )}

      {activeTab === 'overview' && !loading && !(error && !hasData) && (
        <BackupOverviewContent
          stats={stats}
          recentJobs={recentJobs}
          overdueDevices={overdueDevices}
          storageProviders={storageProviders}
          usageHistory={usageKnown ? usageHistory : USAGE_NOT_READ}
          usageHistoryError={usageHistoryError}
          attentionItems={attentionItems}
          overdueUnknown={overdueUnknown}
          attentionUnknown={attentionUnknown}
          nothingBackedUp={nothingBackedUp}
          showAllJobs={showAllJobs}
          setShowAllJobs={changeShowAllJobs}
          onJobsFirstRead={bringJobsIntoView}
          error={error}
          overdueTotal={overdueTotal}
          attentionTotal={attentionTotal}
          runAllResult={runAllResult}
          runAllLoading={runAllLoading}
          runAllPreview={runAllPreview}
          overdueRun={overdueRun}
          handleRunAllClick={handleRunAllClick}
          handleRunAllConfirm={handleRunAllConfirm}
          handleRunAllCancel={handleRunAllCancel}
          resolveChangeType={resolveChangeType}
          resolveStatIcon={resolveStatIcon}
          resolveJobStatus={resolveJobStatus}
          resolveProviderPercent={resolveProviderPercent}
          fetchOverview={fetchOverview}
          healthOrgId={orgId}
          readAgain={reads}
        />
      )}

      {activeTab === 'verification' && <BackupVerificationOverview key={orgId ?? 'none'} />}

      {activeTab === 'snapshots' && (
        <Suspense fallback={<TabFallback />}>
          <SnapshotBrowser />
        </Suspense>
      )}

      {activeTab === 'restore' && orgId && (
        <Suspense fallback={<TabFallback />}>
          <RestoreWizard
            key={orgId}
            orgId={orgId}
            initialSnapshotId={restoreHashParams?.snapshotId}
            initialSelectedPaths={restoreHashParams?.paths}
          />
        </Suspense>
      )}

      {activeTab === 'profiles' && (
        <Suspense fallback={<TabFallback />}>
          <BackupProfilesTab key={orgId ?? 'none'} />
        </Suspense>
      )}

      {activeTab === 'mssql' && (
        <Suspense fallback={<TabFallback />}>
          <MssqlDashboard key={orgId ?? 'none'} orgId={orgId ?? undefined} onSeeJobs={seeJobs} />
        </Suspense>
      )}

      {activeTab === 'hyperv' && orgId && (
        <Suspense fallback={<TabFallback />}>
          <div key={orgId} className="space-y-6">
            {/* The machines ask for organizations:read, the restore below for backup:read.
                Each is there for those who have its permission; with neither there is no tab.
                Until the permissions are known, the place of the tabs says so. */}
            {can('organizations', 'read') && <HypervDashboard orgId={orgId} />}
            {can('backup', 'read') && <HypervRestorePanel orgId={orgId} />}
          </div>
        </Suspense>
      )}

      {activeTab === 'vault' && (
        <Suspense fallback={<TabFallback />}>
          <VaultDashboard key={orgId ?? 'none'} />
        </Suspense>
      )}

      {activeTab === 'sla' && (
        <Suspense fallback={<TabFallback />}>
          <SLADashboard key={orgId ?? 'none'} />
        </Suspense>
      )}

      {activeTab === ENCRYPTION_TAB && <EncryptionTab key={orgId ?? 'none'} />}

      {activeTab === 'recovery-bootstrap' && (
        <Suspense fallback={<TabFallback />}>
          <RecoveryBootstrapTab />
        </Suspense>
      )}
      </BackupTabPanel>
    </div>
    {leaveViewDialog}
    </UnsavedFormsContext.Provider>
  );
}

/** All organizations in view: the health of the fleet, and the tabs that each need one organization. */
function BackupAllOrganizations() {
  const { t } = useTranslation('backup');
  const { activeTab, selectTab, visibleTabs } = useBackupTab();
  const { register, guardedSelect, leaveViewDialog } = useFormsOfTabs(activeTab, selectTab);
  const mayRead = useMayReadTab();
  const { can } = usePermissions();
  return (
    <UnsavedFormsContext.Provider value={register}>
    <div className="space-y-6">
      <BackupTabStrip activeTab={activeTab} visibleTabs={visibleTabs} selectTab={guardedSelect} />
      <BackupTabPanel activeTab={activeTab} visibleTabs={visibleTabs}>
      {!mayRead(activeTab) ? (
        <AccessDenied testId="backup-access-denied" />
      ) : activeTab === 'overview' ? (
        <>
          {can('backup', 'read') && <BackupHealthOverview orgId={null} />}
          <OrgRequiredState description={t('backupDashboard.tabsNeedOrganization')} />
        </>
      ) : activeTab === 'profiles' ? (
        // Profiles can be for all organizations, so this list needs none chosen.
        <Suspense fallback={<TabFallback />}>
          <BackupProfilesTab />
        </Suspense>
      ) : (
        <OrgRequiredState description={t('backupDashboard.tabNeedsOrganization', { tab: tabLabel(activeTab, t) })} />
      )}
      </BackupTabPanel>
    </div>
    {leaveViewDialog}
    </UnsavedFormsContext.Provider>
  );
}

// The backup APIs are per-organization (they 400 on an org-less request), so
// the gate resolves loading/error/empty/fleet before the data component — with
// all its fetch effects — ever mounts without an org.
export default function BackupDashboard() {
  const { t } = useTranslation(['backup', 'common']);
  const scope = useOrgScope();
  // A link to a tab still means that tab once an organization is chosen from the
  // view of all. Registered here, because the choice changes the view before the
  // switch asks what to keep. Between two organizations only the tab is kept: the
  // rest of the hash can name a snapshot, a job or a configuration of the first.
  const cameFromAll = useRef(false);
  if (scope.status === 'resolved' && scope.scope === 'all') cameFromAll.current = true;
  useEffect(() => keepHashAcrossOrgSwitch(() => {
    if (cameFromAll.current) return window.location.hash;
    const tab = tabOfHash(window.location.hash.replace(/^#/, ''));
    return tab === 'overview' ? null : tab;
  }), []);
  // The org gate renders OrgRequiredState for scope 'all' (OrgRequiredGate.tsx:40),
  // which would hide the very view all-organizations mode exists to show. The
  // fleet view needs no org — and /backup/dashboard and /backup/usage-history
  // both 400 without one — so it is resolved before the gate.
  return (
    <div className="space-y-6">
      {/* Named as in the menu. The same on every tab and in every state, so that the tabs never move. */}
      <PageHeader testId="backup-header" title={t('common:nav.deviceBackup')} />
      {scope.status === 'resolved' && scope.scope === 'all' ? (
        <BackupAllOrganizations />
      ) : (
        <OrgRequiredGate>
          <BackupDashboardInner />
        </OrgRequiredGate>
      )}
    </div>
  );
}
