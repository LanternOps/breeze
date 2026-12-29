import { describe, expect, it } from 'vitest';
import { parseQueueHash } from '@/components/tickets/ticketsPageHash';
import { siteDeviceTickets } from './siteLinks';

const SITE = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const hashOf = (href: string | null) => (href ? href.slice(href.indexOf('#') + 1) : '');

describe('siteLinks — tickets on this site\'s devices', () => {
  it('opens the open queue on the site, in the queue\'s own parser', () => {
    const href = siteDeviceTickets(SITE);
    expect(href).toBe(`/tickets#site=${SITE}&queue=open`);
    expect(parseQueueHash(hashOf(href))).toMatchObject({ siteId: SITE, selection: null, queue: 'open' });
  });

  it('returns null for a non-uuid id', () => {
    expect(siteDeviceTickets('not-a-uuid')).toBeNull();
    expect(siteDeviceTickets('')).toBeNull();
  });
});
