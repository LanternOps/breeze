import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Download, Printer, Search } from 'lucide-react';
import type { PrinterFleetResponse, PrinterUsageResponse } from '@breeze/shared';
import { fetchWithAuth } from '../../../stores/auth';
import { useOrgScope } from '@/hooks/useOrgScope';
import { useHashState } from '@/lib/useHashState';
import { replaceUrl } from '@/lib/replaceUrl';
import { downloadBlob } from '@/lib/downloadBlob';
import { EmptyState } from '../../shared/EmptyState';
import { OrgLoadFailedState } from '../../shared/OrgLoadFailedState';
import { PrinterSummaryCards, CARD_FILTER_OPTIONS } from './PrinterSummaryCards';
import { PrinterSuppliesTable } from './PrinterSuppliesTable';
import { PrinterUsageTable } from './PrinterUsageTable';
import { DEFAULT_PRINTER_FILTERS, filterPrinters, sortPrinters, type PrinterFilters, type PrinterStateFilter } from './printerFilters';
import { parsePrintersHash, writePrintersHash, USAGE_PERIODS, type PrintersHashState, type PrintersTab, type UsagePeriod } from './printersHash';
import { resolveUsageRange } from './usagePeriods';
import { suppliesCsv, usageCsv } from './printersCsv';

const DEFAULT_HASH_STATE: PrintersHashState = {
  tab: 'supplies',
  filters: DEFAULT_PRINTER_FILTERS,
  period: 'last30',
  from: null,
  to: null,
};

const TABS: ReadonlyArray<{ id: PrintersTab; labelKey: string }> = [
  { id: 'supplies', labelKey: 'printers.tabs.supplies' },
  { id: 'usage', labelKey: 'printers.tabs.usage' },
];

const PERIOD_KEYS: Record<UsagePeriod, string> = {
  last30: 'printers.usage.period.last30',
  thisMonth: 'printers.usage.period.thisMonth',
  lastMonth: 'printers.usage.period.lastMonth',
  last90: 'printers.usage.period.last90',
  custom: 'printers.usage.period.custom',
};

const CONTROL = 'rounded-md border border-border bg-background px-2 py-1.5 text-sm';
const BUTTON = 'inline-flex items-center gap-1.5 rounded-md border border-border px-3 py-1.5 text-sm hover:bg-muted disabled:opacity-50';

type Load<T> = { status: 'idle' | 'loading' } | { status: 'error' } | { status: 'ready'; data: T };

const today = () => new Date().toISOString().slice(0, 10);

/**
 * Printer supplies and page counts across the fleet (#13018). Read-only: the
 * rows link to each printer's network device page, which owns every action.
 * Works with one organization or with all of them selected.
 */
export default function PrintersPage() {
  const { t } = useTranslation('monitoring');
  const scope = useOrgScope();
  const [hashState, setHashState] = useHashState<PrintersHashState>(DEFAULT_HASH_STATE, parsePrintersHash);
  const { tab, filters, period } = hashState;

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

  const setFilters = useCallback((next: Partial<PrinterFilters>) => {
    update({ filters: { ...filters, ...next } });
  }, [filters, update]);

  const scopeKey = scope.ready ? `${scope.scope}:${scope.orgId ?? ''}` : null;

  const loadFleet = useCallback(async () => {
    const seq = ++fleetSeq.current;
    // Drop the previous rows: after an org switch they belong to another scope.
    setFleet({ status: 'loading' });
    try {
      const res = await fetchWithAuth('/monitoring/printers');
      if (seq !== fleetSeq.current) return;
      if (!res.ok) throw new Error(String(res.status));
      const data = (await res.json()) as PrinterFleetResponse;
      if (seq !== fleetSeq.current) return;
      setFleet({ status: 'ready', data });
    } catch {
      if (seq === fleetSeq.current) setFleet({ status: 'error' });
    }
  }, []);

  useEffect(() => {
    // Invalidate anything in flight for the previous scope, including while the scope is unresolved.
    fleetSeq.current += 1;
    usageSeq.current += 1;
    setUsage({ status: 'idle' });
    if (scopeKey === null) return;
    void loadFleet();
  }, [scopeKey, loadFleet]);

  const range = useMemo(
    () => resolveUsageRange(period, { from: hashState.from, to: hashState.to }, new Date()),
    [period, hashState.from, hashState.to],
  );

  const loadUsage = useCallback(async (from: string, to: string) => {
    const seq = ++usageSeq.current;
    setUsage({ status: 'loading' });
    try {
      const params = new URLSearchParams({ from, to });
      const res = await fetchWithAuth(`/monitoring/printers/usage?${params.toString()}`);
      if (seq !== usageSeq.current) return;
      if (!res.ok) throw new Error(String(res.status));
      const data = (await res.json()) as PrinterUsageResponse;
      if (seq !== usageSeq.current) return;
      setUsage({ status: 'ready', data });
    } catch {
      if (seq === usageSeq.current) setUsage({ status: 'error' });
    }
  }, []);

  const rangeFrom = range?.from ?? null;
  const rangeTo = range?.to ?? null;
  useEffect(() => {
    if (scopeKey === null || tab !== 'usage' || rangeFrom === null || rangeTo === null) return;
    void loadUsage(rangeFrom, rangeTo);
  }, [scopeKey, tab, rangeFrom, rangeTo, loadUsage]);

  const fleetData = fleet.status === 'ready' ? fleet.data : null;
  const sites = useMemo(() => {
    const byId = new Map<string, string>();
    for (const p of fleetData?.printers ?? []) byId.set(p.siteId, p.siteName ?? p.siteId);
    return [...byId].sort((a, b) => a[1].localeCompare(b[1]));
  }, [fleetData]);
  const visibleRows = useMemo(
    () => (fleetData ? sortPrinters(filterPrinters(fleetData.printers, filters)) : []),
    [fleetData, filters],
  );
  const filtersActive = filters.state !== 'all' || filters.siteId !== null || filters.query !== '';
  const showOrg = scope.ready && scope.scope === 'all';
  // With no resolvable range the page asks the user to pick one, so earlier data must not be exportable.
  const usageData = usage.status === 'ready' && range !== null ? usage.data : null;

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
      downloadBlob(new Blob([csv], { type: 'text/csv;charset=utf-8' }), `printers-supplies-${today()}.csv`);
      return;
    }
    if (!usageData) return;
    const csv = usageCsv(usageData.orgs, {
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
    downloadBlob(
      new Blob([csv], { type: 'text/csv;charset=utf-8' }),
      `printers-usage-${usageData.range.from}-to-${usageData.range.to}.csv`,
    );
  };
  const canExport = tab === 'supplies' ? visibleRows.length > 0 : (usageData?.orgs.length ?? 0) > 0;

  const header = (
    <div className="flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 className="text-2xl font-semibold">{t('printers.title')}</h1>
        <p className="text-sm text-muted-foreground">{t('printers.subtitle')}</p>
      </div>
      {fleetData && fleetData.printers.length > 0 && (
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
    </div>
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

  const toolbar = (
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div className="flex flex-wrap gap-2" role="tablist">
        {TABS.map((item) => (
          <button
            key={item.id}
            type="button"
            role="tab"
            aria-selected={tab === item.id}
            onClick={() => update({ tab: item.id })}
            data-testid={`printers-tab-${item.id}`}
            className={`rounded-full border px-4 py-2 text-sm font-medium transition ${
              tab === item.id ? 'bg-muted text-foreground' : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            {t(/* i18n-dynamic */ item.labelKey)}
          </button>
        ))}
      </div>

      {tab === 'supplies' ? (
        <div className="flex flex-wrap items-center gap-2">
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
          <select
            value={filters.state}
            onChange={(e) => setFilters({ state: e.target.value as PrinterStateFilter })}
            className={CONTROL}
            aria-label={t('printers.filters.state')}
            data-testid="printers-filter-state"
          >
            <option value="all">{t('printers.filters.allStates')}</option>
            {CARD_FILTER_OPTIONS.map((o) => (
              <option key={o.filter} value={o.filter}>{t(/* i18n-dynamic */ o.labelKey)}</option>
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
      ) : (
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
    if (!fleetData) return <PrinterSuppliesTable rows={[]} showOrg={showOrg} loading />;
    if (visibleRows.length === 0) {
      return <EmptyState size="sm" title={t('printers.empty.noMatch')} action={clearFiltersButton} testId="printers-no-match" />;
    }
    return <PrinterSuppliesTable rows={visibleRows} showOrg={showOrg} />;
  };

  const renderUsageContent = () => {
    if (range === null) {
      return <p className="text-sm text-muted-foreground" data-testid="printers-usage-pick-range">{t('printers.usage.pickRange')}</p>;
    }
    if (usage.status === 'error') {
      return (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 p-4 text-sm" data-testid="printers-usage-error" role="alert">
          <p>{t('printers.usage.error')}</p>
          <button type="button" onClick={() => void loadUsage(range.from, range.to)} className={`mt-2 ${BUTTON}`}>
            {t('printers.actions.retry')}
          </button>
        </div>
      );
    }
    if (!usageData) return <PrinterUsageTable orgs={[]} days={0} loading />;
    const orgs = usageData.orgs.filter((org) => org.printers.length > 0);
    if (orgs.length === 0) return <EmptyState size="sm" title={t('printers.usage.empty')} testId="printers-usage-empty" />;
    return <PrinterUsageTable orgs={orgs} days={usageData.range.days} loading={usage.status === 'loading'} />;
  };

  const fleetFailed = scope.status !== 'error' && fleet.status === 'error';
  const noPrintersYet = scope.status === 'empty' || (fleetData !== null && fleetData.printers.length === 0);
  const showMain = scope.status !== 'error' && !fleetFailed && !noPrintersYet;

  return (
    <div className="space-y-4" data-testid="printers-page">
      {header}
      {scope.status === 'error' && <OrgLoadFailedState error={scope.error} />}
      {fleetFailed && (
        <div className="rounded-md border border-destructive/40 bg-destructive/10 p-4 text-sm" data-testid="printers-error" role="alert">
          <p>{t('printers.error')}</p>
          <button type="button" onClick={() => void loadFleet()} className={`mt-2 ${BUTTON}`}>
            {t('printers.actions.retry')}
          </button>
        </div>
      )}
      {scope.status !== 'error' && !fleetFailed && noPrintersYet && noPrinters}
      {showMain && fleetData && (
        <PrinterSummaryCards summary={fleetData.summary} active={filters.state} onSelect={(state) => setFilters({ state })} />
      )}
      {showMain && fleetData?.truncated && (
        <div className="rounded-md border border-warning/40 bg-warning/10 px-4 py-3 text-sm" data-testid="printers-truncated">
          {t('printers.truncated', { count: fleetData.printers.length })}
        </div>
      )}
      {showMain && toolbar}
      {showMain && tab === 'supplies' && renderSupplies()}
      {showMain && tab === 'usage' && (
        <div className="space-y-3">
          {usageData?.truncated && (
            <div className="rounded-md border border-warning/40 bg-warning/10 px-4 py-3 text-sm" data-testid="printers-usage-truncated">
              {t('printers.usage.truncated')}
            </div>
          )}
          {renderUsageContent()}
        </div>
      )}
    </div>
  );
}
