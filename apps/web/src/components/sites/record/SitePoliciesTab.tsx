import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Plus } from 'lucide-react';
import { cn } from '@/lib/utils';
import { fetchWithAuth } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { runAction, ActionError } from '@/lib/runAction';
import { fetchAllPages, ListFetchError } from '@/lib/fetchAllPages';
import { usePermissions } from '@/lib/permissions';
import { orgPolicies } from '@/lib/siteLinks';
import { showToast } from '@/components/shared/Toast';
import { ConfirmDialog } from '@/components/shared/ConfirmDialog';
import { EntityLink } from '@/components/shared/EntityLink';
import { ObjectList, type ListColumn, type ObjectAction } from '@/components/shared/list';
import { ErrorState, StateRegion, loadErrorFromThrown, type LoadError } from '@/components/shared/states';
import { useStableT } from '@/lib/i18n/useStableT';
import SiteAppliedPoliciesList from './SiteAppliedPoliciesList';
import { useDialogReturnFocus } from '@/hooks/useDialogReturnFocus';

type PolicyAssignment = {
  assignment: {
    id: string;
    configPolicyId: string;
    level: string;
    targetId: string;
    priority: number;
    roleFilter?: string[] | null;
    osFilter?: string[] | null;
  };
  policyName: string;
  policyStatus: string;
  policyOrgId: string;
};

type AvailablePolicy = {
  id: string;
  name: string;
  status: string;
};

const LIST_ID = 'sites.policies';

/**
 * The site record's Policies tab (#14517): the policies assigned at this site on
 * the shared list, a picker pinned to the site's organization, and a link to
 * all of the organization's policies. Those that reach the site from the
 * partner, the organization or a device group are the read-only list below
 * (`SiteAppliedPoliciesList`, #14513).
 */
export default function SitePoliciesTab({ site }: { site: { id: string; orgId: string } }) {
  const siteId = site.id;
  const { t } = useTranslation(['settings', 'policies']);
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const { can } = usePermissions();
  const canWrite = can('devices', 'write');
  const orgName = useOrgStore((s) => s.organizations.find((o) => o.id === site.orgId)?.name);

  const [assignments, setAssignments] = useState<PolicyAssignment[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [assignmentsError, setAssignmentsError] = useState<string>();
  const [error, setError] = useState<string>();
  const [availablePolicies, setAvailablePolicies] = useState<AvailablePolicy[]>([]);
  const [choicesLoading, setChoicesLoading] = useState(true);
  const [choicesError, setChoicesError] = useState<LoadError | null>(null);
  const [selectedPolicyId, setSelectedPolicyId] = useState('');
  const [assignPriority, setAssignPriority] = useState('0');
  const [assigning, setAssigning] = useState(false);
  const [removing, setRemoving] = useState<PolicyAssignment | null>(null);
  const [removeBusy, setRemoveBusy] = useState(false);

  // An older answer, or one for another site, never replaces a newer one.
  const readRef = useRef(0);
  const shownSiteId = useRef(siteId);
  shownSiteId.current = siteId;
  const fetchAssignments = useCallback(async () => {
    if (siteId !== shownSiteId.current) return;
    const read = ++readRef.current;
    try {
      setAssignmentsError(undefined);
      const res = await fetchWithAuth(`/configuration-policies/assignments/target?level=site&targetId=${siteId}`);
      if (read !== readRef.current) return;
      if (!res.ok) {
        console.error('Failed to fetch policy assignments:', res.status);
        setAssignmentsError(stableT('siteDetailPage.errors.loadAssignments'));
        return;
      }
      const data = await res.json();
      if (read !== readRef.current) return;
      setAssignments(Array.isArray(data.data) ? data.data : []);
    } catch (err) {
      if (read !== readRef.current) return;
      console.error('Failed to fetch policy assignments:', err);
      setAssignmentsError(stableT('siteDetailPage.errors.loadAssignments'));
    } finally {
      if (read === readRef.current) setLoaded(true);
    }
  }, [siteId, stableT]);

  // Every active policy: the route answers 25 by default and at most 100.
  const fetchAvailablePolicies = useCallback(async () => {
    setChoicesLoading(true);
    setChoicesError(null);
    try {
      const policies = await fetchAllPages<AvailablePolicy>(async (page, limit) => {
        // Pinned to the site's organization, not the header switcher's.
        const res = await fetchWithAuth(`/configuration-policies?status=active&limit=${limit}&page=${page}`, { orgIdOverride: site.orgId });
        if (!res.ok) throw new ListFetchError(res.status, `Policies read failed (status ${res.status})`);
        return res.json();
      }, { strictShape: true });
      if (policies === null) throw new Error('Policies response was empty');
      setAvailablePolicies(policies);
    } catch (err) {
      console.error('Failed to fetch available policies:', err);
      setChoicesError(loadErrorFromThrown(err));
    } finally {
      setChoicesLoading(false);
    }
  }, [site.orgId]);

  useEffect(() => {
    void fetchAssignments();
    void fetchAvailablePolicies();
  }, [fetchAssignments, fetchAvailablePolicies]);

  const reportError = useCallback(
    (err: unknown) => {
      if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('siteDetailPage.errors.generic') });
      setError(err instanceof Error ? err.message : t('siteDetailPage.errors.generic'));
    },
    [t],
  );

  const handleAssignPolicy = async () => {
    if (!selectedPolicyId) return;
    setAssigning(true);
    setError(undefined);
    try {
      await runAction({
        request: () =>
          fetchWithAuth(`/configuration-policies/${selectedPolicyId}/assignments`, {
            method: 'POST',
            body: JSON.stringify({
              level: 'site',
              targetId: siteId,
              priority: Number(assignPriority) || 0,
            }),
          }),
        errorFallback: t('siteDetailPage.errors.assignPolicy'),
        successMessage: t('siteDetailPage.policies.assignedToast', { policy: availablePolicies.find((p) => p.id === selectedPolicyId)?.name ?? '' }),
      });
      setSelectedPolicyId('');
      setAssignPriority('0');
      await fetchAssignments();
    } catch (err) {
      reportError(err);
    } finally {
      setAssigning(false);
    }
  };

  const handleRemoveAssignment = async (a: PolicyAssignment) => {
    setError(undefined);
    setRemoveBusy(true);
    try {
      await runAction({
        request: () =>
          fetchWithAuth(`/configuration-policies/${a.assignment.configPolicyId}/assignments/${a.assignment.id}`, {
            method: 'DELETE',
          }),
        errorFallback: t('siteDetailPage.errors.removeAssignment'),
        successMessage: t('siteDetailPage.policies.removedToast', { policy: a.policyName }),
      });
      // The question and the row go at once; the list is read behind them.
      setRemoving((open) => (open === a ? null : open));
      setAssignments((shown) => shown.filter((row) => row.assignment.id !== a.assignment.id));
      void fetchAssignments();
    } catch (err) {
      reportError(err);
    } finally {
      setRemoveBusy(false);
    }
  };

  const columns = useMemo<ListColumn<PolicyAssignment>[]>(
    () => [
      {
        id: 'name',
        label: t('siteDetailPage.policies.policyName'),
        cell: (a) => <EntityLink kind="policy" id={a.assignment.configPolicyId} name={a.policyName} />,
        exportValue: (a) => a.policyName,
        locked: true,
        card: 'title',
      },
      {
        id: 'status',
        label: t('common:labels.status'),
        cell: (a) => (
          <span
            className={cn(
              'inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium',
              a.policyStatus === 'active'
                ? 'bg-success/15 text-success border-success/30'
                : 'bg-muted text-muted-foreground border-border',
            )}
          >
            {a.policyStatus === 'active' ? t('common:states.active') : t('common:states.inactive')}
          </span>
        ),
        exportValue: (a) => a.policyStatus,
        card: 'subtitle',
      },
      {
        id: 'priority',
        label: t('siteDetailPage.policies.priority'),
        cell: (a) => a.assignment.priority,
        exportValue: (a) => a.assignment.priority,
        card: 'field',
        align: 'right',
      },
    ],
    [t],
  );

  const actions = useMemo<ObjectAction<PolicyAssignment, unknown>[]>(
    () =>
      canWrite
        ? [
            {
              id: 'remove',
              label: t('common:actions.remove'),
              appliesTo: () => true,
              surfaces: ['row'],
              confirm: 'destructive',
              run: async (targets) => {
                if (targets.mode !== 'ids') return;
                const row = assignments.find((a) => a.assignment.id === targets.ids[0]);
                if (row) setRemoving(row);
              },
            },
          ]
        : [],
    [canWrite, t, assignments],
  );

  // Policies not yet assigned to this site
  const unassignedPolicies = availablePolicies.filter(
    (p) => !assignments.some((a) => a.assignment.configPolicyId === p.id),
  );
  const allPoliciesHref = orgPolicies(site.orgId);

  const notePressed = useDialogReturnFocus(removing !== null, removing !== null);

  return (
    <div className="space-y-6" onClickCapture={notePressed}>
      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </div>
      )}
      {assignmentsError && (
        // Partial failure (spec §4.6): this panel says so and retries on its own;
        // the rest of the record stays.
        <div
          data-testid="site-policies-load-error"
          className="flex items-center gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm text-amber-700 dark:text-amber-400"
        >
          <AlertTriangle className="h-4 w-4 shrink-0" />
          {assignmentsError}
          <button
            type="button"
            data-testid="site-policies-load-retry"
            onClick={() => void fetchAssignments()}
            className="ml-auto underline"
          >
            {t('common:actions.retry')}
          </button>
        </div>
      )}

      <div className="rounded-lg border bg-card p-6 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-lg font-semibold">{t('siteDetailPage.policies.assignedTitle')}</h2>
          {allPoliciesHref && orgName && (
            <a
              href={allPoliciesHref}
              data-testid="site-policies-org-link"
              className="text-sm underline underline-offset-4 decoration-border hover:decoration-current"
            >
              {t('siteDetailPage.policies.allOrgPolicies', { organization: orgName })}
            </a>
          )}
        </div>
        <div className="mt-4">
          <ObjectList<PolicyAssignment, unknown>
            listId={LIST_ID}
            label={t('siteDetailPage.policies.assignedTitle')}
            object={t('common:stateParts.objects.configurationPolicies')}
            columns={columns}
            defaultColumns={['name', 'status', 'priority']}
            source={{ kind: 'static', rows: assignments, loading: !loaded }}
            getRowId={(a) => a.assignment.id}
            getRowLabel={(a) => a.policyName}
            rowSelection={false}
            actions={actions}
            states={{
              // A failed read is not "nothing assigned": the banner above says so.
              empty: assignmentsError ? <span /> : <p className="py-6 text-center text-sm text-muted-foreground">{t('siteDetailPage.policies.empty')}</p>,
            }}
            testId="site-policies"
          />
        </div>
      </div>

      {canWrite && (
        <div className="rounded-lg border bg-card p-6 shadow-xs">
          <h2 className="text-lg font-semibold">{t('siteDetailPage.policies.assignTitle')}</h2>
          <StateRegion label={t('siteDetailPage.policies.assignTitle')} className="mt-4">
            {choicesError ? (
              <ErrorState
                testId="site-policy-choices-error"
                size="sm"
                kind={choicesError.kind === 'timeout' ? 'timeout' : 'error'}
                title={t('siteDetailPage.errors.loadPolicyChoices')}
                message={choicesError.message}
                onRetry={choicesError.retryable ? () => void fetchAvailablePolicies() : undefined}
              />
            ) : (
              <div className="grid gap-4 sm:grid-cols-3">
                <div>
                  <label htmlFor="site-policy-select" className="text-sm font-medium">{t('siteDetailPage.policies.policy')}</label>
                  <select
                    id="site-policy-select"
                    data-testid="site-policy-select"
                    value={selectedPolicyId}
                    disabled={choicesLoading}
                    onChange={(e) => setSelectedPolicyId(e.target.value)}
                    className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  >
                    <option value="">{choicesLoading ? t('common:states.loading') : t('siteDetailPage.policies.selectPolicy')}</option>
                    {unassignedPolicies.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label htmlFor="site-policy-priority" className="text-sm font-medium">{t('siteDetailPage.policies.priority')}</label>
                  <input
                    id="site-policy-priority"
                    data-testid="site-policy-priority"
                    type="number"
                    min={0}
                    max={1000}
                    aria-describedby="site-policy-priority-hint"
                    value={assignPriority}
                    onChange={(e) => setAssignPriority(e.target.value)}
                    className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  />
                  <p id="site-policy-priority-hint" className="mt-1 text-xs text-muted-foreground">{t('policies:configurationPolicies.appliesToPanel.priorityHint')}</p>
                </div>
                <div className="flex items-end">
                  <button
                    type="button"
                    data-testid="site-policy-assign"
                    onClick={handleAssignPolicy}
                    disabled={assigning || !selectedPolicyId}
                    className="inline-flex h-10 items-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:opacity-90 disabled:opacity-50"
                  >
                    <Plus className="h-4 w-4" />
                    {assigning ? t('siteDetailPage.policies.assigning') : t('siteDetailPage.policies.assign')}
                  </button>
                </div>
              </div>
            )}
          </StateRegion>
        </div>
      )}

      <SiteAppliedPoliciesList site={site} />

      <ConfirmDialog
        open={removing !== null}
        onClose={() => setRemoving(null)}
        onConfirm={() => removing && void handleRemoveAssignment(removing)}
        title={t('siteDetailPage.policies.remove')}
        message={t('siteDetailPage.policies.removeConfirmMessage', { policy: removing?.policyName ?? '' })}
        confirmLabel={t('common:actions.remove')}
        isLoading={removeBusy}
        confirmTestId="site-policy-remove-confirm"
      />
    </div>
  );
}
