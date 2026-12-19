import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, Plus, Trash2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { fetchWithAuth } from '@/stores/auth';
import { runAction, ActionError } from '@/lib/runAction';
import { showToast } from '@/components/shared/Toast';
import { useStableT } from '@/lib/i18n/useStableT';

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

/**
 * Today's policy table and quick-assign form, moved unchanged from the old site
 * page (W03 puts the table on ObjectList and pins the picker to the site's
 * organization).
 */
export default function SitePoliciesTab({ siteId }: { siteId: string }) {
  const { t } = useTranslation('settings');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`

  const [assignments, setAssignments] = useState<PolicyAssignment[]>([]);
  const [assignmentsError, setAssignmentsError] = useState<string>();
  const [error, setError] = useState<string>();
  const [availablePolicies, setAvailablePolicies] = useState<AvailablePolicy[]>([]);
  const [selectedPolicyId, setSelectedPolicyId] = useState('');
  const [assignPriority, setAssignPriority] = useState('0');
  const [assigning, setAssigning] = useState(false);

  const fetchAssignments = useCallback(async () => {
    try {
      setAssignmentsError(undefined);
      const res = await fetchWithAuth(`/configuration-policies/assignments/target?level=site&targetId=${siteId}`);
      if (!res.ok) {
        console.error('Failed to fetch policy assignments:', res.status);
        setAssignmentsError(stableT('siteDetailPage.errors.loadAssignments'));
        return;
      }
      const data = await res.json();
      setAssignments(Array.isArray(data.data) ? data.data : []);
    } catch (err) {
      console.error('Failed to fetch policy assignments:', err);
      setAssignmentsError(stableT('siteDetailPage.errors.loadAssignments'));
    }
  }, [siteId, stableT]);

  const fetchAvailablePolicies = useCallback(async () => {
    try {
      const res = await fetchWithAuth('/configuration-policies?status=active');
      if (!res.ok) {
        console.error('Failed to fetch available policies:', res.status);
        return;
      }
      const data = await res.json();
      setAvailablePolicies(Array.isArray(data.data) ? data.data : []);
    } catch (err) {
      console.error('Failed to fetch available policies:', err);
    }
  }, []);

  useEffect(() => {
    void fetchAssignments();
    void fetchAvailablePolicies();
  }, [fetchAssignments, fetchAvailablePolicies]);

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
        successMessage: t('common:states.saved'),
      });
      setSelectedPolicyId('');
      setAssignPriority('0');
      await fetchAssignments();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('siteDetailPage.errors.generic') });
      setError(err instanceof Error ? err.message : t('siteDetailPage.errors.generic'));
    } finally {
      setAssigning(false);
    }
  };

  const handleRemoveAssignment = async (a: PolicyAssignment) => {
    setError(undefined);
    try {
      await runAction({
        request: () =>
          fetchWithAuth(`/configuration-policies/${a.assignment.configPolicyId}/assignments/${a.assignment.id}`, {
            method: 'DELETE',
          }),
        errorFallback: t('siteDetailPage.errors.removeAssignment'),
        successMessage: t('common:states.saved'),
      });
      await fetchAssignments();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return; // auth redirect handles it
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('siteDetailPage.errors.generic') });
      setError(err instanceof Error ? err.message : t('siteDetailPage.errors.generic'));
    }
  };

  // Policies not yet assigned to this site
  const unassignedPolicies = availablePolicies.filter(
    (p) => !assignments.some((a) => a.assignment.configPolicyId === p.id),
  );

  return (
    <div className="space-y-6">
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

      {/* Assigned policies table */}
      <div className="rounded-lg border bg-card p-6 shadow-xs">
        <h2 className="text-lg font-semibold">{t('siteDetailPage.policies.assignedTitle')}</h2>
        {assignments.length === 0 && !assignmentsError ? (
          <p className="mt-4 text-sm text-muted-foreground">{t('siteDetailPage.policies.empty')}</p>
        ) : (
          <div className="mt-4 overflow-x-auto rounded-md border">
            <table className="min-w-full divide-y">
              <thead className="bg-muted/40">
                <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  <th className="px-4 py-3">{t('siteDetailPage.policies.policyName')}</th>
                  <th className="px-4 py-3">{t('common:labels.status')}</th>
                  <th className="px-4 py-3">{t('siteDetailPage.policies.priority')}</th>
                  <th className="px-4 py-3 text-right">{t('common:labels.actions')}</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {assignments.map((a) => (
                  <tr key={a.assignment.id} className="text-sm">
                    <td className="px-4 py-3">
                      <a
                        href={`/configuration-policies/${a.assignment.configPolicyId}`}
                        className="font-medium text-primary hover:underline"
                      >
                        {a.policyName}
                      </a>
                    </td>
                    <td className="px-4 py-3">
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
                    </td>
                    <td className="px-4 py-3 text-muted-foreground">{a.assignment.priority}</td>
                    <td className="px-4 py-3">
                      <div className="flex justify-end">
                        <button
                          type="button"
                          data-testid={`site-policy-remove-${a.assignment.id}`}
                          onClick={() => handleRemoveAssignment(a)}
                          aria-label={t('siteDetailPage.policies.remove')}
                          className="inline-flex h-8 w-8 items-center justify-center rounded-md border text-destructive hover:bg-destructive/10"
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Quick-assign form */}
      <div className="rounded-lg border bg-card p-6 shadow-xs">
        <h2 className="text-lg font-semibold">{t('siteDetailPage.policies.assignTitle')}</h2>
        <div className="mt-4 grid gap-4 sm:grid-cols-3">
          <div>
            <label htmlFor="site-policy-select" className="text-sm font-medium">{t('siteDetailPage.policies.policy')}</label>
            <select
              id="site-policy-select"
              data-testid="site-policy-select"
              value={selectedPolicyId}
              onChange={(e) => setSelectedPolicyId(e.target.value)}
              className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            >
              <option value="">{t('siteDetailPage.policies.selectPolicy')}</option>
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
              value={assignPriority}
              onChange={(e) => setAssignPriority(e.target.value)}
              className="mt-2 h-10 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
            />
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
      </div>
    </div>
  );
}
