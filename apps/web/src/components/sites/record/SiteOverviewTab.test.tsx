import { render, screen } from '@testing-library/react';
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

  it('says "Not set" for an empty address and contact', () => {
    render(<SiteOverviewTab site={{ ...site, address: null, contact: null }} />);
    expect(screen.getByTestId('site-overview-address')).toHaveTextContent('Not set');
    expect(screen.getByTestId('site-overview-contact')).toHaveTextContent('Not set');
  });

  it('renders the jump-offs W01 owns (Devices tab, Policies tab, tickets) and no network map entry', () => {
    granted.add('devices:read');
    granted.add('tickets:read');
    render(<SiteOverviewTab site={site} />);
    expect(screen.getByTestId('record-jump-off-devices')).toHaveAttribute(
      'href',
      expect.stringContaining(`/settings/sites/${SITE_ID}#devices&devices.filters=`),
    );
    expect(screen.getByTestId('record-jump-off-policies')).toHaveAttribute('href', `/settings/sites/${SITE_ID}#policies`);
    const tickets = screen.getByTestId('record-jump-off-tickets');
    expect(tickets).toHaveAttribute('href', `/organizations/${ORG_ID}#tickets`);
    expect(tickets).toHaveTextContent('Tickets for Acme Corp');
    expect(screen.queryByTestId('record-jump-off-network')).toBeNull();
    expect(screen.queryByTestId('record-jump-off-topology')).toBeNull();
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

  it('an entry whose permission is missing is absent, not disabled', () => {
    render(<SiteOverviewTab site={site} />);
    expect(screen.queryByTestId('record-jump-off-devices')).toBeNull();
    expect(screen.queryByTestId('record-jump-off-policies')).toBeNull();
    expect(screen.queryByTestId('record-jump-off-tickets')).toBeNull();
  });
});
