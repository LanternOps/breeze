import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import SiteOverviewTab from './SiteOverviewTab';
import { parseAlertsHash } from '@/components/alerts/alertsHash';
import { useOrgStore } from '@/stores/orgStore';

const granted = vi.hoisted(() => new Set<string>());
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => granted.has(`${r}:${a}`) }),
}));
vi.mock('@/lib/authScope', () => ({
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: 'partner', orgId: null, partnerId: null } }),
}));

const SITE_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const ORG_ID = '11111111-2222-4333-8444-555566667777';
const site = { id: SITE_ID, orgId: ORG_ID, name: 'Main Office', timezone: 'UTC', address: null, contact: null };

describe('SiteOverviewTab: open alerts jump-off (#14520)', () => {
  beforeEach(() => {
    granted.clear();
    useOrgStore.setState({ organizations: [{ id: ORG_ID, name: 'Org One' }] as never });
  });

  it('opens the open alerts of this site with alerts:read', () => {
    granted.add('alerts:read');
    render(<SiteOverviewTab site={site} />);
    const entry = screen.getByTestId('record-jump-off-alerts');
    const href = entry.getAttribute('href')!;
    expect(href.startsWith('/alerts#filters=')).toBe(true);
    expect(parseAlertsHash(href.slice(href.indexOf('#')))).toEqual(parseAlertsHash(`#status=active,acknowledged&site=${SITE_ID}`));
    expect(entry).toHaveTextContent('Open alerts');
  });

  it('is absent without alerts:read', () => {
    granted.add('devices:read');
    granted.add('tickets:read');
    render(<SiteOverviewTab site={site} />);
    expect(screen.queryByTestId('record-jump-off-alerts')).toBeNull();
  });

  it('sits after the tickets of the site and before the network assets', () => {
    for (const p of ['alerts:read', 'tickets:read', 'devices:read', 'topology:read']) granted.add(p);
    render(<SiteOverviewTab site={site} />);
    const ids = Array.from(document.querySelectorAll('[data-testid^="record-jump-off-"]')).map((el) =>
      el.getAttribute('data-testid'),
    );
    const at = (id: string) => ids.indexOf(`record-jump-off-${id}`);
    expect(at('alerts')).toBe(at('siteDeviceTickets') + 1);
    expect(at('networkAssets')).toBe(at('alerts') + 1);
  });
});
