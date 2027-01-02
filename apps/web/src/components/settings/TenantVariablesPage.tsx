import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { useOrgStore } from '../../stores/orgStore';
import { usePermissions } from '@/lib/permissions';
import { KeyRound, Lock, Plus } from 'lucide-react';
import type { FilterFieldDefinition, TenantVariable } from '@breeze/shared';
import { applyOrgId, fetchWithAuth, useAuthStore } from '../../stores/auth';
import { ActionError, handleActionError, runAction } from '@/lib/runAction';
import { loginPathWithNext, useJwtClaims } from '@/lib/authScope';
import { navigateTo } from '@/lib/navigation';
import { useDefaultOwnerScope, type OwnerScope } from '@/hooks/useDefaultOwnerScope';
import { useOrgScope } from '@/hooks/useOrgScope';
import { oneValuePerField, valueOfField } from '../patches/oneValueFilter';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { Drawer } from '../shared/Drawer';
import { EmptyState } from '../shared/EmptyState';
import { EntityLink } from '../shared/EntityLink';
import { FilterBar } from '../shared/filter/FilterBar';
import { useListFilterHash, type ListFilterHashState } from '../shared/filter/useListFilterHash';
import type { LegacyFilterKeys } from '../shared/filter/legacyFilterKeys';
import type { QuickFilter } from '../shared/filter/types';
import { ObjectList, type ListColumn, type ListQueryState, type ListSource, type ObjectAction } from '../shared/list';
import { PageHeader } from '../shared/PageHeader';
import { useDiscardGuard } from './useDiscardGuard';
import { useUnlinkedSearch } from './useUnlinkedSearch';
import { ErrorState } from '../shared/states/ErrorState';
import { LoadingState } from '../shared/states/LoadingState';
import { StateRegion } from '../shared/states/StateRegion';
import { showToast } from '../shared/Toast';
import { loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../shared/states/loadError';

interface Draft {
  key: string;
  value: string;
  isSecret: boolean;
  description: string;
  ownerScope: OwnerScope;
  /** The organization of a new variable for one; '' while none is chosen. */
  orgId: string;
}

/** `chooseOrg`: no organization was selected when the form opened, so it asks for one. */
type Editing = { id?: string; original?: TenantVariable; chooseOrg?: boolean; draft: Draft } | null;

/** What is missing, and the field of the form it is about. */
interface Issue {
  field: 'key' | 'value' | 'orgId';
  text: string;
}
const issueId = (field: Issue['field']) => `tenant-variable-issue-${field}`;

const UNAUTHORIZED = () => void navigateTo(loginPathWithNext(), { replace: true });
const KEY_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

const SCOPES = ['partner', 'organization'] as const satisfies readonly TenantVariable['ownerScope'][];
const SCOPE_VALUES = { scope: SCOPES };
const isScope = (value: string | undefined): value is TenantVariable['ownerScope'] => SCOPES.some((scope) => scope === value);
/** Links of before held the scope in a key of its own; one that is not known shows every scope, as it did. */
const LEGACY_FILTER_KEYS: LegacyFilterKeys = {
  scope: ([value]) => (isScope(value) ? { field: 'scope', operator: 'equals', value } : undefined),
};
const LEGACY_SORT_KEYS = { key: 'key', scope: 'scope', description: 'description' };
/** Never the value: an order by it would tell something about a secret. */
const sortAllowed = (key: string) => key in LEGACY_SORT_KEYS;
const COLUMNS = ['key', 'value', 'scope', 'description'];
const variableId = (variable: TenantVariable) => variable.id;
const variableKey = (variable: TenantVariable) => variable.key;

const scopeLabelsOf = (t: TFunction) => ({ partner: t('tenantVariablesPage.editor.allOrgs'), organization: t('tenantVariablesPage.editor.thisOrg') });

/** With one scope in view there is nothing to choose. */
export function tenantVariableFilterFields(t: TFunction, oneScope = false): FilterFieldDefinition[] {
  return oneScope ? [] : [{
    key: 'scope', label: t('tenantVariablesPage.fields.scope'), category: 'variable', categoryLabel: t('tenantVariablesPage.title'),
    type: 'enum', operators: ['equals'], enumValues: [...SCOPES], enumLabels: scopeLabelsOf(t),
  }];
}

/** The value is not searched, so the list never tells whether a secret holds a text. */
function matchesVariable(variable: TenantVariable, { filter, search }: ListQueryState): boolean {
  const scope = valueOfField(filter, 'scope');
  if (scope !== null && variable.ownerScope !== scope) return false;
  const wanted = search.trim().toLowerCase();
  return variable.key.toLowerCase().includes(wanted) || (variable.description ?? '').toLowerCase().includes(wanted);
}

const inputCls = 'w-full rounded-md border bg-background px-2.5 py-1.5 text-sm';

/**
 * The value is not in the list: a secret is never sent, and one that cannot be
 * decrypted is null. An empty field then keeps what is stored.
 */
const keepsStoredValue = (variable: TenantVariable) => variable.isSecret || variable.value === null;

function emptyDraft(ownerScope: OwnerScope, orgId: string): Draft {
  return { key: '', value: '', isSecret: false, description: '', ownerScope, orgId };
}

function draftFrom(variable: TenantVariable): Draft {
  return {
    key: variable.key,
    value: keepsStoredValue(variable) ? '' : variable.value ?? '',
    isSecret: variable.isSecret,
    description: variable.description ?? '',
    ownerScope: variable.ownerScope,
    orgId: variable.orgId ?? ''
  };
}

/** `error` is null when the session ended: the sign-in page takes over. */
type VariableListResult = { ok: true; data: TenantVariable[] } | { ok: false; error: LoadError | null };

/** What `GET /tenant-variables/:id/usage` said, for the question before a delete. */
type Usage = 'loading' | 'unknown' | { scripts: { id: string; name: string }[]; totalScripts: number };

// Module-level (survives an Astro soft-navigation remount, since the JS module
// graph stays loaded across it — see lib/orgSwitch.ts): coalesce an identical
// in-flight GET across component instances. An org switch fires the "re-run on
// org switch" effect below on the STILL-MOUNTED outgoing page instance (whose
// result is discarded on unmount) moments before the soft navigation tears it
// down and mounts a fresh instance that fetches again on its own mount —
// without this, the same query goes out twice for one switch (#6103).
//
// The cache stores the PARSED result, not the raw Response: a Response body
// can only be read once, so handing the same in-flight Response to two
// coalesced callers would throw "body stream already read" on whichever
// awaits `.json()` second (an uncaught rejection inside `void load()`, with
// no setError/setLoading cleanup for that caller).
let inFlightListKey: string | null = null;
let inFlightListRequest: Promise<VariableListResult> | null = null;

function fetchVariableList(
  url: string,
  ambientOrgId: string | null,
  options: { fresh?: boolean } = {}
): Promise<VariableListResult> {
  // Key on the fully-resolved URL (post orgId injection), matching exactly
  // what fetchWithAuth will request — not the raw path. Two calls for the
  // same path but different orgs (a rapid org switch landing mid-flight) must
  // never be coalesced into the wrong tenant's data.
  const key = applyOrgId(url, { ambient: ambientOrgId });
  // `fresh` is for the reload after a save/delete: joining a GET that was
  // already in flight BEFORE the mutation committed would repaint the
  // pre-mutation list. Such a reload always issues its own request.
  if (!options.fresh && inFlightListKey === key && inFlightListRequest) {
    return inFlightListRequest;
  }
  const request = (async (): Promise<VariableListResult> => {
    try {
      const response = await fetchWithAuth(url);
      const body = (await response.json().catch(() => null)) as { data?: TenantVariable[] } | null;
      if (!response.ok || !body?.data) {
        return { ok: false, error: loadErrorFromStatus(response.ok ? 500 : response.status, body) };
      }
      return { ok: true, data: body.data };
    } catch (err) {
      return { ok: false, error: loadErrorFromThrown(err) };
    }
  })();
  inFlightListKey = key;
  inFlightListRequest = request;
  void request.finally(() => {
    if (inFlightListKey === key) {
      inFlightListKey = null;
      inFlightListRequest = null;
    }
  });
  return request;
}

/**
 * Tenant variables management (#3409). A variable is defined once — for one
 * org or for every org under the partner — and referenced from scripts.
 */
export default function TenantVariablesPage() {
  const { t } = useTranslation('settings');
  const { isPartnerScope, defaultOwnerScope } = useDefaultOwnerScope();
  const orgScope = useOrgScope();
  const organizations = useOrgStore((s) => s.organizations);
  const { can } = usePermissions();
  const mayManage = can('variables', 'manage');
  // A value for all organizations asks for access to all of them. Unknown until
  // the session is read; the server decides either way.
  const mayManageAll = useAuthStore((s) => s.user?.canManagePartnerWide ?? true);
  // What the service asks of a change to such a row: a partner session with
  // access to all organizations, or a system one.
  const claims = useJwtClaims();
  const isSystemScope = claims.status === 'resolved' && claims.claims.scope === 'system';
  const mayManagePartnerRows = isSystemScope || (isPartnerScope && mayManageAll);
  // A session of one organization has no page for its record.
  const mayOpenOrg = claims.status === 'resolved' && claims.claims.scope !== 'organization' && can('organizations', 'read');
  const partnerOnly = isPartnerScope && orgScope.scope === 'all';

  const [variables, setVariables] = useState<TenantVariable[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<LoadError | null>(null);
  const [editing, setEditing] = useState<Editing>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  // Counts the refusals: the same list drawn anew is read out again.
  const [refusals, setRefusals] = useState(0);
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState<TenantVariable | null>(null);
  const [usage, setUsage] = useState<Usage>('loading');
  const [removing, setRemoving] = useState(false);

  const supports = useMemo(() => oneValuePerField(SCOPE_VALUES, t('common:longTail.psa.PsaConnectionList.filterNotHere')), [t]);
  // The address holds the scope, never the search: that text can be a secret.
  const allScopes = useUnlinkedSearch(useListFilterHash({ supports, legacyKeys: LEGACY_FILTER_KEYS }));
  // With all organizations in view there is one scope only. The chosen one waits in the address.
  const filterState = useMemo<ListFilterHashState>(() => (partnerOnly ? { ...allScopes, filter: null } : allScopes), [allScopes, partnerOnly]);

  const loadSeq = useRef(0);
  // The reload after a save or a delete leaves the list on screen.
  const [background, setBackground] = useState(false);
  const load = useCallback(async (options: { fresh?: boolean } = {}) => {
    const seq = ++loadSeq.current;
    setLoading(true);
    setBackground(options.fresh === true);
    // A selected org includes its inherited partner rows. All Organizations
    // instead lists only partner-wide definitions (#5353).
    const result = await fetchVariableList(
      partnerOnly ? '/tenant-variables?scope=partner' : '/tenant-variables',
      orgScope.orgId,
      options
    );
    // An answer for the organization selected before must not land under this one.
    if (seq !== loadSeq.current) return;
    // The session ended and the sign-in page takes over: this is no empty list.
    if (!result.ok && result.error === null) return;
    if (result.ok) setVariables(result.data);
    setError(result.ok ? null : result.error);
    setLoading(false);
  }, [partnerOnly, orgScope.orgId]);

  // The scope on screen when the answer to a change comes, for a switch meanwhile.
  const latest = useRef({ load, partnerOnly, orgId: orgScope.orgId });
  latest.current = { load, partnerOnly, orgId: orgScope.orgId };

  // Re-run on an org switch (not just mount): `load()` reads whatever org
  // fetchWithAuth currently injects, so a stale list otherwise lingers on
  // screen after switching orgs while save() already posts against the new
  // one (#5354). Follows the SsoProvidersPage pattern (`orgScope.scope` +
  // `orgScope.orgId` deps).
  useEffect(() => {
    setVariables([]);
    setError(null);
    void load();
  }, [load, orgScope.scope, orgScope.orgId]);

  const openNew = () => {
    setIssues([]);
    setEditing({ chooseOrg: orgScope.orgId === null, draft: emptyDraft(isPartnerScope && mayManageAll ? defaultOwnerScope : 'organization', orgScope.orgId ?? '') });
  };

  const openEdit = (variable: TenantVariable) => {
    setIssues([]);
    setEditing({ id: variable.id, original: variable, draft: draftFrom(variable) });
  };

  const closeEditor = () => {
    setEditing(null);
    setIssues([]);
  };

  const blankDraft = editing && (editing.original ? draftFrom(editing.original) : emptyDraft(editing.draft.ownerScope, editing.draft.orgId));
  const dirty = editing !== null && JSON.stringify(editing.draft) !== JSON.stringify(blankDraft);
  const { requestClose, discardDialog } = useDiscardGuard({ dirty, busy: saving, onClose: closeEditor });

  const patchDraft = (patch: Partial<Draft>) => {
    setEditing((e) => (e ? { ...e, draft: { ...e.draft, ...patch } } : e));
    // A reason goes with the change that answers it: a new owner may need no
    // organization, and a secret that stays one no new value.
    const answered = new Set<string>(Object.keys(patch));
    if ('ownerScope' in patch) answered.add('orgId');
    if (patch.isSecret && editing?.original?.isSecret) answered.add('value');
    setIssues((shown) => shown.filter(({ field }) => !answered.has(field)));
  };
  const refusal = (field: Issue['field']) =>
    (issues.some((issue) => issue.field === field) ? { 'aria-invalid': true, 'aria-describedby': issueId(field) } : {});

  const save = useCallback(async () => {
    if (!editing || saving) return;
    const draft = editing.draft;
    const isCreate = editing.id === undefined;
    const problems: Issue[] = [];
    const refuse = (field: Issue['field'], text: string) => problems.push({ field, text });

    if (isCreate && !KEY_PATTERN.test(draft.key)) refuse('key', t('tenantVariablesPage.issues.key'));
    if (isCreate && !draft.value) refuse('value', t('tenantVariablesPage.issues.value'));
    // Turning off "secret" cannot reveal the stored value, so the API demands a
    // replacement — say so here rather than round-tripping for the 400.
    if (!isCreate && editing.original?.isSecret && !draft.isSecret && !draft.value) {
      refuse('value', t('tenantVariablesPage.issues.unsecret'));
    }
    if (editing.original && !keepsStoredValue(editing.original) && !draft.value) refuse('value', t('tenantVariablesPage.issues.value'));
    if (isCreate && draft.ownerScope === 'organization' && !draft.orgId) {
      refuse('orgId', t('tenantVariablesPage.issues.org'));
    }
    if (problems.length > 0) {
      setIssues(problems);
      setRefusals((count) => count + 1);
      return;
    }

    setIssues([]);
    setSaving(true);
    const elsewhere = isCreate && draft.ownerScope === 'organization' && (partnerOnly || (orgScope.orgId !== null && orgScope.orgId !== draft.orgId))
      ? organizations.find((org) => org.id === draft.orgId)?.name
      : undefined;
    const description = draft.description.trim() ? draft.description.trim() : null;

    try {
      const saved = await runAction<{ data?: TenantVariable }>({
        // Kept inline rather than hoisted: the no-silent-mutations guard is a
        // lexical AST check, so a thunk defined outside the runAction(...) call
        // reads as an unwrapped mutation even when passed straight in (#2429).
        request: isCreate
          ? () => {
              const body: Record<string, unknown> = {
                ownerScope: draft.ownerScope,
                key: draft.key,
                value: draft.value,
                isSecret: draft.isSecret,
                description
              };
              if (draft.ownerScope === 'organization') body.orgId = draft.orgId;
              return fetchWithAuth('/tenant-variables', { method: 'POST', body: JSON.stringify(body) });
            }
          : () => {
              // Omitting `value` is the no-clobber path — it keeps the stored
              // (encrypted) value, which is the only way to edit a secret.
              const body: Record<string, unknown> = { isSecret: draft.isSecret, description };
              if (draft.value && draft.value !== editing.original?.value) body.value = draft.value;
              return fetchWithAuth(`/tenant-variables/${editing.id}`, {
                method: 'PUT',
                body: JSON.stringify(body)
              });
            },
        errorFallback: t('tenantVariablesPage.toasts.saveFailed'),
        onUnauthorized: UNAUTHORIZED
      });
      // The window goes, the row shows what was saved, then the message; the list is read behind them.
      closeEditor();
      const row = saved?.data;
      if (row?.id && !elsewhere) {
        setVariables((shown) => {
          // The answer to a change does not name the organization.
          const before = shown.find(({ id }) => id === row.id);
          const orgName = row.orgName ?? before?.orgName ?? organizations.find((org) => org.id === row.orgId)?.name ?? null;
          const next = { ...before, ...row, orgName };
          if (before) return shown.map((variable) => (variable === before ? next : variable));
          const sameList = latest.current.partnerOnly === partnerOnly && latest.current.orgId === orgScope.orgId;
          return sameList ? [...shown, next] : shown;
        });
      }
      showToast({
        type: 'success',
        // The list of all organizations does not hold the variable of one.
        message: elsewhere
          ? t('tenantVariablesPage.toasts.savedForOrg', { organization: elsewhere })
          : t('tenantVariablesPage.toasts.saved'),
      });
      void latest.current.load({ fresh: true });
    } catch (err) {
      if (!(err instanceof ActionError)) throw err;
      // ActionError already toasted via runAction; keep the editor open.
    } finally {
      setSaving(false);
    }
  }, [editing, saving, partnerOnly, orgScope.orgId, organizations, t]);

  // The question names the scripts that use the variable: without it they fail.
  const usageSeq = useRef(0);
  const askDelete = (variable: TenantVariable) => {
    const seq = ++usageSeq.current;
    setDeleting(variable);
    setUsage('loading');
    void (async () => {
      let next: Usage = 'unknown';
      try {
        const res = await fetchWithAuth(`/tenant-variables/${variable.id}/usage`);
        const body = res.ok ? ((await res.json().catch(() => null)) as { data?: Exclude<Usage, string> } | null) : null;
        if (body?.data) next = body.data;
      } catch { /* said in the dialog */ }
      if (seq === usageSeq.current) setUsage(next);
    })();
  };

  const remove = async () => {
    if (!deleting || removing) return;
    const { id } = deleting;
    setRemoving(true);
    try {
      await runAction({
        request: () => fetchWithAuth(`/tenant-variables/${id}`, { method: 'DELETE' }),
        errorFallback: t('tenantVariablesPage.toasts.deleteFailed'),
        onUnauthorized: UNAUTHORIZED
      });
      // The question and the row go at once, then the message; the list is read behind them.
      setDeleting(null);
      setVariables((shown) => shown.filter((variable) => variable.id !== id));
      showToast({ type: 'success', message: t('tenantVariablesPage.toasts.deleted') });
      void latest.current.load({ fresh: true });
    } catch (err) {
      // ActionError already toasted via runAction; the dialog stays open.
      handleActionError(err, t('tenantVariablesPage.toasts.deleteFailed'));
    } finally {
      setRemoving(false);
    }
  };

  /**
   * An org session may READ the partner-wide variables it inherits but cannot
   * edit them — the API answers 404 for those, so the row actions are hidden
   * rather than offered and then rejected.
   */
  const canManage = (variable: TenantVariable) => mayManage && (variable.ownerScope === 'organization' || mayManagePartnerRows);

  // The organization's own value wins over the one for all organizations.
  const ownValues = new Map(variables.filter((v) => v.ownerScope === 'organization').map((v) => [v.key, v]));
  const replacedBy = (variable: TenantVariable) => (variable.ownerScope === 'partner' ? ownValues.get(variable.key) : undefined);

  // The endpoint returns the whole list (#5354): the browser sorts, searches and pages it.
  const source = useMemo<ListSource<TenantVariable, never>>(
    () => ({ kind: 'static', whole: true, rows: variables, matches: matchesVariable, supports }),
    [variables, supports],
  );
  const scopeLabels = scopeLabelsOf(t);
  const fields = useMemo(() => tenantVariableFilterFields(t, partnerOnly), [t, partnerOnly]);
  const scopeChips = SCOPES.map<QuickFilter>((scope) => ({
    id: scope, label: scopeLabels[scope], condition: { field: 'scope', operator: 'equals', value: scope },
  }));

  const columns: ListColumn<TenantVariable>[] = [
    {
      id: 'key',
      label: t('tenantVariablesPage.fields.key'),
      locked: true,
      card: 'title',
      sortKey: 'key',
      exportValue: variableKey,
      cell: (variable) => (
        <span className="break-all font-mono text-xs" data-testid={`tenant-variable-key-${variable.key}`}>{`{{var.${variable.key}}}`}</span>
      ),
    },
    {
      id: 'value',
      label: t('tenantVariablesPage.fields.value'),
      cell: (variable) => (variable.isSecret ? (
        <span className="inline-flex items-center gap-1 text-muted-foreground" data-testid="tenant-variable-secret-mask">
          <Lock className="h-3 w-3" aria-hidden="true" />
          <span className="sr-only">{t('tenantVariablesPage.fields.isSecret')}</span>
          <span aria-hidden="true">••••••••</span>
        </span>
      ) : variable.value === null ? (
        <span className="text-xs text-destructive-ink">{t('tenantVariablesPage.valueUnreadable')}</span>
      ) : (
        <span className="break-all font-mono text-xs">{variable.value}</span>
      )),
    },
    {
      id: 'scope',
      label: t('tenantVariablesPage.fields.scope'),
      sortKey: 'scope',
      exportValue: (variable) => (variable.ownerScope === 'partner' ? scopeLabels.partner : variable.orgName ?? null),
      cell: (variable) => {
        const own = replacedBy(variable);
        return (
          <div>
            {variable.ownerScope === 'partner' ? (
              <span
                className="rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary"
                data-testid="tenant-variable-all-orgs-badge"
              >
                {scopeLabels.partner}
              </span>
            ) : variable.orgId && variable.orgName && mayOpenOrg ? (
              <EntityLink kind="org" id={variable.orgId} name={variable.orgName} tone="muted" className="text-xs" />
            ) : (
              <span className="text-xs text-muted-foreground">{variable.orgName ?? scopeLabels.organization}</span>
            )}
            {own && (
              <p className="mt-1 text-xs text-muted-foreground" data-testid={`tenant-variable-replaced-${variable.id}`}>
                {t('tenantVariablesPage.replacedByOwn', { organization: own.orgName ?? scopeLabels.organization })}
              </p>
            )}
          </div>
        );
      },
    },
    {
      id: 'description',
      label: t('tenantVariablesPage.fields.description'),
      sortKey: 'description',
      exportValue: (variable) => variable.description || null,
      cell: (variable) => <span className="text-muted-foreground">{variable.description || '—'}</span>,
    },
  ];

  const action = (
    id: string,
    label: string,
    act: (variable: TenantVariable) => void,
    more: Pick<ObjectAction<TenantVariable, never>, 'primary' | 'confirm' | 'accessibleName'>,
  ): ObjectAction<TenantVariable, never> => ({
    id,
    label,
    surfaces: ['row'],
    visibleFor: canManage,
    appliesTo: () => true,
    run: async (targets) => {
      const variable = targets.mode === 'ids' ? variables.find((v) => v.id === targets.ids[0]) : undefined;
      if (variable) act(variable);
    },
    ...more,
  });
  const actions = [
    action('edit', t('common:actions.edit'), openEdit, {
      primary: true,
      accessibleName: (variable) => `${t('common:actions.edit')}: ${variable.key}`,
    }),
    action('delete', t('common:actions.delete'), askDelete, { confirm: 'destructive' }),
  ];

  return (
    <div className="space-y-6" data-testid="tenant-variables-page">
      <PageHeader
        title={t('tenantVariablesPage.title')}
        description={t('tenantVariablesPage.description')}
        actions={mayManage && (
        <button
          type="button"
          onClick={openNew}
          className="inline-flex h-10 items-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90"
          data-testid="tenant-variable-create-button"
        >
          <Plus className="h-4 w-4" />
          {t('tenantVariablesPage.actions.add')}
        </button>
        )}
      />

      {partnerOnly && (
        <p className="text-sm text-muted-foreground" data-testid="tenant-variables-org-note">
          {t('tenantVariablesPage.orgOwnedNote')}
        </p>
      )}

      <StateRegion label={t('tenantVariablesPage.title')}>
      {error && (
        <ErrorState
          title={t('tenantVariablesPage.errors.load')}
          message={error.message}
          onRetry={error.retryable ? () => void load({ fresh: true }) : undefined}
          busy={loading}
          testId="tenant-variables-error"
        />
      )}
      {error && variables.length === 0 ? null : loading && !(background && variables.length > 0) ? (
        <LoadingState layout="rows" columns={5} label={t('tenantVariablesPage.loading')} testId="tenant-variables-loading" />
      ) : (
        <ObjectList<TenantVariable, never>
          listId="settings.variables"
          label={t('tenantVariablesPage.title')}
          object={t('tenantVariablesPage.object')}
          columns={columns}
          defaultColumns={COLUMNS}
          source={source}
          filterState={filterState}
          legacySortKeys={LEGACY_SORT_KEYS}
          sortAllowed={sortAllowed}
          getRowId={variableId}
          getRowLabel={variableKey}
          rowSelection={false}
          actions={actions}
          toolbar={(api) => (
            <FilterBar
              state={api}
              fields={fields}
              quickFilters={partnerOnly ? undefined : scopeChips}
              supports={supports}
              advanced={false}
              search={{ scope: t('tenantVariablesPage.filters.searchPlaceholder'), wait: false }}
              testId="tenant-variables-filter"
            />
          )}
          states={{
            empty: (
              <EmptyState
                icon={<KeyRound className="h-8 w-8" aria-hidden="true" />}
                title={t('tenantVariablesPage.empty.title')}
                description={t('tenantVariablesPage.empty.description')}
                testId="tenant-variables-empty"
              />
            ),
          }}
          testId="tenant-variables"
        />
      )}
      </StateRegion>

      <Drawer
        open={editing !== null}
        onClose={requestClose}
        closeDisabled={saving}
        title={editing?.id === undefined ? t('tenantVariablesPage.editor.newTitle') : t('tenantVariablesPage.editor.editTitle')}
        width="max-w-lg"
        dataTestId="tenant-variable-drawer"
      >
        {editing && (
        <div className="overflow-y-auto p-4" data-testid="tenant-variable-editor">

          <div className="grid gap-4">
            {editing.id === undefined && isPartnerScope && (
              <fieldset className="space-y-2 rounded-md border p-3" data-testid="tenant-variable-owner-scope">
                <legend className="px-1 text-xs font-medium uppercase text-muted-foreground">
                  {t('tenantVariablesPage.editor.scopeLegend')}
                </legend>
                {mayManageAll && <label className="flex items-center gap-2 text-sm">
                  <input
                    type="radio"
                    name="tenant-variable-owner"
                    value="partner"
                    checked={editing.draft.ownerScope === 'partner'}
                    onChange={() => patchDraft({ ownerScope: 'partner' })}
                    data-testid="tenant-variable-owner-partner"
                  />
                  {t('tenantVariablesPage.editor.allOrgs')}{' '}
                  <span className="text-muted-foreground">{t('tenantVariablesPage.editor.allOrgsHint')}</span>
                </label>}
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="radio"
                    name="tenant-variable-owner"
                    value="organization"
                    checked={editing.draft.ownerScope === 'organization'}
                    onChange={() => patchDraft({ ownerScope: 'organization' })}
                    data-testid="tenant-variable-owner-org"
                  />
                  {editing.chooseOrg ? t('tenantVariablesPage.editor.oneOrg') : t('tenantVariablesPage.editor.thisOrg')}
                </label>
              </fieldset>
            )}

            {editing.chooseOrg && editing.draft.ownerScope === 'organization' && (
              <label className="block space-y-1 text-sm">
                <span className="font-medium">{t('common:labels.organization')}</span>
                <select
                  className={inputCls}
                  value={editing.draft.orgId}
                  {...refusal('orgId')}
                  onChange={(e) => patchDraft({ orgId: e.target.value })}
                  data-testid="tenant-variable-org-select"
                >
                  <option value="" disabled>{t('apiKeyForm.selectOrganization')}</option>
                  {organizations.map((org) => <option key={org.id} value={org.id}>{org.name}</option>)}
                </select>
              </label>
            )}

            <label className="space-y-1 text-sm">
              <span className="font-medium">{t('tenantVariablesPage.fields.key')}</span>
              <input
                className={inputCls}
                value={editing.draft.key}
                {...refusal('key')}
                disabled={editing.id !== undefined}
                onChange={(e) => patchDraft({ key: e.target.value })}
                placeholder="s1_site_token"
                data-testid="tenant-variable-key-input"
              />
              <span className="block text-xs text-muted-foreground">
                {editing.id === undefined
                  ? t('tenantVariablesPage.fields.keyHint')
                  : t('tenantVariablesPage.fields.keyImmutable')}
              </span>
            </label>

            <label className="space-y-1 text-sm">
              <span className="font-medium">{t('tenantVariablesPage.fields.value')}</span>
              {/* A plain value may hold line breaks, which a one-line field drops. */}
              {editing.draft.isSecret ? (
                <input
                  className={inputCls}
                  type="password"
                  autoComplete="new-password"
                  value={editing.draft.value}
                  {...refusal('value')}
                  onChange={(e) => patchDraft({ value: e.target.value })}
                  data-testid="tenant-variable-value-input"
                />
              ) : (
                <textarea
                  className={inputCls}
                  rows={3}
                  value={editing.draft.value}
                  {...refusal('value')}
                  onChange={(e) => patchDraft({ value: e.target.value })}
                  data-testid="tenant-variable-value-input"
                />
              )}
              {editing.original && keepsStoredValue(editing.original) && (
                <span className="block text-xs text-muted-foreground">
                  {t('tenantVariablesPage.fields.valueKeepHint')}
                </span>
              )}
            </label>

            <label className="space-y-1 text-sm">
              <span className="font-medium">{t('tenantVariablesPage.fields.description')}</span>
              <input
                className={inputCls}
                value={editing.draft.description}
                onChange={(e) => patchDraft({ description: e.target.value })}
                data-testid="tenant-variable-description-input"
              />
            </label>

            <label className="flex items-center gap-2 text-sm">
              <input
                type="checkbox"
                checked={editing.draft.isSecret}
                onChange={(e) => patchDraft({ isSecret: e.target.checked })}
                data-testid="tenant-variable-secret-toggle"
              />
              <span>{t('tenantVariablesPage.fields.isSecret')}</span>
              <span className="text-xs text-muted-foreground">{t('tenantVariablesPage.fields.isSecretHint')}</span>
            </label>
          </div>

          {/* Beside Save, where the person is; in the page before the text comes, or it would not be read out. */}
          <div role="alert">
            {issues.length > 0 && (
              <ul
                key={refusals}
                className="mt-4 list-disc space-y-1 rounded-md border border-destructive/40 bg-destructive/10 px-6 py-2 text-sm text-destructive-ink"
                data-testid="tenant-variable-issues"
              >
                {issues.map(({ field, text }) => (
                  <li key={field} id={issueId(field)}>{text}</li>
                ))}
              </ul>
            )}
          </div>

          <div className="mt-4 flex gap-2">
            <button
              type="button"
              // `save` itself sends nothing twice; `disabled` would drop the focus.
              onClick={() => void save()}
              aria-disabled={saving}
              className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
              data-testid="tenant-variable-save"
            >
              {t('tenantVariablesPage.actions.save')}
            </button>
            <button
              type="button"
              onClick={requestClose}
              className="rounded-md border px-3 py-1.5 text-sm"
              data-testid="tenant-variable-cancel"
            >
              {t('tenantVariablesPage.actions.cancel')}
            </button>
          </div>
        </div>
        )}
      </Drawer>
      {discardDialog}

      <ConfirmDialog
        open={deleting !== null}
        onClose={() => setDeleting(null)}
        onConfirm={() => void remove()}
        title={t('tenantVariablesPage.delete.title', { name: deleting?.key ?? '' })}
        message={t('tenantVariablesPage.delete.message')}
        confirmLabel={t('common:actions.delete')}
        isLoading={removing}
        confirmDisabled={usage === 'loading'}
        confirmTestId="tenant-variable-delete-confirm"
        dialogTestId="tenant-variable-delete-dialog"
      >
        <div className="mt-3 text-sm" data-testid="tenant-variable-usage" aria-live="polite">
          {usage === 'loading' ? (
            <p className="text-muted-foreground">{t('tenantVariablesPage.delete.usageLoading')}</p>
          ) : usage === 'unknown' ? (
            <p className="text-destructive">{t('tenantVariablesPage.delete.usageUnknown')}</p>
          ) : usage.totalScripts === 0 ? (
            <p>{t('tenantVariablesPage.delete.usageNone')}</p>
          ) : (
            <>
              <p className="font-medium">{t('tenantVariablesPage.delete.usedBy', { count: usage.totalScripts })}</p>
              <ul className="mt-1 list-disc pl-5">
                {usage.scripts.map((script) => (
                  <li key={script.id}>
                    {can('scripts', 'read') ? <EntityLink kind="script" id={script.id} name={script.name} /> : script.name}
                  </li>
                ))}
              </ul>
              {usage.totalScripts > usage.scripts.length && (
                <p className="mt-1 text-muted-foreground">
                  {t('tenantVariablesPage.delete.moreScripts', { count: usage.totalScripts - usage.scripts.length })}
                </p>
              )}
            </>
          )}
          <p className="mt-2 text-xs text-muted-foreground">{t('tenantVariablesPage.delete.packagesNote')}</p>
        </div>
      </ConfirmDialog>
    </div>
  );
}
