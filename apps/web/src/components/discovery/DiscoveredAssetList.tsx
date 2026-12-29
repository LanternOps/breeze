// The Assets tab of Discovery: the shared network asset list with the numbers,
// the filter bar and the bulk decisions of this page.
import '@/lib/i18n';
import { useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { FilterConditionGroup, NetworkAssetSummary } from '@breeze/shared';
import { useOrgScope } from '@/hooks/useOrgScope';
import { useOrgStore } from '@/stores/orgStore';
import { ApproveSeveralDialog, useApproveSeveral } from '../networkAssets/ApproveSeveralDialog';
import { typeConfig } from '../networkAssets/assetTypes';
import { DISCOVERY_LEGACY_KEYS, DISCOVERY_LEGACY_SORTS } from '../networkAssets/legacyAssetKeys';
import { networkAssetBulkActions } from '../networkAssets/networkAssetBulkActions';
import NetworkAssetFilterBar from '../networkAssets/NetworkAssetFilterBar';
import type { NetworkAssetFilterChoices } from '../networkAssets/networkAssetFilters';
import NetworkAssetListView, { type AssetTile } from '../networkAssets/NetworkAssetListView';
import { networkAssetSource, networkAssetSupports, useNetworkAssetSummary } from '../networkAssets/networkAssetSource';
import { EmptyState } from '../shared/EmptyState';
import { isGroup } from '../shared/filter/filterGroup';
import { useListFilterHash, type ListFilterHashState } from '../shared/filter/useListFilterHash';
import HashLink from '../shared/HashLink';
import type { ListSort } from '../shared/list/parts';
import { formatDiscoveryHash } from './discoveryHash';
import type { ProfileNamesState } from './profileNames';

// Exported again for the files that import them from here; they live in
// ../networkAssets/assetTypes and ./networkTypes.
export { approvalStatusConfig, mapAsset, toDetail, typeConfig } from '../networkAssets/assetTypes';
export type {
  ApiDiscoveryAsset,
  DiscoveredAsset,
  DiscoveredAssetApprovalStatus,
  DiscoveredAssetType,
  OpenPortEntry,
} from '../networkAssets/assetTypes';
export type { DiscoveredAssetTypeSource } from './networkTypes';

const HASH_PREFIX = 'assets';
const NEWEST_FIRST: ListSort = { key: 'lastSeen', dir: 'desc' };
const NO_NAMES: Record<string, string> = {};

const allOf = (...conditions: Array<[field: string, value: string]>): FilterConditionGroup => ({
  operator: 'AND',
  conditions: conditions.map(([field, value]) => ({ field, operator: 'equals', value })),
});

/** The one profile every shown asset is of, when the filter says so. */
function oneProfile(filter: FilterConditionGroup | null): string | undefined {
  if (filter?.operator !== 'AND') return undefined;
  for (const entry of filter.conditions) {
    if (isGroup(entry) || entry.field !== 'profile' || (entry.operator !== 'equals' && entry.operator !== 'in')) continue;
    const ids = [entry.value as unknown].flat();
    if (ids.length === 1 && typeof ids[0] === 'string') return ids[0];
  }
  return undefined;
}

interface DiscoveredAssetListProps {
  /** One site's assets (the page's resolved `#assets/site/<id>`). */
  siteId?: string;
  /** Names of the organization's profiles, for a filter on a profile that none of the assets has. */
  profileNames?: Record<string, string>;
  profileNamesState?: ProfileNamesState;
  /** Opens the quick view of an asset. */
  onViewDetails(assetId: string): void;
}

/** Reads nothing until the address is read: the first requests then carry its filter. */
export default function DiscoveredAssetList(props: DiscoveredAssetListProps) {
  const filterState = useListFilterHash({ hashPrefix: HASH_PREFIX, supports: networkAssetSupports, legacyKeys: DISCOVERY_LEGACY_KEYS });
  return filterState.ready ? <AssetsTab {...props} filterState={filterState} /> : null;
}

function AssetsTab({
  siteId, profileNames = NO_NAMES, profileNamesState = 'known', onViewDetails, filterState,
}: DiscoveredAssetListProps & { filterState: ListFilterHashState }) {
  const { t } = useTranslation(['networkAssets', 'discovery', 'common']);
  const { orgId, scope } = useOrgScope();
  const allOrgs = scope === 'all';
  const organizations = useOrgStore((s) => s.organizations);
  const site = siteId ?? null;
  const scopeKey = `${orgId ?? ''}/${site ?? ''}`;

  const [refreshToken, setRefreshToken] = useState(0);
  const [decided, setDecided] = useState(0);
  const refresh = () => setRefreshToken((n) => n + 1);

  const summary = useNetworkAssetSummary({
    orgId, siteId: site, profileId: filterState.held ? undefined : oneProfile(filterState.filter), refreshToken,
  });
  // A chosen profile narrows only the networks: the numbers of this scope stay while those are read.
  const lastRead = useRef<{ scopeKey: string; data: NetworkAssetSummary } | null>(null);
  if (summary.data) lastRead.current = { scopeKey, data: summary.data };
  const data = summary.data ?? (summary.loading && lastRead.current?.scopeKey === scopeKey ? lastRead.current.data : null);

  const tiles = useMemo<AssetTile[]>(() => {
    // After a change that could not be counted the old number would be wrong, not old.
    const number = (count: number | undefined) => ({ count: summary.error ? null : (count ?? null), loading: summary.loading });
    const approval = (id: 'pending' | 'approved' | 'dismissed', label: string): AssetTile =>
      ({ id, label, ...number(data?.approval[id]), filter: allOf(['approval', id]) });
    return [
      approval('pending', t('networkAssets:tiles.pending')),
      ...(data?.pendingByType ?? [])
        .filter(({ type, count }) => count > 0 && Object.hasOwn(typeConfig, type))
        .map(({ type, count }) => ({
          id: `pending-${type}`,
          label: t('networkAssets:tiles.pendingOfType', { type: t(/* i18n-dynamic */ typeConfig[type].labelKey) }),
          ...number(count),
          filter: allOf(['approval', 'pending'], ['type', type]),
        })),
      approval('approved', t('networkAssets:tiles.approved')),
      approval('dismissed', t('networkAssets:tiles.dismissed')),
    ];
  }, [t, data, summary.error, summary.loading]);

  const choices = useMemo<NetworkAssetFilterChoices>(() => {
    const profiles = data?.profiles ?? [];
    const listed = new Set(profiles.map(({ id }) => id));
    // A profile that found nothing here is in no asset: only the page knows its name.
    const others = Object.entries(profileNames).filter(([id]) => !listed.has(id));
    return {
      organizations: allOrgs ? organizations.map(({ id, name }) => ({ id, name })) : null,
      sites: (data?.sites ?? []).map(({ id, name, orgName }) => ({ id, name, ...(allOrgs ? { orgName } : {}) })),
      profiles: allOrgs ? null : [
        ...profiles.map(({ id, name, count }) => ({ id, name, count })),
        ...others.map(([id, name]) => ({ id, name, ...(data ? { count: 0 } : {}) })),
      ],
      networks: (data?.networks ?? []).map(({ cidr, orgName }) => ({ cidr, ...(allOrgs ? { orgName } : {}) })),
    };
  }, [data, profileNames, allOrgs, organizations]);
  const read: ProfileNamesState = data ? 'known' : summary.loading ? 'loading' : 'failed';
  const namesState = [read, profileNamesState].find((state) => state !== 'known') ?? 'known';

  const { confirm, ...question } = useApproveSeveral();
  const bulkActions = networkAssetBulkActions({
    t,
    confirm,
    orgNameOf: (id) => organizations.find((org) => org.id === id)?.name ?? id,
    onChanged: (outcome) => {
      refresh();
      // Without a clear answer the ticks stay, to try again with.
      if (outcome === 'done') setDecided((n) => n + 1);
    },
    // Approving takes the assets of several customers, after the question that names each.
  }).map((action) => (action.id === 'approve' ? { ...action, sameOrg: false } : action));
  // Retry is the list's own: once it has an answer again, numbers that had failed are read again too.
  const readNumbersAgain = useRef<(() => void) | null>(null);
  readNumbersAgain.current = summary.error ? summary.reload : null;
  const source = useMemo(() => {
    const read = networkAssetSource({ orgId, siteId: site });
    return {
      ...read,
      load: async (...args: Parameters<typeof read.load>) => {
        const page = await read.load(...args);
        readNumbersAgain.current?.();
        return page;
      },
    };
  }, [orgId, site]);

  return (
    <>
      <NetworkAssetListView
        page="discovery"
        listId="network-assets.discovery"
        hashPrefix={HASH_PREFIX}
        source={source}
        sourceKey={scopeKey}
        defaultSort={NEWEST_FIRST}
        legacySortKeys={DISCOVERY_LEGACY_SORTS}
        filterState={filterState}
        tiles={tiles}
        filterBar={<NetworkAssetFilterBar state={filterState} supports={networkAssetSupports} choices={choices} namesState={namesState} />}
        bulkActions={bulkActions}
        onViewDetails={(row) => onViewDetails(row.id)}
        onChanged={refresh}
        refreshToken={refreshToken}
        selectionKey={String(decided)}
        states={{
          empty: (
            <EmptyState
              title={t('networkAssets:pages.emptyDiscovery')}
              testId="network-assets-empty"
              action={
                <HashLink
                  hash={formatDiscoveryHash({ tab: 'profiles', siteId })}
                  className="inline-flex items-center rounded-md border px-3 text-sm font-medium hover:bg-muted"
                  data-testid="discovery-assets-empty-profiles"
                >
                  {t('discovery:discoveryProfileList.title')}
                </HashLink>
              }
            />
          ),
        }}
      />
      <ApproveSeveralDialog {...question} />
    </>
  );
}
