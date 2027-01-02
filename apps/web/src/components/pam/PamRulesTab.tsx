import '@/lib/i18n';
import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, ListChecks, Plus } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { fetchAllSites } from '../../lib/fetchAllSites';
import { usePermissions } from '../../lib/permissions';
import { useSiteLimit } from '../../lib/siteLimit';
import { useOrgScope } from '../../hooks/useOrgScope';
import { useOrgStore } from '../../stores/orgStore';
import { mayHaveHappened, runAction, ActionError } from '../../lib/runAction';
import { navigateTo } from '@/lib/navigation';
import { showToast } from '../shared/Toast';
import { useListFocus } from '../shared/list/useListFocus';
import { useMayChange } from '../settings/PermissionFieldset';
import { useUnsavedForm } from '../settings/unsavedForms';
import ReadFailed from '../shared/ReadFailed';
import { CardField, ResponsiveTable } from '../shared/ResponsiveTable';
import SiteLimitNotice from '../shared/SiteLimitNotice';
import { ErrorState, OrgRequiredState, ReadRegion, StateRegion, useRead } from '../shared/states';
import { readListBody, rowsIn } from '../security/readListBody';
import { useLiveRead, type OnRead } from './useLiveRead';
import RuleCriteria, { NamedById, type Names } from './RuleCriteria';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import PamRuleModal from './PamRuleModal';
import { type PamRule, type PamUnmatchedVerdict, VERDICT_KEYS } from './types';
import {
  EmptyState,
  RowCard,
  RowCards,
  Switch,
  actionsClass,
  btnGhostClass,
  btnOutlineClass,
  btnOutlineDestructiveClass,
  btnPrimaryClass,
  selectClass,
  tableClass,
  tbodyClass,
  tdActionsClass,
  tdClass,
  thActionsClass,
  thClass,
  theadClass,
  theadRowClass,
  rowClass,
  useSeveralOrganizations,
} from './ui';
import { RowOrganization } from '../security/RowOrganization';
import { asList } from '@/lib/asList';

/** The default verdict that the server holds; `failed` when it did not say, `signed-out` when the sign-in page takes over. */
async function readVerdict(signal?: AbortSignal): Promise<PamUnmatchedVerdict | 'failed' | 'signed-out'> {
  try {
    const res = await fetchWithAuth('/pam/config', { signal });
    if (res.status === 401) {
      if (!signal?.aborted) void navigateTo('/login', { replace: true });
      return 'signed-out';
    }
    const verdict: unknown = res.ok ? (await res.json())?.config?.defaultUnmatchedVerdict : undefined;
    return verdict === 'require_approval' || verdict === 'auto_deny' ? verdict : 'failed';
  } catch {
    return 'failed';
  }
}

const namesOf = (list: { id: string; name: string }[]): Names => new Map(list.map((one) => [one.id, one.name]));

export default function PamRulesTab({ liveTick = 0, onRead }: { liveTick?: number; onRead?: OnRead }) {
  const { t } = useTranslation('security');
  const { can } = usePermissions();
  const canManage = can('pam', 'manage_policy');
  // Only once it is known that the permission is missing.
  const whyLocked = useMayChange('pam', 'manage_policy') ? undefined : t('pamPamRulesTab.requiresManagePolicy');
  const showOrg = useSeveralOrganizations();
  // The default verdict holds for the whole organization; a rule can hold for one site.
  const siteLimited = useSiteLimit() === 'limited';
  const [editing, setEditing] = useState<PamRule | null>(null);
  const [creating, setCreating] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<PamRule | null>(null);
  const [deleting, setDeleting] = useState(false);
  // GET /pam/rules returns only the ids of a site and a signer group; the names are read once.
  const siteNames = useRead<Names>('/orgs/sites', async (url, signal) =>
    namesOf(await fetchAllSites<{ id: string; name: string }>(url, { signal })));
  const groupNames = useRead<Names>('/pam/signer-groups', async (url, signal) =>
    namesOf(rowsIn((await readListBody<{ signerGroups?: { id: string; name: string }[] }>(await fetchWithAuth(url, { signal }))).signerGroups)));
  // Org default verdict for an elevation matching no policy and no rule. Shown
  // only once it was read: until then, and after a failed read, it is null.
  const [defaultVerdict, setDefaultVerdict] = useState<PamUnmatchedVerdict | null>(null);
  const [verdictDraft, setVerdictDraft] = useState<PamUnmatchedVerdict | null>(null);
  const [verdictFailed, setVerdictFailed] = useState(false);
  const [verdictAttempt, setVerdictAttempt] = useState(0);
  // A save got no answer and the setting could not be read again: `defaultVerdict` may be out of date.
  const [verdictUnsure, setVerdictUnsure] = useState(false);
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
    setDefaultVerdict(null);
    setVerdictDraft(null);
    setVerdictFailed(false);
    setVerdictUnsure(false);
    if (!verdictReadable) return;
    const controller = new AbortController();
    void readVerdict(controller.signal).then((verdict) => {
      if (controller.signal.aborted || verdict === 'signed-out') return;
      if (verdict === 'failed') setVerdictFailed(true);
      else setDefaultVerdict(verdict);
    });
    return () => controller.abort();
  }, [verdictKey, verdictReadable]);

  // A choice is a draft until Save: an arrow key on the closed list changes it at each step.
  const mayChangeVerdict = canManage && !siteLimited;
  const chosenVerdict = (mayChangeVerdict && verdictDraft) || defaultVerdict;
  const verdictUnknown = mayChangeVerdict && verdictUnsure;
  const verdictChanged = verdictUnknown || chosenVerdict !== defaultVerdict;
  const mayDiscardVerdict = !savingDefault && verdictChanged && !verdictUnknown;
  useUnsavedForm(verdictChanged);

  /** What the server holds now, beside the choice that stays. */
  const readVerdictAgain = async () => {
    const verdict = await readVerdict();
    if (verdictKeyRef.current !== verdictKey || verdict === 'signed-out') return;
    setVerdictUnsure(verdict === 'failed');
    if (verdict !== 'failed') setDefaultVerdict(verdict);
  };

  const retryVerdict = async () => {
    if (savingDefault) return;
    // Nothing is saved meanwhile: this older answer would hide it.
    setSavingDefault(true);
    try { await readVerdictAgain(); } finally { setSavingDefault(false); }
  };

  const saveDefaultVerdict = async () => {
    if (savingDefault || !verdictChanged || chosenVerdict === null) return;
    const next = chosenVerdict;
    const key = verdictKey;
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
          verdict: t(/* i18n-dynamic */ VERDICT_KEYS[next]),
        }),
        onUnauthorized: () => void navigateTo('/login', { replace: true }),
      });
      // The organization may have been left and read again before the save landed.
      if (verdictKeyRef.current === key) {
        setDefaultVerdict(next);
        setVerdictDraft(null);
        setVerdictUnsure(false);
      }
    } catch (err) {
      // The choice stays, to be sent again or discarded.
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) {
        showToast({
          type: 'error',
          message: t('pamPamRulesTab.errors.updateDefaultVerdict', {
            defaultValue: 'Failed to update default verdict',
          }),
        });
      }
      // It may be saved all the same: Discard must not claim the old verdict then.
      if (mayHaveHappened(err)) await readVerdictAgain();
    } finally {
      setSavingDefault(false);
    }
  };

  // The changes of a rule that wait, each until the list shows it: a second press would send the same again.
  const [waiting, setWaiting] = useState<ReadonlyMap<string, 'sent' | 'saved'>>(new Map());
  const markWaiting = (change: string, state: 'sent' | 'saved' | null) => setWaiting((prev) => {
    const next = new Map(prev);
    if (state) next.set(change, state);
    else next.delete(change);
    return next;
  });

  const read = useLiveRead(
    '/pam/rules',
    async (url, signal) => {
      try {
        const body = await readListBody<{ rules?: PamRule[] }>(await fetchWithAuth(url, { signal }));
        return rowsIn(body.rules).slice().sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name));
      } finally {
        if (!signal.aborted) setWaiting((prev) => new Map([...prev].filter(([, state]) => state === 'sent')));
      }
    },
    (list) => list.length > 0,
    liveTick,
    onRead,
  );

  const listRef = useRef<HTMLDivElement>(null);
  useListFocus(listRef, t('pamPamPage.tabs.rules'));

  // A rule that came later can need a name that came later too: each such id is looked up once more.
  const lookedUp = useRef(new Set<string>());
  useEffect(() => {
    const missing = (names: typeof siteNames, id: string | null | undefined) =>
      Boolean(id && names.data && !names.data.has(id) && !lookedUp.current.has(id));
    const sites = (read.data ?? []).filter((rule) => missing(siteNames, rule.siteId)).map((rule) => rule.siteId!);
    const groups = (read.data ?? []).filter((rule) => missing(groupNames, rule.matchSignerGroupId)).map((rule) => rule.matchSignerGroupId!);
    for (const id of [...sites, ...groups]) lookedUp.current.add(id);
    if (sites.length > 0) siteNames.reload();
    if (groups.length > 0) groupNames.reload();
  }, [read.data, siteNames.data, groupNames.data]);

  const toggleEnabled = async (rule: PamRule) => {
    const change = `toggle:${rule.id}`;
    if (waiting.has(change)) return;
    markWaiting(change, 'sent');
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
      markWaiting(change, 'saved');
      read.reload();
    } catch (err) {
      markWaiting(change, null);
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
    const change = `reapprove:${rule.id}`;
    if (waiting.has(change)) return;
    markWaiting(change, 'sent');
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
      markWaiting(change, 'saved');
      read.reload();
    } catch (err) {
      markWaiting(change, null);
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
      read.reload();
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

  // In the table and in a card the same parts have test ids of their own.
  const name = (rule: PamRule, testId: string) => (
    <>
      <div className="font-medium" data-testid={`${testId}-rule-name-${rule.id}`}>
        {rule.name}
      </div>
      {rule.description && (
        <div className="mt-0.5 max-w-[240px] truncate text-xs text-muted-foreground" title={rule.description}>
          {rule.description}
        </div>
      )}
    </>
  );
  const organization = (rule: PamRule) =>
    rule.orgId === null ? t('pamPamRequestsTab.filters.allOrganizations') : <RowOrganization orgId={rule.orgId} />;
  const criteria = (rule: PamRule, testId: string) => (
    <div className="flex items-start gap-1.5">
      <RuleCriteria rule={rule} groupNames={groupNames} />
      {rule.matchRiskTierStale && (
        <span
          data-testid={`${testId}-rule-stale-tier-${rule.id}`}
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
  );
  const site = (rule: PamRule) =>
    rule.siteId ? <NamedById id={rule.siteId} read={siteNames} /> : t('pamPamRulesTab.table.orgWide', { defaultValue: 'Org-wide' });
  const verdict = (rule: PamRule, testId: string) => (
    <div className="flex items-center gap-1.5 max-sm:flex-wrap max-sm:justify-end">
      <span>{t(/* i18n-dynamic */ VERDICT_KEYS[rule.verdict])}</span>
      {rule.suspendedVerdict && (
        <span
          data-testid={`${testId}-rule-suspended-badge-${rule.id}`}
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
  );
  const enabledSwitch = (rule: PamRule, testId: string) => (
    <Switch
      checked={rule.enabled}
      onToggle={() => void toggleEnabled(rule)}
      testId={`${testId}-rule-toggle-${rule.id}`}
      ariaLabel={`${t('pamPamRulesTab.table.enabled')}: ${rule.name}`}
      disabled={!canManage}
      ariaDisabled={waiting.has(`toggle:${rule.id}`)}
      title={whyLocked}
    />
  );
  const buttons = (rule: PamRule, testId: string) => (
    <>
      {rule.suspendedVerdict && (
        <button
          type="button"
          onClick={() => void reapproveRule(rule)}
          aria-disabled={waiting.has(`reapprove:${rule.id}`) || undefined}
          data-testid={`${testId}-rule-reapprove-${rule.id}`}
          aria-label={`${t('pamPamRulesTab.actions.reapprove')}: ${rule.name}`}
          className={btnPrimaryClass}
        >
          {t('pamPamRulesTab.actions.reapprove', { defaultValue: 'Re-approve' })}
        </button>
      )}
      <button
        type="button"
        onClick={() => setEditing(rule)}
        data-testid={`${testId}-rule-edit-${rule.id}`}
        // Not the switch: a second press there would turn the rule on or off.
        data-focus-first
        aria-label={`${t('common:actions.edit')}: ${rule.name}`}
        className={btnOutlineClass}
      >
        {t('common:actions.edit', { defaultValue: 'Edit' })}
      </button>
      <button
        type="button"
        onClick={() => setDeleteTarget(rule)}
        data-testid={`${testId}-rule-delete-${rule.id}`}
        aria-label={`${t('common:actions.delete')}: ${rule.name}`}
        className={btnOutlineDestructiveClass}
      >
        {t('common:actions.delete', { defaultValue: 'Delete' })}
      </button>
    </>
  );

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

      {whyLocked && (
        <p className="rounded-md border bg-muted/40 px-4 py-2 text-sm text-muted-foreground" data-testid="pam-rules-read-only">
          {whyLocked}
        </p>
      )}

      {orgRequired ? (
        <OrgRequiredState description={t('pamPamRulesTab.defaultVerdict.orgRequired')} />
      ) : (
        <StateRegion
          label={t('pamPamRulesTab.defaultVerdict.label')}
          className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border bg-card px-4 py-3 shadow-xs"
        >
          {defaultVerdict === null ? (
            <>
              <span className="text-sm font-medium">{t('pamPamRulesTab.defaultVerdict.label')}</span>
              {verdictFailed ? (
                <ErrorState
                  size="sm"
                  title={t('pamPamRulesTab.errors.loadDefaultVerdict')}
                  onRetry={() => setVerdictAttempt((n) => n + 1)}
                  testId="pam-default-verdict-error"
                  retryTestId="pam-default-verdict-retry"
                />
              ) : (
                <span className="text-sm text-muted-foreground" data-state-loading="" data-testid="pam-default-verdict-loading">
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
                value={chosenVerdict ?? defaultVerdict}
                onChange={(e) => { if (!savingDefault) setVerdictDraft(e.target.value as PamUnmatchedVerdict); }}
                disabled={!mayChangeVerdict}
                aria-disabled={savingDefault || undefined}
                data-testid="pam-default-unmatched-verdict"
                className={`${selectClass} disabled:opacity-50 aria-disabled:opacity-50`}
              >
                <option value="require_approval">
                  {t('pamPamRulesTab.defaultVerdict.requireApproval', { defaultValue: 'Require approval' })}
                </option>
                <option value="auto_deny">
                  {t('pamPamRulesTab.defaultVerdict.autoDeny', { defaultValue: 'Auto-deny' })}
                </option>
              </select>
              {mayChangeVerdict && (
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => void saveDefaultVerdict()}
                    aria-disabled={savingDefault || !verdictChanged}
                    aria-label={`${t('common:actions.save')}: ${t('pamPamRulesTab.defaultVerdict.label')}`}
                    data-testid="pam-default-verdict-save"
                    className={btnPrimaryClass}
                  >
                    {t('common:actions.save')}
                  </button>
                  <button
                    type="button"
                    onClick={() => { if (mayDiscardVerdict) setVerdictDraft(null); }}
                    aria-disabled={!mayDiscardVerdict}
                    aria-label={`${t('pamPamRulesTab.defaultVerdict.discard')}: ${t('pamPamRulesTab.defaultVerdict.label')}`}
                    data-testid="pam-default-verdict-discard"
                    className={btnGhostClass}
                  >
                    {t('pamPamRulesTab.defaultVerdict.discard')}
                  </button>
                </div>
              )}
            </>
          )}
          {verdictUnsure && (
            <ReadFailed
              message={t('pamPamRulesTab.errors.loadDefaultVerdict')}
              onRetry={retryVerdict}
              retrying={savingDefault}
              testId="pam-default-verdict-unsure"
              retryTestId="pam-default-verdict-unsure-retry"
            />
          )}
          <span className="text-xs text-muted-foreground">
            {t('pamPamRulesTab.defaultVerdict.help', {
              defaultValue: 'Verdict when an elevation matches no policy or rule.',
            })}
          </span>
          {siteLimited && canManage && <SiteLimitNotice about="defaultVerdict" />}
        </StateRegion>
      )}

      <div ref={listRef}>
      <ReadRegion
        read={read}
        label={t('pamPamPage.tabs.rules')}
        errorTitle={t('pamPamRulesTab.errors.load')}
        layout="rows"
        testId="pam-rules"
      >
        {(rules) => {
          // Only a name that a rule needs is missed.
          const failedNames = [
            ...(rules.some((rule) => rule.siteId) ? [siteNames] : []),
            ...(rules.some((rule) => rule.matchSignerGroupId) ? [groupNames] : []),
          ].filter((names) => names.error);
          return (
      <div className="space-y-4">
      {failedNames.length > 0 && (
        <ReadFailed
          variant="warning"
          message={t('pamPamRulesTab.names.failed')}
          onRetry={() => failedNames.forEach((names) => names.reload())}
          testId="pam-rules-names"
          retryTestId="pam-rules-names-retry"
        />
      )}
      {read.stale && (
        <ReadFailed
          variant="warning"
          message={t('pamPamRulesTab.errors.load')}
          onRetry={read.reload}
          retrying={read.loading}
          testId="pam-rules-stale"
          retryTestId="pam-rules-stale-retry"
        />
      )}

      {rules.length === 0 ? (
        <EmptyState
          icon={ListChecks}
          title={t('pamPamRulesTab.empty.title', { defaultValue: 'No PAM rules yet' })}
          description={t('pamPamRulesTab.empty.description', {
            defaultValue: 'Without rules, every elevation request waits for a manual decision.',
          })}
        />
      ) : (
        <ResponsiveTable
          table={(
            <table className={tableClass}>
              <thead className={theadClass}>
                <tr className={theadRowClass}>
                  <th className={thClass}>{t('pamPamRulesTab.table.priority', { defaultValue: 'Priority' })}</th>
                  <th className={thClass}>{t('pamPamRulesTab.table.name', { defaultValue: 'Name' })}</th>
                  {showOrg && <th className={thClass}>{t('common:labels.organization')}</th>}
                  <th className={thClass}>{t('pamPamRulesTab.table.criteria', { defaultValue: 'Criteria' })}</th>
                  <th className={thClass}>{t('pamPamRulesTab.table.scope', { defaultValue: 'Scope' })}</th>
                  <th className={thClass}>{t('pamPamRulesTab.table.verdict', { defaultValue: 'Verdict' })}</th>
                  <th className={`${thActionsClass} text-right`}>{t('pamPamRulesTab.table.enabled', { defaultValue: 'Enabled' })}</th>
                </tr>
              </thead>
              <tbody className={tbodyClass}>
                {rules.map((rule) => (
                  <tr key={rule.id} className={rowClass} data-focus-row={rule.id} data-testid={`pam-rule-row-${rule.id}`}>
                    <td className={`${tdClass} tabular-nums text-muted-foreground`}>{rule.priority}</td>
                    <td className={tdClass}>
                      {name(rule, 'pam')}
                    </td>
                    {showOrg && (
                      <td className={tdClass}>
                        {organization(rule)}
                      </td>
                    )}
                    <td className={`${tdClass} min-w-[220px] max-w-[320px] text-xs text-muted-foreground`} data-testid={`pam-rule-criteria-${rule.id}`}>
                      {criteria(rule, 'pam')}
                    </td>
                    <td
                      className={`${tdClass} max-w-[240px] text-xs text-muted-foreground`}
                      data-testid={`pam-rule-scope-${rule.id}`}
                    >
                      {site(rule)}
                    </td>
                    <td className={`${tdClass} whitespace-nowrap`}>
                      {verdict(rule, 'pam')}
                    </td>
                    <td className={tdActionsClass}>
                      <div className={actionsClass}>
                        {enabledSwitch(rule, 'pam')}
                        {canManage && buttons(rule, 'pam')}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          cards={(
            <RowCards>
              {rules.map((rule) => (
                <RowCard
                  key={rule.id}
                  id={rule.id}
                  testId={`pam-rule-card-${rule.id}`}
                  title={name(rule, 'pam-card')}
                  actions={canManage ? buttons(rule, 'pam-card') : null}
                >
                  {showOrg && <CardField label={t('common:labels.organization')}>{organization(rule)}</CardField>}
                  <CardField label={t('pamPamRulesTab.table.priority')}>{rule.priority}</CardField>
                  <CardField label={t('pamPamRulesTab.table.criteria')}>{criteria(rule, 'pam-card')}</CardField>
                  <CardField label={t('pamPamRulesTab.table.scope')}>{site(rule)}</CardField>
                  <CardField label={t('pamPamRulesTab.table.verdict')}>{verdict(rule, 'pam-card')}</CardField>
                  <CardField label={t('pamPamRulesTab.table.enabled')}>{enabledSwitch(rule, 'pam-card')}</CardField>
                </RowCard>
              ))}
            </RowCards>
          )}
        />
      )}
      </div>
          );
        }}
      </ReadRegion>
      </div>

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
            read.reload();
          }}
        />
      )}
    </div>
  );
}
