import { useEffect, useState, type ReactNode } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { isTerminalFlowRunStatus, type FlowRunDetailDto } from '@breeze/shared';
import { useFlowsGate } from '../../stores/featuresStore';
import { useOrgStore } from '../../stores/orgStore';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { ActionError } from '@/lib/runAction';
import { usePermissions } from '@/lib/permissions';
import { claimSamePageHashClick } from '@/lib/samePageHashClick';
import type { StatusPillRole } from '../billing/shared/statusPillRoles';
import ReadFailed from '../shared/ReadFailed';
import { useSiteLimit } from '../aiAgents/useSiteLimit';
import { RecordPage, type RecordHeaderSpec } from '../shared/record';
import { StateRegion } from '../shared/states';
import { showToast } from '../shared/Toast';
import { cancelFlowRun } from './api';
import { FlowRunAgain } from './FlowRunAgain';
import { FlowRunCancelDialog } from './FlowRunCancelDialog';
import { FlowRunTimeline } from './FlowRunTimeline';
import { FlowsUnavailable } from './FlowsUnavailable';
import { formatDurationMs, runDurationMs } from './flowRunFormat';
import { useFlowRunPolling } from './useFlowRunPolling';

/** Ends that did not do what the run was started for. */
const CAN_START_AGAIN: ReadonlySet<string> = new Set(['failed', 'cancelled', 'expired']);

const FLOWS_HREF = '/flows';

const STATUS_ROLE: Record<FlowRunDetailDto['status'], StatusPillRole> = {
  queued: 'neutral',
  running: 'info',
  waiting: 'warning',
  awaiting_approval: 'warning',
  completed: 'success',
  failed: 'danger',
  cancelled: 'neutral',
  expired: 'neutral',
};

/** Run timeline page (#5219 W4) on the shared record layout: the run's live header, then its steps. */
export default function FlowRunPage({ runId }: { runId: string }) {
  const { t } = useTranslation('flows');
  const { enabled } = useFlowsGate();
  // Keyed: a question or a requested cancel of one run never passes to the next.
  if (enabled) return <FlowRun key={runId} runId={runId} />;
  return (
    <StateRegion label={t('runDetail.title')}>
      <FlowsUnavailable />
    </StateRegion>
  );
}

function FlowRun({ runId }: { runId: string }) {
  const { t } = useTranslation('flows');
  const { can } = usePermissions();
  const organizations = useOrgStore((s) => s.organizations) ?? [];
  const { run, loading, loadError, paused, lastUpdated, retry, refetch } = useFlowRunPolling(runId);
  const [asking, setAsking] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  /** The server took the cancel, and the run has yet to stop. */
  const [cancelRequested, setCancelRequested] = useState(false);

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

  // The question goes with its run: it does not come back with what Retry reads.
  useEffect(() => {
    if (loadError?.kind === 'forbidden' || loadError?.kind === 'notFound') setAsking(false);
  }, [loadError]);

  const mayWrite = can('automations', 'write');
  // The server refuses Cancel and Start again to a person limited to certain sites. Until that is known it decides.
  const siteLimited = useSiteLimit(mayWrite && run !== null && (!isTerminalFlowRunStatus(run.status) || CAN_START_AGAIN.has(run.status)));
  const mayChange = mayWrite && siteLimited !== true;
  const knownOrgName = (r: FlowRunDetailDto) => organizations.find((o) => o.id === r.orgId)?.name;
  const orgNameOf = (r: FlowRunDetailDto) => knownOrgName(r) ?? r.orgId;

  const header = (r: FlowRunDetailDto): RecordHeaderSpec<FlowRunDetailDto> => ({
    title: r.flowName,
    testIds: { breadcrumbLink: 'flow-run-back', scopeBadge: 'flow-run-org' },
    status: { label: t(/* i18n-dynamic */ `runs.status.${r.status}`), role: STATUS_ROLE[r.status] ?? 'neutral' },
    // No sentence about another organization while only its id is known.
    scope: { orgId: r.orgId, orgName: orgNameOf(r), line: knownOrgName(r) ? undefined : { show: false } },
    facts: runFacts(t, r),
    banners: runBanners(t, r, { cancelRequested: cancelRequested && mayChange }),
    actions: [
      {
        id: 'cancel',
        label: t('actions.cancelRun'),
        testId: 'flow-run-cancel',
        permission: 'automations:write',
        surfaces: ['record'],
        appliesTo: () => true,
        visibleFor: (x) => mayChange && !isTerminalFlowRunStatus(x.status),
        confirm: 'destructive',
        confirmation: 'own',
        busy: cancelling,
        blockedReason: cancelRequested ? t('runDetail.cancel.requested') : undefined,
        run: async () => setAsking(true),
      },
    ],
    aside: CAN_START_AGAIN.has(r.status) && mayChange ? <div className="max-w-sm"><FlowRunAgain run={r} /></div> : null,
  });

  return (
    <div data-testid={run ? 'flow-run-page' : undefined}>
      <RecordPage<FlowRunDetailDto>
        kind="flow"
        id={runId}
        object={t('runDetail.object')}
        home={{ href: FLOWS_HREF, label: t('detail.back') }}
        copy={{ errorTitle: t('runDetail.loadFailed') }}
        className="mx-auto max-w-6xl"
        testId="flow-run"
        record={run}
        status={run ? 'ready' : loading || !loadError ? 'loading' : loadError}
        // Once the updates have stopped, the page's own notice says so, with the time.
        refreshFailed={loadError !== null && !paused && !loading}
        reload={loadError?.kind === 'forbidden' ? undefined : async () => retry()}
        breadcrumbs={(r) => [
          { label: t('title'), href: FLOWS_HREF, linkLabel: t('detail.back') },
          { label: r.flowName, href: `/flows/${r.flowId}` },
          { label: t('tabs.runs'), href: `/flows/${r.flowId}#runs` },
          { label: t('runDetail.title') },
        ]}
        header={header}
        body={(r) => (
          <>
            {paused && (
              <ReadFailed
                variant="warning"
                testId="flow-run-paused"
                retryTestId="flow-run-retry"
                onRetry={retry}
                message={
                  <>
                    {t('runDetail.paused')}
                    {lastUpdated !== null && (
                      <span data-testid="flow-run-last-updated">{' '}{t('runDetail.lastUpdated', { time: formatDateTime(new Date(lastUpdated)) })}</span>
                    )}
                  </>
                }
              />
            )}
            <section className="space-y-2">
              <h2 className="text-sm font-semibold">{t('runDetail.timeline')}</h2>
              <FlowRunTimeline
                runId={r.id}
                orgId={r.orgId}
                definition={r.definition}
                steps={r.steps}
                bodiesPrunedAt={r.bodiesPrunedAt}
                runActive={!isTerminalFlowRunStatus(r.status)}
              />
            </section>
          </>
        )}
      />
      {run && asking && !isTerminalFlowRunStatus(run.status) && mayChange && (
        <FlowRunCancelDialog run={run} orgName={orgNameOf(run)} busy={cancelling} onClose={() => setAsking(false)} onConfirm={() => { void cancel(); }} />
      )}
    </div>
  );
}

/** What started the run, when, and what it used. */
function runFacts(t: TFunction<'flows'>, run: FlowRunDetailDto): ReactNode[] {
  const fact = 'text-xs text-muted-foreground';
  return [
    <span className={fact} data-testid="flow-run-version">{t('runDetail.version', { version: run.definitionVersion, seq: run.publicationSeq })}</span>,
    <span className={fact} data-testid="flow-run-trigger">
      {t(/* i18n-dynamic */ `runs.trigger.${run.triggerKind}`, { defaultValue: run.triggerKind })}
      {' · '}
      {t(/* i18n-dynamic */ `runs.via.${run.triggeredVia}`, { defaultValue: run.triggeredVia })}
    </span>,
    ...(run.startedAt ? [<span className={fact}>{formatDateTime(run.startedAt)}</span>] : []),
    <span className={fact} data-testid="flow-run-duration">{formatDurationMs(runDurationMs(run))}</span>,
    ...(run.parentAgentRunId
      ? [
          <span className={fact} data-testid="flow-run-agent-run">
            {t('runDetail.agentRun')}
            {' · '}
            <a className="text-primary hover:underline" href={`/ai-agents/runs/${run.parentAgentRunId}`} data-testid="flow-run-agent-run-link">
              {t('runDetail.openAgentRun')}
            </a>
          </span>,
        ]
      : []),
    ...(run.aiTokensUsed > 0
      ? [<span className={fact} data-testid="flow-run-ai-tokens">{t('runDetail.aiTokensUsed', { count: run.aiTokensUsed })}</span>]
      : []),
  ];
}

/** What the run waits for, and how it ended. */
function runBanners(t: TFunction<'flows'>, run: FlowRunDetailDto, { cancelRequested }: { cancelRequested: boolean }): ReactNode[] {
  const requests = run.steps.filter((s) => s.status === 'awaiting_approval' && s.actionIntentId);
  const unknownOutcome = run.errorCode === 'unknown_outcome' || run.steps.some((s) => s.status === 'unknown_outcome');
  const banners = [
    cancelRequested && !isTerminalFlowRunStatus(run.status) && (
      <p role="status" className="text-sm text-muted-foreground" data-testid="flow-run-cancel-requested">{t('runDetail.cancel.requested')}</p>
    ),
    run.errorCode && run.errorCode !== 'unknown_outcome' && (
      <p className="text-sm text-destructive" data-testid="flow-run-error-code" title={run.errorCode}>
        {t(/* i18n-dynamic */ `runDetail.error.${run.errorCode}`, { defaultValue: run.errorCode })}
      </p>
    ),
    run.status === 'awaiting_approval' && (
      <div className="rounded-md border border-warning/40 bg-warning/10 p-3 text-sm" data-testid="flow-run-awaiting-approval">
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
    ),
    run.status === 'waiting' && (
      <p className="text-sm" data-testid="flow-run-wake">
        {run.wakeAt ? t('runDetail.waitingUntil', { time: formatDateTime(run.wakeAt) }) : t('runs.status.waiting')}
      </p>
    ),
    run.status === 'queued' && <p className="text-sm" data-testid="flow-run-queued">{t('runDetail.queuedNote')}</p>,
    unknownOutcome && (
      <p className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm" data-testid="flow-run-unknown-outcome">
        {t('runDetail.error.unknown_outcome')}
      </p>
    ),
  ];
  // With its gaps: a banner is not drawn anew when one above it goes away.
  return banners.some(Boolean) ? banners : [];
}
