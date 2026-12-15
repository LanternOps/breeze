import { afterEach, describe, expect, it } from 'vitest';
import { formatStorageBytes } from '@breeze/shared';
import { formatBytes } from '@/lib/utils';
import { i18n, loadLocale } from '@/lib/i18n';
import { formatStorage } from './storageSize';

// The Storage card and the runway list used the web's generic formatter before
// #13090 W11. Below 1 TB the shared formatter must print what they printed, in
// the UI locale.
const GB = 2 ** 30;
const TB = 2 ** 40;
const LOCALES = ['en', 'de-DE', 'fr-FR', 'tr-TR'] as const;
const SUB_TB: Array<[string, number]> = [
  ['0', 0],
  ['1 KB', 1024],
  ['999 MB', 999 * 2 ** 20],
  ['1 GB', GB],
  ['238 GB', 238 * GB],
  ['408.5 GB', 408.5 * GB],
  ['1023.9 GB', 1023.9 * GB],
];

afterEach(async () => {
  await i18n.changeLanguage('en');
});

describe.each(LOCALES)('formatStorageBytes vs the web formatBytes(x, 1) below 1 TB (%s)', (locale) => {
  it.each(SUB_TB)('%s', async (_label, bytes) => {
    await loadLocale(locale);
    await i18n.changeLanguage(locale);
    expect(formatStorage(bytes)).toBe(formatBytes(bytes, 1));
    expect(formatStorageBytes(bytes, locale)).toBe(formatBytes(bytes, 1));
  });
});

describe('terabyte sizes follow the UI locale separator', () => {
  it.each([
    ['en', '1.82 TB'],
    ['de-DE', '1,82 TB'],
    ['fr-FR', '1,82 TB'],
    ['tr-TR', '1,82 TB'],
  ] as const)('%s', async (locale, expected) => {
    await loadLocale(locale);
    await i18n.changeLanguage(locale);
    expect(formatStorage(1.819 * TB)).toBe(expected);
  });
});
