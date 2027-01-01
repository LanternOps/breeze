import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Package, ShieldCheck, AlertTriangle, RefreshCw, Plus, Pencil, Trash2, Play, Lock } from 'lucide-react';
import { ErrorState, MissingValue, StateRegion, loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../shared/states';
import type { FilterConditionGroup, FilterFieldDefinition } from '@breeze/shared';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { FilterBar } from '../shared/filter/FilterBar';
import type { FilterSupport, QuickFilter } from '../shared/filter/types';
import { UnreadableFilterState } from '../shared/filter/UnreadableFilterState';
import { useListFilterHash } from '../shared/filter/useListFilterHash';
import { useFocusAfterAction } from '../shared/record/useFocusAfterAction';
import { fetchWithAuth } from '@/stores/auth';
import { runAction } from '@/lib/runAction';
import { getSafeExternalHref } from '@/lib/safeHref';
import { usePageHistory } from '@/lib/usePageHistory';
import ThirdPartyCatalogEditor, { type CatalogEditorInitial } from './ThirdPartyCatalogEditor';
import { DialogError, useDialogAction } from './useDialogAction';
// Initializes the shared i18next singleton. Islands hydrate independently, so
// an island that hydrates before whichever other island happens to pull i18n in
// would otherwise render raw keys (and mismatch the SSR markup).
import '../../lib/i18n';

const testResultStyles: Record<string, string> = {
  pass: 'bg-green-100 text-green-800',
  fail: 'bg-red-100 text-red-800',
  inconclusive: 'bg-yellow-100 text-yellow-800',
  skipped: 'bg-muted text-foreground',
};

type CatalogEntry = {
  id: string;
  source: string;
  packageId: string;
  vendor: string;
  friendlyName: string;
  category: string;
  defaultSeverity: 'critical' | 'important' | 'moderate' | 'low' | 'unknown';
  breezeTested: boolean;
  lastTestedAt: string | null;
  lastTestedVersion: string | null;
  lastTestedResult: string | null;
  notes: string | null;
  homepageUrl: string | null;
};

type EditorState =
  | { kind: 'closed' }
  | { kind: 'add' }
  | { kind: 'edit'; entry: CatalogEntry };

const severityStyles: Record<string, string> = {
  critical: 'bg-red-100 text-red-800',
  important: 'bg-orange-100 text-orange-800',
  moderate: 'bg-yellow-100 text-yellow-800',
  low: 'bg-green-100 text-green-800',
  unknown: 'bg-muted text-foreground',
};

type PendingTest = {
  entryId: string;
  startedAt: number;
  initialLastTestedAt: string | null;
};

/** `listCatalogQuerySchema` refuses a longer search. */
const SEARCH_MAX = 255;
const TESTED_FIELD = 'breezeTested';
const TESTED = { field: TESTED_FIELD, operator: 'equals', value: true } as const;

/** What the filter asks for, or null when the list cannot be asked for it. */
function testedOf(filter: FilterConditionGroup | null): boolean | undefined | null {
  if (filter === null || filter.conditions.length === 0) return undefined;
  const [condition] = filter.conditions;
  if (filter.conditions.length > 1 || !condition || 'conditions' in condition) return null;
  const { field, operator, value } = condition;
  return field === TESTED_FIELD && operator === 'equals' && typeof value === 'boolean' ? value : null;
}

const TEST_IDS: Record<string, string> = { search: 'catalog-search', 'quick-tested': 'catalog-filter-tested' };

export default function ThirdPartyCatalog() {
  usePageHistory();
  const { t } = useTranslation('admin');
  const [items, setItems] = useState<CatalogEntry[]>([]);
  const [total, setTotal] = useState(0);
  /** The query that `items` and `total` answer; null until a read succeeds. */
  const [readQuery, setReadQuery] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<LoadError | null>(null);
  const latestRead = useRef(0);
  const reading = useRef(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [requiresPlatformAdmin, setRequiresPlatformAdmin] = useState(false);
  const [notice, setNotice] = useState<string>();
  const [editor, setEditor] = useState<EditorState>({ kind: 'closed' });
  /** The entry the open question is about. */
  const [deleting, setDeleting] = useState<CatalogEntry | null>(null);
  const { busy: deleteBusy, error: deleteError, run: runDelete, clearError: clearDeleteError } = useDialogAction();
  const [retestingId, setRetestingId] = useState<string | null>(null);
  const [pendingTests, setPendingTests] = useState<PendingTest[]>([]);

  const rootRef = useRef<HTMLDivElement>(null);
  // The list is taken away while it is read again, and the button with it.
  const keepFocus = useFocusAfterAction(rootRef);

  const supports = useCallback(
    (filter: FilterConditionGroup): FilterSupport =>
      testedOf(filter) === null ? { ok: false, unsupported: [{ path: [], reason: t('admin.thirdPartyCatalog.filterUnsupported') }] } : { ok: true },
    [t],
  );
  // In the address, so a reload, Back and a copied link show the same entries.
  const hash = useListFilterHash({ supports });
  const { ready, held } = hash;
  const fields = useMemo<FilterFieldDefinition[]>(() => [{
    key: TESTED_FIELD,
    label: t('admin.thirdPartyCatalog.breezeTested'),
    category: 'catalogEntry',
    categoryLabel: t('admin.thirdPartyCatalog.title'),
    type: 'boolean',
    operators: ['equals'],
  }], [t]);
  const quickFilters = useMemo<QuickFilter[]>(() => [{ id: 'tested', label: t('admin.thirdPartyCatalog.breezeTestedOnly'), condition: TESTED }], [t]);
  const search = hash.search.trim().slice(0, SEARCH_MAX);
  const tested = testedOf(hash.filter);

  const params = new URLSearchParams();
  params.set('limit', '500');
  if (search) params.set('search', search);
  if (typeof tested === 'boolean') params.set('breezeTested', String(tested));
  const query = params.toString();
  const itemsAreCurrent = readQuery === query;

  const fetchCatalog = useCallback(async () => {
    const read = ++latestRead.current;
    const isLatest = () => read === latestRead.current;
    try {
      reading.current = true;
      setLoading(true);
      setLoadError(null);
      const response = await fetchWithAuth(`/third-party-catalog?${query}`);
      if (!isLatest()) return;
      if (!response.ok) {
        // The third-party catalog endpoint is platform-admin-gated end-to-
        // end (`apps/api/src/routes/thirdPartyCatalog/list.ts` uses
        // platformAdminMiddleware), so any 403 here is platform-admin
        // denial. Match the sibling pattern in
        // AccountDeletionRequestsList.tsx:42-45 — status-only check, no
        // body sniff (a backend rewording of the error string would
        // silently break the UI without test coverage). (#721 Case 1)
        if (response.status === 403) {
          setRequiresPlatformAdmin(true);
          setItems([]);
          setTotal(0);
          setReadQuery(null);
          return;
        }
        const failure = loadErrorFromStatus(response.status, await response.json().catch(() => null));
        if (isLatest()) setLoadError(failure);
        return;
      }
      setRequiresPlatformAdmin(false);
      const data = await response.json();
      if (!isLatest()) return;
      if (!Array.isArray(data?.items)) throw new Error('The catalog answer has no list of entries');
      setItems(data.items);
      setTotal(data.total ?? data.items.length);
      setReadQuery(query);
    } catch (err) {
      if (isLatest()) setLoadError(loadErrorFromThrown(err));
    } finally {
      if (isLatest()) {
        reading.current = false;
        setLoading(false);
      }
    }
  }, [query]);

  useEffect(() => {
    // Nothing is read for a filter that cannot be asked for: its entries would be others.
    if (ready && !held) void fetchCatalog();
  }, [fetchCatalog, ready, held]);

  // Poll after re-test trigger so admin sees result without a manual refresh.
  useEffect(() => {
    if (pendingTests.length === 0) return;
    const interval = setInterval(() => {
      // A new read would drop the answer of the one under way.
      if (!reading.current && !held) void fetchCatalog();
    }, 5000);
    return () => clearInterval(interval);
  }, [pendingTests.length, fetchCatalog, held]);

  // Detect completion: when a polled entry's lastTestedAt advances past
  // the value captured at trigger time, remove from pending + show a toast.
  useEffect(() => {
    if (pendingTests.length === 0) return;
    const stillPending: PendingTest[] = [];
    const completed: { entry: CatalogEntry; result: string }[] = [];
    for (const pending of pendingTests) {
      const entry = items.find((it) => it.id === pending.entryId);
      if (!entry) {
        stillPending.push(pending);
        continue;
      }
      const advanced =
        entry.lastTestedAt &&
        (!pending.initialLastTestedAt ||
          new Date(entry.lastTestedAt).getTime() >
            new Date(pending.initialLastTestedAt).getTime());
      if (advanced && entry.lastTestedResult) {
        completed.push({ entry, result: entry.lastTestedResult });
      } else {
        stillPending.push(pending);
      }
    }
    if (completed.length > 0) {
      setPendingTests(stillPending);
      const summary = completed
        .map((c) => `${c.entry.friendlyName}: ${c.result}`)
        .join('; ');
      setNotice(t('admin.thirdPartyCatalog.notice.testComplete', { summary }));
    }
  }, [items, pendingTests, t]);

  const handleRetest = async (entry: CatalogEntry) => {
    const version = window.prompt(
      t('admin.thirdPartyCatalog.prompt.runSmokeTest', { name: entry.friendlyName }),
      entry.lastTestedVersion ?? ''
    );
    if (!version || !version.trim()) return;
    setRetestingId(entry.id);
    setError(undefined);
    setNotice(undefined);
    try {
      const response = await fetchWithAuth(`/third-party-catalog/${entry.id}/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ version: version.trim() }),
      });
      if (!response.ok) {
        const err = await response.json().catch(() => ({}));
        throw new Error(err?.error ?? t('admin.thirdPartyCatalog.errors.queueTestStatus', { status: response.status }));
      }
      setPendingTests((prev) => [
        ...prev.filter((p) => p.entryId !== entry.id),
        {
          entryId: entry.id,
          startedAt: Date.now(),
          initialLastTestedAt: entry.lastTestedAt,
        },
      ]);
      setNotice(t('admin.thirdPartyCatalog.notice.testQueued', { name: entry.friendlyName }));
    } catch (err) {
      setError(err instanceof Error ? err.message : t('admin.thirdPartyCatalog.errors.queueTest'));
    } finally {
      setRetestingId(null);
    }
  };

  const handleDelete = async (entry: CatalogEntry) => {
    const result = await runDelete(t('admin.thirdPartyCatalog.errors.deleteEntry'), (options) => runAction({
      ...options,
      request: () => fetchWithAuth(`/third-party-catalog/${entry.id}`, { method: 'DELETE' }),
      errorFallback: t('admin.thirdPartyCatalog.errors.deleteEntry'),
      successMessage: t('admin.thirdPartyCatalog.notice.deleted', { name: entry.friendlyName }),
    }));
    if (!result.ok) return;
    setDeleting(null);
    // Its test has no entry left to report to.
    setPendingTests((prev) => prev.filter((p) => p.entryId !== entry.id));
    await fetchCatalog();
  };

  const openEditor = (next: EditorState) => {
    keepFocus();
    setEditor(next);
  };

  const editorInitial: CatalogEditorInitial | undefined =
    editor.kind === 'edit'
      ? {
          id: editor.entry.id,
          packageId: editor.entry.packageId,
          vendor: editor.entry.vendor,
          friendlyName: editor.entry.friendlyName,
          defaultSeverity: editor.entry.defaultSeverity,
          breezeTested: editor.entry.breezeTested,
          notes: editor.entry.notes,
          homepageUrl: editor.entry.homepageUrl,
        }
      : undefined;

  if (requiresPlatformAdmin) {
    return (
      <div className="p-6">
        <h1 className="text-2xl font-semibold flex items-center gap-2 mb-6">
          <Package className="w-6 h-6" /> {t('admin.thirdPartyCatalog.title')}
        </h1>
        <div
          data-testid="catalog-requires-platform-admin"
          className="bg-blue-50 border border-blue-200 text-blue-900 px-6 py-8 rounded flex items-start gap-4"
        >
          <Lock className="w-6 h-6 shrink-0 mt-0.5" />
          <div>
            <div className="font-semibold mb-1">{t('admin.thirdPartyCatalog.platformAdmin.title')}</div>
            <div className="text-sm">
              {t('admin.thirdPartyCatalog.platformAdmin.prefix')}
              ({/* role-aware text intentionally not surfaced — server-side identity is the source of truth */}
              {t('admin.thirdPartyCatalog.platformAdmin.role')}) {t('admin.thirdPartyCatalog.platformAdmin.suffix')}
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div ref={rootRef} className="p-6">
      <div className="mb-6 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div>
          <h1 className="text-2xl font-semibold flex items-center gap-2">
            <Package className="w-6 h-6" /> {t('admin.thirdPartyCatalog.title')}
          </h1>
          <p className="text-sm text-muted-foreground mt-1">
            {t('admin.thirdPartyCatalog.description')}{' '}
            {t('admin.thirdPartyCatalog.totalEntries')}{' '}
            <span data-testid="catalog-total">
              {itemsAreCurrent && !held ? total : loadError && <MissingValue reason="unknown" />}
            </span>
          </p>
          <p data-testid="catalog-scope-note" className="text-xs text-muted-foreground mt-1 max-w-3xl">
            {t('admin.thirdPartyCatalog.scopeNote')}
          </p>
        </div>
        <div className="flex gap-2">
          <button
            data-testid="catalog-refresh"
            onClick={() => {
              setError(undefined);
              void fetchCatalog();
            }}
            disabled={held}
            className="px-3 py-2 text-sm border rounded hover:bg-muted/50 disabled:opacity-50 flex items-center gap-1"
          >
            <RefreshCw className="w-4 h-4" /> {t('admin.thirdPartyCatalog.refresh')}
          </button>
          <button
            data-testid="catalog-add-button"
            onClick={() => openEditor({ kind: 'add' })}
            className="px-3 py-2 text-sm bg-blue-600 text-white rounded hover:bg-blue-700 flex items-center gap-1"
          >
            <Plus className="w-4 h-4" /> {t('admin.thirdPartyCatalog.addPackage')}
          </button>
        </div>
      </div>

      <div className="mb-4">
        <FilterBar
          state={hash}
          fields={fields}
          quickFilters={quickFilters}
          supports={supports}
          advanced={false}
          search={{ scope: t('admin.thirdPartyCatalog.searchPlaceholder'), maxLength: SEARCH_MAX }}
          testId="catalog-filter"
          testIds={(part) => TEST_IDS[part]}
        />
      </div>

      {error && (
        <div className="bg-red-50 text-red-800 px-4 py-3 rounded mb-4 flex items-center gap-2">
          <AlertTriangle className="w-4 h-4" /> {error}
        </div>
      )}

      {notice && (
        <div
          data-testid="catalog-notice"
          className="bg-blue-50 text-blue-800 px-4 py-3 rounded mb-4 flex items-center justify-between gap-2"
        >
          <span>{notice}</span>
          <button
            onClick={() => setNotice(undefined)}
            className="text-blue-600 hover:underline text-sm"
          >
            {t('admin.thirdPartyCatalog.dismiss')}
          </button>
        </div>
      )}

      <StateRegion label={t('admin.thirdPartyCatalog.title')} className="space-y-4">
      {held ? (
        <UnreadableFilterState onClear={hash.clearFilters} testId="catalog-held" />
      ) : (
      <>
      {!loading && loadError && (
        <ErrorState
          testId="catalog-load-error"
          kind={loadError.kind === 'timeout' ? 'timeout' : 'error'}
          title={t('admin.thirdPartyCatalog.errors.load')}
          message={loadError.message}
          onRetry={loadError.retryable ? () => void fetchCatalog() : undefined}
        />
      )}
      {loading || (!itemsAreCurrent && !loadError) ? (
        <div className="text-center py-12 text-muted-foreground">{t('admin.thirdPartyCatalog.loading')}</div>
      ) : !itemsAreCurrent ? null : items.length === 0 ? (
        <div className="text-center py-12 text-muted-foreground" data-testid="catalog-empty">
          {t('admin.thirdPartyCatalog.empty')}
        </div>
      ) : (
        <div className="overflow-x-auto border rounded">
          <table className="w-full text-sm">
            <thead className="bg-muted/50 border-b">
              <tr className="text-left">
                <th className="px-4 py-2 font-medium">{t('admin.thirdPartyCatalog.table.vendor')}</th>
                <th className="px-4 py-2 font-medium">{t('admin.thirdPartyCatalog.table.package')}</th>
                <th className="px-4 py-2 font-medium">{t('admin.thirdPartyCatalog.table.wingetId')}</th>
                <th className="px-4 py-2 font-medium">{t('admin.thirdPartyCatalog.table.severity')}</th>
                <th className="px-4 py-2 font-medium">{t('admin.thirdPartyCatalog.table.status')}</th>
                <th className="px-4 py-2 font-medium">{t('admin.thirdPartyCatalog.table.lastTest')}</th>
                <th className="sticky right-0 bg-muted px-4 py-2 font-medium text-right">{t('admin.thirdPartyCatalog.table.actions')}</th>
              </tr>
            </thead>
            <tbody>
              {items.map((entry) => (
                <tr
                  key={entry.id}
                  data-testid={`catalog-row-${entry.id}`}
                  className="border-b hover:bg-muted/50"
                >
                  <td className="px-4 py-2">{entry.vendor}</td>
                  <td className="px-4 py-2">
                    {(() => {
                      const homepageHref = getSafeExternalHref(entry.homepageUrl);
                      return homepageHref ? (
                        <a
                          href={homepageHref}
                          target="_blank"
                          rel="noreferrer"
                          className="text-blue-600 hover:underline"
                        >
                          {entry.friendlyName}
                        </a>
                      ) : (
                        entry.friendlyName
                      );
                    })()}
                  </td>
                  <td className="px-4 py-2 font-mono text-xs text-muted-foreground">
                    {entry.packageId}
                  </td>
                  <td className="px-4 py-2">
                    <span
                      className={`inline-block px-2 py-0.5 rounded text-xs ${
                        severityStyles[entry.defaultSeverity] ?? severityStyles.unknown
                      }`}
                    >
                      {{
                        critical: t('admin.thirdPartyCatalog.severity.critical'),
                        important: t('admin.thirdPartyCatalog.severity.important'),
                        moderate: t('admin.thirdPartyCatalog.severity.moderate'),
                        low: t('admin.thirdPartyCatalog.severity.low'),
                        unknown: t('admin.thirdPartyCatalog.severity.unknown'),
                      }[entry.defaultSeverity]}
                    </span>
                  </td>
                  <td className="px-4 py-2">
                    {entry.breezeTested && (
                      <span
                        data-testid={`catalog-row-${entry.id}-tested-badge`}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs bg-green-100 text-green-800"
                      >
                        <ShieldCheck className="w-3 h-3" /> {t('admin.thirdPartyCatalog.breezeTested')}
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-2">
                    {pendingTests.some((p) => p.entryId === entry.id) ? (
                      <span
                        data-testid={`catalog-row-${entry.id}-test-running`}
                        className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs bg-blue-100 text-blue-800"
                      >
                        <RefreshCw className="w-3 h-3 animate-spin" /> {t('admin.thirdPartyCatalog.test.running')}
                      </span>
                    ) : entry.lastTestedResult ? (
                      <span
                        data-testid={`catalog-row-${entry.id}-test-status`}
                        className={`inline-block px-2 py-0.5 rounded text-xs ${
                          testResultStyles[entry.lastTestedResult] ?? testResultStyles.skipped
                        }`}
                        title={entry.lastTestedVersion ? t('admin.thirdPartyCatalog.test.versionTitle', { version: entry.lastTestedVersion }) : undefined}
                      >
                        {{
                          pass: t('admin.thirdPartyCatalog.test.pass'),
                          fail: t('admin.thirdPartyCatalog.test.fail'),
                          inconclusive: t('admin.thirdPartyCatalog.test.inconclusive'),
                          skipped: t('admin.thirdPartyCatalog.test.skipped'),
                        }[entry.lastTestedResult] ?? entry.lastTestedResult}
                      </span>
                    ) : (
                      <span className="text-xs text-muted-foreground">—</span>
                    )}
                  </td>
                  <td className="sticky right-0 bg-card px-4 py-2 text-right">
                    <div className="flex items-center justify-end gap-1">
                      {entry.breezeTested && (
                        <button
                          data-testid={`catalog-row-${entry.id}-retest`}
                          onClick={() => handleRetest(entry)}
                          disabled={retestingId === entry.id}
                          className="p-1 rounded hover:bg-muted disabled:opacity-50"
                          aria-label={t('admin.thirdPartyCatalog.actions.retest')}
                          title={t('admin.thirdPartyCatalog.actions.runSmokeTest')}
                        >
                          <Play className="w-4 h-4 text-blue-600" />
                        </button>
                      )}
                      <button
                        data-testid={`catalog-row-${entry.id}-edit`}
                        onClick={() => openEditor({ kind: 'edit', entry })}
                        className="p-1 rounded hover:bg-muted"
                        aria-label={t('admin.thirdPartyCatalog.actions.edit')}
                      >
                        <Pencil className="w-4 h-4" />
                      </button>
                      <button
                        data-testid={`catalog-row-${entry.id}-delete`}
                        onClick={() => {
                          keepFocus();
                          clearDeleteError();
                          setDeleting(entry);
                        }}
                        className="p-1 rounded hover:bg-muted"
                        aria-label={t('admin.thirdPartyCatalog.actions.delete')}
                      >
                        <Trash2 className="w-4 h-4 text-red-600" />
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      </>
      )}
      </StateRegion>

      {deleting && (
        <ConfirmDialog
          open
          startOnCancel
          onClose={() => {
            if (!deleteBusy) setDeleting(null);
          }}
          onConfirm={() => void handleDelete(deleting)}
          title={t('admin.thirdPartyCatalog.deleteDialog.title', { name: deleting.friendlyName })}
          message={t('admin.thirdPartyCatalog.deleteDialog.message', { name: deleting.friendlyName, packageId: deleting.packageId })}
          confirmLabel={t('admin.thirdPartyCatalog.actions.delete')}
          isLoading={deleteBusy}
          dialogTestId="catalog-delete-dialog"
          confirmTestId="catalog-delete-confirm"
        >
          {deleteError && <DialogError message={deleteError} />}
        </ConfirmDialog>
      )}

      {editor.kind !== 'closed' && (
        <ThirdPartyCatalogEditor
          initial={editorInitial}
          onClose={() => setEditor({ kind: 'closed' })}
          onSaved={() => {
            setEditor({ kind: 'closed' });
            setError(undefined);
            if (!held) void fetchCatalog();
          }}
        />
      )}
    </div>
  );
}
