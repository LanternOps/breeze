import { afterEach, beforeEach } from 'vitest';
import { LOCALE_STORAGE_KEY, TIME_FORMAT_STORAGE_KEY } from '@/lib/appearance';

/**
 * Runs the tests of the enclosing `describe` as a person who reads the console
 * in `locale` and sits in `zone` (west of Greenwich unless a test says
 * otherwise, where a date taken through UTC shows a day early).
 */
export function readAs({ locale = 'de-DE', zone = 'America/Los_Angeles', clock }: {
  locale?: string;
  zone?: string;
  clock?: '12h' | '24h';
} = {}): void {
  const original = process.env.TZ;
  beforeEach(() => {
    process.env.TZ = zone;
    localStorage.setItem(LOCALE_STORAGE_KEY, locale);
    if (clock) localStorage.setItem(TIME_FORMAT_STORAGE_KEY, clock);
  });
  afterEach(() => {
    // Assigning `undefined` would set the literal string "undefined".
    if (original === undefined) delete process.env.TZ;
    else process.env.TZ = original;
    localStorage.removeItem(LOCALE_STORAGE_KEY);
    localStorage.removeItem(TIME_FORMAT_STORAGE_KEY);
  });
}
