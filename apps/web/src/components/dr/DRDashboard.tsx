import { useCallback, useEffect, useMemo, useState } from 'react';
import { ClipboardList, Loader2, Plus, RefreshCw, TimerReset } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useOrgScope } from '@/hooks/useOrgScope';
import { usePermissions } from '@/lib/permissions';
import { usePageHistory } from '@/lib/usePageHistory';
import { EmptyState } from '../shared/EmptyState';
import { FilterSelect } from '../shared/FilterSelect';
import MaturityBadge from '../shared/MaturityBadge';
import { MATURITY_BANNER_CLASS, MATURITY_BANNER_TEXT_CLASS } from '../shared/maturityBadgeStyles';
import { OrgRequiredGate } from '../shared/OrgRequiredGate';
import { overflowPanelId, OverflowTabs, overflowTabId } from '../shared/OverflowTabs';
import { PageHeader } from '../shared/PageHeader';
import { SearchBox } from '../shared/filter/SearchBox';
import { ErrorState, LoadingState, NoMatchState, StateRegion } from '../shared/states';
import { DRArchivePlanDialog } from './DRArchivePlanDialog';
import { DRExecuteDialog } from './DRExecuteDialog';
import DRExecutionView from './DRExecutionView';
import { DRExecutionsTable, isInPart } from './DRExecutionsTable';
import DRPlanEditor from './DRPlanEditor';
import { DRPlansTable } from './DRPlansTable';
import { drStatusLabel, EXECUTION_STATUSES, formatDrDate, PLAN_STATUSES } from './drLabels';
import { forgetOrganizationInAddress, useDrAddress, type DrTab } from './useDrAddress';
import { useDrDashboardData, type DRPlan } from './useDrDashboardData';
import { useWaitingOrder } from './useWaitingOrder';
import '../../lib/i18n';

const TAB_PREFIX = 'dr-tab-';

function DRDashboardInner() {
  usePageHistory();
  const { t } = useTranslation('backup');
  const { can } = usePermissions();
  const canWrite = can('devices', 'write');
  const { address, openTab, openPlanExecutions, openExecution, setFilter } = useDrAddress();
  const activeTab: DrTab = address?.tab ?? 'plans';
  const { search = '', status = '', planId = '' } = address ?? {};
  // On the plans tab the status is one of a plan; the executions stay unfiltered then.
  const {
    plans: planRead, planSizes, soughtPlans, executions: executionRead, more, gaveUp,
    fetchPlans, fetchExecutions, refreshAll, loadMoreExecutions,
  } = useDrDashboardData(address && (activeTab === 'executions' ? { planId, status } : { planId: '', status: '' }));
  const plans = planRead.data;
  const executions = executionRead.data;
  const waitingOrder = useWaitingOrder(address, isInPart(executions));
  const [planEditorOpen, setPlanEditorOpen] = useState(false);
  const [editingPlanId, setEditingPlanId] = useState<string | null>(null);
  const [executionPlan, setExecutionPlan] = useState<DRPlan | null>(null);
  const [archivingPlan, setArchivingPlan] = useState<DRPlan | null>(null);

  // Stable: a new callback on every render would restart the timer of the open view.
  const refreshBehindView = useCallback(() => {
    void fetchExecutions();
    void fetchPlans();
  }, [fetchExecutions, fetchPlans]);

  // The one plan a link to the plans asks for; an id that is none of them narrows nothing.
  const onePlan = plans?.some(({ id }) => id === planId) ? planId : '';
  const shownPlans = useMemo(() => {
    const wanted = search.trim().toLowerCase();
    return (plans ?? []).filter((plan) =>
      (!onePlan || plan.id === onePlan)
      && (!status || plan.status === status)
      && (!wanted || plan.name.toLowerCase().includes(wanted) || !!plan.description?.toLowerCase().includes(wanted)));
  }, [plans, onePlan, search, status]);

  const editPlan = (id: string | null) => {
    setEditingPlanId(id);
    setPlanEditorOpen(true);
  };

  const statusFilter = (statuses: readonly string[]) => (
    <FilterSelect label={t('dRDashboard.status')} value={status} onChange={(event) => setFilter({ status: event.target.value })}>
      <option value="">{t('dRDashboard.allStatuses')}</option>
      {statuses.map((entry) => <option key={entry} value={entry}>{drStatusLabel(t, entry)}</option>)}
    </FilterSelect>
  );

  const planFilter = (
    <FilterSelect
      label={t('dRExecutionView.plan')}
      value={planId}
      onChange={(event) => setFilter({ plan: event.target.value })}
      className="max-w-full sm:max-w-80"
    >
      <option value="">{t('dRDashboard.allPlans')}</option>
      {/* The address may name a plan that is not in the list, or not read yet. */}
      {planId && !plans?.some(({ id }) => id === planId) && <option value={planId}>{planId.slice(0, 8)}</option>}
      {(plans ?? []).map((plan) => <option key={plan.id} value={plan.id}>{plan.name}</option>)}
    </FilterSelect>
  );

  return (
    <div className="space-y-6">
      {/* Text-only notice: the heading badge below is this screen's one Beta marker. */}
      <div data-testid="dr-early-access-notice" className={MATURITY_BANNER_CLASS}>
        <p className={MATURITY_BANNER_TEXT_CLASS}>{t('dRDashboard.earlyAccess')}</p>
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
              <RefreshCw className="h-4 w-4" aria-hidden="true" />
              {t('dRDashboard.refresh')}
            </button>
            {canWrite && (
              <button
                type="button"
                onClick={() => editPlan(null)}
                className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
                {t('dRDashboard.createPlan')}
              </button>
            )}
          </>
        }
      />

      <OverflowTabs
        testIdPrefix={TAB_PREFIX}
        ariaLabel={t('dRDashboard.disasterRecovery')}
        alwaysScroll
        activeTab={activeTab}
        onTabChange={(id) => openTab(id as DrTab)}
        tabs={[
          { id: 'plans', label: t('dRDashboard.plansTab'), icon: <ClipboardList className="h-4 w-4" aria-hidden="true" /> },
          { id: 'executions', label: t('dRDashboard.executionsTab'), icon: <TimerReset className="h-4 w-4" aria-hidden="true" /> },
        ]}
      />

      <div role="tabpanel" id={overflowPanelId(activeTab, TAB_PREFIX)} aria-labelledby={overflowTabId(activeTab, TAB_PREFIX)}>
        {activeTab === 'plans' ? (
          <StateRegion label={t('dRDashboard.plansTab')} className="space-y-6">
            {planRead.error && (
              <ErrorState
                testId={plans ? 'dr-plans-stale' : 'dr-plans-load-failed'}
                title={plans ? t('dRDashboard.plansStale', { time: formatDrDate(planRead.readAt) }) : t('dRDashboard.plansLoadFailed')}
                message={planRead.error.message}
                onRetry={planRead.error.retryable ? () => void fetchPlans() : undefined}
              />
            )}
            {plans?.some((plan) => planSizes[plan.id] === null) && (
              <ErrorState testId="dr-plan-groups-failed" title={t('dRDashboard.someGroupsUnread')} onRetry={() => void fetchPlans()} />
            )}
            {!plans && !planRead.error && <LoadingState testId="dr-plans-loading" layout="rows" columns={6} label={t('dRDashboard.loadingDisasterRecovery')} />}
            {plans?.length === 0 && (
              <EmptyState title={t('dRDashboard.noPlansTitle')} description={canWrite ? t('dRDashboard.noPlansHint') : undefined} />
            )}
            {!!plans?.length && (
              <DRPlansTable
                key={address?.arrival}
                plans={shownPlans}
                sizes={planSizes}
                toolbar={(
                  <>
                    <SearchBox framed value={search} onChange={(q) => setFilter({ q })} scope={t('dRDashboard.searchPlans')} maxLength={200} testId="dr-plans-search" />
                    {statusFilter(PLAN_STATUSES)}
                    {onePlan && planFilter}
                  </>
                )}
                empty={<NoMatchState object={t('dRDashboard.plansObject')} onClearFilters={() => setFilter({ q: '', status: '', plan: '' })} />}
                narrowKey={JSON.stringify([onePlan, search, status])}
                onExecute={(plan) => {
                  setExecutionPlan(plan);
                  // The question states the devices of the plan as they are now.
                  void fetchPlans();
                }}
                onEdit={(plan) => editPlan(plan.id)}
                onArchive={setArchivingPlan}
                onShowExecutions={(plan) => openPlanExecutions(plan.id)}
              />
            )}
          </StateRegion>
        ) : (
          <StateRegion label={t('dRDashboard.executionsTab')} className="space-y-6">
            {(executionRead.error || gaveUp) && (
              <ErrorState
                testId={executions ? 'dr-executions-stale' : 'dr-executions-load-failed'}
                title={
                  executions
                    ? t('dRDashboard.executionsStale', { time: formatDrDate(executionRead.readAt) })
                    : t('dRDashboard.executionsLoadFailed')
                }
                hint={gaveUp ? t('dRExecutionView.autoRefreshStopped') : undefined}
                message={executionRead.error?.message}
                onRetry={executionRead.error?.retryable !== false ? () => void fetchExecutions() : undefined}
              />
            )}
            <DRExecutionsTable
              // A list goes to its first page when its filter changes; one that a link brought opens at the page of the link.
              key={address?.arrival}
              list={executions}
              failed={!!executionRead.error}
              more={more}
              plans={plans}
              plansFailed={!!planRead.error}
              soughtPlans={soughtPlans}
              filterKey={JSON.stringify([planId, status])}
              toolbar={(
                <>
                  {planFilter}
                  {statusFilter(EXECUTION_STATUSES)}
                </>
              )}
              empty={executions?.hasMore ? (
                <EmptyState title={t('dRDashboard.executionsSearchedInPart')} />
              ) : planId || status ? (
                <NoMatchState object={t('dRDashboard.executionsObject')} onClearFilters={() => setFilter({ plan: '', status: '' })} />
              ) : (
                <EmptyState title={t('dRDashboard.noDrExecutionsHaveBeenLaunchedYet')} />
              )}
              onView={(execution) => openExecution(execution.id)}
              onLoadMore={loadMoreExecutions}
            />
            {executions?.hasMore && (
              <div className="space-y-3 text-sm text-muted-foreground">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <p>
                    {executions.rows.length > 0 && (
                      <>
                        {t('dRDashboard.newestExecutions', { count: executions.rows.length })}{' '}
                        <span data-testid="dr-executions-sort-hint">
                          {t('backupHealth.sortNeedsAll')}
                          {waitingOrder && ` ${t('dRDashboard.orderWaits')}`}
                        </span>
                      </>
                    )}
                  </p>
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
        )}
      </div>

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
        open={!!address?.execution}
        executionId={address?.execution ?? null}
        onClose={() => openExecution(null)}
        onUpdated={refreshBehindView}
      />

      {archivingPlan && (
        <DRArchivePlanDialog
          key={archivingPlan.id}
          plan={archivingPlan}
          devices={planSizes[archivingPlan.id]?.devices}
          onClose={() => setArchivingPlan(null)}
          onArchived={() => {
            setArchivingPlan(null);
            void fetchPlans();
          }}
        />
      )}

      {executionPlan && (
        <DRExecuteDialog
          key={executionPlan.id}
          plan={executionPlan}
          size={planSizes[executionPlan.id] ?? undefined}
          onClose={() => setExecutionPlan(null)}
          onStarted={(executionId) => {
            setExecutionPlan(null);
            // Without the filters, which may leave the new run out of the list.
            openExecution(executionId, { fresh: true });
            void fetchExecutions();
          }}
        />
      )}
    </div>
  );
}

/** One page per organization: rows, filters, open windows and late answers go with the one that was left. */
function DRDashboardOfOrganization() {
  const { orgId } = useOrgScope();
  const [shown, setShown] = useState(orgId);
  useEffect(() => {
    if (shown === orgId) return;
    forgetOrganizationInAddress();
    setShown(orgId);
  }, [orgId, shown]);
  return shown === orgId ? <DRDashboardInner /> : null; // unmounts in between
}

// The dr APIs are per-organization (they 400 on an org-less request), so the
// gate resolves loading/error/empty/fleet before the data component — with all
// its fetch effects — ever mounts without an org.
export default function DRDashboard() {
  return (
    <OrgRequiredGate>
      <DRDashboardOfOrganization />
    </OrgRequiredGate>
  );
}
