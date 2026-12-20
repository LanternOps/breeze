import { describe, expect, it } from 'vitest';
import { parseAlertsHash } from '@/components/alerts/alertsHash';
import { siteAlerts } from './siteLinks';

const SITE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';

describe('siteLinks: siteAlerts (#14520)', () => {
  it('opens the open alerts the site owns', () => {
    expect(siteAlerts(SITE)).toBe(`/alerts#status=active,acknowledged&site=${SITE}`);
  });

  it('feeds the alerts page parser the site and both open statuses', () => {
    const href = siteAlerts(SITE)!;
    expect(href.startsWith('/alerts#')).toBe(true);
    expect(parseAlertsHash(href.slice(href.indexOf('#')))).toEqual({
      status: ['active', 'acknowledged'],
      severity: [],
      hideAiNoise: false,
      site: SITE,
    });
  });

  it('returns null for a non-uuid id', () => {
    expect(siteAlerts('not-a-uuid')).toBeNull();
    expect(siteAlerts(`${SITE}&status=resolved`)).toBeNull();
  });
});
