import { describe, expect, it } from 'vitest';
import { currentSiteAddress } from './siteAddress';

describe('currentSiteAddress', () => {
  it.each([
    ['/settings/sites', '/sites'],
    ['/settings/sites/', '/sites/'],
    ['/settings/sites#sort=name', '/sites#sort=name'],
    ['/settings/sites?q=a', '/sites?q=a'],
    ['/settings/sites/s1?from=x#policies', '/sites/s1?from=x#policies'],
  ])('%s is %s today', (former, current) => {
    expect(currentSiteAddress(former)).toBe(current);
  });

  it.each(['/sites/s1', '/settings', '/settings/sites-map', '/x/settings/sites/s1', 'https://example.test/settings/sites/s1'])(
    'leaves %s as it is',
    (address) => {
      expect(currentSiteAddress(address)).toBe(address);
    },
  );
});
