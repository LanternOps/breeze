import '@/lib/i18n';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, ListChecks, Plus } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { fetchAllSites } from '../../lib/fetchAllSites';
import { usePermissions } from '../../lib/permissions';
import { useOrgScope } from '../../hooks/useOrgScope';
import { useOrgStore } from '../../stores/orgStore';
import { runAction, ActionError } from '../../lib/runAction';
import { navigateTo } from '@/lib/navigation';
import { showToast } from '../shared/Toast';
import { OrgRequiredState } from '../shared/OrgRequiredState';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import PamRuleModal from './PamRuleModal';
import { type PamRule, type PamUnmatchedVerdict, VERDICT_LABELS } from './types';
import {
  EmptyState,
  ErrorAlert,
  Switch,
  TableSkeleton,
  btnOutlineClass,
  btnOutlineDestructiveClass,
  btnPrimaryClass,
  selectClass,
  tableClass,
  tableWrapClass,
  tbodyClass,
  tdClass,
  thClass,
  theadClass,
  theadRowClass,
  rowClass,
} from './ui';
import { asList } from '@/lib/asList';
import { useStableT } from '@/lib/i18n/useStableT';

function ruleCriteriaSummary(rule: PamRule, signerGroupNames: Record<string, string> = {}): string {
  const parts: string[] = [];
  if (rule.matchSigner) parts.push(`signer=${rule.matchSigner}`);
  if (rule.matchSignerGroupId)
    parts.push(`signer group=${signerGroupNames[rule.matchSignerGroupId] ?? rule.matchSignerGroupId}`);
  if (rule.matchHash) parts.push(`hash=${rule.matchHash.slice(0, 12)}…`);
  if (rule.matchPathGlob) parts.push(`path=${rule.matchPathGlob}`);
  if (rule.matchParentImage) parts.push(`parent=${rule.matchParentImage}`);
  if (rule.matchCommandLine) parts.push(`cmdline=${rule.matchCommandLine}`);
  if (rule.matchUser) parts.push(`user=${rule.matchUser}`);
  if (rule.matchAdGroup) parts.push(`group=${rule.matchAdGroup}`);
  if (rule.matchToolName) parts.push(`tool=${rule.matchToolName}`);
  if (rule.matchRiskTier !== null && rule.matchRiskTier !== undefined)
    parts.push(`tier=${rule.matchRiskTier}`);
  if (rule.timeWindow) parts.push(`window=${rule.timeWindow.start}-${rule.timeWindow.end}`);
  return parts.join(' · ');
}

export default function PamRulesTab({ liveTick = 0 }: { liveTick?: number }) {
  const { t } = useTranslation('security');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const { can } = usePermissions();
  const canManage = can('pam', 'manage_policy');
  const [rules, setRules] = useState<PamRule[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<PamRule | null>(null);
  const [creating, setCreating] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<PamRule | null>(null);
  const [deleting, setDeleting] = useState(false);
  // siteId → name, resolved once for the Scope column (GET /pam/rules returns
  // only siteId; no per-row lookups).
  const [siteNames, setSiteNames] = useState<Record<string, string>>({});
  // signerGroupId → name, resolved once so the Criteria cell can show a group's
  // name instead of a bare uuid (GET /pam/rules returns only the id).
  const [signerGroupNames, setSignerGroupNames] = useState<Record<string, string>>({});
  // Org default verdict for an elevation matching no policy and no rule. Shown
  // only once it was read: until then, and after a failed read, it is null.
  const [defaultVerdict, setDefaultVerdict] = useState<PamUnmatchedVerdict | null>(null);
  const [verdictFailed, setVerdictFailed] = useState(false);
  const [verdictAttempt, setVerdictAttempt] = useState(0);
  // The setting belongs to one organization. With several in view there is none
  // to read; a caller who has only one is served without a selection.
  const orgScope = useOrgScope();
  const orgCount = useOrgStore((s) => s.organizations.length);
  const orgRequired = orgScope.scope === 'all' && orgCount !== 1;
  const verdictReadable = orgScope.status !== 'loading' && !orgRequired;
  const verdictKey = `${orgScope.orgId ?? orgScope.status}:${verdictAttempt}`;
  const verdictKeyRef = useRef(verdictKey);
  verdictKeyRef.current = verdictKey;
  const [savingDefault, setSavingDefault] = useState(false);

  useEffect(() => {
    fetchAllSites<{ id: string; name: string }>('/orgs/sites')
      .then((list) => {
        setSiteNames(Object.fromEntries(list.map((s) => [s.id, s.name])));
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    fetchWithAuth('/pam/signer-groups')
      .then(async (res) => {
        if (!res.ok) return;
        const body = await res.json();
        const list = (body.signerGroups ?? []) as Array<{ id: string; name: string }>;
        setSignerGroupNames(Object.fromEntries(list.map((g) => [g.id, g.name])));
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    setDefaultVerdict(null);
    setVerdictFailed(false);
    if (!verdictReadable) return;
    const controller = new AbortController();
    const read = async () => {
      try {
        const res = await fetchWithAuth('/pam/config', { signal: controller.signal });
        if (controller.signal.aborted) return;
        if (res.status === 401) {
          void navigateTo('/login', { replace: true });
          return;
        }
        const verdict: unknown = res.ok ? (await res.json())?.config?.defaultUnmatchedVerdict : undefined;
        if (controller.signal.aborted) return;
        if (verdict === 'require_approval' || verdict === 'auto_deny') setDefaultVerdict(verdict);
        else setVerdictFailed(true);
      } catch {
        if (!controller.signal.aborted) setVerdictFailed(true);
      }
    };
    void read();
    return () => controller.abort();
  }, [verdictKey, verdictReadable]);

  const changeDefaultVerdict = async (next: PamUnmatchedVerdict) => {
    if (savingDefault) return;
    const prev = defaultVerdict;
    const key = verdictKey;
    setDefaultVerdict(next);
    setSavingDefault(true);
    try {
      await runAction({
        request: () =>
          fetchWithAuth('/pam/config', {
            method: 'PUT',
            body: JSON.stringify({ defaultUnmatchedVerdict: next }),
          }),
        errorFallback: t('pamPamRulesTab.errors.updateDefaultVerdict', {
          defaultValue: 'Failed to update default verdict',
        }),
        successMessage: t('pamPamRulesTab.toasts.defaultVerdictSet', {
          defaultValue: 'Default verdict set to {{verdict}}',
          verdict: VERDICT_LABELS[next],
        }),
        onUnauthorized: () => void navigateTo('/login', { replace: true }),
      });
      // The organization may have been left and read again before the save landed.
      if (verdictKeyRef.current === key) setDefaultVerdict(next);
    } catch (err) {
      // Roll back the optimistic change on failure, unless another organization's value is shown by now.
      if (verdictKeyRef.current === key) setDefaultVerdict(prev);
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) {
        showToast({
          type: 'error',
          message: t('pamPamRulesTab.errors.updateDefaultVerdict', {
            defaultValue: 'Failed to update default verdict',
          }),
        });
      }
    } finally {
      setSavingDefault(false);
    }
  };

  const fetchRules = useCallback(async (signal?: AbortSignal, { silent = false }: { silent?: boolean } = {}) => {
    if (!silent) setLoading(true);
    setError(null);
    try {
      const res = await fetchWithAuth('/pam/rules', { signal });
      if (!res.ok) {
        if (res.status === 401) {
          void navigateTo('/login', { replace: true });
          return;
        }
          throw new Error(
            stableT('pamPamRulesTab.errors.loadWithStatus', {
              defaultValue: 'Failed to load rules (HTTP {{status}})',
              status: res.status,
            }),
          );
      }
      const body = await res.json();
      const list = ((body.rules ?? []) as PamRule[]).slice();
      list.sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name));
      setRules(list);
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') return;
      setError(
        err instanceof Error
          ? err.message
          : stableT('pamPamRulesTab.errors.load', { defaultValue: 'Failed to load rules' }),
      );
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [stableT]);

  const lastTickRef = useRef(liveTick);
  useEffect(() => {
    const silent = liveTick !== lastTickRef.current;
    lastTickRef.current = liveTick;
    const controller = new AbortController();
    void fetchRules(controller.signal, { silent });
    return () => controller.abort();
  }, [fetchRules, liveTick]);

  const toggleEnabled = async (rule: PamRule) => {
    try {
      await runAction({
        request: () =>
          fetchWithAuth(`/pam/rules/${rule.id}`, {
            method: 'PATCH',
            body: JSON.stringify({ enabled: !rule.enabled }),
          }),
        errorFallback: t('pamPamRulesTab.errors.updateRule', {
          defaultValue: 'Failed to update rule',
        }),
        successMessage: t('pamPamRulesTab.toasts.ruleToggled', {
          defaultValue: 'Rule "{{name}}" {{state}}',
          name: rule.name,
          state: rule.enabled
            ? t('pamPamRulesTab.states.disabled', { defaultValue: 'disabled' })
            : t('pamPamRulesTab.states.enabled', { defaultValue: 'enabled' }),
        }),
        onUnauthorized: () => void navigateTo('/login', { replace: true }),
      });
      void fetchRules();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) {
        showToast({
          type: 'error',
          message: t('pamPamRulesTab.errors.updateRule', { defaultValue: 'Failed to update rule' }),
        });
      }
    }
  };

  // §6B (fix/pam-dedicated-permissions): re-approve a legacy auto_approve
  // rule the 2026-10-15-150200 migration quarantined to require_approval.
  const reapproveRule = async (rule: PamRule) => {
    try {
      await runAction({
        request: () =>
          fetchWithAuth(`/pam/rules/${rule.id}`, {
            method: 'PATCH',
            body: JSON.stringify({ reapprove: true }),
          }),
        errorFallback: t('pamPamRulesTab.errors.reapproveRule', {
          defaultValue: 'Failed to re-approve rule',
        }),
        successMessage: t('pamPamRulesTab.toasts.ruleReapproved', {
          defaultValue: 'Rule "{{name}}" re-approved — auto-approve restored',
          name: rule.name,
        }),
        onUnauthorized: () => void navigateTo('/login', { replace: true }),
      });
      void fetchRules();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) {
        showToast({
          type: 'error',
          message: t('pamPamRulesTab.errors.reapproveRule', { defaultValue: 'Failed to re-approve rule' }),
        });
      }
    }
  };

  const confirmDeleteRule = async () => {
    if (!deleteTarget || deleting) return;
    const rule = deleteTarget;
    setDeleting(true);
    try {
      await runAction({
        request: () => fetchWithAuth(`/pam/rules/${rule.id}`, { method: 'DELETE' }),
        errorFallback: t('pamPamRulesTab.errors.deleteRule', {
          defaultValue: 'Failed to delete rule',
        }),
        successMessage: t('pamPamRulesTab.toasts.ruleDeleted', {
          defaultValue: 'Rule "{{name}}" deleted',
          name: rule.name,
        }),
        onUnauthorized: () => void navigateTo('/login', { replace: true }),
      });
      void fetchRules();
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) {
        showToast({
          type: 'error',
          message: t('pamPamRulesTab.errors.deleteRule', { defaultValue: 'Failed to delete rule' }),
        });
      }
    } finally {
      setDeleting(false);
      setDeleteTarget(null);
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="max-w-2xl text-sm text-muted-foreground">
          {t('pamPamRulesTab.description', {
            defaultValue:
              'Software policies are evaluated first — an allowlist/blocklist match decides before these rules. Rules then run in priority order (lowest first); the first match decides.',
          })}
        </p>
        {canManage && (
          <button
            type="button"
            onClick={() => setCreating(true)}
            data-testid="pam-add-rule-btn"
            className={btnPrimaryClass}
          >
            <Plus className="h-4 w-4" aria-hidden="true" />
            {t('pamPamRulesTab.actions.addRule', { defaultValue: 'Add rule' })}
          </button>
        )}
      </div>

      {orgRequired ? (
        <OrgRequiredState description={t('pamPamRulesTab.defaultVerdict.orgRequired')} />
      ) : (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border bg-card px-4 py-3 shadow-xs">
          {defaultVerdict === null ? (
            <>
              <span className="text-sm font-medium">{t('pamPamRulesTab.defaultVerdict.label')}</span>
              {verdictFailed ? (
                <div className="flex flex-wrap items-center gap-2" data-testid="pam-default-verdict-error">
                  <ErrorAlert>{t('pamPamRulesTab.errors.loadDefaultVerdict')}</ErrorAlert>
                  <button
                    type="button"
                    onClick={() => setVerdictAttempt((n) => n + 1)}
                    data-testid="pam-default-verdict-retry"
                    className={btnOutlineClass}
                  >
                    {t('common:actions.retry')}
                  </button>
                </div>
              ) : (
                <span className="text-sm text-muted-foreground" data-testid="pam-default-verdict-loading">
                  {t('common:states.loading')}
                </span>
              )}
            </>
          ) : (
            <>
              <label htmlFor="pam-default-unmatched-verdict" className="text-sm font-medium">
                {t('pamPamRulesTab.defaultVerdict.label', { defaultValue: 'Default verdict' })}
              </label>
              <select
                id="pam-default-unmatched-verdict"
                value={defaultVerdict}
                onChange={(e) => void changeDefaultVerdict(e.target.value as PamUnmatchedVerdict)}
                disabled={savingDefault || !canManage}
                data-testid="pam-default-unmatched-verdict"
                className={`${selectClass} disabled:opacity-50`}
              >
                <option value="require_approval">
                  {t('pamPamRulesTab.defaultVerdict.requireApproval', { defaultValue: 'Require approval' })}
                </option>
                <option value="auto_deny">
                  {t('pamPamRulesTab.defaultVerdict.autoDeny', { defaultValue: 'Auto-deny' })}
                </option>
              </select>
            </>
          )}
          <span className="text-xs text-muted-foreground">
            {t('pamPamRulesTab.defaultVerdict.help', {
              defaultValue: 'Verdict when an elevation matches no policy or rule.',
            })}
          </span>
        </div>
      )}

      {error && <ErrorAlert>{error}</ErrorAlert>}

      {loading ? (
        <TableSkeleton label={t('pamPamRulesTab.loading', { defaultValue: 'Loading rules…' })} />
      ) : rules.length === 0 ? (
        <EmptyState
          icon={ListChecks}
          title={t('pamPamRulesTab.empty.title', { defaultValue: 'No PAM rules yet' })}
          description={t('pamPamRulesTab.empty.description', {
            defaultValue: 'Without rules, every elevation request waits for a manual decision.',
          })}
        />
      ) : (
        <div className={tableWrapClass}>
          <table className={tableClass}>
            <thead className={theadClass}>
              <tr className={theadRowClass}>
                <th className={thClass}>{t('pamPamRulesTab.table.priority', { defaultValue: 'Priority' })}</th>
                <th className={thClass}>{t('pamPamRulesTab.table.name', { defaultValue: 'Name' })}</th>
                <th className={thClass}>{t('pamPamRulesTab.table.criteria', { defaultValue: 'Criteria' })}</th>
                <th className={thClass}>{t('pamPamRulesTab.table.scope', { defaultValue: 'Scope' })}</th>
                <th className={thClass}>{t('pamPamRulesTab.table.verdict', { defaultValue: 'Verdict' })}</th>
                <th className={thClass}>{t('pamPamRulesTab.table.enabled', { defaultValue: 'Enabled' })}</th>
                <th className={thClass} />
              </tr>
            </thead>
            <tbody className={tbodyClass}>
              {rules.map((rule) => (
                <tr key={rule.id} className={rowClass} data-testid={`pam-rule-row-${rule.id}`}>
                  <td className={`${tdClass} tabular-nums text-muted-foreground`}>{rule.priority}</td>
                  <td className={tdClass}>
                    <div className="font-medium" data-testid={`pam-rule-name-${rule.id}`}>
                      {rule.name}
                    </div>
                    {rule.description && (
                      <div className="mt-0.5 max-w-[240px] truncate text-xs text-muted-foreground" title={rule.description}>
                        {rule.description}
                      </div>
                    )}
                  </td>
                  <td className={`${tdClass} max-w-[320px] text-xs text-muted-foreground`}>
                    <div className="flex items-center gap-1.5">
                      <span className="truncate" title={ruleCriteriaSummary(rule, signerGroupNames)}>
                        {ruleCriteriaSummary(rule, signerGroupNames) || '—'}
                      </span>
                      {rule.matchRiskTierStale && (
                        <span
                          data-testid={`pam-rule-stale-tier-${rule.id}`}
                          title={
                            rule.matchRiskTierValidTiers && rule.matchRiskTierValidTiers.length > 0
                              ? t('pamPamRulesTab.staleTierBadge.tooltipWithTiers', {
                                  defaultValue:
                                    'Risk tier {{tier}} no longer matches anything this rule can select, so it can never match. Tiers currently in use: {{tiers}}.',
                                  tier: rule.matchRiskTier,
                                  tiers: rule.matchRiskTierValidTiers.join(', '),
                                })
                              : t('pamPamRulesTab.staleTierBadge.tooltip', {
                                  defaultValue:
                                    'Risk tier {{tier}} no longer matches anything this rule can select, so it can never match.',
                                  tier: rule.matchRiskTier,
                                })
                          }
                          className="inline-flex shrink-0 items-center gap-0.5 rounded px-1 py-0.5 text-[10px] font-semibold bg-amber-500/15 text-amber-600 dark:text-amber-400"
                        >
                          <AlertTriangle className="h-2.5 w-2.5" aria-hidden="true" />
                          {t('pamPamRulesTab.staleTierBadge.label', { defaultValue: 'Stale' })}
                        </span>
                      )}
                    </div>
                  </td>
                  <td
                    className={`${tdClass} whitespace-nowrap text-xs text-muted-foreground`}
                    data-testid={`pam-rule-scope-${rule.id}`}
                  >
                    {rule.siteId
                      ? siteNames[rule.siteId] ?? rule.siteId
                      : t('pamPamRulesTab.table.orgWide', { defaultValue: 'Org-wide' })}
                  </td>
                  <td className={`${tdClass} whitespace-nowrap`}>
                    <div className="flex items-center gap-1.5">
                      <span>{VERDICT_LABELS[rule.verdict]}</span>
                      {rule.suspendedVerdict && (
                        <span
                          data-testid={`pam-rule-suspended-badge-${rule.id}`}
                          title={t('pamPamRulesTab.suspendedBadge.tooltip', {
                            defaultValue:
                              'This rule auto-approved matching requests before an upgrade. It now requires manual approval until an admin re-approves it.',
                          })}
                          className="inline-flex shrink-0 items-center gap-0.5 rounded px-1 py-0.5 text-[10px] font-semibold bg-amber-500/15 text-amber-600 dark:text-amber-400"
                        >
                          <AlertTriangle className="h-2.5 w-2.5" aria-hidden="true" />
                          {t('pamPamRulesTab.suspendedBadge.label', {
                            defaultValue: 'Auto-approve suspended — re-approve',
                          })}
                        </span>
                      )}
                    </div>
                  </td>
                  <td className={tdClass}>
                    <Switch
                      checked={rule.enabled}
                      onToggle={() => void toggleEnabled(rule)}
                      testId={`pam-rule-toggle-${rule.id}`}
                    />
                  </td>
                  <td className={`${tdClass} whitespace-nowrap text-right`}>
                    <div className="inline-flex items-center gap-1.5">
                      {rule.suspendedVerdict && canManage && (
                        <button
                          type="button"
                          onClick={() => void reapproveRule(rule)}
                          data-testid={`pam-rule-reapprove-${rule.id}`}
                          className={btnPrimaryClass}
                        >
                          {t('pamPamRulesTab.actions.reapprove', { defaultValue: 'Re-approve' })}
                        </button>
                      )}
                      {canManage && (
                        <button
                          type="button"
                          onClick={() => setEditing(rule)}
                          data-testid={`pam-rule-edit-${rule.id}`}
                          className={btnOutlineClass}
                        >
                          {t('common:actions.edit', { defaultValue: 'Edit' })}
                        </button>
                      )}
                      {canManage && (
                        <button
                          type="button"
                          onClick={() => setDeleteTarget(rule)}
                          data-testid={`pam-rule-delete-${rule.id}`}
                          className={btnOutlineDestructiveClass}
                        >
                          {t('common:actions.delete', { defaultValue: 'Delete' })}
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <ConfirmDialog
        open={deleteTarget !== null}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => void confirmDeleteRule()}
        title={t('pamPamRulesTab.deleteDialog.title', { defaultValue: 'Delete PAM rule' })}
        message={t('pamPamRulesTab.deleteDialog.message', {
          defaultValue: 'Delete rule "{{name}}"? Elevation requests will no longer match it.',
          name: deleteTarget?.name ?? '',
        })}
        confirmLabel={t('pamPamRulesTab.deleteDialog.confirm', { defaultValue: 'Delete rule' })}
        variant="destructive"
        isLoading={deleting}
        confirmTestId="pam-rule-delete-confirm"
      />

      {(creating || editing) && (
        <PamRuleModal
          rule={editing}
          onClose={() => {
            setCreating(false);
            setEditing(null);
          }}
          onSaved={() => {
            setCreating(false);
            setEditing(null);
            void fetchRules();
          }}
        />
      )}
    </div>
  );
}
