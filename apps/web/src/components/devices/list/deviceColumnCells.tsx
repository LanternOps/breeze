// Cell renderers of the shared device list's columns. Each takes the summary
// row plus the small environment `deviceColumns.tsx` builds once per render.
// Copied from DeviceList.tsx's local helpers (they are closures there, not
// exports): metricBar, the battery tooltip, reliability bands, serverHost.
import type { ReactNode } from 'react';
import type { TFunction } from 'i18next';
import { Battery, BatteryCharging, BatteryWarning, Plug } from 'lucide-react';
import type {
  BatteryStatus,
  DesktopAccessState,
  DeviceSummary,
  HardwareHealth,
  VpnPresence,
} from '@breeze/shared';

import { ENTITY_LINK_CLASS, EntityLink } from '@/components/shared/EntityLink';
import { useOpensRecords } from '@/hooks/useOpensRecords';
import { MissingValue } from '@/components/shared/states/MissingValue';
import { deviceDisplayLabel, deviceSecondaryHostname } from '@/lib/deviceDisplayLabel';
import { shownDeviceStatus } from '@/lib/maintenanceResource';
import { formatLastSeen } from '@/lib/formatTime';
import { formatDate } from '@/lib/dateTimeFormat';
import { formatDateOnly } from '@/lib/dateOnly';
import { formatNumber } from '@/lib/i18n/format';
import { toPercent } from '@/lib/deviceUtils';
import { formatUptime, widthPercentClass } from '@/lib/utils';
import { getDeviceRoleIcon, getDeviceRoleLabel } from '@/lib/deviceRoles';
import {
  formatVpnTooltip,
  getVpnBadgeClass,
  getVpnProviderIcon,
  getVpnProviderLabel,
  isVpnTunnelStateUnknown,
  vpnList,
} from '@/lib/vpnProviders';
import { dropdownChoiceLabel } from '@/lib/customFieldChoice';
import { OSIcon } from '../osIcons';
import { formatDeviceOsVersion } from '../osDisplay';
import { getAgentVersionRelation } from '../agentVersionRelation';
import ComponentStatePill from '../hardware/ComponentStatePill';
import { WARRANTY_STATUS_BADGE } from '../DeviceWarrantyCard';
import { DiskUsageBars, displayedDisks, type DeviceDiskUsage, type DiskUsageScope } from '../diskUsage';
import { DeviceAttentionPills, type AttentionLookup } from '../deviceAttentionCounts';
import type { CustomFieldDefinition } from '../../../stores/customFieldDefinitions';
import { AgentVersionBadges, HelperVersionBadge, reliabilityPresentation, StatusBadges } from './deviceRowBadges';

export type DeviceRow = DeviceSummary;


export interface CellEnv {
  t: TFunction;
  timezone: string;
  diskUsageScope: DiskUsageScope;
  attention: AttentionLookup | null;
  effectiveAgentVersionByOrgId: Record<string, string | null> | undefined;
  /** Opens a manual row (its edit dialog on the Devices page); without it the name is plain text. */
  onOpenManualRow?: (row: DeviceRow) => void;
}

const TAG_CHIP_CAP = 3;
const VPN_CHIP_CAP = 2;

export const isAgent = (row: DeviceRow) => row.class === 'agent';

const NOT_APPLICABLE = <MissingValue reason="notApplicable" />;
const NOT_REPORTED = <MissingValue reason="notReported" />;
/** The value is known, and it is nothing: no tags, no VPN, no reboot pending. */
const NONE = <MissingValue reason="none" />;

/** A cell with no value: an agent could have sent one, a network or manual row has no agent to send it. */
const missing = (row: DeviceRow): ReactNode => (isAgent(row) ? NOT_REPORTED : NOT_APPLICABLE);

/** Agent-only columns show the placeholder on network and manual rows. */
const agentOnly = (row: DeviceRow, node: ReactNode): ReactNode =>
  isAgent(row) ? node : NOT_APPLICABLE;

const MUTED = 'text-sm text-muted-foreground';

function serverHost(raw: string | null): string | null {
  if (!raw) return null;
  try {
    return new URL(raw).hostname;
  } catch {
    return null;
  }
}

const statusColors: Record<string, string> = {
  online: 'bg-success/15 text-success border-success/30',
  offline: 'bg-destructive/15 text-destructive border-destructive/30',
  maintenance: 'bg-warning/15 text-warning border-warning/30',
  quarantined: 'bg-warning/15 text-warning border-warning/30',
  updating: 'bg-info/15 text-info border-info/30',
};
const NEUTRAL_STATUS = 'bg-muted text-muted-foreground border-border';

const KNOWN_STATUSES = new Set([
  'online', 'offline', 'maintenance', 'decommissioned', 'quarantined', 'updating', 'pending', 'unknown',
]);

export function hostnameCell(env: CellEnv, row: DeviceRow): ReactNode {
  return deviceNameCell(row, undefined, env.onOpenManualRow);
}

/**
 * What the name opens (#14531): an agent row its device page, a network row
 * its network page, a manual row whatever `onOpenManualRow` opens. The
 * targets take no tab stop: the row's Enter opens them (`useRovingRows`).
 */
function nameOpener(row: DeviceRow, primary: string, hash?: string, onOpenManualRow?: (row: DeviceRow) => void): ReactNode {
  if (isAgent(row)) return <EntityLink kind="device" id={row.id} name={primary} hash={hash} tabIndex={-1} />;
  if (row.class === 'network') return <EntityLink kind="networkDevice" id={row.id} name={primary} tabIndex={-1} />;
  if (row.class === 'manual' && onOpenManualRow) {
    return (
      <button
        type="button"
        data-row-open=""
        data-testid={`device-${row.id}-open-manual`}
        tabIndex={-1}
        className={`${ENTITY_LINK_CLASS} text-left text-foreground`}
        onClick={(event) => {
          event.stopPropagation();
          onOpenManualRow(row);
        }}
      >
        <span className="min-w-0 truncate">{primary}</span>
      </button>
    );
  }
  return primary;
}

/**
 * The device column's cell. `hash` opens a tab of the device's page (the
 * OneDrive page's list opens `#onedrive`).
 */
export function deviceNameCell(row: DeviceRow, hash?: string, onOpenManualRow?: (row: DeviceRow) => void): ReactNode {
  const primary = deviceDisplayLabel(row.displayName, row.hostname, row.hostname);
  const secondaryHostname = deviceSecondaryHostname(primary, row.hostname);
  return (
    <div className="min-w-0">
      <span className="block truncate font-medium" title={primary}>
        {nameOpener(row, primary, hash, onOpenManualRow)}
      </span>
      {secondaryHostname && (
        <span className="block truncate text-xs text-muted-foreground" title={secondaryHostname}>
          {secondaryHostname}
        </span>
      )}
    </div>
  );
}

export function classCell(env: CellEnv, row: DeviceRow): ReactNode {
  const { t } = env;
  const manual = row.class === 'manual';
  const network = row.class === 'network';
  const badge = manual
    ? 'bg-warning/15 text-warning border-warning/30'
    : network
      ? 'bg-info/15 text-info border-info/30'
      : 'bg-primary/10 text-primary border-primary/30';
  const title = manual
    ? t('devices:deviceList.manualAsset')
    : network
      ? t('devices:deviceList.networkDiscoveredDevice')
      : t('devices:deviceList.agentManagedEndpoint');
  const label = manual ? t('devices:deviceList.manual') : network ? t('devices:deviceList.network') : t('devices:deviceList.agent');
  return (
    <span
      data-testid={`device-${row.id}-class-badge`}
      title={title}
      className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium ${badge}`}
    >
      {label}
    </span>
  );
}

/** Type is the asset type of a non-agent row, which the summary does not carry yet. */
export function typeCell(env: CellEnv, row: DeviceRow): ReactNode {
  if (row.class === 'agent' || !row.assetType) return <span className="whitespace-nowrap">{NOT_APPLICABLE}</span>;
  return <span className="whitespace-nowrap text-muted-foreground">{getDeviceRoleLabel(row.assetType)}</span>;
}

/** The name as a link to its record, or as text for a person who may not open it. */
function OwnerName({ kind, id, name }: { kind: 'org' | 'site'; id: string; name: string }) {
  const opens = useOpensRecords();
  return <EntityLink kind={kind} id={opens[kind] ? id : ''} name={name} tone="muted" tabIndex={-1} />;
}

export function organizationCell(row: DeviceRow): ReactNode {
  return (
    <span className="block min-w-0 truncate md:max-w-[min(20rem,25vw)] text-muted-foreground" title={row.orgName}>
      <OwnerName kind="org" id={row.orgId} name={row.orgName} />
    </span>
  );
}

export function siteCell(env: CellEnv, row: DeviceRow): ReactNode {
  if (!row.siteId || !row.siteName) return missing(row);
  return (
    <span className="block max-w-[160px] truncate text-muted-foreground" title={row.siteName}>
      <OwnerName kind="site" id={row.siteId} name={row.siteName} />
    </span>
  );
}

export function osCell(env: CellEnv, row: DeviceRow): ReactNode {
  return agentOnly(
    row,
    <OSIcon os={(row.os ?? '') as 'windows' | 'macos' | 'linux'} className="h-4 w-4 text-muted-foreground" />,
  );
}

export function osVersionCell(env: CellEnv, row: DeviceRow): ReactNode {
  const v = formatDeviceOsVersion(row.os, row.osVersion);
  return v ? <span className={`${MUTED} whitespace-nowrap`}>{v}</span> : missing(row);
}

export function plainTextCell(row: DeviceRow, value: string | null | undefined): ReactNode {
  return value ? <span className={MUTED}>{value}</span> : missing(row);
}

/** The asset tag, location and source of a network or manual row: an agent row has none of them. */
export function assetTextCell(value: string | null | undefined): ReactNode {
  return value ? <span className={MUTED}>{value}</span> : NOT_APPLICABLE;
}

export function roleCell(env: CellEnv, row: DeviceRow): ReactNode {
  const { t } = env;
  const role = row.deviceRole ?? 'unknown';
  const Icon = getDeviceRoleIcon(role);
  const label = t(/* i18n-dynamic */ `devices:deviceList.roles.${role}`, { defaultValue: getDeviceRoleLabel(role) });
  return (
    <span data-testid={`device-${row.id}-role`}>
      {agentOnly(
        row,
        <span
          className="inline-flex items-center justify-center rounded-full border bg-muted/50 p-1.5"
          title={label}
          aria-label={label}
        >
          <Icon className="h-3.5 w-3.5" />
        </span>,
      )}
    </span>
  );
}

export function headlessCell(env: CellEnv, row: DeviceRow): ReactNode {
  if (typeof row.isHeadless !== 'boolean') return missing(row);
  return <span className={MUTED}>{row.isHeadless ? env.t('devices:deviceList.yes') : env.t('devices:deviceList.no')}</span>;
}

export function statusCell(env: CellEnv, row: DeviceRow): ReactNode {
  const { t } = env;
  const status = shownDeviceStatus(row);
  const label = KNOWN_STATUSES.has(status)
    ? t(/* i18n-dynamic */ `devices:deviceList.statuses.full.${status}`)
    : status;
  // #8407: the primary status, at most one secondary pill (the rest behind "+N"), the reboot dot.
  return (
    <div className="flex items-center gap-1">
      <span
        className={`inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium ${statusColors[status] ?? NEUTRAL_STATUS}`}
        title={label}
      >
        {label}
      </span>
      <StatusBadges t={t} row={row} />
      {/* Pending reboot is only actionable while the box is reachable. */}
      {row.pendingReboot && row.status !== 'offline' && (
        <span
          data-testid={`device-${row.id}-pending-reboot-badge`}
          title={t('devices:deviceList.theOsReportsAPendingReboot')}
          aria-label={t('devices:deviceList.rebootPending')}
          role="img"
          className="inline-block h-2 w-2 shrink-0 rounded-full bg-warning"
        />
      )}
    </div>
  );
}

export function attentionCell(env: CellEnv, row: DeviceRow): ReactNode {
  if (!isAgent(row) || !env.attention) return missing(row);
  return <DeviceAttentionPills deviceId={row.id} entry={env.attention(row.id)} />;
}

export function pendingRebootCell(env: CellEnv, row: DeviceRow): ReactNode {
  if (!row.pendingReboot) return isAgent(row) && row.pendingReboot === false ? NONE : missing(row);
  return (
    <span className="inline-flex items-center whitespace-nowrap rounded-full border border-warning/30 bg-warning/15 px-2 py-0.5 text-[11px] font-medium text-warning">
      {env.t('devices:deviceList.rebootPending')}
    </span>
  );
}

/**
 * Calm brand fill, escalating amber then red at genuine pressure (>=75% / >=90%).
 * An online device with no sample yet reads a dash in the table, the grid and
 * the CSV: 0% would claim a measurement that does not exist (#14306).
 */
export function metricCell(row: DeviceRow, raw: number | null): ReactNode {
  if (!isAgent(row) || row.status !== 'online' || raw === null || raw === undefined) return missing(row);
  const percent = toPercent(raw);
  return (
    <div className="flex items-center gap-2">
      <div className="h-2 w-16 overflow-hidden rounded-full bg-muted">
        <div
          className={`h-full rounded-full ${percent >= 90 ? 'bg-destructive' : percent >= 75 ? 'bg-warning' : 'bg-primary/70'} ${widthPercentClass(percent)}`}
        />
      </div>
      <span className="w-10 text-right tabular-nums">{percent}%</span>
    </div>
  );
}

const batteryStateLabel: Record<NonNullable<BatteryStatus['chargingState']>, string> = {
  charging: 'Charging',
  discharging: 'On battery',
  full: 'Full',
  not_charging: 'Not charging',
  unknown: 'Unknown',
};

function batteryDuration(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
  return `${m}m`;
}

function batteryTooltip(env: CellEnv, b: BatteryStatus): string {
  const parts: string[] = [];
  if (typeof b.percent === 'number') parts.push(`${Math.round(b.percent)}%`);
  if (b.chargingState) parts.push(batteryStateLabel[b.chargingState] ?? b.chargingState);
  if (b.pluggedIn !== undefined) {
    parts.push(b.pluggedIn ? env.t('devices:deviceList.pluggedInAc') : env.t('devices:deviceList.onBatteryPower'));
  }
  if (typeof b.timeRemainingMinutes === 'number') parts.push(`~${batteryDuration(b.timeRemainingMinutes)} remaining`);
  if (typeof b.timeToFullMinutes === 'number') parts.push(`~${batteryDuration(b.timeToFullMinutes)} to full`);
  if (b.reportedAt) parts.push(`reported ${formatLastSeen(b.reportedAt, env.timezone)}`);
  return parts.join(' • ');
}

export function powerCell(env: CellEnv, row: DeviceRow): ReactNode {
  const b = row.batteryStatus as BatteryStatus | null;
  if (!isAgent(row) || !b || !b.present) {
    // A desktop that reports no battery cannot have a charge.
    return <span data-testid={`device-${row.id}-power`}>{b ? NOT_APPLICABLE : missing(row)}</span>;
  }
  const pct = typeof b.percent === 'number' ? Math.round(b.percent) : null;
  const charging = b.chargingState === 'charging';
  const low = pct !== null && pct <= 20 && b.pluggedIn !== true && !charging && b.chargingState !== 'full';
  const Icon = charging ? BatteryCharging : b.pluggedIn ? Plug : low ? BatteryWarning : Battery;
  const color = low ? 'text-destructive' : charging ? 'text-success' : 'text-muted-foreground';
  return (
    <span
      className="inline-flex items-center gap-1.5 whitespace-nowrap"
      title={batteryTooltip(env, b)}
      data-testid={`device-${row.id}-power`}
    >
      <Icon className={`h-4 w-4 shrink-0 ${color}`} aria-hidden="true" />
      <span className={low ? 'font-medium text-destructive tabular-nums' : 'tabular-nums'}>
        {pct !== null ? `${pct}%` : batteryStateLabel[b.chargingState ?? 'unknown']}
      </span>
    </span>
  );
}

export function truncatedCell(row: DeviceRow, value: string | null | undefined, testId?: string): ReactNode {
  return (
    <span className={`block max-w-[220px] truncate ${MUTED}`} title={value ?? ''} data-testid={testId}>
      {value || missing(row)}
    </span>
  );
}

export function numberCell(row: DeviceRow, value: number | null | undefined, format: (n: number) => string): ReactNode {
  return typeof value === 'number' ? <span className="tabular-nums">{format(value)}</span> : missing(row);
}

export const formatRamGb = (mb: number) =>
  `${formatNumber(mb / 1024, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} GB`;
export const formatDiskGb = (gb: number) => `${gb} GB`;

export function diskUsageCell(env: CellEnv, row: DeviceRow): ReactNode {
  // `disks` is present only when the request asked for fields: ['disks'].
  const disks = (row.disks ?? []) as DeviceDiskUsage[];
  const shown = displayedDisks(disks, env.diskUsageScope, row.os as 'windows' | 'macos' | 'linux');
  const osVolumeUnknown =
    env.diskUsageScope === 'os' && row.os === 'windows' && disks.length > 0 && !disks.some((d) => d?.isOsVolume === true);
  const noUsage = osVolumeUnknown ? (
    <MissingValue reason="notReported" hint={env.t('devices:deviceList.osDiskUsageUnavailable')} />
  ) : (
    NOT_REPORTED
  );
  return (
    <div data-testid={`device-${row.id}-disk-usage`}>
      {agentOnly(row, shown.length > 0 ? <DiskUsageBars disks={shown} /> : noUsage)}
    </div>
  );
}

export function lastSeenCell(env: CellEnv, row: DeviceRow): ReactNode {
  if (!row.lastSeenAt) return missing(row);
  return <span className={`${MUTED} whitespace-nowrap`}>{formatLastSeen(row.lastSeenAt, env.timezone)}</span>;
}

const AGENT_VERSION_COLORS = {
  equal: 'bg-success/15 text-success',
  ahead: 'bg-info/15 text-info',
  behind: 'bg-warning/15 text-warning',
} as const;

export function agentVersionCell(env: CellEnv, row: DeviceRow): ReactNode {
  const effective = env.effectiveAgentVersionByOrgId?.[row.orgId] ?? null;
  const relation = getAgentVersionRelation(row.agentVersion, effective);
  const testId = `device-${row.id}-agent-version`;
  if (relation === 'unknown') {
    return (
      <span data-testid={testId} className={`${MUTED} whitespace-nowrap`}>
        {row.agentVersion || missing(row)}
        <AgentVersionBadges t={env.t} row={row} />
      </span>
    );
  }
  const tooltipKey =
    relation === 'equal'
      ? 'deviceList.agentVersionRelation.equalTooltip'
      : relation === 'ahead'
        ? 'deviceList.agentVersionRelation.aheadTooltip'
        : 'deviceList.agentVersionRelation.behindTooltip';
  return (
    <span data-testid={testId} className="whitespace-nowrap text-sm">
      <span
        data-agent-version-relation={relation}
        title={env.t(/* i18n-dynamic */ tooltipKey, { version: effective })}
        className={`rounded px-1.5 py-0.5 text-xs font-medium ${AGENT_VERSION_COLORS[relation]}`}
      >
        {row.agentVersion}
      </span>
      <AgentVersionBadges t={env.t} row={row} />
    </span>
  );
}

export function optionalVersionCell(row: DeviceRow, raw: string | null, testId?: string): ReactNode {
  const version = raw?.trim();
  return (
    <span data-testid={testId} className={`${MUTED} whitespace-nowrap`}>
      {agentOnly(row, version || NOT_REPORTED)}
    </span>
  );
}

/** The Assist version, and the badge when Assist is not installed or not run (#6925). */
export function helperVersionCell(env: CellEnv, row: DeviceRow): ReactNode {
  const version = row.helperVersion?.trim();
  return (
    <span data-testid={`device-${row.id}-helper-version`} className={`${MUTED} whitespace-nowrap`}>
      {agentOnly(row, version || NOT_REPORTED)}
      <HelperVersionBadge t={env.t} row={row} />
    </span>
  );
}

export function serverUrlCell(env: CellEnv, row: DeviceRow): ReactNode {
  return (
    <span
      className={`${MUTED} whitespace-nowrap`}
      title={row.agentServerUrl ?? undefined}
      data-testid={`device-${row.id}-server-url`}
    >
      {serverHost(row.agentServerUrl) || missing(row)}
    </span>
  );
}

export function ipCell(env: CellEnv, row: DeviceRow, value: string | null, testId: string, agentOnlyValue: boolean): ReactNode {
  const node = value || missing(row);
  return (
    <span
      className={`${MUTED} whitespace-nowrap font-mono`}
      title={value ?? undefined}
      data-testid={`device-${row.id}-${testId}`}
    >
      {agentOnlyValue ? agentOnly(row, node) : node}
    </span>
  );
}

export function tagsCell(env: CellEnv, row: DeviceRow): ReactNode {
  if (!row.tags || row.tags.length === 0) return NONE;
  return (
    <div className="flex max-w-[220px] flex-wrap items-center gap-1" title={row.tags.join(', ')}>
      {row.tags.slice(0, TAG_CHIP_CAP).map((tag) => (
        <span
          key={tag}
          className="inline-flex items-center rounded-full border border-border bg-muted/50 px-2 py-0.5 text-xs font-medium text-foreground"
        >
          {tag}
        </span>
      ))}
      {row.tags.length > TAG_CHIP_CAP && (
        <span className="inline-flex items-center rounded-full border border-border px-2 py-0.5 text-xs font-medium text-muted-foreground">
          {env.t('devices:deviceList.text2')}
          {row.tags.length - TAG_CHIP_CAP}
        </span>
      )}
    </div>
  );
}

export function uptimeCell(env: CellEnv, row: DeviceRow): ReactNode {
  if (row.status !== 'online' || row.uptimeSeconds == null) return missing(row);
  return <span className={`${MUTED} whitespace-nowrap`}>{formatUptime(row.uptimeSeconds)}</span>;
}

export function enrolledCell(env: CellEnv, row: DeviceRow): ReactNode {
  if (!row.enrolledAt) return missing(row);
  const text = formatDate(row.enrolledAt, { timeZone: env.timezone, fallback: row.enrolledAt });
  return <span className={`${MUTED} whitespace-nowrap`}>{text}</span>;
}

export function desktopAccessCell(env: CellEnv, row: DeviceRow): ReactNode {
  const da = row.desktopAccess as DesktopAccessState | null;
  if (!da) return missing(row);
  return (
    <span
      className="inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium text-muted-foreground"
      title={`mode=${da.mode}; loginUi=${da.loginUiReachable}; virtualDisplay=${da.virtualDisplayReady}`}
    >
      {da.mode}
    </span>
  );
}

// Score band; keep in step with DeviceReliabilityPanel's scoreClass.
function reliabilityBand(score: number): string {
  if (score <= 50) return 'bg-destructive/15 text-destructive border-destructive/30';
  if (score <= 70) return 'bg-warning/15 text-warning border-warning/30';
  if (score <= 85) return 'bg-info/15 text-info border-info/30';
  return 'bg-success/15 text-success border-success/30';
}

export function reliabilityCell(env: CellEnv, row: DeviceRow): ReactNode {
  const score = row.reliabilityScore;
  if (typeof score !== 'number') return <span data-testid={`device-${row.id}-reliability`}>{missing(row)}</span>;
  const { provisional, title, trend } = reliabilityPresentation(env.t, row, score);
  return (
    <span data-testid={`device-${row.id}-reliability`}>
      <span
        className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium tabular-nums ${
          provisional ? 'border-border bg-muted text-muted-foreground' : reliabilityBand(score)
        }`}
        title={title}
      >
        {score}
        {trend && (
          <span aria-label={trend.label} className="opacity-80">
            {trend.glyph}
          </span>
        )}
      </span>
    </span>
  );
}

export function hardwareHealthCell(env: CellEnv, row: DeviceRow): ReactNode {
  return (
    <span data-testid={`device-${row.id}-hardware-health`}>
      {agentOnly(
        row,
        row.hardwareHealth ? <ComponentStatePill health={row.hardwareHealth as HardwareHealth} /> : NOT_REPORTED,
      )}
    </span>
  );
}

export function activeVpnsOf(row: DeviceRow): VpnPresence[] {
  return Array.isArray(row.activeVpns) ? vpnList(row.activeVpns as VpnPresence[]) : [];
}

export function vpnCell(env: CellEnv, row: DeviceRow): ReactNode {
  const { t } = env;
  const active = activeVpnsOf(row);
  if (active.length === 0) {
    const known = isAgent(row) && Array.isArray(row.activeVpns);
    return <span data-testid={`device-${row.id}-vpn`}>{known ? NONE : missing(row)}</span>;
  }
  const shown = active.slice(0, VPN_CHIP_CAP);
  const overflow = active.length - shown.length;
  const stateLabel = (vpn: VpnPresence) =>
    vpn.active ? undefined : isVpnTunnelStateUnknown(vpn) ? t('devices:deviceList.vpnClientRunning') : t('devices:deviceList.vpnDisconnected');
  const fullTitle = active.map((vpn) => formatVpnTooltip(vpn, stateLabel(vpn))).join('\n');
  return (
    <span className="inline-flex items-center gap-1 whitespace-nowrap" title={fullTitle} data-testid={`device-${row.id}-vpn`}>
      {shown.map((vpn) => {
        const Icon = getVpnProviderIcon(vpn.provider);
        return (
          <span
            key={`${vpn.provider}:${vpn.interfaceName}`}
            className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium ${getVpnBadgeClass(vpn)}`}
            title={formatVpnTooltip(vpn, stateLabel(vpn))}
            data-vpn-active={vpn.active ? 'true' : 'false'}
            data-testid={`device-${row.id}-vpn-badge-${vpn.provider}`}
          >
            <Icon className="h-3 w-3 shrink-0" aria-hidden="true" />
            {getVpnProviderLabel(vpn.provider)}
          </span>
        );
      })}
      {overflow > 0 && (
        <span
          className="inline-flex items-center rounded-full border border-muted px-1.5 py-0.5 text-xs font-medium text-muted-foreground"
          data-testid={`device-${row.id}-vpn-overflow`}
        >
          {t('devices:deviceList.text2')}
          {overflow}
        </span>
      )}
    </span>
  );
}

export function warrantyCell(env: CellEnv, row: DeviceRow): ReactNode {
  // Present only when the request asked for fields: ['warranty'].
  const badge = row.warrantyStatus ? WARRANTY_STATUS_BADGE[row.warrantyStatus] : null;
  return (
    <span className="whitespace-nowrap" data-testid={`device-${row.id}-warranty`}>
      {agentOnly(
        row,
        row.warrantyEndDate || badge ? (
          <span className="inline-flex items-center gap-2">
            {row.warrantyEndDate && <span className="tabular-nums">{formatDateOnly(row.warrantyEndDate)}</span>}
            {badge && (
              <span
                className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${badge.color}`}
                data-testid={`device-${row.id}-warranty-status`}
              >
                {env.t(/* i18n-dynamic */ `devices:deviceWarrantyCard.status.${badge.label}`)}
              </span>
            )}
          </span>
        ) : (
          NOT_REPORTED
        ),
      )}
    </span>
  );
}

/** Serial, product number and model, each with its own agent/manual rule and testid. */
export function inventoryCell(env: CellEnv, row: DeviceRow, value: string | null, testId: string): ReactNode {
  return (
    <span className={`block max-w-[200px] ${MUTED}`} data-testid={`device-${row.id}-${testId}`}>
      {value ? <span className="block truncate" title={value}>{value}</span> : missing(row)}
    </span>
  );
}

export function customFieldText(t: TFunction, def: CustomFieldDefinition, value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  const choice = dropdownChoiceLabel(def, value);
  if (choice !== undefined) return choice;
  if (typeof value === 'boolean') return value ? t('common:labels.yes') : t('common:labels.no');
  if (Array.isArray(value)) return value.length > 0 ? value.join(', ') : null;
  return String(value);
}

export function customFieldCell(env: CellEnv, row: DeviceRow, def: CustomFieldDefinition): ReactNode {
  const value = row.customFields?.[def.fieldKey];
  const text = customFieldText(env.t, def, value);
  return (
    <span className={`block max-w-[200px] truncate ${MUTED}`} data-testid={`device-${row.id}-custom-${def.fieldKey}`}>
      {text ?? missing(row)}
    </span>
  );
}
