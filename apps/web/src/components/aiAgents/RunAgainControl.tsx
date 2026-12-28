/**
 * Start the agent again on the device of a run that failed.
 *
 * `POST /ai/agents/:id/runs` starts a NEW manual run: it carries the agent and
 * the device, not the alert, anomaly or ticket of the old one. So the control
 * is offered only where that is the same work: a device run of an agent that
 * works from a device alone, never one that a ticket or a schedule started.
 * The route asks for `ai_agents:write` (and MFA, whose refusal `runAction` toasts).
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import type { AiAgentRunDetailDto } from '@breeze/shared';
import { fetchWithAuth } from '../../stores/auth';
import { usePermissions } from '@/lib/permissions';
import { ActionError, runAction } from '@/lib/runAction';
import { loginPathWithNext } from '@/lib/authNext';
import { navigateTo } from '@/lib/navigation';
import { showToast } from '../shared/Toast';
import { ConfirmDialog } from '../shared/ConfirmDialog';

type TFn = (key: string, options?: Record<string, unknown>) => string;

const UNAUTHORIZED = () => void navigateTo(loginPathWithNext(), { replace: true });
const DEVICE_TRIGGERS: ReadonlySet<string> = new Set(['manual', 'alert', 'anomaly']);
/** Kinds with a start of their own: the route, or admission behind it, refuses them here. */
const OTHER_START_KINDS: ReadonlySet<string> = new Set(['designer', 'research', 'troubleshoot']);

export function canRunAgain(run: AiAgentRunDetailDto): boolean {
  return run.status === 'failed'
    // A verdict only reads; the route starts the agent's full work.
    && run.profile === 'full'
    && run.deviceId !== null
    && run.agentKind !== null
    && !OTHER_START_KINDS.has(run.agentKind)
    && DEVICE_TRIGGERS.has(run.triggerKind);
}

/** Why the server did not start a run, for a person. */
function skippedText(t: TFn, reason: string): string {
  switch (reason) {
    case 'kill_switch_off': return t('aiAgentsRuns.again.skipped.platformOff');
    case 'agent_disabled':
    case 'mode_off':
    case 'no_effective_agent': return t('aiAgentsRuns.again.skipped.agentOff');
    case 'circuit_open': return t('aiAgentsPage.errors.circuitOpen');
    case 'maintenance_window': return t('aiAgentsRuns.again.skipped.maintenance');
    case 'trigger_filter_mismatch': return t('aiAgentsRuns.again.skipped.notCovered');
    case 'cooldown':
    case 'max_runs_per_hour': return t('aiAgentsRuns.again.skipped.tooSoon');
    case 'max_concurrent_runs': return t('aiAgentsRuns.again.skipped.tooMany');
    case 'org_budget_exceeded':
    case 'agent_daily_budget_exceeded': return t('aiAgentsRuns.again.skipped.budget');
    default: return t('aiAgentsRuns.again.skipped.other', { reason });
  }
}

export function RunAgainButton({ run }: { run: AiAgentRunDetailDto }) {
  const { t } = useTranslation('settings');
  const { can } = usePermissions();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  if (!can('ai_agents', 'write') || !canRunAgain(run)) return null;
  const agent = run.agentName ?? t('aiAgentsPage.runs.noAgent');

  const start = async () => {
    setBusy(true);
    try {
      const runId = await runAction<string | undefined>({
        request: () => fetchWithAuth(`/ai/agents/${encodeURIComponent(run.agentId)}/runs`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ deviceId: run.deviceId }),
        }),
        parseSuccess: (body) => (body as { data?: { runId?: string } } | null)?.data?.runId,
        successMessage: t('aiAgentsRuns.again.started'),
        errorFallback: t('aiAgentsRuns.again.failed'),
        friendly: (code, _message, body) => {
          if (code === 'run_skipped') return skippedText(t, String((body as { reason?: unknown } | null)?.reason ?? ''));
          // Any other machine word says less than the fallback; a step-up refusal has its own text.
          return /^[a-z_]+$/.test(code) ? t('aiAgentsRuns.again.failed') : undefined;
        },
        onUnauthorized: UNAUTHORIZED,
      });
      setOpen(false);
      void navigateTo(runId ? `/ai-agents/runs/${runId}` : '/ai-agents/runs');
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('aiAgentsRuns.again.failed') });
      // The dialog stays open, so the person can try again or cancel.
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <button
        type="button"
        data-testid="run-again-button"
        onClick={() => setOpen(true)}
        className="rounded-md border px-3 py-1.5 text-sm font-medium hover:bg-muted"
      >
        {t('aiAgentsRuns.again.action')}
      </button>
      <ConfirmDialog
        open={open}
        onClose={() => setOpen(false)}
        onConfirm={() => void start()}
        variant="warning"
        title={t('aiAgentsRuns.again.confirmTitle')}
        message={
          <>
            {run.deviceHostname
              ? t('aiAgentsRuns.again.confirmBody', { agent, device: run.deviceHostname })
              : t('aiAgentsRuns.again.confirmBodyNoName', { agent })}{' '}
            {/* Said of a manual run too: an AI task starts its runs as manual ones, and a run does not name its task. */}
            {t('aiAgentsRuns.again.confirmBodyAlone')}
          </>
        }
        confirmLabel={t('aiAgentsRuns.again.action')}
        confirmTestId="run-again-confirm"
        dialogTestId="run-again-dialog"
        isLoading={busy}
      />
    </>
  );
}
