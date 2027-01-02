import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('./sentry', () => ({ captureMessage: vi.fn() }));
import { captureMessage } from './sentry';
import {
  reportUnevaluableSchedule,
  resetUnevaluableScheduleReportsForTest,
  scheduleIsEvaluable,
} from './unevaluableScheduleReport';

const row = { kind: 'automation', id: 'row-1' } as const;

describe('scheduleIsEvaluable', () => {
  let error: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.useFakeTimers({ now: new Date('2027-03-01T23:58:00Z') });
    resetUnevaluableScheduleReportsForTest();
    vi.mocked(captureMessage).mockReset();
    error = vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.useRealTimers();
    error.mockRestore();
  });

  it('says nothing about a schedule that can be evaluated', () => {
    expect(scheduleIsEvaluable(row, '0 2 * * *', 'US/Mountain')).toBe(true);
    expect(error).not.toHaveBeenCalled();
  });

  it('names a row once a day, whatever changes in its schedule, and again the next day', () => {
    expect(scheduleIsEvaluable(row, '0 2 * * *', 'Not/A_Zone')).toBe(false);
    expect(scheduleIsEvaluable(row, 'stored text', 'UTC')).toBe(false);
    vi.setSystemTime(new Date('2027-03-01T23:59:00Z'));
    expect(scheduleIsEvaluable(row, '0 2 * * *', 'Other/Zone')).toBe(false);
    expect(error.mock.calls).toEqual([[
      '[Schedules] automation row-1: the stored schedule cannot be evaluated (unknown_time_zone); it does not run until it is corrected',
    ]]);

    vi.setSystemTime(new Date('2027-03-02T00:00:30Z'));
    scheduleIsEvaluable(row, 'stored text', 'UTC');
    expect(error).toHaveBeenCalledTimes(2);
    expect(error.mock.calls[1]![0]).toContain('(invalid_cron)');
  });

  it('tells rows and kinds apart, and answers whether it named the row', () => {
    expect(reportUnevaluableSchedule(row, 'malformed_trigger')).toBe(true);
    expect(reportUnevaluableSchedule({ ...row, id: 'row-2' }, 'malformed_trigger')).toBe(true);
    expect(reportUnevaluableSchedule({ ...row, kind: 'flow' }, 'malformed_trigger')).toBe(true);
    expect(reportUnevaluableSchedule(row, 'malformed_trigger')).toBe(false);
    expect(error).toHaveBeenCalledTimes(3);
  });

  it('sends one message per row and day, with its kind, id and fault only', () => {
    scheduleIsEvaluable(row, '0 2 * * *', 'Not/A_Zone');
    scheduleIsEvaluable(row, '0 2 * * *', 'Not/A_Zone');
    reportUnevaluableSchedule({ kind: 'report', id: 'row-2' }, 'malformed_schedule');
    const sent = (kind: string, id: string, fault: string) => ['A stored schedule cannot be evaluated', {
      eventCode: 'schedule_not_evaluable',
      level: 'warning',
      tags: { schedule_kind: kind, schedule_row_id: id, schedule_fault: fault },
      fingerprint: ['schedule_not_evaluable', kind, fault],
    }];
    expect(vi.mocked(captureMessage).mock.calls).toEqual([
      sent('automation', 'row-1', 'unknown_time_zone'), sent('report', 'row-2', 'malformed_schedule'),
    ]);

    vi.setSystemTime(new Date('2027-03-02T00:00:30Z'));
    scheduleIsEvaluable(row, '0 2 * * *', 'Not/A_Zone');
    expect(captureMessage).toHaveBeenCalledTimes(3);
  });

  it('a zone that comes from the partner\'s settings is named as that, and the schedule runs in UTC', () => {
    expect(reportUnevaluableSchedule({ kind: 'security_scan_policy', id: 'row-3' }, 'unknown_partner_time_zone')).toBe(true);
    expect(error.mock.calls).toEqual([[
      "[Schedules] security_scan_policy row-3: the time zone in the partner's settings is not known (unknown_partner_time_zone); the schedule runs in UTC",
    ]]);
  });

  it('names at most 1,000 rows a day and says when there are more', () => {
    for (let i = 0; i < 1_010; i += 1) reportUnevaluableSchedule({ ...row, id: `row-${i}` }, 'invalid_cron');
    expect(error).toHaveBeenCalledTimes(1_001);
    expect(error.mock.calls.at(-1)![0]).toContain('more than 1000');
    expect(captureMessage).toHaveBeenCalledTimes(50);
  });

  it('sends at most 50 Sentry events per kind and day, and keeps writing the log line', () => {
    for (let i = 0; i < 60; i += 1) expect(reportUnevaluableSchedule({ ...row, id: `row-${i}` }, 'invalid_cron')).toBe(true);
    expect(captureMessage).toHaveBeenCalledTimes(50);
    expect(error).toHaveBeenCalledTimes(60);

    reportUnevaluableSchedule({ kind: 'report', id: 'row-1' }, 'malformed_schedule');
    expect(captureMessage).toHaveBeenCalledTimes(51);

    vi.setSystemTime(new Date('2027-03-02T00:00:30Z'));
    reportUnevaluableSchedule({ ...row, id: 'row-59' }, 'invalid_cron');
    expect(captureMessage).toHaveBeenCalledTimes(52);
  });

  it('counts each kind on its own', () => {
    for (let i = 0; i < 1_010; i += 1) reportUnevaluableSchedule({ ...row, id: `row-${i}` }, 'invalid_cron');
    error.mockClear();
    expect(reportUnevaluableSchedule({ kind: 'report', id: 'row-1' }, 'malformed_schedule')).toBe(true);
    expect(reportUnevaluableSchedule({ ...row, id: 'row-2000' }, 'invalid_cron')).toBe(false);
    expect(error.mock.calls).toEqual([[expect.stringContaining('report row-1')]]);
  });
});
