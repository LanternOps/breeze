import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { formatDate } from './format';
import { formatDateOnly } from '@/lib/dateOnly';

vi.mock('@/lib/i18n/format', async (original) => ({
  ...(await original<typeof import('@/lib/i18n/format')>()),
  resolvedFormattingLocale: () => 'de-DE',
}));

describe('billing dates follow the console language', () => {
  const zone = process.env.TZ;
  beforeEach(() => { process.env.TZ = 'America/Los_Angeles'; });
  afterEach(() => {
    if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone;
  });

  it('writes a plain date on its own day, in German', () => {
    expect(formatDate('2026-03-14')).toBe('14.3.2026');
    expect(formatDateOnly('2026-03-14')).toBe('14.3.2026');
  });
  it('writes a time stamp in German', () => {
    expect(formatDate('2026-03-14T20:00:00Z')).toBe('14.3.2026');
  });
  it('keeps the dash for no date and the text for no readable date', () => {
    expect(formatDate(null)).toBe('—');
    expect(formatDate('soon')).toBe('soon');
  });
});
