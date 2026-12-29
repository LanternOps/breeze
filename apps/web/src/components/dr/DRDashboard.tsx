import { useCallback, useEffect, useMemo, useState } from 'react';
import { usePageHistory } from '@/lib/usePageHistory';
import {
  ClipboardList,
  Eye,
  FilePenLine,
  Loader2,
  PlayCircle,
  Plus,
  RefreshCw,
  ShieldAlert,
  TimerReset,
  X,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { useHashState } from '@/lib/useHashState';
import { Dialog } from '../shared/Dialog';
import { PageHeader } from '../shared/PageHeader';
import { fetchWithAuth } from '../../stores/auth';
import { runAction, ActionError } from '@/lib/runAction';
import DRExecutionView from './DRExecutionView';
import DRPlanEditor from './DRPlanEditor';
import MaturityBadge from '../shared/MaturityBadge';
import { MATURITY_BANNER_CLASS, MATURITY_BANNER_TEXT_CLASS } from '../shared/maturityBadgeStyles';
import { useTranslation } from 'react-i18next';
import { drGroupsWithoutRehearsal } from '@breeze/shared';
import { OrgRequiredGate } from '../shared/OrgRequiredGate';
import { asList } from '@/lib/asList';
import '../../lib/i18n';

type DRTab = 'plans' | 'executions';

type DRPlan = {
  id: string;
  name: string;
  description: string | null;
  status: string;
  rpoTargetMinutes: number | null;
  rtoTargetMinutes: number | null;
  createdAt: string;
  updatedAt: string;
};

type DRExecution = {
  id: string;
  planId: string;
  executionType: string;
  status: string;
  startedAt: string | null;
  completedAt: string | null;
  initiatedBy: string | null;
  createdAt: string;
};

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

/**
 * #6382: the execute route answers a refusal as a bare machine token
 * (`{ error: 'no_restorable_snapshot' }`). Executing a recovery plan is the
 * highest-stakes button on this page, so every refusal it can raise gets a
 * sentence naming the missing prerequisite instead of the token. Unmapped
 * codes fall through to runAction's own message.
 */
const EXECUTE_ERROR_KEYS: Record<string, string> = {
  no_restorable_snapshot: 'dRDashboard.executeErrorNoRestorableSnapshot',
  no_recovery_source: 'dRDashboard.executeErrorNoRecoverySource',
  group_has_no_valid_devices: 'dRDashboard.executeErrorGroupHasNoValidDevices',
  invalid_recovery_source_reference: 'dRDashboard.executeErrorInvalidSourceReference',
  invalid_step_config: 'dRDashboard.executeErrorInvalidStepConfig',
  resource_not_found: 'dRDashboard.executeErrorResourceNotFound',
  backup_write_required: 'dRDashboard.executeErrorBackupWriteRequired',
  step_type_unavailable: 'dRDashboard.executeErrorStepTypeUnavailable',
};

function DRDashboardInner() {
  usePageHistory();
  const { t } = useTranslation('backup');
  // SSR-safe hash tab (#2421): starts at the default, adopts the hash post-mount.
  const [activeTab, setActiveTab] = useHashState<DRTab>('plans', (h) => (h === 'executions' ? 'executions' : undefined));
  const [plans, setPlans] = useState<DRPlan[]>([]);
  const [executions, setExecutions] = useState<DRExecution[]>([]);
  const [groupCounts, setGroupCounts] = useState<Record<string, number>>({});
  /** Per plan, the names of the groups a rehearsal cannot run. Unknown plans are left to the server. */
  const [rehearsalBlockers, setRehearsalBlockers] = useState<Record<string, string[]>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [planEditorOpen, setPlanEditorOpen] = useState(false);
  const [editingPlanId, setEditingPlanId] = useState<string | null>(null);
  const [executionViewId, setExecutionViewId] = useState<string | null>(null);
  const [executionPlan, setExecutionPlan] = useState<DRPlan | null>(null);
  const [executionType, setExecutionType] = useState<'rehearsal' | 'failover' | 'failback'>('rehearsal');
  const [startingExecution, setStartingExecution] = useState(false);

  const fetchPlans = useCallback(async () => {
    const plansResponse = await fetchWithAuth('/dr/plans');
    if (!plansResponse.ok) throw new Error('Failed to load recovery plans');
    const plansPayload = await plansResponse.json();
    const nextPlans = (asList(plansPayload)) as DRPlan[];
    setPlans(Array.isArray(nextPlans) ? nextPlans : []);

    const details = await Promise.allSettled(
      (Array.isArray(nextPlans) ? nextPlans : []).map(async (plan) => {
        const detailResponse = await fetchWithAuth(`/dr/plans/${plan.id}`);
        if (!detailResponse.ok) return [plan.id, 0, [] as string[]] as const;
        const detailPayload = await detailResponse.json();
        const groups = detailPayload?.data?.groups ?? detailPayload?.groups ?? [];
        const list = (Array.isArray(groups) ? groups : []) as Array<{ name: string; restoreConfig?: unknown }>;
        return [plan.id, list.length, drGroupsWithoutRehearsal(list).map((group) => group.name)] as const;
      })
    );

    setRehearsalBlockers(
      Object.fromEntries(details.flatMap((result) =>
        result.status === 'fulfilled' ? [[result.value[0], result.value[2]] as const] : []
      ))
    );

    setGroupCounts(
      details.reduce<Record<string, number>>((accumulator, result) => {
        if (result.status === 'fulfilled') {
          const [planId, count] = result.value;
          accumulator[planId] = count;
        }
        return accumulator;
      }, {})
    );
  }, []);

  const fetchExecutions = useCallback(async () => {
    const response = await fetchWithAuth('/dr/executions?limit=100');
    if (!response.ok) throw new Error('Failed to load executions');
    const payload = await response.json();
    const nextExecutions = (asList(payload)) as DRExecution[];
    setExecutions(Array.isArray(nextExecutions) ? nextExecutions : []);
  }, []);

  const refreshAll = useCallback(async () => {
    try {
      setLoading(true);
      setError(undefined);
      await Promise.all([fetchPlans(), fetchExecutions()]);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load disaster recovery data');
    } finally {
      setLoading(false);
    }
  }, [fetchExecutions, fetchPlans]);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  const hasRunningExecution = useMemo(
    () => executions.some((execution) => ['pending', 'running'].includes(execution.status)),
    [executions]
  );

  useEffect(() => {
    if (!hasRunningExecution) return;
    const timer = window.setInterval(() => {
      void fetchExecutions();
    }, 5000);
    return () => window.clearInterval(timer);
  }, [fetchExecutions, hasRunningExecution]);

  const planNames = useMemo(
    () =>
      plans.reduce<Record<string, string>>((accumulator, plan) => {
        accumulator[plan.id] = plan.name;
        return accumulator;
      }, {}),
    [plans]
  );

  const tabs: Array<{ id: DRTab; label: string; icon: typeof ClipboardList }> = [
    { id: 'plans', label: 'Plans', icon: ClipboardList },
    { id: 'executions', label: 'Executions', icon: TimerReset },
  ];

  const rehearsalBlockedText = (groups: string[]) =>
    [
      t('dRDashboard.rehearsalBlocked'),
      ...(groups.length > 0 ? [t('dRDashboard.rehearsalBlockedGroups', { groups: groups.join(', ') })] : []),
      t('dRDashboard.rehearsalBlockedNext'),
    ].join(' ');
  const blockers = (executionPlan && rehearsalBlockers[executionPlan.id]) || [];
  const rehearsalBlocked = executionType === 'rehearsal' && blockers.length > 0;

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

      {error && (
        <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
          {error}
        </div>
      )}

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

      {activeTab === 'plans' && (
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
                    <td className="px-4 py-3 text-right font-medium text-foreground">{groupCounts[plan.id] ?? 0}</td>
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
                          onClick={() => {
                            setExecutionPlan(plan);
                            setExecutionType('rehearsal');
                          }}
                          className="inline-flex items-center gap-1 rounded-md bg-primary px-2.5 py-1.5 text-xs font-medium text-primary-foreground hover:opacity-90"
                        >
                          <PlayCircle className="h-3.5 w-3.5" />
                          {t('dRDashboard.execute')} </button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      )}

      {activeTab === 'executions' && (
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
              {executions.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-10 text-center text-muted-foreground">
                    {t('dRDashboard.noDrExecutionsHaveBeenLaunchedYet')} </td>
                </tr>
              ) : (
                executions.map((execution) => (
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
        onUpdated={() => {
          void fetchExecutions();
          void fetchPlans();
        }}
      />

      <Dialog
        open={!!executionPlan}
        onClose={() => {
          if (!startingExecution) setExecutionPlan(null);
        }}
        title={t('dRDashboard.executeRecoveryPlan')}
        maxWidth="md"
        className="p-6"
      >
        <div className="flex items-start justify-between gap-4">
          <div>
            <h3 className="text-base font-semibold text-foreground">{t('dRDashboard.launchExecution')}</h3>
            <p className="mt-1 text-sm text-muted-foreground">
              {t('dRDashboard.startANewDrRunFor')} <span className="font-medium text-foreground">{executionPlan?.name}</span>.
            </p>
          </div>
          <button
            type="button"
            onClick={() => !startingExecution && setExecutionPlan(null)}
            className="rounded-md p-1 hover:bg-muted"
          >
            <X className="h-4 w-4 text-muted-foreground" />
          </button>
        </div>

        <div className="mt-5 grid gap-3">
          {(['rehearsal', 'failover', 'failback'] as const).map((type) => (
            <button
              key={type}
              type="button"
              onClick={() => setExecutionType(type)}
              className={cn(
                'rounded-lg border p-4 text-left transition-colors',
                executionType === type ? 'border-primary bg-primary/5' : 'hover:bg-muted/40'
              )}
            >
              <div className="flex items-center gap-2 text-sm font-medium capitalize text-foreground">
                {type === 'failover' ? <ShieldAlert className="h-4 w-4 text-primary" /> : <PlayCircle className="h-4 w-4 text-primary" />}
                {type}
              </div>
              <p className="mt-1 text-xs text-muted-foreground">
                {type === 'rehearsal'
                  ? 'Run a test execution without treating it as a production failover.'
                  : type === 'failover'
                    ? 'Promote the plan into an active recovery event.'
                    : 'Guide systems back to the primary environment after recovery.'}
              </p>
            </button>
          ))}
        </div>

        {rehearsalBlocked && (
          <p
            role="note"
            data-testid="dr-rehearsal-blocked"
            className="mt-4 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-foreground"
          >
            {rehearsalBlockedText(blockers)}
          </p>
        )}

        <div className="mt-6 flex justify-end gap-3">
          <button
            type="button"
            onClick={() => setExecutionPlan(null)}
            disabled={startingExecution}
            className="rounded-md border px-4 py-2 text-sm font-medium hover:bg-muted disabled:opacity-50"
          >
            {t('dRDashboard.cancel')} </button>
          <button
            type="button"
            onClick={async () => {
              if (!executionPlan) return;
              try {
                setStartingExecution(true);
                setError(undefined);
                const payload = await runAction<{ data?: { id?: string }; id?: string } | null>({
                  request: () =>
                    fetchWithAuth(`/dr/plans/${executionPlan.id}/execute`, {
                      method: 'POST',
                      body: JSON.stringify({ executionType }),
                    }),
                  errorFallback: t('dRDashboard.executeErrorFallback'),
                  // #6382: name the missing prerequisite rather than echoing the
                  // server's machine token at the operator.
                  friendly: (code, _message, body) => {
                    if (code === 'rehearsal_not_supported') {
                      return rehearsalBlockedText(asList<string>((body as { groups?: unknown }).groups ?? []));
                    }
                    const key = EXECUTE_ERROR_KEYS[code];
                    return key ? t(/* i18n-dynamic */ key) : undefined;
                  },
                });
                const executionId = payload?.data?.id ?? payload?.id ?? null;
                setExecutionPlan(null);
                setActiveTab('executions');
                window.location.hash = 'executions';
                await fetchExecutions();
                if (executionId) setExecutionViewId(executionId);
              } catch (err) {
                if (err instanceof ActionError && err.status === 401) return;
                // A non-401 ActionError was already toasted by runAction; the
                // inline banner repeats it beside the button that failed.
                setError(
                  err instanceof Error ? err.message : t('dRDashboard.executeErrorFallback')
                );
              } finally {
                setStartingExecution(false);
              }
            }}
            disabled={startingExecution || rehearsalBlocked}
            className="inline-flex items-center gap-2 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 disabled:opacity-50"
          >
            {startingExecution ? <Loader2 className="h-4 w-4 animate-spin" /> : <PlayCircle className="h-4 w-4" />}
            {t('dRDashboard.startExecution')} </button>
        </div>
      </Dialog>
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
