import { describe, expect, it } from 'vitest';
import { parseDiscoveryHash } from '@/components/discovery/discoveryHash';
import { parsePrintersHash } from '@/components/monitoring/printers/printersHash';
import { networkBaselines, sitePrinters } from './siteLinks';

const SITE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const hashOf = (href: string | null) => (href ? href.slice(href.indexOf('#')) : '');

describe('siteLinks — printers and network baselines', () => {
  it('sitePrinters opens the supplies tab on the site, in the page parser', () => {
    const href = sitePrinters(SITE);
    expect(href).toBe(`/monitoring/printers#supplies&site=${SITE}`);
    expect(parsePrintersHash(hashOf(href))).toMatchObject({ tab: 'supplies', filters: { siteId: SITE } });
  });

  it('networkBaselines opens the baselines tab on the site, in the Discovery parser', () => {
    const href = networkBaselines(SITE);
    expect(href).toBe(`/discovery#baselines/site/${SITE}`);
    expect(parseDiscoveryHash(hashOf(href))).toEqual({ tab: 'baselines', siteId: SITE });
  });

  it('both return null for a non-uuid id', () => {
    expect(sitePrinters('not-a-uuid')).toBeNull();
    expect(networkBaselines('not-a-uuid')).toBeNull();
  });
});
