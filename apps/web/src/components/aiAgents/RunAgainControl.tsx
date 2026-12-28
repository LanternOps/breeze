/**
 * Start the agent again on the device of a run that failed.
 *
 * `POST /ai/agents/:id/runs` starts a NEW manual run: it carries the agent and
 * the device, not the alert or ticket of the old one, and works in the agent's
 * own mode. So the control is offered only where that is the same work: a
 * device run of an agent that works from a device alone, never one that a
 * ticket or a schedule started, nor one that an anomaly started, which only reads.
 * The route asks for `ai_agents:write` (and MFA, whose refusal `runAction` toasts).
 */
import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import type { AiAgentRunDetailDto } from '@breeze/shared';
import { fetchWithAuth } from '../../stores/auth';
import { usePermissions } from '@/lib/permissions';
import { ActionError, mayHaveHappened, runAction } from '@/lib/runAction';
import { loginPathWithNext } from '@/lib/authNext';
import { navigateTo } from '@/lib/navigation';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { taskAgentHref } from '../aiOperator/operatorTaskLabels';

type TFn = (key: string, options?: Record<string, unknown>) => string;

const UNAUTHORIZED = () => void navigateTo(loginPathWithNext(), { replace: true });
const DEVICE_TRIGGERS: ReadonlySet<string> = new Set(['manual', 'alert']);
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

const field = (body: unknown, key: string): unknown =>
  (body && typeof body === 'object' ? (body as Record<string, unknown>)[key] : undefined);
const isCooldown = (body: unknown) => field(body, 'error') === 'run_skipped' && field(body, 'reason') === 'cooldown';

/** Why the server did not start a run, for a person. The waiting time of the agent (`cooldown`) is said in the dialog, with a link. */
function skippedText(t: TFn, reason: string): string {
  switch (reason) {
    case 'kill_switch_off': return t('aiAgentsRuns.again.skipped.platformOff');
    case 'agent_disabled':
    case 'mode_off':
    case 'no_effective_agent': return t('aiAgentsRuns.again.skipped.agentOff');
    case 'circuit_open': return t('aiAgentsPage.errors.circuitOpen');
    case 'maintenance_window': return t('aiAgentsRuns.again.skipped.maintenance');
    case 'trigger_filter_mismatch': return t('aiAgentsRuns.again.skipped.notCovered');
    case 'max_runs_per_hour': return t('aiAgentsRuns.again.skipped.tooOften');
    case 'max_concurrent_runs': return t('aiAgentsRuns.again.skipped.tooMany');
    case 'org_budget_exceeded':
    case 'agent_daily_budget_exceeded': return t('aiAgentsRuns.again.skipped.budget');
    case 'model_unavailable': return t('aiAgentsRuns.again.skipped.model');
    case 'device_not_in_org': return t('aiAgentsRuns.again.skipped.deviceElsewhere');
    default: return t('aiAgentsRuns.again.skipped.other');
  }
}

/** Whether the header has a "Run again" for this person and this run; the button itself does not ask again. */
export function useCanRunAgain(): (run: AiAgentRunDetailDto) => boolean {
  const { can } = usePermissions();
  return (run) => can('ai_agents', 'write') && canRunAgain(run);
}

export function RunAgainButton({ run }: { run: AiAgentRunDetailDto }) {
  const { t } = useTranslation('settings');
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<'cooldown' | 'unsure' | null>(null);
  const agent = run.agentName ?? t('aiAgentsPage.runs.noAgent');

  const start = async () => {
    setBusy(true);
    setNotice(null);
    let status = 0;
    // A run that could not be queued is a known end; every other missing or broken answer is not.
    const unsure = (httpStatus: number, body: unknown) =>
      (httpStatus === 0 || httpStatus >= 500) && field(body, 'error') !== 'run_enqueue_failed';
    try {
      const runId = await runAction<string | undefined>({
        request: async () => {
          const response = await fetchWithAuth(`/ai/agents/${encodeURIComponent(run.agentId)}/runs`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ deviceId: run.deviceId }),
          });
          status = response.status;
          return response;
        },
        parseSuccess: (body) => (body as { data?: { runId?: string } } | null)?.data?.runId,
        successMessage: t('aiAgentsRuns.again.started'),
        errorFallback: t('aiAgentsRuns.again.failed'),
        friendly: (code, _message, body) => {
          if (code === 'run_skipped') return skippedText(t, String(field(body, 'reason') ?? ''));
          if (status === 404) return t('aiAgentsRuns.again.gone');
          // A code with a translation, such as a step-up refusal, keeps it. Anything else is a machine word or text of the server.
          return typeof field(body, 'code') === 'string' && !/^[a-z_]+$/.test(code) ? undefined : t('aiAgentsRuns.again.failed');
        },
        // Both are said in the dialog, where they stay and carry a link.
        suppressErrorToast: (httpStatus, _code, body) => isCooldown(body) || unsure(httpStatus, body),
        onUnauthorized: UNAUTHORIZED,
      });
      setOpen(false);
      void navigateTo(runId ? `/ai-agents/runs/${runId}` : '/ai-agents/runs');
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
      const body = err instanceof ActionError ? err.body : undefined;
      if (isCooldown(body)) setNotice('cooldown');
      else if (mayHaveHappened(err) && field(body, 'error') !== 'run_enqueue_failed') setNotice('unsure');
      // The dialog stays open: it says what is known, and after a refusal the person can try again.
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
        onClose={() => { setOpen(false); setNotice(null); }}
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
        // Nobody knows whether a run started: another press could start a second one.
        confirmDisabled={notice === 'unsure'}
      >
        {notice === 'cooldown' && (
          <div role="alert" data-testid="run-again-refused" className="space-y-1 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
            <p>{t('aiAgentsRuns.again.cooldown')}</p>
            <a href={taskAgentHref(run.agentId)} className="font-medium underline underline-offset-4">{t('aiAgentsRuns.again.openAgent')}</a>
          </div>
        )}
        {notice === 'unsure' && (
          <div role="alert" data-testid="run-again-unsure" className="space-y-1 rounded-md border border-warning/40 bg-warning/10 p-3 text-sm">
            <p>{t('aiAgentsRuns.again.unsure')}</p>
            <a href="/ai-agents/runs" className="font-medium underline underline-offset-4">{t('aiAgentsRuns.again.openRuns')}</a>
          </div>
        )}
      </ConfirmDialog>
    </>
  );
}
