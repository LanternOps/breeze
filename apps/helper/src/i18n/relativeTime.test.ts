import { describe, expect, it } from 'vitest';

import { formatRelativeTime } from './relativeTime';

const NOW = new Date('2026-12-04T12:00:00Z');

describe('formatRelativeTime', () => {
  it('formats hours in English', () => {
    expect(formatRelativeTime('2026-12-04T10:00:00Z', 'en', NOW)).toBe('2 hours ago');
  });

  it('formats hours in German', () => {
    expect(formatRelativeTime('2026-12-04T10:00:00Z', 'de-DE', NOW)).toBe('vor 2 Stunden');
  });

  it('uses minutes under an hour and days under a week', () => {
    expect(formatRelativeTime('2026-12-04T11:55:00Z', 'en', NOW)).toBe('5 minutes ago');
    expect(formatRelativeTime('2026-12-01T12:00:00Z', 'en', NOW)).toBe('3 days ago');
  });

  it('says now for under a minute and never shows a future time', () => {
    expect(formatRelativeTime('2026-12-04T11:59:40Z', 'en', NOW)).toBe('now');
    expect(formatRelativeTime('2026-12-04T12:05:00Z', 'en', NOW)).toBe('now');
  });

  it('shows a date after a week, in the locale', () => {
    const out = formatRelativeTime('2026-11-01T12:00:00Z', 'de-DE', NOW);
    expect(out).toMatch(/2026/);
    expect(out).not.toMatch(/ago|vor/);
  });

  it('returns an empty string for an unreadable timestamp', () => {
    expect(formatRelativeTime('not-a-date', 'en', NOW)).toBe('');
  });
});
