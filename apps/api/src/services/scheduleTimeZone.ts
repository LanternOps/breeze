/**
 * The save-time check of a schedule's time zone, shared by every write path
 * that stores one beside a cron, a time of day or a window. The zone must be
 * one `Intl` accepts (aliases included): the scan that reads the schedule back
 * cannot evaluate any other.
 */
import { isDeepStrictEqual } from 'node:util';
import { isValidIanaTimezone } from '@breeze/shared';
import { zodValidationErrorBody } from '../lib/zodIssues';

export const INVALID_TIME_ZONE_MESSAGE = 'Invalid IANA timezone';

type Fields = { [key: string]: unknown };

const isFields = (value: unknown): value is Fields => value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * A schedule with the spaces around its time zone removed. A path whose scan
 * ignores them checks and stores this form.
 */
export function withTrimmedTimeZone<T>(schedule: T): T {
  if (!isFields(schedule) || typeof schedule.timezone !== 'string') return schedule;
  const timezone = schedule.timezone.trim();
  return timezone === schedule.timezone ? schedule : { ...schedule, timezone };
}

/**
 * Whether a save must be refused for the time zone in `next`. A save without a
 * zone is not. `stored` is the schedule the row holds now (absent on a create):
 * when `keys`, the fields that decide when it runs, are sent back as stored, the
 * save does not touch the schedule and is not refused for a zone it already had.
 * `turnsOn`: the save switches the row on, so the zone it already had is checked.
 */
export function refusesScheduleTimeZone(keys: readonly string[], next: unknown, stored?: unknown, turnsOn = false): boolean {
  if (!isFields(next)) return false;
  const { timezone } = next;
  if (timezone === undefined || timezone === null || isValidIanaTimezone(timezone)) return false;
  if (turnsOn || !isFields(stored)) return true;
  const sent = withTrimmedTimeZone(next);
  const current = withTrimmedTimeZone(stored);
  return keys.some((key) => !isDeepStrictEqual(sent[key] ?? null, current[key] ?? null));
}

/**
 * Whether a stored automation trigger is a schedule in an unknown time zone,
 * read as the scan reads it (`normalizeAutomationTrigger`: UTC when the zone is
 * no text). For the paths that turn an automation on.
 */
export function triggerTimeZoneIsUnknown(trigger: unknown): boolean {
  return isFields(trigger) && trigger.type === 'schedule'
    && typeof trigger.timezone === 'string' && !isValidIanaTimezone(trigger.timezone);
}

/** A refused time zone, for a write path that reports refusals by throwing. The message names the field, not its value. */
export class ScheduleTimeZoneError extends Error {
  constructor(readonly path: readonly string[]) {
    super(`${path.join('.')}: ${INVALID_TIME_ZONE_MESSAGE}`);
    this.name = 'ScheduleTimeZoneError';
  }
}

/** The 400 body for a refused time zone, on its field. */
export function scheduleTimeZoneErrorBody(label: string, path: readonly string[]) {
  return zodValidationErrorBody(label, { issues: [{ code: 'custom', path, message: INVALID_TIME_ZONE_MESSAGE }] });
}
