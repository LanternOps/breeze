// A ticket, an alert and a site are remembered with their organization, from what their page has read.
import { render, renderHook, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '@/lib/i18n';

vi.mock('@/lib/permissions', async (orig) => ({
  ...(await orig<typeof import('@/lib/permissions')>()),
  usePermissions: () => ({ permissions: [], can: () => true }),
}));
vi.mock('@/stores/auth', async (orig) => ({
  ...(await orig<typeof import('@/stores/auth')>()), fetchWithAuth: vi.fn(), registerOrgIdProvider: vi.fn(),
}));
vi.mock('../remediation/RemediationSuggestionsPanel', () => ({ default: () => null }));
// The panels beside the thread read answers of their own.
vi.mock('../tickets/TicketPartsCard', () => ({ default: () => null }));
vi.mock('../tickets/TicketChecklistCard', () => ({ default: () => null }));
vi.mock('../tickets/TicketLinksCard', () => ({ default: () => null }));
vi.mock('../tickets/TicketEndpointPanel', () => ({ default: () => null }));
vi.mock('../tickets/useTicketEndpoint', () => ({ useTicketEndpoint: () => ({ state: { kind: 'loading' }, session: null, alerts: null }) }));
vi.mock('@/components/wisp/WispTalkButton', () => ({ default: () => null }));
vi.mock('../../lib/ticketConfigApi', async (orig) => ({
  ...(await orig<typeof import('../../lib/ticketConfigApi')>()), fetchTicketConfig: vi.fn().mockResolvedValue(null),
}));

import { fetchWithAuth } from '@/stores/auth';
import { useOrgStore } from '@/stores/orgStore';
import { selectRecentEntries, useRecentsStore } from '@/stores/recentsStore';
import AlertDetailPage from '../alerts/AlertDetailPage';
import RecentlyViewedCard from '../dashboard/RecentlyViewedCard';
import SiteRecordPage from '../sites/record/SiteRecordPage';
import { makeTicketDetail } from '../tickets/ticketRecordTestHelpers';
import TicketWorkbench from '../tickets/TicketWorkbench';
import { usePageItemOrg } from './usePageItemName';

const ORG = '11111111-2222-4333-8444-555566667777';
const ID = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const entries = () => selectRecentEntries(useRecentsStore.getState(), '/');

/** Answers the read of the record itself; every other read is empty. */
function answer(path: string, record: unknown) {
  vi.mocked(fetchWithAuth).mockImplementation(async (url) => new Response(JSON.stringify(url === path ? record : { success: true }), { status: 200 }));
}
function visit(path: string) {
  window.history.replaceState(null, '', path);
  useRecentsStore.getState().recordPage({ path, title: 'Record' });
}

beforeEach(() => {
  localStorage.clear();
  vi.mocked(fetchWithAuth).mockReset();
  useOrgStore.setState({ allOrgs: true, currentOrgId: null, organizationsLoaded: true, organizations: [{ id: ORG, name: 'Acme Dental' }] as never });
  useRecentsStore.getState().hydrate(null);
  useRecentsStore.getState().hydrate('u1');
});

describe('usePageItemOrg', () => {
  it('remembers nothing until the page knows the organization', () => {
    visit('/alerts/a1');
    useRecentsStore.getState().namePage('/alerts/a1', 'CPU high');
    const { rerender } = renderHook(({ orgId }) => usePageItemOrg(orgId), { initialProps: { orgId: undefined as string | undefined } });
    expect(entries()[0]).not.toHaveProperty('orgId');
    rerender({ orgId: ORG });
    expect(entries()[0]).toMatchObject({ kind: 'alert', label: 'CPU high', orgId: ORG });
  });
});

it('gives nothing to the page that Back leads to while the item was still loading', () => {
  const quote = '/billing/quotes/q1';
  visit(quote);
  useRecentsStore.getState().namePage(quote, 'Q-0042');
  visit(`/alerts/${ID}`);
  const { rerender } = renderHook(({ orgId }) => usePageItemOrg(orgId), { initialProps: { orgId: undefined as string | undefined } });
  // The address is the quote's again, and the alert's page is still on screen when its answer comes.
  window.history.replaceState(null, '', quote);
  rerender({ orgId: ORG });
  expect(entries()).toEqual([expect.objectContaining({ label: 'Q-0042' })]);
  expect(entries()[0]).not.toHaveProperty('orgId');
  expect(useRecentsStore.getState().pendingPage).toBeNull();
});

describe('recently viewed names the organization of', () => {
  const expectRemembered = async (kind: string, label: RegExp) => {
    await waitFor(() => expect(entries()).toEqual([expect.objectContaining({ kind, label: expect.stringMatching(label), orgId: ORG })]));
    render(<RecentlyViewedCard entries={entries()} />);
    expect(screen.getByTestId('dashboard-recently-viewed')).toHaveTextContent('Acme Dental');
  };

  it('an alert', async () => {
    visit(`/alerts/${ID}`);
    answer(`/alerts/${ID}`, { id: ID, orgId: ORG, title: 'CPU high', severity: 'high', status: 'active', triggeredAt: '2026-08-24T16:00:00Z' });
    render(<AlertDetailPage alertId={ID} />);
    await expectRemembered('alert', /^CPU high$/);
  });

  it('a site', async () => {
    visit(`/sites/${ID}`);
    answer(`/orgs/sites/${ID}`, { id: ID, orgId: ORG, name: 'Main office', timezone: 'UTC', deviceCount: 0 });
    render(<SiteRecordPage siteId={ID} />);
    await expectRemembered('site', /^Main office$/);
  });
});

describe('a ticket', () => {
  const ticket = makeTicketDetail({ id: ID, orgId: ORG, internalNumber: 'T-0042', subject: 'Printer jam' });
  beforeEach(() => {
    visit(`/tickets/${ID}`);
    answer(`/tickets/${ID}`, { data: ticket });
  });

  it('on its own page is remembered with its organization', async () => {
    render(<TicketWorkbench ticketId={ID} namesPage />);
    await waitFor(() => expect(entries()).toEqual([expect.objectContaining({ kind: 'ticket', label: 'T-0042 Printer jam', orgId: ORG })]));
  });

  it('shown inside another page changes nothing of what is remembered of that page', async () => {
    render(<TicketWorkbench ticketId={ID} namesPage={false} />);
    await screen.findAllByText('Printer jam');
    expect(useRecentsStore.getState().pages[0]).not.toHaveProperty('orgId');
  });
});
