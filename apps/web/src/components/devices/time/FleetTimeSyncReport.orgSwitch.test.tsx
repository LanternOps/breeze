import '@/lib/i18n';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const m = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('../../../stores/auth', () => ({ fetchWithAuth: m.fetch, registerOrgIdProvider: vi.fn() }));
vi.mock('@/lib/permissions', () => ({ usePermissions: () => ({ permissions: [], can: () => true }) }));
vi.mock('../../../lib/fetchAllSites', () => ({ fetchAllSites: vi.fn(async () => []) }));

import FleetTimeSyncReport from './FleetTimeSyncReport';
import { useOrgStore } from '../../../stores/orgStore';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const SITE = '33333333-3333-4333-8333-333333333333';
const FILTERS = `view=list&domain=example.com&siteId=${SITE}&page=3`;

const lastQuery = () => Object.fromEntries([...new URLSearchParams(String(m.fetch.mock.calls.at(-1)![0]).split('?')[1])].filter(([key]) => key !== 'includeDecommissioned'));
const choose = (state: { currentOrgId: string | null; allOrgs?: boolean }) =>
  act(async () => useOrgStore.setState({ allOrgs: false, ...state }));

describe('FleetTimeSyncReport and the organization of the header', () => {
  beforeEach(() => {
    window.location.hash = '';
    m.fetch.mockReset().mockResolvedValue({ ok: true, status: 200, json: async () => ({ data: [], total: 0, page: 1, limit: 50, domains: [] }) });
    useOrgStore.setState({ currentOrgId: null, allOrgs: false, organizations: [] });
  });

  it.each([['names no organization', ''], ['names the same one', `&orgId=${A}`]])(
    'keeps the filters of the address when the store knows the organization only after the first render (address %s)',
    async (_what, named) => {
      window.location.hash = FILTERS + named;
      render(<FleetTimeSyncReport />);
      await choose({ currentOrgId: A });
      await waitFor(() => expect(lastQuery()).toEqual({ page: '3', limit: '50', domain: 'example.com', siteId: SITE, orgId: A }));
      expect(screen.getByTestId('time-filter-domain')).toHaveTextContent('example.com');
      expect(window.location.hash).toContain('domain=example.com');
    },
  );

  it('drops the filters of another organization that the address names', async () => {
    window.location.hash = `${FILTERS}&orgId=${B}`;
    render(<FleetTimeSyncReport />);
    await choose({ currentOrgId: A });
    await waitFor(() => expect(lastQuery()).toEqual({ page: '1', limit: '50', orgId: A }));
  });

  it.each([
    ['one organization to another', { currentOrgId: B }],
    ['all organizations to one', { currentOrgId: null, allOrgs: true }],
  ])('drops the domain, the site and the page at a switch from %s', async (_what, before) => {
    window.location.hash = FILTERS;
    render(<FleetTimeSyncReport />);
    await choose(before);
    await waitFor(() => expect(lastQuery().domain).toBe('example.com'));
    await choose({ currentOrgId: A });
    await waitFor(() => expect(lastQuery()).toEqual({ page: '1', limit: '50', orgId: A }));
    expect(screen.queryByTestId('time-filter-domain')).toBeNull();
    expect(window.location.hash).not.toContain('domain');
  });

  it('drops "no domain" at a switch of the organization', async () => {
    window.location.hash = 'view=list&noDomain=1';
    render(<FleetTimeSyncReport />);
    await choose({ currentOrgId: B });
    await waitFor(() => expect(lastQuery()).toEqual({ page: '1', limit: '50', orgId: B, noDomain: 'true' }));
    await choose({ currentOrgId: A });
    await waitFor(() => expect(lastQuery()).toEqual({ page: '1', limit: '50', orgId: A }));
    expect(window.location.hash).not.toContain('noDomain');
  });

  it('writes the organization of the header into the address when a filter is used', async () => {
    render(<FleetTimeSyncReport />);
    await choose({ currentOrgId: B });
    fireEvent.change(screen.getByTestId('time-filter-health'), { target: { value: 'healthy' } });
    expect(window.location.hash).toContain(`orgId=${B}`);
  });

  it('drops the filters when Back brings the address of another organization', async () => {
    render(<FleetTimeSyncReport />);
    await choose({ currentOrgId: B });
    window.location.hash = `${FILTERS}&orgId=${B}`;
    await waitFor(() => expect(lastQuery().siteId).toBe(SITE));
    const entries = window.history.length;
    await choose({ currentOrgId: A });
    await waitFor(() => expect(lastQuery()).toEqual({ page: '1', limit: '50', orgId: A }));
    expect(window.history.length).toBe(entries);
    window.location.hash = `${FILTERS}&orgId=${B}`;
    await waitFor(() => expect(window.location.hash).toContain(`orgId=${A}`));
    await waitFor(() => expect(lastQuery()).toEqual({ page: '1', limit: '50', orgId: A }));
  });
});
