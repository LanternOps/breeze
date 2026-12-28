import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { useOrgScope } from '@/hooks/useOrgScope';
import { OrgRequiredState } from '../shared/OrgRequiredState';
import { OrgLoadFailedState } from '../shared/OrgLoadFailedState';
import { LoadErrorState, LoadingState, NoMatchState, StateRegion, loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../shared/states';
import { EmptyState } from '../shared/EmptyState';
import { FilterSelect } from '../shared/FilterSelect';
import { SearchBox } from '../shared/filter/SearchBox';
import { StatCard } from '../billing/shared/StatCard';
import { ResponsiveTable, DataCard, CardField, CardActions } from '../shared/ResponsiveTable';
import { navigateTo } from '@/lib/navigation';
import { formatLastSeen } from '@/lib/formatTime';
import { formatNumber } from '@/lib/i18n/format';
import { formatInterval } from '@/lib/timeFormat';
import { NetworkAssetRowActions } from '../devices/networkDevice/NetworkAssetRowActions';
import { buildDetailHash } from '../devices/networkDevice/settings/settingsHash';
import { typeConfig, type DiscoveredAssetType } from '../discovery/DiscoveredAssetList';
import { useMonitoringFilters } from './useMonitoringFilters';
import { SortableTh } from '../shared/SortableTh';
import { ListSortSelect } from '../shared/list/ListSortSelect';
import { formatTableSort, nextTableSort, parseTableSort, sortRows, sortSelectProps } from '@/lib/tableSort';

/** W01 (spec §4.2). Absent on a pre-W01 API — treat every field as optional. */
type Reachability = {
  state: 'responding' | 'not_responding' | 'unverified';
  source: 'network_check' | 'probe' | 'scan' | 'unifi' | 'snmp' | null;
  observedAt: string | null;
};

const SETTINGS_HASH = `#${buildDetailHash('overview', 'monitoring')}`;
const settingsHref = (assetId: string) => `/devices/network/${assetId}${SETTINGS_HASH}`;

const REACHABILITY_STATE_KEYS: Record<Reachability['state'], string> = {
  responding: 'longTail.monitoring.MonitoringAssetsDashboard.reachability.responding',
  not_responding: 'longTail.monitoring.MonitoringAssetsDashboard.reachability.notResponding',
  unverified: 'longTail.monitoring.MonitoringAssetsDashboard.reachability.unverified',
};
const REACHABILITY_SOURCE_KEYS: Record<string, string> = {
  network_check: 'longTail.monitoring.MonitoringAssetsDashboard.reachability.sources.networkCheck',
  probe: 'longTail.monitoring.MonitoringAssetsDashboard.reachability.sources.probe',
  scan: 'longTail.monitoring.MonitoringAssetsDashboard.reachability.sources.scan',
  unifi: 'longTail.monitoring.MonitoringAssetsDashboard.reachability.sources.unifi',
  snmp: 'longTail.monitoring.MonitoringAssetsDashboard.reachability.sources.snmp',
};

/**
 * What the LIST route can honestly say about collection. Spec §6.2's per-OID
 * `collection` object lives on GET /monitoring/assets/:id and is W05's OID
 * table; this is the row-level summary derived from the fields the list
 * already carries, including W01's new `no_template` last_status (§6.1).
 */
type CollectionState = 'not_configured' | 'paused' | 'no_template' | 'no_agent' | 'never_polled' | 'collecting' | 'partial' | 'failing';

/** The last poll failed, also when none ever succeeded. */
const FAILED_STATUSES: ReadonlySet<string> = new Set(['offline', 'warning', 'asset_missing', 'asset_no_site']);

function collectionStateOf(snmp: MonitoringAsset['snmp']): CollectionState {
  if (!snmp.configured) return 'not_configured';
  if (!snmp.isActive) return 'paused';
  if (snmp.lastStatus === 'no_template') return 'no_template';
  if (snmp.lastStatus === 'no_agent_in_site') return 'no_agent';
  if (!snmp.lastPolled && !(snmp.lastStatus && FAILED_STATUSES.has(snmp.lastStatus))) return 'never_polled';
  if (snmp.lastStatus === 'online') return 'collecting';
  // A warning brought no value; without an earlier one there is nothing partial.
  if (snmp.lastStatus === 'warning' && snmp.lastPolled) return 'partial';
  return 'failing';
}

const COLLECTION_STYLES: Record<CollectionState, string> = {
  collecting: 'bg-success/15 text-success border-success/30',
  partial: 'bg-warning/15 text-warning border-warning/30',
  no_template: 'bg-warning/15 text-warning border-warning/30',
  no_agent: 'bg-warning/15 text-warning border-warning/30',
  failing: 'bg-destructive/15 text-destructive border-destructive/30',
  paused: 'bg-muted text-muted-foreground border-muted',
  never_polled: 'bg-muted text-muted-foreground border-muted',
  not_configured: 'bg-muted text-muted-foreground border-muted',
};

type MonitoringAsset = {
  reachability?: Reachability | null;
  id: string;
  hostname: string | null;
  /** The name entered on Add network asset (#11824). */
  label?: string | null;
  ipAddress: string;
  assetType: string;
  lastSeenAt: string | null;
  monitoring: {
    configured: boolean;
    active: boolean;
  };
  snmp: {
    configured: boolean;
    deviceId: string | null;
    snmpVersion: string | null;
    templateId: string | null;
    pollingInterval: number | null;
    port: number | null;
    isActive: boolean;
    lastPolled: string | null;
    lastStatus: string | null;
  };
  network: {
    configured: boolean;
    totalCount: number;
    activeCount: number;
  };
};

const assetName = (asset: MonitoringAsset) => asset.label || asset.hostname || asset.ipAddress || '—';

const ATTENTION: ReadonlySet<CollectionState> = new Set<CollectionState>(['partial', 'no_template', 'no_agent', 'failing']);

/** The states to filter by. A tile and the list it opens go through the same test. */
const STATE_FILTERS = {
  configured: { labelKey: 'longTail.monitoring.MonitoringAssetsDashboard.summary.configured', test: (a: MonitoringAsset) => a.monitoring.configured },
  active: { labelKey: 'common:states.active', test: (a: MonitoringAsset) => a.monitoring.active },
  paused: { labelKey: 'longTail.monitoring.MonitoringAssetsDashboard.paused', test: (a: MonitoringAsset) => a.monitoring.configured && !a.monitoring.active },
  attention: { labelKey: 'longTail.monitoring.MonitoringAssetsDashboard.summary.snmpWarnings', test: (a: MonitoringAsset) => ATTENTION.has(collectionStateOf(a.snmp)) },
  unconfigured: { labelKey: 'longTail.monitoring.MonitoringAssetsDashboard.notConfigured', test: (a: MonitoringAsset) => !a.monitoring.configured },
};
type StateFilter = keyof typeof STATE_FILTERS;
const TILES = ['configured', 'active', 'paused', 'attention'] as const satisfies readonly StateFilter[];

const SORT_KEYS = ['asset', 'ip', 'type', 'overall', 'collection'] as const;
type SortKey = (typeof SORT_KEYS)[number];
/** What needs a look comes first. */
const COLLECTION_ORDER: readonly CollectionState[] = ['failing', 'no_agent', 'no_template', 'partial', 'never_polled', 'paused', 'collecting', 'not_configured'];

type Props = {
  initialAssetId?: string | null;
  onOpenChecks?: () => void;
  /** Only the assets at this site (#14512). */
  siteId?: string;
  /** Drops the site filter; offered when the site has nothing to show. */
  onClearSite?: () => void;
};

const NO_ASSETS: MonitoringAsset[] = [];

export default function MonitoringAssetsDashboard({ initialAssetId, onOpenChecks, siteId, onClearSite }: Props) {
  const { t } = useTranslation('common');
  const currentOrgId = useOrgStore((s) => s.currentOrgId);
  // Monitoring assets are scoped to a single org; the API returns 400
  // ("orgId is required when partner has multiple organizations") for a
  // multi-org partner with no orgId. Resolve the full context so the render
  // gate can tell fleet view / zero-org (prompt for one org) from a load
  // failure (retry) and the transient pre-hydration frame (spinner) — never
  // collapsing a failure into a confident "no assets" empty state.
  const scope = useOrgScope();
  // The rows of the last read that answered, and the question it answered. Null until one did.
  const [loaded, setLoaded] = useState<{ query: string; rows: MonitoringAsset[] } | null>(null);
  const assets = loaded?.rows ?? NO_ASSETS;
  const [loadError, setLoadError] = useState<LoadError | null>(null);
  const [filters, setFilters] = useMonitoringFilters();
  const showAll = filters.all === '1';

  // The site can be dropped while a read for it is in flight: only the newest
  // read may answer, and rows read for one organization or site never stand in for another's.
  const readSeq = useRef(0);
  const rowsScope = useRef(`${currentOrgId}|${siteId}`);

  const fetchAssets = useCallback(async () => {
    const seq = ++readSeq.current;
    const rowsFor = `${currentOrgId}|${siteId}`;
    if (rowsScope.current !== rowsFor) {
      rowsScope.current = rowsFor;
      setLoaded(null);
    }
    setLoadError(null);
    // Don't fire a per-org request with no org — it 400s. The render gate above
    // shows the right non-org state (prompt / retry / spinner) in this case, so
    // bailing here must NOT leave a confident empty asset list behind.
    if (!currentOrgId) {
      setLoaded(null);
      return;
    }
    const params = new URLSearchParams();
    try {
      if (showAll) params.set('includeUnconfigured', 'true');
      params.set('orgId', currentOrgId);
      if (siteId) params.set('siteId', siteId);
      const query = params.toString();
      const res = await fetchWithAuth(`/monitoring/assets?${query}`);
      const data = await res.json().catch(() => null);
      if (seq !== readSeq.current) return;
      if (!res.ok) throw loadErrorFromStatus(res.status, data);
      if (!Array.isArray(data?.data)) throw new Error('No list in the answer of /monitoring/assets');
      setLoaded({ query, rows: data.data });
    } catch (err) {
      if (seq !== readSeq.current) return;
      setLoadError(loadErrorFromThrown(err));
      // A failed refresh keeps its rows; the rows of another question do not answer this one.
      setLoaded((prev) => (prev?.query === params.toString() ? prev : null));
    }
  }, [showAll, currentOrgId, siteId]);
  // An action refreshes the list as it is when the action ends, not as it was when it started.
  const refetchAssets = useRef(fetchAssets);
  refetchAssets.current = fetchAssets;

  useEffect(() => {
    fetchAssets();
  }, [fetchAssets]);

  const stateFilter = filters.state && Object.hasOwn(STATE_FILTERS, filters.state) ? (filters.state as StateFilter) : null;
  const typeFilter = filters.type && Object.hasOwn(typeConfig, filters.type) ? filters.type : null;
  const search = filters.q ?? '';
  const visible = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return assets.filter((asset) =>
      (!stateFilter || STATE_FILTERS[stateFilter].test(asset))
      && (!typeFilter || asset.assetType === typeFilter)
      && (needle === '' || [asset.label, asset.hostname, asset.ipAddress].some((value) => value?.toLowerCase().includes(needle))));
  }, [assets, stateFilter, typeFilter, search]);
  const sort = parseTableSort(filters.sort, SORT_KEYS);
  const sortHeader = (key: SortKey) => ({
    sortKey: key,
    activeSort: sort?.key,
    direction: sort?.direction ?? 'asc',
    onSort: () => setFilters({ sort: formatTableSort(nextTableSort(sort, key)) }),
    namespace: 'common',
    className: 'px-4 font-semibold [&>button]:uppercase',
    testId: `monitoring-assets-sort-${key}`,
  } as const);
  const filtered = Boolean(stateFilter || typeFilter || search);
  // The types that occur, and the chosen one also when no asset has it.
  const typeOptions = useMemo(
    () => Object.keys(typeConfig).filter((type) => type === typeFilter || assets.some((asset) => asset.assetType === type)),
    [assets, typeFilter],
  );
  /** A tile counts all loaded assets, so its list drops the search and the type. */
  const showOnly = (state: StateFilter | null) => setFilters({ state: state ?? '', type: '', q: '' });

  // The ?assetId= deep link used to open an in-page editor. That editor is
  // gone, so send the operator to the surface that replaced it rather than
  // silently dropping the parameter.
  useEffect(() => {
    if (!initialAssetId) return;
    void navigateTo(settingsHref(initialAssetId), { replace: true });
  }, [initialAssetId]);

  // Spec §10 copy rule: state · source · age. A bare "Online" here is exactly
  // the claim this spec exists to stop making.
  const renderReachabilityCell = (asset: MonitoringAsset) => {
    const r = asset.reachability;
    if (!r?.source || !r.observedAt) {
      return (
        <span
          className="text-xs text-muted-foreground"
          data-testid={`monitoring-asset-reachability-${asset.id}`}
          aria-label={t('common:states.unknown').toLowerCase()}
        >
          —
        </span>
      );
    }
    return (
      <span className="text-xs" data-testid={`monitoring-asset-reachability-${asset.id}`}>
        {t(/* i18n-dynamic */ REACHABILITY_STATE_KEYS[r.state])}
        {' · '}
        {t(/* i18n-dynamic */ REACHABILITY_SOURCE_KEYS[r.source] ?? REACHABILITY_SOURCE_KEYS.scan)}
        {' '}
        {formatLastSeen(r.observedAt)}
      </span>
    );
  };

  const renderCollectionCell = (asset: MonitoringAsset) => {
    const state = collectionStateOf(asset.snmp);
    return (
      <div className="space-y-1" data-testid={`monitoring-asset-collection-${asset.id}`}>
        <span className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${COLLECTION_STYLES[state]}`}>
          {t(/* i18n-dynamic */ `longTail.monitoring.MonitoringAssetsDashboard.collectionState.${state}`)}
        </span>
        {/* The reachability cell already says "SNMP <age>" when SNMP is the
            source; repeating the age here is the same fact twice in a row. */}
        {asset.snmp.configured && asset.snmp.lastPolled && asset.reachability?.source !== 'snmp' && (
          <div className="text-xs text-muted-foreground">
            {t('longTail.monitoring.MonitoringAssetsDashboard.lastPolled', {
              time: formatLastSeen(asset.snmp.lastPolled),
            })}
          </div>
        )}
      </div>
    );
  };

  // Row pieces shared by the desktop table and the mobile cards so the two
  // representations can never drift. Each takes a single asset.
  // Same translated labels Discovery uses; an out-of-enum value from the API
  // falls back to the raw string rather than throwing during render.
  const renderAssetType = (assetType: string) => {
    const meta = typeConfig[assetType as DiscoveredAssetType];
    return meta ? t(/* i18n-dynamic */ meta.labelKey) : assetType;
  };

  const rows = sortRows(visible, sort, {
    asset: (a) => a.label || a.hostname || a.ipAddress,
    ip: (a) => a.ipAddress,
    type: (a) => renderAssetType(a.assetType),
    overall: (a) => (a.monitoring.configured ? (a.monitoring.active ? 1 : 0) : 2),
    collection: (a) => COLLECTION_ORDER.indexOf(collectionStateOf(a.snmp)),
  });

  const renderOverallBadge = (asset: MonitoringAsset) => {
    const overall = asset.monitoring.configured
      ? (asset.monitoring.active ? 'active' : 'paused')
      : 'unconfigured';
    return (
      <span className={`inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium ${
        overall === 'active'
          ? 'bg-success/15 text-success border-success/30'
          : overall === 'paused'
            ? 'bg-warning/15 text-warning border-warning/30'
            : 'bg-muted text-muted-foreground border-muted'
      }`}>
        {overall === 'active'
          ? t('common:states.active')
          : overall === 'paused'
            ? t('longTail.monitoring.MonitoringAssetsDashboard.configuredPaused')
            : t('longTail.monitoring.MonitoringAssetsDashboard.notConfigured')}
      </span>
    );
  };

  const renderSnmpCell = (asset: MonitoringAsset) => {
    if (!asset.snmp.configured) {
      return <span className="text-xs text-muted-foreground">{t('longTail.monitoring.MonitoringAssetsDashboard.notConfigured')}</span>;
    }
    return (
      <div className="space-y-1">
        <div className="flex items-center gap-2">
          <span className="text-xs text-muted-foreground">
            {asset.snmp.snmpVersion ?? '—'} • {t('longTail.monitoring.MonitoringAssetsDashboard.everyInterval', { interval: asset.snmp.pollingInterval ? formatInterval(asset.snmp.pollingInterval) : '—' })}
          </span>
        </div>
      </div>
    );
  };

  const renderActions = (asset: MonitoringAsset) => (
    <NetworkAssetRowActions
      asset={{ id: asset.id, name: assetName(asset), ipAddress: asset.ipAddress }}
      snmp={asset.snmp}
      onChanged={() => refetchAssets.current()}
    />
  );

  // Under a site filter an empty list is about the site, and only once a read answered.
  const renderEmpty = () => {
    if (filtered && assets.length > 0) {
      return (
        <NoMatchState
          object={t('stateParts.objects.networkAssets')}
          size="sm"
          variant="plain"
          testId="monitoring-assets-no-match"
          onClearFilters={() => showOnly(null)}
        />
      );
    }
    if (!siteId) return t('longTail.monitoring.MonitoringAssetsDashboard.emptyAssets');
    return (
      <EmptyState
        size="sm"
        variant="plain"
        testId="monitoring-assets-site-empty"
        title={showAll
          ? t('longTail.monitoring.MonitoringAssetsDashboard.emptySite.allTitle')
          : t('longTail.monitoring.MonitoringAssetsDashboard.emptySite.monitoredTitle')}
        description={showAll ? undefined : t('longTail.monitoring.MonitoringAssetsDashboard.emptySite.monitoredHint')}
        action={onClearSite && (
          <button type="button" onClick={onClearSite} className="rounded-md border px-3 text-sm font-medium hover:bg-muted">
            {t('shared.siteScope.remove')}
          </button>
        )}
      />
    );
  };

  if (scope.status === 'error') {
    return <OrgLoadFailedState error={scope.error} />;
  }

  if (scope.scope === 'all' || scope.status === 'empty') {
    return (
      <OrgRequiredState
        description={t('longTail.monitoring.MonitoringAssetsDashboard.needsOrgSelection')}
      />
    );
  }

  const loadingAssets = (
    <div className="flex items-center justify-center rounded-lg border bg-card p-10 shadow-xs">
      <LoadingState layout="block" label={t('longTail.monitoring.MonitoringAssetsDashboard.loadingAssets')} testId="monitoring-assets-loading" />
    </div>
  );
  if (scope.status === 'loading') return loadingAssets;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            onClick={() => setFilters({ all: showAll ? '' : '1', ...(stateFilter === 'unconfigured' ? { state: '' } : {}) })}
            className="h-9 rounded-md border px-3 text-sm font-medium hover:bg-muted"
          >
            {showAll ? t('longTail.monitoring.MonitoringAssetsDashboard.showingAllDiscoveredAssets') : t('longTail.monitoring.MonitoringAssetsDashboard.showingMonitoredAssets')}
          </button>
          {onOpenChecks && (
            <button
              type="button"
              onClick={onOpenChecks}
              className="h-9 rounded-md border px-3 text-sm font-medium hover:bg-muted"
            >
              {t('longTail.monitoring.MonitoringAssetsDashboard.manageNetworkChecks')}
            </button>
          )}
        </div>
        <button
          type="button"
          onClick={fetchAssets}
          className="flex h-9 items-center gap-2 rounded-md border px-3 text-sm text-muted-foreground hover:text-foreground"
        >
          <RefreshCw className="h-3.5 w-3.5" />
          {t('common:actions.refresh')}
        </button>
      </div>

      <StateRegion label={t('longTail.monitoring.MonitoringAssetsDashboard.assets')} className="space-y-6">
      {loadError && (
        <LoadErrorState
          error={loadError}
          onRetry={() => void fetchAssets()}
          title={t('longTail.monitoring.MonitoringAssetsDashboard.errors.fetchAssets')}
          testId="monitoring-assets-load-error"
        />
      )}
      {!loaded && !loadError && loadingAssets}
      {loaded && (
      <>
      {/* Summary: each tile lists what it counts; pressed again, it lists all. */}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-5" data-testid="monitoring-assets-summary">
        {TILES.map((id) => (
          <StatCard
            key={id}
            label={t(/* i18n-dynamic */ STATE_FILTERS[id].labelKey)}
            value={formatNumber(assets.filter(STATE_FILTERS[id].test).length)}
            active={stateFilter === id}
            onClick={() => showOnly(stateFilter === id ? null : id)}
            testId={`monitoring-tile-${id}`}
          />
        ))}
        <StatCard
          label={t('longTail.monitoring.MonitoringAssetsDashboard.summary.shown')}
          value={formatNumber(assets.length)}
          active={!filtered}
          onClick={() => showOnly(null)}
          testId="monitoring-tile-all"
        />
      </div>

      <div className="rounded-lg border bg-card p-6 shadow-xs">
        <div className="flex items-center justify-between">
          <div>
            <h2 className="text-lg font-semibold">{t('longTail.monitoring.MonitoringAssetsDashboard.assets')}</h2>
            <p className="text-sm text-muted-foreground">
              {t('longTail.monitoring.MonitoringAssetsDashboard.assetsDescription')}
            </p>
          </div>
        </div>

        <div className="mt-4 flex flex-wrap items-center gap-2">
          <div className="flex h-10 items-center rounded-md border bg-background px-3">
            <SearchBox
              value={search}
              onChange={(q) => setFilters({ q })}
              scope={t('longTail.monitoring.MonitoringAssetsDashboard.search')}
              testId="monitoring-assets-search"
            />
          </div>
          <FilterSelect
            label={t('common:labels.type')}
            value={typeFilter ?? ''}
            onChange={(event) => setFilters({ type: event.target.value })}
            data-testid="monitoring-assets-filter-type"
          >
            <option value="">{t('longTail.monitoring.MonitoringAssetsDashboard.allTypes')}</option>
            {typeOptions.map((type) => <option key={type} value={type}>{renderAssetType(type)}</option>)}
          </FilterSelect>
          <FilterSelect
            label={t('common:labels.status')}
            value={stateFilter ?? ''}
            onChange={(event) => setFilters({ state: event.target.value })}
            data-testid="monitoring-assets-filter-state"
          >
            <option value="">{t('longTail.monitoring.MonitoringAssetsDashboard.allStates')}</option>
            {(Object.keys(STATE_FILTERS) as StateFilter[])
              .filter((id) => id !== 'unconfigured' || showAll || stateFilter === id)
              .map((id) => <option key={id} value={id}>{t(/* i18n-dynamic */ STATE_FILTERS[id].labelKey)}</option>)}
          </FilterSelect>
        </div>

        {visible.length > 0 && (
          <ListSortSelect
            options={[
              { key: 'asset', label: t('longTail.monitoring.MonitoringAssetsDashboard.table.asset') },
              { key: 'ip', label: t('longTail.monitoring.MonitoringAssetsDashboard.ip') },
              { key: 'type', label: t('common:labels.type') },
              { key: 'overall', label: t('longTail.monitoring.MonitoringAssetsDashboard.table.overall') },
              { key: 'collection', label: t('longTail.monitoring.MonitoringAssetsDashboard.table.collection') },
            ]}
            {...sortSelectProps(sort, SORT_KEYS, (next) => setFilters({ sort: formatTableSort(next) }))}
            testId="monitoring-assets-sort"
            className="mb-0 mt-4 sm:hidden"
          />
        )}

        <ResponsiveTable
          className="mt-4"
          table={
            <table className="min-w-full divide-y">
              <thead className="bg-muted/40">
                <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  <SortableTh label={t('longTail.monitoring.MonitoringAssetsDashboard.table.asset')} {...sortHeader('asset')} />
                  <SortableTh label={t('longTail.monitoring.MonitoringAssetsDashboard.ip')} {...sortHeader('ip')} />
                  <SortableTh label={t('common:labels.type')} {...sortHeader('type')} />
                  <SortableTh label={t('longTail.monitoring.MonitoringAssetsDashboard.table.overall')} {...sortHeader('overall')} />
                  <th className="px-4 py-3 font-semibold">{t('longTail.monitoring.MonitoringAssetsDashboard.table.reachability')}</th>
                  <SortableTh label={t('longTail.monitoring.MonitoringAssetsDashboard.table.collection')} {...sortHeader('collection')} />
                  <th className="px-4 py-3 font-semibold">{t('longTail.monitoring.MonitoringAssetsDashboard.snmp')}</th>
                  <th className="px-4 py-3 font-semibold">{t('longTail.monitoring.MonitoringAssetsDashboard.networkChecks')}</th>
                  <th className="px-4 py-3 text-right font-semibold">{t('common:labels.actions')}</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {visible.length === 0 ? (
                  <tr>
                    <td colSpan={9} className="px-4 py-6 text-center text-sm text-muted-foreground">
                      {renderEmpty()}
                    </td>
                  </tr>
                ) : (
                  rows.map((asset) => (
                    <tr key={asset.id} className="transition hover:bg-muted/40">
                      <td className="px-4 py-3">
                        <div className="min-w-0">
                          <a href={`/devices/network/${asset.id}`} className="block truncate text-sm font-medium hover:underline">
                            {assetName(asset)}
                          </a>
                        </div>
                      </td>
                      <td className="px-4 py-3 text-sm font-mono">{asset.ipAddress || '—'}</td>
                      <td className="px-4 py-3 text-sm">{renderAssetType(asset.assetType)}</td>
                      <td className="px-4 py-3">{renderOverallBadge(asset)}</td>
                      <td className="px-4 py-3">{renderReachabilityCell(asset)}</td>
                      <td className="px-4 py-3">{renderCollectionCell(asset)}</td>
                      <td className="px-4 py-3">{renderSnmpCell(asset)}</td>
                      <td className="px-4 py-3 text-sm text-muted-foreground">
                        {asset.network.totalCount > 0
                          ? t('longTail.monitoring.MonitoringAssetsDashboard.activeRatio', { active: asset.network.activeCount, total: asset.network.totalCount })
                          : '—'}
                      </td>
                      <td className="px-4 py-3">{renderActions(asset)}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          }
          cards={
            visible.length === 0 ? (
              <DataCard>
                <div className="py-2 text-center text-sm text-muted-foreground">{renderEmpty()}</div>
              </DataCard>
            ) : (
              rows.map((asset) => (
                <DataCard key={asset.id}>
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <a href={`/devices/network/${asset.id}`} className="block truncate font-medium hover:underline">{assetName(asset)}</a>
                    </div>
                    {renderOverallBadge(asset)}
                  </div>
                  <div className="mt-3 space-y-2 border-t pt-3">
                    <CardField label={t('longTail.monitoring.MonitoringAssetsDashboard.ip')}>
                      <span className="font-mono text-sm">{asset.ipAddress || '—'}</span>
                    </CardField>
                    <CardField label={t('common:labels.type')}>
                      <span className="text-sm">{renderAssetType(asset.assetType)}</span>
                    </CardField>
                    <CardField label={t('longTail.monitoring.MonitoringAssetsDashboard.table.reachability')}>
                      {renderReachabilityCell(asset)}
                    </CardField>
                    <CardField label={t('longTail.monitoring.MonitoringAssetsDashboard.table.collection')}>
                      {renderCollectionCell(asset)}
                    </CardField>
                    <CardField label={t('longTail.monitoring.MonitoringAssetsDashboard.networkChecks')}>
                      <span className="text-sm text-muted-foreground">
                        {asset.network.totalCount > 0
                          ? t('longTail.monitoring.MonitoringAssetsDashboard.activeRatio', { active: asset.network.activeCount, total: asset.network.totalCount })
                          : '—'}
                      </span>
                    </CardField>
                    <div>
                      <span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{t('longTail.monitoring.MonitoringAssetsDashboard.snmp')}</span>
                      <div className="mt-1">{renderSnmpCell(asset)}</div>
                    </div>
                  </div>
                  <CardActions>{renderActions(asset)}</CardActions>
                </DataCard>
              ))
            )
          }
        />
      </div>
      </>
      )}
      </StateRegion>
    </div>
  );
}
