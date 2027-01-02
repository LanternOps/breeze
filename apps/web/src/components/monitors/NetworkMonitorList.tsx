import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw, Plus } from 'lucide-react';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { useLive } from '../../hooks/useLive';
import { useOrgScope } from '../../hooks/useOrgScope';
import NetworkCheckConversionBanner from './NetworkCheckConversionBanner';
import { navigateTo } from '@/lib/navigation';
import { usePermissions } from '@/lib/permissions';
import { runAction } from '../../lib/runAction';
import MonitorDetailModal from './MonitorDetailModal';
import { oneValuePerField, valueOfField } from '../patches/oneValueFilter';
import { LoadErrorState, LoadingState, NoMatchState, loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../shared/states';
import { EmptyState } from '../shared/EmptyState';
import { FilterBar, useListFilterHash } from '../shared/filter';
import { ObjectList, type ListQueryState, type ListSource, type ObjectAction } from '../shared/list';
import { OrgLoadFailedState } from '../shared/OrgLoadFailedState';
import { OrgRequiredState } from '../shared/OrgRequiredState';
import { CHECK_COLUMNS, checkedAssetName, networkCheckColumns, type CheckedAsset, type NetworkMonitor } from './networkCheckColumns';
import { CHECKS_HASH_PREFIX, CHECK_FILTER_VALUES, CHECK_LEGACY_KEYS, networkCheckFilterFields } from './networkCheckFilter';
import { useTranslation } from 'react-i18next';

type NetworkMonitorListProps = {
  assetId?: string | null;
  /** The asset was cleared here. */
  onClearAsset?: () => void;
  /** Only the checks at this site (#14512). */
  siteId?: string;
  /** Drops the site filter; offered when the site has nothing to show. */
  onClearSite?: () => void;
};

const NO_MONITORS: NetworkMonitor[] = [];

/** A check that runs for all organizations is its monitor's: the API runs none of those on request. */
const mayRunNow = (check: NetworkMonitor): boolean => check.orgId !== null;

export default function NetworkMonitorList({ assetId, onClearAsset, siteId, onClearSite }: NetworkMonitorListProps) {
  const { t } = useTranslation(['common', 'networkAssets']);
  const { currentOrgId, sites } = useOrgStore();
  const orgScope = useOrgScope();
  const { can } = usePermissions();
  const mayCheck = can('devices', 'execute');
  const mayCreate = can('alerts', 'write');
  // The last answer and the last failure, each with the question it is about.
  const [loaded, setLoaded] = useState<{ question: string; rows: NetworkMonitor[] } | null>(null);
  const [failed, setFailed] = useState<{ question: string; error: LoadError } | null>(null);
  const [detail, setDetail] = useState<{ check: NetworkMonitor; orgId: string | null } | null>(null);
  const [queueing, setQueueing] = useState<string | null>(null);
  const [checkedAssets, setCheckedAssets] = useState<ReadonlyMap<string, CheckedAsset>>(new Map());
  const [filterAssetId, setFilterAssetId] = useState<string | null>(assetId ?? null);

  const supports = useMemo(() => oneValuePerField(CHECK_FILTER_VALUES, t('longTail.monitors.NetworkMonitorList.filterNotHere')), [t]);
  const fields = useMemo(() => networkCheckFilterFields(t), [t]);
  const filterState = useListFilterHash({ hashPrefix: CHECKS_HASH_PREFIX, legacyKeys: CHECK_LEGACY_KEYS, supports });
  const filterType = valueOfField(filterState.filter, 'type');
  const filterStatus = valueOfField(filterState.filter, 'status');

  useEffect(() => {
    setFilterAssetId(assetId ?? null);
  }, [assetId]);
  // An open check belongs to the organization it was opened in.
  useEffect(() => setDetail(null), [currentOrgId]);

  // The checks are those of one organization, or of one asset, whose organization the API finds itself.
  const mayRead = orgScope.status !== 'empty' && (currentOrgId !== null || filterAssetId !== null);

  const params = new URLSearchParams();
  if (filterAssetId) params.set('assetId', filterAssetId);
  else if (currentOrgId) params.set('orgId', currentOrgId);
  if (siteId) params.set('siteId', siteId);
  if (filterType) params.set('monitorType', filterType);
  if (filterStatus) params.set('status', filterStatus);
  const query = params.toString();
  const question = `${currentOrgId}|${query}`;
  const reads = mayRead && filterState.ready && !filterState.held;

  // Only the newest read may answer, and rows read for another organization,
  // site or filter never stand in for these.
  const readSeq = useRef(0);
  const loadedQuestion = useRef<string | null>(null);
  loadedQuestion.current = loaded?.question ?? null;
  const fetchMonitors = useCallback(async () => {
    const seq = ++readSeq.current;
    if (!reads) return;
    // Rows that could not be read again say so until they could.
    if (loadedQuestion.current !== question) setFailed(null);
    try {
      // No page and no limit: the API sends every check that matches.
      const response = await fetchWithAuth(`/monitors?${query}`);
      const data = await response.json().catch(() => null);
      if (seq !== readSeq.current) return;
      if (!response.ok) throw loadErrorFromStatus(response.status, data);
      if (!Array.isArray(data?.data)) throw new Error('No list in the answer of /monitors');
      setLoaded({ question, rows: data.data });
      setFailed(null);
    } catch (err) {
      if (seq !== readSeq.current) return;
      const error = loadErrorFromThrown(err);
      if (error) setFailed({ question, error });
      // After a refusal nothing that was read before stays.
      if (error && !error.retryable) setLoaded(null);
    }
  }, [reads, query, question]);
  // A refresh after an action reads the list as it is by then, not as it was when the action started.
  const refetchMonitors = useRef(fetchMonitors);
  refetchMonitors.current = fetchMonitors;
  const live = useLive();
  const refreshAfterAction = useCallback(() => {
    if (live.current) void refetchMonitors.current();
  }, [live]);

  useEffect(() => {
    void fetchMonitors();
  }, [fetchMonitors]);

  const answered = loaded?.question === question;
  const monitors = answered ? loaded.rows : NO_MONITORS;
  const loadError = failed?.question === question ? failed.error : null;

  // The checks carry the id of their asset only. Its name and site come from the
  // assets of the organization; without them the row still opens the asset.
  const checksAssets = monitors.some((monitor) => monitor.assetId !== null);
  useEffect(() => {
    if (!checksAssets || !currentOrgId) return;
    let live = true;
    void (async () => {
      const params = new URLSearchParams({ orgId: currentOrgId, includeUnconfigured: 'true' });
      const response = await fetchWithAuth(`/monitoring/assets?${params.toString()}`);
      const body = response.ok ? await response.json() : null;
      if (live && Array.isArray(body?.data)) setCheckedAssets(new Map((body.data as CheckedAsset[]).map((asset) => [asset.id, asset])));
    })().catch(() => undefined);
    return () => { live = false; };
  }, [checksAssets, currentOrgId]);

  const openDetail = useCallback((check: NetworkMonitor) => setDetail({ check, orgId: currentOrgId }), [currentOrgId]);
  const columns = useMemo(
    () => networkCheckColumns({ t, assets: checkedAssets, sites: sites ?? [], onOpen: openDetail }),
    [t, checkedAssets, sites, openDetail],
  );

  // The server has applied the type and the status; the search is over all rows it sent.
  const matches = useCallback((check: NetworkMonitor, { search }: ListQueryState) => {
    const needle = search.trim().toLowerCase();
    return needle === '' || [check.name, check.target, check.assetId && checkedAssetName(checkedAssets.get(check.assetId))]
      .some((text) => text?.toLowerCase().includes(needle));
  }, [checkedAssets]);

  const targetOf = (ids: string[]) => monitors.find(({ id }) => id === ids[0]);
  const actions: ObjectAction<NetworkMonitor, never>[] = [
    {
      id: 'check',
      label: t('longTail.monitors.NetworkMonitorList.actions.runCheckNow'),
      accessibleName: (check) => t('longTail.monitors.NetworkMonitorList.actions.runCheckNowNamed', { name: check.name }),
      permission: 'devices:execute',
      primary: true,
      surfaces: ['row'],
      visibleFor: mayRunNow,
      appliesTo: (check) => (queueing === check.id ? { reason: t('states.processing') } : true),
      run: async (targets) => {
        const check = targets.mode === 'ids' ? targetOf(targets.ids) : undefined;
        if (!check) return;
        setQueueing(check.id);
        try {
          await runAction({
            request: () => fetchWithAuth(`/monitors/${check.id}/check`, { method: 'POST' }),
            successMessage: t('longTail.monitors.NetworkMonitorList.messages.checkQueued'),
            errorFallback: t('longTail.monitors.NetworkMonitorList.errors.triggerCheck'),
          });
          setTimeout(refreshAfterAction, 3000);
        } finally {
          setQueueing(null);
        }
      },
    },
    {
      id: 'details',
      label: t('longTail.monitors.NetworkMonitorList.actions.viewDetails'),
      surfaces: ['row'],
      appliesTo: () => true,
      run: async (targets) => {
        const check = targets.mode === 'ids' ? targetOf(targets.ids) : undefined;
        if (check) openDetail(check);
      },
    },
  ];

  const newCheck = () => void navigateTo(`/alerts/monitors/new#kind=network_check${filterAssetId ? `&assetId=${encodeURIComponent(filterAssetId)}` : ''}`);

  if (!mayRead) {
    if (orgScope.status === 'error') return <OrgLoadFailedState error={orgScope.error} />;
    if (orgScope.status === 'loading') {
      return <LoadingState layout="block" label={t('longTail.monitors.NetworkMonitorList.loading')} testId="network-monitors-loading" />;
    }
    return <OrgRequiredState description={t('networkAssets:pages.chooseOrgForTab')} />;
  }

  // The server leaves out what does not match, so no row at all can be the filter's doing. With
  // another filter set, the site alone is not why the list is empty.
  const narrowed = filterType !== null || filterStatus !== null || filterState.search !== '';
  const otherFilters = narrowed || filterAssetId !== null;
  const empty = siteId ? (
    <EmptyState
      size="sm"
      testId="network-monitors-site-empty"
      title={otherFilters
        ? t('longTail.monitors.NetworkMonitorList.emptySite.filteredTitle')
        : t('longTail.monitors.NetworkMonitorList.emptySite.title')}
      description={otherFilters ? undefined : t('longTail.monitors.NetworkMonitorList.emptySite.hint')}
      action={onClearSite && (
        <button type="button" onClick={onClearSite} className="rounded-md border px-3 text-sm font-medium hover:bg-muted">
          {t('shared.siteScope.remove')}
        </button>
      )}
    />
  ) : narrowed ? (
    <NoMatchState object={t('stateParts.objects.networkChecks')} testId="network-monitors-no-match" onClearFilters={filterState.clearFilters} />
  ) : (
    <EmptyState
      size="sm"
      testId="network-monitors-empty"
      title={t('longTail.monitors.NetworkMonitorList.empty.prefix')}
      action={mayCreate && (
        <button type="button" onClick={newCheck} className="text-sm text-primary underline-offset-2 hover:underline">
          {t('longTail.monitors.NetworkMonitorList.empty.action')}
        </button>
      )}
    />
  );

  const failure = loadError && (
    <LoadErrorState
      error={loadError}
      onRetry={() => void fetchMonitors()}
      title={t('longTail.monitors.NetworkMonitorList.errors.fetchMonitors')}
      testId="network-monitors-load-error"
    />
  );
  const source: ListSource<NetworkMonitor, never> = {
    kind: 'static', whole: true, rows: monitors, supports, matches,
    loading: !answered,
    error: answered ? null : loadError,
    staleError: answered ? loadError : null,
    onRetry: fetchMonitors,
  };

  return (
    <div className="space-y-4">
      {/* Counts and converts the whole organization, so not beside a list narrowed to one asset or site. */}
      {currentOrgId && !filterAssetId && !siteId && (
        <NetworkCheckConversionBanner key={currentOrgId} orgId={currentOrgId} onConverted={refreshAfterAction} />
      )}
      {filterAssetId && (
        <div className="flex items-center justify-between rounded-md border bg-muted/20 px-4 py-2 text-sm">
          <span className="text-muted-foreground">{t('longTail.monitors.NetworkMonitorList.assetFilter')}</span>
          <button
            type="button"
            onClick={() => {
              setFilterAssetId(null);
              onClearAsset?.();
            }}
            className="text-primary underline-offset-2 hover:underline"
          >
            {t('common:actions.clear')}
          </button>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-end gap-2">
        <button
          type="button"
          onClick={() => void fetchMonitors()}
          className="flex h-9 items-center gap-2 rounded-md border px-3 text-sm text-muted-foreground hover:text-foreground"
        >
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          {t('common:actions.refresh')}
        </button>
        {/* For all checks the head of the page has this button. */}
        {mayCreate && filterAssetId && (
          <button
            type="button"
            onClick={newCheck}
            className="flex h-9 items-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90"
          >
            <Plus className="h-4 w-4" aria-hidden="true" />
            {t('longTail.monitors.NetworkMonitorList.actions.newCheck')}
          </button>
        )}
      </div>

      <ObjectList<NetworkMonitor, never>
        listId="network-checks"
        hashPrefix={CHECKS_HASH_PREFIX}
        label={t('longTail.monitors.NetworkMonitorList.regionLabel')}
        object={t('stateParts.objects.networkChecks')}
        columns={columns}
        defaultColumns={CHECK_COLUMNS}
        source={source}
        sourceKey={JSON.stringify([currentOrgId, filterAssetId, siteId ?? null])}
        filterState={filterState}
        getRowId={(check) => check.id}
        getRowLabel={(check) => check.name}
        rowSelection={false}
        actions={actions}
        toolbar={(list) => (
          <FilterBar
            state={list}
            fields={fields}
            supports={supports}
            advanced={false}
            search={{ scope: t('longTail.monitors.NetworkMonitorList.searchPlaceholder'), wait: false }}
            testId="network-checks-filter"
          />
        )}
        states={{ empty, error: failure, timeout: failure, forbidden: failure }}
        testId="network-checks"
      />

      {detail && detail.orgId === currentOrgId && (
        <MonitorDetailModal
          monitorId={detail.check.id}
          mayCheck={mayCheck && mayRunNow(detail.check)}
          onClose={() => setDetail(null)}
          onUpdated={refreshAfterAction}
        />
      )}
    </div>
  );
}
