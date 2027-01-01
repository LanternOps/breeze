import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const LOCALES = join(__dirname, '..', '..', 'locales');
const read = (locale: string, file: string) => JSON.parse(readFileSync(join(LOCALES, locale, file), 'utf-8'));
const locales = readdirSync(LOCALES, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);

// Recent and the browser tab show the title, the menu shows the nav name.
describe('the two software pages have a title of their own', () => {
  it('covers the eight languages', () => expect(locales).toHaveLength(8));

  it.each(locales)('%s: the name that the menu has', (locale) => {
    const { titles } = read(locale, 'pages.json');
    const { nav } = read(locale, 'common.json');
    expect(titles.softwareInventory).toBe(nav.softwareInventory);
    expect(titles.softwarePolicies).toBe(nav.softwarePolicies);
    expect(titles.softwareInventory).not.toBe(titles.softwarePolicies);
  });
});
