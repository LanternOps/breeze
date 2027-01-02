import { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { formatNumber } from '@/lib/i18n/format';
import { navigateTo } from '@/lib/navigation';
import { loginPathWithNext } from '../../lib/authScope';
import { ActionError, runAction } from '../../lib/runAction';
import { useRecordFetch } from '@/hooks/useRecordOrg';
import { showToast } from '../shared/Toast';
import { phaseWithWait } from './backupJobProgress';
import { formatBytes, formatSeedFiles } from './backupDashboardHelpers';
import '../../lib/i18n';

export type SeedSeries = {
  laterSeries?: boolean;
  restorePointAt?: string | null;
  pendingSince?: string | null;
  id: string;
  deviceId: string;
  backupMode: string | null;
  phaseFiles?: number | null;
  jobPhase?: string | null;
  writerWaitUntil?: string | null;
  bytesRecalculating?: boolean;
  writerPhase?: 'waiting_for_previous_writer';
  phase: 'inventorying' | 'seeding' | 'reconciling';
  hold: 'paused' | 'stalled' | 'unsupported_destination' | 'waiting_for_window' | 'helper_downgraded' | null;
  holdReason: string | null;
  inventoryComplete: boolean;
  bytesInventoried: number | null;
  bytesCovered: number | null;
  filesInventoried: number | null;
  filesCoveredOnly?: number | null;
  filesCovered: number | null;
  lastAdvanceAt: string | null;
  nextEligibleAt: string | null;
  restartedFromBytes: number | null;
  liveRoots: number | null;
  outstandingFiles: number | null;
};

type Props = {
  series: SeedSeries;
  timezone?: string | null;
  canExecute: boolean;
  onRefresh: () => Promise<void>;
};

const buttonClass = 'rounded-md border bg-background px-3 py-1.5 text-xs font-medium hover:bg-muted disabled:opacity-60';
const unauthorized = () => void navigateTo(loginPathWithNext(), { replace: true });

type FileListResult = {
  data: { path: string; reason: 'unreadable' | 'too_large_for_session' | 'set_aside_after_crashes' }[];
  truncated: boolean;
};

function OutstandingFiles({ series }: Pick<Props, 'series'>) {
  const fetchWithAuth = useRecordFetch();
  const { t } = useTranslation('backup');
  const panel = useId();
  const [open, setOpen] = useState(false);
  const [result, setResult] = useState<FileListResult | 'error' | 'segmented' | 'limited' | null>(null);

  const none = series.outstandingFiles === 0;
  const files = !none && result && typeof result === 'object' ? result.data : [];

  // Opening this list reads a rate-limited manifest. Never repeat it on a status poll.
  useEffect(() => {
    if (!open || none) return;
    const controller = new AbortController();
    const { signal } = controller;
    async function load() {
      try {
        const response = await fetchWithAuth(`/backup/seed-series/${series.id}/outstanding`, { signal });
        if (signal.aborted) return;
        if (response.status === 401) return unauthorized();
        if (!response.ok) {
          setResult(response.status === 422 ? 'segmented' : response.status === 429 ? 'limited' : 'error');
          return;
        }
        const body = await response.json();
        if (!signal.aborted) setResult(Array.isArray(body?.data) ? body : 'error');
      } catch {
        if (!signal.aborted) setResult('error');
      }
    }
    void load();
    return () => controller.abort();
  }, [open, none, series.id]);

  function status() {
    if (none) return <p data-testid="seed-empty">{t('seedSeries.empty')}</p>;
    if (!result) return <p data-testid="seed-loading">{t('seedSeries.loading')}</p>;
    if (typeof result === 'string') {
      return <p data-testid={`seed-${result}`} className="text-warning-ink">{t(/* i18n-dynamic */ `seedSeries.${result}`)}</p>;
    }
    if (result.truncated || (!files.length && series.outstandingFiles)) {
      return <p data-testid="seed-truncated">{files.length === 100 ? t('seedSeries.truncated') : t('seedSeries.incomplete')}</p>;
    }
    if (!files.length) return <p data-testid="seed-empty">{t('seedSeries.empty')}</p>;
    return <p data-testid="seed-loaded" className="sr-only">{t('seedSeries.loaded')}</p>;
  }

  return (
    <div>
      <button type="button" className={buttonClass} data-print="keep" data-testid="seed-outstanding"
        aria-controls={panel} aria-expanded={open} onClick={() => { setResult(null); setOpen(!open); }}>
        {t('seedSeries.outstanding')}{series.outstandingFiles != null && ` (${formatNumber(series.outstandingFiles)})`}
      </button>
      <div id={panel} hidden={!open} className="mt-2 space-y-1">
        <div aria-live="polite">{open && status()}</div>
        {open && files.length > 0 && (
          <ul data-testid="seed-file-list" className="divide-y">
            {files.map(({ path, reason }, index) => (
              <li key={index} data-testid="seed-file" className="flex flex-wrap justify-between gap-2 py-1">
                <bdi className="break-all">{path}</bdi>
                <span className="text-muted-foreground">{t(/* i18n-dynamic */ `seedSeries.${reason}`)}</span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

export function SeedSeriesRow({ series, timezone, canExecute, onRefresh }: Props) {
  const fetchWithAuth = useRecordFetch();
  const { t } = useTranslation('backup');
  const [busy, setBusy] = useState(false);
  const { hold, holdReason, bytesInventoried, bytesCovered, lastAdvanceAt, nextEligibleAt } = series;
  const resume = hold === 'paused' || hold === 'stalled' || hold === 'unsupported_destination';
  const action = resume ? 'resume' : 'pause';
  const later = series.laterSeries;
  const time = (iso: string) => formatDateTime(iso, {
    month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
    ...(later ? { year: 'numeric' as const, fallback: '' } : {}),
    ...(timezone ? { timeZone: timezone, timeZoneName: 'short' as const } : {}),
  });
  const restoreTime = series.restorePointAt && time(series.restorePointAt);
  const canSchedule = !later || (!series.pendingSince && (!hold || hold === 'waiting_for_window'));
  const nextRun = canSchedule && nextEligibleAt && Date.parse(nextEligibleAt) > Date.now() ? time(nextEligibleAt) : null;
  const actionLabel = later
    ? resume ? t('parts.resume') : t('parts.pause')
    : t(/* i18n-dynamic */ `seedSeries.${action}`);
  const files = later ? formatNumber(series.filesCoveredOnly ?? series.filesCovered ?? 0) : formatSeedFiles(series);
  const phase = phaseWithWait({
    phaseFiles: series.phaseFiles, phase: series.jobPhase ?? series.writerPhase, writerWaitUntil: series.writerWaitUntil,
  }, t) ?? (!later ? t(/* i18n-dynamic */ `seedSeries.${series.phase}`)
    : series.pendingSince ? t('parts.verifying') : t('parts.waiting'));
  const stallDetail = holdReason === 'not_converging' ? t('parts.noDecrease')
    : holdReason === 'no_promotion_72h' ? t('parts.noProgress') : null;
  const holds = later ? {
    paused: holdReason === 'seeding_disabled' ? t('parts.disabled') : t('parts.paused'),
    stalled: <>{t('parts.stalled')} {stallDetail}</>,
    unsupported_destination: t('parts.unsupported'),
    waiting_for_window: t('parts.window'),
    helper_downgraded: t('parts.helper'),
  } : {
    paused: holdReason === 'seeding_disabled' ? t('seedSeries.disabled') : t('seedSeries.paused'),
    stalled: holdReason === 'not_converging' || holdReason === 'no_promotion_72h'
      ? t(/* i18n-dynamic */ `seedSeries.${holdReason}`) : t('seedSeries.stalled'),
    unsupported_destination: t('seedSeries.unsupported'),
    waiting_for_window: t('seedSeries.waiting'),
    helper_downgraded: t('seedJobs.helper_downgraded'),
  };

  async function changeHold() {
    setBusy(true);
    try {
      const result = await runAction<{ warning?: string }>({
        request: () => fetchWithAuth(`/backup/seed-series/${series.id}/${action}`, { method: 'POST' }),
        onUnauthorized: unauthorized,
        errorFallback: later ? t('parts.failed') : t('seedSeries.failed'),
        friendly: code => {
          // requireMfa requires an authenticated session, not a recovery grant.
          if (code === 'MFA_REQUIRED') return later ? t('parts.mfa') : t('seedSeries.mfa');
          if (code === 'Series cannot be changed in its current state') return later ? t('parts.conflict') : t('seedSeries.conflict');
        },
      });
      if (result?.warning) showToast({ type: 'warning', message: later ? t('parts.warning') : t('seedSeries.warning') });
      else showToast({ type: 'success', message: later
        ? resume ? t('parts.resumed') : t('parts.paused')
        : resume ? t('seedSeries.resumed') : t('seedSeries.paused') });
      await onRefresh();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: later ? t('parts.failed') : t('seedSeries.failed') });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section data-testid="seed-series" className="space-y-2 rounded-lg border bg-card p-4 text-sm shadow-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">
          {later ? t('parts.title') : t('seedSeries.title')} · <span data-testid="seed-mode">{t(/* i18n-dynamic */ `deviceBackupTab.activeJobs.mode.${series.backupMode ?? 'file'}`)}</span>
          {(!later || !hold) && <>{' · '}<span data-testid="seed-phase">{phase}</span></>}
        </h3>
        {canExecute && holdReason !== 'seeding_disabled' && (
          <button type="button" data-testid={`seed-${action}`} className={buttonClass}
            disabled={busy} aria-busy={busy} onClick={changeHold}>{actionLabel}</button>
        )}
      </div>
      {later && series.restorePointAt !== null && <p data-testid="parts-restore" aria-live="polite">
        {restoreTime ? t('parts.restoreAt', {time: restoreTime}) : t('parts.restore')}
      </p>}
      {hold && <p role="status" data-testid="seed-hold" className={hold === 'stalled' ? 'text-destructive-ink' : 'text-muted-foreground'}>{holds[hold]}</p>}
      <div className="flex flex-wrap gap-x-4 gap-y-1 tabular-nums" aria-live="polite">
        {(!later || bytesCovered != null) && <span data-testid="seed-coverage">
          {series.bytesRecalculating
            ? t('seedSeries.recalculating', { size: formatBytes(bytesCovered) })
            : later
            ? t('parts.saved', { size: formatBytes(bytesCovered) })
            : series.inventoryComplete && bytesInventoried != null && bytesInventoried > 0
            ? t('seedSeries.coverage', {
              percent: Math.min(100, Math.floor((bytesCovered ?? 0) * 100 / bytesInventoried)),
              total: formatBytes(bytesInventoried),
            })
            : t('seedSeries.bytes', { size: formatBytes(bytesCovered) })}
        </span>}
        {(!later || series.filesCoveredOnly != null || series.filesCovered != null) &&
          <span data-testid="seed-files">{t('seedSeries.files', { files })}</span>}
        {lastAdvanceAt && <span data-testid="seed-last">{later ? t('parts.last', {time: time(lastAdvanceAt)}) : t('seedSeries.last', { time: time(lastAdvanceAt) })}</span>}
        {nextRun && <span data-testid="seed-next">{t('seedSeries.next', { time: nextRun })}</span>}
      </div>
      {!!series.liveRoots && <p data-testid="seed-live" className="text-warning-ink">{t('seedSeries.live')}</p>}
      {!later && series.restartedFromBytes != null && <p data-testid="seed-restarted">{t('seedSeries.restarted', { size: formatBytes(series.restartedFromBytes) })}</p>}
      {/* Before the first checkpoint nothing can tell which files are left out. */}
      {!later && lastAdvanceAt && <OutstandingFiles key={lastAdvanceAt} series={series} />}
    </section>
  );
}
