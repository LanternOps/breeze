import { describe, expect, it } from 'vitest';
import { parseListHash } from '@/components/shared/list/useListHashState';
import { listClassFromHash } from '@/components/devices/list/DeviceListView';
import { SITE_RECORD_TABS, tabFromHash } from '@/components/sites/record/siteRecordTabs';
import { parseAlertsHash } from '@/components/alerts/alertsHash';
import { siteAlertsBySeverity, siteDevicesClassTab } from './siteLinks';

const ORG = '11111111-2222-4333-8444-555566667777';
const SITE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const hashOf = (href: string | null) => (href ? href.slice(href.indexOf('#')) : '');

describe('siteLinks: count destinations (#14524)', () => {
  it.each(['agent', 'network', 'manual', 'all'] as const)('siteDevicesClassTab opens the Devices tab on class %s with the site filter', (cls) => {
    const hash = hashOf(siteDevicesClassTab({ id: SITE, orgId: ORG }, cls));
    expect(tabFromHash(hash)).toBe('devices');
    expect(listClassFromHash(hash, 'devices')).toBe(cls);
    const state = parseListHash(hash, { hashPrefix: 'devices', knownTabs: SITE_RECORD_TABS });
    expect(state.cls).toBe(cls);
    expect(state.filter?.conditions).toEqual([{ field: 'siteId', operator: 'equals', value: SITE }]);
  });

  it.each(['critical', 'high'] as const)('siteAlertsBySeverity opens open alerts of the site at severity %s', (severity) => {
    const href = siteAlertsBySeverity(SITE, severity);
    expect(href).toMatch(/^\/alerts#filters=/);
    expect(parseAlertsHash(hashOf(href))).toMatchObject({
      filter: { operator: 'AND', conditions: [
        { field: 'status', operator: 'in', value: ['active', 'acknowledged'] },
        { field: 'severity', operator: 'equals', value: severity },
      ] },
      site: SITE,
    });
  });

  it('returns null for a non-uuid id', () => {
    expect(siteDevicesClassTab({ id: 'x', orgId: ORG }, 'agent')).toBeNull();
    expect(siteDevicesClassTab({ id: SITE, orgId: 'x' }, 'agent')).toBeNull();
    expect(siteAlertsBySeverity('x', 'high')).toBeNull();
  });
});
