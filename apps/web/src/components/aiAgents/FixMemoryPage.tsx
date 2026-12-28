import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import '@/lib/i18n';
import { BookCheck } from 'lucide-react';
import { fetchWithAuth, useAuthStore } from '../../stores/auth';
import { showToast } from '../shared/Toast';
import { ActionError, runAction } from '@/lib/runAction';
import { parseHashGrammar, writeHashKeys } from '@/lib/hashParams';
import { readWholeList, type WholeListRead } from '@/lib/readWholeList';
import { replaceUrl } from '@/lib/replaceUrl';
import { useHashState } from '@/lib/useHashState';
import { orgAgnosticListHash, useListUrlState } from '@/lib/useListUrlState';
import { keepHashAcrossOrgSwitch } from '@/lib/orgSwitch';
import { usePermissions } from '@/lib/permissions';
import { useStableT } from '@/lib/i18n/useStableT';
import { formatNumber, formatPercent } from '@/lib/i18n/format';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { ConfirmDialog } from '../shared/ConfirmDialog';
import { EmptyState } from '../shared/EmptyState';
import { EntityLink } from '../shared/EntityLink';
import { OverflowTabs, overflowPanelId, overflowTabId } from '../shared/OverflowTabs';
import { PageHeader } from '../shared/PageHeader';
import ReadFailed from '../shared/ReadFailed';
import { SortableTh } from '../shared/SortableTh';
import { SearchBox } from '../shared/filter/SearchBox';
import { parseListHash, writeListHash } from '../shared/list/useListHashState';
import { NoMatchState } from '../shared/states/NoMatchState';
import { formatOsLabel } from '../devices/formatOsLabel';
import { OrgNameLink, useOrgName } from './OrgNameLink';

const TABS = ['fixes', 'steps'] as const;
const TAB_PREFIX = 'fix-memory-tab-';
const PAGE_SIZE = 50;
/** The route has no order to choose, so a sorted list is read whole: at most this many pages of 100. */
const SORT_PAGES_MAX = 20;
// Hash keys of the filters, with the values the route takes.
const FILTERS = {
  osType: ['windows', 'macos', 'linux'],
  status: ['active', 'demoted', 'retired'],
  scope: ['all_clients', 'this_client'],
} as const;

type FixStatus = 'active' | 'demoted' | 'retired';
type FixScope = 'all_clients' | 'this_client';

interface FixMemoryRow {
  id: string;
  scope: FixScope;
  orgId: string | null;
  fixKind: string;
  /** Sent only to a caller who may read scripts. */
  scriptId?: string | null;
  label: string;
  osType: string | null;
  attempts: number;
  verified: number;
  failed: number;
  recurred: number;
  successRate: number;
  status: FixStatus;
  stale: boolean;
  lastVerifiedAt: string | null;
  condition: string | null;
  signatureKeyPrefix: string;
}

interface ReviewedSteps {
  id: string;
  title: string;
  steps: string[];
  osType: string | null;
  reviewedAt: string;
}

type Tab = (typeof TABS)[number];
type SortKey = 'fix' | 'rate' | 'verified';
type Sort = { key: SortKey; dir: 'asc' | 'desc' };

/** What a first click on a column brings to the top: A, the fixes that fail most, the newest check. */
const FIRST_DIR: Record<SortKey, Sort['dir']> = { fix: 'asc', rate: 'asc', verified: 'desc' };

/** The `sort=rate.asc` of the address, when it names a column that sorts. */
function parseSort(hash: string): Sort | undefined {
  const { sort } = parseListHash(hash, { knownTabs: TABS });
  return sort && Object.hasOwn(FIRST_DIR, sort.key) ? { key: sort.key as SortKey, dir: sort.dir } : undefined;
}

const hashWithSort = (hash: string, sort: Sort | undefined) =>
  (sort || parseSort(hash)
    ? writeListHash(hash, { ...parseListHash(hash, { knownTabs: TABS }), sort: sort ?? null }, { knownTabs: TABS })
    : hash);

function sortFixes(rows: FixMemoryRow[], { key, dir }: Sort): FixMemoryRow[] {
  const sign = dir === 'asc' ? 1 : -1;
  return [...rows].sort((a, b) => {
    if (key === 'fix') return sign * a.label.localeCompare(b.label);
    // At the same rate, the one that was tried more often says more.
    if (key === 'rate') return sign * (a.successRate - b.successRate) || b.attempts - a.attempts;
    if (!a.lastVerifiedAt || !b.lastVerifiedAt) return Number(!a.lastVerifiedAt) - Number(!b.lastVerifiedAt);
    return sign * (Date.parse(a.lastVerifiedAt) - Date.parse(b.lastVerifiedAt));
  });
}
type RetireTarget = { kind: 'fix' | 'steps'; id: string };

/** `hash` with another tab in front; the filters behind it stay. The first tab needs no name. */
function hashForTab(hash: string, tab: Tab): string {
  const { tab: current } = parseHashGrammar(hash, TABS);
  const kept = writeHashKeys(hash, {}, TABS).replace(/^#/, '').split('&').slice(current ? 1 : 0).filter(Boolean);
  const next = [...(tab === 'fixes' ? [] : [tab]), ...kept].join('&');
  return next ? `#${next}` : '';
}

/** A select's value, or undefined for its "any" entry. */
const pick = <T extends string>(values: readonly T[], value: string): T | undefined => values.find((v) => v === value);

const selectClass = 'h-9 rounded-md border bg-background px-2 text-sm';
const thClass = 'px-3 py-3 font-medium';

type StatusKey = 'active' | 'demoted' | 'retired' | 'stale';

function statusTone(status: FixStatus, stale: boolean): { key: StatusKey; className: string } {
  if (status === 'retired') return { key: 'retired', className: 'bg-muted text-muted-foreground' };
  if (status === 'demoted') return { key: 'demoted', className: 'bg-warning/15 text-warning' };
  if (stale) return { key: 'stale', className: 'bg-warning/15 text-warning' };
  return { key: 'active', className: 'bg-success/15 text-success' };
}

/** The organization a fix is for, cut to the width of the column, with the whole name as title. */
function ScopeOrg({ orgId }: { orgId: string }) {
  return <div className="max-w-48 text-xs" title={useOrgName(orgId)}><OrgNameLink orgId={orgId} hideUnknown /></div>;
}

export default function FixMemoryPage() {
  const { t } = useTranslation('common');
  const stableT = useStableT(t);
  const canManagePartnerWide = useAuthStore((s) => s.user?.canManagePartnerWide) !== false;
  const { can, permissions } = usePermissions();
  // Each tab asks its own route. Until the permissions are read, both stand.
  const mayOpen: Record<Tab, boolean> = {
    fixes: permissions === undefined || can('ai_agents', 'read'),
    steps: permissions === undefined || can('devices', 'read'),
  };
  const [askedTab, setTab] = useHashState<Tab>('fixes', (hash) => (parseHashGrammar(hash, TABS).tab as Tab | null) ?? undefined);
  const tab: Tab = mayOpen[askedTab] ? askedTab : TABS.find((id) => mayOpen[id]) ?? askedTab;
  const selectTab = (next: Tab) => {
    replaceUrl(window.location.pathname + window.location.search + hashForTab(window.location.hash, next));
    setTab(next);
  };

  // Every loaded row is on the page, so there is no page number to start over for another organization.
  const view = useListUrlState({ tabs: TABS, filters: FILTERS, scope: null });
  useEffect(() => keepHashAcrossOrgSwitch(() => hashWithSort(
    orgAgnosticListHash(window.location.hash, { tabs: TABS, filters: FILTERS }),
    parseSort(window.location.hash),
  )), []);
  const [sort, setSort] = useHashState<Sort | undefined>(undefined, parseSort);
  const sorted = sort !== undefined;
  const changeSort = (next: Sort | undefined) => {
    replaceUrl(window.location.pathname + window.location.search + hashWithSort(window.location.hash, next));
    setSort(next);
  };
  const { ready } = view;
  const { osType, status, scope } = view.filters;
  const condition = view.search.trim();
  const filtered = Boolean(osType || status || scope || condition);

  const [rows, setRows] = useState<FixMemoryRow[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState(false);
  const [moreError, setMoreError] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  const loadSeq = useRef(0);
  /** Fixes retired since the read under way began: its answer can still have them as they were. */
  const retiredSince = useRef(new Set<string>());
  const asRetired = (r: FixMemoryRow): FixMemoryRow => (retiredSince.current.has(r.id) ? { ...r, status: 'retired' } : r);
  /** The filters that `rows` were read with, as their `buildQuery`. */
  const rowsOf = useRef<unknown>(null);
  /** How the read of the whole list ended, when `rows` came from one; only then can they be sorted. */
  const [whole, setWhole] = useState<WholeListRead<FixMemoryRow>['end'] | null>(null);

  /** The first direction, the other one, and then the order of the route again. */
  const sortBy = (key: SortKey) => {
    const first = FIRST_DIR[key];
    if (loadError && !whole) {
      // The rows are not in the order of the last press: read again rather than turn it around.
      changeSort({ key, dir: first });
      setReloadKey((k) => k + 1);
    } else if (sort?.key !== key) changeSort({ key, dir: first });
    else changeSort(sort.dir === first ? { key, dir: first === 'asc' ? 'desc' : 'asc' } : undefined);
  };

  const [steps, setSteps] = useState<ReviewedSteps[]>([]);
  const [stepsTruncated, setStepsTruncated] = useState(false);
  const [stepsLoading, setStepsLoading] = useState(false);
  const [stepsError, setStepsError] = useState(false);

  const [retireTarget, setRetireTarget] = useState<RetireTarget | null>(null);
  const [retiring, setRetiring] = useState(false);

  const buildQuery = useCallback((offset: number, limit = PAGE_SIZE) => {
    const params = new URLSearchParams();
    if (osType) params.set('osType', osType);
    if (status) params.set('status', status);
    if (scope) params.set('scope', scope);
    if (condition) params.set('condition', condition);
    params.set('limit', String(limit));
    params.set('offset', String(offset));
    return `/fix-memory?${params.toString()}`;
  }, [osType, status, scope, condition]);

  /** The rows on screen stay, unless they are those of other filters. */
  const failed = useCallback(() => {
    setLoadError(true);
    if (rowsOf.current === buildQuery) return;
    setRows([]);
    setTotal(0);
    setWhole(null);
  }, [buildQuery]);

  const fetchPage = useCallback(async (offset: number) => {
    const seq = ++loadSeq.current;
    retiredSince.current.clear();
    setLoading(true);
    setLoadError(false);
    setMoreError(false);
    try {
      const res = await fetchWithAuth(buildQuery(offset));
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as { data?: FixMemoryRow[]; total?: number };
      if (seq !== loadSeq.current) return; // a newer filter/page superseded this response
      const data = (body.data ?? []).map(asRetired);
      rowsOf.current = buildQuery;
      setRows((prev) => (offset === 0 ? data : [...prev, ...data]));
      setTotal(body.total ?? data.length);
      setWhole(null);
    } catch {
      if (seq !== loadSeq.current) return;
      // A failed next page leaves the loaded rows on screen.
      if (offset === 0) failed();
      else setMoreError(true);
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [buildQuery, failed]);

  const fetchWhole = useCallback(async () => {
    const seq = ++loadSeq.current;
    retiredSince.current.clear();
    setLoading(true);
    setLoadError(false);
    setMoreError(false);
    try {
      const read = await readWholeList<FixMemoryRow>(async (page, limit) => {
        const res = await fetchWithAuth(buildQuery((page - 1) * limit, limit));
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = (await res.json()) as { data?: FixMemoryRow[]; total?: number };
        return { data: body.data, pagination: { total: body.total } };
      }, { id: (r) => r.id, maxPages: SORT_PAGES_MAX, wanted: () => seq === loadSeq.current });
      if (!read) return;
      rowsOf.current = buildQuery;
      setRows(read.rows.map(asRetired));
      setTotal(read.total);
      setWhole(read.end);
    } catch {
      if (seq === loadSeq.current) failed();
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, [buildQuery, failed]);

  useEffect(() => {
    if (!ready || tab !== 'fixes') return undefined;
    void (sorted ? fetchWhole() : fetchPage(0));
    // Left, or for other rows: the read under way asks for no further page.
    return () => { loadSeq.current += 1; };
  }, [ready, tab, sorted, fetchWhole, fetchPage, reloadKey]);

  const shownRows = useMemo(() => (sort && whole ? sortFixes(rows, sort) : rows), [rows, sort, whole]);

  useEffect(() => {
    if (tab !== 'steps') return;
    let cancelled = false;
    setStepsLoading(true);
    setStepsError(false);
    (async () => {
      try {
        const res = await fetchWithAuth('/fix-memory/instructions');
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = (await res.json()) as { data?: ReviewedSteps[]; truncated?: boolean };
        if (cancelled) return;
        setSteps(body.data ?? []);
        setStepsTruncated(body.truncated === true);
      } catch {
        if (!cancelled) setStepsError(true);
      } finally {
        if (!cancelled) setStepsLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [tab, reloadKey]);

  const confirmRetire = async () => {
    if (!retireTarget) return;
    const target = retireTarget;
    const isFix = target.kind === 'fix';
    setRetiring(true);
    try {
      await runAction({
        request: () => fetchWithAuth(
          isFix ? `/fix-memory/${target.id}/retire` : `/fix-memory/instructions/${target.id}/retire`,
          { method: 'POST' },
        ),
        errorFallback: stableT(isFix ? 'fixMemoryPage.retire.failed' : 'fixMemoryPage.steps.failed'),
        successMessage: stableT(isFix ? 'fixMemoryPage.retire.success' : 'fixMemoryPage.steps.success'),
      });
      if (isFix) {
        retiredSince.current.add(target.id);
        setRows((prev) => prev.map((r) => (r.id === target.id ? { ...r, status: 'retired' } : r)));
      } else {
        setSteps((prev) => prev.filter((s) => s.id !== target.id));
      }
      setRetireTarget(null);
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return; // let auth redirect handle it
      if (!(err instanceof ActionError)) {
        showToast({ type: 'error', message: stableT(isFix ? 'fixMemoryPage.retire.failed' : 'fixMemoryPage.steps.failed') });
      }
      setRetireTarget(null);
    } finally {
      setRetiring(false);
    }
  };

  const scopeLabel = (s: FixScope) => (s === 'all_clients' ? t('fixMemoryPage.scope.everyClient') : t('fixMemoryPage.scope.oneClient'));
  const statusLabel = (key: StatusKey) => {
    switch (key) {
      case 'retired': return t('fixMemoryPage.status.retired');
      case 'demoted': return t('fixMemoryPage.status.demoted');
      case 'stale': return t('fixMemoryPage.status.stale');
      default: return t('fixMemoryPage.status.active');
    }
  };
  const canRetire = (r: FixMemoryRow) => can('ai_agents', 'write') && r.status !== 'retired' && (r.scope === 'this_client' || canManagePartnerWide);
  const canRetireSteps = can('scripts', 'write') && canManagePartnerWide;
  const fmtDate = (v: string | null) => (v ? formatDateTime(v) : t('fixMemoryPage.never'));

  const tabs = [
    { id: 'fixes' as const, label: t('fixMemoryPage.tabs.fixes'), icon: null },
    { id: 'steps' as const, label: t('fixMemoryPage.tabs.steps'), icon: null },
  ].filter(({ id }) => mayOpen[id] || id === tab);

  const retryButton = (testId: string) => (
    <button type="button" data-testid={testId} onClick={() => setReloadKey((k) => k + 1)} className="h-9 rounded-md border px-3 text-sm hover:bg-muted">
      {t('fixMemoryPage.retry')}
    </button>
  );

  const sortableTh = (key: SortKey, label: string) => (
    <SortableTh
      label={label}
      sortKey={key}
      // Also while the fixes are read, so that a second press shows what it does. Not after that failed.
      activeSort={whole || !loadError ? sort?.key : null}
      direction={sort?.dir ?? 'asc'}
      onSort={sortBy}
      testId={`fix-memory-sort-${key}`}
      namespace="common"
    />
  );

  return (
    <div className="space-y-4" data-testid="fix-memory-page">
      <PageHeader icon={<BookCheck className="h-5 w-5" />} title={t('fixMemoryPage.title')} description={t('fixMemoryPage.subtitle')} />

      <OverflowTabs
        tabs={tabs}
        activeTab={tab}
        onTabChange={(id) => selectTab(id as Tab)}
        ariaLabel={t('fixMemoryPage.title')}
        testIdPrefix={TAB_PREFIX}
      />

      {tab === 'fixes' && (
        <div role="tabpanel" id={overflowPanelId('fixes', TAB_PREFIX)} aria-labelledby={overflowTabId('fixes', TAB_PREFIX)} className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <select aria-label={t('fixMemoryPage.filters.os')} data-testid="fix-memory-filter-os" className={selectClass} value={osType ?? ''} onChange={(e) => view.setFilter('osType', pick(FILTERS.osType, e.target.value))}>
              <option value="">{t('fixMemoryPage.filters.anyOs')}</option>
              <option value="windows">Windows</option>
              <option value="macos">macOS</option>
              <option value="linux">Linux</option>
            </select>
            <select aria-label={t('fixMemoryPage.filters.status')} data-testid="fix-memory-filter-status" className={selectClass} value={status ?? ''} onChange={(e) => view.setFilter('status', pick(FILTERS.status, e.target.value))}>
              <option value="">{t('fixMemoryPage.filters.anyStatus')}</option>
              <option value="active">{t('fixMemoryPage.status.active')}</option>
              <option value="demoted">{t('fixMemoryPage.status.demoted')}</option>
              <option value="retired">{t('fixMemoryPage.status.retired')}</option>
            </select>
            <select aria-label={t('fixMemoryPage.filters.scope')} data-testid="fix-memory-filter-scope" className={selectClass} value={scope ?? ''} onChange={(e) => view.setFilter('scope', pick(FILTERS.scope, e.target.value))}>
              <option value="">{t('fixMemoryPage.filters.anyScope')}</option>
              <option value="all_clients">{t('fixMemoryPage.scope.everyClient')}</option>
              <option value="this_client">{t('fixMemoryPage.scope.oneClient')}</option>
            </select>
            <div className="flex h-9 min-w-[14rem] items-center rounded-md border bg-background px-3">
              <SearchBox value={view.search} onChange={view.setSearch} scope={t('fixMemoryPage.filters.condition')} testId="fix-memory-filter-condition" />
            </div>
          </div>

          {sorted && !loadError && (loading ? (
            <p role="status" className="text-sm text-muted-foreground" data-testid="fix-memory-sort-reading">{t('fixMemoryPage.sort.reading')}</p>
          ) : whole === 'limit' ? (
            <p role="status" className="text-sm text-muted-foreground" data-testid="fix-memory-sort-partial">
              {t('fixMemoryPage.sort.partial', { shown: formatNumber(rows.length), total: formatNumber(total) })}
            </p>
          ) : whole === 'changed' && (
            <ReadFailed
              variant="warning"
              message={t('fixMemoryPage.sort.changed')}
              onRetry={fetchWhole}
              testId="fix-memory-sort-changed"
              retryTestId="fix-memory-sort-changed-retry"
            />
          ))}

          {loadError && (
            <div className="flex items-center gap-3 rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm" data-testid="fix-memory-error" role="alert">
              <span>{sorted && !whole && rows.length > 0 ? t('fixMemoryPage.sort.failed') : t('fixMemoryPage.errors.loadFailed')}</span>
              {retryButton('fix-memory-retry')}
              {sorted && (
                <button type="button" data-testid="fix-memory-sort-off" onClick={() => changeSort(undefined)} className="h-9 rounded-md border px-3 text-sm hover:bg-muted">
                  {t('fixMemoryPage.sort.off')}
                </button>
              )}
            </div>
          )}

          {loadError && rows.length === 0 ? null : rows.length === 0 && !loading && filtered ? (
            <NoMatchState size="sm" object={t('stateParts.objects.fixes')} onClearFilters={view.clear} testId="fix-memory-no-match" />
          ) : rows.length === 0 && !loading ? (
            <EmptyState size="sm" headingLevel={2} testId="fix-memory-empty" icon={<BookCheck className="h-5 w-5" />} title={t('fixMemoryPage.empty')} />
          ) : (
            <div className="overflow-x-auto rounded-lg border bg-card">
              <table data-testid="fix-memory-table" className="w-full text-sm">
                <thead className="border-b bg-muted/40">
                  <tr className="text-left text-xs text-muted-foreground">
                    {sortableTh('fix', t('fixMemoryPage.columns.fix'))}
                    <th className={thClass}>{t('fixMemoryPage.columns.record')}</th>
                    {sortableTh('rate', t('fixMemoryPage.columns.rate'))}
                    <th className={thClass}>{t('fixMemoryPage.columns.scope')}</th>
                    <th className={thClass}>{t('fixMemoryPage.columns.os')}</th>
                    <th className={thClass}>{t('fixMemoryPage.columns.condition')}</th>
                    {sortableTh('verified', t('fixMemoryPage.columns.lastVerified'))}
                    <th className={thClass}>{t('fixMemoryPage.columns.status')}</th>
                    <th className={thClass}><span className="sr-only">{t('fixMemoryPage.columns.actions')}</span></th>
                  </tr>
                </thead>
                <tbody className="divide-y">
                  {shownRows.map((r) => {
                    const tone = statusTone(r.status, r.stale);
                    return (
                      <tr key={r.id} data-testid={`fix-memory-row-${r.id}`}>
                        <td className="px-3 py-2 font-medium">{r.scriptId ? <EntityLink kind="script" id={r.scriptId} name={r.label} /> : r.label}</td>
                        <td className="px-3 py-2 tabular-nums">{`${r.verified}/${r.attempts}`}</td>
                        <td className="px-3 py-2 tabular-nums">{formatPercent(r.successRate, { maximumFractionDigits: 0 })}</td>
                        <td className="px-3 py-2">
                          {scopeLabel(r.scope)}
                          {r.scope === 'this_client' && r.orgId && <ScopeOrg orgId={r.orgId} />}
                        </td>
                        <td className="px-3 py-2">{r.osType ? formatOsLabel(r.osType, null) : '—'}</td>
                        <td className="px-3 py-2 font-mono text-xs">{r.condition ?? t('fixMemoryPage.signature', { prefix: r.signatureKeyPrefix })}</td>
                        <td className="px-3 py-2">{fmtDate(r.lastVerifiedAt)}</td>
                        <td className="px-3 py-2">
                          <span data-testid={`fix-memory-status-${r.id}`} data-status={tone.key} className={`inline-flex rounded-full px-2 py-0.5 text-xs font-medium ${tone.className}`}>{statusLabel(tone.key)}</span>
                        </td>
                        <td className="px-3 py-2 text-right">
                          {canRetire(r) && (
                            <button type="button" data-testid={`fix-memory-retire-${r.id}`} onClick={() => setRetireTarget({ kind: 'fix', id: r.id })} className="rounded-md border px-2 py-1 text-xs hover:bg-muted">
                              {t('fixMemoryPage.retire.action')}
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {!loadError && moreError && (
            <ReadFailed
              variant="warning"
              message={t('fixMemoryPage.errors.loadMoreFailed')}
              onRetry={() => fetchPage(rows.length)}
              testId="fix-memory-more-error"
              retryTestId="fix-memory-more-retry"
            />
          )}
          {!sorted && !loadError && !moreError && rows.length < total && (
            <button type="button" data-testid="fix-memory-load-more" disabled={loading} onClick={() => void fetchPage(rows.length)} className="h-9 rounded-md border px-3 text-sm hover:bg-muted disabled:opacity-50">
              {t('fixMemoryPage.loadMore')}
            </button>
          )}
        </div>
      )}

      {tab === 'steps' && (
        <div role="tabpanel" id={overflowPanelId('steps', TAB_PREFIX)} aria-labelledby={overflowTabId('steps', TAB_PREFIX)} className="space-y-3">
          {stepsError ? (
            <div className="flex items-center gap-3 rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm" data-testid="fix-steps-error" role="alert">
              <span>{t('fixMemoryPage.errors.loadFailed')}</span>
              {retryButton('fix-steps-retry')}
            </div>
          ) : steps.length === 0 && !stepsLoading ? (
            <EmptyState size="sm" headingLevel={2} testId="fix-steps-empty" icon={<BookCheck className="h-5 w-5" />} title={t('fixMemoryPage.steps.empty')} />
          ) : (
            <>
            {stepsTruncated && (
              <p className="text-sm text-muted-foreground" data-testid="fix-steps-truncated">
                {t('fixMemoryPage.steps.newestOnly', { count: steps.length })}
              </p>
            )}
            <ul className="space-y-2">
              {steps.map((s) => (
                <li key={s.id} data-testid={`fix-steps-row-${s.id}`} className="rounded-lg border bg-card p-3">
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <p className="font-medium">{s.title}</p>
                      <p className="text-xs text-muted-foreground">
                        {[s.osType && formatOsLabel(s.osType, null), fmtDate(s.reviewedAt)].filter(Boolean).join(' · ')}
                      </p>
                    </div>
                    {canRetireSteps && (
                      <button type="button" data-testid={`fix-steps-retire-${s.id}`} onClick={() => setRetireTarget({ kind: 'steps', id: s.id })} className="rounded-md border px-2 py-1 text-xs hover:bg-muted">
                        {t('fixMemoryPage.retire.action')}
                      </button>
                    )}
                  </div>
                  <ol className="mt-2 list-decimal space-y-1 pl-5 text-sm">
                    {s.steps.map((step, i) => <li key={i}>{step}</li>)}
                  </ol>
                </li>
              ))}
            </ul>
            </>
          )}
        </div>
      )}

      <ConfirmDialog
        open={retireTarget !== null}
        onClose={() => setRetireTarget(null)}
        onConfirm={() => void confirmRetire()}
        title={retireTarget?.kind === 'steps' ? t('fixMemoryPage.steps.confirmTitle') : t('fixMemoryPage.retire.confirmTitle')}
        message={retireTarget?.kind === 'steps' ? t('fixMemoryPage.steps.confirmBody') : t('fixMemoryPage.retire.confirmBody')}
        confirmLabel={retireTarget?.kind === 'steps' ? t('fixMemoryPage.steps.retire') : t('fixMemoryPage.retire.confirm')}
        confirmTestId="fix-memory-retire-confirm"
        isLoading={retiring}
      />
    </div>
  );
}
