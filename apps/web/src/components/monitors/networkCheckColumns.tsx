import type { TFunction } from 'i18next';
import { Activity, AlertTriangle, CheckCircle, Globe, HelpCircle, Network, Server, Wifi, XCircle } from 'lucide-react';
import { formatLastSeen } from '@/lib/formatTime';
import { formatInterval } from '@/lib/timeFormat';
import { CHIP_TONE } from '../shared/chipTones';
import { EntityLink } from '../shared/EntityLink';
import type { ListColumn } from '../shared/list';
import { MissingValue } from '../shared/states';
import { checkStatusLabel, checkTypeLabel } from './networkCheckFilter';

export type NetworkMonitor = {
  id: string;
  /** Null for a check that runs for all organizations: its monitor owns it. */
  orgId: string | null;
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

/** What a check's row says about the asset it checks. */
export type CheckedAsset = { id: string; label?: string | null; hostname: string | null; ipAddress: string | null; siteId: string | null };

const TYPE_ICONS: Record<string, typeof Activity> = { icmp_ping: Wifi, tcp_port: Server, http_check: Globe, dns_check: Network };

const STATUS_LOOK: Record<string, { icon: typeof CheckCircle; tone: string }> = {
  online: { icon: CheckCircle, tone: CHIP_TONE.success },
  offline: { icon: XCircle, tone: CHIP_TONE.danger },
  degraded: { icon: AlertTriangle, tone: CHIP_TONE.warning },
  unknown: { icon: HelpCircle, tone: CHIP_TONE.neutral },
};

const CHIP = 'inline-flex items-center gap-1 whitespace-nowrap rounded-full border px-2.5 py-1 text-xs font-medium';

/** What the list is for comes first: on a laptop the end of the row lies outside the frame. */
export const CHECK_COLUMNS = ['name', 'status', 'lastChecked', 'response', 'type', 'asset', 'target', 'monitor', 'interval'];

/** The name the page knows for an asset; null until the assets of the organization are read. */
export const checkedAssetName = (asset: CheckedAsset | undefined): string | null =>
  asset?.label || asset?.hostname || asset?.ipAddress || null;

export function networkCheckColumns({ t, assets, sites, onOpen }: {
  t: TFunction;
  assets: ReadonlyMap<string, CheckedAsset>;
  sites: readonly { id: string; name: string }[];
  onOpen: (check: NetworkMonitor) => void;
}): ListColumn<NetworkMonitor>[] {
  const assetOf = (check: NetworkMonitor) => (check.assetId ? assets.get(check.assetId) : undefined);
  const monitorText = (check: NetworkMonitor) => (check.managedByMonitorId
    ? t('common:longTail.monitors.NetworkMonitorList.headers.openMonitor')
    : t('common:longTail.monitors.NetworkMonitorList.notConverted'));

  return [
    {
      id: 'name',
      label: t('common:labels.name'),
      locked: true,
      card: 'title',
      sortKey: 'name',
      exportValue: (check) => check.name,
      cell: (check) => (
        <span className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={() => onOpen(check)} className="min-w-40 break-words text-left font-medium text-primary hover:underline">
            {check.name}
          </button>
          {!check.isActive && <span className={`${CHIP} ${CHIP_TONE.neutral}`}>{t('common:states.inactive')}</span>}
        </span>
      ),
    },
    {
      id: 'type',
      label: t('common:labels.type'),
      sortKey: 'type',
      exportValue: (check) => checkTypeLabel(t, check.monitorType),
      cell: (check) => {
        const TypeIcon = TYPE_ICONS[check.monitorType] ?? Activity;
        return (
          <span className="flex items-center gap-1.5 whitespace-nowrap">
            <TypeIcon className="h-3.5 w-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            {checkTypeLabel(t, check.monitorType)}
          </span>
        );
      },
    },
    {
      id: 'asset',
      label: t('common:longTail.monitors.NetworkMonitorList.headers.asset'),
      sortKey: 'asset',
      exportValue: (check) => checkedAssetName(assetOf(check)),
      cell: (check) => {
        if (!check.assetId) return <MissingValue reason="none" />;
        const asset = assetOf(check);
        const site = asset?.siteId ? sites.find(({ id }) => id === asset.siteId) : undefined;
        return (
          <span className="block min-w-0">
            <EntityLink
              kind="networkDevice"
              id={check.assetId}
              name={checkedAssetName(asset) ?? t('common:longTail.monitors.NetworkMonitorList.openAsset')}
            />
            {site && <span className="block text-xs"><EntityLink kind="site" id={site.id} name={site.name} tone="muted" /></span>}
          </span>
        );
      },
    },
    {
      id: 'target',
      label: t('common:longTail.monitors.NetworkMonitorList.headers.target'),
      sortKey: 'target',
      exportValue: (check) => check.target,
      cell: (check) => <span className="block max-w-[200px] truncate font-mono text-muted-foreground" title={check.target}>{check.target}</span>,
    },
    {
      id: 'monitor',
      label: t('common:longTail.monitors.NetworkMonitorList.headers.monitor'),
      sortKey: 'monitor',
      exportValue: monitorText,
      cell: (check) => (check.managedByMonitorId
        ? <a data-testid="network-check-open-monitor" href={`/alerts/monitors/${check.managedByMonitorId}`} className="text-primary hover:underline">{monitorText(check)}</a>
        : <span data-testid="network-check-not-converted" className={`${CHIP} ${CHIP_TONE.warning}`}>{monitorText(check)}</span>),
    },
    {
      id: 'status',
      label: t('common:labels.status'),
      sortKey: 'status',
      exportValue: (check) => checkStatusLabel(t, check.lastStatus),
      cell: (check) => {
        const look = STATUS_LOOK[check.lastStatus] ?? STATUS_LOOK.unknown!;
        const StatusIcon = look.icon;
        return (
          <span className={`${CHIP} ${look.tone}`}>
            <StatusIcon className="h-3 w-3" aria-hidden="true" />
            {checkStatusLabel(t, check.lastStatus)}
          </span>
        );
      },
    },
    {
      id: 'response',
      label: t('common:longTail.monitors.NetworkMonitorList.headers.response'),
      sortKey: 'response',
      exportValue: (check) => check.lastResponseMs,
      cell: (check) => (check.lastResponseMs === null
        ? <MissingValue reason="notReported" />
        : <span className="whitespace-nowrap text-muted-foreground">{`${Math.round(check.lastResponseMs)}ms`}</span>),
    },
    {
      id: 'interval',
      label: t('common:longTail.monitors.NetworkMonitorList.headers.interval'),
      sortKey: 'interval',
      exportValue: (check) => check.pollingInterval,
      cell: (check) => <span className="whitespace-nowrap text-muted-foreground">{formatInterval(check.pollingInterval)}</span>,
    },
    {
      id: 'lastChecked',
      label: t('common:longTail.monitors.NetworkMonitorList.headers.lastChecked'),
      sortKey: 'lastChecked',
      exportValue: (check) => (check.lastChecked ? Date.parse(check.lastChecked) : null),
      cell: (check) => (
        <span className="whitespace-nowrap text-muted-foreground">
          {check.lastChecked ? formatLastSeen(check.lastChecked) : t('common:longTail.monitors.NetworkMonitorList.time.never')}
        </span>
      ),
    },
  ];
}
