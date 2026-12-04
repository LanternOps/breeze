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
