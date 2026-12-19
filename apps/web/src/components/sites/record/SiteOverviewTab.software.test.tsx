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

describe('SiteOverviewTab — software inventory (#14521)', () => {
  beforeEach(() => {
    granted.clear();
    useOrgStore.setState({ organizations: [{ id: ORG_ID, name: 'Org One' }] as never });
  });

  it('links to the software inventory on this site with devices:read', () => {
    granted.add('devices:read');
    render(<SiteOverviewTab site={site} />);
    const entry = screen.getByTestId('record-jump-off-software');
    expect(entry).toHaveAttribute('href', `/software-inventory#inventory&site=${SITE_ID}`);
    expect(entry).toHaveTextContent('Software Inventory');
  });

  it('draws no software entry without devices:read', () => {
    granted.add('tickets:read');
    granted.add('topology:read');
    render(<SiteOverviewTab site={site} />);
    expect(screen.queryByTestId('record-jump-off-software')).toBeNull();
  });
});
