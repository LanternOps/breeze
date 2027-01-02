import { describe, expect, it } from 'vitest';
import { readDrawerHash, readSiteHash } from '@/components/software/softwareDeviceList';
import { siteSoftware } from './siteLinks';

const SITE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

describe('siteLinks — software inventory (#14521)', () => {
  it('siteSoftware opens the inventory tab on the site, read back by the page parser', () => {
    const href = siteSoftware(SITE);
    expect(href).toBe(`/software-inventory#inventory&site=${SITE}`);
    const hash = href!.slice(href!.indexOf('#'));
    expect(hash.replace(/^#/, '').split('&')[0]).toBe('inventory');
    expect(readSiteHash(hash)).toBe(SITE);
    expect(readDrawerHash(hash)).toBeNull();
  });

  it('returns null for a non-uuid id', () => {
    expect(siteSoftware('not-a-uuid')).toBeNull();
    expect(siteSoftware('')).toBeNull();
  });
});
