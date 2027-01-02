import { describe, expect, it } from 'vitest';
import {
  buildPageSeries,
  derivePrinterState,
  detectReplacements,
  estimateRunOut,
  isRetiredSupply,
  pagesInWindow,
  PRINTER_THRESHOLDS,
  type DailyCountRow,
  type DailyPercentPoint,
  type PageSeries,
} from './printerDerivations';

const p = (date: string, percent: number | null): DailyPercentPoint => ({ date, percent });
const c = (date: string, lifeCount: number | null, serialNumber: string | null = 'A'): DailyCountRow => ({ date, lifeCount, serialNumber });

describe('PRINTER_THRESHOLDS', () => {
  it('pins the documented constants', () => {
    expect(PRINTER_THRESHOLDS).toEqual({
      lowPercent: 20, criticalPercent: 10, soonDays: 14, urgentDays: 7, replacementRisePoints: 15,
      estimateWindowDays: 30, estimateMinSpanDays: 7, estimateMinPoints: 3, estimateMinFallPoints: 2,
      estimateCapDays: 180, maxPagesPerDay: 200_000, retiredAfterHours: 24, baselineLookbackDays: 35,
      maxSupplySlots: 64, slotEvictAfterDays: 30,
    });
  });
});

describe('detectReplacements', () => {
  it('flags a rise of 15 or more and ignores noise and sentinels', () => {
    expect(detectReplacements([p('2026-11-01', 10), p('2026-11-02', 13), p('2026-11-03', null),
      p('2026-11-04', 28), p('2026-11-05', 100)])).toEqual(['2026-11-04', '2026-11-05']);
  });
});

describe('estimateRunOut', () => {
  it('fits a line through level history', () => {
    expect(estimateRunOut([p('2026-11-01', 34), p('2026-11-11', 23), p('2026-11-22', 12)]))
      .toEqual({ days: 11, capped: false, fromPercent: 34, toPercent: 12, spanDays: 21 });
  });
  it('uses elapsed days across a gap', () => {
    expect(estimateRunOut([p('2026-11-01', 50), p('2026-11-02', 49), p('2026-11-21', 30)])?.days).toBe(30);
  });
  it.each([
    ['fewer than 3 points', [p('2026-11-01', 50), p('2026-11-20', 30)]],
    ['a span under 7 days', [p('2026-11-01', 50), p('2026-11-03', 45), p('2026-11-06', 40)]],
    ['a fall under 2 points', [p('2026-11-01', 50), p('2026-11-10', 50), p('2026-11-20', 49)]],
    ['a rising level', [p('2026-11-01', 40), p('2026-11-10', 45), p('2026-11-20', 50)]],
    ['only sentinels', [p('2026-11-01', null), p('2026-11-10', null), p('2026-11-20', null)]],
  ])('returns null for %s', (_name, points) => expect(estimateRunOut(points)).toBeNull());
  it('restarts after a replacement', () => {
    expect(estimateRunOut([p('2026-11-01', 20), p('2026-11-05', 5), p('2026-11-06', 100),
      p('2026-11-10', 96), p('2026-11-20', 86)])).toMatchObject({ fromPercent: 100, toPercent: 86, spanDays: 14, days: 86 });
  });
  it('caps at 180 days', () => {
    expect(estimateRunOut([p('2026-11-01', 100), p('2026-11-10', 99), p('2026-11-21', 98)]))
      .toMatchObject({ days: 180, capped: true });
  });
});

describe('buildPageSeries', () => {
  it('pools one serial across enrollments and keeps the highest count per day', () => {
    expect(buildPageSeries([c('2026-11-01', 100), c('2026-11-01', 98), c('2026-11-02', 150)]))
      .toEqual([{ serialNumber: 'A', points: [{ date: '2026-11-01', lifeCount: 100 }, { date: '2026-11-02', lifeCount: 150 }] }]);
  });
  it('folds rows with no serial into the only serial', () => {
    expect(buildPageSeries([c('2026-11-01', 100, null), c('2026-11-02', 150, 'A')])).toHaveLength(1);
  });
  it('keeps different serials apart', () => {
    expect(buildPageSeries([c('2026-11-01', 100, 'A'), c('2026-11-01', 9000, 'B')]).map((s) => s.serialNumber).sort())
      .toEqual(['A', 'B']);
  });
  it('drops rows with no count', () => {
    expect(buildPageSeries([c('2026-11-01', null)])).toEqual([]);
  });
});

describe('pagesInWindow', () => {
  const series = (pts: Array<[string, number]>): PageSeries => ({ serialNumber: 'A', points: pts.map(([date, lifeCount]) => ({ date, lifeCount })) });
  it('differences from the last reading before the window', () => {
    expect(pagesInWindow(series([['2026-10-31', 1000], ['2026-11-01', 1100], ['2026-11-30', 1300]]), '2026-11-01', '2026-11-30'))
      .toEqual({ pages: 300, startCount: 1000, endCount: 1300, daysCovered: 2, spanDays: 30, partial: false, firstReadingOn: '2026-10-31', breaks: [] });
  });
  it('spans the elapsed days from the baseline to the last reading, not the days that have a reading', () => {
    // Baseline 10 days before the window, one reading on its last day: 500 pages over 39 days, 1 day covered.
    expect(pagesInWindow(series([['2026-10-22', 1000], ['2026-11-30', 1500]]), '2026-11-01', '2026-11-30'))
      .toMatchObject({ pages: 500, daysCovered: 1, spanDays: 39, partial: false });
    // No baseline before the window: the span starts at the first reading inside it.
    expect(pagesInWindow(series([['2026-11-01', 100], ['2026-11-11', 300], ['2026-11-21', 500]]), '2026-11-01', '2026-11-30'))
      .toMatchObject({ pages: 400, daysCovered: 3, spanDays: 20, partial: false });
    expect(pagesInWindow(series([['2026-11-05', 100]]), '2026-11-01', '2026-11-30')).toMatchObject({ spanDays: 0 });
  });
  it('is partial when readings begin inside the window', () => {
    expect(pagesInWindow(series([['2026-11-22', 9112], ['2026-11-30', 9560]]), '2026-11-01', '2026-11-30'))
      .toMatchObject({ pages: 448, startCount: 9112, partial: true, daysCovered: 2, firstReadingOn: '2026-11-22' });
  });
  it('counts the new value after a reset and reports it', () => {
    expect(pagesInWindow(series([['2026-11-01', 5000], ['2026-11-02', 120]]), '2026-11-02', '2026-11-02'))
      .toMatchObject({ pages: 120, breaks: [{ kind: 'reset', on: '2026-11-02' }] });
  });
  it('counts nothing for a jump over 200,000 pages a day, up or down', () => {
    expect(pagesInWindow(series([['2026-11-01', 5000], ['2026-11-02', 4_000_000]]), '2026-11-02', '2026-11-02'))
      .toMatchObject({ pages: 0, breaks: [{ kind: 'implausible_jump', on: '2026-11-02' }] });
    expect(pagesInWindow(series([['2026-11-01', 9_000_000], ['2026-11-02', 8_999_995]]), '2026-11-02', '2026-11-02'))
      .toMatchObject({ pages: 0, breaks: [{ kind: 'implausible_jump', on: '2026-11-02' }] });
  });
  it('allows a large jump spread over many days', () => {
    expect(pagesInWindow(series([['2026-11-01', 0], ['2026-11-11', 500_000]]), '2026-11-02', '2026-11-30').pages).toBe(500_000);
  });
  it('has nothing to report for a window before the first reading', () => {
    expect(pagesInWindow(series([['2026-12-01', 10]]), '2026-11-01', '2026-11-30'))
      .toMatchObject({ pages: 0, daysCovered: 0, partial: true, endCount: null });
  });
});

describe('derivePrinterState', () => {
  const base = { hasEnrollment: true, hasPrinterData: true, collectionStatus: 'ok', supplies: [{ percent: 60, runsOutInDays: null }], errors: [] };
  it.each([
    [{ ...base, hasEnrollment: false }, 'not_monitored', null],
    [{ ...base, collectionStatus: 'paused' }, 'not_reporting', 'paused'],
    [{ ...base, collectionStatus: 'paused', hasPrinterData: false }, 'not_monitored', 'paused'],
    [{ ...base, hasEnrollment: false, collectionStatus: 'paused', hasPrinterData: false }, 'not_monitored', null],
    [{ ...base, collectionStatus: 'failing' }, 'not_reporting', 'failing'],
    [{ ...base, supplies: [] }, 'no_supply_data', null],
    [{ ...base, supplies: [{ percent: 10, runsOutInDays: null }] }, 'critical', null],
    [{ ...base, supplies: [{ percent: 60, runsOutInDays: 7 }] }, 'critical', null],
    [{ ...base, errors: ['noToner'] }, 'critical', null],
    [{ ...base, supplies: [{ percent: 20, runsOutInDays: null }] }, 'low', null],
    [{ ...base, supplies: [{ percent: 60, runsOutInDays: 14 }] }, 'low', null],
    [{ ...base, supplies: [{ percent: null, runsOutInDays: null }], errors: ['lowToner'] }, 'low', null],
    [base, 'ok', null],
  ])('%#', (input, state, reason) => expect(derivePrinterState(input)).toEqual({ state, reason }));
});

describe('isRetiredSupply', () => {
  it('retires a supply last seen more than 24 hours before its printer', () => {
    expect(isRetiredSupply('2026-12-01T09:59:00Z', '2026-12-02T10:00:00Z')).toBe(true);
    expect(isRetiredSupply('2026-12-01T10:00:00Z', '2026-12-02T10:00:00Z')).toBe(false);
    expect(isRetiredSupply('2026-12-02T10:00:00Z', '2026-12-02T10:00:00Z')).toBe(false);
  });
});
