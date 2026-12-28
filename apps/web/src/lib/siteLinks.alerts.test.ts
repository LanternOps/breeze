import { describe, expect, it } from 'vitest';
import { parseAlertsHash } from '@/components/alerts/alertsHash';
import { siteAlerts } from './siteLinks';

const SITE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

describe('siteLinks: siteAlerts (#14520)', () => {
  it('builds the new keys', () => {
    expect(siteAlerts(SITE)).toMatch(new RegExp(`^/alerts#filters=[\\w-]+&site=${SITE}$`));
  });

  it('feeds the alerts page parser the site and both open statuses', () => {
    const href = siteAlerts(SITE)!;
    expect(href.startsWith('/alerts#')).toBe(true);
    expect(parseAlertsHash(href.slice(href.indexOf('#')))).toEqual({
      filter: { operator: 'AND', conditions: [{ field: 'status', operator: 'in', value: ['active', 'acknowledged'] }] },
      search: '',
      unreadable: false,
      site: SITE,
    });
  });

  it('returns null for a non-uuid id', () => {
    expect(siteAlerts('not-a-uuid')).toBeNull();
    expect(siteAlerts(`${SITE}&status=resolved`)).toBeNull();
  });
});
