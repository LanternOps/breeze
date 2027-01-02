import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Download, FileText, Package, Printer } from 'lucide-react';
import type { FilterConditionGroup, NetworkAssetListRow, PrinterFleetResponse, PrinterUsageResponse } from '@breeze/shared';
import { fetchWithAuth } from '../../../stores/auth';
import { useOrgScope } from '@/hooks/useOrgScope';
import { useHashState } from '@/lib/useHashState';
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
import { FilterBar } from '../../shared/filter/FilterBar';
import { isGroup } from '../../shared/filter/filterGroup';
import { UnreadableFilterState } from '../../shared/filter/UnreadableFilterState';
import { useListFilterHash } from '../../shared/filter/useListFilterHash';
import { StateRegion, useStateRegion } from '../../shared/states/StateRegion';
import { sameFilter } from '../../devices/deviceGroupMenuData';
import type { ListSource } from '../../shared/list/types';
import { LoadingState } from '../../shared/states/LoadingState';
import { PRINTER_LEGACY_KEYS, PRINTER_LEGACY_SORTS } from '../../networkAssets/legacyPrinterKeys';
import NetworkAssetListView from '../../networkAssets/NetworkAssetListView';
import type { NetworkAssetQuery } from '../../networkAssets/networkAssetSource';
import { printerFilterFields, printerSupports, type PrinterFilterChoices } from '../../networkAssets/printerFilters';
import { matchesPrinterRow, toPrinterRows } from '../../networkAssets/printerRows';
import { PrinterSummaryCards, RUNS_OUT_SOON } from './PrinterSummaryCards';
import { PrinterUsageTable } from './PrinterUsageTable';
import { DEFAULT_PRINTER_FILTERS, filterUsage, matchesUsageSearch } from './printerFilters';
import { parsePrintersHash, parsePrintersSite, parseUsagePage, printersWithoutSite, writePrintersHash, writeUsagePage, PRINTERS_TABS, USAGE_PERIODS, type PrintersHashState, type PrintersTab, type UsagePeriod } from './printersHash';
import { resolveUsageRange } from './usagePeriods';
import { suppliesCsv, usageCsv } from './printersCsv';

const DEFAULT_HASH_STATE: PrintersHashState = {
  tab: 'supplies',
  filters: DEFAULT_PRINTER_FILTERS,
  period: 'last30',
  from: null,
  to: null,
};

const TAB_PREFIX = 'printers-tab-';

/** What needs attention first; the header of Supplies brings it back. */
const ATTENTION_FIRST = { key: 'supplies', dir: 'asc' } as const;
const NO_ROWS: NetworkAssetListRow[] = [];

/** With all the columns on a small screen: names wrap, the link to set up monitoring does not, and two level bars stand side by side. */
const ROOM_IN_CELLS = [
  '[&_td_[data-testid^=printer-setup-]]:whitespace-nowrap',
  '[&_td:has([data-testid=mini-supply-bar])]:min-w-41',
  '[&_td_a>span]:whitespace-normal',
].join(' ');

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

/** Whether the filter asks when supplies run out, at any depth. */
const asksRunOut = (filter: FilterConditionGroup | null): boolean =>
  filter !== null && filter.conditions.some((entry) => (isGroup(entry) ? asksRunOut(entry) : entry.field === 'runsOutWithinDays'));

const tabPanel = (tab: PrintersTab) => ({ role: 'tabpanel', id: overflowPanelId(tab, TAB_PREFIX), 'aria-labelledby': overflowTabId(tab, TAB_PREFIX) });

/** It goes with the message it stands in, so the region keeps the keyboard focus. */
function ClearFilters({ label, onClear }: { label: string; onClear(): void }) {
  const region = useStateRegion();
  return (
    <button type="button" onClick={(event) => { region?.retryStarted(event.currentTarget); onClear(); }} className={BUTTON}>
      {label}
    </button>
  );
}

const writeUsagePageOf = (page: number) => {
  const next = writeUsagePage(window.location.hash, page);
  if (next !== window.location.hash) replaceUrl(`${window.location.pathname}${window.location.search}${next}`);
};

/**
 * Printer supplies and page counts across the fleet (#13018). The rows link to
 * each printer's network device page and carry the row menu of a network asset.
 * Works with one organization or with all of them selected.
 */
export default function PrintersPage() {
  const { t } = useTranslation(['monitoring', 'networkAssets', 'common', 'patches', 'settings']);
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const scope = useOrgScope();
  const [hashState, setHashState] = useHashState<PrintersHashState>(DEFAULT_HASH_STATE, parsePrintersHash);
  const { tab, period } = hashState;
  // One filter for both tabs. It is applied here, to the printers of the answer.
  const filterBar = useListFilterHash({ knownTabs: PRINTERS_TABS, legacyKeys: PRINTER_LEGACY_KEYS, supports: printerSupports });
  // The bar takes the supplies back to their first page; the usage table, which has its own, goes with them.
  const filterState: typeof filterBar = {
    ...filterBar,
    setFilter: (next, opts) => { writeUsagePageOf(1); filterBar.setFilter(next, opts); },
    setSearch: (next) => { writeUsagePageOf(1); filterBar.setSearch(next); },
    clearFilters: () => { writeUsagePageOf(1); filterBar.clearFilters(); },
    replace: (next) => { writeUsagePageOf(1); filterBar.replace(next); },
  };
  const { filter, search, held } = filterState;
  // Only `none` and `resolved` let the page read; the site is sent to both requests.
  const siteFromHash = useSiteFromHash(SITE_FROM_HASH);
  const readsAllowed = siteFromHash.canRead;
  const scopedSiteId = siteFromHash.siteId;
  const siteInHash = siteFromHash.scope.status !== 'reading' && siteFromHash.scope.status !== 'none';

  const [fleetRead, setFleet] = useState<Load<PrinterFleetResponse> & { siteId?: string }>({ status: 'idle' });
  // From the first render of another site on, the printers of the one before are not the answer:
  // a list that saw them would put the page of the address back to their last one.
  const fleet: Load<PrinterFleetResponse> = fleetRead.status === 'ready' && fleetRead.siteId !== scopedSiteId ? { status: 'loading' } : fleetRead;
  const [usage, setUsage] = useState<Load<PrinterUsageResponse>>({ status: 'idle' });
  // Every printer the list shows, over all its pages and in its order: what the supplies export holds.
  const [listedRows, setListedRows] = useState(NO_ROWS);
  // Out-of-order guards: an org switch or a period change can overlap a slower
  // earlier request, which must never replace the newer answer.
  const fleetSeq = useRef(0);
  const usageSeq = useRef(0);

  const update = useCallback((patch: Partial<PrintersHashState>) => {
    const nextHash = writePrintersHash(window.location.hash, patch);
    setHashState(parsePrintersHash(nextHash));
    replaceUrl(`${window.location.pathname}${window.location.search}${nextHash}`);
  }, [setHashState]);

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
      setFleet({ status: 'ready', data, siteId });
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
  // An answer that was cut is only made whole by reading one site: choosing it then is the page's scope, not a filter of what is here.
  const cut = fleetData?.truncated === true || estimatesMissing
    || (tab === 'usage' && (usage.status === 'ready' ? usage.data.truncated : usage.status === 'error' && usage.tooLarge === true));
  const showOrg = scope.ready && scope.scope === 'all';
  const printerRows = useMemo(() => toPrinterRows(fleetData?.printers ?? []), [fleetData]);
  const choices = useMemo<PrinterFilterChoices>(() => {
    const organizations = new Map(printerRows.map((row) => [row.orgId, row.orgName]));
    const sites = new Map(printerRows.map((row) => [row.siteId, { name: row.siteName ?? row.siteId, ...(showOrg && { orgName: row.orgName }) }]));
    return {
      organizations: [...organizations].map(([id, name]) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)),
      sites: [...sites].map(([id, site]) => ({ id, ...site })).sort((a, b) => a.name.localeCompare(b.name)),
    };
  }, [printerRows, showOrg]);
  // A list that was cut names only some of the sites: one that is not in it is not known to be gone.
  const fields = useMemo(
    () => printerFilterFields(t, choices, filter, !fleetData ? 'loading' : fleetData.truncated ? 'failed' : 'known'),
    [t, choices, filter, fleetData],
  );
  // Named on the chip of a link that has it, but not offered: what cannot narrow this page now.
  const hiddenFields = [
    ...(showOrg && choices.organizations!.length > 0 ? [] : ['organization']),
    ...(!siteInHash && !cut && choices.sites.length > 0 ? [] : ['site']),
    ...(estimatesMissing ? ['runsOutWithinDays'] : []),
  ];
  const loadingFleet = fleetData === null;
  const source = useMemo<ListSource<NetworkAssetListRow, NetworkAssetQuery>>(() => ({
    kind: 'static',
    rows: printerRows,
    whole: true,
    loading: loadingFleet,
    supports: printerSupports,
    matches: (row, state) => matchesPrinterRow(row, state.filter, state.search),
  }), [printerRows, loadingFleet]);
  // Without the list there is nobody to say what it shows: the next one reports its own rows.
  useEffect(() => {
    if (tab !== 'supplies') setListedRows(NO_ROWS);
  }, [tab]);
  // With no resolvable range the page asks the user to pick one, so earlier data must not be exportable.
  const usageData = usage.status === 'ready' && range !== null ? usage.data : null;
  // The report says nothing of a printer's state or model, so the filter is asked of its row in the list.
  const usageOrgs = useMemo(() => {
    if (!usageData || !fleetData || held) return [];
    // Without a filter the totals are the report's own.
    if (!filter && search.trim() === '') return usageData.orgs.filter((org) => org.printers.length > 0);
    const rows = new Map(printerRows.map((row) => [row.id, row]));
    return filterUsage(usageData.orgs, (printer, org) => {
      const row = rows.get(printer.assetId);
      if (filter && !(row && matchesPrinterRow(row, filter, ''))) return false;
      return matchesUsageSearch(printer, org.orgName, search) || (row !== undefined && matchesPrinterRow(row, null, search));
    });
  }, [usageData, fleetData, printerRows, held, filter, search]);
  // The cards and the filters count printers; the report lists only those that were read in the period.
  const withoutReadings = useMemo(() => {
    if (!usageData || usageData.truncated) return 0;
    const read = new Set(usageData.orgs.flatMap((org) => org.printers.map((p) => p.assetId)));
    return held ? 0 : printerRows.filter((row) => !read.has(row.id) && matchesPrinterRow(row, filter, search)).length;
  }, [usageData, printerRows, held, filter, search]);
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
      const csv = suppliesCsv(listedRows, {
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
      const listCut = fleetData.truncated === true;
      downloadBlob(new Blob([csv], { type: 'text/csv;charset=utf-8' }), csvName(`printers-supplies-${today()}`, listCut));
      if (listCut) warnTruncatedExport(listedRows.length);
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
    // A filter is asked of the list of printers, so a report under one misses what that list does.
    const usageCut = usageData.truncated === true || (fleetData?.truncated === true && (filter !== null || search.trim() !== ''));
    downloadBlob(
      new Blob([csv], { type: 'text/csv;charset=utf-8' }),
      csvName(`printers-usage-${usageData.range.from}-to-${usageData.range.to}`, usageCut),
    );
    if (usageCut) warnTruncatedExport(usageOrgs.reduce((sum, org) => sum + org.printers.length, 0));
  };
  const canExport = tab === 'supplies' ? listedRows.length > 0 : usageOrgs.length > 0;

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

  /** No printer is left. Without estimates nobody knows which run out: the words say so instead. */
  const noMatch = (testId: string) => {
    const unknown = estimatesMissing && asksRunOut(filter);
    const cardOnly = sameFilter(filter, RUNS_OUT_SOON);
    return (
      <EmptyState
        size="sm"
        title={unknown && cardOnly ? t('printers.empty.runsOutUnknown') : t('printers.empty.noMatch')}
        description={unknown && !cardOnly ? t('printers.runsOut.historyTooLong') : undefined}
        action={<ClearFilters label={t('printers.filters.clear')} onClear={filterState.clearFilters} />}
        testId={testId}
      />
    );
  };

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
      <FilterBar
        state={filterState}
        fields={fields}
        hiddenFields={hiddenFields}
        supports={printerSupports}
        // The rows are here already: nothing to wait for.
        search={{ scope: t('networkAssets:filters.searchPrintersPlaceholder'), wait: false }}
        testId="printers-filter"
        testIds={(part) => (part === 'search' ? 'printers-search' : undefined)}
      />
      {cut && !siteInHash && choices.sites.length > 0 && (
        <select
          value=""
          // A new entry, so that Back restores the page; the site is resolved before anything is read.
          onChange={(e) => { window.location.hash = writePrintersHash(window.location.hash, { filters: { siteId: e.target.value || null } }); }}
          className={CONTROL}
          aria-label={t('printers.filters.site')}
          data-testid="printers-filter-site"
        >
          <option value="">{t('printers.filters.allSites')}</option>
          {choices.sites.map(({ id, name, orgName }) => (
            <option key={id} value={id}>{orgName ? t('networkAssets:cells.nameInOrg', { name, organization: orgName }) : name}</option>
          ))}
        </select>
      )}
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

  // The list is mounted from the first read on, and says itself that it loads. Not before the scope is
  // known: another scope is another list at page 1, and a link names its own page.
  const renderSupplies = () => (scopeKey === null ? (
    <>
      {toolbar}
      <LoadingState layout="rows" testId="printers-loading" />
    </>
  ) : (
    <NetworkAssetListView
      page="printers"
      listId="network-assets.printers"
      source={source}
      // Not the site: choosing or leaving one drops the page from the address, and Back brings it again.
      sourceKey={scopeKey}
      defaultSort={ATTENTION_FIRST}
      legacySortKeys={PRINTER_LEGACY_SORTS}
      filterState={filterState}
      filterBar={toolbar}
      onChanged={() => reloadFleet.current()}
      onSortedRows={setListedRows}
      supplyHistoryMissing={estimatesMissing}
      states={{ empty: noPrinters, noMatch: noMatch('printers-no-match') }}
    />
  ));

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
    if (usageOrgs.length === 0) return noMatch('printers-usage-no-match');
    return (
      <PrinterUsageTable
        orgs={usageOrgs}
        siteIds={siteIds}
        days={usageData.range.days}
        truncated={usageData.truncated}
        // From the address, where each change of the list drops it before the page draws again.
        // Only rows that were read come this far, so the server never draws this.
        page={parseUsagePage(window.location.hash)}
        onPageChange={(page) => {
          writeUsagePageOf(page);
          setHashState(parsePrintersHash(window.location.hash));
        }}
      />
    );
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
      {showMain && fleetData && (
        <PrinterSummaryCards summary={fleetData.summary} estimatesMissing={estimatesMissing} filterState={filterState} />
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
      {showMain && tab === 'supplies' && <div className={ROOM_IN_CELLS} {...tabPanel(tab)}>{renderSupplies()}</div>}
      {showMain && tab === 'usage' && (
        <div className="space-y-4" {...tabPanel(tab)}>
          {toolbar}
          <StateRegion label={t('printers.tabs.usage')} className="space-y-3">
            {held ? <UnreadableFilterState onClear={filterState.clearFilters} testId="printers-unreadable" /> : (
              <>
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
              </>
            )}
          </StateRegion>
        </div>
      )}
    </div>
  );
}
