import { afterEach, describe, expect, it } from 'vitest';
import { formatDateTime } from '../../lib/dateTimeFormat';
import { formatDiscoveredAt } from './statusChip';

describe('formatDiscoveredAt', () => {
  const at = '2026-10-13T12:05:00.000Z';
  afterEach(() => localStorage.removeItem('breeze.locale'));

  it('writes the date in the form of the chosen language, as the page of the source does', () => {
    localStorage.setItem('breeze.locale', 'de-DE');
    expect(formatDiscoveredAt(at)).toMatch(/^13\.10\.2026/);
    expect(formatDiscoveredAt(at)).toBe(formatDateTime(at));
  });

  it('is null without a date that can be read', () => {
    expect(formatDiscoveredAt(null)).toBeNull();
    expect(formatDiscoveredAt('no date')).toBeNull();
  });
});
