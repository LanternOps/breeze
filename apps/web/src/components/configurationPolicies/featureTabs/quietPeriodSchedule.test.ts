import { describe, expect, it } from 'vitest';
import { shortestRunDistance } from './quietPeriodSchedule';

const now = new Date('2026-12-23T10:02:30Z'); // a Wednesday
const schedule = (cron: string, timezone = 'UTC') => ({ kind: 'schedule', cron, timezone });

describe('shortestRunDistance', () => {
  it.each([
    ['*/5 * * * *', 5],
    ['0 * * * *', 60],
    ['0 9 * * *', 1440],
    ['0 9,10 * * 1', 60],
    ['*/5 9 * * *', 5],
  ])('%s: %i minutes', (cron, minutes) => {
    expect(shortestRunDistance([schedule(cron)], now)).toBe(minutes);
  });

  it('counts the runs of two schedules together, each in its own timezone', () => {
    expect(shortestRunDistance([schedule('0 9 * * *'), schedule('30 9 * * *')], now)).toBe(30);
    // 09:00 in New York is 14:00 UTC in winter.
    expect(shortestRunDistance([schedule('0 9 * * *', 'America/New_York'), schedule('10 14 * * *')], now)).toBe(10);
    // The same minute twice is one run.
    expect(shortestRunDistance([schedule('0 9 * * *'), schedule('0 9 * * *')], now)).toBe(1440);
  });

  it('knows nothing without a schedule that can be read', () => {
    expect(shortestRunDistance([], now)).toBeNull();
    expect(shortestRunDistance([schedule(''), schedule('nonsense'), { kind: 'event' }], now)).toBeNull();
    expect(shortestRunDistance([schedule('0 0 30 2 *')], now)).toBeNull();
  });
});
