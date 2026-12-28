import { Gauge, Plug } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { DiscoveredAsset, DiscoveredAssetType } from '../../discovery/DiscoveredAssetList';
import { formatPing, pingColor } from '../../discovery/pingFormat';
import { formatPercent } from '@/lib/i18n/format';
import { formatLastSeen } from '@/lib/formatTime';
import { formatAbsolute, type TFn } from './reachabilityCopy';
import { STATE_KEYS } from './health/GenericHealth';
import { lowestSupply, type ReadingFreshness } from './health/printerMib';
import { portsUp } from './health/ifTable';
import type { Collection, Reachability } from './types';

export type NetworkDeviceStatsProps = {
  asset: DiscoveredAsset;
  reachability: Reachability | null;
  collection: Collection | null;
  timezone: string;
  onViewPorts: () => void;
};

// Reachability and poll age are deliberately absent: the header badge states
// the verdict and the Reachability card breaks it down per source. Repeating
// either here put the same "3 min ago" on screen five times.
export function NetworkDeviceStats({
  asset, reachability, collection, timezone, onViewPorts,
}: NetworkDeviceStatsProps) {
  const { t } = useTranslation('devices');
  const typeSlot = resolveTypeSlot(asset, collection, reachability, t as TFn);
  const reading = typeSlot.reading;
  // Only a value that is being collected and says when it was read stands on its own.
  const current = !reading || (reading.state === 'collecting' && Boolean(reading.observedAt));
  const labelClass = 'flex items-center gap-1.5 text-xs font-medium text-muted-foreground';
  const shortcutClass = 'rounded-sm text-left hover:text-primary focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring';

  return (
    <div className="flex flex-col gap-4 rounded-lg border bg-card px-5 py-4 sm:flex-row sm:flex-wrap sm:gap-6" data-testid="network-detail-stats">
      <div className="min-w-0 sm:grow" data-testid="network-detail-stat-type">
        <div className={labelClass}>
          <Gauge aria-hidden="true" className="h-3.5 w-3.5" />
          {typeSlot.label}
        </div>
        <p
          className={`mt-1 text-lg font-semibold tabular-nums ${typeSlot.ping !== undefined ? pingColor(typeSlot.ping) : ''} ${current ? '' : 'text-muted-foreground'}`}
          data-testid={typeSlot.ping !== undefined ? 'network-detail-ping' : undefined}
          aria-label={typeSlot.value === '—' ? t('common:states.unknown') : undefined}
        >{typeSlot.value}</p>
        {reading && !current && (
          <p className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground" data-testid="network-detail-stat-age">
            {reading.state !== 'collecting' && (
              <span className="rounded-full border border-warning/30 bg-warning/15 px-1.5 py-0.5 text-warning">
                {t(/* i18n-dynamic */ STATE_KEYS[reading.state])}
              </span>
            )}
            {reading.observedAt
              ? <span title={formatAbsolute(reading.observedAt, timezone)}>{formatLastSeen(reading.observedAt, timezone)}</span>
              : <span>{t('networkDeviceDetailPage.stats.noReadingTime')}</span>}
          </p>
        )}
      </div>
      <div className="hidden w-px self-stretch bg-border sm:block" aria-hidden="true" />
      <div className="shrink-0">
        <button type="button" data-testid="network-detail-stat-ports" onClick={onViewPorts} className={shortcutClass}>
          <div className={labelClass}>
            <Plug aria-hidden="true" className="h-3.5 w-3.5" />
            {t('networkDeviceDetailPage.sections.openPorts')}
          </div>
          <p className="mt-1 text-lg font-semibold tabular-nums">{asset.openPorts?.length ?? 0}</p>
        </button>
      </div>
    </div>
  );
}

type TypeSlot = { label: string; value: string; ping?: number | null; reading?: ReadingFreshness };
const NETWORK_GEAR: DiscoveredAssetType[] = ['switch', 'router', 'firewall', 'access_point'];

function resolveTypeSlot(asset: DiscoveredAsset, collection: Collection | null, reachability: Reachability | null, t: TFn): TypeSlot {
  if (asset.type === 'printer') {
    const lowest = lowestSupply(collection);
    if (lowest) {
      return {
        label: t('networkDeviceDetailPage.stats.lowestSupply'),
        value: `${lowest.description ?? t('common:states.unknown')} ${lowest.percent === null
          ? t('common:states.unknown') : formatPercent(lowest.percent / 100, { maximumFractionDigits: 0 })}`,
        reading: lowest,
      };
    }
  }
  if (NETWORK_GEAR.includes(asset.type)) {
    const ports = portsUp(collection);
    if (ports) {
      return {
        label: t('networkDeviceDetailPage.stats.portsUp'),
        value: t('networkDeviceDetailPage.stats.portsUpValue', { up: ports.up, total: ports.total }),
        reading: ports,
      };
    }
  }
  const ms = reachability?.detail.probe?.responseMs ?? reachability?.detail.networkCheck?.responseMs ?? asset.responseTimeMs ?? null;
  return { label: t('networkDeviceDetailPage.fields.ping'), value: formatPing(ms), ping: ms };
}
