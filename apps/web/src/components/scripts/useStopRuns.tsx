import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { ExecutionStatus } from '@breeze/shared';
import { requestScriptExecutionCancel, requestScriptExecutionCancels, SCRIPT_CANCEL_DEFAULT_GRACE_SECONDS } from '@/lib/cancelScriptExecution';
import { formatNumber } from '@/lib/i18n/format';
import { navigateTo } from '@/lib/navigation';
import { usePermissions } from '@/lib/permissions';
import { handleActionError } from '@/lib/runAction';
import { getAmbientOrgId } from '@/stores/auth';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { showToast } from '../shared/Toast';
import { executionDeviceName, type ScriptExecution } from './scriptRun';

export interface StopRunsOptions {
  /** What the runs of the list have in common: it is named once, and the other of each run. */
  listOf: 'script' | 'device';
  /** The organization of the record that the runs are shown on. Without it the header's applies. */
  orgId?: string;
  /** The runs as they were read last: they go on while the question is open and while the requests go out. */
  newest: readonly ScriptExecution[];
  /** Reads the list again. Not called once the page was left. */
  onStopped(): void | Promise<void>;
}

export interface StopRuns {
  /** The viewer may stop runs: without it no list offers to tick any. */
  allowed: boolean;
  /** Opens the question about these runs; about one run it is asked by name. */
  ask(runs: readonly ScriptExecution[], as: 'one' | 'many'): void;
  /** Requests are on their way. */
  stopping: boolean;
  /** To be drawn once, beside the list. */
  question: ReactNode;
}

/** Each name once, with how often it is there: "Disk Cleanup (2), Print Reset". */
function namesOf(names: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const name of names) if (name) counts.set(name, (counts.get(name) ?? 0) + 1);
  return [...counts].map(([name, count]) => (count > 1 ? `${name} (${formatNumber(count)})` : name)).join(', ');
}

/**
 * Stopping runs of a script, from a row, the details window or the bulk bar of
 * any list of runs (#4767, #5318): one question that says what will happen and
 * to what, one request for each run, and one message. The API checks
 * scripts:execute again; whoever draws the button checks it for the eye only.
 */
export function useStopRuns({ listOf, orgId, newest, onStopped }: StopRunsOptions): StopRuns {
  const { t } = useTranslation('scripts');
  const { can } = usePermissions();
  // The question keeps the runs it was asked about, whatever the list reads meanwhile.
  const [asked, setAsked] = useState<{ runs: readonly ScriptExecution[]; as: 'one' | 'many' } | null>(null);
  const [stopping, setStopping] = useState(false);
  // A ref: the second click of a double click comes before the buttons are off.
  const sent = useRef(false);
  const latest = useRef({ newest, onStopped });
  latest.current = { newest, onStopped };
  const onPage = useRef(true);
  useEffect(() => {
    onPage.current = true;
    return () => { onPage.current = false; };
  }, []);

  const scriptName = (run: ScriptExecution | undefined) => run?.scriptName || t('scriptExecutionsPage.breadcrumb.script');
  const common = {
    errorFallback: t('executionHistory.errors.cancelFailed'),
    noLongerCancellableMessage: t('executionHistory.errors.noLongerCancellable'),
    onUnauthorized: () => void navigateTo('/login', { replace: true }),
  };

  const stopOne = async (run: ScriptExecution, graceSeconds: number) => {
    try {
      await requestScriptExecutionCancel({ ...common, executionId: run.id, graceSeconds, orgId });
    } catch (err) {
      handleActionError(err, common.errorFallback);
    }
  };

  const stopMany = async (runs: readonly ScriptExecution[], graceSeconds: number) => {
    const result = await requestScriptExecutionCancels(runs.map((run) => run.id), {
      ...common,
      graceSeconds,
      // The page can be left before the last request: they all go out for the organization that the question was asked in.
      orgId: orgId ?? getAmbientOrgId(),
      statusNow: (id): ExecutionStatus | undefined => latest.current.newest.find((run) => run.id === id)?.status,
      deviceFailedMessage: t('executionHistory.status.cancelFailed'),
    });
    if (result.unauthorized) return;
    const parts = [
      result.asked > 0 && t('executionHistory.stopMany.asked', { count: result.asked }),
      result.stopped > 0 && t('executionHistory.stopMany.stopped', { count: result.stopped }),
      result.alreadyStopping > 0 && t('executionHistory.stopMany.alreadyStopping', { count: result.alreadyStopping }),
      result.ended > 0 && t('executionHistory.stopMany.ended', { count: result.ended }),
      result.unconfirmed > 0 && t('executionHistory.stopMany.unconfirmed', { count: result.unconfirmed }),
      result.failed > 0 && t('executionHistory.stopMany.failed', { count: result.failed, reason: result.reasons.join('; ') }),
      result.noAnswer > 0 && t('executionHistory.stopMany.noAnswer', { count: result.noAnswer }),
    ].filter(Boolean).join(' ');
    // It can be read on another page by now, so it says what it is about.
    const message = listOf === 'script'
      ? t('executionHistory.stopMany.result', { script: scriptName(runs[0]), result: parts })
      : t('executionHistory.stopMany.resultOnDevice', { device: runs[0] ? executionDeviceName(runs[0]) : '', result: parts });
    const onTheWay = result.asked + result.stopped + result.alreadyStopping;
    const notStopped = result.unconfirmed + result.failed + result.noAnswer;
    showToast({ type: result.ended + notStopped === 0 ? 'success' : onTheWay + result.ended === 0 ? 'error' : 'warning', message });
  };

  const stop = async (graceSeconds: number) => {
    if (!asked || sent.current) return;
    sent.current = true;
    setStopping(true);
    try {
      if (asked.as === 'one') await stopOne(asked.runs[0]!, graceSeconds);
      else await stopMany(asked.runs, graceSeconds);
      // Also after a refusal: the run has most likely ended.
      if (onPage.current) await latest.current.onStopped();
    } finally {
      sent.current = false;
      setStopping(false);
      setAsked(null);
    }
  };

  const ask = useCallback<StopRuns['ask']>((runs, as) => {
    if (runs.length > 0) setAsked({ runs, as });
  }, []);

  let question: ReactNode = null;
  if (asked) {
    const { runs, as } = asked;
    const one = as === 'one';
    const device = runs[0] ? executionDeviceName(runs[0]) : '';
    question = (
      <ConfirmDialog
        open
        onClose={() => { if (!stopping) setAsked(null); }}
        onConfirm={() => void stop(SCRIPT_CANCEL_DEFAULT_GRACE_SECONDS)}
        title={one ? t('executionHistory.actions.confirmStopTitle') : t('executionHistory.stopMany.title', { count: runs.length })}
        message={one
          ? t('executionHistory.actions.confirmStopOnDevice', { script: scriptName(runs[0]), device })
          : listOf === 'script'
            ? t('executionHistory.stopMany.message', { script: scriptName(runs[0]) })
            : t('executionHistory.stopMany.messageOnDevice', { device })}
        variant="warning"
        confirmLabel={one ? t('executionHistory.actions.stop') : t('executionHistory.stopMany.action')}
        confirmTestId={one ? 'confirm-stop' : 'confirm-stop-runs'}
        startOnCancel
        isLoading={stopping}
      >
        <p className="mb-3 text-sm text-muted-foreground">{t('executionHistory.actions.stopRules')}</p>
        {!one && (
          <>
            <p className="text-sm">
              {t('executionHistory.stopMany.states', {
                running: formatNumber(runs.filter((run) => run.status === 'running').length),
                waiting: formatNumber(runs.filter((run) => run.status !== 'running').length),
                offline: formatNumber(runs.filter((run) => run.deviceStatus === 'offline').length),
              })}
            </p>
            <p className="mb-3 mt-1 max-h-32 overflow-y-auto text-sm text-muted-foreground [overflow-wrap:anywhere]">
              {namesOf(runs.map(listOf === 'script' ? executionDeviceName : scriptName))}
            </p>
          </>
        )}
        <button
          type="button"
          data-testid={one ? 'confirm-force-stop' : 'confirm-force-stop-runs'}
          disabled={stopping}
          onClick={() => void stop(0)}
          className="text-sm font-medium text-destructive hover:underline disabled:cursor-not-allowed disabled:opacity-50"
        >
          {t('executionHistory.actions.forceStop')}
        </button>
      </ConfirmDialog>
    );
  }
  return { allowed: can('scripts', 'execute'), ask, stopping, question };
}
