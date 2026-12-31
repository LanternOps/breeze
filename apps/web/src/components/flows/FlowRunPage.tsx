import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { isTerminalFlowRunStatus } from '@breeze/shared';
import { useFlowsGate } from '../../stores/featuresStore';
import { useOrgStore } from '../../stores/orgStore';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { ActionError } from '@/lib/runAction';
import { usePermissions } from '@/lib/permissions';
import { claimSamePageHashClick } from '@/lib/samePageHashClick';
import { usePageHistory } from '@/lib/usePageHistory';
import { RecordState } from '../shared/record';
import { StateRegion } from '../shared/states';
import { showToast } from '../shared/Toast';
import { cancelFlowRun } from './api';
import { FlowRunAgain } from './FlowRunAgain';
import { FlowRunCancelDialog } from './FlowRunCancelDialog';
import { FlowRunTimeline } from './FlowRunTimeline';
import { FlowsUnavailable } from './FlowsUnavailable';
import { formatDurationMs, runDurationMs, statusChipClass } from './flowRunFormat';
import { useFlowRunPolling } from './useFlowRunPolling';

/** Ends that did not do what the run was started for. */
const CAN_START_AGAIN: ReadonlySet<string> = new Set(['failed', 'cancelled', 'expired']);

/** Run timeline page (#5219 W4): live status header plus step-by-step timeline. */
export default function FlowRunPage({ runId }: { runId: string }) {
  const { t } = useTranslation('flows');
  return (
    <StateRegion label={t('runDetail.title')}>
      <FlowRun runId={runId} />
    </StateRegion>
  );
}

function FlowRun({ runId }: { runId: string }) {
  const { t } = useTranslation('flows');
  const { enabled } = useFlowsGate();
  const { can } = usePermissions();
  const organizations = useOrgStore((s) => s.organizations) ?? [];
  const { run, loading, loadError, paused, lastUpdated, retry, refetch } = useFlowRunPolling(runId, enabled);
  const [asking, setAsking] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  /** The server took the cancel, and the run has yet to stop. */
  const [cancelRequested, setCancelRequested] = useState(false);
  usePageHistory();

  const cancel = async () => {
    if (cancelling) return;
    setCancelling(true);
    try {
      const { status } = await cancelFlowRun(runId);
      setCancelRequested(!isTerminalFlowRunStatus(status));
      setAsking(false);
      refetch();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
      if (err instanceof ActionError && err.status === 409) {
        // already terminal: show the real status
        setAsking(false);
        refetch();
      }
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('errors.cancelFailed') }); // ActionError already toasted
    } finally {
      setCancelling(false);
    }
  };

  if (!enabled) return <FlowsUnavailable />;
  // A refusal or "no such run" is the server's answer about this run, so what was read before goes too.
  if (!run || loadError?.kind === 'forbidden' || loadError?.kind === 'notFound') {
    return (
      <RecordState
        id={runId}
        object={t('runDetail.object')}
        home={{ href: '/flows', label: t('detail.back') }}
        copy={{ errorTitle: t('runDetail.loadFailed') }}
        status={loading || !loadError ? 'loading' : loadError}
        onRetry={loadError?.kind === 'forbidden' ? undefined : retry}
        testId="flow-run"
      />
    );
  }

  const terminal = isTerminalFlowRunStatus(run.status);
  const orgName = organizations.find((o) => o.id === run.orgId)?.name ?? run.orgId;
  const requests = run.steps.filter((s) => s.status === 'awaiting_approval' && s.actionIntentId);
  const unknownOutcome = run.errorCode === 'unknown_outcome' || run.steps.some((s) => s.status === 'unknown_outcome');

  return (
    <div className="space-y-4 p-4" data-testid="flow-run-page">
      <a className="text-sm text-primary hover:underline" href={`/flows/${run.flowId}#runs`} data-testid="flow-run-back">
        {t('runDetail.back')}
      </a>

      <header className="space-y-2">
        <h1 className="text-xl font-semibold">
          <a className="hover:underline" href={`/flows/${run.flowId}`} data-testid="flow-run-flow-link">{run.flowName}</a>
        </h1>
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span className={statusChipClass(run.status)} data-testid="flow-run-status">
            {t(/* i18n-dynamic */ `runs.status.${run.status}`)}
          </span>
          <span data-testid="flow-run-version">{t('runDetail.version', { version: run.definitionVersion, seq: run.publicationSeq })}</span>
          <span data-testid="flow-run-trigger">
            {t(/* i18n-dynamic */ `runs.trigger.${run.triggerKind}`, { defaultValue: run.triggerKind })}
            {' · '}
            {t(/* i18n-dynamic */ `runs.via.${run.triggeredVia}`, { defaultValue: run.triggeredVia })}
          </span>
          <span data-testid="flow-run-org">{t('runDetail.org', { org: orgName })}</span>
          {run.startedAt && <span>{formatDateTime(run.startedAt)}</span>}
          <span data-testid="flow-run-duration">{formatDurationMs(runDurationMs(run))}</span>
        </div>

        {run.parentAgentRunId && (
          <p className="text-xs text-muted-foreground" data-testid="flow-run-agent-run">
            {t('runDetail.agentRun')}
            {' · '}
            <a className="text-primary hover:underline" href={`/ai-agents/runs/${run.parentAgentRunId}`} data-testid="flow-run-agent-run-link">
              {t('runDetail.openAgentRun')}
            </a>
          </p>
        )}
        {run.aiTokensUsed > 0 && (
          <p className="text-xs text-muted-foreground" data-testid="flow-run-ai-tokens">
            {t('runDetail.aiTokensUsed', { count: run.aiTokensUsed })}
          </p>
        )}

        {run.errorCode && run.errorCode !== 'unknown_outcome' && (
          <p className="text-sm text-destructive" data-testid="flow-run-error-code" title={run.errorCode}>
            {t(/* i18n-dynamic */ `runDetail.error.${run.errorCode}`, { defaultValue: run.errorCode })}
          </p>
        )}

        {run.status === 'awaiting_approval' && (
          <div className="rounded border border-amber-500/40 bg-amber-500/10 p-3 text-sm" data-testid="flow-run-awaiting-approval">
            <span>{t('runDetail.awaitingApproval')} </span>
            {requests.length === 0 ? (
              <a className="font-medium text-primary hover:underline" href="/approvals" data-testid="flow-run-approvals-link">
                {t('runDetail.openApprovals')}
              </a>
            ) : requests.map((step) => (
              <a
                key={step.id}
                className="mr-3 font-medium text-primary hover:underline"
                href={`/approvals#intent-${step.actionIntentId}`}
                onClick={(e) => { claimSamePageHashClick(e); }}
                data-testid="flow-run-approvals-link"
              >
                {requests.length === 1 ? t('runDetail.openRequest') : t('runDetail.openRequestOfItem', { step: step.stepId, index: (step.itemIndex ?? 0) + 1 })}
              </a>
            ))}
          </div>
        )}
        {run.status === 'waiting' && (
          <p className="text-sm" data-testid="flow-run-wake">
            {run.wakeAt ? t('runDetail.waitingUntil', { time: formatDateTime(run.wakeAt) }) : t('runs.status.waiting')}
          </p>
        )}
        {run.status === 'queued' && (
          <p className="text-sm" data-testid="flow-run-queued">{t('runDetail.queuedNote')}</p>
        )}
        {unknownOutcome && (
          <p className="rounded border border-red-500/40 bg-red-500/10 p-3 text-sm" data-testid="flow-run-unknown-outcome">
            {t('runDetail.error.unknown_outcome')}
          </p>
        )}

        {!terminal && can('automations', 'write') && (
          <div className="pt-1">
            <button
              type="button"
              className="rounded border px-3 py-1.5 text-sm aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
              data-testid="flow-run-cancel"
              // Not `disabled`: the focus comes back here when the question closes.
              aria-disabled={cancelling || cancelRequested}
              onClick={() => { if (!cancelling && !cancelRequested) setAsking(true); }}
            >
              {t('actions.cancelRun')}
            </button>
            {cancelRequested && (
              <p role="status" className="pt-1 text-sm text-muted-foreground" data-testid="flow-run-cancel-requested">{t('runDetail.cancel.requested')}</p>
            )}
            {asking && (
              <FlowRunCancelDialog run={run} orgName={orgName} busy={cancelling} onClose={() => setAsking(false)} onConfirm={() => { void cancel(); }} />
            )}
          </div>
        )}
        {CAN_START_AGAIN.has(run.status) && can('automations', 'write') && <FlowRunAgain run={run} />}
      </header>

      {paused && (
        <div className="flex flex-wrap items-center gap-2 rounded border border-amber-500/40 bg-amber-500/10 p-3 text-sm" data-testid="flow-run-paused">
          <span>{t('runDetail.paused')}</span>
          {lastUpdated !== null && (
            <span className="text-muted-foreground" data-testid="flow-run-last-updated">
              {t('runDetail.lastUpdated', { time: formatDateTime(new Date(lastUpdated)) })}
            </span>
          )}
          <button type="button" className="rounded border px-2 py-1 text-xs" data-testid="flow-run-retry" onClick={retry}>
            {t('runDetail.retry')}
          </button>
        </div>
      )}

      <section className="space-y-2">
        <h2 className="text-sm font-semibold">{t('runDetail.timeline')}</h2>
        <FlowRunTimeline runId={run.id} orgId={run.orgId} definition={run.definition} steps={run.steps} bodiesPrunedAt={run.bodiesPrunedAt} runActive={!terminal} />
      </section>
    </div>
  );
}
