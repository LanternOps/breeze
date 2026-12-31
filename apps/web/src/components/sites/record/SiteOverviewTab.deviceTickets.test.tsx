import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import SiteOverviewTab from './SiteOverviewTab';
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

describe('SiteOverviewTab — tickets on this site\'s devices', () => {
  beforeEach(() => {
    granted.clear();
    useOrgStore.setState({ organizations: [] as never });
  });

  it('links the queue on this site with tickets:read, and keeps the organization tickets entry', () => {
    granted.add('tickets:read');
    render(<SiteOverviewTab site={site} />);
    const entry = screen.getByTestId('record-jump-off-siteDeviceTickets');
    expect(entry).toHaveAttribute('href', `/tickets#site=${SITE_ID}&queue=open`);
    expect(entry).toHaveTextContent("Open tickets on this site's devices");
    expect(screen.getByTestId('record-jump-off-tickets')).toHaveAttribute('href', `/organizations/${ORG_ID}#tickets`);
  });

  it('sits directly before the organization tickets entry', () => {
    granted.add('tickets:read');
    granted.add('devices:read');
    render(<SiteOverviewTab site={site} />);
    const ids = screen.getAllByTestId(/^record-jump-off-/).map((el) => el.getAttribute('data-testid'));
    const at = ids.indexOf('record-jump-off-siteDeviceTickets');
    expect(at).toBeGreaterThan(-1);
    expect(ids[at + 1]).toBe('record-jump-off-tickets');
    expect(ids[at - 1]).toBe('record-jump-off-policies');
  });

  it('is not drawn without tickets:read', () => {
    granted.add('devices:read');
    render(<SiteOverviewTab site={site} />);
    expect(screen.queryByTestId('record-jump-off-siteDeviceTickets')).toBeNull();
  });
});
