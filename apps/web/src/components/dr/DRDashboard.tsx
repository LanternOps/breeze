import { useCallback, useMemo, useState } from 'react';
import { usePageHistory } from '@/lib/usePageHistory';
import {
  ClipboardList,
  Eye,
  FilePenLine,
  Loader2,
  PlayCircle,
  Plus,
  RefreshCw,
  TimerReset,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { useHashState } from '@/lib/useHashState';
import { PageHeader } from '../shared/PageHeader';
import { ErrorState, MissingValue, StateRegion } from '../shared/states';
import { DRExecuteDialog } from './DRExecuteDialog';
import DRExecutionView from './DRExecutionView';
import DRPlanEditor from './DRPlanEditor';
import MaturityBadge from '../shared/MaturityBadge';
import { MATURITY_BANNER_CLASS, MATURITY_BANNER_TEXT_CLASS } from '../shared/maturityBadgeStyles';
import { useTranslation } from 'react-i18next';
import { OrgRequiredGate } from '../shared/OrgRequiredGate';
import { useDrDashboardData, type DRPlan } from './useDrDashboardData';
import '../../lib/i18n';

type DRTab = 'plans' | 'executions';

// #6496: `formatDateTime` with no style options falls back to the runtime's
// default `toLocaleString`, which on en-US renders the short numeric date
// (9/20/2026, 8:15:17 PM) — not the app's own long format used everywhere
// else (Sep 20, 2026, 02:08 PM).
function formatDate(value: string | null): string {
  return formatDateTime(value, {
    fallback: '-',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function formatDuration(startedAt: string | null, completedAt: string | null): string {
  if (!startedAt) return '-';
  const start = new Date(startedAt).getTime();
  const end = completedAt ? new Date(completedAt).getTime() : Date.now();
  const totalMinutes = Math.max(0, Math.round((end - start) / 60000));
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${hours}h ${minutes}m`;
}

function statusBadge(status: string) {
  const normalized = status.toLowerCase();
  if (normalized === 'active' || normalized === 'completed') {
    return <span className="rounded-full bg-success/10 px-2.5 py-1 text-xs font-medium text-success">{status}</span>;
  }
  if (normalized === 'running' || normalized === 'pending') {
    return (
      <span className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2.5 py-1 text-xs font-medium text-primary">
        {normalized === 'running' && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
        {status}
      </span>
    );
  }
  if (normalized === 'failed' || normalized === 'archived' || normalized === 'aborted') {
    return <span className="rounded-full bg-destructive/10 px-2.5 py-1 text-xs font-medium text-destructive">{status}</span>;
  }
  return <span className="rounded-full bg-muted px-2.5 py-1 text-xs font-medium text-muted-foreground">{status}</span>;
}

function DRDashboardInner() {
  usePageHistory();
  const { t } = useTranslation('backup');
  // SSR-safe hash tab (#2421): starts at the default, adopts the hash post-mount.
  const [activeTab, setActiveTab] = useHashState<DRTab>('plans', (h) => (h === 'executions' ? 'executions' : undefined));
  const {
    plans: planRead, planSizes, executions: executionRead, more, loading,
    fetchPlans, fetchExecutions, refreshAll, loadMoreExecutions,
  } = useDrDashboardData();
  const plans = planRead.data;
  const executions = executionRead.data;
  const [planEditorOpen, setPlanEditorOpen] = useState(false);
  const [editingPlanId, setEditingPlanId] = useState<string | null>(null);
  const [executionViewId, setExecutionViewId] = useState<string | null>(null);
  const [executionPlan, setExecutionPlan] = useState<DRPlan | null>(null);

  // Stable: a new callback on every render would restart the timer of the open view.
  const refreshBehindView = useCallback(() => {
    void fetchExecutions();
    void fetchPlans();
  }, [fetchExecutions, fetchPlans]);

  const planNames = useMemo(
    () =>
      (plans ?? []).reduce<Record<string, string>>((accumulator, plan) => {
        accumulator[plan.id] = plan.name;
        return accumulator;
      }, {}),
    [plans]
  );

  const tabs: Array<{ id: DRTab; label: string; icon: typeof ClipboardList }> = [
    { id: 'plans', label: 'Plans', icon: ClipboardList },
    { id: 'executions', label: 'Executions', icon: TimerReset },
  ];

  if (loading) {
    return (
      <div className="flex items-center justify-center py-16">
        <div className="text-center">
          <div className="mx-auto h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
          <p className="mt-4 text-sm text-muted-foreground">{t('dRDashboard.loadingDisasterRecovery')}</p>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Text-only notice: the heading badge below is this screen's one Beta marker. */}
      <div data-testid="dr-early-access-notice" className={MATURITY_BANNER_CLASS}>
        <p className={MATURITY_BANNER_TEXT_CLASS}>{"Disaster Recovery orchestration is in early access. DR plans, recovery groups, and rehearsal executions are functional but should be thoroughly tested in a non-production environment before relying on them for actual disaster recovery."}</p>
      </div>
      <PageHeader
        title={t('dRDashboard.disasterRecovery')}
        badge={<MaturityBadge feature="dr_plans" />}
        description={t('dRDashboard.buildRecoveryPlansLaunchRehearsalsAndTrackLive')}
        actions={
          <>
            <button
              type="button"
              onClick={() => void refreshAll()}
              className="inline-flex items-center gap-2 rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted"
            >
              <RefreshCw className="h-4 w-4" />
              {t('dRDashboard.refresh')}
            </button>
            <button
              type="button"
              onClick={() => {
                setEditingPlanId(null);
                setPlanEditorOpen(true);
              }}
              className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
            >
              <Plus className="h-4 w-4" />
              {t('dRDashboard.createPlan')}
            </button>
          </>
        }
      />

      <div className="flex gap-1 border-b">
        {tabs.map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => {
              setActiveTab(tab.id);
              window.location.hash = tab.id === 'plans' ? '' : tab.id;
            }}
            className={cn(
              'inline-flex items-center gap-2 border-b-2 px-4 py-2 text-sm font-medium transition-colors',
              activeTab === tab.id
                ? 'border-primary text-primary'
                : 'border-transparent text-muted-foreground hover:text-foreground'
            )}
          >
            <tab.icon className="h-4 w-4" />
            {tab.label}
          </button>
        ))}
      </div>

      <StateRegion label={activeTab === 'plans' ? 'Plans' : 'Executions'} className="space-y-6">
        {activeTab === 'plans' && planRead.error && (
          <ErrorState
            testId={plans ? 'dr-plans-stale' : 'dr-plans-load-failed'}
            title={plans ? t('dRDashboard.plansStale', { time: formatDate(planRead.readAt) }) : t('dRDashboard.plansLoadFailed')}
            message={planRead.error.message}
            onRetry={planRead.error.retryable ? () => void fetchPlans() : undefined}
          />
        )}

        {activeTab === 'plans' && plans?.some((plan) => planSizes[plan.id] === null) && (
          <ErrorState
            testId="dr-plan-groups-failed"
            title={t('dRDashboard.someGroupsUnread')}
            onRetry={() => void fetchPlans()}
          />
        )}

        {activeTab === 'plans' && plans && (
          <div className="overflow-x-auto rounded-lg border">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b bg-muted/50">
                  <th className="px-4 py-3 text-left font-medium">{t('dRDashboard.name')}</th>
                  <th className="px-4 py-3 text-left font-medium">{t('dRDashboard.status')}</th>
                  <th className="px-4 py-3 text-left font-medium">{t('dRDashboard.rpoRto')}</th>
                  <th className="px-4 py-3 text-right font-medium">{t('dRDashboard.groups')}</th>
                  <th className="px-4 py-3 text-left font-medium">{t('dRDashboard.updated')}</th>
                  <th className="px-4 py-3 text-right font-medium">{t('dRDashboard.actions')}</th>
                </tr>
              </thead>
              <tbody>
                {plans.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="px-4 py-10 text-center text-muted-foreground">
                      {t('dRDashboard.noRecoveryPlansYetCreateAPlanTo')} </td>
                  </tr>
                ) : (
                  plans.map((plan) => (
                    <tr key={plan.id} className="border-b last:border-0 hover:bg-muted/30">
                      <td className="px-4 py-3">
                        <div className="font-medium text-foreground">{plan.name}</div>
                        {plan.description && <div className="max-w-[320px] truncate text-xs text-muted-foreground">{plan.description}</div>}
                      </td>
                      <td className="px-4 py-3">{statusBadge(plan.status)}</td>
                      <td className="px-4 py-3 text-muted-foreground">
                        {plan.rpoTargetMinutes ?? '—'}{t('dRDashboard.m')} {plan.rtoTargetMinutes ?? '—'}{t('dRDashboard.m2')} </td>
                      <td className="px-4 py-3 text-right font-medium text-foreground" data-testid="dr-plan-group-count">
                        {planSizes[plan.id]?.groups
                          ?? (planSizes[plan.id] === null && <MissingValue reason="notReported" hint={t('dRDashboard.groupsUnread')} />)}
                      </td>
                      <td className="px-4 py-3 text-muted-foreground">{formatDate(plan.updatedAt)}</td>
                      <td className="px-4 py-3">
                        <div className="flex justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => {
                              setEditingPlanId(plan.id);
                              setPlanEditorOpen(true);
                            }}
                            className="inline-flex items-center gap-1 rounded-md border px-2.5 py-1.5 text-xs font-medium hover:bg-muted"
                          >
                            <FilePenLine className="h-3.5 w-3.5" />
                            {t('dRDashboard.edit')} </button>
                          <button
                            type="button"
                            onClick={() => setExecutionPlan(plan)}
                            disabled={plan.status === 'archived'}
                            aria-describedby={plan.status === 'archived' ? `dr-archived-${plan.id}` : undefined}
                            className="inline-flex items-center gap-1 rounded-md bg-primary px-2.5 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            <PlayCircle className="h-3.5 w-3.5" />
                            {t('dRDashboard.execute')} </button>
                        </div>
                        {plan.status === 'archived' && (
                          <p id={`dr-archived-${plan.id}`} className="mt-1 text-right text-xs text-muted-foreground">
                            {t('dRDashboard.archivedCannotExecute')}
                          </p>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}

        {activeTab === 'executions' && executionRead.error && (
          <ErrorState
            testId={executions ? 'dr-executions-stale' : 'dr-executions-load-failed'}
            title={
              executions
                ? t('dRDashboard.executionsStale', { time: formatDate(executionRead.readAt) })
                : t('dRDashboard.executionsLoadFailed')
            }
            message={executionRead.error.message}
            onRetry={executionRead.error.retryable ? () => void fetchExecutions() : undefined}
          />
        )}

        {activeTab === 'executions' && executions && (
          <div className="overflow-x-auto rounded-lg border">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b bg-muted/50">
                  <th className="px-4 py-3 text-left font-medium">{t('dRDashboard.type')}</th>
                  <th className="px-4 py-3 text-left font-medium">{t('dRDashboard.status')}</th>
                  <th className="px-4 py-3 text-left font-medium">{t('dRDashboard.duration')}</th>
                  <th className="px-4 py-3 text-left font-medium">{t('dRDashboard.initiatedBy')}</th>
                  <th className="px-4 py-3 text-left font-medium">{t('dRDashboard.started')}</th>
                  <th className="px-4 py-3 text-right font-medium">{t('dRDashboard.actions')}</th>
                </tr>
              </thead>
              <tbody>
                {executions.rows.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="px-4 py-10 text-center text-muted-foreground">
                      {executions.hasMore ? t('dRDashboard.executionsSearchedInPart') : t('dRDashboard.noDrExecutionsHaveBeenLaunchedYet')}
                    </td>
                  </tr>
                ) : (
                  executions.rows.map((execution) => (
                    <tr key={execution.id} className="border-b last:border-0 hover:bg-muted/30">
                      <td className="px-4 py-3">
                        <div className="font-medium capitalize text-foreground">{execution.executionType}</div>
                        <div className="text-xs text-muted-foreground">{planNames[execution.planId] ?? execution.planId.slice(0, 8)}</div>
                      </td>
                      <td className="px-4 py-3">{statusBadge(execution.status)}</td>
                      <td className="px-4 py-3 text-muted-foreground">{formatDuration(execution.startedAt, execution.completedAt)}</td>
                      <td className="px-4 py-3 text-muted-foreground">
                        {execution.initiatedBy ? execution.initiatedBy.slice(0, 8) : 'System'}
                      </td>
                      <td className="px-4 py-3 text-muted-foreground">{formatDate(execution.startedAt)}</td>
                      <td className="px-4 py-3">
                        <div className="flex justify-end">
                          <button
                            type="button"
                            onClick={() => setExecutionViewId(execution.id)}
                            className="inline-flex items-center gap-1 rounded-md border px-2.5 py-1.5 text-xs font-medium hover:bg-muted"
                          >
                            <Eye className="h-3.5 w-3.5" />
                            {t('dRDashboard.view')} </button>
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        )}

        {activeTab === 'executions' && executions?.hasMore && (
          <div className="space-y-3 text-sm text-muted-foreground">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p>{executions.rows.length > 0 && t('dRDashboard.newestExecutions', { count: executions.rows.length })}</p>
              <button
                type="button"
                onClick={() => void loadMoreExecutions()}
                disabled={more === 'loading'}
                className="inline-flex items-center gap-2 rounded-md border px-3 py-1.5 text-sm font-medium text-foreground hover:bg-muted disabled:opacity-50"
              >
                {more === 'loading' && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
                {t('dRDashboard.loadMore')}
              </button>
            </div>
            {more === 'nothing' && <p role="status">{t('dRDashboard.nothingInThisPart')}</p>}
            {more === 'failed' && (
              <ErrorState
                size="sm"
                testId="dr-executions-more-failed"
                title={t('dRDashboard.moreExecutionsFailed')}
                onRetry={() => void loadMoreExecutions()}
              />
            )}
          </div>
        )}
      </StateRegion>

      <DRPlanEditor
        open={planEditorOpen}
        planId={editingPlanId}
        onClose={() => setPlanEditorOpen(false)}
        onSaved={() => {
          setPlanEditorOpen(false);
          setEditingPlanId(null);
          void refreshAll();
        }}
        // #6382: a partially-applied save keeps the editor open, but the list
        // behind it already holds stale values — refetch without closing.
        onPartialSave={() => {
          void refreshAll();
        }}
      />

      <DRExecutionView
        open={!!executionViewId}
        executionId={executionViewId}
        onClose={() => setExecutionViewId(null)}
        onUpdated={refreshBehindView}
      />

      {executionPlan && (
        <DRExecuteDialog
          key={executionPlan.id}
          plan={executionPlan}
          rehearsalBlockers={planSizes[executionPlan.id]?.rehearsalBlockers}
          onClose={() => setExecutionPlan(null)}
          onStarted={(executionId) => {
            setExecutionPlan(null);
            setActiveTab('executions');
            window.location.hash = 'executions';
            void fetchExecutions();
            if (executionId) setExecutionViewId(executionId);
          }}
        />
      )}
    </div>
  );
}

// The dr APIs are per-organization (they 400 on an org-less request), so the
// gate resolves loading/error/empty/fleet before the data component — with all
// its fetch effects — ever mounts without an org.
export default function DRDashboard() {
  return (
    <OrgRequiredGate>
      <DRDashboardInner />
    </OrgRequiredGate>
  );
}
