/**
 * AI Operator task detail page (Wave W07 of #5205, read-only side), on the
 * shared record layout. The page owns the read, because it polls: one request
 * at a time, and a monotonic request id drops an answer that came too late.
 *
 * Read-only: no delegate/approve/answer controls here. Those need a
 * `runAction`-wrapped mutation, which is out of scope for this wave.
 */
// TODO(W08): delegate/answer actions land in a later wave

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import '@/lib/i18n';
import { fetchWithAuth } from '../../stores/auth';
import { formatDateTime } from '@/lib/dateTimeFormat';
import type {
  AiOperatorOperationDispatchState,
  AiOperatorOperationResultState,
  AiOperatorTaskDto,
  AiOperatorTaskNextAction,
  AiOperatorTaskOriginKind,
  AiOperatorTaskOutcome,
  AiOperatorTaskPhase,
  AiOperatorTaskState,
} from '@breeze/shared';
import { usePermissions } from '@/lib/permissions';
import type { StatusPillRole } from '../billing/shared/statusPillRoles';
import { EntityLink } from '../shared/EntityLink';
import ReadFailed from '../shared/ReadFailed';
import { RecordFacts, RecordPage, type RecordFact, type RecordHeaderSpec, type RecordStatus, type RecordTab } from '../shared/record';
import { loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../shared/states';
import { isTaskUnfinished, taskAgentHref, taskStateLabel, TASK_REFRESH_MS, waitReasonLabel } from './operatorTaskLabels';
import { readWispProvenance, wispGrantorLabel } from '../wisp/wispProvenance';
import { useHashState } from '@/lib/useHashState';
import OperatorTaskSteps from './OperatorTaskSteps';
import OperatorTaskPlan from './OperatorTaskPlan';
import OperatorTaskEvents from './OperatorTaskEvents';
import OperatorTaskAccounts from './OperatorTaskAccounts';
import { readHashParam, writeHashParam } from './operatorHash';

/**
 * W06 R1b: the task-page panels, selected by `#panel=`. W07 R2b adds
 * `accounts`, offered only for a task that created accounts — a task with
 * none grows no tab, and `#panel=accounts` then falls back to the steps.
 */
const PANELS = ['steps', 'plan', 'events', 'accounts'] as const;
type Panel = (typeof PANELS)[number];
const TASKS_HREF = '/operator';

const STATE_ROLE: Record<AiOperatorTaskState, StatusPillRole> = {
  queued: 'neutral',
  running: 'info',
  waiting: 'warning',
  paused: 'warning',
  stopping: 'warning',
  completed: 'success',
  partial: 'warning',
  handed_off: 'warning',
  cancelled: 'neutral',
  failed: 'danger',
  expired: 'neutral',
};

interface OperatorTaskDetailProps {
  taskId: string;
}

type Translator = (key: string) => string;

/**
 * Literal switches below (not dynamic `${...}` keys) so the i18n key-usage
 * scanner can see every key — same convention as RunDetailPage's
 * `skipItemLabel`/`skipReasonLabel` (issue #4462).
 */
function originKindLabel(t: Translator, kind: AiOperatorTaskOriginKind): string {
  switch (kind) {
    case 'manual': return t('operatorTaskDetail.origin.manual');
    case 'alert': return t('operatorTaskDetail.origin.alert');
    case 'ticket': return t('operatorTaskDetail.origin.ticket');
    case 'schedule': return t('operatorTaskDetail.origin.schedule');
    case 'anomaly': return t('operatorTaskDetail.origin.anomaly');
    case 'sweep': return t('operatorTaskDetail.origin.sweep');
    case 'chat': return t('operatorTaskDetail.origin.chat');
    default: return kind;
  }
}

function phaseLabel(t: Translator, phase: AiOperatorTaskPhase): string {
  switch (phase) {
    case 'investigate': return t('operatorTaskDetail.phase.investigate');
    case 'plan': return t('operatorTaskDetail.phase.plan');
    case 'execute': return t('operatorTaskDetail.phase.execute');
    case 'verify': return t('operatorTaskDetail.phase.verify');
    case 'document': return t('operatorTaskDetail.phase.document');
    default: return phase;
  }
}

function nextActionLabel(t: Translator, action: AiOperatorTaskNextAction): string {
  switch (action) {
    case 'approve_in_inbox': return t('operatorTaskDetail.nextAction.approveInInbox');
    case 'answer_question': return t('operatorTaskDetail.nextAction.answerQuestion');
    case 'waiting_for_device': return t('operatorTaskDetail.nextAction.waitingForDevice');
    case 'waiting_for_maintenance_window': return t('operatorTaskDetail.nextAction.waitingForMaintenanceWindow');
    case 'waiting_for_verification_window': return t('operatorTaskDetail.nextAction.waitingForVerificationWindow');
    case 'waiting_for_execution': return t('operatorTaskDetail.nextAction.waitingForExecution');
    case 'queued': return t('operatorTaskDetail.nextAction.queued');
    case 'in_progress': return t('operatorTaskDetail.nextAction.inProgress');
    case 'paused': return t('operatorTaskDetail.nextAction.paused');
    case 'stopping': return t('operatorTaskDetail.nextAction.stopping');
    case 'handed_off': return t('operatorTaskDetail.nextAction.handedOff');
    case 'none': return t('operatorTaskDetail.nextAction.none');
    default: return action;
  }
}

/**
 * "Approve in Approvals" opens the card itself: `/approvals#intent-<id>` using
 * the intent the task is waiting on (`waitDependency`, set for plan and
 * single-operation approvals alike), falling back to the pending plan
 * approval, else the Approvals page.
 */
function approvalsHref(task: AiOperatorTaskDto): string {
  const id = task.waitDependency?.kind === 'intent'
    ? task.waitDependency.id
    : task.plan?.find((p) => p.state === 'pending' && p.intentId)?.intentId;
  return id ? `/approvals#intent-${encodeURIComponent(id)}` : '/approvals';
}

function dispatchStateLabel(t: Translator, state: AiOperatorOperationDispatchState): string {
  switch (state) {
    case 'reserved': return t('operatorTaskDetail.dispatchState.reserved');
    case 'dispatched': return t('operatorTaskDetail.dispatchState.dispatched');
    case 'dispatch_failed': return t('operatorTaskDetail.dispatchState.dispatchFailed');
    case 'cancelled': return t('operatorTaskDetail.dispatchState.cancelled');
    case 'abandoned': return t('operatorTaskDetail.dispatchState.abandoned');
    default: return state;
  }
}

function resultStateLabel(t: Translator, state: AiOperatorOperationResultState): string {
  switch (state) {
    case 'pending': return t('operatorTaskDetail.resultState.pending');
    case 'succeeded': return t('operatorTaskDetail.resultState.succeeded');
    case 'failed': return t('operatorTaskDetail.resultState.failed');
    case 'unknown': return t('operatorTaskDetail.resultState.unknown');
    case 'superseded': return t('operatorTaskDetail.resultState.superseded');
    default: return state;
  }
}

function outcomeLabel(t: Translator, outcome: AiOperatorTaskOutcome): string {
  switch (outcome) {
    case 'verified_resolved': return t('operatorTaskDetail.outcome.verifiedResolved');
    case 'investigation_complete': return t('operatorTaskDetail.outcome.investigationComplete');
    case 'report_delivered': return t('operatorTaskDetail.outcome.reportDelivered');
    case 'no_action_needed': return t('operatorTaskDetail.outcome.noActionNeeded');
    case 'trial_complete': return t('operatorTaskDetail.outcome.trialComplete');
    case 'unresolved': return t('operatorTaskDetail.outcome.unresolved');
    case 'unknown_effect': return t('operatorTaskDetail.outcome.unknownEffect');
    default: return outcome;
  }
}

/** With its gaps, so that a banner is not drawn anew when one above it goes away; none at all when all are gaps. */
const withBanners = (banners: ReactNode[]): ReactNode[] => (banners.some(Boolean) ? banners : []);

export default function OperatorTaskDetail({ taskId }: OperatorTaskDetailProps) {
  // Keyed: nothing of one task passes to the next.
  return <OperatorTaskRecord key={taskId} taskId={taskId} />;
}

function OperatorTaskRecord({ taskId }: OperatorTaskDetailProps) {
  const { t } = useTranslation('aiOperator');
  const [task, setTask] = useState<AiOperatorTaskDto | null>(null);
  const [status, setStatus] = useState<RecordStatus>('loading');
  // When the shown task was read, and whether an update failed since.
  const [readAt, setReadAt] = useState<string | null>(null);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const { can } = usePermissions();
  const [panel, setPanel] = useHashState<Panel>('steps', (hash) => {
    const v = readHashParam(hash, 'panel');
    return (PANELS as readonly string[]).includes(v ?? '') ? (v as Panel) : undefined;
  });
  const selectPanel = (next: Panel) => {
    setPanel(next);
    writeHashParam('panel', next);
  };

  // Monotonic request id + mount guard.
  const requestIdRef = useRef(0);
  const mountedRef = useRef(true);
  const updatingRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  /** `silent`: an update of the shown task, which stays on screen when it gets no answer. */
  const load = useCallback(async (silent = false) => {
    // One at a time: a slow update would otherwise be dropped at every tick.
    if (silent && updatingRef.current) return;
    updatingRef.current = silent;
    requestIdRef.current += 1;
    const requestId = requestIdRef.current;
    const isCurrent = () => mountedRef.current && requestId === requestIdRef.current;
    const fail = (failure: LoadError | null) => {
      if (!failure) return; // an ended session: the auth redirect is on its way
      // 403 and 404 are the server's answer about this task, so it goes from the screen.
      const refused = failure.kind === 'notFound' || failure.kind === 'forbidden';
      if (silent && !refused) {
        setRefreshFailed(true);
        return;
      }
      setTask(null);
      setStatus(failure);
    };
    if (!silent) setStatus('loading');
    try {
      const response = await fetchWithAuth(`/ai/operator/tasks/${taskId}`);
      if (!isCurrent()) return;
      if (!response.ok) {
        fail(loadErrorFromStatus(response.status));
        return;
      }
      const body = (await response.json()) as { data?: AiOperatorTaskDto };
      if (!isCurrent()) return;
      if (!body.data) {
        fail({ kind: 'error', retryable: true });
        return;
      }
      setTask(body.data);
      setStatus('ready');
      setReadAt(new Date().toISOString());
      setRefreshFailed(false);
    } catch (err) {
      if (!isCurrent()) return;
      console.error('[operator-task-detail] load failed', taskId, err);
      fail(loadErrorFromThrown(err));
    } finally {
      if (requestId === requestIdRef.current) updatingRef.current = false;
    }
  }, [taskId]);

  useEffect(() => {
    void load();
  }, [load]);

  const unfinished = task !== null && isTaskUnfinished(task.state);
  useEffect(() => {
    if (!unfinished) return undefined;
    const interval = setInterval(() => {
      if (document.visibilityState === 'visible') void load(true);
    }, TASK_REFRESH_MS);
    return () => clearInterval(interval);
  }, [unfinished, load]);

  const header = (shown: AiOperatorTaskDto): RecordHeaderSpec<AiOperatorTaskDto> => ({
    title: shown.objective,
    testIds: { scopeBadge: 'operator-task-org' },
    status: { label: taskStateLabel(t, shown.state), role: STATE_ROLE[shown.state] ?? 'neutral', testId: 'operator-task-state' },
    scope: { orgId: shown.orgId },
    facts: [
      <p className="min-w-0 basis-full text-sm [overflow-wrap:anywhere]">
        <a href={taskAgentHref(shown.agent.id)} className="underline decoration-border underline-offset-4 hover:decoration-current">
          {t('operatorTaskDetail.agent', { name: shown.agent.name })}
        </a>
      </p>,
      <div className="min-w-0 basis-full pt-2">
        <RecordFacts facts={taskFacts(t, shown, can('tickets', 'read'))} />
      </div>,
    ],
    banners: withBanners([
      // Not the layout's own notice: this one says how old the task on screen is.
      refreshFailed && readAt && (
        <ReadFailed
          variant="warning"
          message={t('operatorTaskDetail.refreshFailed', { time: formatDateTime(readAt) })}
          onRetry={() => load(true)}
          testId="operator-task-refresh-failed"
          retryTestId="operator-task-refresh-retry"
        />
      ),
      (shown.outcome || shown.handoffSummary) && <TaskOutcome task={shown} />,
    ]),
    actions: [],
  });

  const tabs = (shown: AiOperatorTaskDto): RecordTab<AiOperatorTaskDto>[] => [
    {
      id: 'steps',
      label: t('taskPanels.tabs.steps'),
      icon: null,
      render: (x) => (
        <div className="space-y-6">
          <OperatorTaskSteps task={x} />
          <TaskOperations operations={x.operations} />
          <TaskRuns runs={x.runs} />
        </div>
      ),
    },
    { id: 'plan', label: t('taskPanels.tabs.plan'), icon: null, render: (x) => <OperatorTaskPlan plan={x.plan} /> },
    {
      id: 'events',
      label: t('taskPanels.tabs.events'),
      icon: null,
      render: (x) => <OperatorTaskEvents events={x.events} workflowKey={x.workflowKey} />,
    },
    ...((shown.accounts ?? []).length > 0
      ? [{
          id: 'accounts',
          label: t('taskPanels.tabs.accounts'),
          icon: null,
          render: (x) => <OperatorTaskAccounts accounts={x.accounts ?? []} />,
        } satisfies RecordTab<AiOperatorTaskDto>]
      : []),
  ];

  return (
    <RecordPage<AiOperatorTaskDto>
      // There is no link kind for a task; the header reads the kind only for an organization's own record.
      kind="policy"
      id={taskId}
      object={t('operatorTaskDetail.object')}
      home={{ href: TASKS_HREF, label: t('operatorTaskDetail.back') }}
      copy={{ errorTitle: t('operatorTaskDetail.errors.load') }}
      notFoundDetail={async () => <p>{t('operatorTaskDetail.notFound.description')}</p>}
      testId="operator-task"
      record={task}
      status={status}
      reload={(opts) => load(opts?.silent)}
      // `#panel=`, which the page reads and writes itself: the key keeps the others of the address.
      activeTab={panel}
      onTabChange={(id) => selectPanel(id as Panel)}
      breadcrumbs={(shown) => [{ label: t('common:nav.aiTasks'), href: TASKS_HREF }, { label: shown.objective }]}
      header={header}
      tabs={tabs}
      tabIdPrefix="task-panel-tab-"
    />
  );
}

function taskFacts(t: TFunction<'aiOperator'>, task: AiOperatorTaskDto, mayReadTickets: boolean): RecordFact[] {
  // A contact-targeted task (W06) has no inline device target; name its contact.
  const contactTarget = task.targets.find((x) => x.targetKind === 'contact');
  const target = task.target.deviceId
    ? <EntityLink kind="device" id={task.target.deviceId} name={task.target.label ?? t('common:labels.device')} />
    : contactTarget?.label ?? t('operatorTaskDetail.target.none');
  const ticket = mayReadTickets ? task.targets.find((x) => x.targetKind === 'ticket' && x.ticketId && !x.detachedAt) : undefined;
  // Wisp W07 (#9920, spec §13) — a task admitted under a Wisp grant names the
  // person whose authority it runs under. Null for every other task.
  const wispProvenance = readWispProvenance(task);
  const facts: Array<RecordFact | false | null | undefined | ''> = [
    { id: 'target', label: t('operatorTaskDetail.target.label'), value: target, testId: 'operator-task-target' },
    { id: 'origin', label: t('operatorTaskDetail.origin.label'), value: originKindLabel(t, task.originKind) },
    ticket?.ticketId && {
      id: 'ticket',
      label: t('operatorTaskDetail.origin.ticket'),
      value: <EntityLink kind="ticket" id={ticket.ticketId} name={ticket.label || t('taskPanels.steps.openTicket')} />,
      testId: 'operator-task-ticket',
    },
    wispProvenance && {
      id: 'wisp',
      label: t('operatorTaskDetail.requestedBy'),
      value: t('operatorTaskDetail.wispFor', { name: wispGrantorLabel(wispProvenance) }),
      testId: 'operator-task-wisp',
    },
    task.phase && { id: 'phase', label: t('operatorTaskDetail.phase.label'), value: phaseLabel(t, task.phase) },
    task.waitReason && { id: 'wait', label: t('operatorTaskDetail.waitReason.label'), value: waitReasonLabel(t, task.waitReason) },
    {
      id: 'next',
      label: t('operatorTaskDetail.nextAction.label'),
      value: task.nextAction === 'approve_in_inbox' ? (
        <a href={approvalsHref(task)} className="text-primary underline underline-offset-2 hover:no-underline">
          {nextActionLabel(t, task.nextAction)}
        </a>
      ) : nextActionLabel(t, task.nextAction),
      testId: 'operator-task-next-action',
    },
    {
      id: 'deadline',
      label: t('operatorTaskDetail.deadline.label'),
      value: task.deadlineAt ? formatDateTime(task.deadlineAt) : t('operatorTaskDetail.deadline.none'),
    },
  ];
  return facts.filter((fact): fact is RecordFact => Boolean(fact));
}

/** How the task ended, and what it leaves to a person. */
function TaskOutcome({ task }: { task: AiOperatorTaskDto }) {
  const { t } = useTranslation('aiOperator');
  return (
    <div className="space-y-2 rounded-md border p-4 [overflow-wrap:anywhere]" data-testid="operator-task-outcome">
      {task.outcome && (
        <p className="text-sm">
          <span className="font-medium">{t('operatorTaskDetail.outcome.label')}: </span>
          {outcomeLabel(t, task.outcome)}
          {task.outcomeDetail ? ` — ${task.outcomeDetail}` : ''}
        </p>
      )}
      {task.handoffSummary && (
        <p className="text-sm">
          <span className="font-medium">{t('operatorTaskDetail.handoffSummary.label')}: </span>
          {task.handoffSummary}
        </p>
      )}
    </div>
  );
}

function TaskOperations({ operations }: Pick<AiOperatorTaskDto, 'operations'>) {
  const { t } = useTranslation('aiOperator');
  return (
    <section>
      <h2 className="mb-2 text-sm font-semibold">{t('operatorTaskDetail.operations.heading')}</h2>
      {operations.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid="operator-task-operations-empty">
          {t('operatorTaskDetail.operations.empty')}
        </p>
      ) : (
        <ul className="divide-y rounded-md border" data-testid="operator-task-operations-list">
          {operations.map((op) => (
            <li
              key={`${op.operationKey}-${op.attemptOrdinal}`}
              data-testid={`operator-task-operation-${op.operationKey}`}
              className="flex flex-wrap items-center gap-2 px-3 py-2 text-sm"
            >
              <span className="min-w-0 break-all font-mono text-xs text-muted-foreground">{op.operationKey}</span>
              <span>{t('operatorTaskDetail.operations.attempt', { n: op.attemptOrdinal })}</span>
              <span className="ml-auto">{dispatchStateLabel(t, op.dispatchState)}</span>
              <span>{resultStateLabel(t, op.resultState)}</span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function TaskRuns({ runs }: Pick<AiOperatorTaskDto, 'runs'>) {
  const { t } = useTranslation('aiOperator');
  return (
    <section>
      <h2 className="mb-2 text-sm font-semibold">{t('operatorTaskDetail.runs.heading')}</h2>
      {runs.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid="operator-task-runs-empty">
          {t('operatorTaskDetail.runs.empty')}
        </p>
      ) : (
        <ul className="divide-y rounded-md border" data-testid="operator-task-runs-list">
          {runs.map((run, i) => (
            <li key={run.id}>
              <a
                href={`/ai-agents/runs/${run.id}`}
                data-testid={`operator-task-run-${run.id}`}
                className="flex items-center gap-2 px-3 py-2 text-sm hover:bg-muted/50"
              >
                {/* The server sends the newest first. */}
                <span className="font-medium">{t('operatorTaskDetail.runs.numbered', { number: runs.length - i })}</span>
                <span>{t(/* i18n-dynamic */ `settings:aiAgentsPage.runs.statuses.${run.status}`, { defaultValue: run.status })}</span>
              </a>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
