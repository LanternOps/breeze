import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Download, FileText, Package, Printer, Search } from 'lucide-react';
import type { PrinterFleetResponse, PrinterUsageResponse } from '@breeze/shared';
import { fetchWithAuth } from '../../../stores/auth';
import { useOrgScope } from '@/hooks/useOrgScope';
import { useHashState } from '@/lib/useHashState';
import { nextTableSort } from '@/lib/tableSort';
import { useSiteFromHash, type SiteFromHashOptions } from '@/hooks/useSiteFromHash';
import SiteScopeChip from '../../shared/SiteScopeChip';
import { useStableT } from '@/lib/i18n/useStableT';
import { replaceUrl } from '@/lib/replaceUrl';
import { downloadBlob } from '@/lib/downloadBlob';
import { showToast } from '../../shared/Toast';
import { EmptyState } from '../../shared/EmptyState';
import { OverflowTabs, overflowPanelId, overflowTabId } from '../../shared/OverflowTabs';
import { PageHeader } from '../../shared/PageHeader';
import { OrgLoadFailedState } from '../../shared/OrgLoadFailedState';
import { PrinterSummaryCards, CARD_FILTER_OPTIONS } from './PrinterSummaryCards';
import { PrinterSuppliesTable } from './PrinterSuppliesTable';
import { PrinterUsageTable } from './PrinterUsageTable';
import { DEFAULT_PRINTER_FILTERS, filterPrinters, filterUsage, sortPrinters, type PrinterFilters, type PrinterSortKey, type PrinterStateFilter } from './printerFilters';
import { parsePrintersHash, parsePrintersSite, printersWithoutSite, writePrintersHash, USAGE_PERIODS, type PrintersHashState, type PrintersTab, type UsagePeriod } from './printersHash';
import { resolveUsageRange } from './usagePeriods';
import { suppliesCsv, usageCsv } from './printersCsv';

const DEFAULT_HASH_STATE: PrintersHashState = {
  tab: 'supplies',
  filters: DEFAULT_PRINTER_FILTERS,
  period: 'last30',
  sort: null,
  from: null,
  to: null,
};

const TAB_PREFIX = 'printers-tab-';

const PERIOD_KEYS: Record<UsagePeriod, string> = {
  last30: 'printers.usage.period.last30',
  thisMonth: 'printers.usage.period.thisMonth',
  lastMonth: 'printers.usage.period.lastMonth',
  last90: 'printers.usage.period.last90',
  custom: 'printers.usage.period.custom',
};

// The site key in `#supplies&site=<id>`, resolved before any read (#14522). The
// API takes `siteId` and checks the caller's allowed sites.
const SITE_FROM_HASH: SiteFromHashOptions = {
  parse: parsePrintersSite,
  withoutSite: printersWithoutSite,
  keepAcrossOrgSwitch: (hash) => hash,
};

const CONTROL = 'rounded-md border border-border bg-background px-2 py-1.5 text-sm';
const BUTTON = 'inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-50';

type Load<T> = { status: 'idle' | 'loading' } | { status: 'error'; forbidden: boolean; tooLarge?: boolean } | { status: 'ready'; data: T };

const today = () => new Date().toISOString().slice(0, 10);

/** `printers-supplies-2026-12-03.csv` becomes `printers-supplies-2026-12-03-truncated.csv` when the rows were cut. */
const csvName = (base: string, truncated: boolean) => `${base}${truncated ? '-truncated' : ''}.csv`;

const tabPanel = (tab: PrintersTab) => ({ role: 'tabpanel', id: overflowPanelId(tab, TAB_PREFIX), 'aria-labelledby': overflowTabId(tab, TAB_PREFIX) });

/**
 * Printer supplies and page counts across the fleet (#13018). The rows link to
 * each printer's network device page and carry the row menu of a network asset.
 * Works with one organization or with all of them selected.
 */
export default function PrintersPage() {
  const { t } = useTranslation('monitoring');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const scope = useOrgScope();
  const [hashState, setHashState] = useHashState<PrintersHashState>(DEFAULT_HASH_STATE, parsePrintersHash);
  const { tab, filters, period, sort } = hashState;
  // Only `none` and `resolved` let the page read; the site is sent to both requests.
  const siteFromHash = useSiteFromHash(SITE_FROM_HASH);
  const readsAllowed = siteFromHash.canRead;
  const scopedSiteId = siteFromHash.siteId;
  const siteInHash = siteFromHash.scope.status !== 'reading' && siteFromHash.scope.status !== 'none';

  const [fleet, setFleet] = useState<Load<PrinterFleetResponse>>({ status: 'idle' });
  const [usage, setUsage] = useState<Load<PrinterUsageResponse>>({ status: 'idle' });
  // Out-of-order guards: an org switch or a period change can overlap a slower
  // earlier request, which must never replace the newer answer.
  const fleetSeq = useRef(0);
  const usageSeq = useRef(0);

  const update = useCallback((patch: Partial<PrintersHashState>) => {
    const nextHash = writePrintersHash(window.location.hash, patch);
    setHashState(parsePrintersHash(nextHash));
    replaceUrl(`${window.location.pathname}${window.location.search}${nextHash}`);
  }, [setHashState]);

  const onSort = (key: PrinterSortKey) => update({ sort: nextTableSort(sort, key) });
  const setFilters = useCallback((next: Partial<PrinterFilters>) => {
    const merged = { ...filters, ...next };
    if (merged.siteId !== filters.siteId) {
      // A site is the page's scope: it goes in as a new entry (Back restores it) and is resolved before reading.
      window.location.hash = writePrintersHash(window.location.hash, { filters: merged });
      return;
    }
    update({ filters: merged });
  }, [filters, update]);

  const scopeKey = scope.ready ? `${scope.scope}:${scope.orgId ?? ''}` : null;

  // `keepRows`: a change to one of the rows, in the same scope. They stay until
  // the answer, and stay when it fails.
  const loadFleet = useCallback(async (siteId?: string, keepRows = false) => {
    const seq = ++fleetSeq.current;
    // Drop the previous rows: after an org switch they belong to another scope.
    if (!keepRows) setFleet({ status: 'loading' });
    try {
      const res = await fetchWithAuth(siteId ? `/monitoring/printers?${new URLSearchParams({ siteId }).toString()}` : '/monitoring/printers');
      if (seq !== fleetSeq.current) return;
      if (res.status === 403) {
        setFleet({ status: 'error', forbidden: true });
        return;
      }
      if (!res.ok) throw new Error(String(res.status));
      const data = (await res.json()) as PrinterFleetResponse;
      if (seq !== fleetSeq.current) return;
      setFleet({ status: 'ready', data });
    } catch {
      if (seq !== fleetSeq.current) return;
      if (keepRows) showToast({ type: 'error', message: stableT('common:recordPage.refreshFailed') });
      setFleet((prev) => (keepRows && prev.status === 'ready' ? prev : { status: 'error', forbidden: false }));
    }
  }, [stableT]);
  // Reads the printers of the scope on screen when a row's change ends, not of the one it started in.
  const reloadFleet = useRef<() => unknown>(() => undefined);
  reloadFleet.current = () => (scopeKey !== null && readsAllowed ? loadFleet(scopedSiteId, true) : undefined);

  useEffect(() => {
    // Invalidate anything in flight for the previous scope, including while the scope is unresolved.
    fleetSeq.current += 1;
    usageSeq.current += 1;
    setUsage({ status: 'idle' });
    if (scopeKey === null || !readsAllowed) {
      // An unreadable or unresolved site shows no rows from an earlier view.
      setFleet({ status: 'idle' });
      return;
    }
    void loadFleet(scopedSiteId);
  }, [scopeKey, readsAllowed, scopedSiteId, loadFleet]);

  const range = useMemo(
    () => resolveUsageRange(period, { from: hashState.from, to: hashState.to }, new Date()),
    [period, hashState.from, hashState.to],
  );

  const loadUsage = useCallback(async (from: string, to: string, siteId?: string) => {
    const seq = ++usageSeq.current;
    setUsage({ status: 'loading' });
    try {
      const params = new URLSearchParams({ from, to });
      if (siteId) params.set('siteId', siteId);
      const res = await fetchWithAuth(`/monitoring/printers/usage?${params.toString()}`);
      if (seq !== usageSeq.current) return;
      if (res.status === 403) {
        setUsage({ status: 'error', forbidden: true });
        return;
      }
      // The API refuses a period that is too long, by itself or for the printers in scope. The same question gets the same answer.
      if (res.status === 400) {
        setUsage({ status: 'error', forbidden: false, tooLarge: true });
        return;
      }
      if (!res.ok) throw new Error(String(res.status));
      const data = (await res.json()) as PrinterUsageResponse;
      if (seq !== usageSeq.current) return;
      setUsage({ status: 'ready', data });
    } catch {
      if (seq === usageSeq.current) setUsage({ status: 'error', forbidden: false });
    }
  }, []);

  const rangeFrom = range?.from ?? null;
  const rangeTo = range?.to ?? null;
  useEffect(() => {
    if (scopeKey === null || !readsAllowed || tab !== 'usage' || rangeFrom === null || rangeTo === null) return;
    void loadUsage(rangeFrom, rangeTo, scopedSiteId);
  }, [scopeKey, readsAllowed, scopedSiteId, tab, rangeFrom, rangeTo, loadUsage]);

  const fleetData = fleet.status === 'ready' ? fleet.data : null;
  const estimatesMissing = fleetData?.supplyHistoryTruncated === true;
  const sites = useMemo(() => {
    const byId = new Map<string, string>();
    for (const p of fleetData?.printers ?? []) byId.set(p.siteId, p.siteName ?? p.siteId);
    return [...byId].sort((a, b) => a[1].localeCompare(b[1]));
  }, [fleetData]);
  const visibleRows = useMemo(
    () => (fleetData ? sortPrinters(filterPrinters(fleetData.printers, filters), sort) : []),
    [fleetData, filters, sort],
  );
  const filtersActive = filters.state !== 'all' || filters.siteId !== null || filters.query !== '';
  const showOrg = scope.ready && scope.scope === 'all';
  // With no resolvable range the page asks the user to pick one, so earlier data must not be exportable.
  const usageData = usage.status === 'ready' && range !== null ? usage.data : null;
  const usageOrgs = useMemo(
    () => (usageData && fleetData ? filterUsage(usageData.orgs, fleetData.printers, filters).filter((org) => org.printers.length > 0) : []),
    [usageData, fleetData, filters],
  );
  // The cards and the state filter count printers; the report lists only those that were read in the period.
  const withoutReadings = useMemo(() => {
    if (!usageData || usageData.truncated) return 0;
    const read = new Set(usageData.orgs.flatMap((org) => org.printers.map((p) => p.assetId)));
    return visibleRows.filter((row) => !read.has(row.assetId)).length;
  }, [usageData, visibleRows]);
  const siteIds = useMemo(() => new Map((fleetData?.printers ?? []).map((p) => [p.assetId, p.siteId])), [fleetData]);
  // What is still open to narrow, so a notice never asks for a choice that is made already.
  const narrow = siteInHash ? null : showOrg ? t('printers.narrow.orgOrSite') : t('printers.narrow.site');
  const withNarrow = (notice: string) => [notice, narrow].filter(Boolean).join(' ');

  // The file holds only the rows the API returned. A name suffix and a toast say so without touching the CSV body, which parsers read.
  const warnTruncatedExport = (count: number) => {
    showToast({ type: 'warning', message: t('printers.export.truncated', { count }) });
  };

  const exportCsv = () => {
    if (tab === 'supplies') {
      if (!fleetData) return;
      const csv = suppliesCsv(visibleRows, {
        organization: t('printers.csv.organization'),
        site: t('printers.csv.site'),
        printer: t('printers.csv.printer'),
        model: t('printers.csv.model'),
        serial: t('printers.csv.serial'),
        state: t('printers.csv.state'),
        lowestSupply: t('printers.csv.lowestSupply'),
        lowestPercent: t('printers.csv.lowestPercent'),
        runsOutDays: t('printers.csv.runsOutDays'),
        pages30d: t('printers.csv.pages30d'),
        pages30dPartial: t('printers.csv.partial'),
        lifeCount: t('printers.csv.lifeCount'),
        lastReading: t('printers.csv.lastReading'),
      });
      const cut = fleetData.truncated === true;
      downloadBlob(new Blob([csv], { type: 'text/csv;charset=utf-8' }), csvName(`printers-supplies-${today()}`, cut));
      if (cut) warnTruncatedExport(visibleRows.length);
      if (estimatesMissing) showToast({ type: 'warning', message: t('printers.export.noEstimates') });
      return;
    }
    if (!usageData) return;
    const csv = usageCsv(usageOrgs, {
      organization: t('printers.csv.organization'),
      site: t('printers.csv.site'),
      printer: t('printers.csv.printer'),
      serial: t('printers.csv.serial'),
      startCount: t('printers.csv.startCount'),
      endCount: t('printers.csv.endCount'),
      pages: t('printers.csv.pages'),
      pagesPerDay: t('printers.csv.pagesPerDay'),
      daysCovered: t('printers.csv.daysCovered'),
      partial: t('printers.csv.partial'),
      replaced: t('printers.csv.replaced'),
      notes: t('printers.csv.notes'),
    });
    const cut = usageData.truncated === true;
    downloadBlob(
      new Blob([csv], { type: 'text/csv;charset=utf-8' }),
      csvName(`printers-usage-${usageData.range.from}-to-${usageData.range.to}`, cut),
    );
    if (cut) warnTruncatedExport(usageOrgs.reduce((sum, org) => sum + org.printers.length, 0));
  };
  const canExport = tab === 'supplies' ? visibleRows.length > 0 : usageOrgs.length > 0;

  const header = (
    <PageHeader
      icon={<Printer className="h-5 w-5" />}
      title={t('printers.title')}
      description={t('printers.subtitle')}
      actions={fleetData && fleetData.printers.length > 0 && (
        <button
          type="button"
          onClick={exportCsv}
          disabled={!canExport}
          className={BUTTON}
          data-testid="printers-export-csv"
        >
          <Download className="h-4 w-4" />
          {t('printers.actions.exportCsv')}
        </button>
      )}
    />
  );

  const noPrinters = (
    <EmptyState
      icon={<Printer className="h-7 w-7 text-muted-foreground" />}
      title={t('printers.empty.noPrinters')}
      description={t('printers.empty.noPrintersHint')}
      action={(
        <a href="/discovery" className="inline-flex items-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground transition hover:opacity-90">
          {t('common:nav.networkDiscovery')}
        </a>
      )}
      testId="printers-empty"
    />
  );

  const clearFiltersButton = (
    <button type="button" onClick={() => setFilters(DEFAULT_PRINTER_FILTERS)} className={BUTTON}>
      {t('printers.filters.clear')}
    </button>
  );

  const tabs = (
    <OverflowTabs
      tabs={[
        { id: 'supplies', label: t('printers.tabs.supplies'), icon: <Package className="h-4 w-4" /> },
        { id: 'usage', label: t('printers.tabs.usage'), icon: <FileText className="h-4 w-4" /> },
      ]}
      activeTab={tab}
      onTabChange={(id) => update({ tab: id as PrintersTab })}
      testIdPrefix={TAB_PREFIX}
      ariaLabel={t('printers.title')}
      mobileMode="scroll"
    />
  );

  // One set of filters for both tabs, as the cards above them.
  const toolbar = (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex flex-wrap items-center gap-2">
        {!siteInHash && (
          <select
            value={filters.siteId ?? ''}
            onChange={(e) => setFilters({ siteId: e.target.value || null })}
            className={CONTROL}
            aria-label={t('printers.filters.site')}
            data-testid="printers-filter-site"
          >
            <option value="">{t('printers.filters.allSites')}</option>
            {sites.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select>
        )}
        <select
          value={filters.state}
          onChange={(e) => setFilters({ state: e.target.value as PrinterStateFilter })}
          className={CONTROL}
          aria-label={t('printers.filters.state')}
          data-testid="printers-filter-state"
        >
          <option value="all">{t('printers.filters.allStates')}</option>
          {CARD_FILTER_OPTIONS.map((o) => (
            <option key={o.filter} value={o.filter} disabled={estimatesMissing && o.filter === 'runs_out_soon'}>{t(/* i18n-dynamic */ o.labelKey)}</option>
          ))}
        </select>
        <div className="relative">
          <Search className="pointer-events-none absolute left-2 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
          <input
            type="search"
            value={filters.query}
            onChange={(e) => setFilters({ query: e.target.value })}
            placeholder={t('printers.filters.search')}
            aria-label={t('printers.filters.search')}
            className={`${CONTROL} w-56 pl-8`}
            data-testid="printers-search"
          />
        </div>
        {filtersActive && clearFiltersButton}
      </div>
      {tab === 'usage' && (
        <div className="flex flex-wrap items-center gap-2">
          <select
            value={period}
            onChange={(e) => update({ period: e.target.value as UsagePeriod })}
            className={CONTROL}
            aria-label={t('printers.usage.period.label')}
            data-testid="printers-usage-period"
          >
            {USAGE_PERIODS.map((p) => (
              <option key={p} value={p}>{t(/* i18n-dynamic */ PERIOD_KEYS[p])}</option>
            ))}
          </select>
          <span className="text-xs text-muted-foreground" data-testid="printers-usage-utc-hint">{t('printers.usage.utcHint')}</span>
          {period === 'custom' && (
            <>
              <input
                type="date"
                value={hashState.from ?? ''}
                max={hashState.to ?? undefined}
                onChange={(e) => update({ from: e.target.value || null })}
                className={CONTROL}
                aria-label={t('printers.usage.from')}
                data-testid="printers-usage-from"
              />
              <input
                type="date"
                value={hashState.to ?? ''}
                min={hashState.from ?? undefined}
                onChange={(e) => update({ to: e.target.value || null })}
                className={CONTROL}
                aria-label={t('printers.usage.to')}
                data-testid="printers-usage-to"
              />
            </>
          )}
        </div>
      )}
    </div>
  );

  // Each table keeps one slot from its loading frame to its loaded rows, so it
  // is updated in place rather than remounted when the data arrives.
  const renderSupplies = () => {
    if (!fleetData) return <PrinterSuppliesTable rows={[]} showOrg={showOrg} loading sort={sort} onSort={onSort} />;
    if (visibleRows.length === 0) {
      const title = estimatesMissing && filters.state === 'runs_out_soon' ? t('printers.empty.runsOutUnknown') : t('printers.empty.noMatch');
      return <EmptyState size="sm" title={title} action={clearFiltersButton} testId="printers-no-match" />;
    }
    return <PrinterSuppliesTable rows={visibleRows} showOrg={showOrg} estimatesMissing={estimatesMissing} onChanged={() => reloadFleet.current()} sort={sort} onSort={onSort} />;
  };

  const renderUsageContent = () => {
    if (range === null) {
      return <p className="text-sm text-muted-foreground" data-testid="printers-usage-pick-range">{t('printers.usage.pickRange')}</p>;
    }
    if (usage.status === 'error' && usage.tooLarge) {
      return (
        <div className="rounded-md border border-warning/40 bg-warning/10 px-4 py-3 text-sm" data-testid="printers-usage-error" role="alert">
          {t('printers.usage.tooLarge')}
        </div>
      );
    }
    if (usage.status === 'error') {
      return (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 p-4 text-sm" data-testid="printers-usage-error" role="alert">
          <p>{usage.forbidden ? t('printers.errors.forbidden') : t('printers.usage.error')}</p>
          {!usage.forbidden && (
            <button type="button" onClick={() => void loadUsage(range.from, range.to, scopedSiteId)} className={`mt-2 ${BUTTON}`}>
              {t('printers.actions.retry')}
            </button>
          )}
        </div>
      );
    }
    if (!usageData || !fleetData) return <PrinterUsageTable orgs={[]} days={0} loading />;
    if (usageData.orgs.every((org) => org.printers.length === 0)) return <EmptyState size="sm" title={t('printers.usage.empty')} testId="printers-usage-empty" />;
    if (usageOrgs.length === 0) return <EmptyState size="sm" title={t('printers.empty.noMatch')} action={clearFiltersButton} testId="printers-usage-no-match" />;
    return <PrinterUsageTable orgs={usageOrgs} siteIds={siteIds} days={usageData.range.days} />;
  };

  const fleetFailed = scope.status !== 'error' && fleet.status === 'error';
  const noPrintersYet = scope.status === 'empty' || (fleetData !== null && fleetData.printers.length === 0);
  const showMain = readsAllowed && scope.status !== 'error' && !fleetFailed && !noPrintersYet;

  return (
    <div className="space-y-4" data-testid="printers-page">
      {header}
      <SiteScopeChip scope={siteFromHash.scope} onRemove={siteFromHash.remove} onRetry={siteFromHash.retry} />
      {readsAllowed && scope.status === 'error' && <OrgLoadFailedState error={scope.error} />}
      {readsAllowed && fleetFailed && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 p-4 text-sm" data-testid="printers-error" role="alert">
          <p>{fleet.status === 'error' && fleet.forbidden ? t('printers.errors.forbidden') : t('printers.error')}</p>
          {!(fleet.status === 'error' && fleet.forbidden) && (
            <button type="button" onClick={() => void loadFleet(scopedSiteId)} className={`mt-2 ${BUTTON}`}>
              {t('printers.actions.retry')}
            </button>
          )}
        </div>
      )}
      {readsAllowed && scope.status !== 'error' && !fleetFailed && noPrintersYet && noPrinters}
      {/* A card counts without the search, so its list drops it. */}
      {showMain && fleetData && (
        <PrinterSummaryCards summary={fleetData.summary} estimatesMissing={estimatesMissing} active={filters.state} onSelect={(state) => setFilters({ state, query: '' })} />
      )}
      {showMain && fleetData?.truncated && (
        <div className="rounded-md border border-warning/40 bg-warning/10 px-4 py-3 text-sm" data-testid="printers-truncated">
          {withNarrow(t('printers.truncated', { count: fleetData.printers.length }))}
        </div>
      )}
      {showMain && estimatesMissing && (
        <div className="rounded-md border border-warning/40 bg-warning/10 px-4 py-3 text-sm" data-testid="printers-estimates-missing">
          {withNarrow(t('printers.estimatesMissing'))}
        </div>
      )}
      {showMain && tabs}
      {showMain && toolbar}
      {showMain && tab === 'supplies' && (
        <div {...tabPanel('supplies')}>
          {renderSupplies()}
        </div>
      )}
      {showMain && tab === 'usage' && (
        <div className="space-y-3" {...tabPanel('usage')}>
          {usageData?.truncated && (
            <div className="rounded-md border border-warning/40 bg-warning/10 px-4 py-3 text-sm" data-testid="printers-usage-truncated">
              {withNarrow(t('printers.usage.truncated'))}
            </div>
          )}
          {withoutReadings > 0 && (
            <p className="text-xs text-muted-foreground" data-testid="printers-usage-without-readings">
              {t('printers.usage.withoutReadings', { count: withoutReadings })}
            </p>
          )}
          {renderUsageContent()}
        </div>
      )}
    </div>
  );
}
