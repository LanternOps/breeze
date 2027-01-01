// The Assets tab of Monitoring: the shared list of network assets, starting
// with the monitored ones of the chosen organization, or of all of them.
import '@/lib/i18n';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { SNMP_ATTENTION_STATES, type FilterCondition, type FilterConditionGroup } from '@breeze/shared';
import { useOrgScope } from '@/hooks/useOrgScope';
import { navigateTo } from '@/lib/navigation';
import { useOrgStore } from '@/stores/orgStore';
import { buildDetailHash } from '../devices/networkDevice/settings/settingsHash';
import { MONITORING_LEGACY_KEYS, MONITORING_LEGACY_SORTS } from '../networkAssets/legacyAssetKeys';
import NetworkAssetFilterBar from '../networkAssets/NetworkAssetFilterBar';
import type { NetworkAssetFilterChoices } from '../networkAssets/networkAssetFilters';
import NetworkAssetListView, { type AssetTile } from '../networkAssets/NetworkAssetListView';
import { networkAssetSource, networkAssetSupports, useNetworkAssetSummary } from '../networkAssets/networkAssetSource';
import { EmptyState } from '../shared/EmptyState';
import { useListFilterHash } from '../shared/filter/useListFilterHash';
import { OrgLoadFailedState } from '../shared/OrgLoadFailedState';
import { OrgRequiredState } from '../shared/OrgRequiredState';
import { LoadingState } from '../shared/states';
import { MONITORING_DEFAULT_SORT } from './monitoringHash';
import { useMonitoringFilters } from './useMonitoringFilters';

const settingsHref = (assetId: string) => `/devices/network/${assetId}#${buildDetailHash('overview', 'monitoring')}`;

const only = (condition: FilterCondition): FilterConditionGroup => ({ operator: 'AND', conditions: [condition] });
/** What each tile counts, in the form an old `state=` address gets, so that its tile shows as pressed. */
const TILE_FILTERS = {
  configured: only({ field: 'monitoring', operator: 'in', value: ['active', 'paused'] }),
  active: only({ field: 'monitoring', operator: 'equals', value: 'active' }),
  paused: only({ field: 'monitoring', operator: 'equals', value: 'paused' }),
  attention: only({ field: 'collection', operator: 'in', value: [...SNMP_ATTENTION_STATES] }),
};

const BUTTON = 'h-9 rounded-md border px-3 text-sm font-medium hover:bg-muted';

interface Props {
  initialAssetId?: string | null;
  onOpenChecks?: () => void;
  /** Only the assets at this site (#14512). */
  siteId?: string;
  /** Drops the site filter; offered when the site has nothing to show. */
  onClearSite?: () => void;
}

export default function MonitoringAssetsDashboard({ initialAssetId, ...props }: Props) {
  const { t } = useTranslation('common');
  const scope = useOrgScope();

  // `?assetId=` opened an editor on this page once; the asset's settings took its place.
  useEffect(() => {
    if (initialAssetId) void navigateTo(settingsHref(initialAssetId), { replace: true });
  }, [initialAssetId]);

  if (scope.status === 'error') return <OrgLoadFailedState error={scope.error} />;
  if (scope.status === 'empty') {
    return <OrgRequiredState description={t('longTail.monitoring.MonitoringAssetsDashboard.needsOrgSelection')} />;
  }
  if (scope.status === 'loading') {
    return <LoadingState layout="block" label={t('longTail.monitoring.MonitoringAssetsDashboard.loadingAssets')} testId="monitoring-assets-loading" />;
  }
  return <MonitoringAssetList orgId={scope.orgId} {...props} />;
}

function MonitoringAssetList({ orgId, siteId, onOpenChecks, onClearSite }: Omit<Props, 'initialAssetId'> & {
  /** Null for All organizations. */
  orgId: string | null;
}) {
  const { t } = useTranslation(['networkAssets', 'common']);
  const [{ all }, setView] = useMonitoringFilters();
  const showAll = all === '1';
  const allOrgs = orgId === null;
  const organizations = useOrgStore((s) => s.organizations);
  const filterState = useListFilterHash({ legacyKeys: MONITORING_LEGACY_KEYS, supports: networkAssetSupports });

  // `refreshToken` reads rows and numbers again in place; another `attempt` draws the list anew, so that a failure shows.
  const [refreshToken, setRefreshToken] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const onChanged = useCallback(() => setRefreshToken((n) => n + 1), []);

  const summary = useNetworkAssetSummary({ orgId, siteId: siteId ?? null, refreshToken });
  const retryNumbers = useRef<() => void>(() => undefined);
  retryNumbers.current = () => {
    if (summary.error && !summary.loading) summary.reload();
  };

  const source = useMemo(() => {
    const read = networkAssetSource({ orgId, siteId: siteId ?? null, ...(showAll ? {} : { monitored: true as const }) });
    return {
      ...read,
      // The list has a Retry and the numbers have none: once the rows are there, numbers that failed are asked for again.
      load: async (...args: Parameters<typeof read.load>) => {
        const page = await read.load(...args);
        retryNumbers.current();
        return page;
      },
    };
  }, [orgId, siteId, showAll]);

  const numbers = summary.data?.monitoring;
  const tile = (id: keyof typeof TILE_FILTERS, label: string): AssetTile => ({
    id,
    label,
    // After a read that failed the last numbers are not those of the list.
    count: summary.error ? null : (numbers?.[id] ?? null),
    loading: summary.loading,
    filter: TILE_FILTERS[id],
  });

  const choices = useMemo<NetworkAssetFilterChoices>(() => ({
    organizations: allOrgs ? organizations.map(({ id, name }) => ({ id, name })) : null,
    sites: summary.data?.sites.map(({ id, name, orgName }) => ({ id, name, ...(allOrgs ? { orgName } : {}) })) ?? [],
    profiles: allOrgs ? null : (summary.data?.profiles.map(({ id, name, count }) => ({ id, name, count })) ?? []),
    networks: summary.data?.networks.map(({ cidr, orgName }) => ({ cidr, ...(allOrgs ? { orgName } : {}) })) ?? [],
  }), [summary.data, allOrgs, organizations]);

  const empty = siteId ? (
    <EmptyState
      testId="monitoring-assets-site-empty"
      title={showAll
        ? t('common:longTail.monitoring.MonitoringAssetsDashboard.emptySite.allTitle')
        : t('common:longTail.monitoring.MonitoringAssetsDashboard.emptySite.monitoredTitle')}
      description={showAll ? undefined : t('common:longTail.monitoring.MonitoringAssetsDashboard.emptySite.monitoredHint')}
      action={onClearSite && (
        <button type="button" onClick={onClearSite} className={BUTTON}>{t('common:shared.siteScope.remove')}</button>
      )}
    />
  ) : (
    <EmptyState
      testId="monitoring-assets-empty"
      title={showAll ? t('networkAssets:pages.emptyDiscovery') : t('networkAssets:pages.emptyMonitoring')}
    />
  );

  const view = (id: 'monitored' | 'all', label: string) => {
    const on = showAll === (id === 'all');
    return (
      <button
        type="button"
        aria-pressed={on}
        onClick={() => setView({ all: id === 'all' ? '1' : '' })}
        className={`${BUTTON} ${on ? 'border-primary bg-primary/10 text-primary' : 'text-muted-foreground'}`}
        data-testid={`monitoring-assets-show-${id}`}
      >
        {label}
      </button>
    );
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <div role="group" aria-label={t('networkAssets:tableLabel')} className="flex items-center gap-2">
          {view('monitored', t('networkAssets:pages.monitored'))}
          {view('all', t('networkAssets:pages.allDiscovered'))}
        </div>
        {onOpenChecks && (
          <button type="button" onClick={onOpenChecks} className={BUTTON} data-testid="monitoring-assets-open-checks">
            {t('common:longTail.monitoring.MonitoringAssetsDashboard.manageNetworkChecks')}
          </button>
        )}
        <button
          type="button"
          onClick={() => {
            onChanged();
            setAttempt((n) => n + 1);
          }}
          className="ml-auto flex h-9 items-center gap-2 rounded-md border px-3 text-sm text-muted-foreground hover:text-foreground"
          data-testid="monitoring-assets-refresh"
        >
          <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
          {t('common:actions.refresh')}
        </button>
      </div>

      <NetworkAssetListView
        key={attempt}
        page="monitoring"
        listId="network-assets.monitoring"
        source={source}
        sourceKey={JSON.stringify([orgId, siteId ?? null, showAll])}
        defaultSort={MONITORING_DEFAULT_SORT}
        legacySortKeys={MONITORING_LEGACY_SORTS}
        filterState={filterState}
        tiles={[
          tile('configured', t('networkAssets:tiles.configured')),
          tile('active', t('networkAssets:tiles.active')),
          tile('paused', t('networkAssets:tiles.paused')),
          tile('attention', t('networkAssets:tiles.attention')),
        ]}
        filterBar={(
          <NetworkAssetFilterBar
            state={filterState}
            supports={networkAssetSupports}
            choices={choices}
            namesState={summary.data ? 'known' : summary.error ? 'failed' : 'loading'}
          />
        )}
        onChanged={onChanged}
        refreshToken={refreshToken}
        states={{ empty }}
      />
    </div>
  );
}
