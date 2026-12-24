import { useState, useEffect, useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowLeft, History, Copy } from 'lucide-react';
import ScriptForm, { type ScriptFormValues, type ScriptSubmitValues } from './ScriptForm';
import { mappingToRows } from './ScriptFormSchema';
import ScriptProvenancePanel from './ScriptProvenancePanel';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { ScopeBadge } from '../shared/ScopeBadge';
import { RecordState } from '../shared/record';
import { loadErrorFromThrown, readBody, StateRegion, type LoadError } from '../shared/states';
import { showToast } from '../shared/Toast';
import { navigateTo } from '@/lib/navigation';
import { useJwtClaims } from '@/lib/authScope';
import { runAction, handleActionError } from '@/lib/runAction';
import { cloneScript } from '@/lib/api/scripts';
import { draftPrompt, takeScriptDraft } from '@/lib/scriptDraftHandoff';
import { useScriptAiStore } from '@/stores/scriptAiStore';
import Breadcrumbs from '../layout/Breadcrumbs';
// Initializes the shared i18next singleton. Islands hydrate independently, so
// an island that hydrates before whichever other island happens to pull i18n in
// would otherwise render raw keys (and mismatch the SSR markup).
import '../../lib/i18n';
import { usePageItemName } from '../layout/usePageItemName';

type ScriptEditPageProps = {
  scriptId?: string;
};

type ScriptScope = {
  orgId: string | null;
  partnerId: string | null;
  isSystem: boolean;
};

export default function ScriptEditPage({ scriptId }: ScriptEditPageProps) {
  const { t } = useTranslation('scripts');
  return (
    <StateRegion label={t('scriptEditPage.object')}>
      <ScriptEditor scriptId={scriptId} />
    </StateRegion>
  );
}

function ScriptEditor({ scriptId }: ScriptEditPageProps) {
  const { t } = useTranslation('scripts');
  const [script, setScript] = useState<ScriptFormValues | null>(null);
  const [scriptScope, setScriptScope] = useState<ScriptScope | null>(null);
  const [loadState, setLoadState] = useState<'loading' | 'ready' | LoadError>(scriptId ? 'loading' : 'ready');
  const [error, setError] = useState<string>();
  const [submitting, setSubmitting] = useState(false);
  const [duplicating, setDuplicating] = useState(false);

  const isNew = !scriptId;
  // Read-once hand-off from a research draft request; new scripts only.
  const [draft] = useState(() => (!scriptId ? takeScriptDraft() : null));
  useEffect(() => {
    if (!draft) return;
    useScriptAiStore.getState().openPanel();
    useScriptAiStore.getState().setDraftInput(draftPrompt(draft));
  }, [draft]);
  const { organizations } = useOrgStore();
  const jwt = useJwtClaims();
  const jwtScope = jwt.status === 'resolved' ? jwt.claims.scope : null;

  // An answer that a newer read has overtaken is dropped.
  const readSeq = useRef(0);
  const fetchScript = useCallback(async () => {
    if (!scriptId) return;

    const mine = ++readSeq.current;
    try {
      setLoadState('loading');
      const response = await fetchWithAuth(`/scripts/${scriptId}`);
      if (response.status === 401) {
        void navigateTo('/login', { replace: true });
        return;
      }
      const data = await readBody<any>(response);
      if (mine !== readSeq.current) return;
      const scriptData = data?.script ?? data;
      // Without the script the form would open empty, and Save would write that over the stored one.
      if (typeof scriptData?.name !== 'string') throw new Error('script: the answer came without it');
      const scopeOrgId: string | null = scriptData.orgId ?? null;
      setScript({
        name: scriptData.name,
        description: scriptData.description || '',
        // Loose-file imports predating the 'Custom' default have no category.
        category: scriptData.category || 'Custom',
        language: scriptData.language,
        osTypes: scriptData.osTypes,
        content: scriptData.content || '',
        parameters: scriptData.parameters || [],
        timeoutSeconds: scriptData.timeoutSeconds || 300,
        runAs: scriptData.runAs || 'system',
        exitCodeSeverityMapping: mappingToRows(scriptData.exitCodeSeverityMapping),
        // #5129 — seed the security-review checkboxes from what is already
        // acknowledged, so an ordinary edit re-submits the existing approval
        // instead of appearing to revoke it.
        acknowledgedSecurityPatterns: scriptData.acknowledgedSecurityPatterns ?? [],
        // Seed the "Available to" re-scope picker from the current scope
        // (issue #1734): org_id NULL = partner-wide ("All Orgs"), else a
        // specific org. The picker only renders for partner-scope users.
        availability: scopeOrgId ? 'org' : 'partner',
        orgId: scopeOrgId ?? undefined,
      });
      setScriptScope({
        orgId: scopeOrgId,
        partnerId: scriptData.partnerId ?? null,
        isSystem: scriptData.isSystem ?? false,
      });
      setLoadState('ready');
    } catch (err) {
      if (mine !== readSeq.current) return;
      const failure = loadErrorFromThrown(err);
      if (failure) setLoadState(failure); // none: the session ended, and the auth redirect handles it
    }
  }, [scriptId]);

  useEffect(() => {
    fetchScript();
  }, [fetchScript]);

  const handleSubmit = async (values: ScriptSubmitValues, options?: { navigate?: boolean }) => {
    setSubmitting(true);
    setError(undefined);

    try {
      const url = isNew ? '/scripts' : `/scripts/${scriptId}`;
      const method = isNew ? 'POST' : 'PUT';

      type ScriptPayload = Omit<ScriptSubmitValues, 'availability' | 'orgId'> & {
        availability?: 'org' | 'partner';
        orgId?: string | null;
      };
      const { availability: _availability, orgId: _orgId, ...baseValues } = values;
      let payload: ScriptPayload = baseValues;
      if (isNew) {
        if (values.availability === 'org') {
          // Org-specific script: use the selected orgId from the form or fall back to the current org
          const orgId = values.orgId || useOrgStore.getState().currentOrgId || undefined;
          payload = { ...baseValues, availability: 'org', orgId };
        } else {
          // Partner-wide (default) or single-org user: let the backend resolve
          payload = { ...baseValues, availability: 'partner' };
        }
      } else {
        // Edit: forward the re-scope fields only for partner-scope users whose
        // scope actually differs from the script's current scope (issue #1734).
        // Org-scope users can't re-scope (the picker is hidden and the backend
        // 403s them), so strip the seeded `availability`/`orgId` for them.
        const canRescope =
          jwtScope === 'partner' && !scriptScope?.isSystem && _availability !== undefined;
        if (canRescope) {
          const targetOrgId = _availability === 'org' ? (_orgId || undefined) : null;
          const scopeUnchanged = (scriptScope?.orgId ?? null) === (targetOrgId ?? null);
          if (!scopeUnchanged) {
            payload = { ...baseValues, availability: _availability, orgId: targetOrgId };
          }
        }
      }

      const response = await fetchWithAuth(url, {
        method,
        body: JSON.stringify(payload)
      });

      if (!response.ok) {
        let errorMessage = t('scriptEditPage.errors.save');
        try {
          const data = await response.json();
          if (data.error) errorMessage = data.error;
        } catch { /* non-JSON response body (e.g. proxy error page) */ }
        throw new Error(errorMessage);
      }

      showToast({ type: 'success', message: isNew ? t('scriptEditPage.toast.created') : t('scriptEditPage.toast.saved') });
      // Keep the local scope in sync after an in-place save that re-scoped the
      // script — a later save would otherwise compare against the stale scope,
      // strip the availability fields as "unchanged", and silently leave the
      // script on the wrong scope.
      if (!isNew && payload.availability !== undefined) {
        setScriptScope(prev => prev ? { ...prev, orgId: payload.orgId ?? null } : prev);
      }
      // Test-run saves stay in the editor (navigate: false); the explicit Save
      // button keeps its return-to-list behavior.
      if (options?.navigate !== false) void navigateTo('/scripts');
    } catch (err) {
      setError(err instanceof Error ? err.message : t('scriptEditPage.errors.generic'));
      throw err; // re-throw so ScriptForm knows the save failed
    } finally {
      setSubmitting(false);
    }
  };

  const handleCancel = () => {
    void navigateTo('/scripts');
  };

  // #4887: duplicate the script being edited and land on the new copy — the
  // point of duplicating is to edit it now, not to return to the list.
  const handleDuplicate = async () => {
    if (!scriptId || duplicating) return;
    setDuplicating(true);
    try {
      const cloned = await runAction<{ id: string }>({
        request: () => cloneScript(scriptId),
        errorFallback: t('scriptEditPage.errors.duplicate'),
        onUnauthorized: () => void navigateTo('/login', { replace: true }),
      });
      // runAction only throws on a non-2xx/network failure — a 2xx response
      // whose body is missing `id` (never happens today: the route always
      // returns the inserted row) would otherwise silently do nothing but
      // reset `duplicating`, with no toast and no navigation. Surface it
      // rather than assume the contract always holds.
      if (cloned?.id) void navigateTo(`/scripts/${cloned.id}`);
      else showToast({ message: t('scriptEditPage.errors.duplicate'), type: 'error' });
    } catch (err) {
      handleActionError(err, t('scriptEditPage.errors.duplicate'));
    } finally {
      setDuplicating(false);
    }
  };

  usePageItemName(script?.name);

  if (scriptId && loadState !== 'ready') {
    const refused = typeof loadState === 'object' && loadState.kind === 'forbidden';
    return (
      <RecordState
        id={scriptId}
        object={t('scriptEditPage.object')}
        home={{ href: '/scripts', label: t('scriptEditPage.actions.backToScripts') }}
        copy={{ errorTitle: t('scriptEditPage.errors.fetch') }}
        status={loadState}
        onRetry={refused ? undefined : () => void fetchScript()}
        testId="script"
      />
    );
  }

  return (
    <div className="space-y-6" data-testid="script-edit-page">
      <Breadcrumbs items={[
        { label: t('scriptEditPage.breadcrumb.scripts'), href: '/scripts' },
        { label: isNew ? t('scriptEditPage.breadcrumb.new') : (script?.name || t('scriptEditPage.breadcrumb.edit')) }
      ]} />
      <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
        <div className="flex min-w-0 flex-wrap items-center gap-4">
          <a
            href="/scripts"
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-md border hover:bg-muted"
            aria-label={t('scriptEditPage.actions.backToScripts')}
          >
            <ArrowLeft className="h-5 w-5" />
          </a>
          <h1 className="text-xl font-semibold tracking-tight">
            {isNew ? t('scriptEditPage.title.new') : (script?.name || t('scriptEditPage.title.edit'))}
          </h1>
          {!isNew && scriptScope && (
            <ScopeBadge
              orgId={scriptScope.orgId}
              partnerId={scriptScope.partnerId}
              isSystem={scriptScope.isSystem}
              orgName={organizations.find(o => o.id === scriptScope.orgId)?.name}
            />
          )}
        </div>
        {!isNew && (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void handleDuplicate()}
              disabled={duplicating}
              className="inline-flex h-10 items-center justify-center gap-2 rounded-md border px-4 text-sm font-medium transition hover:bg-muted disabled:cursor-not-allowed disabled:opacity-60"
            >
              <Copy className="h-4 w-4" />
              {t('scriptEditPage.actions.duplicate')}
            </button>
            <a
              href={`/scripts/${scriptId}/executions`}
              className="inline-flex h-10 items-center justify-center gap-2 rounded-md border px-4 text-sm font-medium transition hover:bg-muted"
            >
              <History className="h-4 w-4" />
              {t('scriptEditPage.actions.executionHistory')}
            </a>
          </div>
        )}
      </div>

      {error && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </div>
      )}

      {!isNew && scriptId && <ScriptProvenancePanel scriptId={scriptId} />}

      <ScriptForm
        onSubmit={handleSubmit}
        onCancel={handleCancel}
        defaultValues={script || (draft ? {
          name: draft.title,
          language: draft.language,
          osTypes: draft.language === 'bash' ? ['linux', 'macos'] : draft.language === 'python' ? ['windows', 'linux', 'macos'] : ['windows'],
        } : undefined)}
        submitLabel={isNew ? t('scriptEditPage.actions.create') : t('scriptEditPage.actions.saveChanges')}
        loading={submitting}
        isNew={isNew}
        isSystemScript={scriptScope?.isSystem ?? false}
        scriptId={scriptId}
      />
    </div>
  );
}
