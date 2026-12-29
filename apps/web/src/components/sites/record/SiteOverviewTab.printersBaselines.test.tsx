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

describe('SiteOverviewTab — printers and baselines entries', () => {
  beforeEach(() => {
    granted.clear();
    useOrgStore.setState({ organizations: [] as never });
  });

  it('links printers and baselines with devices:read (the grant both routes check)', () => {
    granted.add('devices:read');
    render(<SiteOverviewTab site={site} />);
    const printers = screen.getByTestId('record-jump-off-printers');
    expect(printers).toHaveAttribute('href', `/monitoring/printers#supplies&site=${SITE_ID}`);
    expect(printers).toHaveTextContent('Printers');
    const baselines = screen.getByTestId('record-jump-off-networkBaselines');
    expect(baselines).toHaveAttribute('href', `/discovery#baselines/site/${SITE_ID}`);
    expect(baselines).toHaveTextContent('Baselines');
  });

  it('draws neither without devices:read', () => {
    granted.add('tickets:read');
    render(<SiteOverviewTab site={site} />);
    expect(screen.queryByTestId('record-jump-off-printers')).toBeNull();
    expect(screen.queryByTestId('record-jump-off-networkBaselines')).toBeNull();
  });
});
