import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import { Package, ShieldCheck, RefreshCw, Plus, Lock } from 'lucide-react';
import type { FilterConditionGroup } from '@breeze/shared';
import { cn } from '@/lib/utils';
import { useQuietPoll } from '../patches/useQuietPoll';
import { CHIP_TONE, SEVERITY_CHIP } from '../shared/chipTones';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { FilterBar } from '../shared/filter/FilterBar';
import type { FilterSupport, QuickFilter } from '../shared/filter/types';
import { useListFilterHash } from '../shared/filter/useListFilterHash';
import { ObjectList, type ActionTargets, type ListColumn, type ListQueryState, type ObjectAction } from '../shared/list';
import { PageHeader } from '../shared/PageHeader';
import { useFocusAfterAction } from '../shared/record/useFocusAfterAction';
import { EmptyState, loadErrorFromThrown, MissingValue, readBody } from '../shared/states';
import { ENTITY_LINK_CLASS } from '../shared/EntityLink';
import { fetchWithAuth } from '@/stores/auth';
import { runAction } from '@/lib/runAction';
import { getSafeExternalHref } from '@/lib/safeHref';
import { usePageHistory } from '@/lib/usePageHistory';
import { orgScopeKey, useOrgScope } from '../../hooks/useOrgScope';
import ThirdPartyCatalogEditor, { type CatalogEditorInitial } from './ThirdPartyCatalogEditor';
import ThirdPartyCatalogTestDialog from './ThirdPartyCatalogTestDialog';
import { TESTED, packageCatalogFilterFields, testedOf } from './packageCatalogFilter';
import { DialogError, useDialogAction } from './useDialogAction';
// Initializes the shared i18next singleton. Islands hydrate independently, so
// an island that hydrates before whichever other island happens to pull i18n in
// would otherwise render raw keys (and mismatch the SSR markup).
import '../../lib/i18n';

const CHIP = 'inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-2 py-0.5 text-xs';
const TEST_RESULT_CHIP: Record<string, string> = {
  pass: CHIP_TONE.success,
  fail: CHIP_TONE.danger,
  inconclusive: CHIP_TONE.warning,
  skipped: CHIP_TONE.neutral,
};
const SEVERITY_TONE: Record<string, string> = {
  critical: SEVERITY_CHIP.critical,
  important: SEVERITY_CHIP.high,
  moderate: SEVERITY_CHIP.medium,
  low: SEVERITY_CHIP.low,
  unknown: SEVERITY_CHIP.info,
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
  osvEcosystem?: string | null;
};

type EditorState =
  | { kind: 'closed' }
  | { kind: 'add' }
  | { kind: 'edit'; entry: CatalogEntry };

type PendingTest = {
  entryId: string;
  packageId: string;
  startedAt: number;
  initialLastTestedAt: string | null;
};

/** `listCatalogQuerySchema` refuses a longer search. */
const SEARCH_MAX = 255;
const TEST_IDS: Record<string, string> = { search: 'catalog-search', 'quick-tested': 'catalog-filter-tested' };

/** The most entries that the server gives in one answer. */
const SERVER_LIMIT = 500;
const POLL_INTERVAL_MS = 5000;
const DEFAULT_COLUMNS = ['vendor', 'package', 'wingetId', 'severity', 'status', 'lastTest'];

interface CatalogQuery { limit: number; offset: number; search: string; breezeTested?: boolean }

const searchOf = (text: string) => text.trim().slice(0, SEARCH_MAX);
const toServerQuery = ({ page, pageSize, search, filter }: ListQueryState): CatalogQuery => ({
  limit: pageSize,
  offset: (page - 1) * pageSize,
  search: searchOf(search),
  breezeTested: testedOf(filter) ?? undefined,
});
/** Which entries a read is about, on whatever page. The list reads anew for another organization in view. */
const entriesKey = (scope: string, search: string, tested: boolean | null | undefined) => JSON.stringify([scope, search, tested ?? null]);

async function readCatalog({ limit, offset, search, breezeTested }: CatalogQuery, signal?: AbortSignal): Promise<{ rows: CatalogEntry[]; total: number }> {
  const params = new URLSearchParams({ limit: String(limit), offset: String(offset) });
  if (search) params.set('search', search);
  if (breezeTested !== undefined) params.set('breezeTested', String(breezeTested));
  const body = await readBody<{ items?: CatalogEntry[]; total?: number }>(await fetchWithAuth(`/third-party-catalog?${params}`, { signal }));
  if (!Array.isArray(body?.items) || typeof body.total !== 'number') throw new Error('The catalog answer has no list of entries');
  return { rows: body.items, total: body.total };
}

function columnsOf(t: TFunction<'admin'>, running: ReadonlySet<string>): ListColumn<CatalogEntry>[] {
  const severity: Record<string, string> = {
    critical: t('admin.thirdPartyCatalog.severity.critical'),
    important: t('admin.thirdPartyCatalog.severity.important'),
    moderate: t('admin.thirdPartyCatalog.severity.moderate'),
    low: t('admin.thirdPartyCatalog.severity.low'),
    unknown: t('admin.thirdPartyCatalog.severity.unknown'),
  };
  const result: Record<string, string> = {
    pass: t('admin.thirdPartyCatalog.test.pass'),
    fail: t('admin.thirdPartyCatalog.test.fail'),
    inconclusive: t('admin.thirdPartyCatalog.test.inconclusive'),
    skipped: t('admin.thirdPartyCatalog.test.skipped'),
  };
  const columns: ListColumn<CatalogEntry>[] = [
    { id: 'vendor', label: t('admin.thirdPartyCatalog.table.vendor'), cell: (entry) => entry.vendor },
    {
      id: 'package', label: t('admin.thirdPartyCatalog.table.package'), locked: true, card: 'title',
      cell: (entry) => {
        const homepageHref = getSafeExternalHref(entry.homepageUrl);
        if (!homepageHref) return entry.friendlyName;
        return <a href={homepageHref} target="_blank" rel="noreferrer" className={ENTITY_LINK_CLASS}>{entry.friendlyName}</a>;
      },
    },
    {
      id: 'wingetId', label: t('admin.thirdPartyCatalog.table.wingetId'),
      cell: (entry) => <span className="break-all font-mono text-xs text-muted-foreground">{entry.packageId}</span>,
    },
    {
      id: 'severity', label: t('admin.thirdPartyCatalog.table.severity'),
      cell: (entry) => <span className={cn(CHIP, SEVERITY_TONE[entry.defaultSeverity] ?? SEVERITY_TONE.unknown)}>{severity[entry.defaultSeverity]}</span>,
    },
    {
      id: 'status', label: t('admin.thirdPartyCatalog.table.status'),
      cell: (entry) => entry.breezeTested && (
        <span data-testid={`catalog-row-${entry.id}-tested-badge`} className={cn(CHIP, CHIP_TONE.success)}>
          <ShieldCheck className="h-3 w-3" aria-hidden="true" /> {t('admin.thirdPartyCatalog.breezeTested')}
        </span>
      ),
    },
    {
      id: 'lastTest', label: t('admin.thirdPartyCatalog.table.lastTest'),
      cell: (entry) => {
        if (running.has(entry.id)) {
          return (
            <span data-testid={`catalog-row-${entry.id}-test-running`} className={cn(CHIP, CHIP_TONE.info)}>
              <RefreshCw className="h-3 w-3 animate-spin" aria-hidden="true" /> {t('admin.thirdPartyCatalog.test.running')}
            </span>
          );
        }
        if (!entry.lastTestedResult) return <MissingValue reason="none" />;
        return (
          <span
            data-testid={`catalog-row-${entry.id}-test-status`}
            className={cn(CHIP, TEST_RESULT_CHIP[entry.lastTestedResult] ?? CHIP_TONE.neutral)}
            title={entry.lastTestedVersion ? t('admin.thirdPartyCatalog.test.versionTitle', { version: entry.lastTestedVersion }) : undefined}
          >
            {result[entry.lastTestedResult] ?? entry.lastTestedResult}
          </span>
        );
      },
    },
  ];
  // The server gives the entries by vendor, then package, and takes no other order.
  const sortDisabledReason = t('admin.thirdPartyCatalog.sortNotHere');
  return columns.map((column) => ({ ...column, sortDisabledReason }));
}

export default function ThirdPartyCatalog() {
  usePageHistory();
  const { t } = useTranslation('admin');
  /** The page on screen, and which entries it is a page of; null until a read succeeds. */
  const [shown, setShown] = useState<{ rows: CatalogEntry[]; total: number; of: string } | null>(null);
  /**
   * The read on screen failed, so there are no rows. A failed refresh keeps them, and the list says so.
   * `refused`: the same read fails again, and the list has no Retry.
   */
  const [failed, setFailed] = useState<'error' | 'refused' | null>(null);
  const [reading, setReading] = useState(false);
  const shownRead = useRef<string | null>(null);
  /** Another number reads the page on screen again, in place. */
  const [refreshToken, setRefreshToken] = useState(0);
  /** Deleted for certain, also when the read after it fails. */
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set());
  const [requiresPlatformAdmin, setRequiresPlatformAdmin] = useState(false);
  const [notice, setNotice] = useState<string>();
  const [editor, setEditor] = useState<EditorState>({ kind: 'closed' });
  /** The entry the open question is about. */
  const [deleting, setDeleting] = useState<CatalogEntry | null>(null);
  const { busy: deleteBusy, error: deleteError, run: runDelete, clearError: clearDeleteError } = useDialogAction();
  /** The entry whose version is being asked for. */
  const [testing, setTesting] = useState<CatalogEntry | null>(null);
  const [pendingTests, setPendingTests] = useState<PendingTest[]>([]);
  /** Entries with a running test that are not on the page on screen, as they were read last. */
  const [elsewhere, setElsewhere] = useState<CatalogEntry[]>([]);

  const rootRef = useRef<HTMLDivElement>(null);
  // The row of a deleted entry goes, and its menu with it.
  const keepFocus = useFocusAfterAction(rootRef);

  const supports = useCallback(
    (filter: FilterConditionGroup): FilterSupport =>
      testedOf(filter) === null ? { ok: false, unsupported: [{ path: [], reason: t('admin.thirdPartyCatalog.filterUnsupported') }] } : { ok: true },
    [t],
  );
  // In the address, so a reload, Back and a copied link show the same entries.
  const hash = useListFilterHash({ supports });
  const { held } = hash;
  const fields = useMemo(() => packageCatalogFilterFields(t), [t]);
  const quickFilters = useMemo<QuickFilter[]>(() => [{ id: 'tested', label: t('admin.thirdPartyCatalog.breezeTestedOnly'), condition: TESTED }], [t]);
  const scope = orgScopeKey(useOrgScope());
  const current = shown?.of === entriesKey(scope, searchOf(hash.search), testedOf(hash.filter)) && !held ? shown : null;

  const load = useCallback(async (query: CatalogQuery, signal: AbortSignal) => {
    const read = JSON.stringify([scope, query]);
    const isRefresh = shownRead.current === read;
    if (!isRefresh) shownRead.current = null;
    setReading(true);
    try {
      const page = await readCatalog(query, signal);
      if (!signal.aborted) {
        shownRead.current = read;
        setShown({ ...page, of: entriesKey(scope, query.search, query.breezeTested) });
        setFailed(null);
      }
      return page;
    } catch (err) {
      const failure = loadErrorFromThrown(err);
      if (!signal.aborted) {
        // The endpoint is for platform admins end to end
        // (`apps/api/src/routes/thirdPartyCatalog/list.ts`), so any 403 is that
        // denial, whatever its text. (#721 Case 1)
        if (failure?.kind === 'forbidden') setRequiresPlatformAdmin(true);
        const refused = failure?.retryable === false;
        if (!isRefresh || refused) {
          shownRead.current = null;
          setShown(null);
          setFailed(refused ? 'refused' : 'error');
        }
      }
      throw failure && { ...failure, message: failure.message || t('admin.thirdPartyCatalog.errors.load') };
    } finally {
      if (!signal.aborted) setReading(false);
    }
  }, [t, scope]);

  const readAgain = useCallback(() => setRefreshToken((n) => n + 1), []);

  // After a re-test, so that the admin sees the result without a manual refresh. An entry
  // that is not on the page on screen (another page, another search) is looked up by its package.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const readResults = () => {
    readAgain();
    const missing = pendingTests.filter((pending) => !shown?.rows.some((row) => row.id === pending.entryId));
    if (missing.length === 0) return;
    void Promise.all(missing.map(async ({ entryId, packageId }) =>
      (await readCatalog({ limit: SERVER_LIMIT, offset: 0, search: searchOf(packageId) })).rows.filter((row) => row.id === entryId)))
      .then((found) => { if (mounted.current) setElsewhere(found.flat()); })
      .catch((err: unknown) => console.warn('[catalog] reading the result of a test failed; it is read again', err));
  };
  useQuietPoll({ active: pendingTests.length > 0 && !held, busy: reading, everyMs: POLL_INTERVAL_MS, read: readResults });

  // Detect completion: when a polled entry's lastTestedAt advances past
  // the value captured at trigger time, remove from pending + show a toast.
  useEffect(() => {
    if (pendingTests.length === 0) return;
    const known = [...(shown?.rows ?? []), ...elsewhere];
    const stillPending: PendingTest[] = [];
    const completed: { entry: CatalogEntry; result: string }[] = [];
    for (const pending of pendingTests) {
      const entry = known.find((it) =>
        it.id === pending.entryId && it.lastTestedAt && it.lastTestedResult &&
        (!pending.initialLastTestedAt || new Date(it.lastTestedAt).getTime() > new Date(pending.initialLastTestedAt).getTime()));
      if (entry?.lastTestedResult) completed.push({ entry, result: entry.lastTestedResult });
      else stillPending.push(pending);
    }
    if (completed.length > 0) {
      setPendingTests(stillPending);
      const summary = completed
        .map((c) => `${c.entry.friendlyName}: ${c.result}`)
        .join('; ');
      setNotice(t('admin.thirdPartyCatalog.notice.testComplete', { summary }));
    }
  }, [shown, elsewhere, pendingTests, t]);

  const testQueued = (entry: CatalogEntry) => {
    setTesting(null);
    setPendingTests((prev) => [
      ...prev.filter((p) => p.entryId !== entry.id),
      {
        entryId: entry.id,
        packageId: entry.packageId,
        startedAt: Date.now(),
        // As it is now: the list may have been read again while the window was open.
        initialLastTestedAt: (shown?.rows.find((item) => item.id === entry.id) ?? entry).lastTestedAt,
      },
    ]);
    setNotice(t('admin.thirdPartyCatalog.notice.testQueued', { name: entry.friendlyName }));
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
    setGone((prev) => new Set(prev).add(entry.id));
    readAgain();
  };

  const running = useMemo(() => new Set(pendingTests.map((pending) => pending.entryId)), [pendingTests]);
  const columns = useMemo(() => columnsOf(t, running), [t, running]);
  const arrangeRows = useCallback((rows: CatalogEntry[]) => rows.filter((row) => !gone.has(row.id)).map((row) => ({ row })), [gone]);
  const onRow = (act: (entry: CatalogEntry) => void) => async (targets: ActionTargets<CatalogQuery>) => {
    const entry = targets.mode === 'ids' ? shown?.rows.find((row) => row.id === targets.ids[0]) : undefined;
    if (!entry) return;
    keepFocus();
    act(entry);
  };
  const common = { appliesTo: () => true as const, surfaces: ['row' as const] };
  const actions: ObjectAction<CatalogEntry, CatalogQuery>[] = [
    {
      ...common, id: 'edit', label: t('admin.thirdPartyCatalog.actions.edit'), primary: true,
      accessibleName: (entry) => t('admin.thirdPartyCatalog.actions.editRow', { name: entry.friendlyName }),
      run: onRow((entry) => setEditor({ kind: 'edit', entry })),
    },
    {
      ...common, id: 'retest', label: t('admin.thirdPartyCatalog.actions.retest'),
      visibleFor: (entry) => entry.breezeTested,
      run: onRow(setTesting),
    },
    {
      ...common, id: 'delete', label: t('admin.thirdPartyCatalog.actions.delete'), confirm: 'destructive',
      run: onRow((entry) => {
        clearDeleteError();
        setDeleting(entry);
      }),
    },
  ];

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
          osvEcosystem: editor.entry.osvEcosystem,
        }
      : undefined;

  const pageIcon = <Package className="h-5 w-5" />;
  if (requiresPlatformAdmin) {
    return (
      <div className="space-y-6">
        <PageHeader icon={pageIcon} title={t('admin.thirdPartyCatalog.title')} />
        <div data-testid="catalog-requires-platform-admin" className="flex items-start gap-4 rounded-lg border border-primary/30 bg-primary/10 px-6 py-8">
          <Lock className="mt-0.5 h-6 w-6 shrink-0" aria-hidden="true" />
          <div>
            <div className="mb-1 font-semibold">{t('admin.thirdPartyCatalog.platformAdmin.title')}</div>
            <div className="text-sm">
              {t('admin.thirdPartyCatalog.platformAdmin.prefix')}{' '}
              ({/* role-aware text intentionally not surfaced — server-side identity is the source of truth */}
              {t('admin.thirdPartyCatalog.platformAdmin.role')}) {t('admin.thirdPartyCatalog.platformAdmin.suffix')}
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div ref={rootRef} className="space-y-6">
      <PageHeader
        icon={pageIcon}
        title={t('admin.thirdPartyCatalog.title')}
        description={(
          <>
            {t('admin.thirdPartyCatalog.description')}{' '}
            {t('admin.thirdPartyCatalog.totalEntries')}{' '}
            <span data-testid="catalog-total">
              {current ? current.total - current.rows.filter((row) => gone.has(row.id)).length : failed !== null && <MissingValue reason="unknown" />}
            </span>
          </>
        )}
        actions={(
          <>
            {/* A list that could not be read has its own Retry, which keeps the page. */}
            {failed !== 'error' && (
              <button
                type="button"
                data-testid="catalog-refresh"
                onClick={readAgain}
                disabled={held}
                className="inline-flex h-9 items-center gap-1.5 rounded-md border px-3 text-sm font-medium hover:bg-muted disabled:opacity-50"
              >
                <RefreshCw className="h-4 w-4" aria-hidden="true" /> {t('admin.thirdPartyCatalog.refresh')}
              </button>
            )}
            <button
              type="button"
              data-testid="catalog-add-button"
              onClick={() => {
                keepFocus();
                setEditor({ kind: 'add' });
              }}
              className="inline-flex h-9 items-center gap-1.5 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground hover:opacity-90"
            >
              <Plus className="h-4 w-4" aria-hidden="true" /> {t('admin.thirdPartyCatalog.addPackage')}
            </button>
          </>
        )}
      />
      <p data-testid="catalog-scope-note" className="max-w-3xl text-xs text-muted-foreground">
        {t('admin.thirdPartyCatalog.scopeNote')}
      </p>

      {notice && (
        <div
          data-testid="catalog-notice"
          role="status"
          className="flex items-center justify-between gap-2 rounded-md border border-primary/30 bg-primary/10 px-4 py-3 text-sm"
        >
          <span>{notice}</span>
          <button type="button" onClick={() => setNotice(undefined)} className="shrink-0 font-medium text-primary hover:underline">
            {t('admin.thirdPartyCatalog.dismiss')}
          </button>
        </div>
      )}

      <ObjectList<CatalogEntry, CatalogQuery>
        listId="third-party-catalog"
        label={t('admin.thirdPartyCatalog.title')}
        object={t('admin.thirdPartyCatalog.object')}
        columns={columns}
        defaultColumns={DEFAULT_COLUMNS}
        source={{ kind: 'server', toServerQuery, load, supports }}
        filterState={hash}
        refreshToken={refreshToken}
        getRowId={(entry) => entry.id}
        getRowLabel={(entry) => entry.friendlyName}
        rowSelection={false}
        actions={actions}
        arrangeRows={arrangeRows}
        states={{ empty: <EmptyState title={t('admin.thirdPartyCatalog.empty')} testId="catalog-empty" /> }}
        toolbar={(list) => (
          <FilterBar
            state={list}
            fields={fields}
            quickFilters={quickFilters}
            supports={supports}
            advanced={false}
            search={{ scope: t('admin.thirdPartyCatalog.searchPlaceholder'), maxLength: SEARCH_MAX, wait: false }}
            testId="catalog-filter"
            testIds={(part) => TEST_IDS[part]}
          />
        )}
        testId="catalog"
      />

      {deleting && (
        <ConfirmDialog
          open
          startOnCancel
          scrollBody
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

      {testing && (
        <ThirdPartyCatalogTestDialog entry={testing} onClose={() => setTesting(null)} onQueued={() => testQueued(testing)} />
      )}

      {editor.kind !== 'closed' && (
        <ThirdPartyCatalogEditor
          initial={editorInitial}
          onClose={() => setEditor({ kind: 'closed' })}
          onSaved={() => {
            setEditor({ kind: 'closed' });
            readAgain();
          }}
        />
      )}
    </div>
  );
}
