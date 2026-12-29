/**
 * Storage card fixtures (disk space over time, #13090). Every object is typed
 * against contract C3 (`@breeze/shared`), so a change to the response shape
 * breaks compilation here before it reaches a test. "Today" is 2026-12-03.
 */
import type {
  DeviceVolumeHistory,
  DeviceVolumeHistoryResponse,
  VolumeForecast,
  VolumeUsagePoint,
} from '@breeze/shared';

export const GiB = 2 ** 30;
export const FIXTURE_TODAY = '2026-12-03';

function recorded(day: string, totalGiB: number, freeGiB: number): VolumeUsagePoint {
  return {
    day,
    totalBytes: totalGiB * GiB,
    usedBytes: (totalGiB - freeGiB) * GiB,
    freeBytes: freeGiB * GiB,
    estimated: false,
  };
}

function estimated(day: string, freeGiB: number): VolumeUsagePoint {
  return { day, totalBytes: null, usedBytes: null, freeBytes: freeGiB * GiB, estimated: true };
}

const NO_FORECAST_NUMBERS: Omit<VolumeForecast, 'state'> = {
  paceBytesPerDay: null,
  projectedFullOn: null,
  earliestFullOn: null,
  latestFullOn: null,
  basisDays: 0,
  usesEstimatedHistory: false,
  needBytes1y: null,
  needBytes3y: null,
  daysUntilTrend: null,
};

const SYSTEM_DRIVE: DeviceVolumeHistory = {
  volumeId: 'vol-system',
  volumeKey: 'C:\\',
  mountPoint: 'C:\\',
  fsType: 'NTFS',
  isSystemVolume: true,
  current: { totalBytes: 238 * GiB, usedBytes: 187 * GiB, freeBytes: 51 * GiB },
  firstRecordedOn: '2026-11-20',
  lastRecordedOn: '2026-11-22',
  series: [
    estimated('2026-11-17', 60),
    estimated('2026-11-18', 59),
    estimated('2026-11-19', 58),
    recorded('2026-11-20', 238, 53),
    recorded('2026-11-21', 238, 52),
    recorded('2026-11-22', 238, 51),
  ],
  forecast: {
    state: 'growing',
    paceBytesPerDay: 0.14 * GiB,
    projectedFullOn: '2027-12-02',
    earliestFullOn: '2027-09-20',
    latestFullOn: '2028-04-10',
    basisDays: 90,
    usesEstimatedHistory: true,
    needBytes1y: 237 * GiB,
    needBytes3y: 338 * GiB,
    daysUntilTrend: null,
  },
  sharesCapacityWith: null,
};

const DATA_DRIVE: DeviceVolumeHistory = {
  volumeId: 'vol-data',
  volumeKey: 'D:\\',
  mountPoint: 'D:\\',
  fsType: 'NTFS',
  isSystemVolume: false,
  current: { totalBytes: 1843 * GiB, usedBytes: 410 * GiB, freeBytes: 1433 * GiB },
  firstRecordedOn: '2026-12-03',
  lastRecordedOn: '2026-12-03',
  series: [recorded('2026-12-03', 1843, 1433)],
  forecast: { state: 'insufficient_history', ...NO_FORECAST_NUMBERS, daysUntilTrend: 19 },
  sharesCapacityWith: null,
};

/** Mirrors the spec's §10.1 sketch: a growing system drive and a new data drive. */
export const WINDOWS_FIXTURE: DeviceVolumeHistoryResponse = {
  data: [SYSTEM_DRIVE, DATA_DRIVE],
  startDate: '2026-09-04',
  endDate: FIXTURE_TODAY,
};

const MAC_DATA: DeviceVolumeHistory = {
  volumeId: 'vol-mac-data',
  volumeKey: '/System/Volumes/Data',
  mountPoint: '/System/Volumes/Data',
  fsType: 'apfs',
  isSystemVolume: true,
  current: { totalBytes: 460 * GiB, usedBytes: 250 * GiB, freeBytes: 210 * GiB },
  firstRecordedOn: '2026-11-01',
  lastRecordedOn: '2026-12-02',
  series: [recorded('2026-11-01', 460, 200), recorded('2026-12-02', 460, 210)],
  forecast: {
    state: 'stable',
    paceBytesPerDay: -0.5 * GiB,
    projectedFullOn: null,
    earliestFullOn: null,
    latestFullOn: null,
    basisDays: 31,
    usesEstimatedHistory: false,
    needBytes1y: 250 * GiB,
    needBytes3y: 250 * GiB,
    daysUntilTrend: null,
  },
  sharesCapacityWith: null,
};

const MAC_ROOT: DeviceVolumeHistory = {
  volumeId: 'vol-mac-root',
  volumeKey: '/',
  mountPoint: '/',
  fsType: 'apfs',
  isSystemVolume: false,
  current: { totalBytes: 460 * GiB, usedBytes: 12 * GiB, freeBytes: 210 * GiB },
  firstRecordedOn: '2026-11-01',
  lastRecordedOn: '2026-12-02',
  series: [recorded('2026-11-01', 460, 200), recorded('2026-12-02', 460, 210)],
  forecast: null,
  sharesCapacityWith: 'vol-mac-data',
};

/** Two APFS volumes in one container: Data carries the forecast, `/` points at it. */
export const MAC_FIXTURE: DeviceVolumeHistoryResponse = {
  data: [MAC_DATA, MAC_ROOT],
  startDate: '2026-09-04',
  endDate: FIXTURE_TODAY,
};

export const EMPTY_FIXTURE: DeviceVolumeHistoryResponse = {
  data: [],
  startDate: '2026-09-04',
  endDate: FIXTURE_TODAY,
};

/** A copy of `volume` whose forecast is patched (a `null` forecast starts from a blank one). */
export function withForecast(volume: DeviceVolumeHistory, patch: Partial<VolumeForecast>): DeviceVolumeHistory {
  const base: VolumeForecast = volume.forecast ?? { state: 'stable', ...NO_FORECAST_NUMBERS };
  return { ...volume, forecast: { ...base, ...patch } };
}
