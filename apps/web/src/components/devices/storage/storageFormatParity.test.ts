import { afterEach, describe, expect, it } from 'vitest';
import { formatStorageBytes } from '@breeze/shared';
import { i18n, loadLocale } from '@/lib/i18n';
import { formatStorage } from './storageSize';

// The Storage card and the runway list take their sizes from the shared formatter,
// as the e-mails and reports of the API do: one decimal below 1 TB, in the UI locale
// (#13090 W11). The other pages keep three digits that count (`formatBytes`).
const GB = 2 ** 30;
const TB = 2 ** 40;
const SUB_TB: Array<[number, string]> = [
  [0, '0 Bytes'],
  [1024, '1 KB'],
  [999 * 2 ** 20, '999 MB'],
  [GB, '1 GB'],
  [238 * GB, '238 GB'],
  [408.5 * GB, '408.5 GB'],
  [1023.9 * GB, '1023.9 GB'],
];

afterEach(async () => {
  await i18n.changeLanguage('en');
});

describe.each([
  ['en', (text: string) => text.replace('1023', '1,023')],
  ['de-DE', (text: string) => text.replace('.', ',').replace('1023', '1.023')],
  ['fr-FR', (text: string) => text.replace('.', ',').replace('1023', '1\u202f023')],
  ['tr-TR', (text: string) => text.replace('.', ',').replace('1023', '1.023')],
] as const)('a stored size below 1 TB (%s)', (locale, written) => {
  it.each(SUB_TB)('%s bytes', async (bytes, text) => {
    await loadLocale(locale);
    await i18n.changeLanguage(locale);
    expect(formatStorage(bytes)).toBe(written(text));
    expect(formatStorageBytes(bytes, locale)).toBe(written(text));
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
