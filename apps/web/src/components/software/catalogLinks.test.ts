import { describe, expect, it } from 'vitest';
import { catalogHash, parseCatalogHash, type CatalogListView } from './catalogLinks';

const FIRST: CatalogListView = { search: '', category: 'all', page: 1, pageSize: 50, packageTab: 'details' };

describe('the addresses of the library', () => {
  it.each<[string, CatalogListView]>([
    ['#catalog', FIRST],
    ['#catalog&source=winget', { ...FIRST, source: 'winget' }],
    ['#catalog&search=a%2C%20b%26c&category=dev%20tools', { ...FIRST, search: 'a, b&c', category: 'dev tools' }],
    ['#catalog&page=3&size=25', { ...FIRST, page: 3, pageSize: 25 }],
    ['#catalog&package=cat-1', { ...FIRST, packageId: 'cat-1' }],
    ['#catalog&source=brew&package=cat-1&packageTab=versions', { ...FIRST, source: 'brew', packageId: 'cat-1', packageTab: 'versions' }],
  ])('%s is written and read back', (hash, view) => {
    expect(catalogHash(view)).toBe(hash);
    expect(parseCatalogHash(hash)).toEqual(view);
  });

  it('reads the forms that other pages link to', () => {
    expect(parseCatalogHash('source=winget')).toEqual({ ...FIRST, source: 'winget' });
    expect(parseCatalogHash('versions=cat-9')).toEqual({ ...FIRST, packageId: 'cat-9', packageTab: 'versions' });
  });

  it('takes no value it does not know, and no address of another tab', () => {
    expect(parseCatalogHash('#catalog&source=floppy&page=0&size=7&packageTab=versions')).toEqual(FIRST);
    expect(parseCatalogHash('#catalog&search=100%')).toEqual({ ...FIRST, search: '100%' });
    for (const hash of ['', '#deployments&status=failed', '#deployment=d-1&org=o-1', '#deploy=d-1']) {
      expect(parseCatalogHash(hash)).toBeUndefined();
    }
  });
});
