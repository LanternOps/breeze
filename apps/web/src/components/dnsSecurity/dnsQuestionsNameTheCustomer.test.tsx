import '@/lib/i18n';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import DnsSecurityIntegrationsTab from './DnsSecurityIntegrationsTab';
import DnsSecurityPoliciesTab from './DnsSecurityPoliciesTab';

vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (pick: (state: unknown) => unknown) => pick({ user: { permissions: [{ resource: '*', action: '*' }] } }),
  fetchWithAuth: vi.fn(),
}));

const ORGS = [{ id: 'org-1', name: 'Northwind' }, { id: 'org-2', name: 'Contoso' }];
const integrations = ORGS.map(({ id: orgId }, i) => ({
  id: `int-${i}`, orgId, provider: 'umbrella', name: 'DNS filter', isActive: true, config: null,
  lastSync: null, lastSyncStatus: null, lastSyncError: null, totalEventsProcessed: 0, createdAt: '2026-01-01T00:00:00.000Z',
}));
const policies = ORGS.map(({ id: orgId }, i) => ({
  id: `pol-${i}`, orgId, integrationId: `int-${i}`, integrationName: 'DNS filter', provider: 'umbrella', name: 'Blocked sites', description: null,
  type: 'blocklist', domains: [{ domain: 'ads.example.com' }], categories: null, isActive: true, syncStatus: 'synced', lastSynced: null,
}));

const view = (all: boolean) => useOrgStore.setState({
  organizations: ORGS as never, organizationsLoaded: true, allOrgs: all, currentOrgId: all ? null : 'org-1', error: null,
});
const before = useOrgStore.getState();

beforeEach(() => {
  window.location.hash = '';
  vi.mocked(fetchWithAuth).mockImplementation(async (url) => new Response(
    JSON.stringify({ data: String(url).includes('policies') ? policies : integrations }), { status: 200 },
  ));
});
afterEach(() => useOrgStore.setState(before, true));

const askIntegration = async (at: number) => {
  render(<DnsSecurityIntegrationsTab />);
  fireEvent.click((await screen.findAllByRole('button', { name: /^Delete integration/ }))[at]!);
  return screen.findByRole('dialog');
};
const askDomain = async (at: number) => {
  render(<DnsSecurityPoliciesTab />);
  fireEvent.click((await screen.findAllByRole('button', { name: /Blocked sites/ }))[at]!);
  fireEvent.click(await screen.findByRole('button', { name: /ads\.example\.com/ }));
  return screen.findByRole('dialog');
};

describe.each([['an integration', askIntegration], ['a domain', askDomain]])('the question that deletes %s', (_name, ask) => {
  it('names the customer with all organizations in view', async () => {
    view(true);
    const dialog = await ask(1);
    expect(within(dialog).getByText('Contoso')).toBeInTheDocument();
    expect(dialog).toHaveAccessibleDescription(/Organization: Contoso/);
  });

  it('says so when the organization is not among the known ones', async () => {
    view(true);
    useOrgStore.setState({ organizations: [ORGS[0]] as never });
    expect(await ask(1)).toHaveAccessibleDescription(/Organization: Unknown/);
  });

  it('stays as it is with one organization', async () => {
    view(false);
    expect(within(await ask(0)).queryByText(/Organization/)).toBeNull();
  });
});
