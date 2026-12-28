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
const site = { id: SITE_ID, orgId: '11111111-2222-4333-8444-555566667777', name: 'Main Office', timezone: 'UTC', address: null, contact: null };

describe('SiteOverviewTab — network monitoring entry', () => {
  beforeEach(() => {
    granted.clear();
    useOrgStore.setState({ organizations: [] as never });
  });

  it('links the Network page on the site by its navigation name with devices:read, without a number before it is read', () => {
    granted.add('devices:read');
    render(<SiteOverviewTab site={site} />);
    const tile = screen.getByTestId('record-jump-off-networkMonitoring');
    expect(tile).toHaveAttribute('href', `/monitoring#assets&site=${SITE_ID}`);
    expect(tile).toHaveTextContent(/^Network$/);
  });

  it('draws nothing without devices:read', () => {
    granted.add('tickets:read');
    render(<SiteOverviewTab site={site} />);
    expect(screen.queryByTestId('record-jump-off-networkMonitoring')).toBeNull();
  });
});
