import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, CheckCircle2, Download, ExternalLink, Loader2, Upload, X } from 'lucide-react';
import { navigateTo } from '@/lib/navigation';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { useJwtClaims } from '@/lib/authScope';
import { runAction, ActionError } from '@/lib/runAction';
import { Dialog } from '../shared/Dialog';
import { SearchBox } from '../shared/filter/SearchBox';
import { listRowSelection } from '../shared/list/rowSelection';
import { SelectPageBox, SelectRowBox } from '../shared/list/SelectBoxes';
import { useListSelection } from '../shared/list/useListSelection';
import { showToast } from '../shared/Toast';
import { loadErrorFromStatus, NoMatchState, ReadRegion, useRead } from '../shared/states';
import { fetchAllScripts } from '@/lib/scriptsFetch';
import { formatNumber } from '@/lib/i18n/format';
import { asList } from '@/lib/asList';
import {
  filesToBundle,
  downloadBundle,
  type ScriptBundle
} from '@/lib/scriptBundle';
import { cn } from '@/lib/utils';
// Initializes the shared i18next singleton (see ScriptsPage.tsx).
import '../../lib/i18n';

/** Server-side cap on scripts per bundle (mirrors MAX_BUNDLE_SCRIPTS). */
const MAX_BUNDLE_SCRIPTS = 200;

type ImportMode = 'skip' | 'rename' | 'new-version';

type PreviewEntry = {
  index: number;
  name: string;
  status: 'new' | 'name-conflict' | 'invalid';
  /**
   * Only set on a 'name-conflict' (#3450). 'partner-wide' means the colliding
   * script is one of the MSP's shared scripts — visible in this same library
   * list but read-only for an organization-targeted import, so "New version"
   * cannot apply to it. Optional: an older API omits it.
   */
  conflictKind?: 'target-scope' | 'partner-wide';
  error?: string;
  existingVersion?: number;
};

type ImportResultEntry = {
  index: number;
  name: string;
  action: 'imported' | 'renamed' | 'versioned' | 'skipped';
  finalName?: string;
  scriptId?: string;
};

type ImportResult = {
  imported: number;
  skipped: number;
  renamed: number;
  versioned: number;
  errors: Array<{ index: number; name: string; error: string }>;
  /** Per-entry outcome; optional because an older API omits it. */
  scripts?: ImportResultEntry[];
};

/** Entries the import actually wrote — skipped ones have nothing to open. */
function writtenEntries(result: ImportResult): ImportResultEntry[] {
  return (result.scripts ?? []).filter(e => e.action !== 'skipped' && !!e.scriptId);
}

// ---------------------------------------------------------------------------
// Export modal: multi-select → download .json
// ---------------------------------------------------------------------------

export type ExportableScript = { id: string; name: string; language?: string; category?: string };

const scriptId = (script: ExportableScript) => script.id;
const scriptName = (script: ExportableScript) => script.name;

/** Every script that can be exported. A page that fails fails the read: a part is never offered as the whole. */
async function loadExportableScripts(): Promise<{ scripts: ExportableScript[]; complete: boolean }> {
  let truncated = false;
  try {
    const { data, total } = await fetchAllScripts<ExportableScript>({ onTruncated: () => { truncated = true; } });
    if (data.length === 0 && total === undefined) throw new Error('The scripts came without a list');
    return {
      scripts: data.map(({ id, name, language }) => ({ id, name, language })),
      complete: !truncated && (total === undefined || data.length >= total),
    };
  } catch (err) {
    throw err instanceof Response ? loadErrorFromStatus(err.status, await err.json().catch(() => null)) : err;
  }
}

export function ScriptBundleExportModal({
  isOpen,
  onClose
}: {
  isOpen: boolean;
  onClose: () => void;
}) {
  const { t } = useTranslation('scripts');
  const [exporting, setExporting] = useState(false);
  const [search, setSearch] = useState('');
  // Up to 50 pages one after the other.
  const list = useRead(isOpen ? 'scripts' : null, loadExportableScripts, { timeoutMs: 120_000 });
  const listed = list.data?.scripts;
  const scripts = listed ?? [];
  const presentIds = useMemo(() => listed && new Set(listed.map(scriptId)), [listed]);
  const selection = useListSelection<ExportableScript>({ getRowId: scriptId, resetKey: 'export', presentIds });
  // What is chosen stays over a search and counts towards the limit; "Select all" and a range take the scripts shown.
  const needle = search.trim().toLowerCase();
  const shown = needle ? scripts.filter(script => script.name.toLowerCase().includes(needle)) : scripts;
  const limit = { max: MAX_BUNDLE_SCRIPTS, reason: t('bundle.exportLimit', { max: MAX_BUNDLE_SCRIPTS }), of: scripts };
  const ticks = listRowSelection(selection, { rows: shown, getRowId: scriptId, rowLabel: scriptName, limit });
  const chosen = scripts.filter(script => selection.isSelected(script.id));

  if (!isOpen) return null;

  const handleExport = async () => {
    if (chosen.length === 0) return;
    setExporting(true);
    try {
      const ids = chosen.map(scriptId).join(',');
      const response = await fetchWithAuth(`/scripts/bundle/export?ids=${encodeURIComponent(ids)}`);
      if (!response.ok) throw new Error(`bundle export: ${response.status}`);
      const bundle = (await response.json()) as ScriptBundle;
      downloadBundle(bundle);
      onClose();
    } catch (err) {
      console.warn('[ScriptBundleExportModal] the export failed', err);
      showToast({ type: 'error', message: t('bundle.exportFailed') });
    } finally {
      setExporting(false);
    }
  };

  return (
    <Dialog open onClose={onClose} title={t('bundle.exportTitle')} labelledBy="bundle-export-title" maxWidth="lg" className="flex max-h-[80vh] flex-col overflow-hidden">
        <div className="flex items-center justify-between border-b px-6 py-4">
          <div>
            <h2 id="bundle-export-title" className="text-lg font-semibold">{t('bundle.exportTitle')}</h2>
            <p className="text-sm text-muted-foreground">{t('bundle.exportDescription')}</p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('common:actions.close')}
            className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted"
            data-testid="bundle-export-close"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {scripts.length > 0 && (
          <div className="space-y-2 border-b px-6 py-2">
            <SearchBox framed className="sm:w-full" value={search} onChange={setSearch} scope={t('bundle.exportSearch')} testId="bundle-export-search" />
            <div>
              <SelectPageBox selection={ticks} testId="bundle-export-select-all" label={t('common:list.selection.selectAll')} disabled={shown.length === 0} />
            </div>
            {/* A line of its own: beside the box it wrapped as the number grew, and the list moved. */}
            {scripts.length > MAX_BUNDLE_SCRIPTS && (
              <p className="text-sm text-muted-foreground" data-testid="bundle-export-chosen">
                {t('bundle.exportChosen', { chosen: formatNumber(chosen.length), total: formatNumber(scripts.length), max: formatNumber(MAX_BUNDLE_SCRIPTS) })}
              </p>
            )}
            <span role="status" className="sr-only">{selection.announcement}</span>
          </div>
        )}

        <div className="flex-1 overflow-y-auto p-4">
          <ReadRegion
            read={list}
            label={t('bundle.exportTitle')}
            errorTitle={t('bundle.loadFailed')}
            layout="block"
            testId="bundle-export"
          >
            {({ complete }) => (
              scripts.length === 0 ? (
                <p className="py-8 text-center text-sm text-muted-foreground">
                  {t('bundle.exportEmpty')}
                </p>
              ) : (
                <>
                  {!complete && (
                    <p role="status" className="mb-3 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm text-warning-ink" data-testid="bundle-export-incomplete">
                      {t('bundle.incomplete', { shown: formatNumber(scripts.length) })}
                    </p>
                  )}
                  {shown.length === 0 && <NoMatchState object={t('bundle.exportObjects')} size="sm" testId="bundle-export-no-match" />}
                  <ul className="space-y-1">
                    {shown.map(script => (
                      <li key={script.id}>
                        <label className="flex cursor-pointer select-none items-center gap-3 rounded-md px-2 py-1.5 text-sm hover:bg-muted">
                          <SelectRowBox row={script} id={script.id} selection={ticks} testId={`bundle-export-check-${script.id}`} />
                          <span className="flex-1 truncate">{script.name}</span>
                          {script.language && (
                            <span className="text-xs text-muted-foreground">{t(/* i18n-dynamic */ `scriptExecutionModal.languages.${script.language}`, { defaultValue: script.language })}</span>
                          )}
                        </label>
                      </li>
                    ))}
                  </ul>
                </>
              )
            )}
          </ReadRegion>
        </div>

        <div className="flex flex-wrap items-center justify-end gap-3 border-t px-6 py-4">
          <button
            type="button"
            onClick={onClose}
            className="min-h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground transition hover:text-foreground"
          >
            {t('common:actions.cancel')}
          </button>
          <button
            type="button"
            onClick={handleExport}
            disabled={list.data === null || chosen.length === 0 || exporting}
            className="inline-flex min-h-10 items-center justify-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-60"
            data-testid="bundle-export-submit"
          >
            {exporting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
            {t('bundle.exportSelected', { count: chosen.length })}
          </button>
        </div>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Import modal: pick files → preview → commit
// ---------------------------------------------------------------------------

export function ScriptBundleImportModal({
  isOpen,
  onClose,
  onImported,
  onBusyChange
}: {
  isOpen: boolean;
  onClose: () => void;
  onImported: () => void;
  /** Whether a request runs: the result is only in this dialog, so it must not be closed then. */
  onBusyChange?: (busy: boolean) => void;
}) {
  const { t } = useTranslation('scripts');
  const fileInputRef = useRef<HTMLInputElement>(null);
  const folderInputRef = useRef<HTMLInputElement>(null);
  const [bundle, setBundle] = useState<ScriptBundle | null>(null);
  const [fileErrors, setFileErrors] = useState<string[]>([]);
  const [preview, setPreview] = useState<PreviewEntry[] | null>(null);
  const [mode, setMode] = useState<ImportMode>('skip');
  const [partnerWide, setPartnerWide] = useState(false);
  const [tagLegacy, setTagLegacy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<ImportResult | null>(null);
  useEffect(() => {
    onBusyChange?.(busy);
    return () => onBusyChange?.(false);
  }, [busy, onBusyChange]);

  // Same UX gate as ScriptForm (#3262): the option is only meaningful for
  // partner-scope callers (the route rejects every other scope), and within
  // partner scope only for users with the partner-wide capability (absent =
  // capable; the server enforces regardless).
  const canManagePartnerWide = useAuthStore(s => s.user?.canManagePartnerWide ?? true);
  const jwt = useJwtClaims();
  const showPartnerWide = jwt.status === 'resolved' && jwt.claims.scope === 'partner' && !!jwt.claims.partnerId && canManagePartnerWide;
  const currentOrgId = useOrgStore(s => s.currentOrgId);

  if (!isOpen) return null;

  const wrote = result !== null && writtenEntries(result).length > 0;
  const clean = wrote && result.errors.length === 0;

  const reset = () => {
    setBundle(null);
    setFileErrors([]);
    setPreview(null);
    setResult(null);
    setPartnerWide(false);
    setMode('skip');
    setTagLegacy(false);
  };

  const handleClose = () => {
    if (busy) return;
    reset();
    onClose();
  };

  const targetBody = (nextPartnerWide = partnerWide) => ({
    availability: nextPartnerWide ? ('partner' as const) : ('org' as const),
    ...(nextPartnerWide || !currentOrgId ? {} : { orgId: currentOrgId })
  });

  const runPreview = async (nextBundle: ScriptBundle, nextPartnerWide = partnerWide) => {
    setBusy(true);
    // Clear any previous preview FIRST: if this request fails, a stale
    // conflict table must not leave the Import button armed for a bundle or
    // target scope the table was never computed against.
    setPreview(null);
    try {
      const data = await runAction<{ entries: PreviewEntry[] }>({
        request: () =>
          fetchWithAuth('/scripts/bundle/preview', {
            method: 'POST',
            body: JSON.stringify({ bundle: nextBundle, ...targetBody(nextPartnerWide) })
          }),
        errorFallback: t('bundle.previewFailed')
      });
      setPreview(data.entries);
    } catch (err) {
      if (!(err instanceof ActionError)) {
        showToast({ type: 'error', message: t('bundle.previewFailed') });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleFiles = async (fileList: FileList | null) => {
    if (!fileList || fileList.length === 0) return;
    // Invalidate the previous selection before parsing the new one.
    setBundle(null);
    setPreview(null);
    const { bundle: parsed, errors } = await filesToBundle(Array.from(fileList));
    setFileErrors(errors);
    if (!parsed) {
      if (errors.length > 0) {
        showToast({ type: 'error', message: t('bundle.parseErrors') });
      }
      return;
    }
    setBundle(parsed);
    await runPreview(parsed);
  };

  const handleTogglePartnerWide = async (checked: boolean) => {
    setPartnerWide(checked);
    // Conflict detection depends on the target scope — re-run the preview.
    if (bundle) await runPreview(bundle, checked);
  };

  const summary = (res: ImportResult) => t('bundle.resultSummary', {
    imported: res.imported,
    renamed: res.renamed,
    versioned: res.versioned,
    skipped: res.skipped,
    failed: res.errors.length
  });

  const handleImport = async () => {
    if (!bundle) return;
    setBusy(true);
    try {
      const data = await runAction<ImportResult>({
        request: () =>
          fetchWithAuth('/scripts/bundle/import', {
            method: 'POST',
            body: JSON.stringify({
              bundle,
              mode,
              ...targetBody(),
              ...(tagLegacy ? { tags: ['legacy-import'] } : {})
            })
          }),
        errorFallback: t('bundle.importFailed'),
        // Only an import that wrote something, and all of it, is a success.
        successMessage: res => (res.errors.length === 0 && writtenEntries(res).length > 0 ? summary(res) : '')
      });
      setResult(data);
      onImported();
    } catch (err) {
      if (!(err instanceof ActionError)) {
        showToast({ type: 'error', message: t('bundle.importFailed') });
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog
      open
      // Not while a request runs, and not by a press beside it while files are chosen.
      onClose={handleClose}
      dismissOnBackdrop={!bundle || result !== null}
      title={t('bundle.importTitle')}
      labelledBy="bundle-import-title"
      maxWidth="2xl"
      className="flex max-h-[85vh] flex-col overflow-hidden"
    >
        <div className="flex items-center justify-between border-b px-6 py-4">
          <div>
            <h2 id="bundle-import-title" className="text-lg font-semibold">
              {result ? (wrote ? t('bundle.importDoneTitle') : t('bundle.importDoneNothing')) : t('bundle.importTitle')}
            </h2>
            {!result && (
              <p className="text-sm text-muted-foreground">{t('bundle.importDescription')}</p>
            )}
          </div>
          <button
            type="button"
            onClick={handleClose}
            disabled={busy}
            aria-label={t('common:actions.close')}
            className="flex h-8 w-8 items-center justify-center rounded-md hover:bg-muted disabled:opacity-50"
            data-testid="bundle-import-close"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <div className="flex-1 space-y-4 overflow-y-auto p-6">
          {/* Scripts run as SYSTEM — say so plainly (intake step only). */}
          {!result && (
            <div className="flex items-start gap-2 rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm text-amber-700 dark:text-amber-400">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
              <span data-testid="bundle-import-system-warning">{t('bundle.systemWarning')}</span>
            </div>
          )}

          {!result && (
            <div>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept=".json,.ps1,.sh,.py,.bat,.cmd"
                className="hidden"
                onChange={e => {
                  void handleFiles(e.target.files);
                  e.target.value = '';
                }}
                data-testid="bundle-import-file-input"
              />
              {/* Folder picker: webkitdirectory hands over every file in a
                  folder; filesToBundle keeps only supported script files. */}
              <input
                ref={folderInputRef}
                type="file"
                multiple
                className="hidden"
                webkitdirectory=""
                onChange={e => {
                  void handleFiles(e.target.files);
                  e.target.value = '';
                }}
                data-testid="bundle-import-folder-input"
              />
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  disabled={busy}
                  className="inline-flex min-h-10 items-center justify-center gap-2 rounded-md border px-4 py-1 text-sm font-medium transition hover:bg-muted disabled:opacity-60"
                  data-testid="bundle-import-choose-files"
                >
                  <Upload className="h-4 w-4" />
                  {t('bundle.chooseFiles')}
                </button>
                <button
                  type="button"
                  onClick={() => folderInputRef.current?.click()}
                  disabled={busy}
                  className="inline-flex min-h-10 items-center justify-center gap-2 rounded-md border px-4 py-1 text-sm font-medium transition hover:bg-muted disabled:opacity-60"
                  data-testid="bundle-import-choose-folder"
                >
                  <Upload className="h-4 w-4" />
                  {t('bundle.chooseFolder')}
                </button>
              </div>
              {fileErrors.length > 0 && (
                <p className="mt-2 text-sm text-destructive">
                  {t('bundle.parseErrors')}: {fileErrors.join(', ')}
                </p>
              )}
            </div>
          )}

          {bundle && !result && (
            <p className="text-sm text-muted-foreground">
              {t('bundle.scriptCount', { count: bundle.scripts.length })}
            </p>
          )}

          {preview && !result && (
            <div className="space-y-4">
              <div className="overflow-x-auto rounded-md border">
                <table className="w-full text-sm">
                  <thead>
                    <tr className="border-b bg-muted/50 text-left">
                      <th className="px-3 py-2 font-medium">{t('bundle.nameColumn')}</th>
                      <th className="px-3 py-2 font-medium">{t('bundle.previewTitle')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {preview.map(entry => (
                      <tr key={entry.index} className="border-b last:border-0">
                        <td className="max-w-[280px] truncate px-3 py-2">{entry.name}</td>
                        <td className="px-3 py-2">
                          <span
                            className={cn(
                              'inline-flex items-center rounded-full px-2 py-0.5 text-xs',
                              entry.status === 'new'
                                ? 'bg-green-500/15 text-green-700 dark:text-green-400'
                                : entry.status === 'name-conflict'
                                  ? 'bg-amber-500/15 text-amber-700 dark:text-amber-400'
                                  : 'bg-destructive/15 text-destructive'
                            )}
                          >
                            {entry.status === 'new'
                              ? t('bundle.statusNew')
                              : entry.status === 'name-conflict'
                                ? entry.conflictKind === 'partner-wide'
                                  ? t('bundle.statusConflictPartnerWide')
                                  : t('bundle.statusConflict')
                                : t('bundle.statusInvalid')}
                          </span>
                          {entry.status === 'invalid' && entry.error && (
                            <p className="mt-1 text-xs text-destructive">{entry.error}</p>
                          )}
                          {entry.status === 'name-conflict' &&
                            entry.conflictKind === 'partner-wide' && (
                              <p className="mt-1 text-xs text-muted-foreground">
                                {t('bundle.partnerWideConflictHint')}
                              </p>
                            )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="space-y-2">
                <label className="text-sm font-medium" htmlFor="bundle-import-mode">
                  {t('bundle.modeLabel')}
                </label>
                <select
                  id="bundle-import-mode"
                  value={mode}
                  onChange={e => setMode(e.target.value as ImportMode)}
                  className="h-9 w-full rounded-md border bg-background px-3 text-sm focus:outline-hidden focus:ring-2 focus:ring-ring"
                  data-testid="bundle-import-mode"
                >
                  <option value="skip">{t('bundle.modeSkip')}</option>
                  <option value="rename">{t('bundle.modeRename')}</option>
                  <option value="new-version">{t('bundle.modeNewVersion')}</option>
                </select>
              </div>

              <div className="space-y-1">
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={tagLegacy}
                    onChange={e => setTagLegacy(e.target.checked)}
                    data-testid="bundle-import-tag-legacy"
                  />
                  {t('bundle.tagLegacy')}
                </label>
                <p className="pl-6 text-xs text-muted-foreground">{t('bundle.tagLegacyHint')}</p>
              </div>

              {showPartnerWide && (
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    checked={partnerWide}
                    onChange={e => void handleTogglePartnerWide(e.target.checked)}
                    data-testid="bundle-import-partner-wide"
                  />
                  {t('bundle.partnerWide')}
                </label>
              )}
            </div>
          )}

          {result && (
            <div className="space-y-4" data-testid="bundle-import-result">
              <div
                data-testid="bundle-import-outcome"
                data-outcome={clean ? 'success' : 'warning'}
                className={cn(
                  'flex items-start gap-3 rounded-md border px-4 py-3',
                  clean ? 'border-success/40 bg-success/10' : 'border-warning/40 bg-warning/10'
                )}
              >
                {clean
                  ? <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-success-ink" />
                  : <AlertTriangle className="mt-0.5 h-5 w-5 shrink-0 text-warning-ink" />}
                <div>
                  <p className="text-sm font-medium">
                    {clean
                      ? t('bundle.importDoneTitle')
                      : wrote
                        ? t('bundle.importDonePartly')
                        : result.errors.length > 0 ? t('bundle.importDoneFailed') : t('bundle.importDoneSkipped')}
                  </p>
                  <p className="text-sm text-muted-foreground">{summary(result)}</p>
                </div>
              </div>
              {writtenEntries(result).length > 0 && (
                <ul className="divide-y rounded-md border text-sm">
                  {writtenEntries(result).map(entry => (
                    <li
                      key={entry.index}
                      className="flex items-center justify-between gap-3 px-3 py-2"
                      data-testid="bundle-import-result-row"
                    >
                      <span className="min-w-0 truncate">
                        <span className="font-medium">{entry.finalName ?? entry.name}</span>
                        <span className="ml-2 text-xs text-muted-foreground">
                          {entry.action === 'renamed'
                            ? t('bundle.resultActionRenamed', { name: entry.name })
                            : entry.action === 'versioned'
                              ? t('bundle.resultActionVersioned')
                              : t('bundle.resultActionImported')}
                        </span>
                      </span>
                      <button
                        type="button"
                        onClick={() => void navigateTo(`/scripts/${entry.scriptId}`)}
                        className="inline-flex shrink-0 items-center gap-1 text-xs font-medium text-primary hover:underline"
                        data-testid={`bundle-import-result-open-${entry.scriptId}`}
                      >
                        <ExternalLink className="h-3.5 w-3.5" />
                        {t('bundle.resultOpen')}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
              {result.errors.length > 0 && (
                <ul className="space-y-1 text-sm text-destructive">
                  {result.errors.map(err => (
                    <li key={`${err.index}-${err.name}`}>
                      {err.name}: {err.error}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-end gap-3 border-t px-6 py-4">
          <button
            type="button"
            onClick={handleClose}
            disabled={busy}
            className="min-h-10 rounded-md border px-4 text-sm font-medium text-muted-foreground transition hover:text-foreground disabled:cursor-not-allowed disabled:opacity-60"
          >
            {result ? t('common:actions.done') : t('common:actions.cancel')}
          </button>
          {result && writtenEntries(result).length === 1 && (
            <button
              type="button"
              onClick={() => {
                const [only] = writtenEntries(result);
                handleClose();
                void navigateTo(`/scripts/${only.scriptId}`);
              }}
              className="inline-flex min-h-10 items-center justify-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:bg-primary/90"
              data-testid="bundle-import-open-script"
            >
              <ExternalLink className="h-4 w-4" />
              {t('bundle.importDoneOpen')}
            </button>
          )}
          {!result && (
            <button
              type="button"
              onClick={handleImport}
              disabled={!bundle || !preview || busy}
              className="inline-flex min-h-10 items-center justify-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground transition hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-60"
              data-testid="bundle-import-submit"
            >
              {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Upload className="h-4 w-4" />}
              {t('bundle.importCommit', { count: bundle?.scripts.length ?? 0 })}
            </button>
          )}
        </div>
    </Dialog>
  );
}
