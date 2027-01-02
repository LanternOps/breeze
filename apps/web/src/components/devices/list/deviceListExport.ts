/**
 * CSV export of the device list (contract C7, `POST /devices/query/export`).
 * Every file — this page, the ticked rows, everything matching — comes from
 * the server export, so all three have today's Devices export format (owner
 * ruling 2026-12-13): the Device column first, then the visible columns the
 * server can write, in the list's order.
 */
import { DEVICE_LIST_COLUMN_IDS, type DeviceListQuery } from '@breeze/shared';
import { downloadBlob } from '../../../lib/downloadBlob';
import { fileDay, orgFilename } from '../../../lib/downloadFilename';
import { i18n } from '../../../lib/i18n';
import { fetchWithAuth } from '../../../stores/auth';
import { useOrgStore } from '../../../stores/orgStore';

/** The most rows one export holds; the server refuses more. */
export const DEVICE_LIST_EXPORT_MAX_ROWS = 10_000;

/** Columns the server does not write: Disk usage depends on this browser's volume-scope setting. */
const NOT_EXPORTED: ReadonlyMap<string, () => string> = new Map([['diskUsage', () => i18n.t('devices:deviceList.diskUsage')]]);
const COLUMN_IDS: ReadonlySet<string> = new Set(DEVICE_LIST_COLUMN_IDS);

/** The visible columns the export writes, in order (custom-field columns included; the server reads their values). */
export function exportColumns(visible: readonly string[]): string[] {
  return visible.filter((id) => (COLUMN_IDS.has(id) && !NOT_EXPORTED.has(id)) || id.startsWith('custom.'));
}

/** One of the page's own columns, written from a projection value (#14311). */
export interface ExportProjectionColumn {
  header: string;
  projection: string;
  field: string;
}

/** The part of a list column the export plan reads. */
type PlannedColumn = { id: string; label: string; exportProjection?: { projection: string; field: string } };

/**
 * What the file holds for the columns the user sees: the standard device
 * columns, then the page's own columns that name a projection value, each under
 * the header the page shows. A page column with neither is `omitted` (by label),
 * so the export can say so instead of dropping it silently. So is a standard
 * column the server does not write. So is one above the
 * most page columns the server takes, and one whose projection the query, given
 * by `limits.projections`, does not read: the server would refuse the file.
 */
export function exportPlan(
  visible: readonly string[],
  pageColumns: readonly PlannedColumn[] | undefined,
  limits: { projectionColumns?: number; projections?: ReadonlySet<string> } = {},
): { columns: string[]; projectionColumns: ExportProjectionColumn[]; omitted: string[] } {
  const own = new Map((pageColumns ?? []).filter((col) => !COLUMN_IDS.has(col.id)).map((col) => [col.id, col]));
  const projectionColumns: ExportProjectionColumn[] = [];
  const omitted: string[] = [];
  for (const id of visible) {
    const notExported = NOT_EXPORTED.get(id);
    if (notExported) omitted.push(notExported());
    const col = own.get(id);
    if (!col) continue;
    const read = col.exportProjection && (limits.projections?.has(col.exportProjection.projection) ?? true);
    if (col.exportProjection && read && projectionColumns.length < (limits.projectionColumns ?? Infinity)) projectionColumns.push({ header: col.label, ...col.exportProjection });
    else omitted.push(col.label);
  }
  return { columns: exportColumns(visible), projectionColumns, omitted };
}

/** The server names the file after its own day, in UTC, and no organization. */
function filenameFor({ scope }: DeviceListQuery): string {
  const orgId = scope.orgIds?.length === 1 ? scope.orgIds[0] : undefined;
  const org = useOrgStore.getState().organizations.find((candidate) => candidate.id === orgId);
  return orgFilename(org?.name, `devices-${fileDay()}.csv`);
}

/**
 * Downloads the export. Throws an Error with the server's message (or a
 * generic one) when the export is refused or fails.
 */
export async function downloadDeviceListCsv(request: {
  query: DeviceListQuery;
  columns: string[];
  projectionColumns?: ExportProjectionColumn[];
  rowIds?: string[];
}): Promise<void> {
  const body: Record<string, unknown> = { query: request.query, columns: request.columns };
  if (request.projectionColumns?.length) body.projectionColumns = request.projectionColumns;
  if (request.rowIds) body.rowIds = request.rowIds;
  // Named for the moment of the click.
  const filename = filenameFor(request.query);
  let res: Response;
  try {
    res = await fetchWithAuth('/devices/query/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      skipOrgIdInjection: true, // the org scope is in the query
    });
  } catch (err) {
    throw new Error(i18n.t('devices:deviceListV2.export.failed'), { cause: err });
  }
  if (!res.ok) {
    let message = i18n.t('devices:deviceListV2.export.failed');
    try {
      const parsed = (await res.json()) as { error?: unknown };
      if (typeof parsed.error === 'string' && parsed.error) message = parsed.error;
    } catch {
      // Not JSON: keep the generic message.
    }
    throw new Error(message);
  }
  await downloadBlob(await res.blob(), filename);
}
