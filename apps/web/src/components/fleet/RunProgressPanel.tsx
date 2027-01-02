import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2, RefreshCw, XCircle } from 'lucide-react';
import { cn, formatRelativeTime } from '@/lib/utils';
import { formatNumber } from '@/lib/i18n/format';
import { getRun, isTerminalRunStatus } from '@/services/fleetFindings';
import type { FleetRemediationRunDetail } from '@/services/fleetFindings';
import {
  RUN_STATUS_CHIP_CLASSES, RUN_STATUS_LABEL_KEYS,
  TARGET_STATUS_CHIP_CLASSES, TARGET_STATUS_LABEL_KEYS, skipReasonLabelKey,
} from './findingLabels';
import { fixWords } from './fixWords';
import { useStableT } from '@/lib/i18n/useStableT';
import { Drawer } from '../shared/Drawer';
import { EntityLink } from '../shared/EntityLink';

/** Poll cadence while the run is `queued` or `running`. Exported so the test
 *  advances the exact interval rather than a magic number that can silently
 *  drift out of sync with the component. */
export const RUN_POLL_INTERVAL_MS = 5000;

/** Agent result summaries are capped at 2000 chars server-side
 *  (REMEDIATION_RESULT_SUMMARY_MAX) — still far too long for a table row, so
 *  bound it again here rather than letting one failure blow out the panel. The
 *  whole text is one click away. */
const SUMMARY_MAX_CHARS = 200;

function truncate(value: string): string {
  return value.length > SUMMARY_MAX_CHARS ? `${value.slice(0, SUMMARY_MAX_CHARS)}…` : value;
}

interface RunProgressPanelProps {
  runId: string;
  onClose: () => void;
  /** Called with each answer: an address names only the run, not its organization. */
  onLoaded?: (run: FleetRemediationRunDetail) => void;
}

/** One remediation run and what became of each device, over the page or the finding it belongs to. */
export default function RunProgressPanel({ runId, onClose, onLoaded }: RunProgressPanelProps) {
  const { t } = useTranslation('common');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const [run, setRun] = useState<FleetRemediationRunDetail | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // Bumped by the retry button to re-arm the effect after a poll failure.
  const [retryToken, setRetryToken] = useState(0);

  const onLoadedRef = useRef(onLoaded);
  onLoadedRef.current = onLoaded;

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    // Self-scheduling setTimeout rather than setInterval: the next poll is
    // only armed once the previous response has landed, so a slow API can't
    // stack overlapping in-flight requests, and the terminal check happens
    // before anything is armed at all.
    const tick = async () => {
      try {
        const data = await getRun(runId);
        if (cancelled) return;
        setRun(data);
        onLoadedRef.current?.(data);
        setError(null);
        if (!isTerminalRunStatus(data.status)) {
          timer = setTimeout(() => { void tick(); }, RUN_POLL_INTERVAL_MS);
        }
      } catch (err) {
        if (cancelled) return;
        // Stop polling and say so, rather than hammering a failing endpoint
        // every 5s or (worse) leaving a stale run on screen as if it were live.
        // The last good snapshot stays rendered UNDER the banner so the
        // operator keeps the context, and Retry re-arms the loop — one blip
        // must not strand a long fleet run behind a dead panel.
        setError(
          err instanceof Error && err.message
            ? err.message
            : stableT('longTail.fleet.RunProgress.errors.loadFailed')
        );
      } finally {
        if (!cancelled) setIsLoading(false);
      }
    };

    setIsLoading(true);
    void tick();

    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [runId, retryToken, stableT]);

  const terminal = run ? isTerminalRunStatus(run.status) : false;

  // The run row's succeeded/failed/skipped columns are a denormalised roll-up
  // that only `pollRunProgress` recomputes; the dispatcher's own
  // `markTargetSkipped`/`markTargetFailed` writes touch the target row alone.
  // Between dispatch and the first poll tick the panel therefore read
  // "0 succeeded, 0 failed, 0 skipped of 4 targeted" directly above four rows
  // already showing Skipped (#3452). The target rows in this same snapshot are
  // the authoritative statuses, so count them instead.
  //
  // Only when the snapshot holds every target: a site-restricted caller gets a
  // `targets` array filtered to their allowed sites (see `getRemediationRun`)
  // while the roll-up still covers the whole run, and counting a subset there
  // would under-report rather than fix anything.
  const counts = (() => {
    if (!run) return null;
    const serverCounts = {
      succeeded: run.succeededCount,
      failed: run.failedCount,
      skipped: run.skippedCount,
    };
    if (run.targets.length !== run.targetCount) return serverCounts;
    return {
      succeeded: run.targets.filter((target) => target.status === 'succeeded').length,
      failed: run.targets.filter((target) => target.status === 'failed').length,
      skipped: run.targets.filter((target) => target.status === 'skipped').length,
    };
  })();

  return (
    <Drawer
      open
      onClose={onClose}
      width="max-w-2xl"
      dataTestId="run-progress"
      title={t('longTail.fleet.RunProgress.heading')}
    >
      {run && (
        <div className="flex flex-wrap items-center gap-2 border-b px-5 py-2 text-xs text-muted-foreground">
          <span
            data-testid="run-progress-status"
            className={cn(
              'rounded-full px-2 py-0.5 font-medium',
              RUN_STATUS_CHIP_CLASSES[run.status] ?? 'bg-muted text-muted-foreground'
            )}
          >
            {t(/* i18n-dynamic */ RUN_STATUS_LABEL_KEYS[run.status])}
          </span>
          <span>{fixWords(t, run)}</span>
          <span>{formatRelativeTime(new Date(run.startedAt ?? run.createdAt))}</span>
        </div>
      )}

      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
        {isLoading && !run && (
          <div className="flex items-center justify-center p-10" data-testid="run-progress-loading">
            <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
          </div>
        )}

        {error && (
          <div
            className="mb-4 rounded-lg border border-destructive/40 bg-destructive/10 p-4"
            data-testid="run-progress-error"
          >
            <div className="flex flex-wrap items-center gap-2 text-destructive">
              <XCircle className="h-4 w-4 shrink-0" />
              <span className="text-sm font-medium">{error}</span>
              <button
                type="button"
                data-testid="run-progress-retry"
                onClick={() => setRetryToken((v) => v + 1)}
                className="ml-auto flex items-center gap-1 rounded-md border border-destructive/40 px-2 py-1 text-xs transition-colors hover:bg-destructive/10"
              >
                <RefreshCw className="h-3 w-3" />
                {t('actions.retry')}
              </button>
            </div>
          </div>
        )}

        {run && counts && (
          <div className="space-y-4">
            <p data-testid="run-progress-summary" className="text-sm text-muted-foreground">
              {t('longTail.fleet.RunProgress.counts', {
                succeeded: formatNumber(counts.succeeded),
                failed: formatNumber(counts.failed),
                skipped: formatNumber(counts.skipped),
                targets: formatNumber(run.targetCount),
              })}
            </p>

            {!terminal && (
              <p className="flex items-center gap-2 text-xs text-muted-foreground">
                <Loader2 className="h-3 w-3 animate-spin" />
                {t('longTail.fleet.RunProgress.polling')}
              </p>
            )}

            {run.targets.length === 0 ? (
              <p className="text-sm text-muted-foreground" data-testid="run-progress-empty">
                {t('longTail.fleet.RunProgress.targetsEmpty')}
              </p>
            ) : (
              <ul className="divide-y rounded-md border">
                {run.targets.map((target) => {
                  const skipKey = skipReasonLabelKey(target.skipReason);
                  const detail = target.skipReason
                    ? skipKey
                      ? t(/* i18n-dynamic */ skipKey)
                      : target.skipReason
                    : target.resultSummary
                      ? truncate(target.resultSummary)
                      : null;
                  return (
                    <li
                      key={target.deviceId}
                      data-testid={`run-progress-target-${target.deviceId}`}
                      className="flex items-start gap-3 p-2 text-sm"
                    >
                      <span
                        className={cn(
                          'mt-0.5 shrink-0 rounded-full px-2 py-0.5 text-xs font-medium',
                          TARGET_STATUS_CHIP_CLASSES[target.status] ?? 'bg-muted text-muted-foreground'
                        )}
                      >
                        {t(/* i18n-dynamic */ TARGET_STATUS_LABEL_KEYS[target.status])}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium">
                          {target.hostname
                            ? <EntityLink kind="device" id={target.deviceId} name={target.hostname} />
                            : target.deviceId}
                        </span>
                        {detail && (
                          <span
                            data-testid={`run-progress-summary-${target.deviceId}`}
                            className="block break-words text-xs text-muted-foreground"
                          >
                            {detail}
                          </span>
                        )}
                        {!target.skipReason && target.resultSummary && target.resultSummary.length > SUMMARY_MAX_CHARS && (
                          <details className="mt-1 text-xs text-muted-foreground" data-testid={`run-progress-whole-${target.deviceId}`}>
                            <summary className="cursor-pointer">{t('longTail.fleet.RunProgress.wholeResult')}</summary>
                            <pre className="mt-1 whitespace-pre-wrap break-words font-sans">{target.resultSummary}</pre>
                          </details>
                        )}
                      </span>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}
      </div>
    </Drawer>
  );
}
