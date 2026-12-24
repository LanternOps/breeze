import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../../lib/i18n';

const fetchWithAuth = vi.hoisted(() => vi.fn());
vi.mock('../../stores/auth', async (original) => ({
  ...(await original<typeof import('../../stores/auth')>()),
  fetchWithAuth,
}));

import { OrgRequiredGate } from './OrgRequiredGate';
import { OrgLoadFailedState } from './OrgLoadFailedState';
import { useOrgStore } from '../../stores/orgStore';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const ACME = { id: 'org-1', partnerId: 'p-1', name: 'Acme Corp', status: 'active', createdAt: '2026-01-01T00:00:00Z' };

/** What the API answers a partner user: the list of partners is for the platform only. */
const servePartnerUser = () => fetchWithAuth.mockImplementation(async (url: string) =>
  String(url).startsWith('/orgs/organizations')
    ? json(200, { data: [ACME], pagination: { page: 1, limit: 100, total: 1 } })
    : json(403, { error: 'Insufficient permissions' }));

describe('OrgLoadFailedState Retry', () => {
  beforeEach(() => {
    fetchWithAuth.mockReset();
    useOrgStore.setState({
      currentPartnerId: null, currentOrgId: null, allOrgs: false, partners: [], organizations: [],
      organizationsLoaded: false, organizationsFailure: 'failed', error: 'Failed to fetch organizations',
    });
  });

  it('reads the organizations again for a partner user, and the page opens', async () => {
    servePartnerUser();
    render(<OrgRequiredGate><p>the page</p></OrgRequiredGate>);
    fireEvent.click(screen.getByRole('button'));
    expect(await screen.findByText('the page')).toBeInTheDocument();
    expect(useOrgStore.getState().currentOrgId).toBe('org-1');
  });

  it('reads them again on "All organizations", which stays chosen', async () => {
    servePartnerUser();
    useOrgStore.setState({ allOrgs: true });
    render(<OrgLoadFailedState />);
    fireEvent.click(screen.getByRole('button'));
    await waitFor(() => expect(useOrgStore.getState().organizationsLoaded).toBe(true));
    expect(useOrgStore.getState()).toMatchObject({ allOrgs: true, currentOrgId: null, organizationsFailure: null, error: null });
  });
});
