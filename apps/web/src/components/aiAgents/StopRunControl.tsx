/**
 * #12951 — a person can stop a queued or running AI agent run.
 *
 * Shared by the run detail page and the runs list: one confirm dialog, one
 * request (`POST /ai/agents/runs/:runId/cancel`), one rule for which runs and
 * which viewers get the control.
 *
 * - Offered only for a live run (`queued`, `running`, `awaiting_approval`).
 * - Offered only to a viewer holding `ai_agents:write`, the permission the API
 *   requires for this route and for the manual "Run now" trigger (the route
 *   also asks for MFA; a 403 `MFA_REQUIRED` toasts through `runAction`).
 * - A 409 `run_not_live` means the run finished, or was stopped, before the
 *   request landed. That is not a failure the person needs to act on: no error
 *   toast, a short note saying what happened, and the page re-reads the run.
 *
 * The control never marks the run as stopped on the strength of the click:
 * the caller re-reads it and shows what the server says.
 */
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import type { AiAgentRunStatus } from '@breeze/shared';
import { fetchWithAuth } from '../../stores/auth';
import { usePermissions } from '@/lib/permissions';
import { ActionError, runAction } from '@/lib/runAction';
import { loginPathWithNext } from '@/lib/authNext';
import { navigateTo } from '@/lib/navigation';
import { showToast } from '../shared/Toast';
import { ConfirmDialog } from '../shared/ConfirmDialog';

type TFn = (key: string, options?: Record<string, unknown>) => string;

const UNAUTHORIZED = () => void navigateTo(loginPathWithNext(), { replace: true });

const STOPPABLE_RUN_STATUSES = new Set<AiAgentRunStatus>(['queued', 'running', 'awaiting_approval']);

/** Whether a run in this status can still be stopped. */
export function isStoppableRunStatus(status: AiAgentRunStatus): boolean {
  return STOPPABLE_RUN_STATUSES.has(status);
}

/** Why a stopped run stopped, for a person; null for any other `errorCode`. */
export function stopReasonLabel(t: TFn, errorCode: string | null | undefined): string | null {
  switch (errorCode) {
    case 'stopped_by_user':
      return t('aiAgentsRuns.stop.reasons.stoppedByUser');
    case 'agent_disabled':
      return t('aiAgentsRuns.stop.reasons.agentDisabled');
    default:
      return null;
  }
}

function readRunStatus(body: unknown): AiAgentRunStatus | null {
  if (!body || typeof body !== 'object') return null;
  const status = (body as { status?: unknown }).status;
  return typeof status === 'string' ? (status as AiAgentRunStatus) : null;
}

export interface StopRunTarget {
  id: string;
  status: AiAgentRunStatus;
}

export interface UseStopRunOptions {
  /**
   * Called once the server has answered for the run: after it was stopped, or
   * after a 409 saying it was no longer live. `status` is the status the
   * server reported (`cancelled`, or the run's current status on a 409); the
   * caller re-reads the run either way.
   */
  onSettled: (runId: string, status: AiAgentRunStatus | null) => void;
  /**
   * The run as a page of one run has it now, null when it is gone. The open
   * question then follows it: its words are those of the present state, and it
   * closes once there is nothing left to stop. Left out by the list, whose
   * question stays as it was asked.
   */
  current?: StopRunTarget | null;
}

export function useStopRun({ onSettled, current }: UseStopRunOptions) {
  const { t } = useTranslation('settings');
  const { can } = usePermissions();
  const canStop = can('ai_agents', 'write');
  const [target, setTarget] = useState<StopRunTarget | null>(null);
  const [stoppingId, setStoppingId] = useState<string | null>(null);
  const over = target !== null && current !== undefined
    && (current === null || current.id !== target.id || !isStoppableRunStatus(current.status));
  // For good: a run that comes back does not bring the question with it.
  useEffect(() => {
    if (over) setTarget(null);
  }, [over]);

  const requestStop = useCallback((run: StopRunTarget) => setTarget({ id: run.id, status: run.status }), []);
  const closeDialog = useCallback(() => setTarget(null), []);

  const confirmStop = useCallback(async () => {
    if (!target) return;
    const runId = target.id;
    setStoppingId(runId);
    // Called after the request settles, outside the try: a throw from the
    // caller's re-read must never be reported as a failed stop.
    let settled: { status: AiAgentRunStatus | null } | null = null;
    try {
      await runAction({
        request: () =>
          fetchWithAuth(`/ai/agents/runs/${encodeURIComponent(runId)}/cancel`, { method: 'POST' }),
        successMessage: t('aiAgentsRuns.stop.stopped'),
        errorFallback: t('aiAgentsRuns.stop.failed'),
        // Already finished or already stopped: said below, not as an error.
        suppressErrorToast: (status, code) => status === 409 && code === 'run_not_live',
        onUnauthorized: UNAUTHORIZED,
      });
      setTarget(null);
      settled = { status: 'cancelled' };
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
      if (err instanceof ActionError && err.status === 409 && err.code === 'run_not_live') {
        const current = readRunStatus(err.body);
        if (current === 'cancelled') {
          showToast({ type: 'success', message: t('aiAgentsRuns.stop.alreadyStopped') });
        } else {
          showToast({ type: 'warning', message: t('aiAgentsRuns.stop.alreadyFinished') });
        }
        setTarget(null);
        settled = { status: current };
        return;
      }
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('aiAgentsRuns.stop.failed') });
      // Any other ActionError was already toasted by runAction; the dialog
      // stays open so the person can retry or cancel.
    } finally {
      setStoppingId(null);
      if (settled) onSettled(runId, settled.status);
    }
  }, [target, onSettled, t]);

  const dialog = (
    <ConfirmDialog
      open={target !== null && !over}
      onClose={closeDialog}
      onConfirm={() => void confirmStop()}
      title={t('aiAgentsRuns.stop.confirmTitle')}
      message={
        <>
          {t('aiAgentsRuns.stop.confirmBody')}
          {(current ?? target)?.status === 'awaiting_approval' && <> {t('aiAgentsRuns.stop.confirmBodyAwaitingApproval')}</>}
        </>
      }
      confirmLabel={t('aiAgentsRuns.stop.confirm')}
      confirmTestId="run-stop-confirm"
      dialogTestId="run-stop-dialog"
      isLoading={stoppingId !== null}
    />
  );

  return { canStop, stoppingId, requestStop, dialog };
}
