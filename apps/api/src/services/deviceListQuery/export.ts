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
 * The header row is the column ids in request order; values are raw (ISO 8601
 * timestamps as the summary holds them, plain numbers, an empty cell for null).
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
  deviceListQuerySchema,
  type DeviceListColumnId,
  type DeviceRowClass,
  type DeviceSummary,
} from '@breeze/shared';
import { devices, discoveredAssets, manualAssets } from '../../db/schema';
import { invalidListQuery } from './errors';
import type { DeviceListField } from './rows';
import {
  assertCompiledGroupsReadable,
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
 * Columns the server cannot write: their values are not in the list row.
 * `attention` counts come from a separate endpoint per page; `diskUsage`
 * depends on the browser's volume-scope setting (see `DEVICE_LIST_SORT`).
 */
const NOT_EXPORTABLE = {
  attention: 'The attention counts are not part of the list row',
  diskUsage: "Disk usage depends on the browser's volume-scope setting",
} as const satisfies Partial<Record<DeviceListColumnId, string>>;

export type ExportableColumn = Exclude<DeviceListColumnId, keyof typeof NOT_EXPORTABLE>;

type Cell = string | number | boolean | null;

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/** The connected VPNs' provider ids, distinct and sorted; empty when none. */
function activeVpnProviders(value: unknown): string | null {
  if (!Array.isArray(value)) return null;
  const providers = new Set<string>();
  for (const entry of value) {
    const vpn = record(entry);
    if (vpn?.active === true && typeof vpn.provider === 'string') providers.add(vpn.provider);
  }
  return [...providers].sort().join(', ');
}

/** The value of each column for one row. A new column id fails typecheck until it is mapped here or refused above. */
const COLUMN_VALUE: Record<ExportableColumn, (row: DeviceSummary) => Cell> = {
  hostname: (row) => row.displayName || row.hostname,
  class: (row) => row.class,
  type: (row) => (row.class === 'agent' ? null : row.assetType ?? null),
  organization: (row) => row.orgName,
  site: (row) => row.siteName,
  os: (row) => row.os,
  osVersion: (row) => row.osVersion,
  osBuild: (row) => row.osBuild,
  architecture: (row) => row.architecture,
  role: (row) => row.deviceRole,
  isHeadless: (row) => row.isHeadless,
  status: (row) => row.status,
  pendingReboot: (row) => row.pendingReboot,
  cpu: (row) => row.cpuPercent,
  ram: (row) => row.ramPercent,
  power: (row) => {
    const battery = record(row.batteryStatus);
    return battery?.present === true && typeof battery.percent === 'number' ? battery.percent : null;
  },
  cpuModel: (row) => row.cpuModel,
  cores: (row) => row.cpuCores,
  ramTotal: (row) => row.ramTotalMb,
  diskTotal: (row) => row.diskTotalGb,
  lastSeen: (row) => row.lastSeenAt,
  agentVersion: (row) => row.agentVersion,
  watchdogVersion: (row) => row.watchdogVersion,
  helperVersion: (row) => row.helperVersion,
  serverUrl: (row) => row.agentServerUrl,
  wanIp: (row) => row.wanIp,
  lanIp: (row) => row.lanIp,
  tags: (row) => row.tags.join(', '),
  lastUser: (row) => row.lastUser,
  uptime: (row) => row.uptimeSeconds,
  enrolled: (row) => row.enrolledAt,
  desktopAccess: (row) => {
    const mode = record(row.desktopAccess)?.mode;
    return typeof mode === 'string' ? mode : null;
  },
  reliability: (row) => row.reliabilityScore,
  hardwareHealth: (row) => row.hardwareHealth,
  vpn: (row) => activeVpnProviders(row.activeVpns),
  serial: (row) => row.serialNumber,
  productSku: (row) => row.productSku,
  hardwareModel: (row) => row.hardwareModel ?? row.model ?? null,
  warranty: (row) => row.warrantyEndDate ?? null,
  assetTag: (row) => row.assetTag ?? null,
  location: (row) => row.location ?? null,
  source: (row) => row.source ?? null,
};

function isExportable(column: DeviceListColumnId): column is ExportableColumn {
  return !Object.prototype.hasOwnProperty.call(NOT_EXPORTABLE, column);
}

/** The requested columns, or the 400 for the first one the server cannot write. */
export function exportableColumns(columns: readonly DeviceListColumnId[]): ExportableColumn[] {
  return columns.map((column, index) => {
    if (!isExportable(column)) {
      throw invalidListQuery(`Column ${column} cannot be exported: ${NOT_EXPORTABLE[column]}`, ['columns', index]);
    }
    return column;
  });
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

/** The CSV text: the header of column ids, then one line per row. */
export function devicesToCsv(columns: readonly ExportableColumn[], rows: readonly DeviceSummary[]): string {
  return [csvRow(columns), ...rows.map((row) => csvRow(columns.map((column) => COLUMN_VALUE[column](row))))].join('\n');
}

export type DeviceListExportResult =
  | { kind: 'csv'; csv: string; rowCount: number }
  | { kind: 'tooLarge'; maxRows: number };

export async function runDeviceListExport(
  auth: DeviceListAuth,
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
  return { kind: 'csv', csv: devicesToCsv(columns, rows), rowCount: rows.length };
}
