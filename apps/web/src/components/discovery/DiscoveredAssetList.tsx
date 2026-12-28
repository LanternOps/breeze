import { normalizeOsFingerprint } from './osFingerprint';
import { NetworkAssetRowActions } from '../devices/networkDevice/NetworkAssetRowActions';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CheckCircle2, Filter, Signal } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { navigateTo } from '../../lib/navigation';
import { EntityLink } from '../shared/EntityLink';
import { SearchBox } from '../shared/filter/SearchBox';
import AssetDetailModal, { reachabilityLine, type AssetDetail, type AssetReachability } from './AssetDetailModal';
import AccessDenied from '../shared/AccessDenied';
import { usePermissions } from '../../lib/permissions';
import { fetchWithAuth } from '../../stores/auth';
import { formatDateTime } from '@/lib/dateTimeFormat';
import { ResponsiveTable, DataCard, CardField, CardActions } from '../shared/ResponsiveTable';
import { formatPing, pingColor } from './pingFormat';
import {
  parseDiscoveredAssetLinkSource,
  parseDiscoveredAssetTypeSource,
  type DiscoveredAssetLinkSource,
  type DiscoveredAssetTypeSource,
} from './networkTypes';
import { findWebPages, type WebPages } from '@breeze/shared';
import { asList } from '@/lib/asList';
import { cn } from '@/lib/utils';
import { ipInSubnet, parseProfileSubnets, type SubnetCidr } from './topologySubnets';
import { useStableT } from '@/lib/i18n/useStableT';
import { handleActionError, mayHaveHappened, runAction } from '@/lib/runAction';
import { showToast } from '../shared/Toast';
import { useDiscoveryFilters } from './useDiscoveryFilters';
import { SortableTh } from '../shared/SortableTh';
import { ListSortSelect } from '../shared/list/ListSortSelect';
import { formatTableSort, nextTableSort, parseTableSort, sortRows, sortSelectProps } from '@/lib/tableSort';
import { missingProfileName, type ProfileNamesState } from './profileNames';

// Re-exported so existing consumers importing it from './DiscoveredAssetList'
// keep working; the canonical declaration now lives in ./networkTypes.
export type { DiscoveredAssetTypeSource };

export type DiscoveredAssetApprovalStatus = 'pending' | 'approved' | 'dismissed';
export type DiscoveredAssetType =
  | 'workstation'
  | 'server'
  | 'printer'
  | 'router'
  | 'switch'
  | 'firewall'
  | 'access_point'
  | 'phone'
  | 'iot'
  | 'camera'
  | 'nas'
  // website/service (#5213 W03): an IP-less manual asset whose identity is a URL.
  | 'website'
  | 'service'
  | 'unknown';

export type OpenPortEntry = { port: number; service: string };

export type DiscoveredAsset = {
  id: string;
  ip: string;
  mac: string;
  hostname: string;
  label?: string | null;
  type: DiscoveredAssetType;
  approvalStatus: DiscoveredAssetApprovalStatus;
  isOnline: boolean;
  manufacturer: string;
  lastSeen?: string;
  reachability?: AssetReachability | null;
  openPorts?: OpenPortEntry[];
  webPages?: WebPages;
  osFingerprint?: string;
  snmpData?: Record<string, string>;
  responseTimeMs?: number | null;
  linkedDeviceId?: string | null;
  linkSource?: DiscoveredAssetLinkSource | null;
  typeSource?: DiscoveredAssetTypeSource | null;
  detectedType?: DiscoveredAssetType | null;
  linkedDeviceName?: string;
  monitoringEnabled?: boolean;
  discoveryMethods?: string[];
  notes?: string | null;
  tags?: string[];
  profileId?: string | null;
  profileName?: string | null;
  profileSubnets?: string[] | null;
};

export type ApiDiscoveryAsset = {
  id: string;
  assetType?: string;
  approvalStatus?: DiscoveredAssetApprovalStatus;
  isOnline?: boolean;
  hostname?: string | null;
  label?: string | null;
  ipAddress?: string | null;
  macAddress?: string | null;
  manufacturer?: string | null;
  openPorts?: Array<{ port: number; service: string } | number> | null;
  osFingerprint?: string | null;
  snmpData?: Record<string, string> | null;
  responseTimeMs?: number | null;
  linkedDeviceId?: string | null;
  linkSource?: DiscoveredAssetLinkSource | null;
  typeSource?: DiscoveredAssetTypeSource | null;
  detectedAssetType?: string | null;
  linkedDeviceName?: string | null;
  monitoringEnabled?: boolean;
  discoveryMethods?: string[] | null;
  profileId?: string | null;
  profileName?: string | null;
  profileSubnets?: string[] | null;
  notes?: string | null;
  tags?: string[] | null;
  lastSeenAt?: string | null;
  reachability?: AssetReachability | null;
  createdAt?: string;
  updatedAt?: string;
};

// `color` is the badge treatment (light-only `*-700` text on a `*-500/20`
// fill — fine for a bordered pill, illegible for a filled tile in dark mode).
// `tile` is the same hue tuned for a filled icon tile: a softer fill plus a
// text color with its own dark-theme step, so callers never have to parse or
// re-derive one from the other.
export const typeConfig: Record<DiscoveredAssetType, { labelKey: string; color: string; tile: string }> = {
  workstation: { labelKey: 'discovery:assetTypes.workstation', color: 'bg-indigo-500/20 text-indigo-700 border-indigo-500/40', tile: 'bg-indigo-500/15 text-indigo-600 dark:text-indigo-400 border-indigo-500/30' },
  server: { labelKey: 'discovery:assetTypes.server', color: 'bg-blue-500/20 text-blue-700 border-blue-500/40', tile: 'bg-blue-500/15 text-blue-600 dark:text-blue-400 border-blue-500/30' },
  printer: { labelKey: 'discovery:assetTypes.printer', color: 'bg-orange-500/20 text-orange-700 border-orange-500/40', tile: 'bg-orange-500/15 text-orange-600 dark:text-orange-400 border-orange-500/30' },
  router: { labelKey: 'discovery:assetTypes.router', color: 'bg-emerald-500/20 text-emerald-700 border-emerald-500/40', tile: 'bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30' },
  switch: { labelKey: 'discovery:assetTypes.switch', color: 'bg-cyan-500/20 text-cyan-700 border-cyan-500/40', tile: 'bg-cyan-500/15 text-cyan-600 dark:text-cyan-400 border-cyan-500/30' },
  firewall: { labelKey: 'discovery:assetTypes.firewall', color: 'bg-red-500/20 text-red-700 border-red-500/40', tile: 'bg-red-500/15 text-red-600 dark:text-red-400 border-red-500/30' },
  access_point: { labelKey: 'discovery:assetTypes.accessPoint', color: 'bg-teal-500/20 text-teal-700 border-teal-500/40', tile: 'bg-teal-500/15 text-teal-600 dark:text-teal-400 border-teal-500/30' },
  phone: { labelKey: 'discovery:assetTypes.phone', color: 'bg-violet-500/20 text-violet-700 border-violet-500/40', tile: 'bg-violet-500/15 text-violet-600 dark:text-violet-400 border-violet-500/30' },
  iot: { labelKey: 'discovery:assetTypes.iot', color: 'bg-amber-500/20 text-amber-700 border-amber-500/40', tile: 'bg-amber-500/15 text-amber-600 dark:text-amber-400 border-amber-500/30' },
  camera: { labelKey: 'discovery:assetTypes.camera', color: 'bg-pink-500/20 text-pink-700 border-pink-500/40', tile: 'bg-pink-500/15 text-pink-600 dark:text-pink-400 border-pink-500/30' },
  nas: { labelKey: 'discovery:assetTypes.nas', color: 'bg-sky-500/20 text-sky-700 border-sky-500/40', tile: 'bg-sky-500/15 text-sky-600 dark:text-sky-400 border-sky-500/30' },
  website: { labelKey: 'discovery:assetTypes.website', color: 'bg-lime-500/20 text-lime-700 border-lime-500/40', tile: 'bg-lime-500/15 text-lime-600 dark:text-lime-400 border-lime-500/30' },
  service: { labelKey: 'discovery:assetTypes.service', color: 'bg-fuchsia-500/20 text-fuchsia-700 border-fuchsia-500/40', tile: 'bg-fuchsia-500/15 text-fuchsia-600 dark:text-fuchsia-400 border-fuchsia-500/30' },
  unknown: { labelKey: 'discovery:assetTypes.unknown', color: 'bg-muted text-muted-foreground border-muted', tile: 'bg-muted text-muted-foreground border-muted' }
};

export const approvalStatusConfig: Record<DiscoveredAssetApprovalStatus, { labelKey: string; color: string }> = {
  pending:   { labelKey: 'discovery:approvalStatus.pending',   color: 'bg-amber-500/20 text-amber-700 border-amber-500/40' },
  approved:  { labelKey: 'discovery:approvalStatus.approved',  color: 'bg-success/15 text-success border-success/30' },
  dismissed: { labelKey: 'discovery:approvalStatus.dismissed', color: 'bg-muted text-muted-foreground border-muted' }
};

const assetTypeMap: Record<string, DiscoveredAssetType> = {
  workstation: 'workstation',
  server: 'server',
  printer: 'printer',
  router: 'router',
  switch: 'switch',
  firewall: 'firewall',
  access_point: 'access_point',
  phone: 'phone',
  iot: 'iot',
  camera: 'camera',
  nas: 'nas',
  website: 'website',
  service: 'service',
  unknown: 'unknown'
};

function formatLastSeen(value?: string, timezone?: string) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return formatDateTime(date, { timeZone: timezone });
}

/** The column is untyped jsonb: an entry that is not a port is left out, as `findWebPages` does. */
function normalizeOpenPorts(raw: unknown): OpenPortEntry[] {
  if (!Array.isArray(raw)) return [];
  return (raw as unknown[]).flatMap((entry) => {
    const { port, service } = (typeof entry === 'number' ? { port: entry } : entry ?? {}) as { port?: unknown; service?: unknown };
    if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return [];
    return [{ port, service: typeof service === 'string' ? service : '' }];
  });
}

export function mapAsset(asset: ApiDiscoveryAsset): DiscoveredAsset {
  return {
    id: asset.id,
    ip: asset.ipAddress ?? '—',
    mac: asset.macAddress ?? '—',
    hostname: asset.hostname ?? '',
    label: asset.label ?? null,
    type: assetTypeMap[(asset.assetType ?? 'unknown').toLowerCase()] ?? 'unknown',
    approvalStatus: asset.approvalStatus ?? 'pending',
    isOnline: asset.isOnline ?? false,
    manufacturer: asset.manufacturer ?? '—',
    reachability: asset.reachability,
    // Only a sighting: the time the record was changed or made is not one.
    lastSeen: asset.lastSeenAt ?? undefined,
    openPorts: normalizeOpenPorts(asset.openPorts),
    webPages: findWebPages(asset.openPorts),
    osFingerprint: normalizeOsFingerprint(asset.osFingerprint) ?? undefined,
    snmpData: asset.snmpData ?? undefined,
    responseTimeMs: asset.responseTimeMs ?? null,
    linkedDeviceId: asset.linkedDeviceId,
    linkSource: parseDiscoveredAssetLinkSource(asset.linkSource),
    // Legacy assets without provenance (or an invalid value) read as 'auto',
    // which hides the "Reset to auto-detected" control.
    typeSource: parseDiscoveredAssetTypeSource(asset.typeSource),
    detectedType: asset.detectedAssetType
      ? (assetTypeMap[asset.detectedAssetType.toLowerCase()] ?? 'unknown')
      : null,
    linkedDeviceName: asset.linkedDeviceName ?? undefined,
    monitoringEnabled: asset.monitoringEnabled ?? false,
    discoveryMethods: asset.discoveryMethods ?? undefined,
    notes: asset.notes ?? null,
    tags: asset.tags ?? undefined,
    profileId: asset.profileId ?? null,
    profileName: asset.profileName ?? null,
    profileSubnets: asset.profileSubnets ?? null
  };
}

export function toDetail(asset: DiscoveredAsset): AssetDetail {
  return {
    ...asset,
    openPorts: asset.openPorts ?? [],
    osFingerprint: normalizeOsFingerprint(asset.osFingerprint) ?? '—',
    snmpData: asset.snmpData ?? {},
    linkedDeviceId: asset.linkedDeviceId ?? undefined
  };
}

/** The most assets one bulk approve or dismiss takes; the server refuses a longer list as a whole. */
const BULK_LIMIT = 200;

const OTHER_SUBNETS = 'other';
const NO_ADDRESS = 'none';

/** The subnet chips an asset counts under: every scanned subnet that holds its address, else what it has instead. */
function subnetKeysOf(asset: DiscoveredAsset, scanned: SubnetCidr[]): string[] {
  if (asset.ip === '—') return [NO_ADDRESS];
  const holding = scanned.filter(subnet => ipInSubnet(asset.ip, subnet)).map(subnet => subnet.label);
  if (holding.length > 0) return holding;
  return scanned.length > 0 ? [OTHER_SUBNETS] : [];
}

interface FilterChipGroupProps {
  label: string;
  chips: Array<{ key: string; label: string; count: number; color: string }>;
  activeKey: string | null;
  onToggle: (key: string) => void;
  showIcon?: boolean;
}

function FilterChipGroup({ label, chips, activeKey, onToggle, showIcon }: FilterChipGroupProps) {
  const visibleChips = chips.filter(c => c.count > 0 || c.key === activeKey);
  if (visibleChips.length === 0) return null;

  const inactiveStyle = 'border-transparent text-muted-foreground hover:bg-muted';

  return (
    <div className="flex items-center gap-2">
      {showIcon && <Filter className="h-3.5 w-3.5 text-muted-foreground" />}
      <span className="text-xs font-medium uppercase tracking-wide text-muted-foreground">{label}</span>
      <div className="flex flex-wrap gap-1">
        {visibleChips.map(chip => {
          const isActive = activeKey === chip.key;
          return (
            <button
              key={chip.key}
              type="button"
              onClick={() => onToggle(chip.key)}
              className={`inline-flex items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium transition ${
                isActive ? chip.color : inactiveStyle
              }`}
            >
              {chip.label}
              <span className="opacity-60">{chip.count}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

// Columns that fold into the host cell on narrower screens, so that the row's actions stay in view.
const TYPE_COLUMN = 'hidden lg:table-cell';
const APPROVAL_COLUMN = 'hidden min-[1200px]:table-cell';
const LAST_SEEN_COLUMN = 'hidden min-[1400px]:table-cell';

const SORT_KEYS = ['host', 'type', 'approval', 'lastSeen'] as const;
type SortKey = (typeof SORT_KEYS)[number];
/** What still waits for a decision comes first. */
const APPROVAL_ORDER: readonly DiscoveredAssetApprovalStatus[] = ['pending', 'approved', 'dismissed'];

const filterDivider = <div className="h-4 w-px bg-border" />;
const primaryChipColor = 'border-primary/40 bg-primary/10 text-primary';

interface DiscoveredAssetListProps {
  timezone?: string;
  /** One site's assets (the page's resolved `#assets/site/<id>`); the API narrows by it. */
  siteId?: string;
  /** Names of the organization's profiles, for a filter on a profile that none of the assets has. */
  profileNames?: Record<string, string>;
  profileNamesState?: ProfileNamesState;
}

/** Opens the record of a clicked row. A click that ends a text selection (to copy an address) stays here. */
function openRecord(assetId: string): void {
  if (window.getSelection()?.isCollapsed === false) return;
  void navigateTo(`/devices/network/${assetId}`);
}

export default function DiscoveredAssetList({ timezone, siteId, profileNames, profileNamesState = 'known' }: DiscoveredAssetListProps) {
  const { t } = useTranslation('discovery');
  const stableT = useStableT(t); // #3632: effect-safe translator; JSX keeps `t`
  const [assets, setAssets] = useState<DiscoveredAsset[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string>();
  const [denied, setDenied] = useState(false);
  const [selectedAsset, setSelectedAsset] = useState<AssetDetail | null>(null);
  const [filters, setFilters] = useDiscoveryFilters('assets');
  const approvalFilter = filters.status && Object.hasOwn(approvalStatusConfig, filters.status) ? filters.status : 'all';
  const typeFilter = filters.type && Object.hasOwn(typeConfig, filters.type) ? filters.type : 'all';
  const profileFilter = filters.profile ?? null;
  const subnetFilter = filters.subnet ?? null;
  const search = filters.q ?? '';
  const [selectedAssetIds, setSelectedAssetIds] = useState<Set<string>>(new Set());
  // Approve and Dismiss are all that a selection is for.
  const { can } = usePermissions();
  const mayDecide = can('devices', 'write');
  const [bulkActing, setBulkActing] = useState<'approve' | 'dismiss' | null>(null);

  // Only the newest read answers: a row's change can end after the site changed.
  const readSeq = useRef(0);
  const fetchAssets = useCallback(async () => {
    const seq = ++readSeq.current;
    try {
      setLoading(true);
      setError(undefined);
      const response = await fetchWithAuth(
        siteId ? `/discovery/assets?${new URLSearchParams({ siteId })}` : '/discovery/assets'
      );
      if (seq !== readSeq.current) return;
      setDenied(response.status === 403);
      if (response.status === 403) return;
      if (!response.ok) {
        throw new Error(stableT('discoveredAssetList.errors.fetch'));
      }
      const data = await response.json();
      if (seq !== readSeq.current) return;
      const items = asList(data, 'assets');
      const mappedAssets = items.map(mapAsset);
      setAssets(mappedAssets);
      const validIds = new Set(mappedAssets.map((asset: DiscoveredAsset) => asset.id));
      setSelectedAssetIds(prev => new Set([...prev].filter(id => validIds.has(id))));
    } catch (err) {
      if (seq !== readSeq.current) return;
      setError(err instanceof Error ? err.message : stableT('discoveredAssetList.errors.generic'));
    } finally {
      if (seq === readSeq.current) setLoading(false);
    }
  }, [siteId, stableT]);
  // The list as it is when a row's change ends, not as it was when it started.
  const refetchAssets = useRef(fetchAssets);
  refetchAssets.current = fetchAssets;

  // The chips' subnets come from the profiles; which asset is in one is read
  // from its address, whatever profile found it.
  const subnetBase = useMemo(
    () => (profileFilter ? assets.filter(a => a.profileId === profileFilter) : assets),
    [assets, profileFilter]
  );
  const scannedSubnets = useMemo(
    () => parseProfileSubnets(subnetBase.flatMap(a => a.profileSubnets ?? [])),
    [subnetBase]
  );

  const filteredAssets = useMemo(() => {
    let result = assets;
    if (approvalFilter !== 'all') result = result.filter(a => a.approvalStatus === approvalFilter);
    if (typeFilter !== 'all') result = result.filter(a => a.type === typeFilter);
    if (profileFilter) result = result.filter(a => a.profileId === profileFilter);
    if (subnetFilter) result = result.filter(a => subnetKeysOf(a, scannedSubnets).includes(subnetFilter));
    const needle = search.trim().toLowerCase();
    if (needle) result = result.filter(a => [a.label, a.hostname, a.ip, a.mac].some(value => value?.toLowerCase().includes(needle)));
    return result;
  }, [assets, approvalFilter, typeFilter, profileFilter, subnetFilter, scannedSubnets, search]);

  const sort = parseTableSort(filters.sort, SORT_KEYS);
  const sortHeader = (key: SortKey, className: string) => ({
    sortKey: key,
    activeSort: sort?.key,
    direction: sort?.direction ?? 'asc',
    onSort: () => setFilters({ sort: formatTableSort(nextTableSort(sort, key)) }),
    namespace: 'common',
    className: cn('px-4 font-semibold [&>button]:uppercase', className),
    testId: `discovered-assets-sort-${key}`,
  } as const);
  const rows = sortRows(filteredAssets, sort, {
    host: (a) => a.label || a.hostname || (a.ip === '—' ? null : a.ip),
    type: (a) => (typeConfig[a.type] ? t(/* i18n-dynamic */ typeConfig[a.type].labelKey) : a.type),
    approval: (a) => APPROVAL_ORDER.indexOf(a.approvalStatus),
    lastSeen: (a) => (a.lastSeen ? Date.parse(a.lastSeen) : null),
  });

  const approvalCounts = useMemo(() => {
    const counts: Record<string, number> = { pending: 0, approved: 0, dismissed: 0 };
    for (const a of assets) counts[a.approvalStatus] = (counts[a.approvalStatus] ?? 0) + 1;
    return counts;
  }, [assets]);

  const typeCounts = useMemo(() => {
    const base = approvalFilter !== 'all' ? assets.filter(a => a.approvalStatus === approvalFilter) : assets;
    const counts: Record<string, number> = {};
    for (const a of base) counts[a.type] = (counts[a.type] ?? 0) + 1;
    return counts;
  }, [assets, approvalFilter]);

  const profileOptions = useMemo(() => {
    const map = new Map<string, { name: string; count: number }>();
    for (const a of assets) {
      if (!a.profileId) continue;
      const existing = map.get(a.profileId);
      if (existing) {
        existing.count++;
      } else {
        map.set(a.profileId, { name: a.profileName ?? t('common:states.unknown'), count: 1 });
      }
    }
    // A filter in the address stays visible, so it can be taken off, also when no asset matches it.
    if (profileFilter && !map.has(profileFilter)) {
      map.set(profileFilter, { name: profileNames?.[profileFilter] ?? missingProfileName(profileNamesState, t), count: 0 });
    }
    return map;
  }, [assets, profileFilter, profileNames, profileNamesState, t]);

  const subnetChips = useMemo(() => {
    const counts = new Map<string, number>();
    for (const a of subnetBase) {
      for (const key of subnetKeysOf(a, scannedSubnets)) counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const listed = subnetFilter === null || subnetFilter === OTHER_SUBNETS || subnetFilter === NO_ADDRESS
      || scannedSubnets.some(({ label }) => label === subnetFilter);
    return [
      ...scannedSubnets.map(({ label }) => ({ key: label, label })),
      ...(listed ? [] : [{ key: subnetFilter, label: subnetFilter }]),
      { key: OTHER_SUBNETS, label: t('discoveredAssetList.filters.otherSubnets') },
      { key: NO_ADDRESS, label: t('discoveredAssetList.filters.noAddress') },
    ].map(chip => ({ ...chip, count: counts.get(chip.key) ?? 0, color: primaryChipColor }));
  }, [subnetBase, scannedSubnets, subnetFilter, t]);

  useEffect(() => {
    fetchAssets();
  }, [fetchAssets]);

  const toggleAssetSelection = (assetId: string) => {
    setSelectedAssetIds(prev => {
      const next = new Set(prev);
      if (next.has(assetId)) {
        next.delete(assetId);
      } else {
        next.add(assetId);
      }
      return next;
    });
  };

  const allVisibleSelected = filteredAssets.length > 0 && filteredAssets.every(asset => selectedAssetIds.has(asset.id));
  const selectedCount = filteredAssets.filter(asset => selectedAssetIds.has(asset.id)).length;

  const toggleSelectAllVisible = () => {
    setSelectedAssetIds(prev => {
      const next = new Set(prev);
      if (allVisibleSelected) {
        for (const asset of filteredAssets) next.delete(asset.id);
      } else {
        for (const asset of filteredAssets) next.add(asset.id);
      }
      return next;
    });
  };

  const bulkDecide = async (decision: 'approve' | 'dismiss') => {
    const ids = filteredAssets.filter(a => selectedAssetIds.has(a.id)).map(a => a.id);
    if (ids.length === 0 || ids.length > BULK_LIMIT) return;
    const approve = decision === 'approve';
    const errorFallback = approve ? t('discoveredAssetList.errors.bulkApprove') : t('discoveredAssetList.errors.bulkDismiss');
    setBulkActing(decision);
    try {
      await runAction<{ approvedCount?: number; dismissedCount?: number }>({
        request: () => fetchWithAuth(approve ? '/discovery/assets/bulk-approve' : '/discovery/assets/bulk-dismiss', {
          method: 'POST',
          body: JSON.stringify({ assetIds: ids })
        }),
        errorFallback,
        // Without a clear answer it may be done: that is said below, not "failed".
        suppressErrorToast: (status) => status === 0 || status >= 500,
        // The number the server changed, which can be less than the number sent.
        successMessage: (data) => {
          const count = (approve ? data?.approvedCount : data?.dismissedCount) ?? null;
          if (count === null) return approve ? t('discoveredAssetList.toasts.approvedUncounted') : t('discoveredAssetList.toasts.dismissedUncounted');
          if (count < ids.length) {
            const some = { changed: count, total: ids.length };
            return approve ? t('discoveredAssetList.toasts.approvedSome', some) : t('discoveredAssetList.toasts.dismissedSome', some);
          }
          return approve ? t('discoveredAssetList.toasts.approved', { count }) : t('discoveredAssetList.toasts.dismissed', { count });
        }
      });
      setSelectedAssetIds(new Set());
      // The site may have changed while the server answered: read the list that is shown now.
      await refetchAssets.current();
    } catch (err) {
      if (mayHaveHappened(err)) {
        showToast({ type: 'warning', message: approve ? t('discoveredAssetList.errors.bulkApproveUnknown') : t('discoveredAssetList.errors.bulkDismissUnknown') });
        await refetchAssets.current();
      } else {
        handleActionError(err, errorFallback);
      }
    } finally {
      setBulkActing(null);
    }
  };

  if (loading && assets.length === 0) {
    return (
      <div className="flex items-center justify-center rounded-lg border bg-card p-10 shadow-xs">
        <div className="text-center">
          <div className="mx-auto h-8 w-8 animate-spin rounded-full border-4 border-primary border-t-transparent" />
          <p className="mt-4 text-sm text-muted-foreground">{t('discoveredAssetList.loading')}</p>
        </div>
      </div>
    );
  }

  if (denied) return <AccessDenied testId="discovery-assets-denied" />;

  if (error && assets.length === 0) {
    return (
      <div className="rounded-lg border border-destructive/40 bg-destructive/10 p-6 text-center">
        <p className="text-sm text-destructive">{error}</p>
        <button
          type="button"
          onClick={fetchAssets}
          className="mt-4 rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90"
        >
          {t('discoveredAssetList.tryAgain')}
        </button>
      </div>
    );
  }

  // Row pieces shared by the desktop table and the mobile cards.
  const renderHostInfo = (asset: DiscoveredAsset) => {
    // Green needs an observation that says when it was made; the scan's own online flag has no age.
    const { state, source, observedAt } = asset.reachability ?? {};
    const responding = state === 'responding' && Boolean(source) && Boolean(observedAt);
    return (
    <div className="flex items-center gap-2">
      <span
        aria-hidden="true"
        data-testid="discovered-asset-dot"
        className={`inline-block h-2 w-2 shrink-0 rounded-full ${responding ? 'bg-green-500' : 'bg-muted-foreground/40'}`}
      />
      <div className="min-w-0">
        <div className="truncate text-sm" title={asset.label || asset.hostname || asset.ip}>
          <EntityLink kind="networkDevice" id={asset.id} name={asset.label || asset.hostname || asset.ip} />
        </div>
        {(asset.label || asset.hostname) && (
          <div className="flex items-baseline gap-2 text-muted-foreground">
            {asset.label && asset.hostname && <span className="truncate text-sm" title={asset.hostname}>{asset.hostname}</span>}
            <span className="shrink-0 font-mono text-xs">{asset.ip}</span>
          </div>
        )}
        <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
          <span data-testid="discovered-asset-reachability">
            {reachabilityLine(toDetail(asset), t) ?? t('discoveredAssetList.neverSeen')}
          </span>
          {asset.mac !== '—' && <span className="font-mono">{asset.mac}</span>}
          {asset.manufacturer !== '—' && <span>{asset.manufacturer}</span>}
          {asset.responseTimeMs != null && (
            <span className={`font-mono ${pingColor(asset.responseTimeMs)}`}>{formatPing(asset.responseTimeMs)}</span>
          )}
          {asset.monitoringEnabled && (
            <span className="inline-flex items-center gap-0.5 text-green-600">
              <Signal className="h-3 w-3" />
              {t('discoveredAssetList.monitored')}
            </span>
          )}
          {asset.linkedDeviceId && (
            <a
              href={`/devices/${asset.linkedDeviceId}`}
              onClick={event => event.stopPropagation()}
              data-testid="discovered-asset-same-device-badge"
              title={asset.linkedDeviceName || undefined}
              className="inline-flex items-center gap-1 rounded-full border border-primary/30 bg-primary/10 px-1.5 py-0.5 text-primary hover:underline"
            >
              <CheckCircle2 className="h-3 w-3" />
              {t('discoveredAssetList.agentInstalled')}
            </a>
          )}
        </div>
      </div>
    </div>
    );
  };

  const renderTypeBadge = (asset: DiscoveredAsset) => (
    <span className={`inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium ${typeConfig[asset.type].color}`}>
      {t(/* i18n-dynamic */ typeConfig[asset.type].labelKey)}
    </span>
  );

  const renderApprovalBadge = (asset: DiscoveredAsset) => (
    <span className={`inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium ${approvalStatusConfig[asset.approvalStatus].color}`}>
      {t(/* i18n-dynamic */ approvalStatusConfig[asset.approvalStatus].labelKey)}
    </span>
  );

  // Settings opens the Monitoring section because that is what the row's
  // "Monitored" badge is about; the peek's own Settings… opens Identity.
  const renderActions = (asset: DiscoveredAsset) => (
    <NetworkAssetRowActions
      asset={{ id: asset.id, name: asset.label || asset.hostname || asset.ip, ipAddress: asset.ip === '—' ? null : asset.ip }}
      webPages={asset.webPages?.pages}
      approvalStatus={asset.approvalStatus}
      onViewDetails={() => setSelectedAsset(toDetail(asset))}
      onChanged={() => refetchAssets.current()}
    />
  );

  return (
    <div className="rounded-lg border bg-card p-6 shadow-xs">
      <div>
        <h2 className="text-lg font-semibold">{t('discoveredAssetList.title')}</h2>
        <p className="text-sm text-muted-foreground">{t('discoveredAssetList.description')}</p>
      </div>

      {error && assets.length > 0 && (
        <div className="mt-4 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </div>
      )}

      {/* Quick filters */}
      <div className="mt-4 flex flex-wrap items-center gap-3">
        <div className="flex h-10 items-center rounded-md border bg-background px-3">
          <SearchBox value={search} onChange={q => setFilters({ q })} scope={t('discoveredAssetList.search')} testId="discovered-assets-search" />
        </div>
        <FilterChipGroup
          label={t('common:labels.status')}
          showIcon
          chips={(Object.keys(approvalStatusConfig) as DiscoveredAssetApprovalStatus[]).map(s => ({
            key: s,
            label: t(/* i18n-dynamic */ approvalStatusConfig[s].labelKey),
            count: approvalCounts[s] ?? 0,
            color: approvalStatusConfig[s].color,
          }))}
          activeKey={approvalFilter === 'all' ? null : approvalFilter}
          onToggle={key => setFilters({ status: approvalFilter === key ? undefined : key })}
        />

        {(Object.keys(typeCounts).length > 0 || typeFilter !== 'all') && (
          <>
            {filterDivider}
            <FilterChipGroup
              label={t('common:labels.type')}
              chips={(Object.keys(typeConfig) as DiscoveredAssetType[]).map(assetType => ({
                key: assetType,
                label: t(/* i18n-dynamic */ typeConfig[assetType].labelKey),
                count: typeCounts[assetType] ?? 0,
                color: typeConfig[assetType].color,
              }))}
              activeKey={typeFilter === 'all' ? null : typeFilter}
              onToggle={key => setFilters({ type: typeFilter === key ? undefined : key })}
            />
          </>
        )}

        {profileOptions.size > 0 && (
          <>
            {filterDivider}
            <FilterChipGroup
              label={t('discoveredAssetList.filters.profile')}
              chips={[...profileOptions.entries()].map(([id, { name, count }]) => ({
                key: id,
                label: name,
                count,
                color: primaryChipColor,
              }))}
              activeKey={profileFilter}
              onToggle={key => setFilters(profileFilter === key ? { profile: undefined } : { profile: key, subnet: undefined })}
            />
          </>
        )}

        {(subnetFilter || subnetChips.some(chip => chip.count > 0)) && (
          <>
            {filterDivider}
            <FilterChipGroup
              label={t('discoveredAssetList.filters.subnet')}
              chips={subnetChips}
              activeKey={subnetFilter}
              onToggle={key => setFilters({ subnet: subnetFilter === key ? undefined : key })}
            />
          </>
        )}

        {(approvalFilter !== 'all' || typeFilter !== 'all' || profileFilter || subnetFilter || search) && (
          <>
            {filterDivider}
            <button
              type="button"
              onClick={() => setFilters({ status: undefined, type: undefined, profile: undefined, subnet: undefined, q: undefined })}
              className="text-xs text-muted-foreground hover:text-foreground"
            >
              {t('discoveredAssetList.actions.clearAll')}
            </button>
          </>
        )}
      </div>

      {mayDecide && <div className="mt-3 flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={toggleSelectAllVisible}
          className="h-8 rounded-md border px-3 text-xs font-medium hover:bg-muted"
        >
          {allVisibleSelected ? t('discoveredAssetList.actions.deselectAllVisible') : t('discoveredAssetList.actions.selectAllVisible')}
        </button>
        <button
          type="button"
          onClick={() => setSelectedAssetIds(new Set())}
          disabled={selectedCount === 0}
          className="h-8 rounded-md border px-3 text-xs font-medium text-muted-foreground hover:text-foreground disabled:cursor-not-allowed disabled:opacity-60"
        >
          {t('discoveredAssetList.actions.clearSelection')}
        </button>
        <button
          type="button"
          onClick={() => void bulkDecide('approve')}
          disabled={selectedCount === 0 || selectedCount > BULK_LIMIT || bulkActing !== null}
          className="h-8 rounded-md border border-green-500/40 px-3 text-xs font-medium text-green-700 hover:bg-green-500/10 disabled:cursor-not-allowed disabled:opacity-60"
        >
          {bulkActing === 'approve' ? t('discoveredAssetList.actions.approving') : t('discoveredAssetList.actions.approveSelected', { count: selectedCount })}
        </button>
        <button
          type="button"
          onClick={() => void bulkDecide('dismiss')}
          disabled={selectedCount === 0 || selectedCount > BULK_LIMIT || bulkActing !== null}
          className="h-8 rounded-md border px-3 text-xs font-medium text-muted-foreground hover:bg-muted disabled:cursor-not-allowed disabled:opacity-60"
        >
          {bulkActing === 'dismiss' ? t('discoveredAssetList.actions.dismissing') : t('discoveredAssetList.actions.dismissSelected', { count: selectedCount })}
        </button>
        {selectedCount > BULK_LIMIT && (
          <p role="status" className="text-xs text-warning">
            {t('discoveredAssetList.tooManySelected', { limit: BULK_LIMIT, count: selectedCount })}
          </p>
        )}
      </div>}

      {filteredAssets.length > 0 && (
        <ListSortSelect
          options={[
            { key: 'host', label: t('discoveredAssetList.columns.host') },
            { key: 'type', label: t('common:labels.type') },
            { key: 'approval', label: t('discoveredAssetList.columns.approval') },
            { key: 'lastSeen', label: t('discoveredAssetList.columns.lastSeen') },
          ]}
          {...sortSelectProps(sort, SORT_KEYS, (next) => setFilters({ sort: formatTableSort(next) }))}
          testId="discovered-assets-sort"
          // Until the last column that folds away (LAST_SEEN_COLUMN) is there.
          className="mb-0 mt-4 sm:max-w-xs min-[1400px]:hidden"
        />
      )}

      <ResponsiveTable
        className="mt-4"
        table={
          <table className="min-w-full divide-y">
            <thead className="bg-muted/40">
              <tr className="text-left text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                {mayDecide && <th className="px-4 py-3 w-10">
                  <input
                    type="checkbox"
                    aria-label={t('discoveredAssetList.actions.selectAllVisibleAssets')}
                    checked={allVisibleSelected}
                    onChange={toggleSelectAllVisible}
                    className="h-4 w-4 rounded border-muted-foreground/40"
                  />
                </th>}
                <SortableTh label={t('discoveredAssetList.columns.host')} {...sortHeader('host', 'w-full min-w-[14rem]')} />
                <SortableTh label={t('common:labels.type')} {...sortHeader('type', TYPE_COLUMN)} />
                <SortableTh label={t('discoveredAssetList.columns.approval')} {...sortHeader('approval', APPROVAL_COLUMN)} />
                <SortableTh label={t('discoveredAssetList.columns.lastSeen')} {...sortHeader('lastSeen', cn('whitespace-nowrap', LAST_SEEN_COLUMN))} />
                <th className="px-4 py-3 text-right font-semibold">{t('common:labels.actions')}</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {filteredAssets.length === 0 ? (
                <tr>
                  <td colSpan={mayDecide ? 6 : 5} className="px-4 py-6 text-center text-sm text-muted-foreground">
                    {assets.length === 0 ? t('discoveredAssetList.empty') : t('discoveredAssetList.emptyFiltered')}
                  </td>
                </tr>
              ) : (
                rows.map(asset => (
                  <tr
                    key={asset.id}
                    onClick={() => openRecord(asset.id)}
                    className={`cursor-pointer transition ${asset.approvalStatus === 'pending' ? 'bg-warning/5 hover:bg-warning/10' : 'hover:bg-muted/40'}`}
                  >
                    {mayDecide && <td className="px-4 py-3 align-top">
                      <input
                        type="checkbox"
                        aria-label={t('discoveredAssetList.actions.selectAsset', { asset: asset.hostname || asset.ip })}
                        checked={selectedAssetIds.has(asset.id)}
                        onClick={event => event.stopPropagation()}
                        onChange={() => toggleAssetSelection(asset.id)}
                        className="mt-0.5 h-4 w-4 rounded border-muted-foreground/40"
                      />
                    </td>}
                    <td className="px-4 py-3">
                      {/* Its text asks for no width of its own, so a long name takes none from the actions. */}
                      <div className="w-0 min-w-full" data-testid={`discovered-asset-host-${asset.id}`}>
                        {renderHostInfo(asset)}
                        {/* The columns that are hidden at this width repeat here. */}
                        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 pl-4 text-xs text-muted-foreground min-[1400px]:hidden" data-testid={`discovered-asset-folded-${asset.id}`}>
                          <span className="lg:hidden">{renderTypeBadge(asset)}</span>
                          <span className="min-[1200px]:hidden">{renderApprovalBadge(asset)}</span>
                          <span>{t('discoveredAssetList.columns.lastSeen')}: {formatLastSeen(asset.lastSeen, timezone)}</span>
                        </div>
                      </div>
                    </td>
                    <td className={cn('px-4 py-3 align-top whitespace-nowrap', TYPE_COLUMN)}>{renderTypeBadge(asset)}</td>
                    <td className={cn('px-4 py-3 align-top', APPROVAL_COLUMN)}>{renderApprovalBadge(asset)}</td>
                    <td className={cn('px-4 py-3 align-top text-xs text-muted-foreground whitespace-nowrap', LAST_SEEN_COLUMN)}>{formatLastSeen(asset.lastSeen, timezone)}</td>
                    <td className="px-4 py-3 align-top whitespace-nowrap" data-testid={`discovered-asset-actions-${asset.id}`}>{renderActions(asset)}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        }
        cards={
          filteredAssets.length === 0 ? (
            <DataCard>
              <p className="py-2 text-center text-sm text-muted-foreground">
                {assets.length === 0 ? t('discoveredAssetList.empty') : t('discoveredAssetList.emptyFiltered')}
              </p>
            </DataCard>
          ) : (
            rows.map(asset => (
              <DataCard
                key={asset.id}
                onClick={() => openRecord(asset.id)}
                className={asset.approvalStatus === 'pending' ? 'bg-warning/5' : undefined}
              >
                <div className="flex items-start gap-3">
                  {mayDecide && <input
                    type="checkbox"
                    aria-label={t('discoveredAssetList.actions.selectAsset', { asset: asset.hostname || asset.ip })}
                    checked={selectedAssetIds.has(asset.id)}
                    onClick={event => event.stopPropagation()}
                    onChange={() => toggleAssetSelection(asset.id)}
                    className="mt-1 h-4 w-4 shrink-0 rounded border-muted-foreground/40"
                  />}
                  <div className="min-w-0 flex-1">{renderHostInfo(asset)}</div>
                </div>
                <div className="mt-3 space-y-2 border-t pt-3">
                  <CardField label={t('common:labels.type')}>{renderTypeBadge(asset)}</CardField>
                  <CardField label={t('discoveredAssetList.columns.approval')}>{renderApprovalBadge(asset)}</CardField>
                  <CardField label={t('discoveredAssetList.columns.lastSeen')}>
                    <span className="text-xs text-muted-foreground">{formatLastSeen(asset.lastSeen, timezone)}</span>
                  </CardField>
                </div>
                <CardActions>{renderActions(asset)}</CardActions>
              </DataCard>
            ))
          )
        }
      />

      <AssetDetailModal
        open={selectedAsset !== null}
        asset={selectedAsset}
        onClose={() => setSelectedAsset(null)}
      />
    </div>
  );
}
