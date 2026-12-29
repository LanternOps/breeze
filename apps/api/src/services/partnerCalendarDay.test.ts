import { describe, expect, it } from 'vitest';
import { billingJobDay, partnerCalendarDay } from './partnerCalendarDay';

const partner = (timezone: string | null, settings: unknown = {}) => ({ timezone, settings });

describe('partnerCalendarDay', () => {
  it.each([
    ['behind UTC, evening', 'America/Los_Angeles', '2026-12-16T03:00:00Z', '2026-12-15'],
    ['behind UTC, daytime', 'America/Los_Angeles', '2026-12-15T20:00:00Z', '2026-12-15'],
    ['ahead of UTC, morning', 'Australia/Sydney', '2026-12-14T21:00:00Z', '2026-12-15'],
    ['ahead of UTC, afternoon', 'Australia/Sydney', '2026-12-15T04:00:00Z', '2026-12-15'],
    ['31 December behind UTC', 'America/New_York', '2027-01-01T04:59:59Z', '2026-12-31'],
    ['1 January behind UTC', 'America/New_York', '2027-01-01T05:00:00Z', '2027-01-01'],
    ['1 January ahead of UTC', 'Pacific/Auckland', '2026-12-31T11:00:00Z', '2027-01-01'],
    ['31 December ahead of UTC', 'Pacific/Auckland', '2026-12-31T10:59:59Z', '2026-12-31'],
    ['UTC', 'UTC', '2026-12-31T23:59:59Z', '2026-12-31'],
  ])('%s', (_case, zone, at, day) => {
    expect(partnerCalendarDay(partner(zone), new Date(at))).toBe(day);
  });

  it('reads the legacy settings zone when the column is still at its default', () => {
    expect(partnerCalendarDay(partner('UTC', { timezone: 'America/Los_Angeles' }), new Date('2026-12-16T03:00:00Z'))).toBe('2026-12-15');
  });

  it.each([
    ['no partner row', undefined],
    ['no zone', partner(null, null)],
    ['an invalid column', partner('Mars/Olympus')],
    ['an invalid legacy setting', partner('UTC', { timezone: 'Mars/Olympus' })],
    ['both invalid', partner('nope', { timezone: 'Mars/Olympus' })],
    ['a non-string legacy setting', partner('UTC', { timezone: 7 })],
  ])('falls back to the UTC day for %s', (_case, row) => {
    expect(partnerCalendarDay(row, new Date('2026-12-16T03:00:00Z'))).toBe('2026-12-16');
  });
});

describe('billingJobDay', () => {
  it('waits for the partner day when the partner is behind UTC', () => {
    expect(billingJobDay(partner('America/Los_Angeles'), new Date('2026-12-16T06:18:00Z'))).toBe('2026-12-15');
    expect(billingJobDay(partner('America/Los_Angeles'), new Date('2026-12-16T08:00:00Z'))).toBe('2026-12-16');
  });

  it('never runs ahead of the UTC day', () => {
    expect(billingJobDay(partner('Pacific/Auckland'), new Date('2026-12-15T18:00:00Z'))).toBe('2026-12-15');
  });
});
