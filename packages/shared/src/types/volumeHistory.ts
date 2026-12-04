/**
 * Disk space over time (#13090): per-volume history and forecast shapes
 * shared by the API (`GET /devices/:id/disks/history`, the nightly forecast
 * job) and the web Storage card. Contract C3 of the feature's plan index.
 */

export type VolumeForecastState = 'insufficient_history' | 'stale' | 'growing' | 'variable' | 'stable';

export interface VolumeForecast {
  state: VolumeForecastState;
  paceBytesPerDay: number | null;      // positive means filling; null when insufficient_history or stale
  projectedFullOn: string | null;      // YYYY-MM-DD, median pace
  earliestFullOn: string | null;       // fast pace (75th percentile of weekly change)
  latestFullOn: string | null;         // slow pace (25th percentile); null when it never fills
  basisDays: number;                   // days of history the pace rests on
  usesEstimatedHistory: boolean;
  needBytes1y: number | null;          // total - free + pace * 365
  needBytes3y: number | null;
  daysUntilTrend: number | null;       // set only for insufficient_history
}

export interface VolumeUsagePoint {
  day: string;                         // YYYY-MM-DD, UTC
  totalBytes: number | null;           // null on estimated points
  usedBytes: number | null;            // null on estimated points
  freeBytes: number;
  estimated: boolean;
}

export interface DeviceVolumeHistory {
  volumeId: string;
  volumeKey: string;
  mountPoint: string;
  fsType: string | null;
  isSystemVolume: boolean;
  current: { totalBytes: number; usedBytes: number; freeBytes: number } | null;
  firstRecordedOn: string;
  lastRecordedOn: string;
  series: VolumeUsagePoint[];
  forecast: VolumeForecast | null;     // null when another volume carries the forecast
  sharesCapacityWith: string | null;   // volumeId of that volume (one APFS container)
}

export interface DeviceVolumeHistoryResponse {
  data: DeviceVolumeHistory[];
  startDate: string;
  endDate: string;
}

/** The `withinDays` values `GET /analytics/storage-runway` accepts (C5): the one list the route, service and web share. */
export const STORAGE_RUNWAY_WINDOWS = ['30', '90', '180', 'all'] as const;
export type StorageRunwayWindowParam = (typeof STORAGE_RUNWAY_WINDOWS)[number];
/** The same windows as the service takes them: a day count, or `'all'`. */
export type StorageRunwayWindow = StorageRunwayWindowParam extends infer P
  ? P extends `${infer N extends number}` ? N : P
  : never;

/** `'90'` → `90`, `'all'` → `'all'`. */
export function storageRunwayWindowFromParam(param: StorageRunwayWindowParam): StorageRunwayWindow {
  return param === 'all' ? 'all' : (Number(param) as Exclude<StorageRunwayWindow, 'all'>);
}

/**
 * One volume on the cross-client storage runway (`GET /analytics/storage-runway`,
 * contract C5): a `growing` stored forecast, read as the nightly job left it.
 * `totalBytes` / `freeBytes` are the size that forecast used, so the row's
 * figures and its date agree.
 */
export interface StorageRunwayRow {
  volumeId: string;
  deviceId: string;
  deviceName: string;
  orgId: string;
  orgName: string;
  siteId: string | null;
  siteName: string | null;
  mountPoint: string;
  totalBytes: number;
  freeBytes: number;
  paceBytesPerDay: number;
  projectedFullOn: string;             // YYYY-MM-DD; may already be past
  earliestFullOn: string | null;       // YYYY-MM-DD
  usesEstimatedHistory: boolean;
  /** YYYY-MM-DD: the UTC day the forecast and its figures are from. Older than today when a night's run failed. */
  computedFor: string;
}

export interface StorageRunwayResponse {
  data: StorageRunwayRow[];
  pagination: { page: number; limit: number; total: number };
  gatheringCount: number;             // eligible-by-type volumes still in insufficient_history
}
