import { describe, expect, it } from 'vitest';
import { gbToBytes } from './deviceVolumeHistory';
import { HISTORY_MAX_SPAN_DAYS, matchCurrentDisks, resolveHistoryWindow } from './deviceVolumeHistoryRead';

const T = '2026-12-03';

describe('resolveHistoryWindow', () => {
  it('defaults to 90 days ending today', () => {
    expect(resolveHistoryWindow({}, T)).toEqual({ startDay: '2026-09-05', endDay: '2026-12-03', all: false });
    expect(resolveHistoryWindow({ range: '90d' }, T)).toEqual({ startDay: '2026-09-05', endDay: '2026-12-03', all: false });
  });

  it('30d and 1y count today as the last day', () => {
    expect(resolveHistoryWindow({ range: '30d' }, T)).toEqual({ startDay: '2026-11-04', endDay: T, all: false });
    expect(resolveHistoryWindow({ range: '1y' }, T)).toEqual({ startDay: '2025-12-04', endDay: T, all: false });
  });

  it('all reaches back the retention ceiling and is flagged', () => {
    expect(HISTORY_MAX_SPAN_DAYS).toBe(3650);
    expect(resolveHistoryWindow({ range: 'all' }, T)).toEqual({ startDay: '2016-12-06', endDay: T, all: true });
  });

  it('an explicit date pair is used as given', () => {
    expect(resolveHistoryWindow({ startDate: '2026-11-01', endDate: '2026-11-30' }, T))
      .toEqual({ startDay: '2026-11-01', endDay: '2026-11-30', all: false });
  });
});

describe('matchCurrentDisks (C3)', () => {
  it('matches by normalized key, first row wins, and leaves unmatched volumes out', () => {
    const catalog = [{ id: 'v-c', volumeKey: 'C:\\' }, { id: 'v-d', volumeKey: 'D:\\' }];
    const m = matchCurrentDisks('windows', catalog, [
      { mountPoint: 'c:/', totalGb: 238, freeGb: 100 },     // normalizes onto C:\
      { mountPoint: 'C:\\', totalGb: 999, freeGb: 1 },      // same volume again: the first row wins
      { mountPoint: 'E:\\', totalGb: 10, freeGb: 5 },       // not in the catalog
    ]);
    expect([...m.keys()]).toEqual(['v-c']);                // D:\ has no disk row, so it is absent
    expect(m.get('v-c')).toEqual({ totalBytes: gbToBytes(238), freeBytes: gbToBytes(100) });
  });

  it('POSIX keys match as reported', () => {
    const m = matchCurrentDisks('linux', [{ id: 'root', volumeKey: '/' }, { id: 'data', volumeKey: '/data' }], [
      { mountPoint: '/data', totalGb: 1, freeGb: 0.5 },
      { mountPoint: '/', totalGb: 2, freeGb: 1 },
    ]);
    expect(m.get('root')).toEqual({ totalBytes: 2 * 2 ** 30, freeBytes: 2 ** 30 });
    expect(m.get('data')).toEqual({ totalBytes: 2 ** 30, freeBytes: 2 ** 29 });
  });

  it('a row with a non-finite size is not a match, so it cannot put NaN or Infinity in a response', () => {
    const catalog = [{ id: 'v-c', volumeKey: 'C:\\' }];
    expect(matchCurrentDisks('windows', catalog, [{ mountPoint: 'C:\\', totalGb: NaN, freeGb: 1 }]).size).toBe(0);
    expect(matchCurrentDisks('windows', catalog, [{ mountPoint: 'C:\\', totalGb: 10, freeGb: Infinity }]).size).toBe(0);
    const later = matchCurrentDisks('windows', catalog, [
      { mountPoint: 'C:\\', totalGb: NaN, freeGb: 1 },
      { mountPoint: 'c:/', totalGb: 10, freeGb: 4 },
    ]);
    expect(later.get('v-c')).toEqual({ totalBytes: gbToBytes(10), freeBytes: gbToBytes(4) });
  });

  it('returns a fresh map and does not read the database', () => {
    expect(matchCurrentDisks('windows', [], []).size).toBe(0);
  });
});
