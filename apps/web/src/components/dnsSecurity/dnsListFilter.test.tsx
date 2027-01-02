import '@/lib/i18n';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../stores/auth', () => ({
  registerOrgIdProvider: vi.fn(),
  useAuthStore: (pick: (state: unknown) => unknown) => pick({ user: { permissions: [{ resource: '*', action: '*' }] } }),
  fetchWithAuth: vi.fn(),
}));

vi.mock('@/lib/scrollWithin', () => ({ scrollWithinNearest: vi.fn() }));

import { scrollWithinNearest } from '@/lib/scrollWithin';
import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import DnsSecurityIntegrationsTab from './DnsSecurityIntegrationsTab';
import DnsSecurityPoliciesTab from './DnsSecurityPoliciesTab';

const ROWS = [['a', 'Gateway', 'org-1', 'success'], ['b', 'Gateway', 'org-2', 'error'], ['c', 'Branch', 'org-2', 'success']] as const;
const integrations = ROWS.map(([id, name, orgId, lastSyncStatus]) => ({
  id, name, orgId, provider: 'cloudflare', isActive: true, config: null, lastSync: null, lastSyncStatus, lastSyncError: null, totalEventsProcessed: 1, createdAt: '2026-01-01T00:00:00Z',
}));
const policies = ROWS.map(([id, name, orgId, status]) => ({
  id, name, orgId, integrationId: 'i', integrationName: 'Edge', provider: 'cloudflare', description: null, type: 'blocklist', domains: [], categories: null,
  isActive: true, syncStatus: status === 'error' ? 'error' : 'synced', lastSynced: null,
}));
const serve = (rows: { integrations?: unknown[]; policies?: unknown[] } = {}) => vi.mocked(fetchWithAuth).mockImplementation(async (url) => ({
  ok: true, status: 200, statusText: '',
  json: async () => ({ data: String(url).startsWith('/dns-security/policies') ? rows.policies ?? policies : String(url).startsWith('/dns-security/integrations') ? rows.integrations ?? integrations : [] }),
}) as unknown as Response);

const view = (allOrgs: boolean) => useOrgStore.setState({
  allOrgs, currentOrgId: allOrgs ? null : 'org-2', error: null, organizationsLoaded: true,
  organizations: [{ id: 'org-1', name: 'Northwind' }, { id: 'org-2', name: 'Contoso' }],
} as never);

const TABS = [
  ['integrations', DnsSecurityIntegrationsTab, () => [...document.querySelectorAll('[data-focus-row]')].map((row) => row.getAttribute('data-focus-row'))],
  ['policies', DnsSecurityPoliciesTab, () => screen.queryAllByTestId(/^dns-policy-sync-[abc]$/).map((row) => row.dataset.testid!.slice(-1))],
] as const;

describe.each(TABS)('the list of DNS %s', (tab, Tab, shown) => {
  const search = (text: string) => {
    fireEvent.change(screen.getByTestId('dns-list-search'), { target: { value: text } });
    fireEvent.keyDown(screen.getByTestId('dns-list-search'), { key: 'Enter' });
  };
  beforeEach(() => {
    vi.clearAllMocks();
    window.history.replaceState(null, '', `/security/dns#${tab}`);
    serve();
    view(true);
  });

  it('is searched by name and by customer, and the address keeps the search', async () => {
    render(<Tab />);
    await waitFor(() => expect(shown()).toEqual(['a', 'b', 'c']));
    search('gate');
    expect(shown()).toEqual(['a', 'b']);
    search('contoso');
    expect(shown()).toEqual(['b', 'c']);
    expect(window.location.hash).toBe(`#${tab}&search=contoso`);
    expect(screen.getByTestId('dns-list-shown')).toHaveTextContent('2 of 3');
  });

  it('shows only what failed to sync, also together with the search, and says when nothing matches', async () => {
    render(<Tab />);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Only with a failed sync' }));
    expect(shown()).toEqual(['b']);
    expect(window.location.hash).toBe(`#${tab}&failed=1`);
    search('north');
    expect(shown()).toEqual([]);
    fireEvent.click(screen.getByTestId('dns-list-no-match-clear-filters'));
    expect(shown()).toEqual(['a', 'b', 'c']);
    expect(window.location.hash).toBe(`#${tab}`);
  });

  it('opens with the search of its address', async () => {
    window.history.replaceState(null, '', `/security/dns#${tab}&search=branch`);
    render(<Tab />);
    expect(await screen.findByTestId('dns-list-search')).toHaveValue('branch');
    expect(shown()).toEqual(['c']);
  });

  it('with one organization searches by the name alone', async () => {
    view(false);
    render(<Tab />);
    await waitFor(() => expect(shown()).toEqual(['a', 'b', 'c']));
    expect(screen.getByRole('textbox', { name: 'Search by name' })).toBeInTheDocument();
    search('contoso');
    expect(shown()).toEqual([]);
  });

  it('keeps the search box while it is used on a list of one', async () => {
    window.history.replaceState(null, '', `/security/dns#${tab}&search=gate`);
    serve({ integrations: integrations.slice(0, 1), policies: policies.slice(0, 1) });
    render(<Tab />);
    fireEvent.keyDown(await screen.findByTestId('dns-list-search'), { key: 'Escape' });
    expect(window.location.hash).toBe(`#${tab}`);
    expect(screen.getByTestId('dns-list-search')).toBeInTheDocument();
  });

  it('leaves the focus in the list after "Clear filters"', async () => {
    window.history.replaceState(null, '', `/security/dns#${tab}&search=nothing`);
    render(<Tab />);
    const clear = await screen.findByTestId('dns-list-no-match-clear-filters');
    clear.focus();
    fireEvent.click(clear);
    await waitFor(() => expect(shown()).toHaveLength(3));
    await waitFor(() => expect(document.activeElement).not.toBe(document.body));
  });

  it('offers nothing to narrow a list of one', async () => {
    serve({ integrations: integrations.slice(0, 1), policies: policies.slice(0, 1) });
    render(<Tab />);
    await waitFor(() => expect(shown()).toEqual(['a']));
    expect(screen.queryByTestId('dns-list-search')).toBeNull();
  });
});

it('an integration that is being deleted is none with a failed sync', async () => {
  window.history.replaceState(null, '', '/security/dns#integrations&failed=1');
  view(true);
  serve({ integrations: [...integrations, { ...integrations[1], id: 'd', isActive: false, lastSyncStatus: 'deleting' }] });
  render(<DnsSecurityIntegrationsTab />);
  await waitFor(() => expect(TABS[0][2]()).toEqual(['b']));
});

it('a policy that is being repaired stays in the list of the failed ones until it is closed', async () => {
  window.history.replaceState(null, '', '/security/dns#policies&failed=1&policy=b');
  view(true);
  let status = 'error';
  vi.mocked(fetchWithAuth).mockImplementation(async (_url, init) => {
    if (init?.method === 'PATCH') status = 'pending';
    return { ok: true, status: 200, statusText: '', json: async () => ({ data: policies.map((policy) => (policy.id === 'b' ? { ...policy, syncStatus: status } : policy)) }) } as unknown as Response;
  });
  render(<DnsSecurityPoliciesTab />);
  fireEvent.change(await screen.findByLabelText(/Add domains/), { target: { value: 'new.example.com' } });
  fireEvent.click(screen.getByRole('button', { name: 'Add' }));
  await waitFor(() => expect(screen.getByTestId('dns-policy-sync-b')).toHaveAttribute('data-sync-state', 'pending'));
  expect(TABS[1][2]()).toEqual(['b']);
  fireEvent.click(screen.getByRole('button', { expanded: true }));
  expect(TABS[1][2]()).toEqual([]);
});

it('an integration that the address points at is scrolled to once the search no longer hides it', async () => {
  window.history.replaceState(null, '', '/security/dns#integrations&integration=b&search=branch');
  view(true);
  serve();
  render(<DnsSecurityIntegrationsTab />);
  await waitFor(() => expect(TABS[0][2]()).toEqual(['c']));
  expect(scrollWithinNearest).not.toHaveBeenCalled();
  fireEvent.keyDown(screen.getByTestId('dns-list-search'), { key: 'Escape' });
  await waitFor(() => expect(scrollWithinNearest).toHaveBeenCalledWith(document.querySelector('[data-focus-row="b"]')));
});
