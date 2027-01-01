// The record header of a network asset: its name and reachability, type, site,
// addresses and makers, and the ways to its web page and its settings.

import { Settings } from 'lucide-react';
import type { TFunction } from 'i18next';
import type { ReactNode } from 'react';
import type { WebPages } from '@breeze/shared';
import type { StatusPillRole } from '../../billing/shared/statusPillRoles';
import { assetTypeIcons } from '../../discovery/assetTypeIcon';
import { typeConfig, approvalStatusConfig, type DiscoveredAsset } from '../../networkAssets/assetTypes';
import type { RecordHeaderSpec } from '../../shared/record';
import { latestSighting } from './lastSeen';
import { ProxyConnectPopover } from './ProxyConnectPopover';
import { formatReachability, type ReachabilityTone, type TFn } from './reachabilityCopy';
import type { DeviceOption, MoreAgents, NetworkAssetExtras } from './types';

const ROLE: Record<ReachabilityTone, StatusPillRole> = { success: 'success', destructive: 'danger', muted: 'neutral' };
const CHIP = 'inline-flex shrink-0 items-center gap-1 rounded-full border px-2.5 py-1 text-xs font-medium';

export const networkAssetName = (asset: DiscoveredAsset): string => asset.label || asset.hostname || asset.ip;

export function networkAssetHeader({
  t, asset, extras, timezone, lastError, webPages, agents, banners, onAnnounce, onOpenSettings,
}: {
  t: TFunction<'devices'>;
  asset: DiscoveredAsset;
  extras: NetworkAssetExtras;
  timezone: string;
  lastError: string | null;
  webPages: WebPages;
  agents: { devices: DeviceOption[]; devicesError: boolean; onRetryDevices: () => void; moreAgents?: MoreAgents | null };
  banners: ReactNode[];
  onAnnounce: (message: string) => void;
  onOpenSettings: () => void;
}): RecordHeaderSpec<DiscoveredAsset> {
  const reach = formatReachability(extras.reachability ?? null, t as TFn, timezone);
  // `mapAsset` normalizes `type` to a valid key, but `approvalStatus` is passed
  // through raw — guard both lookups so an out-of-enum value from the API can't
  // throw during render (which, with no error boundary, would blank the page).
  const type = typeConfig[asset.type];
  const approval = approvalStatusConfig[asset.approvalStatus];
  const TypeIcon = assetTypeIcons[asset.type] ?? assetTypeIcons.unknown;
  const proxy = {
    ...agents, assetId: asset.id, assetIp: asset.ip, lastSeenAt: latestSighting(asset.lastSeen, extras.reachability ?? null),
    timezone, suggestedBridgeDeviceId: extras.suggestedBridgeDeviceId ?? null, onAnnounce,
  };
  const known = (value: string | null | undefined): value is string => Boolean(value) && value !== '—';
  return {
    title: networkAssetName(asset),
    heading: { clamp: true },
    status: { label: reach.label, role: ROLE[reach.tone], title: reach.title || undefined, testId: 'network-device-status' },
    scope: { orgId: extras.orgId ?? null, siteId: extras.siteId ?? undefined, siteName: extras.siteName ?? undefined },
    identity: [
      { label: t('devices:networkDeviceDetailPage.fields.ipAddress'), value: asset.ip, mono: true },
      ...(known(asset.mac) ? [{ label: t('devices:networkDeviceDetailPage.fields.macAddress'), value: asset.mac, mono: true }] : []),
      ...(known(asset.manufacturer) ? [{ label: t('devices:networkDeviceDetailPage.fields.manufacturer'), value: asset.manufacturer }] : []),
      ...(known(extras.nicVendor) && extras.nicVendor !== asset.manufacturer
        ? [{ label: t('devices:networkDeviceDetailPage.fields.nicVendor'), value: extras.nicVendor }]
        : []),
    ],
    facts: [
      <span data-testid="network-asset-type" className={`${CHIP} ${type?.color ?? typeConfig.unknown.color}`}>
        <TypeIcon aria-hidden="true" className="h-3.5 w-3.5" />
        {type ? t(/* i18n-dynamic */ type.labelKey) : asset.type}
      </span>,
      asset.approvalStatus !== 'approved' && (
        <span data-testid="network-detail-approval-badge" className={`${CHIP} ${approval?.color ?? 'bg-muted text-muted-foreground border-muted'}`}>
          {approval ? t(/* i18n-dynamic */ approval.labelKey) : asset.approvalStatus}
        </span>
      ),
      lastError && (
        <p data-testid="network-device-last-error" className="min-w-0 basis-full break-words text-sm text-destructive">
          {t('devices:networkDeviceDetailPage.header.lastError', { error: lastError })}
        </p>
      ),
    ].filter(Boolean),
    banners,
    // The filled button is the way to the web page. It and its panel are one piece, so the three stand together.
    actions: [],
    aside: (
      <>
        {/* Draws nothing without a page; mounted all the same, so that a refresh cannot take an open panel away. */}
        <ProxyConnectPopover variant="header" pages={webPages.pages} {...proxy} />
        {webPages.state !== 'found' && (
          <p className="text-sm text-muted-foreground" data-testid="network-detail-no-web-page">
            {webPages.state === 'none'
              ? t('devices:networkDeviceDetailPage.webPages.none')
              : t('devices:networkDeviceDetailPage.webPages.unchecked')}
          </p>
        )}
        <ProxyConnectPopover variant="other" {...proxy} />
        {/* The one way in to change the asset (spec §10, D7). */}
        <button
          type="button"
          data-testid="network-detail-settings"
          onClick={onOpenSettings}
          className="inline-flex items-center gap-1.5 rounded-md border px-3 py-2 text-sm font-medium hover:bg-muted focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring"
        >
          <Settings aria-hidden="true" className="h-4 w-4" />
          {t('devices:networkDeviceDetailPage.header.settings')}
        </button>
      </>
    ),
    testIds: { title: 'network-device-name' },
  };
}
