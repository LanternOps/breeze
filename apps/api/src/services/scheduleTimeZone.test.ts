import { describe, expect, it } from 'vitest';
import {
  ScheduleTimeZoneError, refusesScheduleTimeZone, scheduleTimeZoneErrorBody, triggerTimeZoneIsUnknown, withTrimmedTimeZone,
} from './scheduleTimeZone';

const KEYS = ['cron', 'timezone', 'days'] as const;

describe('refusesScheduleTimeZone', () => {
  it.each(['UTC', 'utc', 'America/Denver', 'US/Mountain', 'Asia/Calcutta', 'Etc/GMT+7', undefined, null])('accepts %j', (timezone) => {
    expect(refusesScheduleTimeZone(KEYS, { cron: '0 2 * * *', timezone })).toBe(false);
  });

  it.each(['Not/A_Zone', '', ' UTC', 7])('refuses %j', (timezone) => {
    expect(refusesScheduleTimeZone(KEYS, { cron: '0 2 * * *', timezone })).toBe(true);
  });

  it('accepts the stored schedule sent back, comparing only the fields that decide when it runs', () => {
    const stored = { cron: '0 2 * * *', timezone: 'Not/A_Zone', days: [1, 2], lastRunAt: 'then' };
    expect(refusesScheduleTimeZone(KEYS, { cron: '0 2 * * *', timezone: 'Not/A_Zone', days: [1, 2], name: 'x' }, stored)).toBe(false);
    expect(refusesScheduleTimeZone(KEYS, { cron: '0 2 * * *', timezone: 'Not/A_Zone', days: [1] }, stored)).toBe(true);
    expect(refusesScheduleTimeZone(KEYS, { cron: '0 3 * * *', timezone: 'Not/A_Zone', days: [1, 2] }, stored)).toBe(true);
    expect(refusesScheduleTimeZone(KEYS, { cron: '0 2 * * *', timezone: 'Other/Zone', days: [1, 2] }, stored)).toBe(true);
    // Absent and null are the same.
    expect(refusesScheduleTimeZone(KEYS, { cron: '0 2 * * *', timezone: 'Not/A_Zone', days: null }, { ...stored, days: undefined })).toBe(false);
  });

  it('spaces around the zone do not make a schedule another one', () => {
    const stored = { cron: '0 2 * * *', timezone: ' Not/A_Zone ' };
    expect(refusesScheduleTimeZone(KEYS, { cron: '0 2 * * *', timezone: 'Not/A_Zone' }, stored)).toBe(false);
    expect(refusesScheduleTimeZone(KEYS, { cron: '0 3 * * *', timezone: 'Not/A_Zone' }, stored)).toBe(true);
  });

  it('a save that turns the row on is refused for a zone it already had', () => {
    const stored = { cron: '0 2 * * *', timezone: 'Not/A_Zone' };
    expect(refusesScheduleTimeZone(KEYS, stored, stored, true)).toBe(true);
    expect(refusesScheduleTimeZone(KEYS, { ...stored, timezone: 'UTC' }, stored, true)).toBe(false);
    expect(refusesScheduleTimeZone(KEYS, undefined, undefined, true)).toBe(false);
  });

  it.each([undefined, null, 'text', []])('nothing is stored: %j', (stored) => {
    expect(refusesScheduleTimeZone(KEYS, { timezone: 'Not/A_Zone' }, stored)).toBe(true);
  });

  it('a save without a schedule is not refused', () => {
    expect(refusesScheduleTimeZone(KEYS, undefined)).toBe(false);
    expect(refusesScheduleTimeZone(KEYS, null)).toBe(false);
  });
});

describe('withTrimmedTimeZone', () => {
  it('removes the spaces around the zone and leaves the rest as it is', () => {
    expect(withTrimmedTimeZone({ cron: ' 0 2 * * * ', timezone: '  UTC ' })).toEqual({ cron: ' 0 2 * * * ', timezone: 'UTC' });
    expect(withTrimmedTimeZone({ timezone: '  ' })).toEqual({ timezone: '' });
  });

  it.each([undefined, null, 'text', [], {}, { timezone: 7 }, { timezone: null }, { timezone: 'UTC' }])('returns %j as it is', (schedule) => {
    expect(withTrimmedTimeZone(schedule)).toBe(schedule);
  });
});

describe('triggerTimeZoneIsUnknown', () => {
  it('is about a schedule trigger only, and reads its zone as the scan does', () => {
    const schedule = { type: 'schedule', cronExpression: '0 2 * * *' };
    expect(triggerTimeZoneIsUnknown({ ...schedule, timezone: 'Not/A_Zone' })).toBe(true);
    // The scan does not trim it.
    expect(triggerTimeZoneIsUnknown({ ...schedule, timezone: ' UTC' })).toBe(true);
    expect(triggerTimeZoneIsUnknown({ ...schedule, timezone: 'US/Mountain' })).toBe(false);
    // Absent or not a text: UTC.
    expect(triggerTimeZoneIsUnknown(schedule)).toBe(false);
    expect(triggerTimeZoneIsUnknown({ ...schedule, timezone: 5 })).toBe(false);
    expect(triggerTimeZoneIsUnknown({ type: 'event', timezone: 'Not/A_Zone' })).toBe(false);
    expect(triggerTimeZoneIsUnknown(null)).toBe(false);
  });
});

it('the refusal names the field', () => {
  expect(new ScheduleTimeZoneError(['schedule', 'timezone']).message).toBe('schedule.timezone: Invalid IANA timezone');
  expect(scheduleTimeZoneErrorBody('Invalid schedule', ['schedule', 'timezone'])).toEqual({
    error: 'Invalid schedule',
    details: { formErrors: [], fieldErrors: { 'schedule.timezone': ['Invalid IANA timezone'] } },
    issues: [{ code: 'custom', path: ['schedule', 'timezone'], message: 'Invalid IANA timezone' }],
  });
});
