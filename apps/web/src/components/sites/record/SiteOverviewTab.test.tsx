import { render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import SiteOverviewTab from './SiteOverviewTab';
import { useOrgStore } from '@/stores/orgStore';

const granted = vi.hoisted(() => new Set<string>());
const claims = vi.hoisted(() => ({ scope: 'partner' as 'partner' | 'organization' | 'system' | null }));
vi.mock('@/lib/permissions', () => ({
  usePermissions: () => ({ permissions: [], can: (r: string, a: string) => granted.has(`${r}:${a}`) }),
}));
vi.mock('@/lib/authScope', () => ({
  useJwtClaims: () => ({ status: 'resolved', claims: { scope: claims.scope, orgId: null, partnerId: null } }),
}));

const SITE_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const ORG_ID = '11111111-2222-4333-8444-555566667777';
const site = {
  id: SITE_ID,
  orgId: ORG_ID,
  name: 'Main Office',
  timezone: 'Pacific/Chatham',
  address: { line1: '123 Market Street', city: 'San Francisco', state: 'CA', postalCode: '94107', country: 'United States' },
  contact: { name: 'Alex Morgan', email: 'alex@company.com', phone: '+1 555 0100' },
};

describe('SiteOverviewTab', () => {
  beforeEach(() => {
    granted.clear();
    claims.scope = 'partner';
    useOrgStore.setState({ organizations: [{ id: ORG_ID, name: 'Acme Corp' }] as never });
  });

  it('shows address, timezone and primary contact read-only', () => {
    render(<SiteOverviewTab site={site} />);
    expect(screen.getByTestId('site-overview-address')).toHaveTextContent('123 Market Street');
    expect(screen.getByTestId('site-overview-address')).toHaveTextContent('San Francisco');
    expect(screen.getByTestId('site-overview-timezone')).toHaveTextContent('Pacific/Chatham');
    expect(screen.getByTestId('site-overview-contact')).toHaveTextContent('Alex Morgan');
    expect(screen.getByTestId('site-overview-contact')).toHaveTextContent('alex@company.com');
    expect(screen.getByTestId('site-overview-facts').querySelector('input, textarea')).toBeNull();
  });

  it('the e-mail and the phone of the contact are links; the name is not', () => {
    render(<SiteOverviewTab site={site} />);
    const contact = within(screen.getByTestId('site-overview-contact'));
    expect(contact.getByRole('link', { name: 'alex@company.com' })).toHaveAttribute('href', 'mailto:alex@company.com');
    expect(contact.getByRole('link', { name: '+1 555 0100' })).toHaveAttribute('href', 'tel:+1 555 0100');
    expect(contact.getAllByRole('link')).toHaveLength(2);
  });

  it('says "Not set" for an empty address and contact', () => {
    render(<SiteOverviewTab site={{ ...site, address: null, contact: null }} />);
    expect(screen.getByTestId('site-overview-address')).toHaveTextContent('Not set');
    expect(screen.getByTestId('site-overview-contact')).toHaveTextContent('Not set');
  });

  it('renders the jump-offs W01 owns (Devices tab, Policies tab, tickets); no network map without topology:read', () => {
    granted.add('devices:read');
    granted.add('tickets:read');
    render(<SiteOverviewTab site={site} />);
    expect(screen.getByTestId('record-jump-off-devices')).toHaveAttribute(
      'href',
      expect.stringContaining(`/sites/${SITE_ID}#devices&devices.filters=`),
    );
    expect(screen.getByTestId('record-jump-off-policies')).toHaveAttribute('href', `/sites/${SITE_ID}#policies`);
    const tickets = screen.getByTestId('record-jump-off-tickets');
    expect(tickets).toHaveAttribute('href', `/organizations/${ORG_ID}#tickets`);
    expect(tickets).toHaveTextContent('Tickets for Acme Corp');
    expect(screen.queryByTestId('record-jump-off-networkMap')).toBeNull();
    // Assets and changes need devices:read alone.
    expect(screen.getByTestId('record-jump-off-networkAssets')).toHaveAttribute('href', `/discovery#assets/site/${SITE_ID}`);
    expect(screen.getByTestId('record-jump-off-networkChanges')).toHaveAttribute('href', `/discovery#changes/site/${SITE_ID}`);
  });

  it('opens the network map with topology:read and devices:read, and assets and changes with devices:read (#14519)', () => {
    granted.add('devices:read');
    granted.add('topology:read');
    render(<SiteOverviewTab site={site} />);
    const map = screen.getByTestId('record-jump-off-networkMap');
    expect(map).toHaveAttribute('href', `/discovery#topology/site/${SITE_ID}/view/overview`);
    expect(map).toHaveTextContent('Network map');
    const assets = screen.getByTestId('record-jump-off-networkAssets');
    expect(assets).toHaveAttribute('href', `/discovery#assets/site/${SITE_ID}`);
    expect(assets).toHaveTextContent('Network assets');
    const changes = screen.getByTestId('record-jump-off-networkChanges');
    expect(changes).toHaveAttribute('href', `/discovery#changes/site/${SITE_ID}`);
    expect(changes).toHaveTextContent('Unacknowledged network changes');
  });

  it('draws no Discovery jump-off without devices:read, even with topology:read (#14519)', () => {
    granted.add('topology:read');
    granted.add('tickets:read');
    render(<SiteOverviewTab site={site} />);
    expect(screen.queryByTestId('record-jump-off-networkMap')).toBeNull();
    expect(screen.queryByTestId('record-jump-off-networkAssets')).toBeNull();
    expect(screen.queryByTestId('record-jump-off-networkChanges')).toBeNull();
  });

  it('organization scope links tickets to the queue', () => {
    claims.scope = 'organization';
    granted.add('tickets:read');
    render(<SiteOverviewTab site={site} />);
    expect(screen.getByTestId('record-jump-off-tickets')).toHaveAttribute('href', '/tickets');
  });

  it('system scope opens the organization record; a missing scope claim omits the tickets entry', () => {
    granted.add('tickets:read');
    claims.scope = 'system';
    const { unmount } = render(<SiteOverviewTab site={site} />);
    expect(screen.getByTestId('record-jump-off-tickets')).toHaveAttribute('href', `/organizations/${ORG_ID}#tickets`);
    unmount();
    claims.scope = null;
    render(<SiteOverviewTab site={site} />);
    expect(screen.queryByTestId('record-jump-off-tickets')).toBeNull();
  });

  it('labels tickets generically when the organization is not in the store', () => {
    granted.add('tickets:read');
    useOrgStore.setState({ organizations: [] as never });
    render(<SiteOverviewTab site={site} />);
    expect(screen.getByTestId('record-jump-off-tickets')).toHaveTextContent('Organization tickets');
  });

  it('a destination that never has a number is a plain link under the tiles, not a tile', () => {
    for (const grant of ['devices:read', 'tickets:read', 'alerts:read', 'topology:read']) granted.add(grant);
    render(<SiteOverviewTab site={site} />);
    const tiles = within(screen.getByTestId('record-jump-offs'));
    const links = within(screen.getByTestId('site-overview-links'));
    for (const id of ['tickets', 'networkMap', 'customFields']) {
      expect(tiles.queryByTestId(`record-jump-off-${id}`)).toBeNull();
      expect(links.getByTestId(`record-jump-off-${id}`)).toHaveAttribute('href');
    }
    expect(links.getAllByRole('link')).toHaveLength(3);
    expect(tiles.getByTestId('record-jump-off-devices')).toBeInTheDocument();
  });

  it('draws no row of links when none of them may be opened', () => {
    granted.add('alerts:read');
    render(<SiteOverviewTab site={site} />);
    expect(screen.queryByTestId('site-overview-links')).toBeNull();
  });

  it('an entry whose permission is missing is absent, not disabled', () => {
    render(<SiteOverviewTab site={site} />);
    expect(screen.queryByTestId('record-jump-off-devices')).toBeNull();
    expect(screen.queryByTestId('record-jump-off-policies')).toBeNull();
    expect(screen.queryByTestId('record-jump-off-tickets')).toBeNull();
  });
});
