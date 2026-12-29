/**
 * `metrics` for `export_dataset`, set-based (Wisp analysis sessions W05
 * carry-over). Replaces the per-device adapter that verified each device and
 * paged each one's samples separately (about 4 queries per device per day of
 * minute samples).
 *
 * One `exportDeviceSet` call, then one keyset page per call over the raw
 * samples in primary-key order, `(device_id, timestamp)` ascending:
 * the key is unique (it is the primary key) and the device set binds as one
 * `uuid[]` parameter, so the page query is a range scan of that index.
 *
 * The filter contract is unchanged: `filters.hoursBack`, 1 to 168, default 24.
 * Rows now come device by device, oldest sample first. The columns are the
 * same, all numeric.
 */
import {
  emptyExportPager,
  exportDeviceSet,
  keysetPager,
  runExportQuery,
} from '../aiToolsExportShared';
import { exportSamplesPage } from '../metricsStore';
import type { DatasetAdapter, DatasetRequest } from '../aiToolsExportDatasets';
import { withRequestedDevicesAsFrame } from './legacyFrame';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

async function createMetricsPager(req: DatasetRequest) {
  const hoursBack = Math.min(Math.max(1, Number(req.filters.hoursBack) || 24), 168);
  const now = Date.now();
  // The upper bound is a day ahead: samples stored while the export runs are included.
  const range = { from: new Date(now - hoursBack * HOUR_MS), to: new Date(now + DAY_MS) };
  const scope = await exportDeviceSet(withRequestedDevicesAsFrame(req));
  if (scope.deviceIds.length === 0) return emptyExportPager;

  return keysetPager({
    pageSize: req.pageSize,
    shape: ['uuid', 'timestamp'],
    fetch: (after, limit) => runExportQuery(
      exportSamplesPage({ orgIds: [req.orgId], deviceIds: scope.deviceIds }, range, { after, limit }),
    ),
    keyOf: (row) => [row.deviceId, row.timestampText],
    toRows: (rows) => rows.map((row) => ({
      deviceId: row.deviceId,
      hostname: scope.hostnames.get(row.deviceId) ?? null,
      timestamp: row.timestamp.toISOString(),
      cpuPercent: row.cpuPercent,
      ramPercent: row.ramPercent,
      ramUsedMb: row.ramUsedMb,
      diskPercent: row.diskPercent,
      diskUsedGb: row.diskUsedGb,
    })),
  });
}

export const metricsAdapter: DatasetAdapter = {
  tier: 1,
  deviceScoped: false,
  createPager: createMetricsPager,
};
