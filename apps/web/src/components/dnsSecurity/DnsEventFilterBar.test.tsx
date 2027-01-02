import '@/lib/i18n';
import { render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fetchWithAuth } from '../../stores/auth';
import { useOrgStore } from '../../stores/orgStore';
import DnsEventFilterBar from './DnsEventFilterBar';

vi.mock('../../stores/auth', () => ({ registerOrgIdProvider: vi.fn(), useAuthStore: () => undefined, fetchWithAuth: vi.fn() }));
vi.mock('../security/ScanDeviceFilter', () => ({ default: () => null }));

const view = (all: boolean) => useOrgStore.setState({
  organizations: [{ id: 'org-1', name: 'Northwind' }, { id: 'org-2', name: 'Contoso' }] as never, organizationsLoaded: true,
  allOrgs: all, currentOrgId: all ? null : 'org-1', error: null,
});
const before = useOrgStore.getState();
beforeEach(() => {
  vi.mocked(fetchWithAuth).mockImplementation(async () => new Response(JSON.stringify({
    data: [{ id: 'i1', orgId: 'org-1', name: 'DNS filter' }, { id: 'i2', orgId: 'org-2', name: 'DNS filter' }, { id: 'i3', orgId: 'org-gone', name: 'DNS filter' }],
  })));
});
afterEach(() => useOrgStore.setState(before, true));

const choices = async () => {
  render(<DnsEventFilterBar filters={{ range: 'last7d', action: 'blocked' }} onChange={() => {}} />);
  return within(await screen.findByTestId('dns-events-integration')).getAllByRole('option').slice(1).map((option) => option.textContent);
};

describe('the choice of the integration for DNS events', () => {
  it('names the customer behind each, where it is known', async () => {
    view(true);
    expect(await choices()).toEqual(['DNS filter · Northwind', 'DNS filter · Contoso', 'DNS filter']);
  });

  it('holds the names alone with one organization', async () => {
    view(false);
    expect(await choices()).toEqual(['DNS filter', 'DNS filter', 'DNS filter']);
  });
});
