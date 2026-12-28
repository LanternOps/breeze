// Forecast days (YYYY-MM-DD) are UTC calendar days. West of UTC, a date-only
// value read as local time renders the day before (2027-03-01 → 28 Feb).
process.env.TZ = 'America/Denver';

import { expect, it } from 'vitest';
import { buildChartRows, formatDay, formatForecastDay } from './storageCardModel';
import { FIXTURE_TODAY, WINDOWS_FIXTURE } from './storageFixtures';

it('formats UTC days as calendar days west of UTC', () => {
  expect(new Date('2027-03-01T00:00:00Z').getDate()).toBe(28); // control: the zone took effect
  expect(formatDay('2027-03-01')).toMatch(/Mar 1, 2027/);
  expect(formatForecastDay('2027-03-01', FIXTURE_TODAY)).toMatch(/Mar 1, 2027/);
  expect(formatForecastDay('2027-06-01', FIXTURE_TODAY)).toMatch(/Jun.*2027/);
  expect(formatForecastDay('2027-12-01', FIXTURE_TODAY)).toMatch(/^Dec 2027$/);
});

it('chart x values are UTC midnights, independent of the browser zone', () => {
  const rows = buildChartRows(WINDOWS_FIXTURE.data[0], FIXTURE_TODAY);
  expect(rows[0].x).toBe(Date.UTC(2026, 10, 17));
});
