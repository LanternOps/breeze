const setPageContext = vi.hoisted(() => vi.fn());
vi.mock('@/stores/aiStore', () => ({ useAiStore: (select: (s: unknown) => unknown) => select({ setPageContext }) }));
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import SiteDetailPage from './SiteDetailPage';
import { fetchWithAuth } from '../../stores/auth';

vi.mock('../../lib/permissions', async (orig) => ({
  ...(await orig<typeof import('../../lib/permissions')>()),
  usePermissions: () => ({ permissions: [], can: () => false }),
}));
vi.mock('../../stores/auth', async (orig) => ({ ...(await orig<typeof import('../../stores/auth')>()), fetchWithAuth: vi.fn() }));
vi.mock('../shared/ContactResponsibilitiesCard', () => ({ default: () => null }));

const SITE_ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const ORG_ID = '11111111-2222-4333-8444-555566667777';

describe('SiteDetailPage (wrapper)', () => {
  beforeEach(() => {
    window.location.hash = '';
    vi.mocked(fetchWithAuth).mockReset();
  });

  it('renders the site record for the given id', async () => {
    vi.mocked(fetchWithAuth).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ id: SITE_ID, orgId: ORG_ID, name: 'Main Office', timezone: 'UTC' }),
    } as Response);
    render(<SiteDetailPage siteId={SITE_ID} />);
    expect(await screen.findByRole('heading', { level: 1, name: 'Main Office' })).toBeInTheDocument();
    expect(fetchWithAuth).toHaveBeenCalledWith(`/orgs/sites/${SITE_ID}`);
  });

  it('the not-found state returns to the Sites page (#9794)', async () => {
    vi.mocked(fetchWithAuth).mockResolvedValue({ ok: false, status: 404, json: async () => ({}) } as Response);
    render(<SiteDetailPage siteId={SITE_ID} />);
    expect(await screen.findByRole('link', { name: 'Back to sites' })).toHaveAttribute('href', '/settings/sites');
  });
});
