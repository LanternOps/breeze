import '@/lib/i18n';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { loginPathWithNext } from '@/lib/authScope';
import { navigateTo } from '@/lib/navigation';
import { ActionError } from '@/lib/runAction';
import { useTicketAction } from './ticketActionContext';
import { showToast } from '../shared/Toast';
import ReadFailedLine from '../shared/ReadFailedLine';
import AiRunCard from '../ai/AiRunCard';

/** The API caps diagnosis runs per ticket; mirrored here only to disable the button. */
const MAX_RUNS = 3;
/** How often the run list is re-read while a run is queued or running. */
const LIST_REFRESH_MS = 15_000;

type CardStatus = 'queued' | 'running' | 'completed' | 'failed';

interface TicketWorkRun {
  id: string;
  status: string;
}

// TICKET_WORK_REFUSED reasons → copy. Full literal keys so the i18n key-usage
// checks can see them; anything not listed falls back to `other`.
const REFUSAL_KEYS: Record<string, string> = {
  device_link_untrusted: 'ticketWork.refused.device_link_untrusted',
  no_device: 'ticketWork.refused.no_device',
  stage_disabled: 'ticketWork.refused.stage_disabled',
  agent_off: 'ticketWork.refused.agent_off',
  run_active: 'ticketWork.refused.run_active',
  ticket_run_ceiling: 'ticketWork.refused.ticket_run_ceiling',
  ticket_closed: 'ticketWork.refused.ticket_closed',
  ticket_work_run_active: 'ticketWork.refused.ticket_work_run_active',
  ticket_work_ceiling: 'ticketWork.refused.ticket_work_ceiling',
  other: 'ticketWork.refused.other',
};

/** The card's first poll corrects an approximate initial status (awaiting_approval reads as running until then). */
function initialStatusOf(status: string): CardStatus {
  if (status === 'queued' || status === 'running') return status;
  if (status === 'awaiting_approval') return 'running';
  if (status === 'completed') return 'completed';
  return 'failed';
}

const isActive = (r: TicketWorkRun) => r.status === 'queued' || r.status === 'running';

interface Props {
  ticketId: string;
  /** The ticket is editable (not merged, caller has tickets:write). */
  canEdit: boolean;
  /** The caller may start a diagnosis: the POST also needs devices:read. */
  canDiagnose: boolean;
}

export default function TicketWorkPanel({ ticketId, canEdit, canDiagnose }: Props) {
  const { t } = useTranslation('tickets');
  const runAction = useTicketAction();
  const [runs, setRuns] = useState<TicketWorkRun[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [starting, setStarting] = useState(false);
  const loadSeq = useRef(0);

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    try {
      const res = await fetchWithAuth(`/tickets/${ticketId}/ai-work`);
      if (seq !== loadSeq.current) return;
      if (res.status === 401 || res.status === 403 || res.status === 404) {
        // No read access, or the ticket is gone: the panel is not for this viewer.
        setRuns(null);
        setFailed(false);
        return;
      }
      if (!res.ok) {
        // A transient failure keeps what is shown (and the refresh running).
        console.error('[TicketWorkPanel] loading diagnosis runs failed', { status: res.status });
        setFailed(true);
        return;
      }
      const body = (await res.json().catch(() => null)) as { data?: TicketWorkRun[] } | null;
      if (seq !== loadSeq.current) return;
      if (!Array.isArray(body?.data)) {
        console.error('[TicketWorkPanel] diagnosis runs response was not a list');
        setFailed(true);
        return;
      }
      setRuns(body.data);
      setFailed(false);
    } catch (err) {
      console.error('[TicketWorkPanel] loading diagnosis runs failed', err);
      if (seq === loadSeq.current) setFailed(true);
    }
  }, [ticketId]);

  useEffect(() => {
    setRuns(null);
    setFailed(false);
    void load();
    return () => {
      loadSeq.current++;
    };
  }, [load]);

  // While a run is queued or running, re-read the list now and then so the
  // button re-enables once it settles (each card polls its own run).
  const anyActive = runs?.some(isActive) ?? false;
  useEffect(() => {
    if (!anyActive) return undefined;
    const timer = setInterval(() => { void load(); }, LIST_REFRESH_MS);
    return () => clearInterval(timer);
  }, [anyActive, load]);

  const start = async () => {
    setStarting(true);
    try {
      await runAction({
        request: () => fetchWithAuth(`/tickets/${ticketId}/ai-work`, { method: 'POST', body: '{}' }),
        errorFallback: t('ticketWork.refused.other'),
        onUnauthorized: () => void navigateTo(loginPathWithNext(), { replace: true }),
        // runAction toasts the friendly copy itself, so a refusal toasts once.
        friendly: (code, _message, body) => {
          if (code !== 'TICKET_WORK_REFUSED') return undefined;
          const reason = (body as { reason?: unknown } | null)?.reason;
          const key = (typeof reason === 'string' && REFUSAL_KEYS[reason]) || REFUSAL_KEYS.other;
          return t(/* i18n-dynamic */ key);
        },
      });
      await load();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
      if (!(err instanceof ActionError)) {
        showToast({ type: 'error', message: t('ticketWork.refused.other') }); // ActionError already toasted
      }
    } finally {
      setStarting(false);
    }
  };

  const unread = failed && !runs?.length;
  const notice = (
    <ReadFailedLine
      label={t('ticketWork.title')}
      message={t('ticketWork.notRead')}
      // With runs on screen the next refresh makes up for one that failed.
      onReadAgain={unread ? load : undefined}
      className="px-4 [&:not(:empty)]:border-t [&:not(:empty)]:py-4"
      testId="ticket-work-failed"
    />
  );
  const showButton = canEdit && canDiagnose;
  if (runs === null || (runs.length === 0 && !showButton)) return <>{notice}{null}</>; // in the same place as below, so that it stays mounted

  const atLimit = runs.length >= MAX_RUNS;
  // Not read after a start: nobody knows whether one is running.
  const busy = starting || unread || runs.some(isActive);
  const hasRuns = runs.length > 0;

  return (
    <>
    {notice}
    <div className="border-t p-4 text-sm" data-testid="ticket-work-panel">
      <h3 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{t('ticketWork.title')}</h3>
      {hasRuns && (
        <div className="mt-2 space-y-2">
          {runs.map((run) => (
            <div key={run.id} data-testid={`ticket-work-run-${run.id}`}>
              <AiRunCard
                runId={run.id}
                initialStatus={initialStatusOf(run.status)}
                run={undefined}
                pollPath={`/tickets/${ticketId}/ai-work/runs/${run.id}`}
              />
            </div>
          ))}
        </div>
      )}
      {showButton && (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <button
            type="button"
            data-testid={hasRuns ? 'ticket-work-try-again' : 'ticket-work-diagnose'}
            disabled={busy || atLimit}
            onClick={() => void start()}
            className="rounded-md border px-2 py-1 text-xs hover:bg-muted disabled:opacity-50"
          >
            {hasRuns ? t('ticketWork.tryAgain') : t('ticketWork.diagnose')}
          </button>
          {atLimit && <p className="text-xs text-muted-foreground">{t('ticketWork.limitReached')}</p>}
        </div>
      )}
    </div>
    </>
  );
}
