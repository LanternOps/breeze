/**
 * Disk space over time W03a (#13090, contract C4): the nightly stored forecast.
 *
 * For each org, every eligible volume (spec 8.4) gets last night's forecast on
 * its `device_volumes` row, computed by the same functions as the device page
 * (`GET /devices/:id/disks/history`, `loadDeviceVolumeHistory`), and every
 * volume that stops qualifying has its stored forecast cleared.
 */
import type { VolumeForecast, VolumeForecastState } from '@breeze/shared';
import { pickForecastCarriers } from './volumeForecastInputs';

/** Spec 8.4: recorded on at least `ELIGIBILITY_MIN_DAYS` of the last `ELIGIBILITY_WINDOW_DAYS` completed UTC days. */
export const ELIGIBILITY_WINDOW_DAYS = 30;
export const ELIGIBILITY_MIN_DAYS = 14;
/** Devices per read and write chunk (plan decision 3). */
export const FORECAST_DEVICE_CHUNK = 50;

export interface CatalogVolume {
  id: string;
  deviceId: string;
  volumeKey: string;
  mountPoint: string;
  backingDevice: string | null;
  isOsVolume: boolean | null;
  /** YYYY-MM-DD */
  firstRecordedOn: string;
  /** History rows with `sample_day` in `[today − 30, today)`. */
  recordedDays30: number;
  /** `forecast_state IS NOT NULL` */
  hasStoredForecast: boolean;
}

export interface StoredForecastColumns {
  forecastState: VolumeForecastState | null;
  paceBytesPerDay: number | null;
  projectedFullOn: string | null;
  earliestFullOn: string | null;
  forecastBasisDays: number | null;
  forecastUsesEstimated: boolean | null;
  forecastComputedFor: string | null;
  forecastTotalBytes: number | null;
  forecastFreeBytes: number | null;
}

export const CLEARED_FORECAST: StoredForecastColumns = Object.freeze({
  forecastState: null,
  paceBytesPerDay: null,
  projectedFullOn: null,
  earliestFullOn: null,
  forecastBasisDays: null,
  forecastUsesEstimated: null,
  forecastComputedFor: null,
  forecastTotalBytes: null,
  forecastFreeBytes: null,
});

/**
 * Which of a device's volumes get a forecast tonight, and which lose the one
 * they hold. Carriers are picked over the device's whole catalog, exactly as
 * the device page picks them, then a carrier is kept only if it qualifies
 * (plan decision 4): a non-carrier is never stored. A parked or Quick Support
 * device (`managed: false`) keeps nothing (decision 5). `clear` lists only
 * volumes that hold a stored forecast, so a volume that never had one is not
 * written.
 */
export function selectForecastVolumes(
  device: { osType: unknown; managed: boolean },
  volumes: readonly CatalogVolume[],
): { compute: CatalogVolume[]; clear: string[] } {
  const carriers = pickForecastCarriers(volumes, device.osType);
  const compute: CatalogVolume[] = [];
  const clear: string[] = [];
  for (const v of volumes) {
    const eligible = device.managed
      && (carriers.get(v.id) ?? v.id) === v.id
      && v.recordedDays30 >= ELIGIBILITY_MIN_DAYS;
    if (eligible) compute.push(v);
    else if (v.hasStoredForecast) clear.push(v.id);
  }
  return { compute, clear };
}

/** A forecast and the current size it used, as the nine C4 columns. */
export function toStoredForecast(
  forecast: VolumeForecast,
  current: { totalBytes: number; freeBytes: number },
  today: string,
): StoredForecastColumns {
  return {
    forecastState: forecast.state,
    paceBytesPerDay: forecast.paceBytesPerDay,
    projectedFullOn: forecast.projectedFullOn,
    earliestFullOn: forecast.earliestFullOn,
    forecastBasisDays: forecast.basisDays,
    forecastUsesEstimated: forecast.usesEstimatedHistory,
    forecastComputedFor: today,
    forecastTotalBytes: current.totalBytes,
    forecastFreeBytes: current.freeBytes,
  };
}
