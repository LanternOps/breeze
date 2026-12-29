import { describe, expect, it } from 'vitest';
import { parseMonitoringHash, parseMonitoringSite } from '@/components/monitoring/monitoringHash';
import { siteNetworkMonitoring } from './siteLinks';

const SITE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

describe('siteLinks — network monitoring', () => {
  it('opens the Assets tab on the site, in the page parser', () => {
    const href = siteNetworkMonitoring(SITE)!;
    expect(href).toBe(`/monitoring#assets&site=${SITE}`);
    const hash = href.slice(href.indexOf('#'));
    expect(parseMonitoringHash(hash)).toEqual({ tab: 'assets', addingAsset: false });
    expect(parseMonitoringSite(hash)).toBe(SITE);
  });

  it('returns null for a non-uuid id', () => {
    expect(siteNetworkMonitoring('not-a-uuid')).toBeNull();
  });
});
