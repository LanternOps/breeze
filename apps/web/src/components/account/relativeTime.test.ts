import { afterEach, describe, expect, it } from 'vitest';
import { applyLocale } from '@/lib/i18n';
import { formatRelative } from './relativeTime';

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const HOUR = 3_600_000;

afterEach(async () => { await applyLocale('en'); });

describe('formatRelative', () => {
  it('speaks the language of the page', async () => {
    await applyLocale('de-DE');
    expect(formatRelative(null)).toBe('Nie');
    expect(formatRelative('not a date')).toBe('Unbekannt');
    expect(formatRelative(ago(3 * HOUR))).toBe('vor 3 Stunden');
    expect(formatRelative(ago(5 * 24 * HOUR))).toBe('vor 5 Tagen');
  });

  it('gives the date once a month has passed, in the same language', async () => {
    await applyLocale('de-DE');
    expect(formatRelative('2024-03-05T12:00:00.000Z')).toMatch(/März 2024|Mär.* 2024/);
  });

  it('stays readable in English', () => {
    expect(formatRelative(null)).toBe('Never');
    expect(formatRelative(ago(3 * HOUR))).toBe('3 hours ago');
  });
});
