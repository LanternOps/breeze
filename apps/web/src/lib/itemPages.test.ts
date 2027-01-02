import { readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { NOT_RECORDS, RECORD_ROOTS } from '../components/shared/record/recordRoots';
import { PAGES_BESIDE_ITEMS, isItemPagePath } from './itemPages';

const PAGES = join(__dirname, '..', 'pages');
/** Every address without a parameter that a page on disk has. */
const fixedAddresses = (readdirSync(PAGES, { recursive: true, withFileTypes: true }))
  .filter((entry) => entry.isFile() && entry.name.endsWith('.astro'))
  .map((entry) => `/${relative(PAGES, join(entry.parentPath, entry.name)).replaceAll('\\', '/')}`.replace(/(\/index)?\.astro$/, ''))
  .filter((address) => address !== '' && !address.includes('['));

describe('the page of one item', () => {
  it('is none of the pages with an address of their own', () => {
    expect(fixedAddresses).toContain('/tickets/new');
    expect(fixedAddresses.filter(isItemPagePath)).toEqual([]);
  });

  it('has only the pages on disk beside it', () => {
    expect([...PAGES_BESIDE_ITEMS].filter((address) => !fixedAddresses.includes(address))).toEqual([]);
  });

  it.each([
    ...RECORD_ROOTS.map(({ route }) => route),
    ...Object.entries(NOT_RECORDS).filter(([, why]) => why === 'editor' || why === 'list').map(([route]) => route),
  ])('%s is one, with or without a slash or a query behind it', (route) => {
    const address = `/${route.replaceAll(/\[[^\]]+\]/g, '188ea8ed-5451-4157-87cc-a65efa4536d9')}`;
    for (const path of [address, `${address}/`, `${address}?from=list`]) expect(isItemPagePath(path), path).toBe(true);
  });

  // They show no name of their own, and keep the one of the page.
  it.each(['/tickets', '/tickets?status=open', '/remote/terminal/d-1', '/ai/wisp/thread/t-1', '/extensions/example/start', '/p/1'])('%s is none', (path) => {
    expect(isItemPagePath(path)).toBe(false);
  });
});
