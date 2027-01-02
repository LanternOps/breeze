import { useState, useEffect, useCallback, useLayoutEffect, useMemo, useRef } from 'react';
import { postScriptExecute, type ScriptExecuteResult, type ScriptRunTarget } from '@/lib/scriptExecute';
import { useTranslation } from 'react-i18next';
import { Plus, Download, Search, Upload, X, Loader2, Check, FileCode } from 'lucide-react';
import ScriptList, { type Script, type ScriptLanguage, type OSType } from './ScriptList';
import { ScriptBundleExportModal, ScriptBundleImportModal } from './ScriptBundleImport';
import { ScriptCopyWindow, ScriptTargetField, useCopyOwner } from './ScriptTarget';
import ScriptExecutionModal from './ScriptExecutionModal';
import { useRunSites } from './useRunSites';
import { useRightsReadAgain, useScriptOwnerLock } from './useScriptLock';
import { followRun } from './followRun';
import { deleteScriptsAfterUndo, ScriptDeleteDialog, SCRIPTS_DELETED_EVENT } from './deleteScripts';
import type { ScriptParameter } from './ScriptForm';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { usePermissions } from '@/lib/permissions';
import { fetchAllScripts } from '@/lib/scriptsFetch';
import { useJwtClaims } from '@/lib/authScope';
import { useOrgStore } from '../../stores/orgStore';
import { keepHashAcrossOrgSwitch } from '../../lib/orgSwitch';
import { useRememberedList } from '../../lib/listAddress';
import { replaceUrl } from '../../lib/replaceUrl';
import { parseHashGrammar, writeHashKeys } from '../../lib/hashParams';
import { useListSetChange } from '../shared/list/useListSetChange';
import { SCRIPT_LEGACY_KEYS, scriptsHashAcrossOrgSwitch, withoutLibraryLink } from './scriptFilterQuery';
import { showToast } from '../shared/Toast';
import { PageHeader } from '../shared/PageHeader';
import { Dialog } from '../shared/Dialog';
import { EmptyState } from '../shared/EmptyState';
import ReadFailed from '../shared/ReadFailed';
import { loadErrorFromStatus, loadErrorFromThrown, LoadingState, readBody, ReadRegion, StateRegion, useRead, type LoadError } from '../shared/states';
import { cn } from '@/lib/utils';
import { navigateTo } from '@/lib/navigation';
import { asList } from '@/lib/asList';
import { runAction, handleActionError } from '@/lib/runAction';
import { cloneScript } from '@/lib/api/scripts';
// Initializes the shared i18next singleton. Islands hydrate independently, so
// an island that hydrates before whichever other island happens to pull i18n in
// would otherwise render raw keys (and mismatch the SSR markup).
import '../../lib/i18n';

type ModalMode =
  | 'closed'
  | 'execute'
  | 'delete'
  | 'duplicate'
  | 'import-library'
  | 'bundle-export'
  | 'bundle-import';

type ScriptWithDetails = Script & {
  parameters?: ScriptParameter[];
};

type SystemScript = {
  id: string;
  name: string;
  description?: string;
  language: ScriptLanguage;
  category: string;
  osTypes: OSType[];
};

/** A dialog of the page in the address, beside what the list keeps there: `#open=library`, `#run=<script id>`. */
type DialogLink = { open: 'library' | 'export' | 'import' } | { run: string };
const LINKED_MODES = { library: 'import-library', export: 'bundle-export', import: 'bundle-import' } as const satisfies Record<string, ModalMode>;

const LINKED: ReadonlySet<ModalMode> = new Set<ModalMode>(['execute', ...Object.values(LINKED_MODES)]);

function dialogLinkOf(hash: string): DialogLink | null {
  // `#origin=system` is an old link to the built-in scripts, which are in the library and not in the list.
  if (withoutLibraryLink(hash) !== null) return { open: 'library' };
  const { params } = parseHashGrammar(hash, []);
  const open = params.open?.[0];
  if (open === 'library' || open === 'export' || open === 'import') return { open };
  return params.run?.[0] ? { run: params.run[0] } : null;
}

function writeDialogLink(link: DialogLink | null) {
  const next = writeHashKeys(window.location.hash, {
    open: link && 'open' in link ? [link.open] : null,
    run: link && 'run' in link ? [link.run] : null,
  }, []);
  if (next !== window.location.hash) replaceUrl(window.location.pathname + window.location.search + next);
}

/** The list behind a dialog of the page. */
const listHash = (hash: string): string => writeHashKeys(withoutLibraryLink(hash) ?? hash, { open: null, run: null }, []);

const NO_SCRIPTS: SystemScript[] = [];
const useIsomorphicLayoutEffect = typeof window === 'undefined' ? useEffect : useLayoutEffect;

async function loadLibrary(url: string): Promise<SystemScript[]> {
  const { data } = await readBody<{ data?: SystemScript[] }>(await fetchWithAuth(url));
  if (!Array.isArray(data)) throw new Error('The script library came without a list');
  return data;
}

export default function ScriptsPage() {
  const { t } = useTranslation(['scripts', 'common']);
  const { can, permissions } = usePermissions();
  const canWrite = can('scripts', 'write'); // UX gate; API enforces scripts.write
  const [scripts, setScripts] = useState<ScriptWithDetails[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<LoadError | null>(null);
  const [modalMode, setMode] = useState<ModalMode>('closed');
  // Counts what was asked for: a late answer to Run opens nothing over a later dialog.
  const asked = useRef(0);
  // The dialog on screen with its link, and what is under way in it: read where a changed address is taken.
  const shown = useRef<{ mode: ModalMode; link: DialogLink | null }>({ mode: 'closed', link: null });
  const working = useRef(new Set<ModalMode>());
  const runTouched = useRef(false);
  const onRunTouched = useCallback((touched: boolean) => { runTouched.current = touched; }, []);
  const onBundleBusy = useCallback((busy: boolean) => { working.current[busy ? 'add' : 'delete']('bundle-import'); }, []);
  const setModalMode = (mode: ModalMode, runId?: string) => {
    asked.current++;
    setMode(mode);
    const open = (['library', 'export', 'import'] as const).find((name) => LINKED_MODES[name] === mode);
    const link = open ? { open } : runId !== undefined ? { run: runId } : null;
    shown.current = { mode, link };
    writeDialogLink(link);
  };
  const [bulkQuestion, setBulkQuestion] = useState(false);
  const onBulkQuestion = useCallback((open: boolean) => {
    if (open) asked.current++;
    setBulkQuestion(open);
  }, []);
  const [selectedScript, setSelectedScript] = useState<ScriptWithDetails | null>(null);
  const runSites = useRunSites(modalMode === 'execute' ? selectedScript : null);
  const library = useRead(modalMode === 'import-library' ? '/scripts/system-library' : null, loadLibrary);
  const systemScripts = library.data ?? NO_SCRIPTS;
  const [importingId, setImportingId] = useState<string | null>(null);
  const [duplicatingId, setDuplicatingId] = useState<string | null>(null);
  const [libraryQuery, setLibraryQuery] = useState('');
  const [libraryCategoryFilter, setLibraryCategoryFilter] = useState<string>('all');

  const { organizations, currentOrgId, organizationsLoaded, error: organizationsError } = useOrgStore();
  const claims = useJwtClaims();
  const isPartner = claims.status === 'resolved' && claims.claims.scope === 'partner';
  const canManagePartnerWide = useAuthStore(s => s.user?.canManagePartnerWide ?? true);
  const [importTarget, setImportTarget] = useState('');
  const [completedImports, setCompletedImports] = useState<Set<string>>(new Set());
  const targetOrgId = isPartner ? (importTarget === 'partner' ? null : importTarget) : currentOrgId;
  const targetKey = isPartner ? importTarget : (currentOrgId ?? 'organization');
  const currentOrg = organizations.find(o => o.id === currentOrgId) ?? null;

  // An answer that a newer read has overtaken is dropped.
  const readSeq = useRef(0);
  const fetchScripts = useCallback(async (opts: { silent?: boolean } = {}) => {
    const mine = ++readSeq.current;
    try {
      // `silent` keeps the list on screen for a background refetch (e.g. the
      // refresh after a bundle import, or a retry of one).
      if (!opts.silent) {
        setLoading(true);
        setError(null);
      }
      // #3301 — walk every page. A bare `/scripts` returns only the first 50,
      // and this page has no pagination controls, so script 51+ was simply
      // unreachable here.
      const { data } = await fetchAllScripts<ScriptWithDetails>();
      if (mine !== readSeq.current) return;
      setScripts(data);
      setError(null);
      setLoading(false);
    } catch (err) {
      // fetchAllScripts throws the failed Response (not an Error), so the 401
      // redirect has to be checked on that shape — an `instanceof Error` test
      // alone would drop the logout and show a generic message instead.
      if (err instanceof Response && err.status === 401) {
        void navigateTo('/login', { replace: true });
        return;
      }
      const failure = err instanceof Response
        ? loadErrorFromStatus(err.status, await err.json().catch(() => null))
        : loadErrorFromThrown(err);
      if (mine !== readSeq.current || !failure) return;
      // The list on screen stays under a notice, unless the person may no longer see it.
      if (failure.kind === 'forbidden') setScripts([]);
      setError(failure);
      setLoading(false); // not for an ended session: the auth redirect follows, and "none" would be untrue
    }
  }, []);

  useEffect(() => {
    fetchScripts();
  }, [fetchScripts]);

  const handleRun = async (script: Script) => {
    const mine = ++asked.current;
    // Fetch full script details including parameters
    let details: ScriptWithDetails = script;
    try {
      const response = await fetchWithAuth(`/scripts/${script.id}`);
      if (response.ok) {
        const data = await response.json();
        details = data.script ?? data;
      }
    } catch {
      // The dialog opens with what the list knows.
    }
    if (mine !== asked.current) return;
    setSelectedScript(details);
    setModalMode('execute', script.id);
  };

  // #4887: one-click same-scope duplicate from the list row. Landing on the
  // new draft (rather than refreshing the list in place) is the point of
  // duplicating — the user is about to edit it.
  const handleDuplicate = async (script: Script, orgId?: string) => {
    if (working.current.has('duplicate')) return;
    setDuplicatingId(script.id);
    working.current.add('duplicate');
    try {
      const cloned = await runAction<{ id: string }>({
        request: () => cloneScript(script.id, orgId ? { orgId } : undefined),
        errorFallback: t('scriptsPage.errors.duplicate'),
        onUnauthorized: () => void navigateTo('/login', { replace: true }),
      });
      if (shown.current.mode === 'duplicate') handleCloseModal();
      if (cloned?.id) void navigateTo(`/scripts/${cloned.id}`);
      else await fetchScripts();
    } catch (err) {
      handleActionError(err, t('scriptsPage.errors.duplicate'));
    } finally {
      setDuplicatingId(null);
      working.current.delete('duplicate');
    }
  };
  const ownerLock = useScriptOwnerLock();
  // A right for all organizations that is newer than the sign-in: a copy must not be narrowed to one of them.
  useRightsReadAgain(scripts.some((script) => ownerLock(script) === 'partnerWide'));
  const copyOwner = useCopyOwner();
  const startDuplicate = (script: Script) => {
    if (working.current.has('duplicate')) return;
    const owner = copyOwner(script);
    if (owner !== 'ask') return void handleDuplicate(script, owner.orgId);
    setSelectedScript(script);
    setModalMode('duplicate');
  };

  const handleDelete = (script: Script) => {
    setSelectedScript(script);
    setModalMode('delete');
  };

  const handleCloseModal = () => {
    setModalMode('closed');
    setSelectedScript(null);
  };
  // A question, and a Run still on its way, are about a row of the list as it was.
  useListSetChange(() => {
    asked.current++;
    if (modalMode === 'delete' || (modalMode === 'duplicate' && !duplicatingId)) handleCloseModal();
  }, { legacyKeys: SCRIPT_LEGACY_KEYS });

  const handleExecute = async (
    scriptId: string,
    target: ScriptRunTarget,
    parameters: Record<string, string | number | boolean>,
    runAs: 'system' | 'user'
  ): Promise<ScriptExecuteResult> => {
    working.current.add('execute');
    try {
      return await runScript(scriptId, target, parameters, runAs);
    } finally {
      working.current.delete('execute');
    }
  };

  const runScript = async (...[scriptId, target, parameters, runAs]: Parameters<typeof handleExecute>): Promise<ScriptExecuteResult> => {
    // Failures throw an ActionError to the modal, which renders them inline
    // (including the device-group target codes) — see postScriptExecute.
    const data = await postScriptExecute(scriptId, target, parameters, runAs, t('scriptsPage.errors.execute'));

    const admittedTargets = data.targets.filter(target => target.admission === 'admitted');
    if (admittedTargets.length > 0) {
      // silent: a loading swap would remount the execution modal and discard
      // its per-device admission result (#8670 sweep, same failure as #6005).
      await fetchScripts({ silent: true });
      // Back from the run leads to the list, not to the dialog of a run already made.
      followRun(scriptId, target, data, () => writeDialogLink(null));
    }
    return data;
  };

  const handleConfirmDelete = () => {
    if (!selectedScript) return;
    deleteScriptsAfterUndo([selectedScript], { t });
    handleCloseModal();
  };
  // Also for one that was confirmed on the page of the script, or on this list before it was opened again.
  useEffect(() => {
    const onDeleted = () => void fetchScripts({ silent: true });
    window.addEventListener(SCRIPTS_DELETED_EVENT, onDeleted);
    return () => window.removeEventListener(SCRIPTS_DELETED_EVENT, onDeleted);
  }, [fetchScripts]);

  const handleOpenLibrary = () => {
    setImportTarget(currentOrgId ?? (isPartner && canManagePartnerWide ? 'partner' : organizations.length === 1 ? organizations[0].id : ''));
    setModalMode('import-library');
    setLibraryQuery('');
    setLibraryCategoryFilter('all');
  };

  useRememberedList('scripts', listHash, currentOrgId);
  useEffect(() => keepHashAcrossOrgSwitch(() => scriptsHashAcrossOrgSwitch(window.location.hash)), []);

  // A dialog that a link asked for, until it can open.
  const [linkAsked, setLinkAsked] = useState<DialogLink | null>(null);
  // The list tidies the address as it opens, so it waits until the page has read it.
  const [linkRead, setLinkRead] = useState(false);
  useIsomorphicLayoutEffect(() => {
    const take = (followed: string) => {
      const link = dialogLinkOf(followed);
      if (!link) {
        // Back or Forward to an address without a dialog closes the one that has a link.
        setLinkAsked(null);
        const { mode, link: own } = shown.current;
        if (working.current.has(mode)) {
          writeDialogLink(own); // its answer is only told there, so it stays, and so does its address
          return;
        }
        asked.current++;
        if (LINKED.has(mode)) {
          shown.current = { mode: 'closed', link: null };
          setMode('closed');
        }
        return;
      }
      const rest = withoutLibraryLink(window.location.hash);
      if (rest !== null) replaceUrl(window.location.pathname + window.location.search + rest);
      setLinkAsked(link);
    };
    take(window.location.hash);
    setLinkRead(true);
    // The link as it was followed: the list can have rewritten the address before this is called.
    const onHashChange = ({ newURL }: HashChangeEvent) => take(newURL ? new URL(newURL).hash : window.location.hash);
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);
  // The library opens on the target to import into, so it waits until that is known, and for an open dialog or question.
  const targetKnown = claims.status === 'resolved' && (currentOrgId !== null || organizationsLoaded || organizationsError !== null);
  // Import needs the permission, and Run the script itself.
  useEffect(() => {
    if (!linkAsked) return;
    if ('open' in linkAsked ? modalMode === LINKED_MODES[linkAsked.open] : modalMode === 'execute' && selectedScript?.id === linkAsked.run) {
      setLinkAsked(null); // open already
      return;
    }
    if (working.current.has(modalMode) || (modalMode === 'execute' && 'run' in linkAsked && runTouched.current)) {
      // Not while it waits for an answer, nor over what was chosen or typed for another script.
      setLinkAsked(null);
      writeDialogLink(shown.current.link);
      return;
    }
    if (modalMode === 'execute' && 'run' in linkAsked) {
      shown.current = { mode: 'closed', link: null };
      setMode('closed'); // then this opens the script of the link
      return;
    }
    if (modalMode !== 'closed' || bulkQuestion) return;
    const needs = 'run' in linkAsked ? 'execute' : linkAsked.open === 'import' ? 'write' : null;
    if (needs && !can('scripts', needs)) {
      if (permissions === undefined) return; // not known yet
      setLinkAsked(null);
      writeDialogLink(null);
      showToast({ type: 'error', message: t('scriptsPage.errors.linkForbidden') });
      return;
    }
    if ('run' in linkAsked) {
      if (loading || error) return;
      setLinkAsked(null);
      const script = scripts.find((candidate) => candidate.id === linkAsked.run);
      if (script) void handleRun(script);
      else {
        writeDialogLink(null);
        showToast({ type: 'error', message: t('scriptsPage.errors.runLink') });
      }
      return;
    }
    if (linkAsked.open === 'library' && !targetKnown) return;
    setLinkAsked(null);
    if (linkAsked.open === 'library') handleOpenLibrary();
    else setModalMode(LINKED_MODES[linkAsked.open]);
  }, [linkAsked, targetKnown, modalMode, selectedScript, bulkQuestion, permissions, loading, error, scripts]);

  const handleImport = async (systemScript: SystemScript) => {
    if (isPartner && !importTarget) return;
    setImportingId(systemScript.id);
    working.current.add('import-library');
    try {
      await runAction({
        request: () => fetchWithAuth(`/scripts/import/${systemScript.id}`, {
          method: 'POST',
          body: JSON.stringify(isPartner && importTarget === 'partner'
            ? { ownerScope: 'partner' }
            : { ownerScope: 'organization', ...(targetOrgId ? { orgId: targetOrgId } : {}) })
        }),
        errorFallback: t('scriptsPage.errors.import'),
        successMessage: t('scriptsPage.library.importSuccess', { name: systemScript.name }),
        friendly: code => code === 'PARTNER_WIDE_FORBIDDEN'
          ? t('scriptsPage.library.partnerPermission') : undefined,
      });
      setCompletedImports(prev => new Set(prev).add(`${targetKey}:${systemScript.name}`));
      // silent: the library modal stays open for further imports.
      await fetchScripts({ silent: true });
    } catch (err) {
      handleActionError(err, t('scriptsPage.errors.import'));
    } finally {
      setImportingId(null);
      working.current.delete('import-library');
    }
  };

  // A same-name script in another target does not block this import.
  const importedNames = useMemo(() => new Set(scripts.filter(script =>
    isPartner && importTarget === 'partner'
      ? !script.orgId && script.partnerId === (claims.status === 'resolved' ? claims.claims.partnerId : null)
      : !!targetOrgId && script.orgId === targetOrgId
  ).map(script => script.name)), [scripts, isPartner, importTarget, targetOrgId, claims]);

  const filteredSystemScripts = useMemo(() => {
    const q = libraryQuery.trim().toLowerCase();
    return systemScripts.filter(s => {
      const matchesQuery = q.length === 0
        || s.name.toLowerCase().includes(q)
        || s.description?.toLowerCase().includes(q);
      const matchesCategory = libraryCategoryFilter === 'all' || s.category === libraryCategoryFilter;
      return matchesQuery && matchesCategory;
    });
  }, [systemScripts, libraryQuery, libraryCategoryFilter]);

  const libraryCategories = useMemo(() => {
    const cats = new Set(systemScripts.map(s => s.category));
    return Array.from(cats).sort();
  }, [systemScripts]);

  return (
    <div className="space-y-6" data-testid="scripts-page">
      <PageHeader
        title={t('scriptsPage.title')}
        description={t('scriptsPage.description')}
        headingTestId="scripts-heading"
        actions={
          <>
            {canWrite && (
            <button
              type="button"
              onClick={() => setModalMode('bundle-import')}
              className="inline-flex h-10 items-center justify-center gap-2 rounded-md border px-4 text-sm font-medium transition hover:bg-muted"
              data-testid="bundle-import-open"
            >
              <Upload className="h-4 w-4" />
              {t('bundle.importButton')}
            </button>
            )}
            <button
              type="button"
              onClick={() => setModalMode('bundle-export')}
              disabled={scripts.length === 0}
              className="inline-flex h-10 items-center justify-center gap-2 rounded-md border px-4 text-sm font-medium transition hover:bg-muted disabled:cursor-not-allowed disabled:opacity-60"
              data-testid="bundle-export-open"
            >
              <Download className="h-4 w-4" />
              {t('bundle.exportButton')}
            </button>
            {canWrite && (
            <button
              type="button"
              onClick={handleOpenLibrary}
              className="inline-flex h-10 items-center justify-center gap-2 rounded-md border px-4 text-sm font-medium transition hover:bg-muted"
            >
              <Download className="h-4 w-4" />
              {t('scriptsPage.actions.importFromLibrary')}
            </button>
            )}
            {canWrite && (
            <a
              href="/scripts/new"
              className="inline-flex h-10 items-center justify-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:bg-primary/90"
            >
              <Plus className="h-4 w-4" />
              {t('scriptsPage.actions.newScript')}
            </a>
            )}
          </>
        }
      />

      <StateRegion label={t('scriptsPage.title')} className="space-y-6">
      {error && scripts.length > 0 && (
        <ReadFailed
          variant="warning"
          message={t('scriptsPage.errors.fetch')}
          onRetry={() => fetchScripts({ silent: true })}
          testId="scripts-stale"
        />
      )}

      {!linkRead ? (
        <LoadingState layout="rows" label={t('scriptsPage.loading')} testId="scripts-loading" />
      ) : !loading && !error && scripts.length === 0 ? (
        <EmptyState
          icon={<FileCode className="h-7 w-7" />}
          headingLevel={2}
          title={t('scriptsPage.empty.title')}
          // Nothing while the permissions are not known: whom to ask may not be true.
          description={canWrite ? t('scriptsPage.empty.description') : permissions ? t('scriptsPage.empty.askAdmin') : undefined}
          action={canWrite && (
            <div className="flex flex-wrap justify-center gap-2">
              <button
                type="button"
                onClick={handleOpenLibrary}
                className="inline-flex h-10 items-center justify-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:bg-primary/90"
                data-testid="scripts-empty-library"
              >
                <Download className="h-4 w-4" />
                {t('scriptsPage.actions.importFromLibrary')}
              </button>
              <a
                href="/scripts/new"
                className="inline-flex h-10 items-center justify-center gap-2 rounded-md border px-4 text-sm font-medium transition hover:bg-muted"
                data-testid="scripts-empty-create"
              >
                <Plus className="h-4 w-4" />
                {t('scriptsPage.actions.createScript')}
              </a>
            </div>
          )}
          testId="scripts-empty"
        />
      ) : (
        <ScriptList
          scripts={scripts}
          onRun={can('scripts', 'execute') ? handleRun : undefined}
          onDuplicate={startDuplicate}
          onDelete={handleDelete}
          onOpenLibrary={canWrite ? handleOpenLibrary : undefined}
          onQuestion={onBulkQuestion}
          onChanged={() => void fetchScripts({ silent: true })}
          organizations={organizations}
          loading={loading}
          // Scripts on screen stay, under the notice above. The state's own title says what failed;
          // the server's text for a fault ("Internal Server Error") adds nothing to it.
          error={error && scripts.length === 0 ? { ...error, message: error.retryable ? undefined : error.message } : null}
          onRetry={() => void fetchScripts()}
        />
      )}
      </StateRegion>

      {/* Execute Modal */}
      {modalMode === 'execute' && selectedScript && (
        <ScriptExecutionModal
          script={selectedScript}
          {...runSites}
          isOpen={true}
          onClose={handleCloseModal}
          onExecute={handleExecute}
          onTouchedChange={onRunTouched}
        />
      )}

      {/* Delete confirmation (the delete itself waits out an undo window) */}
      <ScriptDeleteDialog
        scripts={modalMode === 'delete' && selectedScript ? [selectedScript] : null}
        onClose={handleCloseModal}
        onConfirm={handleConfirmDelete}
        testId="script-delete"
      />

      {modalMode === 'duplicate' && selectedScript && (
        <ScriptCopyWindow
          busy={duplicatingId !== null}
          onCopy={(orgId) => void handleDuplicate(selectedScript, orgId)}
          onClose={handleCloseModal}
        />
      )}

      {/* Bundle export/import (#3245) */}
      {modalMode === 'bundle-export' && (
        <ScriptBundleExportModal isOpen={true} onClose={handleCloseModal} />
      )}
      {modalMode === 'bundle-import' && (
        <ScriptBundleImportModal
          isOpen={true}
          onClose={handleCloseModal}
          onBusyChange={onBundleBusy}
          onImported={() => void fetchScripts({ silent: true })}
        />
      )}

      {/* Import from Library Modal */}
      {modalMode === 'import-library' && (
        <Dialog open onClose={handleCloseModal} title={t('scriptsPage.library.title')} labelledBy="scripts-library-title" maxWidth="2xl">
          <div data-testid="scripts-library-dialog" className="flex max-h-[80vh] flex-col overflow-hidden rounded-lg">
            <div className="flex items-center justify-between border-b px-6 py-4">
              <div>
                <h2 id="scripts-library-title" className="text-lg font-semibold">{t('scriptsPage.library.title')}</h2>
                {canWrite && <p className="text-sm text-muted-foreground">{t('scriptsPage.library.description')}</p>}
              </div>
              <button
                type="button"
                onClick={handleCloseModal}
                aria-label={t('common:actions.close')}
                data-testid="scripts-library-close"
                className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            {canWrite && isPartner && (
              <div className="space-y-2 border-b px-6 py-3">
                <ScriptTargetField
                  id="scripts-library-target"
                  label={t('scriptsPage.library.target')}
                  value={importTarget}
                  onChange={setImportTarget}
                  organizations={organizations}
                  allOrgs={canManagePartnerWide}
                  disabled={importingId !== null}
                  help={canManagePartnerWide ? undefined : t('scriptsPage.library.partnerPermission')}
                />
              </div>
            )}

            <div className="border-b px-6 py-3">
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                <div className="relative flex-1">
                  <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                  <input
                    type="search"
                    placeholder={t('scriptsPage.library.searchPlaceholder')}
                    value={libraryQuery}
                    onChange={e => setLibraryQuery(e.target.value)}
                    className="h-9 w-full rounded-md border bg-background pl-9 pr-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  />
                </div>
                {libraryCategories.length > 0 && (
                  <select
                    value={libraryCategoryFilter}
                    onChange={e => setLibraryCategoryFilter(e.target.value)}
                    className="h-9 rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  >
                    <option value="all">{t('scriptList.filters.allCategories')}</option>
                    {libraryCategories.map(cat => (
                      <option key={cat} value={cat}>{cat}</option>
                    ))}
                  </select>
                )}
              </div>
            </div>

            <div className="flex-1 overflow-y-auto p-4">
              <ReadRegion
                read={library}
                label={t('scriptsPage.library.title')}
                errorTitle={t('scriptsPage.library.loadFailed')}
                layout="block"
                testId="scripts-library"
              >
              {() => (filteredSystemScripts.length === 0 ? (
                <div className="py-12 text-center text-sm text-muted-foreground">
                  {systemScripts.length === 0 ? t('scriptsPage.library.empty') : t('scriptsPage.library.noMatches')}
                </div>
              ) : (
                <div className="space-y-2">
                  {filteredSystemScripts.map(script => {
                    const alreadyImported = importedNames.has(script.name) || completedImports.has(`${targetKey}:${script.name}`);
                    const isImporting = importingId === script.id;
                    return (
                      <div
                        key={script.id}
                        className="flex items-start gap-3 rounded-lg border p-4"
                      >
                        <div className={cn(
                          'flex h-8 w-8 shrink-0 items-center justify-center rounded text-xs font-bold',
                          script.language === 'powershell' ? 'bg-blue-500/20 text-blue-700' :
                          script.language === 'bash' ? 'bg-green-500/20 text-green-700' :
                          script.language === 'python' ? 'bg-yellow-500/20 text-yellow-700' :
                          'bg-gray-500/20 text-gray-700'
                        )}>
                          {script.language === 'powershell' ? 'PS' : script.language === 'bash' ? '$' : script.language === 'python' ? 'Py' : '>'}
                        </div>
                        <div className="flex-1 min-w-0">
                          <p className="font-medium">{script.name}</p>
                          {script.description && (
                            <p className="mt-0.5 text-sm text-muted-foreground line-clamp-2">
                              {script.description}
                            </p>
                          )}
                          <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                            <span className="inline-flex items-center rounded-full bg-muted px-2 py-0.5">
                              {script.category}
                            </span>
                            <span>{script.osTypes.map((os) => t(/* i18n-dynamic */ `scriptExecutionModal.os.${os}`, { defaultValue: os })).join(', ')}</span>
                          </div>
                        </div>
                        {alreadyImported ? (
                          <span className="inline-flex items-center gap-1 text-xs text-muted-foreground shrink-0">
                            <Check className="h-4 w-4" />
                            {t('scriptsPage.library.imported')}
                          </span>
                        ) : canWrite && (
                          <button
                            type="button"
                            data-testid={`scripts-library-import-${script.id}`}
                            onClick={() => handleImport(script)}
                            disabled={importingId !== null || (isPartner && !importTarget)}
                            className="inline-flex h-8 items-center justify-center gap-1.5 rounded-md border px-3 text-xs font-medium transition hover:bg-muted disabled:opacity-60 shrink-0"
                          >
                            {isImporting ? (
                              <Loader2 className="h-3 w-3 animate-spin" />
                            ) : (
                              <Download className="h-3 w-3" />
                            )}
                            {t('scriptsPage.library.import')}
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              ))}
              </ReadRegion>
            </div>

            <div className="flex items-center justify-between border-t px-6 py-4">
              <p className="text-sm text-muted-foreground">
                {library.data && t('scriptsPage.library.availableCount', { count: filteredSystemScripts.length })}
              </p>
              <button
                type="button"
                onClick={handleCloseModal}
                className="h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground transition hover:text-foreground"
              >
                {t('common:actions.done')}
              </button>
            </div>
          </div>
        </Dialog>
      )}
    </div>
  );
}
