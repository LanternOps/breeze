/**
 * The column registry of the shared device list: one `ListColumn<DeviceRow>`
 * per catalog id (DEVICE_LIST_COLUMN_IDS, same order) plus one per custom
 * field. Plan: docs/superpowers/plans/web-ui/2026-12-11-shared-list-component.md, W2b.
 * Cell renderers live in deviceColumnCells.tsx.
 */
import { useMemo } from 'react';
import type { TFunction } from 'i18next';
import { useTranslation } from 'react-i18next';
import {
  DEVICE_LIST_COLUMN_IDS,
  deviceRoleLabel,
  DEVICE_LIST_SORT,
  isDeviceListSortKey,
  type DeviceListColumnId,
} from '@breeze/shared';

import type { ListColumn } from '../../shared/list/types';
import type { CustomFieldDefinition } from '../../../stores/customFieldDefinitions';
import { shownDeviceStatus } from '../../../lib/maintenanceResource';
import { DEFAULT_VISIBLE_COLUMNS, ORG_TAB_COLUMN_PRESET } from '../columnVisibility';
import { displayedDisks, type DeviceDiskUsage, type DiskUsageScope } from '../diskUsage';
import type { AttentionLookup } from '../deviceAttentionCounts';
import {
  activeVpnsOf,
  agentVersionCell,
  assetTextCell,
  attentionCell,
  classCell,
  customFieldCell,
  customFieldText,
  desktopAccessCell,
  diskUsageCell,
  enrolledCell,
  formatDiskGb,
  formatRamGb,
  headlessCell,
  hardwareHealthCell,
  hostnameCell,
  inventoryCell,
  ipCell,
  isAgent,
  lastSeenCell,
  metricCell,
  numberCell,
  optionalVersionCell,
  helperVersionCell,
  organizationCell,
  osCell,
  osVersionCell,
  pendingRebootCell,
  plainTextCell,
  powerCell,
  reliabilityCell,
  roleCell,
  serverUrlCell,
  siteCell,
  statusCell,
  tagsCell,
  truncatedCell,
  typeCell,
  uptimeCell,
  vpnCell,
  warrantyCell,
  type CellEnv,
  type DeviceRow,
} from './deviceColumnCells';

export type { DeviceRow };

/**
 * Default columns of the Devices page and of the organization record's Devices tab. Status stands before the
 * organization, whose long name would push it under the fixed actions; an order a person saved is theirs.
 */
export const DEVICE_LIST_DEFAULT_COLUMNS: ReadonlyArray<DeviceListColumnId> = DEFAULT_VISIBLE_COLUMNS
  .filter((id) => id !== 'status')
  .flatMap((id) => (id === 'organization' ? ['status', id] : [id]));
export const ORG_DEVICES_DEFAULT_COLUMNS: ReadonlyArray<DeviceListColumnId> = ORG_TAB_COLUMN_PRESET.defaultVisible;

export interface DeviceColumnOptions {
  /** `devices` namespace translator. */
  t: TFunction;
  timezone?: string;
  /** Attention lookup for the visible page (see `useDeviceAttentionCounts`); null draws the placeholder. */
  attention?: AttentionLookup | null;
  customFields?: ReadonlyArray<CustomFieldDefinition>;
  /** Disk Usage cell scope; defaults to every volume. */
  diskUsageScope?: DiskUsageScope;
  /** Org id to its effective agent version, for the Agent Version tint. */
  effectiveAgentVersionByOrgId?: Record<string, string | null>;
  /** Opens a manual row from its name (#14531). */
  onOpenManualRow?: (row: DeviceRow) => void;
}

type ColumnSpec = Pick<ListColumn<DeviceRow>, 'cell' | 'card' | 'align' | 'exportValue'> & {
  label: string;
};

const str = (v: string | null | undefined) => v ?? null;
const bool = (v: boolean | null | undefined) => (typeof v === 'boolean' ? String(v) : null);
/** CPU or RAM as the CSV gives it: the sample of an online agent; blank when not online or when there is no sample. */
const liveMetric = (r: DeviceRow, v: number | null) => (r.class === 'agent' && r.status === 'online' ? v : null);

function specs(env: CellEnv): Record<DeviceListColumnId, ColumnSpec> {
  const { t } = env;
  return {
    hostname: {
      label: t('devices:deviceList.tableColumns.device'),
      cell: (r) => hostnameCell(env, r),
      card: 'title',
      exportValue: (r) => r.displayName || r.hostname,
    },
    class: { label: t('devices:deviceList.tableColumns.class'), cell: (r) => classCell(env, r), card: 'hidden', exportValue: (r) => r.class },
    type: { label: t('devices:deviceList.tableColumns.type'), cell: (r) => typeCell(env, r), card: 'hidden', exportValue: (r) => (r.class === 'agent' || !r.assetType ? null : deviceRoleLabel(r.assetType)) },
    organization: {
      label: t('devices:deviceList.tableColumns.organization'),
      cell: organizationCell,
      card: 'field',
      exportValue: (r) => r.orgName,
    },
    site: { label: t('devices:deviceList.tableColumns.site'), cell: (r) => siteCell(env, r), card: 'field', exportValue: (r) => str(r.siteName) },
    os: { label: t('devices:deviceList.tableColumns.os'), cell: (r) => osCell(env, r), card: 'field', exportValue: (r) => str(r.os) },
    osVersion: { label: t('devices:deviceList.tableColumns.osVersion'), cell: (r) => osVersionCell(env, r), card: 'hidden', exportValue: (r) => str(r.osVersion) },
    osBuild: { label: t('devices:deviceList.tableColumns.osBuild'), cell: (r) => plainTextCell(r, r.osBuild), card: 'hidden', exportValue: (r) => str(r.osBuild) },
    architecture: { label: t('devices:deviceList.tableColumns.architecture'), cell: (r) => plainTextCell(r, r.architecture), card: 'hidden', exportValue: (r) => str(r.architecture) },
    role: { label: t('devices:deviceList.tableColumns.role'), cell: (r) => roleCell(env, r), card: 'hidden', exportValue: (r) => str(r.deviceRole) },
    isHeadless: { label: t('devices:deviceList.tableColumns.isHeadless'), cell: (r) => headlessCell(env, r), card: 'hidden', exportValue: (r) => bool(r.isHeadless) },
    status: { label: t('devices:deviceList.tableColumns.status'), cell: (r) => statusCell(env, r), card: 'subtitle', exportValue: (r) => shownDeviceStatus(r) },
    attention: { label: t('devices:deviceList.tableColumns.attention'), cell: (r) => attentionCell(env, r), card: 'field' },
    pendingReboot: { label: t('devices:deviceList.tableColumns.pendingReboot'), cell: (r) => pendingRebootCell(env, r), card: 'hidden', exportValue: (r) => bool(r.pendingReboot) },
    cpu: {
      label: t('devices:deviceList.tableColumns.cpu'),
      cell: (r) => metricCell(r, r.cpuPercent),
      card: 'field',
      exportValue: (r) => liveMetric(r, r.cpuPercent),
    },
    ram: {
      label: t('devices:deviceList.tableColumns.ram'),
      cell: (r) => metricCell(r, r.ramPercent),
      card: 'field',
      exportValue: (r) => liveMetric(r, r.ramPercent),
    },
    power: {
      label: t('devices:deviceList.tableColumns.power'),
      cell: (r) => powerCell(env, r),
      card: 'hidden',
      exportValue: (r) => {
        const pct = (r.batteryStatus as { percent?: unknown } | null)?.percent;
        return typeof pct === 'number' ? Math.round(pct) : null;
      },
    },
    cpuModel: { label: t('devices:deviceList.tableColumns.cpuModel'), cell: (r) => truncatedCell(r, r.cpuModel), card: 'hidden', exportValue: (r) => str(r.cpuModel) },
    cores: { label: t('devices:deviceList.tableColumns.cores'), cell: (r) => numberCell(r, r.cpuCores, String), align: 'right', card: 'hidden', exportValue: (r) => r.cpuCores },
    ramTotal: {
      label: t('devices:deviceList.tableColumns.ramTotal'),
      cell: (r) => numberCell(r, r.ramTotalMb, formatRamGb),
      align: 'right',
      card: 'hidden',
      exportValue: (r) => r.ramTotalMb,
    },
    diskTotal: {
      label: t('devices:deviceList.tableColumns.diskTotal'),
      cell: (r) => numberCell(r, r.diskTotalGb, formatDiskGb),
      align: 'right',
      card: 'hidden',
      exportValue: (r) => r.diskTotalGb,
    },
    diskUsage: {
      label: t('devices:deviceList.diskUsage'),
      cell: (r) => diskUsageCell(env, r),
      card: 'hidden',
      // The highest used percent among the disks the cell shows.
      exportValue: (r) => {
        const shown = displayedDisks((r.disks ?? []) as DeviceDiskUsage[], env.diskUsageScope, r.os as 'windows' | 'macos' | 'linux');
        return shown.length > 0 ? Math.max(...shown.map((d) => d.usedPercent)) : null;
      },
    },
    lastSeen: {
      label: t('devices:deviceList.tableColumns.lastSeen'),
      cell: (r) => lastSeenCell(env, r),
      card: 'field',
      exportValue: (r) => str(r.lastSeenAt),
    },
    agentVersion: { label: t('devices:deviceList.tableColumns.agentVersion'), cell: (r) => agentVersionCell(env, r), card: 'hidden', exportValue: (r) => str(r.agentVersion) },
    watchdogVersion: {
      label: t('devices:deviceList.tableColumns.watchdogVersion'),
      cell: (r) => optionalVersionCell(r, r.watchdogVersion),
      card: 'hidden',
      exportValue: (r) => str(r.watchdogVersion),
    },
    helperVersion: {
      label: t('devices:deviceList.tableColumns.helperVersion'),
      cell: (r) => helperVersionCell(env, r),
      card: 'hidden',
      exportValue: (r) => str(r.helperVersion),
    },
    serverUrl: { label: t('devices:deviceList.roles.server'), cell: (r) => serverUrlCell(env, r), card: 'hidden', exportValue: (r) => str(r.agentServerUrl) },
    wanIp: { label: t('devices:deviceList.tableColumns.wanIp'), cell: (r) => ipCell(env, r, r.wanIp, 'wan-ip', true), card: 'hidden', exportValue: (r) => str(r.wanIp) },
    lanIp: { label: t('devices:deviceList.tableColumns.lanIp'), cell: (r) => ipCell(env, r, r.lanIp, 'lan-ip', false), card: 'hidden', exportValue: (r) => str(r.lanIp) },
    tags: { label: t('devices:deviceList.tableColumns.tags'), cell: (r) => tagsCell(env, r), card: 'hidden', exportValue: (r) => (r.tags.length > 0 ? r.tags.join('; ') : null) },
    lastUser: { label: t('devices:deviceList.tableColumns.lastUser'), cell: (r) => truncatedCell(r, r.lastUser), card: 'hidden', exportValue: (r) => str(r.lastUser) },
    uptime: { label: t('devices:deviceList.tableColumns.uptime'), cell: (r) => uptimeCell(env, r), card: 'hidden', exportValue: (r) => r.uptimeSeconds },
    enrolled: { label: t('devices:deviceList.tableColumns.enrolled'), cell: (r) => enrolledCell(env, r), card: 'hidden', exportValue: (r) => str(r.enrolledAt) },
    desktopAccess: {
      label: t('devices:deviceList.tableColumns.desktopAccess'),
      cell: (r) => desktopAccessCell(env, r),
      card: 'hidden',
      exportValue: (r) => (r.desktopAccess as { mode?: string } | null)?.mode ?? null,
    },
    reliability: {
      label: t('devices:deviceList.tableColumns.reliability'),
      cell: (r) => reliabilityCell(env, r),
      align: 'right',
      card: 'hidden',
      exportValue: (r) => r.reliabilityScore,
    },
    hardwareHealth: {
      label: t('devices:hardwareHealth.hardware'),
      cell: (r) => hardwareHealthCell(env, r),
      card: 'hidden',
      exportValue: (r) => str(r.hardwareHealth),
    },
    vpn: {
      label: t('devices:deviceList.tableColumns.vpn'),
      cell: (r) => vpnCell(env, r),
      card: 'hidden',
      exportValue: (r) => {
        const names = activeVpnsOf(r).map((v) => v.provider);
        return names.length > 0 ? names.join('; ') : null;
      },
    },
    serial: {
      label: t('devices:deviceList.tableColumns.serial'),
      cell: (r) => inventoryCell(env, r, r.class === 'network' ? null : r.serialNumber, 'serial'),
      card: 'hidden',
      exportValue: (r) => (r.class === 'network' ? null : str(r.serialNumber)),
    },
    productSku: {
      label: t('devices:deviceList.tableColumns.productSku'),
      cell: (r) => inventoryCell(env, r, isAgent(r) ? r.productSku : null, 'product-sku'),
      card: 'hidden',
      exportValue: (r) => (isAgent(r) ? str(r.productSku) : null),
    },
    hardwareModel: {
      label: t('devices:deviceList.tableColumns.hardwareModel'),
      cell: (r) => inventoryCell(env, r, isAgent(r) ? r.hardwareModel : null, 'model'),
      card: 'hidden',
      exportValue: (r) => (isAgent(r) ? str(r.hardwareModel) : null),
    },
    warranty: {
      label: t('devices:deviceList.tableColumns.warranty'),
      cell: (r) => warrantyCell(env, r),
      card: 'hidden',
      exportValue: (r) => str(r.warrantyEndDate),
    },
    // Manual rows carry assetTag and location; network rows carry source. Every other row has none.
    assetTag: { label: t('devices:deviceList.tableColumns.assetTag'), cell: (r) => assetTextCell(r.assetTag), card: 'hidden', exportValue: (r) => str(r.assetTag) },
    location: { label: t('devices:deviceList.tableColumns.location'), cell: (r) => assetTextCell(r.location), card: 'hidden', exportValue: (r) => str(r.location) },
    source: { label: t('devices:deviceList.tableColumns.source'), cell: (r) => <span data-testid={`device-${r.id}-source`}>{assetTextCell(r.source && t(/* i18n-dynamic */ `devices:deviceList.source.${r.source}`, { defaultValue: r.source }))}</span>, card: 'hidden', exportValue: (r) => str(r.source) },
  };
}

function customColumn(env: CellEnv, def: CustomFieldDefinition): ListColumn<DeviceRow> {
  const id = `custom.${def.fieldKey}`;
  // The API orders every custom type (number, date, boolean, then text), so
  // the only gate is the key shape the server accepts.
  const sortKey = isDeviceListSortKey(id) ? id : undefined;
  return {
    id,
    label: def.name,
    cell: (row) => customFieldCell(env, row, def),
    sortKey,
    defaultVisible: false,
    card: 'hidden',
    testId: `device-col-${id}`,
    // Values arrive with `fields: ['customFields']`, which the list asks for while a custom column is visible.
    exportValue: (row) => {
      const value = row.customFields?.[def.fieldKey];
      if (typeof value === 'number') return value;
      return customFieldText(env.t, def, value) ?? null;
    },
  };
}

export function buildDeviceColumns(opts: DeviceColumnOptions): ListColumn<DeviceRow>[] {
  const { t } = opts;
  const env: CellEnv = {
    t,
    timezone: opts.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    diskUsageScope: opts.diskUsageScope ?? 'all',
    attention: opts.attention ?? null,
    effectiveAgentVersionByOrgId: opts.effectiveAgentVersionByOrgId,
    onOpenManualRow: opts.onOpenManualRow,
  };
  const table = specs(env);
  const defaultVisible = new Set<string>(DEVICE_LIST_DEFAULT_COLUMNS);

  const catalog = DEVICE_LIST_COLUMN_IDS.map((id): ListColumn<DeviceRow> => {
    const spec = table[id];
    const rule = DEVICE_LIST_SORT[id];
    return {
      id,
      label: spec.label,
      cell: spec.cell,
      sortKey: 'key' in rule ? rule.key : undefined,
      defaultVisible: defaultVisible.has(id),
      locked: id === 'hostname',
      available:
        id === 'organization'
          ? (ctx) => (ctx.scope === 'all' ? true : { reason: t('devices:deviceListV2.columns.organizationHidden') })
          : undefined,
      card: spec.card,
      align: spec.align,
      exportValue: spec.exportValue,
      testId: `device-col-${id}`,
    };
  });
  return [...catalog, ...(opts.customFields ?? []).map((def) => customColumn(env, def))];
}

/** `buildDeviceColumns` with the translator from the `devices` namespace. */
export function useDeviceColumns(opts: Omit<DeviceColumnOptions, 't'> = {}): ListColumn<DeviceRow>[] {
  const { t } = useTranslation('devices');
  const { timezone, attention, customFields, diskUsageScope, effectiveAgentVersionByOrgId, onOpenManualRow } = opts;
  return useMemo(
    () => buildDeviceColumns({ t, timezone, attention, customFields, diskUsageScope, effectiveAgentVersionByOrgId, onOpenManualRow }),
    [t, timezone, attention, customFields, diskUsageScope, effectiveAgentVersionByOrgId, onOpenManualRow],
  );
}
