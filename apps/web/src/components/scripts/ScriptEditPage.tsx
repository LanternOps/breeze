import { useState, useEffect, useLayoutEffect, useCallback, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { History, Copy, Play, Trash2 } from 'lucide-react';
import ScriptForm, { type ScriptFormValues, type ScriptSubmitValues } from './ScriptForm';
import { mappingToRows } from './ScriptFormSchema';
import ScriptProvenancePanel from './ScriptProvenancePanel';
import { ScriptScope } from './ScriptScope';
import { ScriptCopyWindow, useCopyOwner } from './ScriptTarget';
import { scriptLockText, useScriptLock, useScriptOwnerLock } from './useScriptLock';
import ScriptExecutionModal from './ScriptExecutionModal';
import { useRunSites } from './useRunSites';
import { useAskedLinks } from './useAskedLinks';
import { followRun } from './followRun';
import { deleteScriptsAfterUndo, ScriptDeleteDialog } from './deleteScripts';
import type { ScriptParameter } from './ScriptFormSchema';
import type { Script } from './ScriptList';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { PageHeader } from '../shared/PageHeader';
import { useDiscardGuard } from '../settings/useDiscardGuard';
import { RecordState } from '../shared/record';
import { loadErrorFromThrown, readBody, StateRegion, type LoadError } from '../shared/states';
import { showToast } from '../shared/Toast';
import { navigateTo } from '@/lib/navigation';
import { replaceUrl } from '@/lib/replaceUrl';
import { listAddress, useListAddress } from '@/lib/listAddress';
import { useJwtClaims } from '@/lib/authScope';
import { ActionError, runAction, handleActionError } from '@/lib/runAction';
import { cloneScript } from '@/lib/api/scripts';
import { usePermissions } from '@/lib/permissions';
import { postScriptExecute, type ScriptExecuteResult, type ScriptRunTarget } from '@/lib/scriptExecute';
import { fetchAllScripts } from '@/lib/scriptsFetch';
import { draftPrompt, takeScriptDraft, type ScriptDraftHandoff } from '@/lib/scriptDraftHandoff';
import { useScriptAiStore } from '@/stores/scriptAiStore';
import Breadcrumbs from '../layout/Breadcrumbs';
// Initializes the shared i18next singleton. Islands hydrate independently, so
// an island that hydrates before whichever other island happens to pull i18n in
// would otherwise render raw keys (and mismatch the SSR markup).
import '../../lib/i18n';
import { usePageItemName } from '../layout/usePageItemName';

/** How long a confirmed departure has before the page counts as still here; as in `lib/unsavedWork.ts`. */
const LEAVING_GRACE_MS = 1000;

type ScriptEditPageProps = {
  scriptId?: string;
};

type ScriptScope = {
  orgId: string | null;
  partnerId: string | null;
  isSystem: boolean;
};

type StoredScript = Script & { parameters?: ScriptParameter[]; content?: string };

export default function ScriptEditPage({ scriptId }: ScriptEditPageProps) {
  const { t } = useTranslation('scripts');
  return (
    <StateRegion label={t('scriptEditPage.object')}>
      <ScriptEditor scriptId={scriptId} />
    </StateRegion>
  );
}

function ScriptEditor({ scriptId: openedId }: ScriptEditPageProps) {
  const { t } = useTranslation(['scripts', 'common']);
  const home = useListAddress('scripts');
  // A new script that was changed while it was made stays in the form, and is that script from then on.
  const [created, setCreated] = useState<StoredScript | null>(null);
  const madeRef = useRef<StoredScript | null>(null);
  const scriptId = openedId ?? created?.id;
  const [script, setScript] = useState<ScriptFormValues | null>(null);
  const [scriptScope, setScriptScope] = useState<ScriptScope | null>(null);
  const [loadState, setLoadState] = useState<'loading' | 'ready' | LoadError>(openedId ? 'loading' : 'ready');
  const [error, setError] = useState<string>();
  // That an organization is missing is said at its picker, anything else beside Save.
  const [ownerError, setOwnerError] = useState<string>();
  const [submitting, setSubmitting] = useState(false);
  const [duplicating, setDuplicating] = useState(false);
  const [asksOwner, setAsksOwner] = useState(false);

  const [dirty, setDirty] = useState(false);
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  // Counts the changes of the form, so that an answer about them is not taken for later ones.
  const edits = useRef(0);
  const noteEdit = useCallback(() => { edits.current += 1; }, []);
  const [running, setRunning] = useState<StoredScript | null>(null);
  const runSites = useRunSites(running);
  const [asksDelete, setAsksDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [deleted, setDeleted] = useState(false);
  const [saves, setSaves] = useState(0);
  // Where the page goes once the form holds nothing more to ask about.
  const [leaving, setLeaving] = useState<{ to: string } | null>(null);
  // A departure that was given up leaves the page here with its edits: they are guarded again.
  useEffect(() => {
    if (!leaving) return;
    let over = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stay = () => { if (!over) setLeaving(null); };
    void (async () => {
      const mode = await navigateTo(leaving.to);
      if (over) return;
      if (mode === 'stayed') stay();
      // The browser may be loading the next page by itself: guarded at once, it would ask a second time.
      else timer = setTimeout(stay, LEAVING_GRACE_MS);
    })();
    return () => { over = true; clearTimeout(timer); };
  }, [leaving]);
  // The name as it is stored: a save before a test run stays on this page.
  const [storedName, setStoredName] = useState<string>();
  const { can, permissions } = usePermissions(); // UX gates; the API enforces them

  // While it is not known, the fields stay as they are and nothing is offered: see `useMayChange`.
  const lock = useScriptLock(scriptScope);
  const ownerLock = useScriptOwnerLock();

  const isNew = !scriptId;
  // Read-once hand-off from a research draft request; new scripts only. Only the
  // browser has it, so the first render is the server's, without it: React keeps
  // the server's classes while hydrating. It is taken after that render was
  // committed, so a render React repeats or gives up cannot lose it, and the
  // form shows it before the next paint.
  const [draft, setDraft] = useState<ScriptDraftHandoff | null>(null);
  useLayoutEffect(() => {
    if (openedId) return;
    const taken = takeScriptDraft();
    // Nothing is no news: in development React runs this a second time.
    if (!taken) return;
    setDraft(taken);
    useScriptAiStore.getState().openPanel();
    useScriptAiStore.getState().setDraftInput(draftPrompt(taken));
  }, [openedId]);
  const jwt = useJwtClaims();
  const jwtScope = jwt.status === 'resolved' ? jwt.claims.scope : null;

  // An answer that a newer read has overtaken is dropped.
  const readSeq = useRef(0);
  const fetchScript = useCallback(async () => {
    if (!openedId) return;

    const mine = ++readSeq.current;
    try {
      setLoadState('loading');
      const response = await fetchWithAuth(`/scripts/${openedId}`);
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
        // A script without a category keeps none until somebody chooses one.
        category: scriptData.category || '',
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
      setStoredName(scriptData.name);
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
  }, [openedId]);

  useEffect(() => {
    fetchScript();
  }, [fetchScript]);

  const handleSubmit = async (values: ScriptSubmitValues) => {
    setSubmitting(true);
    setError(undefined);
    setOwnerError(undefined);
    let lacksOwner = false;
    let ownerMissing = false;

    try {
      const url = isNew ? '/scripts' : `/scripts/${scriptId}`;
      const method = isNew ? 'POST' : 'PUT';

      type ScriptPayload = Omit<ScriptSubmitValues, 'availability' | 'orgId' | 'category'> & {
        category?: string;
        availability?: 'org' | 'partner';
        orgId?: string | null;
      };
      const { availability: _availability, orgId: _orgId, ...typed } = values;
      // Nobody chose a category: nothing is stored in its place.
      const baseValues = { ...typed, category: typed.category || undefined };
      let payload: ScriptPayload = baseValues;
      if (isNew) {
        if (values.availability === 'org') {
          // Org-specific script: use the selected orgId from the form or fall back to the current org
          const orgId = values.orgId || useOrgStore.getState().currentOrgId || undefined;
          lacksOwner = !orgId;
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
          const storedOrgId = scriptScope?.orgId ?? null;
          // A script made on this page without choosing an organization went to the one of the header;
          // the form does not know that one, and it is no wish to change the owner.
          const unchosen = created ? storedOrgId : null;
          const targetOrgId = _availability === 'org' ? (_orgId || unchosen) : null;
          // Without an organization it is sent all the same: the server refuses it, and nothing says "saved".
          lacksOwner = _availability === 'org' && targetOrgId === null;
          if (lacksOwner || targetOrgId !== storedOrgId) {
            payload = { ...baseValues, availability: _availability, orgId: targetOrgId };
          }
        }
      }

      const stored = await runAction<StoredScript | null>({
        request: () => fetchWithAuth(url, { method, body: JSON.stringify(payload) }),
        errorFallback: t('scriptEditPage.errors.save'),
        // The server says it with the name of a field, and without a code.
        friendly: (reason) => {
          ownerMissing = lacksOwner && reason.startsWith('orgId is required');
          return ownerMissing ? t('scriptEditPage.errors.noOwner', { picker: t('scriptForm.availability.title') }) : undefined;
        },
        successMessage: isNew ? t('scriptEditPage.toast.created') : t('scriptEditPage.toast.saved'),
        onUnauthorized: () => void navigateTo('/login', { replace: true }),
      });
      if (isNew) madeRef.current = stored;
      setStoredName(values.name);
      setSaves((count) => count + 1);
      // Keep the local scope in sync after an in-place save that re-scoped the
      // script — a later save would otherwise compare against the stale scope,
      // strip the availability fields as "unchanged", and silently leave the
      // script on the wrong scope.
      if (!isNew && payload.availability !== undefined) {
        setScriptScope(prev => prev ? { ...prev, orgId: payload.orgId ?? null } : prev);
      }
    } catch (err) {
      handleActionError(err, t('scriptEditPage.errors.save'));
      // It stays in the form, which is long, and the toast is gone by then.
      if (!(err instanceof ActionError && err.status === 401)) {
        (ownerMissing ? setOwnerError : setError)(err instanceof ActionError ? err.message : t('scriptEditPage.errors.save'));
      }
      throw err; // re-throw so ScriptForm knows the save failed
    } finally {
      setSubmitting(false);
    }
  };

  const goOnWithCreated = () => {
    const made = madeRef.current;
    if (openedId || created) return;
    if (!made?.id) {
      // Without its id a second Save would make a second script.
      void navigateTo(listAddress('scripts'));
      return;
    }
    setCreated(made);
    setScriptScope({ orgId: made.orgId ?? null, partnerId: made.partnerId ?? null, isSystem: made.isSystem ?? false });
    replaceUrl(`/scripts/${made.id}`);
  };

  const cancel = useDiscardGuard({ dirty, holdsPage: false, busy: submitting || duplicating, onClose: () => setLeaving({ to: listAddress('scripts') }) });
  const links = useAskedLinks(dirty, (to, saved) => (saved ? void navigateTo(to) : setLeaving({ to })));

  const duplicatingRef = useRef(false);
  const givenUp = useRef({ dirty: false, edits: 0 });
  // #4887: duplicate the script being edited and land on the new copy — the
  // point of duplicating is to edit it now, not to return to the list.
  const handleDuplicate = async (orgId?: string) => {
    if (!scriptId || duplicatingRef.current) return;
    duplicatingRef.current = true;
    setDuplicating(true);
    const { dirty: gaveUp, edits: editsGivenUp } = givenUp.current;
    try {
      const cloned = await runAction<{ id: string }>({
        request: () => cloneScript(scriptId, orgId ? { orgId } : undefined),
        errorFallback: t('scriptEditPage.errors.duplicate'),
        onUnauthorized: () => void navigateTo('/login', { replace: true }),
      });
      setAsksOwner(false);
      // runAction only throws on a non-2xx/network failure — a 2xx response
      // whose body is missing `id` (never happens today: the route always
      // returns the inserted row) would otherwise silently do nothing but
      // reset `duplicating`, with no toast and no navigation. Surface it
      // rather than assume the contract always holds.
      if (cloned?.id) {
        // Typed while the copy was made: nobody gave that up, so it is asked about, and the person can stay.
        const typedSince = dirtyRef.current && (!gaveUp || edits.current !== editsGivenUp);
        showToast({ message: typedSince ? t('scriptEditPage.toast.copyMade') : t('scriptEditPage.toast.duplicated'), type: 'success' });
        if (typedSince) links.ask(`/scripts/${cloned.id}`);
        // A link that was clicked meanwhile is the later wish, and its edits were given up already.
        else setLeaving({ to: links.take() ?? `/scripts/${cloned.id}` });
      } else showToast({ message: t('scriptEditPage.errors.duplicate'), type: 'error' });
    } catch (err) {
      handleActionError(err, t('scriptEditPage.errors.duplicate'));
    } finally {
      duplicatingRef.current = false;
      setDuplicating(false);
    }
  };
  const copyOwner = useCopyOwner();
  const startDuplicate = () => {
    // What the person gave up is what there is now, not what the assistant writes while the organization is chosen.
    givenUp.current = { dirty: dirtyRef.current, edits: edits.current };
    const owner = scriptScope ? copyOwner(scriptScope) : {};
    if (owner === 'ask') setAsksOwner(true);
    else void handleDuplicate(owner.orgId);
  };

  // Asked before the copy is made: the page goes to the copy, which takes the stored text.
  const duplicate = useDiscardGuard({
    dirty,
    holdsPage: false,
    busy: submitting || duplicating,
    onClose: startDuplicate,
    question: {
      title: t('scriptEditPage.duplicateUnsaved.title'),
      message: t('scriptEditPage.duplicateUnsaved.message'),
      confirmLabel: t('scriptEditPage.duplicateUnsaved.confirm'),
    },
  });

  // The categories typed for other scripts are choices here too.
  const [categories, setCategories] = useState<{ names: string[]; unread: boolean }>({ names: [], unread: false });
  const readCategories = useCallback(async () => {
    try {
      const { data } = await fetchAllScripts<Script>();
      setCategories({ names: [...new Set(data.map((row) => row.category).filter(Boolean))].sort(), unread: false });
    } catch (err) {
      console.warn('[ScriptEditPage] could not read the categories of the scripts', err);
      setCategories((prev) => ({ ...prev, unread: true }));
    }
  }, []);
  useEffect(() => { void readCategories(); }, [readCategories]);

  const runAsked = useRef(false);
  const handleRun = async () => {
    if (!scriptId || runAsked.current) return;
    runAsked.current = true;
    try {
      // The run takes the stored script, so the dialog shows that one: a test run can have saved it since.
      const body = await readBody<{ script?: StoredScript } & StoredScript>(await fetchWithAuth(`/scripts/${scriptId}`));
      // Changed meanwhile: the button is off now, and the line below it says why.
      if (!dirtyRef.current) setRunning(body.script ?? body);
    } catch (err) {
      console.warn('[ScriptEditPage] could not read the script to run', err);
      if (loadErrorFromThrown(err)) showToast({ type: 'error', message: t('scriptEditPage.errors.fetch') });
    } finally {
      runAsked.current = false;
    }
  };

  const handleExecute = async (
    id: string,
    target: ScriptRunTarget,
    parameters: Record<string, string | number | boolean>,
    runAs: 'system' | 'user',
  ): Promise<ScriptExecuteResult> => {
    // A failure is thrown to the dialog, which shows it.
    const result = await postScriptExecute(id, target, parameters, runAs, t('scriptsPage.errors.execute'));
    followRun(id, target, result);
    return result;
  };

  // The time for Undo and the request go on without the page; only what it shows then is its own.
  const here = useRef(true);
  useEffect(() => {
    here.current = true;
    return () => { here.current = false; };
  }, []);
  const deleteButton = useRef<HTMLButtonElement>(null);
  const handleDelete = () => {
    setAsksDelete(false);
    if (!scriptId) return;
    setDeleting(true);
    deleteScriptsAfterUndo([{ id: scriptId, name: storedName ?? '' }], {
      t,
      onKept: () => {
        if (!here.current) return;
        setDeleting(false);
        // Undo stands in a message that closes with it. Who is somewhere else by now stays there.
        const at = document.activeElement;
        if (at?.closest('[data-toast-type]')) deleteButton.current?.focus();
        // Nobody asked to go there, so the page does not move either.
        else if (!at || at === document.body) deleteButton.current?.focus({ preventScroll: true });
      },
      onDeleted: () => { if (here.current) setDeleted(true); },
    });
  };
  // Once the form is gone: it would ask about unsaved changes of a script that is no more.
  useEffect(() => { if (deleted) void navigateTo(listAddress('scripts')); }, [deleted]);

  usePageItemName(isNew ? undefined : storedName);

  if (deleted) return null;

  if (scriptId && loadState !== 'ready') {
    const refused = typeof loadState === 'object' && loadState.kind === 'forbidden';
    return (
      <RecordState
        id={scriptId}
        object={t('scriptEditPage.object')}
        home={{ href: home, label: t('scriptEditPage.actions.backToScripts') }}
        copy={{ errorTitle: t('scriptEditPage.errors.fetch') }}
        status={loadState}
        onRetry={refused ? undefined : () => void fetchScript()}
        testId="script"
      />
    );
  }

  const mayRun = !isNew && can('scripts', 'execute');
  const mayDelete = can('scripts', 'delete') && scriptScope !== null && ownerLock(scriptScope) === null;

  return (
    <div className="space-y-6" data-testid="script-edit-page" ref={links.root}>
      <Breadcrumbs items={[
        { label: t('scriptEditPage.breadcrumb.scripts'), href: home },
        { label: isNew ? t('scriptEditPage.breadcrumb.new') : (storedName || t('scriptEditPage.breadcrumb.edit')) }
      ]} />
      {/* The name of a script may be one long word: it breaks. */}
      <div className="break-words">
        <PageHeader
          title={isNew ? t('scriptEditPage.title.new') : (storedName || t('scriptEditPage.title.edit'))}
          badge={!isNew && scriptScope && (
            <ScriptScope orgId={scriptScope.orgId} partnerId={scriptScope.partnerId} isSystem={scriptScope.isSystem} />
          )}
          actions={!isNew && (
            <>
              {mayDelete && (
                <button
                  ref={deleteButton}
                  type="button"
                  onClick={() => { if (!deleting) setAsksDelete(true); }}
                  disabled={submitting || duplicating}
                  // Not `disabled`: the question gives the focus back to this button as it is answered.
                  aria-disabled={deleting}
                  data-testid="script-page-delete"
                  className="inline-flex h-10 items-center justify-center gap-2 rounded-md border px-4 text-sm font-medium text-destructive transition hover:bg-destructive/10 disabled:cursor-not-allowed disabled:opacity-60 aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
                >
                  <Trash2 className="h-4 w-4" />
                  {t('common:actions.delete')}
                </button>
              )}
              {can('scripts', 'write') && <button
                type="button"
                onClick={duplicate.requestClose}
                disabled={submitting || duplicating || deleting}
                className="inline-flex h-10 items-center justify-center gap-2 rounded-md border px-4 text-sm font-medium transition hover:bg-muted disabled:cursor-not-allowed disabled:opacity-60"
              >
                <Copy className="h-4 w-4" />
                {t('scriptEditPage.actions.duplicate')}
              </button>}
              <a
                href={`/scripts/${scriptId}/executions`}
                className="inline-flex h-10 items-center justify-center gap-2 rounded-md border px-4 text-sm font-medium transition hover:bg-muted"
              >
                <History className="h-4 w-4" />
                {t('scriptEditPage.actions.executionHistory')}
              </a>
              {mayRun && (
                <button
                  type="button"
                  onClick={() => void handleRun()}
                  disabled={dirty || submitting || deleting}
                  aria-describedby={dirty ? 'script-page-run-unsaved' : undefined}
                  data-testid="script-page-run"
                  className="inline-flex h-10 items-center justify-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-60"
                >
                  <Play className="h-4 w-4" />
                  {t('scriptEditPage.actions.run')}
                </button>
              )}
            </>
          )}
        />
      </div>
      {mayRun && dirty && (
        <p id="script-page-run-unsaved" role="status" data-testid="script-page-run-unsaved" className="text-sm text-muted-foreground md:text-right">
          {t('scriptEditPage.runUnsaved')}
        </p>
      )}

      {!isNew && scriptId && <ScriptProvenancePanel scriptId={scriptId} saves={saves} />}

      <ScriptForm
        // The form takes its defaults when it mounts: a draft gets a form of its own.
        key={draft ? 'draft' : 'form'}
        onSubmit={handleSubmit}
        // Saving leaves the page only for a link that was clicked meanwhile, and not where it is being left already.
        onSaved={() => {
          if (leaving) return;
          const to = links.take();
          if (to !== null) void navigateTo(to);
          else goOnWithCreated();
        }}
        onSavedWithMore={goOnWithCreated}
        onEdit={noteEdit}
        onCancel={cancel.requestClose}
        defaultValues={script || (draft ? {
          name: draft.title,
          language: draft.language,
          osTypes: draft.language === 'bash' ? ['linux', 'macos'] : draft.language === 'python' ? ['windows', 'linux', 'macos'] : ['windows'],
        } : undefined)}
        submitLabel={isNew ? t('scriptEditPage.actions.create') : t('scriptEditPage.actions.saveChanges')}
        saveError={error}
        ownerError={ownerError}
        onDirtyChange={setDirty}
        discarded={leaving !== null}
        categories={categories.names}
        categoriesUnread={categories.unread ? readCategories : undefined}
        loading={submitting}
        held={duplicating || deleting}
        isNew={isNew}
        isSystemScript={scriptScope?.isSystem ?? false}
        scriptId={scriptId}
        readOnly={lock ? scriptLockText(t, lock) : undefined}
        mayWrite={lock === null}
        // Permissions that could not be read leave it to the API, as Save: see `useScriptLock`.
        mayRun={can('scripts', 'execute') || (permissions === undefined && lock !== undefined)}
      />

      {running && (
        <ScriptExecutionModal script={running} {...runSites} isOpen onClose={() => setRunning(null)} onExecute={handleExecute} />
      )}
      <ScriptDeleteDialog
        scripts={asksDelete && scriptId ? [{ id: scriptId, name: storedName ?? '' }] : null}
        onClose={() => setAsksDelete(false)}
        onConfirm={handleDelete}
        testId="script-page-delete"
      />
      {asksOwner && (
        <ScriptCopyWindow busy={duplicating} onCopy={(orgId) => void handleDuplicate(orgId)} onClose={() => setAsksOwner(false)} />
      )}
      {cancel.discardDialog}
      {duplicate.discardDialog}
      {links.dialog}
    </div>
  );
}
