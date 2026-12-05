/**
 * `disk_runway` monitor handler (disk space over time, #13090, contract C7).
 *
 * Server-evaluated from the forecast the nightly job stores on the device's own
 * `device_volumes` rows (C4); no agent round trip. One subject per volume with
 * a stored forecast, keyed by `volume_key` (unique per device), with the status
 * from `services/monitors/diskRunway/rule.ts`. A volume with no usable stored
 * forecast (cleared, or more than seven days old) reports no subject: the org
 * sweep retires its alert with `source_retired` before this runs.
 *
 * The day counted from is the UTC day the nightly scan ran for, which the org
 * sweep sets with {@link runWithDiskRunwayDay} (a retry after midnight passes
 * the earlier day). Only outside that pass (the monitor "test" route) is the
 * current UTC day used.
 *
 * Every value is checked once at the read; a value that is not what the column
 * promises throws, so the device fails loudly and nothing opens or closes for it.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { and, asc, eq, isNotNull } from 'drizzle-orm';
import { monitorConditionSchemas, type VolumeForecastState } from '@breeze/shared';
import { db } from '../../../db';
import { deviceVolumes } from '../../../db/schema';
import { diskRunwayStatus, fillsInPhrase, type DiskRunwayForecastRow } from '../../monitors/diskRunway/rule';
import type { ConditionHandler } from '../registry';
import type { SubjectEvidence, SubjectStatus } from '../types';

const evaluationDay = new AsyncLocalStorage<string>();

/** Run `fn` with `today` as the day every `disk_runway` evaluation inside it counts from. */
export function runWithDiskRunwayDay<T>(today: string, fn: () => Promise<T>): Promise<T> {
  return evaluationDay.run(today, fn);
}

function currentEvaluationDay(): string {
  return evaluationDay.getStore() ?? new Date().toISOString().slice(0, 10);
}

function str(value: unknown, what: string): string {
  if (typeof value === 'string') return value;
  throw new TypeError(`disk runway: ${what} is not a string`);
}

function strOrNull(value: unknown, what: string): string | null {
  return value === null ? null : str(value, what);
}

function boolOrNull(value: unknown, what: string): boolean | null {
  if (value === null || typeof value === 'boolean') return value;
  throw new TypeError(`disk runway: ${what} is not a boolean`);
}

function numOrNull(value: unknown, what: string): number | null {
  if (value === null || (typeof value === 'number' && Number.isFinite(value))) return value;
  throw new TypeError(`disk runway: ${what} is not a finite number`);
}

function describeSubject(mountPoint: string, status: SubjectStatus, daysUntilFull: number | null, withinDays: number, estimated: boolean): string {
  if (status === 'breaching') return `${mountPoint} is projected to fill ${fillsInPhrase(daysUntilFull!)}`;
  if (status === 'recovered') return `${mountPoint} is no longer projected to fill within ${withinDays} days`;
  if (daysUntilFull === null) return `${mountPoint} is growing but has no projected full date`;
  if (estimated) return `${mountPoint} is projected to fill ${fillsInPhrase(daysUntilFull)}, but the forecast rests on estimated history`;
  return `${mountPoint} is projected to fill ${fillsInPhrase(daysUntilFull)}, just outside the ${withinDays}-day alert window`;
}

export const diskRunwayHandler: ConditionHandler = {
  type: 'disk_runway',
  async evaluate(condition, deviceId) {
    const { type: _type, ...rest } = condition as Record<string, unknown>;
    const { withinDays } = monitorConditionSchemas.disk_runway.parse(rest);
    const today = currentEvaluationDay();

    const rows = await db
      .select({
        id: deviceVolumes.id,
        volumeKey: deviceVolumes.volumeKey,
        mountPoint: deviceVolumes.mountPoint,
        forecastState: deviceVolumes.forecastState,
        projectedFullOn: deviceVolumes.projectedFullOn,
        earliestFullOn: deviceVolumes.earliestFullOn,
        forecastUsesEstimated: deviceVolumes.forecastUsesEstimated,
        forecastComputedFor: deviceVolumes.forecastComputedFor,
        paceBytesPerDay: deviceVolumes.paceBytesPerDay,
      })
      .from(deviceVolumes)
      .where(and(eq(deviceVolumes.deviceId, deviceId), isNotNull(deviceVolumes.forecastState)))
      .orderBy(asc(deviceVolumes.volumeKey));

    const subjects: SubjectEvidence[] = [];
    for (const r of rows) {
      const forecast: DiskRunwayForecastRow = {
        forecastState: strOrNull(r.forecastState, 'forecast_state') as VolumeForecastState | null,
        projectedFullOn: strOrNull(r.projectedFullOn, 'projected_full_on'),
        forecastComputedFor: strOrNull(r.forecastComputedFor, 'forecast_computed_for'),
        forecastUsesEstimated: boolOrNull(r.forecastUsesEstimated, 'forecast_uses_estimated'),
      };
      const mountPoint = str(r.mountPoint, 'mount_point');
      const earliestFullOn = strOrNull(r.earliestFullOn, 'earliest_full_on');
      const paceBytesPerDay = numOrNull(r.paceBytesPerDay, 'pace_bytes_per_day');
      const verdict = diskRunwayStatus(forecast, withinDays, today);
      if (!verdict) continue;

      subjects.push({
        subjectKey: r.volumeKey,
        status: verdict.status,
        description: describeSubject(mountPoint, verdict.status, verdict.daysUntilFull, withinDays, forecast.forecastUsesEstimated !== false),
        actualValue: verdict.daysUntilFull ?? undefined,
        context: {
          source: 'disk_runway',
          subjectKey: r.volumeKey,
          volumeId: r.id,
          mountPoint,
          projectedFullOn: forecast.projectedFullOn,
          earliestFullOn,
          daysUntilFull: verdict.daysUntilFull,
          withinDays,
          paceBytesPerDay,
          forecastState: forecast.forecastState,
          computedFor: forecast.forecastComputedFor,
        },
      });
    }

    const count = (status: SubjectStatus) => subjects.filter((s) => s.status === status).length;
    return {
      passed: count('breaching') > 0,
      dataAvailable: subjects.length > 0,
      subjects,
      description: `${count('breaching')} breaching, ${count('recovered')} recovered, ${count('unknown')} unknown volumes`,
    };
  },
  validate(condition, path) {
    const { type: _type, ...rest } = (condition ?? {}) as Record<string, unknown>;
    const result = monitorConditionSchemas.disk_runway.safeParse(rest);
    return result.success ? [] : result.error.issues.map((i) => `${path}.${i.path.join('.')}: ${i.message}`);
  },
};
