/**
 * AI Operator task detail page (Wave W07 of #5205, read-only side). Mirrors
 * `RunDetailPage`'s fetch/loading/error/not-found state machine
 * (`requestIdRef`/`mountedRef`, monotonic per-request guard) — see that
 * file's `load()` for the exact pattern this copies.
 *
 * Read-only: no delegate/approve/answer controls here. Those need a
 * `runAction`-wrapped mutation, which is out of scope for this wave.
 */
// TODO(W08): delegate/answer actions land in a later wave

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { fetchWithAuth } from '../../stores/auth';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { EmptyState } from '../shared/EmptyState';
import type {
  AiOperatorOperationDispatchState,
  AiOperatorOperationResultState,
  AiOperatorTaskDto,
  AiOperatorTaskNextAction,
  AiOperatorTaskOriginKind,
  AiOperatorTaskOutcome,
  AiOperatorTaskPhase,
} from '@breeze/shared';
import { usePermissions } from '@/lib/permissions';
import { OrgNameLink } from '../aiAgents/OrgNameLink';
import { EntityLink } from '../shared/EntityLink';
import { OverflowTabs, overflowPanelId, overflowTabId } from '../shared/OverflowTabs';
import { PageHeader } from '../shared/PageHeader';
import ReadFailed from '../shared/ReadFailed';
import { isTaskUnfinished, taskAgentHref, taskStateLabel, TASK_REFRESH_MS, waitReasonLabel } from './operatorTaskLabels';
import { usePageItemName } from '../layout/usePageItemName';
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
const TAB_PREFIX = 'task-panel-tab-';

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

export default function OperatorTaskDetail({ taskId }: OperatorTaskDetailProps) {
  const { t } = useTranslation('aiOperator');
  const [task, setTask] = useState<AiOperatorTaskDto | null>(null);
  const [loading, setLoading] = useState(true);
  // Boolean, not the translated string — keeps `t` out of `load`'s deps (a
  // translated-string dependency re-fires the fetch when a non-English
  // locale finishes loading; review fix, PR #5254). Matches
  // OperatorTaskActivityFeed's `error` state shape.
  const [error, setError] = useState(false);
  const [notFound, setNotFound] = useState(false);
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

  // Monotonic request id + mount guard — same pattern as RunDetailPage's
  // `load()`/`requestIdRef`/`mountedRef`.
  const requestIdRef = useRef(0);
  const mountedRef = useRef(true);
  const updatingRef = useRef<string | null>(null);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  /** `silent`: an update of the shown task, which stays on screen when it fails. */
  const load = useCallback(async (id: string, silent = false) => {
    // One at a time: a slow update would otherwise be dropped at every tick.
    if (silent && updatingRef.current === id) return;
    updatingRef.current = silent ? id : null;
    requestIdRef.current += 1;
    const requestId = requestIdRef.current;
    const fail = () => (silent ? setRefreshFailed(true) : setError(true));
    if (!silent) {
      setLoading(true);
      setError(false);
      setNotFound(false);
    }
    try {
      const response = await fetchWithAuth(`/ai/operator/tasks/${id}`);
      if (!mountedRef.current || requestId !== requestIdRef.current) return;
      if (response.status === 404) {
        setNotFound(true);
        setTask(null);
        return;
      }
      if (!response.ok) {
        fail();
        return;
      }
      const body = (await response.json()) as { data?: AiOperatorTaskDto };
      if (!mountedRef.current || requestId !== requestIdRef.current) return;
      if (!body.data) {
        fail();
        return;
      }
      setTask(body.data);
      setReadAt(new Date().toISOString());
      setRefreshFailed(false);
    } catch (err) {
      if (!mountedRef.current || requestId !== requestIdRef.current) return;
      console.error('[operator-task-detail] load failed', id, err);
      fail();
    } finally {
      if (requestId === requestIdRef.current) updatingRef.current = null;
      if (mountedRef.current && requestId === requestIdRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load(taskId);
  }, [taskId, load]);

  const unfinished = task !== null && isTaskUnfinished(task.state);
  useEffect(() => {
    if (!unfinished) return undefined;
    const interval = setInterval(() => {
      if (document.visibilityState === 'visible') void load(taskId, true);
    }, TASK_REFRESH_MS);
    return () => clearInterval(interval);
  }, [unfinished, taskId, load]);

  usePageItemName(task?.objective);

  if (loading) {
    return (
      <p className="text-sm text-muted-foreground" data-testid="operator-task-loading">
        {t('operatorTaskDetail.loading')}
      </p>
    );
  }

  if (notFound) {
    return (
      <EmptyState
        testId="operator-task-not-found"
        title={t('operatorTaskDetail.notFound.title')}
        description={t('operatorTaskDetail.notFound.description')}
      />
    );
  }

  if (error || !task) {
    return (
      <div data-testid="operator-task-error" className="rounded-lg border border-destructive/40 bg-destructive/10 p-6 text-center">
        <p className="text-sm text-destructive">{t('operatorTaskDetail.errors.load')}</p>
        <button
          type="button"
          onClick={() => void load(taskId)}
          className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
        >
          {t('common:actions.retry')}
        </button>
      </div>
    );
  }

  // A contact-targeted task (W06) has no inline device target; name its contact.
  const contactTarget = task.targets.find((x) => x.targetKind === 'contact');
  const target = task.target.deviceId
    ? <EntityLink kind="device" id={task.target.deviceId} name={task.target.label ?? t('common:labels.device')} />
    : contactTarget?.label ?? t('operatorTaskDetail.target.none');
  const ticket = can('tickets', 'read')
    ? task.targets.find((x) => x.targetKind === 'ticket' && x.ticketId && !x.detachedAt)
    : undefined;
  const panelLabel = (p: Panel) => (p === 'steps'
    ? t('taskPanels.tabs.steps')
    : p === 'plan' ? t('taskPanels.tabs.plan')
      : p === 'accounts' ? t('taskPanels.tabs.accounts') : t('taskPanels.tabs.events'));
  const accounts = task.accounts ?? [];
  const panels = PANELS.filter((p) => p !== 'accounts' || accounts.length > 0);
  const shownPanel: Panel = panels.includes(panel) ? panel : 'steps';
  // Wisp W07 (#9920, spec §13) — a task admitted under a Wisp grant names the
  // person whose authority it runs under. Null for every other task.
  const wispProvenance = readWispProvenance(task);

  return (
    <div className="space-y-6">
      {refreshFailed && readAt && (
        <ReadFailed
          variant="warning"
          message={t('operatorTaskDetail.refreshFailed', { time: formatDateTime(readAt) })}
          onRetry={() => load(taskId, true)}
          testId="operator-task-refresh-failed"
          retryTestId="operator-task-refresh-retry"
        />
      )}
      <PageHeader
        title={task.objective}
        description={(
          <a href={taskAgentHref(task.agent.id)} className="text-sm underline underline-offset-4 decoration-border hover:decoration-current">
            {t('operatorTaskDetail.agent', { name: task.agent.name })}
          </a>
        )}
      />

      <dl className="grid grid-cols-2 gap-x-6 gap-y-3 text-sm sm:grid-cols-3">
        <div>
          <dt className="text-xs uppercase text-muted-foreground">{t('operatorTaskDetail.target.label')}</dt>
          <dd data-testid="operator-task-target">{target}</dd>
        </div>
        <div>
          <dt className="text-xs uppercase text-muted-foreground">{t('common:labels.organization')}</dt>
          <dd data-testid="operator-task-org"><OrgNameLink orgId={task.orgId} /></dd>
        </div>
        <div>
          <dt className="text-xs uppercase text-muted-foreground">{t('operatorTaskDetail.origin.label')}</dt>
          <dd>{originKindLabel(t, task.originKind)}</dd>
        </div>
        {ticket?.ticketId && (
          <div>
            <dt className="text-xs uppercase text-muted-foreground">{t('operatorTaskDetail.origin.ticket')}</dt>
            <dd data-testid="operator-task-ticket">
              <EntityLink kind="ticket" id={ticket.ticketId} name={ticket.label || t('taskPanels.steps.openTicket')} />
            </dd>
          </div>
        )}
        {wispProvenance && (
          <div>
            <dt className="text-xs uppercase text-muted-foreground">{t('operatorTaskDetail.requestedBy')}</dt>
            <dd data-testid="operator-task-wisp">
              {t('operatorTaskDetail.wispFor', { name: wispGrantorLabel(wispProvenance) })}
            </dd>
          </div>
        )}
        <div>
          <dt className="text-xs uppercase text-muted-foreground">{t('operatorTaskDetail.state.label')}</dt>
          <dd>
            <span
              data-testid="operator-task-state"
              className="inline-flex items-center rounded-md border px-1.5 py-0.5 text-xs font-medium"
            >
              {taskStateLabel(t, task.state)}
            </span>
            {task.phase && <span className="ml-2 text-muted-foreground">{phaseLabel(t, task.phase)}</span>}
          </dd>
        </div>
        {task.waitReason && (
          <div>
            <dt className="text-xs uppercase text-muted-foreground">{t('operatorTaskDetail.waitReason.label')}</dt>
            <dd>{waitReasonLabel(t, task.waitReason)}</dd>
          </div>
        )}
        <div>
          <dt className="text-xs uppercase text-muted-foreground">{t('operatorTaskDetail.nextAction.label')}</dt>
          <dd data-testid="operator-task-next-action">
            {task.nextAction === 'approve_in_inbox' ? (
              <a href={approvalsHref(task)} className="text-primary underline underline-offset-2 hover:no-underline">
                {nextActionLabel(t, task.nextAction)}
              </a>
            ) : (
              nextActionLabel(t, task.nextAction)
            )}
          </dd>
        </div>
        <div>
          <dt className="text-xs uppercase text-muted-foreground">{t('operatorTaskDetail.deadline.label')}</dt>
          <dd>{task.deadlineAt ? formatDateTime(task.deadlineAt) : t('operatorTaskDetail.deadline.none')}</dd>
        </div>
      </dl>

      {(task.outcome || task.handoffSummary) && (
        <div className="space-y-2 rounded-md border p-4" data-testid="operator-task-outcome">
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
      )}

      <div className="space-y-3">
        <OverflowTabs
          tabs={panels.map((p) => ({ id: p, label: panelLabel(p), icon: null }))}
          activeTab={shownPanel}
          onTabChange={(id) => selectPanel(id as Panel)}
          ariaLabel={t('taskPanels.tabsLabel')}
          testIdPrefix={TAB_PREFIX}
        />
        <div role="tabpanel" id={overflowPanelId(shownPanel, TAB_PREFIX)} aria-labelledby={overflowTabId(shownPanel, TAB_PREFIX)}>
          {shownPanel === 'steps' && <OperatorTaskSteps task={task} />}
          {shownPanel === 'plan' && <OperatorTaskPlan plan={task.plan} />}
          {shownPanel === 'events' && <OperatorTaskEvents events={task.events} workflowKey={task.workflowKey} />}
          {shownPanel === 'accounts' && <OperatorTaskAccounts accounts={accounts} />}
        </div>
      </div>

      <div>
        <h3 className="mb-2 text-sm font-semibold">{t('operatorTaskDetail.operations.heading')}</h3>
        {task.operations.length === 0 ? (
          <p className="text-sm text-muted-foreground" data-testid="operator-task-operations-empty">
            {t('operatorTaskDetail.operations.empty')}
          </p>
        ) : (
          <ul className="divide-y rounded-md border" data-testid="operator-task-operations-list">
            {task.operations.map((op) => (
              <li
                key={`${op.operationKey}-${op.attemptOrdinal}`}
                data-testid={`operator-task-operation-${op.operationKey}`}
                className="flex flex-wrap items-center gap-2 px-3 py-2 text-sm"
              >
                <span className="font-mono text-xs text-muted-foreground">{op.operationKey}</span>
                <span>{t('operatorTaskDetail.operations.attempt', { n: op.attemptOrdinal })}</span>
                <span className="ml-auto">{dispatchStateLabel(t, op.dispatchState)}</span>
                <span>{resultStateLabel(t, op.resultState)}</span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div>
        <h3 className="mb-2 text-sm font-semibold">{t('operatorTaskDetail.runs.heading')}</h3>
        {task.runs.length === 0 ? (
          <p className="text-sm text-muted-foreground" data-testid="operator-task-runs-empty">
            {t('operatorTaskDetail.runs.empty')}
          </p>
        ) : (
          <ul className="divide-y rounded-md border" data-testid="operator-task-runs-list">
            {task.runs.map((run, i) => (
              <li key={run.id}>
                <a
                  href={`/ai-agents/runs/${run.id}`}
                  data-testid={`operator-task-run-${run.id}`}
                  className="flex items-center gap-2 px-3 py-2 text-sm hover:bg-muted/50"
                >
                  {/* The server sends the newest first. */}
                  <span className="font-medium">{t('operatorTaskDetail.runs.numbered', { number: task.runs.length - i })}</span>
                  <span>{t(/* i18n-dynamic */ `settings:aiAgentsPage.runs.statuses.${run.status}`, { defaultValue: run.status })}</span>
                </a>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
