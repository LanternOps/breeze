/**
 * #12956 W03b (B12): the observation's judgment over the statement's answer,
 * in its order. The statement itself (matching, process rows, the clock and
 * the frame) is proven on a live database in
 * __tests__/integration/wispServiceObservation.integration.test.ts.
 */
import { describe, expect, it } from 'vitest';
import { judgeWispObservation, WISP_OBSERVATION_MAX_AGE_SECONDS, WISP_OBSERVATION_MAX_FUTURE_SECONDS } from './serviceObservation';

const AT = '2026-12-02 10:00:00.123456';
const row = (over: Partial<Parameters<typeof judgeWispObservation>[0] & object> = {}) => ({
  steady: true,
  first_status: 'stopped',
  first_at: AT,
  first_flag: false,
  first_age: 30,
  first_window: 'ok' as 'ok' | 'stale' | 'future' | null,
  second_status: null,
  second_at: null,
  second_flag: null,
  ...over,
});

describe('judgeWispObservation', () => {
  it('a stopped, unflagged, fresh newest reading → admitted with its age and time', () => {
    expect(judgeWispObservation(row())).toEqual({ ok: true, checkedAt: AT, status: 'stopped', ageSeconds: 30 });
  });

  it('no row, or the zone changed across the span → none', () => {
    expect(judgeWispObservation(undefined)).toEqual({ ok: false, reason: 'observation:none' });
    expect(judgeWispObservation(row({ first_status: null, first_at: null }))).toEqual({ ok: false, reason: 'observation:none' });
    expect(judgeWispObservation(row({ steady: false }))).toEqual({ ok: false, reason: 'observation:none' });
  });

  it('the window is the statement\'s judgment on the exact interval; the whole-second age is only displayed', () => {
    expect(WISP_OBSERVATION_MAX_AGE_SECONDS).toBe(600);
    expect(WISP_OBSERVATION_MAX_FUTURE_SECONDS).toBe(60);
    // A reading 600.9 s old displays as 600 but the exact interval is stale.
    expect(judgeWispObservation(row({ first_age: 600, first_window: 'stale' }))).toEqual({ ok: false, reason: 'observation:stale' });
    expect(judgeWispObservation(row({ first_age: -61, first_window: 'future' }))).toEqual({ ok: false, reason: 'observation:future' });
    // bigint arrives as text from the driver
    expect(judgeWispObservation(row({ first_age: '600', first_window: 'ok' }))).toMatchObject({ ok: true, ageSeconds: 600 });
    // No judgment from the statement: nothing is admitted.
    expect(judgeWispObservation(row({ first_window: null }))).toEqual({ ok: false, reason: 'observation:none' });
  });

  it('newest not stopped → not_stopped; newest flagged → auto_restart', () => {
    expect(judgeWispObservation(row({ first_status: 'running' }))).toEqual({ ok: false, reason: 'observation:not_stopped' });
    expect(judgeWispObservation(row({ first_flag: true }))).toEqual({ ok: false, reason: 'observation:auto_restart' });
  });

  it('a tie on the newest time: differing statuses, or either flagged → tie; same status unflagged → admitted', () => {
    expect(judgeWispObservation(row({ second_at: AT, second_status: 'running', second_flag: false }))).toEqual({ ok: false, reason: 'observation:tie' });
    expect(judgeWispObservation(row({ second_at: AT, second_status: 'stopped', second_flag: true }))).toEqual({ ok: false, reason: 'observation:tie' });
    expect(judgeWispObservation(row({ first_flag: true, second_at: AT, second_status: 'stopped', second_flag: false }))).toEqual({ ok: false, reason: 'observation:tie' });
    expect(judgeWispObservation(row({ second_at: AT, second_status: 'stopped', second_flag: false })).ok).toBe(true);
  });

  it('an older second reading is not a tie, whatever it says', () => {
    expect(judgeWispObservation(row({ second_at: '2026-12-02 09:59:59', second_status: 'running', second_flag: true })).ok).toBe(true);
  });
});
