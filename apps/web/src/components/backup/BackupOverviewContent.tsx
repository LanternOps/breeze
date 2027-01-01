import { BackupErrorDetail } from './BackupErrorDetail';
import { phaseWithWait, translateSeedLog } from './backupJobProgress';
import { useRef, useState } from 'react';
import {
  AlertTriangle,
  Clock,
  Database,
  Loader2,
  PlayCircle,
  TrendingUp
} from 'lucide-react';
import { cn, widthPercentClass } from '@/lib/utils';
import { writeHashKeys } from '@/lib/hashParams';
import { scrollWithinNearest } from '@/lib/scrollWithin';
import { formatNumber } from '@/lib/i18n/format';
import { formatDate } from '@/lib/dateTimeFormat';
import BackupHealthOverview from './BackupHealthOverview';
import { healthListHash, UNSUCCESSFUL_FILTERS } from './backupHealthAddress';
import { Dialog } from '../shared/Dialog';
import { ENTITY_LINK_CLASS, EntityLink } from '../shared/EntityLink';
import HashLink from '../shared/HashLink';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import BackupJobList from './BackupJobList';
import { OverdueDeviceRow } from './OverdueDeviceRow';
import { OverdueDevicesDialog } from './OverdueDevicesDialog';
import type { OverdueRun } from './useOverdueRun';
import { ErrorState } from '../shared/states/ErrorState';
import { TabIntro } from '../shared/TabIntro';
import BackupRunResult, { type BackupRunOutcome, groupDevices, NotStartedList, type RunAllPreview } from './BackupRunResult';
import {
  type AttentionItem,
  type BackupJob,
  type BackupStat,
  type OverdueDevice,
  type StatChangeType,
  type StatusConfigKey,
  type StorageProvider,
  type UsageHistoryPoint,
  attentionIconMap,
  buildLinePath,
  formatBytes,
  formatTime,
  localizeIsoTimestamps,
  resolveJobConfig,
  resolveJobDevice,
  resolveJobDuration,
  laterPartLabel,
  resolveJobSize,
  resolveJobStarted,
  resolveProviderColor,
  resolveProviderStroke,
  statIconMap,
  statusConfig
} from './backupDashboardHelpers';
import { splitReparseSkipNotice, stripInlineIndexDropNote } from '@breeze/shared';
import BackupFailureCategoryBadge, { BackupFailureCategoryHint } from './BackupFailureCategoryBadge';
import { formatSkipReason, INTERRUPTED_STATUS_CLASS, isInterruptedBackup, isSkippedBackupMessage, stripInternalTagPrefix } from './backupErrorText';
import { usePermissions } from '@/lib/permissions';
import { mayReadTab } from './backupTabAccess';
import { DeviceNameLink } from './DeviceNameLink';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { claimSamePageHashClick } from '@/lib/samePageHashClick';
import '../../lib/i18n';

function UsageHistoryChart({ points }: { points: UsageHistoryPoint[] }) {
  const { t } = useTranslation('backup');
  const providers = Array.from(
    new Set(points.flatMap((point) => point.providers.map((provider) => provider.provider)))
  );

  if (providers.length === 0 || points.length === 0) {
    return (
      <div className="rounded-md border border-dashed bg-muted/30 p-3 text-xs text-muted-foreground">
        {t('backupOverviewContent.noProviderTimelineAvailableYet')} </div>
    );
  }

  const normalized = points.map((point) => {
    const byProvider = new Map(point.providers.map((provider) => [provider.provider, provider.bytes]));
    const totalBytes = typeof point.totalBytes === 'number'
      ? point.totalBytes
      : providers.reduce((sum, providerName) => sum + (byProvider.get(providerName) ?? 0), 0);

    return {
      timestamp: point.timestamp,
      totalBytes,
      byProvider
    };
  });

  const maxValue = Math.max(
    1,
    ...normalized.flatMap((point) => [
      point.totalBytes,
      ...providers.map((provider) => point.byProvider.get(provider) ?? 0)
    ])
  );

  const first = normalized[0];
  const last = normalized[normalized.length - 1];

  return (
    <div className="space-y-3">
      <div className="h-28 rounded-md border bg-muted/20 p-2">
        <svg
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          className="h-full w-full"
          role="img"
          aria-label={t('backupOverviewContent.storageUsageTrendByProviderOverTime')}
        >
          <title>{t('backupOverviewContent.providerUsageHistoryChart')}</title>
          <polyline
            fill="none"
            stroke="hsl(var(--muted-foreground))"
            strokeWidth="2"
            strokeDasharray="4 3"
            points={buildLinePath(normalized.map((point) => point.totalBytes), maxValue)}
          />
          {providers.map((provider) => (
            <polyline
              key={provider}
              fill="none"
              stroke={resolveProviderStroke(provider)}
              strokeWidth="3"
              points={buildLinePath(normalized.map((point) => point.byProvider.get(provider) ?? 0), maxValue)}
            />
          ))}
        </svg>
      </div>
      <div className="grid gap-2 text-xs">
        <div className="flex flex-wrap gap-2">
          {providers.map((provider) => (
            <span
              key={provider}
              className="inline-flex items-center gap-1 rounded-full border bg-background px-2 py-0.5 text-muted-foreground"
            >
              <span className={cn('h-2 w-2 rounded-full', resolveProviderColor(provider))} />
              {provider}
            </span>
          ))}
          <span className="inline-flex items-center gap-1 rounded-full border bg-background px-2 py-0.5 text-muted-foreground">
            <span className="h-2 w-2 rounded-full bg-muted-foreground" />
            {t('backupOverviewContent.total')} </span>
        </div>
        <div className="flex items-center justify-between text-muted-foreground">
          <span>{formatDate(first.timestamp, { year: 'numeric', month: 'short', day: 'numeric' })}</span>
          <span className="font-medium text-foreground">{formatBytes(last.totalBytes)}</span>
          <span>{formatDate(last.timestamp, { year: 'numeric', month: 'short', day: 'numeric' })}</span>
        </div>
      </div>
    </div>
  );
}

const STAT_IDS: readonly string[] = ['total_backups', 'snapshots', 'success_rate', 'devices_covered', 'storage_used'];

function NothingBackedUp({ firstUnfinished }: { firstUnfinished: boolean }) {
  const { t } = useTranslation('backup');
  const { permissions, can } = usePermissions();
  const maySetUp = !permissions || can('backup', 'write');
  return (
    <div data-testid="backup-nothing-yet" className="rounded-md border border-dashed p-4 text-sm text-muted-foreground md:col-span-2">
      <p>{firstUnfinished ? t('backupOverviewContent.firstBackupUnfinished') : t('backupOverviewContent.nothingBackedUpYet')}</p>
      {maySetUp && !firstUnfinished && (
        <a
          href="/backup#profiles"
          onClick={(event) => claimSamePageHashClick(event, '/backup#profiles')}
          className="mt-1 inline-block font-medium text-primary hover:underline"
        >
          {t('backupOverviewContent.setUpBackup')}
        </a>
      )}
    </div>
  );
}

export type BackupOverviewContentProps = {
  stats: BackupStat[];
  recentJobs: BackupJob[];
  overdueDevices: OverdueDevice[];
  storageProviders: StorageProvider[];
  usageHistory: UsageHistoryPoint[];
  usageHistoryError?: string;
  attentionItems: AttentionItem[];
  /** The list could not be worked out, so an empty one says nothing. */
  overdueUnknown: boolean;
  attentionUnknown: boolean;
  /** Known to have no complete restore point, so an empty list is no all-clear; `firstUnfinished`: there is a part of a first backup. */
  nothingBackedUp: 'nothing' | 'firstUnfinished' | null;
  showAllJobs: boolean;
  setShowAllJobs: (value: boolean) => void;
  /** Called with the card of the full list once that list was read and has its height. */
  onJobsFirstRead: (card: HTMLElement) => void;
  error?: string;
  runAllResult?: BackupRunOutcome;
  runAllLoading: boolean;
  runAllPreview: RunAllPreview | null;
  overdueRun: OverdueRun;
  handleRunAllClick: () => void;
  handleRunAllConfirm: () => void;
  handleRunAllCancel: () => void;
  overdueTotal: number;
  attentionTotal: { count: number; atLeast: boolean };
  resolveChangeType: (stat: BackupStat) => StatChangeType;
  resolveStatIcon: (stat: BackupStat) => typeof Database;
  resolveJobStatus: (status?: string) => string;
  resolveProviderPercent: (provider: StorageProvider) => number;
  fetchOverview: () => void;
  /** Org for the unified health view, or null in all-organizations mode. */
  healthOrgId: string | null;
  /** Goes up with each read of the overview: the lists that read for themselves then read again too. */
  readAgain: number;
};

/** A failing device in the language of the person; null for another item and for an older API. */
function backupFailingText(item: AttentionItem, t: TFunction<'backup'>): { title: string; description: string } | null {
  if (item.kind !== 'backup_failing' || !item.problem || !item.at) return null;
  const count = item.failures ?? 1;
  const problem = {
    failed: () => t('deviceBackupTab.lastBackupFailed'),
    partial: () => t('backupOverviewContent.failing.partial'),
    file_errors: () => t('backupOverviewContent.failing.fileErrors'),
    failures: () => t('backupOverviewContent.failing.failures', { count }),
    unsuccessful: () => t('backupOverviewContent.failing.unsuccessful', { count }),
  }[item.problem]?.();
  if (!problem) return null;
  const date = formatTime(item.at);
  const when = item.problem === 'file_errors'
    ? t('backupOverviewContent.failing.completedAt', { date })
    : t('backupOverviewContent.failing.lastUnsuccessful', { date });
  return { title: `${item.deviceName}: ${problem}`, description: [item.reason, when].filter(Boolean).join(' · ') };
}

/** The title of an entry; the name of its device, with which the title begins, opens the device. */
function AttentionTitle({ item, children }: { item: AttentionItem; children: string }) {
  const { deviceId, deviceName } = item;
  const named = Boolean(deviceId && deviceName) && children.startsWith(`${deviceName}: `);
  return (
    <span data-attention-title className="min-w-0 break-words">
      {named && <DeviceNameLink id={deviceId!} name={deviceName!} />}
      {named ? children.slice(deviceName!.length) : children}
    </span>
  );
}

/** The name of a job, which opens it over the full list. The filters that the address holds for the health list stay. */
function RecentJobLink({ job }: { job: BackupJob }) {
  const { t } = useTranslation('backup');
  const config = resolveJobConfig(job);
  const name = config === '--' ? t('backupJobList.viewDetails') : config;
  return (
    <p className="text-xs">
      <HashLink
        hash={`overview&job=${encodeURIComponent(job.id)}`}
        onClick={(event) => claimSamePageHashClick(event, writeHashKeys(window.location.hash || '#overview', { job: [job.id] }, ['overview']))}
        aria-label={t('backupOverviewContent.openRecentJob', { name, device: resolveJobDevice(job) })}
        data-testid="backup-recent-job-link"
        className={cn(ENTITY_LINK_CLASS, 'text-muted-foreground')}
      >
        <span className="min-w-0 break-words">{name}</span>
      </HashLink>
    </p>
  );
}

export default function BackupOverviewContent(props: BackupOverviewContentProps) {
  const { t } = useTranslation('backup');
  const {
    stats, recentJobs, overdueDevices, storageProviders, usageHistory,
    usageHistoryError, attentionItems, overdueUnknown, attentionUnknown, nothingBackedUp, showAllJobs, setShowAllJobs, onJobsFirstRead, error,
    runAllResult, runAllLoading, runAllPreview, overdueRun,
    handleRunAllClick, handleRunAllConfirm, handleRunAllCancel,
    resolveChangeType, resolveStatIcon, resolveJobStatus, resolveProviderPercent,
    fetchOverview, healthOrgId, readAgain, overdueTotal, attentionTotal
  } = props;
  // POST /backup/jobs/run/:deviceId and /backup/jobs/run-all ask for this one.
  const { permissions, can } = usePermissions();
  const canRun = can('devices', 'execute');
  const maySeeSnapshots = !permissions || mayReadTab('snapshots', can);
  const jobsCard = useRef<HTMLDivElement>(null);
  const healthList = useRef<HTMLDivElement>(null);
  const [showAllOverdue, setShowAllOverdue] = useState(false);
  const { question } = overdueRun;
  const runAllLeftOut = runAllPreview?.leftOut && runAllPreview.leftOut.length > 0 && (
    <div className="mt-3 text-sm text-muted-foreground" data-testid="backup-run-all-left-out">
      <p>{t('backupOverviewContent.run.leftOutHeading')}</p>
      <NotStartedList groups={groupDevices(runAllPreview.leftOut)} />
    </div>
  );
  return (
    <div className="space-y-6">
      <TabIntro actions={canRun && (
        <button
          type="button"
          onClick={handleRunAllClick}
          disabled={runAllLoading}
          className="inline-flex items-center gap-2 rounded-md border bg-card px-4 py-2 text-sm font-medium shadow-xs hover:bg-accent disabled:opacity-50"
        >
          {runAllLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : <PlayCircle className="h-4 w-4" />}
          {t('backupOverviewContent.runAllBackups')}
        </button>
      )}>
        {t('backupOverviewContent.monitorProtectionCoverageStorageTrendsAndRecentActivity')}
      </TabIntro>

      {runAllResult && <BackupRunResult outcome={runAllResult} testId="backup-run-all-result" />}

      {overdueRun.progress && (
        <div
          data-testid="backup-run-overdue-progress"
          className="flex flex-wrap items-center justify-between gap-3 rounded-md border bg-muted/40 px-3 py-2 text-sm"
        >
          <span className="inline-flex items-center gap-2">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            {t('backupOverviewContent.run.progress', {
              done: formatNumber(overdueRun.progress.done), total: formatNumber(overdueRun.progress.total),
            })}{' '}
            {t('backupOverviewContent.run.keepOpen')}
          </span>
          <button
            type="button"
            data-testid="backup-run-overdue-stop"
            onClick={overdueRun.stop}
            disabled={overdueRun.progress.stopping}
            className="h-9 rounded-md border bg-background px-4 text-sm font-medium hover:bg-muted disabled:opacity-50"
          >
            {overdueRun.progress.stopping ? t('backupOverviewContent.run.stopping') : t('backupOverviewContent.run.stop')}
          </button>
        </div>
      )}
      {overdueRun.result && <BackupRunResult outcome={overdueRun.result} testId="backup-run-overdue-result" />}
      {overdueRun.unread && (
        <ErrorState
          testId="backup-run-overdue-unread"
          title={t('backupOverviewContent.runOverdueUnread')}
          onRetry={overdueRun.press}
        />
      )}

      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive-ink">
          {error}
        </div>
      )}

      <div ref={healthList}>
        <BackupHealthOverview orgId={healthOrgId} readAgain={readAgain} />
      </div>

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {stats.length === 0 ? (
          <div className="rounded-lg border border-dashed p-6 text-sm text-muted-foreground lg:col-span-4">
            {t('backupOverviewContent.noBackupMetricsYetConfigureABackupPolicy')} </div>
        ) : (
          stats.map((stat, index) => {
            const StatIcon = resolveStatIcon(stat);
            const changeType = resolveChangeType(stat);
            return (
              <div
                key={`${stat.id ?? stat.name ?? 'stat'}-${index}`}
                data-testid={`backup-stat-${stat.id ?? index}`}
                className="rounded-lg border bg-card px-5 py-4"
              >
                <div className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
                  <StatIcon className="h-4 w-4" />
                  {STAT_IDS.includes(stat.id ?? '') ? t(/* i18n-dynamic */ `stats.${stat.id}`) : stat.name}
                </div>
                <div className="mt-2 flex items-baseline gap-2">
                  {/* The tiles whose number a list shows row by row: every job, every snapshot. */}
                  {stat.value != null && (stat.id === 'total_backups' || (stat.id === 'snapshots' && maySeeSnapshots)) ? (
                    <HashLink
                      hash={stat.id === 'snapshots' ? 'snapshots' : 'overview&page=1'}
                      aria-label={stat.id === 'snapshots'
                        ? t('backupOverviewContent.openSnapshots', { count: Number(stat.value) })
                        : t('backupOverviewContent.openAllJobs', { count: Number(stat.value) })}
                      className="text-2xl font-semibold text-foreground underline decoration-border underline-offset-4 hover:decoration-current"
                    >
                      {stat.value}
                    </HashLink>
                  ) : (
                    <span className="text-2xl font-semibold text-foreground">
                      {stat.value ?? '--'}
                    </span>
                  )}
                  <span
                    className={cn(
                      'text-xs font-medium',
                      changeType === 'positive' && 'text-success-ink',
                      changeType === 'negative' && 'text-destructive',
                      changeType === 'neutral' && 'text-muted-foreground'
                    )}
                  >
                    {stat.change ?? ''}
                  </span>
                </div>
              </div>
            );
          })
        )}
      </div>

      <div className="grid gap-6 lg:grid-cols-3">
        {/* The full list has eight columns and takes the whole row. */}
        <div
          ref={jobsCard}
          data-testid="backup-jobs-card"
          className={cn('min-w-0 rounded-lg border bg-card p-5 shadow-xs', showAllJobs ? 'lg:col-span-3' : 'lg:col-span-2')}
        >
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-base font-semibold text-foreground">{t('backupOverviewContent.recentJobs')}</h3>
              <p className="text-sm text-muted-foreground">{t('backupOverviewContent.latestBackupActivityAcrossSites')}</p>
            </div>
            <button
              onClick={() => setShowAllJobs(!showAllJobs)}
              className="text-sm font-medium text-primary hover:text-primary/80"
            >
              {showAllJobs ? t('backupOverviewContent.showRecent') : t('backupOverviewContent.viewAll')}
            </button>
          </div>
          {showAllJobs ? (
            <div className="mt-4">
              <BackupJobList
                readAgain={readAgain}
                onFirstRead={() => { if (jobsCard.current) onJobsFirstRead(jobsCard.current); }}
              />
            </div>
          ) : (
          <div className="mt-4 space-y-3">
            {recentJobs.length === 0 ? (
              <div className="rounded-md border border-dashed p-4 text-sm text-muted-foreground">
                {t('backupOverviewContent.noRecentActivityJobsWillAppearHereOnce')} </div>
            ) : (
              recentJobs.map((job) => {
                const normalizedStatus = resolveJobStatus(job.status);
                // Fall back rather than index blindly: an unmapped key from
                // resolveJobStatus would otherwise throw on `.icon` and blank
                // the whole overview.
                const mapped = statusConfig[normalizedStatus as StatusConfigKey];
                if (!mapped) {
                  // Survivable, but not silent: an unmapped key means
                  // resolveJobStatus and statusConfig have drifted apart, and
                  // the row would otherwise render as an anonymous "Warning".
                  console.warn(`[BackupOverview] Unmapped backup job status "${normalizedStatus}" — rendering as Warning`);
                }
                const phase = normalizedStatus === 'running' ? phaseWithWait(job, t) : null;
                const partLabel = job.status === 'checkpointed' ? laterPartLabel(job, t) : null;
                const known = mapped ?? statusConfig.warning;
                const interrupted = isInterruptedBackup(job);
                const status = partLabel
                  ? { icon: Database, label: partLabel, className: 'bg-muted text-muted-foreground' }
                  : interrupted
                    ? { ...known, label: t('backupJobList.interrupted'), className: INTERRUPTED_STATUS_CLASS }
                    : { ...known, label: t(/* i18n-dynamic */ known.labelKey) };
                const StatusIcon = status.icon;
                const rawLog = job.errorLog ? stripInternalTagPrefix(job.errorLog) : job.warning;
                const skipped = isSkippedBackupMessage(job.status, rawLog);
                const diagnostic = skipped && rawLog
                  ? formatSkipReason(rawLog, formatTime)
                  : translateSeedLog(rawLog, t, job.autoRefusal);
                const jobDiagnostic = splitReparseSkipNotice(stripInlineIndexDropNote(diagnostic).warning).diagnostic;
                return (
                  <div
                    key={job.id}
                    className="rounded-md border px-4 py-3"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div className="flex min-w-0 items-center gap-3">
                        <span
                          className={cn('flex h-9 w-9 shrink-0 items-center justify-center rounded-full', status.className)}
                        >
                          <StatusIcon className="h-4 w-4" />
                        </span>
                        <div className="min-w-0">
                          <p className="text-sm font-semibold text-foreground">{job.deviceId ? <EntityLink kind="device" id={job.deviceId} name={resolveJobDevice(job)} /> : resolveJobDevice(job)}</p>
                          <RecentJobLink job={job} />
                          {phase && <p className="text-xs text-muted-foreground">{phase}</p>}
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-4 text-xs text-muted-foreground">
                        <span className="inline-flex items-center gap-1">
                          <Clock className="h-3.5 w-3.5" /> {resolveJobStarted(job)}
                        </span>
                        <span>{t('backupOverviewContent.duration')} {resolveJobDuration(job)}</span>
                        <span>{t('backupOverviewContent.size')} {resolveJobSize(job)}</span>
                        <span className="text-foreground">{status.label}</span>
                      </div>
                    </div>
                    {/* #9543: skipped reparse points are informational and
                        stay on the job's details, not in this red error line. */}
                    {jobDiagnostic ? (
                      <div data-testid="backup-recent-job-reason" className={cn('mt-3 flex items-start gap-2 rounded-md border px-3 py-2 text-xs',
                        job.status === 'cancelled' || interrupted
                          ? 'text-muted-foreground'
                          : job.warning || job.status === 'completed'
                          ? 'border-warning/20 bg-warning/5 text-warning-ink'
                          : 'border-destructive/20 bg-destructive/5 text-destructive-ink'
                      )}>
                        <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <BackupFailureCategoryBadge category={job.failureCategory} cause={job.failureCause} skipped={skipped} />
                        <span className="line-clamp-2">{jobDiagnostic}</span>
                      </div>
                    ) : null}
                    <BackupErrorDetail detail={job.errorDetail} />
                  </div>
                );
              })
            )}
          </div>
          )}
        </div>

        <div className={cn('rounded-lg border bg-card p-5 shadow-xs', showAllJobs && 'lg:col-span-3')}>
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-base font-semibold text-foreground">{t('backupOverviewContent.storageByProvider')}</h3>
              <p className="text-sm text-muted-foreground">{t('backupOverviewContent.currentUsageAndCapacity')}</p>
            </div>
            <TrendingUp className="h-5 w-5 text-muted-foreground" />
          </div>
          <div className="mt-4 space-y-4">
            {storageProviders.length === 0 ? (
              <div className="rounded-md border border-dashed p-4 text-sm text-muted-foreground">
                {t('backupOverviewContent.noStorageProvidersConfiguredYetAddABackup')} </div>
            ) : (
              storageProviders.map((provider) => {
                const percent = resolveProviderPercent(provider);
                const color = resolveProviderColor(provider.name);
                const used = typeof provider.usedBytes === 'number'
                  ? formatBytes(provider.usedBytes)
                  : provider.used ?? '--';
                // Only a provider with a known capacity gets a "used / total"
                // bar; a usage-only row (#2562) would otherwise render an
                // empty bar that reads as "nothing stored".
                const hasCapacity = provider.total != null || typeof provider.percent === 'number';
                const key = provider.id ?? provider.name;
                return (
                  <div key={key} className="space-y-2">
                    <div className="flex items-center justify-between text-sm">
                      <span className="font-medium text-foreground">{provider.name}</span>
                      <span className="text-xs text-muted-foreground">
                        <span data-testid={`storage-provider-used-${key}`}>{used}</span>
                        {hasCapacity ? ` / ${provider.total ?? '--'}` : null}
                      </span>
                    </div>
                    {hasCapacity ? (
                      <div className="h-2 w-full rounded-full bg-muted">
                        <div className={cn('h-2 rounded-full', color, widthPercentClass(percent))} />
                      </div>
                    ) : null}
                  </div>
                );
              })
            )}
            {usageHistoryError ? (
              <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-xs text-destructive-ink">
                {usageHistoryError}
              </div>
            ) : usageHistory.length === 0 ? (
              <div className="rounded-md border border-dashed p-3 text-xs text-muted-foreground">
                {t('backupOverviewContent.usageHistoryWillAppearAfterTheFirstFew')} </div>
            ) : (
              <UsageHistoryChart points={usageHistory} />
            )}
          </div>
        </div>
      </div>

      <div className="grid gap-6 lg:grid-cols-3">
        <div className="rounded-lg border bg-card p-5 shadow-xs">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-base font-semibold text-foreground">{t('backupOverviewContent.devicesNeedingBackup')}</h3>
              <p className="text-sm text-muted-foreground">{t('backupOverviewContent.overdueBasedOnSchedule')}</p>
              {overdueTotal > overdueDevices.length && (
                <p data-testid="backup-overdue-shown" className="mt-1 text-sm font-medium text-foreground">
                  {t('backupOverviewContent.overdueShown', { shown: overdueDevices.length, total: overdueTotal })}{' '}
                  <button
                    type="button"
                    data-testid="backup-overdue-all"
                    onClick={() => setShowAllOverdue(true)}
                    className="font-medium text-primary hover:underline"
                  >
                    {t('backupOverviewContent.overdueSeeAll')}
                  </button>
                </p>
              )}
            </div>
            <AlertTriangle className="h-5 w-5 text-warning" />
          </div>
          <div className="mt-4 space-y-3">
            {overdueUnknown && (
              <ErrorState
                testId="backup-overdue-unknown"
                title={t('backupOverviewContent.overdueUnknown')}
                onRetry={fetchOverview}
              />
            )}
            {overdueDevices.length === 0 ? overdueUnknown ? null : nothingBackedUp ? <NothingBackedUp firstUnfinished={nothingBackedUp === 'firstUnfinished'} /> : (
              <div className="rounded-md border border-dashed p-4 text-sm text-muted-foreground">
                {t('backupOverviewContent.allDevicesAreOnScheduleNothingOverdue')} </div>
            ) : (
              overdueDevices.map((device) => <OverdueDeviceRow key={device.id ?? device.name} device={device} />)
            )}
          </div>
          {canRun && <button
            type="button"
            data-testid="backup-run-overdue"
            onClick={overdueRun.press}
            disabled={overdueRun.busy || overdueDevices.length === 0}
            className="mt-4 inline-flex w-full items-center justify-center gap-2 rounded-md border bg-card px-4 py-2 text-sm font-medium hover:bg-accent disabled:opacity-50"
          >
            {overdueRun.busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <PlayCircle className="h-4 w-4" />}
            {t('backupOverviewContent.runOverdueBackups')} </button>}
        </div>

        <div className="rounded-lg border bg-card p-5 shadow-xs lg:col-span-2">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-base font-semibold text-foreground">{t('backupOverviewContent.attentionNeeded')}</h3>
              <p className="text-sm text-muted-foreground">
                {t('backupOverviewContent.alertsForBackupPerformanceAndCoverage')} </p>
              {(attentionTotal.count > attentionItems.length || (attentionTotal.atLeast && attentionItems.length > 0)) && (
                <p data-testid="backup-attention-shown" className="mt-1 text-sm font-medium text-foreground">
                  {attentionTotal.atLeast
                    ? t('backupOverviewContent.attentionShownAtLeast', { shown: attentionItems.length, total: attentionTotal.count })
                    : t('backupOverviewContent.attentionShown', { shown: attentionItems.length, total: attentionTotal.count })}{' '}
                  {/* No list holds exactly these alerts, so the link names what it opens instead. */}
                  <HashLink
                    hash={healthListHash('#overview', UNSUCCESSFUL_FILTERS)}
                    data-testid="backup-attention-all"
                    onClick={(event) => {
                      // Beside what else the address holds.
                      if (!claimSamePageHashClick(event, healthListHash(window.location.hash || '#overview', UNSUCCESSFUL_FILTERS))) return;
                      // As a part of the bars does: to the filters, with the rows right below them.
                      const filters = healthList.current?.querySelector<HTMLElement>('[data-testid="backup-health-filters"]');
                      filters?.focus({ preventScroll: true });
                      if (filters) scrollWithinNearest(filters, { block: 'start' });
                    }}
                    className="font-medium text-primary hover:underline"
                  >
                    {t('backupOverviewContent.attentionSeeStatuses', {
                      unsuccessful: t('backupHealth.status.unsuccessful'), withErrors: t('backupHealth.status.completed_with_errors'),
                    })}
                  </HashLink>
                </p>
              )}
            </div>
          </div>
          {attentionUnknown && (
            <div className="mt-4">
              <ErrorState
                testId={attentionItems.length === 0 ? 'backup-attention-unknown' : 'backup-attention-partial'}
                title={attentionItems.length === 0
                  ? t('backupOverviewContent.attentionUnknown')
                  : t('backupOverviewContent.attentionPartial')}
                onRetry={fetchOverview}
              />
            </div>
          )}
          <div data-testid="backup-attention-list" className="mt-4 grid gap-3 md:grid-cols-2">
            {attentionItems.length === 0 ? attentionUnknown ? null : nothingBackedUp ? <NothingBackedUp firstUnfinished={nothingBackedUp === 'firstUnfinished'} /> : (
              <div className="rounded-md border border-dashed p-4 text-sm text-muted-foreground md:col-span-2">
                {t('backupOverviewContent.noActiveAlertsBackupHealthLooksGood')} </div>
            ) : (
              attentionItems.map((item) => {
                const severity = item.severity ?? 'warning';
                const Icon = attentionIconMap[severity] ?? AlertTriangle;
                return (
                  <div
                    key={item.id ?? item.title}
                    className={cn(
                      'rounded-md border p-4',
                      severity === 'critical' && 'border-destructive/30 bg-destructive/5',
                      severity === 'warning' && 'border-warning/30 bg-warning/5',
                      (severity === 'info' || severity === 'success') && 'bg-muted/20'
                    )}
                  >
                    <div className="flex items-center gap-2 text-sm font-semibold text-foreground">
                      <Icon
                        className={cn(
                          'h-4 w-4',
                          severity === 'critical' && 'text-destructive',
                          severity === 'warning' && 'text-warning-ink',
                          severity === 'info' && 'text-muted-foreground',
                          severity === 'success' && 'text-success-ink'
                        )}
                      />
                      <AttentionTitle item={item}>{item.kind === 'destination_failing'
                        ? t('failureCause.destination.title', {
                            name: item.destinationName ?? item.title,
                            failing: item.failingDevices ?? 0,
                            total: item.totalDevices ?? 0,
                          })
                        : item.kind === 'large_backup_in_parts'
                          ? `${item.deviceName}: ${t('parts.title')}`
                          : backupFailingText(item, t)?.title ?? item.title}</AttentionTitle>
                    </div>
                    {item.kind === 'destination_failing' ? (
                      <>
                        <BackupFailureCategoryHint
                          category={item.failureCategory ?? 'storage'}
                          cause={item.failureCause}
                          hint={item.destinationRefusing ? t('failureCause.destination.refusing') : undefined}
                          className="mt-1"
                        />
                        <a
                          href="/backup#profiles"
                          onClick={(event) => claimSamePageHashClick(event)}
                          data-testid="backup-destination-attention-link"
                          className="mt-1 inline-block text-xs underline"
                        >
                          {t('failureCause.destination.link')}
                        </a>
                      </>
                    ) : item.kind === 'large_backup_in_parts' ? (
                      <p data-testid="backup-parts-attention" className="mt-1 text-xs text-muted-foreground">
                        {item.stalled ? t('parts.stalled') : t('parts.restore')}
                      </p>
                    ) : (
                      item.description && (
                        <p className="mt-1 text-xs text-muted-foreground">
                          {backupFailingText(item, t)?.description ?? localizeIsoTimestamps(item.description)}
                        </p>
                      )
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>

      <ConfirmDialog
        open={question !== null}
        onClose={overdueRun.dismiss}
        onConfirm={overdueRun.confirm}
        variant="warning"
        title={question && question.counts.ready > question.rows.length
          ? t('backupOverviewContent.runOverdueTitleFirst', {
            shown: formatNumber(question.rows.length), total: formatNumber(question.counts.ready),
          })
          : t('backupOverviewContent.runOverdueTitle', { count: question?.rows.length ?? 0 })}
        message={t('backupOverviewContent.runOverdueMessage')}
        confirmLabel={t('backupOverviewContent.runBackups')}
        confirmTestId="backup-run-overdue-confirm"
        dialogTestId="backup-run-overdue-dialog"
      >
        {question?.changed && (
          <p className="text-sm font-medium">{t('backupOverviewContent.runOverdueChanged')}</p>
        )}
        {question && question.counts.offline + question.counts.running > 0 && (
          <p className="text-sm text-muted-foreground">
            {t('backupOverviewContent.runOverdueApart', {
              offline: formatNumber(question.counts.offline), running: formatNumber(question.counts.running),
            })}
          </p>
        )}
        {question && question.counts.blocked > 0 && (
          <p className="text-sm text-muted-foreground">
            {t('backupOverviewContent.runOverdueBlocked', { count: question.counts.blocked })}
          </p>
        )}
      </ConfirmDialog>
      {showAllOverdue && <OverdueDevicesDialog orgId={healthOrgId ?? undefined} onClose={() => setShowAllOverdue(false)} />}

      <Dialog
        open={runAllPreview?.deviceCount === 0}
        onClose={handleRunAllCancel}
        title={t('backupOverviewContent.runAllBackups')}
        className="p-6"
      >
        <h2 className="text-lg font-semibold">{t('backupOverviewContent.runAllBackups')}</h2>
        <p className="mt-2 text-sm text-muted-foreground">
          {t('backupOverviewContent.noEligibleDevicesAreReadyForAManual')} </p>
        {runAllLeftOut}
        <div className="mt-3 space-y-1 text-sm text-muted-foreground">
          {!runAllPreview?.leftOut && (runAllPreview?.alreadyRunning ?? 0) > 0 && (
            <p>{t('backupOverviewContent.alreadyRunningCount', { count: runAllPreview?.alreadyRunning ?? 0 })}</p>
          )}
          {!runAllPreview?.leftOut && (runAllPreview?.offline ?? 0) > 0 && (
            <p>{t('backupOverviewContent.offlineCount', { count: runAllPreview?.offline ?? 0 })}</p>
          )}
        </div>
        <div className="mt-4 flex justify-end">
          <button
            type="button"
            onClick={handleRunAllCancel}
            className="rounded-md border px-4 py-2 text-sm font-medium text-muted-foreground hover:bg-accent"
          >
            {t('backupOverviewContent.close')} </button>
        </div>
      </Dialog>
      <ConfirmDialog
        open={runAllPreview !== null && runAllPreview.deviceCount !== 0}
        onClose={handleRunAllCancel}
        onConfirm={handleRunAllConfirm}
        variant="warning"
        title={t('backupOverviewContent.runAllBackups')}
        message={t('backupOverviewContent.runAllDescription', { count: runAllPreview?.deviceCount ?? 0 })}
        confirmLabel={t('backupOverviewContent.runBackups')}
        confirmTestId="backup-run-all-confirm"
        dialogTestId="backup-run-all-dialog"
      >
        {runAllLeftOut}
        {!runAllPreview?.leftOut && (runAllPreview?.alreadyRunning ?? 0) > 0 && (
          <p className="text-sm text-muted-foreground">
            {t('backupOverviewContent.alreadyRunningSkipped', { count: runAllPreview?.alreadyRunning ?? 0 })}
          </p>
        )}
        {!runAllPreview?.leftOut && (runAllPreview?.offline ?? 0) > 0 && (
          <p className="text-sm text-muted-foreground">
            {t('backupOverviewContent.offlineSkipped', { count: runAllPreview?.offline ?? 0 })}
          </p>
        )}
      </ConfirmDialog>
    </div>
  );
}
