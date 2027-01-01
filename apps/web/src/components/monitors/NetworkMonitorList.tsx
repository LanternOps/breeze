import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  Globe,
  Network,
  Wifi,
  Server,
  CheckCircle,
  XCircle,
  AlertTriangle,
  HelpCircle,
  RefreshCw,
  Plus,
  Settings,
  Play,
  Loader2
} from 'lucide-react';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import { useLive } from '../../hooks/useLive';
import { useOrgScope } from '../../hooks/useOrgScope';
import NetworkCheckConversionBanner from './NetworkCheckConversionBanner';
import { navigateTo } from '@/lib/navigation';
import { ActionError, runAction } from '../../lib/runAction';
import MonitorDetailModal from './MonitorDetailModal';
import { showToast } from '../shared/Toast';
import { LoadErrorState, LoadingState, MissingValue, NoMatchState, StateRegion, loadErrorFromStatus, loadErrorFromThrown, type LoadError } from '../shared/states';
import { EmptyState } from '../shared/EmptyState';
import { OrgLoadFailedState } from '../shared/OrgLoadFailedState';
import { OrgRequiredState } from '../shared/OrgRequiredState';
import { EntityLink } from '../shared/EntityLink';
import { FilterSelect } from '../shared/FilterSelect';
import { formatLastSeen } from '../../lib/formatTime';
import { formatInterval } from '../../lib/timeFormat';
import { useMonitoringFilters } from '../monitoring/useMonitoringFilters';
import { useTranslation } from 'react-i18next';

type NetworkMonitor = {
  id: string;
  orgId: string;
  assetId: string | null;
  name: string;
  monitorType: string;
  target: string;
  config: Record<string, unknown>;
  pollingInterval: number;
  timeout: number;
  isActive: boolean;
  lastChecked: string | null;
  lastStatus: string;
  lastResponseMs: number | null;
  lastError: string | null;
  consecutiveFailures: number;
  createdAt: string;
  updatedAt: string;
  managedByMonitorId: string | null;
  retiredAt: string | null;
};

const typeIcons: Record<string, typeof Activity> = {
  icmp_ping: Wifi,
  tcp_port: Server,
  http_check: Globe,
  dns_check: Network
};

const typeLabelKeys: Record<string, string> = {
  icmp_ping: 'longTail.monitors.NetworkMonitorList.types.icmpPing',
  tcp_port: 'longTail.monitors.NetworkMonitorList.types.tcpPort',
  http_check: 'longTail.monitors.NetworkMonitorList.types.httpCheck',
  dns_check: 'longTail.monitors.NetworkMonitorList.types.dnsCheck'
};

const statusConfig: Record<string, { icon: typeof CheckCircle; color: string; labelKey: string }> = {
  online: { icon: CheckCircle, color: 'text-green-600 bg-green-500/20 border-green-500/40', labelKey: 'common:states.online' },
  offline: { icon: XCircle, color: 'text-red-600 bg-red-500/20 border-red-500/40', labelKey: 'common:states.offline' },
  degraded: { icon: AlertTriangle, color: 'text-yellow-600 bg-yellow-500/20 border-yellow-500/40', labelKey: 'longTail.monitors.NetworkMonitorList.status.degraded' },
  unknown: { icon: HelpCircle, color: 'text-muted-foreground bg-muted border-muted', labelKey: 'common:states.unknown' }
};

/** What a check's row says about the asset it checks. */
type CheckedAsset = { id: string; label?: string | null; hostname: string | null; ipAddress: string | null; siteId: string | null };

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

export default function NetworkMonitorList({ assetId, onClearAsset, siteId, onClearSite }: NetworkMonitorListProps) {
  const { t } = useTranslation(['common', 'networkAssets']);
  const { currentOrgId, sites } = useOrgStore();
  const orgScope = useOrgScope();
  // The rows of the last read that answered, and the question it answered. Null until one did.
  const [loaded, setLoaded] = useState<{ query: string; rows: NetworkMonitor[] } | null>(null);
  const monitors = loaded?.rows ?? NO_MONITORS;
  const [loadError, setLoadError] = useState<LoadError | null>(null);
  const [detailMonitorId, setDetailMonitorId] = useState<string | null>(null);
  const [actionLoading, setActionLoading] = useState<string | null>(null);
  const [filters, setFilters] = useMonitoringFilters();
  const filterType = filters.checkType && Object.hasOwn(typeLabelKeys, filters.checkType) ? filters.checkType : '';
  const filterStatus = filters.checkStatus && Object.hasOwn(statusConfig, filters.checkStatus) ? filters.checkStatus : '';
  const [checkedAssets, setCheckedAssets] = useState<ReadonlyMap<string, CheckedAsset>>(new Map());
  const [filterAssetId, setFilterAssetId] = useState<string | null>(assetId ?? null);

  useEffect(() => {
    setFilterAssetId(assetId ?? null);
  }, [assetId]);

  // The site can be dropped while a read for it is in flight: only the newest
  // read may answer, and rows read for one organization or site never stand in for another's.
  const readSeq = useRef(0);
  const rowsScope = useRef(`${currentOrgId}|${siteId}`);

  // The checks are those of one organization, or of one asset, whose organization the API finds itself.
  const mayRead = orgScope.status !== 'empty' && (currentOrgId !== null || filterAssetId !== null);

  const fetchMonitors = useCallback(async () => {
    const seq = ++readSeq.current;
    if (!mayRead) {
      setLoaded(null);
      setLoadError(null);
      return;
    }
    const rowsFor = `${currentOrgId}|${siteId}`;
    if (rowsScope.current !== rowsFor) {
      rowsScope.current = rowsFor;
      setLoaded(null);
    }
    setLoadError(null);
    const params = new URLSearchParams();
    if (filterAssetId) params.set('assetId', filterAssetId);
    else if (currentOrgId) params.set('orgId', currentOrgId);
    if (siteId) params.set('siteId', siteId);
    if (filterType) params.set('monitorType', filterType);
    if (filterStatus) params.set('status', filterStatus);
    const qs = params.toString();
    try {
      const response = await fetchWithAuth(`/monitors${qs ? `?${qs}` : ''}`);
      const data = await response.json().catch(() => null);
      if (seq !== readSeq.current) return;
      if (!response.ok) throw loadErrorFromStatus(response.status, data);
      if (!Array.isArray(data?.data)) throw new Error('No list in the answer of /monitors');
      setLoaded({ query: qs, rows: data.data });
    } catch (err) {
      if (seq !== readSeq.current) return;
      setLoadError(loadErrorFromThrown(err));
      // A failed refresh keeps its rows; the rows of another filter do not answer this one.
      setLoaded((prev) => (prev?.query === qs ? prev : null));
    }
  }, [mayRead, filterAssetId, currentOrgId, siteId, filterType, filterStatus]);
  // A refresh after an action reads the list as it is by then, not as it was when the action started.
  const refetchMonitors = useRef(fetchMonitors);
  refetchMonitors.current = fetchMonitors;
  const live = useLive();
  const refreshAfterAction = useCallback(() => {
    if (live.current) void refetchMonitors.current();
  }, [live]);

  useEffect(() => {
    fetchMonitors();
  }, [fetchMonitors]);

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

  const renderAsset = (assetId: string | null) => {
    if (!assetId) return <MissingValue reason="none" />;
    const asset = checkedAssets.get(assetId);
    const site = asset?.siteId ? sites.find((entry) => entry.id === asset.siteId) : undefined;
    return (
      <div className="min-w-0">
        <EntityLink
          kind="networkDevice"
          id={assetId}
          name={asset?.label || asset?.hostname || asset?.ipAddress || t('longTail.monitors.NetworkMonitorList.openAsset')}
        />
        {site && <div className="text-xs"><EntityLink kind="site" id={site.id} name={site.name} tone="muted" /></div>}
      </div>
    );
  };

  const handleCheck = async (monitorId: string) => {
    setActionLoading(monitorId);
    try {
      await runAction({
        request: () => fetchWithAuth(`/monitors/${monitorId}/check`, { method: 'POST' }),
        successMessage: t('longTail.monitors.NetworkMonitorList.messages.checkQueued'),
        errorFallback: t('longTail.monitors.NetworkMonitorList.errors.triggerCheck')
      });
      setTimeout(refreshAfterAction, 3000);
    } catch (err) {
      if (err instanceof ActionError && err.status === 401) return;
      if (!(err instanceof ActionError)) showToast({ type: 'error', message: t('longTail.monitors.NetworkMonitorList.errors.triggerCheck') });
    } finally {
      setActionLoading(null);
    }
  };

  // With another filter set, the site alone is not why the list is empty.
  const otherFilters = Boolean(filterType || filterStatus || filterAssetId);

  const newCheck = () => void navigateTo(`/alerts/monitors/new#kind=network_check${filterAssetId ? `&assetId=${encodeURIComponent(filterAssetId)}` : ''}`);

  if (!mayRead) {
    if (orgScope.status === 'error') return <OrgLoadFailedState error={orgScope.error} />;
    if (orgScope.status === 'loading') {
      return <LoadingState layout="block" label={t('longTail.monitors.NetworkMonitorList.loading')} testId="network-monitors-loading" />;
    }
    return <OrgRequiredState description={t('networkAssets:pages.chooseOrgForTab')} />;
  }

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

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <FilterSelect
            label={t('common:labels.type')}
            value={filterType}
            onChange={(e) => setFilters({ checkType: e.target.value })}
          >
            <option value="">{t('longTail.monitors.NetworkMonitorList.filters.allTypes')}</option>
            {Object.entries(typeLabelKeys).map(([type, labelKey]) => <option key={type} value={type}>{t(/* i18n-dynamic */ labelKey)}</option>)}
          </FilterSelect>
          <FilterSelect
            label={t('common:labels.status')}
            value={filterStatus}
            onChange={(e) => setFilters({ checkStatus: e.target.value })}
          >
            <option value="">{t('longTail.monitors.NetworkMonitorList.filters.allStatus')}</option>
            {Object.entries(statusConfig).map(([status, { labelKey }]) => <option key={status} value={status}>{t(/* i18n-dynamic */ labelKey)}</option>)}
          </FilterSelect>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={fetchMonitors}
            className="flex h-9 items-center gap-2 rounded-md border px-3 text-sm text-muted-foreground hover:text-foreground"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            {t('common:actions.refresh')}
          </button>
          <button
            type="button"
            onClick={newCheck}
            className="flex h-9 items-center gap-2 rounded-md bg-primary px-4 text-sm font-medium text-primary-foreground hover:opacity-90"
          >
            <Plus className="h-4 w-4" />
            {t('longTail.monitors.NetworkMonitorList.actions.newCheck')}
          </button>
        </div>
      </div>

      <StateRegion label={t('longTail.monitors.NetworkMonitorList.regionLabel')} className="space-y-4">
      {loadError && (
        <LoadErrorState
          error={loadError}
          onRetry={() => void fetchMonitors()}
          title={t('longTail.monitors.NetworkMonitorList.errors.fetchMonitors')}
          testId="network-monitors-load-error"
        />
      )}
      {(loaded || !loadError) && (
      <div className="overflow-x-auto rounded-md border">
        <table className="min-w-full divide-y">
          <thead className="bg-muted/40">
            <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
              <th className="px-4 py-3">{t('common:labels.name')}</th>
              <th className="px-4 py-3">{t('common:labels.type')}</th>
              <th className="px-4 py-3">{t('longTail.monitors.NetworkMonitorList.headers.asset')}</th>
              <th className="px-4 py-3">{t('longTail.monitors.NetworkMonitorList.headers.target')}</th>
              <th className="px-4 py-3">{t('longTail.monitors.NetworkMonitorList.headers.monitor')}</th>
              <th className="px-4 py-3">{t('common:labels.status')}</th>
              <th className="px-4 py-3">{t('longTail.monitors.NetworkMonitorList.headers.response')}</th>
              <th className="px-4 py-3">{t('longTail.monitors.NetworkMonitorList.headers.interval')}</th>
              <th className="px-4 py-3">{t('longTail.monitors.NetworkMonitorList.headers.lastChecked')}</th>
              <th className="px-4 py-3 text-right">{t('common:labels.actions')}</th>
            </tr>
          </thead>
          <tbody className="divide-y">
            {!loaded ? (
              <tr>
                <td colSpan={10} className="px-4 py-6 text-center text-sm text-muted-foreground">{t('longTail.monitors.NetworkMonitorList.loading')}</td>
              </tr>
            ) : monitors.length === 0 && siteId ? (
              // Under a site filter an empty list is about the site.
                <tr>
                  <td colSpan={10}>
                    <EmptyState
                      size="sm"
                      variant="plain"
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
                  </td>
                </tr>
            ) : monitors.length === 0 && (filterType || filterStatus) ? (
              <tr>
                <td colSpan={10}>
                  <NoMatchState
                    object={t('stateParts.objects.networkChecks')}
                    size="sm"
                    variant="plain"
                    testId="network-monitors-no-match"
                    onClearFilters={() => setFilters({ checkType: '', checkStatus: '' })}
                  />
                </td>
              </tr>
            ) : monitors.length === 0 ? (
              <tr>
                <td colSpan={10} className="px-4 py-6 text-center text-sm text-muted-foreground">
                  {t('longTail.monitors.NetworkMonitorList.empty.prefix')}{' '}
                  <button
                    type="button"
                    onClick={newCheck}
                    className="text-primary underline-offset-2 hover:underline"
                  >
                    {t('longTail.monitors.NetworkMonitorList.empty.action')}
                  </button>
                </td>
              </tr>
            ) : (
              monitors.map((monitor) => {
                const TypeIcon = typeIcons[monitor.monitorType] ?? Activity;
                const sc = statusConfig[monitor.lastStatus] ?? statusConfig.unknown;
                const StatusIcon = sc.icon;
                const isLoadingAction = actionLoading === monitor.id;

                return (
                  <tr
                    key={monitor.id}
                    className={`transition hover:bg-muted/40 ${!monitor.isActive ? 'opacity-60' : ''}`}
                  >
                    <td className="px-4 py-3">
                      <button
                        type="button"
                        onClick={() => setDetailMonitorId(monitor.id)}
                        className="text-sm font-medium text-primary hover:underline text-left"
                      >
                        {monitor.name}
                      </button>
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex items-center gap-1.5">
                        <TypeIcon className="h-3.5 w-3.5 text-muted-foreground" />
                        <span className="text-sm">{typeLabelKeys[monitor.monitorType] ? t(/* i18n-dynamic */ typeLabelKeys[monitor.monitorType]) : monitor.monitorType}</span>
                      </div>
                    </td>
                    <td className="max-w-[200px] px-4 py-3 text-sm">{renderAsset(monitor.assetId)}</td>
                    <td className="px-4 py-3 text-sm font-mono text-muted-foreground max-w-[200px] truncate" title={monitor.target}>
                      {monitor.target}
                    </td>
                    <td className="px-4 py-3 text-sm">
                      {monitor.managedByMonitorId
                        ? <a data-testid="network-check-open-monitor" href={`/alerts/monitors/${monitor.managedByMonitorId}`} className="text-primary hover:underline">{t('longTail.monitors.NetworkMonitorList.headers.openMonitor')}</a>
                        : <span data-testid="network-check-not-converted" className="rounded-full bg-warning/15 px-2 py-0.5 text-xs">{t('longTail.monitors.NetworkMonitorList.notConverted')}</span>}
                    </td>
                    <td className="px-4 py-3">
                      <span className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium ${sc.color}`}>
                        <StatusIcon className="h-3 w-3" />
                        {t(/* i18n-dynamic */ sc.labelKey)}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-sm text-muted-foreground">
                      {monitor.lastResponseMs != null ? `${Math.round(monitor.lastResponseMs)}ms` : '—'}
                    </td>
                    <td className="px-4 py-3 text-sm text-muted-foreground">
                      {formatInterval(monitor.pollingInterval)}
                    </td>
                    <td className="px-4 py-3 text-xs text-muted-foreground">
                      {monitor.lastChecked ? formatLastSeen(monitor.lastChecked) : t('longTail.monitors.NetworkMonitorList.time.never')}
                    </td>
                    <td className="px-4 py-3">
                      <div className="flex items-center justify-end gap-1">
                        <button
                          type="button"
                          onClick={() => handleCheck(monitor.id)}
                          disabled={isLoadingAction}
                          className="flex h-8 w-8 items-center justify-center rounded-md border hover:bg-muted disabled:opacity-50"
                          title={t('longTail.monitors.NetworkMonitorList.actions.runCheckNow')}
                        >
                          {isLoadingAction ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
                        </button>
                        <button
                          type="button"
                          onClick={() => setDetailMonitorId(monitor.id)}
                          className="flex h-8 w-8 items-center justify-center rounded-md border hover:bg-muted"
                          title={t('longTail.monitors.NetworkMonitorList.actions.viewDetails')}
                        >
                          <Settings className="h-4 w-4" />
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
      )}
      </StateRegion>

      {detailMonitorId && (
        <MonitorDetailModal
          monitorId={detailMonitorId}
          onClose={() => setDetailMonitorId(null)}
          onUpdated={refreshAfterAction}
        />
      )}
    </div>
  );
}
