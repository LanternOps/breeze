import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, Database, HardDrive, ShieldAlert } from 'lucide-react';
import { cn } from '@/lib/utils';
import { parseHashGrammar } from '@/lib/hashParams';
import { useHashState } from '@/lib/useHashState';
import { useOrgScope } from '@/hooks/useOrgScope';
import { fetchWithAuth } from '../../stores/auth';
import BackupHealthOverview from './BackupHealthOverview';
import BackupOverviewContent from './BackupOverviewContent';
import { type BackupRunOutcome, groupNotStarted, parseRunAllOutcome, type RunAllPreview } from './BackupRunResult';
import { handleActionError, runAction } from '../../lib/runAction';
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
import { parseRestoreHash, type RestoreHashParams } from './restoreHash';
import { useTranslation } from 'react-i18next';
import { OrgRequiredGate } from '../shared/OrgRequiredGate';
import { OrgRequiredState } from '../shared/OrgRequiredState';
import FeatureGate from '../shared/FeatureGate';
import MaturityBadge from '../shared/MaturityBadge';
import type { FeatureKey } from '@breeze/shared';
import { useFeatureAvailable } from '../../lib/featureMaturity';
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

type BackupTab = 'overview' | 'verification' | 'profiles' | 'snapshots' | 'restore' | 'mssql' | 'hyperv' | 'vault' | 'sla' | 'encryption' | 'recovery-bootstrap';

const ALL_TABS: BackupTab[] = ['overview', 'verification', 'profiles', 'snapshots', 'restore', 'mssql', 'hyperv', 'vault', 'sla', 'encryption', 'recovery-bootstrap'];

const TAB_LABELS: Record<BackupTab, string> = {
  overview: 'Overview',
  verification: 'Verification',
  profiles: 'Profiles',
  snapshots: 'Snapshots',
  restore: 'Restore',
  mssql: 'SQL Server',
  hyperv: 'Hyper-V',
  vault: 'Vault',
  sla: 'SLA',
  encryption: 'Encryption',
  'recovery-bootstrap': 'Recovery Bootstrap',
};

/** Tabs whose feature carries the Beta label. Tabs without a registry key carry none. */
const TAB_FEATURE: Partial<Record<BackupTab, FeatureKey>> = {
  mssql: 'backup_mssql',
  hyperv: 'backup_hyperv',
  'recovery-bootstrap': 'backup_bare_metal',
  sla: 'backup_sla',
  vault: 'backup_local_vault',
};

function renderTabBadge(tab: BackupTab) {
  const feature = TAB_FEATURE[tab];
  return feature ? <MaturityBadge feature={feature} /> : null;
}

function isValidTab(hash: string): hash is BackupTab {
  return ALL_TABS.includes(hash as BackupTab);
}

// The restore tab's hash can carry a `?snapshot=…&paths=…` query (#6456), so
// the tab match has to look only at the segment before it.
function tabFromHash(hash: string): BackupTab | undefined {
  const base = hash.split('?')[0];
  return isValidTab(base) ? base : undefined;
}

// Client-side encryption is a hidden feature in the feature maturity registry:
// its tab is offered only while the server previews it.
const ENCRYPTION_TAB: BackupTab = 'encryption';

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

function BackupDashboardInner() {
  const { t } = useTranslation('backup');
  const orgScope = useOrgScope();
  const orgId = orgScope.scope === 'org' ? orgScope.orgId : null;
  // SSR-safe hash tab (#2421): starts at the default, adopts the hash post-mount.
  const [hashTab, setActiveTab] = useHashState<BackupTab>('overview', tabFromHash);
  const encryption = useFeatureAvailable('backup_client_encryption');
  const visibleTabs = useMemo(
    () => (encryption.available ? ALL_TABS : ALL_TABS.filter((tab) => tab !== ENCRYPTION_TAB)),
    [encryption.available],
  );
  // A #encryption deep link while the feature is hidden lands on the overview
  // (as an unknown hash would). Until /config settles it stays put, so a
  // previewed deep link does not flash the overview first.
  const activeTab: BackupTab =
    hashTab === ENCRYPTION_TAB && encryption.settled && !encryption.available ? 'overview' : hashTab;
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
  const [attentionItems, setAttentionItems] = useState<AttentionItem[]>([]);
  // A list that could not be worked out is unknown, never "all is well".
  const [overdueUnknown, setOverdueUnknown] = useState(false);
  const [attentionUnknown, setAttentionUnknown] = useState(false);
  const [showAllJobs, setShowAllJobs] = useState(false);
  // A link that names a job (`#overview&job=<id>`) needs the full list, which opens it.
  const [linkedJob] = useHashState<string | null>(null, (h) => parseHashGrammar(h, ALL_TABS).params.job?.[0]);
  useEffect(() => {
    if (linkedJob) setShowAllJobs(true);
  }, [linkedJob]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  // The API cuts both lists; these say how many there are in all.
  const [overdueTotal, setOverdueTotal] = useState(0);
  const [attentionTotal, setAttentionTotal] = useState<{ count: number; atLeast: boolean }>({ count: 0, atLeast: false });
  const [runAllPreview, setRunAllPreview] = useState<RunAllPreview | null>(null);
  const [runAllLoading, setRunAllLoading] = useState(false);
  const [runAllResult, setRunAllResult] = useState<BackupRunOutcome>();
  const [runOverdueLoading, setRunOverdueLoading] = useState(false);
  const [runOverdueResult, setRunOverdueResult] = useState<BackupRunOutcome>();
  const runAllDialogRef = useRef<HTMLDialogElement>(null);

  const fetchOverview = useCallback(async () => {
    try {
      setLoading(true);
      setError(undefined);
      setUsageHistoryError(undefined);
      const response = await fetchWithAuth('/backup/dashboard');
      if (!response.ok) {
        throw new Error('Failed to fetch backup overview');
      }
      const payload = await response.json();
      const overview = payload?.data ?? payload ?? {};

      const attentionFailed = overview.attentionError === true;
      // An API without `overdueError` reports both lists under one flag.
      const overdueFailed = typeof overview.overdueError === 'boolean' ? overview.overdueError : attentionFailed;
      setAttentionUnknown(attentionFailed);
      setOverdueUnknown(overdueFailed);

      // Build stats from structured API response or accept pre-built stats array
      if (Array.isArray(overview.stats)) {
        setStats(overview.stats);
      } else if (overview.jobsLast24h || overview.totals) {
        const builtStats: BackupStat[] = [];
        if (overview.totals) {
          builtStats.push({ id: 'total_backups', name: 'Total Jobs', value: overview.totals.jobs ?? 0 });
          builtStats.push({ id: 'snapshots', name: 'Snapshots', value: overview.totals.snapshots ?? 0 });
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
            ? { id: 'success_rate', name: 'Success Rate (24h)', value: '--', changeType: 'neutral' }
            : { id: 'success_rate', name: 'Success Rate (24h)', value: `${rate}%`, changeType: rate >= 90 ? 'positive' : rate >= 70 ? 'neutral' : 'negative' });
        }
        if (overview.coverage) {
          builtStats.push({ id: 'devices_covered', name: 'Devices Protected', value: overdueFailed ? '--' : overview.coverage.protectedDevices ?? 0 });
        }
        if (overview.storage) {
          builtStats.push({ id: 'storage_used', name: 'Storage Used', value: formatBytes(overview.storage.totalBytes ?? 0) });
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

      try {
        const usageResponse = await fetchWithAuth('/backup/usage-history?days=14');
        if (!usageResponse.ok) {
          throw new Error('Usage history is currently unavailable');
        }

        const usagePayload = await usageResponse.json();
        setUsageHistory(parseUsageHistory(usagePayload));
      } catch (usageErr) {
        setUsageHistory([]);
        setUsageHistoryError(
          usageErr instanceof Error ? usageErr.message : 'Usage history is currently unavailable'
        );
      }
    } catch (err) {
      console.error('[BackupDashboard] fetchOverview:', err);
      // What an earlier read found no longer says that all is well now.
      setAttentionUnknown(true);
      setOverdueUnknown(true);
      setError(err instanceof Error ? err.message : 'An error occurred');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchOverview();
  }, [fetchOverview]);

  // The overview was read when the page opened, so a job begun since is not in it.
  // The full list reads the jobs itself.
  const seeJobs = useCallback(() => {
    setShowAllJobs(true);
    void fetchOverview();
  }, [fetchOverview]);

  const handleRunAllClick = useCallback(async () => {
    try {
      setRunAllLoading(true);
      setRunAllResult(undefined);
      const response = await fetchWithAuth('/backup/jobs/run-all/preview');
      if (!response.ok) throw new Error('Failed to check backup readiness');
      const payload = await response.json();
      const preview = payload?.data ?? payload;
      setRunAllPreview(preview);
      runAllDialogRef.current?.showModal();
    } catch (err) {
      console.error('[BackupDashboard] handleRunAllClick:', err);
      setError(err instanceof Error ? err.message : 'Failed to check backup readiness');
    } finally {
      setRunAllLoading(false);
    }
  }, []);

  const handleRunAllConfirm = useCallback(async () => {
    try {
      setRunAllLoading(true);
      runAllDialogRef.current?.close();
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
    runAllDialogRef.current?.close();
    setRunAllPreview(null);
  }, []);

  const handleRunOverdueClick = useCallback(async () => {
    const targets = overdueDevices.filter((device): device is OverdueDevice & { id: string } => Boolean(device.id));

    setRunOverdueLoading(true);
    setRunOverdueResult(undefined);
    setError(undefined);

    let started = 0;
    let devicesStarted = 0;
    const notStarted: Array<{ name: string; reason: string }> = [];
    try {
      for (const { id, name } of targets) {
        try {
          // runaction-exempt: one request per device; the result box below reports every outcome together.
          const response = await fetchWithAuth(`/backup/jobs/run/${id}`, { method: 'POST' });
          if (response.status === 401) return; // the auth redirect handles it
          const body = await response.json().catch(() => null);
          if (response.ok) {
            // One job per kind of data the device backs up.
            devicesStarted += 1;
            started += typeof body?.jobCount === 'number' ? body.jobCount : 1;
            continue;
          }
          // A refusal over one part of the backup can come after the others started.
          const startedAnyway = Array.isArray(body?.jobIds) ? body.jobIds.length : 0;
          if (startedAnyway > 0) {
            devicesStarted += 1;
            started += startedAnyway;
            continue;
          }
          notStarted.push({ name, reason: body?.code ?? body?.error ?? 'request_failed' });
        } catch (err) {
          // Keep going, and keep what already started: the jobs exist.
          console.error('[BackupDashboard] handleRunOverdueClick:', err);
          notStarted.push({ name, reason: 'request_failed' });
        }
      }
      const total = Math.max(overdueTotal, targets.length);
      setRunOverdueResult({
        started,
        notStarted: groupNotStarted(notStarted),
        overdue: { notStarted: total - devicesStarted, notListed: total - targets.length },
      });
      await fetchOverview();
    } finally {
      setRunOverdueLoading(false);
    }
  }, [fetchOverview, overdueDevices, overdueTotal]);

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

  if (loading) {
    return (
      <div className="flex items-center justify-center py-16">
        <div className="text-center">
          <div className="mx-auto h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
          <p className="mt-4 text-sm text-muted-foreground">{t('backupDashboard.loadingBackupOverview')}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex gap-1 overflow-x-auto border-b">
        {visibleTabs.map((tab) => (
          <button
            key={tab}
            type="button"
            onClick={() => {
              setActiveTab(tab);
              window.location.hash = tab === 'overview' ? '' : tab;
            }}
            className={cn(
              'flex shrink-0 items-center gap-1.5 border-b-2 px-4 py-2 text-sm font-medium transition-colors',
              activeTab === tab
                ? 'border-primary text-primary'
                : 'border-transparent text-muted-foreground hover:text-foreground'
            )}
          >
            {TAB_LABELS[tab]}
            {renderTabBadge(tab)}
          </button>
        ))}
      </div>

      {activeTab === 'overview' && error && !hasData && (
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-6 text-center">
          <p className="text-sm text-destructive">{error}</p>
          <button
            type="button"
            onClick={fetchOverview}
            className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
          >
            {t('backupDashboard.tryAgain')} </button>
        </div>
      )}

      {activeTab === 'overview' && !(error && !hasData) && (
        <BackupOverviewContent
          stats={stats}
          recentJobs={recentJobs}
          overdueDevices={overdueDevices}
          storageProviders={storageProviders}
          usageHistory={usageHistory}
          usageHistoryError={usageHistoryError}
          attentionItems={attentionItems}
          overdueUnknown={overdueUnknown}
          attentionUnknown={attentionUnknown}
          showAllJobs={showAllJobs}
          setShowAllJobs={setShowAllJobs}
          error={error}
          overdueTotal={overdueTotal}
          attentionTotal={attentionTotal}
          runAllResult={runAllResult}
          runAllLoading={runAllLoading}
          runAllPreview={runAllPreview}
          runOverdueResult={runOverdueResult}
          runOverdueLoading={runOverdueLoading}
          runAllDialogRef={runAllDialogRef}
          handleRunAllClick={handleRunAllClick}
          handleRunAllConfirm={handleRunAllConfirm}
          handleRunAllCancel={handleRunAllCancel}
          handleRunOverdueClick={handleRunOverdueClick}
          resolveChangeType={resolveChangeType}
          resolveStatIcon={resolveStatIcon}
          resolveJobStatus={resolveJobStatus}
          resolveProviderPercent={resolveProviderPercent}
          fetchOverview={fetchOverview}
          healthOrgId={orgId}
        />
      )}

      {activeTab === 'verification' && <BackupVerificationOverview />}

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
          <BackupProfilesTab />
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
            <HypervDashboard orgId={orgId} />

            <HypervRestorePanel orgId={orgId} />
          </div>
        </Suspense>
      )}

      {activeTab === 'vault' && (
        <Suspense fallback={<TabFallback />}>
          <VaultDashboard />
        </Suspense>
      )}

      {activeTab === 'sla' && (
        <Suspense fallback={<TabFallback />}>
          <SLADashboard />
        </Suspense>
      )}

      {activeTab === ENCRYPTION_TAB && <EncryptionTab />}

      {activeTab === 'recovery-bootstrap' && (
        <Suspense fallback={<TabFallback />}>
          <RecoveryBootstrapTab />
        </Suspense>
      )}
    </div>
  );
}

// The backup APIs are per-organization (they 400 on an org-less request), so
// the gate resolves loading/error/empty/fleet before the data component — with
// all its fetch effects — ever mounts without an org.
export default function BackupDashboard() {
  const { t } = useTranslation('backup');
  const scope = useOrgScope();
  // The org gate renders OrgRequiredState for scope 'all' (OrgRequiredGate.tsx:40),
  // which would hide the very view all-organizations mode exists to show. The
  // fleet view needs no org — and /backup/dashboard and /backup/usage-history
  // both 400 without one — so it is resolved before the gate.
  if (scope.status === 'resolved' && scope.scope === 'all') {
    return (
      <div className="space-y-6">
        <BackupHealthOverview orgId={null} />
        <OrgRequiredState description={t('backupDashboard.tabsNeedOrganization')} />
      </div>
    );
  }
  return (
    <OrgRequiredGate>
      <BackupDashboardInner />
    </OrgRequiredGate>
  );
}
