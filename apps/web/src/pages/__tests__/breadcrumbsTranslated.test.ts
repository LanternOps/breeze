import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import en from '../../locales/en/pages.json';

const PAGES = join(dirname(fileURLToPath(import.meta.url)), '..');
const pages = readdirSync(PAGES, { recursive: true, encoding: 'utf8' })
  .filter((file) => file.endsWith('.astro'))
  .map((file) => join(PAGES, file))
  .filter((file) => readFileSync(file, 'utf8').includes('<Breadcrumbs'));

const lookup = (key: string) => key.split('.').reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], en);

/** The breadcrumb of a page is in the language of the request, as its title is. */
describe('breadcrumbs of the pages', () => {
  it('finds the pages', () => expect(pages.length).toBeGreaterThan(10));

  it.each(pages.map((file) => [relative(PAGES, file), file]))('%s names no step in fixed words', (_name, file) => {
    const source = readFileSync(file, 'utf8');
    expect(source.match(/\blabel:\s*['"`][^'"`]*['"`]/g) ?? []).toEqual([]);
    for (const [, key] of source.matchAll(/\blabel:\s*tServer\(locale, '([^']+)'\)/g)) {
      expect(typeof lookup(key), key).toBe('string');
    }
  });
});
