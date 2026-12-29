import { describe, expect, it } from 'vitest';
import { MAX_TIME_TICKS, formatTimeTick, timeAxisTicks, yAxisWidth } from './storageCardModel';

const utc = (day: string) => Date.parse(`${day}T00:00:00Z`);

function expectReadableTicks(startDay: string, endDay: string, unit: 'day' | 'month') {
  const start = utc(startDay);
  const end = utc(endDay);
  const axis = timeAxisTicks(start, end);
  expect(axis.unit).toBe(unit);
  expect(axis.ticks.length).toBeGreaterThan(1);
  expect(axis.ticks.length).toBeLessThanOrEqual(MAX_TIME_TICKS);
  for (let i = 1; i < axis.ticks.length; i++) expect(axis.ticks[i]).toBeGreaterThan(axis.ticks[i - 1]);
  for (const t of axis.ticks) {
    expect(t).toBeGreaterThanOrEqual(start);
    expect(t).toBeLessThanOrEqual(end);
  }
  const labels = axis.ticks.map((t) => formatTimeTick(t, axis.unit));
  expect(new Set(labels).size).toBe(labels.length);
  return { axis, labels };
}

describe('timeAxisTicks', () => {
  it('a 30-day window with a 6-month projection: month starts, labelled month and four-digit year', () => {
    const { axis, labels } = expectReadableTicks('2026-11-04', '2027-06-03', 'month');
    for (const t of axis.ticks) expect(new Date(t).getUTCDate()).toBe(1);
    for (const l of labels) expect(l).toMatch(/^[A-Z][a-z]{2} \d{4}$/);
    expect(labels[0]).toBe('Dec 2026');
  });

  it('a 90-day window with no projection keeps day ticks at UTC midnights', () => {
    const { axis, labels } = expectReadableTicks('2026-09-05', '2026-12-03', 'day');
    for (const t of axis.ticks) expect(t % 86_400_000).toBe(0);
    expect(labels[0]).toBe('Sep 5');
  });

  it('a 3-year projection is thinned to a readable number of month ticks', () => {
    const { axis, labels } = expectReadableTicks('2026-09-05', '2029-12-03', 'month');
    for (const t of axis.ticks) expect(new Date(t).getUTCDate()).toBe(1);
    for (const l of labels) expect(l).toMatch(/^[A-Z][a-z]{2} \d{4}$/);
  });

  it('a five-day window gets one tick a day', () => {
    const { labels } = expectReadableTicks('2026-11-30', '2026-12-04', 'day');
    expect(labels).toEqual(['Nov 30', 'Dec 1', 'Dec 2', 'Dec 3', 'Dec 4']);
  });

  it('a single day gets a single tick', () => {
    const t = utc('2026-12-03');
    expect(timeAxisTicks(t, t)).toEqual({ unit: 'day', ticks: [t] });
  });
});

describe('yAxisWidth', () => {
  it('keeps the usual width for three-digit sizes', () => {
    expect(yAxisWidth(260)).toBe(70);
    expect(yAxisWidth(460)).toBe(70);
  });

  it('widens for a four-digit label such as "1,000 GB", and further for five digits', () => {
    expect(yAxisWidth(1000)).toBeGreaterThan(yAxisWidth(460));
    expect(yAxisWidth(12_000)).toBeGreaterThan(yAxisWidth(1000));
  });
});
