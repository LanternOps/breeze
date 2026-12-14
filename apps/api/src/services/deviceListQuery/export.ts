/**
 * `POST /devices/query/export` (feature #13852, contract C7): the device list
 * as a CSV file, built on the server from the same compiled query as
 * `POST /devices/query` (`run.ts`), so the file holds exactly the rows the
 * list shows, in the list's order, within the same organizations and sites.
 *
 * - One read of at most 10,001 rows (`readDeviceListRows`, which runs every
 *   statement through `boundedRead` under the request deadline), inside the
 *   request's RLS transaction. A window that size takes longer than a page of
 *   50, so the export has its own budget: each statement at most
 *   `DEVICE_LIST_EXPORT_STATEMENT_MS`, the request at most
 *   `DEVICE_LIST_EXPORT_DEADLINE_MS` (a page keeps the list's own).
 *   More than 10,000 rows is EXPORT_TOO_LARGE before any CSV is produced: a capped file would look complete when it is not.
 * - The rows are serialized after the read, so nothing streams past the
 *   transaction.
 * - `rowIds` (an ids-mode selection) narrows each class branch to its own ids
 *   ANDed into the query's conditions, so an id outside the query's scope
 *   matches nothing.
 * - Cells go through the shared CSV writer (`@breeze/shared` `csvRow`), the
 *   one the web exporter uses: every cell RFC 4180 quoted and a cell that a
 *   spreadsheet would read as a formula prefixed with `'`.
 *
 * The file is today's Devices export (`apps/web/src/components/devices/
 * deviceCsvExport.ts`, owner ruling 2026-12-13), so a spreadsheet built on it
 * keeps working: the Device column first, then the requested columns in
 * request order; the header is the Column chooser's English label, with the
 * unit for a numeric cell (`deviceListExportHeader`); each cell is the value
 * the list shows, machine-friendly: display labels (class, type, role, OS,
 * status, VPN provider), `Yes`/`No` booleans, ISO 8601 timestamps, bare
 * numbers, and an empty cell where the list draws a dash (CPU, RAM and uptime
 * of a device that is not online, a column the row's class does not have).
 * The parity test (`export.parity.test.ts`) pins it.
 *
 * A projection in `query.include` (feature #13852 W4a) narrows and orders the
 * file exactly as it does the list (its filter fields and sort key), but its
 * value is not a column id, so it is never written, and never read: the rows
 * are read without the projections' columns and joins (`withoutProjectionValues`).
 */
import { inArray, sql, type SQL } from 'drizzle-orm';
import { z } from 'zod';
import {
  csvRow,
  DEVICE_LIST_COLUMN_IDS,
  deviceListExportHeader,
  deviceListQuerySchema,
  deviceRoleLabel,
  formatDeviceOsVersion,
  orderedVpns,
  vpnProviderLabel,
  type DeviceListColumnId,
  type DeviceRowClass,
  type DeviceSummary,
} from '@breeze/shared';
import { devices, discoveredAssets, manualAssets } from '../../db/schema';
import { invalidListQuery } from './errors';
import type { DeviceListField } from './rows';
import {
  formatAttentionCell,
  readDeviceAttentionCounts,
  type AttentionCountsAuth,
  type DeviceAttentionCounts,
} from '../deviceAttentionCounts';
import {
  assertCompiledGroupsReadable,
  boundedRead,
  compileDeviceListQuery,
  narrowBranches,
  readDeviceListRows,
  withoutProjectionValues,
} from './run';
import type { DeviceListAuth, DeviceListPermissions } from './scope';

/** The most rows one export holds. */
export const DEVICE_LIST_EXPORT_MAX_ROWS = 10_000;
/** Per-statement budget of the export's reads. */
export const DEVICE_LIST_EXPORT_STATEMENT_MS = 10_000;
/** The whole export request's read budget. */
export const DEVICE_LIST_EXPORT_DEADLINE_MS = 15_000;
/** The most row ids an ids-mode selection may name. */
export const DEVICE_LIST_EXPORT_MAX_ROW_IDS = 10_000;

const ROW_ID_PATTERN = /^(agent|network|manual):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

export const deviceListExportBodySchema = z
  .object({
    query: deviceListQuerySchema,
    columns: z
      .array(z.enum(DEVICE_LIST_COLUMN_IDS))
      .min(1)
      .max(DEVICE_LIST_COLUMN_IDS.length)
      .superRefine((columns, ctx) => {
        const seen = new Set<string>();
        columns.forEach((column, index) => {
          if (seen.has(column)) ctx.addIssue({ code: 'custom', path: [index], message: `Column ${column} is listed twice` });
          seen.add(column);
        });
      }),
    rowIds: z
      .array(z.string().regex(ROW_ID_PATTERN, { message: 'A row id is class:uuid' }))
      .max(DEVICE_LIST_EXPORT_MAX_ROW_IDS)
      .optional(),
  })
  .strict();

export type DeviceListExportBody = z.infer<typeof deviceListExportBodySchema>;

/**
 * Columns the server cannot write: `diskUsage` depends on the browser's
 * volume-scope setting (see `DEVICE_LIST_SORT`). `attention` is not in the
 * list row either; the export reads its counts after the rows (#14049).
 */
const NOT_EXPORTABLE = {
  diskUsage: "Disk usage depends on the browser's volume-scope setting",
} as const satisfies Partial<Record<DeviceListColumnId, string>>;

export type ExportableColumn = Exclude<DeviceListColumnId, keyof typeof NOT_EXPORTABLE>;

type Cell = string | number | null;

/** The Status column's text: the web's English full status labels (`deviceList.statuses.full`, en). */
export const DEVICE_STATUS_EXPORT_LABELS: Readonly<Record<string, string>> = {
  online: 'Online',
  offline: 'Offline',
  maintenance: 'Maintenance',
  decommissioned: 'Removed',
  quarantined: 'Quarantined',
  updating: 'Updating',
  pending: 'Pending',
  unknown: 'Unknown',
};
/** What the list writes for a row whose organization or site name it could not read (en). */
export const UNKNOWN_ORG_LABEL = 'Unknown Org';
export const UNKNOWN_SITE_LABEL = 'Unknown Site';

const OS_LABELS: Readonly<Record<string, string>> = { windows: 'Windows', macos: 'macOS', linux: 'Linux' };
const CLASS_LABELS: Readonly<Record<DeviceRowClass, string>> = { agent: 'Agent', network: 'Network', manual: 'Manual' };

const own = <T>(table: Readonly<Record<string, T>>, key: string | null | undefined): T | undefined =>
  key != null && Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

const yesNo = (value: boolean | null): Cell => (value === null ? null : value ? 'Yes' : 'No');

/** A percent as the list holds it: one decimal, 0 to 100, 0 when there is no sample. */
function listPercent(value: number | null): number {
  if (value === null || !Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, Number(value.toFixed(1))));
}

function isoOrEmpty(raw: string | null | undefined): Cell {
  if (!raw) return null;
  const ms = new Date(raw).getTime();
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

/** A warranty end is a calendar date and is written as it is; anything else as a timestamp. */
function dateOnlyOrEmpty(raw: string | null | undefined): Cell {
  if (!raw) return null;
  return /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : isoOrEmpty(raw);
}

/** The host of the agent's server URL; empty when it is not a URL. */
function serverHost(raw: string | null): Cell {
  if (!raw) return null;
  try {
    return new URL(raw).hostname;
  } catch {
    return null;
  }
}

/** Every reported VPN's provider label, connected first (the list's VPN column). */
function vpnLabels(value: unknown): Cell {
  if (!Array.isArray(value)) return null;
  const vpns = value.flatMap((entry) => {
    const vpn = record(entry);
    return vpn && typeof vpn.provider === 'string'
      ? [{ provider: vpn.provider as never, active: vpn.active === true, interfaceName: typeof vpn.interfaceName === 'string' ? vpn.interfaceName : '' }]
      : [];
  });
  return orderedVpns(vpns).map((vpn) => vpnProviderLabel(vpn.provider)).join(', ');
}

const isAgent = (row: DeviceSummary) => row.class === 'agent';
/** CPU, RAM and uptime are live values: blank unless the device is online. */
const isOnline = (row: DeviceSummary) => row.status === 'online';

/** What a cell may read besides its row: values read after the rows. */
export interface ExportCellContext {
  /** Open alerts and tickets by device id, read when the Attention column is exported. */
  attention?: Readonly<Record<string, DeviceAttentionCounts>>;
}

/** The value of each column for one row. A new column id fails typecheck until it is mapped here or refused above. */
const COLUMN_VALUE: Record<ExportableColumn, (row: DeviceSummary, ctx: ExportCellContext) => Cell> = {
  hostname: (row) => row.displayName || row.hostname,
  attention: (row, ctx) => (isAgent(row) ? formatAttentionCell(ctx.attention?.[row.id]) : null),
  class: (row) => CLASS_LABELS[row.class],
  type: (row) => (isAgent(row) ? null : deviceRoleLabel(row.assetType ?? 'unknown')),
  organization: (row) => row.orgName || UNKNOWN_ORG_LABEL,
  site: (row) => row.siteName || UNKNOWN_SITE_LABEL,
  os: (row) => own(OS_LABELS, row.os) ?? null,
  osVersion: (row) => formatDeviceOsVersion(row.os, row.osVersion),
  osBuild: (row) => row.osBuild,
  architecture: (row) => row.architecture,
  role: (row) => (isAgent(row) ? deviceRoleLabel(row.deviceRole ?? 'unknown') : null),
  isHeadless: (row) => yesNo(row.isHeadless),
  status: (row) => own(DEVICE_STATUS_EXPORT_LABELS, row.status) ?? row.status,
  pendingReboot: (row) => (row.pendingReboot ? 'Yes' : null),
  cpu: (row) => (isAgent(row) && isOnline(row) ? listPercent(row.cpuPercent) : null),
  ram: (row) => (isAgent(row) && isOnline(row) ? listPercent(row.ramPercent) : null),
  power: (row) => {
    const battery = record(row.batteryStatus);
    return battery?.present === true && typeof battery.percent === 'number' ? battery.percent : null;
  },
  cpuModel: (row) => row.cpuModel,
  cores: (row) => row.cpuCores,
  ramTotal: (row) => row.ramTotalMb,
  diskTotal: (row) => row.diskTotalGb,
  lastSeen: (row) => isoOrEmpty(row.lastSeenAt),
  agentVersion: (row) => row.agentVersion,
  watchdogVersion: (row) => row.watchdogVersion?.trim() ?? null,
  helperVersion: (row) => row.helperVersion?.trim() ?? null,
  serverUrl: (row) => serverHost(row.agentServerUrl),
  wanIp: (row) => row.wanIp,
  lanIp: (row) => row.lanIp,
  tags: (row) => row.tags.join(', '),
  lastUser: (row) => row.lastUser,
  uptime: (row) => (isOnline(row) ? row.uptimeSeconds : null),
  enrolled: (row) => isoOrEmpty(row.enrolledAt),
  desktopAccess: (row) => {
    const mode = record(row.desktopAccess)?.mode;
    return typeof mode === 'string' ? mode : null;
  },
  reliability: (row) => row.reliabilityScore,
  hardwareHealth: (row) => row.hardwareHealth,
  vpn: (row) => vpnLabels(row.activeVpns),
  serial: (row) => (row.class === 'network' ? null : row.serialNumber),
  productSku: (row) => (isAgent(row) ? row.productSku : null),
  hardwareModel: (row) => (isAgent(row) ? row.hardwareModel : null),
  warranty: (row) => (isAgent(row) ? dateOnlyOrEmpty(row.warrantyEndDate) : null),
  assetTag: (row) => (row.class === 'manual' ? row.assetTag ?? null : null),
  location: (row) => (row.class === 'manual' ? row.location ?? null : null),
  source: (row) => (row.class === 'network' ? row.source ?? null : null),
};

function isExportable(column: DeviceListColumnId): column is ExportableColumn {
  return !Object.prototype.hasOwnProperty.call(NOT_EXPORTABLE, column);
}

/**
 * The file's columns: the Device column first (always, as today's export
 * writes it), then the requested columns in request order; or the 400 for the
 * first requested column the server cannot write.
 */
export function exportableColumns(columns: readonly DeviceListColumnId[]): ExportableColumn[] {
  const requested = columns.map((column, index) => {
    if (!isExportable(column)) {
      throw invalidListQuery(`Column ${column} cannot be exported: ${NOT_EXPORTABLE[column]}`, ['columns', index]);
    }
    return column;
  });
  return ['hostname', ...requested.filter((column) => column !== 'hostname')];
}

/** Read at call time, not import time, so a module that mocks the schema can still import this one. */
const idColumn = (cls: DeviceRowClass) => ({ agent: devices.id, network: discoveredAssets.id, manual: manualAssets.id })[cls];

/** Each class branch narrowed to its ids in `rowIds`; a class with none matches nothing. */
export function rowIdConditions(rowIds: readonly string[]): Record<DeviceRowClass, SQL> {
  const ids: Record<DeviceRowClass, Set<string>> = { agent: new Set(), network: new Set(), manual: new Set() };
  for (const rowId of rowIds) {
    const match = ROW_ID_PATTERN.exec(rowId);
    if (match) ids[match[1]!.toLowerCase() as DeviceRowClass].add(match[2]!.toLowerCase());
  }
  const condition = (cls: DeviceRowClass): SQL =>
    ids[cls].size > 0 ? inArray(idColumn(cls), [...ids[cls]]) : sql`false`;
  return { agent: condition('agent'), network: condition('network'), manual: condition('manual') };
}

/** The CSV text: the header labels, then one line per row. */
export function devicesToCsv(
  columns: readonly ExportableColumn[],
  rows: readonly DeviceSummary[],
  ctx: ExportCellContext = {},
): string {
  return [
    csvRow(columns.map(deviceListExportHeader)),
    ...rows.map((row) => csvRow(columns.map((column) => COLUMN_VALUE[column](row, ctx)))),
  ].join('\n');
}

export type DeviceListExportResult =
  | { kind: 'csv'; csv: string; rowCount: number }
  | { kind: 'tooLarge'; maxRows: number };

export async function runDeviceListExport(
  auth: DeviceListAuth & Pick<AttentionCountsAuth, 'allowedSiteIds'>,
  permissions: DeviceListPermissions,
  body: DeviceListExportBody,
  options: { clock?: () => number } = {},
): Promise<DeviceListExportResult> {
  const columns = exportableColumns(body.columns);
  const clock = options.clock ?? Date.now;
  const deadline = clock() + DEVICE_LIST_EXPORT_DEADLINE_MS;
  let compiled = withoutProjectionValues(compileDeviceListQuery(auth, permissions, body.query));
  if (body.rowIds) compiled = narrowBranches(compiled, rowIdConditions(body.rowIds));

  await assertCompiledGroupsReadable(compiled, auth, permissions, deadline, clock);

  const fields: DeviceListField[] = columns.includes('warranty') ? ['warranty'] : [];
  const rows = await readDeviceListRows(compiled, { fields }, { limit: DEVICE_LIST_EXPORT_MAX_ROWS + 1, offset: 0 }, deadline, clock, DEVICE_LIST_EXPORT_STATEMENT_MS);
  if (rows.length > DEVICE_LIST_EXPORT_MAX_ROWS) return { kind: 'tooLarge', maxRows: DEVICE_LIST_EXPORT_MAX_ROWS };

  const ctx: ExportCellContext = {};
  if (columns.includes('attention')) {
    // The list's own counts (GET /devices/attention-counts), for every agent row of the file in one bounded read.
    const agentIds = rows.filter(isAgent).map((row) => row.id);
    if (agentIds.length > 0) {
      ctx.attention = await boundedRead(
        deadline,
        clock,
        (tx) => readDeviceAttentionCounts(tx, auth, permissions, agentIds),
        DEVICE_LIST_EXPORT_STATEMENT_MS,
      );
    }
  }
  return { kind: 'csv', csv: devicesToCsv(columns, rows, ctx), rowCount: rows.length };
}
